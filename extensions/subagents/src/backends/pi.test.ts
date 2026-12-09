import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { EventChannel } from "../backend.ts";
import childBridge, { BRIDGE_MARK, CHILD_BRIDGE_ENV, CHILD_CAPABILITY_ENV, CHILD_ENV } from "../child-bridge.ts";
import { childToolAllowed, resolvePiModel, settledOutcome } from "./pi.ts";
import { childArgs } from "./pi-process.ts";

const customModel = {
  provider: "openrouter",
  id: "meta/muse-spark-1.2-contributor",
} as Model<any>;

const registryWithoutCustomModel = {
  find: () => undefined,
  getAll: () => [],
} as unknown as ModelRegistry;

test("inherited custom models do not need to exist in the parent registry", () => {
  assert.equal(resolvePiModel(registryWithoutCustomModel, undefined, customModel), customModel);
  assert.equal(resolvePiModel(registryWithoutCustomModel, customModel.id, customModel), customModel);
  assert.equal(
    resolvePiModel(registryWithoutCustomModel, `${customModel.provider}/${customModel.id}`, customModel),
    customModel,
  );
});

test("unknown non-inherited models still fail closed", () => {
  assert.throws(
    () => resolvePiModel(registryWithoutCustomModel, "openrouter/not-configured", customModel),
    /Unknown model/,
  );
});

test("settledOutcome sums a run's usage per model since its start", () => {
  const assistant = (provider: string, model: string, input: number, output: number) => ({
    role: "assistant",
    provider,
    model,
    content: [{ type: "text", text: "answer" }],
    stopReason: "stop",
    usage: {
      input,
      output,
      cacheRead: 1,
      cacheWrite: 2,
      totalTokens: input + output + 3,
      cost: { input: input / 1000, output: output / 1000, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1000 },
    },
  });
  const messages = [
    assistant("older", "run", 999, 999),
    { role: "user", content: "go" },
    assistant("p1", "m1", 100, 10),
    { role: "toolResult", content: "ok" },
    assistant("p1", "m1", 200, 20),
    assistant("p2", "m2", 50, 5),
  ];
  const outcome = settledOutcome(messages, 1, undefined);
  const records = (outcome as { usageRecords?: Array<{ provider: string; model: string; usage: any }> }).usageRecords;
  assert.equal(records?.length, 2);
  const first = records!.find((r) => r.model === "m1")!;
  assert.equal(first.provider, "p1");
  assert.equal(first.usage.input, 300);
  assert.equal(first.usage.output, 30);
  assert.equal(first.usage.cacheRead, 2);
  assert.equal(first.usage.cacheWrite, 4);
  assert.equal(first.usage.totalTokens, 336);
  assert.equal(first.usage.cost.total, 0.33);
  const second = records!.find((r) => r.model === "m2")!;
  assert.equal(second.usage.totalTokens, 58);
  // The earlier run's message is out of scope even though it is on the same branch.
  assert.ok(!records!.some((r) => r.model === "run"));
  // A run without assistant usage attaches no records.
  const empty = settledOutcome([{ role: "user", content: "x" }], 0, undefined);
  assert.equal((empty as { usageRecords?: unknown }).usageRecords, undefined);
});

test("EventChannel replays buffered startup events and notifies onEnd once", () => {
  const channel = new EventChannel<string>();
  channel.push("first");
  channel.push("second");
  const seen: string[] = [];
  let ended = 0;
  channel.subscribe(
    (event) => seen.push(event),
    () => ended++,
  );
  channel.push("third");
  channel.end();
  channel.push("ignored");
  channel.end();
  assert.deepEqual(seen, ["first", "second", "third"]);
  assert.equal(ended, 1);
});

test("process-runtime bridge preserves answers starting with 'error:' and enforces capability parity", async () => {
  const saved = {
    child: process.env[CHILD_ENV],
    cap: process.env[CHILD_CAPABILITY_ENV],
    bridge: process.env[CHILD_BRIDGE_ENV],
  };
  process.env[CHILD_ENV] = "1";
  process.env[CHILD_CAPABILITY_ENV] = "read-only";
  process.env[CHILD_BRIDGE_ENV] = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, (...args: any[]) => any>();
    childBridge({
      on: (name: string, handler: any) => hooks.set(name, handler),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      getActiveTools: () => ["read", "bash", "write", "ask_parent"],
      setActiveTools: () => {},
    } as never);

    // Capability guard blocks write/bash identically to in-process childToolAllowed().
    assert.equal(childToolAllowed("read", "read-only"), true);
    assert.equal(childToolAllowed("bash", "read-only"), false);
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }), undefined);
    assert.equal(hooks.get("tool_call")!({ toolName: "bash" })?.block, true);

    // JSON bridge envelope keeps literal answers beginning with "error:" intact.
    const askTool = tools.get("ask_parent");
    const reply = await askTool.execute("t1", { question: "What failed?" }, undefined, undefined, {
      ui: {
        input: async (prompt: string) => {
          assert.ok(prompt.startsWith(BRIDGE_MARK));
          return JSON.stringify({ ok: true, value: "error: ECONNREFUSED on port 5432" });
        },
      },
    });
    assert.match(reply.content[0].text, /error: ECONNREFUSED on port 5432/);

    // Explicit { ok: false, error } rejects cleanly.
    await assert.rejects(
      askTool.execute("t2", { question: "Blocked?" }, undefined, undefined, {
        ui: {
          input: async () => JSON.stringify({ ok: false, error: "parent cancelled" }),
        },
      }),
      /parent cancelled/,
    );
  } finally {
    for (const [k, v] of [
      [CHILD_ENV, saved.child],
      [CHILD_CAPABILITY_ENV, saved.cap],
      [CHILD_BRIDGE_ENV, saved.bridge],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const args = childArgs(
    {
      prompt: "inspect",
      title: "review",
      origin: "model",
      cwd: "/tmp",
      capability: "read-only",
      agentType: "explore",
      isolation: "none",
      maxConcurrent: 4,
      childOptions: { runtime: "process", skills: false, contextFiles: false, extensions: false },
      parent: { parentCwd: "/tmp", projectTrusted: false },
    },
    customModel,
    undefined,
  );
  assert.ok(args.includes("--no-approve"));
  assert.ok(args.includes("--no-skills"));
  assert.ok(args.includes("--no-context-files"));
  assert.ok(args.includes("--no-extensions"));
});
