// Session Log Extension
// Append-only JSONL audit trail for observability.

import { readFile, access, mkdir } from "node:fs/promises";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { HOOKS, hookDispatchSeq, type GateAction } from "@core/hooks.ts";
import { OUTPUT_EVENT, type OutputEvent } from "@core/context/output.ts";
import { stripNulls } from "@utils/objects.ts";
import { CoreContext, ExtensionInstance } from "@core/extensions/types.ts";
import { isWrapperPart, isToolResultPart } from "@core/context/wrappers.ts";
import { formatError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import { applyContentFilter } from "@core/content-filter.ts";
import { spawnOriginKey, spawnOriginText } from "@utils/spawn-origin.ts";

import {
  drainWrites,
  dropRecordCount,
  dropWrites,
  queuedAppend,
  queuedFsyncAppend,
} from "./record-count.ts";

import { LOG_SOURCE, LOG_VERSION, MAX_CONSECUTIVE_AUTO_RESUMES, isCountedLogEntry, isSpawnMarkerEntry, sessionPath, sessionsDir, type LogEntry } from "@core/session/session-log.ts";
import {
  reconcileSessionIndex,
  syncSessionFromLog,
  indexToolStarted,
  indexQuestionAsked,
  indexToolResult,
  indexResumeAttempt,
  indexSessionProfile,
  indexSessionModel,
  indexSessionReasoning,
  indexTokenUsage,
  getSessionRow,
} from "@core/session/session-index.ts";

interface SessionLogMessage {
  sessionId?: string;
  role: string | undefined;
  content?: string | Array<unknown>;
  reasoningContent?: string | null;
  toolCalls?: unknown;
  toolCallId?: string | null;
  /** Message provenance (Message.source); recorded as `origin` on the entry. */
  source?: string;
  /**
   * Images carried by the message (the executor stores tool-result images
   * on Message.images, never in content parts; user turns carry upload /
   * INPUT-transform images the same way). Persisted as the entry's sidecar
   * array for the INPUT and TOOL_RESULT sources -- see messageToLogEntry.
   */
  images?: unknown;
  /** Webui idempotency id, persisted onto INPUT entries. */
  clientMessageId?: string;
  /** Present when the payload is a live Message (not raw log data). */
  getTextContent?: () => string;
}


/**
 * Content to persist: structured content (harness messages with `untrusted`
 * parts) is kept as raw parts so replay restores the exact trust structure;
 * everything else stays plain text as before. Images never belong here: they
 * ride the entry's sidecar array (see messageToLogEntry).
 */
function logContent(message: SessionLogMessage): string | Array<Record<string, unknown>> {
  const raw = message.content;
  // Raw parts ride the log as-is when they carry harness structure:
  // `untrusted` payloads (mangled only at the wire) and wrapper parts -- a
  // tool-result part must round-trip as DATA, since rendering it here would
  // bake one WireFormat's shape into a log that other formats (and the UI)
  // have to read.
  if (
    Array.isArray(raw) &&
    raw.some(
      (p) =>
        p != null &&
        typeof p === "object" &&
        ((p as Record<string, unknown>).type === "untrusted" || isWrapperPart(p)),
    )
  ) {
    return raw as Array<Record<string, unknown>>;
  }
  if (typeof message.getTextContent === "function") return message.getTextContent();
  return (raw as string | undefined) || "";
}

/**
 * Create a log entry from a message.
 */
function messageToLogEntry(
  message: SessionLogMessage & { content: string | Array<Record<string, unknown>> },
  source: string,
): LogEntry {
  // The executor's tool messages carry one ToolResultPart; its `tool` is the
  // authoritative name. Legacy string contents have no part, so no name.
  const toolResult = Array.isArray(message.content)
    ? (message.content as unknown[]).find(isToolResultPart)
    : undefined;
  return stripNulls({
    ts: new Date().toISOString(),
    session_id: message.sessionId || "unknown",
    role: message.role,
    source,
    v: LOG_VERSION,
    content: message.content,
    // Images ride the entry as a sidecar array on an explicit source list,
    // never source-agnostic: TOOL_RESULT is display-only (replay's TOOL_RESULT
    // case never reads entry.images, so a stored tool image never rides a
    // rebuilt provider message), and INPUT is CONTEXT-VISIBLE on resume by
    // owner decision (replayEntriesIntoContext reads entry.images for INPUT,
    // so a resumed session hands the user's images back to the model exactly
    // like the live one). PROMPT stays out: logSourceForRole maps every
    // user-role message to INPUT and no writer produces PROMPT entries.
    // Never inlined into `content` -- search and text surfaces must not see
    // base64 -- and omitted entirely when the message carries none, so
    // imageless entries stay byte-identical to pre-sidecar logs.
    ...(
      (source === LOG_SOURCE.INPUT || source === LOG_SOURCE.TOOL_RESULT)
      && Array.isArray(message.images) && message.images.length > 0
        ? { images: message.images as LogEntry["images"] }
        : {}
    ),
    reasoning_content: message.reasoningContent || null,
    tool_calls: message.toolCalls || null,
    tool_call_id: message.toolCallId || null,
    tool_name: toolResult?.tool ?? null,
    // Provenance: recorded for every message so resume replay restores the
    // exact source (and the mangle exemption for "harness").
    origin: message.source ?? null,
    // Omitted when absent, so idless entries stay byte-identical to
    // pre-feature logs; the websocket admission check reads it back so a
    // restart still dedupes a reconnect flush.
    ...(typeof message.clientMessageId === "string" && message.clientMessageId !== ""
      ? { clientMessageId: message.clientMessageId }
      : {}),
  }) as LogEntry;
}

/**
 * Boot reconcile runs once per process per sessions dir: it is stat-only for
 * fresh rows (O(changed), not O(all)), and the session-log extension's
 * create() is the per-process point where the sessions world is already set
 * up. `--reindex` (resolved config) forces the full-scan repair mode.
 */
let reconciledDir: string | null = null;

type SpawnMarkerSink = { emit: (event: OutputEvent) => void };

interface SpawnMarkerWrite {
  entry: LogEntry;
  promise: Promise<void>;
  sinks: Set<SpawnMarkerSink>;
  onCommitted: Set<(entry: LogEntry) => void>;
}

// Extension instances share the process-wide append queue. Coordinate the
// marker itself here too: two instances dispatching the first message must
// join one write, rather than enqueueing two identical origin rows.
const spawnMarkerWrites = new Map<string, SpawnMarkerWrite>();

/**
 * Create the session log extension.
 * Uses the current agent's session ID (from the hook context) for the log file.
 */
export async function create(core: CoreContext): Promise<ExtensionInstance> {
  // `--no-log` / HOTDOG_NO_LOG / noLog config
  if (core.resolved?.noLog) return {};

  // Canonical sessions dir (respects HOTDOG_SESSIONS_DIR for tests).
  const cacheDir = sessionsDir();
  await mkdir(cacheDir, { recursive: true });

  if (reconciledDir !== cacheDir) {
    reconciledDir = cacheDir;
    try {
      const stats = await reconcileSessionIndex({ full: !!core.resolved?.reindex });
      if (stats.adopted || stats.reindexed || stats.quarantined || stats.errors) {
        logger.warn(
          `[session-index] boot reconcile: ${stats.scanned} scanned, ${stats.unchanged} fresh, ` +
            `${stats.reindexed} re-read, ${stats.adopted} adopted, ${stats.quarantined} quarantined` +
            (stats.errors ? `, ${stats.errors} errors` : ""),
        );
      }
    } catch (err) {
      // The index is a mirror: a broken db file must never block a session.
      // Row staleness (or nothing at all) costs re-reads, never correctness.
      logger.error(
        `[session-index] boot reconcile failed: ${formatError(err)} -- continuing without the index`,
      );
    }
  }

  // Sessions currently replaying their log into an agent. One extension
  // instance serves every session, so suppression must be keyed per session:
  // a single flag would let A's replay silence B's real messages. The replay
  // is synchronous today, but the flag was one inserted await away from a
  // silent audit hole.
  const restoringSessions = new Set<string>();
  // Durability-barrier failures keyed by the (session_id, tool_call_id) pair
  // (set when that call's tool_started fsync fails; cleared on success). The
  // pair is required: local providers reuse ids like "call_0" across sessions,
  // so a toolCallId-only key let a successful write in session B clear session
  // A's failure (and vice versa). notifyHooks swallows handler errors, so the
  // failure cannot propagate from TOOL_BEFORE_EXECUTE -- the TOOL_CALL gate
  // below refuses the call instead. Per-call, never a global flag: this
  // instance is shared across webui sessions, and another session's landed
  // write must not rescue a call whose own record is missing (replay would
  // read it as "never ran, safe to retry" when it may have run). Records
  // carry their session so SESSION_END can reclaim a dead session's entries.
  const barrierKey = (sessionId: string, toolCallId: string): string =>
    `${sessionId}\u0000${toolCallId}`;
  const barrierFailures = new Map<string, { sessionId: string; why: string }>();
  // Open turns per session (v2): set on the turn_started record, cleared on
  // turn_end. A rewind checkpoint (CONTEXT_REWOUND) uses this to re-emit the
  // marker below the reset. Compaction never reaches this path: it fires only
  // CONTEXT_REPLACED, which writes nothing (in-memory-only by design).
  const openTurns = new Map<string, "input" | "continuation">();
  // Last system prompt written per session. The prompt is audit content, so
  // it records once and re-records only when it actually changes (mid-run
  // /model rebuild, profile switch) or after a rewind checkpoint (the map
  // entry drops so the post-reset slice carries the prompt again).
  const loggedPrompts = new Map<string, string>();
  // Spawn-origin marker entries keyed by session. Retained so a rewind can
  // re-emit the row below a RESET; dropped at SESSION_END like the other caches.
  const spawnMarkers = new Map<string, LogEntry>();
  // Sessions the rewind path has PROVEN marker-free on disk (negative cache,
  // keyed by session beside spawnMarkers and reclaimed with it at
  // SESSION_END -- the reclaim trace: live-session deletion fires SESSION_END
  // (SessionManager.deleteSession / websocket teardown), CLI deletes run in
  // another process, and a removed log can never be rewound (no live agent),
  // so a same-id revive with a later marker is outside this cache's life).
  // Invalidated wherever a marker can appear: a committed marker write drops
  // the entry, and a labeled rewind agent bypasses the cache entirely.
  const spawnMarkerAbsent = new Set<string>();
  // Track the most recent session ID so readEntries/getLogPath work correctly.
  let lastSessionId: string | null = null;

  /** Filter one entry on the synchronous session.log channel, then serialize it. */
  const serializeEntry = (entry: unknown, source: string, sessionId: string): string =>
    JSON.stringify(
      applyContentFilter(core.hooks, "session.log", entry, { source, sessionId }),
    ) + "\n";

  // Serialize writes per session file and count committed records: the append
  // chokepoint (queuedAppend / queuedFsyncAppend) lives in ./record-count.ts;
  // every append below carries its sessionId and source so the live sidebar
  // count rides the same serialized path as the bytes.

  /** Validate + remember the log path for a session id; null when rejected. */
  const resolveLogPath = (sessionId: string): string | null => {
    try {
      const logPath = sessionPath(sessionId);
      lastSessionId = sessionId;
      return logPath;
    } catch (err) {
      logger.warn(`[session-log] rejected session id: ${formatError(err)}`);
      return null;
    }
  };

  /**
   * Mirror a just-fsynced record into the session index. Failures are loud
   * but harmless: the row goes stale (size/mtime disagree with the file),
   * and the next boot reconcile re-derives it from the log. Never allowed to
   * break the tool call that committed the record.
   */
  const safeIndex = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      logger.error(
        `[session-index] ${what} mirror write failed: ${formatError(err)} -- row stale, reconcile will repair`,
      );
    }
  };

  /** Map message role to the correct log source type. */
  const logSourceForRole = (role: string | undefined): string => {
    switch (role) {
      case "assistant":
        return LOG_SOURCE.LLM;
      case "tool":
        return LOG_SOURCE.TOOL_RESULT;
      case "user":
      case "system":
      case "harness":
      default:
        // Non-initial system messages (e.g. task completion) should be logged as user messages with wrapper --
        // but at this point they're already wrapped as user messages by the caller. If a bare system message
        // somehow makes it here, log it as a user input to avoid mislabeling it as the initial system prompt.
        // Harness-injected messages replay via their "harness" origin.
        return LOG_SOURCE.INPUT;
    }
  };

  /** Append one message to the agent's session log (validated path).
   *  `dispatchSeq` is the hook payload's stamp captured at handler entry. */
  const appendMessageEntry = async (
    agent: { sessionId?: string },
    message: SessionLogMessage,
    fsync = false, // durability class for tail records (see queuedFsyncAppend)
    dispatchSeq?: number,
  ): Promise<void> => {
    const sessionId = agent.sessionId || "unknown";
    const logPath = resolveLogPath(sessionId);
    if (!logPath) return;

    const source = logSourceForRole(message.role);
    const entry = messageToLogEntry(
      {
        sessionId: agent.sessionId,
        role: message.role,
        content: logContent(message),
        reasoningContent: message.reasoningContent,
        toolCalls: message.toolCalls,
        toolCallId: message.toolCallId,
        source: message.source,
        images: message.images,
        clientMessageId: message.clientMessageId,
      },
      source,
    );
    await (fsync
      ? queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, source, sessionId), source, dispatchSeq)
      : queuedAppend(sessionId, logPath, serializeEntry(entry, source, sessionId), source, dispatchSeq));
  };

  /**
   * Record the built system prompt when it is new for this session. Fires at
   * message-entry and turn-start points because run() builds the prompt
   * before the first user message reaches the context, so the turn-1 record
   * lands above the first input row; TURN_START catches the rest (continuation
   * turns with no new input, and mid-run rebuilds after a model switch).
   * The prompt is never re-derived on replay (regenerated dynamically), so
   * this is pure audit -- plain append, not the durability fsync class.
   */
  const recordSystemPrompt = (agent: {
    sessionId?: string;
    context?: { getSystemPrompt?: () => string | null };
  }, dispatchSeq?: number): Promise<void> | undefined => {
    const prompt = agent.context?.getSystemPrompt?.();
    if (typeof prompt !== "string" || prompt === "") return;
    const sessionId = agent.sessionId || "unknown";
    if (loggedPrompts.get(sessionId) === prompt) return;
    const logPath = resolveLogPath(sessionId);
    if (!logPath) return;
    // Remember before returning: concurrent dispatches of the same prompt
    // must not both enqueue.
    loggedPrompts.set(sessionId, prompt);
    const entry = stripNulls({
      ts: new Date().toISOString(),
      session_id: sessionId,
      source: LOG_SOURCE.SYSTEM_PROMPT,
      v: LOG_VERSION,
      content: prompt,
    });
    return queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.SYSTEM_PROMPT, sessionId), LOG_SOURCE.SYSTEM_PROMPT, dispatchSeq);
  };

  /**
   * Spawn-origin marker: written at the session's FIRST context message,
   * above the system_prompt and input rows of the same dispatch. Workers never
   * fire SESSION_CREATE (they skip the SessionManager), so the session_start
   * header has no worker seam to ride. Checkpoints re-emit the row below RESET
   * so the current epoch retains the origin. The initial write is a plain audit
   * append and emits a live notice for already-attached sockets; a checkpoint
   * uses fsync when the marker is the tail record.
   */
  const recordSpawnMarker = (agent: {
    sessionId?: string;
    config?: Record<string, unknown> | null;
    sink?: SpawnMarkerSink | null;
  }, dispatchSeq?: number): Promise<void> | undefined => {
    const sessionId = agent.sessionId || "unknown";
    if (spawnMarkers.has(sessionId)) return;
    const origin = agent.config?.spawnOrigin;
    if (origin === null || typeof origin !== "object") return;
    const { kind, task, stamp, slotMs } = origin as Record<string, unknown>;
    if (
      typeof kind !== "string" ||
      typeof task !== "string" ||
      typeof stamp !== "string" ||
      typeof slotMs !== "number" ||
      !Number.isFinite(slotMs)
    ) {
      return;
    }
    const logPath = resolveLogPath(sessionId);
    if (!logPath) return;

    const inFlight = spawnMarkerWrites.get(logPath);
    if (inFlight) {
      if (agent.sink) inFlight.sinks.add(agent.sink);
      inFlight.onCommitted.add((entry) => spawnMarkers.set(sessionId, entry));
      return inFlight.promise;
    }

    const existing = readSpawnMarkerFromDisk(logPath, sessionId);
    if (existing) {
      spawnMarkers.set(sessionId, existing);
      spawnMarkerAbsent.delete(sessionId);
      return;
    }
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      session_id: sessionId,
      source: LOG_SOURCE.SESSION_MARKER,
      v: LOG_VERSION,
      content: "",
      origin_kind: kind,
      task,
      slot_ms: slotMs,
      slot: stamp,
    };
    const state: SpawnMarkerWrite = {
      entry,
      promise: Promise.resolve(),
      sinks: new Set(agent.sink ? [agent.sink] : []),
      onCommitted: new Set([(committed) => {
        spawnMarkers.set(sessionId, committed);
        spawnMarkerAbsent.delete(sessionId);
      }]),
    };
    // Enqueue synchronously, before any suspension, then commit only after
    // the append settles. A failed write leaves no committed entry behind.
    const append = queuedAppend(
      sessionId,
      logPath,
      serializeEntry(entry, LOG_SOURCE.SESSION_MARKER, sessionId),
      LOG_SOURCE.SESSION_MARKER,
      dispatchSeq,
    );
    state.promise = append.then(
      () => {
        spawnMarkerWrites.delete(logPath);
        for (const committed of state.onCommitted) committed(entry);
        const key = spawnOriginKey(entry);
        // The house live path (Agent.emitOutput) runs every ui.event through
        // the content:filter chain before the sink; these are raw sinks, so
        // filter explicitly here -- unfiltered, the live banner leaks what
        // the persisted row and every replay frame scrub.
        let notice: Record<string, unknown>;
        try {
          const filtered = applyContentFilter(
            core.hooks,
            "ui.event",
            {
              content: spawnOriginText(entry),
              spawnOrigin: true,
              ...(key !== undefined ? { spawnOriginKey: key } : {}),
            },
            // EventName string, like every other ui.event filter call site
            // (Agent.emitOutput); the numeric OUTPUT_EVENT id here would be
            // a trap for a filter branching on meta.type.
            { type: "system_message" },
          );
          if (!filtered || typeof filtered !== "object" || Array.isArray(filtered)) {
            throw new Error("[content:filter] ui.event handler returned a non-object value");
          }
          notice = filtered as Record<string, unknown>;
        } catch (err) {
          logger.error(`[session-log] spawn marker notice failed: ${formatError(err)}`);
          return;
        }
        for (const sink of state.sinks) {
          try {
            sink.emit({ type: OUTPUT_EVENT.SYSTEM_MESSAGE, ...notice } as OutputEvent);
          } catch (err) {
            logger.error(`[session-log] spawn marker notice failed: ${formatError(err)}`);
          }
        }
      },
      (err: unknown) => {
        spawnMarkerWrites.delete(logPath);
        throw err;
      },
    );
    spawnMarkerWrites.set(logPath, state);
    // The hook waits on this promise through allSettled. This side handler
    // also covers a fire-and-forget dispatch whose message append failed first.
    state.promise.catch(() => {});
    return state.promise;
  };

  // Fast-path the usual first-line marker. If a failed earlier write left the
  // marker elsewhere in the log, fall back to a full scan so a reload never
  // appends a second origin. No await occurs before checkpoint enqueueing.
  const readSpawnMarkerFromDisk = (logPath: string, sessionId: string): LogEntry | undefined => {
    const normalize = (entry: LogEntry): LogEntry => ({
      ts: entry.ts,
      session_id: sessionId,
      source: LOG_SOURCE.SESSION_MARKER,
      v: LOG_VERSION,
      content: "",
      origin_kind: entry.origin_kind,
      task: entry.task,
      slot_ms: entry.slot_ms,
      slot: entry.slot,
    });
    try {
      const fd = openSync(logPath, "r");
      try {
        const buf = Buffer.alloc(64 * 1024);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
        if (firstLine) {
          try {
            const entry = JSON.parse(firstLine) as LogEntry;
            if (isSpawnMarkerEntry(entry, sessionId)) return normalize(entry);
          } catch {}
        }
        let latest: LogEntry | undefined;
        for (const line of readFileSync(logPath, "utf8").split("\n")) {
          if (!line) continue;
          try {
            const entry = JSON.parse(line) as LogEntry;
            if (isSpawnMarkerEntry(entry, sessionId)) latest = normalize(entry);
          } catch {}
        }
        return latest;
      } finally {
        closeSync(fd);
      }
    } catch {
      return;
    }
  };

  // Bounded probe (the fix-4 approach): read the log's first 64 KB and look
  // for the serialized marker source. A miss lets the rewind cache the
  // session negative; a false positive only costs the full scan this gate
  // exists to avoid, never correctness. Unreadable/missing file: nothing to
  // find (the rewind itself creates the log).
  const headContainsMarkerSource = (logPath: string): boolean => {
    try {
      const fd = openSync(logPath, "r");
      try {
        const buf = Buffer.alloc(64 * 1024);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, bytesRead).toString("utf8").includes(`"${LOG_SOURCE.SESSION_MARKER}"`);
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  };

  return {
    hooks: {
      [HOOKS.SESSION_CREATE]: async (payload: {
        sessionId: string;
        config: Record<string, unknown>;
      }) => {
        const { sessionId, config } = payload;
        const seq = hookDispatchSeq(payload);
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.SESSION_START,
          v: LOG_VERSION,
          content: "",
          model: (config.model as string) || null,
          profile: (config.profileName as string) || null,
        });
        await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.SESSION_START, sessionId), LOG_SOURCE.SESSION_START, seq);
      },

      [HOOKS.SESSION_RESTORE_ACTIVE]: ({
        agent,
        isRestoring: restoring,
      }: {
        agent?: { sessionId?: string };
        isRestoring: boolean;
      }) => {
        const sessionId = agent?.sessionId;
        if (!sessionId) return;
        if (restoring) restoringSessions.add(sessionId);
        else restoringSessions.delete(sessionId);
      },

      /**
       * Per-session reclaim when a session's lifetime ends (task agent
       * released, or a webui session deleted -- see docs/hook-lifecycle.md).
       * The maps are caches of live-session bookkeeping: everything they
       * protect is reconstructed on demand (writeQueues re-chains on the
       * next append, loggedPrompts re-records the prompt on the next turn),
       * so a delete-then-resume of the same id only costs one duplicate
       * audit record, never lost ones.
       */
      [HOOKS.SESSION_END]: ({ sessionId }: { sessionId?: string }) => {
        if (typeof sessionId !== "string" || sessionId === "") return;
        openTurns.delete(sessionId);
        loggedPrompts.delete(sessionId);
        spawnMarkers.delete(sessionId);
        spawnMarkerAbsent.delete(sessionId);
        restoringSessions.delete(sessionId);
        for (const [key, rec] of barrierFailures) {
          if (rec.sessionId === sessionId) barrierFailures.delete(key);
        }
        try {
          dropWrites(sessionPath(sessionId));
        } catch (err) {
          // A rejected id never owned a queue entry; nothing to reclaim.
          logger.debug(`[session-log] rejected session id at session end: ${formatError(err)}`);
        }
        // The live record count goes with the session; a later re-registration
        // (webui cold-load, resume) re-seeds from the file, never from this map.
        dropRecordCount(sessionId);
      },

      /**
       * Log messages as they enter the context.
       * Uses the agent's sessionId from the hook context to determine the log file.
       * Maps message roles to the correct log source types for proper replay.
       */
      [HOOKS.CONTEXT_MESSAGE]: async (payload: {
        message: SessionLogMessage;
        agent: {
          sessionId?: string;
          model?: string;
          profileName?: string;
          reasoningStatus?: { effort?: string };
          context?: { getSystemPrompt?: () => string | null };
          config?: Record<string, unknown> | null;
          sink?: { emit: (event: OutputEvent) => void } | null;
        };
      }) => {
        const { message, agent } = payload;
        const seq = hookDispatchSeq(payload);
        // Skip logging this session's replayed entries (never another
        // session's: the suppression set is keyed per session).
        if (agent?.sessionId && restoringSessions.has(agent.sessionId)) return;
        // All three records enter the write queue synchronously (marker
        // first, then prompt); awaiting before an enqueue would break
        // dispatch-order serialization for floating dispatches.
        const markerWrite = recordSpawnMarker(agent, seq);
        const promptWrite = recordSystemPrompt(agent, seq);
        const messageWrite = appendMessageEntry(agent, message, false, seq);
        const settled = await Promise.allSettled(
          [markerWrite, promptWrite, messageWrite].filter(
            (write): write is Promise<void> => write !== undefined,
          ),
        );
        const failure = settled.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        // Confirm-before-mirror (owner decision): a switch reaches the row
        // only once a conversation entry proves it real; mirrored
        // unconditionally it would stick forever under the rebuild's COALESCE.
        // tool_result does not confirm -- the counted predicate is the read
        // side's, so both agree on what counts as conversation.
        if (agent.sessionId && isCountedLogEntry({ source: logSourceForRole(message.role) })) {
          const { sessionId } = agent;
          await safeIndex("confirm_switch", async () => {
            // Update only, never birth: atCommitPoint derives state at birth
            // and never re-syncs a row that exists, so an early birth pins a
            // state the log has not reached. A later birth derives it.
            if (!getSessionRow(sessionId)) return;
            if (agent.model) await indexSessionModel(sessionId, agent.model);
            if (agent.profileName) await indexSessionProfile(sessionId, agent.profileName);
            // Reasoning mirrors even when unset (null): an unset switch is a
            // switch, and the row must be able to clear.
            if (agent.reasoningStatus) {
              await indexSessionReasoning(sessionId, agent.reasoningStatus.effort ?? null);
            }
          });
        }
        // A tool_result closes its mirrored durability call (and can clear
        // awaiting_question). Index-only: no new log record here.
        if (message.role === "tool" && message.toolCallId) {
          await safeIndex("tool_result", () =>
            indexToolResult(agent.sessionId || "unknown", message.toolCallId!),
          );
        }
      },

      /**
       * Checkpoint the log on a deliberate rewind (/undo, /rewind, /clear): append a reset entry, then re-append the kept messages.
       * Replay slices from the last reset, so resume (and any fork of this session) sees exactly the rewound context while the
       * log stays append-only (the undone history remains above the marker for audit).
       *
       * System-role messages are skipped: the system prompt is regenerated on replay, so writing it would resurface it as a user message.
       */
      [HOOKS.CONTEXT_REWOUND]: async (payload: {
        agent: { sessionId?: string };
        newContext: SessionLogMessage[];
      }) => {
        const { agent, newContext } = payload;
        const seq = hookDispatchSeq(payload);
        if (agent.sessionId && restoringSessions.has(agent.sessionId)) return;

        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        // The reset slices the replay window, and kept history re-appends skip
        // system messages -- drop the dedupe entry so the next turn's event
        // records the prompt again below the checkpoint.
        loggedPrompts.delete(sessionId);

        const inFlightMarker = spawnMarkerWrites.get(logPath)?.entry;
        // Disk lookup gate (M2): an ordinary session's rewind must not
        // synchronously read (let alone full-parse) the log. Labeled spawns
        // keep the recovery scan; unlabeled ones fall back to it only when
        // the 64 KB head still shows a marker (the reload belt), and a head
        // without one is cached negative so repeated rewinds read nothing.
        let spawnMarker = spawnMarkers.get(sessionId) ?? inFlightMarker;
        if (spawnMarker === undefined && !spawnMarkerAbsent.has(sessionId)) {
          const labeled =
            (agent as { config?: Record<string, unknown> | null } | undefined)?.config?.spawnOrigin != null;
          if (labeled || headContainsMarkerSource(logPath)) {
            spawnMarker = readSpawnMarkerFromDisk(logPath, sessionId);
          } else {
            spawnMarkerAbsent.add(sessionId);
          }
        }
        // Re-emit with the ORIGINAL ts: spawnOriginKey (session_id:ts) is the
        // identity shared by the live banner and replayed frames, so a fresh
        // ts would mint a second key for one origin. The row attests its
        // re-position by its log index below RESET, not by its timestamp.
        const spawnMarkerEntry: LogEntry | undefined = spawnMarker
          ? { ...spawnMarker }
          : undefined;

        const resetEntry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.RESET,
          v: LOG_VERSION,
          content: "",
        });

        // Enqueue the whole checkpoint synchronously (no await in between): the
        // block must be atomic in queue order, or a message dispatched mid-checkpoint
        // would replay between the reset marker and the kept history.
        //
        // The LAST record of the block is an fsync-class write (see
        // queuedFsyncAppend): the RESET is meaning-carrying -- CONTEXT.md
        // promises "Rewinds are persisted" -- and a plain append only survives
        // kill -9. On power loss the RESET could be lost while the kept-history
        // lines survive... worse, on a replay the undone history above the
        // (missing) reset would resurrect. One trailing fsync lands the record
        // and everything appended before it in the same queue, so the whole
        // block becomes power-loss durable without extra syncs per line.
        const keptMessages = (newContext || []).filter((m) => m.role !== "system");
        const openKind = openTurns.get(sessionId);
        let done: Promise<void>;
        // Tail determination: a re-emitted spawn marker, the last kept message,
        // or the reset entry alone. The spawn marker leads the new epoch, below
        // RESET and above kept history; if it is the only following record, it
        // becomes the fsync tail so the RESET remains durable.
        if (keptMessages.length === 0 && openKind === undefined && !spawnMarkerEntry) {
          done = queuedFsyncAppend(sessionId, logPath, serializeEntry(resetEntry, LOG_SOURCE.RESET, sessionId), LOG_SOURCE.RESET, seq);
        } else {
          done = queuedAppend(sessionId, logPath, serializeEntry(resetEntry, LOG_SOURCE.RESET, sessionId), LOG_SOURCE.RESET, seq);
          if (spawnMarkerEntry) {
            const isTail = keptMessages.length === 0 && openKind === undefined;
            done = isTail
              ? queuedFsyncAppend(sessionId, logPath, serializeEntry(spawnMarkerEntry, LOG_SOURCE.SESSION_MARKER, sessionId), LOG_SOURCE.SESSION_MARKER, seq)
              : queuedAppend(sessionId, logPath, serializeEntry(spawnMarkerEntry, LOG_SOURCE.SESSION_MARKER, sessionId), LOG_SOURCE.SESSION_MARKER, seq);
          }
          for (let i = 0; i < keptMessages.length; i++) {
            // appendMessageEntry queues synchronously before its first await.
            const isTail = openKind === undefined && i === keptMessages.length - 1;
            done = appendMessageEntry(agent, keptMessages[i]!, isTail, seq);
          }
        }
        // A mid-turn checkpoint truncates the epoch view: the original
        // turn_started sits above the reset and would vanish, hiding the open
        // turn. Re-emit the marker (same kind) in the same atomic block.
        // Between-turn rewinds have no open turn and add nothing.
        if (openKind !== undefined) {
          const marker = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.TURN_STARTED,
            v: LOG_VERSION,
            content: { kind: openKind },
          });
          done = queuedFsyncAppend(sessionId, logPath, serializeEntry(marker, LOG_SOURCE.TURN_STARTED, sessionId), LOG_SOURCE.TURN_STARTED, seq);
        }
        await done;
        if (spawnMarkerEntry) spawnMarkers.set(sessionId, spawnMarkerEntry);
        // The reset moved the replay window and wiped all durability facts:
        // rebuild the row (and drop open_calls) from the checkpointed log.
        await safeIndex("rewind", () => syncSessionFromLog(sessionId));
      },

      /**
       * Write the tool_started record on the executor's awaited hook, so the
       * fsync lands the record (and the tool_calls entry appended before it)
       * before any side effect runs. Classification semantics: see
       * LOG_SOURCE.TOOL_STARTED.
       */
      [HOOKS.TOOL_BEFORE_EXECUTE]: async (payload: {
        toolCallId?: string;
        toolName: string;
        input: string;
        agent: { sessionId?: string };
      }) => {
        const { toolCallId, toolName, input, agent } = payload;
        const seq = hookDispatchSeq(payload);
        if (!toolCallId) return; // no id to tie the record (and any replay) to
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.TOOL_STARTED,
          v: LOG_VERSION,
          content: input,
          tool_call_id: toolCallId,
          tool_name: toolName,
        });
        // A rejection here is invisible to the executor (notifyHooks swallows
        // handler errors): catch, remember it against the call id, and let
        // the TOOL_CALL gate refuse it.
        try {
          await queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.TOOL_STARTED, sessionId), LOG_SOURCE.TOOL_STARTED, seq);
          barrierFailures.delete(barrierKey(sessionId, toolCallId));
        } catch (err) {
          const why = formatError(err);
          barrierFailures.set(barrierKey(sessionId, toolCallId), { sessionId, why });
          logger.error(
            `[session-log] durability barrier failed: ${why} -- tool ${toolCallId} is blocked until its record can be written`,
          );
          return;
        }
        // Commit point: the record is fsynced, so mirror the open call in
        // one index transaction. State is NOT touched -- a live writer
        // mid-tool is not "interrupted", and the index must never outrank
        // the log. No model/profile stamp either: confirm-before-mirror
        // owns those columns (indexToolStarted's docstring). Do not re-add.
        await safeIndex("tool_started", () => indexToolStarted(sessionId, toolCallId));
      },

      /**
       * Fail-closed gate: a call whose own tool_started write failed does not
       * run. The block surfaces to the model as a normal blocked tool result.
       * A retry is a new call id with a fresh barrier attempt.
       */
      [HOOKS.TOOL_CALL]: ({
        toolCallId,
        agent,
      }: {
        toolCallId?: string;
        agent?: { sessionId?: string };
      }): GateAction | undefined => {
        if (typeof toolCallId !== "string" || toolCallId === "") return undefined;
        const sessionId = agent?.sessionId || "unknown";
        const key = barrierKey(sessionId, toolCallId);
        const failure = barrierFailures.get(key);
        if (!failure) return undefined;
        // The call is answered once (the block); forget its failure so the
        // map cannot accumulate stale entries.
        barrierFailures.delete(key);
        return {
          action: "block",
          result:
            `Tool not executed: the session log is unwritable (${failure.why}), so this call could not be recorded ` +
            "before its side effects. Fix the sessions directory (disk space / permissions) and retry. " +
            "If you accept losing crash-resume safety for this session, disable logging with --no-log.",
        };
      },

      /**
       * Turn lifecycle (v2): fsync turn_started on the turn's FIRST iteration
       * (turnIndex === 1; TURN_START fires per iteration). Awaited, so the
       * record lands before the turn's first LLM call: a crash mid-turn
       * leaves an open turn the auto-resume can continue.
       */
      [HOOKS.TURN_START]: async (payload: {
        turnIndex: number;
        agent: { sessionId?: string; context?: { getSystemPrompt?: () => string | null } };
        kind?: "input" | "continuation";
      }) => {
        const { turnIndex, agent, kind } = payload;
        const seq = hookDispatchSeq(payload);
        // Fires per iteration: catches prompt rebuilds (model switch) and
        // continuation turns, where no CONTEXT_MESSAGE may ever arrive.
        // The enqueue is synchronous; the turn_started fsync chains after it.
        const promptWrite = recordSystemPrompt(agent, seq);
        if (turnIndex !== 1) {
          if (promptWrite) await promptWrite;
          return;
        }
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) {
          if (promptWrite) await promptWrite;
          return;
        }
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.TURN_STARTED,
          v: LOG_VERSION,
          content: { kind: kind ?? "input" },
        });
        const turnRecord = queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.TURN_STARTED, sessionId), LOG_SOURCE.TURN_STARTED, seq);
        if (promptWrite) await promptWrite;
        await turnRecord;
        openTurns.set(sessionId, kind ?? "input");
      },

      /**
       * Turn lifecycle (v2): fsync turn_end when the turn stops (TURN_END
       * fires per iteration with stopped: false for in-turn advances).
       * Status: completed / cancelled (user interrupt) / error (failure or
       * empty-response budget spent). Awaited, so a crash cannot leave a
       * finished turn looking open.
       *
       * A between-turn context clear may run BEFORE this handler and
       * re-emit the open-turn marker; turn_end lands after that marker, so
       * the pair still closes. A crash strictly between the two writes
       * reports a false open turn (one spurious continuation, bounded).
       */
      [HOOKS.TURN_END]: async (payload: {
        stopped: boolean;
        reason?: string;
        cancelled?: boolean;
        agent: { sessionId?: string };
      }) => {
        const { stopped, reason, cancelled, agent } = payload;
        const seq = hookDispatchSeq(payload);
        if (!stopped) return;
        // cancelled outranks reason: a late cancel still carries reason
        // "completion" ("cancelled" is only the mid-LLM abort path).
        const status =
          reason === "cancelled" || cancelled === true
            ? "cancelled"
            : reason === "error" || reason === "empty_response"
              ? "error"
              : "completed";
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.TURN_END,
          v: LOG_VERSION,
          content: { status },
        });
        await queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.TURN_END, sessionId), LOG_SOURCE.TURN_END, seq);
        openTurns.delete(sessionId);
      },

      /**
       * Durability record for a resume into an existing log, fsynced before
       * the replay begins. The cap's counter lives in the log; the index
       * only mirrors it, so deleting the index costs a re-scan, never the
       * cap. `content` carries the origin (only "auto" resumes count);
       * pre-cap logs carry no origin and derive as manual.
       */
      [HOOKS.SESSION_RESUME_ATTEMPT]: async (payload: {
        sessionId: string;
        origin?: string;
        consecutiveAutoResumes?: number;
      }) => {
        const { sessionId, origin, consecutiveAutoResumes } = payload;
        const seq = hookDispatchSeq(payload);
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.RESUME_ATTEMPT,
          v: LOG_VERSION,
          content: { origin: origin === "auto" ? "auto" : "manual" },
        });
        await queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.RESUME_ATTEMPT, sessionId), LOG_SOURCE.RESUME_ATTEMPT, seq);
        await safeIndex("resume_attempt", () =>
          indexResumeAttempt(sessionId, (consecutiveAutoResumes ?? 0) >= MAX_CONSECUTIVE_AUTO_RESUMES),
        );
      },

      /** Profile switch. Audit only -- the row takes it at conversation
       *  confirmation (CONTEXT_MESSAGE), never here. */
      [HOOKS.PROFILE_SWITCH]: async (payload: {
        agent: { sessionId?: string };
        fromProfile?: string;
        toProfile: string;
      }) => {
        const { agent, fromProfile, toProfile } = payload;
        const seq = hookDispatchSeq(payload);
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.PROFILE_SWITCH,
          v: LOG_VERSION,
          content: "",
          from_profile: fromProfile || null,
          profile: toProfile,
        });
        await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.PROFILE_SWITCH, sessionId), LOG_SOURCE.PROFILE_SWITCH, seq);
      },

      /**
       * Model switch (model setter: /model, the webui selector, or the model
       * change implied by a profile switch). Without this record the model
       * timeline lives only in the index, so an index loss would silently
       * revert a switched session to its session_start model on the next
       * rebuild. Never replayed as a message.
       *
       * Audit only -- do NOT re-add a row mirror here. Confirm-before-mirror:
       * CONTEXT_MESSAGE lands the switch once conversation proves it; a stray
       * dropdown switch mirrored here would stick forever under the rebuild's
       * COALESCE.
       */
      [HOOKS.MODEL_CHANGE]: async (payload: {
        agent: { sessionId?: string };
        newModel?: string;
      }) => {
        const { agent, newModel } = payload;
        const seq = hookDispatchSeq(payload);
        if (!newModel) return;
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = stripNulls({
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.MODEL_CHANGE,
          v: LOG_VERSION,
          content: "",
          model: newModel,
        });
        await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.MODEL_CHANGE, sessionId), LOG_SOURCE.MODEL_CHANGE, seq);
      },

      /**
       * Reasoning-effort switch (the /reasoning override, a profile pin, or
       * the model entry under a model switch). Without this record an index
       * loss silently reverts a switched session to its session_start effort.
       * Never replayed.
       *
       * Audit only -- do NOT mirror the row here: CONTEXT_MESSAGE lands the
       * effort once conversation proves it, and a stray mirror would stick
       * forever under the rebuild's COALESCE.
       *
       * Deliberately NOT stripNulls'd: `effort` rides even when null, because
       * an attested unset differs from a missing field.
       */
      [HOOKS.REASONING_CHANGE]: async (payload: {
        agent: { sessionId?: string };
        newEffort?: string | null;
      }) => {
        const { agent, newEffort } = payload;
        const seq = hookDispatchSeq(payload);
        const sessionId = agent.sessionId || "unknown";
        const logPath = resolveLogPath(sessionId);
        if (!logPath) return;
        const entry = {
          ts: new Date().toISOString(),
          session_id: sessionId,
          source: LOG_SOURCE.REASONING_CHANGE,
          v: LOG_VERSION,
          content: "",
          effort: newEffort ?? null,
        };
        await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.REASONING_CHANGE, sessionId), LOG_SOURCE.REASONING_CHANGE, seq);
      },

      [HOOKS.OUTPUT_EVENT]: async (payload) => {
        const { type, data, agent } = payload;
        const seq = hookDispatchSeq(payload);
        // QUESTION durability: fsynced but fire-and-forget (handlers aren't awaited).
        // Marked approval / elicitation holds keep their kind (and the MCP server
        // name) so replay can classify them; ordinary question-tool holds omit
        // the marker and old logs keep classifying as ordinary.
        if (type === "question") {
          const d = data as {
            toolCallId?: unknown;
            questions?: unknown;
            parentToolCallId?: unknown;
            holdKind?: unknown;
            server?: unknown;
          };
          const toolCallId = typeof d.toolCallId === "string" ? d.toolCallId : "";
          const questions = Array.isArray(d.questions) ? d.questions : null;
          if (!toolCallId || !questions || questions.length === 0) return;
          // A PARENTED question answers a call that is not conversation: its
          // answer lands on the dispatching call, never on a context
          // tool_call, so a question_asked record here would replay as a
          // phantom pending question with no call to answer. Parented means
          // the event carries a parentToolCallId or the id carries the
          // parent separator ("<parentCallId>/<n>" -- the nested entry's
          // attribution id); record ordering is never the signal.
          if (
            (typeof d.parentToolCallId === "string" && d.parentToolCallId !== "") ||
            toolCallId.includes("/")
          ) {
            return;
          }
          const sessionId = agent.sessionId || "unknown";
          const logPath = resolveLogPath(sessionId);
          if (!logPath) return;
          const holdKind =
            d.holdKind === "approval" || d.holdKind === "elicitation" ? d.holdKind : undefined;
          const entry = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.QUESTION_ASKED,
            v: LOG_VERSION,
            content: questions,
            tool_call_id: toolCallId,
            ...(holdKind ? { hold_kind: holdKind } : {}),
            ...(holdKind === "elicitation" && typeof d.server === "string" && d.server !== ""
              ? { hold_server: d.server }
              : {}),
          });
          await queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.QUESTION_ASKED, sessionId), LOG_SOURCE.QUESTION_ASKED, seq);
          // Commit point: awaiting_question is honest the moment the record
          // lands -- alive or dead, the session IS waiting on a human now.
          await safeIndex("question_asked", () => indexQuestionAsked(sessionId, toolCallId));
          return;
        }

        // APPROVAL verdict: one durable line per verdict, joined to its ask
        // by tool_call_id (an ask row with no verdict row = died mid-hold).
        // Fsynced, no index touch: a verdict never parks a session. Parented
        // calls journal here too -- unlike the ask, this row is never
        // replayed as a pending question.
        if (type === "approval") {
          const d = data as {
            toolCallId?: unknown;
            tool?: unknown;
            targets?: unknown;
            provenance?: unknown;
            verdict?: unknown;
            scope?: unknown;
            reason?: unknown;
          };
          const toolCallId = typeof d.toolCallId === "string" ? d.toolCallId : "";
          if (!toolCallId) return;
          const sessionId = agent.sessionId || "unknown";
          const logPath = resolveLogPath(sessionId);
          if (!logPath) return;
          const entry = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.APPROVAL,
            v: LOG_VERSION,
            content: {
              tool: typeof d.tool === "string" ? d.tool : "",
              targets: Array.isArray(d.targets) ? d.targets : [],
              provenance: typeof d.provenance === "string" ? d.provenance : "",
              verdict: d.verdict === "allow" ? "allow" : "deny",
              ...(typeof d.scope === "string" ? { scope: d.scope } : {}),
              ...(typeof d.reason === "string" ? { reason: d.reason } : {}),
            },
            tool_call_id: toolCallId,
          });
          await queuedFsyncAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.APPROVAL, sessionId), LOG_SOURCE.APPROVAL, seq);
          return;
        }

        // Nested-call answer: the dispatcher's finalized result for a call
        // dispatched by another running call. Model-issued tool results
        // never come through here (CONTEXT_MESSAGE logs those when the tool
        // message enters context); only parented answers do, because the
        // dispatcher returns its result instead of appending a message.
        if (type === "tool_result") {
          const d = data as {
            toolName?: unknown;
            toolCallId?: unknown;
            parentToolCallId?: unknown;
            content?: unknown;
          };
          const toolCallId = typeof d.toolCallId === "string" ? d.toolCallId : "";
          const parentToolCallId =
            typeof d.parentToolCallId === "string" ? d.parentToolCallId : "";
          if (!toolCallId || !parentToolCallId) return;
          const sessionId = agent.sessionId || "unknown";
          const logPath = resolveLogPath(sessionId);
          if (!logPath) return;
          // Plain append: audit content, not a durability record -- the
          // inner call's own tool_started barrier already fsynced before its
          // side effects.
          const entry = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.NESTED_TOOL_RESULT,
            v: LOG_VERSION,
            content: d.content ?? "",
            tool_call_id: toolCallId,
            parent_tool_call_id: parentToolCallId,
            tool_name: typeof d.toolName === "string" ? d.toolName : null,
          });
          await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.NESTED_TOOL_RESULT, sessionId), LOG_SOURCE.NESTED_TOOL_RESULT, seq);
          // The inner tool_started mirror row closes here, exactly like a
          // tool_result closes a model-issued one.
          await safeIndex("nested_tool_result", () => indexToolResult(sessionId, toolCallId));
          return;
        }

        // Token usage snapshot: replays as an output event (sidebar gauge,
        // terminal UI) and feeds the assistant footer's ctx segment on cold
        // load and reconnect (ctxByIndex in @utils/session-turns.ts).
        if (type === "token_usage") {
          const d = data as {
            sessionPromptTokens?: number;
            sessionCachedTokens?: number;
            sessionCompletionTokens?: number;
            sessionTotalTokens?: number;
            turns?: number;
            promptTokens?: number;
            cachedTokens?: number;
            completionTokens?: number;
            totalTokens?: number;
            contextWindow?: number;
            durationMs?: number;
            estimatedContextTokens?: number;
          };
          const sessionId = agent.sessionId || "unknown";
          // Restore replays re-emit every historical record through this
          // same hook: never write one back (per-session suppression, the
          // same as CONTEXT_MESSAGE) or each resume re-appends the epoch's
          // usage history at EOF -- duplicated, out-of-order bubbles.
          if (restoringSessions.has(sessionId)) return;
          const logPath = resolveLogPath(sessionId);
          if (!logPath) return;
          const entry = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.TOKEN_USAGE,
            v: LOG_VERSION,
            content: "",
            sessionPromptTokens: d.sessionPromptTokens ?? 0,
            sessionCachedTokens: d.sessionCachedTokens ?? 0,
            sessionCompletionTokens: d.sessionCompletionTokens ?? 0,
            sessionTotalTokens: d.sessionTotalTokens ?? 0,
            turns: d.turns ?? 0,
            promptTokens: d.promptTokens ?? 0,
            cachedTokens: d.cachedTokens ?? 0,
            completionTokens: d.completionTokens ?? 0,
            totalTokens: d.totalTokens ?? 0,
            contextWindow: d.contextWindow ?? 0,
            // The image-aware local estimate (agent.ts emit). Omitted when
            // unattested so old producers keep the pre-estimate record shape.
            ...(typeof d.estimatedContextTokens === "number" && Number.isFinite(d.estimatedContextTokens) && d.estimatedContextTokens >= 0
              ? { estimatedContextTokens: d.estimatedContextTokens }
              : {}),
            // The producing call's wall time (agent.ts measured span),
            // beside the other usage numbers. Absent/non-finite on the
            // event means nothing was measured: the field is omitted, so
            // old records and old callers keep their pre-duration shape.
            ...(typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs >= 0
              ? { durationMs: d.durationMs }
              : {}),
          });
          await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.TOKEN_USAGE, sessionId), LOG_SOURCE.TOKEN_USAGE, seq);
          // Mirror the sidebar's ctx numbers into the index so cold-log rows
          // carry them without a log scan (absolute values: idempotent).
          // used = max(reported, image-aware estimate): the honest floor when
          // the provider excludes image payloads from its numbers.
          const reportedUsed = (d.totalTokens ?? 0) > 0 ? d.totalTokens! : undefined;
          const estimatedUsed =
            typeof d.estimatedContextTokens === "number" && Number.isFinite(d.estimatedContextTokens) && d.estimatedContextTokens > 0
              ? d.estimatedContextTokens
              : undefined;
          const honestUsed =
            reportedUsed !== undefined && estimatedUsed !== undefined
              ? Math.max(reportedUsed, estimatedUsed)
              : reportedUsed ?? estimatedUsed ?? null;
          await safeIndex("token_usage", () =>
            indexTokenUsage(
              sessionId,
              honestUsed,
              (d.contextWindow ?? 0) > 0 ? d.contextWindow! : null,
            ),
          );
          return;
        }

        if (type === "compaction_result") {
          const compactionData = data as { summary?: string; messagesCompacted?: number; strategy?: string };
          const evicted =
            typeof compactionData?.messagesCompacted === "number" && compactionData.messagesCompacted > 0
              ? compactionData.messagesCompacted
              : 0;
          // Nothing was reduced and no summary arrived (pass-the-baton's
          // notice-only append): nothing to mark. An image-downgrade-only
          // overflow rescue never fires this event at all -- a marker that
          // covers no message eviction must not truncate replay, and the
          // downgrade's payload lives inside existing entries, so no marker
          // is written for it (covers=0 would checkpoint without evicting).
          if (!compactionData?.summary && evicted === 0) return;
          const sessionId = agent.sessionId || "unknown";
          // Replay re-emissions never re-checkpoint (same suppression class
          // as token_usage).
          if (restoringSessions.has(sessionId)) return;
          const logPath = resolveLogPath(sessionId);
          if (!logPath) return;
          // A strategy without a summary (trim/drop/baton pop) gets an
          // honest mechanical harness line instead: count, strategy, time --
          // never invented summary text. The evicted content stays in the
          // log above the marker.
          const summary =
            compactionData?.summary ||
            `${evicted} messages evicted by compaction (strategy '${compactionData?.strategy ?? "unknown"}') at ${new Date().toISOString()}. Their content is preserved in this session log.`;
          // Log the message exactly as it enters the context: harness
          // structure with the real wrapper tag parts around the RAW
          // model-generated summary (`untrusted` part, mangled only at the
          // wire). Never escape here: the log must stay re-serializable by
          // any future session's mangler.
          const tag = "previous-context-summary";
          const entry = stripNulls({
            ts: new Date().toISOString(),
            session_id: sessionId,
            source: LOG_SOURCE.COMPACTION,
            v: LOG_VERSION,
            content: [
              { type: "text", text: `<${tag}>` },
              { type: "untrusted", text: summary },
              { type: "text", text: `</${tag}>` },
            ],
            summary,
            messages_compacted: compactionData?.messagesCompacted,
            strategy: compactionData?.strategy ?? null,
            // Compaction summaries are harness-generated content.
            origin: "harness",
          });
          // CHECKPOINT: a resume truncates every entry above this marker, so
          // the live post-compaction context must be re-logged behind it --
          // the same block shape CONTEXT_REWOUND writes (minus the RESET:
          // compaction cuts the CONTEXT, not the epoch; durability facts
          // keep scanning the full epoch). Without a readable context the
          // writer falls back to the inert inline marker (no checkpoint
          // field, replay stays byte-identical).
          const getMessages = (
            agent as { context?: { getMessages?: () => SessionLogMessage[] } }
          ).context?.getMessages;
          const snapshot =
            typeof getMessages === "function"
              ? getMessages
                  .call(agent)
                  .filter(
                    (m) =>
                      m.role !== "system" &&
                      !(
                        m.role === "harness" &&
                        Array.isArray(m.content) &&
                        (m.content as unknown[]).some(
                          (p) =>
                            !!p &&
                            typeof p === "object" &&
                            (p as Record<string, unknown>).type === "untrusted" &&
                            (p as Record<string, unknown>).text === summary,
                        )
                      ),
                  )
              : null;
          if (!snapshot) {
            await queuedAppend(sessionId, logPath, serializeEntry(entry, LOG_SOURCE.COMPACTION, sessionId), LOG_SOURCE.COMPACTION, seq);
            return;
          }
          const checkpointEntry = { ...entry, checkpoint: true };
          if (snapshot.length === 0) {
            await queuedFsyncAppend(
              sessionId,
              logPath,
              serializeEntry(checkpointEntry, LOG_SOURCE.COMPACTION, sessionId),
              LOG_SOURCE.COMPACTION,
              seq,
            );
            return;
          }
          // Enqueue the whole block synchronously (no await in between): the
          // marker and its snapshot must land contiguous, or a message
          // dispatched mid-block would replay between them and vanish from
          // every later resume (everything above the marker is truncated).
          // The LAST record is fsync-class: the marker is meaning-carrying,
          // and one trailing sync lands the whole block.
          let done: Promise<void> = queuedAppend(
            sessionId,
            logPath,
            serializeEntry(checkpointEntry, LOG_SOURCE.COMPACTION, sessionId),
            LOG_SOURCE.COMPACTION,
            seq,
          );
          for (let i = 0; i < snapshot.length; i++) {
            // appendMessageEntry queues synchronously before its first await.
            done = appendMessageEntry(agent, snapshot[i]!, i === snapshot.length - 1, seq);
          }
          await done;
        }
      },
    },

    /**
     * Read all entries from the session log.
     * Uses the most recently observed session ID.
     */
    async readEntries(): Promise<Record<string, LogEntry>[]> {
      if (!lastSessionId) return [];
      // lastSessionId is only set after a successful sessionPath() validation.
      const logPath = sessionPath(lastSessionId);
      // Drain the write queue: entries dispatched but not yet flushed (floating
      // hook writes) must be on disk before the read.
      await drainWrites(logPath);
      try {
        await access(logPath);
      } catch {
        return [];
      }
      const content = await readFile(logPath, "utf-8");
      return content
        .split("\n")
        .filter(Boolean)
        .map((line: string) => JSON.parse(line));
    },

    /**
     * Get the session log path.
     * Returns the path for the most recently observed session ID.
     */
    getLogPath(): string | null {
      if (!lastSessionId) return null;
      return sessionPath(lastSessionId);
    },
  };
}

