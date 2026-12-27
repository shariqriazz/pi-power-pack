/**
 * End-to-end tests for SubagentManager using a scripted Pi stub backend
 * plus targeted lifecycle, concurrency, and property tests.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { EventChannel, type SubagentBackend, type SubagentSession } from "./src/backend.ts";
import { makeStubBackend } from "./test-support/stub.ts";
import { SendError, type ParentContext, type SpawnTask, type SubagentEvent } from "./src/domain.ts";
import { createSubagentManager, type SubagentManagerShape } from "./src/manager.ts";

function createTestManager(cadenceMs = 10) {
  return createSubagentManager(
    makeStubBackend({
      defaultModelLabel: "test-provider/test-model",
      contextWindow: 272_000,
      toolName: "bash",
      cadenceMs,
    }),
  );
}

const parent: ParentContext = {
  parentCwd: process.cwd(),
  projectTrusted: false,
};

function task(prompt: string, maxConcurrent = 4): SpawnTask {
  return {
    prompt,
    title: "test",
    origin: "model",
    cwd: process.cwd(),
    capability: "all",
    agentType: "general-purpose",
    isolation: "none",
    maxConcurrent,
    parent,
  };
}

async function withManager(run: (manager: SubagentManagerShape) => Promise<void>, cadenceMs = 10) {
  const manager = createTestManager(cadenceMs);
  try {
    await run(manager);
  } finally {
    await manager.disposeAll();
  }
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("stub subagent completes and delivers a final result", async () => {
  await withManager(async (manager) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    const running: string[][] = [];
    manager.view.setOnRunning((snaps) => running.push(snaps.map((s) => s.id)));
    manager.view.setOnSettled((snap, consumed) => settled.push({ id: snap.id, consumed }));

    const snap = await manager.spawn(task("Say hello to the tests"));
    assert.equal(snap.status, "running");
    assert.ok(snap.meta.sessionFilePath);
    assert.deepEqual(running, [[snap.id]]);

    await manager.waitFor([snap.id]);
    const done = manager.view.get(snap.id);
    assert.ok(done);
    assert.equal(done.status, "done");
    assert.match(done.finalText, /\[stub:pi\] completed: Say hello to the tests/);
    assert.ok(done.turns >= 2);
    assert.ok(done.transcript.some((item) => item.kind === "toolResult"));
    // The waitFor marked the settle as consumed.
    assert.deepEqual(settled, [{ id: snap.id, consumed: true }]);
  });
});

test("FAIL: prompts settle as errors; unconsumed settles are delivered", async () => {
  await withManager(async (manager) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    manager.view.setOnSettled((snap, consumed) => settled.push({ id: snap.id, consumed }));

    const snap = await manager.spawn(task("FAIL: blow up please"));
    // Poll without wait-interest so the settle is delivered unconsumed.
    while (manager.view.get(snap.id)?.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const failed = manager.view.get(snap.id);
    assert.equal(failed?.status, "error");
    assert.match(failed?.errorText ?? "", /task failed/);
    assert.deepEqual(settled, [{ id: snap.id, consumed: false }]);
  });
});

test("manager disposal persists running agents as interrupted without delivering them", async () => {
  const manager = createTestManager();
  const settled: Array<{ status: string; consumed: boolean; error?: string }> = [];
  manager.view.setOnSettled((snap, consumed) => {
    settled.push({ status: snap.status, consumed, error: snap.errorText });
  });
  const snap = await manager.spawn(task("Long running shutdown task"));
  assert.equal(snap.status, "running");

  await manager.disposeAll();

  assert.deepEqual(settled, [{ status: "cancelled", consumed: true, error: "Run was aborted" }]);
  assert.equal(snap.status, "cancelled");
  assert.equal(snap.errorText, "Run was aborted");
});

test("cancel interrupts a running stub subagent", async () => {
  await withManager(async (manager) => {
    const snap = await manager.spawn(task("Long running task"));
    const report = await manager.cancel([snap.id]);
    assert.deepEqual(report, [{ id: snap.id, title: "test", status: "cancelled", cancelled: true }]);
    assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
  });
});

test("the concurrency cap rejects a fifth running subagent", async () => {
  await withManager(async (manager) => {
    const spawns = await Promise.all([1, 2, 3, 4].map((n) => manager.spawn(task(`Task ${n}`))));
    assert.equal(spawns.length, 4);
    await assert.rejects(manager.spawn(task("Task 5")), /Max 4 Pi subagents/);
  });
});

test("batch spawn returns running children without consuming their eventual results", async () => {
  await withManager(async (manager) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    const runningBatches: number[] = [];
    manager.view.setOnRunning((snaps) => runningBatches.push(snaps.length));
    manager.view.setOnSettled((snap, consumed) => settled.push({ id: snap.id, consumed }));

    const spawned = await manager.spawnBatch([task("Task 1"), task("Task 2"), task("Task 3")]);
    assert.equal(spawned.length, 3);
    assert.deepEqual(runningBatches, [3]);
    assert.ok(spawned.every((snapshot) => snapshot.status === "running"));
    await assert.rejects(manager.spawnBatch([task("Task 4"), task("Task 5")]), /Cannot start 2 tasks atomically/);
    assert.equal(manager.view.size(), 3);

    while (manager.view.list().some((snapshot) => snapshot.status === "running")) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(settled.length, 3);
    assert.ok(settled.every((entry) => entry.consumed === false));
  });
});

test("spawnBatch early rejection disposes slow siblings without leaking entries or settlements (DA-07)", async () => {
  const disposedIds: string[] = [];
  const backend: SubagentBackend = {
    async spawn(t) {
      if (t.prompt === "fail") {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("boom");
      }
      const delay = t.prompt === "slow" ? 45 : 2;
      await new Promise((resolve) => setTimeout(resolve, delay));
      const events = new EventChannel<SubagentEvent>();
      if (t.prompt === "fast") {
        // Settle immediately before the failing sibling throws.
        events.push({ _tag: "RunStarted" });
        events.push({ _tag: "RunSettled", outcome: { _tag: "Completed", finalText: "fast done" } });
      }
      return {
        meta: () => ({ origin: t.origin }),
        subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
        send: async () => {},
        interrupt: async () => {},
        dispose: async () => {
          disposedIds.push(t.prompt);
          events.end();
        },
      };
    },
  };
  const manager = createSubagentManager(backend);
  const settled: string[] = [];
  const running: string[] = [];
  manager.view.setOnRunning((snaps) => running.push(...snaps.map((s) => s.id)));
  manager.view.setOnSettled((snap) => settled.push(snap.id));

  try {
    await assert.rejects(manager.spawnBatch([task("fast"), task("fail"), task("slow")]), /boom/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(manager.view.size(), 0);
    assert.deepEqual(settled, []);
    assert.deepEqual(running, []);
    assert.deepEqual(disposedIds.sort(), ["fast", "slow"]);
  } finally {
    await manager.disposeAll();
  }
});

test("cancel force-settles and closes without deadlocking when interrupt() rejects (DA-09 + DA-08)", async () => {
  let disposed = 0;
  const events = new EventChannel<SubagentEvent>();
  const backend: SubagentBackend = {
    async spawn(t): Promise<SubagentSession> {
      return {
        meta: () => ({ origin: t.origin }),
        subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
        send: async () => {
          throw new SendError({ message: "Subagent session is closed." });
        },
        interrupt: async () => {
          throw new Error("interrupt exploded");
        },
        dispose: async () => {
          disposed++;
          events.end();
        },
      };
    },
  };
  const manager = createSubagentManager(backend);
  const settledErrors: Array<string | undefined> = [];
  manager.view.setOnSettled((snap) => settledErrors.push(snap.errorText));

  try {
    const snap = await manager.spawn(task("hang"));
    assert.equal(manager.view.isLiveSendable(snap.id), true);
    const report = await manager.cancel([snap.id]);
    assert.equal(report[0]?.status, "cancelled");
    assert.equal(disposed, 1);
    assert.equal(manager.view.isLiveSendable(snap.id), false);
    assert.match(settledErrors[0] ?? "", /Interrupt failed; session was force-disposed/);
    await assert.rejects(manager.send(snap.id, "retry"), /closed/);
  } finally {
    await manager.disposeAll();
  }
});

test("idle restarts respect the concurrency cap and invoke onRunning (DA-24)", async () => {
  await withManager(async (manager) => {
    const runningEvents: string[] = [];
    manager.view.setOnRunning((snaps) => runningEvents.push(...snaps.map((s) => s.id)));
    const settled = await manager.spawn(task("early finisher"));
    await manager.waitFor([settled.id]);
    await Promise.all([1, 2, 3, 4].map((n) => manager.spawn(task(`Task ${n}`))));
    await assert.rejects(manager.send(settled.id, "go again"), /Max 4 Pi subagents/);
    assert.equal(manager.view.get(settled.id)?.status, "done");
    assert.equal(runningEvents.filter((id) => id === settled.id).length, 1);
  });
});

test("send steers an idle subagent into another turn and fires onRunning", async () => {
  await withManager(async (manager) => {
    const runningEvents: string[] = [];
    manager.view.setOnRunning((snaps) => runningEvents.push(...snaps.map((s) => s.id)));
    const snap = await manager.spawn(task("First turn"));
    await manager.waitFor([snap.id]);
    const afterFirst = manager.view.get(snap.id);
    assert.equal(afterFirst?.status, "done");

    await manager.send(snap.id, "Second turn");
    assert.equal(manager.view.get(snap.id)?.status, "running");
    assert.equal(runningEvents.filter((id) => id === snap.id).length, 2);
    await manager.waitFor([snap.id]);
    const afterSecond = manager.view.get(snap.id);
    assert.equal(afterSecond?.status, "done");
    assert.match(afterSecond?.finalText ?? "", /Second turn/);
  });
});

test("a settled run's usage reaches the usage hook once per run", async () => {
  await withManager(async (manager) => {
    const records: Array<{ id: string; input: number }> = [];
    manager.view.setOnUsage((snap, usage) => {
      for (const record of usage) records.push({ id: snap.id, input: record.usage.input });
    });
    const snap = await manager.spawn(task("usage accounting"));
    await manager.waitFor([snap.id]);
    assert.deepEqual(records, [{ id: snap.id, input: 100 }]);
    // A second run reports only its own usage, not the first run's again.
    await manager.send(snap.id, "again");
    await manager.waitFor([snap.id]);
    assert.deepEqual(records, [
      { id: snap.id, input: 100 },
      { id: snap.id, input: 200 },
    ]);
  });
});

test("manager property (P-04): concurrency cap, single-settle per run, and zero batch leaks across random operations", async () => {
  const rand = makeRng(0xdecaf04);
  const maxConcurrent = 3;
  let seq = 0;

  interface FakeController {
    id: string;
    events: EventChannel<SubagentEvent>;
    closed: boolean;
    settledRun: boolean;
  }
  const controllers = new Map<string, FakeController>();

  const backend: SubagentBackend = {
    async spawn(t) {
      const delay = Math.floor(rand() * 8);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (t.prompt.startsWith("REJECT:")) throw new Error("spawn rejected");
      const key = `fake-${++seq}`;
      const events = new EventChannel<SubagentEvent>();
      const ctrl: FakeController = { id: key, events, closed: false, settledRun: false };
      controllers.set(t.preferredId ?? key, ctrl);
      events.push({ _tag: "RunStarted" });
      return {
        meta: () => ({ origin: t.origin }),
        subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
        send: async (text) => {
          if (ctrl.closed) throw new SendError({ message: "Subagent session is closed." });
          ctrl.settledRun = false;
          events.push({ _tag: "RunStarted" });
          if (text === "AUTO") {
            ctrl.settledRun = true;
            events.push({ _tag: "RunSettled", outcome: { _tag: "Completed", finalText: "auto" } });
          }
        },
        interrupt: async () => {
          if (ctrl.closed || ctrl.settledRun) return;
          ctrl.settledRun = true;
          events.push({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
        },
        dispose: async () => {
          ctrl.closed = true;
          events.end();
        },
      };
    },
  };

  const manager = createSubagentManager(backend);
  const settleCounts = new Map<string, number>();
  let maxObservedRunning = 0;
  const checkInvariant = () => {
    const running = manager.view.list().filter((s) => s.status === "running").length;
    if (running > maxObservedRunning) maxObservedRunning = running;
    assert.ok(running <= maxConcurrent, `running ${running} exceeded maxConcurrent ${maxConcurrent}`);
  };
  manager.view.subscribe(checkInvariant);
  manager.view.setOnSettled((snap) => {
    settleCounts.set(snap.id, (settleCounts.get(snap.id) ?? 0) + 1);
  });

  try {
    for (let step = 0; step < 35; step++) {
      const op = Math.floor(rand() * 5);
      const list = manager.view.list();
      if (op === 0) {
        const id = `p04-${step}`;
        const prompt = rand() < 0.25 ? "REJECT:single" : `ok-${step}`;
        await manager.spawn({ ...task(prompt, maxConcurrent), preferredId: id }).catch(() => undefined);
      } else if (op === 1) {
        const count = 2 + Math.floor(rand() * 2);
        const batch = Array.from({ length: count }, (_, i) => ({
          ...task(rand() < 0.35 ? `REJECT:b-${step}-${i}` : `b-${step}-${i}`, maxConcurrent),
          preferredId: `p04-b-${step}-${i}`,
        }));
        const beforeIds = new Set(manager.view.list().map((s) => s.id));
        try {
          await manager.spawnBatch(batch);
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 12));
          for (const item of batch) {
            assert.equal(
              beforeIds.has(item.preferredId!) || !manager.view.get(item.preferredId!),
              true,
              `failed batch leaked ${item.preferredId}`,
            );
          }
        }
      } else if (op === 2 && list.length > 0) {
        const target = list[Math.floor(rand() * list.length)]!;
        const ctrl = controllers.get(target.id);
        if (ctrl && !ctrl.closed && target.status === "running" && !ctrl.settledRun) {
          const before = settleCounts.get(target.id) ?? 0;
          ctrl.settledRun = true;
          const fail = rand() < 0.4;
          ctrl.events.push({
            _tag: "RunSettled",
            outcome: fail ? { _tag: "Failed", errorText: "err" } : { _tag: "Completed", finalText: `done-${step}` },
          });
          // Duplicate RunSettled for the same run must be ignored.
          ctrl.events.push({
            _tag: "RunSettled",
            outcome: { _tag: "Completed", finalText: "duplicate" },
          });
          assert.equal(settleCounts.get(target.id), before + 1);
          assert.equal(manager.view.get(target.id)?.finalText, fail ? "" : `done-${step}`);
        }
      } else if (op === 3 && list.length > 0) {
        const target = list[Math.floor(rand() * list.length)]!;
        await manager.cancel([target.id]).catch(() => undefined);
      } else if (op === 4 && list.length > 0) {
        const target = list[Math.floor(rand() * list.length)]!;
        await manager.send(target.id, `follow-${step}`).catch(() => undefined);
      }
      checkInvariant();
    }
    assert.ok(maxObservedRunning <= maxConcurrent);
  } finally {
    await manager.disposeAll();
  }
});

test("failed restart send does not overwrite a concurrent cancellation or settlement", async () => {
  let rejectSend!: (error: Error) => void;
  let sendCount = 0;
  const backend: SubagentBackend = {
    spawn: async (t) => {
      const events = new EventChannel<SubagentEvent>();
      events.push({ _tag: "RunSettled", outcome: { _tag: "Completed", finalText: "first" } });
      return {
        meta: () => ({ origin: t.origin }),
        subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
        send: async () => {
          sendCount++;
          await new Promise<void>((_resolve, reject) => {
            rejectSend = reject;
          });
        },
        interrupt: async () => {
          events.push({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
        },
        dispose: async () => {
          events.end();
        },
      };
    },
  };
  const manager = createSubagentManager(backend);
  try {
    const snap = await manager.spawn(task("initial"));
    assert.equal(manager.get(snap.id)?.status, "done");
    const restart = manager.send(snap.id, "follow-up");
    assert.equal(sendCount, 1);
    assert.equal(manager.get(snap.id)?.status, "running");
    await manager.cancel([snap.id]);
    assert.equal(manager.get(snap.id)?.status, "cancelled");
    rejectSend(new Error("aborted while sending"));
    await assert.rejects(restart, /aborted while sending/);
    assert.equal(manager.get(snap.id)?.status, "cancelled");
  } finally {
    await manager.disposeAll();
  }
});
