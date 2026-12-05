import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { RESOURCE_READ_TIMEOUT_MS } from "@shared/resources";
import koffi from "koffi";
import type { HostChildProcess, HostChildSpawner } from "../host";
import { hostEnv } from "../hostEnv";
import type { ProcessReading } from "./processResources";
import {
  type ActiveJobSpec,
  type DescendantTarget,
  type JoinStartedStatus,
  type TableWithJobsResult,
  WINDOWS_FFI_WORKER_SOURCE,
  WORKER_CONSTANTS,
  type WorkerTableStats,
} from "./windowsFfiSource";
import type { WindowsPlaces } from "./windowsProcesses";

export type {
  ActiveJobSpec,
  DescendantTarget,
  JoinStartedStatus,
  TableWithJobsResult,
  WorkerTableStats,
} from "./windowsFfiSource";

type WorkerRequestBody =
  | { type: "table" }
  | { type: "tableWithJobs"; activeJobs: ActiveJobSpec[] }
  | { type: "places"; pids: number[]; image: boolean }
  | {
      type: "joinStarted";
      jobName: string;
      leader: number;
      leaderStarted: string;
      assignedAtFiletime: string;
      descendants?: DescendantTarget[];
    };

type WorkerRequest = WorkerRequestBody & { id: number };

type PendingItem = {
  request: WorkerRequest;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
};

type WindowsFfiChildProcess = HostChildProcess & {
  ref?: () => void;
  unref?: () => void;
};

export const WINDOWS_FFI_NODE_BOOTSTRAP =
  "process.on('disconnect',()=>process.exit(0));process.once('message',m=>{const k=require(m.koffiPath);const p={postMessage:v=>process.send(v),onMessage:fn=>process.on('message',fn)};new Function('port','koffiMod','C',m.source)(p,k,m.constants);});";

function resolveKoffiPath(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    try {
      return req.resolve("koffi");
    } catch {
      for (const entry of Object.values(req.cache)) {
        if (entry?.exports === koffi && entry.filename) return entry.filename;
      }
      return undefined;
    }
  } catch {
    return undefined;
  }
}

export function createNodeProcessSpawner(
  koffiPath: string,
  execPath: string = process.execPath,
): HostChildSpawner {
  return {
    spawn: (): WindowsFfiChildProcess => {
      const child = spawn(execPath, ["-e", WINDOWS_FFI_NODE_BOOTSTRAP], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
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
      const stop = (): void => {
        if (exited) return;
        killRequested = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        let killed = false;
        try {
          killed = child.kill("SIGKILL");
        } catch {
          killed = false;
        }
        if (!killed && !exited && (spawned || child.pid !== undefined)) {
          retryTimer = setTimeout(stop, 50);
          retryTimer.unref?.();
        }
      };
      child.once("spawn", () => {
        spawned = true;
        if (killRequested && !exited) stop();
      });
      child.once("exit", retire);
      child.once("error", () => {
        if (!spawned && child.pid === undefined) retire(null);
      });
      child.send(
        {
          type: "init",
          koffiPath,
          source: WINDOWS_FFI_WORKER_SOURCE,
          constants: WORKER_CONSTANTS,
        },
        (error) => {
          if (error) stop();
        },
      );
      const channel = (child as unknown as { channel?: { ref?: () => void; unref?: () => void } })
        .channel;
      return {
        pid: child.pid,
        postMessage: (message) => {
          if (exited || !child.connected) return;
          child.send(message as never, (error) => {
            if (error) stop();
          });
        },
        onMessage: (listener) => child.on("message", listener),
        onExit: (listener) => {
          exitListeners.push(listener);
        },
        kill: stop,
        ref: () => {
          child.ref();
          channel?.ref?.();
        },
        unref: () => {
          child.unref();
          channel?.unref?.();
        },
      };
    },
  };
}

/**
 * Single persistent, lazy-started child process for Windows FFI queries.
 * Requests run FIFO with enqueue-bound waits; a stalled call kills the OS
 * process so its native handles are reclaimed and a fresh process takes over.
 */
export class WindowsFfiWorkerClient {
  private child: WindowsFfiChildProcess | undefined;
  private readonly killing = new Set<WindowsFfiChildProcess>();
  private nextId = 1;
  private active: PendingItem | undefined;
  private readonly queue: PendingItem[] = [];
  private lastTableStats: WorkerTableStats | undefined;
  private disposed = false;

  constructor(
    private readonly timeoutMs: number = RESOURCE_READ_TIMEOUT_MS,
    private spawner?: HostChildSpawner,
  ) {}

  configureSpawner(spawner: HostChildSpawner): void {
    this.spawner = spawner;
    const old = this.child;
    if (old && !this.active) {
      this.child = undefined;
      old.kill();
    }
  }

  tableStats(): WorkerTableStats | undefined {
    return this.lastTableStats;
  }

  dispose(): void {
    this.disposed = true;
    const current = this.active;
    this.active = undefined;
    if (current) {
      clearTimeout(current.timer);
      current.resolve(null);
    }
    for (const item of this.queue.splice(0)) {
      clearTimeout(item.timer);
      item.resolve(null);
    }
    const live = this.child;
    this.child = undefined;
    live?.kill();
    for (const hung of this.killing) hung.kill();
  }

  private ensureChild(): WindowsFfiChildProcess | undefined {
    if (this.disposed) return undefined;
    if (this.child) return this.child;
    let spawner = this.spawner;
    if (!spawner) {
      const koffiPath = resolveKoffiPath();
      if (!koffiPath) return undefined;
      spawner = createNodeProcessSpawner(koffiPath);
    }
    try {
      const child = spawner.spawn() as WindowsFfiChildProcess;
      child.onMessage((raw) => {
        if (this.child !== child) return;
        const reply = raw as { id?: number; value?: unknown; stats?: WorkerTableStats };
        if (!this.active || this.active.request.id !== reply.id) return;
        const done = this.active;
        this.active = undefined;
        clearTimeout(done.timer);
        if (reply.stats) this.lastTableStats = reply.stats;
        done.resolve(reply.value);
        this.pump();
      });
      child.onExit(() => {
        this.killing.delete(child);
        if (this.child === child) {
          this.child = undefined;
          const current = this.active;
          this.active = undefined;
          if (current) {
            clearTimeout(current.timer);
            current.resolve(null);
          }
        }
        this.pump();
      });
      child.unref?.();
      this.child = child;
      return child;
    } catch {
      return undefined;
    }
  }

  private pump(): void {
    if (this.disposed || this.active || this.killing.size > 0) return;
    if (this.queue.length === 0) {
      this.child?.unref?.();
      return;
    }
    const child = this.ensureChild();
    if (!child) {
      for (const item of this.queue.splice(0)) {
        clearTimeout(item.timer);
        item.resolve(null);
      }
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      child.unref?.();
      return;
    }
    this.active = next;
    child.ref?.();
    child.postMessage(next.request);
  }

  private enqueue<T>(request: WorkerRequestBody): Promise<T> {
    if (this.disposed) return Promise.resolve(null as T);
    return new Promise<T>((resolve) => {
      const fullRequest = { ...request, id: this.nextId++ } as WorkerRequest;
      const item: PendingItem = {
        request: fullRequest,
        timer: setTimeout(() => {
          if (this.active === item) {
            this.active = undefined;
            const hung = this.child;
            this.child = undefined;
            if (hung) {
              this.killing.add(hung);
              hung.kill();
            }
            resolve(null as T);
            this.pump();
            return;
          }
          const idx = this.queue.indexOf(item);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            resolve(null as T);
          }
        }, this.timeoutMs),
        resolve: resolve as (value: unknown) => void,
      };
      item.timer.unref?.();
      this.queue.push(item);
      this.pump();
    });
  }

  readTable(): Promise<ProcessReading[] | null> {
    return this.enqueue<ProcessReading[] | null>({ type: "table" });
  }

  readTableWithJobs(activeJobs: ActiveJobSpec[]): Promise<TableWithJobsResult | null> {
    return this.enqueue<TableWithJobsResult | null>({ type: "tableWithJobs", activeJobs });
  }

  async readPlaces(
    pids: readonly number[],
    withImage: boolean,
  ): Promise<Map<number, WindowsPlaces> | null> {
    if (pids.length === 0) return new Map();
    const entries = await this.enqueue<[number, WindowsPlaces][] | null>({
      type: "places",
      pids: [...pids],
      image: withImage,
    });
    return entries ? new Map(entries) : null;
  }

  async joinStarted(
    jobName: string,
    leader: number,
    leaderStarted: string,
    assignedAtFiletime: string,
    descendants?: DescendantTarget[],
  ): Promise<JoinStartedStatus> {
    const result = await this.enqueue<JoinStartedStatus | null>({
      type: "joinStarted",
      jobName,
      leader,
      leaderStarted,
      assignedAtFiletime,
      ...(descendants ? { descendants } : {}),
    });
    return result === "adopted" || result === "failed" ? result : "unreadable";
  }
}

export const windowsFfiWorker = new WindowsFfiWorkerClient();
