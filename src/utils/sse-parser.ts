import { LlmError } from "@core/error.ts";
import { logger } from "./logger.ts";

export interface SseParserOptions {
  /**
   * Maximum accumulated JSON buffer in UTF-16 code units before warning and discarding.
   * Also the hard UTF-8 byte cap for an unterminated line or a valid event;
   * exceeding it throws an invalid_response error.
   */
  maxJsonBuffer?: number;
  /** Optional warning callback for malformed data. Falls back to logger.warn if not provided. */
  onWarning?: (message: string) => void;
}

const DEFAULT_MAX_JSON_BUFFER = 500_000;

/** The parser's contract yields JSON objects; scalars/arrays are protocol
 * noise on an SSE stream and must not leak to consumers (WHATWG SSE itself
 * treats data as an opaque string -- the JSON filter is hotdog's contract). */
function isObjectData(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const INVALID_JSON = Symbol("invalid JSON");
const utf8 = new TextEncoder();

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return INVALID_JSON;
  }
}

function byteLength(text: string): number {
  return utf8.encode(text).length;
}

/** Parse an SSE stream into JSON objects; reassembles payloads split across chunks. */
export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  options: SseParserOptions = {},
): AsyncGenerator<Record<string, unknown>> {
  yield* new SseParser(options).parse(stream);
}

export class SseParser {
  #maxJsonBuffer: number;
  #maxEventBytes: number;
  #onWarning: (message: string) => void;

  constructor(options: SseParserOptions = {}) {
    this.#maxJsonBuffer = options.maxJsonBuffer ?? DEFAULT_MAX_JSON_BUFFER;
    // The JSON accumulator has a legacy warning/discard path. This separate
    // byte ceiling also covers input that never reaches that path: an
    // unterminated line or an already-valid event.
    this.#maxEventBytes = this.#maxJsonBuffer;
    this.#onWarning = options.onWarning ?? ((msg: string) => logger.warn(msg));
  }

  #assertEventSize(text: string): void {
    const bytes = byteLength(text);
    if (bytes > this.#maxEventBytes) {
      throw LlmError.InvalidResponse(
        `[sse] event exceeds the ${this.#maxEventBytes}-byte cap (${bytes} bytes)`,
      );
    }
  }

  async *parse(stream: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let bufferBytes = 0;
    let jsonBuffer = "";
    let currentEvent = "message";
    // A CR at the stream tail is held here (not in `buffer`) one read: it may
    // be the first half of a CRLF split across chunks. Re-prepending it to the
    // buffer would re-split it as a standalone terminator and inject a phantom
    // blank line, prematurely ending a non-"message" event block.
    let pendingCR = false;

    const overflow = (bytes: number): never => {
      throw LlmError.InvalidResponse(
        `[sse] pending line exceeds the ${this.#maxEventBytes}-byte cap (${bytes} bytes)`,
      );
    };

    let finished = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // With no terminator in this chunk, every byte belongs to the pending
        // line. Refuse it before decoding so a provider cannot grow that line
        // without bound. Chunks with terminators are split below; their pending
        // tail is checked before the next read.
        const hasTerminator = value.includes(10) || value.includes(13);
        if (!pendingCR && !hasTerminator && bufferBytes + value.byteLength > this.#maxEventBytes) {
          overflow(bufferBytes + value.byteLength);
        }

        let text = decoder.decode(value, { stream: true });
        if (pendingCR) {
          // The held CR already terminated its line. An LF right after it is
          // the tail of the split CRLF: consume it. While the decoder emits
          // nothing (mid code-point) the question stays open.
          if (text.length === 0) continue;
          if (text.startsWith("\n")) text = text.slice(1);
          pendingCR = false;
        }
        buffer += text;
        bufferBytes += byteLength(text);
        // WHATWG HTML 9.2.6: lines end with CRLF, a lone LF, or a lone CR.
        const lines = buffer.split(/\r\n|\r|\n/);
        const hadTerminator = lines.length > 1 || buffer.endsWith("\r");
        if (buffer.endsWith("\r")) {
          // The trailing CR terminates the last complete line, but might be
          // half of a CRLF: hold it out of `buffer` until the next read.
          pendingCR = true;
          lines.pop();
          buffer = "";
        } else {
          buffer = lines.pop() || "";
        }
        if (hadTerminator) bufferBytes = byteLength(buffer);
        if (bufferBytes > this.#maxEventBytes) {
          overflow(bufferBytes);
        }

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            // SSE spec: a blank line terminates the event, so any jsonBuffer
            // leftover must be resolved here -- a legit multi-line-split
            // payload completes on flush; garbage dropped now cannot poison
            // every later split payload until the overflow guard trips.
            if (jsonBuffer) {
              const data = parseJson(jsonBuffer);
              if (data === INVALID_JSON) {
                this.#onWarning(
                  `[sse] malformed JSON at event boundary (${jsonBuffer.length} chars): ${jsonBuffer.slice(0, 100)}...`,
                );
              } else if (isObjectData(data)) {
                this.#assertEventSize(jsonBuffer);
                yield data;
              } else {
                this.#onWarning(`[sse] non-object JSON at event boundary: ${jsonBuffer.slice(0, 80)}`);
              }
              jsonBuffer = "";
            }
            // `event:` applies only to the next event; reset at the boundary.
            currentEvent = "message";
            continue;
          }
          if (trimmed.startsWith(":")) continue;
          if (trimmed.startsWith("event: ")) {
            currentEvent = trimmed.slice(7);
            continue;
          }
          if (!trimmed.startsWith("data:")) continue;
          if (currentEvent !== "message" && currentEvent !== "") continue;
          // SSE spec: the field value is everything after "data:" with one
          // leading space removed if present, so "data:x" is as valid as
          // "data: x" (a second space is part of the value).
          const payload = trimmed.slice(trimmed[5] === " " ? 6 : 5);
          if (payload === "[DONE]") {
            if (jsonBuffer) {
              const data = parseJson(jsonBuffer);
              if (data === INVALID_JSON) {
                this.#onWarning(`[sse] malformed JSON on [DONE] flush (${jsonBuffer.length} chars)`);
              } else if (isObjectData(data)) {
                this.#assertEventSize(jsonBuffer);
                yield data;
              }
              jsonBuffer = "";
            }
            continue;
          }
          const data = parseJson(payload);
          if (data !== INVALID_JSON) {
            if (isObjectData(data)) {
              this.#assertEventSize(payload);
              yield data;
            } else {
              this.#onWarning(`[sse] non-object JSON data payload ignored: ${payload.slice(0, 80)}`);
            }
            continue;
          }

          jsonBuffer += payload;
          const buffered = parseJson(jsonBuffer);
          if (buffered !== INVALID_JSON) {
            if (isObjectData(buffered)) {
              this.#assertEventSize(jsonBuffer);
              yield buffered;
            }
            jsonBuffer = "";
          } else if (jsonBuffer.length > this.#maxJsonBuffer) {
            this.#onWarning(
              `[sse] malformed JSON (${jsonBuffer.length} chars): ${jsonBuffer.slice(0, 100)}...`,
            );
            jsonBuffer = "";
          }
        }
      }

      if (jsonBuffer) {
        const data = parseJson(jsonBuffer);
        if (data === INVALID_JSON) {
          this.#onWarning(`[sse] truncated JSON at EOF (${jsonBuffer.length} chars)`);
        } else if (isObjectData(data)) {
          this.#assertEventSize(jsonBuffer);
          yield data;
        }
      }
      finished = true;
    } finally {
      if (!finished && typeof reader.cancel === "function") {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
  }
}
