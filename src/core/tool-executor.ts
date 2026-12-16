import { Message, type ToolCall, type ImageAttachment } from "./context/message.ts";
import { formatError, AssistantRetryableError, ToolError, TransientError } from "./error.ts";
import { HOOKS, type HookSystem, type GateAction, type ToolResultHookResult } from "./hooks.ts";
import { applyContentFilter } from "./content-filter.ts";
import { logger } from "@utils/logger.ts";
import { sleep } from "@utils/promise.ts";
import { ToolContext, type NestedCallInput, type NestedCallOptions, type NestedCallResult } from "./extensions/tool-context.ts";
import { formatToolResult, TOOL_STOP_LOOP } from "./extensions/tool-utils.ts";
import { type ToolRegistry } from "./extensions/tool-registry.ts";
import type { Agent } from "./agent.ts";
import type { HookPayloads } from "./extensions/types.ts";
import { Workspace } from "@utils/workspace.ts";
import { suggestCandidates } from "@utils/strings.ts";
import type { ToolResultContent } from "./context/wrappers.ts";
import { capToolResult, capToolResultPart } from "./tool-result-cap.ts";
import {
  reviveToolResult,
  type ToolExecLink,
  type WireToolConfig,
} from "./tool-exec-protocol.ts";

export interface ToolResult {
  toolName: string;
  input: string;
  /**
   * What went into the tool message's `content`: a tool-result PART (never
   * model-facing text -- the session's WireFormat shapes it when the message
   * reaches the wire) or plain harness text for the paths that never had a
   * wrapper (unknown tool, validation error, blocked gate message, failure in
   * the executor itself).
   */
  content: ToolResultContent;
  toolCallId: string;
  /** When true, signals the agent run loop to stop after this batch of tools. */
  stopLoop?: boolean;
}

export interface ToolExecuteOptions {
  /**
   * Tool call ids carrying a durable approval verdict from a resumed hold.
   * The approvals gate may answer its ask without re-prompting for exactly
   * these calls; deny rules still run first and win.
   */
  durableApprovals?: ReadonlySet<string>;
}

export interface ToolExecutorDeps {
  toolRegistry: ToolRegistry;
  hooks: HookSystem;
  emitOutput<T extends string>(type: T, data: Record<string, unknown>): void;
  workspaceRoots: string[] | null;
  workspaceDeny: readonly string[] | null;
  maxRetries: number;
  toolRetryDelay: number;
  /** Dynamic getter — isRestoring can change at runtime. */
  isRestoring: () => boolean;
  /** Agent reference — hook payloads and addMessage (fires CONTEXT_MESSAGE). */
  agent: Agent;
  /**
   * Cancellation observer for the current run. The agent passes its
   * run-lifetime signal: `cancel()` aborts it, and unlike the per-iteration
   * controller around the LLM fetch it is still live while a tool executes.
   * Unset (standalone callers) means nothing can interrupt a call.
   */
  runSignal?: () => AbortSignal | null;
  /**
   * Tool execution plane. "worker" + a link
   * routes tools tagged `execution: "worker"` through the broker; anything
   * else (including unset) is inline. When inline, no plane object exists
   * and the execute site is today's exact code path.
   */
  toolExec?: "worker" | "inline";
  toolExecLink?: ToolExecLink | null;
  /** Per-tool config scalars the runner needs (bash caps, coreTools limits, env policy). */
  toolExecConfig?: WireToolConfig;
  /**
   * Central char cap enforced on every finalized tool result: once before the
   * TOOL_RESULT pipeline (in-pipeline observers see capped bytes) and once,
   * binding, on the stored part after hook replacement. Read through the
   * agent view PER FINALIZE, so a mid-session `maxToolResultChars`
   * publish lands on the next finalize, not at executor construction; this
   * plain number is the fallback for hand-built callers whose agent carries
   * no view (0/unset disables enforcement, production plumbing is
   * agent-factory -> Agent config -> ToolExecutor's agent ref).
   */
  maxToolResultChars?: number;
}

/** Per-call context for a nested dispatch: attribution + extra cancellation. */
interface NestedRun {
  parentToolCallId?: string;
  signal: AbortSignal | null;
}

export class ToolExecutor {
  #deps: ToolExecutorDeps;
  /** Non-null only when toolExec is "worker" AND a link was provided: the one fork point. */
  #execPlane: { link: ToolExecLink; config: WireToolConfig } | null;
  /** Inner-call counter per parent attribution id: ids chain as "<parentCallId>/<n>".
   *  An entry lives only while its owning call runs (deleted at finalization,
   *  see execute/executeToolCall). Declared TS-private so tests can watch it
   *  drain. */
  private nestedSeq = new Map<string, number>();

  constructor(deps: ToolExecutorDeps) {
    this.#deps = deps;
    this.#execPlane =
      deps.toolExec === "worker" && deps.toolExecLink
        ? { link: deps.toolExecLink, config: deps.toolExecConfig ?? {} }
        : null;
  }

  /**
   * maxToolResultChars at finalize time: the agent's config IS the live
   * view (config/agent-view.ts), so the overlay/base answer at THIS moment
   * caps the result -- a publish between two finalizes changes the next one,
   * with no ctor freeze. Hand-built callers (mock deps, standalone agents)
   * carry no view value and keep their deps snapshot; 0 disables the cap,
   * exactly like before.
   */
  #resultCharCap(): number {
    const view = this.#deps.agent?.config as Record<string, unknown> | null | undefined;
    const v = view?.maxToolResultChars ?? this.#deps.maxToolResultChars ?? 0;
    return typeof v === "number" ? v : 0;
  }

  /**
   * @param availableToolNames - Names of the tools the model was actually
   *   offered this iteration (the agent passes its request's tool defs).
   *   Omitted only by standalone callers: availability is then resolved
   *   once from the agent's defs. Either way it is resolved ONCE per batch,
   *   not per tool call.
   *
   * The executor knows nothing about WireFormat: it stores a tool-result PART
   * in the message, and the request's WireFormat shapes it at the wire.
   */
  async execute(
    toolCalls: ToolCall[],
    availableToolNames?: string[],
    opts: ToolExecuteOptions = {},
  ): Promise<{ outcome: "continue" | "return"; toolResults: ToolResult[] }> {
    const toolResults: ToolResult[] = [];

    const available = new Set(await this.#availableNames(availableToolNames));

    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]!;
      let result: ToolResult;
      try {
        result = await this.executeSingle(tc, available, opts);
      } catch (e: unknown) {
        const toolName = tc.function?.name || "(unknown)";
        const toolCallId = tc.id || "";
        const errorMsg = `Tool execution failed: ${e instanceof Error ? e.message : String(e)}`;
        logger.error(`[tool:error] ${toolName}: ${formatError(e)}`);

        result = await this.#writeToolResult(toolName, tc.function?.arguments || "{}", errorMsg, toolCallId);
      } finally {
        // Release this call's nested-call counter at finalization (success,
        // error, and cancel all end here): ids stay unique while the call
        // is in flight, and the map does not grow with the executor's
        // lifetime. A dispatch arriving AFTER finalization -- a tool that
        // never awaited its nested call -- restarts that id's counter at 1
        // and can reuse an inner id; attribution beyond the owning call has
        // no consumer to keep unique.
        if (tc.id) this.nestedSeq.delete(tc.id);
      }
      toolResults.push(result);

      if (result.stopLoop) {
        // The assistant message already carries all N tool_calls, so every
        // remaining call must still be answered: a stranded call 400s the next
        // request on strict backends -- the same hole the truncation path in
        // agent.ts closes by synthesizing results for the skipped calls.
        for (const skipped of toolCalls.slice(i + 1)) {
          toolResults.push(
            await this.#writeToolResult(
              skipped.function?.name || "(unknown)",
              skipped.function?.arguments || "{}",
              "[skipped: loop stop requested]",
              skipped.id || "",
            ),
          );
        }
        return { outcome: "return", toolResults };
      }
    }

    return { outcome: "continue", toolResults };
  }

  /**
   * The batch availability set, resolved ONCE: the names the model was
   * actually offered this iteration when the agent passes them, otherwise
   * re-derived from the agent's own defs (standalone and nested dispatchers).
   * The re-derive branch is the nested entry's source of truth: a
   * request-layer replacement of the declared set hides names from the model
   * only; dispatch that did not originate from the model keeps the policy-
   * filtered registry view.
   */
  async #availableNames(availableToolNames?: string[]): Promise<string[]> {
    return (
      availableToolNames ?? (await this.#deps.agent.getToolDefs()).map((d) => d.function.name)
    );
  }

  /**
   * Nested-call entry: runs exactly one call through the full per-call
   * pipeline (availability, the TOOL_BEFORE_EXECUTE barrier, the
   * AGENT_TOOL_CONTEXT mounts, the fail-closed TOOL_CALL gate, validation,
   * execution including the worker-plane fork, TOOL_AFTER_EXECUTE /
   * TOOL_RESULT, the result cap, TOOL_METRICS) and differs from a
   * model-issued call only in the finalization: the finalized result is
   * returned to the caller and never appended to the conversation, while
   * `parentToolCallId` rides the emitted output events and every hook payload
   * for attribution. Availability uses the re-derived registry view (never a
   * per-request declared set), so a name a request hook hid from the model
   * stays dispatchable here, while anything a policy filter removed is
   * unreachable from both routes. Never throws: blocked, denied, failed, and
   * unavailable calls all answer ok:false with the message a model would
   * have received. Inner ids chain as "<parentCallId>/<n>" (callers without
   * an id dispatch under "nested").
   */
  async executeToolCall(
    name: string,
    input: NestedCallInput,
    opts: NestedCallOptions = {},
  ): Promise<NestedCallResult> {
    const parent = opts.parentToolCallId || "nested";
    const n = (this.nestedSeq.get(parent) ?? 0) + 1;
    this.nestedSeq.set(parent, n);
    const toolCallId = `${parent}/${n}`;
    try {
      const available = new Set(await this.#availableNames());
      const tc: ToolCall = {
        id: toolCallId,
        type: "function",
        function: { name, arguments: normalizeNestedInput(input) },
      };
      const result = await this.#runToolCall(tc, available, {
        parentToolCallId: opts.parentToolCallId,
        signal: opts.signal ?? null,
      });
      return nestedCallResult(result);
    } catch (e: unknown) {
      logger.error(`[tool:nested] ${name}: ${formatError(e)}`);
      const message = `Tool execution failed: ${e instanceof Error ? e.message : String(e)}`;
      return { ok: false, output: message, error: message };
    } finally {
      // This call's own id may have parented grandchild dispatches; that
      // counter leaves with the call (see the nesting rules in execute()).
      this.nestedSeq.delete(toolCallId);
    }
  }

  async executeSingle(
    tc: ToolCall,
    available: Set<string>,
    opts: ToolExecuteOptions = {},
  ): Promise<ToolResult> {
    return this.#runToolCall(tc, available, undefined, opts);
  }

  /**
   * The per-call pipeline shared by model-issued and nested calls. When
   * `nested` is set, finalization returns to the dispatcher instead of the
   * conversation, and the attribution rides the output events and hook
   * payloads.
   */
  async #runToolCall(
    tc: ToolCall,
    available: Set<string>,
    nested?: NestedRun,
    opts: ToolExecuteOptions = {},
  ): Promise<ToolResult> {
    const toolName = tc.function?.name;
    const toolCallId = tc.id;
    let input = tc.function?.arguments || "{}";
    const t0 = Date.now();
    const { hooks, agent } = this.#deps;
    const attribution = nested?.parentToolCallId
      ? { parentToolCallId: nested.parentToolCallId }
      : null;
    // Run-scoped cancellation merged with a nested call's per-call signal;
    // once per call, so the context, the backoff sleep, and the plane all
    // watch the same signal.
    const runSignal = this.#deps.runSignal?.() ?? null;
    const callSignal = nested?.signal ? combineSignals(runSignal, nested.signal) : runSignal;

    if (!toolName || typeof toolName !== "string" || toolName.trim().length === 0) {
      const result = `Tool call missing a valid name (got: ${JSON.stringify(toolName)})`;
      this.#deps.emitOutput("tool_result", {
        toolName: "(invalid)",
        input,
        content: result,
        toolCallId,
        ...attribution,
      });
      if (!nested) {
        const msg = new Message({
          role: "tool",
          content: result,
          toolCallId,
          source: "tool",
        });
        this.#deps.agent.addMessage(msg);
      }
      return { toolName: "(invalid)", input, content: result, toolCallId: toolCallId || "" };
    }

    if (!available.has(toolName)) {
      return this.#writeToolResult(
        toolName,
        input,
        unavailableToolMessage(toolName, available),
        toolCallId,
        undefined,
        false,
        nested,
      );
    }

    this.#deps.emitOutput("tool_call", {
      toolName,
      input,
      toolCallId,
      ...attribution,
    });
    await hooks.notifyHooks(HOOKS.TOOL_BEFORE_EXECUTE, {
      toolCallId,
      toolName,
      input,
      agent,
      ...attribution,
    });

    // The tool context is built (and AGENT_TOOL_CONTEXT fires) BEFORE the
    // gate pipeline: a TOOL_CALL handler that needs to ask a human (the
    // user-gate approvals extension) reaches them through the context's
    // `input` seam -- the one route from an extension to the UI. Context
    // handlers only mount services on toolCtx/agent, so running them earlier
    // is order-neutral for everything else.
    const toolCtx = this.#buildToolContext(toolCallId, callSignal);
    if (toolCallId && opts.durableApprovals?.has(toolCallId)) {
      toolCtx.set("durableApproval", "allow");
    }
    await hooks.notifyHooks(HOOKS.AGENT_TOOL_CONTEXT, { toolCtx, toolName, agent });

    // failOnError: a gate handler that throws must not be treated as a
    // pass — the error propagates to execute()'s catch and becomes the tool
    // result, so the tool never runs (fail closed).
    // shouldStop: `block`/`handled` are terminal verdicts -- the pipeline
    // stops at the first one, so a later handler's `continue` can never
    // disarm an earlier block. A returned verdict is sticky by construction
    // (docs/hook-lifecycle.md, "Pipeline — Gate").
    const gate: HookPayloads["tool:call"] = {
      toolCallId,
      toolName,
      input,
      agent,
      toolCtx,
      ...attribution,
    };
    const gateResult = await hooks.runHookPipeline<GateAction | undefined, "tool:call">(
      HOOKS.TOOL_CALL,
      gate,
      {
        failOnError: true,
        shouldStop: (r: unknown) => {
          const action = (r as GateAction | undefined)?.action;
          return action === "block" || action === "handled";
        },
      },
    );
    input = gate.input;
    if (gate.action === "block") {
      // A blocked call still answers the model with a tool result (the wrapper
      // says status="error"), so the gate's message is part data like any
      // other result -- the request's WireFormat shapes it at the wire.
      const blockedPart = formatToolResult(gate.result, toolName, false);
      return this.#writeToolResult(toolName, input, [blockedPart], toolCallId, undefined, false, nested);
    }
    if (gate.action === "handled") {
      // A handler claimed the call: the tool never runs. The handler's own
      // result answers the model when it provided one; otherwise a generic
      // result names the verdict and whoever returned it. Same error-status
      // wrapper as block: the registered tool did NOT execute, and the
      // wrapper must not claim it did.
      const by = gateResult.results.at(-1)?.source ?? "a TOOL_CALL handler";
      const handledPart = formatToolResult(
        gate.result ?? `Tool call intercepted by ${by} (verdict: handled); the tool did not run.`,
        toolName,
        false,
      );
      return this.#writeToolResult(toolName, input, [handledPart], toolCallId, undefined, false, nested);
    }

    const tool = this.#deps.toolRegistry.get(toolName);
    if (!tool) {
      return this.#writeToolResult(toolName, input, `Unknown tool: ${toolName}`, toolCallId, undefined, false, nested);
    }

    const validationError = await this.#deps.toolRegistry.validateToolArgs(toolName, input);
    if (validationError) {
      return this.#writeToolResult(
        toolName,
        input,
        `Parameter validation error:\n${validationError}`,
        toolCallId,
        undefined,
        false,
        nested,
      );
    }

    let result: unknown;
    let success = false;
    let stopLoop = false;
    let hint: string | undefined;

    // maxRetries counts retries AFTER the initial attempt (total attempts = 1 + maxRetries).
    const maxAttempts = 1 + Math.max(0, this.#deps.maxRetries);
    let attempts = 0;
    // The plane fork: tagged tools leave the process when the
    // plane is on; untagged tools and inline mode never touch the link.
    const plane = this.#execPlane && tool.metadata.execution === "worker" ? this.#execPlane : null;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        result = plane
          ? await this.#executeViaPlane(plane, toolName, input, toolCallId, callSignal)
          : await tool.execute(input, toolCtx);
        success = true;
        // Check for stop-loop sentinel on ToolResult
        if (
          result &&
          typeof result === "object" &&
          (result as Record<symbol, unknown>)[TOOL_STOP_LOOP] === true
        ) {
          stopLoop = true;
        }
        break;
      } catch (e: unknown) {
        if (e instanceof TransientError && attempts < maxAttempts) {
          const delay = Math.pow(2, attempts - 1) * this.#deps.toolRetryDelay * 1000;
          logger.warn(
            `[tool:retry] ${toolName} failed (transient), retrying attempt ${attempts + 1}/${maxAttempts} after ${delay}ms...`,
          );
          // Wake early if the run is cancelled: the wait is pure backoff, so
          // an abort should cut it short instead of idling out the ladder.
          await sleep(delay, callSignal);
          continue;
        }

        if (e instanceof AssistantRetryableError) {
          result = `Error executing tool ${toolName}: ${e.message}`;
          // Route the hint through the WireFormat seam instead of inlining
          // it in the error text: thrown errors and returned
          // ToolResult.err().withHint() then render identically for the model.
          hint = e.hint;
        } else {
          result = `Error executing tool ${toolName}: ${(e as Error).message}`;
        }
        success = false;
        break;
      }
    }

    await hooks.notifyHooks(HOOKS.TOOL_AFTER_EXECUTE, {
      toolCallId,
      toolName,
      result,
      input,
      agent,
      success,
      ...attribution,
    });

    // Seam cap pass 1 (maxToolResultChars): everything the TOOL_RESULT
    // pipeline observes -- loop-detect's resultDigest included -- sees
    // capped output. The binding pass runs on the part below, after the
    // { result } swaps land, so no replacement escapes the cap either.
    const resultPayload = {
      toolCallId,
      toolName,
      result: capToolResult(result, this.#resultCharCap()),
      success,
      input,
      agent,
      // Same instance the TOOL_CALL gate saw: a result-mediating handler
      // reaches the human through toolCtx.get("input").
      toolCtx,
      ...attribution,
    };
    await hooks.runHookPipeline<ToolResultHookResult | undefined, "tool:result">(
      HOOKS.TOOL_RESULT,
      resultPayload,
    );
    // A handler's { result } is adopted in place (undefined is never written).
    result = resultPayload.result;
    result = applyContentFilter(hooks, "tool.result", result, {
      toolName,
      toolCallId,
      success,
      sessionId: agent.sessionId,
    });
    const images = (result as { images?: unknown })?.images ?? null;

    // The tool's answer is stored as a PART, never as model-facing text: the
    // request's WireFormat shapes it when this message reaches the wire, and
    // everything at rest (context, log, hooks, UI) sees the fields.
    // Seam cap pass 2 (binding): every text field of the finalized part is
    // bounded before #writeToolResult hands it to context / the session log /
    // the UI sink; idempotent, so an already-capped part passes through.
    const content: ToolResultContent = [
      capToolResultPart(
        formatToolResult(result, toolName, success, hint),
        this.#resultCharCap(),
      ),
    ];
    const durationMs = Date.now() - t0;
    const resultSize = toolContentSize(content);
    await hooks.notifyHooks(HOOKS.TOOL_METRICS, {
      toolName,
      toolCallId,
      durationMs,
      success,
      resultSize,
      input,
      agent,
      ...attribution,
    });

    return this.#writeToolResult(
      toolName,
      input,
      content,
      toolCallId,
      images as ImageAttachment[] | undefined,
      stopLoop,
      nested,
    );
  }

  /**
   * The workspace the tools run against: configured roots (or the process
   * CWD), and the deny list where one is configured (an explicit [] wins and
   * disables the denylist; null means unconfigured -> the built-in
   * DEFAULT_DENY_PATTERNS via the Workspace default).
   */
  #workspaceSpec(): { roots: string[]; deny: readonly string[] | null } {
    // Roots are pre-validated at config resolution (expandWorkspacePaths);
    // if construction still throws, let it surface as an unexpected error
    // rather than silently degrading to an unbounded workspace.
    const roots =
      this.#deps.workspaceRoots && this.#deps.workspaceRoots.length > 0
        ? this.#deps.workspaceRoots
        : [process.cwd()];
    return { roots, deny: this.#deps.workspaceDeny };
  }

  /**
   * The workspace in wire shape, for the run-start warm so a pre-spawned
   * entry gets the same fence an invoke would plan for this session.
   */
  planeWorkspace(): { roots: string[]; deny: readonly string[] | null } {
    const { roots, deny } = this.#workspaceSpec();
    return { roots, deny: deny ?? null };
  }

  /**
   * One tool call across the plane: minimal plain-data ctx, the
   * result revived so hooks/formatToolResult/images see the same shapes as
   * inline. A rejected invoke (spawn failure, dispatch failure, broker death)
   * propagates to execute()'s catch and becomes the error tool result --
   * the plane never downgrades to an inline retry.
   *
   * Cancellation: the call id is minted here because a cancel frame names it.
   * When the call's signal (run-scoped, merged with a nested call's own) is
   * cancelled, the frame goes out and the call settles immediately -- the
   * runner's answer is never awaited, because the file tools cannot be
   * interrupted mid-syscall and a cancelled run must not wait on one. The
   * late reply (or rejection) is dropped by the link.
   */
  async #executeViaPlane(
    plane: { link: ToolExecLink; config: WireToolConfig },
    toolName: string,
    input: string,
    toolCallId?: string,
    signal: AbortSignal | null = null,
  ): Promise<unknown> {
    const workspace = this.#workspaceSpec();
    const session = this.#deps.agent.sessionId;
    // A run that is already gone never dispatches: no frame, no id to cancel.
    if (signal?.aborted) {
      throw new ToolError(`[tool-exec cancelled] ${toolName} was cancelled before dispatch`);
    }
    const id = crypto.randomUUID();
    const done = plane.link.invoke({
      id,
      session,
      tool: toolName,
      args: input,
      ctx: { session, workspace, toolConfig: plane.config },
      toolCallId,
    });
    // If the cancel wins, nothing is left listening for this rejection.
    done.catch(() => {});
    // No run signal (standalone callers): nothing can interrupt, no race.
    if (!signal) return reviveToolResult(await done);

    let onAbort: (() => void) | null = null;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        plane.link.cancel?.(id);
        reject(new ToolError(`[tool-exec cancelled] ${toolName} was cancelled mid-call`));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return reviveToolResult(await Promise.race([done, cancelled]));
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  #buildToolContext(
    toolCallId?: string | null,
    callSignal: AbortSignal | null = null,
  ): ToolContext {
    const toolCtx = new ToolContext();
    toolCtx.set("agent", this.#deps.agent);
    toolCtx.set("isSessionRestoring", this.#deps.isRestoring());
    // The call id rides the context so tools emitting their own output
    // events can tie them to the call they answer.
    if (toolCallId) toolCtx.set("toolCallId", toolCallId);
    // Cancellation reaches inline tools the same way it reaches the runner's:
    // a live signal on the context (run-scoped, merged with a nested call's
    // per-call signal), so inline bash kills its process group too instead of
    // running to its timeout after the user cancelled.
    if (callSignal) toolCtx.set("abortSignal", callSignal);
    const { roots, deny } = this.#workspaceSpec();
    toolCtx.set(
      "workspace",
      deny !== null ? new Workspace(roots, deny) : new Workspace(roots),
    );
    // The nested-call dispatcher: this call's tools may dispatch one further
    // call through the full pipeline. Attribution defaults to this call's id,
    // so inner ids chain as "<parentCallId>/<n>".
    const boundParent = toolCallId ?? undefined;
    toolCtx.set(
      "executeToolCall",
      (name: string, input: NestedCallInput, opts?: NestedCallOptions) =>
        this.executeToolCall(name, input, {
          ...opts,
          parentToolCallId: opts?.parentToolCallId ?? boundParent,
        }),
    );

    return toolCtx;
  }

  async #writeToolResult(
    toolName: string,
    input: string,
    content: ToolResultContent,
    toolCallId: string,
    images?: ImageAttachment[],
    stopLoop = false,
    nested?: NestedRun,
  ): Promise<ToolResult> {
    // Content goes out as-is: UI handlers decide how (or whether) to show a
    // tool result; core prescribes no rendering for them.
    this.#deps.emitOutput("tool_result", {
      toolName,
      input,
      content,
      toolCallId,
      ...(images && images.length > 0 ? { images } : {}),
      ...(nested?.parentToolCallId ? { parentToolCallId: nested.parentToolCallId } : {}),
    });
    // A nested finalization answers its dispatcher: the result is not
    // conversation, so no message is created and CONTEXT_MESSAGE never fires.
    if (!nested) {
      const msg = new Message({
        role: "tool",
        content: content as string | Array<unknown>,
        toolCallId,
        images: images as ImageAttachment[] | undefined,
        source: "tool",
      });
      // Go through agent.addMessage() so the CONTEXT_MESSAGE hook fires and
      // extensions (session log) record the tool result.
      this.#deps.agent.addMessage(msg);
    }
    return { toolName, input, content, toolCallId, stopLoop };
  }
}

export function createToolExecutor(deps: ToolExecutorDeps): ToolExecutor {
  return new ToolExecutor(deps);
}

/** Run-scoped cancellation plus a nested call's own: whichever fires wins. */
function combineSignals(a: AbortSignal | null, b: AbortSignal | null): AbortSignal | null {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
}

/** Nested args arrive as wire strings or parsed objects; both become the
 *  string the pipeline validates and hands to the gate. */
function normalizeNestedInput(input: NestedCallInput): string {
  if (typeof input === "string") return input;
  if (input === null || input === undefined) return "{}";
  return JSON.stringify(input);
}

/**
 * Map the finalized per-call result onto the nested envelope: the wrapper
 * part's own fields when it has them; the harness text for the paths that
 * never had a wrapper (availability, validation, gate blocks, executor
 * failures), which are always failures.
 */
function nestedCallResult(r: ToolResult): NestedCallResult {
  if (typeof r.content === "string") {
    return { ok: false, output: r.content, error: r.content };
  }
  const part = r.content[0];
  if (!part) return { ok: false, output: "", error: "Tool produced no result" };
  const ok = part.status === "success";
  return {
    ok,
    output: part.output,
    ...(part.hint !== null ? { hint: part.hint } : {}),
    ...(part.error !== null ? { error: part.error } : ok ? {} : { error: part.output }),
    ...(part.meta.length > 0 ? { meta: part.meta } : {}),
  };
}

/** Size of a tool result for TOOL_METRICS: the payload, not any markup. */
function toolContentSize(content: ToolResultContent): number {
  if (typeof content === "string") return content.length;
  return content.reduce(
    (total, part) => total + part.output.length + (part.error?.length ?? 0) + (part.hint?.length ?? 0),
    0,
  );
}

/** Case- and separator-insensitive key for fuzzy tool-name matching. */
function toolNameKey(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, "");
}

/**
 * "Tool not available" result text, with actionable candidates so the model
 * can self-correct: models frequently misspell names, flip case ("Read" for
 * "read"), or reach for a tool filtered out by profile/difficulty. A bare
 * rejection strands them; suggesting near-matches from the offered set
 * recovers the turn in one retry.
 */
export function unavailableToolMessage(toolName: string, available: Set<string>): string {
  const base = `Tool '${toolName}' is not available for this agent.`;
  const names = Array.from(available).sort();
  const close = suggestCandidates(toolName, names, { normalize: toolNameKey });
  if (close.length === 0) return base;

  // Only an exact-normalized hit deserves the case/separators note; when one
  // exists the exact tier won, so checking the set is enough.
  const caseOnly = names.some((n) => toolNameKey(n) === toolNameKey(toolName));
  return (
    `${base} Did you mean: ${close.join(", ")}?` +
    (caseOnly ? " (names differ only in case/separators)" : "")
  );
}
