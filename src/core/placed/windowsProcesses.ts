import { basename } from "node:path";
import koffi from "koffi";
import type { ProcessReading } from "./processResources";
import { type DescendantTarget, windowsFfiWorker } from "./windowsFfiWorker";

/**
 * What Windows lists of its programs, read from the system itself rather
 * than from a program the app starts (docs/heavy-runs.md, "On Windows"):
 * each program's number, parent, birth, processor time and resident memory
 * (`NtQuerySystemInformation`), which program holds the client end of a
 * loopback connection (`GetExtendedTcpTable`), each program's working folder
 * and program file, and the Windows job objects the app makes in place of
 * the process groups a Mac or Linux shell starts (`WindowsJobs`). Only
 * numbers, times, folders and program file paths are read; no argument or
 * environment of any program is read into the app.
 *
 * Every layout here is the 64-bit one: the app runs on Intel and AMD PCs only.
 */

/** A FILETIME counts 100 ns ticks from 1601; the epoch is this many ms later. */
const FILETIME_EPOCH_MS = 11_644_473_600_000n;
const TICKS_PER_MS = 10_000n;

/** `SystemProcessInformation`, and the answer for a buffer too small for it. */
const SYSTEM_PROCESS_INFORMATION = 5;
const STATUS_INFO_LENGTH_MISMATCH = -1073741820;
/** `SYSTEM_PROCESS_INFORMATION`'s fields on 64-bit Windows. */
const SPI = {
  next: 0x00,
  createTime: 0x20,
  userTime: 0x28,
  kernelTime: 0x30,
  pid: 0x50,
  parent: 0x58,
  workingSet: 0x90,
} as const;

/** `AF_INET`, `TCP_TABLE_OWNER_PID_CONNECTIONS` and `MIB_TCP_STATE_ESTAB`. */
const AF_INET = 2;
const TCP_TABLE_OWNER_PID_CONNECTIONS = 4;
const TCP_ESTABLISHED = 5;
const NO_ERROR = 0;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** One `MIB_TCPROW_OWNER_PID`: state, local address and port, remote address and port, owner. */
const TCP_ROW_BYTES = 24;

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_SUSPEND_RESUME = 0x0800;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** `JOB_OBJECT_QUERY | JOB_OBJECT_ASSIGN_PROCESS | JOB_OBJECT_SET_ATTRIBUTES`. */
const JOB_ACCESS = 0x0004 | 0x0001 | 0x0010;
/** `JobObjectBasicProcessIdList`. */
const JOB_PROCESS_IDS = 3;

/** A Windows birth stamp: its 100 ns ticks since 1601, which the system never repeats for a number. */
export function windowsBirth(createTime: bigint): string {
  return `win:${createTime}`;
}

/**
 * The programs in a `SystemProcessInformation` answer, one row each. A
 * program's parent is the number it was started by, which Windows never
 * changes: once that parent ends, the number can name a later program, so a
 * parent born after its child, or no longer listed, is no parent (0), and
 * walking up from a program stops there, as it stops at the first process
 * on a Mac. The system idle process (0) is no program.
 */
export function processesFromSystemInformation(buffer: Buffer): ProcessReading[] | null {
  const rows: (ProcessReading & { created: bigint })[] = [];
  for (let offset = 0; offset + SPI.workingSet + 8 <= buffer.length; ) {
    const pid = Number(buffer.readBigUInt64LE(offset + SPI.pid));
    const created = buffer.readBigInt64LE(offset + SPI.createTime);
    if (pid > 0) {
      const cpu =
        buffer.readBigInt64LE(offset + SPI.userTime) +
        buffer.readBigInt64LE(offset + SPI.kernelTime);
      const row = {
        pid,
        parent: Number(buffer.readBigUInt64LE(offset + SPI.parent)),
        group: 0,
        started: windowsBirth(created),
        cpuMs: Number(cpu) / Number(TICKS_PER_MS),
        residentBytes: Number(buffer.readBigUInt64LE(offset + SPI.workingSet)),
        created,
        ...(created > 0n ? { bornMs: Number(created / TICKS_PER_MS - FILETIME_EPOCH_MS) } : {}),
      };
      if (!Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.residentBytes)) return null;
      rows.push(row);
    }
    const next = buffer.readUInt32LE(offset + SPI.next);
    if (next === 0) break;
    offset += next;
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  return rows.length
    ? rows.map(({ created, ...row }) => {
        const parent = byPid.get(row.parent);
        return !parent || parent.pid === row.pid || parent.created > created
          ? { ...row, parent: 0 }
          : row;
      })
    : null;
}

/** A loopback connection's two ends, by port: the caller's and the app's own. */
export type LoopbackPorts = { clientPort: number; serverPort: number };

/**
 * The programs holding the client end of a loopback connection, from a
 * `TCP_TABLE_OWNER_PID_CONNECTIONS` table: each row's state, its local and
 * remote IPv4 address and port (in network order) and the program that owns it.
 */
export function loopbackOwnersFromTcpTable(buffer: Buffer, ends: LoopbackPorts): number[] {
  if (buffer.length < 4) return [];
  const count = buffer.readUInt32LE(0);
  const owners = new Set<number>();
  const port = (offset: number) => buffer.readUInt16BE(offset);
  const loopback = (offset: number) =>
    buffer[offset] === 127 &&
    buffer[offset + 1] === 0 &&
    buffer[offset + 2] === 0 &&
    buffer[offset + 3] === 1;
  for (let index = 0; index < count; index++) {
    const row = 4 + index * TCP_ROW_BYTES;
    if (row + TCP_ROW_BYTES > buffer.length) break;
    if (
      buffer.readUInt32LE(row) === TCP_ESTABLISHED &&
      loopback(row + 4) &&
      port(row + 8) === ends.clientPort &&
      loopback(row + 12) &&
      port(row + 16) === ends.serverPort
    ) {
      const pid = buffer.readUInt32LE(row + 20);
      if (pid > 0) owners.add(pid);
    }
  }
  return [...owners];
}

/**
 * Each program's group from the jobs the app keeps (`lists`, each job's
 * leader with the programs in it). A job made inside another job lists in
 * both, so a program's group is the smallest job that lists it, as a
 * program in a heavy run inside a crewmate's shell is in the run's group;
 * of two jobs that list the same programs, the one made later (later in
 * `lists`) is the inner one. A program in none of them is in no group (0).
 */
export function groupsFromJobs(lists: ReadonlyMap<number, readonly number[]>): Map<number, number> {
  const groups = new Map<number, { leader: number; size: number }>();
  for (const [leader, pids] of lists)
    for (const pid of pids) {
      const before = groups.get(pid);
      if (!before || pids.length <= before.size) groups.set(pid, { leader, size: pids.length });
    }
  return new Map([...groups].map(([pid, { leader }]) => [pid, leader]));
}

/** The process numbers in a `JOBOBJECT_BASIC_PROCESS_ID_LIST`, or null when it did not fit. */
export function jobProcessIds(buffer: Buffer): number[] | null {
  const assigned = buffer.readUInt32LE(0);
  const listed = buffer.readUInt32LE(4);
  if (listed < assigned || 8 + listed * 8 > buffer.length) return null;
  return Array.from({ length: listed }, (_, index) =>
    Number(buffer.readBigUInt64LE(8 + index * 8)),
  );
}

/** The job's name: its leader's number and birth, so a later program with that number gets its own. */
export function jobName(pid: number, started: string): string {
  return `Local\\Infinitary-group-${pid}-${started.replace(/^win:/, "")}`;
}

type Handle = unknown;
type Native = {
  querySystem: (kind: number, buffer: Buffer, size: number, needed: number[]) => number;
  tcpTable: (
    buffer: Buffer | null,
    size: number[],
    order: number,
    family: number,
    kind: number,
    reserved: number,
  ) => number;
  openProcess: (access: number, inherit: number, pid: number) => Handle;
  processTimes: (
    process: Handle,
    created: Buffer,
    exited: Buffer,
    kernel: Buffer,
    user: Buffer,
  ) => number;
  closeHandle: (handle: Handle) => number;
  terminateProcess: (process: Handle, exitCode: number) => number;
  currentProcess: () => Handle;
  resumeProcess: (process: Handle) => number;
  createJob: (attributes: null, name: string) => Handle;
  openJob: (access: number, inherit: number, name: string) => Handle;
  assign: (job: Handle, process: Handle) => number;
  queryJob: (job: Handle, kind: number, info: Buffer, size: number, returned: number[]) => number;
};

let native: Native | undefined;

/** The system's own functions, loaded once and only on Windows. */
function system(): Native {
  if (native) return native;
  const ntdll = koffi.load("ntdll.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const iphlpapi = koffi.load("iphlpapi.dll");
  native = {
    querySystem: ntdll.func(
      "int32_t __stdcall NtQuerySystemInformation(int32_t kind, _Out_ void *buffer, uint32_t size, _Out_ uint32_t *needed)",
    ),
    tcpTable: iphlpapi.func(
      "uint32_t __stdcall GetExtendedTcpTable(_Out_ void *table, _Inout_ uint32_t *size, int32_t order, uint32_t family, int32_t kind, uint32_t reserved)",
    ),
    openProcess: kernel32.func(
      "void * __stdcall OpenProcess(uint32_t access, int32_t inherit, uint32_t pid)",
    ),
    processTimes: kernel32.func(
      "int32_t __stdcall GetProcessTimes(void *process, _Out_ void *created, _Out_ void *exited, _Out_ void *kernel, _Out_ void *user)",
    ),
    closeHandle: kernel32.func("int32_t __stdcall CloseHandle(void *handle)"),
    terminateProcess: kernel32.func(
      "int32_t __stdcall TerminateProcess(void *process, uint32_t exitCode)",
    ),
    // i18n-exempt: a native function signature, never shown to a person.
    currentProcess: kernel32.func("void * __stdcall GetCurrentProcess()"),
    // i18n-exempt: a native function signature, never shown to a person.
    resumeProcess: ntdll.func("int32_t __stdcall NtResumeProcess(void *process)"),
    createJob: kernel32.func(
      "void * __stdcall CreateJobObjectW(void *attributes, const char16_t *name)",
    ),
    openJob: kernel32.func(
      "void * __stdcall OpenJobObjectW(uint32_t access, int32_t inherit, const char16_t *name)",
    ),
    assign: kernel32.func("int32_t __stdcall AssignProcessToJobObject(void *job, void *process)"),
    queryJob: kernel32.func(
      "int32_t __stdcall QueryInformationJobObject(void *job, int32_t kind, _Out_ void *info, uint32_t size, _Out_ uint32_t *returned)",
    ),
  } as Native;
  return native;
}

let syncTableBuffer: Buffer | undefined;

/** The whole process table in one answer, or null when the system would not give it. */
export function readWindowsTable(): ProcessReading[] | null {
  try {
    const { querySystem } = system();
    if (!syncTableBuffer) syncTableBuffer = Buffer.alloc(512 * 1024);
    for (let attempt = 0; attempt < 8; attempt++) {
      const needed = [0];
      const status = querySystem(
        SYSTEM_PROCESS_INFORMATION,
        syncTableBuffer,
        syncTableBuffer.length,
        needed,
      );
      if (status === 0)
        return processesFromSystemInformation(
          syncTableBuffer.subarray(0, needed[0] || syncTableBuffer.length),
        );
      if (status !== STATUS_INFO_LENGTH_MISMATCH) return null;
      // The table can grow between the two calls; ask with room to spare.
      const size = Math.max(syncTableBuffer.length * 2, (needed[0] ?? 0) + 64 * 1024);
      syncTableBuffer = Buffer.alloc(size);
    }
    return null;
  } catch {
    return null;
  }
}

/** The programs holding the client end of a loopback connection, or null when unreadable. */
export function readWindowsLoopbackOwners(ends: LoopbackPorts): number[] | null {
  try {
    const { tcpTable } = system();
    let size = 64 * 1024;
    for (let attempt = 0; attempt < 8; attempt++) {
      const buffer = Buffer.alloc(size);
      const asked = [size];
      const status = tcpTable(buffer, asked, 0, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
      if (status === NO_ERROR) return loopbackOwnersFromTcpTable(buffer, ends);
      if (status !== ERROR_INSUFFICIENT_BUFFER) return null;
      size = Math.max(size * 2, (asked[0] ?? 0) + 4 * 1024);
    }
    return null;
  } catch {
    return null;
  }
}

function withProcess<T>(pid: number, access: number, read: (process: Handle) => T): T | undefined {
  const { openProcess, closeHandle } = system();
  const process = openProcess(access, 0, pid);
  if (!process) return undefined;
  try {
    return read(process);
  } finally {
    closeHandle(process);
  }
}

/** What one program of this account works in and runs: its working folder, program file, and birth. */
export type WindowsPlaces = { folder?: string; image?: string; started?: string };

/**
 * Each program's working folder and, when `image` is asked for, its
 * program file, for those this account may read; a program it may not
 * read, or one that ended, is left out. Serial, one handle at a time, so a
 * large table cannot use up handles.
 */
export function readWindowsPlaces(
  pids: readonly number[],
  { image: withImage }: { image: boolean },
): Promise<Map<number, WindowsPlaces> | null> {
  return windowsFfiWorker.readPlaces(pids, withImage);
}

/** A program's file name, as its holder's name (`node.exe`). */
export function programName(image: string): string {
  return basename(image.replace(/\\/g, "/"));
}

function birthOf(process: Handle): string | undefined {
  const created = Buffer.alloc(8);
  const ignored = Buffer.alloc(8);
  if (!system().processTimes(process, created, Buffer.alloc(8), ignored, Buffer.alloc(8)))
    return undefined;
  return windowsBirth(created.readBigInt64LE(0));
}

/** This program's own birth, as Windows keeps it, or null where it cannot be read. */
export function ownWindowsBirth(): string | null {
  try {
    return birthOf(system().currentProcess()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the program under `pid` is still the one born at `birth`: false
 * once another program holds the number, null where Windows would not open
 * it or read its birth, as for a number no program holds any more.
 */
export function windowsRunHolds(pid: number, birth: string): boolean | null {
  try {
    const native = system();
    const process = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!process) return null;
    try {
      const born = birthOf(process);
      return born === undefined ? null : born === birth;
    } finally {
      native.closeHandle(process);
    }
  } catch {
    return null;
  }
}

/**
 * Lets a suspended program go on, through a handle to the program whose
 * birth is `birth` (docs/run.md, "When the command does not answer"): the
 * handle holds that one program, so a later one that took its number is
 * never touched. `other` where the number names another program now, or
 * none; `unknown` where Windows would not open it or let it go on.
 */
export function resumeWindowsRun(pid: number, birth: string): "resumed" | "other" | "unknown" {
  try {
    const native = system();
    const process = native.openProcess(
      PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION,
      0,
      pid,
    );
    if (!process) return "unknown";
    try {
      const born = birthOf(process);
      if (born === undefined) return "unknown";
      if (born !== birth) return "other";
      return native.resumeProcess(process) === 0 ? "resumed" : "unknown";
    } finally {
      native.closeHandle(process);
    }
  } catch {
    return "unknown";
  }
}

/**
 * Ends a Windows program through a handle verified against `birth`, so a
 * replacement program that later took `pid` is never terminated.
 */
export function terminateWindowsRun(pid: number, birth: string): "sent" | "gone" | "refused" {
  try {
    const native = system();
    const process = native.openProcess(
      PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
      0,
      pid,
    );
    if (!process) return "gone";
    try {
      const born = birthOf(process);
      if (born === undefined) return "refused";
      if (born !== birth) return "gone";
      return native.terminateProcess(process, 1) !== 0 ? "sent" : "refused";
    } finally {
      native.closeHandle(process);
    }
  } catch {
    return "refused";
  }
}

/**
 * The programs the leader started before it joined its job, and theirs:
 * the app can only put a program in a job once it runs, by which time it
 * may have started one (Git Bash's launcher starts its bash at once).
 */
function descendantsFromRows(
  leader: number,
  leaderStarted: string,
  rows: readonly ProcessReading[],
): DescendantTarget[] {
  const leaderRow = rows.find((row) => row.pid === leader);
  if (leaderRow && leaderRow.started !== leaderStarted) return [];
  const children = new Map<number, ProcessReading[]>();
  for (const row of rows) {
    const list = children.get(row.parent);
    if (list) list.push(row);
    else children.set(row.parent, [row]);
  }
  const pending = [...(children.get(leader) ?? [])];
  const seen = new Set<number>([leader]);
  const targets: DescendantTarget[] = [];
  for (let row = pending.pop(); row !== undefined; row = pending.pop()) {
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (row.started) targets.push({ pid: row.pid, started: row.started });
    pending.push(...(children.get(row.pid) ?? []));
  }
  return targets;
}

function jobMembers(job: Handle): number[] | null {
  const { queryJob } = system();
  let room = 64;
  for (let attempt = 0; attempt < 8; attempt++) {
    const buffer = Buffer.alloc(8 + room * 8);
    const answered = queryJob(job, JOB_PROCESS_IDS, buffer, buffer.length, [0]) !== 0;
    const ids = jobProcessIds(buffer);
    if (answered && ids) return ids;
    // Too small a list still says how many programs are in the job; any other failure says nothing.
    if (!answered && buffer.readUInt32LE(0) === 0) return null;
    room = Math.max(room * 2, buffer.readUInt32LE(0) + 16);
  }
  return null;
}

/**
 * The Windows job objects the app makes in place of process groups: one for
 * each crewmate shell, each Claude crewmate's command and each heavy run,
 * led by the program the app put in it first. Every program a program in a
 * job starts is in the job too, after the program that started it ends; no
 * program in it may leave, since Git Bash's programs leave every job that
 * lets them. A job is named after its leader's number and birth (`jobName`),
 * so the app finds a heavy run's job again after it restarts (`adopt`). A
 * job sets no limit: nothing in it is slowed, capped or ended for being in it.
 */
export class WindowsJobs {
  private readonly jobs = new Map<number, { handle: Handle; started: string }>();

  /**
   * Make the program lead a job of its own, when it still has the birth the
   * app read (`started`; absent, whatever birth it has): every program it
   * starts from now on is in its group. The answer is the leader's birth,
   * or undefined when the app cannot reach it, it has ended, or a job the app
   * keeps under its number still holds a program.
   */
  async lead(
    pid: number,
    started?: string,
    rows?: readonly ProcessReading[],
  ): Promise<string | undefined> {
    const held = this.jobs.get(pid);
    if (held && held.started === started) return started;
    let name: string | undefined;
    let birth: string | undefined;
    try {
      const { createJob, assign, closeHandle } = system();
      birth = withProcess(
        pid,
        PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
        (process) => {
          const born = birthOf(process);
          if (!born || (started !== undefined && born !== started)) return undefined;
          if (held?.started === born) return born;
          // Windows may give an ended leader's number to a new program while
          // its job still holds a program; that job keeps its group, and the
          // new program leads none.
          if (held && jobMembers(held.handle)?.length !== 0) return undefined;
          name = jobName(pid, born);
          const job = createJob(null, name);
          if (!job) return undefined;
          // The job sets no rule, not even leaving on request: Git Bash's
          // programs leave every job that allows it, which would let a
          // program a shell left running escape its group.
          if (!assign(job, process)) {
            closeHandle(job);
            return undefined;
          }
          if (held) closeHandle(held.handle);
          // Kept in the order made, which `groupsFromJobs` reads for nesting.
          this.jobs.delete(pid);
          this.jobs.set(pid, { handle: job, started: born });
          return born;
        },
      );
    } catch {
      return undefined;
    }
    if (!birth) return undefined;
    if (name) {
      const targets = rows ? descendantsFromRows(pid, birth, rows) : undefined;
      if (!targets || targets.length > 0) {
        await windowsFfiWorker.joinStarted(name, pid, birth, targets);
      }
    }
    return birth;
  }

  /** Find a job the app made before it restarted, while a program is still in it. */
  adopt(pid: number, started: string): boolean {
    if (this.jobs.get(pid)?.started === started) return true;
    try {
      const job = system().openJob(JOB_ACCESS, 0, jobName(pid, started));
      if (!job) return false;
      this.jobs.set(pid, { handle: job, started });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Each kept job's programs, by its leader. A job no program is in any
   * more has ended, and is let go. Null when a job could not be read.
   */
  members(): Map<number, number[]> | null {
    const lists = new Map<number, number[]>();
    try {
      for (const [leader, { handle }] of [...this.jobs]) {
        const pids = jobMembers(handle);
        if (!pids) return null;
        if (pids.length === 0) {
          system().closeHandle(handle);
          this.jobs.delete(leader);
        } else lists.set(leader, pids);
      }
    } catch {
      return null;
    }
    return lists;
  }

  /** The birth of the program the app made lead the job kept under `pid`. */
  started(pid: number): string | undefined {
    return this.jobs.get(pid)?.started;
  }

  exists(pid: number): boolean {
    const held = this.jobs.get(pid);
    if (!held) return false;
    try {
      const pids = jobMembers(held.handle);
      return pids === null || pids.length > 0;
    } catch {
      return true;
    }
  }
}

/** One set of jobs in each app process, read by every process-table reading. */
export const windowsJobs = new WindowsJobs();

export async function readWindowsProcesses(
  jobs: WindowsJobs = windowsJobs,
): Promise<ProcessReading[] | null> {
  // Run table read on the worker first so any queued `joinStarted` finishes before `jobs.members()`.
  const raw = await windowsFfiWorker.readRawTable();
  const rows = raw ? processesFromSystemInformation(raw) : null;
  const lists = jobs.members();
  if (!rows || !lists) return null;
  const groups = groupsFromJobs(lists);
  for (const row of rows) {
    row.group = groups.get(row.pid) ?? 0;
    const started = row.group ? jobs.started(row.group) : undefined;
    if (started) row.groupStarted = started;
  }
  return rows;
}
