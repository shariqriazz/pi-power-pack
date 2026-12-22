/**
 * Process runtime for Pi subagents: each child is a separate `pi --mode rpc`
 * process driven over Pi's documented JSONL RPC protocol. Children get the
 * full CLI setup, including Pi's built-in extensions (codemode, MCP, tool
 * search), and a crash stays in the child. The child-bridge extension enforces
 * capability inside the child and carries parent questions over RPC dialogs.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { EventChannel, type SubagentSession } from "../backend.ts";
import { CHILD_EXCLUDED_TOOL_NAMES } from "../child-session.ts";
import type { SpawnTask, SubagentEvent, SubagentMeta } from "../domain.ts";
import { SendError, SpawnError } from "../domain.ts";
import { CHILD_TOOL_CALL_TIMEOUT_MS, ToolCallTimeoutError } from "../tool-call-timeout.ts";
import {
  bridgeMarkFor,
  CHILD_BRIDGE_ENV,
  CHILD_BRIDGE_TOKEN_ENV,
  CHILD_CAPABILITY_ENV,
  CHILD_ENV,
  CHILD_TOOLS_ENV,
  CHILD_REVIEW_ENV,
  type BridgeRequest,
} from "../child-bridge.ts";
import {
  boundedError,
  capabilityExclusions,
  childToolAllowed,
  resolvePiModel,
  settledOutcome,
  translateSessionEvent,
} from "./pi.ts";

const STARTUP_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const SIGTERM_GRACE_MS = 1_500;
const TOOL_ABORT_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 4_000;
const CHILD_BRIDGE_PATH = fileURLToPath(new URL("../child-bridge.ts", import.meta.url));

export interface ProcessSessionOptions {
  readonly spawnProcess?: typeof spawn;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly sigtermGraceMs?: number;
  readonly toolTimeoutMs?: number;
  readonly toolAbortGraceMs?: number;
}

/**
 * The command that starts this same Pi build. Under Node or Bun the entry
 * script (often a `pi` symlink to cli.js) follows the runtime; a compiled
 * binary is its own executable.
 */
export function piCommand(argv = process.argv, execPath = process.execPath): { file: string; args: string[] } {
  const script = argv[1];
  try {
    if (script) {
      const resolved = fs.realpathSync(script);
      if (resolved !== fs.realpathSync(execPath) && fs.statSync(resolved).isFile()) {
        return { file: execPath, args: [resolved] };
      }
    }
  } catch {
    // Fall through to the executable itself.
  }
  return { file: execPath, args: [] };
}

/** CLI arguments for one child; exported for tests. */
export function childArgs(task: SpawnTask, model: Model<any> | undefined, sessionFile: string | undefined): string[] {
  const args = ["--mode", "rpc"];
  if (sessionFile) args.push("--session", sessionFile);
  if (model) args.push("--provider", model.provider, "--model", model.id);
  const thinking = task.reasoningEffort ?? task.parent.inheritedThinkingLevel;
  if (thinking) args.push("--thinking", thinking);
  args.push(task.parent.projectTrusted ? "--approve" : "--no-approve");
  const excludedTools = [
    ...CHILD_EXCLUDED_TOOL_NAMES,
    ...capabilityExclusions(task.capability),
    ...(task.capability === "read-only" ? ["codemode"] : []),
  ];
  args.push("--exclude-tools", excludedTools.join(","));
  if (task.childOptions?.skills === false) args.push("--no-skills");
  if (task.childOptions?.contextFiles === false) args.push("--no-context-files");
  if (task.childOptions?.extensions === false) args.push("--no-extensions");
  args.push("-e", CHILD_BRIDGE_PATH);
  return args;
}

/** Seed a new child session with the forked parent context, as the in-process runtime does. */
function prepareSessionFile(task: SpawnTask): string | undefined {
  if (task.resumeSession) return task.resumeSession.getSessionFile();
  const inherited = task.parent.inheritedMessages ?? [];
  if (inherited.length === 0) return undefined;
  const manager = SessionManager.create(task.cwd, undefined, { parentSession: task.parent.parentSessionFile });
  for (const message of inherited) manager.appendMessage(message);
  const file = manager.getSessionFile();
  return file && fs.existsSync(file) ? file : undefined;
}

type RpcRecord = { type?: string; id?: string; [key: string]: any };
type RunState = "idle" | "starting" | "streaming" | "closed";

function summarizeMessage(message: unknown): unknown | undefined {
  if (!message || typeof message !== "object") return undefined;
  const role = (message as { role?: unknown }).role;
  if (role === "assistant") {
    const assistant = message as AssistantMessage;
    return {
      role: "assistant",
      provider: assistant.provider,
      model: assistant.model,
      responseModel: assistant.responseModel,
      stopReason: assistant.stopReason,
      errorMessage: assistant.errorMessage,
      usage: assistant.usage,
      content: Array.isArray(assistant.content) ? assistant.content.filter((part) => part?.type === "text") : [],
    };
  }
  if (role === "toolResult") {
    const toolResult = message as ToolResultMessage;
    if (toolResult.usage && toolResult.usage.totalTokens > 0) {
      return {
        role: "toolResult",
        toolName: toolResult.toolName,
        usage: toolResult.usage,
      };
    }
  }
  return undefined;
}

export async function makeProcessSession(
  task: SpawnTask,
  options: ProcessSessionOptions = {},
): Promise<SubagentSession> {
  const registry = task.parent.modelRegistry;
  let model: Model<any> | undefined;
  let sessionFile: string | undefined;
  try {
    model = registry ? resolvePiModel(registry, task.model, task.parent.inheritedModel) : task.parent.inheritedModel;
    sessionFile = prepareSessionFile(task);
  } catch (error) {
    throw new SpawnError({ message: boundedError(error) });
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const sigtermGraceMs = options.sigtermGraceMs ?? SIGTERM_GRACE_MS;
  const toolTimeoutMs = options.toolTimeoutMs ?? CHILD_TOOL_CALL_TIMEOUT_MS;
  const toolAbortGraceMs = options.toolAbortGraceMs ?? TOOL_ABORT_GRACE_MS;
  const spawnProcess = options.spawnProcess ?? spawn;

  const events = new EventChannel<SubagentEvent>();
  const emit = (event: SubagentEvent) => {
    events.push(event);
  };

  // Aborted when the child exits or closes, so a question it asked does not stay pending forever.
  const lifetime = new AbortController();
  const bridgeToken = randomBytes(16).toString("hex");
  const expectedMark = bridgeMarkFor(bridgeToken);

  const state = {
    runState: "idle" as RunState,
    exited: false,
    settled: false,
    runError: undefined as string | undefined,
    runStartIndex: 0,
    runController: new AbortController(),
    messages: [] as unknown[],
    lastAssistant: undefined as AssistantMessage | undefined,
    sessionFile,
    sessionId: undefined as string | undefined,
    stderr: "",
    nextId: 0,
  };
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();

  const command = piCommand();
  const child: ChildProcess = spawnProcess(command.file, [...command.args, ...childArgs(task, model, sessionFile)], {
    cwd: task.cwd,
    env: {
      ...process.env,
      // Propagate --agent-dir when Pi was started without PI_CODING_AGENT_DIR in the environment.
      PI_CODING_AGENT_DIR: getAgentDir(),
      [CHILD_ENV]: "1",
      [CHILD_CAPABILITY_ENV]: task.capability,
      [CHILD_REVIEW_ENV]: String(task.fusionReviewTurns ?? 0),
      ...(task.childOptions?.tools ? { [CHILD_TOOLS_ENV]: JSON.stringify(task.childOptions.tools) } : {}),
      ...(task.parent.bridge ? { [CHILD_BRIDGE_ENV]: "1", [CHILD_BRIDGE_TOKEN_ENV]: bridgeToken } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Prevent an async EPIPE on child.stdin from crashing the parent Pi process when the child exits mid-write.
  child.stdin?.on("error", () => {});

  const failAll = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const exitError = () =>
    new Error(
      `The subagent process exited.${state.stderr.trim() ? ` ${state.stderr.trim().slice(-STDERR_TAIL_CHARS)}` : ""}`,
    );

  const write = (record: RpcRecord) => {
    if (state.exited || !child.stdin?.writable) throw exitError();
    child.stdin.write(`${JSON.stringify(record)}\n`);
  };
  const request = (record: RpcRecord) =>
    new Promise<unknown>((resolve, reject) => {
      const id = `req-${++state.nextId}`;
      pending.set(id, { resolve, reject });
      try {
        write({ ...record, id });
      } catch (error) {
        pending.delete(id);
        reject(error as Error);
      }
    });

  const settle = () => {
    if (state.settled) return;
    state.settled = true;
    if (state.runState !== "closed") state.runState = "idle";
    state.runController.abort();
    emit({ _tag: "RunSettled", outcome: settledOutcome(state.messages, state.runStartIndex, state.runError) });
  };

  const resolvedActiveModel = (): Model<any> | undefined => {
    const last = state.lastAssistant;
    if (!last) return model;
    return registry?.find(last.provider, last.responseModel ?? last.model) ?? model;
  };

  const currentMeta = (): SubagentMeta => {
    const last = state.lastAssistant;
    const active = resolvedActiveModel();
    const label = active
      ? `${active.provider}/${active.id}`
      : last
        ? `${last.provider}/${last.responseModel ?? last.model}`
        : undefined;
    return {
      origin: task.origin,
      modelLabel: label,
      contextWindow: active?.contextWindow,
      sessionFilePath: state.sessionFile,
      nativeSessionId: state.sessionId,
      agentType: task.agentType,
      persona: task.persona,
      capability: task.capability,
      isolation: task.isolation,
      worktree: task.worktree,
      resumedFrom: task.resumeSession?.getSessionFile(),
    };
  };

  const bridgeActionAllowed = (kind: BridgeRequest["kind"]): boolean => {
    const allowlist = task.childOptions?.tools;
    switch (kind) {
      case "notify":
        return childToolAllowed("message_parent", task.capability, allowlist);
      case "ask":
        return childToolAllowed("ask_parent", task.capability, allowlist) || Boolean(task.fusionReviewTurns);
      case "peers":
        return childToolAllowed("list_peers", task.capability, allowlist);
      case "peer":
        return childToolAllowed("message_peer", task.capability, allowlist);
    }
  };

  // Answer bridge dialogs; dismiss every other dialog, since no person is watching the child.
  const answerUi = async (record: RpcRecord) => {
    const reply = (body: Record<string, unknown>) => {
      try {
        write({ type: "extension_ui_response", id: record.id, ...body });
      } catch {
        // The child exited; nothing is waiting for the answer.
      }
    };
    const marked = (text: unknown): BridgeRequest | undefined => {
      if (typeof text !== "string" || !text.startsWith(expectedMark)) return undefined;
      try {
        const parsed = JSON.parse(text.slice(expectedMark.length));
        return parsed && typeof parsed === "object" ? (parsed as BridgeRequest) : undefined;
      } catch {
        return undefined;
      }
    };
    if (record.method === "notify") {
      const body = marked(record.message);
      if (body?.kind === "notify" && bridgeActionAllowed("notify")) task.parent.bridge?.notify(body.message);
      return;
    }
    if (!["select", "confirm", "input", "editor"].includes(record.method)) return;
    const body = record.method === "input" ? marked(record.title) : undefined;
    const bridge = task.parent.bridge;
    if (!body || !bridge) return reply({ cancelled: true });
    const respond = (payload: { ok: true; value: string } | { ok: false; error: string }) =>
      reply({ value: JSON.stringify(payload) });
    if (!bridgeActionAllowed(body.kind)) {
      return respond({ ok: false, error: `Bridge action "${body.kind}" is not permitted for this subagent.` });
    }
    try {
      if (body.kind === "ask") {
        const askSignal = AbortSignal.any([lifetime.signal, state.runController.signal]);
        respond({ ok: true, value: await bridge.ask(body.question, askSignal) });
      } else if (body.kind === "peers") {
        respond({ ok: true, value: JSON.stringify(bridge.listPeers()) });
      } else if (body.kind === "peer") {
        await bridge.messagePeer(body.id, body.message);
        respond({ ok: true, value: "ok" });
      } else {
        reply({ cancelled: true });
      }
    } catch (error) {
      respond({ ok: false, error: boundedError(error) });
    }
  };

  // Match the in-process 3-minute per-tool timeout guard (ask_parent waits on a person).
  const toolTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const abortGraceTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearToolTimers = () => {
    for (const timer of toolTimers.values()) clearTimeout(timer);
    toolTimers.clear();
    for (const timer of abortGraceTimers) clearTimeout(timer);
    abortGraceTimers.clear();
  };

  let disposal: Promise<void> | undefined;
  const dispose = () => {
    if (disposal) return disposal;
    disposal = (async () => {
      state.runState = "closed";
      clearToolTimers();
      state.runController.abort();
      lifetime.abort();
      // Closing stdin asks Pi for an orderly shutdown; escalate strictly under STOP_TIMEOUT_MS.
      child.stdin?.end();
      const waitExitOr = (ms: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          exited,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      };
      await waitExitOr(shutdownTimeoutMs);
      if (!state.exited) {
        child.kill("SIGTERM");
        await waitExitOr(sigtermGraceMs);
        if (!state.exited) child.kill("SIGKILL");
      }
      failAll(new Error("Subagent session is closed."));
      events.end();
    })();
    return disposal;
  };

  const handleRecord = (record: RpcRecord) => {
    if (record.type === "response") {
      const entry = record.id ? pending.get(record.id) : undefined;
      if (!entry) return;
      pending.delete(record.id!);
      if (record.success === false) entry.reject(new Error(String(record.error ?? "RPC command failed")));
      else entry.resolve(record.data);
      return;
    }
    if (record.type === "extension_ui_request") {
      void answerUi(record).catch(() => undefined);
      return;
    }
    if (state.runState === "closed") return;
    switch (record.type) {
      case "agent_start":
        clearToolTimers();
        state.runState = "streaming";
        state.settled = false;
        emit({ _tag: "RunStarted" });
        break;
      case "tool_execution_start": {
        const toolId = String(record.toolCallId ?? "");
        const toolName = String(record.toolName ?? "tool");
        if (toolId && toolName !== "ask_parent") {
          const existing = toolTimers.get(toolId);
          if (existing) clearTimeout(existing);
          const timer = setTimeout(() => {
            toolTimers.delete(toolId);
            if (state.runState === "closed" || state.exited || state.settled) return;
            state.runError ??= new ToolCallTimeoutError(toolName, toolTimeoutMs).message;
            void request({ type: "abort" }).catch(() => undefined);
            const grace = setTimeout(() => {
              abortGraceTimers.delete(grace);
              if (state.runState === "closed" || state.exited || state.settled) return;
              settle();
              void dispose();
            }, toolAbortGraceMs);
            grace.unref?.();
            abortGraceTimers.add(grace);
          }, toolTimeoutMs);
          timer.unref?.();
          toolTimers.set(toolId, timer);
        }
        translateSessionEvent(record as { type: string }, emit);
        break;
      }
      case "tool_execution_end": {
        const toolId = String(record.toolCallId ?? "");
        const timer = toolTimers.get(toolId);
        if (timer) {
          clearTimeout(timer);
          toolTimers.delete(toolId);
        }
        translateSessionEvent(record as { type: string }, emit);
        break;
      }
      case "message_end": {
        const summary = summarizeMessage(record.message);
        if (summary) {
          state.messages.push(summary);
          if ((summary as { role?: string }).role === "assistant") {
            state.lastAssistant = summary as AssistantMessage;
          }
        }
        translateSessionEvent(record as { type: string }, emit);
        if ((record.message as { role?: string })?.role === "assistant") {
          const assistant = record.message as AssistantMessage;
          if (
            assistant.stopReason !== "error" &&
            assistant.stopReason !== "aborted" &&
            assistant.usage &&
            assistant.usage.totalTokens > 0
          ) {
            emit({
              _tag: "UsageChanged",
              tokens: assistant.usage.totalTokens,
              contextWindow: resolvedActiveModel()?.contextWindow,
            });
          }
          emit({ _tag: "MetaChanged", meta: currentMeta() });
        }
        break;
      }
      case "agent_settled":
        clearToolTimers();
        settle();
        break;
      default:
        translateSessionEvent(record as { type: string }, emit);
    }
  };

  // Strict JSONL: split only on LF, never on Unicode line separators.
  // Track searchOffset so multi-chunk lines scan linearly instead of rescanning from 0.
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let searchOffset = 0;
  const processLine = (raw: string) => {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) return;
    try {
      handleRecord(JSON.parse(line) as RpcRecord);
    } catch {
      // Ignore a malformed record rather than losing the session.
    }
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    const piece = decoder.write(chunk);
    if (!piece) return;
    const startOffset = buffer.length;
    buffer += piece;
    let lineStart = 0;
    let newline = buffer.indexOf("\n", Math.max(searchOffset, startOffset));
    while (newline >= 0) {
      processLine(buffer.slice(lineStart, newline));
      lineStart = newline + 1;
      newline = buffer.indexOf("\n", lineStart);
    }
    if (lineStart > 0) buffer = buffer.slice(lineStart);
    searchOffset = buffer.length;
  });
  child.stdout!.on("end", () => {
    const tail = decoder.end();
    if (tail) buffer += tail;
    if (buffer) {
      for (const line of buffer.split("\n")) processLine(line);
      buffer = "";
      searchOffset = 0;
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    state.stderr = (state.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  });
  const exited = new Promise<void>((resolve) => {
    const onClose = () => {
      if (state.exited) return;
      state.exited = true;
      clearToolTimers();
      state.runController.abort();
      lifetime.abort();
      failAll(exitError());
      if (state.runState !== "closed" && !state.settled) {
        state.runError ??= exitError().message;
        settle();
      }
      events.end();
      resolve();
    };
    child.once("close", onClose);
    child.once("error", (error) => {
      state.stderr += `\n${error.message}`;
      onClose();
    });
  });

  // Wait until the child answers before handing the session to the manager.
  let ready: { sessionFile?: string; sessionId?: string };
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    ready = (await Promise.race([
      request({ type: "get_state" }),
      new Promise((_resolve, reject) => {
        startupTimer = setTimeout(
          () => reject(new Error("The subagent process did not start in time.")),
          startupTimeoutMs,
        );
        startupTimer.unref?.();
      }),
    ])) as { sessionFile?: string; sessionId?: string };
  } catch (error) {
    await dispose();
    throw new SpawnError({ message: boundedError(error) });
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
  }
  state.sessionFile = ready.sessionFile ?? state.sessionFile;
  state.sessionId = ready.sessionId;
  // Session naming is best-effort, matching the in-process runtime.
  void request({ type: "set_session_name", name: `subagent: ${task.title}` }).catch(() => undefined);

  const startRun = (text: string) => {
    state.runController.abort();
    state.runController = new AbortController();
    state.runState = "starting";
    state.runError = undefined;
    state.settled = false;
    state.messages.length = 0;
    state.runStartIndex = 0;
    emit({ _tag: "RunStarted" });
    request({ type: "prompt", message: text }).then(
      (data) => {
        // A handled prompt (for example an extension command) starts no run.
        if (
          (data as { disposition?: string } | undefined)?.disposition === "handled" &&
          state.runState === "starting"
        ) {
          settle();
        }
      },
      (error) => {
        state.runError = boundedError(error);
        if (state.runState === "starting") settle();
      },
    );
  };

  emit({ _tag: "MetaChanged", meta: currentMeta() });
  startRun(task.prompt);

  return {
    meta: currentMeta,
    subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
    send: async (text) => {
      if (state.runState === "closed" || state.exited) throw new SendError({ message: "Subagent session is closed." });
      if (state.runState === "starting" || state.runState === "streaming") {
        try {
          await request({ type: "steer", message: text });
        } catch (error) {
          throw new SendError({ message: boundedError(error) });
        }
        return;
      }
      startRun(text);
    },
    interrupt: async () => {
      const isClosed = () => state.runState === "closed";
      if (isClosed() || state.exited) return;
      clearToolTimers();
      state.runController.abort();
      await request({ type: "clear_queue" }).catch(() => undefined);
      await request({ type: "abort" }).catch(() => undefined);
      const deadline = Date.now() + 1_000;
      while (!isClosed() && !state.exited && state.runState === "streaming" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!isClosed() && !state.settled) {
        state.runState = "idle";
        state.settled = true;
        emit({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
      }
    },
    dispose,
  } satisfies SubagentSession;
}
