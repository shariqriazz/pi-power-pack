/**
 * Transcript rendering for the takeover view: turns a SubagentSnapshot's
 * normalized transcript + live state into plain wrapped lines.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitizeTerminalText } from "../../../shared/tui-dashboard.ts";
import type { SubagentSnapshot, TranscriptItem } from "../domain.ts";

function renderUserText(theme: Theme, text: string, width: number, out: string[]) {
  const clean = sanitizeTerminalText(text).trim();
  if (!clean) return;
  const wrapped = wrapTextWithAnsi(clean, Math.max(10, width - 2));
  for (let i = 0; i < wrapped.length; i++) {
    const prefix = i === 0 ? theme.fg("accent", "> ") : "  ";
    out.push(truncateToWidth(prefix + theme.fg("userMessageText", wrapped[i]), width));
  }
}

function renderThinking(theme: Theme, text: string, width: number, out: string[]) {
  const reasoning = sanitizeTerminalText(text).trim();
  if (!reasoning) return;
  const prefix = theme.fg("dim", "~ ");
  const wrapped = wrapTextWithAnsi(reasoning, Math.max(10, width - 2));
  for (let i = 0; i < wrapped.length; i++) {
    out.push(truncateToWidth((i === 0 ? prefix : "  ") + theme.fg("muted", theme.italic(wrapped[i])), width));
  }
}

function renderAssistantItem(
  theme: Theme,
  item: Extract<TranscriptItem, { kind: "assistant" }>,
  width: number,
  out: string[],
) {
  for (const part of item.parts) {
    if (part.type === "text") {
      const text = sanitizeTerminalText(part.text).trim();
      if (!text) continue;
      out.push(...wrapTextWithAnsi(text, width));
    } else if (part.type === "thinking") {
      renderThinking(theme, part.redacted ? "[redacted reasoning]" : part.text, width, out);
    } else if (part.type === "toolCall") {
      const preview = part.argsPreview ? sanitizeTerminalText(part.argsPreview) : "";
      const line =
        theme.fg("muted", "→ ") +
        theme.fg("toolTitle", part.name) +
        (preview && preview !== "{}" ? theme.fg("dim", ` ${preview}`) : "");
      out.push(truncateToWidth(line, width));
    }
  }
}

function renderToolResultItem(
  theme: Theme,
  item: Extract<TranscriptItem, { kind: "toolResult" }>,
  width: number,
  out: string[],
) {
  const firstLine =
    sanitizeTerminalText(item.outputPreview ?? "")
      .split("\n")
      .find((line) => line.trim()) ?? "";
  const label = item.isError ? theme.fg("error", "  error: ") : theme.fg("dim", "  output: ");
  out.push(truncateToWidth(label + theme.fg("dim", firstLine || "(no output)"), width));
}

/** Render one finalized transcript item; returns lines without trailing spacer. */
export function renderTranscriptItem(item: TranscriptItem, width: number, theme: Theme): string[] {
  const out: string[] = [];
  if (item.kind === "user") {
    renderUserText(theme, item.text, width, out);
  } else if (item.kind === "assistant") {
    renderAssistantItem(theme, item, width, out);
  } else {
    renderToolResultItem(theme, item, width, out);
  }
  return out;
}

/** Render only live streaming assistant text, active tools, and queued messages. */
export function buildLiveTranscriptLines(
  snap: SubagentSnapshot,
  width: number,
  theme: Theme,
  hasFinalized: boolean,
): string[] {
  const out: string[] = [];
  let hasPrior = hasFinalized;

  // Live streaming assistant buffers (cleared when the finalized message lands).
  if (snap.liveAssistant) {
    const { thinking, text } = snap.liveAssistant;
    const section: string[] = [];
    if (thinking.trim()) renderThinking(theme, thinking, width, section);
    if (text.trim()) section.push(...wrapTextWithAnsi(sanitizeTerminalText(text).trim(), width));
    if (section.length > 0) {
      if (hasPrior) out.push("");
      out.push(...section);
      hasPrior = true;
    }
  }

  // Live tool executions (present until the ToolEnd lands in the transcript).
  for (const tool of snap.liveTools) {
    if (hasPrior) out.push("");
    const marker = tool.done
      ? tool.isError
        ? theme.fg("error", "error")
        : theme.fg("success", "done")
      : theme.fg("warning", "running");
    let line = `${theme.fg("toolTitle", tool.name)} · ${marker}`;
    const preview = tool.outputPreview && sanitizeTerminalText(tool.outputPreview);
    if (preview) line += theme.fg("dim", ` · ${preview}`);
    out.push(truncateToWidth(line, width));
    hasPrior = true;
  }

  // Queued steering/follow-up messages: show them immediately so Enter
  // visibly acknowledges the user's input instead of appearing to do nothing.
  for (const message of snap.queued) {
    if (hasPrior) out.push("");
    const prefix = theme.fg("warning", `> [queued ${message.kind}] `);
    const wrapped = wrapTextWithAnsi(sanitizeTerminalText(message.text), Math.max(10, width - visibleWidth(prefix)));
    for (let i = 0; i < wrapped.length; i++) {
      out.push(
        truncateToWidth((i === 0 ? prefix : " ".repeat(visibleWidth(prefix))) + theme.fg("muted", wrapped[i]), width),
      );
    }
    hasPrior = true;
  }

  return out;
}

/** Render a subagent's conversation as plain lines, wrapped to `width`. */
export function buildTranscriptLines(snap: SubagentSnapshot, width: number, theme: Theme): string[] {
  const out: string[] = [];
  for (const item of snap.transcript) {
    const rendered = renderTranscriptItem(item, width, theme);
    if (rendered.length === 0) continue;
    if (out.length > 0) out.push("");
    out.push(...rendered);
  }
  out.push(...buildLiveTranscriptLines(snap, width, theme, out.length > 0));
  return out;
}
