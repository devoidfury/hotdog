import { resolveRetryDelayMs, parseRetryAfterMs, shouldRetryLlmError, hasQuotaSignal } from "./retry.ts";
import { sleep } from "@utils/promise.ts";
import { logger } from "@utils/logger.ts";
import { MarkerMangler } from "../marker-mangler.ts";
import { type Message, contentToText } from "../context/message.ts";
import { LlmError, formatError } from "../error.ts";
import { ToolDef } from "../extensions/tool-registry.ts";
import { createWireFormatRegistry, resolveWireFormatId, WireFormat, type WireFormatRegistry } from "../extensions/wire-format.ts";
import { createRoleMappingRegistry, resolveRoleMappingId, type RoleMapping, type RoleMappingRegistry } from "../extensions/role-mapping.ts";
import type { LlmProtocol, ProtocolContext } from "./protocol.ts";
import { createLlmProtocolRegistry, resolveProtocolId, type LlmProtocolRegistry } from "./protocol.ts";
import { openaiProtocol } from "./openai-protocol.ts";
import { hotdogFetch, readCappedBody } from "@utils/fetch.ts";

/** Cap on how much of an error response body is READ. Stops hostile or broken endpoints from materializing multi-gigabyte error pages into memory. */
const MAX_ERROR_BODY_CHARS = 200_000;

/**
 * Cap on how much of the (already read-capped) body is QUOTED in the
 * LlmError message. The message fans out to the sink, the logs, and every
 * retry line, so it must stay small even when the body is legitimately
 * large: a broken endpoint returning a full HTML page should not yell
 * 200KB into the UI. Bodies past this cap are quoted up to here and marked
 * "[truncated]".
 */
const MAX_ERROR_BODY_QUOTE_CHARS = 2_000;

import { ModelConfig, ProviderDef } from "../config/providers.ts";

export interface LlmClientOptions {
  baseUrl?: string | null;
  apiKey?: string | null;
  sessionId?: string;
  loud?: boolean;
  providers?: ProviderDef[];
  markerMangler?: MarkerMangler | null;
  /** Global wireFormat default (core config); provider/model entries override. */
  wireFormat?: string | null;
  /**
   * WireFormat registry. Defaults to an EMPTY registry: core ships no shape,
   * so a client with no registry (and no `wireFormat` name) can still talk --
   * it just cannot render a tool result (see serialize.ts).
   */
  wireFormatRegistry?: WireFormatRegistry | null;
  /** Global RoleMapping default (core config); provider/model entries override. */
  roleMapping?: string | null;
  /**
   * RoleMapping registry. Defaults to an EMPTY registry: core ships no
   * convention, so a client without one cannot serialize messages at all
   * (every message has a role -- see serialize.ts).
   */
  roleMappingRegistry?: RoleMappingRegistry | null;
  /** LlmProtocol registry (defaults to a registry with the openai protocol). */
  llmProtocolRegistry?: LlmProtocolRegistry | null;
  /** Base delay in ms before first retry (default: 1000). Useful for fast tests. */
  retryBaseDelayMs?: number;
  /**
   * Content-filter callback over the built request body (channel
   * "model.request"). Optional: bare clients stay identity.
   */
  contentFilter?: (channel: string, value: unknown, meta?: Record<string, unknown>) => unknown;
}

export interface LlmClientRequiredOptions {
  chatTimeoutSecs: number;
  /** Health-check (ping) timeout in seconds; resolved from core config (healthCheckTimeout). */
  healthCheckTimeoutSecs: number;
  /**
   * SSE inactivity watchdog, in seconds (<= 0 disables); resolved from core
   * config (streamIdleTimeout); see _withIdleWatchdog.
   */
  streamIdleTimeoutSecs: number;
  /** Retries after the initial attempt (total attempts = 1 + maxRetries). */
  maxRetries: number;
}

/**
 * Stream events carry RAW wire content: text fields are not mangler-
 * unescaped (an alias can straddle two deltas, so per-chunk unescaping would
 * fossilize it). Consumers unescape once on the assembled string with the
 * session mangler -- see StreamProcessor.process.
 */
export type StreamEvent =
  | { type: "content"; content: string }
  | { type: "reasoning"; content: string }
  | { type: "toolName"; index: number; name: string; toolCallId: string }
  | { type: "toolArgument"; index: number; arguments: string }
  | { type: "usage"; data: Record<string, unknown> }
  | { type: "finish"; reason: string }
  | {
      /**
       * A mid-stream failure re-issues the request from scratch (a half-read SSE body cannot be resumed).
       * Consumers discard everything accumulated from the failed attempt -- text, reasoning, tool calls,
       * usage, and replay buffers -- so only the successful stream remains.
       */
      type: "reset";
    }
  | {
      /**
       * A failed attempt is being retried: yielded BEFORE the backoff sleep, and only
       * when the retry is actually taken (the final failed attempt and a rethrown error
       * yield nothing -- the failure surfaces on its own path). The request phase yields
       * this event alone (nothing streamed yet, so no partial output to discard); the
       * stream phase yields `reset` first and then this, so display surfaces clear before
       * they see the notice explaining the clear.
       * Display-only: StreamProcessor forwards it to StreamCallbacks.onRetry and
       * accumulates nothing.
       */
      type: "retry";
      /** 1-based index of the attempt that just failed; the retry will be attempt+1. */
      attempt: number;
      /** Retries allowed after the initial attempt (total attempts = 1 + maxRetries). */
      maxRetries: number;
      /**
       * The delay actually slept before the retry -- the Retry-After-honoring value from
       * resolveRetryDelayMs, not the exponential ladder constant.
       */
      delayMs: number;
      /**
       * The failure's display text (formatError). UNTRUSTED provider content: renderers
       * must follow the spoof-safe discipline and one-line truncation
       * (see retryNoticeText in agent.ts).
       */
      reason: string;
    };


function createDefaultProtocolRegistry(): LlmProtocolRegistry {
  const reg = createLlmProtocolRegistry();
  reg.register(openaiProtocol);
  return reg;
}

/** djb2 over a string, hex-encoded. Prefix-cache observability only -- see #observePrefix. */
function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

type PrefixHashes = { prompt: string; tools: string; markers: string };

// sessionId -> last-seen prefix hashes. Same shape as the per-session maps in
// the extension files (e.g. tool-call-repair's repairsUsed). This file has no
// SESSION_END hook, so entries are not reclaimed here.
const lastPrefixHashes = new Map<string, PrefixHashes>();

const PREFIX_COMPONENTS = ["prompt", "tools", "markers"] as const;

export class LlmClient {
  baseUrl: string | null;
  apiKey: string | null;
  sessionId: string;
  loud: boolean;
  chatTimeoutSecs: number;
  healthCheckTimeoutSecs: number;
  streamIdleTimeoutSecs: number;
  maxRetries: number;
  providers: ProviderDef[];
  defaultWireFormat?: string;
  defaultRoleMapping?: string;
  retryBaseDelayMs?: number;
  #wireFormatRegistry: WireFormatRegistry;
  #roleMappingRegistry: RoleMappingRegistry;
  #protocolRegistry: LlmProtocolRegistry;
  #mangler: MarkerMangler | null;
  #contentFilter?: (channel: string, value: unknown, meta?: Record<string, unknown>) => unknown;

  constructor(options: LlmClientOptions & LlmClientRequiredOptions) {
    this.baseUrl = options.baseUrl || null;
    this.apiKey = options.apiKey || null;
    this.sessionId = options.sessionId || "";
    this.loud = options.loud || false;
    this.chatTimeoutSecs = options.chatTimeoutSecs;
    this.healthCheckTimeoutSecs = options.healthCheckTimeoutSecs;
    this.streamIdleTimeoutSecs = options.streamIdleTimeoutSecs;
    this.maxRetries = options.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.providers = options.providers || [];
    this.defaultWireFormat = options.wireFormat || undefined;
    // No built-in shapes are registered here: core ships no WireFormat, so an
    // unset registry simply means tool results cannot be rendered.
    this.#wireFormatRegistry = options.wireFormatRegistry ?? createWireFormatRegistry();
    this.defaultRoleMapping = options.roleMapping || undefined;
    this.#roleMappingRegistry = options.roleMappingRegistry ?? createRoleMappingRegistry();
    this.#protocolRegistry = options.llmProtocolRegistry ?? createDefaultProtocolRegistry();
    this.#mangler = options.markerMangler !== undefined ? options.markerMangler : new MarkerMangler();
    this.#contentFilter = options.contentFilter;
  }

  get markerMangler(): MarkerMangler | null {
    return this.#mangler;
  }

  /**
   * Tolerant resolution for compaction and the mangler union: `null` when no name is configured or nothing registered.
   * The REQUEST path is stricter (#requestWireFormat): a configured-but-unregistered name is a config error there.
   * With nothing configured, requests carrying no wrapper part are unaffected;
   * one that does throws at the wire boundary rather than inventing a shape.
   */
  resolveWireFormat(modelConfig: ModelConfig): WireFormat | null {
    const id = resolveWireFormatId(modelConfig, this.providers, this.defaultWireFormat);
    return id === undefined ? null : (this.#wireFormatRegistry.get(id) ?? null);
  }

  /**
   * The RoleMapping resolved for a model (model -> provider -> global chain),
   * or `null` when unset/unregistered -- serialization then fails loudly at
   * the boundary rather than guessing where harness text should ride. The
   * request path is stricter (#requestRoleMapping).
   */
  resolveRoleMapping(modelConfig: ModelConfig): RoleMapping | null {
    const id = resolveRoleMappingId(modelConfig, this.providers, this.defaultRoleMapping);
    return id === undefined ? null : (this.#roleMappingRegistry.get(id) ?? null);
  }

  /**
   * WireFormat resolved FOR A REQUEST: a configured-but-unregistered name is
   * a `config` error HERE (mirrors protocolFor), so it must not sail through
   * on requests that carry no wrapper part -- the boundary's "No wire format
   * is active" message would otherwise blame the config for a mistake it
   * cannot see. Nothing configured stays null.
   */
  #requestWireFormat(modelConfig: ModelConfig): WireFormat | null {
    const id = resolveWireFormatId(modelConfig, this.providers, this.defaultWireFormat);
    if (id === undefined) return null;
    const format = this.#wireFormatRegistry.get(id);
    if (!format) {
      throw new LlmError(`Unknown wire format "${id}"`, "config");
    }
    return format;
  }

  /** RoleMapping resolved FOR A REQUEST; strict like #requestWireFormat. */
  #requestRoleMapping(modelConfig: ModelConfig): RoleMapping | null {
    const id = resolveRoleMappingId(modelConfig, this.providers, this.defaultRoleMapping);
    if (id === undefined) return null;
    const mapping = this.#roleMappingRegistry.get(id);
    if (!mapping) {
      throw new LlmError(`Unknown role mapping "${id}"`, "config");
    }
    return mapping;
  }

  /** Marker names for the model's WireFormat (mangler union); [] when unresolved. */
  wireFormatMarkers(modelConfig: ModelConfig): string[] {
    return this.resolveWireFormat(modelConfig)?.markers ?? [];
  }

  /** Resolve the LlmProtocol for a model (model -> provider -> default chain). */
  protocolFor(modelConfig: ModelConfig): LlmProtocol {
    const id = resolveProtocolId(modelConfig, this.providers);
    const protocol = this.#protocolRegistry.get(id);
    if (!protocol) {
      throw new LlmError(`Unknown LLM protocol "${id}"`, "config");
    }
    return protocol;
  }

  #buildProtocolContext(modelConfig: ModelConfig): ProtocolContext {
    let url = this.baseUrl || "";
    let apiKey = this.apiKey;
    try {
      const settings = this.resolveProviderSettings(modelConfig.name);
      url = settings.url;
      apiKey = settings.apiKey;
    } catch {
      // No URL configured yet; the protocol can still build the body.
    }
    return {
      mangler: this.#mangler,
      // Resolved once per request: the serializer needs it to shape
      // tool-result parts (and only when a message actually carries one).
      // Strict: a configured-but-unregistered name throws here, not later.
      wireFormat: this.#requestWireFormat(modelConfig),
      roleMapping: this.#requestRoleMapping(modelConfig),
      baseUrl: url,
      apiKey,
      sessionId: this.sessionId,
    };
  }

  /**
   * Grow the mangler's protected set for a model: active WireFormat markers +
   * controlTokens. Existing aliases stay stable (addPrefixes only adds new
   * prefixes), so context stored raw stays valid across model switches.
   */
  ensureManglerCovers(modelConfig: ModelConfig): void {
    if (!this.#mangler) return;
    const tokens = [
      ...this.wireFormatMarkers(modelConfig),
      ...(modelConfig.controlTokens || []),
    ];
    this.#mangler.addPrefixes(tokens);
  }

  resolveProviderSettings(modelName: string): {
    url: string;
    apiKey: string | null;
    /** Name of the provider block that supplied the URL, when one matched. */
    provider: string | null;
  } {
    const providerName = modelName.split("/")[0];
    const provider = this.providers.find((p) => p.name === providerName);
    let url: string | null;
    let apiKey: string | null;
    if (provider) {
      url = provider.url || this.baseUrl;
      apiKey = provider.apiKey || this.apiKey;
    } else {
      url = this.baseUrl;
      apiKey = this.apiKey;
    }
    if (!url) {
      throw new LlmError(
        "No AI URL configured. Set one via:\n" +
          "  --ai-url <url>              (CLI flag)\n" +
          "  HOTDOG_AI_URL=<url>         (env var)\n" +
          "  aiUrl in ./config/defaults.json\n" +
          "  or provider.url in your config.",
        "config",
      );
    }
    return { url, apiKey, provider: provider?.name ?? null };
  }

  /** Health-check the LLM provider for the model (or the default). */
  async ping(modelName?: string): Promise<void> {
    let healthUrl = "";
    let provider: string | null = null;
    try {
      const { url, provider: matched } = modelName
        ? this.resolveProviderSettings(modelName)
        : { url: this.baseUrl ?? "", provider: null };
      provider = matched;
      healthUrl = url.replace(/\/+$/, "") + "/health";
      const resp = await hotdogFetch(healthUrl, undefined, this.healthCheckTimeoutSecs * 1000);
      if (resp.ok) return;
      throw LlmError.Api(`HTTP ${resp.status}`, resp.status);
    } catch (e: unknown) {
      if (e instanceof LlmError) throw e;
      const at = healthUrl
        ? ` [endpoint: ${LlmClient.redactEndpoint(healthUrl)}${provider ? ` from provider "${provider}"` : ""}]`
        : "";
      if (LlmClient.isAbortError(e))
        throw LlmError.Timeout(`health check timed out after ${this.healthCheckTimeoutSecs}s${at}`);
      throw LlmError.Http(`${(e as Error).message}${at}`);
    }
  }

  buildChatRequest(
    messages: Message[],
    modelConfig: ModelConfig,
    tools: Array<ToolDef> | null | undefined,
    stream: boolean = true,
  ): Record<string, unknown> {
    return this.#buildRequest(messages, modelConfig, tools || null, stream, this.sessionId).body;
  }

  /**
   * Prefix-cache observability: hash the three prefix components (system
   * prompt text, serialized tool defs, the mangler's protected marker set --
   * final after ensureManglerCovers) and log one info line per component that
   * moved since this session's last request. Measurement only: nothing is
   * retried, invalidated, or gated on it.
   */
  #observePrefix(messages: Message[], tools: Array<ToolDef> | null, sessionId: string): void {
    const systemMsg = messages.find((m) => m.role === "system");
    const next: PrefixHashes = {
      prompt: djb2(systemMsg ? contentToText(systemMsg.content) : ""),
      tools: djb2(JSON.stringify(tools ?? [])),
      markers: djb2(this.#mangler?.protectedPrefixes?.().slice().sort().join(",") ?? ""),
    };
    const prev = lastPrefixHashes.get(sessionId);
    if (prev) {
      for (const component of PREFIX_COMPONENTS) {
        if (prev[component] !== next[component]) {
          logger.info(
            `[prefix-cache] session ${sessionId}: ${component} moved ${prev[component]} -> ${next[component]}`,
            { sessionId, component, oldHash: prev[component], newHash: next[component] },
          );
        }
      }
    }
    lastPrefixHashes.set(sessionId, next);
  }

  /** Build the protocol request (path + body) for a model. */
  #buildRequest(
    messages: Message[],
    modelConfig: ModelConfig,
    tools: Array<ToolDef> | null,
    stream: boolean,
    sessionId: string,
  ): { path: string; body: Record<string, unknown> } {
    this.ensureManglerCovers(modelConfig);
    this.#observePrefix(messages, tools, sessionId);
    const protocol = this.protocolFor(modelConfig);
    const ctx = this.#buildProtocolContext(modelConfig);
    const { path, body } = protocol.buildRequest(messages, modelConfig, tools, stream, ctx);
    const filtered = this.#contentFilter
      ? this.#contentFilter("model.request", body, {
          protocolId: protocol.id,
          modelName: modelConfig.name,
          sessionId,
        })
      : body;
    return { path, body: filtered as Record<string, unknown> };
  }

  async *chatStreamCancellable(
    messages: Message[],
    modelConfig: ModelConfig,
    tools: Array<ToolDef> = [],
    cancelToken: AbortSignal | null = null,
    sessionId?: string,
  ): AsyncGenerator<StreamEvent> {
    const effectiveSessionId = sessionId || this.sessionId;
    const { path, body: request } = this.#buildRequest(
      messages,
      modelConfig,
      tools,
      true,
      effectiveSessionId,
    );
    const { url, apiKey, provider } = this.resolveProviderSettings(modelConfig.name);
    // Names the endpoint in network failures. A provider block supplies the URL
    // for any model whose prefix matches its name, outranking --ai-url, so a
    // bare "Unable to connect." leaves the user checking the wrong server.
    const endpoint = `${LlmClient.redactEndpoint(url)}${path}${provider ? ` from provider "${provider}"` : ""}`;

    const abortController = new AbortController();
    let removeCancelListener: (() => void) | null = null;

    if (cancelToken) {
      if (cancelToken.aborted) {
        abortController.abort();
      } else {
        const onAbort = () => abortController.abort();
        cancelToken.addEventListener("abort", onAbort, { once: true });
        removeCancelListener = () => cancelToken.removeEventListener("abort", onAbort);
      }
    }

    // Retry unit = request PLUS full stream consumption: a half-read SSE body cannot be resumed,
    // so a mid-stream failure (reset, chunked abort, stall) re-issues the whole request.
    // (Retry stays idempotent for the agent: the assistant message is only added after the FULL stream is assembled.)
    //
    // The chat timeout is per-attempt via hotdogFetch's AbortSignal.timeout, NOT by aborting the shared controller --
    // which is exclusively for user cancellation. Aborting it mid-retry would poison the next attempt.
    let response: Response | null = null;
    let delayMs = this.retryBaseDelayMs ?? 1000;
    // Per-attempt teardown controller + its user-cancel forwarder,
    // hoisted so the generator's finally can abort whatever attempt is in flight.
    let attemptController: AbortController | null = null;
    let removeAttemptForwarder: (() => void) | null = null;

    try {
      // Unbounded loop: every exit path is an explicit return/throw.
      for (let attempt = 1; ; attempt++) {
        if (abortController.signal.aborted) {
          throw LlmError.Cancelled("request was cancelled");
        }
        removeAttemptForwarder?.();

        // A stalled attempt can't be torn down via response.body.cancel(): with
        // a pending read the body is locked and cancel() rejects
        // ("Cannot cancel a locked ReadableStream"). The socket stays open, the
        // backend keeps generating into the void, and the retry's new request
        // would OVERLAP the ghost on the same session. An attempt-scoped fetch
        // abort tears the connection down regardless; it stays separate from
        // the shared controller so a torn-down attempt never poisons the next.
        attemptController = new AbortController();
        const onUserAbort = () => attemptController?.abort();
        abortController.signal.addEventListener("abort", onUserAbort, { once: true });
        removeAttemptForwarder = () =>
          abortController.signal.removeEventListener("abort", onUserAbort);

        try {
          response = await this._doRequest(
            url,
            apiKey,
            request,
            attemptController.signal,
            modelConfig,
            path,
            effectiveSessionId,
            this.chatTimeoutSecs * 1000,
            endpoint,
          );
        } catch (e: unknown) {
          if (!shouldRetryLlmError(e, attempt, this.maxRetries)) throw e;
          // Server Retry-After wins over the backoff when present; the ladder
          // keeps advancing (the sleep is capped in resolveRetryDelayMs).
          const waitMs = resolveRetryDelayMs(e, delayMs);
          // The notice lands before the sleep: a backoff that prints nothing reads as a
          // hang. No reset here -- a request-phase failure streamed nothing, so there is
          // no partial output for consumers to discard.
          yield {
            type: "retry",
            attempt,
            maxRetries: this.maxRetries,
            delayMs: waitMs,
            reason: formatError(e),
          };
          await sleep(waitMs, abortController.signal);
          delayMs *= 2;
          continue;
        }

        try {
          yield* this._withIdleWatchdog(
            this._processSSE(response, modelConfig, url, apiKey, effectiveSessionId),
            this.streamIdleTimeoutSecs * 1000,
          );
          return; // stream consumed to completion: success
        } catch (e: unknown) {
          // Abort the attempt's socket first (body.cancel() can't reach it here -- locked by the SSE reader, see above),
          // then classify the failure the same way the request phase does (see classifyStreamError).
          response = null;
          attemptController.abort();
          const err = LlmClient.classifyStreamError(
            e,
            abortController.signal,
            this.chatTimeoutSecs * 1000,
            endpoint,
          );
          if (!shouldRetryLlmError(err, attempt, this.maxRetries)) throw err;

          // A retry re-issues from scratch, so consumers discard the failed attempt's partial output
          // (and replay buffers) before the new stream's events arrive.
          yield { type: "reset" };

          // Notice AFTER the reset and BEFORE the sleep: a surface that clears on reset
          // provably does so before it renders the line that explains the clear (the
          // StreamCallbacks.onRetry ordering contract).
          const waitMs = resolveRetryDelayMs(err, delayMs);
          yield {
            type: "retry",
            attempt,
            maxRetries: this.maxRetries,
            delayMs: waitMs,
            reason: formatError(err),
          };
          await sleep(waitMs, abortController.signal);
          delayMs *= 2;
        }
      }
    } finally {
      // Release the connection if the consumer abandons the stream mid-way (cancellation, early return):
      // abort the in-flight attempt, then cancel any already-drained body.
      attemptController?.abort();
      response?.body?.cancel().catch(() => {});
      removeAttemptForwarder?.();
      removeCancelListener?.();
    }
  }

  /**
   * Bun rejects an aborted fetch (or a mid-stream body read) with the
   * aborting signal's reason: `TimeoutError` (DOMException) for
   * `AbortSignal.timeout()` and `AbortError` (DOMException) for a manual
   * `controller.abort()`.
   */
  static isAbortError(e: unknown): boolean {
    return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
  }

  /**
   * Classify a raw failure from fetch or reading the response body (reset, terminated, stall).
   * The shared signal aborting means USER cancellation is not retried; an aborted read is
   * the per-attempt timeout (retryable), any other failure is a transient network error (retryable).
   * LlmErrors pass through so their own type/status decide retryability.
   *
   * `endpoint` names the URL a failure happened against; provider blocks
   * outrank `--ai-url`, so a bare "Unable to connect." isn't a dead end.
   */
  /**
   * URL for error text: query dropped, userinfo stripped, so a credential in
   * either place never lands in console output or session logs.
   */
  static redactEndpoint(url: string): string {
    return url.replace(/[?#].*$/, "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
  }

  static classifyStreamError(
    e: unknown,
    signal: AbortSignal | null,
    timeoutMs: number | null | undefined,
    endpoint?: string | null,
  ): LlmError {
    if (e instanceof LlmError) return e;
    const at = endpoint ? ` [endpoint: ${endpoint}]` : "";
    if (LlmClient.isAbortError(e)) {
      if (signal?.aborted) {
        return LlmError.Cancelled("request was cancelled");
      }
      if (timeoutMs != null) {
        return LlmError.Timeout(`Chat request timed out after ${Math.round(timeoutMs / 1000)}s${at}`);
      }
      return LlmError.Cancelled("request was aborted");
    }
    // Network failures (ECONNREFUSED, DNS, TLS, reset mid-body) are transient.
    const msg = e instanceof Error ? e.message : String(e);
    return LlmError.Http(`${msg}${at}`);
  }

  async _doRequest(
    url: string,
    apiKey: string | null,
    request: Record<string, unknown>,
    signal: AbortSignal | null,
    modelConfig: ModelConfig,
    path: string,
    sessionId?: string,
    timeoutMs?: number | null,
    endpoint?: string | null,
  ): Promise<Response> {
    // The protocol owns both the path (from buildRequest) and the headers;
    // the ctx carries the *resolved* url/apiKey (provider-level overrides
    // applied) so buildHeaders authenticates with the right key.
    const effectiveSessionId = sessionId || this.sessionId;
    const protocol = this.protocolFor(modelConfig);
    const ctx: ProtocolContext = {
      mangler: this.#mangler,
      // Headers only: no message content is serialized, so no wire seams.
      wireFormat: null,
      roleMapping: null,
      baseUrl: url,
      apiKey,
      sessionId: effectiveSessionId || "",
    };
    const headers = protocol.buildHeaders(ctx);

    let resp: Response;
    try {
      resp = await hotdogFetch(
        `${url.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(request),
          signal,
        },
        timeoutMs ?? undefined,
      );
    } catch (e: unknown) {
      // Translate raw fetch failures into LlmError so the retry logic
      // classifies them: http/timeout are transient and retried, cancelled
      // is rethrown immediately.
      throw LlmClient.classifyStreamError(e, signal, timeoutMs, endpoint);
    }

    if (!resp.ok) {
      const { text: body, truncated } = await readCappedBody(resp, MAX_ERROR_BODY_CHARS);
      // Quote only a head slice; the full body (up to the read cap) never
      // belongs in a message that fans out to UI/logs/retries.
      const quote =
        body.length > MAX_ERROR_BODY_QUOTE_CHARS
          ? body.slice(0, MAX_ERROR_BODY_QUOTE_CHARS)
          : body;
      const truncNote =
        truncated || body.length > MAX_ERROR_BODY_QUOTE_CHARS ? " [truncated]" : "";
      const err = LlmError.Api(`HTTP ${resp.status} (body: ${quote}${truncNote})`, resp.status);
      // when quota-exhausted, the retry layer must not treat as transient.
      if (hasQuotaSignal(resp.status, body)) err.quotaExhausted = true;
      // Carry a server Retry-After hint (429/503) to the retry scheduler.
      // The `?.` guards cover test doubles that stub the Response without
      // headers.
      const retryAfterMs = parseRetryAfterMs(
        resp.headers?.get?.("retry-after") ?? null,
      );
      if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
      throw err;
    }
    return resp;
  }

  /**
   * SSE inactivity watchdog. A wedged local backend (llama.cpp/vLLM/Ollama) can hold a 200 with a silent body;
   * without this the failure only surfaces when the per-attempt chat timeout (600s) finally fires.
   * No StreamEvent for `idleMs` aborts the attempt with a retryable timeout LlmError, which the
   * caller's stream-error path turns into the usual reset-and-reissue. `<= 0` disables.
   * One idle knob suffices: hotdogFetch's AbortSignal.timeout spans body reads, so a drip-fed stream still dies at the chat timeout.
   */
  async *_withIdleWatchdog(
    source: AsyncGenerator<StreamEvent>,
    idleMs: number,
  ): AsyncGenerator<StreamEvent> {
    if (!(idleMs > 0)) {
      yield* source;
      return;
    }
    const it = source[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = it.next();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const idle = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                LlmError.Timeout(
                  `No stream data for ${Math.round(idleMs / 1000)}s; aborting stalled response stream`,
                ),
              ),
            idleMs,
          );
        });
        let step: IteratorResult<StreamEvent>;
        try {
          step = await Promise.race([next, idle]);
        } catch (e) {
          // The orphaned next() settles when the caller cancels the body;
          // swallow it so it is never an unhandled rejection.
          next.catch(() => {});
          throw e;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (step.done) return;
        yield step.value;
      }
    } finally {
      // Consumer abandoned the stream early (cancel, throw): release upstream.
      it.return?.(undefined).catch(() => {});
    }
  }

  async *_processSSE(
    response: Response,
    modelConfig: ModelConfig,
    url: string,
    apiKey: string | null,
    sessionId: string,
  ): AsyncGenerator<StreamEvent> {
    const protocol = this.protocolFor(modelConfig);
    // Same resolved provider context as _doRequest: a protocol that reads
    // ctx.baseUrl or ctx.apiKey while streaming must see the provider-
    // resolved values, not the raw client-level fallbacks.
    const ctx: ProtocolContext = {
      mangler: this.#mangler,
      // Stream parsing only: no message content is serialized here.
      wireFormat: null,
      roleMapping: null,
      baseUrl: url,
      apiKey,
      sessionId,
    };
    yield* protocol.parseStream(response, ctx);
  }

}
