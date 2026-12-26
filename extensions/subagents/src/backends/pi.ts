/**
 * pi backend — real implementation over the pi SDK.
 *
 * Each subagent is an in-process `AgentSession`:
 * - real session files visible in /resume, child resources loaded per-cwd
 *   with trust gating, Pi built-ins (codemode, tool search, MCP), and the
 *   child tool denylist;
 * - `session.subscribe()` events translated to normalized SubagentEvents;
 * - send() steers a starting or streaming run, or starts a fresh prompt() when idle;
 * - interrupt clears the queue and aborts; closing the session emits the child
 *   session_shutdown hook and disposes the session.
 */

import type { AssistantMessage, Message, Model, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionFactory,
  ModelRegistry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { EventChannel, type SubagentBackend, type SubagentSession } from "../backend.ts";
import type { SpawnTask, SubagentEvent, SubagentMeta, SubagentUsageRecord, TranscriptPart } from "../domain.ts";
import { SendError, SpawnError } from "../domain.ts";
import {
  CHILD_EXCLUDED_TOOL_NAMES,
  createChildResources,
  shutdownAndDisposeChildSession,
  waitBounded,
} from "../child-session.ts";
import { createToolCallTimeoutGuard } from "../tool-call-timeout.ts";
import { hideFusionSkill, installFusionReview } from "../fusion.ts";
import { makeProcessSession } from "./pi-process.ts";

const CHILD_SHUTDOWN_TIMEOUT_MS = 5_000;

export function capabilityExclusions(capability: SpawnTask["capability"]): string[] {
  switch (capability) {
    case "read-only":
      return ["bash", "edit", "write"];
    case "read-write":
      return ["bash"];
    case "execute":
      return ["edit", "write"];
    case "all":
      return [];
  }
}

// Classify session-only planning tools (e.g. task_list) here so restrictive child
// profiles can use them without gaining unrelated write or execution authority.
const READ_CAPABILITY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_scrape",
  "web_fetch",
  "dev_search",
  "ask_image",
  "view_image",
  "ask_video",
  "ask_audio",
  "task_list",
  "bg_read_terminal",
  "bg_list_terminals",
  "message_parent",
  "ask_parent",
  "list_peers",
  "message_peer",
  // Pi built-ins loaded in child sessions. In-process read-only disables
  // codemode `models` helpers, and each tool a script calls passes tool_call.
  "codemode",
  "tool_search",
]);

const WRITE_CAPABILITY_TOOLS = new Set(["write", "edit"]);
const EXECUTE_CAPABILITY_TOOLS = new Set([
  "bash",
  "bg_start_terminal",
  "bg_read_terminal",
  "bg_write_terminal",
  "bg_list_terminals",
  "bg_stop_terminal",
]);

/** Restrictive modes fail closed when a newly registered extension tool has no classification. */
export function filterToolsForCapability(
  toolNames: ReadonlyArray<string>,
  capability: SpawnTask["capability"],
): string[] {
  if (capability === "all") return [...toolNames];
  return toolNames.filter((name) => {
    if (READ_CAPABILITY_TOOLS.has(name)) return true;
    if (capability === "read-write" && WRITE_CAPABILITY_TOOLS.has(name)) return true;
    if (capability === "execute" && EXECUTE_CAPABILITY_TOOLS.has(name)) return true;
    return false;
  });
}

/** True when a child with this capability and optional exact allowlist may use the tool. */
export function childToolAllowed(
  name: string,
  capability: SpawnTask["capability"],
  allowlist?: ReadonlyArray<string>,
): boolean {
  if (allowlist && !allowlist.includes(name)) return false;
  return filterToolsForCapability([name], capability).length > 0;
}

/**
 * Keep a child inside its capability and allowlist for its whole life. A
 * child-only tool_call blocker refuses every disallowed tool, including tools
 * registered after startup and nested codemode calls; the loadout filter keeps
 * them out of the model's view. Tool definitions are never mutated because Pi
 * shares them by reference with the parent session.
 */
export function capabilityGuardExtension(
  capability: SpawnTask["capability"],
  allowlist?: ReadonlyArray<string>,
): ExtensionFactory {
  return (pi) => {
    if (capability === "all" && !allowlist) return;
    pi.on("tool_call", (event) => {
      if (childToolAllowed(event.toolName, capability, allowlist)) return undefined;
      return { block: true, reason: `Tool "${event.toolName}" is not permitted for this subagent.` };
    });
  };
}

function restrictActiveTools(
  session: AgentSession,
  capability: SpawnTask["capability"],
  allowlist?: ReadonlyArray<string>,
) {
  if (capability === "all" && !allowlist) return;
  const active = session.getActiveToolNames();
  const allowed = active.filter((name) => childToolAllowed(name, capability, allowlist));
  if (allowed.length !== active.length) session.setActiveToolsByName(allowed);
}

// --- Model + effort resolution -----------------------------------------------

type ThinkingLevel = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"]>;

function createParentBridgeTools(task: SpawnTask): ToolDefinition[] {
  const bridge = task.parent.bridge;
  if (!bridge) return [];
  return [
    {
      name: "message_parent",
      label: "Message Parent",
      description: "Send the parent a concise non-blocking update or warning.",
      parameters: Type.Object({
        message: Type.String({ description: "Parent update" }),
      }),
      async execute(_toolCallId, params) {
        const { message } = params as { message: string };
        bridge.notify(message);
        return { content: [{ type: "text", text: "Update sent to parent." }], details: {} };
      },
    },
    {
      name: "ask_parent",
      label: "Ask Parent",
      description: "Ask the parent a blocking question required to continue.",
      parameters: Type.Object({
        question: Type.String({ description: "Parent question" }),
      }),
      async execute(_toolCallId, params, signal) {
        const { question } = params as { question: string };
        const reply = await bridge.ask(question, signal);
        return { content: [{ type: "text", text: `Parent reply:\n${reply}` }], details: {} };
      },
    },
    {
      name: "list_peers",
      label: "List Peer Agents",
      description: "List sibling agents managed by the main thread. This cannot create agents.",
      parameters: Type.Object({}),
      async execute() {
        const peers = bridge.listPeers();
        const text = peers.length
          ? peers.map((peer) => `${peer.id}\t${peer.status}\t${peer.title}`).join("\n")
          : "No peer agents are currently tracked.";
        return { content: [{ type: "text", text }], details: { peers } };
      },
    },
    {
      name: "message_peer",
      label: "Message Peer Agent",
      description:
        "Route a message to an existing sibling agent through the main-thread manager. This cannot create agents.",
      parameters: Type.Object({
        id: Type.String({ description: "Target peer id from list_peers" }),
        message: Type.String({ description: "Message for the peer" }),
      }),
      async execute(_toolCallId, params) {
        const { id, message } = params as { id: string; message: string };
        await bridge.messagePeer(id, message);
        return { content: [{ type: "text", text: `Message sent to ${id}.` }], details: { id } };
      },
    },
  ] as ToolDefinition[];
}

/**
 * Resolve the model hint against the parent registry: "provider/model-id" is
 * exact; a bare id prefers the inherited provider, then must be unambiguous
 * across providers. No hint inherits the parent model; with nothing to inherit,
 * the SDK default applies.
 */
export function resolvePiModel(
  registry: ModelRegistry,
  hint: string | undefined,
  inherited: Model<any> | undefined,
): Model<any> | undefined {
  if (!hint) {
    if (!inherited) return undefined;
    return registry.find(inherited.provider, inherited.id) ?? inherited;
  }
  if (inherited?.id === hint) {
    return registry.find(inherited.provider, hint) ?? inherited;
  }
  const slash = hint.indexOf("/");
  if (slash > 0) {
    const provider = hint.slice(0, slash);
    const id = hint.slice(slash + 1);
    const found = registry.find(provider, id);
    if (found) return found;
    if (inherited?.provider === provider && inherited.id === id) return inherited;
    throw new Error(`Unknown model "${hint}".`);
  }
  if (inherited) {
    const found = registry.find(inherited.provider, hint);
    if (found) return found;
    if (inherited.id === hint) return inherited;
  }
  const matches = registry.getAll().filter((m) => m.id === hint);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Model "${hint}" exists in multiple providers (${matches.map((m) => m.provider).join(", ")}). Use "provider/${hint}".`,
    );
  }
  throw new Error(`Unknown model "${hint}".`);
}

// --- Event translation ----------------------------------------------------------

function messageRole(msg: unknown): Message["role"] | undefined {
  const role = (msg as { role?: string } | undefined)?.role;
  if (role === "user" || role === "assistant" || role === "toolResult") return role;
  return undefined;
}

export function lastAssistantMessage(messages: ReadonlyArray<unknown>, fromIndex = 0): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= fromIndex; i--) {
    const msg = messages[i];
    if (messageRole(msg) === "assistant") return msg as AssistantMessage;
  }
  return undefined;
}

/** Final assistant text output (last assistant message with text). */
export function finalOutput(messages: ReadonlyArray<unknown>, fromIndex = 0): string {
  for (let i = messages.length - 1; i >= fromIndex; i--) {
    const msg = messages[i];
    if (messageRole(msg) !== "assistant") continue;
    const text = (msg as AssistantMessage).content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

function safeJson(value: unknown): string | undefined {
  try {
    const text = JSON.stringify(value);
    return text === "{}" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** First non-empty line of a tool result-ish value. */
function toolPreview(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
      .split("\n")
      .find((line) => line.trim())
      ?.trim();
  }
  if (!value || typeof value !== "object") return undefined;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type !== "text" || typeof record.text !== "string") continue;
    const firstLine = record.text.split("\n").find((line) => line.trim());
    if (firstLine) return firstLine.trim();
  }
  return undefined;
}

function assistantParts(msg: AssistantMessage): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "thinking") {
      parts.push({
        type: "thinking",
        text: part.redacted ? "" : part.thinking,
        redacted: part.redacted,
      });
    } else if (part.type === "toolCall") {
      parts.push({
        type: "toolCall",
        toolId: part.id,
        name: part.name,
        argsPreview: safeJson(part.arguments),
      });
    }
  }
  return parts;
}

function userText(msg: Message): string {
  const content = (msg as { content: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        !!part && typeof part === "object" && (part as { type?: unknown }).type === "text",
    )
    .map((part) => part.text)
    .join("\n");
}

// --- The session ------------------------------------------------------------------

/**
 * Translate the Pi session events both runtimes share into subagent events.
 * Run lifecycle, usage, and metadata stay with each runtime.
 */
export function translateSessionEvent(
  event: { type: string; [key: string]: any },
  emit: (event: SubagentEvent) => void,
): void {
  switch (event.type) {
    case "message_update": {
      const streamEvent = event.assistantMessageEvent;
      if (streamEvent?.type === "text_delta") emit({ _tag: "AssistantDelta", kind: "text", delta: streamEvent.delta });
      else if (streamEvent?.type === "thinking_delta")
        emit({ _tag: "AssistantDelta", kind: "thinking", delta: streamEvent.delta });
      break;
    }
    case "message_end": {
      const role = messageRole(event.message);
      if (role === "user") {
        const text = userText(event.message as Message);
        if (text.trim()) emit({ _tag: "UserMessage", text });
      } else if (role === "assistant") {
        emit({ _tag: "AssistantMessage", parts: assistantParts(event.message as AssistantMessage) });
      }
      // toolResult messages are covered by tool_execution_end.
      break;
    }
    case "tool_execution_start":
      emit({ _tag: "ToolStart", toolId: event.toolCallId, name: event.toolName, argsPreview: safeJson(event.args) });
      break;
    case "tool_execution_update":
      emit({ _tag: "ToolUpdate", toolId: event.toolCallId, outputPreview: toolPreview(event.partialResult) });
      break;
    case "tool_execution_end":
      emit({
        _tag: "ToolEnd",
        toolId: event.toolCallId,
        name: event.toolName,
        isError: event.isError,
        outputPreview: toolPreview(event.result),
      });
      break;
    case "queue_update":
      emit({
        _tag: "QueueChanged",
        queued: [
          ...(event.steering as string[]).map((text) => ({ text, kind: "steer" as const })),
          ...(event.followUp as string[]).map((text) => ({ text, kind: "follow-up" as const })),
        ],
      });
      break;
  }
}

function addUsage(byModel: Map<string, SubagentUsageRecord>, provider: string, model: string, usage: Usage) {
  const key = `${provider}/${model}`;
  const total = byModel.get(key)?.usage;
  byModel.set(key, {
    provider,
    model,
    usage: total
      ? {
          input: total.input + usage.input,
          output: total.output + usage.output,
          cacheRead: total.cacheRead + usage.cacheRead,
          cacheWrite: total.cacheWrite + usage.cacheWrite,
          ...(total.cacheWrite1h != null || usage.cacheWrite1h != null
            ? { cacheWrite1h: (total.cacheWrite1h ?? 0) + (usage.cacheWrite1h ?? 0) }
            : {}),
          ...(total.reasoning != null || usage.reasoning != null
            ? { reasoning: (total.reasoning ?? 0) + (usage.reasoning ?? 0) }
            : {}),
          ...(total.imageOutput != null || usage.imageOutput != null
            ? { imageOutput: (total.imageOutput ?? 0) + (usage.imageOutput ?? 0) }
            : {}),
          totalTokens: total.totalTokens + usage.totalTokens,
          cost: {
            input: total.cost.input + usage.cost.input,
            output: total.cost.output + usage.cost.output,
            cacheRead: total.cost.cacheRead + usage.cost.cacheRead,
            cacheWrite: total.cost.cacheWrite + usage.cost.cacheWrite,
            total: total.cost.total + usage.cost.total,
          },
        }
      : { ...usage, cost: { ...usage.cost } },
  });
}

/** A run's assistant and tool-result usage summed per model, for pi.appendUsage(). */
export function usageSinceRun(messages: ReadonlyArray<unknown>, fromIndex: number): SubagentUsageRecord[] {
  const byModel = new Map<string, SubagentUsageRecord>();
  for (let i = Math.max(0, fromIndex); i < messages.length; i++) {
    const msg = messages[i];
    const role = messageRole(msg);
    if (role === "assistant") {
      const assistant = msg as AssistantMessage;
      if (assistant.usage) addUsage(byModel, assistant.provider, assistant.model, assistant.usage);
    } else if (role === "toolResult") {
      const toolResult = msg as ToolResultMessage;
      if (toolResult.usage) addUsage(byModel, "tool", toolResult.toolName || "tool", toolResult.usage);
    }
  }
  // A run that produced no tokens leaves no ledger noise.
  return [...byModel.values()].filter((record) => record.usage.totalTokens > 0);
}

/** Settle one run from its own messages; an earlier run's answer never counts. */
export function settledOutcome(
  messages: ReadonlyArray<unknown>,
  fromIndex: number,
  runError: string | undefined,
): Extract<SubagentEvent, { _tag: "RunSettled" }>["outcome"] {
  const usageRecords = usageSinceRun(messages, fromIndex);
  const usage = usageRecords.length ? { usageRecords } : {};
  const last = lastAssistantMessage(messages, fromIndex);
  const partialText = finalOutput(messages, fromIndex) || undefined;
  // Explicit run errors (such as ToolCallTimeoutError) take precedence over aborted stopReason.
  if (runError !== undefined) return { _tag: "Failed", errorText: boundedError(runError), partialText, ...usage };
  if (last?.stopReason === "aborted") return { _tag: "Interrupted", partialText, ...usage };
  if (last?.stopReason === "error") {
    return { _tag: "Failed", errorText: boundedError(last.errorMessage ?? "Run failed"), partialText, ...usage };
  }
  return { _tag: "Completed", finalText: finalOutput(messages, fromIndex), ...usage };
}

export function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 4096);
}

type RunState = "idle" | "starting" | "streaming" | "closed";

async function makePiSession(task: SpawnTask): Promise<SubagentSession> {
  const registry = task.parent.modelRegistry;
  if (!registry) {
    throw new SpawnError({
      message: "pi backend requires the parent session's model registry.",
    });
  }

  let model: Model<any> | undefined;
  try {
    model = resolvePiModel(registry, task.model, task.parent.inheritedModel);
  } catch (error) {
    throw new SpawnError({ message: boundedError(error) });
  }
  // pi's thinking levels ARE the shared reasoning-effort scale.
  const thinkingLevel = (task.reasoningEffort ?? task.parent.inheritedThinkingLevel) as ThinkingLevel | undefined;

  let session: AgentSession;
  try {
    const builtinFactories: ExtensionFactory[] =
      task.childOptions?.extensions === false
        ? []
        : [
            createCodemodeExtension({ models: task.capability !== "read-only" }),
            createToolSearchExtension(),
            createMcpExtension(),
          ];
    const { loader, settingsManager } = await createChildResources({
      cwd: task.cwd,
      projectTrusted: task.parent.projectTrusted,
      extensionFactories: [
        ...builtinFactories,
        capabilityGuardExtension(task.capability, task.childOptions?.tools),
        hideFusionSkill,
        (pi) => {
          const bridge = task.parent.bridge;
          if (task.fusionReviewTurns && bridge)
            installFusionReview(pi, task.fusionReviewTurns, (question, ctx) => bridge.ask(question, ctx.signal));
        },
      ],
      noSkills: task.childOptions?.skills === false,
      noContextFiles: task.childOptions?.contextFiles === false,
      noExtensions: task.childOptions?.extensions === false,
    });
    const sessionManager =
      task.resumeSession ??
      SessionManager.create(task.cwd, undefined, {
        parentSession: task.parent.parentSessionFile,
      });
    if (!task.resumeSession) {
      for (const message of task.parent.inheritedMessages ?? []) {
        sessionManager.appendMessage(message);
      }
    }
    const created = await createAgentSession({
      cwd: task.cwd,
      sessionManager,
      settingsManager,
      resourceLoader: loader,
      model,
      thinkingLevel,
      customTools: createParentBridgeTools(task),
      excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES, ...capabilityExclusions(task.capability)],
    });
    session = created.session;
    // Start child extension session hooks/resources in headless mode.
    try {
      await session.bindExtensions({ mode: "print" });
      restrictActiveTools(session, task.capability, task.childOptions?.tools);
    } catch (error) {
      await shutdownAndDisposeChildSession(session);
      throw error;
    }
  } catch (error) {
    throw new SpawnError({ message: boundedError(error) });
  }

  const state = {
    runState: "idle" as RunState,
    /** prompt() rejection for the active run; folded into RunSettled. */
    runError: undefined as string | undefined,
    /** One terminal event per run: lifecycle, prompt-rejection, and abort
     * fallbacks can all race to settle; the first wins. */
    settled: false,
    /** First message index of the current run; settlement reads only from here. */
    runStartIndex: 0,
  };

  const events = new EventChannel<SubagentEvent>();
  const emit = (event: SubagentEvent) => {
    events.push(event);
  };

  // ask_parent waits for a person, not for work, so it keeps only cancellation.
  const toolTimeout = createToolCallTimeoutGuard(undefined, new Set(["ask_parent"]));
  toolTimeout.apply(session);

  const activeModel = (): Model<any> | undefined => {
    const sessionModel = session.model;
    const last = lastAssistantMessage(session.messages);
    if (!last) return sessionModel;
    if (sessionModel && (last.provider !== sessionModel.provider || last.model !== sessionModel.id)) {
      // The session changed models after this assistant response.
      return sessionModel;
    }
    return registry.find(last.provider, last.responseModel ?? last.model) ?? sessionModel;
  };

  const currentMeta = (): SubagentMeta => {
    const m = activeModel();
    return {
      origin: task.origin,
      modelLabel: m ? `${m.provider}/${m.id}` : undefined,
      contextWindow: m?.contextWindow,
      sessionFilePath: session.sessionFile,
      nativeSessionId: session.sessionId,
      agentType: task.agentType,
      persona: task.persona,
      capability: task.capability,
      isolation: task.isolation,
      worktree: task.worktree,
      resumedFrom: task.resumeSession?.getSessionFile(),
    };
  };

  const emitUsage = () => {
    const usage = session.getContextUsage();
    emit({
      _tag: "UsageChanged",
      tokens: usage?.tokens ?? undefined,
      contextWindow: activeModel()?.contextWindow ?? usage?.contextWindow,
    });
  };

  const settle = () => {
    if (state.settled) return;
    state.settled = true;
    if (state.runState !== "closed") state.runState = "idle";
    emit({ _tag: "RunSettled", outcome: settledOutcome(session.messages, state.runStartIndex, state.runError) });
  };

  const handleEvent = (event: AgentSessionEvent) => {
    if (state.runState === "closed") return;
    switch (event.type) {
      case "agent_start":
        // Extensions may register tools between runs; guard new ones too.
        restrictActiveTools(session, task.capability, task.childOptions?.tools);
        toolTimeout.apply(session);
        state.runState = "streaming";
        state.settled = false;
        emit({ _tag: "RunStarted" });
        break;
      case "message_end":
        translateSessionEvent(event, emit);
        if (messageRole(event.message) === "assistant") {
          emitUsage();
          emit({ _tag: "MetaChanged", meta: currentMeta() });
        }
        break;
      case "message_update":
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
      case "queue_update":
        translateSessionEvent(event, emit);
        break;
      case "agent_settled":
        settle();
        break;
    }
  };
  const unsubscribe = session.subscribe(handleEvent);

  let disposal: Promise<void> | undefined;
  const dispose = () => {
    if (disposal) return disposal;
    disposal = (async () => {
      state.runState = "closed";
      unsubscribe();
      try {
        session.clearQueue();
      } catch {
        // Continue with abort/dispose.
      }
      await waitBounded(session.abort(), CHILD_SHUTDOWN_TIMEOUT_MS);
      await shutdownAndDisposeChildSession(session);
      events.end();
    })();
    return disposal;
  };

  /** Start a fresh run: fire-and-forget, errors -> events. */
  const startRun = (text: string) => {
    state.runState = "starting";
    state.runError = undefined;
    state.settled = false;
    state.runStartIndex = session.messages.length;
    emit({ _tag: "RunStarted" });
    void session
      .prompt(text, {
        preflightResult: (disposition) => {
          if (disposition === "handled" && !session.isStreaming) settle();
        },
      })
      .then(
        () => {
          if (state.runState !== "closed" && !session.isStreaming && !state.settled) settle();
        },
        (error) => {
          state.runError = boundedError(error);
          // Preflight failures may never start the agent lifecycle, so no
          // agent_settled will arrive for them.
          if (!session.isStreaming) settle();
        },
      );
  };

  // Session naming is best-effort.
  try {
    session.sessionManager.appendSessionInfo(`subagent: ${task.title}`);
  } catch {
    // Best-effort session name.
  }

  emit({ _tag: "MetaChanged", meta: currentMeta() });
  startRun(task.prompt);

  return {
    meta: currentMeta,
    subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
    send: async (text) => {
      if (state.runState === "closed") {
        throw new SendError({ message: "Subagent session is closed." });
      }
      if (state.runState === "starting" || state.runState === "streaming" || session.isStreaming) {
        try {
          await session.steer(text);
        } catch (error) {
          throw new SendError({ message: boundedError(error) });
        }
        return;
      }
      startRun(text);
    },
    interrupt: async () => {
      const isClosed = () => state.runState === "closed";
      if (isClosed()) return;
      try {
        session.clearQueue();
      } catch {
        // Abort regardless.
      }
      await session.abort().catch(() => undefined);
      // Only resolve once streaming has actually stopped.
      while (!isClosed() && session.isStreaming) {
        await new Promise((resolve) => setTimeout(resolve, 50));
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

export const piBackend: SubagentBackend = {
  // Profiles choose the runtime; "process" runs the child as its own Pi process.
  spawn: (task) => (task.childOptions?.runtime === "process" ? makeProcessSession(task) : makePiSession(task)),
};
