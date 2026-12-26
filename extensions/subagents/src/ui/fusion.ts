import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { openModelPicker } from "../../../shared/model-picker.ts";
import { oneLine } from "../../../shared/tui-dashboard.ts";
import {
  FUSION_STRATEGIES,
  loadSubagentConfig,
  resolveProfile,
  type FusionStrategy,
  type SubagentConfig,
} from "../config.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../domain.ts";

export function samePair(ctx: ExtensionContext, config: SubagentConfig, thinking: string) {
  if (!config.fusion || !ctx.model) return false;
  const sidekick = resolveProfile(config, { agentType: "sidekick" });
  return (
    (!sidekick.model ||
      sidekick.model === ctx.model.id ||
      sidekick.model === `${ctx.model.provider}/${ctx.model.id}`) &&
    (!sidekick.thinking || sidekick.thinking === thinking)
  );
}

/** Count actual branch usage. A zero price may mean the provider has no cost data. */
export function fusionUsage(branch: SessionEntry[]) {
  const sidekicks = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== "pi-subagent-record") continue;
    const record = entry.data as { id?: string; agentType?: string } | undefined;
    if (record?.id && record.agentType === "sidekick") sidekicks.add(record.id);
  }
  const totals = new Map<string, { tokens: number; cost: number; missing: boolean }>();
  for (const entry of branch) {
    const lead = entry.type === "message" && entry.message.role === "assistant" ? entry.message.usage : undefined;
    const child = entry.type === "usage" && entry.kind === "subagent" ? entry : undefined;
    const usage = lead ?? child?.usage;
    if (!usage) continue;
    const role = lead ? "Lead" : sidekicks.has(child?.note?.split(" ")[0] ?? "") ? "Sidekick" : "Other children";
    const total = totals.get(role) ?? { tokens: 0, cost: 0, missing: false };
    total.tokens += usage.totalTokens;
    if (usage.cost.total > 0) total.cost += usage.cost.total;
    else if (usage.totalTokens > 0) total.missing = true;
    totals.set(role, total);
  }
  return (
    [...totals]
      .map(([role, t]) => {
        const costText =
          t.cost > 0
            ? `$${t.cost.toFixed(4)}${t.missing ? " (partial)" : ""}`
            : t.missing
              ? "cost unavailable"
              : `$${t.cost.toFixed(4)}`;
        return `${role}: ${t.tokens.toLocaleString("en-US")} tokens · ${costText}`;
      })
      .join("\n") || "No recorded usage on this branch."
  );
}

export function createFusionControls(pi: ExtensionAPI) {
  let enabled: boolean | undefined;
  let strategy: FusionStrategy | undefined;
  let tiers: SubagentConfig["tiers"] = {};
  const config = (ctx: ExtensionContext, resumable = false) =>
    loadSubagentConfig(ctx.cwd, ctx.isProjectTrusted(), {
      fusion: enabled,
      fusionStrategy: strategy,
      tiers,
      resumable,
    });
  const reset = () => {
    enabled = undefined;
    strategy = undefined;
    tiers = {};
  };
  const refresh = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const current = config(ctx);
    const sidekick = current.fusion ? resolveProfile(current, { agentType: "sidekick" }) : undefined;
    const label = sidekick?.model ?? ctx.model?.id ?? "lead";
    ctx.ui.setStatus(
      "fusion",
      current.fusion
        ? `Fusion (${current.fusionStrategy}) · ${oneLine(label).split("/").at(-1)?.slice(0, 30)} · ${sidekick?.thinking ?? pi.getThinkingLevel()}`
        : undefined,
    );
  };
  const summary = (ctx: ExtensionContext) => {
    const current = config(ctx);
    const preview = loadSubagentConfig(ctx.cwd, ctx.isProjectTrusted(), {
      fusion: true,
      fusionStrategy: strategy,
      tiers,
    });
    const lead = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "parent";
    const effort = pi.getThinkingLevel();
    const sidekick = resolveProfile(preview, { agentType: "sidekick" });
    const light = preview.tiers.light;
    return [
      `Fusion ${current.fusion ? "on" : "off"} · strategy: ${preview.fusionStrategy} · ${enabled === undefined && strategy === undefined ? "configured default" : "this session"}`,
      `Lead: ${lead} · ${effort} (/model)`,
      `Sidekick: ${sidekick.model ?? lead} · ${sidekick.thinking ?? effort}`,
      `Light tier: ${light?.model ?? lead} · ${light?.thinking ?? effort}`,
      ...(preview.fusionStrategy === "delegate" && samePair(ctx, preview, effort)
        ? ["Same model and effort: default handoffs run directly on the lead."]
        : []),
    ].join("\n");
  };
  pi.on("session_start", (_event, ctx) => {
    reset();
    refresh(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    reset();
    if (ctx.hasUI) ctx.ui.setStatus("fusion", undefined);
  });
  pi.on("model_select", (_event, ctx) => refresh(ctx));
  pi.on("thinking_level_select", (_event, ctx) => refresh(ctx));
  const actions = ["on", "off", "cascade", "delegate", "strategy", "medium", "light", "usage", "reset", "status"];
  pi.registerCommand("fusion", {
    description: "Manage Fusion for this session, choose strategy or child models, or inspect usage",
    getArgumentCompletions: (prefix) =>
      actions.filter((x) => x.startsWith(prefix.trim())).map((value) => ({ value, label: value })),
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      let action = args.trim();
      if (!action) {
        const menuActions = ["on", "off", "strategy", "medium", "light", "usage", "reset"];
        const options = [
          "Enable for this session",
          "Disable for this session",
          "Choose strategy (cascade / delegate)",
          "Choose medium model and effort",
          "Choose light model and effort",
          "View branch usage",
          "Reset session overrides",
        ];
        const selected = await ctx.ui.select(summary(ctx), options);
        if (!selected) return;
        action = menuActions[options.indexOf(selected)]!;
      }
      if (action === "usage") return ctx.ui.notify(fusionUsage(ctx.sessionManager.getBranch()), "info");
      if (action === "on" || action === "off") enabled = action === "on";
      else if (action === "cascade" || action === "delegate") strategy = action;
      else if (action === "strategy" || action.startsWith("strategy ")) {
        const requested = action.slice("strategy".length).trim();
        if (requested) {
          if (!FUSION_STRATEGIES.includes(requested as FusionStrategy)) {
            return ctx.ui.notify(`Use /fusion strategy ${FUSION_STRATEGIES.join(" | ")}`, "error");
          }
          strategy = requested as FusionStrategy;
        } else {
          const picked = await ctx.ui.select("Fusion strategy · this session", [
            "cascade — lead builds in warm context; sidekick for parallel/stuck; bounded reviewer",
            "delegate — hand settled implementation to sidekick; best when lanes are cheaper",
          ]);
          if (!picked) return;
          strategy = picked.startsWith("delegate") ? "delegate" : "cascade";
        }
      } else if (action === "reset") reset();
      else if (action === "medium" || action === "light") {
        const model = await openModelPicker(ctx, {
          title: `Fusion ${action} tier · this session`,
          currentModel: tiers[action]?.model ?? config(ctx).tiers[action]?.model ?? "inherit",
          extraChoices: [{ id: "inherit", label: "Inherit lead model" }],
        });
        if (!model) return;
        const thinking = await ctx.ui.select("Thinking effort", ["inherit", ...REASONING_EFFORTS]);
        if (!thinking) return;
        tiers[action] = {
          model: model === "inherit" ? undefined : model,
          thinking: thinking === "inherit" ? undefined : (thinking as ReasoningEffort),
        };
      } else if (action !== "status") return ctx.ui.notify(`Use /fusion ${actions.join(" | ")}`, "error");
      refresh(ctx);
      const active = config(ctx);
      ctx.ui.notify(
        summary(ctx),
        active.fusionStrategy === "delegate" && samePair(ctx, active, pi.getThinkingLevel()) ? "warning" : "info",
      );
    },
  });
  return { config, refresh, summary };
}
