import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  reconcileDashboardSelection,
  renderPeerMessages,
  SubagentDashboard,
  TakeoverView,
  type DashboardSelection,
} from "./src/ui/takeover.ts";

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as any;

function makeSnapshot(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Inspect ${id}`,
    prompt: "Inspect it",
    cwd: "/tmp/project",
    status: "running",
    createdAt: Date.now() - 5_000,
    meta: {
      origin: "model",
      modelLabel: "openai-codex/gpt-5.6-sol",
      agentType: "explore",
      capability: "execute",
      isolation: "none",
    },
    usage: { tokens: 50_000, contextWindow: 200_000 },
    transcript: [],
    liveAssistant: { text: "Reviewing the current dashboard output", thinking: "" },
    liveTools: [{ toolId: "t1", name: "read" }],
    queued: [],
    finalText: "",
    turns: 2,
    ...overrides,
  } as any;
}

test("dashboard selection follows its subagent id and falls back by row", () => {
  const selection: DashboardSelection = { id: "sa-7", index: 6 };

  reconcileDashboardSelection(selection, [
    { id: "sa-new" },
    ...Array.from({ length: 8 }, (_, index) => ({ id: `sa-${index + 1}` })),
  ]);
  assert.deepEqual(selection, { id: "sa-7", index: 7 });

  reconcileDashboardSelection(selection, [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `sa-${index + 1}` })),
    { id: "sa-8" },
    { id: "sa-9" },
  ]);
  assert.deepEqual(selection, { id: "sa-9", index: 7 });

  reconcileDashboardSelection(selection, [{ id: "sa-1" }, { id: "sa-2" }]);
  assert.deepEqual(selection, { id: "sa-2", index: 1 });

  reconcileDashboardSelection(selection, []);
  assert.deepEqual(selection, { id: undefined, index: 0 });
});

test("wide dashboard renders a bounded split-pane operations view", () => {
  const snapshot = makeSnapshot("sa-1", { title: "Inspect the terminal interface" });
  const listeners = new Set<() => void>();
  const aborted: string[] = [];
  const old = { ...snapshot, id: "sa-2", title: "Prior work", status: "cancelled", settledAt: 10 };
  const view = {
    list: () => [snapshot, old],
    get: () => snapshot,
    isLiveSendable: () => true,
    size: () => 2,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeTo() {
      return () => {};
    },
    requestAbort(id: string) {
      aborted.push(id);
    },
    requestSend: async () => {},
  } as any;
  const component = new SubagentDashboard(
    { terminal: { rows: 28 }, requestRender() {} } as any,
    plainTheme,
    { matches: () => false, getKeys: () => [] } as any,
    view,
    { index: 0 },
    () => {},
  );
  try {
    const lines = component.render(120);
    assert.match(lines.join("\n"), /Subagent operations/);
    assert.match(lines.join("\n"), /MODEL/);
    assert.match(lines.join("\n"), /CONTEXT/);
    assert.match(lines.join("\n"), /LATEST/);
    assert.ok(lines.every((line) => visibleWidth(line) <= 120));
    assert.match(lines.join("\n"), /Prior work/);
    component.handleInput("c");
    assert.doesNotMatch(component.render(120).join("\n"), /Prior work/);
    assert.match(component.render(120).join("\n"), /Inspect the terminal/);
    old.status = "running";
    assert.match(component.render(120).join("\n"), /Prior work/);
    old.status = "done";
    old.settledAt = 20;
    assert.match(component.render(120).join("\n"), /Prior work/);
    component.handleInput("x");
    assert.deepEqual(aborted, []);
    assert.match(component.render(120).join("\n"), /x again to abort/);
    component.handleInput("x");
    assert.deepEqual(aborted, ["sa-1"]);
  } finally {
    component.dispose();
  }
});

test("dashboard scroll indicators never overwrite the selected row across heights and positions", () => {
  const subs = Array.from({ length: 18 }, (_, i) => makeSnapshot(`sa-${i + 1}`, { title: `Agent ${i + 1}` }));
  const view = {
    list: () => subs,
    get: (id: string) => subs.find((s) => s.id === id),
    isLiveSendable: () => true,
    size: () => subs.length,
    subscribe: () => () => {},
    subscribeTo: () => () => {},
    requestAbort() {},
    requestSend: async () => {},
  } as any;

  for (const rows of [13, 16, 20]) {
    for (const index of [0, 1, 5, 8, 12, 16, 17]) {
      const selection: DashboardSelection = { id: subs[index]!.id, index };
      const dashboard = new SubagentDashboard(
        { terminal: { rows }, requestRender() {} } as any,
        plainTheme,
        { matches: () => false, getKeys: () => [] } as any,
        view,
        selection,
        () => {},
      );
      try {
        const rendered = dashboard.render(80);
        const joined = rendered.join("\n");
        assert.match(
          joined,
          new RegExp(`❯ .*${subs[index]!.id}\\b`),
          `selected ${subs[index]!.id} missing at rows=${rows}`,
        );
        assert.ok(rendered.every((line) => visibleWidth(line) <= 80));
      } finally {
        dashboard.dispose();
      }
    }
  }
});

test("TakeoverView sanitizes multiline ANSI title/errorText and surfaces send errors without losing input", async () => {
  const snap = makeSnapshot("sa-1", {
    title: "Line1\n\x1b[31mLine2\x1b[0m",
    errorText: "Boom\n\x1b[31mstack line\x1b[0m",
    status: "error",
  });
  let rejected = false;
  const view = {
    list: () => [snap],
    get: () => snap,
    isLiveSendable: () => false,
    size: () => 1,
    subscribe: () => () => {},
    subscribeTo: () => () => {},
    requestAbort() {},
    requestSend: async () => {
      rejected = true;
      throw new Error("Subagent session is closed.\nRetry from disk.");
    },
  } as any;

  const takeover = new TakeoverView(
    { terminal: { rows: 24 }, requestRender() {} } as any,
    plainTheme,
    { matches: () => false, getKeys: () => [] } as any,
    "sa-1",
    view,
    () => {},
  );
  try {
    const lines = takeover.render(80);
    for (const line of lines) {
      assert.equal(line.includes("\n"), false, "render lines must not contain embedded newlines");
      assert.equal(line.includes("\x1b[31m"), false, "render lines must not leak raw ANSI from title/error");
      assert.ok(visibleWidth(line) <= 80);
    }

    // Submit text and confirm rejection displays error and preserves input text.
    takeover.handleInput("follow up");
    takeover.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rejected, true);
    const afterError = takeover.render(80).join("\n");
    assert.match(afterError, /Subagent session is closed/);
    assert.match(afterError, /follow up/);
  } finally {
    takeover.dispose();
  }
});

test("renderPeerMessages sanitizes multiline/ANSI fields and bounds output to maxRows", () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    id: `m-${i}`,
    sentAt: 1_700_000_000_000 + i * 1_000,
    sender: `worker\n${i}`,
    senderId: `sa-${i}`,
    targetId: "sa-target",
    targetTitle: "\x1b[31mTarget\nTitle\x1b[0m",
    message: `Hello\nline ${i}\x1b[32m!`,
    status: i % 2 === 0 ? ("delivered" as const) : ("failed" as const),
    error: i % 2 === 1 ? "err\n\x1b[31mdetail" : undefined,
  }));
  const lines = renderPeerMessages(messages, 80, 14, plainTheme);
  assert.ok(lines.length <= 14, `expected <= 14 rows, got ${lines.length}`);
  for (const line of lines) {
    assert.equal(line.includes("\n"), false);
    assert.equal(line.includes("\x1b["), false);
    assert.ok(visibleWidth(line) <= 80);
  }
});
