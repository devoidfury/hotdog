/// <reference lib="dom" />
// The workbench: a right-docked, resizable, collapsible pane that lives
// beside the chat column. The shell (this file) rides the panel-resize seam
// (axis x, nearEdge: its handle is on the panel's left edge, so dragging
// left GROWS it) and the WAI tab strip; the real kinds "files" (workspace
// tree) and "file" (read-only viewer) are wired by app.tsx through the
// optional wire props. The placeholder kind stays byte-identical for
// anything else.
//
// - ZERO TABS HIDES THE STRIP: with nothing to select or close, a tablist
//   would be an empty widget; the body shows one muted line instead. A
//   wired tree overrides this (the sticky seat below); the file-tree
//   entry-point button serves only shapes without one.
// - COLLAPSED UNMOUNTS the panel (returns null): a default-closed pane
//   costs nothing at rest, and a detached handle cannot be dragged anyway
//   (the seam's enabled() gate is the second lock).
// - DRAG-REORDER ships as HAND-ROLLED HTML5 drag events (draggable +
//   dragstart/dragover/drop/dragleave/dragend, zero deps): the dragged tab
//   lands on the target tab's slot (moveTab). NOT pointer events -- the
//   pointer machinery would fight tab-switching for the same gesture, while
//   HTML5's built-in movement threshold keeps click-to-activate byte-
//   identical. The "files" tab is the fixed far-left anchor: never
//   draggable, never a drop target (dragover un-prevented -> the browser
//   shows no-drop), and the strip projects it first regardless of store
//   order. Order rides the persistence codec for free (it serializes
//   state.tabs in order; the seed re-opens in order).
// - MOBILE (max-width 768px): the open panel becomes a full-width overlay
//   and the handle hides -- CSS owns the width there, nothing to drag (the
//   seam's offsetParent guard agrees); the header toggle is the only entry
//   point. The pinned tree column STACKS above the tab column there (the
//   overlay's width is the viewport; two side-by-side columns would lie).
// - TREE DOCK PIN (file-tree header, beside Refresh): while pinned the
//   "files" tab leaves the strip and its body becomes a fixed left column
//   beside strip+viewer -- the sessions-sidebar/chat shape mirrored into
//   the dock. PURE PROJECTION: the store never learns about it (open/
//   close/activate/persistence untouched); releasing the pin restores every
//   tab to its seat. The width gate lives in app.tsx.
//
// - STICKY TREE TAB (wired + unpinned): the "files" seat never leaves the
//   strip -- glyph-only, no close button; when the store does not hold it,
//   the shell renders a synthetic one whose click runs the app's opener
//   (open + request roots), owning no state of its own. Pinned, the docked
//   column is its seat: it leaves the strip (the TREE DOCK PIN rule).
//
// - CLOSE-BUTTON REVEAL: an inactive tab hides its × only while its label
//   actually ellipsizes (JS stamps .clipped from a shown-state measurement,
//   CSS hides it and reveals on hover / focus-within / active), so a squeezed
//   strip hands the button's width to the filename.
//
// Storage doctrine rides the seam (panel-resize.ts): blocked storage costs
// the reload, never the interaction.

import {
  createWorkbenchStore,
  mdPreviewPath,
  type WorkbenchStore,
  type WorkbenchTab,
  type WorkbenchTabState,
} from "./workbench-state.ts";
import type { DomElement, JsxChild } from "@utils/jsx";
import { reactiveState } from "../utils.ts";
import {
  FILES_TAB_ID,
  FileTree,
  filesTab,
  type FileTreePin,
  type FileTreeProps,
  type FileTreeState,
} from "./tree.tsx";
import { FileView, type FileViewEntry } from "./view.tsx";
import { bumpStatusRefresh, statusJoinAtom, statusLookup } from "./status.ts";
import { IconEye, IconTreeRoot } from "../icons.tsx";

/** Body wiring for the two real tab kinds; app.tsx owns the state and the
 *  socket, the bodies are dumb projections. Optional: without wiring the
 *  kinds fall through to the placeholder (tests drive the shell alone). */
export interface WorkbenchFileTreeWire {
  tree: FileTreeState;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
  /** File double-click: promote that file's preview (see tree.tsx). */
  onOpenFilePermanent?: (path: string) => void;
  /** Markdown file rows' hover eye: the same rendered-preview tab the foot
   *  bar's eye opens (see tree.tsx). Optional wire: no eye without it. */
  onPreviewMarkdown?: (path: string) => void;
  onRefresh: () => void;
  /** Row-kind aware (see files/tree.tsx FileTreeRowKind): the app builds the
   *  menu grammar from the kind the row hands over. */
  onContextMenu: FileTreeProps["onContextMenu"];
}

export interface WorkbenchFileViewsWire {
  views: Record<string, FileViewEntry>;
  onReload: (path: string) => void;
  onMore: (path: string) => void;
  /** Foot-bar syntax override (see files/view.tsx FileViewEntry.lang).
   *  Optional like the rest of the wire: no chooser without wiring. */
  onLang?: (path: string, lang: string | null) => void;
  /** The rendered-markdown tab body (kind "mdpreview"): the app projects the
   *  path's fileViews entry through the chat's md-parser seam. Absent = the
   *  kind falls through to the placeholder. */
  renderMdPreview?: (path: string, view: FileViewEntry | undefined) => JsxChild;
  /** The app's file-body projection (editor-core): when wired, the panel
   *  hands the tab's path + view state to it and renders the result
   *  INSTEAD of the built-in FileView -- that is how editable files swap in
   *  the editor while refused/over-cap files keep the viewer, without the
   *  panel learning what an editor is. Absent = the built-in viewer,
   *  byte-identical. */
  renderBody?: (path: string, view: FileViewEntry | undefined) => JsxChild;
}

/** The app's tab store. Tab producers (the phases that open files, settings,
 *  diffs) import this and call open(); app.tsx subscribes render() to it. */
export const workbenchStore = createWorkbenchStore();

// ── Tab persistence (sessionStorage, per tab) ──────────────────────────────
// WHICH tabs were open (ids + labels + kinds) and WHICH was active survives
// an in-tab reload. sessionStorage, never localStorage: localStorage is
// shared across browser tabs, so tab B's pane would inherit (and clobber)
// tab A's tabs. Every storage op is swallowed at the boundary: blocked or
// quota'd storage costs the reload, never the pane. The pane's collapsed
// state + width stay on the panel-resize seam's own localStorage keys --
// a browser-wide view preference, a different question.
//
// Record: {"tabs":[{id,kind,label}],"activeId":...}. Only the real kinds
// ("files", "file") persist -- placeholders are demo content (an active
// placeholder falls back to the first persisted tab, so the record never
// names a tab the decoder would reject). PREVIEW tabs never persist either:
// a preview is transient browsing state, and restoring it as a permanent
// tab would defeat the one-preview rule on the first click after reload.
// `dirty` is not stored (display-only, no writer). An empty list persists
// AS empty: close the last tab, reload, see none. Anything failing
// validation decodes to null and boots zero tabs, silently: garbage JSON, a
// non-object record, unknown kinds, empty or duplicate ids, or an activeId
// violating the state invariant (non-null exactly when non-empty, always
// naming a live tab). A half-open tab set is worse than none: ids double as
// paths and DOM ids.

export const WORKBENCH_TABS_KEY = "hotdog.workbenchTabs";

/** Resolved per call, never cached: tests install and tear down window
 *  storage between tests. */
function tabsStorage(): Storage | null {
  return typeof window !== "undefined" && "sessionStorage" in window
    ? (window as unknown as { sessionStorage: Storage }).sessionStorage
    : null;
}

function isStoredTab(v: unknown): v is WorkbenchTab {
  if (typeof v !== "object" || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.id === "string" &&
    t.id !== "" &&
    typeof t.label === "string" &&
    (t.kind === "files" || t.kind === "file" || t.kind === "mdpreview")
  );
}

/** The stored tab set; null for a missing key, throwing storage, or anything
 *  failing validation (start from zero, never half-load). */
export function loadStoredWorkbenchTabs(): WorkbenchTabState | null {
  const storage = tabsStorage();
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(WORKBENCH_TABS_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const { tabs, activeId } = parsed as Record<string, unknown>;
    if (!Array.isArray(tabs)) return null;
    const stored: WorkbenchTab[] = [];
    for (const entry of tabs) {
      if (!isStoredTab(entry)) return null;
      stored.push({ id: entry.id, kind: entry.kind, label: entry.label, dirty: false });
    }
    const ids = new Set(stored.map((t) => t.id));
    if (ids.size !== stored.length) return null;
    if (stored.length === 0) return activeId === null ? { tabs: [], activeId: null } : null;
    if (typeof activeId !== "string" || !ids.has(activeId)) return null;
    return { tabs: stored, activeId };
  } catch {
    return null;
  }
}

/** Write the current tab set (app.tsx subscribes this to the store: every
 *  open/close/activate lands here). Storage failures keep the pane true in
 *  memory. */
export function persistWorkbenchTabs(state: WorkbenchTabState): void {
  const storage = tabsStorage();
  if (!storage) return;
  const tabs = state.tabs
    .filter((t) => (t.kind === "files" || t.kind === "file" || t.kind === "mdpreview") && t.preview !== true)
    .map((t) => ({ id: t.id, kind: t.kind, label: t.label }));
  const activeId = tabs.some((t) => t.id === state.activeId) ? state.activeId : tabs[0]?.id ?? null;
  try {
    storage.setItem(WORKBENCH_TABS_KEY, JSON.stringify({ tabs, activeId }));
  } catch {
    // Swallowed at the boundary.
  }
}

/** Boot seed (app.tsx init() -- call BEFORE the render/persist
 *  subscriptions): re-dock the stored tabs in order and land on the stored
 *  active tab through the store's own open/activate, so idempotence and the
 *  neighbor rules stay in one place. Absent/garbage record: the store keeps
 *  what it has (a real boot: zero tabs). */
export function seedWorkbenchStoreFromStorage(target: WorkbenchStore = workbenchStore): void {
  const stored = loadStoredWorkbenchTabs();
  if (!stored) return;
  for (const tab of stored.tabs) target.open(tab);
  if (stored.activeId !== null) target.activate(stored.activeId);
}

// ── Preview-hint gesture note (sessionStorage, the tab-persistence idiom) ──
// The first preview tab a user opens carries a small dismissible note: the
// tab is a PREVIEW (it closes when another file's preview opens) until a
// double-click promotes it. The dismissal rides sessionStorage under its own
// key (the same per-tab storage the tab record uses, swallowed at the
// boundary): dismissed once, never shown again in this tab's session.
export const WORKBENCH_PREVIEW_HINT_KEY = "hotdog.workbenchPreviewHint";

function hintStorage(): Storage | null {
  return typeof window !== "undefined" && "sessionStorage" in window
    ? (window as unknown as { sessionStorage: Storage }).sessionStorage
    : null;
}

/** Whether this tab's session already dismissed the note (missing key,
 *  throwing storage: not dismissed -- the honest default is to teach). */
function previewHintDismissed(): boolean {
  const storage = hintStorage();
  if (!storage) return false;
  try {
    return storage.getItem(WORKBENCH_PREVIEW_HINT_KEY) !== null;
  } catch {
    return false;
  }
}

/** The note's visibility half: true while the note has never been dismissed
 *  in this tab's session. The panel renders it only while a preview tab is
 *  open too (see WorkbenchPanel). */
export const previewHintAtom = reactiveState<boolean>(!previewHintDismissed());

/** Dismiss the note for good: the atom flip repaints, the storage write
 *  survives the reload. Storage failures keep the session's dismissal. */
export function dismissPreviewHint(): void {
  previewHintAtom(false);
  const storage = hintStorage();
  if (!storage) return;
  try {
    storage.setItem(WORKBENCH_PREVIEW_HINT_KEY, "1");
  } catch {
    // Swallowed at the boundary, like every storage op here.
  }
}

interface WorkbenchPanelProps {
  /** Collapsed = unmounted. Mirrors the seam's flag (layout-chrome.ts atom). */
  collapsed: boolean;
  /** Current width and the aria clamps -- one source with the seam's own
   *  clamps (size()/maxSize() are fed straight from the panel object). */
  width: number;
  min: number;
  max: number;
  state: WorkbenchTabState;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  /** Double-click on a PREVIEW tab: promote it (see promoteTab). Only
   *  preview tabs ever fire it; absent = no promote gesture. */
  onPromoteTab?: (id: string) => void;
  /** Right-click (and Menu / Shift+F10) on a FILE tab: the app arms the
   *  shared row ContextMenu (files/files.ts onWorkbenchTabMenu). The sticky
   *  "files" seat never raises one -- it is config, not content, and its own
   *  rows carry the tree menu. Optional wire like the rest: an unwired strip
   *  carries no menu at all. */
  onTabContextMenu?: (e: MouseEvent | KeyboardEvent, tab: WorkbenchTab, tabEl: HTMLElement) => void;
  /** Drag-reorder: drop the dragged tab onto the target tab's slot (see
   *  moveTab). Optional wire: no handler = nothing is draggable (a strip
   *  that cannot honor the gesture never offers it). */
  onReorder?: (dragId: string, targetId: string) => void;
  // The five seam gestures, bound straight to the left-edge handle (same
  // markup idiom as #sidebar-resize: focusable separator, arrow steps,
  // double-click reset).
  onResizeStart: (e: PointerEvent) => void;
  onResizeMove: (e: PointerEvent) => void;
  onResizeEnd: (e: PointerEvent) => void;
  onResizeKey: (e: KeyboardEvent) => void;
  onResizeReset: (e: MouseEvent) => void;
  /** Kind "files": the workspace tree body (see files/tree.tsx). */
  fileTree?: WorkbenchFileTreeWire;
  /** Kind "file": the read-only viewer bodies, keyed by path (= tab id). */
  fileViews?: WorkbenchFileViewsWire;
  /** Zero-tabs affordance: dock the "files" tab (the app opens it and
   *  re-requests the roots). Absent = no button (shell-only tests). */
  onOpenFiles?: () => void;
  /** Tree dock pin wiring (see the header and files/tree.tsx FileTreePin).
   *  Only meaningful with the fileTree wire: a pin with no tree to dock
   *  docks nothing, so the panel ignores it. */
  treePin?: FileTreePin;
  /** The tree column's resize seam (the layout-chrome.ts treeColPanel instance:
   *  one number for the docked column in BOTH shapes, chat's narrow dock and
   *  the wide editor pane). The handle mounts beside the column itself:
   *  pinned + wired, never else. */
  treeResize?: {
    width: number;
    min: number;
    max: number;
    onResizeStart: (e: PointerEvent) => void;
    onResizeMove: (e: PointerEvent) => void;
    onResizeEnd: (e: PointerEvent) => void;
    onResizeKey: (e: KeyboardEvent) => void;
    onResizeReset: (e: MouseEvent) => void;
  };
}

// ── Drag-reorder (hand-rolled HTML5 drag events; see the header) ──────────
// The drop-edge indicator rides raw dragover/dragleave traffic, so it
// toggles classList imperatively (a re-render per hover event would be
// absurd); dragend is the sweeper -- every indicator dies there, however
// the gesture ended.

function clearDropEdges(tablist: HTMLElement | null): void {
  for (const el of tablist?.querySelectorAll(".drop-edge") ?? []) el.classList.remove("drop-edge");
}

// ── Close-button reveal (clipped labels) ───────────────────────────────────
// An inactive tab hides its × ONLY when the label actually clips, so the
// filename gains the button's width; hiding and the generic reveal (:hover,
// :focus-within, .active) are pure CSS (see .workbench-tab-close), and this is
// the half that knows the layout: it stamps .clipped on the wrapper. The pass
// strips the class from the whole strip, reads, then re-applies -- a hidden ×
// reclaims width, so measuring the hidden state would un-clip the very label it
// just judged. Nothing here reacts to a toggle it just made: only a
// strip-content render and the observer below re-measure.

let stripEl: HTMLElement | null = null;
let stripRO: ResizeObserver | null = null;
/** Last strip content measured. App renders ride every chat token and a
 *  measurement is a forced layout, so an unchanged strip is never measured. */
let stripMeasured = "";

function measureTabClips(): void {
  const strip = stripEl;
  if (!strip) return;
  const tabs = Array.from(strip.querySelectorAll<HTMLElement>(".workbench-tab"));
  for (const tab of tabs) tab.classList.remove("clipped");
  const clipped: HTMLElement[] = [];
  for (const tab of tabs) {
    const label = tab.querySelector(".workbench-tab-label") as HTMLElement | null;
    // No close button (the sticky tree seat) means nothing to reveal, so no
    // decision to make.
    if (!label || !tab.querySelector(".workbench-tab-close")) continue;
    if (label.scrollWidth > label.clientWidth) clipped.push(tab);
  }
  for (const tab of clipped) tab.classList.add("clipped");
}

/** Stable identity: the diff re-fires a ref only when its identity changes, so
 *  the node and its single observer attach once per mount and die with the
 *  strip (collapse or zero tabs unmount it). */
function tabsRef(el: DomElement | null): void {
  stripEl = el as unknown as HTMLElement | null;
  if (stripEl === null) {
    stripRO?.disconnect();
    stripRO = null;
    return;
  }
  if (stripRO === null && typeof ResizeObserver !== "undefined") {
    // One observer on the strip element, for panel-width changes only. Never
    // per-label: hiding the × changes a label's width, and that would re-enter
    // the measurement that decided to hide it.
    stripRO = new ResizeObserver(() => measureTabClips());
    stripRO.observe(stripEl);
  }
  // Refs fire before the node joins the tree (the documented zero-rect read);
  // this lands after the commit, when the labels have real widths.
  queueMicrotask(measureTabClips);
}

/**
 * Manual-activation tab grammar: arrows (and Home/End) move FOCUS among the
 * tab buttons -- roving tabindex travels with it -- and Enter or a click
 * activates. The close buttons are plain tab stops outside that ring.
 * Menu / Shift+F10 raises the tab's context menu instead (the tree row
 * idiom, see tree.tsx rowEvents); `undefined` = this tab carries no menu.
 */
function onTabKeydown(
  e: KeyboardEvent,
  tabs: WorkbenchTab[],
  index: number,
  activate: (id: string) => void,
  onTabContextMenu?: WorkbenchPanelProps["onTabContextMenu"],
): void {
  const btn = e.currentTarget as HTMLElement | null;
  if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
    if (!onTabContextMenu || !btn) return;
    e.preventDefault();
    onTabContextMenu(e, tabs[index]!, btn);
    return;
  }
  // button -> .workbench-tab wrapper -> #workbench-tabs tablist. children is
  // elements-only in both the browser and the test DOM, so wrappers index
  // exactly like the tab array.
  const tablist = btn?.parentElement?.parentElement ?? null;
  if (!tablist) return;

  let target = -1;
  if (e.key === "ArrowRight") target = (index + 1) % tabs.length;
  else if (e.key === "ArrowLeft") target = (index - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") target = 0;
  else if (e.key === "End") target = tabs.length - 1;
  else if (e.key === "Enter") {
    // Real browsers also synthesize a click for Enter on a <button>;
    // activation is idempotent, so double delivery is harmless.
    e.preventDefault();
    activate(tabs[index]!.id);
    return;
  } else return;

  e.preventDefault();
  const next = (tablist.children[target] as HTMLElement | undefined)?.children[0] as HTMLElement | undefined;
  if (!next || next === btn) return;
  btn!.setAttribute("tabindex", "-1");
  next.setAttribute("tabindex", "0");
  next.focus();
}

export function WorkbenchPanel(p: WorkbenchPanelProps) {
  // Collapsed: nothing mounts -- not a hidden node, no DOM at all. See the
  // header for why, and app.tsx for the default-collapsed seed.
  if (p.collapsed) return null;

  const tabs = p.state.tabs;
  const active = tabs.find((t) => t.id === p.state.activeId) ?? null;
  // Dock-pin projection (see the header): a pin without a wired tree docks
  // nothing, so the wire decides whether the state exists at all. While
  // pinned the "files" tab IS the fixed column: it leaves the strip, and
  // its hidden body must not keep the body column occupied either. The
  // store never sees any of this -- pure projection.
  const treePin = p.treePin && p.fileTree ? p.treePin : undefined;
  const pinned = treePin?.pinned === true;
  const hasFilesTab = tabs.some((t) => t.kind === "files");
  // The sticky seat (see the header): wired + unpinned, the tree's tab is
  // always there; when the store does not hold it, a synthetic one fronts
  // the strip and its click runs the app's opener.
  const syntheticFiles = !pinned && !hasFilesTab && p.fileTree !== undefined && p.onOpenFiles !== undefined;
  // The far-left seat (the strip mirror of moveTab's normalization): kind
  // "files" renders FIRST no matter where the store parked it, the file
  // tabs keeping their relative order.
  const fileTabs = tabs.filter((t) => t.kind !== "files");
  const stripTabs = pinned
    ? fileTabs
    : syntheticFiles
      ? [filesTab(), ...fileTabs]
      : [...tabs.filter((t) => t.kind === "files"), ...fileTabs];
  const activate = (id: string): void => {
    if (syntheticFiles && id === FILES_TAB_ID) p.onOpenFiles?.();
    else p.onActivate(id);
    // Tree reopen (the strip click or the synthetic seat's opener) is one of
    // the two events that warrant an early status refresh; the other is the
    // tree header's Refresh button (see tree.tsx).
    if (id === FILES_TAB_ID) bumpStatusRefresh();
  };
  const bodyTab = pinned && active?.kind === "files" ? null : active;
  // The pass's render half (see the close-button section): the microtask lands
  // after this tree patch commits. Gated on the strip's rendered shape: an
  // unrelated re-render (a chat token patching the tree) never pays a forced
  // layout, while anything that touches the wrappers' class attribute -- the
  // active flip, which the diff syncs from props OVER the stamped class -- or
  // their labels re-decides. Panel width is not in the shape; the observer
  // covers it.
  const stripShape = [p.state.activeId ?? "", ...stripTabs.map((t) => `${t.id}\u0000${t.label}\u0000${t.dirty ? 1 : 0}\u0000${t.preview ? 1 : 0}`)].join("\u0001");
  if (stripShape !== stripMeasured) {
    stripMeasured = stripShape;
    queueMicrotask(measureTabClips);
  }

  return (
    <aside id="workbench-panel" aria-label="Workbench" className={pinned ? "workbench-tree-pinned" : undefined}>
      {/* Left-edge handle straddling the border with the chat column.
          nearEdge (see layout-chrome.ts workbenchPanel): drag LEFT to grow. */}
      <div
        id="workbench-resize"
        className="vertical-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workbench width"
        aria-valuenow={p.width}
        aria-valuemin={p.min}
        aria-valuemax={p.max}
        tabindex="0"
        onPointerdown={p.onResizeStart}
        onPointermove={p.onResizeMove}
        onPointerup={p.onResizeEnd}
        onPointercancel={p.onResizeEnd}
        onKeydown={p.onResizeKey}
        onDblclick={p.onResizeReset}
      />
      {/* The tree column's seam twin (see the WorkbenchPanelProps.treeResize
          doc): the column's OWN seam handle riding its right border, mounted
          only when the column IS docked and the app wired the seam (the wide
          editor shape). Same separator idiom: focusable, arrow steps,
          double-click reset -- and the seam's paint lands the
          width plus this handle's aria-valuenow. */}
      {pinned && p.treeResize ? (
        <div
          id="tree-col-resize"
          className="vertical-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize workspace tree width"
          aria-valuenow={p.treeResize.width}
          aria-valuemin={p.treeResize.min}
          aria-valuemax={p.treeResize.max}
          tabindex="0"
          onPointerdown={p.treeResize.onResizeStart}
          onPointermove={p.treeResize.onResizeMove}
          onPointerup={p.treeResize.onResizeEnd}
          onPointercancel={p.treeResize.onResizeEnd}
          onKeydown={p.treeResize.onResizeKey}
          onDblclick={p.treeResize.onResizeReset}
        />
      ) : null}
      {pinned ? (
        // The docked tree: full panel height, its own scroll (CSS owns the
        // column), header and all -- the pin button rides along in it.
        <div className="workbench-tree-col">
          <FileTree
            tree={p.fileTree!.tree}
            onToggleDir={p.fileTree!.onToggleDir}
            onOpenFile={p.fileTree!.onOpenFile}
            onOpenFilePermanent={p.fileTree!.onOpenFilePermanent}
            onPreviewMarkdown={p.fileTree!.onPreviewMarkdown}
            onRefresh={p.fileTree!.onRefresh}
            onContextMenu={p.fileTree!.onContextMenu}
            pin={treePin}
          />
        </div>
      ) : null}
      {/* Flat, this wrapper is display:contents (pixel-identical to the old
          flat panel); pinned, it is the flex sibling right of the column. */}
      <div className="workbench-main-col">
      {/* The preview-vs-pin gesture note: rides above the strip while a
          preview tab is open and the note was never dismissed this session. */}
      {previewHintAtom() && p.state.tabs.some((t) => t.preview === true) ? (
        <div id="workbench-preview-hint" className="workbench-preview-hint" role="status">
          This tab is a preview -- it closes when you open another file. Double-click it (or the
          file's tree row) to keep it open.
          <button
            type="button"
            className="workbench-preview-hint-dismiss"
            title="Dismiss"
            aria-label="Dismiss preview hint"
            onClick={dismissPreviewHint}
          >
            ×
          </button>
        </div>
      ) : null}
      {stripTabs.length > 0 ? (
        // The strip exists only when there are tabs to operate on (decision:
        // zero tabs -> strip hidden, the empty line speaks). File tabs
        // drag-reorder here; the files anchor never does (see the header).
        <div
          id="workbench-tabs"
          role="tablist"
          aria-label="Workbench tabs"
          aria-orientation="horizontal"
          ref={tabsRef}
        >
          {stripTabs.map((t, i) => {
            const isFiles = t.kind === "files";
            // Workspace-status tone on the label (the tab id IS the path):
            // color only, never a letter, and the wrapper span exists ONLY
            // with a tone -- no-status DOM stays byte-identical. A child
            // span outranks the active/inactive label color rules for free.
            const tone = isFiles ? null : statusLookup(statusJoinAtom(), t.id)?.t ?? null;
            // The synthetic seat has no panel to point aria-controls at, and
            // with zero real tabs it is the ring's only member -- focusable.
            const seated = !isFiles || hasFilesTab;
            // The anchor rule (see the header): only file tabs drag, and an
            // unwired strip drags nothing at all.
            const droppable = !isFiles && p.onReorder !== undefined;
            // The menu rule: the files seat is config, not content, so it
            // never raises one (its rows carry the tree menu).
            const menu = isFiles ? undefined : p.onTabContextMenu;
            return (
            <div
              key={t.id}
              className={`workbench-tab${t.preview === true ? " preview" : ""}${t.kind === "mdpreview" ? " mdpreview" : ""}${t.id === p.state.activeId ? " active" : ""}`}
              // dragover on the files seat stays un-prevented: the browser
              // shows no-drop, the honest cursor for an anchor.
              onDragover={
                droppable
                  ? (e: DragEvent) => {
                      e.preventDefault(); // this slot accepts the move
                      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                      (e.currentTarget as HTMLElement).classList.add("drop-edge");
                    }
                  : undefined
              }
              onDragleave={
                droppable
                  ? (e: DragEvent) => (e.currentTarget as HTMLElement).classList.remove("drop-edge")
                  : undefined
              }
              onDrop={
                droppable
                  ? (e: DragEvent) => {
                      // Always swallowed: also kills a stray file drop's
                      // browser navigation.
                      e.preventDefault();
                      clearDropEdges((e.currentTarget as HTMLElement).parentElement);
                      const dragId = e.dataTransfer?.getData("text/plain") ?? "";
                      if (dragId !== "" && dragId !== t.id) p.onReorder?.(dragId, t.id);
                    }
                  : undefined
              }
            >
              <button
                type="button"
                role="tab"
                className="workbench-tab-label"
                // tab <-> panel wiring: the tab id is the identity root for
                // both DOM ids (openTab uniqueness keeps them collision-free;
                // producers keep ids DOM-safe).
                id={`wtab-${t.id}`}
                aria-controls={seated ? `wpanel-${t.id}` : undefined}
                aria-selected={t.id === p.state.activeId ? "true" : "false"}
                tabindex={t.id === p.state.activeId || !seated ? "0" : "-1"}
                title={t.kind === "mdpreview" ? mdPreviewPath(t.id) : t.kind === "file" ? t.id : t.label}
                aria-label={isFiles ? t.label : undefined}
                draggable={droppable ? true : undefined}
                onDragstart={
                  droppable
                    ? (e: DragEvent) => {
                        if (!e.dataTransfer) return;
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", t.id);
                      }
                    : undefined
                }
                onDragend={
                  droppable
                    ? (e: DragEvent) =>
                        clearDropEdges((e.currentTarget as HTMLElement).parentElement?.parentElement ?? null)
                    : undefined
                }
                onClick={() => activate(t.id)}
                // The second click of a double-click lands here too: activate
                // is idempotent, so the pair reads as preview-open, activate,
                // promote -- no handler fights the other.
                onDblclick={
                  t.preview === true && p.onPromoteTab ? () => p.onPromoteTab!(t.id) : undefined
                }
                onContextmenu={
                  menu
                    ? (e: MouseEvent) => {
                        e.preventDefault();
                        menu(e, t, e.currentTarget as unknown as HTMLElement);
                      }
                    : undefined
                }
                onKeydown={(e: KeyboardEvent) => onTabKeydown(e, stripTabs, i, activate, menu)}
              >
                {...(isFiles ? [<IconTreeRoot />] : t.kind === "mdpreview" ? [<IconEye />] : [])}
                {...(isFiles ? [] : [tone ? <span className={`ws-tone-${tone}`}>{t.label}</span> : t.label])}
                {/* Visual dirty marker; the meaning arrives with real tabs
                    (writers: setTabDirty). Decorative for readers for now. */}
                {t.dirty ? (
                  <span className="workbench-dirty" aria-hidden="true" title="Unsaved changes">
                    •
                  </span>
                ) : null}
              </button>
              {/* The tree tab is sticky: no close button. */}
              {isFiles ? null : (
              <button
                type="button"
                className="workbench-tab-close"
                aria-label={`Close ${t.label}`}
                title={`Close ${t.label}`}
                onClick={() => p.onCloseTab(t.id)}
              >
                ×
              </button>
              )}
            </div>
            );
          })}
        </div>
      ) : null}
      <div id="workbench-body">
        {bodyTab ? (
          // Keyed by tab id: switching tabs remounts the body instead of
          // patching one placeholder into another. Bodies stay placeholders
          // until real tab kinds land. tabindex="0" per the WAI pattern: the
          // panel body is empty of widgets today, so Tab must be able to
          // reach the content the tab points at.
          <div
            key={bodyTab.id}
            id={`wpanel-${bodyTab.id}`}
            className="workbench-tab-body"
            role="tabpanel"
            aria-labelledby={`wtab-${bodyTab.id}`}
            tabindex="0"
          >
            {bodyTab.kind === "files" && p.fileTree ? (
              <FileTree
                tree={p.fileTree.tree}
                onToggleDir={p.fileTree.onToggleDir}
                onOpenFile={p.fileTree.onOpenFile}
                onOpenFilePermanent={p.fileTree.onOpenFilePermanent}
                onPreviewMarkdown={p.fileTree.onPreviewMarkdown}
                onRefresh={p.fileTree.onRefresh}
                onContextMenu={p.fileTree.onContextMenu}
                pin={treePin}
              />
            ) : bodyTab.kind === "mdpreview" && p.fileViews?.renderMdPreview ? (
              // The rendered view of the path the tab id carries (the id is
              // the prefix + path; the bytes ride the same fileViews entry).
              p.fileViews.renderMdPreview(mdPreviewPath(bodyTab.id), p.fileViews.views[mdPreviewPath(bodyTab.id)])
            ) : bodyTab.kind === "file" && p.fileViews ? (
              p.fileViews.renderBody ? (
                p.fileViews.renderBody(bodyTab.id, p.fileViews.views[bodyTab.id])
              ) : (
                <FileView
                  path={bodyTab.id}
                  view={p.fileViews.views[bodyTab.id]}
                  onReload={p.fileViews.onReload}
                  onMore={p.fileViews.onMore}
                  onLang={p.fileViews.onLang}
                />
              )
            ) : (
              <p className="workbench-placeholder">
                {bodyTab.label} -- placeholder body; real tab content ships with the tab kinds.
              </p>
            )}
          </div>
        ) : (
          <>
            {/* Pinned, the tree is already docked right beside this line --
                the entry button would re-activate a tab that has no seat,
                so it speaks only in tab mode. */}
            <p id="workbench-empty" className="workbench-empty">
              Files will open here
            </p>
            <p className="workbench-empty-hint">Ctrl+K opens commands and file search</p>
            {p.onOpenFiles && !pinned && !p.fileTree ? (
              // Entry for shapes without a wired tree (nothing else can
              // render the seat); with one, the strip's sticky tab is it.
              <button type="button" id="workbench-open-files" className="workbench-empty-btn" onClick={p.onOpenFiles}>
                Open the workspace file tree
              </button>
            ) : null}
          </>
        )}
      </div>
      </div>
    </aside>
  );
}
