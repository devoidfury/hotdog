/// <reference lib="dom" />
// Chat view: WS client + message routing; atoms expose state to the JSX app.
// The frame contract (envelope types + the ServerMessage union) lives in
// chat-messages.ts; the pane view posture and composer rule in
// chat-view-state.ts.

import { reactiveState, Atom } from "../utils.ts";
import { loadRespectIgnores } from "../ignores-pref.ts";
import {
  appendOutbox,
  loadOutbox,
  outboxSessions,
  pruneExpiredOutbox,
  removeOutbox,
  OUTBOX_MAX,
} from "../composer/outbox.ts";
import { createMessageList, MessageListManager } from "./message-list.ts";
import { versionSkews } from "../build-info.ts";
import { loadHideThinking, saveHideThinking } from "../thinking-pref.ts";
import {
  isCatchupActivity,
  isSettledRow,
  loadCatchupDots,
  loadCatchupViewed,
  saveCatchupDots,
  saveCatchupViewed,
} from "./catchup.ts";
import type { UiImage } from "./message-list.ts";
import type { LogInfo, SessionInfo } from "../sidebar/sessions.tsx";
import {
  normalizeLogListCursor,
  type CompletionItem,
  type LogEntry,
  type LogsListWindowMeta,
  type LoadOlderLogsPage,
  type ServerMessage,
} from "./chat-messages.ts";
import {
  ATTACHED_VIEW,
  MATCH_UNREACHABLE_NOTE,
  entryUnreachableNote,
  type SeekTarget,
  type SessionViewState,
  type SubSessionNav,
  type SubSessionRange,
} from "./chat-view-state.ts";
import { questionHeld, questionAnswered } from "../notify.ts";
import { ingestQueue } from "../composer/queue-box.tsx";
import type {
  UploadFileWire,
  TaskInfoWire,
  TaskControlWire,
  TranscribeRequestWire,
  SearchHitWire,
  ConfigEditPayload,
  ConfigListOp,
  ConfigSnapshotResultWire,
  SetConfigKeyResultWire,
  EditConfigListResultWire,
  ListDirResultWire,
  SearchFilesResultWire,
  ReadFileResultWire,
  FileOpResultWire,
  LogListCursorWire,
} from "@extensions/websocket/protocol.ts";
import {
  attachStatusTransport,
  ingestWorkspaceStatus,
  resolveWorkspaceBlob,
} from "../files/status.ts";


// The core logger touches process.*, which doesn't exist in the browser.
const logger = {
  error: (msg: string, data?: unknown) => {
    console.error("[chat]", msg, data || "");
  },
  warn: (msg: string, data?: unknown) => {
    console.warn("[chat]", msg, data || "");
  },
};

export type ProfileInfo = {
  body: string;
  model: string | null;
};
const profilesAtom = reactiveState<Record<string, ProfileInfo>>({});
const currentProfileAtom = reactiveState<string>("default");

// Effective reasoning effort (server truth: the Agent's resolution chain,
// carried by sessionCreated and sessionState key
// "effectiveReasoningEffort").
// null = unset: effort omitted from requests. reasoningSourceAtom carries
// the answering rung ("override" | "profile" | "model") for the pill's
// attribution suffix. The pill displays/switches the value via the
// /reasoning slash command.
const reasoningEffortAtom = reactiveState<string | null>(null);
const reasoningSourceAtom = reactiveState<string | null>(null);

// Server has an STT backend configured (mirrors the sttEnabled flag carried
// by every sessionCreated payload; drives the push-to-talk button).
const sttEnabledAtom = reactiveState<boolean>(false);

// Tool execution plane posture, carried by the same sessionCreated
// payload as sttEnabled: "worker (fence: none)", "inline (unfenced)", plus a
// degraded marker. Empty until the first attach.
const toolExecAtom = reactiveState<string>("");

// Session cost strip (the chat header): the costUsd of the LAST routed
// TOKEN_USAGE frame, server-attested and present only when the daemon's
// modelPricing prices the session's model. Session totals, so the newest
// frame is the running truth and a replay's last usage frame restores it.
export const sessionCostAtom = reactiveState<string | null>(null);

// ── Subagent ticker (sidebar rows; see ./subagents.tsx) ───────────────────
// Broadcast feed (S2C taskList/taskUpdate), deliberately kept outside the
// App tree: tasksAtom alone feeds the sidebar rows. The transcript is a
// plain SESSION view: a live worker row opens via switchSession,
// a settled/durable one via viewLog -- no second transcript surface, no
// relay buffer. The kind/parent atoms below are the chrome's only signal.
const tasksAtom = reactiveState<TaskInfoWire[]>([]);
// The ATTACHED view's kind ("subagent" on a worker-row attach; null for an
// interactive session) and its delegating manager, both from the
// sessionCreated payload (additive fields). Every attach rewrites them;
// the app reads them for the header label, the chrome hide-outs, the steer
// posture, and the leave affordance.
const sessionKindAtom = reactiveState<string | null>(null);
const sessionParentAtom = reactiveState<string | null>(null);

/** Fold one task row into the feed; the PREVIOUS held row comes back (undefined
 *  on first sight) so the caller can diff the transition. */
function upsertTask(info: TaskInfoWire): TaskInfoWire | undefined {
  const tasks = tasksAtom().slice();
  const i = tasks.findIndex((t) => t.taskId === info.taskId);
  const prev = i >= 0 ? tasks[i] : undefined;
  if (i >= 0) tasks[i] = info;
  else tasks.push(info);
  tasksAtom(tasks);
  return prev;
}

/** Drop the ticker: the module-global feed must not outlive the socket. */
function clearTasks(): void {
  tasksAtom([]);
}
// Explicit session name for the active session; null = show the short id.
const sessionTitleAtom = reactiveState<string | null>(null);

// Transcript-changing events (server to client). Any arriving after an
// attach's cursor report marks the transcript dirty: the next reconnect does
// a full replay, not a delta from the stored cursor.
const CONVERSATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "userMessage",
  "assistantMessage",
  "thinking",
  "toolCall",
  "toolResult",
  "streamingChunk",
  "streamingReasoningChunk",
  "question",
  "questionAnswered",
  "compacting",
  "commandResult",
  "compactionResult",
  "systemMessage",
]);

// Stand-in manager while the cold-log browse mode is on: every live-session
// transcript write is dropped. The socket stays attached to its live session,
// and live events must not append beneath the browsed window (see
// viewedLogId in createChat). Explicit (not a Proxy) so the compiler catches
// any MessageListManager method added without a no-op here.
const LOG_VIEW_SINK: MessageListManager = {
  handleUserMessage: () => {},
  handleAssistantMessage: () => {},
  handleStreamingChunk: () => {},
  handleStreamingReasoningChunk: () => {},
  handleStreamingToolCall: () => {},
  setRequestPending: () => {},
  handleStreamReset: () => {},
  handleAssistantTextReplaced: () => {},
  handleThinking: () => {},
  handleToolCall: () => {},
  handleToolResult: () => {},
  handleCompacting: () => {},
  handleCommandResult: () => {},
  handleQuestion: () => {},
  setQuestionReadOnly: () => {},
  setEditAffordances: () => {},
  settleEdit: () => false,
  handleQuestionAnswered: () => {},
  handleTaskProgress: () => {},
  handleTokenUsage: () => {},
  handleCompactionResult: () => {},
  handleSessionState: () => {},
  setHideThinking: () => {},
  handleError: () => {},
  finalizeAssistant: () => {},
  noteWorking: () => {},
  clear: () => {},
  addSystemMessage: () => {},
  handleSystemMessage: () => {},
  destroy: () => {},
  renderLogEntries: () => {},
  renderOlderEntries: () => {},
  setHasOlder: () => {},
  revealMatch: () => false,
  revealEntryIndex: () => false,
  showAttachUnavailable: () => {},
};

interface ChatConfig {
  token: string | null;
  host?: string;
  /** The #message-list element, handed out by the JSX tree via ref. */
  getMessageListContainer: () => HTMLElement | null;
  /** Host for the jump-to-bottom button (the #input-area seam). Resolved
   *  once, when setSession first builds the manager. */
  getJumpHost?: () => HTMLElement | null;
  onSessionCreated?: (data: { sessionId: string; replayDelta?: boolean }) => void;
  onSessionsUpdate?: (sessions: SessionInfo[], activeSessionId: string | null) => void;
  /** RECENT LOGS frame, both postures (head + pinnedLogs merged and
   *  deduped by id here, in wire-arrival order). `delta` marks a full:false
   *  frame: rows strictly newer than the held cursor, already gated by the
   *  gen watermark above -- the app PREPENDS and keeps its paging seam.
   *  On a delta the window carries only pinnedIds (the frame ships no
   *  seam; the app's held one stands). */
  onLogsUpdate?: (logs: LogInfo[], window: LogsListWindowMeta, delta: boolean) => void;
  /** Reply to loadOlderLogs (the sidebar's older page); the app drops it
   *  when the request id is stale (the searchLogs doctrine). */
  onOlderLogs?: (requestId: number | undefined, page: LoadOlderLogsPage) => void;
  /** Targeted membership add (logRowAdded push, watermark-checked): the app
   *  inserts the row by the shared DESC comparator (mid-list for old-ts
   *  demotes) and dedupes by id. */
  onLogRowAdded?: (row: LogInfo) => void;
  /** Targeted membership removal (logRowRemoved push, watermark-checked):
   *  the app prunes the id from its list and its held older pages; the
   *  paging seam stands (value-based cursor). */
  onLogRowRemoved?: (sessionId: string) => void;
  /** Complete pin-store attestation (logPins): the app replaces its pin
   *  marks wholesale (off-screen marks included -- the set is the truth). */
  onLogPins?: (pinnedIds: string[]) => void;
  /** Durable-log read landed. `entryBase` is the FULL-LOG index of
   *  entries[0] (undefined when the frame attests no position): the app
   *  stamps the rendered rows with it so a deep link can land on one. */
  onLogViewed?: (logId: string, entries: LogEntry[], entryBase?: number) => void;
  onLogDeleted?: (logId: string) => void;
  /** Reply to searchLogs; the app drops it when the request id is stale. */
  onSearchResults?: (requestId: number | undefined, query: string, results: SearchHitWire[]) => void;
  /** Reply to configSnapshot (settings viewer); the app drops it when the
   *  request id is stale (same doctrine as onSearchResults). */
  onConfigSnapshot?: (requestId: number | undefined, snapshot: ConfigSnapshotResultWire) => void;
  /** Reply to setConfigKey (settings editor); the app drops it when the
   *  write-request id is stale (the save sequence is its own counter, so a
   *  snapshot refresh cannot collide with it). */
  onSetConfigKey?: (requestId: number | undefined, result: SetConfigKeyResultWire) => void;
  /** Reply to editConfigList (provider add/remove); the app drops it when
   *  the list-request id is stale (its own sequence, same doctrine). */
  onEditConfigList?: (requestId: number | undefined, result: EditConfigListResultWire) => void;
  /** Reply to listDir (workbench file tree); the tree state drops stale ids
   *  by its own pending map (the settings-viewer precedent). */
  onListDir?: (requestId: number | undefined, result: ListDirResultWire) => void;
  /** Reply to searchFiles (palette files mode); the palette drops stale ids
   *  by its own sequence. */
  onSearchFiles?: (requestId: number | undefined, result: SearchFilesResultWire) => void;
  /** Reply to readFile (workbench file viewer); same stale-drop doctrine. */
  onReadFile?: (requestId: number | undefined, result: ReadFileResultWire) => void;
  /** Reply to the write family (createFile/createDir/renamePath/deletePath/
   *  saveFile); one envelope, the request id names the op. The app matches
   *  replies against its own op sequence (the settings-editor precedent). */
  onFileOp?: (requestId: number | undefined, result: FileOpResultWire) => void;
  /** Broadcast notice that a session died (the app drops its stale pin). */
  onSessionDeleted?: (sessionId: string) => void;
  onAuthFailure?: () => void;
  onWorkingMapChange?: () => void;
  /** The server's error frame landed (case "error"). Fired BEFORE the working
   *  flip so the app's aria-live off-edge can read the terminal signal and
   *  say "Run failed" instead of claiming a completion (the doctrine of
   *  message-list.ts handleError: an errored turn is neither completed nor
   *  stopped). UI-layer notice only -- the frame itself is untouched. */
  onRunError?: () => void;
  /** Requester-only taskControl reply landed (steer/interrupt outcome).
   *  The app toasts refusals; acceptances need no notice (the change rides
   *  taskUpdate, and a live steer's echo rides the worker's own stream). */
  onTaskControl?: (r: TaskControlWire) => void;
}

export interface ChatController {
  connect: () => void;
  disconnect: () => void;
  /** "sent": frame hit the socket; "queued": durably queued while
   *  disconnected (flushed FIFO on reconnect); "refused": nothing
   *  persisted -- the composer must keep its text. */
  sendMessage: (content: string, files?: UploadFileWire[], steer?: boolean) => "sent" | "queued" | "refused";
  sendSlashCommand: (command: string) => boolean;
  /**
   * Edit-and-resend one of this browser's prompts (and the failed turn's
   * retry, the same call with the prompt's original text): one editResend
   * frame, correlated by requestId. Live-only -- a disconnected or mid-run
   * click refuses visibly (an honest system row) and sends nothing.
   */
  editResend: (clientMessageId: string, content: string) => boolean;
  /** Cancel ONE queued item (queue box): C2S queueCancel, correlated by
   *  requestId; the pushed queueUpdate frames re-attest the view. */
  queueCancel: (id: string) => void;
  /** Replace ONE queued item's content in place (queue box): C2S queueEdit,
   *  same correlation and re-attestation. */
  queueEdit: (id: string, content: string) => void;
  cancel: () => void;
  /** Flip the attached session's exec-fence policy (header strip toggle). */
  setExecFencePolicy: (policy: "off" | "probe") => void;
  createSession: (opts?: Record<string, unknown>) => void;
  /** Attach the socket (and the pane) to a live session. `subagent: true`
   *  marks a worker-row open: if the attach fails, the pane shows the honest
   *  fallback card (View log / Close) instead of a raw error bubble. */
  switchSession: (sessionId: string, opts?: { subagent?: boolean }) => void;
  deleteSession: (sessionId: string) => void;
  /** Tear down an idle live session; the log survives and the row demotes to Recent Logs. */
  dismissSession: (sessionId: string) => void;
  renameSession: (sessionId: string, newName: string) => void;
  /** Flip a row's server-persisted pin (id may name a live session or a cold log). */
  setPinned: (sessionId: string, pinned: boolean) => void;
  listSessions: () => void;
  /** Refresh the RECENT LOGS list. With a `since` cursor (the newest row
   *  the pane holds) the request is DELTA-cost -- but only while this
   *  socket holds a trusted gen watermark; without one (fresh socket, or a
   *  re-attestation already in flight's wake) the `since` is dropped and
   *  the reply is the FULL frame. */
  listLogs: (since?: LogListCursorWire | null) => void;
  loadLog: (logId: string) => void;
  /** Read a durable log (cold OR live-by-id) into the pane: OBSERVING mode
   *  unless a peek is armed for this id. Optional seekText = land the view
   *  ON the first message containing that text (search-hit peeks), paging the
   *  loadOlder seam until it renders or the history is exhausted.
   *  `atIndex` is a FULL-LOG entry index: the read becomes a POSITION view of
   *  the sub-session holding it, windowed to end at that entry (a deep link's
   *  landing), and its paging walks that era instead of the epoch. */
  viewLog: (logId: string, seekText?: string, atIndex?: number) => void;
  /** PEEK at another session's history read-only (a live search hit): the
   *  same durable-log read, but the pane opens in peeking mode -- nothing
   *  attaches, the composer stays locked, and "Take over" is the explicit
   *  write claim. */
  peekSession: (logId: string, seekText?: string) => void;
  /** Take over the peeked session: exactly what a normal attach does (one
   *  switchSession + its sidebar refresh). No-op unless peeking; re-entries
   *  while the attach is in flight are swallowed (exactly one attach). */
  takeOver: () => void;
  /** Close-control half of leaving peek/observe: optimistically flips the
   *  view state back to attached (pairs with the app's re-attach). */
  clearView: () => void;
  deleteLog: (logId: string) => void;
  /** Full-text search across all session logs; results arrive via onSearchResults. */
  searchLogs: (query: string, requestId: number) => void;
  /** Page the RECENT LOGS list older than a shipped cursor; arrives via
   *  onOlderLogs with the same id (the app owns the in-flight guard). */
  loadOlderLogs: (requestId: number, olderThan: LogListCursorWire) => void;
  /** Ask for a config snapshot (settings viewer); arrives via onConfigSnapshot. */
  requestConfigSnapshot: (requestId: number) => void;
  /** Persist one config value (settings editor; ALL the settings): scalars
   *  ride { value }, JSON containers and writeOnly secret replaces ride
   *  { valueText }. Arrives via onSetConfigKey with the same id. The server
   *  revalidates and says needsRestart -- the client never claims live effect. */
  setConfigKey: (requestId: number, keyPath: string, payload: ConfigEditPayload) => void;
  /** Append/remove through the additive editConfigList pair (array-of-
   *  primitives AND providers alike). `append` targets the array path:
   *  a primitive list carries the typed `value`, providers carry `name` (their
   *  elements are objects). `remove` targets "<array>[<index>]" -- the index
   *  rides IN the keyPath (the optional `index` echo, when set, must agree).
   *  Arrives via onEditConfigList with the same id; the reply carries no
   *  value echo (the rows refresh from a re-read snapshot, never from this). */
  editConfigList: (
    requestId: number,
    keyPath: string,
    op: ConfigListOp,
    name?: string,
    index?: number,
    value?: string | number | boolean,
  ) => void;
  /** List a workspace dir (workbench tree); arrives via onListDir. No path = the roots. */
  listDir: (requestId: number, path?: string) => void;
  /** Search files under the server's roots by path (palette files mode);
   *  arrives via onSearchFiles. Empty-after-trim queries send nothing. */
  searchFiles: (requestId: number, query: string, respectIgnores?: boolean) => void;
  /** Read a line-window page of a text file (workbench viewer); arrives via onReadFile. */
  readFile: (requestId: number, path: string, offset?: number, limit?: number) => void;
  /** Create an EMPTY file (no clobber, no invented parents); arrives via onFileOp. */
  createFile: (requestId: number, path: string) => void;
  /** Create a directory (no clobber, no invented parents); arrives via onFileOp. */
  createDir: (requestId: number, path: string) => void;
  /** Rename/move within the workspace (both sides resolveSafe'd, no clobber);
   *  arrives via onFileOp. */
  renamePath: (requestId: number, oldPath: string, newPath: string) => void;
  /** Delete a file/symlink/dir (dirs recursively -- the UI confirms first);
   *  arrives via onFileOp. */
  deletePath: (requestId: number, path: string) => void;
  /** Write a text file atomically (workbench save seam). `baseMtimeMs` is the
   *  readFile stamp the buffer was built from; a mismatch answers
   *  conflict:true on onFileOp and writes nothing. Omit/0 for a create. */
  saveFile: (requestId: number, path: string, content: string, baseMtimeMs?: number) => void;
  sendCommand: (command: string) => void;
  sendQuestionAnswer: (answers: Record<string, string>) => void;
  requestCompletions: (
    line: string,
    cursorPos: number,
    onResult: (options: CompletionItem[], prefix: string) => void,
  ) => void;
  setSession: (sessionId: string, keepTranscript?: boolean) => void;
  listProfiles: () => void;
  switchProfile: (profileName: string) => void;
  // Push-to-talk: upload a base64 recording, await the transcript text.
  transcribe: (mimeType: string, data: string) => Promise<string>;
  sttEnabledAtom: Atom<boolean>;
  /** Tool-exec plane posture for the header strip ("" until the first attach). */
  toolExecAtom: Atom<string>;
  /**
   * Reasoning visibility: the per-browser view preference behind the header
   * chip (thinking-pref.ts). Independent of the CLI's /thinking session state.
   */
  hideThinkingAtom: Atom<boolean>;
  /** Flip the preference, persist it, and repaint both transcript sinks. */
  toggleHideThinking: () => void;
  // Raw WS message; the sidebar uses it to cancel non-active sessions.
  send: (obj: Record<string, unknown>) => void;
  ws: WebSocket | null;
  sessionIdAtom: Atom<string | null>;
  /** The one named session-view state (attached / peeking / observing);
   *  feed it to composerForView for the composer's posture. */
  sessionViewAtom: Atom<SessionViewState>;
  /** The eras the current view's log holds and which one it is in; null when
   *  the log has one (the header's sub-session controls stand down). */
  subSessionsAtom: Atom<SubSessionNav | null>;
  /** Move the pane to another era of this log (the header's controls). */
  openSubSession: (index: number) => void;
  sessionTitleAtom: Atom<string | null>;
  currentModelAtom: Atom<string>;
  modelsAtom: Atom<string[]>;
  reasoningEffortAtom: Atom<string | null>;
  reasoningSourceAtom: Atom<string | null>;
  profilesAtom: Atom<Record<string, ProfileInfo>>;
  currentProfileAtom: Atom<string>;
  connectedAtom: Atom<boolean>;
  /** Client bundle vs daemon build stamp mismatch (attested per handshake;
   *  false until the first authOk of a connection). */
  versionSkewAtom: Atom<boolean>;
  workingAtom: Atom<boolean>;
  // Per-session working state for the sidebar indicators.
  sessionWorkingMap: Map<string, boolean>;
  messageListAtom: () => MessageListManager | null;
  getCurrentProfile: () => string;
  // Subagent ticker (broadcast feed; not tied to the active session):
  // tasksAtom drives the per-manager sidebar rows. The transcript is a plain
  // session view (open = switchSession / viewLog), so what the pane needs is
  // the ATTACHED view's kind -- "subagent" on a worker-row attach -- and its
  // delegating manager (the leave affordance's landing), both from the
  // sessionCreated payload.
  tasksAtom: Atom<TaskInfoWire[]>;
  sessionKindAtom: Atom<string | null>;
  sessionParentAtom: Atom<string | null>;
  /** The catch-up dots (sidebar/catchup.ts): manager session ids carrying
   *  subagent activity that arrived while the session's pane and deck were
   *  NOT on screen. Hydrated from localStorage at construction (the dot
   *  survives a reload); clicking the card (the attach) clears its id. */
  catchupAtom: Atom<ReadonlySet<string>>;
  /** Steer the worker task whose session is on screen (C2S taskFollowup --
   *  the existing, validated steering route onto TaskManager.sendFollowUp).
   *  Text-only on the wire; NO client echo: the drained steer re-enters the
   *  worker's stream as its USER_MESSAGE event and reaches the watcher
   *  through the session grammar exactly once. Refusals land via the
   *  requester-only taskControl reply (the app toasts). */
  taskFollowup: (taskId: string, message: string) => void;
  /**
   * Stop/cancel a task (C2S taskInterrupt, the task_interrupt tool's own
   * primitive). Its real semantics are TERMINAL, not turn-only: a queued or
   * parked-idle task goes straight to cancelled, and a running one aborts the
   * in-flight turn -- which finalizes the TASK as cancelled, because the
   * entry's AbortController spans the task, not one turn
   * (TaskManager#interruptEntry -> TaskExecution.finalizeTurn). The composer's
   * Stop therefore rides the same primitive as the row menu's "Cancel
   * subagent"; a session's Stop (turn-only, run stays steerable) has no task
   * equivalent on the wire. The authoritative change rides the taskUpdate
   * broadcast; a refusal lands as the taskControl reply.
   */
  interruptTask: (taskId: string) => void;
  clearTasks: () => void;
}

export function createChat({
  token,
  host = window.location.host,
  getMessageListContainer,
  getJumpHost,
  onSessionCreated,
  onSessionsUpdate,
  onLogsUpdate,
  onOlderLogs,
  onLogRowAdded,
  onLogRowRemoved,
  onLogPins,
  onLogViewed,
  onLogDeleted,
  onSearchResults,
  onConfigSnapshot,
  onSetConfigKey,
  onEditConfigList,
  onListDir,
  onSearchFiles,
  onReadFile,
  onFileOp,
  onSessionDeleted,
  onAuthFailure,
  onWorkingMapChange,
  onRunError,
  onTaskControl,
}: ChatConfig): ChatController {
  let ws: WebSocket | null = null;
  let messageList: MessageListManager | null = null;
  // The worker sid of an IN-FLIGHT subagent-row attach (set by
  // switchSession's hint, cleared by that session's sessionCreated, any
  // view change, or the first error frame). While set, an error frame IS
  // the attach failure: the pane gets the honest card instead of a bare
  // error bubble, and never another session's transcript (the server's
  // switchSession refusal attaches nowhere).
  let pendingSubagentAttach: string | null = null;
  // R3 read-only intent, held across manager (re)construction: a worker
  // attach landing before the app builds the manager must still land
  // read-only on the manager it builds.
  let questionReadOnlyWanted = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let authFailed = false;

  // ── RECENT LOGS membership watermark (server list-gen.ts) ──────────────
  // "<bootToken>-<counter>". Full frames reset it to the server's value;
  // delta frames and targeted pushes are trustworthy only while they
  // CONTINUE the held value: +0 (a plain reply; the client already applied
  // every transition it knows) or +1 (the frame IS the next transition).
  // Anything else -- gap, backwards, other boot token, garbage, or nothing
  // held yet -- is a hole the client cannot patch locally: the frame is
  // dropped and the list re-attested with a `since`-less listLogs (ONE in
  // flight; the next FULL frame settles it). Pins carry no gen by
  // doctrine: a pin flip is not a membership change, so logPins never
  // touches this.
  let logsGen: string | null = null;
  let logsFullReattestPending = false;

  function splitLogsGen(gen: string): [string, number] | null {
    const i = gen.lastIndexOf("-");
    if (i <= 0) return null;
    const n = Number(gen.slice(i + 1));
    return Number.isSafeInteger(n) && n >= 0 ? [gen.slice(0, i), n] : null;
  }

  /** True when `gen` continues the held watermark by exactly `advances`
   *  membership bumps; on true the held watermark moves to it. */
  function acceptLogsGen(gen: unknown, advances: 0 | 1): boolean {
    if (logsGen === null || typeof gen !== "string") return false;
    const mine = splitLogsGen(logsGen);
    const theirs = splitLogsGen(gen);
    if (!mine || !theirs || mine[0] !== theirs[0] || theirs[1] !== mine[1] + advances) {
      return false;
    }
    logsGen = gen;
    return true;
  }

  /** A watermark mismatch was caught: hand back ONE full-frame request
   *  (no `since`); it re-lands the whole held window and settles the gen. */
  function reattestLogsFull(): void {
    if (logsFullReattestPending) return;
    logsFullReattestPending = true;
    send({ type: "listLogs" });
  }

  const sessionIdAtom = reactiveState<string | null>(null);
  const currentModelAtom = reactiveState<string>("");
  const modelsAtom = reactiveState<string[]>([]);
  const connectedAtom = reactiveState<boolean>(false);
  // True when the connected daemon's authOk version stamp disagrees
  // with this bundle's build stamp (a daemon that reports nothing is
  // older than the report itself). Set per handshake; cleared on every
  // connect so the banner never rides a socket that has not spoken yet.
  const versionSkewAtom = reactiveState<boolean>(false);
  const workingAtom = reactiveState<boolean>(false);

  // Per-session working state; kept across switches so the sidebar stays accurate.
  const sessionWorkingMap = new Map<string, boolean>();

  // ── Reasoning visibility (per-browser view preference) ───────────────────
  // Whether reasoning shows is THIS browser's view setting (localStorage via thinking-pref.ts, survives reload), applied to
  // whatever transcript is on screen -- the live one or a browsed cold log.
  // The server's /thinking session state (agent.hideThinking, broadcast on the
  // sessionState channel) stays independent: see the sessionState case in
  // handleMessage, which deliberately drops that key.
  const hideThinkingAtom = reactiveState<boolean>(loadHideThinking());

  /**
   * Push the preference into every transcript sink. The live list is the one
   * that paints -- a cold log renders into it too (app.tsx onLogViewed calls
   * messageList.renderLogEntries), so one sweep covers both views; the call on
   * LOG_VIEW_SINK exists so the manager stays the single seam (that stand-in
   * swallows everything, including this).
   */
  function applyHideThinking(hide: boolean): void {
    messageList?.setHideThinking(hide);
    LOG_VIEW_SINK.setHideThinking(hide);
  }

  /**
   * Header-chip driver: flip -> persist -> repaint now -> relabel the chip.
   * Persisting before the repaint means a reload lands on the new view even if
   * the tab dies right after the click; a blocked localStorage is swallowed in
   * the store and still repaints this page.
   */
  function toggleHideThinking(): void {
    const hide = !hideThinkingAtom();
    saveHideThinking(hide);
    applyHideThinking(hide);
    hideThinkingAtom(hide);
  }

  // ── Reconnect identity (session durability part 3) ─────────────────────
  // The session id survives page reloads; the replay cursor (full log length
  // at the last attach -- an append-only coordinate, stable across
  // compactions) only survives this socket generation. The cursor is sent
  // only when the transcript is clean (untouched since the last attach), so
  // the server's delta replay is exactly the tail: nothing cleared, nothing
  // duplicated.
  // sessionStorage, not localStorage: the key must be per-TAB. localStorage
  // is shared across tabs of one webui, and every tab writes its active
  // session on attach -- with localStorage, tab B's attach would retarget
  // tab A's next reconnect onto B's session. sessionStorage still survives
  // in-tab reloads (the reconnect case); a fresh tab takes the default attach.
  const SESSION_STORAGE_KEY = "hotdog-active-session";
  const storage: Storage | null =
    typeof window !== "undefined" && "sessionStorage" in window
      ? (window as unknown as { sessionStorage: Storage }).sessionStorage
      : null;
  let savedSessionId: string | null = null;
  try {
    savedSessionId = storage?.getItem(SESSION_STORAGE_KEY) ?? null;
  } catch {
    savedSessionId = null;
  }
  let attachCursor: number | null = null; // full log length at last attach
  let replayPending = false; // between sessionCreated and its cursor report
  let dirtySinceAttach = false; // live events arrived after the last attach

  // Log-view mode: the cold log on screen, or null in live mode. The socket
  // stays attached to its live session while a log is browsed (viewLog only
  // reads entries; it never detaches), so live transcript events keep
  // arriving and must not append into the log window (LOG_VIEW_SINK). The
  // cursor bookkeeping is deliberately untouched for suppressed events --
  // they rendered nowhere, so the transcript the attach cursor describes is
  // still exactly replayable, and the next delta attach re-delivers the
  // suppressed tail once (no duplicates, no gaps).
  let viewedLogId: string | null = null;

  // ── View state / peek / search seek (closure side) ──────────────────────
  // The single named state (SessionViewState, chat-view-state.ts). Owned here because
  // every transition is a wire fact: sessionCreated attaches, logViewed
  // opens a peek or an observe, log-deletion / any attach closes them.
  const sessionViewAtom = reactiveState<SessionViewState>({ ...ATTACHED_VIEW });

  // ── Catch-up dots (sidebar session cards; see catchup.ts) ───────────────
  // A lit dot marks subagent activity for a manager session that arrived
  // while its pane AND deck were off screen. Two channels carry task rows
  // to the client, and both feed the same rule + store:
  //   - the taskUpdate feed (upsertTask): per-task deltas for the ATTACHED
  //     manager -- the server scopes TASK_UPDATE to the attached session's
  //     sockets, so this channel only ever sees the attached board (a known
  //     ceiling: it cannot light a dot for a session the pane has left).
  //   - the SESSIONS sidecar stamp: the fleet-wide debounced re-push
  //     (the server's scheduleSidebarRefresh) that keeps BACKGROUND
  //     managers' boards ticking. The stamp carries this lifetime's task rows
  //     (the server's #liveRowsByManager half), so a background manager's
  //     in-process settle rides here and nowhere else -- the feed's frames
  //     never cross sessions.
  // Clearing rides the attach itself (switchSession / sessionCreated): the
  // act of attaching IS the look. Expanding the subagents section neither
  // clears nor counts as viewing: the sidebar is navigation chrome and a
  // fold state says nothing about attention -- the pane's SUBJECT is the
  // honest "what is on screen" signal (the deck's join rule keys on the
  // same one).
  const catchupAtom = reactiveState<ReadonlySet<string>>(new Set(loadCatchupDots()));
  // The look stamps (catchup.ts): manager sid -> when the user last attached
  // to it. Read only at a manager's BASELINE stamp, to answer the one question
  // the baseline cannot: did anything settle AFTER the last look (a settle
  // that landed while this page was closed)?
  const lastViewedAt = new Map<string, number>(Object.entries(loadCatchupViewed()));
  // The sidecar channel's baseline: manager sid -> (taskId -> the last
  // attested row). A manager's FIRST stamp only establishes the baseline
  // (arrival is not a transition; page-load lineage would otherwise light
  // every card at once).
  const sidecarBaseline = new Map<string, Map<string, TaskInfoWire>>();

  function writeCatchup(next: ReadonlySet<string>): void {
    catchupAtom(next);
    saveCatchupDots(next);
  }

  function markCatchup(sid: string): void {
    const cur = catchupAtom();
    if (cur.has(sid)) return;
    const next = new Set(cur);
    next.add(sid);
    writeCatchup(next);
  }

  /** The attach IS the look: clicking a card (or a reconnect landing on the
   *  session) clears its dot. A session without a dot is a no-op (no
   *  storage write, no atom churn). */
  function clearCatchup(sid: string | null): void {
    if (!sid) return;
    const cur = catchupAtom();
    if (!cur.has(sid)) return;
    const next = new Set(cur);
    next.delete(sid);
    writeCatchup(next);
  }

  /** The look itself, kept apart from the clear: the stamp is ALWAYS true
   *  (you are here now) whether or not a dot was waiting, and it is the only
   *  reference the baseline branch has for attributing a settle that landed
   *  while this page was closed. One small write per attach. */
  function noteCatchupLook(sid: string): void {
    if (!sid) return;
    lastViewedAt.set(sid, Date.now());
    saveCatchupViewed(Object.fromEntries(lastViewedAt));
  }

  /** Dots for sessions that no longer exist die with the session (the
   *  subagentsCollapsed prune's stance): the set stays bounded to live
   *  cards instead of carrying dead ids forever. The look stamps and the
   *  sidecar baselines ride the same bound -- all three are keyed by the
   *  same live sids, and a dead manager's baseline is never read again (it
   *  is not in the sessions list to iterate). */
  function pruneCatchup(live: ReadonlySet<string>): void {
    const cur = catchupAtom();
    const next = new Set<string>();
    let dropped = false;
    for (const id of cur) {
      if (live.has(id)) next.add(id);
      else dropped = true;
    }
    if (dropped) writeCatchup(next);
    let viewedDropped = false;
    for (const id of [...lastViewedAt.keys()]) {
      if (!live.has(id)) {
        lastViewedAt.delete(id);
        viewedDropped = true;
      }
    }
    if (viewedDropped) saveCatchupViewed(Object.fromEntries(lastViewedAt));
    for (const id of [...sidecarBaseline.keys()]) {
      if (!live.has(id)) sidecarBaseline.delete(id);
    }
  }

  /**
   * Is this session's pane or deck on screen? The two viewing rules the
   * dot must honor, and the deck's join rule's own source: the attached
   * session, or any session whose worker is the pane's SUBJECT (a worker
   * pane IS looking at its manager's board). The subject is the browsed
   * log when one is open (a worker's durable log rides its worker sid),
   * else the attached session. The worker membership reads both channels:
   * the feed (live rows, when this session's board is held) and the
   * sidecar baseline (durable rows, held for every seen manager).
   */
  function isSessionOnScreen(sid: string): boolean {
    if (sid === sessionIdAtom()) return true;
    const subject = viewedLogId ?? sessionIdAtom();
    if (subject === null) return false;
    for (const t of tasksAtom()) {
      if (t.sessionId === sid && t.agentSessionId === subject) return true;
    }
    const base = sidecarBaseline.get(sid);
    if (base !== undefined) {
      for (const t of base.values()) {
        if (t.agentSessionId === subject) return true;
      }
    }
    return false;
  }

  /** The feed channel: a taskUpdate delta on a task the feed already held.
   *  First-seen rows are spawn announcements -- not catch-up activity. */
  function observeTaskDelta(prev: TaskInfoWire | undefined, next: TaskInfoWire): void {
    if (next.sessionId === null) return; // orphan: no card to mark
    if (isCatchupActivity(prev, next) && !isSessionOnScreen(next.sessionId)) {
      markCatchup(next.sessionId);
    }
  }

  /** The sidecar channel: diff every manager's SESSIONS stamp against its
   *  baseline. The stamp carries this lifetime's rows, so a first-seen row
   *  here is one of two things: a SETTLED row (a settle that materialized
   *  without this socket ever seeing the spawn -- the catch-up signal for a
   *  backgrounded manager, whose live-task frames never reach it) or a
   *  queued/running one (a spawn announcement, not activity). A known row
   *  diffs like the feed's. Stamp absence re-baselines to empty: absence is
   *  not activity, and a row re-appearing later is a real change. */
  function observeSidecarStamps(sessions: SessionInfo[]): void {
    pruneCatchup(new Set(sessions.map((s) => s.id)));
    for (const s of sessions) {
      const stamp = s.subagents;
      const base = sidecarBaseline.get(s.id);
      if (base === undefined) {
        sidecarBaseline.set(s.id, new Map((stamp ?? []).map((t) => [t.taskId, t])));
        // The baseline itself is not a transition -- but a settle that landed
        // while this page was closed is still owed, and the look stamp is the
        // only reference that can say so. A manager never looked at has no
        // reference: its first stamp stays silent (the page-load rule).
        const viewed = lastViewedAt.get(s.id);
        if (
          viewed !== undefined &&
          stamp !== undefined &&
          !isSessionOnScreen(s.id) &&
          stamp.some((t) => isSettledRow(t) && (t.endedAt ?? 0) > viewed)
        ) {
          markCatchup(s.id);
        }
        continue;
      }
      if (stamp === undefined) {
        base.clear();
        continue;
      }
      let lit = false;
      for (const row of stamp) {
        const prev = base.get(row.taskId);
        if (
          ((prev === undefined && isSettledRow(row)) || isCatchupActivity(prev, row)) &&
          !isSessionOnScreen(s.id)
        ) {
          lit = true;
        }
        base.set(row.taskId, row);
      }
      if (lit) markCatchup(s.id);
    }
  }
  // A peek armed and waiting for its logViewed reply: the reply for THIS id
  // opens peeking mode; any other logViewed is a plain observe.
  let peekTargetId: string | null = null;
  // A take-over in flight (the claim stays one attach: the button may be
  // clicked twice before the server answers). Cleared by sessionCreated.
  let takeoverPending = false;
  // Seek: land the opened view ON one message -- a search needle, or a deep
  // link's FULL-LOG entry index -- by paging the loadOlder seam
  // (requestOlderHistory) until it renders. Cleared on landing, on an open
  // without a target, and on any attach. Termination is structural: every
  // hasOlder-true page strictly decreases the held oldestIndex, and an
  // exhausted seam or a refusal ends the seek.
  let seek: { id: string; target: SeekTarget } | null = null;
  // The coordinate space the pane's held lazy-history window is in: the
  // epoch-relative one every view was always cut in, or the FULL-LOG one a
  // position view (viewLog's atIndex) is cut in. One flag, because the two
  // index spaces are never mixed on a pane: it picks which field the next
  // loadOlder carries and which base a rendered page is stamped with.
  let viewAtFullLog = false;

  // The eras the view's log holds (FULL-LOG ranges), attested by the opener
  // frame. The header's controls walk it; the transcript marks no boundary.
  // Null = one era, or a frame that attested nothing.
  const subSessionsAtom = reactiveState<SubSessionNav | null>(null);

  /** Record the opener frame's eras. `atIndex` (a position open) names the era
   *  the view landed in; every other open shows a log tail, which is the last
   *  era. Absent frame = one era, so the controls stand down. */
  function attestSubSessions(ranges: SubSessionRange[] | undefined, atIndex?: number): void {
    if (!ranges || ranges.length < 2) {
      subSessionsAtom(null);
      return;
    }
    const found = atIndex === undefined ? -1 : ranges.findIndex((r) => atIndex >= r.start && atIndex < r.end);
    subSessionsAtom({ ranges, index: found < 0 ? ranges.length - 1 : found });
  }

  /** Move the pane to another era of this log: the same position view a deep
   *  link opens, aimed at that era's LAST entry (opening a session shows its
   *  tail; an era is no different). One exception: the ATTACHED session's
   *  own last era IS the live tail, and a position view of it would strand
   *  the pane read-only -- logViewed flips the view to observing, and only
   *  an attach flips it back (the close control's re-attach is the way out,
   *  which is why the owner's recovery was "switch away and back"). So the
   *  live era takes the close path instead: clearView's optimistic attach +
   *  switchSession's re-attach, and sessionCreated honestly re-derives the
   *  view, the seek, and the era nav. A cold log's last era is not live --
   *  it stays a position view of that log. */
  function openSubSession(index: number): void {
    const nav = subSessionsAtom();
    if (!nav) return;
    const range = nav.ranges[index];
    if (!range || range.end <= range.start) return;
    const id = viewedLogId ?? sessionIdAtom();
    if (!id) return;
    if (index === nav.ranges.length - 1 && id === sessionIdAtom() && sessionViewAtom().mode !== "attached") {
      clearView();
      switchSession(id);
      return;
    }
    viewLog(id, undefined, range.end - 1);
  }

  // Lazy history window (see websocket/history-window.ts): the id of the
  // transcript currently on screen whose head the server attested as
  // non-durable (a cold log id OR the live session id), the epoch-log index
  // of its oldest shipped entry, and the epochToken those indexes live in
  // (the full-log epochStartIndex at attestation time -- echoed on every
  // loadOlder; a mid-socket RESET moves the epoch, and the server's
  // "epoch_moved" refusal then closes this seam rather than paging a stale
  // index). null = the transcript holds everything. Lives in this closure
  // like the replay cursor: it survives reconnects (a delta keeps the held
  // window head honest) and dies with a page reload, where the next full
  // replay re-attests it from the fields on its own sessionCreated /
  // logViewed frames.
  let historyWindow: {
    id: string;
    oldestIndex: number;
    epochToken: number | null;
    /** See viewAtFullLog: the space `oldestIndex` lives in. */
    fullLog: boolean;
  } | null = null;
  // One older page in flight per pane (the once-per-gap guard: scroll events
  // fire continuously; the server round-trip is the pacing). No retry loop:
  // a refusal frees the slot and the next scroll-up edge is the retry, and
  // reconnect re-attests the window (the existing doctrine).
  let olderReqSeq = 0;
  let olderInFlight: number | null = null;

  // Browse modes are mutually exclusive: a log on screen ends the subagent
  // session view (the viewed worker's stream stops painting into the log
  // window), and opening a subagent ends the log view (chat-side now; the
  // app clears its activeLogId mirror in the same click handler).

  function saveSessionId(id: string | null): void {
    savedSessionId = id;
    if (!storage) return;
    try {
      if (id) storage.setItem(SESSION_STORAGE_KEY, id);
      else storage.removeItem(SESSION_STORAGE_KEY);
    } catch {}
  }

  /** Build the connect URL: the remembered session (and, when clean, its
   *  replay cursor) ride the upgrade so both auth flows can use them. */
  function connectUrl(): string {
    // Match the page scheme: browsers block ws:// (mixed content) on https pages.
    const base = `${window.location.protocol === "https:" ? "wss" : "ws"}://${host}/ws`;
    if (!savedSessionId) return base;
    const params = new URLSearchParams();
    params.set("session", savedSessionId);
    if (attachCursor !== null && !dirtySinceAttach && !replayPending) {
      params.set("cursor", String(attachCursor));
    }
    return `${base}?${params.toString()}`;
  }

  // One in-flight completion request at a time: each new request supersedes
  // the previous, whose (now stale) response is dropped by id mismatch.
  let completionReqId = 0;
  let completionCallback:
    | ((options: CompletionItem[], prefix: string) => void)
    | null = null;

  // In-flight transcribe requests keyed by correlation id; the transcript
  // reply resolves/rejects the matching promise (see C2S.TRANSCRIBE).
  let transcribeSeq = 0;
  const pendingTranscripts = new Map<
    string,
    { resolve: (text: string) => void; reject: (err: Error) => void }
  >();

  function rejectPendingTranscripts(reason: string): void {
    for (const { reject } of pendingTranscripts.values()) reject(new Error(reason));
    pendingTranscripts.clear();
  }

  // In-flight history-image fetches keyed by correlation id; the
  // fetchImageResult reply resolves/rejects the matching placeholder box
  // (the transcribe doctrine: one requestId, one promise, honest rejection
  // text in-band). Addressed to the transcript ON SCREEN: a cold log id
  // while one is open (peek/observe), else the attached session.
  let imageFetchSeq = 0;
  const pendingImageFetches = new Map<
    number,
    { resolve: (img: UiImage) => void; reject: (err: Error) => void }
  >();

  function rejectPendingImageFetches(reason: string): void {
    for (const { reject } of pendingImageFetches.values()) reject(new Error(reason));
    pendingImageFetches.clear();
  }

  // ── Edit-and-resend (in-flight requests keyed by correlation id) ────────
  let editReqSeq = 0;
  const pendingEdits = new Map<number, { clientMessageId: string; content: string }>();

  /** The pencil/retry posture (the composer's own rule): the attached
   *  interactive session only -- a peek, a log read or a worker row never
   *  gets one. Mid-run or disconnected rows KEEP their pencil: the click
   *  answers honestly instead of vanishing. */
  function refreshEditAffordances(): void {
    const v = sessionViewAtom();
    messageList?.setEditAffordances(v.mode === "attached" && !v.workerView);
  }

  /** Trade a history stub's coordinate for its ONE image (C2S fetchImage).
   *  The promise settles from the fetchImageResult reply; a dead socket or a
   *  view with nothing on screen rejects honestly (the box paints the error,
   *  no invented retry -- the next render/scroll is the retry). */
  function fetchHistoryImage(entryIndex: number, imageIndex: number): Promise<UiImage> {
    const id = viewedLogId ?? sessionIdAtom();
    if (!id) return Promise.reject(new Error("No session or log on screen to fetch from."));
    // send() would silently drop the frame: reject honestly so the box
    // shows the truth instead of hanging on a request that never left.
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected; image not loaded."));
    }
    imageFetchSeq++;
    const requestId = imageFetchSeq;
    return new Promise<UiImage>((resolve, reject) => {
      pendingImageFetches.set(requestId, { resolve, reject });
      send({ type: "fetchImage", requestId, logId: id, entryIndex, imageIndex });
    });
  }

  function handleServerMessage(data: ServerMessage): void {
    // Session-management messages are handled even before messageList is ready.
    switch (data.type) {
      case "sessionCreated":
        // The attach landed (of whatever kind): the failed-attach window is
        // over; later error frames are real turn errors again.
        pendingSubagentAttach = null;
        sessionIdAtom(data.sessionId);
        // The attach IS the look: a landed attach (switch, resume, or the
        // reconnect landing on the remembered session) clears the dot.
        clearCatchup(data.sessionId);
        noteCatchupLook(data.sessionId);
        sessionTitleAtom(data.title ?? null);
        currentModelAtom(data.currentModel || "");
        if (data.profile) {
          currentProfileAtom(data.profile);
        }
        if (data.models && data.models.length > 0) {
          modelsAtom(data.models);
        }
        reasoningEffortAtom(
          typeof data.effectiveReasoningEffort === "string" ? data.effectiveReasoningEffort : null,
        );
        reasoningSourceAtom(typeof data.reasoningEffortSource === "string" ? data.reasoningEffortSource : null);
        sttEnabledAtom(Boolean(data.sttEnabled));
        toolExecAtom(data.toolExec ?? "");
        // Reconnect identity: remember the session for the next reconnect.
        saveSessionId(data.sessionId);
        // The replay burst follows this message (up to the cursor report);
        // those events must not mark the transcript dirty. The attach either
        // replaces the transcript (full) or keeps it clean (delta) -- clean
        // either way.
        replayPending = true;
        attachCursor = null;
        dirtySinceAttach = false;
        // An attach (switch-back, resume, or reconnect) replaces the visible
        // context; log view ends with it (app.onSessionCreated clears its
        // mirror of this state). The view's KIND rides the payload: a
        // worker-row attach IS the subagent view (the session surface IS the
        // pane), so the chrome and the question surface follow from here.
        viewedLogId = null;
        const viewKind = data.kind === "subagent" ? "subagent" : null;
        sessionKindAtom(viewKind);
        sessionParentAtom(typeof data.parentSessionId === "string" ? data.parentSessionId : null);
        // The named view state follows the attach: an in-flight peek or
        // search seek dies with it (the pane now shows the attached
        // session's transcript -- same fact as viewedLogId above), and the
        // worker-row kind IS the steer posture of the composer.
        peekTargetId = null;
        takeoverPending = false;
        seek = null;
        sessionViewAtom({
          mode: "attached",
          attachedId: data.sessionId,
          subjectId: null,
          workerView: viewKind === "subagent",
          note: null,
        });
        // R3: a watcher sees a worker's question but can never answer it --
        // the card renders read-only, awaiting the delegating manager. The
        // flag also lands on the manager the app's onSessionCreated callback
        // builds AFTER this frame (setSession below re-applies it), so the
        // order of the two never hands a worker an interactive card. An
        // ADOPTED worker has no delegating manager lane left to await: its
        // questions (the resumed hold included) answer from this pane.
        questionReadOnlyWanted = viewKind === "subagent" && data.adopted !== true;
        messageList?.setQuestionReadOnly(questionReadOnlyWanted);
        // A worker row is steered, not edited.
        refreshEditAffordances();
        // On page reload the server can send working state before
        // sessionCreated, so restore it from the map here. The chat-log tell
        // needs no restore of its own: the attach burst ends by re-posting
        // this session's working value (attach.ts), which noteWorking sees
        // once setSession below has built the manager -- and it re-derives
        // the row from what the view holds UNCOMMITTED (the running call's
        // flushed partial, if any; committed rows are earlier calls).
        const createdSid = data.sessionId;
        if (sessionWorkingMap.has(createdSid)) {
          workingAtom(sessionWorkingMap.get(createdSid) ?? false);
        }
        onSessionCreated?.({ sessionId: data.sessionId, replayDelta: data.replayDelta === true });
        // An attach is always the epoch view: a position view's coordinate
        // space dies with the view.
        viewAtFullLog = false;
        attestSubSessions(data.subSessions);
        // Lazy history: a windowed FULL replay says so on its own frame; a
        // delta for the SAME session keeps the window head the transcript
        // still holds (its oldest entry is unchanged); any other attach
        // starts with nothing older until its frames attest otherwise.
        // AFTER onSessionCreated because that call builds/clears the
        // manager the flag lands on.
        if (data.replayDelta === true && historyWindow && historyWindow.id === createdSid) {
          // keep as-is
        } else if (data.hasOlder === true && typeof data.oldestIndex === "number") {
          historyWindow = {
            id: createdSid,
            oldestIndex: data.oldestIndex,
            epochToken: typeof data.epochToken === "number" ? data.epochToken : null,
            fullLog: false,
          };
        } else {
          historyWindow = null;
        }
        olderInFlight = null;
        messageList?.setHasOlder(historyWindow !== null);
        return;
      case "sessionDeleted":
        // Any tab's delete lands here: the app drops the dead row's stale
        // pin mark (the server store is already pruned by the handler).
        onSessionDeleted?.(data.sessionId);
        if (data.sessionId === sessionIdAtom()) {
          if (messageList) messageList.clear();
          sessionIdAtom(null);
          sessionTitleAtom(null);
          currentModelAtom("");
          reasoningEffortAtom(null);
          reasoningSourceAtom(null);
          // The remembered session is gone: the next reconnect takes the
          // default attach, not a dead id.
          saveSessionId(null);
          attachCursor = null;
          dirtySinceAttach = false;
          // The view cannot keep naming a dead attachment: attached views
          // fall back to "attached to nothing"; a peek/observe keeps its
          // subject on screen with the attach honestly shown as gone.
          {
            const v = sessionViewAtom();
            sessionViewAtom(v.mode === "attached" ? { ...ATTACHED_VIEW } : { ...v, attachedId: null });
          }
        }
        return;
      case "sessions": {
        const sessions = data.sessions;
        const activeSession = sessions.find(s => s.id === sessionIdAtom());
        if (activeSession) {
          if (activeSession.profile) {
            currentProfileAtom(activeSession.profile);
          }
          // The list is authoritative for the active session's title
        // (e.g. after a rename from this or another tab).
        sessionTitleAtom(activeSession.title ?? null);
      }
      // Diff the stamp (and prune dead dots) BEFORE the repaint reads it:
      // onSessionsUpdate renders the cards from these same frames.
      observeSidecarStamps(data.sessions as SessionInfo[]);
      onSessionsUpdate?.(data.sessions as SessionInfo[], sessionIdAtom());
        return;
      }
      case "profiles":
        profilesAtom(data.profiles);
        return;
      case "profileSwitched":
        if (data.success) {
          const switched = data.profile || "default";
          currentProfileAtom(switched);
          // The confirm bubble is a transcript write; it stays out of the
          // log window while one is open (atoms still update either way).
          if (viewedLogId === null) messageList?.addSystemMessage(switched);
        }
        return;
      case "logsListed": {
        // Merge head + pinnedLogs into one row list (wire-arrival order,
        // dedupe by id, first copy wins: the head copy of a pinned-in-head
        // row comes first; the server never repeats an id inside either
        // field). The window meta is the server's attestation, never a
        // client guess; the older pages the app holds reconcile below.
        // DELTA frames (full:false) share the merge but NOT the reset:
        // they carry rows strictly newer than the held cursor and the
        // doctrine is prepend-and-keep-the-seam, so no olderCursor/hasOlder
        // rides them (the meta hands over the pin truth only).
        const delta = data.full === false;
        if (delta && !acceptLogsGen(data.gen, 0)) {
          // Mismatch (or no held watermark yet): this delta cannot be
          // trusted to be complete -- drop it and re-attest full; the
          // frame's rows ride the full reply anyway.
          reattestLogsFull();
          return;
        }
        const rows: LogInfo[] = [];
        const seen = new Set<string>();
        for (const row of [...data.logs, ...(data.pinnedLogs ?? [])]) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          rows.push(row);
        }
        if (delta) {
          onLogsUpdate?.(rows, {
            hasOlder: false,
            olderCursor: null,
            pinnedIds: new Set((data.pinnedLogs ?? []).map((r) => r.id)),
          }, true);
          return;
        }
        // FULL frame: the authoritative reset. Adopt the watermark as-is
        // (absent/garbage gen -- hand-fired or old-shape frame -- leaves
        // no watermark to continue, exactly like a fresh socket).
        logsGen = typeof data.gen === "string" && splitLogsGen(data.gen) !== null
          ? data.gen
          : null;
        logsFullReattestPending = false;
        onLogsUpdate?.(rows, {
          hasOlder: data.hasOlder === true,
          olderCursor: normalizeLogListCursor(data.olderCursor),
          pinnedIds: new Set((data.pinnedLogs ?? []).map((r) => r.id)),
        }, false);
        return;
      }
      case "logRowAdded": {
        // Targeted demote push. No full frame landed on this socket yet:
        // the row rides it; drop quietly. Watermark gap: drop the push and
        // re-attest full (the single row cannot patch a hole).
        if (logsGen === null) return;
        if (!acceptLogsGen(data.gen, 1)) {
          reattestLogsFull();
          return;
        }
        onLogRowAdded?.(data.row);
        return;
      }
      case "logRowRemoved": {
        if (logsGen === null) return;
        if (!acceptLogsGen(data.gen, 1)) {
          reattestLogsFull();
          return;
        }
        onLogRowRemoved?.(data.sessionId);
        return;
      }
      case "logPins": {
        // Complete pin-store set; no gen involvement (pins ride their own
        // frame). Non-string entries are garbage, not marks: filter plain.
        if (Array.isArray(data.pinnedIds)) {
          onLogPins?.(data.pinnedIds.filter((id): id is string => typeof id === "string"));
        }
        return;
      }
      case "loadOlderLogsResult":
        // Older-page reply, correlated by requestId (the searchLogs
        // doctrine): the app owns the in-flight id and drops stale frames.
        onOlderLogs?.(data.requestId, data);
        return;
      case "logViewed":
        // Enter log-view mode: from here, live-session transcript events are
        // dropped (LOG_VIEW_SINK) until the next attach or the log's death.
        // A subagent transcript on screen ends here too -- the viewed
        // worker's stream must not keep painting into the log window
        // (browse modes are exclusive).
        viewedLogId = data.logId;
        // The named state flips BEFORE the app callback (the app renders
        // the pane and its banner from the same render pass): this read
        // opened a PEEK if and only if one was armed for this exact id (a
        // search hit on a live session); every other logViewed is a plain
        // OBSERVE. The socket's attached session is deliberately NOT
        // touched -- that is the whole point of peek.
        {
          const peeking = peekTargetId === data.logId;
          peekTargetId = null;
          // The pane's KIND follows the SUBJECT on screen, attested the way
          // sessionCreated attests an attach's: a worker log's read names it
          // (the readouts mount, the switchers unmount), and ANY other
          // subject CLEARS it -- a peek away from a live worker view must
          // not keep the worker's chrome naming a session that is no longer
          // on screen. Deliberately NOT keyed on data.logId ===
          // sessionIdAtom(): a position view of the ATTACHED session is
          // still a windowed read, the view-state distinction stays.
          const viewKind = data.kind === "subagent" ? "subagent" : null;
          sessionKindAtom(viewKind);
          sessionParentAtom(typeof data.parentSessionId === "string" ? data.parentSessionId : null);
          // The readouts name the SUBJECT's own attested trio (the frame's
          // cold-row attributes); a field the row does not attest reads
          // unset, never the attached session's leftover. No source rung is
          // durably attested on a cold read, so the pill's suffix has none.
          if (viewKind === "subagent") {
            currentProfileAtom(typeof data.profile === "string" ? data.profile : "");
            currentModelAtom(typeof data.currentModel === "string" ? data.currentModel : "");
            reasoningEffortAtom(
              typeof data.effectiveReasoningEffort === "string" ? data.effectiveReasoningEffort : null,
            );
            reasoningSourceAtom(null);
          }
          sessionViewAtom({
            mode: peeking ? "peeking" : "observing",
            attachedId: sessionIdAtom(),
            subjectId: data.logId,
            workerView: viewKind === "subagent",
            note: null,
          });
        }
        // The page's FULL-LOG base: a position view attests it directly, an
        // epoch view derives it from the pair the window ships (absent = the
        // page holds everything, so there is nothing to stamp and nothing to
        // page). The app renders the entries against it.
        const fullLogBase =
          typeof data.oldestIndex === "number"
            ? viewAtFullLog
              ? data.oldestIndex
              : data.oldestIndex + (typeof data.epochToken === "number" ? data.epochToken : 0)
            : undefined;
        onLogViewed?.(data.logId, data.entries, fullLogBase);
        refreshEditAffordances();
        attestSubSessions(data.subSessions, seek?.target.kind === "entry" ? seek.target.entryIndex : undefined);
        // Lazy history (after the app clear+render, which resets the
        // manager's trigger state): the window head and its epoch token are
        // the server's, not a client guess.
        historyWindow =
          data.hasOlder === true && typeof data.oldestIndex === "number"
            ? {
                id: data.logId,
                oldestIndex: data.oldestIndex,
                epochToken: typeof data.epochToken === "number" ? data.epochToken : null,
                fullLog: viewAtFullLog,
              }
            : null;
        olderInFlight = null;
        messageList?.setHasOlder(historyWindow !== null);
        // Search seek: land ON the matched message (or page to it, or say
        // it never lands) now that the window's first page is rendered.
        if (seek !== null && seek.id === data.logId) advanceSeek();
        return;
      case "loadOlderResult": {
        // Older-page reply, correlated by requestId (the searchLogs
        // doctrine). Stale/duplicate ids drop; a page for a transcript the
        // pane left mid-flight drops by id too. Prepend happens through the
        // manager's anchoring seam (renderOlderEntries) -- never through the
        // live-event sink, and never dirties the replay cursor (the tail the
        // cursor describes is untouched).
        if (data.requestId !== olderInFlight) return;
        olderInFlight = null;
        const held = historyWindow;
        if (!held || (typeof data.logId === "string" && data.logId !== held.id)) return;
        if (data.error !== undefined || !Array.isArray(data.entries)) {
          if (data.code === "epoch_moved") {
            // The epoch moved under the held window (a mid-socket /rewind,
            // /undo, or /clear appended a RESET without any attach): the
            // held index means a DIFFERENT entry now. Never re-hit it --
            // close the seam; the next attach/navigation re-attests.
            logger.warn("[chat] loadOlder epoch moved; seam closed:", data.error);
            historyWindow = null;
            messageList?.setHasOlder(false);
            // A closed seam ends the seek too -- honestly, not silently.
            settleSeekUnreachable(held.id);
            return;
          }
          // Honest refusal (bad index / dead log): the window stands, the
          // in-flight slot is free, and the next scroll-up edge retries.
          // A seek in flight on this id ends the same way: the match cannot
          // be reached, and the view says so.
          logger.warn("[chat] loadOlder refused:", data.error ?? "malformed reply");
          settleSeekUnreachable(held.id);
          return;
        }
        // The page's base in the space this window holds: full-log for a
        // position view, epoch-relative plus the epoch for every other.
        const base =
          typeof data.oldestIndex === "number"
            ? held.fullLog
              ? data.oldestIndex
              : data.oldestIndex + (typeof data.epochToken === "number" ? data.epochToken : held.epochToken ?? 0)
            : undefined;
        if (data.entries.length > 0) messageList?.renderOlderEntries(data.entries, base);
        historyWindow =
          data.hasOlder === true && typeof data.oldestIndex === "number"
            ? {
                id: held.id,
                oldestIndex: data.oldestIndex,
                epochToken: typeof data.epochToken === "number" ? data.epochToken : held.epochToken,
                fullLog: held.fullLog,
              }
            : null;
        messageList?.setHasOlder(historyWindow !== null);
        // Seek continues through the pages: land if the needle rendered,
        // page once more while the seam is open, else say it never lands.
        if (seek !== null && seek.id === held.id) advanceSeek();
        return;
      }
      case "fetchImageResult": {
        // Not session-scoped state: purely the waiting placeholder's
        // promise (correlated by requestId, the transcribe doctrine). A
        // stale or unknown id drops; `send` already no-ops on a dead
        // socket, and onclose rejects everything still pending.
        if (data.requestId === undefined) return;
        const pending = pendingImageFetches.get(data.requestId);
        if (!pending) return;
        pendingImageFetches.delete(data.requestId);
        if (data.image) pending.resolve(data.image);
        else pending.reject(new Error(data.error || "image fetch failed"));
        return;
      }
      case "logDeleted":
        if (data.logId === viewedLogId) {
          viewedLogId = null;
          // The eras belonged to the dead log. Left standing, the next stepper
          // click aims their range at whichever session is attached instead.
          subSessionsAtom(null);
          // The viewed subject died: the named state falls back to the
          // socket's attachment (the app re-attaches on this same event),
          // and a seek against the dead log ends honestly.
          settleSeekUnreachable(data.logId);
          sessionViewAtom({
            mode: "attached",
            attachedId: sessionIdAtom(),
            subjectId: null,
            workerView: sessionViewAtom().workerView,
            note: null,
          });
        }
        // The prune is right regardless of the watermark (the log is dead
        // everywhere), but a STAMPED frame whose gen does not continue the
        // held one still owes a full re-attest for whatever else moved
        // inside the gap. The requester receives BOTH the direct send and
        // the broadcast stamped identically: an already-applied gen claims
        // nothing, so it is a no-op -- the guard's `!==` keeps a TRUE gap
        // (or a backwards step) re-attesting. An unstamped frame (hand-fired
        // or old-shape) carries no watermark claim: no adopt, no mismatch,
        // no request.
        if (typeof data.gen === "string" && logsGen !== null && data.gen !== logsGen
          && !acceptLogsGen(data.gen, 1)) {
          reattestLogsFull();
        }
        onLogDeleted?.(data.logId);
        return;
      case "searchResults":
        // Not session-scoped (a whole-dir scan); correlated purely by the
        // request id the app echoes back. No transcript side effects.
        onSearchResults?.(data.requestId, data.query, data.results);
        return;
      case "configSnapshotResult":
        // The settings viewer's snapshot reply (not session-scoped); the app
        // drops stale ids. No transcript side effects.
        onConfigSnapshot?.(data.requestId, data);
        return;
      case "setConfigKeyResult":
        // The settings editor's write reply (not session-scoped); the app
        // drops stale ids against its own save sequence. No transcript side
        // effects -- rejections ride the payload's error field, correlated.
        onSetConfigKey?.(data.requestId, data);
        return;
      case "editConfigListResult":
        // The provider add/remove reply (not session-scoped); the app drops
        // stale ids against its own list sequence. No transcript side
        // effects -- rejections ride the payload's error field, correlated.
        onEditConfigList?.(data.requestId, data);
        return;
      case "listDirResult":
        // The workbench file tree's listing reply (not session-scoped); the
        // tree state drops stale ids by its pending map. No transcript side
        // effects -- rejections ride the payload's error field, correlated.
        onListDir?.(data.requestId, data);
        return;
      case "searchFilesResult":
        // The palette's quick-open reply; same doctrine.
        onSearchFiles?.(data.requestId, data);
        return;
      case "readFileResult":
        // The workbench file viewer's page reply; same doctrine.
        onReadFile?.(data.requestId, data);
        return;
      case "fileOpResult":
        // The write family's reply (create/rename/delete/save); the app
        // matches it by its own op id. No transcript side effects --
        // rejections ride the payload's error field, correlated.
        onFileOp?.(data.requestId, data);
        return;
      case "workspaceStatus":
        // Workspace-status snapshot push (see files/status.ts): DATA ARRIVAL
        // IS the capability. Rebuilds the join atom; the badges/tabs/gutters
        // repaint through the app's atom subscription. No transcript side
        // effects.
        ingestWorkspaceStatus(data);
        return;
      case "workspaceBlobResponse":
        // Base-blob reply for the editor gutter (requestId-correlated; the
        // bridge drops stale/unknown ids, refusals settle as misses).
        resolveWorkspaceBlob(data);
        return;
      case "authRequired":
        // Expected: the upgrade carries no token, so the server holds the
        // socket open until our AUTH message validates.
        return;
      case "authError":
        if (data.code === "auth_required") {
          // A message raced ahead of the AUTH handshake; the handshake
          // itself decides the outcome, so this is not a token failure.
          console.warn("[chat] Message sent before auth completed, ignored");
          return;
        }
        logger.error("[chat] Auth error:", data.message);
        authFailed = true;
        onAuthFailure?.();
        return;
      case "authOk":
        // Handshake done. Flip connected last: the effects it triggers
        // (listProfiles, listSessions) are only legal after AUTH. The
        // server may already be attaching a session; sessionCreated
        // drives the rest.
        // Version skew first: the additive version stamp decides the skew banner
        // before anything else renders (an old daemon is the diagnosis
        // for every mystery error behind it).
        versionSkewAtom(versionSkews(data.version));
        connectedAtom(true);
        // Socket usable: flush the queued prompts FIFO first.
        flushOutbox();
        listLogs();
        return;
      case "completions":
        if (data.requestId === completionReqId && completionCallback) {
          const cb = completionCallback;
          completionCallback = null;
          cb(data.options || [], typeof data.prefix === "string" ? data.prefix : "");
        }
        return;
      // Subagent feed is server-global (not per active session), so it is
      // handled before the message-list/session guards below. The viewed
      // task's deltas additionally ride straight into the main transcript's
      // MessageListManager (imperative DOM path -- no App repaint, see the
      // feed state block above).
      case "taskList":
        // The attach burst ends with the socket's task snapshot, scoped to
        // the ATTACHED session -- but task rows carry the MANAGER's id, so a
        // WORKER-row attach ships an empty one. Accepting it deletes the
        // parent card's Subagents section: the menu that hops between
        // siblings, gone the moment a child is picked. While a worker row is the view the board stands as
        // last attested; every non-worker attach re-attests it wholesale.
        // (Known ceiling: a page-load whose reconnect identity IS a worker
        // attaches without ever having seen the manager's board.)
        if (!sessionViewAtom().workerView) tasksAtom(data.tasks.slice());
        return;
      case "taskUpdate":
        observeTaskDelta(upsertTask(data.task), data.task);
        return;
      case "taskControl": {
        // Requester-only reply to our taskFollowup/taskInterrupt. A refusal
        // must not pass silently: it lands as the app's honest toast. The
        // buffer retract dance is gone with the relay -- a refused steer
        // never entered the worker's context and the transcript never painted
        // it, so there is nothing to take back. "Stop" is the composer's own
        // word for the interrupt action (the sidebar row's "Cancel subagent"
        // rides the same taskInterrupt, so one wording covers both).
        onTaskControl?.(data);
        return;
      }
      case "transcript": {
        // Correlated by id only: the reply is not session-tagged.
        const pending = pendingTranscripts.get(data.id);
        if (!pending) return;
        pendingTranscripts.delete(data.id);
        if (data.ok) pending.resolve(data.text ?? "");
        else pending.reject(new Error(data.error || "transcription failed"));
        return;
      }
      case "editResendResult": {
        // Correlated by requestId: a stale or unknown id drops, and a reply
        // for a session the pane left drops too.
        const requestId = typeof data.requestId === "number" ? data.requestId : NaN;
        const pending = pendingEdits.get(requestId);
        if (!pending) return;
        pendingEdits.delete(requestId);
        const replySid = (data as { sessionId?: string }).sessionId;
        if (replySid && replySid !== sessionIdAtom()) {
          // An ACCEPTED cut still landed on a transcript this controller
          // spoke for: no held cursor is trustworthy, the reconnect replays.
          if (data.ok) dirtySinceAttach = true;
          return;
        }
        if (!data.ok) {
          // Honest refusal row (the resolver's own words); the DOM stands.
          messageList?.handleSystemMessage({
            content: data.errorText ?? "The edit was refused; nothing was sent.",
          });
          return;
        }
        // The cut landed, so every cursor into this transcript is stale by
        // construction: close the lazy-history seam and dirty the attach
        // cursor, so the next reconnect replays instead of indexing a dead
        // epoch.
        historyWindow = null;
        olderInFlight = null;
        messageList?.setHasOlder(false);
        dirtySinceAttach = true;
        messageList?.settleEdit(
          pending.clientMessageId,
          pending.content,
          data.clientMessageId ?? "",
        );
        // The resend is a fresh prompt: the same optimistic posture a send
        // takes, until the wire's working edges re-attest it.
        workingAtom(true);
        messageList?.setRequestPending(true);
        return;
      }
      case "queueUpdate": {
        // The composer queue box's live view. Session-scoped -- a leaked
        // orphan channel must not paint another session's queue -- except
        // before the atom is set (the attach's own re-attestation must
        // land; channel scoping already limits frames to one session).
        const sid = (data as { sessionId?: string }).sessionId;
        const current = sessionIdAtom();
        if (current !== null && sid !== current) return;
        ingestQueue(data.items);
        return;
      }
      case "queueOpResult": {
        // Cancel/edit verdict: an ok needs no row (the next queueUpdate
        // re-attests the view); a refusal lands as the honest system line.
        if (data.ok) return;
        messageList?.handleSystemMessage({
          content: typeof data.error === "string" ? data.error : "The queue action was refused.",
        });
        return;
      }
    }

    // The echo is the outbox ack. Settle it keyed by the frame's session,
    // BEFORE the active-session filter below: dropping a non-active echo
    // would leave its row re-flushing forever with its files leaked.
    if (data.type === "userMessage" && typeof data.clientMessageId === "string" && data.clientMessageId !== "") {
      const ackSid = (data as { sessionId?: string }).sessionId ?? sessionIdAtom();
      if (ackSid) removeOutbox(ackSid, data.clientMessageId);
      pendingOutboxFiles.delete(data.clientMessageId);
    }

    if (!messageList) return;

    // Defense in depth: content events should only arrive for the active
    // session, but a leaked orphaned channel must not corrupt the UI.
    // sessionState is broadcast for all sessions (sidebar indicators).
    if (data.type !== "sessionState") {
      const msgSessionId = (data as { sessionId?: string }).sessionId;
      if (msgSessionId && msgSessionId !== sessionIdAtom()) {
        return;
      }
    }

    // A transcript that grew after the attach's cursor report can no longer
    // be reconstructed as a delta, so the next reconnect falls back to a
    // full replay. Replay-burst events (replayPending) are exempt: they
    // arrive before the cursor report and are what it was measured for.
    // Cold-log browse suppression is exempt too: the events rendered
    // nowhere, so the cursor still describes the live transcript exactly,
    // and the next delta attach re-delivers the suppressed tail once (no
    // duplicates, no gaps). The sidebar spinner (sessionState/working) and
    // the header atoms keep flowing while suppressed -- only transcript
    // rendering stops.
    const browseViewActive = viewedLogId !== null;
    if (!replayPending && !browseViewActive && CONVERSATION_EVENT_TYPES.has(data.type)) {
      dirtySinceAttach = true;
    }
    // Transcript writes go to the sink while a cold log is on screen. The
    // remaining work in the cases below (working/title/cursor atoms, the
    // error's optimistic working flip) is live-session state, not the
    // visible transcript, and runs either way.
    const list = browseViewActive ? LOG_VIEW_SINK : messageList;

    switch (data.type) {
      case "userMessage":
        list.handleUserMessage(data);
        break;
      case "assistantMessage":
        list.handleAssistantMessage(data);
        break;
      case "thinking":
        list.handleThinking(data);
        break;
      case "toolCall":
        list.handleToolCall(data);
        break;
      case "toolResult":
        list.handleToolResult(data);
        break;
      case "compacting":
        list.handleCompacting(data);
        break;
      case "commandResult":
        list.handleCommandResult(data);
        break;
      case "question":
        list.handleQuestion(data);
        // Replays are silent: a burst re-delivers already-answered
        // questions whose answer frame lands right behind, so a mid-burst
        // notify would be a false edge.
        if (!replayPending) questionHeld();
        break;
      case "questionAnswered":
        if (!data.sessionId || data.sessionId === sessionIdAtom()) {
          list.handleQuestionAnswered(data);
          questionAnswered();
        }
        break;
      case "streamingChunk":
        list.handleStreamingChunk(data);
        break;
      case "streamingReasoningChunk":
        list.handleStreamingReasoningChunk(data);
        break;
      case "streamingToolCall":
        // Live in-flight tool preview: dropped by the browse-mode sink like
        // every other live-session transcript write.
        list.handleStreamingToolCall(data);
        break;
      case "streamReset":
        // Drop the dead attempt's in-flight text/thinking before the
        // retry's deltas stream in (see message-list.handleStreamReset).
        list.handleStreamReset();
        break;
      case "assistantTextReplaced":
        // A PROVIDER_RESPONSE handler rewrote the streamed text (the
        // notes-store expansion lever): replace the open streaming row's body +
        // copy source. No open row (replay / non-streaming shape) is a
        // no-op -- never an append (message-list.handleAssistantTextReplaced).
        list.handleAssistantTextReplaced(data);
        break;
      case "taskProgress":
        list.handleTaskProgress(data);
        break;
      case "tokenUsage":
        // Absent costUsd (no pricing, an unpriced model, a legacy frame)
        // puts the strip dark.
        sessionCostAtom(typeof data.costUsd === "string" && data.costUsd !== "" ? data.costUsd : null);
        list.handleTokenUsage(data);
        break;
      case "compactionResult":
        list.handleCompactionResult(data);
        break;
      case "systemMessage":
        list.handleSystemMessage(data);
        break;
      case "sessionState":
        if (data.key === "cursor") {
          // End of the attach's replay burst: the transcript ends exactly at
          // this full-log position, a valid delta cursor for the next
          // reconnect.
          attachCursor = Number(data.value);
          replayPending = false;
        }
        if (data.key === "working") {
          const sid = (data as { sessionId?: string }).sessionId;
          if (sid) {
            sessionWorkingMap.set(sid, Boolean(data.value));
            if (sid === sessionIdAtom()) {
              workingAtom(Boolean(data.value));
              // Turn boundary for the message footer: false commits the
              // in-flight row with its timestamp/duration footer (message-list
              // owns the turn clock; other sessions' flips never touch it).
              list.noteWorking(Boolean(data.value));
            }
          }
          onWorkingMapChange?.();
        }
        if (data.key === "model") {
          currentModelAtom(data.value as string);
        }
        if (data.key === "models") {
          modelsAtom(data.value as string[]);
        }
        if (data.key === "effectiveReasoningEffort") {
          // null (or a JSON-dropped value) = unset.
          reasoningEffortAtom(typeof data.value === "string" ? data.value : null);
        }
        if (data.key === "reasoningEffortSource") {
          reasoningSourceAtom(typeof data.value === "string" ? data.value : null);
        }
        if (data.key === "profile") {
          currentProfileAtom(data.value as string);
        }
        if (data.key === "title") {
          sessionTitleAtom(typeof data.value === "string" ? data.value : null);
        }
        if (data.key === "sttEnabled") {
          // The mic affordance follows the server's live STT target: the
          // sessionCreated payload seeds it, and a sttUrl/sttModel write pushes
          // the flip here (the flag is server-wide, so every panel takes it --
          // unlike toolExec there is no per-session variant to re-target).
          sttEnabledAtom(Boolean(data.value));
        }
        if (data.key === "toolExec") {
          // Per-session posture push after a webui fence flip. sessionState
          // is delivered cross-session (sidebar working indicators), so
          // rebind explicitly: only the client attached to the pushed
          // session repaints its header strip.
          const pushSid = (data as { sessionId?: string }).sessionId;
          if (pushSid && pushSid === sessionIdAtom()) {
            toolExecAtom(typeof data.value === "string" ? data.value : "");
          }
        }
        // hideThinking is deliberately NOT forwarded: reasoning visibility is
        // this browser's view preference, so a CLI /thinking toggle must
        // not repaint the webui transcript. The CLI's own
        // notice still arrives as a commandResult row, and message-list's
        // hideThinking engine (handleSessionState/setHideThinking) is intact --
        // the header chip drives it now, not the server.
        if (data.key !== "hideThinking") list.handleSessionState(data);
        break;
      case "error": {
        if (pendingSubagentAttach !== null) {
          // The subagent-row attach failed (any error): honest card in the
          // empty pane -- the worker's own durable log stays one click away
          // (the settled view keys on the SAME id the attach used), and no
          // raw "Session not found" bubble enters the transcript. Not a run
          // error: no aria-live terminal edge, no working flip.
          const failedSid = pendingSubagentAttach;
          pendingSubagentAttach = null;
          messageList?.showAttachUnavailable({ onViewLog: () => viewLog(failedSid) });
          break;
        }
        // Terminal marker first, flip second: the working-effect that rides
        // the flip must see WHY the turn ended (aria-live, see app.tsx).
        onRunError?.();
        workingAtom(false);
        list.handleError(data);
        break;
      }

      default:
        console.warn("[chat] Unknown message type:", (data as { type: string }).type);
    }
  }

  function connect(): void {
    if (ws) {
      ws.close();
      ws = null;
    }
    authFailed = false;
    // A fresh socket re-attests the list from scratch: the watermark dies
    // with the old one (missed pushes during the gap are exactly what the
    // mismatch rule exists for, and the authOk listLogs below is bare).
    logsGen = null;
    logsFullReattestPending = false;
    // The next handshake re-attests the skew; a banner must not ride a
    // socket that has not spoken to this daemon yet.
    versionSkewAtom(false);
    // A reconnect can land on a differently-priced daemon; the replay
    // burst re-attests the cost line.
    sessionCostAtom(null);
    // The workspace-status bridge rides this socket: bumps and gutter blob
    // reads send through it (files/status.ts). Absent provider => this
    // module never produces a frame on its own.
    attachStatusTransport((msg) => send(msg));

    try {
      ws = new WebSocket(connectUrl());
    } catch (e) {
      logger.error("[chat] WS connection failed:", e);
      connectedAtom(false);
      verifyTokenAndReconnect();
      return;
    }

    ws.onopen = () => {
      if (!token) {
        // Nothing to auth with; verifyTokenAndReconnect routes to onAuthFailure.
        verifyTokenAndReconnect();
        return;
      }
      // The token rides the first WS message, not the upgrade URL. Nothing
      // else may be sent before it: the server gates all non-AUTH traffic.
      // connectedAtom flips on authOk, so no connected effects (listProfiles
      // etc.) can race ahead of the handshake.
      // toolCallDeltas: this bundle accumulates the preview `delta`
      // increments (additive capability; an old daemon ignores the field and
      // keeps shipping cumulative frames, which this bundle also renders).
      send({ type: "auth", token, toolCallDeltas: true });
    };

    ws.onmessage = (event: MessageEvent) => {
      let data: ServerMessage;
      try {
        data = JSON.parse(event.data as string);
      } catch {
        console.warn("[chat] Invalid JSON received");
        return;
      }
      handleServerMessage(data);
    };

    ws.onclose = () => {
      connectedAtom(false);
      workingAtom(false);
      ws = null;
      // The workspace-status bridge loses its wire: pending blob reads
      // settle as misses (gutters clear) and the join resets, so badges
      // never outlive the connection that produced them. The next
      // connect() re-attaches; a provider on the far side pushes again.
      attachStatusTransport(null);
      // Nobody will ever answer in-flight transcribes over a dead socket.
      rejectPendingTranscripts("connection closed");
      // Same for waiting image boxes: honest failure, no dangling promise.
      rejectPendingImageFetches("connection closed");
      // A reply that never lands is the one refusal the client cannot state
      // as a no-op: the cut may have reached the server. Drop the ledger,
      // dirty the transcript (the reconnect replays the truth), and say so.
      if (pendingEdits.size > 0) {
        pendingEdits.clear();
        dirtySinceAttach = true;
        messageList?.handleSystemMessage({
          content:
            "The answer to that edit never arrived: the wire dropped. The transcript re-attests on reconnect.",
        });
      }
      verifyTokenAndReconnect();
    };

    ws.onerror = () => {
      connectedAtom(false);
      workingAtom(false);
    };
  }

  // Verify the token over HTTP; stop reconnecting on 401, otherwise (including
  // network errors -- server may just be down) keep trying.
  function verifyTokenAndReconnect(): void {
    if (authFailed) return;

    if (!token) {
      authFailed = true;
      onAuthFailure?.();
      return;
    }

    fetch(`/verify`, {
      headers: { "x-hotdog-token": token },
    })
      .then((res) => {
        if (res.status === 401) {
          authFailed = true;
          onAuthFailure?.();
        } else {
          scheduleReconnect();
        }
      })
      .catch(() => scheduleReconnect());
  }

  function scheduleReconnect(): void {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 3000);
  }

  function disconnect(): void {
    authFailed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      ws.close();
      ws = null;
    }
    connectedAtom(false);
    workingAtom(false);
  }

  /** True when the frame hit an open socket; prompt callers route the
   *  dead case through the outbox (see sendMessage). */
  function send(obj: Record<string, unknown>): boolean {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    console.warn("[chat] WS not connected");
    return false;
  }

  /** Attachment bytes, memory-only for this tab: localStorage would choke on
   *  base64. A same-tab reconnect resends them; a reload can't, and the
   *  restored row says they were dropped. */
  const pendingOutboxFiles = new Map<string, UploadFileWire[]>();

  function newClientMessageId(): string {
    return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `cid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  /** The authOk seam: every queued prompt FIFO, one send per row. Rows live
   *  until their echo acks them, so a flush cut short by another drop
   *  re-sends exactly the unsettled tail; the server's id admission turns
   *  replays into settling no-ops. */
  function flushOutbox(): void {
    pruneExpiredOutbox(Date.now());
    for (const sid of outboxSessions()) {
      for (const row of loadOutbox(sid)) {
        const files = pendingOutboxFiles.get(row.id);
        send({
          type: "send",
          sessionId: sid,
          content: row.text,
          clientMessageId: row.id,
          ...(row.steer ? { steering: true } : {}),
          ...(files && files.length > 0 ? { files } : {}),
        });
      }
    }
  }

  /** Prompts persist to the outbox BEFORE the socket is touched, settled by
   *  the userMessage echo carrying the same id. A dead socket is a visible
   *  queued row, never an evaporating warn. */
  function sendMessage(
    content: string,
    files?: UploadFileWire[],
    steer = false,
  ): "sent" | "queued" | "refused" {
    const sid = sessionIdAtom();
    if (!sid) {
      console.warn("[chat] No active session");
      return "refused";
    }
    const id = newClientMessageId();
    if (
      !appendOutbox(sid, {
        id,
        text: content,
        ts: Date.now(),
        ...(files && files.length > 0 ? { att: true } : {}),
        ...(steer ? { steer: true } : {}),
      })
    ) {
      // Cap or failed persist: the composer keeps its text.
      messageList?.handleSystemMessage({
        content: `Outbox full (${OUTBOX_MAX} queued prompts) -- nothing was queued; reconnect drains the queue first.`,
      });
      return "refused";
    }
    if (files && files.length > 0) pendingOutboxFiles.set(id, files);
    const wrote = send({
      type: "send",
      sessionId: sid,
      content,
      clientMessageId: id,
      ...(files && files.length > 0 ? { files } : {}),
      ...(steer ? { steering: true } : {}),
    });
    if (wrote) {
      workingAtom(true);
      // The Thinking row answers the click, not the round trip (the wire's
      // working frame re-attests the same posture when it lands).
      messageList?.setRequestPending(true);
      return "sent";
    }
    messageList?.handleUserMessage({
      content,
      clientMessageId: id,
      queued: true,
      // Same predicate as the reload restore: bytes this tab still holds
      // ride the flush.
      ...(files && files.length > 0 && !pendingOutboxFiles.has(id)
        ? { droppedAttachments: true }
        : {}),
    });
    return "queued";
  }

  function sendSlashCommand(command: string): boolean {
    if (!sessionIdAtom()) return false;
    return send({ type: "command", sessionId: sessionIdAtom(), command });
  }

  /** Edit-and-resend (the failed turn's retry is the same frame with the
   *  prompt's unchanged text). Live-only: a queued edit would rewind a
   *  context that may have moved in the meantime, so every refusal answers
   *  on the click instead of riding the outbox. */
  function editResend(clientMessageId: string, content: string): boolean {
    const sid = sessionIdAtom();
    if (!sid || !clientMessageId) return false;
    const refuse = (why: string): false => {
      messageList?.handleSystemMessage({ content: why });
      return false;
    };
    const view = sessionViewAtom();
    if (view.mode !== "attached" || view.workerView) {
      return refuse("Edits reach only the session you are attached to -- nothing was sent.");
    }
    if (!connectedAtom()) {
      return refuse("Disconnected -- edits need the wire. Nothing was sent.");
    }
    // Mid-run: the server refuses the same way; nothing was cut or sent here.
    if (workingAtom()) {
      return refuse("A run is in flight: wait for it to finish or interrupt before editing -- nothing was sent.");
    }
    const requestId = ++editReqSeq;
    pendingEdits.set(requestId, { clientMessageId, content });
    if (!send({ type: "editResend", sessionId: sid, clientMessageId, content, requestId })) {
      pendingEdits.delete(requestId);
      return refuse("Disconnected -- edits need the wire. Nothing was sent.");
    }
    return true;
  }

  function cancel(): void {
    if (!sessionIdAtom()) return;
    send({ type: "cancel", sessionId: sessionIdAtom() });
    // Clear working state optimistically so the spinner stops immediately.
    const sid = sessionIdAtom();
    if (sid) sessionWorkingMap.set(sid, false);
    workingAtom(false);
    // ...and the chat-log tell with it, on the same click (the Stop edge; the
    // wire's working:false frame that follows is a no-op here).
    messageList?.setRequestPending(false);
  }

  // Queue ops (the composer queue box): fire-and-forget C2S frames, the
  // verdict and the re-attested view both ride the server's pushes
  // (queueOpResult refusal / queueUpdate). No optimistic row mutation.
  let queueReqSeq = 0;
  function queueCancel(id: string): void {
    const sid = sessionIdAtom();
    if (!sid || !id) return;
    send({ type: "queueCancel", sessionId: sid, id, requestId: ++queueReqSeq });
  }
  function queueEdit(id: string, content: string): void {
    const sid = sessionIdAtom();
    if (!sid || !id) return;
    send({ type: "queueEdit", sessionId: sid, id, content, requestId: ++queueReqSeq });
  }

  /**
   * Flip the ATTACHED session's runtime exec-fence policy (the header strip's
   * toggle). Deliberately NOT optimistic like cancel(): the strip repaints
   * only from the server's sessionState(key:"toolExec") push, so a refused
   * toggle (inline plane, dead session) can never leave a lying posture.
   */
  function setExecFencePolicy(policy: "off" | "probe"): void {
    if (!sessionIdAtom()) return;
    send({ type: "execFence", sessionId: sessionIdAtom(), policy });
  }

  function createSession(opts: Record<string, unknown> = {}): void {
    const profile = (opts.profile as string | undefined) || currentProfileAtom();
    send({ type: "createSession", ...opts, profile });
  }

  function switchSession(sessionId: string, opts?: { subagent?: boolean }): void {
    pendingSubagentAttach = opts?.subagent === true ? sessionId : null;
    send({ type: "switchSession", sessionId });
    sessionIdAtom(sessionId);
    // The act of attaching IS the look: the card's dot clears on the click
    // itself, not on the server's sessionCreated reply (which clears it
    // again -- a no-op -- when the attach lands).
    clearCatchup(sessionId);
    noteCatchupLook(sessionId);
    // Per-session truth: the new session's frames re-attest the cost line.
    sessionCostAtom(null);
    // The queue box shows ONE session's queue: the new session's first
    // queueUpdate re-attests it (an empty queue simply never pushes).
    ingestQueue([]);
    messageList?.clear();
    workingAtom(sessionWorkingMap.get(sessionId) ?? false);
    listSessions(); // Refresh sidebar highlight
  }

  function deleteSession(sessionId: string): void {
    send({ type: "deleteSession", sessionId });
    sessionWorkingMap.delete(sessionId);
    listSessions();
  }

  // Dismiss: idle-only teardown whose log and pin survive (server-side
  // handleDismissSession). No follow-up list unlike deleteSession -- the
  // handler's SESSIONS/LOGS_LISTED broadcast is the reconcile and covers
  // both sidebar halves, so a re-list here would only race it.
  function dismissSession(sessionId: string): void {
    send({ type: "dismissSession", sessionId });
    sessionWorkingMap.delete(sessionId);
  }

  function renameSession(sessionId: string, newName: string): void {
    send({ type: "renameSession", sessionId, newName });
    listSessions();
  }

  // Server-side pin flip (pin-store.ts). Deliberately no follow-up list:
  // the handler's SESSIONS/LOGS_LISTED broadcast is the reconcile, and it
  // covers the cold half too -- a re-list here would race it needlessly.
  function setPinned(sessionId: string, pinned: boolean): void {
    send({ type: "setPinned", sessionId, pinned });
  }

  function listSessions(): void {
    send({ type: "listSessions" });
  }

  function sendCommand(command: string): void {
    if (!sessionIdAtom()) return;
    send({ type: "command", sessionId: sessionIdAtom(), command });
  }

  function sendQuestionAnswer(answers: Record<string, string>): void {
    if (!sessionIdAtom()) return;
    send({ type: "questionAnswer", sessionId: sessionIdAtom(), answers });
  }

  function requestCompletions(
    line: string,
    cursorPos: number,
    onResult: (options: CompletionItem[], prefix: string) => void,
  ): void {
    if (!sessionIdAtom()) return;
    completionReqId++;
    completionCallback = onResult;
    // The shared ignore pref (ignores-pref.ts; the palette's Alt+I writes
    // the same key).
    const respectIgnores = loadRespectIgnores();
    send(
      respectIgnores === false
        ? { type: "complete", sessionId: sessionIdAtom(), requestId: completionReqId, line, cursorPos, respectIgnores: false }
        : { type: "complete", sessionId: sessionIdAtom(), requestId: completionReqId, line, cursorPos },
    );
  }

  /**
   * Upload one recording (base64, no data: prefix) and await the transcript.
   * Rejects with the server's readable error on any failure (see S2C.TRANSCRIPT).
   */
  function transcribe(mimeType: string, data: string): Promise<string> {
    const id = `stt-${++transcribeSeq}`;
    const req: TranscribeRequestWire = { type: "transcribe", id, mimeType, data };
    return new Promise<string>((resolve, reject) => {
      pendingTranscripts.set(id, { resolve, reject });
      send(req);
    });
  }

  function setSession(sessionId: string, keepTranscript = false): void {
    const container = getMessageListContainer();
    if (!container) {
      console.warn("[chat] message list container not mounted");
      return;
    }
    // Reuse the manager across sessions: it is session-agnostic (the
    // question-answer callback reads sessionIdAtom() at call time and
    // clear() resets all its state), and recreating it would re-attach the
    // container's scroll listener on every switch.
    messageList ??= createMessageList(container, {
      // Seed from this browser's preference: a fresh list (first attach, or a
      // list rebuilt by a later app boot) starts in the state the user left it.
      hideThinking: hideThinkingAtom(),
      onQuestionAnswer: (answers) => sendQuestionAnswer(answers),
      // Lazy history: scrolling near the top pages older entries through the
      // loadOlder seam (see requestOlderHistory + message-list's TOP_TRIGGER_PX).
      onNearTop: () => requestOlderHistory(),
      // History image stubs: a placeholder box trades its
      // coordinate for the ONE image through the socket (fetchImage /
      // fetchImageResult, correlated).
      onFetchImage: (entryIndex, imageIndex) => fetchHistoryImage(entryIndex, imageIndex),
      // Jump-to-bottom rides the composer seam (#input-area, via ref); the
      // manager hides it while the view follows the bottom. No host: no button.
      jumpHost: getJumpHost?.() ?? undefined,
      onEditResend: (clientMessageId, content) => editResend(clientMessageId, content),
    });
    // The R3 read-only intent survives this construction (the worker attach
    // may have landed before the manager existed).
    messageList.setQuestionReadOnly(questionReadOnlyWanted);
    // A manager built here (first attach, or a rebuild after logout) starts
    // in the posture the named view says, not in "no affordances".
    refreshEditAffordances();
    sessionIdAtom(sessionId);
    sessionCostAtom(null); // same per-session rule as switchSession
    ingestQueue([]); // same per-session rule as switchSession
    // A delta replay only sends the tail the transcript does not already
    // hold (it ends exactly at the attach cursor): clearing would lose the
    // prefix. Full replays always clear first.
    if (!keepTranscript) messageList.clear();
    // Reload restore: undelivered outbox rows come back marked queued;
    // their attachments' bytes died with the old tab.
    for (const row of loadOutbox(sessionId)) {
      messageList.handleUserMessage({
        content: row.text,
        clientMessageId: row.id,
        queued: true,
        ...(row.att && !pendingOutboxFiles.has(row.id) ? { droppedAttachments: true } : {}),
      });
    }
  }

  function listProfiles(): void {
    send({ type: "listProfiles" });
  }

  function switchProfile(profileName: string): void {
    const sessionId = sessionIdAtom();
    if (!sessionId) {
      console.warn("[chat] No active session for profile switch");
      return;
    }
    send({ type: "switchProfile", sessionId, profileName });
  }

  /**
   * Steer the worker task whose session is on screen through the EXISTING
   * validated route (C2S taskFollowup -> handleTaskFollowup ->
   * TaskManager.sendFollowUp: running task with a live turn, or the
   * follow-up is eaten as a pending question's answer). No client echo and
   * no pending-echo ledger: the drained steer rides the worker's own
   * USER_MESSAGE event through the live-tail producer, so the watcher sees
   * it exactly once live (settled views read the log's origin:"user" lane
   * -- the existing rule), and a refusal has nothing to retract because it
   * never painted a row. Refusals land on taskControl (see onTaskControl).
   */
  function taskFollowup(taskId: string, message: string): void {
    const text = message.trim();
    if (!taskId || !text) return;
    send({ type: "taskFollowup", taskId, message: text });
  }

  /** Cancel a live task (C2S taskInterrupt -> TaskManager.interruptTask). */
  function interruptTask(taskId: string): void {
    if (!taskId) return;
    send({ type: "taskInterrupt", taskId });
  }

  function getCurrentProfile(): string {
    return currentProfileAtom();
  }

  connect();

  function listLogs(since?: LogListCursorWire | null): void {
    // Delta-cost refresh, gated by the watermark: `since` rides only while
    // this socket holds a trusted gen (a FULL frame landed on it); with no
    // watermark the request stays bare and the reply is the FULL frame.
    // (A mismatch caught later on the reply triggers the bare
    // re-attest -- see the logsListed case.)
    send(since && logsGen !== null ? { type: "listLogs", since } : { type: "listLogs" });
  }

  function loadLog(logId: string): void {
    send({ type: "loadLog", logId });
  }

  /**
   * The close control's optimistic half: flip the DISPLAY state back to
   * attached so the composer unlocks with the click (the existing
   * clear-on-close doctrine). The caller pairs it with the re-attach
   * switchSession; transcript-suppression bookkeeping stays with
   * sessionCreated (the replay must land before live events render, or the
   * tail would double).
   */
  function clearView(): void {
    peekTargetId = null;
    seek = null;
    // A failed claim (refused switch, no sessionCreated) must not leave the
    // button dead: closing the view re-arms it for the next peek.
    takeoverPending = false;
    const v = sessionViewAtom();
    if (v.mode === "attached") return;
    sessionViewAtom({
      mode: "attached",
      attachedId: sessionIdAtom(),
      subjectId: null,
      workerView: v.workerView,
      note: null,
    });
    refreshEditAffordances();
  }

  function viewLog(logId: string, seekText?: string, atIndex?: number): void {
    // A view change ends any in-flight subagent-attach window too (a late
    // error frame must not card the log view).
    pendingSubagentAttach = null;
    startSeek(logId, seekText, atIndex);
    // A position turns the read into a FULL-LOG view: the reply's indexes are
    // full-log and its paging walks that space (see viewAtFullLog).
    viewAtFullLog = typeof atIndex === "number";
    send({ type: "viewLog", logId, ...(typeof atIndex === "number" ? { atIndex } : {}) });
  }

  /**
   * PEEK at another session's history, read-only (a live search hit).
   * Rides the SAME viewLog read: the log is durable and addressable by id
   * whether the session is live or cold, so NOTHING attaches -- the socket
   * keeps its session, live transcript events keep rendering nowhere
   * (LOG_VIEW_SINK), and the composer stays locked by the view capability.
   * The pane's banner carries the explicit claim: takeOver().
   */
  function peekSession(logId: string, seekText?: string): void {
    peekTargetId = logId;
    viewLog(logId, seekText);
  }

  /**
   * Take over the peek: exactly what a normal attach does (switchSession +
   * its sidebar refresh -- the server replays, sessionCreated flips the view
   * back to attached). Guarded so a stray double-click can never fire a
   * second attach, and an observe view (a cold log) can never claim a
   * session it did not peek.
   */
  function takeOver(): void {
    if (takeoverPending) return;
    const view = sessionViewAtom();
    if (view.mode !== "peeking" || view.subjectId === null) return;
    takeoverPending = true;
    switchSession(view.subjectId);
  }

  /** Arm (or clear) the seek for the view this open is about to show. A
   *  position wins over a needle: only one is ever passed, and the entry
   *  index is the deeper claim (it names a line, not a string). */
  function startSeek(logId: string, seekText?: string, atIndex?: number): void {
    const needle = seekText?.trim().toLowerCase() ?? "";
    const target: SeekTarget | null =
      typeof atIndex === "number" ? { kind: "entry", entryIndex: atIndex } : needle === "" ? null : { kind: "text", needle };
    seek = target === null ? null : { id: logId, target };
  }

  /**
   * One seek step, run after each page lands in the pane: scroll-land on
   * the match if it renders; else page once more while the seam is open;
   * an exhausted seam ends it with the honest note. Terminates by
   * construction -- windowOlderThan's hasOlder-true pages strictly decrease
   * the held oldestIndex, the once-per-gap guard keeps one page in flight,
   * and every end (found / exhausted / refused / epoch moved / any attach)
   * clears the seek. No invented retry loop.
   */
  function advanceSeek(): void {
    if (seek === null) return;
    const landed =
      seek.target.kind === "entry"
        ? messageList?.revealEntryIndex(seek.target.entryIndex) === true
        : messageList?.revealMatch(seek.target.needle) === true;
    if (landed) {
      seek = null;
      return;
    }
    if (historyWindow !== null) {
      requestOlderHistory();
      return;
    }
    const target = seek.target;
    seek = null;
    sessionViewAtom({
      ...sessionViewAtom(),
      note: target.kind === "entry" ? entryUnreachableNote(target.entryIndex) : MATCH_UNREACHABLE_NOTE,
    });
  }

  /** End a seek whose seam closed on a refusal for this exact view id. */
  function settleSeekUnreachable(id: string): void {
    if (seek === null || seek.id !== id) return;
    const target = seek.target;
    seek = null;
    sessionViewAtom({
      ...sessionViewAtom(),
      note: target.kind === "entry" ? entryUnreachableNote(target.entryIndex) : MATCH_UNREACHABLE_NOTE,
    });
  }

  /**
   * Lazy history: the scroll-up trigger (the manager's top-zone edge). Fires
   * the ONE loadOlder page the pane may have in flight (once-per-gap guard).
   * No window / a page already open / a closed socket: silence. A refusal frees the slot and the next
   * edge retries; a disconnect re-attests the window through the attach
   * burst -- the existing reconnect doctrine, no invented retry loop.
   */
  function requestOlderHistory(): void {
    const win = historyWindow;
    if (!win || olderInFlight !== null) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    olderReqSeq++;
    olderInFlight = olderReqSeq;
    send(
      win.fullLog
        ? { type: "loadOlder", requestId: olderReqSeq, logId: win.id, atIndex: win.oldestIndex }
        : {
            type: "loadOlder",
            requestId: olderReqSeq,
            logId: win.id,
            olderThan: win.oldestIndex,
            ...(win.epochToken !== null ? { epochToken: win.epochToken } : {}),
          },
    );
  }

  function deleteLog(logId: string): void {
    send({ type: "deleteLog", logId });
  }

  function searchLogs(query: string, requestId: number): void {
    const q = query.trim();
    if (q === "") return;
    send({ type: "searchLogs", query: q, requestId });
  }

  /** Page the RECENT LOGS list strictly older than the shipped cursor.
   *  The caller owns the request id and the in-flight guard (the searchLogs
   *  doctrine); the size rides the server's window default. */
  function loadOlderLogs(requestId: number, olderThan: LogListCursorWire): void {
    send({ type: "loadOlderLogs", requestId, olderThan });
  }

  /** Ask the server for a live config snapshot (settings viewer). The reply
   *  rides onConfigSnapshot with the same id; stale replies drop client-side. */
  function requestConfigSnapshot(requestId: number): void {
    send({ type: "configSnapshot", requestId });
  }

  /** Persist one config value (settings editor). Scalars ride { value },
   *  JSON containers / writeOnly secret replaces ride { valueText }. The
   *  reply rides onSetConfigKey with the same id; stale replies drop
   *  client-side. */
  function setConfigKey(requestId: number, keyPath: string, payload: ConfigEditPayload): void {
    send({ type: "setConfigKey", requestId, keyPath, ...payload });
  }

  /** Append/remove on the additive editConfigList pair (generic arrays AND
   *  providers). append: the array path + the typed `value` (a primitive
   *  list) or `name` (providers -- their elements are objects); remove:
   *  "<array>[<index>]" with the index riding IN the keyPath (the optional
   *  echo must agree). Each field rides ONLY when defined -- a provider
   *  frame carries no value key, a primitive frame no name key. The reply
   *  rides onEditConfigList with the same id; stale replies drop client-side.
   *  No value bytes ride this frame in either direction -- an append's only
   *  payload is the caller's own name/scalar, never a secret. */
  function editConfigList(
    requestId: number,
    keyPath: string,
    op: ConfigListOp,
    name?: string,
    index?: number,
    value?: string | number | boolean,
  ): void {
    send({
      type: "editConfigList",
      requestId,
      keyPath,
      op,
      ...(name !== undefined ? { name } : {}),
      ...(index !== undefined ? { index } : {}),
      ...(value !== undefined ? { value } : {}),
    });
  }

  /** List a workspace directory (workbench file tree); omit path for the
   *  roots. The reply rides onListDir with the same id. */
  function listDir(requestId: number, path?: string): void {
    send(path !== undefined ? { type: "listDir", requestId, path } : { type: "listDir", requestId });
  }

  /** Search files under the server's roots (palette files mode); the reply
   *  rides onSearchFiles with the same id. The query matches root-relative
   *  path text, never acts as a path. respectIgnores === false asks the
   *  walk to include the ignore-matching dirs; any other value keeps the
   *  frame byte-identical to the legacy one (the field rides ONLY when
   *  false). */
  function searchFiles(requestId: number, query: string, respectIgnores?: boolean): void {
    const q = query.trim();
    if (q === "") return;
    send(
      respectIgnores === false
        ? { type: "searchFiles", query: q, requestId, respectIgnores: false }
        : { type: "searchFiles", query: q, requestId },
    );
  }

  /** Read a line-window page of a text file (workbench file viewer). The
   *  reply rides onReadFile with the same id; offset is 0-based lines-to-skip. */
  function readFile(requestId: number, path: string, offset?: number, limit?: number): void {
    send({
      type: "readFile",
      requestId,
      path,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  // Write family (workbench file ops): one additive frame per op, all
  // answered by fileOpResult with the same id. Optional fields ride spread,
  // absent-not-null (the readFile idiom).
  function createFile(requestId: number, path: string): void {
    send({ type: "createFile", requestId, path });
  }

  function createDir(requestId: number, path: string): void {
    send({ type: "createDir", requestId, path });
  }

  function renamePath(requestId: number, oldPath: string, newPath: string): void {
    send({ type: "renamePath", requestId, oldPath, newPath });
  }

  function deletePath(requestId: number, path: string): void {
    send({ type: "deletePath", requestId, path });
  }

  function saveFile(requestId: number, path: string, content: string, baseMtimeMs?: number): void {
    send({
      type: "saveFile",
      requestId,
      path,
      content,
      ...(baseMtimeMs !== undefined ? { baseMtimeMs } : {}),
    });
  }

  return {
    connect,
    disconnect,
    sendMessage,
    sendSlashCommand,
    editResend,
    queueCancel,
    queueEdit,
    cancel,
    setExecFencePolicy,
    createSession,
    switchSession,
    deleteSession,
    dismissSession,
    renameSession,
    setPinned,
    listSessions,
    listLogs,
    loadLog,
    viewLog,
    peekSession,
    takeOver,
    clearView,
    deleteLog,
    searchLogs,
    loadOlderLogs,
    requestConfigSnapshot,
    setConfigKey,
    editConfigList,
    listDir,
    searchFiles,
    readFile,
    createFile,
    createDir,
    renamePath,
    deletePath,
    saveFile,
    sendCommand,
    sendQuestionAnswer,
    requestCompletions,
    setSession,
    listProfiles,
    switchProfile,
    getCurrentProfile,
    send,
    ws,
    sessionIdAtom,
    sessionViewAtom,
    subSessionsAtom,
    openSubSession,
    sessionTitleAtom,
    currentModelAtom,
    modelsAtom,
    reasoningEffortAtom,
    reasoningSourceAtom,
    profilesAtom,
    currentProfileAtom,
    connectedAtom,
    versionSkewAtom,
    workingAtom,
    sessionWorkingMap,
    messageListAtom: () => messageList,
    sttEnabledAtom,
    toolExecAtom,
    hideThinkingAtom,
    toggleHideThinking,
    transcribe,
    tasksAtom,
    sessionKindAtom,
    sessionParentAtom,
    catchupAtom,
    taskFollowup,
    interruptTask,
    clearTasks,
  };
}
