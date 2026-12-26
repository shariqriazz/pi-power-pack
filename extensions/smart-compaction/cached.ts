import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  type ExtensionAPI,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type Payload = Record<string, unknown>;

/** The last main-agent request: the messages it sent, system prompt included, and the provider payload built from them. */
export interface CapturedRequest {
  messages: AgentMessage[];
  payload: Payload;
  model: Model<Api>;
  at: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Records each main-agent request. `context_with_system` fires only for the
 * agent's own requests, right before their payload is built, so one-off
 * requests from extensions are never mistaken for the conversation.
 */
export function captureRequests(
  pi: ExtensionAPI,
  options: { observeContext?: boolean } = {},
): {
  last(): CapturedRequest | undefined;
  forget(): void;
  observe(messages: readonly AgentMessage[] | undefined): void;
} {
  let pending: AgentMessage[] | undefined;
  let captured: CapturedRequest | undefined;
  const forget = () => {
    pending = undefined;
    captured = undefined;
  };
  const observe = (messages: readonly AgentMessage[] | undefined) => {
    pending = messages ? [...messages] : undefined;
  };
  if (options.observeContext !== false) {
    pi.on("context_with_system", (event) => {
      observe(event.messages);
    });
  }
  pi.on("before_provider_request", (event, ctx) => {
    const messages = pending;
    pending = undefined;
    if (messages && ctx.model && isPlainObject(event.payload)) {
      captured = { messages, payload: event.payload, model: ctx.model, at: Date.now() };
    }
  });
  pi.on("model_select", forget);
  pi.on("session_tree", forget);
  return { last: () => captured, forget, observe };
}

function lastIndexOf(messages: readonly AgentMessage[], message: AgentMessage): number {
  for (let index = messages.length - 1; index >= 0; index--) if (sameMessage(messages[index]!, message)) return index;
  return -1;
}

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
  const left = a as any;
  const right = b as any;
  if (left.role !== right.role || left.timestamp !== right.timestamp) return false;
  if (left.role === "custom") return left.customType === right.customType;
  return left.role !== "toolResult" || left.toolCallId === right.toolCallId;
}

/**
 * Messages the branch gained after the captured request. Messages a context
 * handler added to that request alone are skipped when matching; a branch
 * that no longer holds the request's messages returns a reason instead.
 */
export function messagesSince(
  branchEntries: readonly SessionEntry[],
  request: CapturedRequest,
): AgentMessage[] | string {
  const current = buildSessionProjection([...branchEntries]).messages.filter((message) => message.role !== "system");
  for (let index = request.messages.length - 1; index >= 0; index--) {
    const message = request.messages[index]!;
    if (message.role === "system") continue;
    const at = lastIndexOf(current, message);
    if (at >= 0) return current.slice(at + 1);
  }
  return "the last request's messages are no longer on this branch";
}

function preview(message: ReturnType<typeof convertToLlm>[number]): string | undefined {
  const content = (message as any).content;
  let text: string | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content) && (message.role === "user" || message.role === "assistant")) {
    text = content
      .flatMap((block: any) =>
        block?.type === "text"
          ? [block.text]
          : block?.type === "toolCall"
            ? [`[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`]
            : [],
      )
      .join("\n");
  }
  text = text?.trim();
  if (!text) return undefined;
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** The opening of the first kept message as the model reads it, which marks where the checkpoint must stop. */
export interface KeptStart {
  text: string;
  /** Which kept message opening with `text` it is, counting back from the end (1 for the last). */
  fromEnd: number;
  /** Messages the request carries from the kept start on. */
  count: number;
}

function isEmptyRenderedMessage(message: ReturnType<typeof convertToLlm>[number]): boolean {
  const content = (message as any).content;
  if (typeof content === "string") return content.trim().length === 0;
  if (Array.isArray(content)) {
    return content.every(
      (block: any) =>
        !block ||
        (block.type === "text" && typeof block.text === "string" && block.text.trim().length === 0) ||
        block.type === "thinking",
    );
  }
  return true;
}

export function keptStart(
  branchEntries: readonly SessionEntry[],
  firstKeptEntryId: string,
  sent: readonly AgentMessage[],
): KeptStart | undefined {
  const projected = buildSessionProjection([...branchEntries]).entries;
  const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
  if (start < 0) return undefined;
  let at = -1;
  for (const entry of projected.slice(start)) {
    if (entry.sourceEntry.type === "compaction") continue;
    for (const message of entry.messages) {
      at = lastIndexOf(sent, message);
      if (at >= 0) break;
    }
    if (at >= 0) break;
  }
  if (at < 0) return undefined;
  const converted = convertToLlm(sent.slice(at));
  // Skip leading empty/aborted/error assistant shells (e.g. content: []) that providers omit anyway.
  let offset = 0;
  while (offset < converted.length && isEmptyRenderedMessage(converted[offset]!)) offset++;
  const previews = converted.slice(offset).map(preview);
  const text = previews[0];
  if (!text) return undefined;
  return { text, fromEnd: previews.filter((value) => value === text).length, count: previews.length };
}

const OPEN = "<";
const KEPT_OPEN = `${OPEN}kept-start>`;
const KEPT_CLOSE = `${OPEN}/kept-start>`;
const FACTS_OPEN = `${OPEN}protected-facts>`;
const FACTS_CLOSE = `${OPEN}/protected-facts>`;
const PREVIOUS_TAG = `${OPEN}previous-summary>`;

/** Replaces a summary prompt's first paragraph, which describes a transcript the cached request does not have. */
function withLeadIn(prompt: string, leadIn: string): string {
  const end = prompt.indexOf("\n\n");
  return end < 0 ? `${leadIn}\n\n${prompt}` : `${leadIn}${prompt.slice(end)}`;
}

/**
 * The instruction that closes the cached summary request: stop at the kept
 * start, then the usual directives, protected facts, and checkpoint format.
 */
export function cachedInstruction(options: {
  kept: KeptStart;
  systemPrompt: string;
  initialPrompt: string;
  updatePrompt: string;
  hasPreviousCheckpoint: boolean;
  facts: readonly string[];
  customInstructions?: string;
  sanitize: (text: string) => string;
}): string {
  const { kept } = options;
  const repeated =
    kept.fromEnd > 1
      ? ` Several kept messages begin with this text; it is number ${kept.fromEnd} of them, counting back from the end.`
      : "";
  const toolCalls = kept.text.includes("[tool call: ") ? " Tool calls are written as [tool call: name arguments]." : "";
  const prompt = options.hasPreviousCheckpoint
    ? withLeadIn(
        options.updatePrompt,
        `The conversation above opens with an earlier checkpoint; it is the ${PREVIOUS_TAG} in the rules below. Merge the turns after it, up to the kept start, into that checkpoint using an intelligent Delta-Merge.`,
      )
    : withLeadIn(
        options.initialPrompt,
        "Produce a structured context checkpoint of the conversation above, up to the kept start.",
      );
  const sections = [
    `Stop working on the task and do not call any tools. Write a context checkpoint of the conversation above for the agent that will continue this work. It will read your checkpoint followed by the last ${kept.count} messages of this conversation, which stay in context verbatim.`,
    `The kept messages start with the message that begins with the text in ${KEPT_OPEN} below.${repeated}${toolCalls}\n\n${KEPT_OPEN}\n${options.sanitize(kept.text)}\n${KEPT_CLOSE}`,
    "Cover only the conversation before that message, as if it ended right there. Work from that message on, including its tool calls, their results, and later replies, has not happened as far as the checkpoint knows: leave it out, or record it as the next step only if it was already planned.",
    "Blocks appended after an earlier checkpoint (user messages, read/touched file lists, dirty files, lockfiles/assets, diff, and running terminals or subagents) are regenerated automatically and must not be copied.",
    options.systemPrompt,
    ...(options.facts.length > 0
      ? [`${FACTS_OPEN}\n${options.facts.map(options.sanitize).join("\n")}\n${FACTS_CLOSE}`]
      : []),
    prompt,
    ...(options.customInstructions?.trim()
      ? [`## Additional User Instructions:\n${options.sanitize(options.customInstructions.trim())}`]
      : []),
  ];
  return sections.join("\n\n");
}

const OUTPUT_LIMIT_FIELDS = new Set(["max_tokens", "max_output_tokens", "max_completion_tokens", "maxOutputTokens"]);
// Prefix fields that another extension or host may modify on agent requests only.
const PREFIX_FIELDS = new Set(["tools", "system", "instructions", "systemInstruction", "system_instruction"]);
const GOOGLE_CONFIG_PREFIX_FIELDS = new Set(["tools", "systemInstruction", "system_instruction"]);
const GOOGLE_CONFIG_IGNORED_FIELDS = new Set(["maxOutputTokens", "max_output_tokens", "abortSignal"]);

function stable(value: unknown): string {
  // Cache breakpoints move to the newest message on every request; they are not cached content.
  return JSON.stringify(value, (key, field) => (key === "cache_control" ? undefined : field)) ?? "undefined";
}

function stableGoogleConfig(config: Record<string, unknown>): string {
  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(config).sort()) {
    if (GOOGLE_CONFIG_IGNORED_FIELDS.has(key)) continue;
    filtered[key] = config[key];
  }
  return stable(filtered);
}

/** Where two serialized values first differ, with a little of each from there. */
function differs(what: string, before: string, after: string): string {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  const from = Math.max(0, at - 20);
  return `${what} differs (last request: ${before.slice(from, at + 80)}; now: ${after.slice(from, at + 80)})`;
}

function isTrailingEffort(item: unknown): boolean {
  return isPlainObject(item) && (item.role === "system" || item.type === "configuration_update");
}

function leadingSystemCount(items: readonly unknown[]): number {
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!isPlainObject(item) || (item.role !== "system" && item.role !== "developer")) break;
    count++;
  }
  return count;
}

/**
 * The rebuilt payload with the captured agent request's prefix restored (tools,
 * system instructions, leading system/developer messages, and top-level fields
 * added by extensions earlier in the request chain) when every conversation turn
 * repeats the captured request verbatim up to its new items; otherwise where it differs.
 */
export function extendCapturedPayload(captured: Payload, rebuilt: unknown): Payload | string {
  if (!isPlainObject(rebuilt)) return "the provider payload is not an object";
  const key = ["input", "messages", "contents"].find((field) => Array.isArray(captured[field]));
  if (!key) return "the last request has no message list";
  const payload: Payload = { ...rebuilt };
  for (const field of PREFIX_FIELDS) {
    if (field in captured) payload[field] = captured[field];
    else delete payload[field];
  }
  if (key === "contents" && isPlainObject(captured.config) && isPlainObject(payload.config)) {
    const nextConfig: Record<string, unknown> = { ...payload.config };
    for (const field of GOOGLE_CONFIG_PREFIX_FIELDS) {
      if (field in captured.config) nextConfig[field] = captured.config[field];
      else delete nextConfig[field];
    }
    payload.config = nextConfig;
  }
  for (const field of Object.keys(captured)) if (!(field in payload)) payload[field] = captured[field];
  for (const field of new Set([...Object.keys(captured), ...Object.keys(payload)])) {
    if (field === key || OUTPUT_LIMIT_FIELDS.has(field)) continue;
    if (key === "contents" && field === "config" && isPlainObject(captured.config) && isPlainObject(payload.config)) {
      const [before, after] = [stableGoogleConfig(captured.config), stableGoogleConfig(payload.config)];
      if (before !== after) return differs(`request field "config"`, before, after);
      continue;
    }
    const [before, after] = [stable(captured[field]), stable(payload[field])];
    if (before !== after) return differs(`request field "${field}"`, before, after);
  }
  const before = captured[key] as unknown[];
  const rawAfter = payload[key];
  if (!Array.isArray(rawAfter)) return `the request has no "${key}" list`;
  const leadingBefore = key === "contents" ? 0 : leadingSystemCount(before);
  const leadingAfter = key === "contents" ? 0 : leadingSystemCount(rawAfter);
  const after =
    leadingBefore > 0 || leadingAfter > 0
      ? [...before.slice(0, leadingBefore), ...rawAfter.slice(leadingAfter)]
      : rawAfter;
  payload[key] = after;
  let end = before.length;
  // The active effort rides after the cache breakpoint and moves behind new turns.
  while (end > leadingBefore && isTrailingEffort(before[end - 1])) end--;
  if (after.length <= end) return "the request is not longer than the last one";
  for (let index = leadingBefore; index < end; index++) {
    const [was, now] = [stable(before[index]), stable(after[index])];
    if (was !== now) return differs(`message ${index}`, was, now);
  }
  return payload;
}
