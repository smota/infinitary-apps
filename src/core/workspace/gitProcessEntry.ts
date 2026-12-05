import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { runDirectSubprocess, type SubprocessErrorPayload } from "./gitSubprocess.ts";

export type GitRunnerRequest =
  | { cancel: number }
  | {
      id: number;
      file: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      maxBuffer: number;
      timeoutMs?: number;
      cancelPath?: string;
      observeLaunch?: boolean;
      observeQueue?: boolean;
      paceMs?: number;
    };

export type GitRunnerReply =
  | { queued: number }
  | { launched: number; at: number }
  | { id: number; stdout: string }
  | { id: number; error: SubprocessErrorPayload };

type Port = {
  send: (message: GitRunnerReply) => void;
  listen: (listener: (message: GitRunnerRequest) => void) => void;
};

function parentPort(): Port {
  const electronPort = (
    process as unknown as {
      parentPort?: {
        postMessage: (message: unknown) => void;
        on: (event: "message", listener: (event: { data: unknown }) => void) => void;
      };
    }
  ).parentPort;
  if (electronPort) {
    return {
      send: (message) => electronPort.postMessage(message),
      listen: (listener) =>
        electronPort.on("message", (event) => listener(event.data as GitRunnerRequest)),
    };
  }
  if (process.send) {
    const send = process.send.bind(process);
    return {
      send: (message) => {
        send(message);
      },
      listen: (listener) =>
        process.on("message", (message) => listener(message as GitRunnerRequest)),
    };
  }
  throw new Error("gitProcessEntry started without an IPC parent port");
}

const port = parentPort();
const active = new Map<number, () => void>();
const cancelledIds = new Set<number>();
let lastSpawnAt = 0;
let paceQueue = Promise.resolve();

function abortPayload(): SubprocessErrorPayload {
  return {
    aborted: true,
    name: "AbortError",
    code: "ABORT_ERR",
    message: "The operation was aborted",
    killed: false,
    signal: null,
    stdout: "",
    stderr: "",
  };
}

port.listen((msg) => {
  if (!msg) return;
  if ("cancel" in msg) {
    cancelledIds.add(msg.cancel);
    const cancel = active.get(msg.cancel);
    if (cancel) cancel();
    return;
  }

  const {
    id,
    file,
    args,
    env,
    maxBuffer,
    timeoutMs,
    cancelPath,
    observeLaunch,
    observeQueue,
    paceMs,
  } = msg;
  const isCancelled = () => cancelledIds.has(id) || (cancelPath ? existsSync(cancelPath) : false);
  if (isCancelled()) {
    cancelledIds.delete(id);
    port.send({ id, error: abortPayload() });
    return;
  }

  paceQueue = paceQueue.then(
    () =>
      new Promise<void>((resolveSlot) => {
        let slotReleased = false;
        const releaseSlot = () => {
          if (slotReleased) return;
          slotReleased = true;
          resolveSlot();
        };

        const startRun = () => {
          active.delete(id);
          if (isCancelled()) {
            cancelledIds.delete(id);
            port.send({ id, error: abortPayload() });
            releaseSlot();
            return;
          }
          let settled = false;
          const stop = runDirectSubprocess(
            {
              spawn,
              killGroup: () => {},
              onLaunch: () => {
                lastSpawnAt = Date.now();
                if (observeLaunch) {
                  port.send({ launched: id, at: lastSpawnAt });
                }
                releaseSlot();
              },
            },
            { file, args, env, maxBuffer, timeoutMs, ownGroup: false },
            (result) => {
              settled = true;
              active.delete(id);
              cancelledIds.delete(id);
              releaseSlot();
              port.send(
                "stdout" in result ? { id, stdout: result.stdout } : { id, error: result.error },
              );
            },
          );
          if (!settled) active.set(id, stop);
        };

        const delayMs = typeof paceMs === "number" ? paceMs : 45;
        const waitMs = Math.max(0, delayMs - (Date.now() - lastSpawnAt));
        if (observeQueue && waitMs > 0) port.send({ queued: id });
        if (waitMs === 0) {
          // Yield to the IPC event loop so any in-flight cancel message is seen before spawn.
          const immediate = setImmediate(startRun);
          active.set(id, () => {
            clearImmediate(immediate);
            startRun();
          });
        } else {
          const timer = setTimeout(startRun, waitMs);
          active.set(id, () => {
            clearTimeout(timer);
            startRun();
          });
        }
      }),
  );
});
