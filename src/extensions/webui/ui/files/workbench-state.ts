// Workbench tab state: the pure half of the right-docked pane (workbench.tsx
// renders it, app.tsx wires it). Zero DOM, zero storage, zero dependencies --
// every operation is (state, args) -> new state, so a producer mutates by
// handing the current value to an operation and storing the result back.
//
// PERSISTENCE: which tabs are open and which is active survives an in-tab
// reload. The codec and the seed live in workbench.tsx (this module keeps
// its zero-storage purity), app.tsx boots from it and writes every
// open/close/activate back. sessionStorage, never localStorage: the pane is
// per-TAB -- shared storage would make every browser tab inherit and clobber
// every other tab's tab set. Garbage decodes to zero tabs; an empty list
// persists as empty. PREVIEW tabs never persist either: transient browsing
// state (the placeholder doctrine -- the record only ever holds committed
// tabs). See workbench.tsx's tab-persistence header for the
// record shape and validation rules.
//
// `kind` widened with the first real producers: "files" is the workspace
// tree (its id keys the root list), "file" is a read-only viewer whose id IS
// the path -- so openTab's id-idempotence doubles as "reopening the same
// path focuses the existing tab". "placeholder" stays for the shell's own
// demo tabs.

export type WorkbenchTabKind = "placeholder" | "files" | "file" | "mdpreview";

/** The rendered-markdown tab's id prefix: the tab tracks a path, but its id
 *  must never collide with that path's TEXT tab (openTab keys on id), so the
 *  id is the prefix + path and the path rides back out through here. */
export const MD_PREVIEW_ID_PREFIX = "md:";

export function mdPreviewTabId(path: string): string {
  return MD_PREVIEW_ID_PREFIX + path;
}

export function mdPreviewPath(id: string): string {
  return id.startsWith(MD_PREVIEW_ID_PREFIX) ? id.slice(MD_PREVIEW_ID_PREFIX.length) : id;
}

export interface WorkbenchTab {
  /** Stable identity: reopening the same target reuses the same id (openTab
   *  is idempotent by it, so ids double as the uniqueness guarantee). */
  id: string;
  kind: WorkbenchTabKind;
  label: string;
  /** Unsaved-changes flag; the strip shows the dot. Written by future
   *  phases (setTabDirty), display-only for now. */
  dirty: boolean;
  /** PREVIEW STATE -- the same tab in its browsing seat: any commit (a
   *  second click, an edit) promotes it by flipping this flag IN PLACE --
   *  id, position, label and dirty never move (the one exception: a
   *  rendered-markdown preview's promotion also lands it as the path's
   *  editor tab -- see promoteTab). At most one exists at a time; never
   *  persisted (transient browsing state, placeholder doctrine). */
  preview?: boolean;
}

export interface WorkbenchTabState {
  tabs: WorkbenchTab[];
  /** The selected tab. Non-null whenever tabs is non-empty; null only at zero. */
  activeId: string | null;
}

export function emptyWorkbenchState(): WorkbenchTabState {
  return { tabs: [], activeId: null };
}

/**
 * Open a tab and make it active. Idempotent by id: a tab that is already
 * open is only activated -- its existing label/dirty survive, because
 * "reopen" must not wipe the state a later phase hangs off the tab. One
 * exception: a normal open PROMOTES a preview (flips its flag in place,
 * nothing else moves) -- the caller asked for this file as a plain tab.
 */
export function openTab(state: WorkbenchTabState, tab: WorkbenchTab): WorkbenchTabState {
  const existing = state.tabs.find((t) => t.id === tab.id);
  if (existing) {
    const next = existing.preview === true ? mapTab(state, tab.id, () => ({ preview: false })) : state;
    return activateTab(next, tab.id);
  }
  return { tabs: [...state.tabs, tab], activeId: tab.id };
}

/**
 * Open a file's PREVIEW tab and make it active. Same path already open:
 * activate only -- a permanent tab is never demoted and a preview never
 * promotes by re-click. A different file's preview open: the old preview
 * really closes; no discard gate is needed because an edit promotes, so a
 * preview never holds unsaved bytes.
 */
export function openPreviewTab(state: WorkbenchTabState, tab: WorkbenchTab): WorkbenchTabState {
  if (state.tabs.some((t) => t.id === tab.id)) return activateTab(state, tab.id);
  const preview = state.tabs.find((t) => t.preview === true);
  const next = preview === undefined ? state : closeTab(state, preview.id);
  const fresh: WorkbenchTab = { ...tab, preview: true };
  if (preview !== undefined && preview.id === state.activeId) {
    const i = state.tabs.findIndex((t) => t.id === preview.id);
    const tabs = [...next.tabs];
    tabs.splice(Math.min(i, tabs.length), 0, fresh);
    return { tabs, activeId: fresh.id };
  }
  return { tabs: [...next.tabs, fresh], activeId: fresh.id };
}

/**
 * Promote a preview to a permanent tab. For a file tab: the flag flip and
 * NOTHING else -- the editor session lives outside this state entirely, so
 * a flip cannot reset it. For a rendered-markdown preview (kind
 * "mdpreview"): the promotion LANDS it as the path's editor tab -- the id
 * moves to the path (the editor body keys on it) and the kind becomes
 * "file"; a file tab already holding the path refuses the move (the strip
 * must not double-key) and only the flag flips. Unknown id or an
 * already-permanent tab: the SAME state reference comes back (a redundant
 * promote never notifies).
 */
export function promoteTab(state: WorkbenchTabState, id: string): WorkbenchTabState {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab || tab.preview !== true) return state;
  if (tab.kind === "mdpreview") {
    const path = mdPreviewPath(id);
    if (state.tabs.some((t) => t.id === path)) return mapTab(state, id, () => ({ preview: false }));
    const tabs = state.tabs.map((t) =>
      t.id === id ? { ...t, id: path, kind: "file" as const, preview: false } : t,
    );
    return { tabs, activeId: state.activeId === id ? path : state.activeId };
  }
  return mapTab(state, id, () => ({ preview: false }));
}

/**
 * Close a tab. Closing the ACTIVE one activates the nearest remaining
 * neighbour: the tab that inherited its index (its right side), falling
 * back to the left neighbour when it was the last one. Closing the last
 * tab leaves zero tabs and activeId null -- the honest empty state.
 * Unknown ids change nothing (a stale close click is not an event).
 */
export function closeTab(state: WorkbenchTabState, id: string): WorkbenchTabState {
  const i = state.tabs.findIndex((t) => t.id === id);
  if (i < 0) return state;
  const tabs = state.tabs.filter((_, j) => j !== i);
  const activeId = state.activeId === id ? tabs[Math.min(i, tabs.length - 1)]?.id ?? null : state.activeId;
  return { tabs, activeId };
}

/** Select a tab. Unknown id or already-active: same state back. */
export function activateTab(state: WorkbenchTabState, id: string): WorkbenchTabState {
  if (state.activeId === id || !state.tabs.some((t) => t.id === id)) return state;
  return { tabs: state.tabs, activeId: id };
}

/** Rename a tab (writer reserved for the phases that own the content). */
export function setTabLabel(state: WorkbenchTabState, id: string, label: string): WorkbenchTabState {
  return mapTab(state, id, () => ({ label }));
}

/** Mark/unmark unsaved changes on a tab. */
export function setTabDirty(state: WorkbenchTabState, id: string, dirty: boolean): WorkbenchTabState {
  return mapTab(state, id, () => ({ dirty }));
}

/**
 * Re-point a tab's IDENTITY (rename on disk: the tab FOLLOWS the file --
 * for "file" tabs the id IS the path, so the identity must move with it).
 * Position, kind and dirty survive; the label rides the caller's new value
 * (baseName of the new path). Unknown oldId changes nothing; a collision
 * with an existing tab refuses rather than double-keying the strip.
 */
export function retargetTab(
  state: WorkbenchTabState,
  oldId: string,
  newId: string,
  newLabel?: string,
): WorkbenchTabState {
  if (oldId === newId) return state;
  const tab = state.tabs.find((t) => t.id === oldId);
  if (!tab) return state;
  if (state.tabs.some((t) => t.id === newId)) return state;
  const tabs = state.tabs.map((t) =>
    t.id === oldId ? { ...t, id: newId, label: newLabel ?? t.label } : t,
  );
  return { tabs, activeId: state.activeId === oldId ? newId : state.activeId };
}

/**
 * Drag-reorder: the dragged tab lands on the target tab's slot (remove,
 * then insert at the target index); activeId untouched. The file-tree tab
 * is a FIXED ANCHOR: immovable as drag and as target (drops never reorder
 * around it), and every result NORMALIZES kind "files" to index 0 (the
 * far-left rule), keeping the relative order the drag produced among the
 * rest. Unknown ids and dragId === targetId change nothing -- the SAME
 * state reference comes back, so the store never notifies on a no-op.
 */
export function moveTab(state: WorkbenchTabState, dragId: string, targetId: string): WorkbenchTabState {
  if (dragId === targetId) return state;
  const from = state.tabs.findIndex((t) => t.id === dragId);
  const to = state.tabs.findIndex((t) => t.id === targetId);
  if (from < 0 || to < 0) return state;
  if (state.tabs[from]!.kind === "files" || state.tabs[to]!.kind === "files") return state;
  const tabs = [...state.tabs];
  const [moved] = tabs.splice(from, 1);
  tabs.splice(to, 0, moved!);
  const anchor = tabs.findIndex((t) => t.kind === "files");
  if (anchor > 0) tabs.unshift(tabs.splice(anchor, 1)[0]!);
  return { tabs, activeId: state.activeId };
}

function mapTab(
  state: WorkbenchTabState,
  id: string,
  patch: (t: WorkbenchTab) => Partial<WorkbenchTab>,
): WorkbenchTabState {
  const i = state.tabs.findIndex((t) => t.id === id);
  if (i < 0) return state;
  const tabs = [...state.tabs];
  tabs[i] = { ...tabs[i]!, ...patch(tabs[i]!) };
  return { tabs, activeId: state.activeId };
}

// ── Store ──────────────────────────────────────────────────────────────────
// The reactive shell the operations run inside. Listeners only (no DOM, no
// atom): app.tsx subscribes render(), a producer calls open()/close(). One
// notify per actual change -- a no-op operation never invalidates the tree.

export interface WorkbenchStore {
  get(): WorkbenchTabState;
  open(tab: WorkbenchTab): void;
  openPreview(tab: WorkbenchTab): void;
  promote(id: string): void;
  close(id: string): void;
  activate(id: string): void;
  setLabel(id: string, label: string): void;
  setDirty(id: string, dirty: boolean): void;
  /** Rename-on-disk: the tab FOLLOWS the file (see retargetTab). */
  retarget(oldId: string, newId: string, newLabel?: string): void;
  /** Drag-reorder: the tab lands on the target's slot (see moveTab). */
  move(dragId: string, targetId: string): void;
  /** Returns the unsubscribe. Listeners must throw nothing; they run inline. */
  subscribe(fn: () => void): () => void;
}

export function createWorkbenchStore(initial: WorkbenchTabState = emptyWorkbenchState()): WorkbenchStore {
  let state = initial;
  const listeners = new Set<() => void>();

  function apply(next: WorkbenchTabState): void {
    if (next === state) return;
    state = next;
    for (const fn of [...listeners]) fn();
  }

  return {
    get: () => state,
    open: (tab) => apply(openTab(state, tab)),
    openPreview: (tab) => apply(openPreviewTab(state, tab)),
    promote: (id) => apply(promoteTab(state, id)),
    close: (id) => apply(closeTab(state, id)),
    activate: (id) => apply(activateTab(state, id)),
    setLabel: (id, label) => apply(setTabLabel(state, id, label)),
    setDirty: (id, dirty) => apply(setTabDirty(state, id, dirty)),
    retarget: (oldId, newId, newLabel) => apply(retargetTab(state, oldId, newId, newLabel)),
    move: (dragId, targetId) => apply(moveTab(state, dragId, targetId)),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
