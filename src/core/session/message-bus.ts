import { formatError, isExpectedError, LlmError } from "../error.ts";
import { OUTPUT_EVENT, OutputEvent, type QueuedItemView } from "../context/output.ts";
import { contentToText, type ImageAttachment, type Message, type MessageSource } from "../context/message.ts";
import { repairToolCalls } from "../context/repair.ts";
import { HOOKS } from "../hooks.ts";
import type { HookPayloads } from "../extensions/types.ts";
import { parseCommand, ACTIONS, ParsedCommand, type CommandRegistryLike } from "../commands.ts";
import type { CommandResult } from "../extensions/registries.ts";
import type { TurnLanes } from "./turn-lanes.ts";

/** INPUT pipeline payload: core's shape with the bus's minimal agent. The
 * pipeline adopts a handler's InputHookResult fields onto it. */
type InputPipelineData = Omit<HookPayloads["input"], "agent"> & { agent: MessageBusAgent };

export interface MessageBusSessionManager {
  getAgent(): MessageBusAgent | undefined;
}

/** Minimal Agent interface for message bus usage. */
export interface MessageBusAgent {
  hooks: {
    runHookPipeline(
      hookName: string,
      data: unknown,
      opts?: { shouldStop?: (result: unknown) => boolean },
    ): Promise<unknown>;
  };
  run(
    content: string | Array<Record<string, unknown>>,
    images?: unknown,
    opts?: { source?: MessageSource },
  ): Promise<unknown>;
  /** Continue the loop with no new user message (resume continuation turns). */
  continueRun?(): Promise<unknown>;
  resetCancel(): void;
  cancel(): void;
  /**
   * Steering seam: in-core append drained between LLM calls. Present on the
   * real Agent; optional so test fakes can stay minimal. Submission goes
   * through enqueue(..., { steering: true }), not this method directly.
   * `source` rides through so a harness notice keeps its trusted framing
   * (appended as a harness message, not user input); `system` marks a harness
   * notice that must stay out of the user's queue view.
   */
  steer?(
    content: string | Array<Record<string, unknown>>,
    onDelivered?: () => void,
    opts?: { source?: MessageSource; clientMessageId?: string; id?: string; system?: boolean },
  ): void;
  /**
   * Addressed steering removal (queue cancel): takes ONE item out of the
   * agent's steering queue by its bus-assigned id. False when the item is
   * not there (not handed off yet, or already drained into context).
   */
  removeSteering?(id: string): boolean;
  /** Addressed steering edit (queue edit): replaces ONE item's content in
   * place, position kept. False under the same conditions as removeSteering. */
  editSteering?(id: string, content: string | Array<Record<string, unknown>>): boolean;
  /**
   * Take steering items the agent's run never drained (present on the real
   * Agent). The bus re-queues them as normal turns after every run so a
   * submission that missed the loop's final drain cannot park until some
   * later message. Optional: fakes without it keep the plain queue path.
   */
  takeUndeliveredSteering?(): Array<{
    content: string | Array<Record<string, unknown>>;
    onDelivered?: () => void;
    source?: MessageSource;
    clientMessageId?: string;
    system?: boolean;
  }>;
  /**
   * Tool-call repair seam: present on the real Agent, optional so test fakes
   * can stay minimal. Used to heal interrupted tool calls after a cancelled
   * turn (an assistant message whose calls never got results is a guaranteed
   * 400 on the next request).
   */
  getMessages?(): Message[];
  replaceContext?(messages: Message[]): void;
  commandRegistry?: CommandRegistryLike | null;
  /** Current model string ("provider/model" or bare). Read at acquire time to pick the provider lane (see turn-lanes.ts); an absent model lands on the bare-name lane. */
  model?: string;
  executeCommand(cmd: ParsedCommand): Promise<CommandResult | null>;
}

/**
 * A queued bus message. `content` is plain text or content parts (so harness
 * messages can carry `untrusted` parts, mangled only at the wire); `source`
 * carries provenance to the agent. `images` ride Agent.run's images field
 * (webui uploads; INPUT-transform images override them).
 */
export interface BusQueueItem {
  /** Bus-assigned identity (cancel/edit address); absent only on items
   *  injected through the `queue` setter, which are therefore unaddressable. */
  id?: string;
  content: string | Array<Record<string, unknown>>;
  source?: MessageSource;
  images?: ImageAttachment[];
  /** Harness system notice (task completion, held question, adopted-settled
   *  report, handoff): never shown in the user's queue box, never
   *  cancel/editable. INTERNAL to core -- it must not ride the wire
   *  (QueuedItemView/Wire shapes stay byte-identical). Distinct from
   *  source==="harness", which webui file uploads also carry. */
  system?: boolean;
  /** Continuation turn (see Agent.continueRun): no user message, the context
   *  tail IS the input. The INPUT pipeline skips these -- commands cannot
   *  hide in an empty message. */
  continuation?: boolean;
  /**
   * Content that already ran the INPUT pipeline (steering handoffs: the
   * steering seam ran it at submission, and the agent hands back what the
   * loop never injected). The run loop must not run it a second time --
   * transforms like file-attachment would double-apply.
   */
  piped?: boolean;
  /** Webui idempotency id; echoed unchanged on the user_message. */
  clientMessageId?: string;
}

export interface Sink {
  emit(event: OutputEvent): void;
}

/** One pending steering item: addressable by `id`; `text` is the full
 *  text (structured content flattened). */
interface SteerEntry {
  id: string;
  text: string;
  canceled?: boolean;
  edited?: string;
  /** Harness system notice tag (see BusQueueItem.system): out of the queue
   *  view, refused by cancel/edit. */
  system?: boolean;
}

/**
 * Queue-boundary rule: structured content (content parts) is harness
 * semantic. Wrapper parts (file-include, system-notice) render with their
 * real tags at the wire -- a genuine-harness-marker guarantee that only
 * trusted producers (harness code enqueuing with harness provenance, or
 * INPUT-hook output, which is trusted code) may place in a message. A parts
 * array arriving from an external surface without harness provenance is
 * flattened to plain text so it rides the wire mangled like any user input.
 */
function sanitizeQueuedContent(
  content: string | Array<Record<string, unknown>>,
  source: MessageSource | undefined,
): string | Array<Record<string, unknown>> {
  if (source === "harness" || typeof content === "string" || !Array.isArray(content)) {
    return content;
  }
  return contentToText(content);
}

export interface MessageBusOptions {
  sessionManager: MessageBusSessionManager;
  sink: Sink;
  /** Optional callback to broadcast events to all connected clients. */
  broadcastCallback?: (msg: Record<string, unknown>) => void;
  /**
   * Provider-lane coordinator for top-level session turns (see turn-lanes.ts).
   * SessionManager builds one from the resolved task-lane config and passes it
   * to every bus it owns; buses constructed directly (extensions, tests) omit
   * it and run uncoordinated.
   */
  lanes?: TurnLanes;
}

// Owns the agent run loop; no polling -- enqueue() resolves a per-iteration deferred.
export class MessageBus {
  // The active run loop's promise, or null. This is the single-consumer
  // guard: a second run()/runUntilCancelled() joins the existing loop instead
  // of starting a second consumer on one queue. Two consumers sharing the
  // single-slot #waiter strand parked generators and let one queued message
  // drive overlapping agent.run() calls (duplicate delivery).
  #loopPromise: Promise<void> | null = null;
  #sessionManager: MessageBusSessionManager;
  #sink: Sink;
  #queue: BusQueueItem[];
  #isRunning: boolean;
  #abortController: AbortController;
  #waiter: { resolve: () => void } | null;
  #broadcastCallback: ((msg: Record<string, unknown>) => void) | undefined;
  // Serializes mid-run steering delivery: pipelines are async, so per-item
  // fire-and-forget would let a later submission overtake an earlier one.
  #steerChain: Promise<void> = Promise.resolve();
  // Steering items accepted but not yet handed off (injected into context, or
  // returned by the agent and re-queued as a turn -- see the run-end handoff).
  // Drives the QUEUE_UPDATE chip: pushed at enqueue, removed when the agent
  // appends the item (#prepareIteration fires steer()'s onDelivered), when the
  // idle steer() hands straight to the queue, or immediately when the input
  // pipeline handles/drops it. Removal is by entry handle, not FIFO shift:
  // pipeline-handled items never reach steer(), so settle order can differ
  // from push order. `canceled`/`edited` carry a cancel/edit that landed
  // while the item's INPUT pipeline was in flight: the delivery boundary
  // checks them before handing off (see #deliverSteering).
  #pendingSteers: SteerEntry[] = [];
  readonly #lanes: TurnLanes | null;
  // Active lane wait (null when not waiting). cancel()/interrupt() abort it so
  // a lane-blocked turn unwinds without leaking the slot it might land on.
  #laneWaitAbort: AbortController | null = null;
  // True while the active loop was started with runUntilCancelled (drain): a
  // cancelled bus may still START queued turns, so those lane waits stand.
  #drainActive = false;
  // The last non-cancellation error a turn threw, or null. The error reaches
  // the sink as a COMMAND_RESULT (isRunError), so the loop keeps going for
  // interactive use; one-shot hosts read this to map a failed run to exit 1.
  #lastRunError: unknown = null;

  constructor({ sessionManager, sink, broadcastCallback, lanes }: MessageBusOptions) {
    this.#sessionManager = sessionManager;
    this.#sink = sink;
    this.#broadcastCallback = broadcastCallback;
    this.#lanes = lanes ?? null;
    this.#queue = [];
    this.#isRunning = false;
    // cancel() aborts it; interrupt() does NOT -- the bus keeps waiting for input.
    this.#abortController = new AbortController();
    this.#waiter = null;
  }

  /** Monotonic per-bus queue-item id (cancel/edit addressing; in-memory only,
   *  never persisted -- a replayed log re-mints its own ids). */
  #queueSeq = 0;
  #nextQueueId(): string {
    return `q${++this.#queueSeq}`;
  }

  enqueue(
    content: string | Array<Record<string, unknown>>,
    opts?: { source?: MessageSource; steering?: boolean; images?: ImageAttachment[]; continuation?: boolean; piped?: boolean; clientMessageId?: string; system?: boolean },
  ): void {
    // Continuation: nothing to sanitize, no steering -- just a queue slot.
    if (opts?.continuation) {
      this.#queue.push({ content: "", continuation: true });
      this._wakeWaiter();
      return;
    }
    const clean = sanitizeQueuedContent(content, opts?.source);
    // Steering handoff (piped): content that already ran the INPUT pipeline
    // -- either the steering seam's transform before the agent injected it,
    // or the agent returning items the run never drained. Queue it as a
    // normal turn WITHOUT re-running the pipeline; a second pass would
    // double-transform (file-attachment expands twice, etc.).
    if (opts?.piped) {
      this.#queue.push({ id: this.#nextQueueId(), content: clean, source: opts?.source, piped: true, ...(opts?.system === true ? { system: true } : {}), ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}) });
      this.#emitQueueUpdate();
      this._wakeWaiter();
      return;
    }
    const agent = this.#sessionManager.getAgent();
    if (opts?.steering && !opts?.images && this.#isRunning && agent?.steer) {
      // Same processing, only the delivery slot differs:
      // the agent's steering queue, drained before the next LLM call, instead of waiting for a run-loop slot.
      // The chain preserves submission order across async pipelines.
      // Items carrying images never take this path: steering has no images
      // seam, so they queue and ride the next Agent.run instead of being dropped.
      const text = typeof clean === "string" ? clean : contentToText(clean);
      const entry: SteerEntry = { id: this.#nextQueueId(), text, ...(opts?.system === true ? { system: true } : {}) };
      this.#pendingSteers.push(entry);
      this.#emitQueueUpdate();
      this.#steerChain = this.#steerChain.then(() =>
        this.#deliverSteering(agent, clean, entry, opts?.source, opts?.clientMessageId),
      );
      return;
    }
    this.#queue.push({ id: this.#nextQueueId(), content: clean, source: opts?.source, images: opts?.images, ...(opts?.system === true ? { system: true } : {}), ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}) });
    this.#emitQueueUpdate();
    this._wakeWaiter();
  }

  /** Ends the run loop; the bus is unusable afterwards unless reset(). */
  cancel(): void {
    this.#abortController.abort();
    // A turn parked on a full provider lane must not sit in its retry loop:
    // abort the wait (the coordinator releases a slot that lands mid-abort).
    this.#laneWaitAbort?.abort();
    const agent = this.#sessionManager.getAgent();
    if (agent) agent.cancel();
    this._wakeWaiter();
  }

  /** Cancels the active request and clears the queue, but keeps the run loop alive (Ctrl-C). */
  interrupt(): void {
    const agent = this.#sessionManager.getAgent();
    if (agent) agent.cancel();
    // Same abort as cancel(): the dequeued message parked on a lane is dropped
    // (the queue is cleared), but the run loop stays alive.
    this.#laneWaitAbort?.abort();
    this.#queue = [];
    this.#emitQueueUpdate();
    this._wakeWaiter();
  }

  /** Makes a cancelled bus usable again; the queue is preserved. */
  reset(): void {
    this.#abortController = new AbortController();
    // No touch on #loopPromise: the cancelled loop unwinds asynchronously and
    // its .finally releases the slot. Clearing it here would let a run() race
    // a still-exiting old loop.
  }

  get isCancelled(): boolean {
    return this.#abortController.signal.aborted;
  }

  /** The last turn's non-cancellation error (null after a clean turn start). */
  get lastRunError(): unknown {
    return this.#lastRunError;
  }

  isIdle(): boolean {
    return (
      !this.#isRunning &&
      this.#queue.length === 0 &&
      !this.#abortController.signal.aborted
    );
  }

  get sessionManager(): MessageBusSessionManager {
    return this.#sessionManager;
  }

  get agent(): MessageBusAgent | undefined {
    return this.#sessionManager.getAgent();
  }

  /** @internal */
  get queue(): string[] {
    return this.#queue.map((item) => contentToText(item.content));
  }
  /** @internal Raw queue items (parts + provenance), for testing. */
  get queueItems(): BusQueueItem[] {
    return this.#queue;
  }

  /**
   * The visible queue: pending steers (soonest to reach the model) then
   * queued turns, each addressable by id. Continuations are excluded --
   * they carry no user message and nothing to cancel or edit -- as are
   * system notices (harness completions/questions/etc.): the owner's ruling
   * is that they are not in the user's editable/cancellable queue at all.
   */
  queueView(): QueuedItemView[] {
    const steers: QueuedItemView[] = this.#pendingSteers
      .filter((e) => e.system !== true)
      .map((e) => ({ id: e.id, mode: "steer", text: e.text }));
    const turns: QueuedItemView[] = [];
    for (const item of this.#queue) {
      if (item.continuation === true || item.id === undefined || item.system === true) continue;
      turns.push({ id: item.id, mode: "turn", text: contentToText(item.content) });
    }
    return [...steers, ...turns];
  }

  /**
   * Remove ONE queued item (turn or pending steer) by its queue-view id.
   * False when the id addresses nothing still queued: already dequeued into
   * a running turn, delivered to the model, or never existed -- the caller
   * reports that honestly rather than guessing. A system notice refuses too
   * (the owner's ruling: not cancellable at all -- its id never reaches the
   * view anyway; this is the refusal for a directly-addressed frame). A
   * steer whose INPUT pipeline is in flight is suppressed at the delivery
   * boundary (see #deliverSteering); one already handed to the agent leaves
   * the agent's steering queue too, so a "true" never means "removed from
   * the chip but still coming".
   */
  cancelQueued(id: string): boolean {
    const qi = this.#queue.findIndex((item) => item.id === id);
    if (qi >= 0) {
      if (this.#queue[qi]!.system === true) return false;
      this.#queue.splice(qi, 1);
      this.#emitQueueUpdate();
      return true;
    }
    const entry = this.#pendingSteers.find((e) => e.id === id);
    if (!entry || entry.system === true) return false;
    entry.canceled = true;
    this.agent?.removeSteering?.(id);
    this.#settleSteer(entry);
    return true;
  }

  /**
   * Replace ONE queued item's content in place (position kept): a steer still
   * in the delivery chain takes the new text through its INPUT pipeline (or
   * verbatim if the pipeline is already in flight -- see #deliverSteering);
   * one already in the agent's steering queue is edited in the agent; a queued
   * turn has its content swapped where it sits. False under cancelQueued's
   * "addresses nothing still queued" rule (system notices included). Images
   * on the item ride along: the edit replaces the TEXT, not the attachments.
   */
  editQueued(id: string, content: string): boolean {
    const item = this.#queue.find((i) => i.id === id);
    if (item) {
      if (item.system === true) return false;
      item.content = content;
      this.#emitQueueUpdate();
      return true;
    }
    const entry = this.#pendingSteers.find((e) => e.id === id);
    if (!entry || entry.system === true) return false;
    if (!this.agent?.editSteering?.(id, content)) {
      // Not (yet) in the agent's steering queue: the chain applies it.
      entry.edited = content;
    }
    entry.text = content;
    this.#emitQueueUpdate();
    return true;
  }
  set queue(v: Array<string | BusQueueItem>) {
    this.#queue = v.map((item) => (typeof item === "string" ? { content: item } : item));
  }

  /** @internal */
  get isRunning(): boolean {
    return this.#isRunning;
  }
  set isRunning(v: boolean) {
    this.#isRunning = v;
  }

  /** @internal Pending mid-run steering delivery chain (for testing). */
  get steeringPending(): Promise<void> {
    return this.#steerChain;
  }

  /** @internal */
  get abortController(): AbortController {
    return this.#abortController;
  }

  /** @internal */
  get waiter(): { resolve: () => void } | null {
    return this.#waiter;
  }
  set waiter(v: { resolve: () => void } | null) {
    this.#waiter = v;
  }

  /** Blocks until cancelled. Idempotent: a second call joins the active loop. */
  async run(): Promise<void> {
    return this.#ensureLoop(false);
  }

  /** Like run(), but drains the queue after cancellation before exiting. */
  async runUntilCancelled(): Promise<void> {
    return this.#ensureLoop(true);
  }

  // Single-consumer run loop. The FIRST run()/runUntilCancelled() starts the
  // loop and records its promise; any later call JOINS the same promise
  // instead of spawning a second consumer. Two consumers on one #waiter is
  // the root of the duplicate-delivery bug: the UI hosts
  // (ui-interactive-cli, ui-one-shot) call run() after SessionManager
  // already started the loop, so without this they race the manager's loop
  // and a single queued message can drive two agent.run() calls (the loser
  // then throws AlreadyRunning inside _processMessage).
  #ensureLoop(drain: boolean): Promise<void> {
    if (this.#loopPromise) {
      return this.#loopPromise;
    }
    this.#drainActive = drain;
    const loop = (async () => {
      for await (const item of this._messages(drain)) {
        await this._processMessage(item);
      }
    })();
    const tracked = loop.finally(() => {
      if (this.#loopPromise === tracked) this.#loopPromise = null;
    });
    this.#loopPromise = tracked;
    return tracked;
  }

  _wakeWaiter(): void {
    if (this.#waiter) {
      const resolve = this.#waiter.resolve;
      this.#waiter = null;
      resolve();
    }
  }

  /** Yields queued messages; drains remaining ones after cancellation when drain is set. */
  async *_messages(drain: boolean = false): AsyncGenerator<BusQueueItem> {
    const signal = this.#abortController.signal;
    while (true) {
      while (this.#queue.length > 0) {
        if (signal.aborted && !drain) break;
        const item = this.#queue.shift()!;
        // The dequeued item left the visible queue here, before its turn runs:
        // the view (and the wire's box) must re-attest at the same moment.
        this.#emitQueueUpdate();
        yield item;
      }

      if (signal.aborted) {
        if (!drain) break;
        // Drain mode: exit only once the queue is empty after cancellation.
        if (this.#queue.length === 0) break;
        continue;
      }

      const promise = new Promise<void>((resolve) => {
        this.#waiter = { resolve };
      });
      await promise;
      this.#waiter = null;
    }
  }

  /** Broadcasts to all clients, not just those attached to this session. */
  #emitSessionState(key: string, value: unknown, sessionId?: string): void {
    const event: OutputEvent = {
      type: OUTPUT_EVENT.SESSION_STATE,
      key,
      value,
      sessionId,
    };
    this.#sink.emit(event);

    if (this.#broadcastCallback) {
      this.#broadcastCallback({
        type: "sessionState",
        key,
        value,
        sessionId,
      });
    }
  }

  /**
   * After any turn settles, the context may hold an assistant message whose
   * tool calls never received results (interrupted mid-execution, or a
   * non-cancel escape from the batch). The next request would 400 on a strict
   * backend, so the missing results are synthesized in memory (orphan results
   * dropped). The session log keeps its original lines: replay repair
   * re-derives the identical repair on resume.
   */
  #repairInterruptedToolCalls(agent: MessageBusAgent): void {
    if (typeof agent.getMessages !== "function" || typeof agent.replaceContext !== "function") {
      return;
    }
    const { messages, repaired, dropped } = repairToolCalls(agent.getMessages());
    if (repaired.length === 0 && dropped.length === 0) return;

    agent.replaceContext(messages);

    const parts: string[] = [];
    if (repaired.length > 0) {
      parts.push(`synthesized results for interrupted tool call(s): ${repaired.join(", ")}`);
    }
    if (dropped.length > 0) {
      parts.push(`dropped ${dropped.length} orphan tool result(s)`);
    }
    this.#sink.emit({
      type: OUTPUT_EVENT.SYSTEM_MESSAGE,
      content: `Repaired interrupted tool calls: ${parts.join("; ")}.`,
    });
  }

  /**
   * INPUT hook pipeline, shared by the run loop and steering delivery.
   * Hooks see flattened text; the structured content (with its trust parts) is what reaches the agent.
   * The pipeline adopts a handler's InputHookResult fields (action/content) onto this payload.
   */
  async #runInputPipeline(
    agent: MessageBusAgent,
    content: string | Array<Record<string, unknown>>,
    source: MessageSource | undefined,
  ): Promise<{ content: string | Array<Record<string, unknown>>; images?: ImageAttachment[]; handled: boolean }> {
    if (!agent.hooks) return { content, handled: false };

    const inputData: InputPipelineData = {
      text: contentToText(content),
      source: "interactive",
      origin: source,
      agent,
    };
    const inputResult = (await agent.hooks.runHookPipeline(
      HOOKS.INPUT,
      inputData,
      { shouldStop: (result: unknown) => (result as { action?: string })?.action === "handled" },
    )) as { stopped?: boolean };
    if (inputResult.stopped) return { content, handled: true };

    if (inputData.action === "transform" && inputData.content !== undefined) {
      // A transform replaces the content. Structured results pass through with the hook's own parts (INPUT-hook output
      // is trusted code; the wire applies each part type's trust spec)
      return {
        content:
          typeof inputData.content === "string" && Array.isArray(content)
            ? [{ type: "untrusted", text: inputData.content }]
            : inputData.content,
        // Images adopted from the hook ride the message's `images` (see Agent.run); not inlined into content parts.
        images: inputData.images,
        handled: false,
      };
    }
    return { content, handled: false };
  }

  /** Steering delivery: INPUT pipeline, then the agent's steering seam.
   * Steering has no images seam; a transform's images are dropped here. */
  async #deliverSteering(
    agent: MessageBusAgent,
    content: string | Array<Record<string, unknown>>,
    entry: SteerEntry,
    source: MessageSource | undefined,
    clientMessageId?: string,
  ): Promise<void> {
    try {
      if (entry.canceled) {
        this.#settleSteer(entry);
        return;
      }
      const pipedSource = entry.edited ?? content;
      const piped = await this.#runInputPipeline(agent, pipedSource, source);
      if (piped.handled) {
        // Never reaches the agent: the pipeline consumed it (slash command),
        // so it is settled immediately.
        this.#settleSteer(entry);
        return;
      }
      // Cancel/edit checkpoints at the delivery boundary: a cancel that
      // landed during the pipeline suppresses the handoff; an edit that
      // landed DURING it replaces the content VERBATIM -- the pipeline ran
      // on the pre-edit text, and re-piping would race any further edit
      // (a user's explicit replacement is the latest intent; the transform
      // pass is the one thing it skips). An edit that landed BEFORE the
      // pipeline started was already piped as `pipedSource` above.
      if (entry.canceled) {
        this.#settleSteer(entry);
        return;
      }
      const delivered =
        entry.edited !== undefined && entry.edited !== pipedSource ? entry.edited : piped.content;
      // The chip stays pending until the model actually sees the message --
      // #prepareIteration fires this callback when it appends the item to
      // context -- NOT when steer() accepts the push. Acceptance can lead
      // injection by a whole LLM call or tool run, and that gap is exactly
      // the window the chip exists to cover.
      // `source` must ride through: without it a harness notice appended by
      // #drainSteering lands as user input, downgrading the trusted/untrusted
      // security framing the producer placed in the content parts.
      agent.steer!(delivered, () => this.#settleSteer(entry), {
        id: entry.id,
        ...(source !== undefined ? { source } : {}),
        ...(entry.system === true ? { system: true } : {}),
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      });
    } catch (e: unknown) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: isExpectedError(e) ? (e as Error).message : formatError(e),
      });
      this.#settleSteer(entry);
    }
  }

  /** Settles one steering entry (injected, pipeline-handled, or errored): chip updates. */
  #settleSteer(entry: SteerEntry): void {
    const i = this.#pendingSteers.indexOf(entry);
    if (i >= 0) this.#pendingSteers.splice(i, 1);
    this.#emitQueueUpdate();
  }

  /** pending/preview stay steer-only (the CLI chip's contract); items is the full view.
   *  System notices are excluded from ALL THREE: the chip counts what the user
   *  can still act on, and a steered completion is neither pending nor
   *  previewable -- showing it there would put it back in the user's face. */
  #emitQueueUpdate(): void {
    const steers = this.#pendingSteers.filter((e) => e.system !== true);
    this.#sink.emit({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: steers.length,
      preview: steers[0]?.text ?? "",
      items: this.queueView(),
    });
  }

  /** Runs the input hook pipeline, then hands off to the agent. */
  async _processMessage(item: string | BusQueueItem): Promise<void> {
    // Accept a bare string (tests / simple callers) or a full queue item.
    const source: MessageSource | undefined = typeof item === "string" ? undefined : item.source;
    let content: string | Array<Record<string, unknown>> =
      typeof item === "string" ? item : item.content;
    this.#isRunning = true;
    this.#lastRunError = null;
    const agent = this.#sessionManager.getAgent();
    if (!agent) {
      this.#isRunning = false;
      this.#emitSessionState("working", false);
      return;
    }

    // sessionId lets the frontend track per-session working state.
    const agentSid = (agent as { sessionId?: string }).sessionId;
    this.#emitSessionState("working", true, agentSid);

    // Reset before processing so a leftover cancel from an interrupt can't swallow this run.
    agent.resetCancel();

    const continuation = typeof item !== "string" && item.continuation === true;
    // Steering handoff: the INPUT pipeline already ran at submission; this
    // content is final and just needs its turn (see BusQueueItem.piped).
    const isPiped = typeof item !== "string" && item.piped === true;

    // INPUT pipelines and commands see user messages only; a continuation
    // turn carries no content and goes straight to the model.
    let images: ImageAttachment[] | undefined;
    if (!continuation && !isPiped) {
      const piped = await this.#runInputPipeline(agent, content, source);
      if (piped.handled) {
        this.#isRunning = false;
        this.#emitSessionState("working", false, agentSid);
        return;
      }
      content = piped.content;
      // Images adopted from an INPUT transform ride Agent.run's images field;
      // queue-item images (webui uploads) fill in when no transform adopted any.
      images = piped.images ?? (typeof item === "string" ? undefined : item.images);
    }

    // Provider-lane gate: take a slot on the agent's CURRENT model lane before
    // the turn runs (see turn-lanes.ts). The lane is decided here, not at bus
    // construction, so /model or profile swaps between turns retarget it; a
    // mid-turn model change keeps holding the original slot until release.
    // While the lane is full the message parks here with a visible status
    // event; cancel/interrupt abort the wait and this turn simply unwinds.
    const releaseLane = await this.#acquireLane(agent);
    if (!releaseLane) {
      this.#isRunning = false;
      this.#emitSessionState("working", false, agentSid);
      return;
    }

    try {
      if (continuation) {
        // Agents without the continuation seam (test fakes) are a no-op: the
        // answered tool results are persisted, the next turn picks them up.
        if (typeof agent.continueRun === "function") await agent.continueRun();
      } else {
        const runOpts: { source?: MessageSource; clientMessageId?: string } = {};
        if (source !== undefined) runOpts.source = source;
        if (typeof item !== "string" && item.clientMessageId !== undefined) {
          runOpts.clientMessageId = item.clientMessageId;
        }
        await agent.run(content, images, Object.keys(runOpts).length > 0 ? runOpts : undefined);
      }
    } catch (e: unknown) {
      // Suppress cancellation errors on interrupt — the UI already
      // prints an "Interrupted" message, so the full error is noise.
      const isCancellation =
        (e instanceof LlmError && e.type === "cancelled") ||
        (e instanceof Error && e.name === "AbortError") ||
        LlmError.isCancelled(e);

      if (!isCancellation) {
        this.#lastRunError = e;
        this.#sink.emit({
          type: OUTPUT_EVENT.COMMAND_RESULT,
          content: isExpectedError(e) ? (e as Error).message : formatError(e),
          isRunError: true,
        });
      }
    } finally {
      // Repair on every settle path -- cancel, error, success. A non-cancel
      // escape from the tool batch (executor construction, plane death, a
      // storage throw) otherwise leaves an unpaired assistant(tool_calls) in
      // the context, and every later request re-sends it: strict backends 400
      // on the same broken history forever, a wedge that only a process
      // restart healed (replay repairs, and nothing live did). The repair is
      // pure and no-ops on healthy contexts, so the success path pays one
      // scan. Held questions are unreachable here: the question tool awaits
      // inline (no settle mid-hold), and resume re-presentations dismiss
      // before any new turn queues, so no legit hold can be synthesized over.
      this.#repairInterruptedToolCalls(agent);
      // Release on every settle path: success, error, or cancel.
      await releaseLane();
    }

    // Steering handoff: a submission that arrived after this run's final
    // #prepareIteration drain (during the last response's streaming, say)
    // sits in the agent's steering queue with no LLM call left to inject it.
    // Parked-there is message loss dressed as patience -- hand the items back
    // as normal queued turns (piped: the INPUT pipeline ran at submission) so
    // the loop keeps working without waiting for someone to send a message.
    // The chip settles at the handoff; the items surface as user_message
    // echoes when their turns start. On cancel the loop exits and the items
    // ride the queue like any other pending message (kept, or run under a
    // drain); interrupt cleared the queue before this, so a parked steer
    // lands as a fresh submission rather than vanishing.
    for (const parked of agent.takeUndeliveredSteering?.() ?? []) {
      this.enqueue(parked.content, {
        source: parked.source,
        piped: true,
        // The system tag must survive the re-enqueue: a dropped tag would
        // put the notice back in the user's box as a cancellable turn row.
        ...(parked.system === true ? { system: true } : {}),
        ...(parked.clientMessageId !== undefined ? { clientMessageId: parked.clientMessageId } : {}),
      });
      parked.onDelivered?.();
    }

    this.#isRunning = false;
    this.#emitSessionState("working", false, agentSid);
  }

  /**
   * Wait for a provider-lane slot for this turn. Resolves to the release
   * callback (a no-op when no coordinator is wired), or null when
   * cancel()/interrupt() aborted the wait, in which case the turn must not
   * run and a slot that landed mid-abort was already handed back.
   */
  async #acquireLane(agent: MessageBusAgent): Promise<(() => Promise<void>) | null> {
    if (!this.#lanes) return async () => {};
    // A cancel that landed before we got here (during the input pipeline, say)
    // must not park a turn the loop will never see finish: outside drain mode
    // the loop unwinds right after this message, so skip the wait entirely.
    if (this.#abortController.signal.aborted && !this.#drainActive) return null;
    const ctrl = new AbortController();
    this.#laneWaitAbort = ctrl;
    try {
      return await this.#lanes.acquireTurn(agent.model ?? "", {
        signal: ctrl.signal,
        onWaiting: (lane) => {
          this.#sink.emit({
            type: OUTPUT_EVENT.SYSTEM_MESSAGE,
            content: `Waiting for provider lane '${lane === "" ? "_" : lane}'...`,
          });
        },
      });
    } finally {
      this.#laneWaitAbort = null;
    }
  }

  async executeCommand(cmdText: string): Promise<number | undefined> {
    const agent = this.#sessionManager.getAgent();
    const cmd = parseCommand(cmdText, agent?.commandRegistry);

    if (!agent) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: "No agent available.",
      });
      return;
    }

    // Rewriting/branching the context mid-turn could corrupt both histories: in-flight loop would append to the array being undone,
    // or a fork would snapshot an agent whose turn is still writing. Commands
    // declare the property (CommandDefinition.mutatesSession); the same
    // registry lookup dispatch uses resolves core and extension commands alike.
    const def = agent.commandRegistry?.get(cmd._customCommand ?? cmd.type);
    if (this.#isRunning && def?.mutatesSession === true) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content:
          `/${cmd.type} is not available while the session is running — ` +
          `wait for it to finish or interrupt (Ctrl-C) first.`,
      });
      return ACTIONS.ERROR;
    }

    const result = await agent.executeCommand(cmd);

    if (!result) {
      return;
    }

    // Bitflags: multiple actions can fire simultaneously.
    // PROMPT enqueues the content as a user message so the normal run loop sends it to the LLM.
    if (result.action && (result.action & ACTIONS.PROMPT) && result.content) {
      this.enqueue(result.content);
    }

    if (result.action && (result.action & ACTIONS.ERROR) && result.error) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: result.error,
      });
    }

    if (result.action && (result.action & ACTIONS.DISPLAY) && result.content) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: result.content,
      });
    }

    // Backward compat: action absent means error/content are the payload.
    // Only triggers when action is null/undefined, not 0 (a valid "no action" bitflag).
    if (result.action == null && result.error) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: result.error,
      });
    }
    if (result.action == null && result.content) {
      this.#sink.emit({
        type: OUTPUT_EVENT.COMMAND_RESULT,
        content: result.content,
      });
    }

    return result.action;
  }
}
