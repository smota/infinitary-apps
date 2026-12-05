import { hostEnv } from "@core/hostEnv";
import type { GitRunnerProcess, GitRunnerSpawner } from "@core/workspace/gitProcess";
import { utilityProcess } from "electron";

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
