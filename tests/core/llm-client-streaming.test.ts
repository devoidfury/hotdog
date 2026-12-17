// Extended tests for LlmClient streaming and cancellation (public API only).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { LlmClient } from "@core/llm-client/client.ts";
import type { ModelConfig } from "@core/config/providers.ts";
import { createLlmProtocolRegistry, type LlmProtocol, type ProtocolContext } from "@core/llm-client/protocol.ts";
import { LlmError } from "@core/error.ts";
import { Message } from "@core/context/message.ts";
import { MarkerMangler } from "@core/marker-mangler.ts";
import { createStreamProcessor } from "@core/llm-client/stream-processor.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);


function mc(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name: "test-model", temperature: null, contextLimit: 128000, tags: [], ...overrides };
}

describe("LlmClient.ping", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns undefined on successful health check", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });

    globalThis.fetch = (async () => ({ ok: true })) as unknown as typeof fetch;

    const result = await client.ping();
    expect(result).toBeUndefined();
  });

  it("throws LlmError.Api on non-OK health check", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });

    globalThis.fetch = (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;

    await expect(client.ping()).rejects.toThrow(/HTTP 503/);
  });

  it("throws LlmError.Http on network error", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });

    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    await expect(client.ping()).rejects.toThrow(/ECONNREFUSED/);
  });

  it("re-throws LlmError without wrapping", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });

    globalThis.fetch = (async () => {
      throw LlmError.Api("already typed");
    }) as unknown as typeof fetch;

    await expect(client.ping()).rejects.toThrow(/already typed/);
  });

  it("resolves the provider URL when a model name is given (provider-only setup)", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 3,
      markerMangler: null,
      providers: [{ name: "myprov", url: "http://prov.example", apiKey: "k", models: [] }],
    });

    let seen = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen = String(input);
      return { ok: true };
    }) as unknown as typeof fetch;

    await client.ping("myprov/model-x");
    expect(seen).toBe("http://prov.example/health");
  });

  it("uses the caller-supplied healthCheckTimeoutSecs and streamIdleTimeoutSecs (no component-resident defaults)", () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 7, streamIdleTimeoutSecs: 9, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    expect(client.healthCheckTimeoutSecs).toBe(7);
    expect(client.streamIdleTimeoutSecs).toBe(9);
  });

  it("aborts the health check after healthCheckTimeoutSecs and reports it as a timeout", async () => {
    const client = new LlmClient({ streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 3,
      baseUrl: "http://test.com",
      healthCheckTimeoutSecs: 0.05,
      markerMangler: null,
    });

    // Simulate a hung /health endpoint: reject when the fetch signal aborts,
    // the way Bun rejects a fetch aborted by AbortSignal.timeout().
    globalThis.fetch = ((async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        });
      });
    }) as unknown as typeof fetch);

    const start = Date.now();
    const err = await client.ping().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(String((err as Error).message)).toMatch(/health check timed out after 0\.05s/);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("throws a config LlmError when the resolved provider has no URL", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 3,
      markerMangler: null,
      providers: [{ name: "myprov", models: [] }],
    });

    await expect(client.ping("myprov/model-x")).rejects.toThrow(/No AI URL configured/);
  });
});

describe("LlmClient.chatStreamCancellable", () => {
  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  function setupClient() {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    // Override _doRequest to return a mock SSE response instead of making real HTTP calls
    client._doRequest = async (_url: string, _apiKey: string | null, _request: Record<string, unknown>, signal: AbortSignal | null): Promise<Response> => {
      // If signal is already aborted, simulate a cancelled request
      if (signal?.aborted) {
        throw new Error("request was cancelled");
      }
      return {
        headers: new Map([["content-type", "text/event-stream"]]),
        get: () => "text/event-stream",
        body: {
          getReader: () => {
            let done = false;
            return {
              read: async () => {
                if (done) return { done: true, value: undefined as any };
                done = true;
                return {
                  done: false,
                  value: new TextEncoder().encode(
                    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
                  ),
                };
              },
              releaseLock: () => {},
            } as any;
          },
          // Real Response bodies are ReadableStreams with cancel(); the
          // client releases the connection in a finally when the consumer
          // abandons the stream.
          cancel: async () => {},
        },
      } as unknown as Response;
    };
    return client;
  }

  it("returns an async generator", () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    const gen = client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc(),
    );
    expect(gen[Symbol.asyncIterator]).toBeDefined();
  });

  it("handles AbortSignal as cancelToken", async () => {
    const client = setupClient();
    const abortController = new AbortController();

    const gen = client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc(),
      [],
      abortController.signal,
    );

    const events = [];
    for await (const event of gen) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect((events[0]! as any).content).toBe("Hello");
  });

  it("throws when cancelToken is already aborted", async () => {
    const client = setupClient();
    const abortController = new AbortController();
    abortController.abort();

    const gen = client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc(),
      [],
      abortController.signal,
    );

    let threw = false;
    try {
      for await (const _ of gen) {
      }
    } catch (e: any) {
      threw = true;
      expect(e.message).toMatch(/cancelled/i);
    }
    expect(threw).toBe(true);
  });

  it("handles null cancelToken", async () => {
    const client = setupClient();

    const gen = client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc(),
      [],
      null,
    );

    const events = [];
    for await (const event of gen) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect((events[0]! as any).content).toBe("Hello");
  });

  it("passes provider-resolved url/apiKey/sessionId to parseStream ctx", async () => {
    let captured: ProtocolContext | null = null;
    const registry = createLlmProtocolRegistry();
    registry.register({
      id: "capture",
      buildRequest: () => ({ path: "/v1/chat/completions", body: {} }),
      buildHeaders: () => ({}),
      parseStream: async function* (_response: Response, ctx: ProtocolContext) {
        captured = ctx;
        yield { type: "content", content: "Hello" };
      },
    } as LlmProtocol);

    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 3,
      // Raw client-level fallbacks: must NOT be what the protocol sees.
      baseUrl: "http://fallback.com",
      apiKey: "fallback-key",
      sessionId: "client-session",
      markerMangler: null,
      providers: [{ name: "myprov", url: "http://prov.example", apiKey: "prov-key", models: [] }],
      llmProtocolRegistry: registry,
    });
    // The capture protocol ignores the response body.
    client._doRequest = async (): Promise<Response> =>
      ({ headers: new Map(), get: () => "", body: null }) as unknown as Response;

    const gen = client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc({ name: "myprov/model-x", protocol: "capture" }),
      [],
      null,
    );

    const events = [];
    for await (const event of gen) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(captured).not.toBeNull();
    expect(captured!.baseUrl).toBe("http://prov.example");
    expect(captured!.apiKey).toBe("prov-key");
    expect(captured!.sessionId).toBe("client-session");
  });
});

describe("LlmClient.chatStreamCancellable — Retry-After", () => {
  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  it("waits the server hint instead of the backoff, then succeeds", async () => {
    const registry = createLlmProtocolRegistry();
    registry.register({
      id: "noop",
      buildRequest: () => ({ path: "/v1/chat/completions", body: {} }),
      buildHeaders: () => ({}),
      parseStream: async function* () {
        yield { type: "content", content: "Hello" };
      },
    } as LlmProtocol);

    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 3,
      baseUrl: "http://test.com",
      markerMangler: null,
      llmProtocolRegistry: registry,
      // Absurd fallback: if the Retry-After hint were ignored, this test
      // would sit in the retry sleep for a minute.
      retryBaseDelayMs: 60_000,
    });

    let attempts = 0;
    client._doRequest = async (): Promise<Response> => {
      attempts++;
      if (attempts === 1) {
        throw LlmError.Api("HTTP 429 (body: slow down)", 429, 150);
      }
      return { headers: new Map(), get: () => "", body: null } as unknown as Response;
    };

    const start = Date.now();
    const events = [];
    for await (const event of client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc({ name: "test-model", protocol: "noop" }),
    )) {
      events.push(event);
    }
    const elapsed = Date.now() - start;

    expect(attempts).toBe(2);
    // Retry visibility: the notice event lands BEFORE the sleep, and its
    // delayMs is the server hint (150), not the 60_000 ladder constant. The
    // success claim is unchanged: exactly one content event, "Hello".
    expect(events).toHaveLength(2);
    const [retryEv, contentEv] = events as Array<Record<string, unknown>>;
    expect(retryEv!.type).toBe("retry");
    expect(retryEv!.attempt).toBe(1);
    expect(retryEv!.maxRetries).toBe(3);
    expect(retryEv!.delayMs).toBe(150);
    expect(typeof retryEv!.reason).toBe("string");
    expect((contentEv as { content?: string }).content).toBe("Hello");
    // Waited the hinted 150ms, not the 60s fallback.
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(5000);
  });
});

describe("LlmClient.chatStreamCancellable — retry visibility (request phase)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  function sseOk(content: string): Response {
    return {
      ok: true,
      headers: new Map([["content-type", "text/event-stream"]]),
      body: {
        getReader: () => {
          let done = false;
          return {
            read: async () => {
              if (done) return { done: true, value: undefined as any };
              done = true;
              return {
                done: false,
                value: new TextEncoder().encode(
                  `data: {"choices":[{"delta":{"content":"${content}"}}]}\n\n`,
                ),
              };
            },
            releaseLock: () => {},
          } as any;
        },
        cancel: async () => {},
      },
    } as unknown as Response;
  }

  it("request-phase retry yields the notice BEFORE the sleep, with no reset (nothing streamed)", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 60 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      return sseOk("recovered");
    }) as unknown as typeof fetch;

    const seen: Array<Record<string, unknown> & { callsAtEvent: number }> = [];
    for await (const event of client.chatStreamCancellable([makeMsg("user", "Hi")], mc())) {
      seen.push({ ...(event as Record<string, unknown>), callsAtEvent: calls });
    }

    // The notice is the FIRST thing the consumer learns: yielded before the
    // backoff sleep, so at its arrival the retry request has NOT been made
    // yet (calls is still 1 -- the second fetch happens after the sleep).
    expect(seen.map((e) => e.type)).toEqual(["retry", "content"]);
    expect(seen[0]!.callsAtEvent).toBe(1);
    expect(seen[1]!.callsAtEvent).toBe(2);
    expect(seen[0]!.attempt).toBe(1); // the FAILED attempt; the retry is 2
    expect(seen[0]!.maxRetries).toBe(2);
    expect(seen[0]!.delayMs).toBe(60); // the value actually slept
    expect(String(seen[0]!.reason)).toContain("fetch failed");
    // Request-phase failures emit the notice but NO reset: no partial output exists.
    expect(seen.some((e) => e.type === "reset")).toBe(false);
    expect((seen[1] as { content?: string }).content).toBe("recovered");
  });

  it("the notice is never yielded on the final failed attempt", async () => {
    // maxRetries 1 = two attempts total: attempt 1 is followed by a notice,
    // attempt 2 is final -- the error surfaces on its own path, no notice.
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 1, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const events: Array<Record<string, unknown>> = [];
    let error: unknown;
    try {
      for await (const event of client.chatStreamCancellable([makeMsg("user", "Hi")], mc())) {
        events.push(event as Record<string, unknown>);
      }
    } catch (e) {
      error = e;
    }

    expect(calls).toBe(2);
    expect(events).toHaveLength(1); // exactly the attempt-1 notice
    expect(events[0]!.type).toBe("retry");
    expect(events[0]!.attempt).toBe(1);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("http");
  });

  it("a non-retryable failure (rethrow) yields no notice", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      return { ok: false, status: 400, text: async () => "Bad Request" } as unknown as Response;
    }) as unknown as typeof fetch;

    const events: Array<Record<string, unknown>> = [];
    let error: unknown;
    try {
      for await (const event of client.chatStreamCancellable([makeMsg("user", "Hi")], mc())) {
        events.push(event as Record<string, unknown>);
      }
    } catch (e) {
      error = e;
    }

    expect(calls).toBe(1); // never retried
    expect(events.filter((e) => e.type === "retry")).toHaveLength(0); // and no notice either
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("api");
  });

  it("a cancelled request yields no notice (cancellation is never a retry)", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    const ac = new AbortController();
    ac.abort();

    const events: Array<Record<string, unknown>> = [];
    let error: unknown;
    try {
      for await (const event of client.chatStreamCancellable([makeMsg("user", "Hi")], mc(), [], ac.signal)) {
        events.push(event as Record<string, unknown>);
      }
    } catch (e) {
      error = e;
    }

    expect(events.filter((e) => e.type === "retry")).toHaveLength(0);
    expect(error).toBeInstanceOf(LlmError);
    expect(LlmError.isCancelled(error)).toBe(true);
  });
});

describe("LlmClient.chatStreamCancellable — network errors, timeouts, cancellation", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  function sseResponse(content: string, onCancel?: () => void): Response {
    return {
      ok: true,
      headers: new Map([["content-type", "text/event-stream"]]),
      body: {
        getReader: () => {
          let done = false;
          return {
            read: async () => {
              if (done) return { done: true, value: undefined as any };
              done = true;
              return {
                done: false,
                value: new TextEncoder().encode(
                  `data: {"choices":[{"delta":{"content":"${content}"}}]}\n\n`,
                ),
              };
            },
            releaseLock: () => {},
          } as any;
        },
        // Real Response bodies are ReadableStreams with cancel(); the
        // client releases the connection in a finally when the consumer
        // abandons the stream.
        cancel: async () => {
          onCancel?.();
        },
      },
    } as unknown as Response;
  }

  /** Fetch mock that hangs until the signal aborts, then rejects with the signal's reason (like real fetch). */
  function hangingFetch(signalLog: Array<{ signal: AbortSignal | null | undefined; abortedAtEntry: boolean }>) {
    return (async (_: string, options: RequestInit) => {
      const s = options.signal;
      signalLog.push({ signal: s, abortedAtEntry: s?.aborted ?? false });
      return await new Promise<Response>((_resolve, reject) => {
        if (!s) return; // hang forever
        if (s.aborted) reject(s.reason);
        else s.addEventListener("abort", () => reject(s.reason), { once: true });
      });
    }) as unknown as typeof fetch;
  }

  async function collect(gen: AsyncGenerator<any>) {
    const events: any[] = [];
    let error: unknown;
    try {
      for await (const event of gen) events.push(event);
    } catch (e) {
      error = e;
    }
    return { events, error };
  }

  it("retries raw network errors and resolves once the connection succeeds", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      return sseResponse("recovered");
    }) as unknown as typeof fetch;

    const { events, error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    expect(error).toBeUndefined();
    expect(calls).toBe(2);
    expect(events.some((e) => e.type === "content" && e.content === "recovered")).toBe(true);
  });

  it("cancels the response body when the consumer abandons the stream mid-way", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 0, baseUrl: "http://test.com", markerMangler: null });
    let bodyCancelled = false;

    globalThis.fetch = (async () => sseResponse("partial", () => {
      bodyCancelled = true;
    })) as unknown as typeof fetch;

    const gen = client.chatStreamCancellable([makeMsg("user", "Hi")], mc());
    // Consume one event, then abandon the stream (the cancellation path).
    const first = await gen.next();
    expect(first.done).toBe(false);
    await gen.return(undefined);
    // The finally block runs asynchronously after return() settles.
    await new Promise((r) => setTimeout(r, 0));

    expect(bodyCancelled).toBe(true);
  });

  it("cancels the response body after a fully drained stream", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 0, baseUrl: "http://test.com", markerMangler: null });
    let bodyCancelled = false;

    globalThis.fetch = (async () => sseResponse("full", () => {
      bodyCancelled = true;
    })) as unknown as typeof fetch;

    const { events, error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    expect(error).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(bodyCancelled).toBe(true);
  });

  it("exhausts retries on persistent network error and surfaces LlmError.Http", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const { error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    // maxRetries: 2 = one initial attempt plus two retries
    expect(calls).toBe(3);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("http");
    expect((error as Error).message).toContain("fetch failed");
  });

  it("does not retry 4xx HTTP errors", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      return { ok: false, status: 400, text: async () => "Bad Request" } as unknown as Response;
    }) as unknown as typeof fetch;

    const { error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("api");
    expect((error as Error).message).toMatch(/^HTTP 400/);
  });

  it("retries on chat timeout and surfaces a visible timeout error with a fresh signal per attempt", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 0.02, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    const signalLog: Array<{ signal: AbortSignal | null | undefined; abortedAtEntry: boolean }> = [];

    globalThis.fetch = hangingFetch(signalLog);

    const { error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    // All three attempts timed out (maxRetries: 2 = one initial + two retries)
    expect(signalLog).toHaveLength(3);
    // Regression: every attempt must start with a signal that is NOT already
    // aborted (previously the shared abortController was poisoned by the
    // first timeout, aborting every subsequent attempt instantly).
    for (const entry of signalLog) {
      expect(entry.abortedAtEntry).toBe(false);
    }
    // Each attempt gets its own timeout signal
    expect(signalLog[0]!.signal).not.toBe(signalLog[1]!.signal);
    expect(signalLog[1]!.signal).not.toBe(signalLog[2]!.signal);

    // The surfaced error is a LlmError timeout, not a raw AbortError,
    // so MessageBus will emit it instead of suppressing it as a cancel.
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("timeout");
    expect((error as Error).name).not.toBe("AbortError");
    expect(LlmError.isCancelled(error)).toBe(false);
    expect((error as Error).message).toMatch(/timed out/);
  });

  it("surfaces user cancellation as LlmError.Cancelled without retrying", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    const signalLog: Array<{ signal: AbortSignal | null | undefined; abortedAtEntry: boolean }> = [];

    globalThis.fetch = hangingFetch(signalLog);

    const cancelController = new AbortController();
    setTimeout(() => cancelController.abort(), 30);

    const { error } = await collect(
      client.chatStreamCancellable(
        [makeMsg("user", "Hi")],
        mc(),
        [],
        cancelController.signal,
      ),
    );

    // No retries after cancellation
    expect(signalLog).toHaveLength(1);
    expect(error).toBeInstanceOf(LlmError);
    expect(LlmError.isCancelled(error)).toBe(true);
  });
});

describe("LlmClient.chatStreamCancellable — mid-stream failures", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  /**
   * An SSE response that yields each frame once, then rejects the next
   * read() with `error` -- simulates a connection reset mid-body.
   */
  function sseMidStreamFailure(frames: string[], error: unknown): Response {
    const encoder = new TextEncoder();
    let i = 0;
    return {
      ok: true,
      headers: new Map([["content-type", "text/event-stream"]]),
      body: {
        getReader: () => ({
          read: async () => {
            if (i >= frames.length) throw error;
            const value = encoder.encode(frames[i]!);
            i++;
            return { done: false, value };
          },
          releaseLock: () => {},
        }),
        cancel: async () => {},
      },
    } as unknown as Response;
  }

  async function collect(gen: AsyncGenerator<any>) {
    const events: any[] = [];
    let error: unknown;
    try {
      for await (const event of gen) events.push(event);
    } catch (e) {
      error = e;
    }
    return { events, error };
  }

  it("retries a mid-stream network failure with a fresh full request", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        // A few chunks, then the connection dies mid-body.
        return sseMidStreamFailure(
          [contentFrame("partial-one"), contentFrame("partial-two")],
          new Error("socket hang up"),
        );
      }
      return sseMultiResponse([contentFrame("good-one"), contentFrame("good-two")]);
    }) as unknown as typeof fetch;

    const { events, error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    expect(error).toBeUndefined();
    // A half-read body cannot be resumed: the retry re-issues the request.
    expect(calls).toBe(2);
    // The failed attempt's chunks are followed by a reset, then the retry
    // notice (stream phase: reset FIRST, so a surface that cleared sees the
    // line explaining the clear after its own clear), then ONLY the
    // successful stream's events.
    expect(events.map((e) => (e.type === "content" ? `content:${e.content}` : e.type))).toEqual([
      "content:partial-one",
      "content:partial-two",
      "reset",
      "retry",
      "content:good-one",
      "content:good-two",
    ]);
  });

  it("stream-phase retry: reset FIRST, then the notice, both yielded BEFORE the sleep", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 60 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return sseMidStreamFailure(
          [contentFrame("partial")],
          new Error("socket hang up"),
        );
      }
      return sseMultiResponse([contentFrame("clean")]);
    }) as unknown as typeof fetch;

    const seen: Array<Record<string, unknown> & { callsAtEvent: number }> = [];
    for await (const event of client.chatStreamCancellable([makeMsg("user", "Hi")], mc())) {
      seen.push({ ...(event as Record<string, unknown>), callsAtEvent: calls });
    }

    // reset lands before the notice (the display surface clears before the
    // line that explains the clear), and NEITHER waits for the backoff: at
    // both arrivals the re-issue fetch has not happened yet (calls still 1).
    expect(seen.map((e) => e.type)).toEqual(["content", "reset", "retry", "content"]);
    expect(seen[2]!.callsAtEvent).toBe(1);
    expect(seen[3]!.callsAtEvent).toBe(2);
    expect(seen[2]!.attempt).toBe(1);
    expect(seen[2]!.maxRetries).toBe(2);
    expect(seen[2]!.delayMs).toBe(60);
    expect(String(seen[2]!.reason)).toContain("socket hang up");
    expect((seen[3] as { content?: string }).content).toBe("clean");
  });

  it("leaves no partial residue in the assembled result after a mid-stream retry", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 2, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 1 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return sseMidStreamFailure(
          [contentFrame("partial"), contentFrame("more-partial")],
          new Error("network socket disconnected"),
        );
      }
      return sseMultiResponse([contentFrame("full "), contentFrame("stream"), contentFrame(" done")]);
    }) as unknown as typeof fetch;

    // Consume through the StreamProcessor, as the agent does: the assembled
    // result must be the fully successful stream, nothing from attempt 1.
    const processor = createStreamProcessor();
    const gen = client.chatStreamCancellable([makeMsg("user", "Hi")], mc());
    const result = await processor.process(gen, {}, null);

    expect(calls).toBe(2);
    expect(result.fullText).toBe("full stream done");
    expect(result.fullText).not.toContain("partial");
  });

  it("does not retry a non-transient error thrown mid-stream", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 3, baseUrl: "http://test.com", markerMangler: null });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      return sseMidStreamFailure(
        [contentFrame("x")],
        LlmError.Api("HTTP 401 (body: unauthorized)", 401),
      );
    }) as unknown as typeof fetch;

    const { events, error } = await collect(
      client.chatStreamCancellable([makeMsg("user", "Hi")], mc()),
    );

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).type).toBe("api");
    expect(calls).toBe(1);
    expect(events.some((e) => e.type === "reset")).toBe(false);
  });

  it("propagates cancellation during a retry wait immediately, without re-requesting", async () => {
    const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, chatTimeoutSecs: 30, maxRetries: 5, baseUrl: "http://test.com", markerMangler: null, retryBaseDelayMs: 60_000 });
    let calls = 0;

    globalThis.fetch = (async () => {
      calls++;
      return sseMidStreamFailure([contentFrame("x")], new Error("socket hang up"));
    }) as unknown as typeof fetch;

    const cancelController = new AbortController();
    setTimeout(() => cancelController.abort(), 50);

    const start = Date.now();
    const { events, error } = await collect(
      client.chatStreamCancellable(
        [makeMsg("user", "Hi")],
        mc(),
        [],
        cancelController.signal,
      ),
    );
    const elapsed = Date.now() - start;

    expect(error).toBeInstanceOf(LlmError);
    expect(LlmError.isCancelled(error)).toBe(true);
    // The 60s backoff wait must have been cut short by the cancellation.
    expect(elapsed).toBeLessThan(5000);
    // The mid-stream failure happened exactly once; no retry was issued.
    expect(calls).toBe(1);
    expect(events.some((e) => e.type === "reset")).toBe(true);
  });
});

describe("LlmClient.chatStreamCancellable — stalled attempt teardown (locked body)", () => {
  // Regression: the mid-stream retry path released the half-read stream with
  // response.body.cancel(), which rejects "Cannot cancel a locked
  // ReadableStream" while the SSE parser has a pending read (swallowed by
  // .catch). The stalled socket stayed OPEN -- a ghost request still
  // generating on the runner -- and the retry dialed a SECOND concurrent
  // request for the same session id. On a single-slot llama.cpp/llama-swap
  // backend the two requests stomp on each other until the user cancels.
  // Fix: abort an attempt-scoped AbortController (kills the fetch/socket
  // regardless of the locked body) before re-issuing.
  it("aborts a stalled attempt's socket before re-issuing (never two in flight)", async () => {
    function makeMsg(role: string, content: string) {
      return new Message({ role, content });
    }

    let requests = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let firstCancelledResolve: (() => void) | null = null;
    const firstCancelled = new Promise<void>((r) => {
      firstCancelledResolve = r;
    });

    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const headers = { "content-type": "text/event-stream" };
        if (requests === 1) {
          // Wedged backend (the incident's shape): headers + one SSE comment
          // out (Bun.serve flushes headers only once the stream produces
          // bytes; parseSse ignores comment lines), then silence forever.
          return new Response(
            new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(": ping\n\n");
              },
              pull() {},
              cancel() {
                inFlight--;
                firstCancelledResolve?.();
              },
            }),
            { headers },
          );
        }
        // The retry: stream a delta, [DONE], close.
        return new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(contentFrame("recovered"));
              ctrl.enqueue("data: [DONE]\n\n");
              ctrl.close();
              inFlight--;
            },
          }),
          { headers },
        );
      },
    });

    const client = new LlmClient({ healthCheckTimeoutSecs: 5,
      roleMapping: "system-first",
      roleMappingRegistry: testRoleReg,
      baseUrl: `http://localhost:${server.port}`,
      markerMangler: null,
      chatTimeoutSecs: 30,
      maxRetries: 2,
      streamIdleTimeoutSecs: 0.5,
      retryBaseDelayMs: 50,
    });

    try {
      const events: Array<{ type: string; content?: string }> = [];
      let error: unknown;
      try {
        for await (const event of client.chatStreamCancellable(
          [makeMsg("user", "Hi")],
          mc(),
        )) {
          events.push(event);
        }
      } catch (e) {
        error = e;
      }

      expect(error).toBeUndefined();
      expect(requests).toBe(2);
      expect(events.some((e) => e.type === "reset")).toBe(true);
      expect(events.some((e) => e.type === "content" && e.content === "recovered")).toBe(true);
      // The stalled attempt is torn down at the socket level before the
      // retry arrives: never two concurrent requests for one session.
      expect(maxInFlight).toBe(1);
      // The server must actually have seen the first request cancelled.
      const cancelledSeen = await Promise.race([
        firstCancelled.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 250)),
      ]);
      expect(cancelledSeen).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("LlmClient streaming — mangler unescape on assembly (e2e)", () => {
  // Regression: a protected marker whose mangler alias is split across two
  // SSE deltas must come back real in the assembled StreamResult. This is the
  // full path (wire SSE -> openaiProtocol.parseStream -> LlmClient
  // .chatStreamCancellable -> StreamProcessor), the runtime analog of the
  // source-hygiene fossil scan.
  it("recovers a content alias split across two SSE deltas", async () => {
    const mangler = new MarkerMangler();
    const marker = "<" + "tool-call" + ">";
    const wire = mangler.escape(`see ${marker} here`) ?? "";
    const original = `see ${marker} here`;
    // Split the mangled text right through the middle of the alias.
    const aliasStart = wire.indexOf("m_");
    const aliasEnd = wire.indexOf(">", aliasStart);
    const mid = aliasStart + Math.floor((aliasEnd - aliasStart) / 2);
    const frames = [contentFrame(wire.slice(0, mid)), contentFrame(wire.slice(mid))];

    const client = makeSseClient(mangler, frames);
    const processor = createStreamProcessor();
    const gen = client.chatStreamCancellable([new Message({ role: "user", content: "hi" })], mc());
    const result = await processor.process(gen, {}, mangler);

    expect(result.fullText).toBe(original);
    expect(result.fullText).not.toContain("m_");
  });

  it("recovers a tool-argument alias split across two SSE deltas", async () => {
    const mangler = new MarkerMangler();
    const marker = "<" + "tool-call" + ">";
    const realArgs = JSON.stringify({ content: `<${marker}>` });
    const escapedArgs = mangler.escape(realArgs) ?? "";
    const aliasStart = escapedArgs.indexOf("m_");
    const aliasEnd = escapedArgs.indexOf(">", aliasStart);
    const mid = aliasStart + Math.floor((aliasEnd - aliasStart) / 2);

    // Two toolArgument deltas, the alias split between them.
    const frames = [
      toolFrame({ index: 0, id: "c1", function: { name: "write_file", arguments: escapedArgs.slice(0, mid) } }),
      toolFrame({ index: 0, function: { arguments: escapedArgs.slice(mid) } }),
    ];

    const client = makeSseClient(mangler, frames);
    const processor = createStreamProcessor();
    const gen = client.chatStreamCancellable([new Message({ role: "user", content: "hi" })], mc());
    const result = await processor.process(gen, {}, mangler);

    expect(result.finalToolCalls).toHaveLength(1);
    expect(result.finalToolCalls![0]!.function.name).toBe("write_file");
    expect(result.finalToolCalls![0]!.function.arguments).toBe(realArgs);
    expect(result.finalToolCalls![0]!.function.arguments).not.toContain("m_");
  });
});

function contentFrame(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}
function toolFrame(toolCall: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] } }] })}\n\n`;
}

function makeSseClient(mangler: MarkerMangler, frames: string[]): LlmClient {
  const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
    chatTimeoutSecs: 30,
    maxRetries: 0,
    baseUrl: "http://test.com",
    markerMangler: mangler,
  });
  client._doRequest = async (): Promise<Response> =>
    sseMultiResponse(frames) as unknown as Response;
  return client;
}

/**
 * Build a fake SSE Response whose body reader yields one frame per read(),
 * in order. Mirrors the shape the client consumes (getReader/cancel).
 */
function sseMultiResponse(frames: string[]): {
  ok: boolean;
  headers: Map<string, string>;
  body: { getReader: () => unknown; cancel: () => Promise<void> };
} {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    headers: new Map([["content-type", "text/event-stream"]]),
    body: {
      getReader: () => ({
        read: async () => {
          if (i >= frames.length) return { done: true, value: undefined };
          const value = encoder.encode(frames[i]!);
          i++;
          return { done: false, value };
        },
        releaseLock: () => {},
      }),
      cancel: async () => {},
    },
  };
}

describe("LlmClient.chatStreamCancellable — SSE idle watchdog", () => {
  function makeMsg(role: string, content: string) {
    return new Message({ role, content });
  }

  const fakeResponse = () =>
    ({ headers: new Map(), get: () => "", body: null } as unknown as Response);

  it("aborts a stalled SSE body with a retryable timeout", async () => {
    const registry = createLlmProtocolRegistry();
    registry.register({
      id: "stall",
      buildRequest: () => ({ path: "/v1/chat/completions", body: {} }),
      buildHeaders: () => ({}),
      parseStream: async function* () {
        yield { type: "content", content: "first" };
        await new Promise(() => {}); // wedged stream: never yields again
      },
    } as LlmProtocol);

    const client = new LlmClient({ healthCheckTimeoutSecs: 5,
      roleMapping: "system-first",
      roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 0,
      baseUrl: "http://test.com",
      markerMangler: null,
      llmProtocolRegistry: registry,
      streamIdleTimeoutSecs: 0.05,
    });
    client._doRequest = async (): Promise<Response> => fakeResponse();

    const events: unknown[] = [];
    let caught: unknown;
    try {
      for await (const event of client.chatStreamCancellable(
        [makeMsg("user", "Hi")],
        mc({ name: "test-model", protocol: "stall" }),
      )) {
        events.push(event);
      }
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).type).toBe("timeout");
    expect((caught as LlmError).message).toContain("No stream data");
    // The pre-stall chunk reached the consumer before the abort.
    expect(events).toHaveLength(1);
  });

  it("a stalled attempt resets and re-issues the request", async () => {
    let attempts = 0;
    const registry = createLlmProtocolRegistry();
    registry.register({
      id: "stall-then-ok",
      buildRequest: () => ({ path: "/v1/chat/completions", body: {} }),
      buildHeaders: () => ({}),
      parseStream: async function* () {
        attempts++;
        if (attempts === 1) {
          yield { type: "content", content: "partial" };
          await new Promise(() => {}); // wedge on purpose
        }
        yield { type: "content", content: "clean" };
      },
    } as LlmProtocol);

    const client = new LlmClient({ healthCheckTimeoutSecs: 5,
      roleMapping: "system-first",
      roleMappingRegistry: testRoleReg,
      chatTimeoutSecs: 30,
      maxRetries: 1,
      baseUrl: "http://test.com",
      markerMangler: null,
      llmProtocolRegistry: registry,
      streamIdleTimeoutSecs: 0.05,
      retryBaseDelayMs: 1,
    });
    client._doRequest = async (): Promise<Response> => fakeResponse();

    const events: Array<{ type: string; content?: string }> = [];
    for await (const event of client.chatStreamCancellable(
      [makeMsg("user", "Hi")],
      mc({ name: "test-model", protocol: "stall-then-ok" }),
    )) {
      events.push(event as { type: string; content?: string });
    }

    expect(attempts).toBe(2);
    // Failed attempt's partial output is discarded via the reset event, and
    // the retry notice rides right behind it (before the sleep).
    expect(events.map((e) => e.type)).toEqual(["content", "reset", "retry", "content"]);
    expect(events[0]!.content).toBe("partial");
    expect(events[3]!.content).toBe("clean");
  });
});
