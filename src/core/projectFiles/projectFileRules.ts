import {
  type AppliedFileSettings,
  PROJECT_SETTINGS_PATH,
  type ProjectFileFault,
  type ProjectFileSettings,
  type ProjectRule,
  parseProjectFolder,
  rulePaths,
  sameSettings,
  settingKeysOf,
} from "@shared/projectFiles";
import type { Scheduler } from "../orchestrator/scheduler";
import type { TypedWake } from "../orchestrator/wakes";
import type { ScheduleRecord } from "../storage/scheduleStore";
import { isGitWorkerFailure, withBackgroundGitGate, withGitCaller } from "../workspace/gitProcess";
import { projectFaultWords } from "./faultWords";
import { commitsLanded, commitsTouching, readProjectFolder } from "./readFolder";

/**
 * Rules a repository's own files declare (docs/project-files.md): each
 * registered repository's `.infinitary` folder is read as committed on its
 * default branch, at start, whenever that branch moves, and before each run
 * of one of its rules. Every write goes through the Scheduler, the rules'
 * one writer.
 *
 * What a rule runs is text the captain approved: a new rule arrives turned
 * off, a rule that is off follows its file, and a rule that is on takes new
 * text only when every commit that changed its two files landed through a
 * merge the captain clicked. Anything else waits for the captain's Apply,
 * and the rule runs its last applied text meanwhile. A faulty file holds
 * back only what it declares, keeps its last applied version, and the
 * first mate hears once per commit.
 */

export type FileRulesScheduler = Pick<
  Scheduler,
  "fileRules" | "adoptFileRule" | "applyFileRule" | "retireFileRule" | "followRepository" | "tick"
>;

export type ProjectFileRulesOptions = {
  scheduler: FileRulesScheduler;
  /** The registered repositories, with their folders on this computer. */
  repositories: () => readonly { id: string; name: string; path: string }[];
  /** The project a repository is in now. */
  projectOf: (repoId: string) => { id: string; key: string; name: string } | undefined;
  /**
   * The default branch's commit in a repository's folder; `fetch` first
   * brings it up to date with where the project lives, as before a run.
   */
  head: (repoDir: string, fetch: boolean, signal?: AbortSignal) => Promise<string>;
  /** The commits merges the captain clicked landed on the repository's default branch, as receipts name them. */
  captainMerges: (repoId: string) => readonly string[];
  /** Wakes the first mate (the faults wake, once per commit). */
  notify: (wake: TypedWake) => void;
  /** Told after a read changed what Automation or Projects shows. */
  changed?: () => void;
  /**
   * Each repository's settings from its own `settings.json`
   * (docs/project-files.md, "Settings"); `RepoRegistry` is their one writer.
   * Absent, the reader leaves settings alone.
   */
  settings?: FileSettingsStore;
  now: () => number;
  /** The zone a daily or weekly rule without one takes: this computer's. */
  zone: () => string;
  /** Per-repository background timeout in `tick()` stagger drain; defaults to 5,000 ms. */
  staggerTimeoutMs?: number;
};

/** A rule's file change waiting for the captain's Apply: its new text, or its removal. */
export type PendingFileRule =
  | { commit: string; rule: ProjectRule }
  | { commit: string; removed: true };

/** What the reader needs of the settings' one writer. */
export type FileSettingsStore = {
  applied: (repoId: string) => AppliedFileSettings | undefined;
  apply: (repoId: string, commit: string, settings: ProjectFileSettings) => void;
  /** Record, or clear with undefined, a change waiting for the captain's Apply. */
  wait: (repoId: string, pending: PendingFileSettings | undefined) => void;
};

/** A change to a repository's `settings.json` waiting for the captain's Apply. */
export type PendingFileSettings = { commit: string; settings: ProjectFileSettings };

export type RepositoryFaults = {
  repoId: string;
  commit: string;
  faults: ProjectFileFault[];
};

type Reading = {
  /** The commit last read, and when the last read that fetched first finished. */
  head?: string;
  fetchedAt?: number;
  running?: Promise<void>;
  /** The read after the running one, shared by its askers; it fetches when any asker wanted it. */
  again?: {
    fetch: boolean;
    signal?: AbortSignal;
    done: Promise<void>;
    transfer?: (run: Promise<void>) => void;
  };
  pending: Map<string, PendingFileRule>;
  settingsPending?: PendingFileSettings;
  faults?: RepositoryFaults;
  told?: string;
};

const STAGGER_STEP_TIMEOUT_MS = 5_000;

export class ProjectFileRules {
  private readonly readings = new Map<string, Reading>();
  /** Each captain merge's landed commits, read once: a commit's history never changes. */
  private readonly landed = new Map<string, readonly string[]>();
  private unregister: (() => void) | undefined;
  private staggerTimer: ReturnType<typeof setTimeout> | undefined;
  private staggerResolve: (() => void) | undefined;
  private activeSweep:
    | { repoId: string; controller: AbortController; run?: Promise<void> }
    | undefined;
  private readonly staggerPending = new Set<string>();
  private readonly slowInFlight = new Map<
    string,
    { controller: AbortController; run?: Promise<void> }
  >();
  private paceChain: Promise<void> = Promise.resolve();
  private lastBackgroundGitAt = 0;
  private staggerDraining = false;
  private staggerGeneration = 0;

  constructor(private readonly options: ProjectFileRulesOptions) {}

  /** Read every repository once, then look each minute for a moved default branch. */
  start(ticker: { register(name: string, ms: number, run: (now: number) => unknown): () => void }) {
    if (this.unregister) return;
    this.tick();
    this.unregister = ticker.register("project-files", 60_000, () => this.tick());
  }

  stop(): void {
    this.unregister?.();
    this.unregister = undefined;
    this.cancelStagger();
  }

  /**
   * One look: a repository that left the app retires its rules, and each
   * repository still here is read again in the background, which reads
   * nothing new while its default branch stayed and no change waits.
   * Pending repositories are serialized and paced so fallback or changed-head
   * Git commands do not overlap on the main thread, and any unstarted tail
   * carries forward across ticks.
   */
  tick(): void {
    const here = new Set(this.options.repositories().map((repo) => repo.id));
    for (const record of this.options.scheduler.fileRules()) {
      const repoId = record.source?.repoId;
      if (repoId && !here.has(repoId)) this.options.scheduler.retireFileRule(record.id);
    }
    for (const repoId of this.readings.keys()) if (!here.has(repoId)) this.readings.delete(repoId);
    for (const repoId of [...this.staggerPending]) {
      if (!here.has(repoId)) this.staggerPending.delete(repoId);
    }
    for (const repoId of here) this.staggerPending.add(repoId);
    if (!this.staggerDraining && this.staggerPending.size > 0) {
      void this.drainStagger(this.staggerGeneration);
    }
  }

  private async drainStagger(generation: number): Promise<void> {
    this.staggerDraining = true;
    try {
      while (generation === this.staggerGeneration) {
        const next = this.staggerPending.values().next();
        if (next.done) break;
        const repoId = next.value;
        this.staggerPending.delete(repoId);
        if (!this.options.repositories().some((repo) => repo.id === repoId)) continue;
        // Skip repositories that already have an active read or an isolated slow retry.
        if (this.readings.get(repoId)?.running || this.slowInFlight.has(repoId)) continue;
        const controller = new AbortController();
        const sweepEntry: { repoId: string; controller: AbortController; run?: Promise<void> } = {
          repoId,
          controller,
        };
        this.activeSweep = sweepEntry;
        const timeoutMs = this.options.staggerTimeoutMs ?? STAGGER_STEP_TIMEOUT_MS;
        let timedOut = false;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const stepTimeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        const readPromise = this.read(repoId, { fetch: false, signal: controller.signal });
        sweepEntry.run = readPromise;
        try {
          await Promise.race([
            readPromise,
            new Promise<void>((resolve) => {
              controller.signal.addEventListener(
                "abort",
                () => {
                  // Allow in-flight Git teardown to settle before releasing an uncancelled FS wait.
                  graceTimer = setTimeout(() => {
                    this.abandonRunningRead(repoId, readPromise);
                    resolve();
                  }, 500);
                },
                { once: true },
              );
            }),
          ]);
        } finally {
          clearTimeout(stepTimeout);
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          if (this.activeSweep === sweepEntry) this.activeSweep = undefined;
        }
        if (timedOut && generation === this.staggerGeneration && !this.slowInFlight.has(repoId)) {
          void this.runSlowRetry(repoId, generation);
        }
        if (generation !== this.staggerGeneration || this.staggerPending.size === 0) break;
      }
    } finally {
      if (generation === this.staggerGeneration) this.staggerDraining = false;
    }
  }

  private paceDelayMs(): number {
    return Math.min(50, Math.floor(30_000 / Math.max(1, this.staggerPending.size + 1)));
  }

  /**
   * Shared pacing gate for both normal sweeps and isolated slow retries so
   * background Git launches stay spaced without letting a hung repo block others.
   */
  private async paceBackgroundGit(signal?: AbortSignal): Promise<void> {
    if (!signal) return;
    if (signal.aborted) throw signal.reason;
    const delayLimitMs = this.paceDelayMs();
    const slot = this.paceChain.then(
      () =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const elapsed = Date.now() - this.lastBackgroundGitAt;
          const delayMs = Math.max(0, delayLimitMs - elapsed);
          if (delayMs === 0) {
            this.lastBackgroundGitAt = Date.now();
            resolve();
            return;
          }
          const onAbort = () => {
            if (this.staggerTimer === timer) this.staggerTimer = undefined;
            if (this.staggerResolve === settle) this.staggerResolve = undefined;
            clearTimeout(timer);
            resolve();
          };
          const settle = () => {
            signal.removeEventListener("abort", onAbort);
            if (this.staggerTimer === timer) this.staggerTimer = undefined;
            if (this.staggerResolve === settle) this.staggerResolve = undefined;
            this.lastBackgroundGitAt = Date.now();
            resolve();
          };
          this.staggerResolve = settle;
          const timer = setTimeout(settle, delayMs);
          this.staggerTimer = timer;
          signal.addEventListener("abort", onAbort, { once: true });
        }),
    );
    this.paceChain = slot.catch(() => {});
    await slot;
    if (signal.aborted) throw signal.reason;
  }

  /**
   * Runs one timed-out repository's retry independently per repository so one
   * hung checkout cannot block other slow repositories, while sharing the
   * background pacing gate before launching Git work.
   */
  private async runSlowRetry(repoId: string, generation: number): Promise<void> {
    const entry: { controller: AbortController; run?: Promise<void> } = {
      controller: new AbortController(),
    };
    this.slowInFlight.set(repoId, entry);
    try {
      if (
        generation !== this.staggerGeneration ||
        entry.controller.signal.aborted ||
        this.readings.get(repoId)?.running ||
        !this.options.repositories().some((repo) => repo.id === repoId)
      ) {
        return;
      }
      await this.read(repoId, { fetch: false, signal: entry.controller.signal });
    } catch {
      // Aborted or failed retries leave existing applied rules intact.
    } finally {
      if (this.slowInFlight.get(repoId) === entry) this.slowInFlight.delete(repoId);
    }
  }

  private abandonRunningRead(repoId: string, abandoned: Promise<void>): void {
    const reading = this.readings.get(repoId);
    if (!reading || reading.running !== abandoned) return;
    reading.running = undefined;
    const queued = reading.again;
    if (!queued) return;
    reading.again = undefined;
    queued.transfer?.(this.read(repoId, { fetch: queued.fetch, signal: queued.signal }));
  }

  private cancelStagger(): void {
    this.staggerGeneration += 1;
    this.staggerDraining = false;
    this.staggerPending.clear();
    const sweep = this.activeSweep;
    this.activeSweep = undefined;
    if (sweep) {
      sweep.controller.abort();
      if (sweep.run) this.abandonRunningRead(sweep.repoId, sweep.run);
    }
    const retries = [...this.slowInFlight.entries()];
    this.slowInFlight.clear();
    for (const [repoId, entry] of retries) {
      entry.controller.abort();
      if (entry.run) this.abandonRunningRead(repoId, entry.run);
    }
    if (this.staggerTimer !== undefined) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = undefined;
    }
    const resolve = this.staggerResolve;
    this.staggerResolve = undefined;
    resolve?.();
    this.paceChain = Promise.resolve();
  }

  /**
   * Whether a due rule may run (`SchedulerOptions.fileRuleReady`): its
   * repository was read, fetching first, since it came due, so a merge on
   * the project's host is read before the run. A missing read starts now,
   * and the scheduler runs the rule once it finishes, even when the fetch
   * failed: the rule then runs what it last applied.
   */
  ready(record: ScheduleRecord): boolean {
    const repoId = record.source?.repoId;
    if (!repoId || !this.options.repositories().some((repo) => repo.id === repoId)) return true;
    const reading = this.readings.get(repoId);
    if (reading?.fetchedAt !== undefined && reading.fetchedAt >= record.nextFire) return true;
    void this.read(repoId, { fetch: true }).then(() =>
      this.options.scheduler.tick(this.options.now()),
    );
    return false;
  }

  /** A rule's change waiting for Apply, or undefined. */
  pending(record: ScheduleRecord): PendingFileRule | undefined {
    const source = record.source;
    return source ? this.readings.get(source.repoId)?.pending.get(source.key) : undefined;
  }

  /** Every repository's faults at its last read commit; a repository with none is left out. */
  faults(): RepositoryFaults[] {
    return [...this.readings.values()].flatMap((reading) =>
      reading.faults && reading.faults.faults.length > 0 ? [reading.faults] : [],
    );
  }

  /**
   * The captain's Apply (docs/project-files.md, "Apply"): the rule takes the
   * change Settings showed, at `commit`, stamped as the captain's, or goes
   * when the change removed its files. A change that moved since is refused,
   * so a click never applies text the captain did not see.
   */
  async apply(record: ScheduleRecord, commit: string): Promise<"applied" | "retired"> {
    const source = record.source;
    if (!source) throw new Error("That automation is not from a project file.");
    await this.read(source.repoId, { fetch: false });
    const reading = this.readings.get(source.repoId);
    const waiting = reading?.pending.get(source.key);
    if (!waiting || waiting.commit !== commit)
      throw new Error("The file changed since Settings showed it. Look at the change again.");
    reading?.pending.delete(source.key);
    if ("removed" in waiting) {
      this.options.scheduler.retireFileRule(record.id);
      this.options.changed?.();
      return "retired";
    }
    this.options.scheduler.applyFileRule(record.id, waiting.rule, waiting.commit, {
      captain: true,
    });
    this.options.changed?.();
    return "applied";
  }

  /**
   * Read one repository. While a read runs, an asker waits for one more
   * read after it, which every asker meanwhile shares: the running read may
   * have started before what the asker needs, such as a fetch or a click.
   */
  read(repoId: string, ask: { fetch: boolean; signal?: AbortSignal }): Promise<void> {
    this.staggerPending.delete(repoId);
    // Direct requests (ready, apply) supersede an in-flight slow retry so a hung
    // retry cannot block on-demand reads, without detaching another direct read.
    if (!ask.signal) {
      const slow = this.slowInFlight.get(repoId);
      if (slow) {
        slow.controller.abort();
        this.slowInFlight.delete(repoId);
        if (slow.run) this.abandonRunningRead(repoId, slow.run);
      }
    }
    const reading = this.readingOf(repoId);
    if (reading.running) {
      if (reading.again) {
        reading.again.fetch ||= ask.fetch;
        if (!ask.signal) reading.again.signal = undefined;
        return reading.again.done;
      }
      let transfer: ((run: Promise<void>) => void) | undefined;
      const again: NonNullable<Reading["again"]> = {
        fetch: ask.fetch,
        signal: ask.signal,
        done: new Promise<void>((resolve, reject) => {
          let settled = false;
          transfer = (run) => {
            if (settled) return;
            settled = true;
            run.then(resolve, reject);
          };
          void reading.running?.then(() => {
            if (settled) return;
            settled = true;
            if (reading.again === again) reading.again = undefined;
            this.read(repoId, { fetch: again.fetch, signal: again.signal }).then(resolve, reject);
          });
        }),
      };
      again.transfer = transfer;
      reading.again = again;
      return again.done;
    }
    const runBody = () =>
      withGitCaller("project-files", () => this.readOnce(repoId, reading, ask.fetch, ask.signal));
    const run = (
      ask.signal
        ? withBackgroundGitGate(
            { wait: () => this.paceBackgroundGit(ask.signal), paceMs: () => this.paceDelayMs() },
            runBody,
          )
        : runBody()
    )
      .catch(() => {
        // An unreadable folder or default branch changes nothing; the rules
        // keep what they last applied, and a due rule runs it.
      })
      .finally(() => {
        if (ask.fetch) reading.fetchedAt = this.options.now();
        if (reading.running === run) reading.running = undefined;
      });
    reading.running = run;
    const slowEntry = ask.signal ? this.slowInFlight.get(repoId) : undefined;
    if (slowEntry && slowEntry.controller.signal === ask.signal) {
      slowEntry.run = run;
    }
    return run;
  }

  private readingOf(repoId: string): Reading {
    let reading = this.readings.get(repoId);
    if (!reading) {
      reading = { pending: new Map() };
      this.readings.set(repoId, reading);
    }
    return reading;
  }

  private async readOnce(
    repoId: string,
    reading: Reading,
    fetch: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const repo = this.options.repositories().find((each) => each.id === repoId);
    if (!repo || signal?.aborted) return;
    const head = await this.options.head(repo.path, fetch, signal);
    if (signal?.aborted) return;
    if (head === reading.head && reading.pending.size === 0 && !reading.settingsPending) {
      this.followProject(repoId);
      return;
    }
    const folder = parseProjectFolder(await readProjectFolder(repo.path, head, signal), {
      zone: this.options.zone(),
    });
    // A repository taken off the app while git answered keeps no rules;
    // the tick that saw it go retired them.
    if (signal?.aborted || !this.options.repositories().some((each) => each.id === repoId)) return;
    const project = this.options.projectOf(repoId);
    // Each rule is looked up again just before its decision: the captain
    // may turn a draft on while an earlier rule's history is read.
    const current = (key: string) =>
      this.options.scheduler.fileRules(repoId).find((record) => record.source?.key === key);
    const keys = new Set(
      this.options.scheduler.fileRules(repoId).flatMap((record) => record.source?.key ?? []),
    );
    const faults: ProjectFileFault[] = [...folder.faults];
    const pending = new Map<string, PendingFileRule>();
    const ruleOps: Array<{ rule?: ProjectRule; run: () => void }> = [];
    const isExpiredOnce = (rule: ProjectRule, existing: ScheduleRecord | undefined) =>
      rule.spec.kind === "once" && rule.spec.at <= this.options.now() && !sameText(existing, rule);
    let landed: Promise<Set<string>> | undefined;
    const approved = () => {
      landed ??= this.approvedCommits(repo.path, repoId, signal);
      return landed;
    };
    for (const [key, entry] of folder.rules) {
      if (signal?.aborted) return;
      const record = current(key);
      if ("faults" in entry) {
        faults.push(...entry.faults);
        continue;
      }
      const rule = entry.rule;
      if (isExpiredOnce(rule, record)) {
        faults.push({ kind: "passed", path: rule.paths[0] });
        continue;
      }
      try {
        if (!record) {
          ruleOps.push({
            rule,
            run: () => {
              const latest = current(key);
              if (isExpiredOnce(rule, latest)) {
                faults.push({ kind: "passed", path: rule.paths[0] });
                return;
              }
              if (!latest) {
                this.options.scheduler.adoptFileRule(
                  { repoId, key, commit: head },
                  rule,
                  project?.id,
                );
              }
            },
          });
        } else if (record.state === "draft" || sameText(record, rule)) {
          if (record.source?.commit !== head || !sameText(record, rule)) {
            ruleOps.push({
              rule,
              run: () => {
                const latest = current(key);
                if (!latest) return;
                if (isExpiredOnce(rule, latest)) {
                  faults.push({ kind: "passed", path: rule.paths[0] });
                  return;
                }
                if (latest.state === "draft" || sameText(latest, rule)) {
                  if (latest.source?.commit !== head || !sameText(latest, rule)) {
                    this.options.scheduler.applyFileRule(latest.id, rule, head);
                  }
                } else {
                  // Draft was enabled while later history waited: stage update for Apply.
                  pending.set(key, { commit: head, rule });
                }
              },
            });
          }
        } else if (
          await this.approvedChange(
            repo.path,
            record.source?.commit,
            head,
            rule.paths,
            approved,
            signal,
          )
        ) {
          ruleOps.push({
            rule,
            run: () => {
              const latest = current(key);
              if (!latest) return;
              if (isExpiredOnce(rule, latest)) {
                faults.push({ kind: "passed", path: rule.paths[0] });
                return;
              }
              this.options.scheduler.applyFileRule(latest.id, rule, head, { captain: true });
            },
          });
        } else {
          ruleOps.push({
            rule,
            run: () => {
              const latest = current(key);
              if (isExpiredOnce(rule, latest)) {
                faults.push({ kind: "passed", path: rule.paths[0] });
                return;
              }
              pending.set(key, { commit: head, rule });
            },
          });
        }
      } catch (caught) {
        if (signal?.aborted || isGitWorkerFailure(caught)) throw caught;
        faults.push({ kind: "invalid", path: rule.paths[0], field: "when" });
      }
    }
    for (const key of keys) {
      if (signal?.aborted) return;
      const record = current(key);
      if (!record || folder.rules.has(key)) continue;
      if (record.state === "draft") {
        ruleOps.push({
          run: () => {
            const latest = current(key);
            if (!latest) return;
            if (latest.state === "draft") this.options.scheduler.retireFileRule(latest.id);
            else pending.set(key, { commit: head, removed: true });
          },
        });
      } else if (
        await this.approvedChange(
          repo.path,
          record.source?.commit,
          head,
          rulePaths(key),
          approved,
          signal,
        )
      ) {
        ruleOps.push({
          run: () => {
            const latest = current(key);
            if (latest) this.options.scheduler.retireFileRule(latest.id);
          },
        });
      } else {
        pending.set(key, { commit: head, removed: true });
      }
    }
    const settingsOutcome = await this.settingsAt(
      repoId,
      repo.path,
      head,
      folder.settings,
      approved,
      signal,
    );
    if (signal?.aborted || !this.options.repositories().some((each) => each.id === repoId)) return;
    for (const op of ruleOps) {
      try {
        op.run();
      } catch (caught) {
        if (!op.rule) throw caught;
        faults.push(
          isExpiredOnce(op.rule, current(op.rule.key))
            ? { kind: "passed", path: op.rule.paths[0] }
            : { kind: "invalid", path: op.rule.paths[0], field: "when" },
        );
      }
    }
    settingsOutcome.commit();
    reading.settingsPending = settingsOutcome.pending;
    reading.head = head;
    reading.pending = pending;
    reading.faults = { repoId, commit: head, faults };
    this.followProject(repoId);
    if (faults.length > 0 && reading.told !== head) {
      reading.told = head;
      this.options.notify({
        facts: {
          kind: "project-files-faulty",
          repository: { name: repo.name },
          ...(project ? { project: { key: project.key, name: project.name } } : {}),
          commit: head,
          faults: faults.map(projectFaultWords),
        },
        once: `project-files-faulty:${repoId}:${head}`,
      });
    }
    this.options.changed?.();
  }

  /**
   * The captain's Apply of a repository's waiting settings change, at the
   * commit Settings showed; refused when the change moved since.
   */
  async applySettings(repoId: string, commit: string): Promise<void> {
    const store = this.options.settings;
    if (!store) throw new Error("This repository's settings are not read from its files.");
    await this.read(repoId, { fetch: false });
    const reading = this.readings.get(repoId);
    const waiting = reading?.settingsPending;
    if (!reading || !waiting || waiting.commit !== commit)
      throw new Error("The file changed since Settings showed it. Look at the change again.");
    reading.settingsPending = undefined;
    store.apply(repoId, waiting.commit, waiting.settings);
    this.options.changed?.();
  }

  /**
   * Which settings a read at `head` applies (docs/project-files.md, "Which
   * settings apply"), by the rules' own rule: a change every commit of which
   * since the applied one landed through a merge the captain clicked applies
   * now, and any other waits for Apply, returned here. A first read applies
   * a file that sets nothing and holds one that sets something, since no
   * merge of the captain's brought it. Settings a fault holds back keep what
   * they last applied, and nothing waits.
   */
  private async settingsAt(
    repoId: string,
    repoDir: string,
    head: string,
    settings: ProjectFileSettings | undefined,
    approved: () => Promise<Set<string>>,
    signal?: AbortSignal,
  ): Promise<{ pending: PendingFileSettings | undefined; commit: () => void }> {
    const store = this.options.settings;
    if (!store) return { pending: undefined, commit: () => {} };
    let pending: PendingFileSettings | undefined;
    let applySettings = false;
    const applied = store.applied(repoId);
    if (!settings) pending = undefined;
    else if (!applied) {
      if (settingKeysOf(settings).length === 0) applySettings = true;
      else pending = { commit: head, settings };
    } else if (sameSettings(applied.settings, settings)) {
      if (applied.commit !== head) applySettings = true;
    } else if (
      await this.approvedChange(
        repoDir,
        applied.commit,
        head,
        [PROJECT_SETTINGS_PATH],
        approved,
        signal,
      )
    ) {
      applySettings = true;
    } else pending = { commit: head, settings };
    return {
      pending,
      commit: () => {
        if (applySettings && settings) store.apply(repoId, head, settings);
        store.wait(repoId, pending);
      },
    };
  }

  /** A repository's rules join the project it is in now, as after a move. */
  private followProject(repoId: string): void {
    const projectId = this.options.projectOf(repoId)?.id;
    if (this.options.scheduler.followRepository(repoId, projectId) > 0) this.options.changed?.();
  }

  /**
   * Whether every commit that changed a rule's or the settings' files since
   * the version applied, `from`, landed through a merge the captain clicked. A default branch that
   * no longer holds the applied commit approves nothing.
   */
  private async approvedChange(
    repoDir: string,
    from: string | undefined,
    head: string,
    paths: readonly string[],
    approved: () => Promise<Set<string>>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!from || signal?.aborted) return false;
    const touching = await commitsTouching(repoDir, from, head, paths, signal);
    if (!touching) return false;
    if (touching.length === 0) return true;
    const set = await approved();
    return touching.every((commit) => set.has(commit));
  }

  private async approvedCommits(
    repoDir: string,
    repoId: string,
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    const set = new Set<string>();
    for (const sha of this.options.captainMerges(repoId)) {
      if (signal?.aborted) throw signal.reason;
      let landed = this.landed.get(sha);
      if (!landed) {
        const read = await commitsLanded(repoDir, sha, signal);
        if (!read) continue;
        landed = read;
        this.landed.set(sha, landed);
      }
      for (const commit of landed) set.add(commit);
    }
    return set;
  }
}

/** Whether a saved rule already runs what its file says. */
function sameText(record: ScheduleRecord | undefined, rule: ProjectRule): boolean {
  return (
    record !== undefined &&
    record.name === rule.name &&
    record.prompt === rule.prompt &&
    JSON.stringify(sorted(record.spec)) === JSON.stringify(sorted(rule.spec))
  );
}

function sorted(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, inner]) => [key, sorted(inner)]),
  );
}
