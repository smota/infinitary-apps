import { AsyncLocalStorage } from "node:async_hooks";
import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostPlatform } from "../platform";
import type { GitRunnerReply, GitRunnerRequest } from "./gitProcessEntry";
import {
  buildSubprocessError,
  runDirectSubprocess,
  type SubprocessErrorPayload,
} from "./gitSubprocess";

const require = createRequire(import.meta.url);

export class GitWorkerFailureError extends Error {
  readonly code = "ERR_GIT_WORKER_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "GitWorkerFailureError";
  }
}

export function isGitWorkerFailure(error: unknown): error is GitWorkerFailureError {
  return error instanceof GitWorkerFailureError;
}

export type GitRunnerProcess = {
  readonly spawned: Promise<number | undefined>;
  postMessage: (message: GitRunnerRequest) => void;
  onMessage: (listener: (message: GitRunnerReply) => void) => void;
  onExit: (listener: (code: number | null) => void) => void;
  onError?: (listener: (error: Error) => void) => void;
  onDisconnect?: (listener: () => void) => void;
  kill: () => void;
};

export type GitRunnerSpawner = {
  spawn: () => GitRunnerProcess;
};

let registeredRunnerSpawner: GitRunnerSpawner | undefined;

/** Registers the host's Electron utility-process spawner for Windows background Git. */
export function setGitRunnerSpawner(spawner: GitRunnerSpawner | undefined): void {
  registeredRunnerSpawner = spawner;
}

type WindowsHandle = unknown;

type WindowsJobApi = {
  createJobObject: (attributes: unknown, name: string | null) => WindowsHandle | null;
  setInformationJobObject: (
    job: WindowsHandle,
    infoClass: number,
    info: Buffer,
    length: number,
  ) => number;
  openProcess: (access: number, inherit: number, pid: number) => WindowsHandle | null;
  assignProcessToJobObject: (job: WindowsHandle, process: WindowsHandle) => number;
  getExitCodeProcess: (process: WindowsHandle, code: number[]) => number;
  terminateJobObject: (job: WindowsHandle, exitCode: number) => number;
  createEvent: (
    attributes: null,
    manualReset: number,
    initialState: number,
    name: string,
  ) => WindowsHandle | null;
  setEvent: (event: WindowsHandle) => number;
  closeHandle: (handle: WindowsHandle) => number;
};

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_EXTENDED_LIMIT_BUFFER_BYTES = 144;
const JOB_LIMIT_FLAGS_OFFSET = 16;
const PROCESS_ADMISSION_ACCESS = 0x1101;
const STILL_ACTIVE = 259;

let cachedWinJobApi: WindowsJobApi | null | undefined;

function windowsJobApi(): WindowsJobApi | null {
  if (cachedWinJobApi !== undefined) return cachedWinJobApi;
  if (hostPlatform() !== "win32") {
    cachedWinJobApi = null;
    return null;
  }
  try {
    const koffi = require("koffi") as {
      load: (lib: string) => { func: (sig: string) => (...args: never[]) => unknown };
    };
    const kernel32 = koffi.load("kernel32.dll");
    cachedWinJobApi = {
      createJobObject: kernel32.func(
        "void * __stdcall CreateJobObjectW(void *attributes, const char16_t *name)",
      ) as WindowsJobApi["createJobObject"],
      setInformationJobObject: kernel32.func(
        "int32_t __stdcall SetInformationJobObject(void *job, int32_t infoClass, void *info, uint32_t length)",
      ) as WindowsJobApi["setInformationJobObject"],
      openProcess: kernel32.func(
        "void * __stdcall OpenProcess(uint32_t access, int32_t inherit, uint32_t pid)",
      ) as WindowsJobApi["openProcess"],
      assignProcessToJobObject: kernel32.func(
        "int32_t __stdcall AssignProcessToJobObject(void *job, void *process)",
      ) as WindowsJobApi["assignProcessToJobObject"],
      getExitCodeProcess: kernel32.func(
        "int32_t __stdcall GetExitCodeProcess(void *process, _Out_ uint32_t *code)",
      ) as WindowsJobApi["getExitCodeProcess"],
      terminateJobObject: kernel32.func(
        "int32_t __stdcall TerminateJobObject(void *job, uint32_t exitCode)",
      ) as WindowsJobApi["terminateJobObject"],
      createEvent: kernel32.func(
        "void * __stdcall CreateEventW(void *attributes, int32_t manualReset, int32_t initialState, const char16_t *name)",
      ) as WindowsJobApi["createEvent"],
      setEvent: kernel32.func(
        "int32_t __stdcall SetEvent(void *event)",
      ) as WindowsJobApi["setEvent"],
      closeHandle: kernel32.func(
        "int32_t __stdcall CloseHandle(void *handle)",
      ) as WindowsJobApi["closeHandle"],
    };
  } catch {
    cachedWinJobApi = null;
  }
  return cachedWinJobApi;
}

function createWindowsWorkerJob(): WindowsHandle {
  const api = windowsJobApi();
  if (!api) {
    throw new GitWorkerFailureError("Windows job containment API unavailable for Git runner");
  }
  const jobHandle = api.createJobObject(null, null);
  if (!jobHandle) {
    throw new GitWorkerFailureError("Failed to create Windows job object for Git runner");
  }
  const limitInfo = Buffer.alloc(JOB_EXTENDED_LIMIT_BUFFER_BYTES);
  limitInfo.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_LIMIT_FLAGS_OFFSET);
  if (
    !api.setInformationJobObject(
      jobHandle,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      limitInfo,
      limitInfo.length,
    )
  ) {
    closeWindowsHandle(jobHandle);
    throw new GitWorkerFailureError("Failed to configure KILL_ON_JOB_CLOSE on Windows job object");
  }
  return jobHandle;
}

function admitProcessToWindowsJob(
  jobHandle: WindowsHandle,
  pid: number | undefined,
  forceFail: boolean,
): void {
  if (forceFail) {
    throw new GitWorkerFailureError("Simulated Windows runner job containment refusal");
  }
  const api = windowsJobApi();
  if (!api) {
    throw new GitWorkerFailureError("Windows job containment API unavailable for Git runner");
  }
  if (pid === undefined) {
    throw new GitWorkerFailureError("Missing Git runner PID for job containment");
  }
  const proc = api.openProcess(PROCESS_ADMISSION_ACCESS, 0, pid);
  if (!proc) {
    throw new GitWorkerFailureError("Failed to open Git runner process for job containment");
  }
  try {
    if (!api.assignProcessToJobObject(jobHandle, proc)) {
      const code = [0];
      const ok = api.getExitCodeProcess(proc, code);
      const exited = Boolean(ok) && code[0] !== STILL_ACTIVE;
      throw new GitWorkerFailureError(
        exited
          ? "Git runner exited before job containment"
          : "Failed to assign Git runner to Windows job object",
      );
    }
  } finally {
    closeWindowsHandle(proc);
  }
}

function closeWindowsHandle(handle: WindowsHandle | undefined): void {
  if (!handle) return;
  const api = windowsJobApi();
  if (!api) return;
  try {
    api.closeHandle(handle);
  } catch {
    // Handle already closed.
  }
}

function terminateAndCloseWindowsJob(handle: WindowsHandle | undefined): void {
  if (!handle) return;
  const api = windowsJobApi();
  if (!api) return;
  try {
    api.terminateJobObject(handle, 1);
  } catch {
    // Job already terminated.
  } finally {
    closeWindowsHandle(handle);
  }
}

function resolveNodeEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const jsEntry = join(here, "gitProcessEntry.js");
  if (existsSync(jsEntry)) return jsEntry;
  return join(here, "gitProcessEntry.ts");
}

function createNodeFallbackSpawner(): GitRunnerSpawner {
  return {
    spawn: (): GitRunnerProcess => {
      const entry = resolveNodeEntryPath();
      const child = fork(entry, [], {
        env: process.env,
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      } as Parameters<typeof fork>[2]);
      let exited = false;
      const errorListeners: Array<(error: Error) => void> = [];
      let resolveSpawn: ((pid: number | undefined) => void) | undefined;
      const spawned = new Promise<number | undefined>((resolve) => {
        resolveSpawn = resolve;
      });
      if (child.pid !== undefined) resolveSpawn?.(child.pid);
      child.once("spawn", () => resolveSpawn?.(child.pid));
      child.once("error", () => resolveSpawn?.(undefined));
      child.once("exit", () => {
        exited = true;
        resolveSpawn?.(undefined);
      });
      return {
        spawned,
        postMessage: (message) => {
          if (exited || !child.connected) {
            throw new Error("Git runner IPC channel is disconnected");
          }
          child.send(message, (err) => {
            if (!err) return;
            for (const listener of errorListeners) listener(err);
          });
        },
        onMessage: (listener) => {
          child.on("message", (msg) => listener(msg as GitRunnerReply));
        },
        onExit: (listener) => {
          child.once("exit", (code) => listener(code));
        },
        onError: (listener) => {
          errorListeners.push(listener);
          child.once("error", listener);
        },
        onDisconnect: (listener) => {
          child.once("disconnect", listener);
        },
        kill: () => {
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }
        },
      };
    },
  };
}

type BackgroundGitGate = {
  wait: () => Promise<void>;
  paceMs: () => number;
};

const backgroundGitGate = new AsyncLocalStorage<BackgroundGitGate>();
const gitCaller = new AsyncLocalStorage<string>();
let launchObserver:
  | ((
      args: readonly string[],
      signal: AbortSignal | undefined,
      timestampMs: number,
      inWorker?: boolean,
      inBackgroundGate?: boolean,
      caller?: string,
    ) => void)
  | undefined;
let queuedObserver: ((args: readonly string[]) => void) | undefined;
let failContainmentForTest = false;
let failCancelEventOpenForTest = false;
let failCancelEventWaitForTest = false;
let cancelIpcDelayMsForTest = 0;
let dispatchObserverForTest: ((args: readonly string[]) => void) | undefined;

/** Test-only hook to simulate Windows runner job-containment refusal. */
export function setGitWorkerFailContainmentForTest(fail: boolean): void {
  failContainmentForTest = fail;
}

/** Test-only hook to simulate an unavailable cancellation event on `OpenEventW`. */
export function setGitWorkerFailCancelEventOpenForTest(fail: boolean): void {
  failCancelEventOpenForTest = fail;
}

/** Test-only hook to simulate a failed `WaitForSingleObject` check at final launch. */
export function setGitWorkerFailCancelEventWaitForTest(fail: boolean): void {
  failCancelEventWaitForTest = fail;
}

/** Test-only hook to delay IPC `{ cancel }` delivery while keeping out-of-band cancellation immediate. */
export function setGitWorkerCancelIpcDelayForTest(delayMs: number): void {
  cancelIpcDelayMsForTest = delayMs;
}

/** Test-only hook observing whether a run request crosses the admission boundary to `postMessage`. */
export function setGitRunnerDispatchObserverForTest(
  observer: ((args: readonly string[]) => void) | undefined,
): void {
  dispatchObserverForTest = observer;
}

/**
 * Runs `fn` with a background pacing policy applied at the actual Git launch
 * boundary per platform (POSIX host gate; Windows runner spawn boundary).
 */
export function withBackgroundGitGate<T>(
  gate: BackgroundGitGate | (() => Promise<void>),
  fn: () => Promise<T>,
): Promise<T> {
  const normalized: BackgroundGitGate =
    typeof gate === "function" ? { wait: gate, paceMs: () => 45 } : gate;
  return backgroundGitGate.run(normalized, fn);
}

/** Tags nested Git launches with an independent caller label for diagnostics. */
export function withGitCaller<T>(caller: string, fn: () => Promise<T>): Promise<T> {
  return gitCaller.run(caller, fn);
}

/** Test-only hook observing `runGitProcess` launches after any pacing gate and abort check. */
export function setGitProcessLaunchObserver(
  observer:
    | ((
        args: readonly string[],
        signal: AbortSignal | undefined,
        timestampMs: number,
        inWorker?: boolean,
        inBackgroundGate?: boolean,
        caller?: string,
      ) => void)
    | undefined,
  onQueued?: (args: readonly string[]) => void,
): void {
  launchObserver = observer;
  queuedObserver = onQueued;
}

function abortError(signal: AbortSignal): Error {
  const err = new Error(
    typeof signal.reason === "string"
      ? signal.reason
      : signal.reason instanceof Error
        ? signal.reason.message
        : "The operation was aborted",
  );
  err.name = "AbortError";
  return Object.assign(err, {
    code: "ABORT_ERR",
    ...(signal.reason ? { cause: signal.reason } : {}),
  });
}

type PendingRunnerCall = {
  args: readonly string[];
  cmd: string;
  caller?: string;
  cancelEventHandle?: WindowsHandle;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (stdout: string) => void;
  reject: (error: Error) => void;
};

type GitRunnerHandle = {
  runner: GitRunnerProcess;
  pending: Map<number, PendingRunnerCall>;
  jobHandle?: WindowsHandle;
  admitted: Promise<void>;
  retired: boolean;
  pid?: number;
};

let currentGitRunner: GitRunnerHandle | undefined;
let nextRunnerCallId = 1;

function retireRunner(handle: GitRunnerHandle, reason: string): void {
  if (handle.retired) return;
  handle.retired = true;
  if (currentGitRunner === handle) currentGitRunner = undefined;
  try {
    handle.runner.kill();
  } catch {
    // Already exited.
  }
  terminateAndCloseWindowsJob(handle.jobHandle);
  handle.jobHandle = undefined;
  for (const [id, entry] of handle.pending) {
    handle.pending.delete(id);
    closeWindowsHandle(entry.cancelEventHandle);
    entry.cancelEventHandle = undefined;
    if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.reject(new GitWorkerFailureError(reason));
  }
}

function ensureGitRunner(): GitRunnerHandle {
  if (currentGitRunner && !currentGitRunner.retired) return currentGitRunner;
  const jobHandle = hostPlatform() === "win32" ? createWindowsWorkerJob() : undefined;
  const spawner = registeredRunnerSpawner ?? createNodeFallbackSpawner();
  let runner: GitRunnerProcess;
  try {
    const rawRunner = spawner.spawn();
    runner = {
      ...rawRunner,
      postMessage: (message) => {
        if ("id" in message) dispatchObserverForTest?.(message.args);
        rawRunner.postMessage(message);
      },
    };
  } catch (caught) {
    terminateAndCloseWindowsJob(jobHandle);
    throw new GitWorkerFailureError(caught instanceof Error ? caught.message : String(caught));
  }

  const pending = new Map<number, PendingRunnerCall>();
  const handle: GitRunnerHandle = {
    runner,
    pending,
    jobHandle,
    admitted: Promise.resolve(),
    retired: false,
  };

  handle.admitted = (async () => {
    const pid = await runner.spawned;
    handle.pid = pid;
    if (handle.retired) {
      throw new GitWorkerFailureError("Git runner retired before admission");
    }
    if (hostPlatform() === "win32") {
      try {
        admitProcessToWindowsJob(jobHandle, pid, failContainmentForTest);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        retireRunner(handle, message);
        throw caught instanceof GitWorkerFailureError ? caught : new GitWorkerFailureError(message);
      }
    }
  })();

  runner.onMessage((reply: GitRunnerReply) => {
    if ("queued" in reply) {
      const entry = pending.get(reply.queued);
      if (entry) queuedObserver?.(entry.args);
      return;
    }
    if ("launched" in reply) {
      const entry = pending.get(reply.launched);
      if (entry) {
        launchObserver?.(entry.args, entry.signal, reply.at, true, true, entry.caller);
      }
      return;
    }
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    closeWindowsHandle(entry.cancelEventHandle);
    entry.cancelEventHandle = undefined;
    if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
    if ("workerFailure" in reply) {
      entry.reject(new GitWorkerFailureError(reply.workerFailure));
      return;
    }
    if ("stdout" in reply) {
      entry.resolve(reply.stdout);
      return;
    }
    if (reply.error.aborted && entry.signal) {
      entry.reject(
        Object.assign(abortError(entry.signal), {
          cmd: entry.cmd,
          stdout: reply.error.stdout,
          stderr: reply.error.stderr,
          killed: reply.error.killed,
          signal: reply.error.signal,
        }),
      );
      return;
    }
    entry.reject(buildSubprocessError(entry.cmd, reply.error));
  });

  runner.onError?.((caught) => retireRunner(handle, caught.message));
  runner.onDisconnect?.(() => retireRunner(handle, "Git runner IPC disconnected"));
  runner.onExit((code) => retireRunner(handle, `Git runner exited unexpectedly with code ${code}`));

  currentGitRunner = handle;
  return handle;
}

/** Test-only helper to terminate the current Windows Git runner so replacement is exercised. */
export async function terminateGitWorkerForTest(): Promise<void> {
  const handle = currentGitRunner;
  if (!handle) return;
  retireRunner(handle, "Git runner terminated for test");
}

/** Test-only helper returning the current Windows Git runner PID without altering runner state. */
export function currentGitRunnerPidForTest(): number | undefined {
  return currentGitRunner?.pid;
}

/** Test-only helper to kill only the runner OS process unexpectedly so natural exit cleanup is exercised. */
export async function killGitRunnerProcessForTest(): Promise<void> {
  const handle = currentGitRunner;
  if (!handle) return;
  await handle.admitted.catch(() => {});
  handle.runner.kill();
}

async function runGitInWindowsWorker(
  file: string,
  args: readonly string[],
  cmd: string,
  options: {
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    paceMs: number;
  },
): Promise<string> {
  const { env, maxBuffer, timeoutMs, signal, paceMs } = options;
  if (signal?.aborted) {
    throw Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" });
  }
  let handle: GitRunnerHandle;
  try {
    handle = ensureGitRunner();
    await handle.admitted;
  } catch (caught) {
    throw caught instanceof GitWorkerFailureError
      ? caught
      : new GitWorkerFailureError(caught instanceof Error ? caught.message : String(caught));
  }
  if (signal?.aborted) {
    throw Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" });
  }
  if (handle.retired) {
    throw new GitWorkerFailureError("Git runner retired before dispatch");
  }

  let cancelEventName: string | undefined;
  let cancelEventHandle: WindowsHandle | undefined;
  if (signal) {
    if (failCancelEventOpenForTest) {
      cancelEventName = `Local\\infinitary-nonexistent-cancel-${process.pid}-${nextRunnerCallId}`;
    } else {
      const api = windowsJobApi();
      if (!api) {
        throw new GitWorkerFailureError(
          "Windows cancellation event API unavailable for Git runner",
        );
      }
      const idForEvent = nextRunnerCallId;
      cancelEventName = `Local\\infinitary-git-cancel-${process.pid}-${idForEvent}-${randomUUID()}`;
      const created = api.createEvent(null, 1, 0, cancelEventName);
      if (!created) {
        throw new GitWorkerFailureError(
          "Failed to create Windows cancellation event for Git runner",
        );
      }
      cancelEventHandle = created;
    }
  }

  return new Promise((resolve, reject) => {
    const id = nextRunnerCallId++;
    const onAbort = () => {
      if (cancelEventHandle) {
        const api = windowsJobApi();
        if (!api?.setEvent(cancelEventHandle)) {
          retireRunner(handle, "Failed to signal Windows Git cancellation event");
          return;
        }
      }
      const sendCancel = () => {
        try {
          if (!handle.retired) handle.runner.postMessage({ cancel: id });
        } catch (caught) {
          retireRunner(handle, caught instanceof Error ? caught.message : String(caught));
        }
      };
      if (cancelIpcDelayMsForTest > 0) {
        setTimeout(sendCancel, cancelIpcDelayMsForTest);
      } else {
        sendCancel();
      }
    };
    handle.pending.set(id, {
      args,
      cmd,
      caller: gitCaller.getStore(),
      cancelEventHandle,
      signal,
      onAbort,
      resolve,
      reject,
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      handle.runner.postMessage({
        id,
        file,
        args: [...args],
        env,
        maxBuffer,
        timeoutMs,
        ...(cancelEventName ? { cancelEventName } : {}),
        ...(failCancelEventWaitForTest ? { testFailCancelEventWait: true } : {}),
        observeLaunch: launchObserver !== undefined,
        observeQueue: queuedObserver !== undefined,
        paceMs,
      });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      retireRunner(handle, message);
    }
  });
}

/**
 * Runs a Git (or test-intercepted) subprocess with `execFile`-compatible
 * `maxBuffer`, `timeoutMs`, `signal` cancellation, and process-group cleanup.
 * When called inside `withBackgroundGitGate`, POSIX checks wait at the gate
 * before spawning directly, while Windows checks run in the contained background runner.
 */
export async function runGitProcess(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  const { env, maxBuffer, timeoutMs, signal } = options;
  const cmd = `${file} ${args.join(" ")}`;
  const gate = backgroundGitGate.getStore();
  if (gate && hostPlatform() === "win32") {
    return runGitInWindowsWorker(file, args, cmd, {
      env,
      maxBuffer,
      timeoutMs,
      signal,
      paceMs: gate.paceMs(),
    });
  }
  if (gate) {
    await gate.wait();
  }
  if (signal?.aborted) {
    throw Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let stop: (() => void) | undefined;
    const onAbort = () => {
      stop?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const ownGroup = hostPlatform() !== "win32" && Boolean(timeoutMs || signal);
    stop = runDirectSubprocess(
      {
        spawn,
        killGroup: (pid) => {
          process.kill(-pid, "SIGTERM");
        },
        onLaunch: () => {
          launchObserver?.(args, signal, Date.now(), false, Boolean(gate), gitCaller.getStore());
        },
      },
      { file, args, env, maxBuffer, timeoutMs, ownGroup },
      (result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if ("stdout" in result) {
          resolve(result.stdout);
          return;
        }
        if (result.error.aborted && signal) {
          reject(
            Object.assign(abortError(signal), {
              cmd,
              stdout: result.error.stdout,
              stderr: result.error.stderr,
              killed: result.error.killed,
              signal: result.error.signal,
            }),
          );
          return;
        }
        reject(buildSubprocessError(cmd, result.error as SubprocessErrorPayload));
      },
    );
  });
}
