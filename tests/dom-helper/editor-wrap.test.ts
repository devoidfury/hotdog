/// <reference lib="dom" />
// Unit pins for the word-wrap model (editor-wrap.ts): these expectations
// ARE the contract -- chunks move whole, over-capacity chunks split at K,
// whitespace hangs, tab stops count from the row start.

import { describe, it, expect } from "bun:test";
import {
  cellsBetween,
  colAtRowCell,
  lineAtRow,
  lineTops,
  parkTaLeft,
  rowIndexOfCol,
  rowStartCols,
  searchWrapCols,
  selectionSegments,
} from "@extensions/webui/ui/files/editor/editor-wrap.ts";
import { loadWrap, saveWrap, WRAP_STORAGE_KEY } from "@extensions/webui/ui/files/editor/editor.tsx";

const MEM = (): {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
} => {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
};

describe("rowStartCols: the greedy word-boundary pack Chrome paints", () => {
  it("words move whole to the next row", () => {
    expect(rowStartCols("hello world", 7)).toEqual([0, 6]);
    expect(rowStartCols("hello world", 11)).toEqual([0]);
    expect(rowStartCols("aaa bbb ccc", 6)).toEqual([0, 4, 8]);
  });

  it("a chunk longer than a row hard-splits at capacity (no break opportunities)", () => {
    expect(rowStartCols("abcde", 4)).toEqual([0, 4]);
    expect(rowStartCols("abcdefgh", 3)).toEqual([0, 3, 6]);
    // The breaker finds no opportunity in / . , : -- paths hard-split.
    expect(rowStartCols("file.ts", 6)).toEqual([0, 6]);
    expect(rowStartCols("a/b/c/d", 4)).toEqual([0, 4]);
    expect(rowStartCols("1.2.3.4", 3)).toEqual([0, 3, 6]);
    expect(rowStartCols("x=1&&y=2", 6)).toEqual([0, 6]);
  });

  it("a hyphen keeps its chunk and opens the break AFTER it", () => {
    expect(rowStartCols("foo-bar", 4)).toEqual([0, 4]); // the hyphen fits exactly, it stays
    // Never before the hyphen: a stranded '-' takes its own row.
    expect(rowStartCols("ab-cd", 2)).toEqual([0, 2, 3]);
    // Digits on both sides do not resist (measured).
    expect(rowStartCols("2024-01-15", 6)).toEqual([0, 5]);
    expect(rowStartCols("12-34-56", 6)).toEqual([0, 6]);
    // A hyphen stranded by a hard-split rides the next row's start.
    expect(rowStartCols("verylong-hyphenated", 8)).toEqual([0, 8, 9, 17]);
    // The hyphen family breaks; the em dash does not.
    expect(rowStartCols("a‐b‐c", 2)).toEqual([0, 2, 4]);
    expect(rowStartCols("a–a–a–a", 3)).toEqual([0, 2, 4]);
    expect(rowStartCols("a—a—a—a", 3)).toEqual([0, 3, 6]);
  });

  it("the question mark opens the break after; the bang does not", () => {
    expect(rowStartCols("x?y?z", 2)).toEqual([0, 2, 4]);
    expect(rowStartCols("x!y!z", 2)).toEqual([0, 2, 4]);
    expect(rowStartCols("ab?c?", 4)).toEqual([0, 3]);
    expect(rowStartCols("ab!c!", 4)).toEqual([0, 4]);
  });

  it("CJK breaks AFTER ideographs/kana/punctuation, never before", () => {
    // Row starts land mid-run like hard splits; the pin is the break AFTER.
    expect(rowStartCols("中22222", 5)).toEqual([0, 1]);
    expect(rowStartCols("22中22", 4)).toEqual([0, 3]);
    expect(rowStartCols("中中中", 2)).toEqual([0, 2]);
    expect(rowStartCols("、a、a", 2)).toEqual([0, 1, 3]);
  });

  it("tab stops count from the row start, never mid-row (tabs never split)", () => {
    // "a\t": a(1), tab -> stop 4; 'b' overflows -> row 1 starts at the b (2).
    expect(rowStartCols("a\tbc", 4)).toEqual([0, 2]);
    // Tab at a row start advances the full stop, then 'a' overflows.
    expect(rowStartCols("\tabc", 4)).toEqual([0, 1]);
    // K<4: the tab can never fit; it still rides one row (never splits).
    expect(rowStartCols("a\tb", 2)).toEqual([0, 2]);
    // A tab at capacity hangs; the word still moves whole.
    expect(rowStartCols("aaaa\tab", 4)).toEqual([0, 5]);
  });

  it("whitespace never breaks a row: it hangs at the wrap point", () => {
    // The two spaces overflow the row but stay on it; only 'b' moves down.
    expect(rowStartCols("aaaa  b", 4)).toEqual([0, 6]);
    // All-whitespace content is a single hanging row.
    expect(rowStartCols("\t\t\t", 2)).toEqual([0]);
    // A space that fills exactly to the capacity still hangs; the next
    // character starts the new row (the space belongs to the old one).
    expect(rowStartCols("ab cd", 3)).toEqual([0, 3]);
    // A pushed word takes no spaces with it: the run stays on the old row.
    expect(rowStartCols("words   with    multiple  spaces", 6)).toEqual([0, 8, 16, 22, 26]);
  });

  it("trailing whitespace on a full row does not add a row", () => {
    expect(rowStartCols("abcd    ", 4)).toEqual([0]);
    expect(rowStartCols("abcd\t", 4)).toEqual([0]);
  });

  it("non-finite capacity = one row (the no-wrap / no-layout fallback)", () => {
    expect(rowStartCols("x".repeat(9999), Number.POSITIVE_INFINITY)).toEqual([0]);
    expect(rowStartCols("x".repeat(9999), 0)).toEqual([0]);
  });
});

describe("caret/row mapping", () => {
  it("rowIndexOfCol: a col equal to a row start belongs to the row it starts", () => {
    const starts = rowStartCols("abcdefghij", 4); // [0,4,8]
    expect(rowIndexOfCol(starts, 0)).toBe(0);
    expect(rowIndexOfCol(starts, 3)).toBe(0);
    expect(rowIndexOfCol(starts, 4)).toBe(1);
    expect(rowIndexOfCol(starts, 9)).toBe(2);
    expect(rowIndexOfCol(starts, 10)).toBe(2);
  });

  it("cellsBetween counts cells; tabs advance to the stop from the segment start", () => {
    expect(cellsBetween("a\tbc", 0, 2)).toBe(4); // a(1) + tab to stop 4
    expect(cellsBetween("a\tbc", 2, 4)).toBe(2); // plain "bc"
    expect(cellsBetween("a\tbc", 0, 0)).toBe(0);
  });

  it("colAtRowCell: clicks inside a tab span land on the tab; past the row clamps to its end", () => {
    // "a\tbc" K=4 -> rows [0,2]: row0 "a\t", row1 "bc".
    const starts = rowStartCols("a\tbc", 4);
    expect(starts).toEqual([0, 2]);
    expect(colAtRowCell("a\tbc", starts[0]!, starts[1]!, 0)).toBe(0); // cell 0 -> 'a'
    expect(colAtRowCell("a\tbc", starts[0]!, starts[1]!, 3)).toBe(1); // inside the tab span -> the tab
    expect(colAtRowCell("a\tbc", starts[1]!, 4, 99)).toBe(4); // past row1 text clamps to its end
    expect(colAtRowCell("abcd", 0, 4, 2.4)).toBe(2); // rounds inside the cell like the colForX caller
  });
});

describe("selectionSegments across wrapped rows", () => {
  const line = "abcdefghijkl";
  const starts = rowStartCols(line, 4); // [0,4,8]

  it("a same-row selection is one measured segment", () => {
    expect(selectionSegments(line, 1, 3, starts)).toEqual([{ row: 0, left: 1, width: 2 }]);
  });

  it("a range spanning rows: first/middle run to the edge, the last carries the width", () => {
    expect(selectionSegments(line, 1, 10, starts)).toEqual([
      { row: 0, left: 1, width: null },
      { row: 1, left: 0, width: null },
      { row: 2, left: 0, width: 2 },
    ]);
  });

  it("a selection ending exactly at a row start paints the prior row full-width and skips the empty row", () => {
    expect(selectionSegments(line, 2, 8, starts)).toEqual([
      { row: 0, left: 2, width: null },
      { row: 1, left: 0, width: 4 },
    ]);
  });

  it("an empty range paints nothing", () => {
    expect(selectionSegments(line, 5, 5, starts)).toEqual([]);
  });

  it("a full-line selection wraps to the last row's own width", () => {
    expect(selectionSegments("abc", 0, 3, rowStartCols("abc", 2))).toEqual([
      { row: 0, left: 0, width: null },
      { row: 1, left: 0, width: 1 },
    ]);
  });

  it("tabs inside a selection measure from the row start", () => {
    const tabbed = "a\tbcdef";
    const st = rowStartCols(tabbed, 4); // "a\t" | "bcde" | "f"
    expect(st).toEqual([0, 2, 6]);
    expect(selectionSegments(tabbed, 0, 6, st)).toEqual([
      { row: 0, left: 0, width: null },
      { row: 1, left: 0, width: 4 },
    ]);
  });
});

describe("lineTops / lineAtRow: the windowed scroll map", () => {
  it("unwrapped is the linear identity (today's geometry, unchanged)", () => {
    expect(lineTops(["one", "two", "three"], Number.POSITIVE_INFINITY)).toEqual([0, 1, 2, 3]);
  });

  it("wrapped sums each line's row count", () => {
    const tops = lineTops(["ab", "abcdefghij", "c"], 4); // 1 + 3 + 1
    expect(tops).toEqual([0, 1, 4, 5]);
  });

  it("lineAtRow resolves a visual row to its line, clamped", () => {
    const tops = lineTops(["ab", "abcdefghij", "c"], 4);
    expect(lineAtRow(tops, 0)).toBe(0);
    expect(lineAtRow(tops, 1)).toBe(1);
    expect(lineAtRow(tops, 3)).toBe(1);
    expect(lineAtRow(tops, 4)).toBe(2);
    expect(lineAtRow(tops, 99)).toBe(2);
    expect(lineAtRow([0], 0)).toBe(0);
  });
});

describe("searchWrapCols: the capacity probe oracle", () => {
  it("binary-searches the exact fit boundary", () => {
    const K = 13;
    expect(searchWrapCols((n) => n <= K, 1024)).toBe(13);
  });

  it("degrades honestly at the edges: too small fits nothing -> 1; everything fits -> cap", () => {
    expect(searchWrapCols((n) => n <= 0, 1024)).toBe(1);
    expect(searchWrapCols(() => true, 1024)).toBe(1024);
  });
});

describe("parkTaLeft: the wrap-mode parked-textarea clamp (the ~2px overflow fix)", () => {
  // The box's right edge must stay inside viewportW so the park never adds
  // scroll area.
  it("leaves a park that already fits untouched", () => {
    expect(parkTaLeft(10, 200, 28)).toBe(10);
    expect(parkTaLeft(172, 200, 28)).toBe(172); // exactly flush: right edge == viewportW
  });

  it("clamps a park whose box would overrun the viewport", () => {
    expect(parkTaLeft(180, 200, 28)).toBe(172);
    expect(parkTaLeft(199, 200, 28)).toBe(172); // caret at the far right still fits the box
  });

  it("a viewport narrower than the box parks unclamped (nothing to hold it)", () => {
    expect(parkTaLeft(0, 20, 28)).toBe(0);
  });

  it("an unmeasured viewport (no layout, width 0) parks unclamped", () => {
    expect(parkTaLeft(1234, 0, 28)).toBe(1234);
  });
});

describe("wrap pref (localStorage, default OFF)", () => {
  it("defaults OFF with no store, an empty store, or a throwing store", () => {
    expect(loadWrap(undefined)).toBe(false); // no window.localStorage in this host
    expect(loadWrap(MEM())).toBe(false);
    expect(
      loadWrap({
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => undefined,
        removeItem: () => undefined,
      }),
    ).toBe(false);
  });

  it("round-trips ON/OFF through the storage key", () => {
    const s = MEM();
    saveWrap(true, s);
    expect(s.getItem(WRAP_STORAGE_KEY)).toBe("1");
    expect(loadWrap(s)).toBe(true);
    saveWrap(false, s);
    expect(s.getItem(WRAP_STORAGE_KEY)).toBeNull();
    expect(loadWrap(s)).toBe(false);
  });

  it("a throwing setItem never escapes (the toggle still flips for the page)", () => {
    saveWrap(true, {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => undefined,
    });
    expect(loadWrap(MEM())).toBe(false);
  });
});
