/**
 * Backend interface for Pi subagent runtimes (in-process SDK and RPC child process).
 */

import type { BackendName, SpawnTask, SubagentEvent, SubagentMeta } from "./domain.ts";

export interface BackendCapabilities {
  /** Can send() steer a live run (vs. only starting a fresh run when idle). */
  readonly steering: boolean;
  readonly modelSelection: boolean;
  readonly reasoningEffort: boolean;
}

/**
 * Buffered single-consumer event channel. Events pushed before `subscribe()`
 * are replayed in order so startup events emitted during `spawn()` are never lost.
 */
export class EventChannel<T> {
  private buffer: T[] = [];
  private listener?: (event: T) => void;
  private onEnd?: () => void;
  private ended = false;

  push(event: T): void {
    if (this.ended) return;
    if (this.listener) this.listener(event);
    else this.buffer.push(event);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const finish = this.onEnd;
    this.listener = undefined;
    this.onEnd = undefined;
    finish?.();
  }

  subscribe(listener: (event: T) => void, onEnd?: () => void): () => void {
    this.listener = listener;
    this.onEnd = onEnd;
    if (this.buffer.length > 0) {
      const queued = this.buffer.splice(0);
      for (const event of queued) {
        if (this.listener !== listener) break;
        listener(event);
      }
    }
    if (this.ended) {
      const finish = this.onEnd;
      this.listener = undefined;
      this.onEnd = undefined;
      finish?.();
    }
    return () => {
      if (this.listener === listener) this.listener = undefined;
      if (this.onEnd === onEnd) this.onEnd = undefined;
    };
  }
}

/**
 * A live subagent session. The manager is the single consumer of events and
 * folds them into the `SubagentSnapshot` everything else reads.
 */
export interface SubagentSession {
  /** Current metadata snapshot. Updates also arrive as MetaChanged events. */
  meta(): SubagentMeta;
  /**
   * Subscribe to all normalized activity. `onEnd` fires once when the session
   * ends. Every run started within the session terminates with a RunSettled event.
   */
  subscribe(listener: (event: SubagentEvent) => void, onEnd?: () => void): () => void;
  /**
   * Steer the active run, or start a fresh run when idle.
   */
  send(text: string): Promise<void>;
  /**
   * Interrupt the active run. Resolves once the backend acknowledges; the
   * corresponding RunSettled(Interrupted) arrives on the event channel.
   */
  interrupt(): Promise<void>;
  /**
   * Tear down the underlying session or process and end the event channel.
   * Safe to call more than once.
   */
  dispose(): Promise<void>;
}

export interface SubagentBackend {
  readonly name: BackendName;
  readonly capabilities: BackendCapabilities;
  /** Probe Pi backend availability. */
  available(): Promise<boolean>;
  /**
   * Spawn a session. Calling `session.dispose()` interrupts/kills the
   * underlying session or process and ends its event channel.
   */
  spawn(task: SpawnTask): Promise<SubagentSession>;
}
