// Tests for context/output.ts — OutputSink, NoopSink.
// NoopInput is tested in input.test.ts.

import { describe, it, expect } from "bun:test";
import {
  OutputSink,
  NoopSink,
  OUTPUT_EVENT,
} from "@core/context/output.ts";

/** Capture stdout/stderr writes during fn, returning what was written. */
function captureWrites(fn: () => void): { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (data) => { stdout.push(String(data)); return true; };
  process.stderr.write = (data) => { stderr.push(String(data)); return true; };
  try {
    fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout, stderr };
}

describe("OutputSink", () => {
  describe("emit", () => {
    it("dispatches events to correct handlers", () => {
      const sink = new OutputSink();
      let callCount = 0;
      sink.emitAssistantMessage = () => { callCount++; };

      sink.emit({ type: OUTPUT_EVENT.ASSISTANT_MESSAGE, content: "test" });
      expect(callCount).toBe(1);
    });

    it("silently ignores unknown event types", () => {
      const { stdout } = captureWrites(() => {
        new OutputSink().emit({ type: 999 as any });
      });
      expect(stdout).toHaveLength(0);
    });
  });

  describe("emitAssistantMessage", () => {
    it("writes content to stdout", () => {
      const { stdout } = captureWrites(() => {
        new OutputSink().emitAssistantMessage({ type: OUTPUT_EVENT.ASSISTANT_MESSAGE, content: "Hello" });
      });
      expect(stdout).toContain("Hello");
    });
  });

  describe("emitThinking", () => {
    it("writes content to stderr", () => {
      const { stderr } = captureWrites(() => {
        new OutputSink().emitThinking({ type: OUTPUT_EVENT.THINKING, content: "Thinking..." });
      });
      expect(stderr).toContain("Thinking...");
    });
  });

  describe("emitCommandResult", () => {
    it("writes content with newline to stdout", () => {
      const { stdout } = captureWrites(() => {
        new OutputSink().emitCommandResult({ type: OUTPUT_EVENT.COMMAND_RESULT, content: "Result" });
      });
      expect(stdout).toContain("Result\n");
    });
  });

  describe("emitStreamingChunk", () => {
    it("writes content to stdout", () => {
      const { stdout } = captureWrites(() => {
        new OutputSink().emitStreamingChunk({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "chunk" });
      });
      expect(stdout).toContain("chunk");
    });
  });

  describe("emitStreamingReasoningChunk", () => {
    it("writes content to stderr", () => {
      const { stderr } = captureWrites(() => {
        new OutputSink().emitStreamingReasoningChunk({ type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "reasoning" });
      });
      expect(stderr).toContain("reasoning");
    });
  });

  describe("no-op handlers", () => {
    it("does not write to stdout for user message, tool call, tool result, compacting, question, task progress, token usage", () => {
      const { stdout } = captureWrites(() => {
        const sink = new OutputSink();
        sink.emitUserMessage({ type: OUTPUT_EVENT.USER_MESSAGE, content: "test" });
        sink.emitToolCall({ type: OUTPUT_EVENT.TOOL_CALL, toolName: "bash", input: "", toolCallId: "1" });
        sink.emitToolResult({ type: OUTPUT_EVENT.TOOL_RESULT, toolName: "bash", input: "", content: "done", toolCallId: "1" });
        sink.emitCompacting({ type: OUTPUT_EVENT.COMPACTING });
        sink.emitQuestion({ type: OUTPUT_EVENT.QUESTION, questions: [] });
        sink.emitTaskProgress({ type: OUTPUT_EVENT.TASK_PROGRESS, taskId: "1", status: "running" });
        sink.emitTokenUsage({ type: OUTPUT_EVENT.TOKEN_USAGE, sessionPromptTokens: 0, sessionCachedTokens: 0, sessionCompletionTokens: 0, sessionTotalTokens: 0, turns: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalTokens: 0, contextWindow: 0 });
        sink.reset();
      });
      expect(stdout).toHaveLength(0);
    });
  });

  describe("emitSystemMessage", () => {
    it("writes content with newline to stderr", () => {
      const { stderr } = captureWrites(() => {
        new OutputSink().emitSystemMessage({ type: OUTPUT_EVENT.SYSTEM_MESSAGE, content: "System note" });
      });
      expect(stderr).toContain("System note\n");
    });
  });

  describe("emitCompactionResult", () => {
    it("is a no-op", () => {
      const { stdout, stderr } = captureWrites(() => {
        new OutputSink().emitCompactionResult({
          type: OUTPUT_EVENT.COMPACTION_RESULT,
          messagesCompacted: 5,
          tokensBefore: 1000,
          tokensAfter: 500,
          strategy: "summarize",
        });
      });
      expect(stdout).toHaveLength(0);
      expect(stderr).toHaveLength(0);
    });
  });

  describe("emitSessionState", () => {
    it("is a no-op", () => {
      const { stdout, stderr } = captureWrites(() => {
        new OutputSink().emitSessionState({
          type: OUTPUT_EVENT.SESSION_STATE,
          key: "test-key",
          value: "test-value",
        });
      });
      expect(stdout).toHaveLength(0);
      expect(stderr).toHaveLength(0);
    });
  });
});

describe("NoopSink", () => {
  it("emit never writes output", () => {
    const { stdout, stderr } = captureWrites(() => {
      const sink = new NoopSink();
      sink.emit({ type: OUTPUT_EVENT.ASSISTANT_MESSAGE, content: "test" });
      sink.emit({ type: OUTPUT_EVENT.THINKING, content: "thinking" });
      sink.emit({ type: OUTPUT_EVENT.COMMAND_RESULT, content: "result" });
    });
    expect(stdout).toHaveLength(0);
    expect(stderr).toHaveLength(0);
  });
});