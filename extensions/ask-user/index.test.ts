import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import askUserExtension, { answerMessage, AskUserView } from "./index.ts";

interface RegisteredTool {
  name: string;
  description: string;
  promptGuidelines: string[];
  parameters: { properties: { options: { minItems: number; maxItems: number } } };
  execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: undefined, ctx: any): Promise<any>;
}

test("registers a narrowly gated ask_user tool", () => {
  let tool: RegisteredTool | undefined;
  const api = {
    registerTool(definition: RegisteredTool) {
      tool = definition;
    },
  };
  askUserExtension(api as unknown as ExtensionAPI);

  assert.ok(tool);
  assert.equal(tool.name, "ask_user");
  assert.match(tool.description, /materially blocks safe progress/);
  assert.match(tool.description, /reversible low-risk default/);
  assert.ok(tool.promptGuidelines.every((line) => line.includes("ask_user")));
  assert.equal(tool.parameters.properties.options.minItems, 2);
  assert.equal(tool.parameters.properties.options.maxItems, 5);
});

test("rejects blank and duplicate choices after display normalization", async () => {
  let tool: RegisteredTool | undefined;
  askUserExtension({
    registerTool(definition: RegisteredTool) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);
  const ctx = { mode: "print" };
  await assert.rejects(
    tool!.execute(
      "blank",
      { question: "Choose", options: [{ label: " \u001b[31m " }, { label: "Valid" }] },
      undefined,
      undefined,
      ctx,
    ),
    /visible text/,
  );
  await assert.rejects(
    tool!.execute(
      "duplicate",
      { question: "Choose", options: [{ label: "Keep" }, { label: "  keep  " }] },
      undefined,
      undefined,
      ctx,
    ),
    /distinct/,
  );
  await assert.rejects(
    tool!.execute(
      "spacing",
      { question: "Choose", options: [{ label: "Use  the  cache" }, { label: "Use the cache" }] },
      undefined,
      undefined,
      ctx,
    ),
    /distinct/,
  );
});

test("formats selected, custom, and dismissed answers without filler", () => {
  assert.equal(
    answerMessage({ answer: "Keep current behavior", custom: false, optionIndex: 2 }),
    "The user selected option 2: Keep current behavior",
  );
  assert.equal(
    answerMessage({ answer: "Use the staging account", custom: true }),
    "The user wrote: Use the staging account",
  );
  assert.match(answerMessage(null), /dismissed/);
});

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as any;
function stubEditor() {
  return {
    focused: false,
    onSubmit: undefined as any,
    render: () => ["> draft"],
    handleInput() {},
    setText() {},
    invalidate() {},
  } as any;
}

test("long questions scroll while choices and controls stay visible; long labels wrap", () => {
  const question = Array.from({ length: 60 }, (_, index) => `Line ${index} of a very long question body.`).join("\n");
  const options = [
    { label: `Deploy to the production cluster in the primary region with the ${"x".repeat(40)} flag enabled` },
    { label: `Deploy to the production cluster in the primary region with the ${"x".repeat(40)} flag disabled` },
    { label: "Write my own answer…", custom: true },
  ];
  const view = new AskUserView(
    question,
    options,
    theme,
    () => {},
    () => {},
    stubEditor(),
    () => 20,
  );
  const lines = view.render(60);
  assert.ok(lines.length <= 20, `rendered ${lines.length} rows`);
  assert.ok(lines.every((line) => visibleWidth(line) <= 60));
  const text = lines.join("\n");
  assert.match(text, /^\s+enabled/m);
  assert.match(text, /^\s+disabled/m);
  assert.match(text, /Write my own answer/);
  assert.match(text, /choose/);
  assert.match(text, /pgup\/pgdn question 1-/);
  view.handleInput("\x1b[6~");
  assert.match(view.render(60).join("\n"), /Line 5 /);
});

test("ctrl+c dismisses even while writing a custom answer", () => {
  let result: unknown = "pending";
  const view = new AskUserView(
    "Choose",
    [{ label: "A" }, { label: "B" }, { label: "Write my own answer…", custom: true }],
    theme,
    () => {},
    (selection) => {
      result = selection;
    },
    stubEditor(),
  );
  view.handleInput("3");
  view.handleInput("\x03");
  assert.equal(result, null);
});

test("validation errors render as errors, not as a dismissed question", () => {
  let tool: any;
  askUserExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);
  const rendered = tool
    .renderResult(
      { content: [{ type: "text", text: "option labels must be distinct after normalization." }] },
      { expanded: false, isPartial: false },
      theme,
      { isError: true },
    )
    .render(120)
    .join("\n");
  assert.match(rendered, /not asked/);
  assert.doesNotMatch(rendered, /dismissed/);
});

test("renders unavailable status distinctly from dismissed", () => {
  let tool: any;
  askUserExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);
  const rendered = tool
    .renderResult(
      {
        content: [{ type: "text", text: "Interactive choices are unavailable." }],
        details: {
          question: "Q",
          options: ["A", "B"],
          answer: null,
          custom: false,
          cancelled: true,
          unavailable: true,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      { isError: false },
    )
    .render(120)
    .join("\n");
  assert.match(rendered, /● unavailable/);
  assert.doesNotMatch(rendered, /● dismissed/);
});

test("passes OSC 7501 blocked status to ctx.ui.custom in tui mode", async () => {
  let tool: any;
  askUserExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);
  let capturedOptions: any;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      async custom(_factory: any, options: any) {
        capturedOptions = options;
        return { answer: "Option A", custom: false, optionIndex: 1 };
      },
    },
  };
  const result = await tool.execute(
    "t1",
    {
      question: "Pick a\ndeployment target",
      options: [{ label: "Option A" }, { label: "Option B" }],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.deepEqual(capturedOptions?.blocked, { kind: "question", message: "Pick a deployment target" });
  assert.equal(result.details.answer, "Option A");
});

test("falls back to select/input in rpc mode when hasUI is true and honors abort signal", async () => {
  let tool: any;
  askUserExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);

  const selectCalls: any[] = [];
  const inputCalls: any[] = [];
  const controller = new AbortController();
  const rpcCtx = {
    mode: "rpc",
    hasUI: true,
    ui: {
      async select(title: string, options: string[], opts: any): Promise<string | undefined> {
        selectCalls.push({ title, options, opts });
        return options[1];
      },
      async input(title: string, placeholder: string, opts: any) {
        inputCalls.push({ title, placeholder, opts });
        return "Custom RPC answer";
      },
    },
  };

  const picked = await tool.execute(
    "rpc1",
    {
      question: "Target env?",
      options: [
        { label: "Staging", description: "Safe sandbox" },
        { label: "Production", description: "Live users" },
      ],
    },
    controller.signal,
    undefined,
    rpcCtx,
  );
  assert.equal(picked.details.answer, "Production");
  assert.equal(picked.details.custom, false);
  assert.equal(picked.details.cancelled, false);
  assert.equal(selectCalls[0].opts.signal, controller.signal);
  assert.equal(selectCalls[0].opts.blockedKind, "question");

  // Selecting custom option chains to ctx.ui.input().
  rpcCtx.ui.select = async (_title: string, options: string[]) => options.at(-1);
  const custom = await tool.execute(
    "rpc2",
    { question: "Target env?", options: [{ label: "Staging" }, { label: "Production" }] },
    controller.signal,
    undefined,
    rpcCtx,
  );
  assert.equal(custom.details.answer, "Custom RPC answer");
  assert.equal(custom.details.custom, true);
  assert.equal(inputCalls.length, 1);

  // Aborted signal cancels immediately without invoking UI dialogs.
  controller.abort();
  let calledAfterAbort = false;
  rpcCtx.ui.select = async () => {
    calledAfterAbort = true;
    return undefined;
  };
  const aborted = await tool.execute(
    "rpc3",
    { question: "Target env?", options: [{ label: "Staging" }, { label: "Production" }] },
    controller.signal,
    undefined,
    rpcCtx,
  );
  assert.equal(calledAfterAbort, false);
  assert.equal(aborted.details.cancelled, true);

  // rpc without UI stays unavailable.
  const noUi = await tool.execute(
    "rpc4",
    { question: "Target env?", options: [{ label: "Staging" }, { label: "Production" }] },
    undefined,
    undefined,
    { mode: "rpc", hasUI: false },
  );
  assert.equal(noUi.details.unavailable, true);
});

test("24-row terminal editing mode keeps custom editor visible within maxRows", () => {
  const options = Array.from({ length: 5 }, (_, i) => ({
    label: `Option ${i + 1}`,
    description: `Detailed consequence for choice ${i + 1} that takes space`,
  }));
  options.push({ label: "Write my own answer…", description: undefined as any, custom: true } as any);
  const view = new AskUserView(
    "Which deployment strategy should we follow for this release?",
    options,
    theme,
    () => {},
    () => {},
    {
      ...stubEditor(),
      render: () => ["┌──────────┐", "│ > custom │", "└──────────┘"],
    },
    () => 18,
  );
  view.handleInput("6");
  const lines = view.render(72);
  assert.ok(lines.length <= 18, `expected <= 18 rows, got ${lines.length}`);
  assert.ok(lines.every((line) => visibleWidth(line) <= 72));
  assert.match(lines.join("\n"), /> custom/);
  assert.match(lines.join("\n"), /enter submit/);
});

test("property: NFKC dedup and AskUserView height/width bounds across heights 14..40", async () => {
  let tool: any;
  askUserExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as unknown as ExtensionAPI);

  // NFKC compatibility duplicates must be rejected.
  for (const [a, b] of [
    ["ﬁle", "file"],
    ["① Option", "1 Option"],
    ["FOO\t\nbar", "foo bar"],
  ]) {
    await assert.rejects(
      tool.execute("dup", { question: "Pick", options: [{ label: a }, { label: b }] }, undefined, undefined, {
        mode: "print",
      }),
      /distinct/,
    );
  }

  let seed = 0x2468ace1;
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };

  for (let trial = 0; trial < 40; trial++) {
    const height = 14 + (trial % 27); // 14..40
    const width = 48 + nextInt(53); // 48..100
    const count = 2 + nextInt(4); // 2..5
    const options = Array.from({ length: count }, (_, idx) => ({
      label: `Choice ${idx + 1} ${"word ".repeat(1 + nextInt(12))}`,
      description: nextInt(2) === 0 ? `Desc ${idx + 1} ${"detail ".repeat(1 + nextInt(10))}` : undefined,
    }));
    options.push({ label: "Write my own answer…", description: undefined, custom: true } as any);
    const question = Array.from({ length: 1 + nextInt(8) }, (_, i) => `Q${i} ${"context ".repeat(3)}`).join("\n");
    const editor = {
      ...stubEditor(),
      render: () => ["┌────┐", "│ >  │", "└────┘"],
    };
    const view = new AskUserView(
      question,
      options,
      theme,
      () => {},
      () => {},
      editor,
      () => height,
    );

    const normalLines = view.render(width);
    assert.ok(normalLines.length <= height, `trial ${trial} normal: ${normalLines.length} > ${height}`);
    assert.ok(normalLines.every((line) => visibleWidth(line) <= width));

    // Enter editing mode on custom option.
    view.handleInput(String(options.length));
    const editLines = view.render(width);
    assert.ok(editLines.length <= height, `trial ${trial} editing: ${editLines.length} > ${height}`);
    assert.ok(editLines.every((line) => visibleWidth(line) <= width));
    assert.match(editLines.join("\n"), /│ >  │/);
  }
});
