// The catch-up stamp's PRODUCTION path: the SESSIONS `subagents` field must
// carry THIS lifetime's task rows, not only the boot-resolved sidecar lineage.
// The judge's finding (hotdog-catchup-dot-judge.md Q1e) was that a task
// spawned AND settled inside one process materialized in no stamp row at all
// -- lineageTasks() filters live-registry ids out by construction -- so the
// engine's stamp channel starved and no dot could ever light for the owner's
// core scenario. These pins own the seam that closes it: the re-push carries
// the rows, the task-frame scoping doctrine is untouched by the new data, and
// a real server frame drives a real client engine to a lit dot.

import { describe, it, expect, afterEach } from "bun:test";
import { createWsServer } from "@extensions/websocket/server.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import type { AgentLike } from "@core/session/index.ts";
import { MAX_TERMINAL_TASKS } from "@core/session/task-types.ts";
import { createWsMockCore, createWsMockWs } from "../mocks/websocket.ts";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { FakeWebSocket, useFakeWebSocket } from "../dom-helper/index.ts";

type MockWs = ReturnType<typeof createWsMockWs>;
type WsServer = ReturnType<typeof createWsServer>;

useFakeWebSocket();

function messages(ws: MockWs): Array<Record<string, unknown>> {
  return ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
}

/** The stamp of one manager row inside a SESSIONS payload. */
function stampOf(
  frame: Record<string, unknown>,
  sid: string,
): Array<Record<string, unknown>> | undefined {
  const rows = frame.sessions as Array<Record<string, unknown>> | undefined;
  const row = rows?.find((r) => r.id === sid);
  return row?.subagents as Array<Record<string, unknown>> | undefined;
}

// Parent agents get the stub surface the registry's SessionManager expects;
// task agents (the build config carries a sink) just run to completion, which
// is the whole point here: spawn AND settle inside this process lifetime.
function makeServer(): WsServer {
  const core = createWsMockCore();
  let seq = 0;
  const buildAgent = async (cfg: Record<string, unknown>) => {
    const sink = cfg.sink as { emit: (e: unknown) => void } | undefined;
    const agent: any = {
      sessionId: sink ? `task-agent-${++seq}` : `sess-${++seq}`,
      model: "test-model",
      run: async () => {
        sink?.emit({ type: "streamingChunk", content: "working" });
        return { type: "completion", content: "done" };
      },
      notifyCompletion: () => {},
    };
    if (!sink) {
      agent.getMessages = () => [];
      agent.hooks = {
        notifyHooks: () => {},
        runHookPipeline: async () => undefined,
        registerHook: () => {},
        unregisterHook: () => {},
      };
      agent.serialize = () => ({});
      agent.applyProfile = () => {};
      agent.cancel = () => {};
      agent.resetCancel = () => {};
      agent.executeCommand = async () => null;
      agent.addMessage = () => {};
      agent.clearContext = async () => {};
      agent.profileName = "default";
      agent.modelRegistry = {};
      agent.sink = null;
      agent.enqueueCallback = null;
      agent.toolWhitelist = null;
      agent.profileBody = undefined;
    }
    return agent as AgentLike;
  };
  return createWsServer(core, { buildAgent: buildAgent as never });
}

function openSocket(wsServer: WsServer): MockWs {
  const ws = createWsMockWs();
  wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
  return ws;
}

async function settle(pred: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Wait for the attach burst's first sessionCreated and return its id. */
async function attachedSessionId(ws: MockWs): Promise<string> {
  await settle(() => messages(ws).some((m) => m.type === S2C.SESSION_CREATED), "attach");
  const created = messages(ws).find((m) => m.type === S2C.SESSION_CREATED)!;
  return created.sessionId as string;
}

/** Create a fresh session on `ws` (the socket attaches to it) and return its id. */
async function createSession(wsServer: WsServer, ws: MockWs): Promise<string> {
  const before = messages(ws).filter((m) => m.type === S2C.SESSION_CREATED).length;
  wsServer.onMessage(ws, JSON.stringify({ type: C2S.CREATE_SESSION }));
  await settle(
    () => messages(ws).filter((m) => m.type === S2C.SESSION_CREATED).length > before,
    "sessionCreated",
  );
  const created = messages(ws)
    .filter((m) => m.type === S2C.SESSION_CREATED)
    .at(-1)!;
  return created.sessionId as string;
}

describe("catch-up stamp: this lifetime's task rows ride the SESSIONS re-push", () => {
  let wsServer: WsServer | null = null;
  let chat: ChatController | null = null;

  afterEach(() => {
    wsServer?.stopCleanupLoop();
    wsServer = null;
    chat?.disconnect();
    chat = null;
  });

  it("a task spawned AND settled in-process materializes in its manager's stamp", async () => {
    wsServer = makeServer();
    const ws = openSocket(wsServer);
    const sidM = await createSession(wsServer, ws);

    const tm = wsServer.sessionRegistry.getTaskManager();
    expect(tm).toBeTruthy();
    const handle = await tm!.spawnTask("t-live", "audit the parser", {
      managerAgent: { sessionId: sidM },
    });
    await handle.done; // settled inside THIS process lifetime

    // The fleet-wide debounced re-push (scheduleSidebarRefresh) is the only
    // channel a background socket has; before this fix the stamp was built
    // from the boot lineage alone and carried NOTHING for this task.
    await settle(
      () =>
        messages(ws).some(
          (m) => m.type === S2C.SESSIONS &&
            stampOf(m, sidM)?.some((t) => t.taskId === "t-live"),
        ),
      "the re-push carrying the same-lifetime row",
    );
    const frame = messages(ws)
      .filter((m) => m.type === S2C.SESSIONS && stampOf(m, sidM)?.length)
      .at(-1)!;
    const row = stampOf(frame, sidM)!.find((t) => t.taskId === "t-live")!;
    // THE production claim, pinned true: the settle is on the wire.
    expect(row.status).toBe("completed");
    expect(row.sessionId).toBe(sidM);
    // Live-row grammar (taskWire's field set), NOT the durable one: the deck
    // reads these to draw the card, route the click, and badge the question.
    expect(row.durable).toBeUndefined();
    expect(row.questionPending).toBe(false);
    expect(typeof row.activeMs).toBe("number");
    expect("turnStartedAt" in row).toBe(true);
    expect(typeof row.createdAt).toBe("number");
    expect(row.endedAt).toBeTypeOf("number");
  }, 20_000);

  it("the rows ride SESSIONS only: task frames stay scoped to the owning session", async () => {
    wsServer = makeServer();
    const wsOwner = openSocket(wsServer);
    const sidFirst = await attachedSessionId(wsOwner);
    const sidM = await createSession(wsServer, wsOwner); // wsOwner attaches to M
    // A socket parked on a THIRD session: the attach fallback would otherwise
    // land it on the most recent one (M), which is exactly the socket the
    // doctrine says must NOT see the task frames.
    const wsOther = openSocket(wsServer);
    wsServer.onMessage(wsOther, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: sidFirst }));
    await settle(
      () => wsOther.activeSessionId === sidFirst,
      "the unrelated socket parked on the first session",
    );
    expect(wsOther.activeSessionId).not.toBe(sidM);

    const tm = wsServer.sessionRegistry.getTaskManager();
    wsOther.messages.length = 0;
    const handle = await tm!.spawnTask("t-scoped", "stay scoped", {
      managerAgent: { sessionId: sidM },
    });
    await handle.done;

    await settle(
      () => messages(wsOther).some((m) => m.type === S2C.SESSIONS),
      "the fleet-wide re-push on the unrelated socket",
    );
    // The doctrine pin for the new data path: the stamp crossed, the task
    // frame did not (websocket-task-ticker.test.ts owns the same rule for
    // the existing senders -- this one guards the NEW rows).
    expect(messages(wsOther).filter((m) => m.type === S2C.TASK_UPDATE)).toEqual([]);
    expect(messages(wsOwner).some((m) => m.type === S2C.TASK_UPDATE)).toBe(true);
  }, 20_000);

  it("the stamp's window IS the registry's bound: an evicted record leaves it", async () => {
    wsServer = makeServer();
    const ws = openSocket(wsServer);
    const sidM = await createSession(wsServer, ws);
    const tm = wsServer.sessionRegistry.getTaskManager()!;

    // Flood past the registry's own terminal bound under ONE manager: the
    // oldest-ended records leave #tasks, and with them the stamp (the bound
    // is the registry's, not a second cap -- tests/core/task-manager.test.ts
    // owns the eviction rule itself).
    for (let i = 0; i < MAX_TERMINAL_TASKS + 5; i++) {
      const h = await tm.spawnTask(`flood#${i}`, `job ${i}`, {
        managerAgent: { sessionId: sidM },
      });
      await h.done;
    }
    const stamp = (
      wsServer.sessionRegistry.list().find((r) => r.id === sidM) as
        | { subagents?: Array<Record<string, unknown>> }
        | undefined
    )?.subagents;
    expect(stamp).toHaveLength(MAX_TERMINAL_TASKS);
    const ids = new Set(stamp!.map((t) => t.taskId));
    expect(ids.has("flood#0")).toBe(false); // evicted: oldest-ended first
    expect(ids.has(`flood#${MAX_TERMINAL_TASKS + 4}`)).toBe(true); // the newest finisher stays
  }, 60_000);

  it("end to end: a background manager's settle lights its card's dot off the real stamp", async () => {
    wsServer = makeServer();
    const ws = openSocket(wsServer);
    const sidX = await attachedSessionId(ws);
    const sidM = await createSession(wsServer, ws);

    // The client engine: attached to X, so M's card is a background card.
    const container = document.createElement("div");
    chat = createChat({
      token: "tok",
      host: "test.host",
      getMessageListContainer: () => container,
    });
    const clientWs = FakeWebSocket.instances.at(-1)!;
    clientWs.fireMessage({ type: "sessionCreated", sessionId: sidX });
    expect(chat.catchupAtom().size).toBe(0);

    // The client's first look at the fleet: M's board is empty (the baseline).
    // createSession sends no SESSIONS frame of its own, so arm the same
    // fleet-wide re-push the task observer arms.
    const tm = wsServer.sessionRegistry.getTaskManager();
    wsServer.sessionRegistry.scheduleSidebarRefresh();
    await settle(
      () =>
        messages(ws).some(
          (m) =>
            m.type === S2C.SESSIONS &&
            (m.sessions as Array<Record<string, unknown>>).some((r) => r.id === sidM),
        ),
      "a SESSIONS payload carrying the new manager",
    );
    clientWs.fireMessage(
      JSON.stringify(messages(ws).filter((m) => m.type === S2C.SESSIONS).at(-1)!),
    );
    expect(chat.catchupAtom().size).toBe(0); // the baseline is not a transition

    // Now the owner's scenario: M spawns a worker and it finishes while the
    // user sits on X. The settle must reach the client through the stamp.
    const handle = await tm!.spawnTask("t-dot", "finish while I am away", {
      managerAgent: { sessionId: sidM },
    });
    await handle.done;
    await settle(
      () =>
        messages(ws).some(
          (m) => m.type === S2C.SESSIONS &&
            stampOf(m, sidM)?.some((t) => t.taskId === "t-dot" && t.status === "completed"),
        ),
      "the re-push carrying the settle",
    );
    clientWs.fireMessage(
      JSON.stringify(messages(ws).filter((m) => m.type === S2C.SESSIONS).at(-1)!),
    );

    expect([...chat.catchupAtom()]).toEqual([sidM]);
    // The look clears it, exactly as the feed-driven path does.
    chat.switchSession(sidM);
    expect(chat.catchupAtom().size).toBe(0);
  }, 20_000);
});