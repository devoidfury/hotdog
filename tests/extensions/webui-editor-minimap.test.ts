// Pure geometry pins for the editor minimap rail (editor-minimap.ts): mark
// projection (wrap tops, deleted anchors, dense buckets + priority), cursor
// ticks, viewport thumb clamps, and pointer-to-scroll mapping. Zero DOM.

import { describe, it, expect } from "bun:test";
import {
  MINIMAP_BUCKET_PX,
  MINIMAP_MAX_BUCKETS,
  MINIMAP_MAX_CURSOR_TICKS,
  MINIMAP_MIN_THUMB_H,
  MINIMAP_PAD,
  minimapCursorTicks,
  minimapMarkBands,
  minimapPointerRatio,
  minimapScrollForPointer,
  minimapThumb,
} from "@extensions/webui/ui/files/editor/editor-minimap.ts";

const identity = (line: number): number => line;

describe("minimapMarkBands: empty + small-file edge cases", () => {
  it("no marks / no rows / no rail height returns []", () => {
    expect(minimapMarkBands(null, identity, 3, 100, 2)).toEqual([]);
    expect(minimapMarkBands([], identity, 3, 100, 2)).toEqual([]);
    expect(minimapMarkBands([null, null], identity, 2, 100, 2)).toEqual([]);
    expect(minimapMarkBands(["added"], identity, 0, 100, 2)).toEqual([]);
    expect(minimapMarkBands(["added"], identity, 1, 4, 2)).toEqual([]); // no inner height
  });

  it("a one-line file fills the whole inner rail; deleted anchors a tick", () => {
    expect(minimapMarkBands(["added"], identity, 1, 100, 2)).toEqual([
      { kind: "added", y: 2, h: 96 },
    ]);
    const del = minimapMarkBands(["deleted-before"], identity, 1, 100, 2);
    expect(del).toHaveLength(1);
    expect(del[0]!.kind).toBe("deleted-before");
    expect(del[0]!.y).toBe(2);
    expect(del[0]!.h).toBeGreaterThanOrEqual(2);
    expect(del[0]!.h).toBeLessThanOrEqual(3);
  });

  it("marks beyond the last real row (phantom trailing row) do not paint bands", () => {
    expect(minimapMarkBands([null, "added"], identity, 1, 100, 2)).toEqual([]);
  });
});

describe("minimapMarkBands: wrap geometry", () => {
  // Logical lines: line 0 one row, line 1 three visual rows, line 2 one row.
  const tops = [0, 1, 4, 5];
  const totalRows = 5;
  const lineTop = (line: number): number => tops[Math.max(0, Math.min(line, tops.length - 1))]!;

  it("an added mark on wrapped line 2 spans its 3 visual rows", () => {
    const bands = minimapMarkBands([null, "added", null], lineTop, totalRows, 54, 2);
    expect(bands).toEqual([{ kind: "added", y: 12, h: 30 }]);
  });

  it("deleted-before anchors at the line's visual top edge", () => {
    expect(minimapMarkBands(["deleted-before", null, null], lineTop, totalRows, 54, 2)).toEqual([
      { kind: "deleted-before", y: 2, h: 3 },
    ]);
    expect(minimapMarkBands([null, null, "deleted-before"], lineTop, totalRows, 54, 2)).toEqual([
      { kind: "deleted-before", y: 42, h: 3 },
    ]);
    // Anchor at the very bottom stays clamped inside the inner track.
    const bottom = minimapMarkBands([null, null, null, "deleted-before"], lineTop, totalRows, 54, 2);
    expect(bottom).toHaveLength(1);
    expect(bottom[0]!.y + bottom[0]!.h).toBeLessThanOrEqual(54 - MINIMAP_PAD + 0.0001);
    expect(bottom[0]!.y + bottom[0]!.h).toBeGreaterThanOrEqual(50);
  });

  it("modified spans its wrapped rows just like added", () => {
    const bands = minimapMarkBands([null, "modified", null], lineTop, totalRows, 54, 2);
    expect(bands).toEqual([{ kind: "modified", y: 12, h: 30 }]);
  });
});

describe("minimapMarkBands: dense buckets + deterministic priority", () => {
  it("projection is bounded by rail pixels, never by mark count", () => {
    const marks: Array<"added" | "modified" | "deleted-before" | null> = [];
    for (let i = 0; i < 5000; i++) {
      marks.push(i % 7 === 0 ? "deleted-before" : i % 3 === 0 ? "modified" : i % 2 === 0 ? "added" : null);
    }
    const bands = minimapMarkBands(marks, identity, marks.length, 12, 2);
    expect(bands.length).toBeGreaterThan(0);
    // inner rail 10px, ~2px buckets -> at most 5 bands (was 10 at 1px buckets)
    expect(bands.length).toBeLessThanOrEqual(5);
    for (const b of bands) {
      expect(b.h).toBeGreaterThan(0);
      expect(b.y).toBeGreaterThanOrEqual(2);
      expect(b.y + b.h).toBeLessThanOrEqual(12 - 2 + 0.0001);
      expect(["added", "modified", "deleted-before"]).toContain(b.kind);
    }
    expect(MINIMAP_MAX_BUCKETS).toBe(256);
    expect(MINIMAP_BUCKET_PX).toBe(2);
  });

  it("caps dense projection at 256 buckets (~2px) on a tall rail", () => {
    const marks: Array<"added" | "modified" | "deleted-before" | null> = [];
    for (let i = 0; i < 5000; i++) {
      marks.push(i % 7 === 0 ? "deleted-before" : i % 3 === 0 ? "modified" : i % 2 === 0 ? "added" : null);
    }
    // inner rail 998px -> ceil(998/2)=499 buckets, capped at 256
    const bands = minimapMarkBands(marks, identity, marks.length, 1002, 2);
    expect(bands.length).toBeGreaterThan(0);
    expect(bands.length).toBeLessThanOrEqual(MINIMAP_MAX_BUCKETS);
    for (const b of bands) {
      expect(b.h).toBeGreaterThan(0);
      expect(b.y).toBeGreaterThanOrEqual(2);
      expect(b.y + b.h).toBeLessThanOrEqual(1002 - 2 + 0.0001);
    }
  });

  it("when kinds land in one band: deleted > modified > added", () => {
    const dense = (fill: Array<"added" | "modified" | "deleted-before" | null>): Array<"added" | "modified" | "deleted-before" | null> => {
      const marks = new Array<"added" | "modified" | "deleted-before" | null>(300).fill(null);
      fill.forEach((m, i) => {
        marks[i] = m;
      });
      return marks;
    };
    expect(minimapMarkBands(dense(["added", "modified", "deleted-before"]), identity, 300, 12, 2)).toEqual([
      { kind: "deleted-before", y: 2, h: 3 },
    ]);
    expect(minimapMarkBands(dense(["added", "modified"]), identity, 300, 12, 2)).toEqual([
      { kind: "modified", y: 2, h: 2 },
    ]);
    expect(minimapMarkBands(dense(["added"]), identity, 300, 12, 2)).toEqual([
      { kind: "added", y: 2, h: 2 },
    ]);
  });
});

describe("minimapCursorTicks", () => {
  it("one tick per caret row, primary flagged and taller, deduped within a row", () => {
    const sels = [
      { head: { line: 0, col: 0 }, anchor: { line: 0, col: 0 } },
      { head: { line: 150, col: 0 }, anchor: { line: 150, col: 0 } },
      { head: { line: 299, col: 0 }, anchor: { line: 299, col: 0 } },
    ];
    const ticks = minimapCursorTicks(sels, 1, identity, 300, 104, 2);
    expect(ticks).toHaveLength(3);
    expect(ticks.map((t) => t.primary)).toEqual([false, true, false]);
    expect(ticks[0]!.y).toBeCloseTo(2, 5);
    expect(ticks[0]!.h).toBe(1);
    expect(ticks[1]!.y).toBeCloseTo(52, 5);
    expect(ticks[1]!.h).toBe(2);
    expect(ticks[2]!.y + ticks[2]!.h).toBeLessThanOrEqual(104 - 2 + 0.0001);

    // Two carets on one visual row collapse to one tick; the primary survives.
    const same = minimapCursorTicks(
      [
        { head: { line: 5, col: 0 } },
        { head: { line: 5, col: 4 } },
      ],
      1,
      identity,
      10,
      102,
      2,
    );
    expect(same).toHaveLength(1);
    expect(same[0]!.primary).toBe(true);
  });

  it("wrap-aware optional caret row changes the tick position", () => {
    const tops = [0, 1, 4, 5];
    const lineTop = (line: number): number => tops[Math.max(0, Math.min(line, tops.length - 1))]!;
    const sels = [{ head: { line: 1, col: 4 }, anchor: { line: 1, col: 4 } }];
    const plain = minimapCursorTicks(sels, 0, lineTop, 5, 54, 2);
    const wrapped = minimapCursorTicks(sels, 0, lineTop, 5, 54, 2, () => 3);
    expect(plain[0]!.y).toBeCloseTo(12, 5); // line top row 1
    expect(wrapped[0]!.y).toBeCloseTo(32, 5); // visual row 3
  });

  it("no selections / no rows returns []; caret count is capped", () => {
    expect(minimapCursorTicks([], 0, identity, 10, 100, 2)).toEqual([]);
    expect(minimapCursorTicks([{ head: { line: 0, col: 0 } }], 0, identity, 0, 100, 2)).toEqual([]);
    const many = Array.from({ length: 400 }, (_, i) => ({ head: { line: i, col: 0 } }));
    const ticks = minimapCursorTicks(many, 0, identity, 400, 100, 2);
    expect(ticks.length).toBeLessThanOrEqual(MINIMAP_MAX_CURSOR_TICKS);
    expect(ticks.length).toBeGreaterThan(0);
  });
});

describe("minimapThumb", () => {
  it("viewport taller than content (or no content) fills the inner rail", () => {
    expect(minimapThumb(0, 500, 300, 100, 2)).toEqual({ y: 2, h: 96 });
    expect(minimapThumb(0, 100, 0, 100, 2)).toEqual({ y: 2, h: 96 });
    expect(minimapThumb(0, 0, 0, 100, 2)).toEqual({ y: 2, h: 96 });
    expect(minimapThumb(0, 100, 100, 100, 2)).toEqual({ y: 2, h: 96 });
  });

  it("proportional height and position, clamped to the inner track", () => {
    const mid = minimapThumb(450, 100, 1000, 100, 2);
    expect(mid.h).toBeCloseTo(9.6, 5);
    expect(mid.y).toBeCloseTo(45.2, 5);
    expect(minimapThumb(-50, 100, 1000, 100, 2).y).toBe(2);
    const end = minimapThumb(1_000_000, 100, 1000, 100, 2);
    expect(end.y + end.h).toBeCloseTo(98, 5);
  });

  it("visible minimum thumb height, and zero rail is safe", () => {
    const tiny = minimapThumb(0, 1, 10000, 100, 2);
    expect(tiny.h).toBe(MINIMAP_MIN_THUMB_H);
    expect(tiny.y).toBe(2);
    expect(minimapThumb(0, 100, 1000, 4, 2)).toEqual({ y: 2, h: 0 });
    expect(Number.isFinite(minimapThumb(0, 0, 1000, 100, 2).y)).toBe(true);
  });
});

describe("minimapPointerRatio / minimapScrollForPointer", () => {
  it("maps the inner track 0..1 and clamps above/below", () => {
    expect(minimapPointerRatio(102, 102, 198)).toBe(0);
    expect(minimapPointerRatio(201, 102, 198)).toBeCloseTo(0.5, 5);
    expect(minimapPointerRatio(300, 102, 198)).toBe(1);
    expect(minimapPointerRatio(0, 102, 198)).toBe(0);
    expect(minimapPointerRatio(9999, 102, 198)).toBe(1);
    expect(minimapPointerRatio(150, 102, 0)).toBe(0);
  });

  it("rail top/height map clientY to the proportional scrollTop with maxScroll clamp", () => {
    const top = minimapScrollForPointer(100, 100, 202, 2000, 200, 2);
    expect(top.ratio).toBe(0);
    expect(top.scrollTop).toBe(0);
    expect(top.maxScroll).toBe(1800);

    const mid = minimapScrollForPointer(201, 100, 202, 2000, 200, 2);
    expect(mid.ratio).toBeCloseTo(0.5, 5);
    expect(mid.scrollTop).toBeCloseTo(900, 5);

    const bottom = minimapScrollForPointer(300, 100, 202, 2000, 200, 2);
    expect(bottom.ratio).toBe(1);
    expect(bottom.scrollTop).toBe(1800);
    expect(minimapScrollForPointer(99999, 100, 202, 2000, 200, 2).scrollTop).toBe(1800);
  });

  it("content shorter than the viewport has maxScroll 0; zero rect is safe", () => {
    expect(minimapScrollForPointer(201, 100, 202, 100, 400, 2)).toEqual({
      ratio: expect.any(Number),
      scrollTop: 0,
      maxScroll: 0,
    });
    const zero = minimapScrollForPointer(201, 0, 0, 2000, 200, 2);
    expect(zero.ratio).toBe(0);
    expect(zero.scrollTop).toBe(0);
    expect(Number.isFinite(zero.maxScroll)).toBe(true);
  });
});
