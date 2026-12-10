// Wire protocol for the tool execution plane.
//
// Plain data only -- frames must cross the supervisor/broker/runner process
// boundary unchanged, so nothing here carries classes, symbols, Maps, or
// closures. Transport is line-delimited JSON over child-process stdio;
// `LineDecoder` reassembles frames across arbitrary read boundaries.
//
// Error frames carry {message, stack, expected, name?, hint?} so
// formatError() classification (AGENTS.md error rule) survives the boundary:
// `reviveWireError` rebuilds the classes the executor's catch branches on
// (TransientError retry, AssistantRetryableError hint).

import {
  ConfigError,
  isExpectedError,
  ToolError,
  AssistantRetryableError,
  TransientError,
} from "./error.ts";
import { ToolResult, TOOL_STOP_LOOP } from "./extensions/tool-utils.ts";

/** Capability class of a pool entry. v1 ships `rw`; `net` lands with the MCP relay. */
export type ExecClass = "rw" | "net";

// ── Per-call context ─────────────────────────────────────────────────────────

export interface WireWorkspace {
  roots: string[];
  /** null = unset, the runner falls back to DEFAULT_DENY_PATTERNS; [] disables the denylist. */
  deny: readonly string[] | null;
}

/**
 * Tool config scalars the runner needs to construct tool classes without
 * booting the config stack (no model fetch, no MCP). Keys mirror the merged
 * core config blocks the extensions themselves read.
 */
export interface WireToolConfig {
  bashTool?: Record<string, unknown>;
  coreTools?: Record<string, unknown>;
  envScrubbing?: boolean;
  envScrubExtra?: string[];
  /**
   * Env gate for model-driven exec calls: names a model's tool call may set.
   * REQUIRED plain data at construction -- the factory REFUSES a missing/
   * malformed value rather than mirror the schema default (a runner must not
   * enforce a different spawn gate than the host).
   */
  execModelEnv?: { allow?: string[] };
}

export interface WireToolCtx {
  session: string;
  workspace: WireWorkspace;
  toolConfig: WireToolConfig;
}

// ── Pool-tool descriptors (runner-side dynamic loading) ─────────────────────

/**
 * The named export every pool-capable extension entry declares beside
 * `create()`: `Record<string, (cfg: WireToolConfig) => Tool>`, one entry per
 * `execution: "worker"` tool. One shared export name so the descriptor's
 * `factory` field is a constant the whole fleet agrees on.
 */
export const WIRE_FACTORIES_EXPORT = "WIRE_TOOL_FACTORIES";

/**
 * Where one pool tool's factory lives: `module` is a file: URL string and
 * `factory` the named map export to read `[tool]` from. The broker is the
 * trusted host; runner-side validation is a belt against forged frames, not
 * the containment boundary (the fence is that).
 */
export interface WireToolDescriptor {
  tool: string;
  module: string;
  factory: string;
}

/**
 * E1 required-scalar doctrine: every scalar a pooled tool needs
 * arrives on the wire ctx as a PLAIN required value -- the runner never
 * boots config, and a silently-defaulted second copy of a cap is how a
 * plane drifts from it.
 */
export function reqWireNum(value: unknown, what: string): number {
  if (typeof value !== "number") {
    throw new ConfigError(`tool-exec ctx: missing numeric config ${what}`);
  }
  return value;
}

// ── Serialized results ───────────────────────────────────────────────────────

/**
 * A ToolResult flattened to plain data, or a plain return value kept as-is.
 * The `kind` discriminator keeps a plain object return from being mistaken
 * for a serialized ToolResult.
 */
export type WireToolResult =
  | {
      kind: "tool-result";
      output: string;
      error: string | null;
      success: boolean;
      hint: string | null;
      metadata: [string, string][];
      images: unknown[] | null;
      stopLoop: boolean;
    }
  | { kind: "value"; value: unknown };

export interface WireError {
  message: string;
  stack?: string;
  expected: boolean;
  name?: string;
  hint?: string;
}

/** Error frame payload for a pool entry that died mid-call (increment 2 wires this kind). */
export interface ExecutorDiedError {
  kind: "executor-died";
  poolKey: string;
}

/** Error frame payload for a pool entry deliberately swapped by a fence-plan change mid-call. */
export interface ExecutorReplacedError {
  kind: "executor-replaced";
  poolKey: string;
}

// ── Fence ────────────────────────────────────────────────────────────────────

/**
 * A computed jail plan handed to the broker as argv ("isolation is
 * argv"). The SUPERVISOR builds it (`createFencePlanner`); the broker child
 * prepends it verbatim at pool-entry spawn and compares ids for reuse. A
 * fence-less entry carries the empty id, so "no fence" is one comparison away
 * from "fence changed", which is the whole respawn rule.
 */
export interface WireFence {
  /** Stable identity of the exact prefix; mismatch replaces the entry. */
  id: string;
  /** Full spawn argv, backend flags (bwrap or seatbelt) AND the wrapped command (isolation is argv). */
  prefix: string[];
}

// ── Frames ───────────────────────────────────────────────────────────────────

// Supervisor -> broker -> runner.
export interface InvokeFrame {
  id: string;
  op: "invoke";
  session: string;
  class?: ExecClass;
  /** Fence for a fresh entry under this key; absent/empty id = plain spawn. */
  fence?: WireFence;
  /**
   * The model-facing tool call id. `id` correlates the wire/cancel; this
   * rides to the runner's ToolContext so tools that emit output events tie
   * them to the call the transcript shows.
   */
  toolCallId?: string;
  tool: string;
  args: string | Record<string, unknown>;
  ctx: WireToolCtx;
}
export interface CancelFrame {
  id: string;
  op: "cancel";
}
export interface WarmFrame {
  op: "warm";
  session: string;
  class: ExecClass;
  /** Fence for a fresh entry; without `workspace` the warm cannot plan -- the first invoke corrects it. */
  fence?: WireFence;
  /** Roots the fence is planned against (optional: a fence-less warm needs none). */
  workspace?: WireWorkspace;
}
export interface ReapFrame {
  op: "reap";
  session?: string;
  class?: ExecClass;
}
/**
 * Session end: drop every entry of ONE session AND answer `released` once
 * the process of the last dropped entry is dead (supervisor-side that
 * confirmation is what licenses scratch-dir reclaim; a draining runner may
 * still have the dir bound until then). `seq` is the supervisor's per-frame
 * generation tag, echoed by `released`: the ack for seq N means every entry
 * dropped by THIS frame or any earlier release frame of the session is
 * process-dead (FIFO drain), and reclaim lands only on the CURRENT arm's
 * seq. Entries spawned after this frame are not watched: a resumed session
 * has already disarmed its pending release.
 */
export interface ReleaseFrame {
  op: "release";
  session: string;
  seq: number;
}
/**
 * Supervisor -> broker child (first frame of every broker spawn) -> every
 * freshly spawned runner: the complete pool-tool descriptor set. The child
 * replays it first at each runner spawn, so no invoke can outrun the tool
 * map; validation (file: URL under PROJECT_ROOT) is runner-side.
 */
export interface RegisterFrame {
  op: "register";
  tools: WireToolDescriptor[];
}
export type OutboundFrame =
  | InvokeFrame
  | CancelFrame
  | WarmFrame
  | ReapFrame
  | ReleaseFrame
  | RegisterFrame;

// Runner -> broker -> supervisor.
export interface OkFrame {
  id: string;
  ok: true;
  result: WireToolResult;
}
export interface FailFrame {
  id: string;
  ok: false;
  error: WireError | ExecutorDiedError | ExecutorReplacedError;
}
export interface ReadyFrame {
  op: "ready";
}
/**
 * The child's confirmation for one `release` frame: every entry dropped by
 * that seq or any earlier release frame of the session is process-dead.
 */
export interface ReleasedFrame {
  op: "released";
  session: string;
  seq: number;
}
export type LogFrameLevel = "debug" | "info" | "warn" | "error";
export interface LogFrame {
  op: "log";
  level: LogFrameLevel;
  msg: string;
}

/** The logger's closed level set; frames are unverified JSON until coerced. */
const LOG_FRAME_LEVELS: readonly string[] = ["debug", "info", "warn", "error"];

/**
 * Coerce an unverified wire level into the logger's closed set. Anything
 * else -- bogus strings, prototype-shaped keys like "__proto__" -- degrades
 * to "warn": indexing the logger with an arbitrary string yields undefined,
 * and the resulting TypeError inside a stdio handler kills the process, so
 * the runner (the declared adversary) must never get to pick the level.
 */
export function coerceLogFrameLevel(level: unknown): LogFrameLevel {
  return typeof level === "string" && LOG_FRAME_LEVELS.includes(level)
    ? (level as LogFrameLevel)
    : "warn";
}
export type InboundFrame = OkFrame | FailFrame | ReadyFrame | ReleasedFrame | LogFrame;

/**
 * The supervisor-side view of the plane. The executor forks to this seam;
 * `ToolExecBroker` is the real link, tests hand in fakes.
 *
 * `cancel` and `warm` are optional because they are fire-and-forget posture:
 * a fake link (or a host that cannot interrupt) simply omits them, and the
 * supervisor never awaits their effect.
 */
export interface ToolExecLink {
  /** `id` correlates a later cancel frame; hosts that omit it get one minted. */
  invoke(req: {
    id?: string;
    session: string;
    tool: string;
    args: string | Record<string, unknown>;
    ctx: WireToolCtx;
    /** The model-facing tool call id, forwarded to the runner's ToolContext. */
    toolCallId?: string;
  }): Promise<WireToolResult>;
  /** Interrupt the call with this id. Never awaited: the caller settles. */
  cancel?(id: string): void;
  /** Pre-spawn a pool entry; must never reject into a run. */
  warm?(session: string, cls: ExecClass, workspace?: WireWorkspace): void;
  /** Drop pool entries (idle teardown, session delete). */
  reap?(session?: string, cls?: ExecClass): void;
  /**
   * Session end: drop the session's pool entries and confirm (`released`)
   * when the last dropped entry's process is dead, which is what licenses
   * supervisor-side scratch reclaim. Optional: fake links and older hosts
   * omit it (the SESSION_END wiring falls back to `reap`).
   */
  release?(session: string): void;
  close(): Promise<void>;
}

// ── Line-delimited JSON codec ────────────────────────────────────────────────

/** Encode one frame. JSON.stringify escapes newlines, so a frame is always one line. */
export function encodeFrame(frame: unknown): string {
  return JSON.stringify(frame);
}

/**
 * Hard ceiling on one frame, in UTF-8 bytes. No tool cap guarantees it:
 * `find`/`project_info` spawn children with 10 MB maxBuffers, `read` inlines
 * images up to `coreTools.maxImageSize`, and JSON escaping inflates raw
 * output. So the runner caps every answer against this bound BEFORE it
 * serializes the frame (`capWireResult`) -- an honest in-band truncation,
 * never a pool-entry death that every later call would repeat. The decoder
 * bound stands regardless: runner stdout is the defined adversary's channel,
 * so it is enforced on the accumulated pre-newline BUFFER BYTES, not
 * characters and not the parsed size -- the memory is the thing under attack.
 */
export const MAX_FRAME_BYTES = 4_000_000;

/** Distinct protocol error every hop maps onto ITS peer's death path. */
export class FrameOverflowError extends Error {
  constructor(maxBytes: number) {
    super(`frame overflow: no newline within ${maxBytes} bytes (cap); decoder stopped`);
    this.name = "FrameOverflowError";
  }
}

/**
 * Reassembles newline-delimited records across arbitrary chunk boundaries
 * (the child-process stdio reality). CRLF-terminated lines are accepted.
 *
 * Bounded-resource contract: once buffered-but-unterminated bytes exceed the
 * cap, the buffer is dropped and every later `push` throws
 * `FrameOverflowError` -- the stream is corrupt or adversarial, and only the
 * consumer knows which death that means (kill the pool entry, die as broker,
 * drain as runner). Every call site reads through a `setEncoding("utf8")`
 * stream, so chunks never split a codepoint and the running byte count is
 * exact for valid UTF-8 (counting bytes, not UTF-16 units).
 */
export class LineDecoder {
  #buf = "";
  #bytes = 0;
  #maxBytes: number;
  #failed = false;

  /**
   * `maxFrameBytes` is a private test seam (precedent: mcp-client's
   * killGraceMs), never a config knob; production always takes the default.
   */
  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.#maxBytes = maxFrameBytes;
  }

  push(chunk: string): string[] {
    if (this.#failed) throw new FrameOverflowError(this.#maxBytes);
    this.#buf += chunk;
    this.#bytes += Buffer.byteLength(chunk);
    const lines: string[] = [];
    let idx: number;
    while ((idx = this.#buf.indexOf("\n")) !== -1) {
      const consumed = this.#buf.slice(0, idx + 1);
      const consumedBytes = Buffer.byteLength(consumed);
      // A whole oversized line delivered in one chunk never escapes the cap.
      if (consumedBytes - 1 > this.#maxBytes) {
        this.#fail();
        throw new FrameOverflowError(this.#maxBytes);
      }
      let line = this.#buf.slice(0, idx);
      this.#buf = this.#buf.slice(idx + 1);
      this.#bytes -= consumedBytes;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) lines.push(line);
    }
    if (this.#bytes > this.#maxBytes) {
      this.#fail();
      throw new FrameOverflowError(this.#maxBytes);
    }
    return lines;
  }

  /** Flush a trailing unterminated line at EOF (no separator follows it). */
  end(): string[] {
    const rest = this.#buf;
    this.#buf = "";
    this.#bytes = 0;
    return rest.length > 0 ? [rest] : [];
  }

  /** Latch the failure and drop the buffer: an overflowed stream is never flushed. */
  #fail(): void {
    this.#failed = true;
    this.#buf = "";
    this.#bytes = 0;
  }
}

// ── Error / result serialization ─────────────────────────────────────────────

export function serializeWireError(e: unknown): WireError {
  if (!(e instanceof Error)) return { message: String(e), expected: false };
  const err = e as Error & { hint?: unknown };
  const w: WireError = { message: err.message, expected: isExpectedError(e) };
  if (err.stack) w.stack = err.stack;
  // constructor.name, not err.name: the AppError family does not rebrand
  // `name`, and the revive side keys on this to rebuild retryable classes.
  const ctorName = (e as { constructor?: { name?: string } }).constructor?.name;
  if (ctorName && ctorName !== "Error") w.name = ctorName;
  if (typeof err.hint === "string") w.hint = err.hint;
  return w;
}

/**
 * Rebuild an error whose identity the executor's catch branches on:
 * TransientError keeps retry semantics, an AssistantRetryableError (or any
 * framed hint) keeps the model-facing hint, other expected errors come back
 * as ToolError so formatError() stays message-only. Unexpected errors keep
 * the original stack text for the log.
 */
export function reviveWireError(w: WireError): Error {
  let e: Error;
  if (w.name === "TransientError") {
    e = new TransientError(w.message);
  } else if (w.hint) {
    e = new AssistantRetryableError(w.message, w.hint);
  } else if (w.expected) {
    e = new ToolError(w.message);
  } else {
    e = new Error(w.message);
  }
  if (w.stack) e.stack = w.stack;
  return e;
}

/** Flatten a tool's raw return: ToolResult-shaped values keep their fields. */
export function serializeToolResult(result: unknown): WireToolResult {
  const r = result as {
    toApiContent?: unknown;
    output?: unknown;
    error?: unknown;
    success?: unknown;
    hint?: unknown;
    metadata?: unknown;
    images?: unknown;
  } | null;
  if (r && typeof r === "object" && typeof r.toApiContent === "function") {
    const meta =
      r.metadata instanceof Map
        ? [...(r.metadata as Map<string, string>)]
        : Array.isArray(r.metadata)
          ? (r.metadata as [string, string][])
          : [];
    return {
      kind: "tool-result",
      output: typeof r.output === "string" ? r.output : String(r.output ?? ""),
      error: typeof r.error === "string" ? r.error : null,
      success: r.success !== false,
      hint: typeof r.hint === "string" ? r.hint : null,
      metadata: meta.map(([k, v]) => [String(k), String(v)]),
      images: Array.isArray(r.images) ? r.images : null,
      stopLoop:
        (result as Record<symbol, unknown>)[TOOL_STOP_LOOP] === true,
    };
  }
  return { kind: "value", value: jsonSafe(result) };
}

export function reviveToolResult(w: WireToolResult): unknown {
  if (w.kind === "tool-result") {
    const tr = new ToolResult({
      output: w.output,
      error: w.error,
      metadata: w.metadata.length > 0 ? new Map(w.metadata) : null,
      success: w.success,
      images: w.images,
      hint: w.hint,
    });
    if (w.stopLoop) tr[TOOL_STOP_LOOP] = true;
    return tr;
  }
  return w.value;
}

/** Keep what survives the JSONL transport; stringify what would not (cycles, functions). */
function jsonSafe(v: unknown): unknown {
  if (v === undefined || typeof v === "function" || typeof v === "symbol") {
    return String(v);
  }
  if (typeof v !== "object" || v === null) return v;
  try {
    JSON.stringify(v);
    return v;
  } catch {
    return String(v);
  }
}

// ── Runner-side frame caps ───────────────────────────────────────────────────
//
// Tool output caps are LINE/RESULT ceilings, not frame ceilings, so a legal
// result can still bust MAX_FRAME_BYTES (find/project_info shell out with
// 10 MB maxBuffers; read inlines images up to maxImageSize; project_info's
// git-status section has no cap at all). Overflowing the decoder KILLS the
// pool entry, and the next call pays the respawn again with the same result.
// So the runner caps the answer it is about to write: the frame always
// arrives, the truncation is reported in the result itself, and the entry
// survives. `maxBytes` is a private test seam (house precedent:
// LineDecoder's cap, mcp-client's killGraceMs), never a config knob.

export function capWireResult(
  result: WireToolResult,
  id: string,
  maxBytes: number = MAX_FRAME_BYTES,
): WireToolResult {
  // The exact frame the runner writes (+ the newline the decoder counts).
  const bytes = (r: WireToolResult): number =>
    Buffer.byteLength(encodeFrame({ id, ok: true, result: r })) + 1;
  if (bytes(result) <= maxBytes) return result;
  const origBytes = bytes(result);

  if (result.kind !== "tool-result") {
    // A plain value has no honest partial shape: report the drop instead of
    // inventing one (the pool today ships no plain-value tools; belt anyway).
    return {
      kind: "tool-result",
      output:
        `tool-exec: the tool returned ${origBytes} bytes, over the ${maxBytes}-byte wire ` +
        `frame cap. A plain value that large has no honest partial shape and was dropped; ` +
        `re-run the call narrowed.`,
      error: null,
      success: false,
      hint: null,
      metadata: [["wire_overcap", "value-dropped"]],
      images: null,
      stopLoop: false,
    };
  }

  let base = result;
  const droppedImages = !!base.images && base.images.length > 0;
  if (droppedImages) base = { ...base, images: null };

  // Shave until the frame fits: output first (the bulk field), then
  // metadata, then the hint, then the error text. Every UTF-16 unit cut
  // removes at least one encoded byte, so this converges; the notice rides
  // every measurement, so what was last checked is what ships.
  let keepOut = base.output.length;
  let keepErr = base.error?.length ?? 0;
  let stripMeta = false;
  let dropHint = false;
  // The notice rides the BULK field (the one the model reads for this
  // shape of answer), so an error-shaped result reports its own truncation.
  const errBulk = base.error !== null;
  const build = (): WireToolResult => {
    const cutOutput = keepOut < base.output.length;
    const cutError = base.error !== null && keepErr < base.error.length;
    const extras: string[] = [];
    if (droppedImages) extras.push("oversized inline images were dropped (they cannot be truncated)");
    if (stripMeta) extras.push("result metadata dropped");
    if (dropHint) extras.push("the hint was dropped");
    const notice =
      `\n\n[tool-exec: the full answer is ${origBytes} bytes, over the ${maxBytes}-byte wire ` +
      `frame cap${extras.length > 0 ? `; ${extras.join("; ")}` : ""}${
        cutOutput || cutError
          ? ". Text truncated here -- narrow the call (path scope, max_results, offset/limit) for the rest."
          : "."
      }]`;
    return {
      ...base,
      output: base.output.slice(0, keepOut) + (errBulk ? "" : notice),
      ...(base.error !== null ? { error: base.error.slice(0, keepErr) + notice } : {}),
      metadata: stripMeta ? [] : base.metadata,
      hint: dropHint ? null : base.hint,
    };
  };
  let candidate = build();
  while (bytes(candidate) > maxBytes) {
    const over = bytes(candidate) - maxBytes;
    if (keepOut > 0) keepOut = Math.max(0, keepOut - over);
    else if (!stripMeta) stripMeta = true;
    else if (base.hint && !dropHint) dropHint = true;
    else if (keepErr > 0) keepErr = Math.max(0, keepErr - over);
    else {
      // Nothing left to shave (unreachable for any real frame): drop whole,
      // honestly.
      return {
        kind: "tool-result",
        output:
          `tool-exec: the tool's ${origBytes}-byte answer could not be truncated into the ` +
          `${maxBytes}-byte wire frame cap and was dropped; re-run the call narrowed.`,
        error: null,
        success: false,
        hint: null,
        metadata: [["wire_overcap", "result-dropped"]],
        images: null,
        stopLoop: false,
      };
    }
    candidate = build();
  }
  return candidate;
}

/**
 * The fail-frame twin: a huge stack is the likeliest oversized error frame,
 * so it goes first; the message is then cut to fit. Classification fields
 * (`expected`, `name`) survive, which is all the revive side branches on.
 */
export function capWireError(
  err: WireError,
  id: string,
  maxBytes: number = MAX_FRAME_BYTES,
): WireError {
  const bytes = (e: WireError): number =>
    Buffer.byteLength(encodeFrame({ id, ok: false, error: e })) + 1;
  if (bytes(err) <= maxBytes) return err;
  const shrunk: WireError = { ...err };
  delete shrunk.stack;
  if (bytes(shrunk) <= maxBytes) return shrunk; // the stack was the whole bulk
  const marker = "\n[tool-exec: error text truncated to fit the wire frame cap]";
  // The marker rides every measurement once a cut happens, so what was last
  // checked is what ships; the longer field gets cut first (it IS the bulk),
  // and cutting one UTF-16 unit removes at least one encoded byte, so this
  // converges.
  let msg = shrunk.message;
  let hint = shrunk.hint ?? "";
  let cutMsg = false;
  let cutHint = false;
  const build = (): WireError => {
    const next: WireError = { ...shrunk, message: cutMsg ? msg + marker : msg };
    if (shrunk.hint !== undefined) next.hint = cutHint ? hint + marker : shrunk.hint;
    return next;
  };
  let candidate = build();
  while (bytes(candidate) > maxBytes) {
    const over = bytes(candidate) - maxBytes;
    if (msg.length === 0 && hint.length === 0) break; // minimal already
    if (hint.length > msg.length) {
      hint = hint.slice(0, Math.max(0, hint.length - over));
      cutHint = true;
    } else {
      msg = msg.slice(0, Math.max(0, msg.length - over));
      cutMsg = true;
    }
    candidate = build();
  }
  if (bytes(candidate) <= maxBytes) return candidate;
  // Even the markers will not fit (a pathological frame): one honest stub.
  return {
    message: `[tool-exec] the error frame itself exceeded the ${maxBytes}-byte wire cap; the message was dropped.`,
    expected: shrunk.expected,
    ...(shrunk.name ? { name: shrunk.name } : {}),
  };
}
