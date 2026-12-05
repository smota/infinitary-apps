import { execFile as execFileCallback, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);

import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor } from "../paths";
import {
  MAX_GIT_METADATA_BYTES,
  MAX_PACKED_REFS_BYTES,
  readRepoObjectStoreSnapshot,
  tryResolveDispatchBaseFast,
} from "./asyncGitRefs";
import { git } from "./git";
import * as gitProcess from "./gitProcess";
import { WorkspaceService } from "./workspaceService";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

vi.setConfig({ testTimeout: 30_000 });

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

async function probeReftableSupport(): Promise<boolean> {
  const probe = scratchDir("infinitary-reftable-probe-");
  try {
    await git(probe, ["init", "-q", "--bare", "--ref-format=reftable"]);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/unknown option.*ref-format|invalid.*ref-format|unsupported.*ref.*format/i.test(detail)) {
      return false;
    }
    throw error;
  }
}

describe("async git ref resolution for dispatchBase({ fetch: false })", () => {
  it("resolves origin/HEAD, chained symrefs, loose refs, and packed-refs (zero git spawns on POSIX steady state)", async () => {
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
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    }

    // Chained symbolic ref: origin/HEAD -> origin/alias -> origin/trunk
    await git(clone, ["symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/trunk"]);
    await git(clone, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/alias"]);
    await git(clone, ["pack-refs", "--all"]);
    spawnSpy.mockClear();
    const packedWorkerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      packedWorkerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    expect(
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(clone, "origin", { fetch: false }),
      ),
    ).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    } else if (process.platform === "win32") {
      expect(packedWorkerLaunches.length).toBeGreaterThan(0);
      expect(packedWorkerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
    gitProcess.setGitProcessLaunchObserver(undefined);
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    }

    // Per-repo verification isolation: a second clone with the same OID still verifies locally first.
    const secondClone = scratchDir("infinitary-fast-refs-clone2-");
    await git(secondClone, ["clone", "-q", join(clone), "."]);
    spawnSpy.mockClear();
    await workspace.dispatchBase(secondClone, "origin", { fetch: false });
    expect(spawnSpy).toHaveBeenCalled();

    // Disappearing warmed loose object: deleting the loose commit during
    // verification (after native `rev-parse` succeeds, before caching) must not
    // cache the missing OID as packed.
    const { clone: looseRepo, sha: looseSha } = await initRemoteAndClone("main");
    spawnSpy.mockRestore();
    const realRunGit = gitProcess.runGitProcess;
    let deletedDuringVerify = false;
    const looseSpy = vi
      .spyOn(gitProcess, "runGitProcess")
      .mockImplementation(async (file, args, options) => {
        const out = await realRunGit(file, args, options);
        if (
          !deletedDuringVerify &&
          args.includes(looseRepo) &&
          args.includes("rev-parse") &&
          args.some((arg) => arg.startsWith("refs/remotes/origin/main")) &&
          out.trim() === looseSha
        ) {
          deletedDuringVerify = true;
          rmSync(join(looseRepo, ".git", "objects", looseSha.slice(0, 2), looseSha.slice(2)), {
            force: true,
          });
        }
        return out;
      });
    expect(await workspace.dispatchBase(looseRepo, "origin", { fetch: false })).toEqual({
      sha: looseSha,
      ref: "origin/main",
      fetch: "none",
    });
    expect(deletedDuringVerify).toBe(true);
    await expect(workspace.dispatchBase(looseRepo, "origin", { fetch: false })).rejects.toThrow();
    looseSpy.mockRestore();

    // Object-store invalidation: repacking objects/pack re-verifies via Git.
    await git(secondClone, ["repack", "-adq"]);
    const repackSpy = vi.spyOn(gitProcess, "runGitProcess");
    await workspace.dispatchBase(secondClone, "origin", { fetch: false });
    expect(repackSpy).toHaveBeenCalled();

    // Repositories with objects/info/alternates defer to Git.
    mkdirSync(join(secondClone, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(secondClone, ".git", "objects", "info", "alternates"), "");
    repackSpy.mockClear();
    await workspace.dispatchBase(secondClone, "origin", { fetch: false });
    expect(repackSpy).toHaveBeenCalled();
  });

  it("matches native git on main/master fallback and worktrees (zero git spawns on POSIX)", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone, sha } = await initRemoteAndClone("master");
    await git(clone, ["remote", "set-head", "origin", "--delete"]);
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");
    const workerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      workerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    const backgroundDispatchBase = (repoPath: string) =>
      gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(repoPath, "origin", { fetch: false }),
      );

    expect(await backgroundDispatchBase(clone)).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    spawnSpy.mockClear();
    workerLaunches.length = 0;
    expect(await backgroundDispatchBase(clone)).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    } else if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }

    const worktree = scratchDir("infinitary-fast-refs-wt-");
    await git(clone, ["worktree", "add", "-q", worktree, "-b", "feature/wt"]);
    expect(await backgroundDispatchBase(worktree)).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    spawnSpy.mockClear();
    workerLaunches.length = 0;
    expect(await backgroundDispatchBase(worktree)).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    } else if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
  });

  it("preserves native git parity on divergence, local-ahead, local-only, detached HEAD, and ambiguous branch names", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const workerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      workerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    const backgroundDispatchBase = (repoPath: string) =>
      gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(repoPath, "origin", { fetch: false }),
      );

    // True divergence: origin advances on writer, clone commits locally -> origin/main wins.
    const { origin, clone } = await initRemoteAndClone("main");
    const writer = scratchDir("infinitary-fast-refs-writer-");
    await git(writer, ["clone", "-q", origin, "."]);
    const remoteSha = await commitFile(writer, "remote.txt", "remote\n", "remote commit");
    await git(writer, ["push", "-q", "origin", "main"]);
    await git(clone, ["fetch", "-q", "origin"]);
    await commitFile(clone, "local.txt", "local\n", "local diverge");
    workerLaunches.length = 0;
    expect(await backgroundDispatchBase(clone)).toEqual({
      sha: remoteSha,
      ref: "origin/main",
      fetch: "none",
    });
    if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }

    // Local-only repository (no origin remote)
    const localOnly = scratchDir("infinitary-fast-refs-local-");
    await git(localOnly, ["init", "-q", "-b", "main"]);
    const localSha = await commitFile(localOnly, "a.txt", "1\n", "local init");
    workerLaunches.length = 0;
    expect(await backgroundDispatchBase(localOnly)).toEqual({
      sha: localSha,
      ref: "main",
      fetch: "none",
    });
    if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }

    // Detached HEAD without main/master
    const detached = scratchDir("infinitary-fast-refs-detached-");
    await git(detached, ["init", "-q", "-b", "topic"]);
    const detachedSha = await commitFile(detached, "t.txt", "t\n", "topic");
    await git(detached, ["checkout", "-q", "--detach"]);
    await git(detached, ["branch", "-D", "topic"]);
    workerLaunches.length = 0;
    expect(await backgroundDispatchBase(detached)).toEqual({
      sha: detachedSha,
      ref: "HEAD",
      fetch: "none",
    });
    if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }

    // Ambiguous branch/tag names: refs/heads/origin/trunk and refs/tags/origin/trunk
    const { clone: ambiguous, sha: ambSha } = await initRemoteAndClone("trunk");
    await git(ambiguous, ["branch", "origin/trunk", ambSha]);
    await workspace.dispatchBase(ambiguous, "origin", { fetch: false });
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");
    const resolved = await workspace.dispatchBase(ambiguous, "origin", { fetch: false });
    expect(spawnSpy).toHaveBeenCalled();
    expect(resolved).toEqual({
      sha: ambSha,
      ref: "origin/trunk",
      fetch: "none",
    });

    // Tag collision on origin/HEAD and HEAD fallback
    const { clone: tagAmb, sha: tagSha } = await initRemoteAndClone("trunk");
    await git(tagAmb, ["tag", "origin/trunk", tagSha]);
    await workspace.dispatchBase(tagAmb, "origin", { fetch: false });
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(tagAmb, "origin", { fetch: false })).toEqual({
      sha: tagSha,
      ref: "origin/trunk",
      fetch: "none",
    });
    expect(spawnSpy).toHaveBeenCalled();

    const { clone: headTagRepo, sha: devSha } = await initRemoteAndClone("dev");
    await git(headTagRepo, ["remote", "set-head", "origin", "--delete"]);
    await git(headTagRepo, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    await git(headTagRepo, ["tag", "dev", devSha]);
    await workspace.dispatchBase(headTagRepo, "origin", { fetch: false });
    spawnSpy.mockClear();
    expect(await workspace.dispatchBase(headTagRepo, "origin", { fetch: false })).toEqual({
      sha: devSha,
      ref: "HEAD",
      fetch: "none",
    });
    expect(spawnSpy).toHaveBeenCalled();
  });

  it("defers dot-syntax remote config, include config, reftable, invalid loose refs, and oversized packed-refs to git", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));

    // [remote.origin] dot-syntax config without [remote "origin"]
    const { clone: dotRemote, sha: dotSha } = await initRemoteAndClone("main");
    const dotConfigPath = join(dotRemote, ".git", "config");
    writeFileSync(
      dotConfigPath,
      readFileSync(dotConfigPath, "utf8").replace('[remote "origin"]', "[remote.origin]"),
    );
    expect(await workspace.dispatchBase(dotRemote, "origin", { fetch: false })).toEqual({
      sha: dotSha,
      ref: "origin/main",
      fetch: "none",
    });

    // Empty [remote "origin"] followed by [core] ; comment with url = (or line
    // continuation) must not treat origin as configured: create all objects first,
    // warm `remoteTip` on `main`, then switch to `other`, delete `main`, and verify `HEAD` wins.
    const { clone: emptyRemote, sha: remoteTip } = await initRemoteAndClone("main");
    await git(emptyRemote, ["checkout", "-q", "-b", "other"]);
    const otherTip = await commitFile(emptyRemote, "other.txt", "other\n", "other tip");
    await git(emptyRemote, ["checkout", "-q", "main"]);
    await workspace.dispatchBase(emptyRemote, "origin", { fetch: false });
    await git(emptyRemote, ["checkout", "-q", "other"]);
    await git(emptyRemote, ["branch", "-D", "main"]);
    writeFileSync(
      join(emptyRemote, ".git", "config"),
      '[remote "origin"]\n[core] ; comment\n\turl = https://example.com/repo.git\n',
    );
    expect(await workspace.dispatchBase(emptyRemote, "origin", { fetch: false })).toEqual({
      sha: otherTip,
      ref: "HEAD",
      fetch: "none",
    });
    writeFileSync(
      join(emptyRemote, ".git", "config"),
      '[core]\n\tcomment = continued \\\n[remote "origin"]\n\turl = https://example.com/repo.git\n',
    );
    expect(await workspace.dispatchBase(emptyRemote, "origin", { fetch: false })).toEqual({
      sha: otherTip,
      ref: "HEAD",
      fetch: "none",
    });
    expect(otherTip).not.toBe(remoteTip);

    // [include] config
    const { clone: withInclude, sha: includeSha } = await initRemoteAndClone("main");
    appendFileSync(join(withInclude, ".git", "config"), "\n[include]\n\tpath = extra.cfg\n");
    expect(await workspace.dispatchBase(withInclude, "origin", { fetch: false })).toEqual({
      sha: includeSha,
      ref: "origin/main",
      fetch: "none",
    });

    // Invalid symbolic ref targets (dot-prefixed, trailing dot, intermediate .lock)
    // chain to a valid `refs/remotes/origin/main` so only the early target validator rejects them.
    const { clone: badTarget, sha: badTargetSha } = await initRemoteAndClone("main");
    const badSnap = await readRepoObjectStoreSnapshot(badTarget, badTargetSha);
    if (typeof process.getuid === "function") {
      if (!badSnap) throw new Error("Expected object store snapshot");
      const badStore = {
        objectsKey: badSnap.objectsKey,
        oids: new Map([[badTargetSha, badSnap.looseExists]]),
      };
      for (const invalidTarget of [
        "refs/remotes/origin/.hidden",
        "refs/remotes/origin/trailing.",
        "refs/remotes/origin/foo.lock/bar",
      ]) {
        const targetFile = join(badTarget, ".git", ...invalidTarget.split("/"));
        mkdirSync(join(targetFile, ".."), { recursive: true });
        writeFileSync(targetFile, "ref: refs/remotes/origin/main\n");
        writeFileSync(
          join(badTarget, ".git", "refs", "remotes", "origin", "HEAD"),
          `ref: ${invalidTarget}\n`,
        );
        expect(await tryResolveDispatchBaseFast(badTarget, "origin", badStore)).toBeUndefined();
      }
    } else {
      expect(badSnap).toBeUndefined();
      expect(await tryResolveDispatchBaseFast(badTarget, "origin")).toBeUndefined();
    }

    // Corrupt/invalid loose ref must not fall back to stale packed-refs
    const { clone: stalePack, sha: staleSha } = await initRemoteAndClone("main");
    await git(stalePack, ["pack-refs", "--all"]);
    const staleSnap = await readRepoObjectStoreSnapshot(stalePack, staleSha);
    mkdirSync(join(stalePack, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(stalePack, ".git", "refs", "heads", "main"), "not-a-valid-sha\n");
    if (typeof process.getuid === "function") {
      if (!staleSnap) throw new Error("Expected object store snapshot");
      expect(
        await tryResolveDispatchBaseFast(stalePack, "origin", {
          objectsKey: staleSnap.objectsKey,
          oids: new Map([[staleSha, staleSnap.looseExists]]),
        }),
      ).toBeUndefined();
    } else {
      expect(staleSnap).toBeUndefined();
      expect(await tryResolveDispatchBaseFast(stalePack, "origin")).toBeUndefined();
    }

    // Warmed oversized packed-refs defers to git (verified via Git launch) and still resolves
    const { clone: bigPack, sha: bigSha } = await initRemoteAndClone("main");
    await git(bigPack, ["pack-refs", "--all"]);
    expect(await workspace.dispatchBase(bigPack, "origin", { fetch: false })).toEqual({
      sha: bigSha,
      ref: "origin/main",
      fetch: "none",
    });
    const padCount = Math.ceil(MAX_PACKED_REFS_BYTES / 50) + 1;
    appendFileSync(
      join(bigPack, ".git", "packed-refs"),
      Array.from({ length: padCount }, (_, i) => `${bigSha} refs/tags/pad-${i}\n`).join(""),
    );
    const bigPackSpy = vi.spyOn(gitProcess, "runGitProcess");
    const bigPackWorkerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      bigPackWorkerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    expect(
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(bigPack, "origin", { fetch: false }),
      ),
    ).toEqual({
      sha: bigSha,
      ref: "origin/main",
      fetch: "none",
    });
    expect(bigPackSpy).toHaveBeenCalled();
    if (process.platform === "win32") {
      expect(bigPackWorkerLaunches.length).toBeGreaterThan(0);
      expect(bigPackWorkerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
    gitProcess.setGitProcessLaunchObserver(undefined);
    bigPackSpy.mockRestore();

    // Warmed oversized config metadata defers to git (verified via Git launch) and still resolves
    const { clone: bigConfig, sha: bigConfigSha } = await initRemoteAndClone("main");
    expect(await workspace.dispatchBase(bigConfig, "origin", { fetch: false })).toEqual({
      sha: bigConfigSha,
      ref: "origin/main",
      fetch: "none",
    });
    appendFileSync(
      join(bigConfig, ".git", "config"),
      `# ${"x".repeat(MAX_GIT_METADATA_BYTES + 128)}\n`,
    );
    const bigConfigSpy = vi.spyOn(gitProcess, "runGitProcess");
    expect(await workspace.dispatchBase(bigConfig, "origin", { fetch: false })).toEqual({
      sha: bigConfigSha,
      ref: "origin/main",
      fetch: "none",
    });
    expect(bigConfigSpy).toHaveBeenCalled();
    bigConfigSpy.mockRestore();
  });

  it("defers real reftable repositories to git", async (ctx) => {
    const supported = await probeReftableSupport();
    if (!supported) {
      if (process.env.INFINITARY_PERF_BUDGETS === "1") {
        throw new Error("Windows proof requires git with --ref-format=reftable support.");
      }
      ctx.skip();
      return;
    }
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-rt-app-")));
    const reftableOrigin = scratchDir("infinitary-fast-refs-reftable-origin-");
    const reftableClone = scratchDir("infinitary-fast-refs-reftable-clone-");
    await git(reftableOrigin, ["init", "-q", "--bare", "--ref-format=reftable", "-b", "main"]);
    await git(reftableClone, ["clone", "-q", "--ref-format=reftable", reftableOrigin, "."]);
    const reftableSha = await commitFile(reftableClone, "r.txt", "reftable\n", "reftable init");
    await git(reftableClone, ["push", "-q", "-u", "origin", "main"]);
    await git(reftableClone, ["remote", "set-head", "origin", "main"]);
    const reftableWorkerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      reftableWorkerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    expect(
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(reftableClone, "origin", { fetch: false }),
      ),
    ).toEqual({
      sha: reftableSha,
      ref: "origin/main",
      fetch: "none",
    });
    if (process.platform === "win32") {
      expect(reftableWorkerLaunches.length).toBeGreaterThan(0);
      expect(reftableWorkerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
    gitProcess.setGitProcessLaunchObserver(undefined);
  });

  it("defers to native Git when a disposable checkout becomes unreadable or refused", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-refuse-")));
    const { clone, sha } = await initRemoteAndClone("main");
    const workerLaunches: Array<{ inWorker: boolean | undefined }> = [];
    gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
      workerLaunches.push({ inWorker });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    expect(
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(clone, "origin", { fetch: false }),
      ),
    ).toEqual({
      sha,
      ref: "origin/main",
      fetch: "none",
    });
    if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
    // Corrupt HEAD so native Git refuses the checkout; worker dispatchBase must fail rather than returning warmed state.
    writeFileSync(join(clone, ".git", "HEAD"), "invalid-head-content\n");
    workerLaunches.length = 0;
    await expect(
      gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(clone, "origin", { fetch: false }),
      ),
    ).rejects.toThrow();
    if (process.platform === "win32") {
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((entry) => entry.inWorker === true)).toBe(true);
    }
    gitProcess.setGitProcessLaunchObserver(undefined);

    // Leading whitespace before `ref:` is also rejected by native Git and must fail on both paths.
    const { clone: wsHead, sha: wsSha } = await initRemoteAndClone("main");
    expect(await workspace.dispatchBase(wsHead, "origin", { fetch: false })).toEqual({
      sha: wsSha,
      ref: "origin/main",
      fetch: "none",
    });
    const wsSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(wsHead, wsSha)
        : undefined;
    writeFileSync(join(wsHead, ".git", "HEAD"), "  ref: refs/heads/main\n");
    if (wsSnap) {
      expect(
        await tryResolveDispatchBaseFast(wsHead, "origin", {
          objectsKey: wsSnap.objectsKey,
          oids: new Map([[wsSha, wsSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(wsHead, "origin", { fetch: false })).rejects.toThrow();

    // Leading whitespace before `ref:` in `origin/HEAD` with distinct `main` vs `trunk` tips:
    // native Git falls back to `main`, so the fast path must not select `trunk`.
    const { clone: wsOriginHead, sha: mainTip } = await initRemoteAndClone("main");
    await git(wsOriginHead, ["checkout", "-q", "-b", "trunk"]);
    const trunkTip = await commitFile(wsOriginHead, "trunk.txt", "trunk\n", "trunk commit");
    await git(wsOriginHead, ["push", "-q", "-u", "origin", "trunk"]);
    await git(wsOriginHead, ["remote", "set-head", "origin", "trunk"]);
    expect(mainTip).not.toBe(trunkTip);
    expect(await workspace.dispatchBase(wsOriginHead, "origin", { fetch: false })).toEqual({
      sha: trunkTip,
      ref: "origin/trunk",
      fetch: "none",
    });
    const wsOriginSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(wsOriginHead, trunkTip)
        : undefined;
    writeFileSync(
      join(wsOriginHead, ".git", "refs", "remotes", "origin", "HEAD"),
      "  ref: refs/remotes/origin/trunk\n",
    );
    if (wsOriginSnap) {
      expect(
        await tryResolveDispatchBaseFast(wsOriginHead, "origin", {
          objectsKey: wsOriginSnap.objectsKey,
          oids: new Map([
            [trunkTip, wsOriginSnap.looseExists],
            [mainTip, true],
          ]),
        }),
      ).toBeUndefined();
    }
    expect(await workspace.dispatchBase(wsOriginHead, "origin", { fetch: false })).toEqual({
      sha: mainTip,
      ref: "origin/main",
      fetch: "none",
    });

    // Unsupported `core.repositoryformatversion` must defer to native Git and fail rather than returning warmed state.
    const { clone: badFmt, sha: badFmtSha } = await initRemoteAndClone("main");
    expect(await workspace.dispatchBase(badFmt, "origin", { fetch: false })).toEqual({
      sha: badFmtSha,
      ref: "origin/main",
      fetch: "none",
    });
    const badFmtSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badFmt, badFmtSha)
        : undefined;
    await git(badFmt, ["config", "core.repositoryformatversion", "2"]);
    if (badFmtSnap) {
      expect(
        await tryResolveDispatchBaseFast(badFmt, "origin", {
          objectsKey: badFmtSnap.objectsKey,
          oids: new Map([[badFmtSha, badFmtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(badFmt, "origin", { fetch: false })).rejects.toThrow();

    // Bare `repositoryformatversion` key (invalid integer) and malformed `packed-refs` record also defer to Git.
    const { clone: bareFmt, sha: bareFmtSha } = await initRemoteAndClone("main");
    await git(bareFmt, ["pack-refs", "--all"]);
    expect(await workspace.dispatchBase(bareFmt, "origin", { fetch: false })).toEqual({
      sha: bareFmtSha,
      ref: "origin/main",
      fetch: "none",
    });
    const bareFmtSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(bareFmt, bareFmtSha)
        : undefined;
    appendFileSync(join(bareFmt, ".git", "config"), "\n[core]\n\trepositoryformatversion\n");
    if (bareFmtSnap) {
      expect(
        await tryResolveDispatchBaseFast(bareFmt, "origin", {
          objectsKey: bareFmtSnap.objectsKey,
          oids: new Map([[bareFmtSha, bareFmtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(bareFmt, "origin", { fetch: false })).rejects.toThrow();

    // Commented non-zero `repositoryformatversion = 2 # comment` must also defer to Git.
    const { clone: commentFmt, sha: commentFmtSha } = await initRemoteAndClone("main");
    await git(commentFmt, ["pack-refs", "--all"]);
    expect(await workspace.dispatchBase(commentFmt, "origin", { fetch: false })).toEqual({
      sha: commentFmtSha,
      ref: "origin/main",
      fetch: "none",
    });
    const commentFmtSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(commentFmt, commentFmtSha)
        : undefined;
    appendFileSync(
      join(commentFmt, ".git", "config"),
      "\n[core]\n\trepositoryformatversion = 2 # unsupported\n",
    );
    if (commentFmtSnap) {
      expect(
        await tryResolveDispatchBaseFast(commentFmt, "origin", {
          objectsKey: commentFmtSnap.objectsKey,
          oids: new Map([[commentFmtSha, commentFmtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(commentFmt, "origin", { fetch: false })).rejects.toThrow();

    // Linked worktree `.git` pointer without `gitdir: ` prefix or with extra content must defer to Git.
    const { clone: mainForWt, sha: wtSha } = await initRemoteAndClone("main");
    await git(mainForWt, ["pack-refs", "--all"]);
    const wtDir = join(scratchDir("infinitary-fast-refs-wt-"), "wt");
    await git(mainForWt, ["worktree", "add", "--detach", wtDir, "HEAD"]);
    expect(await workspace.dispatchBase(wtDir, "origin", { fetch: false })).toEqual({
      sha: wtSha,
      ref: "origin/main",
      fetch: "none",
    });
    const wtDotGit = join(wtDir, ".git");
    const wtOriginal = readFileSync(wtDotGit, "utf8");
    const wtGitDir = wtOriginal.replace(/^gitdir:\s*/, "").trim();
    const wtSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(wtDir, wtSha)
        : undefined;
    rmSync(wtDotGit, { force: true });
    writeFileSync(wtDotGit, `gitdir:${wtGitDir}\n`);
    if (wtSnap) {
      expect(
        await tryResolveDispatchBaseFast(wtDir, "origin", {
          objectsKey: wtSnap.objectsKey,
          oids: new Map([[wtSha, wtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(wtDir, "origin", { fetch: false })).rejects.toThrow();
    rmSync(wtDotGit, { force: true });
    writeFileSync(wtDotGit, `gitdir: ${wtGitDir}\nextra trailing line\n`);
    if (wtSnap) {
      expect(
        await tryResolveDispatchBaseFast(wtDir, "origin", {
          objectsKey: wtSnap.objectsKey,
          oids: new Map([[wtSha, wtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(wtDir, "origin", { fetch: false })).rejects.toThrow();

    // Edge whitespace in `gitdir: ` path and `commondir` (both worktree and `.git` directory) must defer to Git.
    rmSync(wtDotGit, { force: true });
    writeFileSync(wtDotGit, `gitdir: ${wtGitDir} \n`);
    if (wtSnap) {
      expect(
        await tryResolveDispatchBaseFast(wtDir, "origin", {
          objectsKey: wtSnap.objectsKey,
          oids: new Map([[wtSha, wtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(wtDir, "origin", { fetch: false })).rejects.toThrow();

    // Restore valid worktree `.git` and test trailing whitespace in worktree `commondir`.
    rmSync(wtDotGit, { force: true });
    writeFileSync(wtDotGit, wtOriginal);
    const wtCommonFile = join(wtGitDir, "commondir");
    const wtCommonOriginal = readFileSync(wtCommonFile, "utf8");
    writeFileSync(wtCommonFile, `${wtCommonOriginal.replace(/\r?\n$/, "")} \n`);
    if (wtSnap) {
      expect(
        await tryResolveDispatchBaseFast(wtDir, "origin", {
          objectsKey: wtSnap.objectsKey,
          oids: new Map([[wtSha, wtSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(wtDir, "origin", { fetch: false })).rejects.toThrow();
    writeFileSync(wtCommonFile, wtCommonOriginal);

    // Trailing whitespace in `.git/commondir` (directory layout) must also defer to Git.
    const { clone: dirCommonRepo, sha: dirCommonSha } = await initRemoteAndClone("main");
    await git(dirCommonRepo, ["pack-refs", "--all"]);
    const dirCommonSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(dirCommonRepo, dirCommonSha)
        : undefined;
    writeFileSync(join(dirCommonRepo, ".git", "commondir"), ". \n");
    if (dirCommonSnap) {
      expect(
        await tryResolveDispatchBaseFast(dirCommonRepo, "origin", {
          objectsKey: dirCommonSnap.objectsKey,
          oids: new Map([[dirCommonSha, dirCommonSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }

    // POSIX nonregular metadata file (FIFO / named pipe) must defer before any writer unblocks it.
    if (typeof process.getuid === "function") {
      const { clone: fifoRepo, sha: fifoSha } = await initRemoteAndClone("main");
      await git(fifoRepo, ["pack-refs", "--all"]);
      const fifoSnap = await readRepoObjectStoreSnapshot(fifoRepo, fifoSha);
      if (!fifoSnap) throw new Error("Expected object store snapshot");
      const packedPath = join(fifoRepo, ".git", "packed-refs");
      rmSync(packedPath, { force: true });
      await execFileAsync("mkfifo", [packedPath]);
      const moduleUrl = pathToFileURL(resolve("src/core/workspace/asyncGitRefs.ts")).href;
      const script = [
        `import { tryResolveDispatchBaseFast } from ${JSON.stringify(moduleUrl)};`,
        `const res = await tryResolveDispatchBaseFast(${JSON.stringify(fifoRepo)}, "origin", {`,
        `  objectsKey: ${JSON.stringify(fifoSnap.objectsKey)},`,
        `  oids: new Map([[${JSON.stringify(fifoSha)}, ${JSON.stringify(fifoSnap.looseExists)}]]),`,
        `});`,
        `process.stdout.write(JSON.stringify({ res: res ?? null }));`,
      ].join("\n");
      const readerProc = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      readerProc.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      readerProc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      let closed = false;
      const closePromise = new Promise<number | null>((resolveClose, rejectClose) => {
        readerProc.once("error", (err) => {
          closed = true;
          rejectClose(err);
        });
        readerProc.once("close", (code) => {
          closed = true;
          resolveClose(code);
        });
      });
      let unblockTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const exitCode = await Promise.race([
          closePromise,
          new Promise<never>((_resolve, reject) => {
            unblockTimer = setTimeout(
              () => reject(new Error("FIFO fast-path read blocked instead of deferring")),
              1_000,
            );
          }),
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(JSON.parse(stdout)).toEqual({ res: null });
      } finally {
        if (unblockTimer) clearTimeout(unblockTimer);
        if (!closed) {
          readerProc.kill("SIGKILL");
          await closePromise.catch(() => {});
        }
      }
    }

    // Unterminated quoted value after valid [remote "origin"] must defer to Git.
    const { clone: badQuoteCfg, sha: badQuoteSha } = await initRemoteAndClone("main");
    await git(badQuoteCfg, ["pack-refs", "--all"]);
    const badQuoteSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badQuoteCfg, badQuoteSha)
        : undefined;
    appendFileSync(join(badQuoteCfg, ".git", "config"), '\n[user]\n\tname = "unterminated\n');
    if (badQuoteSnap) {
      expect(
        await tryResolveDispatchBaseFast(badQuoteCfg, "origin", {
          objectsKey: badQuoteSnap.objectsKey,
          oids: new Map([[badQuoteSha, badQuoteSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(badQuoteCfg, "origin", { fetch: false })).rejects.toThrow();

    // Unterminated quoted subsection header after valid [remote "origin"] must defer to Git.
    const { clone: badSectionCfg, sha: badSectionSha } = await initRemoteAndClone("main");
    await git(badSectionCfg, ["pack-refs", "--all"]);
    const badSectionSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badSectionCfg, badSectionSha)
        : undefined;
    appendFileSync(join(badSectionCfg, ".git", "config"), '\n[user "unfinished]\n\tname = x\n');
    if (badSectionSnap) {
      expect(
        await tryResolveDispatchBaseFast(badSectionCfg, "origin", {
          objectsKey: badSectionSnap.objectsKey,
          oids: new Map([[badSectionSha, badSectionSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(
      workspace.dispatchBase(badSectionCfg, "origin", { fetch: false }),
    ).rejects.toThrow();

    // Invalid boolean value for core.bare after valid [remote "origin"] must defer to Git.
    const { clone: badBareCfg, sha: badBareSha } = await initRemoteAndClone("main");
    await git(badBareCfg, ["pack-refs", "--all"]);
    const badBareSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badBareCfg, badBareSha)
        : undefined;
    appendFileSync(join(badBareCfg, ".git", "config"), "\n[core]\n\tbare = bananas\n");
    if (badBareSnap) {
      expect(
        await tryResolveDispatchBaseFast(badBareCfg, "origin", {
          objectsKey: badBareSnap.objectsKey,
          oids: new Map([[badBareSha, badBareSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(badBareCfg, "origin", { fetch: false })).rejects.toThrow();

    // Bare core.worktree key with no value after valid [remote "origin"] must defer to Git.
    const { clone: badWorktreeCfg, sha: badWorktreeSha } = await initRemoteAndClone("main");
    await git(badWorktreeCfg, ["pack-refs", "--all"]);
    const badWorktreeSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badWorktreeCfg, badWorktreeSha)
        : undefined;
    appendFileSync(join(badWorktreeCfg, ".git", "config"), "\n[core]\n\tworktree\n");
    if (badWorktreeSnap) {
      expect(
        await tryResolveDispatchBaseFast(badWorktreeCfg, "origin", {
          objectsKey: badWorktreeSnap.objectsKey,
          oids: new Map([[badWorktreeSha, badWorktreeSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(
      workspace.dispatchBase(badWorktreeCfg, "origin", { fetch: false }),
    ).rejects.toThrow();

    // Non-ASCII whitespace (NBSP) indenting a config line must defer to Git.
    const { clone: badNbspCfg, sha: badNbspSha } = await initRemoteAndClone("main");
    await git(badNbspCfg, ["pack-refs", "--all"]);
    const badNbspSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badNbspCfg, badNbspSha)
        : undefined;
    appendFileSync(join(badNbspCfg, ".git", "config"), "\n[user]\n\u00a0name = x\n");
    if (badNbspSnap) {
      expect(
        await tryResolveDispatchBaseFast(badNbspCfg, "origin", {
          objectsKey: badNbspSnap.objectsKey,
          oids: new Map([[badNbspSha, badNbspSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
    await expect(workspace.dispatchBase(badNbspCfg, "origin", { fetch: false })).rejects.toThrow();

    // Malformed packed-refs line must defer rather than skipping.
    const { clone: badPack, sha: badPackSha } = await initRemoteAndClone("main");
    await git(badPack, ["pack-refs", "--all"]);
    const badPackSnap =
      typeof process.getuid === "function"
        ? await readRepoObjectStoreSnapshot(badPack, badPackSha)
        : undefined;
    appendFileSync(join(badPack, ".git", "packed-refs"), "not-a-valid-packed-ref-line\n");
    if (badPackSnap) {
      expect(
        await tryResolveDispatchBaseFast(badPack, "origin", {
          objectsKey: badPackSnap.objectsKey,
          oids: new Map([[badPackSha, badPackSnap.looseExists]]),
        }),
      ).toBeUndefined();
    }
  });

  it.runIf(process.platform === "win32")(
    "refuses a still-readable disposable Windows checkout under isolated native trust settings via the background worker",
    async () => {
      const workspace = new WorkspaceService(
        appPathsFor(scratchDir("infinitary-fast-refs-trust-")),
      );
      const { clone, sha } = await initRemoteAndClone("main");
      const globalCfg = join(scratchDir("infinitary-fast-refs-gcfg-"), "gitconfig");
      writeFileSync(globalCfg, "[safe]\n\tdirectory = *\n");
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
      const prevAssume = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      const workerLaunches: Array<{ inWorker: boolean | undefined }> = [];
      gitProcess.setGitProcessLaunchObserver((_args, _signal, _at, inWorker) => {
        workerLaunches.push({ inWorker });
      });
      cleanups.push(() => {
        gitProcess.setGitProcessLaunchObserver(undefined);
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
        if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
        if (prevAssume === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
        else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = prevAssume;
      });

      process.env.GIT_CONFIG_GLOBAL = globalCfg;
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
      const trusted = await gitProcess.withBackgroundGitGate(
        async () => {},
        () => workspace.dispatchBase(clone, "origin", { fetch: false }),
      );
      expect(trusted).toEqual({ sha, ref: "origin/main", fetch: "none" });
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((l) => l.inWorker === true)).toBe(true);

      // Remove the safe.directory exception while keeping the checkout readable; native Git must refuse.
      workerLaunches.length = 0;
      writeFileSync(globalCfg, "");
      await expect(
        gitProcess.withBackgroundGitGate(
          async () => {},
          () => workspace.dispatchBase(clone, "origin", { fetch: false }),
        ),
      ).rejects.toThrow(/dubious ownership/i);
      expect(workerLaunches.length).toBeGreaterThan(0);
      expect(workerLaunches.every((l) => l.inWorker === true)).toBe(true);
    },
  );
});
