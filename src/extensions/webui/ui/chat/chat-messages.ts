// Client-side frame contract: one envelope interface per server frame, pinned
// against the frame names and payload wires in ../websocket/protocol.ts.
// Doctrine comments ride the fields: what the server attests and how the
// client must read it (gen watermark, epoch posture, requestId correlation).
import type { UiImage } from "./message-list.ts";
import type { LogInfo } from "../sidebar/sessions.tsx";
import type { CtxUsage } from "@utils/session-turns.ts";
import type {
  ToolDisplayWire,
  LogListCursorWire,
  TaskInfoWire,
  TaskControlWire,
  TranscriptReplyWire,
  SearchHitWire,
  ConfigSnapshotResultWire,
  SetConfigKeyResultWire,
  EditConfigListResultWire,
  CronListedWire,
  ListDirResultWire,
  SearchFilesResultWire,
  ReadFileResultWire,
  FileOpResultWire,
  WorkspaceStatusRepoWire,
  QueuedItemWire,
} from "@extensions/websocket/protocol.ts";

interface SessionCreatedMessage {
  type: "sessionCreated";
  sessionId: string;
  profile?: string;
  /** Explicit session name; null = display name follows the profile. */
  title?: string | null;
  currentModel?: string;
  models?: string[];
  /** Effective reasoning effort (override > profile pin > model entry); null/absent = unset (omitted from requests). Distinct from the agent's `reasoningEffort`, which is the pinned rung alone. */
  effectiveReasoningEffort?: string | null;
  /** Which rung supplies the effort ("override" | "profile" | "model"); null/absent = nothing answers. */
  reasoningEffortSource?: string | null;
  /** Server has an STT backend configured (drives the mic affordance). */
  sttEnabled?: boolean;
  /** Tool-exec plane posture for the status strip; "" when the server said nothing. */
  toolExec?: string;
  /** The server replayed only the delta from the client's cursor, so the
   *  client keeps its transcript (it ends exactly at that cursor). */
  replayDelta?: boolean;
  /** Lazy history (full replay only, see attach.ts): the replay shipped the
   *  trailing window of conversation messages; older history lives below
   *  `oldestIndex` (an epoch-log index -- hand it to loadOlder) inside the
   *  epoch attested by `epochToken` (echo it back; the server refuses a
   *  moved epoch with code "epoch_moved" rather than paging garbage).
   *  Absent = the transcript holds everything the log attests. */
  hasOlder?: boolean;
  oldestIndex?: number;
  epochToken?: number;
  /** The eras this log holds (additive; absent when the log has one):
   *  FULL-LOG [{ start, end }] ranges a RESET or a checkpoint compaction cut.
   *  The header's sub-session controls walk them; the transcript marks
   *  nothing. */
  subSessions?: SubSessionWire[];
  /** View kind (additive): "subagent" on a worker-row attach; the
   *  delegating manager's id rides beside it. Drives the webui chrome. */
  kind?: string;
  parentSessionId?: string | null;
  /** Additive (restart-adoption): the attached worker session was adopted
   *  from an interrupted run -- no manager lane answers its questions, the
   *  pane's human does (the card stays interactive instead of read-only). */
  adopted?: boolean;
  /** Additive (createSession fanout only): a NOTICE that a session exists,
   *  not an attach directive. The client must not switch the active view on
   *  it; the requester's own reply carries no flag (attach semantics). */
  notify?: boolean;
}

interface SessionDeletedMessage {
  type: "sessionDeleted";
  sessionId: string;
}

interface SessionsMessage {
  type: "sessions";
  sessions: Array<{
    id: string;
    profile?: string;
    title?: string | null;
    /** Live-row record count from the session-log writer (same rule the cold
     *  LOGS_LISTED rows use); omitted when the server cannot attest it. */
    messageCount?: number;
    /** Last token_usage snapshot cached server-side (sidebar ctx segment). */
    ctxUsed?: number;
    ctxTotal?: number;
    /** Server-persisted pin flag (pin-store.ts); the client's pin marks
     *  hydrate from these. */
    pinned?: boolean;
    /** Absolute JSONL log path; omitted when the server withheld it. */
    logPath?: string;
  }>;
}

/** Strict-decode of the wire's olderCursor ({ lastActivityAt: number, id:
 *  string }); anything else is no cursor. Exported: the app re-normalizes
 *  the cursor echoed on a loadOlderLogsResult page frame through here. */
export function normalizeLogListCursor(value: unknown): LogListCursorWire | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  if (typeof c.lastActivityAt !== "number" || !Number.isFinite(c.lastActivityAt) || typeof c.id !== "string") {
    return null;
  }
  return { lastActivityAt: c.lastActivityAt, id: c.id };
}

/** What a base LOGS_LISTED frame attests about the RECENT LOGS seam (see
 *  the server's coldLogsPayload): is there older unpinned history below
 *  the shipped head, where the cursor sits, and the COMPLETE set of pinned
 *  cold ids (pinnedLogs -- the client's held older pages reconcile their
 *  stale pin flags against it). */
export interface LogsListWindowMeta {
  hasOlder: boolean;
  olderCursor: LogListCursorWire | null;
  pinnedIds: ReadonlySet<string>;
}

/** Reply to C2S loadOlderLogs (correlated by requestId, the searchLogs
 *  precedent). Refusals carry requestId + error only (LIST_DIR_RESULT
 *  posture); success carries the page's rows (same LOGS_LISTED row
 *  grammar, pinned rows never ride pages) plus the re-attested seam.
 *  Exported for the app's onOlderLogs handler. */
export interface LoadOlderLogsPage {
  requestId?: number;
  logs?: LogInfo[];
  hasOlder?: boolean;
  olderCursor?: LogListCursorWire | null;
  error?: string;
}

interface LoadOlderLogsResultMessage extends LoadOlderLogsPage {
  type: "loadOlderLogsResult";
}

interface LogsListedMessage {
  type: "logsListed";
  /** FULL frame: the NEWEST head of the cold list (server LOG_LIST_WINDOW
   *  rows). DELTA frame (full:false): rows strictly NEWER than the `since`
   *  cursor this socket asked with, same descending order. */
  logs: LogInfo[];
  /** Delimiter of the two postures (see S2C.LOGS_LISTED in protocol.ts):
   *  only a DELTA frame carries `full: false`; a FULL frame is unchanged
   *  from the pre-delta wire apart from the additive gen stamp. */
  full?: boolean;
  /** Membership watermark ("<boot>-<counter>", server list-gen.ts). A
   *  frame continues the client's held gen at +0 (a plain reply after all
   *  transitions landed) or +1 (the frame IS the next transition); a gap
   *  or boot change means the client missed something it cannot patch, so
   *  it re-attests with a `since`-less listLogs. Absent on hand-fired/old
   *  frames: never trusted for delta/push continuation. */
  gen?: string;
  /** Older unpinned rows live below the head (FULL frames only; always
   *  present on a server-built frame, absent only on hand-fired test
   *  frames, which close the seam honestly). DELTA frames ship NO
   *  hasOlder/olderCursor: the doctrine is that the client PREPENDS and
   *  keeps its held paging seam. */
  hasOlder?: boolean;
  olderCursor?: { lastActivityAt: number; id: string } | null;
  /** EVERY pinned cold row, in or out of the head/new set -- a pinned head
   *  row rides both fields; the merge below dedupes by id (first copy
   *  wins). Present on delta frames too: the complete pin truth. */
  pinnedLogs?: LogInfo[];
}

/** Targeted membership push: ONE row entered the cold list (dismiss
 *  demote). `gen` is the post-bump watermark (continuation +1). */
interface LogRowAddedMessage {
  type: "logRowAdded";
  row: LogInfo;
  gen?: string;
}

/** Targeted membership push: the row left the cold list (cold Continue /
 *  adoption made the id live). `gen` is +1; the client prunes the id from
 *  its list AND its held older pages, seam untouched. */
interface LogRowRemovedMessage {
  type: "logRowRemoved";
  sessionId: string;
  gen?: string;
}

/** Pin attestation (setPinned broadcast): the COMPLETE pin-store id set,
 *  live + cold. Not a membership frame: no gen, watermark untouched. */
interface LogPinsMessage {
  type: "logPins";
  pinnedIds: string[];
}

interface SearchResultsMessage {
  type: "searchResults";
  /** Echo of the C2S searchLogs request id; stale replies are dropped client-side. */
  requestId?: number;
  query: string;
  results: SearchHitWire[];
}

// Image payload type (UiImage) is defined in message-list.ts; the server
// sends it via wireImages (../websocket/protocol.ts): base64 without data:
// prefix; oversized images arrive as { skipped, note } instead of data.

export interface LogEntry {
  source: string;
  session_id?: string;
  entryIndex?: number;
  /** Entry timestamp (ISO) as stored in the log; legacy entries may lack it. */
  ts?: string;
  content: string;
  images?: UiImage[];
  reasoning_content?: string | null;
  /** Each tool_call may carry the registry-resolved display parts the server
   *  annotated onto the raw entry (additive field; same ToolDisplayWire shape
   *  the live TOOL_CALL frame sends). */
  tool_calls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    display?: ToolDisplayWire[];
  }> | null;
  tool_call_id?: string | null;
  /** Provenance of the message content (durable logs write it on input/
   *  prompt entries): "model" for cron fires, "harness" for code-generated
   *  notices, "user" for human input. The cold render path drops "user"
   *  exactly like the live wire seam; anything else rides as attribution. */
  origin?: string;
  origin_kind?: string;
  task?: string;
  slot_ms?: number;
  slot?: string;
}

interface LogViewedMessage {
  type: "logViewed";
  logId: string;
  entries: LogEntry[];
  /** Lazy history (see handlers-logs.ts handleViewLog): present ONLY when
   *  older history exists -- oldestIndex is the epoch-log index of the
   *  oldest shipped entry (loadOlder's `olderThan`), epochToken the epoch
   *  those indexes live in (loadOlder's staleness echo). */
  hasOlder?: boolean;
  oldestIndex?: number;
  epochToken?: number;
  /** The eras the log holds (additive; see sessionCreated's). */
  subSessions?: SubSessionWire[];
  /** The cold route's KIND attestation (additive, sessionCreated's grammar):
   *  "subagent" when the viewed log is worker-attested, with the delegating
   *  manager's id beside it (null: engine spawn). The pane's kind follows the
   *  SUBJECT on screen, the same way an attach attests its own -- an absent
   *  kind CLEARS it (a peek away from a worker must not keep naming it). */
  kind?: string;
  parentSessionId?: string | null;
  /** The worker's OWN attested trio (the session row's grammar), additive:
   *  the readouts name the subject's values, and a field the row does not
   *  attest reads unset -- never the attached session's leftover. */
  profile?: string;
  currentModel?: string;
  effectiveReasoningEffort?: string | null;
}

/** One era of a session log, in FULL-LOG coordinates (the append-only space
 *  the image stubs and the reconnect cursor live in): [start, end). */
interface SubSessionWire {
  start: number;
  end: number;
}

/**
 * Reply to C2S loadOlder (correlated by requestId, the searchLogs
 * precedent). Refusals carry requestId + error only (LIST_DIR_RESULT
 * posture); the client frees its in-flight slot and lets the next
 * scroll-up edge retry -- no invented retry loop. The stale-epoch class
 * (code "epoch_moved": a mid-socket /rewind, /undo, or /clear re-pointed
 * the log) is NOT retryable on the held index -- it CLOSES the seam until the
 * next attach/navigation re-attests the window.
 */
interface LoadOlderResultMessage {
  type: "loadOlderResult";
  requestId?: number;
  logId?: string;
  entries?: LogEntry[];
  /** Epoch-relative on an epoch view, FULL-LOG on a position view (the
   *  client's own window flag decides which it is holding). */
  oldestIndex?: number;
  hasOlder?: boolean;
  epochToken?: number;
  code?: string;
  error?: string;
}

interface LogDeletedMessage {
  type: "logDeleted";
  logId: string;
  /** Membership watermark carried like every removal push (absent on
   *  hand-fired/old frames; never trusted for continuation then). */
  gen?: string;
}

/**
 * Reply to C2S fetchImage (correlated by requestId, the transcribe
 * doctrine). Success carries the single image (inline data, or the honest
 * skipped+note posture over the server cap); refusals carry `error`. The
 * waiting placeholder box owns the promise (message-list's onFetchImage
 * seam): success swaps pixels in, error/refusal paints the honest line.
 */
interface FetchImageResultMessage {
  type: "fetchImageResult";
  requestId?: number;
  logId?: string;
  entryIndex?: number;
  imageIndex?: number;
  image?: UiImage;
  error?: string;
}

interface AuthRequiredMessage {
  type: "authRequired";
}

interface AuthOkMessage {
  type: "authOk";
  /** Additive version-skew stamp: the daemon's package version at connect. Absent on a daemon older than the banner itself -- which IS
   *  the skew the banner exists for. */
  version?: string;
  /** Additive capability flag: present as `true` only when the daemon has
   *  the cron service registered. The header's clock button renders only on
   *  it, so a disabled or absent extension never shows a dead button. */
  cron?: boolean;
}

interface WorkspaceStatusMessage {
  type: "workspaceStatus";
  /** Provider generation: bumps only when the published content changed.
   *  DATA ARRIVAL is the whole capability -- a daemon with no provider
   *  registered never sends this frame, and the status feature stays
   *  byte-identically dormant. */
  gen: number;
  refreshedAt: number;
  repos: WorkspaceStatusRepoWire[];
}

interface WorkspaceBlobResponseMessage {
  type: "workspaceBlobResponse";
  requestId?: number;
  /** Success shape: the issued oid echoed + its base64 bytes (the
   *  wireImages encoding convention, no data: prefix). */
  oid?: string;
  data?: string;
  /** Refusal shape (junk oid, unissued oid, over-cap bytes, no provider):
   *  requestId + honest error and nothing else. */
  error?: string;
}

interface AuthErrorMessage {
  type: "authError";
  message: string;
  // Machine-readable discriminator on the server's pre-auth gate rejection
  // (see routeMessage in ../websocket/message-routing.ts): "auth_required".
  code?: string;
}

interface UserMessage {
  type: "userMessage";
  content: string;
  images?: UiImage[];
  /** file-include parts of the message; rendered as collapsible boxes inline. */
  files?: Array<{ path: string; content: string }>;
  /** Echo of the webui sender's idempotency id; the outbox settles its row
   *  on it. Absent for legacy frames. */
  clientMessageId?: string;
  /** Non-human provenance (cron fires ride "model", harness notices
   *  "harness"): rendered as an attribution label. Absent = human. */
  origin?: string;
}

interface AssistantMessage {
  type: "assistantMessage";
  content: string;
  /** Replay-only (see s2cAssistantMessage in ../websocket/wire-messages.ts):
   *  completion ts (epoch ms), the bracketing turn's duration, and the ctx
   *  usage attested at this message's commit, all from the session log.
   *  Absent when the source attests neither. */
  ts?: number;
  durationMs?: number;
  ctx?: CtxUsage;
}

interface ThinkingMessage {
  type: "thinking";
  content: string;
}

interface ToolCallMessage {
  type: "toolCall";
  name: string;
  args: string;
  /** Server-computed hint-driven fold (see ToolBlockState.argsSummary). */
  argsSummary?: string;
  /** Declared display parts forwarded as declared (see ToolDisplayWire). */
  display?: ToolDisplayWire[];
  toolCallId?: string;
}

interface ToolResultMessage {
  type: "toolResult";
  name: string;
  output?: string;
  error?: string;
  images?: UiImage[];
  toolCallId?: string;
  /** Where the edit landed (server-extracted from the result's meta);
   *  numbers the diff gutters with real file lines. */
  startLine?: number;
  /** The result's meta envelope, structured (additive frame field): drives
   *  the muted facts strip under the result block, with the full envelope behind the block's expand idiom. */
  meta?: Record<string, string>;
}

interface CompactingMessage {
  type: "compacting";
  message: string;
}

interface CommandResultMessage {
  type: "commandResult";
  content: string;
  /** Additive run-failure marker (absent for ordinary command output). */
  isRunError?: boolean;
}

/** Correlated editResend reply: `ok` with the FRESH clientMessageId the
 *  resend was enqueued under, or `errorText` verbatim (nothing was cut or
 *  sent). A frame for an unknown requestId is a stale answer and drops. */
interface EditResendResultMessage {
  type: "editResendResult";
  sessionId?: string;
  requestId?: number | string | null;
  ok?: boolean;
  errorText?: string;
  clientMessageId?: string;
}

/** Live queue view push (the composer queue box): the bus's addressable
 *  items. `pending`/`preview` keep the CLI chip's steer-only meaning. */
interface QueueUpdateMessage {
  type: "queueUpdate";
  sessionId?: string;
  pending?: number;
  preview?: string;
  items?: QueuedItemWire[];
}

/** Correlated queueCancel/queueEdit reply: `ok`, or the honest `error`
 *  (the item is no longer queued). */
interface QueueOpResultMessage {
  type: "queueOpResult";
  sessionId?: string;
  requestId?: number | string | null;
  ok?: boolean;
  error?: string;
}

interface QuestionMessage {
  type: "question";
  questions: {
    key?: string;
    message?: string;
    prompt?: string;
    options?: string[];
    default?: string;
    required?: boolean;
    allowOther?: boolean;
  }[];
}

interface QuestionAnsweredMessage {
  type: "questionAnswered";
  sessionId?: string;
  answers: Record<string, string>;
}

interface TaskListMessage {
  type: "taskList";
  tasks: TaskInfoWire[];
}

interface TaskUpdateMessage {
  type: "taskUpdate";
  task: TaskInfoWire;
}

interface StreamingChunkMessage {
  type: "streamingChunk";
  content: string;
}

interface StreamingReasoningChunkMessage {
  type: "streamingReasoningChunk";
  content: string;
}

/**
 * Live-only in-flight tool call (S2C streamingToolCall, built by
 * s2cStreamingToolCall): the wire's tool-call slot `index` plus the name, and
 * the preview bytes in ONE of two self-describing postures -- `delta` (this
 * frame's increment; the client appends it to the per-index accumulator) or
 * `args` (the accumulated partial; the client REPLACES the preview). This
 * bundle always attests `toolCallDeltas: true` in AUTH, but a stale cached
 * bundle against a new daemon, or a new bundle against an old daemon, still
 * renders: the shape says which posture the frame carries. Deliberately NOT
 * in CONVERSATION_EVENT_TYPES: it is transient render state that appends
 * nothing to the transcript (the committed `toolCall` frame is the durable
 * row, and it marks the cursor dirty itself), and it is never replayed -- a
 * client that joins mid-stream just waits for the next delta (its delta-
 * posture preview starts at the frame it first sees and self-heals on the
 * final frame; see the documented ceiling in s2cStreamingToolCall).
 */
interface StreamingToolCallMessage {
  type: "streamingToolCall";
  sessionId: string;
  index: number;
  name: string;
  args?: string;
  delta?: string;
}

/**
 * Mid-stream provider-failure retry (S2C streamReset): the in-flight
 * assistant text/thinking accumulation must be dropped before the retry's
 * deltas arrive. Carries no payload beyond sessionId. Deliberately NOT in
 * CONVERSATION_EVENT_TYPES: it discards live-only render state and appends
 * nothing to the session transcript, so it must not dirty the replay cursor.
 */
interface StreamResetMessage {
  type: "streamReset";
}

/**
 * Live text correction (S2C assistantTextReplaced): a PROVIDER_RESPONSE
 * handler rewrote the streamed assistant text after the last chunk (the
 * notes-store expansion lever). The client replaces the OPEN streaming row's body
 * and copy source with `content`; with no row open (replay, non-streaming
 * shape) it is ignored, never appended. Deliberately NOT in
 * CONVERSATION_EVENT_TYPES: it appends nothing to the transcript and the
 * log already holds the corrected text, so the replay cursor stays clean.
 * Never persisted, never replayed.
 */
interface AssistantTextReplacedMessage {
  type: "assistantTextReplaced";
  sessionId: string;
  content: string;
}

interface TaskProgressMessage {
  type: "taskProgress";
  taskId: string;
  status: string;
  message?: string;
}

/**
 * TOKEN_USAGE frame (s2cTokenUsage): per-call numbers plus the additive
 * gauge pair ctxUsed/ctxTotal. No transcript bubble anymore -- message-list
 * folds the numbers into the footer's ctx segment.
 */
interface TokenUsageMessage {
  type: "tokenUsage";
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  contextWindow?: number;
  ctxUsed?: number;
  ctxTotal?: number;
  /** Session-total cost, preformatted by the server ("$1.23"); present
   *  ONLY when modelPricing resolves for the call's model. */
  costUsd?: string;
}

interface CompactionResultMessage {
  type: "compactionResult";
  // Absent for strategies with no summary (pass-the-baton, drop, trim).
  summary?: string;
  messagesCompacted: number;
}

interface SessionStateMessage {
  type: "sessionState";
  key: string;
  value: string | string[] | boolean | number;
}

interface SystemMessage {
  type: "systemMessage";
  sessionId?: string;
  content?: string;
  files?: Array<{ path: string; content: string }>;
  spawnOrigin?: boolean;
  spawnOriginKey?: string;
  entryIndex?: number;
}

interface ProfilesMessage {
  type: "profiles";
  profiles: Record<string, { body: string; model: string | null; whitelistTools?: string[] | null; blacklistTools?: string[] }>;
}

interface ProfileSwitchedMessage {
  type: "profileSwitched";
  sessionId: string;
  profile?: string;
  success?: boolean;
}

interface ServerErrorMessage {
  type: "error";
  message: string;
}

export interface CompletionItem {
  value: string;
  display?: string;
  /** One-liner from the command definition (rendered by the palette). */
  description?: string;
}

interface CompletionsMessage {
  type: "completions";
  sessionId?: string;
  requestId?: number | null;
  prefix?: string;
  options?: CompletionItem[];
}

export type ServerMessage =
  | SessionCreatedMessage
  | SessionDeletedMessage
  | SessionsMessage
  | LogsListedMessage
  | LogRowAddedMessage
  | LogRowRemovedMessage
  | LogPinsMessage
  | LoadOlderLogsResultMessage
  | LogViewedMessage
  | LogDeletedMessage
  | LoadOlderResultMessage
  | FetchImageResultMessage
  | SearchResultsMessage
  | ConfigSnapshotResultWire
  | SetConfigKeyResultWire
  | EditConfigListResultWire
  | CronListedWire
  | ListDirResultWire
  | SearchFilesResultWire
  | ReadFileResultWire
  | FileOpResultWire
  | AuthRequiredMessage
  | AuthOkMessage
  | AuthErrorMessage
  | UserMessage
  | AssistantMessage
  | ThinkingMessage
  | ToolCallMessage
  | ToolResultMessage
  | CompactingMessage
  | CommandResultMessage
  | EditResendResultMessage
  | QueueUpdateMessage
  | QueueOpResultMessage
  | QuestionMessage
  | QuestionAnsweredMessage
  | TaskListMessage
  | TaskUpdateMessage
  | TaskControlWire
  | StreamingChunkMessage
  | StreamingReasoningChunkMessage
  | StreamingToolCallMessage
  | StreamResetMessage
  | AssistantTextReplacedMessage
  | TaskProgressMessage
  | TokenUsageMessage
  | CompactionResultMessage
  | SessionStateMessage
  | SystemMessage
  | ProfilesMessage
  | ProfileSwitchedMessage
  | ServerErrorMessage
  | CompletionsMessage
  | TranscriptReplyWire
  | WorkspaceStatusMessage
  | WorkspaceBlobResponseMessage;
