// Tests for the core hook system.

import {
  HookSystem,
  createHooks,
  hookDispatchSeq,
  HOOKS,
} from "@core/hooks.ts";
import { initializeLogger, resetLoggerForTesting } from "@utils/logger.ts";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";

describe("HookSystem.on() / notifyHooks()", () => {
  it("should call registered handlers on notifyHooks", () => {
    const hooks = createHooks();
    const calls: unknown[] = [];
    hooks.on("test:hook", (data) => calls.push(data));
    hooks.notifyHooks("test:hook", { value: 42 });
    expect(calls).toEqual([{ value: 42 }]);
  });

  it("should call multiple handlers in order", () => {
    const hooks = createHooks();
    const order: string[] = [];
    hooks.on("test:hook", () => order.push("a"));
    hooks.on("test:hook", () => order.push("b"));
    hooks.notifyHooks("test:hook", {});
    expect(order).toEqual(["a", "b"]);
  });

  it("should return a promise (return values are discarded)", async () => {
    const hooks = createHooks();
    hooks.on("test:hook", () => "first");
    hooks.on("test:hook", () => "second");
    const result = hooks.notifyHooks("test:hook", {});
    expect(result).toBeInstanceOf(Promise);
    await result;
  });

  it("resolves and does not throw for unregistered hook", async () => {
    const hooks = createHooks();
    await hooks.notifyHooks("nonexistent:hook", {});
  });
});

// ── on() returns removal function ─────────────────────────────────────────

describe("HookSystem — removal function from on()", () => {
  it("should return a function that removes the handler", () => {
    const hooks = createHooks();
    const calls: unknown[] = [];
    const remove = hooks.on("test:hook", (data) => calls.push(data));
    hooks.notifyHooks("test:hook", { value: 1 });
    expect(calls).toEqual([{ value: 1 }]);

    remove();
    hooks.notifyHooks("test:hook", { value: 2 });
    expect(calls).toEqual([{ value: 1 }]);
  });

  it("handles double removal gracefully and only removes its own handler", () => {
    const hooks = createHooks();
    const remove = hooks.on("test", () => {});
    hooks.on("test", () => {});
    remove();
    expect(() => remove()).not.toThrow();
    expect(hooks.handlerCount("test")).toBe(1);
  });
});

// ── off() ─────────────────────────────────────────────────────────────────

describe("HookSystem.off()", () => {
  it("removes a specific handler by reference", () => {
    const hooks = createHooks();
    const handler1 = () => "first";
    const handler2 = () => "second";
    hooks.on("test:hook", handler1);
    hooks.on("test:hook", handler2);

    expect(hooks.off("test:hook", handler1)).toBe(true);
    expect(hooks.handlerCount("test:hook")).toBe(1);
  });

  it("returns false when handler not found or hook does not exist", () => {
    const hooks = createHooks();
    const handler = () => {};
    expect(hooks.off("test", handler)).toBe(false);
    expect(hooks.off("nonexistent", () => {})).toBe(false);
  });

  it("can remove multiple handlers independently", () => {
    const hooks = createHooks();
    const h1 = () => {};
    const h2 = () => {};
    const h3 = () => {};
    hooks.on("test", h1);
    hooks.on("test", h2);
    hooks.on("test", h3);
    expect(hooks.off("test", h2)).toBe(true);
    expect(hooks.handlerCount("test")).toBe(2);
    expect(hooks.off("test", h1)).toBe(true);
    expect(hooks.handlerCount("test")).toBe(1);
  });
});

// ── clear() ───────────────────────────────────────────────────────────────

describe("HookSystem.clear()", () => {
  it("clears a specific hook (including all handlers for it)", () => {
    const hooks = createHooks();
    hooks.on("test:hook", () => {});
    hooks.on("test:hook", () => {});
    hooks.on("other:hook", () => {});
    hooks.clear("test:hook");
    expect(hooks.handlerCount("test:hook")).toBe(0);
    expect(hooks.handlerCount("other:hook")).toBe(1);
  });

  it("clears all hooks when no name given", () => {
    const hooks = createHooks();
    hooks.on("test:hook", () => {});
    hooks.on("other:hook", () => {});
    hooks.clear();
    expect(hooks.hookNames().length).toBe(0);
  });

  it("is idempotent and safe on non-existent hooks", () => {
    const hooks = createHooks();
    hooks.clear("nonexistent");
    hooks.on("test", () => {});
    hooks.clear("test");
    hooks.clear("test");
    expect(hooks.handlerCount("test")).toBe(0);
    expect(hooks.handlerCount("nonexistent")).toBe(0);
  });
});

// ── notifyHooks() — unified fire-and-forget (handles both sync and async) ──

describe("notifyHooks()", () => {
  it("should fire async handlers without waiting", async () => {
    const hooks = createHooks();
    const results: unknown[] = [];
    hooks.on("test:hook", async (data) => {
      await new Promise((r) => setTimeout(r, 10));
      results.push((data as any).value);
    });
    hooks.notifyHooks("test:hook", { value: 1 });
    expect(results).toEqual([]);

    await new Promise((r) => setTimeout(r, 50));
    expect(results).toEqual([1]);
  });

  it("continues running other handlers after one fails", async () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", async () => {
      throw new Error("fail");
    });
    hooks.on("test", async () => {
      calls.push("second");
    });
    hooks.notifyHooks("test", {});
    // Wait for async handlers to settle
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual(["second"]);
  });

  it("handles sync errors in notifyHooks by catching and logging", async () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", () => {
      throw new Error("sync error in notifyHooks");
    });
    hooks.on("test", () => {
      calls.push("after");
    });
    // Errors are caught and logged, not thrown; later handlers still run
    hooks.notifyHooks("test", {});
    expect(calls).toEqual(["after"]);
  });

  it("handles both sync and async handlers together", async () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", () => {
      calls.push("sync");
    });
    hooks.on("test", async () => {
      await new Promise((r) => setTimeout(r, 10));
      calls.push("async");
    });
    hooks.notifyHooks("test", {});
    expect(calls).toContain("sync");
    // Wait for async to complete
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toContain("async");
  });

  it("processes handlers in order", async () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", () => {
      calls.push("first");
    });
    hooks.on("test", async () => {
      await new Promise((r) => setTimeout(r, 10));
      calls.push("second");
    });
    hooks.on("test", () => {
      calls.push("third");
    });
    hooks.notifyHooks("test", {});
    // Sync handlers run in order immediately
    expect(calls).toEqual(["first", "third"]);
    // Wait for async
    await new Promise((r) => setTimeout(r, 50));
    // Async handlers were started in order
    expect(calls).toContain("second");
  });
});

// ── notifyHooks() — awaited completion and parallel handlers ──────────────

describe("notifyHooks() — awaited semantics", () => {
  it("awaiting guarantees async handler side effects are complete", async () => {
    const hooks = createHooks();
    let mounted: unknown = null;
    hooks.on("test:hook", async () => {
      await new Promise((r) => setTimeout(r, 10));
      mounted = "value";
    });
    await hooks.notifyHooks("test:hook", {});
    expect(mounted).toBe("value");
  });

  it("runs async handlers in parallel (not sequentially)", async () => {
    const hooks = createHooks();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => (releaseFirst = r));
    hooks.on("test", async () => {
      order.push("first-start");
      await firstDone;
      order.push("first-end");
    });
    hooks.on("test", async () => {
      order.push("second-start");
      order.push("second-end");
    });
    const p = hooks.notifyHooks("test", {});
    // The no-await handler completes while the first is still pending:
    // sequential execution would show "second-start" only after "first-end".
    expect(order).toEqual(["first-start", "second-start", "second-end"]);
    releaseFirst();
    await p;
    expect(order).toEqual(["first-start", "second-start", "second-end", "first-end"]);
  });

  it("a failing async handler does not block the promise or other handlers", async () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", async () => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error("boom");
    });
    hooks.on("test", async () => {
      calls.push("ok");
    });
    await hooks.notifyHooks("test", {});
    expect(calls).toEqual(["ok"]);
  });

  it("unawaited calls keep fire-and-forget behavior", () => {
    const hooks = createHooks();
    const calls: string[] = [];
    hooks.on("test", () => calls.push("sync"));
    hooks.on("test", async () => {
      await new Promise((r) => setTimeout(r, 10));
      calls.push("async");
    });
    hooks.notifyHooks("test", {}); // intentionally not awaited
    expect(calls).toEqual(["sync"]);
  });
});

// ── runHookPipeline() ─────────────────────────────────────────────────────

describe("runHookPipeline()", () => {
  it("should run handlers sequentially and collect results", async () => {
    const hooks = createHooks();
    const order: string[] = [];
    hooks.on("test:hook", () => {
      order.push("a");
      return { result: "a" };
    });
    hooks.on("test:hook", () => {
      order.push("b");
      return { result: "b" };
    });
    const { results, data } = await hooks.runHookPipeline("test:hook", {});
    expect(order).toEqual(["a", "b"]);
    expect(results).toEqual([
      { result: { result: "a" }, source: null },
      { result: { result: "b" }, source: null },
    ]);
    // Last patch of the same field wins, in the payload.
    expect(data).toEqual({ result: "b" });
  });

  it("should stop early when shouldStop returns true", async () => {
    const hooks = createHooks();
    const calls: number[] = [];
    hooks.on("test", () => { calls.push(1); return { action: "continue" }; });
    hooks.on("test", () => { calls.push(2); return { action: "handled" }; });
    hooks.on("test", () => { calls.push(3); }); // never called
    const { stopped, results } = await hooks.runHookPipeline(
      "test",
      {},
      { shouldStop: (r: any) => r?.action === "handled" },
    );
    expect(stopped).toBe(true);
    expect(calls).toEqual([1, 2]);
    // Results include all handlers that ran before the stop
    expect(results).toHaveLength(2);
    expect(results[0]!.result).toEqual({ action: "continue" });
    expect(results[1]!.result).toEqual({ action: "handled" });
  });

  it("should pass mutable data through handlers", async () => {
    const hooks = createHooks();
    hooks.on("test:hook", (data: any) => {
      data.count = (data.count || 0) + 1;
    });
    hooks.on("test:hook", (data: any) => {
      data.count = (data.count || 0) + 1;
    });
    const { data } = await hooks.runHookPipeline("test:hook", { count: 0 });
    expect((data as any).count).toBe(2);
  });

  it("does not stop when shouldStop returns false", async () => {
    const hooks = createHooks();
    const calls: number[] = [];
    hooks.on("test", () => { calls.push(1); return { action: "continue" }; });
    hooks.on("test", () => { calls.push(2); return { action: "continue" }; });
    const result = await hooks.runHookPipeline(
      "test",
      {},
      { shouldStop: (r: any) => r.action === "handled" },
    );
    expect(calls).toEqual([1, 2]);
    expect(result.stopped).toBe(false);
  });

  it("returned fields are adopted into the payload, in place", async () => {
    const hooks = createHooks();
    hooks.on("test", () => ({ modelConfig: "m1" }));
    hooks.on("test", () => ({ messages: ["a"] }));
    const payload: Record<string, unknown> = { modelConfig: "m0", messages: [] };
    const { data } = await hooks.runHookPipeline("test", payload);
    // Two handlers patching different fields keep both patches.
    expect(data).toBe(payload);
    expect(payload).toEqual({ modelConfig: "m1", messages: ["a"] });
  });

  it("a field left undefined in the patch keeps the payload's value", async () => {
    const hooks = createHooks();
    hooks.on("test", () => ({ messages: undefined, modelConfig: "m1" }));
    const payload = { messages: ["keep"], modelConfig: "m0" };
    await hooks.runHookPipeline("test", payload);
    expect(payload).toEqual({ messages: ["keep"], modelConfig: "m1" });
  });

  it("a bare array is not a patch and leaves the payload alone", async () => {
    const hooks = createHooks();
    hooks.on("test", () => ["not", "a", "patch"]);
    const payload = { messages: ["orig"] };
    await hooks.runHookPipeline("test", payload);
    expect(payload).toEqual({ messages: ["orig"] });
  });

  it("payload is unchanged when no handler returns a value", async () => {
    const hooks = createHooks();
    hooks.on("test", () => {});
    hooks.on("test", () => {});
    const { data } = await hooks.runHookPipeline("test", { key: "value" });
    expect(data).toEqual({ key: "value" });
  });

  it("returns empty results when no handlers", async () => {
    const hooks = createHooks();
    const { results } = await hooks.runHookPipeline(
      "nonexistent:hook",
      { value: 1 },
    );
    expect(results).toEqual([]);
  });

  it("handles handler that throws — continues", async () => {
    const hooks = createHooks();
    hooks.on("test:hook", () => {
      throw new Error("handler error");
    });
    hooks.on("test:hook", () => ({ action: "continue" }));
    const { data } = await hooks.runHookPipeline("test:hook", {});
    expect(data).toEqual({ action: "continue" });
  });

  it("failOnError: true rethrows the handler error", async () => {
    const hooks = createHooks();
    hooks.on("gate:hook", () => {
      throw new Error("gate failed");
    });
    hooks.on("gate:hook", () => ({ action: "continue" }));
    await expect(
      hooks.runHookPipeline("gate:hook", {}, { failOnError: true }),
    ).rejects.toThrow("gate failed");
  });

  it("failOnError: true stops the pipeline — later handlers do not run", async () => {
    const hooks = createHooks();
    const ran: string[] = [];
    hooks.on("gate:hook", () => {
      ran.push("first");
      throw new Error("gate failed");
    });
    hooks.on("gate:hook", () => {
      ran.push("second");
      return { action: "block", result: "denied" };
    });
    await hooks
      .runHookPipeline("gate:hook", {}, { failOnError: true })
      .catch(() => {});
    expect(ran).toEqual(["first"]);
  });

  it("failOnError: true does not affect handlers that do not throw", async () => {
    const hooks = createHooks();
    hooks.on("gate:hook", () => ({ action: "continue" }));
    hooks.on("gate:hook", () => ({ action: "block", result: "denied" }));
    const { stopped, data } = await hooks.runHookPipeline(
      "gate:hook",
      {},
      { failOnError: true },
    );
    expect(stopped).toBe(false);
    expect(data).toEqual({ action: "block", result: "denied" });
  });

  it("handles async handlers in pipeline", async () => {
    const hooks = createHooks();
    hooks.on("test", async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { async: true };
    });
    const { results } = await hooks.runHookPipeline("test", {});
    expect((results[0]!.result as any).async).toBe(true);
  });

  it("shouldStop with null return value — does not stop", async () => {
    const hooks = createHooks();
    hooks.on("test", () => null);
    hooks.on("test", () => "second");
    const { stopped, results } = await hooks.runHookPipeline(
      "test",
      {},
      {
        shouldStop: (r) => r === null,
      },
    );
    expect(stopped).toBe(false);
    expect(results).toHaveLength(2);
  });

  it("empty pipeline returns empty results", async () => {
    const hooks = createHooks();
    const { results, stopped, data } = await hooks.runHookPipeline(
      "empty",
      { key: "value" },
    );
    expect(results).toEqual([]);
    expect(stopped).toBe(false);
    expect(data).toEqual({ key: "value" });
  });

  it("handlers can return undefined (not collected)", async () => {
    const hooks = createHooks();
    hooks.on("test", () => undefined);
    hooks.on("test", () => "value");
    const { results } = await hooks.runHookPipeline("test", {});
    expect(results).toHaveLength(1);
    expect(results[0]!.result).toBe("value");
  });
});

// ── handlerCount / hookNames ──────────────────────────────────────────────

describe("handlerCount / hookNames", () => {
  it("should return handler count for a hook", () => {
    const hooks = createHooks();
    expect(hooks.handlerCount("test:hook")).toBe(0);
    hooks.on("test:hook", () => {});
    expect(hooks.handlerCount("test:hook")).toBe(1);
    hooks.on("test:hook", () => {});
    expect(hooks.handlerCount("test:hook")).toBe(2);
  });

  it("should return all hook names", () => {
    const hooks = createHooks();
    expect(hooks.hookNames()).toEqual([]);
    hooks.on("test:hook", () => {});
    hooks.on("other:hook", () => {});
    const names = hooks.hookNames();
    expect(names).toContain("test:hook");
    expect(names).toContain("other:hook");
  });
});

// ── source tracking via pipeline results ──────────────────────────────────

describe("HookSystem — source tracking", () => {
  it("source is tracked in pipeline results when provided", async () => {
    const hooks = new HookSystem();
    hooks.on("test", () => ({ from: "ext1" }), "extension-1");
    hooks.on("test", () => ({ from: "ext2" }), "extension-2");
    const { results } = await hooks.runHookPipeline("test", {});
    expect(results[0]!.source).toBe("extension-1");
    expect(results[1]!.source).toBe("extension-2");
  });

  it("source is null in results when not provided", async () => {
    const hooks = new HookSystem();
    hooks.on("test", () => ({ value: 1 }));
    const { results } = await hooks.runHookPipeline("test", {});
    expect(results[0]!.source).toBeNull();
  });
});

// ── trace mode ────────────────────────────────────────────────────────────

describe("trace mode", () => {
  it("trace mode with stopped pipeline captures results and source", async () => {
    const hooks = createHooks();
    hooks.trace = true;
    hooks.on("test", () => ({ action: "handled" }), "ext1");
    const result = await hooks.runHookPipeline(
      "test",
      {},
      {
        shouldStop: (r: any) => r.action === "handled",
      },
    );
    expect(result.stopped).toBe(true);
    expect(result.results[0]!.source).toBe("ext1");
  });

  it("trace mode handles errors in handlers gracefully", async () => {
    const hooks = createHooks();
    hooks.trace = true;
    hooks.on(
      "test",
      () => {
        throw new Error("fail");
      },
      "ext1",
    );
    hooks.on("test", () => "recovered", "ext2");
    const { results } = await hooks.runHookPipeline("test", {});
    // First handler threw, second recovered - only second result captured
    expect(results).toHaveLength(1);
    expect(results[0]!.result).toBe("recovered");
  });

  it("trace getter/setter works", () => {
    const hooks = createHooks();
    expect(hooks.trace).toBe(false);
    hooks.trace = true;
    expect(hooks.trace).toBe(true);
    hooks.trace = { enabled: true };
    expect(hooks.trace).toEqual({ enabled: true });
  });
});

// ── createHooks ───────────────────────────────────────────────────────────

describe("createHooks", () => {
  it("returns a HookSystem instance", () => {
    const hooks = createHooks();
    expect(hooks).toBeInstanceOf(HookSystem);
  });

  it("each call returns a new instance", () => {
    const hooks1 = createHooks();
    const hooks2 = createHooks();
    expect(hooks1).not.toBe(hooks2);
    hooks1.on("test", () => {});
    expect(hooks2.handlerCount("test")).toBe(0);
  });
});

describe("HookSystem — Priority", () => {
  it("should call handlers based on priority (higher first)", () => {
    const hooks = createHooks();
    const order: string[] = [];
    hooks.on("test:hook", () => order.push("low"), { priority: 0 });
    hooks.on("test:hook", () => order.push("high"), { priority: 100 });
    hooks.on("test:hook", () => order.push("mid"), { priority: 50 });
    hooks.notifyHooks("test:hook", {});
    expect(order).toEqual(["high", "mid", "low"]);
  });

  it("should preserve registration order for equal priority", () => {
    const hooks = createHooks();
    const order: string[] = [];
    hooks.on("test:hook", () => order.push("first"), { priority: 10 });
    hooks.on("test:hook", () => order.push("second"), { priority: 10 });
    hooks.notifyHooks("test:hook", {});
    expect(order).toEqual(["first", "second"]);
  });

  it("should maintain priority after removing a handler", () => {
    const hooks = createHooks();
    const order: string[] = [];
    const remove = hooks.on("test:hook", () => order.push("mid"), { priority: 50 });
    hooks.on("test:hook", () => order.push("low"), { priority: 0 });
    hooks.on("test:hook", () => order.push("high"), { priority: 100 });
    
    remove();
    hooks.notifyHooks("test:hook", {});
    expect(order).toEqual(["high", "low"]);
  });
});

// ── hooksMap (exposed for testing) ────────────────────────────────────────

describe("hooksMap", () => {
  it("returns the internal handler map", () => {
    const hooks = new HookSystem();
    expect(hooks.hooksMap).toBeInstanceOf(Map);
    expect(hooks.hooksMap.size).toBe(0);

    hooks.on("test", () => "a");
    hooks.on("test", () => "b");
    hooks.on("other", () => "c");

    expect(hooks.hooksMap.size).toBe(2);
    expect(hooks.hooksMap.get("test")!.length).toBe(2);
    expect(hooks.hooksMap.get("other")!.length).toBe(1);
  });
});


// ── on() unknown hook name warning ────────────────────────────────────────

describe("HookSystem.on() — unknown hook name warning", () => {
  const logHooks = createHooks();
  const warnings: string[] = [];

  beforeAll(() => {
    logHooks.on("log", (data: { level: string; message: string }) => {
      if (data.level === "warn") warnings.push(data.message);
    });
    resetLoggerForTesting();
    initializeLogger({ hooks: logHooks, minLevel: "debug", target: "none" });
    // Flush any warns buffered before initialization (earlier tests in this
    // file) so only this describe's registrations are asserted.
    warnings.length = 0;
  });

  afterAll(() => {
    resetLoggerForTesting();
  });

  afterEach(() => {
    warnings.length = 0;
  });

  it("warns when a handler is registered for a hook core does not fire", () => {
    const hooks = createHooks();
    hooks.on("systemprompt:build", () => {});
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("systemprompt:build");
  });

  it("names the source when one is provided", () => {
    const hooks = createHooks();
    hooks.on("foo:bar", () => {}, "my-ext");
    expect(warnings[0]).toContain("my-ext");
    expect(warnings[0]).toContain("foo:bar");
  });

  it("does not warn for known core hooks", () => {
    const hooks = createHooks();
    hooks.on(HOOKS.TURN_START, () => {});
    hooks.on(HOOKS.TOOL_CALL, () => {});
    hooks.on(HOOKS.LOG, () => {});
    expect(warnings).toEqual([]);
  });

  it("warns once per unknown name, per registration", () => {
    const hooks = createHooks();
    hooks.on("a:b", () => {});
    hooks.on("c:d", () => {});
    expect(warnings.length).toBe(2);
    expect(warnings.some((w) => w.includes("a:b"))).toBe(true);
    expect(warnings.some((w) => w.includes("c:d"))).toBe(true);
  });

  it("still registers the handler (warning is a nudge, not a gate)", () => {
    const hooks = createHooks();
    const calls: unknown[] = [];
    hooks.on("my-ext:custom", (data) => calls.push(data));
    hooks.notifyHooks("my-ext:custom", { x: 1 });
    expect(calls).toEqual([{ x: 1 }]);
  });
});

describe("dispatch stamps (write-order canary)", () => {
  it("notifyHooks stamps the payload; readers get a number, handlers in one dispatch share it", async () => {
    const hooks = createHooks();
    const seqs: Array<number | undefined> = [];
    hooks.on("stamp:a", (data) => {
      seqs.push(hookDispatchSeq(data));
    });
    hooks.on("stamp:a", (data) => {
      seqs.push(hookDispatchSeq(data));
    });
    const payload = { v: 1 };
    await hooks.notifyHooks("stamp:a", payload);
    expect(seqs).toHaveLength(2);
    expect(typeof seqs[0]).toBe("number");
    expect(seqs[0]).toBe(seqs[1]); // one dispatch, one stamp
    const fresh: Record<string, unknown> = { v: 2 };
    await hooks.notifyHooks("stamp:a", fresh);
    expect(hookDispatchSeq(fresh)!).toBeGreaterThan(seqs[0]!); // monotonic across dispatches
    expect(hookDispatchSeq(payload)).toBe(seqs[0]); // payloads keep their own stamp
  });

  it("runHookPipeline stamps too", async () => {
    const hooks = createHooks();
    let seen: number | undefined;
    hooks.on("stamp:p", (data) => {
      seen = hookDispatchSeq(data);
      return undefined;
    });
    const payload = { list: [] as string[] };
    await hooks.runHookPipeline("stamp:p", payload);
    expect(typeof seen).toBe("number");
  });

  it("the stamp is invisible: non-enumerable, JSON- and spread-free", async () => {
    const hooks = createHooks();
    hooks.on("stamp:e", () => undefined);
    const payload: Record<string, unknown> = { v: 1 };
    await hooks.notifyHooks("stamp:e", payload);
    expect(Object.keys(payload)).toEqual(["v"]);
    expect(JSON.stringify(payload)).toBe('{"v":1}');
    expect({ ...payload }).toEqual({ v: 1 }); // toEqual compares symbol-keyed own props only when enumerable
    expect(hookDispatchSeq(payload)).toBeTypeOf("number");
  });

  it("unfired dispatches and odd payloads stay unstamped; readers never throw", async () => {
    const hooks = createHooks();
    const payload = { v: 1 };
    await hooks.notifyHooks("stamp:none", payload); // no handlers: no stamp
    expect(hookDispatchSeq(payload)).toBeUndefined();
    expect(hookDispatchSeq(undefined)).toBeUndefined();
    expect(hookDispatchSeq(null)).toBeUndefined();
    expect(hookDispatchSeq("str")).toBeUndefined();
    const frozen = Object.freeze({ v: 1 });
    hooks.on("stamp:f", () => undefined);
    await hooks.notifyHooks("stamp:f", frozen); // frozen payload: best-effort, no throw
    expect(hookDispatchSeq(frozen)).toBeUndefined();
  });
});
