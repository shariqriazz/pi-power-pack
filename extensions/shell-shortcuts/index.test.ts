import assert from "node:assert/strict";
import test from "node:test";
import shellShortcutsExtension from "./index.ts";

test("registers /exit as a graceful shutdown alias that aborts active runs", async () => {
  let command: { name: string; definition: any } | undefined;
  shellShortcutsExtension({
    registerCommand(name: string, definition: any) {
      command = { name, definition };
    },
  } as never);

  assert.equal(command?.name, "exit");
  assert.equal(command?.definition.description, "Alias for /quit");

  const idleCalls: string[] = [];
  await command?.definition.handler("", {
    isIdle: () => true,
    abort: () => {
      idleCalls.push("abort");
    },
    shutdown: () => {
      idleCalls.push("shutdown");
    },
  });
  assert.deepEqual(idleCalls, ["shutdown"]);

  const busyCalls: string[] = [];
  await command?.definition.handler("", {
    isIdle: () => false,
    abort: () => {
      busyCalls.push("abort");
    },
    shutdown: () => {
      busyCalls.push("shutdown");
    },
  });
  assert.deepEqual(busyCalls, ["abort", "shutdown"]);
});
