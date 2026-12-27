/**
 * SubagentManager — owns the registry of running/finished subagents.
 *
 * Each subagent is a `SubagentSession` from a `SubagentBackend` whose normalized
 * event stream folds into a mutable `SubagentSnapshot`. Disposing a subagent
 * stops the underlying session/process and ends its event channel.
 *
 * The manager also exposes a synchronous `SubagentReadModel` so imperative TUI
 * components can read snapshots and issue commands directly.
 */

import type { SubagentBackend, SubagentSession } from "./backend.ts";
import type {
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
import { ConcurrencyLimitError, latestText, SendError, SpawnError } from "./domain.ts";

export const MAX_TRACKED = 64;
const STOP_TIMEOUT_MS = 5_000;
const ERROR_TEXT_MAX_LENGTH = 4_096;

function bounded(text: string) {
  return text.slice(0, ERROR_TEXT_MAX_LENGTH);
}

/** Resolve with `"ok"`, `"error"`, or `"timeout"` before `timeoutMs`. */
function withTimeout(operation: Promise<unknown>, timeoutMs: number): Promise<"ok" | "error" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation.then(
      () => "ok" as const,
      () => "error" as const,
    ),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// --- Internal state -----------------------------------------------------------

/** Mutable snapshot; exposed to readers via the readonly SubagentSnapshot type. */
interface MutableSnapshot {
  id: string;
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
  /** True once the underlying session has closed or ended and can no longer accept `send()`. */
  sessionClosed: boolean;
  /** Idle restart dispatched but RunStarted not folded yet; counts as running
   * so concurrent restarts cannot race past the cap. */
  restarting?: boolean;
}

interface BatchState {
  aborted: boolean;
  deferred: Array<() => void>;
}

// --- Read model ----------------------------------------------------------------

/** Synchronous bridge for the TUI. Snapshots are live objects; do not mutate. */
export interface SubagentReadModel {
  list(): ReadonlyArray<SubagentSnapshot>;
  get(id: string): SubagentSnapshot | undefined;
  /** True when the entry is tracked and its underlying session can still accept live `send()` calls. */
  isLiveSendable(id: string): boolean;
  size(): number;
  /** Any-change notification (footer status, dashboard). */
  subscribe(listener: () => void): () => void;
  /** Per-subagent notification (takeover view). */
  subscribeTo(id: string, listener: () => void): () => void;
  /** Steer/continue a subagent (takeover input); rejects if delivery fails. */
  requestSend(id: string, text: string): Promise<void>;
  /** Fire-and-forget: abort a running subagent (dashboard `x`, takeover). */
  requestAbort(id: string): void;
  /** Flat peer-message audit log for the coordination UI. */
  peerMessages(): ReadonlyArray<PeerMessage>;
  recordPeerMessage(message: PeerMessage): void;
  clearWorktree(id: string): void;
  /**
   * Register the running hook, invoked on every spawn, batch commit, and
   * idle->running restart so persistence tracks running ownership uniformly.
   */
  setOnRunning(hook: ((snaps: ReadonlyArray<SubagentSnapshot>) => void) | undefined): void;
  /**
   * Register the settle hook. `consumed` is true when an active
   * wait_subagent/close_subagent is collecting the result (so it must not also be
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
  spawn(task: SpawnTask): Promise<SubagentSnapshot>;
  /** Atomically reserve capacity for a complete fan-out before starting it. */
  spawnBatch(tasks: ReadonlyArray<SpawnTask>): Promise<ReadonlyArray<SubagentSnapshot>>;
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

export function createSubagentManager(backend: SubagentBackend): SubagentManagerShape {
  const entries = new Map<string, Entry>();
  const waitInterest = new Map<string, number>();
  const rollingBack = new Set<string>();
  const pendingBatch = new Map<string, BatchState>();
  const listeners = new Set<() => void>();
  /** One-shot nextChange waiters, swapped out before invocation so waiters
   * re-registering during notification are not visited in the same sweep. */
  let changeWaiters: Array<() => void> = [];
  const idListeners = new Map<string, Set<() => void>>();
  const cleanups = new Set<Promise<void>>();
  const peerMessages: PeerMessage[] = [];
  let counter = 0;
  // The extension passes catalog-safe ids; the counter serves callers that pass none.
  // A closed non-running entry may be replaced in place when reopening its archived session.
  const allocateId = (preferredId?: string): string => {
    if (preferredId) {
      const existing = entries.get(preferredId);
      if (!existing || (existing.sessionClosed && existing.snapshot.status !== "running")) return preferredId;
    }
    let id: string;
    do id = `sa-${++counter}`;
    while (entries.has(id));
    return id;
  };
  let reserved = 0;
  let disposed = false;
  let onRunning: ((snaps: ReadonlyArray<SubagentSnapshot>) => void) | undefined;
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

  const emitRunning = (snaps: ReadonlyArray<SubagentSnapshot>) => {
    if (disposed || snaps.length === 0) return;
    try {
      onRunning?.(snaps);
    } catch {
      // Persistence is best-effort and must not break lifecycle state.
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

  const runningCount = () =>
    [...entries.values()].filter((entry) => entry.snapshot.status === "running" || entry.restarting === true).length;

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
    entry.sessionClosed = true;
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

  const settle = (entry: Entry, outcome: RunOutcome, options: { persistOnly?: boolean; errorText?: string } = {}) => {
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
        s.errorText = bounded(options.errorText ?? outcome.errorText);
        // Never let a failed run report the previous run's successful output.
        s.finalText = outcome.partialText ?? "";
        break;
      case "Interrupted":
        s.status = "cancelled";
        s.errorText = bounded(options.errorText ?? "Run was aborted");
        s.finalText = outcome.partialText ?? "";
        break;
    }
    s.liveAssistant = undefined;
    entry.liveToolMap.clear();
    s.liveTools = [];
    s.queued = [];
    const consumed = (waitInterest.get(s.id) ?? 0) > 0;
    notify(s.id);

    const deliver = () => {
      if (!disposed && !rollingBack.has(s.id) && outcome.usageRecords?.length) {
        try {
          onUsage?.(s, outcome.usageRecords);
        } catch {
          // Recording usage must never disturb settlement.
        }
      }
      try {
        // During teardown, don't queue results into a shutting-down session.
        if (!disposed && !rollingBack.has(s.id)) onSettled?.(s, consumed || Boolean(options.persistOnly));
      } catch {
        // The parent session may be unavailable; settlement stays final.
      }
    };

    const batch = pendingBatch.get(s.id);
    if (batch) {
      batch.deferred.push(deliver);
    } else {
      deliver();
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

  const spawnInternal = async (task: SpawnTask, preReserved = false, batch?: BatchState): Promise<SubagentSnapshot> => {
    if (!preReserved) {
      if (disposed) {
        throw new SpawnError({ message: "Subagent manager is shutting down." });
      }
      if (runningCount() + reserved >= task.maxConcurrent) {
        throw new ConcurrencyLimitError({
          message: `Max ${task.maxConcurrent} Pi subagents can run concurrently. Let one finish or close one before spawning another. Use /subagents config to change maxConcurrent.`,
        });
      }
      reserved += 1;
    }

    try {
      if (disposed || batch?.aborted) {
        throw new SpawnError({
          message: disposed ? "Subagent manager is shutting down." : "Subagent batch aborted.",
        });
      }
      const session = await backend.spawn(task);
      if (disposed || batch?.aborted) {
        await withTimeout(session.dispose(), STOP_TIMEOUT_MS);
        throw new SpawnError({
          message: disposed ? "Subagent manager shut down while spawning." : "Subagent batch aborted.",
        });
      }

      const id = allocateId(task.preferredId);
      const meta = session.meta();
      const entry: Entry = {
        snapshot: {
          id,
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
        sessionClosed: false,
      };
      entries.set(id, entry);
      if (batch) pendingBatch.set(id, batch);
      else emitRunning([entry.snapshot]);

      entry.unsubscribe = session.subscribe(
        (event) => foldEvent(entry, event),
        () => {
          entry.sessionClosed = true;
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
        reserved = Math.max(0, reserved - 1);
        notify();
      }
    }
  };

  const spawn = (task: SpawnTask) => spawnInternal(task, false);

  const spawnBatch = async (tasks: ReadonlyArray<SpawnTask>): Promise<ReadonlyArray<SubagentSnapshot>> => {
    if (tasks.length === 0) return [];
    const limit = Math.min(...tasks.map((task) => task.maxConcurrent));
    if (disposed) {
      throw new SpawnError({ message: "Subagent manager is shutting down." });
    }
    if (runningCount() + reserved + tasks.length > limit) {
      throw new ConcurrencyLimitError({
        message: `Cannot start ${tasks.length} tasks atomically: ${runningCount()} running and ${reserved} reserved with maxConcurrent ${limit}.`,
      });
    }
    reserved += tasks.length;

    const batch: BatchState = { aborted: false, deferred: [] };
    try {
      const outcomes = await Promise.allSettled(
        tasks.map((task) =>
          spawnInternal(task, true, batch).catch((error) => {
            batch.aborted = true;
            throw error;
          }),
        ),
      );
      const firstRejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      const started = outcomes
        .filter((outcome): outcome is PromiseFulfilledResult<SubagentSnapshot> => outcome.status === "fulfilled")
        .map((outcome) => outcome.value);

      if (firstRejected) {
        batch.aborted = true;
        batch.deferred.length = 0;
        for (const snapshot of started) {
          pendingBatch.delete(snapshot.id);
          rollingBack.add(snapshot.id);
        }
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
        throw firstRejected.reason;
      }

      for (const snapshot of started) pendingBatch.delete(snapshot.id);
      emitRunning(started);
      const deferred = batch.deferred.splice(0);
      for (const run of deferred) run();
      return started;
    } finally {
      reserved = Math.max(0, reserved - tasks.length);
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

  /** Interrupt one running entry, force-closing its session on failure or timeout. */
  const abortEntry = async (entry: Entry): Promise<void> => {
    if (entry.snapshot.status !== "running") return;
    const outcome = await withTimeout(entry.session.interrupt(), STOP_TIMEOUT_MS);
    if (outcome !== "ok") {
      // Settle with the terminal errorText before closing so onSettled sees the real reason
      // and the channel-ended fallback cannot win with the wrong status.
      const errorText =
        outcome === "timeout"
          ? "Abort deadline exceeded; session was force-disposed"
          : "Interrupt failed; session was force-disposed";
      settle(entry, { _tag: "Interrupted", partialText: latestText(entry.snapshot) || undefined }, { errorText });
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
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      while (!disposed && running.some((entry) => entry.snapshot.status === "running")) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await Promise.all(
            running
              .filter((entry) => entry.snapshot.status === "running")
              .map(async (entry) => {
                settle(
                  entry,
                  { _tag: "Interrupted", partialText: latestText(entry.snapshot) || undefined },
                  { errorText: "Abort deadline exceeded; session was force-disposed" },
                );
                await withTimeout(closeEntry(entry), STOP_TIMEOUT_MS);
              }),
          );
          break;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        try {
          await nextChange(controller.signal);
        } catch {
          // Deadline elapsed; loop re-checks and force-settles any remaining runners.
        } finally {
          clearTimeout(timer);
        }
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
    if (entry.sessionClosed) {
      throw new SendError({ message: "Subagent session is closed." });
    }
    // Restarting a settled subagent occupies a running slot again; steering does not.
    if (entry.snapshot.status !== "running") {
      if (runningCount() + reserved >= entry.maxConcurrent) {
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
        if (snapshot.status === "running") {
          Object.assign(snapshot, previous);
        }
        if (error instanceof SendError && /closed/i.test(error.message)) {
          entry.sessionClosed = true;
        }
        notify(snapshot.id);
        throw error;
      }
      if (snapshot.status === "running") emitRunning([snapshot]);
      return;
    }
    try {
      await entry.session.send(text);
    } catch (error) {
      if (error instanceof SendError && /closed/i.test(error.message)) {
        entry.sessionClosed = true;
      }
      throw error;
    }
  };

  const disposeAll = async (): Promise<void> => {
    const all = [...entries.values()];
    for (const entry of all) {
      if (entry.snapshot.status === "running") {
        settle(entry, { _tag: "Interrupted", partialText: latestText(entry.snapshot) }, { persistOnly: true });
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
    get: (id) => entries.get(id)?.snapshot,
    isLiveSendable: (id) => {
      const entry = entries.get(id);
      return Boolean(entry && !entry.sessionClosed && !disposed);
    },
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
    requestSend: (id, text) => send(id, text),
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
    setOnRunning: (hook) => {
      onRunning = hook;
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
