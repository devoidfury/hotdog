// C2S complete + the additive respectIgnores field: exactly boolean false
// rides into the CompletionContext; absent, true, and non-booleans leave it
// byte-identical to what legacy clients built.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import type { CompletionContext } from "@core/completion.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import { createWsMockWs } from "../mocks/websocket.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-complete-ctx-"));

// A completion service double that records every ctx it is asked about and
// answers one honest option (so the reply frame is real).
const seenCtxs: CompletionContext[] = [];
const completionDouble = {
  register: () => () => {},
  request: async (ctx: CompletionContext) => {
    seenCtxs.push(ctx);
    return [{ value: "/model" }];
  },
  handlerCount: () => 0,
  clear: () => {},
};

const agent = { sessionId: "s1", commandRegistry: { names: () => ["model"] } };
const registry = { get: (id: string) => (id === "s1" ? { agent } : undefined) } as never;
const core = { completion: completionDouble } as unknown as CoreContext;

const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;

async function complete(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ws = createWsMockWs();
  await routeMessage(ws, { type: C2S.COMPLETE, sessionId: "s1", requestId: 1, line: "Read @sr", cursorPos: 9, ...msg } as never, registry, undefined, bridgeStub, core);
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  expect(ws.messages).toHaveLength(1);
  return JSON.parse(ws.messages[0]!) as Record<string, unknown>;
}

beforeAll(() => {
  seenCtxs.length = 0;
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("complete respectIgnores round-trip", () => {
  it("respectIgnores: false lands on the CompletionContext the providers receive", async () => {
    const reply = await complete({ respectIgnores: false });
    expect(reply.type).toBe(S2C.COMPLETIONS);
    expect(reply.requestId).toBe(1);
    const ctx = seenCtxs.at(-1)!;
    expect(ctx.respectIgnores).toBe(false);
    expect(ctx.line).toBe("Read @sr");
    expect("respectIgnores" in ctx).toBe(true);
  });

  it("legacy-absent = respects: the ctx field stays ABSENT (byte-identical to today's ctx)", async () => {
    const reply = await complete({});
    expect(reply.type).toBe(S2C.COMPLETIONS);
    const ctx = seenCtxs.at(-1)!;
    expect("respectIgnores" in ctx).toBe(false);
  });

  it("only boolean false rides: true and non-booleans keep the legacy ctx", async () => {
    for (const v of [true, "false", 0, null, {}]) {
      await complete({ respectIgnores: v });
      expect("respectIgnores" in seenCtxs.at(-1)!).toBe(false);
    }
  });

  it("the reply payload and correlation are untouched by the field", async () => {
    const withField = await complete({ respectIgnores: false, requestId: 7 });
    const legacy = await complete({ requestId: 7 });
    expect(withField.options).toEqual(legacy.options);
    expect(withField.sessionId).toBe("s1");
    expect(withField.prefix).toBe(legacy.prefix);
  });
});
