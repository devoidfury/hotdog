import { HOOKS, type HookSystem } from "./hooks.ts";
import type { Agent, TurnEndReason } from "./agent.ts";
import type { ToolResult } from "./tool-executor.ts";

export interface TurnRecorderDeps {
  hooks: HookSystem;
  /** Agent reference -- every TURN_START/TURN_END payload carries it (session-log, CLI, compaction). */
  agent: Agent;
  /** Dynamic getter -- this run's kind for the TURN_START payload ("input"/"continuation"). */
  turnKind: () => "input" | "continuation";
}

/**
 * Turn-lifecycle recording seam (same pattern as ToolExecutor): the run loop
 * calls begin(iteration) at each iteration start and end(...) on every exit path;
 * the seam owns the TURN_START/TURN_END hook emissions. The session-log extension
 * consumes the hooks unchanged -- the open-turn durability protocol (turn_started
 * fsynced before the turn's first LLM call, turn_end when the turn stops)
 * reads these payloads, so the seam preserves their shape.
 */
export class TurnRecorder {
  #deps: TurnRecorderDeps;

  constructor(deps: TurnRecorderDeps) {
    this.#deps = deps;
  }

  /**
   * Emit TURN_START for one iteration. Awaited by the caller, so the
   * session-log's turn_started fsync lands before the turn's first LLM call
   * (a crash mid-turn leaves an open turn auto-resume can continue).
   */
  async begin(iteration: number): Promise<void> {
    await this.#deps.hooks.notifyHooks(HOOKS.TURN_START, {
      turnIndex: iteration,
      timestamp: Date.now(),
      agent: this.#deps.agent,
      kind: this.#deps.turnKind(),
    });
  }

  /**
   * Emit TURN_END when a turn's iteration stops. One continuation owner per
   * turn end: handlers that enqueue the next input (loop re-fires, handoff
   * plans) claim first; a failed claim means another handler owns this turn
   * and enqueuing would double up.
   */
  async end(
    iteration: number,
    message: string,
    toolResults: ToolResult[],
    stopped: boolean,
    cancelled = false,
    reason: TurnEndReason,
  ): Promise<void> {
    let claimed = false;
    const claimTurn = (): boolean => {
      if (claimed) return false;
      claimed = true;
      return true;
    };
    await this.#deps.hooks.notifyHooks(HOOKS.TURN_END, {
      turnIndex: iteration,
      message,
      toolResults,
      stopped,
      cancelled,
      reason,
      agent: this.#deps.agent,
      claimTurn,
    });
  }
}

export function createTurnRecorder(deps: TurnRecorderDeps): TurnRecorder {
  return new TurnRecorder(deps);
}
