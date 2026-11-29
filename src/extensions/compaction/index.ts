import { CompactionStrategy, CompactionStrategyRegistry, requireContextLimit } from "./strategies.ts";
import { SummarizeStrategy, SUMMARIZE_SHORT_VARIANT } from "./strategies/summarize.ts";
import { DropStrategy } from "./strategies/drop.ts";
import { TokenAwareStrategy } from "./strategies/token-aware.ts";
import { TrimStrategy } from "./strategies/trim.ts";
import { PassTheBatonStrategy, hasBatonNotice, isBatonNoticeMessage, recentWindow, mergeStashWindows } from "./strategies/pass-the-baton.ts";
import {
  shouldCompact,
  estimateContextTokens,
  estimatorFor,
  downgradeOlderImages,
  ensureUserTurnGuard,
  createSummaryChat,
  type CompactionSettings,
  type WireRenderContext,
} from "./utils.ts";
import { WatermarkTracker } from "./watermark.ts";
import { BatonStore, formatBatonPlanMessage } from "./baton.ts";
import { registerCompactCommand } from "./command.ts";
import { BATON_NOTICE_PROMPT } from "./prompts.ts";
import { HOOKS } from "@core/hooks.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { isContextOverflowError } from "@core/llm-client/retry.ts";
import { logger } from "@utils/logger.ts";
import { LlmError, formatError } from "@core/error.ts";
import { Message } from "@core/context/message.ts";
import type { Agent } from "@core/agent.ts";
import { CoreContext, ExtensionInstance, CommandsRegisterPayload, getExtensionConfig } from "@core/extensions/types.ts";
import { resolveModelConfig, type ModelConfig } from "@core/config/providers.ts";
import { matcher, completion } from "./completions.ts";

/**
 * Images kept (payload intact) by the overflow-rescue downgrade: the newest
 * N image payloads in the context survive, everything older is replaced by
 * the placeholder text. Aggressive on purpose -- on the rescue path the
 * full-size request already failed once, and the freshest screenshots are
 * the only pixels the model plausibly still needs (older captures keep
 * their on-disk path in the tool-result text and stay re-readable).
 * Downgrades are monotonic: a message already carrying the placeholder is
 * never rewritten again (see downgradeOlderImages), so cuts only advance
 * forward and the prompt-cache prefix survives.
 */
export const RESCUE_KEEP_RECENT_IMAGES = 2;

/**
 * The overflow-rescue AIM ladder (opencode's SHRINK_STEPS, survey run
 * adhoc-20261118-image-compaction-survey). Attempt k of an overflow
 * episode aims at REAIM_SHRINK_STEPS[k] of its base size: the FIRST
 * rescue uses the billed budget (contextLimit - reserveTokens) as base --
 * the hysteresis target, meaningfully BELOW the trigger, so a reduction
 * that lands here cannot refire until real new weight crosses the trigger
 * again -- and every re-aim uses the FIRST rejected request's size as
 * base (the provider's acceptance ceiling is unknown; a shrinking
 * fraction of the proven-rejected size is the only honest target). Every
 * aim is additionally clamped strictly below the size that was just
 * rejected: an identical retry can never heal an overflow (2026-11-18
 * incident #2: identical re-issues 400-looped the session). Hard cap:
 * the ladder length counted in RE-ISSUED sends -- one initial rescue +
 * 3 re-aims -- then the episode stops honestly and the error surfaces.
 * Mid-episode entries additionally require a context-class rejection
 * signature (see isContextClassRejection); a transient body merely
 * QUOTING an overflow phrase surfaces untouched and keeps the episode.
 * Cleared when a request is accepted (provider:response).
 */
export const REAIM_SHRINK_STEPS: number[] = [0.85, 0.7, 0.5, 0.35];

/**
 * True when a provider rejection is a CONTEXT-CLASS refusal -- the
 * backend itself rejecting the prompt (a 4xx status), or carrying the
 * structured context_length_exceeded code -- as opposed to a transient
 * 5xx whose body merely QUOTES an overflow phrase (the
 * 2026-11-18 morning-incident shape: a gateway wrap quoting "maximum
 * context length" at 52% of the window). isContextOverflowError matches
 * both (it pattern-matches the embedded body); this separates them for
 * the MID-EPISODE gate discriminator -- see the PROVIDER_ERROR hook.
 */
function isContextClassRejection(e: unknown): boolean {
  if (!(e instanceof LlmError) || e.type !== "api") return false;
  if (e.status !== undefined && e.status >= 400 && e.status < 500) return true;
  return /context_length_exceeded/i.test(e.message);
}

/**
 * The model config compaction resolves using same resolution the agent's own loop uses (resolveModelConfig),
 * so an unregistered model (common for --ai-url setups that publish no model list) falls back to the
 * agent's contextLimit instead of erroring on every LLM call. A window that still does not resolve is a config error (requireContextLimit)
 */
function getModelConfig(agent: Agent): ModelConfig {
  const modelConfig = resolveModelConfig(
    agent.model,
    agent.modelRegistry,
    agent.contextLimit,
    agent.reasoningEffort,
  );
  requireContextLimit(modelConfig.contextLimit);
  return modelConfig;
}

export function create(core: CoreContext): ExtensionInstance | null {
  // Boot gate only: enabled=false at boot means this extension never exists
  // (X/P1 loader gate, unchanged). A live on->off rides the per-trigger read
  // in the CONTEXT hook, never a captured block.
  if (!getExtensionConfig<CompactionSettings>(core, "compaction").enabled) return null;

  /**
   * Per-run settings view: the live block for this generation plus the
   * EFFECTIVE context window. An explicit compaction.contextLimit always
   * wins; otherwise callers that know the agent's resolved model config
   * pass it and the window is the EFFECTIVE MODEL WINDOW -- the same
   * resolveModelConfig value the shouldCompact trigger bills against. The
   * core knob (core.resolved.contextLimit, default 128000) must NOT budget
   * a larger-window model (2026-11-15 victim: a 262144-token model got a
   * ~120k keep and a ~246k trigger). Only views with no agent context --
   * the /compact <n> keep path and its debug dump -- fall back to
   * core.resolved. strategies.ts pins that the CALLER resolves the window;
   * the config block stays byte-untouched either way.
   */
  function runSettings(modelConfig?: ModelConfig | null): CompactionSettings {
    const s = getExtensionConfig<CompactionSettings>(core, "compaction");
    return {
      ...s,
      contextLimit:
        s.contextLimit ?? (modelConfig ? modelConfig.contextLimit : core.resolved?.contextLimit),
    };
  }

  /**
   * getModelConfig, tolerant of duck-typed/embedded agents that resolve no
   * window at all (no registry entry, no agent.contextLimit): null, so the
   * settings view falls back to core.resolved exactly as before. The
   * CONTEXT hook keeps the strict getModelConfig -- an unresolvable window
   * there is a config error and must surface.
   */
  function tryModelConfig(agent: Agent): ModelConfig | null {
    try {
      return getModelConfig(agent);
    } catch {
      return null;
    }
  }

  const strategyRegistry = new CompactionStrategyRegistry();
  strategyRegistry.register(new SummarizeStrategy());
  strategyRegistry.register(new DropStrategy());
  strategyRegistry.register(new SummarizeStrategy(SUMMARIZE_SHORT_VARIANT));
  strategyRegistry.register(new TokenAwareStrategy());
  strategyRegistry.register(new TrimStrategy());
  strategyRegistry.register(new PassTheBatonStrategy());

  const batons = new BatonStore();

  /**
   * Overflow-episode state per agent (re-aim ladder + monotonicity law,
   * see REAIM_SHRINK_STEPS). Keyed by the agent OBJECT in a WeakMap: the
   * episode is an incident on one running agent, never a fact to outlive
   * it, and there is no safe shared key for sessionId-less agents.
   * Created only once an overflow rejection passes the plausibility gate
   * (a quoting-body refusal must not arm the gate bypass), cleared when a
   * request is accepted.
   */
  interface RescueEpisode {
    /**
     * max(watermark, image-aware estimate) of the request the FIRST rejection
     * arrived at -- the re-aim base in watermarked space: the estimate-space
     * ladder could aim "under budget" while still exceeding the real window.
     */
    firstRejected: number;
    /** Rescue attempts consumed (rung index into REAIM_SHRINK_STEPS). */
    attempts: number;
    /** max(watermark, image-aware estimate) of the most recent rejection (monotonicity law). */
    lastRejected: number;
    /** Weight of the last context we re-issued (max-based too); guards the ladder reset. */
    lastIssued: number;
  }
  const rescueEpisodes = new WeakMap<object, RescueEpisode>();

  const watermarks = new WatermarkTracker();

  // The helpers below nest in create() to close over core and the registry;
  // every config value is read per run through getExtensionConfig
  // (runSettings). The pure machinery lives in sibling modules:
  // watermark.ts, baton.ts, command.ts.

  /**
   * The session's wire-render context for compaction: the same mangler and
   * WireFormat the main loop would use for these messages. Tolerant of
   * duck-typed clients (test mocks); a missing format only matters if a
   * tool-result part actually reaches the dump, where it then throws --
   * exactly like the wire would.
   */
  function wireFor(agent: Agent, modelConfig: ModelConfig | null): WireRenderContext {
    const client = agent.llmClient as
      | { markerMangler?: WireRenderContext["mangler"]; resolveWireFormat?: (mc: ModelConfig | null) => WireRenderContext["wireFormat"] }
      | null
      | undefined;
    return {
      mangler: client?.markerMangler ?? null,
      wireFormat: client?.resolveWireFormat?.(modelConfig) ?? null,
    };
  }

  /**
   * Perform the actual compaction. Returns false when compaction is
   * declined or fails (including a strategy boundary that would orphan a
   * tool message) so the caller leaves the context untouched. `s` is the
   * caller's settings view (one live read, shared by canCompact +
   * execute so the pair always agrees).
   */
  async function _performCompaction(
    agent: Agent,
    strategy: CompactionStrategy,
    s: CompactionSettings,
    /**
     * Overflow rescue only: park the compaction_result event instead of
     * firing it. The rescue may UNDO a reported-successful compaction (the
     * monotonicity-law rollback below), and a durable marker written for a
     * phantom reduction would truncate replays at a checkpoint the live
     * session never kept. The rescuer fires the parked payload itself, only
     * after the reduction has actually landed.
     */
    parkResultEvent?: (data: Record<string, unknown>) => void,
  ): Promise<boolean> {
    const messages = agent.context.getMessages(); // defensive copy — strategies expect Message[]
    const model = agent.model;
    const modelConfig = getModelConfig(agent);

    // Wire-render context: the dump speaks the session's presentation
    // (genuine wrappers via the resolved WireFormat, payloads pre-mangled).
    const wire = wireFor(agent, modelConfig);

    const llmChat = createSummaryChat(agent, modelConfig);

    try {
      const result = await strategy.execute(messages, s, llmChat, model, wire);
      if (!result) return false;

      const compactedCount = result.messagesCompacted;
      const tailCut = result.keepFrom === "tail";
      const keptMessages = tailCut
        ? messages.slice(0, messages.length - compactedCount)
        : messages.slice(compactedCount);

      // Safety net against custom strategies: a tool message must never be
      // the first kept message without its parent assistant tool_calls
      // message — strict OpenAI-compatible backends reject that.
      const firstKept = keptMessages.find((m) => m.role !== "system");
      if (firstKept?.role === "tool") {
        logger.error(
          `[compaction] aborted: '${strategy.name}' kept window starts with an orphaned tool message; context left unchanged`,
        );
        return false;
      }

      // Tail-cut stash bookkeeping (pass-the-baton): whatever the strategy
      // hands in result.batonStash -- the popped tail on a pop, the recent
      // window snapshot on a notice-only append -- is mirrored to the live
      // map and the <session-id>.baton.json file BEFORE the context is
      // rewritten, so a handoff landing on this turn always has verbatim
      // turns to replay. When a pop finds an older un-replayed stash (the
      // model ignored the last pop and kept working), the old window is
      // MERGED ahead of the new cut and re-capped to the newest budget
      // window: timeline-wise the old popped tail sits between the kept
      // prefix and this pop's messages, and dropping it would lose the
      // newest narrated work. Best-effort mirror: a failed write must not
      // abort the baton itself.
      //
      // Declined outright without a real sessionId when a pop would lose
      // messages: the pop is only safe because the stash can hand the tail
      // back, and there is no safe shared key for sessionId-less agents
      // (bare factory-built workers, embeds) on this shared instance.
      // Losing the tail unrecoverably is worse than not compacting;
      // callers degrade onward (the overflow rescue chains to trim/drop).
      // A notice-only append costs nothing to lose and still runs without
      // a stash.
      if (tailCut && compactedCount > 0 && !agent.sessionId) {
        logger.warn(
          "[compaction] pass-the-baton declined: agent has no sessionId to stash the popped tail under",
        );
        return false;
      }
      if (tailCut) {
        const fresh = result.batonStash ?? messages.slice(messages.length - compactedCount);
        const prior = batons.get(agent.sessionId);
        const source =
          compactedCount > 0 && prior && !prior.replayPending
            ? mergeStashWindows(prior.popped, fresh)
            : fresh;
        const maxKeep = result.metadata?.maxKeepTokens;
        const stashed =
          typeof maxKeep === "number"
            ? recentWindow(source, estimatorFor(wire), maxKeep, result.appendNotice ?? "")
            : source;
        if (stashed.length > 0 && agent.sessionId) {
          await batons.stash(agent.sessionId, stashed);
        }
      }

      const newContext: Message[] = [...keptMessages];

      if (result.summary) {
        // Harness message: the wrapper tag parts are trusted and reach the
        // model with their real names; the summary body is model-generated,
        // so it rides an `untrusted` part that the wire serializer mangles.
        // Context and session log keep the raw summary.
        const tag = "previous-context-summary";
        const summaryMsg = new Message({
          role: "harness",
          source: "harness",
          content: [
            { type: "text", text: `<${tag}>` },
            { type: "untrusted", text: result.summary },
            { type: "text", text: `</${tag}>` },
          ],
        });
        newContext.unshift(summaryMsg);
      }

      if (result.appendNotice) {
        // Harness system-notice: verbatim at the wire per the wrapper trust
        // spec. Its harness role also satisfies ensureUserTurnGuard, so the
        // baton notice stays the last message in the context.
        newContext.push(
          new Message({
            role: "harness",
            source: "harness",
            content: [{ type: "system-notice", text: result.appendNotice }],
          }),
        );
      }

      agent.replaceContext(ensureUserTurnGuard(newContext, s.userTurnGuardPrompt));

      // Normalized to the CompactionResultEvent shape (core/context/
      // output.ts) so any sink bridge can forward it verbatim: token
      // figures come from the strategy metadata, and a strategy with no
      // summary (baton, drop, trim) omits the field rather than sending
      // null -- consumers render "Summary: null" if it is present. Every
      // successful reduction fires this event: the session-log writer
      // persists the durable compaction marker from it (summary present or
      // mechanical), which is what keeps a restart from replaying the
      // pre-compaction history whole.
      const resultEventData: Record<string, unknown> = {
        messagesCompacted: result.messagesCompacted,
        tokensBefore: result.metadata?.tokensBefore,
        tokensAfter: result.metadata?.tokensAfter,
        strategy: result.metadata?.strategyName ?? strategy.name,
        ...(result.summary ? { summary: result.summary } : {}),
      };
      if (parkResultEvent) {
        parkResultEvent(resultEventData);
      } else {
        await core.hooks.notifyHooks(HOOKS.OUTPUT_EVENT, {
          type: "compaction_result",
          data: resultEventData,
          agent,
        });
      }
      return true;

    } catch (e: unknown) {
      // Compaction failure is non-fatal — log and continue
      logger.error(`[compaction] error: ${formatError(e)}`);
      return false;
    }
  }

  const instance: ExtensionInstance & {
    registry: CompactionStrategyRegistry;
    settings: CompactionSettings;
    getStrategyList(): Array<{ name: string; description: string }>;
  } = {
    hooks: {
      /** Mount registry on agent for completion access. */
      [HOOKS.AGENT_TOOL_CONTEXT]: async ({ agent }) => {
        (agent as { compactionRegistry?: typeof strategyRegistry }).compactionRegistry = strategyRegistry;
      },

      // Runs before each LLM call; on an over-budget context drives the
      // baton flow (notice-first append, then degrade pop once the model
      // has demonstrably ignored the notice -- see the strategy doctrine).
      [HOOKS.CONTEXT]: async ({ messages, agent }) => {
        // Baton replay (first act of the fresh session): re-append the
        // stashed recent window verbatim, right after the plan message the
        // drain already placed in context (bus messages enter the context
        // before this hook fires, so the order is always plan-then-tail).
        // The stash-side boundary rule guarantees the window never starts
        // with a tool result orphaned from its parent assistant turn.
        const st = batons.get(agent?.sessionId);
        if (st?.replayPending) {
          await batons.drop(agent);
          const current = agent.context.getMessages();
          agent.replaceContext([...current, ...st.popped]);
          return { messages: agent.buildMessages() };
        }

        // Live reads only: an enabled on->off swap stops the NEXT trigger
        // from compacting (a run already in flight finishes -- P8's benign
        // twin). Direct accessor calls per use (no block binding); the
        // strategy view is the runSettings read below, once the model
        // window is known.
        if (!getExtensionConfig<CompactionSettings>(core, "compaction").enabled) return;

        const nonSystemMessages = messages.filter((m) => m.role !== "system");

        if (
          nonSystemMessages.length <=
          getExtensionConfig<CompactionSettings>(core, "compaction").keepRecentMessages * 2
        )
          return;

        const modelConfig = getModelConfig(agent);
        // R2: the strategy budget is resolved against the EFFECTIVE model
        // window -- the same value shouldCompact bills below -- not the
        // core contextLimit (default 128000), which under-counts
        // large-window models into an oversized pop.
        const s = runSettings(modelConfig);
        // The trigger bills the FULL window: the system prompt (base prompt +
        // AGENTS.md + skill chunks) rides every request, so estimating only
        // the conversation under-counts and the provider overflows before
        // compaction fires. Strategies still see -- and evict -- only the
        // non-system messages.
        // The last call's provider-reported prompt size (net + cached) rides in
        // as the second opinion: the local chars/4 estimate loses the race
        // against the tokenizer on code-heavy sessions, and the window dies at
        // finish_reason=length before the estimate ever crosses the gate.
        // The watermark generalizes it: billedTotal of the last ACCEPTED
        // response + the appended delta, so the number tracks the live
        // context instead of a stale snapshot. The raw tracker read stays
        // as the floor when no anchor is alive (fresh session, post-shrink).
        const usage = agent.context.getTokenUsage?.();
        const actualPromptTokens = usage ? (usage.promptTokens ?? 0) + (usage.cachedTokens ?? 0) : 0;
        const anchorFloor = watermarks.tokens(agent) ?? 0;
        if (
          !shouldCompact(
            messages,
            modelConfig.contextLimit,
            s.reserveTokens,
            wireFor(agent, modelConfig),
            Math.max(actualPromptTokens, anchorFloor),
          )
        )
          return;

        const strategy = strategyRegistry.get(s.strategy) || strategyRegistry.getDefault();
        if (!strategy) return;

        if (!strategy.canCompact(nonSystemMessages, s)) return;

        // _performCompaction rewrites agent.context in place.
        const compacted = await _performCompaction(agent, strategy, s);
        if (!compacted) return;

        return { messages: agent.buildMessages() };
      },

      /**
       * Baton handoff detection -- where the notice is CONSUMED. After
       * pass-the-baton appends its notice (notice-first: nothing popped)
       * there are two ways the session ends, and both must reach the same
       * fresh context:
       *
       *  A. The model calls the handoff tool. The handoff-tool extension
       *     (higher TURN_END priority, already run) clears the context and
       *     enqueues its plan; we only mark the stash for replay. The
       *     clear happened above us, so path A replays the LAST KNOWN
       *     stash (the append-time snapshot or the last pop's tail) -- the
       *     wrap-up itself lives inside the handoff plan.
       *  B. The model ignores the tool and just emits its handoff as a
       *     final summary message with stop ("completion"). We treat that
       *     the same: clear, restart on the summary as the plan (the same
       *     clear/ensureSystemPrompt/enqueue/claim sequence the handoff
       *     tool runs, owned by us), and mark the stash for replay.
       *
       * Stash-before-clear (R3): this clear wipes the context the recent
       * turns live in, and the plan text promises "Its most recent turns
       * are appended verbatim below". On path B nothing has popped yet
       * (notice-first), so the replay copy must be taken NOW: the last
       * stashed window merged with everything that arrived after the
       * notice, re-capped to the newest budget window. On path A the
       * context is already gone before this hook runs -- hence A's
       * documented best-effort limitation above.
       *
       * The replay itself happens in the CONTEXT hook so it lands after
       * the enqueued plan message (drained into context before that hook
       * fires). Abnormal endings drop the baton: a cancelled or errored
       * turn must not hijack whatever comes next.
       */
      [HOOKS.TURN_END]: async ({ reason, cancelled, agent, toolResults, claimTurn, message }) => {
        if (!agent) return;
        const st = batons.get(agent.sessionId);
        if (!st) return;

        if (cancelled || reason === "error" || reason === "max_iterations" || reason === "empty_response") {
          await batons.drop(agent);
          return;
        }

        // The handoff tool's registered name ("handoff" in the handoff-tool
        // extension; referenced by name only — no dependency on it).
        const notice =
          getExtensionConfig<CompactionSettings>(core, "compaction").batonNoticePrompt ??
          BATON_NOTICE_PROMPT;
        if (toolResults?.some((tr) => tr.toolName === "handoff")) {
          // Path A, armed on a precondition instead of the call alone: the
          // handoff tool cleared the context on success, so our notice is
          // gone only when the restart actually happened. A failed call
          // (ToolResult.err on bad input) or a synthesized skip (length-
          // stop, maxToolCalls cap) leaves the context — and the notice —
          // intact; replaying the tail into that live context would undo
          // the pop. Keep the stash: a real handoff or a narrated wrap-up
          // can still take the baton on a later turn.
          if (hasBatonNotice(agent.context.getMessages(), notice)) return;
          // Handoff-tool already claimed the turn and enqueued the plan.
          // Nothing to do but queue the tail replay.
          st.replayPending = true;
          return;
        }

        if (reason !== "completion" || st.replayPending) return;

        // Path B: only if our notice is still in the context — the model
        // narrated its wrap-up in response to the baton. (If the notice is
        // gone the context was rewritten out from under us; drop the baton
        // rather than hijack the session.)
        if (!hasBatonNotice(agent.context.getMessages(), notice)) {
          await batons.drop(agent);
          return;
        }

        // Continuation-seam guard: enqueue() reaches a draining consumer only
        // when the host wired agent.enqueueCallback (the session bus does;
        // factory-built task/subagent workers leave it null, where enqueue()
        // is a silent no-op). Clearing such an agent would destroy its work
        // with no plan to restart on — the baton is dropped, not taken.
        if (typeof (agent as { enqueueCallback?: unknown }).enqueueCallback !== "function") {
          await batons.drop(agent);
          return;
        }

        // Own the continuation before any await, mirroring the handoff
        // tool: a failed claim means another handler owns this turn.
        if (claimTurn && !claimTurn()) return;

        const summary =
          typeof message === "string" && message.trim().length > 0
            ? message
            : "(The previous agent hit the context limit and stopped without a written summary. Its most recent turns are appended verbatim below.)";
        try {
          // STASH BEFORE THE CLEAR (R3): merge the last stashed window
          // with everything appended after the notice -- the work the
          // model did while wrapping up -- re-capped to the newest budget
          // window, and refresh the file mirror. If the window cannot be
          // computed the handoff still proceeds on the previous stash; a
          // stash problem must not strand the session mid-handoff.
          try {
            const live = agent.context.getMessages();
            let noticeIdx = -1;
            for (let i = live.length - 1; i >= 0; i--) {
              if (isBatonNoticeMessage(live[i], notice)) {
                noticeIdx = i;
                break;
              }
            }
            const mc = tryModelConfig(agent);
            const rs = runSettings(mc);
            const maxKeep = requireContextLimit(rs.contextLimit) - (rs.reserveTokens || 0);
            const fresh = recentWindow(
              mergeStashWindows(st.popped, live.slice(noticeIdx + 1)),
              estimatorFor(wireFor(agent, mc)),
              maxKeep,
              notice,
            );
            st.popped = fresh;
            await batons.mirror(agent.sessionId, fresh);
          } catch (e: unknown) {
            logger.warn(`[compaction] baton stash before handoff failed (keeping previous): ${formatError(e)}`);
          }
          await agent.clearContext();
          await agent.ensureSystemPrompt();
          // The summary is model-authored, so it rides model provenance —
          // same rule the handoff tool applies to the plan it enqueues.
          agent.enqueue(formatBatonPlanMessage(summary), { source: "model" });
          st.replayPending = true;
        } catch (e: unknown) {
          await batons.drop(agent);
          logger.warn(`[compaction] baton handoff failed: ${formatError(e)}`);
        }
      },

      // Error-driven compaction (context-overflow rescue): llama.cpp/Ollama/
      // LM Studio/vLLM reject an oversized prompt with a 4xx/5xx. That is not
      // fatal -- compact once and let core's exactly-once provider:error
      // retry re-issue the request with the trimmed context.
      [HOOKS.PROVIDER_ERROR]: async ({ error, params, agent }) => {
        if (!agent || agent.cancelled) return;
        if (!isContextOverflowError(error)) return;

        // The rescue is LLM-free on purpose: the backend just rejected a
        // roughly conversation-sized request, so a summarize pass (same size,
        // same window) would likely fail too. Chain, cheapest and
        // cache-friendliest first:
        //  - pass-the-baton POPS the newest messages immediately and orders a
        //    handoff (batonPopNow below: the full-size request already
        //    failed, there is no room for the notice-first round the auto
        //    trigger uses). The kept window stays a byte-prefix of the
        //    failed prompt, so prefix-matching runners re-read it from
        //    cache, and the cut lands on a clean exchange. Declined when
        //    no clean exchange boundary exists at a viable floor (a
        //    tool-only worker transcript -> null, this chain moves on),
        //    the estimate says the context fits, or there is no sessionId
        //    to stash the popped tail under.
        //  - trim drops the minimum number of oldest messages; its own fit
        //    check returns null when the local estimate claims the context
        //    already fits (that estimate is exactly what lost the race).
        //  - drop is the blunt last resort, gated so a misclassified
        //    overflow (a generic error body quoting an overflow phrase)
        //    cannot silently lose real history from a young,
        //    comfortably-fitting session. Same count gate the CONTEXT hook
        //    uses; a genuine estimate-race overflow is conversation-sized
        //    and passes it.
        // A second overflow propagates -- the core provider:error seam
        // retries once and the retry is not itself re-caught. The NEXT
        // provider rejection (a later turn, or the next request after a
        // surfaced error) re-enters this hook and continues the re-aim
        // ladder for the same episode -- each entry still reduces
        // strictly below the size just rejected, up to the ladder cap.
        // One live read for the whole rescue chain: baton/trim/drop attempt the
        // same settings the overflow saw, and the NEXT rescue reads fresh.
        // R2: the window is the effective model config when it resolves,
        // so the baton's keep budget matches the provider's real window.
        const s: CompactionSettings = {
          ...runSettings(tryModelConfig(agent)),
          batonPopNow: true,
        };

        // Plausibility gate before touching anything (FIRST rejection
        // only): a real overflow is physically large, so at least one
        // measurement of THIS transcript must sit at/over the billed
        // budget. An error body that merely QUOTES an overflow phrase
        // (gateway wraps, upstream echoes) would otherwise route a
        // comfortably-fitting session into the chain -- and drop's gate is
        // a message COUNT, so a long-but-fitting session gets shredded
        // (2026-11-18 victim: a transient 5xx quoting "maximum context
        // length" at 52% of the window, provider-reported input
        // 136,093/262,144, local chars/4 estimate also under budget).
        // The estimate is image-aware: providers that bill image tokens
        // OUTSIDE their reported usage make `actualPromptTokens` a number
        // that can never see the overflow (2026-11-18 victim: gauge
        // 67k/262k, provider input 66,569, real request >262,144 with
        // ~7.9 MB of base64 screenshots). A session whose image-inclusive
        // estimate is over the budget therefore PASSES this gate even when
        // the provider number sits comfortably under it. Window
        // unresolvable -> no gate, exactly as before (the strategies' own
        // requireContextLimit is the loud failure then).
        //
        // A MID-EPISODE entry (rejection 2..N on a live episode) faces a
        // DISCRIMINATOR, not this gate: the provider has already rejected
        // this context lineage once and our estimate is only a floor, so
        // the first-entry both-sources-under test would refuse the very
        // rejections the ladder exists for. But a blanket bypass is also
        // wrong -- a transient 5xx merely QUOTING an overflow phrase can
        // land mid-episode (gateway flapping between two genuine
        // rejections, the morning-incident body) on a context that fits,
        // and must not shred it. So mid-episode entries act only on a
        // context-class signature (4xx status or context_length_exceeded
        // code) OR a context our own image-aware measurement still puts
        // over budget (the pre-batch standard: an over-budget session was
        // always fair game for the chain). A quoting 5xx on a fitting
        // context surfaces UNTOUCHED -- no chain, no mutation, no rung
        // burned -- and the episode stays alive for the next genuine
        // rejection.
        const beforeMessages = agent.context.getMessages();
        const usage = agent.context.getTokenUsage?.();
        const actualPromptTokens = usage ? (usage.promptTokens ?? 0) + (usage.cachedTokens ?? 0) : 0;
        const estimated = estimateContextTokens(beforeMessages);
        // Every context-size number this rescue keeps is the max of the
        // local estimate and the live watermark: the local chars/4 lens
        // loses the system prompt, tool schemas, tokenizer density and
        // provider-side image billing, so a ladder run entirely in that
        // blind space can 400-loop while claiming "fits".
        const measured = Math.max(estimated, watermarks.tokens(agent) ?? 0);
        let budget: number | null = null;
        let resolvedLimit: number | null = null;
        try {
          resolvedLimit = requireContextLimit(s.contextLimit);
          budget = resolvedLimit - (s.reserveTokens || 0);
        } catch {
          // Unresolved window: fall through, same posture as the chain below.
        }

        let episode = rescueEpisodes.get(agent);
        if (!episode) {
          if (budget !== null && measured < budget && actualPromptTokens < budget) {
            logger.warn(
              `[compaction] provider error quoted an overflow phrase, but session ${agent.sessionId} fits the budget on both sources (measured ${measured}, provider ${actualPromptTokens} < ${budget}); surfacing the error`,
            );
            return;
          }
          episode = {
            firstRejected: measured,
            attempts: 0,
            lastRejected: measured,
            lastIssued: Number.POSITIVE_INFINITY,
          };
          rescueEpisodes.set(agent, episode);
        } else {
          // Mid-episode discriminator (see the doctrine above): a spurious
          // quoting 5xx on a context that fits returns the error untouched
          // and leaves the episode state exactly as it was.
          if (!isContextClassRejection(error) && budget !== null && measured < budget) {
            logger.warn(
              `[compaction] provider error quoted an overflow phrase mid-episode, but session ${agent.sessionId} fits the budget (measured ${measured} < ${budget}) on a non-context-class rejection (status ${String((error as LlmError).status ?? "none")}); surfacing the error`,
            );
            return;
          }
          if (measured > 0 && measured < episode.lastIssued) {
            // The context is SMALLER than what our last attempt re-issued:
            // something outside this seam reduced it (a manual /compact, an
            // external trim). This episode's rejection history no longer
            // describes it -- restart the ladder against the new size. Both
            // sides read the max-based number (the reset compares like with
            // like; an external shrink also invalidated any anchor, so this
            // degrades to the pure local compare exactly as before).
            episode.firstRejected = measured;
            episode.attempts = 0;
            episode.lastIssued = Number.POSITIVE_INFINITY;
          }
        }
        episode.lastRejected = measured;

        if (episode.attempts >= REAIM_SHRINK_STEPS.length) {
          logger.warn(
            `[compaction] context overflow persists after ${REAIM_SHRINK_STEPS.length} reduction attempts (last rejected ~${episode.lastRejected}) for session ${agent.sessionId}; surfacing the error`,
          );
          agent.sink?.emit({
            type: OUTPUT_EVENT.SYSTEM_MESSAGE,
            content:
              "Context overflow: repeated reductions still exceeded the provider limit; surfacing the error.",
          });
          return;
        }
        // FRACTIONAL RE-AIM: attempt k aims at REAIM_SHRINK_STEPS[k] of its
        // base -- the billed budget for the FIRST rescue (the hysteresis
        // target below the trigger), the first rejected size for every
        // re-aim -- clamped to the budget and STRICTLY below the size just
        // rejected. No aim, and no re-issued request, can ever equal the
        // size the provider just refused. Rungs are counted in RE-ISSUED
        // sends (an entry that re-issues nothing burns nothing), so the cap
        // is honestly "initial rescue + 3 re-aims" of actual traffic.
        const step = episode.attempts;
        const base = step === 0 ? (budget ?? episode.firstRejected) : episode.firstRejected;
        let aim = Math.floor(REAIM_SHRINK_STEPS[step]! * base);
        aim = Math.max(1, Math.min(aim, episode.lastRejected - 1, budget ?? aim));

        // IMAGE DOWNGRADE before anything else: images are compactible
        // weight, and on the rescue path the doctrine is aggressive -- strip
        // every image payload except the newest few (their text survives,
        // placeholder in place, and tool results carry the on-disk path so a
        // needed screenshot is still re-readable). Text-only reduction
        // "removing" image-dominated messages barely touches the bytes, and
        // the provider-side image accounting is unknowable from here, so
        // when the image-inclusive measurement (watermark included) is over
        // the aim, stale pixels go first: text-only cuts barely touch the
        // bytes of surviving payloads (see
        // tests/extensions/compaction-image-rescue.test.ts).
        let rescued = false;
        if (measured > aim) {
          const { messages: downgraded, strippedImages } = downgradeOlderImages(
            beforeMessages,
            RESCUE_KEEP_RECENT_IMAGES,
          );
          if (strippedImages > 0) {
            agent.replaceContext(downgraded);
            logger.warn(
              `[compaction] overflow rescue: stripped ${strippedImages} stale image payloads (kept the newest ${RESCUE_KEEP_RECENT_IMAGES}) for session ${agent.sessionId}`,
            );
            // The strip alone cleared the aim: every message survives with
            // its text, no message-dropping chain needed.
            rescued = estimateContextTokens(downgraded) <= aim;
          }
        }

        // The message chain runs against the AIM, not the raw budget: the
        // same reserveTokens knob the strategies already bill against,
        // viewed as (resolved window - aim). A runtime settings view only --
        // never a config key; the live config block stays byte-untouched.
        const chain: CompactionSettings =
          resolvedLimit !== null
            ? { ...s, reserveTokens: Math.max(0, resolvedLimit - aim) }
            : s;

        // The durable marker's compaction_result is PARKED during the
        // chain: a rewrite the monotonicity law later rolls back must not
        // checkpoint the log (a marker truncates every later resume, and a
        // phantom one would truncate the context the rollback restored).
        let parkedCompactionEvent: Record<string, unknown> | null = null;
        const parkResultEvent = (data: Record<string, unknown>): void => {
          parkedCompactionEvent = data;
        };

        if (!rescued) {
          const baton = strategyRegistry.get("pass-the-baton");
          if (baton && baton.canCompact(agent.context.getMessages(), chain)) {
            rescued = await _performCompaction(agent, baton, chain, parkResultEvent);
          }
        }
        if (!rescued) {
          // trim stays ungated (as before): its execute self-checks the fit,
          // so a genuine overflow of few but huge messages is rescued even
          // below the message-count gate.
          const trim = strategyRegistry.get("trim");
          if (trim) rescued = await _performCompaction(agent, trim, chain, parkResultEvent);
        }
        if (!rescued) {
          const drop = strategyRegistry.get("drop");
          if (drop && drop.canCompact(agent.context.getMessages(), chain)) {
            rescued = await _performCompaction(agent, drop, chain, parkResultEvent);
          }
        }
        if (!rescued) {
          logger.warn(
            `[compaction] context overflow but no strategy could compact session ${agent.sessionId}; surfacing the error`,
          );
          return;
        }

        // Honest notice: a strategy can report success while removing
        // nothing (e.g. trim's orphan-safe boundary rewind walking back to
        // zero). Claiming "compacted the conversation" then is a lie, and
        // re-issuing the unchanged context behind it cannot heal an
        // overflow -- the retry only follows a real reduction. A reduction
        // is measured in context weight, not only message count: an image
        // downgrade removes bytes while keeping every message (a plain
        // length compare would call that "nothing reduced"). This is also
        // the MONOTONICITY LAW of the re-aim ladder: an attempt that
        // cannot land below the size just rejected reports honestly and
        // stops -- an identical (or heavier) re-issue never happens.
        const afterMessages = agent.context.getMessages();
        const weightAfter = estimateContextTokens(afterMessages);
        // Max-space on the bookkeeping, same-estimator on the law:
        // measuredAfter is what the ladder records as RE-ISSUED (so the
        // mid-episode reset compares like with like), and the max gate asks
        // whether the re-issue's best measurement came under the
        // rejection's. The law's two arms stay in one estimator (local
        // before vs local after) on purpose: a real shrink kills the anchor,
        // so a pure "maxAfter < maxBefore" form would rubber-stamp a
        // locally-GROWN rewrite behind a dead watermark (measuredAfter
        // degrades to pure local while `measured` still carries the billed
        // overhead). Both conditions read the max numbers; neither alone is
        // the law.
        const measuredAfter = Math.max(weightAfter, watermarks.tokens(agent) ?? 0);
        const reduced =
          (weightAfter < estimated ||
            (afterMessages.length < beforeMessages.length && weightAfter <= estimated)) &&
          measuredAfter <= measured;
        if (!reduced) {
          if (afterMessages.length !== beforeMessages.length || weightAfter !== estimated) {
            // A strategy REWROTE the context but the rewrite is not a
            // smaller request (notice/guard overhead can outweigh a tiny
            // pop). Re-issuing an equal-or-heavier request can never heal
            // an overflow -- and silently KEEPING the phantom compaction
            // would churn history (and park live turns in the baton stash)
            // behind every spurious rejection. Undo it: the session keeps
            // the exact bytes it had when the rejection arrived, and the
            // "nothing eligible" notice stays truthful because nothing
            // eligible survives either.
            agent.replaceContext(beforeMessages);
            await batons.drop(agent);
            logger.warn(
              `[compaction] context overflow but the attempted reduction did not shrink the request for session ${agent.sessionId} (${weightAfter} >= ${estimated} with the context rewritten); left the context unchanged and surfaced the error`,
            );
            agent.sink?.emit({
              type: OUTPUT_EVENT.SYSTEM_MESSAGE,
              content:
                "Context overflow: the attempted reduction did not shrink the request; the context was left unchanged and the error is surfaced.",
            });
            return;
          }
          logger.warn(
            `[compaction] context overflow but compaction reduced nothing for session ${agent.sessionId}; surfacing the error`,
          );
          agent.sink?.emit({
            type: OUTPUT_EVENT.SYSTEM_MESSAGE,
            content: "Context overflow: compaction found nothing eligible to compact; surfacing the error.",
          });
          return;
        }
        // The rung is spent by the SEND, not the hook entry: an entry that
        // re-issues nothing (refusal above) never consumes ladder capacity.
        episode.attempts += 1;
        episode.lastIssued = measuredAfter;

        // The reduction landed: fire the parked compaction_result NOW, so
        // the session-log writer checkpoints the durable compaction marker
        // (marker + re-logged live context) BEFORE the retry re-issues. A
        // rolled-back phantom never reaches this line, and a marker-less
        // success (none exists on this path) would simply fire nothing.
        if (parkedCompactionEvent) {
          await core.hooks.notifyHooks(HOOKS.OUTPUT_EVENT, {
            type: "compaction_result",
            data: parkedCompactionEvent,
            agent,
          });
          parkedCompactionEvent = null;
        }

        // The retry must send the compacted context, not the messages captured
        // before the overflow (same params-mutation pattern as tool-call-repair).
        params.messages = agent.buildMessages();
        agent.sink?.emit({
          type: OUTPUT_EVENT.SYSTEM_MESSAGE,
          content: "Context overflow: compacted the conversation and retrying the request once.",
        });
        return { retry: true };
      },

      /**
       * A request the provider ACCEPTED ends the overflow episode: the
       * re-aim ladder and its last-rejected memory describe one incident,
       * not the next legitimate overflow -- and the plausibility gate must
       * re-arm, so a later transient body merely quoting an overflow
       * phrase faces the gate again.
       *
       * The same seam is the watermark's anchor point: an accepted request
       * makes the provider's billed prompt size the ground-truth floor for
       * every later measurement until the context changes shape. The
       * assistant reply is appended AFTER this hook (core's
       * #handleLlmResponse), so the context here is exactly the prefix
       * that was billed.
       */
      [HOOKS.PROVIDER_RESPONSE]: ({ response, agent }) => {
        if (!agent) return;
        rescueEpisodes.delete(agent);
        watermarks.anchor(agent, response);
      },

      [HOOKS.COMMANDS_REGISTER]: async (payload: CommandsRegisterPayload) => {
        registerCompactCommand(payload.registry, {
          core,
          registry: strategyRegistry,
          runSettings,
          tryModelConfig,
          performCompaction: _performCompaction,
        });
      },
    },

    // Exposed for external use: the CURRENT generation's block (tests and
    // hosts read/write through it; a create-time capture is exactly what the live read
    // removes).
    registry: strategyRegistry,
    get settings(): CompactionSettings {
      return getExtensionConfig<CompactionSettings>(core, "compaction");
    },

    getStrategyList() {
      return strategyRegistry.getAll().map((s) => ({
        name: s.name,
        description: s.description,
      }));
    },
  };

  if (core.completion) {
    core.completion.register(matcher, completion, "compaction:compact-strategy");
  }

  return instance;
}

