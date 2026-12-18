/// <reference lib="dom" />
// Hidden-tab signal sinks (notify.ts) on the dom-helper DOM. Notification
// and localStorage are stubbed globals; document.hidden is a plain property
// here.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  announceBoundary,
  handleVisibilityChange,
  NOTIFY_ASKED_STORAGE_KEY,
  questionAnswered,
  questionHeld,
  QUESTION_EDGE,
} from "@extensions/webui/ui/notify.ts";
import { runStarted, turnSettled } from "@extensions/webui/ui/run-state.ts";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";

const win = window as unknown as Record<string, unknown>;
const doc = document as unknown as Document & { hidden: boolean };

class FakeNotification {
  static permission = "default";
  /** What the prompt resolves with (the user's click). */
  static askResult = "granted";
  static asks = 0;
  static titles: string[] = [];
  static requestPermission(): Promise<string> {
    FakeNotification.asks++;
    return Promise.resolve(FakeNotification.askResult);
  }
  constructor(title: string) {
    FakeNotification.titles.push(title);
  }
}

function storageWith(entries: Record<string, string> = {}): Map<string, string> {
  const map = new Map<string, string>(Object.entries(entries));
  win.localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
  return map;
}

const iconLinks = (): HTMLLinkElement[] =>
  Array.from(document.querySelectorAll("link")).filter((el) =>
    (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/).includes("icon"),
  );

/** Drain the requestPermission() promise chain. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Back to the pristine post-boot state: no signal, visible, no icon link. */
function resetState(): void {
  doc.hidden = true;
  announceBoundary("Working"); // clears any live signal + the dedup latch
  doc.hidden = false;
  handleVisibilityChange();
  document.title = "hotdog";
  for (const el of iconLinks()) el.remove();
  FakeNotification.permission = "default";
  FakeNotification.askResult = "granted";
  FakeNotification.asks = 0;
  FakeNotification.titles = [];
}

beforeEach(() => {
  g.Notification = FakeNotification;
  storageWith();
  resetState();
});

afterEach(() => {
  resetState();
  delete g.Notification;
});

const g = globalThis as Record<string, unknown>;

describe("notify tiers (hidden off-edges)", () => {
  it("mirrors the announce string exactly, done/failed/stopped marks", async () => {
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(document.title).toBe("\u2713 Reply complete \u00b7 hotdog");
    expect(FakeNotification.asks).toBe(1); // the ask rode this first edge
    expect(FakeNotification.titles).toEqual(["Reply complete"]);
    const href = iconLinks()[0]?.getAttribute("href") ?? "";
    expect(href.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(href)).toContain("#2aa198");
  });

  it("failed tier for Run failed and Connection lost", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Run failed");
    await settle();
    expect(document.title).toBe("\u2715 Run failed \u00b7 hotdog");
    expect(FakeNotification.titles).toEqual(["Run failed"]);
    announceBoundary("Working");
    announceBoundary("Connection lost");
    await settle();
    expect(document.title).toBe("\u2715 Connection lost \u00b7 hotdog");
    expect(FakeNotification.titles).toEqual(["Run failed", "Connection lost"]);
  });

  it("stopped tier never claims completion", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Work stopped");
    await settle();
    expect(document.title).toBe("\u25a0 Work stopped \u00b7 hotdog");
    expect(document.title.toLowerCase()).not.toContain("complete");
    expect(FakeNotification.titles).toEqual(["Work stopped"]);
    const href = iconLinks()[0]?.getAttribute("href") ?? "";
    expect(href.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(href)).toContain("#b58900");
  });

  it("unknown strings signal nothing", () => {
    doc.hidden = true;
    announceBoundary("Some future announce string");
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
    expect(FakeNotification.asks).toBe(0);
  });

  it("no sink fires while the tab is visible", () => {
    doc.hidden = false;
    announceBoundary("Reply complete");
    questionHeld();
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
    expect(FakeNotification.asks).toBe(0);
  });
});

describe("notify one-shot + permission doctrine", () => {
  it("one Notification per off-edge; re-fired identical strings dedup", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Run failed");
    announceBoundary("Run failed");
    await settle();
    expect(FakeNotification.titles).toEqual(["Run failed"]);
    // The next turn's SAME off-edge must notify again (the latch resets on
    // the on-edge and on clear, it is not a forever mute).
    announceBoundary("Working");
    announceBoundary("Run failed");
    await settle();
    expect(FakeNotification.titles).toEqual(["Run failed", "Run failed"]);
  });

  it("permission ask rides the first hidden off-edge, asked once ever", async () => {
    FakeNotification.askResult = "default"; // the prompt is dismissed, not granted
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(FakeNotification.asks).toBe(1);
    announceBoundary("Working");
    announceBoundary("Run failed");
    await settle();
    expect(FakeNotification.asks).toBe(1);
    expect(FakeNotification.titles).toEqual([]);
    // A reload cannot be simulated here; the persisted flag is what pins it.
    storageWith({ [NOTIFY_ASKED_STORAGE_KEY]: "1" });
    announceBoundary("Working");
    announceBoundary("Connection lost");
    await settle();
    expect(FakeNotification.asks).toBe(1);
    expect(FakeNotification.titles).toEqual([]);
  });

  it("declined permission: badge + favicon keep working, no notification", async () => {
    FakeNotification.permission = "denied";
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(document.title).toContain("Reply complete");
    expect(iconLinks().length).toBe(1);
    expect(FakeNotification.asks).toBe(0);
    expect(FakeNotification.titles).toEqual([]);
  });

  it("never prompts from a visible edge", async () => {
    doc.hidden = false;
    announceBoundary("Reply complete");
    handleVisibilityChange();
    await settle();
    expect(FakeNotification.asks).toBe(0);
  });

  it("a deferred ask that resolves AFTER the user returned fires nothing", async () => {
    // The ask rode the hidden edge; the user comes back (sinks cleared)
    // while the prompt is still open. The late grant must not resurrect a
    // "Reply complete" into a visible tab -- the moment has passed.
    doc.hidden = true;
    announceBoundary("Reply complete");
    expect(FakeNotification.asks).toBe(1);
    doc.hidden = false;
    handleVisibilityChange();
    await settle();
    expect(FakeNotification.titles).toEqual([]);
  });

  it("a deferred ask that resolves while STILL hidden fires the notification", async () => {
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(FakeNotification.asks).toBe(1);
    expect(FakeNotification.titles).toEqual(["Reply complete"]);
  });
});

describe("notify clear paths", () => {
  it("visibilitychange to visible clears badge + injected favicon", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(iconLinks().length).toBe(1);
    doc.hidden = false;
    handleVisibilityChange();
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
  });

  it("existing favicon link is swapped and restored", async () => {
    const link = document.createElement("link");
    link.setAttribute("rel", "shortcut icon");
    link.setAttribute("href", "/orig.ico");
    document.head.appendChild(link);
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Run failed");
    await settle();
    expect(link.getAttribute("href")).toContain("data:image/svg+xml");
    doc.hidden = false;
    handleVisibilityChange();
    expect(link.getAttribute("href")).toBe("/orig.ico");
  });

  it("the Working on-edge supersedes a stale signal while hidden", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    announceBoundary("Working");
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
  });
});

describe("notify held-question tier", () => {
  it("waiting-on-you while held; answer clears it", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    questionHeld();
    await settle();
    expect(document.title).toBe(`? ${QUESTION_EDGE} \u00b7 hotdog`);
    expect(FakeNotification.titles).toEqual([QUESTION_EDGE]);
    questionAnswered();
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
  });

  it("questionAnswered clears ONLY the waiting tier", async () => {
    FakeNotification.permission = "granted";
    doc.hidden = true;
    announceBoundary("Work stopped");
    questionAnswered(); // a Stop dismissed the hold; the badge stands
    expect(document.title).toContain("Work stopped");
  });
});

describe("notify legacy pref", () => {
  it('a stored "0" from an old build gates nothing: the badge still paints and clears', async () => {
    // The pref is gone (no UI ever wrote it); only stale keys can remain.
    FakeNotification.permission = "granted";
    storageWith({ "hotdog-webui-notify": "0" });
    doc.hidden = true;
    announceBoundary("Reply complete");
    await settle();
    expect(document.title).toBe("\u2713 Reply complete \u00b7 hotdog");
    expect(FakeNotification.titles).toEqual(["Reply complete"]);
    // The Working-edge clear that the old gate used to strand.
    announceBoundary("Working");
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
  });
});

// ── chat.ts wiring: the question frames drive the waiting tier ─────────────

useFakeWebSocket();

describe("notify question wiring through chat frames", () => {
  let chat: ChatController | null = null;

  afterEach(() => {
    chat = null;
  });

  function makeAttached(): FakeWebSocket {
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
    return ws;
  }

  it("question frame signals waiting; never with prompt text; answer clears", async () => {
    const ws = makeAttached();
    // End the attach's replay burst: mid-burst edges are silent on purpose.
    FakeNotification.permission = "granted";
    doc.hidden = true;
    ws.fireMessage({
      type: "question",
      sessionId: "s1",
      questions: [{ key: "k", message: "pick a SECRET reply word", options: [] }],
    });
    // Still replaying (no cursor report yet) -> silent.
    expect(document.title).toBe("hotdog");
    expect(FakeNotification.titles).toEqual([]);
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "cursor", value: 0 });
    ws.fireMessage({
      type: "question",
      sessionId: "s1",
      questions: [{ key: "k", message: "pick a SECRET reply word", options: [] }],
    });
    await settle();
    expect(document.title).toBe(`? ${QUESTION_EDGE} \u00b7 hotdog`);
    // The notification mirrors the fixed edge string, never the prompt text.
    expect(FakeNotification.titles).toEqual([QUESTION_EDGE]);
    expect(document.title).not.toContain("SECRET");
    ws.fireMessage({ type: "questionAnswered", sessionId: "s1", answers: { k: "x" } });
    expect(document.title).toBe("hotdog");
    expect(iconLinks().length).toBe(0);
  });

  it("a non-active session's question frame signals nothing", async () => {
    const ws = makeAttached();
    FakeNotification.permission = "granted";
    doc.hidden = true;
    ws.fireMessage({ type: "sessionState", sessionId: "s1", key: "cursor", value: 0 });
    ws.fireMessage({
      type: "question",
      sessionId: "other",
      questions: [{ key: "k", message: "q", options: [] }],
    });
    await settle();
    expect(document.title).toBe("hotdog");
    expect(FakeNotification.titles).toEqual([]);
  });
});

describe("shared title base (run-state + notify)", () => {
  it("labels never stack across runs when both writers touch the title", async () => {
    doc.hidden = true;
    runStarted(); // run-state writes "Working · hotdog"
    announceBoundary("Reply complete"); // notify prefixes onto the SAME base
    expect(document.title).toBe("✓ Reply complete · hotdog");
    announceBoundary("Working"); // on-edge clears the notify sinks
    turnSettled(); // idle restores the plain title
    runStarted(); // second run: still exactly one label
    expect(document.title).toBe("Working · hotdog");
    announceBoundary("Reply complete");
    expect(document.title).toBe("✓ Reply complete · hotdog");
    doc.hidden = false;
    handleVisibilityChange();
  });
});
