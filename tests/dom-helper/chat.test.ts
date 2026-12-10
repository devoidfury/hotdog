// Tests for webui/ui/chat/chat.ts message routing and connection lifecycle, run
// against the dom-helper preload's document + a per-test FakeWebSocket global.
// The chat opens a socket at construction; tests grab it from
// FakeWebSocket.instances (reset before each test by useFakeWebSocket()).

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { HIDE_THINKING_STORAGE_KEY } from "@extensions/webui/ui/thinking-pref.ts";
import { CATCHUP_STORAGE_KEY, CATCHUP_VIEWED_KEY } from "@extensions/webui/ui/chat/catchup.ts";
import type { TaskInfoWire } from "@extensions/websocket/protocol.ts";
import { FakeWebSocket, useFakeWebSocket } from "../dom-helper/index.ts";

type Sent = Record<string, unknown>;

let chat: ChatController | null = null;

useFakeWebSocket();

function makeChat(overrides: Partial<Parameters<typeof createChat>[0]> = {}) {
  const container = document.createElement("div");
  const callbacks: Record<string, unknown[]> = {};
  const track = (name: string) => (...args: unknown[]) => {
    (callbacks[name] ||= []).push(args);
  };
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
    onSessionCreated: track("sessionCreated"),
    onSessionsUpdate: track("sessionsUpdate"),
    onLogsUpdate: track("logsUpdate"),
    onLogRowAdded: track("logRowAdded"),
    onLogRowRemoved: track("logRowRemoved"),
    onLogPins: track("logPins"),
    onLogViewed: track("logViewed"),
    onLogDeleted: track("logDeleted"),
    onAuthFailure: track("authFailure"),
    onWorkingMapChange: track("workingMapChange"),
    ...overrides,
  });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  return { chat, ws, container, callbacks };
}

function sentTypes(ws: FakeWebSocket): string[] {
  return ws.sent.map((s) => (JSON.parse(s) as Sent).type as string);
}

// chat.ts schedules its reconnect with a real 3 s setTimeout; waiting it out
// in real time costs this file ~6 s -- the wall-clock floor of the whole
// parallel suite. These two tests swap in a setTimeout that captures long
// waits (>= 1 s) so the test fires them synchronously, and passes short ones
// (the tests' own `await setTimeout(0)` yields) to the real timer.
const realSetTimeout = globalThis.setTimeout;
function captureLongTimers() {
  const captured: Array<() => void> = [];
  let fakeId = 1000;
  globalThis.setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) {
      captured.push(cb);
      return fakeId++;
    }
    return realSetTimeout(cb as never, ms, ...rest);
  }) as unknown as typeof setTimeout;
  return {
    fireCaptured() {
      for (const cb of captured.splice(0)) cb();
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

// Module-level atoms in chat.ts (currentProfileAtom etc.) are shared across
// createChat() calls by design (single-page app), so tests that mutate them
// must restore their own changes; "default" is the module's initial value.
afterEach(() => {
  chat?.currentProfileAtom("default");
  chat?.disconnect();
  chat = null;
});

describe("handshake", () => {
  it("sends the token as the first message on open", () => {
    const { ws } = makeChat();
    expect(ws.url).toBe("ws://test.host/ws");
    ws.fireOpen();
    // The delta-preview capability rides the AUTH message (additive): an old
    // daemon ignores it and keeps the cumulative posture.
    expect(ws.sent).toEqual([
      JSON.stringify({ type: "auth", token: "tok", toolCallDeltas: true }),
    ]);
  });

  it("authOk flips connected and triggers listLogs; authRequired is a no-op", () => {
    const { ws, chat, callbacks } = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authRequired" });
    expect(chat.connectedAtom()).toBe(false);
    ws.fireMessage({ type: "authOk" });
    expect(chat.connectedAtom()).toBe(true);
    expect(sentTypes(ws)).toContain("listLogs");
    expect(callbacks.authFailure).toBeUndefined();
  });

  it("authError with code auth_required is ignored, otherwise fails auth", () => {
    const { ws, callbacks } = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authError", message: "race", code: "auth_required" });
    expect(callbacks.authFailure).toBeUndefined();
    ws.fireMessage({ type: "authError", message: "bad token" });
    expect(callbacks.authFailure).toHaveLength(1);
  });

  it("invalid JSON on the socket is ignored", () => {
    const { ws } = makeChat();
    ws.fireOpen();
    ws.fireMessage("{not json");
    expect(sentTypes(ws)).toEqual(["auth"]);
  });

  it("without a token, open fails auth immediately (no verify round-trip)", async () => {
    const originalFetch = globalThis.fetch;
    let called = "";
    globalThis.fetch = (async (url: string | URL) => {
      called = String(url);
      return { status: 401 } as Response;
    }) as unknown as typeof fetch;
    try {
      const { ws, callbacks } = makeChat({ token: null });
      // Nothing to auth with on the socket: open routes straight to
      // verifyTokenAndReconnect, which short-circuits to onAuthFailure.
      ws.fireOpen();
      await new Promise((r) => setTimeout(r, 0));
      expect(callbacks.authFailure).toHaveLength(1);
      expect(called).toBe(""); // no /verify fetch for the token-less path
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("close on a bad token stops reconnecting (401)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ status: 401 }) as Response) as unknown as typeof fetch;
    try {
      const n0 = FakeWebSocket.instances.length;
      const { ws, callbacks } = makeChat();
      ws.fireOpen();
      ws.onclose?.();
      await new Promise((r) => setTimeout(r, 0));
      expect(callbacks.authFailure).toHaveLength(1);
      expect(FakeWebSocket.instances.length).toBe(n0 + 1); // no reconnect socket
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("close with a reachable server schedules one reconnect", async () => {
    const originalFetch = globalThis.fetch;
    const timers = captureLongTimers();
    // Not 401 (server may just be down or verify pending) -> reconnect anyway.
    globalThis.fetch = (async () => ({ status: 503 }) as Response) as unknown as typeof fetch;
    try {
      const n0 = FakeWebSocket.instances.length;
      const { ws, chat } = makeChat();
      ws.fireOpen();
      ws.onclose?.();
      expect(chat.connectedAtom()).toBe(false);
      await new Promise((r) => realSetTimeout(r, 0)); // let the /verify settle
      timers.fireCaptured(); // the 3 s reconnect timer, fired in zero time
      expect(FakeWebSocket.instances.length).toBe(n0 + 2);
      chat.disconnect(); // cancels any further reconnects
    } finally {
      globalThis.fetch = originalFetch;
      timers.restore();
    }
  });

  it("network error during verify also schedules a reconnect", async () => {
    const originalFetch = globalThis.fetch;
    const timers = captureLongTimers();
    globalThis.fetch = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    try {
      const n0 = FakeWebSocket.instances.length;
      const { ws } = makeChat();
      ws.fireOpen();
      ws.onclose?.();
      await new Promise((r) => realSetTimeout(r, 0)); // let the failed verify settle
      timers.fireCaptured();
      expect(FakeWebSocket.instances.length).toBe(n0 + 2);
    } finally {
      globalThis.fetch = originalFetch;
      timers.restore();
      chat?.disconnect();
    }
  });
});

describe("session management messages", () => {
  it("sessionCreated sets ids, model, profile and models", () => {
    const { ws, chat, callbacks } = makeChat();
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: "s1",
      profile: "coder",
      title: "My chat",
      currentModel: "gpt-x",
      models: ["gpt-x", "gpt-y"],
    });
    expect(chat.sessionIdAtom()).toBe("s1");
    expect(chat.sessionTitleAtom()).toBe("My chat");
    expect(chat.currentModelAtom()).toBe("gpt-x");
    expect(chat.modelsAtom()).toEqual(["gpt-x", "gpt-y"]);
    expect(chat.currentProfileAtom()).toBe("coder");
    expect(callbacks.sessionCreated).toHaveLength(1);
  });

  it("working state arriving before sessionCreated is restored on create", () => {
    const { ws, chat } = makeChat();
    // The server can flip `working` for a session the client hasn't attached
    // yet; sessionCreated must restore the flag from the per-session map.
    chat.sessionWorkingMap.set("s1", true);
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    expect(chat.workingAtom()).toBe(true);
  });

  it("sessionDeleted clears state only for the active session", () => {
    const { ws, chat } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    ws.fireMessage({ type: "sessionDeleted", sessionId: "other" });
    expect(chat.sessionIdAtom()).toBe("s1");
    ws.fireMessage({ type: "sessionDeleted", sessionId: "s1" });
    expect(chat.sessionIdAtom()).toBeNull();
  });

  it("sessions updates profile/title for the active session", () => {
    const { ws, chat, callbacks } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    ws.fireMessage({
      type: "sessions",
      sessions: [
        { id: "other", profile: "p" },
        { id: "s1", profile: "coder", title: "renamed", messageCount: 3 },
      ],
    });
    expect(chat.currentProfileAtom()).toBe("coder");
    expect(chat.sessionTitleAtom()).toBe("renamed");
    expect(callbacks.sessionsUpdate).toHaveLength(1);
  });

  it("profiles and profileSwitched update atoms", () => {
    const { ws, chat } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    ws.fireMessage({ type: "profiles", profiles: { coder: { body: "b", model: null } } });
    expect(chat.profilesAtom().coder).toBeDefined();
    ws.fireMessage({ type: "profileSwitched", sessionId: "s1", profile: "coder", success: true });
    expect(chat.currentProfileAtom()).toBe("coder");
  });

  it("logs messages route to their callbacks", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [{ id: "l1", createdAt: 1, lastActivityAt: 2, messageCount: 3 }] });
    ws.fireMessage({ type: "logViewed", logId: "l1", entries: [] });
    ws.fireMessage({ type: "logDeleted", logId: "l1" });
    expect(callbacks.logsUpdate).toHaveLength(1);
    expect(callbacks.logViewed).toHaveLength(1);
    expect(callbacks.logDeleted).toHaveLength(1);
  });
});

// ── RECENT LOGS list window (LOGS_LISTED meta + older pages) ───────────────

describe("RECENT LOGS list window", () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: 3,
    ...extra,
  });

  it("merges head + pinnedLogs by id (first copy wins) and hands over the window attestation", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({
      type: "logsListed",
      logs: [row("a"), row("b", { pinned: true })],
      hasOlder: true,
      olderCursor: { lastActivityAt: 2, id: "b" },
      pinnedLogs: [row("b", { pinned: true }), row("c", { pinned: true })],
    });
    const [rows, meta] = callbacks.logsUpdate![0] as [Array<{ id: string }>, Record<string, unknown>];
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]); // head order, pinned tail, dup dropped
    expect(meta.hasOlder).toBe(true);
    expect(meta.olderCursor).toEqual({ lastActivityAt: 2, id: "b" });
    expect([...(meta.pinnedIds as Set<string>)]).toEqual(["b", "c"]);
  });

  it("a frame without the window fields closes the seam honestly (hand-fired/old-shape frame)", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")] });
    const [, meta] = callbacks.logsUpdate![0] as [unknown, Record<string, unknown>];
    expect(meta.hasOlder).toBe(false);
    expect(meta.olderCursor).toBeNull();
    expect((meta.pinnedIds as Set<string>).size).toBe(0);
  });

  it("a garbage olderCursor decodes to NO cursor (strict decode, never a guess)", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({
      type: "logsListed",
      logs: [row("a")],
      hasOlder: true,
      olderCursor: { lastActivityAt: "yesterday", id: 42 },
    });
    const [, meta] = callbacks.logsUpdate![0] as [unknown, Record<string, unknown>];
    expect(meta.olderCursor).toBeNull();
  });

  it("loadOlderLogsResult forwards requestId + payload to onOlderLogs (the app gates staleness)", () => {
    const pages: Array<[number | undefined, Record<string, unknown>]> = [];
    const { ws } = makeChat({
      onOlderLogs: (requestId, page) => pages.push([requestId, page as unknown as Record<string, unknown>]),
    });
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: 7,
      logs: [row("d")],
      hasOlder: false,
    });
    expect(pages).toHaveLength(1);
    expect(pages[0]![0]).toBe(7);
    expect((pages[0]![1].logs as Array<{ id: string }>).map((r) => r.id)).toEqual(["d"]);
  });

  it("loadOlderLogs sends the correlated C2S frame with the echoed cursor", () => {
    const { chat, ws } = makeChat();
    chat.loadOlderLogs(9, { lastActivityAt: 123, id: "x" });
    const frame = JSON.parse(ws.sent[ws.sent.length - 1]!) as Record<string, unknown>;
    expect(frame).toEqual({
      type: "loadOlderLogs",
      requestId: 9,
      olderThan: { lastActivityAt: 123, id: "x" },
    });
  });
});

// ── Delta refreshes: the gen watermark + targeted membership pushes ────────

describe("RECENT LOGS gen watermark and targeted pushes", () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: 3,
    ...extra,
  });

  it("a delta frame continues the full frame's gen (+0): prepended rows, delta flag, pin truth only", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")], hasOlder: true, olderCursor: { lastActivityAt: 2, id: "a" }, gen: "b-1" });
    ws.fireMessage({ type: "logsListed", full: false, logs: [row("new")], pinnedLogs: [row("p", { pinned: true })], gen: "b-1" });
    expect(callbacks.logsUpdate).toHaveLength(2);
    const [rows, meta, delta] = callbacks.logsUpdate![1] as [Array<{ id: string }>, Record<string, unknown>, boolean];
    expect(delta).toBe(true);
    expect(rows.map((r) => r.id)).toEqual(["new", "p"]);
    // Doctrine: the client keeps its held seam -- the delta meta carries
    // the complete pin truth and nothing of a (non-existent) seam.
    expect([...(meta.pinnedIds as Set<string>)]).toEqual(["p"]);
    expect(meta.hasOlder).toBe(false);
    expect(meta.olderCursor).toBeNull();
  });

  it("a mismatched delta is dropped and re-attests full -- exactly one bare listLogs", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "b-3" });
    ws.fireMessage({ type: "logsListed", full: false, logs: [row("ghost")], gen: "b-9" });
    expect(callbacks.logsUpdate).toHaveLength(1); // the delta never landed
    const sentReqs = JSON.parse(ws.sent[ws.sent.length - 1]!) as Record<string, unknown>;
    expect(sentReqs).toEqual({ type: "listLogs" }); // no since: full re-attest
    // A pinnedLogs-carrying mismatch drops WHOLE too: the pin copy never
    // reaches the app, and the pending re-attest does not double-send.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [row("ghost2")],
      pinnedLogs: [row("ghostpin", { pinned: true })],
      gen: "b-9",
    });
    expect(callbacks.logsUpdate).toHaveLength(1);
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(1);
    // Another mismatch while the re-attest is pending does NOT spam.
    ws.fireMessage({ type: "logRowAdded", row: row("x"), gen: "b-9" });
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(1);
    expect(callbacks.logRowAdded).toBeUndefined();
  });

  it("a full frame without (or with garbage) gen holds no watermark: the next delta re-attests", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")] }); // hand-fired frame
    ws.fireMessage({ type: "logsListed", full: false, logs: [row("b")], gen: "b-1" });
    expect(callbacks.logsUpdate).toHaveLength(1);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
    // The same frame WITH the complete pinnedLogs: pins cannot vouch for an
    // unattested watermark -- dropped whole, no second request.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [row("b2")],
      pinnedLogs: [row("bp", { pinned: true })],
      gen: "b-1",
    });
    expect(callbacks.logsUpdate).toHaveLength(1);
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(1);
  });

  it("listLogs carries `since` only while the watermark is held", () => {
    const { chat, ws } = makeChat();
    const cursor = { lastActivityAt: 9, id: "top" };
    chat.listLogs(cursor); // fresh socket: no watermark -> bare (FULL frame)
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "b-1" });
    chat.listLogs(cursor);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs", since: cursor });
    chat.listLogs(); // no cursor: bare regardless
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
  });

  it("logRowAdded: +1 continues, a gap re-attests, a pre-attestation push is dropped quietly", () => {
    const { ws, callbacks } = makeChat();
    // Before any full frame: the row rides the full reply anyway.
    ws.fireMessage({ type: "logRowAdded", row: row("early"), gen: "b-1" });
    expect(callbacks.logRowAdded).toBeUndefined();
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(0);
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "b-4" });
    ws.fireMessage({ type: "logRowAdded", row: row("fresh"), gen: "b-5" });
    expect((callbacks.logRowAdded![0] as [Record<string, unknown>])[0]!.id).toBe("fresh");
    // The push adopted b-5: a delta on b-5 continues cleanly.
    ws.fireMessage({ type: "logsListed", full: false, logs: [row("d")], gen: "b-5" });
    expect(callbacks.logsUpdate).toHaveLength(2);
    // The same posture WITH the complete pinnedLogs: the pin copy rides the
    // merged rows, and the held gen still continues at +0.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [row("d2")],
      pinnedLogs: [row("dp", { pinned: true })],
      gen: "b-5",
    });
    expect(callbacks.logsUpdate).toHaveLength(3);
    expect((callbacks.logsUpdate![2] as [Array<{ id: string }>])[0].map((r) => r.id)).toEqual(["d2", "dp"]);
    // A gap on the next push: drop + one full re-attest.
    ws.fireMessage({ type: "logRowAdded", row: row("skip"), gen: "b-8" });
    expect(callbacks.logRowAdded).toHaveLength(1);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
  });

  it("logRowRemoved: +1 prunes via callback, a gap re-attests instead", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "r-1" });
    ws.fireMessage({ type: "logRowRemoved", sessionId: "a", gen: "r-2" });
    expect(callbacks.logRowRemoved).toEqual([["a"]]);
    ws.fireMessage({ type: "logRowRemoved", sessionId: "z", gen: "r-9" });
    expect(callbacks.logRowRemoved).toHaveLength(1);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
  });

  it("logDeleted carries the watermark too: applied either way, a mismatch still re-attests", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "d-1" });
    ws.fireMessage({ type: "logDeleted", logId: "a", gen: "d-2" });
    expect(callbacks.logDeleted).toHaveLength(1);
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(0);
    ws.fireMessage({ type: "logDeleted", logId: "b", gen: "d-9" });
    expect(callbacks.logDeleted).toHaveLength(2); // the prune is right regardless
    expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: "listLogs" });
    // An unstamped frame (old-shape/hand-fired) carries no claim: applied,
    // and it never manufactures a re-attest request.
    ws.fireMessage({ type: "logDeleted", logId: "c" });
    expect(callbacks.logDeleted).toHaveLength(3);
    expect(ws.sent.filter((s) => JSON.parse(s).type === "listLogs")).toHaveLength(1);
    // The deleting tab's double send (handleDeleteLog answers the requester
    // AND broadcasts, both stamped with ONE gen): the second copy announces a
    // transition this tab already applied, so it claims nothing -- applied,
    // not a gap, and ZERO since-less re-attests.
    const reattests = (): number => ws.sent.filter((s) => JSON.parse(s).type === "listLogs").length;
    ws.fireMessage({ type: "logsListed", logs: [row("x")], gen: "d-5" });
    const before = reattests();
    ws.fireMessage({ type: "logDeleted", logId: "x", gen: "d-6" }); // the requester's own send
    expect(callbacks.logDeleted).toHaveLength(4);
    ws.fireMessage({ type: "logDeleted", logId: "x", gen: "d-6" }); // the broadcast copy, same gen
    expect(callbacks.logDeleted).toHaveLength(5);
    expect(reattests()).toBe(before);
    // A true gap still re-attests: only the ALREADY-APPLIED gen claims nothing.
    ws.fireMessage({ type: "logDeleted", logId: "y", gen: "d-9" });
    expect(reattests()).toBe(before + 1);
  });

  it("logPins routes the complete id set, garbage entries filtered -- and never touches the watermark", () => {
    const { ws, callbacks } = makeChat();
    ws.fireMessage({ type: "logsListed", logs: [row("a")], gen: "g-1" });
    ws.fireMessage({ type: "logPins", pinnedIds: ["a", "b", 42, null] });
    expect(callbacks.logPins).toEqual([[["a", "b"]]]);
    // Pins are not membership: a delta on the SAME gen still continues.
    ws.fireMessage({ type: "logsListed", full: false, logs: [row("d")], gen: "g-1" });
    expect(callbacks.logsUpdate).toHaveLength(2);
    // A delta that RE-SHIPS the pinned rows rides that same gen too: the
    // copies land, the watermark does not move.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [],
      pinnedLogs: [row("a", { pinned: true })],
      gen: "g-1",
    });
    expect(callbacks.logsUpdate).toHaveLength(3);
  });
});

describe("content routing into the message list", () => {
  it("routes each content event to a rendered element", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");

    ws.fireMessage({ type: "userMessage", content: "u" });
    ws.fireMessage({ type: "assistantMessage", content: "a" });
    ws.fireMessage({ type: "thinking", content: "t" });
    ws.fireMessage({ type: "toolCall", name: "bash", args: "{}" });
    ws.fireMessage({ type: "toolResult", name: "bash", output: "out" });
    ws.fireMessage({ type: "compacting", message: "c" });
    ws.fireMessage({ type: "commandResult", content: "cr" });
    ws.fireMessage({ type: "question", questions: [{ prompt: "q?" }] });
    ws.fireMessage({ type: "streamingChunk", content: "str" });
    ws.fireMessage({ type: "streamingReasoningChunk", content: "rea" });
    ws.fireMessage({ type: "taskProgress", taskId: "t1", status: "running" });
    ws.fireMessage({ type: "tokenUsage", promptTokens: 1, cachedTokens: 0, completionTokens: 1, totalTokens: 2 });
    ws.fireMessage({ type: "compactionResult", summary: "s", messagesCompacted: 1 });

    expect(container.querySelector(".message.user")).not.toBeNull();
    expect(container.querySelectorAll(".message.assistant").length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector(".thinking-block")).not.toBeNull();
    expect(container.querySelector(".tool-call-block")).not.toBeNull();
    expect(container.querySelector(".compacting")).not.toBeNull();
    expect(container.querySelector(".command-result")).not.toBeNull();
    expect(container.querySelector(".question")).not.toBeNull();
    expect(container.querySelector(".task-progress")).not.toBeNull();
    // tokenUsage renders NO transcript bubble (retired): the numbers fold
    // into the footer's ctx segment at the next commit, and the event still
    // flows through the dispatcher to message-list to make that happen.
    expect(container.querySelector(".token-usage")).toBeNull();
    expect(container.querySelector(".compaction-result")).not.toBeNull();
  });

  it("routes assistantTextReplaced onto the open streaming row (no append)", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");

    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "Say [-unpack-[greeting]-unpack-] now." });
    ws.fireMessage({ type: "assistantTextReplaced", sessionId: "s1", content: "Say hello there now." });

    // The dispatch lands on message-list: one row, corrected bytes.
    const rows = container.querySelectorAll(".message.assistant");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toBe("Say hello there now.");
    // The tool-call boundary commits the row (no row open anymore): a
    // correction arriving then is ignored -- never appended.
    ws.fireMessage({ type: "toolCall", sessionId: "s1", name: "bash", toolCallId: "c1", args: "{}" });
    ws.fireMessage({ type: "assistantTextReplaced", sessionId: "s1", content: "ignored" });
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(1);
    expect(container.textContent).not.toContain("ignored");
  });

  it("drops content events from non-active sessions", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "userMessage", sessionId: "sneaky", content: "leak" });
    expect(container.querySelector(".message.user")).toBeNull();
  });

  it("content events before setSession are dropped", () => {
    const { ws, container } = makeChat();
    ws.fireMessage({ type: "userMessage", content: "early" });
    expect(container.children).toHaveLength(0);
  });

  it("error clears working state and renders an error bubble", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    chat.sendMessage("hi");
    expect(chat.workingAtom()).toBe(true);
    ws.fireMessage({ type: "error", message: "boom" });
    expect(chat.workingAtom()).toBe(false);
    expect(container.querySelector(".message.error")).not.toBeNull();
  });

  it("unknown message types warn but do not throw", () => {
    const { ws, chat } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "wat" });
  });

  it("questionAnswered without a session id locks the card", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "question", questions: [{ key: "k", prompt: "p" }] });
    ws.fireMessage({ type: "questionAnswered", answers: { k: "v" } });
    expect(container.querySelector(".question-card.answered")).not.toBeNull();
  });

  it("questionAnswered from another session is ignored", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "question", questions: [{ key: "k", prompt: "p" }] });
    ws.fireMessage({ type: "questionAnswered", sessionId: "other", answers: { k: "v" } });
    expect(container.querySelector(".question-card.answered")).toBeNull();
  });

  it("sessionState drives sidebar atoms and the working map", () => {
    const { ws, chat, callbacks } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "sessionState", sessionId: "other", key: "working", value: true });
    expect(chat.sessionWorkingMap.get("other")).toBe(true);
    expect(chat.workingAtom()).toBe(false); // not the active session
    expect(callbacks.workingMapChange).toHaveLength(1);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    expect(chat.workingAtom()).toBe(true);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "model", value: "m2" });
    expect(chat.currentModelAtom()).toBe("m2");
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "models", value: ["m2", "m3"] });
    expect(chat.modelsAtom()).toEqual(["m2", "m3"]);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "profile", value: "p2" });
    expect(chat.currentProfileAtom()).toBe("p2");
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "title", value: "T" });
    expect(chat.sessionTitleAtom()).toBe("T");
  });
});

// ── Message footer wiring (working edges drive the completion footer) ───────

describe("assistant footer via working edges", () => {
  it("completes the streaming row with a footer when the attached session stops", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: false }); // attach baseline
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true }); // turn start (clocked)
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "hello there" });
    // In flight: no footer yet.
    expect(container.querySelector(".message-assistant-footer")).toBeNull();
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: false });
    const footer = container.querySelector(".message-assistant-footer");
    expect(footer).not.toBeNull();
    expect(footer!.querySelector(".footer-time")!.textContent).toMatch(/\d{1,2}:\d{2} (AM|PM)/);
    // The clock saw the false->true edge, so the worked segment is measured.
    expect(footer!.querySelector(".footer-worked")!.textContent).toMatch(/^Worked for \d+s$/);
    // No longer streaming.
    expect(container.querySelector(".message.assistant.streaming")).toBeNull();
  });

  it("a turn already running at attach time renders the timestamp WITHOUT a duration", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    // First working report says running: mid-turn attach, start never observed.
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "partial" });
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: false });
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer).not.toBeNull();
    expect(footer.querySelector(".footer-worked")).toBeNull();
  });

  it("other sessions' working flips never touch this transcript", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "live" });
    ws.fireMessage({ type: "sessionState", sessionId: "other", key: "working", value: true });
    ws.fireMessage({ type: "sessionState", sessionId: "other", key: "working", value: false });
    expect(container.querySelector(".message-assistant-footer")).toBeNull();
    // The live row is still open (not finalized by another session's turn).
    expect(container.querySelector(".message.assistant.streaming")).not.toBeNull();
  });

  it("replayed assistant frames render their footer from the wire ts/duration", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    const ts = new Date("2026-05-04T00:00:00.000Z").getTime();
    ws.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "from replay", ts, durationMs: 61_000 });
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-worked")!.textContent).toBe("Worked for 1m 01s");
    // Frames without footer data (fork replay, live) render no footer.
    ws.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "no meta" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);
  });
});

describe("outbound commands", () => {
  it("guards on missing session, then sends with the active session id", () => {
    const { ws, chat } = makeChat();
    ws.fireOpen(); // sends auth
    chat.sendMessage("nope"); // no session -> dropped
    expect(sentTypes(ws)).toEqual(["auth"]);
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });

    chat.sendMessage("hello");
    // Every webui prompt carries a fresh clientMessageId (the outbox id).
    expect(ws.lastSent()).toMatchObject({ type: "send", sessionId: "s1", content: "hello" });
    expect(typeof (ws.lastSent() as { clientMessageId?: unknown }).clientMessageId).toBe("string");
    chat.sendSlashCommand("/model x");
    expect(ws.lastSent()).toMatchObject({ type: "command", command: "/model x" });
    chat.sendCommand("/help");
    expect(ws.lastSent()!.type).toBe("command");
    chat.cancel();
    expect(ws.lastSent()).toEqual({ type: "cancel", sessionId: "s1" });
    expect(chat.workingAtom()).toBe(false);
    chat.switchProfile("coder");
    expect(ws.lastSent()).toEqual({ type: "switchProfile", sessionId: "s1", profileName: "coder" });
    chat.sendQuestionAnswer({ k: "v" });
    expect(ws.lastSent()).toMatchObject({ type: "questionAnswer", answers: { k: "v" } });
  });

  it("session CRUD and listing messages", () => {
    const { ws, chat } = makeChat();
    chat.createSession();
    expect(ws.lastSent()).toMatchObject({ type: "createSession", profile: "default" });
    chat.createSession({ profile: "coder" });
    expect(ws.lastSent()).toMatchObject({ profile: "coder" });
    chat.switchSession("s9");
    expect(chat.sessionIdAtom()).toBe("s9");
    const types = sentTypes(ws);
    expect(types).toContain("switchSession");
    expect(types[types.length - 1]).toBe("listSessions"); // refresh after switch
    chat.deleteSession("s9");
    expect(chat.sessionWorkingMap.has("s9")).toBe(false);
    chat.renameSession("s9", "new");
    const renameIdx = ws.sent.findIndex((s) => (JSON.parse(s) as Sent).type === "renameSession");
    expect(JSON.parse(ws.sent[renameIdx]!)).toMatchObject({ type: "renameSession", newName: "new" });
    chat.listProfiles();
    expect(ws.lastSent()).toEqual({ type: "listProfiles" });
    chat.loadLog("l1");
    expect(ws.lastSent()).toEqual({ type: "loadLog", logId: "l1" });
    chat.viewLog("l1");
    expect(ws.lastSent()!.type).toBe("viewLog");
    chat.deleteLog("l1");
    expect(ws.lastSent()!.type).toBe("deleteLog");
    chat.send({ type: "rawThing" });
    expect(ws.lastSent()).toEqual({ type: "rawThing" });
  });

  it("disconnect closes the socket and blocks further sends", () => {
    const { ws, chat } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.disconnect();
    expect(chat.connectedAtom()).toBe(false);
    expect(ws.closed).toBe(1);
    const before = ws.sent.length;
    chat.send({ type: "late" });
    expect(ws.sent.length).toBe(before); // readyState CLOSED -> warn, no send
  });

  it("getCurrentProfile reflects the atom", () => {
    const { ws, chat } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1", profile: "role-a" });
    expect(chat.getCurrentProfile()).toBe("role-a");
  });
});

// ── Reasoning visibility: the per-browser preference drives the list ─────────
// Owner ruling 2026-11-05. chat.ts seeds the message list from localStorage
// (thinking-pref.ts) and the header chip's toggle sweeps every thinking block;
// the SERVER's sessionState(key:"hideThinking") is dropped on purpose -- a CLI
// /thinking toggle must not repaint this browser. The message-list engine
// itself is unchanged (see the pins in message-list.test.ts), and the CLI's
// own "Thinking display: ..." notice rides the commandResult path untouched.

describe("reasoning visibility preference (chat driver)", () => {
  const win = window as unknown as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;

  /** Map-backed window.localStorage; chat reads it once, at createChat. */
  function storageWith(entries: Record<string, string> = {}): Map<string, string> {
    const map = new Map<string, string>(Object.entries(entries));
    win.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    return map;
  }

  /** Private-mode Safari / blocked origin: even the property access throws. */
  function storageThatThrows(): void {
    Object.defineProperty(win, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: localStorage access denied");
      },
    });
  }

  afterEach(() => {
    delete win.localStorage; // also drops a defineProperty getter
    if (prevLocalStorage !== undefined) win.localStorage = prevLocalStorage;
  });

  /** Attach, then one committed thinking block plus one still in flight. */
  function withThinkingBlocks() {
    const ctx = makeChat();
    ctx.ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    ctx.chat.setSession("s1");
    ctx.ws.fireMessage({ type: "thinking", content: "committed thought" });
    ctx.ws.fireMessage({ type: "assistantMessage", content: "the answer" });
    ctx.ws.fireMessage({ type: "thinking", content: "in-flight thought" });
    return ctx;
  }

  const hiddenFlags = (container: HTMLElement): boolean[] =>
    [...container.querySelectorAll(".thinking-block")].map((b) =>
      b.classList.contains("hidden"),
    );

  it("seeds the live list from the stored preference: thinking arrives hidden", () => {
    storageWith({ [HIDE_THINKING_STORAGE_KEY]: "1" });
    const { chat, container } = withThinkingBlocks();
    expect(chat.hideThinkingAtom()).toBe(true);
    expect(hiddenFlags(container)).toEqual([true, true]);
  });

  it("an unset or unparseable value means shown (default visible)", () => {
    storageWith({ [HIDE_THINKING_STORAGE_KEY]: "yes-please" });
    const { chat, container } = withThinkingBlocks();
    expect(chat.hideThinkingAtom()).toBe(false);
    expect(hiddenFlags(container)).toEqual([false, false]);
  });

  it("a throwing localStorage defaults to shown, and toggling still repaints", () => {
    storageThatThrows();
    const { chat, container } = withThinkingBlocks(); // no crash at createChat
    expect(chat.hideThinkingAtom()).toBe(false);
    expect(hiddenFlags(container)).toEqual([false, false]);
    chat.toggleHideThinking(); // the swallowed persist costs only the reload
    expect(hiddenFlags(container)).toEqual([true, true]);
    expect(chat.hideThinkingAtom()).toBe(true);
  });

  it("toggle sweeps committed + in-flight blocks and persists; the socket stays silent", () => {
    const map = storageWith();
    const { chat, container, ws } = withThinkingBlocks();
    const before = ws.sent.length;

    chat.toggleHideThinking();
    expect(hiddenFlags(container)).toEqual([true, true]);
    expect(chat.hideThinkingAtom()).toBe(true);
    expect(map.get(HIDE_THINKING_STORAGE_KEY)).toBe("1");

    chat.toggleHideThinking();
    expect(hiddenFlags(container)).toEqual([false, false]);
    expect(chat.hideThinkingAtom()).toBe(false);
    expect(map.get(HIDE_THINKING_STORAGE_KEY)).toBe("0");
    expect(ws.sent.length).toBe(before); // a view setting never hits the wire
  });

  it("sessionState(hideThinking) from the server no longer repaints the transcript", () => {
    storageWith();
    const { chat, container, ws } = withThinkingBlocks();
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "hideThinking", value: true });
    expect(hiddenFlags(container)).toEqual([false, false]);
    expect(chat.hideThinkingAtom()).toBe(false);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "hideThinking", value: false });
    expect(hiddenFlags(container)).toEqual([false, false]);
    // The rest of the sessionState channel still routes.
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "model", value: "m2" });
    expect(chat.currentModelAtom()).toBe("m2");
  });

  it("the toggle works while a cold log is on screen (log view drops live events, not the sweep)", () => {
    storageWith();
    const { chat, container, ws } = withThinkingBlocks();
    // Enter log view: from here live transcript events go to LOG_VIEW_SINK, but
    // what is ON SCREEN is still the live container the sweep walks.
    ws.fireMessage({ type: "logViewed", logId: "l1", entries: [] });
    chat.toggleHideThinking();
    expect(hiddenFlags(container)).toEqual([true, true]);
    // A server toggle during log view stays inert too.
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "hideThinking", value: false });
    expect(hiddenFlags(container)).toEqual([true, true]);
  });

  it("the chip's hide flip RE-DERIVES the Thinking row mid-reasoning", () => {
    storageWith();
    const { chat, container, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    // A live turn, reasoning streaming VISIBLE: the row retired when the
    // first reasoning chunk landed.
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    ws.fireMessage({ type: "streamingReasoningChunk", sessionId: "s1", content: "pondering" });
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0);
    // The header chip flips to HIDE: the row covers the reasoning phase while
    // reasoning is hidden, so the set-path re-evaluates -- call in flight, no
    // plain content streamed -- the row appears.
    chat.toggleHideThinking();
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(1);
    expect(hiddenFlags(container)).toEqual([true]);
    // Toggling back ON retires it as the reasoning blocks become visible.
    chat.toggleHideThinking();
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0);
  });

  it("the chip's hide flip keeps the row down once plain text has streamed", () => {
    storageWith();
    const { chat, container, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "the answer is" });
    ws.fireMessage({ type: "streamingReasoningChunk", sessionId: "s1", content: "and why" });
    chat.toggleHideThinking();
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0); // content already streaming
  });
});

// ── Live activity: the Thinking row and the in-flight tool preview ──────────
// chat.ts owns the two edges the row answers (the send click, the wire's
// working frames) and routes the live-only streamingToolCall frame; the
// browse-mode sink must swallow both, or a cold log gets a live tell.

describe("live activity tell + in-flight tool preview routing", () => {
  function attached() {
    const h = makeChat();
    h.ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    h.chat.setSession("s1");
    return h;
  }
  const rows = (c: HTMLElement) => c.querySelectorAll(".thinking-live");
  const bubbles = (c: HTMLElement) => c.querySelectorAll(".tool-call-streaming");

  it("the send click answers with the row; the working edge keeps it, the first chunk retires it", () => {
    const { chat, container, ws } = attached();
    chat.sendMessage("hello");
    expect(rows(container)).toHaveLength(1);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    expect(rows(container)).toHaveLength(1); // re-attested, not cloned
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "here" });
    expect(rows(container)).toHaveLength(0);
  });

  it("Stop clears the row and every in-flight preview on the same click", () => {
    const { chat, container, ws } = attached();
    chat.sendMessage("hello");
    ws.fireMessage({ type: "streamingToolCall", sessionId: "s1", index: 0, name: "bash", args: '{"command":"ls"' });
    expect(bubbles(container)).toHaveLength(1);
    chat.cancel();
    expect(rows(container)).toHaveLength(0);
    expect(bubbles(container)).toHaveLength(0);
  });

  it("a streamingToolCall frame renders the preview, and the toolCall frame upgrades it once", () => {
    const { container, ws } = attached();
    ws.fireMessage({ type: "streamingToolCall", sessionId: "s1", index: 0, name: "bash", args: '{"comm' });
    const bubble = container.querySelector(".tool-call-streaming")!;
    expect(bubble.querySelector(".tool-call-name")!.textContent).toBe("🛠 bash");
    expect(bubble.querySelector(".tool-call-stream-preview")!.textContent).toBe('{"comm');
    ws.fireMessage({
      type: "toolCall", sessionId: "s1", name: "bash", args: '{"command":"ls"}', toolCallId: "t1",
    });
    expect(bubbles(container)).toHaveLength(0);
    expect(container.querySelectorAll(".tool-call-block")).toHaveLength(1);
    // A frame from another session never touches this transcript.
    ws.fireMessage({ type: "streamingToolCall", sessionId: "other", index: 0, name: "read", args: "{}" });
    expect(bubbles(container)).toHaveLength(0);
  });

  it("a delta-posture frame accumulates through the chat routing too", () => {
    const { container, ws } = attached();
    ws.fireMessage({ type: "streamingToolCall", sessionId: "s1", index: 0, name: "bash", delta: '{"comm' });
    ws.fireMessage({ type: "streamingToolCall", sessionId: "s1", index: 0, name: "bash", delta: 'and":"ls"}' });
    expect(bubbles(container)).toHaveLength(1);
    expect(
      container.querySelector(".tool-call-stream-preview")!.textContent,
    ).toBe('{"command":"ls"}');
    ws.fireMessage({ type: "toolCall", sessionId: "s1", name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });
    expect(bubbles(container)).toHaveLength(0);
  });

  it("browse mode swallows both: no tell and no preview over a cold log", () => {
    const { container, ws } = attached();
    ws.fireMessage({ type: "logViewed", logId: "l1", entries: [] });
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    ws.fireMessage({ type: "streamingToolCall", sessionId: "s1", index: 0, name: "bash", args: "{}" });
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "not in the log window" });
    expect(rows(container)).toHaveLength(0);
    expect(bubbles(container)).toHaveLength(0);
  });
});

// ── Reload recovery of the "Thinking" row (chat routing)
// The row answers the ATTACHED state: the attach burst ends by re-posting
// this session's working value, and a view whose replay burst committed only
// EARLIER calls must take the tell back (message-list owns the derivation;
// this pins the chat-side routing of that state).

describe("thinking row recovery from the attach's working state", () => {
  it("a mid-turn reload re-arms the row after the replayed committed rows", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    // The burst replays the turn's earlier committed prose, then the burst's
    // working frame says: still running. No bytes of the RUNNING call have
    // landed in this view -- the row recovers.
    ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "go" });
    ws.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "thinking out loud earlier" });
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(1);
    // The running call's first chunk retires it, exactly like a live turn.
    ws.fireMessage({ type: "streamingChunk", sessionId: "s1", content: "now streaming" });
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0);
  });

  it("attaching to an idle session never fabricates the row", () => {
    const { ws, chat, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1");
    ws.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "done a while ago" });
    // The attach's honest working:false -- between calls, nothing in flight.
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: false });
    expect(container.querySelectorAll(".thinking-live")).toHaveLength(0);
  });
});

// ── Worker-session view (B4: the pane IS the session) ──────────────────────
// The browse-pointer relay retired with the relay: a worker pane is the
// STANDARD session view opened by switchSession, so reload restore rides the
// ordinary last-session persistence and the view kind rides sessionCreated
// (B3's additive fields). A held question is READ-ONLY for the watcher (R3):
// the delegating manager answers, never the pane. Steering rides exactly one
// taskFollowup frame with NO optimistic row -- the drained USER_MESSAGE is the
// steer line's sole bearer, so it can never double up.

describe("worker-session view: kind, read-only question, single-frame steer", () => {
  it("sessionCreated kind rides the view state; an interactive attach resets it", () => {
    const { chat, ws } = makeChat();
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: "w1",
      kind: "subagent",
      parentSessionId: "s1",
    });
    chat.setSession("w1");
    expect(chat.sessionKindAtom()).toBe("subagent");
    expect(chat.sessionParentAtom()).toBe("s1");
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    expect(chat.sessionKindAtom()).toBeNull();
    expect(chat.sessionParentAtom()).toBeNull();
  });

  it("a held question on a worker attach renders READ-ONLY (no answer control)", () => {
    const { chat, ws, container } = makeChat();
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: "w1",
      kind: "subagent",
      parentSessionId: "s1",
    });
    chat.setSession("w1"); // builds the manager (the app does it in the callback)
    ws.fireMessage({
      type: "question",
      sessionId: "w1",
      questions: [{ key: "q1", message: "Which port?", options: ["3000", "8080"] }],
    });
    expect(container.textContent).toContain("asked the delegating manager");
    expect(container.textContent).toContain("Which port?");
    // No submit path to reject: the control never renders.
    expect(container.querySelectorAll("button")).toHaveLength(0);
    void chat;
  });

  it("an interactive attach keeps the question surface fully interactive", () => {
    const { chat, ws, container } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1"); // builds the manager
    ws.fireMessage({
      type: "question",
      sessionId: "s1",
      questions: [{ key: "q1", message: "Which port?", options: ["3000", "8080"] }],
    });
    expect(container.textContent).not.toContain("asked the delegating manager");
    expect(container.querySelectorAll("button").length).toBeGreaterThan(0);
    void chat;
  });

  it("taskFollowup sends exactly ONE frame and paints no optimistic row", () => {
    const { chat, ws, container } = makeChat();
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: "w1",
      kind: "subagent",
      parentSessionId: "s1",
    });
    chat.setSession("w1");
    chat.taskFollowup("t1", "  left  ");
    const frames = ws
      .sent.map((s) => JSON.parse(s) as Sent)
      .filter((m) => m.type === "taskFollowup");
    expect(frames).toEqual([{ type: "taskFollowup", taskId: "t1", message: "left" }]);
    // No echo before the drain: the worker's own USER_MESSAGE event is the
    // row's sole bearer.
    expect(container.textContent).not.toContain("left");
    ws.fireMessage({ type: "userMessage", sessionId: "w1", content: "left" });
    expect(container.querySelectorAll(".message.user")).toHaveLength(1);
  });
});

// ── Lazy history windowing (chat layer, TASK W) ─────────────────────────────
// The chat owns the window state (id + oldestIndex) and the once-per-gap
// loadOlder guard; the manager owns the scroll geometry. These pins drive
// the wire pair end-to-end against the FakeWebSocket + dom-helper container.

describe("lazy history: chat layer loadOlder", () => {
  type Geo = { scrollTop: number; scrollHeight: number; clientHeight: number };

  function armed() {
    const ctx = makeChat();
    const { chat, container, ws } = ctx;
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
    chat.setSession("s1"); // builds the manager (the app does this in the callback)
    const c = container as unknown as Geo;
    c.scrollHeight = 5000;
    c.clientHeight = 500;
    const olderReqs = () =>
      ws.sent.map((s) => JSON.parse(s) as Sent).filter((m) => m.type === "loadOlder");
    const scrollEdge = () => {
      c.scrollTop = 4000;
      container.dispatchEvent(new Event("scroll"));
      c.scrollTop = 80;
      container.dispatchEvent(new Event("scroll"));
    };
    return { chat, container, ws, olderReqs, scrollEdge };
  }

  it("windowed logViewed arms the trigger; a top-zone edge sends ONE loadOlder per gap", () => {
    const { ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 12,
    });
    scrollEdge();
    const reqs = olderReqs();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!).toMatchObject({ logId: "cold-1", olderThan: 12 });
    // In-flight: more edges do NOT pile up requests.
    scrollEdge();
    expect(olderReqs()).toHaveLength(1);
  });

  it("a delivered page prepends, re-targets the next page, and hasOlder=false closes the seam", () => {
    const { chat, container, ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 12,
    });
    scrollEdge();
    const reqId = olderReqs()[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderResult",
      requestId: reqId,
      logId: "cold-1",
      entries: [
        { source: "input", content: "older question" },
        { source: "llm", content: "older answer" },
      ],
      oldestIndex: 6,
      hasOlder: true,
    });
    // Prepend landed in the real transcript (browse mode renders into it).
    expect(container.querySelector(".message.user")!.textContent).toContain("older question");
    scrollEdge();
    const reqs = olderReqs();
    expect(reqs).toHaveLength(2);
    expect(reqs[1]!).toMatchObject({ olderThan: 6 }); // re-targeted at the new head
    // The last page closes the window: no further requests, ever (this view).
    ws.fireMessage({
      type: "loadOlderResult", requestId: reqs[1]!.requestId, logId: "cold-1",
      entries: [], oldestIndex: 0, hasOlder: false,
    });
    scrollEdge();
    expect(olderReqs()).toHaveLength(2);
    void chat;
  });

  it("a refusal frees the in-flight slot; the next edge retries the same window (no retry loop)", () => {
    const { ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 12,
    });
    scrollEdge();
    const reqId = olderReqs()[0]!.requestId;
    ws.fireMessage({ type: "loadOlderResult", requestId: reqId, logId: "cold-1", error: "olderThan 12 is beyond log" });
    // No auto-retry scheduled -- the wire stays quiet until the user acts.
    expect(olderReqs()).toHaveLength(1);
    // The window stands; the next edge is the retry, same olderThan.
    scrollEdge();
    expect(olderReqs()).toHaveLength(2);
    expect(olderReqs()[1]!).toMatchObject({ olderThan: 12 });
  });

  it("an epoch_moved refusal CLOSES the seam: no prepend, no re-hit; navigation re-attests", () => {
    const { ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 12, epochToken: 4,
    });
    scrollEdge();
    const reqs = olderReqs();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!).toMatchObject({ olderThan: 12, epochToken: 4 });
    // A mid-socket /rewind moved the epoch; the correlated refusal is the
    // machine-readable class the seam closes on (re-hitting the stale index
    // would page the WRONG entries).
    ws.fireMessage({
      type: "loadOlderResult",
      requestId: reqs[0]!.requestId,
      logId: "cold-1",
      code: "epoch_moved",
      error: "The session's epoch moved (epochToken 4 is no longer current).",
    });
    scrollEdge();
    scrollEdge();
    expect(olderReqs()).toHaveLength(1);
    // A navigation re-attests and re-opens the seam with the NEW token.
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 30, epochToken: 9,
    });
    scrollEdge();
    const after = olderReqs();
    expect(after).toHaveLength(2);
    expect(after[1]!).toMatchObject({ olderThan: 30, epochToken: 9 });
  });

  it("a delivered page adopts the echoed epochToken for the next request", () => {
    const { ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1", hasOlder: true, oldestIndex: 8 }); // no token
    scrollEdge();
    expect(olderReqs()[0]!).not.toHaveProperty("epochToken");
    ws.fireMessage({
      type: "loadOlderResult",
      requestId: olderReqs()[0]!.requestId,
      logId: "s1",
      entries: [{ source: "input", content: "older" }],
      oldestIndex: 4,
      hasOlder: true,
      epochToken: 7, // the server echoes the epoch it cut the page from
    });
    scrollEdge();
    expect(olderReqs()[1]!).toMatchObject({ olderThan: 4, epochToken: 7 });
  });

  it("stale/mismatched replies drop: wrong id, wrong log -- never a prepend, never a freed slot misfire", () => {
    const { container, ws, olderReqs, scrollEdge } = armed();
    ws.fireMessage({
      type: "logViewed", logId: "cold-1", entries: [], hasOlder: true, oldestIndex: 12,
    });
    scrollEdge();
    const reqId = olderReqs()[0]!.requestId;
    // Wrong requestId: dropped, slot still held.
    ws.fireMessage({
      type: "loadOlderResult", requestId: (reqId as number) + 99, logId: "cold-1",
      entries: [{ source: "input", content: "stale" }], oldestIndex: 6, hasOlder: true,
    });
    expect(container.textContent).not.toContain("stale");
    scrollEdge();
    expect(olderReqs()).toHaveLength(1); // still one in flight
    // Right id, wrong log (pane moved on): dropped.
    ws.fireMessage({
      type: "loadOlderResult", requestId: reqId, logId: "other-log",
      entries: [{ source: "input", content: "wrong log" }], oldestIndex: 6, hasOlder: true,
    });
    expect(container.textContent).not.toContain("wrong log");
  });

  it("jump click while a page is in flight: one request, pin survives the page, wire stays quiet", () => {
    // Jump-to-bottom exclusivity pin: the click touches only scroll/follow/
    // its own visibility -- zero wire sends, zero browse-mode side effects.
    const host = document.createElement("div");
    const { chat, container, ws } = makeChat({ getJumpHost: () => host });
    chat.setSession("s1"); // builds the manager on this host
    const btn = host.querySelector(".jump-to-bottom") as HTMLElement;
    expect(btn).not.toBeNull();
    const olderReqsOf = () =>
      ws.sent.map((s) => JSON.parse(s) as Sent).filter((m) => m.type === "loadOlder");
    let base = 0;
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => base + container.children.length * 100,
    });
    const c = container as unknown as Geo;
    c.clientHeight = 300;
    // Windowed live session (a windowed FULL replay attests it).
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1", hasOlder: true, oldestIndex: 8 });
    // Paint the transcript tail through the live path.
    ws.fireMessage({ type: "userMessage", content: "older live tail" });
    ws.fireMessage({ type: "assistantMessage", content: "older answer" });
    base = 2000; // the tail lays out ~2000px tall (long messages)
    // Scroll up: pins drop, the top-zone edge requests the page.
    c.scrollTop = 500;
    container.dispatchEvent(new Event("scroll"));
    c.scrollTop = 100;
    container.dispatchEvent(new Event("scroll"));
    const reqs = olderReqsOf();
    expect(reqs).toHaveLength(1);
    expect(btn.hidden).toBe(false);
    // CLICK with the page still in flight: instant pin, no new wire frames.
    const sentBefore = ws.sent.length;
    btn.click();
    container.dispatchEvent(new Event("scroll")); // the browser's echo
    expect(ws.sent.length).toBe(sentBefore); // chrome only: zero sends
    expect(c.scrollTop).toBe(container.scrollHeight);
    expect(btn.hidden).toBe(true);
    expect(chat.sessionKindAtom()).toBeNull(); // the view kind rides sessionCreated only
    // The page lands on the jumped (pinned) view: anchoring restores to the
    // NEW bottom, the guarded echo swallows, follow survives.
    ws.fireMessage({
      type: "loadOlderResult", requestId: reqs[0]!.requestId, logId: "s1",
      entries: [{ source: "input", content: "older" }, { source: "llm", content: "answer" }],
      oldestIndex: 4, hasOlder: true,
    });
    container.dispatchEvent(new Event("scroll")); // the guarded restore echo
    expect(olderReqsOf()).toHaveLength(1); // no re-fire from any of this
    expect(c.scrollTop).toBe(container.scrollHeight); // STILL the bottom
    expect(btn.hidden).toBe(true); // follow pinned through the anchor
  });

  it("full replay attests the window; a delta for the same session keeps it; another session clears it", () => {
    const { chat, ws, olderReqs, scrollEdge } = armed();
    // Windowed FULL replay (sessionCreated fields, see attach.ts).
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1", hasOlder: true, oldestIndex: 8 });
    scrollEdge();
    const reqs = olderReqs();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!).toMatchObject({ logId: "s1", olderThan: 8 });
    ws.fireMessage({
      type: "loadOlderResult", requestId: reqs[0]!.requestId, logId: "s1",
      entries: [{ source: "input", content: "older live history" }], oldestIndex: 4, hasOlder: true,
    });
    // Delta reconnect for the SAME session: the held window head stays.
    ws.fireMessage({ type: "sessionCreated", sessionId: "s1", replayDelta: true });
    scrollEdge();
    expect(olderReqs()[1]!).toMatchObject({ olderThan: 4 });
    // Attach to ANOTHER session with no window fields: the seam closes.
    ws.fireMessage({ type: "sessionCreated", sessionId: "s2" });
    chat.setSession("s2", false);
    scrollEdge();
    expect(olderReqs()).toHaveLength(2);
  });
});

// ── History image stub fetch ────────────────────────────────────────────────
// The chat layer owns the socket half: a rendered stub box asks for its ONE
// image through C2S fetchImage (correlated requestId, the transcribe
// doctrine), addressed by the transcript CURRENTLY on screen -- the attached
// session, or the cold log while one is open. S2C fetchImageResult settles
// the waiting box (pixels or honest error).

describe("history image stub fetch (ruling C)", () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const stubImgs = [{ mimeType: "image/png", omitted: true, bytes: 614_400, entryIndex: 4, imageIndex: 0 }];

  it("a stubbed replay frame fetches through the socket and swaps in pixels", async () => {
    const { chat, ws, container } = makeChat();
    chat.setSession("s1");
    ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "x", images: stubImgs });
    expect(container.querySelector(".image-stub")).not.toBeNull();
    const req = ws.sent.map((s) => JSON.parse(s) as Sent).find((m) => m.type === "fetchImage");
    expect(req).toBeDefined();
    expect(req!.logId).toBe("s1");
    expect(req!.entryIndex).toBe(4);
    expect(req!.imageIndex).toBe(0);
    expect(typeof req!.requestId).toBe("number");
    ws.fireMessage({
      type: "fetchImageResult",
      requestId: req!.requestId,
      logId: "s1",
      entryIndex: 4,
      imageIndex: 0,
      image: { mimeType: "image/png", data: "QUJD" },
    });
    await flush();
    expect(container.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(container.querySelector(".image-stub")).toBeNull();
  });

  it("an honest refusal lands in the box", async () => {
    const { chat, ws, container } = makeChat();
    chat.setSession("s1");
    ws.fireMessage({ type: "toolCall", sessionId: "s1", name: "read", args: "{}" });
    ws.fireMessage({ type: "toolResult", sessionId: "s1", name: "read", output: "pic", images: stubImgs });
    const req = ws.sent.map((s) => JSON.parse(s) as Sent).find((m) => m.type === "fetchImage")!;
    ws.fireMessage({
      type: "fetchImageResult",
      requestId: req!.requestId,
      logId: "s1",
      entryIndex: 4,
      imageIndex: 0,
      error: "entryIndex 4 is beyond log \"s1\" (2 entries).",
    });
    await flush();
    expect(container.querySelector(".image-stub")!.textContent).toContain("beyond log");
    expect(container.querySelector("img")).toBeNull();
  });

  it("while a cold log is on screen the fetch names the LOG, not the attached session", () => {
    const { chat, ws } = makeChat();
    chat.setSession("s1");
    ws.fireMessage({ type: "logViewed", logId: "cold-1", entries: [] });
    // The app renders the viewed entries through the manager; the fetch seam
    // must follow the transcript ON SCREEN (viewedLogId), not the socket's
    // attached session.
    chat.messageListAtom()!.renderLogEntries([
      { source: "input", content: "old", images: stubImgs },
    ] as never);
    const req = ws.sent.map((s) => JSON.parse(s) as Sent).find((m) => m.type === "fetchImage");
    expect(req!.logId).toBe("cold-1");
  });

  it("a stale or unknown requestId reply is silently dropped (transcribe doctrine)", async () => {
    const { chat, ws, container } = makeChat();
    chat.setSession("s1");
    ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "x", images: stubImgs });
    ws.fireMessage({ type: "fetchImageResult", requestId: 9999, logId: "s1", image: { mimeType: "image/png", data: "QUJD" } });
    await flush();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".image-stub")).not.toBeNull();
  });

  it("a socket death rejects waiting boxes honestly (no dangling promise)", async () => {
    // The close routes through /verify; stub it and capture the 3 s
    // reconnect timer (the handshake suite's trick) so this costs no wall
    // clock and no network.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ status: 503 }) as Response) as unknown as typeof fetch;
    const timers = captureLongTimers();
    try {
      const { chat, ws, container } = makeChat();
      chat.setSession("s1");
      ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "x", images: stubImgs });
      ws.onclose?.();
      await new Promise((r) => realSetTimeout(r, 0)); // let the verify settle
      expect(container.querySelector(".image-stub")!.textContent).toContain("connection closed");
      expect(container.querySelector("img")).toBeNull();
      timers.fireCaptured(); // drain the reconnect timer
    } finally {
      globalThis.fetch = originalFetch;
      timers.restore();
    }
  });
});

// ── Catch-up dots: task activity that arrived while off screen ──────────────
// chat.ts's catchupAtom is the dot engine. Two channels carry task rows to
// the client and both feed the same rule + store: the taskUpdate feed (per-
// task deltas; carries questionPending, which the sidecar never rides) and
// the SESSIONS sidecar stamp (the fleet-wide scheduleSidebarRefresh re-push
// -- the only channel that carries a BACKGROUND manager's settle on main,
// since TASK_UPDATE frames reach only the attached manager's socket). The
// viewing rule covers at least the attached session and any session whose
// worker is the pane's subject (the deck's join rule's own fact); clearing
// rides the attach itself (the act of attaching IS the look). Storage is the
// thinking-pref idiom: guarded, throwing-safe, the dot survives a reload.

describe("catch-up dots (task activity while off screen)", () => {
  const win = window as unknown as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;

  /** Map-backed window.localStorage (the reasoning-visibility describe's
   *  idiom; chat reads it at createChat and on every dot write). */
  function storageWith(entries: Record<string, string> = {}): Map<string, string> {
    const map = new Map<string, string>(Object.entries(entries));
    win.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    return map;
  }

  /** Private-mode Safari / blocked origin: even the property access throws. */
  function storageThatThrows(): void {
    Object.defineProperty(win, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: localStorage access denied");
      },
    });
  }

  afterEach(() => {
    delete win.localStorage; // also drops a defineProperty getter
    if (prevLocalStorage !== undefined) win.localStorage = prevLocalStorage;
  });

  const task = (over: Partial<TaskInfoWire> = {}): TaskInfoWire => ({
    taskId: "t-1",
    description: "do the thing",
    sessionId: null,
    status: "running",
    createdAt: Date.now() - 5000,
    startedAt: Date.now() - 4000,
    endedAt: null,
    activeMs: 1000,
    inRun: true,
    turnStartedAt: Date.now() - 1000,
    ...over,
  });

  /** Attach the socket to a session the way the server's attach burst does. */
  function attachTo(ws: FakeWebSocket, sid: string): void {
    ws.fireMessage({ type: "sessionCreated", sessionId: sid });
  }

  it("a settle for a session NOT on screen lights its dot; the same event for the ATTACHED session does not", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-a"); // the pane is on sess-a
    expect(chat.catchupAtom().size).toBe(0);

    // The feed channel: a first-seen row is a spawn announcement -- no dot.
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-b", sessionId: "sess-b" }) });
    expect(chat.catchupAtom().size).toBe(0);
    // The settle: status change on a known task of an off-screen session.
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-b", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);

    // The SAME event for the attached session: the pane is on sess-a, so its
    // own board moving is the look -- no dot.
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-a", sessionId: "sess-a" }) });
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-a", sessionId: "sess-a", status: "completed", endedAt: Date.now() }),
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);

    // A questionPending flip lights too, with NO status change (the flip is
    // the feed channel's exclusive carrier -- the sidecar never rides it).
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-c", sessionId: "sess-c" }) });
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-c", sessionId: "sess-c", questionPending: true }),
    });
    expect([...chat.catchupAtom()].sort()).toEqual(["sess-b", "sess-c"]);
  });

  it("clicking the session clears its dot (switchSession AND the attach landing)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-a");
    const settle = (taskId: string, sessionId: string): void => {
      ws.fireMessage({ type: "taskUpdate", task: task({ taskId, sessionId }) });
      ws.fireMessage({
        type: "taskUpdate",
        task: task({ taskId, sessionId, status: "completed", endedAt: Date.now() }),
      });
    };
    settle("t-b", "sess-b");
    settle("t-c", "sess-c");
    expect(chat.catchupAtom().size).toBe(2);

    // The click: the act of attaching IS the look.
    chat.switchSession("sess-b");
    expect([...chat.catchupAtom()]).toEqual(["sess-c"]);

    // The attach landing (the server's sessionCreated -- also the reconnect's
    // path): the same clear.
    attachTo(ws, "sess-c");
    expect(chat.catchupAtom().size).toBe(0);
  });

  it("the dot survives a reload: the persisted set round-trips through localStorage", () => {
    const store = storageWith();
    const first = makeChat();
    attachTo(first.ws, "sess-a");
    first.ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-b", sessionId: "sess-b" }) });
    first.ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-b", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
    });
    expect([...first.chat.catchupAtom()]).toEqual(["sess-b"]);
    // The write landed in storage (the reload's source of truth).
    expect(JSON.parse(store.get(CATCHUP_STORAGE_KEY) ?? "null")).toEqual(["sess-b"]);
    first.chat.disconnect();

    // Reload simulation: a fresh chat hydrates the dot from storage.
    const second = makeChat();
    expect([...second.chat.catchupAtom()]).toEqual(["sess-b"]);
    // And the fresh page still clears it on the click.
    second.chat.switchSession("sess-b");
    expect(second.chat.catchupAtom().size).toBe(0);
  });

  it("a throwing localStorage degrades: no crash, no hydrated dot, saves swallowed", () => {
    storageThatThrows();
    const { chat, ws } = makeChat(); // createChat reads storage: no crash
    expect(chat.catchupAtom().size).toBe(0); // nothing hydrates from a dead store
    attachTo(ws, "sess-a");
    // Live activity still lights the in-memory dot (only persistence is lost).
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-b", sessionId: "sess-b" }) });
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-b", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
    chat.switchSession("sess-b"); // the clear path writes too: swallowed
    expect(chat.catchupAtom().size).toBe(0);
  });

  it("the sidecar stamp lights the dot for a BACKGROUND manager's settle (main's only channel)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-a");
    const rowA = { id: "sess-a", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
    const rowB = { id: "sess-b", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
    // First stamp: baseline only -- arrival is not a transition (page-load
    // lineage would otherwise light every card at once).
    ws.fireMessage({
      type: "sessions",
      sessions: [rowA, { ...rowB, subagents: [task({ taskId: "t-s", sessionId: "sess-b" })] }],
    });
    expect(chat.catchupAtom().size).toBe(0);
    // The settle rides the stamp (the live-task frames never reach a socket
    // attached elsewhere): sess-b is off screen -> dot.
    ws.fireMessage({
      type: "sessions",
      sessions: [
        rowA,
        {
          ...rowB,
          subagents: [
            task({ taskId: "t-s", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
          ],
        },
      ],
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
    // A repeated stamp with no change lights nothing further (and the dot
    // stays lit until the look clears it).
    ws.fireMessage({
      type: "sessions",
      sessions: [
        rowA,
        {
          ...rowB,
          subagents: [
            task({ taskId: "t-s", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
          ],
        },
      ],
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
  });

  it("the attached session's own stamp moving lights nothing (sidecar channel)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-b"); // the pane is on sess-b
    const rowB = { id: "sess-b", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
    ws.fireMessage({
      type: "sessions",
      sessions: [{ ...rowB, subagents: [task({ taskId: "t-s", sessionId: "sess-b" })] }],
    });
    ws.fireMessage({
      type: "sessions",
      sessions: [
        {
          ...rowB,
          subagents: [
            task({ taskId: "t-s", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
          ],
        },
      ],
    });
    expect(chat.catchupAtom().size).toBe(0);
  });

  it("a worker pane keeps its manager's board on screen: the manager's settle lights nothing", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-m");
    // The feed holds the manager's board (a worker attach's empty snapshot
    // never re-attests it -- the worker-view staleness the join rule reads).
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: "t-m", sessionId: "sess-m", agentSessionId: "wsess-m" })] });
    // The pane moves to the manager's worker (the deck is on screen per the
    // join rule: a worker pane IS looking at its manager's board).
    attachTo(ws, "wsess-m");
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-m", sessionId: "sess-m", agentSessionId: "wsess-m", status: "completed", endedAt: Date.now() }) });
    expect(chat.catchupAtom().size).toBe(0);
    // The SAME settle with the pane elsewhere lights the manager.
    attachTo(ws, "sess-x");
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-m2", sessionId: "sess-m" }) });
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-m2", sessionId: "sess-m", status: "completed", endedAt: Date.now() }),
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-m"]);
  });

  it("garbage storage means no dots; a quota-full save only costs the reload", () => {
    storageWith({ [CATCHUP_STORAGE_KEY]: "{not json" });
    const broken = makeChat();
    expect(broken.chat.catchupAtom().size).toBe(0); // unparseable: none
    broken.chat.disconnect();

    // The store exists but refuses writes (quota exceeded), and carries
    // garbage entries: only the string ids hydrate, and the dot still rides
    // the page for this lifetime.
    storageWith({ [CATCHUP_STORAGE_KEY]: '["sess-a", 5, null]' });
    (win.localStorage as { setItem: (k: string, v: string) => void }).setItem = () => {
      throw new Error("QuotaExceededError: the disk is full");
    };
    const quota = makeChat();
    expect([...quota.chat.catchupAtom()]).toEqual(["sess-a"]); // garbage ids dropped
    attachTo(quota.ws, "sess-z");
    quota.ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-q", sessionId: "sess-q" }) });
    quota.ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-q", sessionId: "sess-q", status: "completed", endedAt: Date.now() }),
    });
    expect([...quota.chat.catchupAtom()].sort()).toEqual(["sess-a", "sess-q"]);
  });

  it("a session that never had subagent activity carries no dot; dead sessions' dots prune", () => {
    const store = storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-a");
    ws.fireMessage({
      type: "sessions",
      sessions: [{ id: "sess-a", connectedClients: 0, createdAt: 1, lastActivityAt: 1 }],
    });
    expect(chat.catchupAtom().size).toBe(0); // no activity ever: no dot
    // Seed a dot, then drop the session from the list: the prune kills it.
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "t-b", sessionId: "sess-b" }) });
    ws.fireMessage({
      type: "taskUpdate",
      task: task({ taskId: "t-b", sessionId: "sess-b", status: "completed", endedAt: Date.now() }),
    });
    expect(chat.catchupAtom().size).toBe(1);
    ws.fireMessage({
      type: "sessions",
      sessions: [{ id: "sess-a", connectedClients: 0, createdAt: 1, lastActivityAt: 1 }],
    });
    expect(chat.catchupAtom().size).toBe(0);
    expect(JSON.parse(store.get(CATCHUP_STORAGE_KEY) ?? "null")).toEqual([]);
  });

  it("a dead manager's sidecar baseline dies with it: its return re-baselines, it does not diff", () => {
    storageWith();
    const { chat, ws } = makeChat();
    attachTo(ws, "sess-a");
    const rowA = { id: "sess-a", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
    const rowB = { id: "sess-b", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
    const stampB = (rows: TaskInfoWire[]): void => {
      ws.fireMessage({ type: "sessions", sessions: [rowA, { ...rowB, subagents: rows }] });
    };
    stampB([task({ taskId: "t-s", sessionId: "sess-b" })]); // baseline only
    expect(chat.catchupAtom().size).toBe(0);

    // sess-b leaves the list: its baseline prunes with the dots and the look
    // stamps (the map itself is closure-private, so the pin reads the one
    // behavior the prune changes).
    ws.fireMessage({ type: "sessions", sessions: [rowA] });

    // sess-b returns with the task settled. A surviving baseline would diff
    // this as a transition (running -> completed) and light the card; the
    // pruned one treats the return as a first sighting, which is not
    // activity (the spawn-boundary rule).
    stampB([task({ taskId: "t-s", sessionId: "sess-b", status: "completed", endedAt: Date.now() })]);
    expect(chat.catchupAtom().size).toBe(0);
  });
});
// ── Catch-up dots on the stamp channel (shape 2) ────────────────────────────
// The stamp now carries THIS lifetime's task rows (agent-sessions'
// #liveRowsByManager), so the sidecar channel is the one that carries a
// background manager's settle in production. These pins own the RULE on that
// channel: the spawn boundary (a first sighting is not activity), the
// materialized settle, the question flip, and the cross-reload baseline that
// the look stamps make attributable.

describe("catch-up dots: the stamp channel's spawn boundary and reload baseline", () => {
  const win = window as unknown as Record<string, unknown>;
  const prevLocalStorage = win.localStorage;

  function storageWith(entries: Record<string, string> = {}): Map<string, string> {
    const map = new Map<string, string>(Object.entries(entries));
    win.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    return map;
  }

  afterEach(() => {
    delete win.localStorage;
    if (prevLocalStorage !== undefined) win.localStorage = prevLocalStorage;
  });

  const stampRow = (over: Partial<TaskInfoWire> = {}): TaskInfoWire => ({
    taskId: "t-s",
    description: "do the thing",
    sessionId: "sess-b",
    status: "running",
    createdAt: 1000,
    startedAt: 1000,
    endedAt: null,
    activeMs: 500,
    inRun: true,
    turnStartedAt: 1000,
    ...over,
  });

  const rowA = { id: "sess-a", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };
  const rowB = { id: "sess-b", connectedClients: 0, createdAt: 1, lastActivityAt: 1 };

  /** A sessions frame carrying one manager's stamp. */
  function frame(subagents?: TaskInfoWire[]): Record<string, unknown> {
    return {
      type: "sessions",
      sessions: [rowA, subagents === undefined ? rowB : { ...rowB, subagents }],
    };
  }

  it("a first-seen queued row is a spawn; the settle that follows is the activity", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });

    // Baseline: the manager's board is empty.
    ws.fireMessage(frame());
    expect(chat.catchupAtom().size).toBe(0);

    // The spawn arrives on a LATER stamp: first-sighted, so a spawn
    // announcement -- the same boundary the feed channel draws.
    ws.fireMessage(frame([stampRow({ status: "queued", inRun: false, turnStartedAt: null })]));
    expect(chat.catchupAtom().size).toBe(0);

    // The settle: a known row's status change.
    ws.fireMessage(frame([stampRow({ status: "completed", endedAt: 4000, inRun: false, turnStartedAt: null })]));
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
  });

  it("a first-sighted SETTLED row is a materialized settle; a first-sighted live one is not", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });
    ws.fireMessage(frame());
    // A task that spawned AND settled between two stamps (the debounce
    // collapsed the pair) arrives first-sighted and terminal: the settle
    // happened out of sight and is owed.
    ws.fireMessage(frame([stampRow({ status: "completed", endedAt: 4000, inRun: false, turnStartedAt: null })]));
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
  });

  it("a first-sighted live row on a LATER stamp stays silent (the spawn boundary holds)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });
    ws.fireMessage(frame());
    ws.fireMessage(frame([stampRow({ status: "running" })]));
    ws.fireMessage(frame([stampRow({ status: "running", activeMs: 900, turnStartedAt: 2000 })]));
    expect(chat.catchupAtom().size).toBe(0);
  });

  it("a background worker's question flip rides the stamp (live rows carry questionPending)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });
    ws.fireMessage(frame([stampRow({ status: "running" })]));
    ws.fireMessage(frame([stampRow({ status: "running", questionPending: true })]));
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
  });

  it("a stamp row leaving the board is not activity; its return diffs honestly", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });
    ws.fireMessage(frame([stampRow({ status: "running" })]));
    // Eviction: the registry dropped the record, so the stamp no longer
    // carries it. Absence is not activity -- the dot must not light on a row
    // that simply aged out of the bound.
    ws.fireMessage(frame([]));
    expect(chat.catchupAtom().size).toBe(0);
    // The row comes back settled (a respawn on a reused id, or the durable
    // lineage attesting it): a real change against the held row.
    ws.fireMessage(frame([stampRow({ status: "completed", endedAt: 9000, inRun: false, turnStartedAt: null })]));
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);
  });

  it("the attached session's first-sighted settle lights nothing (viewing suppression)", () => {
    storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-b" }); // the pane is on B
    ws.fireMessage({
      type: "sessions",
      sessions: [{ ...rowB, subagents: [stampRow({ status: "completed", endedAt: 4000 })] }],
    });
    expect(chat.catchupAtom().size).toBe(0);
  });

  it("cross-reload: a settle AFTER the last look lights at the baseline; one before does not", () => {
    // The look stamps persist (a reload keeps them), so the baseline branch
    // can still attribute a settle that landed while the page was closed.
    storageWith({ [CATCHUP_VIEWED_KEY]: JSON.stringify({ "sess-b": 2000, "sess-c": 8000 }) });
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });

    // sess-b: last looked at 2000, the task ended at 4000 -- owed.
    // sess-c: last looked at 8000, the task ended at 4000 -- already seen.
    ws.fireMessage({
      type: "sessions",
      sessions: [
        rowA,
        { ...rowB, subagents: [stampRow({ status: "completed", endedAt: 4000 })] },
        {
          id: "sess-c",
          connectedClients: 0,
          createdAt: 1,
          lastActivityAt: 1,
          subagents: [stampRow({ taskId: "t-c", sessionId: "sess-c", status: "completed", endedAt: 4000 })],
        },
      ],
    });
    expect([...chat.catchupAtom()]).toEqual(["sess-b"]);

    // A manager with no recorded look has no reference: its first stamp stays
    // silent (the page-load rule -- otherwise every card dots on reload).
    storageWith(); // a page that never recorded a look
    const fresh = makeChat();
    fresh.ws.fireMessage({ type: "sessionCreated", sessionId: "sess-a" });
    fresh.ws.fireMessage({
      type: "sessions",
      sessions: [rowA, { ...rowB, subagents: [stampRow({ status: "completed", endedAt: 4000 })] }],
    });
    expect(fresh.chat.catchupAtom().size).toBe(0);
    fresh.chat.disconnect();
  });

  it("the look is recorded on the attach, whether or not a dot was waiting", () => {
    const store = storageWith();
    const { chat, ws } = makeChat();
    ws.fireMessage({ type: "sessionCreated", sessionId: "sess-b" });
    const viewed = JSON.parse(store.get(CATCHUP_VIEWED_KEY) ?? "null") as Record<string, number>;
    expect(typeof viewed["sess-b"]).toBe("number");
    // The clear is still the no-op it was for a session without a dot: no dot
    // write at all, only the look stamp moved.
    expect(chat.catchupAtom().size).toBe(0);
    expect(store.get(CATCHUP_STORAGE_KEY)).toBeUndefined();
  });
});
