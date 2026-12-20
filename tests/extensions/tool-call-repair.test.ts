import { describe, it, expect } from "bun:test";
import { repairCallsInText } from "@extensions/tool-call-repair/grammar.ts";
import { create as createRepairExtension, stripCorruptToolCalls } from "@extensions/tool-call-repair/index.ts";
import { HookSystem, HOOKS } from "@core/hooks.ts";
import { createConfigStore } from "@core/config/store.ts";
import { Message } from "@core/context/message.ts";
import { createFixture, MockLLMClient, buildStreamResponse, simpleTool } from "../helpers.ts";
import { expectCompletion } from "../test-helpers.ts";
import { toolContentText } from "@utils/tool-content.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { logger } from "@utils/logger.ts";
import type { StreamResult } from "@core/llm-client/stream-processor.ts";

// ── Token builders ───────────────────────────────────────────────────────────
// Same construction discipline as grammar.ts: a literal special token in
// this file's bytes can re-trigger the backend bug under test.

const LT = "<";
const GT = ">";
const T = (name: string): string => `${LT}|${name}|`;

/** Assemble a chatml-embedded XML-style call block (antml-ish): bare tags,
 name attaches inside the head with "=". */
function xmlBlock(
  fn: string,
  params: Array<[string, string]>,
  opts: { closeFunc?: boolean; closeCall?: boolean; paramOpen?: string } = {},
): string {
  const { closeFunc = true, closeCall = true, paramOpen = "parameter" } = opts;
  let s = LT + "tool-call" + GT + "\n";
  s += `${LT}function=${fn}${GT}\n`;
  for (const [name, value] of params) {
    s += `${LT}${paramOpen}=${name}${GT}\n${value}\n${LT}/parameter${GT}\n`;
  }
  if (closeFunc) s += `${LT}/function${GT}\n`;
  if (closeCall) s += LT + "/tool-call" + GT;
  return s;
}

/** Assemble a Hermes-format call block. */
function hermes(
  fn: string,
  params: Array<[string, string]>,
  opts: { closeFunc?: boolean; closeCall?: boolean; funcTag?: string } = {},
): string {
  const { closeFunc = true, closeCall = true, funcTag = "function" } = opts;
  let s = T("tool_call") + GT + "\n";
  s += `${T(funcTag)}${GT}=${fn}${GT}\n`;
  for (const [name, value] of params) {
    s += `${T("parameter")}${GT}=${name}${GT}\n${value}\n${T("/parameter")}${GT}\n`;
  }
  if (closeFunc) s += `${T("/" + funcTag)}${GT}\n`;
  if (closeCall) s += T("/tool_call") + GT;
  return s;
}

function mockCore(config: Record<string, unknown> = {}) {
  return {
    hooks: new HookSystem(),
    config,
    resolved: {},
    toolRegistry: { getAll: () => [], register: () => {}, has: () => false, remove: () => {} },
    extensions: { get: () => undefined },
  } as any;
}

function streamResult(opts: { fullText?: string; fullReasoning?: string } = {}) {
  const r: {
    fullText: string;
    fullReasoning: string | null;
    finalToolCalls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> | null;
    usage: null;
    finishReason: string | null;
  } = {
    fullText: opts.fullText ?? "",
    fullReasoning: opts.fullReasoning ?? null,
    finalToolCalls: null,
    usage: null,
    finishReason: "stop",
  };
  return r;
}

function fakeAgent(opts: { iterationCount?: number; maxIterations?: number; cancelled?: boolean } = {}) {
  return {
    sessionId: "test-session",
    cancelled: opts.cancelled ?? false,
    iterationCount: opts.iterationCount ?? 1,
    maxIterations: opts.maxIterations ?? 10,
  } as any;
}

function loadExtension(config: Record<string, unknown> = {}) {
  const core = mockCore({ toolCallRepair: { enabled: true, maxRepairsPerTurn: 2, ...config } });
  const ext = createRepairExtension(core);
  return ((ext.hooks as any) ?? {})[HOOKS.PROVIDER_RESPONSE] as (p: any) => unknown;
}

// ── grammar.ts ───────────────────────────────────────────────────────────────

describe("repairCallsInText", () => {
  it("repairs a well-formed trailing call after prose", () => {
    const text = "Let me read that.\n" + hermes("read", [["path", "src/a.ts"]]);
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(r.text).toBe("Let me read that.");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.type).toBe("function");
    expect(r.calls[0]!.id.startsWith("call_")).toBe(true);
    expect(r.calls[0]!.function.name).toBe("read");
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ path: "src/a.ts" });
  });

  it("keeps multi-line values and strips Hermes newline wrapping", () => {
    const body = "line1\nline2";
    const text = hermes("edit", [["content", body]]);
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ content: body });
  });

  it("coerces plain numbers and booleans", () => {
    const text = hermes("read", [["path", "x"], ["limit", "50"], ["raw", "false"]]);
    const r = repairCallsInText(text);
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ path: "x", limit: 50, raw: false });
  });

  it("keeps id-like numeric strings intact", () => {
    const args: Array<[string, string]> = [
      ["zip", "0123"], // leading zero
      ["snowflake", "9007199254740993"], // beyond 2^53, Number() would round
      ["neg", "-0"],
      ["decimal", "1.50"], // trailing zero is data
    ];
    const r = repairCallsInText(hermes("fetch", args));
    expect(r.repaired).toBe(true);
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({
      zip: "0123",
      snowflake: "9007199254740993",
      neg: "-0",
      decimal: "1.50",
    });
  });

  it("repairs a truncated block missing its closes", () => {
    const text = hermes("bash", [["command", "ls"]], { closeFunc: false, closeCall: false });
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ command: "ls" });
  });

  it("parses multiple calls in one wrapper", () => {
    const one = hermes("read", [["path", "a"]], { closeCall: false });
    const two = hermes("grep", [["pattern", "b"]], { closeFunc: false });
    // Splice: first block minus its close + second block's func region + close.
    const text = one + two;
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(r.calls).toHaveLength(2);
    expect(r.calls.map((c) => c.function.name)).toEqual(["read", "grep"]);
    expect(r.calls[0]!.id).not.toBe(r.calls[1]!.id);
  });

  it("repairs when a call token lands mid-sentence", () => {
    const text = "Working on it " + T("tool_call") + GT + "\n" +
      `${T("function")}${GT}=bash${GT}\n${T("parameter")}${GT}=command${GT}\necho hi\n${T("/parameter")}${GT}\n${T("/function")}${GT}`;
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(r.text).toBe("Working on it");
  });

  it("tolerates trailing junk: fences, commas, whitespace", () => {
    const text = hermes("bash", [["command", "ls"]]) + "\n```\n,  \n";
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
  });

  it("fails closed when prose follows the block", () => {
    const text = hermes("bash", [["command", "ls"]]) + "\nand then we ship it";
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(false);
    expect(r.text).toBe(text);
  });

  it("fails closed on an unterminated parameter", () => {
    const text =
      T("tool_call") + GT + "\n" +
      `${T("function")}${GT}=bash${GT}\n${T("parameter")}${GT}=command${GT}\nls -la\n${T("/function")}${GT}`;
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(false);
  });

  it("ignores text without any call token", () => {
    const r = repairCallsInText("just an ordinary answer <b>not markup</b>");
    expect(r.repaired).toBe(false);
  });

  it("strips a leaked think token glued to the front of the body", () => {
    const text = T("think") + GT + " hmm\n" + hermes("read", [["path", "x"]]);
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(true);
    expect(r.text).toBe("hmm");
  });

  it("fails closed on a bare call open with no function block", () => {
    const text = "done " + T("tool_call") + GT;
    const r = repairCallsInText(text);
    expect(r.repaired).toBe(false);
  });

  it("fails closed when a truncated block is followed by another block", () => {
    // First block missing both closes must not swallow the second block's
    // parameters into the first call.
    const one = hermes("read", [["path", "a"]], { closeFunc: false, closeCall: false });
    const two = hermes("grep", [["pattern", "b"]]);
    const r = repairCallsInText(one + two);
    expect(r.repaired).toBe(false);
  });

  it("repairs a chatml XML-style block", () => {
    const r = repairCallsInText(xmlBlock("bash", [["command", "ls -alh ./"]]));
    expect(r.repaired).toBe(true);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]!.function.name).toBe("bash");
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ command: "ls -alh ./", });
  });

  it("repairs an XML-style block glued to prose with no newlines", () => {
    const r = repairCallsInText("Sure, running it." + xmlBlock("bash", [["command", "ls"]]));
    expect(r.repaired).toBe(true);
    expect(r.text).toBe("Sure, running it.");
  });

  it("repairs an XML-style block with the call close omitted", () => {
    const r = repairCallsInText("note" + xmlBlock("bash", [["command", "ls"]], { closeCall: false }));
    expect(r.repaired).toBe(true);
    expect(JSON.parse(r.calls[0]!.function.arguments)).toEqual({ command: "ls" });
  });

  it("repairs a half-piped block (bar dropped from one head)", () => {
    // antml tags with a stray Hermes bar: name still inside the head.
    const block =
      LT + "|tool-call" + GT + "\n" +
      LT + "function=bash|" + GT + "\n" +
      LT + "param=command" + GT + "\nls\n" + LT + "/param" + GT + "\n" +
      LT + "/function" + GT;
    const r = repairCallsInText(block);
    expect(r.repaired).toBe(true);
    expect(r.calls[0]!.function.name).toBe("bash");
  });
});

// ── index.ts hook ────────────────────────────────────────────────────────────

describe("tool-call-repair extension", () => {
  it("repairs a call leaked into content and flips the response", () => {
    const hook = loadExtension();
    const response = streamResult({ fullText: "Ok." + hermes("read", [["path", "f"]]) });
    hook!({ response, modelConfig: {}, agent: fakeAgent() });
    expect(response.finalToolCalls).toHaveLength(1);
    expect(response.fullText).toBe("Ok.");
    expect(response.finishReason).toBe("tool_calls");
  });

  it("repairs a call leaked into reasoning when content is empty", () => {
    const hook = loadExtension();
    const response = streamResult({ fullReasoning: hermes("bash", [["command", "ls"]]) });
    hook!({ response, modelConfig: {}, agent: fakeAgent() });
    expect(response.finalToolCalls).toHaveLength(1);
    expect(response.fullReasoning).toBe("");
  });

  it("leaves structured tool calls untouched", () => {
    const hook = loadExtension();
    const response = streamResult({ fullText: "x" });
    response.finalToolCalls = [
      { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
    ];
    hook!({ response, modelConfig: {}, agent: fakeAgent() });
    expect(response.finalToolCalls).toHaveLength(1);
    expect(response.finalToolCalls![0]!.id).toBe("call_1");
  });

  it("respects the per-turn repair budget", () => {
    const hook = loadExtension({ maxRepairsPerTurn: 2 });
    const mk = () => streamResult({ fullText: hermes("read", [["path", "f"]]) });
    const r1 = mk(); const r2 = mk(); const r3 = mk();
    hook!({ response: r1, modelConfig: {}, agent: fakeAgent({ iterationCount: 1 }) });
    hook!({ response: r2, modelConfig: {}, agent: fakeAgent({ iterationCount: 2 }) });
    hook!({ response: r3, modelConfig: {}, agent: fakeAgent({ iterationCount: 3 }) });
    expect(r1.finalToolCalls).toHaveLength(1);
    expect(r2.finalToolCalls).toHaveLength(1);
    expect(r3.finalToolCalls).toBeNull();
  });

  it("resets the budget on the next user turn", () => {
    const hook = loadExtension({ maxRepairsPerTurn: 1 });
    const mk = () => streamResult({ fullText: hermes("read", [["path", "f"]]) });
    const r1 = mk(); const r2 = mk();
    hook!({ response: r1, modelConfig: {}, agent: fakeAgent({ iterationCount: 1 }) });
    hook!({ response: r2, modelConfig: {}, agent: fakeAgent({ iterationCount: 1 }) });
    expect(r1.finalToolCalls).toHaveLength(1);
    expect(r2.finalToolCalls).toHaveLength(1);
  });

  it("never repairs on the final iteration", () => {
    const hook = loadExtension();
    const response = streamResult({ fullText: hermes("read", [["path", "f"]]) });
    hook!({ response, modelConfig: {}, agent: fakeAgent({ iterationCount: 10, maxIterations: 10 }) });
    expect(response.finalToolCalls).toBeNull();
  });

  it("registers no hooks when disabled", () => {
    const core = mockCore({ toolCallRepair: { enabled: false, maxRepairsPerTurn: 2 } });
    const ext = createRepairExtension(core);
    expect(Object.keys((ext.hooks as any) ?? {})).toHaveLength(0);
  });

  it("skips a cancelled agent", () => {
    const hook = loadExtension();
    const response = streamResult({ fullText: hermes("read", [["path", "f"]]) });
    hook!({ response, modelConfig: {}, agent: fakeAgent({ cancelled: true }) });
    expect(response.finalToolCalls).toBeNull();
  });

  it("returns the repaired response as the pipeline result", () => {
    const hook = loadExtension();
    const response = streamResult({ fullText: hermes("read", [["path", "f"]]) });
    const ret = hook!({ response, modelConfig: {}, agent: fakeAgent() });
    expect(ret).toEqual({ response });
  });

  it("emits a chat-visible SYSTEM_MESSAGE on repair", () => {
    const hook = loadExtension();
    const events: Array<{ type: number; content: string }> = [];
    const agent = {
      ...fakeAgent(),
      sink: { emit: (e: { type: number; content: string }) => events.push(e) },
    };
    const response = streamResult({ fullText: hermes("read", [["path", "f"]]) });
    hook!({ response, modelConfig: {}, agent });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe(OUTPUT_EVENT.SYSTEM_MESSAGE);
    expect(events[0]!.content).toContain("read");
  });

  it("emits a SYSTEM_MESSAGE when the per-turn budget is reached", () => {
    const hook = loadExtension({ maxRepairsPerTurn: 1 });
    const events: Array<{ type: number; content: string }> = [];
    const agent = {
      ...fakeAgent(),
      sink: { emit: (e: { type: number; content: string }) => events.push(e) },
    };
    const first = streamResult({ fullText: hermes("read", [["path", "a"]]) });
    const second = streamResult({ fullText: hermes("read", [["path", "b"]]) });
    hook!({ response: first, modelConfig: {}, agent });
    hook!({ response: second, modelConfig: {}, agent: { ...agent, iterationCount: 2 } });
    // First call repairs (one notice); second hits the budget (one notice).
    expect(events).toHaveLength(2);
    expect(events[0]!.content).toContain("Repaired");
    expect(events[1]!.content).toContain("budget");
    expect(second.finalToolCalls).toBeNull();
  });

  it("unlimited budget (-1) repairs past the second call", () => {
    const hook = loadExtension({ maxRepairsPerTurn: -1 });
    const mk = () => streamResult({ fullText: hermes("read", [["path", "f"]]) });
    const results = [mk(), mk(), mk(), mk()];
    results.forEach((r, i) =>
      hook!({ response: r, modelConfig: {}, agent: fakeAgent({ iterationCount: i + 1 }) }),
    );
    for (const r of results) expect(r.finalToolCalls).toHaveLength(1);
  });
});

// ── Length-stop refusal (policy: WHEN to refuse; core owns the mechanism) ───

describe("length-stop refusal", () => {
  const truncatedCalls = () => [
    // Args cut off mid-JSON, exactly what a length-truncated stream yields.
    { id: "call_1", type: "function", function: { name: "read", arguments: '{"path": "/tmp/trun' } },
  ];

  function lengthStoppedResponse() {
    const response = streamResult();
    response.finalToolCalls = truncatedCalls();
    return response;
  }

  for (const finishReason of ["length", "max_tokens"]) {
    it(`refuses every call when finish_reason is ${finishReason}; truncated args are sanitized`, () => {
      const hook = loadExtension();
      const response = lengthStoppedResponse();
      response.finishReason = finishReason;
      const patch = hook!({ response, modelConfig: {}, agent: fakeAgent() }) as {
        refuseToolCalls?: { reason: string; trailingNotice?: string };
      };
      expect(patch?.refuseToolCalls?.reason).toContain("NOT executed");
      expect(patch?.refuseToolCalls?.reason).toContain("Re-issue");
      expect(patch?.refuseToolCalls?.trailingNotice).toContain("truncated");
      // The pair persists (core refuses it), so the truncated args must be
      // replaced with "{}" -- strict gateways 400 on replaying them verbatim.
      expect(response.finalToolCalls).toHaveLength(1);
      expect(response.finalToolCalls![0]!.function.arguments).toBe("{}");
    });
  }

  it("sanitizes only the corrupt calls; valid arguments stay verbatim", () => {
    const hook = loadExtension();
    const response = lengthStoppedResponse();
    response.finishReason = "length";
    response.finalToolCalls = [
      { id: "call_1", type: "function", function: { name: "read", arguments: '{"path": "/tmp/trun' } },
      { id: "call_2", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
    ];
    const patch = hook!({ response, modelConfig: {}, agent: fakeAgent() }) as {
      refuseToolCalls?: unknown;
    };
    expect(patch?.refuseToolCalls).toBeDefined();
    expect(response.finalToolCalls![0]!.function.arguments).toBe("{}");
    expect(response.finalToolCalls![1]!.function.arguments).toBe('{"path":"a.ts"}');
  });

  it("does not refuse a complete tool-call round", () => {
    const hook = loadExtension();
    const response = lengthStoppedResponse();
    response.finalToolCalls = [
      { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"f"}' } },
    ];
    response.finishReason = "tool_calls";
    expect(hook!({ response, modelConfig: {}, agent: fakeAgent() })).toBeUndefined();
  });

  it("does not refuse an empty completion (that nudge is core's)", () => {
    const hook = loadExtension();
    const response = streamResult();
    response.finishReason = "length";
    expect(hook!({ response, modelConfig: {}, agent: fakeAgent() })).toBeUndefined();
  });

  it("skips a cancelled run", () => {
    const hook = loadExtension();
    const response = lengthStoppedResponse();
    response.finishReason = "length";
    expect(
      hook!({ response, modelConfig: {}, agent: fakeAgent({ cancelled: true }) }),
    ).toBeUndefined();
  });
});

// ── Agent loop integration ──────────────────────────────────────────────────
// The hook above is exercised through the REAL Agent, as loaded by the
// extension loader: handler on the agent's hooks, repaired calls executed,
// loop continued.

function attachRepair(hooks: HookSystem, config: Record<string, unknown> = {}) {
  const core = mockCore({ toolCallRepair: { enabled: true, maxRepairsPerTurn: 2, ...config } });
  const ext = createRepairExtension(core);
  const handler = (ext.hooks as any)![HOOKS.PROVIDER_RESPONSE];
  hooks.on(HOOKS.PROVIDER_RESPONSE, handler, "tool-call-repair");
}

describe("tool-call-repair in the agent loop", () => {
  it("repaired call executes and the loop continues", async () => {
    const leaked = "Let me check that.\n" + hermes("read", [["path", "f.txt"]]);
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: leaked }),
        buildStreamResponse({ content: "It's fine." }),
      ],
    });
    const sinkEvents: Array<{ type: number; content?: string }> = [];
    const { agent, toolRegistry, hooks } = createFixture({
      mockLLM,
      sink: { emit: (e) => sinkEvents.push(e as unknown as { type: number; content?: string }) },
    });
    toolRegistry.register("read", simpleTool("read", "file body"));
    attachRepair(hooks);

    const completion = expectCompletion(await agent.run("check f.txt"));

    expect(completion.content).toBe("It's fine.");
    expect(mockLLM.callCount).toBe(2); // loop continued after the repaired call

    const log = agent.context.log.getAll();
    const assistant = log.find((m) => m.role === "assistant");
    expect(assistant).toBeTruthy();
    // Leaked markup stripped from the visible text, forged call attached.
    expect(assistant!.toolCalls).toHaveLength(1);
    expect(assistant!.toolCalls![0]!.function.name).toBe("read");
    expect(JSON.parse(assistant!.toolCalls![0]!.function.arguments)).toEqual({ path: "f.txt" });
    expect(toolContentText(assistant!.content)).not.toContain("|");

    const toolMsg = log.find((m) => m.role === "tool");
    expect(toolMsg).toBeTruthy();
    expect(toolContentText(toolMsg!.content)).toContain("file body");

    // The repair is announced to the session log as a system message.
    const sys = sinkEvents.find((e) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE);
    expect(sys).toBeTruthy();
    expect(sys!.content).toContain("read");
  });

  it("uses a response replaced via the pipeline return", async () => {
    // Covers the agent.ts replacement branch: the handler returns a NEW
    // response object instead of mutating the streamed one.
    const mockLLM = new MockLLMClient({
      responseSequences: [buildStreamResponse({ content: "original text" })],
    });
    const { agent, hooks } = createFixture({ mockLLM });
    hooks.on(HOOKS.PROVIDER_RESPONSE, (data) => {
      const d = data as { response: StreamResult };
      return { response: { ...d.response, fullText: "replaced text" } };
    });

    const completion = expectCompletion(await agent.run("hi"));
    expect(completion.content).toBe("replaced text");
  });

  it("without the extension, the leaked markup ends the turn", async () => {
    const leaked = "Let me check that.\n" + hermes("read", [["path", "f.txt"]]);
    const mockLLM = new MockLLMClient({
      responseSequences: [buildStreamResponse({ content: leaked })],
    });
    const { agent } = createFixture({ mockLLM });

    const completion = expectCompletion(await agent.run("check f.txt"));
    expect(mockLLM.callCount).toBe(1); // no repair, no tool call, loop stopped
    expect(completion.content).toContain("|"); // raw markup stranded in the turn
  });

  // The length-stop refusal, end to end: the policy here, the mechanism in core
  // (tests/core/core-agent.test.ts "refused tool-call mechanism").
  describe("length-stop refusal in the agent loop", () => {
    const truncatedSeq = (id: string, finishReason: string) =>
      buildStreamResponse({
        // Args cut off mid-JSON, exactly what a length-truncated stream yields.
        toolCalls: [{ index: 0, name: "worker", arguments: '{"path": "/tmp/trun', id }],
        finishReason,
        usage: { total_tokens: 5 },
      });

    for (const finishReason of ["length", "max_tokens"]) {
      it(`fails all tool calls without executing when finish_reason is ${finishReason}`, async () => {
        const tool = simpleTool("worker", "should not run");
        const mockLLM = new MockLLMClient({
          responseSequences: [
            truncatedSeq("call_1", finishReason),
            buildStreamResponse({ content: "Re-issued cleanly.", usage: { total_tokens: 5 } }),
          ],
        });
        const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
        attachRepair(hooks);
        toolRegistry.register("worker", tool);

        const result = await agent.run("Do work");

        expect(expectCompletion(result).content).toBe("Re-issued cleanly.");
        expect(tool.executeCount).toBe(0);

        // Wire validity: the assistant tool_call still gets a result, carrying the re-issue instruction.
        const toolMsgs = agent.context.log.getAll().filter((m) => m.role === "tool");
        expect(toolMsgs).toHaveLength(1);
        expect(toolMsgs[0]!.toolCallId).toBe("call_1");
        expect(toolContentText(toolMsgs[0]!.content)).toContain("NOT executed");
        expect(toolContentText(toolMsgs[0]!.content)).toContain("Re-issue");

        // The persisted harness notice breaks the assistant-tail collapse.
        const harnessMsgs = agent.context.log.getAll().filter((m) => m.role === "harness");
        expect(harnessMsgs).toHaveLength(1);
        const noticeParts = harnessMsgs[0]!.content as Array<Record<string, unknown>>;
        expect(String(noticeParts[0]!.text)).toContain("truncated");
      });
    }

    it("without the extension, a truncated call is not rescued", async () => {
      // Strict-mode stance: disabling tool-call-repair means no refusal --
      // the call reaches the executor as-is and dies on schema validation with
      // a generic parameter error, and no re-issue notice breaks the tail.
      const tool = simpleTool("worker", "should not run");
      const mockLLM = new MockLLMClient({
        responseSequences: [
          truncatedSeq("call_1", "length"),
          buildStreamResponse({ content: "Done.", usage: { total_tokens: 5 } }),
        ],
      });
      const { agent, toolRegistry } = createFixture({ mockLLM });
      toolRegistry.register("worker", tool);

      await agent.run("Do work");

      expect(tool.executeCount).toBe(0);
      const toolMsgs = agent.context.log.getAll().filter((m) => m.role === "tool");
      expect(toolMsgs).toHaveLength(1);
      expect(toolContentText(toolMsgs[0]!.content)).toContain("Parameter validation error");
      expect(agent.context.log.getAll().filter((m) => m.role === "harness")).toHaveLength(0);
    });
  });
});

// ── PROVIDER_ERROR: bricked-history recovery ────────────────────────────────

const PARSE_ERROR_MSG =
  'HTTP 500: {"error":{"code":500,"message":"Failed to parse tool call arguments as JSON: ' +
  '[json.exception.parse_error.101] parse error at line 1, column 130: syntax error while parsing value ' +
  '- invalid string: missing closing quote; last read: \'\\"cd /workspace; bun test 2>&1 | tail -\'"}}';

// ai365-style gateway: same root cause (stored truncated args), different phrasing.
const GATEWAY_PARSE_ERROR_MSG =
  'HTTP 400 (body: {"error":{"message":"tool arguments are not valid JSON: ' +
  'JSON parse error: unterminated string","type":"invalid_request_error","code":"invalid_messages"}})';

const corruptCall = (id: string) => ({
  id,
  type: "function",
  function: { name: "bash", arguments: '{"command": "cd /workspace; bun test 2>&1 | tail -' },
});
const validCall = (id: string) => ({
  id,
  type: "function",
  function: { name: "read", arguments: '{"path": "a.ts"}' },
});

describe("stripCorruptToolCalls", () => {
  it("drops corrupt calls and keeps valid calls in the same message", () => {
    const msg = new Message({ role: "assistant", toolCalls: [validCall("ok"), corruptCall("bad")] });
    const { corruptIds, droppedCalls, kept } = stripCorruptToolCalls([msg]);
    expect(droppedCalls).toBe(1);
    expect(corruptIds.has("bad")).toBe(true);
    expect(msg.toolCalls).toHaveLength(1);
    expect(msg.toolCalls![0]!.id).toBe("ok");
    expect(kept).toHaveLength(1);
  });

  it("nulls toolCalls when every call in a message is corrupt", () => {
    const msg = new Message({ role: "assistant", toolCalls: [corruptCall("b1"), corruptCall("b2")] });
    const { droppedCalls } = stripCorruptToolCalls([msg]);
    expect(droppedCalls).toBe(2);
    expect(msg.toolCalls).toBeNull();
  });

  it("prunes orphaned tool results pointing at dropped calls", () => {
    const bad = new Message({ role: "assistant", toolCalls: [corruptCall("bad")] });
    const orphan = new Message({ role: "tool", toolCallId: "bad", content: "stale" });
    const okResult = new Message({ role: "tool", toolCallId: "ok", content: "fine" });
    const { kept } = stripCorruptToolCalls([bad, orphan, okResult]);
    expect(kept).toHaveLength(2);
    expect(kept).not.toContain(orphan);
  });

  it("treats empty or blank arguments as valid no-arg calls", () => {
    const msg = new Message({
      role: "assistant",
      toolCalls: [
        { id: "e", type: "function", function: { name: "t", arguments: "" } },
        { id: "b", type: "function", function: { name: "t", arguments: "  " } },
      ],
    });
    const { droppedCalls, corruptIds } = stripCorruptToolCalls([msg]);
    expect(droppedCalls).toBe(0);
    expect(corruptIds.size).toBe(0);
    expect(msg.toolCalls).toHaveLength(2);
  });

  it("drops calls whose arguments parse but are not an object (null, number, array)", () => {
    const msg = new Message({
      role: "assistant",
      toolCalls: [
        { id: "n", type: "function", function: { name: "t", arguments: "null" } },
        { id: "num", type: "function", function: { name: "t", arguments: "5" } },
        { id: "arr", type: "function", function: { name: "t", arguments: "[1,2]" } },
        validCall("ok"),
      ],
    });
    const { droppedCalls, corruptIds, kept } = stripCorruptToolCalls([msg]);
    expect(droppedCalls).toBe(3);
    expect(corruptIds.has("n")).toBe(true);
    expect(corruptIds.has("num")).toBe(true);
    expect(corruptIds.has("arr")).toBe(true);
    expect(msg.toolCalls).toHaveLength(1);
    expect(msg.toolCalls![0]!.id).toBe("ok");
    expect(kept).toHaveLength(1);
  });

  it("returns the same list untouched when nothing is corrupt", () => {
    const user = new Message({ role: "user", content: "hi" });
    const asst = new Message({ role: "assistant", toolCalls: [validCall("ok")] });
    const { kept, droppedCalls } = stripCorruptToolCalls([user, asst]);
    expect(droppedCalls).toBe(0);
    expect(kept).toHaveLength(2);
  });
});

function loadErrorHook(config: Record<string, unknown> = {}) {
  const core = mockCore({ toolCallRepair: { enabled: true, maxRepairsPerTurn: 2, ...config } });
  const ext = createRepairExtension(core);
  return ((ext.hooks as any) ?? {})[HOOKS.PROVIDER_ERROR] as (p: any) => unknown;
}

function fakeHistoryAgent(messages: Message[]) {
  const replaced: Message[][] = [];
  const events: Array<{ type: number; content: string }> = [];
  const agent = {
    sessionId: "s",
    cancelled: false,
    getMessages: () => messages,
    replaceContext: (m: Message[]) => replaced.push(m),
    sink: { emit: (e: { type: number; content: string }) => events.push(e) },
  } as any;
  return { agent, replaced, events };
}

describe("PROVIDER_ERROR handler", () => {
  it("ignores an unrelated error", () => {
    const hook = loadErrorHook();
    const { agent, replaced } = fakeHistoryAgent([
      new Message({ role: "assistant", toolCalls: [corruptCall("bad")] }),
    ]);
    const payload = {
      error: new Error("Connection refused"),
      params: { messages: [], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toBeUndefined();
    expect(payload.retry).toBe(false);
    expect(replaced).toHaveLength(0);
  });

  it("does not retry when the history holds no corrupt calls", () => {
    const hook = loadErrorHook();
    const { agent, replaced } = fakeHistoryAgent([
      new Message({ role: "assistant", toolCalls: [validCall("ok")] }),
    ]);
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: { messages: [], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toBeUndefined();
    expect(replaced).toHaveLength(0);
  });

  it("skips a cancelled agent", () => {
    const hook = loadErrorHook();
    const { agent } = fakeHistoryAgent([
      new Message({ role: "assistant", toolCalls: [corruptCall("bad")] }),
    ]);
    agent.cancelled = true;
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: { messages: [], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toBeUndefined();
  });

  it("strips corrupt calls, prunes orphans, and requests a retry", () => {
    const hook = loadErrorHook();
    const bad = new Message({ role: "assistant", toolCalls: [corruptCall("bad"), validCall("ok")] });
    const orphan = new Message({ role: "tool", toolCallId: "bad", content: "stale" });
    const { agent, replaced, events } = fakeHistoryAgent([bad, orphan]);

    // params.messages is a separate array (as built by the agent); include the
    // orphan so the filter can be observed.
    const paramsMessages = [bad, orphan];
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: { messages: paramsMessages, modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };

    expect(hook(payload)).toEqual({ retry: true });
    expect(bad.toolCalls).toHaveLength(1);
    expect(bad.toolCalls![0]!.id).toBe("ok");
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toHaveLength(1); // orphan dropped
    expect(payload.params.messages).toHaveLength(1);
    expect(payload.params.messages[0]).toBe(bad);

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe(OUTPUT_EVENT.SYSTEM_MESSAGE);
    expect(events[0]!.content).toContain("Dropped 1 tool call");
  });

  it("recognizes the gateway phrasing (400 invalid_messages / unterminated string)", () => {
    const hook = loadErrorHook();
    const bad = new Message({ role: "assistant", toolCalls: [corruptCall("bad")] });
    const { agent, replaced } = fakeHistoryAgent([bad]);
    const payload = {
      error: new Error(GATEWAY_PARSE_ERROR_MSG),
      params: { messages: [bad], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toEqual({ retry: true });
    // No orphan to prune, so no replaceContext -- but the corrupt call is
    // dropped from the live message and the retry proceeds without it.
    expect(replaced).toHaveLength(0);
    expect(bad.toolCalls).toBeNull();
  });

  it("repairs a corrupt call that lives ONLY in params.messages (context clean)", () => {
    const hook = loadErrorHook();
    const clean = new Message({ role: "user", content: "hi" });
    const injected = new Message({ role: "assistant", toolCalls: [corruptCall("bad")] });
    const { agent, replaced } = fakeHistoryAgent([clean]);
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: { messages: [clean, injected], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toEqual({ retry: true });
    // The corrupt call is gone from the request the retry re-reads; the context
    // was clean, so it is not replaced.
    expect(injected.toolCalls).toBeNull();
    expect(payload.params.messages.some((m: Message) => m.toolCalls)).toBe(false);
    expect(replaced).toHaveLength(0);
  });

  it("does not retry when neither array holds a corrupt call", () => {
    const hook = loadErrorHook();
    const { agent, replaced } = fakeHistoryAgent([
      new Message({ role: "assistant", toolCalls: [validCall("ok")] }),
    ]);
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: {
        messages: [new Message({ role: "assistant", toolCalls: [validCall("ok2")] })],
        modelConfig: {},
        toolDefs: [],
      },
      agent,
      retry: false,
    };
    expect(hook(payload)).toBeUndefined();
    expect(replaced).toHaveLength(0);
  });

  it("warns with a per-call inventory when neither array holds a corrupt call", () => {
    const hook = loadErrorHook();
    const { agent, replaced } = fakeHistoryAgent([
      new Message({ role: "assistant", toolCalls: [validCall("ok")] }),
    ]);
    const injected = new Message({ role: "assistant", toolCalls: [validCall("steer")] });
    const payload = {
      error: new Error(GATEWAY_PARSE_ERROR_MSG),
      params: { messages: [injected], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    const warns: string[] = [];
    const origWarn = logger.warn;
    logger.warn = (m: string) => {
      warns.push(m);
    };
    let out: unknown;
    try {
      out = hook(payload);
    } finally {
      logger.warn = origWarn;
    }
    expect(out).toBeUndefined();
    expect(replaced).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("session s");
    expect(warns[0]).toContain("request[1] with 1 assistant call(s): steer/read/16");
    expect(warns[0]).toContain("context[1] with 1 assistant call(s): ok/read/16");
    expect(warns[0]).toContain("unterminated string");
  });

  it("drops non-object arguments (null, number, array) and retries", () => {
    const hook = loadErrorHook();
    const bad = new Message({
      role: "assistant",
      toolCalls: [
        { id: "n", type: "function", function: { name: "t", arguments: "null" } },
        { id: "num", type: "function", function: { name: "t", arguments: "5" } },
        { id: "arr", type: "function", function: { name: "t", arguments: "[1,2]" } },
        validCall("ok"),
      ],
    });
    const { agent, replaced } = fakeHistoryAgent([bad]);
    const payload = {
      error: new Error(
        'HTTP 400 (body: {"error":{"message":"tool arguments are not valid JSON: ' +
          'JSON parse error: expected object key string","type":"invalid_request_error","code":"invalid_messages"}})',
      ),
      params: { messages: [bad], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toEqual({ retry: true });
    expect(bad.toolCalls).toHaveLength(1);
    expect(bad.toolCalls![0]!.id).toBe("ok");
    expect(replaced).toHaveLength(0); // no orphans to prune
  });

  it("prunes the orphaned tool result from the request array when the call is dropped there", () => {
    const hook = loadErrorHook();
    const injected = new Message({ role: "assistant", toolCalls: [corruptCall("bad")] });
    const orphan = new Message({ role: "tool", toolCallId: "bad", content: "stale" });
    const { agent, replaced } = fakeHistoryAgent([new Message({ role: "user", content: "hi" })]);
    const payload = {
      error: new Error(PARSE_ERROR_MSG),
      params: { messages: [injected, orphan], modelConfig: {}, toolDefs: [] },
      agent,
      retry: false,
    };
    expect(hook(payload)).toEqual({ retry: true });
    expect(payload.params.messages).toEqual([injected]);
    expect(replaced).toHaveLength(0); // context was clean
  });
});

// ── Agent loop integration ──────────────────────────────────────────────────

class FlakyLLMClient extends MockLLMClient {
  failuresLeft: number;
  requests: unknown[][] = [];

  constructor(opts: {
    responseSequences?: Record<string, unknown>[][];
    failuresLeft: number;
  }) {
    super({ responseSequences: opts.responseSequences });
    this.failuresLeft = opts.failuresLeft;
  }

  override chatStreamCancellable(
    messages: unknown[],
    modelConfig: Record<string, unknown>,
    toolDefs: Record<string, unknown>[],
    cancelSignal: AbortSignal | null | undefined,
  ) {
    this.requests.push(messages);
    this.callCount++;
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error(PARSE_ERROR_MSG);
    }
    return super.chatStreamCancellable(messages, modelConfig, toolDefs, cancelSignal);
  }
}

function attachAllRepairHooks(hooks: HookSystem, config: Record<string, unknown> = {}) {
  const core = mockCore({ toolCallRepair: { enabled: true, maxRepairsPerTurn: 2, ...config } });
  const ext = createRepairExtension(core);
  for (const [name, handler] of Object.entries(ext.hooks ?? {})) {
    hooks.on(name, handler as any, "tool-call-repair");
  }
}

describe("PROVIDER_ERROR recovery in the agent loop", () => {
  it("drops the corrupt call and its orphan, retries once, and completes", async () => {
    const mockLLM = new FlakyLLMClient({
      responseSequences: [buildStreamResponse({ content: "recovered" })],
      failuresLeft: 1,
    });
    const sinkEvents: Array<{ type: number; content?: string }> = [];
    const { agent, hooks } = createFixture({
      mockLLM,
      sink: { emit: (e) => sinkEvents.push(e as unknown as { type: number; content?: string }) },
    });
    attachAllRepairHooks(hooks);

    // Seed the bricked history: truncated tool call plus its orphaned result.
    agent.addMessage(
      new Message({
        role: "assistant",
        toolCalls: [corruptCall("call_bad")],
        source: "model",
      }),
    );
    agent.addMessage(
      new Message({ role: "tool", toolCallId: "call_bad", content: "stale", source: "tool" }),
    );

    const completion = expectCompletion(await agent.run("continue"));
    expect(completion.content).toBe("recovered");

    // History no longer carries the corrupt call or the orphan.
    const log = agent.context.log.getAll();
    expect(log.find((m) => m.toolCalls && m.toolCalls.length > 0)).toBeUndefined();
    expect(log.find((m) => m.role === "tool" && m.toolCallId === "call_bad")).toBeUndefined();

    // The retry request must not resend the orphan either.
    expect(mockLLM.requests).toHaveLength(2);
    const retry = mockLLM.requests[1]!;
    expect(retry.some((m) => (m as Message).role === "tool" && (m as Message).toolCallId === "call_bad")).toBe(false);

    const sys = sinkEvents.find((e) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE);
    expect(sys).toBeTruthy();
    expect(sys!.content).toContain("Dropped 1 tool call");
  });

  it("retries exactly once -- a second failure propagates", async () => {
    const mockLLM = new FlakyLLMClient({ failuresLeft: 5 });
    const { agent, hooks } = createFixture({ mockLLM });
    attachAllRepairHooks(hooks);
    agent.addMessage(
      new Message({ role: "assistant", toolCalls: [corruptCall("call_bad")], source: "model" }),
    );

    await expect(agent.run("continue")).rejects.toThrow("Failed to parse tool call arguments");
    expect(mockLLM.requests).toHaveLength(2);
    // The corrupt call was still dropped from history on the first pass.
    const log = agent.context.log.getAll();
    expect(log.find((m) => m.toolCalls && m.toolCalls.length > 0)).toBeUndefined();
  });

  it("without the extension, the parse error propagates untouched", async () => {
    const mockLLM = new FlakyLLMClient({ failuresLeft: 1 });
    const { agent } = createFixture({ mockLLM });
    agent.addMessage(
      new Message({ role: "assistant", toolCalls: [corruptCall("call_bad")], source: "model" }),
    );

    await expect(agent.run("continue")).rejects.toThrow("Failed to parse tool call arguments");
    expect(mockLLM.requests).toHaveLength(1);
  });
});

// ── B3: maxRepairsPerTurn is a live per-turn read ───────────────────────────
// A REAL ConfigStore behind a createCore-shaped accessor (B1): swap() lands
// the new budget on the NEXT turn's read, and the reads before the swap stay
// pinned to the generation they saw.

describe("maxRepairsPerTurn through the live store (B3 generation swap)", () => {
  it("a swapped budget lands on the next turn; the turn before kept the old one", () => {
    const store = createConfigStore();
    const bag = (budget: number) => ({
      toolCallRepair: { enabled: true, maxRepairsPerTurn: budget },
    });
    store.adopt(bag(1) as never, {} as never);
    const core = {
      hooks: new HookSystem(),
      get config() {
        return store.current().config;
      },
    } as any;
    const ext = createRepairExtension(core);
    const hook = ((ext.hooks as any) ?? {})[HOOKS.PROVIDER_RESPONSE] as (p: any) => unknown;

    const mk = () => streamResult({ fullText: hermes("read", [["path", "f"]]) });

    // Generation 1 (budget 1): first repair of the turn lands, second blocked.
    const r1 = mk();
    const r2 = mk();
    hook({ response: r1, modelConfig: {}, agent: fakeAgent({ iterationCount: 1 }) });
    hook({ response: r2, modelConfig: {}, agent: fakeAgent({ iterationCount: 2 }) });
    expect(r1.finalToolCalls).toHaveLength(1);
    expect(r2.finalToolCalls).toBeNull();

    // Swap to 2: the NEXT turn (iteration 1 resets the per-turn counter)
    // repairs twice before the new ceiling bites.
    store.swap({ config: bag(2) as never, resolved: {} as never })();
    const r3 = mk();
    const r4 = mk();
    const r5 = mk();
    hook({ response: r3, modelConfig: {}, agent: fakeAgent({ iterationCount: 1 }) });
    hook({ response: r4, modelConfig: {}, agent: fakeAgent({ iterationCount: 2 }) });
    hook({ response: r5, modelConfig: {}, agent: fakeAgent({ iterationCount: 3 }) });
    expect(r3.finalToolCalls).toHaveLength(1);
    expect(r4.finalToolCalls).toHaveLength(1);
    expect(r5.finalToolCalls).toBeNull();
  });
});
// ── The strip must mirror the serializer: tool_calls ride the wire for ANY
// message that carries them (serialize.ts emits tool_calls off msg.toolCalls
// regardless of role), so a corrupt call on a non-assistant message 400s the
// request just the same -- and must be stripped just the same. The role guard
// the strip used to carry skipped it: droppedCalls stayed 0, no retry fired,
// and the run died with the original 400.

const GATEWAY_OBJECT_PARSE_ERROR_MSG =
  'HTTP 400 (body: {"error":{"message":"tool arguments are not valid JSON: ' +
  'JSON parse error: expected \',\' or \'}\' in object","type":"invalid_request_error","code":"invalid_messages"}})';

describe("stripCorruptToolCalls spans every role that carries calls", () => {
  it("drops a corrupt call riding a non-assistant message", () => {
    const msg = new Message({
      role: "user",
      content: "hi",
      toolCalls: [corruptCall("bad"), validCall("ok")],
    } as unknown as ConstructorParameters<typeof Message>[0]);
    const { droppedCalls, corruptIds, kept } = stripCorruptToolCalls([msg]);
    expect(droppedCalls).toBe(1);
    expect(corruptIds.has("bad")).toBe(true);
    expect(msg.toolCalls).toHaveLength(1);
    expect(msg.toolCalls![0]!.id).toBe("ok");
    expect(kept).toHaveLength(1);
  });
});

class GatewayFlakyLLMClient extends MockLLMClient {
  failuresLeft: number;
  requests: unknown[][] = [];
  constructor(opts: { responseSequences?: Record<string, unknown>[][]; failuresLeft: number }) {
    super({ responseSequences: opts.responseSequences });
    this.failuresLeft = opts.failuresLeft;
  }
  override chatStreamCancellable(
    messages: unknown[],
    modelConfig: Record<string, unknown>,
    toolDefs: Record<string, unknown>[],
    cancelSignal: AbortSignal | null | undefined,
  ) {
    this.requests.push(messages);
    this.callCount++;
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error(GATEWAY_OBJECT_PARSE_ERROR_MSG);
    }
    return super.chatStreamCancellable(messages, modelConfig, toolDefs, cancelSignal);
  }
}

describe("gateway object-parse 400 recovery in the agent loop", () => {
  it("recovers when the corrupt call rides a non-assistant message", async () => {
    const mockLLM = new GatewayFlakyLLMClient({
      responseSequences: [buildStreamResponse({ content: "recovered" })],
      failuresLeft: 1,
    });
    const { agent, hooks } = createFixture({ mockLLM });
    attachAllRepairHooks(hooks);

    // The corrupt call rides a non-assistant message -- the shape the strip's
    // old role guard skipped. It still reaches the wire (the serializer emits
    // tool_calls off any message), so the 400 is real and the repair must fire.
    agent.addMessage(
      new Message({
        role: "user",
        content: "hi",
        toolCalls: [corruptCall("call_bad")],
      } as unknown as ConstructorParameters<typeof Message>[0]),
    );

    const completion = expectCompletion(await agent.run("continue"));
    expect(completion.content).toBe("recovered");
    expect(mockLLM.requests).toHaveLength(2); // one failed attempt + one retry
    const log = agent.context.log.getAll();
    expect(log.find((m) => m.toolCalls && m.toolCalls.length > 0)).toBeUndefined();
  });
});
