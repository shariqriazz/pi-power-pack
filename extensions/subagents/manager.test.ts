/**
 * End-to-end smoke tests for SubagentManager using a scripted Pi stub backend.
 * Production uses the real in-process/process Pi backend.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { SubagentBackend } from "./src/backend.ts";
import { makeStubBackend } from "./test-support/stub.ts";
import type { BackendName, ParentContext, SpawnTask } from "./src/domain.ts";
import { createSubagentManager, type SubagentManagerShape } from "./src/manager.ts";

function createTestManager() {
  const backends: SubagentBackend[] = [
    makeStubBackend({
      backend: "pi",
      defaultModelLabel: "test-provider/test-model",
      contextWindow: 272_000,
      toolName: "bash",
      cadenceMs: 30,
    }),
  ];
  return createSubagentManager(
    new Map<BackendName, SubagentBackend>(backends.map((backend) => [backend.name, backend])),
  );
}

const parent: ParentContext = {
  parentCwd: process.cwd(),
  projectTrusted: false,
};

function task(prompt: string): SpawnTask {
  return {
    prompt,
    title: "test",
    origin: "model",
    cwd: process.cwd(),
    capability: "all",
    agentType: "general-purpose",
    isolation: "none",
    maxConcurrent: 4,
    parent,
  };
}

async function withManager(run: (manager: SubagentManagerShape) => Promise<void>) {
  const manager = createTestManager();
  try {
    await run(manager);
  } finally {
    await manager.disposeAll();
  }
}

test("active read model excludes persisted historical snapshots", async () => {
  await withManager(async (manager) => {
    assert.deepEqual(manager.view.active(), []);
  });
});

test("stub subagent completes and delivers a final result", async () => {
  await withManager(async (manager) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    manager.view.setOnSettled((snap, consumed) => settled.push({ id: snap.id, consumed }));

    const snap = await manager.spawn("pi", task("Say hello to the tests"));
    assert.equal(snap.status, "running");
    assert.equal(snap.backend, "pi");
    assert.ok(snap.meta.sessionFilePath);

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

    const snap = await manager.spawn("pi", task("FAIL: blow up please"));
    // Poll without wait-interest so the settle is delivered unconsumed.
    while (manager.view.get(snap.id)?.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 50));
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
  const snap = await manager.spawn("pi", task("Long running shutdown task"));
  assert.equal(snap.status, "running");

  await manager.disposeAll();

  assert.deepEqual(settled, [{ status: "cancelled", consumed: true, error: "Run was aborted" }]);
  assert.equal(snap.status, "cancelled");
  assert.equal(snap.errorText, "Run was aborted");
});

test("cancel interrupts a running stub subagent", async () => {
  await withManager(async (manager) => {
    const snap = await manager.spawn("pi", task("Long running task"));
    const report = await manager.cancel([snap.id]);
    assert.deepEqual(report, [{ id: snap.id, title: "test", status: "cancelled", cancelled: true }]);
    assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
  });
});

test("the concurrency cap rejects a fifth running subagent", async () => {
  await withManager(async (manager) => {
    const spawns = await Promise.all([1, 2, 3, 4].map((n) => manager.spawn("pi", task(`Task ${n}`))));
    assert.equal(spawns.length, 4);
    await assert.rejects(manager.spawn("pi", task("Task 5")), /Max 4 Pi subagents/);
  });
});

test("concurrency groups enforce independent project pools", async () => {
  await withManager(async (manager) => {
    const grouped = (prompt: string, group: string): SpawnTask => ({
      ...task(prompt),
      maxConcurrent: 1,
      concurrencyGroup: group,
    });
    await manager.spawn("pi", grouped("Project A", "project-a"));
    await manager.spawn("pi", grouped("Project B", "project-b"));
    await assert.rejects(manager.spawn("pi", grouped("Project A second", "project-a")), /Max 1 Pi subagents/);
  });
});

test("batch spawn returns running children without consuming their eventual results", async () => {
  await withManager(async (manager) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    manager.view.setOnSettled((snap, consumed) => settled.push({ id: snap.id, consumed }));

    const spawned = await manager.spawnBatch("pi", [task("Task 1"), task("Task 2"), task("Task 3")]);
    assert.equal(spawned.length, 3);
    assert.ok(spawned.every((snapshot) => snapshot.status === "running"));
    await assert.rejects(manager.spawnBatch("pi", [task("Task 4"), task("Task 5")]), /Cannot start 2 tasks atomically/);
    assert.equal(manager.view.size(), 3);

    while (manager.view.list().some((snapshot) => snapshot.status === "running")) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(settled.length, 3);
    assert.ok(settled.every((entry) => entry.consumed === false));
  });
});

test("idle restarts respect the concurrency cap", async () => {
  await withManager(async (manager) => {
    const settled = await manager.spawn("pi", task("early finisher"));
    await manager.waitFor([settled.id]);
    await Promise.all([1, 2, 3, 4].map((n) => manager.spawn("pi", task(`Task ${n}`))));
    await assert.rejects(manager.send(settled.id, "go again"), /Max 4 Pi subagents/);
    assert.equal(manager.view.get(settled.id)?.status, "done");
  });
});

test("send steers an idle subagent into another turn", async () => {
  await withManager(async (manager) => {
    const snap = await manager.spawn("pi", task("First turn"));
    await manager.waitFor([snap.id]);
    const afterFirst = manager.view.get(snap.id);
    assert.equal(afterFirst?.status, "done");

    await manager.send(snap.id, "Second turn");
    // Readers see the restart immediately, not the previous result.
    assert.equal(manager.view.get(snap.id)?.status, "running");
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
    const snap = await manager.spawn("pi", task("usage accounting"));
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
