import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel } from "../axi/channel";
import { hostEnv } from "../hostEnv";
import { windowsBash } from "../pi/windowsBash";
import { forkChildProcess } from "../sql/forkChildProcess";
import { JOURNAL_FILE, LoadLine } from "./loadLine";
import { readProcesses } from "./processResources";
import { WINDOWS_FFI_WORKER_SOURCE, WORKER_CONSTANTS } from "./windowsFfiSource";
import {
  createNodeProcessSpawner,
  WINDOWS_FFI_NODE_BOOTSTRAP,
  WindowsFfiWorkerClient,
} from "./windowsFfiWorker";

vi.setConfig({ testTimeout: 60_000 });

const windows = process.platform === "win32";
const AXI_BIN = resolve(__dirname, "../../../resources/axi-bin");
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {}
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe.skipIf(!windows)("Windows FFI worker stall recovery", () => {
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
