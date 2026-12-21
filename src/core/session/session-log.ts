// Reading/replaying session logs lives in core because resume is a core feature;
// writing happens in the session-log extension's hook handlers.

import { homedir } from "node:os";
import { join, resolve as resolveAbs, sep } from "node:path";
import { readFile, access, stat, unlink } from "node:fs/promises";
import { MESSAGE_SOURCES, Message, type ToolCall, type ImageAttachment, type MessageSource } from "../context/message.ts";
import type { HoldKind } from "../context/input.ts";
import { repairToolCalls, INTERRUPTED_OUTCOME_UNKNOWN, INTERRUPTED_NOT_STARTED } from "../context/repair.ts";
import { AgentError, CliError, formatError } from "../error.ts";
import { HOOKS } from "../hooks.ts";
import { parseJsonLines } from "@utils/json-lines.ts";
import { logger } from "@utils/logger.ts";
import { spoofSafe } from "@utils/spoof.ts";
import { isSpawnMarkerEntry as isSpawnMarkerFields, SPAWN_MARKER_SOURCE } from "@utils/spawn-origin.ts";
import { isSafeSessionId } from "./session-id.ts";
// The cycle with session-index (it imports this module too) is call-time
// only -- neither side touches the other's bindings during module evaluation.
import { listSessionLogsFromIndex } from "./session-index.ts";

export const LOG_SOURCE = {
  SYSTEM_PROMPT: "system_prompt",
  INPUT: "input",
  LLM: "llm",
  TOOL_RESULT: "tool_result",
  RESET: "reset",
  COMPACTION: "compaction",
  PROMPT: "prompt",
  /**
   * Durability record: fsynced before the tool runs (session-log extension,
   * TOOL_BEFORE_EXECUTE). The gate fails closed per call -- a call whose own
   * record could not be written is refused -- so in a log that uses the
   * records: started with no result = outcome-unknown (side effects may have
   * landed), neither = never dispatched. Pre-protocol logs hold no records,
   * so absence proves nothing there; their dangling calls keep the generic
   * interrupted wording. Never replayed as a message.
   */
  TOOL_STARTED: "tool_started",
  /**
   * Durability record: written when a question, approval prompt, or MCP
   * elicitation reaches the UI. Fsynced but fire-and-forget (output events
   * are not awaited): losing the write degrades to the started-record
   * classification, never to an unsafe claim. An asked call with no
   * tool_result replays as a pending hold; `hold_kind` distinguishes approval
   * and elicitation holds, and absence (including old logs) is an ordinary
   * question-tool question. Never replayed as a message.
   */
  QUESTION_ASKED: "question_asked",
  /**
   * Audit record: one userGate verdict, joined to its `question_asked` row by
   * tool_call_id. Fsynced fire-and-forget; never replayed as a message, never
   * mirrored into index state (a verdict never parks a session).
   */
  APPROVAL: "approval",
  /**
   * Durability record: written when a session log is resumed into a fresh
   * agent (restoreSessionIntoAgent). The livelock cap's counter: the log is
   * the system of record, the session index only mirrors it, so deleting the
   * index costs a re-scan, never the cap. Never replayed as a message.
   */
  RESUME_ATTEMPT: "resume_attempt",
  /**
   * Audit record for a call dispatched BY another running call (the
   * nested-call entry's answer): keyed by the inner tool_call_id, with
   * `parent_tool_call_id` naming the dispatching call. Content is the
   * finalized (capped) answer handed to the dispatcher; the conversation
   * never sees it -- only the parent call's own tool_result enters context.
   * It counts as the answer of its own inner call in collectDurabilityFacts
   * (closing the inner tool_started barrier for the state derivation), while
   * replay repair never consults the inner id (repair classifies only ids
   * present in messages). Never replayed as a message.
   */
  NESTED_TOOL_RESULT: "nested_tool_result",
  /** Session header: initial model and profile. Survives index loss. Never replayed. */
  SESSION_START: "session_start",
  /**
   * Spawn-origin marker: written at session start for a worker spawned with a
   * spawn-origin label (cron fires), and re-emitted below RESET checkpoints so
   * the current epoch retains it. Carries `origin_kind`, `task`, `slot_ms` and
   * the preformatted `slot` stamp. Workers never fire SESSION_CREATE (they skip
   * the SessionManager), so the session_start header has no worker seam to ride.
   * Never counted (outside MESSAGE_LOG_SOURCES) and never replayed into the
   * model context as conversation; replay.ts paints it as a system notice at
   * its log position on attach/reconnect.
   */
  SESSION_MARKER: SPAWN_MARKER_SOURCE,
  /** Runtime profile switch (via /profile). Records from/to. Never replayed. */
  PROFILE_SWITCH: "profile_switch",
  /**
   * Runtime model switch (the model setter: /model, the webui selector, or
   * the model change implied by a profile switch). The session index mirrors
   * the model column, so without this record a rebuild could only attest the
   * session_start model and a mid-session switch would silently revert on
   * resume. Never replayed.
   */
  MODEL_CHANGE: "model_change",
  /**
   * Runtime reasoning-effort switch (the /reasoning override, a profile pin,
   * or the model entry under a model switch). Carries `effort`, the effective
   * effort after the move -- the field rides even when null, because "the log
   * says unset" differs from "the log says nothing". The row mirrors it only
   * at conversation confirmation, so a trailing record strands like a
   * model_change. Never replayed.
   */
  REASONING_CHANGE: "reasoning_change",
  /** Token usage snapshot after each LLM response. Replayed as an output event, not a message. */
  TOKEN_USAGE: "token_usage",
  /**
   * Turn lifecycle (protocol v2): fsynced on a turn's first iteration. A
   * turn_started with no turn_end after it was still running when the log
   * ended (crash) -- auto-resume continues it. Never replayed.
   */
  TURN_STARTED: "turn_started",
  /**
   * Turn lifecycle (protocol v2): fsynced when a turn stops. `status`:
   * "completed" | "cancelled" | "error" (the last two never auto-resume).
   * Never replayed.
   */
  TURN_END: "turn_end",
} as const;

export type LogSource = (typeof LOG_SOURCE)[keyof typeof LOG_SOURCE];

/** Protocol version stamped in the `v` field of v2 entries. v1 entries have
 *  no `v`; their logs predate turn records, so they are never auto-resumed. */
export const LOG_VERSION = 2;

/**
 * Livelock cap: this many consecutive auto-resumes without progress (user
 * input, LLM response, tool result; harness-origin messages never count)
 * park the session until a manual resume (Continue, CLI -s). The consecutive
 * counter is derived from the FULL log, so a mid-turn RESET cannot recharge
 * it. Manual resumes never count.
 */
export const MAX_CONSECUTIVE_AUTO_RESUMES = 5;

export interface LogEntry {
  ts: string;
  session_id: string;
  source: LogSource;
  /** Log protocol version (see LOG_VERSION). Absent on v1 entries. */
  v?: number;
  /**
   * Plain text, raw content parts (never escaped on disk), or a plain
   * bookkeeping object (resume_attempt carries `{ origin }`). Conversation
   * sources only ever hold text or parts.
   */
  content: string | Array<Record<string, unknown>> | Record<string, unknown>;
  images?: Array<{ type: string; mimeType: string; data: string }>;
  reasoning_content?: string | null;
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string | null;
  /** Hold classification persisted on question_asked records. Absent on
   *  ordinary question-tool asks and old logs (both read as ordinary). */
  hold_kind?: HoldKind;
  /** MCP server name for elicitation holds (forensics + honest resume error). */
  hold_server?: string;
  /** Set on nested_tool_result records: the id of the call that dispatched this one. */
  parent_tool_call_id?: string;
  tool_name?: string;
  /**
   * Provenance of the message content, distinct from `source` (the log
   * channel); a MessageSource value. "harness" marks code-generated messages
   * that must be replayed with Message.source="harness" (exempt from marker
   * mangling); "model" marks LLM output (always mangled).
   */
  origin?: string;
  // Legacy fields for backwards compatibility with older log formats
  role?: string;
  result?: string;
  [key: string]: unknown;
}

export interface SpawnMarkerEntry extends LogEntry {
  origin_kind: string;
  task: string;
  slot: string;
  slot_ms: number;
}

/** Validate the durable shape shared by the writer's reload path and the
 *  sessions list, including the file's own session identity. */
export function isSpawnMarkerEntry(value: unknown, sessionId: string): value is SpawnMarkerEntry {
  return isSpawnMarkerFields(value, sessionId);
}

/**
 * The data dir: the top-level writable location for everything hotdog stores
 * at runtime (session logs under sessions/, workflows/, task lanes/). The
 * config dir is user-owned input; the data dir is hotdog-owned output.
 * Configurable via HOTDOG_DATA_DIR (env-only: schema compute builtins resolve
 * during config loading, so a config-file key here would be circular).
 */
export function dataDir(): string {
  const override = process.env.HOTDOG_DATA_DIR;
  if (override) return override;
  const home = homedir();
  return join(home, ".cache", "hotdog");
}

/** Join a path onto the data dir, e.g. joinDataDir("workflows"). */
export function joinDataDir(...parts: string[]): string {
  return join(dataDir(), ...parts);
}

/**
 * The sessions dir, one level inside the data dir. HOTDOG_SESSIONS_DIR is a
 * narrower override: it wins over HOTDOG_DATA_DIR, letting session logs live
 * apart from the rest of the data (e.g. tmpfs, or a test harness).
 */
export function sessionsDir(): string {
  const override = process.env.HOTDOG_SESSIONS_DIR;
  if (override) return override;
  return joinDataDir("sessions");
}

// The gate lives in its own leaf so the browser bundle can run the SAME check
// (session-id.ts); re-exported here for the server-side callers and every
// importer that has always read it from this module.
export { isSafeSessionId } from "./session-id.ts";

export function sessionPath(sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new AgentError(
      `Invalid session id: ${JSON.stringify(String(sessionId).slice(0, 80))}`,
    );
  }
  const dir = resolveAbs(sessionsDir());
  const path = resolveAbs(join(sessionsDir(), `${sessionId}.jsonl`));
  // Defense in depth: the resolved path must stay inside the sessions dir.
  if (!path.startsWith(dir + sep)) {
    throw new AgentError(`Session id escapes sessions dir: ${sessionId}`);
  }
  return path;
}

/** Non-throwing sessionPath for listing payloads: undefined when the id
 *  fails the same safety gate (the client hides features that need it). */
export function trySessionPath(sessionId: string): string | undefined {
  try {
    return sessionPath(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * The sidebar record rule, defined ONCE: a log entry counts toward a
 * session's message count when it is a CONVERSATION message -- user input
 * (`input`, or the legacy `prompt` source no writer produces anymore) or a
 * model response (`llm`). Everything else is bookkeeping and never counts:
 * system_prompt, reset, tool traffic (tool_result/tool_started), questions,
 * turn markers, token_usage, compaction, resume_attempts, session headers,
 * switches. listSessionLogs (cold rows) and the seed of the session-log
 * extension's live writer counter (live rows) both sum with
 * countSessionLogEntries, so the two sidebar halves cannot drift apart.
 */
const MESSAGE_LOG_SOURCES: ReadonlySet<string> = new Set([
  LOG_SOURCE.INPUT,
  LOG_SOURCE.PROMPT,
  LOG_SOURCE.LLM,
]);

export function isCountedLogEntry(entry: { source?: unknown }): boolean {
  return typeof entry.source === "string" && MESSAGE_LOG_SOURCES.has(entry.source);
}

/**
 * Shape gate for a parsed JSONL value: `null`, numbers, strings and arrays are
 * valid JSON but are not entries. Dropped at the read site, because everything
 * downstream (the epoch scan, replay, the audit facts) reads fields off them.
 */
function isLogEntry(value: unknown): value is LogEntry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The sidebar metric: how many entries of a parsed log count as records
 * (rule: isCountedLogEntry). The cold rows (listSessionLogs) and the live
 * writer-side counter's seed (session-log extension's record-count module)
 * share this one sum.
 */
export function countSessionLogEntries(entries: LogEntry[]): number {
  let messageCount = 0;
  for (const entry of entries) {
    if (isCountedLogEntry(entry)) messageCount++;
  }
  return messageCount;
}

/**
 * The sidebar row metrics derived from a FULL log read: ts min/max over
 * EVERY entry (RESET and bookkeeping included, not just the epoch view),
 * mtime fallback when the log attests no valid ts, and the
 * countSessionLogEntries sum. One rule shared by the index sync (rows) and
 * scanSessionLogFile (raw fallback), so the list cannot drift from itself.
 */
export function deriveSessionListMetrics(
  entries: LogEntry[],
  mtimeMs: number,
): { createdAt: number; lastActivityAt: number; messageCount: number } {
  let createdAt = 0;
  let lastActivityAt = 0;
  for (const entry of entries) {
    const ts = entry.ts ? new Date(entry.ts).getTime() : 0;
    if (ts > 0) {
      if (createdAt === 0 || ts < createdAt) createdAt = ts;
      if (ts > lastActivityAt) lastActivityAt = ts;
    }
  }
  // Date truncates sub-ms mtimes; keep the fallback integer like a Date read.
  return {
    createdAt: createdAt || Math.floor(mtimeMs),
    lastActivityAt: lastActivityAt || Math.floor(mtimeMs),
    messageCount: countSessionLogEntries(entries),
  };
}

/**
 * Read a session's log. Default is the EPOCH view (entries after the last
 * RESET): the replay/context semantics. `full: true` returns the whole log:
 * audit facts (the cap's consecutive counter, the resume count) must survive
 * mid-turn checkpoints -- a RESET in between would otherwise recharge the cap.
 */
export async function readSessionEntries(
  sessionId: string,
  opts: { full?: boolean } = {},
): Promise<LogEntry[]> {
  let path: string;
  try {
    path = sessionPath(sessionId);
  } catch (err) {
    // Invalid session id (e.g. traversal attempt) — treat as no entries.
    logger.warn(`[session-log] rejected session id: ${formatError(err)}`);
    return [];
  }
  try {
    await access(path);
  } catch {
    return [];
  }

  const content = await readFile(path, "utf-8");
  const parsed = parseJsonLines<unknown>(content, "warn", `session-log ${sessionId}`);
  const entries = parsed.filter(isLogEntry);
  if (entries.length !== parsed.length) {
    logger.warn(
      `[session-log ${sessionId}] dropped ${parsed.length - entries.length} non-record JSON line(s)`,
    );
  }

  if (opts.full) return entries;
  // Replay from the last reset event (or beginning if no reset)
  return epochEntries(entries);
}

/** Index of the first epoch entry in a FULL log (the RESET entry delimits,
 *  not belongs). 0 when the log has no RESET. */
export function epochStartIndex(entries: LogEntry[]): number {
  let start = 0;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.source === LOG_SOURCE.RESET) start = i + 1;
  }
  return start;
}

/** The epoch view of a full-log read: entries after the last RESET. */
export function epochEntries(entries: LogEntry[]): LogEntry[] {
  return entries.slice(epochStartIndex(entries));
}

/**
 * The FULL-LOG start index of every sub-session. A RESET DELIMITS (the marker
 * belongs to neither side, so the next run starts at i + 1); a compaction
 * marker WITH `checkpoint: true` LEADS the context it replaced
 * (replayEntriesIntoContext slices AT it); a marker without that flag is an
 * inline audit row and cuts nothing. Every checkpoint counts, not only the
 * last: only the last truncates the replay VIEW, but each one cut the context
 * when it was written.
 *
 * Full-log space is append-only, so a start survives appends and a RESET
 * appended later cannot re-point one. Always at least one entry, strictly
 * increasing, and never an empty trailing run (a RESET as the last line opens
 * nothing).
 */
export function subSessionStarts(entries: LogEntry[]): number[] {
  const starts = [0];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    let start = -1;
    if (entry.source === LOG_SOURCE.RESET) start = i + 1;
    else if (entry.source === LOG_SOURCE.COMPACTION && entry.checkpoint === true) start = i;
    // A RESET straight above a checkpoint would name the same start twice.
    if (start > 0 && start < entries.length && starts[starts.length - 1] !== start) starts.push(start);
  }
  return starts;
}

export async function sessionExists(sessionId: string): Promise<boolean> {
  try {
    await access(sessionPath(sessionId));
    return true;
  } catch {
    return false;
  }
}

export interface SessionLogInfo {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  messageCount: number;
}

/**
 * One-file cold scan: whole-file parse + deriveSessionListMetrics. The list
 * fallback for files the index cannot serve, and the parity reference for
 * the indexed derivation.
 */
export async function scanSessionLogFile(dir: string, file: string): Promise<SessionLogInfo | null> {
  const sessionId = file.slice(0, -".jsonl".length);
  const filePath = join(dir, file);
  try {
    const metadata = await stat(filePath);
    const content = await readFile(filePath, "utf-8");
    const entries = parseJsonLines<unknown>(content, "skip").filter(isLogEntry);
    if (entries.length === 0) return null;
    const m = deriveSessionListMetrics(entries, metadata.mtimeMs);
    if (m.messageCount === 0) return null;
    return { id: sessionId, createdAt: m.createdAt, lastActivityAt: m.lastActivityAt, messageCount: m.messageCount };
  } catch {
    // skip unreadable files
    return null;
  }
}

/**
 * Most recent activity first; only sessions with at least one real message.
 * Membership is disk-driven (readdir: no log enters or leaves the list
 * because the index lacks it); values are index-driven -- an indexed,
 * position-fresh row answers with zero log reads, and anything the index
 * cannot serve (missing/stale row, pre-list-columns row, unsafe id,
 * unusable index) rides scanSessionLogFile. The list never writes a row:
 * adoption is boot reconcile's and the writer commit points' job.
 */
export async function listSessionLogs(): Promise<SessionLogInfo[]> {
  return listSessionLogsFromIndex(scanSessionLogFile);
}

/** Returns true if the file was deleted, false if it didn't exist. */
export async function deleteSessionLog(sessionId: string): Promise<boolean> {
  let path: string;
  try {
    path = sessionPath(sessionId);
  } catch (err) {
    // Invalid session id (e.g. traversal attempt) — nothing to delete.
    logger.warn(`[session-log] rejected session id: ${formatError(err)}`);
    return false;
  }
  try {
    await unlink(path);
    return true;
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ENOENT") {
      return false;
    }
    logger.warn(`[session-log] failed to delete session log ${sessionId}: ${formatError(err)}`);
    return false;
  }
}

export interface AgentForReplay {
  addMessage(msg: Message): void;
  emitOutput?(type: string, data: Record<string, unknown>): void;
}

/**
 * Agent surface needed to restore a session by id: the message sink plus the
 * isRestoring flag (which fires SESSION_RESTORE_ACTIVE so the session-log
 * extension suppresses its own writes during the replay).
 */
export interface AgentForRestore extends AgentForReplay {
  sessionId: string;
  isRestoring: boolean;
  /** Hook surface used to fire SESSION_RESUME_ATTEMPT (absent on bare test agents). */
  hooks?: { notifyHooks(name: string, payload: unknown): Promise<unknown> };
}

/**
 * Replay an existing session log into a freshly built agent, when the agent
 * actually adopted the caller's explicit session id (`-s <id>`). Returns the
 * number of messages replayed (0 when the session exists but has nothing
 * after its last RESET).
 *
 * Shared by every entry point that can resume by id (interactive CLI,
 * one-shot). The log is append-only, so an adopted id with an existing log
 * means "continue that conversation": without the replay the entry point
 * would append to a log the model never read, and the transcript would lie
 * about what the model knew.
 *
 * An adopted id with NO log at all is a caller mistake (typo, stale id),
 * not a fresh session: an explicit `-s <id>` means "continue THIS
 * conversation", so throw CliError instead of silently starting over (a
 * silent start would surface later only as "why does the model not know X").
 *
 * Returns the replay count plus pending holds (question_asked with no
 * result, classified by hold kind): the entry point owns resolving them.
 *
 * `opts.auto` marks a non-user resume (webui reconnect). Auto-resumes are
 * capped: MAX_CONSECUTIVE_AUTO_RESUMES without progress parks the session
 * and throws here. Manual resumes (CLI -s, webui Continue) are the escape
 * hatch, never refused. The check reads the log first, so a refused attempt
 * writes no resume_attempt record (a refusal is not an attempt).
 *
 * `opts.loadOnly`: a display load -- no resume_attempt record (passive loads
 * would inflate resume_count and park a manager on the cap), no cap check.
 * The replay still runs, so a later manual Continue gets a wire-valid context.
 */
export async function restoreSessionIntoAgent(
  agent: AgentForRestore,
  explicitSessionId: string | null | undefined,
  opts: { auto?: boolean; loadOnly?: boolean } = {},
): Promise<ReplayResult> {
  // No explicit id, or the agent did not adopt it (e.g. a subagent built
  // with its own id): never touch another session's log.
  if (!explicitSessionId || agent.sessionId !== explicitSessionId) {
    return { replayed: 0, pendingQuestions: [], profile: null, openTurn: false };
  }
  if (!(await sessionExists(explicitSessionId))) {
    throw new CliError(`Invalid session id: ${spoofSafe(explicitSessionId)} (no such session)`);
  }

  // FULL log: the cap's counter is an audit trail a mid-turn RESET must not
  // recharge. The epoch view is sliced from the same read for the replay.
  const fullEntries = await readSessionEntries(explicitSessionId, { full: true });

  if (opts.loadOnly) {
    agent.isRestoring = true;
    try {
      return replayEntriesIntoContext(agent, epochEntries(fullEntries));
    } finally {
      agent.isRestoring = false;
    }
  }

  const { consecutiveAutoResumes } = collectDurabilityFacts(fullEntries);

  if (opts.auto && consecutiveAutoResumes >= MAX_CONSECUTIVE_AUTO_RESUMES) {
    throw new AgentError(
      `Session ${explicitSessionId} is parked after ${consecutiveAutoResumes} consecutive ` +
        `auto-resumes without progress; resume it manually (Continue from the webui history, or -s ${explicitSessionId}).`,
    );
  }

  // fsync the resume_attempt record before replay so the counter is honest
  // even if the process dies mid-replay. notifyHooks swallows handler errors
  // so a failed write degrades gracefully (lower counter, never unsafe).
  await agent.hooks?.notifyHooks(HOOKS.SESSION_RESUME_ATTEMPT, {
    agent,
    sessionId: explicitSessionId,
    origin: opts.auto ? "auto" : "manual",
    // Count after THIS record lands: the index parks the row when the cap is
    // just reached.
    consecutiveAutoResumes: consecutiveAutoResumes + (opts.auto ? 1 : 0),
  });

  // isRestoring prevents the session-log extension from re-logging restored
  // messages (which would double-count on the next resume). finally: a throw
  // mid-replay must not leave the flag stuck true, silently killing all later logging.
  agent.isRestoring = true;
  try {
    return replayEntriesIntoContext(agent, epochEntries(fullEntries));
  } finally {
    agent.isRestoring = false;
  }
}

/** A hold that was asked but never answered: replay holds the call open and
 *  the resume path resolves it according to kind (ordinary question, approval
 *  gate hold, or MCP elicitation). */
export interface PendingQuestion {
  toolCallId: string;
  /** The question defs as recorded in the question_asked entry's content. */
  questions: unknown;
  /**
   * Explicit hold classification. Omitted for ordinary question-tool asks
   * (and old logs without the marker); "approval" and "elicitation" identify
   * holds whose resume semantics differ from a question tool result.
   */
  kind?: HoldKind;
  /** MCP server name for an elicitation hold. */
  server?: string;
  /** Latest durable approval verdict for an approval hold (from the APPROVAL
   *  log source), when one landed before the interruption. */
  approvalVerdict?: "allow" | "deny";
  /** The model-issued tool call behind the hold (from the LLM entry), used to
   *  re-enter the executor for an approval hold. */
  toolCall?: ToolCall;
}

export interface ReplayResult {
  /** Number of messages replayed into the agent's context. */
  replayed: number;
  /** Unanswered question-tool calls reconstructed from the log. */
  pendingQuestions: PendingQuestion[];
  /** Active profile at end of logged session (last SESSION_START or
   *  conversation-confirmed PROFILE_SWITCH; a stranded switch never lands).
   *  Null if absent. */
  profile: string | null;
  /**
   * True when the log's last turn is open (a v2 turn_started with no turn_end
   * after it): it was running when the log ended. The entry point continues
   * it (webui enqueues a continuation turn; held questions win -- the answer
   * drives the continuation). v1 logs never report this.
   */
  openTurn: boolean;
}

/** Durability facts reconstructed from a log scan: which calls began,
 *  which were answered, which questions were asked (asked order preserved,
 *  deduplicated by tool_call_id). Shared by replay and the session index so
 *  neither can drift from the other's classification rules. */
export interface DurabilityFacts {
  /** tool_call_ids with a tool_started record (execution began). */
  started: Set<string>;
  /** tool_call_ids whose answer landed: a tool_result, or a
   *  nested_tool_result for a dispatched call (closes its own started). */
  answered: Set<string>;
  /** question_asked records, in log order. */
  asked: PendingQuestion[];
  /** Latest approval verdict per tool_call_id (APPROVAL log source). Kept
   *  separate from `answered`: an approval verdict alone is not a tool result. */
  approvals: Map<string, "allow" | "deny">;
  /** Number of resume_attempt records (the livelock cap's counter). */
  resumeAttempts: number;
  /** Auto resume_attempt records since the last progress entry (the livelock
   *  cap's consecutive counter; see MAX_CONSECUTIVE_AUTO_RESUMES). Scope
   *  follows the entries passed in: cap consumers read the FULL log so a
   *  RESET cannot recharge the counter. */
  consecutiveAutoResumes: number;
  /**
   * True when the last turn in the given entries is open (a v2 turn_started
   * with no turn_end after it) -- it was running when the log ended.
   */
  openTurn: boolean;
}

/** Log sources that count as progress (they reset the consecutive counter).
 *  NESTED_TOOL_RESULT is absent: a nested answer must not reset
 *  the livelock counter on its own -- the parent call's own tool_result is
 *  the progress it stands for. */
const PROGRESS_SOURCES: ReadonlySet<string> = new Set([
  LOG_SOURCE.INPUT,
  LOG_SOURCE.PROMPT,
  LOG_SOURCE.LLM,
  LOG_SOURCE.TOOL_RESULT,
]);

/**
 * True when an entry counts as progress for the livelock cap. Harness-origin
 * entries never do: the session-log extension logs every harness message
 * (nudges, notices) under source INPUT, and a machine-generated line
 * resetting the counter would let a crash-loop that nudges once per cycle
 * churn forever without parking. Real responses carry origin "model"/"tool".
 */
function isProgressEntry(entry: LogEntry): boolean {
  return PROGRESS_SOURCES.has(entry.source) && entry.origin !== "harness";
}

/** True when a resume_attempt entry records an auto-resume. Pre-cap logs
 *  carry no origin and count as manual. */
function isAutoResume(entry: LogEntry): boolean {
  const c = entry.content;
  return (
    c !== null &&
    typeof c === "object" &&
    !Array.isArray(c) &&
    (c as Record<string, unknown>).origin === "auto"
  );
}

export function collectDurabilityFacts(entries: LogEntry[]): DurabilityFacts {
  const started = new Set<string>();
  const answered = new Set<string>();
  const asked: PendingQuestion[] = [];
  const approvals = new Map<string, "allow" | "deny">();
  const toolCallsById = new Map<string, ToolCall>();
  let resumeAttempts = 0;
  let consecutiveAutoResumes = 0;
  // Turn lifecycle (v2): whichever of turn_started/turn_end lands last
  // decides whether the final turn is open.
  let openTurn = false;

  for (const entry of entries) {
    const source = entry.source;

    if (source === LOG_SOURCE.TURN_STARTED) openTurn = true;
    else if (source === LOG_SOURCE.TURN_END) openTurn = false;

    // Keep the model-issued call behind every held id so resume can re-enter
    // the executor for an approval hold without re-deriving it from context.
    if (source === LOG_SOURCE.LLM && Array.isArray(entry.tool_calls)) {
      for (const tc of entry.tool_calls) {
        if (tc && typeof tc.id === "string" && tc.id !== "") toolCallsById.set(tc.id, tc);
      }
    }

    if (
      source === LOG_SOURCE.APPROVAL &&
      typeof entry.tool_call_id === "string" &&
      entry.tool_call_id !== ""
    ) {
      const c = entry.content;
      if (c !== null && typeof c === "object" && !Array.isArray(c)) {
        const verdict =
          (c as Record<string, unknown>).verdict === "allow" ? "allow" : "deny";
        approvals.set(entry.tool_call_id, verdict);
      }
    }

    if (
      (source === LOG_SOURCE.TOOL_STARTED ||
        source === LOG_SOURCE.QUESTION_ASKED ||
        source === LOG_SOURCE.TOOL_RESULT ||
        source === LOG_SOURCE.NESTED_TOOL_RESULT) &&
      typeof entry.tool_call_id === "string" &&
      entry.tool_call_id !== ""
    ) {
      if (source === LOG_SOURCE.TOOL_STARTED) started.add(entry.tool_call_id);
      // A nested answer resolves its own call: the inner tool_started barrier
      // closes against nested_tool_result too, so a cleanly finished
      // dispatched run never leaves an unresolved id in started \ answered
      // (deriveSessionState and syncSessionFromLog read exactly that set --
      // without this, every log that dispatched an inner call would rebuild
      // as interrupted forever).
      if (source === LOG_SOURCE.TOOL_RESULT || source === LOG_SOURCE.NESTED_TOOL_RESULT)
        answered.add(entry.tool_call_id);
      if (
        source === LOG_SOURCE.QUESTION_ASKED &&
        !asked.some((p) => p.toolCallId === entry.tool_call_id)
      ) {
        const kind =
          entry.hold_kind === "approval" || entry.hold_kind === "elicitation"
            ? entry.hold_kind
            : undefined;
        if (kind === "approval") {
          asked.push({ toolCallId: entry.tool_call_id, questions: entry.content, kind });
        } else if (kind === "elicitation") {
          asked.push({
            toolCallId: entry.tool_call_id,
            questions: entry.content,
            kind,
            ...(typeof entry.hold_server === "string" && entry.hold_server !== ""
              ? { server: entry.hold_server }
              : {}),
          });
        } else {
          asked.push({ toolCallId: entry.tool_call_id, questions: entry.content });
        }
      }
    }

    if (source === LOG_SOURCE.RESUME_ATTEMPT) {
      resumeAttempts++;
      if (isAutoResume(entry)) consecutiveAutoResumes++;
    } else if (isProgressEntry(entry)) {
      consecutiveAutoResumes = 0;
    }
  }

  // Enrich marked holds after the full scan: an approval verdict may land
  // after its question_asked row, and the tool call lives on the assistant
  // entry that preceded it.
  for (const q of asked) {
    if (q.kind === undefined) continue;
    const tc = toolCallsById.get(q.toolCallId);
    if (tc) q.toolCall = tc;
    if (q.kind === "approval") {
      const verdict = approvals.get(q.toolCallId);
      if (verdict) q.approvalVerdict = verdict;
    }
  }

  return { started, answered, asked, approvals, resumeAttempts, consecutiveAutoResumes, openTurn };
}

/**
 * The conversation content of an entry: text or raw content parts. The
 * plain-object shape belongs to bookkeeping entries (never replayed as
 * messages), so it degrades to empty text rather than a cast.
 */
export function conversationContent(entry: LogEntry): string | Array<Record<string, unknown>> {
  const c = entry.content;
  return typeof c === "string" || Array.isArray(c) ? c : "";
}

/**
 * The searchable text of one log entry for full-text session search: user
 * messages (input/prompt) and assistant response text (llm content) only.
 * Deliberately omits tool results, tool-call records, and reasoning -- a hit
 * is always something the human typed or the model said, never harness
 * plumbing. Image/base64 payloads ride their own field and are never scanned;
 * plain-object content is bookkeeping (never a message), so it yields nothing.
 *
 * Lives here (the log's home) so the live log scan and the session index's
 * future text mirror share one corpus definition and cannot drift.
 */
export function searchableEntryText(entry: LogEntry): string {
  const source = entry.source;
  if (
    source !== LOG_SOURCE.INPUT &&
    source !== LOG_SOURCE.PROMPT &&
    source !== LOG_SOURCE.LLM
  ) {
    return "";
  }
  const content = entry.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part.text === "string") parts.push(part.text);
    }
    return parts.join("\n");
  }
  return "";
}

/** Converts log entries to Messages in the agent's context. */
export function replayEntriesIntoContext(
  agent: AgentForReplay,
  entries: LogEntry[],
): ReplayResult {
  if (!entries || entries.length === 0) {
    return { replayed: 0, pendingQuestions: [], profile: null, openTurn: false };
  }

  // Profile restoration follows the deriver's rule (deriveModelProfileFromLog,
  // session-index.ts): SESSION_START always attests, PROFILE_SWITCH only once a
  // conversation entry follows it. A stranded switch -- the webui
  // dropdown-then-new-session shape -- is a record the live session never
  // honored and must NOT land on the resumed context. tool_result never
  // rescues it. The scan runs over the entries passed in (the epoch).
  let lastCounted = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isCountedLogEntry(entries[i]!)) {
      lastCounted = i;
      break;
    }
  }
  let lastProfile: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.source === LOG_SOURCE.SESSION_START && entry.profile) {
      lastProfile = entry.profile as string;
    }
    if (entry.source === LOG_SOURCE.PROFILE_SWITCH && entry.profile && i < lastCounted) {
      lastProfile = entry.profile as string;
    }
  }

  const messages: Message[] = [];

  // Durability bookkeeping for the resume protocol: started/asked/answered
  // drive the missing-result classification below; openTurn drives the
  // auto-resume continuation. The scan covers the full epoch: the
  // durable-compaction truncation below cuts CONTEXT, not the audit, so an
  // unanswered question or open turn predating the last checkpoint is
  // still reported.
  const { started, answered, asked, openTurn } = collectDurabilityFacts(entries);

  // Durable compaction: a checkpoint marker replaces every entry before it.
  // The marker message leads the replayed context and only entries logged
  // after it replay; the writer (session-log extension) re-logs the live
  // post-compaction context behind the marker, so this view is exactly what
  // the session held when the marker was written, plus whatever arrived
  // since. Without it, resume would replay the whole log and re-inflate
  // every compaction the live session had already made.
  //
  // Only the LAST checkpoint truncates; markers without `checkpoint: true`
  // (older records, or writers that could not read the live context to
  // snapshot) stay inline audit messages, so logs with no checkpoint
  // replay byte-identically.
  let checkpoint = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.source === LOG_SOURCE.COMPACTION && e.checkpoint === true) {
      checkpoint = i;
      break;
    }
  }
  const replayView = checkpoint >= 0 ? entries.slice(checkpoint) : entries;

  for (const entry of replayView) {
    const source = entry.source;

    // System prompts are regenerated dynamically via ensureSystemPrompt().
    if (source === LOG_SOURCE.SYSTEM_PROMPT) {
      continue;
    }

    if (source === LOG_SOURCE.RESET) {
      continue;
    }

    // Conversation sources only hold text or parts (the object shape is
    // bookkeeping, never turned into a message below).
    const content = conversationContent(entry);

    // Provenance survives replay: harness-originated entries are re-tagged so
    // they keep their mangle exemption and role "harness" after resume;
    // "model"/"tool"/"user" re-tag untrusted content. Unknown values are
    // dropped (untrusted).
    const origin: MessageSource | undefined =
      typeof entry.origin === "string" && (MESSAGE_SOURCES as readonly string[]).includes(entry.origin)
        ? (entry.origin as MessageSource)
        : undefined;
    const role = origin === "harness" ? "harness" : undefined;

    switch (source) {
      case LOG_SOURCE.INPUT:
      case LOG_SOURCE.PROMPT: {
        messages.push(
          new Message({
            role: role ?? "user",
            content,
            images: entry.images as ImageAttachment[] | undefined,
            source: origin,
            ...(typeof entry.clientMessageId === "string" ? { clientMessageId: entry.clientMessageId } : {}),
          }),
        );
        break;
      }

      case LOG_SOURCE.LLM: {
        messages.push(
          new Message({
            role: role ?? "assistant",
            content,
            reasoningContent: entry.reasoning_content ?? null,
            toolCalls: entry.tool_calls ?? null,
            source: origin,
          }),
        );
        break;
      }

      case LOG_SOURCE.TOOL_RESULT: {
        messages.push(
          new Message({
            role: "tool",
            content,
            toolCallId: entry.tool_call_id ?? null,
            source: origin ?? "tool",
          }),
        );
        break;
      }

      case LOG_SOURCE.COMPACTION: {
        messages.push(new Message({ role: "harness", source: "harness", content }));
        break;
      }

      case LOG_SOURCE.TOKEN_USAGE: {
        const d = entry as unknown as Record<string, unknown>;
        agent.emitOutput?.("token_usage", {
          sessionPromptTokens: d.sessionPromptTokens as number,
          sessionCachedTokens: d.sessionCachedTokens as number,
          sessionCompletionTokens: d.sessionCompletionTokens as number,
          sessionTotalTokens: d.sessionTotalTokens as number,
          turns: d.turns as number,
          promptTokens: d.promptTokens as number,
          cachedTokens: d.cachedTokens as number,
          completionTokens: d.completionTokens as number,
          totalTokens: d.totalTokens as number,
          contextWindow: d.contextWindow as number,
          // Image-aware local estimate (absent on pre-estimate records):
          // rides the re-emission so live ctx views re-derive the honest max.
          ...(typeof d.estimatedContextTokens === "number"
            ? { estimatedContextTokens: d.estimatedContextTokens }
            : {}),
        });
        break;
      }

      // Durability records are bookkeeping, not conversation: they classify
      // other entries (see the repair below) but never become messages.
      // nested_tool_result belongs here with them: the inner answer is
      // audit for the parent call, never a tool message of its own.
      case LOG_SOURCE.TOOL_STARTED:
      case LOG_SOURCE.QUESTION_ASKED:
      case LOG_SOURCE.APPROVAL:
      case LOG_SOURCE.NESTED_TOOL_RESULT:
      case LOG_SOURCE.RESUME_ATTEMPT:
      case LOG_SOURCE.SESSION_START:
      case LOG_SOURCE.PROFILE_SWITCH:
      case LOG_SOURCE.MODEL_CHANGE:
      case LOG_SOURCE.REASONING_CHANGE:
      case LOG_SOURCE.TURN_STARTED:
      case LOG_SOURCE.TURN_END:
        break;

      default:
        break;
    }
  }

  // A crash between log flushes (or an interrupt mid-tool-execution) can leave
  // tool_calls without results, or results without calls -- either way the next
  // request is a guaranteed 400 on strict backends. Repair before replay so a
  // restored context is always wire-valid. The started records classify each
  // missing result (dispatched = outcome-unknown, never-dispatched = safe to
  // retry, no records in the log = no claim); asked-but-unanswered questions
  // are held open so the user's answer lands as the real tool result.
  // Approval allow + tool_started already reached dispatch (side effects may
  // have landed): never re-offer it as a pending hold -- the existing repair
  // below synthesizes outcome-unknown. Every other unresolved hold stays
  // pending for the resume path to resolve by kind.
  const pendingQuestions = asked.filter((p) => {
    if (answered.has(p.toolCallId)) return false;
    if (p.kind === "approval" && p.approvalVerdict === "allow" && started.has(p.toolCallId)) {
      return false;
    }
    return true;
  });
  const durabilityActive = started.size > 0;
  const { messages: repaired } = repairToolCalls(messages, {
    holdUnresolved: new Set(pendingQuestions.map((p) => p.toolCallId)),
    synthesisFor: (tc) =>
      started.has(tc.id)
        ? INTERRUPTED_OUTCOME_UNKNOWN
        : durabilityActive
          ? INTERRUPTED_NOT_STARTED
          : undefined,
  });
  for (const msg of repaired) {
    agent.addMessage(msg);
  }
  return { replayed: repaired.length, pendingQuestions, profile: lastProfile, openTurn };
}
