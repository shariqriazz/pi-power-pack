/**
 * Pi-only subagents behind one manager and one canonical tool surface.
 * In-process and process-runtime Pi child sessions inherit local tools/config,
 * deliver results asynchronously, and can be inspected or taken over through
 * the `/subagents` dashboard.
 */

import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getMarkdownTheme,
  SessionManager,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "../shared/string-enum.ts";
import { clearActivitySource, setActivitySource } from "../shared/activity-dock.ts";
import { settlementDelivery } from "../shared/settlement-delivery.ts";
import { toolCallCard, toolResultCard } from "../shared/tool-card.ts";
import { isChildResourceLoad, resolveStandaloneChildProjectTrust } from "./src/child-session.ts";
import { clearFinished, dashboardRows, oneLine, sanitizeTerminalText } from "../shared/tui-dashboard.ts";
import {
  formatElapsed,
  latestText,
  REASONING_EFFORTS,
  type PeerMessage,
  type SpawnTask,
  type SubagentOrigin,
  type SubagentSnapshot,
} from "./src/domain.ts";
import { formatContextUtilization } from "./src/context-utilization.ts";
import { piBackend } from "./src/backends/pi.ts";
import { createSubagentManager, type SubagentManagerShape } from "./src/manager.ts";
import {
  buildSubagentResultMessage,
  buildSubagentSpawnResult,
  SUBAGENT_CANCEL_PARAMETER_DESCRIPTIONS,
  SUBAGENT_CANCEL_TOOL_DESCRIPTION,
  SUBAGENT_CHECK_PARAMETER_DESCRIPTIONS,
  SUBAGENT_CHECK_TOOL_DESCRIPTION,
  SUBAGENT_LIST_TOOL_DESCRIPTION,
  SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS,
  SUBAGENT_SPAWN_PROMPT_GUIDELINES,
  SUBAGENT_SPAWN_PROMPT_SNIPPET,
  SUBAGENT_SPAWN_TOOL_DESCRIPTION,
  SUBAGENT_WAIT_PARAMETER_DESCRIPTIONS,
  SUBAGENT_WAIT_TOOL_DESCRIPTION,
  WORKTREE_ISOLATION_DESCRIPTION,
} from "./src/prompt.ts";
import {
  CAPABILITY_MODES,
  ISOLATION_MODES,
  loadConfigDocument,
  resolveProfile,
  saveConfigDocument,
  type CapabilityMode,
  type ConfigScope,
  type IsolationMode,
} from "./src/config.ts";
import { buildTaskPrompt, forkConversation, parseForkTurns } from "./src/context.ts";
import { fusionLeadGuideline, isFusionSkill, outcomeColor, workOutcome } from "./src/fusion.ts";
import { createHandoffs } from "./src/handoff.ts";
import { createFusionControls, samePair } from "./src/ui/fusion.ts";
import {
  applyAgentWorktree,
  createAgentWorktree,
  discardAgentWorktree,
  inspectAgentWorktree,
  integrateAgentWorktree,
  WORKTREE_ACTIONS,
  type WorktreeAction,
} from "./src/worktree.ts";

import { openPeerMessageViewer, openSubagentPicker, openSubagentTakeover } from "./src/ui/takeover.ts";
import {
  allocateSubagentId,
  currentOwner,
  loadSubagentCatalog,
  ownedByAnotherProcess,
  upsertSubagentCatalog,
  upsertSubagentCatalogBatch,
  type ArchivedSubagent,
} from "./src/catalog.ts";
import { CHILD_ENV } from "./src/child-bridge.ts";
import { publishSessionLines, RUNNING_SUBAGENTS, sessionKeyOf } from "../shared/session-published.ts";

const SUBAGENT_OUTPUT_MAX_BYTES = 24 * 1024;
const WAIT_OUTPUT_MAX_BYTES = 48 * 1024;
const WAIT_PER_AGENT_MAX_BYTES = 16 * 1024;
const SUBAGENT_RECORD_TYPE = "pi-subagent-record";
const SUBAGENT_PEER_MESSAGE_TYPE = "pi-subagent-peer-message";
const BTW_ENTRY_TYPE = "pi-subagent-btw-result";
const BTW_TITLE_MAX_LENGTH = 60;

interface BtwEntryData {
  id: string;
  title: string;
  status: SubagentSnapshot["status"];
  answer: string;
  errorText?: string;
}

interface WaitAgentDetails {
  pendingQuestions: string[];
  results: Array<{
    id: string;
    title: string;
    status: SubagentSnapshot["status"];
    outcome?: string;
  }>;
  pending: string[];
}

function waitAgentDetails(values: Partial<WaitAgentDetails> = {}): WaitAgentDetails {
  return {
    pendingQuestions: values.pendingQuestions ?? [],
    results: values.results ?? [],
    pending: values.pending ?? [],
  };
}

export function deriveBtwTitle(prompt: string): string {
  const firstLine =
    prompt
      .split("\n")
      .find((line) => line.trim())
      ?.trim()
      .replace(/\s+/g, " ") ?? "";
  if (!firstLine) return "by the way";
  const codePoints = [...firstLine];
  return codePoints.length <= BTW_TITLE_MAX_LENGTH
    ? firstLine
    : `${codePoints.slice(0, BTW_TITLE_MAX_LENGTH - 1).join("")}…`;
}

function describeSubagent(snap: SubagentSnapshot) {
  const details = [
    snap.meta.modelLabel ?? "?",
    formatContextUtilization(snap.usage),
    formatElapsed(snap),
    snap.cwd,
  ].filter(Boolean);
  return `${snap.id} [${snap.status}] "${snap.title}" (${details.join(", ")})`;
}

function truncatedOutput(snap: SubagentSnapshot, maxBytes = SUBAGENT_OUTPUT_MAX_BYTES): string {
  const output = snap.finalText || "(no output)";
  const truncation = truncateHead(output, {
    maxBytes: Math.min(maxBytes, DEFAULT_MAX_BYTES),
    maxLines: Math.min(600, DEFAULT_MAX_LINES),
  });
  let text = truncation.content;
  if (truncation.truncated) {
    text += `\n\n[Output truncated: ${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)} shown. Full transcript in session file: ${snap.meta.sessionFilePath ?? "?"}]`;
  }
  return text;
}

export default function (pi: ExtensionAPI) {
  // Child sessions (process or in-process) are managed by their parent and never manage children themselves.
  if (process.env[CHILD_ENV] === "1" || isChildResourceLoad()) return;
  const deliverSettlement = settlementDelivery(pi);
  const handoffs = createHandoffs(pi, deliverSettlement);
  const controls = createFusionControls(pi);
  let managerInstance: SubagentManagerShape | undefined;
  let ui: ExtensionUIContext | undefined;
  let activityContext: ExtensionContext | undefined;
  let unsubStatus: (() => void) | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const archived = new Map<string, ArchivedSubagent>();
  const peerHistory: PeerMessage[] = [];
  const pendingQuestions = new Map<
    string,
    {
      title: string;
      question: string;
      senderId: string;
      resolve: (reply: string) => void;
      reject: (error: Error) => void;
    }
  >();
  const pendingQuestionText = () =>
    [...pendingQuestions.entries()]
      .map(([id, pending]) => `- ${pending.title}: ${pending.question} (question_id: ${id})`)
      .join("\n");

  const parentBridge = (title: string, manager: SubagentManagerShape, senderId: string) => ({
    notify(message: string) {
      pi.sendMessage(
        {
          customType: "subagent-parent-message",
          content: `Pi subagent "${title}" sent an update:\n\n${message}`,
          display: true,
          details: { title, kind: "message" },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    },
    // A child that sees itself among its peers can mistake itself for a sibling and message itself.
    listPeers() {
      return manager.view
        .list()
        .filter((peer) => peer.id !== senderId)
        .map((peer) => ({
          id: peer.id,
          title: peer.title,
          status: peer.status,
        }));
    },
    async messagePeer(id: string, message: string) {
      if (id === senderId)
        throw new Error(`"${id}" is this agent ("${title}"); message a sibling from list_peers instead.`);
      const target = manager.view.get(id);
      if (!target) throw new Error(`Unknown peer agent "${id}".`);
      const base = {
        id: randomUUID(),
        sentAt: Date.now(),
        sender: title,
        senderId,
        targetId: id,
        targetTitle: target.title,
        message: message.trim(),
      } as const;
      try {
        await manager.send(id, `[Peer agent "${title}"] ${message.trim()}`);
        const record: PeerMessage = { ...base, status: "delivered" };
        manager.view.recordPeerMessage(record);
        peerHistory.push(record);
        if (peerHistory.length > 256) peerHistory.splice(0, peerHistory.length - 256);
        pi.appendEntry(SUBAGENT_PEER_MESSAGE_TYPE, record);
      } catch (error) {
        const record: PeerMessage = {
          ...base,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
        manager.view.recordPeerMessage(record);
        peerHistory.push(record);
        if (peerHistory.length > 256) peerHistory.splice(0, peerHistory.length - 256);
        pi.appendEntry(SUBAGENT_PEER_MESSAGE_TYPE, record);
        throw error;
      }
    },
    ask(question: string, signal?: AbortSignal) {
      const id = randomUUID();
      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Parent question aborted."));
          return;
        }
        const cleanup = () => signal?.removeEventListener("abort", onAbort);
        const onAbort = () => {
          pendingQuestions.delete(id);
          cleanup();
          if (![...pendingQuestions.values()].some((q) => q.senderId === senderId)) handoffs.answered(senderId);
          reject(new Error("Parent question aborted."));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        handoffs.question(senderId);
        pendingQuestions.set(id, {
          senderId,
          title,
          question,
          resolve: (reply) => {
            cleanup();
            resolve(reply);
          },
          reject: (error) => {
            cleanup();
            reject(error);
          },
        });
        pi.sendMessage(
          {
            customType: "subagent-parent-message",
            content:
              `Pi subagent "${title}" is blocked and asks:\n\n${question}\n\n` +
              `Reply with reply_subagent_question(question_id: "${id}", reply: "...").`,
            display: true,
            details: { title, kind: "question", questionId: id },
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      });
    },
  });

  let unpublishRunning: (() => void) | undefined;
  /** Create the manager once per session and wire the extension hooks. */
  const getManager = (): SubagentManagerShape => {
    if (managerInstance) return managerInstance;
    const manager = createSubagentManager(piBackend);
    manager.view.setOnRunning(persistSnapshots);
    manager.view.setOnSettled(onSettled);
    manager.view.setOnUsage((snap, records) => {
      // pi.appendUsage exists since Pi 1.8.0; older Pi versions simply go without the ledger.
      if (typeof pi.appendUsage !== "function") return;
      for (const record of records) {
        try {
          pi.appendUsage({
            kind: "subagent",
            provider: record.provider,
            model: record.model,
            usage: record.usage,
            note: `${snap.id} ${snap.title}`.slice(0, 120),
          });
        } catch {
          // A session that is closing must not break settlement.
        }
      }
    });
    for (const message of peerHistory) manager.view.recordPeerMessage(message);
    unsubStatus?.();
    unsubStatus = manager.view.subscribe(() => scheduleStatusUpdate(manager));
    updateStatus(manager);
    managerInstance = manager;
    return manager;
  };

  const toArchiveRecord = (snap: SubagentSnapshot): ArchivedSubagent | undefined => {
    const sessionFile = snap.meta.sessionFilePath;
    if (!sessionFile) return undefined;
    return {
      id: snap.id,
      title: snap.title,
      cwd: snap.cwd,
      status: snap.status,
      sessionFile,
      model: snap.meta.modelLabel,
      agentType: snap.meta.agentType,
      persona: snap.meta.persona,
      capability: snap.meta.capability,
      isolation: snap.meta.isolation,
      worktree: snap.meta.worktree,
      updatedAt: Date.now(),
      ...(snap.status === "running" ? currentOwner() : {}),
    };
  };

  const persistSnapshots = (snaps: ReadonlyArray<SubagentSnapshot>) => {
    const records: ArchivedSubagent[] = [];
    for (const snap of snaps) {
      const record = toArchiveRecord(snap);
      if (!record) continue;
      archived.set(record.id, record);
      records.push(record);
    }
    if (records.length === 0) return;
    upsertSubagentCatalogBatch(records);
    for (const record of records) pi.appendEntry(SUBAGENT_RECORD_TYPE, record);
  };

  const persistSnapshot = (snap: SubagentSnapshot) => persistSnapshots([snap]);

  /** The freshest record across processes, so ownership checks see other Pi sessions. */
  const latestRecord = (id: string) => {
    const shared = loadSubagentCatalog().get(id);
    const local = archived.get(id);
    if (!shared) return local;
    if (!local) return shared;
    return shared.updatedAt >= local.updatedAt ? shared : local;
  };

  interface SpawnOptions {
    message: string;
    taskName?: string;
    cwd?: string;
    model?: string;
    thinking?: (typeof REASONING_EFFORTS)[number];
    readonly?: boolean;
    agentType?: string;
    persona?: string;
    capability?: CapabilityMode;
    isolation?: IsolationMode;
    forkTurns?: string;
    resumeFrom?: string;
    origin?: SubagentOrigin;
  }

  interface PreparedSpawn {
    task?: SpawnTask;
    resumed?: SubagentSnapshot;
    cleanup(): Promise<void>;
  }

  const preparePiAgent = async (
    manager: SubagentManagerShape,
    ctx: ExtensionContext,
    options: SpawnOptions,
  ): Promise<PreparedSpawn> => {
    const config = controls.config(ctx, Boolean(options.resumeFrom));
    const liveSource = options.resumeFrom ? manager.view.get(options.resumeFrom) : undefined;
    if (liveSource?.status === "running") {
      throw new Error(`Cannot resume running subagent "${options.resumeFrom}"; use send_subagent_message instead.`);
    }
    if (liveSource && manager.view.isLiveSendable(liveSource.id)) {
      // A live session keeps the policy it was created with; silently accepting a
      // different one would misreport what the child can do.
      const overrides = [
        options.agentType !== undefined && "agent_type",
        options.persona !== undefined && "persona",
        (options.capability !== undefined || options.readonly) && "capability",
        options.isolation !== undefined && "isolation",
        options.model !== undefined && "model",
        options.thinking !== undefined && "thinking",
        options.cwd !== undefined && "cwd",
        options.forkTurns !== undefined && "fork_turns",
      ].filter(Boolean);
      if (overrides.length) {
        throw new Error(
          `Subagent "${liveSource.id}" is still loaded and keeps its existing settings; omit ${overrides.join(", ")} or spawn a new subagent.`,
        );
      }
      await manager.send(liveSource.id, options.message);
      return { resumed: manager.view.get(liveSource.id)!, cleanup: async () => {} };
    }
    const archivedSource = options.resumeFrom ? latestRecord(options.resumeFrom) : undefined;
    if (ownedByAnotherProcess(archivedSource)) {
      throw new Error(
        `Subagent "${options.resumeFrom}" is running in another Pi session; resume it there or wait until it finishes.`,
      );
    }
    const resumeSessionFile = archivedSource?.sessionFile;
    if (options.resumeFrom && (!resumeSessionFile || !fs.existsSync(resumeSessionFile))) {
      throw new Error(`Unknown or unavailable resumable subagent "${options.resumeFrom}".`);
    }
    // An archived child resumes with its stored policy and model unless explicitly overridden.
    const archivedModel = (() => {
      const stored = archivedSource?.model;
      if (!stored) return undefined;
      const slash = stored.indexOf("/");
      if (slash <= 0) return undefined;
      return ctx.modelRegistry.find(stored.slice(0, slash), stored.slice(slash + 1)) ? stored : undefined;
    })();
    const profile = resolveProfile(config, {
      agentType: options.agentType ?? archivedSource?.agentType,
      persona: options.persona ?? archivedSource?.persona,
      capability: options.readonly ? "read-only" : (options.capability ?? archivedSource?.capability),
      model: options.model ?? archivedModel,
      thinking: options.thinking,
      isolation: options.isolation ?? (archivedSource ? (archivedSource.worktree ? "worktree" : "none") : undefined),
    });
    const title = options.taskName?.trim().slice(0, 160) || archivedSource?.title || profile.agentType;
    // Validate before allocating a worktree so a bad value cannot leak one.
    const forkTurns = resumeSessionFile ? undefined : parseForkTurns(options.forkTurns);

    let cwd = path.resolve(ctx.cwd, options.cwd ?? ".");
    const resumedWorktree = profile.isolation === "worktree" ? archivedSource?.worktree : undefined;
    if (resumeSessionFile) {
      if (resumedWorktree) cwd = resumedWorktree.path;
      else if (!options.cwd) {
        cwd = (archivedSource?.worktree ? archivedSource.worktree.baseCwd : archivedSource?.cwd) ?? cwd;
      }
    }
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`cwd is not a directory: ${cwd}`);
    }
    if (profile.isolation === "worktree" && options.cwd && !resumeSessionFile) {
      throw new Error('cwd and isolation="worktree" are mutually exclusive.');
    }

    let worktree = resumedWorktree;
    let createdWorktree = false;
    const trustSourceCwd = worktree?.baseCwd ?? cwd;
    if (profile.isolation === "worktree" && !worktree) {
      worktree = await createAgentWorktree(
        (command, args, execOptions) => pi.exec(command, args, execOptions),
        cwd,
        title,
      );
      cwd = worktree.path;
      createdWorktree = true;
    }
    const cleanup = async () => {
      if (createdWorktree && worktree) {
        await discardAgentWorktree((command, args, execOptions) => pi.exec(command, args, execOptions), worktree).catch(
          () => undefined,
        );
      }
    };
    try {
      const preferredId = resumeSessionFile ? options.resumeFrom! : allocateSubagentId();
      // Keep the child in its original session directory when the lead resumes elsewhere.
      const resumeSession = resumeSessionFile
        ? SessionManager.open(resumeSessionFile, path.dirname(resumeSessionFile), cwd)
        : undefined;
      const inheritedMessages =
        forkTurns === undefined
          ? []
          : forkConversation(ctx.sessionManager.buildSessionProjection().messages, forkTurns);
      return {
        cleanup,
        task: {
          prompt: buildTaskPrompt(options.message, profile.instructions, profile.persona, resumeSession),
          title,
          origin: options.origin ?? "model",
          cwd,
          model: profile.model,
          reasoningEffort: profile.thinking,
          capability: profile.capability,
          childOptions: profile.childOptions,
          agentType: profile.agentType,
          persona: profile.persona,
          isolation: profile.isolation,
          maxConcurrent: config.maxConcurrent,
          fusionReviewTurns:
            config.fusion && ["sidekick", "worker"].includes(profile.agentType)
              ? (config.fusionReviewTurns ?? 40)
              : undefined,
          worktree,
          resumeSession,
          preferredId,
          parent: {
            parentCwd: ctx.cwd,
            bridge: parentBridge(title, manager, preferredId),
            projectTrusted: resolveStandaloneChildProjectTrust({
              parentCwd: ctx.cwd,
              childCwd: trustSourceCwd,
              parentTrusted: ctx.isProjectTrusted(),
            }),
            inheritedModel: ctx.model ?? undefined,
            inheritedThinkingLevel: pi.getThinkingLevel(),
            inheritedMessages,
            parentSessionFile: ctx.sessionManager.getSessionFile(),
            modelRegistry: ctx.modelRegistry,
          },
        },
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  };

  const spawnPiAgent = async (manager: SubagentManagerShape, ctx: ExtensionContext, options: SpawnOptions) => {
    const prepared = await preparePiAgent(manager, ctx, options);
    if (prepared.resumed) return prepared.resumed;
    try {
      return await manager.spawn(prepared.task!);
    } catch (error) {
      await prepared.cleanup();
      throw error;
    }
  };

  const scheduleStatusUpdate = (manager: SubagentManagerShape) => {
    if (statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      updateStatus(manager);
    }, 150);
    statusTimer.unref?.();
  };

  const updateStatus = (manager: SubagentManagerShape) => {
    if (!ui) return;
    const subs = manager.view.list();
    const runningSnapshots = subs.filter((snap) => snap.status === "running");
    if (activityContext) {
      setActivitySource(
        activityContext,
        "subagents",
        runningSnapshots.map((snap) => {
          const activeTool = snap.liveTools.find((tool) => !tool.done)?.name;
          return {
            id: snap.id,
            label: "Subagent",
            title: snap.title,
            detail: activeTool ? `${activeTool} · ${formatElapsed(snap)}` : `thinking · ${formatElapsed(snap)}`,
            state: "active" as const,
            priority: 55,
          };
        }),
      );
    }
    ui.setStatus("subagents", undefined);
  };

  const resultKey = (id: string) => `subagent:${id}`;
  const deliverResult = (snap: SubagentSnapshot) => {
    deliverSettlement(
      {
        customType: "subagent-result",
        content: buildSubagentResultMessage({
          id: snap.id,
          title: snap.title,
          status: snap.status,
          errorText: snap.errorText,
          output: truncatedOutput(snap),
        }),
        display: true,
        details: {
          id: snap.id,
          title: snap.title,
          status: snap.status,
          outcome: workOutcome(snap.status, snap.finalText),
        },
      },
      resultKey(snap.id),
    );
  };

  const onSettled = (snap: SubagentSnapshot, consumed: boolean) => {
    for (const [questionId, pending] of [...pendingQuestions.entries()]) {
      if (pending.senderId !== snap.id) continue;
      pendingQuestions.delete(questionId);
      pending.reject(new Error(`Subagent ${snap.id} settled before question was answered.`));
    }
    handoffs.finish(snap.id);
    persistSnapshot(snap);
    if (snap.meta.origin === "btw") {
      pi.appendEntry<BtwEntryData>(BTW_ENTRY_TYPE, {
        id: snap.id,
        title: snap.title,
        status: snap.status,
        answer: truncatedOutput(snap),
        errorText: snap.errorText,
      });
      return;
    }
    if (consumed) return;
    // Hand the immutable settlement to Pi immediately. Pi queues it when the
    // parent is active and starts a new parent turn when idle.
    deliverResult({ ...snap, meta: { ...snap.meta } });
  };

  pi.on("session_start", (_event, ctx) => {
    // Smart Compaction lists this session's children that have not reported back. Keyed by session,
    // so an in-process child running this extension cannot clear or replace the parent's list.
    unpublishRunning?.();
    unpublishRunning = publishSessionLines(RUNNING_SUBAGENTS, sessionKeyOf(ctx), () =>
      (managerInstance?.view.list() ?? [])
        .filter((snap) => snap.status === "running" && snap.meta.origin !== "btw")
        .map((snap) => `${snap.id}: "${oneLine(snap.title)}" (${snap.meta.agentType ?? "pi"})`),
    );
    archived.clear();
    peerHistory.length = 0;
    for (const record of loadSubagentCatalog().values()) archived.set(record.id, record);
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === SUBAGENT_RECORD_TYPE) {
        const record = entry.data as ArchivedSubagent | undefined;
        if (record?.id && record.sessionFile) {
          const existing = archived.get(record.id);
          if (!existing || existing.updatedAt <= record.updatedAt) archived.set(record.id, record);
        }
      } else if (entry.customType === SUBAGENT_PEER_MESSAGE_TYPE) {
        const message = entry.data as PeerMessage | undefined;
        if (message?.id && message.targetId) peerHistory.push(message);
      }
    }
    if (peerHistory.length > 256) peerHistory.splice(0, peerHistory.length - 256);
    if (ctx.hasUI) {
      ui = ctx.ui;
      activityContext = ctx;
      if (managerInstance) updateStatus(managerInstance);
    }
  });

  pi.on("session_shutdown", async () => {
    unpublishRunning?.();
    unpublishRunning = undefined;
    for (const pending of pendingQuestions.values()) {
      pending.reject(new Error("Parent Pi session shut down before replying."));
    }
    pendingQuestions.clear();
    handoffs.clear();
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = undefined;
    unsubStatus?.();
    unsubStatus = undefined;
    ui?.setStatus("subagents", undefined);
    if (activityContext) clearActivitySource(activityContext, "subagents");
    activityContext = undefined;
    const closing = managerInstance;
    managerInstance = undefined;
    await closing?.disposeAll();
  });

  pi.on("context", (event, ctx) => {
    if (!managerInstance || event.messages.at(-1)?.role !== "user" || !controls.config(ctx).fusion) return;
    const active = managerInstance.view
      .list()
      .filter((s) => s.status === "running" && s.meta.origin !== "btw" && s.meta.capability !== "read-only");
    if (!active.length) return;
    return {
      messages: [
        ...event.messages,
        {
          role: "custom" as const,
          customType: "fusion-active",
          display: false,
          timestamp: Date.now(),
          content:
            "Active subagents (may still be changing files): " +
            active.map((s) => `${s.id} (${s.meta.agentType}, ${s.liveTools[0]?.name ?? "working"})`).join(", "),
        },
      ],
    };
  });

  // Fusion mode swaps the lead's activation rule and reveals the fusion skill.
  // Children never have spawn_subagent; they also hide the skill through hideFusionSkill.
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    const lead = options.selectedTools.includes("spawn_subagent");
    const config = lead ? controls.config(ctx) : undefined;
    const fusion = Boolean(config?.fusion);
    if (fusion && config && options.toolGuidelines.spawn_subagent) {
      const leadRule = fusionLeadGuideline(config.fusionStrategy);
      options.toolGuidelines.spawn_subagent = options.toolGuidelines.spawn_subagent.map((guideline) =>
        guideline === SUBAGENT_SPAWN_PROMPT_GUIDELINES[0] ? leadRule : guideline,
      );
    }
    if (!fusion) options.skills = options.skills.filter((skill) => !isFusionSkill(skill.baseDir));
  });

  // --- Tools -------------------------------------------------------------

  pi.registerTool({
    name: "spawn_subagent",
    label: "Spawn Pi Subagent",
    description: SUBAGENT_SPAWN_TOOL_DESCRIPTION,
    promptSnippet: SUBAGENT_SPAWN_PROMPT_SNIPPET,
    promptGuidelines: SUBAGENT_SPAWN_PROMPT_GUIDELINES,
    exposure: "model-only",
    parameters: Type.Object({
      message: Type.String({
        description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.prompt,
      }),
      task_name: Type.Optional(
        Type.String({
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.name,
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.workingDir,
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.model,
        }),
      ),
      thinking: Type.Optional(
        StringEnum(REASONING_EFFORTS, {
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.reasoningEffort,
        }),
      ),
      readonly: Type.Optional(Type.Boolean({ description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.readonly })),
      agent_type: Type.Optional(
        Type.String({ description: "Profile: general-purpose, explore, plan, or a configured one." }),
      ),
      persona: Type.Optional(Type.String({ description: "Configured persona." })),
      capability: Type.Optional(
        StringEnum(CAPABILITY_MODES, { description: "Tool policy; default from the profile." }),
      ),
      isolation: Type.Optional(
        StringEnum(ISOLATION_MODES, { description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.isolation }),
      ),
      fork_turns: Type.Optional(
        Type.String({
          description: 'Parent context to copy: "none" (default), "all", or a number of recent user turns.',
        }),
      ),
      resume_from: Type.Optional(Type.String({ description: "Id of a finished subagent to continue." })),
      workstream: Type.Optional(
        Type.String({ minLength: 1, maxLength: 100, description: "Fusion sidekick thread; omit for the default." }),
      ),
      background: Type.Optional(Type.Boolean({ description: "Let a Fusion handoff run independently." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const manager = getManager();
      const config = controls.config(ctx);
      const automatic =
        config.fusion &&
        params.agent_type === "sidekick" &&
        !params.resume_from &&
        !params.cwd &&
        (!params.fork_turns || params.fork_turns === "none") &&
        !params.persona &&
        !params.model &&
        !params.thinking &&
        !params.capability &&
        !params.readonly &&
        params.isolation !== "worktree" &&
        config.profiles.sidekick?.isolation !== "worktree";
      if (!automatic && (params.workstream !== undefined || params.background !== undefined)) {
        throw new Error(
          "workstream and background require a Fusion sidekick without context, worktree, or policy overrides.",
        );
      }
      const start = (resumeFrom = params.resume_from) =>
        spawnPiAgent(manager, ctx, {
          message: params.message,
          taskName: params.task_name,
          cwd: params.cwd,
          model: params.model,
          thinking: params.thinking,
          readonly: params.readonly,
          agentType: params.agent_type,
          persona: params.persona,
          capability: params.capability,
          isolation: params.isolation,
          forkTurns: params.fork_turns,
          resumeFrom,
        });
      const dispatched = automatic
        ? await handoffs.dispatch(
            ctx,
            manager,
            config,
            params.workstream?.trim() || "default",
            params.message,
            {
              background: !!params.background,
              preferDirect:
                config.fusionStrategy === "delegate" &&
                !params.workstream &&
                !params.background &&
                samePair(ctx, config, pi.getThinkingLevel()),
            },
            latestRecord,
            start,
          )
        : { snap: await start(), reused: !!params.resume_from };
      if (!dispatched) {
        return {
          content: [
            {
              type: "text",
              text: "No child started: the sidekick uses the lead model and effort. Work directly unless an independent context is needed.",
            },
          ],
          details: { direct: true },
        };
      }
      const { snap, reused } = dispatched;

      return {
        content: [
          {
            type: "text",
            text: buildSubagentSpawnResult({
              id: snap.id,
              title: snap.title,
              modelLabel: snap.meta.modelLabel ?? "?",
              cwd: snap.cwd,
              agentType: snap.meta.agentType,
              capability: snap.meta.capability,
              isolation: snap.meta.isolation,
              resumed: reused,
              held: automatic && !params.background,
            }),
          },
        ],
        details: {
          id: snap.id,
          title: snap.title,
          cwd: snap.cwd,
          model: snap.meta.modelLabel,
          agentType: snap.meta.agentType,
          persona: snap.meta.persona,
          capability: snap.meta.capability,
          isolation: snap.meta.isolation,
          worktree: snap.meta.worktree,
          resumedFrom: reused ? snap.id : undefined,
        },
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          args.resume_from ? "subagent resume" : "subagent spawn",
          args.task_name ?? oneLine(args.message).slice(0, 72),
          `${args.agent_type ?? "general-purpose"} · ${args.capability ?? (args.readonly ? "read-only" : "all")} · ${args.isolation ?? "shared"}`,
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Starting subagent…"), 0, 0);
      const details = result.details as
        | { id?: string; title?: string; model?: string; capability?: string; isolation?: string; direct?: boolean }
        | undefined;
      if (details?.direct) return new Text(theme.fg("muted", "Same model and effort · working directly"), 0, 0);
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          "active",
          details?.id ?? "subagent",
          `${details?.title ?? "started"} · ${details?.model ?? "inherit"} · ${details?.capability ?? "all"} · ${details?.isolation ?? "shared"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "wait_subagent",
    label: "Collect Pi Subagent Results",
    exposure: "model-only",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: SUBAGENT_WAIT_TOOL_DESCRIPTION,
    parameters: Type.Object({
      ids: Type.Optional(
        Type.Array(Type.String(), {
          maxItems: 64,
          description: SUBAGENT_WAIT_PARAMETER_DESCRIPTIONS.ids,
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const manager = getManager();
      if (pendingQuestions.size > 0) {
        return {
          content: [{ type: "text", text: `A Pi subagent needs guidance:\n${pendingQuestionText()}` }],
          details: waitAgentDetails({
            pendingQuestions: [...pendingQuestions.keys()],
          }),
        };
      }
      const requested = params.ids?.length
        ? params.ids
        : manager.view
            .list()
            .filter((snap) => snap.status === "running")
            .map((snap) => snap.id);
      const ids = [...new Set(requested)];
      if (ids.length === 0) {
        return {
          content: [{ type: "text", text: "No running Pi subagents." }],
          details: waitAgentDetails(),
        };
      }
      const known = manager.view.list().map((snap) => snap.id);
      const unknown = ids.filter((id) => !manager.view.get(id));
      if (unknown.length > 0) {
        throw new Error(`Unknown subagent id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`);
      }

      const snapshots = ids.map((id) => manager.view.get(id)!);
      const settled = snapshots.filter((snap) => snap.status !== "running");
      const pending = snapshots.filter((snap) => snap.status === "running");

      const sections: string[] = [];
      let remainingBytes = WAIT_OUTPUT_MAX_BYTES;
      for (let i = 0; i < settled.length; i++) {
        const snap = settled[i]!;
        const verb = snap.status === "error" ? "failed" : snap.status === "cancelled" ? "was cancelled" : "finished";
        let section = `## ${snap.id} "${snap.title}" ${verb}`;
        if (snap.errorText) section += `\nError: ${snap.errorText}`;
        const headerBytes = Buffer.byteLength(section, "utf8") + 2;
        const outputBudget = Math.max(512, Math.min(WAIT_PER_AGENT_MAX_BYTES, remainingBytes - headerBytes));
        section += `\n\n${truncatedOutput(snap, outputBudget)}`;
        const sectionBytes = Buffer.byteLength(section, "utf8");
        if (sectionBytes > remainingBytes) {
          const omitted = settled.slice(i).map((item) => item.id);
          sections.push(
            `[omitted: total result limit reached for ${omitted.join(", ")}. Their notices remain queued or can be collected with wait_subagent.]`,
          );
          break;
        }
        sections.push(section);
        // Only withdraw notices for results actually included in this response.
        deliverSettlement.withdraw(resultKey(snap.id));
        remainingBytes -= sectionBytes;
      }
      if (pending.length > 0) {
        sections.push(
          `Still running in the background: ${pending.map((snap) => snap.id).join(", ")}. ` +
            "Their results will arrive as messages; continue other work or end the turn.",
        );
      }

      const combined = sections.join("\n\n---\n\n");
      const bounded = truncateHead(combined, {
        maxBytes: WAIT_OUTPUT_MAX_BYTES - 128,
        maxLines: DEFAULT_MAX_LINES,
      });
      const text = bounded.truncated
        ? `${bounded.content}\n\n[result output truncated at the total output limit]`
        : bounded.content;
      return {
        content: [{ type: "text", text }],
        details: waitAgentDetails({
          results: snapshots.map((snap) => ({
            id: snap.id,
            title: snap.title,
            status: snap.status,
            outcome: workOutcome(snap.status, snap.finalText),
          })),
          pending: pending.map((snap) => snap.id),
        }),
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          "subagent collect",
          args.ids?.length ? `${args.ids.length} selected` : "available results",
          args.ids?.join(", "),
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Collecting subagent results…"), 0, 0);
      const details = result.details as
        | { results?: Array<{ status?: string; outcome?: string }>; pending?: string[]; pendingQuestions?: string[] }
        | undefined;
      const results = details?.results ?? [];
      const failed = results.filter((item) => item.status === "error" || item.outcome === "checks failed").length;
      const blocked = results.filter((item) => item.outcome === "blocked").length;
      const pending = details?.pending?.length ?? 0;
      const questions = details?.pendingQuestions?.length ?? 0;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          failed ? "error" : questions || blocked ? "warning" : pending ? "active" : "muted",
          "subagents",
          `${results.length} result${results.length === 1 ? "" : "s"} · ${pending} running${blocked ? ` · ${blocked} blocked` : ""}${questions ? ` · ${questions} need guidance` : ""}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "close_subagent",
    label: "Close Pi Subagents",
    exposure: "model-only",
    description: SUBAGENT_CANCEL_TOOL_DESCRIPTION,
    parameters: Type.Object({
      ids: Type.Array(Type.String(), {
        description: SUBAGENT_CANCEL_PARAMETER_DESCRIPTIONS.ids,
      }),
    }),
    async execute(_toolCallId, params) {
      const manager = getManager();
      const ids = [...new Set(params.ids)];
      if (ids.length === 0) throw new Error("Provide at least one subagent id.");

      const known = manager.view.list().map((snap) => snap.id);
      const unknown = ids.filter((id) => !manager.view.get(id));
      if (unknown.length > 0) {
        throw new Error(`Unknown subagent id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`);
      }

      const report = await manager.cancel(ids);

      const lines = report.map((entry) =>
        entry.cancelled
          ? `Cancelled ${entry.id} "${entry.title}".`
          : `${entry.id} "${entry.title}" was already ${entry.status}.`,
      );

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          results: report.map((entry) => ({
            id: entry.id,
            title: entry.title,
            status: entry.status,
          })),
        },
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          "subagent close",
          `${args.ids?.length ?? 0} agent${args.ids?.length === 1 ? "" : "s"}`,
          args.ids?.join(", "),
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Closing subagents…"), 0, 0);
      const details = result.details as { results?: unknown[] } | undefined;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          "success",
          "subagents closed",
          `${details?.results?.length ?? 0} processed`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "check_subagent",
    label: "Check Pi Subagent",
    exposure: "model-only",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: SUBAGENT_CHECK_TOOL_DESCRIPTION,
    parameters: Type.Object({
      id: Type.String({
        description: SUBAGENT_CHECK_PARAMETER_DESCRIPTIONS.id,
      }),
    }),
    async execute(_toolCallId, params) {
      const manager = getManager();
      const snap = manager.view.get(params.id);
      if (!snap) {
        const known = manager.view.list().map((s) => s.id);
        throw new Error(`Unknown subagent id "${params.id}". Known: ${known.join(", ") || "none"}.`);
      }

      let text = `${describeSubagent(snap)}\nTurns: ${snap.turns}`;
      if (snap.errorText) text += `\nError: ${snap.errorText}`;

      const output = latestText(snap);
      if (output) {
        const preview = truncateHead(output, { maxBytes: 2048, maxLines: 20 });
        text += `\n\nLatest output:\n${preview.content}`;
        if (preview.truncated) text += "\n[...]";
      } else if (snap.status === "running") {
        text += "\n\n(no text output yet)";
      }

      return {
        content: [{ type: "text", text }],
        details: {
          id: snap.id,
          status: snap.status,
          turns: snap.turns,
          outcome: workOutcome(snap.status, snap.finalText),
        },
      };
    },
    renderCall(args, theme) {
      return new Text(toolCallCard(theme, "subagent inspect", args.id), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as { id?: string; status?: string; turns?: number; outcome?: string } | undefined;
      const state =
        details?.status === "error"
          ? "error"
          : details?.status === "running"
            ? "active"
            : outcomeColor(details?.outcome);
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          state,
          details?.id ?? "subagent",
          `${details?.outcome ?? details?.status ?? "unknown"} · ${details?.turns ?? 0} turns`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "list_subagent_profiles",
    label: "List Subagent Profiles",
    exposure: "model-only",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "List available subagent profiles, personas, capability defaults, and the active concurrency limit.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const config = controls.config(ctx);
      const profileLines = Object.entries(config.profiles).map(
        ([name, profile]) =>
          `profile ${name}: ${profile.description ?? "no description"}; capability=${profile.capability ?? "all"}; isolation=${profile.isolation ?? "none"}${profile.tier ? `; tier=${profile.tier}` : ""}`,
      );
      const tierLines = Object.entries(config.tiers).map(
        ([tier, setting]) =>
          `tier ${tier}: model=${setting?.model ?? "parent"}; thinking=${setting?.thinking ?? "parent"}`,
      );
      const personaLines = Object.entries(config.personas).map(
        ([name, persona]) => `persona ${name}: ${persona.description ?? "no description"}`,
      );
      return {
        content: [
          {
            type: "text",
            text: [
              `maxConcurrent=${config.maxConcurrent}`,
              `fusion=${config.fusion ? "on" : "off"}`,
              ...(config.fusion ? [`fusionStrategy=${config.fusionStrategy}`] : []),
              ...tierLines,
              ...profileLines,
              ...personaLines,
            ].join("\n"),
          },
        ],
        details: {
          maxConcurrent: config.maxConcurrent,
          fusion: config.fusion,
          fusionStrategy: config.fusionStrategy,
          tiers: config.tiers,
          profiles: config.profiles,
          personas: config.personas,
        },
      };
    },
    renderCall(_args, theme) {
      return new Text(toolCallCard(theme, "subagent profiles", "available roles and policies"), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as { maxConcurrent?: number; profiles?: object; personas?: object } | undefined;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          "muted",
          "subagent profiles",
          `${Object.keys(details?.profiles ?? {}).length} profiles · ${Object.keys(details?.personas ?? {}).length} personas · max ${details?.maxConcurrent ?? "?"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "list_subagents",
    label: "List Pi Subagents",
    exposure: "model-only",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: SUBAGENT_LIST_TOOL_DESCRIPTION,
    parameters: Type.Object({}),
    async execute() {
      const manager = getManager();
      const subs = manager.view.list();
      const liveIds = new Set(subs.map((snap) => snap.id));
      const resumable = [...archived.values()].filter((record) => !liveIds.has(record.id));
      const lines = subs.map((snap) => describeSubagent(snap));
      lines.push(
        ...resumable.map(
          (record) =>
            `${record.id} [archived:${record.status}] "${record.title}" (${record.model ?? "?"}, ${record.cwd})`,
        ),
      );
      return {
        content: [{ type: "text", text: lines.length ? lines.join("\n") : "No subagents." }],
        details: {
          subagents: [
            ...subs.map((snap) => ({ id: snap.id, title: snap.title, status: snap.status })),
            ...resumable.map((record) => ({ id: record.id, title: record.title, status: `archived:${record.status}` })),
          ],
        },
      };
    },
    renderCall(_args, theme) {
      return new Text(toolCallCard(theme, "subagents", "list tracked agents"), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as { subagents?: Array<{ status?: string }> } | undefined;
      const agents = details?.subagents ?? [];
      const running = agents.filter((agent) => agent.status === "running").length;
      const failed = agents.filter((agent) => agent.status === "error").length;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          failed ? "error" : running ? "active" : "muted",
          "subagents",
          `${agents.length} tracked · ${running} running · ${failed} failed`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "send_subagent_message",
    label: "Message Pi Subagent",
    exposure: "model-only",
    description: "Send guidance to a running subagent, or start its next turn when it is idle.",
    parameters: Type.Object({
      id: Type.String({ description: "Subagent id" }),
      message: Type.String({ description: "Guidance or follow-up" }),
    }),
    async execute(_toolCallId, params) {
      const manager = getManager();
      const snap = manager.view.get(params.id);
      if (!snap) throw new Error(`Unknown Pi subagent id "${params.id}".`);
      await manager.send(params.id, params.message);
      handoffs.hold(params.id);
      return {
        content: [{ type: "text", text: `Sent message to ${params.id} "${snap.title}".` }],
        details: { id: params.id, status: manager.view.get(params.id)?.status },
      };
    },
    renderCall(args, theme) {
      return new Text(toolCallCard(theme, "subagent message", args.id, oneLine(args.message).slice(0, 100)), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Messaging subagent…"), 0, 0);
      const details = result.details as { id?: string; status?: string } | undefined;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          details?.status === "error" ? "error" : "success",
          details?.id ?? "subagent",
          `message delivered · ${details?.status ?? "unknown"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "apply_subagent_changes",
    label: "Manage Isolated Agent Changes",
    exposure: "model-only",
    description:
      "Inspect, patch, cherry-pick, merge, or permanently discard a finished subagent's isolated worktree. Cherry-pick and merge are tried in a temporary worktree first, so a conflict leaves the source checkout unchanged.",
    parameters: Type.Object({
      id: Type.String({ description: "Worktree-isolated subagent id" }),
      action: Type.Optional(
        StringEnum(WORKTREE_ACTIONS, {
          description: "Default patch.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const manager = getManager();
      const snap = manager.view.get(params.id);
      const record = latestRecord(params.id);
      const worktree = snap?.meta.worktree ?? record?.worktree;
      if (!worktree) throw new Error(`Subagent "${params.id}" has no isolated worktree.`);
      const action: WorktreeAction = params.action ?? "patch";
      if (snap?.status === "running" && action !== "inspect") {
        throw new Error(`Subagent "${params.id}" is still running; wait or close it before ${action}.`);
      }
      if (!snap && ownedByAnotherProcess(record) && action !== "inspect") {
        throw new Error(
          `Subagent "${params.id}" is running in another Pi session; ${action} it there or wait until it finishes.`,
        );
      }
      const exec = (command: string, args: string[], execOptions?: Parameters<typeof pi.exec>[2]) =>
        pi.exec(command, args, execOptions);
      let result: Record<string, unknown>;
      if (action === "inspect") {
        result = { action, ...(await inspectAgentWorktree(exec, worktree)) };
      } else if (action === "patch") {
        result = await applyAgentWorktree(exec, worktree);
      } else if (action === "discard") {
        if (ctx.hasUI) {
          const confirmed = await ctx.ui.confirm(
            "Discard isolated subagent worktree?",
            `This permanently deletes ${worktree.path} and branch ${worktree.branch}.`,
          );
          if (!confirmed) throw new Error("Worktree discard cancelled.");
        }
        await discardAgentWorktree(exec, worktree);
        result = { action, changed: false, discarded: true, files: [] };
        manager.view.clearWorktree(params.id);
        if (record) {
          const updated = { ...record, worktree: undefined, updatedAt: Date.now() };
          archived.set(params.id, updated);
          upsertSubagentCatalog(updated);
          pi.appendEntry(SUBAGENT_RECORD_TYPE, updated);
        }
      } else {
        result = await integrateAgentWorktree(exec, worktree, action, snap?.title ?? record?.title ?? params.id);
      }
      const files = Array.isArray(result.files) ? (result.files as string[]) : [];
      const text =
        action === "inspect"
          ? `${params.id}: ${files.length} changed file(s), ${(result.commits as string[] | undefined)?.length ?? 0} commit(s), dirty=${String(result.dirty)}`
          : action === "discard"
            ? `Discarded the isolated worktree for ${params.id}.`
            : result.changed
              ? `${action} applied ${files.length} file(s) from ${params.id}:\n${files.join("\n")}`
              : `${params.id} has no changes to ${action}.`;
      return { content: [{ type: "text", text }], details: { id: params.id, ...result, worktree } };
    },
    renderCall(args, theme) {
      return new Text(toolCallCard(theme, "subagent changes", args.id, args.action ?? "patch"), 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Managing subagent changes…"), 0, 0);
      const details = result.details as
        { id?: string; action?: string; changed?: boolean; discarded?: boolean; files?: string[] } | undefined;
      const summary = details?.discarded
        ? "worktree discarded"
        : `${details?.action ?? "inspect"} · ${details?.files?.length ?? 0} files${details?.changed ? " changed" : ""}`;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          details?.changed || details?.discarded ? "success" : "muted",
          details?.id ?? "subagent",
          summary,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "reply_subagent_question",
    label: "Reply to Pi Subagent",
    exposure: "model-only",
    description: "Answer a subagent's blocking question.",
    parameters: Type.Object({
      question_id: Type.Optional(Type.String({ description: "Omit when only one question is pending." })),
      reply: Type.String(),
    }),
    async execute(_toolCallId, params) {
      const id = params.question_id ?? (pendingQuestions.size === 1 ? [...pendingQuestions.keys()][0] : undefined);
      if (!id) throw new Error(`Specify question_id; ${pendingQuestions.size} questions are pending.`);
      const pending = pendingQuestions.get(id);
      if (!pending) throw new Error(`Unknown or already answered question id "${id}".`);
      pendingQuestions.delete(id);
      if (![...pendingQuestions.values()].some((q) => q.senderId === pending.senderId))
        handoffs.answered(pending.senderId);
      pending.resolve(params.reply);
      return {
        content: [{ type: "text", text: `Replied to Pi subagent "${pending.title}".` }],
        details: { questionId: id, title: pending.title },
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          "subagent reply",
          args.question_id ?? "pending question",
          oneLine(args.reply).slice(0, 100),
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as { title?: string; questionId?: string } | undefined;
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          "success",
          "reply delivered",
          `${details?.title ?? "subagent"} · ${details?.questionId ?? "question"}`,
        ),
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "task",
    label: "Start Pi Subagent Tasks",
    exposure: "model-only",
    description:
      "Start several independent background subagents at once and return their ids. Capacity is reserved for the whole batch, or none of it starts. Each result arrives as a message that starts your next turn.",
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          message: Type.String({ description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.prompt }),
          task_name: Type.Optional(Type.String()),
          cwd: Type.Optional(Type.String()),
          model: Type.Optional(Type.String()),
          thinking: Type.Optional(StringEnum(REASONING_EFFORTS)),
          readonly: Type.Optional(Type.Boolean()),
          agent_type: Type.Optional(Type.String()),
          persona: Type.Optional(Type.String()),
          capability: Type.Optional(StringEnum(CAPABILITY_MODES)),
          isolation: Type.Optional(StringEnum(ISOLATION_MODES, { description: WORKTREE_ISOLATION_DESCRIPTION })),
          fork_turns: Type.Optional(Type.String()),
        }),
        { minItems: 1, maxItems: 50 },
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const manager = getManager();
      const config = controls.config(ctx);
      if (params.tasks.length > config.maxConcurrent) {
        throw new Error(`Requested ${params.tasks.length} tasks, but maxConcurrent is ${config.maxConcurrent}.`);
      }
      const prepared: PreparedSpawn[] = [];
      try {
        for (const item of params.tasks) {
          prepared.push(
            await preparePiAgent(manager, ctx, {
              message: item.message,
              taskName: item.task_name,
              cwd: item.cwd,
              model: item.model,
              thinking: item.thinking,
              readonly: item.readonly,
              agentType: item.agent_type,
              persona: item.persona,
              capability: item.capability,
              isolation: item.isolation,
              forkTurns: item.fork_turns,
            }),
          );
        }
      } catch (error) {
        await Promise.all(prepared.map((item) => item.cleanup()));
        throw error;
      }
      let spawned: ReadonlyArray<SubagentSnapshot>;
      try {
        spawned = await manager.spawnBatch(prepared.map((item) => item.task!));
      } catch (error) {
        await Promise.all(prepared.map((item) => item.cleanup()));
        throw error;
      }
      const lines = spawned.map((snap) => `- ${describeSubagent(snap)}`);
      return {
        content: [
          {
            type: "text",
            text:
              `Started ${spawned.length} Pi subagent${spawned.length === 1 ? "" : "s"} in the background:\n` +
              `${lines.join("\n")}\n\n` +
              "Each result will arrive as a message that starts your next turn; continue other work or end this turn.",
          },
        ],
        details: {
          agents: spawned.map((snap) => ({ id: snap.id, title: snap.title, status: snap.status })),
        },
      };
    },
    renderCall(args, theme) {
      return new Text(
        toolCallCard(
          theme,
          "subagent batch",
          `${args.tasks?.length ?? 0} task${args.tasks?.length === 1 ? "" : "s"}`,
          (args.tasks ?? [])
            .slice(0, 3)
            .map(
              (task: { task_name?: string; message?: string }) =>
                task.task_name ?? oneLine(task.message ?? "").slice(0, 40),
            )
            .join(" · "),
        ),
        0,
        0,
      );
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Starting subagent batch…"), 0, 0);
      const details = result.details as { agents?: Array<{ status?: string }> } | undefined;
      const agents = details?.agents ?? [];
      return new Text(
        toolResultCard(
          result,
          expanded,
          theme,
          "active",
          "subagent batch",
          `${agents.length} started · ${agents.filter((agent) => agent.status === "running").length} running`,
        ),
        0,
        0,
      );
    },
  });

  // --- Result message rendering ------------------------------------------

  pi.registerMessageRenderer("subagent-result", (message, { expanded }, theme) => {
    const details = (message.details ?? {}) as {
      id?: string;
      title?: string;
      status?: string;
      outcome?: string;
    };
    const failed = details.status === "error";
    const cancelled = details.status === "cancelled";
    const icon = failed ? theme.fg("error", "x") : theme.fg(cancelled ? "muted" : outcomeColor(details.outcome), "■");
    const header =
      `${icon} ` +
      theme.fg("accent", theme.bold(`subagent ${oneLine(details.id ?? "?")}`)) +
      theme.fg(
        "muted",
        ` · ${oneLine(details.title ?? "")} · ${failed ? "failed" : cancelled ? "cancelled" : (details.outcome ?? "finished")}`,
      );

    const content = typeof message.content === "string" ? message.content : "";
    // Remove only the summary line. The following Error line (when present)
    // is part of the actual result and must remain visible.
    // Child output is untrusted; strip terminal control sequences before display.
    const body = sanitizeTerminalText(content.split("\n").slice(1).join("\n")).trim();

    if (expanded) {
      const md = new Markdown(`${body}`, 0, 0, getMarkdownTheme());
      const container = new Text(header, 0, 0);
      return {
        render: (width: number) => [...container.render(width), ...md.render(width)],
        invalidate: () => {
          container.invalidate();
          md.invalidate();
        },
      };
    }

    const previewLines = body.split("\n").slice(0, 8);
    let text = header;
    for (const line of previewLines) text += `\n${theme.fg("toolOutput", line)}`;
    if (body.split("\n").length > 8) text += `\n${theme.fg("dim", "... (ctrl+o to expand)")}`;
    return new Text(text, 0, 0);
  });

  pi.registerEntryRenderer<BtwEntryData>(BTW_ENTRY_TYPE, (entry, { expanded }, theme) => {
    const data = entry.data;
    if (!data) return new Text(theme.fg("warning", "By-the-way result unavailable"), 0, 0);
    const failed = data.status === "error";
    const cancelled = data.status === "cancelled";
    const header =
      `${theme.fg(failed ? "error" : cancelled ? "muted" : "success", "■")} ` +
      theme.fg("accent", theme.bold(`by the way · ${oneLine(data.title)}`)) +
      theme.fg("muted", ` · ${failed ? "failed" : cancelled ? "cancelled" : "answered"} · ${oneLine(data.id)}`);
    const body = sanitizeTerminalText(
      [data.errorText ? `Error: ${data.errorText}` : "", data.answer].filter(Boolean).join("\n\n"),
    );
    if (expanded) {
      const markdown = new Markdown(body, 0, 0, getMarkdownTheme());
      const title = new Text(header, 0, 0);
      return {
        render: (width: number) => [...title.render(width), ...markdown.render(width)],
        invalidate: () => {
          title.invalidate();
          markdown.invalidate();
        },
      };
    }
    const bodyLines = body.split("\n");
    let text = header;
    for (const line of bodyLines.slice(0, 8)) text += `\n${theme.fg("toolOutput", line)}`;
    if (bodyLines.length > 8) text += `\n${theme.fg("dim", "... (ctrl+o to expand)")}`;
    return new Text(text, 0, 0);
  });

  // --- Commands -----------------------------------------------------------

  pi.registerCommand("btw", {
    description: "Ask a read-only side question in a context-aware Pi subagent",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("By-the-way questions require the TUI", "error");
        return;
      }
      let question = args.trim();
      if (!question) {
        question = (await ctx.ui.input("By the way", "Ask a side question…"))?.trim() ?? "";
      }
      if (!question) return;
      const manager = getManager();
      let snap: SubagentSnapshot;
      try {
        snap = await spawnPiAgent(manager, ctx, {
          message:
            "Answer this side question directly. Investigate only as far as needed, do not modify files, and distinguish verified evidence from inference.\n\n" +
            question,
          taskName: deriveBtwTitle(question),
          agentType: "explore",
          capability: "execute",
          isolation: "none",
          forkTurns: "4",
          origin: "btw",
        });
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return;
      }
      await openSubagentTakeover(ctx, manager.view, snap.id);
    },
  });

  pi.registerCommand("subagents", {
    description: "Inspect agents, peer messages, profiles, or configuration, or switch Fusion mode",
    getArgumentCompletions: (prefix) =>
      [
        "agents",
        "clear",
        "peers",
        "profiles",
        "config",
        "fusion",
        "fusion on",
        "fusion off",
        "fusion cascade",
        "fusion delegate",
      ]
        .filter((value) => value.startsWith(prefix.trim()))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("Subagent UI is only available in the TUI", "error");
        return;
      }
      const action = args.trim() || "agents";
      if (action === "config") {
        let scope: ConfigScope = "global";
        if (ctx.isProjectTrusted()) {
          const selected = await ctx.ui.select("Edit subagent configuration", ["global", "project"]);
          if (!selected) return;
          scope = selected as ConfigScope;
        }
        const edited = await ctx.ui.editor(`Edit ${scope} subagent configuration`, loadConfigDocument(scope, ctx.cwd));
        if (edited === undefined) return;
        try {
          saveConfigDocument(scope, ctx.cwd, edited);
          controls.refresh(ctx);
          ctx.ui.notify(`Saved ${scope} subagent configuration`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (action === "fusion" || action.startsWith("fusion ")) {
        const value = action.slice("fusion".length).trim();
        if (!value) {
          ctx.ui.notify(controls.summary(ctx), "info");
          return;
        }
        if (value === "cascade" || value === "delegate") {
          try {
            const document = JSON.parse(loadConfigDocument("global", ctx.cwd)) as Record<string, unknown>;
            document.fusionStrategy = value;
            saveConfigDocument("global", ctx.cwd, JSON.stringify(document));
            controls.refresh(ctx);
            const overridden = controls.config(ctx).fusionStrategy !== value;
            ctx.ui.notify(
              overridden
                ? `Saved Fusion strategy "${value}" globally, but this project or session overrides it`
                : `Saved Fusion strategy "${value}" globally; applies from your next message.\n${controls.summary(ctx)}`,
              overridden ? "warning" : "info",
            );
          } catch (error) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          }
          return;
        }
        if (value !== "on" && value !== "off") {
          ctx.ui.notify("Use /subagents fusion on | off | cascade | delegate", "error");
          return;
        }
        try {
          const document = JSON.parse(loadConfigDocument("global", ctx.cwd)) as Record<string, unknown>;
          document.fusion = value === "on";
          saveConfigDocument("global", ctx.cwd, JSON.stringify(document));
          controls.refresh(ctx);
          const overridden = controls.config(ctx).fusion !== (value === "on");
          ctx.ui.notify(
            overridden
              ? `Saved fusion ${value} globally, but this project or session overrides it`
              : `Saved Fusion ${value} globally; applies from your next message.\n${controls.summary(ctx)}`,
            overridden ? "warning" : "info",
          );
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      const manager = getManager();
      if (action === "clear") {
        ctx.ui.notify(`Cleared ${clearFinished(manager.view.list())} finished subagents from the dashboard.`, "info");
        return;
      }
      if (action === "peers") {
        await openPeerMessageViewer(ctx, manager.view);
        return;
      }
      if (action === "profiles") {
        const config = controls.config(ctx);
        const entries = [
          {
            label: `fusion: ${config.fusion ? `on (${config.fusionStrategy})` : "off"} · tiers`,
            text: JSON.stringify(
              { fusion: config.fusion, fusionStrategy: config.fusionStrategy, tiers: config.tiers },
              null,
              2,
            ),
          },
          ...Object.entries(config.profiles).map(([name, value]) => ({
            label: `profile: ${name}`,
            text: JSON.stringify(value, null, 2),
          })),
          ...Object.entries(config.personas).map(([name, value]) => ({
            label: `persona: ${name}`,
            text: JSON.stringify(value, null, 2),
          })),
        ];
        const selected = await ctx.ui.select(
          "Subagent profiles and personas",
          entries.map((entry) => entry.label),
        );
        const entry = entries.find((candidate) => candidate.label === selected);
        if (entry) await ctx.ui.editor(`View ${entry.label} · edit via /subagents config`, entry.text);
        return;
      }
      if (action !== "agents") {
        ctx.ui.notify("Use /subagents agents, clear, peers, profiles, config, or fusion", "error");
        return;
      }
      if (!dashboardRows(manager.view.list()).length) {
        ctx.ui.notify("No subagents to display.", "info");
        return;
      }
      await openSubagentPicker(ctx, manager.view);
    },
  });
}
