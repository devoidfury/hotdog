import { describe, it, expect } from "bun:test";
import { createHooks, HOOKS } from "@core/hooks.ts";
import { applyContentFilter, type ContentChannel } from "@core/content-filter.ts";

describe("content-filter core primitive", () => {
  it("HOOKS.CONTENT_FILTER is the content:filter channel hook", () => {
    expect(HOOKS.CONTENT_FILTER).toBe("content:filter");
  });

  it("applyContentFilter is identity when no handlers are registered", () => {
    const hooks = createHooks();
    const value = { a: "raw", nested: { b: 1 } };
    expect(applyContentFilter(hooks, "model.request", value, { x: 1 })).toBe(value);
  });

  it("composes handlers sequentially in priority order and adopts partial patches", () => {
    const hooks = createHooks();
    const seen: string[] = [];
    hooks.on(
      HOOKS.CONTENT_FILTER,
      (p: any) => {
        seen.push(`low:${p.value}`);
        return { value: `${p.value}-low` };
      },
      { priority: 1 },
    );
    hooks.on(
      HOOKS.CONTENT_FILTER,
      (p: any) => {
        seen.push(`high:${p.value}`);
        return { value: `${p.value}-high` };
      },
      { priority: 10 },
    );
    hooks.on(
      HOOKS.CONTENT_FILTER,
      (p: any) => {
        seen.push(`mid:${p.value}`);
        return undefined;
      },
      { priority: 5 },
    );
    hooks.on(
      HOOKS.CONTENT_FILTER,
      (p: any) => {
        seen.push(`last:${p.value}`);
        return { value: undefined, channel: p.channel };
      },
      { priority: -1 },
    );
    const out = applyContentFilter(hooks, "ui.event", "start", { type: "user_message" });
    expect(seen).toEqual(["high:start", "mid:start-high", "low:start-high", "last:start-high-low"]);
    expect(out).toBe("start-high-low");
  });

  it("adopts only defined fields; a primitive return is ignored", () => {
    const hooks = createHooks();
    hooks.on(HOOKS.CONTENT_FILTER, () => ({ value: "patched" }) as any);
    hooks.on(HOOKS.CONTENT_FILTER, () => "ignored" as any);
    expect(applyContentFilter(hooks, "diagnostic", "raw")).toBe("patched");
  });

  it("rejects a Promise returned by a sync handler and aborts the chain", () => {
    const hooks = createHooks();
    let laterCalled = false;
    hooks.on(HOOKS.CONTENT_FILTER, (async () => ({ value: "async" })) as any);
    hooks.on(HOOKS.CONTENT_FILTER, () => {
      laterCalled = true;
      return { value: "later" };
    });
    expect(() => applyContentFilter(hooks, "model.request", { secret: "x" })).toThrow(/Promise/);
    expect(laterCalled).toBe(false);
  });

  it("propagates a throwing handler (fail closed) and never continues", () => {
    const hooks = createHooks();
    let laterCalled = false;
    hooks.on(HOOKS.CONTENT_FILTER, () => {
      throw new Error("filter boom");
    });
    hooks.on(HOOKS.CONTENT_FILTER, () => {
      laterCalled = true;
      return { value: "fallback" };
    });
    expect(() => applyContentFilter(hooks, "session.log", { content: "raw" })).toThrow("filter boom");
    expect(laterCalled).toBe(false);
  });

  it("runHookPipelineSync is fail-closed under failOnError and rejects promises", () => {
    const hooks = createHooks();
    hooks.on("sync:test" as string, () => {
      throw new Error("sync boom");
    });
    expect(() =>
      hooks.runHookPipelineSync("sync:test" as string, { x: 1 }, { failOnError: true }),
    ).toThrow("sync boom");
    expect(() =>
      hooks.runHookPipelineSync("sync:test" as string, { x: 1 }),
    ).toThrow("sync boom");

    const h2 = createHooks();
    h2.on(HOOKS.CONTENT_FILTER, (async () => {}) as any);
    expect(() => h2.runHookPipelineSync(HOOKS.CONTENT_FILTER, { channel: "log", value: "x" })).toThrow(
      /Promise/,
    );
  });

  it("handlers receive the generic payload shape only (channel/value/meta)", () => {
    const hooks = createHooks();
    let received: any = null;
    hooks.on(HOOKS.CONTENT_FILTER, (p: any) => {
      received = { channel: p.channel, value: p.value, meta: p.meta };
      return { value: "ok" };
    });
    const meta = { protocolId: "openai", modelName: "prov/m", sessionId: "s1" };
    applyContentFilter(hooks, "model.request" as ContentChannel, { messages: [] }, meta);
    expect(received.channel).toBe("model.request");
    expect(received.value).toEqual({ messages: [] });
    expect(received.meta).toEqual(meta);
  });

  it("keeps unknown channels as data (the primitive does not validate channel names)", () => {
    const hooks = createHooks();
    let seenChannel = "";
    hooks.on(HOOKS.CONTENT_FILTER, (p: any) => {
      seenChannel = p.channel;
      return { value: p.value };
    });
    const out = applyContentFilter(hooks, "custom.channel" as ContentChannel, "v");
    expect(seenChannel).toBe("custom.channel");
    expect(out).toBe("v");
  });
});
