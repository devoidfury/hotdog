/// <reference lib="dom" />
// The workbench editor: a custom zero-dependency editor on the house JSX
// runtime, replacing the read-only viewer for files the read already caps.
//
// ── THE TEXTAREA / BUFFER / IME CONTRACT (the CM5 trick) ───────────────────
// A real (visually hidden) <textarea> holds FOCUS and owns only the
// in-flight composition text. Every editing key is intercepted in keydown
// BEFORE default and applied to the pure buffer (editor-buffer.ts); the
// visible layer renders the buffer's lines. So the textarea's invariant is
// "empty" -- except between compositionstart and compositionend, where the
// IME legitimately owns it. The sync rules:
//   - keydown returns early while composing (or e.isComposing / key
//     "Process"): the IME keeps its text and its keys;
//   - compositionend is the ONLY commit point: the committed text is
//     e.data, falling back to the textarea's value ONLY when e.data is
//     null/undefined (some UAs omit it); an EMPTY e.data means the
//     composition was canceled, so nothing commits -- the textarea is
//     cleared and the caret overlay reappears where it was. A canceled
//     composition (Escape mid-IME) hits that same "commit only on end,
//     empty means cancel" rule;
//   - every other path that could dirty the textarea (typing, paste after
//     reading clipboardData, a stray native copy over composition residue)
//     clears it in the same tick, so buffer and textarea cannot diverge
//     across any of them;
//   - clipboard copy/cut both write through copyText (utils.ts: the
//     clipboard API with the legacy execCommand fallback inside). The
//     selection text comes from the buffer's allSelText (multi-range
//     selections join with \n) and never transits the textarea; a cut
//     applies the deletion to the buffer through the undo seam itself.
// Soft keyboards without reliable keydown still land through compositionend
// (that is what the IME path is for); hardware-keyboard chords outside
// composition require the key events, the same ceiling CM5 lives with.
//
// ── RENDER / METRICS ───────────────────────────────────────────────────────
// Monospace metrics come from ONE shared cell width (a 100-glyph probe span;
// offsetWidth /100) with a deterministic fallback so tests hit-test without
// layout (dom-helper reports no geometry). The probe inherits the SAME computed
// font as the code spans (--font-mono, 14px, weight normal, no letter-spacing,
// NO ligatures -- see .editor/.editor-measure in styles.css); if it measured a
// different face the caret/hit cell would not match the rendered advance and
// the drift would grow with the column. Because the webfont finishes loading
// AFTER first paint, the probe is re-measured when document.fonts settles and
// every mounted editor repaints on the change. Column<->x goes through ONE
// mapping (editor-buffer xForCol/colForX) shared by the caret, the selection
// rects, and the click hit-test, so a click and the caret it lands on cannot
// diverge. Line height is CSS-owned at exactly EDIT_LINE_H px. Only a
// WINDOWED slice of lines renders: the canvas div is totalLines x EDIT_LINE_H
// tall and the rows ride an absolutely positioned window recomputed from the
// viewport's scroll offset, so a file at the cap costs ~viewport rows of DOM,
// not 260k. Tokenizer spans come from file-view's language mapping
// (tokenizeFileLines) and paint through the shared ws-render.tsx spans, so the
// editor and the read-only viewer color identically. (Markdown's doc-stateful
// pass sees the WINDOW, not the file -- fences opened far above the window
// repaint plain until they scroll in.)
//
// ── FULL-HEIGHT PANE ─────────────────────────────────────────────────────────
// The editor fills the workbench pane edge to edge and top to bottom: the
// :has(.editor) flex chain in styles.css makes the tab body a definite-height
// column, so .editor-viewport (flex:1) grows to the pane and --bg-canvas paints
// the sheet down to the foot bar on a three-line file (no --bg-surface-2 gap).
// Scrolling lives ONLY in the viewport; #workbench-body stops scrolling for a
// file tab (no double scrollbar). A click in the empty area BELOW the last
// line lands the caret at the buffer's END (never a phantom row): the viewport
// owns that click, since rows only cover total x EDIT_LINE_H -- see the
// viewport onMousedown. EDIT_LINE_H is unchanged and still the single source
// of row geometry.
//
// The undo seam, selection model, save/dirty machine: editor-buffer.ts.
// Whitespace visibility is a per-BROWSER view pref right here (theme-pref's
// localStorage pattern, throwing-access guard included) -- no server, no
// config key.

import type { JsxChild } from "@utils/jsx";
import type { SyntaxRun } from "@utils/syntax/index.ts";
import type { GutterMark } from "@utils/diff.ts";
import type { DraftStorage } from "../../composer/draft.ts";
import { IconEye, IconReload, IconWhitespace, IconWrap } from "../../icons.tsx";
import { fileViewLangChoices, langLabel, tokenizeFileLines } from "../view.tsx";
import { marksFor, noteBufferText } from "../status.ts";
import { codeSpans } from "./ws-render.tsx";
import { copyText } from "../../utils.ts";
import {
  addCaretVertical,
  allSelText,
  altClickCaret,
  allCarets,
  backspaceSmart,
  boxSelect,
  collapseSelections,
  colForX,
  cutLines,
  dedentLines,
  deleteForward,
  deleteWord,
  docEnd,
  docStart,
  duplicateLine,
  indentTab,
  insertText,
  lineCopyText,
  matchBracket,
  moveHorizontal,
  moveVertical,
  moveWordHorizontal,
  pressEnterSmart,
  redo,
  selectAll,
  selectInsideQuotes,
  selectRange,
  selectWordAt,
  setCaret,
  toggleLineComment,
  smartEnd,
  smartHome,
  typeChar,
  undo,
  xForCol,
  type EditorSession,
  type Pos,
  type TextBuffer,
} from "./editor-buffer.ts";
import {
  expandReplacement,
  findMatches,
  indexAtOrAfter,
  replaceAll,
  replaceMatch,
  selectOccurrences,
  selectionPrefill,
  type FindMatch,
  type FindOptions,
  type FindResult,
} from "./editor-find.ts";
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
} from "./editor-wrap.ts";
import {
  MINIMAP_PAD,
  minimapCursorTicks,
  minimapMarkBands,
  minimapScrollForPointer,
  minimapThumb,
  type MinimapCursorTick,
  type MinimapMarkBand,
} from "./editor-minimap.ts";

/** CSS-owned row height of the editor's line layer, in px. Hit-testing and
 *  the caret/selection overlay trust this constant; styles.css pins it. */
export const EDIT_LINE_H = 20;

/** Character width used whenever the probe cannot measure (no layout in the
 *  test DOM). The probe always wins in a real browser. */
const FALLBACK_CHAR_W = 8;

/** Parked-textarea width in px (the 2em box styles.css pins; the editor's
 *  14px font makes the em exact). Wrap mode clamps the park to keep the box
 *  inside the viewport (editor-wrap's parkTaLeft). */
const TA_PARK_W = 28;

/** Rows rendered beyond the viewport in each direction (a wheel flick
 *  paints ahead instead of flashing empty). */
const OVERSCAN = 6;

// ── Whitespace visibility pref (localStorage, per browser) ─────────────────
// The theme-pref pattern verbatim: resolved per call, EVERY op swallowed --
// accessing localStorage itself can throw (private-mode Safari), and a
// blocked store only costs the reload. A view pref: no server, no config.

export const WS_STORAGE_KEY = "hotdog-webui-show-ws";

function wsStorage(): Storage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadShowWs(): boolean {
  const s = wsStorage();
  if (!s) return false;
  try {
    return s.getItem(WS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveShowWs(on: boolean): void {
  const s = wsStorage();
  if (!s) return;
  try {
    if (on) s.setItem(WS_STORAGE_KEY, "1");
    else s.removeItem(WS_STORAGE_KEY);
  } catch {
    // blocked storage / quota: the marks flip for this page only
  }
}

// ── Word-wrap pref (localStorage, per browser) ──────────────────────────────
// Same doctrine as the whitespace pref: every access swallowed. The optional
// storage seam (the thinking-pref idiom) lets tests pin it without a store.

export const WRAP_STORAGE_KEY = "hotdog-webui-editor-wrap";

function wrapStorage(storage?: DraftStorage): DraftStorage | null {
  if (storage) return storage;
  try {
    return window.localStorage ?? null;
  } catch {
    return null; // accessing localStorage itself can throw
  }
}

export function loadWrap(storage?: DraftStorage): boolean {
  const s = wrapStorage(storage);
  if (!s) return false;
  try {
    return s.getItem(WRAP_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveWrap(on: boolean, storage?: DraftStorage): void {
  const s = wrapStorage(storage);
  if (!s) return;
  try {
    if (on) s.setItem(WRAP_STORAGE_KEY, "1");
    else s.removeItem(WRAP_STORAGE_KEY);
  } catch {
    // blocked storage / quota: wrap flips for this page only
  }
}

// ── Per-path view state (module-level: components are stateless) ───────────

interface EditorView {
  scrollTop: number;
  viewportH: number;
  /** Viewport + code-anchor rects, refreshed from refs (0 in the test DOM,
   *  which is the documented zero-rect fallback). */
  vpTop: number;
  vpLeft: number;
  codeLeft: number;
  ta: HTMLTextAreaElement | null;
  composing: boolean;
  dragging: boolean;
  /** Alt+Shift+drag box anchor (the line + visual column where the box drag
   *  started). While set, drag moves apply boxSelect instead of extending
   *  the primary range. Cleared on mouseup/mousedown without alt+shift. */
  boxAnchor: { line: number; vcol: number } | null;
  /** The drag's stable-identity document listeners (built once per path,
   *  like the refs): beginDrag attaches them for the gesture's duration so
   *  the pointer can leave the box, a mouseup anywhere ends the drag. The
   *  viewport's own mousemove/mouseup props ride the same functions. */
  dragMove: ((e: MouseEvent) => void) | null;
  dragUp: (() => void) | null;
  /** The gutter width the caret X must clear: the painted caret resolves
   *  against position:relative `.editor-code` (which starts after the
   *  .file-ln gutter), while the hidden textarea is parked in the canvas.
   *  Measured from the same rects the hit-test already reads (0 in the test
   *  DOM = the documented zero-rect fallback), so the textarea lands in the
   *  code element's coordinate space instead of one gutter to the left. */
  gutterPx: number;
  /** Poke the app to re-render THIS mounted editor (set each render). The
   *  shared cell width changing (the webfont finishing) uses it to repaint
   *  every open editor onto the new advance. */
  repaint: (() => void) | null;
  /** The viewport node, so a goto jump can scroll the windowed slice. */
  vp: HTMLElement | null;
  /** The foot-bar jump box: open/closed (the one bit that renders) plus the
   *  input's text mirror (the DOM owns the caret; the mirror only re-seeds
   *  the box when a re-render re-patches it). Ephemeral by design: no
   *  config key, no localStorage. */
  gotoOpen: boolean;
  gotoText: string;
  gotoEl: HTMLInputElement | null;
  /** The find widget (per-PATH ephemeral state like the goto box, so the
   *  finder is per editor session, never global -- and it never enters the
   *  TextBuffer). The field texts mirror the DOM (the goto-box idiom: the
   *  input owns the caret, the mirror only re-seeds a re-render); the
   *  match list is DERIVED every render (pure finder), so an edit in the
   *  buffer can never leave stale matches behind. */
  findOpen: boolean;
  findQuery: string;
  findRepl: string;
  findCase: boolean;
  findWord: boolean;
  findRegex: boolean;
  /** Cursor index into the render's match list (clamped at paint; the
   *  navigation ops re-derive the list and wrap). */
  findCursor: number;
  /** One-shot focus request: the field refs focus ONLY the requested field
   *  on their next attach, then clear (a blanket focus-on-patch would
   *  steal focus from the replace field every time a count repaint lands). */
  findFocus: "query" | "replace" | null;
  queryEl: HTMLInputElement | null;
  replEl: HTMLInputElement | null;
  /** Stable-identity callback refs (built once per path, below): an inline
   *  arrow changes identity every render, and the diff detaches/reattaches
   *  refs on identity change -- which re-ran the viewport's rect reads
   *  (forced layout) on every keystroke and scroll frame. */
  vpRef: ((el: unknown) => void) | null;
  taRef: ((el: unknown) => void) | null;
  probeRef: ((el: unknown) => void) | null;
  /** Stable-identity ref for the wrap-capacity probe's <code> node. */
  wrapProbeRef: ((el: unknown) => void) | null;
  /** Memoized matchBracket result keyed on (lines identity, caret head).
   *  Any text edit or caret move misses; scroll/app-tick re-renders reuse
   *  the previous scan (the capped scan walks up to 200k code units and
   *  the worst case cost a full millisecond-plus per scroll frame). */
  matchCache: { lines: string[]; line: number; col: number; result: { a: Pos; b: Pos } | undefined } | null;
  /** Live slots for the CACHED row vnodes: their event handlers outlive the
   *  render that built them, so they read the buffer/session/commit here
   *  instead of capturing a render closure. Refreshed at the top of every
   *  render -- an event always sees the state of the last completed commit. */
  live: { buf: TextBuffer; session: EditorSession; commit: (path: string, next: EditorSession) => void } | null;
  /** Cached row vnodes by line number: an identical vnode object bails out
   *  of the entire subtree in the diff (see docs/agents/jsx.md), so an
   *  unchanged row costs a lookup instead of a rebuild. An entry is reused
   *  only while its text, its tokenizer runs (identity -- the file-view run
   *  cache makes unchanged lines identity-stable) and its paint signature
   *  all match; the signature carries the per-row selection geometry, the
   *  caret cell, the bracket-pair tints, the whitespace-mark pref and the
   *  cell width. */
  rows: Map<number, { text: string; runs: SyntaxRun[]; sig: string; node: JsxChild }>;
  /** Last find scan keyed on (lines identity, query, toggles): findMatches
   *  is pure and the buffer never mutates a lines array in place, so an
   *  identity hit is the identical result -- no full-file rescan per
   *  render while the strip is open. */
  findCache: { lines: string[]; query: string; cs: boolean; ww: boolean; rx: boolean; result: FindResult } | null;
  /** Viewport width in CSS px (the measure/observer keep it live; 0 = no
   *  layout). Wrap mode clamps the parked textarea inside it. */
  viewportW: number;
  /** Word wrap (render-side): whether the last render wrapped, the probe's
   *  <code> node (mounted only while wrapped), the probed row capacity
   *  (cells; 0 = not measured yet), and the memoized row-tops prefix keyed
   *  on (lines identity, capacity). */
  wrapOn: boolean;
  wrapEl: HTMLElement | null;
  wrapCols: number;
  wrapTops: { lines: string[]; cols: number; tops: number[] } | null;
  /** Viewport observer (real browsers; guarded): width changes re-probe the
   *  capacity (debounced -- the canvas height ends correct after a drag),
   *  height changes refresh viewportH; either one pokes the repaint. */
  wrapRO: { observe(el: HTMLElement): void; disconnect(): void } | null;
  wrapProbeTimer: ReturnType<typeof setTimeout> | null;
  /** Minimap rail state (view-only, per path): the rail node + its drag
   *  listeners, the cached rail height (measured on mount/resize; 0 falls
   *  back to 30 rows), the press-time drag snapshot, and the cached static
   *  marks/cursor group vnodes keyed on identities so scroll repaints bail
   *  out of the JSX diff. */
  mmEl: HTMLElement | null;
  mmDragging: boolean;
  mmDragMove: ((e: MouseEvent) => void) | null;
  mmDragUp: (() => void) | null;
  mmRef: ((el: unknown) => void) | null;
  mmH: number;
  mmDragSnap: MinimapDragSnapshot | null;
  totalRows: number;
  mmMarksCache: {
    marks: (GutterMark | null)[] | null;
    tops: number[];
    totalRows: number;
    railH: number;
    bands: MinimapMarkBand[];
    node: JsxChild;
  } | null;
  mmCursorsCache: {
    sels: TextBuffer["sels"];
    primary: number;
    tops: number[];
    totalRows: number;
    cols: number;
    railH: number;
    ticks: MinimapCursorTick[];
    node: JsxChild;
  } | null;
  mmStats: { marksHits: number; marksMisses: number; cursorHits: number; cursorMisses: number };
}

const editorViews = new Map<string, EditorView>();

function viewOf(path: string): EditorView {
  let v = editorViews.get(path);
  if (!v) {
    v = { scrollTop: 0, viewportH: 0, vpTop: 0, vpLeft: 0, codeLeft: 0, gutterPx: 0, ta: null, composing: false, dragging: false, boxAnchor: null, dragMove: null, dragUp: null, repaint: null, vp: null, gotoOpen: false, gotoText: "", gotoEl: null, findOpen: false, findQuery: "", findRepl: "", findCase: false, findWord: false, findRegex: false, findCursor: 0, findFocus: null, queryEl: null, replEl: null, live: null, rows: new Map(), findCache: null, matchCache: null, vpRef: null, taRef: null, probeRef: null, viewportW: 0, wrapProbeRef: null, wrapOn: false, wrapEl: null, wrapCols: 0, wrapTops: null, wrapRO: null, wrapProbeTimer: null, mmEl: null, mmDragging: false, mmDragMove: null, mmDragUp: null, mmRef: null, mmH: 0, mmDragSnap: null, totalRows: 0, mmMarksCache: null, mmCursorsCache: null, mmStats: { marksHits: 0, marksMisses: 0, cursorHits: 0, cursorMisses: 0 } };
    editorViews.set(path, v);
  }
  return v;
}

/** Test/bench seam (gutter pins + the scroll micro-bench): the row-vnode cache entry
 *  (text, tokenizer runs, paint sig, vnode) and its current size -- reads
 *  the view state without exposing the mutable map. */
export function editorRowCacheEntry(path: string, line: number): { text: string; runs: SyntaxRun[]; sig: string; node: JsxChild } | undefined {
  return editorViews.get(path)?.rows.get(line);
}

export function editorRowCacheSize(path: string): number {
  return editorViews.get(path)?.rows.size ?? 0;
}

/** Test/bench seam for the minimap vnode caches: current cached group nodes,
 *  projection arrays, rail-height cache and hit/miss counters. */
export interface EditorMinimapCacheEntry {
  railH: number;
  marksNode: JsxChild | null;
  bands: MinimapMarkBand[];
  cursorNode: JsxChild | null;
  ticks: MinimapCursorTick[];
  hasDragSnapshot: boolean;
  stats: { marksHits: number; marksMisses: number; cursorHits: number; cursorMisses: number };
}

export function editorMinimapCacheEntry(path: string): EditorMinimapCacheEntry | undefined {
  const v = editorViews.get(path);
  if (!v) return undefined;
  return {
    railH: v.mmH,
    marksNode: v.mmMarksCache?.node ?? null,
    bands: v.mmMarksCache?.bands ?? [],
    cursorNode: v.mmCursorsCache?.node ?? null,
    ticks: v.mmCursorsCache?.ticks ?? [],
    hasDragSnapshot: v.mmDragSnap !== null,
    stats: { ...v.mmStats },
  };
}

// ── Shared cell width (the advance the caret/hit/paint all trust) ───────────
// One page-wide number: every editor uses the same mono face, so ONE probe
// (a 100-glyph span's offsetWidth /100) owns it. The probe's CSS matches the
// code spans exactly (--font-mono / 14px / normal weight / no letter-spacing /
// ligatures off); a mismatched face would make the caret cell differ from the
// rendered glyph advance and the caret x would drift by (measured - real) x
// column -- webfonts load AFTER first paint, so the probe is
// re-measured when document.fonts settles; if the advance changed, every open
// editor repaints. `measuredCharW === 0` means "not yet measured" -> the
// deterministic fallback (dom-helper has no layout).
let measuredCharW = 0;
let probeNode: HTMLElement | null = null;
export const charWidth = (): number => (measuredCharW > 0 ? measuredCharW : FALLBACK_CHAR_W);

const repaintMountedEditors = (): void => {
  // A settled webfont moves the wrap capacity too (it is probed from the
  // live layout), so wrapped editors re-probe before the repaint.
  for (const v of editorViews.values()) remeasureWrapCols(v);
  for (const v of editorViews.values()) v.repaint?.();
};

/** Read the probe's 100-glyph width and adopt it as the shared advance.
 *  `readWidth100` defaults to the live probe (its offsetWidth); tests inject a
 *  faked number (no layout in the test DOM). Returns true when the advance
 *  actually changed, in which case every mounted editor is repainted so the
 *  caret/selection/overlay re-place onto the new cell width. A non-positive
 *  read (zero layout, or fonts still pending) leaves the current value alone. */
export function remeasureCharWidth(readWidth100: () => number = () => probeNode?.offsetWidth ?? 0): boolean {
  const w = readWidth100();
  if (!(w > 0)) return false;
  const next = w / 100;
  if (Math.abs(next - measuredCharW) < 0.01) return false; // same face within sub-pixel
  measuredCharW = next;
  repaintMountedEditors();
  return true;
}

/** The exact faces the code spans render in (weight 400 + the semibold the
 *  tokenizer uses), so document.fonts.load forces THEM, not the UI face. */
const CODE_FONT_SPECS = ['400 14px "Reddit Mono"', '600 14px "Reddit Mono"'];
const PROBE_TEXT = "0".repeat(10);

interface FontFaceSetLike {
  ready?: Promise<unknown>;
  load?: (font: string, text: string) => Promise<unknown> | void;
}

/** Re-measure the shared cell width when the webfont finishes loading. Guarded
 *  for presence (older engines, and the test DOM, have no document.fonts) --
 *  with no FontFaceSet the one-shot probe measurement above is all we get. */
export function installFontRemeasure(
  fonts: FontFaceSetLike | undefined,
  readWidth100: () => number = () => probeNode?.offsetWidth ?? 0,
): void {
  if (!fonts) return;
  const run = (): void => {
    remeasureCharWidth(readWidth100);
  };
  // Kick the exact faces (some engines only load a face once it is requested),
  // then re-measure when the load AND the whole set settle.
  try {
    for (const spec of CODE_FONT_SPECS) {
      const r = fonts.load?.(spec, PROBE_TEXT) as Promise<unknown> | undefined;
      r?.then?.(run, () => {});
    }
  } catch {
    /* no FontFaceSet.load: rely on .ready below */
  }
  try {
    fonts.ready?.then?.(run, () => {});
  } catch {
    /* nothing to await; the initial probe measurement stands */
  }
}

// Re-measure the shared advance once the webfont settles (guarded -- no
// FontFaceSet, e.g. the test DOM, keeps the one-shot probe measurement).
if (typeof document !== "undefined") {
  installFontRemeasure((document as unknown as { fonts?: FontFaceSetLike }).fonts);
}


const clearInput = (v: EditorView): void => {
  const ta = v.ta;
  if (ta && ta.value !== "") {
    ta.value = "";
    ta.setSelectionRange(0, 0);
  }
};

/** Cached-row commit: same rules as the render-scope act (identity gate,
 *  textarea clear, session handoff), but resolved from the live slots --
 *  a cached row's handler was built before the current commit. */
function rowAct(v: EditorView, next: TextBuffer): void {
  const live = v.live;
  if (live === null || next === live.buf) return;
  clearInput(v);
  live.commit(live.session.path, { ...live.session, buffer: next });
}

// ── Drag session ────────────────────────────────────────────────────────────
// While the button is held the pointer routinely leaves the editor box, and
// listeners bound to the viewport stop hearing anything at its edge (a mouseup
// out there used to leave the drag half-held forever). For the duration of a
// drag the move/up listeners ride the DOCUMENT (the hold-to-talk idiom):
// coordinates convert against the live viewport rect each move, the caret
// clamps to the last valid line/column past the content edges, and a release
// ANYWHERE -- outside the editor, outside the pane -- ends the drag. The
// viewport's own mousemove/mouseup props ride the same two functions (the
// test DOM never bubbles to document, and element-side moves keep their
// currentTarget semantics); a stamp on the event keeps a real-browser move,
// which reaches both attachments, applied exactly once.

/** The per-path drag listeners, built on first use and kept on the view so
 *  add/remove is by stable identity (the refs' pattern). They read only the
 *  live slots -- a drag outlives the render that started it. */
function dragHandlersOf(v: EditorView): { move: (e: MouseEvent) => void; up: () => void } {
  if (v.dragMove === null) {
    v.dragMove = (e: MouseEvent): void => {
      if (!v.dragging || (e.buttons & 1) === 0) return;
      const stamped = e as MouseEvent & { _hotdogDragged?: boolean };
      if (stamped._hotdogDragged === true) return;
      stamped._hotdogDragged = true;
      const live = v.live;
      if (live === null) return;
      const buf = live.buf;
      // The rects were measured at mount; a panel drag or a window scroll
      // since then makes them stale, so re-read the viewport box every move.
      // The event can now ride any element, so the viewport comes from the
      // mount ref rather than currentTarget.
      const node = v.vp;
      if (node !== null) {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) {
          v.vpTop = rect.top;
          v.vpLeft = rect.left;
          // Every painted row shares one code origin, so the first painted
          // row's rect IS the drag's x origin -- horizontal scroll included.
          const code0 = node.querySelector(".editor-code") as unknown as HTMLElement | null;
          if (code0) {
            const cr = code0.getBoundingClientRect();
            if (cr.width > 0) v.codeLeft = cr.left;
          }
        }
      }
      const cw = charWidth();
      const y = e.clientY - v.vpTop + v.scrollTop;
      // Wrapped: visual rows map through the memoized row-tops prefix (only
      // while it matches THIS buffer identity -- a stale cache must never
      // shift the line under the cursor). Unwrapped: the linear formula.
      const cols = wrapColsOf(v);
      const geo = v.wrapTops;
      const tops = Number.isFinite(cols) && geo !== null && geo.cols === cols && geo.lines === buf.lines
        ? geo.tops
        : null;
      const rowLine = tops !== null
        ? lineAtRow(tops, Math.max(0, Math.floor(y / EDIT_LINE_H)))
        : Math.floor(y / EDIT_LINE_H);
      const line = Math.max(0, Math.min(buf.lines.length - 1, rowLine));
      if (v.boxAnchor) {
        // Alt+Shift+drag: the box REBUILDS every move from the anchor (a
        // full boxSelect, never an incremental extend), clamped to each
        // line's own length -- short lines never gain padding. Box columns
        // stay raw visual columns (from the code origin) in both modes.
        const vcol = Math.max(0, (e.clientX - v.codeLeft) / cw);
        rowAct(v, boxSelect(buf, v.boxAnchor, { line, vcol }));
        return;
      }
      // Past any edge the same mapping clamps: line to [0, last], column
      // through the row-aware hit map (wrapped: the row under the pointer;
      // unwrapped: colForX on the line) to the target line's own length.
      const yInRow = tops !== null ? y - tops[line]! * EDIT_LINE_H : 0;
      const pos: Pos = { line, col: hitCol(buf.lines[line] ?? "", cw, e.clientX - v.codeLeft, yInRow, cols) };
      rowAct(v, extendSelTo(buf, pos));
    };
  }
  if (v.dragUp === null) {
    v.dragUp = (): void => {
      endDrag(v);
    };
  }
  return { move: v.dragMove, up: v.dragUp };
}

function beginDrag(v: EditorView): void {
  v.dragging = true;
  const { move, up } = dragHandlersOf(v);
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
}

function endDrag(v: EditorView): void {
  v.dragging = false;
  v.boxAnchor = null;
  if (v.dragMove !== null) document.removeEventListener("mousemove", v.dragMove);
  if (v.dragUp !== null) document.removeEventListener("mouseup", v.dragUp);
}

// ── Minimap scrollbar rail ───────────────────────────────────────────────────
// No layout reads in the render, scroll-repaint or drag-move paths: rail
// height is cached in v.mmH (measured on mount/resize; 0 = the old 30-row
// fallback), content height is totalRows x EDIT_LINE_H (the canvas formula),
// and viewport height comes from cached v.viewportH. A press reads the rail
// rect once into a snapshot; mousemove maps against that snapshot only.

const MINIMAP_FALLBACK_H = 30 * EDIT_LINE_H;

interface MinimapDragSnapshot {
  top: number;
  height: number;
  contentH: number;
  viewportH: number;
}

function minimapRailHeightOf(v: EditorView): number {
  return v.mmH > 0 ? v.mmH : MINIMAP_FALLBACK_H;
}

function minimapViewportHeightOf(v: EditorView): number {
  return v.viewportH > 0 ? v.viewportH : MINIMAP_FALLBACK_H;
}

function minimapContentOf(v: EditorView): { contentH: number; viewportH: number } {
  return { contentH: v.totalRows * EDIT_LINE_H, viewportH: minimapViewportHeightOf(v) };
}

/** Adopt a measured rail height; repaint only when the EFFECTIVE height
 *  changes (a measured fallback height with 0 cached is not a geometry change). */
function adoptMinimapRailHeight(v: EditorView, measured: number, repaintOnChange: boolean): void {
  const before = minimapRailHeightOf(v);
  v.mmH = Number.isFinite(measured) && measured > 0 ? measured : 0;
  if (repaintOnChange && minimapRailHeightOf(v) !== before) v.repaint?.();
}

function minimapRailRect(v: EditorView): { top: number; height: number } | null {
  const node = v.mmEl;
  if (node === null) return null;
  let r: { top: number; height: number };
  try {
    r = node.getBoundingClientRect();
  } catch {
    return null;
  }
  if (!r || !(r.height > 0) || !Number.isFinite(r.top) || !Number.isFinite(r.height)) return null;
  return { top: r.top, height: r.height };
}

function minimapScrollFromSnapshot(v: EditorView, snap: MinimapDragSnapshot, clientY: number): void {
  const target = minimapScrollForPointer(clientY, snap.top, snap.height, snap.contentH, snap.viewportH, MINIMAP_PAD);
  const next = Math.max(0, Math.min(target.maxScroll, target.scrollTop));
  const vp = v.vp;
  if (next === v.scrollTop && (vp === null || vp.scrollTop === next)) return;
  v.scrollTop = next;
  if (vp !== null) vp.scrollTop = next;
  // Repaint the windowed slice + rail. A real browser's scroll event re-enters
  // onScroll with the same number (a no-op repaint; no commit loop).
  v.repaint?.();
}

function minimapHandlersOf(v: EditorView): { move: (e: MouseEvent) => void; up: () => void } {
  if (v.mmDragMove === null) {
    v.mmDragMove = (e: MouseEvent): void => {
      if (!v.mmDragging || (e.buttons & 1) === 0) return;
      const snap = v.mmDragSnap;
      if (snap === null) return;
      minimapScrollFromSnapshot(v, snap, e.clientY);
    };
  }
  if (v.mmDragUp === null) {
    v.mmDragUp = (): void => {
      endMinimapDrag(v);
    };
  }
  return { move: v.mmDragMove, up: v.mmDragUp };
}

function beginMinimapDrag(v: EditorView): void {
  v.mmDragging = true;
  const { move, up } = minimapHandlersOf(v);
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
}

function endMinimapDrag(v: EditorView): void {
  v.mmDragging = false;
  v.mmDragSnap = null;
  if (v.mmDragMove !== null) document.removeEventListener("mousemove", v.mmDragMove);
  if (v.mmDragUp !== null) document.removeEventListener("mouseup", v.mmDragUp);
}

/** Row-vnode cache bound. Scrolling churns line numbers; entries outside
 *  the window are dropped when the map reaches this size (correctness
 *  never rides the cache -- a dropped entry just rebuilds). */
export const ROW_CACHE_MAX = 256;

// Workspace-status gutter marks (files/status.ts owns the data path): the
// mark rides the paint signature ONLY when non-empty, so unmarked rows'
// sigs stay byte-identical to the pre-gutter ones, and the overlay span
// belongs to the ws-mark family (nothing here names what computes the
// status). "deleted-before" renders a triangle on the row's TOP edge: the
// zero-width anchor between lines (top of file included).
const MARK_TOKEN: Record<GutterMark, string> = { added: "a", modified: "m", "deleted-before": "d" };
const MARK_CLASS: Record<GutterMark, string> = {
  added: "ws-mark-added",
  modified: "ws-mark-modified",
  "deleted-before": "ws-mark-deleted",
};
const MINIMAP_MARK_CLASS: Record<GutterMark, string> = {
  added: "editor-minimap-added",
  modified: "editor-minimap-modified",
  "deleted-before": "editor-minimap-deleted",
};

function minimapRowOfLine(tops: number[] | null, total: number): (line: number) => number {
  return (line: number): number => {
    const i = Math.max(0, Math.min(total, Math.floor(line)));
    return (tops !== null ? tops[i] : i) ?? i;
  };
}

function buildMinimapMarksNode(bands: MinimapMarkBand[]): JsxChild {
  return (
    <div className="editor-minimap-marks">
      {bands.map((band, i) => (
        <span
          key={`m${i}`}
          className={`editor-minimap-mark ${MINIMAP_MARK_CLASS[band.kind]}`}
          style={{ top: `${band.y}px`, height: `${band.h}px` }}
        />
      ))}
    </div>
  );
}

function buildMinimapCursorsNode(ticks: MinimapCursorTick[]): JsxChild {
  return (
    <div className="editor-minimap-cursors">
      {ticks.map((tick, i) => (
        <span
          key={`c${i}`}
          className={`editor-minimap-cursor${tick.primary ? " is-primary" : ""}`}
          style={{ top: `${tick.y}px`, height: `${tick.h}px` }}
        />
      ))}
    </div>
  );
}

// ── Stable-identity refs ─────────────────────────────────────────────────────
// The diff detaches/reattaches callback refs when their identity changes,
// and an inline arrow changes identity EVERY render. The viewport ref
// re-ran getBoundingClientRect x3 + a microtask re-read on every keystroke
// and scroll frame (forced layout flushes right after DOM mutation); the
// probe re-read offsetWidth the same way. One callback per path attaches
// once per mount -- the deferred microtask read stays for that attach (the
// ref fires before the node joins the tree, so the first synchronous read
// is the documented zero-rect one; without the deferred pass vpTop/gutterPx
// ride 0 until some other render). viewportH refreshes on scroll; the
// probe keeps its document.fonts-driven re-measure for the webfont.

function vpRefOf(v: EditorView): (el: unknown) => void {
  if (v.vpRef === null) {
    v.vpRef = (el: unknown): void => {
      const node = el as HTMLElement | null;
      v.vp = node; // the jump path scrolls this node when the caret lands off-window
      if (!node) {
        // The box is gone: a drag that outlives the mount must not keep
        // document listeners alive with nothing left to paint into, and the
        // observer must not outlive the node it watches. Same rule for the
        // repaint poke: repaintMountedEditors (the webfont-settle fan-out)
        // iterates the path-keyed views, which OUTLIVE mounts by design --
        // a stale closure would drive a closed mount's onCommit (crash under
        // tests, resurrection writes into detached DOM in the app). The next
        // render re-stamps it.
        endDrag(v);
        endMinimapDrag(v);
        v.repaint = null;
        if (v.wrapRO !== null) {
          v.wrapRO.disconnect();
          v.wrapRO = null;
        }
        if (v.wrapProbeTimer !== null) {
          clearTimeout(v.wrapProbeTimer);
          v.wrapProbeTimer = null;
        }
        return;
      }
      if (v.wrapRO === null && typeof ResizeObserver !== "undefined") {
        // Pane/window resizes: viewportH/W refresh immediately (the windowed
        // slice); the capacity re-probe is debounced -- measuring per drag
        // frame would stutter the drag, and the canvas height ends correct
        // once the pointer settles.
        v.wrapRO = new ResizeObserver(() => {
          if (v.vp !== null) {
            v.viewportH = v.vp.clientHeight;
            v.viewportW = v.vp.clientWidth;
          }
          // A pane resize invalidates a held press snapshot (moves no-op until
          // the next mousedown re-reads geometry) and refreshes the rail cache;
          // the existing repaint below applies both.
          v.mmDragSnap = null;
          if (v.mmEl !== null) adoptMinimapRailHeight(v, v.mmEl.clientHeight, false);
          if (v.wrapEl !== null) {
            if (v.wrapProbeTimer !== null) clearTimeout(v.wrapProbeTimer);
            v.wrapProbeTimer = setTimeout(() => {
              v.wrapProbeTimer = null;
              remeasureWrapCols(v, true);
            }, 60);
          }
          v.repaint?.();
        });
        v.wrapRO.observe(node);
      }
      const measure = (): void => {
        // Tab switch remounts the body: the fresh node sits at scroll 0
        // while the slice renders from the retained offset, so re-plant
        // the node (the read-back accepts the browser's clamp when the
        // file shrank).
        if (node.scrollTop !== v.scrollTop) node.scrollTop = v.scrollTop;
        v.scrollTop = node.scrollTop;
        const r = node.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) return; // zero-rect fallback
        v.viewportH = node.clientHeight;
        v.viewportW = node.clientWidth;
        v.vpTop = r.top;
        v.vpLeft = r.left;
        // The gutter offset: caretX lives in .editor-code space while
        // the parked textarea positions against .editor-canvas.
        const canvas = node.querySelector(".editor-canvas") as unknown as HTMLElement | null;
        const code = node.querySelector(".editor-code") as unknown as HTMLElement | null;
        if (canvas && code) {
          const g = code.getBoundingClientRect().left - canvas.getBoundingClientRect().left;
          if (g > 0) v.gutterPx = g;
        }
      };
      measure();
      queueMicrotask(() => {
        if ((node as unknown as { isConnected?: boolean }).isConnected !== false) measure();
      });
    };
  }
  return v.vpRef;
}

function minimapRefOf(v: EditorView): (el: unknown) => void {
  if (v.mmRef === null) {
    v.mmRef = (el: unknown): void => {
      const node = el as HTMLElement | null;
      v.mmEl = node;
      if (!node) {
        endMinimapDrag(v);
        v.mmH = 0;
        return;
      }
      // The rail's height is layout-owned; read clientHeight once the node is
      // live (the ref fires before insertion). A repaint is scheduled only
      // when the effective height changes (not when it equals the fallback).
      queueMicrotask(() => {
        if (v.mmEl !== node) return;
        if ((node as unknown as { isConnected?: boolean }).isConnected === false) return;
        adoptMinimapRailHeight(v, node.clientHeight, true);
      });
    };
  }
  return v.mmRef;
}

function taRefOf(v: EditorView): (el: unknown) => void {
  if (v.taRef === null) {
    v.taRef = (el: unknown): void => {
      v.ta = el as HTMLTextAreaElement | null;
    };
  }
  return v.taRef;
}

function probeRefOf(v: EditorView): (el: unknown) => void {
  if (v.probeRef === null) {
    v.probeRef = (el: unknown): void => {
      const node = el as HTMLElement | null;
      if (!node) return; // unmount: a stale probe reads offsetWidth 0 (a
      // no-op remeasure that keeps the last good advance), so leave it.
      probeNode = node;
      queueMicrotask(() => remeasureCharWidth());
    };
  }
  return v.probeRef;
}

// ── Wrap capacity probe ──────────────────────────────────────────────────────
// The `.editor-wrap-probe` row is a zero-height clip of the real row chain
// (gutter + code), so its <code> wraps at exactly the live row width; the
// ref binary-searches that layout, then empties the element. A host with no
// layout fits everything -> the search returns the cap, i.e. the unwrapped
// geometry (the documented fallback).

function probeWrapCols(el: HTMLElement): number {
  const fits = (n: number): boolean => {
    el.textContent = "0".repeat(n);
    // !(h >= 1.5 rows) holds for one row (h=20), for nothing painted (h=0),
    // and for a host with no layout engine at all (h undefined -> NaN never
    // reaches the threshold).
    return !(el.offsetHeight >= EDIT_LINE_H * 1.5);
  };
  const cols = searchWrapCols(fits);
  el.textContent = "";
  return cols;
}

function remeasureWrapCols(v: EditorView, repaintOnChange = false): void {
  if (v.wrapEl === null) return;
  const cols = probeWrapCols(v.wrapEl);
  if (cols !== v.wrapCols) {
    v.wrapCols = cols;
    if (repaintOnChange) v.repaint?.();
  }
}

/** The capacity the geometry layer uses: non-finite until wrap is on AND a
 *  probe landed, which keeps every consumer in the unwrapped formulas. */
function wrapColsOf(v: EditorView): number {
  return v.wrapOn && v.wrapCols > 0 ? v.wrapCols : Number.POSITIVE_INFINITY;
}

/** Click x -> model column, wrap-aware: the y-offset picks the visual row,
 *  the row-local cell mapping picks the column (clicks past a wrapped row's
 *  text clamp to the wrap point, past the last row's to the line end). */
function hitCol(line: string, cw: number, x: number, yInRow: number, cols: number): number {
  if (!Number.isFinite(cols)) return colForX(line, x, cw);
  const starts = rowStartCols(line, cols);
  const r = Math.min(starts.length - 1, Math.max(0, Math.floor(yInRow / EDIT_LINE_H)));
  const from = starts[r]!;
  const to = r + 1 < starts.length ? starts[r + 1]! : line.length;
  return colAtRowCell(line, from, to, Math.max(0, x / cw));
}

function wrapProbeRefOf(v: EditorView): (el: unknown) => void {
  if (v.wrapProbeRef === null) {
    v.wrapProbeRef = (el: unknown): void => {
      const node = el as HTMLElement | null;
      v.wrapEl = node;
      if (node === null) return; // unmount (wrap off): the render that turns
      // wrap back on remounts the probe and measures again.
      queueMicrotask(() => {
        if ((node as unknown as { isConnected?: boolean }).isConnected === false) return;
        remeasureWrapCols(v, true); // the first wrap frame renders unwrapped; this repaint wraps
      });
    };
  }
  return v.wrapProbeRef;
}

/** The foot bar's jump grammar: `N` (line only, column kept) or `N:M`, both
 *  1-based with positive integers. Anything else is null (the caller refuses
 *  by keeping the box open); clamping to the buffer is setCaret's job. */
function parseGotoSpec(raw: string): { line: number; col?: number } | null {
  const m = /^(\d+)(?::(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const line = Number(m[1]);
  const col = m[2] === undefined ? undefined : Number(m[2]);
  if (!Number.isInteger(line) || line < 1) return null;
  if (col !== undefined && (!Number.isInteger(col) || col < 1)) return null;
  return { line, col };
}

/** Carry the window so `line` sits inside the windowed slice (wrapped: its
 *  FIRST visual row, per the go-to-line contract). Keyboard moves ride the
 *  browser's own focus-scroll for the parked textarea, but a programmatic
 *  jump (goto, find-match walk) has no such helper. Setting node.scrollTop
 *  re-enters onScroll with the same number in a real browser (a no-op
 *  repaint); the view state here is already correct, so the caller commits
 *  once regardless. */
function scrollLineIntoView(v: EditorView, line: number, tops: number[] | null): void {
  const vh = v.viewportH || 30 * EDIT_LINE_H;
  const rowTop = (tops !== null ? tops[line] ?? line : line) * EDIT_LINE_H;
  if (rowTop < v.scrollTop) v.scrollTop = rowTop;
  else if (rowTop + EDIT_LINE_H > v.scrollTop + vh) v.scrollTop = rowTop + EDIT_LINE_H - vh;
  if (v.vp && v.vp.scrollTop !== v.scrollTop) v.vp.scrollTop = v.scrollTop;
}

const findOptsOf = (v: EditorView): FindOptions => ({
  caseSensitive: v.findCase,
  wholeWord: v.findWord,
  regex: v.findRegex,
});

/** A stale cursor index (edits can shrink the match list under the widget)
 *  clamps into the live list; navigation wraps separately. */
const clampFindCursor = (i: number, n: number): number =>
  n <= 0 ? 0 : Math.min(Math.max(i, 0), n - 1);

export interface FileEditorProps {
  path: string;
  session: EditorSession;
  /** Paint lang for the layer (the viewer's override already folded in). */
  lang: string | undefined;
  /** The foot bar's syntax chooser: the auto-detected lang, the in-force
   * paint override (undefined = Auto), and the setter routing to the
   * viewer's store seam so BOTH shapes share one override per path. */
  guessed: string | undefined;
  override?: string;
  onLang?: (path: string, lang: string | null) => void;
  showWs: boolean;
  /** Hand the next session state to the app (buffer, caret, scroll poke). */
  onCommit: (path: string, next: EditorSession) => void;
  /** Ctrl/Cmd+S: the app owns the wire (saveFile + the conflict dialog). */
  onSave: (path: string) => void;
  onReload: (path: string) => void;
  onToggleWs: () => void;
  /** Word wrap: greedy word-boundary soft wrap at the live code width;
   *  editor-wrap.ts owns the geometry contract, files.ts the pref. */
  wrap: boolean;
  onToggleWrap: () => void;
  /** The foot bar's markdown-preview eye: opens the path's rendered tab.
   *  Rendered only for markdown files (the guess is the gate). Absent = no
   *  button. */
  onPreview?: (path: string) => void;
  /** HOT EXIT: the session stash is OFF (a sessionStorage write failed with
   *  quota once); the foot bar says so honestly instead of silently. */
  stashOff?: boolean;
}

export function FileEditor(p: FileEditorProps): JsxChild {
  const buf = p.session.buffer;
  const v = viewOf(p.path);
  const cw = charWidth();
  const total = buf.lines.length;
  v.wrapOn = p.wrap === true;
  const cols = wrapColsOf(v);
  const wrapped = Number.isFinite(cols);
  // Row-tops prefix (visual rows above each line), memoized on (lines
  // identity, capacity): edits miss (fresh lines array), scrolls/webfont
  // repaints hit. Unwrapped it is the linear identity, which reduces every
  // consumer below to the shipped single-row formulas.
  const geo = v.wrapTops !== null && v.wrapTops.lines === buf.lines && v.wrapTops.cols === cols
    ? v.wrapTops
    : { lines: buf.lines, cols, tops: lineTops(buf.lines, cols) };
  v.wrapTops = geo;
  const tops = wrapped ? geo.tops : null;
  // Visual row count + scroll clamp: an edit, wrap toggle or resize can
  // shrink the canvas under a parked offset; clamp before windowing so the
  // slice and the minimap thumb both read the legal offset.
  const totalRows = geo.tops[total] ?? total;
  v.totalRows = totalRows;
  const clampVh = v.viewportH;
  const maxTop = Math.max(0, totalRows * EDIT_LINE_H - clampVh);
  if (clampVh > 0 && v.scrollTop > maxTop) {
    v.scrollTop = maxTop;
    if (v.vp !== null && v.vp.scrollTop !== maxTop) v.vp.scrollTop = maxTop;
  }
  let start: number;
  let end: number;
  if (wrapped) {
    start = lineAtRow(geo.tops, Math.max(0, Math.floor(v.scrollTop / EDIT_LINE_H) - OVERSCAN));
    end = Math.min(
      total,
      lineAtRow(geo.tops, Math.ceil((v.scrollTop + (v.viewportH || 30 * EDIT_LINE_H)) / EDIT_LINE_H) + OVERSCAN) + 1,
    );
  } else {
    start = Math.max(0, Math.floor(v.scrollTop / EDIT_LINE_H) - OVERSCAN);
    const windowRows = Math.ceil((v.viewportH || 30 * EDIT_LINE_H) / EDIT_LINE_H) + OVERSCAN * 2;
    end = Math.min(total, start + windowRows);
  }
  const slice = buf.lines.slice(start, end);
  const runs = tokenizeFileLines(slice, p.lang);
  // Gutter marks (files/status.ts): the engine debounces the buffer-vs-base
  // diff on this lines array's IDENTITY -- a scroll repaint hands over the
  // same array and never resets the timer -- and marks arrive later through
  // marksAtom (spread into the app's render deps), painting through the sig
  // fold below.
  noteBufferText(p.path, buf.lines, buf.endsNL);
  const marks = marksFor(p.path);

  // Minimap geometry (editor-minimap.ts owns the arithmetic): cached rail /
  // viewport heights and the canvas row formula, zero layout reads here. The
  // static marks and cursor groups are reused vnode objects (row-cache idiom)
  // so a scroll repaint bails their subtrees and patches only the thumb.
  const mmRailH = minimapRailHeightOf(v);
  const mmContent = minimapContentOf(v);
  let mmMarksNode: JsxChild;
  const mmMarksCache = v.mmMarksCache;
  if (
    mmMarksCache !== null &&
    mmMarksCache.marks === marks &&
    mmMarksCache.tops === geo.tops &&
    mmMarksCache.totalRows === totalRows &&
    mmMarksCache.railH === mmRailH
  ) {
    v.mmStats.marksHits++;
    mmMarksNode = mmMarksCache.node;
  } else {
    v.mmStats.marksMisses++;
    const bands = minimapMarkBands(marks, minimapRowOfLine(tops, total), totalRows, mmRailH, MINIMAP_PAD);
    mmMarksNode = buildMinimapMarksNode(bands);
    v.mmMarksCache = { marks, tops: geo.tops, totalRows, railH: mmRailH, bands, node: mmMarksNode };
  }
  let mmCursorsNode: JsxChild;
  const mmCursorsCache = v.mmCursorsCache;
  if (
    mmCursorsCache !== null &&
    mmCursorsCache.sels === buf.sels &&
    mmCursorsCache.primary === buf.primary &&
    mmCursorsCache.tops === geo.tops &&
    mmCursorsCache.totalRows === totalRows &&
    mmCursorsCache.cols === cols &&
    mmCursorsCache.railH === mmRailH
  ) {
    v.mmStats.cursorHits++;
    mmCursorsNode = mmCursorsCache.node;
  } else {
    v.mmStats.cursorMisses++;
    const rowOfLine = minimapRowOfLine(tops, total);
    const rowOfCaret = wrapped
      ? (sel: { head: Pos }): number => {
          const h = sel.head;
          const starts = rowStartCols(buf.lines[h.line] ?? "", cols);
          return rowOfLine(h.line) + rowIndexOfCol(starts, h.col);
        }
      : undefined;
    const ticks = minimapCursorTicks(buf.sels, buf.primary, rowOfLine, totalRows, mmRailH, MINIMAP_PAD, rowOfCaret);
    mmCursorsNode = buildMinimapCursorsNode(ticks);
    v.mmCursorsCache = {
      sels: buf.sels,
      primary: buf.primary,
      tops: geo.tops,
      totalRows,
      cols,
      railH: mmRailH,
      ticks,
      node: mmCursorsNode,
    };
  }
  const mmThumb = minimapThumb(v.scrollTop, mmContent.viewportH, mmContent.contentH, mmRailH, MINIMAP_PAD);
  const mmMaxScroll = Math.max(0, mmContent.contentH - mmContent.viewportH);
  const mmScrollNow = Math.max(0, Math.min(mmMaxScroll, v.scrollTop));

  // The poke the shared cell width uses to repaint this editor when the
  // webfont settles; refreshed every render so it captures the live props.
  v.repaint = () => p.onCommit(p.path, p.session);
  // The live slots cached row handlers read through (see EditorView.live).
  v.live = { buf, session: p.session, commit: p.onCommit };

  const act = (next: TextBuffer): void => {
    if (next === buf) return;
    clearInput(v);
    p.onCommit(p.path, { ...p.session, buffer: next });
  };
  /** The find scan for the widget's current state, memoized on (lines
   *  identity, query, toggles). The strip re-renders on every commit
   *  (scrolls included); without this the pure finder would rescan the
   *  whole file per render. */
  const findNow = (): FindResult => {
    const c = v.findCache;
    if (c !== null && c.lines === buf.lines && c.query === v.findQuery && c.cs === v.findCase && c.ww === v.findWord && c.rx === v.findRegex) {
      return c.result;
    }
    const result = findMatches(buf.lines, v.findQuery, findOptsOf(v));
    v.findCache = { lines: buf.lines, query: v.findQuery, cs: v.findCase, ww: v.findWord, rx: v.findRegex, result };
    return result;
  };

  // Caret pixel position (visual column -> px), both for the overlay and
  // for parking the hidden textarea under it (the IME candidate window
  // follows the caret). Same mapping the hit-test inverts: xForCol on the
  // single row; wrapped, the row's local cells from the row's start column.
  const head = buf.sels[buf.primary]?.head ?? { line: 0, col: 0 };
  const headText = buf.lines[head.line] ?? "";
  const headStarts = wrapped ? rowStartCols(headText, cols) : null;
  const caretRow = headStarts !== null ? rowIndexOfCol(headStarts, head.col) : 0;
  const caretX = headStarts !== null
    ? cellsBetween(headText, headStarts[caretRow]!, head.col) * cw
    : xForCol(headText, head.col, cw);
  // Matched-bracket highlight: the pair adjacent to the (primary) caret and
  // its mate. Memoized on (lines identity, caret head) -- it still appears
  // on adjacency and vanishes on move for free, and never lags the buffer
  // (any text edit builds a fresh lines array, which misses the cache).
  const mc = v.matchCache;
  let match: { a: Pos; b: Pos } | undefined;
  if (mc !== null && mc.lines === buf.lines && mc.line === head.line && mc.col === head.col) {
    match = mc.result;
  } else {
    match = matchBracket(buf.lines, head);
    v.matchCache = { lines: buf.lines, line: head.line, col: head.col, result: match };
  }

  // HOT EXIT: when the stash is off (quota), a dirty buffer says so -- the
  // reload-safety that normally hides behind "edited" is honestly missing.
  const statusText = p.session.saving
    ? "saving..."
    : buf.dirty
      ? p.stashOff
        ? "edited \u00b7 stash off"
        : "edited"
      : "saved";

  // ── row:col readout + jump ───────────────────────────────────────────────
  // The readout renders from the primary head, so every caret move repaints
  // it for free (onCommit owns the render). Clicking it swaps in a small
  // uncontrolled input (the settings-edit idiom): the DOM holds the bytes,
  // the view state keeps only the open bit plus a text mirror so a
  // re-render re-patching the input never wipes what was typed.
  const openGoto = (): void => {
    v.gotoOpen = true;
    v.gotoText = `${head.line + 1}:${head.col + 1}`;
    p.onCommit(p.path, p.session);
  };
  const closeGoto = (backToEditor: boolean): void => {
    v.gotoOpen = false;
    if (backToEditor) v.ta?.focus();
    p.onCommit(p.path, p.session);
  };
  const submitGoto = (): void => {
    const g = parseGotoSpec(v.gotoEl?.value ?? v.gotoText);
    // Honest refusal: a bad spec leaves the box OPEN for the fix -- no jump,
    // no close, no buffer touch.
    if (!g) return;
    const line = Math.min(g.line - 1, total - 1);
    const next = setCaret(buf, { line, col: g.col === undefined ? head.col : g.col - 1 });
    // Keyboard moves never scroll the viewport (the browser's own focus
    // scroll does that for the parked textarea), but a jump has no such
    // helper: carry the window so the caret row is inside the windowed
    // slice (the shared scrollLineIntoView -- the find widget's match walk
    // rides the exact same seam; wrapped tops put the FIRST visual row on
    // screen).
    scrollLineIntoView(v, line, tops);
    v.gotoOpen = false;
    // preventScroll: bare focus() scrolls the viewport back to the
    // textarea's parked (still pre-jump) row -- act repaints it after --
    // and that real scroll re-commits the stale offset, undoing the jump.
    v.ta?.focus({ preventScroll: true });
    act(next); // setCaret: primary head at the target, list collapsed to one caret
  };

  // ── find & replace actions (pure finder in editor-find.ts) ──────────────
  // The selected match goes THROUGH the buffer machine (selectRange /
  // performTx), so it paints with the theme's own selection layer and the
  // replaces land as ONE undo step each with the dirty flag re-derived.
  const findGo = (target: TextBuffer, matches: FindMatch[], i: number): void => {
    const m = matches[i]!;
    v.findCursor = i;
    scrollLineIntoView(v, m.line, tops);
    act(selectRange(target, { line: m.line, col: m.from }, { line: m.line, col: m.to }));
  };
  const openFind = (): void => {
    // A NON-EMPTY SINGLE-LINE selection (the primary one) prefills the
    // query verbatim -- no trim -- and the walk below runs on it; a caret
    // or a multi-line selection leaves the persisted query EXACTLY as it
    // was. The seed lands BEFORE findNow: the input and the re-aim walk
    // both read v.findQuery, so the existing pipeline needs no knowing.
    const pre = selectionPrefill(buf.lines, buf.sels[buf.primary]);
    if (pre !== null) v.findQuery = pre;
    v.findOpen = true;
    v.findFocus = "query";
    const found = findNow();
    if (found.ok && found.matches.length > 0) {
      // Re-aim at the first occurrence at/after the caret (wrap otherwise)
      // instead of always snapping back to the top of the file.
      const h = buf.sels[buf.primary]?.head ?? { line: 0, col: 0 };
      findGo(buf, found.matches, indexAtOrAfter(found.matches, h));
      return;
    }
    p.onCommit(p.path, p.session); // repaint the count / the honest error
  };
  const closeFind = (backToEditor: boolean): void => {
    v.findOpen = false;
    v.findFocus = null;
    // Closing NEVER touches the buffer: the current match stays selected.
    if (backToEditor) v.ta?.focus();
    p.onCommit(p.path, p.session);
  };
  const stepFind = (dir: 1 | -1): void => {
    const found = findNow();
    if (!found.ok || found.matches.length === 0) return;
    const n = found.matches.length;
    findGo(buf, found.matches, (clampFindCursor(v.findCursor, n) + dir + n) % n);
  };
  /** Re-aim at the first match of the CURRENT query+toggles (typing and
   *  toggling share this); a miss (or an error) just repaints the strip. */
  const refreshFind = (): void => {
    v.findCursor = 0;
    const found = findNow();
    if (found.ok && found.matches.length > 0) {
      findGo(buf, found.matches, 0);
      return;
    }
    p.onCommit(p.path, p.session);
  };
  const doReplaceOne = (): void => {
    const found = findNow();
    if (!found.ok || found.matches.length === 0) return;
    const m = found.matches[clampFindCursor(v.findCursor, found.matches.length)]!;
    const repl = v.replEl?.value ?? v.findRepl;
    v.findRepl = repl; // keep the mirror honest (a repaint re-seeds from it)
    // Regex mode: the replacement is a template expanded against THIS
    // match's captures (literal mode: verbatim, expandReplacement's gate).
    const text = expandReplacement(buf.lines[m.line] ?? "", m, repl, v.findQuery, findOptsOf(v));
    const next = replaceMatch(buf, m, text, Date.now());
    const after = findMatches(next.lines, v.findQuery, findOptsOf(v));
    if (after.ok && after.matches.length > 0) {
      // Advance PAST the replaced span -- by the EXPANDED text's length,
      // not the raw template's: a replacement that itself matches the
      // query must not be found (and re-replaced) forever.
      findGo(next, after.matches, indexAtOrAfter(after.matches, { line: m.line, col: m.from + text.length }));
      return;
    }
    v.findCursor = 0;
    act(next);
  };
  const doReplaceAll = (): void => {
    const found = findNow();
    if (!found.ok || found.matches.length === 0) return;
    const repl = v.replEl?.value ?? v.findRepl;
    v.findRepl = repl;
    v.findCursor = 0;
    // Per-match expansion: every occurrence gets the text its OWN captures
    // yield (two different matches can expand differently); still ONE
    // block undo step for the whole sweep.
    act(replaceAll(buf, found.matches, (m, line) => expandReplacement(line, m, repl, v.findQuery, findOptsOf(v)), Date.now()));
  };
  const doSelectAllOccurrences = (): void => {
    const found = findNow();
    if (!found.ok || found.matches.length === 0) return;
    const i = clampFindCursor(v.findCursor, found.matches.length);
    // The widget yields: with every occurrence selected as a caret, focus
    // returns to the editor so the EXISTING multi-caret typing takes over.
    v.findOpen = false;
    v.findFocus = null;
    v.findCursor = i;
    act(selectOccurrences(buf, found.matches, i));
    v.ta?.focus();
  };

  return (
    <div className={`editor${p.wrap ? " is-wrap" : ""}`} data-path={p.path}>
      <div className="editor-stage">
        <div
          className="editor-viewport"
          ref={vpRefOf(v)}
        onScroll={(e: Event) => {
          const node = e.currentTarget as unknown as HTMLElement;
          v.scrollTop = node.scrollTop;
          v.viewportH = node.clientHeight;
          v.viewportW = node.clientWidth;
          // Scroll-only change: poke the app's render (same session, new
          // map) so the windowed slice re-computes.
          p.onCommit(p.path, p.session);
        }}
        onMousedown={(e: MouseEvent) => {
          // A row claims its own click (its handler preventDefaults, which
          // bubbles here); what reaches THIS handler is the empty area the
          // sheet paints BELOW the last line once the viewport fills the
          // full pane. VS Code lands the caret at the buffer's END there --
          // never a phantom row past the buffer -- and starting a drag
          // selects back up through the text (the move clamps to the last
          // line; EDIT_LINE_H still owns every row's math).
          if (e.defaultPrevented) return;
          // GENUINE background clicks only: a row claimed its press (the
          // defaultPrevented gate above), a scrollbar press arrives with an
          // offset past the client box, and any other non-row target (the
          // capture textarea is pointer-transparent in real browsers) must
          // never teleport the caret to buffer END.
          // currentTarget is absent in the raw-payload test DOM (dom-helper
          // does not stamp it), so the scoping applies only where a real
          // browser (or a pin that passes currentTarget explicitly) speaks.
          const bg = (e as unknown as { currentTarget?: HTMLElement }).currentTarget;
          if (bg) {
            const ox = (e as unknown as { offsetX?: number }).offsetX;
            const oy = (e as unknown as { offsetY?: number }).offsetY;
            if (ox !== undefined && ox >= bg.clientWidth) return;
            if (oy !== undefined && oy >= bg.clientHeight) return;
            const t = e.target as unknown as HTMLElement | null;
            if (t && t !== bg && !t.className?.includes?.("editor-canvas")) return;
          }
          e.preventDefault();
          // preventScroll: bare focus() scrolls the viewport to the
          // textarea's parked (stale) caret line before the press lands.
          v.ta?.focus({ preventScroll: true });
          v.boxAnchor = null;
          beginDrag(v);
          act(docEnd(buf, e.shiftKey));
        }}
        onMousemove={(e: MouseEvent) => {
          // Element-side ride of a live drag: moves over the editor reach
          // this prop, every other surface is heard by the document
          // listener beginDrag attached (the event stamp inside dragMove
          // keeps a real-browser move, which rides both, applied once).
          if (v.dragging) v.dragMove?.(e);
        }}
        onMouseup={() => {
          if (v.dragging) endDrag(v);
        }}
      >
        {/* The scroll spacer: total file height; the rendered rows ride the
            absolutely positioned window, so a capped file costs viewport
            rows of DOM, not its whole line count. The hidden capture
            textarea lives INSIDE the canvas and parks under the caret --
            its coordinates never exceed the canvas the rows already size
            (wrap clamps the park via parkTaLeft), so it adds no scroll
            area, and the IME candidate window follows the caret like every
            real editor's. */}
        <div className="editor-canvas" style={{ height: `${(tops !== null ? tops[total]! : total) * EDIT_LINE_H}px` }}>
          <textarea
            className="editor-input"
            data-bwignore="true"
            data-1p-ignore="true"
            data-lpignore="true"
            aria-label={`Editing ${p.path}`}
            spellcheck="false"
            autocorrect="off"
            autocapitalize="off"
            wrap="off"
            style={{
              left: `${wrapped ? parkTaLeft(caretX + v.gutterPx, v.viewportW, TA_PARK_W) : caretX + v.gutterPx}px`,
              top: `${((tops !== null ? tops[head.line] ?? head.line : head.line) + caretRow) * EDIT_LINE_H}px`,
            }}
            ref={taRefOf(v)}
            onKeydown={(e: KeyboardEvent) => onKeyDown(e, p, v, act, { openFind, closeFind })}
            onCompositionstart={() => {
              v.composing = true;
            }}
            onCompositionend={(e: CompositionEvent) => {
              v.composing = false;
              const text = e.data ?? v.ta?.value ?? "";
              clearInput(v);
              // Commit ONLY on end -- one block step, never per code unit.
              if (text !== "") act(insertText(buf, text, { kind: "block", time: Date.now() }));
            }}
            onPaste={(e: ClipboardEvent) => {
              e.preventDefault();
              const raw = e.clipboardData?.getData("text/plain") ?? v.ta?.value ?? "";
              clearInput(v);
              const text = raw.replace(/\r\n?/g, "\n");
              if (text !== "") act(insertText(buf, text, { kind: "block", time: Date.now() }));
            }}
            onCopy={() => {
              // Residue cleaner only: the copy is written through copyText,
              // but a stray native copy must not leave the textarea dirty.
              clearInput(v);
            }}
          />
          {/* The wrap-capacity probe (mounted only while wrapped): see the
              probe section above for why and how. */}
          {p.wrap ? (
            <div className="editor-line editor-wrap-probe" aria-hidden="true">
              <span className="file-ln">1</span>
              <code className="editor-code" ref={wrapProbeRefOf(v)}></code>
            </div>
          ) : null}
          <div className="editor-window" style={{ top: `${(tops !== null ? tops[start]! : start) * EDIT_LINE_H}px` }}>
            {slice.map((line, i) => {
              const n = start + i;
              const lineRuns = runs[i]!;
              const mark = marks !== null ? marks[n] ?? null : null;
              // Wrapped: the line's row-start columns drive its height, its
              // selection rects, and the tints. Unwrapped: the shipped
              // single-row layer, untouched.
              const starts = wrapped ? rowStartCols(line, cols) : null;
              const sel = starts !== null ? selRectsWrapped(buf, n, cw, starts) : selRects(buf, n, cw);
              // The paint signature: everything the row's DOM shows besides
              // text + token runs -- selection-rect geometry, the caret
              // cell, this row's bracket-pair columns, the whitespace-mark
              // pref, the cell width, the wrap shape (a capacity change
              // re-segments the same line), and the gutter mark. Only the
              // head row renders a caret, so caret position matters to that
              // row alone.
              const caretHere = !v.composing && n === head.line;
              const mCols = match === undefined
                ? ""
                : ([match.a, match.b] as const).filter((pt) => pt.line === n).map((pt) => pt.col).join(",");
              const sig = `${sel.sig}|${caretHere ? `c${caretX}:${caretRow}` : ""}|${mCols}|${p.showWs ? "w" : "-"}|${cw}${starts !== null ? `|w${starts.length}x${cols}` : ""}${mark !== null ? `|g${MARK_TOKEN[mark]}` : ""}`;
              const cached = v.rows.get(n);
              if (cached !== undefined && cached.text === line && cached.runs === lineRuns && cached.sig === sig) {
                // Identical vnode object: the diff bails out of the whole
                // row subtree (props, listeners, children -- nothing moves).
                return cached.node;
              }
              const node: JsxChild = (
                <div
                  key={n}
                  className="editor-line"
                  data-line={n + 1}
                  style={starts !== null && starts.length > 1 ? { height: `${starts.length * EDIT_LINE_H}px` } : undefined}
                  onMousedown={(e: MouseEvent) => {
                    // The row vnode can outlive this render: read the live
                    // slots, never a captured buffer.
                    const live = v.live;
                    if (live === null) return;
                    const now = live.buf;
                    const w = charWidth();
                    e.preventDefault();
                    // preventScroll: same -- never yank the view to the
                    // parked caret on press.
                    v.ta?.focus({ preventScroll: true });
                    const codeEl = (e.currentTarget as unknown as HTMLElement).querySelector(".editor-code");
                    const codeRect = codeEl ? codeEl.getBoundingClientRect() : null;
                    const left = codeRect ? codeRect.left : v.codeLeft;
                    v.codeLeft = left || v.codeLeft;
                    const pos: Pos = {
                      line: n,
                      col: hitCol(now.lines[n] ?? "", w, e.clientX - left, codeRect ? e.clientY - codeRect.top : 0, wrapColsOf(v)),
                    };
                    if (e.altKey && e.shiftKey) {
                      // Box drag: anchor = line + VISUAL column (the drag's
                      // x / cell width), then every move rebuilds the whole
                      // box from the anchor (never incremental).
                      v.boxAnchor = { line: n, vcol: Math.max(0, (e.clientX - left) / w) };
                      beginDrag(v);
                      rowAct(v, boxSelect(now, v.boxAnchor, v.boxAnchor));
                      return;
                    }
                    v.boxAnchor = null;
                    if (e.altKey) {
                      // Alt+click: discrete caret add/remove at the CLICK
                      // POINT (the shipped rule -- not VS Code's
                      // selection-end remap). Discrete on purpose: no drag
                      // starts, so the next plain drag still extends the
                      // primary range normally.
                      rowAct(v, altClickCaret(now, pos));
                      return;
                    }
                    beginDrag(v);
                    rowAct(v, e.shiftKey ? extendSelTo(now, pos) : setCaret(now, pos));
                  }}
                  onDblclick={(e: MouseEvent) => {
                    const live = v.live;
                    if (live === null) return;
                    const now = live.buf;
                    const w = charWidth();
                    e.preventDefault();
                    const codeEl = (e.currentTarget as unknown as HTMLElement).querySelector(".editor-code");
                    const codeRect = codeEl ? codeEl.getBoundingClientRect() : null;
                    const left = codeRect ? codeRect.left : v.codeLeft;
                    rowAct(v, selectWordAt(now, {
                      line: n,
                      col: hitCol(now.lines[n] ?? "", w, e.clientX - left, codeRect ? e.clientY - codeRect.top : 0, wrapColsOf(v)),
                    }));
                  }}
                >
                  {/* The number cell doubles as the gutter's mark rail: the
                      overlay is absolute (CSS-owned, zero layout), and the
                      UNMARKED branch keeps this cell's children exactly the
                      plain row-count text -- byte-identical to the
                      pre-gutter DOM. */}
                  <span className="file-ln" aria-hidden="true">
                    {mark !== null
                      ? [<span key="k" className={`ws-mark ${MARK_CLASS[mark]}`} />, String(n + 1)]
                      : n + 1}
                  </span>
                  <code className="editor-code">
                    {sel.spans}
                    {matchRects(match, n, cw, buf.lines, starts)}
                    {caretHere ? (
                      <span
                        className="editor-caret"
                        style={{
                          left: `${caretX}px`,
                          ...(caretRow > 0 ? { top: `${caretRow * EDIT_LINE_H}px` } : {}),
                          height: `${EDIT_LINE_H}px`,
                        }}
                        aria-hidden="true"
                      />
                    ) : null}
                    {codeSpans(lineRuns, p.showWs, line)}
                    {line === "" ? "\u00a0" : null}
                  </code>
                </div>
              );
              if (v.rows.size >= ROW_CACHE_MAX) {
                for (const k of v.rows.keys()) if (k < start || k >= end) v.rows.delete(k);
                if (v.rows.size >= ROW_CACHE_MAX) v.rows.clear();
              }
              v.rows.set(n, { text: line, runs: lineRuns, sig, node });
              return node;
            })}
          </div>
        </div>
        {/* One probe measures the shared glyph advance (all editors share the
            face). The ref stores the node so a font-settled re-measure can
            re-read it, and defers the first read to a microtask so a
            measurement that changes the advance repaints through a fresh
            render instead of re-entering the mount/patch already running. The
            test DOM reports no geometry (offsetWidth 0) and the fallback
            holds; document.fonts drives the real-browser re-measure. */}
        <span className="editor-measure" aria-hidden="true" ref={probeRefOf(v)}>{Array.from({ length: 100 }, () => "0").join("")}</span>
        </div>
        {/* The minimap scrollbar rail: a flex sibling (never overlays text),
            hit target wider than the visible track. A press snapshots the
            rail rect once; marks/cursor ticks/thumb paint from the pure
            editor-minimap projection with cached static group vnodes. */}
        <div
          className="editor-minimap"
          role="scrollbar"
          aria-orientation="vertical"
          aria-label={`${p.path} minimap scrollbar`}
          aria-valuemin="0"
          aria-valuemax={String(Math.round(mmMaxScroll))}
          aria-valuenow={String(Math.round(mmScrollNow))}
          ref={minimapRefOf(v)}
          onMousedown={(e: MouseEvent) => {
            e.preventDefault();
            const rail = minimapRailRect(v);
            if (rail === null) return;
            const content = minimapContentOf(v);
            v.mmDragSnap = { top: rail.top, height: rail.height, contentH: content.contentH, viewportH: content.viewportH };
            beginMinimapDrag(v);
            minimapScrollFromSnapshot(v, v.mmDragSnap, e.clientY);
          }}
          onMouseup={() => {
            if (v.mmDragging) endMinimapDrag(v);
          }}
          onDragstart={(e: Event) => e.preventDefault()}
        >
          <div className="editor-minimap-track" aria-hidden="true">
            {mmMarksNode}
            <span className="editor-minimap-thumb" style={{ top: `${mmThumb.y}px`, height: `${mmThumb.h}px` }} />
            {mmCursorsNode}
          </div>
        </div>
      </div>
      {v.findOpen
        ? // The find & replace strip: the house popover idiom (the goto
          // box's uncontrolled-input + text-mirror + isConnected-microtask
          // focus, the sidebar search's aria-pressed chips and ✕ close) as
          // a block-flow row at the head of the editor column -- no new
          // positioning layer, no new colors: the current match PAINTS
          // through the buffer's own selection layer. The fields are
          // separate elements from the capture textarea (the focus guard:
          // keystrokes inside the strip structurally cannot reach the
          // buffer), and every chord the strip claims stopPropagation's on
          // top of that.
          (() => {
            const found: FindResult = findNow();
            const count = found.ok ? found.matches.length : 0;
            const cursor = clampFindCursor(v.findCursor, count);
            const btnStyle = { width: "auto", minWidth: "24px", height: "22px", padding: "0 4px", fontSize: "12px" };
            const opts: Array<{ key: "findCase" | "findWord" | "findRegex"; cls: string; glyph: string; label: string }> = [
              { key: "findCase", cls: "editor-find-case", glyph: "Aa", label: "Match case" },
              { key: "findWord", cls: "editor-find-word", glyph: "W", label: "Whole word" },
              { key: "findRegex", cls: "editor-find-regex", glyph: ".*", label: "Use regular expression" },
            ];
            const seedRef = (which: "query" | "replace") => (el: unknown): void => {
              const node = el as HTMLInputElement | null;
              if (which === "query") v.queryEl = node;
              else v.replEl = node;
              if (!node) return;
              // Mirror re-seed ONLY on drift: writing .value unconditionally
              // would reset the caret on every count repaint (the goto box
              // never re-renders mid-typing; this strip does).
              const want = which === "query" ? v.findQuery : v.findRepl;
              if (node.value !== want) node.value = want;
              if (v.findFocus === which) {
                v.findFocus = null;
                queueMicrotask(() => {
                  if ((node as unknown as { isConnected?: boolean }).isConnected !== false) node.focus();
                });
              }
            };
            const fieldKeydown = (field: "query" | "replace") => (e: KeyboardEvent): void => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFind(true); // match selection SURVIVES the close
                return;
              }
              if (e.key === "Enter" && e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                doSelectAllOccurrences();
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (field === "replace") doReplaceOne();
                else stepFind(e.shiftKey ? -1 : 1);
                return;
              }
              if ((e.ctrlKey || e.metaKey) && !e.altKey && typeof e.key === "string" && e.key.toLowerCase() === "f") {
                // Ctrl+F with the strip already open: re-aim at the query
                // field and select its text (the browser find-again seat).
                e.preventDefault();
                e.stopPropagation();
                v.queryEl?.select();
              }
            };
            return (
              <div
                className="editor-find"
                role="search"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                  flexWrap: "wrap",
                  padding: "4px 8px",
                  background: "var(--bg-canvas)",
                  borderBottom: "1px solid var(--border)",
                  fontSize: "12px",
                  color: "var(--text-muted)",
                }}
              >
                <input
                  className="editor-goto-input editor-find-query"
                  data-bwignore="true"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  style={{ width: "18ch" }}
                  type="text"
                  placeholder="Find"
                  aria-label="Find"
                  spellcheck="false"
                  ref={seedRef("query")}
                  onInput={() => {
                    v.findQuery = v.queryEl?.value ?? "";
                    refreshFind();
                  }}
                  onKeydown={fieldKeydown("query")}
                />
                {opts.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    className={`icon-btn file-reload-btn ${o.cls}${v[o.key] ? " is-on" : ""}`}
                    style={v[o.key] ? { ...btnStyle, color: "var(--accent)" } : btnStyle}
                    title={o.label}
                    aria-label={o.label}
                    aria-pressed={v[o.key] ? "true" : "false"}
                    onClick={() => {
                      v[o.key] = !v[o.key];
                      refreshFind();
                    }}
                  >
                    {o.glyph}
                  </button>
                ))}
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-find-prev"
                  style={btnStyle}
                  title="Previous match (Shift+Enter)"
                  aria-label="Previous match"
                  onClick={() => stepFind(-1)}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-find-next"
                  style={btnStyle}
                  title="Next match (Enter)"
                  aria-label="Next match"
                  onClick={() => stepFind(1)}
                >
                  ›
                </button>
                {found.ok ? (
                  <span className="editor-find-count" role="status" style={{ minWidth: "8ch", fontVariantNumeric: "tabular-nums" }}>
                    {v.findQuery === "" ? "" : count === 0 ? "No matches" : `${cursor + 1} of ${count}`}
                  </span>
                ) : (
                  <span className="editor-find-error" role="alert" title={found.error} style={{ color: "var(--error)" }}>
                    {found.error}
                  </span>
                )}
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-find-close"
                  style={btnStyle}
                  title="Close find (Esc)"
                  aria-label="Close find"
                  onClick={() => closeFind(true)}
                >
                  ✕
                </button>
                <input
                  className="editor-goto-input editor-find-replace"
                  data-bwignore="true"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  style={{ width: "18ch" }}
                  type="text"
                  placeholder="Replace"
                  aria-label="Replace"
                  spellcheck="false"
                  ref={seedRef("replace")}
                  onInput={() => {
                    v.findRepl = v.replEl?.value ?? "";
                  }}
                  onKeydown={fieldKeydown("replace")}
                />
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-replace-one"
                  style={btnStyle}
                  title="Replace the current match, advance to the next"
                  aria-label="Replace"
                  onClick={doReplaceOne}
                >
                  replace
                </button>
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-replace-all"
                  style={btnStyle}
                  title="Replace every occurrence (ONE undo step)"
                  aria-label="Replace all"
                  onClick={doReplaceAll}
                >
                  all
                </button>
                <button
                  type="button"
                  className="icon-btn file-reload-btn editor-find-select-all"
                  style={btnStyle}
                  title="Select all occurrences as carets (Alt+Enter), then type at all of them"
                  aria-label="Select all occurrences"
                  onClick={doSelectAllOccurrences}
                >
                  select all
                </button>
              </div>
            );
          })()
        : null}
      {/* The foot bar rides the viewer's idiom (the sticky seam is shared). */}
      <div className="file-view-bar editor-bar">
        {p.onLang ? (
          // The syntax chooser: same native select, same choices, same
          // store seam as the viewer, so one override per path drives both
          // shapes.
          <select
            className={
              p.override !== undefined && p.override !== p.guessed
                ? "file-view-lang is-overridden"
                : "file-view-lang"
            }
            aria-label="Syntax highlighting language"
            title={
              p.override !== undefined && p.override !== p.guessed
                ? `Painted as ${langLabel(p.override)}; auto-detected ${langLabel(p.guessed ?? "plain text")} (click to change)`
                : `Painted as ${langLabel(p.guessed ?? "plain text")}, auto-detected (click to change)`
            }
            onChange={(e: Event) => {
              const value = (e.currentTarget as unknown as { value: string }).value;
              p.onLang!(p.path, value === "" ? null : value);
            }}
          >
            <option value="" selected={p.override === undefined}>
              {`Auto (${langLabel(p.guessed ?? "plain text")})`}
            </option>
            <option value="plain" selected={p.override === "plain"}>
              {`Plain text${p.guessed === undefined ? " (auto)" : ""}`}
            </option>
            {fileViewLangChoices().map((l) => (
              <option key={l} value={l} selected={p.override === l}>
                {`${langLabel(l)}${l === p.guessed ? " (auto)" : ""}`}
              </option>
            ))}
          </select>
        ) : null}
        <span className="file-view-status" role="status">
          {`${total} line${total === 1 ? "" : "s"} \u00b7 ${statusText}`}
        </span>
        {v.gotoOpen ? (
          <input
            className="editor-goto-input"
            data-bwignore="true"
            data-1p-ignore="true"
            data-lpignore="true"
            type="text"
            aria-label="Go to line: N, or N:col (both 1-based)"
            spellcheck="false"
            ref={(el) => {
              // Re-seed on every patch (inline refs detach/attach per
              // render): the onInput mirror makes the seed idempotent, and
              // focus lands the caret in the box (the house isConnected
              // guard -- the ref fires before insertion).
              const node = el as unknown as HTMLInputElement | null;
              v.gotoEl = node;
              if (!node) return;
              node.value = v.gotoText;
              queueMicrotask(() => {
                if ((node as unknown as { isConnected?: boolean }).isConnected !== false) node.focus();
              });
            }}
            onInput={() => {
              v.gotoText = v.gotoEl?.value ?? "";
            }}
            onKeydown={(e: KeyboardEvent) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeGoto(true); // cancel: no jump, editor keeps the keystroke's owner
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                submitGoto();
              }
            }}
            onBlur={() => {
              // Walking away without submitting is a cancel, never a jump.
              if (!v.gotoOpen) return;
              closeGoto(false);
            }}
          />
        ) : (
          <button
            type="button"
            className="icon-btn file-reload-btn editor-goto-btn"
            title="Caret position (row:col). Click to jump: N keeps the column, N:M sets both."
            aria-label={`Caret at row ${head.line + 1}, column ${head.col + 1}. Jump to line.`}
            onClick={openGoto}
          >
            {`${head.line + 1}:${head.col + 1}`}
          </button>
        )}
        {p.onPreview && p.guessed === "markdown" ? (
          // The rendered-view eye: opens this path's markdown-rendered tab
          // (a distinct kind, id prefixed -- see workbench-state.ts).
          <button
            type="button"
            className="icon-btn file-reload-btn editor-preview-btn"
            title="Preview rendered markdown in a new tab"
            aria-label="Preview rendered markdown"
            onClick={() => p.onPreview!(p.path)}
          >
            <IconEye />
          </button>
        ) : null}
        <button
          type="button"
          className={`icon-btn file-reload-btn editor-ws-btn${p.showWs ? " is-on" : ""}`}
          title="Toggle visible whitespace"
          aria-label="Toggle visible whitespace"
          aria-pressed={p.showWs ? "true" : "false"}
          onClick={() => p.onToggleWs()}
        >
          <IconWhitespace />
        </button>
        <button
          type="button"
          className={`icon-btn file-reload-btn editor-wrap-btn${p.wrap ? " is-on" : ""}`}
          title="Toggle word wrap (soft wrap at the pane width)"
          aria-label="Toggle word wrap"
          aria-pressed={p.wrap ? "true" : "false"}
          onClick={() => p.onToggleWrap()}
        >
          <IconWrap />
        </button>
        <button
          type="button"
          className="icon-btn file-reload-btn file-bar-reload"
          title="Re-read the file from the top"
          aria-label="Reload"
          onClick={() => p.onReload(p.path)}
        >
          <IconReload className="file-reload-glyph" />
        </button>
      </div>
    </div>
  );
}

// ── Selection rects (the overlay layer) ────────────────────────────────────

/** Selection rectangles for one rendered row, painted from EVERY range in
 *  the list (the multicaret node gets its extra carets painted for free;
 *  only the caret itself rides `primary`). Also returns the paint signature
 *  of those rects -- the row cache reuses its vnode while the signature
 *  holds, so the sig is built from the very geometry the spans carry. */
function selRects(buf: TextBuffer, n: number, cw: number): { spans: JsxChild[]; sig: string } {
  const out: JsxChild[] = [];
  const sigs: string[] = [];
  for (let i = 0; i < buf.sels.length; i++) {
    const r = buf.sels[i]!;
    const [a, b] = r.anchor.line < r.head.line || (r.anchor.line === r.head.line && r.anchor.col <= r.head.col)
      ? [r.anchor, r.head]
      : [r.head, r.anchor];
    if (n < a.line || n > b.line) continue;
    const lineText = buf.lines[n] ?? "";
    // All px via the shared xForCol -- the same mapping the caret and the
    // hit-test use, so rects, caret and clicks land on identical cells.
    const aLeft = n === a.line ? xForCol(lineText, a.col, cw) : 0;
    if (n === b.line && n === a.line) {
      const w = xForCol(lineText, b.col, cw) - aLeft;
      if (w > 0) {
        out.push(<span key={i} className="editor-sel" style={{ left: `${aLeft}px`, width: `${w}px` }} aria-hidden="true" />);
        sigs.push(`${i}:${aLeft}+${w}`);
      }
    } else if (n === b.line) {
      const w = xForCol(lineText, b.col, cw);
      if (w > 0) {
        out.push(<span key={i} className="editor-sel" style={{ left: "0px", width: `${w}px` }} aria-hidden="true" />);
        sigs.push(`${i}:0+${w}`);
      }
    } else if (n === a.line) {
      // The ANCHOR row of a multi-row range paints from the anchor column,
      // not from 0 -- text left of the anchor is not selected.
      out.push(<span key={i} className="editor-sel" style={{ left: `${aLeft}px`, right: "0px" }} aria-hidden="true" />);
      sigs.push(`${i}:${aLeft}+R`);
    } else {
      out.push(<span key={i} className="editor-sel" style={{ left: "0px", right: "0px" }} aria-hidden="true" />);
      sigs.push(`${i}:0+R`);
    }
  }
  return { spans: out, sig: sigs.join(";") };
}

/** Wrapped selection rectangles: each range split across the line's visual
 *  rows; segments running to the row end paint the right-edge idiom
 *  (right:0), partial ones their measured cell width, at their row's top. */
function selRectsWrapped(
  buf: TextBuffer,
  n: number,
  cw: number,
  starts: number[],
): { spans: JsxChild[]; sig: string } {
  const lineText = buf.lines[n] ?? "";
  const out: JsxChild[] = [];
  const sigs: string[] = [];
  let k = 0;
  for (let i = 0; i < buf.sels.length; i++) {
    const r = buf.sels[i]!;
    const [a, b] = r.anchor.line < r.head.line || (r.anchor.line === r.head.line && r.anchor.col <= r.head.col)
      ? [r.anchor, r.head]
      : [r.head, r.anchor];
    if (n < a.line || n > b.line) continue;
    const lo = n === a.line ? a.col : 0;
    const hi = n === b.line ? Math.min(b.col, lineText.length) : lineText.length;
    for (const seg of selectionSegments(lineText, lo, hi, starts)) {
      const top = seg.row * EDIT_LINE_H;
      const style = {
        left: `${seg.left * cw}px`,
        top: `${top}px`,
        ...(seg.width !== null ? { width: `${seg.width * cw}px` } : { right: "0px" }),
      };
      // Key per SEGMENT (one selection paints several across wrapped rows),
      // not per selection -- else a wrapped range repeats key={i} and the
      // diff collides. The range index still rides the sig for cache churn.
      out.push(<span key={k++} className="editor-sel" style={style} aria-hidden="true" />);
      sigs.push(`${i}:${seg.row}@${seg.left}+${seg.width ?? "R"}@${top}`);
    }
  }
  return { spans: out, sig: sigs.join(";") };
}

/** The matched-pair tints for one rendered row (empty when nothing matches;
 *  the mate may live on a different row -- only the row that holds a bracket
 *  of the pair paints one cell). Wrapped: the cell rides its visual row at
 *  the row-local x (the caller passes the line's row starts). */
function matchRects(
  match: { a: Pos; b: Pos } | undefined,
  n: number,
  cw: number,
  lines: string[],
  starts: number[] | null,
): JsxChild[] {
  if (!match) return [];
  const out: JsxChild[] = [];
  ([match.a, match.b] as const).forEach((pt, i) => {
    if (pt.line !== n) return;
    let left: number;
    let top: number;
    if (starts !== null) {
      const row = rowIndexOfCol(starts, pt.col);
      left = cellsBetween(lines[n] ?? "", starts[row]!, pt.col) * cw;
      top = row * EDIT_LINE_H;
    } else {
      left = xForCol(lines[n] ?? "", pt.col, cw);
      top = 0;
    }
    out.push(
      <span
        key={`m${i}`}
        className="editor-match"
        data-match-line={n + 1}
        style={{ left: `${left}px`, ...(top > 0 ? { top: `${top}px` } : {}), width: `${cw}px` }}
        aria-hidden="true"
      />,
    );
  });
  return out;
}

/** shift-drag / shift-click extension (kept here so the buffer module stays
 *  about the model; same rule as editor-buffer.extendPrimary). */
function extendSelTo(buf: TextBuffer, pos: Pos): TextBuffer {
  const cur = buf.sels[buf.primary] ?? buf.sels[0]!;
  const clamped: Pos = {
    line: Math.max(0, Math.min(pos.line, buf.lines.length - 1)),
    col: Math.max(0, Math.min(pos.col, (buf.lines[Math.max(0, Math.min(pos.line, buf.lines.length - 1))] ?? "").length)),
  };
  return { ...buf, sels: buf.sels.map((r, i) => (i === buf.primary ? { anchor: cur.anchor, head: clamped } : r)) };
}

// ── Keyboard ───────────────────────────────────────────────────────────────
// Claimed BEFORE default on the textarea: typing, editing keys, navigation,
// the clipboard chords, undo/redo, Ctrl/Cmd+S and Ctrl/Cmd+F (all unclaimed
// app-wide -- the only document hotkey is Ctrl+Shift+L, and the editor never
// touches it). Ctrl+V is deliberately NOT claimed: the native paste event
// carries the text. The alt/mod chords claimed here (audited free, the
// table lives with the branches below): Alt+ArrowLeft/Right word move,
// Alt+Shift+same word-extend, Alt+Backspace/Delete word delete,
// Alt+Shift+Enter select-inside-quotes, Ctrl/Cmd+/ comment toggle,
// Ctrl/Cmd+Shift+D duplicate line (Alt+Shift+Down stays add-caret). The
// completion menu and the tab strip live on other elements, so nothing here
// fights them.
// FIND STRIP KEYS (the audited table): Ctrl/Cmd+F opens (was inert -- the
// mod branch claimed no "f"); inside the strip's fields, Enter = next match
// / replace (query/replace field), Shift+Enter = previous, Alt+Enter =
// select-all-occurrences, Escape = close (match selection survives),
// Ctrl/Cmd+F re-aims at the query. Alt+Enter is free as a chord (the
// textarea's Enter case treats it as a plain newline, and the strip's
// fields are SEPARATE elements: the buffer's keydown handler lives only on
// the capture textarea, so strip keystrokes cannot reach the buffer -- the
// focus guard is by construction; every strip-claimed chord ALSO calls
// stopPropagation, mirroring the goto box). With the strip open, the
// textarea's Escape closes it instead of collapsing the selection.

function onKeyDown(
  e: KeyboardEvent,
  p: FileEditorProps,
  v: EditorView,
  act: (next: TextBuffer) => void,
  find: { openFind: () => void; closeFind: (backToEditor: boolean) => void },
): void {
  // The IME owns the event while composing -- no intercept, no clear.
  if (v.composing || (e as KeyboardEvent & { isComposing?: boolean }).isComposing === true || e.key === "Process") return;
  const mod = e.ctrlKey || e.metaKey;
  const buf = p.session.buffer;
  const now = Date.now();
  if (mod && (e.key === "s" || e.key === "S")) {
    e.preventDefault();
    e.stopPropagation();
    p.onSave(p.path);
    return;
  }
  if (mod && !e.altKey) {
    const k = typeof e.key === "string" ? e.key.toLowerCase() : "";
    if (k === "z") {
      e.preventDefault();
      act(e.shiftKey ? redo(buf) : undo(buf));
      return;
    }
    if (k === "y") {
      e.preventDefault();
      act(redo(buf));
      return;
    }
    if (k === "a") {
      e.preventDefault();
      act(selectAll(buf));
      return;
    }
    if (k === "f") {
      // Ctrl/Cmd+F: the find strip. Free chord (grep-verified: the mod
      // branch claimed no f before, and the only document hotkey is
      // Ctrl+Shift+L). preventDefault keeps the browser's native find out.
      e.preventDefault();
      find.openFind();
      return;
    }
    if (k === "c") {
      // Copy writes through the shared copyText seam (same as Ctrl+X). The
      // old stage-the-textarea-and-let-the-native-copy-fire trick was
      // self-defeated: our own onCopy handler cleared the value inside the
      // copy event, before the default action could read it, so nothing
      // reached the clipboard. With no selection the caret's whole line is
      // the payload (with its leading newline, even on an empty line).
      const text = allCarets(buf) ? lineCopyText(buf) : stagedCopyText(buf);
      if (text === "") return;
      e.preventDefault();
      void copyText(text);
      return;
    }
    if (k === "x") {
      // A cut is a copy THEN a delete under one rule: a selection cuts the
      // selection, an empty selection cuts the caret's whole line. Still
      // never a caret-backspace.
      if (allCarets(buf)) {
        // Same leading-newline payload as Ctrl+C. A lone empty line has no
        // span to remove, so only the clipboard is written and the buffer
        // stays put.
        const text = lineCopyText(buf);
        const next = cutLines(buf, now);
        e.preventDefault();
        void copyText(text);
        if (next !== buf) act(next);
        return;
      }
      const text = stagedCopyText(buf);
      const next = backspaceSmart(buf, now);
      if (next === buf) return; // nothing staged: inert
      e.preventDefault();
      if (text !== "") void copyText(text);
      act(next);
      return;
    }
    if (k === "v") return; // native paste event
    if (k === "/") {
      // Ctrl/Cmd+/: the line-comment toggle (audited free: no branch
      // claimed "/", the only document hotkey is Ctrl+Shift+L, and the
      // browser's "/" quick-find is not a Ctrl chord). A lang without a
      // line comment (json, block-only, unknown) is an honest no-op -- but
      // the chord is consumed either way, so the browser default (Cmd+/
      // help pages) never fires behind the editor.
      e.preventDefault();
      act(toggleLineComment(buf, p.lang, now));
      return;
    }
    if (k === "d" && e.shiftKey) {
      // Ctrl/Cmd+Shift+D: duplicate line. alt+Shift+Down (VS Code's chord)
      // is taken by add-caret-below and does NOT no-op without a selection,
      // so duplicate rides this audited-free chord instead (see notes).
      e.preventDefault();
      act(duplicateLine(buf, now));
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      act(docStart(buf, e.shiftKey));
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      act(docEnd(buf, e.shiftKey));
      return;
    }
    return;
  }
  // ── The audited alt chords (the keyboard-key table's other half) ────────
  // NO per-platform fork: mac Option arrives as e.altKey and e.key stays
  // ArrowLeft/ArrowRight/Backspace/Delete/Enter for these chords, so one
  // branch serves every OS. None of them collided: alt+Arrow and
  // alt+Backspace/Delete previously FELL THROUGH to the plain cases (a
  // one-char move / one-char delete), alt+Shift+Enter fell through to the
  // plain Enter (a newline -- line moves are Alt+Shift+Arrow, NOT this
  // chord), and the only document hotkey app-wide is Ctrl+Shift+L. mac's
  // native Option-Backspace word delete never double-fires because the
  // interception happens BEFORE default, exactly like every other key here.
  if (e.altKey && !mod) {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      act(moveWordHorizontal(buf, e.key === "ArrowLeft" ? -1 : 1, e.shiftKey));
      return;
    }
    if (e.key === "Backspace") {
      e.preventDefault();
      act(deleteWord(buf, -1, now));
      return;
    }
    if (e.key === "Delete") {
      e.preventDefault();
      act(deleteWord(buf, 1, now));
      return;
    }
    if (e.key === "Enter" && e.shiftKey) {
      // Select the content of the innermost quote/backtick pair around the
      // primary caret; unpaired is an honest no-op (still consumed).
      e.preventDefault();
      act(selectInsideQuotes(buf));
      return;
    }
  }
  // VS Code's add-caret-below/above: Ctrl+Shift+Alt+Arrow OR Alt+Shift+Arrow
  // (both spellings ship -- the macOS/Windows chords differ). Claimed before
  // the plain-arrow collapse so a multi-caret list grows instead of shrinking.
  if (e.altKey && e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    act(addCaretVertical(buf, e.key === "ArrowDown" ? 1 : -1));
    return;
  }
  switch (e.key) {
    case "Backspace":
      e.preventDefault();
      act(backspaceSmart(buf, now));
      return;
    case "Delete":
      e.preventDefault();
      act(deleteForward(buf, now));
      return;
    case "Enter":
      e.preventDefault();
      act(pressEnterSmart(buf, now));
      return;
    case "Tab":
      e.preventDefault();
      act(e.shiftKey ? dedentLines(buf, now) : indentTab(buf, now));
      return;
    case "Escape":
      e.preventDefault();
      // The find strip gets there FIRST (VS Code's first-Escape): close it,
      // leave the match selection alone. Only with no strip open does the
      // usual collapse-to-primary run. Focus is already the capture
      // textarea, so there is nothing to hand back.
      if (v.findOpen) {
        find.closeFind(false);
        return;
      }
      act(collapseSelections(buf));
      return;
    case "ArrowLeft":
      e.preventDefault();
      act(moveHorizontal(buf, -1, e.shiftKey));
      return;
    case "ArrowRight":
      e.preventDefault();
      act(moveHorizontal(buf, 1, e.shiftKey));
      return;
    case "ArrowUp":
      e.preventDefault();
      act(moveVertical(buf, -1, e.shiftKey));
      return;
    case "ArrowDown":
      e.preventDefault();
      act(moveVertical(buf, 1, e.shiftKey));
      return;
    case "Home":
      e.preventDefault();
      act(smartHome(buf, e.shiftKey));
      return;
    case "End":
      e.preventDefault();
      act(smartEnd(buf, e.shiftKey));
      return;
    case "PageUp":
      e.preventDefault();
      act(moveVertical(buf, -pageRows(v), e.shiftKey));
      return;
    case "PageDown":
      e.preventDefault();
      act(moveVertical(buf, pageRows(v), e.shiftKey));
      return;
    default:
      if (e.key.length === 1 && !e.altKey && !mod) {
        e.preventDefault();
        // Brace-aware typing (auto-close / skip-over per caret).
        act(typeChar(buf, e.key, now));
      }
  }
}

/** A page is the viewport minus a little overlap, min 1 (arrows step one
 *  line; PageUp/PageDown travel this many). */
function pageRows(v: EditorView): number {
  return Math.max(1, Math.floor((v.viewportH || 30 * EDIT_LINE_H) / EDIT_LINE_H) - 2);
}

/** Clipboard payload: every range's text (joins with \n -- the multicaret
 *  clipboard contract). */
const stagedCopyText = (buf: TextBuffer): string => allSelText(buf);
