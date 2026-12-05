import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FreezeLine, FreezeRecorder } from "@core/freeze/freezeRecorder";
import { armWatchdog } from "@core/freeze/watchdog";
import { Scheduler } from "@core/orchestrator/scheduler";
import { appPathsFor } from "@core/paths";
import { ScheduleStore } from "@core/storage/scheduleStore";
import { git } from "@core/workspace/git";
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
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function makeRepo(index: number, packed: boolean) {
  const origin = scratchDir(`infinitary-pf-freeze-origin-${index}-`);
  const clone = scratchDir(`infinitary-pf-freeze-clone-${index}-`);
  await git(origin, ["init", "-q", "--bare", "-b", "main"]);
  await git(clone, ["clone", "-q", origin, "."]);
  mkdirSync(join(clone, ".infinitary", "rules"), { recursive: true });
  writeFileSync(
    join(clone, ".infinitary", "rules", "check.json"),
    JSON.stringify({ name: `Check ${index}`, when: { kind: "every", minutes: 60 } }),
  );
  writeFileSync(join(clone, ".infinitary", "rules", "check.md"), `Inspect repo ${index}.`);
  await git(clone, ["add", "-A"]);
  await git(clone, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  await git(clone, ["push", "-q", "-u", "origin", "main"]);
  await git(clone, ["remote", "set-head", "origin", "main"]);
  if (packed) await git(clone, ["pack-refs", "--all"]);
  const sha = (await git(clone, ["rev-parse", "HEAD"])).trim();
  return { id: `repo-${index}`, name: `Repo ${index}`, path: clone, sha };
}

describe("ProjectFileRules minute-pass stalls", () => {
  it("runs a minute pass across 8 repositories under FreezeRecorder with zero stalls", async () => {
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

    const reader = new ProjectFileRules({
      scheduler,
      repositories: () => repos,
      projectOf: (repoId) => ({ id: `p-${repoId}`, key: repoId.toUpperCase(), name: repoId }),
      head: async (repoDir, fetch) =>
        (await workspace.dispatchBase(repoDir, "origin", { fetch })).sha,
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

    // First pass: adopts rules from all 8 repos.
    reader.tick();
    await expect
      .poll(() => scheduler.fileRules().length, { timeout: 10_000, interval: 50 })
      .toBe(8);

    // Steady-state minute pass: all 8 repos' heads are unchanged.
    stalls.length = 0;
    reader.tick();
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(stalls).toEqual([]);
    for (const repo of repos) {
      const rule = scheduler.fileRules(repo.id).find((entry) => entry.source?.key === "check");
      expect(rule?.source?.commit).toBe(repo.sha);
    }
  });
});
