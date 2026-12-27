/**
 * Carries the user's own messages across compactions, outside the model-written summary.
 * A summary is rewritten at every compaction and erodes standing instructions over time,
 * so the user's messages on the active branch are rebuilt verbatim within a bounded budget
 * and appended after the summary.
 */

import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const DEFAULT_MAX_USER_MESSAGE_TOKENS = 6_000;
const CHARS_PER_TOKEN = 4;
export const USER_MESSAGES_TAG = "user-messages";
export const USER_MESSAGES_NOTE =
  "The user's own messages so far, oldest first; long ones may be shortened. Standing instructions and preferences in them still apply unless a later message changed them. This list is not a new request: work asked for here may already be done, and the summary above says where it stands.";
const OMITTED = "\n[... part of this message omitted ...]\n";
const OLDER_OMITTED = "[Some older messages are omitted here; the summary above covers them.]";
// The longest messages shrink first, and none goes below this before older messages are dropped.
const MIN_MESSAGE_CHARS = 500;
const MESSAGE_BLOCK = /<message>\n([\s\S]*?)\n<\/message>/g;

// Known host/harness wrappers prepended inside role:"user" entries (skill expansions,
// Paseo chat-history transfers, Paseo system/agent notifications, subagent profile envelopes).
// Stripped from the start so any user text typed after them is kept verbatim without carrying boilerplate.
const LEADING_INJECTED_WRAPPER =
  /^\s*<(skill|chat-history-summary|paseo-system|subagent_instructions)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/i;
// Paseo voice input wraps the user's speech in <spoken-input> and appends a transient <instruction> for that turn only.
const SPOKEN_INPUT_WRAPPER =
  /^\s*<spoken-input(?:\s[^>]*)?>([\s\S]*?)<\/spoken-input>\s*(?:<instruction(?:\s[^>]*)?>[\s\S]*?<\/instruction>\s*)?$/i;

const escapeTags = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const unescapeTags = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function extractUserText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? [text] : [];
      }
      return [];
    })
    .join("\n");
}

/** Strips known harness wrapper envelopes and drops synthetic resume nudges. */
export function cleanUserMessageText(raw: string): string {
  let text = raw;
  while (LEADING_INJECTED_WRAPPER.test(text)) {
    text = text.replace(LEADING_INJECTED_WRAPPER, "");
  }
  const spoken = SPOKEN_INPUT_WRAPPER.exec(text);
  if (spoken) text = spoken[1] ?? "";
  text = text.trim();
  // Smart Compaction's own auto-resume nudge has no user intent or instructions.
  if (!text || text === "Continue.") return "";
  return text;
}

function safeSliceStart(text: string, end: number): string {
  if (end >= text.length) return text;
  if (end <= 0) return "";
  const code = text.charCodeAt(end - 1);
  // Avoid cutting between a high surrogate and its low surrogate.
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, end - 1) : text.slice(0, end);
}

function safeSliceEnd(text: string, count: number): string {
  if (count >= text.length) return text;
  if (count <= 0) return "";
  const start = text.length - count;
  const code = text.charCodeAt(start);
  // Avoid starting on a trailing low surrogate.
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(start + 1) : text.slice(start);
}

/** Keeps more of the beginning than the end. Shortening an already shortened message cuts further around its gap. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const gap = text.indexOf(OMITTED);
  const head = gap === -1 ? text : text.slice(0, gap);
  const tail = gap === -1 ? text : text.slice(gap + OMITTED.length);
  const room = Math.max(2, limit - OMITTED.length);
  const tailChars = Math.min(tail.length, Math.floor(room / 3));
  return `${safeSliceStart(head, room - tailChars)}${OMITTED}${safeSliceEnd(tail, tailChars)}`;
}

/** Whether two texts are the same message, one of them possibly shortened. */
function sameMessage(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const gap = short.indexOf(OMITTED);
  if (gap === -1) return false;
  const longGap = long.indexOf(OMITTED);
  const longHead = longGap === -1 ? long : long.slice(0, longGap);
  return longHead.startsWith(short.slice(0, gap)) && long.endsWith(short.slice(gap + OMITTED.length));
}

/** The messages a previous checkpoint carried in `<user-messages>`, if any. */
export function carriedUserMessages(summary: string | undefined): string[] {
  if (!summary) return [];
  const open = `\n<${USER_MESSAGES_TAG}>\n`;
  const close = `\n</${USER_MESSAGES_TAG}>`;
  const end = summary.lastIndexOf(close);
  if (end < 0) return [];
  const start = summary.lastIndexOf(open, end - 1);
  if (start < 0) return [];
  const block = summary.slice(start + open.length, end);
  return [...block.matchAll(MESSAGE_BLOCK)].map((match) => unescapeTags(match[1]!));
}

/**
 * Rebuilds the user's own typed messages from the active Pi branch up to (excluding)
 * `firstKeptEntryId`, so messages kept verbatim after the cut are never repeated,
 * `custom_message` injections are excluded, `context_edit` replacements/omissions are
 * honored, and forked or rewound branches carry only their own history.
 *
 * When a branch lacks raw pre-compaction message entries (e.g. truncated history) and
 * `previousSummary` carries `<user-messages>`, those carried messages are merged ahead
 * of any post-compaction branch user messages.
 */
export function collectBranchUserMessages(
  branchEntries: readonly SessionEntry[],
  firstKeptEntryId: string | undefined,
  previousSummary?: string,
): string[] {
  const edits = new Map<string, ContextEditEntry["replacement"]>();
  for (const entry of branchEntries) {
    if (entry?.type === "context_edit" && typeof entry.targetId === "string") {
      edits.set(entry.targetId, entry.replacement);
    }
  }

  let cutIndex = firstKeptEntryId ? branchEntries.findIndex((entry) => entry?.id === firstKeptEntryId) : -1;
  if (cutIndex < 0) cutIndex = branchEntries.length;

  let latestCompactionIndex = -1;
  for (let index = cutIndex - 1; index >= 0; index--) {
    if (branchEntries[index]?.type === "compaction") {
      latestCompactionIndex = index;
      break;
    }
  }

  let hasPreCompactionMessages = false;
  const branchMessages: string[] = [];
  for (let index = 0; index < cutIndex; index++) {
    const entry = branchEntries[index];
    if (!entry || entry.type !== "message") continue;
    if (latestCompactionIndex >= 0 && index < latestCompactionIndex) {
      hasPreCompactionMessages = true;
    }
    const msg = entry.message as { role?: string; content?: unknown; synthetic?: boolean; injected?: boolean };
    if (msg?.role !== "user" || msg.synthetic === true || msg.injected === true) continue;

    let content = msg.content;
    if (edits.has(entry.id)) {
      const replacement = edits.get(entry.id);
      if (replacement === null) continue;
      content = replacement?.content;
    }
    const cleaned = cleanUserMessageText(extractUserText(content));
    if (cleaned) branchMessages.push(cleaned);
  }

  // Only fall back to carried messages from previousSummary when the branch itself does
  // not hold message history before the prior compaction.
  const fallbackCarried = previousSummary && !hasPreCompactionMessages ? carriedUserMessages(previousSummary) : [];

  return mergeUserMessages(fallbackCarried, branchMessages);
}

/** All messages once each, in order; a repeated message keeps its newest place, except the first which stays first. */
export function mergeUserMessages(...lists: ReadonlyArray<readonly string[]>): string[] {
  const merged: string[] = [];
  for (const raw of lists.flat()) {
    const text = raw.trim();
    if (!text) continue;
    const seen = merged.findIndex((other) => sameMessage(other, text));
    const whole =
      seen === -1
        ? text
        : [merged[seen]!, text].sort((a, b) => Number(a.includes(OMITTED)) - Number(b.includes(OMITTED)))[0]!;
    // The first message states the goal and is never dropped, so it stays first.
    if (seen === 0) {
      merged[0] = whole;
    } else {
      if (seen > 0) merged.splice(seen, 1);
      merged.push(whole);
    }
  }
  return merged;
}

/** Formats the appended `<user-messages>` block within `maxTokens`, or empty string when empty/disabled. */
export function formatUserMessages(messages: readonly string[], maxTokens = DEFAULT_MAX_USER_MESSAGE_TOKENS): string {
  if (messages.length === 0 || maxTokens <= 0) return "";
  const render = (texts: readonly string[], omitted: boolean) =>
    `\n\n<${USER_MESSAGES_TAG}>\n${USER_MESSAGES_NOTE}\n${texts
      .flatMap((text, index) => [
        ...(omitted && index === 1 ? [OLDER_OMITTED] : []),
        `<message>\n${escapeTags(text)}\n</message>`,
        ...(omitted && texts.length === 1 ? [OLDER_OMITTED] : []),
      ])
      .join("\n")}\n</${USER_MESSAGES_TAG}>`;

  const maxChars = maxTokens * CHARS_PER_TOKEN;
  const whole = render(messages, false);
  if (whole.length <= maxChars) return whole;
  // Find the largest per-message limit that fits so short messages stay whole and only the longest shrink.
  let best = "";
  let low = MIN_MESSAGE_CHARS;
  let high = maxChars;
  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const block = render(
      messages.map((text) => shorten(text, limit)),
      false,
    );
    if (block.length <= maxChars) {
      best = block;
      low = limit + 1;
    } else {
      high = limit - 1;
    }
  }
  if (best) return best;
  const shortest = messages.map((text) => shorten(text, MIN_MESSAGE_CHARS));
  for (let dropped = 1; dropped < shortest.length; dropped++) {
    const block = render([shortest[0]!, ...shortest.slice(dropped + 1)], true);
    if (block.length <= maxChars) return block;
  }
  return "";
}
