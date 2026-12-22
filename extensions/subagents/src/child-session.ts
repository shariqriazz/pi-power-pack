import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import {
  DefaultResourceLoader,
  getAgentDir,
  ProjectTrustStore,
  SettingsManager,
  type InlineExtension,
  type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

const CHILD_SHUTDOWN_TIMEOUT_MS = 5_000;
const CHILD_LOAD_KEY = Symbol.for("pi-power-pack.subagents.childLoad");
const childLoadStorage = ((globalThis as Record<symbol, unknown>)[CHILD_LOAD_KEY] ??=
  new AsyncLocalStorage<boolean>()) as AsyncLocalStorage<boolean>;

/** True while `createChildResources` is loading extensions for an in-process child session. */
export function isChildResourceLoad(): boolean {
  return childLoadStorage.getStore() === true;
}

/** Tools that headless children must not receive. Everything else stays enabled. */
export const CHILD_EXCLUDED_TOOL_NAMES = [
  "spawn_subagent",
  "wait_subagent",
  "close_subagent",
  "check_subagent",
  "list_subagents",
  "list_subagent_profiles",
  "send_subagent_message",
  "apply_subagent_changes",
  "task",
  "reply_subagent_question",
  "ask_user",
  // Goals belong to the main session; a child's own session has none of its goal state.
  "create_goal",
  "get_goal",
  "update_goal_progress",
  "update_goal",
] as const;

export interface ChildResourceOptions {
  cwd: string;
  projectTrusted: boolean;
  appendSystemPrompt?: string[];
  agentDir?: string;
  /** Child-only extensions, such as a capability guard, loaded beside the normal ones. */
  extensionFactories?: InlineExtension[];
  /** Start without discovered skills, AGENTS.md files, or extensions (inline factories still load). */
  noSkills?: boolean;
  noContextFiles?: boolean;
  noExtensions?: boolean;
}

/** Load normal global/package resources and trust-gated project resources. */
export async function createChildResources(options: ChildResourceOptions) {
  const agentDir = options.agentDir ?? getAgentDir();
  const settingsManager = SettingsManager.create(options.cwd, agentDir, {
    projectTrusted: options.projectTrusted,
  });
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    ...(options.appendSystemPrompt ? { appendSystemPrompt: options.appendSystemPrompt } : {}),
    ...(options.extensionFactories ? { extensionFactories: options.extensionFactories } : {}),
    noSkills: options.noSkills,
    noContextFiles: options.noContextFiles,
    noExtensions: options.noExtensions,
  });
  await childLoadStorage.run(true, () => loader.reload());
  return { loader, settingsManager };
}

/**
 * Same-directory children inherit the live parent decision. An alternate cwd
 * is trusted only when Pi's persisted trust store explicitly trusts it (or a
 * containing directory); unreadable/invalid trust data fails closed.
 */
export function resolveStandaloneChildProjectTrust(options: {
  parentCwd: string;
  childCwd: string;
  parentTrusted: boolean;
  agentDir?: string;
}) {
  if (path.resolve(options.childCwd) === path.resolve(options.parentCwd)) {
    return options.parentTrusted;
  }
  try {
    const trustStore = new ProjectTrustStore(options.agentDir ?? getAgentDir());
    return trustStore.get(options.childCwd) === true;
  } catch {
    return false;
  }
}

interface ChildExtensionRunner {
  hasHandlers(eventType: string): boolean;
  emit(event: SessionShutdownEvent): Promise<unknown>;
}

export interface DisposableChildSession {
  readonly extensionRunner: ChildExtensionRunner;
  dispose(): void;
}

const childShutdowns = new WeakMap<object, Promise<void>>();

export function waitBounded(operation: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([
    operation.then(
      () => undefined,
      () => undefined,
    ),
    timeout,
  ])
    .catch(() => {})
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

/**
 * Emit child session_shutdown once, then dispose once. Hook failures and a
 * bounded hook deadline never prevent disposal.
 */
export function shutdownAndDisposeChildSession(session: DisposableChildSession, options: { timeoutMs?: number } = {}) {
  const existing = childShutdowns.get(session);
  if (existing) return existing;

  const shutdown = (async () => {
    try {
      if (session.extensionRunner.hasHandlers("session_shutdown")) {
        await waitBounded(
          session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          }),
          options.timeoutMs ?? CHILD_SHUTDOWN_TIMEOUT_MS,
        );
      }
    } catch {
      // Extension runner inspection/emission is best-effort during teardown.
    } finally {
      try {
        session.dispose();
      } catch {
        // Disposal is terminal and must remain idempotent for callers.
      }
    }
  })();

  childShutdowns.set(session, shutdown);
  return shutdown;
}
