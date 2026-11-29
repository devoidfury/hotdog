// Edit-and-resend in the browser: the id stamped on a user row is the only
// thing the pencil addresses, the inline editor sends exactly one frame, and
// the correlated reply either truncates the tail (and claims the fresh echo)
// or leaves the DOM alone behind an honest notice.

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { OUTBOX_STORAGE_KEY } from "@extensions/webui/ui/composer/outbox.ts";
import { FakeWebSocket, useFakeWebSocket } from "../dom-helper/index.ts";

type Sent = Record<string, unknown>;

let chat: ChatController | null = null;

useFakeWebSocket();

const win = window as unknown as Record<string, unknown>;

function makeChat(): { ws: FakeWebSocket; chat: ChatController; container: HTMLElement } {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
  });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireOpen();
  ws.fireMessage({ type: "authOk" });
  ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
  chat.setSession("s1");
  return { ws, chat, container };
}

const frames = (ws: FakeWebSocket, type: string): Sent[] =>
  ws.sent.map((s) => JSON.parse(s) as Sent).filter((f) => f.type === type);

const userRows = (container: HTMLElement) =>
  [...container.querySelectorAll(".message.user")];

/** Paint one webui prompt row (the echo a live webui send settles on). */
function paintPrompt(id: string, text: string): void {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireMessage({ type: "userMessage", sessionId: "s1", content: text, clientMessageId: id });
}

afterEach(() => {
  chat?.disconnect();
  chat = null;
  delete win.localStorage;
});

describe("user-row identity", () => {
  it("stamps data-client-message-id on a live echo and answers to the pencil", () => {
    const { container } = makeChat();
    paintPrompt("c1", "first prompt");
    const row = userRows(container)[0]!;
    expect(row.getAttribute("data-client-message-id")).toBe("c1");
    expect(row.querySelector(".edit-resend")).not.toBeNull();
  });

  it("a restored outbox row carries the id too (it is the same field)", () => {
    const map = new Map<string, string>([
      [
        OUTBOX_STORAGE_KEY,
        JSON.stringify({ s1: [{ id: "q1", text: "queued prompt", ts: Date.now() }] }),
      ],
    ]);
    win.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    const { container } = makeChat();
    const row = userRows(container)[0]!;
    expect(row.getAttribute("data-client-message-id")).toBe("q1");
    expect(row.classList.contains("queued")).toBe(true);
  });

  it("no id on the frame means no affordance, ever", () => {
    const { container } = makeChat();
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.fireMessage({ type: "userMessage", sessionId: "s1", content: "typed at the CLI" });
    const row = userRows(container)[0]!;
    expect(row.getAttribute("data-client-message-id")).toBeNull();
    expect(row.querySelector(".edit-resend")).toBeNull();
  });

  it("a peek or a log read has no affordance either", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "mine");
    expect(userRows(container)[0]!.querySelector(".edit-resend")).not.toBeNull();
    // The durable-log read flips the named view: the pencil sweeps off.
    ws.fireMessage({ type: "logViewed", logId: "cold-1", entries: [] });
    expect(userRows(container)[0]!.querySelector(".edit-resend")).toBeNull();
  });
});

describe("the inline editor", () => {
  it("opens prefilled, and Save emits exactly one editResend with the row's id", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "original text");
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    const area = row.querySelector(".edit-input") as unknown as HTMLTextAreaElement;
    expect(area.value).toBe("original text");
    area.value = "corrected text";
    (row.querySelector(".edit-save") as HTMLElement).click();
    const sent = frames(ws, "editResend");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: "editResend",
      sessionId: "s1",
      clientMessageId: "c1",
      content: "corrected text",
      requestId: 1,
    });
    expect(row.querySelector(".edit-form")).toBeNull();
  });

  it("Enter submits and Escape cancels without sending", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "text");
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    const area = row.querySelector(".edit-input") as HTMLElement;
    area.dispatchEvent({ type: "keydown", key: "Escape" } as unknown as Event);
    expect(row.querySelector(".edit-form")).toBeNull();
    expect(frames(ws, "editResend")).toHaveLength(0);
    // Row text survived the cancel untouched.
    expect(row.querySelector(".content")!.textContent).toBe("text");

    (row.querySelector(".edit-resend") as HTMLElement).click();
    const area2 = row.querySelector(".edit-input") as unknown as HTMLTextAreaElement;
    area2.value = "submitted by Enter";
    (area2 as unknown as HTMLElement).dispatchEvent({ type: "keydown", key: "Enter" } as unknown as Event);
    expect(frames(ws, "editResend")).toHaveLength(1);
  });
});

describe("the correlated reply", () => {
  it("ok truncates every row past the cut and the fresh echo settles the row", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "first");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "answer one" });
    other.fireMessage({ type: "userMessage", sessionId: "s1", content: "second", clientMessageId: "c2" });
    other.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "answer two" });
    expect(userRows(container)).toHaveLength(2);

    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "first, better";
    (row.querySelector(".edit-save") as HTMLElement).click();
    const requestId = frames(ws, "editResend")[0]!.requestId;

    other.fireMessage({ type: "editResendResult", sessionId: "s1", requestId, ok: true, clientMessageId: "fresh-1" });
    const rows = userRows(container);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.querySelector(".content")!.textContent).toBe("first, better");
    expect(rows[0]!.querySelector(".edited-marker")!.textContent).toBe("(edited)");
    expect(rows[0]!.getAttribute("data-client-message-id")).toBe("fresh-1");
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(0);

    // The echo settles it in place: no second row for the same id.
    other.fireMessage({ type: "userMessage", sessionId: "s1", content: "first, better", clientMessageId: "fresh-1" });
    expect(userRows(container)).toHaveLength(1);
  });

  it("a refusal paints the honest text and leaves the DOM untouched", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "first");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "assistantMessage", sessionId: "s1", content: "answer" });
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "changed";
    (row.querySelector(".edit-save") as HTMLElement).click();
    const requestId = frames(ws, "editResend")[0]!.requestId;

    other.fireMessage({
      type: "editResendResult",
      sessionId: "s1",
      requestId,
      ok: false,
      errorText: "Index #1 is no longer in this lineage (lower entries were cut or compacted away).",
    });
    const system = container.querySelector(".message.system-message")!.textContent ?? "";
    expect(system).toContain("no longer in this lineage");
    expect(userRows(container)).toHaveLength(1);
    expect(row.querySelector(".content")!.textContent).toBe("first");
    expect(row.getAttribute("data-client-message-id")).toBe("c1");
    expect(row.querySelector(".edited-marker")).toBeNull();
  });

  it("a reply for an unknown requestId, or another session, changes nothing", () => {
    const { container } = makeChat();
    paintPrompt("c1", "first");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "editResendResult", sessionId: "s1", requestId: 99, ok: true, clientMessageId: "x" });
    other.fireMessage({ type: "editResendResult", sessionId: "other", requestId: 1, ok: true, clientMessageId: "x" });
    expect(userRows(container)[0]!.getAttribute("data-client-message-id")).toBe("c1");
    expect(container.querySelector(".message.system-message")).toBeNull();
  });
});

describe("the failed turn's retry", () => {
  it("appears on the last isRunError row when idle and resends the prompt unchanged", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "do the thing");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "provider exploded", isRunError: true });
    const failed = container.querySelector(".message.command-result.run-error")!;
    const retry = failed.querySelector(".retry-resend");
    expect(retry).not.toBeNull();
    (retry as HTMLElement).click();
    const sent = frames(ws, "editResend");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.clientMessageId).toBe("c1");
    expect(sent[0]!.content).toBe("do the thing");
  });

  it("is retired while a run is in flight, and never rides an ordinary result row", () => {
    const { container } = makeChat();
    paintPrompt("c1", "text");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "/model set", });
    expect(container.querySelector(".retry-resend")).toBeNull();

    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "boom", isRunError: true });
    expect(container.querySelector(".retry-resend")).not.toBeNull();
    // The run starts: the affordance goes (a retry never queues over a turn).
    other.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    expect(container.querySelector(".retry-resend")).toBeNull();
  });

  it("arrives on the idle edge, in the wire's real order (error lands mid-run)", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "go");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "boom", isRunError: true });
    // Mid-run: the row is marked, the affordance waits for the turn to close.
    expect(container.querySelector(".message.command-result.run-error")).not.toBeNull();
    expect(container.querySelector(".retry-resend")).toBeNull();
    other.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: false });
    expect(container.querySelector(".retry-resend")).not.toBeNull();
    (container.querySelector(".retry-resend") as HTMLElement).click();
    const sent = frames(ws, "editResend");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toBe("go");
  });

  it("offers nothing when no addressable prompt sits above the failed turn", () => {
    const { container } = makeChat();
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "userMessage", sessionId: "s1", content: "typed at the CLI" });
    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "boom", isRunError: true });
    expect(container.querySelector(".retry-resend")).toBeNull();
  });

  it("is gone when a system notice lands BELOW the failed row (the tail moved)", () => {
    const { container } = makeChat();
    paintPrompt("c1", "text");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "commandResult", sessionId: "s1", content: "boom", isRunError: true });
    expect(container.querySelector(".retry-resend")).not.toBeNull();
    other.fireMessage({ type: "systemMessage", sessionId: "s1", content: "profile switched" });
    expect(container.querySelector(".retry-resend")).toBeNull();
  });
});

describe("the cut's seam re-attestation", () => {
  it("an accepted cut re-attests the epoch: the reconnect carries no cursor", async () => {
    // sessionStorage is what carries the reconnect coordinate; the harness
    // window has none by default, so install one before the chat boots.
    const store = new Map<string, string>();
    win.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ status: 503 }) as Response) as unknown as typeof fetch;
    const realSetTimeout = globalThis.setTimeout;
    const captured: Array<() => void> = [];
    globalThis.setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) =>
      typeof ms === "number" && ms >= 1000
        ? (captured.push(cb), 9000 + captured.length)
        : realSetTimeout(cb as never, ms, ...rest)) as unknown as typeof setTimeout;
    try {
      const { container } = makeChat();
      const first = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      // A clean delta attach: the cursor is a valid reconnect coordinate.
      first.fireMessage({ type: "sessionState", sessionId: "s1", key: "cursor", value: 9 });
      paintPrompt("c1", "text");
      const row = userRows(container)[0]!;
      (row.querySelector(".edit-resend") as HTMLElement).click();
      (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "rewritten";
      (row.querySelector(".edit-save") as HTMLElement).click();
      first.fireMessage({
        type: "editResendResult",
        sessionId: "s1",
        requestId: 1,
        ok: true,
        clientMessageId: "fresh-1",
      });

      // The cut appended a RESET: the held cursor indexes a DEAD epoch, so the
      // next connect must drop it (full replay), session still remembered.
      first.onclose?.();
      await new Promise((r) => realSetTimeout(r, 0)); // let the /verify settle
      for (const cb of captured.splice(0)) cb();
      const next = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      expect(new URL(next.url).searchParams.get("session")).toBe("s1");
      expect(new URL(next.url).searchParams.get("cursor")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = realSetTimeout;
      delete win.sessionStorage;
    }
  });

  it("an ok reply for a session the pane left still dirties the ledger", async () => {
    // An accepted cut dirties the ledger even when the reply names another
    // session: the next connect replays rather than indexing a transcript it
    // no longer knows. (The prompt row is a local outbox restore, so the
    // foreign ok is the only thing here that can dirty it.)
    const store = new Map<string, string>();
    win.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    };
    const ls = new Map<string, string>([
      [
        OUTBOX_STORAGE_KEY,
        JSON.stringify({ s1: [{ id: "q1", text: "queued prompt", ts: Date.now() }] }),
      ],
    ]);
    win.localStorage = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => void ls.set(k, String(v)),
      removeItem: (k: string) => void ls.delete(k),
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ status: 503 }) as Response) as unknown as typeof fetch;
    const realSetTimeout = globalThis.setTimeout;
    const captured: Array<() => void> = [];
    globalThis.setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) =>
      typeof ms === "number" && ms >= 1000
        ? (captured.push(cb), 9000 + captured.length)
        : realSetTimeout(cb as never, ms, ...rest)) as unknown as typeof setTimeout;
    try {
      const { container } = makeChat();
      const first = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      first.fireMessage({ type: "sessionState", sessionId: "s1", key: "cursor", value: 9 });
      const row = userRows(container)[0]!;
      expect(row.getAttribute("data-client-message-id")).toBe("q1");
      (row.querySelector(".edit-resend") as HTMLElement).click();
      (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "moved on";
      (row.querySelector(".edit-save") as HTMLElement).click();
      first.fireMessage({
        type: "editResendResult",
        sessionId: "other",
        requestId: 1,
        ok: true,
        clientMessageId: "fresh-1",
      });
      // The pane's rows stand (the reply addressed another transcript)...
      expect(row.getAttribute("data-client-message-id")).toBe("q1");
      // ...but the accepted cut dirties the ledger: the reconnect replays.
      first.onclose?.();
      await new Promise((r) => realSetTimeout(r, 0));
      for (const cb of captured.splice(0)) cb();
      const next = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      expect(new URL(next.url).searchParams.get("session")).toBe("s1");
      expect(new URL(next.url).searchParams.get("cursor")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = realSetTimeout;
      delete win.sessionStorage;
    }
  });
});

describe("client-side refusals (view, connectivity, and run posture)", () => {
  it("disconnected: honest refusal row, no frame on the wire", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "text");
    ws.close();
    ws.onclose?.();
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "typed offline";
    (row.querySelector(".edit-save") as HTMLElement).click();
    expect(frames(ws, "editResend")).toHaveLength(0);
    expect(container.querySelector(".message.system-message")!.textContent).toContain(
      "Disconnected -- edits need the wire",
    );
  });

  it("mid-run: honest refusal, nothing sent", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "text");
    const other = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    other.fireMessage({ type: "sessionState", sessionId: "s1", key: "working", value: true });
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "over the run";
    (row.querySelector(".edit-save") as HTMLElement).click();
    expect(frames(ws, "editResend")).toHaveLength(0);
    expect(container.querySelector(".message.system-message")!.textContent).toContain("in flight");
  });

  it("a wire drop before the answer says so instead of pretending nothing happened", () => {
    const { ws, container } = makeChat();
    paintPrompt("c1", "text");
    const row = userRows(container)[0]!;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    (row.querySelector(".edit-input") as unknown as HTMLTextAreaElement).value = "sent, unanswered";
    (row.querySelector(".edit-save") as HTMLElement).click();
    expect(frames(ws, "editResend")).toHaveLength(1);
    ws.onclose?.();
    expect(container.querySelector(".message.system-message")!.textContent).toContain("never arrived");
  });
});
