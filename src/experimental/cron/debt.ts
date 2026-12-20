import { latestSlotAtOrBefore, type CronSpec } from "./cron.ts";

/**
 * The missed-run debt rule: a task is due iff the most
 * recent scheduled slot at-or-before now, within the catchup window, is newer
 * than the slot it last dispatched. dueSlot returns that slot, or null when
 * the task is not due -- the single implementation, so callers cannot drift.
 *
 * Anchoring on exact slots is what makes missed runs pay late without
 * double-firing. A tick that arrives 30s after a fire recomputes the same slot,
 * sees `slot > lastDispatch` false, and skips; a process that was down for six
 * hours finds the latest slot inside the window and fires once for it. No
 * dedup window, no counter, no "did I already run this minute" memory.
 */
export function dueSlot(
  spec: CronSpec,
  nowMs: number,
  lastDispatch: number | null,
  catchupMs: number,
  createdAtMs = 0,
): number | null {
  const slot = latestSlotAtOrBefore(spec, nowMs, catchupMs);
  if (slot === null) return null;
  if (lastDispatch !== null) return slot > lastDispatch ? slot : null;
  // Never dispatched: the first fire anchors on the first slot at-or-after
  // creation, so a task made at 15:00 for `0 9 * * *` waits for tomorrow's
  // 09:00 instead of firing today's already-past slot.
  return slot >= createdAtMs ? slot : null;
}
