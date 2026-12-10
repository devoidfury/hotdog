/// <reference lib="dom.iterable" />
// Tests for the live assistant-text correction handler (message-list.ts
// handleAssistantTextReplaced): a PROVIDER_RESPONSE handler (the notes-store
// expansion lever) rewrote the streamed text after the last chunk, so the OPEN
// streaming row's body and the footer's copy source must carry the corrected
// text -- and a correction with no open row (replay, non-streaming shape)
// must be ignored, never appended. Same fixture discipline as
// message-list.test.ts: dom-helper preload, no mock.module.

import { describe, it, expect, beforeEach } from "bun:test";
import { createMessageList, type MessageListManager } from "@extensions/webui/ui/chat/message-list.ts";

let container: HTMLElement;
let ml: MessageListManager;

function setup(): void {
  container = document.createElement("div");
  // Fixed viewport so scrollBottom() math is deterministic.
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  ml = createMessageList(container);
}

beforeEach(setup);

const RAW = "Say [-unpack-[greeting]-unpack-] now.";
const FIXED = "Say hello there now.";

function streamRaw(): void {
  // The raw markers stream in as chunks -- what the wire delivered live.
  ml.handleStreamingChunk({ content: RAW });
}

function assistantRows(): Element[] {
  return [...container.querySelectorAll(".message.assistant")];
}

/** Clipboard capture for the footer copy button (message-list.test.ts shape). */
async function clickCopyCapture(): Promise<string[]> {
  const copied: string[] = [];
  const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        writeText: async (t: string) => {
          copied.push(t);
        },
      },
    },
    configurable: true,
  });
  try {
    const btn = container.querySelector(".footer-copy") as HTMLElement;
    btn.click();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    if (prev) Object.defineProperty(globalThis, "navigator", prev);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
  return copied;
}

describe("assistant text correction", () => {
  it("replaces the open streaming row's body with the corrected text", () => {
    streamRaw();
    expect(assistantRows()[0]!.textContent).toBe(RAW);

    ml.handleAssistantTextReplaced({ content: FIXED });

    // One row, corrected bytes, no trace of the markers.
    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]!.textContent).toBe(FIXED);
    expect(container.textContent).not.toContain("[-unpack-[");
  });

  it("renders the corrected text through the engine route (markdown, escaped)", () => {
    streamRaw();
    ml.handleAssistantTextReplaced({ content: "see **this** & <script>alert(1)</script>" });
    const row = assistantRows()[0]!;
    expect(row.querySelector("strong")!.textContent).toBe("this");
    // Escaped, never injected, same sanitizer path as every other paint.
    expect(container.innerHTML).not.toContain("<script>alert");
    expect(row.textContent).toContain("<script>alert(1)</script>");
  });

  it("the footer copy button hands out the corrected text", async () => {
    // Turn-end commit (the working edges stamp the footer), then copy.
    ml.noteWorking(false);
    ml.noteWorking(true);
    streamRaw();
    ml.handleAssistantTextReplaced({ content: FIXED });
    // The correction alone renders no footer: the commit does.
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
    ml.noteWorking(false);
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);

    const copied = await clickCopyCapture();
    expect(copied).toEqual([FIXED]);
  });

  it("no-op with no open row: nothing appended, nothing replaced", () => {
    // Fresh view: a correction for a row that never streamed live (replay,
    // non-streaming shape) renders NOTHING -- ignore, never append.
    expect(() => ml.handleAssistantTextReplaced({ content: FIXED })).not.toThrow();
    expect(container.children).toHaveLength(0);

    // Committed row (the replay/non-streaming shape): the correction is
    // ignored -- the committed row keeps its bytes, no second row appears.
    ml.handleAssistantMessage({ content: "earlier turn" });
    ml.handleAssistantTextReplaced({ content: FIXED });
    const rows = assistantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("earlier turn");
    expect(container.textContent).not.toContain(FIXED);
  });

  it("double-apply is idempotent: one row, the corrected text, no duplication", () => {
    streamRaw();
    ml.handleAssistantTextReplaced({ content: FIXED });
    ml.handleAssistantTextReplaced({ content: FIXED });
    expect(assistantRows()).toHaveLength(1);
    expect(assistantRows()[0]!.textContent).toBe(FIXED);
  });

  it("a later commit flushes the CORRECTED tree, never the streamed one", () => {
    // The streamed text spans three blocks; the correction collapses it to
    // one. If the repaint left the stale tree in mdTrees, the row's finalize
    // (the tool-call boundary) would flushToEngine the STALE blocks on top
    // of the corrected body -- "two"/"three" would resurrect.
    const RAW_MULTI = "one [-unpack-[k]-unpack-]\n\ntwo\n\nthree";
    const FIXED_MULTI = "one V";
    ml.handleStreamingChunk({ content: RAW_MULTI });
    ml.handleAssistantTextReplaced({ content: FIXED_MULTI });
    ml.handleToolCall({ name: "bash", args: "{}" });

    const rows = assistantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toBe(FIXED_MULTI);
    expect(rows[0]!.textContent).not.toContain("two");
    expect(rows[0]!.textContent).not.toContain("three");
  });

  it("buffered pre-correction bytes are dropped, not flushed under the body", () => {
    // rAF installed: the chunk buffers and the row does not exist yet when
    // the correction arrives (the hook fires right after the last chunk).
    // The handler flushes first (the flush is what CREATES the row), then
    // replaces -- the stale buffered bytes never paint, and the scheduled
    // frame finds empty buffers.
    let frames: Array<() => void> = [];
    (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame = (
      cb,
    ) => {
      frames.push(cb);
      return frames.length;
    };
    try {
      ml.handleStreamingChunk({ content: RAW });
      expect(container.querySelectorAll(".message.assistant")).toHaveLength(0); // buffered

      ml.handleAssistantTextReplaced({ content: FIXED });
      // The correction painted through the flush: the row exists, corrected.
      expect(assistantRows()).toHaveLength(1);
      expect(assistantRows()[0]!.textContent).toBe(FIXED);

      // The still-scheduled flush runs on empty buffers: nothing re-paints.
      for (const cb of frames.splice(0)) cb();
      expect(assistantRows()).toHaveLength(1);
      expect(assistantRows()[0]!.textContent).toBe(FIXED);
    } finally {
      delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    }
  });
});