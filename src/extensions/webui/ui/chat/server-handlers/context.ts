// The dispatch seam for the server-message handler maps: one module per
// server-message domain (see the siblings), keyed by frame type. The maps
// receive a ServerHandlerContext instead of the createChat closure. Stable
// references (atoms, ledgers, app callbacks, closure helpers) ride as plain
// members; the mutable view state rides accessors over chat.ts's closure
// `let`s, because the connect/reconnect/outbox lifecycle owns those
// bindings -- the maps must not move them.

import type { Atom } from "../../utils.ts";
import type { MessageListManager, UiImage } from "../message-list.ts";
import type {
  CompletionItem,
  LogEntry,
  LoadOlderLogsPage,
  LogsListWindowMeta,
  ServerMessage,
} from "../chat-messages.ts";
import type {
  SeekTarget,
  SessionViewState,
  SubSessionNav,
  SubSessionRange,
} from "../chat-view-state.ts";
import type { LogInfo, SessionInfo } from "../../sidebar/sessions.tsx";
import type { ProfileInfo } from "../chat.ts";
import type {
  TaskInfoWire,
  TaskControlWire,
  SearchHitWire,
  ConfigSnapshotResultWire,
  SetConfigKeyResultWire,
  EditConfigListResultWire,
  CronListedWire,
  ListDirResultWire,
  SearchFilesResultWire,
  ReadFileResultWire,
  FileOpResultWire,
  LogListCursorWire,
} from "@extensions/websocket/protocol.ts";

/** One frame handler: the chat closure's context plus the frame, narrowed to
 *  exactly this handler's type (the map is keyed by `data.type`, so a handler
 *  only ever runs for a frame of its own type). */
export type ServerHandler<T extends ServerMessage["type"] = ServerMessage["type"]> = (
  ctx: ServerHandlerContext,
  data: Extract<ServerMessage, { type: T }>,
) => void;

/** Transcript-domain handler: same, plus the chosen sink (`list`) -- the
 *  browse-mode stand-in while a cold log is on screen, else the live
 *  manager. */
export type TranscriptHandler<T extends ServerMessage["type"] = ServerMessage["type"]> = (
  ctx: ServerHandlerContext,
  list: MessageListManager,
  data: Extract<ServerMessage, { type: T }>,
) => void;

/** chat.ts's frame logger ("[chat]" prefix); handlers log through ctx so the
 *  prefix and surface stay in one place. */
export type ChatLogger = {
  error: (msg: string, data?: unknown) => void;
  warn: (msg: string, data?: unknown) => void;
};

export interface ServerHandlerContext {
  // ── atoms & stable state ─────────────────────────────────────────────────
  sessionIdAtom: Atom<string | null>;
  sessionTitleAtom: Atom<string | null>;
  currentModelAtom: Atom<string>;
  modelsAtom: Atom<string[]>;
  connectedAtom: Atom<boolean>;
  versionSkewAtom: Atom<boolean>;
  workingAtom: Atom<boolean>;
  sessionViewAtom: Atom<SessionViewState>;
  subSessionsAtom: Atom<SubSessionNav | null>;
  sessionKindAtom: Atom<string | null>;
  sessionParentAtom: Atom<string | null>;
  sttEnabledAtom: Atom<boolean>;
  toolExecAtom: Atom<string>;
  reasoningEffortAtom: Atom<string | null>;
  reasoningSourceAtom: Atom<string | null>;
  currentProfileAtom: Atom<string>;
  profilesAtom: Atom<Record<string, ProfileInfo>>;
  tasksAtom: Atom<TaskInfoWire[]>;
  sessionCostAtom: Atom<string | null>;
  /** Per-session working state; kept across switches so the sidebar stays accurate. */
  sessionWorkingMap: Map<string, boolean>;
  /** Whether THIS turn has delivered real content yet (the spinner-retire
   *  flag: a busy tell must not outlive the first token of its unit). */
  turnContentAtom: Atom<boolean>;
  /** Per-session mirror of turnContentAtom (the sidebar's Stop tells per row). */
  sessionContentMap: Map<string, boolean>;

  // ── correlation ledgers (the promise/ledger maps chat.ts owns) ───────────
  pendingTranscripts: Map<string, { resolve: (text: string) => void; reject: (err: Error) => void }>;
  pendingImageFetches: Map<number, { resolve: (img: UiImage) => void; reject: (err: Error) => void }>;
  pendingEdits: Map<number, { clientMessageId: string; content: string }>;

  // ── closure helpers ──────────────────────────────────────────────────────
  logger: ChatLogger;
  flushOutbox: () => void;
  listLogs: (since?: LogListCursorWire | null) => void;
  viewLog: (logId: string, seekText?: string, atIndex?: number) => void;
  refreshEditAffordances: () => void;
  attestSubSessions: (ranges: SubSessionRange[] | undefined, atIndex?: number) => void;
  advanceSeek: () => void;
  settleSeekUnreachable: (id: string) => void;
  saveSessionId: (id: string | null) => void;
  clearCatchup: (sid: string | null) => void;
  noteCatchupLook: (sid: string) => void;
  observeSidecarStamps: (sessions: SessionInfo[]) => void;
  observeTaskDelta: (prev: TaskInfoWire | undefined, next: TaskInfoWire) => void;
  upsertTask: (info: TaskInfoWire) => TaskInfoWire | undefined;
  acceptLogsGen: (gen: unknown, advances: 0 | 1) => boolean;
  reattestLogsFull: () => void;
  splitLogsGen: (gen: string) => [string, number] | null;

  // ── app callbacks (ChatConfig's on* family; the same shapes) ─────────────
  onSessionCreated?: (data: { sessionId: string; replayDelta?: boolean }) => void;
  onSessionsUpdate?: (sessions: SessionInfo[], activeSessionId: string | null) => void;
  onLogsUpdate?: (logs: LogInfo[], window: LogsListWindowMeta, delta: boolean) => void;
  onOlderLogs?: (requestId: number | undefined, page: LoadOlderLogsPage) => void;
  onLogRowAdded?: (row: LogInfo) => void;
  onLogRowRemoved?: (sessionId: string) => void;
  onLogPins?: (pinnedIds: string[]) => void;
  onLogViewed?: (logId: string, entries: LogEntry[], entryBase?: number) => void;
  onLogDeleted?: (logId: string) => void;
  onSearchResults?: (requestId: number | undefined, query: string, results: SearchHitWire[]) => void;
  onConfigSnapshot?: (requestId: number | undefined, snapshot: ConfigSnapshotResultWire) => void;
  onSetConfigKey?: (requestId: number | undefined, result: SetConfigKeyResultWire) => void;
  onEditConfigList?: (requestId: number | undefined, result: EditConfigListResultWire) => void;
  onCronListed?: (requestId: number | undefined, result: CronListedWire) => void;
  onListDir?: (requestId: number | undefined, result: ListDirResultWire) => void;
  onSearchFiles?: (requestId: number | undefined, result: SearchFilesResultWire) => void;
  onReadFile?: (requestId: number | undefined, result: ReadFileResultWire) => void;
  onFileOp?: (requestId: number | undefined, result: FileOpResultWire) => void;
  onSessionDeleted?: (sessionId: string) => void;
  onAuthFailure?: () => void;
  onWorkingMapChange?: () => void;
  onRunError?: () => void;
  onTaskControl?: (r: TaskControlWire) => void;

  // ── mutable view state (accessors over chat.ts's closure lets) ───────────
  /** Read-only for the maps: the manager is (re)built in setSession, which
   *  stays in chat.ts. */
  readonly messageList: MessageListManager | null;
  readonly completionReqId: number;
  pendingSubagentAttach: string | null;
  replayPending: boolean;
  attachCursor: number | null;
  dirtySinceAttach: boolean;
  viewedLogId: string | null;
  peekTargetId: string | null;
  takeoverPending: boolean;
  seek: { id: string; target: SeekTarget } | null;
  viewAtFullLog: boolean;
  historyWindow: {
    id: string;
    oldestIndex: number;
    epochToken: number | null;
    /** See viewAtFullLog: the space `oldestIndex` lives in. */
    fullLog: boolean;
  } | null;
  olderInFlight: number | null;
  logsGen: string | null;
  logsFullReattestPending: boolean;
  authFailed: boolean;
  completionCallback: ((options: CompletionItem[], prefix: string) => void) | null;
  questionReadOnlyWanted: boolean;
}
