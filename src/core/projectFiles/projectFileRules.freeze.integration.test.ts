import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FreezeLine, FreezeRecorder } from "@core/freeze/freezeRecorder";
import { armWatchdog } from "@core/freeze/watchdog";
import { Scheduler } from "@core/orchestrator/scheduler";
import { appPathsFor } from "@core/paths";
import { ScheduleStore } from "@core/storage/scheduleStore";
import { git } from "@core/workspace/git";
import * as gitProcess from "@core/workspace/gitProcess";
import { WorkspaceService } from "@core/workspace/workspaceService";
import { afterEach, describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProjectFileRules } from "./projectFileRules";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

vi.setConfig({ testTimeout: 30_000 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function commitRule(dir: string, index: number, minutes: number, prompt: string) {
  mkdirSync(join(dir, ".infinitary", "rules"), { recursive: true });
  writeFileSync(
    join(dir, ".infinitary", "rules", "check.json"),
    JSON.stringify({ name: `Check ${index}`, when: { kind: "every", minutes } }),
  );
  writeFileSync(join(dir, ".infinitary", "rules", "check.md"), prompt);
  await git(dir, ["add", "-A"]);
  await git(dir, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "rule update",
  ]);
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

async function makeRepo(index: number, packed: boolean) {
  const origin = scratchDir(`infinitary-pf-freeze-origin-${index}-`);
  const clone = scratchDir(`infinitary-pf-freeze-clone-${index}-`);
  await git(origin, ["init", "-q", "--bare", "-b", "main"]);
  await git(clone, ["clone", "-q", origin, "."]);
  const sha = await commitRule(clone, index, 60, `Inspect repo ${index}.`);
  await git(clone, ["push", "-q", "-u", "origin", "main"]);
  await git(clone, ["remote", "set-head", "origin", "main"]);
  if (packed) await git(clone, ["pack-refs", "--all"]);
  return { id: `repo-${index}`, name: `Repo ${index}`, path: clone, sha };
}

describe("ProjectFileRules minute-pass stalls", () => {
  it("serializes minute passes across 8 repositories with zero git spawns in steady state and zero stalls on a quiet host", async () => {
    const repos = await Promise.all(
      Array.from({ length: 8 }, (_, index) => makeRepo(index, index % 2 === 1)),
    );
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-freeze-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    let headCalls = 0;
    let inFlightHeads = 0;
    let maxConcurrentHeads = 0;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => repos,
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      head: async (repoDir, fetch, signal) => {
        inFlightHeads += 1;
        maxConcurrentHeads = Math.max(maxConcurrentHeads, inFlightHeads);
        try {
          const sha = (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
          headCalls += 1;
          return sha;
        } finally {
          inFlightHeads -= 1;
        }
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => reader.stop());

    const recordPath = join(scratchDir("infinitary-pf-freeze-rec-"), "freezes.jsonl");
    const stalls: FreezeLine[] = [];
    armWatchdog();
    const recorder = new FreezeRecorder({
      recordPath,
      build: {
        computer: "disposable recorder process",
        version: "test",
        commit: null,
        mutable: true,
      },
      onFreeze: (line) => {
        if ("wallMs" in line) stalls.push(line);
      },
    });
    recorder.start();
    cleanups.push(() => recorder.stop());

    // Yields >= 3 heartbeats before and after a named 100 ms barrier so
    // preceding and following measured windows never share a heartbeat gap.
    const waitForWatchdogBarrier = async (): Promise<{ startAt: number; endAt: number }> => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const seenBefore = stalls.length;
      function watchdogAckBarrier() {
        const holdUntil = performance.now() + 100;
        while (performance.now() < holdUntil) {
          // deliberate busy wait
        }
      }
      watchdogAckBarrier();
      let ackLine: FreezeLine | undefined;
      await expect
        .poll(
          () => {
            ackLine = stalls
              .slice(seenBefore)
              .find((line) => line.frames.some((frame) => frame.name === "watchdogAckBarrier"));
            return ackLine !== undefined;
          },
          { timeout: 5_000, interval: 20 },
        )
        .toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const startAt = Date.parse(ackLine?.at ?? "");
      return { startAt, endAt: startAt + (ackLine?.wallMs ?? 0) };
    };

    const stallsInWindow = (windowStartAt: number, barrierStartAt: number) =>
      stalls.filter((line) => {
        const at = Date.parse(line.at);
        return (
          at >= windowStartAt &&
          at < barrierStartAt &&
          !line.frames.some((frame) => frame.name === "watchdogAckBarrier")
        );
      });

    // Prove bracketed window captures an injected stall inside its bounds.
    const probeOpen = await waitForWatchdogBarrier();
    const probeHoldUntil = performance.now() + 80;
    while (performance.now() < probeHoldUntil) {
      // deliberate edge stall
    }
    const probeClose = await waitForWatchdogBarrier();
    expect(stallsInWindow(probeOpen.endAt, probeClose.startAt).length).toBeGreaterThan(0);

    // Pass 1 (startup): adopts rules from all 8 repos sequentially.
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules().length, { timeout: 15_000, interval: 25 })
      .toBe(8);
    expect(headCalls).toBe(8);
    expect(maxConcurrentHeads).toBe(1);

    // Pass 2 (steady-state minute pass): 0 git spawns across all 8 repos.
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");
    const pass2Open = await waitForWatchdogBarrier();
    headCalls = 0;
    maxConcurrentHeads = 0;
    reader.tick();
    await expect.poll(() => headCalls, { timeout: 15_000, interval: 25 }).toBe(8);
    const pass2Close = await waitForWatchdogBarrier();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(maxConcurrentHeads).toBe(1);
    if (process.env.INFINITARY_PERF_BUDGETS === "1") {
      expect(stallsInWindow(pass2Open.endAt, pass2Close.startAt)).toEqual([]);
    }

    // Pass 3 (changed-head + forced-fallback): 1 changed remote/local, 2 local-ahead.
    const [repo0, repo1, repo2] = repos;
    if (!repo0 || !repo1 || !repo2) throw new Error("Expected 8 test repositories");
    const updatedSha = await commitRule(repo0.path, 0, 60, "Updated prompt.");
    await git(repo0.path, ["push", "-q", "origin", "main"]);
    repo0.sha = updatedSha;
    repo1.sha = await commitRule(repo1.path, 1, 60, "Local ahead 1.");
    repo2.sha = await commitRule(repo2.path, 2, 60, "Local ahead 2.");

    const pass3Open = await waitForWatchdogBarrier();
    headCalls = 0;
    maxConcurrentHeads = 0;
    reader.tick();
    await expect
      .poll(
        () =>
          headCalls === 8 &&
          repos.every(
            (repo) =>
              scheduler.fileRules(repo.id).find((entry) => entry.source?.key === "check")?.source
                ?.commit === repo.sha,
          ),
        { timeout: 15_000, interval: 25 },
      )
      .toBe(true);
    const pass3Close = await waitForWatchdogBarrier();
    expect(maxConcurrentHeads).toBe(1);
    if (process.env.INFINITARY_PERF_BUDGETS === "1") {
      expect(stallsInWindow(pass3Open.endAt, pass3Close.startAt)).toEqual([]);
    }
  });

  it("aborts and settles a stalled repository at the stagger timeout before advancing to healthy repositories", async () => {
    const healthy = await makeRepo(9, false);
    const stalled = {
      id: "repo-stalled",
      name: "Stalled",
      path: scratchDir("infinitary-stalled-"),
    };
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-timeout-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    let stalledAborted = false;
    let stalledSettledBeforeHealthy = false;
    let stalledActive = false;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [stalled, healthy],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 1_500,
      head: async (repoDir, fetch, signal) => {
        if (repoDir === stalled.path) {
          stalledActive = true;
          try {
            await new Promise<never>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  stalledAborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          } finally {
            stalledActive = false;
          }
        }
        stalledSettledBeforeHealthy = !stalledActive;
        return (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => reader.stop());

    reader.tick();
    await expect
      .poll(() => scheduler.fileRules(healthy.id).length, { timeout: 10_000, interval: 25 })
      .toBe(1);
    expect(stalledAborted).toBe(true);
    expect(stalledSettledBeforeHealthy).toBe(true);
    expect(scheduler.fileRules(healthy.id)[0]?.source?.commit).toBe(healthy.sha);
  });
});
