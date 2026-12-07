// The named pane-view state (attached / peeking / observing) and the pure
// composer rule derived from it. No DOM, no socket.
// ── Session view state (the one named view-vs-attach surface) ──────────────
// The root confusion is "what is on screen vs what would I be writing to".
// One named state ends the ad-hoc pairing of flags:
// attached is the socket's live session (the default), peeking is a
// read-only view of ANOTHER live session's history opened from a search hit
// (the socket never moved), observing is a durable-log read (cold row,
// settled subagent, cold search hit). The composer capability is a PURE
// function of it -- unit-testable with no DOM, and the only source the
// chrome may read to decide enabled/placeholder/actions.
export type SessionViewMode = "attached" | "peeking" | "observing";

export interface SessionViewState {
  mode: SessionViewMode;
  /** The socket's attached session (what a send would target); null = none. */
  attachedId: string | null;
  /** peeking/observing: the session or log on screen; null when attached. */
  subjectId: string | null;
  /** The attached session is a subagent worker row (the composer steers). */
  workerView: boolean;
  /** Honest note for the current view (e.g. a search match that turned out
   *  to be past the reachable history). Null when there is nothing to say. */
  note: string | null;
}

/** The idle/no-socket view: attached to nothing, composer honest-empty. */
export const ATTACHED_VIEW: SessionViewState = {
  mode: "attached",
  attachedId: null,
  subjectId: null,
  workerView: false,
  note: null,
};

export interface ComposerCapability {
  enabled: boolean;
  placeholder: string;
  actions: {
    send: boolean;
    stop: boolean;
    attach: boolean;
    takeover: boolean;
  };
}

/** The ONE composer rule: attached writes -- interactive sends, worker
 *  rows steer the task; peeking and observing never write, and only
 *  peeking offers the explicit take-over. `connected` is the socket
 *  posture: an interactive disconnect KEEPS the composer enabled (Enter
 *  durably queues to the outbox), but steering a worker row has no queue
 *  -- it waits for the wire. Pure. */
export function composerForView(
  view: SessionViewState,
  connected: boolean = true,
): ComposerCapability {
  if (view.mode === "peeking") {
    return {
      enabled: false,
      placeholder: "Read-only peek -- Take over to write",
      actions: { send: false, stop: false, attach: false, takeover: true },
    };
  }
  if (view.mode === "observing") {
    return {
      enabled: false,
      placeholder: "Read-only log view",
      actions: { send: false, stop: false, attach: false, takeover: false },
    };
  }
  if (view.workerView) {
    return connected
      ? {
          enabled: true,
          placeholder: "Steer the subagent...",
          actions: { send: true, stop: true, attach: false, takeover: false },
        }
      : {
          // Steering rides taskFollowup, which has no durable queue: the
          // posture waits for the wire instead of claiming sent.
          enabled: false,
          placeholder: "Disconnected -- steering waits for the reconnect",
          actions: { send: false, stop: true, attach: false, takeover: false },
        };
  }
  return connected
    ? {
        enabled: true,
        placeholder: "Type a message...",
        actions: { send: true, stop: true, attach: true, takeover: false },
      }
    : {
        enabled: true,
        placeholder: "Disconnected -- Enter queues your prompt for reconnect",
        actions: { send: true, stop: true, attach: true, takeover: false },
      };
}

/** The note a peek/observe view carries when a search seek walked the whole
 *  reachable history and never landed the match (the bytes are below the
 *  epoch view, or in a lane the corpus reads but the window never ships --
 *  the peek says so instead of quietly showing the head). */
export const MATCH_UNREACHABLE_NOTE = "search match not in reachable history";

/** What an opened view must LAND ON: a search needle, or a deep link's
 *  FULL-LOG entry index. One seek driver, two answers. */
export type SeekTarget = { kind: "text"; needle: string } | { kind: "entry"; entryIndex: number };

/** One era of a session log, in FULL-LOG coordinates: [start, end). */
export interface SubSessionRange {
  start: number;
  end: number;
}

/** The sub-session controls' state: the eras the view's log holds and which
 *  one the view is in. Null state = one era (no controls). */
export interface SubSessionNav {
  ranges: SubSessionRange[];
  index: number;
}

/** The note a position view carries when its entry is below everything the
 *  reachable history ships (the bytes are in a sub-session the walk stopped
 *  at, or before the log's first line): the pane says so rather than quietly
 *  showing its head. "Entry", never "message": the index is a FULL-LOG line
 *  and the line it names may well be bookkeeping, while counting messages up
 *  to it would need the whole log on the client -- which is exactly what an
 *  unreachable entry means it does not have. */
export function entryUnreachableNote(entryIndex: number): string {
  return `entry ${entryIndex} is not in reachable history`;
}
