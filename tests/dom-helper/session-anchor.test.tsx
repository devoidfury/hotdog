/// <reference lib="dom.iterable" />
// The deep-link landing seam on the dom-helper DOM: a log page rendered
// against a FULL-LOG base stamps its rows, revealEntryIndex lands on the
// first row at or past the target (and says so by missing when the target is
// older than everything on screen), and a page rendered with no base stamps
// nothing -- the transcript is identical either way.

import { describe, it, expect, beforeEach } from "bun:test";
import { createMessageList, type MessageListManager } from "@extensions/webui/ui/chat/message-list.ts";

let container: HTMLElement;
let ml: MessageListManager;

beforeEach(() => {
  container = document.createElement("div");
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  ml = createMessageList(container);
});

const entry = (source: string, content: string) =>
  ({ ts: "2024-01-01T00:00:00Z", session_id: "s", source, content }) as never;

const stamps = (): Array<string | undefined> =>
  [...container.children].map((el) => (el as HTMLElement).dataset.entryIndex);

describe("renderLogEntries entry stamping", () => {
  it("stamps each entry's first row with its FULL-LOG index", () => {
    // A page whose first entry is line 10 of the log.
    ml.renderLogEntries(
      [entry("input", "q1"), entry("llm", "a1"), entry("input", "q2")],
      10,
    );
    // The footer bar under a1 renders too, and carries no entry stamp.
    expect(stamps()).toEqual(["10", "11", undefined, "12"]);
  });

  it("an entry that renders nothing stamps nothing; the next row takes its place", () => {
    // tool_result renders a tool block, compaction a notice: neither is a
    // message row, and bookkeeping sources render nothing at all.
    ml.renderLogEntries(
      [entry("input", "q1"), entry("token_usage", ""), entry("llm", "a2")],
      4,
    );
    expect(stamps()).toEqual(["4", "6"]);
  });

  it("a page with no base stamps nothing (an epoch view has no position)", () => {
    ml.renderLogEntries([entry("input", "q1"), entry("llm", "a1")]);
    expect(stamps()).toEqual([undefined, undefined]);
  });
});

describe("revealEntryIndex (the deep-link landing)", () => {
  it("lands on the row stamped with the target and flashes it", () => {
    ml.renderLogEntries([entry("input", "q1"), entry("llm", "a1"), entry("input", "q2")], 7);
    expect(ml.revealEntryIndex(8)).toBe(true);
    const flashed = [...container.querySelectorAll(".search-flash")];
    expect(flashed).toHaveLength(1);
    expect((flashed[0] as HTMLElement).dataset.entryIndex).toBe("8");
    expect(
      (flashed[0] as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls,
    ).toEqual([{ block: "center" }]);
  });

  it("an index between two entries lands on the NEXT row (the entry itself never renders)", () => {
    ml.renderLogEntries([entry("input", "q1"), entry("llm", "a1")], 3);
    // Target 4 is the llm entry; 3.5-style gaps resolve to the row at or past.
    expect(ml.revealEntryIndex(3)).toBe(true);
    expect((container.querySelector(".search-flash") as HTMLElement).dataset.entryIndex).toBe("3");
  });

  it("a target older than everything on screen is a MISS, not a landing on the top", () => {
    ml.renderLogEntries([entry("input", "q1"), entry("llm", "a1")], 20);
    expect(ml.revealEntryIndex(4)).toBe(false);
    expect(container.querySelectorAll(".search-flash")).toHaveLength(0);
  });

  it("a target past the last stamp lands the newest stamped row (the bookkeeping era-tail)", () => {
    // The era-tail case: the window ENDS at the target, and the target is a
    // bookkeeping entry that renders no row -- stamps end at 8, target is 9.
    // The honest landing is the visible tail (row 8), not the unreachable
    // note: paging older could never reach a newer target.
    ml.renderLogEntries(
      [entry("input", "q1"), entry("llm", "a1"), entry("token_usage", "")],
      7,
    );
    expect(stamps()).toEqual(["7", "8"]); // the token_usage entry renders nothing
    expect(ml.revealEntryIndex(9)).toBe(true);
    const flashed = [...container.querySelectorAll(".search-flash")];
    expect(flashed).toHaveLength(1);
    expect((flashed[0] as HTMLElement).dataset.entryIndex).toBe("8");
    expect(
      (flashed[0] as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls,
    ).toEqual([{ block: "center" }]);
  });

  it("a past-the-tail target still misses when NOTHING renders (no row to land)", () => {
    ml.renderLogEntries([entry("token_usage", ""), entry("token_usage", "")], 3);
    expect(stamps()).toEqual([]);
    expect(ml.revealEntryIndex(5)).toBe(false);
    expect(container.querySelectorAll(".search-flash")).toHaveLength(0);
  });

  it("an unstamped transcript never lands", () => {
    ml.handleUserMessage({ content: "live row" });
    expect(ml.revealEntryIndex(0)).toBe(false);
  });
});