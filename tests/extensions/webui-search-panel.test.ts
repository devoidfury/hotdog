// The search atom's state transitions. The round-trip (searchLogs, the hit
// reveal, the focus handoffs) needs the socket and the DOM and rides the
// oracle in tests/dom-helper/app-logs.test.tsx.
import { describe, it, expect, beforeEach } from "bun:test";
import {
  searchAtom,
  openSearch,
  closeSearch,
  onSearchQuery,
  onSearchResults,
} from "@extensions/webui/ui/sidebar/search-panel.ts";

beforeEach(() => {
  closeSearch();
});

describe("openSearch / closeSearch", () => {
  it("close resets the whole state (the panel unmounts empty next time)", () => {
    openSearch();
    expect(searchAtom().open).toBe(true);
    closeSearch();
    expect(searchAtom()).toEqual({ open: false, query: "", pending: false, results: null });
  });
});

describe("onSearchQuery", () => {
  it("a blank query settles immediately: mirrored, not pending, no results", () => {
    openSearch();
    onSearchQuery("   ");
    expect(searchAtom().query).toBe("   ");
    expect(searchAtom().pending).toBe(false);
    expect(searchAtom().results).toBe(null);
  });
  it("a real query mirrors and arms the debounce; the close cancels it", () => {
    openSearch();
    onSearchQuery("needle");
    expect(searchAtom().query).toBe("needle");
    expect(searchAtom().pending).toBe(true);
    closeSearch(); // cancels the debounce timer (no dangling request)
    expect(searchAtom().pending).toBe(false);
  });
});

describe("onSearchResults", () => {
  it("a reply for a superseded request id is dropped", () => {
    openSearch();
    onSearchResults(-42, "q", []);
    expect(searchAtom().results).toBe(null);
    expect(searchAtom().pending).toBe(false);
  });
});
