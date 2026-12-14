// The log window's pure merge/cursor rules. The paging SEAM itself (the
// in-flight slot, scroll trigger, loadOlderLogs round-trip) needs the socket
// and rides the oracle in tests/dom-helper/app-sidebar.test.tsx.
import { describe, it, expect, beforeEach } from "bun:test";
import { logsAtom, mergeLogRows, heldLogsCursor, applyLogsFrame, onOlderLogsPage } from "@extensions/webui/ui/sidebar/log-window.ts";
import { pinnedIdsAtom } from "@extensions/webui/ui/sidebar/pins.ts";
import type { LogInfo } from "@extensions/webui/ui/sidebar/sessions.tsx";

const row = (id: string, lastActivityAt: number, extra: Partial<LogInfo> = {}): LogInfo => ({
  id,
  createdAt: 0,
  lastActivityAt,
  messageCount: 1,
  ...extra,
});
const ids = (rows: LogInfo[]) => rows.map((r) => r.id);

const WIN = { hasOlder: false, olderCursor: null, pinnedIds: new Set<string>() };

beforeEach(() => {
  logsAtom([]);
  pinnedIdsAtom(new Set());
});

describe("mergeLogRows", () => {
  it("a re-shipped id replaces its held row in place; a new row enters at its comparator place", () => {
    const held = [row("a", 30), row("c", 10)];
    const incoming = [row("b", 20), row("c", 40)];
    expect(ids(mergeLogRows(held, incoming))).toEqual(["c", "a", "b"]);
    // The fresh copy owns the ts (c is now the head).
    expect(mergeLogRows(held, incoming)[0]?.lastActivityAt).toBe(40);
  });
  it("equal timestamps order by id descending (the total order)", () => {
    expect(ids(mergeLogRows([], [row("x", 5), row("y", 5), row("z", 5)]))).toEqual(["z", "y", "x"]);
  });
});

describe("heldLogsCursor", () => {
  it("empty list -> no cursor (chat.ts keeps the bare full-frame request)", () => {
    expect(heldLogsCursor()).toBe(null);
  });
  it("names the newest row's value, unsorted input and all", () => {
    logsAtom([row("b", 50), row("a", 90), row("c", 10)]);
    expect(heldLogsCursor()).toEqual({ lastActivityAt: 90, id: "a" });
  });
});

describe("applyLogsFrame", () => {
  it("a full frame rebuilds from the held pages: its rows land, rows it omits drop", () => {
    logsAtom([row("stale", 100)]); // held by neither the frame nor a page
    applyLogsFrame([row("frame", 90, { pinned: true })], { ...WIN, pinnedIds: new Set(["frame"]) }, false, new Set());
    expect(ids(logsAtom())).toEqual(["frame"]);
    expect([...pinnedIdsAtom()]).toEqual(["frame"]);
  });
  it("a frame cannot attest a mark no row carries: the sweep drops it (unpinned in another tab)", () => {
    logsAtom([row("head", 100)]);
    pinnedIdsAtom(new Set(["ghost"]));
    applyLogsFrame([row("head", 100)], WIN, false, new Set());
    expect(pinnedIdsAtom().size).toBe(0);
  });
  it("live ids never get swept: their marks ride the SESSIONS payload", () => {
    pinnedIdsAtom(new Set(["live1"]));
    applyLogsFrame([row("cold", 5)], WIN, false, new Set(["live1"]));
    expect([...pinnedIdsAtom()]).toEqual(["live1"]);
  });
  it("a delta frame merges the newer rows without re-anchoring at the head-rule exception", () => {
    logsAtom([row("head", 100), row("tail", 1)]);
    applyLogsFrame([row("fresh", 200), row("tail", 1, { pinned: true })], { ...WIN, pinnedIds: new Set(["tail"]) }, true, new Set());
    expect(ids(logsAtom())).toEqual(["fresh", "head", "tail"]);
  });
});

describe("onOlderLogsPage", () => {
  it("drops a reply for a superseded request id (nothing appended, seam stands)", () => {
    logsAtom([row("head", 100)]);
    onOlderLogsPage(undefined, { logs: [row("z", 1)] });
    onOlderLogsPage(3, { requestId: 3, logs: [row("z", 1)] }); // slot idle/other id
    expect(ids(logsAtom())).toEqual(["head"]);
  });
});
