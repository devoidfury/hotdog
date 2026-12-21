// Driver-level pins for the run loop: what the DRIVER owns -- the iteration
// cap + wrap-up, the empty-completion budget (emptyStreak), the cancellation
// race at the PROVIDER_ERROR retry point, and the turnEnded latch. Step
// internals (#prepareIteration, #performLlmCall, #handleLlmResponse) are
// pinned by their own suites; this file asserts only at the driver boundary.

import { describe, it, expect } from "bun:test";
import { HOOKS } from "@core/hooks.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { AgentError, LlmError } from "@core/error.ts";
import type { Message } from "@core/context/message.ts";
import { buildStreamResponse, createFixture, MockLLMClient, MockTool, simpleTool } from "../helpers.ts";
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
  it("awaits first-message hooks before the live user echo", async () => {
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hookStarted = new Promise<void>((resolve) => { started = resolve; });
    const { agent, hooks } = createFixture({
      sink: {
        emit(event) {
          if (event.type === OUTPUT_EVENT.USER_MESSAGE) events.push("user");
        },
      },
    });
    let markerSeen = false;
    hooks.on(HOOKS.CONTEXT_MESSAGE, async () => {
      if (markerSeen) return;
      markerSeen = true;
      started();
      await gate;
      events.push("marker");
    });
    const running = agent.run("go");
    await hookStarted;
    expect(events).not.toContain("user");
    release();
    await running;
    expect(events).toEqual(["marker", "user"]);
  });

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

  it("a cancel landing in the provider:request hook never issues a request", async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: "must not be produced", usage: { total_tokens: 5 } }),
      ],
    });
    const { agent } = createFixture({ mockLLM });
    agent.hooks.on(HOOKS.PROVIDER_REQUEST, () => {
      agent.cancel();
    });

    await expect(agent.run("hi")).rejects.toThrow(/cancelled/i);
    expect(mockLLM.callCount).toBe(0);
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

  it("a host abort mid-call is not reported as a user cancel", async () => {
    const ac = new AbortController();
    let callStarted: () => void = () => {};
    const started = new Promise<void>((r) => { callStarted = r; });
    const client = {
      markerMangler: null,
      chatStreamCancellable(
        _messages: unknown[],
        _modelConfig: unknown,
        _toolDefs: unknown[],
        cancelSignal: AbortSignal | null | undefined,
      ): AsyncGenerator<Record<string, unknown>> {
        return (async function* () {
          callStarted();
          await new Promise<void>((resolve) => {
            if (cancelSignal?.aborted) resolve();
            else cancelSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("Aborted");
        })();
      },
    };
    const { agent, hooks } = createFixture({
      mockLLM: client as unknown as MockLLMClient,
      abortSignal: ac.signal,
    });

    const turnEnds: Array<{ reason?: string; cancelled?: boolean }> = [];
    hooks.on(HOOKS.TURN_END, (p: { reason?: string; cancelled?: boolean }) => {
      turnEnds.push({ reason: p.reason, cancelled: p.cancelled });
    });

    const runPromise = agent.run("Abort me");
    await started;
    ac.abort();

    await expect(runPromise).rejects.toThrow(/abort|cancel/i);
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]!.reason).toBe("error");
    expect(turnEnds[0]!.cancelled).toBe(false);
    expect(agent.cancelled).toBe(false);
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

  // ── Steering drain (driver-owned #drainSteering) ─────────────────────────
  // The steering queue is drained by the DRIVER at the top of each loop
  // iteration (and inside #wrapUpAfterCap, after its harness notice append),
  // never by the step. A steer pushed mid-tool-call parks until the NEXT
  // iteration's drain, so it lands after the tool result -- never wedged
  // between an assistant(tool_calls) message and its results.

  it("a steer pushed inside a tool parks until the NEXT iteration's drain, after the tool result", async () => {
    const steerer = new MockTool({
      name: "steerer",
      execute: async (_input, ctx) => {
        const agent = (ctx as { get: (k: string) => unknown }).get("agent") as {
          steer: (content: string) => void;
        };
        agent.steer("mid-tool steer");
        return "steered";
      },
    });
    const client = new ScriptedLLMClient([
      toolCallSeq("steerer", "call_1"),
      okSeq("reply"),
    ]);
    const { agent, toolRegistry } = createFixture({
      mockLLM: client as unknown as MockLLMClient,
    });
    toolRegistry.register("steerer", steerer);

    const result = await agent.run("Start");

    expect(expectCompletion(result).content).toBe("reply");
    expect(client.callCount).toBe(2);

    // The SECOND request (iteration 2) must show the steer immediately after
    // the tool result: the drain ran after the result was appended, never
    // between assistant(tool_calls) and its results.
    const req = client.lastMessages as Message[];
    const roles = req.map((m) => m.role);
    const toolIdx = roles.lastIndexOf("tool");
    expect(toolIdx).toBeGreaterThanOrEqual(0);
    expect(roles[toolIdx + 1]).toBe("user");
    expect(req[toolIdx + 1]!.content as string).toBe("mid-tool steer");

    // Same order in the final context: assistant(tool_calls) -> tool result ->
    // steering user message -> assistant reply.
    const all = agent.context.log.getAll();
    const allRoles = all.map((m) => m.role);
    const assistantIdx = allRoles.indexOf("assistant");
    expect(allRoles[assistantIdx + 1]).toBe("tool");
    expect(allRoles[assistantIdx + 2]).toBe("user");
    expect(all[assistantIdx + 2]!.content as string).toBe("mid-tool steer");
  });

  it("the wrap-up drain lands steering after its harness notice, before the summary call", async () => {
    const steerer = new MockTool({
      name: "steerer",
      execute: async (_input, ctx) => {
        const agent = (ctx as { get: (k: string) => unknown }).get("agent") as {
          steer: (content: string) => void;
        };
        agent.steer("steer at cap");
        return "steered";
      },
    });
    const client = new ScriptedLLMClient([
      toolCallSeq("steerer", "call_1"),
      okSeq("wrap summary"),
    ]);
    const { agent, toolRegistry } = createFixture({
      mockLLM: client as unknown as MockLLMClient,
      maxIterations: 1,
    });
    toolRegistry.register("steerer", steerer);

    const result = await agent.run("Use the tool");

    expect(expectCompletion(result).content).toBe("wrap summary");
    expect(client.callCount).toBe(2); // iteration + one wrap-up call

    // The wrap-up request must carry the harness cap notice FIRST, then the
    // drained steer -- the drain happens after the notice append.
    const req = client.lastMessages as Message[];
    const roles = req.map((m) => m.role);
    const noticeIdx = roles.lastIndexOf("harness");
    expect(noticeIdx).toBeGreaterThanOrEqual(0);
    expect(roles[noticeIdx + 1]).toBe("user");
    expect(req[noticeIdx + 1]!.content as string).toBe("steer at cap");
  });

  // ── Turn lifecycle recording (TurnRecorder seam) ─────────────────────────
  // One turn_start per iteration -- including the wrap-up iteration's
  // prepare -- and one turn_end per exit path, in strict start-before-end
  // order. The open-turn durability protocol (session-log) reads these:
  // turn_started on the first iteration (fsynced before the first LLM call),
  // turn_end when the turn stops. The seam must preserve this exact sequence.

  it("records one turn_start per iteration (incl. the wrap-up) and one turn_end per exit", async () => {
    const tool = simpleTool("looper", "looped");
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq("looper", "call_1"),
        toolCallSeq("looper", "call_2"),
        toolCallSeq("looper", "call_3"),
        buildStreamResponse({ content: "wrap summary", usage: { total_tokens: 40 } }),
      ],
    });
    const { agent, toolRegistry, hooks } = createFixture({ mockLLM, maxIterations: 3 });
    toolRegistry.register("looper", tool);

    const events: Array<{ type: string; index?: number; stopped?: boolean; reason?: string }> = [];
    hooks.on(HOOKS.TURN_START, (d: { turnIndex: number }) => {
      events.push({ type: "start", index: d.turnIndex });
    });
    hooks.on(HOOKS.TURN_END, (d: { turnIndex: number; stopped: boolean; reason?: string }) => {
      events.push({ type: "end", index: d.turnIndex, stopped: d.stopped, reason: d.reason });
    });

    const result = await agent.run("Loop");

    expect(expectCompletion(result).content).toBe("wrap summary");
    expect(mockLLM.callCount).toBe(4);
    // start(i) fires before the iteration's LLM call; end(i) closes it. The
    // wrap-up iteration starts (turnIndex 4) before its summary call; the
    // capped turn_end still carries the final iteration index (3).
    expect(events).toEqual([
      { type: "start", index: 1 },
      { type: "end", index: 1, stopped: false, reason: "continue" },
      { type: "start", index: 2 },
      { type: "end", index: 2, stopped: false, reason: "continue" },
      { type: "start", index: 3 },
      { type: "end", index: 3, stopped: false, reason: "continue" },
      { type: "start", index: 4 },
      { type: "end", index: 3, stopped: true, reason: "max_iterations" },
    ]);
  });
});
