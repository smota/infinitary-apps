import { EventEmitter } from "node:events";
import { WindowsFfiWorkerClient } from "@core/placed/windowsFfiWorker";
import { beforeEach, describe, expect, it, vi } from "vitest";

class FakeUtilityChild extends EventEmitter {
  pid: number | undefined;
  readonly posted: unknown[] = [];
  killCalls = 0;
  killHandler: () => boolean = () => {
    queueMicrotask(() => this.emit("exit", 1));
    return true;
  };

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  kill(): boolean {
    this.killCalls += 1;
    return this.killHandler();
  }
}

const forked: FakeUtilityChild[] = [];
const nextFake = vi.hoisted(() => ({ queue: [] as FakeUtilityChild[] }));

vi.mock("electron", () => ({
  utilityProcess: {
    fork: () => {
      const child = nextFake.queue.shift() ?? new FakeUtilityChild();
      forked.push(child);
      return child;
    },
  },
}));

import { createWindowsFfiProcessSpawner } from "./windowsFfiProcess";

describe("WindowsFfiWorkerClient + adapter retirement", () => {
  beforeEach(() => {
    forked.length = 0;
    nextFake.queue.length = 0;
  });

  it("holds the slot on Electron fatal error and single-flight refused kill until exit, then recovers", async () => {
    const firstChild = new FakeUtilityChild();
    let killAttempts = 0;
    firstChild.killHandler = () => {
      killAttempts += 1;
      return killAttempts >= 2;
    };
    const secondChild = new FakeUtilityChild();
    secondChild.pid = 102;
    nextFake.queue.push(firstChild, secondChild);

    const client = new WindowsFfiWorkerClient(200, createWindowsFfiProcessSpawner("fake.js"));
    const first = client.readTable();
    firstChild.pid = 101;
    firstChild.emit("spawn");

    // Fatal error before exit must NOT release the slot prematurely.
    firstChild.emit("error", new Error("fatal V8 error"));
    expect(forked).toHaveLength(1);

    // Timeout triggers kill(), which returns false first, then true on single-flight retry.
    expect(await first).toBeNull();
    const second = client.readTable();
    // Slot must still be held while firstChild has not emitted exit.
    expect(forked).toHaveLength(1);

    await vi.waitFor(() => expect(killAttempts).toBe(2));
    firstChild.emit("exit", 1);

    await vi.waitFor(() => expect(forked).toHaveLength(2));
    const req = secondChild.posted[0] as { id: number };
    secondChild.emit("message", { id: req.id, value: [] });
    expect(await second).toEqual([]);
    client.dispose();
  });

  it("keeps kill retry single-flight when dispose() is called while a retry is pending", async () => {
    const stuck = new FakeUtilityChild();
    stuck.killHandler = () => false;
    nextFake.queue.push(stuck);

    const client = new WindowsFfiWorkerClient(30, createWindowsFfiProcessSpawner("fake.js"));
    const pending = client.readTable();
    stuck.pid = 401;
    stuck.emit("spawn");

    expect(await pending).toBeNull();
    expect(stuck.killCalls).toBe(1);
    // Calling dispose() while a retry timer is pending replaces the timer rather than doubling it.
    client.dispose();
    expect(stuck.killCalls).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(stuck.killCalls).toBe(3);
    stuck.emit("exit", 1);
  });

  it("carries pending-launch kill through spawn and retires on exit", async () => {
    const pending = new FakeUtilityChild();
    pending.killHandler = () => {
      if (pending.pid === undefined) return false;
      queueMicrotask(() => pending.emit("exit", 1));
      return true;
    };
    const replacement = new FakeUtilityChild();
    replacement.pid = 302;
    nextFake.queue.push(pending, replacement);

    const client = new WindowsFfiWorkerClient(120, createWindowsFfiProcessSpawner("fake.js"));
    const first = client.readTable();
    // Timeout occurs while launch is still pending (pid undefined, not spawned).
    expect(await first).toBeNull();
    expect(pending.killCalls).toBe(1);

    const second = client.readTable();
    // Still waiting for pending to spawn and exit.
    expect(forked).toHaveLength(1);

    // Spawn completes later; adapter must re-issue kill() and retire on exit.
    pending.pid = 301;
    pending.emit("spawn");
    expect(pending.killCalls).toBe(2);
    await vi.waitFor(() => expect(forked).toHaveLength(2));
    const req = replacement.posted[0] as { id: number };
    replacement.emit("message", { id: req.id, value: [] });
    expect(await second).toEqual([]);
    client.dispose();
  });
});
