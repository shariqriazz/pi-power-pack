import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadSubagentCatalog,
  ownedByAnotherProcess,
  upsertSubagentCatalog,
  upsertSubagentCatalogBatch,
  type ArchivedSubagent,
} from "./src/catalog.ts";

function withAgentDir(run: () => void) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-storage-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("catalog updates keep records from every writer and track live owners", () => {
  withAgentDir(() => {
    const record = (id: string, extra = {}): ArchivedSubagent => ({
      id,
      title: id,
      cwd: "/tmp",
      status: "done",
      sessionFile: `/tmp/${id}.jsonl`,
      updatedAt: Date.now(),
      ...extra,
    });
    upsertSubagentCatalog(record("sa-a"));
    upsertSubagentCatalog(record("sa-b"));
    assert.deepEqual([...loadSubagentCatalog().keys()].sort(), ["sa-a", "sa-b"]);

    assert.equal(
      ownedByAnotherProcess(record("sa-c", { status: "running", ownerPid: process.pid, ownerHost: hostname() })),
      false,
    );
    assert.equal(
      ownedByAnotherProcess(record("sa-d", { status: "running", ownerPid: process.ppid, ownerHost: hostname() })),
      true,
    );
    assert.equal(
      ownedByAnotherProcess(record("sa-e", { status: "running", ownerPid: 2 ** 30, ownerHost: hostname() })),
      false,
    );
    assert.equal(
      ownedByAnotherProcess(record("sa-f", { status: "done", ownerPid: process.ppid, ownerHost: hostname() })),
      false,
    );
  });
});

test("catalog property: monotonic updatedAt merge and <= 512 size cap across batch/single upserts", () => {
  withAgentDir(() => {
    const rand = makeRng(0x5a70c1);
    const oracle = new Map<string, ArchivedSubagent>();
    const makeRecord = (id: string, updatedAt: number, title: string): ArchivedSubagent => ({
      id,
      title,
      cwd: "/tmp",
      status: updatedAt % 2 === 0 ? "done" : "running",
      sessionFile: `/tmp/${id}.jsonl`,
      updatedAt,
    });

    // Exercise out-of-order updates on overlapping ids.
    for (let step = 0; step < 60; step++) {
      const batchSize = 1 + Math.floor(rand() * 4);
      const batch: ArchivedSubagent[] = [];
      for (let i = 0; i < batchSize; i++) {
        const id = `sa-${Math.floor(rand() * 20)}`;
        const updatedAt = 1_000 + Math.floor(rand() * 500);
        const rec = makeRecord(id, updatedAt, `step-${step}-${i}`);
        batch.push(rec);
        const prev = oracle.get(id);
        if (!prev || prev.updatedAt <= rec.updatedAt) oracle.set(id, rec);
      }
      if (batch.length === 1) upsertSubagentCatalog(batch[0]!);
      else upsertSubagentCatalogBatch(batch);
    }
    const loaded = loadSubagentCatalog();
    assert.equal(loaded.size, oracle.size);
    for (const [id, expected] of oracle) {
      assert.equal(loaded.get(id)?.updatedAt, expected.updatedAt);
      assert.equal(loaded.get(id)?.title, expected.title);
    }

    // Overflow beyond 512 records keeps the 512 most recent entries.
    const bulk: ArchivedSubagent[] = [];
    for (let i = 0; i < 560; i++) {
      bulk.push(makeRecord(`bulk-${i}`, 10_000 + i, `bulk-${i}`));
    }
    upsertSubagentCatalogBatch(bulk);
    const capped = loadSubagentCatalog();
    assert.equal(capped.size, 512);
    assert.equal(capped.has("bulk-559"), true);
    assert.equal(capped.has("bulk-48"), true);
    assert.equal(capped.has("bulk-0"), false);
  });
});
