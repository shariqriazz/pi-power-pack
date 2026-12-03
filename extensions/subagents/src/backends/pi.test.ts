import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolvePiModel, settledOutcome } from "./pi.ts";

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
