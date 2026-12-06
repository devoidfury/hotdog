/// <reference lib="dom" />
// The shared ignore pref (ui/ignores-pref.ts: one key, both surfaces)
// pinned at the wire level through the dom-helper.

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { setChat } from "@extensions/webui/ui/session.ts";
import {
  onPaletteKeydown,
  PALETTE_IGNORES_STORAGE_KEY,
  paletteAtom,
} from "@extensions/webui/ui/composer/palette.tsx";
import { completionAtom, onChatKeydown } from "@extensions/webui/ui/composer/composer.ts";
import { IGNORES_STORAGE_KEY } from "@extensions/webui/ui/ignores-pref.ts";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";

useFakeWebSocket();

let chat: ChatController | null = null;

function makeChat(): { ws: FakeWebSocket } {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
  });
  setChat(chat);
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireOpen();
  chat.setSession("s1");
  return { ws };
}

function sent(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
}

function completeReqs(ws: FakeWebSocket): Array<Record<string, unknown>> {
  return sent(ws).filter((f) => f.type === "complete");
}

// Map-backed window.localStorage (the chat-outbox idiom).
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
  chat?.disconnect();
  chat = null;
  setChat(null);
  delete win.localStorage; // never leak a shim into another suite
  store = null;
});

describe("shared ignore pref: one key, two surfaces", () => {
  it("the palette's exported key IS the completion pref key (one localStorage key, literally)", () => {
    expect(PALETTE_IGNORES_STORAGE_KEY).toBe(IGNORES_STORAGE_KEY);
    expect(IGNORES_STORAGE_KEY).toBe("hotdog.paletteIgnores");
  });

  it("default (storage absent): the @ popup sends the legacy frame", async () => {
    const { ws } = makeChat();
    chat!.requestCompletions("Read @sr", 9, () => {});
    const reqs = completeReqs(ws);
    expect(reqs).toHaveLength(1);
    expect("respectIgnores" in reqs[0]!).toBe(false);
  });

  it("pref flipped off (the palette's write) changes what the @ popup sends", async () => {
    const s = useStorage();
    const { ws } = makeChat();
    chat!.requestCompletions("Read @sr", 9, () => {});
    expect("respectIgnores" in completeReqs(ws)[0]!).toBe(false);
    // palette.test.ts pins the Alt+I flip itself; here, just the bytes.
    s.set(IGNORES_STORAGE_KEY, "off");
    chat!.requestCompletions("Read @srx", 10, () => {});
    const reqs = completeReqs(ws);
    expect(reqs).toHaveLength(2);
    expect(reqs[1]!.respectIgnores).toBe(false);
    expect([...s.keys()]).toEqual([PALETTE_IGNORES_STORAGE_KEY]);
    s.set(IGNORES_STORAGE_KEY, "on");
    chat!.requestCompletions("Read @sry", 10, () => {});
    expect("respectIgnores" in completeReqs(ws)[2]!).toBe(false);
  });

  it("a throwing localStorage degrades to ON, never an error", async () => {
    win.localStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const { ws } = makeChat();
    chat!.requestCompletions("Read @sr", 9, () => {});
    expect("respectIgnores" in completeReqs(ws)[0]!).toBe(false);
  });
});

// ── Alt+I inside the @ completion popup: flip + immediate re-request ──────

interface FakeEl {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

function fakeInput(value: string): FakeEl {
  return { value, selectionStart: value.length, selectionEnd: value.length };
}

function composerKey(el: FakeEl, key: string, over: Record<string, unknown> = {}): boolean {
  let prevented = false;
  onChatKeydown({
    key,
    currentTarget: el,
    preventDefault: () => void (prevented = true),
    ...over,
  } as unknown as KeyboardEvent);
  return prevented;
}

describe("composer @ popup: Alt+I flips the shared pref and re-answers the list", () => {
  afterEach(() => {
    completionAtom(null);
    paletteAtom(null);
  });

  it("open popup: Alt+I writes the ONE key and the re-request carries the new posture (false-only wire)", () => {
    const s = useStorage();
    const { ws } = makeChat();
    // A pre-flip Tab round: the legacy frame, then the popup answers.
    const el = fakeInput("Read @sr");
    composerKey(el, "Tab");
    ws.fireMessage({
      type: "completions",
      requestId: completeReqs(ws)[0]!.requestId,
      prefix: "@sr",
      options: [{ value: "@src/kept.ts" }],
    });
    expect(completionAtom()).not.toBeNull();

    const prevented = composerKey(el, "i", { altKey: true });
    expect(prevented).toBe(true);
    expect(s.get(IGNORES_STORAGE_KEY)).toBe("off");
    expect([...s.keys()]).toEqual([IGNORES_STORAGE_KEY]);
    const reqs = completeReqs(ws);
    expect(reqs).toHaveLength(2);
    expect(reqs[1]!.respectIgnores).toBe(false);

    // mac Option+I ("ˆ") rides the same chord.
    composerKey(el, "ˆ", { altKey: true });
    expect(s.get(IGNORES_STORAGE_KEY)).toBe("on");
    const reqs2 = completeReqs(ws);
    expect(reqs2).toHaveLength(3);
    expect("respectIgnores" in reqs2[2]!).toBe(false);
  });

  it("the flip supersedes the previous request: a stale reply never repaints", () => {
    useStorage();
    const { ws } = makeChat();
    const el = fakeInput("Read @sr");
    composerKey(el, "Tab");
    const first = completeReqs(ws)[0]!.requestId;
    ws.fireMessage({
      type: "completions",
      requestId: first,
      prefix: "@sr",
      options: [{ value: "@src/kept.ts" }],
    });
    composerKey(el, "i", { altKey: true });
    const second = completeReqs(ws).at(-1)!.requestId;
    expect(second).not.toBe(first);

    ws.fireMessage({
      type: "completions",
      requestId: first,
      prefix: "@sr",
      options: [{ value: "@STALE.ts" }],
    });
    expect(completionAtom()!.options.map((o) => o.value)).toEqual(["@src/kept.ts"]);
    ws.fireMessage({
      type: "completions",
      requestId: second,
      prefix: "@sr",
      options: [{ value: "@anything/included.ts" }],
    });
    expect(completionAtom()!.options.map((o) => o.value)).toEqual(["@anything/included.ts"]);
  });

  it("palette-open precedence: with the overlay up the composer never touches the chord", () => {
    const s = useStorage();
    const { ws } = makeChat();
    completionAtom({ options: [{ value: "@src/kept.ts" }], prefix: "@sr", index: 0 });
    paletteAtom({ options: [], query: "@x", index: 0 });
    const prevented = composerKey(fakeInput("Read @sr"), "i", { altKey: true });
    expect(prevented).toBe(false);
    expect(s.size).toBe(0);
    expect(completeReqs(ws)).toHaveLength(0);
  });

  it("popup closed: Alt+I stays unbound -- no preventDefault, no write, no request", () => {
    const s = useStorage();
    const { ws } = makeChat();
    const prevented = composerKey(fakeInput("Read @sr"), "i", { altKey: true });
    expect(prevented).toBe(false);
    expect(s.size).toBe(0);
    expect(completeReqs(ws)).toHaveLength(0);
  });

  it('plain "i" with the popup open is typing, not the chord', () => {
    const s = useStorage();
    const { ws } = makeChat();
    completionAtom({ options: [{ value: "@src/kept.ts" }], prefix: "@sr", index: 0 });
    expect(composerKey(fakeInput("Read @sri"), "i")).toBe(false);
    expect(composerKey(fakeInput("Read @sri"), "I", { shiftKey: true })).toBe(false);
    expect(s.size).toBe(0);
    expect(completeReqs(ws)).toHaveLength(0);
  });
});

// ── Box-level palette chord feeding the @ completion seam ─────────────────

describe("box-level palette Alt+I feeding the completion seam", () => {
  afterEach(() => {
    paletteAtom(null);
  });

  it("slash-mode palette flip via the palette keydown writes the ONE key; the next @ completion carries false", () => {
    const s = useStorage();
    const { ws } = makeChat();
    paletteAtom({ options: [], query: "", index: 0 });
    let prevented = false;
    onPaletteKeydown({
      key: "i",
      altKey: true,
      preventDefault: () => void (prevented = true),
    } as unknown as KeyboardEvent);
    expect(prevented).toBe(true);
    expect(s.get(IGNORES_STORAGE_KEY)).toBe("off");
    expect([...s.keys()]).toEqual([IGNORES_STORAGE_KEY]);
    expect(completeReqs(ws)).toHaveLength(0);
    chat!.requestCompletions("Read @sr", 9, () => {});
    expect(completeReqs(ws).at(-1)!.respectIgnores).toBe(false);
  });

  it('bare-"@" palette flip: no search exists, the composer seam still rides it', () => {
    const s = useStorage();
    const { ws } = makeChat();
    paletteAtom({ options: [], query: "@", index: 0, files: null });
    onPaletteKeydown({ key: "ˆ", altKey: true, preventDefault: () => {} } as unknown as KeyboardEvent);
    expect(s.get(IGNORES_STORAGE_KEY)).toBe("off");
    chat!.requestCompletions("Read @sr", 9, () => {});
    expect(completeReqs(ws).at(-1)!.respectIgnores).toBe(false);
  });
});
