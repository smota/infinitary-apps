import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor } from "../paths";
import { MAX_PACKED_REFS_BYTES, tryResolveDispatchBaseFast } from "./asyncGitRefs";
import { git } from "./git";
import * as gitProcess from "./gitProcess";
import { WorkspaceService } from "./workspaceService";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

vi.setConfig({ testTimeout: 15_000 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function commitFile(dir: string, name: string, content: string, message: string) {
  writeFileSync(join(dir, name), content);
  await git(dir, ["add", name]);
  await git(dir, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

async function initRemoteAndClone(branch = "main") {
  const origin = scratchDir("infinitary-fast-refs-origin-");
  const clone = scratchDir("infinitary-fast-refs-clone-");
  await git(origin, ["init", "-q", "--bare", "-b", branch]);
  await git(clone, ["clone", "-q", origin, "."]);
  const sha = await commitFile(clone, "README.md", "hello\n", "init");
  await git(clone, ["push", "-q", "-u", "origin", branch]);
  await git(clone, ["remote", "set-head", "origin", branch]);
  return { origin, clone, sha };
}

describe("async git ref resolution for dispatchBase({ fetch: false })", () => {
  it("resolves origin/HEAD, chained symrefs, loose refs, and packed-refs with zero git spawns on steady-state reads", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone, sha } = await initRemoteAndClone("trunk");
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");

    // First read verifies the commit OID via Git; second read hits the fast path with 0 spawns.
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Chained symbolic ref: origin/HEAD -> origin/alias -> origin/trunk
    await git(clone, ["symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/trunk"]);
    await git(clone, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/alias"]);
    await git(clone, ["pack-refs", "--all"]);
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("matches native git on main/master fallback and worktrees with zero git spawns", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone, sha } = await initRemoteAndClone("master");
    await git(clone, ["remote", "set-head", "origin", "--delete"]);
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");

    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    expect(spawnSpy).not.toHaveBeenCalled();

    const worktree = scratchDir("infinitary-fast-refs-wt-");
    await git(clone, ["worktree", "add", "-q", worktree, "-b", "feature/wt"]);
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(worktree, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("defers divergence, dot-syntax remote config, include config, reftable, invalid loose refs, and oversized packed-refs to git", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));

    // Local-ahead / diverged
    const { clone } = await initRemoteAndClone("main");
    const aheadSha = await commitFile(clone, "ahead.txt", "ahead\n", "local ahead");
    expect(await tryResolveDispatchBaseFast(clone, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha: aheadSha,
      ref: "main",
      fetch: "none",
    });

    // [remote.origin] dot-syntax config without [remote "origin"]
    const { clone: dotRemote, sha: dotSha } = await initRemoteAndClone("main");
    const dotConfigPath = join(dotRemote, ".git", "config");
    const originalConfig = await import("node:fs/promises").then((fs) =>
      fs.readFile(dotConfigPath, "utf8"),
    );
    writeFileSync(dotConfigPath, originalConfig.replace('[remote "origin"]', "[remote.origin]"));
    expect(await tryResolveDispatchBaseFast(dotRemote, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(dotRemote, "origin", { fetch: false })).toEqual({
      sha: dotSha,
      ref: "origin/main",
      fetch: "none",
    });

    // [include] config
    const { clone: withInclude, sha: includeSha } = await initRemoteAndClone("main");
    appendFileSync(join(withInclude, ".git", "config"), "\n[include]\n\tpath = extra.cfg\n");
    expect(await tryResolveDispatchBaseFast(withInclude, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(withInclude, "origin", { fetch: false })).toEqual({
      sha: includeSha,
      ref: "origin/main",
      fetch: "none",
    });

    // Reftable marker
    const { clone: withReftable } = await initRemoteAndClone("main");
    mkdirSync(join(withReftable, ".git", "reftable"), { recursive: true });
    expect(await tryResolveDispatchBaseFast(withReftable, "origin")).toBeUndefined();

    // Corrupt/invalid loose ref must not fall back to stale packed-refs
    const { clone: stalePack } = await initRemoteAndClone("main");
    await git(stalePack, ["pack-refs", "--all"]);
    mkdirSync(join(stalePack, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(stalePack, ".git", "refs", "heads", "main"), "not-a-valid-sha\n");
    expect(await tryResolveDispatchBaseFast(stalePack, "origin")).toBeUndefined();

    // Oversized packed-refs defers to git
    const { clone: bigPack } = await initRemoteAndClone("main");
    await git(bigPack, ["pack-refs", "--all"]);
    appendFileSync(
      join(bigPack, ".git", "packed-refs"),
      "# padding\n".repeat(Math.ceil(MAX_PACKED_REFS_BYTES / 10) + 1),
    );
    expect(await tryResolveDispatchBaseFast(bigPack, "origin")).toBeUndefined();
  });
});
