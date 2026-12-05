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

export type SubprocessRunner = (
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

export const SUBPROCESS_RUNNER_SOURCE = `(function(deps, req, done) {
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

export const runDirectSubprocess = new Function(
  `return ${SUBPROCESS_RUNNER_SOURCE}`,
)() as SubprocessRunner;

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
