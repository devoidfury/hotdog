// Resume-side handling for durable holds that are not ordinary question-tool
// questions: approval-gate holds (user-gate) and MCP elicitation holds.
// Replay classifies the holds; this module turns that classification into the
// one resume action for each hold, shared by every UI entry point.

import { Message, type ToolCall } from "../context/message.ts";
import { formatToolResult } from "../extensions/tool-utils.ts";
import { formatError } from "../error.ts";
import type { PendingQuestion } from "./session-log.ts";

/** The agent surface resume needs: message append plus the public tool-call
 *  execution method on real Agents (optional so test doubles still work). */
export interface HeldResumeAgent {
  addMessage(msg: Message): void;
  executeResumedToolCall?(
    toolCall: ToolCall,
    opts?: { durableApproval?: boolean },
  ): Promise<unknown>;
}

export type HeldCallPlan =
  | { action: "question" }
  | { action: "result"; content: string; success: boolean }
  | { action: "execute"; toolCall: ToolCall; durableApproval: boolean };

export const APPROVAL_DENIED_RESULT =
  "Tool call blocked: the approval verdict recorded before the interruption was deny; the tool was not executed.";

export const APPROVAL_UNANSWERED_RESULT =
  "Approval unanswered: the approval hold was dismissed before a human decided; the tool was not executed.";

export function elicitationInterruptedResult(server?: string, why?: string): string {
  const from = server ? ` from server ${JSON.stringify(server)}` : "";
  const suffix = why ? ` (${why})` : "";
  return (
    `MCP elicitation${from} was interrupted before it completed${suffix}: ` +
    "the request was not answered and was not completed, so this tool call has no answer."
  );
}

/** Classify one pending hold into the resume action it needs. */
export function planHeldCall(hold: PendingQuestion): HeldCallPlan {
  if (hold.kind === "approval") {
    if (hold.approvalVerdict === "deny") {
      return { action: "result", content: APPROVAL_DENIED_RESULT, success: false };
    }
    if (!hold.toolCall) {
      return {
        action: "result",
        content:
          "Approval hold could not be resumed: the logged tool call was not found; the tool was not executed.",
        success: false,
      };
    }
    return {
      action: "execute",
      toolCall: hold.toolCall,
      durableApproval: hold.approvalVerdict === "allow",
    };
  }
  if (hold.kind === "elicitation") {
    return { action: "result", content: elicitationInterruptedResult(hold.server), success: false };
  }
  return { action: "question" };
}

export function heldToolName(hold: PendingQuestion): string {
  return hold.toolCall?.function?.name || "tool";
}

export function writeHeldResult(
  agent: Pick<HeldResumeAgent, "addMessage">,
  hold: PendingQuestion,
  content: string,
  success: boolean,
): void {
  agent.addMessage(
    new Message({
      role: "tool",
      content: [formatToolResult(content, heldToolName(hold), success)],
      toolCallId: hold.toolCallId,
      source: "tool",
    }),
  );
}

/** An honest unanswered error result for a dismissed/interrupted hold. */
export function writeUnansweredHeldResult(
  agent: Pick<HeldResumeAgent, "addMessage">,
  hold: PendingQuestion,
  why?: string,
): void {
  let content: string;
  if (hold.kind === "approval") {
    content = why
      ? `Approval unanswered: the approval hold was dismissed before a human decided (${why}); the tool was not executed.`
      : APPROVAL_UNANSWERED_RESULT;
  } else if (hold.kind === "elicitation") {
    content = elicitationInterruptedResult(hold.server, why);
  } else {
    content = why
      ? `Question unanswered: ${why}; the question was not answered.`
      : "Question unanswered: the hold was dismissed before an answer.";
  }
  writeHeldResult(agent, hold, content, false);
}

/**
 * Resume one held call. Ordinary questions return { action: "question" } from
 * planHeldCall and are left to the caller's existing question UI path; approval
 * and elicitation holds are resolved here. Returns a promise only when the
 * hold needs asynchronous tool execution (so callers can chain); synchronous
 * result holds write their tool message before returning void.
 */
export function resumeHeldCall(
  agent: HeldResumeAgent,
  hold: PendingQuestion,
): Promise<void> | void {
  const plan = planHeldCall(hold);
  if (plan.action === "question") return;
  if (plan.action === "result") {
    writeHeldResult(agent, hold, plan.content, plan.success);
    return;
  }
  if (typeof agent.executeResumedToolCall !== "function") {
    writeHeldResult(
      agent,
      hold,
      "Approval hold could not be resumed: tool execution is unavailable in this context; the tool was not executed.",
      false,
    );
    return;
  }
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(
      agent.executeResumedToolCall(plan.toolCall, { durableApproval: plan.durableApproval }),
    );
  } catch (e: unknown) {
    writeHeldResult(
      agent,
      hold,
      `Approval hold resume failed: ${formatError(e)}; the tool result is unknown.`,
      false,
    );
    return;
  }
  return pending.then(
    () => undefined,
    (e: unknown) => {
      writeHeldResult(
        agent,
        hold,
        `Approval hold resume failed: ${formatError(e)}; the tool result is unknown.`,
        false,
      );
    },
  );
}
