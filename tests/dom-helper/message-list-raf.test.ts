/// <reference lib="dom.iterable" />
// Streaming frame coalescing (message-list.ts): with a controllable
// requestAnimationFrame installed, chunk events BUFFER and the DOM applies
// once per frame -- fewer parses, one follow-scroll read per frame. Every
// commit-shaped handler (finalize, tool call, user message, thinking,
// working edges) flushes first so wire order holds; reset/clear/destroy
// DROP buffered bytes so a late frame can never paint a phantom row.
// The whole existing streaming suite pins the no-rAF synchronous fallback.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createMessageList, type MessageListManager } from "@extensions/webui/ui/chat/message-list.ts";

let container: HTMLElement;
let ml: MessageListManager;

let frames: Array<() => void> = [];

function runFrame(): void {
  const due = frames;
  frames = [];
  for (const cb of due) cb();
}

beforeEach(() => {
  frames = [];
  (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame = (
    cb,
  ) => {
    frames.push(cb);
    return frames.length;
  };
  container = document.createElement("div");
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  ml = createMessageList(container);
});

afterEach(() => {
  delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
});

const rowText = (): string => container.querySelector(".message.assistant .content")?.textContent ?? "";
const rowCount = (): number => container.querySelectorAll(".message.assistant").length;

describe("rAF coalescing of streaming chunks", () => {
  it("buffers chunks; the row appears with every buffered byte at frame flush", () => {
    ml.handleStreamingChunk({ content: "Hello " });
    ml.handleStreamingChunk({ content: "streaming " });
    ml.handleStreamingChunk({ content: "world" });
    // Nothing rendered yet: the frame has not come.
    expect(rowCount()).toBe(0);
    expect(frames.length).toBe(1); // ONE scheduled flush, not one per chunk

    runFrame();
    expect(rowCount()).toBe(1);
    expect(rowText()).toBe("Hello streaming world");
  });

  it("the scheduled flush is idempotent once the buffers drained", () => {
    ml.handleStreamingChunk({ content: "abc" });
    runFrame();
    expect(rowText()).toBe("abc");
    // The stale rAF callback from the first schedule lands after later
    // activity: buffers are empty, so it must repaint nothing.
    ml.handleStreamingChunk({ content: "def" });
    runFrame(); // the first schedule's callback already ran; this one flushes "def"
    expect(rowCount()).toBe(1);
    expect(rowText()).toBe("abcdef");
  });

  it("a tool-call frame flushes the streamed text ABOVE the block", () => {
    ml.handleStreamingChunk({ content: "before the call" });
    ml.handleToolCall({ name: "exec", args: "{}" });
    // No manual frame: the commit flushed first.
    const kids = [...container.children];
    const assistant = kids.findIndex((el) => el.classList.contains("message") && el.classList.contains("assistant"));
    // The committed block is a mount INSIDE the bare host message-list
    // appended; locate the host child that carries it.
    const block = kids.findIndex((el) => el.querySelector(".tool-call-block") !== null);
    expect(assistant).toBeGreaterThanOrEqual(0);
    expect(kids[assistant]!.classList.contains("streaming")).toBe(false);
    expect(kids[assistant]!.textContent).toContain("before the call");
    expect(block).toBeGreaterThan(assistant);
  });

  it("a preview bubble flushes the buffered text above it (the append commits)", () => {
    ml.handleStreamingChunk({ content: "let me check that" });
    ml.handleStreamingToolCall({ index: 0, name: "exec", delta: "{}" });
    // No manual frame: the bubble's append flushed first, so the assistant
    // row was born ABOVE the preview, not below it at frame time.
    const kids = [...container.children];
    const assistant = kids.findIndex((el) => el.classList.contains("message") && el.classList.contains("assistant"));
    const preview = kids.findIndex((el) => el.classList.contains("tool-call-streaming"));
    expect(assistant).toBeGreaterThanOrEqual(0);
    expect(preview).toBeGreaterThan(assistant);
    expect(kids[assistant]!.textContent).toContain("let me check that");
  });

  it("the reasoning lane buffers on the shared frame slot", () => {
    ml.handleStreamingReasoningChunk({ content: "think " });
    ml.handleStreamingReasoningChunk({ content: "ing" });
    expect(container.querySelector(".thinking-block")).toBeNull();
    runFrame();
    expect(container.querySelector(".thinking-block")!.textContent).toBe("think ing");
    expect(rowCount()).toBe(0); // reasoning never creates the assistant row
  });

  it("streamReset drops buffered bytes -- no phantom row for the dead attempt", () => {
    ml.handleStreamingChunk({ content: "dead attempt bytes" });
    ml.handleStreamReset();
    runFrame();
    expect(rowCount()).toBe(0);
  });

  it("finalizeAssistant flushes before committing (footer copies landed bytes)", () => {
    ml.handleStreamingChunk({ content: "committed without a frame" });
    ml.finalizeAssistant({ ts: Date.now() });
    expect(rowText()).toBe("committed without a frame");
    expect(container.querySelector(".message-assistant-footer")).not.toBeNull();
    // The still-scheduled flush must not resurrect or duplicate the row.
    runFrame();
    expect(rowCount()).toBe(1);
    expect(rowText()).toBe("committed without a frame");
  });

  it("noteWorking edges flush first (the committed row keeps its bytes)", () => {
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "turn output" });
    ml.noteWorking(false);
    const row = container.querySelector(".message.assistant")!;
    expect(row.textContent).toContain("turn output");
    expect(row.classList.contains("streaming")).toBe(false);
  });

  it("clear() drops buffered bytes with the view", () => {
    ml.handleStreamingChunk({ content: "dropped" });
    ml.clear();
    runFrame();
    expect(container.children.length).toBe(0);
  });

  it("destroy() drops buffered bytes: no phantom row into the surviving container", () => {
    ml.handleStreamingChunk({ content: "after destroy" });
    ml.destroy();
    runFrame();
    expect(container.children.length).toBe(0);
  });

  it("userMessage flushes the interrupted stream above itself", () => {
    ml.handleStreamingChunk({ content: "interrupted prose" });
    ml.handleUserMessage({ content: "new prompt" });
    const kids = [...container.children];
    const assistant = kids.findIndex((el) => el.classList.contains("assistant"));
    const user = kids.findIndex((el) => el.classList.contains("user"));
    expect(assistant).toBeGreaterThanOrEqual(0);
    expect(kids[assistant]!.textContent).toContain("interrupted prose");
    expect(user).toBeGreaterThan(assistant);
  });
});
