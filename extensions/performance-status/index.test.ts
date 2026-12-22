import assert from "node:assert/strict";
import { test } from "node:test";
import performanceStatus, { formatPerformanceStatus } from "./index.ts";

const theme = {
  fg(_color: string, text: string) {
    return text;
  },
};

test("formats finalized per-message throughput without an estimate marker", () => {
  const line = formatPerformanceStatus(
    {
      requestStartedAt: 1_000,
      firstTokenAt: 2_000,
      completedAt: 4_000,
      streamedChars: 400,
      exactOutputTokens: 200,
      runningTools: new Map(),
      phase: "done",
    },
    { ui: { theme } } as never,
    4_000,
  );
  assert.equal(line, "◆ last response · TPS 100 tok/s · TTFT 1.0s · 3.0s · 200 out");
});

function lifecycle() {
  const handlers = new Map<string, (event: any, ctx: any) => void>();
  const statuses: Array<string | undefined> = [];
  performanceStatus({
    on(name: string, handler: any) {
      handlers.set(name, handler);
    },
  } as never);
  const ctx = {
    hasUI: true,
    ui: {
      theme,
      setStatus(_id: string, value: string | undefined) {
        statuses.push(value);
      },
    },
  };
  const emit = (name: string, event: any = {}) => handlers.get(name)?.(event, ctx);
  const assistant = (output: number, stopReason?: string) => ({
    role: "assistant",
    stopReason,
    usage: { output },
  });
  const delta = (text: string) => ({
    message: { role: "assistant" },
    assistantMessageEvent: { type: "text_delta", delta: text },
  });
  return { handlers, statuses, emit, assistant, delta };
}

test("each response is measured from the provider call, and tool time is excluded", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const app = lifecycle();
  assert.ok(app.handlers.has("before_provider_headers"));

  app.emit("turn_start");
  t.mock.timers.tick(5_000); // local preparation before the HTTP call
  app.emit("before_provider_headers");
  t.mock.timers.tick(1_000);
  app.emit("message_update", app.delta("x".repeat(40)));
  t.mock.timers.tick(2_000);
  app.emit("message_end", { message: app.assistant(200) });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS 100 tok/s · TTFT 1.0s · 3.0s · 200 out");

  // Tool runtime after message_end must not change the frozen numbers.
  app.emit("tool_execution_start", { toolCallId: "a", toolName: "bash" });
  t.mock.timers.tick(30_000);
  app.emit("tool_execution_end", { toolCallId: "a", toolName: "bash" });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS 100 tok/s · TTFT 1.0s · 3.0s · 200 out");

  // The next response starts fresh.
  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_end", { message: app.assistant(50) });
  assert.equal(app.statuses.at(-1), "◆ last response · 0.5s · 50 out", "no delta means no TTFT or TPS");
});

test("parallel tools stay in the tool phase until the last one ends", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const app = lifecycle();
  app.emit("turn_start");
  app.emit("message_end", { message: app.assistant(10) });
  app.emit("tool_execution_start", { toolCallId: "a", toolName: "read" });
  app.emit("tool_execution_start", { toolCallId: "b", toolName: "bash" });
  assert.match(app.statuses.at(-1) ?? "", /^◆ tool read \+1/);
  app.emit("tool_execution_end", { toolCallId: "a", toolName: "read" });
  assert.match(app.statuses.at(-1) ?? "", /^◆ tool bash/);
  t.mock.timers.tick(10_000);
  assert.notEqual(app.statuses.at(-1), undefined, "a running tool keeps the row visible");
  app.emit("tool_execution_end", { toolCallId: "b", toolName: "bash" });
  assert.match(app.statuses.at(-1) ?? "", /^◆ last response/);
});

test("aborted streamed turns keep estimated throughput instead of TPS 0 tok/s, and zero-output turns suppress TPS", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const app = lifecycle();

  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_update", app.delta("x".repeat(40)));
  t.mock.timers.tick(1_000);
  app.emit("message_end", { message: app.assistant(0, "aborted") });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS ~10 tok/s · TTFT 0.5s · 1.5s · ~10 out");

  // If the provider reports positive output tokens on an aborted turn, use the exact figure.
  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_update", app.delta("x".repeat(40)));
  t.mock.timers.tick(1_000);
  app.emit("message_end", { message: app.assistant(42, "aborted") });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS 42 tok/s · TTFT 0.5s · 1.5s · 42 out");

  // A zero-output finalized message must never print TPS 0 tok/s.
  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_update", app.delta(""));
  t.mock.timers.tick(1_000);
  app.emit("message_end", { message: app.assistant(0, "stop") });
  assert.equal(app.statuses.at(-1), "◆ last response · TTFT 0.5s · 1.5s");
});

test("agent_end cleans up waiting turns immediately and finalizes interrupted generating turns", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const app = lifecycle();

  // Failure before message_end with no tokens clears immediately so ◆ waiting never sticks.
  app.emit("turn_start");
  app.emit("before_provider_headers");
  assert.match(app.statuses.at(-1) ?? "", /^◆ waiting/);
  t.mock.timers.tick(500);
  app.emit("agent_end", { messages: [] });
  assert.equal(app.statuses.at(-1), undefined);

  // Failure before message_end after tokens streamed finalizes and lingers briefly, then clears.
  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_update", app.delta("x".repeat(40)));
  t.mock.timers.tick(1_000);
  app.emit("agent_end", { messages: [] });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS ~10 tok/s · TTFT 0.5s · 1.5s · ~10 out");
  t.mock.timers.tick(8_000);
  assert.equal(app.statuses.at(-1), undefined);
});

test("mid-stream retry resets timing and streamed character count on before_provider_headers", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const app = lifecycle();

  app.emit("turn_start");
  app.emit("before_provider_headers");
  t.mock.timers.tick(500);
  app.emit("message_update", app.delta("x".repeat(40)));
  t.mock.timers.tick(2_000);

  // Provider retries the stream after partial output.
  app.emit("before_provider_headers");
  assert.equal(app.statuses.at(-1), "◆ waiting · 0.0s");
  t.mock.timers.tick(300);
  app.emit("message_update", app.delta("y".repeat(20)));
  t.mock.timers.tick(1_000);
  app.emit("message_end", { message: app.assistant(50, "stop") });
  assert.equal(app.statuses.at(-1), "◆ last response · TPS 50 tok/s · TTFT 0.3s · 1.3s · 50 out");
});
