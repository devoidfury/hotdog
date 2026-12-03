// Soft-wrap segmentation for the editor's word-wrap mode -- the geometry
// twin of the wrap CSS (`.editor.is-wrap .editor-code`): Chrome lays
// pre-wrap + overflow-wrap:break-word as a greedy pack. Chunks (runs up to
// and including a break opportunity) move whole to the next row, trailing
// whitespace hangs, an over-capacity chunk hard-splits at K. Opportunities
// are MEASURED in Chromium, not UAX#14: after '-' (hyphen family), '?' and
// CJK/kana/CJK punctuation; never after / . , : ; -- dotted names and
// paths hard-split like base64. Tabs never break; stops count from the
// row's own start. K is PROBED from the live layout (searchWrapCols);
// arithmetic on a measured cell width lets sub-pixel advances misplace a
// break. Pure over (line, cols); non-finite cols degrades to the unwrapped
// geometry. Ceilings: glyphs the mono face renders at another advance (CJK
// fallback) land on wrong rows, and kinsoku can pull a full-width closer
// onto an over-wide row.

import { TAB_STOP } from "./editor-buffer.ts";

/** A selection segment inside one logical line: its visual row, the row-local
 *  cell where it starts, and its cell width -- or null when it runs to the
 *  right edge (the full-width-rect idiom the unwrapped layer already paints). */
export interface SelSeg {
  row: number;
  left: number;
  width: number | null;
}

/** Chrome may break AFTER these (probed glyph-by-glyph); the opportunity
 *  char keeps its chunk. Everything else measured dead, notably / . , : ;
 *  _ and the em dash. */
function breakAfter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    c === 0x2d // -
    || c === 0x3f // ?
    || c === 0x2010 // hyphen
    || c === 0x2013 // en dash
    || c === 0x3001 // 、
    || c === 0x3002 // 。
    || c === 0x300d // 」
    || c === 0xff09 // ）
    || c === 0xff0c // ，
    || c === 0xff0d // －
    || (c >= 0x3040 && c <= 0x30ff) // kana (incl. ー)
    || (c >= 0x3400 && c <= 0x4dbf) // CJK ext A
    || (c >= 0x4e00 && c <= 0x9fff) // CJK unified
    || (c >= 0xf900 && c <= 0xfaff) // CJK compat
  );
}

/** Start column of every visual row of `line` at capacity `cols` cells.
 *  Empty line and non-finite cols: one row. */
export function rowStartCols(line: string, cols: number): number[] {
  const starts = [0];
  if (!(cols > 0) || !Number.isFinite(cols)) return starts;
  let pen = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      // Whitespace rides the row; a trailing run hangs (the canvas clips it).
      pen += ch === "\t" ? TAB_STOP - (pen % TAB_STOP) : 1;
      i++;
      continue;
    }
    const from = i;
    while (i < line.length) {
      const c = line[i]!;
      if (c === " " || c === "\t") break;
      const closed = breakAfter(c);
      i++;
      if (closed) break;
    }
    const len = i - from;
    if (pen + len <= cols) {
      pen += len;
      continue;
    }
    if (pen > 0) {
      // The chunk moves whole to a new row.
      starts.push(from);
      pen = 0;
    }
    if (len > cols) {
      // Over-capacity chunk: fill rows edge to edge from its start.
      const full = Math.floor((len - 1) / cols);
      for (let r = 1; r <= full; r++) starts.push(from + r * cols);
      pen = len - full * cols;
    } else {
      pen = len;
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
