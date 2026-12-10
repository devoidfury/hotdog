// StreamProcessor tests — tests stream processing independently of Agent.

import { describe, it, expect } from "bun:test";
import {
  createStreamProcessor,
  StreamProcessor,
  type StreamCallbacks,
  type StreamResult,
} from "@core/llm-client/stream-processor.ts";
import type { StreamEvent } from "@core/llm-client/client.ts";
import { serializeMessages } from "@core/llm-client/serialize.ts";
import { MarkerMangler } from "@core/marker-mangler.ts";
import { systemFirstRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { Message } from "@core/context/message.ts";
import { repairToolCalls } from "@core/context/repair.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

function* makeEvents(
  events: StreamEvent[],
): Generator<StreamEvent, void, unknown> {
  for (const e of events) {
    yield e;
  }
}

async function processEvents(
  processor: StreamProcessor,
  events: StreamEvent[],
  callbacks: StreamCallbacks = {},
  mangler?: MarkerMangler | null,
): Promise<StreamResult> {
  return processor.process(
    makeEvents(events) as unknown as AsyncIterable<StreamEvent>,
    callbacks,
    mangler,
  );
}

/**
 * Escape a protected marker, split the mangled form right through the middle
 * of the alias (the way a tokenizer can split it across two deltas), and
 * return the halves plus the real marker. The marker is built from bare
 * words so only the tag form is mangled and the parts stay literal-safe.
 */
function makeSplitAlias(): {
  mangler: MarkerMangler;
  head: string;
  tail: string;
  original: string;
} {
  const mangler = new MarkerMangler();
  const marker = "<" + "tool-call" + ">";
  const wire = mangler.escape(`pre ${marker} post`) ?? "";
  // wire === `pre <m_XXXXXXXXXXXXXXXX> post`
  const aliasStart = wire.indexOf("m_");
  const aliasEnd = wire.indexOf(">", aliasStart);
  const mid = aliasStart + Math.floor((aliasEnd - aliasStart) / 2);
  return {
    mangler,
    head: wire.slice(0, mid),
    tail: wire.slice(mid),
    original: `pre ${marker} post`,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("StreamProcessor", () => {
  describe("basic content accumulation", () => {
    it("should accumulate content chunks", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "Hello " },
        { type: "content", content: "world" },
      ]);

      expect(result.fullText).toBe("Hello world");
      expect(result.fullReasoning).toBeNull();
      expect(result.finalToolCalls).toBeNull();
      expect(result.usage).toBeNull();
      expect(result.finishReason).toBeNull();
    });

    it("should handle empty stream", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, []);

      expect(result.fullText).toBe("");
      expect(result.fullReasoning).toBeNull();
      expect(result.finalToolCalls).toBeNull();
    });
  });

  describe("reasoning content", () => {
    it("should accumulate reasoning chunks", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "reasoning", content: "Let me think... " },
        { type: "reasoning", content: "Okay, I have it." },
        { type: "content", content: "The answer is 42." },
      ]);

      expect(result.fullText).toBe("The answer is 42.");
      expect(result.fullReasoning).toBe("Let me think... Okay, I have it.");
    });

    it("should return null reasoning when no reasoning events", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "Hello" },
      ]);

      expect(result.fullReasoning).toBeNull();
    });
  });

  describe("tool calls", () => {
    it("should build tool calls from toolName and toolArgument events", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "read_file", toolCallId: "call-abc" },
        { type: "toolArgument", index: 0, arguments: '{"path": "/test.txt"}' },
      ]);

      expect(result.finalToolCalls).toEqual([
        {
          id: "call-abc",
          type: "function",
          function: {
            name: "read_file",
            arguments: '{"path": "/test.txt"}',
          },
        },
      ]);
    });

    it("should generate UUID for tool calls without id", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "bash", toolCallId: "" },
        { type: "toolArgument", index: 0, arguments: '{"cmd": "ls"}' },
      ]);

      expect(result.finalToolCalls).toEqual([
        {
          id: expect.any(String),
          type: "function",
          function: {
            name: "bash",
            arguments: '{"cmd": "ls"}',
          },
        },
      ]);
      expect(result.finalToolCalls![0]!.id).toHaveLength(36); // UUID format
    });

    it("should handle multiple tool calls", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "read", toolCallId: "call-1" },
        { type: "toolArgument", index: 0, arguments: '{"path": "a.txt"}' },
        { type: "toolName", index: 1, name: "overwrite", toolCallId: "call-2" },
        { type: "toolArgument", index: 1, arguments: '{"path": "b.txt", "content": "hi"}' },
      ]);

      expect(result.finalToolCalls).toHaveLength(2);
      expect(result.finalToolCalls![0]!.function.name).toBe("read");
      expect(result.finalToolCalls![1]!.function.name).toBe("overwrite");
    });

    it("should return null tool calls when none present", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "No tools needed." },
      ]);

      expect(result.finalToolCalls).toBeNull();
    });

    it("should preserve args and id when a backend resends the name after args streamed", async () => {
      // llama.cpp-family backends emit the name on every delta (id only on
      // the first). The resend must not clobber accumulated args or the id.
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "read", toolCallId: "call-1" },
        { type: "toolArgument", index: 0, arguments: '{"path":' },
        { type: "toolName", index: 0, name: "read", toolCallId: "" },
        { type: "toolArgument", index: 0, arguments: '"a.txt"}' },
        { type: "toolName", index: 0, name: "read", toolCallId: "" },
      ]);

      expect(result.finalToolCalls).toEqual([
        {
          id: "call-1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' },
        },
      ]);
    });

    it("should fill name and id when toolName arrives after toolArgument", async () => {
      // Some backends stream arguments before the name/id event; merging
      // keeps the early argument fragment.
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolArgument", index: 0, arguments: '{"cmd": "ls"}' },
        { type: "toolName", index: 0, name: "bash", toolCallId: "call-9" },
      ]);

      expect(result.finalToolCalls).toEqual([
        {
          id: "call-9",
          type: "function",
          function: { name: "bash", arguments: '{"cmd": "ls"}' },
        },
      ]);
    });

    it("should replace non-string and empty ids with fresh uuids, keep valid strings", async () => {
      // repair.ts's sanitizeToolCalls drops non-string ids on resume, so the
      // live wire must never carry one: numeric/empty ids become uuids.
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "a", toolCallId: 42 as unknown as string },
        { type: "toolArgument", index: 0, arguments: "{}" },
        { type: "toolName", index: 1, name: "b", toolCallId: "" },
        { type: "toolArgument", index: 1, arguments: "{}" },
        { type: "toolName", index: 2, name: "c", toolCallId: "call-keep" },
        { type: "toolArgument", index: 2, arguments: "{}" },
      ]);

      const ids = result.finalToolCalls!.map((tc) => tc.id);
      expect(ids[2]).toBe("call-keep"); // valid string preserved verbatim
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      expect(ids[0]).toMatch(uuid); // numeric id -> fresh uuid
      expect(ids[1]).toMatch(uuid); // empty id -> fresh uuid
    });

    it("replaces markup- and alias-shaped ids with fresh uuids at the parse boundary (CORE-H1)", async () => {
      // The id is model-controlled text: a chat template interpolating
      // tool_call_id would re-expose `<...>` markup as live text on the next
      // request, and a bare mangler alias would unescape back to a real
      // protected marker. Both shapes are replaced with uuids -- correlation
      // only needs the id unique per call, never stable.
      const mangler = new MarkerMangler();
      const aliased = mangler.escape(`<${"tool-call"}>`) ?? ""; // "<m_XXXXXXXXXXXXXXXX>"
      const alias = aliased.slice(1, -1);
      expect(alias).toMatch(/^m_/); // sanity: the rig produced a real alias

      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "a", toolCallId: `call_${alias}>` },
        { type: "toolArgument", index: 0, arguments: "{}" },
        { type: "toolName", index: 1, name: "b", toolCallId: `<${alias}>inject` },
        { type: "toolArgument", index: 1, arguments: "{}" },
        { type: "toolName", index: 2, name: "c", toolCallId: alias },
        { type: "toolArgument", index: 2, arguments: "{}" },
        { type: "toolName", index: 3, name: "d", toolCallId: "call_ok" },
        { type: "toolArgument", index: 3, arguments: "{}" },
      ]);

      const ids = result.finalToolCalls!.map((tc) => tc.id);
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      expect(ids[0]).toMatch(uuid); // angle bracket anywhere -> uuid
      expect(ids[1]).toMatch(uuid); // markup-wrapped alias -> uuid
      expect(ids[2]).toMatch(uuid); // bare mangler alias -> uuid
      expect(ids[3]).toBe("call_ok"); // clean id preserved verbatim
      for (const id of ids) {
        expect(id).not.toContain("<");
        expect(id).not.toContain(">");
      }
    });

    it("a sanitized id round-trips through serialize without markup on the wire (CORE-H1)", async () => {
      // The wire-level pin: an assistant call parsed with a hostile id and
      // its paired tool result serialize with no `<`/`>` anywhere, and the
      // correlation (tool_call_id -> tool_calls[].id) survives the replace.
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "bash", toolCallId: "call_<tool-call>leak" },
        { type: "toolArgument", index: 0, arguments: '{"cmd": "ls"}' },
      ]);
      const sanitizedId = result.finalToolCalls![0]!.id;
      expect(sanitizedId).not.toContain("<");

      const assistant = new Message({
        role: "assistant",
        content: "",
        toolCalls: result.finalToolCalls,
        source: "model",
      });
      const toolResult = new Message({
        role: "tool",
        content: "file1",
        toolCallId: sanitizedId,
        source: "tool",
      });
      const wire = serializeMessages([assistant, toolResult], null, null, systemFirstRoleMapping);
      const json = JSON.stringify(wire);
      expect(json).not.toContain("<");
      expect(json).not.toContain(">");
      const wireCallId = (wire[0] as { tool_calls?: Array<{ id: string }> }).tool_calls![0]!.id;
      const wireResultId = (wire[1] as { tool_call_id?: string }).tool_call_id;
      expect(wireResultId).toBe(wireCallId); // correlation intact
    });

    it("assembled tool calls survive sanitizeToolCalls on a replay round-trip", async () => {
      // The whole point of the id coercion: repair's sanitizer treats a
      // non-string id as an illegal-wire call and drops the call entirely.
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "toolName", index: 0, name: "bash", toolCallId: 42 as unknown as string },
        { type: "toolArgument", index: 0, arguments: '{"cmd": "ls"}' },
      ]);
      const assistant = new Message({
        role: "assistant",
        content: "",
        toolCalls: result.finalToolCalls,
      });
      const { messages } = repairToolCalls([assistant]);
      expect(messages[0]!.toolCalls).toEqual(result.finalToolCalls); // nothing dropped
    });
  });

  describe("usage and finish", () => {
    it("should capture usage data", async () => {
      const processor = createStreamProcessor();
      const usageData = {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
      };
      const result = await processEvents(processor, [
        { type: "content", content: "Hi" },
        { type: "usage", data: usageData },
      ]);

      expect(result.usage).toEqual(usageData);
    });

    it("should capture finish reason", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "Done" },
        { type: "finish", reason: "stop" },
      ]);

      expect(result.finishReason).toBe("stop");
    });
  });

  describe("usage merge (split usage events)", () => {
    // Per-rule pins for mergeUsage (rules in its src doc comment): the last
    // event adds counts, never erases ones it did not repeat.

    it("prompt-only then completion-only: both sides survive, total derived", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 1000 } },
        { type: "usage", data: { completion_tokens: 50 } },
      ]);
      expect(result.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 });
    });

    it("completion-first then prompt-only: the same merge", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { completion_tokens: 50 } },
        { type: "usage", data: { prompt_tokens: 1000 } },
      ]);
      expect(result.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 });
    });

    it("a final zero-fill cannot erase earlier counts", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
        { type: "usage", data: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
      ]);
      expect(result.usage).toEqual({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
    });

    it("nested details merge one level deep (cached_tokens survives a partial repeat)", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } } },
        { type: "usage", data: { completion_tokens: 50 } },
        { type: "usage", data: { prompt_tokens: 120, prompt_tokens_details: {} } },
      ]);
      expect(result.usage).toEqual({
        prompt_tokens: 120,
        completion_tokens: 50,
        total_tokens: 170,
        prompt_tokens_details: { cached_tokens: 40 },
      });
    });

    it("a stale split total below the sum of its parts is floored; a wire total above the sum is kept", async () => {
      // Each split event's total covers only its own side.
      const stale = await processEvents(createStreamProcessor(), [
        { type: "usage", data: { prompt_tokens: 1000, total_tokens: 1000 } },
        { type: "usage", data: { completion_tokens: 50, total_tokens: 50 } },
      ]);
      expect(stale.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 });
      // Above the sum may be unmodeled provider billing: left alone.
      const above = await processEvents(createStreamProcessor(), [
        { type: "usage", data: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1100 } },
      ]);
      expect(above.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1100 });
    });

    it("reset clears the accumulator: the failed attempt's counts never ride", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 9999, completion_tokens: 9999, total_tokens: 19998 } },
        { type: "reset" },
        { type: "usage", data: { completion_tokens: 7 } },
      ]);
      // Only the live attempt: prompt never arrives, so no total is derived.
      expect(result.usage).toEqual({ completion_tokens: 7 });
    });

    it("non-object payloads contribute nothing, and never erase a real number", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 100 } as Record<string, unknown> },
        { type: "usage", data: "n/a" as unknown as Record<string, unknown> },
        { type: "usage", data: null as unknown as Record<string, unknown> },
        { type: "usage", data: [1, 2] as unknown as Record<string, unknown> },
      ]);
      expect(result.usage).toEqual({ prompt_tokens: 100 });
    });

    it("NaN and Infinity counts never ride; a zero alone stays absent", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 100, completion_tokens: 50 } },
        { type: "usage", data: { prompt_tokens: NaN, total_tokens: Infinity } },
        { type: "usage", data: { completion_tokens: 0 } },
      ]);
      expect(result.usage).toEqual({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
      const zeroOnly = await processEvents(createStreamProcessor(), [
        { type: "usage", data: { prompt_tokens: 0, total_tokens: 0 } },
      ]);
      expect(zeroOnly.usage).toEqual({});
    });

    it("onUsage fires per event with the merged snapshot, and copies stay stable", async () => {
      const processor = createStreamProcessor();
      const seen: Array<{ prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }> = [];
      await processEvents(
        processor,
        [
          { type: "usage", data: { prompt_tokens: 100 } },
          { type: "usage", data: { completion_tokens: 50 } },
        ],
        { onUsage: (u) => seen.push(u) },
      );
      expect(seen).toHaveLength(2);
      expect(seen[0]).toEqual({ prompt_tokens: 100 });
      expect(seen[1]).toEqual({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
      expect(seen[0]).not.toBe(seen[1]); // copy-on-write: payloads are never shared
    });
  });

  describe("streaming callbacks", () => {
    it("should call onChunk for content events", async () => {
      const processor = createStreamProcessor();
      const chunks: string[] = [];

      await processEvents(processor, [
        { type: "content", content: "A" },
        { type: "content", content: "B" },
      ], {
        onChunk: (c) => chunks.push(c),
      });

      expect(chunks).toEqual(["A", "B"]);
    });

    it("should call onReasoning for reasoning events", async () => {
      const processor = createStreamProcessor();
      const reasoningChunks: string[] = [];

      await processEvents(processor, [
        { type: "reasoning", content: "Thinking..." },
      ], {
        onReasoning: (c) => reasoningChunks.push(c),
      });

      expect(reasoningChunks).toEqual(["Thinking..."]);
    });

    it("should call onUsage callback", async () => {
      const processor = createStreamProcessor();
      const usages: Array<{ prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }> = [];

      await processEvents(processor, [
        { type: "usage", data: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
      ], {
        onUsage: (u) => usages.push(u),
      });

      expect(usages).toEqual([{ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }]);
    });

    it("should call onFinish callback", async () => {
      const processor = createStreamProcessor();
      let finishReason: string | null = null;

      await processEvents(processor, [
        { type: "finish", reason: "stop" },
      ], {
        onFinish: (r) => { finishReason = r; },
      });

      expect(finishReason as string | null).toBe("stop");
    });

    it("should call onToolCalls callback with final tool calls", async () => {
      const processor = createStreamProcessor();
      let receivedToolCalls: unknown = null;

      await processEvents(processor, [
        { type: "toolName", index: 0, name: "test", toolCallId: "call-1" },
        { type: "toolArgument", index: 0, arguments: "{}" },
      ], {
        onToolCalls: (tc) => { receivedToolCalls = tc; },
      });

      expect(receivedToolCalls).toEqual([
        {
          id: "call-1",
          type: "function",
          function: { name: "test", arguments: "{}" },
        },
      ]);
    });
  });

  describe("cancellation", () => {
    it("should throw Cancelled error when shouldCancel returns true", async () => {
      const processor = createStreamProcessor();
      let cancelAfter = 0;

      await expect(
        processEvents(processor, [
          { type: "content", content: "A" },
          { type: "content", content: "B" },
          { type: "content", content: "C" },
        ], {
          shouldCancel: () => {
            cancelAfter++;
            return cancelAfter > 1; // Cancel after first chunk
          },
        }),
      ).rejects.toThrow("Stream cancelled");
    });

    it("should process events before cancellation takes effect", async () => {
      const processor = createStreamProcessor();
      let cancelAfter = 0;
      const chunks: string[] = [];

      try {
        await processEvents(processor, [
          { type: "content", content: "A" },
          { type: "content", content: "B" },
          { type: "content", content: "C" },
        ], {
          onChunk: (c) => chunks.push(c),
          shouldCancel: () => {
            cancelAfter++;
            return cancelAfter > 1; // Cancel after first chunk
          },
        });
      } catch {
        // Expected to throw
      }

      // First chunk should have been processed before cancellation
      expect(chunks).toEqual(["A"]);
    });

    it("should throw LlmError.Cancelled", async () => {
      const processor = createStreamProcessor();

      await expect(
        processEvents(processor, [
          { type: "content", content: "A" },
        ], {
          shouldCancel: () => true,
        }),
      ).rejects.toThrow("Stream cancelled");
    });
  });

  describe("partial streaming content tracking", () => {
    it("should clear partial content after processing completes", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "Hello" },
      ]);

      expect(processor.streamingContent).toBe("");
      expect(processor.streamingReasoning).toBe("");
      expect(result.fullText).toBe("Hello");
    });
  });

  // Regression: a mangler alias split across two deltas must be recovered in
  // the assembled result (per-chunk unescaping would fossilize it). Runtime
  // analog of the source-hygiene scan in mangler-alias-fossil.test.ts.
  describe("mangler unescaping on assembled strings", () => {
    it("recovers a content alias split across two chunks", async () => {
      const { mangler, head, tail, original } = makeSplitAlias();
      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [
          { type: "content", content: head },
          { type: "content", content: tail },
        ],
        {},
        mangler,
      );

      expect(result.fullText).toBe(original);
      expect(result.fullText).not.toContain("m_");
    });

    it("recovers a reasoning alias split across two chunks", async () => {
      const { mangler, head, tail, original } = makeSplitAlias();
      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [
          { type: "reasoning", content: head },
          { type: "reasoning", content: tail },
        ],
        {},
        mangler,
      );

      expect(result.fullReasoning).toBe(original);
      expect(result.fullText).toBe("");
    });

    it("recovers an alias split across tool argument chunks", async () => {
      const mangler = new MarkerMangler();
      const marker = "<" + "tool-call" + ">";
      // JSON argument payload carrying the protected marker in tag form.
      const wireArgs = JSON.stringify({ note: `<${marker}>` });
      const escapedArgs = mangler.escape(wireArgs) ?? "";
      const aliasStart = escapedArgs.indexOf("m_");
      const aliasEnd = escapedArgs.indexOf(">", aliasStart);
      const mid = aliasStart + Math.floor((aliasEnd - aliasStart) / 2);

      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "write_file", toolCallId: "call-1" },
          { type: "toolArgument", index: 0, arguments: escapedArgs.slice(0, mid) },
          { type: "toolArgument", index: 0, arguments: escapedArgs.slice(mid) },
        ],
        {},
        mangler,
      );

      expect(result.finalToolCalls).toHaveLength(1);
      expect(result.finalToolCalls![0]!.function.name).toBe("write_file");
      expect(result.finalToolCalls![0]!.function.arguments).toBe(wireArgs);
      expect(result.finalToolCalls![0]!.function.arguments).not.toContain("m_");
    });

    it("passes a normal (non-marker) tool name through unchanged", async () => {
      const { mangler } = makeSplitAlias();
      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "bash", toolCallId: "call-1" },
          { type: "toolArgument", index: 0, arguments: "{}" },
        ],
        {},
        mangler,
      );

      // Tool names are bare identifiers, never tag-form markers, so the
      // mangler leaves them untouched (unescape is a defensive no-op here).
      expect(result.finalToolCalls![0]!.function.name).toBe("bash");
    });

    it("display callbacks get per-chunk unescaping (complete alias in one chunk)", async () => {
      const mangler = new MarkerMangler();
      const marker = "<" + "tool-call" + ">";
      const wire = mangler.escape(`pre ${marker} post`) ?? "";
      const real = `pre ${marker} post`;

      const chunks: string[] = [];
      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [{ type: "content", content: wire }],
        { onChunk: (c) => chunks.push(c) },
        mangler,
      );

      // A complete alias in a single chunk is unescaped for display...
      expect(chunks).toEqual([real]);
      // ...and the assembled result matches.
      expect(result.fullText).toBe(real);
    });

    it("display of a split alias shows raw fragments (accepted transient)", async () => {
      const { mangler, head, tail } = makeSplitAlias();
      const chunks: string[] = [];
      const processor = createStreamProcessor();
      await processEvents(
        processor,
        [
          { type: "content", content: head },
          { type: "content", content: tail },
        ],
        { onChunk: (c) => chunks.push(c) },
        mangler,
      );

      // Neither half holds a complete alias, so per-chunk display unescaping
      // cannot recover it -- the fragments pass through raw. The stored
      // result is still correct (see the split-chunk test above).
      expect(chunks).toEqual([head, tail]);
    });

    it("is a no-op without a mangler", async () => {
      const { head, tail } = makeSplitAlias();
      const processor = createStreamProcessor();
      const result = await processEvents(
        processor,
        [
          { type: "content", content: head },
          { type: "content", content: tail },
        ],
      );

      expect(result.fullText).toBe(head + tail);
    });
  });

  describe("reset (mid-stream retry)", () => {
    it("discards the failed attempt's partial output and replay state", async () => {
      const processor = createStreamProcessor();
      const chunks: string[] = [];

      async function* stream(): AsyncGenerator<StreamEvent> {
        yield { type: "content", content: "old " };
        yield { type: "reasoning", content: "old-reasoning" };
        yield { type: "toolName", index: 0, name: "old-tool", toolCallId: "c1" };
        yield { type: "reset" };
        // By the time the producer resumes after the reset, the processor
        // must have discarded everything from the failed attempt, including
        // the replay buffers a reconnecting client would read.
        expect(processor.streamingContent).toBe("");
        expect(processor.streamingReasoning).toBe("");
        yield { type: "content", content: "fresh" };
      }

      const result = await processor.process(stream(), {
        onChunk: (c) => chunks.push(c),
      });

      // Only the successful attempt's text is assembled (display keeps the
      // already-shown chunks; a terminal cannot be rewound).
      expect(result.fullText).toBe("fresh");
      expect(result.fullReasoning).toBeNull();
      expect(result.finalToolCalls).toBeNull();
      expect(chunks).toEqual(["old ", "fresh"]);
    });

    it("assembles normally when no reset arrives", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "a" },
        { type: "content", content: "b" },
      ]);
      expect(result.fullText).toBe("ab");
    });

    it("onReset fires once per reset event, after buffers clear and before the retry's first chunk", async () => {
      const processor = createStreamProcessor();
      const calls: string[] = [];

      async function* stream(): AsyncGenerator<StreamEvent> {
        yield { type: "content", content: "fail-1 " };
        yield { type: "reasoning", content: "fail-think" };
        yield { type: "reset" };
        // Runs when the consumer asks for the NEXT event, i.e. once the
        // transport has moved past reset (its re-issue point).
        calls.push("transport-resumes");
        yield { type: "content", content: "ok" };
      }

      const result = await processor.process(
        stream() as unknown as AsyncIterable<StreamEvent>,
        {
          onChunk: (c) => calls.push(`chunk:${c}`),
          onReasoning: (c) => calls.push(`reason:${c}`),
          onReset: () => {
            // The ordering contract: by the time a display sink is told to
            // clear, the replay buffers are ALREADY empty -- so a reconnect
            // racing the reset can never read the dead attempt back.
            expect(processor.streamingContent).toBe("");
            expect(processor.streamingReasoning).toBe("");
            calls.push("clear");
          },
        },
      );

      // Display order: dead chunks shown, the clear, and only THEN the
      // transport moves on -- the clear provably lands between the failure
      // and the retry's first chunk, never after it.
      expect(calls).toEqual([
        "chunk:fail-1 ",
        "reason:fail-think",
        "clear",
        "transport-resumes",
        "chunk:ok",
      ]);
      expect(result.fullText).toBe("ok");
    });

    it("onReset fires once per reset event (two resets -> two clears)", async () => {
      const processor = createStreamProcessor();
      let resets = 0;
      const result = await processEvents(
        processor,
        [
          { type: "content", content: "a1 " },
          { type: "reset" },
          { type: "content", content: "a2 " },
          { type: "reset" },
          { type: "content", content: "final" },
        ],
        { onReset: () => resets++ },
      );
      expect(resets).toBe(2);
      expect(result.fullText).toBe("final");
    });

    it("a reset with no onReset callback still clears state (no crash)", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "dead" },
        { type: "reset" },
        { type: "content", content: "live" },
      ]);
      expect(result.fullText).toBe("live");
      expect(processor.streamingContent).toBe("");
    });

    // Persistence pin (finding H-3d): a reset mid-stream whose retry succeeds
    // must yield a final assembled message with NO fragment of the failed
    // attempt -- text, reasoning and tool calls alike. This is the storage
    // guarantee that lets every display surface trust a single reset signal.
    it("the assembled result carries zero fragment of the failed attempt", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "content", content: "DEAD" },
        { type: "content", content: "-FRAGMENT" },
        { type: "reasoning", content: "DEAD-THINK" },
        { type: "toolName", index: 0, name: "deadTool", toolCallId: "c-dead" },
        { type: "toolArgument", index: 0, arguments: '{"dead":true}' },
        { type: "reset" },
        { type: "content", content: "LIVE" },
        { type: "reasoning", content: "LIVE-THINK" },
        { type: "toolName", index: 0, name: "liveTool", toolCallId: "c-live" },
        { type: "toolArgument", index: 0, arguments: '{"live":true}' },
        { type: "usage", data: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
      ]);

      const json = JSON.stringify(result);
      expect(result.fullText).toBe("LIVE");
      expect(result.fullReasoning).toBe("LIVE-THINK");
      expect(result.finalToolCalls).toHaveLength(1);
      expect(result.finalToolCalls![0]!.function.name).toBe("liveTool");
      // Not one byte of the dead attempt survives into the assembled result.
      expect(json).not.toContain("DEAD");
      expect(json).not.toContain("FRAGMENT");
      expect(json).not.toContain("deadTool");
      expect(json).not.toContain("c-dead");
    });
  });

  describe("retry (visibility notice)", () => {
    it("onRetry fires after the paired reset and carries its full payload; nothing is accumulated", async () => {
      const processor = createStreamProcessor();
      const calls: string[] = [];

      const result = await processEvents(
        processor,
        [
          { type: "content", content: "dead " },
          { type: "reset" },
          {
            type: "retry",
            attempt: 1,
            maxRetries: 3,
            delayMs: 2000,
            reason: "HTTP 503 upstream",
          },
          { type: "content", content: "live" },
        ],
        {
          onChunk: (c) => calls.push(`chunk:${c}`),
          onReset: () => calls.push("reset"),
          onRetry: (info) => calls.push(`retry:${JSON.stringify(info)}`),
        },
      );

      // Ordering contract: a stream-phase retry lands AFTER its reset, so a
      // surface that cleared there sees the notice after its own clear.
      expect(calls).toEqual([
        "chunk:dead ",
        "reset",
        'retry:{"attempt":1,"maxRetries":3,"delayMs":2000,"reason":"HTTP 503 upstream"}',
        "chunk:live",
      ]);
      // Display-only: the retry event assembles nothing.
      expect(result.fullText).toBe("live");
    });

    it("a request-phase retry (no reset) fires the callback alone, payload intact", async () => {
      const processor = createStreamProcessor();
      const retries: Array<Record<string, unknown>> = [];

      const result = await processEvents(
        processor,
        [
          { type: "retry", attempt: 2, maxRetries: 4, delayMs: 150, reason: "fetch failed" },
          { type: "content", content: "late ok" },
        ],
        { onRetry: (info) => retries.push({ ...info }) },
      );

      expect(retries).toEqual([{ attempt: 2, maxRetries: 4, delayMs: 150, reason: "fetch failed" }]);
      expect(result.fullText).toBe("late ok");
      expect(processor.streamingContent).toBe("");
    });

    it("a retry event with no onRetry callback is inert (optionality preserved)", async () => {
      const processor = createStreamProcessor();
      const result = await processEvents(processor, [
        { type: "retry", attempt: 1, maxRetries: 1, delayMs: 5, reason: "x" },
        { type: "content", content: "fine" },
      ]);
      expect(result.fullText).toBe("fine");
    });
  });

  describe("onToolCallDelta (in-flight tool calls)", () => {
    it("carries the accumulated name and args per index, plus the increment", async () => {
      const processor = createStreamProcessor();
      const deltas: Array<{ index: number; name: string; args: string; argsDelta: string }> = [];
      await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "bash", toolCallId: "c1" },
          { type: "toolArgument", index: 0, arguments: '{"comm' },
          { type: "toolArgument", index: 0, arguments: 'and":"ls"}' },
        ],
        { onToolCallDelta: (tc) => deltas.push(tc) },
      );

      expect(deltas).toEqual([
        { index: 0, name: "bash", args: "", argsDelta: "" },
        { index: 0, name: "bash", args: '{"comm', argsDelta: '{"comm' },
        { index: 0, name: "bash", args: '{"command":"ls"}', argsDelta: 'and":"ls"}' },
      ]);
      // The increment doctrine: concatenated argsDelta rebuilds the full
      // accumulated args a replace-posture sink renders.
      expect(deltas.map((d) => d.argsDelta).join("")).toBe(deltas[2]!.args);
    });

    it("keeps parallel call indexes independent", async () => {
      const processor = createStreamProcessor();
      const deltas: Array<{ index: number; name: string; args: string; argsDelta: string }> = [];
      await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "read", toolCallId: "c1" },
          { type: "toolArgument", index: 0, arguments: '{"path"' },
          { type: "toolName", index: 1, name: "bash", toolCallId: "c2" },
          { type: "toolArgument", index: 1, arguments: '{"command"' },
          { type: "toolArgument", index: 0, arguments: ':"a.ts"}' },
        ],
        { onToolCallDelta: (tc) => deltas.push(tc) },
      );

      // Each delta reports only ITS index's accumulated args, mid-stream.
      expect(deltas[1]).toEqual({ index: 0, name: "read", args: '{"path"', argsDelta: '{"path"' });
      expect(deltas[2]).toEqual({ index: 1, name: "bash", args: "", argsDelta: "" });
      expect(deltas[4]).toEqual({ index: 0, name: "read", args: '{"path":"a.ts"}', argsDelta: ':"a.ts"}' });
    });

    it("resurrects buffered args on a resent name delta (merge, never replace)", async () => {
      const processor = createStreamProcessor();
      const deltas: Array<{ index: number; name: string; args: string; argsDelta: string }> = [];
      await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "read", toolCallId: "c1" },
          { type: "toolArgument", index: 0, arguments: '{"path"' },
          // llama.cpp-family resend: name again, no id, no args.
          { type: "toolName", index: 0, name: "read", toolCallId: "" },
        ],
        { onToolCallDelta: (tc) => deltas.push(tc) },
      );

      // A name resend adds no argument bytes: argsDelta is empty.
      expect(deltas[2]).toEqual({ index: 0, name: "read", args: '{"path"', argsDelta: "" });
    });

    it("display-unescapes the whole accumulated args, self-healing a split alias", async () => {
      const mangler = new MarkerMangler();
      const marker = "<" + "tool-call" + ">";
      const wireArgs = mangler.escape(JSON.stringify({ note: `<${marker}>` })) ?? "";
      const aliasStart = wireArgs.indexOf("m_");
      const aliasEnd = wireArgs.indexOf(">", aliasStart);
      const mid = aliasStart + Math.floor((aliasEnd - aliasStart) / 2);

      const processor = createStreamProcessor();
      const deltas: Array<{ index: number; name: string; args: string; argsDelta: string }> = [];
      await processEvents(
        processor,
        [
          { type: "toolName", index: 0, name: "write", toolCallId: "c1" },
          { type: "toolArgument", index: 0, arguments: wireArgs.slice(0, mid) },
          { type: "toolArgument", index: 0, arguments: wireArgs.slice(mid) },
        ],
        { onToolCallDelta: (tc) => deltas.push(tc) },
        mangler,
      );

      // The complete args land unescaped; the split partial may briefly show
      // an alias fragment (accepted transient, same doctrine as onChunk).
      expect(deltas[2]!.args).toBe(JSON.stringify({ note: `<${marker}>` }));
      // The final (longest) delta never carries a raw alias.
      expect(deltas[2]!.args).not.toContain("m_");
    });

    it("fires for toolName-only calls (no arguments ever streamed)", async () => {
      const processor = createStreamProcessor();
      const deltas: Array<{ index: number; name: string; args: string; argsDelta: string }> = [];
      await processEvents(
        processor,
        [{ type: "toolName", index: 0, name: "now", toolCallId: "c1" }],
        { onToolCallDelta: (tc) => deltas.push(tc) },
      );

      expect(deltas).toEqual([{ index: 0, name: "now", args: "", argsDelta: "" }]);
    });
  });
});
