import assert from "node:assert/strict";
import test from "node:test";
import { formatCompletion, formatReadResult, MODEL_OUTPUT_MAX_BYTES } from "./src/presentation.ts";

function snapshot(text: string) {
  return {
    id: "term-1",
    title: "large output",
    command: "generate output",
    cwd: "/tmp",
    pid: 123,
    status: "running",
    createdAt: Date.now(),
    output: {
      text,
      totalBytes: Buffer.byteLength(text),
      truncatedBytes: 10,
      cursor: Buffer.byteLength(text),
      version: 1,
      spillPath: "/tmp/full.log",
      spillTruncated: false,
    },
    cols: 120,
    rows: 30,
  } as const;
}

test("model-facing terminal output is bounded and points to the private log", () => {
  const terminal = snapshot(Array.from({ length: 5_000 }, (_, index) => `line-${index} ${"x".repeat(40)}`).join("\n"));
  const read = formatReadResult({
    snapshot: terminal,
    text: terminal.output.text,
    cursor: terminal.output.cursor,
    omittedBytes: 10,
  });
  assert.ok(Buffer.byteLength(read, "utf8") < MODEL_OUTPUT_MAX_BYTES + 2_000);
  assert.match(read, /Private log: \/tmp\/full\.log/);
  assert.match(read, /omitted/);

  const completion = formatCompletion({ ...terminal, status: "failed", exitCode: 1, settledAt: Date.now() });
  assert.ok(Buffer.byteLength(completion, "utf8") < 16 * 1024);
  assert.match(completion, /failed with exit 1/);
});

test("formatCompletion uses tailText lazily and collapses carriage-return progress lines", () => {
  let fullReadCount = 0;
  const tail = "Downloading 10%\rDownloading 100%\r\nAll done\n";
  const terminal = {
    id: "term-2",
    title: "installer",
    command: "install",
    cwd: "/tmp",
    pid: 456,
    status: "done",
    createdAt: Date.now() - 1000,
    settledAt: Date.now(),
    exitCode: 0,
    output: {
      get text() {
        fullReadCount++;
        return "full-buffer";
      },
      tailText: () => tail,
      totalBytes: 2 * 1024 * 1024,
      truncatedBytes: 0,
      cursor: 2 * 1024 * 1024,
      version: 4,
      spillPath: "/tmp/install.log",
      spillTruncated: false,
    },
    cols: 120,
    rows: 30,
  } as const;

  const completion = formatCompletion(terminal);
  assert.equal(fullReadCount, 0, "formatCompletion must not join full output when tailText is available");
  assert.match(completion, /Downloading 100%/);
  assert.doesNotMatch(completion, /Downloading 10%/);
  assert.match(completion, /Final output tail-truncated\. Private log: \/tmp\/install\.log/);
});
