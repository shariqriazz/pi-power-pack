/**
 * SubagentManager — owns the registry of running/finished subagents.
 *
 * Each subagent is a `SubagentSession` from a `SubagentBackend` whose normalized
 * event stream folds into a mutable `SubagentSnapshot`. Disposing a subagent
 * stops the underlying session/process and ends its event channel.
 *
 * The manager also exposes a synchronous `SubagentReadModel` so imperative TUI
 * components can read snapshots and issue fire-and-forget commands directly.
 */

import type { SubagentBackend, SubagentSession } from "./backend.ts";
import type {
  BackendName,
  LiveToolState,
  PeerMessage,
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  SubagentSnapshot,
  SubagentStatus,
  SubagentUsageRecord,
  TranscriptItem,
} from "./domain.ts";
import { BackendUnavailableError, ConcurrencyLimitError, latestText, SendError, SpawnError } from "./domain.ts";

export const MAX_RUNNING = 4;
export const MAX_TRACKED = 64;
const STOP_TIMEOUT_MS = 5_000;
const ERROR_TEXT_MAX_LENGTH = 4_096;

function bounded(text: string) {
  return text.slice(0, ERROR_TEXT_MAX_LENGTH);
}

/** Resolve with `"ok"` when `operation` finishes before `timeoutMs`, or `"timeout"` otherwise. */
function withTimeout(operation: Promise<unknown>, timeoutMs: number): Promise<"ok" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation.then(
      () => "ok" as const,
      () => "ok" as const,
    ),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// --- Internal state -----------------------------------------------------------

/** Mutable snapshot; exposed to readers via the readonly SubagentSnapshot type. */
interface MutableSnapshot {
  id: string;
  backend: BackendName;
  title: string;
  prompt: string;
  cwd: string;
  status: SubagentStatus;
  createdAt: number;
  settledAt?: number;
  errorText?: string;
  meta: SubagentMeta;
  usage: { tokens?: number; contextWindow?: number };
  transcript: TranscriptItem[];
  liveAssistant?: { text: string; thinking: string };
  liveTools: LiveToolState[];
  queued: SubagentSnapshot["queued"];
  finalText: string;
  turns: number;
}

interface Entry {
  snapshot: MutableSnapshot;
  session: SubagentSession;
  unsubscribe?: () => void;
  liveToolMap: Map<string, LiveToolState>;
  maxConcurrent: number;
  concurrencyGroup: string;
  /** Idle restart dispatched but RunStarted not folded yet; counts as running
   * so concurrent restarts cannot race past the cap. */
  restarting?: boolean;
}

// --- Read model ----------------------------------------------------------------

/** Synchronous bridge for the TUI. Snapshots are live objects; do not mutate. */
export interface SubagentReadModel {
  list(): ReadonlyArray<SubagentSnapshot>;
  active(): ReadonlyArray<SubagentSnapshot>;
  get(id: string): SubagentSnapshot | undefined;
  size(): number;
  /** Any-change notification (footer status, dashboard). */
  subscribe(listener: () => void): () => void;
  /** Per-subagent notification (takeover view). */
  subscribeTo(id: string, listener: () => void): () => void;
  /** Fire-and-forget: steer/continue a subagent (takeover input). */
  requestSend(id: string, text: string): void;
  /** Fire-and-forget: abort a running subagent (dashboard `x`, takeover). */
  requestAbort(id: string): void;
  /** Flat peer-message audit log for the coordination UI. */
  peerMessages(): ReadonlyArray<PeerMessage>;
  recordPeerMessage(message: PeerMessage): void;
  clearWorktree(id: string): void;
  /**
   * Register the settle hook. `consumed` is true when an active
   * wait_agent/close_agent is collecting the result (so it must not also be
   * delivered as a follow-up message).
   */
  setOnSettled(hook: ((snap: SubagentSnapshot, consumed: boolean) => void) | undefined): void;
  /** A settled run's token usage per model, for the parent's usage ledger. */
  setOnUsage(hook: ((snap: SubagentSnapshot, records: ReadonlyArray<SubagentUsageRecord>) => void) | undefined): void;
}

// --- Service --------------------------------------------------------------------

export interface CancelResult {
  readonly id: string;
  readonly title: string;
  readonly status: SubagentStatus;
  readonly cancelled: boolean;
}

export interface SubagentManagerShape {
  spawn(backend: BackendName, task: SpawnTask): Promise<SubagentSnapshot>;
  /** Atomically reserve capacity for a complete fan-out before starting it. */
  spawnBatch(backend: BackendName, tasks: ReadonlyArray<SpawnTask>): Promise<ReadonlyArray<SubagentSnapshot>>;
  /**
   * Wait until all listed subagents are settled. Unknown ids are treated as
   * settled (the tool layer validates ids first). While waiting, settles for
   * these ids are marked "consumed". Aborting releases interest and leaves
   * subagents running.
   */
  waitFor(ids: ReadonlyArray<string>, onPending?: (pending: string[]) => void, signal?: AbortSignal): Promise<void>;
  /** Cancel running subagents; resolves when they have settled. */
  cancel(ids: ReadonlyArray<string>): Promise<ReadonlyArray<CancelResult>>;
  send(id: string, text: string): Promise<void>;
  get(id: string): SubagentSnapshot | undefined;
  list(): ReadonlyArray<SubagentSnapshot>;
  disposeAll(): Promise<void>;
  readonly view: SubagentReadModel;
}

// --- Implementation --------------------------------------------------------------

export function createSubagentManager(registry: ReadonlyMap<BackendName, SubagentBackend>): SubagentManagerShape {
  const entries = new Map<string, Entry>();
  const waitInterest = new Map<string, number>();
  const rollingBack = new Set<string>();
  const listeners = new Set<() => void>();
  /** One-shot nextChange waiters, swapped out before invocation so waiters
   * re-registering during notification are not visited in the same sweep. */
  let changeWaiters: Array<() => void> = [];
  const idListeners = new Map<string, Set<() => void>>();
  const cleanups = new Set<Promise<void>>();
  const peerMessages: PeerMessage[] = [];
  let counter = 0;
  // The extension passes catalog-safe ids; the counter serves callers that pass none.
  const allocateId = (preferredId?: string): string => {
    if (preferredId && !entries.has(preferredId)) return preferredId;
    let id: string;
    do id = `sa-${++counter}`;
    while (entries.has(id));
    return id;
  };
  const reservedByGroup = new Map<string, number>();
  const reservedIn = (group: string) => reservedByGroup.get(group) ?? 0;
  const reserve = (group: string, count: number) => reservedByGroup.set(group, reservedIn(group) + count);
  const release = (group: string, count: number) => {
    const next = reservedIn(group) - count;
    if (next > 0) reservedByGroup.set(group, next);
    else reservedByGroup.delete(group);
  };
  let disposed = false;
  let onSettled: ((snap: SubagentSnapshot, consumed: boolean) => void) | undefined;
  let onUsage: ((snap: SubagentSnapshot, records: ReadonlyArray<SubagentUsageRecord>) => void) | undefined;

  const notify = (id?: string) => {
    const waiters = changeWaiters;
    changeWaiters = [];
    for (const waiter of waiters) waiter();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A failed status/render listener must not corrupt lifecycle state.
      }
    }
    if (id) {
      for (const listener of [...(idListeners.get(id) ?? [])]) {
        try {
          listener();
        } catch {
          // Same.
        }
      }
    }
  };

  /** Resolves on the next state change or rejects when `signal` aborts. */
  const nextChange = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new Error("Operation was aborted."));
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        const index = changeWaiters.indexOf(waiter);
        if (index >= 0) changeWaiters.splice(index, 1);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Operation was aborted."));
      };
      changeWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const runningCount = (group: string) =>
    [...entries.values()].filter(
      (entry) => entry.concurrencyGroup === group && (entry.snapshot.status === "running" || entry.restarting === true),
    ).length;

  const addInterest = (ids: ReadonlyArray<string>) => {
    for (const id of ids) waitInterest.set(id, (waitInterest.get(id) ?? 0) + 1);
  };
  const releaseInterest = (ids: ReadonlyArray<string>) => {
    for (const id of ids) {
      const count = (waitInterest.get(id) ?? 1) - 1;
      if (count <= 0) waitInterest.delete(id);
      else waitInterest.set(id, count);
    }
  };

  const closeEntry = async (entry: Entry): Promise<void> => {
    entry.unsubscribe?.();
    entry.unsubscribe = undefined;
    try {
      await entry.session.dispose();
    } catch {
      // Disposal is terminal and best-effort.
    }
  };

  const pruneSettled = () => {
    if (entries.size <= MAX_TRACKED) return;
    const candidates = [...entries.values()]
      .filter((e) => e.snapshot.status !== "running" && !waitInterest.has(e.snapshot.id))
      .sort((a, b) => (a.snapshot.settledAt ?? a.snapshot.createdAt) - (b.snapshot.settledAt ?? b.snapshot.createdAt));
    for (const entry of candidates) {
      if (entries.size <= MAX_TRACKED) break;
      entries.delete(entry.snapshot.id);
      const cleanup = closeEntry(entry).finally(() => cleanups.delete(cleanup));
      cleanups.add(cleanup);
    }
  };

  const settle = (entry: Entry, outcome: RunOutcome, persistOnly = false) => {
    const s = entry.snapshot;
    entry.restarting = false;
    if (s.status !== "running") return;
    s.settledAt = Date.now();
    switch (outcome._tag) {
      case "Completed":
        s.status = "done";
        s.errorText = undefined;
        s.finalText = outcome.finalText;
        break;
      case "Failed":
        s.status = "error";
        s.errorText = bounded(outcome.errorText);
        // Never let a failed run report the previous run's successful output.
        s.finalText = outcome.partialText ?? "";
        break;
      case "Interrupted":
        s.status = "cancelled";
        s.errorText = "Run was aborted";
        s.finalText = outcome.partialText ?? "";
        break;
    }
    s.liveAssistant = undefined;
    entry.liveToolMap.clear();
    s.liveTools = [];
    s.queued = [];
    const consumed = (waitInterest.get(s.id) ?? 0) > 0;
    notify(s.id);
    if (!disposed && outcome.usageRecords?.length) {
      try {
        onUsage?.(s, outcome.usageRecords);
      } catch {
        // Recording usage must never disturb settlement.
      }
    }
    try {
      // During teardown, don't queue results into a shutting-down session.
      if (!disposed && !rollingBack.has(s.id)) onSettled?.(s, consumed || persistOnly);
    } catch {
      // The parent session may be unavailable; settlement stays final.
    }
    pruneSettled();
  };

  const foldEvent = (entry: Entry, event: SubagentEvent) => {
    const s = entry.snapshot;
    switch (event._tag) {
      case "RunStarted":
        entry.restarting = false;
        s.status = "running";
        s.settledAt = undefined;
        s.errorText = undefined;
        break;
      case "RunSettled":
        settle(entry, event.outcome);
        return; // settle() already notified
      case "UserMessage":
        s.transcript.push({ kind: "user", text: event.text });
        break;
      case "AssistantDelta": {
        const live = s.liveAssistant ?? { text: "", thinking: "" };
        s.liveAssistant =
          event.kind === "text"
            ? { ...live, text: live.text + event.delta }
            : { ...live, thinking: live.thinking + event.delta };
        break;
      }
      case "AssistantMessage":
        s.transcript.push({ kind: "assistant", parts: event.parts });
        s.liveAssistant = undefined;
        s.turns++;
        break;
      case "ToolStart":
        entry.liveToolMap.set(event.toolId, {
          toolId: event.toolId,
          name: event.name,
          argsPreview: event.argsPreview,
        });
        s.liveTools = [...entry.liveToolMap.values()];
        break;
      case "ToolUpdate": {
        const current = entry.liveToolMap.get(event.toolId);
        if (current) {
          entry.liveToolMap.set(event.toolId, {
            ...current,
            outputPreview: event.outputPreview ?? current.outputPreview,
          });
          s.liveTools = [...entry.liveToolMap.values()];
        }
        break;
      }
      case "ToolEnd":
        entry.liveToolMap.delete(event.toolId);
        s.liveTools = [...entry.liveToolMap.values()];
        s.transcript.push({
          kind: "toolResult",
          toolId: event.toolId,
          name: event.name,
          isError: event.isError,
          outputPreview: event.outputPreview,
        });
        break;
      case "QueueChanged":
        s.queued = event.queued;
        break;
      case "UsageChanged":
        s.usage = {
          tokens: event.tokens ?? s.usage.tokens,
          contextWindow: event.contextWindow ?? s.usage.contextWindow,
        };
        break;
      case "MetaChanged":
        s.meta = { ...s.meta, ...event.meta };
        break;
      case "BackendError":
        s.errorText = bounded(event.message);
        break;
    }
    notify(s.id);
  };

  const spawnInternal = async (
    backendName: BackendName,
    task: SpawnTask,
    preReserved = false,
  ): Promise<SubagentSnapshot> => {
    const group = task.concurrencyGroup ?? "default";
    if (!preReserved) {
      if (disposed) {
        throw new SpawnError({ message: "Subagent manager is shutting down." });
      }
      if (runningCount(group) + reservedIn(group) >= task.maxConcurrent) {
        throw new ConcurrencyLimitError({
          message: `Max ${task.maxConcurrent} Pi subagents can run concurrently. Let one finish or close one before spawning another. Use /subagents config to change maxConcurrent.`,
        });
      }
      reserve(group, 1);
    }

    try {
      const backend = registry.get(backendName);
      if (!backend) {
        throw new BackendUnavailableError({ message: `Unknown backend "${backendName}".` });
      }
      if (!(await backend.available())) {
        throw new BackendUnavailableError({
          message: `Backend "${backendName}" is not available on this machine (binary/SDK/credentials missing).`,
        });
      }

      const session = await backend.spawn(task);
      if (disposed) {
        await withTimeout(session.dispose(), STOP_TIMEOUT_MS);
        throw new SpawnError({ message: "Subagent manager shut down while spawning." });
      }

      const id = allocateId(task.preferredId);
      const meta = session.meta();
      const entry: Entry = {
        snapshot: {
          id,
          backend: backendName,
          title: task.title,
          prompt: task.prompt,
          cwd: task.cwd,
          status: "running",
          createdAt: Date.now(),
          meta,
          usage: { contextWindow: meta.contextWindow },
          transcript: [],
          liveTools: [],
          queued: [],
          finalText: "",
          turns: 0,
        },
        session,
        liveToolMap: new Map(),
        maxConcurrent: task.maxConcurrent,
        concurrencyGroup: group,
      };
      entries.set(id, entry);

      entry.unsubscribe = session.subscribe(
        (event) => foldEvent(entry, event),
        () => {
          if (entry.snapshot.status === "running") {
            settle(entry, {
              _tag: "Failed",
              errorText: "Backend event stream ended unexpectedly",
            });
          }
        },
      );

      notify(id);
      return entry.snapshot;
    } finally {
      if (!preReserved) {
        release(group, 1);
        notify();
      }
    }
  };

  const spawn = (backendName: BackendName, task: SpawnTask) => spawnInternal(backendName, task, false);

  const spawnBatch = async (
    backendName: BackendName,
    tasks: ReadonlyArray<SpawnTask>,
  ): Promise<ReadonlyArray<SubagentSnapshot>> => {
    if (tasks.length === 0) return [];
    const limit = Math.min(...tasks.map((task) => task.maxConcurrent));
    const groups = new Set(tasks.map((task) => task.concurrencyGroup ?? "default"));
    if (groups.size !== 1) {
      throw new SpawnError({ message: "A batch must use one concurrency group." });
    }
    const group = [...groups][0]!;
    if (disposed) {
      throw new SpawnError({ message: "Subagent manager is shutting down." });
    }
    if (runningCount(group) + reservedIn(group) + tasks.length > limit) {
      throw new ConcurrencyLimitError({
        message: `Cannot start ${tasks.length} tasks atomically: ${runningCount(group)} running and ${reservedIn(group)} reserved with maxConcurrent ${limit}.`,
      });
    }
    reserve(group, tasks.length);

    const started: SubagentSnapshot[] = [];
    try {
      const results = await Promise.all(
        tasks.map(async (task) => {
          const snapshot = await spawnInternal(backendName, task, true);
          started.push(snapshot);
          return snapshot;
        }),
      );
      return results;
    } catch (error) {
      for (const snapshot of started) rollingBack.add(snapshot.id);
      await Promise.all(
        started.map(async (snapshot) => {
          const entry = entries.get(snapshot.id);
          if (!entry) return;
          entries.delete(snapshot.id);
          await withTimeout(entry.session.interrupt(), STOP_TIMEOUT_MS);
          await withTimeout(closeEntry(entry), STOP_TIMEOUT_MS);
        }),
      );
      for (const snapshot of started) rollingBack.delete(snapshot.id);
      notify();
      throw error;
    } finally {
      release(group, tasks.length);
      notify();
    }
  };

  const waitFor = async (
    ids: ReadonlyArray<string>,
    onPending?: (pending: string[]) => void,
    signal?: AbortSignal,
  ): Promise<void> => {
    const unique = [...new Set(ids)];
    addInterest(unique);
    try {
      while (true) {
        const pending = unique.filter((id) => {
          const entry = entries.get(id);
          return entry?.snapshot.status === "running" || entry?.restarting === true;
        });
        if (pending.length === 0) return;
        onPending?.(pending);
        await nextChange(signal);
      }
    } finally {
      releaseInterest(unique);
      pruneSettled();
    }
  };

  /** Interrupt one running entry, force-closing its session after 5s. */
  const abortEntry = async (entry: Entry): Promise<void> => {
    if (entry.snapshot.status !== "running") return;
    const outcome = await withTimeout(entry.session.interrupt(), STOP_TIMEOUT_MS);
    if (outcome === "timeout") {
      // Settle before closing so the channel-ended fallback cannot win with the wrong reason.
      settle(entry, { _tag: "Interrupted" });
      entry.snapshot.errorText = "Abort deadline exceeded; session was force-disposed";
      notify(entry.snapshot.id);
      await withTimeout(closeEntry(entry), STOP_TIMEOUT_MS);
    }
  };

  const cancel = async (ids: ReadonlyArray<string>): Promise<ReadonlyArray<CancelResult>> => {
    const unique = [...new Set(ids)];
    const running = unique
      .map((id) => entries.get(id))
      .filter((entry): entry is Entry => entry?.snapshot.status === "running");
    const runningIds = running.map((entry) => entry.snapshot.id);
    // Mark consumed before interrupting so cancellation does not enqueue duplicate follow-ups.
    addInterest(runningIds);
    try {
      await Promise.all(running.map(abortEntry));
      while (running.some((entry) => entry.snapshot.status === "running")) {
        await nextChange();
      }
    } finally {
      releaseInterest(runningIds);
      pruneSettled();
    }
    return unique.map((id) => {
      const snapshot = entries.get(id)?.snapshot;
      return {
        id,
        title: snapshot?.title ?? "?",
        status: snapshot?.status ?? "error",
        cancelled: runningIds.includes(id),
      };
    });
  };

  const send = async (id: string, text: string): Promise<void> => {
    const entry = entries.get(id);
    if (!entry || disposed) {
      throw new SendError({ message: `Subagent "${id}" is no longer tracked.` });
    }
    // Restarting a settled subagent occupies a running slot again; steering does not.
    if (entry.snapshot.status !== "running") {
      if (runningCount(entry.concurrencyGroup) + reservedIn(entry.concurrencyGroup) >= entry.maxConcurrent) {
        throw new SendError({
          message: `Max ${entry.maxConcurrent} Pi subagents can run concurrently; restarting "${id}" would exceed that.`,
        });
      }
      entry.restarting = true;
      const snapshot = entry.snapshot;
      const previous = { status: snapshot.status, settledAt: snapshot.settledAt, errorText: snapshot.errorText };
      snapshot.status = "running";
      snapshot.settledAt = undefined;
      snapshot.errorText = undefined;
      notify(snapshot.id);
      try {
        await entry.session.send(text);
      } catch (error) {
        entry.restarting = false;
        Object.assign(snapshot, previous);
        notify(snapshot.id);
        throw error;
      }
      return;
    }
    await entry.session.send(text);
  };

  const disposeAll = async (): Promise<void> => {
    const all = [...entries.values()];
    for (const entry of all) {
      if (entry.snapshot.status === "running") {
        settle(entry, { _tag: "Interrupted", partialText: latestText(entry.snapshot) }, true);
      }
    }
    disposed = true;
    entries.clear();
    await Promise.all(all.map((entry) => withTimeout(closeEntry(entry), STOP_TIMEOUT_MS)));
    await Promise.all([...cleanups].map((cleanup) => withTimeout(cleanup, STOP_TIMEOUT_MS)));
    notify();
  };

  const view: SubagentReadModel = {
    list: () => [...entries.values()].map((entry) => entry.snapshot),
    active: () => [...entries.values()].map((entry) => entry.snapshot),
    get: (id) => entries.get(id)?.snapshot,
    size: () => entries.size,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeTo: (id, listener) => {
      let set = idListeners.get(id);
      if (!set) {
        set = new Set();
        idListeners.set(id, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) idListeners.delete(id);
      };
    },
    requestSend: (id, text) => {
      void send(id, text).catch(() => undefined);
    },
    requestAbort: (id) => {
      const entry = entries.get(id);
      if (!entry) return;
      // UI-initiated aborts are not "consumed": the failed result still flows back to the parent.
      void abortEntry(entry).catch(() => undefined);
    },
    peerMessages: () => peerMessages,
    recordPeerMessage: (message) => {
      peerMessages.push(message);
      if (peerMessages.length > 256) peerMessages.splice(0, peerMessages.length - 256);
      notify(message.targetId);
    },
    clearWorktree: (id) => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.snapshot.meta = { ...entry.snapshot.meta, worktree: undefined };
      notify(id);
    },
    setOnSettled: (hook) => {
      onSettled = hook;
    },
    setOnUsage: (hook) => {
      onUsage = hook;
    },
  };

  return {
    spawn,
    spawnBatch,
    waitFor,
    cancel,
    send,
    get: (id) => entries.get(id)?.snapshot,
    list: () => [...entries.values()].map((e) => e.snapshot),
    disposeAll,
    view,
  };
}
