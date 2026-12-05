import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { runDirectSubprocess, type SubprocessErrorPayload } from "./gitSubprocess.ts";

const require = createRequire(import.meta.url);
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x00000102;

type WindowsCancelEventApi = {
  openEvent: (access: number, inherit: number, name: string) => unknown;
  waitForSingleObject: (handle: unknown, ms: number) => number;
  closeHandle: (handle: unknown) => number;
};

let cachedCancelEventApi: WindowsCancelEventApi | null | undefined;

function windowsCancelEventApi(): WindowsCancelEventApi | null {
  if (cachedCancelEventApi !== undefined) return cachedCancelEventApi;
  if (process.platform !== "win32") {
    cachedCancelEventApi = null;
    return null;
  }
  try {
    const koffi = require("koffi") as {
      load: (lib: string) => { func: (sig: string) => (...args: never[]) => unknown };
    };
    const kernel32 = koffi.load("kernel32.dll");
    cachedCancelEventApi = {
      openEvent: kernel32.func(
        "void * __stdcall OpenEventW(uint32_t access, int32_t inherit, const char16_t *name)",
      ) as WindowsCancelEventApi["openEvent"],
      waitForSingleObject: kernel32.func(
        "uint32_t __stdcall WaitForSingleObject(void *handle, uint32_t ms)",
      ) as WindowsCancelEventApi["waitForSingleObject"],
      closeHandle: kernel32.func(
        "int32_t __stdcall CloseHandle(void *handle)",
      ) as WindowsCancelEventApi["closeHandle"],
    };
  } catch {
    cachedCancelEventApi = null;
  }
  return cachedCancelEventApi;
}

export type GitRunnerRequest =
  | { cancel: number }
  | {
      id: number;
      file: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      maxBuffer: number;
      timeoutMs?: number;
      cancelEventName?: string;
      testFailCancelEventWait?: boolean;
      observeLaunch?: boolean;
      observeQueue?: boolean;
      paceMs?: number;
    };

export type GitRunnerReply =
  | { queued: number }
  | { launched: number; at: number }
  | { id: number; stdout: string }
  | { id: number; error: SubprocessErrorPayload }
  | { id: number; workerFailure: string };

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
const pendingIds = new Set<number>();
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
    if (pendingIds.has(msg.cancel)) {
      cancelledIds.add(msg.cancel);
    }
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
    cancelEventName,
    testFailCancelEventWait,
    observeLaunch,
    observeQueue,
    paceMs,
  } = msg;
  const cancelApi = cancelEventName ? windowsCancelEventApi() : null;
  let cancelEventHandle: unknown =
    cancelEventName && cancelApi ? cancelApi.openEvent(SYNCHRONIZE, 0, cancelEventName) : null;
  const closeCancelEvent = () => {
    if (cancelEventHandle && cancelApi) {
      try {
        cancelApi.closeHandle(cancelEventHandle);
      } catch {
        // Best-effort kernel handle close.
      }
      cancelEventHandle = null;
    }
  };
  if (cancelEventName && !cancelEventHandle) {
    // Fail closed with a typed worker failure when out-of-band cancellation state cannot be opened.
    cancelledIds.delete(id);
    port.send({ id, workerFailure: "Failed to open Windows cancellation event for Git runner" });
    return;
  }
  let waitCalls = 0;
  const readCancelEventState = (): "ok" | "cancelled" | "failed" => {
    if (cancelEventHandle === null || cancelApi === null) return "ok";
    waitCalls += 1;
    const handleToWait = testFailCancelEventWait && waitCalls > 1 ? null : cancelEventHandle;
    const state = cancelApi.waitForSingleObject(handleToWait, 0);
    if (state === WAIT_OBJECT_0) return "cancelled";
    if (state === WAIT_TIMEOUT) return "ok";
    return "failed";
  };
  const initialEventState = readCancelEventState();
  if (initialEventState === "failed") {
    closeCancelEvent();
    cancelledIds.delete(id);
    port.send({ id, workerFailure: "Failed to read Windows cancellation event for Git runner" });
    return;
  }
  if (initialEventState === "cancelled" || cancelledIds.has(id)) {
    closeCancelEvent();
    cancelledIds.delete(id);
    port.send({ id, error: abortPayload() });
    return;
  }
  pendingIds.add(id);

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
          const eventState = readCancelEventState();
          if (eventState === "failed") {
            closeCancelEvent();
            pendingIds.delete(id);
            cancelledIds.delete(id);
            port.send({
              id,
              workerFailure: "Failed to read Windows cancellation event for Git runner",
            });
            releaseSlot();
            return;
          }
          if (eventState === "cancelled" || cancelledIds.has(id)) {
            closeCancelEvent();
            pendingIds.delete(id);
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
              closeCancelEvent();
              active.delete(id);
              pendingIds.delete(id);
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
