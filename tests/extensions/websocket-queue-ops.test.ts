// queueCancel/queueEdit routing: thin wire faces over the bus's addressed
// ops. The handler answers correlated by requestId, never mutates the queue
// itself, and refuses honestly when the id addresses nothing queued.

import { describe, it, expect } from "bun:test";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { MessageBus } from "@core/session/message-bus.ts";
import type { AuthMiddleware } from "@extensions/websocket/auth.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs } from "../mocks/websocket.ts";

function stubBus(): { registry: any; bus: MessageBus } {
  const bus = new MessageBus({
    sessionManager: { getAgent: () => null } as any,
    sink: { emit: () => {} },
  });
  const registry = {
    getRow: () => undefined,
    getSessionManager: () => ({ getBus: () => bus }),
  } as unknown as any;
  return { registry, bus };
}

const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  remove: () => {},
  clear: () => {},
} as unknown as WebSocketQuestionBridge;
const coreStub = { completion: undefined } as unknown as CoreContext;

async function send(
  frame: Record<string, unknown>,
  registry: any,
): Promise<Array<Record<string, unknown>>> {
  const ws = createWsMockWs();
  await routeMessage(ws, frame as any, registry, undefined as unknown as AuthMiddleware, bridgeStub, coreStub);
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  return ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
}

describe("queueCancel routing", () => {
  it("cancels the addressed item and answers ok, correlated", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    bus.enqueue("two");
    const replies = await send(
      { type: C2S.QUEUE_CANCEL, sessionId: "s1", id: "q1", requestId: 11 },
      registry,
    );
    expect(replies).toEqual([
      { type: S2C.QUEUE_OP_RESULT, sessionId: "s1", requestId: 11, ok: true },
    ]);
    expect(bus.queue).toEqual(["two"]);
  });

  it("refuses an id that addresses nothing, honestly", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    const replies = await send(
      { type: C2S.QUEUE_CANCEL, sessionId: "s1", id: "q9", requestId: 12 },
      registry,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.ok).toBe(false);
    expect(typeof replies[0]!.error).toBe("string");
    expect(bus.queue).toEqual(["one"]);
  });

  it("a frame without an id gets no answer and touches nothing", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    const replies = await send({ type: C2S.QUEUE_CANCEL, sessionId: "s1" }, registry);
    expect(replies).toEqual([]);
    expect(bus.queue).toEqual(["one"]);
  });
});

describe("queueEdit routing", () => {
  it("replaces the addressed item in place and answers ok", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    bus.enqueue("two");
    const replies = await send(
      { type: C2S.QUEUE_EDIT, sessionId: "s1", id: "q2", content: "TWO", requestId: 13 },
      registry,
    );
    expect(replies).toEqual([
      { type: S2C.QUEUE_OP_RESULT, sessionId: "s1", requestId: 13, ok: true },
    ]);
    expect(bus.queue).toEqual(["one", "TWO"]);
  });

  it("refuses an empty replacement and changes nothing", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    const replies = await send(
      { type: C2S.QUEUE_EDIT, sessionId: "s1", id: "q1", content: "   ", requestId: 14 },
      registry,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.ok).toBe(false);
    expect(replies[0]!.error).toMatch(/empty/i);
    expect(bus.queue).toEqual(["one"]);
  });

  it("refuses an id that addresses nothing queued", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("one");
    const replies = await send(
      { type: C2S.QUEUE_EDIT, sessionId: "s1", id: "q9", content: "x", requestId: 15 },
      registry,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.ok).toBe(false);
    expect(bus.queue).toEqual(["one"]);
  });
});

describe("system notice refusal (wire face)", () => {
  it("a system notice id gets the honest refusal, cancel and edit alike", async () => {
    const { registry, bus } = stubBus();
    bus.enqueue("## Task t1 completed\ndone", { source: "harness", steering: true, system: true });
    const sysId = bus.queueItems[0]!.id!;
    const cancels = await send(
      { type: C2S.QUEUE_CANCEL, sessionId: "s1", id: sysId, requestId: 16 },
      registry,
    );
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.ok).toBe(false);
    expect(typeof cancels[0]!.error).toBe("string");
    const edits = await send(
      { type: C2S.QUEUE_EDIT, sessionId: "s1", id: sysId, content: "x", requestId: 17 },
      registry,
    );
    expect(edits).toHaveLength(1);
    expect(edits[0]!.ok).toBe(false);
    // The notice is untouched: still queued, still not addressable.
    expect(bus.queue).toHaveLength(1);
  });
});