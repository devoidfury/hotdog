/// <reference lib="dom" />
// The composer queue box (composer/queue-box.tsx) on the dom-helper DOM:
// the chat runs over FakeWebSocket; the box is mounted with the app's own
// atom->render wiring (no App boot). Pins the ingest -> rows path, the two
// affordances' frames, and the honest paths (refusal row, ghost editor).

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { setChat } from "@extensions/webui/ui/session.ts";
import {
  QueuedBox,
  queueAtom,
  queueEditingAtom,
  ingestQueue,
  queuePreview,
  QUEUE_PREVIEW_MAX,
} from "@extensions/webui/ui/composer/queue-box.tsx";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";
import { mount, type DomNode } from "@utils/jsx";
import { MessageBus } from "@core/session/message-bus.ts";
import type { OutputEvent } from "@core/context/output.ts";
import { toS2CMessage } from "@extensions/websocket/wire-messages.ts";

useFakeWebSocket();

let chat: ChatController | null = null;
let stopRender: (() => void) | null = null;

function makeChat(): { ws: FakeWebSocket; container: HTMLElement } {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
  });
  setChat(chat);
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireOpen();
  ws.fireMessage({ type: "authOk" });
  ws.fireMessage({ type: "sessionCreated", sessionId: "s1" });
  chat.setSession("s1");
  return { ws, container };
}

/** Mount the box with the app's repaint wiring (both atoms drive it). */
function mountBox(): Element {
  const host = document.createElement("div");
  const mounted = mount(QueuedBox(), host as unknown as DomNode);
  stopRender?.();
  const un1 = queueAtom.effect(() => mounted.render(QueuedBox()));
  const un2 = queueEditingAtom.effect(() => mounted.render(QueuedBox()));
  stopRender = () => {
    un1();
    un2();
  };
  return host;
}

const sent = (ws: FakeWebSocket): Array<Record<string, unknown>> =>
  ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);

const rows = (host: Element) => [...host.querySelectorAll(".queue-row")];

function pushQueue(ws: FakeWebSocket, items: unknown[]): void {
  ws.fireMessage({ type: "queueUpdate", sessionId: "s1", items });
}

afterEach(() => {
  stopRender?.();
  stopRender = null;
  queueAtom([]);
  queueEditingAtom(null);
  chat?.disconnect();
  chat = null;
  setChat(null);
});

describe("queue box rendering", () => {
  it("renders nothing until the first queueUpdate lands", () => {
    const { ws } = makeChat();
    const host = mountBox();
    expect(host.querySelector("#queue-box")).toBeNull();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "do the thing" }]);
    const box = host.querySelector("#queue-box");
    expect(box).not.toBeNull();
    expect(rows(host)).toHaveLength(1);
    expect(rows(host)[0]!.querySelector(".queue-mode")!.textContent).toBe("queued");
    expect(rows(host)[0]!.querySelector(".queue-preview")!.textContent).toBe("do the thing");
  });

  it("tells the two kinds apart: a steer reads 'steering', a turn 'queued'", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [
      { id: "q1", mode: "steer", text: "mid-run thought" },
      { id: "q2", mode: "turn", text: "next turn" },
    ]);
    expect(rows(host).map((r) => r.querySelector(".queue-mode")!.textContent)).toEqual([
      "steering",
      "queued",
    ]);
  });

  it("the empty view collapses the box; malformed rows drop", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "one" }]);
    expect(rows(host)).toHaveLength(1);
    pushQueue(ws, [{ id: "q1", mode: "turn" }, { mode: "turn", text: "no id" }, "junk"]);
    expect(rows(host)).toHaveLength(0);
    expect(host.querySelector("#queue-box")).toBeNull();
  });

  it("a frame for another session does not touch this box", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "mine" }]);
    ws.fireMessage({ type: "queueUpdate", sessionId: "s2", items: [{ id: "q9", mode: "turn", text: "theirs" }] });
    expect(rows(host).map((r) => r.querySelector(".queue-preview")!.textContent)).toEqual(["mine"]);
  });

  it("a system notice never becomes a row: bus view -> wire frame -> box", () => {
    const { ws } = makeChat();
    const host = mountBox();
    const emitted: OutputEvent[] = [];
    const bus = new MessageBus({
      sessionManager: { getAgent: () => null } as any,
      sink: { emit: (e) => { emitted.push(e); } },
    });
    bus.enqueue("my follow-up");
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", steering: true, system: true });
    // Ride the REAL frame the server pushes for this queue state: the bus's
    // own QUEUE_UPDATE event through the websocket mapping. The tag never
    // rides the wire (the wire shape is byte-identical); the bus's view
    // exclusion is the whole reason the notice renders no row.
    const frame = toS2CMessage(emitted[emitted.length - 1]!, "s1");
    ws.fireMessage(frame as unknown as Record<string, unknown>);
    expect(rows(host)).toHaveLength(1);
    expect(rows(host)[0]!.querySelector(".queue-preview")!.textContent).toBe("my follow-up");
  });

  it("the preview is one collapsed line, ellipsized past the cap", () => {
    expect(queuePreview("line one\nline two")).toBe("line one line two");
    const long = "x".repeat(QUEUE_PREVIEW_MAX + 50);
    const shown = queuePreview(long);
    expect(shown.length).toBe(QUEUE_PREVIEW_MAX + 1);
    expect(shown.endsWith("…")).toBe(true);
  });
});

describe("queue box cancel", () => {
  it("the × sends exactly one queueCancel frame for the row's id", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [
      { id: "q1", mode: "turn", text: "one" },
      { id: "q2", mode: "steer", text: "two" },
    ]);
    rows(host)[1]!.querySelector(".queue-row-cancel")!.dispatchEvent({ type: "click" } as unknown as Event);
    const cancels = sent(ws).filter((f) => f.type === "queueCancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ sessionId: "s1", id: "q2" });
    expect(typeof cancels[0]!.requestId).toBe("number");
  });
});

describe("queue box edit", () => {
  it("Edit opens the inline editor pre-filled; Enter sends queueEdit and closes it", async () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "original words" }]);
    rows(host)[0]!.querySelector(".queue-row-edit")!.dispatchEvent({ type: "click" } as unknown as Event);
    // The prefill rides a microtask (the uncontrolled-input idiom).
    await Promise.resolve();
    const input = host.querySelector(".queue-edit-input")!;
    expect((input as unknown as { value: string }).value).toBe("original words");
    (input as unknown as { value: string }).value = "better words";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    host
      .querySelector(".queue-edit-input")!
      .dispatchEvent({ type: "keydown", key: "Enter", preventDefault: () => {} } as unknown as Event);
    const edits = sent(ws).filter((f) => f.type === "queueEdit");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ sessionId: "s1", id: "q1", content: "better words" });
    expect(host.querySelector(".queue-edit-input")).toBeNull();
  });

  it("Escape closes the editor without sending", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "original" }]);
    rows(host)[0]!.querySelector(".queue-row-edit")!.dispatchEvent({ type: "click" } as unknown as Event);
    host
      .querySelector(".queue-edit-input")!
      .dispatchEvent({ type: "keydown", key: "Escape", preventDefault: () => {} } as unknown as Event);
    expect(host.querySelector(".queue-edit-input")).toBeNull();
    expect(sent(ws).filter((f) => f.type === "queueEdit")).toHaveLength(0);
  });

  it("an empty draft never sends", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "original" }]);
    rows(host)[0]!.querySelector(".queue-row-edit")!.dispatchEvent({ type: "click" } as unknown as Event);
    const input = host.querySelector(".queue-edit-input")!;
    (input as unknown as { value: string }).value = "   ";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    host
      .querySelector(".queue-edit-input")!
      .dispatchEvent({ type: "keydown", key: "Enter", preventDefault: () => {} } as unknown as Event);
    expect(sent(ws).filter((f) => f.type === "queueEdit")).toHaveLength(0);
  });

  it("the item leaving the queue closes the open editor (no save onto a ghost)", () => {
    const { ws } = makeChat();
    const host = mountBox();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "original" }]);
    rows(host)[0]!.querySelector(".queue-row-edit")!.dispatchEvent({ type: "click" } as unknown as Event);
    expect(host.querySelector(".queue-edit-input")).not.toBeNull();
    pushQueue(ws, []); // the item started its turn
    expect(host.querySelector(".queue-edit-input")).toBeNull();
    expect(queueEditingAtom()).toBeNull();
  });
});

describe("queue op verdicts", () => {
  it("an ok verdict is silent; a refusal lands as an honest system row", () => {
    const { ws, container } = makeChat();
    mountBox();
    ws.fireMessage({ type: "queueOpResult", sessionId: "s1", requestId: 1, ok: true });
    expect(container.querySelector(".message.system-message")).toBeNull();
    ws.fireMessage({
      type: "queueOpResult",
      sessionId: "s1",
      requestId: 2,
      ok: false,
      error: "That message is no longer queued.",
    });
    expect(container.querySelector(".message.system-message")!.textContent).toContain(
      "That message is no longer queued.",
    );
  });
});

describe("ingestQueue (direct)", () => {
  it("accepts a pre-attach frame (the atom is unset) but drops a foreign session after attach", () => {
    const { ws } = makeChat();
    // chat.setSession already set the atom; a foreign frame drops.
    ws.fireMessage({ type: "queueUpdate", sessionId: "other", items: [{ id: "q1", mode: "turn", text: "x" }] });
    expect(queueAtom()).toEqual([]);
    // A same-session frame lands.
    ws.fireMessage({ type: "queueUpdate", sessionId: "s1", items: [{ id: "q1", mode: "turn", text: "x" }] });
    expect(queueAtom()).toEqual([{ id: "q1", mode: "turn", text: "x" }]);
    // Pre-attach (atom cleared to null): the attach's own re-attestation lands.
    ingestQueue([{ id: "q2", mode: "steer", text: "y" }]);
    expect(queueAtom().map((i) => i.id)).toEqual(["q2"]);
  });

  it("switching sessions clears the box", () => {
    const { ws } = makeChat();
    pushQueue(ws, [{ id: "q1", mode: "turn", text: "mine" }]);
    expect(queueAtom()).toHaveLength(1);
    chat!.switchSession("s2");
    expect(queueAtom()).toEqual([]);
  });
});