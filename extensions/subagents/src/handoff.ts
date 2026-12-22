import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { settlementDelivery } from "../../shared/settlement-delivery.ts";
import { ownedByAnotherProcess, type ArchivedSubagent } from "./catalog.ts";
import { resolveProfile, type SubagentConfig } from "./config.ts";
import type { SubagentSnapshot } from "./domain.ts";
import type { SubagentManagerShape } from "./manager.ts";

const BINDING = "pi-fusion-sidekick";
interface Binding {
  session: string;
  cwd: string;
  stream: string;
  policy: string;
  id: string;
}

/** A binding is parent-owned. The cross-session catalog alone never authorizes automatic reuse. */
function bindingFor(ctx: ExtensionContext, stream: string) {
  const session = ctx.sessionManager.getSessionId();
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type !== "custom" || entry.customType !== BINDING) continue;
    const data = entry.data as Binding | undefined;
    if (data?.session === session && data.cwd === ctx.cwd && data.stream === stream && typeof data.id === "string")
      return data;
  }
  return undefined;
}

export function createHandoffs(pi: ExtensionAPI, deliver: ReturnType<typeof settlementDelivery>) {
  const dispatching = new Set<string>();
  const holds = new Map<string, () => void>();
  const dependent = new Set<string>();
  const questions = new Set<string>();

  function release(id: string) {
    holds.get(id)?.();
    holds.delete(id);
  }
  function releaseAll() {
    for (const id of [...holds.keys()]) release(id);
  }
  function hold(id: string) {
    if (!dependent.has(id) || questions.size > 0) return;
    release(id);
    // Keep the run open at settlement, never inside execute(): the lead must be free to answer questions.
    deliver.hold(`subagent:${id}`, new Promise<void>((resolve) => holds.set(id, resolve)));
  }
  function reholdAll() {
    if (questions.size > 0) return;
    for (const id of dependent) hold(id);
  }
  function finish(id: string) {
    release(id);
    dependent.delete(id);
    questions.delete(id);
    reholdAll();
  }

  async function dispatch(
    ctx: ExtensionContext,
    manager: SubagentManagerShape,
    config: SubagentConfig,
    stream: string,
    message: string,
    options: { background: boolean; preferDirect: boolean },
    lookup: (id: string) => ArchivedSubagent | undefined,
    start: (resumeFrom?: string) => Promise<SubagentSnapshot>,
  ) {
    if (dispatching.has(stream))
      throw new Error("A handoff for this workstream is already starting. Combine its instructions.");
    dispatching.add(stream);
    try {
      const profile = resolveProfile(config, { agentType: "sidekick" });
      const policy = createHash("sha256")
        .update(
          JSON.stringify({
            ...profile,
            model: profile.model ?? (ctx.model && `${ctx.model.provider}/${ctx.model.id}`),
            thinking: profile.thinking ?? pi.getThinkingLevel(),
            trusted: ctx.isProjectTrusted(),
            review: config.fusionReviewTurns ?? 40,
          }),
        )
        .digest("hex");
      const previous = bindingFor(ctx, stream);
      const live = previous && manager.view.get(previous.id);
      const liveSendable = Boolean(previous && manager.view.isLiveSendable(previous.id));
      const record = previous && lookup(previous.id);
      if (record && ownedByAnotherProcess(record)) {
        throw new Error(
          `Sidekick ${record.id} is running in another Pi session. Wait for it to finish or continue there.`,
        );
      }
      const reuse =
        previous?.policy === policy &&
        (live ?? record)?.cwd === ctx.cwd &&
        (live?.meta.agentType ?? record?.agentType) === "sidekick" &&
        (live?.meta.capability ?? record?.capability) === profile.capability &&
        Boolean(
          liveSendable || (record?.sessionFile && statSync(record.sessionFile, { throwIfNoEntry: false })?.isFile()),
        );
      // Even a matching model pair must not put a second writer in a busy workstream.
      if (live?.status === "running") {
        if (!reuse)
          throw new Error(`Sidekick ${live.id} is still running under different settings. Finish or stop it first.`);
      } else if (options.preferDirect) {
        return undefined;
      }
      let snap: SubagentSnapshot;
      if (reuse && live && liveSendable) {
        await manager.send(live.id, message);
        snap = manager.view.get(live.id)!;
      } else {
        snap = await start(reuse ? previous.id : undefined);
      }
      if (!reuse)
        pi.appendEntry<Binding>(BINDING, {
          session: ctx.sessionManager.getSessionId(),
          cwd: ctx.cwd,
          stream,
          policy,
          id: snap.id,
        });
      if (options.background) {
        dependent.delete(snap.id);
        release(snap.id);
      } else if (snap.status === "running") {
        dependent.add(snap.id);
        hold(snap.id);
      }
      return { snap, reused: reuse };
    } finally {
      dispatching.delete(stream);
    }
  }

  return {
    dispatch,
    finish,
    hold,
    question(id: string) {
      questions.add(id);
      releaseAll();
    },
    answered(id: string) {
      questions.delete(id);
      reholdAll();
    },
    clear() {
      for (const id of holds.keys()) release(id);
      dependent.clear();
      questions.clear();
      dispatching.clear();
    },
  };
}
