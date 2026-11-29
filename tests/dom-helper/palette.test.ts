/// <reference lib="dom" />
// The Ctrl+K command palette (composer/palette.tsx) on the dom-helper DOM:
// the chat runs over FakeWebSocket and the composer textarea is attached
// through dom-refs directly (no App boot -- app.test.tsx owns that).

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { setChat } from "@extensions/webui/ui/session.ts";
import { attachChatInput } from "@extensions/webui/ui/dom-refs.ts";
import { completionAtom, onChatKeydown } from "@extensions/webui/ui/composer/composer.ts";
import {
  CommandPalette,
  closePalette,
  filterPalette,
  onPaletteQuery,
  openPalette,
  paletteAtom,
  togglePalette,
} from "@extensions/webui/ui/composer/palette.tsx";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";
import { mount, type DomNode } from "@utils/jsx";

useFakeWebSocket();

let chat: ChatController | null = null;
let stopRender: (() => void) | null = null;

function makeChat(): { ws: FakeWebSocket } {
  const container = document.createElement("div");
  chat = createChat({ token: "tok", host: "test.host", getMessageListContainer: () => container });
  setChat(chat);
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireOpen();
  chat.setSession("s1");
  return { ws };
}

/** Mount the overlay with the app's own repaint wiring (atom -> render). */
function mountPalette(): Element {
  const host = document.createElement("div");
  const mounted = mount(CommandPalette(), host as unknown as DomNode);
  stopRender?.();
  stopRender = paletteAtom.effect(() => mounted.render(CommandPalette()));
  return host;
}

function sent(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
}

function completeReqs(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return sent(ws).filter((f) => f.type === "complete");
}

const NAMES = ["/help", "/model", "/tokens", "/sessions"];

function replyNames(ws: FakeWebSocket): void {
  const req = completeReqs(ws).at(-1)!;
  ws.fireMessage({
    type: "completions",
    requestId: req.requestId,
    prefix: "/",
    options: NAMES.map((v) => ({ value: v, display: v })),
  });
}

function fireInput(el: Element, value: string): void {
  (el as unknown as { value: string }).value = value;
  el.dispatchEvent({ type: "input", currentTarget: el } as unknown as Event);
}

function fireKey(el: Element, key: string, over: Record<string, unknown> = {}): void {
  el.dispatchEvent({ type: "keydown", key, currentTarget: el, preventDefault: () => {}, ...over } as unknown as Event);
}

afterEach(() => {
  // Unsubscribe first: the teardown writes below must not drive a render
  // into a discarded host.
  stopRender?.();
  stopRender = null;
  closePalette(); // a test that left the overlay open must not leak state
  paletteAtom(null);
  completionAtom(null);
  chat?.disconnect();
  chat = null;
  setChat(null);
  attachChatInput(null);
});

// The palette returns focus to the composer textarea held in dom-refs;
// attach one bare node per test.
function attachComposerTextarea(value = "keep me"): { ta: Element; focusSpy: HTMLElement } {
  const ta = document.createElement("textarea");
  (ta as unknown as { value: string }).value = value;
  attachChatInput(ta as unknown as HTMLTextAreaElement);
  return { ta, focusSpy: ta as unknown as HTMLElement };
}

describe("command palette open/close", () => {
  it("opens exactly ONE completion request per connection and renders the names", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    const reqs = completeReqs(ws);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.line).toBe("/");
    expect(reqs[0]!.cursorPos).toBe(1);
    expect(reqs[0]!.sessionId).toBe("s1");
    replyNames(ws);
    const items = Array.from(host.querySelectorAll(".completion-item"));
    expect(Array.from(items).map((el) => el.textContent)).toEqual(NAMES);
    const dialog = host.querySelector("#command-palette")!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("command-palette-title");
  });

  it("the reopen paints from the cache; the REFRESH rides the close", async () => {
    const { ws } = makeChat();
    mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    closePalette();
    // Close refreshes: a second request is in flight for the next open.
    expect(completeReqs(ws)).toHaveLength(2);
    openPalette();
    await Promise.resolve();
    // Opening with a fresh-enough cache sends nothing new, and the cached
    // list paints immediately.
    expect(completeReqs(ws)).toHaveLength(2);
    expect(paletteAtom()!.options.map((o) => o.value)).toEqual(NAMES);
  });

  it("toggle opens, and toggles closed", async () => {
    makeChat();
    mountPalette();
    togglePalette();
    await Promise.resolve();
    expect(paletteAtom()).not.toBeNull();
    togglePalette();
    expect(paletteAtom()).toBeNull();
  });

  it("Escape closes and hands focus back to the composer textarea", async () => {
    const { ws } = makeChat();
    const { ta } = attachComposerTextarea();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    expect(document.activeElement).toBe(input as unknown as globalThis.Element);
    fireKey(input, "Escape");
    expect(paletteAtom()).toBeNull();
    expect(document.activeElement).toBe(ta as unknown as globalThis.Element);
  });

  it("a mousedown on a row runs it without touching the composer", async () => {
    const { ws } = makeChat();
    attachComposerTextarea();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const second = host.querySelectorAll(".completion-item")[1]!;
    second.dispatchEvent({
      type: "mousedown",
      preventDefault: () => {},
    } as unknown as Event);
    expect(paletteAtom()).toBeNull();
    const cmd = sent(ws).find((f) => f.type === "command");
    expect(cmd).toMatchObject({ sessionId: "s1", command: "/model" });
  });
});

describe("command palette input", () => {
  it("type-ahead filters the names client-side; no match says so", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "mod");
    expect(Array.from(host.querySelectorAll(".completion-item")).map((el) => el.textContent)).toEqual(["/model"]);
    fireInput(input, "zzz");
    expect(host.querySelectorAll(".completion-item")).toHaveLength(0);
    expect(host.querySelector(".combobox-empty")!.textContent).toBe("No matching command");
  });

  it("typing in the palette NEVER leaks into the composer textarea", async () => {
    const { ws } = makeChat();
    const { ta } = attachComposerTextarea("keep me");
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    fireInput(host.querySelector("#command-palette-input")!, "/help");
    expect((ta as unknown as { value: string }).value).toBe("keep me");
  });

  it("ArrowUp/ArrowDown move the highlight and wrap (the completion grammar)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    const activeText = () =>
      host.querySelector(".completion-item.active")!.textContent;
    expect(activeText()).toBe("/help");
    fireKey(input, "ArrowDown");
    expect(activeText()).toBe("/model");
    fireKey(input, "ArrowUp");
    expect(activeText()).toBe("/help");
    // Wrap: one more up from the first row lands on the last.
    fireKey(input, "ArrowUp");
    expect(activeText()).toBe("/sessions");
    // Filtering resets the highlight to the head of the narrowed list.
    fireInput(input, "sess");
    expect(activeText()).toBe("/sessions");
  });

  it("Enter runs the selected command through sendSlashCommand and closes", async () => {
    const { ws } = makeChat();
    const { ta } = attachComposerTextarea();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "toke");
    fireKey(input, "Enter");
    expect(paletteAtom()).toBeNull();
    const cmd = sent(ws).find((f) => f.type === "command");
    expect(cmd).toMatchObject({ sessionId: "s1", command: "/tokens" });
    // Focus came back with the close.
    expect(document.activeElement).toBe(ta as unknown as globalThis.Element);
  });

  it("Enter with nothing matching is inert (no frame, no close, no submit)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "zzz");
    fireKey(input, "Enter");
    expect(paletteAtom()).not.toBeNull();
    expect(sent(ws).some((f) => f.type === "command")).toBe(false);
  });

  it("filterPalette matches the name or the description, case-insensitively", () => {
    const options = [
      { value: "/help" },
      { value: "/model", description: "Switch to a different model" },
      { value: "/tokens", description: "Show token usage" },
    ];
    expect(filterPalette({ options, query: "MOD", index: 0 }).map((o) => o.value)).toEqual([
      "/model",
    ]);
    expect(filterPalette({ options, query: "usage", index: 0 }).map((o) => o.value)).toEqual([
      "/tokens",
    ]);
  });

  it("onPaletteQuery on a closed palette is inert", () => {
    expect(paletteAtom()).toBeNull();
    onPaletteQuery("help");
    expect(paletteAtom()).toBeNull();
  });
});

describe("command palette descriptions", () => {
  it("renders each description beside the name; options without one stay bare", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    const req = completeReqs(ws).at(-1)!;
    ws.fireMessage({
      type: "completions",
      requestId: req.requestId,
      prefix: "/",
      options: [
        { value: "/model", display: "/model", description: "Switch to a different model" },
        { value: "/tokens", display: "/tokens" },
      ],
    });
    const items = Array.from(host.querySelectorAll(".completion-item"));
    expect(items[0]!.querySelector(".command-item-description")!.textContent).toBe(
      "Switch to a different model",
    );
    expect(items[1]!.querySelector(".command-item-description")).toBeNull();
  });

  it("type-ahead can find a command through its description", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    const req = completeReqs(ws).at(-1)!;
    ws.fireMessage({
      type: "completions",
      requestId: req.requestId,
      prefix: "/",
      options: [
        { value: "/help", display: "/help", description: "Show help" },
        { value: "/tokens", display: "/tokens", description: "Show token usage" },
      ],
    });
    fireInput(host.querySelector("#command-palette-input")!, "usage");
    const items = Array.from(host.querySelectorAll(".completion-item"));
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("/tokens");
  });
});

describe("command palette suppresses the completion menu", () => {
  it("a completion reply that lands while the palette is open dies at the callback", async () => {
    const { ws } = makeChat();
    const ta = document.createElement("textarea");
    (ta as unknown as { value: string }).value = "/mo";
    attachChatInput(ta as unknown as HTMLTextAreaElement);
    // The composer asks for completions (Tab), then the palette opens with
    // the reply still in flight.
    onChatKeydown({
      key: "Tab",
      currentTarget: ta,
      preventDefault: () => {},
    } as unknown as KeyboardEvent);
    const req = completeReqs(ws).at(-1)!;
    openPalette();
    await Promise.resolve();
    ws.fireMessage({
      type: "completions",
      requestId: req.requestId,
      prefix: "/mo",
      options: [{ value: "/model", display: "/model" }],
    });
    expect(completionAtom()).toBeNull();
    // The palette's own request stays independent and still answers.
    replyNames(ws);
    expect(paletteAtom()!.options.map((o) => o.value)).toEqual(NAMES);
  });
});
