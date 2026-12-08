// Subagent ticker session scoping (B4 rewrite of the ring's suite). The
// replay duties moved: a settled transcript is a windowed viewLog of the
// worker's durable log (pinned in websocket-finished-subagent-transcript),
// and the live tail rides the worker's own session channels (pinned in
// websocket-worker-attach). What this file owns is the TICKER's scoping:
// task snapshots reach only sockets whose active session owns the task, a
// task update additionally rides the owning manager's live worker channels
// (a pane on one of a manager's workers IS watching that manager's board),
// orphan tasks stay off the wire, and the retired relay grammar
// is provably dead -- no taskActivity frame is ever produced, and the
// taskActivityRequest route answers with the generic unknown-type error.

import { describe, it, expect, afterEach } from "bun:test";
import { createWsServer } from "@extensions/websocket/server.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { OUTPUT_EVENT, type OutputEvent } from "@core/context/output.ts";
import type { AgentLike } from "@core/session/index.ts";
import { TASK_STATUS } from "@core/session/task-types.ts";
import {
  createWsMockCore,
  createWsMockWs,
} from "../mocks/websocket.ts";

type MockWs = ReturnType<typeof createWsMockWs>;
type WsServer = ReturnType<typeof createWsServer>;

function messages(ws: MockWs): any[] {
  return ws.messages.map((m) => JSON.parse(m));
}

// buildAgent whose task run streams the given event script through the sink
// (default: text + reasoning + a tool call). Parent (non-sink) agents get
// unique session ids so scoping can be tested against the ids the sockets
// actually attach to.
const DEFAULT_TASK_SCRIPT: OutputEvent[] = [
  { type: OUTPUT_EVENT.STREAMING_CHUNK, content: "working" },
  { type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "hmm" },
  { type: OUTPUT_EVENT.TOOL_CALL, toolName: "bash", input: "ls", toolCallId: "c1" },
];

interface MakeServerOpts {
  streamEvents?: OutputEvent[];
  /** A shared gate every task run awaits; release() unblocks all held
   *  workers at once. Lets a test park tasks mid-run so it can attach a
   *  worker watcher BEFORE the settle frame fires (the bug's ordering). */
  gate?: { gate: Promise<void>; release: () => void };
}

function makeGate(): { gate: Promise<void>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  return { gate, release };
}

function makeServer(opts: MakeServerOpts = {}): WsServer {
  const core = createWsMockCore();
  let sessionSeq = 0;
  const buildAgent = async (cfg: Record<string, unknown>) => {
    const sink = cfg.sink as { emit: (e: unknown) => void } | undefined;
    const agent: any = {
      // Unique per agent: a sibling-coverage test needs two DISTINCT worker
      // sids under one manager (a shared counter value would collide rows).
      sessionId: sink ? `task-agent-${++sessionSeq}` : `sess-${++sessionSeq}`,
      model: "test-model",
      run: async () => {
        if (opts.gate) await opts.gate.gate;
        for (const ev of opts.streamEvents ?? DEFAULT_TASK_SCRIPT) sink?.emit(ev);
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

/** Wait for the async attach to land; returns the sessionCreated id.
 * Generous deadline: the attach is in-memory, so the only way it misses is
 * event-loop starvation under `bun test --parallel` on loaded runners. */
async function attachedSessionId(ws: MockWs): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const created = messages(ws).find((m) => m.type === S2C.SESSION_CREATED);
    if (created) return created.sessionId as string;
    if (Date.now() > deadline) throw new Error("socket never attached");
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function settle(pred: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe("subagent ticker session scoping", () => {
  let wsServer: WsServer | null = null;

  afterEach(() => {
    wsServer?.stopCleanupLoop();
    wsServer = null;
  });

  it("routes task updates only to sockets watching the owning session", async () => {
    wsServer = makeServer();
    const ws1 = openSocket(wsServer);
    const sid = await attachedSessionId(ws1);

    // A second socket on the same session (attach-to-most-recent).
    const ws2 = openSocket(wsServer);
    const sid2 = await attachedSessionId(ws2);
    expect(sid2).toBe(sid);

    // A third socket moved onto its own fresh session.
    const ws3 = openSocket(wsServer);
    await attachedSessionId(ws3);
    wsServer.onMessage(ws3, JSON.stringify({ type: C2S.CREATE_SESSION }));
    await settle(
      () => messages(ws3).filter((m) => m.type === S2C.SESSION_CREATED).length >= 2,
      "ws3 second sessionCreated",
    );
    ws3.messages.length = 0;

    const tm = wsServer.sessionRegistry.getTaskManager();
    expect(tm).toBeTruthy();
    await tm!.spawnTask("task-1", "child of A", { managerAgent: { sessionId: sid } });
    await settle(
      () => messages(ws1).some((m) => m.type === S2C.TASK_UPDATE),
      "task update on ws1",
    );

    const updates1 = messages(ws1).filter((m) => m.type === S2C.TASK_UPDATE);
    expect(updates1.length).toBeGreaterThan(0);
    expect(updates1[0].task.sessionId).toBe(sid);
    expect(messages(ws2).some((m) => m.type === S2C.TASK_UPDATE)).toBe(true);
    expect(ws3.messages.length).toBe(0);
  });

  it("retired relay grammar is dead: no taskActivity frame is ever produced", async () => {
    // B4 deleted the relay branch: the observer feeds the ticker (TASK_UPDATE)
    // and the worker-scoped live tail ONLY. A streaming task must yield zero
    // taskActivity frames on the manager socket.
    wsServer = makeServer();
    const ws1 = openSocket(wsServer);
    const sid = await attachedSessionId(ws1);
    ws1.messages.length = 0;

    const tm = wsServer.sessionRegistry.getTaskManager();
    const handle = await tm!.spawnTask("task-1", "stream at me", {
      managerAgent: { sessionId: sid },
    });
    await Promise.race([handle.done, new Promise((r) => setTimeout(r, 1000))]);
    await new Promise((r) => setTimeout(r, 10));

    expect(messages(ws1).filter((m) => String(m.type).startsWith("taskActivity"))).toEqual([]);
    expect(messages(ws1).some((m) => m.type === S2C.TASK_UPDATE)).toBe(true);
  });

  it("keeps orphan tasks (no parent session) off the wire entirely", async () => {
    wsServer = makeServer();
    const ws = openSocket(wsServer);
    await attachedSessionId(ws);
    ws.messages.length = 0;

    const tm = wsServer.sessionRegistry.getTaskManager();
    await tm!.spawnTask("task-orphan", "no parent");
    // Give any stray broadcast a chance to land.
    await new Promise((r) => setTimeout(r, 10));

    expect(messages(ws).filter((m) => String(m.type).startsWith("task"))).toEqual([]);
  });

  it("snapshots are scoped to the socket's session on attach", async () => {
    wsServer = makeServer();
    const ws1 = openSocket(wsServer);
    const sid = await attachedSessionId(ws1);

    const tm = wsServer.sessionRegistry.getTaskManager();
    await tm!.spawnTask("task-1", "child of A", { managerAgent: { sessionId: sid } });

    // New socket attaches to the most-recent session (A) and gets only A's tasks.
    const ws2 = openSocket(wsServer);
    const sid2 = await attachedSessionId(ws2);
    const list = messages(ws2).find((m) => m.type === S2C.TASK_LIST);
    expect(list).toBeTruthy();
    expect(list.tasks.map((t: any) => t.taskId)).toEqual(["task-1"]);
    expect(list.tasks.every((t: any) => t.sessionId === sid2)).toBe(true);
  });

  it("re-sends the scoped snapshot when the socket attaches elsewhere and back", async () => {
    wsServer = makeServer();
    const ws1 = openSocket(wsServer);
    const sidA = await attachedSessionId(ws1);

    const tm = wsServer.sessionRegistry.getTaskManager();
    await tm!.spawnTask("task-1", "child of A", { managerAgent: { sessionId: sidA } });

    // Same socket creates a fresh session B (attaches to it): empty snapshot.
    ws1.messages.length = 0;
    wsServer.onMessage(ws1, JSON.stringify({ type: C2S.CREATE_SESSION }));
    await settle(
      () => messages(ws1).some((m) => m.type === S2C.TASK_LIST),
      "scoped snapshot after createSession",
    );
    let lists = messages(ws1).filter((m) => m.type === S2C.TASK_LIST);
    expect(lists[lists.length - 1].tasks).toEqual([]);

    // Switch back to A: the snapshot re-scopes and task-1 returns.
    ws1.messages.length = 0;
    wsServer.onMessage(ws1, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: sidA }));
    await settle(
      () => messages(ws1).some((m) => m.type === S2C.TASK_LIST),
      "scoped snapshot after switchSession",
    );
    lists = messages(ws1).filter((m) => m.type === S2C.TASK_LIST);
    const last = lists[lists.length - 1];
    expect(last.tasks.map((t: any) => t.taskId)).toEqual(["task-1"]);
    expect(last.tasks[0].sessionId).toBe(sidA);
  });

  // The owner report: while watching a live worker, the OTHER subagents'
  // cards freeze. The settle frame used to be manager-scoped at the
  // transport, so a pane whose active session IS the worker never received
  // it. The fix fans the frame out over the manager's live worker channels;
  // these two pin it.
  it("delivers the settle frame to a pane watching the task's worker", async () => {
    const gate = makeGate();
    wsServer = makeServer({ gate });
    const wsMgr = openSocket(wsServer);
    const sidA = await attachedSessionId(wsMgr);

    const reg = wsServer.sessionRegistry;
    const tm = reg.getTaskManager();
    // Parked mid-run: the settle fires only when the gate opens, i.e. after
    // the worker pane is attached -- the bug's exact ordering.
    await tm!.spawnTask("task-bug", "worker pane", { managerAgent: { sessionId: sidA } });
    let workerSid = "";
    await settle(() => {
      const s = tm!.getTaskAgentSession("task-bug");
      if (s) {
        workerSid = s;
        return true;
      }
      return false;
    }, "worker sid");
    await settle(() => (reg.getRow(workerSid) ? true : false), "worker row");

    // A pane switches onto the worker: the owner's "watching a live subagent".
    const w = openSocket(wsServer);
    await attachedSessionId(w);
    w.messages.length = 0;
    wsServer.onMessage(w, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: workerSid }));
    await settle(
      () => messages(w).some((m) => m.type === S2C.TASK_LIST),
      "worker attach snapshot",
    );
    w.messages.length = 0;

    // Settle: the frame must ride the manager->children edge to this pane.
    gate.release();
    await settle(
      () =>
        messages(w).some(
          (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-bug",
        ),
      "settle frame on the worker pane",
    );
    const updates = messages(w).filter(
      (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-bug",
    );
    expect(updates.at(-1).task.status).toBe(TASK_STATUS.COMPLETED);
  });

  it("reaches every worker under the manager, not just the settling task's own", async () => {
    const gate = makeGate();
    wsServer = makeServer({ gate });
    const wsMgr = openSocket(wsServer);
    const sidA = await attachedSessionId(wsMgr);

    const reg = wsServer.sessionRegistry;
    const tm = reg.getTaskManager();
    await tm!.spawnTask("task-w1", "worker one", { managerAgent: { sessionId: sidA } });
    await tm!.spawnTask("task-w2", "worker two", { managerAgent: { sessionId: sidA } });
    let w1 = "";
    let w2 = "";
    await settle(() => {
      const a = tm!.getTaskAgentSession("task-w1");
      const b = tm!.getTaskAgentSession("task-w2");
      if (a && b) {
        w1 = a;
        w2 = b;
        return true;
      }
      return false;
    }, "both worker sids");
    expect(w1).not.toBe(w2);
    await settle(() => (reg.getRow(w1) && reg.getRow(w2) ? true : false), "both worker rows");

    // A pane on worker-1.
    const p1 = openSocket(wsServer);
    await attachedSessionId(p1);
    p1.messages.length = 0;
    wsServer.onMessage(p1, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: w1 }));
    await settle(
      () => messages(p1).some((m) => m.type === S2C.TASK_LIST),
      "p1 on worker-1",
    );
    p1.messages.length = 0;

    // Both settle; worker-1's pane must see worker-2's frame. A "own worker
    // only" variant would deliver task-w2 solely to worker-2 and this times out.
    gate.release();
    await settle(
      () =>
        messages(p1).some(
          (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-w2",
        ),
      "worker-1 pane sees worker-2's frame",
    );
    const w2frames = messages(p1).filter(
      (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-w2",
    );
    expect(w2frames.at(-1).task.status).toBe(TASK_STATUS.COMPLETED);
    expect(
      messages(p1).some((m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-w1"),
    ).toBe(true);
  });

  it("a sibling manager's worker pane receives nothing", async () => {
    // The widening's only scope guard is the sessionId equality filter in
    // the observer; without this pin, dropping it ships a process-wide
    // task fan-out with the suite green. The harness gates EVERY run
    // through one shared gate, so "release only sidA's task" is not
    // expressible -- the pin is per-taskId instead: when BOTH settle, a
    // pane on B's worker must see its own settle (liveness: a dead channel
    // would pass a blanket zero vacuously) and NEVER A's, and symmetrically.
    const gate = makeGate();
    wsServer = makeServer({ gate });
    const wsMgrA = openSocket(wsServer);
    const sidA = await attachedSessionId(wsMgrA);
    // A bare second attach REUSES the most recent session (attach-to-most-
    // recent, pinned by the doctrine test above), so a distinct manager
    // needs an explicit CREATE_SESSION -- without it both "managers" are
    // one sid, every frame is same-manager, and this pin tests nothing.
    const wsMgrB = openSocket(wsServer);
    await attachedSessionId(wsMgrB);
    wsServer.onMessage(wsMgrB, JSON.stringify({ type: C2S.CREATE_SESSION }));
    await settle(
      () => messages(wsMgrB).filter((m) => m.type === S2C.SESSION_CREATED).length >= 2,
      "wsMgrB fresh session",
    );
    const sidB = messages(wsMgrB)
      .filter((m) => m.type === S2C.SESSION_CREATED)
      .at(-1)
      .sessionId as string;
    expect(sidB).not.toBe(sidA);

    const reg = wsServer.sessionRegistry;
    const tm = reg.getTaskManager();
    await tm!.spawnTask("task-sib-a", "manager A's worker", { managerAgent: { sessionId: sidA } });
    await tm!.spawnTask("task-sib-b", "manager B's worker", { managerAgent: { sessionId: sidB } });
    let wa = "";
    let wb = "";
    await settle(() => {
      const a = tm!.getTaskAgentSession("task-sib-a");
      const b = tm!.getTaskAgentSession("task-sib-b");
      if (a && b) {
        wa = a;
        wb = b;
        return true;
      }
      return false;
    }, "both worker sids");
    expect(wa).not.toBe(wb);
    await settle(() => (reg.getRow(wa) && reg.getRow(wb) ? true : false), "both worker rows");

    // Panes on BOTH workers, attached before the settle (the bug's ordering).
    const pa = openSocket(wsServer);
    await attachedSessionId(pa);
    pa.messages.length = 0;
    wsServer.onMessage(pa, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: wa }));
    await settle(() => messages(pa).some((m) => m.type === S2C.TASK_LIST), "pa attach");
    pa.messages.length = 0;

    const pb = openSocket(wsServer);
    await attachedSessionId(pb);
    pb.messages.length = 0;
    wsServer.onMessage(pb, JSON.stringify({ type: C2S.SWITCH_SESSION, sessionId: wb }));
    await settle(() => messages(pb).some((m) => m.type === S2C.TASK_LIST), "pb attach");
    pb.messages.length = 0;

    gate.release();

    // Liveness controls first: each pane sees ITS OWN manager's settle, so
    // the fan-out is demonstrably alive on both channels.
    await settle(
      () =>
        messages(pa).some(
          (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-sib-a" && m.task?.status === TASK_STATUS.COMPLETED,
        ),
      "pane A sees task-sib-a's settle",
    );
    await settle(
      () =>
        messages(pb).some(
          (m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-sib-b" && m.task?.status === TASK_STATUS.COMPLETED,
        ),
      "pane B sees task-sib-b's settle",
    );
    // Grace for any leaked frame's batch flush, then the pin: neither pane
    // ever saw the other manager's task.
    await new Promise((r) => setTimeout(r, 50));
    expect(
      messages(pb).some((m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-sib-a"),
    ).toBe(false);
    expect(
      messages(pa).some((m) => m.type === S2C.TASK_UPDATE && m.task?.taskId === "task-sib-b"),
    ).toBe(false);
  });
});
