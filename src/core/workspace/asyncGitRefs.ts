import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DispatchBase } from "./workspaceService";

const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SECTION_HEADER_PATTERN = /^[ \t]*\[([^\]]+)\][ \t]*(?:[#;].*)?$/;
const VALID_SECTION_INNER_PATTERN = /^[A-Za-z0-9.-]+(?:[ \t]+"(?:[^"\\]|\\.)*")?$/;
const REMOTE_SECTION_HEADER_PATTERN = /^remote[ \t]+"([^"]+)"$/i;
const REMOTE_URL_PATTERN = /^[ \t]*url[ \t]*=[ \t]*[^ \t\r\n#;]/i;
const REPO_FORMAT_VERSION_PATTERN =
  /^[ \t]*repositoryformatversion(?:[ \t]*=[ \t]*([^#;]*?)[ \t]*(?:[#;].*)?|[ \t]*(?:[#;].*)?)$/i;
const CORE_BARE_PATTERN =
  /^[ \t]*bare(?:[ \t]*=[ \t]*([^#;]*?)[ \t]*(?:[#;].*)?|[ \t]*(?:[#;].*)?)$/i;
const CORE_WORKTREE_EMPTY_PATTERN =
  /^[ \t]*worktree(?:[ \t]*=[ \t]*(?:"[ \t]*"|[ \t]*(?:[#;].*)?)|[ \t]*(?:[#;].*)?)$/i;
const GIT_BOOLEAN_PATTERN = /^(?:true|yes|on|1|false|no|off|0)$/i;
const CONFIG_ASSIGNMENT_PATTERN =
  /^[ \t]*[A-Za-z][A-Za-z0-9-]*(?:[ \t]*=[ \t]*(?:"[^"\\]*"|[^"\\#;]*?)[ \t]*)?(?:[#;].*)?$/;
const INCLUDE_SECTION_PATTERN = /^[ \t]*\[include(?:if\b|[ \t]*\])/im;
const REFTABLE_CONFIG_PATTERN = /^[ \t]*refstorage[ \t]*=[ \t]*reftable\b/im;
const SIMPLE_BRANCH_PATTERN = /^[A-Za-z0-9._-]+$/;
const REF_TARGET_PATTERN = /^refs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const MAX_SYMREF_DEPTH = 5;
/** Bound packed-refs parsing so large files defer to Git off the fast path. */
export const MAX_PACKED_REFS_BYTES = 256 * 1024;
/** Bound individual metadata files (config, HEAD, loose refs, commondir) off the fast path. */
export const MAX_GIT_METADATA_BYTES = 64 * 1024;

export type VerifiedObjectEntry = {
  objectsKey: string;
  /** Whether the OID existed as a loose object when verified, so deleting it invalidates the entry. */
  looseExists: boolean;
};

export type VerifiedObjectStore = {
  objectsKey: string;
  oids: ReadonlyMap<string, boolean>;
};

/**
 * Resolve `dispatchBase(repo, remoteName, { fetch: false })` from `.git`
 * files using async `fs.promises` without spawning `git`, returning
 * `undefined` whenever `git` is needed (missing/uncertain remote config,
 * reftable, includes, alternates, ambiguous short branch names, unverified
 * commit OIDs, changed object stores, local != remote, large packed-refs,
 * or unreadable/invalid refs).
 */
export async function tryResolveDispatchBaseFast(
  repo: string,
  remoteName: string,
  verifiedStore?: VerifiedObjectStore,
  signal?: AbortSignal,
): Promise<DispatchBase | undefined> {
  if (signal?.aborted) throw signal.reason;
  const layout = await readGitLayout(repo, signal);
  if (!layout || signal?.aborted) return undefined;

  if (!(await hasTrustedRepositoryOwnership(repo, layout, signal))) return undefined;

  if (verifiedStore) {
    const objectsKey = await readObjectStoreKey(layout.commonDir);
    if (!objectsKey || objectsKey !== verifiedStore.objectsKey || signal?.aborted) return undefined;
  }

  const config = await readTextStrict(join(layout.commonDir, "config"), signal);
  if (config === null || config === undefined || signal?.aborted) return undefined;
  if (INCLUDE_SECTION_PATTERN.test(config) || REFTABLE_CONFIG_PATTERN.test(config)) {
    return undefined;
  }
  const reftable = await exists(join(layout.commonDir, "reftable"));
  if (reftable !== false || signal?.aborted) return undefined;

  // Only fast-path when `remoteName` is explicitly declared with a URL in this
  // repo's config; empty sections or external config delegate to Git.
  const remotes = parseRemoteNames(config);
  if (!remotes?.has(remoteName)) return undefined;

  const refs = createRefReader(layout.gitDir, layout.commonDir, signal);
  const headRaw = await readTextStrict(join(layout.gitDir, "HEAD"), signal);
  const headParsed =
    headRaw !== null && headRaw !== undefined ? parseLooseRefContent(headRaw) : null;
  if (!headParsed || headParsed.kind === "invalid" || signal?.aborted) return undefined;

  const name = await resolveDefaultBranchName(refs);
  if (name === undefined || signal?.aborted) return undefined;

  const [local, remote] = await Promise.all([
    refs.resolveCommitRef(`refs/heads/${name}`),
    refs.resolveCommitRef(`refs/remotes/${remoteName}/${name}`),
  ]);
  if (local === undefined || remote === undefined || signal?.aborted) return undefined;

  // When local === remote (or local is absent), localAhead is false without
  // checking pushurl or running `git merge-base --is-ancestor`.
  if (remote !== null && (local === null || local === remote)) {
    if (verifiedStore) {
      const wasLoose = verifiedStore.oids.get(remote);
      if (wasLoose === undefined) return undefined;
      if (wasLoose && (await hasLooseObject(layout.commonDir, remote)) !== true) return undefined;
    }
    return { sha: remote, ref: `${remoteName}/${name}`, fetch: "none" };
  }
  if (remote === null && local !== null) {
    if (verifiedStore) {
      const wasLoose = verifiedStore.oids.get(local);
      if (wasLoose === undefined) return undefined;
      if (wasLoose && (await hasLooseObject(layout.commonDir, local)) !== true) return undefined;
    }
    return { sha: local, ref: name, fetch: "none" };
  }
  return undefined;
}

/** Read the object-store fingerprint for `repo` without requiring an OID. */
export async function readRepoObjectStoreKey(
  repo: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const layout = await readGitLayout(repo, signal);
  return layout && !signal?.aborted ? readObjectStoreKey(layout.commonDir) : undefined;
}

/**
 * Snapshot `commonDir/objects`, `objects/pack`, and whether `oid` exists as a
 * loose object so deleting a loose commit or modifying/repacking packfiles
 * invalidates cached OIDs; repositories with `objects/info/alternates` defer to Git.
 */
export async function readRepoObjectStoreSnapshot(
  repo: string,
  oid: string,
  signal?: AbortSignal,
): Promise<VerifiedObjectEntry | undefined> {
  if (signal?.aborted) return undefined;
  const layout = await readGitLayout(repo, signal);
  if (!layout || signal?.aborted) return undefined;

  if (!(await hasTrustedRepositoryOwnership(repo, layout, signal))) return undefined;
  const objectsKey = await readObjectStoreKey(layout.commonDir);
  if (!objectsKey || signal?.aborted) return undefined;
  const looseExists = await hasLooseObject(layout.commonDir, oid);
  if (looseExists === undefined) return undefined;
  return { objectsKey, looseExists };
}

async function hasLooseObject(commonDir: string, oid: string): Promise<boolean | undefined> {
  return exists(join(commonDir, "objects", oid.slice(0, 2), oid.slice(2)));
}

async function readObjectStoreKey(commonDir: string): Promise<string | undefined> {
  const objectsDir = join(commonDir, "objects");
  const info = await stat(objectsDir).catch(() => null);
  if (!info?.isDirectory()) return undefined;
  const hasAlternates = await exists(join(objectsDir, "info", "alternates"));
  if (hasAlternates !== false) return undefined;
  const packInfo = await stat(join(objectsDir, "pack")).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR" ? null : undefined,
  );
  if (packInfo === undefined) return undefined;
  const packTag = packInfo
    ? `${packInfo.dev}:${packInfo.ino}:${packInfo.mtimeMs}:${packInfo.ctimeMs}`
    : "0";
  return `${info.dev}:${info.ino}:${info.ctimeMs}:${packTag}`;
}

async function hasTrustedRepositoryOwnership(
  repo: string,
  layout: GitLayout,
  signal?: AbortSignal,
): Promise<boolean> {
  // Windows ACL/SID trust cannot be established without native Git; defer there.
  if (typeof process.getuid !== "function") return false;
  const uid = process.getuid();
  const [repoInfo, dotGitInfo, gitInfo, commonInfo] = await Promise.all([
    stat(repo).catch(() => null),
    lstat(join(repo, ".git")).catch(() => null),
    stat(layout.gitDir).catch(() => null),
    stat(layout.commonDir).catch(() => null),
  ]);
  return (
    !signal?.aborted &&
    repoInfo !== null &&
    dotGitInfo !== null &&
    gitInfo !== null &&
    commonInfo !== null &&
    repoInfo.uid === uid &&
    dotGitInfo.uid === uid &&
    gitInfo.uid === uid &&
    commonInfo.uid === uid
  );
}

type GitLayout = { gitDir: string; commonDir: string };

function resolveCommonDir(gitDir: string, common: string | null): string | undefined {
  if (common === null) return gitDir;
  const stripped = common.replace(/\r?\n$/, "");
  if (!stripped || stripped !== stripped.trim()) return undefined;
  if (stripped.includes("\n") || stripped.includes("\r")) return undefined;
  return resolve(gitDir, stripped);
}

async function readGitLayout(repo: string, signal?: AbortSignal): Promise<GitLayout | undefined> {
  const dotGit = join(repo, ".git");
  const info = await stat(dotGit).catch(() => null);
  if (!info || signal?.aborted) return undefined;

  if (info.isDirectory()) {
    const common = await readTextStrict(join(dotGit, "commondir"), signal);
    if (common === undefined) return undefined;
    const commonDir = resolveCommonDir(dotGit, common);
    return commonDir ? { gitDir: dotGit, commonDir } : undefined;
  }
  if (!info.isFile()) return undefined;

  const content = await readTextStrict(dotGit, signal);
  if (!content || signal?.aborted) return undefined;
  const match = content.match(/^gitdir: ([^\r\n]+)(?:\r?\n)?$/);
  const rawDir = match?.[1];
  if (!rawDir || rawDir !== rawDir.trim()) return undefined;
  const gitDir = resolve(repo, rawDir);
  const common = await readTextStrict(join(gitDir, "commondir"), signal);
  if (common === undefined) return undefined;
  const commonDir = resolveCommonDir(gitDir, common);
  return commonDir ? { gitDir, commonDir } : undefined;
}

function trimConfigAscii(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

function parseRemoteNames(config: string): Set<string> | undefined {
  const names = new Set<string>();
  let currentRemote: string | undefined;
  let inCore = false;
  for (const line of config.split(/\r?\n/)) {
    // Line continuations can hide section-shaped text inside values; defer to Git.
    if (line.replace(/[ \t]+$/, "").endsWith("\\")) return undefined;
    if (line.replace(/^[ \t]+/, "").startsWith("[")) {
      const header = line.match(SECTION_HEADER_PATTERN);
      if (!header) return undefined;
      const inner = trimConfigAscii(header[1] ?? "");
      if (!VALID_SECTION_INNER_PATTERN.test(inner)) return undefined;
      if (/^extensions$/i.test(inner)) return undefined;
      inCore = /^core$/i.test(inner);
      const remoteMatch = inner.match(REMOTE_SECTION_HEADER_PATTERN);
      if (remoteMatch) {
        const name = remoteMatch[1];
        if (!name || name.includes("\\")) return undefined;
        currentRemote = name;
      } else {
        currentRemote = undefined;
      }
      continue;
    }
    if (/^[ \t]*(?:[#;].*)?$/.test(line)) continue;
    if (!CONFIG_ASSIGNMENT_PATTERN.test(line)) return undefined;
    if (inCore) {
      const versionMatch = line.match(REPO_FORMAT_VERSION_PATTERN);
      if (versionMatch && trimConfigAscii(versionMatch[1] ?? "") !== "0") return undefined;
      const bareMatch = line.match(CORE_BARE_PATTERN);
      if (bareMatch && bareMatch[1] !== undefined) {
        const rawBare = trimConfigAscii(bareMatch[1]).replace(/^"(.*)"$/, "$1");
        if (!GIT_BOOLEAN_PATTERN.test(rawBare)) return undefined;
      }
      if (CORE_WORKTREE_EMPTY_PATTERN.test(line)) return undefined;
    }
    if (currentRemote && REMOTE_URL_PATTERN.test(line)) {
      names.add(currentRemote);
    }
  }
  return names;
}

function parseLooseRefContent(
  content: string,
): { kind: "symref"; target: string } | { kind: "oid"; oid: string } | { kind: "invalid" } {
  const line = content.replace(/\r?\n$/, "");
  if (line.startsWith("ref: ")) {
    const target = line.slice(5).trim();
    return isValidRefTarget(target) ? { kind: "symref", target } : { kind: "invalid" };
  }
  return SHA_PATTERN.test(line) ? { kind: "oid", oid: line.toLowerCase() } : { kind: "invalid" };
}

function isValidRefTarget(target: string): boolean {
  if (!REF_TARGET_PATTERN.test(target) || target.includes("..")) {
    return false;
  }
  return target
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith(".") &&
        !segment.endsWith(".") &&
        !segment.endsWith(".lock"),
    );
}

type RefReader = {
  /** Returns target ref path, `null` if non-symbolic/missing, or `undefined` if unreadable/cyclic/invalid. */
  resolveSymbolicRef(refPath: string): Promise<string | null | undefined>;
  /** Returns OID, `null` if absent, or `undefined` if unreadable/invalid/bounded out. */
  resolveCommitRef(refPath: string): Promise<string | null | undefined>;
};

function createRefReader(gitDir: string, commonDir: string, signal?: AbortSignal): RefReader {
  let packedPromise: Promise<Map<string, string> | null> | undefined;

  const getPackedRefs = (): Promise<Map<string, string> | null> => {
    packedPromise ??= loadPackedRefs(commonDir, signal);
    return packedPromise;
  };

  const readLoose = (refPath: string): Promise<string | null | undefined> => {
    const base = refPath === "HEAD" ? gitDir : commonDir;
    return readTextStrict(join(base, ...refPath.split("/")), signal);
  };

  const resolveSymbolicRef = async (
    refPath: string,
    depth = 0,
  ): Promise<string | null | undefined> => {
    if (depth > MAX_SYMREF_DEPTH) return undefined;
    const content = await readLoose(refPath);
    if (content === undefined) return undefined;
    if (content === null) return null;
    const parsed = parseLooseRefContent(content);
    if (parsed.kind === "invalid") return undefined;
    if (parsed.kind !== "symref") return null;
    // Follow chained symbolic refs as `git symbolic-ref` does.
    const next = await resolveSymbolicRef(parsed.target, depth + 1);
    if (next === undefined) return undefined;
    return next ?? parsed.target;
  };

  const resolveCommitRef = async (
    refPath: string,
    depth = 0,
  ): Promise<string | null | undefined> => {
    if (depth > MAX_SYMREF_DEPTH) return undefined;
    const content = await readLoose(refPath);
    // An unreadable loose ref must defer to Git rather than falling back to packed-refs.
    if (content === undefined) return undefined;
    if (content !== null) {
      const parsed = parseLooseRefContent(content);
      if (parsed.kind === "invalid") return undefined;
      if (parsed.kind === "symref") return resolveCommitRef(parsed.target, depth + 1);
      return parsed.oid;
    }
    const packed = await getPackedRefs();
    if (packed === null) return undefined;
    return packed.get(refPath) ?? null;
  };

  return { resolveSymbolicRef, resolveCommitRef };
}

/**
 * Read at most `MAX_PACKED_REFS_BYTES` directly from the open file handle so
 * concurrent Git maintenance replacing `packed-refs` cannot bypass a size cap.
 */
async function loadPackedRefs(
  commonDir: string,
  signal?: AbortSignal,
): Promise<Map<string, string> | null> {
  const content = await readTextBounded(
    join(commonDir, "packed-refs"),
    MAX_PACKED_REFS_BYTES,
    signal,
  );
  if (content === null) return new Map();
  if (content === undefined) return null;
  const refs = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space <= 0) return null;
    const sha = line.slice(0, space);
    const ref = line.slice(space + 1).trim();
    if (!ref || !SHA_PATTERN.test(sha)) return null;
    refs.set(ref, sha.toLowerCase());
  }
  return refs;
}

async function resolveDefaultBranchName(refs: RefReader): Promise<string | undefined> {
  const originHead = await refs.resolveSymbolicRef("refs/remotes/origin/HEAD");
  if (originHead === undefined) return undefined;
  if (originHead) {
    if (!originHead.startsWith("refs/remotes/origin/")) return undefined;
    const branch = originHead.slice("refs/remotes/origin/".length);
    if (!SIMPLE_BRANCH_PATTERN.test(branch)) return undefined;
    // Defer to Git if any colliding ref shares `origin/<branch>`.
    const collisions = await Promise.all([
      refs.resolveCommitRef(`refs/heads/origin/${branch}`),
      refs.resolveCommitRef(`refs/tags/origin/${branch}`),
      refs.resolveCommitRef(`refs/origin/${branch}`),
    ]);
    if (collisions.some((entry) => entry !== null)) return undefined;
    return branch;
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
  if (headTarget === undefined) return undefined;
  if (headTarget) {
    if (!headTarget.startsWith("refs/heads/")) return undefined;
    const branch = headTarget.slice("refs/heads/".length);
    if (!SIMPLE_BRANCH_PATTERN.test(branch)) return undefined;
    const collisions = await Promise.all([
      refs.resolveCommitRef(`refs/tags/${branch}`),
      refs.resolveCommitRef(`refs/${branch}`),
      refs.resolveSymbolicRef(`refs/remotes/${branch}`),
      refs.resolveCommitRef(`refs/remotes/${branch}`),
      refs.resolveSymbolicRef(`refs/remotes/${branch}/HEAD`),
      refs.resolveCommitRef(`refs/remotes/${branch}/HEAD`),
    ]);
    if (collisions.some((entry) => entry !== null)) return undefined;
    return branch;
  }
  return "main";
}

/**
 * Returns file text within `maxBytes`, `null` when absent (`ENOENT`/`ENOTDIR`),
 * or `undefined` when unreadable or oversized so callers defer to Git.
 */
async function readTextBounded(
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null | undefined> {
  if (signal?.aborted) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      if (signal?.aborted) return undefined;
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return undefined;
    return buffer.subarray(0, offset).toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readTextStrict(
  path: string,
  signal?: AbortSignal,
): Promise<string | null | undefined> {
  return readTextBounded(path, MAX_GIT_METADATA_BYTES, signal);
}

/** Returns whether `path` exists, or `undefined` if probing failed with a non-ENOENT error. */
async function exists(path: string): Promise<boolean | undefined> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
  }
}
