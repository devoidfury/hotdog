// Pure geometry for the editor minimap scrollbar rail. Zero DOM: editor.tsx
// owns the nodes and event listeners, this module owns the arithmetic so the
// edge cases (empty files, zero rects, wrap tops, dense mark aggregation) can
// be pinned without layout.
//
// Heights are rail-relative CSS px, padding included. Projection is bucketed
// at ~2px resolution (capped at 256), so DOM node count stays bounded by the
// rail height rather than the file or diff size while keeping the rail's look.
// When kinds collide in a bucket the precedence is deterministic:
// deleted-before > modified > added.

import type { GutterMark } from "@utils/diff.ts";

export const MINIMAP_PAD = 2;
export const MINIMAP_MIN_THUMB_H = 8;
export const MINIMAP_BUCKET_PX = 2;
export const MINIMAP_MAX_BUCKETS = 256;
export const MINIMAP_MAX_CURSOR_TICKS = 128;
export const MINIMAP_DELETED_TICK_H = 3;

export interface MinimapMarkBand {
  kind: GutterMark;
  /** Rail-relative top in px (includes MINIMAP_PAD). */
  y: number;
  /** Band height in px; deleted anchors keep a visible tick height. */
  h: number;
}

export interface MinimapCursorTick {
  /** Rail-relative top in px. */
  y: number;
  /** Primary caret ticks are 2px, secondary carets 1px. */
  h: number;
  primary: boolean;
}

export interface MinimapThumb {
  /** Rail-relative top in px (includes MINIMAP_PAD). */
  y: number;
  /** Thumb height in px (viewport/content ratio, minimum visible height). */
  h: number;
}

export interface MinimapScrollTarget {
  /** Pointer position mapped to the inner track, clamped 0..1. */
  ratio: number;
  scrollTop: number;
  maxScroll: number;
}

const MARK_PRIORITY: Record<GutterMark, number> = {
  added: 1,
  modified: 2,
  "deleted-before": 3,
};

const PRIORITY_KIND: Record<number, GutterMark> = {
  1: "added",
  2: "modified",
  3: "deleted-before",
};

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

const innerHeight = (railH: number, pad: number): number =>
  Number.isFinite(railH) ? Math.max(0, railH - pad * 2) : 0;

/** Project whole-file gutter marks to rail bands. `lineTop(line)` is the
 *  visual row of the line's top (wrap-aware); `totalRows` is the visual row
 *  count. Unwrapped callers pass an identity/line-index map. */
export function minimapMarkBands(
  marks: readonly (GutterMark | null)[] | null | undefined,
  lineTop: (line: number) => number,
  totalRows: number,
  railH: number,
  pad: number = MINIMAP_PAD,
): MinimapMarkBand[] {
  if (!marks || marks.length === 0 || !(totalRows > 0) || !Number.isFinite(totalRows)) return [];
  const innerH = innerHeight(railH, pad);
  if (innerH <= 0) return [];

  const buckets = Math.min(MINIMAP_MAX_BUCKETS, Math.max(1, Math.ceil(innerH / MINIMAP_BUCKET_PX)));
  const bucketH = innerH / buckets;
  const scale = buckets / totalRows;
  const last = buckets - 1;
  const kinds = new Uint8Array(buckets);
  // Marks past the last visual row can only be phantom trailing anchors;
  // stop before scanning an oversized mark array.
  const limit = Math.min(marks.length, Math.ceil(totalRows) + 1);
  for (let i = 0; i < limit; i++) {
    const mark = marks[i];
    if (!mark) continue;
    const top = lineTop(i);
    if (!Number.isFinite(top)) continue;
    const p = MARK_PRIORITY[mark];
    if (mark === "deleted-before") {
      // A zero-width anchor at the line's top edge; totalRows clamps a
      // phantom trailing anchor to the rail's bottom edge.
      const row = clamp(top, 0, totalRows);
      const b = Math.min(last, Math.max(0, Math.floor(row * scale)));
      if (p > kinds[b]!) kinds[b] = p;
      continue;
    }
    const bottom = lineTop(i + 1);
    if (!Number.isFinite(bottom)) continue;
    const r0 = clamp(top, 0, totalRows);
    const r1 = Math.max(r0, clamp(bottom, 0, totalRows));
    if (r0 >= totalRows) continue; // phantom row past the content
    const b0 = clamp(Math.floor(r0 * scale), 0, last);
    const b1 = clamp(Math.max(b0, Math.ceil(r1 * scale) - 1), b0, last);
    for (let b = b0; b <= b1; b++) if (p > kinds[b]!) kinds[b] = p;
  }

  const out: MinimapMarkBand[] = [];
  let b = 0;
  while (b < buckets) {
    const p = kinds[b]!;
    if (p === 0) {
      b++;
      continue;
    }
    let e = b;
    while (e + 1 < buckets && kinds[e + 1] === p) e++;
    const kind = PRIORITY_KIND[p]!;
    let y = pad + b * bucketH;
    let h = (e - b + 1) * bucketH;
    if (kind === "deleted-before") {
      const tick = Math.min(MINIMAP_DELETED_TICK_H, innerH);
      if (h < tick) h = tick;
      if (y + h > pad + innerH) y = pad + innerH - h;
    }
    out.push({ kind, y, h });
    b = e + 1;
  }
  return out;
}

function cursorTickAt(
  row: number,
  isPrimary: boolean,
  innerH: number,
  totalRows: number,
  pad: number,
): MinimapCursorTick {
  const h = Math.min(innerH, isPrimary ? 2 : 1);
  return { y: clamp(pad + (row / totalRows) * innerH, pad, pad + innerH - h), h, primary: isPrimary };
}

/** One tick per caret visual row (duplicates on a row collapse, primary
 *  surviving). `rowForCaret` is optional wrap-row refinement; without it the
 *  line's top row from `lineTop` anchors the tick. */
export function minimapCursorTicks(
  sels: readonly { head: { line: number; col: number } }[] | null | undefined,
  primary: number,
  lineTop: (line: number) => number,
  totalRows: number,
  railH: number,
  pad: number = MINIMAP_PAD,
  rowForCaret?: (sel: { head: { line: number; col: number } }) => number,
): MinimapCursorTick[] {
  if (!sels || sels.length === 0 || !(totalRows > 0) || !Number.isFinite(totalRows)) return [];
  const innerH = innerHeight(railH, pad);
  if (innerH <= 0) return [];

  // Single-caret fast path (the common render): no Map, no ordering work.
  if (sels.length === 1) {
    const sel = sels[0]!;
    const raw = rowForCaret ? rowForCaret(sel) : lineTop(sel.head.line);
    if (!Number.isFinite(raw)) return [];
    return [cursorTickAt(clamp(Math.floor(raw), 0, totalRows), primary === 0, innerH, totalRows, pad)];
  }

  const byRow = new Map<number, boolean>();
  for (let i = 0; i < sels.length; i++) {
    const sel = sels[i]!;
    const raw = rowForCaret ? rowForCaret(sel) : lineTop(sel.head.line);
    if (!Number.isFinite(raw)) continue;
    const row = clamp(Math.floor(raw), 0, totalRows);
    const isPrimary = i === primary;
    const prev = byRow.get(row);
    if (prev === undefined || isPrimary) byRow.set(row, isPrimary || prev === true);
  }
  if (byRow.size === 0) return [];

  // Keep the smallest unique rows in ascending order without sorting the
  // whole caret list: binary-insert up to the tick cap.
  const rows: number[] = [];
  for (const row of byRow.keys()) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]! < row) lo = mid + 1;
      else hi = mid;
    }
    if (rows.length >= MINIMAP_MAX_CURSOR_TICKS && lo >= MINIMAP_MAX_CURSOR_TICKS) continue;
    rows.splice(lo, 0, row);
    if (rows.length > MINIMAP_MAX_CURSOR_TICKS) rows.pop();
  }

  const ticks: MinimapCursorTick[] = [];
  for (const row of rows) ticks.push(cursorTickAt(row, byRow.get(row) === true, innerH, totalRows, pad));
  return ticks;
}

/** Proportional viewport thumb, clamped inside the inner rail with a minimum
 *  visible height. Total content fitting the viewport (or no content) fills
 *  the inner rail; a zero-height rail is safe. */
export function minimapThumb(
  scrollTop: number,
  viewportH: number,
  contentHeight: number,
  railH: number,
  pad: number = MINIMAP_PAD,
): MinimapThumb {
  const innerH = innerHeight(railH, pad);
  if (innerH <= 0) return { y: pad, h: 0 };
  const content = Number.isFinite(contentHeight) ? Math.max(0, contentHeight) : 0;
  if (content <= 0) return { y: pad, h: innerH };
  const viewport = Number.isFinite(viewportH) ? Math.max(0, viewportH) : 0;
  if (viewport <= 0) {
    const min = Math.min(MINIMAP_MIN_THUMB_H, innerH);
    return { y: pad, h: min };
  }
  if (viewport >= content) return { y: pad, h: innerH };

  const minH = Math.min(MINIMAP_MIN_THUMB_H, innerH);
  const h = clamp((viewport / content) * innerH, minH, innerH);
  const maxScroll = Math.max(0, content - viewport);
  const ratio = maxScroll > 0 && Number.isFinite(scrollTop) ? clamp(scrollTop / maxScroll, 0, 1) : 0;
  const y = clamp(pad + ratio * (innerH - h), pad, pad + innerH - h);
  return { y, h };
}

/** Client y within the rail's inner track -> 0..1 ratio (clamped). */
export function minimapPointerRatio(clientY: number, innerTop: number, innerH: number): number {
  if (!(innerH > 0) || !Number.isFinite(innerH) || !Number.isFinite(clientY) || !Number.isFinite(innerTop)) return 0;
  return clamp((clientY - innerTop) / innerH, 0, 1);
}

/** Client y within the rail rect -> pointer ratio and target scrollTop. The
 *  zero-rect fallback is a safe 0 ratio / 0 scroll (never NaN). */
export function minimapScrollForPointer(
  clientY: number,
  railTop: number,
  railH: number,
  contentHeight: number,
  viewportH: number,
  pad: number = MINIMAP_PAD,
): MinimapScrollTarget {
  const innerH = innerHeight(railH, pad);
  const content = Number.isFinite(contentHeight) ? Math.max(0, contentHeight) : 0;
  const viewport = Number.isFinite(viewportH) ? Math.max(0, viewportH) : 0;
  const maxScroll = Math.max(0, content - viewport);
  if (innerH <= 0 || !Number.isFinite(railTop) || !Number.isFinite(clientY)) {
    return { ratio: 0, scrollTop: 0, maxScroll };
  }
  const ratio = minimapPointerRatio(clientY, railTop + pad, innerH);
  return { ratio, scrollTop: ratio * maxScroll, maxScroll };
}
