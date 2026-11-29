import type { Message } from "@core/context/message.ts";
import { sessionsDir, isSafeSessionId } from "@core/session/session-log.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface BatonEntry {
  /** The stashed recent window, replayed verbatim into the continuation. */
  popped: Message[];
  /** True once the handoff has happened and a fresh context awaits the replay. */
  replayPending: boolean;
}

/**
 * Live baton state per session: the recent-window stash pass-the-baton
 * hands the continuation (a popped tail, or the notice-append snapshot),
 * best-effort mirrored to `<session-id>.baton.json` and overwritten on
 * each baton pass. The reader side (handoff into a new session) is
 * intentionally not wired here: replay runs from the live map.
 *
 * Keyed by REAL sessionId only (M-26): one store is shared across every
 * session, so a fallback key ("default") would let one agent without a
 * sessionId replay another's popped tail. Agents with no sessionId are
 * declined the tail-pop entirely (see _performCompaction).
 */
export class BatonStore {
  private live = new Map<string, BatonEntry>();

  /**
   * The live entry for a session, or undefined. The returned object IS
   * the stored one: callers flip `replayPending` on it in place.
   */
  get(sessionId: string | null | undefined): BatonEntry | undefined {
    return sessionId ? this.live.get(sessionId) : undefined;
  }

  /**
   * Mirror the file first, then (re)set the live entry with
   * `replayPending` false. A failed mirror only warns: the live map still
   * carries the tail.
   */
  async stash(sessionId: string | null | undefined, popped: Message[]): Promise<void> {
    await this.mirror(sessionId, popped);
    if (sessionId) this.live.set(sessionId, { popped, replayPending: false });
  }

  /**
   * Rewrite the file mirror without touching the live entry (the entry
   * object is shared, so its `replayPending` flag survives a refresh).
   * One file per session so concurrent sessions popping at once cannot
   * clobber each other's stash.
   */
  async mirror(sessionId: string | null | undefined, popped: Message[]): Promise<void> {
    const path = this.pathFor(sessionId);
    if (!path) {
      logger.warn(
        `[compaction] baton stash skipped: unsafe session id ${JSON.stringify(String(sessionId).slice(0, 80))}`,
      );
      return;
    }
    try {
      await mkdir(sessionsDir(), { recursive: true });
      await writeFile(
        path,
        JSON.stringify(
          {
            ts: new Date().toISOString(),
            session_id: sessionId ?? null,
            messages: popped.map((m) => m.toJSON()),
          },
          null,
          2,
        ) + "\n",
      );
    } catch (err) {
      logger.warn(`[compaction] baton stash failed: ${formatError(err)}`);
    }
  }

  /**
   * Drop the baton for good: forget the live entry and unlink its mirror
   * so an abandoned tail cannot outlive the session that popped it.
   */
  async drop(agent: { sessionId?: string | null }): Promise<void> {
    if (agent.sessionId) this.live.delete(agent.sessionId);
    await this.removeMirror(agent.sessionId);
  }

  /**
   * Path of the per-session stash file, or null when the id is missing or
   * not a safe file name. Applies the same id guard sessionLog uses for
   * the .jsonl logs: a crafted session id must not escape the sessions
   * dir through join().
   */
  private pathFor(sessionId: string | null | undefined): string | null {
    if (!sessionId || !isSafeSessionId(sessionId)) return null;
    return join(sessionsDir(), `${sessionId}.baton.json`);
  }

  /** Best-effort removal of the stash file once its tail is replayed or dropped. */
  private async removeMirror(sessionId: string | null | undefined): Promise<void> {
    const path = this.pathFor(sessionId);
    if (!path) return;
    try {
      await unlink(path);
    } catch {
      // Missing or already gone: nothing to clean.
    }
  }
}

/**
 * Formats the narrated summary as the plan message of the fresh session,
 * mirroring the handoff tool's contract (title + plan + continuation
 * note) without depending on that extension.
 */
export function formatBatonPlanMessage(summary: string): string {
  return [
    "# Baton handoff",
    "",
    "## Status",
    summary,
    "",
    "_The previous session hit its context limit and handed off mid-session. Its most recent turns are appended below verbatim. Continue the work directly; do not restart it from scratch._",
  ].join("\n");
}
