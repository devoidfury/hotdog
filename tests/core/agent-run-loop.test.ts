// Driver-level pins for the run loop: what the DRIVER owns -- the iteration
// cap + wrap-up, the empty-completion budget (emptyStreak), the cancellation
// race at the PROVIDER_ERROR retry point, and the turnEnded latch. Step
// internals (#prepareIteration, #performLlmCall, #handleLlmResponse) are
// pinned by their own suites; this file asserts only at the driver boundary.

import { describe, it, expect } from "bun:test";
import { HOOKS } from "@core/hooks.ts";
import { AgentError, LlmError } from "@core/error.ts";
import { buildStreamResponse, createFixture, MockLLMClient, simpleTool } from "../helpers.ts";
import { expectCompletion } from "../test-helpers.ts";

/** Scripted client: each call throws the scripted Error or streams the
 * scripted events. Beyond the script it repeats the last step. */
class ScriptedLLMClient extends MockLLMClient {
  private readonly script: Array<Error | Record<string, unknown>[]>;

  constructor(script: Array<Error | Record<string, unknown>[]>) {
    super();
    this.script = script;
  }

  override chatStreamCancellable(
    messages: unknown[],
    modelConfig: Record<string, unknown>,
    toolDefs: Record<string, unknown>[],
    cancelSignal: AbortSignal | null | undefined,
  ): AsyncGenerator<Record<string, unknown>> {
    this.callCount++;
    this.lastMessages = messages;
    this.lastModelConfig = modelConfig;
    this.lastToolDefs = toolDefs;
    this.lastCancelSignal = cancelSignal ?? null;
    const step = this.script[Math.min(this.callCount - 1, this.script.length - 1)]!;
    if (step instanceof Error) {
      throw step;
    }
    return (async function* () {
      for (const ev of step) yield ev;
    })();
  }
}

const okSeq = (text: string) => [
  { type: "content", content: text },
  { type: "usage", data: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
];

/** One tool-call response, so the loop keeps going (tool results come back empty). */
function toolCallSeq(name: string, id: string): Record<string, unknown>[] {
  return buildStreamResponse({
    content: "Working.",
    toolCalls: [{ index: 0, name, arguments: "{}", id }],
    usage: { total_tokens: 10 },
  });
}

/** A completion with neither text nor tool calls (the empty-turn stall). */
const emptySeq = () => buildStreamResponse({ usage: { total_tokens: 5 } });

describe("Agent run-loop driver", () => {
  // ── Iteration cap / wrap-up (driver-owned bounds) ─────────────────────────

  it("reaches the cap, makes one tools-off wrap-up call, and returns its summary", async () => {
    const tool = simpleTool("looper", "looped");
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq("looper", "call_1"),
        toolCallSeq("looper", "call_2"),
        buildStreamResponse({ content: "I completed steps 1-2; step 3 remains.", usage: { total_tokens: 40 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM, maxIterations: 2 });
    toolRegistry.register("looper", tool);

    const result = await agent.run("Loop");

    expect(expectCompletion(result).content).toBe("I completed steps 1-2; step 3 remains.");
    expect(mockLLM.callCount).toBe(3);
    expect(mockLLM.lastToolDefs).toHaveLength(0);
  });

  it("a broken wrap-up still dies honestly with AgentError.MaxIterations", async () => {
    const tool = simpleTool("looper", "looped");
    const client = new ScriptedLLMClient([
      toolCallSeq("looper", "call_1"),
      LlmError.Http("503 wrap-up failed"),
    ]);
    const { agent, toolRegistry } = createFixture({
      mockLLM: client as unknown as MockLLMClient,
      maxIterations: 1,
    });
    toolRegistry.register("looper", tool);

    await expect(agent.run("Loop")).rejects.toBeInstanceOf(AgentError);
    expect(client.callCount).toBe(2);
  });

  // ── Empty-completion budget (driver-owned emptyStreak) ────────────────────

  it("stops honestly with empty_response once the re-invoke budget is spent", async () => {
    const tool = simpleTool("worker", "work result");
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq("worker", "call_1"),
        emptySeq(), // nudged (budget = 1)
        emptySeq(), // still empty -- terminal empty_response, not an empty completion
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register("worker", tool);

    const result = await agent.run("Do work");

    expect(result).toEqual({ type: "empty_response" });
    expect(mockLLM.callCount).toBe(3);
  });

  it("the empty budget resets on real tool work (cross-iteration state)", async () => {
    const tool = simpleTool("worker", "work result");
    const mockLLM = new MockLLMClient({
      responseSequences: [
        emptySeq(), // two empty turns, nudged (budget 2)
        emptySeq(),
        toolCallSeq("worker", "call_1"), // real tool work resets the streak
        emptySeq(), // fresh episode, nudged again
        emptySeq(),
        buildStreamResponse({ content: "Done.", usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({
      mockLLM,
      config: { maxEmptyRetries: 2 },
    });
    toolRegistry.register("worker", tool);

    const result = await agent.run("Do work");

    expect(expectCompletion(result).content).toBe("Done.");
    expect(mockLLM.callCount).toBe(6);
  });

  // ── Cancellation race at the PROVIDER_ERROR retry point ───────────────────

  it("a cancel between a provider failure and its retry never re-issues", async () => {
    const err = LlmError.Http("503 upstream");
    const client = new ScriptedLLMClient([err, okSeq("must never stream")]);
    const { agent } = createFixture({ mockLLM: client as unknown as MockLLMClient });

    // The cancel lands between the failure and the retry point; the handler's
    // verdict must not overrule the user.
    agent.hooks.on(HOOKS.PROVIDER_ERROR, () => {
      agent.cancel();
      return { retry: true };
    });

    let caught: unknown = null;
    try {
      await agent.run("hi");
    } catch (e) {
      caught = e;
    }

    expect(caught).toBe(err);
    expect(client.callCount).toBe(1);
    expect(agent.cancelled).toBe(true);
  });

  // ── turnEnded latch (one turn-end per exit, honest reason) ────────────────

  it("cancel mid-run still emits exactly one turn_end with reason cancelled", async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        (async function* () {
          yield { type: "content", content: "Starting..." };
          await new Promise(() => {}); // hang until cancelled
        })() as unknown as Record<string, unknown>[],
      ],
      cancelable: true,
    });
    const { agent, hooks } = createFixture({ mockLLM });

    const turnEnds: Array<{ reason?: string }> = [];
    hooks.on(HOOKS.TURN_END, (p: { reason?: string }) => {
      turnEnds.push({ reason: p.reason });
    });

    const runPromise = agent.run("Cancel me");
    await Promise.resolve();
    agent.cancel();

    await expect(runPromise).rejects.toThrow(/cancelled/i);
    expect(turnEnds).toHaveLength(1); // the latch fires once, never twice
    expect(turnEnds[0]!.reason).toBe("cancelled");
  });

  it("a pre-loop failure emits one honest turn_end with reason error", async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [buildStreamResponse({ content: "Done.", usage: { total_tokens: 10 } })],
    });
    const { agent, hooks } = createFixture({ mockLLM });
    agent.ensureSystemPrompt = async () => {
      throw new Error("system prompt boom");
    };

    const turnEnds: Array<{ reason?: string }> = [];
    hooks.on(HOOKS.TURN_END, (p: { reason?: string }) => {
      turnEnds.push({ reason: p.reason });
    });

    await expect(agent.run("Hi")).rejects.toThrow("system prompt boom");
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]!.reason).toBe("error");
  });
});
