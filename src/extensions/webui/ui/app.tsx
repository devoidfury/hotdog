/// <reference lib="dom" />
// Wires login, chat, and sessions together. The JSX tree owns all layout;
// atoms hold view state and a single render() re-renders on change. The
// message list container is handed to the imperative renderer via ref.

import { mount, type Mounted, type DomNode } from "@utils/jsx";
import { SessionInfoBand, ChatHeader } from "./header.tsx";
import { reactiveState, effect, copyText, LOGS_MIN_HEIGHT, WORKBENCH_MIN_WIDTH, WORKBENCH_TREE_PIN_MIN_WIDTH, TREE_COL_MIN_WIDTH, EDITOR_DOCK_MIN_WIDTH } from "./utils.ts";
import {
  layoutAtoms,
  sidebarPanel,
  logsPanel,
  workbenchPanel,
  treeColPanel,
  editorDockPanel,
  sidebarCollapsedAtom,
  restoreSidebarCollapsed,
  onToggleLogs,
  workbenchCollapsedAtom,
  ensureWorkbenchVisible,
  hasStoredWorkbenchCollapsed,
  workbenchTreePinnedAtom,
  restoreWorkbenchTreePinned,
  onToggleWorkbenchTreePin,
  editorModeAtom,
  restoreEditorMode,
  workbenchSizeAtom,
  syncWorkbenchWidth,
  subagentsCollapsedAtom,
  restoreSubagentsCollapsed,
  onToggleSubagents,
  pruneSubagentsCollapsed,
} from "./layout-chrome.ts";
import { createChat, sessionCostAtom } from "./chat/chat.ts";
import { getChat, setChat, getToken, setToken } from "./session.ts";
import { domRef, chatInputEl, messageListRef, inputAreaRef, messageListEl, inputAreaEl } from "./dom-refs.ts";
import { composerForView, ATTACHED_VIEW } from "./chat/chat-view-state.ts";
import {
  LoginScreen,
  focusLoginInput,
  getStoredToken,
  clearStoredToken,
  consumeHandoffToken,
  loginAtoms,
} from "./login.tsx";
import { clearDraft, scheduleDraftSave, cancelDraftSave } from "./composer/draft.ts";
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
import { Sidebar, ContextMenu, type SessionInfo } from "./sidebar/sessions.tsx";
import { Combobox, ComboboxPopup, comboboxAtom } from "./combobox.tsx";
import { type TaskControlWire } from "@extensions/websocket/protocol.ts";
import { applyPinnedFlags, dropPinnedId, pinnedIdsAtom, pinsAtoms } from "./sidebar/pins.ts";
import {
  activeLogIdAtom,
  applyLogsFrame,
  clearLogView,
  dropHeldRow,
  heldLogsCursor,
  logWindowAtoms,
  logsAtom,
  mergeLogRows,
  onCloseLogView,
  onLogsListScroll,
  onOlderLogsPage,
  resetLogsOlderState,
} from "./sidebar/log-window.ts";
import {
  closeSearch,
  closeSearchFromUi,
  onActivateHit,
  onSearchKeydown,
  onSearchQuery,
  onSearchResults,
  openSearch,
  searchAtom,
  searchAtoms,
  searchInputRef,
} from "./sidebar/search-panel.ts";
import {
  contextMenuAtom,
  contextMenuRef,
  dismissContextMenu,
  onLogMenu,
  onSessionMenu,
  onSubagentMenu,
  openTaskRow,
  rowMenuAtoms,
  showCopyToast,
} from "./sidebar/row-menus.ts";
import {
  persistWorkbenchTabs,
  seedWorkbenchStoreFromStorage,
  WorkbenchPanel,
  workbenchStore,
} from "./files/workbench.tsx";
import { FileView, guessLang, type FileViewEntry } from "./files/view.tsx";
import { syntaxEpoch } from "./syntax-load.ts";
import { FileEditor } from "./files/editor/editor.tsx";
import { contentChars, EDIT_CHAR_CAP } from "./files/editor/editor-buffer.ts";
import { SettingsViewer, closeSettingsPanel } from "./settings/panel.tsx";
import {
  settingsAtom,
  settingsAtoms,
  settingsRootRef,
  closeSettings,
  refreshSettings,
  onConfigSnapshot,
  onSetConfigKey,
  onEditConfigList,
  setSettingsQueryRow,
  setSettingsCategoryRow,
  startSettingsEditRow,
  cancelSettingsEditRow,
  saveSettingsEditRow,
  listAddStart,
  listAddCommit,
  listAddCancel,
  listElementRemove,
  providerRemoveArm,
  providerRemoveConfirm,
  providerRemoveCancel,
} from "./settings/settings.ts";
import {
  filesAtoms,
  fileTreeAtom,
  fileViewsAtom,
  editorSessionsAtom,
  whitespaceOnAtom,
  wrapOnAtom,
  stashQuotaAtom,
  flushStashOnLeave,
  hasUnsavedEditors,
  onToggleWhitespace,
  onToggleWrap,
  dispatchAttachTimeFetches,
  openFilesTab,
  revealTaskRunDir,
  onTreeRefresh,
  onTreeToggleDir,
  onListDirReply,
  onReadFileReply,
  onFileOpReply,
  syncTreeToActiveTab,
  onActivateWorkbenchTab,
  onCloseWorkbenchTab,
  onOpenFilePath,
  onPreviewFilePath,
  onFilePathMenu,
  onWorkbenchTabMenu,
  onTreeUploadPicked,
  treeUploadRef,
  fileImageUrl,
  onFileImageError,
  onFileImageLoaded,
  onFileReload,
  onFileMore,
  onFileViewLang,
  requestSave,
  onEditorCommit,
} from "./files/files.ts";
import {
  composerAtoms,
  completionAtom,
  attachmentsAtom,
  sttPhaseAtom,
  DRAFT_LEAVE_EVENT,
  chatInputRef,
  fileInputRef,
  fileInputEl,
  autoResize,
  dismissCompletion,
  composerCaret,
  applyCompletion,
  formatSize,
  removeAttachment,
  onChatSubmit,
  onComposerPaste,
  onComposerDragenter,
  onComposerDragover,
  onComposerDragleave,
  onComposerDrop,
  onComposerDragcancel,
  onFilesPicked,
  onMicMousedown,
  onChatKeydown,
  onProfileChange,
  onModelChange,
  onReasoningChange,
  REASONING_EFFORTS,
  REASONING_SOURCES,
  onCancelSession,
  viewedWorkerTask,
} from "./composer/composer.ts";
import { CommandPalette, closePalette, onSearchFilesReply, openPalette, paletteAtom, setQuickFileOpener } from "./composer/palette.tsx";
import { QueuedBox, queueAtoms } from "./composer/queue-box.tsx";
import { registerFileLinkClicks } from "./chat/file-links.ts";
import {
  buildSessionHash,
  currentHash,
  readWebuiHash,
  writeSessionHash,
  type SessionRoute,
} from "./session-route.ts";
import { isSafeSessionId } from "@core/session/session-id.ts";
import {
  announceBoundary,
  handleVisibilityChange,
  WORKING_EDGE,
  REPLY_COMPLETE_EDGE,
  RUN_FAILED_EDGE,
  CONNECTION_LOST_EDGE,
  WORK_STOPPED_EDGE,
} from "./notify.ts";

type Screen = "login" | "main";

const screenAtom = reactiveState<Screen>("login");
const sessionsAtom = reactiveState<SessionInfo[]>([]);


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

/** Arm "Work stopped" for the announcer's off-edge: composer.onCancelSession
 *  takes this as a parameter; the header Stop button arms directly. */
function armLiveStopped(): void {
  liveStopped = true;
}

// Subagent sidebar rows: nowAtom ticks once per second while a task is live
// so the rows' elapsed clocks refresh (running rows advance, parked and
// finished rows freeze on their own -- see formatElapsed).
const nowAtom = reactiveState<number>(Date.now());
let taskTickTimer: ReturnType<typeof setInterval> | null = null;

function syncTaskTick(): void {
  // adoptedLive cards have no TaskEntry/feed row, so the predicate scans
  // the union the sidebar renders: task feed plus the rows' subagents boards.
  const isLive = (t: { status: string }) => t.status === "running" || t.status === "queued";
  const hasActive =
    (getChat()?.tasksAtom() ?? []).some(isLive)
    || sessionsAtom().some((s) => s.subagents?.some(isLive) === true)
    || logsAtom().some((l) => l.subagents?.some(isLive) === true);
  if (hasActive && taskTickTimer === null) {
    taskTickTimer = setInterval(() => nowAtom(Date.now()), 1000);
  } else if (!hasActive && taskTickTimer !== null) {
    clearInterval(taskTickTimer);
    taskTickTimer = null;
  }
}

let mounted: Mounted | null = null;
let stopChatEffects: (() => void) | null = null;
// The boot deep link, held until the socket is past AUTH (see startChat).
let bootRoute: SessionRoute | null = null;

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
  if (!hasUnsavedEditors()) return;
  e.preventDefault();
  // beforeunload reads returnValue (a string) in addition to preventDefault.
  (e as unknown as { returnValue?: unknown }).returnValue = "";
}
window.addEventListener("beforeunload", guardUnsavedEditorsOnLeave);

// The stash flush half of this leave pair: the doctrine (and why the event
// needs no cancellation) lives with flushStashOnLeave in files/files.ts.
window.addEventListener(DRAFT_LEAVE_EVENT, flushStashOnLeave);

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
  setToken(null);
  const dropped = getChat();
  if (dropped) {
    stopChatEffects?.();
    stopChatEffects = null;
    // The #message-list div outlives the chat (main-ui is only class-hidden),
    // so detach the manager's scroll listener before dropping it; otherwise
    // each login cycle stacks another listener on the same element.
    dropped.messageListAtom()?.destroy();
    dropped.clearTasks();
    dropped.disconnect();
  }
  setChat(null);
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
  // Same for the command palette: its cached names belong to the dropped
  // socket.
  closePalette();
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
  setToken(newToken);
  startChat();
  screenAtom("main");
}

// ── Session routes ──────────────────────────────────────────────────────────
// The one funnel for every `#/session/...` the pane follows: a link in a
// message body, a boot deep link, the header's sub-session controls. The id is
// gated by core's own rule BEFORE it can reach a path (the server re-runs the
// same gate on the frame), and a refusal is a line in the transcript -- the
// honest error any other bad open shows -- never a silent no-op.

function refuseRoute(reason: string): void {
  const list = getChat()?.messageListAtom();
  if (list) list.addSystemMessage(reason);
  else showCopyToast(reason);
}

function openSessionRoute(route: SessionRoute): void {
  const chat = getChat();
  if (!chat) return;
  if (!isSafeSessionId(route.sessionId)) {
    refuseRoute(`Not a session link: ${JSON.stringify(route.sessionId.slice(0, 80))} is not a session id.`);
    return;
  }
  // The bar tells the truth about what is on screen (replaceState: no history
  // entry, so Back never lands somewhere the view cannot re-open).
  writeSessionHash(buildSessionHash(route.sessionId, route.entryIndex));
  // No entry: "go to this session" -- the attach the sidebar's live row
  // performs (a cold id answers the server's own honest "Session not found").
  // An entry: the durable read positioned at it, the only path that can
  // address a message inside a sub-session.
  if (route.entryIndex === null) chat.switchSession(route.sessionId);
  else chat.viewLog(route.sessionId, undefined, route.entryIndex);
}

// ── Chat wiring ─────────────────────────────────────────────────────────────

function startChat(): void {
  setChat(createChat({
    token: getToken(),
    host: window.location.host,
    getMessageListContainer: () => messageListEl,
    getJumpHost: () => inputAreaEl,
    onTaskControl: (r: TaskControlWire) => {
      // Requester-only refusal (steer/Stop). It must not pass silently: an
      // honest system line lands in the transcript that issued the action
      // (the worker-session view -- the only surface that steers).
      if (r.ok) return;
      const word = r.action === "interrupt" ? "Stop" : "Steering";
      getChat()?.messageListAtom()?.addSystemMessage(`${word} refused: ${r.error ?? "no reason given"}`);
    },
    onSessionCreated: ({ sessionId, replayDelta }) => {
      // A delta attach replays only the tail past the cursor, so the existing
      // transcript (its prefix) must survive the switch.
      getChat()!.setSession(sessionId, replayDelta === true);
      getChat()!.listSessions();
      getChat()!.listProfiles();
      clearLogView();
      // The moment the wire is alive: attach-time file dispatch (restored
      // tabs' first pages, the rail's tree re-request, the active-file tree
      // re-mark). The layout read (editor mode / pinned tree rail) rides in;
      // the machinery is files.ts's.
      dispatchAttachTimeFetches(editorModeAtom() || workbenchTreePinnedAtom());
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
      // The pane's merge + paging doctrine lives with the pane
      // (sidebar/log-window.ts); the hub hands over the SESSIONS ids.
      applyLogsFrame(logs, win, delta, new Set(sessionsAtom().map((s) => s.id)));
    },
    onLogRowAdded: (row) => {
      // Targeted demote (dismissSession): the same mergeLogRows rule -- via
      // the shipped comparator (protocol.ts compareLogRowsDesc, the one
      // definition both sides walk by) an idle session's old-ts row enters
      // mid-list at its DESC position and a stale overlapping copy rides
      // exactly once, the fresh copy winning. The pinned float above the day
      // rows stays the renderer's job (sortPinned).
      dropHeldRow(row.id);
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
      dropHeldRow(sessionId);
    },
    onLogPins: (pinnedIds) => {
      // The COMPLETE pin-store set (both sections): marks re-derive
      // wholesale, so a mark whose row sits off-screen (held page, un-paged
      // history) dies with the frame too -- the same sweep the base-frame
      // path runs, with no row payload.
      pinnedIdsAtom(new Set(pinnedIds));
    },
    onOlderLogs: onOlderLogsPage,
    onLogViewed: (logId, entries, entryBase) => {
      activeLogIdAtom(logId);
      // Re-render both lists so the active log is highlighted.
      getChat()?.listLogs(heldLogsCursor());
      getChat()?.listSessions();
      const messageList = getChat()?.messageListAtom();
      if (messageList) {
        messageList.clear();
        messageList.renderLogEntries(entries, entryBase);
      }
      // A PEEK just landed: hand focus to the Take over claim, the one
      // decision the pane offers (it rides the atom flipped BEFORE this
      // callback; the search-hit path gave the chip the interim focus).
      if ((getChat()?.sessionViewAtom() ?? ATTACHED_VIEW).mode === "peeking") {
        queueMicrotask(() => document.getElementById("peek-takeover-btn")?.focus());
      }
    },
    onLogDeleted: (logId) => {
      dropPinnedId(logId);
      // A held older-page row for the dead log must not resurrect on the
      // next base-frame merge (the server stopped listing it; only the
      // client's page memory still has it).
      dropHeldRow(logId);
      if (activeLogIdAtom() === logId) {        // The viewed log died: restore the live transcript the same way
        // closing the log view does (re-attach replays it), so a deleted
        // log's entries can never sit on screen while live events
        // un-suppress beneath them.
        onCloseLogView();
      } else {
        getChat()?.listLogs(heldLogsCursor());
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
    onSearchFiles: onSearchFilesReply,
    onReadFile: onReadFileReply,
    onFileOp: (id, res) => onFileOpReply(id, res, ensureWorkbenchVisible),
    onAuthFailure: handleAuthFailure,
    onWorkingMapChange: () => {
      // Re-poll so the sidebar's per-session working indicators refresh.
      getChat()?.listSessions();
    },
    onRunError: () => {
      // Arm the failure terminal only while a run is actually in flight: an
      // idle command error has no off-edge to consume the marker, and a stale
      // one would mislabel the next real completion.
      if (getChat()?.workingAtom()) liveFailed = true;
    },
  }));

  // Re-render on any chat atom change; also refresh the sidebar when the
  // model changes, and pull profiles once connected. Streaming output must
  // NEVER land in this list: transcript frames go straight from chat.ts into
  // the MessageListManager's imperative DOM path (the viewed worker's own
  // tail included, since the collapse onto session views), so a session streaming hundreds of
  // deltas per second repaints nothing here -- the
  // sidebar rows refresh on tasksAtom (per taskUpdate) and the 1 s tick.
  stopChatEffects = effect(render, [
    getChat()!.connectedAtom,
    getChat()!.workingAtom,
    getChat()!.sessionIdAtom,
    getChat()!.modelsAtom,
    getChat()!.currentModelAtom,
    getChat()!.reasoningEffortAtom,
    getChat()!.reasoningSourceAtom,
    getChat()!.profilesAtom,
    getChat()!.currentProfileAtom,
    getChat()!.tasksAtom,
    getChat()!.catchupAtom,
    getChat()!.sessionKindAtom,
    getChat()!.sttEnabledAtom,
    getChat()!.toolExecAtom,
    getChat()!.hideThinkingAtom,
    sttPhaseAtom,
  ]);
  const stopModelRefresh = getChat()!.currentModelAtom.effect(() => {
    getChat()?.listSessions();
  });
  const stopProfilesRefresh = getChat()!.connectedAtom.effect(() => {
    if (getChat()?.connectedAtom()) getChat()!.listProfiles();
  });
  // The boot deep link, applied once on the first connected frame: nothing may
  // ride the socket before AUTH, and the pane must exist to receive it.
  const stopBootRoute = getChat()!.connectedAtom.effect(() => {
    if (!getChat()?.connectedAtom() || bootRoute === null) return;
    const route = bootRoute;
    bootRoute = null;
    openSessionRoute(route);
  });
  // Elapsed-time tick only while a task is live (idle sessions burn nothing).
  const stopTaskTick = getChat()!.tasksAtom.effect(syncTaskTick);
  // The nested boards ride the SESSIONS/log payloads, not the task feed:
  // row arrival/settle must re-evaluate the arming.
  const stopTaskTickRows = sessionsAtom.effect(syncTaskTick);
  const stopTaskTickLogs = logsAtom.effect(syncTaskTick);
  syncTaskTick();
  // Per-card subagents collapse keeps only ids with a live row: a deleted
  // session/log (or a cold row scrolled out of the loaded window) must not
  // leave its mark in the stored set forever.
  const pruneSubagentsView = (): void =>
    pruneSubagentsCollapsed([
      ...sessionsAtom().map((s) => s.id),
      ...logsAtom().map((l) => l.id),
    ]);
  const stopSubagentsPruneRows = sessionsAtom.effect(pruneSubagentsView);
  const stopSubagentsPruneLogs = logsAtom.effect(pruneSubagentsView);
  // aria-live narration of the attached session's working run (audit 1.1).
  // The reactiveState primitive fires only on a real change, so every effect
  // run IS a boundary. The off-edge reads its terminal marker first (local
  // Stop, server error), then the socket truth (connectedAtom); only a turn
  // that ended by finishing while connected claims "Reply complete".
  const stopLiveAnnounce = getChat()!.workingAtom.effect(() => {
    const w = getChat()?.workingAtom() ?? false;
    if (w) {
      liveAnnounceAtom(WORKING_EDGE);
      announceBoundary(WORKING_EDGE);
      return;
    }
    const stopped = liveStopped;
    const failed = liveFailed;
    liveStopped = false;
    liveFailed = false;
    const edge = stopped
      ? WORK_STOPPED_EDGE
      : failed
        ? RUN_FAILED_EDGE
        : (getChat()?.connectedAtom() ?? false)
          ? REPLY_COMPLETE_EDGE
          : CONNECTION_LOST_EDGE;
    liveAnnounceAtom(edge);
    // The hidden-tab sinks consume this exact string (notify.ts).
    announceBoundary(edge);
  });
  const prevStop = stopChatEffects;
  stopChatEffects = () => {
    prevStop();
    stopModelRefresh();
    stopProfilesRefresh();
    stopBootRoute();
    stopTaskTick();
    stopTaskTickRows();
    stopTaskTickLogs();
    stopSubagentsPruneRows();
    stopSubagentsPruneLogs();
    stopLiveAnnounce();
  };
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
// Header fingerprint badge: copy the FULL session id (the message-footer
// .footer-copy idiom, rows/footer-row.tsx mountFooterBar -- copyText's seam
// and a transient confirmed flash on the same 1.2s budget; the check rides a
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
// Boot applies the stored pref (init) after the theme-bootstrap.js mirror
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

/** One settings fact in a subagent view: the name, then the value the
 *  WORKER's own attach attested (sessionCreated reads the task agent, never
 *  the parent's). Read-only because the server refuses these writes for a
 *  worker row (R4). An unattested value reads "unset", the house word
 *  /reasoning already uses -- never a guessed default. */
function SubagentReadout(p: { id: string; name: string; value: string | null }) {
  const value = p.value === null || p.value === "" ? null : p.value;
  return (
    <span id={p.id} className="subagent-readout">
      <span className="subagent-readout-name">{p.name}</span>
      <span className={value === null ? "subagent-readout-value unset" : "subagent-readout-value"}>
        {value ?? "unset"}
      </span>
    </span>
  );
}

// ── View ────────────────────────────────────────────────────────────────────

function App() {
  const screen = screenAtom();
  const connected = getChat()?.connectedAtom() ?? false;
  const activeLogId = activeLogIdAtom();
  // Worker-session view (the attach's kind; the header label, the chrome
  // hide-outs and the composer's steering posture all read it) and the
  // ticker row that names it (the steer/Stop target; evicted rows label
  // from the bare session id).
  const subagentView = (getChat()?.sessionKindAtom() ?? null) === "subagent";
  // The combobox controls' current values (server truth: sessionCreated /
  // profileSwitched / sessionState frames write these atoms, and the trigger
  // display follows every patch -- the native selects' imperative value pin
  // (syncSelects) was exactly this job and is gone).
  const currentProfile = getChat()?.currentProfileAtom() ?? "";
  const currentModel = getChat()?.currentModelAtom() ?? "";
  // null (unset) displays as the command's own "unset" option: same pick
  // re-sends nothing, and the value round-trips through /reasoning unset.
  const reasoningEffort = getChat()?.reasoningEffortAtom() ?? null;
  const reasoningSource = getChat()?.reasoningSourceAtom() ?? null;
  // The answering rung, painted as the pill's suffix; an unknown wire
  // vocabulary paints nothing rather than a wrong word.
  const reasoningSourceInfo = reasoningSource
    ? (REASONING_SOURCES[reasoningSource] ?? undefined)
    : undefined;
  // The composer's working posture is the ATTACHED session's (literally
  // true since the pane IS the session): the
  // worker-row attach answers `working` with the task's inRun (the live
  // check), so the button starts honest and can never claim a turn the
  // server never attested (deliberately not optimistic: taskInterrupt can be
  // refused, and a refused Stop must not leave a lying button).
  const working = getChat()?.workingAtom() ?? false;
  // THE named session-view state (chat.ts): attached (live session, the
  // default), peeking (read-only look at another live session's history),
  // observing (durable-log read). Every read-only decision -- composer,
  // banner, fence strip, file drops -- derives from this ONE state via the
  // pure composerForView; no parallel ad-hoc disables exist any more.
  const view = getChat()?.sessionViewAtom() ?? ATTACHED_VIEW;
  const composer = composerForView(view, connected);
  // A cold log / a peek is a read-only record; a worker-session view is a
  // LIVE view: the composer stays operable and STEERS the task. The fence strip and file drops stay inert in every
  // non-writing view: they act on the ATTACHED session, which is not what
  // the pane is showing (and are refused for a worker row outright).
  const browseView = view.mode !== "attached" || view.workerView;
  const sessionId = getChat()?.sessionIdAtom() ?? null;
  // Active color theme (localStorage view setting, see theme-pref.ts); the
  // title names the palette on screen, the click opens the theme editor.
  const themeId = themeIdAtom();
  const themeTitle = `Theme: ${labelForTheme(themeId)} -- click to edit themes`;
  const themeEditor = themeEditorAtom();
  const menu = contextMenuAtom();
  const completionMenu = completionAtom();
  const attachments = attachmentsAtom();
  const allTasks = getChat() ? getChat()!.tasksAtom() : [];
  const sttPhase = sttPhaseAtom();
  const settings = settingsAtom();
  // Workbench file-tab bodies read their state here (atoms flip on WS
  // replies; the coalesced render repaints the pane).
  const fileTree = fileTreeAtom();
  const fileViews = fileViewsAtom();
  const editorSessions = editorSessionsAtom();
  const showWs = whitespaceOnAtom();
  const wrapOn = wrapOnAtom();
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
        {getChat()?.versionSkewAtom() && !versionSkewDismissedAtom() ? (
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
        <SessionInfoBand themeOpen={themeEditor.open} themeTitle={themeTitle} onOpenTheme={openThemeDialog} />

        {/* The editor-mode class is the ONLY structural change on a flip:
            styles.css re-orders the row and re-homes the dock width (see the
            CHAT/EDITOR MODE block). DOM identity never changes, so the
            imperatively-rendered transcript rides along untouched. */}
        <div id="workspace-row" className={editorMode ? "editor-mode" : undefined}>
        <Sidebar
          sessions={sessionsAtom()}
          activeSessionId={sessionId}
          workingMap={getChat()?.sessionWorkingMap ?? new Map()}
          logs={logsAtom()}
          activeLogId={activeLogId}
          pinnedIds={pinnedIdsAtom()}
          onCreate={() => getChat()?.createSession({})}
          onSwitch={(id) => {
            // Clicking the active session only matters in a browse mode
            // (log view or a subagent transcript): it switches back.
            if (id === sessionId && !browseView) return;
            getChat()?.switchSession(id);
          }}
          onCancel={(id) => onCancelSession(id, armLiveStopped)}
          onViewLog={(id) => getChat()?.viewLog(id)}
          onOpenTask={(_id, task) => openTaskRow(task)}
          onTaskMenu={(e, t, rowEl) => onSubagentMenu(e, t, rowEl, (p) => revealTaskRunDir(p, ensureWorkbenchVisible))}
          onToggleSubagents={onToggleSubagents}
          tasks={allTasks}
          catchupIds={getChat()?.catchupAtom() ?? new Set()}
          subagentsCollapsed={subagentsCollapsedAtom()}
          now={nowAtom()}
          onSessionMenu={(e, s, rowEl) => onSessionMenu(e, s, rowEl, (id) => onCancelSession(id, armLiveStopped))}
          onLogMenu={onLogMenu}
          search={searchAtom()}
          searchInputRef={searchInputRef}
          onOpenSearch={openSearch}
          onCloseSearch={closeSearchFromUi}
          onSearchQuery={onSearchQuery}
          onSearchKeydown={onSearchKeydown}
          onActivateHit={(hit) => onActivateHit(hit, logsPanel)}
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
          <ChatHeader copyFlash={copyFlashAtom()} onCopySessionId={onCopySessionId} />
          {/* Imperatively managed by MessageListManager via ref (streaming markdown). */}
          <div id="message-list" ref={messageListRef}></div>

          {/* A worker-session view is NOT read-only (composer steers the
              task); only a browsed cold log locks the input area. The
              refused affordances (profile/model switching, attachments)
              never render as CONTROLS in a worker view (N2) -- the chrome
              must not offer what the server refuses. */}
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
              {/* No completion menu while the palette is open (render gate;
                  the reply callback drops it too). */}
              {completionMenu && !paletteAtom() ? (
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
              {/* Ctrl+K palette (composer/palette.tsx). Never on login: a
                  mounted-while-inert overlay would steal the form's focus. */}
              {screen === "login" ? null : <CommandPalette />}
              {screen === "login" ? null : <QueuedBox />}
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
                {getChat()?.sttEnabledAtom() ? (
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
                {/* Profile/model/reasoning writes are refused for a worker row
                    server-side (R4), so the switchers never render here (N2):
                    the three facts show as read-only readouts instead, fed by
                    the SAME atoms the comboboxes read -- the worker's own
                    sessionCreated (or, on the cold route, the logViewed
                    frame's attestation) and its sessionState pushes, never
                    the parent's. Searchable comboboxes replaced the native
                    selects (long lists filter by typing); the ids ride the
                    trigger button: same chips, CSS and test pins on the
                    button semantics. The disabled lock is defense in depth:
                    a picker's handlers address the ATTACHED session, never
                    the pane's subject, so in any non-attached view the
                    switchers must be inert even if some path left them
                    mounted (the readouts replace them in the worker view). */}
                {subagentView ? (
                  <SubagentReadout id="profile-readout" name="Profile" value={currentProfile} />
                ) : (
                  <label id="profile-selector" className="profile-selector">
                    {/* Label text is screen-reader-only (house .visually-hidden
                        clip: keeps the accessible name, drops the visible
                        "Profile:"). */}
                    <span className="visually-hidden">Profile</span>
                    <Combobox
                      id="profile-select"
                      label="Profile"
                      value={currentProfile}
                      options={getChat() ? Object.keys(getChat()!.profilesAtom()) : []}
                      disabled={view.mode !== "attached"}
                      onSelect={onProfileChange}
                    />
                  </label>
                )}
                {subagentView ? (
                  // "?" is the server's "no model attested" sentinel
                  // (session-created.ts): it reads as unset, not as a model.
                  <SubagentReadout
                    id="model-readout"
                    name="Model"
                    value={currentModel === "?" ? null : currentModel}
                  />
                ) : (
                  <label id="model-selector" className="model-selector">
                    <span className="visually-hidden">Model</span>
                    <Combobox
                      id="model-select"
                      label="Model"
                      value={currentModel}
                      options={getChat()?.modelsAtom() ?? []}
                      disabled={view.mode !== "attached"}
                      onSelect={onModelChange}
                    />
                  </label>
                )}
                {subagentView ? (
                  <SubagentReadout id="reasoning-readout" name="Reasoning" value={reasoningEffort} />
                ) : (
                  <label id="reasoning-selector" className="reasoning-selector">
                    <span className="visually-hidden">Reasoning</span>
                    <Combobox
                      id="reasoning-select"
                      label="Reasoning"
                      value={reasoningEffort ?? "unset"}
                      options={REASONING_EFFORTS}
                      disabled={view.mode !== "attached"}
                      onSelect={onReasoningChange}
                    />
                    {reasoningSourceInfo ? (
                      <span className="reasoning-source" title={reasoningSourceInfo.title}>
                        {reasoningSourceInfo.word}
                      </span>
                    ) : null}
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
                        if (stopTask !== null) getChat()?.interruptTask(stopTask.taskId);
                        else getChat()?.cancel();
                        return;
                      }
                      // Same user-initiated-end marker as the row/menu Stop
                      // (onCancelSession): chat.cancel flips working itself,
                      // so arm before handing it the click.
                      if (getChat()?.workingAtom()) liveStopped = true;
                      getChat()?.cancel();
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
          onPromoteTab={(id) => workbenchStore.promote(id)}
          onTabContextMenu={onWorkbenchTabMenu}
          onReorder={(dragId: string, targetId: string) => workbenchStore.move(dragId, targetId)}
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
            // Single click browses (preview); the double-click promotes the
            // tab the clicks already opened -- a pure flag flip, no reopen.
            onOpenFile: (path: string) => onPreviewFilePath(path, ensureWorkbenchVisible),
            onOpenFilePermanent: (path: string) => workbenchStore.promote(path),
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
                    wrap={wrapOn}
                    onCommit={(path, session) => onEditorCommit(path, session, render)}
                    onSave={requestSave}
                    onReload={onFileReload}
                    onToggleWs={onToggleWhitespace}
                    onToggleWrap={onToggleWrap}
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
  // theme-bootstrap.js script already did this pre-paint; this is the same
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
  // One delegated click sink for every openable path in the transcript; all
  // opens ride the SAME funnel the file tree uses (tab, fetch, honest error;
  // the workbench opens when collapsed).
  registerFileLinkClicks(root, {
    openPath: (path: string) => onOpenFilePath(path, ensureWorkbenchVisible),
    revealDir: (path: string) => revealTaskRunDir(path, ensureWorkbenchVisible),
    notice: showCopyToast,
    openSession: (route: SessionRoute) => openSessionRoute(route),
  });
  // The palette's files mode opens through this same funnel.
  setQuickFileOpener((path: string) => onOpenFilePath(path, ensureWorkbenchVisible));
  effect(render, [
    screenAtom,
    ...loginAtoms,
    sessionsAtom,
    ...logWindowAtoms,
    ...pinsAtoms,
    ...rowMenuAtoms,
    comboboxAtom,
    liveAnnounceAtom,
    ...searchAtoms,
    ...layoutAtoms,
    ...composerAtoms,
    ...queueAtoms,
    sessionCostAtom,
    nowAtom,
    copyFlashAtom,
    ...settingsAtoms,
    ...filesAtoms,
    themeIdAtom,
    themeEditorAtom,
    // Lazy tokenizer chunks: a lang landing repaints the viewer/editor
    // (identity-flip re-scan, see ui/syntax-load.ts).
    syntaxEpoch,
  ]);

  document.addEventListener("keydown", (e: KeyboardEvent) => {
    // Ctrl+Shift+L logs out.
    if (e.ctrlKey && e.shiftKey && (e.key === "L" || e.key === "l")) {
      handleAuthFailure();
    }
    // Ctrl+K toggles the palette. One chord, this one handler (the
    // textarea's keydown bubbles here too); preventDefault kills the
    // browser's own Ctrl+K, and e.repeat must not flip-flop the overlay.
    if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      if (e.repeat || screenAtom() === "login") return;
      if (paletteAtom()) closePalette();
      else {
        // The completion menu never sits under the palette.
        dismissCompletion();
        openPalette();
      }
    }
  });

  // Returning to the tab clears notify.ts's badge/favicon sinks.
  document.addEventListener("visibilitychange", handleVisibilityChange);

  // The deep link is read BEFORE the handoff scrub: consumeHandoffToken spends
  // the fragment (its token must not outlive the address bar), and a route
  // riding beside it would be spent with it.
  const hash = readWebuiHash(currentHash());
  if (hash.routeError !== null) refuseRoute(hash.routeError);
  bootRoute = hash.route;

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
