// Sidebar stats push: the SESSIONS frame is the ONLY carrier for the sidebar
// rows' ctx gauge, message count, and nested subagent stamps -- and before
// this, nothing that CHANGED those numbers ever emitted a frame (the bug the
// manual pass caught: stale stats until a row click re-pulled the list).
// Pins here:
//   F1  a token_usage write arms ONE coalesced SESSIONS rebroadcast (shared
//       debounce across sessions; unchanged snapshot schedules nothing);
//   F2  a DETACHED session's working edge is mirrored to all connections --
//       the channel-side fan (websocket-channel.ts) only runs while a socket
//       holds a channel, so a backgrounded turn's false edge used to die
//       unheard: stuck spinner, no client re-poll. Gated on channelOpen so
//       an attached session never sees the frame twice;
//   gate  zero connections pays zero frames;
//   F3  SessionRegistry.scheduleSidebarRefresh (the task-observer's door)
//       rides the same debounce and fans through the hub.
// House doctrine: no mock.module -- real registries, injected seams only.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgentSessions } from "@extensions/websocket/agent-sessions.ts";
import { SessionRegistry } from "@extensions/websocket/session-registry.ts";
import { S2C } from "@extensions/websocket/protocol.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { makeWsMockAgent, createWsMockWs } from "../mocks/websocket.ts";
import { TMP_PARENT } from "../helpers.ts";

// Isolated sessions dir: create() seeds the writer-side record count and may
// write logs -- keep it out of the real data dir (worker-rows precedent).
const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-sidebar-stats-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try {
    rmSync(SESSIONS_DIR, { recursive: true, force: true });
  } catch {}
});

interface Harness {
  sessions: AgentSessions;
  /** Every registry-level broadcast, in arrival order. */
  frames: Array<Record<string, unknown>>;
  /** Armed debounce callbacks; runTimers() fires them (manual time). */
  runTimers(): void;
  pendingTimers(): number;
  setChannelOpen(v: boolean): void;
  setConnections(v: boolean): void;
}

function makeHarness(): Harness {
  const frames: Array<Record<string, unknown>> = [];
  const timers: Array<() => void> = [];
  let chanOpen = false;
  let conns = true;
  const sessions = new AgentSessions({
    buildAgent: async () => makeWsMockAgent({ sessionId: "stats-sid" }),
    closeChannels: () => {},
    broadcast: (msg) => {
      frames.push(msg);
    },
    reapPendingAuth: () => {},
    channelOpen: () => chanOpen,
    hasConnections: () => conns,
    sidebarTimer: (cb) => {
      // Mirror real setTimeout semantics: a fired callback disarms itself, so
      // a later change can re-arm (and pendingTimers() reads honestly).
      const run = () => {
        const at = timers.indexOf(run);
        if (at >= 0) timers.splice(at, 1);
        cb();
      };
      timers.push(run);
      return () => {
        const at = timers.indexOf(run);
        if (at >= 0) timers.splice(at, 1);
      };
    },
  });
  return {
    sessions,
    frames,
    runTimers: () => {
      for (const cb of [...timers]) cb();
    },
    pendingTimers: () => timers.length,
    setChannelOpen: (v) => {
      chanOpen = v;
    },
    setConnections: (v) => {
      conns = v;
    },
  };
}

/** Drive a token_usage event through the session's bus (sidebar-rows shape). */
function emitUsage(h: Harness, totalTokens: number, contextWindow = 262144): void {
  h.sessions.getSessionManager().emitToChannels("stats-sid", {
    type: OUTPUT_EVENT.TOKEN_USAGE,
    sessionPromptTokens: 10,
    sessionCachedTokens: 0,
    sessionCompletionTokens: 2,
    sessionTotalTokens: totalTokens,
    turns: 1,
    promptTokens: totalTokens - 2,
    cachedTokens: 0,
    completionTokens: 2,
    totalTokens,
    contextWindow,
  } as never);
}

function emitWorking(h: Harness, value: boolean): void {
  h.sessions.getSessionManager().emitToChannels("stats-sid", {
    type: OUTPUT_EVENT.SESSION_STATE,
    key: "working",
    value,
  } as never);
}

const sessionsFrames = (h: Harness) => h.frames.filter((f) => f.type === S2C.SESSIONS);
const ctxOf = (frame: Record<string, unknown>, sid: string): number | undefined =>
  (frame.sessions as Array<Record<string, unknown>>).find((r) => r.id === sid)?.ctxUsed as
    | number
    | undefined;

describe("sidebar stats push (usage -> debounced SESSIONS)", () => {
  it("arms nothing until the debounce fires, then carries the fresh ctx", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;

    emitUsage(h, 69000);
    expect(sessionsFrames(h)).toHaveLength(0); // trailing edge, not immediate
    expect(h.pendingTimers()).toBe(1);

    h.runTimers();
    const frames = sessionsFrames(h);
    expect(frames).toHaveLength(1);
    expect(ctxOf(frames[0]!, "stats-sid")).toBe(69000);
  });

  it("coalesces a usage burst into ONE frame per window, newest bytes win", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;

    emitUsage(h, 71000);
    emitUsage(h, 72000);
    emitUsage(h, 73000);
    expect(h.pendingTimers()).toBe(1); // the fleet shares ONE debounce slot

    h.runTimers();
    const frames = sessionsFrames(h);
    expect(frames).toHaveLength(1);
    expect(ctxOf(frames[0]!, "stats-sid")).toBe(73000);
  });

  it("an unchanged snapshot schedules nothing", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });

    emitUsage(h, 69000);
    h.runTimers();
    expect(sessionsFrames(h)).toHaveLength(1);

    // Same totalTokens, same contextWindow: the gauge did not move, so no
    // frame is earned (real-transitions doctrine).
    emitUsage(h, 69000);
    expect(h.pendingTimers()).toBe(0);
    h.runTimers();
    expect(sessionsFrames(h)).toHaveLength(1);
  });

  it("zero connections pays zero frames", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;
    h.setConnections(false);

    emitUsage(h, 81000);
    h.runTimers();
    expect(sessionsFrames(h)).toHaveLength(0);
  });
});

describe("working-edge mirror for detached sessions", () => {
  it("fans a working edge to the hub when no channel holds the session", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;

    emitWorking(h, true);
    const state = h.frames.filter((f) => f.type === S2C.SESSION_STATE);
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({
      type: S2C.SESSION_STATE,
      sessionId: "stats-sid",
      key: "working",
      value: true,
    });
  });

  it("stays silent while a channel holds the session (no duplicate frame)", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;
    h.setChannelOpen(true);

    emitWorking(h, false);
    expect(h.frames.filter((f) => f.type === S2C.SESSION_STATE)).toHaveLength(0);
  });

  it("ignores non-working sessionState keys", async () => {
    const h = makeHarness();
    await h.sessions.create({ profile: "manager" });
    h.frames.length = 0;

    h.sessions.getSessionManager().emitToChannels("stats-sid", {
      type: OUTPUT_EVENT.SESSION_STATE,
      key: "model",
      value: "prov/x",
    } as never);
    expect(h.frames).toHaveLength(0);
  });
});

describe("SessionRegistry delegation (the task-observer's door)", () => {
  it("scheduleSidebarRefresh fans one SESSIONS frame through the hub", async () => {
    const timers: Array<() => void> = [];
    const registry = new SessionRegistry({
      buildAgent: async () => makeWsMockAgent({ sessionId: "stats-facade" }),
      sidebarTimer: (cb) => {
        timers.push(cb);
        return () => {
          const at = timers.indexOf(cb);
          if (at >= 0) timers.splice(at, 1);
        };
      },
    });
    try {
      await registry.create({ profile: "manager" });
      const ws = createWsMockWs();
      registry.registerConnection(ws);

      registry.scheduleSidebarRefresh();
      for (const cb of [...timers]) cb();

      const got = ws.messages.map((m) => JSON.parse(m) as { type: string });
      expect(got.filter((m) => m.type === S2C.SESSIONS)).toHaveLength(1);
    } finally {
      registry.stopCleanupLoop();
    }
  });
});
