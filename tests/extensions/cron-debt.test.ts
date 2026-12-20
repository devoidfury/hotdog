import { describe, it, expect } from "bun:test";
import { dueSlot } from "@experimental/cron/debt.ts";
import { parseCron } from "@experimental/cron/cron.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

const every5 = parseCron("*/5 * * * *")!;
const daily = parseCron("0 0 * * *")!;
const catchup = 24 * HOUR;

describe("debt ledger: dueSlot", () => {
  it("fires a never-dispatched task on its first slot", () => {
    expect(dueSlot(every5, at(2026, 3, 1, 10, 7), null, catchup) !== null).toBe(true);
  });

  it("does not double-fire the same slot", () => {
    const slot = at(2026, 3, 1, 10, 5);
    expect(dueSlot(every5, slot + 30_000, slot, catchup) !== null).toBe(false);
  });

  it("pays a missed run late, exactly once", () => {
    // Last dispatched 09:50; now 12:07. Slots 09:55..12:05 were missed.
    const now = at(2026, 3, 1, 12, 7);
    expect(dueSlot(every5, now, at(2026, 3, 1, 9, 50), catchup) !== null).toBe(true);
    expect(dueSlot(every5, now, at(2026, 3, 1, 9, 50), catchup)).toBe(at(2026, 3, 1, 12, 5));
    // One fire, then the ledger is current again.
    expect(dueSlot(every5, now + MIN, at(2026, 3, 1, 12, 5), catchup) !== null).toBe(false);
  });

  it("owes nothing when the newest slot fell out of the catchup window", () => {
    // Daily at midnight, now 10:00, 1h window: no slot inside it.
    const now = at(2026, 3, 3, 10, 0);
    expect(dueSlot(daily, now, at(2026, 3, 2, 0, 0), HOUR) !== null).toBe(false);
  });

  it("pays a run that is late but still inside the window", () => {
    // Two midnights were missed; the 24h window still holds today's slot.
    const now = at(2026, 3, 3, 10, 0);
    expect(dueSlot(daily, now, at(2026, 3, 1, 0, 0), catchup) !== null).toBe(true);
    expect(dueSlot(daily, now, at(2026, 3, 1, 0, 0), catchup)).toBe(at(2026, 3, 3, 0, 0));
  });

  it("owes nothing when the schedule has no slot in the window at all", () => {
    const yearly = parseCron("0 0 1 1 *")!;
    expect(dueSlot(yearly, at(2026, 3, 1, 10, 0), null, catchup) !== null).toBe(false);
  });

  it("fires the moment a slot lands, not a tick later", () => {
    const slot = at(2026, 3, 1, 10, 0);
    expect(dueSlot(daily, slot, null, catchup) !== null).toBe(true);
    expect(dueSlot(daily, slot + 999, slot - 1, catchup) !== null).toBe(false);
  });

  it("anchors a never-dispatched task on the first slot at-or-after createdAt", () => {
    const created = at(2026, 3, 1, 15, 0);
    // Created at 15:00 for midnight: today's slot predates creation.
    expect(dueSlot(daily, at(2026, 3, 1, 15, 0), null, catchup, created)).toBeNull();
    expect(dueSlot(daily, at(2026, 3, 2, 0, 0), null, catchup, created)).toBe(at(2026, 3, 2, 0, 0));
  });
});
