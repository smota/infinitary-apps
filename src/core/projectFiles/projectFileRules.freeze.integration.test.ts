import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { type FreezeLine, FreezeRecorder } from "@core/freeze/freezeRecorder";
import { armWatchdog } from "@core/freeze/watchdog";
import { Scheduler } from "@core/orchestrator/scheduler";
import { appPathsFor } from "@core/paths";
import { ScheduleStore } from "@core/storage/scheduleStore";
import { git } from "@core/workspace/git";
import * as gitProcess from "@core/workspace/gitProcess";
import { WorkspaceService } from "@core/workspace/workspaceService";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchApp } from "../../../tests/e2e/launch";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ADD_PROJECT_WORDS } from "../../renderer/src/settings/addProjectWords";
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
  it("serializes minute passes across 8 repositories with zero git spawns on POSIX steady state, Windows worker launches, and zero stalls on a quiet host", async () => {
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
        const holdUntil = performance.now() + 100;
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
    }

    // Pass 1 (startup): adopts rules from all 8 repos sequentially.
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules().length, { timeout: 15_000, interval: 25 })
      .toBe(8);
    expect(headCalls).toBe(8);
    expect(maxConcurrentHeads).toBe(1);

    // Pass 2 (steady-state minute pass): 0 git spawns on POSIX; Windows worker launches off the main thread.
    const spawnSpy = vi.spyOn(gitProcess, "runGitProcess");
    const pass2Launches: Array<{
      inWorker: boolean | undefined;
      at: number;
      args: readonly string[];
    }> = [];
    gitProcess.setGitProcessLaunchObserver((args, _signal, at, inWorker) => {
      pass2Launches.push({ inWorker, at, args });
    });
    cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));
    const pass2Open = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
    headCalls = 0;
    maxConcurrentHeads = 0;
    reader.tick();
    await expect.poll(() => headCalls, { timeout: 15_000, interval: 25 }).toBe(8);
    const pass2Close = waitForWatchdogBarrier ? await waitForWatchdogBarrier() : undefined;
    gitProcess.setGitProcessLaunchObserver(undefined);
    if (typeof process.getuid === "function") {
      expect(spawnSpy).not.toHaveBeenCalled();
    } else {
      expect(pass2Launches.length).toBeGreaterThan(0);
      expect(pass2Launches.every((launch) => launch.inWorker === true)).toBe(true);
      expect(pass2Launches.some((launch) => launch.args.includes("fetch"))).toBe(false);
      for (let i = 1; i < pass2Launches.length; i += 1) {
        const current = pass2Launches[i];
        const previous = pass2Launches[i - 1];
        if (!current || !previous) throw new Error("Expected launch timestamps");
        expect(current.at - previous.at).toBeGreaterThanOrEqual(40);
      }
    }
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

    const pass3Launches: Array<{ inWorker: boolean | undefined; args: readonly string[] }> = [];
    gitProcess.setGitProcessLaunchObserver((args, _signal, _at, inWorker) => {
      pass3Launches.push({ inWorker, args });
    });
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
    gitProcess.setGitProcessLaunchObserver(undefined);
    expect(maxConcurrentHeads).toBe(1);
    if (typeof process.getuid !== "function") {
      expect(pass3Launches.length).toBeGreaterThan(0);
      expect(pass3Launches.every((launch) => launch.inWorker === true)).toBe(true);
      expect(pass3Launches.some((launch) => launch.args.includes("fetch"))).toBe(false);
    }
    if (pass3Open && pass3Close) {
      expect(stallsInWindow(pass3Open, pass3Close)).toEqual([]);
    }

    // Control pass: an end-of-pass stall inside a measured pass fails `stallsInWindow`.
    if (waitForWatchdogBarrier) {
      const pass4Open = await waitForWatchdogBarrier();
      headCalls = 0;
      reader.tick();
      await expect.poll(() => headCalls, { timeout: 15_000, interval: 25 }).toBe(8);
      function passEndControlStall() {
        const holdUntil = performance.now() + 80;
        while (performance.now() < holdUntil) {
          // deliberate pass-end stall
        }
      }
      passEndControlStall();
      const pass4Close = await waitForWatchdogBarrier();
      expect(
        stallsInWindow(pass4Open, pass4Close).some((line) =>
          line.frames.some((frame) => frame.name === "passEndControlStall"),
        ),
      ).toBe(true);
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
    const attemptKind = new WeakMap<AbortSignal, "sweep" | "retry">();
    let stalledActive = false;
    let stalledAborted = false;
    let stalledSettledBeforeHealthy = false;
    let stalledSpawnsAfterAbort = 0;
    let stalledLsTreeAttempts = 0;
    let stalledCommitAfterHealthy = "";
    vi.spyOn(gitProcess, "runGitProcess").mockImplementation((file, args, options) => {
      const targetIndex = args.indexOf("-C");
      const targetDir = targetIndex >= 0 ? args[targetIndex + 1] : undefined;
      if (targetDir === stalled.path && expiredAttemptAborted) {
        const kind = options.signal ? attemptKind.get(options.signal) : undefined;
        if (kind !== "retry") {
          stalledSpawnsAfterAbort += 1;
        }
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
      }
      return realRunGit(file, args, options);
    });

    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [stalled, healthy],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 1_500,
      head: async (repoDir, fetch, signal) => {
        if (repoDir === stalled.path && signal) {
          attemptKind.set(signal, expiredAttemptAborted ? "retry" : "sweep");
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
    const hungTwo = await makeRepo(14, false);
    const hungRuleApply = await makeRepo(23, false);
    const hungSettingsApply = await makeRepo(24, false);
    const slowTwo = await makeRepo(15, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-abandon-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    const appliedSettings = new Map<
      string,
      { commit: string; settings: Record<string, unknown> }
    >();
    const pendingSettings = new Map<string, unknown>();
    let seedPhase = true;
    let releaseHung: (() => void) | undefined;
    let releaseDirectHung: (() => void) | undefined;
    let releaseHungTwoRetry: (() => void) | undefined;
    let releaseHungRuleApplyRetry: (() => void) | undefined;
    let releaseHungSettingsApplyRetry: (() => void) | undefined;
    let onHungFirstCallStarted: (() => void) | undefined;
    const hungFirstCallStarted = new Promise<void>((resolve) => {
      onHungFirstCallStarted = resolve;
    });
    let onDirectHungStarted: (() => void) | undefined;
    const directHungStarted = new Promise<void>((resolve) => {
      onDirectHungStarted = resolve;
    });
    let onHungTwoRetryHeld: (() => void) | undefined;
    const hungTwoRetryHeld = new Promise<void>((resolve) => {
      onHungTwoRetryHeld = resolve;
    });
    let onHungRuleApplyRetryHeld: (() => void) | undefined;
    const hungRuleApplyRetryHeld = new Promise<void>((resolve) => {
      onHungRuleApplyRetryHeld = resolve;
    });
    let onHungSettingsApplyRetryHeld: (() => void) | undefined;
    const hungSettingsApplyRetryHeld = new Promise<void>((resolve) => {
      onHungSettingsApplyRetryHeld = resolve;
    });
    let hungCalls = 0;
    let hungTwoCalls = 0;
    let hungRuleApplyCalls = 0;
    let hungSettingsApplyCalls = 0;
    let slowTwoCalls = 0;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [hung, hungRuleApply, hungSettingsApply, hungTwo, slowTwo, healthy],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 60,
      head: async (repoDir, fetch, signal) => {
        if (!seedPhase && repoDir === hung.path) {
          hungCalls += 1;
          if (hungCalls === 1) {
            onHungFirstCallStarted?.();
            // Simulate an uncancelled OS FS read that outlives both timeout and 500 ms grace.
            await new Promise<void>((resolve) => {
              releaseHung = resolve;
            });
          } else if (hungCalls === 2) {
            onDirectHungStarted?.();
            // Hold the transferred direct read to verify no slow retry queues behind it.
            await new Promise<void>((resolve) => {
              releaseDirectHung = resolve;
            });
          }
        } else if (!seedPhase && repoDir === hungRuleApply.path) {
          hungRuleApplyCalls += 1;
          if (hungRuleApplyCalls === 1) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          } else if (hungRuleApplyCalls === 2) {
            onHungRuleApplyRetryHeld?.();
            await new Promise<void>((resolve) => {
              releaseHungRuleApplyRetry = resolve;
            });
          }
        } else if (!seedPhase && repoDir === hungSettingsApply.path) {
          hungSettingsApplyCalls += 1;
          if (hungSettingsApplyCalls === 1) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          } else if (hungSettingsApplyCalls === 2) {
            onHungSettingsApplyRetryHeld?.();
            await new Promise<void>((resolve) => {
              releaseHungSettingsApplyRetry = resolve;
            });
          }
        } else if (!seedPhase && repoDir === hungTwo.path) {
          hungTwoCalls += 1;
          if (hungTwoCalls === 1) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          } else if (hungTwoCalls === 2) {
            onHungTwoRetryHeld?.();
            // Hold `hungTwo`'s isolated slow retry in uncancellable metadata.
            await new Promise<void>((resolve) => {
              releaseHungTwoRetry = resolve;
            });
          }
        } else if (!seedPhase && repoDir === slowTwo.path) {
          slowTwoCalls += 1;
          if (slowTwoCalls === 1) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        }
        return (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
      settings: {
        applied: (repoId) => appliedSettings.get(repoId) as never,
        apply: (repoId, commit, settings) => {
          appliedSettings.set(repoId, { commit, settings: settings as never });
          pendingSettings.delete(repoId);
        },
        wait: (repoId, pending) => {
          if (pending) pendingSettings.set(repoId, pending);
          else pendingSettings.delete(repoId);
        },
      },
    });
    cleanups.push(() => {
      releaseHung?.();
      releaseDirectHung?.();
      releaseHungRuleApplyRetry?.();
      releaseHungSettingsApplyRetry?.();
      releaseHungTwoRetry?.();
      reader.stop();
    });

    // Seed `hungRuleApply` and `hungSettingsApply` with initial enabled rules/settings and push updates
    // so each Apply route and `stop()` has its own independently confirmed held slow retry.
    const initialHungRuleApplySha = await commitRule(
      hungRuleApply.path,
      23,
      60,
      "Initial hungRuleApply.",
    );
    await git(hungRuleApply.path, ["push", "-q", "origin", "main"]);
    hungRuleApply.sha = initialHungRuleApplySha;
    await reader.read(hungRuleApply.id, { fetch: false });
    const hungRuleApplyRecord = scheduler.fileRules(hungRuleApply.id)[0];
    if (!hungRuleApplyRecord) throw new Error("Expected initial hungRuleApply rule");
    scheduler.update(hungRuleApplyRecord.id, {}, { enable: true });
    const updatedHungRuleApplySha = await commitRule(
      hungRuleApply.path,
      23,
      60,
      "Updated hungRuleApply.",
    );
    await git(hungRuleApply.path, ["push", "-q", "origin", "main"]);
    hungRuleApply.sha = updatedHungRuleApplySha;

    writeFileSync(
      join(hungSettingsApply.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Initial hungSettingsApply scope." }),
    );
    const initialHungSettingsApplySha = await commitRule(
      hungSettingsApply.path,
      24,
      60,
      "Initial hungSettingsApply.",
    );
    await git(hungSettingsApply.path, ["push", "-q", "origin", "main"]);
    hungSettingsApply.sha = initialHungSettingsApplySha;
    await reader.read(hungSettingsApply.id, { fetch: false });
    await reader.applySettings(hungSettingsApply.id, initialHungSettingsApplySha);
    writeFileSync(
      join(hungSettingsApply.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Updated hungSettingsApply scope." }),
    );
    const updatedHungSettingsApplySha = await commitRule(
      hungSettingsApply.path,
      24,
      60,
      "Updated hungSettingsApply.",
    );
    await git(hungSettingsApply.path, ["push", "-q", "origin", "main"]);
    hungSettingsApply.sha = updatedHungSettingsApplySha;

    // Seed `hungTwo` with an enabled rule so its initial commit is preserved until `stop()`.
    const initialHungTwoSha = hungTwo.sha;
    await reader.read(hungTwo.id, { fetch: false });
    const hungTwoRule = scheduler.fileRules(hungTwo.id)[0];
    if (!hungTwoRule) throw new Error("Expected initial hungTwo rule");
    scheduler.update(hungTwoRule.id, {}, { enable: true });
    const updatedHungTwoSha = await commitRule(hungTwo.path, 14, 60, "Updated hungTwo.");
    await git(hungTwo.path, ["push", "-q", "origin", "main"]);
    hungTwo.sha = updatedHungTwoSha;
    seedPhase = false;

    reader.tick();
    await hungFirstCallStarted;
    // Queue a direct read on `hung` while its first timed-out FS read is still active.
    const directHung = reader.read(hung.id, { fetch: false });
    await directHungStarted;
    releaseHung?.();

    // `slowTwo` completes its own slow retry and `healthy` finishes while `directHung` and `hungTwo`'s retry are held.
    await expect
      .poll(() => scheduler.fileRules(slowTwo.id).length, { timeout: 10_000, interval: 25 })
      .toBe(1);
    await expect
      .poll(() => scheduler.fileRules(healthy.id).length, { timeout: 10_000, interval: 25 })
      .toBe(1);
    releaseDirectHung?.();
    await directHung;
    // Verify after `directHung` settles (and an event-loop turn) that no slow retry queued behind it.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(hungCalls).toBe(2);
    expect(scheduler.fileRules(hung.id)[0]?.source?.commit).toBe(hung.sha);
    expect(scheduler.fileRules(hungTwo.id)[0]?.source?.commit).toBe(initialHungTwoSha);

    // Push a new commit to `healthy` and tick while `hungTwo`'s slow retry is still held.
    const updatedHealthySha = await commitRule(healthy.path, 11, 60, "Fresh healthy prompt.");
    await git(healthy.path, ["push", "-q", "origin", "main"]);
    healthy.sha = updatedHealthySha;
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules(healthy.id)[0]?.source?.commit, {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(updatedHealthySha);
    // Confirm all three slow retries are independently held before testing each Apply route and `stop()`.
    await hungRuleApplyRetryHeld;
    await hungSettingsApplyRetryHeld;
    await hungTwoRetryHeld;

    // 1. Live rule Apply against its own confirmed held, still-owned slow retry.
    await expect(reader.apply(hungRuleApplyRecord, updatedHungRuleApplySha)).resolves.toBe(
      "applied",
    );
    expect(scheduler.fileRules(hungRuleApply.id)[0]?.source?.commit).toBe(updatedHungRuleApplySha);

    // 2. Live settings Apply against its own confirmed held, still-owned slow retry.
    await reader.applySettings(hungSettingsApply.id, updatedHungSettingsApplySha);
    expect(appliedSettings.get(hungSettingsApply.id)?.commit).toBe(updatedHungSettingsApplySha);

    // 3. `stop()` against `hungTwo`'s still-held slow retry must release its slot for direct reads.
    reader.stop();
    await reader.read(hungTwo.id, { fetch: false });
    expect(reader.pending(hungTwoRule)).toMatchObject({ commit: updatedHungTwoSha });
    releaseHungRuleApplyRetry?.();
    releaseHungSettingsApplyRetry?.();
    releaseHungTwoRetry?.();
  });

  it("isolates expired one-time rules and aborts history reads without partial rule or settings writes", async () => {
    const repo = await makeRepo(13, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-once-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => nowMs,
    });
    let nowMs = Date.parse("2026-12-05T10:00:00Z");
    const appliedSettings = new Map<
      string,
      { commit: string; settings: Record<string, unknown> }
    >();
    const pendingSettings = new Map<string, unknown>();

    // Write initial `.infinitary/settings.json` and an active one-time rule `active-once`.
    writeFileSync(
      join(repo.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Initial scope." }),
    );
    mkdirSync(join(repo.path, ".infinitary", "rules"), { recursive: true });
    writeFileSync(
      join(repo.path, ".infinitary", "rules", "active-once.json"),
      JSON.stringify({ name: "Active once", when: { kind: "once", at: "2026-12-05T10:05:00Z" } }),
    );
    writeFileSync(
      join(repo.path, ".infinitary", "rules", "active-once.md"),
      "Initial once prompt.",
    );
    const initialSha = await commitRule(repo.path, 13, 60, "Inspect repo 13.");
    await git(repo.path, ["push", "-q", "origin", "main"]);
    repo.sha = initialSha;

    let reader: ProjectFileRules;
    const realRunGit = gitProcess.runGitProcess;
    let advanceOnRevList = false;
    let abortOnSettingsRevList: AbortController | undefined;
    vi.spyOn(gitProcess, "runGitProcess").mockImplementation((file, args, options) => {
      if (
        advanceOnRevList &&
        args.includes("rev-list") &&
        args.includes(".infinitary/settings.json")
      ) {
        // Advance clock past `once` rule deadline while later settings history is awaited.
        nowMs = Date.parse("2026-12-05T10:10:00Z");
      }
      if (
        abortOnSettingsRevList &&
        args.includes("rev-list") &&
        args.includes(".infinitary/settings.json")
      ) {
        abortOnSettingsRevList.abort();
      }
      return realRunGit(file, args, options);
    });

    reader = new ProjectFileRules({
      scheduler,
      repositories: () => [repo],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      head: async (repoDir, fetch, signal) =>
        (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha,
      captainMerges: () => [],
      notify: () => {},
      now: () => nowMs,
      zone: () => "UTC",
      settings: {
        applied: (repoId) => appliedSettings.get(repoId) as never,
        apply: (repoId, commit, settings) => {
          appliedSettings.set(repoId, { commit, settings: settings as never });
          pendingSettings.delete(repoId);
        },
        wait: (repoId, pending) => {
          if (pending) pendingSettings.set(repoId, pending);
          else pendingSettings.delete(repoId);
        },
      },
    });
    cleanups.push(() => reader.stop());

    await reader.read(repo.id, { fetch: false });
    await reader.applySettings(repo.id, initialSha);
    expect(appliedSettings.get(repo.id)?.commit).toBe(initialSha);
    const checkRule = scheduler.fileRules(repo.id).find((rule) => rule.source?.key === "check");
    const activeOnceRule = scheduler
      .fileRules(repo.id)
      .find((rule) => rule.source?.key === "active-once");
    if (!checkRule || !activeOnceRule) throw new Error("Expected initial rules");
    scheduler.update(checkRule.id, {}, { enable: true });
    scheduler.update(activeOnceRule.id, {}, { enable: true });

    // Commit a new `once` rule (valid at 10:00), an unapproved update to `active-once`,
    // an update to `check`, and a `settings.json` change.
    writeFileSync(
      join(repo.path, ".infinitary", "rules", "one-shot.json"),
      JSON.stringify({ name: "One shot", when: { kind: "once", at: "2026-12-05T10:05:00Z" } }),
    );
    writeFileSync(join(repo.path, ".infinitary", "rules", "one-shot.md"), "Run once.");
    writeFileSync(
      join(repo.path, ".infinitary", "rules", "active-once.md"),
      "Updated once prompt.",
    );
    writeFileSync(
      join(repo.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Updated scope." }),
    );
    const nextSha = await commitRule(repo.path, 13, 60, "Changed active prompt.");
    await git(repo.path, ["push", "-q", "origin", "main"]);
    repo.sha = nextSha;

    // First verify cancelling during `rev-list` on `settings.json` leaves neither rule nor settings writes.
    const abortController = new AbortController();
    abortOnSettingsRevList = abortController;
    await reader.read(repo.id, { fetch: false, signal: abortController.signal });
    abortOnSettingsRevList = undefined;
    expect(scheduler.fileRules(repo.id)).toHaveLength(2);
    expect(scheduler.fileRules(repo.id).every((rule) => rule.source?.commit === initialSha)).toBe(
      true,
    );
    expect(reader.pending(checkRule)).toBeUndefined();
    expect(reader.pending(activeOnceRule)).toBeUndefined();
    expect(pendingSettings.size).toBe(0);

    // Next, during `settings.json` `rev-list`, `nowMs` advances past 10:05 so both `active-once`
    // (unapproved update) and `one-shot` (adoption) expire without aborting `check` or `settings.json`.
    advanceOnRevList = true;
    await reader.read(repo.id, { fetch: false });
    expect(reader.faults()[0]?.faults).toEqual([
      { kind: "passed", path: ".infinitary/rules/active-once.json" },
      { kind: "passed", path: ".infinitary/rules/one-shot.json" },
    ]);
    expect(scheduler.fileRules(repo.id)).toHaveLength(2);
    expect(scheduler.fileRules(repo.id).every((rule) => rule.source?.commit === initialSha)).toBe(
      true,
    );
    expect(reader.pending(activeOnceRule)).toBeUndefined();
    expect(reader.pending(checkRule)).toMatchObject({ commit: nextSha });
    expect(pendingSettings.get(repo.id)).toMatchObject({
      commit: nextSha,
      settings: { scope: "Updated scope." },
    });
  });

  it("advances past the first repository after stop() interrupts an active pacing delay", async () => {
    const first = await makeRepo(16, false);
    const second = await makeRepo(17, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-restart-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    let secondSweepStarted: (() => void) | undefined;
    const secondSweepWait = new Promise<void>((resolve) => {
      secondSweepStarted = resolve;
    });
    let secondHeads = 0;
    let oldSweepSignal: AbortSignal | undefined;
    let secondSweepSignal: AbortSignal | undefined;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [first, second],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      head: async (repoDir, fetch, signal) => {
        const sha = (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
        if (repoDir === second.path && signal) {
          secondHeads += 1;
          if (secondHeads === 1) {
            oldSweepSignal = signal;
            secondSweepStarted?.();
          } else {
            secondSweepSignal = signal;
          }
        }
        return sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => reader.stop());

    // Warm both repositories first so the next tick reaches `second` and enters the 50 ms
    // `paceBackgroundGit` timer between `ls-tree` and `cat-file`.
    await reader.read(first.id, { fetch: false });
    await reader.read(second.id, { fetch: false });
    const nextSecondSha = await commitRule(second.path, 17, 60, "Updated second prompt.");
    await git(second.path, ["push", "-q", "origin", "main"]);
    second.sha = nextSecondSha;

    reader.tick();
    await secondSweepWait;
    // Wait 15 ms so `second` is inside its `cat-file` pacing timer, then stop().
    await new Promise((resolve) => setTimeout(resolve, 15));
    reader.stop();
    expect(oldSweepSignal?.aborted).toBe(true);
    expect(scheduler.fileRules(second.id)[0]?.source?.commit).not.toBe(nextSecondSha);
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules(second.id)[0]?.source?.commit, {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(nextSecondSha);
    expect(secondSweepSignal).toBeDefined();
    expect(secondSweepSignal).not.toBe(oldSweepSignal);
    expect(secondSweepSignal?.aborted).toBe(false);
  });

  it("paces post-gate Git launches across head fallback, folder, and history when a slow retry competes with a sweep", async () => {
    const retryRepo = await makeRepo(18, false);
    const sweepRepo = await makeRepo(19, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-compete-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    // Enable both rules so subsequent updates enter `approvedChange` (`rev-list` history work).
    let retryCalls = 0;
    let releaseRetry: (() => void) | undefined;
    let onRetryHeld: (() => void) | undefined;
    const retryHeld = new Promise<void>((resolve) => {
      onRetryHeld = resolve;
    });
    let retrySignal: AbortSignal | undefined;
    let sweepSignal: AbortSignal | undefined;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [retryRepo, sweepRepo],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      staggerTimeoutMs: 2_500,
      head: async (repoDir, fetch, signal) => {
        if (repoDir === retryRepo.path && retryCalls !== -1) {
          retryCalls += 1;
          if (retryCalls === 2) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          } else if (retryCalls === 3) {
            retrySignal = signal;
            onRetryHeld?.();
            await new Promise<void>((resolve) => {
              releaseRetry = resolve;
            });
          }
        } else if (repoDir === sweepRepo.path && retryCalls >= 1 && signal) {
          sweepSignal ??= signal;
        }
        return (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
    });
    cleanups.push(() => {
      releaseRetry?.();
      gitProcess.setGitProcessLaunchObserver(undefined);
      reader.stop();
    });

    retryCalls = -1;
    await reader.read(retryRepo.id, { fetch: false });
    await reader.read(sweepRepo.id, { fetch: false });
    for (const rule of scheduler.fileRules()) {
      scheduler.update(rule.id, {}, { enable: true });
    }
    retryCalls = 1;

    retryRepo.sha = await commitRule(retryRepo.path, 18, 60, "Retry update.");
    await git(retryRepo.path, ["push", "-q", "origin", "main"]);
    sweepRepo.sha = await commitRule(sweepRepo.path, 19, 60, "Sweep update.");
    await git(sweepRepo.path, ["push", "-q", "origin", "main"]);

    const launches: Array<{
      cmd: string;
      signal: AbortSignal | undefined;
      aborted: boolean;
      inWorker: boolean | undefined;
      at: number;
    }> = [];
    let releasedAtSweepLaunch = false;
    gitProcess.setGitProcessLaunchObserver((args, signal, timestampMs, inWorker) => {
      const cmd =
        args.find((a) => !a.startsWith("-") && a !== retryRepo.path && a !== sweepRepo.path) ??
        args[0] ??
        "";
      launches.push({ cmd, signal, aborted: Boolean(signal?.aborted), inWorker, at: timestampMs });
      if (!releasedAtSweepLaunch && signal === sweepSignal && cmd === "ls-tree") {
        releasedAtSweepLaunch = true;
        releaseRetry?.();
      }
    });

    reader.tick();
    await retryHeld;
    await expect
      .poll(
        () => {
          const rule = scheduler.fileRules(retryRepo.id)[0];
          return rule ? reader.pending(rule)?.commit : undefined;
        },
        {
          timeout: 10_000,
          interval: 25,
        },
      )
      .toBe(retryRepo.sha);
    await expect
      .poll(
        () => {
          const rule = scheduler.fileRules(sweepRepo.id)[0];
          return rule ? reader.pending(rule)?.commit : undefined;
        },
        {
          timeout: 10_000,
          interval: 25,
        },
      )
      .toBe(sweepRepo.sha);

    gitProcess.setGitProcessLaunchObserver(undefined);
    expect(releasedAtSweepLaunch).toBe(true);
    expect(retrySignal).toBeDefined();
    expect(sweepSignal).toBeDefined();
    expect(sweepSignal?.aborted).toBe(false);
    expect(launches.some((l) => l.signal === retrySignal)).toBe(true);
    expect(launches.some((l) => l.signal === sweepSignal)).toBe(true);
    expect(launches.every((l) => !l.aborted)).toBe(true);
    expect(
      launches.every((l) =>
        process.platform === "win32" ? l.inWorker === true : l.inWorker === false,
      ),
    ).toBe(true);
    expect(launches.some((l) => l.signal === sweepSignal && l.cmd === "ls-tree")).toBe(true);
    expect(launches.some((l) => l.signal === sweepSignal && l.cmd === "cat-file")).toBe(true);
    expect(launches.some((l) => l.signal === sweepSignal && l.cmd === "rev-list")).toBe(true);
    for (let i = 1; i < launches.length; i += 1) {
      const current = launches[i];
      const previous = launches[i - 1];
      if (!current || !previous) throw new Error("Expected launch timestamps");
      expect(current.at - previous.at).toBeGreaterThanOrEqual(40);
    }
  });

  it.runIf(process.platform === "win32")(
    "paces queued worker spawns, cancels queued and in-flight worker launches, and preserves the subprocess error contract across failure and replacement",
    async () => {
      const repo = await makeRepo(20, false);
      const observed: Array<{
        args: readonly string[];
        inWorker: boolean | undefined;
        at: number;
      }> = [];
      gitProcess.setGitProcessLaunchObserver((args, _signal, at, inWorker) => {
        observed.push({ args, inWorker, at });
      });
      cleanups.push(() => gitProcess.setGitProcessLaunchObserver(undefined));

      // 1. Worker-side pacing: submit 3 concurrent requests with an empty host gate; the worker
      // itself spaces actual spawns.
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          Promise.all([
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
          ]),
      );
      expect(observed).toHaveLength(3);
      expect(observed.every((entry) => entry.inWorker === true)).toBe(true);
      for (let i = 1; i < observed.length; i += 1) {
        const current = observed[i];
        const previous = observed[i - 1];
        if (!current || !previous) throw new Error("Expected worker launch timestamps");
        expect(current.at - previous.at).toBeGreaterThanOrEqual(35);
      }

      // 2. Queued cancellation: hold the worker queue behind an acknowledged slow spawn while
      // a second request is acknowledged inside the worker's pacing slot, then abort it before spawn.
      observed.length = 0;
      let onFirstSpawned: (() => void) | undefined;
      const firstSpawned = new Promise<void>((resolve) => {
        onFirstSpawned = resolve;
      });
      let onWorkerQueued: (() => void) | undefined;
      const workerQueued = new Promise<void>((resolve) => {
        onWorkerQueued = resolve;
      });
      gitProcess.setGitProcessLaunchObserver(
        (args, _signal, at, inWorker) => {
          observed.push({ args, inWorker, at });
          onFirstSpawned?.();
        },
        (args) => {
          if (args.includes("--short")) onWorkerQueued?.();
        },
      );
      const queuedAbort = new AbortController();
      const queuedReason = new Error("queued-cancel");
      const firstRun = gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess(process.execPath, ["-e", "setTimeout(() => {}, 250)"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
          }),
      );
      await firstSpawned;
      const secondQueued = gitProcess.withBackgroundGitGate(
        {
          wait: async () => {},
          paceMs: () => 60_000,
        },
        () =>
          gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "--short", "HEAD"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
            signal: queuedAbort.signal,
          }),
      );
      await workerQueued;
      const secondAssertion = expect(secondQueued).rejects.toMatchObject({
        name: "AbortError",
        cause: queuedReason,
      });
      queuedAbort.abort(queuedReason);
      await firstRun;
      await secondAssertion;
      expect(observed).toHaveLength(1);
      expect(observed[0]?.args.includes("--short")).toBe(false);

      // 3. In-flight cancellation: launch a real long-running child in the worker, wait for its
      // spawn observation, abort it, and verify it stops immediately with killed: true and cause.
      observed.length = 0;
      const inFlightAbort = new AbortController();
      const inFlightReason = new Error("inflight-cancel");
      let onSpawned: (() => void) | undefined;
      const spawned = new Promise<void>((resolve) => {
        onSpawned = resolve;
      });
      gitProcess.setGitProcessLaunchObserver((args, _signal, at, inWorker) => {
        observed.push({ args, inWorker, at });
        onSpawned?.();
      });
      const startedAt = Date.now();
      const inFlight = gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
            signal: inFlightAbort.signal,
          }),
      );
      await spawned;
      inFlightAbort.abort(inFlightReason);
      await expect(inFlight).rejects.toMatchObject({
        name: "AbortError",
        cause: inFlightReason,
        killed: true,
      });
      expect(Date.now() - startedAt).toBeLessThan(2000);

      // 4. Error-contract parity & worker isolation/replacement:
      // nonzero exit, ENOENT spawn error with errno, RangeError overflow, and recovery after exit.
      await expect(
        gitProcess.withBackgroundGitGate(
          async () => {},
          () =>
            gitProcess.runGitProcess(
              "git",
              ["-C", repo.path, "rev-parse", "--verify", "missing-ref"],
              {
                env: process.env,
                maxBuffer: 1024 * 1024,
              },
            ),
        ),
      ).rejects.toMatchObject({ code: 128, killed: false, signal: null });

      const [enoentResult, healthySibling] = await gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          Promise.allSettled([
            gitProcess.runGitProcess("nonexistent-git-binary-xyz", ["--version"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
          ]),
      );
      expect(enoentResult.status).toBe("rejected");
      const spawnErr = enoentResult.status === "rejected" ? enoentResult.reason : undefined;
      expect(spawnErr).toMatchObject({ code: "ENOENT" });
      expect(typeof (spawnErr as NodeJS.ErrnoException).errno).toBe("number");
      expect((spawnErr as { killed?: boolean }).killed).toBeUndefined();
      expect(healthySibling).toMatchObject({ status: "fulfilled" });

      let overflowErr: unknown;
      try {
        await gitProcess.withBackgroundGitGate(
          async () => {},
          () =>
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 4,
            }),
        );
      } catch (caught) {
        overflowErr = caught;
      }
      expect(overflowErr).toBeInstanceOf(RangeError);
      expect(overflowErr).toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      expect((overflowErr as { killed?: boolean }).killed).toBeUndefined();

      const [syncThrowResult, syncHealthySibling] = await gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          Promise.allSettled([
            gitProcess.runGitProcess("git", ["\0"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
            gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
              env: process.env,
              maxBuffer: 1024 * 1024,
            }),
          ]),
      );
      expect(syncThrowResult.status).toBe("rejected");
      expect(syncHealthySibling).toMatchObject({ status: "fulfilled" });
      expect(syncHealthySibling.status === "fulfilled" ? syncHealthySibling.value.trim() : "").toBe(
        repo.sha,
      );

      // Refused containment must surface as a typed GitWorkerFailureError, never an ordinary Error,
      // must never cross the admission boundary to dispatch, and must never launch the child binary.
      await gitProcess.terminateGitWorkerForTest();
      const admissionCanaryFile = join(scratchDir("infinitary-admission-canary-"), "ran.txt");
      let dispatchesDuringRefusal = 0;
      gitProcess.setGitRunnerDispatchObserverForTest(() => {
        dispatchesDuringRefusal += 1;
      });
      gitProcess.setGitWorkerFailContainmentForTest(true);
      try {
        await expect(
          gitProcess.withBackgroundGitGate(
            async () => {},
            () =>
              gitProcess.runGitProcess(
                process.execPath,
                ["-e", "require('fs').writeFileSync(process.argv[1], 'ran')", admissionCanaryFile],
                {
                  env: process.env,
                  maxBuffer: 1024 * 1024,
                },
              ),
          ),
        ).rejects.toSatisfy((err: unknown) => gitProcess.isGitWorkerFailure(err));
        expect(dispatchesDuringRefusal).toBe(0);
        expect(existsSync(admissionCanaryFile)).toBe(false);
      } finally {
        gitProcess.setGitRunnerDispatchObserverForTest(undefined);
        gitProcess.setGitWorkerFailContainmentForTest(false);
      }

      // Prime runner lastSpawnAt so the next call enters the pace queue (`waitMs > 0`),
      // then delay IPC cancel delivery (650ms > 500ms pace) so only the out-of-band
      // Windows cancellation event prevents child spawn at the launch boundary.
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess(process.execPath, ["-e", "0"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
          }),
      );
      const delayCanaryFile = join(scratchDir("infinitary-delay-canary-"), "ran.txt");
      const delayAbort = new AbortController();
      const delayReason = new Error("delayed-ipc-cancel");
      let markDelayQueued!: () => void;
      const delayQueued = new Promise<void>((resolveQueued) => {
        markDelayQueued = resolveQueued;
      });
      gitProcess.setGitProcessLaunchObserver(undefined, (args) => {
        if (args.includes(delayCanaryFile)) markDelayQueued();
      });
      gitProcess.setGitWorkerCancelIpcDelayForTest(650);
      try {
        const delayCall = gitProcess.withBackgroundGitGate(
          {
            wait: async () => {},
            paceMs: () => 500,
          },
          () =>
            gitProcess.runGitProcess(
              process.execPath,
              ["-e", "require('fs').writeFileSync(process.argv[1], 'ran')", delayCanaryFile],
              {
                env: process.env,
                maxBuffer: 1024 * 1024,
                signal: delayAbort.signal,
              },
            ),
        );
        await delayQueued;
        delayAbort.abort(delayReason);
        await expect(delayCall).rejects.toMatchObject({
          name: "AbortError",
          cause: delayReason,
        });
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 550));
        expect(existsSync(delayCanaryFile)).toBe(false);
      } finally {
        gitProcess.setGitWorkerCancelIpcDelayForTest(0);
      }

      // Event-open and final-wait failures with a live host signal must fail closed with the
      // intended GitWorkerFailureError, never launch the child binary, and spare an already-pending
      // sibling on the same runner.
      await gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess(process.execPath, ["-e", "0"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
          }),
      );
      const runEventFailCase = async (options: {
        expectedError: RegExp;
        siblingToken: string;
        enableFault: () => void;
        disableFault: () => void;
      }) => {
        const runnerPidBefore = gitProcess.currentGitRunnerPidForTest();
        expect(runnerPidBefore).toBeTypeOf("number");
        const caseDir = scratchDir("infinitary-event-fail-case-");
        const siblingStartedFile = join(caseDir, "sibling-started.txt");
        const siblingStopFile = join(caseDir, "sibling-stop.txt");
        const canaryFile = join(caseDir, "canary.txt");
        let canaryLaunched = false;
        gitProcess.setGitProcessLaunchObserver((args) => {
          if (args.includes(canaryFile)) canaryLaunched = true;
        });

        let siblingSettled = false;
        let pendingSibling: Promise<string> | undefined;
        try {
          pendingSibling = gitProcess
            .withBackgroundGitGate({ wait: async () => {}, paceMs: () => 0 }, () =>
              gitProcess.runGitProcess(
                process.execPath,
                [
                  "-e",
                  "const fs=require('fs'); const startedAt=Date.now(); fs.writeFileSync(process.argv[1],'started'); const t=setInterval(()=>{ if(fs.existsSync(process.argv[2]) || Date.now()-startedAt>15000){ clearInterval(t); process.stdout.write(process.argv[3]); process.exit(0); } },25);",
                  siblingStartedFile,
                  siblingStopFile,
                  options.siblingToken,
                ],
                { env: process.env, maxBuffer: 1024 * 1024 },
              ),
            )
            .finally(() => {
              siblingSettled = true;
            });
          // Attach the sibling settlement expectation before submitting the faulty request.
          const siblingSettlement = expect(pendingSibling).resolves.toBe(options.siblingToken);

          const startedDeadline = Date.now() + 5_000;
          while (!existsSync(siblingStartedFile)) {
            if (Date.now() > startedDeadline) {
              throw new Error("Timed out waiting for pending sibling child to start");
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          expect(siblingSettled).toBe(false);

          const failAbort = new AbortController();
          options.enableFault();
          await expect(
            gitProcess.withBackgroundGitGate(
              async () => {},
              () =>
                gitProcess.runGitProcess(
                  process.execPath,
                  ["-e", "require('fs').writeFileSync(process.argv[1], 'ran')", canaryFile],
                  { env: process.env, maxBuffer: 1024 * 1024, signal: failAbort.signal },
                ),
            ),
          ).rejects.toSatisfy(
            (err: unknown) =>
              gitProcess.isGitWorkerFailure(err) && options.expectedError.test(err.message),
          );
          expect(canaryLaunched).toBe(false);
          expect(existsSync(canaryFile)).toBe(false);
          expect(siblingSettled).toBe(false);
          writeFileSync(siblingStopFile, "stop");
          await siblingSettlement;
          expect(gitProcess.currentGitRunnerPidForTest()).toBe(runnerPidBefore);
        } finally {
          options.disableFault();
          writeFileSync(siblingStopFile, "stop");
          await Promise.race([
            pendingSibling?.catch(() => {}) ?? Promise.resolve(),
            new Promise((r) => setTimeout(r, 2_000)),
          ]);
        }
      };

      await runEventFailCase({
        expectedError: /Failed to open Windows cancellation event/,
        siblingToken: "ok-open",
        enableFault: () => gitProcess.setGitWorkerFailCancelEventOpenForTest(true),
        disableFault: () => gitProcess.setGitWorkerFailCancelEventOpenForTest(false),
      });

      await runEventFailCase({
        expectedError: /Failed to read Windows cancellation event/,
        siblingToken: "ok-wait",
        enableFault: () => gitProcess.setGitWorkerFailCancelEventWaitForTest(true),
        disableFault: () => gitProcess.setGitWorkerFailCancelEventWaitForTest(false),
      });

      // Unexpected loss of the runner itself (without calling `terminateGitWorkerForTest`)
      // must settle in-flight work with GitWorkerFailureError, reap contained children via the
      // job object with launch observation disabled, and recover on a fresh runner.
      gitProcess.setGitProcessLaunchObserver(undefined);
      const victimDir = scratchDir("infinitary-victim-pid-");
      const victimPidFile = join(victimDir, "pid.txt");
      const victimTmpFile = `${victimPidFile}.tmp`;
      const victimStopFile = join(victimDir, "stop.txt");
      const victim = gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess(
            process.execPath,
            [
              "-e",
              "const fs = require('fs'); fs.writeFileSync(process.argv[1], String(process.pid)); fs.renameSync(process.argv[1], process.argv[2]); const t = setInterval(() => { if (fs.existsSync(process.argv[3])) process.exit(0); }, 25); setTimeout(() => { clearInterval(t); process.exit(0); }, 10000);",
              victimTmpFile,
              victimPidFile,
              victimStopFile,
            ],
            {
              env: process.env,
              maxBuffer: 1024 * 1024,
            },
          ),
      );
      const victimRejection = expect(victim).rejects.toSatisfy((err: unknown) =>
        gitProcess.isGitWorkerFailure(err),
      );
      await expect
        .poll(() => existsSync(victimPidFile), { timeout: 5_000, interval: 10 })
        .toBe(true);
      const victimPid = Number(readFileSync(victimPidFile, "utf8").trim());
      const isPidAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      let victimReaped = false;
      cleanups.push(() => {
        if (!victimReaped) writeFileSync(victimStopFile, "stop");
      });
      expect(isPidAlive(victimPid)).toBe(true);
      await gitProcess.killGitRunnerProcessForTest();
      await victimRejection;
      const replacement = gitProcess.withBackgroundGitGate(
        async () => {},
        () =>
          gitProcess.runGitProcess("git", ["-C", repo.path, "rev-parse", "HEAD"], {
            env: process.env,
            maxBuffer: 1024 * 1024,
          }),
      );
      await expect.poll(() => isPidAlive(victimPid), { timeout: 5_000, interval: 20 }).toBe(false);
      victimReaped = true;
      expect((await replacement).trim()).toBe(repo.sha);
    },
  );

  it("preserves prior approval and settings state across minute sweeps when history fails with GitWorkerFailureError", async () => {
    const repo = await makeRepo(21, false);
    const sentinel = await makeRepo(22, false);
    const workspace = new WorkspaceService(appPathsFor(scratchDir("infinitary-pf-wfail-ws-")));
    const db = freshDatabase();
    cleanups.push(() => db.close());

    const scheduler = new Scheduler({
      store: new ScheduleStore(db),
      notify: () => null,
      broadcastEvent: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
    });

    const appliedSettings = new Map<string, { commit: string; settings: unknown }>();
    const pendingSettings = new Map<string, unknown>();
    let sentinelHeads = 0;
    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => [repo, sentinel],
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      head: async (repoDir, fetch, signal) => {
        const sha = (await workspace.dispatchBase(repoDir, "origin", { fetch, signal })).sha;
        if (repoDir === sentinel.path) {
          sentinelHeads += 1;
        }
        return sha;
      },
      captainMerges: () => [],
      notify: () => {},
      now: () => Date.parse("2026-12-05T10:00:00Z"),
      zone: () => "UTC",
      settings: {
        applied: (repoId) => appliedSettings.get(repoId) as never,
        apply: (repoId, commit, settings) => {
          appliedSettings.set(repoId, { commit, settings: settings as never });
          pendingSettings.delete(repoId);
        },
        wait: (repoId, pending) => {
          if (pending) pendingSettings.set(repoId, pending);
          else pendingSettings.delete(repoId);
        },
      },
    });
    cleanups.push(() => reader.stop());

    writeFileSync(
      join(repo.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Initial scope." }),
    );
    const initialSha = await commitRule(repo.path, 21, 60, "Initial with settings.");
    await git(repo.path, ["push", "-q", "origin", "main"]);
    repo.sha = initialSha;
    await reader.read(repo.id, { fetch: false });
    await reader.applySettings(repo.id, initialSha);
    expect(appliedSettings.get(repo.id)?.commit).toBe(initialSha);
    const checkRule = scheduler.fileRules(repo.id)[0];
    if (!checkRule) throw new Error("Expected initial rule");
    scheduler.update(checkRule.id, {}, { enable: true });

    writeFileSync(
      join(repo.path, ".infinitary", "settings.json"),
      JSON.stringify({ scope: "Updated after worker failure." }),
    );
    const nextSha = await commitRule(repo.path, 21, 60, "Updated after worker failure.");
    await git(repo.path, ["push", "-q", "origin", "main"]);
    repo.sha = nextSha;

    const realRunGit = gitProcess.runGitProcess;
    let failMode: "rule" | "settings" | "none" = "rule";
    const spy = vi
      .spyOn(gitProcess, "runGitProcess")
      .mockImplementation(async (file, args, options) => {
        if (
          failMode === "rule" &&
          args.includes("rev-list") &&
          args.some((arg) => arg.includes("check.json") || arg.includes("rules"))
        ) {
          failMode = "none";
          throw new gitProcess.GitWorkerFailureError("simulated rule history worker interruption");
        }
        if (
          failMode === "settings" &&
          args.includes("rev-list") &&
          args.some((arg) => arg.includes("settings.json"))
        ) {
          failMode = "none";
          throw new gitProcess.GitWorkerFailureError(
            "simulated settings history worker interruption",
          );
        }
        return realRunGit(file, args, options);
      });

    // 1. Interrupt rule history on a minute sweep; wait until the sweep advances to `sentinel`
    // (proving `repo`'s sweep settled completely) and verify prior rule/settings state survives.
    const beforeRuleSweep = sentinelHeads;
    reader.tick();
    await expect
      .poll(() => sentinelHeads > beforeRuleSweep && failMode === "none", {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(true);
    expect(reader.faults()).toEqual([]);
    expect(scheduler.fileRules(repo.id)[0]?.source?.commit).toBe(initialSha);
    expect(reader.pending(checkRule)).toBeUndefined();
    expect(pendingSettings.size).toBe(0);
    expect(appliedSettings.get(repo.id)?.commit).toBe(initialSha);

    // 2. Interrupt settings history on the next minute sweep; wait for sweep completion again
    // and verify neither rule nor settings state was lost or stamped read.
    failMode = "settings";
    const beforeSettingsSweep = sentinelHeads;
    reader.tick();
    await expect
      .poll(() => sentinelHeads > beforeSettingsSweep && failMode === "none", {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(true);
    expect(reader.faults()).toEqual([]);
    expect(scheduler.fileRules(repo.id)[0]?.source?.commit).toBe(initialSha);
    expect(reader.pending(checkRule)).toBeUndefined();
    expect(pendingSettings.size).toBe(0);
    expect(appliedSettings.get(repo.id)?.commit).toBe(initialSha);

    // 3. Recovery sweep retries the same head and populates both pending rule and settings.
    spy.mockRestore();
    reader.tick();
    await expect
      .poll(() => reader.pending(checkRule)?.commit === nextSha && pendingSettings.has(repo.id), {
        timeout: 10_000,
        interval: 25,
      })
      .toBe(true);
  });

  it.runIf(process.platform === "win32" && process.env.INFINITARY_BUILT_APP_PROBE === "1")(
    "runs startup and minute-sweep no-fetch project-file checks through the disposable Electron app runner",
    async () => {
      expect(existsSync(resolve("out/main/gitProcess.js"))).toBe(true);
      const repo = await makeRepo(25, false);
      const localSha = repo.sha;
      // Point origin at a nonexistent local path so any `git fetch` fails immediately.
      await git(repo.path, ["remote", "set-url", "origin", join(repo.path, ".missing-origin")]);

      const waitUntil = async (
        predicate: () => Promise<boolean>,
        timeoutMs: number,
        label: string,
      ) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };

      const userDataDir = scratchDir("infinitary-e2e-runner-userdata-");
      const homeDir = scratchDir("infinitary-e2e-runner-home-");
      const gitEnv = {
        GIT_CONFIG_GLOBAL: join(homeDir, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
      };

      const app1 = await launchApp({ userDataDir, homeDir, withMockProvider: true, env: gitEnv });
      try {
        await app1.page.getByRole("button", { name: "Settings", exact: true }).click();
        await app1.page.getByRole("tab", { name: "Projects", exact: true }).click();
        await app1.app.evaluate(({ dialog }, path) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
        }, repo.path);
        await app1.page
          .locator("[data-add-project]")
          .getByRole("button", { name: ADD_PROJECT_WORDS.folderHere })
          .click();
        await waitUntil(
          async () => {
            const repos = await app1.page.evaluate(() => window.infinitary.repos.list());
            return repos.some((entry) => entry.path === repo.path);
          },
          15_000,
          "added project in app1",
        );
      } finally {
        await app1.close();
      }

      // Advance refs/remotes/origin/main to sha1 while keeping HEAD at localSha so startup
      // cannot pass with a retained Check 25 or by reading local HEAD.
      const sha1 = await commitRule(repo.path, 26, 60, "Startup rule 26.");
      await git(repo.path, ["update-ref", "refs/remotes/origin/main", sha1]);
      await git(repo.path, ["reset", "--hard", localSha]);

      const app2 = await launchApp({
        userDataDir,
        homeDir,
        withMockProvider: true,
        env: { ...gitEnv, INFINITARY_GIT_LAUNCH_TRACE: "1" },
      });
      const readCapturedLaunches = () =>
        app2.app.evaluate(
          () =>
            (
              globalThis as unknown as Record<
                string,
                | Array<{
                    repo: string | undefined;
                    command: string | undefined;
                    isFetch: boolean;
                    inWorker: boolean;
                    inBackgroundGate: boolean;
                    caller: string | undefined;
                    timestampMs: number;
                  }>
                | undefined
              >
            ).__infinitaryGitLaunches ?? [],
        );
      try {
        // Startup tick must adopt Check 26 from sha1 via the Windows runner without fetch.
        await waitUntil(
          async () => {
            const res = await app2.page.evaluate(() => window.infinitary.automation.list());
            const rules = Array.isArray(res)
              ? res
              : ((res as { rules?: Array<{ name: string; source?: { commit: string } }> }).rules ??
                []);
            return rules.some((rule) => rule.name === "Check 26" && rule.source?.commit === sha1);
          },
          25_000,
          "Check 26 adopted from sha1 at startup",
        );
        const startupLaunches = await readCapturedLaunches();
        const startupProjectFileLaunches = startupLaunches.filter(
          (entry) => entry.repo === repo.path && entry.caller === "project-files",
        );
        expect(startupProjectFileLaunches.length).toBeGreaterThan(0);
        expect(startupProjectFileLaunches.some((entry) => entry.command === "remote")).toBe(true);
        expect(startupProjectFileLaunches.some((entry) => entry.command === "symbolic-ref")).toBe(
          true,
        );
        expect(startupProjectFileLaunches.some((entry) => entry.command === "rev-parse")).toBe(
          true,
        );
        expect(startupProjectFileLaunches.some((entry) => entry.command === "ls-tree")).toBe(true);
        expect(
          startupProjectFileLaunches.every((entry) => entry.inWorker === true),
          JSON.stringify(startupProjectFileLaunches),
        ).toBe(true);
        expect(startupProjectFileLaunches.some((entry) => entry.isFetch)).toBe(false);

        // Advance refs/remotes/origin/main to sha2 while keeping HEAD at localSha, and wait
        // for the real 60s minute sweep to adopt Check 27 from sha2.
        const sha2 = await commitRule(repo.path, 27, 60, "Minute sweep rule 27.");
        await git(repo.path, ["update-ref", "refs/remotes/origin/main", sha2]);
        await git(repo.path, ["reset", "--hard", localSha]);

        await waitUntil(
          async () => {
            const res = await app2.page.evaluate(() => window.infinitary.automation.list());
            const rules = Array.isArray(res)
              ? res
              : ((res as { rules?: Array<{ name: string; source?: { commit: string } }> }).rules ??
                []);
            return rules.some((rule) => rule.name === "Check 27" && rule.source?.commit === sha2);
          },
          80_000,
          "Check 27 adopted from sha2 on minute sweep",
        );
        const sweepRepoLaunches = (await readCapturedLaunches())
          .slice(startupLaunches.length)
          .filter((entry) => entry.repo === repo.path);
        expect(sweepRepoLaunches.length).toBeGreaterThan(0);
        expect(sweepRepoLaunches.some((entry) => entry.command === "remote")).toBe(true);
        expect(sweepRepoLaunches.some((entry) => entry.command === "symbolic-ref")).toBe(true);
        expect(sweepRepoLaunches.some((entry) => entry.command === "rev-parse")).toBe(true);
        expect(sweepRepoLaunches.some((entry) => entry.command === "ls-tree")).toBe(true);
        expect(
          sweepRepoLaunches.every((entry) => entry.inWorker === true),
          JSON.stringify(sweepRepoLaunches),
        ).toBe(true);
        expect(sweepRepoLaunches.some((entry) => entry.isFetch)).toBe(false);
      } finally {
        await app2.close();
      }
    },
    120_000,
  );
});
