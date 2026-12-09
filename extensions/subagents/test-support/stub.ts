/**
 * Scripted Pi session used only by manager/UI tests. A stub session:
 *
 * - streams a plausible turn (thinking deltas, one fake tool cycle, text
 *   deltas, usage ramp, a final assistant message, RunSettled) so streaming
 *   UI, wait, and footer counters are observable;
 * - supports send() while running (queued-steer rendering) and while idle
 *   (fresh run);
 * - supports interrupt (RunSettled Interrupted);
 * - fails the run when the prompt starts with "FAIL:";
 * - appends every event to a JSONL "session file" in tmpdir.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventChannel, type SubagentBackend, type SubagentSession } from "../src/backend.ts";
import type { BackendName, QueuedMessage, SpawnTask, SubagentEvent, SubagentMeta } from "../src/domain.ts";
import { SendError } from "../src/domain.ts";

export interface StubProfile {
  readonly backend: BackendName;
  readonly defaultModelLabel: string;
  readonly contextWindow: number;
  readonly toolName: string;
  /** Delay between scripted events. */
  readonly cadenceMs: number;
}

const STUB_DIR = path.join(os.tmpdir(), "subagents-stub");
let sessionCounter = 0;

export function makeStubBackend(profile: StubProfile): SubagentBackend {
  return {
    name: profile.backend,
    capabilities: {
      steering: true,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: async () => true,
    spawn: (task) => makeStubSession(profile, task),
  };
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? ""
  );
}

function chunked(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function makeStubSession(profile: StubProfile, task: SpawnTask): Promise<SubagentSession> {
  const sessionId = `stub-${profile.backend}-${++sessionCounter}`;
  const sessionFile = path.join(STUB_DIR, `${sessionId}.jsonl`);

  const state = {
    meta: {
      backend: profile.backend,
      origin: task.origin,
      modelLabel: task.model ?? profile.defaultModelLabel,
      contextWindow: profile.contextWindow,
      sessionFilePath: sessionFile,
      nativeSessionId: sessionId,
    } satisfies SubagentMeta as SubagentMeta,
    pending: [] as string[],
    turnCount: 0,
    closed: false,
    activeController: undefined as AbortController | undefined,
    activeTurn: undefined as Promise<void> | undefined,
  };

  const events = new EventChannel<SubagentEvent>();
  const emit = (event: SubagentEvent) => {
    try {
      fs.appendFileSync(sessionFile, `${JSON.stringify(event)}\n`);
    } catch {
      // The fake session file is best-effort.
    }
    if (event._tag === "MetaChanged") {
      state.meta = { ...state.meta, ...event.meta };
    }
    events.push(event);
  };

  const queuedView = (): ReadonlyArray<QueuedMessage> =>
    state.pending.map((text) => ({ text, kind: "steer" as const }));

  const runTurn = async (userText: string, turn: number, signal: AbortSignal) => {
    const pause = () => sleep(profile.cadenceMs, signal);
    emit({ _tag: "RunStarted" });
    const failing = userText.trimStart().startsWith("FAIL:");

    const thinking = "Looking at the task and planning an approach...";
    for (const delta of chunked(thinking, 16)) {
      emit({ _tag: "AssistantDelta", kind: "thinking", delta });
      await pause();
    }

    const toolId = `${sessionId}-tool-${turn}`;
    const argsPreview = `{"command":"ls ${task.cwd}"}`;
    emit({
      _tag: "AssistantMessage",
      parts: [
        { type: "thinking", text: thinking },
        { type: "text", text: `I'll run ${profile.toolName} to look around first.` },
        { type: "toolCall", toolId, name: profile.toolName, argsPreview },
      ],
    });
    emit({ _tag: "ToolStart", toolId, name: profile.toolName, argsPreview });
    await pause();
    emit({ _tag: "ToolUpdate", toolId, outputPreview: "src docs package.json" });
    await pause();
    emit({ _tag: "ToolEnd", toolId, name: profile.toolName, isError: false, outputPreview: "src docs package.json" });
    emit({
      _tag: "UsageChanged",
      tokens: Math.min(profile.contextWindow, 2400 * (turn + 1)),
      contextWindow: profile.contextWindow,
    });

    if (failing) {
      await pause();
      emit({
        _tag: "RunSettled",
        outcome: {
          _tag: "Failed",
          errorText: `[stub:${profile.backend}] task failed as requested by FAIL: prefix`,
        },
      });
      return;
    }

    const finalText =
      `[stub:${profile.backend}] completed: ${firstLine(userText).slice(0, 200)}\n\n` +
      `This is a stubbed ${profile.backend} subagent turn ${turn + 1}. ` +
      `The real backend integration will replace this scripted output.`;
    for (const delta of chunked(finalText, 24)) {
      emit({ _tag: "AssistantDelta", kind: "text", delta });
      await pause();
    }
    emit({ _tag: "AssistantMessage", parts: [{ type: "text", text: finalText }] });
    emit({
      _tag: "UsageChanged",
      tokens: Math.min(profile.contextWindow, 2400 * (turn + 1) + 900),
      contextWindow: profile.contextWindow,
    });
    emit({
      _tag: "RunSettled",
      outcome: {
        _tag: "Completed",
        finalText,
        usageRecords: [
          {
            provider: "test-provider",
            model: "test-model",
            usage: {
              input: 100 * (turn + 1),
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 100 * (turn + 1) + 10,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        ],
      },
    });
  };

  let draining = false;
  const drain = () => {
    if (draining || state.closed) return;
    draining = true;
    void (async () => {
      try {
        while (!state.closed && state.pending.length > 0) {
          const text = state.pending.shift()!;
          emit({ _tag: "QueueChanged", queued: queuedView() });
          emit({ _tag: "UserMessage", text });
          const turn = state.turnCount++;
          const controller = new AbortController();
          state.activeController = controller;
          const run = runTurn(text, turn, controller.signal).catch(() => {
            if (!state.closed) emit({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
          });
          state.activeTurn = run;
          await run;
          state.activeController = undefined;
          state.activeTurn = undefined;
        }
      } finally {
        draining = false;
      }
    })();
  };

  const submit = async (text: string) => {
    if (state.closed) throw new SendError({ message: "Subagent session is closed." });
    state.pending.push(text);
    if (state.activeTurn) emit({ _tag: "QueueChanged", queued: queuedView() });
    drain();
  };

  try {
    fs.mkdirSync(STUB_DIR, { recursive: true });
  } catch {
    // Best-effort.
  }
  emit({ _tag: "MetaChanged", meta: state.meta });
  await submit(task.prompt);

  return {
    meta: () => state.meta,
    subscribe: (listener, onEnd) => events.subscribe(listener, onEnd),
    send: submit,
    interrupt: async () => {
      const hadQueued = state.pending.length > 0;
      state.pending = [];
      emit({ _tag: "QueueChanged", queued: [] });
      if (state.activeController) {
        state.activeController.abort();
        await state.activeTurn;
      } else if (hadQueued) {
        emit({ _tag: "RunSettled", outcome: { _tag: "Interrupted" } });
      }
    },
    dispose: async () => {
      state.closed = true;
      state.pending = [];
      state.activeController?.abort();
      await state.activeTurn?.catch(() => undefined);
      events.end();
    },
  };
}
