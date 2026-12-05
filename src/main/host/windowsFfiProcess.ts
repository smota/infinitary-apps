import type { HostChildProcess, HostChildSpawner } from "@core/host";
import { hostEnv } from "@core/hostEnv";
import { utilityProcess } from "electron";

/**
 * The Windows FFI worker as an Electron utility process: a real, terminable
 * OS process so a stalled native call can be killed, its kernel handles
 * reclaimed, and the next query served by a fresh process.
 */
export function createWindowsFfiProcessSpawner(entryPath: string): HostChildSpawner {
  return {
    spawn: (): HostChildProcess => {
      const child = utilityProcess.fork(entryPath, [], {
        // i18n-exempt: System process name, not app interface text.
        serviceName: "Infinitary Windows Process Monitor",
        stdio: "ignore",
        env: hostEnv(),
      });
      let exited = false;
      let spawned = false;
      let killRequested = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const exitListeners: ((code: number | null) => void)[] = [];
      const retire = (code: number | null): void => {
        if (exited) return;
        exited = true;
        if (retryTimer) clearTimeout(retryTimer);
        for (const listener of exitListeners) listener(code);
      };
      const attemptKill = (): void => {
        if (exited) return;
        killRequested = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        const killed = child.kill();
        if (!killed && !exited && (spawned || child.pid !== undefined)) {
          retryTimer = setTimeout(attemptKill, 50);
          retryTimer.unref?.();
        }
      };
      child.once("spawn", () => {
        spawned = true;
        if (killRequested && !exited) attemptKill();
      });
      // Electron UtilityProcess emits `exit` after a fatal `error`; consume `error` so
      // EventEmitter never throws, and retire only on `exit`.
      child.on("error", () => {});
      child.once("exit", retire);
      return {
        get pid() {
          return child.pid;
        },
        postMessage: (message) => {
          if (!exited) child.postMessage(message);
        },
        onMessage: (listener) => child.on("message", listener),
        onExit: (listener) => {
          exitListeners.push(listener);
        },
        kill: attemptKill,
      };
    },
  };
}
