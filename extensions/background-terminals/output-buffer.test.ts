import assert from "node:assert/strict";
import test from "node:test";
import { OutputBuffer } from "./src/output-buffer.ts";

test("retains a bounded UTF-8 tail and reports omitted cursor bytes", () => {
  const buffer = new OutputBuffer(12);
  buffer.push("first-");
  const cursor = buffer.totalBytes;
  buffer.push("ééé-tail");

  const incremental = buffer.readSince(cursor);
  assert.equal(incremental.text, "ééé-tail");
  assert.equal(incremental.omittedBytes, 0);
  assert.equal(incremental.cursor, buffer.totalBytes);

  const whole = buffer.readSince(0);
  assert.ok(Buffer.byteLength(whole.text, "utf8") <= 12);
  assert.ok(whole.omittedBytes > 0);
  assert.equal(whole.text.includes("�"), false);
  assert.equal(buffer.view().truncatedBytes, whole.omittedBytes);
});

test("spills every chunk before in-memory eviction", () => {
  let spilled = "";
  const buffer = new OutputBuffer(5, (chunk) => {
    spilled += chunk;
  });
  buffer.push("abc");
  buffer.push("def");
  assert.equal(spilled, "abcdef");
  assert.equal(buffer.view().text, "def");
});

test("tailText returns a bounded UTF-8-safe tail without needing full output", () => {
  const buffer = new OutputBuffer(1024);
  buffer.push("line-1\n");
  buffer.push("line-2-ééé\n");
  buffer.push("final-line\n");
  const tail = buffer.tailText(14);
  assert.ok(Buffer.byteLength(tail, "utf8") <= 14);
  assert.equal(tail.includes("\uFFFD"), false);
  assert.match(tail, /final-line\n$/);
});

test("view() computes text lazily without materializing on metadata reads and clears evicted slots", () => {
  const buffer = new OutputBuffer(64);
  for (let i = 0; i < 200; i++) {
    buffer.push(`chunk-${i.toString().padStart(3, "0")}-xxxx\n`);
  }
  const internal = buffer as unknown as { chunks: Array<unknown>; head: number; cacheValid: boolean };
  assert.ok(internal.head > 0, "expected head index to advance before compaction");
  for (let i = 0; i < internal.head; i++) {
    assert.equal(internal.chunks[i], undefined, `evicted slot ${i} must be cleared`);
  }

  const view = buffer.view();
  assert.ok(Object.keys(view).includes("text"), "text getter must remain enumerable");
  void view.totalBytes;
  void view.version;
  void view.cursor;
  void view.truncatedBytes;
  void view.spillPath;
  void view.spillTruncated;
  assert.equal(internal.cacheValid, false, "metadata reads must not materialize cachedText");
  assert.equal(view.tailText?.(24).includes("\uFFFD"), false);
  assert.equal(internal.cacheValid, false, "tailText must not materialize cachedText");
  assert.ok(view.text.length > 0);
  assert.equal(internal.cacheValid, true);
});

test("property (P-02): OutputBuffer preserves UTF-8 boundaries, spill completeness, lazy view, and slot clearing", () => {
  let seed = 0x2f6e2b1;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = ["a", "b", "\n", "é", "€", "🚀", "🧪", "0123456789"];
  for (const maxBytes of [8, 31, 128, 1024]) {
    let spilled = "";
    const buffer = new OutputBuffer(maxBytes, (chunk) => {
      spilled += chunk;
    });
    const internal = buffer as unknown as { chunks: Array<unknown>; head: number; cacheValid: boolean };
    let expectedAll = "";
    let cursor = 0;
    for (let step = 0; step < 600; step++) {
      const pieces = 1 + (next() % 5);
      let chunk = "";
      for (let p = 0; p < pieces; p++) chunk += alphabet[next() % alphabet.length]!;
      buffer.push(chunk);
      expectedAll += chunk;

      if (step % 17 === 0) {
        for (let i = 0; i < internal.head; i++) {
          assert.equal(internal.chunks[i], undefined);
        }

        const view = buffer.view();
        // Reading metadata must never materialize cachedText.
        assert.equal(view.cursor, buffer.totalBytes);
        assert.equal(view.totalBytes, buffer.totalBytes);
        assert.ok(view.version > 0);
        assert.equal(internal.cacheValid, false);

        const randomOffset = next() % (buffer.totalBytes + 1);
        const midRead = buffer.readSince(randomOffset);
        assert.equal(midRead.text.includes("\uFFFD"), false);
        assert.equal(midRead.cursor, buffer.totalBytes);

        const whole = buffer.readSince(0);
        assert.equal(whole.text, view.text);
        assert.equal(whole.omittedBytes, view.truncatedBytes);
        assert.equal(whole.cursor, buffer.totalBytes);
        assert.ok(Buffer.byteLength(view.text, "utf8") <= maxBytes);
        assert.equal(view.text.includes("\uFFFD"), false);
        assert.equal(expectedAll.endsWith(view.text), true);

        const inc = buffer.readSince(cursor);
        assert.equal(inc.text.includes("\uFFFD"), false);
        assert.equal(inc.cursor, buffer.totalBytes);
        cursor = inc.cursor;

        const probe = next() % (maxBytes + 16);
        const tail = buffer.tailText(probe);
        assert.ok(Buffer.byteLength(tail, "utf8") <= probe);
        assert.equal(tail.includes("\uFFFD"), false);
        assert.equal(view.text.endsWith(tail), true);
      }
    }
    assert.equal(spilled, expectedAll);
    assert.equal(buffer.totalBytes, Buffer.byteLength(expectedAll, "utf8"));
  }
});
