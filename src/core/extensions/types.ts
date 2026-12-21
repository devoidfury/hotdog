// Contract between core and extensions.

import type { HookSystem, ToolCallRefusal } from "../hooks.ts";
import type { CliSubcommandRegistryLike } from "./registries.ts";

export type {
  GateAction,
  ContextHookResult,
  ProviderRequestHookResult,
  ToolResultHookResult,
  ToolCallRefusal,
  InputHookResult,
  SystemPromptChunk,
} from "../hooks.ts";
import type { ToolRegistry, ToolDef, Tool, ToolMetadata } from "./tool-registry.ts";
import type { ExtensionLoader } from "./extensions.ts";
import type { ServiceRegistry } from "./service-registry.ts";
import type { AgentCommandRegistry, CliSubcommandRegistry } from "./registries.ts";
import type { WireFormatRegistry } from "./wire-format.ts";
import type { RoleMappingRegistry } from "./role-mapping.ts";
import type { ToolResultContent } from "../context/wrappers.ts";
import type { LlmProtocolRegistry } from "../llm-client/protocol.ts";
import type { ConfigRegistry } from "./config.ts";
import type { ModelConfig, ProviderDef } from "../config/providers.ts";
import type { BuildAgentConfig, CliArgv } from "../config/index.ts";
import type { CoreConfigWithExtensions, UploadLimits } from "../config/schema-loader.ts";
import type { ConfigStore } from "../config/store.ts";
import type { Agent } from "../agent.ts";
import type { AgentLike } from "../session/index.ts";
import type { ImageAttachment, Message, MessageSource } from "../context/message.ts";
import type { ParsedCommand } from "../commands.ts";
import type { ContentChannel } from "../content-filter.ts";
import type { ToolContext } from "./tool-context.ts";
export type {
  ToolContext,
  NestedCallInput,
  NestedCallOptions,
  NestedCallResult,
  ExecuteToolCall,
} from "./tool-context.ts";
import type { StreamResult } from "../llm-client/stream-processor.ts";
import type { LlmClient, LlmClientOptions } from "../llm-client/client.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "../error.ts";
import { ProfileDef, ProfileManager } from "../config/profiles.ts";
import { ParsedCliOptions } from "../cli.ts";
import { SessionManager } from "../session/index.ts";
import { CompletionService, CompletionContext } from "../completion.ts";


export interface ExtensionMetadata {
  name: string;
  path?: string;
  provides: string[];
  loadOrder: number;
  description: string;
  dependsOn: string[];
  autoload: boolean;
  /**
   * Hotdog versions this extension was written against (extension.json "sdk"),
   * e.g. ">=0.16". Parsed fail-closed at discovery (malformed = broken manifest);
   * checked at load, where a mismatch warns loudly and loads anyway.
   */
  sdk?: string;
  configSchema: Record<string, unknown> | null;
  cliSubcommands: Array<{
    name: string;
    description: string;
    options: unknown[];
    /** See SubcommandDefinition.skipRemoteModelFetch. */
    skipRemoteModelFetch?: boolean;
  }>;
  cliFlags: Array<{
    short: string | null;
    long: string;
    description: string;
    type: string;
    default: unknown;
    /** Selects the subcommand named after the flag's long form (--prompt -> "prompt"). */
    isSubcommand: boolean;
    /** Consume only as a trailing `<flag> <value>` pair (see CliFlagDef.trailing). */
    trailing: boolean;
    /** Subcommands that declare this trailing flag (see CliFlagDef.subcommands). */
    subcommands?: string[];
  }>;
  services: Record<string, unknown[]>;
  requires: Record<string, unknown[]>;
  /**
   * extension.json exists but could not be read or parsed; all fields above
   * are then defaults. Fatal at getExtensionsToLoad() only if this extension
   * would actually load; extensions excluded by config may keep a broken
   * manifest. A broken manifest cannot disable itself (autoload is read from
   * it, defaulting to true) — fail closed.
   */
  manifestError?: string;
}

// Payload shapes for every standard hook name. Pipeline return types are noted per entry.
export interface HookPayloads {
  "session:create": { session: SessionManager; sessionId: string; config: Record<string, unknown> };
  "session:end": { sessionId: string };
  "session:swap": { oldAgent?: AgentLike; newAgent: AgentLike };
  "session:restoreActive": { agent: Agent; isRestoring: boolean };
  "session:resumeAttempt": {
    agent: Agent;
    sessionId: string;
    /** "auto" = non-user resume (webui reconnect, gateway dial-back); the livelock cap counts only these. */
    origin: "auto" | "manual";
    /** consecutiveAutoResumes AFTER this record lands (the cap's input). */
    consecutiveAutoResumes: number;
  };

  "agent:toolContext": { toolCtx: ToolContext; toolName: string; agent: Agent };

  "model:change": { agent: Agent; oldModel: string; newModel: string };
  "profile:switch": { agent: Agent; fromProfile?: string; toProfile: string };
  "reasoning:change": { agent: Agent; oldEffort: string | null; newEffort: string | null };

  "messages:afterLLM": { response: StreamResult; messages: Message[]; agent: Agent };

  "tools:register": ToolsRegisterPayload;
  "tool:metadata": ToolMetadataPayload;
  // Attribution for calls dispatched through the nested-call entry: the id of
  // the call that dispatched this one. Absent on model-issued calls.
  "tool:beforeExecute": {
    toolCallId: string;
    toolName: string;
    input: string;
    agent: Agent;
    parentToolCallId?: string;
  };
  "services:register": ServiceRegistry;
  "tool:afterExecute": {
    toolCallId: string;
    toolName: string;
    result: unknown;
    input: string;
    agent: Agent;
    success: boolean;
    parentToolCallId?: string;
  };
  "loop:detected": {
    agent: Agent;
    toolName: string;
    kind: "repeat" | "ping_pong";
    streak: number;
    /** 1 = nudge injected, 2 = stronger nudge, 3 = run cancelled. */
    level: number;
  };
  "tool:metrics": {
    toolName: string;
    toolCallId: string;
    durationMs: number;
    success: boolean;
    resultSize: number;
    input: string;
    agent: Agent;
    parentToolCallId?: string;
  };

  "context:message": { message: Message; agent: Agent };
  "context:replaced": { agent: Agent; oldContext: Message[]; newContext: Message[] };
  "context:rewound": { agent: Agent; newContext: Message[] };

  // Returns SystemPromptChunk or SystemPromptChunk[].
  "systemPrompt:build": { agent: Agent };

  "command:dispatch": {
    command: ParsedCommand;
    agent: Agent;
    content?: string;
    error?: string;
    // Numeric bitflags (ACTIONS), not a GateAction string.
    action?: number;
  };
  "commands:register": CommandsRegisterPayload;

  "output:event": { type: string; data: unknown; agent: Agent };

  // Synchronous pipeline; a returned { value } replaces the channel value.
  // Throwing or returning a Promise aborts the chain (fail closed).
  "content:filter": { channel: ContentChannel; value: unknown; meta?: Record<string, unknown> };

  "shutdown:cleanup": unknown;

  "cli:subcommandsRegister": CliSubcommandRegistryLike;
  "cli:argsParsed": { cli: ParsedCliOptions };

  // Adopted from a handler's InputHookResult: `action` ("continue" / "transform" / "handled") plus the replacement `content`.
  // `origin` carries harness provenance (undefined for normal user input);
  // `source: "interactive"` marks the channel, not provenance.
  "input": {
    text: string;
    images?: ImageAttachment[];
    source?: string;
    origin?: MessageSource;
    agent: Agent;
    action?: "continue" | "transform" | "handled";
    content?: string | Array<Record<string, unknown>>;
  };

  // Adopted from a handler's ContextHookResult: a returned `messages` replaces
  // the array for every later handler and for the caller, which reads it back
  // off the payload. Undefined return means no change.
  "context": { messages: Message[]; agent: Agent };

  // Adopted from a handler's GateAction (continue / modify input / block).
  // `toolCtx` is built (and AGENT_TOOL_CONTEXT fired) BEFORE this pipeline
  // runs, so an approval-style gate handler can reach the human through the
  // context's `input` seam. Optional: standalone callers may omit it.
  "tool:call": {
    toolCallId: string;
    toolName: string;
    input: string;
    agent: Agent;
    toolCtx?: ToolContext;
    action?: "continue" | "modify" | "block" | "handled";
    result?: unknown;
    parentToolCallId?: string;
  },

  // Returns ToolResultHookResult ({ result } replaces the result).
  // `toolCtx` is the same instance the `tool:call` gate saw, so a
  // result-mediating handler (e.g. an ask-before-the-model-sees-it redactor)
  // can reach the human through the context's `input` seam.
  // Optional: standalone callers may omit it.
  "tool:result": {
    toolCallId: string;
    toolName: string;
    result: unknown;
    success: boolean;
    input: string;
    agent: Agent;
    toolCtx?: ToolContext;
    parentToolCallId?: string;
  };

  // messages/modelConfig/toolDefs replace their payload field
  "provider:request": ProviderRequestPayload,

  // A handler returns { response } to replace the streamed response.
  // A handler returns { refuseToolCalls } to make core refuse every tool call the
  // response carries: each is paired with a tool result carrying `reason` without
  // executing, `trailingNotice` persists after them as a harness notice, loop continues.
  "provider:response": {
    response: StreamResult;
    modelConfig: ModelConfig;
    agent: Agent;
    refuseToolCalls?: ToolCallRefusal;
  };

  // Fired when an LLM call throws. `params` is the failed call's request, passed
  // through so a handler can mutate it before a retry (the retry reads params back).
  // Returning { retry: true } retries the call exactly once; the second failure propagates.
  "provider:error": {
    error: unknown;
    params: { messages: Message[]; modelConfig: ModelConfig; toolDefs: ToolDef[] };
    agent: Agent;
    retry: boolean;
  };

  "turn:start": {
    turnIndex: number;
    timestamp: number;
    agent: Agent;
    /** "continuation" for continueRun turns (no user message); "input" otherwise. */
    kind?: "input" | "continuation";
  };
  "turn:end": {
    turnIndex: number;
    message: string;
    toolResults: Array<{ toolName: string; input: string; content: ToolResultContent }>;
    stopped: boolean;
    cancelled?: boolean;
    reason?: "completion" | "tool_return" | "continue" | "cancelled" | "error" | "max_iterations" | "empty_response";
    agent: Agent;
    /**
     * Claim the right to enqueue this turn's continuation. First caller wins;
     * a handler whose claim fails must not enqueue (it would double up with
     * the owner). Handlers that clear context + enqueue on TURN_END claim
     * synchronously, before their first await, and register at a priority
     * above continuation followers (see declarative hook priorities).
     */
    claimTurn?: () => boolean;
  };

  "log": { level: string; message: string; metadata?: Record<string, unknown> };

  // Mutable contributions to the webui frontend build; fired by the build at
  // every build (boot + staleness rebuilds). See WebuiBuildPayload.
  "webui:build": WebuiBuildPayload;

  "completion:request": {
    ctx: CompletionContext;
    timeoutMs?: number;
  };
}

// The `core` object passed to every extension's create(core).
export interface CoreContext {
  hooks: HookSystem;
  toolRegistry: ToolRegistry;
  extensions: ExtensionLoader;
  services: ServiceRegistry;
  completion: CompletionService;
  config: CoreConfigWithExtensions;
  cliSubcommandRegistry: CliSubcommandRegistry;
  configRegistry: ConfigRegistry;
  wireFormatRegistry: WireFormatRegistry;
  roleMappingRegistry: RoleMappingRegistry;
  llmProtocolRegistry: LlmProtocolRegistry;

  service(name: string): unknown;

  /** Build an LlmClient from the core config + registries, with per-caller overrides applied last. */
  createLlmClient(overrides?: Partial<LlmClientOptions>): LlmClient;

  // Attached after buildConfig() resolves.
  resolved?: ResolvedConfig;

  /** Owner of the config/resolved surface: createCore-produced cores carry it
   *  and their config/resolved are accessors over store.current(). Optional
   *  on the interface so hand-built test cores keep plain config/resolved
   *  properties and simply omit it. */
  configStore?: ConfigStore;

  /** The parsed CLI bag main() ran with. Captured once at boot so the
   *  config re-resolve keeps honoring the cli layer (argv is fixed for the
   *  process lifetime; dropping it would silently discard flag overrides --
   *  provenance rule). Optional: embedded/test hosts may omit it, in
   *  which case reresolve runs on the file/env layers only. */
  cliArgv?: CliArgv;

  // For subcommand handlers that need to rebuild config at runtime.
  buildConfig?: (cli: Record<string, unknown>) => Promise<{
    resolved: BuildAgentConfig;
    config: CoreConfigWithExtensions;
    modelRegistry: Record<string, ModelConfig>;
    providers: ProviderDef[];
  }>;
}

// Fully resolved config attached to core after buildConfig().
export interface ResolvedConfig {
  baseUrl: string;
  apiKey: string;
  chatTimeout: number;
  /** Health-check (ping) timeout in seconds. */
  healthCheckTimeout?: number;
  /** Streaming inactivity watchdog in seconds (0 disables); schema streamIdleTimeout. */
  streamIdleTimeout?: number;
  /** Provider-pool health sweep interval in seconds (0 disables the interval timer). */
  providerHealthCheckIntervalSecs?: number;
  maxRetries: number;
  maxIterations: number;
  contextLimit: number;
  /** Central tool-result char cap enforced at the executor seam (0 = disabled). */
  maxToolResultChars?: number;

  /** Resolved model, or null when no layer supplies one (agent creation fails with a ConfigError). */
  model: string | null;
  modelRegistry: Record<string, ModelConfig>;
  profileName: string;
  profileDef?: ProfileDef;
  profileBody?: string;
  activeProvider?: string;
  configDir?: string;

  stream?: boolean;
  hideTools?: boolean;
  hideThinking?: boolean;
  showTokenUse?: boolean;
  /** CLI display format for tool calls. */
  toolCallDisplayFormat?: string;
  /** Global default WireFormat registry name (CLI > config > "xml"). */
  modelWireFormat?: string;
  /** Global default RoleMapping registry name (CLI > config > "system-first"). */
  modelRoleMapping?: string;
  toolOutputFmt?: string;
  taskProfile?: string;
  /** Concurrent task agents allowed per provider lane. */
  taskLanesPerProvider?: number;
  /**
   * Size ceilings for user-supplied content (webui uploads, @refs). Root schema
   * key (core.config.json uploadLimits; legacy fileAttachment.* alias): always
   * resolved by resolveAll, independent of which extensions are enabled.
   */
  uploadLimits: UploadLimits;
  /** Execution plane for tools tagged `execution: "worker"`. */
  toolExec?: "worker" | "inline";
  /** Fence policy for pooled executors: probe = jail when the platform supports it (bwrap on Linux, seatbelt on macOS), off = plain spawn. */
  execFence?: "off" | "probe";
  /** Directory for the cross-process lane slot ledger (taskLanesPerProvider is machine-wide when set). */
  taskLanesDir?: string;
  /** Append-only restart sidecar for delegate_task records (JSONL in the data dir). */
  taskSpawnsPath?: string;
  /** Named model groups for fanout delegation: name -> model members (bare or provider/qualified). */
  modelGroups?: Record<string, string[]>;
  profilesPath?: string;
  /** OpenAI-compatible audio transcriptions endpoint (schema sttUrl); null disables speech-to-text. */
  sttUrl?: string | null;
  /** Model name sent to the STT endpoint (schema sttModel). */
  sttModel?: string | null;

  profileManager?: ProfileManager;

  /** Loaded system prompt template text (resolved from templatePath/configDir). */
  systemPromptTemplate?: string;

  /** Concrete absolute workspace roots (expanded from workspace.paths). */
  workspaceRoots?: string[];
  /** Resolved workspace.deny rules; an explicit [] disables the denylist. */
  workspaceDeny?: readonly string[];

  [key: string]: unknown;
}

// Shape of the object an extension's create() returns. Handlers are keyed by
// hook name and receive the typed payload for that hook.
export type ExtensionInstance = {
  hooks?: {
    [K in keyof HookPayloads]?: (payload: HookPayloads[K]) => void | Promise<void> | unknown;
  };

  /**
   * Ordering for declarative hooks above: higher priority runs first
   * (default 0, ties keep load order). Used where a handler must act before
   * same-hook peers — e.g. handoff claims the turn before the loop checks.
   */
  hookPriorities?: Partial<Record<keyof HookPayloads, number>>;

  shutdown?: () => Promise<void>;

  /**
   * Status panel for diagnostic surfaces (`hotdog info` today; the webui and
   * interactive CLI can render the same shape later). Computed on demand, so
   * the values reflect the loaded extension rather than a snapshot.
   */
  infoPanel?: () => ExtensionInfoPanel;

  // Legacy tool registration method.
  registerTools?: (registry: ToolRegistry) => Promise<void>;

  [key: string]: unknown;
};

/**
 * A panel field value. Typed so surfaces can render each kind properly
 * (counts stay numbers, lists stay lists); no pre-formatted strings.
 */
export type InfoValue = string | number | boolean | string[] | null;

/** A named group of fields. No title means the panel's main block. */
export interface InfoSection {
  title?: string;
  fields: Array<{ key: string; value: InfoValue }>;
}

/**
 * A read-only slice of an extension's runtime state, contributed to status
 * surfaces. The extension decides what is worth reporting and computes it as
 * structured values; every display decision (label case, units, alignment)
 * belongs to the surface rendering it.
 */
export interface ExtensionInfoPanel {
  /** Panel identity: heading in text output, key under `extensions` in JSON. */
  name: string;
  sections: InfoSection[];
  /** Optional larger machine-readable payload (e.g. the full list of skills). */
  detail?: unknown;
}

export interface ToolsRegisterPayload {
  register(name: string, tool: Tool): void;
  getAll(): [string, Tool][];
}

/**
 * Mutable contributions an extension adds to the webui frontend build.
 * Fired at every build (boot + staleness rebuilds); handlers fill the arrays
 * in place, mirroring how TOOLS_REGISTER handlers mutate their registry. A
 * contribution whose file is missing or unreadable is dropped at collection
 * with a warn log -- the build proceeds without it, the server is unaffected.
 */
export interface WebuiBuildPayload {
  /** The webui extension's ui directory (absolute). */
  uiDir: string;
  /** Extra bundle entrypoints (absolute paths). Each is bundled alongside
   *  the app and lands as its own /assets/<name>-<hash>.js chunk. */
  entrypoints: string[];
  /** Static asset contributions, served verbatim (no bundling) at
   *  /assets/<path>. `file` is the source file on disk. */
  assets: Array<{ path: string; file: string }>;
}

// Fired after all tools are registered.
export interface ToolMetadataPayload {
  tools: Map<string, ToolMetadata | undefined>;
}

// Fired before each LLM request; handlers can replace any field.
export interface ProviderRequestPayload {
  messages: Message[];
  modelConfig: ModelConfig;
  toolDefs: ToolDef[];
  agent: Agent;
}

export interface CommandsRegisterPayload {
  registry: AgentCommandRegistry;
  agent: Agent;
}

/**
 * A config knob held across a use boundary: either a
 * PINNED scalar -- hosts that never boot the config pass the value itself and
 * answer byte-identically forever (the pooled runner's wire snapshot, plain-
 * scalar test doubles) -- or a READER re-evaluated at each use. Live hosts
 * pass `() => getExtensionConfig(core, key).<field>` (or a `core.resolved`
 * read) so every execute answers from the current store generation.
 */
export type ConfigKnob<T> = T | (() => T);

/** Resolve a ConfigKnob at the point of use. A function knob is called; a
 *  scalar knob (including undefined, for optional knobs) answers as-is. */
export function readKnob<T>(knob: ConfigKnob<T>): T {
  return typeof knob === "function" ? (knob as () => T)() : knob;
}

// Extract an extension's config block from core.config. If a schema is
// registered for the key, the value is validated and a warning logged on mismatch.
// Call it at the point of use; a block captured at `create()` time belongs to that generation.
export function getExtensionConfig<T = Record<string, unknown>>(
  core: CoreContext,
  key: string,
): T {
  const block = core.config?.[key];

  if (core.configRegistry) {
    const result = core.configRegistry.validateConfigByKey(key, block);
    if (!result.valid) {
      logger.warn(
        `[config] Extension config "${key}" validation failed: ${result.errors.join("; ")} ` +
        `— config may be ignored or have unexpected values`,
      );
    }
  }

  if (block && typeof block === "object" && !Array.isArray(block)) {
    return block as T;
  }
  return {} as T;
}

export function getConfigSchemaProperties<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  configSchema: Record<string, unknown> | null | undefined,
  key: string,
): T {
  const block = configSchema?.[key];
  if (block && typeof block === "object" && !Array.isArray(block)) {
    const props = (block as Record<string, unknown>).properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      return props as T;
    }
  }
  return {} as T;
}

export function getConfigDefault<T = unknown>(
  props: Record<string, unknown>,
  propName: string,
): T | undefined {
  const prop = props[propName];
  if (prop && typeof prop === "object" && !Array.isArray(prop)) {
    const defaultVal = (prop as Record<string, unknown>).default;
    // null means "no default", so it can't clobber a user-provided value
    if (defaultVal === null) return undefined;
    return defaultVal as T | undefined;
  }
}

/**
 * Collect info panels from loaded extensions. Status surfaces (hotdog info,
 * and later the webui / interactive CLI) call this instead of reaching into
 * individual extension instances, so nothing outside an extension needs to
 * know how that extension computes its own state.
 *
 * A panel that throws is reported and skipped: one broken extension must not
 * take the diagnostics command down with it.
 */
export function collectInfoPanels(
  extensions: { all(): Iterable<[string, unknown]> } | null | undefined,
): ExtensionInfoPanel[] {
  const panels: ExtensionInfoPanel[] = [];
  if (!extensions) return panels;

  for (const [name, instance] of extensions.all()) {
    const build = (instance as ExtensionInstance | null | undefined)?.infoPanel;
    if (typeof build !== "function") continue;
    try {
      const panel = build.call(instance);
      if (panel && typeof panel.name === "string" && Array.isArray(panel.sections)) {
        panels.push(panel);
      }
    } catch (e: unknown) {
      logger.warn(`[info] Extension '${name}' info panel failed: ${formatError(e)}`);
    }
  }

  return panels;
}
