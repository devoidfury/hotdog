import { ParsedCommand } from "./commands.ts";
import { CORE_COMMAND_HANDLERS } from "./command-handlers.ts";
import {
  findModelEntry,
  reasoningEffortOrUnset,
  resolveModelConfig,
  type ModelConfig,
} from "./config/providers.ts";
import type { SwitchProfile } from "./config/profiles.ts";
import { Message, contentToText, type ImageAttachment, type ToolCall, type MessageSource } from "./context/message.ts";
import { OUTPUT_EVENT, OutputEvent, EVENT_NAME_MAP, type EventName } from "./context/output.ts";
import { createContextManager, type ContextManager } from "./context/context-manager.ts";
import type { ForkCut } from "./context/rewind.ts";
import type { ToolResultContent } from "./context/wrappers.ts";
import { AgentError, ConfigError, formatError, LlmError } from "./error.ts";
import type { LlmClient, StreamEvent } from "./llm-client/client.ts";
import { createStreamProcessor, StreamProcessor, type StreamRetryInfo, type StreamResult } from "./llm-client/stream-processor.ts";
import { createCommandRegistry, AgentCommandRegistry, type CommandResult } from "./extensions/registries.ts";
import type { ToolRegistry, ToolDef } from "./extensions/tool-registry.ts";
import { HOOKS, HookSystem, type ContextHookResult, type ProviderRequestHookResult, type ToolCallRefusal } from "./hooks.ts";
import { applyContentFilter } from "./content-filter.ts";
import { type RawUsage } from "./token-tracker.ts";
import { logger } from "@utils/logger.ts";
import { spoofSafe } from "@utils/spoof.ts";
import { splitFileIncludes } from "@utils/tool-content.ts";
import { ToolExecutor, createToolExecutor, type ToolResult } from "./tool-executor.ts";
import { createTurnRecorder, TurnRecorder } from "./turn-recorder.ts";
import type { ToolExecLink, WireToolConfig } from "./tool-exec-protocol.ts";
import type { AgentLike } from "./session/index.ts";

export interface ModelRegistry {
  [key: string]: ModelConfig;
}

/**
 * Reason a turn ended. Emitted on the TURN_END hook payload so consumers
 * can distinguish real completions from abnormal terminations.
 */
export type TurnEndReason =
  | "completion"      // model returned final text
  | "tool_return"     // a tool signaled stopLoop
  | "continue"        // tool calls ran (or an empty turn was re-invoked); the loop advances
  | "cancelled"       // run was cancelled
  | "error"           // an unexpected exception aborted the turn
  | "max_iterations"  // iteration cap reached
  | "empty_response"; // every re-invoke after an empty completion came back empty again

export type AgentRunResult =
  | { type: 'completion'; content: string }
  /**
   * A tool signaled stopLoop. `outcome` is the executor's stop word alone;
   * `content` is the STOPPING tool result's content (the handoff summary, a
   * wait note -- hosts deliver it as the turn result, `toolContentText`
   * flattens it for display). Absent when no stopping result carried one,
   * so the variant stays honest for stopLoop callers without content.
   */
  | { type: 'tool_return'; outcome: string; content?: ToolResultContent }
  /** Empty-completion budget spent; the run did not complete normally. */
  | { type: 'empty_response' };

/**
 * Raw outcome of one iteration step (module-private; run() dispatches on it).
 * completion/tool_return reuse the AgentRunResult field shapes; "empty" and
 * "continue" are loop-internal variants only the driver can interpret. The
 * driver owns cross-iteration state (emptyStreak budget, turnEnded latch,
 * iteration bounds) and calls the TurnRecorder seam's end() on every exit
 * path, so outcomes carry what that emission needs: `message` (the response fullText),
 * `toolResults`, and `afterToolResults` (the context tail before
 * the assistant message lands, which gates the empty-turn nudge).
 */
type IterationOutcome =
  | { kind: "completion"; content: string } // content == fullText
  | { kind: "tool_return"; outcome: string; content?: ToolResultContent; message: string; toolResults: ToolResult[] }
  | { kind: "empty"; message: string; afterToolResults: boolean }
  | { kind: "continue"; message: string; toolResults: ToolResult[] };

/**
 * Harness notice for the assistant-tail backstop in #prepareIteration.
 * Why a trailing user-shaped message is required: strict llama.cpp-style gateways collapse an assistant+tool pair
 * into ONE assistant turn, so two consecutive assistant turns arrive as [assistant, assistant] and the request 400s
 * with "Cannot have 2+ assistant messages at the end". The backstop catches any assistant tail the loop leaves behind
 * (e.g. consecutive empty completions when maxEmptyRetries >= 2); the refused-call path carries its own
 * `refuseToolCalls.trailingNotice` instead. The text is deliberately generic -- the backstop cannot know why the
 * previous turn came up empty, only that the wire shape needs breaking.
 */
const ASSISTANT_TAIL_NOTICE_TEXT =
  "The previous turn ended with no final response and no tool call. " +
  "Continue the task now -- make the next tool call or respond to the user.";

/**
 * Nudge for the empty-response-after-tools stall: the model returned neither text nor tool calls after
 * tool results (a common local-model failure). The notice lands after the empty assistant message,
 * so the context tail is no longer a tool result. Empty turns are budgeted by maxEmptyRetries;
 * once spent, the run stops with empty_response instead of completing empty.
 */
const EMPTY_TURN_NUDGE_TEXT =
  "Your last response was empty: no text and no tool calls after the tool results. " +
  "Continue the task now -- make the next tool call or respond to the user.";

/** Cap on how many runes of a retry notice's provider reason are kept. */
const RETRY_NOTICE_REASON_MAX_RUNES = 160;

/** The delay segment of the retry notice: whole seconds, at least 1 (ceil --
 * "retrying in 0s" would announce a wait that never prints). */
export function formatRetryDelaySecs(ms: number): string {
  return `${Math.max(1, Math.ceil(Math.max(0, ms) / 1000))}s`;
}

/**
 * The one-line retry notice rendered onto the EXISTING SYSTEM_MESSAGE output
 * event (webui and the CLI sinks already map it; no protocol change). The
 * retry is otherwise a silent sleep that reads as a hang, and mid-stream the
 * dead attempt's bytes sit in scrollback waiting to be duplicated.
 *
 * `info.reason` is UNTRUSTED provider content: first line only, whitespace
 * collapsed, rune-capped, spoof-neutralized LAST so a cap can never split a
 * `[U+XXXX]` token (the resultEnvelope discipline in @utils/cli/cli.ts).
 * Display-side only: the notice creates no Message and never enters model
 * context; the session log mirrors no system_message output record either.
 */
export function retryNoticeText(info: StreamRetryInfo): string {
  const flat = (info.reason.split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  const runes = Array.from(flat);
  const reason = spoofSafe(
    runes.length > RETRY_NOTICE_REASON_MAX_RUNES
      ? `${runes.slice(0, RETRY_NOTICE_REASON_MAX_RUNES).join("")}\u2026`
      : flat,
  );
  return (
    `Provider error, retrying in ${formatRetryDelaySecs(info.delayMs)} ` +
    `(attempt ${info.attempt + 1}/${1 + Math.max(0, info.maxRetries)})` +
    (reason === "" ? "" : `: ${reason}`)
  );
}

interface LlmRequestParams {
  messages: Message[];
  modelConfig: ModelConfig;
  toolDefs: ToolDef[];
}

export interface OutputSink {
  emit(event: OutputEvent): void;
  onTaskComplete?: (result: string) => void;
}

/**
 * Branch this session into a new one (the /fork command).
 * Set by the owning SessionManager after construction; left null by sessionless harnesses, where /fork errors.
 */
export interface ForkSessionResult {
  sessionId: string;
  /** Message-index cuts only: visible number (#N) of the last message copied into the branch; null for head cuts and when no visible message was kept. */
  branchAfter: number | null;
}

export type ForkSessionFn = (opts: { cut: ForkCut }) => Promise<ForkSessionResult>;

/**
 * Create a fresh session from this one's build config and switch to it (the /new command).
 * Set by the owning SessionManager after construction; left null by sessionless harnesses, where /new errors.
 */
export interface NewSessionResult {
  sessionId: string;
}

export type NewSessionFn = () => Promise<NewSessionResult>;

// Subset of config keys read by Agent; extensions read the rest via core.config.
export interface AgentConfig {
  workspaceRoots?: string[] | null;
  workspaceDeny?: readonly string[] | null;
  maxToolCallsPerIteration?: number;
  maxRetries?: number;
  toolRetryDelay?: number;
  /** Re-invokes allowed after a completion with neither text nor tool calls. */
  maxEmptyRetries?: number;
  /** Central tool-result char cap (resolved maxToolResultChars); unset/0 = no seam cap. */
  maxToolResultChars?: number;
  maxToolDifficulty?: number | null;
  defaultMaxToolDifficulty?: number | null;
  sandboxMode?: boolean;
  blacklistTools?: string[];
  [key: string]: unknown;
}

/** Which rung of the reasoning chain (`/reasoning` > profile > model) supplies
 *  the effective effort; null when nothing does (effort omitted). */
export type ReasoningSource = "override" | "profile" | "model";

export interface AgentOptions {
  hooks: HookSystem;
  toolRegistry: ToolRegistry;
  llmClient: LlmClient;
  model: string;
  maxIterations: number;
  contextLimit: number;
  hideTools?: boolean;
  hideThinking?: boolean;
  showTokenUse?: boolean;
  sink?: OutputSink | null;
  modelRegistry?: ModelRegistry;
  profileName?: string;
  config?: AgentConfig;
  sessionId?: string;
  profileBody?: string;
  /** Reasoning effort the active profile pins (SwitchProfile.reasoningEffort); see setProfileReasoning. */
  profileReasoningEffort?: string | null;
  /**
   * Resolved system prompt template TEXT (buildConfig's
   * resolved.systemPromptTemplate). Omitted only by standalone callers;
   * the prompt builder then falls back to config-dir resolution.
   */
  systemPromptTemplate?: string;
  abortSignal?: AbortSignal | null;
  toolWhitelist?: string[] | null;
  /** True when the active profile is a manager (controls managerOnly tools). */
  managerProfile?: boolean;
  commandRegistry?: AgentCommandRegistry;
  /** Tool execution plane (see ToolExecutorDeps.toolExec): unset keeps everything inline. */
  toolExec?: "worker" | "inline";
  toolExecLink?: ToolExecLink | null;
  toolExecConfig?: WireToolConfig;
  // Set by the owning MessageBus after construction; lets the agent (and extensions via hooks) queue messages.
  // `piped: true` marks content that already ran the bus INPUT pipeline (steering handoffs),
  // so the run loop must not run it a second time. `system: true` marks a harness system
  // notice that must stay out of the user's queue view (see BusQueueItem.system).
  enqueueCallback?: (content: string | Array<Record<string, unknown>>, opts?: { source?: MessageSource; piped?: boolean; clientMessageId?: string; system?: boolean }) => void;
}

export class Agent implements AgentLike {
  hooks: HookSystem;
  #toolRegistry: ToolRegistry;
  llmClient: LlmClient;
  context: ContextManager;
  #model: string;
  maxIterations: number;
  contextLimit: number;
  hideTools: boolean;
  hideThinking: boolean;
  sink: OutputSink | null;
  modelRegistry: ModelRegistry;
  profileName: string | undefined;
  config: AgentConfig | null;
  sessionId: string;
  profileBody: string | undefined;
  cancelled: boolean;
  iterationCount: number;
  maxToolCallsPerIteration: number;
  maxEmptyRetries: number;
  #reasoningEffort: string | undefined;
  #profileReasoningEffort: string | undefined;
  /** Last effective-effort value pushed to the sink; null is a real value (unset), so this needs its own slot. */
  #emittedReasoningEffort: string | null = null;
  /** Last reasoningEffortSource value pushed to the sink (same slot rule). */
  #emittedReasoningSource: ReasoningSource | null = null;
  /** True while the constructor seeds the profile pin: a birth-state effort is
   *  not a switch, and firing REASONING_CHANGE here would append a record on
   *  every construction -- and every cold resume that re-applies the pin. */
  #reasoningSeeding = true;
  #isRestoring: boolean;
  #running: boolean;
  abortSignal: AbortSignal | null;
  toolWhitelist: string[] | null;
  /** True when the active profile is a manager (controls managerOnly tools). */
  managerProfile: boolean;
  /**
   * Steering items queued for this agent, drained by #drainSteering at the top
   * of every loop iteration (and before the cap wrap-up call). Items still
   * parked when the run ends are handed back to the owning bus (see
   * takeUndeliveredSteering) instead of waiting for a future run.
   */
  steeringQueue: Array<{
    content: string | Array<Record<string, unknown>>;
    /** Fired when the item is appended to context (see steer()). */
    onDelivered?: () => void;
    /** Provenance of the queued item; defaults to "user". "harness" appends a trusted harness message. */
    source?: MessageSource;
    /** Bus-assigned queue id (queue cancel/edit addressing); absent for direct steer() callers. */
    id?: string;
    /** Harness system notice tag (see BusQueueItem.system): transcript echo
     *  parity with the queued path, and refused by remove/editSteering. */
    system?: boolean;
    /** Webui idempotency id, echoed on the user_message; absent = today's shape. */
    clientMessageId?: string;
  }>;
  runAbortController: AbortController | null;
  /**
   * Run-lifetime cancellation signal: live for the whole of run(),
   * including tool execution, where the per-iteration `runAbortController`
   * is already null. Aborted by cancel() and by the host's abortSignal.
   */
  #runAbort: AbortController | null = null;
  /** Plane link, kept for the run-start warm (null when inline/unset). */
  #execWarmLink: ToolExecLink | null;
  commandRegistry: AgentCommandRegistry;
  #toolExecutor: ToolExecutor;
  #turnRecorder: TurnRecorder;
  #streamProcessor: StreamProcessor;
  /** This run's kind for the TURN_START payload (session-log turn records). */
  #turnKind: "input" | "continuation" | null = null;
  enqueueCallback: ((content: string | Array<Record<string, unknown>>, opts?: { source?: MessageSource; piped?: boolean; clientMessageId?: string; system?: boolean }) => void) | null;
  /** See ForkSessionFn. Injected by SessionManager; null when no session hosts this agent. */
  forkSession: ForkSessionFn | null;
  /** See NewSessionFn. Injected by SessionManager; null when no session hosts this agent. */
  newSession: NewSessionFn | null;

  constructor(options: AgentOptions) {
    if (options.maxIterations == null) {
      throw ConfigError.MissingConfig("maxIterations");
    }
    if (options.contextLimit == null) {
      throw ConfigError.MissingConfig("contextLimit");
    }
    if (typeof options.model !== "string" || options.model.trim() === "") {
      // No model anywhere in the resolution chain (CLI --model, profile, env, config default_model, provider models).
      // Failing here, at agent construction, keeps model-free subcommands (profiles, sessions) usable with an incomplete config.
      throw new ConfigError(
        "No model configured. Set one via:\n" +
          "  --model <provider>/<name>     (CLI flag)\n" +
          "  HOTDOG_MODEL=<provider>/<name> (env var)\n" +
          "  defaultModel in defaults.json   (run `hotdog rescue` to see the resolved config paths)\n" +
          "  a profile model pin             (profile: model)\n" +
          "  or a model in your active provider's models array.",
      );
    }
    this.hooks = options.hooks;
    this.#toolRegistry = options.toolRegistry;
    this.llmClient = options.llmClient;
    this.context = createContextManager(options.systemPromptTemplate);
    this.#model = options.model;
    this.maxIterations = options.maxIterations;
    this.contextLimit = options.contextLimit;
    // Tool display is SHOWN by default; hide requires an
    // explicit true. Task workers pass true deliberately (their activity
    // surfaces in the webui's subagent transcript view). Core config default:
    // core.config.json hideTools.
    this.hideTools = options.hideTools === true;
    this.hideThinking = options.hideThinking === true;
    this.sink = options.sink || null;
    this.modelRegistry = options.modelRegistry || {};
    // Seed the window from the registry entry -- per-model context_limit from fetchModels (e.g. llama-swap autoload)
    // only lands in the registry; options.contextLimit is the global fallback. Registry entries use the same fallback,
    // so this no-ops when the backend provided nothing. Must run after both #model and modelRegistry are set.
    const initialEntry = this.#resolveModelEntry();
    if (initialEntry?.contextLimit != null) {
      this.contextLimit = initialEntry.contextLimit;
    }
    this.profileName = options.profileName;
    this.config = options.config || null;
    this.sessionId = options.sessionId || crypto.randomUUID();
    this.profileBody = options.profileBody;
    this.cancelled = false;
    this.iterationCount = 0;
    if (options.config?.maxToolCallsPerIteration == null) {
      throw ConfigError.MissingConfig("maxToolCallsPerIteration");
    }
    this.maxToolCallsPerIteration = options.config.maxToolCallsPerIteration;
    this.setProfileReasoning(options.profileReasoningEffort);
    // The attach frame (sessionCreated) carries the boot pair as the wire's
    // baseline; record it so the first post-boot move emits only real changes.
    this.#emittedReasoningEffort = this.reasoningStatus.effort ?? null;
    this.#emittedReasoningSource = this.reasoningStatus.source;
    this.#reasoningSeeding = false;
    this.#isRestoring = false;
    this.#running = false;
    this.abortSignal = options.abortSignal || null;
    this.toolWhitelist = options.toolWhitelist || null;
    this.managerProfile = options.managerProfile === true;
    this.steeringQueue = [];
    // Per-iteration AbortController, aborted on cancel() so the HTTP client terminates fetch().
    this.runAbortController = null;
    this.#streamProcessor = createStreamProcessor();
    this.commandRegistry = options.commandRegistry || createCommandRegistry();
    for (const [type, def] of Object.entries(CORE_COMMAND_HANDLERS)) {
      this.commandRegistry.register(type, def);
    }
    if (options.config?.maxRetries == null) {
      throw ConfigError.MissingConfig("maxRetries");
    }
    if (options.config?.toolRetryDelay == null) {
      throw ConfigError.MissingConfig("toolRetryDelay");
    }
    if (options.config?.maxEmptyRetries == null) {
      throw ConfigError.MissingConfig("maxEmptyRetries");
    }
    this.maxEmptyRetries = options.config.maxEmptyRetries;
    this.#toolExecutor = createToolExecutor({
      toolRegistry: options.toolRegistry,
      hooks: options.hooks,
      emitOutput: (type, data) => this.emitOutput(type, data),
      workspaceRoots: options.config?.workspaceRoots || null,
      workspaceDeny: options.config?.workspaceDeny ?? null,
      maxRetries: options.config.maxRetries,
      toolRetryDelay: options.config.toolRetryDelay,
      maxToolResultChars: options.config?.maxToolResultChars,
      isRestoring: () => this.#isRestoring,
      agent: this,
      runSignal: () => this.#runAbort?.signal ?? null,
      toolExec: options.toolExec,
      toolExecLink: options.toolExecLink ?? null,
      toolExecConfig: options.toolExecConfig,
    });
    // Turn lifecycle: the loop's begin/end calls ride this seam (see turn-recorder.ts);
    // the session-log extension consumes its hook emits.
    this.#turnRecorder = createTurnRecorder({
      hooks: options.hooks,
      agent: this,
      turnKind: () => this.#turnKind ?? "input",
    });
    // Warm needs the link too, but only when the plane is actually on.
    this.#execWarmLink =
      options.toolExec === "worker" ? (options.toolExecLink ?? null) : null;
    this.enqueueCallback = options.enqueueCallback || null;
    this.forkSession = null;
    this.newSession = null;
  }

  // ── Properties ────────────────────────────────────────────────────────────

  get model(): string {
    return this.#model;
  }
  set model(v: string) {
    const oldModel = this.#model;
    // Same-model set is a silent no-op (mirrors applyProfile's guard): resume
    // re-attests the model the session already runs, and writing it again would
    // log a MODEL_CHANGE record for a change that never happened, plus rebuild
    // caches that are already correct.
    if (v === oldModel) return;
    this.#model = v;
    // Suffix-tolerant lookup (bare name -> "provider/name") matches
    // resolveModelConfig's resolution, so the window tracks the same entry.
    const entry = this.#resolveModelEntry();
    if (entry) {
      this.contextLimit = (entry.contextLimit as number) ?? this.contextLimit;
    }
    // The model's own effort is read from its entry at request time; storing
    // it here would put a model-derived value in the /reasoning override rung.
    // Stale tool defs would be wrong for a different model.
    this.#toolRegistry.clearToolDefs();
    // Prompt advertises the active model, so it must be rebuilt on the next turn.
    this.context.clearSystemPrompt();
    this.hooks.notifyHooks(HOOKS.MODEL_CHANGE, { agent: this, oldModel, newModel: v });
    if (this.sink) {
      this.sink.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "model", value: v });
    }
    // The model rung moved with the switch, so the effort frames must follow.
    this.#syncReasoningEffort();
  }

  /**
   * Reasoning effort as pinned above the model entry: the live `/reasoning`
   * override, else the active profile's pin, else undefined.
   */
  get reasoningEffort(): string | undefined {
    return this.#reasoningEffort ?? this.#profileReasoningEffort;
  }
  /**
   * The effort the next request will carry plus which rung supplies it --
   * the labeling pair behind the webui pill and the /reasoning status text.
   * Resolution is untouched: the request path still resolves through
   * resolveModelConfig, which fills the model entry at request time.
   */
  get reasoningStatus(): { effort: string | undefined; source: ReasoningSource | null } {
    if (this.#reasoningEffort !== undefined) {
      return { effort: this.#reasoningEffort, source: "override" };
    }
    if (this.#profileReasoningEffort !== undefined) {
      return { effort: this.#profileReasoningEffort, source: "profile" };
    }
    const modelEffort = reasoningEffortOrUnset(this.#resolveModelEntry()?.reasoningEffort);
    return modelEffort !== undefined
      ? { effort: modelEffort, source: "model" }
      : { effort: undefined, source: null };
  }
  set reasoningEffort(v: string | undefined) {
    // Empty is no override -- the same rule setProfileReasoning enforces, so
    // a direct assignment cannot put a level on the wire that the label
    // reports as unset.
    const next = reasoningEffortOrUnset(v);
    // Same-value set is silent (the model-setter idiom). null on the wire
    // (not undefined, which JSON would drop) means "unset: effort omitted
    // from requests".
    if (next === this.#reasoningEffort) return;
    this.#reasoningEffort = next;
    this.#syncReasoningEffort();
  }

  /**
   * Writes the profile rung of the chain (`/reasoning` > profile > model >
   * unset). Separate from the setter because the two rungs move on different
   * events: a profile switch must not drop a `/reasoning` the user typed, and
   * a profile that declares no pin must not inherit the previous profile's.
   * An empty string is no pin: it must not ride to the wire as a level.
   */
  setProfileReasoning(v: string | null | undefined): void {
    const next = reasoningEffortOrUnset(v);
    if (next === this.#profileReasoningEffort) return;
    this.#profileReasoningEffort = next;
    this.#syncReasoningEffort();
  }

  /** Pushes the effective effort and its rung when either moved; the webui
   *  Reasoning pill reads the pair (value + source frames). */
  #syncReasoningEffort(): void {
    const { effort, source } = this.reasoningStatus;
    const next = effort ?? null;
    if (next === this.#emittedReasoningEffort && source === this.#emittedReasoningSource) return;
    const old = this.#emittedReasoningEffort;
    this.#emittedReasoningEffort = next;
    this.#emittedReasoningSource = source;
    if (this.sink) {
      this.sink.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "effectiveReasoningEffort", value: next });
      this.sink.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "reasoningEffortSource", value: source });
    }
    // A hook and not the SESSION_STATE event: the event is a live UI broadcast,
    // nothing persists it. Audit only -- confirm-before-mirror owns the ROW.
    if (!this.#reasoningSeeding && next !== old) {
      this.hooks.notifyHooks(HOOKS.REASONING_CHANGE, { agent: this, oldEffort: old, newEffort: next });
    }
  }

  get isRestoring(): boolean {
    return this.#isRestoring;
  }
  set isRestoring(v: boolean) {
    const oldVal = this.#isRestoring;
    this.#isRestoring = v;
    if (oldVal !== v) {
      this.hooks.notifyHooks(HOOKS.SESSION_RESTORE_ACTIVE, { agent: this, isRestoring: v });
    }
  }

  get toolRegistry(): ToolRegistry {
    return this.#toolRegistry;
  }

  /** Partial content of the in-flight stream; lets reconnecting clients replay what was already streamed. */
  get currentStreamingContent(): string {
    return this.#streamProcessor.streamingContent;
  }

  get currentStreamingReasoning(): string {
    return this.#streamProcessor.streamingReasoning;
  }

  getMessages(): Message[] {
    return this.context.getMessages();
  }

  enqueue(content: string | Array<Record<string, unknown>>, opts?: { source?: MessageSource; piped?: boolean; system?: boolean }): void {
    this.enqueueCallback?.(content, opts);
  }

  /**
   * Queue a steering message for the running (or about-to-run) agent.
   * Drained by #drainSteering at the top of every loop iteration, so it reaches the model mid-turn
   * without landing between an assistant(tool_calls) message and its tool results.
   * This is the in-core append seam (sibling of the tool-result/system-notice appends);
   * user submission runs the INPUT pipeline first via MessageBus.enqueue(..., { steering: true });
   * task follow-ups use this seam directly (task agents have no bus).
   * `onDelivered` (optional) settles when the item leaves the steering seam:
   * #drainSteering fires it when the append reaches context -- "accepted"
   * is a queue push; "delivered" is the model seeing it. When the agent is
   * idle the item never enters the queue at all (see the idle branch below):
   * it is handed straight to the host, and the callback settles at that
   * handoff. The bus uses these settles to clear the queue chip honestly.
   * `opts.source` sets the appended message's provenance: "harness" (trusted,
   * no transcript echo) for harness-initiated injections -- e.g. a mid-run
   * `/skill` body, which must not wedge between tool calls and results by
   * appending directly. Default "user" mirrors a live steering submission.
   * `opts.system` marks a harness system notice (bus-delivered task
   * completions etc.): it keeps the transcript echo the queued path produces
   * (the untagged-harness silence above is for in-core injections whose own
   * confirmation row already told the user) and survives the idle-handoff
   * re-enqueue so the notice never re-surfaces as a user queue row.
   */
  steer(
    content: string | Array<Record<string, unknown>>,
    onDelivered?: () => void,
    opts?: { source?: MessageSource; clientMessageId?: string; id?: string; system?: boolean },
  ): void {
    // Idle handoff: with no run in flight there is no #drainSteering to
    // drain this item, and a parked item would only surface when some future
    // submission happened to start a run -- the steer-during-final-streaming
    // drop. Hand it to the owning bus as a normal queued turn instead
    // (piped: the bus INPUT pipeline already ran at submission, steering or
    // not; a second pass would double-transform). Agents without a bus
    // (task workers) keep the parked behavior: their next run drains it.
    if (!this.#running && this.enqueueCallback) {
      this.enqueueCallback(content, {
        source: opts?.source,
        piped: true,
        ...(opts?.system === true ? { system: true } : {}),
        ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
      });
      onDelivered?.();
      return;
    }
    this.steeringQueue.push({
      content,
      onDelivered,
      source: opts?.source,
      ...(opts?.id !== undefined ? { id: opts.id } : {}),
      ...(opts?.system === true ? { system: true } : {}),
      ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
    });
  }

  /**
   * Remove ONE steering item by its bus-assigned id (queue cancel). False
   * when the id matches nothing parked here: the item was never handed off,
   * already drained into context, belongs to another producer, or is a
   * system notice (the owner's ruling: not cancellable at all -- the bus
   * refuses those ids before reaching here; this is the same refusal for
   * any other addresser).
   */
  removeSteering(id: string): boolean {
    const i = this.steeringQueue.findIndex((item) => item.id === id);
    if (i < 0) return false;
    if (this.steeringQueue[i]!.system === true) return false;
    this.steeringQueue.splice(i, 1);
    return true;
  }

  /**
   * Replace ONE steering item's content in place, position kept (queue
   * edit). Same addressing rule as removeSteering (system notices refuse).
   */
  editSteering(id: string, content: string | Array<Record<string, unknown>>): boolean {
    const item = this.steeringQueue.find((it) => it.id === id);
    if (!item || item.system === true) return false;
    item.content = content;
    return true;
  }

  /**
   * Take (and clear) steering items that no #drainSteering drained --
   * pushed while the loop was running, after its final drain (a submission
   * arriving during the final response's streaming has no LLM call left to
   * inject it before). The owning MessageBus calls this after every run and
   * re-queues the items as normal turns, so a steer can never park in the
   * agent waiting for someone to send another message. `system` rides back
   * so the bus's re-enqueue keeps the notice out of the user's queue view.
   */
  takeUndeliveredSteering(): Array<{
    content: string | Array<Record<string, unknown>>;
    onDelivered?: () => void;
    source?: MessageSource;
    clientMessageId?: string;
    system?: boolean;
  }> {
    return this.steeringQueue.splice(0);
  }

  /** True while the run loop is active; harness seams (e.g. /skill) pick steer vs. direct append on this. */
  get isRunning(): boolean {
    return this.#running;
  }

  // ── Run Loop ──────────────────────────────────────────────────────────────

  /**
   * Run the agent loop with the given user input; returns undefined if input was empty.
   * `userInput` is plain text or content parts (harness callers may embed `untrusted` parts, mangled only at the wire).
   * `opts.source` sets the message's provenance; harness-injected runs become role "harness", all other input is tagged source "user".
   */
  async run(
    userInput: string | Array<Record<string, unknown>>,
    images?: ImageAttachment[],
    opts?: { source?: MessageSource; continuation?: boolean; clientMessageId?: string },
  ): Promise<AgentRunResult | undefined> {
    const emptyInput =
      !contentToText(userInput).trim() && (!images || images.length === 0);
    // A continuation (continueRun) has no user message: the context tail IS
    // the input. Otherwise empty input is a no-op.
    if (emptyInput && !opts?.continuation) return;

    // Re-entrancy guard: the loop keeps per-run state on the instance (iterationCount, runAbortController, stream replay buffers).
    // Two overlapping runs -- e.g. an extension calling run() mid-turn -- would/ corrupt each other's assembly.
    // An "agent" error type prints the stack, so an overlapping run surfaces as a bug, not a recovered condition.
    if (this.#running) {
      throw AgentError.AlreadyRunning(this.sessionId);
    }
    this.#running = true;
    this.#turnKind = opts?.continuation ? "continuation" : "input";

    // Run-lifetime cancellation: cancel() aborts this, and unlike the
    // per-iteration LLM controller it is still live while tools execute, so
    // the exec plane can send a cancel frame and inline bash can kill its
    // group. The host's abortSignal (harness hosts, message bus)
    // forwards into it for exactly the duration of this run, the same way
    // #performLlmCall forwards it per request.
    const runAbort = new AbortController();
    this.#runAbort = runAbort;
    const hostSignal = this.abortSignal;
    // Only the abort is forwarded: `cancelled` stays the cancel()-owned flag
    // it has always been, so a host abort still reports "Agent aborted".
    const onHostAbort = () => runAbort.abort();
    if (hostSignal?.aborted) onHostAbort();
    else hostSignal?.addEventListener("abort", onHostAbort, { once: true });

    // Warm the pool entry for this session: fire-and-forget, so the
    // spawn cost hides behind first-token latency and a session that never
    // calls a tool pays only the entry the idle reaper takes back. Skipped
    // when nothing enabled is tagged for the plane (sandboxMode, tight
    // whitelists): no entry to warm. The workspace rides along so the warmed
    // entry gets the same fence the first invoke would plan (increment 3).
    if (this.#execWarmLink && this.#hasWorkerTools()) {
      this.#execWarmLink.warm?.(this.sessionId, "rw", this.#toolExecutor.planeWorkspace());
    }

    let turnEnded = false;
    try {
      await this.ensureSystemPrompt();

      if (!emptyInput) {
        // Provenance drives the internal role: harness-injected runs ride
        // role "harness"; everything else is user input.
        const userMsg = new Message({
          role: opts?.source === "harness" ? "harness" : "user",
          content: userInput,
          images,
          source: opts?.source ?? "user",
          ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
        });
        await this.addMessage(userMsg);
        const display = splitFileIncludes(userInput);
        this.emitOutput("user_message", {
          content: display.text,
          ...(display.files.length > 0 ? { files: display.files } : {}),
          ...(images && images.length > 0 ? { images } : {}),
          ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
          // Non-human provenance rides the event so sinks can attribute the
          // prompt (a cron fire must not read as human-typed). "user" is the
          // default and rides no field: human frames stay byte-identical.
          ...(opts?.source !== undefined && opts.source !== "user" ? { origin: opts.source } : {}),
        });
      }

      let iteration = 0;
      // Consecutive empty completions (no text/tool calls); any text or tool
      // work resets it, so the budget bounds one stall episode. Driver-owned:
      // the step only reports an empty outcome; the nudge-vs-stop decision is
      // cross-iteration state and must stay here.
      let emptyStreak = 0;
      while (iteration < this.maxIterations) {
        iteration++;
        this.iterationCount = iteration;
        turnEnded = false;

        // Steering lands before this iteration's LLM call, at the driver
        // boundary: the drain is not the step's job (see #drainSteering).
        await this.#drainSteering();

        const outcome = await this.#runIteration(iteration);

        if (outcome.kind === "completion") {
          emptyStreak = 0;
          await this.#turnRecorder.end(iteration, outcome.content, [], true, this.cancelled, "completion");
          turnEnded = true;
          return { type: "completion", content: outcome.content };
        }

        if (outcome.kind === "tool_return") {
          emptyStreak = 0;
          await this.#turnRecorder.end(iteration, outcome.message, outcome.toolResults, true, this.cancelled, "tool_return");
          turnEnded = true;
          // The stopping tool's content is the turn's deliverable (the bare
          // outcome word told hosts nothing); absent if none carried one.
          return {
            type: "tool_return",
            outcome: outcome.outcome,
            ...(outcome.content !== undefined ? { content: outcome.content } : {}),
          };
        }

        if (outcome.kind === "empty") {
          emptyStreak++;
          if (emptyStreak <= this.maxEmptyRetries) {
            if (outcome.afterToolResults) {
              // Harness notice, persisted so the session log records the retry.
              // The after-tools variant also breaks the tool-result context tail
              // that some strict chat templates reject.
              this.addMessage(new Message({
                role: "harness",
                source: "harness",
                content: [{ type: "system-notice", text: EMPTY_TURN_NUDGE_TEXT }],
              }));
            }
            await this.#turnRecorder.end(iteration, outcome.message, [], false, false, "continue");
            turnEnded = true;
            continue;
          }
          // Re-invoke budget spent: stop instead of completing empty.
          await this.#turnRecorder.end(iteration, outcome.message, [], true, false, "empty_response");
          turnEnded = true;
          return { type: "empty_response" };
        }

        // outcome.kind === "continue": tool calls ran; the loop advances.
        emptyStreak = 0;
        await this.#turnRecorder.end(iteration, outcome.message, outcome.toolResults, false, this.cancelled, "continue");
        turnEnded = true;
      }

      // Graceful capped finish: one tools-off wrap-up call so the model
      // summarizes the partial work instead of the run dying mid-thought
      // (zeroclaw finish_after_max_iterations / opencode max-steps prompt).
      // Costs +1 LLM call, but only on capped runs.
      let capSummary: string | null = null;
      if (!this.cancelled && !this.abortSignal?.aborted && this.iterationCount > 0) {
        capSummary = await this.#wrapUpAfterCap();
      }

      // Emit turn-end so listeners unblock before the return/throw.
      await this.#turnRecorder.end(this.iterationCount, capSummary ?? "", [], true, this.cancelled, "max_iterations");
      turnEnded = true;
      if (capSummary !== null) {
        return { type: "completion", content: capSummary };
      }
      throw AgentError.MaxIterations(this.maxIterations);
    } finally {
      this.#running = false;
      if (this.#runAbort === runAbort) this.#runAbort = null;
      hostSignal?.removeEventListener("abort", onHostAbort);
      if (!turnEnded) {
        const reason: TurnEndReason = this.cancelled ? "cancelled" : "error";
        await this.#turnRecorder.end(this.iterationCount, "", [], true, this.cancelled, reason);
      }
    }
  }

  /**
   * One iteration of the run loop, returning its raw outcome.
   * Cross-iteration state (emptyStreak budget, turnEnded latch, iteration bounds)
   * lives in the DRIVER (run()), which calls the TurnRecorder seam's end() on every exit path;
   * this step only reports what happened, so the driver can own the budget decisions.
   */
  async #runIteration(iteration: number): Promise<IterationOutcome> {
    const params = await this.#prepareIteration(iteration);
    // Measured span for the call's own wall time: starting before the try
    // includes a PROVIDER_ERROR retry and mid-stream resets; stopping here
    // excludes post-processing (PROVIDER_RESPONSE hooks, the message append).
    // The TOKEN_USAGE duration rides this span.
    const callStartMs = Date.now();
    let response: StreamResult;
    try {
      response = await this.#performLlmCall(params);
    } catch (err) {
      // PROVIDER_ERROR seam: a handler can repair the history/params and set
      // retry. Exactly one retry; a second failure propagates.
      const errPayload = { error: err, params, agent: this, retry: false };
      await this.hooks.runHookPipeline<{ retry?: boolean }, "provider:error">(
        HOOKS.PROVIDER_ERROR,
        errPayload,
      );
      if (!errPayload.retry) throw err;
      // Cancellation re-check at the retry point: the failed attempt and the hook pipeline are async,
      // so a cancel can land between the failure and this re-issue -- never fire HTTP for a killed run.
      if (this.shouldStop()) throw err;
      response = await this.#performLlmCall(params);
    }
    const callDurationMs = Date.now() - callStartMs;
    // Snapshot the context tail before the assistant message lands: the
    // empty-turn nudge fires only when this request ended on tool results.
    const afterToolResults = this.context.getMessages().at(-1)?.role === "tool";
    const result = await this.#handleLlmResponse(response, params, callDurationMs);

    if (typeof result === "string") {
      if (!this.cancelled && !result.trim()) {
        return { kind: "empty", message: response.fullText, afterToolResults };
      }
      return { kind: "completion", content: result };
    }

    const { outcome, toolResults } = result;
    if (outcome !== "continue") {
      // The stopping tool's content is the turn's deliverable (the bare
      // outcome word told hosts nothing); absent if none carried one.
      const stopping = toolResults.find((tr) => tr.stopLoop);
      return {
        kind: "tool_return",
        outcome,
        ...(stopping ? { content: stopping.content } : {}),
        message: response.fullText,
        toolResults,
      };
    }
    return { kind: "continue", message: response.fullText, toolResults };
  }

  /**
   * Continue an interrupted turn with no new user message: the context tail
   * (e.g. a resumed pending question's answer, just written as its real tool
   * result) goes straight to the model. Requires a non-empty conversation.
   */
  async continueRun(): Promise<AgentRunResult | undefined> {
    return this.run("", undefined, { continuation: true });
  }

  /**
   * One tools-off wrap-up call after the iteration cap (see the capped-finish
   * block in run()). Appends a harness notice, builds params through the usual
   * pipelines (compaction and steering still apply), then strips the tool
   * defs so the summary call cannot smuggle in more work. Returns null on any
   * failure -- the caller keeps the MaxIterations error, so a broken wrap-up
   * never masks the cap. No PROVIDER_ERROR retry: exactly one attempt.
   */
  async #wrapUpAfterCap(): Promise<string | null> {
    this.addMessage(new Message({
      role: "harness",
      source: "harness",
      content: [{
        type: "system-notice",
        text:
          `Iteration limit (${this.maxIterations}) reached; this is the final turn and tools are disabled. ` +
          "Write a concise wrap-up for the user: what you completed, the current state, and what remains.",
      }],
    }));
    this.sink?.emit({
      type: OUTPUT_EVENT.SYSTEM_MESSAGE,
      content: `Iteration cap (${this.maxIterations}) reached; making one tools-off wrap-up call for a final summary.`,
    });

    // Drain steering AFTER the harness notice append above, so a queued steer
    // rides this summary request at the same position it always landed (see
    // #drainSteering) -- never before the cap notice.
    await this.#drainSteering();

    try {
      const params = await this.#prepareIteration(this.iterationCount + 1);
      params.toolDefs = [];
      // Same measured span as the main loop (no retry seam here: exactly
      // one attempt, but the stamp rule is identical).
      const callStartMs = Date.now();
      const response = await this.#performLlmCall(params);
      const callDurationMs = Date.now() - callStartMs;
      if (!response.fullText.trim()) return null;

      // Deliberately not #handleLlmResponse: tool-call-repair could forge
      // calls into the summary, and an assistant tool_calls message without
      // results would poison the wire for strict backends.
      this.addMessage(new Message({
        role: "assistant",
        content: response.fullText,
        reasoningContent: response.fullReasoning,
        source: "model",
      }));
      this.#emitTokenUsage(response, callDurationMs);
      return response.fullText;
    } catch (e: unknown) {
      // Honest cancellation: a user abort during the wrap-up call cancels
      // the run; it must not be reported as a plain MaxIterations blowout.
      if (LlmError.isCancelled(e)) throw e;
      logger.warn(`[agent] max-iteration wrap-up call failed: ${formatError(e)}`);
      return null;
    }
  }

  /**
   * Drain steering items queued for this agent into context, one per message.
   * Driver-owned (see run()): called at the top of every loop iteration
   * before #runIteration, and by #wrapUpAfterCap AFTER its harness notice
   * append -- so a steering message always lands after the previous tool
   * result or the cap notice, never wedged between an assistant(tool_calls)
   * message and its results.
   */
  async #drainSteering(): Promise<void> {
    while (this.steeringQueue.length > 0) {
      const { content: steering, onDelivered, source, clientMessageId, system } = this.steeringQueue.shift()!;
      const harness = source === "harness";
      await this.addMessage(
        new Message({
          role: harness ? "harness" : "user",
          content: steering,
          source: harness ? "harness" : "user",
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        }),
      );
      // The transcript echo mirrors the queued path's (run() emits one for
      // every non-empty input): a steered system notice (task completion)
      // must stay visible live exactly as the durable log will show it on
      // replay. Untagged harness items (mid-run /skill bodies) stay silent
      // -- the command's own confirmation row already told the user.
      if (!harness || system === true) {
        const display = splitFileIncludes(steering);
        this.emitOutput("user_message", {
          content: display.text,
          ...(display.files.length > 0 ? { files: display.files } : {}),
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          // Same attribution rule as the run() path: non-human provenance
          // rides, "user" rides no field.
          ...(source !== undefined && source !== "user" ? { origin: source } : {}),
        });
      }
      // The model has now seen this steering message: settle whoever parked
      // a callback on it (the bus's queue chip). After the context append so
      // "delivered" never leads the truth.
      onDelivered?.();
    }
  }

  async #prepareIteration(iteration: number): Promise<LlmRequestParams> {
    // Self-heal the system prompt every iteration (cached no-op when unchanged).
    // run() builds it once per turn, but an extension or user command mid-run could clear it.
    // (for example, /model setter -> clearSystemPrompt.)
    // Prevents requests with no system message.
    await this.ensureSystemPrompt();
    // Turn lifecycle: the seam owns the TURN_START emission (see turn-recorder.ts).
    // Fires after the prompt self-heal, before the cancellation.
    // Any cancelled pre-call turn still records an open turn the turn_end closes.
    await this.#turnRecorder.begin(iteration);

    // One stop predicate for both cancellation sources (see shouldStop()).
    // `cancelled` stays the reporting flag: cancel() reports "cancelled", a
    // host abort (which never touches `cancelled` before a call) reports
    // "aborted" -- the same distinction the two checks below documented.
    if (this.shouldStop()) {
      throw LlmError.Cancelled(this.cancelled ? "Agent cancelled" : "Agent aborted");
    }

    let messages = this.buildMessages();
    const contextResult = await this.hooks.runHookPipeline<ContextHookResult | undefined, "context">(
      HOOKS.CONTEXT,
      { messages, agent: this },
    );
    messages = contextResult.data.messages;

    // Backstop: never issue a request whose last two non-system messages are
    // both internal role "assistant" -- the wire invariant explained on
    // ASSISTANT_TAIL_NOTICE_TEXT. Refused-call rounds bring their own trailing
    // notice; this catches every other assistant tail. addMessage persists the
    // nudge; the local `messages` must carry it for this request too.
    const nonSystemTail = messages.filter((m) => m.role !== "system");
    if (
      nonSystemTail.length >= 2 &&
      nonSystemTail[nonSystemTail.length - 1]!.role === "assistant" &&
      nonSystemTail[nonSystemTail.length - 2]!.role === "assistant"
    ) {
      const nudge = new Message({
        role: "harness",
        source: "harness",
        content: [{ type: "system-notice", text: ASSISTANT_TAIL_NOTICE_TEXT }],
      });
      this.addMessage(nudge);
      messages = [...messages, nudge];
    }

    let toolDefs = await this.getToolDefs();
    let modelConfig = resolveModelConfig(
      this.#model,
      this.modelRegistry,
      this.contextLimit,
      this.reasoningEffort,
    );

    const reqPayload = { messages, modelConfig, toolDefs, agent: this };
    await this.hooks.runHookPipeline<ProviderRequestHookResult | undefined, "provider:request">(
      HOOKS.PROVIDER_REQUEST,
      reqPayload,
    );
    return {
      messages: reqPayload.messages,
      modelConfig: reqPayload.modelConfig,
      toolDefs: reqPayload.toolDefs,
    };
  }

  async #performLlmCall(params: LlmRequestParams): Promise<StreamResult> {
    const { messages, modelConfig, toolDefs } = params;
    // A cancel or abort can land in the awaits of #prepareIteration after its
    // pre-call check; never issue the request for a stopped run.
    if (this.shouldStop()) {
      throw LlmError.Cancelled(this.cancelled ? "Agent cancelled" : "Agent aborted");
    }
    const runController = new AbortController();
    this.runAbortController = runController;

    // Forward an external abort to this run's controller. The listener is per-run:
    // it closes over runController (nulled between runs) and is removed in finally,
    // so it can't accumulate across runs or fire on a cleared controller while idle.
    const signal = this.abortSignal;
    let removeAbortForwarder: (() => void) | null = null;
    if (signal?.aborted) {
      runController.abort();
    } else if (signal) {
      const onAbort = () => runController.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbortForwarder = () => signal.removeEventListener("abort", onAbort);
    }

    try {
      const stream = this.llmClient.chatStreamCancellable(
        messages,
        modelConfig,
        toolDefs,
        runController.signal,
        this.sessionId,
      );
      return await this.#processStream(stream);
    } finally {
      removeAbortForwarder?.();
      this.runAbortController = null;
    }
  }

  async #handleLlmResponse(
    response: StreamResult,
    params: LlmRequestParams,
    /** Wall time of the producing call (see the measured span in run());
     *  rides the token_usage emit so the footer can show it per bubble. */
    callDurationMs?: number,
  ): Promise<string | { outcome: string; toolResults: ToolResult[] }> {
    const { modelConfig } = params;
    // handlers may repair/replace the response before it becomes an assistant message and its tool calls execute
    // (e.g.tool - call - repair recovering markup the backend failed to parse into real tool calls).
    // A handler may also set `refuseToolCalls`: the response's tool calls are then not executed at all
    // (mechanism below); which responses get refused is handler policy.
    const resPayload: {
      response: StreamResult;
      modelConfig: ModelConfig;
      agent: Agent;
      refuseToolCalls?: ToolCallRefusal;
    } = { response, modelConfig, agent: this };
    await this.hooks.runHookPipeline<
      { response?: StreamResult; refuseToolCalls?: ToolCallRefusal },
      "provider:response"
    >(HOOKS.PROVIDER_RESPONSE, resPayload);
    response = resPayload.response;
    await this.hooks.notifyHooks(HOOKS.MESSAGES_AFTER_LLM, { response, messages: this.context.getMessages(), agent: this });

    const assistantMsg = new Message({
      role: "assistant",
      content: response.fullText,
      reasoningContent: response.fullReasoning,
      toolCalls: response.finalToolCalls,
      // Model-generated content: untrusted on the wire (always mangled),
      // but the tag survives persistence so provenance is explicit after replay.
      source: "model",
    });
    this.addMessage(assistantMsg);
    this.#emitTokenUsage(response, callDurationMs);

    if (response.finalToolCalls) {
      let toolCallsToExecute = response.finalToolCalls;
      let skippedToolResults: ToolResult[] = [];
      const refusal = resPayload.refuseToolCalls;
      let refused: ToolCallRefusal | null = null;

      if (refusal && toolCallsToExecute.length > 0) {
        // Handler refusal (see ToolCallRefusal): nothing from this response runs.
        // Fail every call with the refusal's reason so the wire stays valid (paired tool call & result).
        refused = refusal;
        toolCallsToExecute = [];
        skippedToolResults = response.finalToolCalls.map((tc) => ({
          toolName: tc.function?.name || "(unknown)",
          input: tc.function?.arguments || "{}",
          content: refusal.reason,
          toolCallId: tc.id,
        }));
      } else if (toolCallsToExecute.length > this.maxToolCallsPerIteration) {
        const truncated = toolCallsToExecute.slice(0, this.maxToolCallsPerIteration);
        const skipped = toolCallsToExecute.slice(this.maxToolCallsPerIteration);

        toolCallsToExecute = truncated;
        skippedToolResults = skipped.map((tc) => ({
          toolName: tc.function?.name || "(unknown)",
          input: tc.function?.arguments || "{}",
          content: `Skipped due to maxToolCallsPerIteration limit (${this.maxToolCallsPerIteration})`,
          toolCallId: tc.id,
        }));
      }

      // No WireFormat here: the executor stores tool-result PARTS and the
      // LlmClient shapes them per model when the request is built.
      const { outcome, toolResults } = await this.#executeTools(
        toolCallsToExecute,
        params.toolDefs.map((d) => d.function.name),
      );

      for (const sr of skippedToolResults) {
        this.addMessage(new Message({
          role: "tool",
          content: sr.content,
          toolCallId: sr.toolCallId,
          source: "tool",
        }));
        this.emitOutput("tool_result", {
          toolName: sr.toolName,
          input: sr.input,
          content: sr.content,
          toolCallId: sr.toolCallId,
        });
      }

      if (refused?.trailingNotice) {
        // Persisted so it rides every later request: without a trailing user-shaped
        // notice the context tail is [assistant, tool], which strict gateways collapse
        // to one assistant turn (wire invariant explained on ASSISTANT_TAIL_NOTICE_TEXT).
        this.addMessage(new Message({
          role: "harness",
          source: "harness",
          content: [{ type: "system-notice", text: refused.trailingNotice }],
        }));
      }

      const finalResults = [...toolResults, ...skippedToolResults];

      return { outcome, toolResults: finalResults };
    } else {
      return response.fullText;
    }
  }

  #emitTokenUsage(response: { usage?: RawUsage | null }, durationMs?: number): void {
    this.context.recordUsage(response.usage, (usage) => {
      // contextWindow echoes this.contextLimit, so the sidebar gauge AND the
      // webui footer ctx segment (both derive from this event's numbers) show
      // whatever the agent believes the window is. The known stale-limit gap
      // (model setter keeps the prior limit for unregistered models) lands on
      // both views from this one line; fixing it here fixes everything at
      // once -- no consumer may paper over it with a constant.
      // durationMs is this call's own wall time (measured span in run());
      // absent stays absent -- an unmeasured emit rides no field.
      // estimatedContextTokens is the image-aware local estimate of the
      // outgoing request; ctx consumers max it against the provider
      // numbers, which can exclude image billing entirely.
      const estimatedContextTokens = this.context.estimateRequestTokens?.();
      this.emitOutput("token_usage", {
        ...usage,
        contextWindow: this.contextLimit,
        ...(typeof estimatedContextTokens === "number" &&
        Number.isFinite(estimatedContextTokens) &&
        estimatedContextTokens > 0
          ? { estimatedContextTokens }
          : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    });
  }

  notifyCompletion(result: string): void {
    this.sink?.onTaskComplete?.(result);
  }

  /** Public so extensions can rebuild messages after modifying context. */
  buildMessages(): Message[] {
    return this.context.buildForLlmCall();
  }

  async ensureSystemPrompt(): Promise<void> {
    await this.context.ensureSystemPrompt(this.hooks, this, {
      profileBody: this.profileBody,
      model: this.#model,
      profileName: this.profileName,
    });
  }

  #processStream(stream: AsyncIterable<StreamEvent>): Promise<StreamResult> {
    // The session mangler unescapes the assembled result once (stream events
    // carry raw wire content; per-chunk unescaping would fossilize aliases
    // split across deltas). onChunk/onReasoning below get per-chunk
    // unescaping for display only.
    return this.#streamProcessor.process(stream, {
      onChunk: (content) => this.emitOutput("streaming_chunk", { content }),
      onReasoning: (content) => this.emitOutput("streaming_reasoning_chunk", { content }),
      onToolCallDelta: (tc) => this.emitOutput("tool_call_delta", { ...tc }),
      // Mid-stream retry: the buffers are already cleared (see the onReset
      // ordering contract), so sinks told here can drop their in-flight
      // fragments knowing nothing dead can replay behind them.
      onReset: () => this.emitOutput("stream_reset", {}),
      // A retry is being taken (request or stream phase; the client emits this
      // BEFORE its backoff sleep, never on the final failed attempt): one line on the
      // EXISTING SYSTEM_MESSAGE output event, spoof-safe and truncated by
      // retryNoticeText. Direct sink.emit is this event's house pattern (system_message
      // is deliberately outside EVENT_NAME_MAP; see the wrap-up notice and the bus's
      // lane notices). No Message is created -- the notice is display-side only,
      // never model context, and the session log mirrors no system_message record.
      onRetry: (info) =>
        this.sink?.emit({
          type: OUTPUT_EVENT.SYSTEM_MESSAGE,
          content: retryNoticeText(info),
        }),
      shouldCancel: () => this.cancelled,
    }, this.llmClient.markerMangler);
  }

  #executeTools(toolCalls: ToolCall[], availableToolNames?: string[]) {
    // availableToolNames is the model-visible set from this iteration's request
    // (post PROVIDER_REQUEST), so availability never re-filters the registry.
    return this.#toolExecutor.execute(toolCalls, availableToolNames);
  }

  /**
   * Resume path: execute one held model tool call through the existing
   * ToolExecutor pipeline (model-visible available names, TOOL_BEFORE_EXECUTE
   * barrier, AGENT_TOOL_CONTEXT mounts, fail-closed TOOL_CALL gate including
   * approvals, validation, execution, TOOL_RESULT hooks, and the normal
   * tool-result message/event path). A durable allow verdict lets the gate
   * answer its ask without re-prompting while live deny rules still win; an
   * unanswered approval prompt re-enters the gate so the human is asked.
   */
  async executeResumedToolCall(
    toolCall: ToolCall,
    opts: { durableApproval?: boolean } = {},
  ): Promise<ToolResult[]> {
    const availableToolNames = (await this.getToolDefs()).map((d) => d.function.name);
    const { toolResults } = await this.#toolExecutor.execute(
      [toolCall],
      availableToolNames,
      opts.durableApproval ? { durableApprovals: new Set([toolCall.id]) } : undefined,
    );
    return toolResults;
  }

  /** Use instead of pushing to the message log directly; fires CONTEXT_MESSAGE for extensions.
   *  The returned promise lets the first-run path order its live echo after marker delivery. */
  addMessage(msg: Message): Promise<void> {
    this.context.addMessage(msg);
    return this.hooks.notifyHooks(HOOKS.CONTEXT_MESSAGE, { message: msg, agent: this });
  }

  /** Replace the entire context; fires CONTEXT_REPLACED so extensions can react. */
  replaceContext(newContext: Message[]): void {
    const oldContext = this.context.getMessages();
    this.context.replaceMessages(newContext);
    this.hooks.notifyHooks(HOOKS.CONTEXT_REPLACED, { agent: this, oldContext, newContext });
  }

  /**
   * rewind (undo/rewind/clear): replaces the context and also fires CONTEXT_REWOUND so session persistence checkpoints the log.
   * Awaitable: settling means checkpoint writes are done, so the next message can't race its append past the rewound-context re-appends.
   */
  rewindContext(newContext: Message[]): Promise<void> {
    this.replaceContext(newContext);
    return this.hooks.notifyHooks(HOOKS.CONTEXT_REWOUND, { agent: this, newContext });
  }

  emitOutput(type: EventName, data: Record<string, unknown>): void {
    const eventType = EVENT_NAME_MAP[type];
    const filtered = applyContentFilter(this.hooks, "ui.event", { ...data }, { type });
    if (!filtered || typeof filtered !== "object" || Array.isArray(filtered)) {
      throw new Error(`[content:filter] ui.event handler returned a non-object value for "${type}"`);
    }
    const safeData = filtered as Record<string, unknown>;
    if (this.sink && eventType) {
      this.sink.emit({ type: eventType, ...safeData } as OutputEvent);
    }
    this.hooks.notifyHooks(HOOKS.OUTPUT_EVENT, { type, data: safeData, agent: this });
  }

  /**
   * Switch this agent to a different profile at runtime.
   *
   * Applies the profile's body and tool whitelist,
   * resets the tool blacklist to the profile's (an empty blacklist clears whatever a top-level config carried),
   * updates the manager-profile flag (which gates managerOnly tools like the subagent tools),
   * and switches the model via the model setter when the profile specifies one (so per-model limits and MODEL_CHANGE all update).
   * Replaces the reasoning pin with the profile's own -- none included; a live `/reasoning` override outranks it and survives.
   * A profile declaring a model `group` instead leaves the session model alone (with a warning) -- groups place task workers, not session turns.
   * Invalidates the cached system prompt and tool defs so the next turn rebuilds them from the new profile.
   *
   * Does NOT clear the message log -- callers that want a wipe (e.g. the webui, which asks the user first) call clearContext() separately.
   */
  applyProfile(name: string, profile: SwitchProfile): void {
    this.profileName = name;
    this.profileBody = profile.body || undefined;
    this.toolWhitelist = profile.whitelistTools;
    this.managerProfile = profile.manager === true;
    this.config = this.config || {};
    this.config.blacklistTools = profile.blacklistTools;
    if (profile.group) {
      // Model groups are placed at task spawn (provider-lane admission); a
      // session turn has no placement machinery, so keep the current model.
      logger.warn(
        `[profile ${name}] declares model group '${profile.group}'; groups place task workers only -- keeping session model ${this.#model}`,
      );
    } else if (profile.model && profile.model !== this.#model) {
      this.model = profile.model;
    }
    // Unconditional, not "when declared": a profile with no pin must not wear
    // the previous profile's.
    this.setProfileReasoning(profile.reasoningEffort);
    // The model setter already invalidates both caches when it ran; repeat
    // unconditionally so a same-model switch still rebuilds with the new
    // body (both operations are idempotent).
    this.#toolRegistry.clearToolDefs();
    this.context.clearSystemPrompt();
  }

  /** Clear the entire context; fires CONTEXT_REPLACED and CONTEXT_REWOUND */
  async clearContext(): Promise<void> {
    const oldContext = this.context.getMessages();
    this.context.clear();
    this.iterationCount = 0;
    this.#toolRegistry.clearToolDefs();
    await this.hooks.notifyHooks(HOOKS.CONTEXT_REPLACED, { agent: this, oldContext, newContext: [] });
    await this.hooks.notifyHooks(HOOKS.CONTEXT_REWOUND, { agent: this, newContext: [] });
  }

  /** Cheap per-run check for warm: is any registered tool tagged for the exec plane? */
  #hasWorkerTools(): boolean {
    for (const { metadata } of this.#toolRegistry.getAllWithMetadata()) {
      if (metadata.execution === "worker") return true;
    }
    return false;
  }

  cancel(): void {
    this.cancelled = true;
    if (this.runAbortController && !this.runAbortController.signal.aborted) {
      this.runAbortController.abort();
    }
    // Also interrupt work that outlives the LLM request -- the per-iteration
    // controller is null while tools run (see #runAbort).
    if (this.#runAbort && !this.#runAbort.signal.aborted) {
      this.#runAbort.abort();
    }
  }

  resetCancel(): void {
    this.cancelled = false;
  }

  /**
   * Run-lifetime stop predicate: true when the current run must halt.
   * Either a user cancel (cancel() sets `cancelled` and aborts #runAbort) or the host's abortSignal fired (forwarded into #runAbort at run start).
   * `cancelled` is read because a cancel can land after resetCancel() but before run() wires #runAbort.
   * Call sites that need the reporting reason read `cancelled` beside this predicate (see #prepareIteration).
   */
  shouldStop(): boolean {
    return (
      this.cancelled ||
      (this.#runAbort?.signal.aborted ?? false) ||
      (this.abortSignal?.aborted ?? false)
    );
  }

  /** Tool defs filtered by sandboxMode, maxToolDifficulty, and whitelist/blacklist. */
  async getToolDefs(): Promise<ToolDef[]> {
    const config = this.config;

    // maxToolDifficulty priority: CLI override > model registry > config default.
    const modelEntry = this.#resolveModelEntry();
    const effectiveMaxDifficulty =
      config?.maxToolDifficulty ??
      modelEntry?.maxToolDifficulty ??
      config?.defaultMaxToolDifficulty ??
      undefined;

    let registry = this.#toolRegistry;
    if (config?.sandboxMode || effectiveMaxDifficulty != null || !this.managerProfile) {
      registry = registry.filterByMetadata({
        maxDifficulty: effectiveMaxDifficulty,
        allowSideEffects: !config?.sandboxMode,
        managerToolsEnabled: this.managerProfile,
      });
    }

    if (this.toolWhitelist && this.toolWhitelist.length > 0) {
      registry = registry.filter(this.toolWhitelist, null);
    }
    const blacklistTools = config?.blacklistTools as string[] | undefined;
    if (blacklistTools && blacklistTools.length > 0) {
      registry = registry.filter(null, blacklistTools);
    }

    return registry.getToolDefs();
  }

  #resolveModelEntry(): ModelConfig | undefined {
    return findModelEntry(this.#model, this.modelRegistry);
  }

  getToolNames(): string[] {
    return Array.from(this.#toolRegistry.getAll().map(([name]) => name));
  }

  /** Dispatches via: custom handler → extension hooks → command registry. */
  async executeCommand(cmd: ParsedCommand): Promise<CommandResult | null> {
    return this.commandRegistry.dispatch(cmd, this, this.hooks);
  }

  serialize(): Record<string, unknown> {
    return {
      sessionId: this.sessionId,
      context: this.context.log.toJSON(),
      model: this.model,
      iterationCount: this.iterationCount,
      reasoningEffort: this.reasoningEffort,
    };
  }
}
