// Used by Agent to decouple stream processing from the main run loop.

import crypto from "node:crypto";
import { LlmError } from "../error.ts";
import { logger } from "@utils/logger.ts";
import { buildAliasPattern } from "../marker-mangler.ts";
import type { MarkerMangler } from "../marker-mangler.ts";
import type { StreamEvent } from "./client.ts";
import { ToolCall } from "../context/message.ts";
import type { RawUsage } from "../token-tracker.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export interface StreamResult {
  fullText: string;
  fullReasoning: string | null;
  finalToolCalls: ToolCall[] | null;
  usage: RawUsage | null;
  finishReason: string | null;
}

/** Payload of StreamCallbacks.onRetry (mirrors the client's `retry` StreamEvent). */
export interface StreamRetryInfo {
  /** 1-based index of the attempt that just failed; the retry will be attempt+1. */
  attempt: number;
  /** Retries allowed after the initial attempt (total attempts = 1 + maxRetries). */
  maxRetries: number;
  /** The delay actually slept (Retry-After-honoring), in ms. */
  delayMs: number;
  /** The failure's display text -- untrusted provider content. */
  reason: string;
}

export interface StreamCallbacks {
  onChunk?: (content: string) => void;
  onReasoning?: (content: string) => void;
  /**
   * Per tool-call wire delta, with the ACCUMULATED name/args so far (the
   * args are usually a partial JSON string mid-stream). Display-only
   * unescaping, same doctrine as onChunk.
   *
   * `argsDelta` is the INCREMENT this event added to `args` ("" on a
   * name-only event). Sinks that want per-delta traffic (the webui preview)
   * append it; `args` stays the full assembled partial for sinks that
   * replace. A mangler alias split across two deltas unescapes per side the
   * same way onChunk's per-chunk display does -- a transient fragment at the
   * boundary, and the assembled `args`/final tool call is always authoritative.
   */
  onToolCallDelta?: (tc: { index: number; name: string; args: string; argsDelta: string }) => void;
  onToolCalls?: (toolCalls: ToolCall[] | null) => void;
  /** Fired per usage event with the merged accumulator so far (see
   * mergeUsage); never null, and the payload is never mutated afterward. */
  onUsage?: (usage: RawUsage) => void;
  onFinish?: (reason: string | null) => void;

  /**
   * Mid-stream failure being retried (the client yields a `reset` event when
   * it re-issues a request from scratch): fired ONCE per reset event, at the
   * seam where the assembly and replay buffers are cleared. Sinks that render
   * streamed content live (onChunk/onReasoning consumers) MUST drop the dead
   * attempt's fragments here, or the retry's full re-stream will read as an
   * append to them.
   *
   * Ordering contract: the processor's internal buffers are cleared BEFORE
   * this fires (so streamingContent/streamingReasoning already read empty
   * when the callback runs), and the whole reset case completes before the
   * loop awaits the next event -- the transport re-issues only after yielding
   * reset, so every display clear provably lands before the retry's first
   * onChunk/onReasoning. Throwing from here aborts processing like any other
   * callback.
   */
  onReset?: () => void;

  /**
   * A failed attempt is being retried (the client yields a `retry` event before the
   * backoff sleep, at BOTH the request phase and the stream phase): fired ONCE per retry
   * event with the scheduling numbers and the failure's display text. Nothing is
   * accumulated regardless of this callback.
   *
   * `reason` is UNTRUSTED provider content -- whoever renders it owes the spoof-safe
   * discipline and one-line truncation (the agent does, in retryNoticeText).
   *
   * Ordering contract (the mirror of onReset's): a stream-phase retry provably lands
   * AFTER its paired reset event, so a surface that cleared on onReset sees the notice
   * after its own clear, never before. The request phase yields no reset (nothing had
   * streamed). Optional like every callback here: construction sites that do not pass
   * it are unaffected.
   */
  onRetry?: (info: StreamRetryInfo) => void;

  /** Called to check if processing should be cancelled. Return true to abort the stream. */
  shouldCancel?(): boolean;
}

// ── Usage merge ──────────────────────────────────────────────────────────────

/**
 * Merge one usage event into the response accumulator: per-field,
 * last-nonzero-wins. Gateways split usage across events (prompt early,
 * completion late, a final event zero-filling what it did not track);
 * replacement lost the unrepeated fields and the TokenTracker records an
 * absent field as zero. So a zero/NaN never overwrites: a placeholder
 * cannot erase a real count. Non-object payloads contribute nothing (a
 * string would throw on TokenTracker.record's DID_EMIT stamp). Nested
 * details merge one level deep -- cached_tokens lives there.
 * total_tokens floors at prompt+completion when both parts are known (a
 * total below its own parts is a stale single-sided split count); a
 * higher wire total may carry unmodeled billing and stays. The
 * accumulator is copy-on-write: handed-out payloads are never mutated.
 */
function mergeUsage(
  accum: Record<string, unknown> | null,
  incoming: unknown,
): Record<string, unknown> | null {
  if (typeof incoming !== "object" || incoming === null || Array.isArray(incoming)) {
    return accum;
  }
  const out: Record<string, unknown> = { ...(accum ?? {}) };
  for (const [key, value] of Object.entries(incoming)) {
    if (typeof value === "number") {
      if (Number.isFinite(value) && value !== 0) out[key] = value;
      continue;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const prev = out[key];
      const nested: Record<string, unknown> =
        typeof prev === "object" && prev !== null && !Array.isArray(prev)
          ? { ...(prev as Record<string, unknown>) }
          : {};
      for (const [nk, nv] of Object.entries(value as Record<string, unknown>)) {
        if (typeof nv === "number") {
          if (Number.isFinite(nv) && nv !== 0) nested[nk] = nv;
        } else {
          nested[nk] = nv;
        }
      }
      out[key] = nested;
      continue;
    }
    out[key] = value; // other scalars/arrays ride raw, last event wins
  }
  const p = out.prompt_tokens;
  const c = out.completion_tokens;
  if (typeof p === "number" && typeof c === "number") {
    const t = out.total_tokens;
    const sum = p + c;
    if (typeof t !== "number" || !Number.isFinite(t) || t < sum) out.total_tokens = sum;
  }
  return out;
}

/**
 * Parse-boundary gate for wire tool-call ids (CORE-H1). The id is
 * model-controlled text: one carrying `<`/`>` markup -- or a mangler-alias
 * shape, which a later unescape() would turn back into a live protected
 * marker -- must never be stored and re-sent, where a chat template
 * interpolating tool_call_id would re-expose it as live markup next request.
 * Replace with a fresh uuid: correlation only needs the id unique per call,
 * never stable across the serialize/parse round-trip (the sanitized id is
 * what gets stored, so the assistant tool_calls and their tool results stay
 * paired from here on).
 */
function sanitizeToolCallId(id: unknown): string {
  if (typeof id !== "string" || id === "") return crypto.randomUUID();
  if (id.includes("<") || id.includes(">")) return crypto.randomUUID();
  if (buildAliasPattern().test(id)) return crypto.randomUUID();
  return id;
}

// ── StreamProcessor ──────────────────────────────────────────────────────────

/**
 * Stateless between calls to process() except for the partial streaming
 * content tracking, which is reset at the start of each process() call.
 */
export class StreamProcessor {
  // Accumulated partial content of the currently streaming response.
  // Populated during process() so reconnecting clients can replay
  // the portion streamed before they connected.
  #currentStreamingContent: string;
  #currentStreamingReasoning: string;

  constructor() {
    this.#currentStreamingContent = "";
    this.#currentStreamingReasoning = "";
  }

  /**
   * Get the accumulated partial content of the currently streaming response.
   * Empty string if not currently streaming. Used by reconnecting clients
   * to replay content that was streamed before they connected.
   */
  get streamingContent(): string {
    return this.#currentStreamingContent;
  }

  get streamingReasoning(): string {
    return this.#currentStreamingReasoning;
  }

  /**
   * Normalizes tool calls to OpenAI format:
   * { id, type: "function", function: { name, arguments } }.
   *
   * Mangler unescaping: stream events carry RAW wire content (the protocol
   * deliberately does not unescape per delta, because a mangler alias is 16
   * random chars that a tokenizer can split across two deltas -- unescaping
   * the halves separately would fossilize the alias). Unescaping therefore
   * happens here, in two places with different guarantees:
   *
   * - Display (onChunk/onReasoning callbacks and the streamingContent /
   *   streamingReasoning replay buffers): each chunk is unescaped
   *   individually, keeping the live UI showing real markers as it does today.
   *   If a split boundary lands mid-alias, the fragments pass through
   *   unescaped and the UI briefly shows a broken alias at the boundary.
   *   Transient and accepted.
   * - Storage (the returned StreamResult): unescaped ONCE on the fully
   *   assembled strings, which always recovers aliases that straddle delta
   *   boundaries. This is the authoritative text that lands in context and
   *   tool arguments.
   *
   * @param mangler - The session's marker mangler (null/undefined disables
   *   unescaping entirely).
   * @throws LlmError.Cancelled if shouldCancel() returns true.
   */
  async process(
    stream: AsyncIterable<StreamEvent>,
    callbacks: StreamCallbacks = {},
    mangler: MarkerMangler | null | undefined = null,
  ): Promise<StreamResult> {
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCallsBuffer = new Map<
      number,
      { name: string; args: string[]; id: string }
    >();
    let usage: Record<string, unknown> | null = null;
    let finishReason: string | null = null;

    const unescape = (s: string): string =>
      mangler ? (mangler.unescape(s) ?? s) : s;

    // In-flight display row data: the buffer merged up to THIS event, with
    // the whole accumulated partial unescaped (an alias split across two
    // deltas self-heals on the next one -- transient fragment, same
    // doctrine as the per-chunk onChunk unescape).
    const emitToolCallDelta = (index: number, argsDelta: string): void => {
      if (!callbacks.onToolCallDelta) return;
      const tc = toolCallsBuffer.get(index);
      if (!tc) return;
      callbacks.onToolCallDelta({
        index,
        name: unescape(tc.name),
        args: unescape(tc.args.join("")),
        argsDelta,
      });
    };

    this.#currentStreamingContent = "";
    this.#currentStreamingReasoning = "";

    for await (const event of stream) {
      if (callbacks.shouldCancel && callbacks.shouldCancel()) {
        throw LlmError.Cancelled("Stream cancelled");
      }

      switch (event.type) {
        case "content": {
          // Raw chunk for storage; per-chunk unescape is display-only (see
          // process() docs on why the stored string is unescaped once, later).
          textParts.push(event.content);
          const display = unescape(event.content);
          this.#currentStreamingContent += display;
          if (callbacks.onChunk) {
            callbacks.onChunk(display);
          }
          break;
        }

        case "reasoning": {
          reasoningParts.push(event.content);
          const display = unescape(event.content);
          this.#currentStreamingReasoning += display;
          if (callbacks.onReasoning) {
            callbacks.onReasoning(display);
          }
          break;
        }

        case "toolName": {
          // Merge, never replace: llama.cpp-family backends resend the name
          // (often without the id) on deltas after arguments have already
          // streamed; a wholesale set would drop the buffered arg fragments
          // and blank the call id.
          const existing = toolCallsBuffer.get(event.index);
          toolCallsBuffer.set(event.index, {
            name: event.name || existing?.name || "",
            args: existing?.args ?? [],
            id: event.toolCallId || existing?.id || "",
          });
          emitToolCallDelta(event.index, "");
          break;
        }

        case "toolArgument": {
          const existing =
            toolCallsBuffer.get(event.index) || {
              name: "",
              args: [],
              id: "",
            };
          existing.args.push(event.arguments);
          toolCallsBuffer.set(event.index, existing);
          // The increment in the same display space as `args`: a mangler
          // alias split across two deltas unescapes per side (transient
          // fragment, same per-chunk doctrine as onChunk; the assembled
          // `args` and the final tool call stay authoritative).
          emitToolCallDelta(event.index, unescape(event.arguments));
          break;
        }

        case "usage": {
          // The last event adds counts, never erases ones it did not
          // repeat. A never-merged (junk-only) stream emits nothing: the
          // callback is typed for a real payload.
          usage = mergeUsage(usage, event.data);
          if (callbacks.onUsage && usage !== null) {
            callbacks.onUsage(usage);
          }
          break;
        }

        case "finish": {
          finishReason = event.reason;
          if (callbacks.onFinish) {
            callbacks.onFinish(finishReason);
          }

          if (event.reason === "length") {
            logger.warn(
              `[stream] response truncated — hit max token limit (reason: ${event.reason})`,
            );
          }
          break;
        }

        case "reset": {
          // A mid-stream failure is being retried: the request is re-issued
          // from scratch, so the failed attempt's partial output must not
          // leak into the assembled result or the replay buffers (a
          // reconnecting client would replay it as if it were real).
          textParts.length = 0;
          reasoningParts.length = 0;
          toolCallsBuffer.clear();
          usage = null;
          finishReason = null;
          this.#currentStreamingContent = "";
          this.#currentStreamingReasoning = "";
          // Display reset LAST inside the case: internal state is already
          // clean, so what live surfaces see when they wake up is the truth
          // (see StreamCallbacks.onReset for the ordering contract).
          if (callbacks.onReset) {
            callbacks.onReset();
          }
          break;
        }

        case "retry": {
          // Display-only: the transport announces the retry it is about to
          // sleep through. No assembly, no replay buffer touched.
          if (callbacks.onRetry) {
            callbacks.onRetry({
              attempt: event.attempt,
              maxRetries: event.maxRetries,
              delayMs: event.delayMs,
              reason: event.reason,
            });
          }
          break;
        }
      }
    }

    // Authoritative unescape: runs ONCE on the fully-assembled strings, so a
    // mangler alias that straddled a delta boundary is recovered. See the
    // process() docs for the display-vs-storage split.
    let finalToolCalls: ToolCall[] | null = null;
    if (toolCallsBuffer.size > 0) {
      finalToolCalls = Array.from(toolCallsBuffer.values()).map((tc) => ({
        // Non-string ids pass live but get dropped by sanitizeToolCalls on
        // resume (repair.ts treats them as impossible on a legal wire), and
        // markup/alias-shaped ids would re-expose as live text on replay --
        // both are replaced here, at the parse boundary, never shipped.
        id: sanitizeToolCallId(tc.id),
        type: "function",
        function: {
          name: unescape(tc.name),
          arguments: unescape(tc.args.join("")),
        },
      }));
    }

    if (callbacks.onToolCalls) {
      callbacks.onToolCalls(finalToolCalls);
    }

    // Clear partial streaming content — stream is complete
    this.#currentStreamingContent = "";
    this.#currentStreamingReasoning = "";

    return {
      fullText: unescape(textParts.join("")),
      fullReasoning:
        reasoningParts.length > 0 ? unescape(reasoningParts.join("")) : null,
      finalToolCalls,
      usage,
      finishReason,
    };
  }
}

export function createStreamProcessor(): StreamProcessor {
  return new StreamProcessor();
}
