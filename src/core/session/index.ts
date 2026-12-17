import crypto from "node:crypto";
import { HOOKS, HookSystem } from "../hooks.ts";
import { MessageBus } from "./message-bus.ts";
import { createTurnLanes, type TurnLanes } from "./turn-lanes.ts";
import { TaskManager } from "./task-manager.ts";
import type { TaskManagerRequiredOptions } from "./task-types.ts";
import type { ProviderHealth } from "./provider-health.ts";
import { OutputEvent } from "../context/output.ts";
import { resolveMessageCut, type ForkCut } from "../context/rewind.ts";
import { AgentError, formatError } from "../error.ts";
import { logger } from "@utils/logger.ts";
import type { CommandRegistryLike, ParsedCommand } from "../commands.ts";
import type { LlmClient } from "../llm-client/client.ts";
import type { CommandResult } from "../extensions/registries.ts";
import type { ProfileManager, SwitchProfile } from "../config/index.ts";
import { getLayerDefault, CONFIG_SCHEMA } from "../config/schema-loader.ts";
import type { Message, ImageAttachment, MessageSource } from "../context/message.ts";
import type { AgentRunResult, ForkSessionFn, ForkSessionResult, NewSessionFn, OutputSink, ReasoningSource } from "../agent.ts";
import type { ModelConfig, ProviderDef } from "../config/providers.ts";
import { ResolvedConfig } from "@core/extensions/types.ts";

export interface AgentLike {
  sessionId: string;
  model: string;
  /** Reasoning effort pinned above the model entry (`/reasoning` override or profile pin); absent = the model's own. */
  reasoningEffort?: string;
  /** The effort the next request will carry plus the rung supplying it (labeling for the webui pill and the /reasoning status); real Agents always carry it. */
  reasoningStatus?: { effort: string | undefined; source: ReasoningSource | null };
  profileName: string | undefined;
  hooks: HookSystem;
  sink: OutputSink | null;
  toolWhitelist: string[] | null;
  profileBody: string | undefined;
  enqueueCallback: ((content: string | Array<Record<string, unknown>>, opts?: { source?: MessageSource; piped?: boolean; clientMessageId?: string; system?: boolean }) => void) | null;
  /** Branch this session (/fork). Set by the owning SessionManager; absent on sessionless agents. */
  forkSession?: ForkSessionFn | null;
  /** Create a fresh session from this one and switch to it (/new). Set by the owning SessionManager; absent on sessionless agents. */
  newSession?: NewSessionFn | null;
  serialize(): Record<string, unknown>;
  applyProfile(name: string, profile: SwitchProfile): void;
  run(
    content: string | Array<Record<string, unknown>>,
    images?: ImageAttachment[],
    opts?: { source?: MessageSource },
  ): Promise<AgentRunResult | undefined>;
  /** Continue an interrupted turn with no new user message (bus continuation turns). */
  continueRun?(): Promise<AgentRunResult | undefined>;
  clearContext(): Promise<void>;
  cancel(): void;
  resetCancel(): void;
  executeCommand(cmd: ParsedCommand): Promise<CommandResult | null>;
  addMessage(msg: Message): void;
  getMessages(): Message[];
  abortSignal?: AbortSignal | null;
  notifyCompletion?(result: string): void;
  /** Inject a steering message (drained between LLM calls). See Agent.steer. */
  steer?(content: string, onDelivered?: () => void, opts?: { id?: string }): void;
  /**
   * The agent's pending steering items -- the queue box's source of truth for
   * a worker session, which owns no MessageBus to track them (an interactive
   * session's bus keeps the same fact in #pendingSteers). Items without an id
   * are in-core injections (a mid-run /skill body), not the user's queue.
   */
  steeringQueue?: Array<{
    content: string | Array<Record<string, unknown>>;
    id?: string;
    system?: boolean;
  }>;
  /** Addressed steering removal/edit (queue cancel/edit). See Agent. */
  removeSteering?(id: string): boolean;
  editSteering?(id: string, content: string | Array<Record<string, unknown>>): boolean;
  commandRegistry?: CommandRegistryLike | null;
  modelRegistry?: Record<string, ModelConfig> | null;
  config?: Record<string, unknown> | null;
}

export interface Serializer {
  serialize(agent: AgentLike): Record<string, unknown> | null;
}

interface SessionEntry {
  agent: AgentLike;
  bus: MessageBus;
  busRunLoop: Promise<unknown>;
  metadata: Record<string, unknown>;
}

export class SessionStore {
  #agents: Map<string, AgentLike>;

  constructor() {
    this.#agents = new Map();
  }

  addAgent(agent: AgentLike): string {
    const sessionId = agent.sessionId || crypto.randomUUID();
    this.#agents.set(sessionId, agent);
    return sessionId;
  }

  getAgent(sessionId: string): AgentLike | undefined {
    return this.#agents.get(sessionId);
  }

  size(): number {
    return this.#agents.size;
  }

  removeAgent(sessionId: string): boolean {
    if (!this.#agents.has(sessionId)) return false;
    this.#agents.delete(sessionId);
    return true;
  }

  agents(): AgentLike[] {
    return Array.from(this.#agents.values());
  }

  sessionIds(): string[] {
    return Array.from(this.#agents.keys());
  }
}

export interface SessionManagerOptions {
  hooks: HookSystem;
  buildAgent: (config: Record<string, unknown>) => Promise<AgentLike>;
  serializer?: Serializer | null;
  initialConfig?: Record<string, unknown>;
  // Owned by SessionManager and passed through buildAgent config, so entry points don't each create one.
  llmClient?: LlmClient;
  modelRegistry?: Record<string, ModelConfig>;
  coreConfig?: Record<string, unknown>;
  // Explicit lane coordinator for hosts that keep their TaskManager outside
  // the manager (webui/ws). taskConfig would build a second one in here.
  turnLanes?: TurnLanes;
  // When provided, SessionManager creates and owns a TaskManager internally.
  taskConfig?: {
    maxIterations: number;
    taskProfile: string;
    lanesPerProvider?: number;
    /** Cross-process lane ledger dir (resolved config: taskLanesDir). */
    lanesDir?: string | null;
    /** Restart sidecar for delegate_task records (resolved config: taskSpawnsPath). */
    spawnLogPath?: string | null;
    /** Resolved default model (resolved config: model): last chain link for task placement. */
    defaultModel?: string | null;
    /** Resolved providerHealthCheckIntervalSecs: task-manager health sweep interval (0 = interval off). */
    healthIntervalSecs?: number;
    /** Resolved healthCheckTimeout: health probe request timeout in seconds. */
    healthCheckTimeoutSecs?: number;
    /** Resolved contextLimit: fallback for the health catalog piggyback's new entries. */
    healthContextLimit?: number;
    /** Resolved profilesPath: profiles dir for task profile loads without a ProfileManager. */
    profilesPath?: string;
  } | null;
  extensions?: unknown;
  profileManager?: ProfileManager;
}

export type SessionEventHandler = (event: OutputEvent) => void;

export class SessionManager {
  #hooks: SessionManagerOptions["hooks"];
  #buildAgent: (config: Record<string, unknown>) => Promise<AgentLike>;
  #serializer: Serializer | null;
  #store: SessionStore;
  #currentSessionId: string | null;
  #sessions: Map<string, SessionEntry>;
  #eventHandlers: Map<string, SessionEventHandler[]>;
  #taskManager: TaskManager | null;
  // Provider-lane coordinator shared by every session bus this manager owns
  // (same taskLanesDir / taskLanesPerProvider as the TaskManager). Null when
  // no taskConfig was given: session turns then run uncoordinated.
  #turnLanes: TurnLanes | null;
  #llmClient: LlmClient | null;
  /** Session ids SESSION_CREATE has already fired for (idempotence guard). */
  #sessionCreateFired = new Set<string>();

  static async create(options: SessionManagerOptions): Promise<SessionManager> {
    const instance = new SessionManager(options);

    if (options.buildAgent) {
      const initialConfig = options.initialConfig || {};
      const agent = await options.buildAgent(initialConfig);
      const sessionId = instance.#store.addAgent(agent);
      instance.#currentSessionId = sessionId;
      await instance.#createSessionEntry(sessionId, agent, initialConfig);
    }

    return instance;
  }

  constructor(options: SessionManagerOptions) {
    this.#hooks = options.hooks;
    this.#serializer = options.serializer || null;
    this.#store = new SessionStore();
    this.#currentSessionId = null;
    this.#sessions = new Map();
    this.#eventHandlers = new Map();
    this.#taskManager = null;
    this.#turnLanes = null;
    this.#llmClient = options.llmClient || null;

    const rawBuildAgent = options.buildAgent;
    this.#buildAgent = async (config: Record<string, unknown>) => {
      const enrichedConfig = { ...config };
      if (this.#llmClient) {
        enrichedConfig.llmClient = this.#llmClient;
      }
      if (options.modelRegistry) {
        enrichedConfig.modelRegistry = options.modelRegistry;
      }
      return rawBuildAgent(enrichedConfig);
    };

    if (options.turnLanes) {
      this.#turnLanes = options.turnLanes;
    } else if (options.taskConfig) {
      // Top-level session turns share the machine-wide lane ledger with task
      // agents: one slot per active turn, resolved model's lane, same caps.
      this.#turnLanes = createTurnLanes({
        lanesDir: options.taskConfig.lanesDir,
        lanesPerProvider: options.taskConfig.lanesPerProvider,
        providerDefs:
          ((options.coreConfig as Record<string, unknown> | undefined)?.providers as
            | ProviderDef[]
            | undefined) ?? [],
      });
    }

    if (options.taskConfig && options.llmClient && options.modelRegistry) {
      this.#taskManager = new TaskManager({
        buildAgent: this.#buildAgent,
        modelRegistry: options.modelRegistry,
        config: options.coreConfig || {},
        maxIterations: options.taskConfig.maxIterations,
        taskProfile: options.taskConfig.taskProfile,
        lanesPerProvider: options.taskConfig.lanesPerProvider,
        lanesDir: options.taskConfig.lanesDir,
        spawnLogPath: options.taskConfig.spawnLogPath ?? null,
        defaultModel: options.taskConfig.defaultModel ?? null,
        healthIntervalSecs: options.taskConfig.healthIntervalSecs,
        healthCheckTimeoutSecs:
          options.taskConfig.healthCheckTimeoutSecs ??
          (getLayerDefault(CONFIG_SCHEMA.healthCheckTimeout) as number),
        healthContextLimit: options.taskConfig.healthContextLimit,
        profilesPath: options.taskConfig.profilesPath,
        profileManager: options.profileManager,
      });

      this.#taskManager.setSessionManager(this);
    }
  }

  async create(config: Record<string, unknown>): Promise<string> {
    const agent = await this.#buildAgent(config);
    const sessionId = this.#store.addAgent(agent);
    this.#currentSessionId = sessionId;
    await this.#createSessionEntry(sessionId, agent, config);
    return sessionId;
  }

  async swap(config: Record<string, unknown>): Promise<AgentLike> {
    const oldAgent = this.#currentSessionId
      ? this.#store.getAgent(this.#currentSessionId)
      : undefined;
    const newAgent = await this.#buildAgent(config);
    this.#store.addAgent(newAgent);
    this.#currentSessionId = newAgent.sessionId;
    await this.#createSessionEntry(newAgent.sessionId, newAgent, config);
    await this.#hooks.notifyHooks(HOOKS.SESSION_SWAP, {
      oldAgent: oldAgent ?? undefined,
      newAgent,
    });
    return newAgent;
  }

  getAgent(): AgentLike | undefined {
    return this.#store.getAgent(this.#currentSessionId!);
  }

  /**
   * Branch a session (/fork command): build a new agent from the source's original build config,
   * copy its non-system messages down to the cut point, and switch this manager to the new session.
   * The cut is a ForkCut: head (everything) or a message-index cut
   * resolved through resolveMessageCut -- the same resolver /rewind runs, so the same #N cuts
   * the same boundary in both. The kept branch ends exactly at the addressed message's answered
   * tool-call block; nothing trails it (stray-free cut, see context/rewind.ts).
   *
   * Kept messages ride `addMessage` (not replaceContext) so CONTEXT_MESSAGE fires and the session-log extension
   * writes the new session's log live -- persistence stays in the extension, so `--no-log` is honored and no core
   * JSONL writer is needed. The source session is untouched, and the copied Message objects carry their
   * visible-index ordinals into the branch: the fork's numbering continues from what the user saw.
   *
   * `sessionId` is stripped from the metadata config: it may carry the `--session` id of a resumed run,
   * and an adopted id would make the fork append to the source's log.
   *
   * The optional `/fork` prompt is NOT enqueued here: each UI enqueues it after re-targeting its
   * channel/socket onto the fork (interactive CLI `.then()`, webui after sessionCreated + replay),
   * so the fork's first output can never fire before anyone is listening. `parseForkArg` is shared.
   */
  async forkSession(
    sourceSessionId: string,
    opts: { cut: ForkCut },
  ): Promise<ForkSessionResult> {
    const entry = this.#sessions.get(sourceSessionId);
    if (!entry) {
      throw new AgentError(`Cannot fork unknown session: ${sourceSessionId}`);
    }
    // UI servers (e.g. the webui ws layer) may call this directly, bypassing the bus's
    // mutatesSession guard; the same invariant applies mid-turn.
    if (entry.bus.isRunning) {
      throw new AgentError(
        `Cannot fork ${sourceSessionId} while the session is running.`,
      );
    }

    const source = entry.agent.getMessages();
    let keptFull: Message[];
    let branchAfter: number | null = null;
    if (opts.cut.kind === "head") {
      keptFull = source;
    } else {
      const cut = resolveMessageCut(source, opts.cut);
      keptFull = cut.kept;
      branchAfter = cut.after;
    }
    const kept = keptFull.filter((m) => m.role !== "system");

    // The fork's own metadata: stripped and copied, so the stored entry never aliases the
    // source's object or carries its sessionId into SESSION_CREATE / later re-forks.
    const forkMeta = { ...entry.metadata, sessionId: undefined };

    // Captured before the swap below so SESSION_SWAP keeps its contract ("who was current
    // before this switch") even though current already points at the fork when it fires.
    const oldAgent = this.#currentSessionId
      ? this.#store.getAgent(this.#currentSessionId)
      : undefined;

    const newAgent = await this.#buildAgent(forkMeta);
    this.#store.addAgent(newAgent);
    // Mirror create(): current points at the new session before SESSION_CREATE fires.
    this.#currentSessionId = newAgent.sessionId;
    await this.#createSessionEntry(newAgent.sessionId, newAgent, forkMeta);

    for (const msg of kept) {
      newAgent.addMessage(msg);
    }

    // The swap switchSession() would have performed, fired the same fire-and-forget way.
    this.#hooks.notifyHooks(HOOKS.SESSION_SWAP, { oldAgent, newAgent });
    return { sessionId: newAgent.sessionId, branchAfter };
  }

  /**
   * Create a fresh session (/new command) from the source session's build config and switch
   * this manager to it. No messages are copied: the new session starts empty. The source
   * stays alive and untouched, reachable the same way as a forked session's source.
   *
   * The source metadata is cloned and `sessionId` stripped (a resumed run's id must not be
   * adopted by the new session, or it would append to the source's log). Ordering mirrors
   * forkSession/create: current points at the new session before SESSION_CREATE fires, and
   * SESSION_SWAP records who was current before the switch.
   */
  async newSession(sourceSessionId: string): Promise<{ sessionId: string }> {
    const entry = this.#sessions.get(sourceSessionId);
    if (!entry) {
      throw new AgentError(`Cannot create a new session from unknown session: ${sourceSessionId}`);
    }
    if (entry.bus.isRunning) {
      throw new AgentError(
        `Cannot create a new session from ${sourceSessionId} while the session is running.`,
      );
    }

    const meta = { ...entry.metadata, sessionId: undefined };
    const oldAgent = this.#currentSessionId
      ? this.#store.getAgent(this.#currentSessionId)
      : undefined;

    const newAgent = await this.#buildAgent(meta);
    const newSessionId = this.#store.addAgent(newAgent);
    this.#currentSessionId = newSessionId;
    await this.#createSessionEntry(newSessionId, newAgent, meta);
    this.#hooks.notifyHooks(HOOKS.SESSION_SWAP, { oldAgent, newAgent });
    return { sessionId: newSessionId };
  }

  getAgentBySessionId(sessionId: string): AgentLike | undefined {
    return this.#store.getAgent(sessionId);
  }

  registerAgent(agent: AgentLike, config?: Record<string, unknown>): string {
    const sessionId = this.#store.addAgent(agent);
    // Don't displace the current session -- a CLI session shouldn't be bumped by a websocket one.
    void this.#createSessionEntry(sessionId, agent, config || {});
    // The mirror of deleteSession's task cascade below: a session coming alive
    // under a known id is where a resumed task's buffered completion lands
    // (a boot-swept orphan's delegating session reattaches by re-creating it).
    this.#taskManager?.flushDeliveries(sessionId);
    return sessionId;
  }

  deleteSession(sessionId: string): boolean {
    const existed = this.#sessions.has(sessionId) || this.#store.getAgent(sessionId) !== undefined;

    const entry = this.#sessions.get(sessionId);
    if (entry) {
      entry.bus.cancel();
      this.#sessions.delete(sessionId);
    }

    // Cascade: abort any subagent tasks this session delegated so they stop
    // burning tokens with no session left to receive their results. Only this
    // session's tasks are interrupted; tasks owned by other sessions survive.
    // (No-op when this SessionManager owns no TaskManager.)
    this.#taskManager?.interruptTasksForSession(sessionId);

    this.#eventHandlers.delete(sessionId);

    // Teardown notice for extensions, fire-and-forget
    if (existed) {
      this.#hooks.notifyHooks(HOOKS.SESSION_END, { sessionId });
    }

    return this.#store.removeAgent(sessionId);
  }

  switchSession(sessionId: string): AgentLike | undefined {
    const agent = this.#store.getAgent(sessionId);
    if (agent) {
      // oldAgent is the previously active session's agent (the contract is
      // "who was current before this switch"), not the switch target.
      const oldAgent = this.#currentSessionId
        ? this.#store.getAgent(this.#currentSessionId)
        : undefined;
      this.#currentSessionId = sessionId;
      this.#hooks.notifyHooks(HOOKS.SESSION_SWAP, {
        oldAgent,
        newAgent: agent,
      });
    }
    return agent;
  }

  sessionId(): string | null {
    return this.#currentSessionId;
  }

  enqueue(
    sessionId: string,
    content: string | Array<Record<string, unknown>>,
    opts?: { steering?: boolean; source?: MessageSource; images?: ImageAttachment[]; clientMessageId?: string },
  ): void {
    const entry = this.#sessions.get(sessionId);
    if (entry) {
      entry.bus.enqueue(content, opts);
    }
  }

  cancel(sessionId: string): void {
    const entry = this.#sessions.get(sessionId);
    if (entry) {
      entry.bus.cancel();
    }
  }

  interrupt(sessionId: string): void {
    const entry = this.#sessions.get(sessionId);
    if (entry) {
      entry.bus.interrupt();
    }
  }

  async executeCommand(
    sessionId: string,
    cmdText: string,
  ): Promise<number | undefined> {
    const entry = this.#sessions.get(sessionId);
    if (entry) {
      return await entry.bus.executeCommand(cmdText);
    }
    return undefined;
  }

  /** Returns an unsubscribe function. */
  onSessionEvents(sessionId: string, handler: SessionEventHandler): () => void {
    if (!this.#eventHandlers.has(sessionId)) {
      this.#eventHandlers.set(sessionId, []);
    }
    const handlers = this.#eventHandlers.get(sessionId)!;
    handlers.push(handler);

    return () => {
      const idx = handlers.indexOf(handler);
      if (idx !== -1) {
        handlers.splice(idx, 1);
        // The empty set reclaims its key: the map must not accumulate one
        // dead entry per ever-subscribed id (worker usage mirrors subscribe
        // and release per task). emitToChannels reads absent like empty, and
        // a later subscribe recreates the set.
        if (handlers.length === 0) {
          this.#eventHandlers.delete(sessionId);
        }
      }
    };
  }

  emitToChannels(sessionId: string, event: OutputEvent): void {
    const handlers = this.#eventHandlers.get(sessionId);

    if (handlers && handlers.length > 0) {
      for (const handler of handlers) {
        try {
          handler(event);
        } catch (e) {
          // A throwing channel handler must not abort the others, but it must
          // not vanish either (AGENTS.md: every catch goes through formatError).
          logger.debug(
            `[session ${sessionId}] channel event handler error: ${formatError(e)}`,
          );
        }
      }
    }
  }

  getSessionInfo(
    sessionId: string,
  ): { id: string; model?: string; profile?: string } | null {
    const agent = this.#store.getAgent(sessionId);
    if (!agent) return null;

    return {
      id: sessionId,
      model: agent.model,
      profile: agent.profileName,
    };
  }

  isSessionRunning(sessionId: string): boolean {
    const entry = this.#sessions.get(sessionId);
    return entry?.bus.isRunning ?? false;
  }

  serialize(): Record<string, unknown> | null {
    const agent = this.getAgent();
    if (!agent) return null;
    if (this.#serializer) {
      return this.#serializer.serialize(agent);
    }
    return agent.serialize();
  }

  getStore(): SessionStore {
    return this.#store;
  }

  sessionIds(): string[] {
    return this.#store.sessionIds();
  }

  sessionCount(): number {
    return this.#store.size();
  }

  /**
   * The one place a session comes into existence: every entry point (static
   * create, instance create, swap, fork, newSession, registerAgent) routes
   * through here, so SESSION_CREATE fires from here and cannot be forgotten by
   * a new one. The guard makes a second fire for the same id a no-op.
   * Returns the hook promise so a caller that must not return before the log
   * header landed can await it; fire-and-forget callers ignore it.
   */
  #createSessionEntry(
    sessionId: string,
    agent: AgentLike,
    config: Record<string, unknown>,
  ): Promise<void> {
    const internalSink = {
      emit: (event: OutputEvent) => {
        this.emitToChannels(sessionId, event);
      },
    };

    const bus = new MessageBus({
      sessionManager: {
        getAgent: () => agent,
      },
      sink: internalSink,
      lanes: this.#turnLanes ?? undefined,
    });

    if (agent.sink === null || agent.sink === undefined) {
      agent.sink = internalSink;
    }

    agent.enqueueCallback = (text, opts) => bus.enqueue(text, opts);
    agent.forkSession = (opts) => this.forkSession(sessionId, opts);
    agent.newSession = () => this.newSession(sessionId);

    const runLoop = bus.run().catch((err: Error) => {
      logger.error(`[session ${sessionId}] bus error: ${formatError(err)}`);
    });

    this.#sessions.set(sessionId, {
      agent,
      bus,
      busRunLoop: runLoop,
      metadata: config,
    });

    if (this.#sessionCreateFired.has(sessionId)) return Promise.resolve();
    this.#sessionCreateFired.add(sessionId);
    return this.#hooks.notifyHooks(HOOKS.SESSION_CREATE, {
      session: this,
      sessionId,
      config,
    });
  }

  /** Exposed for extensions that need direct bus access. */
  getBus(sessionId: string): MessageBus | undefined {
    return this.#sessions.get(sessionId)?.bus;
  }

  getTaskManager(): TaskManager | null {
    return this.#taskManager;
  }

  /** The TaskManager's provider-health registry (null when there is no TaskManager or the feature is off). */
  getProviderHealth(): ProviderHealth | null {
    return this.#taskManager?.providerHealth ?? null;
  }
}

export function buildTaskConfigOptions(
  resolved: ResolvedConfig,
): SessionManagerOptions["taskConfig"] & Omit<TaskManagerRequiredOptions, "buildAgent"> & {
  healthCheckTimeoutSecs: number;
} {
  return {
    maxIterations: resolved.maxIterations,
    taskProfile: resolved.taskProfile || "task-default",
    lanesPerProvider: resolved.taskLanesPerProvider,
    lanesDir: resolved.taskLanesDir,
    spawnLogPath: resolved.taskSpawnsPath,
    defaultModel: resolved.model ?? null,
    healthIntervalSecs: resolved.providerHealthCheckIntervalSecs,
    healthCheckTimeoutSecs:
      resolved.healthCheckTimeout ?? (getLayerDefault(CONFIG_SCHEMA.healthCheckTimeout) as number),
    healthContextLimit: resolved.contextLimit,
    profilesPath: resolved.profilesPath,
  }
}