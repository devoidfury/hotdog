/// <reference lib="dom" />
// The workspace FILE TREE: the workbench's "files" tab body. Read-only
// listing of the server's workspace roots (C2S listDir, see
// ../websocket/handlers-files.ts for the confinement rules -- the server
// answers with honest one-line strings for every rejection class; this file
// renders them VERBATIM, never re-derived).
//
// State doctrine (settings/panel.tsx precedent, all of it PURE so the DOM is
// a dumb projection):
// - One monotonic sequence; every open/refresh issues fresh request ids and
//   REPLACES the pending map, so a late reply for a superseded id finds no
//   entry and drops (applyListDir returns the same state object).
// - Lazy expansion: a dir fetches on FIRST expand; while expanded its
//   listing is cached (re-expanding after a collapse serves the cache --
//   only refresh re-requests, and only an errored entry re-fetches).
// - Tree open/refresh re-requests the roots AND every currently-expanded
//   directory ("re-request on every tree open").
// - The ops return { state, fetches } -- the APP dispatches the fetches over
//   the socket (this module never touches chat), which keeps correlation
//   honest: the id is minted here, recorded in `pending`, and the reply is
//   matched there or dropped.
// - ONE side channel breaks the purity on purpose: the expanded-path set
//   persists to sessionStorage (see "Expansion memory" below). emptyFileTree
//   seeds from it, so restoration rides the re-request machinery above with
//   no new fetch path and no app.tsx wiring; toggleDir writes it back on
//   every expand/collapse.

import type { DirEntryWire, FileRootWire, ListDirResultWire } from "@extensions/websocket/protocol.ts";
import { openPaletteFiles } from "../composer/palette.tsx";
import { bumpStatusRefresh, statusJoinAtom, statusLookup } from "./status.ts";
import { guessLangForBase } from "@utils/syntax/index.ts";
import { IconEye, IconReload, IconTreeDock } from "../icons.tsx";
import { mdPreviewTabId, type WorkbenchTab } from "./workbench-state.ts";

/** The tree tab's stable id (openTab reuses it; the tab keys the root list). */
export const FILES_TAB_ID = "files";

/** The tree tab descriptor -- producers open() this to dock the file tree. */
export function filesTab(): WorkbenchTab {
  return { id: FILES_TAB_ID, kind: "files", label: "Files", dirty: false };
}

export interface FileTreeDirState {
  status: "loading" | "ok" | "error";
  entries: DirEntryWire[];
  /** The server's honest one-line rejection (rendered verbatim). */
  error?: string;
  /** The server cut the listing at MAX_LIST_DIR_ENTRIES. */
  truncated?: boolean;
}

/** The roots listing keeps its own row shape (name + absolute path, no
 *  stat fields -- the no-path reply never touched the filesystem). */
export interface FileTreeRootsState {
  status: "loading" | "ok" | "error";
  entries: FileRootWire[];
  error?: string;
}

export interface FileTreeState {
  /** The roots listing; null until the first request. Error rides here too
   *  (the roots reply can fail -- e.g. a daemon predating the wire types). */
  roots: FileTreeRootsState | null;
  /** Cache + live state per expanded-or-expanding directory (absolute path). */
  dirs: Record<string, FileTreeDirState>;
  expanded: Record<string, boolean>;
  /**
   * The revealed path (revealDir): the row matching it renders selected
   * until the next reveal or refresh. Pure display state -- no storage, no
   * fetch consequence; null = nothing revealed.
   */
  selected: string | null;
  /**
   * The ACTIVE workbench file (revealActiveFile, driven by the tab store):
   * the row renders the active wash so the tree always names the file the
   * viewer shows (or last showed -- the mark rides the FILES tab too, which
   * is where the scroll-into-view lands). Pure display state, same
   * discipline as `selected`; null only at zero tabs.
   */
  activePath: string | null;
  /** Monotonic request sequence. */
  seq: number;
  /** requestId (string-keyed, JSON-safe) -> the dir it asked for ("" = roots). */
  pending: Record<string, string>;
}

/** One listDir request an op wants the app to dispatch. */
export interface TreeFetch {
  requestId: number;
  /** Omitted on the roots request. */
  path?: string;
}

// ── Expansion memory (sessionStorage) ───────────────────────────────────────
// WHICH paths are expanded survives a reload, per TAB. sessionStorage, never
// localStorage: the localStorage half of the webui doctrine (drafts, prefs)
// is deliberately shared across tabs, and every tab would otherwise inherit
// (and overwrite) every other tab's tree. Same guard shape as chat.ts's
// reconnect identity. Only the expanded-true path set rides, sorted, under
// one key. Restoration seeds `expanded`; the open/refresh machinery then
// re-requests the roots AND every expanded dir exactly as it does for a
// tree the user opened by hand. Honest failures: a stored path that no
// longer lists answers with the server's one-liner (error row, collapsible,
// pending drains -- never a hang), and the roots reply prunes expansions
// that live under no current root, so the next persist drops them quietly.

export const FILE_TREE_EXPANDED_STORAGE_KEY = "hotdog-webui-file-tree-expanded";

/** Resolved per call (chat.ts:781-789 guard, re-read rather than cached:
 *  the dom-helper installs and tears down window storage per test). */
function expandedStorage(): Storage | null {
  return typeof window !== "undefined" && "sessionStorage" in window
    ? (window as unknown as { sessionStorage: Storage }).sessionStorage
    : null;
}

/** The stored expanded set. Missing key, throwing storage, or corrupt /
 *  non-string-array JSON all mean the same honest thing: start flat. */
function storedExpanded(): string[] {
  const storage = expandedStorage();
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(FILE_TREE_EXPANDED_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string");
  } catch {
    return [];
  }
}

/** Called from toggleDir on every expand/collapse. An empty set removes the
 *  key outright (that is also how a fully-collapsed tree forgets vanished
 *  roots). Storage failures (quota, blocked) keep the tree in memory. */
function persistExpanded(expanded: Record<string, boolean>): void {
  const storage = expandedStorage();
  if (!storage) return;
  const paths = Object.keys(expanded).filter((p) => expanded[p]).sort();
  try {
    if (paths.length === 0) storage.removeItem(FILE_TREE_EXPANDED_STORAGE_KEY);
    else storage.setItem(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify(paths));
  } catch {
    // The tree stays true in memory; nothing to retry, nothing to announce.
  }
}

/** A path is live only under a current root (the server's confinement says
 *  the same thing: listDir refuses everything else). Trailing separators on
 *  a root path do not double up; both separators count for Windows roots. */
function underAnyRoot(path: string, roots: FileRootWire[]): boolean {
  return roots.some((r) => {
    const base = r.path.replace(/[/\\]+$/, "");
    return path === r.path || path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`);
  });
}

/** Seed the map from storage: the restored tree re-requests itself the
 *  moment it opens (see the header doctrine); no key -> flat. */
export function emptyFileTree(): FileTreeState {
  const expanded: Record<string, boolean> = {};
  for (const path of storedExpanded()) expanded[path] = true;
  return { roots: null, dirs: {}, expanded, selected: null, activePath: null, seq: 0, pending: {} };
}

/**
 * Tree open / refresh: re-request the roots and every expanded directory.
 * The fresh pending map invalidates anything in flight (stale drops).
 * Expanded dirs go back to loading; collapsed caches survive until their
 * next expand... which does NOT happen without a click, and refresh only
 * re-requests what is expanded -- the honest cost of "re-request on open".
 */
export function openFileTree(s: FileTreeState): { state: FileTreeState; fetches: TreeFetch[] } {
  const fetches: TreeFetch[] = [];
  const pending: Record<string, string> = {};
  let seq = s.seq;
  const mint = (key: string, path?: string): void => {
    seq++;
    pending[String(seq)] = key;
    fetches.push(path !== undefined ? { requestId: seq, path } : { requestId: seq });
  };
  mint("");
  for (const dir of Object.keys(s.expanded)) {
    if (s.expanded[dir]) mint(dir, dir);
  }
  const dirs: Record<string, FileTreeDirState> = {};
  for (const key of Object.keys(s.dirs)) dirs[key] = s.dirs[key]!;
  for (const dir of Object.keys(s.expanded)) {
    if (s.expanded[dir]) dirs[dir] = { status: "loading", entries: [] };
  }
  return {
    state: {
      roots: { status: "loading", entries: [] },
      dirs,
      expanded: s.expanded,
      selected: s.selected,
      activePath: s.activePath,
      seq,
      pending,
    },
    fetches,
  };
}

/**
 * The attach-time open (app.tsx's onSessionCreated). The pin/editor-mode
 * prefs ride localStorage while the tab list is sessionStorage, so a fresh
 * tab restores the rail with zero tabs: attach is the rail's only "tree
 * open". The unlisted guard keeps the tab loop's request and re-attaches
 * on a listed session silent.
 */
export function attachOpensTree(s: FileTreeState, railRestored: boolean): boolean {
  return railRestored && s.roots === null;
}

/**
 * REVEAL a path (the subagent row menu's "Reveal run directory"): expand
 * every ancestor plus the path itself, mark it selected, then run the tree
 * through the EXISTING open machinery (roots re-request + every expanded dir
 * re-request -- the doctrine's "re-request on every tree open", so reveal
 * adds zero new fetch logic). Honest degradation for free: the roots reply
 * already prunes expansions that live under no current root, so a run dir
 * outside the workspace roots self-clears and simply renders no row; a dir
 * that lists-error keeps the server's verbatim one-liner on its row. Paths
 * are absolute POSIX (the server's join() built them); relative input
 * expands nothing new and only re-selects.
 */
export function revealDir(s: FileTreeState, path: string): { state: FileTreeState; fetches: TreeFetch[] } {
  // Absolute paths only (ancestorChain's rule): a relative one just selects.
  const expanded = { ...s.expanded };
  for (const dir of ancestorChain(path, true)) expanded[dir] = true;
  persistExpanded(expanded);
  return openFileTree({ ...s, expanded, selected: path });
}

/**
 * Reveal the ACTIVE workbench file (the tab store moved to a different
 * path): expand every ANCESTOR directory so its row renders, mark the file
 * active, and mint listDir ONLY for ancestors with no live listing (a
 * cached ok serves the cache, an errored one re-fetches, a loading one
 * rides its in-flight request -- the toggleDir rules). Deliberately NOT
 * revealDir's whole-tree re-request: a tab switch happens constantly and
 * must not spam the roots plus every open directory. The roots reply still
 * prunes expansions under a vanished root, so the same honest degradation
 * applies; a relative path marks the row and expands nothing.
 */
export function revealActiveFile(
  s: FileTreeState,
  path: string,
): { state: FileTreeState; fetches: TreeFetch[] } {
  const expanded = { ...s.expanded };
  const dirs = { ...s.dirs };
  const pending = { ...s.pending };
  const fetches: TreeFetch[] = [];
  let seq = s.seq;
  for (const dir of ancestorChain(path)) {
    if (!expanded[dir]) expanded[dir] = true;
    const cached = dirs[dir];
    if (cached && cached.status !== "error") continue; // ok serves the cache; loading rides
    seq++;
    dirs[dir] = { status: "loading", entries: [] };
    pending[String(seq)] = dir;
    fetches.push({ requestId: seq, path: dir });
  }
  persistExpanded(expanded);
  return { state: { ...s, expanded, dirs, pending, seq, activePath: path }, fetches };
}

/** The ANCESTOR directories of an absolute path (the path itself only with
 *  includeSelf). Absolute POSIX only -- the same coordinate rule as
 *  revealDir: a relative path has no ancestor chain the tree can render,
 *  so it yields none. Segments are re-joined, so doubled/trailing slashes
 *  normalize away. */
function ancestorChain(path: string, includeSelf = false): string[] {
  if (!path.startsWith("/")) return [];
  const chain: string[] = [];
  let cur = "";
  for (const seg of path.split("/")) {
    if (!seg) continue; // absolute leading "" and any doubled slashes
    cur = `${cur}/${seg}`;
    if (includeSelf || cur !== path) chain.push(cur);
  }
  return chain;
}

/**
 * Expand or collapse a directory. Expansion fetches on FIRST expand only:
 * a cached ok listing serves from the cache, a cached error re-fetches
 * (the tree must not stick on a stale refusal), and a still-pending
 * expansion just reuses the request in flight. Collapse keeps the cache.
 */
export function toggleDir(s: FileTreeState, path: string): { state: FileTreeState; fetch: TreeFetch | null } {
  if (s.expanded[path]) {
    const expanded = { ...s.expanded };
    delete expanded[path];
    persistExpanded(expanded);
    return { state: { ...s, expanded }, fetch: null };
  }
  const cached = s.dirs[path];
  if (cached && cached.status !== "error") {
    const expanded = { ...s.expanded, [path]: true };
    persistExpanded(expanded);
    return { state: { ...s, expanded }, fetch: null };
  }
  const seq = s.seq + 1;
  const expanded = { ...s.expanded, [path]: true };
  persistExpanded(expanded);
  const state: FileTreeState = {
    ...s,
    seq,
    dirs: { ...s.dirs, [path]: { status: "loading", entries: [] } },
    expanded,
    pending: { ...s.pending, [String(seq)]: path },
  };
  return { state, fetch: { requestId: seq, path } };
}

/** Server reply. Unknown/superseded ids drop here (pending map empty for
 *  them): refresh mints new ids and replaces the map. */
export function applyListDir(
  s: FileTreeState,
  requestId: number | undefined,
  result: ListDirResultWire,
): FileTreeState {
  const key = requestId !== undefined ? s.pending[String(requestId)] : undefined;
  if (key === undefined) return s; // stale: superseded or unknown
  const pending = { ...s.pending };
  delete pending[String(requestId)];
  if (key === "") {
    if (result.error) {
      // Roots unknown: nothing is pruned (an error must not collapse the tree).
      return { ...s, pending, roots: { status: "error", entries: [], error: result.error } };
    }
    const roots = result.roots ?? [];
    // The roots reply is the authority on what exists. An expansion living
    // under no current root (a vanished workspace) can never render -- its
    // row is gone -- so it leaves the state here and the next expand/collapse
    // persist drops it from the store quietly. Errored listings of paths that
    // DO live under a root keep their expanded posture: the machinery renders
    // the server's line as a collapsible error row.
    let expanded = s.expanded;
    const dead = Object.keys(s.expanded).filter((p) => s.expanded[p] && !underAnyRoot(p, roots));
    if (dead.length > 0) {
      expanded = { ...s.expanded };
      for (const p of dead) delete expanded[p];
    }
    return { ...s, pending, expanded, roots: { status: "ok", entries: roots } };
  }
  const dir: FileTreeDirState = result.error
    ? { status: "error", entries: [], error: result.error }
    : {
        status: "ok",
        entries: result.entries ?? [],
        ...(result.truncated ? { truncated: true } : {}),
      };
  return { ...s, pending, dirs: { ...s.dirs, [key]: dir } };
}

// ── Post-write subtree ops ───────────────────────────────────────────────────
// The file ops (create/rename/delete, answered by fileOpResult) refresh ONLY
// the affected subtree: one minted listDir for the touched directory, never
// a whole-tree openFileTree. The minted id rides the SAME pending map, so a
// superseded refresh drops exactly like every other fetch.

/** Re-list ONE directory (expanded or not: an expanded row repaints, a
 *  collapsed cache updates for the next expand), leaving everything else
 *  untouched. This is the refresh an op runs after it lands. */
export function refreshTreeDir(
  s: FileTreeState,
  path: string,
): { state: FileTreeState; fetch: TreeFetch } {
  const seq = s.seq + 1;
  return {
    state: {
      ...s,
      seq,
      dirs: { ...s.dirs, [path]: { status: "loading", entries: [] } },
      pending: { ...s.pending, [String(seq)]: path },
    },
    fetch: { requestId: seq, path },
  };
}

/** A create landed under `path`: re-list it AND make sure it is expanded
 *  (the doctrine's "expand it if collapsed"). Expansion persists to the
 *  sessionStorage memory exactly like toggleDir's. */
export function expandListedDir(
  s: FileTreeState,
  path: string,
): { state: FileTreeState; fetch: TreeFetch } {
  const expanded = { ...s.expanded, [path]: true };
  persistExpanded(expanded);
  const { state, fetch } = refreshTreeDir({ ...s, expanded }, path);
  return { state, fetch };
}

/** Forget everything the tree holds for a path and its SUBTREE (dir cache,
 *  expansion memory, a selection pointing inside): the op that ran is the
 *  caller's business (delete removes the bytes; rename retires the old
 *  spelling). The parent's re-list is a separate refreshTreeDir call -- ops
 *  compose honestly instead of hiding effects in each other. */
export function forgetTreePath(s: FileTreeState, path: string): FileTreeState {
  const under = (p: string): boolean =>
    p === path || p.startsWith(`${path}/`) || p.startsWith(`${path}\\`);
  let changed = false;
  const dirs = { ...s.dirs };
  for (const p of Object.keys(dirs)) {
    if (under(p)) {
      delete dirs[p];
      changed = true;
    }
  }
  const expanded = { ...s.expanded };
  for (const p of Object.keys(expanded)) {
    if (under(p)) {
      delete expanded[p];
      changed = true;
    }
  }
  if (changed) persistExpanded(expanded);
  const selected = s.selected !== null && under(s.selected) ? null : s.selected;
  if (!changed && selected === s.selected) return s;
  return { ...s, dirs, expanded, selected };
}

// ── Menu plan ────────────────────────────────────────────────────────────────

/** One row-menu entry the app renders (label + the danger paint Delete
 *  wears). The plan is PURE so the grammar (which row kinds get which items,
 *  and in which order) is pinned without booting the app. */
export interface FileTreeMenuPlanItem {
  id: "newFile" | "newFolder" | "upload" | "rename" | "download" | "preview" | "close" | "copyPath" | "delete";
  label: string;
  danger?: boolean;
}

/** The menu grammar per row kind. Roots are config, not content: no rename,
 *  no delete, no download (directories refuse at the route) -- they create,
 *  upload and copy. Dirs create/upload/rename/delete/copy. Files
 *  rename/delete/copy/download. Upload lands a picked NEW file in the dir
 *  (the app owns the POST; never overwrites). Delete last (danger), Copy
 *  path second-last (the safe default the keyboard lands on). Close rides
 *  between Preview and Copy path, and only while the path is open in a
 *  workbench tab -- openTabIds is the caller's set of open tab ids (files.ts
 *  reads the store; this module stays store-free). */
export function fileTreeMenuPlan(
  kind: FileTreeRowKind,
  path?: string,
  openTabIds?: ReadonlySet<string>,
): FileTreeMenuPlanItem[] {
  const items: FileTreeMenuPlanItem[] = [];
  if (kind !== "file") {
    items.push({ id: "newFile", label: "New file" });
    items.push({ id: "newFolder", label: "New folder" });
    items.push({ id: "upload", label: "Upload File" });
  }
  if (kind !== "root") {
    items.push({ id: "rename", label: "Rename" });
    if (kind === "file") items.push({ id: "download", label: "Download" });
  }
  // The rendered-markdown tab, only for markdown files (the registry's own
  // extension answer, the same fact the foot bar's eye button gates on).
  if (kind === "file" && path !== undefined && guessLangForBase(path.split(/[/\\]/).pop() ?? "") === "markdown") {
    items.push({ id: "preview", label: "Preview" });
  }
  // Close: only while the path is open in a workbench tab (text tab id IS
  // the path; the rendered-md tab carries the md: prefix).
  if (
    kind === "file" &&
    path !== undefined &&
    openTabIds !== undefined &&
    (openTabIds.has(path) || openTabIds.has(mdPreviewTabId(path)))
  ) {
    items.push({ id: "close", label: "Close" });
  }
  items.push({ id: "copyPath", label: "Copy path" });
  if (kind !== "root") items.push({ id: "delete", label: "Delete", danger: true });
  return items;
}

// ── Rendering ────────────────────────────────────────────────────────────────

/** Which menu grammar a row gets (the app's onFilePathMenu builds items from
 *  it): root rows are workspace roots (config, not content -- never renamed
 *  or deleted, and a directory does not download), dir rows add the create
 *  pair, file rows add Download. Symlinks list as files (isDir false), so
 *  they ride the file grammar; the server's gates are the authority anyway. */
export type FileTreeRowKind = "root" | "dir" | "file";

export interface FileTreeProps {
  tree: FileTreeState;
  /** Expand/collapse click (the app runs toggleDir and dispatches the fetch). */
  onToggleDir: (path: string) => void;
  /** File click: the app opens the file's PREVIEW tab (id = path, any file
   *  kind -- no markdown special case) and reveals the pane; a second click
   *  on an open preview promotes it (see files.ts onPreviewFilePath). */
  onOpenFile: (path: string) => void;
  /** File DOUBLE-click: promote that file's preview in place (a state flip,
   *  never a close-and-reopen). Optional wire: without it a double-click is
   *  just two preview opens. */
  onOpenFilePermanent?: (path: string) => void;
  /** Re-request the roots + expanded dirs (fresh ids invalidate in-flight). */
  onRefresh: () => void;
  /** Right-click (and Menu/Shift+F10) on any row: the app arms the ContextMenu
   *  (items built from the row KIND, see fileTreeMenuActions; focus-return
   *  lives with the app's menu machinery). */
  onContextMenu: (e: MouseEvent | KeyboardEvent, path: string, rowEl: HTMLElement, kind: FileTreeRowKind) => void;
  /** Hover eye on a markdown FILE row: opens the SAME rendered-preview tab
   *  the foot-bar eye and the row menu's Preview carry (files.ts
   *  onPreviewMarkdown; the gate is the registry's own markdown guess, the
   *  same fact fileTreeMenuPlan uses). Optional wire: without it, no eye. */
  onPreviewMarkdown?: (path: string) => void;
  /** Dock pin (the workbench wires it): a disclosure button riding to the
   *  right of Refresh that pins the tree as a fixed sidebar beside the
   *  workbench tabs, or releases it back to a plain tab (the panel owns the
   *  layout -- see workbench.tsx treePin). `available` gates the button on
   *  the shape allowing two columns (the narrow DOCK: its seam width; the
   *  wide editor shape always allows it, so the button stays live there and
   *  one release frees the fullscreen viewer). `pinned` is the EFFECTIVE
   *  state (preference AND width), so the glyph never promises what the
   *  gate would refuse. Absent = no button (settings-style trees). */
  pin?: FileTreePin;
}

/** The pin wire (see FileTreeProps.pin). */
export interface FileTreePin {
  pinned: boolean;
  available: boolean;
  onToggle: () => void;
}

/** Row-level keyboard/contextmenu wiring shared by every row kind (the
 *  sessions.tsx row idiom: Menu key or Shift+F10 fires the menu too). The
 *  row KIND rides so the app builds the right grammar without digging the
 *  row's classes back out of the DOM. */
function rowEvents(
  path: string,
  kind: FileTreeRowKind,
  onContextMenu: FileTreeProps["onContextMenu"],
  onArrow?: (e: KeyboardEvent) => void,
) {
  return {
    onContextmenu: (e: MouseEvent) => {
      e.preventDefault();
      onContextMenu(e, path, e.currentTarget as unknown as HTMLElement, kind);
    },
    onKeydown: (e: KeyboardEvent) => {
      if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
        e.preventDefault();
        onContextMenu(e, path, e.currentTarget as unknown as HTMLElement, kind);
        return;
      }
      onArrow?.(e);
    },
  };
}

/** WAI tree arrow grammar over the visible rows (collapsed children are not
 *  in the DOM, so document order IS visible order): Up/Down walk rows,
 *  Right expands a collapsed dir or steps into it, Left collapses or jumps
 *  to the parent row. Enter/Space stay the native button click. No closest():
 *  the dom-helper nodes lack it, and the row/container are plain parent hops. */
function treeArrowNav(e: KeyboardEvent): void {
  const btn = e.currentTarget as HTMLButtonElement;
  let row = btn.parentNode as HTMLElement | null;
  while (row && !row.classList?.contains("ft-row")) row = row.parentNode as HTMLElement | null;
  let tree = row?.parentNode as HTMLElement | null;
  while (tree && !tree.classList?.contains("file-tree")) tree = tree.parentNode as HTMLElement | null;
  if (!row || !tree) return;
  const rows = Array.from(tree.querySelectorAll<HTMLButtonElement>(".ft-row-btn"));
  const i = rows.indexOf(btn);
  const isDir = row.classList.contains("ft-dir") || row.classList.contains("ft-root");
  const expanded = row.getAttribute("aria-expanded") === "true";
  if (e.key === "ArrowDown") {
    e.preventDefault();
    rows[i + 1]?.focus();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    rows[i - 1]?.focus();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    if (isDir && !expanded) btn.click();
    else rows[i + 1]?.focus();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (isDir && expanded) btn.click();
    else {
      let parent = row.parentNode as HTMLElement | null;
      while (parent && !parent.classList?.contains("ft-row")) parent = parent.parentNode as HTMLElement | null;
      parent?.querySelector<HTMLButtonElement>(".ft-row-btn")?.focus();
    }
  }
}

function DirChildren({ tree, path, depth, onToggleDir, onOpenFile, onOpenFilePermanent, onContextMenu, onPreviewMarkdown }: {
  tree: FileTreeState;
  path: string;
  depth: number;
  onToggleDir: (p: string) => void;
  onOpenFile: (p: string) => void;
  onOpenFilePermanent?: (p: string) => void;
  onContextMenu: FileTreeProps["onContextMenu"];
  onPreviewMarkdown?: (p: string) => void;
}) {
  const state = tree.dirs[path];
  if (!state || state.status === "loading") {
    return <div className="ft-note ft-loading">Listing...</div>;
  }
  if (state.status === "error") {
    // The server's honest one-liner, verbatim (never reworded, never hidden).
    return <div className="ft-note ft-error" role="status">{state.error}</div>;
  }
  return (
    <div className="ft-children" role="group">
      {state.entries.map((entry, i) => (
        <TreeRow
          key={entry.path}
          tree={tree}
          entry={entry}
          depth={depth}
          index={i}
          count={state.entries.length}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
          onOpenFilePermanent={onOpenFilePermanent}
          onContextMenu={onContextMenu}
          onPreviewMarkdown={onPreviewMarkdown}
        />
      ))}
      {state.truncated ? (
        <div className="ft-note" role="status">
          Listing truncated by the server -- too many entries to show.{" "}
          <button
            type="button"
            className="ft-note-link"
            onClick={() => openPaletteFiles()}
          >
            Quick-open files (@)
          </button>
        </div>
      ) : null}
    </div>
  );
}

function TreeRow({ tree, entry, depth, index, count, onToggleDir, onOpenFile, onOpenFilePermanent, onContextMenu, onPreviewMarkdown }: {
  tree: FileTreeState;
  entry: DirEntryWire;
  depth: number;
  index: number;
  count: number;
  onToggleDir: (p: string) => void;
  onOpenFile: (p: string) => void;
  onOpenFilePermanent?: (p: string) => void;
  onContextMenu: FileTreeProps["onContextMenu"];
  onPreviewMarkdown?: (p: string) => void;
}) {
  const expanded = entry.isDir === true && tree.expanded[entry.path] === true;
  const selected = tree.selected === entry.path;
  // The ACTIVE workbench file's row: same accent-wash family, its own class
  // (the reveal marker and the open-file marker are different meanings --
  // one row can wear both) and aria-current="location".
  const activeFile = tree.activePath !== null && tree.activePath === entry.path;
  // Workspace-status badge (see files/status.ts): exact-or-inherited lookup
  // against the join atom; null (no capability, no entry, or a truncated
  // repo that stopped enumerating) renders NOTHING -- absence is never a
  // clean-claim. The provider's letter rides verbatim; tone names the class,
  // and the SAME tone colors the row's name (the ft-name gain below). The
  // two trailing marks share ONE child slot because a null slot costs a
  // comment placeholder in this JSX client: with no status the slot renders
  // byte-identically to pre-feature (symlink span | placeholder), and so
  // does the name (class stays exactly "ft-name", keeping the golden).
  const status = statusLookup(statusJoinAtom(), entry.path);
  const symlinkMark = entry.isSymlink ? <span className="ft-symlink" title="Symbolic link">↗</span> : null;
  const statusMark = status ? (
    <span className={`ws-badge ws-tone-${status.t}`} title={`${status.g} ${status.t}`}>
      {status.g}
    </span>
  ) : null;
  const glyphs = symlinkMark && statusMark ? [symlinkMark, statusMark] : (symlinkMark ?? statusMark);
  const open = (): void => (entry.isDir ? onToggleDir(entry.path) : onOpenFile(entry.path));
  const title = entry.isSymlink
    ? `${entry.path} (symlink -- target not resolved)`
    : entry.size !== undefined
      ? `${entry.path} (${entry.size} bytes)`
      : entry.path;
  return (
    <div
      className={`ft-row${entry.isDir ? " ft-dir" : " ft-file"}${selected ? " ft-selected" : ""}${activeFile ? " ft-active-file" : ""}`}
      data-path={entry.path}
      data-depth={depth}
      role="treeitem"
      aria-level={depth + 1}
      aria-posinset={index + 1}
      aria-setsize={count}
      aria-expanded={entry.isDir ? (expanded ? "true" : "false") : undefined}
      aria-current={selected ? "true" : activeFile ? "location" : undefined}
    >
      <button
        type="button"
        className="ft-row-btn"
        title={title}
        onClick={open}
        // File rows only: the second click of the pair re-opens the same
        // preview (idempotent activate), so this promote never fights it.
        onDblclick={
          !entry.isDir && onOpenFilePermanent ? () => onOpenFilePermanent(entry.path) : undefined
        }
        {...rowEvents(entry.path, entry.isDir ? "dir" : "file", onContextMenu, treeArrowNav)}
      >
        <span className="ft-caret" aria-hidden="true">
          {entry.isDir ? (expanded ? "▾" : "▸") : "·"}
        </span>
        <span className={status ? `ft-name ws-tone-${status.t}` : "ft-name"}>{entry.name}</span>
        {glyphs}
      </button>
      {/* The hover eye (markdown file rows only): the SAME rendered-preview
          tab the foot bar's eye and this row's context menu carry. Sibling
          of the row button (never nested in it), revealed by the row's
          hover/focus-within (see editor-mode.css). Spread, never a null
          branch: a null child would stamp a comment placeholder and change
          the byte-identical DOM the status badges' goldens pin. */}
      {!(entry.isDir || onPreviewMarkdown === undefined || guessLangForBase(entry.name) !== "markdown")
        ? [
            <button
              type="button"
              className="ft-preview-eye"
              title="Preview rendered markdown"
              aria-label={`Preview rendered markdown: ${entry.name}`}
              onClick={() => onPreviewMarkdown!(entry.path)}
            >
              <IconEye />
            </button>,
          ]
        : []}
      {expanded ? (
        <DirChildren
          tree={tree}
          path={entry.path}
          depth={depth + 1}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
          onContextMenu={onContextMenu}
          onPreviewMarkdown={onPreviewMarkdown}
        />
      ) : null}
    </div>
  );
}

export function FileTree(p: FileTreeProps) {
  const roots = p.tree.roots;
  return (
    <div className="file-tree" role="tree" aria-label="Workspace files">
      <div className="ft-header">
        <span className="ft-header-label">Workspace</span>
        <span className="ft-header-actions">
          <button
            type="button"
            className="icon-btn file-reload-btn"
            title="Re-list the roots and every expanded directory"
            aria-label="Refresh"
            onClick={() => {
              // The tree's own refresh doubles as a status bump: whatever
              // the listing will show next, the badges should race it.
              bumpStatusRefresh();
              p.onRefresh();
            }}
          >
            <IconReload className="file-reload-glyph" />
          </button>
          {p.pin?.available ? (
            // Same .file-reload-btn chrome family as Refresh (the header
            // glyph standard); aria-expanded mirrors the PINNED state like
            // the header disclosures. The flip lives in the panel, not the
            // store: this button only says what the tree is wearing.
            <button
              type="button"
              id="workbench-tree-pin"
              className="icon-btn file-reload-btn"
              title="Pin the workspace tree beside the workbench tabs (or release it back to a tab)"
              aria-label="Toggle workspace tree dock"
              aria-expanded={p.pin.pinned ? "true" : "false"}
              onClick={p.pin.onToggle}
            >
              <IconTreeDock />
            </button>
          ) : null}
        </span>
      </div>
      {!roots || roots.status === "loading" ? (
        <div className="ft-note ft-loading">Listing workspace...</div>
      ) : null}
      {roots && roots.status === "error" ? (
        <div className="ft-note ft-error" role="status">
          {roots.error ?? "The server did not answer the roots listing."}
        </div>
      ) : null}
      {roots && roots.status === "ok"
        ? roots.entries.map((root, ri) => {
            const expanded = p.tree.expanded[root.path] === true;
            const selected = p.tree.selected === root.path;
            return (
              <div
                className={`ft-row ft-root${selected ? " ft-selected" : ""}`}
                data-path={root.path}
                data-depth={0}
                key={root.path}
                role="treeitem"
                aria-level={1}
                aria-posinset={ri + 1}
                aria-setsize={roots.entries.length}
                aria-expanded={expanded ? "true" : "false"}
                aria-current={selected ? "true" : undefined}
              >
                <button
                  type="button"
                  className="ft-row-btn"
                  title={root.path}
                  onClick={() => p.onToggleDir(root.path)}
                  {...rowEvents(root.path, "root", p.onContextMenu, treeArrowNav)}
                >
                  <span className="ft-caret" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                  <span className="ft-name">{root.name}</span>
                </button>
                {expanded ? (
                    <DirChildren
                      tree={p.tree}
                      path={root.path}
                      depth={1}
                      onToggleDir={p.onToggleDir}
                      onOpenFile={p.onOpenFile}
                      onOpenFilePermanent={p.onOpenFilePermanent}
                      onContextMenu={p.onContextMenu}
                      onPreviewMarkdown={p.onPreviewMarkdown}
                    />
                  ) : null}
              </div>
            );
          })
        : null}
      {roots && roots.status === "ok" && roots.entries.length === 0 ? (
        <div className="ft-note">No configured workspace roots.</div>
      ) : null}
    </div>
  );
}
