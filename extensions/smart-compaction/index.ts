import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { openModelPicker } from "../shared/model-picker.ts";
import {
  compactionThresholdTokens,
  loadSmartCompactionConfig,
  maxRequestBytesForModel,
  saveSmartCompactionConfig,
  type SmartCompactionConfig,
} from "./config.ts";
import { captureRequests } from "./cached.ts";
import { measureMessages, omitOldestImages, resolveCompactionModel, runSmartCompaction } from "./engine.ts";
import { DEFAULT_MAX_USER_MESSAGE_TOKENS } from "./user-messages.ts";

const STATUS_KEY = "smart-compaction";

// Pi's default keepRecentTokens: once the estimate grows this far past a
// compaction that could not get under the limit, Pi has new history to summarize.
const REARM_AFTER_TOKENS = 20_000;

// Longer than a compaction normally takes, including retries; runs waiting on one start after this regardless.
const HOLD_RUNS_LIMIT_MS = 30 * 60 * 1000;

// How long a requested compaction may wait for the agent to stop before new runs are no longer stopped for it.
const WAIT_TO_COMPACT_LIMIT_MS = 10 * 60 * 1000;

export interface SmartCompactionExtensionOptions {
  configFile?: string;
}

export function createSmartCompactionExtension(options: SmartCompactionExtensionOptions = {}) {
  return (pi: ExtensionAPI) => {
    let config: SmartCompactionConfig = loadSmartCompactionConfig(options.configFile);
    let ui: ExtensionUIContext | undefined;

    const updateStatus = () => {
      if (!ui) return;
      if (!config.enabled || config.model === "inherit") {
        ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const modelLabel = config.model.split("/").pop() ?? config.model;
      ui.setStatus(STATUS_KEY, `compact: ${modelLabel}`);
    };

    let lastCompactionSummary: string | undefined;

    pi.on("session_start", (_event, ctx) => {
      ui = ctx.ui;
      stuckAtTokens = undefined;
      compactedSinceLastRequest = false;
      lastCompactionSummary = undefined;
      updateStatus();
    });

    const requests = captureRequests(pi, { observeContext: false });

    // Compacting stops the agent, and Pi starts a new run for any message that
    // asks for a turn (a background terminal's result, a subagent's report, any
    // extension message). Once Pi has started compacting, such runs wait here
    // until it ends, so they continue from the compacted conversation instead of
    // racing it; prompts that arrive meanwhile queue behind the waiting run.
    // Pi first waits for the agent to go idle, so a run must never be held
    // before then: that wait would never end. A run that starts during that
    // wait, after this extension asked for a compaction, is stopped before its
    // first request instead (see the context hook); its message is already saved.
    let compactionRequestedAt: number | undefined;
    // Runs stopped while waiting; their messages are saved and answered once the agent resumes.
    let runsStoppedWhileWaiting = 0;
    // Monotonic token so a superseded compaction's callbacks cannot clear a newer compaction's state.
    let compactionToken = 0;
    const waitingToCompact = () =>
      compactionRequestedAt !== undefined && Date.now() - compactionRequestedAt < WAIT_TO_COMPACT_LIMIT_MS;
    let compactionInProgress: { done: Promise<void>; finish: () => void } | undefined;
    const holdRuns = () => {
      if (compactionInProgress) return;
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      compactionInProgress = {
        done,
        finish: () => {
          compactionInProgress = undefined;
          finish();
        },
      };
    };
    const releaseRuns = () => compactionInProgress?.finish();
    pi.on("before_agent_start", async () => {
      const pending = compactionInProgress;
      if (!pending) return;
      // A safety bound in case a compaction never reports its end.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HOLD_RUNS_LIMIT_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    });
    pi.on("session_compact_failed", () => {
      if (thresholdCompactionPending) compactedSinceLastRequest = true;
      compactionRequestedAt = undefined;
      thresholdCompactionPending = false;
      releaseRuns();
    });

    pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
      // Pi emits this only once the agent is idle and compaction has begun.
      compactionRequestedAt = undefined;
      holdRuns();
      if (!config.enabled) {
        return undefined;
      }

      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, "compacting…");
      try {
        const compaction = await runSmartCompaction({
          event,
          ctx,
          config,
          tools: () => pi.getAllTools(),
          ...(ctx.sessionManager?.getSessionId
            ? { cached: { request: requests.last(), sessionId: ctx.sessionManager.getSessionId() } }
            : {}),
          sessionThinkingLevel: pi.getThinkingLevel?.(),
        });
        return { compaction };
      } catch (error) {
        releaseRuns();
        if (event.signal.aborted) {
          return { cancel: true };
        }
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui?.notify(`Smart Compaction failed: ${message}. Compaction cancelled to protect context.`, "error");
        // Fail-Closed: Return cancel: true so Pi aborts compaction and preserves all conversation context
        // rather than silently falling back to Pi's generic compactor.
        return { cancel: true };
      } finally {
        updateStatus();
      }
    });

    // Set by every compaction, Pi's own included; read by the threshold hooks.
    let compactedSinceLastRequest = false;
    // Estimated tokens when a compaction could not bring the context under the
    // limit; the threshold waits until enough new history exists to summarize.
    let stuckAtTokens: number | undefined;

    const resetThresholdState = () => {
      stuckAtTokens = undefined;
      compactedSinceLastRequest = false;
      requests.forget();
    };
    pi.on("session_tree", () => {
      resetThresholdState();
      lastCompactionSummary = undefined;
    });
    pi.on("model_select", resetThresholdState);

    pi.on("session_compact", (event, ctx) => {
      releaseRuns();
      thresholdCompactionPending = false;
      compactedSinceLastRequest = true;
      // The conversation the captured request repeated has just been replaced.
      requests.forget();
      if (event.fromExtension) {
        const details = event.compactionEntry.details as Record<string, unknown> | undefined;
        if (details?.customCompactor === "smart-compaction") {
          const model = String(details.resolvedModel ?? details.model ?? "session model");
          const sourceCharacters = Number(details.sourceCharacters ?? 0);
          const serializedCharacters = Number(details.serializedCharacters ?? 0);
          const durationMs = Number(details.durationMs ?? 0);
          const structuredMessages = Number(details.structuredMessages ?? 0);
          const chunkCount = Number(details.chunkCount ?? 0);
          const cached = details.cachedRequest as
            { used?: boolean; cacheReadTokens?: number; inputTokens?: number; reason?: string } | undefined;
          const cachedInput = (cached?.cacheReadTokens ?? 0) + (cached?.inputTokens ?? 0);
          const cacheHitPct =
            cached?.used && cachedInput > 0
              ? `${Math.round(((cached.cacheReadTokens ?? 0) / cachedInput) * 100)}% read from cache`
              : undefined;
          const pathParts: string[] = [];
          if (cached?.used) {
            pathParts.push(`cached conversation${cacheHitPct ? ` (${cacheHitPct})` : ""}`);
          } else {
            pathParts.push(structuredMessages > 0 ? "structured tail" : "text transcript");
            if (chunkCount > 1) pathParts.push(`${chunkCount} stretches`);
            if (cached?.reason) pathParts.push(`cache skipped: ${cached.reason}`);
          }
          lastCompactionSummary = `${model} via ${pathParts.join("; ")}`;

          const reduction = cached?.used
            ? ` · cached conversation${cacheHitPct ? `, ${cacheHitPct}` : ""}`
            : sourceCharacters > 0 && serializedCharacters > 0
              ? ` · input ${Math.max(0, Math.round((1 - serializedCharacters / sourceCharacters) * 100))}% smaller`
              : "";
          const duration = durationMs > 0 ? ` · ${(durationMs / 1000).toFixed(1)}s` : "";
          ctx.ui?.notify(`Smart Compaction completed (${model})${reduction}${duration}`, "info");
        }
      }
    });

    pi.on("input", (event, ctx) => {
      const text = event.text.trim();
      if (text === "/compact" || text.startsWith("/compact ")) {
        const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
        // Resume work this compaction interrupted, and answer messages that arrived
        // meanwhile; an idle /compact with nothing arriving stays idle.
        const token = ++compactionToken;
        const interrupted = ctx.isIdle?.() === false;
        runsStoppedWhileWaiting = 0;
        compactionRequestedAt = Date.now();
        ctx.compact({
          ...(customInstructions ? { customInstructions } : {}),
          onComplete: () => {
            if (token !== compactionToken) return;
            compactionRequestedAt = undefined;
            thresholdCompactionPending = false;
            releaseRuns();
            const resume = interrupted || runsStoppedWhileWaiting > 0;
            runsStoppedWhileWaiting = 0;
            if (resume) pi.sendUserMessage("Continue.", { deliverAs: "followUp" });
          },
          onError: (error) => {
            if (token !== compactionToken) return;
            compactionRequestedAt = undefined;
            thresholdCompactionPending = false;
            releaseRuns();
            const stopped = runsStoppedWhileWaiting > 0;
            runsStoppedWhileWaiting = 0;
            // Do not auto-continue on user abort or failed-closed compaction;
            // resume only when Pi had nothing left to compact.
            if ((interrupted || stopped) && /nothing to compact|already compacted/i.test(error?.message ?? "")) {
              pi.sendUserMessage("Continue.", { deliverAs: "followUp" });
            }
          },
        });
        return { action: "handled" };
      }
      return { action: "continue" };
    });

    // Smart Compaction's optional threshold policy is an upper-bound safeguard.
    // Token-only checks run in `context` without JSON serialization; when a
    // byte ceiling applies to the active model, evaluation runs in
    // `context_with_system` strictly after `context` handlers such as
    // `webp-images` and `task-list` have finalized message payloads.
    // ctx.compact() aborts the active run synchronously, before the hook
    // returns, so the over-threshold request is cancelled rather than sent.
    let thresholdCompactionPending = false;
    const evaluateThresholds = (
      messages: readonly Parameters<typeof measureMessages>[0][number][],
      ctx: ExtensionContext,
      byteCeiling: number | undefined,
    ): { compacting?: true; trimmed?: ReturnType<typeof omitOldestImages> } | undefined => {
      const size = measureMessages(messages, { includeBytes: byteCeiling !== undefined });
      const usage = ctx.getContextUsage();
      const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
      const threshold = compactionThresholdTokens(config, contextWindow);
      const tokens = Math.max(usage?.tokens ?? 0, size.tokens);
      const overTokens = threshold !== undefined && tokens >= threshold;
      const overBytes = byteCeiling !== undefined && size.bytes > byteCeiling;
      const justCompacted = compactedSinceLastRequest;
      compactedSinceLastRequest = false;
      if (!overTokens && !overBytes) {
        stuckAtTokens = undefined;
        return undefined;
      }
      if (justCompacted && stuckAtTokens === undefined) {
        stuckAtTokens = size.tokens;
        const measured = overBytes ? `${size.bytes.toLocaleString()} bytes` : `${tokens.toLocaleString()} tokens`;
        ctx.ui?.notify(
          `Context is still over the Smart Compaction threshold after compacting (${measured})${overBytes ? "; the oldest images are left out of requests while it is" : ""}.`,
          "warning",
        );
      }
      if (stuckAtTokens !== undefined && size.tokens < stuckAtTokens + REARM_AFTER_TOKENS) {
        // Recent images can exceed the byte ceiling while counting for little
        // in Pi's token estimate, so they survive compaction; this request
        // leaves out the oldest of them instead.
        const trimmed = overBytes && byteCeiling !== undefined ? omitOldestImages(messages, byteCeiling) : undefined;
        return trimmed ? { trimmed } : undefined;
      }
      stuckAtTokens = undefined;

      const token = ++compactionToken;
      thresholdCompactionPending = true;
      runsStoppedWhileWaiting = 0;
      compactionRequestedAt = Date.now();
      try {
        ctx.compact({
          onComplete: () => {
            if (token !== compactionToken) return;
            runsStoppedWhileWaiting = 0;
            compactionRequestedAt = undefined;
            releaseRuns();
            thresholdCompactionPending = false;
            pi.sendUserMessage("Continue.", { deliverAs: "followUp" });
          },
          onError: (error) => {
            if (token !== compactionToken) return;
            compactionRequestedAt = undefined;
            releaseRuns();
            thresholdCompactionPending = false;
            // Retrying on every request would abort each one; the next request
            // is treated like one right after a compaction that did not help.
            compactedSinceLastRequest = true;
            // When Pi had nothing to summarize, the aborted run resumes, as it does
            // when runs were stopped while waiting so their messages get answered.
            const stopped = runsStoppedWhileWaiting > 0;
            runsStoppedWhileWaiting = 0;
            if (stopped || /nothing to compact|already compacted/i.test(error?.message ?? "")) {
              pi.sendUserMessage("Continue.", { deliverAs: "followUp" });
            }
          },
        });
      } catch {
        // A synchronous rejection leaves no onError callback; avoid retrying on every step.
        compactionRequestedAt = undefined;
        thresholdCompactionPending = false;
        compactedSinceLastRequest = true;
        runsStoppedWhileWaiting = 0;
        releaseRuns();
        return undefined;
      }
      return { compacting: true };
    };

    pi.on("context", (event, ctx) => {
      if (waitingToCompact()) {
        // A run started while Pi waits for the agent to stop before compacting.
        runsStoppedWhileWaiting++;
        ctx.abort();
        return;
      }
      if (!config.enabled || thresholdCompactionPending) return;
      const byteCeiling = maxRequestBytesForModel(config, ctx.model?.provider, ctx.model?.id);
      // When a byte ceiling applies, defer to `context_with_system` so post-`context`
      // expansions (e.g. WebP -> PNG/JPEG) are measured before enforcing limits.
      if (byteCeiling !== undefined) return;
      evaluateThresholds(event.messages ?? [], ctx, undefined);
    });

    pi.on("context_with_system", (event, ctx) => {
      const allMessages = event.messages ?? [];
      if (waitingToCompact()) {
        requests.observe(undefined);
        return;
      }
      const byteCeiling = maxRequestBytesForModel(config, ctx.model?.provider, ctx.model?.id);
      if (!config.enabled || thresholdCompactionPending || byteCeiling === undefined) {
        requests.observe(allMessages);
        return;
      }
      const visibleMessages = allMessages.filter((message) => message.role !== "system");
      const outcome = evaluateThresholds(visibleMessages, ctx, byteCeiling);
      if (outcome?.compacting) {
        requests.observe(undefined);
        return;
      }
      if (outcome?.trimmed) {
        let visibleIndex = 0;
        const nextMessages = allMessages.map((message) =>
          message.role === "system" ? message : outcome.trimmed![visibleIndex++]!,
        );
        requests.observe(nextMessages);
        return { messages: nextMessages };
      }
      requests.observe(allMessages);
      return;
    });

    pi.registerCommand("compaction-model", {
      description: "Select or view the model used for smart context compaction (default: inherit).",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const requested = args.trim();

        if (requested) {
          if (requested === "inherit") {
            config.model = "inherit";
            saveSmartCompactionConfig(config, options.configFile);
            updateStatus();
            cmdCtx.ui.notify("Compaction model set to: inherit (active session model)", "info");
            return;
          }

          // Strict validation against available models in registry
          const available = cmdCtx.modelRegistry.getAvailable();
          const match = available.find((m) => m.id === requested || `${m.provider}/${m.id}` === requested);

          if (!match) {
            cmdCtx.ui.notify(
              `Model "${requested}" not found in available models. Run /compaction-model without arguments to select from active providers.`,
              "error",
            );
            return;
          }

          config.model = `${match.provider}/${match.id}`;
          saveSmartCompactionConfig(config, options.configFile);
          updateStatus();
          cmdCtx.ui.notify(`Compaction model set to: ${config.model}`, "info");
          return;
        }

        // The custom picker is a TUI component; RPC clients get a plain selector.
        if (cmdCtx.mode === "rpc" && cmdCtx.hasUI) {
          const choices = ["inherit", ...cmdCtx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`)];
          const selected = await cmdCtx.ui.select(`Compaction model (current: ${config.model})`, choices);
          if (!selected) return;
          config.model = selected;
          saveSmartCompactionConfig(config, options.configFile);
          updateStatus();
          cmdCtx.ui.notify(`Compaction model set to: ${config.model}`, "info");
          return;
        }

        if (cmdCtx.mode === "tui") {
          const selected = await openModelPicker(cmdCtx as never, {
            title: `Compaction Model (current: ${config.model})`,
            currentModel: config.model,
            extraChoices: [
              {
                id: "inherit",
                label: "inherit",
                description: `Use active session model (${cmdCtx.model ? `${cmdCtx.model.provider}/${cmdCtx.model.id}` : "none"})`,
              },
            ],
          });

          if (!selected) return;

          config.model = selected;
          saveSmartCompactionConfig(config, options.configFile);
          updateStatus();
          cmdCtx.ui.notify(`Compaction model set to: ${config.model}`, "info");
          return;
        }

        cmdCtx.ui.notify(
          `Compaction model: ${config.model}. Usage: /compaction-model [inherit|<provider/model>]`,
          "info",
        );
      },
    });

    pi.registerCommand("smart-compaction", {
      description: "Manage smart context compaction settings (enable/disable/status).",
      handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
        const sub = args.trim().toLowerCase();
        if (sub === "enable" || sub === "on") {
          config.enabled = true;
          saveSmartCompactionConfig(config, options.configFile);
          updateStatus();
          cmdCtx.ui.notify("Smart Compaction enabled.", "info");
          return;
        }
        if (sub === "disable" || sub === "off") {
          config.enabled = false;
          saveSmartCompactionConfig(config, options.configFile);
          updateStatus();
          cmdCtx.ui.notify("Smart Compaction disabled (using default compactor).", "info");
          return;
        }

        const [setting, value] = sub.split(/\s+/, 2);
        if (setting === "threshold" && ["percent", "hard", "hybrid"].includes(value)) {
          config.thresholdMode = value as SmartCompactionConfig["thresholdMode"];
          saveSmartCompactionConfig(config, options.configFile);
          cmdCtx.ui.notify(`Compaction threshold mode set to: ${value}`, "info");
          return;
        }
        if (setting === "percent") {
          const percent = Number(value);
          if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
            cmdCtx.ui.notify("Usage: /smart-compaction percent <1-100>", "warning");
            return;
          }
          config.thresholdPercent = percent;
          saveSmartCompactionConfig(config, options.configFile);
          cmdCtx.ui.notify(`Compaction percentage set to: ${percent}%`, "info");
          return;
        }
        if (setting === "max-bytes") {
          const rawParts = args.trim().split(/\s+/);
          const pattern = rawParts.length > 2 ? rawParts.slice(2).join(" ").trim() : "";
          if (pattern) {
            const rules = { ...(config.maxRequestBytesByModel ?? {}) };
            const normalizedPattern = pattern.toLowerCase();
            for (const existingKey of Object.keys(rules)) {
              if (existingKey.toLowerCase() === normalizedPattern) delete rules[existingKey];
            }
            if (value === "off") {
              rules[pattern] = null;
            } else {
              const bytes = Number(value?.replaceAll(",", ""));
              if (!Number.isFinite(bytes) || bytes <= 0) {
                cmdCtx.ui.notify("Usage: /smart-compaction max-bytes <bytes|off> [provider/model-pattern]", "warning");
                return;
              }
              rules[pattern] = Math.floor(bytes);
            }
            config.maxRequestBytesByModel = rules;
            saveSmartCompactionConfig(config, options.configFile);
            cmdCtx.ui.notify(
              `Request byte ceiling for ${pattern}: ${value === "off" ? "off" : `${Number(value?.replaceAll(",", "")).toLocaleString()} bytes`}`,
              "info",
            );
            return;
          }
          if (value === "off") {
            config.maxRequestBytes = undefined;
          } else {
            const bytes = Number(value?.replaceAll(",", ""));
            if (!Number.isFinite(bytes) || bytes <= 0) {
              cmdCtx.ui.notify("Usage: /smart-compaction max-bytes <bytes|off> [provider/model-pattern]", "warning");
              return;
            }
            config.maxRequestBytes = Math.floor(bytes);
          }
          saveSmartCompactionConfig(config, options.configFile);
          cmdCtx.ui.notify(
            `Request byte ceiling: ${config.maxRequestBytes === undefined ? "off" : `${config.maxRequestBytes.toLocaleString()} bytes`}`,
            "info",
          );
          return;
        }
        if (setting === "hard-limit") {
          const tokens = Number(value?.replaceAll(",", ""));
          if (!Number.isFinite(tokens) || tokens <= 0) {
            cmdCtx.ui.notify("Usage: /smart-compaction hard-limit <tokens>", "warning");
            return;
          }
          config.hardLimitTokens = Math.floor(tokens);
          saveSmartCompactionConfig(config, options.configFile);
          cmdCtx.ui.notify(`Compaction hard limit set to: ${config.hardLimitTokens.toLocaleString()} tokens`, "info");
          return;
        }
        if (setting === "user-messages") {
          if (value === "off" || value === "0") {
            config.maxUserMessageTokens = 0;
          } else {
            const tokens = Number(value?.replaceAll(",", ""));
            if (!Number.isFinite(tokens) || tokens < 0) {
              cmdCtx.ui.notify("Usage: /smart-compaction user-messages <tokens|off>", "warning");
              return;
            }
            config.maxUserMessageTokens = Math.floor(tokens);
          }
          saveSmartCompactionConfig(config, options.configFile);
          cmdCtx.ui.notify(
            `Carried user messages: ${config.maxUserMessageTokens === 0 ? "off" : `${config.maxUserMessageTokens.toLocaleString()} tokens`}`,
            "info",
          );
          return;
        }

        let resolvedInfo = "inherit";
        let resolvedModelObj: { provider: string; id: string } | undefined;
        try {
          const { model, isFallback, fallbackReason } = resolveCompactionModel(cmdCtx, config.model);
          resolvedModelObj = model;
          resolvedInfo = `${model.provider}/${model.id}`;
          if (isFallback) {
            resolvedInfo += ` (FALLBACK: ${fallbackReason})`;
          }
        } catch {
          resolvedInfo = "unresolved";
        }

        const currentThinkingDesc =
          config.thinkingLevel === "inherit"
            ? `inherit (${cmdCtx.thinkingLevel ?? "session default"})`
            : (config.thinkingLevel ?? "inherit");
        const maxTokensDesc =
          typeof config.maxSummaryTokens === "number"
            ? `${config.maxSummaryTokens} tokens (custom override)`
            : "dynamic (full model capacity)";
        const thresholdMode = config.thresholdMode ?? "hybrid";
        const thresholdDesc =
          thresholdMode === "percent"
            ? `${config.thresholdPercent ?? 95}%`
            : thresholdMode === "hard"
              ? `${(config.hardLimitTokens ?? 400_000).toLocaleString()} tokens`
              : `earliest of ${config.thresholdPercent ?? 95}% or ${(config.hardLimitTokens ?? 400_000).toLocaleString()} tokens`;

        const formatByteLimit = (limit: number | undefined) =>
          limit === undefined ? "off" : `${limit.toLocaleString()} bytes`;
        const effectiveCeilings: string[] = [];
        if (cmdCtx.model) {
          const activeCeiling = maxRequestBytesForModel(config, cmdCtx.model.provider, cmdCtx.model.id);
          effectiveCeilings.push(
            `active (${cmdCtx.model.provider}/${cmdCtx.model.id}): ${formatByteLimit(activeCeiling)}`,
          );
        }
        if (
          resolvedModelObj &&
          (!cmdCtx.model ||
            resolvedModelObj.provider !== cmdCtx.model.provider ||
            resolvedModelObj.id !== cmdCtx.model.id)
        ) {
          const compactionCeiling = maxRequestBytesForModel(config, resolvedModelObj.provider, resolvedModelObj.id);
          effectiveCeilings.push(
            `compaction (${resolvedModelObj.provider}/${resolvedModelObj.id}): ${formatByteLimit(compactionCeiling)}`,
          );
        }

        const status = [
          `Smart Compaction: ${config.enabled ? "ENABLED" : "DISABLED"}`,
          `Configured Model: ${config.model}`,
          `Resolved Model: ${resolvedInfo}`,
          `Thinking Level: ${currentThinkingDesc}`,
          `Summary Token Ceiling: ${maxTokensDesc}`,
          `Threshold: ${thresholdMode} (${thresholdDesc})`,
          `Carried User Messages: ${(config.maxUserMessageTokens ?? DEFAULT_MAX_USER_MESSAGE_TOKENS) === 0 ? "off" : `${(config.maxUserMessageTokens ?? DEFAULT_MAX_USER_MESSAGE_TOKENS).toLocaleString()} tokens`}`,
          `Request Byte Ceiling: ${config.maxRequestBytes === undefined ? "off" : `${config.maxRequestBytes.toLocaleString()} bytes`}${
            config.maxRequestBytesByModel && Object.keys(config.maxRequestBytesByModel).length > 0
              ? `; per-model: ${Object.entries(config.maxRequestBytesByModel)
                  .map(
                    ([key, value]) =>
                      `${key}=${typeof value === "number" && value > 0 ? value.toLocaleString() : "off"}`,
                  )
                  .join(", ")}`
              : ""
          }`,
          ...(effectiveCeilings.length > 0 ? [`Effective Byte Ceiling: ${effectiveCeilings.join("; ")}`] : []),
          `Last Compaction: ${lastCompactionSummary ?? "none in this session"}`,
          "",
          "Commands:",
          "  /smart-compaction enable | disable",
          "  /smart-compaction threshold percent | hard | hybrid",
          "  /smart-compaction percent <1-100>",
          "  /smart-compaction hard-limit <tokens>",
          "  /smart-compaction user-messages <tokens|off>",
          "  /smart-compaction max-bytes <bytes|off> [provider/model-pattern]",
          "  /compaction-model [inherit | <provider/model>]",
        ].join("\n");

        cmdCtx.ui.notify(status, "info");
      },
    });
  };
}

export default createSmartCompactionExtension();
