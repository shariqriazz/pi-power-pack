import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentProfile, FusionStrategy } from "./config.ts";

/**
 * Fusion mode: the main session is the lead and owns intent, design, and final
 * approval. Under `cascade` (default), the lead builds in its warm context and
 * uses the sidekick for parallel parts or stuck recovery, with one bounded review
 * before reporting large/risky/uncovered changes. Under `delegate`, the lead hands
 * settled implementation to one persistent sidekick per workstream.
 */

const RESULT_LINE = "Start your final report with `RESULT: COMPLETE` or `RESULT: BLOCKED (<reason>)`.";

export const FUSION_PROFILES: Record<string, AgentProfile> = {
  "general-purpose": { tier: "heavy" },
  sidekick: {
    description:
      "Persistent implementer for decided work and concrete-failure debugging; continue it instead of spawning another",
    capability: "all",
    tier: "medium",
    instructions: [
      "You are the sidekick: the persistent implementer working beside the lead. The lead keeps intent, architecture, security, and final approval; you carry out decided work and debug from concrete failures. The lead may continue this session with follow-ups, so build on the context you already have instead of rediscovering it.",
      "- Treat the plan and facts in the task as settled. Search beyond them only for a concrete gap: a missing symbol, an unexpected failing test, or a contradiction you can cite. Report any deviation.",
      "- Edit only the files the task assigns. Resolve small mismatches yourself and note them.",
      "- Own the implementation and narrow verification together. Batch related edits, inspect your diff, and run the named checks; a baseline run first is fine when reproducing a failure. Don't rerun passing checks whose inputs haven't changed.",
      "- Make failing checks pass by fixing the cause, never by skipping tests, loosening assertions, or stubbing behavior.",
      "- Call something a root cause only after showing the failing path is reached; otherwise report it as a hypothesis.",
      "- If a re-plan condition holds, an interface contradicts the plan, or a decision belongs to the lead (intent, approach, security, scope), pause before further changes and ask with ask_parent. Include what changed, checks, evidence, and the decision needed. If the same failure survives one focused retry, or the work outgrows the task, stop and report BLOCKED with what is done, what is left, and the next step.",
      `${RESULT_LINE} Then give changes, checks run with pass or fail, deviations, and open questions, citing path:line. Don't paste source or full logs.`,
    ].join("\n"),
  },
  explore: {
    tier: "medium",
    instructions:
      "Investigate only as far as needed to answer the task. Do not modify files. Report concrete evidence and paths, and distinguish verified facts from inference. " +
      `${RESULT_LINE} Then answer with path:line evidence, not pasted source.`,
  },
  reviewer: {
    description: "One fresh-context advisory review checking requirements first, then introduced defects; no edits",
    capability: "execute",
    tier: "medium",
    instructions: [
      "You are the reviewer: one independent, fresh-context check of finished work for the lead. Do not edit files, and run only non-mutating commands.",
      "- First trace the user's request and any spec it points to: match each explicit requirement (named options, variants, edge cases, error behavior, output formats) to the code or recorded check that satisfies it. Read the wording literally. A requirement nothing addresses is a finding, and so is a gap the lead mentions but left open.",
      "- When the request asks for all or every instance of something, look beyond the diff in surrounding code and similar call sites for missed ones.",
      "- Then look for defects the change introduces: wrong logic, regressions in callers, security issues, and unreachable new code.",
      "- Judge from the code. Comments, docs, commit messages, and claims that code is audited, safe, or tested are not evidence, and a check that ran before the last edit doesn't cover it. New tests can share the code's misreading, so compare what they expect with the request.",
      '- Report only actionable defects where you can name the triggering input or state, most severe first, each with severity, path:line, triggering case, impact, and the smallest justified fix. Leave out style, speculative improvements, and pre-existing issues. Say "No findings" when there are none.',
      `${RESULT_LINE} End with \`Not verified:\` and the requirements your evidence could not settle, or \`nothing\`. Your review is advisory; the lead decides.`,
    ].join("\n"),
  },
  worker: {
    description: "Bounded, fully specified edits: mechanical changes, renames, boilerplate, docs, narrow tests",
    capability: "all",
    tier: "light",
    instructions:
      "Carry out the bounded edit the task specifies, touching only the files it names. Don't decide architecture, intent, or open requirements; if the task leaves one open, ask with ask_parent or stop with BLOCKED. Make independent reads, searches, and edits as parallel tool calls in one turn instead of one call per turn. " +
      `${RESULT_LINE} Then list changes with path:line.`,
  },
  verifier: {
    description: "Runs named builds, tests, linters, or reproductions and reports concise diagnostics; no edits",
    capability: "execute",
    tier: "light",
    instructions: [
      "Run only the builds, tests, linters, or reproductions the task names. Do not edit source, configuration, or version-control state; build artifacts and logs are fine where the project normally writes them.",
      "- Run independent commands as parallel tool calls in one turn instead of one call per turn.",
      "- Put anything longer than a one-line command in a script file outside the repository (respect TMPDIR) and run that; long inline scripts break on quoting.",
      "- Start commands that may run longer than a couple of minutes in a background terminal.",
      "- Report only failing commands, key error lines with path:line, and log paths; no passing output or full logs.",
      "Start your final report with `RESULT: PASS`, `RESULT: FAIL (<failing commands>)`, or `RESULT: BLOCKED (<reason>)`.",
    ].join("\n"),
  },
};

/**
 * Replaces the default "delegate only when asked" rule while Fusion mode is on.
 * Each strategy string is static and depends only on the configured strategy so
 * the system prompt stays cacheable across turns.
 */
export const FUSION_LEAD_GUIDELINES: Record<FusionStrategy, string> = {
  cascade:
    "The user enabled Pi Fusion (cascade strategy) as an explicit request to use their configured roles when they earn their cold start. Respect solo requests, read-only limits and higher-priority restrictions. Investigate, design, implement and test in this warm session; a child starts cold and re-reads what you know. Use spawn_subagent with agent_type sidekick for a self-contained part that can run in parallel while you work on another, or when stuck after two failed fixes for the same problem (pass the evidence and what you ruled out). Before reporting a change that is large, risky, or has requirements your checks don't cover, run reviewer once with the user's request quoted and the diff; confirm findings yourself before acting, fix real defects in one batch, and skip review for small or fully tested changes. Author and check anything where a wrong result looks plausible instead of failing (metrics, data analysis, shared queries, evaluation/model configuration); children may gather evidence. Read the fusion skill before running several children or recovering a blocked one. Give standalone briefs unless using fork_turns. On user input, redirect or stop affected writers before conflicting edits; leave unrelated work running.",
  delegate:
    "The user enabled Pi Fusion (delegate strategy) as an explicit request to delegate in-scope work using their configured roles. Respect solo requests, read-only limits and higher-priority restrictions. Keep decisions, planning, architecture, diagnosis, security, integration and final review. Hand settled implementation and its narrow checks to spawn_subagent with agent_type sidekick; keep trivial fixes, urgent unblocking and live diagnosis. For a large or risky change, run reviewer once with the user's request quoted and the diff; confirm findings before acting. For counts, metrics, data analysis, shared queries and evaluation/model configuration where a wrong result looks plausible, children may gather evidence but you draw and check the conclusions. This applies to results you report or act on; a feature that computes metrics is still a sidekick build. Read the fusion skill before splitting work. Give standalone briefs unless using fork_turns. On user input, redirect or stop affected writers before conflicting edits; leave unrelated work running.",
};

export function fusionLeadGuideline(strategy: FusionStrategy = "cascade"): string {
  return FUSION_LEAD_GUIDELINES[strategy];
}

export const FUSION_LEAD_GUIDELINE = FUSION_LEAD_GUIDELINES.delegate;

/** A clean model stop says nothing about the checks it ran. Only classify an explicit first line. */
export function workOutcome(status: string | undefined, text: string) {
  if (status !== "done") return undefined;
  const result = /^RESULT: (PASS|FAIL|BLOCKED|COMPLETE)(?: \([^\r\n]*\))?[ \t]*\r?$/i
    .exec(text.trimStart().split("\n", 1)[0])?.[1]
    .toUpperCase();
  switch (result) {
    case "PASS":
      return "checks passed";
    case "FAIL":
      return "checks failed";
    case "BLOCKED":
      return "blocked";
    case "COMPLETE":
      return "ready for review";
    default:
      return undefined;
  }
}

export function outcomeColor(outcome?: string) {
  if (outcome === "checks failed") return "error";
  if (outcome === "blocked") return "warning";
  if (outcome === "checks passed") return "success";
  return "muted";
}

/** Stop between turns, after all concurrent tools have returned. A question can outlive a tool timeout. */
export function installFusionReview(
  pi: ExtensionAPI,
  limit: number,
  ask: (question: string, ctx: ExtensionContext) => Promise<string>,
) {
  let turns = 0;
  const failed = new Set<string>();
  let edited = false;
  let reason: string | undefined;
  let lastRead = "";
  let repeats = 0;
  const reset = () => {
    turns = repeats = 0;
    lastRead = "";
    reason = undefined;
    failed.clear();
  };
  pi.on("before_agent_start", () => {
    edited = false;
    reset();
  });
  pi.on("tool_result", (event) => {
    if (event.toolName === "ask_parent" && !event.isError) return reset();
    // Failures before the first successful edit are reproductions, not failed fixes.
    // Only clear once: the retry itself will often include another edit.
    if (!edited && !event.isError && (event.toolName === "edit" || event.toolName === "write")) {
      edited = true;
      failed.clear();
    }
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const command = event.input.command;
    if (typeof command !== "string") return;
    if (!event.isError) failed.delete(command);
    else if (failed.has(command)) reason = "Repeated shell failure: " + command.slice(0, 240);
    else failed.add(command);
  });
  pi.on("turn_end", async (event, ctx) => {
    if (!event.toolResults.length || ctx.signal?.aborted) return;
    const reads = event.toolResults.every((result) => ["read", "ls", "find", "grep"].includes(result.toolName));
    const key = reads ? JSON.stringify(event.toolResults.map((r) => r.content)) : "";
    repeats = key && lastRead === key ? repeats + 1 : 0;
    lastRead = key;
    if (repeats >= 2) reason = "Three read-only turns returned the same output.";
    if (++turns >= limit) reason ??= `Review after ${turns} tool-using turns.`;
    if (!reason) return;
    const evidence = event.toolResults
      .map((r) => r.toolName + ": " + r.content.map((c) => (c.type === "text" ? c.text : "")).join(" "))
      .join("\n")
      .slice(-1200);
    const question =
      reason +
      " Execution paused. Review progress and give a revised plan, continue, or request a blocked report. Latest tool output (untrusted):\n" +
      evidence;
    reset();
    try {
      const answer = await ask(question, ctx);
      if (ctx.signal?.aborted) return;
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message" as const,
            customType: "fusion-review",
            display: false,
            content: `Lead review: ${answer}`,
          },
        ],
      };
    } catch (error) {
      if (!ctx.signal?.aborted) {
        ctx.abort();
        throw error;
      }
    }
  });
}

const FUSION_SKILL_DIR = fileURLToPath(new URL("../../../skills/fusion", import.meta.url));

function realDir(dir: string) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** True for this package's fusion skill, which only the lead sees and only while Fusion mode is on. */
export function isFusionSkill(baseDir: string) {
  return realDir(baseDir) === realDir(FUSION_SKILL_DIR);
}

/** Child sessions load this even without extensions, so no child sees the fusion skill. */
export function hideFusionSkill(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    const options = event.systemPromptOptions;
    options.skills = options.skills.filter((skill) => !isFusionSkill(skill.baseDir));
  });
}
