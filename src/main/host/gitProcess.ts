import { hostEnv } from "@core/hostEnv";
import {
  type GitRunnerProcess,
  type GitRunnerSpawner,
  setGitProcessLaunchObserver,
} from "@core/workspace/gitProcess";
import { settingFrom } from "@shared/envSettings";
import { utilityProcess } from "electron";

/** Registers the bounded Git launch trace in isolated dev probes without main-thread disk I/O. */
export function registerGitLaunchTraceForTest(): void {
  if (settingFrom(process.env, "GIT_LAUNCH_TRACE") !== "1") return;
  const trace: Array<{
    repo: string | undefined;
    command: string | undefined;
    isFetch: boolean;
    inWorker: boolean;
    inBackgroundGate: boolean;
    caller: string | undefined;
    timestampMs: number;
  }> = [];
  (globalThis as unknown as Record<string, unknown>).__infinitaryGitLaunches = trace;
  setGitProcessLaunchObserver((args, _signal, timestampMs, inWorker, inBackgroundGate, caller) => {
    if (trace.length >= 200) trace.shift();
    const repo = args[0] === "-C" ? args[1] : undefined;
    const command = args[0] === "-C" ? args[2] : args[0];
    trace.push({
      repo,
      command,
      isFetch: args.includes("fetch"),
      inWorker: Boolean(inWorker),
      inBackgroundGate: Boolean(inBackgroundGate),
      caller,
      timestampMs,
    });
  });
}

/**
 * Spawns the Windows background Git runner as an Electron utility process
 * with `hostEnv()`, so packaged builds with `runAsNode: false` never re-launch
 * the Electron app while keeping Git spawning off the main thread.
 */
export function createGitProcessSpawner(entryPath: string): GitRunnerSpawner {
  return {
    spawn: (): GitRunnerProcess => {
      const child = utilityProcess.fork(entryPath, [], {
        serviceName: "Infinitary Git",
        env: hostEnv(),
        stdio: "inherit",
      });
      let exited = false;
      let resolveSpawn: ((pid: number | undefined) => void) | undefined;
      const spawned = new Promise<number | undefined>((resolve) => {
        resolveSpawn = resolve;
      });
      if (child.pid !== undefined) resolveSpawn?.(child.pid);
      child.once("spawn", () => resolveSpawn?.(child.pid));
      child.once("exit", () => {
        exited = true;
        resolveSpawn?.(undefined);
      });
      return {
        spawned,
        postMessage: (message) => {
          if (exited) {
            throw new Error("Git utility process has exited");
          }
          child.postMessage(message);
        },
        onMessage: (listener) => {
          child.on("message", listener);
        },
        onExit: (listener) => {
          child.once("exit", (code) => listener(code));
        },
        onError: () => {
          // UtilityProcess reports failures via `exit`.
        },
        kill: () => {
          if (!exited) child.kill();
        },
      };
    },
  };
}
