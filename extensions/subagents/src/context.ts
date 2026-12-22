import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

export type ForkTurns = "none" | "all" | number;

export function parseForkTurns(value: string | undefined): ForkTurns {
  const normalized = value?.trim().toLowerCase() || "none";
  if (normalized === "none") return "none";
  if (normalized === "all") return "all";
  const count = Number(normalized);
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error('fork_turns must be "none", "all", or a positive integer string.');
  }
  return count;
}

function sanitizeMessage(message: unknown): Message | undefined {
  if (!message || typeof message !== "object") return undefined;
  const role = (message as { role?: unknown }).role;
  if (role === "user") {
    const user = message as UserMessage;
    if (typeof user.content === "string") {
      return user.content.trim() ? user : undefined;
    }
    if (!Array.isArray(user.content)) return undefined;
    const content = user.content.filter(
      (part) => part.type === "image" || (part.type === "text" && part.text.trim().length > 0),
    );
    if (content.length === 0) return undefined;
    return { ...user, content };
  }
  if (role === "assistant") {
    const assistant = message as AssistantMessage;
    const content = assistant.content.filter((part) => part.type === "text" && part.text.trim().length > 0);
    if (content.length === 0) return undefined;
    return { ...assistant, content, stopReason: "stop", errorMessage: undefined };
  }
  return undefined;
}

/**
 * Fork only conversational user/final-text history. Tool calls, tool results,
 * and thinking are deliberately excluded so the child never inherits an
 * unresolved protocol exchange or private reasoning.
 */
export function forkConversation(messages: readonly unknown[], mode: ForkTurns): Message[] {
  if (mode === "none") return [];
  const sanitized = messages.map(sanitizeMessage).filter((message): message is Message => !!message);
  const firstUser = sanitized.findIndex((message) => message.role === "user");
  if (firstUser < 0) return [];
  const trimmed = firstUser > 0 ? sanitized.slice(firstUser) : sanitized;
  if (mode === "all") return trimmed;

  let usersSeen = 0;
  let start = trimmed.length;
  for (let index = trimmed.length - 1; index >= 0; index--) {
    if (trimmed[index]?.role !== "user") continue;
    usersSeen++;
    start = index;
    if (usersSeen >= mode) break;
  }
  return trimmed.slice(start);
}

export function buildTaskPrompt(message: string, instructions: string, persona?: string, resumed?: SessionManager) {
  if (!instructions.trim()) return message;
  const label = persona ? `Profile instructions with persona "${persona}"` : "Profile instructions";
  const prefix = `<subagent_instructions>\n${label}:\n${instructions.trim()}\n</subagent_instructions>\n\nTask:\n`;
  // Compare only the latest profile still visible on this branch. Compaction may have dropped it.
  if (resumed) {
    for (const entry of resumed.buildContextEntries().reverse()) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      const content = entry.message.content;
      const text = typeof content === "string" ? content : content.find((part) => part.type === "text")?.text;
      if (!text?.startsWith("<subagent_instructions>\n")) continue;
      if (text.startsWith(prefix)) return message;
      break;
    }
  }
  return prefix + message;
}
