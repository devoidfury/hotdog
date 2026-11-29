// editResend routing: the id is the address, so every refusal path answers
// correlated, cuts nothing and enqueues nothing; only the accepted path
// rewinds and re-runs.

import { describe, it, expect } from "bun:test";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S } from "@extensions/websocket/protocol.ts";
import { Message } from "@core/context/message.ts";
import { MessageBus } from "@core/session/message-bus.ts";
import type { AuthMiddleware } from "@extensions/websocket/auth.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs, makeWsMockAgent } from "../mocks/websocket.ts";

function msg(role: string, content: string, extra: Record<string, unknown> = {}): Message {
  return new Message({ role, content, ...extra } as ConstructorParameters<typeof Message>[0]);
}

/** sys / u1(#1,cid-1) / a1(#2) / u2(#3,cid-2) / a2(#4) */
function convo(): Message[] {
  return [
    msg("system", "sys prompt"),
    msg("user", "u1", { clientMessageId: "cid-1" }),
    msg("assistant", "a1"),
    msg("user", "u2", { clientMessageId: "cid-2" }),
    msg("assistant", "a2"),
  ];
}

interface StubOpts {
  messages?: Message[];
  /** Idle at the guard; `flipRunningAfterRewind` models a run that starts
   *  while the rewind checkpoint writes. */
  running?: boolean;
  flipRunningAfterRewind?: boolean;
  rowKind?: string;
  /** The agent has no rewindContext seam at all. */
  noRewind?: boolean;
  /** A real bus stands behind getBus (the queue-aware gate reads it). */
  bus?: MessageBus;
}

function stub(opts: StubOpts = {}) {
  const calls = {
    enqueues: [] as Array<{ sid: string; content: unknown; opts: unknown }>,
    rewinds: [] as Message[][],
  };
  let running = opts.running === true;
  const agent = makeWsMockAgent({
    getMessages: () => opts.messages ?? convo(),
    ...(opts.noRewind
      ? {}
      : {
          rewindContext: async (kept: Message[]) => {
            calls.rewinds.push(kept);
            if (opts.flipRunningAfterRewind) running = true;
          },
        }),
  });
  const registry = {
    getRow: () => (opts.rowKind ? { kind: opts.rowKind } : undefined),
    touch: () => {},
    broadcast: () => {},
    get: () => null,
    getSessionManager: () => ({
      isSessionRunning: () => running,
      getAgentBySessionId: () => agent,
      getBus: () => opts.bus,
      enqueue: (sid: string, content: unknown, o: unknown) => {
        calls.enqueues.push({ sid, content, opts: o });
      },
    }),
  } as unknown as any;
  return { registry, calls };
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

const frame = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: C2S.EDIT_RESEND,
  sessionId: "s1",
  clientMessageId: "cid-1",
  content: "edited text",
  requestId: 7,
  ...over,
});

describe("editResend: the accepted path", () => {
  it("rewinds to the prompt's cut-point and enqueues under a FRESH id", async () => {
    const { registry, calls } = stub();
    const replies = await send(frame(), registry);

    expect(calls.rewinds).toHaveLength(1);
    // The addressed prompt itself is gone: kept ends at the system prefix.
    expect(calls.rewinds[0]!.map((m) => m.content)).toEqual(["sys prompt"]);
    expect(calls.enqueues).toHaveLength(1);
    expect(calls.enqueues[0]!.sid).toBe("s1");
    expect(calls.enqueues[0]!.content).toBe("edited text");
    const fresh = (calls.enqueues[0]!.opts as { clientMessageId?: string }).clientMessageId;
    expect(typeof fresh).toBe("string");
    expect(fresh).not.toBe("cid-1");
    expect(replies).toEqual([
      { type: "editResendResult", sessionId: "s1", requestId: 7, ok: true, clientMessageId: fresh },
    ]);
  });

  it("cutting a later prompt keeps through the PREVIOUS visible message", async () => {
    const { registry, calls } = stub();
    await send(frame({ clientMessageId: "cid-2", requestId: 8 }), registry);
    expect(calls.rewinds[0]!.map((m) => m.content)).toEqual([
      "sys prompt", "u1", "a1",
    ]);
    expect(calls.enqueues).toHaveLength(1);
  });

  it("a repeated id resolves the LAST occurrence: the newest row on screen", async () => {
    // The row clicked is the row the user sees; cutting the OLD occurrence
    // would silently drop the newer answered one.
    const messages = [
      msg("system", "sys"),
      msg("user", "old ask", { clientMessageId: "dup" }),
      msg("assistant", "answer old"),
      msg("user", "new ask", { clientMessageId: "dup" }),
      msg("assistant", "answer new"),
    ];
    const { registry, calls } = stub({ messages });
    const replies = await send(frame({ clientMessageId: "dup" }), registry);
    expect(calls.rewinds[0]!.map((m) => m.content)).toEqual(["sys", "old ask", "answer old"]);
    expect(calls.enqueues).toHaveLength(1);
    expect(replies[0]!.ok).toBe(true);
  });

  it("a mid-run refusal cuts nothing, enqueues nothing, and says why", async () => {
    const { registry, calls } = stub({ running: true });
    const replies = await send(frame(), registry);
    expect(calls.rewinds).toHaveLength(0);
    expect(calls.enqueues).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.ok).toBe(false);
    expect(replies[0]!.requestId).toBe(7);
    expect(String(replies[0]!.errorText)).toContain("running");
  });

  it("a run starting mid-checkpoint never refuses after the cut (the edit enqueues; bus order)", async () => {
    // Past the final gate the cut->enqueue block is atomic: a run that
    // starts during the checkpoint simply queues beside the edited prompt.
    const { registry, calls } = stub({ flipRunningAfterRewind: true });
    const replies = await send(frame(), registry);
    expect(calls.rewinds).toHaveLength(1);
    expect(calls.enqueues).toHaveLength(1);
    expect(calls.enqueues[0]!.content).toBe("edited text");
    expect(replies[0]!.ok).toBe(true);
  });
});

describe("editResend: honest refusals", () => {
  it("a worker sid is refused and nothing moves", async () => {
    const { registry, calls } = stub({ rowKind: "worker" });
    const replies = await send(frame(), registry);
    expect(calls.rewinds).toHaveLength(0);
    expect(calls.enqueues).toHaveLength(0);
    expect(replies[0]!.ok).toBe(false);
    expect(String(replies[0]!.errorText)).toContain("Subagent");
  });

  it("an unknown (or absent) id is refused with zero side effects", async () => {
    const { registry, calls } = stub();
    const replies = await send(frame({ clientMessageId: "never-sent" }), registry);
    expect(calls.rewinds).toHaveLength(0);
    expect(calls.enqueues).toHaveLength(0);
    expect(replies[0]!.ok).toBe(false);
    expect(String(replies[0]!.errorText)).toContain("not addressable");

    // A frame with no id at all is dropped: nothing to correlate, nothing sent.
    const idle = stub();
    const bare = await send({ type: C2S.EDIT_RESEND, sessionId: "s1", content: "x", requestId: 9 }, idle.registry);
    expect(bare).toHaveLength(0);
    expect(idle.calls.enqueues).toHaveLength(0);
  });

  it("an empty edit is refused before any cut", async () => {
    const { registry, calls } = stub();
    const replies = await send(frame({ content: "   " }), registry);
    expect(calls.rewinds).toHaveLength(0);
    expect(replies[0]!.ok).toBe(false);
    expect(String(replies[0]!.errorText)).toContain("empty");
  });

  it("an agent without the rewind seam refuses instead of throwing", async () => {
    const { registry, calls } = stub({ noRewind: true });
    const replies = await send(frame(), registry);
    expect(calls.enqueues).toHaveLength(0);
    expect(replies[0]!.ok).toBe(false);
    expect(String(replies[0]!.errorText)).toContain("No live session");
  });

  it("the resolver's MessageCutError text rides the reply verbatim", async () => {
    // The cut boundary (the previous visible message, #1) holds an UNANSWERED
    // tool call: the user gets the resolver's own sentence, not a paraphrase.
    const dangling = new Message({
      role: "assistant",
      content: "let me run something",
      toolCalls: [{ id: "t1", type: "function", function: { name: "bash", arguments: "{}" } }],
    } as ConstructorParameters<typeof Message>[0]);
    const messages = [msg("system", "sys"), dangling, msg("user", "u2", { clientMessageId: "cid-2" })];
    const { registry, calls } = stub({ messages });
    const replies = await send(frame({ clientMessageId: "cid-2" }), registry);
    expect(calls.rewinds).toHaveLength(0);
    expect(calls.enqueues).toHaveLength(0);
    expect(String(replies[0]!.errorText)).toContain("unanswered tool call");
  });
});

describe("editResend: one edit per session at a time", () => {
  // Live-shaped stub: a REAL MessageBus behind getBus (the queue-aware gate
  // reads it), a context the rewind actually replaces, and a checkpoint that
  // holds until told -- so a second frame lands mid-checkpoint of the first.
  function liveStub() {
    let context = convo();
    const calls = {
      enqueues: [] as Array<{ sid: string; content: unknown; opts: unknown }>,
      rewinds: [] as Message[][],
    };
    let settleCheckpoint: (() => void) | null = null;
    const bus = new MessageBus({
      sessionManager: { getAgent: () => null } as never,
      sink: { emit: () => {} } as never,
    });
    const agent = makeWsMockAgent({
      getMessages: () => context,
      // rewindContext lives on Agent, not the AgentLike seam.
      ...{
        rewindContext: (kept: Message[]) => {
          calls.rewinds.push(kept);
          context = kept;
          return new Promise<void>((resolve) => {
            settleCheckpoint = resolve;
          });
        },
      },
    });
    const registry = {
      getRow: () => undefined,
      touch: () => {},
      broadcast: () => {},
      get: () => null,
      getSessionManager: () => ({
        isSessionRunning: () => false,
        getAgentBySessionId: () => agent,
        getBus: () => bus,
        enqueue: (sid: string, content: unknown, o: unknown) => {
          calls.enqueues.push({ sid, content, opts: o });
          bus.enqueue(content as string, o as { clientMessageId?: string });
        },
      }),
    } as unknown as any;
    return {
      registry,
      calls,
      bus,
      context: () => context,
      settle: () => {
        const s = settleCheckpoint;
        settleCheckpoint = null;
        s?.();
      },
    };
  }

  /** Route one frame WITHOUT awaiting it: the point is the interleaving. */
  function fire(registry: any, over: Record<string, unknown> = {}) {
    const ws = createWsMockWs();
    const p = routeMessage(
      ws,
      frame(over) as any,
      registry,
      undefined as unknown as AuthMiddleware,
      bridgeStub,
      coreStub,
    );
    return {
      p,
      replies: () => ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>),
    };
  }
  const tick = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it("two concurrent editResends: one ok, one honest refusal, ONE cut, ONE enqueue", async () => {
    const s = liveStub();
    const a = fire(s.registry, { clientMessageId: "cid-2" });
    const b = fire(s.registry, { clientMessageId: "cid-2", requestId: 8 });
    await b.p;
    await tick();
    // B lands while A is mid-checkpoint: honest refusal, nothing touched.
    expect(b.replies()).toEqual([
      {
        type: "editResendResult",
        sessionId: "s1",
        requestId: 8,
        ok: false,
        errorText: "Another edit is landing on this session; nothing was sent.",
      },
    ]);
    expect(s.calls.rewinds).toHaveLength(1);
    expect(s.calls.enqueues).toHaveLength(1);
    s.settle();
    await a.p;
    expect(a.replies()[0]!.ok).toBe(true);
    const fresh = a.replies()[0]!.clientMessageId as string;
    // The context was cut ONCE, by A alone.
    expect(s.context().map((m) => m.content)).toEqual(["sys prompt", "u1", "a1"]);
    expect(s.bus.queue).toEqual(["edited text"]);
    expect(s.bus.queueItems[0]!.clientMessageId).toBe(fresh);
  });

  it("the claim releases: after the ok and the refusal, the next edit lands", async () => {
    const s = liveStub();
    const a = fire(s.registry, { clientMessageId: "cid-2" });
    const b = fire(s.registry, { clientMessageId: "cid-2", requestId: 8 });
    await b.p;
    s.settle();
    await a.p;
    // A's ok and B's refusal both freed the slot: cid-1 (kept in A's cut)
    // is editable again, end to end.
    s.bus.queue = [];
    const c = fire(s.registry, { clientMessageId: "cid-1", requestId: 9 });
    await tick();
    s.settle();
    await c.p;
    expect(c.replies()[0]!.ok).toBe(true);
    expect(typeof c.replies()[0]!.clientMessageId).toBe("string");
    expect(s.calls.rewinds).toHaveLength(2);
    expect(s.calls.enqueues).toHaveLength(2);
  });

  it("edit vs a queued legacy send: refused, naming the queued prompt, nothing cut", async () => {
    const s = liveStub();
    // A no-id send enqueued in the same drain is queued-but-UNSTARTED:
    // isRunning is still false, so only a queue-aware gate catches that a
    // rewind here would cut the history that prompt runs on.
    s.bus.enqueue("legacy prompt waiting");
    const a = fire(s.registry);
    await a.p;
    await tick();
    expect(s.calls.rewinds).toHaveLength(0);
    expect(s.calls.enqueues).toHaveLength(0);
    expect(a.replies()[0]!.ok).toBe(false);
    expect(String(a.replies()[0]!.errorText)).toContain("legacy prompt waiting");
    expect(s.bus.queue).toEqual(["legacy prompt waiting"]);
  });
});
