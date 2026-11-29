// Row pins: server truth (websocket/pin-store.ts) riding list payloads as a
// per-row `pinned` flag -- no localStorage, no client-side prune. The toggle
// flips optimistically; broadcasts reconcile, a refusal reverts on the next
// payload. Sorting pinned rows is the renderer's job (sessions.tsx).
import { reactiveState } from "../utils.ts";
import { getChat } from "../session.ts";
import type { LogInfo } from "./sessions.tsx";

export const pinnedIdsAtom = reactiveState<Set<string>>(new Set());

/** Atoms the app's render effect must subscribe to. */
export const pinsAtoms = [pinnedIdsAtom];

/** Rehydrate from a list payload: the flags on the rows present win outright
 *  (optimistic flips reconcile, other tabs land). Rows absent from a payload
 *  are left alone -- they belong to the other list; dead rows go via the
 *  delete broadcasts. */
export function applyPinnedFlags(rows: Array<{ id: string; pinned?: boolean }>): void {
  const current = pinnedIdsAtom();
  const next = new Set(current);
  for (const row of rows) {
    if (row.pinned === true) next.add(row.id);
    else next.delete(row.id);
  }
  if (next.size !== current.size || [...next].some((id) => !current.has(id))) {
    pinnedIdsAtom(next);
  }
}

/** A LOGS_LISTED frame ships the COMPLETE cold-pin truth, so a mark it
 *  cannot attest was unpinned somewhere -- sweep ALL marks, not just the
 *  visible rows (a stale one would badge the row the next page ships). A
 *  row's own flag counts; liveIds never sweep -- their marks ride the
 *  SESSIONS payload. (logPins is the wholesale re-derive; this is the
 *  frame path over a partial row set.) */
export function sweepPinMarks(
  frameRows: LogInfo[],
  attestedColdPins: ReadonlySet<string>,
  liveIds: ReadonlySet<string>,
): void {
  const attested = new Set(attestedColdPins);
  for (const r of frameRows) if (r.pinned === true) attested.add(r.id);
  const pinMarks = pinnedIdsAtom();
  const stale = [...pinMarks].filter((id) => !attested.has(id) && !liveIds.has(id));
  if (stale.length > 0) {
    const next = new Set(pinMarks);
    for (const id of stale) next.delete(id);
    pinnedIdsAtom(next);
  }
}

/** Forget a pin whose row just died (sessionDeleted / logDeleted). */
export function dropPinnedId(id: string): void {
  const current = pinnedIdsAtom();
  if (!current.has(id)) return;
  const next = new Set(current);
  next.delete(id);
  pinnedIdsAtom(next);
}

export function togglePinned(id: string): void {
  const pinned = !pinnedIdsAtom().has(id);
  const next = new Set(pinnedIdsAtom());
  if (pinned) next.add(id);
  else next.delete(id);
  pinnedIdsAtom(next);
  getChat()?.setPinned(id, pinned);
}
