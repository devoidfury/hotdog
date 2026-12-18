/// <reference lib="dom" />
// The Ctrl+K command palette (composer/palette.tsx) on the dom-helper DOM:
// the chat runs over FakeWebSocket and the composer textarea is attached
// through dom-refs directly (no App boot -- the app-wiring suites (app-*.test.tsx) own that).

import { describe, it, expect, afterEach, jest } from "bun:test";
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
  openPaletteFiles,
  onSearchFilesReply,
  paletteAtom,
  PALETTE_IGNORES_STORAGE_KEY,
  setQuickFileOpener,
  SEARCH_DEBOUNCE_MS,
  SEARCH_TIMEOUT_MS,
  togglePaletteIgnores,
} from "@extensions/webui/ui/composer/palette.tsx";
import type { SearchFileMatchWire } from "@extensions/websocket/protocol.ts";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";
import { mount, type DomNode } from "@utils/jsx";

useFakeWebSocket();

let chat: ChatController | null = null;
let stopRender: (() => void) | null = null;

function makeChat(): { ws: FakeWebSocket } {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
    onSearchFiles: onSearchFilesReply,
  });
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
  setQuickFileOpener(() => {}); // the files-mode seam must not leak either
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

  it("the list is a listbox of options; the input carries the activedescendant", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const list = host.querySelector("#command-palette-listbox")!;
    expect(list.getAttribute("role")).toBe("listbox");
    const items = Array.from(host.querySelectorAll(".completion-item"));
    expect(items.length).toBeGreaterThan(1);
    expect(items.map((i) => i.getAttribute("role"))).toEqual(items.map(() => "option"));
    expect(items[0]!.getAttribute("aria-selected")).toBe("true");
    expect(items[1]!.getAttribute("aria-selected")).toBe("false");
    const input = host.querySelector("#command-palette-input")!;
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe("command-palette-listbox");
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-opt-0");
    closePalette();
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

// ── FILES mode ("@ <name>"): server search, client ranking ─────────────────

function searchReqs(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return sent(ws).filter((f) => f.type === "searchFiles");
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// The atom-driven repaint is queued as a microtask. The three timeout tests
// below run under fake timers (which do NOT freeze microtasks), so they yield
// here instead of sleeping to let the render land before asserting the DOM.
async function settleRenders(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

function replySearch(
  ws: FakeWebSocket,
  requestId: unknown,
  payload: { matches?: SearchFileMatchWire[]; truncated?: boolean; ignored?: boolean; error?: string },
): void {
  ws.fireMessage({ type: "searchFilesResult", requestId, ...payload });
}

const rowTexts = (host: Element): string[] =>
  Array.from(host.querySelectorAll(".completion-item")).map((el) => el.textContent ?? "");

describe("command palette files mode", () => {
  it("@ flips the placeholder and promises files; the empty term sends nothing", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@");
    expect(input.getAttribute("placeholder")).toBe("Search file paths");
    expect(host.querySelector(".combobox-empty")!.textContent).toContain("Type a file path");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(searchReqs(ws)).toHaveLength(0);
  });

  it("rapid typing yields ONE request per pause, carrying the newest term", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    fireInput(input, "@gamm");
    fireInput(input, "@gamma");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const reqs = searchReqs(ws);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.query).toBe("gamma");
  });

  it("the owner's queries put tests/dom-helper/index.ts on top: @tests/ind and @dom-helper/", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    // The shallower non-matching decoy stays below (ranked client-side).
    fireInput(input, "@dom-helper/");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(searchReqs(ws).at(-1)!.query).toBe("dom-helper/");
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [
        { root: "/rt", path: "index2.ts" },
        { root: "/rt", path: "tests/dom-helper/index.ts" },
      ],
    });
    expect(rowTexts(host)[0]).toBe("index.tsrt/tests/dom-helper/index.ts");
    // @tests/ind: the top-level index2.ts decoy (basename starts with "ind"
    // but no "tests" dir) must NOT outrank it.
    fireInput(input, "@tests/ind");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(searchReqs(ws).at(-1)!.query).toBe("tests/ind");
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [
        { root: "/rt", path: "index2.ts" },
        { root: "/rt", path: "tests/dom-helper/index.ts" },
      ],
    });
    expect(rowTexts(host)).toEqual([
      "index.tsrt/tests/dom-helper/index.ts",
      "index2.tsrt/index2.ts",
    ]);
  });

  it("a bare @ resets the pane: the previous term's rows never pose as its answer", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [{ root: "/rt", path: "gamma.ts" }],
    });
    expect(rowTexts(host)).toEqual(["gamma.tsrt/gamma.ts"]);
    fireInput(input, "@");
    expect(rowTexts(host)).toEqual([]);
    expect(host.querySelector(".combobox-empty")!.textContent).toContain("Type a file path");
    expect(paletteAtom()!.files).toBeNull();
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(searchReqs(ws)).toHaveLength(1);
  });

  it("replies render client-ranked: basename prefix first, substring after; ties shallower, then by path", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [
        { root: "/rt", path: "src/gamma-long.ts" },
        { root: "/rt", path: "other/zz_gamma.ts" },
        { root: "/rt", path: "gamma.ts" },
      ],
    });
    expect(rowTexts(host)).toEqual([
      "gamma.tsrt/gamma.ts",
      "gamma-long.tsrt/src/gamma-long.ts",
      "zz_gamma.tsrt/other/zz_gamma.ts",
    ]);
    // truncated rides its own line.
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [{ root: "/rt", path: "gamma.ts" }],
      truncated: true,
    });
    expect(host.querySelector(".command-palette-list")!.textContent).toContain("keep typing");
  });

  it("stale drops: an out-of-order reply renders NOTHING; the current one does", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@aa");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const first = searchReqs(ws)[0]!.requestId;
    fireInput(input, "@ab");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(searchReqs(ws)).toHaveLength(2);
    replySearch(ws, first, { matches: [{ root: "/rt", path: "STALE-FILE.txt" }] });
    expect(rowTexts(host)).toEqual([]);
    const second = searchReqs(ws)[1]!.requestId;
    replySearch(ws, second, { matches: [{ root: "/rt", path: "abfile.txt" }] });
    expect(rowTexts(host)).toEqual(["abfile.txtrt/abfile.txt"]);
  });

  it("Enter opens the selected file through the registered seam (focus back, no submit)", async () => {
    const { ws } = makeChat();
    const { ta } = attachComposerTextarea();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const opened: string[] = [];
    setQuickFileOpener((p) => opened.push(p));
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [
        { root: "/work/rootA", path: "gamma.ts" },
        { root: "/work/rootA", path: "sub/gamma-two.log" },
      ],
    });
    // ArrowUp from the head wraps (the shared grammar); Enter opens that row.
    fireKey(input, "ArrowUp");
    fireKey(input, "Enter");
    expect(opened).toEqual(["/work/rootA/sub/gamma-two.log"]);
    expect(paletteAtom()).toBeNull();
    expect(document.activeElement).toBe(ta as unknown as globalThis.Element);
    expect(sent(ws).some((f) => f.type === "command")).toBe(false);
  });

  it("a mousedown on a result row opens it, same seam", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const opened: string[] = [];
    setQuickFileOpener((p) => opened.push(p));
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [{ root: "/work/rootA", path: "gamma.ts" }],
    });
    host.querySelectorAll(".completion-item")[0]!.dispatchEvent({
      type: "mousedown",
      preventDefault: () => {},
    } as unknown as Event);
    expect(opened).toEqual(["/work/rootA/gamma.ts"]);
    expect(paletteAtom()).toBeNull();
  });

  it("an old daemon never answers: the pane says so after the timeout (no hang, Enter inert)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    // The real 3s "server did not answer" wait, driven by fake timers: the
    // coverage is the timeout path, not the wall-clock duration.
    jest.useFakeTimers();
    try {
      fireInput(input, "@slow");
      jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS); // debounce fires: request out, timeout armed
      jest.advanceTimersByTime(SEARCH_TIMEOUT_MS); // still no answer: the timeout lands
      await settleRenders();
      expect(host.querySelector(".combobox-empty")!.textContent).toContain("newer daemon");
      fireKey(input, "Enter");
      expect(paletteAtom()).not.toBeNull();
      expect(sent(ws).some((f) => f.type === "command")).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a mid-flight connection swap drops the old-daemon timer (no misreport about the new daemon)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    jest.useFakeTimers();
    try {
      fireInput(input, "@gam");
      jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS); // request out, timeout armed
      expect(searchReqs(ws)).toHaveLength(1);
      setChat(null); // logout under the in-flight request; the old socket never answers
      jest.advanceTimersByTime(SEARCH_TIMEOUT_MS); // timeout fires into the swap-drop branch
      await settleRenders();
      const paneText = host.querySelector(".combobox-empty")?.textContent ?? "";
      expect(paneText).not.toContain("newer daemon");
      // The drop still unfreezes the pane: inert empty, not a "Searching..." freeze.
      expect(paneText).not.toContain("Searching");
      expect(paletteAtom()!.files!.loading).toBe(false);
      expect(host.querySelector('[role="status"]')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("an owner swap drops the REPLY and unfreezes the pane (no freeze behind the disarmed timer)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    jest.useFakeTimers();
    try {
      fireInput(input, "@gam");
      jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS); // request out, timeout armed
      const requestId = searchReqs(ws).at(-1)!.requestId;
      makeChat(); // logout/re-login swap: the reply arrives from the dead owner
      replySearch(ws, requestId, { matches: [{ root: "/rt", path: "gamma.ts" }] });
      // Dropped -- but the reply cleared the pane's only unfreeze mechanism
      // on its way out, so it must land non-loading.
      expect(paletteAtom()!.files!.loading).toBe(false);
      await settleRenders();
      expect(rowTexts(host)).toEqual([]); // the stale owner's matches never render
      expect(host.querySelector('[role="status"]')).toBeNull();
      // The disarmed timeout also never misreports the old daemon afterwards.
      jest.advanceTimersByTime(SEARCH_TIMEOUT_MS); // the timer was cleared; nothing lands
      await settleRenders();
      expect(paletteAtom()!.files!.error).toBe(null);
    } finally {
      jest.useRealTimers();
    }
  });

  it("the ignore hint rides ONLY replies that attest ignored", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const requestId = searchReqs(ws).at(-1)!.requestId;
    // A plain reply: no hint (the field did not land).
    replySearch(ws, requestId, { matches: [{ root: "/rt", path: "gamma.ts" }] });
    expect(host.textContent).not.toContain("ignore rules hid some matches");
    // ignored:true hints beside the results.
    replySearch(ws, requestId, {
      matches: [{ root: "/rt", path: "gamma.ts" }],
      ignored: true,
    });
    const hints = Array.from(host.querySelectorAll(".combobox-empty")).map((el) => el.textContent);
    expect(hints).toContain("ignore rules hid some matches -- type a folder name to search it");
    expect(rowTexts(host)).toEqual(["gamma.tsrt/gamma.ts"]);
    // The next search resets it: a fresh request starts un-hinted.
    fireInput(input, "@gamb");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    expect(paletteAtom()!.files!.ignored).toBe(false);
    expect(host.textContent).not.toContain("ignore rules hid some matches");
  });

  it("a server refusal rides the pane verbatim", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@nope");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, { error: "some honest refusal" });
    expect(host.querySelector(".combobox-empty")!.textContent).toBe("some honest refusal");
  });

  it("a reply that lands after the close drops silently", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const requestId = searchReqs(ws).at(-1)!.requestId;
    closePalette();
    replySearch(ws, requestId, { matches: [{ root: "/rt", path: "gamma.ts" }] });
    expect(paletteAtom()).toBeNull();
  });

  it("openPaletteFiles flips an OPEN commands-mode palette (the tree-hint affordance)", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    openPaletteFiles();
    await Promise.resolve();
    const input = host.querySelector("#command-palette-input")!;
    expect((input as unknown as { value: string }).value).toBe("@");
    expect(input.getAttribute("placeholder")).toBe("Search file paths");
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    replySearch(ws, searchReqs(ws).at(-1)!.requestId, {
      matches: [{ root: "/rt", path: "gamma.ts" }],
    });
    expect(rowTexts(host)).toEqual(["gamma.tsrt/gamma.ts"]);
  });

  it("slash mode never touches the search wire", async () => {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    expect(input.getAttribute("placeholder")).toContain("@");
    fireInput(input, "toke");
    fireKey(input, "Enter");
    expect(sent(ws).some((f) => f.type === "command")).toBe(true);
    expect(searchReqs(ws)).toHaveLength(0);
  });
});

// ── Ignore toggle (Alt+I) ───────────────────────────────────────────────────

describe("palette ignore toggle", () => {
  const win = globalThis.window as unknown as { localStorage?: unknown };
  let store: Map<string, string> | null = null;

  // Map-backed window.localStorage, the chat-outbox idiom.
  function useStorage(): Map<string, string> {
    store = new Map<string, string>();
    win.localStorage = {
      getItem: (k: string) => store!.get(k) ?? null,
      setItem: (k: string, v: string) => void store!.set(k, v),
      removeItem: (k: string) => void store!.delete(k),
    };
    return store;
  }

  afterEach(() => {
    delete win.localStorage; // never leak a shim into another suite
    store = null;
  });

  const hintLines = (host: Element): string[] =>
    Array.from(host.querySelectorAll(".combobox-empty")).map((el) => el.textContent ?? "");

  /** Open in files mode with the names answered, typed "@gam", one request out. */
  async function filesSearchSent(): Promise<{ ws: FakeWebSocket; host: Element; input: Element }> {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    return { ws, host, input };
  }

  it("default ON: no respectIgnores on the wire, the ON hint is honest (works with storage absent)", async () => {
    const { ws, host } = await filesSearchSent();
    const reqs = searchReqs(ws);
    expect(reqs).toHaveLength(1);
    expect("respectIgnores" in reqs[0]!).toBe(false);
    replySearch(ws, reqs[0]!.requestId, { matches: [{ root: "/rt", path: "gamma.ts" }] });
    const hints = hintLines(host);
    expect(hints.some((h) => h.includes("Alt+I searches everything"))).toBe(true);
    expect(hints.some((h) => h.includes("ignores off"))).toBe(false);
    // Exactly ONE ignore line shows.
    replySearch(ws, reqs[0]!.requestId, {
      matches: [{ root: "/rt", path: "gamma.ts" }],
      ignored: true,
    });
    const hints2 = hintLines(host);
    expect(hints2).toContain("ignore rules hid some matches -- type a folder name to search it");
    expect(hints2.filter((h) => h.includes("Alt+I") || h.includes("ignore rules hid"))).toHaveLength(1);
  });

  it("Alt+I flips frame, hint, and storage; flipping back restores the legacy frame", async () => {
    const s = useStorage();
    const { ws, host, input } = await filesSearchSent();
    let prevented = false;
    fireKey(input, "i", { altKey: true, preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(true);
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const reqs = searchReqs(ws);
    expect(reqs).toHaveLength(2);
    expect(reqs[1]!.respectIgnores).toBe(false);
    replySearch(ws, reqs[1]!.requestId, { matches: [{ root: "/rt", path: "gamma.ts" }] });
    const hints = hintLines(host);
    expect(hints.some((h) => h.includes("ignores off"))).toBe(true);
    expect(hints.some((h) => h.includes("Alt+I searches everything"))).toBe(false);
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("off");
    // mac Option+I ("ˆ") rides the same chord.
    fireKey(input, "ˆ", { altKey: true });
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const reqs2 = searchReqs(ws);
    expect(reqs2).toHaveLength(3);
    expect("respectIgnores" in reqs2[2]!).toBe(false);
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("on");
  });

  it('plain "i" is not the chord: not consumed, no flip, no write', async () => {
    const s = useStorage();
    const { input } = await filesSearchSent();
    let prevented = false;
    fireKey(input, "i", { preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(false);
    expect(s.size).toBe(0);
    expect(paletteAtom()!.respectIgnores).not.toBe(false);
  });

  it("the pref rides the NEXT open: off persists across palettes, cleared storage means on", async () => {
    const s = useStorage();
    s.set(PALETTE_IGNORES_STORAGE_KEY, "off");
    const { ws } = await filesSearchSent();
    expect(searchReqs(ws)[0]!.respectIgnores).toBe(false);
    closePalette();
    const second = await filesSearchSent();
    expect(searchReqs(second.ws)[0]!.respectIgnores).toBe(false);
    s.clear(); // absent = on
    closePalette();
    const third = await filesSearchSent();
    expect("respectIgnores" in searchReqs(third.ws)[0]!).toBe(false);
  });

  it("the toggle re-searches under the stale-drop discipline", async () => {
    const { ws, host } = await filesSearchSent();
    const first = searchReqs(ws).at(-1)!.requestId;
    togglePaletteIgnores();
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const second = searchReqs(ws).at(-1)!.requestId;
    expect(second).not.toBe(first);
    replySearch(ws, first, { matches: [{ root: "/rt", path: "STALE-FILE.txt" }] });
    expect(rowTexts(host)).toEqual([]);
    replySearch(ws, second, { matches: [{ root: "/rt", path: "gamma.ts" }] });
    expect(rowTexts(host)).toEqual(["gamma.tsrt/gamma.ts"]);
  });

  it("commands mode: Alt+I flips the ONE key -- no request, no re-request; the list holds", async () => {
    const s = useStorage();
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    let prevented = false;
    fireKey(input, "i", { altKey: true, preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(true);
    expect(searchReqs(ws)).toHaveLength(0);
    expect(completeReqs(ws)).toHaveLength(1); // no extra names round either
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("off");
    expect(paletteAtom()!.respectIgnores).toBe(false);
    expect(rowTexts(host)).toEqual(NAMES);
  });
});

// ── Focus trap ──────────────────────────────────────────────────────────────

describe("palette focus trap", () => {
  // The harness has no real Tab walk and fires no synthetic focus events,
  // so the trap is pinned as its two halves: the keydown preventDefault and
  // the focusin steering.

  async function openTrapped(): Promise<{ host: Element; input: Element; outside: HTMLElement }> {
    // Deterministic pre-open focus (no stale activeElement from earlier tests).
    const outside = document.createElement("button") as unknown as HTMLElement;
    document.body.appendChild(outside);
    outside.focus();
    makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve(); // the open's queueMicrotask focuses the input
    const input = host.querySelector("#command-palette-input")!;
    return { host, input, outside };
  }

  it("opens focused on the palette input", async () => {
    const { input } = await openTrapped();
    expect(document.activeElement).toBe(input as unknown as globalThis.Element);
  });

  it("Tab and Shift+Tab are prevented and focus stays inside (on the input)", async () => {
    const { input } = await openTrapped();
    for (const over of [{}, { shiftKey: true }]) {
      let prevented = false;
      fireKey(input, "Tab", { ...over, preventDefault: () => void (prevented = true) });
      expect(prevented).toBe(true);
      expect(document.activeElement).toBe(input as unknown as globalThis.Element);
    }
  });

  it("a stray focus outside the overlay is steered back to the input", async () => {
    const { input, outside } = await openTrapped();
    outside.focus();
    expect(document.activeElement).toBe(outside as unknown as globalThis.Element);
    document.dispatchEvent({ type: "focusin", target: outside } as unknown as Event);
    expect(document.activeElement).toBe(input as unknown as globalThis.Element);
  });

  it("focus returns to the pre-open element on close, and to the composer when nothing held it", async () => {
    const { ta } = attachComposerTextarea();
    const { input, outside } = await openTrapped();
    outside.focus();
    closePalette();
    expect(paletteAtom()).toBeNull();
    expect(document.activeElement).toBe(outside as unknown as globalThis.Element);
    document.body.focus();
    openPalette();
    await Promise.resolve();
    fireKey(input, "Escape");
    expect(document.activeElement).toBe(ta as unknown as globalThis.Element);
  });

  it("the steering is gone once the palette closes", async () => {
    const { outside } = await openTrapped();
    closePalette();
    outside.focus();
    document.dispatchEvent({ type: "focusin", target: outside } as unknown as Event);
    expect(document.activeElement).toBe(outside as unknown as globalThis.Element);
  });
});

// ── Box-level Alt+I: live whenever the overlay is open ─────────────────────

describe("palette box-level Alt+I", () => {
  const win = globalThis.window as unknown as { localStorage?: unknown };
  let store: Map<string, string> | null = null;

  function useStorage(): Map<string, string> {
    store = new Map<string, string>();
    win.localStorage = {
      getItem: (k: string) => store!.get(k) ?? null,
      setItem: (k: string, v: string) => void store!.set(k, v),
      removeItem: (k: string) => void store!.delete(k),
    };
    return store;
  }

  afterEach(() => {
    delete win.localStorage;
    store = null;
  });

  const hintLines = (host: Element): string[] =>
    Array.from(host.querySelectorAll(".combobox-empty")).map((el) => el.textContent ?? "");

  /** Open the palette with the names answered and the query at a bare "@". */
  async function openBareAt(): Promise<{ ws: FakeWebSocket; host: Element; input: Element }> {
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    fireInput(input, "@");
    return { ws, host, input };
  }

  it('bare "@": Alt+I is consumed, flips the ONE key, and the empty pane answers with the flipped posture', async () => {
    const s = useStorage();
    const { ws, host, input } = await openBareAt();
    expect(searchReqs(ws)).toHaveLength(0);
    expect(hintLines(host)[0]).toContain("ignores hide noise folders; Alt+I searches everything");
    let prevented = false;
    fireKey(input, "i", { altKey: true, preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(true);
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("off");
    expect([...s.keys()]).toEqual([PALETTE_IGNORES_STORAGE_KEY]);
    expect(paletteAtom()!.respectIgnores).toBe(false);
    expect(searchReqs(ws)).toHaveLength(0);
    expect(hintLines(host)[0]).toContain("ignores off, every folder is searched; Alt+I filters again");
    // mac Option+I ("ˆ") mirrors the chord.
    fireKey(input, "ˆ", { altKey: true });
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("on");
    expect(paletteAtom()!.respectIgnores).toBe(true);
    expect(hintLines(host)[0]).toContain("ignores hide noise folders");
  });

  it('flip at bare "@", then type @term: the request carries respectIgnores false (false-only wire)', async () => {
    useStorage();
    const { ws, input } = await openBareAt();
    fireKey(input, "i", { altKey: true });
    fireInput(input, "@gam");
    await sleep(SEARCH_DEBOUNCE_MS + 40);
    const reqs = searchReqs(ws);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.respectIgnores).toBe(false);
  });

  it("slash mode: the posture row rides the list before any chord; the flip persists and the commands hold", async () => {
    const s = useStorage();
    const { ws } = makeChat();
    const host = mountPalette();
    openPalette();
    await Promise.resolve();
    replyNames(ws);
    const input = host.querySelector("#command-palette-input")!;
    expect(
      hintLines(host).some((h) => h.includes("@ file searches hide noise folders -- Alt+I searches everything")),
    ).toBe(true);
    let prevented = false;
    fireKey(input, "i", { altKey: true, preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(true);
    expect(s.get(PALETTE_IGNORES_STORAGE_KEY)).toBe("off");
    expect(paletteAtom()!.respectIgnores).toBe(false);
    expect(searchReqs(ws)).toHaveLength(0);
    expect(completeReqs(ws)).toHaveLength(1); // no new command round either
    expect(rowTexts(host)).toEqual(NAMES);
    expect(
      hintLines(host).some((h) => h.includes("@ file searches include every folder -- Alt+I filters again")),
    ).toBe(true);
  });
});
