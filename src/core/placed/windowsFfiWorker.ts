import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { RESOURCE_READ_TIMEOUT_MS } from "@shared/resources";
import koffi from "koffi";
import type { ProcessReading } from "./processResources";
import type { WindowsPlaces } from "./windowsProcesses";

const WORKER_CONSTANTS = {
  FILETIME_EPOCH_MS: "11644473600000",
  TICKS_PER_MS: "10000",
  SYSTEM_PROCESS_INFORMATION: 5,
  STATUS_INFO_LENGTH_MISMATCH: -1073741820,
  SPI_NEXT: 0x00,
  SPI_CREATE_TIME: 0x20,
  SPI_USER_TIME: 0x28,
  SPI_KERNEL_TIME: 0x30,
  SPI_PID: 0x50,
  SPI_PARENT: 0x58,
  SPI_WORKING_SET: 0x90,
  PROCESS_TERMINATE: 0x0001,
  PROCESS_VM_READ: 0x0010,
  PROCESS_SET_QUOTA: 0x0100,
  PROCESS_QUERY_LIMITED_INFORMATION: 0x1000,
  JOB_ACCESS: 0x0004 | 0x0001 | 0x0010,
  JOB_PROCESS_IDS: 3,
  BASIC_INFORMATION_BYTES: 48,
  PEB_BASE: 8,
  PEB_PARAMETERS: 0x20,
  PARAMETERS_CURRENT_DIRECTORY: 0x38,
  PATH_CHARACTERS: 32_768,
  INITIAL_TABLE_BYTES: 512 * 1024,
  TABLE_GROW_PAD_BYTES: 64 * 1024,
} as const;

const WINDOWS_FFI_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const C = workerData.constants;
const FILETIME_EPOCH_MS = BigInt(C.FILETIME_EPOCH_MS);
const TICKS_PER_MS = BigInt(C.TICKS_PER_MS);

let native;
function system() {
  if (native) return native;
  const koffiMod = require(workerData.koffiPath);
  const ntdll = koffiMod.load("ntdll.dll");
  const kernel32 = koffiMod.load("kernel32.dll");
  native = {
    querySystem: ntdll.func(
      "int32_t __stdcall NtQuerySystemInformation(int32_t kind, _Out_ void *buffer, uint32_t size, _Out_ uint32_t *needed)",
    ),
    queryProcess: ntdll.func(
      "int32_t __stdcall NtQueryInformationProcess(void *process, int32_t kind, _Out_ void *buffer, uint32_t size, _Out_ uint32_t *returned)",
    ),
    openProcess: kernel32.func(
      "void * __stdcall OpenProcess(uint32_t access, int32_t inherit, uint32_t pid)",
    ),
    readMemory: kernel32.func(
      "int32_t __stdcall ReadProcessMemory(void *process, uint64_t address, _Out_ void *buffer, uint64_t size, _Out_ uint64_t *read)",
    ),
    imageName: kernel32.func(
      "int32_t __stdcall QueryFullProcessImageNameW(void *process, uint32_t flags, _Out_ void *buffer, _Inout_ uint32_t *size)",
    ),
    processTimes: kernel32.func(
      "int32_t __stdcall GetProcessTimes(void *process, _Out_ void *created, _Out_ void *exited, _Out_ void *kernel, _Out_ void *user)",
    ),
    closeHandle: kernel32.func("int32_t __stdcall CloseHandle(void *handle)"),
    openJob: kernel32.func(
      "void * __stdcall OpenJobObjectW(uint32_t access, int32_t inherit, const char16_t *name)",
    ),
    assign: kernel32.func("int32_t __stdcall AssignProcessToJobObject(void *job, void *process)"),
    queryJob: kernel32.func(
      "int32_t __stdcall QueryInformationJobObject(void *job, int32_t kind, _Out_ void *info, uint32_t size, _Out_ uint32_t *returned)",
    ),
  };
  return native;
}

// Reused across calls so NtQuerySystemInformation avoids STATUS_INFO_LENGTH_MISMATCH after initial sizing.
let tableBuffer = Buffer.alloc(C.INITIAL_TABLE_BYTES);
let tableAllocations = 1;
let tableCalls = 0;
let nativeAttempts = 0;
const pathBuffer = Buffer.alloc(C.PATH_CHARACTERS * 2);
const basicBuffer = Buffer.alloc(C.BASIC_INFORMATION_BYTES);
const ptrBuffer = Buffer.alloc(8);
const textBuffer = Buffer.alloc(16);
const createdBuffer = Buffer.alloc(8);
const exitedBuffer = Buffer.alloc(8);
const kernelBuffer = Buffer.alloc(8);
const userBuffer = Buffer.alloc(8);

function statsSnapshot() {
  return {
    calls: tableCalls,
    nativeAttempts,
    allocations: tableAllocations,
    bufferBytes: tableBuffer.length,
  };
}

function windowsFolder(path) {
  const plain = path.replace(/^\\\\\\\\\\?\\\\/, "");
  return /^[A-Za-z]:\\\\$/.test(plain) ? plain : plain.replace(/[\\\\/]+$/, "");
}

function parseRawTable(buffer) {
  const rawRows = [];
  for (let offset = 0; offset + C.SPI_WORKING_SET + 8 <= buffer.length; ) {
    const pid = Number(buffer.readBigUInt64LE(offset + C.SPI_PID));
    const created = buffer.readBigInt64LE(offset + C.SPI_CREATE_TIME);
    if (pid > 0) {
      const cpu =
        buffer.readBigInt64LE(offset + C.SPI_USER_TIME) +
        buffer.readBigInt64LE(offset + C.SPI_KERNEL_TIME);
      const row = {
        pid,
        parent: Number(buffer.readBigUInt64LE(offset + C.SPI_PARENT)),
        group: 0,
        started: "win:" + created.toString(),
        cpuMs: Number(cpu) / Number(TICKS_PER_MS),
        residentBytes: Number(buffer.readBigUInt64LE(offset + C.SPI_WORKING_SET)),
        created,
        ...(created > 0n ? { bornMs: Number(created / TICKS_PER_MS - FILETIME_EPOCH_MS) } : {}),
      };
      if (!Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.residentBytes)) return null;
      rawRows.push(row);
    }
    const next = buffer.readUInt32LE(offset + C.SPI_NEXT);
    if (next === 0) break;
    offset += next;
  }
  return rawRows.length ? rawRows : null;
}

function queryRawTable() {
  try {
    const { querySystem } = system();
    for (let attempt = 0; attempt < 8; attempt++) {
      const needed = [0];
      nativeAttempts += 1;
      const status = querySystem(C.SYSTEM_PROCESS_INFORMATION, tableBuffer, tableBuffer.length, needed);
      if (status === 0) {
        tableCalls += 1;
        return parseRawTable(tableBuffer.subarray(0, needed[0] || tableBuffer.length));
      }
      if (status !== C.STATUS_INFO_LENGTH_MISMATCH) return null;
      const nextSize = Math.max(tableBuffer.length * 2, (needed[0] ?? 0) + C.TABLE_GROW_PAD_BYTES);
      tableBuffer = Buffer.alloc(nextSize);
      tableAllocations += 1;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeTable(rawRows) {
  const byPid = new Map(rawRows.map((row) => [row.pid, row]));
  return rawRows.map(({ created, ...row }) => {
    const parent = byPid.get(row.parent);
    return !parent || parent.pid === row.pid || parent.created > created
      ? { ...row, parent: 0 }
      : row;
  });
}

function withProcess(pid, access, read) {
  const { openProcess, closeHandle } = system();
  const proc = openProcess(access, 0, pid);
  if (!proc) return undefined;
  try {
    return read(proc);
  } finally {
    closeHandle(proc);
  }
}

function birthOf(proc) {
  if (!system().processTimes(proc, createdBuffer, exitedBuffer, kernelBuffer, userBuffer))
    return undefined;
  return "win:" + createdBuffer.readBigInt64LE(0).toString();
}

function jobMembers(job) {
  const { queryJob } = system();
  let room = 64;
  for (let attempt = 0; attempt < 8; attempt++) {
    const buffer = Buffer.alloc(8 + room * 8);
    const answered = queryJob(job, C.JOB_PROCESS_IDS, buffer, buffer.length, [0]) !== 0;
    const assigned = buffer.readUInt32LE(0);
    const listed = buffer.readUInt32LE(4);
    if (answered && listed >= assigned && 8 + listed * 8 <= buffer.length) {
      return Array.from({ length: listed }, (_, index) => Number(buffer.readBigUInt64LE(8 + index * 8)));
    }
    if (!answered && assigned === 0) return null;
    room = Math.max(room * 2, assigned + 16);
  }
  return null;
}

function readPointer(proc, address) {
  return system().readMemory(proc, address, ptrBuffer, ptrBuffer.length, [0])
    ? ptrBuffer.readBigUInt64LE(0)
    : undefined;
}

function workingFolder(proc) {
  const { queryProcess, readMemory } = system();
  if (queryProcess(proc, 0, basicBuffer, basicBuffer.length, [0]) !== 0) return undefined;
  const peb = basicBuffer.readBigUInt64LE(C.PEB_BASE);
  if (peb === 0n) return undefined;
  const parameters = readPointer(proc, peb + BigInt(C.PEB_PARAMETERS));
  if (!parameters) return undefined;
  if (!readMemory(proc, parameters + BigInt(C.PARAMETERS_CURRENT_DIRECTORY), textBuffer, 16, [0]))
    return undefined;
  const length = textBuffer.readUInt16LE(0);
  const address = textBuffer.readBigUInt64LE(8);
  if (length === 0 || length > C.PATH_CHARACTERS * 2 || address === 0n) return undefined;
  if (!readMemory(proc, address, pathBuffer, length, [0])) return undefined;
  return windowsFolder(pathBuffer.subarray(0, length).toString("utf16le"));
}

function imagePath(proc) {
  const size = [C.PATH_CHARACTERS];
  if (!system().imageName(proc, 0, pathBuffer, size)) return undefined;
  return pathBuffer.subarray(0, (size[0] ?? 0) * 2).toString("utf16le");
}

function readPlaces(pids, withImage) {
  try {
    system();
  } catch {
    return null;
  }
  const entries = [];
  for (const pid of pids) {
    const read =
      withProcess(pid, C.PROCESS_QUERY_LIMITED_INFORMATION | C.PROCESS_VM_READ, (proc) => {
        const started = birthOf(proc);
        const folder = workingFolder(proc);
        const image = withImage ? imagePath(proc) : undefined;
        return {
          ...(folder ? { folder } : {}),
          ...(image ? { image } : {}),
          ...(started ? { started } : {}),
        };
      }) ??
      (withImage
        ? withProcess(pid, C.PROCESS_QUERY_LIMITED_INFORMATION, (proc) => {
            const started = birthOf(proc);
            const image = imagePath(proc);
            return image ? { image, ...(started ? { started } : {}) } : {};
          })
        : undefined);
    if (read && (read.folder || read.image)) entries.push([pid, read]);
  }
  return entries;
}

function collectDescendants(rawRows, leader, leaderStarted, assignedAtFiletime) {
  const leaderBirth = BigInt(leaderStarted.replace(/^win:/, ""));
  const assignedAt = BigInt(assignedAtFiletime);
  const leaderRow = rawRows.find((row) => row.pid === leader);
  const leaderAlive = leaderRow && leaderRow.started === leaderStarted;
  const byPid = new Map(rawRows.map((row) => [row.pid, row]));
  const children = new Map();
  let ambiguous = false;
  for (const row of rawRows) {
    if (row.parent <= 0) continue;
    if (row.parent === leader) {
      const validDirect = leaderAlive
        ? row.created >= leaderBirth
        : row.created >= leaderBirth && row.created <= assignedAt;
      if (!validDirect) continue;
    } else {
      const parentRow = byPid.get(row.parent);
      if (!parentRow || parentRow.pid === row.pid || parentRow.created > row.created) {
        if (!leaderAlive && row.created >= leaderBirth && row.created <= assignedAt) {
          ambiguous = true;
        }
        continue;
      }
    }
    const list = children.get(row.parent);
    if (list) list.push(row);
    else children.set(row.parent, [row]);
  }
  const pending = [...(children.get(leader) ?? [])];
  const seen = new Set([leader]);
  const descendants = [];
  for (let row = pending.pop(); row !== undefined; row = pending.pop()) {
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    descendants.push({ pid: row.pid, started: row.started });
    const next = children.get(row.pid);
    if (next) pending.push(...next);
  }
  return { descendants, ambiguous };
}

function verifyDeparture(pid, expectedStarted, allowTableScan) {
  const probed = withProcess(pid, C.PROCESS_QUERY_LIMITED_INFORMATION, (proc) => {
    const born = birthOf(proc);
    if (!born) return "unknown";
    return born === expectedStarted ? "alive" : "departed";
  });
  if (probed === "departed") return true;
  if (probed === "alive" || probed === "unknown" || !allowTableScan) return false;
  const fresh = queryRawTable();
  if (!fresh) return false;
  return !fresh.some((row) => row.pid === pid && row.started === expectedStarted);
}

function joinStarted(jobName, leader, leaderStarted, assignedAtFiletime, snapshot) {
  try {
    const nativeApi = system();
    const job = nativeApi.openJob(C.JOB_ACCESS, 0, jobName);
    if (!job) return "unreadable";
    try {
      let targets = snapshot;
      let ambiguous = false;
      if (!targets) {
        const rawRows = queryRawTable();
        if (!rawRows) return "unreadable";
        const collected = collectDescendants(rawRows, leader, leaderStarted, assignedAtFiletime);
        targets = collected.descendants;
        ambiguous = collected.ambiguous;
      }
      const alreadyInJob = new Set(jobMembers(job) ?? []);
      let failed = ambiguous;
      const allowTableScan = snapshot === undefined;
      for (const target of targets) {
        if (alreadyInJob.has(target.pid)) continue;
        const result = withProcess(
          target.pid,
          C.PROCESS_SET_QUOTA | C.PROCESS_TERMINATE | C.PROCESS_QUERY_LIMITED_INFORMATION,
          (proc) => {
            const born = birthOf(proc);
            if (!born) return "unknown";
            if (born !== target.started) return "departed";
            return nativeApi.assign(job, proc) !== 0 ? "ok" : "failed";
          },
        );
        if (result === "ok" || result === "departed") continue;
        const freshMembers = new Set(jobMembers(job) ?? []);
        if (freshMembers.has(target.pid)) continue;
        if (
          result === "failed" ||
          result === "unknown" ||
          !verifyDeparture(target.pid, target.started, allowTableScan)
        ) {
          failed = true;
        }
      }
      return failed ? "failed" : "adopted";
    } finally {
      nativeApi.closeHandle(job);
    }
  } catch {
    return "unreadable";
  }
}

function readTableWithJobs(activeJobs) {
  const raw = queryRawTable();
  if (!raw) return null;
  const rows = normalizeTable(raw);
  if (!activeJobs || activeJobs.length === 0) {
    return { rows, endedLeaders: [], checkedLeaders: [], groups: [] };
  }
  const nativeApi = system();
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const endedLeaders = [];
  const checkedLeaders = [];
  const lists = new Map();
  const startedByLeader = new Map();
  for (const jobSpec of activeJobs) {
    const job = nativeApi.openJob(C.JOB_ACCESS, 0, jobSpec.jobName);
    if (!job) return null;
    try {
      const pids = jobMembers(job);
      if (!pids) return null;
      if (pids.length === 0) {
        endedLeaders.push({ leader: jobSpec.leader, started: jobSpec.started });
      } else {
        checkedLeaders.push({ leader: jobSpec.leader, started: jobSpec.started });
        lists.set(jobSpec.leader, pids);
        startedByLeader.set(jobSpec.leader, jobSpec.started);
      }
    } finally {
      nativeApi.closeHandle(job);
    }
  }
  const groups = new Map();
  for (const [leader, pids] of lists) {
    for (const pid of pids) {
      const before = groups.get(pid);
      if (!before || pids.length <= before.size) groups.set(pid, { leader, size: pids.length });
    }
  }
  const verifiedGroups = [];
  for (const [pid, { leader }] of groups) {
    const row = byPid.get(pid);
    if (!row || !row.started) continue;
    const held = withProcess(pid, C.PROCESS_QUERY_LIMITED_INFORMATION, (proc) => birthOf(proc));
    if (held === undefined) return null;
    if (held !== row.started) continue;
    verifiedGroups.push([pid, { leader, started: startedByLeader.get(leader) }]);
  }
  return { rows, endedLeaders, checkedLeaders, groups: verifiedGroups };
}

parentPort.on("message", (msg) => {
  try {
    if (msg.type === "table") {
      const raw = queryRawTable();
      const rows = raw ? normalizeTable(raw) : null;
      parentPort.postMessage({ id: msg.id, value: rows, stats: statsSnapshot() });
    } else if (msg.type === "tableWithJobs") {
      const result = readTableWithJobs(msg.activeJobs);
      parentPort.postMessage({ id: msg.id, value: result, stats: statsSnapshot() });
    } else if (msg.type === "places") {
      parentPort.postMessage({ id: msg.id, value: readPlaces(msg.pids, msg.image) });
    } else if (msg.type === "joinStarted") {
      const status = joinStarted(
        msg.jobName,
        msg.leader,
        msg.leaderStarted,
        msg.assignedAtFiletime,
        msg.descendants,
      );
      parentPort.postMessage({ id: msg.id, value: status, stats: statsSnapshot() });
    }
  } catch {
    parentPort.postMessage({ id: msg.id, value: null });
  }
});
`;

export type DescendantTarget = { pid: number; started: string };
export type JoinStartedStatus = "adopted" | "failed" | "unreadable";
export type ActiveJobSpec = { leader: number; jobName: string; started: string };
export type TableWithJobsResult = {
  rows: ProcessReading[];
  endedLeaders: Array<{ leader: number; started: string }>;
  checkedLeaders: Array<{ leader: number; started: string }>;
  groups: [number, { leader: number; started: string }][];
};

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

export type WorkerTableStats = {
  calls: number;
  nativeAttempts: number;
  allocations: number;
  bufferBytes: number;
};

const MAX_HUNG_WORKERS = 4;

/**
 * Single persistent, lazy-started worker thread for Windows FFI queries.
 * Requests run FIFO with enqueue-bound waits, bounded hung-worker recovery, and unref'd idle lifetime.
 */
export class WindowsFfiWorkerClient {
  private worker: Worker | undefined;
  private hungWorkers = 0;
  private nextId = 1;
  private active: PendingItem | undefined;
  private readonly queue: PendingItem[] = [];
  private lastTableStats: WorkerTableStats | undefined;

  constructor(private readonly timeoutMs: number = RESOURCE_READ_TIMEOUT_MS) {}

  tableStats(): WorkerTableStats | undefined {
    return this.lastTableStats;
  }

  private ensureWorker(): Worker | undefined {
    if (this.worker) return this.worker;
    if (this.hungWorkers >= MAX_HUNG_WORKERS) return undefined;
    const koffiPath = resolveKoffiPath();
    if (!koffiPath) return undefined;
    try {
      const worker = new Worker(WINDOWS_FFI_WORKER_SOURCE, {
        eval: true,
        workerData: { koffiPath, constants: WORKER_CONSTANTS },
      });
      worker.on("message", (reply: { id: number; value: unknown; stats?: WorkerTableStats }) => {
        if (this.worker !== worker) return;
        if (!this.active || this.active.request.id !== reply.id) return;
        const done = this.active;
        this.active = undefined;
        clearTimeout(done.timer);
        if (reply.stats) this.lastTableStats = reply.stats;
        done.resolve(reply.value);
        this.pump();
      });
      const failWorker = () => {
        if (this.worker !== worker) return;
        this.worker = undefined;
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
      };
      worker.on("error", failWorker);
      worker.on("exit", failWorker);
      worker.unref();
      this.worker = worker;
      return worker;
    } catch {
      return undefined;
    }
  }

  private pump(): void {
    if (this.active) return;
    if (this.queue.length === 0) {
      this.worker?.unref();
      return;
    }
    const worker = this.ensureWorker();
    if (!worker) {
      for (const item of this.queue.splice(0)) {
        clearTimeout(item.timer);
        item.resolve(null);
      }
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      worker.unref();
      return;
    }
    this.active = next;
    worker.ref();
    worker.postMessage(next.request);
  }

  private enqueue<T>(request: WorkerRequestBody): Promise<T> {
    return new Promise<T>((resolve) => {
      const fullRequest = { ...request, id: this.nextId++ } as WorkerRequest;
      const item: PendingItem = {
        request: fullRequest,
        timer: setTimeout(() => {
          if (this.active === item) {
            this.active = undefined;
            const hung = this.worker;
            this.worker = undefined;
            if (hung) {
              hung.unref();
              this.hungWorkers += 1;
              void hung
                .terminate()
                .catch(() => undefined)
                .finally(() => {
                  this.hungWorkers = Math.max(0, this.hungWorkers - 1);
                  this.pump();
                });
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
