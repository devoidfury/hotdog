// Soft-wrap segmentation for the editor's word-wrap mode -- the geometry
// twin of the wrap CSS (`.editor.is-wrap .editor-code`). Chrome lays
// pre-wrap + line-break:anywhere as a strict CELL GRID: the break lands
// BEFORE the overflowing character (anywhere kills the UAX#14 no-break
// rules), whitespace never breaks a row but hangs at the wrap point, and
// tab stops count from the row's own start. The row capacity K is PROBED
// from the live layout (searchWrapCols), never arithmetic on a measured
// cell width -- sub-pixel advances must not misplace a break. Everything is
// pure over (line, cols); non-finite cols means "no wrap measured" and
// degrades every function to the unwrapped geometry (one row, cells from
// the line start). Ceiling inherited from the one-unit-one-cell model:
// characters the mono face renders at another advance (CJK fallback) break
// the grid in both modes.

import { TAB_STOP } from "./editor-buffer.ts";

/** A selection segment inside one logical line: its visual row, the row-local
 *  cell where it starts, and its cell width -- or null when it runs to the
 *  right edge (the full-width-rect idiom the unwrapped layer already paints). */
export interface SelSeg {
  row: number;
  left: number;
  width: number | null;
}

/** Start column of every visual row of `line` at capacity `cols` cells.
 *  Empty line and non-finite cols: one row. */
export function rowStartCols(line: string, cols: number): number[] {
  const starts = [0];
  if (!(cols > 0) || !Number.isFinite(cols)) return starts;
  let pen = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      pen += ch === "\t" ? TAB_STOP - (pen % TAB_STOP) : 1;
      continue;
    }
    if (pen + 1 > cols) {
      starts.push(i);
      pen = 1;
    } else {
      pen += 1;
    }
  }
  return starts;
}

/** The visual row holding caret column `col` (a col equal to a row start
 *  belongs to the row it starts, so a wrapped caret lands at x=0 there). */
export function rowIndexOfCol(starts: number[], col: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= col) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Visual cells `line[from..to]` occupies, tab stops counted from `from`
 *  (a wrapped row restarts its stops; the row-local twin of the buffer's
 *  visualCol). */
export function cellsBetween(line: string, from: number, to: number): number {
  let pen = 0;
  for (let i = from; i < to; i++) {
    const ch = line[i]!;
    pen += ch === "\t" ? TAB_STOP - (pen % TAB_STOP) : 1;
  }
  return pen;
}

/** Code-unit column at row-local cell `target` within `[from, to)`: the
 *  row-local twin of the buffer's colAtVisual (clicks inside a tab's span
 *  land on the tab; past the row's content clamps to `to`). */
export function colAtRowCell(line: string, from: number, to: number, target: number): number {
  let pen = 0;
  for (let i = from; i < to; i++) {
    const adv = line[i] === "\t" ? TAB_STOP - (pen % TAB_STOP) : 1;
    if (pen + adv > target) return i;
    pen += adv;
  }
  return to;
}

/** The visual segments of the same-line range [a, b) (b > a) across the
 *  line's rows: partial segments carry a cell width, segments that run to
 *  the row end carry null (paint to the right edge). */
export function selectionSegments(line: string, a: number, b: number, starts: number[]): SelSeg[] {
  const out: SelSeg[] = [];
  const rowA = rowIndexOfCol(starts, a);
  const rowB = rowIndexOfCol(starts, Math.min(b, line.length));
  for (let r = rowA; r <= rowB && a < b; r++) {
    const rs = starts[r]!;
    const re = r + 1 < starts.length ? starts[r + 1]! : line.length;
    const lo = Math.max(a, rs);
    const hi = Math.min(b, re);
    if (hi <= lo) continue;
    const left = cellsBetween(line, rs, lo);
    out.push({ row: r, left, width: hi === b ? cellsBetween(line, rs, hi) - left : null });
  }
  return out;
}

/** Prefix visual-row tops: tops[i] = rows above line i, tops[n] = total
 *  (the wrap-mode scroll map; non-finite cols fills the linear identity). */
export function lineTops(lines: string[], cols: number): number[] {
  const tops = new Array<number>(lines.length + 1);
  tops[0] = 0;
  const grid = cols > 0 && Number.isFinite(cols);
  for (let i = 0; i < lines.length; i++) {
    tops[i + 1] = tops[i]! + (grid ? rowStartCols(lines[i]!, cols).length : 1);
  }
  return tops;
}

/** Largest line index whose top is at or above visual `row` (clamped to the
 *  last line; `tops` has lines+1 entries). */
export function lineAtRow(tops: number[], row: number): number {
  const last = tops.length - 2;
  if (last <= 0) return Math.max(0, last);
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid]! <= row) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The row capacity (cells) from a `fits` oracle -- "does a line of n '0'
 *  glyphs paint one row at the live width?" Binary search under `cap`;
 *  everything fitting (zero-layout hosts) lands on the cap, i.e. unwrapped
 *  geometry. */
export function searchWrapCols(fits: (cols: number) => boolean, cap = 8192): number {
  if (!fits(1)) return 1;
  if (fits(cap)) return cap;
  let lo = 1;
  let hi = cap;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Clamp the parked textarea's left edge so a caret near the wrap edge
 *  cannot push the box past the viewport. A caret at a wrapped row's end
 *  still parks a full box wide, and the box is an overlay that must size no
 *  scroll area -- unclamped it lifts a horizontal scrollbar at some pane
 *  widths. Unmeasured width (no layout) parks unclamped. */
export function parkTaLeft(left: number, viewportW: number, taWidth: number): number {
  const max = viewportW - taWidth;
  return max > 0 && left > max ? max : left;
}
