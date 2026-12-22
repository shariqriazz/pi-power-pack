import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import goalExtension from "./extension.ts";
import { GOAL_TOOL_NAMES, MAX_OBJECTIVE_CHARS } from "./constants.ts";

type Handler = (event: any, ctx: any) => any;

function harness(sessionFile: string | null = "/tmp/pi-goal-test.jsonl") {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  const sent: any[] = [];
  const active = new Set<string>(GOAL_TOOL_NAMES);
  let sequence = 0;
  const customRenders: string[][] = [];
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const ui = {
    theme,
    notifications: [] as any[],
    statuses: new Map<string, string | undefined>(),
    notify(message: string, level: string) {
      this.notifications.push({ message, level });
    },
    setStatus(name: string, value: string | undefined) {
      this.statuses.set(name, value);
    },
    async confirm() {
      return true;
    },
    async editor(_title: string, value: string) {
      return value;
    },
    async custom(factory: any) {
      const component = factory(
        { terminal: { rows: 30 }, requestRender() {} },
        theme,
        { matches: () => false, getKeys: () => [] },
        () => {},
      );
      customRenders.push(component.render(100));
      component.dispose?.();
      return null;
    },
  };
  const sessionManager = {
    getSessionFile: () => sessionFile ?? undefined,
    getBranch: () => entries,
  };
  const ctx = {
    sessionManager,
    ui,
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string, definition: any) {
      commands.set(name, definition);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", id: `e${++sequence}`, customType, data });
    },
    sendMessage(message: unknown, options: unknown) {
      sent.push({ message, options });
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active.clear();
      for (const name of names) active.add(name);
    },
  };
  goalExtension(pi as never);

  // Pi passes a fresh context object to every event handler.
  async function emit(name: string, event: any = {}) {
    for (const handler of handlers.get(name) ?? []) await handler(event, { ...ctx });
  }
  function addAssistant(usage: { input: number; output: number }, stopReason = "stop", errorMessage?: string) {
    entries.push({
      type: "message",
      id: `e${++sequence}`,
      message: {
        role: "assistant",
        provider: "test",
        model: "test",
        content: [],
        usage: {
          ...usage,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          totalTokens: usage.input + usage.output,
          cost: {},
        },
        stopReason,
        errorMessage,
        timestamp: Date.now(),
      },
    });
  }
  async function shutdown() {
    await emit("session_shutdown");
  }

  return { handlers, tools, commands, entries, sent, active, ctx, ui, customRenders, emit, addAssistant, shutdown };
}

test("saved sessions expose goal tools while ephemeral sessions hide them", async () => {
  const saved = harness();
  await saved.emit("session_start", { reason: "startup" });
  assert.deepEqual([...saved.active].sort(), [...GOAL_TOOL_NAMES].sort());
  await saved.shutdown();

  const ephemeral = harness(null);
  await ephemeral.emit("session_start", { reason: "startup" });
  assert.deepEqual([...ephemeral.active], []);
  await ephemeral.shutdown();
});

test("accounts only assistant usage after goal creation and includes final completion usage", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  h.addAssistant({ input: 900, output: 100 });
  await h.tools
    .get("create_goal")
    .execute("c1", { objective: "Ship the feature", token_budget: 10_000 }, undefined, undefined, h.ctx);
  h.addAssistant({ input: 100, output: 20 });
  await h.emit("turn_end");
  h.addAssistant({ input: 50, output: 10 });
  const result = await h.tools.get("update_goal").execute("c2", { status: "complete" }, undefined, undefined, h.ctx);
  assert.equal(result.details.goal.tokensUsed, 180);
  assert.equal(result.details.goal.status, "complete");
  assert.match(result.details.completionBudgetReport, /Report final token/);
  await h.shutdown();
});

test("enforces the budget between model/tool turns", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools
    .get("create_goal")
    .execute("c1", { objective: "Budgeted work", token_budget: 100 }, undefined, undefined, h.ctx);
  h.addAssistant({ input: 90, output: 20 });
  await h.emit("turn_end");
  const current = await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx);
  assert.equal(current.details.goal.status, "budget_limited");
  assert.equal(current.details.goal.tokensUsed, 110);
  assert.equal((h.sent.at(-1)?.message as any)?.details?.kind, "budget_limited");
  await h.shutdown();
});

test("supports blocked goals, usage-limit stops, and replacing completed goals", async () => {
  const blocked = harness();
  await blocked.emit("session_start", { reason: "startup" });
  await blocked.tools
    .get("create_goal")
    .execute("c1", { objective: "Blocked work" }, undefined, undefined, blocked.ctx);
  await blocked.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "dependency", title: "Obtain required external input", status: "blocked" }] },
      undefined,
      undefined,
      blocked.ctx,
    );
  await assert.rejects(
    blocked.tools.get("update_goal").execute("u0", { status: "blocked" }, undefined, undefined, blocked.ctx),
    /0\/3 goal turns/,
  );
  for (let turn = 0; turn < 2; turn++) {
    await blocked.emit("agent_start");
    await blocked.emit("tool_execution_start");
    await blocked.emit("agent_end", { messages: [] });
  }
  await blocked.emit("agent_start");
  const blockedResult = await blocked.tools
    .get("update_goal")
    .execute("u1", { status: "blocked" }, undefined, undefined, blocked.ctx);
  assert.equal(blockedResult.details.goal.status, "blocked");
  await blocked.commands.get("goal").handler("resume", blocked.ctx);
  assert.equal(
    (await blocked.tools.get("get_goal").execute("g1", {}, undefined, undefined, blocked.ctx)).details.goal.status,
    "active",
  );
  await blocked.shutdown();

  const limited = harness();
  await limited.emit("session_start", { reason: "startup" });
  await limited.tools
    .get("create_goal")
    .execute("c1", { objective: "Rate-limited work" }, undefined, undefined, limited.ctx);
  limited.addAssistant({ input: 10, output: 1 }, "error", "429 usage limit exceeded");
  await limited.emit("agent_before_settle", { outcome: "error" });
  assert.equal(
    (await limited.tools.get("get_goal").execute("g1", {}, undefined, undefined, limited.ctx)).details.goal.status,
    "usage_limited",
  );
  await limited.shutdown();

  const completed = harness();
  await completed.emit("session_start", { reason: "startup" });
  await completed.tools.get("create_goal").execute("c1", { objective: "First" }, undefined, undefined, completed.ctx);
  await completed.tools.get("update_goal").execute("u1", { status: "complete" }, undefined, undefined, completed.ctx);
  const replacement = await completed.tools
    .get("create_goal")
    .execute("c2", { objective: "Second" }, undefined, undefined, completed.ctx);
  assert.equal(replacement.details.goal.objective, "Second");
  assert.equal(replacement.details.goal.status, "active");
  await completed.shutdown();
});

test("changing a blocked item's meaning resets the persistence gate", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Track one real blocker" }, undefined, undefined, h.ctx);
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "dependency", title: "Wait for account access", status: "blocked" }] },
      undefined,
      undefined,
      h.ctx,
    );
  for (let turn = 0; turn < 2; turn++) {
    await h.emit("agent_start");
    await h.emit("tool_execution_start", { toolName: "read" });
    await h.emit("agent_end", { messages: [] });
  }
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p2",
      { items: [{ id: "dependency", title: "Wait for vendor deployment", status: "blocked" }] },
      undefined,
      undefined,
      h.ctx,
    );
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "read" });
  await h.emit("agent_end", { messages: [] });
  await assert.rejects(
    h.tools.get("update_goal").execute("u1", { status: "blocked" }, undefined, undefined, h.ctx),
    /1\/3 goal turns/,
  );
  await h.shutdown();
});

test("swapping in a new blocker cannot inherit the old blocker's count", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Track one real blocker" }, undefined, undefined, h.ctx);
  await h.tools
    .get("update_goal_progress")
    .execute("p1", { items: [{ id: "a", title: "Blocker A", status: "blocked" }] }, undefined, undefined, h.ctx);
  for (let turn = 0; turn < 3; turn++) {
    await h.emit("agent_start");
    await h.emit("tool_execution_start", { toolName: "read" });
    await h.emit("agent_end", { messages: [] });
  }
  await h.emit("agent_start");
  await h.tools.get("update_goal_progress").execute(
    "p2",
    {
      items: [
        { id: "a", title: "Blocker A", status: "complete", evidence: "resolved" },
        { id: "b", title: "Blocker B", status: "blocked" },
      ],
    },
    undefined,
    undefined,
    h.ctx,
  );
  await assert.rejects(
    h.tools.get("update_goal").execute("u1", { status: "blocked" }, undefined, undefined, h.ctx),
    /0\/3 goal turns/,
  );
  await h.shutdown();
});

test("tree navigation restores the destination branch's goal", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Branch one goal" }, undefined, undefined, h.ctx);
  const branchOne = [...h.entries];
  await h.commands.get("goal").handler("clear", h.ctx);
  assert.equal((await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal, null);
  // Navigate back to the leaf before the goal was cleared.
  const entriesBeforeNavigation = h.entries.length;
  h.entries.splice(0, h.entries.length, ...branchOne);
  await h.emit("session_tree", { newLeafId: branchOne.at(-1)?.id, oldLeafId: null });
  assert.equal(h.entries.length, branchOne.length, "navigation must not write onto the new leaf");
  assert.ok(entriesBeforeNavigation > branchOne.length);
  assert.equal(
    (await h.tools.get("get_goal").execute("g2", {}, undefined, undefined, h.ctx)).details.goal.objective,
    "Branch one goal",
  );
  await h.shutdown();
});

test("accepting the startup resume prompt clears suppression and the blocked count", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Recover after restart" }, undefined, undefined, h.ctx);
  h.addAssistant({ input: 10, output: 1 }, "error", "provider connection failed");
  await h.emit("agent_before_settle", { outcome: "error" });
  await h.shutdown();
  await h.emit("session_start", { reason: "resume" });
  const resumed = (await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal;
  assert.equal(resumed.status, "active");
  assert.equal(resumed.continuationSuppressed, null);
  assert.equal(resumed.blockedTurnStreak, 0);
  await h.shutdown();
});

test("checklist completion requires evidence and blocks premature goal completion", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Verified work" }, undefined, undefined, h.ctx);
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "tests", title: "Run the relevant tests", status: "pending" }] },
      undefined,
      undefined,
      h.ctx,
    );
  await assert.rejects(
    h.tools.get("update_goal").execute("u1", { status: "complete" }, undefined, undefined, h.ctx),
    /checklist items remain unfinished/,
  );
  await assert.rejects(
    h.tools
      .get("update_goal_progress")
      .execute(
        "p2",
        { items: [{ id: "tests", title: "Run the relevant tests", status: "complete" }] },
        undefined,
        undefined,
        h.ctx,
      ),
    /needs concrete evidence/,
  );
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p3",
      { items: [{ id: "tests", title: "Run the relevant tests", status: "complete", evidence: "npm test passed" }] },
      undefined,
      undefined,
      h.ctx,
    );
  const completed = await h.tools.get("update_goal").execute("u2", { status: "complete" }, undefined, undefined, h.ctx);
  assert.equal(completed.details.goal.status, "complete");
  assert.equal(completed.details.goal.progress[0].evidence, "npm test passed");
  await h.shutdown();
});

test("goal status renders the objective and checklist in the TUI panel", async () => {
  const h = harness();
  (h.ctx as any).mode = "tui";
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Render visible progress" }, undefined, undefined, h.ctx);
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "panel", title: "Render the progress panel", status: "in_progress" }] },
      undefined,
      undefined,
      h.ctx,
    );
  await h.commands.get("goal").handler("status", h.ctx);
  const rendered = h.customRenders.at(-1)?.join("\n") ?? "";
  assert.match(rendered, /Goal control center/);
  assert.match(rendered, /Render visible progress/);
  assert.match(rendered, /\[panel\] Render the progress panel/);
  assert.ok((h.customRenders.at(-1) ?? []).every((line) => visibleWidth(line) <= 100));
  await h.shutdown();
});

test("a narration-only run suppresses automatic continuation until resumed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools
    .get("create_goal")
    .execute("c1", { objective: "Keep making real progress" }, undefined, undefined, h.ctx);
  const sentBefore = h.sent.length;
  await h.emit("agent_start");
  await h.emit("agent_end", { messages: [] });
  t.mock.timers.tick(150);
  const current = await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx);
  assert.equal(current.details.goal.status, "active");
  assert.equal(current.details.goal.continuationSuppressed.reason, "no_tool_progress");
  assert.equal(h.sent.length, sentBefore);
  await h.commands.get("goal").handler("resume", h.ctx);
  assert.equal(
    (await h.tools.get("get_goal").execute("g2", {}, undefined, undefined, h.ctx)).details.goal.continuationSuppressed,
    null,
  );
  assert.equal(h.sent.length, sentBefore + 1);
  await h.shutdown();
});

test("status-only tool calls do not count as progress", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const toolName of [
    "get_goal",
    "update_goal_progress",
    "task_list",
    "check_subagent",
    "list_subagents",
    "list_subagent_profiles",
    "wait_subagent",
    "bg_list_terminals",
  ]) {
    const h = harness();
    await h.emit("session_start", { reason: "startup" });
    await h.tools.get("create_goal").execute("c1", { objective: "Avoid polling loops" }, undefined, undefined, h.ctx);
    const sentBefore = h.sent.length;
    await h.emit("agent_start");
    await h.emit("tool_execution_start", { toolName });
    await h.emit("agent_end", { messages: [] });
    t.mock.timers.tick(150);
    assert.equal(h.sent.length, sentBefore, `${toolName} must not count as progress`);
    assert.equal(
      (await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal.continuationSuppressed
        .reason,
      "no_tool_progress",
    );
    await h.shutdown();
  }
});

test("tool-backed work continues automatically at the next safe idle boundary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Continue useful work" }, undefined, undefined, h.ctx);
  const sentBefore = h.sent.length;
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "bash" });
  await h.emit("agent_end", { messages: [] });
  await h.emit("agent_before_settle", { outcome: "completed" });
  await h.emit("agent_settled");
  t.mock.timers.tick(150);
  assert.equal(h.sent.length, sentBefore + 1);
  assert.equal(
    (await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal.continuationSuppressed,
    null,
  );
  await h.shutdown();
});

test("interruptions and ordinary run errors pause instead of bypassing the blocked gate", async () => {
  for (const [message, reason] of [
    ["Request aborted by user", "interrupted"],
    ["provider connection failed", "error"],
  ] as const) {
    const h = harness();
    await h.emit("session_start", { reason: "startup" });
    await h.tools.get("create_goal").execute("c1", { objective: "Recover safely" }, undefined, undefined, h.ctx);
    h.addAssistant({ input: 10, output: 1 }, "error", message);
    await h.emit("agent_before_settle", { outcome: "error" });
    const current = await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx);
    assert.equal(current.details.goal.status, "paused");
    assert.equal(current.details.goal.continuationSuppressed.reason, reason);
    await h.shutdown();
  }
});

test("continuation steering includes strict completion and blocked audits", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.commands.get("goal").handler("Verify <all> requirements", h.ctx);
  const content = (h.sent.at(-1)?.message as any)?.content as string;
  assert.match(content, /Preserve the original scope/);
  assert.match(content, /at least three consecutive goal turns/);
  assert.match(content, /Verify &lt;all&gt; requirements/);
  await h.shutdown();
});

test("recovers assistant usage written after the latest persisted snapshot", async () => {
  const h = harness();
  h.entries.push({
    type: "custom",
    id: "snapshot",
    customType: "goal-state",
    data: {
      goal: {
        id: "goal-1",
        objective: "Recover accounting",
        status: "active",
        tokenBudget: 1_000,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 1,
        updatedAt: 1,
        activeStartedAt: null,
      },
    },
  });
  h.addAssistant({ input: 40, output: 2 });
  await h.emit("session_start", { reason: "resume" });
  const current = await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx);
  assert.equal(current.details.goal.tokensUsed, 42);
  await h.shutdown();
});

test("accepts objectives through 20,000 Unicode characters", async () => {
  assert.equal(MAX_OBJECTIVE_CHARS, 20_000);
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "🧠".repeat(20_000) }, undefined, undefined, h.ctx);
  const current = await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx);
  assert.equal(Array.from(current.details.goal.objective).length, 20_000);
  await assert.rejects(
    h.tools.get("create_goal").execute("c2", { objective: "replacement" }, undefined, undefined, h.ctx),
    /unfinished goal/,
  );
  await h.commands.get("goal").handler("clear", h.ctx);
  await assert.rejects(
    h.tools.get("create_goal").execute("c3", { objective: "x".repeat(20_001) }, undefined, undefined, h.ctx),
    /too long/,
  );
  await h.shutdown();
});

test("retried errors, repeated resumes, and running subagents keep continuation honest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { publishSessionLines, RUNNING_SUBAGENTS } = await import("../shared/session-published.ts");
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Ship it" }, undefined, undefined, h.ctx);
  const goalNow = async () =>
    (await h.tools.get("get_goal").execute("g", {}, undefined, undefined, h.ctx)).details.goal;

  // agent_end fires before Pi retries a failed request; it is not a no-progress turn or immediate pause.
  await h.emit("agent_start");
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 500" }] });
  assert.equal((await goalNow()).continuationSuppressed, null);
  await h.emit("agent_start");
  await h.emit("agent_end", {
    messages: [{ role: "assistant", stopReason: "error", errorMessage: "upstream connection aborted, retrying" }],
  });
  assert.equal((await goalNow()).status, "active");

  // An explicit resume always sends its continuation, even when nothing changed in between.
  await h.commands.get("goal").handler("pause", h.ctx);
  let sentBefore = h.sent.length;
  await h.commands.get("goal").handler("resume", h.ctx);
  await h.commands.get("goal").handler("pause", h.ctx);
  await h.commands.get("goal").handler("resume", h.ctx);
  assert.equal(h.sent.length, sentBefore + 2);

  // While a subagent of this session runs, its result starts the next turn instead of a continuation.
  const unpublish = publishSessionLines(RUNNING_SUBAGENTS, h.ctx.sessionManager, () => ['sa-1: "build" (pi)']);
  sentBefore = h.sent.length;
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "spawn_subagent" });
  await h.emit("agent_end", { messages: [] });
  t.mock.timers.tick(150);
  assert.equal(h.sent.length, sentBefore);
  unpublish();
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "read" });
  // A real turn records usage, so its continuation prompt differs from the previous one.
  h.addAssistant({ input: 50, output: 5 });
  await h.emit("agent_end", { messages: [] });
  t.mock.timers.tick(150);
  assert.equal(h.sent.length, sentBefore + 1);

  // Zero-usage tool turns still trigger automatic continuations.
  sentBefore = h.sent.length;
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "read" });
  await h.emit("agent_end", { messages: [] });
  t.mock.timers.tick(150);
  assert.equal(h.sent.length, sentBefore + 1);

  // Pi user aborts carry stopReason="aborted" and must pause the goal instead of restarting it.
  sentBefore = h.sent.length;
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "read" });
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
  t.mock.timers.tick(150);
  assert.equal((await goalNow()).status, "paused");
  assert.equal((await goalNow()).continuationSuppressed?.reason, "interrupted");
  assert.equal(h.sent.length, sentBefore);

  // Pi 1.8 usage entries and cached tokens count toward the goal token budget.
  await h.commands.get("goal").handler("resume", h.ctx);
  const beforeTokens = (await goalNow()).tokensUsed;
  h.entries.push({
    type: "usage",
    id: "usage-subagent-1",
    kind: "subagent",
    provider: "test",
    model: "test-model",
    usage: { input: 10, output: 20, cacheRead: 70, cacheWrite: 0, totalTokens: 100, cost: {} },
  });
  await h.emit("turn_end");
  assert.equal((await goalNow()).tokensUsed, beforeTokens + 100);
  await h.shutdown();
});

test("DA-01: input-mode interrupt redirect keeps goal active while genuine abort pauses it", async () => {
  const { publishSessionLines } = await import("../shared/session-published.ts");
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Stay active on redirect" }, undefined, undefined, h.ctx);

  let redirecting = true;
  const unpublish = publishSessionLines("input-mode:interrupt-redirect", h.ctx.sessionManager, () =>
    redirecting ? ["pending"] : [],
  );
  await h.emit("agent_start");
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
  await h.emit("agent_before_settle", { outcome: "aborted" });
  assert.equal(
    (await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal.status,
    "active",
  );

  redirecting = false;
  await h.emit("agent_start");
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
  assert.equal(
    (await h.tools.get("get_goal").execute("g2", {}, undefined, undefined, h.ctx)).details.goal.status,
    "paused",
  );
  unpublish();
  await h.shutdown();
});

test("DA-06 & DA-44: checkpoints account usage before persisting and skip duplicate snapshots", async () => {
  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Keep every token" }, undefined, undefined, h.ctx);
  const snapshotsCount = () => h.entries.filter((entry) => entry.customType === "goal-state").length;

  // Back-to-back no-op events do not write duplicate snapshots.
  const afterCreate = snapshotsCount();
  await h.emit("turn_start");
  await h.emit("turn_end");
  await h.emit("agent_start");
  await h.emit("tool_execution_start", { toolName: "read" });
  await h.emit("agent_end", { messages: [] });
  assert.equal(snapshotsCount(), afterCreate, "unchanged state must not bloat JSONL with duplicate snapshots");

  // Unaccounted usage before update_goal_progress, turn_start, and session_shutdown is preserved across reload.
  h.entries.push({
    type: "usage",
    id: "u-progress",
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: {} },
  });
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "step1", title: "Check <xml> & evidence", status: "complete", evidence: "ran <cmd>" }] },
      undefined,
      undefined,
      h.ctx,
    );
  h.entries.push({
    type: "usage",
    id: "u-turn-start",
    usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 250, cost: {} },
  });
  await h.emit("turn_start");
  h.entries.push({
    type: "usage",
    id: "u-shutdown",
    usage: { input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 4000, cost: {} },
  });
  await h.shutdown();

  // Reload into a fresh session_start from the persisted branch.
  await h.emit("session_start", { reason: "reload" });
  const reloaded = (await h.tools.get("get_goal").execute("g1", {}, undefined, undefined, h.ctx)).details.goal;
  assert.equal(reloaded.tokensUsed, 4400);

  // XML-escapes progress title and evidence in <goal_context>.
  await h.commands.get("goal").handler("resume", h.ctx);
  const content = (h.sent.at(-1)?.message as any)?.content as string;
  assert.match(content, /Check &lt;xml&gt; &amp; evidence/);
  assert.match(content, /ran &lt;cmd&gt;/);
  await h.shutdown();
});

test("DA-35 & DA-44: update_goal guards status transitions, status timer gates ticks, and UI shows banners with evidence", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = harness();
  (h.ctx as any).mode = "tui";
  let statusWrites = 0;
  const origSetStatus = h.ui.setStatus.bind(h.ui);
  h.ui.setStatus = (name: string, value: string | undefined) => {
    statusWrites += 1;
    origSetStatus(name, value);
  };

  await h.emit("session_start", { reason: "startup" });
  await h.tools.get("create_goal").execute("c1", { objective: "Guarded transitions" }, undefined, undefined, h.ctx);
  await h.tools
    .get("update_goal_progress")
    .execute(
      "p1",
      { items: [{ id: "step1", title: "Done step", status: "complete", evidence: "verified" }] },
      undefined,
      undefined,
      h.ctx,
    );

  // Status timer must NOT tick while idle (activeStartedAt == null) and identical setStatus calls are skipped.
  const writesBeforeTick = statusWrites;
  t.mock.timers.tick(5_000);
  assert.equal(statusWrites, writesBeforeTick, "timer must not tick when activeStartedAt is null");

  // Trigger waiting banner while selected item has evidence, then render TUI panel.
  await h.emit("agent_start");
  await h.emit("agent_end", { messages: [] });
  await h.commands.get("goal").handler("status", h.ctx);
  const panel = h.customRenders.at(-1)?.join("\n") ?? "";
  assert.match(panel, /evidence verified/);
  assert.match(panel, /waiting last turn made no tool-backed progress/);

  // Paused goals cannot be completed or blocked via update_goal.
  await h.commands.get("goal").handler("pause", h.ctx);
  await assert.rejects(
    h.tools.get("update_goal").execute("u1", { status: "complete" }, undefined, undefined, h.ctx),
    /while its status is paused/,
  );
  await assert.rejects(
    h.tools.get("update_goal").execute("u2", { status: "blocked" }, undefined, undefined, h.ctx),
    /while its status is paused/,
  );

  // Budget-limited goals may be marked complete, but not blocked.
  await h.commands.get("goal").handler("clear", h.ctx);
  await h.tools
    .get("create_goal")
    .execute("c2", { objective: "Budget goal", token_budget: 50 }, undefined, undefined, h.ctx);
  h.addAssistant({ input: 40, output: 20 });
  await h.emit("turn_end");
  await assert.rejects(
    h.tools.get("update_goal").execute("u3", { status: "blocked" }, undefined, undefined, h.ctx),
    /while its status is budget_limited/,
  );
  const done = await h.tools.get("update_goal").execute("u4", { status: "complete" }, undefined, undefined, h.ctx);
  assert.equal(done.details.goal.status, "complete");
  await h.shutdown();
});

test("property: blocker-streak transitions and usage-accounting reload equivalence (P-10)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let seed = 0x9e3779b9;
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };

  const h = harness();
  await h.emit("session_start", { reason: "startup" });
  // Pre-creation tokens must stay excluded.
  h.addAssistant({ input: 500, output: 100 });
  await h.tools.get("create_goal").execute("c0", { objective: "Property fuzz" }, undefined, undefined, h.ctx);

  let expectedTokens = 0;
  let usageSeq = 0;
  let paused = false;
  for (let step = 0; step < 35; step++) {
    const op = nextInt(7);
    if (op === 0) {
      const tokens = 10 + nextInt(90);
      h.entries.push({
        type: "usage",
        id: `prop-u-${++usageSeq}`,
        usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: {} },
      });
      if (!paused) expectedTokens += tokens;
    } else if (op === 1) {
      const input = 5 + nextInt(45);
      const output = 5 + nextInt(45);
      h.addAssistant({ input, output });
      if (!paused) expectedTokens += input + output;
      await h.emit("turn_end");
    } else if (op === 2 && !paused) {
      await h.tools
        .get("update_goal_progress")
        .execute(
          `p-${step}`,
          { items: [{ id: "blk", title: `Blocker ${step % 2}`, status: "blocked" }] },
          undefined,
          undefined,
          h.ctx,
        );
    } else if (op === 3 && !paused) {
      await h.emit("agent_start");
      await h.emit("tool_execution_start", { toolName: "bash" });
      await h.emit("agent_end", { messages: [] });
    } else if (op === 4 && !paused) {
      await h.commands.get("goal").handler("pause", h.ctx);
      paused = true;
    } else if (op === 5 && paused) {
      await h.commands.get("goal").handler("resume", h.ctx);
      paused = false;
    } else if (op === 6) {
      await h.shutdown();
      await h.emit("session_start", { reason: "reload" });
      const snap = (await h.tools.get("get_goal").execute("g", {}, undefined, undefined, h.ctx)).details.goal;
      assert.equal(snap.tokensUsed, expectedTokens, `step ${step}: reload lost/overcounted tokens`);
      assert.equal(snap.status, paused ? "paused" : "active");
    }
  }
  await h.shutdown();
  await h.emit("session_start", { reason: "reload" });
  const finalGoal = (await h.tools.get("get_goal").execute("gf", {}, undefined, undefined, h.ctx)).details.goal;
  assert.equal(finalGoal.tokensUsed, expectedTokens);
  await h.shutdown();
});
