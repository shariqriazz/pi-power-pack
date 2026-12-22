import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { EventChannel } from "../backend.ts";
import childBridge, {
  BRIDGE_MARK,
  bridgeMarkFor,
  CHILD_BRIDGE_ENV,
  CHILD_BRIDGE_TOKEN_ENV,
  CHILD_CAPABILITY_ENV,
  CHILD_ENV,
} from "../child-bridge.ts";
import type { SpawnTask, SubagentEvent } from "../domain.ts";
import { childToolAllowed, piBackend, resolvePiModel, settledOutcome, usageSinceRun } from "./pi.ts";
import { childArgs, makeProcessSession } from "./pi-process.ts";

const customModel = {
  provider: "openrouter",
  id: "meta/muse-spark-1.2-contributor",
} as Model<any>;

const registryWithoutCustomModel = {
  find: () => undefined,
  getAll: () => [],
} as unknown as ModelRegistry;

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** In-memory fake ChildProcess speaking Pi's JSONL RPC protocol for offline tests. */
function createMockRpcChild(onCommand: (cmd: any, helpers: MockRpcHelpers) => void) {
  const proc = new EventEmitter() as any;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kills: string[] = [];
  let closed = false;

  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = (signal = "SIGTERM") => {
    kills.push(signal);
    if (signal === "SIGKILL") helpers.close(137);
    return true;
  };

  const helpers: MockRpcHelpers = {
    kills,
    send(record: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(record)}\n`);
    },
    sendChunked(record: Record<string, unknown>, chunkSize: number) {
      const buf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
      for (let i = 0; i < buf.length; i += chunkSize) stdout.write(buf.subarray(i, i + chunkSize));
    },
    close(code = 0) {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      queueMicrotask(() => proc.emit("close", code));
    },
  };

  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onCommand(JSON.parse(line), helpers);
      nl = buf.indexOf("\n");
    }
  });
  stdin.on("end", () => {
    helpers.onStdinEnd?.();
  });

  return { proc, helpers };
}

interface MockRpcHelpers {
  kills: string[];
  onStdinEnd?: () => void;
  send(record: Record<string, unknown>): void;
  sendChunked(record: Record<string, unknown>, chunkSize: number): void;
  close(code?: number): void;
}

function baseProcessTask(overrides: Partial<SpawnTask> = {}): SpawnTask {
  return {
    prompt: "inspect",
    title: "review",
    origin: "model",
    cwd: process.cwd(),
    capability: "read-only",
    agentType: "explore",
    isolation: "none",
    maxConcurrent: 4,
    childOptions: { runtime: "process", skills: false, contextFiles: false, extensions: false },
    parent: { parentCwd: process.cwd(), projectTrusted: false },
    ...overrides,
  };
}

test("inherited custom models do not need to exist in the parent registry", () => {
  assert.equal(resolvePiModel(registryWithoutCustomModel, undefined, customModel), customModel);
  assert.equal(resolvePiModel(registryWithoutCustomModel, customModel.id, customModel), customModel);
  assert.equal(
    resolvePiModel(registryWithoutCustomModel, `${customModel.provider}/${customModel.id}`, customModel),
    customModel,
  );
});

test("unknown non-inherited models still fail closed", () => {
  assert.throws(
    () => resolvePiModel(registryWithoutCustomModel, "openrouter/not-configured", customModel),
    /Unknown model/,
  );
});

test("settledOutcome sums assistant + toolResult usage per model and preserves runError over stopReason aborted (DA-12, DA-27)", () => {
  const assistant = (provider: string, model: string, input: number, output: number, stopReason = "stop") => ({
    role: "assistant",
    provider,
    model,
    content: [{ type: "text", text: "answer" }],
    stopReason,
    usage: {
      input,
      output,
      cacheRead: 1,
      cacheWrite: 2,
      totalTokens: input + output + 3,
      cost: { input: input / 1000, output: output / 1000, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1000 },
    },
  });
  const toolWithUsage = {
    role: "toolResult",
    toolName: "ask_image",
    content: [{ type: "text", text: "ok" }],
    isError: false,
    usage: {
      input: 40,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 50,
      cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
    },
  };
  const messages = [
    assistant("older", "run", 999, 999),
    { role: "user", content: "go" },
    assistant("p1", "m1", 100, 10),
    toolWithUsage,
    assistant("p1", "m1", 200, 20),
    assistant("p2", "m2", 50, 5),
  ];
  const outcome = settledOutcome(messages, 1, undefined);
  const records = (outcome as { usageRecords?: Array<{ provider: string; model: string; usage: any }> }).usageRecords;
  assert.equal(records?.length, 3);
  const first = records!.find((r) => r.model === "m1")!;
  assert.equal(first.provider, "p1");
  assert.equal(first.usage.input, 300);
  assert.equal(first.usage.output, 30);
  assert.equal(first.usage.cacheRead, 2);
  assert.equal(first.usage.cacheWrite, 4);
  assert.equal(first.usage.totalTokens, 336);
  assert.equal(first.usage.cost.total, 0.33);
  const second = records!.find((r) => r.model === "m2")!;
  assert.equal(second.usage.totalTokens, 58);
  const toolRec = records!.find((r) => r.provider === "tool" && r.model === "ask_image")!;
  assert.equal(toolRec.usage.totalTokens, 50);
  assert.ok(!records!.some((r) => r.model === "run"));

  const empty = settledOutcome([{ role: "user", content: "x" }], 0, undefined);
  assert.equal((empty as { usageRecords?: unknown }).usageRecords, undefined);

  // DA-12: explicit runError (e.g. ToolCallTimeoutError) wins over stopReason === "aborted".
  const timedOut = settledOutcome(
    [assistant("p1", "m1", 10, 5, "aborted")],
    0,
    'Tool call "bash" timed out after 3 minutes.',
  );
  assert.equal(timedOut._tag, "Failed");
  assert.match(timedOut.errorText, /timed out/);
});

test("EventChannel replays buffered startup events and notifies onEnd once", () => {
  const channel = new EventChannel<string>();
  channel.push("first");
  channel.push("second");
  const seen: string[] = [];
  let ended = 0;
  channel.subscribe(
    (event) => seen.push(event),
    () => ended++,
  );
  channel.push("third");
  channel.end();
  channel.push("ignored");
  channel.end();
  assert.deepEqual(seen, ["first", "second", "third"]);
  assert.equal(ended, 1);
});

test("process-runtime bridge uses per-spawn nonce, preserves 'error:' answers, and excludes codemode in read-only (DA-13, DA-27)", async () => {
  const saved = {
    child: process.env[CHILD_ENV],
    cap: process.env[CHILD_CAPABILITY_ENV],
    bridge: process.env[CHILD_BRIDGE_ENV],
    token: process.env[CHILD_BRIDGE_TOKEN_ENV],
  };
  process.env[CHILD_ENV] = "1";
  process.env[CHILD_CAPABILITY_ENV] = "read-only";
  process.env[CHILD_BRIDGE_ENV] = "1";
  process.env[CHILD_BRIDGE_TOKEN_ENV] = "nonce-abc";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, (...args: any[]) => any>();
    childBridge({
      on: (name: string, handler: any) => hooks.set(name, handler),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      getActiveTools: () => ["read", "bash", "write", "codemode", "ask_parent"],
      setActiveTools: () => {},
    } as never);

    assert.equal(childToolAllowed("read", "read-only"), true);
    assert.equal(childToolAllowed("bash", "read-only"), false);
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }), undefined);
    assert.equal(hooks.get("tool_call")!({ toolName: "bash" })?.block, true);
    assert.equal(hooks.get("tool_call")!({ toolName: "codemode" })?.block, true);

    const expectedPrefix = bridgeMarkFor("nonce-abc");
    const askTool = tools.get("ask_parent");
    const reply = await askTool.execute("t1", { question: "What failed?" }, undefined, undefined, {
      ui: {
        input: async (prompt: string) => {
          assert.ok(prompt.startsWith(expectedPrefix));
          return JSON.stringify({ ok: true, value: "error: ECONNREFUSED on port 5432" });
        },
      },
    });
    assert.match(reply.content[0].text, /error: ECONNREFUSED on port 5432/);

    await assert.rejects(
      askTool.execute("t2", { question: "Blocked?" }, undefined, undefined, {
        ui: {
          input: async () => JSON.stringify({ ok: false, error: "parent cancelled" }),
        },
      }),
      /parent cancelled/,
    );
  } finally {
    for (const [k, v] of [
      [CHILD_ENV, saved.child],
      [CHILD_CAPABILITY_ENV, saved.cap],
      [CHILD_BRIDGE_ENV, saved.bridge],
      [CHILD_BRIDGE_TOKEN_ENV, saved.token],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const args = childArgs(baseProcessTask(), customModel, undefined);
  assert.ok(args.includes("--no-approve"));
  assert.ok(args.includes("--exclude-tools"));
  assert.ok(args.includes("--no-skills"));
  assert.ok(args.includes("--no-context-files"));
  assert.ok(args.includes("--no-extensions"));
});

test("makeProcessSession offline mock-RPC: preflight steer (DA-11), bridge nonce/allowlist/JSON safety (DA-13), per-run ask abort (DA-10), tool timeout (DA-12), and dispose escalation (DA-14)", async () => {
  let spawnedEnv: Record<string, string | undefined> = {};
  const commands: any[] = [];
  const uiResponses: any[] = [];
  let askAborted = false;
  let notified: string[] = [];

  // Scenario 1: preflight steer, malformed bridge JSON, wrong nonce, disallowed bridge tool, per-run ask abort, chunked JSONL, UsageChanged guard.
  const { proc, helpers } = createMockRpcChild((cmd, h) => {
    commands.push(cmd);
    if (cmd.type === "get_state") {
      h.send({ type: "response", id: cmd.id, success: true, data: { sessionFile: "/tmp/rpc.jsonl", sessionId: "s1" } });
    } else if (cmd.type === "set_session_name") {
      h.send({ type: "response", id: cmd.id, success: true, data: {} });
    } else if (cmd.type === "steer") {
      h.send({ type: "response", id: cmd.id, success: true, data: { disposition: "queued" } });
    } else if (cmd.type === "extension_ui_response") {
      uiResponses.push(cmd);
    } else if (cmd.type === "clear_queue") {
      h.send({ type: "response", id: cmd.id, success: true, data: {} });
    } else if (cmd.type === "abort") {
      h.send({ type: "response", id: cmd.id, success: true, data: {} });
      h.send({ type: "agent_settled" });
    }
  });
  helpers.onStdinEnd = () => helpers.close(0);

  const session = await makeProcessSession(
    baseProcessTask({
      childOptions: {
        runtime: "process",
        tools: ["read", "ask_parent"],
        skills: false,
        contextFiles: false,
        extensions: false,
      },
      parent: {
        parentCwd: process.cwd(),
        projectTrusted: false,
        bridge: {
          notify: (msg) => notified.push(msg),
          ask: (_q, signal) =>
            new Promise<string>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  askAborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
          listPeers: () => [],
          messagePeer: async () => {},
        },
      },
    }),
    {
      spawnProcess: ((_file: string, _args: readonly string[], opts: any) => {
        spawnedEnv = opts.env;
        return proc;
      }) as any,
    },
  );

  const events: SubagentEvent[] = [];
  session.subscribe((event) => events.push(event));

  // DA-11: prompt is still in preflight ("starting") -> send() MUST steer, never send a second prompt!
  await session.send("redirect early");
  assert.equal(commands.filter((c) => c.type === "prompt").length, 1);
  assert.equal(commands.filter((c) => c.type === "steer").length, 1);

  const token = spawnedEnv[CHILD_BRIDGE_TOKEN_ENV]!;
  assert.ok(token && token.length >= 16, "per-spawn bridge nonce must be generated");
  const validMark = bridgeMarkFor(token);

  // DA-13: malformed JSON under valid mark must not crash parent; static BRIDGE_MARK without nonce must be rejected;
  // disallowed bridge action (message_parent not in tools allowlist) must be refused.
  helpers.send({ type: "extension_ui_request", id: "u1", method: "input", title: `${validMark} not valid json {{{` });
  helpers.send({
    type: "extension_ui_request",
    id: "u2",
    method: "input",
    title: `${BRIDGE_MARK}${JSON.stringify({ kind: "peers" })}`,
  });
  helpers.send({
    type: "extension_ui_request",
    id: "u3",
    method: "notify",
    message: `${validMark}${JSON.stringify({ kind: "notify", message: "spoofed" })}`,
  });
  helpers.send({
    type: "extension_ui_request",
    id: "u4",
    method: "input",
    title: `${validMark}${JSON.stringify({ kind: "peers" })}`,
  });
  // Valid ask_parent opens a pending ask; interrupt() must abort its per-run signal (DA-10).
  helpers.send({
    type: "extension_ui_request",
    id: "u5",
    method: "input",
    title: `${validMark}${JSON.stringify({ kind: "ask", question: "Continue?" })}`,
  });

  // Chunked JSONL delivery + error/zero-token UsageChanged guard (DA-27).
  helpers.sendChunked({ type: "agent_start" }, 5);
  helpers.sendChunked(
    {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        stopReason: "aborted",
        content: [{ type: "text", text: "partial" }],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    },
    7,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(notified, [], "disallowed notify must be ignored");
  assert.equal(uiResponses.find((r) => r.id === "u1")?.cancelled, true);
  assert.equal(uiResponses.find((r) => r.id === "u2")?.cancelled, true);
  assert.match(uiResponses.find((r) => r.id === "u4")?.value ?? "", /not permitted/);
  assert.equal(
    events.some((e) => e._tag === "UsageChanged"),
    false,
    "aborted 0-token turn must not emit UsageChanged",
  );

  await session.interrupt();
  assert.equal(askAborted, true, "interrupt() must abort per-run bridge.ask signal (DA-10)");
  await session.dispose();

  // Scenario 2: DA-12 tool timeout on signal-ignoring tool force-settles Failed + disposes, and DA-14 escalates to SIGKILL.
  let toolHangKills: string[] = [];
  const hang = createMockRpcChild((cmd, h) => {
    if (cmd.type === "get_state") {
      h.send({
        type: "response",
        id: cmd.id,
        success: true,
        data: { sessionFile: "/tmp/hang.jsonl", sessionId: "s2" },
      });
    } else if (cmd.type === "set_session_name") {
      h.send({ type: "response", id: cmd.id, success: true, data: {} });
    }
    // Deliberately ignore "abort" and stdin EOF to simulate a wedged tool/process!
  });
  toolHangKills = hang.helpers.kills;

  const hangSession = await makeProcessSession(baseProcessTask(), {
    spawnProcess: (() => hang.proc) as any,
    toolTimeoutMs: 25,
    toolAbortGraceMs: 30,
    shutdownTimeoutMs: 25,
    sigtermGraceMs: 25,
  });
  const hangEvents: SubagentEvent[] = [];
  let hangEnded = false;
  hangSession.subscribe(
    (e) => hangEvents.push(e),
    () => {
      hangEnded = true;
    },
  );
  hang.helpers.send({ type: "agent_start" });
  hang.helpers.send({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "wedged_tool", args: {} });

  await new Promise((resolve) => setTimeout(resolve, 160));
  const settled = hangEvents.find((e) => e._tag === "RunSettled");
  assert.ok(settled && settled._tag === "RunSettled");
  assert.equal(settled.outcome._tag, "Failed");
  assert.match(settled.outcome.errorText, /wedged_tool.*timed out/);
  assert.deepEqual(toolHangKills, ["SIGTERM", "SIGKILL"]);
  assert.equal(hangEnded, true);
});

test("in-process makePiSession settles handled extension commands cleanly (DA-11) and wires built-ins (Fresh Eyes #2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-inproc-subagent-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-inproc-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  // Register a tiny extension command /ping in the global agentDir.
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(
    join(agentDir, "extensions", "ping.ts"),
    `export default function (pi) {
      pi.registerCommand("ping", {
        description: "ping command",
        handler: async () => {},
      });
    }`,
  );

  const faux = registerFauxProvider({ models: [{ id: "faux-subagent" }] });
  try {
    const model = faux.getModel("faux-subagent")!;
    const registry = {
      find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
      getAll: () => [model],
    } as unknown as ModelRegistry;
    const session = await piBackend.spawn({
      prompt: "/ping",
      title: "handled-cmd",
      origin: "model",
      cwd: dir,
      capability: "read-only",
      agentType: "explore",
      isolation: "none",
      maxConcurrent: 4,
      childOptions: { runtime: "in-process", skills: false, contextFiles: false, extensions: true },
      parent: {
        parentCwd: dir,
        projectTrusted: false,
        inheritedModel: model,
        modelRegistry: registry,
      },
    });
    try {
      const settled = await new Promise<Extract<SubagentEvent, { _tag: "RunSettled" }>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("handled command hung without settling")), 3_000);
        session.subscribe((event) => {
          if (event._tag === "RunSettled") {
            clearTimeout(timer);
            resolve(event);
          }
        });
      });
      assert.equal(settled.outcome._tag, "Completed");
    } finally {
      await session.dispose();
    }
  } finally {
    faux.unregister();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("backend property (P-06): EventChannel FIFO/once-onEnd, capability monotonicity, and usageSinceRun bounds", () => {
  const rand = makeRng(0xbeeff06);

  // 1. EventChannel FIFO + once-only onEnd across random pre/post-subscribe bursts.
  for (let trial = 0; trial < 30; trial++) {
    const ch = new EventChannel<number>();
    const pre = Math.floor(rand() * 8);
    const post = Math.floor(rand() * 8);
    const expected: number[] = [];
    for (let i = 0; i < pre; i++) {
      ch.push(i);
      expected.push(i);
    }
    const endBeforeSub = rand() < 0.2;
    if (endBeforeSub) ch.end();
    const seen: number[] = [];
    let ended = 0;
    ch.subscribe(
      (n) => seen.push(n),
      () => ended++,
    );
    for (let i = 0; i < post; i++) {
      ch.push(100 + i);
      if (!endBeforeSub) expected.push(100 + i);
    }
    ch.end();
    ch.end();
    ch.push(999);
    assert.deepEqual(seen, expected);
    assert.equal(ended, 1);
  }

  // 2. childToolAllowed fail-closed monotonicity: read-only <= read-write/execute <= all, and allowlist narrows.
  const tools = [
    "read",
    "write",
    "edit",
    "bash",
    "bg_read_terminal",
    "bg_list_terminals",
    "bg_start_terminal",
    "bg_write_terminal",
    "bg_stop_terminal",
    "task_list",
    "unknown_tool",
    "mcp__x__y",
  ];
  for (const name of tools) {
    const ro = childToolAllowed(name, "read-only");
    const rw = childToolAllowed(name, "read-write");
    const ex = childToolAllowed(name, "execute");
    const all = childToolAllowed(name, "all");
    if (ro) assert.equal(rw && ex && all, true, `read-only tool ${name} must remain allowed in wider modes`);
    if (rw || ex) assert.equal(all, true);
    assert.equal(childToolAllowed(name, "all", ["read"]), name === "read");
  }
  assert.equal(childToolAllowed("unknown_tool", "read-only"), false);
  assert.equal(childToolAllowed("unknown_tool", "read-write"), false);
  assert.equal(childToolAllowed("unknown_tool", "execute"), false);

  // 3. usageSinceRun ignores messages < fromIndex and sums exactly across models.
  for (let trial = 0; trial < 25; trial++) {
    const msgs: any[] = [];
    const total = 3 + Math.floor(rand() * 10);
    const fromIndex = Math.floor(rand() * total);
    let expectedTotal = 0;
    for (let i = 0; i < total; i++) {
      const tokens = 1 + Math.floor(rand() * 100);
      const isTool = rand() < 0.3;
      const usage = {
        input: tokens,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: tokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      if (isTool) msgs.push({ role: "toolResult", toolName: `t${i % 2}`, content: [], isError: false, usage });
      else msgs.push({ role: "assistant", provider: "p", model: `m${i % 2}`, content: [], stopReason: "stop", usage });
      if (i >= fromIndex) expectedTotal += tokens;
    }
    const records = usageSinceRun(msgs, fromIndex);
    const sum = records.reduce((acc, r) => acc + r.usage.totalTokens, 0);
    assert.equal(sum, expectedTotal);
  }
});
