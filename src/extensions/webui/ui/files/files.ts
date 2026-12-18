/// <reference lib="dom" />
// The workbench's half of the app (front door): tree, viewer and editor
// state, the tab and menu handlers, the file-op write family, the upload
// picker, and the listDir / readFile / fileOp reply hooks. Pure ops live
// in tree.tsx / view.tsx / editor/*; this layer runs the op, dispatches
// the fetch it mints, and feeds replies back through the apply op (stale
// ids drop there). Re-request on every tree open/refresh; file tabs fetch
// once per unseen path (Reload re-reads).
// Cross-domain actions ride in as parameters at the app's wiring sites
// (ensureDockVisible, repaint); app.tsx registers the window listeners.
// Importing row-menus.ts registers its outside-mousedown listener -- keep
// this module out of DOM-less tests.

import { reactiveState } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import { getChat, getToken } from "../session.ts";
import {
  armContextMenu,
  contextMenuAtom,
  copyRowValue,
  dismissContextMenu,
  rowMenuPoint,
  showCopyToast,
} from "../sidebar/row-menus.ts";
import type { ContextMenuItem } from "../sidebar/sessions.tsx";
import {
  imageInlineMime,
  type FileOpResultWire,
  type ListDirResultWire,
  type ReadFileResultWire,
} from "@extensions/websocket/protocol.ts";
import { workbenchStore, previewHintAtom } from "./workbench.tsx";
import { mdPreviewPath, mdPreviewTabId, type WorkbenchTab } from "./workbench-state.ts";
import {
  emptyFileTree,
  openFileTree,
  attachOpensTree,
  revealDir,
  revealActiveFile,
  toggleDir,
  applyListDir,
  refreshTreeDir,
  expandListedDir,
  forgetTreePath,
  fileTreeMenuPlan,
  filesTab,
  type FileTreeMenuPlanItem,
  type FileTreeRowKind,
  type FileTreeState,
  type TreeFetch,
} from "./tree.tsx";
import {
  emptyFileViews,
  openFileView,
  reloadFileView,
  moreFileView,
  applyReadFile,
  setFileViewLang,
  fileViewImageFailed,
  fileViewImageInfo,
  fileViewReadStalled,
  retargetFileView,
  forgetFileViews,
  type FileViewEntry,
  type FileViewsState,
  type FileFetch,
  type ImageFootInfo,
} from "./view.tsx";
import { loadShowWs, loadWrap, saveShowWs, saveWrap } from "./editor/editor.tsx";
import { statusAtoms } from "./status.ts";
import {
  applySaveResult,
  bufferFromContent,
  bufferFromStash,
  confirmDiscard,
  contentChars,
  contentOf,
  EDIT_CHAR_CAP,
  EDIT_PAGE_LINES,
  type EditorSession,
} from "./editor/editor-buffer.ts";
import { createEditorStash, STASH_DEBOUNCE_MS } from "./editor/editor-stash.ts";

export const fileTreeAtom = reactiveState<FileTreeState>(emptyFileTree());
export const fileViewsAtom = reactiveState<FileViewsState>(emptyFileViews());

// ── Editor sessions (editor-core) ──────────────────────────────────────────
// One session per path whose read came back COMPLETE and within the edit
// cap; everything else stays in the read-only viewer. The pure machine is
// editor-buffer.ts; this layer owns the map, the tab dot and the wire.
// Tab switches never lose a buffer; only closes/reloads/deletes drop them.
export const editorSessionsAtom = reactiveState<Record<string, EditorSession>>({});
export const whitespaceOnAtom = reactiveState<boolean>(loadShowWs());
// Word wrap: the same shape of pref as whitespace (per-browser localStorage,
// DEFAULT OFF): one toggle serves every editor session, no server, no config.
export const wrapOnAtom = reactiveState<boolean>(loadWrap());
// HOT EXIT: sticky once the sessionStorage write ever fails (quota/blocked).
// The editor foot bar shows "stash off" -- an honest indicator, no console.
export const stashQuotaAtom = reactiveState<boolean>(false);

/** Atoms the app's render effect must subscribe to. */
// statusAtoms rides along so a snapshot push repaints the badges/tabs: the
// bridge writes statusJoinAtom, this subscription turns that into a render
// pass (the renderers read the atom themselves; the tree ops never see it).
// No provider => no frame => the atom stays null and nothing renders.
export const filesAtoms = [fileTreeAtom, fileViewsAtom, editorSessionsAtom, whitespaceOnAtom, wrapOnAtom, stashQuotaAtom, previewHintAtom, ...statusAtoms];

// Storage resolves PER CALL, never cached (the workbench-tab doctrine): the
// dom-helper stubs install/tear down window.sessionStorage between tests.
function stashStorage() {
  return typeof window !== "undefined" && "sessionStorage" in window
    ? (window as unknown as { sessionStorage: Storage }).sessionStorage
    : null;
}

// The one stash store for this browser tab: dirty buffers mirror through it
// on a trailing debounce; a failed write marks the quota indicator ONCE and
// never throws at the editing/save path.
const editorStash = createEditorStash({
  storage: stashStorage,
  debounceMs: STASH_DEBOUNCE_MS,
  onQuota: () => {
    stashQuotaAtom(true);
    showOpNotice("Storage full: unsaved edits can no longer be stashed for reload.");
  },
});

// Read facts the buffer needs that FileViewEntry deliberately does NOT
// carry: the reported mtime (saveFile's BASE) and whether the bytes ended
// with \n (the exact-bytes save round-trip). Refreshed on every successful
// reply -- the newest full read owns both.
const fileReadMeta = new Map<string, { mtimeMs: number; endsNL: boolean }>();

function setSession(path: string, next: EditorSession): void {
  editorSessionsAtom({ ...editorSessionsAtom(), [path]: next });
  // The tab dot mirrors buffer.dirty -- one writer, and the store's no-op
  // guard keeps unchanged flags from notifying.
  workbenchStore.setDirty(path, next.buffer.dirty);
  // An edit COMMITS the user to the file: promote its preview so the next
  // single-click elsewhere cannot close a tab holding unsaved bytes.
  if (next.buffer.dirty) workbenchStore.promote(path);
  // HOT EXIT: the same writer drives the stash. Dirty buffers mirror
  // through the debounced writer; a buffer going clean clears its record
  // NOW, so a stale stash can never outlive the save/undo that made it
  // false (saveFile success lands here -- no separate clear).
  if (next.buffer.dirty) editorStash.schedule(path, () => contentOf(next.buffer), next.baseMtimeMs);
  else editorStash.clear(path);
}

function dropSession(path: string): void {
  const cur = editorSessionsAtom();
  if (cur[path] === undefined) return;
  const rest = { ...cur };
  delete rest[path];
  editorSessionsAtom(rest);
  workbenchStore.setDirty(path, false);
  // HOT EXIT: the buffer's life ends with its tab -- the stash record dies
  // with it (a closed tab's "restore" would resurrect work the user already
  // confirmed discarded).
  editorStash.clear(path);
  // A dirty drop kills the (now stale) viewer cache too -- a reopen must
  // not show pre-edit bytes as if nothing happened. A CLEAN drop keeps
  // cache AND meta (zero-traffic reopen; the kept mtime is the honest base).
  const entry = fileViewsAtom().views[path];
  if (entry !== undefined && cur[path]!.buffer.dirty) {
    fileViewsAtom(forgetFileViews(fileViewsAtom(), path));
    fileReadMeta.delete(path);
  }
}

// HOT EXIT: the app's beforeunload veto is a COURTESY -- this stash is the
// guarantee; the veto only guards the pre-stash window (keystrokes younger
// than the debounce) and this flush closes it. App.tsx registers it on the
// house leave event (a flush needs no cancellation).
export function flushStashOnLeave(): void {
  editorStash.flush();
}

/** Any editor session holding unsaved bytes -- the app's beforeunload veto
 *  asks this; the sessions themselves live here. */
export function hasUnsavedEditors(): boolean {
  return Object.values(editorSessionsAtom()).some((s) => s.buffer.dirty);
}

/** Whitespace marks are a per-BROWSER view pref (editor.tsx's guarded
 *  localStorage) -- one toggle serves the editor AND the read-only
 *  fallbacks, no server, no config key. */
export function onToggleWhitespace(): void {
  const next = !whitespaceOnAtom();
  whitespaceOnAtom(next);
  saveShowWs(next);
}

export function onToggleWrap(): void {
  const next = !wrapOnAtom();
  wrapOnAtom(next);
  saveWrap(next);
}

function dispatchTreeFetches(fetches: TreeFetch[]): void {
  for (const f of fetches) getChat()?.listDir(f.requestId, f.path);
}

/** Dock the tree tab and (re)request the roots + expanded dirs. */
export function openFilesTab(): void {
  workbenchStore.open(filesTab());
  const { state, fetches } = openFileTree(fileTreeAtom());
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
}

/** Reveal a directory in the tree (subagent row menu, file:// directory
 *  links): open/focus the tree tab, expand every ancestor + the dir
 *  (revealDir), dispatch the minted fetches through the SAME listDir path
 *  as a hand-opened tree, and arm the reveal scroll.
 *  Confinement is the server's (handlers-files resolveSafe): a run dir
 *  outside the roots degrades to "nothing to show", never to a lie.
 *  ensureDockVisible is the app's chat-mode un-collapse gate. */
export function revealTaskRunDir(path: string, ensureDockVisible: () => void): void {
  workbenchStore.open(filesTab());
  ensureDockVisible();
  const { state, fetches } = revealDir(fileTreeAtom(), path);
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
  // Arm the reveal scroll so the row lands in view once its listing mounts
  // (onListDirReply re-arms while the fetches are in flight).
  revealScrollPath = path;
  queueMicrotask(tryRevealScroll);
}

export function onTreeRefresh(): void {
  const { state, fetches } = openFileTree(fileTreeAtom());
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
}

export function onTreeToggleDir(path: string): void {
  const { state, fetch } = toggleDir(fileTreeAtom(), path);
  fileTreeAtom(state);
  if (fetch) getChat()?.listDir(fetch.requestId, fetch.path);
}

export function onListDirReply(requestId: number | undefined, result: ListDirResultWire): void {
  // Stale ids drop inside applyListDir (pending map); rejections ride the
  // payload's error field and render verbatim on their row -- no toast.
  fileTreeAtom(applyListDir(fileTreeAtom(), requestId, result));
  // The reply may have just mounted the row a reveal is chasing: the render
  // effect queues its patch first, so this microtask lands on fresh DOM.
  if (revealScrollPath !== null) queueMicrotask(tryRevealScroll);
}

// ── Active-file tree sync (the tree follows the active tab) ────────────────
// When the ACTIVE workbench tab becomes a different file, the tree marks
// its row, expands its ancestors lazily (revealActiveFile) and scrolls the
// row into view the moment it can mount -- riding every render and listDir
// reply until it lands. Retargeted by the next activation; dropped once no
// listing is in flight (a stale target must not yank later replies). Paths
// are user data: ATTRIBUTE iteration, never a built selector.

let lastRevealedTabId: string | null = null;
let revealScrollPath: string | null = null;

export function syncTreeToActiveTab(): void {
  const s = workbenchStore.get();
  if (s.activeId === lastRevealedTabId) return; // dirty flips and labels ride
  lastRevealedTabId = s.activeId;
  const tab = s.tabs.find((t) => t.id === s.activeId);
  if (tab?.kind === "file") {
    const { state, fetches } = revealActiveFile(fileTreeAtom(), tab.id);
    fileTreeAtom(state);
    dispatchTreeFetches(fetches);
    revealScrollPath = tab.id;
    queueMicrotask(tryRevealScroll);
    return;
  }
  if (tab?.kind === "files") {
    // The tree just came on screen with a marked file: arm the scroll so
    // "open the Files tab" lands on the file the viewer was showing.
    const marked = fileTreeAtom().activePath;
    if (marked !== null) {
      revealScrollPath = marked;
      queueMicrotask(tryRevealScroll);
    }
    return;
  }
  // No tab at all (or a placeholder): the mark and any in-flight reveal
  // scroll die with the tab that armed them.
  revealScrollPath = null;
  if (fileTreeAtom().activePath !== null) fileTreeAtom({ ...fileTreeAtom(), activePath: null });
}

function tryRevealScroll(): void {
  const path = revealScrollPath;
  if (path === null) return;
  const rows = Array.from(document.querySelectorAll(".file-tree .ft-row")) as unknown as HTMLElement[];
  const row = rows.find((r) => r.getAttribute("data-path") === path);
  if (row) {
    revealScrollPath = null;
    row.scrollIntoView?.({ block: "nearest" });
    return;
  }
  // Nothing left in flight and no row: the tree cannot show this path right
  // now (pane closed, path outside the roots) -- stop hunting, keep the mark.
  if (Object.keys(fileTreeAtom().pending).length === 0) revealScrollPath = null;
}

const baseName = (p: string): string => p.split(/[/\\]/).pop() || p;

/** Fetch a "file" tab's first page unless its entry already exists
 *  (idempotent by path). A tab whose view went missing re-requests on
 *  activation rather than staring at the pending note forever. */
function ensureFileView(path: string): void {
  const prior = fileViewsAtom();
  const { state, fetch } = openFileView(prior, path);
  fileViewsAtom(state);
  dispatchFileFetch(fetch);
  // A freshly minted image view (no prior mint for it) gets its foot probe;
  // activation of an existing entry (same mint) rides the facts it has.
  const imageV = state.views[path]?.imageV;
  if (imageV !== undefined && imageV !== prior.views[path]?.imageV) fetchImageMeta(path, imageV);
  // A CACHED ready view never gets a reply to trigger maintainEditor, so
  // activation is its "open editable" hook (zero traffic, the base mtime
  // survived the close). A fresh fetch bails on status/loading here and
  // lands through the reply instead.
  maintainEditor(path, state.views[path]);
}

export function onActivateWorkbenchTab(id: string): void {
  workbenchStore.activate(id);
  const tab = workbenchStore.get().tabs.find((t) => t.id === id);
  if (tab?.kind === "file") ensureFileView(id);
}

/** Tab close, with the editor's honest gate: a dirty buffer confirms
 *  before it dies. Closing is the ONE way an unsaved buffer leaves --
 *  activation just hides it. */
export function onCloseWorkbenchTab(id: string): void {
  const s = editorSessionsAtom()[id];
  if (s !== undefined && !confirmDiscard(s, baseName(id), (m) => confirm(m))) return;
  // dropSession owns the stale-bytes cleanup (dirty drops cache + meta; a
  // clean close keeps both for the zero-traffic reopen).
  dropSession(id);
  workbenchStore.close(id);
}

/** Tree file click: ANY row's first click opens the file's PREVIEW text tab
 *  (kind "file", id = path) and reveals the pane through the EXISTING
 *  toggle; a second click while that preview is open promotes it in place
 *  (workbenchStore.promote). An already-permanent tab just re-activates.
 *  The click path never produces mdpreview tabs -- the rendered preview is
 *  reachable only through the foot-bar eye, the row menu and the hover eye.
 *  The one-preview rule closes any OTHER file's preview first (its session
 *  with it); no discard gate is needed because a preview never holds
 *  unsaved bytes -- an edit promotes. */
export function onPreviewFilePath(path: string, ensureDockVisible: () => void): void {
  const existing = workbenchStore.get().tabs.find((t) => t.id === path);
  if (existing !== undefined) {
    if (existing.preview === true) workbenchStore.promote(path);
    else workbenchStore.activate(path);
    ensureDockVisible();
    return;
  }
  const stale = workbenchStore.get().tabs.find((t) => t.preview === true);
  if (stale !== undefined) dropSession(stale.id);
  workbenchStore.openPreview({ id: path, kind: "file", label: baseName(path), dirty: false });
  ensureDockVisible();
  ensureFileView(path);
}

/** The foot-bar eye / row-menu Preview: open the path's RENDERED tab (kind
 *  "mdpreview", id = prefix + path so it never collides with the text tab's
 *  id). The bytes ride the SAME fileViews entry the text tab holds, so a
 *  reload re-renders both; closing the tab is the normal close. */
export function onPreviewMarkdown(path: string, ensureDockVisible: () => void): void {
  workbenchStore.open({ id: mdPreviewTabId(path), kind: "mdpreview", label: baseName(path), dirty: false });
  ensureDockVisible();
  ensureFileView(path);
}

/** Open a path in the workbench (the file-link / palette funnel). The
 *  destination depends on a fact only the server holds (dir vs file), so the
 *  open's OWN readFile is the probe: no tab is minted until the reply routes.
 *  A directory reveals in the tree; a file's tab lands with its first page
 *  already applied. A CACHED view is never a directory (the swap forgets dir
 *  views), so it opens the tab immediately at zero traffic. */
export function onOpenFilePath(path: string, ensureDockVisible: () => void): void {
  if (fileViewsAtom().views[path] !== undefined) {
    workbenchStore.open({ id: path, kind: "file", label: baseName(path), dirty: false });
    ensureDockVisible();
    ensureFileView(path);
    return;
  }
  const { state, fetch } = openFileView(fileViewsAtom(), path);
  fileViewsAtom(state);
  dispatchFileFetch(fetch);
  if (fetch !== null) dirProbes.set(fetch.requestId, path);
}

/** In-flight open probes: requestId -> the path whose readFile answers
 *  "tab or tree". Dropped on the reply (both destinations) and never shared
 *  with paging/reload fetches, which only a known file can mint. */
const dirProbes = new Map<number, string>();

function dispatchFileFetch(fetch: FileFetch | null): void {
  if (!fetch) return;
  getChat()?.readFile(fetch.requestId, fetch.path, fetch.offset);
  // The stall escape: a read that never answers (wire not alive at dispatch,
  // dropped correlation) would otherwise sit at "Reading file..." forever.
  // The timer dies on the reply (onReadFileReply) or fires into the honest
  // error row with Retry; a re-attach re-dispatch re-arms it.
  const prev = readStallTimers.get(fetch.requestId);
  if (prev !== undefined) clearTimeout(prev);
  readStallTimers.set(
    fetch.requestId,
    setTimeout(() => {
      readStallTimers.delete(fetch.requestId);
      fileViewsAtom(fileViewReadStalled(fileViewsAtom(), fetch.path, fetch.requestId));
    }, READ_STALL_MS),
  );
}

/** How long a read may sit unanswered before the body offers Retry. */
export const READ_STALL_MS = 3000;
const readStallTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** Inline image bytes for the viewer's <img>: the same /download route
 *  as the tree's Download (same auth, same resolveSafe gate), ?inline=1
 *  for the image allow-list. The mint version busts the browser cache
 *  without churning the src -- and the fetch -- on every re-render. */
export function fileImageUrl(path: string, version: number): string {
  return `/download/${encodeURIComponent(path)}?token=${encodeURIComponent(getToken() ?? "")}&inline=1&v=${version}`;
}

/** <img> load failure (401, 404, undecodable bytes): honest one-liner
 *  through the viewer's own error channel; the foot bar's reload retries. */
export function onFileImageError(path: string): void {
  fileViewsAtom(fileViewImageFailed(fileViewsAtom(), path, "image could not be loaded -- reload to retry."));
}

/** Image foot facts the <img> cannot know: one HEAD on the same inline
 *  URL reads Content-Length and Last-Modified. Silent on failure -- the
 *  <img> is the honest reporter. The mint drops superseded views. */
function fetchImageMeta(path: string, version: number): void {
  fetch(fileImageUrl(path, version), { method: "HEAD" })
    .then((res) => {
      if (!res.ok) return;
      const size = Number(res.headers.get("content-length"));
      const lm = res.headers.get("last-modified");
      const mtime = lm !== null ? Date.parse(lm) : NaN;
      const patch: ImageFootInfo = {};
      if (Number.isFinite(size) && size >= 0) patch.size = size;
      if (Number.isFinite(mtime)) patch.mtime = mtime;
      if (Object.keys(patch).length > 0) {
        fileViewsAtom(fileViewImageInfo(fileViewsAtom(), path, version, patch));
      }
    })
    .catch(() => {});
}

/** The loaded <img>'s natural size is the only place the dimensions live;
 *  same numbers, same state object (no re-render for a no-op). */
export function onFileImageLoaded(path: string, w: number, h: number): void {
  const entry = fileViewsAtom().views[path];
  const version = entry?.imageV;
  if (version === undefined || (entry?.img?.w === w && entry?.img?.h === h)) return;
  fileViewsAtom(fileViewImageInfo(fileViewsAtom(), path, version, { w, h }));
}

/** Reload from disk. A dirty buffer must not vanish silently (the reload
 *  IS a discard); `discardConfirmed` is the conflict dialog's Cancel door,
 *  which already said the quiet part. */
export function onFileReload(path: string, discardConfirmed = false): void {
  const s = editorSessionsAtom()[path];
  if (s?.buffer.dirty && !discardConfirmed && !confirm(`Reload ${baseName(path)} from disk? Your unsaved changes will be lost.`)) {
    return;
  }
  dropSession(path);
  const { state, fetch } = reloadFileView(fileViewsAtom(), path);
  fileViewsAtom(state);
  dispatchFileFetch(fetch);
  const imageV = state.views[path]?.imageV;
  if (imageV !== undefined) fetchImageMeta(path, imageV); // images: the fresh mint probes fresh facts
}

export function onFileMore(path: string): void {
  const { state, fetch } = moreFileView(fileViewsAtom(), path);
  fileViewsAtom(state);
  dispatchFileFetch(fetch);
}

/** The foot bar's paint override: state only (the bytes are here); the
 *  re-render tokenizes with the chosen lang (null = the auto-guess). */
export function onFileViewLang(path: string, lang: string | null): void {
  fileViewsAtom(setFileViewLang(fileViewsAtom(), path, lang));
}

export function onReadFileReply(
  requestId: number | undefined,
  result: ReadFileResultWire,
  ensureDockVisible: () => void,
): void {
  if (requestId !== undefined) {
    const timer = readStallTimers.get(requestId);
    if (timer !== undefined) {
      clearTimeout(timer);
      readStallTimers.delete(requestId);
    }
  }
  fileViewsAtom(applyReadFile(fileViewsAtom(), requestId, result));
  // Route an open probe: the directory refusal reveals in the tree (the
  // view it minted is dropped so the next click probes again), a file's tab
  // lands now with its first page already applied.
  const probed = requestId !== undefined ? dirProbes.get(requestId) : undefined;
  if (probed !== undefined) {
    dirProbes.delete(requestId!);
    if (result.isDir === true) {
      fileViewsAtom(forgetFileViews(fileViewsAtom(), probed));
      revealTaskRunDir(probed, ensureDockVisible);
      return;
    }
    workbenchStore.open({ id: probed, kind: "file", label: baseName(probed), dirty: false });
    ensureDockVisible();
  }
  if (result.path !== undefined && result.error === undefined) {
    const prev = fileReadMeta.get(result.path);
    fileReadMeta.set(result.path, {
      // The newest page's mtime (or the last known one) is the buffer's
      // BASE; a reply that carried none (older server) leaves 0, which the
      // conflict gate honestly refuses against any real file.
      mtimeMs: result.mtimeMs ?? prev?.mtimeMs ?? 0,
      endsNL: (result.content ?? "").endsWith("\n"),
    });
    maintainEditor(result.path, fileViewsAtom().views[result.path]);
  }
}

/** Read-side maintenance for the editor seam: an editable buffer needs
 *  the WHOLE file, and the accumulation IS the fit test -- paging stops
 *  when loaded chars pass the cap (the path stays in the viewer, no
 *  further pages) or when the server says nothing more exists
 *  (truncated=false), which opens editable. Fetch stays ~2x the cap
 *  whatever the file's shape; an existing session is never rebuilt. */
function maintainEditor(path: string, entry: FileViewEntry | undefined): void {
  if (!entry || entry.status !== "ready" || entry.error !== undefined) return;
  if (imageInlineMime(path)) return; // an image's bytes belong to the <img>, never to a buffer
  const chars = contentChars(entry.lines);
  if (chars > EDIT_CHAR_CAP) return; // over the edit cap: the viewer keeps it
  if (entry.truncated) {
    const { state, fetch } = moreFileView(fileViewsAtom(), path);
    fileViewsAtom(state);
    if (fetch) getChat()?.readFile(fetch.requestId, fetch.path, fetch.offset, EDIT_PAGE_LINES);
    return;
  }
  if (editorSessionsAtom()[path]) return;
  const meta = fileReadMeta.get(path);
  const diskContent = entry.lines.join("\n") + (meta?.endsNL ? "\n" : "");
  // HOT EXIT restore: a stashed record overlays HONESTLY, never merges --
  //  * disk mtime == stashed base: the stash opens as the buffer over the
  //    disk baseline (dirty derived from the content rule), noted as
  //    "restored unsaved edits";
  //  * disk mtime != base (the agent moved the file): load the DISK text
  //    clean, keep the stash, offer the conflict pair -- OK opens the
  //    preserved text dirty ON THE STASH'S OLD BASE (first save hits the
  //    conflict gate), Cancel discards it.
  const stashed = editorStash.entryFor(path);
  if (stashed !== null) {
    if (meta !== undefined && stashed.baseMtimeMs === meta.mtimeMs) {
      const buffer = bufferFromStash(stashed.text, diskContent);
      setSession(path, { path, buffer, baseMtimeMs: meta.mtimeMs, saving: false });
      // A clean overlay (stash re-serialized equal to disk) shows no note
      // -- nothing unsaved came back, and the clean branch drops it.
      if (buffer.dirty) showOpNotice(`${baseName(path)}: restored unsaved edits`);
      return;
    }
    // The conflict pair BEFORE the load resolves: the record survives the
    // modal (a kill re-offers it next load), Cancel's clean setSession
    // clears it, and OK's dirty buffer re-arms with the OLD base -- its
    // first save hits the conflict gate against the agent's new mtime.
    const openPreserved = confirm(
      `${baseName(path)} has unsaved edits stashed from the previous session, but the file changed on disk since they were written. Open the preserved text anyway? Cancel DISCARDS the preserved edits and keeps the disk version.`,
    );
    setSession(
      path,
      openPreserved
        ? {
            path,
            buffer: bufferFromStash(stashed.text, diskContent),
            baseMtimeMs: stashed.baseMtimeMs,
            saving: false,
          }
        : { path, buffer: bufferFromContent(diskContent), baseMtimeMs: meta?.mtimeMs ?? 0, saving: false },
    );
    return;
  }
  setSession(path, {
    path,
    buffer: bufferFromContent(diskContent),
    baseMtimeMs: meta?.mtimeMs ?? 0,
    saving: false,
  });
}

/** Ctrl/Cmd+S (the editor claims the chord and calls this) and nothing
 *  else: one saveFile in flight per path, carrying the recorded BASE. */
export function requestSave(path: string): void {
  const s = editorSessionsAtom()[path];
  if (!s || s.saving || !s.buffer.dirty) return;
  const content = contentOf(s.buffer);
  const base = s.baseMtimeMs;
  const requestId = ++fileOpSeq;
  sendPathOp(requestId, (id) => getChat()?.saveFile(id, path, content, base), { kind: "save", path });
  setSession(path, { ...s, saving: true });
}

/** The editor's commit channel: buffer edits, caret moves and scroll
 *  pokes all land here; the tab dot follows buffer.dirty. A commit for a
 *  path with no session is a GHOST (the tab closed while a paint poke was
 *  queued) and must NOT resurrect the dropped session. */
export function onEditorCommit(path: string, next: EditorSession, repaint: () => void): void {
  if (editorSessionsAtom()[path] === undefined) return;
  // VIEW-ONLY poke (same session object: scroll windowing, strip
  // repaints, webfont): the map spread, the dot mirror and the stash
  // schedule all key on CONTENT -- an identical session changes none (a
  // scroll rescheduling the stash debounce was DELAYING the write).
  // Repaint for the windowed slice and stop.
  if (editorSessionsAtom()[path] === next) {
    repaint();
    return;
  }
  setSession(path, next);
}

// ── File ops (create / rename / delete / download) ──────────────────────────
// The write family's app-side half: own sequence, replies matched against
// a pending map, unknown ids dropped. One pending record per in-flight op,
// consumed by any reply -- rapid repeats never cross wires. Success
// refreshes ONLY the affected subtree and lands the promised bookkeeping
// (tab follows a rename, tabs die with a delete, parent expands on
// create). Refusals land verbatim on the shared toast -- no row state to
// render into; the transcript stays clean.

/** What a reply must do when it lands. The wire op is named by the id; the
 *  record carries only the follow-through (paths as the user asked). */
type PendingPathOp =
  | { kind: "createFile"; path: string; parent: string }
  | { kind: "createDir"; path: string; parent: string }
  | { kind: "rename"; from: string; to: string }
  | { kind: "delete"; path: string; parent: string; isDir: boolean }
  | { kind: "save"; path: string };

let fileOpSeq = 0;
const pendingPathOps = new Map<string, PendingPathOp>();

function sendPathOp(requestId: number, send: (id: number) => void, record: PendingPathOp): void {
  pendingPathOps.set(String(requestId), record);
  send(requestId);
}

/** Honest one-liner on the bottom-center toast (copy-toast chrome reused;
 *  the transcript is the wrong home for a failed click). */
function showOpNotice(text: string): void {
  showCopyToast(text);
}

/** The tree lives in absolute POSIX-ish paths (the server's join built
 *  them); parent/child arithmetic stays string-level -- it only ever feeds
 *  resolveSafe, which re-decides everything server-side. */
const parentOf = (p: string): string => {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i <= 0 ? p : p.slice(0, i);
};
const childOf = (dir: string, name: string): string =>
  `${dir.replace(/[/\\]+$/, "")}/${name}`;
const underPath = (p: string, dir: string): boolean =>
  p === dir || p.startsWith(`${dir}/`) || p.startsWith(`${dir}\\`);

/** name-entry validation (New file / New folder / Rename): non-empty, no
 *  separators (a name walks nothing; the server joins zero parents), no
 *  dot-walks. Returns the trimmed name or null (having said the why). */
function validateEntryName(raw: string | null, parent: string): string | null {
  if (raw === null) return null; // prompt cancelled
  const name = raw.trim();
  if (name === "") {
    showOpNotice("Name is empty.");
    return null;
  }
  if (name.includes("/") || name.includes("\\")) {
    showOpNotice("Name cannot contain a path separator.");
    return null;
  }
  if (name === "." || name === "..") {
    showOpNotice("Name cannot walk the tree.");
    return null;
  }
  // Overwrite check against the CACHED listing when there is one. A raced
  // create still meets the server's "already exists" -- the cache is a
  // courtesy, not an authority.
  const cached = fileTreeAtom().dirs[parent];
  if (cached && cached.status === "ok" && cached.entries.some((e) => e.name === name)) {
    showOpNotice(`already exists: ${name}`);
    return null;
  }
  return name;
}

/** Refresh ONE dir slot (subtree-only doctrine) and dispatch the minted
 *  listDir. expand=true is the create follow-through ("expand it if
 *  collapsed"). */
function refreshTreeSubtree(path: string, expand: boolean): void {
  const { state, fetch } = expand
    ? expandListedDir(fileTreeAtom(), path)
    : refreshTreeDir(fileTreeAtom(), path);
  fileTreeAtom(state);
  getChat()?.listDir(fetch.requestId, fetch.path);
}

function runFileTreeMenuAction(
  action: FileTreeMenuPlanItem["id"],
  path: string,
  kind: FileTreeRowKind,
  /** The tree menu's dock-reveal gate (only "preview" needs it; the tab menu
   *  never offers Preview, so it passes nothing). */
  ensureDockVisible?: () => void,
): void {
  switch (action) {
    case "preview":
      onPreviewMarkdown(path, ensureDockVisible ?? (() => {}));
      return;
    case "close": {
      // The path's open tabs (text and/or rendered-md), each through the
      // strip's gated close (a dirty buffer still asks before it dies).
      for (const t of workbenchStore.get().tabs) {
        if ((t.kind === "file" && t.id === path) || (t.kind === "mdpreview" && t.id === mdPreviewTabId(path))) {
          onCloseWorkbenchTab(t.id);
        }
      }
      return;
    }
    case "copyPath":
      // Absolute path on the clipboard (honest toast, copyText's fallback).
      copyRowValue(path, "Path");
      return;
    case "download": {
      // Hidden-anchor navigation to /download (the route checks the token
      // before any workspace byte); a.download names the save.
      const a = document.createElement("a");
      a.href = `/download/${encodeURIComponent(path)}?token=${encodeURIComponent(getToken() ?? "")}`;
      a.download = baseName(path);
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    case "newFile":
    case "newFolder": {
      const isFile = action === "newFile";
      const raw = prompt(isFile ? `New file in ${baseName(path)}:` : `New folder in ${baseName(path)}:`, "");
      const name = validateEntryName(raw, path);
      if (name === null) return;
      const target = childOf(path, name);
      const requestId = ++fileOpSeq;
      sendPathOp(requestId, (id) => (isFile ? getChat()?.createFile(id, target) : getChat()?.createDir(id, target)), {
        kind: isFile ? "createFile" : "createDir",
        path: target,
        parent: path,
      });
      return;
    }
    case "upload":
      treeUploadDir = path;
      if (treeUploadEl !== null) {
        treeUploadEl.value = "";
        treeUploadEl.click();
      }
      return;
    case "rename": {
      const raw = prompt(`Rename ${baseName(path)} to:`, baseName(path));
      const name = validateEntryName(raw, parentOf(path));
      if (name === null) return;
      const target = childOf(parentOf(path), name);
      if (target === path) return; // same spelling: no op, no noise
      const requestId = ++fileOpSeq;
      sendPathOp(requestId, (id) => getChat()?.renamePath(id, path, target), {
        kind: "rename",
        from: path,
        to: target,
      });
      return;
    }
    case "delete": {
      // A directory delete IS recursive (the server rm -r's it) -- the
      // confirmation is the user's only warning.
      const ok = kind === "file"
        ? confirm(`Delete ${baseName(path)}? This cannot be undone.`)
        : confirm(`Delete ${baseName(path)} and EVERYTHING inside it? The folder is removed recursively. This cannot be undone.`);
      if (!ok) return;
      // Second door: open tabs under this path with UNSAVED edits die
      // with it -- said BEFORE the op (the reply's close is then
      // unconditional; a refused close would strand a dead row).
      const sessions = editorSessionsAtom();
      const dirtyTabs = workbenchStore
        .get()
        .tabs.filter((t) => t.kind === "file" && underPath(t.id, path) && sessions[t.id]?.buffer.dirty);
      if (
        dirtyTabs.length > 0 &&
        !confirm(
          `${dirtyTabs.map((t) => t.label).join(", ")} ${dirtyTabs.length === 1 ? "has" : "have"} unsaved changes -- deleting removes the ${dirtyTabs.length === 1 ? "file" : "files"} AND those edits. Delete anyway?`,
        )
      ) {
        return;
      }
      const requestId = ++fileOpSeq;
      sendPathOp(requestId, (id) => getChat()?.deletePath(id, path), {
        kind: "delete",
        path,
        parent: parentOf(path),
        isDir: kind !== "file",
      });
      return;
    }
  }
}

// One hidden input serves every "Upload File" row; treeUploadDir holds
// the clicked dir until the pick lands (a cancel leaves it stale-innocent).
let treeUploadEl: HTMLInputElement | null = null;
let treeUploadDir: string | null = null;
export const treeUploadRef = domRef<HTMLInputElement>((el) => {
  treeUploadEl = el;
});

/** "Upload File" landing: POST the raw bytes to /upload (auth rides the
 *  header). Nothing is overwritten -- validateEntryName says a cached
 *  collision early, the server's "already exists" rides the toast verbatim.
 *  Success re-lists + expands the dir (the create follow-through). */
export async function onTreeUploadPicked(e: Event): Promise<void> {
  const input = e.currentTarget as HTMLInputElement;
  const picked = input.files?.[0];
  input.value = ""; // keep the same file re-pickable after a refusal
  const dir = treeUploadDir;
  if (picked === undefined || dir === null) return;
  const name = validateEntryName(picked.name, dir);
  if (name === null) return;
  const target = childOf(dir, name);
  try {
    const res = await fetch(`/upload/${encodeURIComponent(target)}`, {
      method: "POST",
      headers: { "x-hotdog-token": getToken() ?? "" },
      body: picked,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      showOpNotice(body?.error ?? `upload failed: ${baseName(target)} (${res.status})`);
      return;
    }
    refreshTreeSubtree(dir, true);
  } catch {
    showOpNotice(`upload failed: ${baseName(target)} -- server unreachable`);
  }
}

/** fileOpResult reply: consume the pending record, then the follow-through.
 *  saveFile's conflict refusal (conflict:true + the fresh mtime, ZERO bytes
 *  written) is the one error that is not a dead end -- it routes into the
 *  reload-vs-overwrite choice below; every other refusal is the server's
 *  honest one-liner on the toast, verbatim. */
export function onFileOpReply(
  requestId: number | undefined,
  result: FileOpResultWire,
  ensureDockVisible: () => void,
): void {
  const key = requestId !== undefined ? String(requestId) : "";
  const record = pendingPathOps.get(key);
  if (record === undefined) return; // stale / foreign / already answered
  pendingPathOps.delete(key);
  if (result.error !== undefined && !(result.conflict === true && record.kind === "save")) {
    showOpNotice(result.error); // the server's line, verbatim
    if (record.kind === "save") {
      const s = editorSessionsAtom()[record.path];
      if (s) setSession(record.path, { ...s, saving: false });
    }
    return;
  }
  switch (record.kind) {
    case "save": {
      const s = editorSessionsAtom()[record.path];
      if (!s) return; // the buffer died with its tab/reload mid-flight
      const { session, outcome } = applySaveResult(s, result);
      if (outcome.type === "saved") {
        setSession(record.path, session); // clean, dot off, base = NEW mtime
        // The disk is ahead of every cached byte (the write was a
        // content snapshot): forget the viewer cache AND the read meta, so
        // a reopen re-reads fresh bytes against a fresh mtime instead of
        // faking a conflict off stale text.
        fileViewsAtom(forgetFileViews(fileViewsAtom(), record.path));
        fileReadMeta.delete(record.path);
        return;
      }
      if (outcome.type === "error") {
        showOpNotice(outcome.error);
        setSession(record.path, session);
        return;
      }
      // Conflict -- BOTH doors named. OK = Overwrite: resend saveFile
      // with the fresh mtime the refusal carried (no reload round-trip).
      // Cancel = Reload from disk, which DISCARDS the unsaved buffer.
      setSession(record.path, session);
      const overwrite = confirm(
        `${outcome.error} Overwrite the file on disk with the editor's contents? Cancel reloads the file from disk and DISCARDS your unsaved edits.`,
      );
      if (overwrite) {
        const cur = editorSessionsAtom()[record.path];
        if (cur) setSession(record.path, { ...cur, baseMtimeMs: outcome.mtimeMs });
        requestSave(record.path);
      } else {
        dropSession(record.path);
        onFileReload(record.path, true);
      }
      return;
    }
    case "createFile":
      refreshTreeSubtree(record.parent, true);
      // The empty file opens in the workbench; the read answers honestly on
      // a zero-byte file and the editor seam opens it as an empty buffer.
      onOpenFilePath(record.path, ensureDockVisible);
      return;
    case "createDir":
      refreshTreeSubtree(record.parent, true);
      return;
    case "rename": {
      // The tree forgets the old spelling and re-lists BOTH affected dirs
      // (they differ when the rename crossed one -- still subtree-only).
      let state = forgetTreePath(fileTreeAtom(), record.from);
      const fetches: TreeFetch[] = [];
      const fromParent = parentOf(record.from);
      const toParent = parentOf(record.to);
      let r = refreshTreeDir(state, fromParent);
      state = r.state;
      fetches.push(r.fetch);
      if (toParent !== fromParent) {
        r = refreshTreeDir(state, toParent);
        state = r.state;
        fetches.push(r.fetch);
      }
      fileTreeAtom(state);
      dispatchTreeFetches(fetches);
      // Tab identity FOLLOWS the file: the tab is re-pointed in place (same
      // strip slot, new label), and the viewer entry moves with it.
      workbenchStore.retarget(record.from, record.to, baseName(record.to));
      // The rendered tab follows the same way (its id is the prefix + path).
      workbenchStore.retarget(mdPreviewTabId(record.from), mdPreviewTabId(record.to), baseName(record.to));
      fileViewsAtom(retargetFileView(fileViewsAtom(), record.from, record.to));
      // The editor session follows too (dirty text survives, the next
      // save targets the NEW path). A save in flight for the OLD spelling
      // must follow the same way: left naming record.from, its reply would
      // miss the vacated slot and leave `saving` stuck true -- silently
      // refusing every later Ctrl+S. Rewriting the record to record.to
      // lands it on the moved session, clearing the gate.
      const sessions = editorSessionsAtom();
      const moved = sessions[record.from];
      if (moved !== undefined) {
        const rest = { ...sessions };
        delete rest[record.from];
        editorSessionsAtom({ ...rest, [record.to]: { ...moved, path: record.to } });
      }
      for (const [id, pending] of pendingPathOps) {
        if (pending.kind === "save" && pending.path === record.from) {
          pendingPathOps.set(id, { ...pending, path: record.to });
        }
      }
      const meta = fileReadMeta.get(record.from);
      if (meta !== undefined) {
        fileReadMeta.delete(record.from);
        fileReadMeta.set(record.to, meta);
      }
      // The stash follows the file like the session and the meta do.
      editorStash.move(record.from, record.to);
      return;
    }
    case "delete": {
      let state = forgetTreePath(fileTreeAtom(), record.path);
      const r = refreshTreeDir(state, record.parent);
      fileTreeAtom(r.state);
      getChat()?.listDir(r.fetch.requestId, r.fetch.path);
      // Tabs the delete killed (the file, or everything under the dir):
      // the dirty ones were confirmed BEFORE the op shipped (you cannot
      // un-delete), so the close here is unconditional.
      for (const t of workbenchStore.get().tabs) {
        if (
          (t.kind === "file" && underPath(t.id, record.path)) ||
          (t.kind === "mdpreview" && underPath(mdPreviewPath(t.id), record.path))
        ) {
          dropSession(t.id);
          fileReadMeta.delete(t.id);
          workbenchStore.close(t.id);
        }
      }
      fileViewsAtom(forgetFileViews(fileViewsAtom(), record.path));
      return;
    }
  }
}

/** Tree-row menu: the rows hand over (event, path, el, kind) and the
 *  grammar comes from fileTreeMenuPlan (root/dir/file); the viewer has no
 *  menu by design. "Quote into composer" stays DEFERRED: no composer
 *  insert seam exists (the textarea is app-internal). */
export function onFilePathMenu(
  e: MouseEvent | KeyboardEvent,
  path: string,
  rowEl: HTMLElement,
  kind: FileTreeRowKind,
  ensureDockVisible: () => void,
): void {
  const { x, y } = rowMenuPoint(e, rowEl);
  // The open-tab set rides in from HERE (this module already owns the
  // store): tree.tsx stays store-free, the plan stays pure.
  const items: ContextMenuItem[] = fileTreeMenuPlan(
    kind,
    path,
    new Set(workbenchStore.get().tabs.map((t) => t.id)),
  ).map((plan) => ({
    label: plan.label,
    ...(plan.danger ? { danger: true } : {}),
    onSelect: () => {
      dismissContextMenu();
      runFileTreeMenuAction(plan.id, path, kind, ensureDockVisible);
    },
  }));
  contextMenuAtom({ x, y, items });
  armContextMenu(rowEl);
}

/** Workbench TAB menu: the tree's FILE grammar (a tab id IS the path, so
 *  rename/download/copy-path/delete are the very same ops) behind one
 *  tab-level action -- Close, which carries the editor's discard gate exactly
 *  like the strip's × button. Nothing close-others/close-all: the codebase
 *  has no such convention and an invented item is a dead end. */
export function onWorkbenchTabMenu(
  e: MouseEvent | KeyboardEvent,
  tab: WorkbenchTab,
  tabEl: HTMLElement,
): void {
  const { x, y } = rowMenuPoint(e, tabEl);
  const items: ContextMenuItem[] = [
    {
      label: "Close",
      onSelect: () => {
        dismissContextMenu();
        onCloseWorkbenchTab(tab.id);
      },
    },
    ...fileTreeMenuPlan("file", tab.kind === "mdpreview" ? undefined : tab.id).map((plan) => ({
      label: plan.label,
      ...(plan.danger ? { danger: true } : {}),
      onSelect: () => {
        dismissContextMenu();
        runFileTreeMenuAction(plan.id, tab.id, "file");
      },
    })),
  ];
  contextMenuAtom({ x, y, items });
  armContextMenu(tabEl);
}

/** The app's onSessionCreated wires this the moment the wire is alive.
 *  editorModeOrPinned is the caller's layout read (editor mode / pinned
 *  tree rail). */
export function dispatchAttachTimeFetches(editorModeOrPinned: boolean): void {
  // In-flight and UNANSWERED at reload (the wire was not alive at dispatch):
  // re-send now, same requestId -- a late first reply drops as stale. Before
  // the tab loop mints fresh ones, so the two never double-dispatch.
  const inflight = fileViewsAtom();
  for (const [id, path] of Object.entries(inflight.pending)) {
    if (inflight.views[path]?.status === "loading") {
      dispatchFileFetch({ requestId: Number(id), path, offset: inflight.views[path]!.lines.length });
    }
  }
  // Restored "file" and "mdpreview" tabs read their first page now that the
  // wire is alive: ensureFileView fetches only unseen paths, so loaded tabs
  // are a zero-traffic no-op. chat.ts drops pre-OPEN frames -- this is THE
  // attach-time dispatch point.
  for (const tab of workbenchStore.get().tabs) {
    if (tab.kind === "file") ensureFileView(tab.id);
    else if (tab.kind === "mdpreview") ensureFileView(mdPreviewPath(tab.id));
    else if (tab.kind === "files" && fileTreeAtom().roots === null) {
      // A restored tree tab on a page that has NEVER listed: activation
      // was the re-request, so run it now. A session that already listed
      // rides its cache -- no surprise re-requests on re-attach.
      onTreeRefresh();
    }
  }
  // The rail's tree open (attachOpensTree) covers what the tab loop
  // cannot see -- the caller's layout read, hence the parameter.
  if (attachOpensTree(fileTreeAtom(), editorModeOrPinned)) onTreeRefresh();
  // The restored ACTIVE file re-marks its tree row (the reveal's
  // listDirs ride the same attach-time point).
  syncTreeToActiveTab();
}
