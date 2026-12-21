// Attach flows, split out of server.ts: live attach (channel + full-log
// replay + cursor), resume attach (live or cold adoption, with the fallback
// chain), and the default most-recent/fresh attach.

import {
  collectDurabilityFacts,
  epochEntries,
  epochStartIndex,
  LOG_SOURCE,
  MAX_CONSECUTIVE_AUTO_RESUMES,
  readSessionEntries,
  sessionExists,
  sessionPath,
  type LogEntry,
} from "@core/session/session-log.ts";
import type { Agent } from "@core/agent.ts";
import type { QuestionDef } from "@core/context/input.ts";
import type { WebSocketQuestionBridge } from "./question-input.ts";
import { S2C, wireImageStubs } from "./protocol.ts";
import { bumpListMembership } from "./list-gen.ts";
import { sessionCreatedPayload } from "./session-created.ts";
import { SessionRegistry } from "./session-registry.ts";
import { replayLogSlice, replayPendingQuestion } from "./replay.ts";
import { HISTORY_WINDOW_MESSAGES, windowOlderThan, wireSubSessions } from "./history-window.ts";
import {
  adoptSessionLog,
  createAndAttachSession,
  loadSessionQuietly,
  seedResumedQuestions,
} from "./resume.ts";
import { HOOKS } from "@core/hooks.ts";
import type { HotdogServerSocket } from "./socket.ts";

/** The FULL-replay image seam: a byte-honest view of the full log with every
 *  entry's image payload replaced by a fetch-addressable stub
 *  ({ omitted, mimeType, bytes, entryIndex, imageIndex }, zero base64).
 *  `entryIndex` is the index in the FULL array -- the same append-only
 *  coordinate space the replay cursor lives in, so a fetch resolves across
 *  appends and RESETs. Entries with no images ride by reference (a replay
 *  over an imageless log is wire-identical to one without stubs);
 *  wireImages passes well-formed stubs through, so the shared s2c builders
 *  (wire-messages.ts) need no second serializer. */
function withStubbedImages(entries: LogEntry[]): LogEntry[] {
  return entries.map((entry, index) => {
    const stubs = wireImageStubs(entry.images, index);
    return stubs ? { ...entry, images: stubs as unknown as LogEntry["images"] } : entry;
  });
}

/**
 * Attach a socket to a LIVE session: channel, sessionCreated, history
 * replay from the log at `cursor`, in-flight partial-stream flush, and the
 * new replay cursor (FULL log length). The log -- not the in-memory
 * messages -- is replayed, so the cursor the client persists is exactly a
 * full-log index it can hand back on the next reconnect.
 *
 * The cursor lives in the full log's append-only coordinate space: an
 * epoch-length cursor is only valid while no RESET has moved the index
 * space, and a RESET that shrinks the epoch below the cursor and regrows
 * it past it would silently replay the wrong slice. The full log only ever
 * grows, so a valid cursor stays valid across compactions.
 *
 * `cursor > 0` means the client asked for a delta (it only sends one when
 * its transcript ends exactly at that position: the slice is the exact
 * tail, nothing to clear or duplicate). The client skips its transcript
 * clear when it sees `replayDelta: true` on sessionCreated. Two cases
 * clamp to a full replay instead: a cursor beyond the full length (the log
 * shrank under it -- truncation/corruption; a RESET only appends), and a
 * slice that CROSSES a RESET (a rewind re-appends its kept messages below
 * the marker, so the tail would replay copies the client already holds).
 * Compaction writes no RESET (replaceContext), so common-case cursors are
 * unaffected.
 */
export async function attachLiveSession(
  ws: HotdogServerSocket<unknown>,
  registry: SessionRegistry,
  bridge: WebSocketQuestionBridge,
  sessionId: string,
  cursor = 0,
  fullOverride?: LogEntry[],
): Promise<boolean> {
  // Worker-row branch of the live check: the live-agent oracle refuses
  // worker rows, so the raw row answers for them -- a LIVE (non-
  // terminal) worker row attaches. The replay half below is RIDDEN
  // wholesale (full replay past the cursor with the RESET/shrink clamps,
  // the window trio, replayPendingQuestion -- the bridge is per-sid
  // already); only the agent-reading parts branch: the partial flush and
  // the working source. terminal worker rows fall through (false) and take
  // the cold-log paths upstream.
  const session = registry.get(sessionId);
  const workerRow = session ? null : registry.getRow(sessionId);
  const isWorker = workerRow?.kind === "worker" && workerRow.workerTerminal !== true;
  if (!session && !isWorker) return false;
  if (ws.activeSessionId && ws.activeChannel) {
    registry.removeChannel(ws.activeSessionId, ws.activeChannel);
  }
  const channel = registry.createChannel(sessionId, ws);
  if (!channel) return false;
  ws.activeSessionId = sessionId;
  ws.activeChannel = channel;

  // Keyed on the RAW row's kind, not the oracle branch: an adopted worker
  // lives in the private manager, so the row itself is the worker fact.
  // A cold attested parent loads quietly; every load precondition no-ops
  // silently (see loadSessionQuietly).
  const attachRow = registry.getRow(sessionId);
  if (attachRow?.kind === "worker" && attachRow.workerTerminal !== true && attachRow.parentSessionId) {
    await loadSessionQuietly(attachRow.parentSessionId, registry);
  }

  // The agent behind the attach: interactive rows carry it on the oracle
  // entry; worker rows read it through the row ACCESSOR, null-tolerant
  // after release (the resolvers answer undefined, the partial flush is
  // skipped honestly -- a released worker has no live stream to flush).
  const agent = (session?.agent ?? workerRow?.getAgent?.() ?? null) as Agent | null;

  // Cold adoption passes the PRE-adoption full log (the log has since grown
  // by bookkeeping records); live attaches read the current one.
  const full = fullOverride ?? (await readSessionEntries(sessionId, { full: true }));
  // A cursor beyond the full length means the log shrank under it
  // (truncation/corruption): the retained transcript is stale, so a full
  // replay (the epoch -- the context's view) instead of a delta that would
  // keep the stale head. A delta sends the exact full-log tail past it.
  const epochStart = epochStartIndex(full);
  const c = Number.isFinite(cursor) && cursor > 0 ? Math.trunc(cursor) : 0;
  // A slice crossing a RESET is not the exact tail of the client's
  // transcript: full replay, not a duplicate-laden delta.
  const replayDelta =
    c > 0 && c <= full.length && !full.slice(c).some((e) => e.source === LOG_SOURCE.RESET);
  // Lazy history: ONLY the full replay windows -- the client shows the last
  // K conversation messages and pages older history through C2S loadOlder
  // (the epoch-relative oldestIndex + the epochToken guarding it ride
  // sessionCreated additively; the token is the full-log epochStartIndex,
  // stable across appends and CHANGED by a mid-socket RESET -- a mismatch
  // refuses with code "epoch_moved" instead of paging the wrong epoch).
  // A delta is the exact tail the client lacks: byte-identical to the
  // pre-windowing wire, no window fields, no re-alignment.
  const epoch = full.slice(epochStart);
  const win = replayDelta ? null : windowOlderThan(epoch, epoch.length, HISTORY_WINDOW_MESSAGES);
  const start = replayDelta ? c : epochStart + (win?.start ?? 0);

  // The eras this log holds (additive; absent for a single-sub-session log):
  // the header's controls walk them, and the transcript itself never marks a
  // boundary. Read off the SAME full log the replay was cut from.
  const subSessions = wireSubSessions(full);
  SessionRegistry.sendSafe(ws, {
    ...sessionCreatedPayload(registry, sessionId),
    ...(replayDelta ? { replayDelta: true } : {}),
    ...(win?.hasOlder ? { hasOlder: true, oldestIndex: win.start, epochToken: epochStart } : {}),
    ...(subSessions ? { subSessions } : {}),
  });

  // Byte-honest history: the windowed FULL replay ships image STUBS,
  // fetch-addressable through C2S fetchImage. A delta is the exact tail the
  // client lacks -- fresh-to-the-client like a live frame -- so its images
  // stay inline and its wire is unchanged.
  replayLogSlice(
    ws,
    sessionId,
    replayDelta ? full : withStubbedImages(full),
    start,
    agent?.toolRegistry,
    registry.modelPricing(),
    !replayDelta,
  );

  // Flush in-flight chunks that haven't reached the log yet (their LLM
  // entry lands when the response completes).
  const partialReasoning = agent?.currentStreamingReasoning;
  const partialContent = agent?.currentStreamingContent;
  if (partialReasoning) {
    SessionRegistry.sendSafe(ws, {
      type: S2C.STREAMING_REASONING_CHUNK,
      sessionId,
      content: partialReasoning,
    });
  }
  if (partialContent) {
    SessionRegistry.sendSafe(ws, { type: S2C.STREAMING_CHUNK, sessionId, content: partialContent });
  }

  // The client's new replay position for the next reconnect (full log
  // length: the append-only coordinate the cursor lives in). 0 when a
  // partial was flushed above: the transcript then holds content the log
  // lacks at that position, so the next reconnect must full-replay instead
  // of a delta that could replay the finished response on top of the
  // partial.
  SessionRegistry.sendSafe(ws, {
    type: S2C.SESSION_STATE,
    sessionId,
    key: "cursor",
    value: partialReasoning || partialContent ? 0 : full.length,
  });
  // `working` (the SESSION_STATE frame): interactive rows keep the
  // SessionManager bus fact byte-identically; a worker row has no bus, so
  // the task's inRun is consulted through the ONE read-only lookup (null =
  // no RUNNING task: not working).
  const isRunning = workerRow
    ? registry.getTaskManager()?.taskWorkingForAgentSession(sessionId) ?? false
    : registry.getSessionManager().isSessionRunning(sessionId);
  SessionRegistry.sendSafe(ws, { type: S2C.SESSION_STATE, sessionId, key: "working", value: isRunning });
  // The queue view re-attests with it: a socket attaching mid-run must not
  // show an empty queue box until the NEXT queue change lands. Worker rows
  // have no bus -- their steers live in the task's own agent queue, which is
  // the same fact read from the other side.
  const attachView =
    (workerRow
      ? registry.getTaskManager()?.workerQueueView(sessionId)
      : registry.getSessionManager().getBus(sessionId)?.queueView()) ?? null;
  if (attachView) {
    const firstSteer = attachView.find((i) => i.mode === "steer");
    SessionRegistry.sendSafe(ws, {
      type: S2C.QUEUE_UPDATE,
      sessionId,
      pending: attachView.filter((i) => i.mode === "steer").length,
      preview: firstSteer?.text ?? "",
      items: attachView,
    });
  }
  replayPendingQuestion(bridge, sessionId, ws);
  // Awaited: the rebuilt-lineage read is I/O (once-cached), and the snapshot
  // is the last frame of the attach burst.
  await registry.sendTaskSnapshot(ws);
  return true;
}

/**
 * Attach a socket to the session it was last on (reconnect identity): the
 * session id survives the disconnect; the cursor (optional) lets the client
 * keep its transcript and take only the delta. Live: attach directly. Cold:
 * adopt the log under its own id, with the livelock cap enforced for AUTO
 * resumes only (manual resumes always pass). Unknown or parked sessions
 * fall back to the most recent, with an honest error after the fallback
 * lands (so it survives the client's transcript clear).
 */
export async function attachResumedSession(
  ws: HotdogServerSocket<unknown>,
  registry: SessionRegistry,
  bridge: WebSocketQuestionBridge,
  sessionId: string,
  cursor = 0,
  auto: boolean,
): Promise<void> {
  const fallBack = (reason: string): Promise<void> =>
    fallbackAttach(ws, registry, bridge, reason);

  try {
    sessionPath(sessionId); // invalid id (traversal, separators) = unknown
  } catch {
    return fallBack(`Session ${JSON.stringify(String(sessionId).slice(0, 80))} is not a valid id.`);
  }

  const row = registry.getRow(sessionId);
  if (registry.get(sessionId)) {
    // A manual Continue on a quietly-loaded row completes the withheld
    // resume (the resume_attempt record plus, if the log's turn was open at
    // load, the continuation). An auto reconnect is not a human claim.
    let resumeOpenTurn = false;
    if (row?.quietLoaded === true && auto === false) {
      row.quietLoaded = false;
      resumeOpenTurn = row.openTurnAtLoad === true;
      row.openTurnAtLoad = undefined;
      const agent = registry.get(sessionId)?.agent;
      const resumeEntries = await readSessionEntries(sessionId, { full: true });
      await agent?.hooks?.notifyHooks(HOOKS.SESSION_RESUME_ATTEMPT, {
        // The payload surface names Agent; the row holds AgentLike (same live object).
        agent: agent as unknown as Agent,
        sessionId,
        origin: "manual",
        consecutiveAutoResumes: collectDurabilityFacts(resumeEntries).consecutiveAutoResumes,
      });
    }
    // The live session can go cold between the get and the attach; fall
    // back instead of stranding the socket.
    if (!(await attachLiveSession(ws, registry, bridge, sessionId, cursor))) {
      return fallBack(`Session ${sessionId} could not be attached.`);
    }
    if (resumeOpenTurn) {
      registry.getSessionManager().getBus(sessionId)?.enqueue("", { continuation: true });
    }
    return;
  }

  // A LIVE worker row is live for the reconnect too -- the live-agent
  // oracle above refuses it, so the raw row answers here and the
  // attach rides the worker branch of attachLiveSession. A TERMINAL worker
  // row (or none) falls through to the cold-log adoption below, unchanged:
  // Continue on a released worker's log is the normal resume path.
  if (row?.kind === "worker" && row.workerTerminal !== true) {
    if (!(await attachLiveSession(ws, registry, bridge, sessionId, cursor))) {
      return fallBack(`Session ${sessionId} could not be attached.`);
    }
    return;
  }

  if (!(await sessionExists(sessionId))) {
    return fallBack(`Session ${sessionId} no longer exists (no log found).`);
  }

  // One full-log read serves both consumers: the cap's counter (an audit
  // trail a RESET must not recharge) and the pre-adoption full log (the
  // cursor's coordinate space) come from the same array.
  const fullEntries = await readSessionEntries(sessionId, { full: true });
  if (epochEntries(fullEntries).length === 0) {
    return fallBack(`Session ${sessionId}'s log is empty.`);
  }

  if (auto) {
    const { consecutiveAutoResumes } = collectDurabilityFacts(fullEntries);
    if (consecutiveAutoResumes >= MAX_CONSECUTIVE_AUTO_RESUMES) {
      return fallBack(
        `Session ${sessionId} is parked after ${consecutiveAutoResumes} consecutive auto-resumes ` +
          `without progress. Open it from Recent Logs and pick Continue to resume it manually.`,
      );
    }
  }

  const { pendingQuestions, openTurn, adopted, modelWarning } = await adoptSessionLog(
    sessionId,
    registry,
    auto,
    fullEntries,
  );
  if (adopted) {
    // Row vanish: the cold row left Recent Logs the moment the log became
    // a live session (Continue or reconnect-adoption). Targeted removal +
    // one watermark bump instead of a list rebuild -- EVERY tab including
    // this socket (its own sidebar held the row; the prune is idempotent
    // where none was held, e.g. a worker log no list ever showed). Lands
    // right at the fact, BEFORE the replay burst (and survives an attach
    // that later rejects: the session IS live either way).
    const rowGen = bumpListMembership();
    registry.broadcast({ type: S2C.LOG_ROW_REMOVED, sessionId, gen: rowGen });
  }
  // Replay the PRE-adoption full log: the log now also holds the adoption's
  // session_start/resume_attempt records (bookkeeping, never sent), and the
  // client's cursor indexes the pre-adoption positions.
  const attached = await attachLiveSession(ws, registry, bridge, sessionId, cursor, fullEntries);
  if (!attached) return fallBack(`Session ${sessionId} could not be resumed.`);

  // The adopt-time model warning, delivered where it can be seen: the socket
  // only subscribes during attach and output events are never replayed, so
  // this rides the attach burst right after the cursor (like the held
  // questions below), before any continuation turn starts.
  if (modelWarning) {
    SessionRegistry.sendSafe(ws, {
      type: S2C.SYSTEM_MESSAGE,
      sessionId,
      content: modelWarning,
    });
  }

  if (adopted) {
    // Newly live session: other tabs' sidebars learn it moved from Recent
    // Logs as a SIDEBAR REFRESH, not a sessionCreated -- that event is an
    // attach command on the client (re-targets the socket, clears the
    // transcript), so broadcasting it would yank tabs working on other
    // sessions. The adopting socket is excluded (it refreshed itself). The
    // cold row's own removal (logRowRemoved) already landed at the
    // adoption fact above.
    registry.broadcastExcept(ws, { type: S2C.SESSIONS, sessions: registry.list() });
  }

  // Held calls (the log died mid-hold): ordinary question-tool holds are
  // re-presented through the bridge by seedResumedQuestions; approval and
  // elicitation holds resolve through the shared resume path (a gate prompt
  // emits its own question frame, and an elicitation is never re-presented as
  // an ordinary question). Later attachers get live pending questions via
  // replayPendingQuestion on the bridge.
  if (adopted && pendingQuestions.length > 0) {
    const allOrdinary = pendingQuestions.every((p) => p.kind === undefined);
    seedResumedQuestions(bridge, registry, sessionId, pendingQuestions);
    if (allOrdinary && pendingQuestions[0]!.kind === undefined) {
      SessionRegistry.sendSafe(ws, {
        type: S2C.QUESTION,
        sessionId,
        questions: pendingQuestions[0]!.questions as QuestionDef[],
      });
    }
  }

  // Interrupted turn (v2: turn_started with no turn_end): restart the agent
  // loop so it continues from the repaired context (interrupted tool results
  // ride along as outcome-unknown). Held questions win: a turn must not
  // start on a dangling question call (400 on strict backends); the
  // question's ANSWER enqueues the continuation instead. Only the adopting
  // client triggers it (concurrent adopters dedupe); no double-start.
  if (adopted && openTurn && pendingQuestions.length === 0) {
    registry.getSessionManager().getBus(sessionId)?.enqueue("", { continuation: true });
  }
}

/** Fallback attach (saved session unknown/parked): most recent session, or a
 *  fresh one when the server holds none. The reason is sent AFTER the
 *  fallback's sessionCreated: the client clears its transcript on attach, so
 *  an earlier error would never render. */
export async function fallbackAttach(
  ws: HotdogServerSocket<unknown>,
  registry: SessionRegistry,
  bridge: WebSocketQuestionBridge,
  reason: string,
): Promise<void> {
  if (registry.size > 0) {
    await attachToMostRecentSession(ws, registry, bridge);
  } else {
    await createAndAttachSession(ws, registry);
  }
  SessionRegistry.sendSafe(ws, { type: S2C.ERROR, message: reason });
}

export async function attachToMostRecentSession(
  ws: HotdogServerSocket<unknown>,
  registry: SessionRegistry,
  bridge: WebSocketQuestionBridge,
): Promise<void> {
  const sessions = registry.list();
  let mostRecent: { id: string; lastActivityAt: number } | null = null;
  let mostRecentTime = 0;
  for (const s of sessions) {
    if (s.lastActivityAt > mostRecentTime) {
      mostRecent = s;
      mostRecentTime = s.lastActivityAt;
    }
  }

  if (!mostRecent) {
    // Awaited: a caller that settles this chain (fallbackAttach) must see
    // the sessionCreated burst before it appends anything of its own.
    await createAndAttachSession(ws, registry);
    return;
  }

  const attached = await attachLiveSession(ws, registry, bridge, mostRecent.id);
  if (!attached) await createAndAttachSession(ws, registry);
}
