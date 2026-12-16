// Hook system.
// notifyHooks() fires all handlers (async ones run in parallel) settles once every handler has settled.
// runHookPipeline() runs handlers sequentially; whatever a handler returns is adopted into the payload (see adoptIntoPayload),
// so the payload is the single thing later handlers and the caller read.

import { formatError } from "./error.ts";
import { logger } from "@utils/logger.ts";
import { isPromise } from "@utils/promise.ts";
import type { Message } from "./context/message.ts";
import type { ImageAttachment } from "./context/message.ts";
import type { ModelConfig } from "./config/providers.ts";
import type { ToolDef } from "./extensions/tool-registry.ts";

/**
 * GateAction is a TOOL_CALL pipeline handler's verdict. Composition law
 * (enforced by the executor's shouldStop, see docs/hook-lifecycle.md):
 * `block` and `handled` are TERMINAL -- the pipeline stops at the first one,
 * so a later handler's `continue` cannot disarm an earlier verdict.
 * `continue` adopts a no-op; returning `undefined` (nothing) is the
 * no-opinion form that leaves the payload entirely alone.
 */
export type GateAction =
  | { action: "continue" }
  | { action: "modify"; input?: string; result?: unknown }
  | { action: "block"; result: unknown }
  | { action: "handled"; result?: unknown };

/** CONTEXT hook: a returned `messages` replaces the payload's array for the
 * rest of the chain and for the caller. */
export type ContextHookResult = { messages: Message[] };

export type ProviderRequestHookResult = {
  messages?: Message[];
  modelConfig?: ModelConfig;
  toolDefs?: ToolDef[];
};

export type ToolResultHookResult = { result: unknown };

/**
 * A `provider:response` handler's verdict that the response's tool calls must
 * not execute (e.g. tool-call-repair refusing a length-truncated response).
 * Core owns the mechanism: every call is paired with a tool result carrying
 * `reason` (nothing runs), `trailingNotice` is persisted after those results
 * as a harness system-notice, and the loop continues. Which responses get
 * refused, and what the model is told, is the handler's policy.
 */
export type ToolCallRefusal = { reason: string; trailingNotice?: string };

/**
 * Result of an INPUT hook. `transform` REPLACES the queued content; it may
 * be plain text or structured content parts (e.g. wrapper parts from
 * file-attachment). For structured results the trust marking is the hook's
 * responsibility: the parts ride the message as-is (a `text` part in a
 * user-sourced message is mangled at the wire; an `untrusted` part is
 * always; wrapper parts render per their type's spec).
 */
export type InputHookResult =
  | { action: "continue" }
  | { action: "transform"; content: string | Array<Record<string, unknown>>; images?: ImageAttachment[] }
  | { action: "handled" };

export type SystemPromptChunk = {
  name: string;
  priority: number;
  content: string;
};

function _summarizeResult(value: unknown): string {
  if (value == null) return "null";
  if (value instanceof Error) return `Error: ${value.message}`;
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `Array(${value.length})`;
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  // Show action field first if present (common for gate hooks)
  if ("action" in value) {
    const action = JSON.stringify((value as Record<string, unknown>).action);
    const extra = keys.filter((k) => k !== "action");
    if (extra.length === 0) return `{ action: ${action} }`;
    return `{ action: ${action}, ${extra.join(", ")} }`;
  }
  if (keys.length <= 3) return `{ ${keys.join(", ")} }`;
  return `{ ${keys.slice(0, 3).join(", ")}, +${keys.length - 3} }`;
}

import type { HookPayloads } from "./extensions/types.ts";

export interface HookHandlerEntry {
  id: number;
  handler: HookHandlerAny;
  source: string | undefined;
  priority: number;
}

// Handler data is typed by hook name where known, `unknown` otherwise.
export type HookHandler<H extends string> = (
  data: H extends keyof HookPayloads ? HookPayloads[H] : unknown,
) => void | Promise<void> | unknown;

export type HookHandlerAny = (data: unknown) => void | Promise<void> | unknown;

export interface HookPipelineOptions {
  shouldStop?: (result: unknown) => boolean;
  /**
   * Default (false): a throwing handler is logged and the pipeline
   * continues with the next handler. Set true for gate pipelines
   * (e.g., TOOL_CALL): the error is rethrown after logging, so a failed
   * veto is never silently treated as a pass (fail closed).
   */
  failOnError?: boolean;
}

export interface HookPipelineResult<R = unknown, D = unknown> {
  /** Every handler's return in order (used by chunk pipelines and tracing). */
  results: Array<{ result: R; source: string | null }>;
  stopped: boolean;
  /** The payload with every adopted field — the pipeline's actual output. */
  data: D;
}

/**
 * A pipeline handler's return value is a partial patch of the payload: each defined
 * own field is written onto it, so later handlers see the transformation.
 * Nothing returned, or a field left undefined, leaves the payload alone.
 *
 * One rule for every pipeline: `{ messages }` on `context` replaces the array
 * exactly as `{ modelConfig }` on `provider:request` replaces the model, and
 * the two no longer clobber each other the way a last-whole-object-wins read
 * did. Arrays are NOT patches — `Object.assign` would smear indices onto the
 * payload — so a bare array (or any non-object) return is ignored.
 */
function adoptIntoPayload(data: unknown, patch: unknown): void {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const target = data as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) target[key] = value;
  }
}

export interface HookTraceOptions {
  enabled?: boolean;
  enabledHooks?: string[];
  disabledSources?: string[];
}

export class HookSystem {
  #hooks: Map<string, HookHandlerEntry[]>;
  #trace: boolean | HookTraceOptions;
  #handlerCounter: number;

  constructor() {
    this.#hooks = new Map();
    this.#trace = false;
    this.#handlerCounter = 0;
  }

  // Returns a removal function.
  on<H extends string>(
    hookName: H,
    handler: HookHandler<H>,
    sourceOrOptions?: string | { source?: string; priority?: number },
  ): () => void {
    let source: string | undefined;
    let priority = 0;

    if (typeof sourceOrOptions === "string") {
      source = sourceOrOptions;
    } else if (sourceOrOptions && typeof sourceOrOptions === "object") {
      source = sourceOrOptions.source;
      priority = sourceOrOptions.priority ?? 0;
    }

    // A name core never fires is almost always a typo, and the handler
    // would be dead code. Warn, don't refuse: extensions may define their
    // own cross-extension hooks that another extension fires by name (and
    // tests register arbitrary names).
    if (!KNOWN_HOOK_NAMES.has(hookName)) {
      const who = source ? `"${source}" ` : "";
      logger.warn(
        `[hooks] ${who}registered a handler for unknown hook "${hookName}" — core will not fire it (typo?); ` +
          `it only runs if a caller notifies that exact name`,
      );
    }

    if (!this.#hooks.has(hookName)) this.#hooks.set(hookName, []);
    const handlers = this.#hooks.get(hookName)!;
    const id = ++this.#handlerCounter;
    handlers.push({ id, handler: handler as HookHandlerAny, source, priority });

    // Priority descending; Array.prototype.sort is stable, so ties keep insertion order.
    handlers.sort((a, b) => b.priority - a.priority);

    return () => {
      const idx = handlers.findIndex((h) => h.id === id);
      if (idx !== -1) {
        handlers.splice(idx, 1);
      }
    };
  }

  // Remove a handler by function reference. Returns true if found.
  off(hookName: string, handler: HookHandlerAny): boolean {
    const handlers = this.#hooks.get(hookName);
    if (!handlers) return false;
    const idx = handlers.findIndex((h) => h.handler === handler);
    if (idx !== -1) {
      handlers.splice(idx, 1);
      return true;
    }
    return false;
  }

  // handlers are started immediately in registration order. sync handlers run synchronously in order, async handlers run in PARALLEL.
  // returned promise resolves once every handler has settled, so `await notifyHooks(...)` gives a deterministic point where
  // side effects are complete (e.g. tool executor awaits AGENT_TOOL_CONTEXT so mounts are in place before the TOOL_CALL gate).
  async notifyHooks<H extends string>(
    hookName: H,
    data: H extends keyof HookPayloads ? HookPayloads[H] : unknown,
  ): Promise<void> {
    const handlers = this.#hooks.get(hookName) || [];
    if (handlers.length > 0) stampDispatch(data);
    const settled: Array<Promise<void>> = [];

    for (let i = 0; i < handlers.length; i++) {
      const entry = handlers[i];
      if (!entry) continue;

      const t0 = this._shouldTrace(hookName) ? Date.now() : 0;
      try {
        const result = entry.handler(data);

        if (isPromise(result)) {
          settled.push(
            (result as Promise<unknown>).then(
              () => this._logTrace(hookName, i, handlers.length, entry, t0),
              (e: unknown) => {
                this._logTrace(hookName, i, handlers.length, entry, t0, " — error");
                logger.error(`[hook:${hookName}] ${formatError(e)}`);
              },
            ),
          );
        } else {
          this._logTrace(hookName, i, handlers.length, entry, t0);
        }
      } catch (e) {
        this._logTrace(hookName, i, handlers.length, entry, t0, " — error");
        logger.error(`[hook:${hookName}] ${formatError(e)}`);
      }
    }

    await Promise.all(settled);
  }

  // Sequential pipeline: each handler sees prior transformation; returns every handler's result and the payload.
  async runHookPipeline<R = unknown, H extends string = keyof HookPayloads>(
    hookName: H,
    data: H extends keyof HookPayloads ? HookPayloads[H] : unknown,
    opts: HookPipelineOptions = {},
  ): Promise<HookPipelineResult<R, typeof data>> {
    const handlers = this.#hooks.get(hookName) || [];
    if (handlers.length > 0) stampDispatch(data);
    const results: Array<{ result: R; source: string | null }> = [];
    let stopped = false;

    for (let i = 0; i < handlers.length; i++) {
      const entry = handlers[i];
      if (!entry) continue;
      const doTrace = this._shouldTrace(hookName);
      const t0 = doTrace ? Date.now() : 0;
      try {
        const result = entry.handler(data);
        const resolved = (isPromise(result) ? await result : result) as R;
        if (resolved !== undefined) {
          results.push({ result: resolved, source: entry.source || null });
          adoptIntoPayload(data, resolved);
        }
        // action (which summarizes the result) is only built when tracing is
        // on — pipelines run on every tool call and the hot path stays lean.
        const action = doTrace
          ? resolved !== undefined
            ? ` returned ${_summarizeResult(resolved)}`
            : " no return"
          : "";
        this._logTrace(hookName, i, handlers.length, entry, t0, action);
        if (opts.shouldStop && resolved && typeof resolved === "object" && opts.shouldStop(resolved)) {
          stopped = true;
          if (doTrace && !this._isTraceDisabled(entry.source)) {
            logger.debug(
              `[hook:trace] ${hookName} — stopped at handler ${i + 1}/${handlers.length}`,
            );
          }
          break;
        }
      } catch (e) {
        this._logTrace(hookName, i, handlers.length, entry, t0, " — error");
        logger.error(`[hook:${hookName}] ${formatError(e)}`);
        if (opts.failOnError) throw e;
      }
    }
    return { results, stopped, data };
  }

  /**
   * Synchronous sequential pipeline. Same priority order and patch adoption
   * as runHookPipeline, but handlers must be synchronous: a returned Promise
   * throws. Fail closed by default: the first handler error throws out of the
   * chain; pass failOnError: false to log and continue instead.
   */
  runHookPipelineSync<R = unknown, H extends string = keyof HookPayloads>(
    hookName: H,
    data: H extends keyof HookPayloads ? HookPayloads[H] : unknown,
    opts: HookPipelineOptions = {},
  ): HookPipelineResult<R, typeof data> {
    const handlers = this.#hooks.get(hookName) || [];
    if (handlers.length > 0) stampDispatch(data);
    const results: Array<{ result: R; source: string | null }> = [];
    let stopped = false;

    for (let i = 0; i < handlers.length; i++) {
      const entry = handlers[i];
      if (!entry) continue;
      const doTrace = this._shouldTrace(hookName);
      const t0 = doTrace ? Date.now() : 0;
      let result: unknown;
      try {
        result = entry.handler(data);
      } catch (e) {
        if (opts.failOnError !== false) throw e;
        this._logTrace(hookName, i, handlers.length, entry, t0, " — error");
        logger.error(`[hook:${hookName}] ${formatError(e)}`);
        continue;
      }
      if (isPromise(result)) {
        throw new Error(
          `[hook:${hookName}] handler returned a Promise on a synchronous pipeline (sync handlers only)`,
        );
      }
      const resolved = result as R;
      if (resolved !== undefined) {
        results.push({ result: resolved, source: entry.source || null });
        adoptIntoPayload(data, resolved);
      }
      const action = doTrace
        ? resolved !== undefined
          ? ` returned ${_summarizeResult(resolved)}`
          : " no return"
        : "";
      this._logTrace(hookName, i, handlers.length, entry, t0, action);
      if (opts.shouldStop && resolved && typeof resolved === "object" && opts.shouldStop(resolved)) {
        stopped = true;
        break;
      }
    }
    return { results, stopped, data };
  }

  // Clear one hook, or all hooks if no name given.
  clear(hookName?: string): void {
    if (hookName) {
      this.#hooks.delete(hookName);
    } else {
      this.#hooks.clear();
    }
  }

  handlerCount(hookName: string): number {
    return (this.#hooks.get(hookName) || []).length;
  }

  hookNames(): string[] {
    return Array.from(this.#hooks.keys());
  }

  get trace(): boolean | HookTraceOptions {
    return this.#trace;
  }
  set trace(value: boolean | HookTraceOptions) {
    this.#trace = value;
  }

  /** @internal Exposed for testing. */
  get hooksMap(): Map<string, HookHandlerEntry[]> {
    return this.#hooks;
  }

  // Shared trace-line emitter for notifyHooks() and runHookPipeline().
  // `startedAt` is 0 when tracing was off for this hook (nothing is logged).
  private _logTrace(
    hookName: string,
    handlerIndex: number,
    handlerCount: number,
    entry: HookHandlerEntry,
    startedAt: number,
    suffix = "",
  ): void {
    if (!this._shouldTrace(hookName) || this._isTraceDisabled(entry.source)) return;
    const ms = Date.now() - startedAt;
    const label = entry.source ? ` (${entry.source})` : "";
    logger.debug(
      `[hook:trace] ${hookName} — ${handlerIndex + 1}/${handlerCount}${label} — ${ms}ms${suffix}`,
    );
  }

  private _shouldTrace(hookName: string): boolean {
    if (hookName === "log") return false;
    if (typeof this.#trace === "boolean") {
      return this.#trace;
    }
    if (typeof this.#trace === "object" && this.#trace !== null) {
      let doTrace = this.#trace.enabled ?? false;
      if (this.#trace.enabledHooks && this.#trace.enabledHooks.length > 0) {
        doTrace = doTrace && this.#trace.enabledHooks.includes(hookName);
      }
      return doTrace;
    }
    return false;
  }

  private _isTraceDisabled(source: string | undefined): boolean {
    if (typeof this.#trace === "object" && this.#trace !== null) {
      return this.#trace.disabledSources
        ? this.#trace.disabledSources.includes(source ?? "")
        : false;
    }
    return false;
  }
}

// Standard hook names. Payload and return shapes live in HookPayloads (extensions/types.ts).
export const HOOKS = {
  SESSION_CREATE: "session:create",
  SESSION_END: "session:end",
  SESSION_SWAP: "session:swap",
  SESSION_RESTORE_ACTIVE: "session:restoreActive",
  // Fired by restoreSessionIntoAgent before replaying an explicit `-s` resume.
  // Awaited: the session-log extension fsyncs a resume_attempt record (the
  // livelock cap's counter, logged so it survives index deletion) and mirrors
  // the count into the session index.
  SESSION_RESUME_ATTEMPT: "session:resumeAttempt",

  AGENT_TOOL_CONTEXT: "agent:toolContext",

  MODEL_CHANGE: "model:change",
  // Fired when a session's active profile changes at runtime (e.g. /profile).
  // The session-log extension listens to fsync a `profile_switch` record so
  // cold-log resume can restore the session with the profile it ended on.
  PROFILE_SWITCH: "profile:switch",
  // Fired when the session's EFFECTIVE reasoning effort moves (the /reasoning
  // override, a profile pin, or the model entry under a model switch); a
  // same-value move never fires it. The session-log extension fsyncs a
  // `reasoning_change` audit record -- the row waits for confirmation.
  REASONING_CHANGE: "reasoning:change",

  MESSAGES_AFTER_LLM: "messages:afterLLM",

  TOOLS_REGISTER: "tools:register",
  TOOL_METADATA: "tool:metadata",
  TOOL_BEFORE_EXECUTE: "tool:beforeExecute",
  // Fired synchronously during extension load so services are available to downstream extensions.
  SERVICES_REGISTER: "services:register",
  TOOL_AFTER_EXECUTE: "tool:afterExecute",
  // Emitted by the loop-detect extension (not core) on each escalation level.
  LOOP_DETECTED: "loop:detected",

  CONTEXT_MESSAGE: "context:message",
  CONTEXT_REPLACED: "context:replaced",
  // Fires after CONTEXT_REPLACED when the replacement is a deliberate rewind (/undo, /rewind, /clear).
  // Session persistence uses it to checkpoint the log (reset + re-append kept entries);
  // ordinary replacements (interrupted tool-call repair, compaction write-back) must NOT checkpoint.
  CONTEXT_REWOUND: "context:rewound",

  SYSTEM_PROMPT_BUILD: "systemPrompt:build",

  COMMAND_DISPATCH: "command:dispatch",
  COMMANDS_REGISTER: "commands:register",

  OUTPUT_EVENT: "output:event",

  // Synchronous pipeline over a generic content channel (see content-filter.ts).
  CONTENT_FILTER: "content:filter",

  SHUTDOWN_CLEANUP: "shutdown:cleanup",

  CLI_SUBCOMMANDS_REGISTER: "cli:subcommandsRegister",

  // Emitted after CLI args are parsed, before subcommand dispatch.
  CLI_ARGS_PARSED: "cli:argsParsed",

  // Pipeline; stops on "handled".
  INPUT: "input",

  // Pipeline run before each LLM call; a handler returns { messages } to replace the array - adopted into the payload for the rest of the chain.
  CONTEXT: "context",

  // Gate pipeline: continue / modify input / block with a provided result /
  // handled (stop and synthesize a result). Run with shouldStop on
  // block|handled -- terminal verdicts stop the chain and cannot be
  // overwritten by later handlers.
  TOOL_CALL: "tool:call",

  // Pipeline: handlers can replace the tool result before it reaches context.
  TOOL_RESULT: "tool:result",

  // Pipeline run before each LLM HTTP request; can replace messages/modelConfig/toolDefs.
  PROVIDER_REQUEST: "provider:request",

  PROVIDER_RESPONSE: "provider:response",

  // Pipeline run when an LLM call throws; the failed call's params ride along.
  // A handler that repairs request/context state may return { retry: true } to make the loop retry once; a second failure propagates.
  PROVIDER_ERROR: "provider:error",

  TURN_START: "turn:start",

  // Emitted at the end of every agent loop iteration, and always with stopped: true
  // when the agent exits (even on cancellation).
  TURN_END: "turn:end",

  TOOL_METRICS: "tool:metrics",

  LOG: "log",

  // Fired by the webui frontend build (every build: boot + staleness
  // rebuilds) with a mutable contributions payload; see WebuiBuildPayload.
  WEBUI_BUILD: "webui:build",

  COMPLETION_REQUEST: "completion:request",
} as const;

// The names core can actually fire; used by on() to warn on unknown names.
const KNOWN_HOOK_NAMES: ReadonlySet<string> = new Set(Object.values(HOOKS));

export const EXTENSION_PROVIDES = {
  CLI_SUBCOMMANDS: "cli:subcommands",
  TOOLS: "tools",
  LLM_PROTOCOLS: "llm:protocols",
  WIRE_FORMATS: "wire:formats",
  ROLE_MAPPINGS: "role:mappings",
} as const;

export function createHooks(): HookSystem {
  return new HookSystem();
}

/**
 * Write-order canary stamp. Every dispatch stamps its payload with a
 * process-monotonic id; a durable writer (session-log's write queue) carries
 * the id from the handler into the queue, so an append that arrives after a
 * LATER dispatch's append -- a logging handler that delayed its enqueue past
 * an await, breaking file order = dispatch order -- is visible in the log
 * instead of silent. The house rule this canaries is pinned statically by
 * tests/lints/hook-append-order.test.ts.
 */
const HOOK_DISPATCH_SEQ = Symbol("hotdog.hookDispatchSeq");
let dispatchCounter = 0;

/** Best-effort: frozen/odd payloads stay unstamped (the canary skips both sides).
 *  NON-ENUMERABLE on purpose: payload-equality tests (`toEqual` compares
 *  symbol-keyed own properties), spreads, and Object.keys must not see the
 *  stamp -- handlers read it off the payload object itself. */
function stampDispatch(data: unknown): void {
  if (typeof data !== "object" || data === null) return;
  try {
    Object.defineProperty(data, HOOK_DISPATCH_SEQ, {
      value: ++dispatchCounter,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // non-extensible payload: nothing to do, the lint stays the guard
  }
}

/** The dispatch id a stamped payload carries; undefined when unstamped.
 *  Logging handlers MUST capture this at handler entry (synchronously): a
 *  payload read after an await sees a later dispatch's overwrite if the
 *  caller ever reuses a payload object. */
export function hookDispatchSeq(data: unknown): number | undefined {
  const v = (data as Record<symbol, unknown> | null | undefined)?.[HOOK_DISPATCH_SEQ];
  return typeof v === "number" ? v : undefined;
}
