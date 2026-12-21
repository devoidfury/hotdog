// S2C wire message builders: the single byte-home for the conversation
// message shape. The live OUTPUT_EVENT mapper (websocket-channel.ts) and both
// history-replay paths (replay.ts: log entries and in-memory Messages) build
// their frames here, so the client sees one wire shape regardless of source.
// Any field-order or guard change lands once, for live and replay together.

import { OUTPUT_EVENT, type FileAttachmentView, type OutputEvent } from "@core/context/output.ts";
import { summarizeHeaderArgs, summarizeToolArgs } from "@core/extensions/tool-utils.ts";
import { computeTokenCost, findModelPrice, formatUsd } from "@core/token-pricing.ts";
import type { ArgDisplay, ToolDisplaySpec } from "@core/extensions/tool-registry.ts";
import { toolContentMeta, toolContentMetaAll, toolContentText } from "@utils/tool-content.ts";
import type { CtxUsage } from "@utils/session-turns.ts";
import { trySessionPath } from "@core/session/session-log.ts";
import type { TaskInfo } from "@core/session/task-types.ts";
import type { LineageRecord } from "@core/session/spawn-log.ts";
import {
  MAX_STREAMING_TOOL_CALL_ARGS_CHARS,
  S2C,
  type S2CType,
  type ToolDisplayWire,
  wireImages,
} from "./protocol.ts";

/**
 * TaskInfo -> TaskInfoWire for the two task frames (snapshot TASK_LIST and
 * scoped TASK_UPDATE): the core fields ride untouched, plus ONE derived
 * display field -- `agentLogPath`, the absolute log file path of the worker's
 * session, gated by the same core helper the cold-log rows use (omitted when
 * the id fails the path gate or there is no agent yet). The webui row menu
 * needs it for "Copy log file path", and the browser cannot compute the
 * server's sessions dir -- this is the cold-rows' logPath grammar, one level
 * down. The worker's own session id (agentSessionId) already rides from core;
 * Export keys on it through the EXISTING /export route.
 */
export function taskWire(info: TaskInfo): Record<string, unknown> {
  const logPath = info.agentSessionId ? trySessionPath(info.agentSessionId) : undefined;
  return {
    ...info,
    ...(logPath !== undefined ? { agentLogPath: logPath } : {}),
  };
}

/**
 * LineageRecord -> task row for the RESTART-REBUILT subagent feed (the boot
 * snapshot on live rows, the nested `subagents` array on cold rows). The row
 * speaks the TaskInfoWire grammar so the client renders it with the one
 * sidebar component, plus ONE new derived field, `durable: true`: there is no
 * live task behind it, so the client opens the worker's durable log (viewLog
 * / LOG_VIEWED) instead of requesting the process-local activity replay.
 *
 * Honesty rules (the durability batch's interrupted-task doctrine, restated
 * for the sidebar):
 *  - An OPEN sidecar record means the writing process died mid-task: the
 *    status is "interrupted" -- never a claim that a dead worker runs.
 *  - A closed record carries its RECORDED outcome through untouched (an
 *    end line that lost its outcome yields "", which the client's unknown-
 *    glyph fallback shows; nothing is upgraded to "completed").
 *  - startedAt is unattested (null). The elapsed clock rides the sidecar's
 *    own wall stamps -- spawn->end for a closed record, spawn->observation
 *    for an interrupted one -- frozen at read time (turnStartedAt null,
 *    inRun false), so a dead row never ticks.
 *  - agentSessionId rides only when the sidecar recorded the worker join;
 *    pre-join records render as labelled, unopenable rows (the client hides
 *    Open/menu items whose fields are absent, the rowMenuTail idiom).
 *  - The engine run dir (workflow spawns record it on the spawn line) rides
 *    the same gate taskWire uses, so a restart survivor keeps Reveal.
 *  - The resolved profile name rides the same omit-when-absent gate: a
 *    spawn line that recorded none (every record predating the field) renders
 *    without a profile segment -- nothing is invented.
 */
export function taskLineageWire(rec: LineageRecord): Record<string, unknown> {
  const logPath = rec.agentSessionId ? trySessionPath(rec.agentSessionId) : undefined;
  const elapsed =
    rec.spawnedAt === null
      ? 0
      : Math.max(0, (rec.endedAt ?? rec.observedAt) - rec.spawnedAt);
  return {
    taskId: rec.taskId,
    description: rec.description,
    sessionId: rec.sessionId,
    status: rec.outcome ?? "interrupted",
    createdAt: rec.spawnedAt ?? 0,
    startedAt: null,
    endedAt: rec.endedAt,
    activeMs: elapsed,
    inRun: false,
    turnStartedAt: null,
    durable: true,
    ...(rec.agentSessionId !== null ? { agentSessionId: rec.agentSessionId } : {}),
    ...(logPath !== undefined ? { agentLogPath: logPath } : {}),
    ...(rec.runDir !== null ? { runDir: rec.runDir } : {}),
    ...(rec.profile !== null ? { profile: rec.profile } : {}),
  };
}

/** What the overlay reads of the session book. Both the SessionRegistry
 *  facade and the session book satisfy it structurally, so wire grammar
 *  depends on no registry class. */
export interface AdoptedLiveReader {
  getRow(sessionId: string):
    | { kind?: string; adoptedWorker?: boolean; workerTerminal?: boolean }
    | null
    | undefined;
  getSessionManager(): { isSessionRunning(sessionId: string): boolean };
}

/** Merge a durable sidecar card whose worker session is a live,
 *  non-terminal ADOPTED row in this book: adoptedLive: true (click opens
 *  the live tail), status running, inRun from the row's bus
 *  (isSessionRunning). turnStartedAt stays null; the client ticks
 *  wall-since-spawn. Stops applying once the row settles; absence of the
 *  field means not live here. */
export function overlayAdoptedLive(
  rec: LineageRecord,
  book: AdoptedLiveReader,
): Record<string, unknown> {
  const row = taskLineageWire(rec);
  const sid = rec.agentSessionId;
  if (sid === null) return row;
  const meta = book.getRow(sid);
  if (
    !meta ||
    meta.kind !== "worker" ||
    meta.adoptedWorker !== true ||
    meta.workerTerminal === true
  ) {
    return row;
  }
  return {
    ...row,
    adoptedLive: true,
    status: "running",
    inRun: book.getSessionManager().isSessionRunning(sid),
  };
}

/** Mapper options: resolves a tool's per-parameter display hints
 * (argDisplay), its title-bar keys (ToolMetadata.headerKeys), and its
 * call-level display parts (ToolMetadata.display). */
export interface WireMapOptions {
  argDisplay?: (toolName: string) => Record<string, ArgDisplay> | undefined;
  headerKeys?: (toolName: string) => readonly string[] | undefined;
  display?: (toolName: string) => ToolDisplaySpec[] | undefined;
  /**
   * Per-socket posture for the live STREAMING_TOOL_CALL preview (live
   * channels only; replay and the worker-tail fan-out omit it = cumulative).
   * `deltas` is read PER FRAME (the capability rides the socket's C2S AUTH,
   * which can land after the channel was constructed); `emitted` is the
   * channel's per-index cap bookkeeping for the delta posture.
   */
  streamToolCalls?: { deltas: () => boolean; emitted: Map<number, StreamingToolCapIndex> };
  /** Live TOKEN_USAGE cost inputs, read PER FRAME (the pricing panel can be
   *  edited and the model switched mid-session; omitted = no cost line). */
  costSource?: () => UsageCostContext | undefined;
}

/** Per-slot cap bookkeeping for the delta posture: preview chars emitted so
 *  far, plus the truncation latch (once set, further deltas for the index
 *  are dropped). Owned by the channel; cleared when a call round commits
 *  (final TOOL_CALL frame) or the stream resets. */
export interface StreamingToolCapIndex {
  chars: number;
  truncated: boolean;
}

/** The shared truncation idiom: the tail both postures append once the
 *  preview stops at MAX_STREAMING_TOOL_CALL_ARGS_CHARS assembled chars. */
const STREAMING_PREVIEW_TRUNCATED = "...[truncated]";

/** Content-only messages (thinking, assistant text, streaming chunks, ...). */
export function s2cContent(
  type: S2CType,
  sessionId: string,
  content: string,
): Record<string, unknown> {
  return { type, sessionId, content };
}

/** Spawn-origin notices carry an explicit wire tag and a stable identity so
 *  a live notice and the attach replay can be idempotent at the client. */
export function s2cSpawnOriginMessage(
  sessionId: string,
  content: string,
  key?: string,
  entryIndex?: number,
): Record<string, unknown> {
  return {
    ...s2cContent(S2C.SYSTEM_MESSAGE, sessionId, content),
    spawnOrigin: true,
    ...(key !== undefined && key !== "" ? { spawnOriginKey: key } : {}),
    ...(typeof entryIndex === "number" && Number.isSafeInteger(entryIndex) && entryIndex >= 0
      ? { entryIndex }
      : {}),
  };
}

/**
 * Assistant message frame. `meta` carries the webui footer data only the
 * log attests: completion ts (the entry timestamp, epoch ms), the duration
 * of the bracketing TURN (`durationMs`, the "Worked for" total), and the
 * ctx usage (`ctx`, see CtxUsage) attested at that message's commit. The
 * call's OWN wall time rides `callMs` (one LLM call, not the turn: a turn
 * can span several calls); `callDerived` marks such a value as a log-gap
 * derivation rather than a duration recorded on the usage record, so the
 * client tooltip can say so instead of dressing a derived number as
 * recorded. Live event frames carry none of these (the client measures its
 * own turn and folds the live TOKEN_USAGE event it receives into the
 * footer); replay fills what the log knows. An empty `content` is the
 * text-less response frame (tool calls and/or reasoning only): the client
 * renders no bubble, only the bar -- no copy button, and nothing at all
 * without a trustworthy ts.
 */
export function s2cAssistantMessage(
  sessionId: string,
  content: string,
  meta?: { ts?: number; durationMs?: number; ctx?: CtxUsage; callMs?: number; callDerived?: boolean },
): Record<string, unknown> {
  return {
    type: S2C.ASSISTANT_MESSAGE,
    sessionId,
    content,
    ...(meta?.ts !== undefined ? { ts: meta.ts } : {}),
    // Duration fields ride only as trustworthy numbers (finite, >= 0): the
    // helpers already uphold this, and the gate here keeps a hand-corrupted
    // log record from pushing a negative onto the wire (the client render
    // gates too -- defense in depth, same posture as s2cTokenUsage).
    ...(meta?.durationMs !== undefined && Number.isFinite(meta.durationMs) && meta.durationMs >= 0
      ? { durationMs: meta.durationMs }
      : {}),
    ...(meta?.ctx !== undefined ? { ctx: meta.ctx } : {}),
    ...(meta?.callMs !== undefined && Number.isFinite(meta.callMs) && meta.callMs >= 0
      ? { callMs: meta.callMs }
      : {}),
    ...(meta?.callDerived === true ? { callDerived: true } : {}),
  };
}

export function s2cUserMessage(
  sessionId: string,
  o: { content: string; files?: FileAttachmentView[]; images?: unknown; clientMessageId?: string; origin?: string },
): Record<string, unknown> {
  const imgs = wireImages(o.images);
  return {
    type: S2C.USER_MESSAGE,
    sessionId,
    content: o.content,
    ...(o.files && o.files.length > 0 ? { files: o.files } : {}),
    ...(imgs ? { images: imgs } : {}),
    // Echoed only for webui sends; the outbox settles its row on it. Other
    // producers send none, so their frames stay byte-identical.
    ...(typeof o.clientMessageId === "string" && o.clientMessageId !== ""
      ? { clientMessageId: o.clientMessageId }
      : {}),
    // Non-human provenance (cron fires ride "model", harness notices
    // "harness"): the client renders attribution from it. Absent = human, so
    // human frames stay byte-identical -- log entries and Message.source carry
    // "user" for human input, and that value means the same as absent here.
    ...(typeof o.origin === "string" && o.origin !== "" && o.origin !== "user"
      ? { origin: o.origin }
      : {}),
  };
}

/**
 * Resolve a tool's declared display parts into the wire shape
 * (ToolDisplayWire[]): a declared-spec copy -- array order preserved,
 * unknown kinds forwarded untouched (sinks skip what they don't know),
 * values are arg PARAMETER names never values. Nothing declared -- or an
 * empty array -- rides no field. This is the ONE metadata->wire mapping
 * seam: live, replay and the cold LOG_VIEWED annotation all route through
 * it, so they cannot drift.
 */
export function wireToolDisplay(
  display: ToolDisplaySpec[] | undefined,
): ToolDisplayWire[] | undefined {
  if (!display || display.length === 0) return undefined;
  return display.map((spec) => ({ ...spec }));
}

/**
 * A tool call frame. argsSummary is the shared hint-driven fold
 * (ToolMetadata.argDisplay): the same shape the terminal's template args slot
 * prints, ANSI-free. Empty summaries ride no field; clients fall back to
 * their own header. EXCEPTION: a tool that declares headerKeys
 * (ToolMetadata.headerKeys) gets the title-bar fold instead
 * (summarizeHeaderArgs), and it rides even when empty -- `argsSummary: ""`
 * is the explicit "no summary, no fallback" signal (the body's declared
 * parts are the story). `display` is the forwarded declared spec
 * (ToolMetadata.display -> ToolDisplayWire[]): arg parameter names only,
 * omitted entirely when the tool declares nothing.
 */
export function s2cToolCall(
  sessionId: string,
  o: {
    name: string;
    args: string;
    toolCallId?: string;
    argDisplay?: Record<string, ArgDisplay>;
    display?: ToolDisplaySpec[] | undefined;
    headerKeys?: readonly string[] | undefined;
  },
): Record<string, unknown> {
  const summary = o.headerKeys
    ? summarizeHeaderArgs(o.args, o.headerKeys, o.argDisplay)
    : summarizeToolArgs(o.args, undefined, o.argDisplay);
  const display = wireToolDisplay(o.display);
  return {
    type: S2C.TOOL_CALL,
    sessionId,
    name: o.name,
    args: o.args,
    // The call id lets clients pair results to calls.
    ...(o.toolCallId ? { toolCallId: o.toolCallId } : {}),
    // A declared header fold always rides ("" = suppress the client header);
    // the shared fold keeps its old rule (non-empty only).
    ...(o.headerKeys !== undefined || summary ? { argsSummary: summary } : {}),
    ...(display ? { display } : {}),
  };
}

export function s2cToolResult(
  sessionId: string,
  o: {
    name: string;
    content: string | Array<unknown> | null | undefined;
    toolCallId?: string | null;
    images?: unknown;
    error?: string;
  },
): Record<string, unknown> {
  const imgs = wireImages(o.images);
  // A result part that knows where its change landed (edit's `start_line`
  // meta) rides it as a structured number: the diff rails then number from
  // the real file line instead of the snippet's 1..N. Anything not a
  // positive integer is dropped -- a blank rail beats a fake number.
  const startLine = Number(toolContentMeta(o.content, "start_line"));
  const envelope = toolContentMetaAll(o.content);
  return {
    type: S2C.TOOL_RESULT,
    sessionId,
    name: o.name,
    // Content parts travel as text on this transport: the browser has no
    // part renderer, so flatten the fields here (display, not a format).
    // The META LINE is left out of the text: the envelope instead rides
    // structured below, where the block renders its
    // curated facts (exit code, durations, truncation) as one muted strip
    // and keeps the full envelope behind the expand idiom. startLine stays
    // its own field: the diff rails consume it as a number.
    output: toolContentText(o.content, undefined, { omitMeta: true }),
    ...(o.toolCallId ? { toolCallId: o.toolCallId } : {}),
    ...(o.error !== undefined ? { error: o.error } : {}),
    ...(imgs ? { images: imgs } : {}),
    ...(Number.isInteger(startLine) && startLine > 0 ? { startLine } : {}),
    ...(envelope ? { meta: envelope } : {}),
  };
}

/**
 * A tool call still growing on the wire. LIVE-ONLY by construction: core
 * accumulates the partial (ToolCallDeltaEvent), nothing persists it, and no
 * replay path builds it -- a client that joins mid-stream simply sees the
 * next delta land. Two postures, one frame builder, decided per call by
 * `streamToolCalls` (see WireMapOptions):
 *
 * - Delta posture (the socket attested `toolCallDeltas` in its C2S AUTH):
 *   the frame carries `delta`, the INCREMENT this event added, and NO args
 *   field. The client appends per index, so a burst costs the args length
 *   once instead of once per delta. MAX_STREAMING_TOOL_CALL_ARGS_CHARS binds
 *   the ASSEMBLED preview: the channel's bookkeeping counts emitted chars
 *   per index, the crossing frame ships the head plus the `...[truncated]`
 *   marker once, and the slot then goes silent until the bookkeeping clears
 *   (final TOOL_CALL frame or a stream reset).
 * - Cumulative posture (every other caller of this builder): `args` is the
 *   whole partial so far, capped as ever; the client REPLACES its preview,
 *   so redelivery is idempotent. The frame shape is the original one,
 *   byte-identical -- that is the version-skew guarantee for an old client
 *   meeting a new daemon (and a new client renders either shape: it is
 *   self-describing by field).
 *
 * - `index` is the frame's identity: the wire's tool-call slot, stable for
 *   the life of the call (parallel calls interleave deltas, and each keeps
 *   its slot). The provider's tool-call id is NOT carried -- mid-stream it is
 *   often still empty, and when a provider never sends one core mints a fresh
 *   UUID only after the response assembles, so an id could not pair the
 *   preview to the final `toolCall` frame anyway. The client therefore keys
 *   the in-progress bubble by `index` and upgrades it when the final frame
 *   lands, matching same-name previews in arrival order (the
 *   pendingToolCallsByName doctrine the result pairing already uses).
 *
 * Documented ceilings (delta posture, both bounded and self-healing):
 *  - A socket attaching MID-CALL starts accumulating at attach time, so its
 *    preview lacks the earlier prefix until the final TOOL_CALL frame's full
 *    args replace it (the client accumulator is display-only).
 *  - A cancelled call never emits its final frame, so its truncation latch
 *    lives until the next TOOL_CALL/reset clears it: the next round's same
 *    slot previews late, again non-corrupting by final-frame authority.
 *
 * `name` is "" until the first toolName delta lands; the client renders a
 * nameless preview rather than inventing one.
 */
export function s2cStreamingToolCall(
  sessionId: string,
  o: {
    index: number;
    name: string;
    args: string;
    /** The increment this delta added (the core event's argsDelta). */
    argsDelta?: string;
    /** Channel posture + cap bookkeeping (absent = cumulative posture). */
    streamToolCalls?: { deltas: () => boolean; emitted: Map<number, StreamingToolCapIndex> };
  },
): Record<string, unknown> | null {
  if (o.streamToolCalls?.deltas()) {
    const book = o.streamToolCalls.emitted;
    const state = book.get(o.index) ?? { chars: 0, truncated: false };
    if (state.truncated) return null;
    const delta = o.argsDelta ?? "";
    const remaining = MAX_STREAMING_TOOL_CALL_ARGS_CHARS - state.chars;
    if (delta.length <= remaining) {
      state.chars += delta.length;
      book.set(o.index, state);
      return {
        type: S2C.STREAMING_TOOL_CALL,
        sessionId,
        index: o.index,
        name: o.name,
        delta,
      };
    }
    state.truncated = true;
    book.set(o.index, state);
    return {
      type: S2C.STREAMING_TOOL_CALL,
      sessionId,
      index: o.index,
      name: o.name,
      delta: `${delta.slice(0, Math.max(0, remaining))}${STREAMING_PREVIEW_TRUNCATED}`,
    };
  }
  const capped =
    o.args.length > MAX_STREAMING_TOOL_CALL_ARGS_CHARS
      ? `${o.args.slice(0, MAX_STREAMING_TOOL_CALL_ARGS_CHARS)}${STREAMING_PREVIEW_TRUNCATED}`
      : o.args;
  return {
    type: S2C.STREAMING_TOOL_CALL,
    sessionId,
    index: o.index,
    name: o.name,
    args: capped,
  };
}

/** Loose source for TOKEN_USAGE: live events and raw log entries both fit. */
export interface TokenUsageWireSource {
  sessionPromptTokens?: number;
  sessionCachedTokens?: number;
  sessionCompletionTokens?: number;
  sessionTotalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  contextWindow?: number;
  /** Wall ms of the producing LLM call (agent.ts measured span). */
  durationMs?: number;
}

/**
 * Ctx gauge view of a usage source, in the footer's field names: `used` is
 * the call's totalTokens and `total` the context window -- exactly the pair
 * the sidebar gauge caches (SessionRegistry.#trackUsage) and the session
 * index derives (deriveCtxFromLog), so footer and gauge always agree. The
 * window echoes whatever the event carries (stale-contextLimit on un-
 * registered models is an open finding in agent.ts; fixing it there fixes
 * gauge and footer together, so nothing here may hardwire a constant).
 * Both numbers need finite > 0 to count as attested (same gate as
 * deriveCtxFromLog); unattested fields ride no wire field.
 */
export function ctxFromUsage(u: TokenUsageWireSource): Pick<CtxUsage, "used" | "total"> | undefined {
  const used = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0
    ? u.totalTokens
    : undefined;
  const total = typeof u.contextWindow === "number" && Number.isFinite(u.contextWindow) && u.contextWindow > 0
    ? u.contextWindow
    : undefined;
  if (used === undefined) return undefined;
  return total !== undefined ? { used, total } : { used };
}

/** Session cost inputs for the TOKEN_USAGE frame: the daemon's `modelPricing`
 *  bag (opt-in; absent = no cost line) and the model the call ran on. */
export interface UsageCostContext {
  pricing: unknown;
  model?: string | null;
}

/**
 * Session-total cost, preformatted ("$1.23"): the string EXISTS ONLY when
 * the pricing table resolves for the call's model. Billed on the tracker's
 * session totals (prompt net of cached, the cached bucket separate) at this
 * call's model, so the strip and /tokens agree. After a mid-session model
 * switch the running totals re-price OLD tokens at the new model: the
 * /tokens number, not a ledger.
 */
export function sessionCostUsd(u: TokenUsageWireSource, cost: UsageCostContext | undefined): string | undefined {
  if (!cost) return undefined;
  const price = findModelPrice(cost.pricing, cost.model);
  if (!price) return undefined;
  return formatUsd(
    computeTokenCost(
      {
        promptTokens: u.sessionPromptTokens || 0,
        cachedTokens: u.sessionCachedTokens || 0,
        completionTokens: u.sessionCompletionTokens || 0,
      },
      price,
    ).total,
  );
}

export function s2cTokenUsage(
  sessionId: string,
  u: TokenUsageWireSource,
  cost?: UsageCostContext,
): Record<string, unknown> {
  const ctx = ctxFromUsage(u);
  const msg: Record<string, unknown> = {
    type: S2C.TOKEN_USAGE,
    sessionId,
    sessionPromptTokens: u.sessionPromptTokens || 0,
    sessionCompletionTokens: u.sessionCompletionTokens || 0,
    sessionTotalTokens: u.sessionTotalTokens || 0,
    promptTokens: u.promptTokens || 0,
    completionTokens: u.completionTokens || 0,
    totalTokens: u.totalTokens || 0,
    cachedTokens: u.cachedTokens || 0,
  };
  if (Number.isFinite(u.contextWindow)) msg.contextWindow = u.contextWindow;
  // The call's own wall time (sibling of the ctx pair, see the footer):
  // only a finite non-negative measurement rides the frame -- old records
  // and unmeasured callers stay silent.
  if (typeof u.durationMs === "number" && Number.isFinite(u.durationMs) && u.durationMs >= 0) {
    msg.durationMs = u.durationMs;
  }
  // Additive ctx fields for the message-list footer (older clients ignore
  // them). ctxTotal is gated finite>0 here, so a present-but-absurd window
  // (0/NaN) leaves the denominator off rather than rendering "126k/0".
  if (ctx) msg.ctxUsed = ctx.used;
  if (ctx?.total !== undefined) msg.ctxTotal = ctx.total;
  // Additive: rides only when priced, else today's exact bytes.
  const costUsd = sessionCostUsd(u, cost);
  if (costUsd !== undefined) msg.costUsd = costUsd;
  return msg;
}

/**
 * Map a live OutputEvent onto an S2C wire message. Adding an event type here
 * IS a protocol change; returning null keeps an event off the wire.
 */
export function toS2CMessage(
  event: OutputEvent,
  sessionId: string,
  opts?: WireMapOptions,
): Record<string, unknown> | null {
  switch (event.type) {
    case OUTPUT_EVENT.USER_MESSAGE:
      return s2cUserMessage(sessionId, {
        content: event.content,
        files: event.files,
        images: event.images,
        clientMessageId: event.clientMessageId,
        origin: event.origin,
      });
    case OUTPUT_EVENT.ASSISTANT_MESSAGE:
      // No meta: a live event has no log entry behind it yet; the client
      // times its own turn (sessionState working true->false).
      return s2cAssistantMessage(sessionId, event.content);
    case OUTPUT_EVENT.STREAMING_CHUNK:
      return s2cContent(S2C.STREAMING_CHUNK, sessionId, event.content);
    case OUTPUT_EVENT.STREAMING_REASONING_CHUNK:
      return s2cContent(S2C.STREAMING_REASONING_CHUNK, sessionId, event.content);
    case OUTPUT_EVENT.THINKING:
      return s2cContent(S2C.THINKING, sessionId, event.content);
    case OUTPUT_EVENT.TOOL_CALL:
      return s2cToolCall(sessionId, {
        name: event.toolName,
        args: event.input,
        toolCallId: event.toolCallId,
        argDisplay: opts?.argDisplay?.(event.toolName),
        headerKeys: opts?.headerKeys?.(event.toolName),
        display: opts?.display?.(event.toolName),
      });
    case OUTPUT_EVENT.TOOL_RESULT:
      return s2cToolResult(sessionId, {
        name: event.toolName,
        content: event.content,
        toolCallId: event.toolCallId,
        images: event.images,
        error: event.error,
      });
    case OUTPUT_EVENT.TOOL_CALL_DELTA:
      // Live-only preview of a tool call still streaming (see
      // s2cStreamingToolCall): frame-only in the sense that nothing persists
      // or replays it, but it DOES ride the wire -- the chat needs the
      // in-progress posture and the Thinking-line dismissal it drives. The
      // delta posture can drop a frame (post-cap slot): null, like any
      // frame-only event.
      return s2cStreamingToolCall(sessionId, {
        index: event.index,
        name: event.name,
        args: event.args,
        argsDelta: event.argsDelta,
        streamToolCalls: opts?.streamToolCalls,
      });
    case OUTPUT_EVENT.COMPACTING:
      return { type: S2C.COMPACTING, sessionId, message: event.message };
    case OUTPUT_EVENT.COMMAND_RESULT:
      // The run-failure marker rides only when set: a normal command's
      // frame stays byte-identical.
      return {
        ...s2cContent(S2C.COMMAND_RESULT, sessionId, event.content),
        ...(event.isRunError === true ? { isRunError: true } : {}),
      };
    case OUTPUT_EVENT.QUESTION:
      return { type: S2C.QUESTION, sessionId, questions: event.questions };
    case OUTPUT_EVENT.SYSTEM_MESSAGE: {
      const marker = event as unknown as Record<string, unknown>;
      if (marker.spawnOrigin !== true) return s2cContent(S2C.SYSTEM_MESSAGE, sessionId, event.content);
      return s2cSpawnOriginMessage(
        sessionId,
        event.content,
        typeof marker.spawnOriginKey === "string" ? marker.spawnOriginKey : undefined,
        typeof marker.entryIndex === "number" ? marker.entryIndex : undefined,
      );
    }
    case OUTPUT_EVENT.STREAM_RESET:
      // Payload-free: { type, sessionId } is the whole instruction.
      return { type: S2C.STREAM_RESET, sessionId };
    case OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED:
      // Live-only correction: the WHOLE final body rides `content` (not a
      // delta). The log already holds the corrected text, so replay never
      // sends this frame; { type, sessionId, content } is the whole payload.
      return { type: S2C.ASSISTANT_TEXT_REPLACED, sessionId, content: event.content };
    case OUTPUT_EVENT.TASK_PROGRESS:
      return {
        type: S2C.TASK_PROGRESS,
        sessionId,
        taskId: event.taskId,
        status: event.status,
        ...(event.message !== undefined ? { message: event.message } : {}),
      };
    case OUTPUT_EVENT.TOKEN_USAGE:
      return s2cTokenUsage(sessionId, event, opts?.costSource?.());
    case OUTPUT_EVENT.COMPACTION_RESULT:
      return {
        type: S2C.COMPACTION_RESULT,
        sessionId,
        summary: event.summary,
        messagesCompacted: event.messagesCompacted,
      };
    case OUTPUT_EVENT.SESSION_STATE:
      return { type: S2C.SESSION_STATE, sessionId, key: event.key, value: event.value };
    case OUTPUT_EVENT.QUEUE_UPDATE:
      // Live-only queue view: never persisted, never replayed.
      return {
        type: S2C.QUEUE_UPDATE,
        sessionId,
        pending: event.pending,
        preview: event.preview,
        items: event.items,
      };
    default:
      // Frame-only events stay off the wire; write() drops what maps to null.
      // approval (the verdict journal, which rides the session log instead)
      // is the remaining frame-only event; the tool-call delta and the queue
      // view ride as live-only frames above.
      return null;
  }
}
