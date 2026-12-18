// createSession fanout: the requester's sessionCreated keeps attach
// semantics (no flag), while the broadcast to every OTHER socket carries
// `notify: true` -- the flag that stops a peer tab's client from stealing
// its current view. Harness idioms follow websocket-session-dismiss.test.ts
// (routeMessage over a real SessionRegistry, temp HOTDOG_SESSIONS_DIR).

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import { SessionRegistry } from "@extensions/websocket/session-registry.ts";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { closeSessionIndex } from "@core/session/session-index.ts";
import type { AgentLike } from "@core/session/index.ts";
import type { AuthMiddleware } from "@extensions/websocket/auth.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs, makeWsMockAgent } from "../mocks/websocket.ts";

const authStub = undefined as unknown as AuthMiddleware;
const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;
const coreStub = { completion: undefined } as unknown as CoreContext;

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-session-created-notify-"));
let prevSessionsDir: string | undefined;

beforeAll(() => {
  prevSessionsDir = process.env.HOTDOG_SESSIONS_DIR;
  process.env.HOTDOG_SESSIONS_DIR = TMP;
});

afterAll(() => {
  closeSessionIndex();
  if (prevSessionsDir === undefined) delete process.env.HOTDOG_SESSIONS_DIR;
  else process.env.HOTDOG_SESSIONS_DIR = prevSessionsDir;
  rmSync(TMP, { recursive: true, force: true });
});

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

function parseMessages(ws: { messages: string[] }): Array<Record<string, unknown>> {
  return ws.messages
    .map((m) => {
      try {
        return JSON.parse(m) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((m): m is Record<string, unknown> => m !== null);
}

describe("createSession fanout: notify flag separates attach from broadcast", () => {
  it("requester gets an unflagged (attach) sessionCreated; peers get notify:true", async () => {
    const registry = new SessionRegistry({
      buildAgent: async () => makeWsMockAgent({ sessionId: "notify-src" }) as AgentLike,
      // Plane keys are schema-owned on a resolved bag; the mock stands in
      // for the real server's wiring (sessionCreatedPayload reads the label).
      toolExecResolved: { toolExec: "inline", execFence: "off" },
    });
    const requester = createWsMockWs();
    const peer = createWsMockWs();
    registry.registerConnection(requester);
    registry.registerConnection(peer);

    await routeMessage(
      requester,
      { type: C2S.CREATE_SESSION } as never,
      registry,
      authStub,
      bridgeStub,
      coreStub,
    );
    await flush();

    const requesterCreated = parseMessages(requester).filter(
      (m) => m.type === S2C.SESSION_CREATED,
    );
    expect(requesterCreated.length).toBeGreaterThanOrEqual(1);
    // The requester's frame carries attach semantics: no notify flag.
    expect(requesterCreated[0]!.notify).toBeUndefined();
    expect(typeof requesterCreated[0]!.sessionId).toBe("string");

    const peerCreated = parseMessages(peer).filter(
      (m) => m.type === S2C.SESSION_CREATED,
    );
    expect(peerCreated.length).toBe(1);
    // The peer's fanout frame is a notify, never an attach directive.
    expect(peerCreated[0]!.notify).toBe(true);
    expect(peerCreated[0]!.sessionId).toBe(requesterCreated[0]!.sessionId);
  });
});