// Failure-branch coverage for held-calls: every branch that resolves a hold
// WITHOUT executing the tool must write an honest tool-result message saying
// so (the "the tool was not executed" contract), and the resume-failure
// branches must say the result is unknown instead.

import { describe, it, expect } from "bun:test";

import {
  resumeHeldCall,
  writeUnansweredHeldResult,
  APPROVAL_UNANSWERED_RESULT,
} from "@core/session/held-calls.ts";
import type { HeldResumeAgent } from "@core/session/held-calls.ts";
import type { PendingQuestion } from "@core/session/session-log.ts";
import type { ToolCall } from "@core/context/message.ts";

function fakeAgent(extra: Partial<HeldResumeAgent> = {}): HeldResumeAgent & { messages: unknown[] } {
  const messages: unknown[] = [];
  return { messages, addMessage: (m: unknown) => messages.push(m), ...extra };
}

/** The output string of the single tool-result part of the last message. */
function lastOutput(agent: { messages: unknown[] }): string {
  const msg = agent.messages.at(-1) as { content: { output?: string; status?: string }[] };
  return msg.content[0]!.output ?? "";
}

const toolCall: ToolCall = {
  id: "call_1",
  type: "function",
  function: { name: "bash", arguments: "{}" },
};

function approvalHold(over: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    toolCallId: "call_1",
    questions: [],
    kind: "approval",
    approvalVerdict: "allow",
    toolCall,
    ...over,
  };
}

describe("held-calls failure branches", () => {
  it("approval hold without a logged toolCall: honest not-found result, tool not executed", () => {
    const agent = fakeAgent();
    resumeHeldCall(agent, approvalHold({ toolCall: undefined }));
    expect(agent.messages).toHaveLength(1);
    expect(lastOutput(agent)).toContain("the logged tool call was not found; the tool was not executed.");
  });

  it("writeUnansweredHeldResult on an approval hold carries the why, or the plain contract", () => {
    const withWhy = fakeAgent();
    writeUnansweredHeldResult(withWhy, approvalHold(), "dismissed by Ctrl-C");
    expect(lastOutput(withWhy)).toContain(
      "Approval unanswered: the approval hold was dismissed before a human decided (dismissed by Ctrl-C); the tool was not executed.",
    );

    const plain = fakeAgent();
    writeUnansweredHeldResult(plain, approvalHold());
    expect(lastOutput(plain)).toBe(APPROVAL_UNANSWERED_RESULT);
  });

  it("approval hold on an agent without executeResumedToolCall: execution unavailable, not executed", () => {
    const agent = fakeAgent();
    resumeHeldCall(agent, approvalHold());
    expect(agent.messages).toHaveLength(1);
    expect(lastOutput(agent)).toContain(
      "Approval hold could not be resumed: tool execution is unavailable in this context; the tool was not executed.",
    );
  });

  it("synchronous throw from executeResumedToolCall: resume failed, result unknown", () => {
    const agent = fakeAgent({
      executeResumedToolCall() {
        throw new Error("boom sync");
      },
    });
    resumeHeldCall(agent, approvalHold());
    expect(agent.messages).toHaveLength(1);
    const out = lastOutput(agent);
    expect(out).toContain("Approval hold resume failed:");
    expect(out).toContain("boom sync");
    expect(out).toContain("the tool result is unknown.");
  });

  it("async rejection from executeResumedToolCall: resume failed, result unknown", async () => {
    const agent = fakeAgent({
      executeResumedToolCall: async () => {
        throw new Error("boom async");
      },
    });
    await resumeHeldCall(agent, approvalHold());
    expect(agent.messages).toHaveLength(1);
    const out = lastOutput(agent);
    expect(out).toContain("Approval hold resume failed:");
    expect(out).toContain("boom async");
    expect(out).toContain("the tool result is unknown.");
  });
});