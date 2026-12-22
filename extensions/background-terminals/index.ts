import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { formatSize } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { clearActivitySource, setActivitySource } from "../shared/activity-dock.ts";
import { ACTIVE_TERMINALS, publishSessionLines, sessionKeyOf } from "../shared/session-published.ts";
import { settlementDelivery } from "../shared/settlement-delivery.ts";
import { toolCallCard, toolResultCard } from "../shared/tool-card.ts";
import {
  clearFinished,
  dashboardRows,
  formatDurationMs,
  oneLine,
  sanitizeTerminalText,
  stateLabel,
} from "../shared/tui-dashboard.ts";
import { TerminalManager, MAX_RUNNING_TERMINALS } from "./src/manager.ts";
import { formatCompletion, formatReadResult, formatTerminal } from "./src/presentation.ts";
import { terminalElapsedMs, type TerminalReadResult, type TerminalSnapshot } from "./src/types.ts";
import { openTerminalDashboard } from "./src/ui.ts";

const resultKey = (id: string): string => `background-terminal:${id}`;

const ACTIVITY_SOURCE = "background-terminals";

function titleFrom(command: string, title?: string): string {
  const requested = oneLine(title ?? "").slice(0, 100);
  if (requested) return requested;
  return oneLine(command).slice(0, 100) || "terminal";
}

function resolveCwd(base: string, requested?: string): string {
  const cwd = path.resolve(base, requested ?? ".");
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`working_dir is not a directory: ${cwd}`);
  }
  return cwd;
}

export default function backgroundTerminals(pi: ExtensionAPI) {
  const deliverSettlement = settlementDelivery(pi);
  let manager: TerminalManager | undefined;
  let ui: ExtensionUIContext | undefined;
  let activityContext: ExtensionContext | undefined;
  let unsubscribe: (() => void) | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingResults = new Map<string, TerminalSnapshot>();
  const modelOwned = new Set<string>();
  const starting = new Set<string>();
  // Terminals started with hold: true; resolving releases the run once the result is queued.
  const holds = new Map<string, () => void>();
  // Stopped through bg_stop_terminal, /term stop, or /term UI: the caller already sees the final status.
  const stopping = new Set<string>();
  const stop = async (ids: string[]) => {
    for (const id of ids) stopping.add(id);
    try {
      return await getManager().kill(ids);
    } finally {
      for (const id of ids) {
        stopping.delete(id);
        consume(id);
      }
    }
  };
  const releaseHold = (id: string): void => {
    holds.get(id)?.();
    holds.delete(id);
  };

  const getManager = (): TerminalManager => {
    if (manager) return manager;
    manager = new TerminalManager();
    manager.setOnSettled((snapshot) => {
      try {
        settle(snapshot);
      } finally {
        releaseHold(snapshot.id);
      }
    });
    const settle = (snapshot: TerminalSnapshot): void => {
      if (stopping.has(snapshot.id)) {
        modelOwned.delete(snapshot.id);
        return;
      }
      if (!modelOwned.delete(snapshot.id)) {
        ui?.notify(
          `${snapshot.id} "${oneLine(snapshot.title)}" ${snapshot.status} (exit ${snapshot.exitCode ?? "?"})`,
          snapshot.status === "failed" ? "error" : "info",
        );
        return;
      }
      pendingResults.set(snapshot.id, snapshot);
      if (!starting.has(snapshot.id)) flushResult(snapshot.id);
    };
    unsubscribe = manager.view.subscribe(scheduleStatusUpdate);
    updateStatus();
    return manager;
  };

  // The model saw this terminal's end through a tool, so its result must not arrive again later.
  const consume = (id: string): void => {
    pendingResults.delete(id);
    deliverSettlement.withdraw(resultKey(id));
  };

  function scheduleStatusUpdate(): void {
    if (statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      updateStatus();
    }, 150);
    statusTimer.unref?.();
  }

  function updateStatus(): void {
    if (!activityContext || !manager) return;
    const terminals = manager.list();
    setActivitySource(
      activityContext,
      ACTIVITY_SOURCE,
      terminals
        .filter((terminal) => terminal.status === "running")
        .map((terminal) => {
          const latest = sanitizeTerminalText(manager!.tail(terminal.id, 4_096)).split("\n").filter(Boolean).at(-1);
          return {
            id: terminal.id,
            label: "Terminal",
            title: terminal.title,
            detail: `${formatDurationMs(terminalElapsedMs(terminal))}${latest ? ` · ${oneLine(latest)}` : ""}`,
            state: "active" as const,
            priority: 50,
          };
        }),
    );
  }

  function flushResult(id: string): void {
    const snapshot = pendingResults.get(id);
    if (!snapshot) return;
    pendingResults.delete(id);
    deliverSettlement(
      {
        customType: "background-terminal-result",
        content: formatCompletion(snapshot),
        display: true,
        details: {
          id: snapshot.id,
          title: snapshot.title,
          status: snapshot.status,
          exitCode: snapshot.exitCode,
        },
      },
      resultKey(snapshot.id),
    );
  }

  let unpublishTerminals: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    // Smart Compaction records this session's running terminals; keyed by session so an
    // in-process subagent's terminals never replace or clear the parent's list.
    unpublishTerminals?.();
    unpublishTerminals = publishSessionLines(ACTIVE_TERMINALS, sessionKeyOf(ctx), () =>
      (manager?.list() ?? [])
        .filter((s) => s.status === "running")
        .map((s) => `${s.id}: "${oneLine(s.title)}" (pid ${s.pid})`),
    );
    if (ctx.hasUI) {
      ui = ctx.ui;
      activityContext = ctx;
      updateStatus();
    }
  });

  pi.on("session_shutdown", async () => {
    unpublishTerminals?.();
    unpublishTerminals = undefined;
    pendingResults.clear();
    modelOwned.clear();
    starting.clear();
    for (const id of [...holds.keys()]) releaseHold(id);
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    if (activityContext) clearActivitySource(activityContext, ACTIVITY_SOURCE);
    activityContext = undefined;
    ui = undefined;
    const closing = manager;
    manager = undefined;
    await closing?.dispose();
  });

  pi.registerTool({
    name: "bg_start_terminal",
    label: "Start Background Terminal",
    description:
      "Run a shell command in a background pseudo-terminal (PTY) and return its terminal id. " +
      "The process keeps running while you work; when it exits, its final output arrives as a new message that starts your next turn. " +
      `At most ${MAX_RUNNING_TERMINALS} terminals run at once, and all of them stop when the session ends.`,
    promptSnippet: "Run a long or interactive command in a background PTY.",
    promptGuidelines: [
      "Use bg_start_terminal for any command that may take more than about a minute or whose duration you cannot predict, including servers, watchers, builds, tests, installs, downloads, and scripts that process many files or call models in a loop, and for interactive commands. Use bash only for short commands whose output you need now; if bash would need a timeout over 60 seconds, use bg_start_terminal instead.",
      "After bg_start_terminal, continue independent work or end the turn. When the terminal's result message arrives, continue the task from it instead of polling with bg_read_terminal or bg_list_terminals.",
    ],
    exposure: "model-only",
    parameters: Type.Object({
      command: Type.String({ minLength: 1, maxLength: 32_000, description: "Shell command." }),
      title: Type.Optional(Type.String({ maxLength: 100, description: "Short name; defaults to the command." })),
      working_dir: Type.Optional(Type.String({ description: "Directory, relative to the workspace or absolute." })),
      wait_ms: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 5_000, description: "Wait for startup output; default 300." }),
      ),
      hold: Type.Optional(
        Type.Boolean({
          description: "Keep the run open until the command exits and handle its result first. Finite jobs only.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const command = params.command.trim();
      if (!command) throw new Error("command must not be empty.");
      const terminal = getManager().start({
        command,
        title: titleFrom(command, params.title),
        cwd: resolveCwd(ctx.cwd, params.working_dir),
        disablePager: true,
      });
      modelOwned.add(terminal.id);
      starting.add(terminal.id);
      if (params.hold)
        deliverSettlement.hold(resultKey(terminal.id), new Promise<void>((resolve) => holds.set(terminal.id, resolve)));
      let result: TerminalReadResult;
      try {
        result = await getManager().read(terminal.id, {
          cursor: 0,
          waitMs: params.wait_ms ?? 300,
          signal,
        });
      } catch (error) {
        starting.delete(terminal.id);
        // stop() marks the terminal as stopped by the caller, so its exit is not announced as a
        // user terminal; the hold is released even if the kill itself fails.
        await stop([terminal.id]).catch(() => undefined);
        modelOwned.delete(terminal.id);
        releaseHold(terminal.id);
        throw error;
      }
      starting.delete(terminal.id);
      if (result.snapshot.status !== "running") consume(terminal.id);
      else flushResult(terminal.id);
      let text = `Started background terminal ${terminal.id} "${oneLine(terminal.title)}" (pid ${terminal.pid}). Use cursor ${result.cursor} for incremental reads.`;
      if (result.text || result.snapshot.status !== "running") {
        text += `\n\n${formatReadResult(result)}`;
      }
      return {
        content: [{ type: "text", text }],
        details: {
          id: terminal.id,
          pid: terminal.pid,
          status: result.snapshot.status,
          cursor: result.cursor,
          logPath: terminal.output.spillPath,
        },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("terminal"))} ${theme.fg("accent", oneLine(args.title ?? args.command))}\n${theme.fg("dim", `$ ${oneLine(args.command)}`)}`,
        0,
        0,
      );
    },
    renderResult(result, { isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Starting PTY…"), 0, 0);
      const details = result.details as { id?: string; pid?: number; status?: string } | undefined;
      return new Text(
        `${stateLabel(theme, details?.status === "running" ? "active" : "success", details?.status ?? "started")} ${theme.fg("muted", `${details?.id ?? "?"} · pid ${details?.pid ?? "?"} · /term to inspect`)}`,
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "bg_read_terminal",
    label: "Read Background Terminal",
    description:
      "Read a background terminal's output since a cursor; omit the cursor for the retained tail. " +
      "Use it when the user asks for progress or the process is waiting for input. Completion output arrives on its own.",
    // Read-only, so codemode scripts may call it to filter large logs.
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: 'Terminal id, such as "term-1".' }),
      cursor: Type.Optional(Type.Integer({ minimum: 0, description: "Cursor from the previous terminal result." })),
      wait_ms: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 10_000, description: "Wait for new output; default 0." }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const result = await getManager().read(params.id, {
        cursor: params.cursor,
        waitMs: params.wait_ms,
        signal,
      });
      // This read shows the end of the output and the final status.
      if (result.snapshot.status !== "running") consume(params.id);
      return {
        content: [{ type: "text", text: formatReadResult(result) }],
        details: {
          id: params.id,
          status: result.snapshot.status,
          cursor: result.cursor,
          exitCode: result.snapshot.exitCode,
          omittedBytes: result.omittedBytes,
          logPath: result.snapshot.output.spillPath,
        },
      };
    },
    renderCall(args, theme) {
      return new Text(toolCallCard(theme, "terminal read", args.id, `cursor ${args.cursor ?? "tail"}`), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Reading terminal…"), 0, 0);
      const details = result.details as
        { id?: string; status?: string; cursor?: number; omittedBytes?: number } | undefined;
      const state = details?.status === "failed" ? "error" : details?.status === "running" ? "active" : "success";
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          state,
          details?.id ?? "terminal",
          `${details?.status ?? "unknown"} · cursor ${details?.cursor ?? "?"}${details?.omittedBytes ? ` · ${formatSize(details.omittedBytes)} omitted` : ""}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "bg_write_terminal",
    label: "Write Background Terminal",
    description:
      "Send input to a running background terminal and return the output it produces. Enter is appended unless press_enter is false; " +
      "send \\u0003 with press_enter=false for Ctrl+C. Use bg_stop_terminal to end the process.",
    exposure: "model-only",
    parameters: Type.Object({
      id: Type.String({ description: "Terminal id." }),
      input: Type.String({ maxLength: 65_536, description: "Text or control characters." }),
      press_enter: Type.Optional(Type.Boolean({ description: "Default true." })),
      cursor: Type.Optional(Type.Integer({ minimum: 0, description: "Cursor from the previous terminal result." })),
      wait_ms: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 5_000, description: "Wait for output; default 250." }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const current = getManager().get(params.id);
      if (!current) throw new Error(`Unknown background terminal "${params.id}".`);
      const cursor = params.cursor ?? current.output.cursor;
      const writtenAt = current.output.totalBytes;
      const input = params.press_enter === false ? params.input : `${params.input}\r`;
      const waitMs = params.wait_ms ?? 250;
      const quiescenceMs = 50;
      const deadline = Date.now() + waitMs;
      getManager().write(params.id, input);
      // Wait for a response to this input, even when older output is still unread before the cursor,
      // then allow a brief quiescence gap so REPL replies arriving after kernel echo stay in the same turn.
      const first = await getManager().read(params.id, { cursor: writtenAt, waitMs, signal });
      if (waitMs > 0 && first.snapshot.status === "running") {
        let seen = first.cursor;
        while (Date.now() < deadline) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const next = await getManager().read(params.id, {
            cursor: seen,
            waitMs: Math.min(quiescenceMs, remaining),
            signal,
          });
          if (next.snapshot.status !== "running" || next.cursor === seen) break;
          seen = next.cursor;
        }
      }
      const result = await getManager().read(params.id, { cursor, signal });
      // The model saw how the process ended, so its result must not arrive again later.
      if (result.snapshot.status !== "running") consume(params.id);
      return {
        content: [{ type: "text", text: formatReadResult(result) }],
        details: {
          id: params.id,
          status: result.snapshot.status,
          cursor: result.cursor,
          exitCode: result.snapshot.exitCode,
        },
      };
    },
    renderCall(args, theme) {
      const input =
        args.input === "\u0003"
          ? "Ctrl+C"
          : `${Array.from(args.input ?? "").length} chars${args.press_enter === false ? "" : " + Enter"}`;
      return new Text(toolCallCard(theme, "terminal input", args.id, input), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Sending terminal input…"), 0, 0);
      const details = result.details as { id?: string; status?: string; cursor?: number } | undefined;
      const state = details?.status === "failed" ? "error" : details?.status === "running" ? "active" : "success";
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          state,
          details?.id ?? "terminal",
          `${details?.status ?? "unknown"} · cursor ${details?.cursor ?? "?"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "bg_list_terminals",
    label: "List Background Terminals",
    description: "List background terminals with id, status, pid, elapsed time, and working directory.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({}),
    async execute() {
      const terminals = getManager().list();
      return {
        content: [
          {
            type: "text",
            text: terminals.length ? terminals.map(formatTerminal).join("\n") : "No background terminals.",
          },
        ],
        details: {
          terminals: terminals.map((terminal) => ({
            id: terminal.id,
            title: terminal.title,
            status: terminal.status,
            pid: terminal.pid,
          })),
        },
      };
    },
    renderCall(_args, theme) {
      return new Text(toolCallCard(theme, "terminals", "list managed PTYs"), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as { terminals?: Array<{ status?: string }> } | undefined;
      const terminals = details?.terminals ?? [];
      const running = terminals.filter((terminal) => terminal.status === "running").length;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          running ? "active" : "muted",
          "terminals",
          `${terminals.length} tracked · ${running} running`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "bg_stop_terminal",
    label: "Stop Background Terminals",
    description: "Stop background terminals by id (SIGTERM, then SIGKILL) and return their final status.",
    exposure: "model-only",
    annotations: { destructiveHint: true, openWorldHint: false },
    parameters: Type.Object({
      ids: Type.Array(Type.String(), { minItems: 1, maxItems: 32 }),
    }),
    async execute(_toolCallId, params) {
      const terminals = await stop(params.ids);
      return {
        content: [
          {
            type: "text",
            text: terminals
              .map(
                (terminal) =>
                  `${terminal.id} "${oneLine(terminal.title)}" is ${terminal.status} (exit ${terminal.exitCode ?? "?"}).`,
              )
              .join("\n"),
          },
        ],
        details: {
          terminals: terminals.map((terminal) => ({
            id: terminal.id,
            status: terminal.status,
            exitCode: terminal.exitCode,
          })),
        },
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          "terminal stop",
          `${args.ids?.length ?? 0} terminal${args.ids?.length === 1 ? "" : "s"}`,
          (args.ids ?? []).join(", "),
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Stopping terminals…"), 0, 0);
      const details = result.details as { terminals?: Array<{ status?: string }> } | undefined;
      const terminals = details?.terminals ?? [];
      const failed = terminals.some((terminal) => terminal.status === "failed");
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          failed ? "error" : "success",
          "terminals stopped",
          `${terminals.length} terminal${terminals.length === 1 ? "" : "s"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerMessageRenderer("background-terminal-result", (message, { expanded }, theme) => {
    const details = (message.details ?? {}) as { id?: string; title?: string; status?: string; exitCode?: number };
    const state = details.status === "done" ? "success" : details.status === "killed" ? "muted" : "error";
    const header = `${stateLabel(theme, state, details.status ?? "settled")} ${theme.fg("accent", theme.bold(`${details.id ?? "?"} · ${oneLine(details.title ?? "terminal")}`))}${theme.fg("muted", ` · exit ${details.exitCode ?? "?"}`)}`;
    const body = sanitizeTerminalText(typeof message.content === "string" ? message.content : "")
      .split("\n")
      .slice(1)
      .join("\n")
      .trim();
    const bodyLines = body ? body.split("\n") : [];
    if (expanded) {
      return new Text([header, ...bodyLines.map((line) => theme.fg("toolOutput", line))].join("\n"), 0, 0);
    }
    const preview = bodyLines.slice(0, 8);
    return new Text(
      [
        header,
        ...preview.map((line) => theme.fg("toolOutput", line)),
        ...(bodyLines.length > 8 ? [theme.fg("dim", "… ctrl+o to expand")] : []),
      ].join("\n"),
      0,
      0,
    );
  });

  const openCommand = async (ctx: ExtensionCommandContext) => {
    const terminals = dashboardRows(getManager().list());
    if (ctx.mode !== "tui") {
      if (ctx.hasUI)
        ctx.ui.notify(terminals.length ? terminals.map(formatTerminal).join("\n") : "No background terminals.", "info");
      return;
    }
    if (terminals.length === 0) {
      ctx.ui.notify("No background terminals to display.", "info");
      return;
    }
    const view = getManager().view;
    await openTerminalDashboard(ctx, {
      ...view,
      requestKill: (id) => {
        void stop([id]).catch(() => undefined);
      },
    });
  };

  pi.registerCommand("term", {
    description: "Start, stop, list, inspect, or clear finished background terminals",
    getArgumentCompletions: (prefix) => {
      const values = ["start", "stop", "list", "clear"];
      const filtered = values.filter((value) => value.startsWith(prefix.trim()));
      return filtered.length ? filtered.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "clear") {
        ctx.ui.notify(`Cleared ${clearFinished(getManager().list())} finished terminals from the dashboard.`, "info");
        return;
      }
      if (trimmed === "start" || trimmed.startsWith("start ")) {
        const command = trimmed.slice("start".length).trim();
        if (!command) {
          ctx.ui.notify("Usage: /term start <command>", "error");
          return;
        }
        try {
          const terminal = getManager().start({
            command,
            title: titleFrom(command),
            cwd: ctx.cwd,
          });
          ctx.ui.notify(`Started ${terminal.id} "${terminal.title}" · use /term to inspect`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (trimmed === "stop" || trimmed.startsWith("stop ")) {
        const ids = [
          ...new Set(
            trimmed
              .slice("stop".length)
              .split(/[\s,]+/)
              .filter(Boolean),
          ),
        ];
        if (ids.length === 0) {
          ctx.ui.notify("Usage: /term stop <id> [id…]", "error");
          return;
        }
        try {
          const stopped = await stop(ids);
          ctx.ui.notify(stopped.map((terminal) => `${terminal.id}: ${terminal.status}`).join(" · "), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (trimmed && trimmed !== "list") {
        ctx.ui.notify("Use /term, /term list, /term clear, /term start <command>, or /term stop <id>.", "error");
        return;
      }
      await openCommand(ctx);
    },
  });
  pi.registerCommand("ps", {
    description: "Open the background terminal control center",
    handler: async (_args, ctx) => openCommand(ctx),
  });
}
