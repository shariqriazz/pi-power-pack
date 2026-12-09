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

  // 1) session_before_switch clears active holds immediately.
  deliver.hold("h1", never);
  const beforeSettle = app.hooks.get("agent_before_settle")![0]!;
  const pendingSwitch = beforeSettle({ outcome: "completed", entries: [] }, { hasPendingMessages: () => false });
  app.emit("session_before_switch", { reason: "new" });
  assert.equal(await pendingSwitch, undefined);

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
