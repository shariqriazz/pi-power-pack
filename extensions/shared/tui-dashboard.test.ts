import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  clearFinished,
  configuredKeys,
  dashboardRows,
  frameBottom,
  framedRow,
  frameTop,
  joinSides,
  meter,
  padLine,
  sanitizeTerminalText,
} from "./tui-dashboard.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
} as any;

test("dashboard primitives never exceed the requested width", () => {
  for (const width of [8, 20, 47, 100]) {
    const lines = [
      frameTop(theme, width, "a very long panel title that must fit"),
      framedRow(theme, "a long row that also needs to be safely truncated", width, true),
      joinSides("left side that can shrink", "right", width),
      frameBottom(theme, width),
      meter(theme, 73, 100, width),
    ];
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
  }
});

test("terminal sanitization removes OSC, DCS/APC/PM/SOS, CSI, controls, tabs, and collapses CR progress lines", () => {
  const dirty = "safe\u001b]0;owned\u0007\u001b[2J\u001b[H\ttext\u0000";
  assert.equal(sanitizeTerminalText(dirty), "safe  text");
  assert.equal(
    sanitizeTerminalText("Downloading 10%\rDownloading 50%\rDownloading 100%\r\nNext line\r\n"),
    "Downloading 100%\nNext line\n",
  );
  assert.equal(sanitizeTerminalText("ok\u001bP+q544e\u001b\\end"), "okend");
  assert.equal(sanitizeTerminalText("a\u0090dcs\u009cb\u009fapc\u009cc\u001b^pm\u001b\\d\u001bXsos\u001b\\e"), "abcde");
});

test("configuredKeys formats active keybindings or falls back to unbound", () => {
  const keybindings = {
    getKeys: (name: string) => (name === "tui.select.cancel" ? ["esc", "ctrl+c"] : []),
  } as any;
  assert.equal(configuredKeys(keybindings, "tui.select.cancel"), "esc/ctrl+c");
  assert.equal(configuredKeys(keybindings, "tui.select.up"), "unbound");
});

test("property (P-03): sanitization, width bounds, and dashboard dismissal invariants hold across adversarial inputs", () => {
  let seed = 0x7a11b00c;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const fragments = [
    "hello",
    "🚀",
    "漢字テスト",
    "\t",
    "\r",
    "\n",
    "\u0000",
    "\u0007",
    "\u001b[31;1m",
    "\u001b[2K",
    "\u001b]0;title\u0007",
    "\u001b]8;;https://example.com\u001b\\",
    "\u001bP+q544e\u001b\\",
    "\u001b_apc\u001b\\",
    "\u001b^pm\u001b\\",
    "\u001bXsos\u001b\\",
    "\u0090dcs8\u009c",
    "\u009fapc8\u009c",
    "\u007f",
    "\u0085",
    "progress 50%",
    "done 100%",
  ];

  for (let trial = 0; trial < 50; trial++) {
    const parts: string[] = [];
    const count = 4 + (next() % 18);
    for (let i = 0; i < count; i++) parts.push(fragments[next() % fragments.length]!);
    const raw = parts.join("");
    const clean = sanitizeTerminalText(raw);
    assert.equal(
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(clean),
      false,
      `controls leaked: ${JSON.stringify(clean)}`,
    );
    assert.equal(clean.includes("\r"), false);
    assert.equal(clean.includes("+q544e"), false);
    assert.equal(clean.includes("dcs8"), false);
    assert.equal(clean.includes("apc8"), false);

    const width = 6 + (next() % 155);
    const single = clean.replace(/\n/g, " ");
    for (const rendered of [
      padLine(single, width),
      framedRow(theme, single, width, (trial & 1) === 0),
      joinSides(single, "12s", width),
      frameTop(theme, width, single),
      frameBottom(theme, width),
    ]) {
      assert.ok(visibleWidth(rendered) <= width, `width ${width} exceeded (${visibleWidth(rendered)}): ${rendered}`);
    }
  }

  // clearFinished / dashboardRows invariant: running jobs always remain; resumed/re-settled jobs resurface.
  const jobs = [
    { id: "r1", status: "running" as string, settledAt: undefined as number | undefined },
    { id: "d1", status: "done" as string, settledAt: 100 as number | undefined },
    { id: "f1", status: "failed" as string, settledAt: 200 as number | undefined },
  ];
  assert.equal(clearFinished(jobs), 2);
  assert.deepEqual(
    dashboardRows(jobs).map((j) => j.id),
    ["r1"],
  );
  jobs[1]!.status = "running";
  assert.deepEqual(
    dashboardRows(jobs).map((j) => j.id),
    ["r1", "d1"],
  );
  jobs[1]!.status = "done";
  jobs[1]!.settledAt = 300;
  assert.deepEqual(
    dashboardRows(jobs).map((j) => j.id),
    ["r1", "d1"],
  );
});
