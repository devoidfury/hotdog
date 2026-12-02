/// <reference lib="dom" />
// The app's chrome: five drag-to-size panel seams (sessions rail, Recent
// Logs list, workbench dock, tree column, editor dock block), the
// collapse/pin/mode prefs they ride, and the render-visible workbench
// width. Numbers live in utils.ts, gestures in panel-resize.ts; keys,
// atoms and visibility rules here. The one cross-domain call (entering
// editor mode re-requests the tree) rides files.ts, which imports nothing
// here. init() owns the restore/seed order.

import { reactiveState, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, LOGS_DEFAULT_HEIGHT, LOGS_MIN_HEIGHT, LOGS_MAX_HEIGHT, LOGS_VIEWPORT_RESERVE, WORKBENCH_MIN_WIDTH, WORKBENCH_MAX_WIDTH, WORKBENCH_DEFAULT_WIDTH, WORKBENCH_VIEWER_MIN_WIDTH, CHAT_DOCK_MIN_WIDTH, EDITOR_DOCK_DEFAULT_WIDTH, EDITOR_DOCK_MIN_WIDTH, EDITOR_DOCK_MAX_WIDTH, TREE_COL_MIN_WIDTH, TREE_COL_MAX_WIDTH, TREE_COL_DEFAULT_WIDTH } from "./utils.ts";
import { createPanelResize, decodeCollapsed, encodeCollapsed } from "./panel-resize.ts";
import { onTreeRefresh } from "./files/files.ts";

// ── Panel sizing (sidebar width + Recent Logs height) ──────────────────────
// Both panels ride one seam (panel-resize.ts): imperative paint (a drag
// never re-renders the tree), viewport-aware clamps, and storage that
// degrades to session-only when blocked.

const SIDEBAR_WIDTH_KEY = "hotdog.sidebarWidth";
const LOGS_HEIGHT_KEY = "hotdog.logsHeight";
const LOGS_COLLAPSED_KEY = "hotdog.logsCollapsed";

export const sidebarPanel = createPanelResize({
  axis: "x",
  sizeKey: SIDEBAR_WIDTH_KEY,
  defaultSize: SIDEBAR_DEFAULT_WIDTH,
  min: SIDEBAR_MIN_WIDTH,
  max: SIDEBAR_MAX_WIDTH,
  // CHAT mode: 60% of the viewport (min-wins holds the floor on narrow
  // windows). EDITOR mode the rail lives INSIDE the dock block, so the
  // ceiling is the block's number minus a readable chat column: dragging
  // right pushes the chat, never the block's outer edges (owner ruling).
  // The closure reads editorDockPanel/editorModeAtom below at gesture
  // time, so the TDZ is never reached.
  viewportMax: () =>
    editorModeAtom()
      ? Math.min(window.innerWidth * 0.6, editorDockPanel.size() - CHAT_DOCK_MIN_WIDTH)
      : window.innerWidth * 0.6,
  step: 16,
  coarseStep: 48,
  bodyClass: "sidebar-resizing",
  paint: (width, el) => {
    document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
    el?.setAttribute("aria-valuenow", String(width));
  },
});

// Sidebar visibility: a plain view setting (the width seam above owns the
// size, this owns presence). ONE preference, two shapes: on desktop the
// collapse class drops #sidebar out of the flex row, on mobile it
// opens/closes the fixed drawer (#sidebar.open). Default expanded -- on a
// phone a first visit therefore sees the drawer open once (the pref
// honestly says "sidebar shown"); one tap persists for both shapes.
const SIDEBAR_COLLAPSED_KEY = "hotdog.sidebarCollapsed";
export const sidebarCollapsedAtom = reactiveState<boolean>(false);

export function restoreSidebarCollapsed(): void {
  try {
    sidebarCollapsedAtom(decodeCollapsed(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)));
  } catch {}
}

export function onToggleSidebar(): void {
  const next = !sidebarCollapsedAtom();
  sidebarCollapsedAtom(next);
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, encodeCollapsed(next));
  } catch {}
}

// Recent Logs: a collapsible section dragged taller/shorter from its
// titlebar. Collapsed keeps the header and drops the list (gestures
// gated); expanding returns it at the height the user left.
export const logsCollapsedAtom = reactiveState<boolean>(false);

export const logsPanel = createPanelResize({
  axis: "y",
  sizeKey: LOGS_HEIGHT_KEY,
  collapsedKey: LOGS_COLLAPSED_KEY,
  defaultSize: LOGS_DEFAULT_HEIGHT,
  min: LOGS_MIN_HEIGHT,
  max: LOGS_MAX_HEIGHT,
  // Nearly the full viewport; only the reserve (header + a readable floor
  // of live sessions above) is withheld.
  viewportMax: () => window.innerHeight - LOGS_VIEWPORT_RESERVE,
  step: 16,
  coarseStep: 48,
  // The titlebar sits ABOVE the list it sizes, so it rides into it: drag up to
  // grow, drag down to shrink (and ArrowUp/ArrowDown follow the same grammar).
  nearEdge: true,
  bodyClass: "logs-resizing",
  enabled: () => !logsCollapsedAtom(),
  paint: (height, el) => {
    document.documentElement.style.setProperty("--logs-height", `${height}px`);
    el?.setAttribute("aria-valuenow", String(height));
  },
  onCollapseChange: (collapsed) => logsCollapsedAtom(collapsed),
});

export function onToggleLogs(): void {
  logsPanel.toggle(); // persists and bumps the atom; the render does the rest
}

// ── Workbench pane (right dock) ─────────────────────────────────────────────
// The third panel on the same seam. axis x + nearEdge: the handle rides the
// panel's LEFT edge, so dragging left GROWS the pane (arrows follow).
// DEFAULT COLLAPSED: the seam decodes "no stored key" as expanded, so
// init() seeds the first visit (see hasStoredWorkbenchCollapsed there).

const WORKBENCH_WIDTH_KEY = "hotdog.workbenchWidth";
const WORKBENCH_COLLAPSED_KEY = "hotdog.workbenchCollapsed";

export const workbenchCollapsedAtom = reactiveState<boolean>(true);

export const workbenchPanel = createPanelResize({
  axis: "x",
  sizeKey: WORKBENCH_WIDTH_KEY,
  collapsedKey: WORKBENCH_COLLAPSED_KEY,
  defaultSize: WORKBENCH_DEFAULT_WIDTH,
  min: WORKBENCH_MIN_WIDTH,
  max: WORKBENCH_MAX_WIDTH,
  // The sidebar's 60% fraction; min-wins covers degenerate viewports.
  viewportMax: () => window.innerWidth * 0.6,
  step: 16,
  coarseStep: 48,
  nearEdge: true,
  bodyClass: "workbench-resizing",
  // A closed pane has no width to drag (its handle is not even mounted);
  // the gate is the same lock logsPanel puts on a collapsed list.
  enabled: () => !workbenchCollapsedAtom(),
  paint: (width, el) => {
    document.documentElement.style.setProperty("--workbench-width", `${width}px`);
    el?.setAttribute("aria-valuenow", String(width));
  },
  onCollapseChange: (collapsed) => workbenchCollapsedAtom(collapsed),
});

export function onToggleWorkbench(): void {
  workbenchPanel.toggle(); // persists and bumps the atom; the render does the rest
}

/** Un-collapse the dock for a tab about to open in it. Chat mode only:
 *  in EDITOR mode the tree rail never hides (the dock flag gates the
 *  CHAT there). The files.ts handlers take it as a parameter at their
 *  wiring sites -- files.ts stays layout-blind. */
export function ensureWorkbenchVisible(): void {
  if (!editorModeAtom() && workbenchCollapsedAtom()) onToggleWorkbench();
}

/** init()'s first-run probe: throwing or absent storage reads as "no
 *  stored choice" and lands on the default-collapsed side. */
export function hasStoredWorkbenchCollapsed(): boolean {
  try {
    return window.localStorage?.getItem(WORKBENCH_COLLAPSED_KEY) != null;
  } catch {
    return false;
  }
}

// ── Workspace-tree dock pin ─────────────────────────────────────────────────
// The workspace tree as a fixed left column INSIDE the workbench instead
// of riding as the "files" tab. One stored "1"/"0" preference; the layout
// is workbench.tsx's projection, the width gate lives in app.tsx. The tab
// store never learns about any of it.

const WORKBENCH_TREE_PIN_KEY = "hotdog.workbenchTreePinned";
export const workbenchTreePinnedAtom = reactiveState<boolean>(false);

export function restoreWorkbenchTreePinned(): void {
  try {
    workbenchTreePinnedAtom(decodeCollapsed(window.localStorage.getItem(WORKBENCH_TREE_PIN_KEY)));
  } catch {}
}

export function onToggleWorkbenchTreePin(): void {
  const next = !workbenchTreePinnedAtom();
  workbenchTreePinnedAtom(next);
  try {
    window.localStorage.setItem(WORKBENCH_TREE_PIN_KEY, encodeCollapsed(next));
  } catch {}
}

// ── Chat/Editor mode (top band) ─────────────────────────────────────────────
// One stored "1"/"0" preference swaps the workspace. CHAT (the default):
// sessions sidebar, chat centered, workbench docked right. EDITOR: the
// workbench takes the workspace in its pinned shape and the SESSIONS RAIL
// + CHAT form the DOCK on its right -- the rail travels with the chat,
// keeping its own preference and disclosure (the tree owns the slot it
// left).
// The collapse flag is shared ON PURPOSE: it always means "the right dock
// is closed", whatever the dock carries -- so one disclosure hides the
// workbench in chat mode and the chat in editor mode (its label rides the
// mode; aria-expanded keeps meaning "dock visible").
// The dock is TWO numbers: D --editor-dock-width is the BLOCK (dragged at
// its left border), S --sidebar-width is the RAIL (dragged at the rail's
// right border, the chat absorbing the difference). The tree keeps its own
// seam (treeColPanel below); --workbench-width stays the chat-mode pane's
// number alone.
// DOM-STABLE BY DESIGN: the flip changes only the editor-mode class on
// #workspace-row (CSS owns order/width) and the panel's mount flag --
// nothing re-parents, so the imperatively-rendered transcript never
// rebuilds and the hidden chat hides by display, never unmount.
// Desktop-only: below the media cap the toggle hides and the stored
// choice waits for a wide viewport (the tree-pin gate's doctrine).

const EDITOR_MODE_KEY = "hotdog.editorMode";
export const editorModeAtom = reactiveState<boolean>(false);

export function restoreEditorMode(): void {
  try {
    editorModeAtom(decodeCollapsed(window.localStorage.getItem(EDITOR_MODE_KEY)));
  } catch {}
}

export function onToggleEditorMode(): void {
  const next = !editorModeAtom();
  editorModeAtom(next);
  try {
    window.localStorage.setItem(EDITOR_MODE_KEY, encodeCollapsed(next));
  } catch {}
  if (next) {
    // The editor shape's default is [tree | viewer]: entering PINS the
    // tree through the pref's own persist path (one release from here is
    // focus mode -- the tree rides as a tab again).
    if (!workbenchTreePinnedAtom()) onToggleWorkbenchTreePin();
    // Entering the mode IS a tree open, and the tree doctrine re-requests
    // on every open. (A boot RESTORED into the mode runs the same open
    // from the first sessionCreated, where the wire is alive.)
    onTreeRefresh();
  }
}

// The tree rail's OWN width seam (axis x, far edge: the handle rides the
// column's RIGHT border, drag right grows it). The docked column is the
// SAME column in both shapes, so it carries one number and one key
// (--tree-col-width); --sidebar-width consequently belongs to the sessions
// rail alone. No collapse flag (the pin disclosure owns presence), no
// enable gate (the handle mounts only while docked; the seam's
// offsetParent guard covers the phone overlay, where the column stacks and
// CSS owns its size).
const TREE_COL_WIDTH_KEY = "hotdog.treeColWidth";

export const treeColPanel = createPanelResize({
  axis: "x",
  sizeKey: TREE_COL_WIDTH_KEY,
  defaultSize: TREE_COL_DEFAULT_WIDTH,
  min: TREE_COL_MIN_WIDTH,
  max: TREE_COL_MAX_WIDTH,
  // A third of the screen at most (a list, not the show). In CHAT mode
  // the rail is INSIDE the dock, so the ceiling is the dock's number minus
  // WORKBENCH_VIEWER_MIN_WIDTH -- it can never starve the viewer beside
  // it; workbenchPanel.size() reads at gesture time.
  viewportMax: () =>
    editorModeAtom()
      ? window.innerWidth * 0.3
      : Math.min(window.innerWidth * 0.3, workbenchPanel.size() - WORKBENCH_VIEWER_MIN_WIDTH),
  step: 16,
  coarseStep: 48,
  bodyClass: "sidebar-resizing",
  paint: (width, el) => {
    document.documentElement.style.setProperty("--tree-col-width", `${width}px`);
    el?.setAttribute("aria-valuenow", String(width));
  },
});

// The editor dock's BLOCK seam (axis x, nearEdge: the handle rides the
// block's LEFT border, so dragging LEFT grows it). Owner ruling: this
// handle sizes the WHOLE sessions+chat block; the sessions<->chat line
// belongs to the sidebar seam above (the block's outer edges never move).
// The chat column is the remainder, calc(D - S). No collapse flag (the
// shared dock flag owns presence) and no width atom (no render reads D).
const EDITOR_DOCK_WIDTH_KEY = "hotdog.editorDockWidth";

export const editorDockPanel = createPanelResize({
  axis: "x",
  sizeKey: EDITOR_DOCK_WIDTH_KEY,
  defaultSize: EDITOR_DOCK_DEFAULT_WIDTH,
  min: EDITOR_DOCK_MIN_WIDTH,
  max: EDITOR_DOCK_MAX_WIDTH,
  // The same 0.6 fraction: the block carries both tenants, so it lands
  // where the chat-mode pair's total did.
  viewportMax: () => window.innerWidth * 0.6,
  step: 16,
  coarseStep: 48,
  nearEdge: true,
  bodyClass: "workbench-resizing",
  paint: (width, el) => {
    document.documentElement.style.setProperty("--editor-dock-width", `${width}px`);
    el?.setAttribute("aria-valuenow", String(width));
  },
});

// The seam's width is deliberately imperative (pointermove never
// re-renders), so renders get their own view: bumped by
// syncWorkbenchWidth() when a gesture LANDS a size (release, reset, arrow
// step). app.tsx's dock-pin gate reads it -- below the min the pin
// releases to tab mode and the button hides, while the stored preference
// stays true and re-applies once the pane is wide again. On the mobile
// overlay the seam number is stale (CSS owns the width), so the media
// query stacks the pinned column instead of trusting the gate.
export const workbenchSizeAtom = reactiveState<number>(WORKBENCH_DEFAULT_WIDTH);

export function syncWorkbenchWidth(): void {
  workbenchSizeAtom(workbenchPanel.size());
}

// ── Subagents section collapse ─────────────────────────────────────────────
// A plain view setting, PER SESSION CARD (the sidebar renders one section
// per manager; one shared flag would fold every card when any chevron is
// pressed). The store is the set of collapsed sids; absent sid = expanded,
// so the shipped default posture (everything open) holds. Persisted as a
// JSON array under the siblings' key -- a legacy "1"/"0" decodes to the
// empty set (the old shared flag has no per-card reading to keep).
const SUBAGENTS_COLLAPSED_KEY = "hotdog.subagentsCollapsed";
export const subagentsCollapsedAtom = reactiveState<ReadonlySet<string>>(new Set<string>());

function storeSubagentsCollapsed(collapsed: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(SUBAGENTS_COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {}
}

export function restoreSubagentsCollapsed(): void {
  try {
    const raw = window.localStorage.getItem(SUBAGENTS_COLLAPSED_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (Array.isArray(parsed)) {
      subagentsCollapsedAtom(
        new Set(parsed.filter((id): id is string => typeof id === "string")),
      );
    }
  } catch {}
}

export function onToggleSubagents(sid: string): void {
  const next = new Set(subagentsCollapsedAtom());
  if (next.has(sid)) next.delete(sid);
  else next.add(sid);
  subagentsCollapsedAtom(next);
  storeSubagentsCollapsed(next);
}

/** Stale-entry hygiene: ids whose card is gone (deleted session/log, a cold
 *  row scrolled out of the loaded window) must not accumulate. An empty
 *  live list is the auth/disconnect gap, not a vanished board: skip then,
 *  so the stored choices survive the re-attach. */
export function pruneSubagentsCollapsed(liveIds: Iterable<string>): void {
  const live = new Set(liveIds);
  if (live.size === 0) return;
  const current = subagentsCollapsedAtom();
  const kept = new Set([...current].filter((id) => live.has(id)));
  if (kept.size === current.size) return;
  subagentsCollapsedAtom(kept);
  storeSubagentsCollapsed(kept);
}

// Atoms the app's render effect must subscribe to.
export const layoutAtoms = [
  logsCollapsedAtom,
  sidebarCollapsedAtom,
  subagentsCollapsedAtom,
  workbenchCollapsedAtom,
  workbenchTreePinnedAtom,
  workbenchSizeAtom,
  editorModeAtom,
];
