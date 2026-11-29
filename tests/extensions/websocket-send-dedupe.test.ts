// Durable prompt admission: C2S send.clientMessageId is admitted once per
// session, a duplicate answers with the id's echo instead of a second
// enqueue, absent ids keep today's exact path, and a restart still dedupes
// via the durable log. Driven through routeMessage: stub registry, mock
// socket, real HOTDOG_SESSIONS_DIR for the log.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { MAX_SEEN_CLIENT_MESSAGE_IDS } from "@extensions/websocket/constants.ts";
import { s2cUserMessage } from "@extensions/websocket/wire-messages.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs } from "../mocks/websocket.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-send-dedupe-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = TMP;
});
afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  rmSync(TMP, { recursive: true, force: true });
});

let sidSeq = 0;
const freshSid = () => `dedupe-sid-${++sidSeq}`;

function stubRegistry(enqueueCalls: Array<{ sid: string; content: unknown; opts: unknown }>): any {
  return {
    getRow: () => undefined,
    touch: () => {},
    flushSocket: () => {},
    getSessionManager: () => ({
      isSessionRunning: () => false,
      getBus: () => undefined,
      interrupt: () => {},
      enqueue: (sid: string, content: unknown, opts: unknown) => {
        enqueueCalls.push({ sid, content, opts });
      },
    }),
  } as unknown as any;
}

const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;
const coreStub = { completion: undefined } as unknown as CoreContext;

async function send(
  msg: Record<string, unknown>,
  enqueueCalls: Array<{ sid: string; content: unknown; opts: unknown }>,
): Promise<Array<Record<string, unknown>>> {
  const ws = createWsMockWs();
  await routeMessage(ws, msg as any, stubRegistry(enqueueCalls), undefined, bridgeStub, coreStub);
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  return ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
}

/** Two sockets racing (tabs flushing on reconnect): both admits hit the
 *  (session, id) decision while the durable-log seed is still in flight. */
async function sendConcurrently(
  msg: Record<string, unknown>,
  enqueueCalls: Array<{ sid: string; content: unknown; opts: unknown }>,
): Promise<Array<Array<Record<string, unknown>>>> {
  const sockets = [createWsMockWs(), createWsMockWs()];
  await Promise.all(
    sockets.map((ws) =>
      routeMessage(ws, msg as any, stubRegistry(enqueueCalls), undefined, bridgeStub, coreStub),
    ),
  );
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  return sockets.map((ws) => ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>));
}

describe("clientMessageId admission", () => {
  it("a duplicate id admits once: second sight is a settling echo, not an enqueue", async () => {
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const sid = freshSid();
    const first = await send({ type: C2S.SEND, sessionId: sid, content: "ship it", clientMessageId: "c-1" }, calls);
    expect(first).toEqual([]); // live accepts are silent: the turn's echo rides the bus
    const second = await send({ type: C2S.SEND, sessionId: sid, content: "ship it", clientMessageId: "c-1" }, calls);
    expect(calls).toHaveLength(1); // admitted exactly once
    expect(second).toHaveLength(1);
    expect(second[0]).toEqual({
      type: S2C.USER_MESSAGE,
      sessionId: sid,
      content: "ship it",
      clientMessageId: "c-1",
    });
  });

  it("the id rides the enqueue opts (and the steering posture keeps)", async () => {
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    await send({ type: C2S.SEND, sessionId: freshSid(), content: "steer me", steering: true, clientMessageId: "c-2" }, calls);
    expect(calls[0]!.opts).toEqual({ steering: true, clientMessageId: "c-2" });
  });

  it("absent id: today's exact path, every time, nothing echoed", async () => {
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const sid = freshSid();
    const a = await send({ type: C2S.SEND, sessionId: sid, content: "one" }, calls);
    const b = await send({ type: C2S.SEND, sessionId: sid, content: "one" }, calls);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(calls).toHaveLength(2); // CLI/rpc/legacy re-sends were never deduped
    expect(calls.map((c) => c.opts)).toEqual([undefined, undefined]);
  });

  it("the same id on two sessions admits independently", async () => {
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    await send({ type: C2S.SEND, sessionId: freshSid(), content: "a", clientMessageId: "shared" }, calls);
    await send({ type: C2S.SEND, sessionId: freshSid(), content: "a", clientMessageId: "shared" }, calls);
    expect(calls).toHaveLength(2);
  });

  it("eviction-window honesty: an id pushed out of the live window admits again", async () => {
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const sid = freshSid();
    // Fill the window, then one id past it: the overflow admission evicts
    // the oldest (w-0) first.
    for (let i = 0; i <= MAX_SEEN_CLIENT_MESSAGE_IDS; i++) {
      await send({ type: C2S.SEND, sessionId: sid, content: `m${i}`, clientMessageId: `w-${i}` }, calls);
    }
    expect(calls).toHaveLength(MAX_SEEN_CLIENT_MESSAGE_IDS + 1);
    // The evicted id (no durable log for this session) is indistinguishable
    // from a new prompt and rides the queue again.
    await send({ type: C2S.SEND, sessionId: sid, content: "m0", clientMessageId: "w-0" }, calls);
    expect(calls).toHaveLength(MAX_SEEN_CLIENT_MESSAGE_IDS + 2);
    // A recent id is still inside the window.
    await send({ type: C2S.SEND, sessionId: sid, content: "m-last", clientMessageId: `w-${MAX_SEEN_CLIENT_MESSAGE_IDS}` }, calls);
    expect(calls).toHaveLength(MAX_SEEN_CLIENT_MESSAGE_IDS + 2);
  });

  it("restart dedupe: an id already persisted on a log INPUT entry is refused", async () => {
    // Fresh daemon: no live state; admission seeds from the durable log.
    const sid = "durable-dedupe-log";
    writeFileSync(
      join(TMP, `${sid}.jsonl`),
      JSON.stringify({
        ts: "2026-11-29T00:00:00.000Z",
        session_id: sid,
        role: "user",
        source: "input",
        v: 2,
        content: "already shipped",
        origin: "user",
        clientMessageId: "flushed-1",
      }) + "\n",
    );
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const messages = await send({ type: C2S.SEND, sessionId: sid, content: "already shipped", clientMessageId: "flushed-1" }, calls);
    expect(calls).toHaveLength(0);
    expect(messages[0]).toMatchObject({ type: S2C.USER_MESSAGE, sessionId: sid, clientMessageId: "flushed-1" });
  });

  it("the seed is shared in-flight: concurrent admits of a log-persisted id admit zero", async () => {
    // Two tabs flushing the same reconnect window: neither may admit against
    // the pre-seed empty set while the first one's log read is still open.
    const sid = "concurrent-dedupe-log";
    writeFileSync(
      join(TMP, `${sid}.jsonl`),
      JSON.stringify({
        ts: "2026-11-29T00:00:00.000Z",
        session_id: sid,
        role: "user",
        source: "input",
        v: 2,
        content: "already shipped",
        origin: "user",
        clientMessageId: "raced-1",
      }) + "\n",
    );
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const perSocket = await sendConcurrently(
      { type: C2S.SEND, sessionId: sid, content: "already shipped", clientMessageId: "raced-1" },
      calls,
    );
    expect(calls).toHaveLength(0); // both refuse on the durable log
    for (const messages of perSocket) {
      expect(messages[0]).toMatchObject({ type: S2C.USER_MESSAGE, sessionId: sid, clientMessageId: "raced-1" });
    }
  });

  it("concurrent duplicate with no log: exactly one admit, the loser settles on the echo", async () => {
    const sid = freshSid();
    const calls: Array<{ sid: string; content: unknown; opts: unknown }> = [];
    const perSocket = await sendConcurrently(
      { type: C2S.SEND, sessionId: sid, content: "double flush", clientMessageId: "raced-2" },
      calls,
    );
    expect(calls).toHaveLength(1);
    const echoed = perSocket.flat().filter((m) => m.type === S2C.USER_MESSAGE);
    expect(echoed).toHaveLength(1);
  });

  it("s2cUserMessage: the id is additive, absent means byte-identical legacy frames", () => {
    expect(s2cUserMessage("s", { content: "hi" })).toEqual({
      type: S2C.USER_MESSAGE,
      sessionId: "s",
      content: "hi",
    });
    expect(s2cUserMessage("s", { content: "hi", clientMessageId: "c" })).toEqual({
      type: S2C.USER_MESSAGE,
      sessionId: "s",
      content: "hi",
      clientMessageId: "c",
    });
  });
});
