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
 * Does this task row's transition count as catch-up activity: a status
 * change (a settle IS a status change) or a questionPending flip. A
 * first-seen row (no previous) is NOT one on this channel: the task feed's
 * first frame for a task is a spawn announcement, and the approved
 * enumeration covers transitions of known work. The sidecar channel reads
 * first-seen rows differently -- a first-seen DURABLE row is a record that
 * reached terminal while away (chat.ts's observeSidecarStamps).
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