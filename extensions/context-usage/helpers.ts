// Internal helpers for Context Usage: ANSI stripping, JSON boundary guards,
// config loading, compact number formatting, terminal styling, and Pi TUI container detection.

import { CONFIG_DIR_NAME, getAgentDir, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Matches one OSC sequence (hyperlink/title). Excludes ESC so ST-terminated sequences stay bounded. */
export const OSC_SEQUENCE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Strip CSI (colors/cursor) and OSC (hyperlink/title) escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(OSC_SEQUENCE, "");
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function positiveNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
  return filePath;
}

/** Read JSON config through a domain parser; undefined on absence or any parse error. */
export function readJsonConfig<T>(filePath: string, parse: (value: unknown) => T): T | undefined {
  try {
    const expanded = expandHomePath(filePath);
    if (!existsSync(expanded)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(expanded, "utf8"));
    return parse(parsed);
  } catch {
    return undefined;
  }
}

/** Standard lookup order: user file first, project file second (later overrides). */
export function configPaths(name: string, cwd: string): string[] {
  return [join(getAgentDir(), `${name}.json`), join(cwd, CONFIG_DIR_NAME, `${name}.json`)];
}

export function compactCount(value: number): string {
  if (!Number.isFinite(value)) return "?";
  const rounded = Math.round(value);
  if (Math.abs(rounded) >= 999_950) return `${(rounded / 1_000_000).toFixed(1)}M`;
  return `${(rounded / 1000).toFixed(1)}k`;
}

export const GLYPH = {
  section: "\u25b8", // ▸
} as const;

export const SEP = " \u00b7 "; // ·
export const ELLIPSIS = "\u2026"; // …

export type Tone = "text" | "muted" | "dim" | "success" | "warning" | "error" | "running" | "accent";

const THEME_ROLE: Partial<Record<Tone, ThemeColor>> = {
  text: "text",
  muted: "muted",
  dim: "dim",
  success: "success",
  warning: "warning",
  error: "error",
  accent: "accent",
};

const RAW: Record<Tone, string> = {
  text: "",
  muted: "\x1b[90m",
  dim: "\x1b[90m",
  success: "\x1b[32m",
  warning: "\x1b[33m",
  error: "\x1b[31m",
  running: "\x1b[34m",
  accent: "",
};

export function ink(theme: Theme | undefined, tone: Tone, text: string): string {
  if (text.length === 0) return text;
  const role = THEME_ROLE[tone];
  if (theme && role) {
    try {
      return theme.fg(role, text);
    } catch {
      // Fall through to raw ANSI fallback.
    }
  }
  const open = RAW[tone];
  return open ? `${open}${text}\x1b[0m` : text;
}

function bold(theme: Theme | undefined, text: string): string {
  try {
    return theme?.bold ? theme.bold(text) : text;
  } catch {
    return text;
  }
}

export function panelHeader(
  theme: Theme | undefined,
  name: string,
  options: { modes?: readonly string[]; active?: string; hint?: string } = {},
): string[] {
  const brand = ink(theme, "accent", bold(theme, `[${name}]`));
  const pips =
    options.modes && options.active
      ? ` ${options.modes
          .map((mode) => (mode === options.active ? ink(theme, "accent", bold(theme, mode)) : ink(theme, "dim", mode)))
          .join(ink(theme, "dim", " → "))}`
      : "";
  const lines = ["", `${brand}${pips}`];
  if (options.hint) lines.push(`  ${ink(theme, "dim", options.hint)}`);
  return lines;
}

export interface ContainerLike {
  children: unknown[];
  addChild?: (child: unknown) => void;
}

/** Depth-first search for the container whose direct children satisfy `predicate`. */
export function findContainerBy(
  node: unknown,
  predicate: (children: unknown[]) => boolean,
  seen = new Set<unknown>(),
): ContainerLike | undefined {
  if (!node || typeof node !== "object" || seen.has(node)) return undefined;
  seen.add(node);
  const children = (node as { children?: unknown[] }).children;
  if (Array.isArray(children)) {
    if (predicate(children)) return node as unknown as ContainerLike;
    for (const child of children) {
      const found = findContainerBy(child, predicate, seen);
      if (found) return found;
    }
  }
  return undefined;
}

export const RESOURCE_HEADER_RE = /^\s*\[(Context|Skills|Prompts|Extensions|Themes)\]/m;

/** A single startup resource section: a leaf component whose render carries a [Section] header. */
export function isResourceRow(component: unknown): boolean {
  const c = component as { render?: (width: number) => string[]; children?: unknown };
  if (!c || typeof c.render !== "function" || Array.isArray(c.children)) return false;
  try {
    return RESOURCE_HEADER_RE.test(stripAnsi(c.render(200).join("\n")));
  } catch {
    return false;
  }
}
