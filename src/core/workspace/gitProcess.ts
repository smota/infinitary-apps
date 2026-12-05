import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { isMainThread, Worker } from "node:worker_threads";
import { hostPlatform } from "../platform";

const backgroundGitGate = new AsyncLocalStorage<() => Promise<void>>();
let launchObserver:
  | ((
      args: readonly string[],
      signal: AbortSignal | undefined,
      timestampMs: number,
      inWorker?: boolean,
    ) => void)
  | undefined;

/**
 * Runs `fn` with a pacing gate invoked before every `runGitProcess` launch
 * inside its async context, leaving direct/non-background callers unpaced.
 */
export function withBackgroundGitGate<T>(
  gate: () => Promise<void>,
  fn: () => Promise<T>,
): Promise<T> {
  return backgroundGitGate.run(gate, fn);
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
): void {
  launchObserver = observer;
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
  if (gate) {
    await gate();
  }
  const cmd = [file, ...args].join(" ");
  if (gate !== undefined && hostPlatform() === "win32" && isMainThread) {
    return runGitInWindowsWorker(file, args, cmd, {
      env: options.env,
      maxBuffer,
      timeoutMs,
      signal,
    });
  }
  const ownGroup = (Boolean(timeoutMs) || signal !== undefined) && hostPlatform() !== "win32";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    launchObserver?.(args, signal, Date.now(), false);
    const child = spawn(file, args, { env: options.env, detached: ownGroup });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    let failure: Error | undefined;
    let killed = false;
    let settled = false;
    const stop = (why?: Error): void => {
      if (killed || child.exitCode !== null || child.signalCode !== null) return;
      killed = true;
      failure ??= why;
      // Its helpers hold these pipes too: the run ends when git does.
      child.stdout.destroy();
      child.stderr.destroy();
      try {
        if (ownGroup && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    };
    const timer = timeoutMs ? setTimeout(() => stop(), timeoutMs) : undefined;
    const onAbort = () => stop(signal ? abortError(signal) : undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (code: number | null, ended: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(output.stdout).toString("utf8");
      const stderr = Buffer.concat(output.stderr).toString("utf8");
      if (!failure && code === 0 && ended === null) {
        resolve(stdout);
        return;
      }
      const error =
        failure ??
        Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
          code,
          killed,
          signal: ended,
        });
      reject(Object.assign(error, { cmd, stdout, stderr }));
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        const room = maxBuffer - bytes[stream];
        bytes[stream] += chunk.length;
        output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
        if (bytes[stream] > maxBuffer) {
          const overflow = new RangeError(`${stream} maxBuffer length exceeded`);
          failure ??= Object.assign(overflow, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
          stop();
        }
      });
    }
    child.on("error", (caught) => {
      failure ??= caught;
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null, null);
    });
    child.once("close", settle);
  });
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

function buildSubprocessError(
  cmd: string,
  stdout: string,
  stderr: string,
  failure: { name?: string; code?: string | number | null; message: string } | undefined,
  code: number | null,
  killed: boolean,
  ended: NodeJS.Signals | null,
): Error {
  const base = failure
    ? failure.name === "RangeError"
      ? Object.assign(new RangeError(failure.message), { code: failure.code })
      : Object.assign(new Error(failure.message), {
          ...(failure.name ? { name: failure.name } : {}),
          ...(failure.code !== undefined ? { code: failure.code } : {}),
        })
    : Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { code });
  return Object.assign(base, {
    cmd,
    stdout,
    stderr,
    ...(failure ? {} : { killed, signal: ended }),
    ...(failure && killed ? { killed } : {}),
    ...(failure && ended ? { signal: ended } : {}),
  });
}

type WorkerReply =
  | { launched: number; at: number }
  | { id: number; stdout: string }
  | {
      id: number;
      error: {
        message: string;
        name?: string;
        code?: string | number | null;
        killed?: boolean;
        signal?: NodeJS.Signals | null;
        stdout: string;
        stderr: string;
      };
    };

const GIT_WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const active = new Map();
parentPort.on("message", (msg) => {
  if (msg && msg.cancel !== undefined) {
    const cancel = active.get(msg.cancel);
    if (cancel) cancel();
    return;
  }
  const { id, file, args, env, maxBuffer, timeoutMs, cancelFlag, observeLaunch } = msg;
  const isCancelled = () => cancelFlag && Atomics.load(cancelFlag, 0) !== 0;
  if (isCancelled()) {
    parentPort.postMessage({
      id,
      error: { name: "AbortError", code: "ABORT_ERR", message: "The operation was aborted", killed: false, signal: null, stdout: "", stderr: "" },
    });
    return;
  }
  let child;
  try {
    if (observeLaunch) parentPort.postMessage({ launched: id, at: Date.now() });
    child = spawn(file, args, { env, detached: false });
  } catch (caught) {
    parentPort.postMessage({
      id,
      error: {
        name: caught && caught.name,
        code: caught && caught.code,
        message: (caught && caught.message) || String(caught),
        killed: false,
        signal: null,
        stdout: "",
        stderr: "",
      },
    });
    return;
  }
  const output = { stdout: [], stderr: [] };
  const bytes = { stdout: 0, stderr: 0 };
  let failure;
  let killed = false;
  let settled = false;
  let aborted = false;
  const stop = (isAbort) => {
    if (killed || child.exitCode !== null || child.signalCode !== null) return;
    killed = true;
    if (isAbort) aborted = true;
    child.stdout.destroy();
    child.stderr.destroy();
    try { child.kill("SIGTERM"); } catch {}
  };
  active.set(id, () => stop(true));
  const timer = timeoutMs ? setTimeout(() => stop(false), timeoutMs) : undefined;
  const settle = (code, ended) => {
    if (settled) return;
    settled = true;
    active.delete(id);
    if (timer) clearTimeout(timer);
    const stdout = Buffer.concat(output.stdout).toString("utf8");
    const stderr = Buffer.concat(output.stderr).toString("utf8");
    if (!aborted && !failure && code === 0 && ended === null) {
      parentPort.postMessage({ id, stdout });
      return;
    }
    const err = aborted
      ? { name: "AbortError", code: "ABORT_ERR", message: "The operation was aborted", killed, signal: ended, stdout, stderr }
      : {
          name: failure && failure.name,
          code: (failure && failure.code) !== undefined ? failure.code : code,
          message: (failure && failure.message) || ("Command failed: " + [file, ...args].join(" ") + "\\n" + stderr),
          killed,
          signal: ended,
          stdout,
          stderr,
        };
    parentPort.postMessage({ id, error: err });
  };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].on("data", (chunk) => {
      const room = maxBuffer - bytes[stream];
      bytes[stream] += chunk.length;
      output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
      if (bytes[stream] > maxBuffer && !failure) {
        failure = { name: "RangeError", code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: stream + " maxBuffer length exceeded" };
        stop(false);
      }
    });
  }
  child.on("error", (caught) => {
    failure = failure || { name: caught.name, code: caught.code, message: caught.message };
    child.stdout.destroy();
    child.stderr.destroy();
    settle(null, null);
  });
  child.once("close", settle);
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
};

let currentGitWorker: GitWorkerHandle | undefined;
let nextWorkerId = 1;

function ensureGitWorker(): GitWorkerHandle {
  if (currentGitWorker) return currentGitWorker;
  const worker = new Worker(GIT_WORKER_SOURCE, { eval: true });
  const pending = new Map<number, PendingWorkerCall>();
  const handle: GitWorkerHandle = { worker, pending };
  worker.unref();
  worker.on("message", (reply: WorkerReply) => {
    if ("launched" in reply) {
      const entry = pending.get(reply.launched);
      if (entry) launchObserver?.(entry.args, entry.signal, reply.at, true);
      return;
    }
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    if (pending.size === 0) worker.unref();
    if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
    if ("stdout" in reply) {
      entry.resolve(reply.stdout);
      return;
    }
    if (reply.error.name === "AbortError" && entry.signal) {
      entry.reject(
        Object.assign(abortError(entry.signal), {
          cmd: entry.cmd,
          stdout: reply.error.stdout,
          stderr: reply.error.stderr,
        }),
      );
      return;
    }
    entry.reject(
      buildSubprocessError(
        entry.cmd,
        reply.error.stdout,
        reply.error.stderr,
        { name: reply.error.name, code: reply.error.code, message: reply.error.message },
        typeof reply.error.code === "number" ? reply.error.code : null,
        Boolean(reply.error.killed),
        reply.error.signal ?? null,
      ),
    );
  });
  const failAll = (caught: Error) => {
    if (currentGitWorker === handle) currentGitWorker = undefined;
    for (const [id, entry] of pending) {
      pending.delete(id);
      if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(caught);
    }
  };
  worker.once("error", failAll);
  worker.once("exit", (code) => {
    if (pending.size > 0) {
      failAll(new Error(`Git worker exited unexpectedly with code ${code}`));
    } else if (currentGitWorker === handle) {
      currentGitWorker = undefined;
    }
  });
  currentGitWorker = handle;
  return handle;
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
  },
): Promise<string> {
  const { env, maxBuffer, timeoutMs, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    const handle = ensureGitWorker();
    const id = nextWorkerId++;
    const cancelFlag = signal ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    const onAbort = () => {
      if (cancelFlag) Atomics.store(cancelFlag, 0, 1);
      handle.worker.postMessage({ cancel: id });
    };
    handle.pending.set(id, { args, cmd, signal, onAbort, resolve, reject });
    handle.worker.ref();
    signal?.addEventListener("abort", onAbort, { once: true });
    handle.worker.postMessage({
      id,
      file,
      args: [...args],
      env,
      maxBuffer,
      timeoutMs,
      cancelFlag,
      observeLaunch: launchObserver !== undefined,
    });
  });
}
