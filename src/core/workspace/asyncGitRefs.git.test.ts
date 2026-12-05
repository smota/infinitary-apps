import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor } from "../paths";
import { tryResolveDispatchBaseFast } from "./asyncGitRefs";
import { git } from "./git";
import { WorkspaceService } from "./workspaceService";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const cleanups: (() => void)[] = [];
afterEach(() => {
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
  it("resolves origin/HEAD, loose refs, and packed-refs identically to git", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone, sha } = await initRemoteAndClone("trunk");

    expect(await tryResolveDispatchBaseFast(clone, "origin")).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });

    await git(clone, ["pack-refs", "--all"]);
    expect(await tryResolveDispatchBaseFast(clone, "origin")).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/trunk",
      fetch: "none",
    });
  });

  it("falls back to main/master when origin/HEAD is absent, and resolves worktrees and local-only repos", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone, sha } = await initRemoteAndClone("master");
    await git(clone, ["remote", "set-head", "origin", "--delete"]);

    expect(await tryResolveDispatchBaseFast(clone, "origin")).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });

    const worktree = scratchDir("infinitary-fast-refs-wt-");
    await git(clone, ["worktree", "add", "-q", worktree, "-b", "feature/wt"]);
    expect(await tryResolveDispatchBaseFast(worktree, "origin")).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });
    expect(await workspace.dispatchBase(worktree, "origin", { fetch: false })).toEqual({
      sha,
      ref: "origin/master",
      fetch: "none",
    });

    const localOnly = scratchDir("infinitary-fast-refs-local-");
    await git(localOnly, ["init", "-q", "-b", "main"]);
    const localSha = await commitFile(localOnly, "a.txt", "1\n", "local init");
    expect(await tryResolveDispatchBaseFast(localOnly, "origin")).toEqual({
      sha: localSha,
      ref: "main",
      fetch: "none",
    });
    expect(await workspace.dispatchBase(localOnly, "origin", { fetch: false })).toEqual({
      sha: localSha,
      ref: "main",
      fetch: "none",
    });
  });

  it("returns undefined for local-ahead, detached HEAD without main/master, or include config so dispatchBase falls back to git", async () => {
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-fast-refs-app-")));
    const { clone } = await initRemoteAndClone("main");
    const aheadSha = await commitFile(clone, "ahead.txt", "ahead\n", "local ahead");

    expect(await tryResolveDispatchBaseFast(clone, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(clone, "origin", { fetch: false })).toEqual({
      sha: aheadSha,
      ref: "main",
      fetch: "none",
    });

    const detached = scratchDir("infinitary-fast-refs-detached-");
    await git(detached, ["init", "-q", "-b", "topic"]);
    const detachedSha = await commitFile(detached, "t.txt", "t\n", "topic");
    await git(detached, ["checkout", "-q", "--detach"]);
    await git(detached, ["branch", "-D", "topic"]);
    expect(await tryResolveDispatchBaseFast(detached, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(detached, "origin", { fetch: false })).toEqual({
      sha: detachedSha,
      ref: "HEAD",
      fetch: "none",
    });

    const { clone: withInclude, sha: includeSha } = await initRemoteAndClone("main");
    mkdirSync(join(withInclude, ".git"), { recursive: true });
    appendFileSync(join(withInclude, ".git", "config"), "\n[include]\n\tpath = extra.cfg\n");
    expect(await tryResolveDispatchBaseFast(withInclude, "origin")).toBeUndefined();
    expect(await workspace.dispatchBase(withInclude, "origin", { fetch: false })).toEqual({
      sha: includeSha,
      ref: "origin/main",
      fetch: "none",
    });
  });
});
