import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import piContextUsage, { internals } from "./index.ts";

test("registers only the expected lifecycle handlers and command", () => {
  const events: string[] = [];
  const commands: Array<{ name: string; description?: string }> = [];
  const pi = {
    on(name: string) {
      events.push(name);
    },
    registerCommand(name: string, options: { description?: string }) {
      commands.push({ name, description: options.description });
    },
  };

  piContextUsage(pi as never);

  assert.deepEqual(events, ["message_end", "session_compact", "session_start", "model_select", "session_shutdown"]);
  assert.deepEqual(
    commands.map(({ name }) => name),
    ["context-usage"],
  );
});

test("only the session that mounted the card removes it, so a headless child cannot", async () => {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  piContextUsage({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand() {} } as never);
  const child = new Map<string, (event: any, ctx: any) => any>();
  piContextUsage({ on: (name: string, handler: any) => child.set(name, handler), registerCommand() {} } as never);
  const widgets: Array<[string, unknown]> = [];
  const ui = {
    setWidget(name: string, value: unknown) {
      widgets.push([name, value]);
    },
    theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
  };
  await handlers.get("session_start")?.(
    {},
    { hasUI: true, cwd: "/tmp", model: undefined, isProjectTrusted: () => false, getSystemPrompt: () => "", ui },
  );
  const block = {};
  const chat = { children: [block] };
  const renders: boolean[] = [];
  const globals = globalThis as any;
  globals.__piContextUsageBlock = block;
  globals.__piContextUsageChat = chat;
  globals.__piContextUsageTui = {
    requestRender(force: boolean) {
      renders.push(force);
    },
  };

  // An in-process subagent loads this extension headless; its lifecycle must not touch the card.
  await child.get("session_start")?.({}, { hasUI: false });
  await child.get("model_select")?.({ model: { provider: "p", id: "m" } }, { hasUI: false });
  await child.get("session_shutdown")?.({}, { hasUI: false });
  assert.deepEqual(chat.children, [block]);
  assert.equal(globals.__piContextUsageBlock, block);

  widgets.length = 0;
  await handlers.get("session_shutdown")?.({}, { hasUI: true, ui });
  assert.deepEqual(chat.children, []);
  assert.deepEqual(widgets, [["__pi_context_usage_capture", undefined]]);
  assert.deepEqual(renders, [true]);
  assert.equal(globals.__piContextUsageBlock, undefined);
  assert.equal(globals.__piContextUsageChat, undefined);
  assert.equal(globals.__piContextUsageTui, undefined);
});

test("quiet startup still mounts the card, which stays inside narrow widths", async () => {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  piContextUsage({
    on(name: string, handler: (event: any, ctx: any) => any) {
      handlers.set(name, handler);
    },
    registerCommand() {},
    getActiveTools: () => ["read"],
    getAllTools: () => [
      {
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: {} },
        sourceInfo: { source: "builtin" },
      },
    ],
  } as never);
  // quietStartup: Pi's document holds [header, empty loaded resources, chat].
  const resources = { children: [] as unknown[] };
  const document = { children: [{ children: [] }, resources, { children: [] }] };
  const tui = { children: [document], requestRender() {} };
  let capture: any;
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  await handlers.get("session_start")?.(
    {},
    {
      hasUI: true,
      cwd: "/tmp",
      model: undefined,
      isProjectTrusted: () => false,
      getSystemPrompt: () => "You are a helpful assistant.",
      getContextUsage: () => ({ tokens: 1200, contextWindow: 200000, percent: 0.6 }),
      sessionManager: { getBranch: () => [], buildContextEntries: () => [], getEntries: () => [] },
      ui: {
        theme,
        setWidget(name: string, value: any) {
          if (name === "__pi_context_usage_capture") capture = value;
        },
        setHeader() {
          throw new Error("Context Usage must not replace another extension's header");
        },
      },
    },
  );
  capture(tui).render(80);
  const deadline = Date.now() + 2_000;
  while (resources.children.length === 0 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(resources.children.length, 1);
  const block = resources.children[0] as { render(width: number): string[] };
  for (const width of [80, 12, 3]) {
    const lines = block.render(width);
    assert.ok(
      lines.every((line) => visibleWidth(line) <= width),
      `width ${width}`,
    );
  }
  assert.match(block.render(80).join("\n"), /~1\.2k|~1,200|~1200/);
  await handlers.get("session_shutdown")?.({}, { hasUI: true, ui: { setWidget() {} } });
});

test("keeps core parsing and estimate helpers available", () => {
  assert.equal(internals.stripAnsi("\u001b[31mred\u001b[0m"), "red");
  assert.equal(internals.cleanDenominator(2.6), 2.6);
  assert.equal(internals.cleanDenominator(-1), 4);
  assert.match(internals.contextWindowLabel(372_000), /372k/i);
  assert.deepEqual(internals.splitConfigPaths("C:\\config\\one.json;D:\\config\\two.json", ";"), [
    "C:\\config\\one.json",
    "D:\\config\\two.json",
  ]);
});

test("is standalone and has no private runtime imports", async () => {
  const source = await readFile(new URL("./index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\.\.\/_lib\//);
});

test("parses the Pi 1.0 structured system prompt without double counting", () => {
  const prompt = [
    "You are an expert coding assistant running in Pi.",
    "<tools>\n- read: Read file contents\n</tools>",
    "<rules>\n- Be concise in your responses\n</rules>",
    '<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/repo/AGENTS.md">\n# Repo rules\nUse bun.\n</project_instructions>\n</project_context>',
    "<skills>\nThe following skills provide specialized instructions for specific tasks.\nUse the read tool to load a skill's file when the task matches its description.\n\n<available_skills>\n  <skill>\n    <name>demo</name>\n    <description>Demo skill</description>\n    <location>/skills/demo/SKILL.md</location>\n  </skill>\n</available_skills>\n</skills>",
    "<cwd>\n/repo\n</cwd>",
  ].join("\n\n");

  const remainder = internals.getPromptRemainder(prompt);
  assert.doesNotMatch(remainder, /Repo rules/);
  assert.doesNotMatch(remainder, /available_skills|demo/);
  assert.match(remainder, /Be concise/);

  const { skills } = internals.buildSkillsSection(prompt, 4);
  assert.deepEqual(
    skills.map((skill) => skill.name),
    ["demo"],
  );
  assert.equal(internals.parseContextSections(prompt, 4).length, 1);
});

test("excludes direct tools hidden by codemode.mode=only and matches Claude 5.x heuristic", () => {
  const heuristic = internals.resolveHeuristic(
    { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" },
    {},
  );
  assert.equal(heuristic.label, "Claude 4.7+ heuristic");
  assert.equal(heuristic.textDenominator, 2.6);

  const snapshot = internals.buildSnapshot(
    {
      getActiveTools: () => ["codemode", "read", "ask_user"],
      getSettings: () => ({ codemode: { mode: "only" } }),
      getAllTools: () => [
        {
          name: "codemode",
          description: "Run scripts",
          exposure: "model-only",
          parameters: { type: "object", properties: {} },
          sourceInfo: { source: "builtin" },
        },
        {
          name: "read",
          description: "Read files",
          exposure: "direct",
          parameters: { type: "object", properties: { path: { type: "string" } } },
          sourceInfo: { source: "builtin" },
        },
        {
          name: "ask_user",
          description: "Ask user",
          exposure: "model-only",
          parameters: { type: "object", properties: {} },
          sourceInfo: { source: "extension" },
        },
      ],
    } as never,
    () => "You are Pi.",
  );
  assert.deepEqual(
    snapshot.tools.map((tool) => tool.name),
    ["codemode", "ask_user"],
  );
  const toolsSection = snapshot.sections.find((section) => section.id === "tools");
  assert.match(toolsSection?.title ?? "", /Tools \(2\/3 declared\)/);
});
