/// <reference lib="dom" />
// The catch-up dot's store: which manager sessions carry subagent activity
// the user has not looked at yet, plus the one rule that decides whether a
// task row's transition counts as catch-up activity. The wiring (the atom,
// the viewing check, the two frame channels) lives in chat.ts next to the
// handlers that drive it; this file is the persisted half and the pure half.
//
// The dot is VIEW state, not wire state: it persists in localStorage so a
// reload keeps a missed settle visible. Every access is swallowed at the
// storage boundary (the thinking-pref doctrine), so a blocked or throwing
// localStorage (private-mode Safari) costs the reload, never the UI.

import type { TaskInfoWire } from "@extensions/websocket/protocol.ts";

/** The persisted dot set's key (the layout-chrome "hotdog.*" naming family). */
const CATCHUP_STORAGE_KEY = "hotdog.catchupDots";
export { CATCHUP_STORAGE_KEY };

function resolveStorage(): Storage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null; // accessing localStorage itself can throw
  }
}

/** The persisted dots; unreadable, unset, or garbage storage means none. */
export function loadCatchupDots(): string[] {
  const s = resolveStorage();
  if (!s) return [];
  try {
    const raw = s.getItem(CATCHUP_STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

/** Best-effort persist: a blocked or quota-full store only costs the reload. */
export function saveCatchupDots(ids: ReadonlySet<string>): void {
  const s = resolveStorage();
  if (!s) return;
  try {
    s.setItem(CATCHUP_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // blocked storage / quota exceeded: the dot still rides this page
  }
}

/**
 * The per-manager "when did the user last look at this card" stamps, the
 * second persisted half. The dot SET alone cannot answer the cross-reload
 * case: after a reload the first stamp for a manager is a BASELINE (arrival
 * is not a transition, or every card with a settled task would light at once),
 * so a settle that landed while the page was closed would be swallowed by its
 * own baseline. The look stamps are what make that settle attributable: it
 * happened AFTER the last look, so it is still owed. Same key family, same
 * guarded accessors, separate key so the dot set's wire shape stays put.
 */
const CATCHUP_VIEWED_KEY = "hotdog.catchupViewedAt";
export { CATCHUP_VIEWED_KEY };

/** The look stamps; unreadable, unset, or garbage storage means none. */
export function loadCatchupViewed(): Record<string, number> {
  const s = resolveStorage();
  if (!s) return {};
  try {
    const raw = s.getItem(CATCHUP_VIEWED_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof ts === "number" && Number.isFinite(ts)) out[id] = ts;
    }
    return out;
  } catch {
    return {};
  }
}

/** Best-effort persist, same swallowed-boundary doctrine as the dot set. */
export function saveCatchupViewed(viewed: Readonly<Record<string, number>>): void {
  const s = resolveStorage();
  if (!s) return;
  try {
    s.setItem(CATCHUP_VIEWED_KEY, JSON.stringify(viewed));
  } catch {
    // blocked storage / quota exceeded: the stamps ride this page only
  }
}

/**
 * Has this row reached a terminal state? The deck's live/settled split spelled
 * out here because the engine must not import a component module for it:
 * anything that is not queued/running reads as settled (the task grammar's
 * completed/failed/cancelled, the sidecar's interrupted, and an adopted
 * card's recorded adopted-* outcomes).
 */
export function isSettledRow(row: TaskInfoWire): boolean {
  return row.status !== "queued" && row.status !== "running";
}

/**
 * Does this task row's transition count as catch-up activity: a status
 * change (a settle IS a status change) or a questionPending flip. A
 * first-seen row (no previous) is NOT one on this channel: the task feed's
 * first frame for a task is a spawn announcement, and the approved
 * enumeration covers transitions of known work. The sidecar channel reads
 * first-seen rows differently -- a first-seen SETTLED row is a record that
 * reached terminal while away (chat.ts's observeSidecarStamps); a first-seen
 * queued/running one is a spawn there too.
 */
export function isCatchupActivity(
  prev: TaskInfoWire | undefined,
  next: TaskInfoWire,
): boolean {
  if (!prev) return false;
  return (
    prev.status !== next.status ||
    (prev.questionPending ?? false) !== (next.questionPending ?? false)
  );
}