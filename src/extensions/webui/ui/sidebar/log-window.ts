/// <reference lib="dom" />
// The RECENT LOGS pane: rendered rows (logsAtom), the cold lazy-window
// paging, the viewed log, and the pane's close/scroll actions. Server seam:
// handlers-logs.ts coldLogsPayload / handleLoadOlderLogs. The paging
// bookkeeping is plain lets, not atoms: every mutation lands together with
// a logsAtom() write, and the render reads only logsAtom.
import { reactiveState } from "../utils.ts";
import { getChat } from "../session.ts";
import { compareLogRowsDesc, type LogListCursorWire } from "@extensions/websocket/protocol.ts";
import {
  normalizeLogListCursor,
  type LoadOlderLogsPage,
  type LogsListWindowMeta,
} from "../chat/chat-messages.ts";
import { logsListNearBottom, type LogInfo } from "./sessions.tsx";
import { applyPinnedFlags, sweepPinMarks } from "./pins.ts";

export const logsAtom = reactiveState<LogInfo[]>([]);
export const activeLogIdAtom = reactiveState<string | null>(null);

/** Atoms the app's render effect must subscribe to. */
export const logWindowAtoms = [logsAtom, activeLogIdAtom];

// The newest full frame attests the seam (hasOlder + the exclusive cursor);
// older pages ride below the head in arrival order, deduped by id. ONE page
// in flight -- the reply's requestId settles the slot (the searchLogs
// doctrine), a base frame re-attests and frees it.
let logsOlderWindow: LogsListWindowMeta = { hasOlder: false, olderCursor: null, pinnedIds: new Set() };
let logsOlderRows: LogInfo[] = [];
let logsOlderInFlight: number | null = null;
let logsOlderReqSeq = 0;

/** Forget every held older row (auth teardown / window re-attestation). */
export function resetLogsOlderState(): void {
  logsOlderWindow = { hasOlder: false, olderCursor: null, pinnedIds: new Set() };
  logsOlderRows = [];
  logsOlderInFlight = null;
}

/** The newest held row = the `since` position for a delta-cost listLogs
 *  refresh: strictly-newer rows are exactly what the client cannot have
 *  (pinned copies and held pages are older by construction). Empty -> null
 *  -> chat.ts keeps the bare full-frame request. */
export function heldLogsCursor(): LogListCursorWire | null {
  let newest: LogInfo | null = null;
  for (const r of logsAtom()) {
    if (newest === null || compareLogRowsDesc(r, newest) < 0) newest = r;
  }
  return newest === null ? null : { lastActivityAt: newest.lastActivityAt, id: newest.id };
}

/** The cold list's ONE merge rule (every write to logsAtom walks it): a
 *  re-shipped id REPLACES its held row in place (the fresh copy owns it, ts
 *  included), a new row enters at its comparator place, never re-anchored at
 *  the head. The paging seam survives the re-sort because it is a value
 *  {lastActivityAt, id}, not an index. */
export function mergeLogRows(held: LogInfo[], incoming: LogInfo[]): LogInfo[] {
  const byId = new Map(held.map((r) => [r.id, r]));
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort(compareLogRowsDesc);
}

/** A LOGS_LISTED frame (full or delta) lands. Held pages drop rows the
 *  frame re-ships (its copy owns them) and rows that went LIVE (liveIds --
 *  the server lists those under SESSIONS now).
 *
 *  Delta: the seam is UNDISTURBED (delta frames ship no cursor/hasOlder by
 *  doctrine, and the re-sort cannot move it -- the cursor is a value).
 *  Full: the authoritative reset -- pages the frame did not re-ship ride
 *  below, the frame re-attests the seam, and the in-flight slot frees (its
 *  broadcast or reply may have been the page outstanding). */
export function applyLogsFrame(
  logs: LogInfo[],
  win: LogsListWindowMeta,
  delta: boolean,
  liveIds: ReadonlySet<string>,
): void {
  const frameIds = new Set(logs.map((r) => r.id));
  logsOlderRows = logsOlderRows.filter((r) => !frameIds.has(r.id) && !liveIds.has(r.id));
  if (delta) {
    logsAtom(mergeLogRows(logsAtom(), logs));
    applyPinnedFlags(logs);
    sweepPinMarks(logs, win.pinnedIds, liveIds);
    return;
  }
  logsAtom(mergeLogRows(logsOlderRows, logs));
  applyPinnedFlags(logs);
  sweepPinMarks(logs, win.pinnedIds, liveIds);
  logsOlderWindow = win;
  logsOlderInFlight = null;
}

/** The correlated loadOlderLogs reply: any other id is a stale frame from a
 *  superseded page request -- drop it. */
export function onOlderLogsPage(requestId: number | undefined, page: LoadOlderLogsPage): void {
  if (requestId === undefined || requestId !== logsOlderInFlight) return;
  logsOlderInFlight = null;
  const rows = page.logs;
  if (page.error !== undefined || !Array.isArray(rows)) {
    // Honest refusal: nothing appended, the seam stands, the next bottom
    // edge is the retry (no invented retry loop).
    console.warn("[log-window] loadOlderLogs refused:", page.error ?? "malformed reply");
    return;
  }
  const held = new Set(logsAtom().map((r) => r.id));
  const fresh = rows.filter((r) => !held.has(r.id));
  if (fresh.length > 0) {
    logsOlderRows = [...logsOlderRows, ...fresh];
    logsAtom(mergeLogRows(logsAtom(), fresh));
  }
  // The page re-attests the seam; pinnedIds keeps the base frame's
  // attestation (pages carry no pins).
  logsOlderWindow = {
    ...logsOlderWindow,
    hasOlder: page.hasOlder === true,
    olderCursor: normalizeLogListCursor(page.olderCursor),
  };
}

/** Forget one held older-page row: a dead or demoted log must not resurrect
 *  on the next base-frame merge (only the client's page memory has it). */
export function dropHeldRow(id: string): void {
  logsOlderRows = logsOlderRows.filter((r) => r.id !== id);
}

/** Leave any log view: drop the pane pointer and refresh the highlight
 *  through a delta-cost list. */
export function clearLogView(): void {
  activeLogIdAtom(null);
  // The named view state follows the close optimistically; the re-attach
  // re-attests everything.
  getChat()?.clearView();
  getChat()?.listLogs(heldLogsCursor());
}

export function onCloseLogView(): void {
  clearLogView();
  // Re-switching replays history. Also the peek-close: the peek never moved
  // the socket, so sessionIdAtom() is the session to return to and the
  // re-attach flips the view back to attached.
  const currentSessionId = getChat()?.sessionIdAtom();
  if (currentSessionId && getChat()) {
    getChat()!.switchSession(currentSessionId);
  }
}

/** CLAIM the peeked session: chat.takeOver() is guarded to peeking mode and
 *  cannot double-fire while the attach is in flight. */
export function onTakeOverPeek(): void {
  getChat()?.takeOver();
}

/** Leave the worker-session view: back to the delegating manager. Engine-
 *  spawned workers have no parent -- the honest fallback re-switches in
 *  place (a refresh of a view with nowhere to go). */
export function onCloseSubagentView(): void {
  const currentSessionId = getChat()?.sessionIdAtom();
  if (!currentSessionId) return;
  getChat()?.switchSession(getChat()!.sessionParentAtom() ?? currentSessionId);
}

/** The cold list is DESCENDING, so the pane's BOTTOM edge is "older
 *  history". Near it, seam open, no page in flight: ship the one request
 *  allowed (a refusal frees the slot; the next bottom edge is the retry).
 *  A closed seam is silence -- this pane has no "no more" idiom. */
export function onLogsListScroll(): void {
  const el = document.getElementById("log-list");
  if (el === null || !logsListNearBottom(el)) return;
  if (logsOlderInFlight !== null) return;
  const cursor = logsOlderWindow.olderCursor;
  if (!logsOlderWindow.hasOlder || cursor === null) return;
  logsOlderReqSeq++;
  logsOlderInFlight = logsOlderReqSeq;
  getChat()?.loadOlderLogs(logsOlderReqSeq, cursor);
}
