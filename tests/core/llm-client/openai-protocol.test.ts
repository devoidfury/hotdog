// Tests for openaiProtocol.parseStream() — SSE and non-SSE response parsing,
// mangler unescaping, and the invalid-response error paths.
// buildRequest coverage lives in wire-format.test.ts and protocol-path.test.ts,
// except the wire model-name derivation, pinned here;
// buildHeaders is tested at the bottom of this file.

import { describe, it, expect } from "bun:test";
import { openaiProtocol } from "@core/llm-client/openai-protocol.ts";
import { StreamProcessor } from "@core/llm-client/stream-processor.ts";
import { MarkerMangler } from "@core/marker-mangler.ts";
import type { ProtocolContext } from "@core/llm-client/protocol.ts";
import type { ModelConfig } from "@core/config/providers.ts";
import type { StreamEvent } from "@core/llm-client/client.ts";

function ctx(mangler: MarkerMangler | null = null): ProtocolContext {
  // No WireFormat: these tests parse streams and build bodies with no
  // tool-result parts, which is exactly what a null format allows.
  return { mangler, wireFormat: null, roleMapping: null, baseUrl: "http://p.example", apiKey: "k", sessionId: "s1" };
}

function sseResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {"content-type": "text/event-stream"},
  });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("openaiProtocol.parseStream", () => {
  it("parses a real non-streaming JSON completion (message shape)", async () => {
    // The shape an OpenAI-compatible gateway actually returns for a
    // non-streaming body: choices[].message, NOT choices[].delta.
    const resp = jsonResponse({
      choices: [{
        index: 0,
        message: { role: "assistant", content: "hello" },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    expect(await collect(openaiProtocol.parseStream(resp, ctx()))).toEqual([
      { type: "content", content: "hello" },
      { type: "finish", reason: "stop" },
      { type: "usage", data: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ]);
  });

  it("emits reasoning events from a message with reasoning_content (JSON body)", async () => {
    const resp = jsonResponse({
      choices: [{
        message: { role: "assistant", reasoning_content: "thinking hard", content: "answer" },
        finish_reason: "stop",
      }],
    });
    expect(await collect(openaiProtocol.parseStream(resp, ctx()))).toEqual([
      { type: "reasoning", content: "thinking hard" },
      { type: "content", content: "answer" },
      { type: "finish", reason: "stop" },
    ]);
  });

  it("emits reasoning from the alias field reasoning (delta) when reasoning_content is absent", async () => {
    // vLLM/Ollama-family OpenAI-compat routers echo `delta.reasoning`;
    // reading only `reasoning_content` made their thinking invisible.
    const body = `data: {"choices":[{"delta":{"reasoning":"alias musing"}}]}\n\n`;
    expect(await collect(openaiProtocol.parseStream(sseResponse(body), ctx()))).toEqual([
      { type: "reasoning", content: "alias musing" },
    ]);
  });

  it("reasoning_content wins over the reasoning alias when a delta carries both", async () => {
    const body =
      `data: {"choices":[{"delta":{"reasoning_content":"canonical","reasoning":"alias"}}]}\n\n`;
    expect(await collect(openaiProtocol.parseStream(sseResponse(body), ctx()))).toEqual([
      { type: "reasoning", content: "canonical" },
    ]);
  });

  it("neither reasoning field produces no reasoning event (nulls included)", async () => {
    const body =
      `data: {"choices":[{"delta":{"reasoning_content":null,"reasoning":null,"content":"plain"}}]}\n\n`;
    expect(await collect(openaiProtocol.parseStream(sseResponse(body), ctx()))).toEqual([
      { type: "content", content: "plain" },
    ]);
  });

  it("drops a non-string reasoning value instead of shipping an object event", async () => {
    // Structured-reasoning routers must not push objects into a string event.
    const body =
      `data: {"choices":[{"delta":{"reasoning":{"block":"opaque"},"content":"plain"}}]}\n\n`;
    expect(await collect(openaiProtocol.parseStream(sseResponse(body), ctx()))).toEqual([
      { type: "content", content: "plain" },
    ]);
  });

  it("the non-SSE message-shape fallback reads the reasoning alias too", async () => {
    // parseStreamData reads the delta/message object through the same field
    // lookups, so the JSON body (choice.message) inherits the alias fix.
    const aliasOnly = jsonResponse({
      choices: [{
        message: { role: "assistant", reasoning: "message alias thinking", content: "answer" },
        finish_reason: "stop",
      }],
    });
    expect(await collect(openaiProtocol.parseStream(aliasOnly, ctx()))).toEqual([
      { type: "reasoning", content: "message alias thinking" },
      { type: "content", content: "answer" },
      { type: "finish", reason: "stop" },
    ]);

    const both = jsonResponse({
      choices: [{
        message: { role: "assistant", reasoning_content: "canonical", reasoning: "alias", content: "answer" },
        finish_reason: "stop",
      }],
    });
    expect(await collect(openaiProtocol.parseStream(both, ctx()))).toEqual([
      { type: "reasoning", content: "canonical" },
      { type: "content", content: "answer" },
      { type: "finish", reason: "stop" },
    ]);
  });

  it("prefers delta over message when a body oddly carries both", async () => {
    const resp = jsonResponse({
      choices: [{
        delta: { content: "from delta" },
        message: { content: "from message" },
        finish_reason: "stop",
      }],
    });
    expect(await collect(openaiProtocol.parseStream(resp, ctx()))).toEqual([
      { type: "content", content: "from delta" },
      { type: "finish", reason: "stop" },
    ]);
  });

  it("assembles two index-less message tool_calls end-to-end into two distinct calls", async () => {
    // Non-streaming tool_calls are COMPLETE entries (id + full arguments)
    // with NO index field. Keying them all at 0 would collapse the pair.
    const resp = jsonResponse({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
            { id: "call_b", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
          ],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
    const result = await new StreamProcessor().process(
      openaiProtocol.parseStream(resp, ctx()),
    );
    expect(result.finalToolCalls).toEqual([
      { id: "call_a", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
      { id: "call_b", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
    ]);
    for (const tc of result.finalToolCalls!) {
      expect(() => JSON.parse(tc.function.arguments)).not.toThrow();
    }
    expect(result.finishReason).toBe("tool_calls");
    expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
    expect(result.fullText).toBe("");
  });

  it("throws InvalidResponse for non-SSE bodies that are not JSON", async () => {
    const resp = new Response("<html>oops</html>", {
      status: 200,
      headers: {"content-type": "text/html"},
    });
    await expect(collect(openaiProtocol.parseStream(resp, ctx()))).rejects.toThrow(
      "Unexpected Content-Type",
    );
  });

  it("throws InvalidResponse when an SSE response has a null body", async () => {
    const resp = new Response(null, {
      status: 200,
      headers: {"content-type": "text/event-stream"},
    });
    await expect(collect(openaiProtocol.parseStream(resp, ctx()))).rejects.toThrow(
      "Response body is null",
    );
  });

  it("emits raw wire content: no per-chunk unescaping", async () => {
    const mangler = new MarkerMangler();
    // A protected marker inside model output is mangled on the wire. The
    // protocol must emit the escaped alias verbatim (raw): unescaping
    // per delta would fossilize aliases that straddle a delta boundary.
    // Consumers unescape once on the assembled string (StreamProcessor).
    const tag = 'thinking'
    const wire = mangler.escape(`start </${tag}> end`) ?? "";
    expect(wire).not.toContain(`</${tag}>`);
    const body = `data: {"choices":[{"delta":{"reasoning_content":"${wire}"}}]}\n\n`;
    const events = await collect(openaiProtocol.parseStream(sseResponse(body), ctx(mangler)));
    expect(events).toEqual([{ type: "reasoning", content: wire }]);
    // Sanity: the raw wire content round-trips through the mangler.
    expect(mangler.unescape(wire)).toBe(`start </${tag}> end`);
  });

  it("passes an alias split across two deltas through unmodified", async () => {
    const mangler = new MarkerMangler();
    const tag = "tool-call";
    const escaped = mangler.escape(`<${tag}>body</${tag}>`) ?? "";
    const alias = escaped.slice(1, escaped.indexOf(">"));
    expect(alias).toMatch(/^m_[a-z2-9]{16}$/);
    // Split the tag form right through the middle of the alias body, the way
    // a tokenizer would.
    const mid = 2 + Math.floor(alias.length / 2);
    const [head, tail] = [escaped.slice(0, mid), escaped.slice(mid)];
    const body =
      `data: {"choices":[{"delta":{"content":"${head}"}}]}\n\n` +
      `data: {"choices":[{"delta":{"content":"${tail}"}}]}\n\n`;
    const events = await collect(openaiProtocol.parseStream(sseResponse(body), ctx(mangler)));
    // Raw halves, untouched: neither half is unescapeable on its own.
    expect(events.map((e) => (e as { content: string }).content)).toEqual([head, tail]);
  });

  it("emits tool call, finish, and usage events", async () => {
    const mangler = new MarkerMangler();
    const body =
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}}]}}]}\n\n` +
      `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n` +
      `data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n`;
    expect(await collect(openaiProtocol.parseStream(sseResponse(body), ctx(mangler)))).toEqual([
      { type: "toolName", index: 0, name: "bash", toolCallId: "c1" },
      { type: "toolArgument", index: 0, arguments: '{"command":"ls"}' },
      { type: "finish", reason: "tool_calls" },
      { type: "usage", data: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
    ]);
  });
});

describe("openaiProtocol.buildRequest wire model name", () => {
  // Registry keys are `${provider}/${model}` and the model segment may itself
  // carry slashes (OpenRouter ids), so exactly one leading segment is stripped.
  function wireModel(name: string): unknown {
    const modelConfig = { name, temperature: null, contextLimit: 128_000, tags: [] } as ModelConfig;
    const { body } = openaiProtocol.buildRequest([], modelConfig, null, false, ctx());
    return (body as Record<string, unknown>).model;
  }

  it("strips only the provider prefix from a multi-slash OpenRouter-style key", () => {
    expect(wireModel("openrouter/nvidia/model:free")).toBe("nvidia/model:free");
  });

  it("strips the provider prefix from a single-slash key", () => {
    expect(wireModel("anthropic/claude-x")).toBe("claude-x");
  });

  it("passes a bare model name through unchanged", () => {
    expect(wireModel("gpt-4o")).toBe("gpt-4o");
  });
});

describe("openaiProtocol.buildHeaders", () => {
  const OPENROUTER_HINTS = ["HTTP-Referer", "X-OpenRouter-Categories", "X-Title"];

  function headersFor(baseUrl: string): Record<string, string> {
    return openaiProtocol.buildHeaders({ ...ctx(), baseUrl });
  }

  it("sends the OpenRouter attribution hints only to OpenRouter hosts", () => {
    for (const base of ["https://openrouter.ai/api", "https://www.openrouter.ai/api"]) {
      const headers = headersFor(base);
      expect(headers["HTTP-Referer"]).toBe("https://github.com/devoidfury/hotdog");
      expect(headers["X-OpenRouter-Categories"]).toBe("cli-agent");
      expect(headers["X-Title"]).toBe("hotdog");
    }
    // Self-hosted, lookalike, scheme-less, and unparseable bases get nothing.
    for (const base of ["http://p.example", "https://openrouter.ai.example.com", "openrouter.ai", "not a url"]) {
      const headers = headersFor(base);
      for (const hint of OPENROUTER_HINTS) expect(headers[hint]).toBeUndefined();
    }
  });

  it("keeps auth and session headers on every host and never sends Connection", () => {
    for (const base of ["https://openrouter.ai/api", "http://p.example"]) {
      const headers = headersFor(base); // ctx() carries apiKey "k", sessionId "s1"
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["Authorization"]).toBe("Bearer k");
      expect(headers["x-session-id"]).toBe("s1");
      expect(headers["x-session-affinity"]).toBe("s1");
      expect(headers["Connection"]).toBeUndefined();
    }
  });
});
