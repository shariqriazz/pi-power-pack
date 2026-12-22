import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { loadInputMode, saveInputMode } from "./config.ts";
import { createInputModeExtension } from "./index.ts";
import { readSessionLines } from "../shared/session-published.ts";

function temporaryConfig() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-input-mode-"));
  return { directory, file: path.join(directory, "input-mode.json") };
}

function harness(file: string) {
  const commands = new Map<string, any>();
  const hooks = new Map<string, (...args: any[]) => any>();
  const sent: Array<{ content: any; options: any }> = [];
  const statuses: Array<string | undefined> = [];
  const notices: Array<{ message: string; level: string }> = [];
  const ui = {
    setStatus(_key: string, value: string | undefined) {
      statuses.push(value);
    },
    notify(message: string, level: string) {
      notices.push({ message, level });
    },
    async select() {
      return undefined;
    },
  };
  createInputModeExtension({ configFile: file })({
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    on(name: string, handler: (...args: any[]) => any) {
      hooks.set(name, handler);
    },
    sendUserMessage(content: any, options: any) {
      sent.push({ content, options });
    },
  } as never);
  return { commands, hooks, sent, statuses, notices, ui };
}

test("configuration defaults safely and persists an atomic restrictive document", () => {
  const fixture = temporaryConfig();
  try {
    assert.equal(loadInputMode(fixture.file), "steer");
    fs.writeFileSync(fixture.file, "not json");
    assert.equal(loadInputMode(fixture.file), "steer");
    saveInputMode("interrupt", fixture.file);
    assert.equal(loadInputMode(fixture.file), "interrupt");
    assert.equal(fs.statSync(fixture.file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("steer, interrupt, and follow-up modes preserve distinct input semantics", async () => {
  const fixture = temporaryConfig();
  try {
    const app = harness(fixture.file);
    const input = app.hooks.get("input")!;
    let aborts = 0;
    const context = {
      signal: new AbortController().signal,
      abort() {
        aborts += 1;
      },
    };
    const event = { type: "input", text: "new direction", source: "interactive", streamingBehavior: "steer" };

    assert.deepEqual(input(event, context), { action: "continue" });
    assert.equal(aborts, 0);
    assert.equal(app.sent.length, 0);

    const commandContext = { hasUI: true, ui: app.ui };
    await app.commands.get("input-mode").handler("interrupt", commandContext);
    assert.equal(loadInputMode(fixture.file), "interrupt");
    assert.deepEqual(input(event, context), { action: "handled" });
    assert.equal(aborts, 1);
    assert.equal(app.sent.length, 0);
    // With no model request to cancel, an interrupt steers instead of waiting for settlement.
    assert.deepEqual(input(event, { abort: context.abort }), { action: "continue" });
    assert.equal(aborts, 1);
    app.hooks.get("agent_settled")?.();
    assert.deepEqual(app.sent, [
      {
        content: "new direction",
        options: { deliverAs: "steer", expandPromptTemplates: true },
      },
    ]);

    const image = { type: "image", data: "fixture", mimeType: "image/png" };
    input({ ...event, text: "first", images: [image] }, context);
    input({ ...event, text: "second" }, context);
    app.hooks.get("agent_settled")?.();
    assert.deepEqual(app.sent.at(-1), {
      content: [
        { type: "text", text: "first" },
        image,
        { type: "text", text: "\n\n---\n\n" },
        { type: "text", text: "second" },
      ],
      options: { deliverAs: "steer", expandPromptTemplates: true },
    });

    await app.commands.get("input-mode").handler("follow-up", commandContext);
    assert.deepEqual(input({ ...event, images: [image] }, context), { action: "handled" });
    assert.deepEqual(app.sent.at(-1), {
      content: [{ type: "text", text: "new direction" }, image],
      options: { deliverAs: "followUp", expandPromptTemplates: true },
    });

    assert.deepEqual(input({ ...event, source: "extension" }, context), { action: "continue" });
    assert.deepEqual(input({ ...event, streamingBehavior: "followUp" }, context), { action: "continue" });
    assert.deepEqual(input({ ...event, streamingBehavior: undefined }, context), { action: "continue" });
    assert.equal(app.sent.length, 3);
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("command validates direct input and exposes non-default mode status", async () => {
  const fixture = temporaryConfig();
  try {
    const app = harness(fixture.file);
    app.hooks.get("session_start")?.({}, { hasUI: true, ui: app.ui });
    assert.equal(app.statuses.at(-1), undefined);

    const commandContext = { hasUI: true, ui: app.ui };
    await app.commands.get("input-mode").handler("invalid", commandContext);
    assert.equal(loadInputMode(fixture.file), "steer");
    assert.match(app.notices.at(-1)?.message ?? "", /Usage: \/input-mode/);

    await app.commands.get("input-mode").handler("interrupt", commandContext);
    assert.equal(app.statuses.at(-1), "input: interrupt");

    // A failed save leaves the live mode and its status unchanged.
    fs.rmSync(fixture.file, { force: true });
    fs.mkdirSync(fixture.file);
    await app.commands.get("input-mode").handler("follow-up", commandContext);
    assert.equal(app.statuses.at(-1), "input: interrupt");
    assert.match(app.notices.at(-1)?.message ?? "", /Input mode unchanged \(interrupt\)/);
    const input = app.hooks.get("input")!;
    let aborts = 0;
    input(
      { type: "input", text: "x", source: "interactive", streamingBehavior: "steer" },
      {
        signal: new AbortController().signal,
        abort() {
          aborts += 1;
        },
      },
    );
    assert.equal(aborts, 1, "interrupt mode is still live");
    app.hooks.get("session_shutdown")?.();
    assert.equal(app.statuses.at(-1), undefined);
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("argument completions, slash-command bypass, redirect publishing, and teardown clearing", async () => {
  const fixture = temporaryConfig();
  try {
    const app = harness(fixture.file);
    const sessionManager = {};
    const cmd = app.commands.get("input-mode");
    assert.deepEqual(
      cmd.getArgumentCompletions("")?.map((item: any) => item.value),
      ["steer", "interrupt", "follow-up"],
    );
    assert.deepEqual(
      cmd.getArgumentCompletions("in")?.map((item: any) => item.value),
      ["interrupt"],
    );
    assert.equal(cmd.getArgumentCompletions("zzz"), null);

    app.hooks.get("session_start")?.({}, { hasUI: true, ui: app.ui, sessionManager });
    await cmd.handler("interrupt", { hasUI: true, ui: app.ui });
    const input = app.hooks.get("input")!;
    let aborts = 0;
    const ctx = {
      sessionManager,
      signal: new AbortController().signal,
      abort() {
        aborts += 1;
      },
    };

    // Slash commands (e.g. RPC /compact) are never intercepted in interrupt or follow-up mode.
    assert.deepEqual(
      input({ type: "input", text: "/compact", source: "interactive", streamingBehavior: "steer" }, ctx),
      { action: "continue" },
    );
    assert.deepEqual(
      input({ type: "input", text: "   /quit", source: "interactive", streamingBehavior: "steer" }, ctx),
      { action: "continue" },
    );
    assert.equal(aborts, 0);
    assert.deepEqual(readSessionLines("input-mode:interrupt-redirect", sessionManager), []);

    await cmd.handler("follow-up", { hasUI: true, ui: app.ui });
    assert.deepEqual(
      input({ type: "input", text: "/compact", source: "interactive", streamingBehavior: "steer" }, ctx),
      { action: "continue" },
    );
    assert.equal(app.sent.length, 0);

    // Queued interrupt publishes redirect marker and is discarded on switch/fork/tree.
    await cmd.handler("interrupt", { hasUI: true, ui: app.ui });
    for (const lifecycleEvent of ["session_before_switch", "session_before_fork", "session_tree"] as const) {
      assert.deepEqual(
        input({ type: "input", text: `msg-${lifecycleEvent}`, source: "interactive", streamingBehavior: "steer" }, ctx),
        { action: "handled" },
      );
      assert.deepEqual(readSessionLines("input-mode:interrupt-redirect", sessionManager), ["pending"]);
      app.hooks.get(lifecycleEvent)?.({}, ctx);
      assert.deepEqual(readSessionLines("input-mode:interrupt-redirect", sessionManager), []);
      app.hooks.get("agent_settled")?.({}, ctx);
      assert.equal(app.sent.length, 0, `${lifecycleEvent} must discard pending interrupts`);
    }

    app.hooks.get("session_shutdown")?.();
    assert.deepEqual(readSessionLines("input-mode:interrupt-redirect", sessionManager), []);
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("property: FIFO interrupt merging, slash-command bypass, and teardown discard", async () => {
  const fixture = temporaryConfig();
  try {
    const app = harness(fixture.file);
    const sessionManager = {};
    app.hooks.get("session_start")?.({}, { hasUI: true, ui: app.ui, sessionManager });
    await app.commands.get("input-mode").handler("interrupt", { hasUI: true, ui: app.ui });
    const input = app.hooks.get("input")!;
    const ctx = {
      sessionManager,
      signal: new AbortController().signal,
      abort() {},
    };

    let seed = 0x51a7c3d1;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    let expectedPending: string[] = [];
    for (let step = 0; step < 50; step++) {
      const action = nextInt(6);
      if (action < 3) {
        const text = `turn-${step}`;
        const res = input({ type: "input", text, source: "interactive", streamingBehavior: "steer" }, ctx);
        assert.deepEqual(res, { action: "handled" });
        expectedPending.push(text);
      } else if (action === 3) {
        const res = input(
          { type: "input", text: ` /cmd-${step}`, source: "interactive", streamingBehavior: "steer" },
          ctx,
        );
        assert.deepEqual(res, { action: "continue" });
      } else if (action === 4) {
        const beforeSent = app.sent.length;
        app.hooks.get("agent_settled")?.({}, ctx);
        if (expectedPending.length === 0) {
          assert.equal(app.sent.length, beforeSent);
        } else {
          assert.equal(app.sent.length, beforeSent + 1);
          const payload = app.sent.at(-1)!.content;
          if (expectedPending.length === 1) {
            assert.equal(payload, expectedPending[0]);
          } else {
            const texts = (payload as Array<{ text: string }>)
              .map((part) => part.text)
              .filter((t) => t !== "\n\n---\n\n");
            assert.deepEqual(texts, expectedPending);
          }
          expectedPending = [];
        }
      } else {
        const ev = (["session_before_switch", "session_before_fork", "session_tree"] as const)[nextInt(3)]!;
        app.hooks.get(ev)?.({}, ctx);
        expectedPending = [];
      }
      assert.deepEqual(
        readSessionLines("input-mode:interrupt-redirect", sessionManager),
        expectedPending.length > 0 ? ["pending"] : [],
      );
    }
    app.hooks.get("session_shutdown")?.();
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});
