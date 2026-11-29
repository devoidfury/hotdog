    // Durable-send outbox (webui): prompts persist BEFORE the socket is
    // touched, settle on the echo carrying their id, flush FIFO on the
    // authOk seam, and come back across a reload marked queued. FakeWebSocket
    // global, map-backed window.localStorage, captured 3s reconnect timers.

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import {
  OUTBOX_STORAGE_KEY,
  OUTBOX_MAX,
  OUTBOX_MAX_TOTAL_ROWS,
  OUTBOX_TTL_MS,
  appendOutbox,
  type OutboxEntry,
} from "@extensions/webui/ui/composer/outbox.ts";
import { FakeWebSocket, useFakeWebSocket } from "../dom-helper/index.ts";
import { composerForView, ATTACHED_VIEW } from "@extensions/webui/ui/chat/chat-view-state.ts";

type Sent = Record<string, unknown>;

let chat: ChatController | null = null;

useFakeWebSocket();

const win = window as unknown as Record<string, unknown>;

function storageWith(entries: Record<string, string> = {}): Map<string, string> {
  const map = new Map<string, string>(Object.entries(entries));
  win.localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
  return map;
}

const readOutbox = (map: Map<string, string>): Record<string, OutboxEntry[]> =>
  JSON.parse(map.get(OUTBOX_STORAGE_KEY) ?? "{}") as Record<string, OutboxEntry[]>;

function makeChat(): { ws: FakeWebSocket; chat: ChatController; container: HTMLElement } {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
  });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  return { ws, chat, container };
}

/** Attach s1 the way the wire does it (open, auth, sessionCreated, setSession). */
function attach(ctx: { ws: FakeWebSocket; chat: ChatController; container: HTMLElement }) {
  ctx.ws.fireOpen(); // auth
  ctx.ws.fireMessage({ type: "authOk" });
  ctx.ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
  ctx.chat.setSession("s1");
}

const queuedRows = (container: HTMLElement) =>
  [...container.querySelectorAll(".message.user.queued")];

const realSetTimeout = globalThis.setTimeout;
function captureLongTimers() {
  const captured: Array<() => void> = [];
  globalThis.setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) {
      captured.push(cb);
      return 1000 + captured.length;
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

afterEach(() => {
  chat?.disconnect();
  chat = null;
  delete win.localStorage;
});

describe("composer connectivity posture", () => {
  it("disconnected attached view KEEPS the composer operable -- Enter queues", () => {
    const c = composerForView({ ...ATTACHED_VIEW, attachedId: "s1" }, false);
    expect(c.enabled).toBe(true);
    expect(c.placeholder).toContain("queues");
    expect(c.actions.send).toBe(true);
  });

  it("disconnected worker view locks: steering has no durable queue", () => {
    const c = composerForView({ ...ATTACHED_VIEW, attachedId: "s1", workerView: true }, false);
    expect(c.enabled).toBe(false);
    expect(c.placeholder).toContain("reconnect");
    expect(c.actions.send).toBe(false);
  });

  it("connected posture is byte-identical to the default", () => {
    expect(composerForView({ ...ATTACHED_VIEW, attachedId: "s1" }, true)).toEqual(
      composerForView({ ...ATTACHED_VIEW, attachedId: "s1" }),
    );
  });
});

describe("durable-send outbox", () => {
  it("Enter during a disconnect persists the prompt and renders it queued", () => {
    const map = storageWith();
    const ctx = makeChat();
    attach(ctx);
    const before = ctx.ws.sent.length;

    // Kill the wire, then send: no frame may leave, the row is durable + visible.
    ctx.ws.readyState = FakeWebSocket.CLOSED;
    const result = ctx.chat.sendMessage("queue me up");
    expect(result).toBe("queued");
    expect(ctx.ws.sent).toHaveLength(before); // nothing hit the dead socket
    expect(ctx.chat.workingAtom()).toBe(false); // no working lie while queued
    const rows = queuedRows(ctx.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("queue me up");
    expect(rows[0]!.textContent).toContain("Queued for reconnect");
    expect(readOutbox(map)["s1"]).toEqual([
      { id: readOutbox(map)["s1"]![0]!.id, text: "queue me up", ts: expect.any(Number) },
    ]);
  });

  it("reconnect flushes every unsettled row FIFO, exactly once, with its id", async () => {
    const timers = captureLongTimers();
    try {
      const map = storageWith();
      const ctx = makeChat();
      attach(ctx);
      ctx.ws.readyState = FakeWebSocket.CLOSED;
      ctx.chat.sendMessage("first");
      ctx.chat.sendMessage("second");
      const ids = readOutbox(map)["s1"]!.map((r) => r.id);
      expect(ids).toHaveLength(2);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({ status: 503 }) as Response) as unknown as typeof fetch;
      try {
        ctx.ws.onclose?.(); // /verify answers down -> the 3s reconnect is armed
        await Promise.resolve();
        timers.fireCaptured();
      } finally {
        globalThis.fetch = originalFetch;
      }
      const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      ws2.fireOpen(); // auth
      ws2.fireMessage({ type: "authOk" });
      const sends = ws2.sent
        .map((x) => JSON.parse(x) as Sent)
        .filter((m) => m.type === "send");
      expect(sends.map((m) => m.clientMessageId)).toEqual(ids); // FIFO, one frame each
      expect(sends.map((m) => m.content)).toEqual(["first", "second"]);
      expect(sends.every((m) => m.sessionId === "s1")).toBe(true);
      // Echoing one settles only that row; the other keeps waiting.
      ws2.fireMessage({ type: "userMessage", sessionId: "s1", content: "first", clientMessageId: ids[0]! });
      expect(readOutbox(map)["s1"]!.map((r) => r.id)).toEqual([ids[1]!]);
    } finally {
      timers.restore();
    }
  });

  it("reload restores undelivered rows as queued; attachment rows say they were dropped", () => {
    const map = storageWith({
      [OUTBOX_STORAGE_KEY]: JSON.stringify({
        s1: [
          { id: "r-1", text: "plain pending", ts: Date.now() },
          { id: "r-2", text: "with files", ts: Date.now(), att: true },
        ],
      }),
    });
    const ctx = makeChat();
    attach(ctx);
    const rows = queuedRows(ctx.container);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("plain pending");
    expect(rows[1]!.textContent).toContain("with files");
    expect(rows[1]!.textContent).toContain("attachments were not kept");
    expect(rows[0]!.textContent).not.toContain("attachments were not kept");
    // The reload sends them out (authOk flush), rows stay until echoed.
    const sends = ctx.ws.sent
      .map((s) => JSON.parse(s) as Sent)
      .filter((m) => m.type === "send");
    expect(sends.map((m) => m.clientMessageId)).toEqual(["r-1", "r-2"]);
    expect(readOutbox(map)["s1"]).toHaveLength(2);
  });

  it("the echo carrying the id settles the row and removes the stored entry", () => {
    const map = storageWith({
      [OUTBOX_STORAGE_KEY]: JSON.stringify({ s1: [{ id: "a-1", text: "ack me", ts: Date.now() }] }),
    });
    const ctx = makeChat();
    attach(ctx);
    expect(queuedRows(ctx.container)).toHaveLength(1);
    ctx.ws.fireMessage({
      type: "userMessage",
      sessionId: "s1",
      content: "ack me",
      clientMessageId: "a-1",
    });
    expect(readOutbox(map)["s1"]).toBeUndefined(); // acked: gone from storage
    expect(queuedRows(ctx.container)).toHaveLength(0); // no queued mark left...
    const userRows = [...ctx.container.querySelectorAll(".message.user")];
    expect(userRows).toHaveLength(1); // ...and no duplicate row either
    expect(userRows[0]!.textContent).toContain("ack me");
  });

  it("a second echo of the same id never paints a second row", () => {
    const ctx0 = makeChat();
    attach(ctx0);
    ctx0.ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "once", clientMessageId: "dup-1" });
    ctx0.ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "once", clientMessageId: "dup-1" });
    expect([...ctx0.container.querySelectorAll(".message.user")]).toHaveLength(1);
  });

  it("the cap refuses visibly: 50 rows full, the next send keeps its text and says so", () => {
    const rows = Array.from({ length: OUTBOX_MAX }, (_, i) => ({ id: `cap-${i}`, text: `p${i}`, ts: Date.now() }));
    const map = storageWith({ [OUTBOX_STORAGE_KEY]: JSON.stringify({ s1: rows }) });
    const ctx = makeChat();
    attach(ctx);
    const result = ctx.chat.sendMessage("one too many");
    expect(result).toBe("refused");
    expect(readOutbox(map)["s1"]).toHaveLength(OUTBOX_MAX); // nothing was appended
    expect(ctx.container.textContent).toContain("Outbox full");
    expect(ctx.container.textContent).not.toContain("one too many"); // never sent, never shown as queued
  });

  it("a live send rides the socket with its id and keeps the optimistic working posture", () => {
    const map = storageWith();
    const ctx = makeChat();
    attach(ctx);
    const result = ctx.chat.sendMessage("live now");
    expect(result).toBe("sent");
    expect(ctx.chat.workingAtom()).toBe(true);
    const last = JSON.parse(ctx.ws.sent[ctx.ws.sent.length - 1]!) as Sent;
    expect(last).toMatchObject({ type: "send", sessionId: "s1", content: "live now" });
    expect(typeof last.clientMessageId).toBe("string");
    // The outbox row exists until the echo acks it.
    expect(readOutbox(map)["s1"]).toHaveLength(1);
    ctx.ws.fireMessage({
      type: "userMessage",
      sessionId: "s1",
      content: "live now",
      clientMessageId: last.clientMessageId,
    });
    expect(readOutbox(map)["s1"]).toBeUndefined();
    // And the transcript row renders exactly once (from the echo).
    expect([...ctx.container.querySelectorAll(".message.user")]).toHaveLength(1);
  });

  it("the echo of a NON-active session settles its row without switching", () => {
    // The flush walks every session's rows, so an echo for s2 lands while
    // the pane is attached to s1: the row must settle, not re-flush forever.
    const map = storageWith({
      [OUTBOX_STORAGE_KEY]: JSON.stringify({
        s2: [{ id: "q-2", text: "queued under s2", ts: Date.now() }],
      }),
    });
    const ctx = makeChat();
    attach(ctx); // attached to s1
    const sends = ctx.ws.sent
      .map((x) => JSON.parse(x) as Sent)
      .filter((m) => m.type === "send" && m.sessionId === "s2");
    expect(sends.map((m) => m.clientMessageId)).toEqual(["q-2"]); // flush rode it
    ctx.ws.fireMessage({
      type: "userMessage",
      sessionId: "s2",
      content: "queued under s2",
      clientMessageId: "q-2",
    });
    expect(readOutbox(map)["s2"]).toBeUndefined(); // acked WITHOUT a switch
    expect(ctx.chat.sessionIdAtom()).toBe("s1");
    expect(ctx.container.querySelectorAll(".message.user")).toHaveLength(0); // foreign echo not rendered
  });

  it("a setItem that throws refuses: the prompt was never written, never 'queued'", () => {
    const map = storageWith();
    (win.localStorage as { setItem: (k: string, v: string) => void }).setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const ctx = makeChat();
    attach(ctx);
    const before = ctx.ws.sent.length;
    const result = ctx.chat.sendMessage("quota me");
    expect(result).toBe("refused"); // not a "queued" that evaporates on reload
    expect(ctx.ws.sent).toHaveLength(before); // nothing rode the socket
    expect(queuedRows(ctx.container)).toHaveLength(0);
    expect(ctx.container.textContent).toContain("Outbox full");
    expect(map.has(OUTBOX_STORAGE_KEY)).toBe(false); // the key never landed
  });

  it("a queued send with files does NOT claim they were dropped (the flush resends)", () => {
    storageWith();
    const ctx = makeChat();
    attach(ctx);
    ctx.ws.readyState = FakeWebSocket.CLOSED;
    const files = [{ name: "a.txt", mimeType: "text/plain", data: "aGVsbG8=" }];
    const result = ctx.chat.sendMessage("with a file", files);
    expect(result).toBe("queued");
    const rows = queuedRows(ctx.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Queued for reconnect");
    expect(rows[0]!.textContent).not.toContain("attachments were not kept");
  });

  it("a queued steer rides the flush still steering", () => {
    const map = storageWith();
    const ctx = makeChat();
    attach(ctx);
    ctx.ws.readyState = FakeWebSocket.CLOSED;
    expect(ctx.chat.sendMessage("steer later", undefined, true)).toBe("queued");
    expect(readOutbox(map)["s1"]![0]!.steer).toBe(true);
    ctx.ws.readyState = FakeWebSocket.OPEN;
    ctx.ws.fireMessage({ type: "authOk" }); // the reconnect seam
    const sends = ctx.ws.sent
      .map((x) => JSON.parse(x) as Sent)
      .filter((m) => m.type === "send" && m.clientMessageId === readOutbox(map)["s1"]![0]!.id);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ content: "steer later", steering: true });
  });

  it("rows past the TTL die at the flush instead of re-sending forever", () => {
    // A dead session never acks; the day-old row dies at the authOk seam.
    const stale = Date.now() - OUTBOX_TTL_MS - 60_000;
    const map = storageWith({
      [OUTBOX_STORAGE_KEY]: JSON.stringify({
        s1: [
          { id: "old-1", text: "ancient", ts: stale },
          { id: "fresh-1", text: "recent", ts: Date.now() },
        ],
      }),
    });
    const ctx = makeChat();
    attach(ctx); // the authOk flush prunes the stale row and rides only the fresh one
    const sends = ctx.ws.sent
      .map((x) => JSON.parse(x) as Sent)
      .filter((m) => m.type === "send");
    expect(sends.map((m) => m.clientMessageId)).toEqual(["fresh-1"]);
    expect(readOutbox(map)["s1"]!.map((r) => r.id)).toEqual(["fresh-1"]);
  });
});

describe("outbox storage bounds", () => {
  function memStorage(seed: Record<string, OutboxEntry[]>) {
    const map = new Map<string, string>([[OUTBOX_STORAGE_KEY, JSON.stringify(seed)]]);
    return {
      map,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
  }

  it("the total ceiling evicts the globally-oldest rows across sessions", () => {
    // Four full sessions sit exactly at the ceiling; a fifth append must
    // drop the oldest row in the WHOLE map (s1's first), not the new one.
    const seed: Record<string, OutboxEntry[]> = {};
    let ts = 1;
    for (const sid of ["s1", "s2", "s3", "s4"]) {
      seed[sid] = Array.from({ length: OUTBOX_MAX }, (_, i) => ({
        id: `${sid}-${i}`,
        text: `p${ts}`,
        ts: ts++,
      }));
    }
    const s = memStorage(seed);
    expect(appendOutbox("s5", { id: "s5-0", text: "newest", ts: ts }, s)).toBe(true);
    const after = JSON.parse(s.map.get(OUTBOX_STORAGE_KEY) ?? "{}") as Record<
      string,
      OutboxEntry[]
    >;
    const total = Object.values(after).reduce((n, rows) => n + rows.length, 0);
    expect(total).toBe(OUTBOX_MAX_TOTAL_ROWS);
    expect(after["s1"]!.some((r) => r.id === "s1-0")).toBe(false); // the globally oldest paid
    expect(after["s1"]).toHaveLength(OUTBOX_MAX - 1);
    expect(after["s5"]).toHaveLength(1); // the fresh row stayed
  });
});
