// The pin ledger's pure half. The setPinned round-trip and broadcast
// reconciliation ride the oracle in tests/dom-helper/app-sidebar.test.tsx.
import { describe, it, expect, beforeEach } from "bun:test";
import {
  pinnedIdsAtom,
  applyPinnedFlags,
  sweepPinMarks,
  dropPinnedId,
  togglePinned,
} from "@extensions/webui/ui/sidebar/pins.ts";
import type { LogInfo } from "@extensions/webui/ui/sidebar/sessions.tsx";

const logRow = (id: string, pinned = false): LogInfo => ({
  id,
  createdAt: 1,
  lastActivityAt: 1,
  messageCount: 1,
  ...(pinned ? { pinned: true } : {}),
});

beforeEach(() => {
  pinnedIdsAtom(new Set());
});

describe("applyPinnedFlags", () => {
  it("hydrates marks from row flags and drops flags that went false", () => {
    applyPinnedFlags([{ id: "a", pinned: true }, { id: "b" }]);
    expect([...pinnedIdsAtom()].sort()).toEqual(["a"]);
    applyPinnedFlags([{ id: "a" }]);
    expect(pinnedIdsAtom().size).toBe(0);
  });
  it("leaves rows absent from the payload alone (they belong to the other list)", () => {
    applyPinnedFlags([{ id: "a", pinned: true }]);
    applyPinnedFlags([{ id: "b", pinned: true }]);
    expect([...pinnedIdsAtom()].sort()).toEqual(["a", "b"]);
  });
  it("writes nothing when the flags change nothing (no spurious repaint)", () => {
    applyPinnedFlags([{ id: "a", pinned: true }]);
    const before = pinnedIdsAtom();
    applyPinnedFlags([{ id: "a", pinned: true }]);
    expect(pinnedIdsAtom()).toBe(before);
  });
});

describe("sweepPinMarks", () => {
  it("sweeps marks the frame cannot attest, keeps attested and live ones", () => {
    pinnedIdsAtom(new Set(["p1", "p2", "live1"]));
    sweepPinMarks([logRow("r1")], new Set(["p1"]), new Set(["live1"]));
    expect([...pinnedIdsAtom()].sort()).toEqual(["live1", "p1"]);
  });
  it("a row's own pinned flag counts as attestation", () => {
    pinnedIdsAtom(new Set(["p9"]));
    sweepPinMarks([logRow("p9", true)], new Set(), new Set());
    expect([...pinnedIdsAtom()]).toEqual(["p9"]);
  });
});

describe("dropPinnedId / togglePinned", () => {
  it("drops only the named mark; an absent id keeps the set identity", () => {
    pinnedIdsAtom(new Set(["a", "b"]));
    dropPinnedId("a");
    expect([...pinnedIdsAtom()].sort()).toEqual(["b"]);
    const before = pinnedIdsAtom();
    dropPinnedId("gone");
    expect(pinnedIdsAtom()).toBe(before);
  });
  it("flips the optimistic mark without a live chat", () => {
    togglePinned("x");
    expect(pinnedIdsAtom().has("x")).toBe(true);
    togglePinned("x");
    expect(pinnedIdsAtom().has("x")).toBe(false);
  });
});
