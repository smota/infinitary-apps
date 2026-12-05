import { readFile, readlink } from "node:fs/promises";
import type { ProgramOutcome } from "@shared/leftoverPrograms";
import { RESOURCE_READ_TIMEOUT_MS } from "@shared/resources";
import { cutText } from "@shared/textCut";
import { hostPlatform } from "../platform";
import { procOpenFiles, procPids, readLsof } from "./openFiles";
import { descendsFrom, type ProcessReading, readProcesses } from "./processResources";
import { processRoots } from "./processRoots";
import {
  programName,
  readWindowsPlaces,
  terminateWindowsRun,
} from "./windowsProcesses";
import { prefixesOf, under } from "./workingFolders";

/**
 * The programs still holding a closed task's folders, and their end
 * (docs/leftover-programs.md, "Programs holding its folders"). A holder has a file
 * open under one of the folders or works in one; on Windows it works in one
 * or runs a program file from one. Only the names under those folders, and
 * a program file's own name, are kept from what the system lists; no other
 * path, argument or environment of any program is read into the app.
 */

/** One program holding a folder: its number, its birth as the system lists it, and its name. */
export type FolderHolder = { pid: number; started: string; name: string };

/** Why no holder list came back: a system the app cannot read them on, or a failed read. */
export type HoldersReading =
  | { status: "checked"; holders: FolderHolder[] }
  | { status: "unreadable"; holders?: FolderHolder[] }
  | { status: "unsupported" };

/** The grace period between the end request and the kill. */
export const HOLDER_GRACE_MS = 5000;
/** How long a kill gets to take effect before the program counts as surviving. */
const KILL_WAIT_MS = 2000;
const POLL_MS = 100;
/** A Mac's birth stamp counts whole seconds. */
const BIRTH_PRECISION_MS = 1000;

/**
 * The open files of this user's programs as lsof lists them on a Mac
 * (`-F pcn`: process, command, name), kept only for names under the
 * folders. The working folder is one of the names.
 */
export function holdersFromLsof(
  text: string,
  prefixes: readonly string[],
  excluded: readonly string[] = [],
): Map<number, string> {
  const holders = new Map<number, string>();
  let pid = 0;
  let name = "";
  for (const line of text.split("\n")) {
    const field = line[0];
    const value = line.slice(1);
    if (field === "p") {
      pid = Number(value);
      name = "";
    } else if (field === "c") name = value;
    else if (field === "n" && pid > 0 && under(value, prefixes) && !under(value, excluded))
      holders.set(pid, name);
  }
  return holders;
}

async function lsofHolders(
  prefixes: readonly string[],
  excluded: readonly string[],
): Promise<Map<number, string> | null> {
  const listed = await readLsof(["-F", "pcn"], {
    timeoutMs: RESOURCE_READ_TIMEOUT_MS * 4,
    maxBuffer: 256 * 1024 * 1024,
  });
  return listed === null ? null : holdersFromLsof(listed, prefixes, excluded);
}

/** Each of this user's programs' working folder and open files, read from /proc on Linux. */
async function procHolders(
  prefixes: readonly string[],
  excluded: readonly string[],
): Promise<Map<number, string> | null> {
  const pids = await procPids();
  if (!pids) return null;
  const holders = new Map<number, string>();
  for (const pid of pids) {
    const names: string[] = [];
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
    if (cwd) names.push(cwd);
    names.push(...(await procOpenFiles(pid)));
    const held = names.map((name) => name.replace(/ \(deleted\)$/, ""));
    if (!held.some((name) => under(name, prefixes) && !under(name, excluded))) continue;
    const comm = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "");
    holders.set(pid, comm.trim());
  }
  return holders;
}

/**
 * Each of this account's programs that works in one of the folders or runs
 * a program file from one, on Windows, which keeps such a folder from being
 * removed. A file a program holds open there without either is not read.
 */
async function windowsHolders(
  rows: readonly ProcessReading[],
  prefixes: readonly string[],
  excluded: readonly string[],
): Promise<{
  named: Map<number, string>;
  places: Map<number, { folder?: string; image?: string; started?: string }>;
} | null> {
  const places = await readWindowsPlaces(
    rows.map((row) => row.pid),
    { image: true },
  );
  if (!places) return null;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const named = new Map<number, string>();
  for (const [pid, { folder, image, started }] of places) {
    const expected = byPid.get(pid)?.started;
    if (expected && started !== expected) continue;
    const held = [folder, image].filter((name): name is string => name !== undefined);
    if (held.some((name) => under(name, prefixes) && !under(name, excluded)))
      named.set(pid, image ? programName(image) : "");
  }
  return { named, places };
}

/** The app's own process, its ancestors and every program it started: never a leftover. */
function ownFamily(
  rows: readonly ProcessReading[],
  appPid: number,
  protectDescendants: boolean,
): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const family = new Set<number>([appPid]);
  for (let row = byPid.get(appPid); row && !family.has(row.parent); row = byPid.get(row.parent))
    family.add(row.parent);
  if (!protectDescendants) return family;
  for (const row of rows) if (descendsFrom(row.pid, appPid, byPid)) family.add(row.pid);
  return family;
}

export type HolderOptions = {
  /** Test runners end their descendants too, once their workers have finished. Defaults to true. */
  protectDescendants?: boolean;
  /** Folders still owned by the caller, such as a runner's browser awaiting its own teardown. */
  excludeFolders?: readonly string[];
  /** The app's own process number; its family is never a leftover. */
  appPid?: number;
  /** A program another live task owns (its group, by process group): never this task's leftover. */
  ownedElsewhere?: (row: ProcessReading) => boolean;
  /**
   * When the task started, in ms since the epoch: a program already running
   * before it, such as a terminal opened in the folder, is not its leftover.
   */
  startedAt?: number;
  /**
   * Birth-verified job/group associations owned by this closed task, so
   * programs launched by it remain in cleanup even outside its folders.
   */
  ownedGroups?: readonly { group: number; started?: string }[];
};

/**
 * The programs holding any of the folders that belong to no live task: not
 * the app or anything it started, and not a group another task declared.
 */
export async function findFolderHolders(
  folders: readonly string[],
  options: HolderOptions = {},
): Promise<HoldersReading> {
  const platform = hostPlatform();
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
    return { status: "unsupported" };
  const prefixes = await prefixesOf(folders);
  const winOwnedGroups =
    platform === "win32" ? (options.ownedGroups ?? []).filter((g) => Boolean(g.started)) : [];
  if (prefixes.length === 0 && winOwnedGroups.length === 0) return { status: "checked", holders: [] };
  const excluded = await prefixesOf(options.excludeFolders ?? []);
  // Windows names a holder from the table it lists, so it reads the table first.
  const listed =
    platform === "win32" && (prefixes.length > 0 || winOwnedGroups.length > 0)
      ? await readProcesses()
      : undefined;
  if (listed === null) return { status: "unreadable" };
  let winPlaces: Map<number, { folder?: string; image?: string; started?: string }> | undefined;
  let folderUnreadable = false;
  let named: Map<number, string> | null;
  if (prefixes.length === 0) {
    named = new Map<number, string>();
  } else if (platform === "darwin") {
    named = await lsofHolders(prefixes, excluded);
  } else if (platform === "win32") {
    const winResult = await windowsHolders(listed ?? [], prefixes, excluded);
    if (!winResult) {
      if (winOwnedGroups.length === 0) return { status: "unreadable" };
      folderUnreadable = true;
      named = new Map<number, string>();
    } else {
      named = winResult.named;
      winPlaces = winResult.places;
    }
  } else {
    named = await procHolders(prefixes, excluded);
  }
  if (!named) return { status: "unreadable" };
  const rows = listed ?? (await readProcesses());
  if (!rows) return { status: "unreadable" };
  const isOwnedMember = (row: ProcessReading): boolean => {
    if (platform !== "win32") return false;
    if (row.jobs) {
      return winOwnedGroups.some((g) =>
        row.jobs?.some((j) => j.group === g.group && j.started === g.started),
      );
    }
    return winOwnedGroups.some((g) => row.group === g.group && row.groupStarted === g.started);
  };
  const extraNames = new Map<number, string>();
  if (winOwnedGroups.length > 0 && !folderUnreadable) {
    const missingNamePids: number[] = [];
    for (const row of rows) {
      if (named.has(row.pid) || row.exited || row.pid <= 1 || !isOwnedMember(row)) continue;
      const cached = winPlaces?.get(row.pid);
      if (cached) {
        if ((!cached.started || row.started === cached.started) && cached.image) {
          const label = programName(cached.image);
          if (label) extraNames.set(row.pid, label);
        }
      } else {
        missingNamePids.push(row.pid);
      }
    }
    if (missingNamePids.length > 0 && !winPlaces) {
      const places = await readWindowsPlaces(missingNamePids, { image: true });
      if (places) {
        for (const [pid, place] of places) {
          if (place.started) {
            const row = rows.find((r) => r.pid === pid);
            if (!row || row.started !== place.started) continue;
          }
          const label = place.image ? programName(place.image) : undefined;
          if (label) extraNames.set(pid, label);
        }
      }
    }
  }
  if (named.size === 0 && winOwnedGroups.length === 0) return { status: "checked", holders: [] };
  const appPid = options.appPid ?? process.pid;
  const family = ownFamily(rows, appPid, options.protectDescendants ?? true);
  const selfAndAncestors = ownFamily(rows, appPid, false);
  const protectedRoots = processRoots.protected();
  const holders: FolderHolder[] = [];
  for (const row of rows) {
    const owned = isOwnedMember(row);
    const name = named.get(row.pid) ?? (owned ? (extraNames.get(row.pid) ?? "program") : undefined);
    if (name === undefined || row.exited || row.pid <= 1) continue;
    const protectedFamily = owned ? selfAndAncestors : family;
    if (
      protectedFamily.has(row.pid) ||
      protectedRoots.has(row.pid) ||
      options.ownedElsewhere?.(row)
    )
      continue;
    if (
      options.startedAt !== undefined &&
      row.bornMs !== undefined &&
      row.bornMs + BIRTH_PRECISION_MS < options.startedAt
    )
      continue;
    holders.push({ pid: row.pid, started: row.started, name: cutText(name, 64) });
  }
  return folderUnreadable ? { status: "unreadable", holders } : { status: "checked", holders };
}

/** The program's birth now, or undefined once it is gone or a zombie. */
async function birthOf(
  pid: number,
  read: () => Promise<ProcessReading[] | null>,
): Promise<string | undefined | null> {
  const rows = await read();
  if (!rows) return null;
  const row = rows.find((candidate) => candidate.pid === pid);
  return row && !row.exited ? row.started : undefined;
}

function signal(pid: number, name: NodeJS.Signals): "sent" | "gone" | "refused" {
  try {
    process.kill(pid, name);
    return "sent";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "refused";
  }
}

async function goneWithin(
  holder: FolderHolder,
  ms: number,
  wait: (ms: number) => Promise<void>,
  read: () => Promise<ProcessReading[] | null>,
): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    const birth = await birthOf(holder.pid, read);
    if (birth !== null && birth !== holder.started) return true;
    if (Date.now() >= until) return false;
    await wait(POLL_MS);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Ends one holder: an end request, then a kill after the grace period, each
 * only while its birth reads equal to the one recorded with it, so a number
 * the system gave a new program meanwhile is never signalled. While the
 * table cannot be read nothing is signalled: the holder is left as it is
 * (`survived`, never proven ended). `processes` reads the table in place of
 * the system's own reading.
 */
export async function endHolder(
  holder: FolderHolder,
  options: {
    graceMs?: number;
    wait?: (ms: number) => Promise<void>;
    processes?: () => Promise<ProcessReading[] | null>;
    continueAfterTerm?: boolean;
  } = {},
): Promise<ProgramOutcome> {
  const wait = options.wait ?? sleep;
  const read = options.processes ?? readProcesses;
  const result = (outcome: ProgramOutcome["outcome"]): ProgramOutcome => ({
    pid: holder.pid,
    name: holder.name,
    outcome,
    started: holder.started,
  });
  const before = await birthOf(holder.pid, read);
  if (before !== holder.started) return result(before === null ? "survived" : "gone");
  const sendSignal = (name: NodeJS.Signals) =>
    !options.processes && hostPlatform() === "win32"
      ? terminateWindowsRun(holder.pid, holder.started)
      : signal(holder.pid, name);
  const term = sendSignal("SIGTERM");
  if (term !== "sent") return result(term === "gone" ? "gone" : "survived");
  if (options.continueAfterTerm && (await birthOf(holder.pid, read)) === holder.started)
    signal(holder.pid, "SIGCONT");
  if (await goneWithin(holder, options.graceMs ?? HOLDER_GRACE_MS, wait, read))
    return result("ended");
  const still = await birthOf(holder.pid, read);
  if (still !== holder.started) return result(still === null ? "survived" : "ended");
  const kill = sendSignal("SIGKILL");
  if (kill !== "sent") return result(kill === "gone" ? "ended" : "survived");
  return (await goneWithin(holder, KILL_WAIT_MS, wait, read))
    ? result("killed")
    : result("survived");
}
