import { logger } from "@utils/logger.ts";
import { sleep } from "@utils/promise.ts";
import { HOOKS } from "../hooks.ts";
import { Message, contentToText } from "../context/message.ts";
import { OUTPUT_EVENT, type OutputEvent, type QueuedItemView } from "../context/output.ts";
import { formatError } from "../error.ts";
import { ProfileManager } from "../config/profiles.ts";
import { type CoreConfigWithExtensions } from "../config/schema-loader.ts";
import type { ProviderDef } from "../config/providers.ts";
import {
  laneKeyOf,
  makeLaneCaps,
  makeRunningPeeker,
} from "./model-resolver.ts";
import { LaneLedger } from "./lane-ledger.ts";
import { SpawnLog, type LineageRecord, type OrphanedTask } from "./spawn-log.ts";
import { LOG_SOURCE, readSessionEntries, trySessionPath } from "./session-log.ts";
import { resolveLanesRetryMs } from "./turn-lanes.ts";
import { makeProviderHealth, type ProviderHealth } from "./provider-health.ts";
import { TaskScheduler } from "./task-scheduler.ts";
import { TaskExecution } from "./task-execution.ts";
import type { AgentLike } from "./index.ts";

import {
  TASK_STATUS,
  MAX_TERMINAL_TASKS,
  TaskHandle,
  describeTask,
  isTerminalStatus,
  type TaskStatus,
  type TaskInfo,
  type TaskObserverEvent,
  type TaskObserver,
  type TurnResult,
  type TaskCompletion,
  type TurnPrompt,
  type ResumeOutcome,
  type ResumeStatus,
  type TaskEntry,
  type SpawnPlan,
  type SpawnTaskOptions,
  type TaskManagerOptions,
  type TaskManagerRequiredOptions,
  type TaskManagerSessionManager,
  type WorkerSessionStartedInfo,
} from "./task-types.ts";


/**
 * The notice's heading word follows the task's terminal status: a heading
 * that says "completed" about an aborted or failed task contradicts its own
 * body ("Task aborted") and reads as a harness bug (owner ruling
 * 2026-12-08). Unset stays "completed": the callers that predate statuses
 * (workflow run summaries) mean completion, and delivery only ever fires on
 * a terminal transition.
 */
function noticeWordForStatus(status: TaskStatus | undefined): string {
  switch (status) {
    case TASK_STATUS.FAILED:
      return "failed";
    case TASK_STATUS.CANCELLED:
      return "aborted";
    default:
      return "completed";
  }
}

export class TaskManager {
  #buildAgent: (config: Record<string, unknown>) => Promise<AgentLike>;
  #config: CoreConfigWithExtensions;
  #sessionManager: TaskManagerSessionManager | null;
  #maxIterations: number;
  /** Lane placement + admission for spawned tasks (caps, ledger, planning, health). */
  #scheduler: TaskScheduler;
  /** Turn execution for started tasks (build, drive, finalize). */
  #execution: TaskExecution;
  // Terminal tasks keep a slim record (no agent) so a long-lived manager --
  // the webui TaskManager outlives every session -- does not pin each dead
  // task's full Agent/context forever. See #finalizeTurn for the release point.
  // The slim records are themselves bounded: only the most recent
  // MAX_TERMINAL_TASKS terminal entries survive (see #evictTerminalTasks).
  #tasks: Map<string, TaskEntry>;
  /** Restart sidecar for delegate_task records (null: disabled). */
  #spawnLog: SpawnLog | null;
  /**
   * Delegating sessions a resume armed (resumeOrphaned): their task results
   * BUFFER in #pendingDeliveries while the session has no bus, instead of
   * dropping. A boot sweep re-dispatches before the human is back, so the
   * resumed manager is normally cold; the result waits for its own session,
   * never lands on whoever attaches next.
   */
  #resumeTargets = new Set<string>();
  #pendingDeliveries = new Map<string, Array<Array<Record<string, unknown>>>>();
  #profileManager: ProfileManager | undefined;
  /** External observer (websocket/webui relay); null = task agents stay silent. */
  #observer: TaskObserver | null = null;
  /** Follow-up -> pending-question answer seam (null: plain steer only). */
  #resolvePendingQuestion: ((sessionId: string, text: string) => boolean) | null;
  /** Host seam: release a held worker question WITHOUT answering it
   *  (null: no bridge to release through). See TaskManagerOptions.releaseWorkerQuestion. */
  #releaseWorkerQuestion: ((sessionId: string, reason: string) => boolean) | null = null;
  /** Host seam: worker-session row birth at the recordAgentSession site
   *  (null: no host row table). See TaskManagerOptions.onWorkerSessionStarted. */
  #onWorkerSessionStarted: ((info: WorkerSessionStartedInfo) => void) | null = null;
  /** Monotonic worker steer id counter (the queue box's cancel/edit
   *  addressing). Same `q<N>` grammar the bus mints for its own items; the
   *  frames carry the session, so the two counters never meet. */
  #steerSeq = 0;

  constructor(options: TaskManagerOptions & TaskManagerRequiredOptions) {
    this.#buildAgent = options.buildAgent;
    const modelRegistry = options.modelRegistry || {};
    this.#config = options.config || {};
    this.#sessionManager = options.sessionManager || null;
    this.#maxIterations = options.maxIterations;
    const providerDefs =
      ((options.config as Record<string, unknown>).providers as ProviderDef[]) ?? [];
    const peekLoaded =
      options.runningPeek ??
      makeRunningPeeker(providerDefs, {
        baseUrl: (options.config as Record<string, unknown>).baseUrl as string | undefined,
        apiKey: (options.config as Record<string, unknown>).apiKey as string | undefined,
      });
    // modelGroups rides the config bag like providers, but as a READER:
    // the scheduler calls it per placement, so no generation's map object is
    // ever pinned. Hosts holding a live core inject an accessor-backed
    // reader (websocket/server.ts); the default re-reads this manager's own
    // bag per placement -- bag IDENTITY stays boot-pinned like every other
    // TaskManager ctor option (P9) until the composition roots pass readers.
    const getModelGroups =
      options.getModelGroups ??
      (() => ((this.#config as Record<string, unknown>).modelGroups as Record<string, string[]>) ?? {});
    // Per-lane caps: the global lanesPerProvider (taskLanesPerProvider) is the  fleet default;
    // a numeric provider taskLanes overrides it for that lane only. Both normalize below 1 to unlimited (shared with session turns).
    const laneCaps = makeLaneCaps(options.lanesPerProvider, providerDefs);
    const buildDefaultModel =
      typeof options.defaultModel === "string" ? options.defaultModel.trim() : "";
    const noSpread = new Set(
      providerDefs
        .filter((p) => (p as { noSpread?: boolean }).noSpread === true)
        .map((p) => p.name),
    );
    const lanes = options.lanesDir ? new LaneLedger({ dir: options.lanesDir }) : null;
    logger.debug(
      `[lanes] TaskManager placement: lanesPerProvider=${options.lanesPerProvider ?? "unset(=unlimited)"} ` +
        `lanesDir=${options.lanesDir ?? "unset(=process-local caps only)"} ` +
        `providerOverrides=${
          providerDefs
            .filter((p) => typeof (p as { taskLanes?: unknown }).taskLanes === "number")
            .map((p) => `${p.name}=${(p as { taskLanes?: number }).taskLanes}`)
            .join(",") || "none"
        }`,
    );
    const lanesRetryMs = resolveLanesRetryMs(options);
    this.#tasks = new Map();
    this.#spawnLog = options.spawnLogPath
      ? new SpawnLog(options.spawnLogPath, options.spawnLogPidAlive)
      : null;
    this.#profileManager = options.profileManager;
    this.#resolvePendingQuestion = options.resolvePendingQuestion ?? null;
    this.#releaseWorkerQuestion = options.releaseWorkerQuestion ?? null;
    this.#onWorkerSessionStarted = options.onWorkerSessionStarted ?? null;
    // One health registry per manager: explicit injection wins (shared / test seams),
    // explicit null opts out, otherwise build one. The interval gates only the
    // TIMER inside makeProviderHealth, so a 0 interval keeps failure-driven demotion
    // and placement filtering alive. The recovered callback re-admits queued tasks when
    // a provider comes back -- nothing else calls the admit scan on a pure health transition.
    const providerHealth =
      options.providerHealth !== undefined
        ? options.providerHealth
        : makeProviderHealth({
            providers: providerDefs,
            globals: {
              baseUrl: options.config.baseUrl,
              apiKey: options.config.apiKey,
            },
            intervalMs: (options.healthIntervalSecs ?? 0) * 1000,
            timeoutMs: options.healthCheckTimeoutSecs * 1000,
            modelRegistry,
            contextLimit: options.healthContextLimit,
            onRecover: () => this.#scheduler.retryQueued(),
          });
    this.#scheduler = new TaskScheduler({
      env: {
        tasks: () => this.#tasks.values(),
        sessionManager: () => this.#sessionManager,
      },
      taskProfile: options.taskProfile,
      profileManager: options.profileManager,
      // The scheduler's profile-file branch needs the resolved profiles dir;
      // the explicit option wins, else the value riding the config bag.
      profilesPath: options.profilesPath ?? this.#config.profilesPath,
      modelRegistry,
      laneCaps,
      buildDefaultModel,
      peekLoaded,
      modelGroups: getModelGroups,
      noSpread,
      lanes,
      lanesRetryMs,
      providerHealth,
    });
    this.#execution = new TaskExecution({
      setStatus: (entry, status) => this.#setStatus(entry, status),
      notifyTask: (entry) => this.#notify({ kind: "task", task: this.#infoOf(entry) }),
      recordAgentSession: (entry) => {
        // Every spawn line rides the sidecar now (parked ones marked), so
        // every built agent answers too -- the lineage join is honest for
        // engine workers just like delegate ones.
        if (typeof entry.agentSessionId === "string") {
          this.#spawnLog?.recordAgent(entry.taskId, entry.agentSessionId);
        }
        this.#notifyWorkerSessionStarted(entry);
      },
      buildAgent: (config) => this.#buildAgent(config),
      scheduler: this.#scheduler,
    });
  }

  setSessionManager(sessionManager: TaskManagerSessionManager): void {
    this.#sessionManager = sessionManager;
  }

  /** The health registry this manager consults for placement (null when the feature is off). */
  get providerHealth(): ProviderHealth | null {
    return this.#scheduler.providerHealth;
  }

  /** Re-run the admission pass (health recovery callback, tests). Semantics in TaskScheduler.retryQueued. */
  retryQueued(): void {
    this.#scheduler.retryQueued();
  }

  /** Release the health sweep timer, if this manager built one. */
  stop(): void {
    this.#scheduler.stop();
  }

  /**
   * Attach (or detach with null) the per-task observer. Late attaches receive nothing retroactively;
   * callers wanting history use listTasks().
   */
  setObserver(observer: TaskObserver | null): void {
    this.#observer = observer;
  }

  #notify(event: TaskObserverEvent): void {
    const observer = this.#observer;
    if (!observer) return;
    try {
      observer(event);
    } catch (e: unknown) {
      // A faulty relay (e.g. a closed socket serializer) must not disturb
      // task execution.
      const id = event.kind === "task" ? event.task.taskId : event.taskId;
      logger.error(`[task ${id}] task observer threw: ${formatError(e)}`);
    }
  }

  /**
   * Fire the worker-session seam (TaskManagerOptions.onWorkerSessionStarted).
   * Guarded exactly like the observer relay above: a throwing host must not
   * disturb task execution.
   */
  #notifyWorkerSessionStarted(entry: TaskEntry): void {
    const relay = this.#onWorkerSessionStarted;
    if (!relay || typeof entry.agentSessionId !== "string") return;
    try {
      relay({
        taskId: entry.taskId,
        workerSid: entry.agentSessionId,
        managerSid: entry.sessionId,
        profile:
          typeof entry.agentConfig.profileName === "string"
            ? entry.agentConfig.profileName
            : "",
        // The LIVE accessor: reads entry.agent each call, so it goes null
        // exactly when finalizeTurn releases the agent (the log becomes the
        // only transcript source).
        getAgent: () => entry.agent,
      });
    } catch (e: unknown) {
      logger.error(
        `[task ${entry.taskId}] onWorkerSessionStarted threw: ${formatError(e)}`,
      );
    }
  }

  #infoOf(entry: TaskEntry): TaskInfo {
    return {
      taskId: entry.taskId,
      description: entry.description,
      sessionId: entry.sessionId,
      // Additive display fields (omit-when-absent keeps old wire frames
      // byte-identical): the worker's durable-log key + the engine run dir +
      // the resolved profile name (stamped with agentConfig after planning;
      // a planning-window snapshot simply carries no key).
      ...(entry.agentSessionId !== null ? { agentSessionId: entry.agentSessionId } : {}),
      ...(entry.runDir !== null ? { runDir: entry.runDir } : {}),
      ...(typeof entry.agentConfig.profileName === "string" && entry.agentConfig.profileName !== ""
        ? { profile: entry.agentConfig.profileName }
        : {}),
      status: entry.statusRef.value,
      createdAt: entry.createdAt,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      activeMs: entry.activeMs,
      inRun: entry.inRun,
      turnStartedAt: entry.turnStartedAt,
      // Worker-question badge (R4's nested-row badge): mirrors
      // entry.questionYielded; the ask/settle hooks notify on a real flip so
      // manager-scoped TASK_UPDATE frames carry it onto the nested row.
      questionPending: entry.questionYielded,
    };
  }

  /**
   * The single status write point: records started/ended timestamps and notifies
   * the observer on every change. Direct `statusRef.value =` is a bug -- it skips both.
   */
  #setStatus(entry: TaskEntry, status: TaskStatus): void {
    if (entry.statusRef.value === status) return;
    entry.statusRef.value = status;
    const now = Date.now();
    if (status === TASK_STATUS.RUNNING) {
      if (entry.startedAt === null) entry.startedAt = now;
    } else if (isTerminalStatus(status)) {
      entry.endedAt = now;
      // A terminal transition can cut across an in-flight turn (synthesized
      // cancels, release races): bank the partial turn so the terminal
      // snapshot's activeMs is complete and frozen (the guarded bank in
      // #driveTurn then skips).
      if (entry.turnStartedAt !== null) {
        entry.activeMs += Math.max(0, now - entry.turnStartedAt);
        entry.turnStartedAt = null;
        entry.inRun = false;
      }
      // A terminal transition kills the question wait too (bare interruptTask,
      // the manager-delete cascade -- any terminal race ahead of the settle):
      // clear the badge BEFORE this notify so the terminal frame and every
      // retained snapshot carry questionPending false. The settle hook's
      // flip-back can never run here (#entryBySession matches RUNNING entries
      // only), and the lane stays #finalizeTurn-owned -- the late bridge
      // resolution then early-returns on the cleared flag, exactly-once
      // untouched.
      entry.questionYielded = false;
    }
    this.#notify({ kind: "task", task: this.#infoOf(entry) });
    // One status write point = one sweep point: every terminal transition
    // (natural finish, queued cancel, parked cancel) passes through here,
    // so the terminal-record bound holds at all times.
    if (isTerminalStatus(status)) {
      // Restart sidecar: the end line for this lifetime's spawn. Parked
      // (engine) spawns are recorded too: the end line closes their LINEAGE
      // record (the sidebar needs the outcome); orphans() ignores parked
      // records either way (the run journal reconciles the run).
      this.#spawnLog?.recordEnd(entry.taskId, status);
      this.#evictTerminalTasks();
      // A terminal task has no turn left to drain steering, so anything still
      // parked in its agent's queue is undeliverable: re-attest the worker's
      // queue box empty instead of leaving a row that claims a steer the model
      // will never see.
      if (this.#workerSteerView(entry.agent).length > 0) this.#emitWorkerQueue(entry, []);
    }
  }

  /**
   * Enforce MAX_TERMINAL_TASKS: drop the terminal records that ended earliest.
   * Sorting by endedAt keeps a long-running task's record after its late finish --
   * "most recent" means most recently ENDED, which is what follow-ups/status queries on finished work actually target.
   * The entry that just turned terminal has the freshest endedAt, so it is evicted by its own sweep only on an exact tie --
   * and an evicted id reads like a post-restart id, so the worst case is a just-finished task aging out a few ms early.
   */
  #evictTerminalTasks(): void {
    let terminal = 0;
    for (const entry of this.#tasks.values()) {
      if (isTerminalStatus(entry.statusRef.value)) terminal++;
    }
    if (terminal <= MAX_TERMINAL_TASKS) return;
    const victims: Array<{ id: string; endedAt: number; order: number }> = [];
    let order = 0;
    for (const [id, entry] of this.#tasks) {
      if (isTerminalStatus(entry.statusRef.value)) {
        victims.push({ id, endedAt: entry.endedAt ?? 0, order: order++ });
      } else {
        order++;
      }
    }
    victims.sort((a, b) => a.endedAt - b.endedAt || a.order - b.order);
    for (const victim of victims) {
      if (terminal <= MAX_TERMINAL_TASKS) break;
      this.#tasks.delete(victim.id);
      terminal--;
    }
  }

  /** Snapshot of every task the registry still holds (terminal ones included). */
  listTasks(): TaskInfo[] {
    return Array.from(this.#tasks.values(), (entry) => this.#infoOf(entry));
  }

  /** Worker agent's session for a known task (null: agent released or never
   * built); undefined for unknown ids. Pending questions live under the
   * worker's session, not the delegating one, so terminal cleanup must key
   * on this. Set is guaranteed at terminal-event time: #finalizeTurn and
   * #interruptEntry notify before nulling entry.agent. */
  getTaskAgentSession(taskId: string): string | null | undefined {
    const entry = this.#tasks.get(taskId);
    if (!entry) return undefined;
    return entry.agent ? entry.agent.sessionId : null;
  }

  /**
   * Read-only working probe for worker rows: is the task whose
   * WORKER runs under this agent session mid-turn? Workers never enter the
   * private SessionManager, so the webui's `working` source
   * (isSessionRunning) cannot answer for them -- the task's inRun is the
   * exact same fact (set/cleared around every worker turn). null = no
   * RUNNING task owns this worker sid (released, terminal, or unknown).
   */
  taskWorkingForAgentSession(agentSessionId: string): boolean | null {
    for (const entry of this.#tasks.values()) {
      if (entry.statusRef.value !== TASK_STATUS.RUNNING) continue;
      const sid = entry.agent?.sessionId ?? entry.agentSessionId;
      if (sid === agentSessionId) return entry.inRun;
    }
    return null;
  }

  #liveWorkerProbe: ((taskId: string) => string | null) | null = null;

  /**
   * Host seam for the workflow re-dispatch guard: which worker SESSION is
   * live in this process for a task id. The session book (the websocket
   * registry) is the only live-session oracle -- the task book dies with the
   * process, and a restart-adopted worker runs without any TaskManager
   * entry. Hosts without a session book (CLI) leave it unset; the probe
   * then answers nothing and the guard stays dormant (documented limit).
   */
  setLiveWorkerProbe(probe: ((taskId: string) => string | null) | null): void {
    this.#liveWorkerProbe = probe;
  }

  /** The probe's answer for a task id (null: nothing live, or no probe). */
  liveWorkerForTask(taskId: string): string | null {
    return this.#liveWorkerProbe?.(taskId) ?? null;
  }



  /** Exposed for extensions. */
  get config(): Record<string, unknown> {
    return this.#config;
  }

  /** Exposed for extensions. */
  get profileManager(): ProfileManager | undefined {
    return this.#profileManager;
  }

  /**
   * Deliver a background-work completion to a session as a trusted harness
   * message. PUBLIC API for extensions owning async work on the
   * task-completion path (workflow runs; the task agents below) -- the
   * framing here (harness source, model-authored body wrapped `untrusted`) is
   * the security boundary and must not be reimplemented.
   *
   * `delivery` is the delegating session captured at dispatch; with no
   * routable target the result lands on the current agent's context.
   *
   * Bus delivery STEERS (the completion joins the running turn instead of
   * waiting for a run-loop slot) and carries the system tag (never shown in
   * the user's queue box, never cancel/editable). The no-bus fallback below
   * appends directly -- no queue, no box.
   */
  deliverTaskCompletion(
    taskId: string | null,
    result: string,
    delivery: { sessionId: string } | null = null,
    status?: TaskStatus,
  ): void {
    const content: Array<Record<string, unknown>> = [
      { type: "text", text: `## Task ${taskId} ${noticeWordForStatus(status)}\n` },
      { type: "untrusted", text: result },
    ];

    // Route to the bus of the session that owns the agent which spawned the
    // task. A "last-known bus" fallback is NOT safe: in multi-session setups
    // it can be a different (even unrelated) session.
    if (delivery && this.#sessionManager?.getBus) {
      const bus = this.#sessionManager.getBus(delivery.sessionId);
      if (bus) {
        // Steering: the owner's ruling -- a completion must not wait for the
        // manager's current run to end end-to-end (the plain-queue slot is
        // exactly that wait). The system tag keeps the notice out of the
        // user's queue box; it stays cancel/edit-proof there.
        bus.enqueue(content, { source: "harness", steering: true, system: true });
        return;
      }
      // A RESUMED task's delegating session is usually cold: the boot sweep
      // re-dispatches before anyone reattaches, and the result must wait for
      // that session's bus instead of dropping (see flushDeliveries). Only
      // resumes arm this; every other target keeps the drop below.
      if (this.#resumeTargets.has(delivery.sessionId)) {
        const pending = this.#pendingDeliveries.get(delivery.sessionId) ?? [];
        pending.push(content);
        this.#pendingDeliveries.set(delivery.sessionId, pending);
        logger.info(
          `[task ${taskId}] delegating session ${delivery.sessionId} has no bus yet; buffering the result until it reattaches`,
        );
        return;
      }
      // The delegating session is gone (deleted, or the delegator owns no
      // session entry, e.g. a nested task agent). Misdelivery to an
      // unrelated session is worse than dropping the result, so drop it.
      logger.warn(
        `[task ${taskId}] delegating session ${delivery.sessionId} has no bus; dropping task result`,
      );
      return;
    }

    // No routable delivery target (no delegating session captured, or the
    // session manager exposes no getBus — e.g. a harness without session
    // entries): append directly to the current agent's context.
    // Enqueue-only when a bus exists: the bus run loop appends via
    // agent.run(), so also addMessage()-ing would inject the result twice.
    const agent = this.#sessionManager?.getAgent();
    if (agent) {
      agent.addMessage(
        new Message({
          role: "harness",
          content,
          source: "harness",
        }),
      );
    }
  }

  async spawnTask(
    taskId: string,
    taskDescription: TurnPrompt,
    options: SpawnTaskOptions = {} as SpawnTaskOptions,
  ): Promise<TaskHandle> {
    // A live id collision would silently replace the registry entry: the
    // orphaned task keeps running but becomes unaddressable (status/interrupt/
    // steer hit the new entry). Refuse loud, before registration, like pin
    // failures. Terminal ids stay reusable (slim records, long-lived webui
    // managers: "task-1" in a new session must not collide).
    const existing = this.#tasks.get(taskId);
    if (
      existing &&
      (existing.statusRef.value === TASK_STATUS.QUEUED ||
        existing.statusRef.value === TASK_STATUS.RUNNING)
    ) {
      throw new Error(`[task ${taskId}] task id already in use (task is ${existing.statusRef.value})`);
    }
    // A reused terminal id must sit at the recency END: Map.set keeps an
    // existing key's insertion position, and that position is the
    // same-endedAt tiebreak in the terminal-record sweep. Without the
    // delete-then-set, a respawn on an old id would inherit the old
    // record's spot and lose a flood tie against younger records.
    if (existing) this.#tasks.delete(taskId);
    // Synchronous id reservation. Everything between the collision check and
    // the entry being startable awaits (profile load, resolver peek up to 2 s);
    // an await is exactly where a second same-id spawnTask slips in: without a
    // reservation both calls pass and the second silently replaces the first,
    // orphaning it. Registering here -- no await between the check and this set
    // -- makes the claim atomic. The placeholder is QUEUED but flagged planning
    // (never scheduled); a plan failure deletes it, and a cancel in the
    // planning window is honored by the terminal check below.
    const abortController = new AbortController();
    const statusRef: { value: TaskStatus } = { value: TASK_STATUS.QUEUED };
    let settleFn!: (completion: TaskCompletion) => void;
    const done = new Promise<TaskCompletion>((resolve) => {
      settleFn = resolve;
    });
    const entry: TaskEntry = {
      taskId,
      description: describeTask(taskDescription),
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      agent: null,
      abortController,
      statusRef,
      // Capture the delegating session with the reservation, so a session
      // teardown during the planning window can abort the task too.
      sessionId: options.managerAgent ? options.managerAgent.sessionId : null,
      // Log-key of the worker's own session (set when the agent is built) and
      // the engine's run dir (reveal). Both ride TaskInfo additively.
      agentSessionId: null,
      runDir: options.runDir ?? null,
      provider: "",
      model: "",
      intent: "",
      promptSource: options.source ?? "model",
      candidates: null,
      placing: false,
      planning: true,
      agentConfig: {},
      start: null,
      lease: null,
      acquiring: false,
      blocked: false,
      parked: false,
      inRun: false,
      activeMs: 0,
      turnStartedAt: null,
      turnPending: false,
      turnGranted: false,
      turnWaiters: [],
      releaseRequested: false,
      questionYielded: false,
      onTurn: undefined,
      onTurnStart: undefined,
      lastResult: undefined,
      settled: false,
      settle: (status, result) => {
        if (entry.settled) return;
        entry.settled = true;
        settleFn({ status, result });
      },
    };
    this.#tasks.set(taskId, entry);

    let plan: SpawnPlan;
    try {
      plan = await this.#scheduler.planForSpawn(taskId, options);
    } catch (e: unknown) {
      // Plan failures keep their pre-reservation semantics: loud throw to the
      // delegating tool, and no phantom entry lingers in the registry.
      if (this.#tasks.get(taskId) === entry) this.#tasks.delete(taskId);
      throw e;
    }
    const { profileName, taskProfile, candidates, modelLabel, headKey } = plan;

    // A cancel during the planning window (interruptTask by id, or the
    // delegating session deleted) already made the placeholder terminal and
    // settled `done`. Honor it: hand back the handle without starting.
    if (statusRef.value !== TASK_STATUS.QUEUED) {
      return new TaskHandle(
        taskId,
        statusRef,
        abortController,
        () => this.#interruptEntry(entry),
        done,
      );
    }

    // A found-but-frontmatter-only profile has body "" -- that must reach the
    // factory as an explicit empty string, never fall through to the session
    // profile's body (which leaked the meta manager prompt into workers).
    const resolvedProfileBody = taskProfile ? taskProfile.body : undefined;

    const toolWhitelist = taskProfile?.whitelistTools || null;
    const toolBlacklist = taskProfile?.blacklistTools || null;

    // Capture the delegating agent up front so completion is delivered to ITS
    // session's bus, even if other sessions are created in the meantime.
    const delivery = options.managerAgent ?? null;

    // Parked tasks are consumed directly (onTurn/taskTurn/done); bus delivery
    // would duplicate every result into a session context.
    const parked = options.park === true;

    // Restart sidecar (fire-and-forget): every spawn is recorded; parked
    // (workflow-engine) ones carry the parked mark + their run dir so they
    // rebuild the webui lineage without ever reading as restart orphans (the
    // run journal owns the run's own reconciliation). The resolved profile
    // name rides too (the plan resolved it above), so a restart survivor's
    // rebuilt row keeps its profile segment. A failed write never disturbs
    // execution.
    this.#spawnLog?.recordSpawn({
      taskId,
      description: entry.description,
      sessionId: entry.sessionId,
      profile: profileName,
      parked,
      runDir: options.runDir,
      ...(options.spawnOrigin ? { spawnOrigin: options.spawnOrigin } : {}),
    });

    // Task agents are silent to the UI; only onTaskComplete matters -- unless an
    // observer (websocket/webui relay) is attached, forwarding every agent
    // OutputEvent tagged with the task id. Nothing reaches the main transcript.
    // deliver: false (cron fires) routes the result NOWHERE: the worker's
    // durable log is the only record, so neither the bus nor the
    // current-agent fallback of deliverTaskCompletion runs.
    const noDelivery = options.deliver === false;
    const sink = {
      emit: (event: unknown) => {
        this.#notify({ kind: "activity", taskId, event: event as OutputEvent });
      },
      onTaskComplete: (result: string) => {
        if (parked || noDelivery) return;
        // The entry's status is terminal on every notify path: finalizeTurn
        // sets it before notifyCompletion, and the build-failure and pre-turn
        // abort paths set it before their notify call. The heading follows it.
        this.deliverTaskCompletion(taskId, result, delivery, entry.statusRef.value);
      },
    };

    const agentConfig: Record<string, unknown> = {
      model: headKey,
      // Name the worker profile explicitly; without it the factory resolves the
      // *session* profile name, re-enabling manager gating and grafting the
      // session profile's overlays onto the worker.
      profileName,
      ...(taskProfile ? { managerProfile: taskProfile.manager } : {}),
      profileBody: resolvedProfileBody,
      sink,
      toolWhitelist,
      blacklistTools: toolBlacklist,
      hideTools: true,
      hideThinking: true,
      showTokenUse: false,
      maxIterations: this.#maxIterations,
      // Engine spawns (workflow nodes/judges) carry the run dir: the factory
      // stamps it onto agent.config as workflowRunDir, the workflows
      // extension's `submit` tool jails its writes to it. Delegate-style
      // spawns never set it -- the absence IS the discriminator (same
      // posture as SpawnTaskOptions.runDir's TaskInfo ride).
      ...(options.runDir ? { workflowRunDir: options.runDir } : {}),
      // Cron fires (and any future labeled spawn) carry the origin label:
      // the session-log extension writes it as a durable session_marker row
      // at session start. Absent for every unlabeled spawn.
      ...(options.spawnOrigin ? { spawnOrigin: options.spawnOrigin } : {}),
    };

    // Fill the reserved entry with the resolved profile / placement fields.
    // Multi-candidate entries carry "" (and the intent label) until a lane is
    // granted; strict/expanded-single entries are locked at spawn.
    entry.intent = modelLabel;
    entry.model = candidates ? modelLabel : headKey;
    entry.provider = candidates ? "" : laneKeyOf(headKey);
    entry.candidates = candidates;
    entry.agentConfig = agentConfig;
    entry.parked = parked;
    entry.onTurn = options.onTurn;
    entry.onTurnStart = options.onTurnStart;
    entry.start = () => {
      entry.start = null;
      this.#setStatus(entry, TASK_STATUS.RUNNING);
      // Last-resort net: a residual throw inside #launch (a throwing consumer
      // onTurn, bus enqueue, or notifyCompletion) would be an unhandled
      // rejection -- killing the process -- leaving the entry dangling
      // non-terminal, hanging `done` and pinning its lane.
      this.#execution.launch(taskId, entry, agentConfig, taskDescription, sink.onTaskComplete).catch(
        (e: unknown) => this.#execution.recoverTask(taskId, entry, e),
      );
    };
    // The entry is startable now: admit may schedule it.
    entry.planning = false;
    // Announce the spawn (status QUEUED) before admit can flip it to RUNNING.
    this.#notify({ kind: "task", task: this.#infoOf(entry) });
    // Starts immediately when the provider lane is free; otherwise the task
    // sits QUEUED until a terminal transition re-runs the admit scan.
    this.#scheduler.admit();

    return new TaskHandle(
      taskId,
      statusRef,
      abortController,
      () => this.#interruptEntry(entry),
      done,
    );
  }

  /**
   * Warm follow-up turn on a parked task (workflow engine retries): same
   * session, append-only context, KV cache stays warm. Throws if the task is
   * not parked-idle (unknown, not parked, terminal, or busy). A parked task
   * yields its lane while idle, so the turn may queue: it starts when the
   * provider lane has room again (waiting turns are granted before new
   * spawns); if the task dies while queued, resolves as cancelled.
   */
  async taskTurn(taskId: string, message: TurnPrompt): Promise<TurnResult> {
    const entry = this.#tasks.get(taskId);
    if (
      !entry ||
      !entry.parked ||
      entry.statusRef.value !== TASK_STATUS.RUNNING ||
      !entry.agent ||
      entry.inRun ||
      entry.turnPending ||
      entry.turnGranted ||
      entry.releaseRequested ||
      entry.abortController.signal.aborted
    ) {
      throw new Error(
        `[task ${taskId}] not ready for a warm turn (unknown, unparked, terminal, or busy)`,
      );
    }
    const laneCap = this.#scheduler.laneCap(entry.provider);
    const coordinated = this.#scheduler.hasLanes && Number.isFinite(laneCap);
    let ready = false;
    if (coordinated && this.#scheduler.laneUsed(entry) < laneCap) {
      // Reserve in-process first (the busy guard sees turnGranted), then let
      // the cross-process ledger decide whether the lane has room.
      entry.turnGranted = true;
      const got = await this.#scheduler.acquireSlotSafe(entry.provider);
      if (
        entry.statusRef.value !== TASK_STATUS.RUNNING ||
        !entry.agent ||
        entry.releaseRequested ||
        entry.abortController.signal.aborted
      ) {
        // Died while awaiting the slot: hand it back.
        entry.turnGranted = false;
        if (got.ok && got.lease) await this.#scheduler.releaseLease(got.lease);
        return { status: "cancelled", result: "Task aborted" };
      }
      if (got.ok) {
        entry.lease = got.lease;
        ready = true;
      }
      entry.turnGranted = false;
    }
    if (!ready) {
      // The slot was taken while this session sat idle (in-process or by another process):
      // queue for #admit (waiting turns are granted before new spawns).
      entry.turnPending = true;
      // Register the waiter BEFORE admitting: a coordination-off grant wakes
      // synchronously inside #admit, and a wake with no registered waiter
      // would hang this await forever.
      const wake = new Promise<void>((resolve) => entry.turnWaiters.push(resolve));
      this.#scheduler.admit();
      await wake;
      entry.turnGranted = false;
      if (
        entry.statusRef.value !== TASK_STATUS.RUNNING ||
        !entry.agent ||
        entry.releaseRequested ||
        entry.abortController.signal.aborted
      ) {
        // Cancelled/released while queued; no agent turn ran. The cancelling
        // transition delivers the synthesized cancelled onTurn itself; a
        // completeTask release does not (its result was already delivered),
        // so this resolution is what unparks that case.
        return { status: "cancelled", result: "Task aborted" };
      }
    }
    const agent = entry.agent;
    const turn = await this.#execution.driveTurn(taskId, entry, agent, message);
    if (!this.#execution.parked(entry, turn)) this.#execution.finalizeTurn(entry, agent, turn);
    return turn;
  }

  /**
   * Release a parked task as completed. Called while a turn is in flight, the release takes effect once it ends.
   * Returns false for non-parked or non-running tasks.
   */
  completeTask(taskId: string): boolean {
    const entry = this.#tasks.get(taskId);
    if (!entry || !entry.parked || entry.statusRef.value !== TASK_STATUS.RUNNING) return false;
    entry.releaseRequested = true;
    if (!entry.inRun && entry.agent) {
      this.#execution.finalizeTurn(entry, entry.agent, {
        status: "completed",
        result: entry.lastResult ?? "",
      });
    }
    return true;
  }
  /** @internal Test-only view of the task registry. */
  get _test_tasks(): ReadonlyMap<string, { agent: AgentLike | null }> {
    return this.#tasks;
  }

  /** @internal Cumulative retry timers created (witness for the setInterval multiplication regression). */
  get _test_retryTicks(): number {
    return this.#scheduler.retryTicks;
  }

  taskStatus(taskId: string): TaskStatus | null {
    const task = this.#tasks.get(taskId);
    if (!task) return null;
    return task.statusRef.value;
  }

  /**
   * Tasks whose spawn the sidecar recorded but whose terminal transition never
   * landed and whose writer pid is not alive: survivors of a process restart,
   * from THIS lifetime's view. Status surfaces read this list as-is; the
   * resume sweep below is what turns a recoverable one back into work.
   * Empty when the sidecar is unset.
   */
  orphanedTasks(): Promise<OrphanedTask[]> {
    return this.#spawnLog ? this.#spawnLog.orphans() : Promise.resolve([]);
  }

  /**
   * The FULL brief an orphan was spawned with, recovered from the worker's own
   * durable log: the sidecar's `agent` line names the worker session, and that
   * log's first input row is the prompt the worker ran (agent.run with the
   * original TurnPrompt). The sidecar's `desc` is describeTask's 140-char
   * display string and is NEVER a resume input -- re-dispatching a truncated
   * brief would send the worker off on a different task than the user approved.
   * Null when nothing attests a brief (no join line, no log, no input row).
   *
   * The read is the epoch view (readSessionEntries): correct for a worker log
   * because a RESET never lands on one (RESET is a deliberate human rewind,
   * and compaction writes its own row without slicing the epoch).
   */
  async #recoverBrief(rec: LineageRecord): Promise<TurnPrompt | null> {
    if (!rec.agentSessionId) return null;
    for (const entry of await readSessionEntries(rec.agentSessionId)) {
      // PROMPT rides along for the legacy spelling: no writer produces it
      // anymore, but an old orphan's log may.
      if (entry.source !== LOG_SOURCE.INPUT && entry.source !== LOG_SOURCE.PROMPT) continue;
      const content = entry.content;
      if (typeof content === "string") return content.trim() === "" ? null : content;
      // Raw parts round-trip as-is: an `untrusted` brief stays untrusted.
      if (Array.isArray(content)) return content as Array<Record<string, unknown>>;
      return null;
    }
    return null;
  }

  /**
   * Resume one restart orphan: re-dispatch it under its RECORDED task id with
   * its RECORDED delegating session as the delivery target, on the brief the
   * worker's durable log still holds (see #recoverBrief). The fresh spawn
   * writes its own sidecar line, so the record resets (last line wins) and the
   * id stops reading as an orphan for the rest of this lifetime.
   *
   * Refusals are honest, never silent: see ResumeStatus. A resumed task's
   * result BUFFERS until the recorded session has a bus (flushDeliveries).
   */
  async resumeOrphaned(taskId: string): Promise<ResumeOutcome> {
    const outcome = (status: ResumeStatus): ResumeOutcome => ({ taskId, status });
    const spawnLog = this.#spawnLog;
    if (!spawnLog) return outcome("not-orphaned");
    // A live id is spawnTask's hard refusal (it would replace a running
    // registry entry); answer it here instead of throwing at the caller.
    const live = this.taskStatus(taskId);
    if (live === TASK_STATUS.QUEUED || live === TASK_STATUS.RUNNING) return outcome("live");
    const orphan = (await spawnLog.orphans()).find((o) => o.taskId === taskId);
    if (!orphan) return outcome("not-orphaned");
    // No delegating session means no delivery target: the result would land
    // nowhere (or on whoever is current), which is the misdelivery this
    // manager refuses everywhere else.
    if (!orphan.sessionId) return outcome("no-manager");
    const lineage = (await spawnLog.lineage()).find((r) => r.taskId === taskId);
    // The orphans view is a boot snapshot: a task that finished AFTER that read
    // still reads open there. The lineage record is kept current by recordEnd,
    // so a closed one is the honest "already ran" answer -- never re-dispatch
    // work that reached a terminal state behind the user's back.
    if (lineage && lineage.outcome !== null) return outcome("not-orphaned");
    const brief = lineage ? await this.#recoverBrief(lineage) : null;
    if (brief === null) return outcome("no-brief");

    // Claim before dispatching: a second resolver reaching this point for the
    // same orphan (the orphans view is a boot snapshot both can read) loses.
    if (!spawnLog.claimResume(taskId)) return outcome("claimed");

    const sessionId = orphan.sessionId;
    this.#resumeTargets.add(sessionId);
    logger.info(
      `[task ${taskId}] resuming a restart orphan (delegating session ${sessionId}; brief recovered from the worker log)`,
    );
    await this.spawnTask(taskId, brief, {
      managerAgent: { sessionId },
      // The recorded worker profile keeps the resumed worker's tool set the
      // one the user delegated it with (records predating the field simply
      // resume on the default profile). The original MODEL pin and the
      // parentModel chain are not in the sidecar, so a resumed task places
      // like a fresh delegation instead: a known, unstated difference.
      ...(lineage?.profile ? { profile: lineage.profile } : {}),
      // The recorded spawn origin rides too: the resumed worker's own log
      // gets its session_marker row (a record predating the field resumes
      // untagged, like any unlabeled spawn).
      ...(lineage?.spawnOrigin ? { spawnOrigin: lineage.spawnOrigin } : {}),
    });
    return outcome("resumed");
  }

  /**
   * One-shot boot sweep: re-dispatch every restart orphan whose brief the
   * worker's durable log still holds (owner ruling 2026-12-08 -- auto-resume
   * is the intended behavior; the old "surfacing only" stance is overruled).
   * Refusals are logged, never fatal: an orphan that stays open keeps reading
   * as interrupted on the status surfaces. Never rejects.
   */
  async resumeOrphans(): Promise<{ resumed: number; refused: number }> {
    let orphans: OrphanedTask[] = [];
    try {
      orphans = await this.orphanedTasks();
    } catch (e: unknown) {
      logger.warn(`[tasks] auto-resume sweep could not read the sidecar: ${formatError(e)}`);
      return { resumed: 0, refused: 0 };
    }
    let resumed = 0;
    for (const orphan of orphans) {
      try {
        const { status } = await this.resumeOrphaned(orphan.taskId);
        if (status === "resumed") resumed++;
        else logger.info(`[task ${orphan.taskId}] auto-resume skipped (${status})`);
      } catch (e: unknown) {
        logger.warn(`[task ${orphan.taskId}] auto-resume failed: ${formatError(e)}`);
      }
    }
    if (resumed > 0) {
      logger.info(`[tasks] auto-resumed ${resumed} restart orphan(s), ${orphans.length - resumed} refused`);
    }
    return { resumed, refused: orphans.length - resumed };
  }

  /**
   * Land everything buffered for a session that just came alive. Called when a
   * session entry is registered: SessionManager.registerAgent for the hosts
   * whose SessionManager owns a TaskManager, and the ws registry's
   * AgentSessions.create for the host that sweeps (its SessionManager has no
   * taskConfig, so the registry is the only seam that can reach the tasks).
   * A resumed manager session reattaches by being created -- under its OWN id,
   * the one the sidecar recorded -- and until that moment its task results
   * have nowhere to go but #pendingDeliveries. No-op for a session with nothing
   * buffered, and it keeps the buffer when the bus is still missing.
   */
  flushDeliveries(sessionId: string): void {
    const pending = this.#pendingDeliveries.get(sessionId);
    if (!pending || pending.length === 0) return;
    const bus = this.#sessionManager?.getBus?.(sessionId);
    if (!bus) return; // still cold: keep waiting
    this.#pendingDeliveries.delete(sessionId);
    this.#resumeTargets.delete(sessionId);
    for (const content of pending) {
      bus.enqueue(content, { source: "harness", steering: true, system: true });
    }
    logger.info(`[tasks] delivered ${pending.length} buffered task result(s) to session ${sessionId}`);
  }

  /**
   * Durable subagent lineage for the webui sidebar: every task the sidecar
   * attests, minus ids THIS lifetime's registry already answers live (an
   * evicted id reappears here, matching its "reads like a post-restart id"
   * rule). Consumers group by `sessionId`. Empty when the sidecar is unset;
   * records are a boot-time snapshot (the orphans() doctrine).
   */
  lineageTasks(): Promise<LineageRecord[]> {
    if (!this.#spawnLog) return Promise.resolve([]);
    return this.#spawnLog.lineage().then((recs) => recs.filter((r) => !this.#tasks.has(r.taskId)));
  }

  /** Agent session ids THIS lifetime's human promoted (D6, see
   *  promoteAgentSession). Covers the no-SpawnLog path and the same-
   *  lifetime moment before any re-read; promote lines in the sidecar
   *  carry it across restarts. */
  #promotedAgentSessions = new Set<string>();

  /**
   * D6 promotion: a manual Continue claimed this attested worker's log.
   * The id stops reading as a joined worker: its cold log surfaces as a
   * plain Recent Logs row and pins are allowed on it. Recorded in memory
   * now and as an append-only sidecar line (fire-and-forget like every
   * other write) so the next lifetime reads the same answer.
   */
  promoteAgentSession(agentSessionId: string): void {
    this.#promotedAgentSessions.add(agentSessionId);
    this.#spawnLog?.recordPromote(agentSessionId);
  }

  /**
   * Worker-attested agent session ids for the Recent Logs exclusion
   * (SpawnLog.joinedAgentSessionIds: boot lineage view UNION this
   * lifetime's live joins, minus promotions). Unlike lineageTasks() there
   * is deliberately NO #tasks.has() filter here: THIS process's live
   * spawns must be hidden from the cold list before any restart -- the
   * boot-cache-gap this set exists to close. Empty when the sidecar is
   * unset (nothing attests anything).
   */
  async joinedAgentSessionIds(): Promise<Set<string>> {
    const joined = this.#spawnLog
      ? await this.#spawnLog.joinedAgentSessionIds()
      : new Set<string>();
    for (const sid of this.#promotedAgentSessions) joined.delete(sid);
    return joined;
  }

  /**
   * What the sidecar attests about the task a worker session ran (task id,
   * delegating session, recorded outcome) -- the source of truth for the
   * restart-adoption stamp: an adopted row carries the linkage the sidecar
   * attests, never a fabricated one. Null when nothing attests the id.
   */
  attestedWorkerLineage(agentSessionId: string): Promise<{
    taskId: string;
    parentSessionId: string | null;
    outcome: string | null;
  } | null> {
    if (!this.#spawnLog) return Promise.resolve(null);
    return this.#spawnLog.attestationForAgentSession(agentSessionId).then((att) =>
      att === null
        ? null
        : { taskId: att.taskId, parentSessionId: att.sessionId, outcome: att.outcome },
    );
  }

  /**
   * Close a dead-lifetime task with an ADOPTED terminal outcome: the
   * reconnect-adopted worker session of an interrupted task reached the end
   * of its turn ("adopted-completed") or died mid-settlement
   * ("adopted-died"). No TaskManager entry backs the adopted session, so
   * this one sidecar line is the whole attestation -- it rides the existing
   * ev:"end" grammar (last line decides, orphans() goes quiet, the card
   * stops claiming "interrupted") and is never an engine gate verdict.
   */
  recordAdoptionEnd(taskId: string, outcome: string): void {
    this.#spawnLog?.recordEnd(taskId, outcome);
  }

  /** Locked model + provider lane for a spawned task, or null if unknown. Provider is null while a multi-candidate task waits unplaced (model then shows the intent). */
  taskLane(taskId: string): { model: string; provider: string | null } | null {
    const task = this.#tasks.get(taskId);
    if (!task) return null;
    return { model: task.model, provider: task.provider || null };
  }

  sendFollowUp(taskId: string, message: string): boolean {
    const task = this.#tasks.get(taskId);
    if (!task || task.statusRef.value !== TASK_STATUS.RUNNING) {
      return false;
    }
    // A RUNNING entry can still be inside #launch's build window (agent not
    // yet assigned); nothing to steer yet. A parked-idle task has no steering
    // queue being drained -- its follow-up path is taskTurn().
    if (!task.agent || !task.inRun) return false;

    // A pending question eats the follow-up as its answer: a steer would sit behind it forever.
    const sessionId = task.agent.sessionId;
    if (sessionId && this.#resolvePendingQuestion?.(sessionId, message)) {
      return true;
    }

    if (typeof task.agent.steer === "function") {
      // The steer is a queue item, not a fire-and-forget: it gets an id (the
      // box's cancel/edit address it) and re-attests the view on the way in
      // and on the way out. A worker has no bus to do this, so the producer
      // seam owns it. The settle callback is worker-only by construction -- a
      // manager session's steers are delivered by its bus, which settles its
      // own entry and emits its own frame.
      const id = `q${++this.#steerSeq}`;
      task.agent.steer(message, () => this.#emitWorkerQueue(task, this.#workerSteerView(task.agent)), { id });
      this.#emitWorkerQueue(task, this.#workerSteerView(task.agent));
      return true;
    }
    return false;
  }

  /**
   * A task agent put a question to its human: yield its lane slot while the
   * wait holds (why: TaskEntry.questionYielded) and wake the delegating
   * session. The slot comes back in onTaskQuestionSettled.
   */
  onTaskQuestionAsked(sessionId: string, questions: Array<{ key: string; prompt: string; options?: string[] }>): void {
    const entry = this.#entryBySession(sessionId);
    if (!entry || entry.statusRef.value !== TASK_STATUS.RUNNING) return;
    entry.questionYielded = true;
    // Badge flip (questionPending on the task wire): a real flip notifies the
    // task so the manager-scoped TASK_UPDATE carries the nested-row badge.
    this.#notify({ kind: "task", task: this.#infoOf(entry) });
    this.#scheduler.releaseSlot(entry);
    this.#deliverQuestion(entry, questions);
  }

  /**
   * The pending question for `sessionId` settled (answered, timed out, or cancelled).
   * Re-acquires the slot yielded by onTaskQuestionAsked before the question tool's promise resolves,
   * so the agent's next LLM call can never fire without a lane slot. A dead or aborted task takes no slot back.
   */
  async onTaskQuestionSettled(sessionId: string): Promise<void> {
    const entry = this.#entryBySession(sessionId);
    if (!entry || !entry.questionYielded) return;
    entry.questionYielded = false;
    // Badge flip back (mirror of onTaskQuestionAsked): the nested row's
    // questionPending clears on the manager-scoped TASK_UPDATE.
    this.#notify({ kind: "task", task: this.#infoOf(entry) });
    if (entry.statusRef.value !== TASK_STATUS.RUNNING || entry.abortController.signal.aborted) {
      return; // interrupt/delete won the race; #finalizeTurn owns the lane
    }
    const cap = this.#scheduler.laneCap(entry.provider);
    if (!this.#scheduler.hasLanes || !Number.isFinite(cap)) return; // uncoordinated: nothing to take back
    // Wait out a full lane exactly like a queued turn does.
    for (;;) {
      const got = await this.#scheduler.acquireSlotSafe(entry.provider);
      if (entry.statusRef.value !== TASK_STATUS.RUNNING || entry.abortController.signal.aborted) {
        if (got.ok && got.lease) await this.#scheduler.releaseLease(got.lease);
        return;
      }
      if (got.ok && got.lease) {
        entry.lease = got.lease;
        return;
      }
      await sleep(this.#scheduler.retryMs, entry.abortController.signal);
    }
  }

  /** The RUNNING entry whose agent is the given session, if any. */
  #entryBySession(sessionId: string): TaskEntry | undefined {
    for (const entry of this.#tasks.values()) {
      if (entry.statusRef.value === TASK_STATUS.RUNNING && entry.agent?.sessionId === sessionId) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * The worker's addressable steer queue: the queue box's view for a worker
   * session. The agent's OWN steeringQueue is the single source of truth --
   * a task agent has no MessageBus to track pending steers, and an
   * interactive session's bus keeps the same fact for its own view. Items
   * without an id are in-core injections (a mid-run /skill body) and never
   * the user's queue; a terminal or released worker owns no live steer.
   */
  #workerSteerView(agent: AgentLike | null | undefined): QueuedItemView[] {
    return (agent?.steeringQueue ?? [])
      .filter((item) => item.id !== undefined && item.system !== true)
      .map((item) => ({ id: item.id!, mode: "steer" as const, text: contentToText(item.content) }));
  }

  /** The worker queue view for a session (empty when no RUNNING task owns it). */
  workerQueueView(agentSessionId: string): QueuedItemView[] {
    const entry = this.#entryBySession(agentSessionId);
    return entry ? this.#workerSteerView(entry.agent) : [];
  }

  /**
   * Re-attest one worker's queue over the activity relay -- the same path
   * every other worker OutputEvent rides (the websocket maps it to a
   * queueUpdate frame on the worker's own channels).
   */
  #emitWorkerQueue(entry: TaskEntry, items: QueuedItemView[]): void {
    this.#notify({
      kind: "activity",
      taskId: entry.taskId,
      event: {
        type: OUTPUT_EVENT.QUEUE_UPDATE,
        pending: items.length,
        preview: items[0]?.text ?? "",
        items,
      },
    });
  }

  /**
   * Remove ONE queued steer from a worker session's queue box. False when the
   * id addresses nothing still parked (already delivered, or never existed).
   */
  cancelWorkerQueued(agentSessionId: string, id: string): boolean {
    const entry = this.#entryBySession(agentSessionId);
    if (!entry?.agent?.removeSteering?.(id)) return false;
    this.#emitWorkerQueue(entry, this.#workerSteerView(entry.agent));
    return true;
  }

  /** Replace ONE queued steer's content in place (position kept). Same
   *  addressing rule as cancelWorkerQueued. */
  editWorkerQueued(agentSessionId: string, id: string, content: string): boolean {
    const entry = this.#entryBySession(agentSessionId);
    if (!entry?.agent?.editSteering?.(id, content)) return false;
    this.#emitWorkerQueue(entry, this.#workerSteerView(entry.agent));
    return true;
  }

  /**
   * Wake the delegating session with a task's pending question. Same framing
   * boundary as deliverTaskCompletion: harness-trusted wrapper, model-authored
   * body wrapped untrusted. Engine-spawned tasks (no delegating session, or a
   * host without a getBus seam) have nobody to reach: the wake is dropped with
   * a warning, and the truth is that NOTHING displays it in place either --
   * the webui opens worker views now (the collapse onto session views; the relay grammar is
   * retired, and even before that it had no QUESTION case -- the old claim
   * here was false). The question is
   * not invisible: it rides the worker's durable session log, and the worker
   * itself is never stranded silently -- a worker question runs the wait
   * posture (no worker-facing timer), and the manager's teardown/cancel or
   * the task's terminal release resolves it (see releaseQuestionsForManager
   * and the host's terminal bridge cleanup).
   */
  #deliverQuestion(
    entry: TaskEntry,
    questions: Array<{ key: string; prompt: string; options?: string[] }>,
  ): void {
    if (!entry.sessionId || !this.#sessionManager?.getBus) return;
    const lines = questions.map(
      (q) => `- ${q.prompt}${q.options?.length ? ` (options: ${q.options.join(" | ")})` : ""}`,
    );
    const body =
      `Task ${entry.taskId} is waiting for an answer:\n${lines.join("\n")}\n` +
      `Reply with task_followup("${entry.taskId}", "<your answer>") -- the worker resumes as soon as the question is answered.`;
    const content: Array<Record<string, unknown>> = [
      { type: "text", text: `## Task ${entry.taskId} question\n` },
      { type: "untrusted", text: body },
    ];
    const bus = this.#sessionManager.getBus(entry.sessionId);
    if (bus) {
      // Same delivery posture as a completion: steer (no wait for a stop),
      // system tag (out of the user's queue box, not cancel/editable).
      bus.enqueue(content, { source: "harness", steering: true, system: true });
    } else {
      logger.warn(
        `[task ${entry.taskId}] delegating session ${entry.sessionId} has no bus; dropping task question`,
      );
    }
  }

  /** Tell the delegating session that a restart-adopted worker reached its
   *  terminal; no TaskEntry backs it (the task book died with the old
   *  process), so this message is the whole story. Three lanes: a routable
   *  manager bus -> the harness wake a fresh completion gets; a manager
   *  loaded only for display (`opts.quiet`) -> direct addMessage, no bus
   *  write (the load must not burn an unrequested LLM turn); neither ->
   *  drop with a warning (misdelivery to an unrelated session is worse).
   *  The caller passes `wake: false` while a resumed question holds the
   *  bus: waking a dangling call 400s. */
  notifyAdoptedSettled(
    parentSessionId: string,
    taskId: string,
    completed: boolean,
    opts: { workerSessionId?: string; quiet?: boolean; wake?: boolean } = {},
  ): void {
    const outcome = completed ? "adopted-completed" : "adopted-died";
    const logPath = opts.workerSessionId ? trySessionPath(opts.workerSessionId) : undefined;
    const body =
      `Task ${taskId} reached its terminal as ${outcome} in a restart-adopted session: ` +
      "the worker ran after the old process died, outside the task book. Its engine gate " +
      "died with that process, so nothing continues the run and this message states an " +
      "observation, never a verdict." +
      (logPath ? ` Worker transcript: ${logPath}.` : "") +
      " Re-dispatch the task with run_id to get an engine gate back.";
    const content: Array<Record<string, unknown>> = [
      { type: "text", text: completed ? `## Task ${taskId} completed\n` : `## Task ${taskId} ended\n` },
      { type: "untrusted", text: body },
    ];
    if (!opts.quiet && opts.wake !== false) {
      const bus = this.#sessionManager?.getBus?.(parentSessionId);
      if (bus) {
        // Same delivery posture as a completion: steer + system tag.
        bus.enqueue(content, { source: "harness", steering: true, system: true });
        return;
      }
    } else if (opts.quiet) {
      const agent = this.#sessionManager?.getAgentBySessionId?.(parentSessionId);
      if (agent) {
        agent.addMessage(new Message({ role: "harness", content, source: "harness" }));
        return;
      }
    }
    logger.warn(
      `[task ${taskId} delegating session ${parentSessionId} has no bus; dropping adopted settle`,
    );
  }

  /** Cancel: queued -> terminal; running -> abort the in-flight turn; parked-idle -> terminal. */
  #interruptEntry(entry: TaskEntry): boolean {
    const status = entry.statusRef.value;
    if (status === TASK_STATUS.QUEUED) {
      // Release any placement reservation so the lane is instantly reusable.
      entry.placing = false;
      // A planning entry (id reserved, plan still awaiting) cancels like any other queued task;
      // the continuation sees the terminal state and returns the handle without starting.
      entry.planning = false;
      entry.candidates = null;
      entry.provider = "";
      entry.model = entry.intent;
      this.#setStatus(entry, TASK_STATUS.CANCELLED);
      entry.onTurn?.({ status: "cancelled", result: "Task aborted" });
      entry.settle(TASK_STATUS.CANCELLED, "Task aborted");
      this.#scheduler.admit();
      return true;
    }
    if (status !== TASK_STATUS.RUNNING) return false;
    if (entry.parked && !entry.inRun && entry.agent) {
      // Nothing in flight to abort; terminate directly and free the lane
      // (a task parked before its first turn completed still holds its slot).
      const agent = entry.agent;
      this.#setStatus(entry, TASK_STATUS.CANCELLED);
      entry.agent = null;
      this.#execution.wakeTurnWaiters(entry);
      this.#scheduler.releaseSlot(entry);
      this.#scheduler.admit();
      entry.onTurn?.({ status: "cancelled", result: "Task aborted" });
      agent.hooks?.notifyHooks(HOOKS.SESSION_END, { sessionId: agent.sessionId });
      entry.settle(TASK_STATUS.CANCELLED, "Task aborted");
      return true;
    }
    entry.abortController.abort();
    return true;
  }

  interruptTask(taskId: string): boolean {
    const task = this.#tasks.get(taskId);
    if (!task) return false;
    return this.#interruptEntry(task);
  }

  /**
   * Abort every RUNNING/QUEUED task delegated from the given session.
   * Called when that session is deleted, so its subagents don't keep running/burning tokens with no session to receive results.
   * Other sessions' tasks are untouched. Returns how many were aborted.
   */
  interruptTasksForSession(sessionId: string): number {
    let interrupted = 0;
    for (const task of this.#tasks.values()) {
      if (task.sessionId !== sessionId) continue;
      if (task.statusRef.value === TASK_STATUS.QUEUED || task.statusRef.value === TASK_STATUS.RUNNING) {
        if (this.#interruptEntry(task)) interrupted++;
      }
    }
    return interrupted;
  }

  /**
   * D1's bound on the park (the manager-gone closure): the delegating
   * manager's RUN was cancelled while its worker sat on a held question --
   * nobody is coming to answer, so resolve those held questions IMMEDIATELY
   * as "answerer gone, proceed" through the host's `releaseWorkerQuestion`
   * seam (bridge.resolveUnanswered: defaults + the D10 unanswered marker;
   * the question tool renders mode "unanswered", never ok-JSON defaults).
   * NO worker-facing timer is involved -- timers never guess.
   *
   * Deliberately NOT an interrupt: the worker task keeps running (a kill is
   * interrupt_task/manager/user territory, D2). Session DELETE is not this
   * path: it keeps its existing cascade (interruptTasksForSession above --
   * the question tool's own abort race reports that honestly, and the
   * terminal release settles the bridge entry); if both ever race, the
   * bridge's pending.delete-first idiom settles exactly one resolution and
   * the settle hook's questionYielded guard keeps the lane honest.
   */
  releaseQuestionsForManager(managerSessionId: string, reason: string): number {
    if (!this.#releaseWorkerQuestion) return 0;
    let released = 0;
    for (const entry of this.#tasks.values()) {
      if (entry.sessionId !== managerSessionId) continue;
      if (entry.statusRef.value !== TASK_STATUS.RUNNING || !entry.questionYielded) continue;
      const workerSid = entry.agent?.sessionId ?? entry.agentSessionId;
      if (!workerSid) continue;
      if (this.#releaseWorkerQuestion(workerSid, reason)) released++;
    }
    return released;
  }

  activeTasks(): string[] {
    const active: string[] = [];
    for (const [id, task] of this.#tasks) {
      if (task.statusRef.value === TASK_STATUS.RUNNING) {
        active.push(id);
      }
    }
    return active;
  }

  taskCounts(): [number, number] | null {
    const active = this.activeTasks().length;
    if (active === 0) return null;
    return [active, this.#tasks.size];
  }

  progressMessage(): string | null {
    let active = 0;
    let queued = 0;
    for (const task of this.#tasks.values()) {
      if (task.statusRef.value === TASK_STATUS.RUNNING) active++;
      else if (task.statusRef.value === TASK_STATUS.QUEUED) queued++;
    }
    if (active === 0 && queued === 0) return null;
    const parts: string[] = [];
    if (active > 0) parts.push(`${active} task${active === 1 ? "" : "s"} running`);
    if (queued > 0) parts.push(`${queued} queued`);
    return parts.join(", ");
  }
}
