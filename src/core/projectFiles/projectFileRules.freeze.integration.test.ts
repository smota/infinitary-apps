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

    const gradeTiming = process.env.INFINITARY_PERF_BUDGETS === "1";
    const stalls: FreezeLine[] = [];
    type BarrierAck = { startAt: number; endAt: number; line: FreezeLine };
    let waitForWatchdogBarrier: (() => Promise<BarrierAck>) | undefined;
    const stallsInWindow = (open: BarrierAck, close: BarrierAck) =>
      stalls.filter((line) => {
        const at = Date.parse(line.at);
        return at >= open.endAt && at < close.startAt && line !== open.line && line !== close.line;
      });

    if (gradeTiming) {
      const recordPath = join(scratchDir("infinitary-pf-freeze-rec-"), "freezes.jsonl");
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

      waitForWatchdogBarrier = async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        const seenBefore = stalls.length;
        const callStartMs = Date.now();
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
                .find(
                  (line) =>
                    Date.parse(line.at) >= callStartMs - 20 &&
                    line.wallMs >= 80 &&
                    line.frames.some((frame) => frame.name === "watchdogAckBarrier"),
                );
              return ackLine !== undefined;
            },
            { timeout: 5_000, interval: 20 },
          )
          .toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const startAt = Date.parse(ackLine?.at ?? "");
        return { startAt, endAt: startAt + (ackLine?.wallMs ?? 0), line: ackLine as FreezeLine };
      };

      const probeOpen = await waitForWatchdogBarrier();
      function edgeInjectedStall() {
        const holdUntil = performance.now() + 80;
        while (performance.now() < holdUntil) {
          // deliberate edge stall
        }
      }
      edgeInjectedStall();
      const probeClose = await waitForWatchdogBarrier();
      expect(
        stallsInWindow(probeOpen, probeClose).some((line) =>
          line.frames.some((frame) => frame.name === "edgeInjectedStall"),
        ),
      ).toBe(true);

      // End-of-pass edge stall: wait past opening barrier, inject stall right before close.
      await new Promise((resolve) => setTimeout(resolve, 25));
      function endEdgeInjectedStall() {
        const holdUntil = performance.now() + 80;
        while (performance.now() < holdUntil) {
          // deliberate end-of-pass stall
        }
      }
      endEdgeInjectedStall();
      const probeEndClose = await waitForWatchdogBarrier();
      expect(
        stallsInWindow(probeClose, probeEndClose).some((line) =>
          line.frames.some((frame) => frame.name === "endEdgeInjectedStall"),
        ),
      ).toBe(true);
    }

    // Pass 1 (startup): adopts rules from all 8 repos sequentially.
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules().length, { timeout: 15_000, interval: 25 })
      .toBe(8);
    expect(headCalls).toBe(8);
    expect(maxConcurrentHeads).toBe(1);

    // Pass 2 (steady-state minute pass): 0 git spawns across all 8 repos.
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");
    const pass2Open = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
    headCalls = 0;
    maxConcurrentHeads = 0;
    reader.tick();
    await expect.poll(() => headCalls, { timeout: 15_000, interval: 25 }).toBe(8);
    const pass2Close = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(maxConcurrentHeads).toBe(1);
    if (pass2Open && pass2Close) {
      expect(stallsInWindow(pass2Open, pass2Close)).toEqual([]);
    }

    // Pass 3 (changed-head + forced-fallback): 1 changed remote/local, 2 local-ahead.
    const [repo0, repo1, repo2] = repos;
    if (!repo0 || !repo1 || !repo2) throw new Error("Expected 8 test repositories");
    const updatedSha = await commitRule(repo0.path, 0, 60, "Updated prompt.");
    await git(repo0.path, ["push", "-q", "origin", "main"]);
    repo0.sha = updatedSha;
    repo1.sha = await commitRule(repo1.path, 1, 60, "Local ahead 1.");
    repo2.sha = await commitRule(repo2.path, 2, 60, "Local ahead 2.");

    const pass3Open = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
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
    const pass3Close = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
    expect(maxConcurrentHeads).toBe(1);
    if (pass3Open && pass3Close) {
      expect(stallsInWindow(pass3Open, pass3Close)).toEqual([]);
    }
  });

  it("aborts and settles a stalled repository at the stagger timeout before advancing to healthy repositories", async () => {
    const healthy = await makeRepo(9, false);
    const stalled = await makeRepo(10, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-timeout-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    // Hold `stalled` at `ls-tree` once `enableStall` is set and delay its post-abort cleanup
    // by 60 ms so advancing prematurely would fail `stalledSettledBeforeHealthy`.
    const realRunGit = gitProcess.runGitProcess;
    let enableStall = false;
    let expiredAttemptAborted = false;
    let inSlowRetry = false;
    let stalledActive = false;
    let stalledAborted = false;
    let stalledSettledBeforeHealthy = false;
    let stalledSpawnsAfterAbort = 0;
    let stalledLsTreeAttempts = 0;
    let stalledCommitAfterHealthy = "";
    vi.spyOn(gitProcess, "runGitProcess").mockImplementation((file, args, options) => {
      const targetIndex = args.indexOf("-C");
      const targetDir = targetIndex >= 0 ? args[targetIndex + 1] : undefined;
      if (targetDir === stalled.path && expiredAttemptAborted && !inSlowRetry) {
        stalledSpawnsAfterAbort += 1;
      }
      if (enableStall && targetDir === stalled.path && args.includes("ls-tree")) {
        stalledLsTreeAttempts += 1;
        if (stalledLsTreeAttempts === 1) {
          if (options.signal?.aborted) {
            return Promise.reject(new Error("aborted"));
          }
          stalledActive = true;
          return new Promise((_resolve, reject) => {
            options.signal?.addEventListener(
              "abort",
              () => {
                expiredAttemptAborted = true;
                stalledAborted = true;
                setTimeout(() => {
                  stalledActive = false;
                  reject(new Error("aborted after cleanup"));
                }, 60);
              },
              { once: true },
            );
          });
        }
        inSlowRetry = true;
      }
      return realRunGit(file, args, options);
    });

    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [stalled, healthy],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 1_500,
      head: async (repoDir, fetch, signal) => {
        if (repoDir === stalled.path && expiredAttemptAborted && !signal) {
          inSlowRetry = true;
        }
        if (repoDir === healthy.path) {
          stalledSettledBeforeHealthy = !stalledActive;
          stalledCommitAfterHealthy = scheduler.fileRules(stalled.id)[0]?.source?.commit ?? "";
        }
        return (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => reader.stop());

    // Adopt initial commit on `stalled` before testing timeout on commit update.
    const initialStalledSha = stalled.sha;
    await reader.read(stalled.id, { fetch: false });

    // Trigger a commit change so `readOnce` enters `ls-tree` on `stalled` during `tick()`.
    const secondStalledSha = await commitRule(stalled.path, 10, 60, "Second stalled prompt.");
    await git(stalled.path, ["push", "-q", "origin", "main"]);
    stalled.sha = secondStalledSha;
    enableStall = true;

    reader.tick();
    await expect
      .poll(() => scheduler.fileRules(healthy.id).length, { timeout: 10_000, interval: 25 })
      .toBe(1);
    expect(stalledAborted).toBe(true);
    expect(stalledSettledBeforeHealthy).toBe(true);
    expect(stalledSpawnsAfterAbort).toBe(0);
    // While `healthy` ran, `stalled` kept its pre-timeout commit without partial writes.
    expect(stalledCommitAfterHealthy).toBe(initialStalledSha);
    // Subsequent direct read on `healthy` works immediately after `stalled` timed out.
    await reader.read(healthy.id, { fetch: false });
    expect(scheduler.fileRules(healthy.id)[0]?.source?.commit).toBe(healthy.sha);
    // End-of-sweep slow retry completes `stalled` after `healthy`.
    await expect
      .poll(() => scheduler.fileRules(stalled.id)[0]?.source?.commit, {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(secondStalledSha);
  });

  it("releases queued direct reads when abandoning an uncancelled metadata read past grace", async () => {
    const healthy = await makeRepo(11, false);
    const hung = await makeRepo(12, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-abandon-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    let releaseHung: (() => void) | undefined;
    let hungCalls = 0;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [hung, healthy],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 60,
      head: async (repoDir, fetch, signal) => {
        if (repoDir === hung.path) {
          hungCalls += 1;
          if (hungCalls === 1) {
            // Simulate an uncancelled OS FS read that outlives both timeout and 500 ms grace.
            await new Promise<void>((resolve) => {
              releaseHung = resolve;
            });
          }
        }
        return (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => {
      releaseHung?.();
      reader.stop();
    });

    reader.tick();
    // Queue a direct read on `hung` while the first read is stuck; abandoning must transfer it.
    const directHung = reader.read(hung.id, { fetch: false });
    await expect
      .poll(() => scheduler.fileRules(healthy.id).length, { timeout: 10_000, interval: 25 })
      .toBe(1);
    // Second tick while `hung` slow retry is still running still checks `healthy`.
    reader.tick();
    await directHung;
    expect(scheduler.fileRules(hung.id)[0]?.source?.commit).toBe(hung.sha);
    releaseHung?.();
  });
});
