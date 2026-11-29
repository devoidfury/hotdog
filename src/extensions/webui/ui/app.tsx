/// <reference lib="dom" />
// Wires login, chat, and sessions together. The JSX tree owns all layout;
// atoms hold view state and a single render() re-renders on change. The
// message list container is handed to the imperative renderer via ref.

import { mount, type JsxChild, type Mounted, type Ref, type DomNode } from "@utils/jsx";
import {
  IconBan,
  IconCheck,
  IconCopy,
  IconGear,
  IconModeSwap,
  IconPalette,
  IconShield,
  IconShieldCheck,
  IconThinking,
  IconWorkbench,
} from "./icons.tsx";
import { reactiveState, effect, shortId, copyText, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, LOGS_DEFAULT_HEIGHT, LOGS_MIN_HEIGHT, LOGS_MAX_HEIGHT, LOGS_VIEWPORT_RESERVE, WORKBENCH_MIN_WIDTH, WORKBENCH_MAX_WIDTH, WORKBENCH_DEFAULT_WIDTH, WORKBENCH_TREE_PIN_MIN_WIDTH, WORKBENCH_VIEWER_MIN_WIDTH, CHAT_DOCK_MIN_WIDTH, EDITOR_DOCK_DEFAULT_WIDTH, EDITOR_DOCK_MIN_WIDTH, EDITOR_DOCK_MAX_WIDTH, TREE_COL_MIN_WIDTH, TREE_COL_MAX_WIDTH, TREE_COL_DEFAULT_WIDTH } from "./utils.ts";
import { createPanelResize, decodeCollapsed, encodeCollapsed } from "./panel-resize.ts";
import { createChat, type ChatController } from "./chat/chat.ts";
import { composerForView, ATTACHED_VIEW } from "./chat/chat-view-state.ts";
import { normalizeLogListCursor, type CompletionItem, type LogsListWindowMeta } from "./chat/chat-messages.ts";
import {
  LoginScreen,
  focusLoginInput,
  getStoredToken,
  clearStoredToken,
  consumeHandoffToken,
  loginAtoms,
} from "./login.tsx";
import { loadDraft, loadDraftCaret, clearDraft, scheduleDraftSave, flushDraftSave, cancelDraftSave, type DraftCaret } from "./composer/draft.ts";
import {
  THEME_REGISTRY,
  applyStoredTheme,
  applyThemeId,
  labelForTheme,
  loadCustomThemes,
  newThemeId,
  saveCustomThemes,
  saveThemeId,
  writeInlineTheme,
  type WebUITheme,
} from "./settings/theme-pref.ts";
import {
  ThemeEditor,
  adoptThemeDraft,
  armThemeDelete,
  cancelThemeDelete,
  closeThemeEditor,
  closeThemeNameEntry,
  initialThemeEditorState,
  openThemeEditor,
  openThemeNameEntry,
  setThemeDraftColor,
  setThemeName,
  themeDraftDirty,
  type ThemeEditorState,
} from "./settings/theme-view.tsx";
import { loadAttachments, saveAttachments, type PendingAttachment } from "./composer/attachment-store.ts";
import { Sidebar, ContextMenu, clampMenuAnchor, scrollHitIntoView, logsListNearBottom, type ContextMenuItem, type ContextMenuState, type SessionInfo, type LogInfo, type SearchState } from "./sidebar/sessions.tsx";
import { Combobox, ComboboxPopup, comboboxAtom } from "./combobox.tsx";
import {
  compareLogRowsDesc,
  imageInlineMime,
  type ConfigKeyEditWire,
  type ConfigSnapshotResultWire,
  type EditConfigListResultWire,
  type FileOpResultWire,
  type ListDirResultWire,
  type LogListCursorWire,
  type ReadFileResultWire,
  type SearchHitWire,
  type SetConfigKeyResultWire,
  type TaskInfoWire,
  type TaskControlWire,
} from "@extensions/websocket/protocol.ts";
import { chipLabel, openTargetFor } from "./sidebar/subagents.tsx";
import {
  persistWorkbenchTabs,
  seedWorkbenchStoreFromStorage,
  WorkbenchPanel,
  workbenchStore,
} from "./files/workbench.tsx";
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
} from "./files/tree.tsx";
import {
  emptyFileViews,
  openFileView,
  reloadFileView,
  moreFileView,
  applyReadFile,
  setFileViewLang,
  fileViewImageFailed,
  fileViewImageInfo,
  retargetFileView,
  forgetFileViews,
  guessLang,
  FileView,
  type FileViewEntry,
  type FileViewsState,
  type FileFetch,
  type ImageFootInfo,
} from "./files/view.tsx";
import { FileEditor, loadShowWs, saveShowWs } from "./files/editor/editor.tsx";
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
} from "./files/editor/editor-buffer.ts";
import { createEditorStash, STASH_DEBOUNCE_MS } from "./files/editor/editor-stash.ts";
import {
  SettingsViewer,
  initialSettingsPanelState,
  openSettingsPanel,
  refreshSettingsPanel,
  closeSettingsPanel,
  applySnapshotReply,
  startSettingsEdit,
  cancelSettingsEdit,
  parseEditValue,
  rejectSettingsSave,
  requestSettingsSave,
  flushSettingsSave,
  pendingDisplay,
  applySetConfigReply,
  setSettingsQuery,
  setSettingsCategory,
  startListAdd,
  cancelListAdd,
  armProviderRemove,
  cancelProviderRemove,
  requestListOp,
  applyListOpReply,
  flushListOp,
  parseListAddValue,
  rejectListAdd,
  clearProviderFocus,
  type SettingsPanelState,
  type ListOpSend,
} from "./settings/panel.tsx";
import { audioBlobToWav } from "./composer/wav.ts";

type Screen = "login" | "main";

const screenAtom = reactiveState<Screen>("login");
const sessionsAtom = reactiveState<SessionInfo[]>([]);
const logsAtom = reactiveState<LogInfo[]>([]);

// RECENT LOGS lazy window (server seam: handlers-logs.ts coldLogsPayload /
// handleLoadOlderLogs). The newest LOGS_LISTED frame attests the seam
// (hasOlder + the exclusive cursor); older pages this pane pulled ride
// below the head in arrival order, deduped by id. ONE page in flight --
// the reply's requestId settles the slot (the searchLogs doctrine), a base
// frame (reconnect, setPinned/dismiss broadcast) re-attests and frees it.
// Plain lets, not atoms: every mutation lands together with a logsAtom()
// write, and the render reads only logsAtom.
let logsOlderWindow: LogsListWindowMeta = { hasOlder: false, olderCursor: null, pinnedIds: new Set() };
let logsOlderRows: LogInfo[] = [];
let logsOlderInFlight: number | null = null;
let logsOlderReqSeq = 0;

/** Forget every held older row (auth teardown / window re-attestation from
 *  scratch). */
function resetLogsOlderState(): void {
  logsOlderWindow = { hasOlder: false, olderCursor: null, pinnedIds: new Set() };
  logsOlderRows = [];
  logsOlderInFlight = null;
}

/** The newest row the pane holds = the `since` position for a delta-cost
 *  listLogs refresh (rows strictly newer than this are exactly the ones
 *  the client cannot already have; the pinned tail copies and held pages
 *  are older by construction, and the walk order is the shared
 *  compareLogRowsDesc). Empty list -> no cursor -> chat.ts keeps the bare
 *  full-frame request. */
function heldLogsCursor(): LogListCursorWire | null {
  let newest: LogInfo | null = null;
  for (const r of logsAtom()) {
    if (newest === null || compareLogRowsDesc(r, newest) < 0) newest = r;
  }
  return newest === null ? null : { lastActivityAt: newest.lastActivityAt, id: newest.id };
}

/** The cold list's ONE merge rule (every write to logsAtom walks it): a
 *  re-shipped id REPLACES its held row in place -- the fresh copy owns it, ts
 *  included -- and a genuinely-new row enters at its compareLogRowsDesc
 *  position, never re-anchored at the head (a delta's `pinnedLogs` copy of an
 *  old pinned tail row has no business above rows newer than it). Map insertion
 *  order holds the slots, the stable sort re-derives every position from the
 *  fresh data, and the result is total DESC -- the order the targeted demote
 *  INSERT reads. The paging seam survives the re-sort because it is not an
 *  index: logsOlderRows keeps the pages and olderCursor is a value
 *  {lastActivityAt, id}, so a page still asks for rows strictly older than it. */
function mergeLogRows(held: LogInfo[], incoming: LogInfo[]): LogInfo[] {
  const byId = new Map(held.map((r) => [r.id, r]));
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort(compareLogRowsDesc);
}
const activeLogIdAtom = reactiveState<string | null>(null);
const contextMenuAtom = reactiveState<ContextMenuState | null>(null);

// The version-skew banner's dismissal. Per page-load on purpose -- a
// fresh reload re-attests the handshake and re-raises the banner if the
// daemon is still old (dismissing hides the strip, not the diagnosis).
const versionSkewDismissedAtom = reactiveState<boolean>(false);

// Screen-reader announcements for the streaming reply the transcript renders
// imperatively (audit 1.1). Kept deliberately coarse: the attached session's
// run boundaries only -- "Working" on a start, and on the end edge a string
// picked from the TERMINAL SIGNAL: "Work stopped" (local Stop pressed),
// "Run failed" (the server's error frame), "Connection lost" (dead socket),
// or "Reply complete" (a genuinely finished turn). An errored or stopped turn
// claims no completion -- the same rule message-list.ts:1130-1133 applies to
// the turn footer. Never a streamed token, never reply text (the transcript
// already exposes that; duplicating it would fight the reader). A
// role="status" aria-live region (#live-status) renders this; every on-edge
// announces "Working", so consecutive end-strings are always separated by a
// different value and always re-announced.
const liveAnnounceAtom = reactiveState<string>("");

// One-shot terminal markers so the off-edge knows WHY the run ended (the
// workingAtom(false) flip itself does not say). Armed only while a run is
// actually in flight -- an idle command error or a Stop with nothing running
// has no off-edge to consume the marker, and a stale one would mislabel the
// next real completion. Both are consumed by the single off-edge they arm.
let liveStopped = false;
let liveFailed = false;

// Sidebar full-text search (see sessions.tsx SearchPanel + the searchLogs WS
// round-trip). One atom; every handler replaces the object wholesale. `open`
// swaps the two sidebar lists for the panel. The input is uncontrolled: its
// DOM node is stable across renders (unlike the tree), so keystrokes never
// rebuild it; query mirrors into the atom for the highlight/results only.
const searchAtom = reactiveState<SearchState>({ open: false, query: "", pending: false, results: null });

// Settings viewer (settings button in the chat header): the panel state + request-id
// doctrine live in settings/panel.tsx (pure functions); every open/refresh
// re-fetches with a fresh requestId and stale replies drop by id.
const settingsAtom = reactiveState<SettingsPanelState>(initialSettingsPanelState);

// Debounce + request-id for the search round-trip. searchReqId bumps on every
// query edit (invalidating any in-flight reply) AND when a request fires, so a
// late server reply carrying an older id is dropped in onSearchResults.
const SEARCH_DEBOUNCE_MS = 250;
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
let searchReqId = 0;

function cancelSearchDebounce(): void {
  if (searchDebounce !== null) {
    clearTimeout(searchDebounce);
    searchDebounce = null;
  }
}

function openSearch(): void {
  if (searchAtom().open) return;
  searchAtom({ ...searchAtom(), open: true });
  // Focus once the panel has rendered (the atom's render microtask is already
  // queued ahead of this one, so the input element exists by the time we run).
  queueMicrotask(() => searchInputEl?.focus());
}

function closeSearch(): void {
  cancelSearchDebounce();
  searchReqId++; // drop any in-flight reply for the query we're abandoning
  searchAtom({ open: false, query: "", pending: false, results: null });
}

/**
 * The panel unmounts its input (and the hit rows), so every UI close must
 * hand focus somewhere on purpose -- <body> is not an option (audit keyboard
 * pass: Escape dropped focus). The header chip is the dialog's opener, so it
 * is the default receiver. getElementById: the chip lives inside the Sidebar
 * tree, out of this module's ref reach.
 */
function refocusSearchChip(): void {
  document.getElementById("search-btn")?.focus();
}

/** A user closing the dialog (the ✕ button or the chip toggle) lands focus
 *  back on the chip. Escape has its own path (onSearchKeydown); activation
 *  hands focus to the revealed row instead (onActivateHit). The auth-failure
 *  teardown deliberately stays on bare closeSearch. */
function closeSearchFromUi(): void {
  closeSearch();
  refocusSearchChip();
}

function sendSearch(query: string): void {
  const q = query.trim();
  if (q === "") return;
  searchReqId++;
  searchAtom({ ...searchAtom(), pending: true });
  chat?.searchLogs(q, searchReqId);
}

function onSearchQuery(text: string): void {
  cancelSearchDebounce();
  searchReqId++; // any in-flight reply is now stale
  const q = text.trim();
  if (q === "") {
    searchAtom({ ...searchAtom(), query: text, pending: false, results: null });
    return;
  }
  searchAtom({ ...searchAtom(), query: text, pending: true });
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    sendSearch(text);
  }, SEARCH_DEBOUNCE_MS);
}

function onSearchKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    closeSearch();
    // Escape leaves the dialog the way it entered: back on the chip.
    refocusSearchChip();
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    cancelSearchDebounce();
    sendSearch(searchAtom().query);
  }
}

function onActivateHit(hit: SearchHitWire): void {
  // NO hit ever attaches. A LIVE hit opens a read-only PEEK at that
  // session's history (viewLog reads the durable log by id; the socket keeps
  // its own session and the composer stays locked); a COLD hit opens the
  // same read as OBSERVING. The hit's query rides as the seek needle: the
  // peek pages the loadOlder seam until the matched message renders, then
  // scrolls it into view with a transient flash -- and if the history runs
  // out first (compacted away), the banner says so instead of quietly
  // showing the head.
  const query = searchAtom().query;
  if (hit.live) {
    chat?.peekSession(hit.logId, query);
    closeSearch();
    // Focus: the chip stands in immediately (the panel unmounts; <body> is
    // not an option), and the peek's arrival upgrades the handoff to the
    // Take over claim (see onLogViewed). If the read never lands, the chip
    // keeps the focus it was given -- Escape's own handoff.
    queueMicrotask(() => refocusSearchChip());
    return;
  }
  // A cold hit's row lives in the log list: a collapsed section has no
  // scroll box to reveal it in, so expand first (the height the user left
  // is already stored; expand just shows it).
  if (logsPanel.collapsed()) logsPanel.toggle();
  chat?.viewLog(hit.logId, query);
  closeSearch();
  // Reveal and focus the sidebar row as before (the read-only observe pane
  // has no action of its own): closing search re-mounts the lists, and the
  // hit row that was just clicked unmounted with the panel. closeSearch's
  // atom render is already queued ahead of this microtask (the openSearch
  // focus idiom), so the rows exist by the time we look. Missing row (log
  // deleted mid-click) is quiet for the scroll and falls back to the chip.
  queueMicrotask(() => {
    const row = scrollHitIntoView(document, false, hit.logId);
    if (row) row.focus();
    else refocusSearchChip();
  });
}

function onSearchResults(
  requestId: number | undefined,
  query: string,
  results: SearchHitWire[],
): void {
  if (requestId !== searchReqId) return; // stale: a newer query superseded it
  cancelSearchDebounce();
  searchAtom({ ...searchAtom(), pending: false, query, results });
}

// ── Settings viewer ─────────────────────────────────────────────────────────

// Imperative handle on the dialog root (focus-in on open, like openSearch's
// input focus). Stable ref identity so patch() never re-attaches it.
let settingsRootEl: HTMLElement | null = null;
const settingsRootRef = domRef<HTMLElement>((el) => {
  settingsRootEl = el;
});

/** Settings button pressed: open the panel and ALWAYS re-fetch a fresh
 *  snapshot (live-at-open: every open issues one configSnapshot request with a
 *  fresh requestId, no cached snapshot is ever shown). Focus moves into the
 *  dialog so Escape is caught by its keydown. */
function openSettings(): void {
  const next = openSettingsPanel(settingsAtom());
  settingsAtom(next);
  chat?.requestConfigSnapshot(next.reqId);
  queueMicrotask(() => settingsRootEl?.focus());
}

/** Escape/✕ leave the dialog the way they entered: focus back on the button
 *  (getElementById: it lives in the header tree, same contract as
 *  refocusSearchChip). The close also invalidates any in-flight reply. */
function closeSettings(): void {
  settingsAtom(closeSettingsPanel(settingsAtom()));
  document.getElementById("settings-btn")?.focus();
}

/** Refresh button: re-issue with a fresh requestId; the stale in-flight
 *  reply (if any) drops by id in onConfigSnapshot. */
function refreshSettings(): void {
  const next = refreshSettingsPanel(settingsAtom());
  settingsAtom(next);
  chat?.requestConfigSnapshot(next.reqId);
}

function onConfigSnapshot(requestId: number | undefined, snapshot: ConfigSnapshotResultWire): void {
  settingsAtom(applySnapshotReply(settingsAtom(), requestId, snapshot));
  // A fresh append asked to bring the new card into view: once the refreshed
  // snapshot is on screen, focus that card (data-name match) and consume the
  // request. Only fires on the CURRENT snapshot id (a stale reply applied
  // nothing, so focusProviderName was not freshly set by it either).
  const st = settingsAtom();
  if (st.focusProviderName !== null && requestId === st.reqId) {
    queueMicrotask(() => {
      // Iterate the data-name attribute instead of interpolating the name into
      // a CSS selector (audit finding 6): provider names are user data, and an
      // unescaped quote/bracket would throw HERE -- inside queueMicrotask, the
      // focus marker would never clear and every later snapshot would re-throw.
      const cards = (Array.from(settingsRootEl?.querySelectorAll(".settings-provider-card") ?? []) as unknown as (
        | (HTMLElement & { focus?: () => void })
        | null
      )[]);
      const card = cards.find((c) => c !== null && c.getAttribute("data-name") === st.focusProviderName);
      card?.focus?.();
      card?.scrollIntoView?.({ block: "nearest" });
      settingsAtom(clearProviderFocus(settingsAtom()));
    });
  }
}

// ── Settings editor (rows the server stamped `edit`; see settings/panel.tsx) ─

/** Find a panel container by a data-key attribute value (GENERAL, WEBUI,
 *  providers[0], a row keyPath...). ATTRIBUTE ITERATION, never a built
 *  selector: these keys are user data carrying dots/brackets/quotes, and an
 *  unescaped `[data-key="..."]` would throw inside queueMicrotask (audit
 *  finding 6 -- same idiom as the provider-card focus walk above). */
function findSettingsNodeByDataKey(containerClass: string, dataKey: string): HTMLElement | null {
  const nodes = Array.from(settingsRootEl?.querySelectorAll("." + containerClass) ?? []) as HTMLElement[];
  return nodes.find((n) => n.getAttribute("data-key") === dataKey) ?? null;
}

/** Hand focus to an element the last render just revealed (unconditional:
 *  the interaction demands it -- openSettings/provider-add precedent). */
function focusRevealed(el: HTMLElement | null): void {
  if (!el) return;
  el.focus();
  el.scrollIntoView?.({ block: "nearest" });
}

/** Return focus to a control that replaced a just-destroyed one, but ONLY
 *  when focus is stranded (body, gone, or a node the re-render detached).
 *  A click-away that landed on a live control already moved focus there --
 *  this must not steal it back. */
function refocusStranded(el: HTMLElement | null): void {
  if (!el) return;
  const active = document.activeElement as Node | null;
  if (active && active !== document.body && settingsRootEl?.contains(active)) return;
  el.focus();
}

/** Edit pressed: open the JSON container's textarea and move focus into THAT
 *  row's field (openSettings' queueMicrotask focus idiom, one level down).
 *  The reveal destroys the focused button (rows re-key on the shown value),
 *  so without this the browser drops focus to <body> and Tab restarts from
 *  the top of the document. The textarea is found INSIDE the named row --
 *  a document-wide .settings-edit-input query would hit the first editable
 *  control anywhere in the pane, which is not necessarily this row's.
 *  Scalar rows have no edit mode -- their controls save immediately. */
function startSettingsEditRow(keyPath: string): void {
  settingsAtom(startSettingsEdit(settingsAtom(), keyPath));
  queueMicrotask(() => {
    const area = findSettingsNodeByDataKey("settings-row", keyPath)?.querySelector(".settings-edit-json") ?? null;
    focusRevealed(area as HTMLElement | null);
  });
}

/** Collapse the JSON reveal (Cancel button, Escape inside the textarea, or
 *  the root ladder): hand focus back to the row's Edit JSON button so the
 *  user keeps their place instead of dropping to body (the dialog's
 *  focus-return doctrine, one row deep). */
function cancelSettingsEditRow(): void {
  const keyPath = settingsAtom().editing;
  settingsAtom(cancelSettingsEdit(settingsAtom()));
  if (keyPath === null) return;
  queueMicrotask(() => {
    const btn = findSettingsNodeByDataKey("settings-row", keyPath)?.querySelector(".settings-json-open") ?? null;
    refocusStranded(btn as HTMLElement | null);
  });
}

function setSettingsQueryRow(query: string): void {
  settingsAtom(setSettingsQuery(settingsAtom(), query));
}

function setSettingsCategoryRow(category: string | null): void {
  settingsAtom(setSettingsCategory(settingsAtom(), category));
}

/** A control save: parse against the server-stamped type (a parse miss never
 *  goes to the wire; the row keeps its hint), then SEND or QUEUE. Writes
 *  serialize through one in-flight slot: a further change on a path whose
 *  save is pending updates the queued value (last-write-wins) instead of
 *  firing a parallel second save. The server revalidates every value against
 *  the schema regardless -- this parse is courtesy, not gate. */
function saveSettingsEditRow(keyPath: string, raw: string, edit: ConfigKeyEditWire): void {
  const parsed = parseEditValue(edit, raw);
  if (!parsed.ok) {
    settingsAtom(rejectSettingsSave(settingsAtom(), keyPath, parsed.error));
    return;
  }
  // The optimistic display NEVER carries a writeOnly replace or a json
  // container's bytes (pendingDisplay is "" there).
  const r = requestSettingsSave(settingsAtom(), keyPath, parsed.payload, pendingDisplay(edit, parsed.payload));
  settingsAtom(r.state);
  if (r.send) chat?.setConfigKey(r.send.reqId, keyPath, parsed.payload);
}

/** Write reply: stale ids drop in the pure state fn (the write sequence is
 *  the panel's own). ok: the row updates from the server's echo and the
 *  restart marker follows the reply's needsRestart FIELD; refusal: server
 *  text verbatim. Then the queue drains: the oldest waiting write goes out
 *  (fresh id, same sequence). */
function onSetConfigKey(requestId: number | undefined, result: SetConfigKeyResultWire): void {
  const settled = applySetConfigReply(settingsAtom(), requestId, result);
  const drained = flushSettingsSave(settled);
  settingsAtom(drained.state);
  if (drained.send) chat?.setConfigKey(drained.send.reqId, drained.send.key, drained.send.payload);
}

// ── List ops: array add / remove + provider cards (owner 2026-11-11) ────────
// The provider cards' Add / two-step Remove and every chrome'd list block's
// + / one-click x drive the additive editConfigList pair. A list op obeys the
// one-op-in-flight doctrine (requestListOp queues on a busy path). On success
// the snapshot is RE-READ (the file is the truth -- rows are never patched
// locally); on refusal the server text renders verbatim under the owning
// block's affordance.

const PROVIDERS_KEY = "providers";

/** Send a requested list op (append/remove) if the pure state decided to fire
 *  it (nothing in flight). Empty/whitespace input never reaches here as a
 *  send -- the local refusals (provider name, typed add parse) keep the wire
 *  silent. Each field rides the frame only when defined (chat.editConfigList). */
function sendListOp(send: ListOpSend | null): void {
  if (!send) return;
  chat?.editConfigList(send.reqId, send.keyPath, send.op, send.name, send.index, send.value);
}

/** Open a list block's inline add field. Providers keep their name-field
 *  idiom; every other list gets the typed field ON THE HEADER, focused via
 *  the attribute walk (a keyPath is user data full of dots/brackets -- no
 *  selector is ever built from it). */
function listAddStart(keyPath: string): void {
  settingsAtom(startListAdd(settingsAtom(), keyPath));
  queueMicrotask(() => {
    if (keyPath === PROVIDERS_KEY) {
      (settingsRootEl?.querySelector(".settings-provider-add-input") as HTMLElement | null)?.focus();
      return;
    }
    const field = findSettingsNodeByDataKey("settings-list-block", keyPath)?.querySelector(".settings-list-add-input");
    focusRevealed((field as HTMLElement | null) ?? null);
  });
}

/** Commit an open add field. Providers keep the NAME shape (their elements
 *  are objects); every other list ships the TYPED scalar parsed from the
 *  list's element stamp -- unparseable/off-kind/empty input is refused LOCALLY
 *  with honest text and zero wire traffic (the field stays open for a fix). */
function listAddCommit(keyPath: string, raw: string, edit?: ConfigKeyEditWire): void {
  if (keyPath === PROVIDERS_KEY) {
    const r = requestListOp(settingsAtom(), "append", PROVIDERS_KEY, { name: raw });
    settingsAtom(r.state);
    sendListOp(r.send);
    return;
  }
  const parsed = parseListAddValue(edit, raw);
  if (!parsed.ok) {
    settingsAtom(rejectListAdd(settingsAtom(), keyPath, parsed.error));
    return;
  }
  const r = requestListOp(settingsAtom(), "append", keyPath, { value: parsed.value });
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Cancel / Escape on an open add field (provider or generic): pure client
 *  state, zero wire traffic. Cancel destroys the focused field (the
 *  affordance re-renders as the + button), so hand focus back to the + the
 *  re-render just created -- the cancelSettingsEditRow doctrine; without it
 *  the browser drops focus to body and Tab restarts from the top.
 *  refocusStranded (not focusRevealed): a click-away that landed on a live
 *  control already moved focus; this never steals it back. */
function listAddCancel(): void {
  const keyPath = settingsAtom().addingList;
  settingsAtom(cancelListAdd(settingsAtom()));
  if (keyPath === null) return;
  queueMicrotask(() => {
    const btn =
      keyPath === PROVIDERS_KEY
        ? (settingsRootEl?.querySelector(".settings-provider-add-btn") ?? null)
        : (findSettingsNodeByDataKey("settings-list-block", keyPath)?.querySelector(".settings-list-add-btn") ?? null);
    refocusStranded(btn as HTMLElement | null);
  });
}

/** One-click x on a list ELEMENT row: the remove frame for THAT index rides
 *  immediately (the index lives IN the keyPath; duplicates address by
 *  occurrence). Whole-provider deletion is NOT this path -- the card keeps
 *  its two-step confirm below. */
function listElementRemove(elementKey: string): void {
  const r = requestListOp(settingsAtom(), "remove", elementKey);
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Arm the two-step Remove on a provider card (whole-block delete keeps its
 *  confirm -- single-click x is for list elements only). The arm REPLACES the
 *  focused Remove button with the confirm pair (positional diff, different
 *  tags), so focus would drop to body exactly like the JSON reveal did --
 *  hand it to the Confirm control the render just created. */
function providerRemoveArm(cardKey: string, _index: number, _name: string): void {
  settingsAtom(armProviderRemove(settingsAtom(), cardKey));
  queueMicrotask(() => {
    const yes = findSettingsNodeByDataKey("settings-provider-card", cardKey)?.querySelector(
      ".settings-provider-remove-yes",
    );
    focusRevealed((yes as HTMLElement | null) ?? null);
  });
}

function providerRemoveConfirm(index: number, _name: string): void {
  const r = requestListOp(settingsAtom(), "remove", `providers[${index}]`, { index });
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Disarm (Cancel button / Escape / click-away): the confirm pair is
 *  replaced by the Remove button -- return focus to it (the armed flow
 *  started there; the stranded guard keeps a click-away that landed on a
 *  live control from being stolen back). Zero wire traffic either way. */
function providerRemoveCancel(): void {
  const cardKey = settingsAtom().confirmRemoveKey;
  settingsAtom(cancelProviderRemove(settingsAtom()));
  if (cardKey === null) return;
  queueMicrotask(() => {
    const btn = findSettingsNodeByDataKey("settings-provider-card", cardKey)?.querySelector(
      ".settings-provider-remove",
    );
    refocusStranded((btn as HTMLElement | null) ?? null);
  });
}

/** editConfigList reply: stale ids drop in the pure state fn. ok folds
 *  needsRestart + (for an append) marks the new provider for focus; refusal
 *  renders verbatim. Then any queued list op drains, and a SUCCESS re-reads the
 *  snapshot so the list blocks (and the card list) reflect the file. */
function onEditConfigList(requestId: number | undefined, result: EditConfigListResultWire): void {
  const settled = applyListOpReply(settingsAtom(), requestId, result);
  const drained = flushListOp(settled);
  settingsAtom(drained.state);
  if (drained.send) sendListOp(drained.send);
  if (result.ok) {
    // Re-read: the file changed; bring the rows current (never patch locally).
    const next = refreshSettingsPanel(settingsAtom());
    settingsAtom(next);
    chat?.requestConfigSnapshot(next.reqId);
  }
}

// Subagent sidebar rows: nowAtom ticks once per second while a task is live
// so the rows' elapsed clocks refresh (running rows advance, parked and
// finished rows freeze on their own -- see formatElapsed). The section's
// collapse is a plain view setting: the same "1"/"0" codec the panel seam
// uses, persisted across reloads and logins, no resize machinery (the
// section is content-sized).
const nowAtom = reactiveState<number>(Date.now());
let taskTickTimer: ReturnType<typeof setInterval> | null = null;

const SUBAGENTS_COLLAPSED_KEY = "hotdog.subagentsCollapsed";
const subagentsCollapsedAtom = reactiveState<boolean>(false);

function restoreSubagentsCollapsed(): void {
  try {
    subagentsCollapsedAtom(decodeCollapsed(window.localStorage.getItem(SUBAGENTS_COLLAPSED_KEY)));
  } catch {}
}

function onToggleSubagents(): void {
  const next = !subagentsCollapsedAtom();
  subagentsCollapsedAtom(next);
  try {
    window.localStorage.setItem(SUBAGENTS_COLLAPSED_KEY, encodeCollapsed(next));
  } catch {}
}

function syncTaskTick(): void {
  // adoptedLive cards have no TaskEntry/feed row, so the predicate scans
  // the union the sidebar renders: task feed plus the rows' subagents boards.
  const isLive = (t: { status: string }) => t.status === "running" || t.status === "queued";
  const hasActive =
    (chat?.tasksAtom() ?? []).some(isLive)
    || sessionsAtom().some((s) => s.subagents?.some(isLive) === true)
    || logsAtom().some((l) => l.subagents?.some(isLive) === true);
  if (hasActive && taskTickTimer === null) {
    taskTickTimer = setInterval(() => nowAtom(Date.now()), 1000);
  } else if (!hasActive && taskTickTimer !== null) {
    clearInterval(taskTickTimer);
    taskTickTimer = null;
  }
}

/** The ATTACHED session is a worker row (sessionCreated kind): the pane
 *  is a subagent session view (the relay pane is gone; the session
 *  surface IS the pane). Steering rides taskFollowup (the worker's own send
 *  is refused server-side); attachments, slash commands, fork/rename/pin and
 *  profile switches are refused too, so the chrome must not offer them. */
function inSubagentView(): boolean {
  return (chat?.sessionKindAtom() ?? null) === "subagent";
}

/** The ticker row of the worker session on screen (the steer/Stop target
 *  and the header label). Evicted rows have nothing honest to steer -- the
 *  caller says so instead of dropping the text into silence. */
function viewedWorkerTask(): TaskInfoWire | null {
  const sid = chat?.sessionIdAtom() ?? null;
  if (sid === null) return null;
  return (
    chat?.tasksAtom().find((t) => t.durable !== true && t.agentSessionId === sid) ?? null
  );
}

/** The main pane shows something other than the interactive transcript
 *  (a peek at another session, a browsed cold log, or a worker-session
 *  view): file drops and the fence toggle stay inert in all of them -- the
 *  actions they trigger are refused for the pane's subject. The composer's
 *  own posture is NOT read here: it comes from composerForView(view) alone
 *  (peek/observe lock it; a worker view steers the task). */
function inBrowseView(): boolean {
  const view = chat?.sessionViewAtom() ?? null;
  if (view === null) return false;
  return view.mode !== "attached" || view.workerView;
}

// Tab-completion popup for the composer (server-driven, see C2S.COMPLETE).
interface CompletionMenu {
  options: CompletionItem[];
  /** Text before the caret that a chosen option replaces. */
  prefix: string;
  index: number;
}
const completionAtom = reactiveState<CompletionMenu | null>(null);

// Composer file attachments: base64 payloads staged client-side (Attach
// button, paste, drop), sent with the next message as C2S `send` files (see
// protocol.ts UploadFileWire). Persisted across reloads by attachment-store,
// restored when the composer mounts (same lifecycle as the draft). Size and
// vision limits are enforced server-side; rejections surface as chat errors.
const attachmentsAtom = reactiveState<PendingAttachment[]>([]);

// Bumped whenever the app stops caring about a pending completion response
// (escape, blur, edit, apply), so a late reply cannot reopen the menu;
// chat.ts separately drops stale responses by request id.
let completionToken = 0;

function dismissCompletion(): void {
  completionToken++;
  if (completionAtom()) completionAtom(null);
}

let token: string | null = null;
let chat: ChatController | null = null;
let mounted: Mounted | null = null;
let stopChatEffects: (() => void) | null = null;

// Imperative handles into the tree (useRef-style). The runtime hands out
// structural DomElement nodes; browser nodes are real element instances, so
// domRef re-types each handle for DOM API use.
function domRef<T>(set: (el: T | null) => void): Ref {
  return (el) => set(el as unknown as T | null);
}

let chatInputEl: HTMLTextAreaElement | null = null;
let messageListEl: HTMLElement | null = null;
// Composer wrapper: the mount host for the imperative jump-to-bottom button.
let inputAreaEl: HTMLElement | null = null;
let contextMenuEl: HTMLDivElement | null = null;
let fileInputEl: HTMLInputElement | null = null;
// Upload picker for the file tree's "Upload File": one hidden input serves
// every row; treeUploadDir holds the clicked dir until the pick lands
// (cancel = no change event, so a stale dir just waits for the next click).
let treeUploadEl: HTMLInputElement | null = null;
let treeUploadDir: string | null = null;

// Search input (sidebar). Uncontrolled: value lives in the DOM node, the atom
// only mirrors it for highlight/results. Stable ref identity so the node is
// never re-mounted (and focus preserved) across renders.
let searchInputEl: HTMLInputElement | null = null;
const searchInputRef = domRef<HTMLInputElement>((el) => {
  searchInputEl = el;
});

// pagehide fires reliably everywhere modern; beforeunload only as the legacy
// fallback so an unload still flushes a pending draft save.
const DRAFT_LEAVE_EVENT = "onpagehide" in window ? "pagehide" : "beforeunload";
function flushDraftOnLeave(): void {
  flushDraftSave();
}

// The workbench tab strip persists to sessionStorage, so after a reload the
// strip LOOKS restored while every unsaved editor buffer evaporated with zero
// prompt. That is the one silent-data-loss path a refresh reaches, so reuse
// the house leave event to veto it: on fire, if ANY editor session is dirty,
// preventDefault (and set returnValue for the beforeunload fallback) so the
// browser shows its own prompt. The predicate is checked on every fire -- no
// new state, and a clean editor never nags. The custom copy is not honored by
// modern browsers, so we do not fight it. REGISTERED ON beforeunload
// UNCONDITIONALLY, not DRAFT_LEAVE_EVENT: a VETO needs a cancelable event,
// and pagehide is not (its preventDefault/returnValue are no-ops in every
// modern browser -- the flush-on-pagehide idiom above stays correct because a
// flush needs no cancellation). The dom-helper window has no onpagehide, so
// the shared-constant spelling would let tests exercise a branch production
// never takes.
function guardUnsavedEditorsOnLeave(e: Event): void {
  if (!Object.values(editorSessionsAtom()).some((s) => s.buffer.dirty)) return;
  e.preventDefault();
  // beforeunload reads returnValue (a string) in addition to preventDefault.
  (e as unknown as { returnValue?: unknown }).returnValue = "";
}
window.addEventListener("beforeunload", guardUnsavedEditorsOnLeave);

// HOT EXIT: this veto is a COURTESY now -- the sessionStorage stash
// (editor-stash.ts) is the actual guarantee; the veto just guards the
// pre-stash window (keystrokes younger than the debounce) and stays honest.
// Flush the pending stash writes on the house leave event (a flush needs no
// cancellation, so DRAFT_LEAVE_EVENT is the right seam here) so even that
// window lands before the page dies.
function flushStashOnLeave(): void {
  editorStash.flush();
}
window.addEventListener(DRAFT_LEAVE_EVENT, flushStashOnLeave);

// Reload caret restore: a mid-typing refresh must not lose the caret, nor
// the composer's focus. The selection always lands with
// the draft; focus only when the persisted marker says it belonged HERE and
// nothing owns focus: an open settings dialog / search panel / context menu
// / completion popup owns it (openSettings, openSearch, armContextMenu and
// the composer's own Tab completion all focus deliberately -- the a11y batch
// rules), and so does any live activeElement. Never steal, never guess.
// Exported for the reload-restore pin (single-booter doctrine: app.test.tsx
// is the only importer; the mount ref below is the production caller).
export function restoreComposerCaret(el: HTMLTextAreaElement, caret: DraftCaret): void {
  const len = el.value.length;
  const start = Math.min(Math.max(0, caret.start), len);
  const end = Math.min(Math.max(start, caret.end), len);
  el.setSelectionRange(start, end);
  if (!caret.focused) return;
  if (settingsAtom().open || searchAtom().open || contextMenuAtom() !== null || completionAtom() !== null) return;
  const active = document.activeElement as unknown as Node | null;
  if (active && active !== document.body) return;
  el.focus();
}

/** The composer's caret + focus posture, read live for the debounced save
 *  (draft.ts runs it at fire time, in the same coalesced write as the text).
 *  A detached composer answers null: the save drops the record rather than
 *  persisting a caret that pointed at nothing. */
function composerCaret(): DraftCaret | null {
  const el = chatInputEl;
  if (!el) return null;
  const active = document.activeElement as unknown as Node | null;
  return {
    start: el.selectionStart ?? el.value.length,
    end: el.selectionEnd ?? el.value.length,
    focused: active === (el as unknown as Node),
  };
}

// Stable ref identities. Inline closures would be new every render, making
// patch() detach (null) and re-attach every ref on every render.
const chatInputRef = domRef<HTMLTextAreaElement>((el) => {
  chatInputEl = el;
  if (el) {
    // Composer mount: bring back the previous visit's draft (never clobber
    // text already in the box) and hook the unload flush to the composer's
    // own lifecycle.
    const draft = loadDraft();
    if (draft !== null && el.value === "") {
      el.value = draft;
      autoResize(el);
      // The caret/focus record hydrates with the text it belongs to (its own
      // strict decode: no record, no restore -- a wrong caret is worse than
      // none). Same detached-mount math as autoResize: selection/focus land
      // one microtask later, once the subtree is inserted.
      const caret = loadDraftCaret();
      // create() fires refs while the node is still detached, and a detached
      // textarea measures scrollHeight 0 (verified in headless Chromium), so
      // the call above pins height:"0px" -- CSS min-height then clamps it to
      // a collapsed one-liner and only the first keypress would re-measure.
      // Re-run the SAME routine one microtask later: the synchronous mount/
      // patch has inserted the subtree by then, so scrollHeight is real. The
      // identity guard skips a composer unmounted before the microtask ran.
      queueMicrotask(() => {
        if (chatInputEl !== el) return;
        autoResize(el);
        if (caret) restoreComposerCaret(el, caret);
      });
    }
    // Same reload-survival for staged attachments (never clobber live ones).
    if (attachmentsAtom().length === 0) {
      const stored = loadAttachments();
      if (stored.length > 0) {
        attachmentsAtom(stored.map((f) => ({ ...f, id: newAttachmentId() })));
      }
    }
    window.addEventListener(DRAFT_LEAVE_EVENT, flushDraftOnLeave);
    window.addEventListener("dragover", swallowFileDrop);
    window.addEventListener("drop", swallowFileDrop);
  } else {
    window.removeEventListener(DRAFT_LEAVE_EVENT, flushDraftOnLeave);
    window.removeEventListener("dragover", swallowFileDrop);
    window.removeEventListener("drop", swallowFileDrop);
  }
});
const messageListRef = domRef<HTMLElement>((el) => {
  messageListEl = el;
});
const inputAreaRef = domRef<HTMLElement>((el) => {
  inputAreaEl = el;
});
const contextMenuRef = domRef<HTMLDivElement>((el) => {
  contextMenuEl = el;
});
const fileInputRef = domRef<HTMLInputElement>((el) => {
  fileInputEl = el;
});
const treeUploadRef = domRef<HTMLInputElement>((el) => {
  treeUploadEl = el;
});

// Several atoms usually flip within one WS message (e.g. sessionInfo sets
// title, model, and models); coalesce to one render per microtask so each
// burst costs a single tree patch.
let renderQueued = false;
function render(): void {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    mounted?.render(<App />);
  });
}

// ── Auth ────────────────────────────────────────────────────────────────────

function showLogin(): void {
  screenAtom("login");
}

/** Token invalid/expired: clear storage, drop the chat, show login. */
function handleAuthFailure(): void {
  clearStoredToken();
  token = null;
  if (chat) {
    stopChatEffects?.();
    stopChatEffects = null;
    // The #message-list div outlives the chat (main-ui is only class-hidden),
    // so detach the manager's scroll listener before dropping it; otherwise
    // each login cycle stacks another listener on the same element.
    chat.messageListAtom()?.destroy();
    chat.clearTasks();
    chat.disconnect();
    chat = null;
  }
  if (taskTickTimer !== null) {
    clearInterval(taskTickTimer);
    taskTickTimer = null;
  }
  // The message-list div persists across login screens (main-ui is only
  // class-hidden), and each new chat attaches a fresh MessageListManager.
  // Clear the container so stale messages from the old chat do not pile up.
  if (messageListEl) messageListEl.innerHTML = "";
  sessionsAtom([]);
  logsAtom([]);
  resetLogsOlderState();
  activeLogIdAtom(null);
  contextMenuAtom(null);
  // Pins are server truth rehydrated from list payloads: start the next
  // login from an empty set so a dead connection can't keep stale marks.
  pinnedIdsAtom(new Set());
  // Drop any open search: the panel is chat-scoped and the socket is gone.
  closeSearch();
  // Same for the settings dialog: its snapshot belongs to the dead socket.
  settingsAtom(closeSettingsPanel(settingsAtom()));
  showLogin();
}

async function verifyToken(tokenToCheck: string): Promise<boolean> {
  try {
    const res = await fetch(`/verify`, {
      headers: { "x-hotdog-token": tokenToCheck },
    });
    if (res.status === 401) {
      handleAuthFailure();
      return false;
    }
    return true;
  } catch {
    // Network error — server might be down; proceed and let chat retry
    return true;
  }
}

// Token accepted (fresh login or stored-token auto-login): wire up the
// chat and swap screens. LoginScreen owns persistence of the token.
function activateToken(newToken: string): void {
  token = newToken;
  startChat();
  screenAtom("main");
}

// ── Log view ────────────────────────────────────────────────────────────────

function clearLogView(): void {
  activeLogIdAtom(null);
  // The named view state follows the close optimistically (same as the old
  // activeLogId mirror): the click's target is the ATTACHED session, and
  // the re-attach re-attests everything.
  chat?.clearView();
  // Remove the active-log highlight.
  chat?.listLogs(heldLogsCursor());
}

function onCloseLogView(): void {
  clearLogView();
  // Re-switching to the same session makes the server replay history. This
  // is ALSO the peek-close action: the peek never moved the socket, so
  // sessionIdAtom() is the session to return to, and the re-attach flips
  // the view state back to attached.
  const currentSessionId = chat?.sessionIdAtom();
  if (currentSessionId && chat) {
    chat.switchSession(currentSessionId);
  }
}

/** CLAIM the peeked session (the banner's explicit action): chat.takeOver()
 *  performs exactly what a normal attach does (one switchSession + the
 *  sidebar refresh), is guarded to peeking mode, and cannot double-fire
 *  while the attach is in flight. */
function onTakeOverPeek(): void {
  chat?.takeOver();
}

/** Leave the worker-session view: back to the delegating manager (the
 *  standard attach switch replays its transcript). Engine-spawned workers
 *  have no manager session (null parent) -- the honest fallback re-switches
 *  in place: a refresh of a view with nowhere to go back to. */
function onCloseSubagentView(): void {
  const currentSessionId = chat?.sessionIdAtom();
  if (!currentSessionId) return;
  chat?.switchSession(chat.sessionParentAtom() ?? currentSessionId);
}

// ── Context menus ───────────────────────────────────────────────────────────

// The row that opened the current menu: dismissContextMenu's focus-return
// target (the menu itself is keyboard-operated via roles + arrow traversal).
let contextMenuTriggerEl: HTMLElement | null = null;

function dismissContextMenu(): void {
  const trigger = contextMenuTriggerEl;
  contextMenuTriggerEl = null;
  // Focus-return (audit 1.2): the menu holds focus from the moment it opens
  // (armContextMenu), so if it is still inside the menu at teardown --
  // Escape, Enter/Space activation, or a mouse click elsewhere -- focus goes
  // back to the row that opened it (when that row still exists) instead of
  // dropping to <body>. A mousedown-outside onto a focusable control is
  // unaffected: the browser's own focus handling runs after this listener.
  if (
    trigger &&
    trigger.parentNode &&
    contextMenuEl &&
    contextMenuEl.contains(document.activeElement as unknown as Node)
  ) {
    trigger.focus();
  }
  contextMenuAtom(null);
}

/**
 * Anchor for a freshly built menu. A pointing event (the pointer
 * contextmenu, or a click on the row's visible menu button) carries client
 * coordinates; the keyboard paths (the row's Menu-key/Shift-F10 handler, and
 * the keyboard-fired contextmenu event) carry none -- anchor at the row's
 * rect, falling back to the origin when there is no layout to measure.
 */
function rowMenuPoint(e: MouseEvent | KeyboardEvent, rowEl: HTMLElement): { x: number; y: number } {
  const pointing = e.type === "contextmenu" || e.type === "click";
  const mx = pointing ? (e as MouseEvent).clientX ?? 0 : 0;
  const my = pointing ? (e as MouseEvent).clientY ?? 0 : 0;
  if (mx || my) return { x: mx, y: my };
  const r = rowEl?.getBoundingClientRect?.();
  return r ? { x: r.left + 12, y: r.bottom + 2 } : { x: 0, y: 0 };
}

/**
 * Arm a menu that was just put on the atom: remember the opening row for
 * dismissContextMenu's focus-return, and move focus to the first item once
 * the menu has rendered (openSearch's queueMicrotask idiom: the atom's
 * render microtask was queued by its setter before this one runs). Every
 * open takes focus so a keyboard-opened menu is immediately operable -- its
 * items sit at tabindex="-1", out of Tab's way by design.
 */
function armContextMenu(rowEl: HTMLElement): void {
  contextMenuTriggerEl = rowEl;
  queueMicrotask(() => {
    const el = contextMenuEl;
    const menu = contextMenuAtom();
    if (el && menu) {
      // Keep the whole box on screen (owner: menus opened near the bottom
      // rendered offscreen). position:fixed, so the rect shares the viewport
      // origin. Clamp and correct the ANCHOR ON THE ATOM, not just the
      // style: ContextMenu re-applies style from state on every coalesced
      // render, so a style-only nudge gets undone by the next payload
      // refresh -- the box jumps back offscreen (owner, 2026-11-09). The
      // style write stays for a flash-free first frame; the atom write is
      // what makes it durable.
      const r = el.getBoundingClientRect();
      const c = clampMenuAnchor(
        r.left,
        r.top,
        r.width,
        r.height,
        window.innerWidth,
        window.innerHeight,
      );
      if (c.left !== menu.x || c.top !== menu.y) {
        el.style.left = `${c.left}px`;
        el.style.top = `${c.top}px`;
        contextMenuAtom({ ...menu, x: c.left, y: c.top });
      }
    }
    contextMenuEl?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  });
}

// ── Row pins (server-persisted) ─────────────────────────────────────────────
// Pins live on the server (src/extensions/websocket/pin-store.ts) and ride
// both list payloads as a per-row `pinned` flag; pinnedIdsAtom hydrates
// from those flags (no localStorage, no client-side prune). The menu toggle
// flips the atom optimistically and sends C2S setPinned; the server's
// broadcast reconciles every tab, and a refused flip reverts on the next
// payload. Pinned rows sort above unpinned ones within their section (see
// sessions.tsx sortPinned).

const pinnedIdsAtom = reactiveState<Set<string>>(new Set());

/** Rehydrate pin marks from a list payload: the flags on the rows present
 *  win outright, so this tab's optimistic flips reconcile and other tabs'
 *  changes land. Rows absent from a payload are left alone (they belong to
 *  the other list); rows that died are dropped by the delete broadcasts. */
function applyPinnedFlags(rows: Array<{ id: string; pinned?: boolean }>): void {
  const current = pinnedIdsAtom();
  const next = new Set(current);
  for (const row of rows) {
    if (row.pinned === true) next.add(row.id);
    else next.delete(row.id);
  }
  if (next.size !== current.size || [...next].some((id) => !current.has(id))) {
    pinnedIdsAtom(next);
  }
}

/** A LOGS_LISTED frame (full or delta) ships the COMPLETE cold-pin truth
 *  (`pinnedLogs`), so a mark this frame cannot account for was unpinned
 *  (here or in another tab) -- sweep ALL marks, not just the visible rows:
 *  the row that lost its pin also left the head, and a mark left behind
 *  would badge the row the next page ships. A row's own flag counts (the
 *  head copy of an attested pin), and live ids never get swept -- their
 *  marks ride the SESSIONS payload, which may land after this frame.
 *  (The logPins push is the cheaper wholesale re-derive; this is the
 *  base/delta-frame path over a partial row set.) */
function sweepPinMarks(frameRows: LogInfo[], attestedColdPins: ReadonlySet<string>): void {
  const liveIds = new Set(sessionsAtom().map((s) => s.id));
  const attested = new Set(attestedColdPins);
  for (const r of frameRows) if (r.pinned === true) attested.add(r.id);
  const pinMarks = pinnedIdsAtom();
  const stale = [...pinMarks].filter((id) => !attested.has(id) && !liveIds.has(id));
  if (stale.length > 0) {
    const next = new Set(pinMarks);
    for (const id of stale) next.delete(id);
    pinnedIdsAtom(next);
  }
}

/** Forget a pin whose row just died (sessionDeleted / logDeleted). */
function dropPinnedId(id: string): void {
  const current = pinnedIdsAtom();
  if (!current.has(id)) return;
  const next = new Set(current);
  next.delete(id);
  pinnedIdsAtom(next);
}

function togglePinned(id: string): void {
  const pinned = !pinnedIdsAtom().has(id);
  const next = new Set(pinnedIdsAtom());
  if (pinned) next.add(id);
  else next.delete(id);
  pinnedIdsAtom(next);
  chat?.setPinned(id, pinned);
}

// ── Row menu shared actions ─────────────────────────────────────────────────

let copyToastTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Ephemeral bottom-center confirmation (#copy-toast). Deliberately NOT
 * messageList.handleSystemMessage: that appends into the transcript, and a
 * "Copied" bubble must not land in an open cold-log window (Feature B).
 */
function showCopyToast(text: string): void {
  let toast = document.getElementById("copy-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "copy-toast";
    toast.className = "copy-toast";
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add("visible");
  if (copyToastTimer) clearTimeout(copyToastTimer);
  copyToastTimer = setTimeout(() => {
    toast?.classList.remove("visible");
    copyToastTimer = null;
  }, 1800);
}

function copyRowValue(text: string, label: string): void {
  void copyText(text).then((ok) => {
    showCopyToast(ok ? `${label} copied` : "Copy failed: clipboard unavailable");
  });
}

/**
 * Raw JSONL download through the webui server's /export route. A plain
 * navigation (hidden anchor) cannot carry the x-hotdog-token header, so the
 * session token rides the query string; the route checks it with exactly the
 * /verify validation. The attachment Content-Disposition means the click
 * downloads instead of navigating.
 */
function exportSessionLog(id: string): void {
  const a = document.createElement("a");
  a.href = `/export/${encodeURIComponent(id)}?token=${encodeURIComponent(token ?? "")}`;
  a.download = `${id}.jsonl`;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Pin/Unpin toggle, one per row grammar, leading the menu. */
function pinMenuItem(id: string): ContextMenuItem {
  return {
    label: pinnedIdsAtom().has(id) ? "Unpin" : "Pin",
    onSelect: () => {
      togglePinned(id);
      dismissContextMenu();
    },
  };
}

/** Shared tail: copy id, copy path (hidden when the server omitted it), export. */
function rowMenuTail(id: string, logPath: string | undefined): ContextMenuItem[] {
  return [
    {
      label: "Copy session id",
      onSelect: () => {
        copyRowValue(id, "Session id");
        dismissContextMenu();
      },
    },
    ...(logPath
      ? [
          {
            label: "Copy log file path",
            onSelect: () => {
              copyRowValue(logPath, "Log file path");
              dismissContextMenu();
            },
          },
        ]
      : []),
    {
      label: "Export",
      onSelect: () => {
        exportSessionLog(id);
        dismissContextMenu();
      },
    },
  ];
}

function onSessionMenu(e: MouseEvent | KeyboardEvent, s: SessionInfo, rowEl: HTMLElement): void {
  const displayName = s.title || s.profile || "default";
  const isWorking = chat?.sessionWorkingMap.get(s.id) ?? false;
  const { x, y } = rowMenuPoint(e, rowEl);
  contextMenuAtom({
    x,
    y,
    items: [
      pinMenuItem(s.id),
      ...(isWorking
        ? [
            {
              label: "Stop",
              // The same availability and the same handler as the row's
              // inline Stop (which carries no confirm): the chat cancel
              // path plus the optimistic working-flag clear.
              onSelect: () => {
                onCancelSession(s.id);
                dismissContextMenu();
              },
            },
          ]
        : [
            {
              label: "Dismiss",
              // Idle rows only (working rows keep Stop above). Confirm
              // because it tears down a live agent, with honest copy: the
              // log and the pin survive; the row demotes to Recent Logs.
              onSelect: () => {
                if (
                  confirm(
                    `Dismiss session ${shortId(s.id)}? The live session closes; its log stays in Recent Logs.`,
                  )
                ) {
                  chat?.dismissSession(s.id);
                }
                dismissContextMenu();
              },
            },
          ]),
      ...rowMenuTail(s.id, s.logPath),
      {
        label: "Rename",
        onSelect: () => {
          const newName = prompt("Rename session:", displayName);
          if (newName !== null && newName.trim() !== "") {
            chat?.renameSession(s.id, newName.trim());
          }
          dismissContextMenu();
        },
      },
      {
        label: "Delete",
        danger: true,
        onSelect: () => {
          if (confirm(`Delete session ${shortId(s.id)}?`)) {
            chat?.deleteSession(s.id);
          }
          dismissContextMenu();
        },
      },
    ],
  });
  armContextMenu(rowEl);
}

function onLogMenu(e: MouseEvent | KeyboardEvent, logId: string, rowEl: HTMLElement): void {
  const logPath = logsAtom().find((l) => l.id === logId)?.logPath;
  const { x, y } = rowMenuPoint(e, rowEl);
  contextMenuAtom({
    x,
    y,
    items: [
      pinMenuItem(logId),
      {
        label: "Resume",
        // Sole resume entry since the log-row inline button went away
        // (owner 2026-11-09: the menu item is enough). Same handler the
        // button carried: loads the log as a live session, keeps its id,
        // no confirm.
        onSelect: () => {
          chat?.loadLog(logId);
          dismissContextMenu();
        },
      },
      ...rowMenuTail(logId, logPath),
      {
        label: "Delete",
        danger: true,
        onSelect: () => {
          if (confirm(`Delete log ${shortId(logId)}?`)) {
            chat?.deleteLog(logId);
          }
          dismissContextMenu();
        },
      },
    ],
  });
  armContextMenu(rowEl);
}

/** Row-press routing shared by the sidebar row and the context menu's Open
 *  (openTargetFor decides the landing): a LIVE worker row opens its
 *  SESSION through the standard attach (switchSession -- the pane is the
 *  session view, there is no second transcript surface); a SETTLED or
 *  DURABLE row opens the worker's own durable log through the existing cold
 *  log-view machinery (viewLog -> LOG_VIEWED); a row with no worker session
 *  on record has nothing honest to open (the caller hides the item). */
function openTaskRow(t: TaskInfoWire): void {
  const target = openTargetFor(t);
  if (target === null) return;
  if ("logId" in target) {
    // The app-side activeLogId rides onLogViewed, like any other
    // cold-row click.
    chat?.viewLog(target.logId);
    return;
  }
  // Browsing a cold log ends in the SAME click so the header never carries
  // both labels (and the log row drops its highlight).
  if (activeLogIdAtom() !== null) clearLogView();
  // The subagent hint: if this live-row attach fails, the pane owes the
  // honest fallback card, not a raw error bubble.
  chat?.switchSession(target.sessionId, { subagent: true });
}

/**
 * Subagent row menu (owner 2026-11-13): the SAME context-menu machinery as
 * the session/log rows (rowMenuPoint anchor, armContextMenu focus-return and
 * WAI navigation), with an action set honest for a task row -- zero dead
 * items. "Open" is exactly the row-click action; Cancel rides only while the
 * task is live (taskInterrupt refuses non-active tasks, so a settled row
 * never shows it). The manager card's own menu above it stays untouched.
 *
 * Log actions ride the SESSION idioms exactly (doctrine: a subagent's
 * transcript IS a session log):
 *  - "Copy log file path" appears iff agentLogPath rode, and "Export" iff
 *    agentSessionId rode -- the rowMenuTail "hidden when the server omitted
 *    it" precedent, item by item (taskWire emits both from the same worker
 *    id, so a queued/plan-failed task -- no agent, no log -- hides both;
 *    absent, never disabled-but-dead). Export is the EXACT existing
 *    /export/:id route keyed by that id -- token validation and sessions-dir
 *    containment are that route's own, unchanged (no new endpoint).
 *  - "Reveal run directory" appears iff runDir rode the feed (workflow
 *    spawns only; delegate tasks have no run dir, so the item is absent --
 *    absence IS the truthful treatment for an inapplicable action).
 * Matrix: queued (agent never built) hides both log items; running and every
 * settled state keep them (the log persists past settle -- Export must stay
 * reachable to triage a failure); reveal is state-agnostic, run-dir-or-absent
 * only.
 */
function onSubagentMenu(
  e: MouseEvent | KeyboardEvent,
  t: TaskInfoWire,
  rowEl: HTMLElement,
): void {
  const { x, y } = rowMenuPoint(e, rowEl);
  const live = t.status === "running" || t.status === "queued";
  // Narrow the optional fields once into consts: the spreads below build
  // closures, and a closure over `t.x` loses the truthiness narrowing.
  const workerSid = t.agentSessionId;
  const logPath = t.agentLogPath;
  const runDir = t.runDir;
  // Open routes by row kind (openTargetFor): a pre-join durable record has
  // nothing to open, so the item is HIDDEN -- the rowMenuTail
  // honest-by-construction rule.
  const openTarget = openTargetFor(t);
  contextMenuAtom({
    x,
    y,
    items: [
      ...(openTarget
        ? [
            {
              label: "Open",
              onSelect: () => {
                openTaskRow(t);
                dismissContextMenu();
              },
            },
          ]
        : []),
      {
        label: "Copy task id",
        onSelect: () => {
          copyRowValue(t.taskId, "Task id");
          dismissContextMenu();
        },
      },
      // Copy-path rides agentLogPath and Export rides agentSessionId -- the
      // rowMenuTail precedent exactly: each item is HIDDEN when the server
      // omitted its field (taskWire sends both from the same id, so in
      // practice they appear together). The copy idiom's own toast refuses
      // a clipboard-less page; nothing here is ever click-and-dead.
      ...(logPath
        ? [
            {
              label: "Copy log file path",
              onSelect: () => {
                copyRowValue(logPath, "Log file path");
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(workerSid
        ? [
            {
              label: "Export",
              onSelect: () => {
                exportSessionLog(workerSid);
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(runDir
        ? [
            {
              label: "Reveal run directory",
              onSelect: () => {
                revealTaskRunDir(runDir);
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(live
        ? [
            {
              label: "Cancel",
              // Confirm like the retired panel's Cancel (it tears down a
              // running agent); the stop itself is the server-validated
              // taskInterrupt, and a refusal lands as a taskControl notice.
              onSelect: () => {
                if (
                  confirm(
                    `Cancel subagent ${shortId(t.taskId)}? The task agent stops and the task is marked cancelled.`,
                  )
                ) {
                  chat?.interruptTask(t.taskId);
                }
                dismissContextMenu();
              },
            },
          ]
        : []),
    ],
  });
  armContextMenu(rowEl);
}

// Close the menu on any mousedown outside it. No deferral needed: the
// mousedown that opens a menu lands before contextMenuAtom is set, and a
// right-click on another item closes the old menu and reopens via contextmenu.
document.addEventListener("mousedown", (e: MouseEvent) => {
  if (!contextMenuAtom()) return;
  if (contextMenuEl && contextMenuEl.contains(e.target as Node)) return;
  dismissContextMenu();
});

// ── Panel sizing (sidebar width + Recent Logs height) ──────────────────────
// Both panels ride one seam (panel-resize.ts): a pointerId-guarded drag that
// paints imperatively (CSS var + aria-valuenow, so a pointermove never
// re-renders the tree), viewport-aware clamps, keyboard steps, double-click
// reset, and localStorage that degrades to session-only when storage is
// blocked. The numbers live in utils.ts; the gestures live in the seam.

const SIDEBAR_WIDTH_KEY = "hotdog.sidebarWidth";
const LOGS_HEIGHT_KEY = "hotdog.logsHeight";
const LOGS_COLLAPSED_KEY = "hotdog.logsCollapsed";

const sidebarPanel = createPanelResize({
  axis: "x",
  sizeKey: SIDEBAR_WIDTH_KEY,
  defaultSize: SIDEBAR_DEFAULT_WIDTH,
  min: SIDEBAR_MIN_WIDTH,
  max: SIDEBAR_MAX_WIDTH,
  // CHAT mode: 60% of the viewport, whatever that is today; on a narrow
  // window the seam's min-wins rule still takes the wheel (below the ~334px
  // crossover the fraction falls under SIDEBAR_MIN_WIDTH and the min holds
  // the floor). EDITOR mode the rail lives INSIDE the dock block, so its
  // ceiling is the block's number minus a readable chat column: dragging the
  // rail right pushes the chat, never the block's outer edges (owner
  // ruling), and the chat keeps CHAT_DOCK_MIN_WIDTH at the worst case.
  // editorDockPanel/editorModeAtom are declared below -- the closure reads
  // them at gesture time, so the TDZ is never reached.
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
// size, this owns presence -- same "1"/"0" codec the subagents section
// persists, no resize machinery). ONE preference drives both shapes: on
// desktop the collapse class drops #sidebar out of the flex row, on mobile
// the same preference opens/closes the fixed drawer (#sidebar.open) -- so
// one click does the honest thing per viewport. The default is expanded
// everywhere, which on a phone means a first visit sees the drawer open
// once (the pref honestly says "sidebar shown"); one tap collapses it and
// the choice persists for both shapes.
const SIDEBAR_COLLAPSED_KEY = "hotdog.sidebarCollapsed";
const sidebarCollapsedAtom = reactiveState<boolean>(false);

function restoreSidebarCollapsed(): void {
  try {
    sidebarCollapsedAtom(decodeCollapsed(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)));
  } catch {}
}

function onToggleSidebar(): void {
  const next = !sidebarCollapsedAtom();
  sidebarCollapsedAtom(next);
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, encodeCollapsed(next));
  } catch {}
}

// Recent Logs: a collapsible section the user drags taller/shorter from its
// titlebar. Collapsed keeps the header and drops the list entirely, so the
// resize gestures are gated off until it expands again -- and a section that
// later expands comes back at the height the user left.
const logsCollapsedAtom = reactiveState<boolean>(false);

const logsPanel = createPanelResize({
  axis: "y",
  sizeKey: LOGS_HEIGHT_KEY,
  collapsedKey: LOGS_COLLAPSED_KEY,
  defaultSize: LOGS_DEFAULT_HEIGHT,
  min: LOGS_MIN_HEIGHT,
  max: LOGS_MAX_HEIGHT,
  // Nearly the full viewport: only the reserve (header + a readable floor of
  // live sessions above) is withheld. Degenerate viewports are still covered
  // by the seam's min-wins rule.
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

function onToggleLogs(): void {
  logsPanel.toggle(); // persists and bumps the atom; the render does the rest
}

/** The RECENT LOGS pane scrolled: the cold list is DESCENDING, so its
 *  BOTTOM edge is "older history". Near the bottom, with the seam open and
 *  no page in flight, ship the ONE loadOlderLogs request the pane may have
 *  (the correlated reply settles the slot; a refusal frees it and the next
 *  bottom edge is the retry -- no invented retry loop). A closed seam is
 *  silence: this pane has no "no more" or loading idiom, and inventing one
 *  chrome line per collapsed list is out of scope. */
function onLogsListScroll(): void {
  const el = document.getElementById("log-list");
  if (el === null || !logsListNearBottom(el)) return;
  if (logsOlderInFlight !== null) return;
  const cursor = logsOlderWindow.olderCursor;
  if (!logsOlderWindow.hasOlder || cursor === null) return;
  logsOlderReqSeq++;
  logsOlderInFlight = logsOlderReqSeq;
  chat?.loadOlderLogs(logsOlderReqSeq, cursor);
}

// ── Workbench pane (right dock) ─────────────────────────────────────────────
// The third panel on the same seam. axis x + nearEdge: the handle rides the
// panel's LEFT (near) edge, so dragging left GROWS the pane and ArrowLeft
// steps it up -- panelDragSign/panelSizeForKey flip both together.
// DEFAULT COLLAPSED: a first-run visitor never sees the pane; today's layout
// renders exactly as before until the header toggle opens it. The seam's
// collapse codec reads "no stored key" as expanded, so init() seeds the
// first visit (see hasStoredWorkbenchCollapsed there).

const WORKBENCH_WIDTH_KEY = "hotdog.workbenchWidth";
const WORKBENCH_COLLAPSED_KEY = "hotdog.workbenchCollapsed";

const workbenchCollapsedAtom = reactiveState<boolean>(true);

const workbenchPanel = createPanelResize({
  axis: "x",
  sizeKey: WORKBENCH_WIDTH_KEY,
  collapsedKey: WORKBENCH_COLLAPSED_KEY,
  defaultSize: WORKBENCH_DEFAULT_WIDTH,
  min: WORKBENCH_MIN_WIDTH,
  max: WORKBENCH_MAX_WIDTH,
  // Mirror the sidebar's pattern (a wide screen hands the pane most of its
  // width): 60% of the viewport, and on degenerate
  // viewports the seam's min-wins rule takes the wheel.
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

function onToggleWorkbench(): void {
  workbenchPanel.toggle(); // persists and bumps the atom; the render does the rest
}

/** Best-effort probe for the init() seed: a throwing or absent storage reads
 *  as "no stored choice", which lands on the default-collapsed side -- the
 *  seam doctrine's cost is the reload, and the session's toggle stays live. */
function hasStoredWorkbenchCollapsed(): boolean {
  try {
    return window.localStorage?.getItem(WORKBENCH_COLLAPSED_KEY) != null;
  } catch {
    return false;
  }
}

// ── Workspace-tree dock pin ─────────────────────────────────────────────────
// Pins the workspace tree into a fixed left column INSIDE the workbench
// (beside the tab strip + viewer -- the sessions-sidebar/chat shape
// mirrored into the dock) instead of letting it ride as the "files" tab.
// One stored "1"/"0" preference like the siblings; the layout decision is
// the panel's projection (workbench.tsx), the WIDTH decision is the gate
// below. The store never learns about any of it.

const WORKBENCH_TREE_PIN_KEY = "hotdog.workbenchTreePinned";
const workbenchTreePinnedAtom = reactiveState<boolean>(false);

function restoreWorkbenchTreePinned(): void {
  try {
    workbenchTreePinnedAtom(decodeCollapsed(window.localStorage.getItem(WORKBENCH_TREE_PIN_KEY)));
  } catch {}
}

function onToggleWorkbenchTreePin(): void {
  const next = !workbenchTreePinnedAtom();
  workbenchTreePinnedAtom(next);
  try {
    window.localStorage.setItem(WORKBENCH_TREE_PIN_KEY, encodeCollapsed(next));
  } catch {}
}

// ── Chat/Editor mode (top band) ─────────────────────────────────────────────
// One stored "1"/"0" preference (the siblings' codec) swaps what the three
// workspace slots wear. CHAT (the default): sessions sidebar, chat centered,
// workbench docked right (collapsed = absent, the pane's own doctrine).
// EDITOR: the workbench takes the workspace in its pinned shape (tree column
// + strip/viewer) and the SESSIONS RAIL + CHAT form the DOCK on its right.
// The collapse flag is shared ON PURPOSE: it always means "the right dock is
// closed", whatever the dock carries -- so the disclosure that used to hide
// the workbench hides the chat in the editor shape (its label rides the mode,
// and aria-expanded keeps honestly meaning "dock visible"). The SESSIONS
// SIDEBAR TRAVELS with the chat: it docks beside it on the far right,
// keeping its own preference and its disclosure in both shapes (the tree
// owns the slot it left). The dock is TWO numbers, not one:
// D --editor-dock-width is the BLOCK, dragged at its left border, and S
// --sidebar-width is the RAIL, dragged at the rail's right border with the
// chat absorbing the difference; the tree keeps its own seam (treeColPanel
// below) and --workbench-width goes back to being the chat-mode pane's
// number alone.
// DOM-STABLE BY DESIGN: a flip changes the editor-mode class
// on #workspace-row (CSS owns order/width -- the drawer's grammar) and the
// panel's mount flag; nothing re-parents, so the imperatively-rendered
// transcript never rebuilds, and the hidden chat hides by display, never by
// unmount. Desktop-only: below the media cap the class rules stop applying
// and the toggle hides (the overlay + drawer already own those shapes); the
// stored side waits for the next wide viewport, the tree-pin gate's doctrine.

const EDITOR_MODE_KEY = "hotdog.editorMode";
const editorModeAtom = reactiveState<boolean>(false);

function restoreEditorMode(): void {
  try {
    editorModeAtom(decodeCollapsed(window.localStorage.getItem(EDITOR_MODE_KEY)));
  } catch {}
}

function onToggleEditorMode(): void {
  const next = !editorModeAtom();
  editorModeAtom(next);
  try {
    window.localStorage.setItem(EDITOR_MODE_KEY, encodeCollapsed(next));
  } catch {}
  if (next) {
    // The editor shape's default is [tree | viewer]: a released pin would
    // land the mode on a bare viewer, so entering PINS the tree through the
    // pref's own persist path. The pin button stays live in this shape --
    // one release frees the viewer to the full workspace (focus mode) and
    // the tree rides as a tab; re-pinning docks it back. Leaving the mode
    // takes the pin back with it: one preference, two shapes, no shadow.
    if (!workbenchTreePinnedAtom()) onToggleWorkbenchTreePin();
    // Entering the mode IS a tree open, and the tree doctrine re-requests
    // on every open -- the rail must never stare at "Listing workspace..."
    // for a request nobody sent. (A boot RESTORED into the mode runs the
    // same open from the first sessionCreated, where the wire is alive.)
    onTreeRefresh();
  }
}

// The workspace tree rail's OWN width seam (axis x, far edge: the handle rides
// the column's RIGHT border, drag right grows the rail). The docked column is
// the SAME column in both shapes -- the narrow chat-mode dock and the wide
// editor pane -- so it has one number in both: --tree-col-width, its own key.
// --sidebar-width consequently belongs to the sessions rail alone in every
// shape (shadowing it would weld two visible rails to one drag). No collapse
// flag (the pin disclosure owns the column's presence), no enable gate (the
// handle mounts only while the column is docked; the seam's offsetParent guard
// covers everything else, the phone overlay included -- there the column
// stacks and CSS owns its size).
const TREE_COL_WIDTH_KEY = "hotdog.treeColWidth";

const treeColPanel = createPanelResize({
  axis: "x",
  sizeKey: TREE_COL_WIDTH_KEY,
  defaultSize: TREE_COL_DEFAULT_WIDTH,
  min: TREE_COL_MIN_WIDTH,
  max: TREE_COL_MAX_WIDTH,
  // A third of the screen at most: this rail is a list, not the show. In
  // EDITOR mode the pane is workspace-wide, so the fraction is the whole
  // story; in CHAT mode the rail lives INSIDE the dock, so the ceiling is the
  // dock's own number minus WORKBENCH_VIEWER_MIN_WIDTH -- dragging the tree
  // right can never starve the tab strip + viewer beside it. workbenchPanel is
  // declared above and its size() is read at gesture time.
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
// block's LEFT border -- the viewer<->sessions line -- so dragging LEFT
// grows the block). Owner ruling: the handle on that border sizes the WHOLE
// sessions+chat block; the handle on the sessions<->chat line is the sidebar
// seam above and sizes only the rail, with the chat absorbing the difference
// (the block's outer edges never move). The chat column is the remainder,
// calc(D - S), so this number plus --sidebar-width fully describe the dock.
// No collapse flag: the shared dock flag (#workbench-toggle) owns the block's
// presence, and no render reads D (the seam's paint is the whole story), so
// there is no width atom to sync here.
const EDITOR_DOCK_WIDTH_KEY = "hotdog.editorDockWidth";

const editorDockPanel = createPanelResize({
  axis: "x",
  sizeKey: EDITOR_DOCK_WIDTH_KEY,
  defaultSize: EDITOR_DOCK_DEFAULT_WIDTH,
  min: EDITOR_DOCK_MIN_WIDTH,
  max: EDITOR_DOCK_MAX_WIDTH,
  // The same 0.6 fraction the chat-mode docks got singly: the block now
  // carries both tenants, so the fraction lands where the old pair's total
  // did, and on a tight window the seam's min-wins rule holds the floor.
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

// The seam's width is deliberately imperative (pointermove never re-renders
// the tree), so renders get their own view of it: read live at render,
// bumped by syncWorkbenchWidth() when a gesture LANDS a size (release,
// reset, arrow step). The dock-pin gate below reads it -- below the min the
// pin releases to tab mode and the button hides, while the stored
// preference stays true and re-applies once the pane is wide again (a
// narrow pane pins nothing). On the mobile overlay the seam number is
// stale -- CSS owns the width there -- so the media query stacks the
// pinned column instead of trusting the gate; nothing squeezes either way.
const workbenchSizeAtom = reactiveState<number>(WORKBENCH_DEFAULT_WIDTH);

function syncWorkbenchWidth(): void {
  workbenchSizeAtom(workbenchPanel.size());
}

// ── Workbench file tabs (tree + read-only viewer) ───────────────────────────

// Both producers keep their state in atoms (pure ops in files/tree.tsx /
// files/view.tsx); this layer's job is (1) run the op, (2) dispatch the fetch
// it mints, (3) feed replies back through the apply op, which drops stale
// request ids. Re-request on every tree open/refresh; file tabs fetch once
// per unseen path (reopen reuses the tab and its state; Reload re-reads).
const fileTreeAtom = reactiveState<FileTreeState>(emptyFileTree());
const fileViewsAtom = reactiveState<FileViewsState>(emptyFileViews());

// ── Editor sessions (editor-core) ──────────────────────────────────────────
// One session per path whose read came back COMPLETE and within the edit
// cap; everything else (loading, binary/error, over-cap) stays in the
// read-only viewer. The pure machine (buffer, undo, dirty, save outcomes)
// is editor-buffer.ts; this layer only owns the map, the tab dot, and the
// wire. Tab switches never lose a buffer; only closes/reloads/deletes drop
// them, and those gates confirm.
const editorSessionsAtom = reactiveState<Record<string, EditorSession>>({});
const whitespaceOnAtom = reactiveState<boolean>(loadShowWs());
// HOT EXIT: sticky once the sessionStorage write ever fails (quota/blocked).
// The editor foot bar shows "stash off" -- an honest indicator, no console.
const stashQuotaAtom = reactiveState<boolean>(false);

// Storage resolves PER CALL, never cached (the workbench-tab doctrine): the
// dom-helper stubs install/tear down window.sessionStorage between tests.
function stashStorage() {
  return typeof window !== "undefined" && "sessionStorage" in window
    ? (window as unknown as { sessionStorage: Storage }).sessionStorage
    : null;
}

// The one stash store for this browser tab. Dirty buffers mirror through it
// on a trailing debounce (typing never touches storage per keystroke); a
// failed write marks the quota indicator ONCE and never throws at the
// editing/save path.
const editorStash = createEditorStash({
  storage: stashStorage,
  debounceMs: STASH_DEBOUNCE_MS,
  onQuota: () => {
    stashQuotaAtom(true);
    showOpNotice("Storage full: unsaved edits can no longer be stashed for reload.");
  },
});

// Read facts the buffer needs that FileViewEntry deliberately does NOT
// carry (the viewer's state shape stays untouched): the mtime the read
// reported (saveFile's BASE) and whether the bytes ended with \n (the
// exact-bytes save round-trip). Keyed per path; refreshed on every
// successful reply, so the newest full read always owns both.
const fileReadMeta = new Map<string, { mtimeMs: number; endsNL: boolean }>();

function setSession(path: string, next: EditorSession): void {
  editorSessionsAtom({ ...editorSessionsAtom(), [path]: next });
  // The tab dot mirrors buffer.dirty -- one writer, and the store's no-op
  // guard keeps unchanged flags from notifying.
  workbenchStore.setDirty(path, next.buffer.dirty);
  // HOT EXIT: the same single writer drives the stash. Dirty buffers mirror
  // through the debounced writer (coalesced, off the keystroke path); a
  // buffer going clean clears its record NOW, so a stale stash can never
  // outlive the save/undo that made it false. saveFile success lands here
  // (the session flips clean), which is why there is no separate clear.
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
  // The buffer dies, so its (now stale) viewer cache dies with it: a dirty
  // discard must not let a reopen show the pre-edit bytes as if nothing
  // happened. A CLEAN drop keeps cache AND meta (reopen-must-not-wipe reads
  // stay a zero-traffic no-op, and the kept mtime is the reopen's honest
  // save base).
  const entry = fileViewsAtom().views[path];
  if (entry !== undefined && cur[path]!.buffer.dirty) {
    fileViewsAtom(forgetFileViews(fileViewsAtom(), path));
    fileReadMeta.delete(path);
  }
}

/** Whitespace marks (dots/arrows/trailing) are a per-BROWSER view pref
 *  (localStorage via editor.tsx, theme-pref's guard) -- one toggle serves
 *  the editor AND the read-only fallbacks immediately, no server, no
 *  config key. */
function onToggleWhitespace(): void {
  const next = !whitespaceOnAtom();
  whitespaceOnAtom(next);
  saveShowWs(next);
}

function dispatchTreeFetches(fetches: TreeFetch[]): void {
  for (const f of fetches) chat?.listDir(f.requestId, f.path);
}

/** Zero-tabs button and any future producer: dock the tree tab, (re)request
 *  the roots + expanded dirs. */
function openFilesTab(): void {
  workbenchStore.open(filesTab());
  const { state, fetches } = openFileTree(fileTreeAtom());
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
}

/**
 * Reveal a task's workflow RUN DIR (subagent row menu): open/focus the tree
 * tab (the onOpenFilePath visibility idiom -- a reveal into a collapsed pane
 * would otherwise be invisible), expand every ancestor + the dir and select
 * it (revealDir), and dispatch the minted fetches through the SAME listDir
 * path as a hand-opened tree. Confinement is the server's (handlers-files
 * resolveSafe): a run dir outside the workspace roots answers with the
 * honest one-liner, and the roots reply prunes expansions under no root --
 * the reveal degrades to "nothing to show", never to a lie.
 */
function revealTaskRunDir(path: string): void {
  workbenchStore.open(filesTab());
  // In the editor shape the tree rail never hides (the dock flag gates the
  // CHAT), so the un-collapse belongs to chat mode only.
  if (!editorModeAtom() && workbenchCollapsedAtom()) onToggleWorkbench();
  const { state, fetches } = revealDir(fileTreeAtom(), path);
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
}

function onTreeRefresh(): void {
  const { state, fetches } = openFileTree(fileTreeAtom());
  fileTreeAtom(state);
  dispatchTreeFetches(fetches);
}

function onTreeToggleDir(path: string): void {
  const { state, fetch } = toggleDir(fileTreeAtom(), path);
  fileTreeAtom(state);
  if (fetch) chat?.listDir(fetch.requestId, fetch.path);
}

function onListDirReply(requestId: number | undefined, result: ListDirResultWire): void {
  // Stale ids drop inside applyListDir (pending map); rejections ride the
  // payload's error field and render verbatim on their row -- no toast.
  fileTreeAtom(applyListDir(fileTreeAtom(), requestId, result));
  // The reply may have just mounted the row a reveal is chasing: the render
  // effect queues its patch first, so this microtask lands on fresh DOM.
  if (revealScrollPath !== null) queueMicrotask(tryRevealScroll);
}

// ── Active-file tree sync (the tree follows the active tab) ────────────────
// When the ACTIVE workbench tab becomes a different file, the tree marks
// its row (the ft-active-file wash -- visible whenever the tree itself is,
// which is exactly "file and tree on screen together"), expands its
// ancestor chain lazily (revealActiveFile), and scrolls the row into view
// the moment it can mount. The scroll attempt rides every render and every
// listDir reply until it lands; it is retargeted by the next activation and
// dropped once no listing is still in flight (a row the tree cannot list
// never renders, and a stale target must not yank later replies). Paths are
// user data: ATTRIBUTE iteration, never a built selector (audit finding 6).

let lastRevealedTabId: string | null = null;
let revealScrollPath: string | null = null;

function syncTreeToActiveTab(): void {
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

/** Fetch a "file" tab's first page unless its entry already exists (open is
 *  idempotent by path). Also wired to tab activation: a tab whose view went
 *  missing re-requests rather than staring at the pending note forever. */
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

function onActivateWorkbenchTab(id: string): void {
  workbenchStore.activate(id);
  const tab = workbenchStore.get().tabs.find((t) => t.id === id);
  if (tab?.kind === "file") ensureFileView(id);
}

/** Tab close, with the editor's honest gate: a dirty buffer confirms
 *  before it dies (window.confirm precedent). Closing is the ONE way an
 *  unsaved buffer leaves -- activation just hides it. */
function onCloseWorkbenchTab(id: string): void {
  const s = editorSessionsAtom()[id];
  if (s !== undefined && !confirmDiscard(s, baseName(id), (m) => confirm(m))) return;
  // dropSession owns the stale-bytes cleanup (dirty drops cache + meta; a
  // clean close keeps both for the zero-traffic reopen).
  dropSession(id);
  workbenchStore.close(id);
}

/** Tree file click: open the "file" tab (id = path, so re-clicking reuses
 *  it) AND make the pane visible through the EXISTING toggle -- a tab
 *  opened while the pane is collapsed would otherwise be invisible, but the
 *  collapsed default is never fought by anything else (no auto-open on load,
 *  no auto-open on tab close). */
function onOpenFilePath(path: string): void {
  workbenchStore.open({ id: path, kind: "file", label: baseName(path), dirty: false });
  // The editor shape's viewer is the workspace center itself -- always
  // visible -- so only chat mode's collapsed pane needs the un-collapse.
  if (!editorModeAtom() && workbenchCollapsedAtom()) onToggleWorkbench();
  ensureFileView(path);
}

function dispatchFileFetch(fetch: FileFetch | null): void {
  if (fetch) chat?.readFile(fetch.requestId, fetch.path, fetch.offset);
}

/** Inline image bytes for the viewer's <img>: the SAME /download route the
 *  tree's Download item uses (same auth, same resolveSafe gate), with
 *  ?inline=1 flipping the disposition for the server's image allow-list.
 *  The version is the entry's mint (reload mints a new one), which busts
 *  the browser cache without churning the src -- and the fetch -- on every
 *  re-render. */
function fileImageUrl(path: string, version: number): string {
  return `/download/${encodeURIComponent(path)}?token=${encodeURIComponent(token ?? "")}&inline=1&v=${version}`;
}

/** <img> load failure (401, 404, undecodable bytes): honest one-liner
 *  through the viewer's own error channel; the foot bar's reload retries. */
function onFileImageError(path: string): void {
  fileViewsAtom(fileViewImageFailed(fileViewsAtom(), path, "image could not be loaded -- reload to retry."));
}

/** Image foot facts the <img> cannot know: one HEAD on the same inline URL
 *  reads Content-Length and Last-Modified (both ride the route's response).
 *  Silent on failure -- the <img> itself is the honest reporter, and a foot
 *  with two pieces beats one that lied about three. The mint drops replies
 *  for superseded views. */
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
function onFileImageLoaded(path: string, w: number, h: number): void {
  const entry = fileViewsAtom().views[path];
  const version = entry?.imageV;
  if (version === undefined || (entry?.img?.w === w && entry?.img?.h === h)) return;
  fileViewsAtom(fileViewImageInfo(fileViewsAtom(), path, version, { w, h }));
}

/** Reload from disk. A dirty buffer must not vanish silently (the reload
 *  IS a discard); `discardConfirmed` is the conflict dialog's Cancel door,
 *  which already said the quiet part. */
function onFileReload(path: string, discardConfirmed = false): void {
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

function onFileMore(path: string): void {
  const { state, fetch } = moreFileView(fileViewsAtom(), path);
  fileViewsAtom(state);
  dispatchFileFetch(fetch);
}

/** The foot bar's paint override: state only -- no wire traffic, the bytes
 *  are already here; the re-render tokenizes with the chosen lang (null is
 *  the auto-guess). See FileViewEntry.lang. */
function onFileViewLang(path: string, lang: string | null): void {
  fileViewsAtom(setFileViewLang(fileViewsAtom(), path, lang));
}

function onReadFileReply(requestId: number | undefined, result: ReadFileResultWire): void {
  fileViewsAtom(applyReadFile(fileViewsAtom(), requestId, result));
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

/** Read-side maintenance for the editor seam. An editable buffer needs the
 *  WHOLE file, and the honest way to know whether the file FITS is the
 *  accumulation itself: every page the server sends is capped, so paging
 *  stops the moment the loaded chars pass the cap (the path then stays in
 *  the viewer with the "over the edit cap" note, and NO further pages), or
 *  ends when the server says nothing more exists (truncated=false) -- a
 *  within-cap file is then fully here and opens editable. Bounded: total
 *  bytes fetched stay ~2x the cap whatever the shape of the file. An
 *  existing session (possibly dirty) is never rebuilt from a late page. */
function maintainEditor(path: string, entry: FileViewEntry | undefined): void {
  if (!entry || entry.status !== "ready" || entry.error !== undefined) return;
  if (imageInlineMime(path)) return; // an image's bytes belong to the <img>, never to a buffer
  const chars = contentChars(entry.lines);
  if (chars > EDIT_CHAR_CAP) return; // over the edit cap: the viewer keeps it
  if (entry.truncated) {
    const { state, fetch } = moreFileView(fileViewsAtom(), path);
    fileViewsAtom(state);
    if (fetch) chat?.readFile(fetch.requestId, fetch.path, fetch.offset, EDIT_PAGE_LINES);
    return;
  }
  if (editorSessionsAtom()[path]) return;
  const meta = fileReadMeta.get(path);
  const diskContent = entry.lines.join("\n") + (meta?.endsNL ? "\n" : "");
  // HOT EXIT restore: a stashed record for this path is overlaid HONESTLY,
  // never merged --
  //  * disk mtime == the stashed base: the file is exactly the bytes the
  //    preserved text was written against, so the stash opens as the buffer
  //    over the disk baseline (dirty derived from the content rule) with a
  //    "restored unsaved edits" note on the tab;
  //  * disk mtime != base (the agent moved the file underneath): load the
  //    DISK text clean, keep the stash, and offer saveFile's conflict pair --
  //    OK opens the preserved text dirty ON THE STASH'S OLD BASE (so its
  //    first save hits the normal save-conflict gate), Cancel discards the
  //    preserved edits. Same window.confirm idiom as the refusal above; no
  //    new dialog machinery.
  const stashed = editorStash.entryFor(path);
  if (stashed !== null) {
    if (meta !== undefined && stashed.baseMtimeMs === meta.mtimeMs) {
      const buffer = bufferFromStash(stashed.text, diskContent);
      setSession(path, { path, buffer, baseMtimeMs: meta.mtimeMs, saving: false });
      // A clean overlay (stash re-serialized equal to disk) shows no note --
      // nothing unsaved was brought back -- and setSession's clean branch
      // drops the now-useless record.
      if (buffer.dirty) showOpNotice(`${baseName(path)}: restored unsaved edits`);
      return;
    }
    // The conflict pair, BEFORE the load resolves: the stash record survives
    // the modal (a kill during the dialog re-offers it next load), Cancel's
    // clean setSession clears it, and OK's dirty buffer re-arms it with the
    // OLD base through the debounced mirror -- so its first save hits the
    // normal save-conflict gate against the agent's new mtime.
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
function requestSave(path: string): void {
  const s = editorSessionsAtom()[path];
  if (!s || s.saving || !s.buffer.dirty) return;
  const content = contentOf(s.buffer);
  const base = s.baseMtimeMs;
  const requestId = ++fileOpSeq;
  sendPathOp(requestId, (id) => chat?.saveFile(id, path, content, base), { kind: "save", path });
  setSession(path, { ...s, saving: true });
}

/** The editor's commit channel: buffer edits, caret moves, and scroll pokes
 *  all land here; the tab dot follows buffer.dirty (store no-op on
 *  everything but an actual flip). A commit for a path with no session is a
 *  GHOST -- the tab closed (or the editor unmounted) while a paint poke was
 *  queued, e.g. a font-settled re-measure -- and must NOT resurrect it: the
 *  session was dropped exactly because the buffer is gone. */
function onEditorCommit(path: string, next: EditorSession): void {
  if (editorSessionsAtom()[path] === undefined) return;
  // VIEW-ONLY poke: the session is the SAME object (scroll windowing, the
  // goto/find strip repaints, the webfont repaint). The map spread, the
  // tab-dot mirror and the stash schedule all key on session CONTENT --
  // an identical session changes none of them (a scroll rescheduling the
  // stash debounce was actively delaying the write). Schedule the render
  // the windowed slice needs and stop.
  if (editorSessionsAtom()[path] === next) {
    render();
    return;
  }
  setSession(path, next);
}

// ── File ops (create / rename / delete / download) ──────────────────────────
// The write family's app-side half. Correlation is the settings-editor
// idiom: an OWN sequence, replies matched against a pending map, unknown
// ids dropped. One pending record per in-flight op; the reply (success OR
// refusal) consumes it, so rapid repeats never cross wires. Success
// refreshes ONLY the affected subtree (one minted listDir, never a
// whole-tree reopen) and lands the local bookkeeping the op promises (tab
// follows a rename, tabs die with a delete, the parent expands for a
// create). Refusals surface the server's honest one-liner on the shared
// ephemeral toast -- there is no row state to render them into, and the
// transcript stays clean (the copy-toast precedent, not handleSystemMessage).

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
  // Overwrite check against the CACHED listing when the dir has one (the
  // common case -- you create next to what you can see). A raced create
  // still meets the server's "already exists"; the cache is a courtesy,
  // not an authority.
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
  chat?.listDir(fetch.requestId, fetch.path);
}

function runFileTreeMenuAction(
  action: FileTreeMenuPlanItem["id"],
  path: string,
  kind: FileTreeRowKind,
): void {
  switch (action) {
    case "copyPath":
      // Absolute path on the clipboard (the sessions "copy log file path"
      // precedent: honest toast, clipboard fallback inside copyText).
      copyRowValue(path, "Path");
      return;
    case "download": {
      // Plain navigation to the webui /download route (same hidden-anchor
      // idiom as exportSessionLog; the route checks the token before any
      // workspace byte). a.download names the save; the server's sanitized
      // Content-Disposition rides the same basename.
      const a = document.createElement("a");
      a.href = `/download/${encodeURIComponent(path)}?token=${encodeURIComponent(token ?? "")}`;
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
      sendPathOp(requestId, (id) => (isFile ? chat?.createFile(id, target) : chat?.createDir(id, target)), {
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
      sendPathOp(requestId, (id) => chat?.renamePath(id, path, target), {
        kind: "rename",
        from: path,
        to: target,
      });
      return;
    }
    case "delete": {
      // Honest copy: a directory delete IS recursive (the server rm -r's
      // it -- the confirmation is the user's only warning).
      const ok = kind === "file"
        ? confirm(`Delete ${baseName(path)}? This cannot be undone.`)
        : confirm(`Delete ${baseName(path)} and EVERYTHING inside it? The folder is removed recursively. This cannot be undone.`);
      if (!ok) return;
      // Second honest door (editor-core): open tabs under this path with
      // UNSAVED edits die with it -- said BEFORE the op, not after the
      // bytes are gone (the reply's close is then unconditional; the file
      // is already deleted, a refused close would strand a dead row).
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
      sendPathOp(requestId, (id) => chat?.deletePath(id, path), {
        kind: "delete",
        path,
        parent: parentOf(path),
        isDir: kind !== "file",
      });
      return;
    }
  }
}

/** "Upload File" landing: POST the raw bytes to /upload (auth rides the
 *  header). Nothing is overwritten -- validateEntryName says a cached
 *  collision early, the server's "already exists" rides the toast verbatim.
 *  Success re-lists + expands the dir (the create follow-through). */
async function onTreeUploadPicked(e: Event): Promise<void> {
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
      headers: { "x-hotdog-token": token ?? "" },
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
function onFileOpReply(requestId: number | undefined, result: FileOpResultWire): void {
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
        // The disk is ahead of every cached byte now (the write's content
        // was a snapshot, and edits may have landed mid-flight): forget the
        // viewer cache AND the read meta wholesale, so a reopen re-reads
        // fresh bytes against a fresh mtime instead of serving stale text
        // off a base that would fake a conflict.
        fileViewsAtom(forgetFileViews(fileViewsAtom(), record.path));
        fileReadMeta.delete(record.path);
        return;
      }
      if (outcome.type === "error") {
        showOpNotice(outcome.error);
        setSession(record.path, session);
        return;
      }
      // Conflict. The minimal honest UI is the window.confirm precedent,
      // BOTH doors named: OK = Overwrite = resend saveFile with the fresh
      // mtime the refusal carried (the server's pinned flow, no reload
      // round-trip); Cancel = Reload from disk, which DISCARDS the unsaved
      // buffer -- said out loud, no silent third door.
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
      onOpenFilePath(record.path);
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
      fileViewsAtom(retargetFileView(fileViewsAtom(), record.from, record.to));
      // The editor session follows too (dirty text survives, the dot rides
      // the retargeted tab untouched, and the next save targets the NEW
      // path). A save in flight for the OLD spelling must follow the SAME
      // way the session did: its pending record still names record.from, so
      // its reply would resolve editorSessionsAtom()[from] to the vacated
      // slot, miss, and leave `saving` stuck true on the moved session --
      // the gate then silently refuses every later Ctrl+S. Rewriting the
      // record to record.to lands the reply on the moved session, which
      // clears the gate (and a conflict there offers both doors on the NEW
      // path, the buffer's base unchanged across a pure rename).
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
      chat?.listDir(r.fetch.requestId, r.fetch.path);
      // Tabs the delete killed: the file itself, or everything under the
      // deleted dir. The dirty tabs were confirmed BEFORE the op shipped
      // (you cannot un-delete), so the close here is unconditional -- and
      // their sessions die with them.
      for (const t of workbenchStore.get().tabs) {
        if (t.kind === "file" && underPath(t.id, record.path)) {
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

/** Tree-row menu (ContextMenu idiom: the app owns the atom + focus-return,
 *  the rows hand over (event, path, el, kind); the viewer has no menu by
 *  design). The grammar comes from fileTreeMenuPlan (root/dir/file).
 *  "Quote into composer" stays DEFERRED: no composer-insert seam exists
 *  (draft.ts is persistence-only, chat.ts owns the socket, the textarea is
 *  app-internal), so wiring it here would be surgery on app.tsx's #chat-input
 *  -- see the phase notes. */
function onFilePathMenu(
  e: MouseEvent | KeyboardEvent,
  path: string,
  rowEl: HTMLElement,
  kind: FileTreeRowKind,
): void {
  const { x, y } = rowMenuPoint(e, rowEl);
  const items: ContextMenuItem[] = fileTreeMenuPlan(kind).map((plan) => ({
    label: plan.label,
    ...(plan.danger ? { danger: true } : {}),
    onSelect: () => {
      dismissContextMenu();
      runFileTreeMenuAction(plan.id, path, kind);
    },
  }));
  contextMenuAtom({ x, y, items });
  armContextMenu(rowEl);
}

// ── Chat wiring ─────────────────────────────────────────────────────────────

function startChat(): void {
  chat = createChat({
    token,
    host: window.location.host,
    getMessageListContainer: () => messageListEl,
    getJumpHost: () => inputAreaEl,
    onTaskControl: (r: TaskControlWire) => {
      // Requester-only refusal (steer/Stop). It must not pass silently: an
      // honest system line lands in the transcript that issued the action
      // (the worker-session view -- the only surface that steers).
      if (r.ok) return;
      const word = r.action === "interrupt" ? "Stop" : "Steering";
      chat?.messageListAtom()?.addSystemMessage(`${word} refused: ${r.error ?? "no reason given"}`);
    },
    onSessionCreated: ({ sessionId, replayDelta }) => {
      // A delta attach replays only the tail past the cursor, so the existing
      // transcript (its prefix) must survive the switch.
      chat!.setSession(sessionId, replayDelta === true);
      chat!.listSessions();
      chat!.listProfiles();
      clearLogView();
      // Restored "file" tabs (init's sessionStorage seed, or a login landing
      // after boot) read their first page the moment the wire is alive:
      // ensureFileView fetches only unseen paths, so loaded tabs are a
      // zero-traffic no-op. chat.ts drops pre-OPEN frames, so this is THE
      // attach-time dispatch point.
      for (const tab of workbenchStore.get().tabs) {
        if (tab.kind === "file") ensureFileView(tab.id);
        else if (tab.kind === "files" && fileTreeAtom().roots === null) {
          // A restored tree tab on a page that has NEVER listed: activation
          // was the re-request, so run the open/refresh machinery now. A
          // session that already listed rides its cache -- no surprise
          // re-requests on re-attach.
          onTreeRefresh();
        }
      }
      // The restored rail's tree open (see attachOpensTree): covers editor
      // mode and the pinned rail the tab loop above cannot see.
      if (attachOpensTree(fileTreeAtom(), editorModeAtom() || workbenchTreePinnedAtom())) onTreeRefresh();
      // The restored ACTIVE file re-marks its tree row the moment the wire
      // is alive (the reveal's listDirs ride the same attach-time point).
      syncTreeToActiveTab();
    },
    onSessionsUpdate: (sessions) => {
      // The display pointer must not move here: the socket stays attached to
      // its session while a cold log is being browsed, so a sidebar refresh
      // is never an attach. (It used to clear log view whenever any session
      // was attached -- including the refresh that entering log view itself
      // triggers -- which desynced the pointer from the transcript and made
      // the live-row click read "same session, nothing to do".) Only the
      // attach path (sessionCreated) and explicit exits leave log view.
      sessionsAtom(sessions);
      applyPinnedFlags(sessions);
    },
    onLogsUpdate: (logs, win, delta) => {
      // Both postures merge through mergeLogRows (head + pinnedLogs arrive
      // deduped from chat.ts): re-shipped ids replace in place, genuinely-new
      // rows -- head, pinnedLogs, or a delta's strictly-newer set -- enter at
      // their comparator position. Rows the frame re-ships leave the held
      // older pages (its copy owns them now) and a held row whose id is now
      // LIVE drops outright (the server lists it under SESSIONS, not here).
      const frameIds = new Set(logs.map((r) => r.id));
      const liveIds = new Set(sessionsAtom().map((s) => s.id));
      logsOlderRows = logsOlderRows.filter((r) => !frameIds.has(r.id) && !liveIds.has(r.id));
      if (delta) {
        // Delta frame (watermark-verified by chat.ts): rows strictly newer
        // than the held cursor plus the COMPLETE pinnedLogs. The pane's paging
        // seam is UNDISTURBED (delta frames ship no olderCursor/hasOlder by
        // doctrine; logsOlderWindow and the in-flight page slot stand), and
        // the merged re-sort cannot move it: the cursor is a value, not a slot.
        logsAtom(mergeLogRows(logsAtom(), logs));
        applyPinnedFlags(logs);
        sweepPinMarks(logs, win.pinnedIds);
        return;
      }
      // Full frame: the authoritative reset -- the frame's rows lead their
      // comparator places, the pages it did not re-ship ride below.
      logsAtom(mergeLogRows(logsOlderRows, logs));
      applyPinnedFlags(logs);
      sweepPinMarks(logs, win.pinnedIds);
      // The frame re-attests the seam and frees the in-flight slot (its
      // broadcast or reply may have been the very page outstanding).
      logsOlderWindow = win;
      logsOlderInFlight = null;
    },
    onLogRowAdded: (row) => {
      // Targeted demote (dismissSession): the same mergeLogRows rule -- via
      // the shipped comparator (protocol.ts compareLogRowsDesc, the one
      // definition both sides walk by) an idle session's old-ts row enters
      // mid-list at its DESC position and a stale overlapping copy rides
      // exactly once, the fresh copy winning. The pinned float above the day
      // rows stays the renderer's job (sortPinned).
      logsOlderRows = logsOlderRows.filter((r) => r.id !== row.id);
      logsAtom(mergeLogRows(logsAtom(), [row]));
      // A dismissed row KEEPS its pin (server-side truth): the fresh flag
      // re-attests the mark the client-side sessionDeleted notice dropped.
      if (row.pinned === true) applyPinnedFlags([row]);
    },
    onLogRowRemoved: (sessionId) => {
      // Row left the cold list (Continue/adoption): prune the rendered list
      // AND the held older pages. The paging seam stands untouched ON
      // PURPOSE: olderCursor is value-based ({ lastActivityAt, id }, not an
      // index), so a removed row -- even the row the cursor names, or one
      // inside the held pages -- cannot strand the walk. The next page
      // still asks for rows strictly older than the held value, and the
      // total order keeps that walk free of skips and repeats.
      logsAtom(logsAtom().filter((r) => r.id !== sessionId));
      logsOlderRows = logsOlderRows.filter((r) => r.id !== sessionId);
    },
    onLogPins: (pinnedIds) => {
      // The COMPLETE pin-store set (both sections): marks re-derive
      // wholesale, so a mark whose row sits off-screen (held page, un-paged
      // history) dies with the frame too -- the same sweep the base-frame
      // path runs, with no row payload.
      pinnedIdsAtom(new Set(pinnedIds));
    },
    onOlderLogs: (requestId, page) => {
      // Correlated reply (the searchLogs doctrine): any other id is a
      // stale frame from a superseded page request -- drop it.
      if (requestId === undefined || requestId !== logsOlderInFlight) return;
      logsOlderInFlight = null;
      const rows = page.logs;
      if (page.error !== undefined || !Array.isArray(rows)) {
        // Honest refusal: nothing appended, the seam stands, the next
        // bottom-edge scroll is the retry (no invented retry loop).
        console.warn("[app] loadOlderLogs refused:", page.error ?? "malformed reply");
        return;
      }
      const held = new Set(logsAtom().map((r) => r.id));
      const fresh = rows.filter((r) => !held.has(r.id));
      if (fresh.length > 0) {
        logsOlderRows = [...logsOlderRows, ...fresh];
        // Same merge rule as the frames: a page row lands at its comparator
        // place, which is the tail unless a pinned tail row sits older still.
        logsAtom(mergeLogRows(logsAtom(), fresh));
      }
      // The page re-attests the seam; pinnedIds keeps the base frame's
      // attestation (pages carry no pins at all).
      logsOlderWindow = {
        ...logsOlderWindow,
        hasOlder: page.hasOlder === true,
        olderCursor: normalizeLogListCursor(page.olderCursor),
      };
    },
    onLogViewed: (logId, entries) => {
      activeLogIdAtom(logId);
      // Re-render both lists so the active log is highlighted.
      chat?.listLogs(heldLogsCursor());
      chat?.listSessions();
      const messageList = chat?.messageListAtom();
      if (messageList) {
        messageList.clear();
        messageList.renderLogEntries(entries);
      }
      // A PEEK just landed: hand focus to the Take over claim, the one
      // decision the pane offers (it rides the atom flipped BEFORE this
      // callback; the search-hit path gave the chip the interim focus).
      if ((chat?.sessionViewAtom() ?? ATTACHED_VIEW).mode === "peeking") {
        queueMicrotask(() => document.getElementById("peek-takeover-btn")?.focus());
      }
    },
    onLogDeleted: (logId) => {
      dropPinnedId(logId);
      // A held older-page row for the dead log must not resurrect on the
      // next base-frame merge (the server stopped listing it; only the
      // client's page memory still has it).
      logsOlderRows = logsOlderRows.filter((r) => r.id !== logId);
      if (activeLogIdAtom() === logId) {        // The viewed log died: restore the live transcript the same way
        // closing the log view does (re-attach replays it), so a deleted
        // log's entries can never sit on screen while live events
        // un-suppress beneath them.
        onCloseLogView();
      } else {
        chat?.listLogs(heldLogsCursor());
      }
    },
    onSessionDeleted: (sessionId) => {
      dropPinnedId(sessionId);
    },
    onSearchResults,
    onConfigSnapshot,
    onSetConfigKey,
    onEditConfigList,
    onListDir: onListDirReply,
    onReadFile: onReadFileReply,
    onFileOp: onFileOpReply,
    onAuthFailure: handleAuthFailure,
    onWorkingMapChange: () => {
      // Re-poll so the sidebar's per-session working indicators refresh.
      chat?.listSessions();
    },
    onRunError: () => {
      // Arm the failure terminal only while a run is actually in flight: an
      // idle command error has no off-edge to consume the marker, and a stale
      // one would mislabel the next real completion.
      if (chat?.workingAtom()) liveFailed = true;
    },
  });

  // Re-render on any chat atom change; also refresh the sidebar when the
  // model changes, and pull profiles once connected. Streaming output must
  // NEVER land in this list: transcript frames go straight from chat.ts into
  // the MessageListManager's imperative DOM path (the viewed worker's own
  // tail included, since the collapse onto session views), so a session streaming hundreds of
  // deltas per second repaints nothing here -- the
  // sidebar rows refresh on tasksAtom (per taskUpdate) and the 1 s tick.
  stopChatEffects = effect(render, [
    chat.connectedAtom,
    chat.workingAtom,
    chat.sessionIdAtom,
    chat.modelsAtom,
    chat.currentModelAtom,
    chat.profilesAtom,
    chat.currentProfileAtom,
    chat.tasksAtom,
    chat.sessionKindAtom,
    chat.sttEnabledAtom,
    chat.toolExecAtom,
    chat.hideThinkingAtom,
    sttPhaseAtom,
  ]);
  const stopModelRefresh = chat.currentModelAtom.effect(() => {
    chat?.listSessions();
  });
  const stopProfilesRefresh = chat.connectedAtom.effect(() => {
    if (chat?.connectedAtom()) chat.listProfiles();
  });
  // Elapsed-time tick only while a task is live (idle sessions burn nothing).
  const stopTaskTick = chat.tasksAtom.effect(syncTaskTick);
  // The nested boards ride the SESSIONS/log payloads, not the task feed:
  // row arrival/settle must re-evaluate the arming.
  const stopTaskTickRows = sessionsAtom.effect(syncTaskTick);
  const stopTaskTickLogs = logsAtom.effect(syncTaskTick);
  syncTaskTick();
  // aria-live narration of the attached session's working run (audit 1.1).
  // The reactiveState primitive fires only on a real change, so every effect
  // run IS a boundary. The off-edge reads its terminal marker first (local
  // Stop, server error), then the socket truth (connectedAtom); only a turn
  // that ended by finishing while connected claims "Reply complete".
  const stopLiveAnnounce = chat.workingAtom.effect(() => {
    const w = chat?.workingAtom() ?? false;
    if (w) {
      liveAnnounceAtom("Working");
      return;
    }
    const stopped = liveStopped;
    const failed = liveFailed;
    liveStopped = false;
    liveFailed = false;
    liveAnnounceAtom(
      stopped
        ? "Work stopped"
        : failed
          ? "Run failed"
          : (chat?.connectedAtom() ?? false)
            ? "Reply complete"
            : "Connection lost",
    );
  });
  const prevStop = stopChatEffects;
  stopChatEffects = () => {
    prevStop();
    stopModelRefresh();
    stopProfilesRefresh();
    stopTaskTick();
    stopTaskTickRows();
    stopTaskTickLogs();
    stopLiveAnnounce();
  };
}

// ── Composer handlers ───────────────────────────────────────────────────────

function autoResize(el: HTMLTextAreaElement): void {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
}

function onChatSubmit(e: Event): void {
  e.preventDefault();
  const el = chatInputEl;
  if (!el) return;
  // The capability is the gate, not the disabled attribute: a read-only
  // view (peek/observe) never writes, whatever path reached the submit.
  if (!composerForView(chat?.sessionViewAtom() ?? ATTACHED_VIEW).enabled) return;
  const text = el.value.trim();
  const attachments = attachmentsAtom();
  if (!text && attachments.length === 0) return;

  // A worker-session view steers its TASK through the follow-up route:
  // the route is text-only on the wire (taskFollowup carries no files), and the worker
  // row's own send/command surface is refused server-side. With staged
  // attachments the box and the draft stay intact -- the bytes are the
  // user's until a route can carry them. No local echo: the drained steer
  // arrives once through the worker's own stream.
  if (inSubagentView()) {
    if (attachments.length > 0) {
      showCopyToast("Attachments can't ride subagent steering -- send text only");
      return;
    }
    if (!text) return;
    el.value = "";
    autoResize(el);
    cancelDraftSave();
    clearDraft();
    dismissCompletion();
    const steerTask = viewedWorkerTask();
    if (steerTask === null) {
      showCopyToast("No live task on this manager's feed for this worker session -- nothing to steer");
      return;
    }
    chat?.taskFollowup(steerTask.taskId, text);
    return;
  }

  el.value = "";
  autoResize(el);
  // Send consumes the draft: drop the pending save too, or a later unload
  // flush would resurrect text that already went out.
  cancelDraftSave();
  clearDraft();
  dismissCompletion();

  const files =
    attachments.length > 0
      ? attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data }))
      : undefined;
  if (files) {
    attachmentsAtom([]);
    persistAttachments(); // sent: a reload must not resurrect consumed files
    if (fileInputEl) fileInputEl.value = "";
  }

  if (text.startsWith("/") && !files) {
    chat?.sendSlashCommand(text);
  } else {
    // Steering-on is the webui default: every send steers. The wire shape is
    // unchanged -- chat.ts sendMessage still adds `steering: true`
    // conditionally and its parameter default stays false for other callers.
    chat?.sendMessage(text, files, true);
  }
}

// ── File uploads ────────────────────────────────────────────────────────────

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Read one File/Blob as base64 (data-URL payload with the prefix stripped). */
function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

let attachmentSeq = 0;

function newAttachmentId(): string {
  return `att-${++attachmentSeq}`;
}

/** Persist the staged set after every mutation (hydrate deliberately skips
 *  this: it restores what is already in storage). */
function persistAttachments(): void {
  saveAttachments(attachmentsAtom());
}

async function onFilesPicked(e: Event): Promise<void> {
  const input = e.currentTarget as HTMLInputElement;
  const picked = Array.from(input.files ?? []);
  input.value = ""; // Allow re-picking the same file after a removal.
  if (picked.length === 0) return;
  await stageFiles(picked);
}

/** Stage picked/pasted/dropped files as pending attachments. One shared path
 *  for all three composer gestures; size/vision limits stay server-side. */
async function stageFiles(picked: File[]): Promise<void> {
  const added: PendingAttachment[] = [];
  for (const file of picked) {
    if (file.size === 0) continue;
    try {
      added.push({
        id: newAttachmentId(),
        name: displayNameFor(file),
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        data: await readFileAsBase64(file),
      });
    } catch {
      console.warn("[upload] failed to read", file.name);
    }
  }
  if (added.length > 0) {
    attachmentsAtom([...attachmentsAtom(), ...added]);
    persistAttachments();
  }
}

/** Pasted screenshots arrive as anonymous blobs ("blob"/empty name); give
 *  them a timestamped name so the chip and the server-side label mean something. */
function displayNameFor(file: File): string {
  if (file.name && file.name !== "blob") return file.name;
  const ext = file.type.split("/")[1]?.split("+")[0] || "bin";
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return `pasted-${stamp}.${ext}`;
}

function removeAttachment(id: string): void {
  attachmentsAtom(attachmentsAtom().filter((a) => a.id !== id));
  persistAttachments();
}

// ── Paste & drag-drop into the composer ─────────────────────────────────────
// Both feed the same stageFiles pipeline as the Attach button. Plain-text
// pastes are never intercepted; a mixed text+file paste keeps both.

function hasFiles(dt: DataTransfer | null): boolean {
  return Array.from(dt?.types ?? []).includes("Files");
}

function onComposerPaste(e: ClipboardEvent): void {
  const files = Array.from(e.clipboardData?.files ?? []);
  if (files.length === 0) return; // plain text: let the browser paste it
  e.preventDefault();
  const el = e.currentTarget as HTMLTextAreaElement;
  const text = e.clipboardData?.getData("text/plain") ?? "";
  if (text) {
    // Same splice pattern as applyCompletion: insert at the caret.
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    el.setSelectionRange(start + text.length, start + text.length);
    autoResize(el);
    scheduleDraftSave(() => el.value, undefined, composerCaret);
  }
  void stageFiles(files);
}

// dragenter/dragleave fire for every node crossed while hovering the composer,
// so track depth and only clear the highlight once the pointer truly leaves.
let dragDepth = 0;

function setDragHighlight(el: EventTarget | null, on: boolean): void {
  (el as HTMLElement | null)?.classList.toggle("drag-over", on);
}

function onComposerDragenter(e: DragEvent): void {
  if (!hasFiles(e.dataTransfer) || inBrowseView()) return;
  e.preventDefault(); // without this the drop never fires on the composer
  dragDepth++;
  setDragHighlight(e.currentTarget, true);
}

function onComposerDragover(e: DragEvent): void {
  if (hasFiles(e.dataTransfer) && !inBrowseView()) e.preventDefault();
}

function onComposerDragleave(e: DragEvent): void {
  if (!hasFiles(e.dataTransfer)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDragHighlight(e.currentTarget, false);
}

function onComposerDrop(e: DragEvent): void {
  dragDepth = 0;
  setDragHighlight(e.currentTarget, false);
  if (inBrowseView()) return; // read-only browse view: ignore file drops
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (files.length === 0) return;
  e.preventDefault();
  e.stopPropagation(); // the window guard would otherwise re-handle it
  void stageFiles(files);
  chatInputEl?.focus();
}

// Escape mid-drag fires dragcancel with no dragleave: reset the depth so a
// later drag-enter starts clean.
function onComposerDragcancel(e: DragEvent): void {
  dragDepth = 0;
  setDragHighlight(e.currentTarget, false);
}

/** Dropping a file anywhere else on the page would navigate away to the blob
 *  and lose the composer draft; swallow it instead. The composer's own drop
 *  handler runs first (deeper target), so accepted drops are unaffected. */
function swallowFileDrop(e: DragEvent): void {
  if (hasFiles(e.dataTransfer)) e.preventDefault();
}

// ── Push-to-talk dictation ──────────────────────────────────────────────────
// Hold the mic button to record (MediaRecorder -> audio/webm); releasing sends
// a `transcribe` and the reply is inserted at the caret. Never auto-sends --
// the transcript always lands as editable text in the composer.

type SttPhase = "idle" | "recording" | "transcribing";
const sttPhaseAtom = reactiveState<SttPhase>("idle");

let micRecorder: MediaRecorder | null = null;
// Set when the button was released while getUserMedia permission was pending.
let micStopArmed = false;

function sttFail(message: string): void {
  console.warn("[stt]", message);
  sttPhaseAtom("idle");
  chat?.messageListAtom()?.handleSystemMessage({ content: message });
}

function insertAtCaret(text: string): void {
  const el = chatInputEl;
  if (!el) return;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  autoResize(el);
}

async function micStart(): Promise<void> {
  if (!chat || sttPhaseAtom() !== "idle") return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    sttFail("Microphone capture needs a secure context (https or localhost).");
    return;
  }
  micStopArmed = false;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    sttFail("Microphone unavailable (permission denied?).");
    return;
  }
  if (micStopArmed) {
    // Released while the permission prompt was still up; nothing to record.
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const chunks: Blob[] = [];
  const rec = new MediaRecorder(stream);
  micRecorder = rec;
  rec.ondataavailable = (e: BlobEvent) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    micRecorder = null;
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    if (blob.size === 0) {
      sttPhaseAtom("idle");
      return;
    }
    sttPhaseAtom("transcribing");
    // Backend format sniffing: whisper/llama.cpp-style endpoints reject the
    // browser's webm/opus upload; re-encode to wav, falling back to the raw
    // recording if the browser can't (transcribe then fails with the
    // backend's own error, which is more truthful than a silent drop).
    const toSend = await audioBlobToWav(blob).catch(() => blob);
    readFileAsBase64(toSend)
      .then((data) => chat!.transcribe(toSend.type, data))
      .then((text) => {
        insertAtCaret(text);
        sttPhaseAtom("idle");
      })
      .catch((err: unknown) => sttFail(err instanceof Error ? err.message : String(err)));
  };
  rec.start();
  sttPhaseAtom("recording");
}

function micStop(): void {
  if (micRecorder) micRecorder.stop();
  else micStopArmed = true; // stop as soon as the pending permission resolves
}

function onMicMousedown(e: MouseEvent): void {
  // Hold to talk: stop on mouseup wherever the pointer ended up.
  e.preventDefault();
  if (sttPhaseAtom() === "recording") return;
  void micStart();
  const up = () => {
    document.removeEventListener("mouseup", up);
    micStop();
  };
  document.addEventListener("mouseup", up);
}

function requestCompletions(el: HTMLTextAreaElement): void {
  const cursor = el.selectionStart ?? el.value.length;
  const token = ++completionToken;
  chat?.requestCompletions(el.value, cursor, (options, prefix) => {
    // Results are for the line as it was at request time; any edit, escape,
    // or blur since then bumped the token, so a late reply is dropped.
    if (token !== completionToken) return;
    if (options.length === 0) {
      completionAtom(null);
      return;
    }
    completionAtom({ options, prefix, index: 0 });
  });
}

function applyCompletion(el: HTMLTextAreaElement, menu: CompletionMenu, item: CompletionItem): void {
  const cursor = el.selectionStart ?? el.value.length;
  const start = Math.max(0, cursor - menu.prefix.length);
  el.value = el.value.slice(0, start) + item.value + el.value.slice(cursor);
  const pos = start + item.value.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  dismissCompletion();
  autoResize(el);
}

function onChatKeydown(e: KeyboardEvent): void {
  const el = e.currentTarget as HTMLTextAreaElement;
  const menu = completionAtom();

  if (menu) {
    if (e.key === "Escape") {
      e.preventDefault();
      dismissCompletion();
      return;
    }
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      completionAtom({ ...menu, index: (menu.index + 1) % menu.options.length });
      return;
    }
    if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      const n = menu.options.length;
      completionAtom({ ...menu, index: (menu.index - 1 + n) % n });
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.altKey) {
      // Accept instead of submit; Escape first to send the raw text.
      e.preventDefault();
      applyCompletion(el, menu, menu.options[menu.index]!);
      return;
    }
  } else if (e.key === "Tab" && !e.shiftKey) {
    // Forward Tab requests completions. Shift+Tab is deliberately NOT caught
    // here (or prevented): it falls through to the browser's backward focus
    // traversal, the universal escape hatch that the old unconditional Tab
    // guard destroyed -- with it, no in-page key could leave the composer.
    e.preventDefault();
    requestCompletions(el);
    return;
  } else if (e.key === "Escape") {
    // No completion popup to dismiss -> Escape blurs the textarea, so the
    // keyboard user can leave the composer (focus would otherwise have no
    // way out). Popup-open Escape is handled above and still dismisses the
    // popup without blurring, exactly as before.
    e.preventDefault();
    el.blur();
    return;
  }

  // Enter submits, Shift+Enter inserts a newline.
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    el.form?.requestSubmit();
  }
}

// The combobox onSelect arms: the SAME switch paths the native selects'
// change events drove (a same-value pick never reaches them -- the combobox
// keeps the native change-event contract).
function onProfileChange(profileName: string): void {
  if (!chat) return;
  // Switching preserves the conversation (see SessionRegistry.switchProfile).
  chat.switchProfile(profileName);
}

function onModelChange(modelName: string): void {
  if (!modelName) return;
  chat?.sendSlashCommand(`/model ${modelName}`);
}

function onCancelSession(sessionId: string): void {
  // A Stop on the ATTACHED running session is a user-initiated end: arm the
  // terminal marker before the optimistic flip below (and chat.cancel's own
  // flip) so the aria-live off-edge says "Work stopped". Scope: attached +
  // working only, so a stray flag can never mislabel a later completion.
  if (chat && sessionId === chat.sessionIdAtom() && chat.workingAtom()) liveStopped = true;
  chat?.send({ type: "cancel", sessionId });
  chat?.sessionWorkingMap.set(sessionId, false);
  if (chat?.sessionIdAtom() === sessionId) {
    chat?.workingAtom(false);
  }
}

/**
 * Header strip fence toggle: proposes flipping the ATTACHED session's runtime
 * exec-fence policy. Worker-plane postures only ("fence:" in the display);
 * inline/degraded and log view stay inert. probe -> off confirms loudly
 * (cancelTask idiom: the confirm says exactly what opens up), off -> probe
 * applies without one. The strip repaints ONLY from the server's posture
 * push -- never optimistically -- so a refusal can never leave it lying.
 */
function onFenceToggle(): void {
  if (inBrowseView()) return; // browse view: no live session to act on
  const sid = chat?.sessionIdAtom() ?? null;
  const posture = chat?.toolExecAtom() ?? "";
  if (!sid || !posture.includes("fence:")) return;
  if (posture.includes("fence: off)")) {
    chat?.setExecFencePolicy("probe");
    return;
  }
  if (
    !confirm(`Turn the exec fence OFF? Tools will run UNFENCED starting from the next tool call (this session only). This scalates permissions and access for the agent, which may be used to work around issues (eg allowing for updating system packages and issuing restart commands). Recommended to leave the fence ON unless the task cannot be completed with the fence in place.`)
  ) {
    return;
  }
  chat?.setExecFencePolicy("off");
}

/* Fence chip posture classification (icon-only: the full posture truth the
 * text used to carry rides title + aria-label). The vocabulary is
 * toolExecModeLabel's (src/core/tool-exec-broker.ts):
 *   "worker (fence: bwrap|seatbelt)"        jail in force               -> shield-check
 *   "worker (fence: off)"                   deliberately unfenced       -> no-symbol, error tint
 *   "worker (fence: none -- probe failed)"  policy wants a jail the host cannot give -> no-symbol, warning tint
 *                                                                                       (an accident, not a choice)
 *   "... [degraded: broker respawn cap]"    unhealthy plane             -> plain shield inside the
 *                                                                          chip's existing error chrome
 *   "inline (unfenced)" / unrecognized      inert or unknown posture    -> muted neutral shield
 * An unrecognized token NEVER gets a shield-check: if nothing can be said
 * about what confines the tools, the shield carries no checkmark.
 */
type FenceState = "on" | "off" | "probe-failed" | "degraded" | "neutral";

function classifyFence(toolExec: string): FenceState {
  if (toolExec.includes("degraded")) return "degraded";
  if (toolExec.includes("fence: off")) return "off";
  if (toolExec.includes("none -- probe failed")) return "probe-failed";
  if (toolExec.includes("fence: bwrap") || toolExec.includes("fence: seatbelt")) return "on";
  return "neutral";
}

/* Hover wording: "Sandbox Mode: enabled (worker, bwrap)" /
 * "Sandbox Mode: off (inline)" / "Sandbox Mode: partial (worker, fence off)".
 * The rest of the vocabulary reads in the same grammar: seatbelt names the
 * backend, a failed probe reads "Sandbox Mode: partial (worker, fence
 * failed)" (nothing confined, but an accident rather than a choice),
 * degraded adds the respawn-cap truth on top of whatever jail sentence
 * applies, and an unrecognized posture claims nothing ("unknown").
 * The RAW server posture text stays in the aria-label; the title is the
 * human sentence. A live control rides the toggle hint; a log view names the
 * scope limit instead.
 */
function fenceTitle(state: FenceState, toolExec: string, clickable: boolean, browseView: boolean): string {
  const jail = toolExec.includes("fence: off")
    ? "partial (worker, fence off)"
    : `enabled (worker, ${toolExec.includes("fence: seatbelt") ? "seatbelt" : "bwrap"})`;
  let base: string;
  switch (state) {
    case "on":
      base = `Sandbox Mode: ${jail}`;
      break;
    case "off":
      base = "Sandbox Mode: partial (worker, fence off)";
      break;
    case "probe-failed":
      base = "Sandbox Mode: partial (worker, fence failed)";
      break;
    case "degraded":
      base = `Sandbox Mode: ${jail} -- degraded: broker respawn cap`;
      break;
    case "neutral":
      base = toolExec.includes("inline") ? "Sandbox Mode: off (inline)" : "Sandbox Mode: unknown posture";
      break;
  }
  if (clickable) return `${base} -- click to toggle this session's fence`;
  if (browseView) return `${base} -- the fence toggle acts on live sessions only, not on a viewed log or subagent transcript`;
  return base;
}

/** The chip's icon for one posture; the fence-* class is the CSS tint hook
 *  (error / warning) and the identity the tests pin. */
function fenceGlyph(state: FenceState): JsxChild {
  switch (state) {
    case "on":
      return <IconShieldCheck className="fence-on" />;
    case "off":
      return <IconBan className="fence-off" />;
    case "probe-failed":
      return <IconBan className="fence-probe-failed" />;
    case "degraded":
      return <IconShield className="fence-degraded" />;
    case "neutral":
      return <IconShield className="fence-neutral" />;
  }
}

// Header fingerprint badge: copy the FULL session id (the message-footer
// .footer-copy idiom, message-list.ts makeCopyButton -- copyText's seam and
// a transient confirmed flash on the same 1.2s budget; the check rides a
// real copy, failures stay silent).
const copyFlashAtom = reactiveState<boolean>(false);
let copyFlashTimer: ReturnType<typeof setTimeout> | null = null;

function onCopySessionId(sessionId: string): void {
  void copyText(sessionId).then((ok) => {
    if (!ok) return; // no fake confirmation: the check rides a real copy
    if (copyFlashTimer) clearTimeout(copyFlashTimer);
    copyFlashAtom(true);
    copyFlashTimer = setTimeout(() => {
      copyFlashAtom(false);
      copyFlashTimer = null;
    }, 1200);
  });
}

// ── Theme editor dialog ─────────────────────────────────────────────────────
// A per-browser palette (theme-pref.ts). The header button opens the editor
// dialog (theme-view.tsx): the swatch strip applies themes, the color inputs
// preview live as inline custom properties on <html>, Save persists the
// draft as a NEW custom theme, and custom swatches delete in two steps.
// Boot applies the stored pref (init) after the index.html inline mirror
// already painted it. Zero wire throughout: themes are view state.

const themeIdAtom = reactiveState<string>("");
const themeEditorAtom = reactiveState<ThemeEditorState>(initialThemeEditorState);

// Imperative handle on the dialog root (focus-in on open, the settings
// dialog's idiom). Also the field the Save path clears by hand: the
// controlled value ATTRIBUTE never rewrites a dirty input.
let themeRootEl: HTMLElement | null = null;
const themeRootRef = domRef<HTMLElement>((el) => {
  themeRootEl = el;
});

function openThemeDialog(): void {
  themeEditorAtom(openThemeEditor(themeIdAtom()));
  queueMicrotask(() => themeRootEl?.focus());
}

/** ✕/Escape leave the dialog the way they entered: focus back on the palette
 *  button. Unsaved draft edits are discarded with it, and discarding means
 *  re-applying the base palette -- a live preview must never outlive its
 *  dialog. */
function closeThemeDialog(): void {
  const st = themeEditorAtom();
  if (themeDraftDirty(st)) applyThemeId(st.baseId);
  themeEditorAtom(closeThemeEditor());
  document.getElementById("theme-btn")?.focus();
}

/** Swatch click: the theme lands on the page and in storage; the draft
 *  re-seeds onto it (unsaved preview edits are gone with the switch). */
function applyThemeChoice(id: string): void {
  saveThemeId(id);
  applyThemeId(id);
  themeIdAtom(id);
  themeEditorAtom(adoptThemeDraft(themeEditorAtom(), id));
}

/** A color input moved: draft update + live preview (writeInlineTheme
 *  re-writes the whole palette, the accent derivatives included, so
 *  hover/active/soft/glow track every accent pick). Garbage hex already
 *  failed validation in the pure fn -- no atom, no DOM touch. */
function onThemeColor(token: string, hex: string): void {
  const prev = themeEditorAtom();
  const next = setThemeDraftColor(prev, token, hex);
  if (next === prev) return;
  themeEditorAtom(next);
  writeInlineTheme(next.draft, document.documentElement);
}

/** Revert button / Escape's middle step: the base palette back on screen,
 *  draft re-seeded. The dialog stays open. */
function revertThemeDraft(): void {
  const st = themeEditorAtom();
  applyThemeId(st.baseId);
  themeEditorAtom(adoptThemeDraft(st, st.baseId));
}

/** The "Save New" click: opens the name field + Save and
 *  moves focus in (the openSettings focus idiom, scoped to the dialog). */
function onStartSaveAsNew(): void {
  themeEditorAtom(openThemeNameEntry(themeEditorAtom()));
  queueMicrotask(() => {
    const box = themeRootEl?.querySelector(".theme-name") as unknown as { focus?: () => void } | null;
    box?.focus?.();
  });
}

/** Save the draft as a NEW custom theme and switch onto it. Built-in
 *  palettes are never written: they live in styles.css; storage holds only
 *  user palettes. The label slug becomes the data-theme id, uniquified. */
function onSaveThemeDraft(): void {
  const st = themeEditorAtom();
  const label = st.name.trim().slice(0, 40);
  if (label === "") return; // the button is disabled for this; belt anyway
  const customs = loadCustomThemes();
  const theme: WebUITheme = {
    id: newThemeId(label, [...THEME_REGISTRY.map((t) => t.id), ...customs.map((t) => t.id)]),
    label,
    colors: { ...st.draft },
    builtIn: false,
  };
  saveCustomThemes([...customs, theme]);
  saveThemeId(theme.id);
  applyThemeId(theme.id);
  themeIdAtom(theme.id);
  // adoptThemeDraft collapses the name entry with the (now clean) draft;
  // the typed text is gone with the field.
  themeEditorAtom(adoptThemeDraft({ ...st, name: "" }, theme.id));
}

/** Write the draft onto the CUSTOM theme it was opened on (the Update
 *  button; hidden unless the base is one of the user's themes and the draft
 *  is dirty). Same id, same swatch: no new entry, no rename. The page
 *  already renders the draft (live preview), so updating is a storage write
 *  and a clean-draft re-seed. A base deleted elsewhere vanishes the button
 *  next render; a built-in base never reaches this (never overwritten). */
function onUpdateThemeDraft(): void {
  const st = themeEditorAtom();
  const customs = loadCustomThemes();
  const idx = customs.findIndex((t) => t.id === st.baseId);
  if (idx < 0) return;
  customs[idx] = { ...customs[idx]!, colors: { ...st.draft } };
  saveCustomThemes(customs);
  themeEditorAtom(adoptThemeDraft(st, st.baseId));
}

/** Two-step delete confirmed: the entry leaves storage; deleting the theme
 *  on screen falls back to the default palette (its draft with it). The
 *  registry head IS the default (no DEFAULT_* import; house lint). */
function onConfirmThemeDelete(id: string): void {
  saveCustomThemes(loadCustomThemes().filter((t) => t.id !== id));
  const defaultId = THEME_REGISTRY[0]!.id;
  const st = themeEditorAtom();
  if (st.baseId === id) {
    saveThemeId(defaultId);
    applyThemeId(defaultId);
    themeIdAtom(defaultId);
    themeEditorAtom(adoptThemeDraft({ ...st, confirmDeleteId: null }, defaultId));
  } else {
    themeEditorAtom({ ...st, confirmDeleteId: null });
  }
}

// ── View ────────────────────────────────────────────────────────────────────

function App() {
  const screen = screenAtom();
  const connected = chat?.connectedAtom() ?? false;
  const activeLogId = activeLogIdAtom();
  // Worker-session view (the attach's kind; the header label, the chrome
  // hide-outs and the composer's steering posture all read it) and the
  // ticker row that names it (the steer/Stop target; evicted rows label
  // from the bare session id).
  const subagentView = (chat?.sessionKindAtom() ?? null) === "subagent";
  // The combobox controls' current values (server truth: sessionCreated /
  // profileSwitched / sessionState frames write these atoms, and the trigger
  // display follows every patch -- the native selects' imperative value pin
  // (syncSelects) was exactly this job and is gone).
  const currentProfile = chat?.currentProfileAtom() ?? "";
  const currentModel = chat?.currentModelAtom() ?? "";
  // The composer's working posture is the ATTACHED session's (literally
  // true since the pane IS the session): the
  // worker-row attach answers `working` with the task's inRun (the live
  // check), so the button starts honest and can never claim a turn the
  // server never attested (deliberately not optimistic: taskInterrupt can be
  // refused, and a refused Stop must not leave a lying button).
  const working = chat?.workingAtom() ?? false;
  // THE named session-view state (chat.ts): attached (live session, the
  // default), peeking (read-only look at another live session's history),
  // observing (durable-log read). Every read-only decision -- composer,
  // banner, fence strip, file drops -- derives from this ONE state via the
  // pure composerForView; no parallel ad-hoc disables exist any more.
  const view = chat?.sessionViewAtom() ?? ATTACHED_VIEW;
  const composer = composerForView(view);
  // A cold log / a peek is a read-only record; a worker-session view is a
  // LIVE view: the composer stays operable and STEERS the task. The fence strip and file drops stay inert in every
  // non-writing view: they act on the ATTACHED session, which is not what
  // the pane is showing (and are refused for a worker row outright).
  const browseView = view.mode !== "attached" || view.workerView;
  const sessionId = chat?.sessionIdAtom() ?? null;
  // The header identity is the ATTACHED session's id (the pane's subject is
  // the session -- a worker view names the worker's OWN session id,
  // which is what viewLog/search key on; the copy button always copies the
  // full id of what it names).
  const badgeId = sessionId;
  // Tool-exec plane posture: "worker (fence: bwrap | seatbelt | off | none -- probe failed)" / "inline (unfenced)",
  // plus anything carrying [degraded: ...].
  const toolExec = chat?.toolExecAtom() ?? "";
  // Reasoning visibility (localStorage; survives reload, applies to live transcripts and browsed cold logs alike).
  const hideThinking = chat?.hideThinkingAtom() ?? false;
  // Active color theme (localStorage view setting, see theme-pref.ts); the
  // title names the palette on screen, the click opens the theme editor.
  const themeId = themeIdAtom();
  const themeTitle = `Theme: ${labelForTheme(themeId)} -- click to edit themes`;
  const themeEditor = themeEditorAtom();
  // The strip becomes a control exactly when the ATTACHED live session shows a worker-plane fence;
  // inline/degraded postures and either browse mode stay inert.
  const fenceClickable =
    toolExec.includes("fence:") &&
    !toolExec.includes("degraded") &&
    !browseView &&
    sessionId !== null;
  // The chip's posture (classifyFence above). The chip is icon-only: the
  // full posture text lives in the title and an aria-label naming it.
  const fenceState = classifyFence(toolExec);
  const menu = contextMenuAtom();
  const completionMenu = completionAtom();
  const attachments = attachmentsAtom();
  const allTasks = chat ? chat.tasksAtom() : [];
  const sttPhase = sttPhaseAtom();
  const settings = settingsAtom();
  // Workbench file-tab bodies read their state here (atoms flip on WS
  // replies; the coalesced render repaints the pane).
  const fileTree = fileTreeAtom();
  const fileViews = fileViewsAtom();
  const editorSessions = editorSessionsAtom();
  const showWs = whitespaceOnAtom();
  const stashQuota = stashQuotaAtom();
  // Dock-pin gate (see workbenchSizeAtom): the preference is the want, the
  // pane width is the can. Both flags ride the panel; the button appears
  // exactly when the gate allows it and the aria carries the EFFECTIVE
  // pinned state.
  const treePinWide = workbenchSizeAtom() >= WORKBENCH_TREE_PIN_MIN_WIDTH;
  // The dock flag reads the same localStorage key in both shapes but drives
  // a different tenant: chat mode collapses the workbench (absent), editor
  // mode hides the docked chat (the tree + viewer pane never leaves).
  const editorMode = editorModeAtom();
  const dockCollapsed = workbenchCollapsedAtom();
  // Editor mode brings the tree column on by DEFAULT (entering the mode
  // pins through the pref's own path); the pin BUTTON stays available in
  // this shape so the viewer can be freed to the full workspace -- focus
  // mode -- and the tree put back. One preference drives the column in
  // both shapes; the seam-number width gate belongs to the narrow DOCK
  // only (the editor pane is workspace-wide by definition, so the clamp
  // itself is the floor there).
  const treeColumnPinned = workbenchTreePinnedAtom() && (editorMode || treePinWide);

  return (
    <>
      <LoginScreen hidden={screen !== "login"} onToken={activateToken} />

      <div id="main-ui" className={`screen${screen === "main" ? "" : " hidden"}`}>
        {/* Screen-reader narration channel (audit 1.1): role=status announced
            politely; carries ONLY working-state boundaries (liveAnnounceAtom)
            -- never streamed tokens, never transcript text. Visually hidden:
            clip, not display:none, or readers would skip it. */}
        <div
          id="live-status"
          className="visually-hidden"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {liveAnnounceAtom()}
        </div>
        {/* Client/daemon build skew (bundle stamp vs the daemon's additive
            authOk version). Visible warning, honest sentence,
            dismissible for this page-load; re-attested on every handshake.
            Never renders when the two agree. */}
        {chat?.versionSkewAtom() && !versionSkewDismissedAtom() ? (
          <div id="version-skew-banner" className="version-skew-banner" role="alert">
            <span>
              Web client was updated but the daemon is running an older build - restart the daemon.
            </span>
            <button
              type="button"
              aria-label="Dismiss version warning"
              title="Dismiss"
              onClick={() => versionSkewDismissedAtom(true)}
            >
              ✕
            </button>
          </div>
        ) : null}
        <div id="session-info">
          <span className="header-status-group">
            {/* Settings viewer: a live-at-open read of the resolved config
                (a fresh snapshot is requested on every open; diagnostics +
                per-key sources, secrets redacted server-side). Opens a
                dialog; Escape returns focus here. */}
            <button
              type="button"
              id="settings-btn"
              className="icon-btn settings-open-btn toggleable"
              aria-label="Settings"
              aria-haspopup="dialog"
              aria-expanded={settingsAtom().open ? "true" : "false"}
              title="Settings Menu"
              onClick={openSettings}
            >
              {/* Icon-only: the solid gear carries the button; the hover
                  text is the plain "Settings Menu". aria-label,
                  haspopup/expanded and the open handler unchanged; zero
                  text renders. */}
              <IconGear />
            </button>
            {/* Theme editor opener: the palette button opens the dialog
                (swatch strip, live color editing, save-as-new + delete for
                custom themes; theme-view.tsx). Native button = Enter/Space
                work for free. The inline SVG glyph is tinted by
                currentColor, so it recolors with whatever palette is on
                screen (see .theme-btn in styles.css). Position rides after
                settings so the header group's pinned children keep their
                slots. */}
            <button
              type="button"
              id="theme-btn"
              className="icon-btn theme-btn"
              title={themeTitle}
              aria-label={themeTitle}
              aria-haspopup="dialog"
              aria-expanded={themeEditor.open ? "true" : "false"}
              onClick={openThemeDialog}
            >
              <IconPalette />
            </button>
            {/* Chat/Editor mode swap: hands the workspace to the file tree +
                viewer (the chat docks right in the workbench's slot, and the
                workbench disclosure then hides the CHAT), or takes it back.
                aria-pressed names the EDITOR side (the thinking-toggle
                idiom for a two-state view flip); the title carries the full
                truth of both shapes. */}
            <button
              type="button"
              id="editor-mode-toggle"
              className="icon-btn editor-mode-toggle toggleable"
              aria-label="Toggle chat/editor mode"
              aria-pressed={editorMode ? "true" : "false"}
              title={
                editorMode
                  ? "Editor mode on: file tree + viewer own the workspace, the chat docks right - click for the chat layout"
                  : "Editor mode off: click to hand the workspace to the file tree + viewer (the chat docks right)"
              }
              onClick={onToggleEditorMode}
            >
              <IconModeSwap />
            </button>
            {/* Workbench disclosure: the header's LAST control (the
                connection indicator left for the composer), at the
                group's absolute right edge. The glyph reads as a panel
                with its RIGHT column solid-filled, the fill's left edge
                being the single divider -- the dock this button opens --
                so icon and dock sit side by side at rest. aria-label
                carries the name; aria-expanded mirrors the OPEN state
                like #logs-toggle. In the editor shape the dock's tenant
                is the CHAT (the shared flag means "right dock closed"),
                so the label honestly changes tenant with the mode. */}
            <button
              type="button"
              id="workbench-toggle"
              className="icon-btn workbench-toggle toggleable"
              aria-label={editorMode ? "Toggle chat dock" : "Toggle workbench pane"}
              aria-expanded={dockCollapsed ? "false" : "true"}
              title={editorMode ? "Toggle Chat (right pane sidebar)" : "Toggle Workbench (right pane sidebar)"}
              onClick={onToggleWorkbench}
            >
              <IconWorkbench />
            </button>
          </span>
        </div>

        {/* The editor-mode class is the ONLY structural change on a flip:
            styles.css re-orders the row and re-homes the dock width (see the
            CHAT/EDITOR MODE block). DOM identity never changes, so the
            imperatively-rendered transcript rides along untouched. */}
        <div id="workspace-row" className={editorMode ? "editor-mode" : undefined}>
        <Sidebar
          sessions={sessionsAtom()}
          activeSessionId={sessionId}
          workingMap={chat?.sessionWorkingMap ?? new Map()}
          logs={logsAtom()}
          activeLogId={activeLogId}
          pinnedIds={pinnedIdsAtom()}
          onCreate={() => chat?.createSession({})}
          onSwitch={(id) => {
            // Clicking the active session only matters in a browse mode
            // (log view or a subagent transcript): it switches back.
            if (id === sessionId && !browseView) return;
            chat?.switchSession(id);
          }}
          onCancel={onCancelSession}
          onViewLog={(id) => chat?.viewLog(id)}
          onOpenTask={(_id, task) => openTaskRow(task)}
          onTaskMenu={onSubagentMenu}
          onToggleSubagents={onToggleSubagents}
          tasks={allTasks}
          subagentsCollapsed={subagentsCollapsedAtom()}
          now={nowAtom()}
          onSessionMenu={onSessionMenu}
          onLogMenu={onLogMenu}
          search={searchAtom()}
          searchInputRef={searchInputRef}
          onOpenSearch={openSearch}
          onCloseSearch={closeSearchFromUi}
          onSearchQuery={onSearchQuery}
          onSearchKeydown={onSearchKeydown}
          onActivateHit={onActivateHit}
          sidebarWidth={sidebarPanel.size()}
          sidebarMax={sidebarPanel.maxSize()}
          sidebarCollapsed={sidebarCollapsedAtom()}
          onResizeStart={sidebarPanel.onPointerDown}
          onResizeMove={sidebarPanel.onPointerMove}
          onResizeEnd={sidebarPanel.onPointerUp}
          onResizeKey={sidebarPanel.onKeyDown}
          onResizeReset={sidebarPanel.onDoubleClick}
          logsCollapsed={logsPanel.collapsed()}
          logsHeight={logsPanel.size()}
          logsMin={LOGS_MIN_HEIGHT}
          logsMax={logsPanel.maxSize()}
          onToggleLogs={onToggleLogs}
          onLogsScroll={onLogsListScroll}
          onLogsResizeStart={logsPanel.onPointerDown}
          onLogsResizeMove={logsPanel.onPointerMove}
          onLogsResizeEnd={logsPanel.onPointerUp}
          onLogsResizeKey={logsPanel.onKeyDown}
          onLogsResizeReset={logsPanel.onDoubleClick}
        />

        {/* In the editor shape the chat is the DOCKED thing: the shared
            collapse flag hides it here (display:none -- never unmounted,
            the transcript DOM and the composer's staged state ride along),
            and the column is the dock's remainder, --editor-dock-width minus
            --sidebar-width (its own handle would sit on the block's outer
            border, which the dock seam already owns -- see #dock-resize).
            Closing hides the WHOLE block: the rail leaves with the chat in
            CSS (CHAT/EDITOR MODE block) -- the DOM never learns the
            difference. */}
        <main
          id="chat-area"
          className={editorMode && dockCollapsed ? "chat-dock-hidden" : undefined}
        >
          {/* Chat-column header (2026-11-14): the pane's identity (the id
              copy badge, the browse chips) plus the pane's own controls
              (reasoning visibility, exec fence). The GLOBAL controls
              (settings/theme/chat-editor mode/workbench) stay in the top
              #session-info band. */}
          <div id="chat-header">
            {/* Left cluster (2026-11-14): the sidebar disclosure, the pane's
                identity chip and the browse chips ride together so the
                header keeps exactly two flex children (cluster left,
                .header-status-group right); space-between with a bare
                fourth child would strand a chip mid-band. */}
            <span className="header-identity-group">
              {/* Sidebar disclosure: the panel glyph with the fill mirrored
                  to the LEFT column (icons.tsx IconWorkbench flip), so icon
                  and dock point the same way -- the sessions sidebar lives
                  left of this column. One preference, two shapes: desktop
                  drops #sidebar out of the flex row, mobile opens/closes
                  the fixed drawer (see sidebarCollapsedAtom). aria-expanded
                  mirrors the OPEN state like #workbench-toggle. In editor
                  mode the header itself docks right and the sidebar rides
                  right beside it, so the glyph's mirror is the one honest
                  direction to hide here -- the disclosure keeps working in
                  both shapes, on the rail it always owned. */}
              <button
                type="button"
                id="sidebar-toggle"
                className="icon-btn sidebar-toggle toggleable"
                aria-label="Toggle sessions sidebar"
                aria-expanded={sidebarCollapsedAtom() ? "false" : "true"}
                title="Toggle Sessions sidebar"
                onClick={onToggleSidebar}
              >
                <IconWorkbench flip />
              </button>
              {/* The pane's subject identity: a worker-session view prefixes
                  "Subagent:" and the badge is the WORKER's own session id (the key its durable
                  log rides); an interactive attach says "Session:". The dim
                  is log view only: there the badge shows the attached id
                  while the pane is a cold record, so it must read as
                  not-the-subject; in a subagent view the badge IS the
                  subject, so it never dims. */}
              <span id="session-label" className="session-label" style={view.mode !== "attached" ? { opacity: "0.5" } : undefined}>
                {subagentView ? "Subagent:" : "Session:"}{" "}
                <button
                  type="button"
                  id="current-session-id"
                  className={copyFlashAtom() ? "current-session-id copied" : "current-session-id"}
                  title={badgeId ? "Copy full session id" : undefined}
                  aria-label={badgeId ? "Copy full session id" : undefined}
                  onClick={
                    badgeId
                      ? (e: MouseEvent) => {
                          // The badge had no click action before the copy; stop
                          // so it never bubbles into an ancestor handler.
                          e.stopPropagation();
                          onCopySessionId(badgeId);
                        }
                      : undefined
                  }
                >
                  {/* Fingerprint ONLY: the badge is the full-id copy button,
                      never a title slot (titles live on the sidebar row; a
                      derived one is far too long for the header). Copy
                      affordance: the inline icon/check pair (CSS swaps them
                      on .copied); the empty glyphs add nothing to
                      textContent, so the badge stays pure id text. */}
                  {badgeId ? badgeId.slice(0, 8) : ""}
                  <IconCopy className="session-copy-icon" />
                  <IconCheck className="session-copy-check" />
                </button>
              </span>
              {/* The read-only banners, one per named view (the honest state
                  NAME is the copy): OBSERVING a durable log, or a PEEK at
                  another live session -- the peek adds the explicit claim
                  ("Take over" performs exactly what a normal attach does)
                  beside its close control. A seek that never landed the
                  match says so in the banner instead of silently showing
                  the head. */}
              {view.mode === "observing" && view.subjectId !== null ? (
                <span id="log-view-label" className="log-view-label">
                  Observing log: <span id="current-log-id" className="current-log-id">{view.subjectId.slice(0, 8)}</span> -- read only
                  {view.note ? <span className="view-note">({view.note})</span> : null}{" "}
                  <button
                    type="button"
                    id="close-log-view-btn"
                    className="close-view-btn"
                    title="Close log view"
                    aria-label="Close log view (back to the attached session)"
                    onClick={onCloseLogView}
                  >
                    ✕
                  </button>
                </span>
              ) : view.mode === "peeking" && view.subjectId !== null ? (
                <span id="peek-view-label" className="peek-view-label">
                  Viewing session:{" "}
                  <span id="current-peek-id" className="current-peek-id" title={view.subjectId}>
                    {view.subjectId.slice(0, 8)}
                  </span>{" "}
                  -- read only
                  {view.note ? <span className="view-note">({view.note})</span> : null}{" "}
                  <button
                    type="button"
                    id="peek-takeover-btn"
                    className="peek-takeover-btn"
                    title={`Attach to ${view.subjectId} and write to it -- the peek ends and the session attaches`}
                    onClick={onTakeOverPeek}
                  >
                    Take over
                  </button>{" "}
                  <button
                    type="button"
                    id="close-peek-view-btn"
                    className="close-view-btn"
                    title="Close peek (back to the attached session)"
                    aria-label="Close peek (back to the attached session)"
                    onClick={onCloseLogView}
                  >
                    ✕
                  </button>
                </span>
              ) : null}
              {/* The subagent mirror of the log-view label: what is on screen
                  (step label idiom; the worker session id on the native
                  title) and how to leave (back to the delegating manager).
                  An evicted ticker row falls back to labeling from the bare
                  session id. */}
              {subagentView ? (
                <span id="subagent-view-label">
                  Viewing subagent:{" "}
                  <span id="current-subagent-label" title={sessionId ?? ""}>
                    {chipLabel(
                      viewedWorkerTask() ?? {
                        taskId: sessionId ?? "",
                        description: "",
                      },
                    )}
                  </span>{" "}
                  <button
                    type="button"
                    id="close-subagent-view-btn"
                    className="close-view-btn"
                    title="Close subagent view"
                    aria-label="Close subagent view"
                    onClick={onCloseSubagentView}
                  >
                    ✕
                  </button>
                </span>
              ) : null}
            </span>
            <span className="header-status-group">
              {/* Reasoning visibility toggle: a per-browser view switch (chat
                  toggleHideThinking -> localStorage + a sweep of every thinking
                  block). Glyph-only chrome now, to match the fence/gear/theme/
                  workbench siblings: icons.tsx IconThinking -- the thought
                  bubble WITH its two text lines while reasoning is shown, the
                  same bubble empty when it is hidden -- with zero text node;
                  the full truth rides title + aria-label. Always
                  clickable -- including in log view, where it is the only way
                  to hide a cold log's reasoning. */}
              <button
                type="button"
                id="thinking-toggle"
                className="icon-btn thinking-toggle toggleable"
                // Same idiom as #search-btn next door: a pressed toggle chip.
                // Pressed = the view deviation is engaged (reasoning hidden);
                // the default "shown" state reads unpressed.
                aria-pressed={hideThinking}
                aria-label={`Reasoning ${hideThinking ? "hidden" : "shown"}: click to ${
                  hideThinking ? "show" : "hide"
                } reasoning in this browser`}
                title={
                  `Reasoning ${hideThinking ? "hidden" : "shown"} in this browser -- show or hide it here (view setting only: it does not change the CLI's /thinking session state, and it applies to the log being browsed too)`
                }
                onClick={() => chat?.toggleHideThinking()}
              >
                <IconThinking off={hideThinking} />
              </button>
              {toolExec ? (
                // Exec-fence posture, icon-only: the posture -> shape/tint
                // table lives with classifyFence; the raw server posture
                // rides the aria-label and the "Sandbox Mode: ..." sentence
                // the title (fenceTitle) -- nothing is icon-decoded.
                <button
                  type="button"
                  id="tool-exec-status"
                  className={[
                    "icon-btn",
                    "tool-exec-status",
                    toolExec.includes("degraded") ? "tool-exec-degraded" : "",
                    fenceClickable ? "toggleable" : "",
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined}
                  title={fenceTitle(fenceState, toolExec, fenceClickable, browseView)}
                  aria-label={`Tool execution: ${toolExec}`}
                  onClick={fenceClickable ? onFenceToggle : undefined}
                >
                  {fenceGlyph(fenceState)}
                </button>
              ) : null}
            </span>
          </div>
          {/* Imperatively managed by MessageListManager via ref (streaming markdown). */}
          <div id="message-list" ref={messageListRef}></div>

          {/* A worker-session view is NOT read-only (composer steers the
              task); only a browsed cold log locks the input area. The
              refused affordances (profile/model switching, attachments)
              are HIDDEN outright in a worker view (N2) -- the chrome must
              not offer what the server refuses. */}
          <div
            id="input-area"
            ref={inputAreaRef}
            className={composer.enabled ? "input-area" : "input-area read-only"}
          >
            <form
              id="chat-form"
              className="chat-form"
              onSubmit={onChatSubmit}
              onDragenter={onComposerDragenter}
              onDragover={onComposerDragover}
              onDragleave={onComposerDragleave}
              onDragcancel={onComposerDragcancel}
              onDrop={onComposerDrop}
            >
              {completionMenu ? (
                <div id="completion-menu" className="completion-menu">
                  {completionMenu.options.map((o, i) => (
                    <div
                      key={o.value}
                      className={`completion-item${i === completionMenu.index ? " active" : ""}`}
                      // mousedown + preventDefault: accept without the
                      // blur-then-click losing the caret position.
                      onMousedown={(e: MouseEvent) => {
                        e.preventDefault();
                        if (chatInputEl) applyCompletion(chatInputEl, completionMenu, o);
                      }}
                    >
                      {o.display ?? o.value}
                    </div>
                  ))}
                </div>
              ) : null}
              <div id="attachment-chips" className="attachment-chips">
                {attachments.map((a) => (
                  <span key={a.id} className="attachment-chip" title={a.name}>
                    <span className="attachment-name">{a.name}</span>
                    <span className="attachment-size">{formatSize(a.size)}</span>
                    <button
                      type="button"
                      className="attachment-remove"
                      title="Remove attachment"
                      onClick={() => removeAttachment(a.id)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <textarea
                id="chat-input"
                data-bwignore="true"
                data-1p-ignore="true"
                data-lpignore="true"
                className="chat-input"
                placeholder={composer.placeholder}
                autocomplete="off"
                rows="1"
                disabled={!composer.enabled}
                ref={chatInputRef}
                onInput={() => {
                  if (chatInputEl) autoResize(chatInputEl);
                  dismissCompletion();
                  if (chatInputEl && chatInputEl.value === "") {
                    // An emptied box must not come back as empty-string noise.
                    cancelDraftSave();
                    clearDraft();
                  } else {
                    scheduleDraftSave(() => chatInputEl?.value ?? "", undefined, composerCaret);
                  }
                }}
                onBlur={() => {
                  dismissCompletion();
                  // Focus is a saved fact: leaving the composer without a
                  // keystroke must still demote the marker, or a reload
                  // would hand focus back that the user already gave away.
                  scheduleDraftSave(() => chatInputEl?.value ?? "", undefined, composerCaret);
                }}
                onPaste={onComposerPaste}
                onKeydown={onChatKeydown}
              />
              <div id="composer-actions" className="composer-actions">
                <input
                  type="file"
                  id="file-input"
                  multiple
                  hidden
                  ref={fileInputRef}
                  onChange={onFilesPicked}
                />
                {/* Upload picker for the file tree's "Upload File"
                    (shared by every row; see onTreeUploadPicked). */}
                <input
                  type="file"
                  id="tree-upload-input"
                  hidden
                  ref={treeUploadRef}
                  onChange={onTreeUploadPicked}
                />
                {/* Attachments ride the composer capability: refused
                    for a worker row server-side (N2) and meaningless in a
                    read-only view -- hidden when not allowed, never
                    disabled-and-tempting. */}
                {composer.actions.attach ? (
                  <button
                    type="button"
                    id="attach-btn"
                    className="attach-btn"
                    title="Attach files to the next message"
                    aria-label="Attach files to the next message"
                    onClick={() => fileInputEl?.click()}
                  >
                    {/* currentColor idiom from icons.tsx; 1.8 stroke for the weight. */}
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                  </button>
                ) : null}
                {chat?.sttEnabledAtom() ? (
                  <button
                    type="button"
                    id="mic-btn"
                    className={sttPhase === "recording" ? "mic-btn recording" : "mic-btn"}
                    title="Hold to record; the transcript is inserted into the input"
                    aria-label="Hold to record; the transcript is inserted into the input"
                    // The mic only EDITS the box, so it keeps working in a
                    // subagent view (the text it inserts steers the task).
                    disabled={!composer.enabled || sttPhase === "transcribing"}
                    onMousedown={onMicMousedown}
                  >
                    {/* Idle = glyph only: aria-label + title carry the name.
                        The glyph follows the neighboring #attach-btn paperclip
                        idiom: aria-hidden decoration, currentColor stroke, so
                        the .recording red ink repaints it for free. The
                        transient phases keep their EXPLICIT text
                        ("● Recording" / "..."): a live state needs a visible
                        tell, an aria-label is not one. An empty svg sibling
                        never changes textContent, so idle is "". */}
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                      <path d="M12 19v3" />
                    </svg>
                    {sttPhase === "recording" ? "● Recording" : sttPhase === "transcribing" ? "..." : null}
                  </button>
                ) : null}
                {/* Profile/model switching is refused for a worker row
                    server-side (R4), so the affordances are absent in a
                    worker view (N2). Searchable comboboxes replaced the
                    native selects (long lists filter by typing); the ids
                    ride the trigger button: same chips, CSS and test pins
                    on the button semantics. */}
                {subagentView ? null : (
                  <label id="profile-selector" className="profile-selector">
                    {/* Label text is screen-reader-only (house .visually-hidden
                        clip: keeps the accessible name, drops the visible
                        "Profile:"). */}
                    <span className="visually-hidden">Profile</span>
                    <Combobox
                      id="profile-select"
                      label="Profile"
                      value={currentProfile}
                      options={chat ? Object.keys(chat.profilesAtom()) : []}
                      onSelect={onProfileChange}
                    />
                  </label>
                )}
                {subagentView ? null : (
                  <label id="model-selector" className="model-selector">
                    <span className="visually-hidden">Model</span>
                    <Combobox
                      id="model-select"
                      label="Model"
                      value={currentModel}
                      options={chat?.modelsAtom() ?? []}
                      onSelect={onModelChange}
                    />
                  </label>
                )}
                {/* No steer control: every send steers (see the send site;
                    in a subagent view steering rides taskFollowup). */}
                {/* Connection truth, moved out of the header: it renders
                    ONLY while disconnected -- zero DOM when connected, not a
                    hidden span -- immediately LEFT of Stop/Send in this row.
                    Its margin-left:auto absorbs the slack (the buttons' own
                    auto margin is handed over while it's present, see
                    styles.css), so the right-anchored pair never shifts when
                    the indicator appears or vanishes; nothing is reserved. A
                    plain span: no tab stop, no interference with the
                    focusable-ids ordering pins. */}
                {connected ? null : (
                  <span id="connection-status" className="connection-status status-disconnected">
                    Disconnected
                  </span>
                )}
                {/* Stop rides the composer capability too: while a
                    peek/observe is open the ATTACHED session's turn is not
                    what is on screen, so the pane offers no Stop aimed at
                    an unseen subject -- the sidebar row keeps its own
                    Cancel for that session. */}
                {working && composer.actions.stop ? (
                  // type=button: it lives inside #chat-form; without it the
                  // click would submit the composer before cancelling. The
                  // in-button spinner is the chat column's only busy tell.
                  // Same button, two addressees: the viewed subagent's Stop
                  // rides taskInterrupt for THAT
                  // task, never the manager's cancel frame.
                  <button
                    type="button"
                    id="cancel-btn"
                    className="cancel-btn"
                    title={
                      subagentView
                        ? "Stop this subagent: it aborts the task agent's turn, and a task turn has no turn-only interrupt on the wire -- the task ends as cancelled (the sidebar row confirms it)"
                        : undefined
                    }
                    onClick={() => {
                      if (subagentView) {
                        // Stop addresses the TASK (interrupt_task is the
                        // worker's control; a session cancel on a worker row
                        // is refused server-side). An evicted ticker row
                        // leaves no id: ride the cancel and let the honest
                        // refusal say so. No liveStopped marker here: that
                        // arms the manager's aria-live off-edge, which this
                        // click never moves.
                        const stopTask = viewedWorkerTask();
                        if (stopTask !== null) chat?.interruptTask(stopTask.taskId);
                        else chat?.cancel();
                        return;
                      }
                      // Same user-initiated-end marker as the row/menu Stop
                      // (onCancelSession): chat.cancel flips working itself,
                      // so arm before handing it the click.
                      if (chat?.workingAtom()) liveStopped = true;
                      chat?.cancel();
                    }}
                  >
                    <span className="spinner"></span>
                    Stop
                  </button>
                ) : null}
                <button type="submit" id="send-btn" className="send-btn">
                  Send
                </button>
              </div>
            </form>
          </div>
        </main>

        {/* Right-docked workbench; a sibling of the chat column inside the
            #workspace-row flex row (under the full-width #session-info
            band). Collapsed (the default on first run) renders nothing at
            all -- EXCEPT in editor mode, where this pane IS the workspace
            (tree column + viewer) and the shared dock flag gates the chat
            instead, so the panel mounts whatever the flag says. */}
        <WorkbenchPanel
          collapsed={dockCollapsed && !editorMode}
          width={workbenchSizeAtom()}
          min={WORKBENCH_MIN_WIDTH}
          max={workbenchPanel.maxSize()}
          state={workbenchStore.get()}
          onActivate={(id) => onActivateWorkbenchTab(id)}
          onCloseTab={(id) => onCloseWorkbenchTab(id)}
          onResizeStart={workbenchPanel.onPointerDown}
          onResizeMove={workbenchPanel.onPointerMove}
          // The three gestures that LAND a size also bump the render's width
          // atom (the seam itself stays paint-only): the dock-pin gate
          // re-evaluates on release/reset/arrow-step, never mid-drag.
          onResizeEnd={(e: PointerEvent) => {
            workbenchPanel.onPointerUp(e);
            syncWorkbenchWidth();
          }}
          onResizeKey={(e: KeyboardEvent) => {
            workbenchPanel.onKeyDown(e);
            syncWorkbenchWidth();
          }}
          onResizeReset={(e: MouseEvent) => {
            workbenchPanel.onDoubleClick(e);
            syncWorkbenchWidth();
          }}
          fileTree={{
            tree: fileTree,
            onToggleDir: onTreeToggleDir,
            onOpenFile: onOpenFilePath,
            onRefresh: onTreeRefresh,
            onContextMenu: onFilePathMenu,
          }}
          fileViews={{
            views: fileViews.views,
            onReload: (path: string) => onFileReload(path),
            onMore: onFileMore,
            onLang: onFileViewLang,
            // The editor-core projection: a path with a LIVE session (its
            // read came back complete and within the cap) renders the
            // editor; everything else keeps the read-only viewer, with an
            // honest "over the edit cap" note once the accumulation proved
            // the file too big to edit. Whitespace marks ride the shared
            // pref in BOTH bodies.
            renderBody: (path: string, view: FileViewEntry | undefined) => {
              const session = editorSessions[path];
              if (session !== undefined) {
                return (
                  <FileEditor
                    path={path}
                    session={session}
                    lang={view?.lang ?? guessLang(path)}
                    guessed={guessLang(path)}
                    override={view?.lang}
                    onLang={onFileViewLang}
                    showWs={showWs}
                    onCommit={onEditorCommit}
                    onSave={requestSave}
                    onReload={onFileReload}
                    onToggleWs={onToggleWhitespace}
                    stashOff={stashQuota}
                  />
                );
              }
              const overCap =
                view !== undefined && view.truncated && contentChars(view.lines) > EDIT_CHAR_CAP;
              return (
                <FileView
                  path={path}
                  view={view}
                  onReload={(p: string) => onFileReload(p)}
                  onMore={onFileMore}
                  onLang={onFileViewLang}
                  showWhitespace={showWs}
                  onToggleWhitespace={onToggleWhitespace}
                  imageUrl={fileImageUrl}
                  onImageError={onFileImageError}
                  onImageLoaded={onFileImageLoaded}
                  note={
                    overCap
                      ? "Over the 256 KiB edit cap -- this file stays read-only (Load more still pages the viewer)."
                      : undefined
                  }
                />
              );
            },
          }}
          onOpenFiles={openFilesTab}
          treePin={{
            pinned: treeColumnPinned,
            available: editorMode || treePinWide,
            onToggle: onToggleWorkbenchTreePin,
          }}
          // The tree column's resize seam, wired in BOTH shapes: the docked
          // column is the same column at the dock's left edge (chat) and the
          // workspace's (editor), and it carries one number (--tree-col-width,
          // its own key) in both. Its ceiling is mode-aware (see treeColPanel);
          // the panel mounts the handle only while the column IS docked, so an
          // undocked tree has no seam to drag. The reported width is the
          // SHAPE-clamped number (size vs the live ceiling), because the CSS
          // caps the column the same way: a preference carried in from the
          // wide editor pane must not have the handle claim 480 in a 420 dock.
          treeResize={{
            width: Math.min(treeColPanel.size(), treeColPanel.maxSize()),
            min: TREE_COL_MIN_WIDTH,
            max: treeColPanel.maxSize(),
            onResizeStart: treeColPanel.onPointerDown,
            onResizeMove: treeColPanel.onPointerMove,
            onResizeEnd: treeColPanel.onPointerUp,
            onResizeKey: treeColPanel.onKeyDown,
            onResizeReset: treeColPanel.onDoubleClick,
          }}
        />

        {/* The editor dock's block handle (editor mode only, and a child of
            #workspace-row rather than the dock's own columns: it is anchored
            from the row's right edge by --editor-dock-width, so it tracks
            the block's LEFT border whatever the rail's width is). nearEdge
            grammar: drag LEFT grows the block, RIGHT shrinks it (the viewer
            takes the space). Nothing in render reads D -- the seam's paint
            writes --editor-dock-width plus this handle's aria-valuenow, so
            the handlers bind straight through. */}
        {editorMode ? (
          <div
            id="dock-resize"
            className="vertical-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the right dock"
            aria-valuenow={editorDockPanel.size()}
            aria-valuemin={EDITOR_DOCK_MIN_WIDTH}
            aria-valuemax={editorDockPanel.maxSize()}
            tabindex="0"
            onPointerdown={editorDockPanel.onPointerDown}
            onPointermove={editorDockPanel.onPointerMove}
            onPointerup={editorDockPanel.onPointerUp}
            onPointercancel={editorDockPanel.onPointerUp}
            onKeydown={editorDockPanel.onKeyDown}
            onDblclick={editorDockPanel.onDoubleClick}
          />
        ) : null}
        </div>

        {/* Settings viewer + immediate-save editor dialog (settings button in the
            header). Mounted only while open; Escape closes (or collapses an
            expanded JSON container), ✕ closes, click-outside does NOT (values
            get selected). One mount hook, one import -- the panel is
            self-contained. */}
        {settings.open ? (
          <SettingsViewer
            snapshot={settings.snapshot}
            pending={settings.pending}
            rootRef={settingsRootRef}
            onClose={closeSettings}
            onRefresh={refreshSettings}
            editing={settings.editing}
            pendingSave={settings.pendingSave}
            queuedSaves={settings.queuedSaves}
            editError={settings.editError}
            needsRestart={settings.needsRestart}
            editedKeys={settings.editedKeys}
            query={settings.query}
            category={settings.category}
            onQuery={setSettingsQueryRow}
            onCategory={setSettingsCategoryRow}
            onEdit={startSettingsEditRow}
            onCancelEdit={cancelSettingsEditRow}
            onSaveEdit={saveSettingsEditRow}
            addingList={settings.addingList}
            confirmRemoveKey={settings.confirmRemoveKey}
            listError={settings.listError}
            listBusy={settings.pendingList !== null}
            focusProviderName={settings.focusProviderName}
            onListAddStart={listAddStart}
            onListAddCommit={listAddCommit}
            onListAddCancel={listAddCancel}
            onListRemove={listElementRemove}
            onProviderRemoveArm={providerRemoveArm}
            onProviderRemoveConfirm={providerRemoveConfirm}
            onProviderRemoveCancel={providerRemoveCancel}
          />
        ) : null}

        {/* Theme editor dialog (palette button in the header): mounted only
            while open. customThemes reads localStorage per OPEN render only
            (the dialog is unmounted otherwise, so streaming frames pay
            nothing). Escape steps: disarm delete -> revert draft -> close. */}
        {themeEditor.open ? (
          <ThemeEditor
            activeId={themeId}
            customThemes={loadCustomThemes()}
            state={themeEditor}
            dirty={themeDraftDirty(themeEditor)}
            rootRef={themeRootRef}
            onApply={applyThemeChoice}
            onColor={onThemeColor}
            onName={(text) => themeEditorAtom(setThemeName(themeEditorAtom(), text))}
            onSaveNew={onStartSaveAsNew}
            onCancelNew={() => themeEditorAtom(closeThemeNameEntry(themeEditorAtom()))}
            onSave={onSaveThemeDraft}
            onUpdate={onUpdateThemeDraft}
            onRevert={revertThemeDraft}
            onArmDelete={(id) => themeEditorAtom(armThemeDelete(themeEditorAtom(), id))}
            onConfirmDelete={onConfirmThemeDelete}
            onCancelDelete={() => themeEditorAtom(cancelThemeDelete(themeEditorAtom()))}
            onClose={closeThemeDialog}
          />
        ) : null}
      </div>

      {menu ? <ContextMenu menu={menu} rootRef={contextMenuRef} onClose={dismissContextMenu} /> : null}

      {/* The profile/model combobox popup: the one overlay the controls share,
          mounted at the overlay root (never inside the pill) exactly like the
          context menu above it. Renders nothing unless a control is open. */}
      {ComboboxPopup()}
    </>
  );
}

// ── Init ────────────────────────────────────────────────────────────────────

async function init(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) return;
  // Boot the stored palette onto <html> before the first render. The
  // index.html inline script already did this pre-paint; this is the same
  // value re-applied with the registry's validation behind it.
  themeIdAtom(applyStoredTheme());
  sidebarPanel.restore();
  logsPanel.restore();
  workbenchPanel.restore();
  restoreSubagentsCollapsed();
  restoreSidebarCollapsed();
  restoreWorkbenchTreePinned();
  restoreEditorMode();
  treeColPanel.restore();
  editorDockPanel.restore();
  // First-run default-collapsed: restore() honors a STORED choice ("0"
  // keeps the pane open across visits), but "no key" decodes as expanded
  // and an unopened workbench must never dock itself into the layout. Seed
  // the first visit (or a storage-blocked one) to collapsed once; the write
  // persists, so later visits are decided by restore() alone.
  if (!hasStoredWorkbenchCollapsed()) workbenchPanel.toggle();
  workbenchCollapsedAtom(workbenchPanel.collapsed());
  // The render's width view starts at the restored size (ahead of the first
  // paint, so the dock-pin gate can never flash a button the width refuses).
  workbenchSizeAtom(workbenchPanel.size());
  // Restored tabs reappear BEFORE the first paint (order + active tab from
  // the sessionStorage record; garbage/absent -> zero tabs, silently). The
  // seed runs ahead of the subscriptions so it neither repaints nor rewrites
  // the record it just read; tab content lands through the existing read
  // machinery on the first sessionCreated (see startChat's onSessionCreated).
  seedWorkbenchStoreFromStorage();
  workbenchStore.subscribe(render);
  // The tree follows the active file tab (mark + lazy reveal + scroll; see
  // syncTreeToActiveTab). Registered after the seed so restoring the stored
  // active tab is not a "tab change"; the attach in onSessionCreated runs
  // the first sync for restored tabs.
  workbenchStore.subscribe(syncTreeToActiveTab);
  // Persist on every actual change (open/close/activate -- the store's one
  // notify per change is the trigger; no-ops write nothing).
  workbenchStore.subscribe(() => persistWorkbenchTabs(workbenchStore.get()));
  mounted = mount(<App />, root as unknown as DomNode);
  effect(render, [
    screenAtom,
    ...loginAtoms,
    sessionsAtom,
    logsAtom,
    activeLogIdAtom,
    pinnedIdsAtom,
    contextMenuAtom,
    comboboxAtom,
    liveAnnounceAtom,
    searchAtom,
    logsCollapsedAtom,
    sidebarCollapsedAtom,
    completionAtom,
    attachmentsAtom,
    subagentsCollapsedAtom,
    nowAtom,
    copyFlashAtom,
    workbenchCollapsedAtom,
    workbenchTreePinnedAtom,
    workbenchSizeAtom,
    editorModeAtom,
    settingsAtom,
    fileTreeAtom,
    fileViewsAtom,
    editorSessionsAtom,
    whitespaceOnAtom,
    stashQuotaAtom,
    themeIdAtom,
    themeEditorAtom,
  ]);

  document.addEventListener("keydown", (e: KeyboardEvent) => {
    // Ctrl+Shift+L logs out.
    if (e.ctrlKey && e.shiftKey && (e.key === "L" || e.key === "l")) {
      handleAuthFailure();
    }
  });

  const savedToken = consumeHandoffToken() ?? getStoredToken();
  if (savedToken) {
    if (await verifyToken(savedToken)) {
      activateToken(savedToken);
    }
  } else {
    showLogin();
  }
  // On auto-login the login screen is hidden; focusing its input is a no-op
  // at best and steals focus from the composer UX.
  if (screenAtom() === "login") focusLoginInput();
}

void init();
