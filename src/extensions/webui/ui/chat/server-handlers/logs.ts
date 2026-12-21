// RECENT LOGS domain: the list frames (membership watermark gen-gated), the
// durable-log reads (peek/observe + the lazy-history pages), log deletion,
// and the whole-dir search reply.

import type { ServerHandler } from "./context.ts";
import { normalizeLogListCursor } from "../chat-messages.ts";
import type { LogInfo } from "../../sidebar/sessions.tsx";
import { seedRunState, turnSettled } from "../../run-state.ts";

export const logsHandlers: {
  logsListed: ServerHandler<"logsListed">;
  logRowAdded: ServerHandler<"logRowAdded">;
  logRowRemoved: ServerHandler<"logRowRemoved">;
  logPins: ServerHandler<"logPins">;
  loadOlderLogsResult: ServerHandler<"loadOlderLogsResult">;
  logViewed: ServerHandler<"logViewed">;
  loadOlderResult: ServerHandler<"loadOlderResult">;
  logDeleted: ServerHandler<"logDeleted">;
  searchResults: ServerHandler<"searchResults">;
} = {
  logsListed(ctx, data) {
    // Merge head + pinnedLogs into one row list (wire-arrival order,
    // dedupe by id, first copy wins). The window meta is the server's
    // attestation, never a client guess. DELTA frames (full:false) share
    // the merge but NOT the reset: they carry rows strictly newer than the
    // held cursor (prepend-and-keep-the-seam), so no olderCursor/hasOlder
    // rides them.
    const delta = data.full === false;
    if (delta && !ctx.acceptLogsGen(data.gen, 0)) {
      // Mismatch (or no held watermark yet): this delta cannot be trusted
      // complete -- drop it and re-attest full; its rows ride the full
      // reply anyway.
      ctx.reattestLogsFull();
      return;
    }
    const rows: LogInfo[] = [];
    const seen = new Set<string>();
    for (const row of [...data.logs, ...(data.pinnedLogs ?? [])]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    if (delta) {
      ctx.onLogsUpdate?.(rows, {
        hasOlder: false,
        olderCursor: null,
        pinnedIds: new Set((data.pinnedLogs ?? []).map((r) => r.id)),
      }, true);
      return;
    }
    // FULL frame: the authoritative reset. Adopt the watermark as-is
    // (absent/garbage gen -- hand-fired or old-shape frame -- leaves
    // no watermark to continue, exactly like a fresh socket).
    ctx.logsGen = typeof data.gen === "string" && ctx.splitLogsGen(data.gen) !== null
      ? data.gen
      : null;
    ctx.logsFullReattestPending = false;
    ctx.onLogsUpdate?.(rows, {
      hasOlder: data.hasOlder === true,
      olderCursor: normalizeLogListCursor(data.olderCursor),
      pinnedIds: new Set((data.pinnedLogs ?? []).map((r) => r.id)),
    }, false);
    return;
  },
  logRowAdded(ctx, data) {
    // Targeted demote push. No full frame landed on this socket yet:
    // the row rides it; drop quietly. Watermark gap: drop the push and
    // re-attest full (the single row cannot patch a hole).
    if (ctx.logsGen === null) return;
    if (!ctx.acceptLogsGen(data.gen, 1)) {
      ctx.reattestLogsFull();
      return;
    }
    ctx.onLogRowAdded?.(data.row);
    return;
  },
  logRowRemoved(ctx, data) {
    if (ctx.logsGen === null) return;
    if (!ctx.acceptLogsGen(data.gen, 1)) {
      ctx.reattestLogsFull();
      return;
    }
    ctx.onLogRowRemoved?.(data.sessionId);
    return;
  },
  logPins(ctx, data) {
    // Complete pin-store set; no gen involvement (pins ride their own
    // frame). Non-string entries are garbage, not marks: filter plain.
    if (Array.isArray(data.pinnedIds)) {
      ctx.onLogPins?.(data.pinnedIds.filter((id): id is string => typeof id === "string"));
    }
    return;
  },
  loadOlderLogsResult(ctx, data) {
    // Older-page reply, correlated by requestId (the searchLogs
    // doctrine): the app owns the in-flight id and drops stale frames.
    ctx.onOlderLogs?.(data.requestId, data);
    return;
  },
  logViewed(ctx, data) {
    // Enter log-view mode: live-session transcript events are dropped
    // (LOG_VIEW_SINK) until the next attach or the log's death. A subagent
    // transcript on screen ends here too -- browse modes are exclusive.
    ctx.viewedLogId = data.logId;
    // The named state flips BEFORE the app callback (the app renders
    // the pane and its banner from the same render pass): this read
    // opened a PEEK if and only if one was armed for this exact id (a
    // search hit on a live session); every other logViewed is a plain
    // OBSERVE. The socket's attached session is deliberately NOT
    // touched -- that is the whole point of peek.
    {
      const peeking = ctx.peekTargetId === data.logId;
      ctx.peekTargetId = null;
      // The pane's KIND follows the SUBJECT on screen, attested the way
      // sessionCreated attests an attach's: a worker log's read names it,
      // and ANY other subject CLEARS it -- a peek away from a live worker
      // view must not keep the worker's chrome naming a session that is
      // no longer on screen. Deliberately NOT keyed on data.logId ===
      // sessionIdAtom(): a position view of the ATTACHED session is still
      // a windowed read.
      const viewKind = data.kind === "subagent" ? "subagent" : null;
      ctx.sessionKindAtom(viewKind);
      ctx.sessionParentAtom(typeof data.parentSessionId === "string" ? data.parentSessionId : null);
      // The readouts name the SUBJECT's own attested trio; a field the row
      // does not attest reads unset, never the attached session's leftover.
      // No source rung is durably attested on a cold read, so the pill's
      // suffix has none.
      if (viewKind === "subagent") {
        ctx.currentProfileAtom(typeof data.profile === "string" ? data.profile : "");
        ctx.currentModelAtom(typeof data.currentModel === "string" ? data.currentModel : "");
        ctx.reasoningEffortAtom(
          typeof data.effectiveReasoningEffort === "string" ? data.effectiveReasoningEffort : null,
        );
        ctx.reasoningSourceAtom(null);
      }
      ctx.sessionViewAtom({
        mode: peeking ? "peeking" : "observing",
        attachedId: ctx.sessionIdAtom(),
        subjectId: data.logId,
        workerView: viewKind === "subagent",
        note: null,
      });
    }
    // The page's FULL-LOG base: a position view attests it directly, an
    // epoch view derives it from the window's pair (absent = the page
    // holds everything). The app renders the entries against it.
    const fullLogBase =
      typeof data.oldestIndex === "number"
        ? ctx.viewAtFullLog
          ? data.oldestIndex
          : data.oldestIndex + (typeof data.epochToken === "number" ? data.epochToken : 0)
        : undefined;
    ctx.messageList?.setRenderSession?.(data.logId);
    ctx.onLogViewed?.(data.logId, data.entries, fullLogBase);
    // Chip seed (run-state.ts): the viewed log's tail attests its last turn's
    // commit -- a v2 log's clean commit IS a turn_end record carrying status
    // "completed" (session-log's TURN_END hook), so that tail seeds the chip
    // done and it persists while this log is on screen (seedRunState rides no
    // clear timer). Attestation limit: a durable log records neither a
    // turn-end reason nor a per-entry error beyond turn_end's own status, so
    // a viewed log can attest "last turn committed", never "last turn
    // failed"; a failed turn keeps claiming error through the live seam.
    // Anything else -- a token_usage tail (turn open or log cut mid-turn), a
    // cancelled/error turn_end, a v1 log without turn records -- attests
    // nothing: clear any seeded glyph (the switch-away half of the contract).
    const tail: { source?: string; content?: unknown } | undefined =
      data.entries[data.entries.length - 1];
    const turnStatus =
      tail && typeof tail.content === "object" && tail.content !== null
        ? (tail.content as { status?: unknown }).status
        : undefined;
    if (tail?.source === "turn_end" && turnStatus === "completed") seedRunState("done");
    else turnSettled();
    ctx.refreshEditAffordances();
    ctx.attestSubSessions(data.subSessions, ctx.seek?.target.kind === "entry" ? ctx.seek.target.entryIndex : undefined);
    // Lazy history (after the app clear+render, which resets the
    // manager's trigger state): the window head and its epoch token are
    // the server's, not a client guess.
    ctx.historyWindow =
      data.hasOlder === true && typeof data.oldestIndex === "number"
        ? {
            id: data.logId,
            oldestIndex: data.oldestIndex,
            epochToken: typeof data.epochToken === "number" ? data.epochToken : null,
            fullLog: ctx.viewAtFullLog,
          }
        : null;
    ctx.olderInFlight = null;
    ctx.messageList?.setHasOlder(ctx.historyWindow !== null);
    // Search seek: land ON the matched message (or page to it, or say
    // it never lands) now that the window's first page is rendered.
    if (ctx.seek !== null && ctx.seek.id === data.logId) ctx.advanceSeek();
    return;
  },
  loadOlderResult(ctx, data) {
    // Older-page reply, correlated by requestId (the searchLogs doctrine).
    // Stale/duplicate ids drop; a page for a transcript the pane left
    // mid-flight drops by id too. Prepend happens through the manager's
    // anchoring seam (renderOlderEntries) -- never the live-event sink,
    // never dirties the replay cursor.
    if (data.requestId !== ctx.olderInFlight) return;
    ctx.olderInFlight = null;
    const held = ctx.historyWindow;
    if (!held || (typeof data.logId === "string" && data.logId !== held.id)) return;
    if (data.error !== undefined || !Array.isArray(data.entries)) {
      if (data.code === "epoch_moved") {
        // The epoch moved under the held window (a mid-socket /rewind,
        // /undo, or /clear): the held index means a DIFFERENT entry now.
        // Never re-hit it -- close the seam; the next attach/navigation
        // re-attests.
        ctx.logger.warn("[chat] loadOlder epoch moved; seam closed:", data.error);
        ctx.historyWindow = null;
        ctx.messageList?.setHasOlder(false);
        // A closed seam ends the seek too -- honestly, not silently.
        ctx.settleSeekUnreachable(held.id);
        return;
      }
      // Honest refusal (bad index / dead log): the window stands, the
      // in-flight slot is free, the next scroll-up edge retries. A seek
      // in flight on this id ends the same way: the view says so.
      ctx.logger.warn("[chat] loadOlder refused:", data.error ?? "malformed reply");
      ctx.settleSeekUnreachable(held.id);
      return;
    }
    // The page's base in the space this window holds: full-log for a
    // position view, epoch-relative plus the epoch for every other.
    const base =
      typeof data.oldestIndex === "number"
        ? held.fullLog
          ? data.oldestIndex
          : data.oldestIndex + (typeof data.epochToken === "number" ? data.epochToken : held.epochToken ?? 0)
        : undefined;
    if (data.entries.length > 0) {
      ctx.messageList?.setRenderSession?.(held.id);
      ctx.messageList?.renderOlderEntries(data.entries, base, held.id);
    }
    ctx.historyWindow =
      data.hasOlder === true && typeof data.oldestIndex === "number"
        ? {
            id: held.id,
            oldestIndex: data.oldestIndex,
            epochToken: typeof data.epochToken === "number" ? data.epochToken : held.epochToken,
            fullLog: held.fullLog,
          }
        : null;
    ctx.messageList?.setHasOlder(ctx.historyWindow !== null);
    // Seek continues through the pages: land if the needle rendered,
    // page once more while the seam is open, else say it never lands.
    if (ctx.seek !== null && ctx.seek.id === held.id) ctx.advanceSeek();
    return;
  },
  logDeleted(ctx, data) {
    if (data.logId === ctx.viewedLogId) {
      ctx.viewedLogId = null;
      // The eras belonged to the dead log. Left standing, the next stepper
      // click aims their range at whichever session is attached instead.
      ctx.subSessionsAtom(null);
      // The viewed subject died: the named state falls back to the
      // socket's attachment (the app re-attaches on this same event); a
      // seek against the dead log ends honestly.
      ctx.settleSeekUnreachable(data.logId);
      ctx.sessionViewAtom({
        mode: "attached",
        attachedId: ctx.sessionIdAtom(),
        subjectId: null,
        workerView: ctx.sessionViewAtom().workerView,
        note: null,
      });
    }
    // The prune is right regardless of the watermark (the log is dead
    // everywhere), but a STAMPED frame whose gen does not continue the
    // held one still owes a full re-attest for whatever moved inside the
    // gap. The requester receives BOTH the direct send and the broadcast
    // stamped identically: an already-applied gen claims nothing (a
    // no-op), and the guard's `!==` keeps a TRUE gap (or a backwards
    // step) re-attesting. An unstamped frame (hand-fired or old-shape)
    // carries no watermark claim: no adopt, no mismatch, no request.
    if (typeof data.gen === "string" && ctx.logsGen !== null && data.gen !== ctx.logsGen
      && !ctx.acceptLogsGen(data.gen, 1)) {
      ctx.reattestLogsFull();
    }
    ctx.onLogDeleted?.(data.logId);
    return;
  },
  searchResults(ctx, data) {
    // Not session-scoped (a whole-dir scan); correlated purely by the
    // request id the app echoes back. No transcript side effects.
    ctx.onSearchResults?.(data.requestId, data.query, data.results);
    return;
  },
};
