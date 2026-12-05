import { hostPlatform } from "../platform";
import { TaskService } from "../tasks/taskService";
import { descendsFrom, type ProcessReading, readProcesses } from "./processResources";
import { processRoots } from "./processRoots";
import { readWindowsTable, windowsJobs } from "./windowsProcesses";

/**
 * A crewmate shell's own process group (docs/axi-commands.md, "Never the
 * crew's"): whose task it is, whether the shell that leads it has ended, and
 * the leader's birth stamp when the app read it (`claimShellGroup`), which a
 * program that later took the group's number does not share.
 */
export type ShellGroup = { owner: string; shellEnded: boolean; started?: string };

/**
 * The process groups crewmate shells started in, each kept after its shell
 * ends until its task closes (`forgetClosed`): a program the shell left running,
 * with `&` or nohup, is still in its group. A program that starts a group of
 * its own, as setsid and tmux do, is not.
 *
 * It is kept apart from `ProcessRoots.addGroup`, whose groups end with the run
 * that declared them and decide whose processor and memory a program counts as:
 * on POSIX a group kept here changes neither; on Windows, `jobsForClose` and
 * `releaseClosedJobs` feed `placedLeftovers` and `LeftoverPrograms.sweep` so task
 * close sweeps birth-verified shell-job programs even outside task folders.
 */
export class ShellGroups {
  private readonly groups = new Map<number, ShellGroup>();
  private readonly owners = new Map<string, Set<number>>();
  private readonly closed = new Map<string, Array<{ group: number; started?: string }>>();
  private readonly pending = new Map<string, Array<{ group: number; started: string }>>();

  /** `open` says whether an owner's task is still open; absent, every owner's is. */
  constructor(private readonly open: (owner: string) => boolean = () => true) {}

  /** Whether `owner`'s task is still open. */
  isOpen(owner: string): boolean {
    return this.open(owner);
  }

  /** Whether adding `group` for `owner` with `started` would overwrite a conflicting live owner. */
  hasConflict(group: number, owner: string, started?: string): boolean {
    const before = this.groups.get(group);
    return Boolean(
      before &&
        before.owner !== owner &&
        this.open(before.owner) &&
        (!before.shellEnded || (before.started !== undefined && before.started === started)),
    );
  }

  /** A shell started leading `group` for `owner`, born at `started` when known; the answer marks its end. */
  add(group: number, owner: string, started?: string, strict = false): () => void {
    // The system gives a number to a new group only once the old one is empty;
    // on Windows the app makes no job under a number whose old job still holds a program.
    if (strict && !this.open(owner)) {
      throw new Error(`Cannot add shell group ${group} for closed task ${owner}`);
    }
    const before = this.groups.get(group);
    if (before) {
      if (strict && this.hasConflict(group, owner, started)) {
        throw new Error(`Shell group ${group} already belongs to open task ${before.owner}`);
      }
      this.owners.get(before.owner)?.delete(group);
    }
    const shell: ShellGroup = { owner, shellEnded: false, ...(started ? { started } : {}) };
    this.groups.set(group, shell);
    const owned = this.owners.get(owner) ?? new Set<number>();
    owned.add(group);
    this.owners.set(owner, owned);
    return () => {
      shell.shellEnded = true;
    };
  }

  of(group: number): ShellGroup | undefined {
    const shell = this.groups.get(group);
    return shell && this.open(shell.owner) ? { ...shell } : undefined;
  }

  /** Tracks a Windows job whose adoption is awaiting so a concurrent close sweep sees it. */
  addPending(group: number, owner: string, started: string): () => void {
    const entry = { group, started };
    const list = this.pending.get(owner) ?? [];
    list.push(entry);
    this.pending.set(owner, list);
    return () => {
      const current = this.pending.get(owner);
      if (!current) return;
      const next = current.filter((item) => item !== entry);
      if (next.length > 0) this.pending.set(owner, next);
      else this.pending.delete(owner);
    };
  }

  /** Retains a verified job directly in closed-task cleanup when close raced with assignment. */
  retainClosed(group: number, owner: string, started?: string): void {
    const kept = this.closed.get(owner) ?? [];
    if (!kept.some((entry) => entry.group === group && entry.started === started)) {
      kept.push({ group, ...(started ? { started } : {}) });
      this.closed.set(owner, kept);
    }
  }

  forgetClosed(owners: Iterable<string>): void {
    for (const owner of owners) {
      if (this.open(owner)) continue;
      const kept = this.closed.get(owner) ?? [];
      for (const group of this.owners.get(owner) ?? []) {
        const entry = this.groups.get(group);
        if (entry) kept.push({ group, ...(entry.started ? { started: entry.started } : {}) });
        this.groups.delete(group);
      }
      if (kept.length > 0) this.closed.set(owner, kept);
      this.owners.delete(owner);
    }
  }

  /** Birth-verified job/group associations retained for a closed task's leftover sweep. */
  jobsForClose(owner: string): Array<{ group: number; started?: string }> {
    const retained = [...(this.closed.get(owner) ?? []), ...(this.pending.get(owner) ?? [])];
    if (!this.open(owner)) {
      for (const group of this.owners.get(owner) ?? []) {
        const entry = this.groups.get(group);
        if (entry) retained.push({ group, ...(entry.started ? { started: entry.started } : {}) });
      }
    }
    return retained;
  }

  /** Releases retained job/group associations once the task's leftover sweep has checked them. */
  releaseClosedJobs(
    owner: string,
    checked?: ReadonlyArray<{ group: number; started?: string }>,
  ): void {
    if (checked) {
      const current = this.closed.get(owner);
      if (current) {
        const remaining = current.filter(
          (entry) => !checked.some((c) => c.group === entry.group && c.started === entry.started),
        );
        if (remaining.length > 0) this.closed.set(owner, remaining);
        else this.closed.delete(owner);
      }
    } else {
      this.closed.delete(owner);
    }
    if (!this.open(owner)) {
      for (const group of this.owners.get(owner) ?? []) this.groups.delete(group);
      this.owners.delete(owner);
    }
  }
}

/**
 * The home's shell groups, each the crew's while its task is open and
 * forgotten once it closes or is removed.
 */
export function shellGroupsOf(tasks: Pick<TaskService, "get" | "onChange">): ShellGroups {
  const groups = new ShellGroups((owner) => {
    const record = tasks.get(owner);
    return record !== undefined && !TaskService.isClosed(record);
  });
  tasks.onChange(({ taskIds, removed }) => groups.forgetClosed([...taskIds, ...removed]));
  return groups;
}

/**
 * A Claude crewmate's shell told the task channel its process number
 * (`resources/axi-bin/infinitary-crew-shell`, which its client runs each
 * command through): keep its shell's group for `owner`. The client starts
 * each command's shell leading a process group of its own, and the shell
 * runs the program as itself, or, when it does not replace itself, as its
 * child; so the group kept is the one the program or its parent leads.
 * The client also runs its servers and hooks through the program, inside
 * the client's group, which neither they nor the client leads, so none of
 * those is kept.
 * The leader must be a program this app started, directly or through
 * programs it started (`appPid`), never the app itself, so no program can
 * name another's group; its birth stamp is kept with it, since the app
 * never hears that shell end.
 * Windows starts no group for the shell, so there the program itself, once
 * the app has checked it started it, leads a job the app makes, which
 * everything the command starts is in.
 */
export async function claimShellGroup(
  groups: Pick<ShellGroups, "add"> &
    Partial<Pick<ShellGroups, "isOpen" | "hasConflict" | "retainClosed" | "addPending">>,
  owner: string,
  pid: number,
  options: {
    appPid?: number;
    read?: () => Promise<ProcessReading[] | null>;
    platform?: NodeJS.Platform;
    taskRoots?: ReadonlyMap<number, string>;
    isAuthorized?: () => boolean;
    onRetained?: (started: string) => void;
    jobs?: {
      leadOwn: (
        pid: number,
        started?: string,
        rows?: readonly ProcessReading[],
      ) => Promise<{ started: string; adopted: boolean } | undefined>;
    };
  } = {},
): Promise<boolean> {
  const platform = options.platform ?? hostPlatform();
  if (platform === "win32" && groups.isOpen && !groups.isOpen(owner)) return false;
  if (platform === "win32" && options.isAuthorized && !options.isAuthorized()) return false;
  const preRootEntries =
    platform === "win32" && !options.taskRoots
      ? new Map(
          [...processRoots.read().keys()].map((rootPid) => [rootPid, processRoots.entryOf(rootPid)]),
        )
      : undefined;
  const rows = await (options.read ?? (platform === "win32" ? readWindowsTable : readProcesses))();
  if (!rows) return false;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const row = byPid.get(pid);
  if (!row || row.exited) return false;
  if (platform === "win32") {
    if (!row.started) return false;
    if (descendsFrom(pid, options.appPid ?? process.pid, byPid) !== true) return false;
    const protectedRoots = processRoots.protected();
    if (protectedRoots.has(pid)) return false;
    const roots = options.taskRoots ?? processRoots.read();
    let matchedOwner = false;
    for (const [rootPid, rootOwner] of roots) {
      const inSubtree = pid === rootPid || descendsFrom(pid, rootPid, byPid) === true;
      if (!inSubtree) continue;
      if (rootOwner !== owner) return false;
      const liveRoot = byPid.get(rootPid);
      if (!liveRoot || liveRoot.exited || !liveRoot.started) continue;
      if (!options.taskRoots) {
        const preEntry = preRootEntries?.get(rootPid);
        if (!preEntry || processRoots.entryOf(rootPid) !== preEntry) continue;
        const expectedBirth =
          processRoots.startedOf(rootPid) ??
          processRoots.recoverStarted(
            rootPid,
            {
              started: liveRoot.started,
              parent: liveRoot.parent,
              ...(liveRoot.bornMs !== undefined ? { bornMs: liveRoot.bornMs } : {}),
            },
            preEntry,
          );
        if (!expectedBirth || liveRoot.started !== expectedBirth) continue;
      }
      matchedOwner = true;
    }
    if (!matchedOwner) return false;
    if (groups.hasConflict?.(pid, owner, row.started)) return false;
    if (groups.isOpen && !groups.isOpen(owner)) return false;
    if (options.isAuthorized && !options.isAuthorized()) return false;
    const dropPending = groups.addPending?.(pid, owner, row.started);
    let result: { started: string; adopted: boolean } | undefined;
    try {
      result = await (options.jobs ?? windowsJobs).leadOwn(pid, row.started, rows);
    } finally {
      dropPending?.();
    }
    if (!result) return false;
    const stillOpen = !groups.isOpen || groups.isOpen(owner);
    const stillAuthorized = !options.isAuthorized || options.isAuthorized();
    if (!stillOpen || !stillAuthorized) {
      groups.retainClosed?.(pid, owner, result.started);
      options.onRetained?.(result.started);
      return false;
    }
    try {
      groups.add(pid, owner, result.started, true);
    } catch {
      groups.retainClosed?.(pid, owner, result.started);
      options.onRetained?.(result.started);
      return false;
    }
    return true;
  }
  const leader = row.group === pid ? row : byPid.get(row.parent);
  if (!leader || leader.exited || leader.pid !== row.group || leader.group !== leader.pid)
    return false;
  if (!leader.started) return false;
  if (descendsFrom(leader.pid, options.appPid ?? process.pid, byPid) !== true) return false;
  groups.add(leader.pid, owner, leader.started);
  return true;
}
