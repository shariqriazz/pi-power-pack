import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SettlementMessage = Parameters<ExtensionAPI["sendMessage"]>[0];
interface DeliverSettlement {
  /** Queue a result; `key` lets the sender withdraw it before it is delivered. */
  (message: SettlementMessage, key?: string): void;
  /** Drop a queued, undelivered result, for example one the model already read through a tool. */
  withdraw(key: string): void;
  /**
   * Keep the run from settling until `done` resolves, so the work's result reaches the model in the
   * same run. A new user message, session switch, abort signal, or maxHoldMs ceiling cancels every hold.
   */
  hold(key: string, done: Promise<void>, maxHoldMs?: number): void;
}

type SessionKey = object;

interface HoldEntry {
  done: Promise<void>;
  deadline: number;
}

interface Coordinator {
  parentActive: boolean;
  shuttingDown: boolean;
  isIdle: () => boolean;
  pending: Array<{ message: SettlementMessage; key?: string }>;
  holds: Map<string, HoldEntry>;
  wakeHoldWaiters: Set<() => void>;
  clearHolds(): void;
  flush(triggerTurn?: boolean): void;
}

const HOLD_POLL_MS = 250;
// Finite ceiling so a misclassified server/watcher or stuck job can never wedge a session forever.
const DEFAULT_MAX_HOLD_MS = 30 * 60 * 1_000;

// Pi loads every extension entrypoint through its own module instance, so the
// per-session coordinators live on a process-wide registry. Otherwise each
// extension would flush its own queue and start its own turn.
const REGISTRY_KEY = Symbol.for("shariq-pi-extensions/settlement-delivery/v1");
const coordinators: WeakMap<SessionKey, Coordinator> =
  ((globalThis as Record<symbol, unknown>)[REGISTRY_KEY] as WeakMap<SessionKey, Coordinator> | undefined) ??
  (((globalThis as Record<symbol, unknown>)[REGISTRY_KEY] = new WeakMap<SessionKey, Coordinator>()) as WeakMap<
    SessionKey,
    Coordinator
  >);

function createCoordinator(pi: ExtensionAPI): Coordinator {
  const coordinator: Coordinator = {
    parentActive: false,
    shuttingDown: false,
    isIdle: () => true,
    pending: [],
    holds: new Map(),
    wakeHoldWaiters: new Set(),
    clearHolds() {
      coordinator.holds.clear();
      for (const wake of coordinator.wakeHoldWaiters) wake();
      coordinator.wakeHoldWaiters.clear();
    },
    flush(triggerTurn = true) {
      if (
        coordinator.parentActive ||
        coordinator.shuttingDown ||
        !coordinator.isIdle() ||
        coordinator.pending.length === 0
      ) {
        return;
      }
      const batch = coordinator.pending.splice(0);
      for (const { message } of batch.slice(0, -1)) {
        pi.sendMessage(message, { triggerTurn: false });
      }
      pi.sendMessage(batch.at(-1)!.message, { triggerTurn });
    },
  };
  return coordinator;
}

/**
 * Coordinate asynchronous results across every suite extension in one Pi
 * session. Results that settle during a parent run stay in a private local
 * queue; Pi never renders them as queued user/follow-up input. At
 * agent_before_settle they are appended together and continue the same run, so
 * hosts never see the session settle with a result waiting. Results that cannot
 * continue the run, or arrive while idle, start exactly one turn at the idle edge.
 */
export function settlementDelivery(pi: ExtensionAPI): DeliverSettlement {
  let coordinator: Coordinator | undefined;
  let sessionKey: SessionKey | undefined;

  pi.on("session_start", (_event, ctx) => {
    sessionKey = (ctx.sessionManager ?? ctx) as SessionKey;
    coordinator = coordinators.get(sessionKey);
    if (!coordinator) {
      coordinator = createCoordinator(pi);
      coordinators.set(sessionKey, coordinator);
    }
    coordinator.isIdle = typeof ctx.isIdle === "function" ? () => ctx.isIdle() : () => true;
    coordinator.parentActive = false;
    coordinator.shuttingDown = false;
  });
  pi.on("agent_start", () => {
    if (coordinator) coordinator.parentActive = true;
  });
  // Paseo and other hosts treat agent_settled as "done", so held results must start their turn
  // before it: from agent_before_settle, inside the same run.
  // Release holds before session replacement (/new, /resume, /fork) so Pi's abort() never deadlocks waiting on a hold.
  const clearHolds = () => {
    coordinator?.clearHolds();
  };
  pi.on("session_before_switch", clearHolds);
  pi.on("session_before_fork", clearHolds);

  pi.on("agent_before_settle", async (event, ctx) => {
    const active = coordinator;
    if (!active || active.shuttingDown) return;
    if (event.outcome === "aborted") {
      active.clearHolds();
      return;
    }
    // Pi does not yet pass an AbortSignal into agent_before_settle; holds still release on
    // outcome="aborted", pending user messages, session switch/fork, or maxHoldMs.
    const signal = (event as { signal?: AbortSignal }).signal ?? ctx.signal;
    while (active.holds.size > 0 && !active.shuttingDown) {
      const now = Date.now();
      for (const [key, entry] of active.holds) {
        if (now >= entry.deadline) active.holds.delete(key);
      }
      if (active.holds.size === 0) break;
      if (ctx.hasPendingMessages() || signal?.aborted) {
        active.clearHolds();
        break;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let wake: (() => void) | undefined;
      try {
        await Promise.race([
          ...[...active.holds.values()].map((entry) => entry.done),
          new Promise<void>((resolve) => {
            wake = () => resolve();
            active.wakeHoldWaiters.add(wake);
            timer = setTimeout(resolve, HOLD_POLL_MS);
            timer.unref?.();
            if (signal) {
              onAbort = () => resolve();
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (wake) active.wakeHoldWaiters.delete(wake);
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
    if (active.shuttingDown || signal?.aborted || active.pending.length === 0) return;
    const batch = active.pending.splice(0);
    return {
      entries: [
        ...event.entries,
        ...batch.map(({ message }) => ({
          type: "custom_message" as const,
          customType: message.customType,
          content: message.content,
          display: message.display ?? true,
          details: message.details,
        })),
      ],
      continue: true,
    };
  });
  pi.on("agent_settled", (event) => {
    if (!coordinator) return;
    coordinator.parentActive = false;
    if ((event as { aborted?: boolean } | undefined)?.aborted) {
      coordinator.clearHolds();
      coordinator.flush(false);
      return;
    }
    coordinator.flush();
  });
  pi.on("session_shutdown", () => {
    if (coordinator) {
      coordinator.shuttingDown = true;
      coordinator.parentActive = false;
      coordinator.pending.length = 0;
      coordinator.clearHolds();
    }
    if (sessionKey) coordinators.delete(sessionKey);
    coordinator = undefined;
    sessionKey = undefined;
  });

  const deliver = ((message: SettlementMessage, key?: string) => {
    // session_start precedes model-owned terminal/subagent work. Fail closed if
    // a malformed host calls delivery before initialization instead of showing
    // asynchronous output as user-authored input.
    if (!coordinator || coordinator.shuttingDown) return;
    coordinator.pending.push({ message, key });
    coordinator.flush();
  }) as DeliverSettlement;
  // A result the model already saw through a tool during the run would otherwise
  // start a turn of its own at the idle edge, only to be dismissed as old.
  deliver.withdraw = (key) => {
    if (!coordinator) return;
    coordinator.pending = coordinator.pending.filter((entry) => entry.key !== key);
  };
  deliver.hold = (key, done, maxHoldMs = DEFAULT_MAX_HOLD_MS) => {
    const active = coordinator;
    if (!active || active.shuttingDown) return;
    const settled = done.then(
      () => undefined,
      () => undefined,
    );
    const entry: HoldEntry = {
      done: settled,
      deadline: Date.now() + Math.max(0, Number.isFinite(maxHoldMs) ? maxHoldMs : DEFAULT_MAX_HOLD_MS),
    };
    active.holds.set(key, entry);
    void settled.then(() => {
      if (active.holds.get(key) === entry) active.holds.delete(key);
    });
  };
  return deliver;
}
