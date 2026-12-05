import type { spawn } from "node:child_process";

export type SubprocessErrorPayload = {
  aborted?: boolean;
  hasFailure?: boolean;
  name?: string;
  code?: string | number | null;
  errno?: number;
  syscall?: string;
  path?: string;
  message: string;
  killed: boolean;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type SubprocessResult = { stdout: string } | { error: SubprocessErrorPayload };

export type SubprocessDeps = {
  spawn: typeof spawn;
  killGroup: (pid: number) => void;
  onLaunch: (pid?: number) => void;
};

export type SubprocessRequest = {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  maxBuffer: number;
  timeoutMs?: number;
  ownGroup: boolean;
};

/**
 * Shared subprocess launcher used by both the direct POSIX/foreground route
 * and the Windows utility-process runner so exit, overflow, spawn-error,
 * and abort contracts stay identical.
 */
export function runDirectSubprocess(
  deps: SubprocessDeps,
  req: SubprocessRequest,
  done: (result: SubprocessResult) => void,
): () => void {
  let child: ReturnType<typeof spawn>;
  try {
    child = deps.spawn(req.file, req.args, { env: req.env, detached: req.ownGroup });
    deps.onLaunch(child.pid);
  } catch (caught) {
    const err = caught as NodeJS.ErrnoException | undefined;
    done({
      error: {
        hasFailure: true,
        name: err?.name,
        code: err?.code,
        errno: err?.errno,
        syscall: err?.syscall,
        path: err?.path,
        message: err?.message || String(caught),
        killed: false,
        signal: null,
        stdout: "",
        stderr: "",
      },
    });
    return () => {};
  }

  const output: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
  const bytes = { stdout: 0, stderr: 0 };
  let failure:
    | {
        name?: string;
        code?: string | number | null;
        errno?: number;
        syscall?: string;
        path?: string;
        message: string;
      }
    | undefined;
  let killed = false;
  let settled = false;
  let aborted = false;

  const stop = (isAbort: boolean) => {
    if (killed || child.exitCode !== null || child.signalCode !== null) return;
    killed = true;
    if (isAbort) aborted = true;
    child.stdout?.destroy();
    child.stderr?.destroy();
    try {
      if (req.ownGroup && child.pid !== undefined) deps.killGroup(child.pid);
      else child.kill("SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  };

  const timer = req.timeoutMs ? setTimeout(() => stop(false), req.timeoutMs) : undefined;

  const settle = (code: number | null, ended: NodeJS.Signals | null) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    const stdout = Buffer.concat(output.stdout).toString("utf8");
    const stderr = Buffer.concat(output.stderr).toString("utf8");
    if (!aborted && !failure && code === 0 && ended === null) {
      done({ stdout });
      return;
    }
    const err: SubprocessErrorPayload = aborted
      ? {
          aborted: true,
          name: "AbortError",
          code: "ABORT_ERR",
          message: "The operation was aborted",
          killed,
          signal: ended,
          stdout,
          stderr,
        }
      : {
          hasFailure: Boolean(failure),
          name: failure?.name,
          code: failure?.code !== undefined ? failure.code : code,
          errno: failure?.errno,
          syscall: failure?.syscall,
          path: failure?.path,
          message:
            failure?.message || `Command failed: ${[req.file, ...req.args].join(" ")}\n${stderr}`,
          killed,
          signal: ended,
          stdout,
          stderr,
        };
    done({ error: err });
  };

  for (const streamName of ["stdout", "stderr"] as const) {
    const stream = child[streamName];
    stream?.on("data", (chunk: Buffer) => {
      const room = req.maxBuffer - bytes[streamName];
      bytes[streamName] += chunk.length;
      output[streamName].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
      if (bytes[streamName] > req.maxBuffer && !failure) {
        failure = {
          name: "RangeError",
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          message: `${streamName} maxBuffer length exceeded`,
        };
        stop(false);
      }
    });
  }

  child.on("error", (caught: NodeJS.ErrnoException) => {
    failure = failure || {
      name: caught.name,
      code: caught.code,
      errno: caught.errno,
      syscall: caught.syscall,
      path: caught.path,
      message: caught.message,
    };
    child.stdout?.destroy();
    child.stderr?.destroy();
    settle(null, null);
  });

  child.once("close", settle);
  return () => stop(true);
}

export function buildSubprocessError(cmd: string, payload: SubprocessErrorPayload): Error {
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
