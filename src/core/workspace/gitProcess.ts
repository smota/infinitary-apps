import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { isMainThread, Worker } from "node:worker_threads";
import { hostPlatform } from "../platform";

const require = createRequire(import.meta.url);

type WindowsHandle = unknown;

type WindowsJobApi = {
  createJobObject: (attributes: unknown, name: string) => WindowsHandle | null;
  terminateJobObject: (job: WindowsHandle, exitCode: number) => number;
  closeHandle: (handle: WindowsHandle) => number;
};

let cachedWinJobApi: WindowsJobApi | null | undefined;
let cachedKoffiPath: string | undefined;
let nextWorkerJobSeq = 1;

function resolveKoffiPath(): string | undefined {
  if (cachedKoffiPath !== undefined) return cachedKoffiPath;
  try {
    cachedKoffiPath = require.resolve("koffi");
  } catch {
    cachedKoffiPath = undefined;
  }
  return cachedKoffiPath;
}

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
      terminateJobObject: kernel32.func(
        "int32_t __stdcall TerminateJobObject(void *job, uint32_t exitCode)",
      ) as WindowsJobApi["terminateJobObject"],
      closeHandle: kernel32.func(
        "int32_t __stdcall CloseHandle(void *handle)",
      ) as WindowsJobApi["closeHandle"],
    };
  } catch {
    cachedWinJobApi = null;
  }
  return cachedWinJobApi;
}

function createWindowsWorkerJob(): { jobName: string; jobHandle: WindowsHandle } {
  const api = windowsJobApi();
  if (!api) {
    throw new GitWorkerFailureError("Windows job containment API unavailable for Git worker");
  }
  const jobName = `Local\\infinitary-git-worker-${process.pid}-${nextWorkerJobSeq++}`;
  const jobHandle = api.createJobObject(null, jobName);
  if (!jobHandle) {
    throw new GitWorkerFailureError("Failed to create Windows job object for Git worker");
  }
  return { jobName, jobHandle };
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

type BackgroundGitGate = {
  wait: () => Promise<void>;
  paceMs: () => number;
};

const backgroundGitGate = new AsyncLocalStorage<BackgroundGitGate>();
let launchObserver:
  | ((
      args: readonly string[],
      signal: AbortSignal | undefined,
      timestampMs: number,
      inWorker?: boolean,
    ) => void)
  | undefined;
let queuedObserver: ((args: readonly string[]) => void) | undefined;
let failContainmentForTest = false;

/** Test-only hook to simulate Windows worker job-containment refusal. */
export function setGitWorkerFailContainmentForTest(fail: boolean): void {
  failContainmentForTest = fail;
}

/**
 * Runs `fn` with a background pacing policy applied at the actual Git launch
 * boundary per platform (POSIX host gate; Windows worker spawn boundary).
 */
export function withBackgroundGitGate<T>(
  gate: BackgroundGitGate | (() => Promise<void>),
  fn: () => Promise<T>,
): Promise<T> {
  const normalized: BackgroundGitGate =
    typeof gate === "function" ? { wait: gate, paceMs: () => 45 } : gate;
  return backgroundGitGate.run(normalized, fn);
}

/** Test-only hook observing `runGitProcess` launches after any pacing gate and abort check. */
export function setGitProcessLaunchObserver(
  observer:
    | ((
        args: readonly string[],
        signal: AbortSignal | undefined,
        timestampMs: number,
        inWorker?: boolean,
      ) => void)
    | undefined,
  onQueued?: (args: readonly string[]) => void,
): void {
  launchObserver = observer;
  queuedObserver = onQueued;
}

/**
 * One git process the host runs (`git.ts`), and its output: the whole of
 * stdout, at most `maxBuffer` bytes a stream. A failure carries `stdout`,
 * `stderr`, `cmd`, the exit `code`, the `signal` that ended it and
 * `killed` once the time limit stopped it, as `execFile`'s did; an abort
 * rejects with an `AbortError`.
 *
 * A run that can be stopped - a time limit or an abort signal - leads a
 * process group of its own, and a stop ends the whole group. Git starts
 * its remote helpers as its own children: `git remote-http` and the
 * `git-remote-http` under it for an http origin, `ssh` for an ssh one.
 * Stopping git alone left them running with no parent, holding the host's
 * connection until the host dropped it, two more for every stopped attempt
 * (INF-3158). A program that put itself in a session of its own, as git's
 * detached maintenance does, is not stopped. Windows has no process group
 * to signal: there a stop ends git alone, as before.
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
  const gate = backgroundGitGate.getStore();
  const { maxBuffer, timeoutMs, signal } = options;
  const cmd = [file, ...args].join(" ");
  if (gate !== undefined && hostPlatform() === "win32" && isMainThread) {
    return runGitInWindowsWorker(file, args, cmd, {
      env: options.env,
      maxBuffer,
      timeoutMs,
      signal,
      paceMs: gate.paceMs(),
    });
  }
  if (gate) {
    await gate.wait();
  }
  const ownGroup = (Boolean(timeoutMs) || signal !== undefined) && hostPlatform() !== "win32";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    let stopChild: (() => void) | undefined;
    const onAbort = () => stopChild?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    stopChild = runDirectSubprocess(
      {
        spawn,
        killGroup: (pid) => {
          process.kill(-pid, "SIGTERM");
        },
        onLaunch: () => launchObserver?.(args, signal, Date.now(), false),
      },
      { file, args, env: options.env, maxBuffer, timeoutMs, ownGroup },
      (reply) => {
        signal?.removeEventListener("abort", onAbort);
        if ("workerFailure" in reply) {
          entry.reject(new GitWorkerFailureError(reply.workerFailure));
          return;
        }
        if ("stdout" in reply) {
          resolve(reply.stdout);
          return;
        }
        if (reply.error.aborted && signal) {
          reject(
            Object.assign(abortError(signal), {
              cmd,
              stdout: reply.error.stdout,
              stderr: reply.error.stderr,
              killed: reply.error.killed,
              signal: reply.error.signal,
            }),
          );
          return;
        }
        reject(buildSubprocessError(cmd, reply.error));
      },
    );
  });
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

type SubprocessErrorPayload = {
  aborted?: boolean;
  hasFailure?: boolean;
  message: string;
  name?: string;
  code?: string | number | null;
  errno?: number;
  syscall?: string;
  path?: string;
  killed: boolean;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type SubprocessResult = { stdout: string } | { error: SubprocessErrorPayload };

type SubprocessRunner = (
  deps: {
    spawn: typeof spawn;
    killGroup: (pid: number) => void;
    onLaunch: (pid?: number) => void;
  },
  req: {
    file: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeoutMs?: number;
    ownGroup: boolean;
  },
  done: (result: SubprocessResult) => void,
) => () => void;

const SUBPROCESS_RUNNER_SOURCE = `(function(deps, req, done) {
  var child;
  try {
    child = deps.spawn(req.file, req.args, { env: req.env, detached: req.ownGroup });
    deps.onLaunch(child.pid);
  } catch (caught) {
    done({
      error: {
        hasFailure: true,
        name: caught && caught.name,
        code: caught && caught.code,
        errno: caught && caught.errno,
        syscall: caught && caught.syscall,
        path: caught && caught.path,
        message: (caught && caught.message) || String(caught),
        killed: false,
        signal: null,
        stdout: "",
        stderr: ""
      }
    });
    return function() {};
  }
  var output = { stdout: [], stderr: [] };
  var bytes = { stdout: 0, stderr: 0 };
  var failure;
  var killed = false;
  var settled = false;
  var aborted = false;
  var stop = function(isAbort) {
    if (killed || child.exitCode !== null || child.signalCode !== null) return;
    killed = true;
    if (isAbort) aborted = true;
    child.stdout.destroy();
    child.stderr.destroy();
    try {
      if (req.ownGroup && child.pid !== undefined) deps.killGroup(child.pid);
      else child.kill("SIGTERM");
    } catch (_) {
      child.kill("SIGTERM");
    }
  };
  var timer = req.timeoutMs ? setTimeout(function() { stop(false); }, req.timeoutMs) : undefined;
  var settle = function(code, ended) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    var stdout = Buffer.concat(output.stdout).toString("utf8");
    var stderr = Buffer.concat(output.stderr).toString("utf8");
    if (!aborted && !failure && code === 0 && ended === null) {
      done({ stdout: stdout });
      return;
    }
    var err = aborted
      ? {
          aborted: true,
          name: "AbortError",
          code: "ABORT_ERR",
          message: "The operation was aborted",
          killed: killed,
          signal: ended,
          stdout: stdout,
          stderr: stderr
        }
      : {
          hasFailure: Boolean(failure),
          name: failure && failure.name,
          code: (failure && failure.code) !== undefined ? failure.code : code,
          errno: failure && failure.errno,
          syscall: failure && failure.syscall,
          path: failure && failure.path,
          message:
            (failure && failure.message) ||
            ("Command failed: " + [req.file].concat(req.args).join(" ") + "\\n" + stderr),
          killed: killed,
          signal: ended,
          stdout: stdout,
          stderr: stderr
        };
    done({ error: err });
  };
  ["stdout", "stderr"].forEach(function(stream) {
    child[stream].on("data", function(chunk) {
      var room = req.maxBuffer - bytes[stream];
      bytes[stream] += chunk.length;
      output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
      if (bytes[stream] > req.maxBuffer && !failure) {
        failure = {
          name: "RangeError",
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          message: stream + " maxBuffer length exceeded"
        };
        stop(false);
      }
    });
  });
  child.on("error", function(caught) {
    failure = failure || {
      name: caught.name,
      code: caught.code,
      errno: caught.errno,
      syscall: caught.syscall,
      path: caught.path,
      message: caught.message
    };
    child.stdout.destroy();
    child.stderr.destroy();
    settle(null, null);
  });
  child.once("close", settle);
  return function() { stop(true); };
})`;

const runDirectSubprocess = new Function(
  `return ${SUBPROCESS_RUNNER_SOURCE}`,
)() as SubprocessRunner;

function buildSubprocessError(cmd: string, payload: SubprocessErrorPayload): Error {
  const base =
    payload.name === "RangeError" ? new RangeError(payload.message) : new Error(payload.message);
  if (payload.name && payload.name !== "RangeError") base.name = payload.name;
  return Object.assign(base, {
    ...(payload.code !== undefined ? { code: payload.code } : {}),
    ...(payload.errno !== undefined ? { errno: payload.errno } : {}),
    ...(payload.syscall !== undefined ? { syscall: payload.syscall } : {}),
    ...(payload.path !== undefined ? { path: payload.path } : {}),
    ...(payload.hasFailure ? {} : { killed: payload.killed, signal: payload.signal }),
    cmd,
    stdout: payload.stdout,
    stderr: payload.stderr,
  });
}

type WorkerReply =
  | { queued: number }
  | { launched: number; at: number }
  | { id: number; workerFailure: string }
  | { id: number; stdout: string }
  | { id: number; error: SubprocessErrorPayload };

const GIT_WORKER_RUNNER_SOURCE = `
const { spawn } = require("node:child_process");
const runSubprocess = ${SUBPROCESS_RUNNER_SOURCE};
const active = new Map();
process.on("message", (msg) => {
  if (!msg) return;
  if (msg.cancel !== undefined) {
    const cancel = active.get(msg.cancel);
    if (cancel) cancel();
    return;
  }
  const { id, file, args, env, maxBuffer, timeoutMs } = msg;
  let settled = false;
  const stop = runSubprocess(
    {
      spawn,
      killGroup: () => {},
      onLaunch: () => {
        if (process.send) process.send({ launched: id, at: Date.now() });
      },
    },
    { file, args, env, maxBuffer, timeoutMs, ownGroup: false },
    (result) => {
      settled = true;
      active.delete(id);
      if (process.send) process.send({ id, result });
    },
  );
  if (!settled) active.set(id, stop);
});
`;

const GIT_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const runnerSource = ${JSON.stringify(GIT_WORKER_RUNNER_SOURCE)};
let containProcess = () => {};
if (workerData && workerData.jobName && workerData.koffiPath) {
  const koffi = require(workerData.koffiPath);
  const kernel32 = koffi.load("kernel32.dll");
  const openJob = kernel32.func("void * __stdcall OpenJobObjectW(uint32_t access, int32_t inherit, const char16_t *name)");
  const openProc = kernel32.func("void * __stdcall OpenProcess(uint32_t access, int32_t inherit, uint32_t pid)");
  const assignJob = kernel32.func("int32_t __stdcall AssignProcessToJobObject(void *job, void *process)");
  const getExitCode = kernel32.func("int32_t __stdcall GetExitCodeProcess(void *process, _Out_ uint32_t *code)");
  const closeHandle = kernel32.func("int32_t __stdcall CloseHandle(void *handle)");
  containProcess = (pid, forceFail) => {
    if (forceFail) {
      if (pid !== undefined) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
      throw new Error("Simulated worker job containment refusal");
    }
    if (pid === undefined) {
      throw new Error("Missing runner PID for job containment");
    }
    const job = openJob(0x0001 | 0x0008, 0, workerData.jobName);
    if (!job) {
      try { process.kill(pid, "SIGKILL"); } catch {}
      throw new Error("Failed to open worker job object");
    }
    const proc = openProc(0x1101, 0, pid);
    if (!proc) {
      closeHandle(job);
      try { process.kill(pid, "SIGKILL"); } catch {}
      throw new Error("Failed to open spawned Git runner for job containment");
    }
    try {
      if (!assignJob(job, proc)) {
        const code = [0];
        const ok = getExitCode(proc, code);
        const stillActive = !ok || code[0] === 259;
        if (stillActive) {
          try { process.kill(pid, "SIGKILL"); } catch {}
        }
        throw new Error("Failed to assign Git runner to worker job");
      }
    } finally {
      closeHandle(proc);
      closeHandle(job);
    }
  };
}

let runner;
let runnerFailed;
const inFlight = new Map();
const active = new Map();
let lastSpawnAt = 0;
let paceQueue = Promise.resolve();

function ensureContainedRunner(forceFail) {
  if (forceFail) {
    if (runner) {
      try { runner.kill("SIGKILL"); } catch {}
      runner = undefined;
    }
    containProcess(undefined, true);
  }
  if (runnerFailed) throw new Error(runnerFailed);
  if (runner) return runner;
  const child = spawn(process.execPath, ["-e", runnerSource], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: process.env,
    windowsHide: true,
  });
  try {
    containProcess(child.pid, false);
  } catch (caught) {
    try { child.kill("SIGKILL"); } catch {}
    throw caught;
  }
  child.on("message", (msg) => {
    if (!msg) return;
    if ("launched" in msg) {
      const entry = inFlight.get(msg.launched);
      if (entry) entry.onLaunched(msg.at);
      return;
    }
    const entry = inFlight.get(msg.id);
    if (!entry) return;
    inFlight.delete(msg.id);
    entry.onDone(msg.result);
  });
  const failRunner = (reason) => {
    runnerFailed = reason;
    if (runner === child) runner = undefined;
    for (const [id, entry] of inFlight) {
      inFlight.delete(id);
      entry.onFailure(reason);
    }
  };
  child.once("error", (caught) => failRunner((caught && caught.message) || String(caught)));
  child.once("exit", (code) => failRunner("Git runner exited with code " + code));
  runner = child;
  return child;
}

parentPort.on("message", (msg) => {
  if (msg && msg.cancel !== undefined) {
    const cancel = active.get(msg.cancel);
    if (cancel) cancel();
    return;
  }
  const { id, file, args, env, maxBuffer, timeoutMs, cancelFlag, observeLaunch, observeQueue, paceMs, failContainment } = msg;
  const isCancelled = () => cancelFlag && Atomics.load(cancelFlag, 0) !== 0;
  paceQueue = paceQueue.then(
    () =>
      new Promise((resolveSlot) => {
        const startRun = () => {
          if (isCancelled()) {
            parentPort.postMessage({
              id,
              error: {
                aborted: true,
                name: "AbortError",
                code: "ABORT_ERR",
                message: "The operation was aborted",
                killed: false,
                signal: null,
                stdout: "",
                stderr: "",
              },
            });
            resolveSlot();
            return;
          }
          let slotReleased = false;
          const releaseSlot = () => {
            if (slotReleased) return;
            slotReleased = true;
            resolveSlot();
          };
          let containedRunner;
          try {
            containedRunner = ensureContainedRunner(Boolean(failContainment));
          } catch (caught) {
            releaseSlot();
            parentPort.postMessage({
              id,
              workerFailure: (caught && caught.message) || String(caught),
            });
            return;
          }
          inFlight.set(id, {
            onLaunched: (at) => {
              lastSpawnAt = at;
              if (observeLaunch) {
                parentPort.postMessage({ launched: id, at: lastSpawnAt });
              }
              releaseSlot();
            },
            onDone: (result) => {
              active.delete(id);
              releaseSlot();
              parentPort.postMessage(
                "stdout" in result ? { id, stdout: result.stdout } : { id, error: result.error },
              );
            },
            onFailure: (reason) => {
              active.delete(id);
              releaseSlot();
              parentPort.postMessage({ id, workerFailure: reason });
            },
          });
          active.set(id, () => {
            try {
              containedRunner.send({ cancel: id });
            } catch {
              // Runner exiting; onFailure will settle.
            }
          });
          try {
            containedRunner.send({ id, file, args, env, maxBuffer, timeoutMs });
          } catch (caught) {
            inFlight.delete(id);
            active.delete(id);
            releaseSlot();
            parentPort.postMessage({
              id,
              workerFailure: (caught && caught.message) || String(caught),
            });
          }
        };
        const delayMs = typeof paceMs === "number" ? paceMs : 45;
        const waitMs = Math.max(0, delayMs - (Date.now() - lastSpawnAt));
        if (waitMs === 0) {
          startRun();
        } else {
          if (observeQueue) parentPort.postMessage({ queued: id });
          const timer = setTimeout(() => {
            active.delete(id);
            startRun();
          }, waitMs);
          active.set(id, () => {
            clearTimeout(timer);
            active.delete(id);
            startRun();
          });
        }
      }),
  );
});
`;

type PendingWorkerCall = {
  args: readonly string[];
  cmd: string;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (stdout: string) => void;
  reject: (error: Error) => void;
};

type GitWorkerHandle = {
  worker: Worker;
  pending: Map<number, PendingWorkerCall>;
  jobHandle?: WindowsHandle;
};

let currentGitWorker: GitWorkerHandle | undefined;
let nextWorkerId = 1;

function ensureGitWorker(): GitWorkerHandle {
  if (currentGitWorker) return currentGitWorker;
  const job = hostPlatform() === "win32" ? createWindowsWorkerJob() : undefined;
  let worker: Worker;
  try {
    worker = new Worker(GIT_WORKER_SOURCE, {
      eval: true,
      workerData: job ? { jobName: job.jobName, koffiPath: resolveKoffiPath() } : undefined,
    });
  } catch (caught) {
    closeWindowsHandle(job?.jobHandle);
    throw caught;
  }
  const pending = new Map<number, PendingWorkerCall>();
  const handle: GitWorkerHandle = { worker, pending, jobHandle: job?.jobHandle };
  worker.unref();
  worker.on("message", (reply: WorkerReply) => {
    if ("queued" in reply) {
      const entry = pending.get(reply.queued);
      if (entry) queuedObserver?.(entry.args);
      return;
    }
    if ("launched" in reply) {
      const entry = pending.get(reply.launched);
      if (entry) {
        launchObserver?.(entry.args, entry.signal, reply.at, true);
      }
      return;
    }
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    if (pending.size === 0) worker.unref();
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
  const failAll = (caught: Error) => {
    if (currentGitWorker === handle) currentGitWorker = undefined;
    terminateAndCloseWindowsJob(handle.jobHandle);
    handle.jobHandle = undefined;
    for (const [id, entry] of pending) {
      pending.delete(id);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(caught);
    }
  };
  worker.once("error", (caught) => failAll(new GitWorkerFailureError(caught.message)));
  worker.once("exit", (code) => {
    if (pending.size > 0) {
      failAll(new GitWorkerFailureError(`Git worker exited unexpectedly with code ${code}`));
    } else {
      if (currentGitWorker === handle) currentGitWorker = undefined;
      terminateAndCloseWindowsJob(handle.jobHandle);
      handle.jobHandle = undefined;
    }
  });
  currentGitWorker = handle;
  return handle;
}

/** Test-only helper to terminate the current Windows Git worker so replacement is exercised. */
export async function terminateGitWorkerForTest(): Promise<void> {
  const handle = currentGitWorker;
  if (!handle) return;
  if (currentGitWorker === handle) currentGitWorker = undefined;
  await handle.worker.terminate();
}

function runGitInWindowsWorker(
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
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    let handle: GitWorkerHandle;
    try {
      handle = ensureGitWorker();
    } catch (caught) {
      reject(new GitWorkerFailureError(caught instanceof Error ? caught.message : String(caught)));
      return;
    }
    const id = nextWorkerId++;
    const cancelFlag = signal ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    const onAbort = () => {
      if (cancelFlag) Atomics.store(cancelFlag, 0, 1);
      try {
        handle.worker.postMessage({ cancel: id });
      } catch {
        // Worker is already shutting down; its exit/error handler settles pending calls.
      }
    };
    handle.pending.set(id, { args, cmd, signal, onAbort, resolve, reject });
    handle.worker.ref();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      handle.worker.postMessage({
        id,
        file,
        args: [...args],
        env,
        maxBuffer,
        timeoutMs,
        cancelFlag,
        observeLaunch: launchObserver !== undefined,
        observeQueue: queuedObserver !== undefined,
        paceMs,
        failContainment: failContainmentForTest,
      });
    } catch (caught) {
      handle.pending.delete(id);
      if (handle.pending.size === 0) handle.worker.unref();
      signal?.removeEventListener("abort", onAbort);
      reject(new GitWorkerFailureError(caught instanceof Error ? caught.message : String(caught)));
    }
  });
}
