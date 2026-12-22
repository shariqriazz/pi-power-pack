import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { TerminalDashboard, TerminalDetail } from "./src/ui.ts";

const snapshot = {
  id: "term-1",
  title: "Development server",
  command: "npm run dev -- --host 127.0.0.1",
  cwd: "/tmp/project",
  pid: 1234,
  status: "running",
  createdAt: Date.now() - 5_000,
  output: {
    text: "ready on http://127.0.0.1:3000\r\n",
    totalBytes: 32,
    truncatedBytes: 0,
    cursor: 32,
    version: 1,
    spillPath: "/tmp/private.log",
    spillTruncated: false,
  },
  cols: 120,
  rows: 30,
} as any;

test("terminal dashboard renders bounded live PTY metadata and output", () => {
  const listeners = new Set<() => void>();
  const finished = { ...snapshot, id: "term-2", title: "Old job", status: "failed", settledAt: 10 };
  const view = {
    list: () => [snapshot, finished],
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeTo() {
      return () => {};
    },
    requestKill() {},
    requestWrite() {},
    requestResize() {},
  } as any;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  const dashboard = new TerminalDashboard(
    { terminal: { rows: 28 }, requestRender() {} } as any,
    theme,
    { matches: () => false, getKeys: () => [] } as any,
    view,
    { index: 0 },
    () => {},
  );
  try {
    const lines = dashboard.render(120);
    const text = lines.join("\n");
    assert.match(text, /Background terminals/);
    assert.match(text, /PTY sessions/);
    assert.match(text, /Development server/);
    assert.match(text, /ready on http:\/\/127\.0\.0\.1:3000/);
    assert.ok(lines.every((line) => visibleWidth(line) <= 120));
    assert.match(text, /Old job/);
    assert.match(text, /c clear finished/);
    dashboard.handleInput("c");
    const cleared = dashboard.render(120).join("\n");
    assert.doesNotMatch(cleared, /Old job/);
    assert.match(cleared, /Development server/);
    assert.equal(view.list().length, 2);
  } finally {
    dashboard.dispose();
  }
});

test("terminal detail sends printable keys to the input and stops only on ctrl+x twice", () => {
  const writes: string[] = [];
  const kills: string[] = [];
  const view = {
    get: () => snapshot,
    subscribeTo() {
      return () => {};
    },
    requestKill(id: string) {
      kills.push(id);
    },
    requestWrite(_id: string, data: string) {
      writes.push(data);
    },
    requestResize() {},
  } as any;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  const detail = new TerminalDetail(
    { terminal: { rows: 28 }, requestRender() {} } as any,
    theme,
    { matches: () => false, getKeys: () => [] } as any,
    view,
    "term-1",
    () => {},
  );
  try {
    for (const key of "cxxjkgG") detail.handleInput(key);
    detail.handleInput("\r");
    assert.deepEqual(writes, ["cxxjkgG\r"]);
    assert.deepEqual(kills, []);
    detail.handleInput("\x18");
    detail.handleInput("\x18");
    assert.deepEqual(kills, ["term-1"]);
  } finally {
    detail.dispose();
  }
});

test("terminal detail resizes to wrap width, follows tail while live, and materializes full output on scroll", () => {
  const resizes: Array<{ cols: number; rows: number }> = [];
  let fullReads = 0;
  let tailCalls = 0;
  const fullText = `${Array.from({ length: 80 }, (_, i) => `history-${i}`).join("\n")}\nDownloading 10%\rDownloading 100%\r\n`;
  const lazySnapshot = {
    ...snapshot,
    output: {
      get text() {
        fullReads++;
        return fullText;
      },
      totalBytes: Buffer.byteLength(fullText),
      truncatedBytes: 0,
      cursor: Buffer.byteLength(fullText),
      version: 2,
      spillPath: "/tmp/private.log",
      spillTruncated: false,
    },
  } as any;
  const view = {
    get: () => lazySnapshot,
    tail: (_id: string, maxBytes: number) => {
      tailCalls++;
      assert.equal(maxBytes, 32_768);
      return "Downloading 10%\rDownloading 100%\r\n";
    },
    subscribeTo: () => () => {},
    requestKill() {},
    requestWrite() {},
    requestResize(_id: string, cols: number, rows: number) {
      resizes.push({ cols, rows });
    },
  } as any;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  const detail = new TerminalDetail(
    { terminal: { rows: 24 }, requestRender() {} } as any,
    theme,
    {
      matches: (data: string, action: string) => data === "PGUP" && action === "tui.editor.pageUp",
      getKeys: () => [],
    } as any,
    view,
    "term-1",
    () => {},
  );
  try {
    const live = detail.render(80).join("\n");
    assert.deepEqual(resizes[0], { cols: 76, rows: 14 });
    assert.equal(tailCalls, 1);
    assert.equal(fullReads, 0, "live follow must use tail without materializing full text");
    assert.match(live, /Downloading 100%/);
    assert.doesNotMatch(live, /Downloading 10%/);

    detail.handleInput("PGUP");
    const scrolled = detail.render(80).join("\n");
    assert.equal(fullReads, 1, "scrolling up must switch cache mode and materialize full output");
    assert.match(scrolled, /history-/);
  } finally {
    detail.dispose();
  }
});
