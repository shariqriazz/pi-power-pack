import assert from "node:assert/strict";
import test from "node:test";
import extension from "./index.ts";

function addHook(hooks: Map<string, (...args: any[]) => any>) {
  return (name: string, handler: (...args: any[]) => any) => {
    const previous = hooks.get(name);
    hooks.set(
      name,
      previous
        ? (...args: any[]) => {
            previous(...args);
            handler(...args);
          }
        : handler,
    );
  };
}

test("registers the PTY tool surface, control-center commands, and lifecycle cleanup", () => {
  const tools = new Map<string, any>();
  const commands: string[] = [];
  const hooks: string[] = [];
  const renderers: string[] = [];
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    registerMessageRenderer(name: string) {
      renderers.push(name);
    },
    on(name: string) {
      hooks.push(name);
    },
    sendMessage() {},
    sendUserMessage() {},
  } as never);

  assert.deepEqual(
    [...tools.keys()],
    ["bg_start_terminal", "bg_read_terminal", "bg_write_terminal", "bg_list_terminals", "bg_stop_terminal"],
  );
  assert.deepEqual(commands, ["term", "ps"]);
  assert.deepEqual(renderers, ["background-terminal-result"]);
  assert.ok(hooks.includes("session_start"));
  assert.ok(hooks.includes("agent_start"));
  assert.ok(hooks.includes("agent_settled"));
  assert.ok(hooks.includes("session_shutdown"));

  const start = tools.get("bg_start_terminal");
  assert.match(start.description, /pseudo-terminal \(PTY\)/);
  assert.match(start.description, /arrives as a new message that starts your next turn/);
  const guidelines = start.promptGuidelines.join("\n");
  assert.match(guidelines, /more than about a minute or whose duration you cannot predict/);
  assert.match(guidelines, /timeout over 60 seconds, use bg_start_terminal instead/);
  assert.match(guidelines, /end the turn/);
  assert.match(guidelines, /instead of polling with bg_read_terminal or bg_list_terminals/);
  assert.match(JSON.stringify(start.parameters), /working_dir/);

  const read = tools.get("bg_read_terminal");
  assert.match(read.description, /when the user asks for progress or the process is waiting for input/);
  assert.match(read.description, /Completion output arrives on its own/);
  for (const tool of tools.values()) {
    const scriptable = tool.name === "bg_read_terminal" || tool.name === "bg_list_terminals";
    assert.equal(tool.exposure, scriptable ? undefined : "model-only", `${tool.name} exposure`);
    assert.equal(typeof tool.renderCall, "function", `${tool.name} should render a compact call card`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} should render a compact result card`);
  }

  const write = tools.get("bg_write_terminal");
  assert.match(write.description, /Ctrl\+C/);
  assert.match(write.description, /bg_stop_terminal/);
  assert.match(JSON.stringify(write.parameters), /press_enter/);
});

test("aborting startup stops the newly created terminal instead of orphaning it", async () => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  const messages: any[] = [];
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage(message: any) {
      messages.push(message);
    },
    sendUserMessage(message: any) {
      messages.push(message);
    },
  } as never);
  const context = { cwd: process.cwd(), hasUI: false, isIdle: () => false, ui: {} };
  hooks.get("session_start")?.({}, context);
  const controller = new AbortController();
  const starting = tools
    .get("bg_start_terminal")
    .execute(
      "call-abort",
      { command: "sleep 30", title: "abort fixture", wait_ms: 5_000 },
      controller.signal,
      undefined,
      context,
    );
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(starting, /aborted/);

  const listed = await tools.get("bg_list_terminals").execute();
  assert.equal(listed.details.terminals.length, 1);
  assert.equal(listed.details.terminals[0].status, "killed");
  assert.equal(messages.length, 0);
  await hooks.get("session_shutdown")?.();
});

test("settlement waits locally while the parent is active and flushes at agent_settled", async () => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  const custom: Array<{ message: any; options: any }> = [];
  const user: Array<{ content: any; options: any }> = [];
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage(message: any, options: any) {
      custom.push({ message, options });
    },
    sendUserMessage(content: any, options: any) {
      user.push({ content, options });
    },
  } as never);

  let idle = false;
  const context = {
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => idle,
    ui: {},
  };
  hooks.get("session_start")?.({}, context);
  hooks.get("agent_start")?.({});
  const started = await tools.get("bg_start_terminal").execute(
    "call-read-settled",
    {
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('finished'), 30)"`,
      title: "read completion fixture",
      wait_ms: 0,
    },
    undefined,
    undefined,
    context,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  // bg_list_terminals reports the exit without showing the output, so the result is still owed.
  const listed = await tools.get("bg_list_terminals").execute("call-list", {}, undefined);
  assert.equal(listed.details.terminals.find((terminal: any) => terminal.id === started.details.id)?.status, "done");
  assert.equal(custom.length, 0, "active-parent settlement must stay out of Pi's visible queues");
  assert.deepEqual(user, []);
  idle = true;
  hooks.get("agent_settled")?.({});
  assert.equal(custom.length, 1);
  assert.match(custom[0]?.message.content, /read completion fixture.*completed successfully/s);
  assert.deepEqual(custom[0]?.options, { triggerTurn: true });
  await hooks.get("session_shutdown")?.();
});

test("a terminal that settles during its initial read returns synchronously without a duplicate follow-up", async () => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  const messages: any[] = [];
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage(message: any) {
      messages.push(message);
    },
    sendUserMessage(message: any) {
      messages.push(message);
    },
  } as never);

  const context = { cwd: process.cwd(), hasUI: false, isIdle: () => false, ui: {} };
  hooks.get("session_start")?.({}, context);
  const result = await tools
    .get("bg_start_terminal")
    .execute(
      "call-sync-settle",
      { command: `${JSON.stringify(process.execPath)} -e ""`, title: "sync fixture", wait_ms: 5_000 },
      undefined,
      undefined,
      context,
    );
  assert.equal(result.details.status, "done");
  assert.equal(messages.length, 0);
  await hooks.get("session_shutdown")?.();
});

test("a model-started terminal returns immediately and wakes an idle parent on completion", async () => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  const custom: Array<{ message: any; options: any }> = [];
  const user: Array<{ content: any; options: any }> = [];
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage(message: any, options: any) {
      custom.push({ message, options });
    },
    sendUserMessage(content: any, options: any) {
      user.push({ content, options });
    },
  } as never);

  const context = {
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => true,
    ui: {},
  };
  hooks.get("session_start")?.({}, context);
  const startedAt = Date.now();
  const result = await tools.get("bg_start_terminal").execute(
    "call-1",
    {
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('finished'), 40)"`,
      title: "completion fixture",
      wait_ms: 0,
    },
    undefined,
    undefined,
    context,
  );
  assert.equal(result.details.status, "running");
  assert.ok(Date.now() - startedAt < 500, "bg_start_terminal should not wait for process completion");

  const deadline = Date.now() + 2_000;
  while (custom.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(custom.length, 1);
  assert.match(custom[0]?.message.content, /completion fixture.*completed successfully/s);
  assert.deepEqual(custom[0]?.options, { triggerTurn: true });
  assert.deepEqual(user, []);
  await hooks.get("session_shutdown")?.();
});

test("/term stop accepts space- and comma-separated ids", async () => {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  extension({
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string, definition: any) {
      commands.set(name, definition);
    },
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage() {},
    sendUserMessage() {},
  } as never);
  const notes: string[] = [];
  const context = {
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify(message: string) {
        notes.push(message);
      },
    },
  };
  hooks.get("session_start")?.({}, context);
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const started = await tools
      .get("bg_start_terminal")
      .execute(`call-${index}`, { command: "sleep 30", wait_ms: 0 }, undefined, undefined, context);
    ids.push(started.details.id);
  }
  await commands.get("term").handler(`stop ${ids[0]}\t${ids[1]},${ids[2]}`, context);
  const listed = await tools.get("bg_list_terminals").execute("list", {}, undefined, undefined, context);
  for (const id of ids) {
    assert.equal(listed.details.terminals.find((terminal: any) => terminal.id === id)?.status, "killed", id);
  }
  await commands.get("term").handler("start", context);
  await commands.get("term").handler("stop", context);
  assert.ok(notes.some((note) => /Usage: \/term start <command>/.test(note)));
  assert.ok(notes.some((note) => /Usage: \/term stop <id>/.test(note)));
  await hooks.get("session_shutdown")?.();
});

test("bg_write_terminal waits for output after its input and captures delayed REPL replies", async () => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  extension({
    registerTool: (definition: any) => tools.set(definition.name, definition),
    registerCommand() {},
    registerMessageRenderer() {},
    on: addHook(hooks),
    sendMessage() {},
    sendUserMessage() {},
  } as never);
  const context = { cwd: process.cwd(), hasUI: false, isIdle: () => false, ui: {} };
  hooks.get("session_start")?.({}, context);
  hooks.get("agent_start")?.({}, context);
  const script = `console.log("ready"); process.stdin.once("data", () => setTimeout(() => { console.log("repl-reply:42"); setTimeout(() => process.exit(0), 200); }, 20));`;
  await tools
    .get("bg_start_terminal")
    .execute(
      "s1",
      { command: `${JSON.stringify(process.execPath)} -e '${script}'`, wait_ms: 0 },
      undefined,
      undefined,
      context,
    );
  await new Promise((resolve) => setTimeout(resolve, 500));
  // cursor 0 leaves "ready" unread; the call must wait for echo AND the delayed REPL reply.
  const result = await tools
    .get("bg_write_terminal")
    .execute("w1", { id: "term-1", input: "hello-input", cursor: 0, wait_ms: 3_000 }, undefined, undefined, context);
  assert.match(result.content[0].text, /ready[\s\S]*hello-input[\s\S]*repl-reply:42/);
  await hooks.get("session_shutdown")?.();
});

test("expanded background-terminal-result renders plain text instead of parsing Markdown", () => {
  const renderers = new Map<string, any>();
  extension({
    registerTool() {},
    registerCommand() {},
    registerMessageRenderer(name: string, renderer: any) {
      renderers.set(name, renderer);
    },
    on() {},
    sendMessage() {},
    sendUserMessage() {},
  } as never);
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const renderer = renderers.get("background-terminal-result");
  const component = renderer(
    {
      content: "Background terminal term-1 completed.\n\n# not-a-heading\n**literal** | col |",
      details: { id: "term-1", title: "build", status: "done", exitCode: 0 },
    },
    { expanded: true },
    theme,
  );
  const rendered = component.render(80).join("\n");
  assert.match(rendered, /# not-a-heading/);
  assert.match(rendered, /\*\*literal\*\* \| col \|/);
});
