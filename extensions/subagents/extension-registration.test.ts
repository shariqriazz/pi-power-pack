import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import extension, { deriveBtwTitle } from "./index.ts";
import { saveConfigDocument } from "./src/config.ts";
import { loadSubagentCatalog, upsertSubagentCatalog } from "./src/catalog.ts";
import { workOutcome } from "./src/fusion.ts";
import { fusionUsage } from "./src/ui/fusion.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { EventChannel, type SubagentSession } from "./src/backend.ts";
import { piBackend } from "./src/backends/pi.ts";
import { makeStubBackend } from "./test-support/stub.ts";
import { SUBAGENT_SPAWN_PROMPT_GUIDELINES } from "./src/prompt.ts";
import { SendError, type SubagentEvent } from "./src/domain.ts";

test("dependent Fusion dispatch reuses the sidekick and releases a held parent on a question", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-fusion-handoff-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sessionManager = SessionManager.inMemory(cwd);
  const ctx = { cwd, isProjectTrusted: () => false, hasPendingMessages: () => false, sessionManager };
  const stub = makeStubBackend({
    defaultModelLabel: "test/child",
    contextWindow: 2048,
    toolName: "bash",
    cadenceMs: 5,
  });
  let ask: ((question: string) => Promise<string>) | undefined;
  const spawn = t.mock.method(piBackend, "spawn", async (task: Parameters<typeof piBackend.spawn>[0]) => {
    ask = task.parent.bridge?.ask;
    const child = await stub.spawn(task);
    const meta = child.meta;
    child.meta = () => ({ ...meta(), agentType: task.agentType, capability: task.capability });
    return child;
  });
  extension({
    on(name: string, handler: any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) {
      sessionManager.appendCustomEntry(customType, data);
    },
    sendMessage() {},
    getThinkingLevel: () => "high",
  } as never);
  try {
    saveConfigDocument(
      "global",
      cwd,
      JSON.stringify({ fusion: true, fusionStrategy: "delegate", tiers: { medium: { model: "test/child" } } }),
    );
    for (const fn of hooks.get("session_start")!) await fn({}, ctx);
    for (const fn of hooks.get("agent_start")!) await fn({}, ctx);
    const first = await tools
      .get("spawn_subagent")
      .execute("1", { agent_type: "sidekick", message: "Build" }, undefined, undefined, ctx);
    const question = ask!("Which interface?");
    // Matching the lead during an active handoff must never authorize a second writer.
    saveConfigDocument("global", cwd, JSON.stringify({ fusion: true, fusionStrategy: "delegate" }));
    await assert.rejects(
      tools
        .get("spawn_subagent")
        .execute("switch", { agent_type: "sidekick", message: "Switch" }, undefined, undefined, {
          ...ctx,
          model: { provider: "test", id: "lead" },
        }),
      /running under different settings/,
    );
    saveConfigDocument(
      "global",
      cwd,
      JSON.stringify({ fusion: true, fusionStrategy: "delegate", tiers: { medium: { model: "test/child" } } }),
    );
    const settle = hooks.get("agent_before_settle")![0];
    assert.equal(await settle({ entries: [], outcome: "completed" }, ctx), undefined);
    await tools.get("reply_subagent_question").execute("2", { reply: "Use v2" });
    assert.equal(await question, "Use v2");
    const result = await settle({ entries: [], outcome: "completed" }, ctx);
    assert.equal(result.continue, true);
    assert.equal(result.entries[0].details.id, first.details.id);
    const next = await tools
      .get("spawn_subagent")
      .execute("3", { agent_type: "sidekick", message: "Correct v2" }, undefined, undefined, ctx);
    assert.equal(first.details.id, next.details.id);
    assert.equal(spawn.mock.callCount(), 1);
    const corrected = await settle({ entries: [], outcome: "completed" }, ctx);
    assert.match(corrected.entries[0].content, /Correct v2/);
    assert.doesNotMatch(corrected.entries[0].content, /subagent_instructions/);
    const direct = await tools
      .get("spawn_subagent")
      .execute("4", { agent_type: "sidekick", message: "Solo" }, undefined, undefined, {
        ...ctx,
        model: { provider: "test", id: "child" },
      });
    assert.equal(direct.details.direct, true);
    assert.equal(spawn.mock.callCount(), 1);
    const independent = await tools
      .get("spawn_subagent")
      .execute(
        "5",
        { agent_type: "sidekick", message: "Other", workstream: "independent", background: true },
        undefined,
        undefined,
        ctx,
      );
    assert.notEqual(independent.details.id, first.details.id);
    assert.equal(await settle({ entries: [], outcome: "completed" }, ctx), undefined);
    const active = hooks.get("context")![0]({ messages: [{ role: "user", content: "Stop" }] }, ctx);
    assert.ok(active.messages.at(-1).content.includes(independent.details.id));
    await tools.get("close_subagent").execute("6", { ids: [independent.details.id] });

    for (const fn of hooks.get("session_shutdown") ?? []) await fn({}, ctx);
    for (const fn of hooks.get("session_start")!) await fn({}, ctx);
    for (const fn of hooks.get("agent_start")!) await fn({}, ctx);
    const record = loadSubagentCatalog().get(first.details.id)!;
    const missing = { ...record, sessionFile: join(cwd, "missing.jsonl"), updatedAt: record.updatedAt + 1 };
    upsertSubagentCatalog({ ...missing, status: "running", ownerHost: "other-host.invalid", ownerPid: 123 });
    const followUp = { agent_type: "sidekick", message: "Follow up after restart" };
    await assert.rejects(
      tools.get("spawn_subagent").execute("7", followUp, undefined, undefined, ctx),
      /another Pi session/,
    );
    upsertSubagentCatalog({ ...missing, updatedAt: missing.updatedAt + 1 });
    const fresh = await tools.get("spawn_subagent").execute("8", followUp, undefined, undefined, ctx);
    assert.notEqual(fresh.details.id, first.details.id);
    assert.equal(fresh.details.resumedFrom, undefined);
    await settle({ entries: [], outcome: "completed" }, ctx);
    const continued = await tools.get("spawn_subagent").execute("9", followUp, undefined, undefined, ctx);
    assert.equal(continued.details.id, fresh.details.id);
    await settle({ entries: [], outcome: "completed" }, ctx);
  } finally {
    for (const fn of hooks.get("session_shutdown") ?? []) await fn({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("closed live session falls through to archive reopen (DA-08), onSettled clears pendingQuestions (DA-10), and wait_subagent preserves omitted notices (DA-23)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-regressions-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sessionManager = SessionManager.inMemory(cwd);
  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    hasPendingMessages: () => false,
    sessionManager,
    modelRegistry: { find: () => undefined, getAll: () => [] },
  };

  let spawnCount = 0;
  let capturedAsk: ((q: string, signal?: AbortSignal) => Promise<string>) | undefined;
  let firstChannel: EventChannel<SubagentEvent> | undefined;
  let lastSpawnTask: Parameters<typeof piBackend.spawn>[0] | undefined;

  t.mock.method(piBackend, "spawn", async (task: Parameters<typeof piBackend.spawn>[0]): Promise<SubagentSession> => {
    spawnCount++;
    lastSpawnTask = task;
    capturedAsk = task.parent.bridge?.ask;
    const channel = new EventChannel<SubagentEvent>();
    if (spawnCount === 1) firstChannel = channel;
    const sessionFile =
      task.resumeSession?.getSessionFile() ??
      (() => {
        const sm = SessionManager.create(cwd, cwd);
        sm.appendMessage({ role: "user", content: task.prompt, timestamp: Date.now() });
        return sm.getSessionFile()!;
      })();
    channel.push({ _tag: "RunStarted" });
    if (task.prompt.startsWith("BIG:")) {
      channel.push({
        _tag: "RunSettled",
        outcome: { _tag: "Completed", finalText: `${"X".repeat(99)}\n`.repeat(160) },
      });
    }
    return {
      meta: () => ({
        origin: task.origin,
        sessionFilePath: sessionFile,
        agentType: task.agentType,
        capability: task.capability,
        isolation: task.isolation,
        worktree: task.worktree,
      }),
      subscribe: (listener, onEnd) => channel.subscribe(listener, onEnd),
      send: async () => {
        throw new SendError({ message: "Subagent session is closed." });
      },
      interrupt: async () => {
        channel.push({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
      },
      dispose: async () => {
        channel.end();
      },
    };
  });

  extension({
    on(name: string, handler: any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) {
      sessionManager.appendCustomEntry(customType, data);
    },
    sendMessage() {},
    getThinkingLevel: () => "medium",
  } as never);

  try {
    for (const fn of hooks.get("session_start")!) await fn({}, ctx);
    for (const fn of hooks.get("agent_start")!) await fn({}, ctx);

    // DA-10: child asks a question without an abortable signal; cancelling child clears pendingQuestions.
    const started = await tools.get("spawn_subagent").execute("1", { message: "Work" }, undefined, undefined, ctx);
    const pendingQuestion = capturedAsk!("Need input");
    const blockedWait = await tools.get("wait_subagent").execute("w0", {}, undefined, undefined, ctx);
    assert.equal(blockedWait.details.pendingQuestions.length, 1);

    await tools.get("close_subagent").execute("c1", { ids: [started.details.id] });
    await assert.rejects(pendingQuestion, /settled before question was answered/);
    const unblockedWait = await tools.get("wait_subagent").execute("w1", { ids: [started.details.id] });
    assert.deepEqual(unblockedWait.details.pendingQuestions, []);

    // DA-08: simulate closed live session (event channel ended) -> resume_from reopens archive cleanly.
    firstChannel!.end();
    const reopened = await tools
      .get("spawn_subagent")
      .execute("2", { message: "Continue", resume_from: started.details.id }, undefined, undefined, ctx);
    assert.equal(reopened.details.id, started.details.id);
    assert.equal(spawnCount, 2);
    assert.ok(lastSpawnTask?.resumeSession, "closed live session should reopen from archived session file");
    await tools.get("close_subagent").execute("c2", { ids: [reopened.details.id] });

    // DA-26: archived worktree resumed with isolation: "none" must not keep worktree attached.
    const archiveFile = join(cwd, "wt-archive.jsonl");
    const sm = SessionManager.create(cwd, cwd);
    writeFileSync(archiveFile, sm.getSessionFile() ? "" : "");
    const wtSm = SessionManager.create(cwd, cwd);
    wtSm.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    upsertSubagentCatalog({
      id: "sa-wt-archived",
      title: "wt",
      cwd: join(cwd, "fake-wt"),
      status: "done",
      sessionFile: wtSm.getSessionFile()!,
      agentType: "general-purpose",
      capability: "all",
      isolation: "worktree",
      worktree: { baseCwd: cwd, repoRoot: cwd, path: join(cwd, "fake-wt"), branch: "pi-subagent/wt" },
      updatedAt: Date.now(),
    });
    await tools
      .get("spawn_subagent")
      .execute(
        "wt-resume",
        { message: "No worktree", resume_from: "sa-wt-archived", isolation: "none" },
        undefined,
        undefined,
        ctx,
      );
    assert.equal(lastSpawnTask?.worktree, undefined);
    assert.equal(lastSpawnTask?.cwd, cwd);
    assert.equal(lastSpawnTask?.parent.projectTrusted, true);
    await tools.get("close_subagent").execute("c-wt", { ids: ["sa-wt-archived"] });

    // DA-23: 5 big finished agents exceed 48 KiB cap; omitted agents keep their settlement notices queued.
    const bigIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await tools
        .get("spawn_subagent")
        .execute(`big-${i}`, { message: `BIG:${i}`, task_name: `Big ${i}` }, undefined, undefined, ctx);
      bigIds.push(res.details.id);
    }
    const collected = await tools.get("wait_subagent").execute("w-big", { ids: bigIds });
    assert.match(collected.content[0].text, /omitted: total result limit reached/);
    assert.match(collected.content[0].text, new RegExp(bigIds[4]!));
    const settle = hooks.get("agent_before_settle")![0];
    const remaining = await settle({ entries: [], outcome: "completed" }, ctx);
    assert.ok(remaining, "omitted agents must still have queued settlement notices");
    const deliveredIds = remaining.entries.map((entry: any) => entry.details.id);
    assert.ok(deliveredIds.includes(bigIds[4]!), "omitted 5th agent notice must remain queued");
    assert.ok(!deliveredIds.includes(bigIds[0]!), "included 1st agent notice must have been withdrawn");
  } finally {
    for (const fn of hooks.get("session_shutdown") ?? []) await fn({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("derives compact Unicode-safe titles for by-the-way questions", () => {
  assert.equal(deriveBtwTitle("  Why is this failing?\nMore detail"), "Why is this failing?");
  const long = "🧪".repeat(80);
  assert.equal([...deriveBtwTitle(long)].length, 60);
  assert.match(deriveBtwTitle(long), /…$/);
});

test("registers one Pi-only canonical API and the takeover dashboard", () => {
  const tools = new Map<string, any>();
  const commands: string[] = [];
  const hooks: string[] = [];
  const fakePi = {
    events: {
      on() {
        return () => {};
      },
      emit() {},
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    on(name: string) {
      hooks.push(name);
    },
    sendMessage() {},
    getThinkingLevel() {
      return "medium";
    },
  };

  extension(fakePi as never);

  assert.deepEqual(
    [...tools.keys()],
    [
      "spawn_subagent",
      "wait_subagent",
      "close_subagent",
      "check_subagent",
      "list_subagent_profiles",
      "list_subagents",
      "send_subagent_message",
      "apply_subagent_changes",
      "reply_subagent_question",
      "task",
    ],
  );
  assert.deepEqual(commands, ["fusion", "btw", "subagents"]);
  for (const tool of tools.values()) {
    assert.equal(tool.exposure, "model-only", `${tool.name} should stay declared to the model`);
    assert.equal(typeof tool.renderCall, "function", `${tool.name} should render a compact call card`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} should render a compact result card`);
  }
  assert.ok(hooks.includes("session_start"));
  assert.ok(hooks.includes("agent_start"));
  assert.ok(hooks.includes("agent_settled"));
  assert.ok(hooks.includes("session_shutdown"));

  const spawnSchema = JSON.stringify(tools.get("spawn_subagent")?.parameters);
  assert.match(spawnSchema, /message/);
  assert.match(spawnSchema, /agent_type/);
  assert.match(spawnSchema, /capability/);
  assert.match(spawnSchema, /fork_turns/);
  assert.match(spawnSchema, /resume_from/);
  assert.match(spawnSchema, /worktree/);
  assert.match(spawnSchema, /Default none/);
  assert.match(spawnSchema, /concurrent writers would overlap/);
  assert.doesNotMatch(spawnSchema, /harness|claude|codex/);

  const taskTool = tools.get("task");
  assert.match(JSON.stringify(taskTool?.parameters), /Default none/);
  assert.match(taskTool?.description ?? "", /background/);
  assert.match(taskTool?.description ?? "", /return their ids/);
  assert.match(taskTool?.description ?? "", /arrives as a message that starts your next turn/);
  assert.equal(taskTool?.promptGuidelines, undefined);

  const waitTool = tools.get("wait_subagent");
  assert.match(waitTool?.description ?? "", /without waiting/);

  const guidelines = tools.get("spawn_subagent")?.promptGuidelines.join("\n") ?? "";
  assert.match(guidelines, /only when the user asks to delegate/);
  assert.match(guidelines, /end the turn/);
  assert.match(guidelines, /instead of polling wait_subagent, check_subagent, or list_subagents/);
  for (const legacy of [
    "spawn_agent",
    "wait_agent",
    "close_agent",
    "check_agent",
    "list_agents",
    "list_agent_profiles",
    "send_message",
    "apply_agent_changes",
    "reply_question",
    "subagent_spawn",
  ]) {
    assert.equal(tools.has(legacy), false, `legacy tool ${legacy} must not be registered`);
  }
});

test("result headers separate successful execution from the reported outcome", () => {
  assert.equal(workOutcome("done", "RESULT: FAIL (lint)\nerror"), "checks failed");
  assert.equal(workOutcome("done", "RESULT: BLOCKED (missing data)"), "blocked");
  assert.equal(workOutcome("done", "RESULT: COMPLETE"), "ready for review");
  assert.equal(workOutcome("done", "RESULT: PASS"), "checks passed");
  assert.equal(workOutcome("cancelled", "RESULT: PASS"), undefined);
  assert.equal(workOutcome("done", "example:\nRESULT: PASS"), undefined);
});

test("Fusion usage separates the lead and children, marks partial costs, and does not invent missing prices", () => {
  const result = fusionUsage([
    { type: "message", message: { role: "assistant", usage: { totalTokens: 120, cost: { total: 0.12 } } } },
    { type: "usage", kind: "subagent", note: "sa-1 fix", usage: { totalTokens: 80, cost: { total: 0.04 } } },
    { type: "usage", kind: "subagent", note: "sa-1 fix2", usage: { totalTokens: 20, cost: { total: 0 } } },
    { type: "custom", customType: "pi-subagent-record", data: { id: "sa-1", agentType: "sidekick" } },
    { type: "usage", kind: "subagent", note: "sa-2 review", usage: { totalTokens: 12, cost: { total: 0 } } },
  ] as never);
  assert.equal(
    result,
    "Lead: 120 tokens · $0.1200\nSidekick: 100 tokens · $0.0400 (partial)\nOther children: 12 tokens · cost unavailable",
  );
});

test("fusion mode swaps the lead's delegation rule and shows the fusion skill only to the lead", async () => {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const fakePi = {
    events: {
      on() {
        return () => {};
      },
      emit() {},
    },
    registerTool() {},
    registerCommand(name: string, command: any) {
      handlers.set("/" + name, command.handler);
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    on(name: string, handler: any) {
      handlers.set(name, handler);
    },
    sendMessage() {},
    getThinkingLevel() {
      return "medium";
    },
  };
  extension(fakePi as never);
  const hook = handlers.get("before_agent_start")!;

  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-fusion-test-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-agent-dir-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const fusionSkillDir = fileURLToPath(new URL("../../skills/fusion", import.meta.url));
  const run = (tools: string[]) => {
    const options = {
      selectedTools: tools,
      toolGuidelines: tools.includes("spawn_subagent") ? { spawn_subagent: [...SUBAGENT_SPAWN_PROMPT_GUIDELINES] } : {},
      skills: [
        { name: "fusion", baseDir: fusionSkillDir },
        { name: "other", baseDir: cwd },
      ],
    };
    hook({ systemPromptOptions: options }, { cwd, isProjectTrusted: () => false });
    return {
      guidelines: options.toolGuidelines.spawn_subagent?.join("\n") ?? "",
      skills: options.skills.map((skill) => skill.name),
    };
  };
  try {
    const off = run(["read", "spawn_subagent"]);
    assert.match(off.guidelines, /only when the user asks to delegate/);
    assert.deepEqual(off.skills, ["other"]);

    const command = handlers.get("/fusion")!;
    const ctx = { cwd, mode: "tui", hasUI: true, isProjectTrusted: () => false, ui: { notify() {}, setStatus() {} } };
    await command("on", ctx);
    assert.deepEqual(run(["spawn_subagent"]).skills, ["fusion", "other"]);
    await command("reset", ctx);
    assert.deepEqual(run(["spawn_subagent"]).skills, ["other"]);
    saveConfigDocument("global", cwd, JSON.stringify({ fusion: true }));
    await command("off", ctx);
    assert.deepEqual(run(["spawn_subagent"]).skills, ["other"]);
    await command("reset", ctx);

    // Default strategy is cascade: lead works in warm context, sidekick for parallel/stuck, bounded reviewer.
    const cascadeLead = run(["read", "spawn_subagent"]);
    assert.match(cascadeLead.guidelines, /cascade strategy/);
    assert.match(cascadeLead.guidelines, /Investigate, design, implement and test in this warm session/);
    assert.match(cascadeLead.guidelines, /after two failed fixes for the same problem/);
    assert.match(cascadeLead.guidelines, /run reviewer once/);
    assert.match(cascadeLead.guidelines, /wrong result looks plausible/);
    assert.doesNotMatch(cascadeLead.guidelines, /only when the user asks to delegate/);
    assert.match(cascadeLead.guidelines, /instead of polling wait_subagent/);
    assert.deepEqual(cascadeLead.skills, ["fusion", "other"]);

    // Switching to delegate via /fusion delegate swaps to the delegate-first guideline.
    await command("delegate", ctx);
    const delegateLead = run(["read", "spawn_subagent"]);
    assert.match(delegateLead.guidelines, /delegate strategy/);
    assert.match(delegateLead.guidelines, /explicit request to delegate/);
    assert.match(
      delegateLead.guidelines,
      /results you report or act on; a feature that computes metrics is still a sidekick build/,
    );
    assert.match(delegateLead.guidelines, /settled implementation and its narrow checks.*agent_type sidekick/);
    assert.match(delegateLead.guidelines, /wrong result looks plausible.*you draw and check the conclusions/);
    assert.doesNotMatch(delegateLead.guidelines, /only when the user asks to delegate/);

    // Switching back via /fusion strategy cascade restores cascade.
    await command("strategy cascade", ctx);
    assert.match(run(["read", "spawn_subagent"]).guidelines, /cascade strategy/);

    assert.deepEqual(run(["read", "bash"]).skills, ["other"]);
    assert.match(cascadeLead.guidelines, /Respect solo requests, read-only limits/);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
