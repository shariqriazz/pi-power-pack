import assert from "node:assert/strict";
import test from "node:test";
import { settlementDelivery } from "./settlement-delivery.ts";

function harness() {
  const hooks = new Map<string, Array<(...args: any[]) => any>>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
  } as never;
  const emit = (name: string, ...args: any[]) => {
    for (const handler of hooks.get(name) ?? []) handler(...args);
  };
  return { pi, hooks, sent, emit };
}

const result = (name: string) => ({ customType: name, content: `${name} finished`, display: true });
const start = (app: ReturnType<typeof harness>, sessionManager = {}) => {
  app.emit("session_start", {}, { sessionManager });
  return sessionManager;
};

test("idle settlement starts one custom model turn without user or follow-up delivery", () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  start(app);
  deliver(result("terminal"));

  assert.deepEqual(app.sent, [
    {
      message: result("terminal"),
      options: { triggerTurn: true },
    },
  ]);
});

test("active-parent settlements wait locally and flush together at the safe idle edge", () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  start(app);
  app.emit("agent_start", {});
  deliver(result("terminal"));
  deliver(result("subagent"));
  assert.deepEqual(app.sent, []);

  app.emit("agent_settled", {});
  assert.deepEqual(app.sent, [
    { message: result("terminal"), options: { triggerTurn: false } },
    { message: result("subagent"), options: { triggerTurn: true } },
  ]);
});

test("separately loaded extension copies share one coordinator for the same session", async () => {
  // Pi loads each extension entrypoint through its own module instance.
  const copy = (await import(
    `./settlement-delivery.ts?copy=${Date.now()}`
  )) as typeof import("./settlement-delivery.ts");
  const firstApp = harness();
  const secondApp = harness();
  const first = settlementDelivery(firstApp.pi);
  const second = copy.settlementDelivery(secondApp.pi);
  const sessionManager = {};
  start(firstApp, sessionManager);
  start(secondApp, sessionManager);
  firstApp.emit("agent_start", {});
  secondApp.emit("agent_start", {});
  first(result("terminal"));
  second(result("subagent"));

  firstApp.emit("agent_settled", {});
  secondApp.emit("agent_settled", {});
  assert.deepEqual(firstApp.sent, [
    { message: result("terminal"), options: { triggerTurn: false } },
    { message: result("subagent"), options: { triggerTurn: true } },
  ]);
  assert.deepEqual(secondApp.sent, []);
});

test("shutdown drops pending output instead of waking a replaced session", () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  start(app);
  app.emit("agent_start", {});
  deliver(result("terminal"));
  app.emit("session_shutdown", {});
  app.emit("agent_settled", {});
  assert.deepEqual(app.sent, []);
});

test("session switch, abort signal, and hold ceiling release agent_before_settle holds", async () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  start(app);
  app.emit("agent_start", {});
  const never = new Promise<void>(() => {});

  // 1) session_before_switch clears active holds immediately without waiting HOLD_POLL_MS.
  deliver.hold("h1", never);
  const beforeSettle = app.hooks.get("agent_before_settle")![0]!;
  const pendingSwitch = beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false });
  const switchedAt = Date.now();
  app.emit("session_before_switch", { reason: "new" });
  assert.equal(await pendingSwitch, undefined);
  assert.ok(Date.now() - switchedAt < 100, "session_before_switch must wake agent_before_settle immediately");

  // 2) An abort signal on agent_before_settle exits immediately.
  const controller = new AbortController();
  deliver.hold("h2", never);
  const pendingAbort = beforeSettle(
    { outcome: "completed", entries: [], signal: controller.signal },
    { hasPendingMessages: () => false },
  );
  controller.abort();
  assert.equal(await pendingAbort, undefined);

  // 3) maxHoldMs bounds an unresolved hold.
  deliver.hold("h3", never, 20);
  const pendingTimeout = beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false });
  assert.equal(await pendingTimeout, undefined);
});

test("aborted settlement clears holds and records pending messages without starting a turn", async () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  let idle = true;
  app.emit("session_start", {}, { sessionManager: {}, isIdle: () => idle });
  app.emit("agent_start", {});
  idle = false;
  const never = new Promise<void>(() => {});
  deliver.hold("h-abort", never);
  deliver(result("terminal"), "k1");

  const beforeSettle = app.hooks.get("agent_before_settle")![0]!;
  assert.equal(await beforeSettle({ outcome: "aborted", entries: [] }, { hasPendingMessages: () => false }), undefined);

  idle = true;
  app.emit("agent_settled", { aborted: true });
  assert.deepEqual(app.sent, [{ message: result("terminal"), options: { triggerTurn: false } }]);

  // Next completed turn must not be wedged by the aborted turn's hold.
  app.emit("agent_start", {});
  idle = false;
  const startedAt = Date.now();
  assert.equal(
    await beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false }),
    undefined,
  );
  assert.ok(Date.now() - startedAt < 100, "aborted hold must not leak into subsequent turns");
});

test("flush does not run while ctx.isIdle() is false even before agent_start", () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  let idle = false;
  app.emit("session_start", {}, { sessionManager: {}, isIdle: () => idle });
  deliver(result("first"), "first");
  deliver(result("second"), "second");
  assert.deepEqual(app.sent, []);

  idle = true;
  app.emit("agent_settled", {});
  assert.deepEqual(app.sent, [
    { message: result("first"), options: { triggerTurn: false } },
    { message: result("second"), options: { triggerTurn: true } },
  ]);
});

test("property (P-01): settlementDelivery invariants hold across random lifecycle sequences", async () => {
  let seed = 0x51a7c0de;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  for (let trial = 0; trial < 40; trial++) {
    const app = harness();
    const deliver = settlementDelivery(app.pi);
    let idle = true;
    let shutdown = false;
    app.emit("session_start", {}, { sessionManager: {}, isIdle: () => idle });
    const beforeSettle = app.hooks.get("agent_before_settle")![0]!;

    let seq = 0;
    const deliveredKeys = new Set<string>();
    const withdrawnKeys = new Set<string>();
    const activeKeys: string[] = [];
    let holdSeq = 0;
    const resolveHoldMap = new Map<string, () => void>();
    let sentAfterShutdown = 0;
    let flushedWhileBusy = 0;

    const recordNewSent = (fromIndex: number, expectNoTriggerTurn = false) => {
      for (let i = fromIndex; i < app.sent.length; i++) {
        const entry = app.sent[i]!;
        if (shutdown) sentAfterShutdown++;
        if (!idle) flushedWhileBusy++;
        if (expectNoTriggerTurn) assert.equal(entry.options?.triggerTurn, false);
        const key = entry.message.customType as string;
        assert.equal(withdrawnKeys.has(key), false, `withdrawn key ${key} must not be delivered`);
        assert.equal(deliveredKeys.has(key), false, `key ${key} delivered twice`);
        deliveredKeys.add(key);
      }
    };

    for (let step = 0; step < 50; step++) {
      const action = next() % 10;
      const beforeCount = app.sent.length;

      if (action <= 2) {
        // deliver
        const key = `k-${trial}-${++seq}`;
        activeKeys.push(key);
        deliver(result(key), key);
        recordNewSent(beforeCount);
      } else if (action === 3 && activeKeys.length > 0) {
        // withdraw
        const idx = next() % activeKeys.length;
        const key = activeKeys.splice(idx, 1)[0]!;
        deliver.withdraw(key);
        if (!deliveredKeys.has(key)) withdrawnKeys.add(key);
      } else if (action === 4) {
        // hold
        const hkey = `h-${++holdSeq}`;
        deliver.hold(
          hkey,
          new Promise<void>((resolve) => {
            resolveHoldMap.set(hkey, resolve);
          }),
          20,
        );
      } else if (action === 5) {
        // agent_start
        idle = false;
        app.emit("agent_start", {});
      } else if (action === 6) {
        // toggle idle without agent_start (simulating preflight _prepareRun())
        idle = (next() & 1) === 0;
      } else if (action === 7) {
        // agent_before_settle (aborted or completed after resolving holds)
        const aborted = (next() & 1) === 0;
        if (!aborted) {
          for (const resolve of resolveHoldMap.values()) resolve();
          resolveHoldMap.clear();
        }
        const res = await beforeSettle(
          { outcome: aborted ? "aborted" : "completed", entries: [] },
          { hasPendingMessages: () => false },
        );
        if (res?.entries) {
          assert.equal(shutdown, false);
          for (const entry of res.entries) {
            const key = entry.customType as string;
            assert.equal(withdrawnKeys.has(key), false);
            assert.equal(deliveredKeys.has(key), false);
            deliveredKeys.add(key);
          }
        }
      } else if (action === 8) {
        // agent_settled (aborted or normal)
        const aborted = (next() & 1) === 0;
        idle = (next() & 3) !== 0; // mostly idle, occasionally still busy (e.g. compacting)
        app.emit("agent_settled", { aborted });
        recordNewSent(beforeCount, aborted);
        if (aborted && !shutdown) {
          // Verify no holds remain after aborted settlement.
          const t0 = Date.now();
          await beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false });
          assert.ok(Date.now() - t0 < 100);
        }
      } else if (action === 9) {
        // switch / fork / shutdown
        const sub = next() % 3;
        if (sub === 0) app.emit("session_before_switch", { reason: "new" });
        else if (sub === 1) app.emit("session_before_fork", {});
        else {
          shutdown = true;
          app.emit("session_shutdown", {});
        }
      }
    }

    assert.equal(sentAfterShutdown, 0);
    assert.equal(flushedWhileBusy, 0);
  }
});

test("rejected hold promise settles without throwing and flushes queued messages", async () => {
  const app = harness();
  const deliver = settlementDelivery(app.pi);
  start(app);
  app.emit("agent_start", {});
  let rejectHold!: (err: Error) => void;
  deliver.hold(
    "h-reject",
    new Promise<void>((_resolve, reject) => {
      rejectHold = reject;
    }),
  );
  deliver(result("terminal"), "k-reject");

  const beforeSettle = app.hooks.get("agent_before_settle")![0]!;
  const pending = beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false });
  rejectHold(new Error("boom"));
  const res = await pending;
  assert.equal(res?.continue, true);
  assert.equal(res?.entries.length, 1);
  assert.equal(res?.entries[0]?.customType, "terminal");
});
