/**
 * Real AgentSession + Pi faux-provider contract tests.
 * Verifies cross-extension behavior against Pi's actual runtime event shapes
 * rather than hand-rolled mocks.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import goalExtension from "../goal/extension.ts";
import { installFusionReview } from "../subagents/src/fusion.ts";
import { settlementDelivery } from "./settlement-delivery.ts";

async function withSession(
  extensionFactories: InlineExtension[],
  run: (ctx: {
    session: Awaited<ReturnType<typeof createAgentSession>>["session"];
    faux: ReturnType<typeof registerFauxProvider>;
    dir: string;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-contract-test-"));
  const faux = registerFauxProvider({
    provider: `faux-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    models: [{ id: "contract-model", input: ["text", "image"], contextWindow: 128_000, maxTokens: 4_096 }],
  });
  const fauxModel = faux.getModel();
  const fauxAuthExt: InlineExtension = (pi: ExtensionAPI) => {
    pi.registerProvider(fauxModel.provider, {
      apiKey: "faux-key",
      api: fauxModel.api,
      baseUrl: fauxModel.baseUrl,
      models: [
        {
          id: fauxModel.id,
          name: fauxModel.name,
          reasoning: fauxModel.reasoning,
          input: fauxModel.input,
          cost: fauxModel.cost,
          contextWindow: fauxModel.contextWindow,
          maxTokens: fauxModel.maxTokens,
        },
      ],
    });
  };
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    extensionFactories: [fauxAuthExt, ...extensionFactories],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(dir, dir);
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    resourceLoader,
    sessionManager,
    model: faux.getModel(),
    noTools: "builtin",
  });
  await session.bindExtensions({ mode: "print" });
  try {
    await run({ session, faux, dir });
  } finally {
    session.dispose();
    faux.unregister();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("Fusion pauses after repeated shell failure and delivers the lead decision before more work", async () => {
  const questions: string[] = [];
  const checkpoint: InlineExtension = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "edit",
      label: "Test edit",
      description: "Simulate a successful fix attempt",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "Applied" }], details: {} };
      },
    });
    installFusionReview(pi, 40, async (question) => {
      questions.push(question);
      return "Use the supported API";
    });
    pi.registerTool({
      name: "bash",
      label: "Test shell",
      description: "Simulate a failed check",
      parameters: Type.Object({ command: Type.String() }),
      async execute() {
        throw new Error("old API rejected");
      },
    });
  };
  await withSession([checkpoint], async ({ session, faux }) => {
    let received = false;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "check" })]),
      fauxAssistantMessage([fauxToolCall("bash", { command: "check" })]),
      (context) => {
        received = JSON.stringify(context.messages).includes("Use the supported API");
        return fauxAssistantMessage("RESULT: BLOCKED (API mismatch)");
      },
    ]);
    await session.prompt("Verify changes.");
    assert.equal(questions.length, 1);
    assert.match(questions[0], /Repeated shell failure: check/);
    assert.ok(received);

    // A failed reproduction followed by two fix attempts should escalate only after the retry.
    questions.length = 0;
    let afterFirstFix = -1;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "check" })]),
      fauxAssistantMessage([fauxToolCall("edit", {})]),
      fauxAssistantMessage([fauxToolCall("bash", { command: "check" })]),
      () => {
        afterFirstFix = questions.length;
        return fauxAssistantMessage([fauxToolCall("edit", {})]);
      },
      fauxAssistantMessage([fauxToolCall("bash", { command: "check" })]),
      fauxAssistantMessage("RESULT: BLOCKED (still failing)"),
    ]);
    await session.prompt("Reproduce and fix.");
    assert.equal(afterFirstFix, 0);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /Repeated shell failure: check/);
  });
});

test("real Pi session.abort() produces stopReason=aborted and pauses an active Goal without restarting", async () => {
  let abortNow: (() => void) | undefined;
  const slowToolExt: InlineExtension = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "slow_probe",
      label: "Slow Probe",
      description: "Wait until aborted.",
      parameters: Type.Object({}),
      async execute(_id, _params, signal) {
        abortNow?.();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "stopped" }], details: {} };
      },
    });
  };

  await withSession([goalExtension, slowToolExt], async ({ session, faux }) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("create_goal", { objective: "Finish release" })]),
      fauxAssistantMessage([fauxToolCall("slow_probe", {})]),
      async (_ctx, options) => {
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) return resolve();
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("aborted", { stopReason: "aborted" });
      },
      fauxAssistantMessage("unexpected restart"),
    ]);

    abortNow = () => {
      setTimeout(() => void session.abort(), 15);
    };
    await session.prompt("Create a goal and probe.");
    // Wait past goal's 100ms continuation timer to confirm no automatic restart happens.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const goalEntries = session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "goal-state");
    const latest = (
      goalEntries.at(-1) as { data?: { goal?: { status?: string; continuationSuppressed?: { reason?: string } } } }
    )?.data?.goal;
    assert.equal(latest?.status, "paused");
    assert.equal(latest?.continuationSuppressed?.reason, "interrupted");
    assert.ok(faux.state.callCount <= 3, `expected no automatic restart, got ${faux.state.callCount} calls`);
  });
});

test("real Pi agent_before_settle delivers queued settlementDelivery messages in the same run", async () => {
  const events: string[] = [];
  const producerExt: InlineExtension = (pi: ExtensionAPI) => {
    const deliver = settlementDelivery(pi);
    pi.on("agent_settled", () => {
      events.push("agent_settled");
    });
    pi.registerTool({
      name: "queue_result",
      label: "Queue Result",
      description: "Queue an async settlement message during the active run.",
      parameters: Type.Object({}),
      async execute() {
        deliver({ customType: "contract-result", content: "Background job finished.", display: true }, "job-1");
        return { content: [{ type: "text", text: "started" }], details: {} };
      },
    });
  };

  await withSession([producerExt], async ({ session, faux }) => {
    let sawQueuedResult = false;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("queue_result", {})]),
      fauxAssistantMessage("Waiting for background job."),
      (context) => {
        const serialized = JSON.stringify(context.messages);
        sawQueuedResult = serialized.includes("Background job finished.");
        return fauxAssistantMessage("Handled background job.");
      },
    ]);

    await session.prompt("Start the job.");
    assert.equal(sawQueuedResult, true, "queued settlement should arrive before settlement in the same run");
    assert.deepEqual(events, ["agent_settled"], "session settles only once after the continuation finishes");
  });
});
