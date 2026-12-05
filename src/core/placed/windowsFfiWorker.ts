import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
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
  const koffi = require(workerData.koffiPath);
  const ntdll = koffi.load("ntdll.dll");
  const kernel32 = koffi.load("kernel32.dll");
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
    closeHandle: kernel32.func("int32_t __stdcall CloseHandle(void *handle)"),
    openJob: kernel32.func(
      "void * __stdcall OpenJobObjectW(uint32_t access, int32_t inherit, const char16_t *name)",
    ),
    assign: kernel32.func("int32_t __stdcall AssignProcessToJobObject(void *job, void *process)"),
  };
  return native;
}

// Reused across calls so NtQuerySystemInformation avoids STATUS_INFO_LENGTH_MISMATCH after initial sizing.
let tableBuffer = Buffer.alloc(C.INITIAL_TABLE_BYTES);
const pathBuffer = Buffer.alloc(C.PATH_CHARACTERS * 2);
const basicBuffer = Buffer.alloc(C.BASIC_INFORMATION_BYTES);
const ptrBuffer = Buffer.alloc(8);
const textBuffer = Buffer.alloc(16);

function windowsFolder(path) {
  const plain = path.replace(/^\\\\\\\\\\?\\\\/, "");
  return /^[A-Za-z]:\\\\$/.test(plain) ? plain : plain.replace(/[\\\\/]+$/, "");
}

function parseTable(buffer) {
  const rows = [];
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
      rows.push(row);
    }
    const next = buffer.readUInt32LE(offset + C.SPI_NEXT);
    if (next === 0) break;
    offset += next;
  }
  if (!rows.length) return null;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  return rows.map(({ created, ...row }) => {
    const parent = byPid.get(row.parent);
    return !parent || parent.pid === row.pid || parent.created > created
      ? { ...row, parent: 0 }
      : row;
  });
}

function readTable() {
  try {
    const { querySystem } = system();
    for (let attempt = 0; attempt < 8; attempt++) {
      const needed = [0];
      const status = querySystem(C.SYSTEM_PROCESS_INFORMATION, tableBuffer, tableBuffer.length, needed);
      if (status === 0) {
        return parseTable(tableBuffer.subarray(0, needed[0] || tableBuffer.length));
      }
      if (status !== C.STATUS_INFO_LENGTH_MISMATCH) return null;
      const nextSize = Math.max(tableBuffer.length * 2, (needed[0] ?? 0) + C.TABLE_GROW_PAD_BYTES);
      tableBuffer = Buffer.alloc(nextSize);
    }
    return null;
  } catch {
    return null;
  }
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
        const folder = workingFolder(proc);
        const image = withImage ? imagePath(proc) : undefined;
        return { ...(folder ? { folder } : {}), ...(image ? { image } : {}) };
      }) ??
      (withImage
        ? withProcess(pid, C.PROCESS_QUERY_LIMITED_INFORMATION, (proc) => {
            const image = imagePath(proc);
            return image ? { image } : {};
          })
        : undefined);
    if (read && (read.folder || read.image)) entries.push([pid, read]);
  }
  return entries;
}

function joinStarted(jobName, leader) {
  try {
    const nativeApi = system();
    const job = nativeApi.openJob(C.JOB_ACCESS, 0, jobName);
    if (!job) return;
    try {
      const rows = readTable();
      if (!rows) return;
      const children = new Map();
      for (const row of rows) {
        const list = children.get(row.parent);
        if (list) list.push(row.pid);
        else children.set(row.parent, [row.pid]);
      }
      const pending = [...(children.get(leader) ?? [])];
      const seen = new Set([leader]);
      for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
        if (seen.has(pid)) continue;
        seen.add(pid);
        withProcess(pid, C.PROCESS_SET_QUOTA | C.PROCESS_TERMINATE, (proc) =>
          nativeApi.assign(job, proc),
        );
        const next = children.get(pid);
        if (next) pending.push(...next);
      }
    } finally {
      nativeApi.closeHandle(job);
    }
  } catch {
    // Job may already have ended before adoption ran.
  }
}

parentPort.on("message", (msg) => {
  try {
    if (msg.type === "table") {
      parentPort.postMessage({ id: msg.id, value: readTable() });
    } else if (msg.type === "places") {
      parentPort.postMessage({ id: msg.id, value: readPlaces(msg.pids, msg.image) });
    } else if (msg.type === "joinStarted") {
      joinStarted(msg.jobName, msg.leader);
      parentPort.postMessage({ id: msg.id, value: undefined });
    }
  } catch {
    parentPort.postMessage({ id: msg.id, value: null });
  }
});
`;

type WorkerRequestBody =
  | { type: "table" }
  | { type: "places"; pids: number[]; image: boolean }
  | { type: "joinStarted"; jobName: string; leader: number };

type WorkerRequest = WorkerRequestBody & { id: number };

type PendingItem = {
  request: WorkerRequest;
  resolve: (value: unknown) => void;
};

function resolveKoffiPath(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve("koffi");
  } catch {
    return undefined;
  }
}

/**
 * Single persistent, lazy-started worker thread for Windows FFI queries.
 * Requests run FIFO so `joinStarted` completes before any subsequent `readTable`.
 */
export class WindowsFfiWorkerClient {
  private worker: Worker | undefined;
  private nextId = 1;
  private active: PendingItem | undefined;
  private readonly queue: PendingItem[] = [];

  private ensureWorker(): Worker | undefined {
    if (this.worker) return this.worker;
    const koffiPath = resolveKoffiPath();
    if (!koffiPath) return undefined;
    try {
      const worker = new Worker(WINDOWS_FFI_WORKER_SOURCE, {
        eval: true,
        workerData: { koffiPath, constants: WORKER_CONSTANTS },
      });
      worker.unref();
      worker.on("message", (reply: { id: number; value: unknown }) => {
        if (!this.active || this.active.request.id !== reply.id) return;
        const done = this.active;
        this.active = undefined;
        done.resolve(reply.value);
        this.pump();
      });
      const failAll = () => {
        if (this.worker === worker) this.worker = undefined;
        const current = this.active;
        this.active = undefined;
        current?.resolve(null);
        for (const item of this.queue.splice(0)) item.resolve(null);
      };
      worker.on("error", failAll);
      worker.on("exit", failAll);
      this.worker = worker;
      return worker;
    } catch {
      return undefined;
    }
  }

  private pump(): void {
    if (this.active || this.queue.length === 0) return;
    const worker = this.ensureWorker();
    if (!worker) {
      for (const item of this.queue.splice(0)) item.resolve(null);
      return;
    }
    const next = this.queue.shift();
    if (!next) return;
    this.active = next;
    worker.postMessage(next.request);
  }

  private enqueue<T>(request: WorkerRequestBody): Promise<T> {
    return new Promise<T>((resolve) => {
      const fullRequest = { ...request, id: this.nextId++ } as WorkerRequest;
      this.queue.push({ request: fullRequest, resolve: resolve as (value: unknown) => void });
      this.pump();
    });
  }

  readTable(): Promise<ProcessReading[] | null> {
    return this.enqueue<ProcessReading[] | null>({ type: "table" });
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

  joinStarted(jobName: string, leader: number): Promise<void> {
    return this.enqueue<void>({ type: "joinStarted", jobName, leader });
  }
}

export const windowsFfiWorker = new WindowsFfiWorkerClient();
