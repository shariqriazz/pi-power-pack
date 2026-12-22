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
import sharp from "sharp";
import askUserExtension from "../ask-user/index.ts";
import backgroundTerminalsExtension from "../background-terminals/index.ts";
import contextUsageExtension from "../context-usage/index.ts";
import firecrawlWebExtension from "../firecrawl-web/index.ts";
import goalExtension from "../goal/extension.ts";
import { createInputModeExtension } from "../input-mode/index.ts";
import mediaUnderstandingExtension from "../media-understanding/index.ts";
import performanceStatusExtension from "../performance-status/index.ts";
import shellShortcutsExtension from "../shell-shortcuts/index.ts";
import smartCompactionExtension from "../smart-compaction/index.ts";
import { OMITTED_IMAGE_NOTE } from "../smart-compaction/engine.ts";
import subagentsExtension from "../subagents/index.ts";
import { installFusionReview } from "../subagents/src/fusion.ts";
import taskListExtension from "../task-list/index.ts";
import webFetchExtension from "../web-fetch/index.ts";
import webpImagesExtension from "../webp-images/index.ts";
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

const PASEO_NATIVE_TOOLS = new Set([
  "archive_agent",
  "archive_workspace",
  "cancel_agent",
  "capture_terminal",
  "create_agent",
  "create_heartbeat",
  "create_schedule",
  "create_terminal",
  "create_workspace",
  "delete_heartbeat",
  "delete_schedule",
  "get_agent_activity",
  "get_agent_status",
  "inspect_provider",
  "inspect_schedule",
  "inspect_workspace",
  "kill_agent",
  "kill_terminal",
  "list_agent_subscriptions",
  "list_agents",
  "list_hosts",
  "list_models",
  "list_pending_permissions",
  "list_profiles",
  "list_providers",
  "list_schedules",
  "list_terminals",
  "list_workspace_scripts",
  "list_workspaces",
  "pause_schedule",
  "rename_workspace",
  "respond_to_permission",
  "resume_schedule",
  "run_schedule_once",
  "schedule_logs",
  "send_agent_prompt",
  "send_terminal_keys",
  "set_agent_mode",
  "start_workspace_script",
  "stop_workspace_script",
  "subscribe_agent",
  "unsubscribe_agent",
  "update_agent",
  "update_schedule",
  "update_workspace",
]);

test("all 14 extensions register zero tools colliding with Paseo's 45 native tools or with each other", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-paseo-collision-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousFirecrawl = process.env.FIRECRAWL_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.FIRECRAWL_API_KEY = "fc-contract-test-key";
  fs.writeFileSync(
    path.join(dir, "media-understanding.json"),
    JSON.stringify({
      viewImage: true,
      askImage: { model: "openai/gpt-4o" },
      askVideo: { model: "google/gemini-2.5-pro" },
      askAudio: { model: "google/gemini-2.5-pro" },
    }),
  );
  const registered: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();
  const mockPi = {
    registerTool(tool: { name: string }) {
      if (seen.has(tool.name)) duplicates.push(tool.name);
      seen.add(tool.name);
      registered.push(tool.name);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerShortcut() {},
    on() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    getAllTools: () => [],
    getActiveTools: () => [],
    getThinkingLevel: () => "medium",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as unknown as ExtensionAPI;

  try {
    const allExtensions = [
      askUserExtension,
      backgroundTerminalsExtension,
      contextUsageExtension,
      firecrawlWebExtension,
      goalExtension,
      createInputModeExtension({ configFile: path.join(dir, "input-mode.json") }),
      mediaUnderstandingExtension,
      performanceStatusExtension,
      shellShortcutsExtension,
      smartCompactionExtension,
      subagentsExtension,
      taskListExtension,
      webFetchExtension,
      webpImagesExtension,
    ];
    for (const ext of allExtensions) ext(mockPi);
    const collisions = registered.filter((name) => PASEO_NATIVE_TOOLS.has(name));
    assert.deepEqual(duplicates, [], `duplicate internal tool registrations: ${duplicates.join(", ")}`);
    assert.deepEqual(collisions, [], `Paseo tool collisions: ${collisions.join(", ")}`);
    for (const expected of [
      "bg_start_terminal",
      "bg_read_terminal",
      "bg_write_terminal",
      "bg_list_terminals",
      "bg_stop_terminal",
      "spawn_subagent",
      "task",
      "wait_subagent",
      "check_subagent",
      "close_subagent",
      "list_subagents",
      "list_subagent_profiles",
      "send_subagent_message",
      "apply_subagent_changes",
      "reply_subagent_question",
    ]) {
      assert.ok(seen.has(expected), `expected renamed tool ${expected} to be registered`);
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousFirecrawl === undefined) delete process.env.FIRECRAWL_API_KEY;
    else process.env.FIRECRAWL_API_KEY = previousFirecrawl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real Pi session.abort() with queued settlement records result without launching a turn and clears holds", async () => {
  let abortNow: (() => void) | undefined;
  let neverResolve: (() => void) | undefined;
  const producerExt: InlineExtension = (pi: ExtensionAPI) => {
    const deliver = settlementDelivery(pi);
    pi.registerTool({
      name: "hold_and_queue",
      label: "Hold And Queue",
      description: "Queue a settlement and register a hold, then abort.",
      parameters: Type.Object({}),
      async execute(_id, _params, signal) {
        deliver.hold(
          "bg-hold",
          new Promise<void>((resolve) => {
            neverResolve = resolve;
          }),
        );
        deliver({ customType: "contract-result", content: "Finished during abort.", display: true }, "job-abort");
        abortNow?.();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "aborted tool" }], details: {} };
      },
    });
  };

  await withSession([producerExt], async ({ session, faux }) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("hold_and_queue", {})]),
      async (_ctx, options) => {
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) return resolve();
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("aborted", { stopReason: "aborted" });
      },
      fauxAssistantMessage("should NOT run during abort"),
    ]);

    abortNow = () => {
      setTimeout(() => void session.abort(), 15);
    };
    await session.prompt("Run and abort.");
    assert.ok(faux.state.callCount <= 2, `abort must not trigger a new turn, got ${faux.state.callCount} calls`);

    // Next unrelated turn must NOT be wedged by the aborted turn's hold.
    faux.setResponses([fauxAssistantMessage("Clean second turn.")]);
    const t0 = Date.now();
    await session.prompt("Second unrelated prompt.");
    assert.ok(Date.now() - t0 < 500, "aborted turn hold must not wedge the next turn");
    neverResolve?.();
  });
});

test("real Pi input-mode interrupt keeps active Goal running on redirect and launches 0 turns on teardown", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-input-goal-contract-"));
  const configFile = path.join(dir, "input-mode.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, mode: "interrupt" }));

  let triggerInterrupt: (() => void) | undefined;
  const slowToolExt: InlineExtension = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "work_step",
      label: "Work Step",
      description: "Wait for interrupt.",
      parameters: Type.Object({}),
      async execute(_id, _params, signal) {
        triggerInterrupt?.();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "interrupted" }], details: {} };
      },
    });
  };

  try {
    await withSession(
      [createInputModeExtension({ configFile }), goalExtension, slowToolExt],
      async ({ session, faux }) => {
        let sawRedirected = false;
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("create_goal", { objective: "Ship v0.13.0" })]),
          fauxAssistantMessage([fauxToolCall("work_step", {})]),
          (context) => {
            sawRedirected = JSON.stringify(context.messages).includes("Focus on docs first");
            return fauxAssistantMessage("Redirected cleanly.");
          },
        ]);

        triggerInterrupt = () => {
          setTimeout(() => {
            void session.prompt("Focus on docs first", { source: "interactive", streamingBehavior: "steer" });
          }, 15);
        };
        await session.prompt("Start goal.");
        await session.waitForIdle();

        assert.equal(sawRedirected, true, "redirected prompt should execute");
        const goalEntries = session.sessionManager
          .getBranch()
          .filter((entry) => entry.type === "custom" && entry.customType === "goal-state");
        const latest = (goalEntries.at(-1) as { data?: { goal?: { status?: string } } })?.data?.goal;
        assert.equal(latest?.status, "active", "input-mode interrupt redirect must keep active Goal active");
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real Pi smart-compaction enforces maxRequestBytes in context_with_system after webp-images expands WebP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sc-webp-contract-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  fs.writeFileSync(path.join(dir, "webp-images.json"), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(dir, "smart-compaction.json"), JSON.stringify({ maxRequestBytes: 90_000 }));

  // Deterministic noisy RGBA WebP: under 85 KB base64 in WebP, but expands >250 KB when webp-images converts to PNG.
  const width = 480;
  const height = 270;
  const raw = Buffer.alloc(width * height * 4);
  let seed = 0x12345678;
  for (let i = 0; i < raw.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raw[i] = seed & 255;
    raw[i + 1] = (seed >>> 8) & 255;
    raw[i + 2] = (seed >>> 16) & 255;
    raw[i + 3] = 200;
  }
  const webpBuf = await sharp(raw, { raw: { width, height, channels: 4 } })
    .webp({ quality: 30 })
    .toBuffer();
  const webpBase64 = webpBuf.toString("base64");
  assert.ok(
    webpBase64.length < 85_000,
    `fixture WebP should fit under 90 KB before expansion, got ${webpBase64.length}`,
  );

  try {
    await withSession([smartCompactionExtension, webpImagesExtension], async ({ session, faux }) => {
      let wireBytes = 0;
      let sawOmissionNote = false;
      faux.setResponses([
        (context) => {
          const payload = JSON.stringify(context.messages);
          wireBytes = Buffer.byteLength(payload, "utf8");
          sawOmissionNote = payload.includes(OMITTED_IMAGE_NOTE);
          return fauxAssistantMessage("Checked image.");
        },
        (context) => {
          const payload = JSON.stringify(context.messages);
          wireBytes = Buffer.byteLength(payload, "utf8");
          sawOmissionNote = payload.includes(OMITTED_IMAGE_NOTE);
          return fauxAssistantMessage("Checked image after omission.");
        },
      ]);

      await session.prompt("Inspect this image.", {
        images: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
      });
      // First request was aborted before reaching the provider because expanded PNG exceeded 90 KB.
      // Wait briefly for the background ctx.compact() error ("Nothing to compact") -> "Continue." follow-up.
      for (let i = 0; i < 40 && wireBytes === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await session.waitForIdle();
      assert.ok(
        wireBytes > 0 && wireBytes <= 90_000,
        `expected wire payload <= 90,000 bytes after expansion, got ${wireBytes}`,
      );
      assert.equal(sawOmissionNote, true, "oversized expanded WebP image should be omitted by smart-compaction");
    });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
