import { access, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DispatchBase } from "./workspaceService";

const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const REMOTE_SECTION_PATTERN = /^\s*\[remote\s+"([^"]+)"\]/gim;
const INCLUDE_SECTION_PATTERN = /^\s*\[include(?:if\b|\s*\])/im;
const REFTABLE_CONFIG_PATTERN = /^\s*refstorage\s*=\s*reftable\b/im;
const MAX_SYMREF_DEPTH = 5;

/**
 * Resolve `dispatchBase(repo, remoteName, { fetch: false })` from `.git`
 * files using async `fs.promises` without spawning `git`, returning
 * `undefined` whenever `git` is needed (reftable, includes, local != remote,
 * missing/unborn refs, or unreadable repository metadata).
 */
export async function tryResolveDispatchBaseFast(
  repo: string,
  remoteName: string,
): Promise<DispatchBase | undefined> {
  const layout = await readGitLayout(repo);
  if (!layout) return undefined;

  const config = await readText(join(layout.commonDir, "config"));
  if (config === null) return undefined;
  if (INCLUDE_SECTION_PATTERN.test(config) || REFTABLE_CONFIG_PATTERN.test(config)) {
    return undefined;
  }
  if (await exists(join(layout.commonDir, "reftable"))) return undefined;

  const remotes = parseRemoteNames(config);
  if (!remotes) return undefined;
  const hasRemote = remotes.has(remoteName);

  const refs = createRefReader(layout.gitDir, layout.commonDir);
  const name = await resolveDefaultBranchName(refs);
  if (name === undefined) return undefined;

  if (!hasRemote) {
    const sha = await refs.resolveCommitRef(`refs/heads/${name}`);
    if (sha === undefined) return undefined;
    if (sha) return { sha, ref: name, fetch: "none" };
    return undefined;
  }

  const [local, remote] = await Promise.all([
    refs.resolveCommitRef(`refs/heads/${name}`),
    refs.resolveCommitRef(`refs/remotes/${remoteName}/${name}`),
  ]);
  if (local === undefined || remote === undefined) return undefined;

  // When local === remote (or local is absent), localAhead is false without
  // checking pushurl or running `git merge-base --is-ancestor`.
  if (remote !== null && (local === null || local === remote)) {
    return { sha: remote, ref: `${remoteName}/${name}`, fetch: "none" };
  }
  if (remote === null && local !== null) {
    return { sha: local, ref: name, fetch: "none" };
  }
  return undefined;
}

type GitLayout = { gitDir: string; commonDir: string };

async function readGitLayout(repo: string): Promise<GitLayout | undefined> {
  const dotGit = join(repo, ".git");
  const info = await stat(dotGit).catch(() => null);
  if (!info) return undefined;

  if (info.isDirectory()) {
    const common = await readText(join(dotGit, "commondir"));
    const commonDir = common ? resolve(dotGit, common.trim()) : dotGit;
    return { gitDir: dotGit, commonDir };
  }
  if (!info.isFile()) return undefined;

  const content = await readText(dotGit);
  const rawDir = content?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!rawDir) return undefined;
  const gitDir = resolve(repo, rawDir);
  const common = await readText(join(gitDir, "commondir"));
  const commonDir = common ? resolve(gitDir, common.trim()) : gitDir;
  return { gitDir, commonDir };
}

function parseRemoteNames(config: string): Set<string> | undefined {
  const names = new Set<string>();
  REMOTE_SECTION_PATTERN.lastIndex = 0;
  for (const match of config.matchAll(REMOTE_SECTION_PATTERN)) {
    const name = match[1];
    if (!name || name.includes("\\")) return undefined;
    names.add(name);
  }
  return names;
}

type RefReader = {
  resolveSymbolicRef(refPath: string): Promise<string | null>;
  resolveCommitRef(refPath: string): Promise<string | null | undefined>;
};

function createRefReader(gitDir: string, commonDir: string): RefReader {
  let packedPromise: Promise<Map<string, string> | null> | undefined;

  const getPackedRefs = (): Promise<Map<string, string> | null> => {
    packedPromise ??= loadPackedRefs(commonDir);
    return packedPromise;
  };

  const readLoose = (refPath: string): Promise<string | null> => {
    const base = refPath === "HEAD" ? gitDir : commonDir;
    return readText(join(base, ...refPath.split("/")));
  };

  const resolveSymbolicRef = async (refPath: string): Promise<string | null> => {
    const content = await readLoose(refPath);
    if (!content) return null;
    const trimmed = content.trim();
    return trimmed.startsWith("ref:") ? trimmed.slice(4).trim() : null;
  };

  const resolveCommitRef = async (
    refPath: string,
    depth = 0,
  ): Promise<string | null | undefined> => {
    if (depth > MAX_SYMREF_DEPTH) return undefined;
    const content = await readLoose(refPath);
    if (content !== null) {
      const trimmed = content.trim();
      if (trimmed.startsWith("ref:")) {
        return resolveCommitRef(trimmed.slice(4).trim(), depth + 1);
      }
      return SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
    }
    const packed = await getPackedRefs();
    if (packed === null) return undefined;
    return packed.get(refPath) ?? null;
  };

  return { resolveSymbolicRef, resolveCommitRef };
}

async function loadPackedRefs(commonDir: string): Promise<Map<string, string> | null> {
  try {
    const content = await readFile(join(commonDir, "packed-refs"), "utf8");
    const refs = new Map<string, string>();
    for (const line of content.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const sha = line.slice(0, space);
      const ref = line.slice(space + 1).trim();
      if (ref && SHA_PATTERN.test(sha)) refs.set(ref, sha.toLowerCase());
    }
    return refs;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? new Map() : null;
  }
}

async function resolveDefaultBranchName(refs: RefReader): Promise<string | undefined> {
  const originHead = await refs.resolveSymbolicRef("refs/remotes/origin/HEAD");
  if (originHead?.startsWith("refs/remotes/origin/")) {
    return originHead.slice("refs/remotes/origin/".length);
  }
  for (const name of ["main", "master"]) {
    const [remoteSha, localSha] = await Promise.all([
      refs.resolveCommitRef(`refs/remotes/origin/${name}`),
      refs.resolveCommitRef(`refs/heads/${name}`),
    ]);
    if (remoteSha === undefined || localSha === undefined) return undefined;
    if (remoteSha || localSha) return name;
  }
  const headTarget = await refs.resolveSymbolicRef("HEAD");
  if (headTarget?.startsWith("refs/heads/")) {
    return headTarget.slice("refs/heads/".length);
  }
  return "main";
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
