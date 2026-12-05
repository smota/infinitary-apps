import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResourceObservation } from "@shared/resources";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel } from "../axi/channel";
import { claudeClientSpawn } from "../claude/claudeClientProcess";
import { withCrewShell } from "../claude/claudeCrewShell";
import { hostEnv } from "../hostEnv";
import { JobManager } from "../jobs/jobManager";
import { windowsBash } from "../pi/windowsBash";
import { findWindowsGit, windowsGit } from "../windowsGit";
import { forkChildProcess } from "../sql/forkChildProcess";
import { placedLeftovers } from "../tasks/leftoverPrograms";
import { endHolder, findFolderHolders } from "./folderHolders";
import { JOURNAL_FILE, LoadLine } from "./loadLine";
import { loopbackCaller } from "./loopbackCaller";
import { descendsFrom, readProcesses } from "./processResources";
import { ShellGroups } from "./shellGroups";
import {
  readWindowsLoopbackOwners,
  readWindowsPlaces,
  readWindowsTable,
  terminateWindowsRun,
  WindowsJobs,
  windowsJobs,
  windowsRunHolds,
} from "./windowsProcesses";
import { WINDOWS_FFI_WORKER_SOURCE, WORKER_CONSTANTS } from "./windowsFfiSource";
import {
  createNodeProcessSpawner,
  WINDOWS_FFI_NODE_BOOTSTRAP,
  WindowsFfiWorkerClient,
  windowsFfiWorker,
} from "./windowsFfiWorker";
import { readWorkingFolders } from "./workingFolders";

// Each case starts two or three Node programs and reads the table a few times.
vi.setConfig({ testTimeout: 60_000 });

/**
 * INF-4243 piece 2: one Windows reading of programs serves the crew command
 * check, heavy runs and leftover-program stops. Fixture: real Node programs
 * this test starts, a real loopback connection, a real Git Bash shell through
 * the production JobManager, and the system's own table, connections and
 * jobs. Failure: a wrong field offset, a parent the system reused, a job that
 * loses what its leader started, a lost working folder or a holder not ended
 * fails at the reading itself. Windows only: other systems read ps, lsof and /proc.
 */
const windows = process.platform === "win32";
const AXI_BIN = resolve(__dirname, "../../../resources/axi-bin");

const children: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const server of servers.splice(0)) server.close();
});

/** A Node program that prints its first line once ready and runs until its input ends. */
function start(source: string, cwd?: string): { child: ChildProcess; first: Promise<string> } {
  const child = spawn(process.execPath, ["-e", source], {
    ...(cwd ? { cwd } : {}),
    env: hostEnv(),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  const first = new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdout?.on("data", (chunk) => {
      text += chunk.toString();
      const end = text.indexOf("\n");
      if (end >= 0) resolve(text.slice(0, end).trim());
    });
    child.once("exit", (code) => reject(new Error(`exited ${code} before it was ready`)));
  });
  return { child, first };
}

/** A loopback server that answers each connection's two ports. */
async function listen(
  onConnection?: (socket: Socket) => void,
): Promise<{ port: number; next: () => Promise<Socket>; close: () => void }> {
  const sockets: Socket[] = [];
  const waiting: ((socket: Socket) => void)[] = [];
  const server = createServer((socket) => {
    // A client this test ends resets its connection; that is not a failure.
    socket.on("error", () => {});
    onConnection?.(socket);
    const wake = waiting.shift();
    if (wake) wake(socket);
    else sockets.push(socket);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    next: () => {
      const ready = sockets.shift();
      return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
    },
    close: () => {
      server.close();
    },
  };
}

/** Closes an owner listener, ends connected fixture sockets, and returns whether all drained within the bound. */
async function closeOwnerSockets(
  server: { close: () => void },
  sockets: Set<Socket>,
  timeoutMs = 2_000,
): Promise<boolean> {
  server.close();
  for (const socket of sockets) socket.end();
  const deadline = Date.now() + timeoutMs;
  while (sockets.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const drained = sockets.size === 0;
  for (const socket of sockets) socket.destroy();
  return drained;
}

const HOLD = "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));";
const connect = (port: number) =>
  `const s=require('node:net').connect(${port},'127.0.0.1',()=>console.log(process.pid));s.on('close',()=>process.exit(0));s.on('error',()=>process.exit(0));`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

type DetachedStopReceipt = {
  pid?: number;
  started?: string;
  error?: string;
  label?: string;
  alreadyStopped?: boolean;
};

const koffiPathForScripts = createRequire(import.meta.url).resolve("koffi").replace(/\\/g, "/");
const birthOfPidJs = `const _k=require(${JSON.stringify(koffiPathForScripts)}).load('kernel32.dll');const _OP=_k.func('void* __stdcall OpenProcess(uint32_t a,int32_t i,uint32_t p)');const _PT=_k.func('int32_t __stdcall GetProcessTimes(void* p,_Out_ void* c,_Out_ void* e,_Out_ void* k,_Out_ void* u)');const _CH=_k.func('int32_t __stdcall CloseHandle(void* h)');const birthOfPid=(p)=>{const h=_OP(0x1000,0,p);if(!h)return '';try{const c=Buffer.alloc(8),z=Buffer.alloc(8);return _PT(h,c,z,z,z)?'win:'+c.readBigInt64LE(0).toString():'';}finally{_CH(h);}};`;

/** Returns true only when `pid` at `birth` is confirmed ended/reused, or `pid` no longer exists (ESRCH). */
function isBirthStopped(pid: number, birth: string): boolean {
  const holds = windowsRunHolds(pid, birth);
  if (holds === false) return true;
  if (holds === true) return false;
  return !alive(pid);
}

/** Waits up to `timeoutMs` for `proc` to exit cleanly or reject if it hangs or fails to spawn. */
function awaitExitBounded(
  proc: ChildProcess,
  label: string,
  timeoutMs = 15_000,
): Promise<number | null> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(proc.exitCode);
  }
  return new Promise<number | null>((resolve, reject) => {
    let settled = false;
    let spawned = typeof proc.pid === "number" && proc.pid > 0;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`${label} exit timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    proc.once("spawn", () => {
      spawned = true;
    });
    proc.once("error", (err) => {
      if (!settled && !spawned) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    proc.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(code);
      }
    });
  });
}

/** Captures a child's buffered `spawn:`/`error:` stdout receipt through stream closure. */
function captureSpawnReceipt(proc: ChildProcess): {
  receipt: () => { pid: number; started: string; error: string };
  done: Promise<void>;
} {
  let pid = 0;
  let started = "";
  let error = "";
  let buf = "";
  const parseLine = (raw: string) => {
    const line = raw.trim();
    if (line.startsWith("spawn:")) {
      const parts = line.slice(6).split(" ");
      pid = Number(parts[0]);
      if (parts[1]) started = parts[1];
    } else if (line.startsWith("error:")) {
      error = line.slice(6);
    }
  };
  const done = new Promise<void>((resolve) => {
    if (!proc.stdout) {
      resolve();
      return;
    }
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) parseLine(line);
    });
    proc.stdout.once("end", () => {
      if (buf.trim().length > 0) parseLine(buf);
      buf = "";
      resolve();
    });
    proc.stdout.once("close", () => resolve());
  });
  return { receipt: () => ({ pid, started, error }), done };
}

/** Retires `proc` if still running and drains `capture` within `timeoutMs`. */
async function retireAndDrainLauncher(
  proc: ChildProcess,
  capture: { done: Promise<void> },
  label: string,
  timeoutMs = 2_000,
): Promise<{ exited: boolean; drained: boolean }> {
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill();
    } catch {}
  }
  const exited = await awaitExitBounded(proc, label, timeoutMs)
    .then(() => true)
    .catch(() => false);
  const drained = await Promise.race([
    capture.done.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
  return { exited, drained };
}

/** Confirms a detached fixture stopped by birth-verified liveness or recorded a launch failure. */
async function awaitDetachedStop(receipt: DetachedStopReceipt, timeoutMs = 10_000): Promise<void> {
  const label = receipt.label ?? "detached fixture";
  const pid = receipt.pid ?? 0;
  if (pid <= 0) {
    if (!receipt.error) {
      throw new Error(`${label} neither launched nor recorded a launch error`);
    }
    return;
  }
  if (!receipt.started) {
    throw new Error(`${label} (${pid}) missing birth stamp for exact-exit check`);
  }
  if (!receipt.alreadyStopped && windowsRunHolds(pid, receipt.started) === true) {
    const outcome = terminateWindowsRun(pid, receipt.started);
    if (outcome === "refused") {
      throw new Error(`${label} stop refused for pid ${pid}`);
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !isBirthStopped(pid, receipt.started)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!isBirthStopped(pid, receipt.started)) {
    throw new Error(`${label} (${pid}) still holds or is unreadable after ${timeoutMs}ms`);
  }
}

/** A Node program, `probe.js`, that writes whether it has a console window a person could see, then runs on. */
function writeProbe(dir: string, ownerPort?: number): void {
  const koffi = koffiPathForScripts;
  writeFileSync(
    join(dir, "probe.js"),
    `${ownerPort ? `const os=require('node:net').connect(${ownerPort},'127.0.0.1');os.on('close',()=>process.exit(0));os.on('error',()=>process.exit(0));\n` : ""}const k=require(${JSON.stringify(koffi)});
const k32=k.load('kernel32.dll');
const GetConsoleWindow=k32.func('void* __stdcall GetConsoleWindow()');
const GetCurrentProcess=k32.func('void* __stdcall GetCurrentProcess()');
const GetProcessTimes=k32.func('int32_t __stdcall GetProcessTimes(void* p,_Out_ void* c,_Out_ void* e,_Out_ void* k,_Out_ void* u)');
const IsWindowVisible=k.load('user32.dll').func('int __stdcall IsWindowVisible(void* window)');
const window=GetConsoleWindow();
const c=Buffer.alloc(8);
if(!GetProcessTimes(GetCurrentProcess(),c,Buffer.alloc(8),Buffer.alloc(8),Buffer.alloc(8))) throw new Error('GetProcessTimes failed');
const started='win:'+c.readBigInt64LE(0).toString();
require('node:fs').writeFileSync(process.argv[2]+'.spawn', JSON.stringify({pid:process.pid, started}));
require('node:fs').writeFileSync(process.argv[2], JSON.stringify({pid:process.pid, started, visible: window ? IsWindowVisible(window)!==0 : false}));
setInterval(()=>{},1000);
`,
  );
}

/**
 * A stand-in for the app, built the way the app builds its code (one file,
 * its imports inlined, the native koffi left to Node): it runs the command
 * its first argument names in the folder its second names through the real
 * JobManager, prints the outcome and exits.
 */
async function bundleStandInApp(dir: string): Promise<string> {
  const root = resolve(__dirname, "../../..");
  const entry = join(dir, "standInApp.ts");
  const preGrandScript = join(dir, "preGrand.js");
  const koffiForStandIn = createRequire(import.meta.url).resolve("koffi").replace(/\\/g, "/");
  writeFileSync(
    preGrandScript,
    `const net = require("node:net");
const koffi = require(${JSON.stringify(koffiForStandIn)});
const k32 = koffi.load("kernel32.dll");
const getCurrentProcess = k32.func("void* __stdcall GetCurrentProcess()");
const getProcessTimes = k32.func("int32_t __stdcall GetProcessTimes(void* p, _Out_ void* c, _Out_ void* e, _Out_ void* k, _Out_ void* u)");
const ownerPort = Number(process.argv[2] || 0);
if (ownerPort > 0) {
  const s = net.connect(ownerPort, "127.0.0.1");
  s.on("close", () => process.exit(0));
  s.on("error", () => process.exit(0));
}
const cb = Buffer.alloc(8);
if (!getProcessTimes(getCurrentProcess(), cb, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) process.exit(1);
console.log(process.pid + " win:" + cb.readBigInt64LE(0).toString());
setInterval(() => {}, 1000);
`,
  );
  writeFileSync(
    entry,
    `import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { JobManager } from ${JSON.stringify(resolve(__dirname, "../jobs/jobManager.ts"))};
import { readProcesses } from ${JSON.stringify(resolve(__dirname, "./processResources.ts"))};
import { windowsFfiWorker } from ${JSON.stringify(resolve(__dirname, "./windowsFfiWorker.ts"))};
import { terminateWindowsRun, WindowsJobs, windowsJobs, windowsRunHolds } from ${JSON.stringify(resolve(__dirname, "./windowsProcesses.ts"))};
const jobs = new JobManager({ onExit: () => {} });
const outcome = await jobs.run({ ownerId: "task", command: process.argv[2] ?? "", cwd: process.argv[3] ?? "." });
const jobsCount = windowsJobs.members()?.size ?? 0;
const table = await readProcesses();
const preGrandScript = ${JSON.stringify(preGrandScript)};
let adoptedGrandchild = false;
const ownerSockets = new Set();
const ownerServer = createServer((socket) => {
  ownerSockets.add(socket);
  socket.on("error", () => {});
  socket.on("close", () => ownerSockets.delete(socket));
});
await new Promise((res) => ownerServer.listen(0, "127.0.0.1", res));
const ownerAddr = ownerServer.address();
const ownerPort = typeof ownerAddr === "object" && ownerAddr ? ownerAddr.port : 0;
const preChild = spawn(process.execPath, ["-e", ${JSON.stringify(birthOfPidJs)} + "const c=require('node:child_process').spawn(process.execPath,[" + JSON.stringify(preGrandScript) + "," + JSON.stringify(String(ownerPort)) + "],{detached:true,stdio:['ignore','pipe','ignore'],windowsHide:true});c.once('spawn',()=>console.log('spawn:'+c.pid+' '+birthOfPid(c.pid)));c.once('error',(e)=>console.log('error:'+e.message));let b='';c.stdout.on('data',d=>{b+=d.toString();if(b.includes(String.fromCharCode(10))){console.log(b.trim());c.stdout.destroy();}});process.stdin.resume();process.stdin.on('end',()=>process.exit(0));"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
let preChildError;
let preChildSpawned = false;
let preChildExited = false;
let preChildStdoutDone = false;
const waitPreChildExit = () => new Promise((res) => {
  if (preChildExited || preChild.exitCode !== null || preChild.signalCode !== null) return res(true);
  const t = setTimeout(() => res(false), 2000);
  preChild.once("exit", () => { preChildExited = true; clearTimeout(t); res(true); });
});
const waitPreChildStdout = () => new Promise((res) => {
  if (preChildStdoutDone || !preChild.stdout || preChild.stdout.destroyed) return res(true);
  const t = setTimeout(() => res(false), 2000);
  const finish = () => { preChildStdoutDone = true; clearTimeout(t); res(true); };
  preChild.stdout.once("end", finish);
  preChild.stdout.once("close", finish);
});
preChild.once("spawn", () => { preChildSpawned = true; });
preChild.once("exit", () => { preChildExited = true; });
preChild.on("error", (err) => { preChildError = err; });
let preGrand = 0;
let preGrandStarted = "";
let preGrandLaunchError = "";
try {
  const preLine = await new Promise((res, rej) => {
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; rej(new Error("standInApp preGrand readiness timed out")); }
    }, 10000);
    preChild.once("error", (err) => {
      preChildError = err;
      if (!settled) { settled = true; clearTimeout(timer); rej(err); }
    });
    preChild.stdout.on("data", (d) => {
      out += d.toString();
      const lines = out.split(/\\r?\\n/);
      out = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith("spawn:")) {
          const parts = line.slice(6).split(" ");
          preGrand = Number(parts[0]);
          if (parts[1] && !preGrandStarted) preGrandStarted = parts[1];
        } else if (line.startsWith("error:")) {
          preGrandLaunchError = line.slice(6);
          if (!settled) { settled = true; clearTimeout(timer); rej(new Error("preGrand launch failed: " + preGrandLaunchError)); }
        } else if (line.length > 0 && !settled) {
          settled = true; clearTimeout(timer); res(line); return;
        }
      }
    });
    preChild.once("exit", (c) => {
      if (!settled) { settled = true; clearTimeout(timer); rej(new Error("preChild exited " + c)); }
    });
  });
  const [prePidStr, preBirth] = preLine.split(" ");
  preGrand = Number(prePidStr);
  preGrandStarted = preBirth ?? preGrandStarted;
  const preStarted = await windowsJobs.lead(preChild.pid);
  preChild.stdin.end();
  await waitPreChildExit();
  if (preChild.exitCode === null && preChild.signalCode === null) {
    throw new Error("standInApp preChild failed to retire");
  }
  const checkJobs = new WindowsJobs();
  adoptedGrandchild = Boolean(preStarted && checkJobs.adopt(preChild.pid, preStarted) && checkJobs.members()?.get(preChild.pid)?.includes(preGrand));
} finally {
  let stopRefused = false;
  let preStdoutDrained = false;
  try {
    try { preChild.kill(); } catch {}
    const [, drained] = await Promise.all([waitPreChildExit(), waitPreChildStdout()]);
    preStdoutDrained = Boolean(drained);
    if (preGrand > 0) {
      if (!preGrandStarted) throw new Error("standInApp preGrand missing birth stamp");
      const birthStopped = (p, b) => {
        const h = windowsRunHolds(p, b);
        if (h === false) return true;
        if (h === true) return false;
        try { process.kill(p, 0); return false; } catch (e) { return e && e.code === "ESRCH"; }
      };
      if (!birthStopped(preGrand, preGrandStarted)) {
        if (windowsRunHolds(preGrand, preGrandStarted) === true && terminateWindowsRun(preGrand, preGrandStarted) === "refused") {
          stopRefused = true;
        } else {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline && !birthStopped(preGrand, preGrandStarted)) {
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!birthStopped(preGrand, preGrandStarted)) stopRefused = true;
        }
      }
    }
  } finally {
    for (const socket of ownerSockets) socket.destroy();
    ownerServer.close();
  }
  if (!(!preChildSpawned && preChildError) && preChild.exitCode === null && preChild.signalCode === null) {
    throw new Error("standInApp preChild failed to retire");
  }
  if (!preStdoutDrained) throw new Error("standInApp preChild stdout failed to drain");
  if (stopRefused) throw new Error("standInApp failed to terminate preGrand");
  if (preGrand === 0 && !preGrandLaunchError) {
    throw new Error("standInApp preGrand launch state was never reported");
  }
}
console.log(JSON.stringify({
  outcome,
  jobs: jobsCount,
  workerTableCount: table?.length ?? 0,
  workerNativeAttempts: windowsFfiWorker.tableStats()?.nativeAttempts ?? 0,
  adoptedGrandchild,
}));
process.exit(0);
`,
  );
  const outDir = join(dir, "app");
  await build({
    configFile: false,
    logLevel: "silent",
    root,
    resolve: {
      alias: { "@core": resolve(root, "src/core"), "@shared": resolve(root, "src/shared") },
    },
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: entry,
      outDir,
      emptyOutDir: false,
      minify: false,
      target: "node24",
      rollupOptions: {
        external: ["koffi"],
        output: {
          format: "es",
          entryFileNames: "standInApp.mjs",
          paths: { koffi: pathToFileURL(createRequire(import.meta.url).resolve("koffi")).href },
        },
      },
    },
  });
  return join(outDir, "standInApp.mjs");
}

describe.skipIf(!windows)("the Windows reading of programs", () => {
  it("reads a program's number, parent, birth, processor time and memory", async () => {
    const before = Date.now();
    const { child, first } = start(
      `const mark=()=>{const u=process.cpuUsage();return u.user+u.system};while(mark()<150000){}const u=process.cpuUsage();console.log(process.pid+' '+Math.floor((u.user+u.system)/1000));${HOLD}`,
    );
    // The program's own count of the processor time it used is the work mark.
    const [pid, usedMs] = (await first).split(" ").map(Number);
    expect(pid).toBe(child.pid);
    const after = Date.now();
    const rows = await readProcesses();
    const row = rows?.find((candidate) => candidate.pid === child.pid);
    console.info("Windows table row", JSON.stringify({ count: rows?.length, row }));
    expect(row?.parent).toBe(process.pid);
    expect(row?.started).toMatch(/^win:\d+$/);
    expect(row?.bornMs).toBeGreaterThanOrEqual(before - 1);
    expect(row?.bornMs).toBeLessThanOrEqual(after);
    expect(usedMs).toBeGreaterThanOrEqual(150);
    expect(row?.cpuMs).toBeGreaterThanOrEqual(usedMs ?? Number.POSITIVE_INFINITY);
    expect(row?.residentBytes).toBeGreaterThan(0);
    expect(rows?.find((candidate) => candidate.pid === process.pid)).toBeDefined();
  });

  it("reads a parent that ended as no parent, so its old number names nothing", async () => {
    const { child, first } = start(
      `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});console.log(c.pid);c.unref();setTimeout(()=>process.exit(0),100);`,
    );
    const grandchild = Number(await first);
    await once(child, "exit");
    try {
      const rows = (await readProcesses()) ?? [];
      const byPid = new Map(rows.map((row) => [row.pid, row]));
      expect(byPid.get(grandchild)?.parent).toBe(0);
      expect(descendsFrom(grandchild, process.pid, byPid)).toBe(false);
    } finally {
      process.kill(grandchild);
    }
  });

  it("names the program holding the client end of a loopback connection", async () => {
    const server = await listen();
    const { child, first } = start(connect(server.port) + HOLD);
    expect(Number(await first)).toBe(child.pid);
    const socket = await server.next();
    const ends = { clientPort: socket.remotePort ?? 0, serverPort: socket.localPort ?? 0 };
    expect(readWindowsLoopbackOwners(ends)).toEqual([child.pid]);
    // This test started it, so it is the crew's; read as another app's, it is not.
    expect(await loopbackCaller(ends)).toEqual({ status: "checked", crew: true });
    expect(await loopbackCaller(ends, { appPid: child.pid ?? 0 })).toEqual({
      status: "checked",
      crew: false,
    });
  });

  it("keeps what a job's leader started in its group after the leader ends", async () => {
    const server = await listen();
    const { child, first } = start(
      `process.stdin.once('data',()=>{const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(`${connect(server.port)}setInterval(()=>{},1000)`)}],{detached:true,stdio:['ignore','pipe','ignore'],windowsHide:true});c.stdout.once('data',d=>{process.stdout.write(d);process.exit(0)})});console.log('ready')`,
    );
    expect(await first).toBe("ready");
    const leader = child.pid ?? 0;
    const started = await windowsJobs.lead(leader);
    expect(started).toMatch(/^win:\d+$/);
    const grandchildPid = new Promise<number>((resolve) =>
      child.stdout?.on("data", (chunk) => {
        const pid = Number(chunk.toString().trim());
        if (pid > 0) resolve(pid);
      }),
    );
    child.stdin?.write("go\n");
    const grandchild = await grandchildPid;
    await once(child, "exit");
    try {
      const socket = await server.next();
      const ends = { clientPort: socket.remotePort ?? 0, serverPort: socket.localPort ?? 0 };
      const rows = (await readProcesses()) ?? [];
      const row = rows.find((candidate) => candidate.pid === grandchild);
      expect(row).toMatchObject({ parent: 0, group: leader });
      // Started outside every tree this app reads: only its shell's group makes it the crew's.
      const shells = new ShellGroups();
      expect(
        await loopbackCaller(ends, { appPid: 4, shells: (group) => shells.of(group) }),
      ).toEqual({ status: "checked", crew: false });
      shells.add(leader, "task", started);
      expect(
        await loopbackCaller(ends, { appPid: 4, shells: (group) => shells.of(group) }),
      ).toEqual({ status: "checked", crew: true });
      // The app finds the job again by name after a restart.
      const restarted = new WindowsJobs();
      expect(restarted.adopt(leader, started ?? "")).toBe(true);
      expect(restarted.members()?.get(leader)).toEqual([grandchild]);
      expect(restarted.exists(leader)).toBe(true);
    } finally {
      process.kill(grandchild);
    }
    await expect.poll(() => windowsJobs.exists(leader)).toBe(false);
  });

  it("adopts a descendant already running before lead() is called", async () => {
    const sockets = new Set<Socket>();
    const server = await listen((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    const koffiPath = createRequire(import.meta.url).resolve("koffi").replace(/\\/g, "/");
    const { child } = start(
      `${birthOfPidJs}const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(`${connect(server.port)}const k=require(${JSON.stringify(koffiPath)}).load('kernel32.dll');const c=Buffer.alloc(8);if(!k.func('int32_t __stdcall GetProcessTimes(void* p,_Out_ void* c,_Out_ void* e,_Out_ void* k,_Out_ void* u)')(k.func('void* __stdcall GetCurrentProcess()')(),c,Buffer.alloc(8),Buffer.alloc(8),Buffer.alloc(8)))process.exit(1);console.log(process.pid+' win:'+c.readBigInt64LE(0).toString());setInterval(()=>{},1000)`)}],{detached:true,stdio:['ignore','pipe','ignore'],windowsHide:true});c.once('spawn',()=>console.log('spawn:'+c.pid+' '+birthOfPid(c.pid)));c.once('error',(e)=>console.log('error:'+e.message));let b='';c.stdout.on('data',d=>{b+=d.toString();if(b.includes(String.fromCharCode(10))){console.log(b.trim());c.stdout.destroy();}});process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`,
    );
    let leaderSpawned = false;
    let leaderError: Error | undefined;
    let leaderExited = false;
    let leaderStdoutDone = false;
    child.once("spawn", () => {
      leaderSpawned = true;
    });
    child.once("exit", () => {
      leaderExited = true;
    });
    child.on("error", (err) => {
      leaderError = err;
    });
    const waitLeaderStdout = (timeoutMs = 2_000) =>
      new Promise<boolean>((resolve) => {
        if (leaderStdoutDone || !child.stdout || child.stdout.destroyed) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), timeoutMs);
        const finish = () => {
          leaderStdoutDone = true;
          clearTimeout(timer);
          resolve(true);
        };
        child.stdout.once("end", finish);
        child.stdout.once("close", finish);
      });
    const waitLeaderExit = (timeoutMs = 2_000) =>
      new Promise<boolean>((resolve) => {
        if (leaderExited || child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), timeoutMs);
        child.once("exit", () => {
          leaderExited = true;
          clearTimeout(timer);
          resolve(true);
        });
      });
    const leader = child.pid ?? 0;
    const restarted = new WindowsJobs();
    let spawnedGrandPid = 0;
    let spawnedGrandBirth = "";
    let grandLaunchError = "";
    let grandchild = 0;
    let grandchildBirth = "";
    let started: string | undefined;
    let stopOutcome: ReturnType<typeof terminateWindowsRun> | undefined;
    let grandStillHolds: boolean | null = null;
    const readyLine = new Promise<string>((resolve, reject) => {
      let buf = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("adoption fixture readiness timed out"));
        }
      }, 15_000);
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`adoption leader exited ${code} before readiness`));
        }
      });
      child.stdout?.on("data", (d) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (line.startsWith("spawn:")) {
            const parts = line.slice(6).split(" ");
            spawnedGrandPid = Number(parts[0]);
            if (parts[1]) spawnedGrandBirth = parts[1];
          } else if (line.startsWith("error:")) {
            grandLaunchError = line.slice(6);
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`adoption grandchild failed to launch: ${grandLaunchError}`));
            }
          } else if (line.length > 0 && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(line);
          }
        }
      });
    });
    try {
      const [grandRaw, grandBirth] = (await readyLine).split(" ");
      grandchild = Number(grandRaw);
      grandchildBirth = grandBirth ?? "";
      expect(grandchild).toBeGreaterThan(0);
      expect(grandchildBirth).toMatch(/^win:\d+$/);
      started = await windowsJobs.lead(leader);
      expect(started).toMatch(/^win:\d+$/);
      child.stdin?.end();
      expect(await waitLeaderExit()).toBe(true);
      expect(restarted.adopt(leader, started ?? "")).toBe(true);
      expect(restarted.members()?.get(leader)).toEqual([grandchild]);
    } finally {
      let ownerDrained = true;
      let leaderTimedOut = false;
      let leaderStdoutDrained = true;
      try {
        if (grandchild > 0 && grandchildBirth) {
          stopOutcome = terminateWindowsRun(grandchild, grandchildBirth);
          await awaitDetachedStop({
            pid: grandchild,
            started: grandchildBirth,
            label: "adoption grandchild",
            alreadyStopped: true,
          });
          grandStillHolds = !isBirthStopped(grandchild, grandchildBirth);
        }
      } finally {
        try {
          if (!(!leaderSpawned && leaderError) && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill();
            } catch {}
          }
          leaderTimedOut = !(await waitLeaderExit());
          leaderStdoutDrained = await waitLeaderStdout();
          ownerDrained = await closeOwnerSockets(server, sockets);
          if (!grandchildBirth) {
            await awaitDetachedStop({
              pid: spawnedGrandPid,
              started: spawnedGrandBirth,
              error: grandLaunchError,
              label: "adoption grandchild spawn",
            });
          }
        } finally {
          try {
            if (!(!leaderSpawned && leaderError) && child.exitCode === null && child.signalCode === null) {
              try {
                child.kill();
              } catch {}
              leaderTimedOut = !(await waitLeaderExit());
            }
          } finally {
            await expect
              .poll(
                () => {
                  const firstMembers = windowsJobs.members();
                  const secondMembers = restarted.members();
                  return (
                    firstMembers !== null &&
                    secondMembers !== null &&
                    !firstMembers.has(leader) &&
                    !secondMembers.has(leader)
                  );
                },
                { timeout: 10_000 },
              )
              .toBe(true);
          }
        }
      }
      expect(ownerDrained).toBe(true);
      expect(leaderTimedOut).toBe(false);
      expect(leaderStdoutDrained).toBe(true);
      if (stopOutcome !== undefined) {
        expect(["sent", "gone"]).toContain(stopOutcome);
        expect(grandStillHolds).toBe(false);
      }
    }
    expect(new WindowsJobs().adopt(leader, started ?? "")).toBe(false);
  });

  it("refuses the crew a program its Git Bash shell left running after the shell ended", async () => {
    const bash = windowsBash();
    expect(bash).toBeDefined();
    const dir = scratchDir("infinitary-windows-crew-");
    const server = await listen();
    const program = join(dir, "left.js");
    writeFileSync(program, `${connect(server.port)}setInterval(()=>{},1000);`);
    const shells = new ShellGroups();
    const exits: number[] = [];
    const jobs = new JobManager({
      onExit: (exit) => exits.push(exit.exitCode ?? -1),
      shellGroups: shells,
    });
    const node = process.execPath.replace(/\\/g, "/");
    const outcome = await jobs.run({
      ownerId: "task",
      command: `"${node}" "${program.replace(/\\/g, "/")}" > /dev/null 2>&1 & echo started`,
      cwd: dir,
    });
    expect(outcome).toMatchObject({ kind: "done", exitCode: 0 });
    const socket = await server.next();
    const ends = { clientPort: socket.remotePort ?? 0, serverPort: socket.localPort ?? 0 };
    const [left] = readWindowsLoopbackOwners(ends) ?? [];
    try {
      const rows = (await readProcesses()) ?? [];
      const row = rows.find((candidate) => candidate.pid === left);
      console.info("Program a shell left", JSON.stringify(row));
      expect(row?.group).toBeGreaterThan(0);
      expect(shells.of(row?.group ?? 0)).toMatchObject({ owner: "task", shellEnded: true });
      // Its shell ended, so no tree this app started holds it: its group does.
      expect(
        await loopbackCaller(ends, { appPid: 4, shells: (group) => shells.of(group) }),
      ).toEqual({ status: "checked", crew: true });
    } finally {
      if (left) process.kill(left);
    }
  });

  it("refuses the crew a program a Claude crewmate's command left running through the crew shell", async () => {
    // The client runs each command as Git Bash's bash with the app's prefix
    // and the command, each quoted, after -c; the prefix tells the channel
    // its Windows number and the app makes it lead a job before the command runs.
    const bash = windowsBash();
    expect(bash).toBeDefined();
    const dir = scratchDir("infinitary-windows-claude-");
    const shells = new ShellGroups();
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(await bundleAxiProcess()),
      binDir: AXI_BIN,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
      shellGroups: shells,
    });
    const server = await listen();
    const program = join(dir, "left.js");
    writeFileSync(program, `${connect(server.port)}setInterval(()=>{},1000);`);
    const grant = channel.grant("task", {});
    const env = withCrewShell(hostEnv(grant.env), { path: [AXI_BIN] });
    const prefix = env.CLAUDE_CODE_SHELL_PREFIX ?? "";
    expect(prefix).toMatch(/infinitary-crew-shell$/);
    const node = process.execPath.replace(/\\/g, "/");
    const command = `"${node}" "${program.replace(/\\/g, "/")}" > /dev/null 2>&1 & echo started`;
    const child = claudeClientSpawn({ owner: "task" })({
      command: bash ?? "bash",
      args: ["-c", `'${prefix}' '${command}'`],
      cwd: dir,
      env,
      signal: new AbortController().signal,
    });
    const childExited = once(child, "exit");
    child.stdin?.end();
    children.push(child as ChildProcess);
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    let left: number | undefined;
    try {
      const [code] = await childExited;
      expect({ code, output: output.trim() }).toEqual({ code: 0, output: "started" });
      const socket = await server.next();
      const ends = { clientPort: socket.remotePort ?? 0, serverPort: socket.localPort ?? 0 };
      [left] = readWindowsLoopbackOwners(ends) ?? [];
      const rows = (await readProcesses()) ?? [];
      const row = rows.find((candidate) => candidate.pid === left);
      console.info("Program a Claude command left", JSON.stringify(row));
      expect(row?.group).toBeGreaterThan(0);
      expect(shells.of(row?.group ?? 0)).toMatchObject({ owner: "task" });
      expect(
        await loopbackCaller(ends, { appPid: 4, shells: (group) => shells.of(group) }),
      ).toEqual({ status: "checked", crew: true });
    } finally {
      if (left) process.kill(left);
      channel.close();
    }
  });

  it("keeps a Pi shell's programs hidden, and stopping its command ends every program it started", async () => {
    const dir = scratchDir("infinitary-windows-stop-");
    writeProbe(dir);
    const jobs = new JobManager({ onExit: () => {} });
    const node = process.execPath.replace(/\\/g, "/");
    const at = (name: string) => join(dir, name).replace(/\\/g, "/");
    const outcome = await jobs.run({
      ownerId: "task",
      command: `"${node}" "${at("probe.js")}" "${at("left.json")}" & "${node}" "${at("probe.js")}" "${at("waited.json")}"`,
      cwd: dir,
      background: true,
    });
    expect(outcome.kind).toBe("job");
    const report = (name: string) =>
      existsSync(join(dir, name))
        ? (JSON.parse(readFileSync(join(dir, name), "utf8")) as { pid: number; visible: boolean })
        : undefined;
    await expect
      .poll(() => report("left.json") && report("waited.json"), { timeout: 30_000 })
      .toBeTruthy();
    const programs = [report("left.json"), report("waited.json")];
    console.info("Programs a Pi shell started", JSON.stringify(programs));
    expect(programs.map((program) => program?.visible)).toEqual([false, false]);
    const pids = programs.map((program) => program?.pid ?? 0);
    expect(pids.every(alive)).toBe(true);
    jobs.killForOwner("task");
    await expect.poll(() => pids.filter(alive), { timeout: 30_000 }).toEqual([]);
  });

  it("keeps a grandchild in the job when JobManager.run starts an intermediate launcher that exits immediately", async () => {
    const dir = scratchDir("infinitary-windows-launch-order-");
    const outsideDir = scratchDir("infinitary-windows-outside-");
    const outFile = join(dir, "grand.json");
    const grandOwnerSockets = new Set<Socket>();
    const grandOwner = await listen((socket) => {
      grandOwnerSockets.add(socket);
      socket.on("close", () => grandOwnerSockets.delete(socket));
    });
    const koffiPath = createRequire(import.meta.url).resolve("koffi").replace(/\\/g, "/");
    const grandScript = join(dir, "grand.js");
    writeFileSync(
      grandScript,
      `const os=require('node:net').connect(${grandOwner.port},'127.0.0.1');os.on('end',()=>process.exit(0));os.on('close',()=>process.exit(0));os.on('error',()=>process.exit(0));
const k=require(${JSON.stringify(koffiPath)}).load('kernel32.dll');
const c=Buffer.alloc(8);
if(!k.func('int32_t __stdcall GetProcessTimes(void* p,_Out_ void* c,_Out_ void* e,_Out_ void* k,_Out_ void* u)')(k.func('void* __stdcall GetCurrentProcess()')(),c,Buffer.alloc(8),Buffer.alloc(8),Buffer.alloc(8))) process.exit(1);
require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({pid:process.pid, started:'win:'+c.readBigInt64LE(0).toString()}));
setInterval(()=>{},1000);
`,
    );
    const entryFile = join(dir, "payload-entered.txt");
    const spawnFile = join(dir, "grand.spawn.json");
    const interScript = join(dir, "inter.js");
    writeFileSync(
      interScript,
      `const { spawn } = require('node:child_process');
const fs = require('node:fs');
${birthOfPidJs}
fs.writeFileSync(${JSON.stringify(entryFile)}, 'entered');
const c = spawn(process.execPath, [${JSON.stringify(grandScript)}], { cwd: ${JSON.stringify(outsideDir)}, detached: true, stdio: 'ignore', windowsHide: true });
c.once('spawn', () => { fs.writeFileSync(${JSON.stringify(spawnFile)}, JSON.stringify({ pid: c.pid, started: birthOfPid(c.pid) })); process.exit(0); });
c.once('error', (e) => { fs.writeFileSync(${JSON.stringify(spawnFile)}, JSON.stringify({ error: e.message })); process.exit(1); });
`,
    );
    const installedGit = windowsGit() ?? (await findWindowsGit(hostEnv()));
    expect(installedGit).toBeDefined();
    if (!installedGit) throw new Error("missing Git for Windows installation");
    const gitWrapperBash = resolve(installedGit.root, "bin", "bash.exe");
    const expectedReaderImage = resolve(installedGit.root, "usr", "bin", "bash.exe").toLowerCase();
    expect(existsSync(gitWrapperBash)).toBe(true);
    expect(existsSync(expectedReaderImage)).toBe(true);
    let closed = false;
    const shellGroups = new ShellGroups(() => !closed);
    const jobs = new JobManager({
      onExit: () => {},
      shellGroups,
      windowsBash: () => gitWrapperBash,
    });
    const node = process.execPath.replace(/\\/g, "/");
    const realLeadOwn = windowsJobs.leadOwn.bind(windowsJobs);
    let leadCheck:
      | {
          pid: number;
          started?: string;
          adopted: boolean;
          inJobAtRelease: boolean;
          payloadRanBeforeRelease: boolean;
          verifiedMembers: number;
        }
      | undefined;
    const leadSpy = vi
      .spyOn(windowsJobs, "leadOwn")
      .mockImplementation(async (pid, expectedStarted, rows) => {
        const ranBeforeLead = existsSync(entryFile) || existsSync(outFile);
        const result = await realLeadOwn(pid, expectedStarted, rows);
        await new Promise((r) => setTimeout(r, 100));
        const membersAtRelease = result ? (windowsJobs.members()?.get(pid) ?? []) : [];
        const tableAtRelease = result ? await readProcesses() : null;
        const byPidAtRelease = new Map(
          (tableAtRelease ?? []).filter((r) => !r.exited).map((r) => [r.pid, r]),
        );
        const descendantPids = [...byPidAtRelease.keys()].filter(
          (candidatePid) => candidatePid !== pid && descendsFrom(candidatePid, pid, byPidAtRelease),
        );
        const placesAtRelease =
          result && descendantPids.length > 0
            ? await readWindowsPlaces(descendantPids, { image: true })
            : null;
        const gateReaders = [...(placesAtRelease?.entries() ?? [])].flatMap(([readerPid, place]) =>
          place.image?.toLowerCase() === expectedReaderImage && place.started
            ? [{ pid: readerPid, started: place.started }]
            : [],
        );
        const verifiedMembers = membersAtRelease.filter((memberPid) => {
          const row = byPidAtRelease.get(memberPid);
          return Boolean(
            row?.started?.match(/^win:\d+$/) &&
              row.jobs?.some((j) => j.group === pid && j.started === result?.started),
          );
        });
        const bashVerified =
          gateReaders.length > 0 &&
          gateReaders.every((bh) => {
            const row = byPidAtRelease.get(bh.pid);
            return Boolean(
              bh.started.match(/^win:\d+$/) &&
                row?.started === bh.started &&
                membersAtRelease.includes(bh.pid) &&
                row.jobs?.some((j) => j.group === pid && j.started === result?.started),
            );
          });
        const payloadRanBeforeRelease = ranBeforeLead || existsSync(entryFile) || existsSync(outFile);
        leadCheck = {
          pid,
          ...(result?.started ? { started: result.started } : {}),
          adopted: result?.adopted ?? false,
          payloadRanBeforeRelease,
          verifiedMembers: verifiedMembers.length,
          inJobAtRelease: Boolean(
            result?.adopted &&
              result.started &&
              windowsJobs.started(pid) === result.started &&
              bashVerified,
          ),
        };
        return result;
      });
    let grand: { pid: number; started: string } | undefined;
    try {
      const outcome = await jobs.run({
        ownerId: "task",
        command: `"${node}" "${interScript.replace(/\\/g, "/")}"`,
        cwd: dir,
      });
      expect(outcome).toMatchObject({ kind: "done", exitCode: 0 });
      expect(leadCheck).toMatchObject({
        adopted: true,
        payloadRanBeforeRelease: false,
        inJobAtRelease: true,
      });
      expect(leadCheck?.verifiedMembers).toBeGreaterThanOrEqual(1);
      await expect.poll(() => existsSync(outFile), { timeout: 10_000 }).toBe(true);
      grand = JSON.parse(readFileSync(outFile, "utf8")) as { pid: number; started: string };
      expect(grand.pid).toBeGreaterThan(0);
      expect(alive(grand.pid)).toBe(true);
      const members = windowsJobs.members();
      expect(members).not.toBeNull();
      closed = true;
      shellGroups.forgetClosed(["task"]);
      const taskJobs = shellGroups.jobsForClose("task");
      expect(taskJobs.length).toBeGreaterThan(0);
      expect(taskJobs[0].started).toBe(leadCheck?.started);
      expect(members?.get(taskJobs[0].group)).toContain(grand.pid);
      const folderOnly = await findFolderHolders([dir], { protectDescendants: false });
      expect(folderOnly.status).toBe("checked");
      if (folderOnly.status === "checked") {
        expect(folderOnly.holders.some((row) => row.pid === grand?.pid)).toBe(false);
      }
      const sweep = placedLeftovers(
        {
          folders: () => ({ root: dir, work: dir, temp: dir }),
          has: (owner) => owner === "task",
          state: () => ({ closed: true }),
        },
        { graceMs: 2_000, shellGroups },
      );
      const report = await sweep("task", {});
      expect(report.holders).toBe("checked");
      expect(report.programs.some((row) => row.pid === grand?.pid && row.outcome === "ended")).toBe(
        true,
      );
      expect(shellGroups.jobsForClose("task")).toEqual([]);
      await expect.poll(() => alive(grand?.pid ?? 0), { timeout: 10_000 }).toBe(false);
    } finally {
      leadSpy.mockRestore();
      let ownerDrained = true;
      try {
        ownerDrained = await closeOwnerSockets(grandOwner, grandOwnerSockets);
      } finally {
        if (grand?.started) {
          await awaitDetachedStop({
            pid: grand.pid,
            started: grand.started,
            label: "Pi grand",
          });
        } else {
          expect(existsSync(spawnFile)).toBe(true);
          const spawned = JSON.parse(readFileSync(spawnFile, "utf8")) as {
            pid?: number;
            started?: string;
            error?: string;
          };
          await awaitDetachedStop({
            pid: spawned.pid,
            started: spawned.started,
            error: spawned.error,
            label: "Pi grand spawn",
          });
        }
      }
      expect(ownerDrained).toBe(true);
    }
  });

  it("refuses to run the payload when JobManager.run fails Windows job assignment or closes while pending", async () => {
    const dir = scratchDir("infinitary-windows-gate-refusal-");
    const markerFile = join(dir, "ran.txt");
    const markerScript = join(dir, "mark.js");
    writeFileSync(
      markerScript,
      `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran");\n`,
    );
    const jobs = new JobManager({ onExit: () => {} });
    const node = process.execPath.replace(/\\/g, "/");
    const command = `"${node}" "${markerScript.replace(/\\/g, "/")}"`;
    const spy = vi.spyOn(windowsJobs, "leadOwn").mockResolvedValueOnce(undefined);
    try {
      const outcome = await jobs.run({
        ownerId: "task",
        command,
        cwd: dir,
      });
      expect(outcome).toMatchObject({ kind: "done", exitCode: 125 });
      expect(existsSync(markerFile)).toBe(false);

      // Also verify killForOwner while leadOwn is pending disarms the gate even if leadOwn later succeeds.
      let releasePending!: (value: { started: string; adopted: boolean }) => void;
      spy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releasePending = resolve;
          }),
      );
      const pendingRun = jobs.run({ ownerId: "task-close", command, cwd: dir });
      await expect.poll(() => typeof releasePending === "function", { timeout: 5_000 }).toBe(true);
      jobs.killForOwner("task-close");
      releasePending({ started: "win:1", adopted: true });
      const closeOutcome = await pendingRun;
      expect(closeOutcome.kind).toBe("done");
      expect(existsSync(markerFile)).toBe(false);

      // Also verify killForOwner after background promotion disarms the still-pending leadOwn gate.
      let releaseBg!: (value: { started: string; adopted: boolean }) => void;
      spy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseBg = resolve;
          }),
      );
      const bgOutcome = await jobs.run({
        ownerId: "task-bg",
        command,
        cwd: dir,
        background: true,
      });
      expect(bgOutcome.kind).toBe("job");
      await expect.poll(() => typeof releaseBg === "function", { timeout: 5_000 }).toBe(true);
      jobs.killForOwner("task-bg");
      releaseBg({ started: "win:1", adopted: true });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(existsSync(markerFile)).toBe(false);

      // Also verify a cancelled foreground command settles at its cap without promotion
      // when a detached descendant holds inherited stdout open past killForOwner.
      const exits: string[] = [];
      const capJobs = new JobManager({
        onExit: (ev) => exits.push(ev.jobId),
      });
      const capSockets = new Set<Socket>();
      const capOwner = await listen((socket) => {
        capSockets.add(socket);
        socket.on("close", () => capSockets.delete(socket));
      });
      const heldFile = join(dir, "held.json");
      const holdChildScript = join(dir, "holdChild.js");
      writeFileSync(
        holdChildScript,
        `${birthOfPidJs}
const os = require("node:net").connect(${capOwner.port}, "127.0.0.1");
os.on("end", () => process.exit(0));
os.on("close", () => process.exit(0));
os.on("error", () => process.exit(0));
require("node:fs").writeFileSync(${JSON.stringify(heldFile)}, JSON.stringify({ pid: process.pid, started: birthOfPid(process.pid) }));
process.stdout.write("held\\n");
setInterval(() => {}, 1000);
`,
      );
      const openFile = join(dir, "open.json");
      const holdSpawnFile = join(dir, "hold.spawn.json");
      const holdOpen = join(dir, "holdOpen.js");
      writeFileSync(
        holdOpen,
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
${birthOfPidJs}
const os = require("node:net").connect(${capOwner.port}, "127.0.0.1");
os.on("end", () => process.exit(0));
os.on("close", () => process.exit(0));
os.on("error", () => process.exit(0));
fs.writeFileSync(${JSON.stringify(openFile)}, JSON.stringify({ pid: process.pid, started: birthOfPid(process.pid) }));
const c = spawn(process.execPath, [${JSON.stringify(holdChildScript)}], { detached: true, stdio: ["ignore", 1, 2], windowsHide: true });
c.once("spawn", () => fs.writeFileSync(${JSON.stringify(holdSpawnFile)}, JSON.stringify({ pid: c.pid, started: birthOfPid(c.pid) })));
c.once("error", (e) => fs.writeFileSync(${JSON.stringify(holdSpawnFile)}, JSON.stringify({ error: e.message })));
setInterval(() => {}, 1000);
`,
      );
      const capMs = 300;
      const startedCapAt = Date.now();
      const capRun = capJobs.run({
        ownerId: "task-cap-cancel",
        command: `"${node}" "${holdOpen.replace(/\\/g, "/")}"`,
        cwd: dir,
        capMs,
      });
      const prevSystemRoot = process.env.SystemRoot;
      const killSpy = vi.spyOn(ChildProcess.prototype, "kill");
      const capCleanupErrors: unknown[] = [];
      try {
        await expect
          .poll(() => existsSync(heldFile) && existsSync(openFile) && capSockets.size >= 2, {
            timeout: 10_000,
          })
          .toBe(true);
        killSpy.mockClear();
        process.env.SystemRoot = join(dir, "no-win");
        capJobs.killForOwner("task-cap-cancel");
        const capOutcome = await Promise.race([
          capRun,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("capRun timed out before settlement")), 5_000),
          ),
        ]);
        const elapsedMs = Date.now() - startedCapAt;
        // Inherited writer and launcher must still be holding the pipe open at settlement.
        expect(capSockets.size).toBeGreaterThanOrEqual(2);
        const heldInfo = JSON.parse(readFileSync(heldFile, "utf8")) as { pid?: number };
        expect(heldInfo.pid && alive(heldInfo.pid)).toBe(true);
        expect(capOutcome).toMatchObject({ kind: "done", exitCode: null });
        expect(elapsedMs).toBeGreaterThanOrEqual(capMs - 30);
        expect(elapsedMs).toBeLessThan(capMs + 250);
        const launchKills = killSpy.mock.instances.filter((inst) =>
          (inst as ChildProcess).spawnargs?.some((arg) => arg.includes("holdOpen")),
        );
        expect(launchKills.length).toBe(1);
        expect(capJobs.runningJobCount("task-cap-cancel")).toBe(0);
        expect(exits).toEqual([]);
      } finally {
        try {
          killSpy.mockRestore();
          if (prevSystemRoot === undefined) delete process.env.SystemRoot;
          else process.env.SystemRoot = prevSystemRoot;
          await closeOwnerSockets(capOwner, capSockets);
          for (const check of [
            async () => {
              expect(existsSync(openFile)).toBe(true);
              const openInfo = JSON.parse(readFileSync(openFile, "utf8")) as {
                pid?: number;
                started?: string;
              };
              await awaitDetachedStop({
                pid: openInfo.pid,
                started: openInfo.started,
                label: "cap holdOpen",
              });
            },
            async () => {
              expect(existsSync(holdSpawnFile)).toBe(true);
              const spawnInfo = JSON.parse(readFileSync(holdSpawnFile, "utf8")) as {
                pid?: number;
                started?: string;
                error?: string;
              };
              await awaitDetachedStop({
                pid: spawnInfo.pid,
                started: spawnInfo.started,
                error: spawnInfo.error,
                label: "cap holdChild spawn",
              });
            },
            async () => {
              if (existsSync(heldFile)) {
                const heldInfo = JSON.parse(readFileSync(heldFile, "utf8")) as {
                  pid?: number;
                  started?: string;
                };
                await awaitDetachedStop({
                  pid: heldInfo.pid,
                  started: heldInfo.started,
                  label: "cap heldChild",
                });
              }
            },
          ]) {
            try {
              await check();
            } catch (err) {
              capCleanupErrors.push(err);
            }
          }
        } finally {
          capJobs.disposeAll();
        }
      }
      if (capCleanupErrors.length > 0) throw capCleanupErrors[0];
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to run the Claude shell command on Windows when AxiChannel refuses the crew-shell claim", async () => {
    const bash = windowsBash();
    expect(bash).toBeDefined();
    const dir = scratchDir("infinitary-windows-claude-refusal-");
    const markerFile = join(dir, "ran.txt").replace(/\\/g, "/");
    // Open a real AxiChannel without shellGroups so the channel returns HTTP 200 SHELL_GROUP_REFUSED.
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(await bundleAxiProcess()),
      binDir: AXI_BIN,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    const grant = channel.grant("task", {});
    try {
      const env = withCrewShell(hostEnv(grant.env), { path: [AXI_BIN] });
      const prefix = env.CLAUDE_CODE_SHELL_PREFIX ?? "";
      expect(prefix).toMatch(/infinitary-crew-shell$/);
      const child = spawn(bash ?? "bash", ["-c", `'${prefix}' 'echo ran > "${markerFile}"'`], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      children.push(child);
      const [code] = await once(child, "exit");
      expect(code).not.toBe(0);
      expect(existsSync(markerFile)).toBe(false);

      // Also verify production Claude startup + real close during pending adoption refuses release
      // while retaining the assigned job, and recovers when startup readWindowsTable() returns null.
      let taskClosed = false;
      const shellGroups = new ShellGroups((owner) => (owner === "task-close" ? !taskClosed : true));
      const liveChannel = await AxiChannel.open({
        spawner: forkChildProcess(await bundleAxiProcess()),
        binDir: AXI_BIN,
        version: "9.9.9-test",
        keysDir: join(dir, "keys-live"),
        shellGroups,
      });
      const realLeadOwn = windowsJobs.leadOwn.bind(windowsJobs);
      let enteredLead = false;
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const leadSpy = vi
        .spyOn(windowsJobs, "leadOwn")
        .mockImplementationOnce(async (pid, expectedStarted, rows) => {
          enteredLead = true;
          const result = await realLeadOwn(pid, expectedStarted, rows);
          await gatePromise;
          return result;
        });
      try {
        const liveGrant = liveChannel.grant("task-close", {});
        const liveEnv = withCrewShell(hostEnv(liveGrant.env), { path: [AXI_BIN] });
        const livePrefix = liveEnv.CLAUDE_CODE_SHELL_PREFIX ?? "";
        const liveChild = claudeClientSpawn({ owner: "task-close" })({
          command: bash ?? "bash",
          args: ["-c", `'${livePrefix}' 'echo ran > "${markerFile}"'`],
          cwd: dir,
          env: liveEnv,
          signal: new AbortController().signal,
        });
        const liveExited = once(liveChild, "exit");
        liveChild.stdin?.end();
        children.push(liveChild as ChildProcess);
        await expect.poll(() => enteredLead, { timeout: 10_000 }).toBe(true);
        const pendingBeforeClose = shellGroups.jobsForClose("task-close");
        expect(pendingBeforeClose.length).toBe(1);
        taskClosed = true;
        const closeReport = await placedLeftovers(
          {
            folders: () => ({ root: dir, work: dir, temp: dir }),
            has: (owner) => owner === "task-close",
            state: () => ({ closed: taskClosed }),
          },
          { graceMs: 1_000, shellGroups },
        )("task-close", {});
        expect(closeReport.holders).toBe("checked");
        expect(
          closeReport.programs.some(
            (p) =>
              p.pid === pendingBeforeClose[0]?.group &&
              p.started === pendingBeforeClose[0]?.started &&
              p.outcome === "ended",
          ),
        ).toBe(true);
        releaseGate();
        const [liveCode] = await liveExited;
        expect(liveCode).not.toBe(0);
        expect(existsSync(markerFile)).toBe(false);

        // Separate grant-revocation control while task-revoke remains open:
        let enteredRevokeLead = false;
        let releaseRevokeGate!: () => void;
        const revokeGatePromise = new Promise<void>((resolve) => {
          releaseRevokeGate = resolve;
        });
        leadSpy.mockImplementationOnce(async (pid, expectedStarted, rows) => {
          enteredRevokeLead = true;
          const result = await realLeadOwn(pid, expectedStarted, rows);
          await revokeGatePromise;
          return result;
        });
        const revokeGrant = liveChannel.grant("task-revoke", {});
        const revokeEnv = withCrewShell(hostEnv(revokeGrant.env), { path: [AXI_BIN] });
        const revokePrefix = revokeEnv.CLAUDE_CODE_SHELL_PREFIX ?? "";
        const revokeChild = claudeClientSpawn({ owner: "task-revoke" })({
          command: bash ?? "bash",
          args: ["-c", `'${revokePrefix}' 'echo ran > "${markerFile}"'`],
          cwd: dir,
          env: revokeEnv,
          signal: new AbortController().signal,
        });
        const revokeExited = once(revokeChild, "exit");
        revokeChild.stdin?.end();
        children.push(revokeChild as ChildProcess);
        await expect.poll(() => enteredRevokeLead, { timeout: 10_000 }).toBe(true);
        liveChannel.revoke("task-revoke");
        releaseRevokeGate();
        const [revokeCode] = await revokeExited;
        expect(revokeCode).not.toBe(0);
        expect(existsSync(markerFile)).toBe(false);
        expect(shellGroups.jobsForClose("task-revoke").length).toBe(1);

        // Recovery after null startup read on a live production Claude client:
        const recoverGrant = liveChannel.grant("task-recover", {});
        const recoverEnv = withCrewShell(hostEnv(recoverGrant.env), { path: [AXI_BIN] });
        const recoverPrefix = recoverEnv.CLAUDE_CODE_SHELL_PREFIX ?? "";
        const recoverFile = join(dir, "recovered.txt").replace(/\\/g, "/");
        const recoverChild = claudeClientSpawn({
          owner: "task-recover",
          readTable: async () => null,
        })({
          command: bash ?? "bash",
          args: ["-c", `'${recoverPrefix}' 'echo ok > "${recoverFile}"'`],
          cwd: dir,
          env: recoverEnv,
          signal: new AbortController().signal,
        });
        const recoverExited = once(recoverChild, "exit");
        recoverChild.stdin?.end();
        children.push(recoverChild as ChildProcess);
        const [recoverCode] = await recoverExited;
        expect(recoverCode).toBe(0);
        expect(readFileSync(recoverFile, "utf8").trim()).toBe("ok");
      } finally {
        leadSpy.mockRestore();
        liveChannel.close();
      }
    } finally {
      channel.close();
    }
  });

  it("keeps a program a Pi shell left running after the app that started it exits, until a stop ends it", async () => {
    const dir = scratchDir("infinitary-windows-outlive-");
    const probeSockets = new Set<Socket>();
    const probeOwner = await listen((socket) => {
      probeSockets.add(socket);
      socket.on("close", () => probeSockets.delete(socket));
    });
    writeProbe(dir, probeOwner.port);
    const app = await bundleStandInApp(dir);
    const node = process.execPath.replace(/\\/g, "/");
    const at = (name: string) => join(dir, name).replace(/\\/g, "/");
    const command = `"${node}" "${at("probe.js")}" "${at("left.json")}" > /dev/null 2>&1 & echo started`;
    const child = spawn(process.execPath, [app, command, dir], {
      env: hostEnv(),
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    children.push(child);
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    let left: { pid: number; started: string; visible: boolean } | undefined;
    try {
      const code = await awaitExitBounded(child, "outliving app", 15_000);
      await expect.poll(() => existsSync(join(dir, "left.json")), { timeout: 15_000 }).toBe(true);
      left = JSON.parse(readFileSync(join(dir, "left.json"), "utf8")) as {
        pid: number;
        started: string;
        visible: boolean;
      };
      const parsed = JSON.parse(output.trim() || "null") ?? {};
      expect({ code, ...parsed }).toMatchObject({
        code: 0,
        jobs: 1,
        adoptedGrandchild: true,
        outcome: { kind: "done", exitCode: 0, output: "started" },
      });
      expect(parsed.workerTableCount).toBeGreaterThan(0);
      expect(parsed.workerNativeAttempts).toBeGreaterThanOrEqual(1);
      console.info("Program a Pi shell left after the app exited", JSON.stringify(left));
      expect(left.visible).toBe(false);
      // The app has exited; a reading after that still finds the program.
      const rows = (await readProcesses()) ?? [];
      expect(rows.some((row) => row.pid === left?.pid)).toBe(true);
      expect(alive(left.pid)).toBe(true);
      // A stop of the closed task's leftovers ends it.
      const reading = await findFolderHolders([dir], { protectDescendants: false });
      const holder =
        reading.status === "checked"
          ? reading.holders.find((row) => row.pid === left?.pid)
          : undefined;
      expect(holder).toBeDefined();
      if (!holder) return;
      expect((await endHolder(holder, { graceMs: 2_000 })).outcome).toBe("ended");
      await expect.poll(() => alive(left?.pid ?? 0), { timeout: 10_000 }).toBe(false);
    } finally {
      let ownerDrained = true;
      try {
        ownerDrained = await closeOwnerSockets(probeOwner, probeSockets);
      } finally {
        if (left?.started) {
          let stopOutcome: ReturnType<typeof terminateWindowsRun> | undefined;
          if (!isBirthStopped(left.pid, left.started)) {
            stopOutcome = terminateWindowsRun(left.pid, left.started);
          }
          await awaitDetachedStop({
            pid: left.pid,
            started: left.started,
            label: "outliving left",
            alreadyStopped: true,
          });
          const stillHolding = !isBirthStopped(left.pid, left.started);
          if (stopOutcome !== undefined) {
            expect(["sent", "gone"]).toContain(stopOutcome);
          }
          expect(stillHolding).toBe(false);
        } else {
          expect(existsSync(join(dir, "left.json.spawn"))).toBe(true);
          const spawned = JSON.parse(readFileSync(join(dir, "left.json.spawn"), "utf8")) as {
            pid?: number;
            started?: string;
            error?: string;
          };
          await awaitDetachedStop({
            pid: spawned.pid,
            started: spawned.started,
            error: spawned.error,
            label: "outliving left spawn",
          });
        }
      }
      expect(ownerDrained).toBe(true);
    }
  }, 90_000);

  it("cleans up a detached fixture that connected before readiness when setup fails early", async () => {
    const dir = scratchDir("infinitary-windows-early-setup-fail-");
    const sockets = new Set<Socket>();
    let connectedPid = 0;
    const owner = await listen((socket) => {
      sockets.add(socket);
      let pidData = "";
      socket.on("data", (chunk) => {
        pidData += chunk.toString("utf8");
        const newline = pidData.indexOf("\n");
        if (newline >= 0) {
          const parsed = Number(pidData.slice(0, newline).trim());
          if (Number.isSafeInteger(parsed) && parsed > 0) connectedPid = parsed;
        }
      });
      socket.on("close", () => sockets.delete(socket));
    });
    const script = join(dir, "detached.js");
    writeFileSync(
      script,
      `const os = require("node:net").connect(${owner.port}, "127.0.0.1", () => { os.write(String(process.pid) + "\\n"); });
os.on("end", () => process.exit(0));
os.on("close", () => process.exit(0));
os.on("error", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    const launcher = spawn(
      process.execPath,
      [
        "-e",
        `${birthOfPidJs}
const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(script)}], { detached: true, stdio: "ignore", windowsHide: true });
c.once("spawn", () => { console.log("spawn:" + c.pid + " " + birthOfPid(c.pid)); process.exit(1); });
c.once("error", (e) => { console.log("error:" + e.message); process.exit(1); });`,
      ],
      { cwd: dir, stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    children.push(launcher);
    const connectedCapture = captureSpawnReceipt(launcher);
    let drained = false;
    try {
      const launcherCode = await awaitExitBounded(
        launcher,
        "early-setup connected launcher",
        10_000,
      );
      const drainedOk = await Promise.race([
        connectedCapture.done.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      expect(drainedOk).toBe(true);
      expect(launcherCode).toBe(1);
      await expect.poll(() => connectedPid, { timeout: 10_000 }).toBeGreaterThan(0);
      const { pid: spawnedPid, started: spawnedBirth } = connectedCapture.receipt();
      expect(spawnedPid).toBeGreaterThan(0);
      expect(connectedPid).toBe(spawnedPid);
      expect(spawnedBirth).toMatch(/^win:\d+$/);
      expect(windowsRunHolds(spawnedPid, spawnedBirth)).toBe(true);
      drained = await closeOwnerSockets(owner, sockets);
      expect(drained).toBe(true);
      // Verify exact child exits from owner shutdown alone before any fallback kill in finally.
      await expect
        .poll(() => isBirthStopped(spawnedPid, spawnedBirth), { timeout: 5_000 })
        .toBe(true);
    } finally {
      const retired = await retireAndDrainLauncher(
        launcher,
        connectedCapture,
        "early-setup connected launcher",
      );
      await closeOwnerSockets(owner, sockets);
      const { pid: spawnedPid, started: spawnedBirth, error: launchError } =
        connectedCapture.receipt();
      await awaitDetachedStop({
        pid: spawnedPid || connectedPid,
        started: spawnedBirth,
        error: launchError,
        label: "early-setup connected",
      });
      expect(retired).toEqual({ exited: true, drained: true });
    }

    // Also verify early setup failure BEFORE the detached child connects cleans up deterministically.
    const preSockets = new Set<Socket>();
    let preConnectedPid = 0;
    const preOwner = await listen((socket) => {
      preSockets.add(socket);
      socket.on("data", (chunk) => {
        const parsed = Number(chunk.toString("utf8").trim());
        if (Number.isSafeInteger(parsed) && parsed > 0) preConnectedPid = parsed;
      });
      socket.on("close", () => preSockets.delete(socket));
    });
    const connectGate = join(dir, "connect.gate");
    const delayedScript = join(dir, "detached-delayed.js");
    writeFileSync(
      delayedScript,
      `const fs = require("node:fs");
const t = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(connectGate)})) return;
  clearInterval(t);
  const os = require("node:net").connect(${preOwner.port}, "127.0.0.1", () => { os.write(String(process.pid) + "\\n"); });
  os.on("end", () => process.exit(0));
  os.on("close", () => process.exit(0));
  os.on("error", () => process.exit(0));
}, 20);
`,
    );
    const preLauncher = spawn(
      process.execPath,
      [
        "-e",
        `${birthOfPidJs}
const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(delayedScript)}], { detached: true, stdio: "ignore", windowsHide: true });
c.once("spawn", () => { console.log("spawn:" + c.pid + " " + birthOfPid(c.pid)); process.exit(1); });
c.once("error", (e) => { console.log("error:" + e.message); process.exit(1); });`,
      ],
      { cwd: dir, stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    children.push(preLauncher);
    const preCapture = captureSpawnReceipt(preLauncher);
    let preDrained = false;
    try {
      const preCode = await awaitExitBounded(
        preLauncher,
        "early-setup pre-connection launcher",
        10_000,
      );
      const preDrainedOk = await Promise.race([
        preCapture.done.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      expect(preDrainedOk).toBe(true);
      expect(preCode).toBe(1);
      const { pid: preSpawnedPid, started: preSpawnedBirth } = preCapture.receipt();
      expect(preSpawnedPid).toBeGreaterThan(0);
      expect(preSpawnedBirth).toMatch(/^win:\d+$/);
      expect(windowsRunHolds(preSpawnedPid, preSpawnedBirth)).toBe(true);
      expect(preSockets.size).toBe(0);
      expect(preConnectedPid).toBe(0);
      preDrained = await closeOwnerSockets(preOwner, preSockets);
      expect(preDrained).toBe(true);
      writeFileSync(connectGate, "go");
      // Verify exact child exits from owner shutdown alone before any fallback kill in finally.
      await expect
        .poll(() => isBirthStopped(preSpawnedPid, preSpawnedBirth), {
          timeout: 5_000,
        })
        .toBe(true);
    } finally {
      const preRetired = await retireAndDrainLauncher(
        preLauncher,
        preCapture,
        "early-setup pre-connection launcher",
      );
      await closeOwnerSockets(preOwner, preSockets);
      writeFileSync(connectGate, "go");
      const { pid: preSpawnedPid, started: preSpawnedBirth, error: preLaunchError } =
        preCapture.receipt();
      await awaitDetachedStop({
        pid: preSpawnedPid,
        started: preSpawnedBirth,
        error: preLaunchError,
        label: "early-setup pre-connection",
      });
      expect(preRetired).toEqual({ exited: true, drained: true });
    }
  });

  it("finds and ends a program working in a closed task's folder", async () => {
    const dir = scratchDir("infinitary-windows-holder-");
    const { child, first } = start(`console.log(process.pid);${HOLD}`, dir);
    const pid = Number(await first);
    expect(pid).toBe(child.pid);
    const folders = await readWorkingFolders([pid]);
    expect(folders?.get(pid)?.toLowerCase()).toBe(realpathSync(dir).toLowerCase());
    const reading = await findFolderHolders([dir], { protectDescendants: false });
    expect(reading.status).toBe("checked");
    const firstStats = windowsFfiWorker.tableStats();
    const secondRows = await readProcesses();
    expect(secondRows?.length).toBeGreaterThan(0);
    const secondStats = windowsFfiWorker.tableStats();
    expect(firstStats?.nativeAttempts).toBeGreaterThanOrEqual(1);
    expect(secondStats?.calls).toBe((firstStats?.calls ?? 0) + 1);
    expect(secondStats?.nativeAttempts).toBe((firstStats?.nativeAttempts ?? 0) + 1);
    expect(secondStats?.allocations).toBe(firstStats?.allocations);
    const directTable = await readWindowsTable();
    expect(directTable?.find((row) => row.pid === pid)?.started).toMatch(/^win:\d+$/);
    expect(terminateWindowsRun(pid, "win:1")).toBe("gone");
    expect(terminateWindowsRun(4, "win:1")).toBe("refused");
    expect(alive(pid)).toBe(true);
    const holder =
      reading.status === "checked" ? reading.holders.find((row) => row.pid === pid) : undefined;
    expect(holder?.name.toLowerCase()).toBe("node.exe");
    if (!holder) return;
    const exited = once(child, "exit");
    expect((await endHolder(holder, { graceMs: 2_000 })).outcome).toBe("ended");
    await exited;
  });

  it("kills a stalled FFI child process, reclaims its job handle, and recovers across repeated stalls", async () => {
    const koffiMod = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const koffiPath = createRequire(import.meta.url).resolve("koffi");
    const k32 = koffiMod.load("kernel32.dll");
    const createJob = k32.func("void * __stdcall CreateJobObjectW(void *attr, const char16_t *name)");
    const openJob = k32.func(
      "void * __stdcall OpenJobObjectW(uint32_t access, int32_t inherit, const char16_t *name)",
    );
    const closeHandle = k32.func("int32_t __stdcall CloseHandle(void *handle)");
    const jobName = `Local\\infinitary-stall-recovery-${process.pid}-${Date.now()}`;
    const creatorJob = createJob(null, jobName);
    expect(creatorJob).toBeTruthy();

    let spawnCount = 0;
    const stalledPids: number[] = [];
    const exitedPids: number[] = [];
    const spawnedChildren: ChildProcess[] = [];
    const retiredPromises: Promise<void>[] = [];
    const stallScript =
      "const k=require(process.env.KOFFI_PATH).load('kernel32.dll');" +
      "const h=k.func('void * __stdcall OpenJobObjectW(uint32_t a,int32_t i,const char16_t *n)')(0x001F,0,process.env.JOB_NAME);" +
      "if(!h)process.exit(2);" +
      "process.on('message',()=>{process.send({type:'stalled',pid:process.pid});while(true){}});";

    const client = new WindowsFfiWorkerClient(300, {
      spawn: () => {
        spawnCount += 1;
        if (spawnCount > 1) {
          expect(stalledPids).toHaveLength(spawnCount - 1);
          expect(exitedPids).toHaveLength(spawnCount - 1);
        }
        const isStall = spawnCount <= 5;
        const child = spawn(process.execPath, ["-e", isStall ? stallScript : WINDOWS_FFI_NODE_BOOTSTRAP], {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          windowsHide: true,
          env: hostEnv({ KOFFI_PATH: koffiPath, JOB_NAME: jobName }),
        });
        spawnedChildren.push(child);
        let exited = false;
        let spawned = false;
        let killRequested = false;
        const exitListeners: ((code: number | null) => void)[] = [];
        retiredPromises.push(
          new Promise<void>((resolve) => {
            exitListeners.push(() => resolve());
          }),
        );
        const retire = (code: number | null): void => {
          if (exited) return;
          exited = true;
          for (const listener of exitListeners) listener(code);
        };
        child.once("spawn", () => {
          spawned = true;
          if (killRequested && !exited) child.kill("SIGKILL");
        });
        child.once("exit", (code) => {
          if (isStall && child.pid) exitedPids.push(child.pid);
          retire(code);
        });
        child.once("error", () => {
          if (!spawned && child.pid === undefined) retire(null);
        });
        const stop = (): void => {
          if (exited) return;
          killRequested = true;
          try {
            child.kill("SIGKILL");
          } catch {}
        };
        if (!isStall) {
          child.send({
            type: "init",
            koffiPath,
            source: WINDOWS_FFI_WORKER_SOURCE,
            constants: WORKER_CONSTANTS,
          });
        }
        return {
          pid: child.pid,
          postMessage: (message) => {
            if (!exited && child.connected) child.send(message as never);
          },
          onMessage: (listener) => {
            child.on("message", (message) => {
              if (
                message &&
                typeof message === "object" &&
                (message as { type?: string }).type === "stalled"
              ) {
                stalledPids.push((message as { pid: number }).pid);
                return;
              }
              listener(message);
            });
          },
          onExit: (listener) => {
            exitListeners.push(listener);
          },
          kill: stop,
        };
      },
    });

    let creatorClosed = false;
    try {
      for (let i = 0; i < 5; i++) {
        const status = await client.joinStarted(jobName, process.pid, "win:1", "1");
        expect(status).toBe("unreadable");
      }
      expect(stalledPids).toHaveLength(5);
      await expect.poll(() => exitedPids.length).toBe(5);
      closeHandle(creatorJob);
      creatorClosed = true;
      await expect
        .poll(() => {
          const reopened = openJob(0x0010, 0, jobName);
          if (reopened) {
            closeHandle(reopened);
            return true;
          }
          return false;
        })
        .toBe(false);
      const recoveredRows = await client.readTable();
      expect(recoveredRows?.length).toBeGreaterThan(0);
      expect(spawnCount).toBe(6);
    } finally {
      try {
        client.dispose();
        for (const child of spawnedChildren) {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }
        const settled = await Promise.race([
          Promise.allSettled(retiredPromises),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("stall child did not exit during cleanup")), 5_000),
          ),
        ]);
        const rejected = settled.find((item) => item.status === "rejected");
        expect(rejected).toBeUndefined();
      } finally {
        if (!creatorClosed) closeHandle(creatorJob);
      }
    }
  });

  it("settles a real Node spawn ENOENT through createNodeProcessSpawner and recovers", async () => {
    const koffiPath = createRequire(import.meta.url).resolve("koffi");
    const startedAt = Date.now();
    const client = new WindowsFfiWorkerClient(
      5_000,
      createNodeProcessSpawner(koffiPath, "nonexistent-windows-ffi-binary-xyz"),
    );
    try {
      expect(await client.readTable()).toBeNull();
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      client.configureSpawner(createNodeProcessSpawner(koffiPath));
      const rows = await client.readTable();
      expect(rows?.length).toBeGreaterThan(0);
    } finally {
      client.dispose();
    }
  });
});

// The ordinary-use Mac reading recorded by SCR-380, as loadLine.integration.test.ts drives admission with.
const reading: ResourceObservation = {
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 250,
  cpu: { logicalCpus: 10, idleFraction: 0.77 },
  memory: {
    totalBytes: 25_165_824 * 1024,
    freeBytes: 356_672 * 1024,
    purgeableBytes: 335_184 * 1024,
    fileBackedBytes: 6_852_624 * 1024,
  },
};

function journalEvents(dir: string): string[] {
  const file = join(dir, JOURNAL_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((entry) => (JSON.parse(entry) as { event: string }).event);
}

describe.skipIf(!windows)("a heavy run on Windows through its command", () => {
  // A native program, and a Git Bash one, whose exec by the wrapper would end
  // the leader's Windows process while the program still runs.
  const payloads = [
    {
      kind: "a native program",
      file: "payload.js",
      text: `console.log(process.pid);process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{if(d.trim()==='finish'){process.exitCode=7;process.stdin.pause()}})`,
      command: (file: string) => [process.execPath, file],
    },
    {
      kind: "a Git Bash script",
      file: "payload.sh",
      text: 'cat /proc/$$/winpid\nwhile read -r line; do [ "$line" = finish ] && exit 7; done\n',
      command: (file: string) => ["/usr/bin/bash", file],
    },
  ];
  it.each(payloads)(
    "admits $kind in a job of its own, measures it there and releases it when it ends",
    async ({ file, text, command }) => {
      const bash = windowsBash();
      expect(bash).toBeDefined();
      const dir = scratchDir("infinitary-windows-load-");
      const line = new LoadLine({ stateFile: join(dir, "load.json") });
      line.observe(reading, null);
      // The app reads resources again every few seconds, and the line refuses a
      // reading older than its limit; opening the channel and starting Git Bash
      // on a busy computer can take longer than that.
      const fresh = setInterval(() => line.observe(reading, null), 1_000);
      const channel = await AxiChannel.open({
        spawner: forkChildProcess(await bundleAxiProcess()),
        binDir: resolve(__dirname, "../../../resources/axi-bin"),
        version: "9.9.9-test",
        keysDir: join(dir, "keys"),
      });
      const shell = channel.grant("heavy", { load: line.forTask("heavy") });
      // Git Bash names a program by its last `/` part, as a crewmate's PATH gives it.
      const launcher = resolve(__dirname, "../../../resources/axi-bin/infinitary-load-axi").replace(
        /\\/g,
        "/",
      );
      // A file, not -e: Git Bash reads a Windows command line its own way and
      // drops an inline program's quotes and braces.
      const program = join(dir, file).replace(/\\/g, "/");
      writeFileSync(program, text);
      const child = spawn(
        bash ?? "bash",
        [launcher, "run", "--processors", "2", "--memory-mib", "1024", "--", ...command(program)],
        { cwd: dir, env: hostEnv(shell.env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      children.push(child);
      let output = "";
      let errors = "";
      child.stdout?.on("data", (chunk) => {
        output += chunk.toString();
      });
      child.stderr?.on("data", (chunk) => {
        errors += chunk.toString();
      });
      const ended = once(child, "exit").then(([code]) => code as number | null);
      try {
        await expect
          .poll(() => output, { timeout: 30_000 })
          .toMatch(/^\d+\s*$/)
          .catch((error: unknown) => {
            // What the wrapper said is read when the wait gives up, not when it starts.
            throw new Error(
              `the run printed nothing; it said: ${errors}; the line held ${JSON.stringify(line.snapshot())}`,
              { cause: error },
            );
          });
        const payload = Number(output.trim());
        const [run] = line.snapshot().runs;
        expect(run).toMatchObject({ taskId: "heavy", state: "running" });
        const rows = (await readProcesses()) ?? [];
        const row = rows.find((candidate) => candidate.pid === payload);
        const leader = rows.find((candidate) => candidate.pid === row?.group);
        console.info("Windows heavy run", JSON.stringify({ payload: row, leader, errors }));
        // The program runs in the group the app made its wrapper lead.
        expect(row?.group).toBeGreaterThan(0);
        expect(leader?.group).toBe(leader?.pid);
        // A reading while the program runs finds its leader alive: the run has not ended.
        line.observe(reading, await readProcesses());
        expect(journalEvents(dir)).not.toContain("exited");
        child.stdin?.end("finish\n");
        expect(await ended).toBe(7);
        await expect.poll(() => line.snapshot().runs, { timeout: 30_000 }).toEqual([]);
      } finally {
        clearInterval(fresh);
        child.stdin?.end("finish\n");
        channel.close();
        line.dispose();
        await ended;
      }
    },
  );

  it("takes a waiting run out of the line once the command that asked was stopped", async () => {
    const bash = windowsBash();
    expect(bash).toBeDefined();
    const dir = scratchDir("infinitary-windows-wait-");
    const stateFile = join(dir, "load.json");
    const line = new LoadLine({ stateFile });
    // Memory under pressure: the line admits nothing, so the run waits.
    const pressed: ResourceObservation = {
      ...reading,
      memory: { ...reading.memory, memoryPressure: "warning" },
    };
    line.observe(pressed, null);
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(await bundleAxiProcess()),
      binDir: AXI_BIN,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    const shell = channel.grant("heavy", { load: line.forTask("heavy") });
    const launcher = join(AXI_BIN, "infinitary-load-axi").replace(/\\/g, "/");
    const program = join(dir, "payload.js").replace(/\\/g, "/");
    const ran = join(dir, "ran");
    writeFileSync(program, `require('node:fs').writeFileSync(${JSON.stringify(ran)}, '')`);
    const child = spawn(
      bash ?? "bash",
      [
        launcher,
        "run",
        "--processors",
        "2",
        "--memory-mib",
        "1024",
        "--",
        process.execPath,
        program,
      ],
      { cwd: dir, env: hostEnv(shell.env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    children.push(child);
    let errors = "";
    child.stderr?.on("data", (chunk) => {
      errors += chunk.toString();
    });
    try {
      await expect
        .poll(() => line.snapshot().runs, { timeout: 30_000 })
        .toMatchObject([{ taskId: "heavy", state: "waiting" }])
        .catch((error: unknown) => {
          throw new Error(`the run never waited; it said: ${errors}`, { cause: error });
        });
      const [held] = JSON.parse(readFileSync(stateFile, "utf8")) as Array<{
        pid: number;
        caller?: { pid: number };
      }>;
      const rows = (await readProcesses()) ?? [];
      console.info(
        "Windows waiting run",
        JSON.stringify({
          held,
          leader: rows.find((row) => row.pid === held?.pid),
          caller: rows.find((row) => row.pid === held?.caller?.pid),
        }),
      );
      const caller = held?.caller?.pid ?? 0;
      expect(caller).toBeGreaterThan(0);
      // The crewmate's command is stopped: the wrapper that asked ends.
      process.kill(caller);
      await expect
        .poll(
          async () => {
            line.observe(pressed, await readProcesses());
            return line.snapshot().runs;
          },
          { timeout: 30_000 },
        )
        .toEqual([]);
      const released = readFileSync(join(dir, JOURNAL_FILE), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((entry) => JSON.parse(entry) as { event: string; why?: string })
        .filter((entry) => entry.event === "release");
      expect(released).toMatchObject([{ why: "it left the line: its caller ended" }]);
      // The wrapper that waited asks once more, hears its caller ended and stops,
      // while the line can still answer it; its program never started.
      await expect
        .poll(() => held !== undefined && alive(held.pid), { timeout: 30_000 })
        .toBe(false);
      expect(existsSync(ran)).toBe(false);
    } finally {
      channel.close();
      line.dispose();
    }
  });
});
