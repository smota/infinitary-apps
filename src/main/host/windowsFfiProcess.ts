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
      const exitListeners: ((code: number | null) => void)[] = [];
      const retire = (code: number | null): void => {
        if (exited) return;
        exited = true;
        for (const listener of exitListeners) listener(code);
      };
      child.once("exit", retire);
      child.once("error", () => retire(null));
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
        kill: () => {
          if (exited) return;
          if (!child.kill() && child.pid === undefined) retire(null);
        },
      };
    },
  };
}
