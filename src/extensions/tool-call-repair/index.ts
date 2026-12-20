// Tool-call repair -- recover malformed tool calls.
//
// This extension hooks the PROVIDER_RESPONSE pipeline: when a response carries no structured calls,
// it scans content and reasoning for a leaked call at the tail of the text and, if the grammar in ./grammar.ts
// parses one cleanly, rewrites the response in place with forged tool-call ids, stripped visible text --
// so the agent's normal tool-execution path picks the calls up and the loop continues.
//
// It also hooks PROVIDER_ERROR: when the backend rejects a request because a tool call with
// truncated (unparseable) arguments -- in the stored history (the classic state after
// interrupting a hung call) or in the request's messages alone (an injected/steering call) --
// it drops the corrupt calls and their orphaned tool results from both arrays, then asks for one retry.
//
// And it refuses length-truncated tool calls through core's `refuseToolCalls`
// mechanism: a response that hit the output token limit carries arguments that are
// unparseable or silently short, so nothing from it may execute -- core pairs every
// refused call with the refusal reason and continues the loop. Unparseable arguments
// are sanitized to "{}" before the refusal round persists, so strict gateways that
// JSON-parse stored history never reject the replay.
//
// And it registers a TOOL_CALL gate fence that hard-blocks hallucinated file-proxy artifact URLs before any tool dials out
// (core logic ported from wtogami/qwen-block-proxy-artifacts, credited in ./block-proxy-artifacts.ts).
//
// Disable the extension(config or autoload list) for strict tool - calling enforcement:
// leaked calls stay text, corrupt stored calls brick the backend, and truncated calls
// reach the executor unrefused (generic schema-validation failure, no re-issue instruction).

import { HOOKS } from "@core/hooks.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { logger } from "@utils/logger.ts";
import type { Message } from "@core/context/message.ts";
import { getExtensionConfig, type CoreContext, type ExtensionInstance } from "@core/extensions/types.ts";
import { repairCallsInText } from "./grammar.ts";
import { verdict as artifactVerdict } from "./block-proxy-artifacts.ts";

interface RepairConfig {
  enabled: boolean;
  maxRepairsPerTurn: number;
}

/** True when finish_reason says the response was cut off by the token limit. */
function isLengthStop(reason: string | null): boolean {
  return reason === "length" || reason === "max_tokens";
}

/**
 * Tool-result body for calls on a length-stopped response (refusal reason).
 * Streaming accumulates arguments verbatim; a call cut off mid-JSON is unparseable or silently short, so executing it is worse than failing.
 */
const TRUNCATED_STOP_TOOL_TEXT =
  "This response hit the output token limit (finish_reason=length), so its tool " +
  "calls were NOT executed -- their arguments may be truncated mid-stream. " +
  "Re-issue the intended tool call now with complete arguments.";

/**
 * Harness notice after a length-stop refusal's skipped tool results.
 * Why a trailing user-shaped message is required: strict llama.cpp-style gateways collapse an assistant+tool pair
 * into ONE assistant turn, so two consecutive length stops leave the wire tail [assistant, tool, assistant, tool] == [assistant, assistant]
 * and the next request 400s with "Cannot have 2+ assistant messages at the end". A trailing user-role message breaks the collapse.
 * The tool result above already carries the re-issue instruction; this text stays short -- its job is the conversation shape, not the instruction.
 */
const TRUNCATED_STOP_NUDGE_TEXT =
  "The previous response was truncated by the output token limit, so its tool " +
  "call was not executed. Re-issue that tool call now with complete arguments.";

/**
 * True if the error is the llama.cpp-family backend rejecting the whole request
 * because a stored tool call's arguments are invalid JSON (typically a call
 * truncated mid-stream after an interrupt). Such a message bricks the session:
 * every subsequent request carries the same corrupt history.
 */
function isToolArgsParseError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (
    msg.includes("failed to parse tool call arguments") ||
    msg.includes("missing closing quote") ||
    // ai365-style gateways: "tool arguments are not valid JSON: JSON parse error: unterminated string"
    msg.includes("tool arguments are not valid json")
  ) {
    return true;
  }
  // Any JSON complaint about an unterminated string in a tool-args context. The
  // retry itself stays gated on actually finding corrupt calls in our history.
  return msg.includes("unterminated string") && msg.includes("tool");
}

/**
 * True when a tool call's `arguments` fail JSON.parse. Empty/blank arguments
 * count as valid no-arg calls, matching tool-utils parseToolInput.
 */
function isCorruptArgs(args: unknown): boolean {
  if (typeof args !== "string" || args.trim() === "") return false;
  try {
    JSON.parse(args);
    return false;
  } catch {
    return true;
  }
}

/**
 * True when a tool call's `arguments` PARSE but are not a JSON object: null,
 * booleans, numbers, strings, arrays. Gateways reject these too ("expected
 * object key string", "expected ',' or '}'"), yet JSON.parse alone calls them
 * valid -- the blind spot isCorruptArgs cannot see.
 */
function isNonObjectArgs(args: unknown): boolean {
  if (typeof args !== "string" || args.trim() === "") return false;
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return false; // parse failure is isCorruptArgs' domain
  }
  return value === null || typeof value !== "object" || Array.isArray(value);
}

/**
 * Drop tool calls whose arguments fail JSON.parse from any message carrying
 * them (mutates the Messages in place -- getMessages hands back live
 * references), and collect the ids so the caller can strand-proof the history:
 * any tool result pointing at a dropped call is removed from the returned list.
 *
 * No role guard: the wire serializer emits `tool_calls` off ANY message that
 * carries them (serialize.ts), so a corrupt call on a non-assistant message
 * 400s the request exactly like one on an assistant message -- and must be
 * stripped exactly like it. Gating on role "assistant" let such a call slip
 * through: droppedCalls stayed 0, no retry fired, and the run died with the
 * original 400.
 */
export function stripCorruptToolCalls(messages: Message[]): {
  corruptIds: Set<string>;
  droppedCalls: number;
  kept: Message[];
} {
  const corruptIds = new Set<string>();
  let droppedCalls = 0;
  for (const m of messages) {
    if (!m.toolCalls || m.toolCalls.length === 0) continue;
    const valid = m.toolCalls.filter((tc) => {
      const args = tc.function?.arguments;
      if (!isCorruptArgs(args) && !isNonObjectArgs(args)) return true;
      droppedCalls++;
      if (tc.id) corruptIds.add(tc.id);
      return false;
    });
    if (valid.length !== m.toolCalls.length) m.toolCalls = valid.length > 0 ? valid : null;
  }
  const kept =
    corruptIds.size === 0
      ? messages
      : messages.filter((m) => !(m.role === "tool" && m.toolCallId && corruptIds.has(m.toolCallId)));
  return { corruptIds, droppedCalls, kept };
}

/**
 * Per-call inventory of a messages array: "id/tool/arguments.length" per assistant tool call.
 * Diagnostics only -- a 400 that neither strip explains is otherwise unlocatable.
 */
function toolCallInventory(messages: Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !m.toolCalls) continue;
    for (const tc of m.toolCalls) {
      parts.push(`${tc.id ?? "<no-id>"}/${tc.function?.name ?? "?"}/${tc.function?.arguments?.length ?? 0}`);
    }
  }
  return parts.length > 0 ? parts.join(", ") : "(none)";
}

/** Assistant messages carrying at least one tool call. */
function assistantCallsCount(messages: Message[]): number {
  let n = 0;
  for (const m of messages) if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) n++;
  return n;
}

/** Calls whose arguments parse but are not a JSON object (the isNonObjectArgs blind spot). */
function nonObjectArgsCount(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || !m.toolCalls) continue;
    for (const tc of m.toolCalls) if (isNonObjectArgs(tc.function?.arguments)) n++;
  }
  return n;
}

export function create(core: CoreContext): ExtensionInstance {
  // Boot gate only (X/P1): enabled=false at boot means these hooks never
  // exist; the per-turn value reads below go through the live surface.
  if (getExtensionConfig<RepairConfig>(core, "toolCallRepair").enabled === false) {
    return {};
  }

  // sessionId -> repairs used this user turn. iterationCount is 1 on each run()'s first LLM call, so seeing iteration 1 is the turn boundary.
  const repairsUsed = new Map<string, number>();

  // sessionId -> has received the full proxy-artifact guidance; repeats get the one-liner.
  const warnedArtifacts = new Map<string, boolean>();

  return {
    hooks: {
      [HOOKS.PROVIDER_RESPONSE]: ({ response, agent }) => {
        if (!agent || agent.cancelled) return;

        if (agent.iterationCount <= 1) repairsUsed.delete(agent.sessionId);

        // Length-stop refusal: before any repair logic -- a truncated response's
        // calls must never reach execution, and there is nothing to repair there.
        if (isLengthStop(response.finishReason) && response.finalToolCalls && response.finalToolCalls.length > 0) {
          // Sanitize unparseable arguments in place BEFORE the refusal persists:
          // strict gateways JSON-parse every stored call's arguments, and one
          // unterminated string bricks the session with 400 invalid_messages on
          // every replay. "{}" keeps the assistant+tool pair parseable; the
          // refusal text already tells the model to re-issue with real arguments.
          let sanitized = 0;
          for (const tc of response.finalToolCalls) {
            if (tc.function && isCorruptArgs(tc.function.arguments)) {
              tc.function.arguments = "{}";
              sanitized++;
            }
          }
          logger.info(
            `[tool-call-repair] refusing ${response.finalToolCalls.length} tool call(s) on a length-stopped ` +
              `response (session ${agent.sessionId}); not executed` +
              (sanitized > 0 ? `; sanitized ${sanitized} truncated argument(s) to "{}"` : ""),
          );
          return {
            refuseToolCalls: { reason: TRUNCATED_STOP_TOOL_TEXT, trailingNotice: TRUNCATED_STOP_NUDGE_TEXT },
          };
        }

        if (response.finalToolCalls && response.finalToolCalls.length > 0) return;
        // Never repair on the final iteration -- the loop could not run tools anyway.
        if (agent.iterationCount >= agent.maxIterations) return;

        const used = repairsUsed.get(agent.sessionId) ?? 0;
        // Budget read per turn through the live surface: a mid-session change
        // to maxRepairsPerTurn lands on the NEXT turn, not never.
        const { maxRepairsPerTurn } = getExtensionConfig<RepairConfig>(core, "toolCallRepair");

        const sources = ["fullText", "fullReasoning"] as const;
        for (const field of sources) {
          const src = response[field];
          if (!src || src.indexOf("<") === -1) continue;
          const result = repairCallsInText(src);
          if (!result.repaired) continue;

          if (maxRepairsPerTurn >= 0 && used >= maxRepairsPerTurn) {
            logger.warn(
              `[tool-call-repair] repair budget (${maxRepairsPerTurn}) reached this turn; leaving call in text`,
            );
            // Chat-visible: the call is stranded in the transcript and the user should know why.
            agent.sink?.emit({
              type: OUTPUT_EVENT.SYSTEM_MESSAGE,
              content: `Tool-call repair budget (${maxRepairsPerTurn}/turn) reached; leaving the malformed call(s) in the text.`,
            });
            return;
          }
          repairsUsed.set(agent.sessionId, used + 1);

          // Mutate in place AND return { response }: core applies the pipeline result for message building and tool execution, and
          // holders of the original reference see the repaired text too.
          response.finalToolCalls = result.calls;
          if (field === "fullText") response.fullText = result.text;
          else response.fullReasoning = result.text;
          response.finishReason = "tool_calls";

          logger.info(
            `[tool-call-repair] recovered ${result.calls.length} malformed call(s) from ${field} ` +
              `in session ${agent.sessionId}: ${result.calls.map((c) => c.function.name).join(", ")}`,
          );
          // Chat-visible: the repair rewrote the model's text, so the user should see it in the session log
          agent.sink?.emit({
            type: OUTPUT_EVENT.SYSTEM_MESSAGE,
            content: `Repaired ${result.calls.length} malformed tool call(s) leaked into the model's text: ${result.calls
              .map((c) => c.function.name)
              .join(", ")}.`,
          });
          return { response };
        }
      },

      [HOOKS.PROVIDER_ERROR]: ({ error, params, agent }) => {
        if (!agent || agent.cancelled) return;
        if (!isToolArgsParseError(error)) return;

        // The corrupt call may live only in the request's messages (an injected
        // or steering call never persisted to the context), so strip BOTH arrays
        // and union the corrupt ids.
        const messages = agent.getMessages();
        // Inventory BEFORE the strips mutate the calls in place.
        const ctxInventory = toolCallInventory(messages);
        const reqInventory = toolCallInventory(params.messages);
        const ctx = stripCorruptToolCalls(messages);
        const req = stripCorruptToolCalls(params.messages);
        const corruptIds = new Set([...ctx.corruptIds, ...req.corruptIds]);
        const droppedCalls = ctx.droppedCalls + req.droppedCalls;
        if (droppedCalls > 0) {
          // A repaired miss must be distinguishable from a clean one: what the arrays held.
          logger.debug(
            `[tool-call-repair] tool-args 400 in session ${agent.sessionId} before stripping -- ` +
              `context[${messages.length}] ${ctxInventory}; request[${params.messages.length}] ${reqInventory}`,
          );
        }
        // Nothing corrupt in either array -- the 400 has another cause; do not retry.
        if (droppedCalls === 0) {
          const nonObject = nonObjectArgsCount(params.messages) + nonObjectArgsCount(messages);
          logger.warn(
            `[tool-call-repair] tool-args 400 in session ${agent.sessionId} but no corrupt call found in either array ` +
              `-- request[${params.messages.length}] with ${assistantCallsCount(params.messages)} assistant call(s): ` +
              `${reqInventory}; context[${messages.length}] with ${assistantCallsCount(messages)} assistant call(s): ` +
              `${ctxInventory}; non-object-args calls: ${nonObject}; error: ${error instanceof Error ? error.message : String(error ?? "")}`,
          );
          return;
        }

        if (ctx.kept.length !== messages.length) agent.replaceContext(ctx.kept);
        // Prune orphaned tool results from the request array with the UNION: the
        // strips share Message objects with the context, so when the context
        // strip already dropped a call the request strip sees nothing -- yet the
        // orphaned result still rides along in params.messages.
        const prunedReq = req.kept.filter(
          (m) => !(m.role === "tool" && m.toolCallId && corruptIds.has(m.toolCallId)),
        );
        if (prunedReq.length !== params.messages.length) params.messages = prunedReq;

        logger.info(
          `[tool-call-repair] dropped ${droppedCalls} tool call(s) with unparseable arguments from session ` +
            `${agent.sessionId} (context: ${ctx.droppedCalls}, request: ${req.droppedCalls}); retrying the request`,
        );
        agent.sink?.emit({
          type: OUTPUT_EVENT.SYSTEM_MESSAGE,
          content: `Dropped ${droppedCalls} tool call(s) with corrupted (truncated) arguments from history and retried the request.`,
        });
        return { retry: true };
      },

      // Hard fence (block-proxy-artifacts policy): fabricated relay URLs never reach the network.
      // Gate contract: no opinion returns NOTHING -- a no-op `continue` would disarm an earlier block.
      [HOOKS.TOOL_CALL]: ({ toolName, input, agent }) => {
        const message = artifactVerdict(input, warnedArtifacts, agent?.sessionId ?? "unknown");
        if (!message) return;
        logger.info(
          `[tool-call-repair] blocked a fabricated file-proxy artifact URL in a ${toolName} call ` +
            `(session ${agent?.sessionId ?? "unknown"})`,
        );
        return { action: "block", result: message };
      },
    },
  };
}
