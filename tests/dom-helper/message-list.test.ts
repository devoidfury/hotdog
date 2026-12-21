/// <reference lib="dom.iterable" />
// Tests for webui/ui/chat/message-list.ts against the minimal DOM from
// tests/dom-helper (installed as a preload via bunfig.toml).
// Spreading querySelectorAll()/children results needs dom.iterable.

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { createMessageList, type MessageListManager, type UiImage } from "@extensions/webui/ui/chat/message-list.ts";
import { createRowMounts } from "@extensions/webui/ui/chat/row-mount.ts";
import { mountQuestionRow, questionRowFor } from "@extensions/webui/ui/chat/rows/question-form.tsx";
import { mountAssistantRow } from "@extensions/webui/ui/chat/rows/assistant-row.tsx";
import { userPromptRowFor, setPromptFoldMeasure } from "@extensions/webui/ui/chat/rows/user-prompt.tsx";
import { createNode, type DomNode } from "@utils/jsx";

let container: HTMLElement;
let ml: MessageListManager;

function setup(opts?: Parameters<typeof createMessageList>[1]): void {
  container = document.createElement("div");
  // Fixed viewport so scrollBottom() math is deterministic.
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  ml = createMessageList(container, opts);
}

beforeEach(() => setup());

function texts(sel: string): string[] {
  return [...container.querySelectorAll(sel)].map((e) => e.textContent ?? "");
}

/** The generic result box collapses to a summary line; auto-expand (owner
 *  ruling 2026-11-05) already opens short bodies, so only click when the
 *  body is not in the DOM yet. */
/** Open a collapsed generic result box through its foot-row fold toggle
 *  (the pre always renders, clamped; aria-expanded is the open attestation). */
function openResult(block: Element): void {
  const toggle = block.querySelector(".tool-result-box .tool-box-fold-toggle");
  if (toggle && toggle.getAttribute("aria-expanded") === "false") (toggle as HTMLElement).click();
}

describe("user / assistant messages", () => {
  it("renders a user bubble with engine-escaped content", () => {
    ml.handleUserMessage({ content: "hi <script>alert(1)</script>" });
    const el = container.querySelector(".message.user")!;
    expect(el.querySelector(".content")!.textContent).toContain("<script>");
    expect(container.innerHTML).not.toContain("<script>alert");
  });

  it("renders a non-human origin as an attribution label", () => {
    ml.handleUserMessage({ content: "cron fire", origin: "model" });
    const bubble = container.querySelector(".message.user .bubble")!;
    expect(bubble.querySelector(".prompt-origin")!.textContent).toBe("model");
  });

  it("a human prompt renders no origin label", () => {
    ml.handleUserMessage({ content: "hi" });
    expect(container.querySelector(".prompt-origin")).toBeNull();
  });

  it("the cold log path carries origin the same way the live seam does", () => {
    // Real durable shapes: input entries with the origin the session-log
    // hook wrote. "model" rides as attribution; "user" is dropped exactly
    // like the live wire seam (wire-messages.ts) drops it.
    ml.renderLogEntries([
      { source: "input", content: "cron fire", origin: "model" },
      { source: "input", content: "human typed", origin: "user" },
    ]);
    const bubbles = container.querySelectorAll(".message.user .bubble");
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]!.querySelector(".prompt-origin")!.textContent).toBe("model");
    expect(bubbles[1]!.querySelector(".prompt-origin")).toBeNull();
  });

  it("renders a session_marker row as a spawn-origin banner", () => {
    // The durable row the session-log extension writes at a cron fire's
    // session start: kind, task and the preformatted slot stamp all ride.
    ml.setRenderSession?.("s");
    ml.renderLogEntries([
      {
        source: "session_marker",
        session_id: "s",
        content: "",
        origin_kind: "cron",
        task: "nightly",
        slot_ms: 123,
        slot: "2026-12-20 09:00",
      },
    ]);
    const banner = container.querySelector(".message.system-message")!;
    expect(banner.textContent).toContain("started by cron");
    expect(banner.textContent).toContain('task "nightly"');
    expect(banner.textContent).toContain("2026-12-20 09:00");
  });

  it("uses an explicit full-log index on a non-contiguous history page", () => {
    ml.setRenderSession?.("s");
    ml.renderLogEntries(
      [
        {
          source: "session_marker",
          session_id: "s",
          content: "",
          origin_kind: "cron",
          task: "nightly",
          slot_ms: 123,
          slot: "2026-12-20 09:00",
          entryIndex: 0,
        },
        { source: "input", content: "later", entryIndex: 7 },
      ],
      3,
    );
    expect(container.querySelector(".message.system-message")!.getAttribute("data-entry-index")).toBe("0");
    expect(container.querySelector(".message.user")!.getAttribute("data-entry-index")).toBe("7");
    expect(ml.revealEntryIndex(7)).toBe(true);
  });

  it("keeps initial and older rows in entry-index order", () => {
    ml.setRenderSession?.("s");
    ml.renderLogEntries([
      {
        source: "session_marker",
        session_id: "s",
        ts: "2026-12-20T09:00:00.000Z",
        content: "",
        origin_kind: "cron",
        task: "nightly",
        slot_ms: 123,
        slot: "2026-12-20 09:00",
        entryIndex: 0,
      },
      { source: "input", content: "newer", entryIndex: 2 },
    ], 0, "s");
    ml.renderOlderEntries([
      { source: "input", content: "older", entryIndex: 1 },
    ], 1, "s");
    const rows = Array.from(container.children) as HTMLElement[];
    expect(rows.map((row) => row.dataset.entryIndex)).toEqual(["0", "1", "2"]);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("started by cron"),
      expect.stringContaining("older"),
      expect.stringContaining("newer"),
    ]);
  });

  it("rejects a marker from a different session at render time", () => {
    ml.renderLogEntries([
      {
        source: "session_marker",
        session_id: "another-session",
        content: "",
        origin_kind: "cron",
        task: "wrong",
        slot_ms: 123,
        slot: "2026-12-20 09:00",
      },
      { source: "input", content: "still here" },
    ], 0, "s");
    expect(container.querySelector(".message.system-message")).toBeNull();
    expect(container.querySelector(".message.user")!.textContent).toContain("still here");
  });

  it("dedupes a delayed live notice against attach replay", () => {
    ml.setRenderSession?.("s");
    ml.handleSystemMessage({
      content: "This session was started by cron",
      spawnOrigin: true,
      spawnOriginKey: "s:2026-12-20T09:00:00.000Z",
    });
    ml.renderLogEntries([
      {
        source: "session_marker",
        session_id: "s",
        ts: "2026-12-20T09:00:00.000Z",
        content: "",
        origin_kind: "cron",
        task: "nightly",
        slot_ms: 123,
        slot: "2026-12-20 09:00",
        entryIndex: 0,
      },
    ], 0, "s");
    expect(container.querySelectorAll(".message.system-message")).toHaveLength(1);
    expect(container.querySelector(".message.system-message")!.getAttribute("data-entry-index")).toBe("0");
  });

  it("inserts older live history after the replayed marker", () => {
    ml.handleSystemMessage({
      content: "This session was started by cron",
      spawnOrigin: true,
      spawnOriginKey: "s:2026-12-20T09:00:00.000Z",
      entryIndex: 0,
    });
    ml.handleUserMessage({ content: "newer" });
    ml.renderOlderEntries([
      { source: "input", content: "older", entryIndex: 1 },
    ], 1, "s");
    const rows = Array.from(container.children) as HTMLElement[];
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("started by cron"),
      expect.stringContaining("older"),
      expect.stringContaining("newer"),
    ]);
  });

  it("renders user-message attachments as collapsible boxes inline, content escaped", () => {
    ml.handleUserMessage({
      content: "look at this",
      files: [
        { path: "evil.txt", content: "<script>alert(1)</script>" },
        { path: "ok.md", content: "# heading" },
      ],
    });
    const bubble = container.querySelector(".message.user .bubble")!;
    expect(bubble.querySelector(".content")!.textContent).toBe("look at this");
    const boxes = bubble.querySelectorAll(".attachment-box");
    expect(boxes).toHaveLength(2);
    expect(boxes[0]!.tagName.toLowerCase()).toBe("details");
    expect(boxes[0]!.querySelector("summary")!.textContent).toBe("evil.txt");
    expect(boxes[0]!.querySelector(".attachment-content")!.textContent).toContain("<script>alert(1)</script>");
    // Escaped, never injected, and never shown as a JSON object in chat.
    expect(container.innerHTML).not.toContain("<script>alert");
    expect(container.innerHTML).not.toContain('{"path"');
  });

  it("attachment summaries neutralize bidi/zero-width spoofing (HEAD showed [U+XXXX] tokens; a raw text child must not regress that)", () => {
    ml.handleUserMessage({
      content: "files",
      files: [
        // RTL override: the box reads "reportjpg.exe" at a glance.
        { path: "report\u202Egpj.exe", content: "x" },
        // Bidi isolates (the trojan-source class) and a zero-width.
        { path: "clean\u2066iso\u2069.txt", content: "y" },
        { path: "zw\u200Bspace.md", content: "z" },
        // A benign path renders byte-identical (spoofSafe is a no-op there).
        { path: "plain.md", content: "w" },
      ],
    });
    const summaries = [...container.querySelectorAll(".attachment-box summary")].map(
      (s) => s.textContent,
    );
    expect(summaries).toEqual([
      "report[U+202E]gpj.exe",
      "clean[U+2066]iso[U+2069].txt",
      "zw[U+200B]space.md",
      "plain.md",
    ]);
    // Live code points are GONE from the rendered text: no visible
    // reordering survives the summary. A raw {a.path} child re-exposes it.
    const first = container.querySelector(".attachment-box summary")!;
    expect(first.textContent).not.toContain("\u202E");
    expect(first.textContent).not.toContain("\u2066");
    expect(first.textContent).not.toContain("\u200B");
  });

  it("highlights markdown attachments (the scannerless registry lang)", () => {
    ml.handleUserMessage({
      content: "doc",
      files: [{ path: "README.md", content: "# Title\n\nsee `foo`\n\n```js\nconst a = 1;\n```" }],
    });
    const pre = container.querySelector(".attachment-content")!;
    // Headings/inline code ride the markdown classes; a fenced lang runs
    // through its registry tokenizer inside the doc pass.
    expect(pre.querySelector(".tok-heading")!.textContent).toBe("# Title");
    expect(pre.querySelector(".tok-code")!.textContent).toBe("`foo`");
    expect(pre.querySelector(".tok-keyword")!.textContent).toBe("const");
    expect(pre.textContent).toBe("# Title\n\nsee `foo`\n\n```js\nconst a = 1;\n```");
  });

  it("syntax-highlights attachments whose language the registry claims", () => {    ml.handleUserMessage({
      content: "see attached",
      files: [
        { path: "src/app.ts", content: "const x = 1; // hi" },
        { path: "notes.unknownext", content: "const x = 1; // hi" },
      ],
    });
    const boxes = container.querySelectorAll(".attachment-box");
    expect(boxes).toHaveLength(2);
    // Known lang: token spans ride the shared tok-* classes, text intact.
    const pre = boxes[0]!.querySelector(".attachment-content")!;
    expect(pre.querySelector(".tok-keyword")!.textContent).toBe("const");
    expect(pre.querySelector(".tok-comment")!.textContent).toBe("// hi");
    expect(pre.textContent).toBe("const x = 1; // hi");
    // Unknown lang: plain escaped text, no spans.
    const plain = boxes[1]!.querySelector(".attachment-content")!;
    expect(plain.querySelector("span")).toBeNull();
    expect(plain.textContent).toBe("const x = 1; // hi");
  });

  it("highlighted attachment content stays escaped", () => {
    ml.handleUserMessage({
      content: "x",
      files: [{ path: "evil.ts", content: "const s = '<script>alert(1)</script>';" }],
    });
    const pre = container.querySelector(".attachment-content")!;
    expect(pre.textContent).toContain("<script>alert(1)</script>");
    expect(container.innerHTML).not.toContain("<script>alert");
  });

  it("renders assistant markdown", () => {
    ml.handleAssistantMessage({ content: "# Title\n\nSome **bold** text" });
    const el = container.querySelector(".message.assistant .content")!;
    expect(el.querySelector("h1")!.textContent).toBe("Title");
    expect(el.querySelector("strong")!.textContent).toBe("bold");
  });

  it("skips empty assistant messages", () => {
    ml.handleAssistantMessage({ content: "   " });
    expect(container.children).toHaveLength(0);
  });

  it("a user message finalizes an in-flight streaming assistant element", () => {
    ml.handleStreamingChunk({ content: "partial" });
    ml.handleUserMessage({ content: "next turn" });
    // Stale streaming element closed and kept (it has content).
    const assistants = container.querySelectorAll(".message.assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.classList.contains("streaming")).toBe(false);
  });
});

describe("streaming markdown", () => {
  it("builds blocks incrementally and indexes them", () => {
    ml.handleStreamingChunk({ content: "Hello " });
    ml.handleStreamingChunk({ content: "world\n\n## Head" });
    const content = container.querySelector(".message.assistant .content")!;
    expect(content.textContent).toContain("Hello world");
    expect(content.querySelector("h2")!.textContent).toBe("Head");
    // Mid-stream the unstable blocks ride the JSX tail: the wrapper is the
    // host's only child and both blocks sit in it, wearing NO index --
    // "Hello world" grew in place (stableFrom 0 covers it) so nothing was
    // promoted yet. The commit flush hands them back as stamped engine
    // blocks -- indices contiguous from 0.
    const tail = content.querySelector(".md-tail")!;
    expect(content.children).toHaveLength(1);
    expect(content.children[0]).toBe(tail);
    expect([...tail.children].map((b) => b.tagName)).toEqual(["P", "H2"]);
    ml.finalizeAssistant({ ts: Date.now() });
    expect(content.querySelector(".md-tail")).toBeNull();
    const blocks = [...content.children];
    expect(blocks.map((b) => b.getAttribute("data-block-index"))).toEqual(["0", "1"]);
  });

  it("keeps a growing paragraph's node alive; stability crosses it to the engine stamped", () => {
    ml.handleStreamingChunk({ content: "Hello " });
    // (the dom-helper selector compiler knows no combinators: index kids)
    const tailP = (): Element | undefined =>
      container.querySelector(".md-tail")?.children[0];
    const first = tailP();
    expect(first?.tagName).toBe("P");
    ml.handleStreamingChunk({ content: "world" });
    // Same node object survived the second feed: the keyed tail patch wrote
    // text, it did not re-parse the block.
    expect(tailP()).toBe(first);
    expect(first!.textContent).toBe("Hello world");
    // When the parser declares the block stable it crosses to ENGINE
    // ownership: stamped and canonical (the one rebuild a block pays when
    // it leaves the tail, never per frame).
    ml.handleStreamingChunk({ content: "\n\ntail" });
    const engine = container.querySelector("[data-block-index='0']")!;
    expect(engine.tagName).toBe("P");
    expect(engine).not.toBe(first);
    expect(tailP()!.textContent).toBe("tail");
  });

  it("re-renders when an unclosed block shrinks (code fence closes)", () => {
    ml.handleStreamingChunk({ content: "para\n\n```js\nconst a=1;" });
    const before = container.querySelectorAll("[data-block-index]").length;
    ml.handleStreamingChunk({ content: "\n```\n" });
    const after = [...container.querySelectorAll("[data-block-index]")];
    expect(before).toBeGreaterThanOrEqual(1);
    // Final tree: paragraph + code block, indices contiguous from 0.
    expect(after.map((b) => b.getAttribute("data-block-index"))).toEqual(["0", "1"]);
    expect(container.querySelector("pre code")!.textContent).toContain("const a=1;");
  });

  it("streams reasoning into a thinking block", () => {
    ml.handleStreamingReasoningChunk({ content: "think*ing*" });
    const think = container.querySelector(".thinking-block")!;
    expect(think.textContent).toContain("thinking");
  });

  it("drops empty assistant and thinking elements on finalize", () => {
    ml.handleStreamingChunk({ content: "" });
    ml.finalizeAssistant();
    expect(container.children).toHaveLength(0);
  });

  it("finalize drops a whitespace-only thinking element but keeps one with content", () => {
    ml.handleStreamingReasoningChunk({ content: "   " });
    ml.finalizeAssistant();
    expect(container.querySelectorAll(".thinking-block")).toHaveLength(0);

    ml.handleStreamingReasoningChunk({ content: "kept" });
    ml.finalizeAssistant();
    expect(container.querySelectorAll(".thinking-block")).toHaveLength(1);
  });

  it("tool calls then a new chunk start a fresh assistant element", () => {
    ml.handleStreamingChunk({ content: "before" });
    ml.handleToolCall({ name: "bash", args: "{}" });
    ml.handleStreamingChunk({ content: "after" });
    const assistants = container.querySelectorAll(".message.assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0]!.textContent).toContain("before");
    expect(assistants[1]!.textContent).toContain("after");
  });
});

describe("stream reset (mid-stream provider-failure retry)", () => {
  it("drops the in-flight assistant AND thinking accumulators; the retry renders alone, fragment-free", () => {
    ml.handleStreamingReasoningChunk({ content: "DEAD-THINK" });
    ml.handleStreamingChunk({ content: "DEAD" });
    // Sanity: the dead attempt is live on screen before the reset.
    expect(container.textContent).toContain("DEAD");

    ml.handleStreamReset();

    expect(container.textContent).not.toContain("DEAD");
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(0);
    expect(container.querySelectorAll(".thinking-block")).toHaveLength(0);

    ml.handleStreamingChunk({ content: "clean " });
    ml.handleStreamingChunk({ content: "answer" });
    ml.handleStreamingReasoningChunk({ content: "live think" });
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("clean answer");
    expect(container.querySelector(".thinking-block")!.textContent).toContain("live think");
    // Nothing dead leaks into what the browser finally shows.
    expect(container.textContent).not.toContain("DEAD");
  });

  it("unlike finalizeAssistant, dead content is removed, never kept as a message", () => {
    ml.handleStreamingChunk({ content: "DEAD" });
    ml.handleStreamReset();
    // finalizeAssistant would KEEP a content-bearing element; a reset must
    // not leave a committed message behind.
    expect(container.children).toHaveLength(0);
  });

  it("committed messages survive a reset; only in-flight state is dropped", () => {
    ml.handleAssistantMessage({ content: "earlier turn" });
    ml.handleStreamingChunk({ content: "DEAD" });
    ml.handleStreamReset();
    const assistants = container.querySelectorAll(".message.assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.textContent).toContain("earlier turn");
    expect(container.textContent).not.toContain("DEAD");
  });

  it("post-reset chunks keep flowing through the sanitizer path (escaped, no raw markup)", () => {
    ml.handleStreamingChunk({ content: "DEAD" });
    ml.handleStreamReset();
    // Same ingestion as before the reset: markdown parser + escaped render.
    ml.handleStreamingChunk({ content: "<script>alert(1)</script>" });
    expect(container.innerHTML).not.toContain("<script>alert");
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("<script>alert(1)</script>");
  });

  it("reset with nothing in flight is a no-op", () => {
    expect(() => ml.handleStreamReset()).not.toThrow();
    expect(container.children).toHaveLength(0);
  });

  it("retracts the in-flight attempt only; committed rows stay (write-once)", () => {
    // A committed row (text finalized by a tool call, which really ran) is
    // history and survives -- mid-stream failures never emit TOOL_CALL, so
    // the dead attempt's rows are always still in flight. Only in-flight
    // state is retracted here, mirroring the TUI scrollback ceiling.
    ml.handleStreamingChunk({ content: "kept" });
    ml.handleToolCall({ name: "bash", args: "{}" });
    ml.handleStreamingChunk({ content: "DEAD" });
    ml.handleStreamReset();
    expect(container.textContent).toContain("kept");
    expect(container.textContent).not.toContain("DEAD");

    // And the retry renders into one fresh assistant element.
    ml.handleStreamingChunk({ content: "retry" });
    const assistants = container.querySelectorAll(".message.assistant");
    expect(assistants).toHaveLength(2); // kept history + the live retry
    expect(assistants[1]!.textContent).toContain("retry");
  });
});

describe("thinking", () => {
  it("renders markdown thinking blocks", () => {
    ml.handleThinking({ content: "reasoning **hard**" });
    expect(container.querySelector(".thinking-block strong")!.textContent).toBe("hard");
  });

  it("hideThinking session state toggles the hidden class", () => {
    ml.handleThinking({ content: "secret" });
    ml.handleSessionState({ key: "hideThinking", value: true });
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(true);
    ml.handleSessionState({ key: "hideThinking", value: false });
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(false);
  });

  it("honors hideThinking option for new blocks", () => {
    setup({ hideThinking: true });
    ml.handleStreamingReasoningChunk({ content: "sneaky" });
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(true);
  });

  it("setHideThinking sweeps committed blocks too, not just the in-flight row", () => {
    // Two finalized blocks (a thinking row is committed by the assistant
    // message that follows it) plus one still streaming.
    ml.handleThinking({ content: "one" });
    ml.handleAssistantMessage({ content: "a" });
    ml.handleThinking({ content: "two" });
    ml.handleAssistantMessage({ content: "b" });
    ml.handleStreamingReasoningChunk({ content: "live" });
    const hidden = () =>
      [...container.querySelectorAll(".thinking-block")].map((b) => b.classList.contains("hidden"));
    expect(hidden()).toEqual([false, false, false]);

    ml.setHideThinking(true);
    expect(hidden()).toEqual([true, true, true]);
    ml.setHideThinking(false);
    expect(hidden()).toEqual([false, false, false]);

    // Late arrivals keep honoring the creation-time value (ensureThinkingEl).
    ml.setHideThinking(true);
    ml.handleAssistantMessage({ content: "c" });
    ml.handleThinking({ content: "three" });
    expect(hidden()).toEqual([true, true, true, true]);
  });
});

describe("tool calls and results", () => {
  it("renders a static tool header and attaches matching results", () => {
    ml.handleToolCall({ name: "read", args: '{"path":"a.ts"}', toolCallId: "t1" });
    const block = container.querySelector(".tool-call-block")!;
    expect(block.querySelector(".tool-call-name")!.textContent).toContain("read");
    expect(block.querySelector(".tool-call-display")!.textContent).toBe("a.ts");
    // The header is static: no args box exists below it.
    expect(block.querySelector(".tool-call-body")).toBeNull();

    ml.handleToolResult({ name: "read", output: "x".repeat(2500), toolCallId: "t1" });
    // The result rides a collapsed generic box: open it for the preview.
    openResult(block);
    const pre = block.querySelector(".tool-result-pre")!;
    expect(pre.textContent).toContain("500 more chars");

    // The expand-further icon button swaps in the full output.
    block.querySelector<HTMLElement>(".tool-result-box .tool-box-load")!.click();
    expect(block.querySelector(".tool-result-pre")!.textContent).toHaveLength(2500);
  });


  it("falls back to a compact summary when no argsSummary is sent", () => {
    ml.handleToolCall({ name: "weird", args: '{"alpha":"beta","gamma":{"deep":1}}' });
    const header = container.querySelector(".tool-call-header")!;
    expect(header.querySelector(".tool-call-display")!.textContent).toBe("beta");
    // The header is a summary, not the raw JSON line.
    expect(header.textContent).not.toContain('{"alpha"');
  });

  it("pairs results by tool-call id, not name", () => {
    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "a" });
    ml.handleToolCall({ name: "bash", args: '{"command":"pwd"}', toolCallId: "b" });
    // Results arrive newest-first: name-based pairing would hit the wrong call.
    ml.handleToolResult({ name: "bash", output: "RESULT-B", toolCallId: "b" });
    const blocks = container.querySelectorAll(".tool-call-block");
    expect(blocks[0]!.querySelector(".tool-result-box")).toBeNull();
    openResult(blocks[1]!);
    expect(blocks[1]!.querySelector(".tool-result-pre")!.textContent).toBe("RESULT-B");
    ml.handleToolResult({ name: "bash", output: "RESULT-A", toolCallId: "a" });
    openResult(blocks[0]!);
    expect(blocks[0]!.querySelector(".tool-result-pre")!.textContent).toBe("RESULT-A");
  });

  it("falls back to oldest-unresolved same-name pairing without ids", () => {
    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}' });
    ml.handleToolCall({ name: "bash", args: '{"command":"pwd"}' });
    ml.handleToolResult({ name: "bash", output: "FIRST" });
    const blocks = container.querySelectorAll(".tool-call-block");
    openResult(blocks[0]!);
    expect(blocks[0]!.querySelector(".tool-result-pre")!.textContent).toBe("FIRST");
    expect(blocks[1]!.querySelector(".tool-result-box")).toBeNull();
  });

  it("renders error results and ignores results with no matching call", () => {
    ml.handleToolResult({ name: "ghost", output: "nope" });
    expect(container.children).toHaveLength(0);
    ml.handleToolCall({ name: "bash", args: "ls" });
    ml.handleToolResult({ name: "bash", error: "boom" });
    const block = container.querySelector(".tool-call-block")!;
    expect(block.className).toContain("status-error");
    // Error posture: the box is open by default, tinted, naming the error.
    const box = block.querySelector(".tool-result-box")!;
    expect(box.className).toContain("tool-result-error");
    expect(box.textContent).toContain("error — boom");
    expect(box.querySelector(".tool-result-pre")!.textContent).toContain("Error: boom");
  });

  it("renders spec-declared diff parts inline once the result lands", () => {
    // Spec-keyed, never name-keyed: the diff comes from the frame's display
    // array (ToolDisplayWire), and pending calls render nothing inline yet.
    ml.handleToolCall({
      name: "edit",
      display: [{ kind: "diff", oldArg: "oldString", newArg: "newString" }],
      args: JSON.stringify({ path: "a.ts", oldString: "one\ntwo\nthree", newString: "one\nTWO\nthree" }),
    });
    const block = container.querySelector(".tool-call-block")!;
    expect(block.querySelector(".tool-diff")).toBeNull();
    ml.handleToolResult({ name: "edit", output: "ok", toolCallId: undefined });
    // No expand click needed: the diff is the primary inline content.
    expect(block.querySelector(".diff-del")!.textContent).toContain("two");
    expect(block.querySelector(".diff-add")!.textContent).toContain("TWO");
    const rows = block.querySelectorAll(".diff-row");
    expect(rows[0]!.classList.contains("diff-ctx")).toBe(true);
    expect(rows[rows.length - 1]!.classList.contains("diff-ctx")).toBe(true);
    // The diff consumed the result: no generic box alongside it.
    expect(block.querySelector(".tool-result-box")).toBeNull();
  });

  it("threads frame display parts into the block (file summary)", () => {
    ml.handleToolCall({
      name: "read",
      display: [{ kind: "file", pathArg: "path" }],
      args: JSON.stringify({ path: "/a/b/c.txt" }),
    });
    ml.handleToolResult({ name: "read", output: "L1\nL2" });
    const block = container.querySelector(".tool-call-block")!;
    // The declared-path file part renders the GitHub header row: the verbatim
    // path (muted dir + primary basename) with the size meta on the right.
    const head = block.querySelector(".tool-file .part-head")!;
    expect(head.querySelector(".part-path-dir")!.textContent).toBe("/a/b/");
    expect(head.querySelector(".part-path-base")!.textContent).toBe("c.txt");
    expect(head.querySelector(".part-meta")!.textContent).toBe("2 lines · 5 chars");
    // No display on the frame -> generic posture only, no file box.
    ml.handleToolCall({ name: "read", args: JSON.stringify({ path: "/a/b/d.txt" }) });
    ml.handleToolResult({ name: "read", output: "L1\nL2" });
    const plain = container.querySelectorAll(".tool-call-block")[1]!;
    expect(plain.querySelector(".tool-file")).toBeNull();
    openResult(plain);
    expect(plain.querySelector(".tool-result-pre")!.textContent).toBe("L1\nL2");
  });

  it("sanitizes tool names in headers", () => {
    ml.handleToolCall({ name: "<img src=x>", args: "" });
    expect(container.innerHTML).not.toContain("<img src=x>");
    expect(container.querySelector(".tool-call-header")!.textContent).toContain("<img src=x>");
  });

  // The main-chat leg of the read-highlighting pin: the live TOOL_CALL/
  // TOOL_RESULT frames are the posture every session view shares, so a
  // regression here is a regression everywhere.
  it("a live read result renders its body highlighted (main-chat regression pin)", () => {
    ml.handleToolCall({
      name: "read",
      display: [{ kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" }],
      args: JSON.stringify({ path: "/repo/docs/guide.md" }),
    });
    ml.handleToolResult({ name: "read", output: "# Title\n\n**bold** text\n" });
    const pre = container.querySelector(".tool-call-block .tool-file-pre")!;
    expect(pre.querySelector(".tok-heading")!.textContent).toBe("# Title");
    expect(pre.querySelector(".tok-strong")!.textContent).toBe("**bold**");
    expect(pre.textContent).toBe("# Title\n\n**bold** text\n");
  });
});

// The SUBAGENT leg: a finished worker's transcript is a cold log, which the
// server annotates (handlers-logs.ts capViewedLogEntries) and the client
// renders through renderLogEntries. The wire shape here is exactly what that
// annotation ships, so a drop anywhere between the registry and the DOM shows
// up as a missing tok- span.
describe("subagent (cold log) read highlighting", () => {
  const READ: Array<{ kind: string; pathArg: string; offsetArg: string; limitArg: string }> = [
    { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" },
  ];
  let box: MessageListManager;
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement("div");
    (host as unknown as { clientHeight: number }).clientHeight = 500;
    box = createMessageList(host, {} as Parameters<typeof createMessageList>[1]);
  });

  /** One llm entry carrying two reads (.md and .py) plus their results. */
  function renderReads(): void {
    box.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [
          { id: "c1", function: { name: "read", arguments: JSON.stringify({ path: "/w/docs/guide.md" }) }, display: READ },
          { id: "c2", function: { name: "read", arguments: JSON.stringify({ path: "/w/src/app.py" }) }, display: READ },
        ],
      },
      { source: "tool_result", content: "# Title\n\n**bold** text\n", tool_call_id: "c1" },
      { source: "tool_result", content: "def f(x):\n    return 1\n", tool_call_id: "c2" },
    ] as never);
  }

  it("a subagent read of markdown carries markdown highlighting", () => {
    renderReads();
    const pre = host.querySelectorAll(".tool-call-block .tool-file-pre")[0]!;
    expect(pre.querySelector(".tok-heading")!.textContent).toBe("# Title");
    expect(pre.querySelector(".tok-strong")!.textContent).toBe("**bold**");
    expect(pre.textContent).toBe("# Title\n\n**bold** text\n");
  });

  it("a subagent read of a non-md lang carries that lang's highlighting", () => {
    renderReads();
    const pre = host.querySelectorAll(".tool-call-block .tool-file-pre")[1]!;
    expect(pre.querySelector(".tok-keyword")!.textContent).toBe("def");
    expect(pre.querySelector(".tok-number")!.textContent).toBe("1");
    expect(pre.textContent).toBe("def f(x):\n    return 1\n");
  });

  it("an unclaimed extension stays plain, so the pin is about the seam, not about color", () => {
    box.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [
          { id: "c1", function: { name: "read", arguments: JSON.stringify({ path: "/w/notes.unknownext" }) }, display: READ },
        ],
      },
      { source: "tool_result", content: "# Title\n", tool_call_id: "c1" },
    ] as never);
    const pre = host.querySelector(".tool-call-block .tool-file-pre")!;
    expect(pre.querySelector("span")).toBeNull();
    expect(pre.textContent).toBe("# Title\n");
  });
});

describe("misc message kinds", () => {
  it("compacting, command result, token usage (silent), compaction result, system", () => {
    ml.handleCompacting({ message: "summarizing" });
    expect(texts(".message.compacting .bubble")[0]).toContain("summarizing");
    ml.handleCommandResult({ content: "ok: 3 files" });
    expect(container.querySelector(".message.command-result .content")!.textContent).toBe("ok: 3 files");
    // The legacy token-usage bubble is retired: the frame adds NOTHING to
    // the transcript (its numbers fold into the next footer's ctx segment).
    ml.handleTokenUsage({ promptTokens: 10, cachedTokens: 2, completionTokens: 5, totalTokens: 15, ctxUsed: 15 });
    expect(container.querySelector(".token-usage")).toBeNull();
    expect(container.querySelectorAll(".message")).toHaveLength(2);
    ml.handleCompactionResult({ summary: "s", messagesCompacted: 4 });
    expect(texts(".compaction-result .bubble")[0]).toContain("Compacted 4 messages");
    ml.addSystemMessage("coder");
    expect(container.querySelector(".system-message")!.textContent).toContain("coder");
  });

  it("plain system messages render as a paragraph, never an attachment box", () => {
    ml.handleSystemMessage({ content: "a quiet notice" });
    expect(container.querySelector(".system-message p")!.textContent).toBe("a quiet notice");
    expect(container.querySelector(".attachment-box")).toBeNull();
  });

  it("errors finalize streaming and render an error bubble", () => {
    ml.handleStreamingChunk({ content: "half a" });
    ml.handleError({ message: "kaboom" });
    expect(texts(".message.error .content")[0]).toBe("Error: kaboom");
    expect(container.querySelector(".message.assistant.streaming")).toBeNull();
  });

  it("task progress updates in place per task id", () => {
    ml.handleTaskProgress({ taskId: "t1", status: "running" });
    ml.handleTaskProgress({ taskId: "t1", status: "done", message: "all good" });
    ml.handleTaskProgress({ taskId: "t2", status: "running" });
    const t1 = container.querySelectorAll('[data-task-id="t1"]');
    expect(t1).toHaveLength(1);
    expect(t1[0]!.textContent).toContain("done: all good");
  });

  // The mount-era contract for these rows (row-mount.ts registry): the
  // repeat frame patches the live row (never a replacement, never a twin),
  // and clear()/destroy() take the mounts down with the rows -- a stale
  // Mounted rendering into a removed host would strand the update invisible.

  it("a repeat task frame re-renders the SAME row; siblings stay untouched", () => {
    ml.handleTaskProgress({ taskId: "t1", status: "running", message: "a" });
    ml.handleTaskProgress({ taskId: "t2", status: "running", message: "x" });
    const host = container.querySelector('[data-task-id="t1"]')!;
    const bubble = host.querySelector(".bubble")!;
    const t2Host = container.querySelector('[data-task-id="t2"]')!;
    ml.handleTaskProgress({ taskId: "t1", status: "done", message: "b" });
    expect(container.querySelectorAll('[data-task-id="t1"]')).toHaveLength(1);
    // Same host, same bubble: an update that replaced the DOM (or rendered
    // into a detached copy) fails here; the sibling keeps its node + text.
    expect(container.querySelector('[data-task-id="t1"]')).toBe(host);
    expect(host.querySelector(".bubble")).toBe(bubble);
    expect(bubble.textContent).toBe("⚡ done: b");
    expect(container.querySelector('[data-task-id="t2"]')).toBe(t2Host);
    expect(t2Host.textContent).toContain("running: x");
  });

  it("clear() unmounts converted rows: fresh frames land as fresh rows", () => {
    ml.showAttachUnavailable({ onViewLog: () => {} });
    ml.handleTaskProgress({ taskId: "t1", status: "running" });
    const taskHost = container.querySelector('[data-task-id="t1"]')!;
    ml.clear();
    expect(container.innerHTML).toBe("");
    // The task registry was cleared with the mounts: a frame for the cut
    // id lands as a NEW visible row. A stale handle would re-render the
    // detached host invisibly and no row would appear.
    ml.handleTaskProgress({ taskId: "t1", status: "done" });
    const rows = container.querySelectorAll('[data-task-id="t1"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toBe(taskHost);
    expect(rows[0]!.textContent).toContain("done");
    // And the attach card's handle: clear() forgot it, so a re-show is a
    // clean single card (it would otherwise unmount a dead handle first).
    ml.showAttachUnavailable({ onViewLog: () => {} });
    expect(container.querySelectorAll(".message.attach-fallback")).toHaveLength(1);
  });

  it("showAttachUnavailable replaces the previous card (one at a time)", () => {
    ml.showAttachUnavailable({ onViewLog: () => {} });
    const first = container.querySelector(".message.attach-fallback")!;
    ml.showAttachUnavailable({ onViewLog: () => {} });
    const cards = container.querySelectorAll(".message.attach-fallback");
    expect(cards).toHaveLength(1);
    expect(cards[0]).not.toBe(first);
    expect(first.parentNode).toBeNull();
  });

  // The card's two real actions and its alert role. View log must speak
  // through the host callback without touching the card; Close must take
  // the single instance down and forget it, so a later show lands a fresh
  // card instead of tripping over a stale handle.
  it("the card is a role=alert; View log invokes onViewLog; Close removes the single instance", () => {
    let views = 0;
    ml.showAttachUnavailable({ onViewLog: () => views++ });
    const card = container.querySelector(".message.attach-fallback")!;
    expect(card.getAttribute("role")).toBe("alert");
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.textContent).toContain("View log");
    buttons[0]!.click();
    expect(views).toBe(1);
    // View log opens (the pane's business); the card stays up.
    expect(container.querySelectorAll(".message.attach-fallback")).toHaveLength(1);
    expect(buttons[1]!.textContent).toContain("Close");
    buttons[1]!.click();
    expect(container.querySelectorAll(".message.attach-fallback")).toHaveLength(0);
    // The handle died with the card: a re-show is a clean single card.
    ml.showAttachUnavailable({ onViewLog: () => {} });
    expect(container.querySelectorAll(".message.attach-fallback")).toHaveLength(1);
  });

  it("destroy() unmounts every registered mount, detaches the scroll listener, and leaves foreign chrome standing", async () => {
    // Asserted directly, not through an imperative exemplar row: that
    // witness had to be re-pointed at every conversion step and will not
    // exist once the last row converts.
    //   1) every mount this manager registered is torn down: its host is
    //      out of the transcript, and a pending NESTED strip settle is
    //      inert (a live handle would patch an <img> into the detached
    //      orphan);
    //   2) the container's scroll listener is detached: follow state is
    //      frozen, scrollTop stays where the test put it;
    //   3) chrome the manager does NOT own survives -- destroy() never
    //      wipes the container. (The jump button it DOES own is pinned
    //      in the jump-chrome describe; this div is the embedder's.)
    const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    let resolveFetch!: (img: UiImage) => void;
    setup({ onFetchImage: () => new Promise<UiImage>((res) => { resolveFetch = res; }) });
    ml.handleUserMessage({
      content: "strip row",
      images: [{ mimeType: "image/png", omitted: true, bytes: 2048, entryIndex: 1, imageIndex: 0 }],
    });
    // Both registered mounts that must die: a question card (read-only
    // without a callback -- read-only rows are still mounts) and a
    // keyed task-progress row.
    ml.handleQuestion({ questions: [{ prompt: "down too" }] });
    ml.handleTaskProgress({ taskId: "t1", status: "running" });
    const taskHost = container.querySelector('[data-task-id="t1"]') as HTMLElement;
    const questionHost = container.querySelector(".message.question") as HTMLElement;
    const stripHost = container.querySelector(".message.user .message-images") as HTMLElement;
    expect(stripHost.querySelector(".image-stub")).not.toBeNull();
    // Non-transcript chrome the manager never created nor registered.
    const foreign = document.createElement("div");
    foreign.className = "app-owned-chrome";
    container.appendChild(foreign);

    ml.destroy();

    expect(taskHost.parentNode).toBeNull();
    expect(questionHost.parentNode).toBeNull();
    expect(stripHost.parentNode).toBeNull(); // went down inside its row host
    expect(container.querySelector(".app-owned-chrome")).toBe(foreign);
    // Scroll listener detached: the follow logic no longer re-pins.
    const c = container as unknown as { scrollTop: number; scrollHeight: number };
    c.scrollHeight = 5000;
    c.scrollTop = 100;
    container.dispatchEvent(new Event("scroll"));
    expect(c.scrollTop).toBe(100);
    // The nested strip mount died with the row: the late settle paints
    // NOTHING (the drop indicator).
    resolveFetch({ mimeType: "image/png", data: "QUJD" });
    await flush();
    await flush();
    expect(stripHost.querySelector("img")).toBeNull();
    expect(stripHost.querySelectorAll(".image-stub")).toHaveLength(0);
  });
});

describe("questions", () => {
  it("renders a read-only card without an answer callback", () => {
    ml.handleQuestion({ questions: [{ prompt: "Pick", options: ["a", "b"] }] });
    const content = container.querySelector(".message.question .content")!;
    expect(content.textContent).toContain("Pick");
    expect(content.querySelector("button")).toBeNull();
  });

  it("renders an interactive card, validates required answers, and submits", () => {
    const submitted: Record<string, string>[] = [];
    setup({ onQuestionAnswer: (a) => submitted.push(a) });
    ml.handleQuestion({
      questions: [
        { key: "color", prompt: "Color?", options: ["red", "blue"], default: "blue" },
        { key: "name", prompt: "Name?", required: true, options: [] },
      ],
    });
    const card = container.querySelector(".question-card")!;
    const submit = card.querySelector(".q-submit") as HTMLElement;

    // Missing required answer -> error shown, nothing submitted.
    submit.click();
    expect(submitted).toHaveLength(0);
    const errors = [...card.querySelectorAll(".q-error")].map((e) => e.textContent ?? "");
    expect(errors.join("|")).toContain("required");

    // Option click + free text fills the form.
    (card.querySelectorAll(".q-option")[0] as HTMLElement).click();
    const inputs = card.querySelectorAll("input.q-text");
    (inputs[1] as HTMLInputElement).value = "Zed";
    (inputs[1] as HTMLInputElement).dispatchEvent(new Event("input"));
    submit.click();
    expect(submitted).toEqual([{ color: "red", name: "Zed" }]);

    // Card is locked after submit.
    expect(card.classList.contains("answered")).toBe(true);
    expect((card.querySelector(".q-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(card.querySelector(".q-answers")!.textContent).toContain("color: red");
  });

  it("option selection pre-selects the default and clears on typing", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k", prompt: "p", options: ["x", "y"], default: "y" }] });
    const card = container.querySelector(".question-card")!;
    const opts = card.querySelectorAll(".q-option");
    expect(opts[1]!.classList.contains("selected")).toBe(true);
    const input = card.querySelector("input.q-text") as HTMLInputElement;
    input.value = "custom";
    input.dispatchEvent(new Event("input"));
    expect(opts[1]!.classList.contains("selected")).toBe(false);
  });

  it("questionAnswered locks pending cards (multi-tab sync)", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k", prompt: "p", options: [] }] });
    const card = container.querySelector(".question-card")!;
    ml.handleQuestionAnswered({ answers: { k: "remote" } });
    expect(card.classList.contains("answered")).toBe(true);
    expect(card.querySelector(".q-answers")!.textContent).toContain("k: remote");
  });

  it("the form is UNCONTROLLED: a card re-render keeps typed text, selection, caret, focus and node identity", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({
      questions: [
        { key: "pick", prompt: "Pick?", options: ["x", "y"], default: "y" },
        { key: "free", prompt: "Free?", options: [] },
        { key: "must", prompt: "Must?", required: true, options: [] },
      ],
    });
    const card = container.querySelector(".question-card")!;
    const inputs0 = [...card.querySelectorAll("input")] as HTMLElement[];
    const buttons0 = [...card.querySelectorAll("button")] as HTMLElement[];
    const opts = [...card.querySelectorAll(".q-option")] as HTMLElement[];
    const free = card.querySelectorAll("input.q-text")[1] as HTMLInputElement;
    // The human is mid-answer on the second question's free-text box.
    free.focus();
    free.value = "typed answer";
    free.setSelectionRange(2, 2);
    free.dispatchEvent(new Event("input"));
    // A failing validation re-renders the whole card (q3 is required and
    // empty). THIS is the unrelated re-render: nothing may touch the
    // human's box (HEAD set no value prop; a driven `value` would wipe it).
    (card.querySelector(".q-submit") as HTMLElement).click();
    const errors = [...card.querySelectorAll(".q-error")].map((e) => e.textContent ?? "");
    expect(errors[2]).toContain("required");
    expect((card.querySelectorAll("input.q-text")[1] as HTMLInputElement).value).toBe("typed answer");
    // ELEMENT IDENTITY: the same DOM nodes survive (re-created controls
    // lose focus, caret and scroll even when the final markup is
    // identical).
    expect([...card.querySelectorAll("input")].every((n, i) => n === inputs0[i])).toBe(true);
    expect([...card.querySelectorAll("button")].every((n, i) => n === buttons0[i])).toBe(true);
    // Focus and caret are where the human left them; q1's default
    // selection survived the validation render.
    expect(document.activeElement).toBe(card.querySelectorAll("input.q-text")[1] ?? null);
    expect((card.querySelectorAll("input.q-text")[1] as HTMLInputElement).selectionStart).toBe(2);
    expect(opts[1]!.classList.contains("selected")).toBe(true);
  });

  it("a remote answer settles every card without wiping typed text or the selection", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k1", prompt: "p1", options: ["a", "b"] }] });
    ml.handleQuestion({ questions: [{ key: "k2", prompt: "p2", options: [] }] });
    const cards = [...container.querySelectorAll(".question-card")] as HTMLElement[];
    (cards[0]!.querySelectorAll(".q-option")[1] as HTMLElement).click(); // select "b"
    const free = cards[1]!.querySelector("input.q-text") as HTMLInputElement;
    free.value = "half-typed";
    free.setSelectionRange(4, 4);
    free.dispatchEvent(new Event("input"));
    // Multi-tab settle: every UNANSWERED card locks (both re-render).
    ml.handleQuestionAnswered({ answers: { k1: "a" } });
    expect(cards.every((c) => c.classList.contains("answered"))).toBe(true);
    // The re-renders must not touch what the human owns: card 1 keeps its
    // selection, card 2 keeps its text and caret, and the nodes persist.
    expect(cards[0]!.querySelectorAll(".q-option")[1]!.classList.contains("selected")).toBe(true);
    const free2 = cards[1]!.querySelector("input.q-text") as HTMLInputElement;
    expect(free2).toBe(free);
    expect(free2.value).toBe("half-typed");
    expect(free2.selectionStart).toBe(4);
    // Controls lock through the attribute surface; the fake-DOM boolean
    // reflection (dom.test.ts) keeps property reads agreeing like a browser.
    expect(free2.disabled).toBe(true);
    expect((cards[0]!.querySelector(".q-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(cards[0]!.querySelector(".q-answers")!.textContent).toBe("Answered \u2014 k1: a");
  });

  it("revealMatch flashes a question row without touching the form", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k", prompt: "Which PORT?", options: ["3000"] }] });
    const item = container.querySelector(".q-item")!;
    const input = container.querySelector("input.q-text") as HTMLInputElement;
    input.focus();
    input.value = "typing";
    input.dispatchEvent(new Event("input"));
    expect(ml.revealMatch("port")).toBe(true);
    expect(container.querySelector(".message.question")!.classList.contains("search-flash")).toBe(true);
    // The flash is a host-root class; the mounted form was never re-
    // rendered and the human's box is untouched.
    expect(container.querySelector(".q-item")).toBe(item);
    expect((container.querySelector("input.q-text") as HTMLInputElement).value).toBe("typing");
    expect(document.activeElement).toBe(container.querySelector("input.q-text"));
  });

  it("a worker-posture flip leaves a standing interactive card alone; the NEXT card renders read-only", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k", prompt: "live?", options: ["a"] }] });
    const card = container.querySelector(".question-card")!;
    const input = container.querySelector("input.q-text") as HTMLInputElement;
    input.value = "mid-edit";
    input.dispatchEvent(new Event("input"));
    ml.setQuestionReadOnly(true);
    // HEAD never re-rendered a standing card on the flip (the posture is
    // read at creation only): the live form stays exactly as left. A
    // "consistency sweep" here would be a behavior change hiding in a
    // conversion.
    expect(container.querySelector(".question-card")).toBe(card);
    expect((container.querySelector("input.q-text") as HTMLInputElement).value).toBe("mid-edit");
    expect(card.classList.contains("answered")).toBe(false);
    // The flip decides the NEXT card only.
    ml.handleQuestion({ questions: [{ key: "k2", prompt: "next?", options: [] }] });
    const ro = [...container.querySelectorAll(".message.question")][1]!;
    expect(ro.textContent).toContain("asked the delegating manager");
    expect(ro.querySelector("button")).toBeNull();
    expect(container.querySelectorAll(".question-card")).toHaveLength(1); // still only the live one
  });

  it("clicking an option clears the free-text box (the one human-gesture-triggered .value write)", () => {
    setup({ onQuestionAnswer: () => {} });
    ml.handleQuestion({ questions: [{ key: "k", prompt: "p", options: ["x", "y"] }] });
    const input = container.querySelector("input.q-text") as HTMLInputElement;
    input.value = "custom";
    input.dispatchEvent(new Event("input"));
    (container.querySelectorAll(".q-option")[0] as HTMLElement).click();
    expect(input.value).toBe("");
    expect(container.querySelectorAll(".q-option")[0]!.classList.contains("selected")).toBe(true);
    // And the input event no longer carries a stale selection to clear:
    // the submit below resolves the selection, not the emptied text.
  });

  it("the answered sweep routes by HOST, not by manager: a card mounted elsewhere in this container locks", () => {
    // Cross-manager routing, pinned at the seam: log sources never carry
    // a question, so the lazy-history mirror has no public path to a
    // question card. Mount one through a SECOND row-mounts registry,
    // spliced into this container the way renderOlderEntries splices,
    // then speak from the MAIN manager. An instance-scoped controller
    // table (the defect this guards) turns this red.
    setup({ onQuestionAnswer: () => {} });
    const foreignMounts = createRowMounts((el) => container.appendChild(el));
    mountQuestionRow(foreignMounts, {
      questions: [{ key: "mq", prompt: "mirrored?", options: ["a", "b"] }],
      readOnly: false,
      onAnswer: () => {},
    });
    const card = container.querySelector(".question-card")!;
    expect(card).not.toBeNull();
    ml.handleQuestionAnswered({ answers: { mq: "a" } });
    expect(card.classList.contains("answered")).toBe(true);
    expect(card.querySelector(".q-answers")!.textContent).toContain("mq: a");
    // Read-only hosts never registered (HEAD's `.question-card` selector
    // never matched them either): a stray sweep word is silent, not an
    // error.
    expect(() => {
      for (const el of [...container.children]) questionRowFor(el as HTMLElement)?.markAnswered({ x: "y" });
    }).not.toThrow();
  });

  it("read-only cards neutralize spoof characters the way HEAD's sanitize+innerHTML did", () => {
    // HEAD built the read-only lines as `sanitize(prompt)` inside
    // innerHTML; sanitize = escapeHtml(spoofSafe(x)) and the parser
    // decoded the entities back, so the DOM TEXT was spoofSafe(prompt):
    // bidi/zero-width code points showed as inert [U+XXXX] tokens. The
    // JSX child skips the parser, so it must call spoofSafe itself --
    // same doctrine as the attachment summary and the system row.
    ml.handleQuestion({
      questions: [
        { key: "a", prompt: "run report\u202Egpj.exe?", options: ["ok\u2066x\u2069"] },
        { key: "b", prompt: "benign path?", options: [] },
      ],
    });
    const text = container.querySelector(".message.question .content")!.textContent ?? "";
    expect(text).toContain("report[U+202E]gpj.exe?"); // the repro shape
    expect(text).toContain("ok[U+2066]x[U+2069]");
    expect(text).not.toContain("\u202E"); // no LIVE override reaches the DOM
    expect(text).toContain("benign path?"); // benign prompts are a byte-for-byte no-op
  });
});

describe("session log replay", () => {
  it("maps log entry sources onto the renderers", () => {
    ml.renderLogEntries([
      { source: "input", content: "hello" },
      { source: "prompt", content: "sys prompt" },
      {
        source: "llm",
        content: "answer",
        reasoning_content: "because",
        tool_calls: [
          { id: "1", name: "grep", arguments: '{"q":"x"}' },
          { id: "2", name: "bash", args: { cmd: "ls" } },
        ] as unknown as Array<{ id: string; name: string; args: Record<string, unknown> }>,
      },
      { source: "tool_result", content: '{"name":"grep","out":"hit"}' },
      { source: "tool_result", content: "bash: did it" },
      { source: "compaction", content: "compressed" },
      { source: "unknown_kind", content: "ignored" },
    ]);
    expect(container.querySelectorAll(".message.user")).toHaveLength(2);
    expect(container.querySelector(".thinking-block")!.textContent).toContain("because");
    expect(container.querySelectorAll(".tool-call-block")).toHaveLength(2);
    // Entries carry no tool_call_id: the grep result pairs by name to the
    // grep block (the only pending "grep" call).
    const blocks = container.querySelectorAll(".tool-call-block");
    openResult(blocks[0]!);
    openResult(blocks[1]!);
    expect(blocks[0]!.querySelector(".tool-result-pre")!.textContent).toContain("hit");
    expect(blocks[1]!.querySelector(".tool-result-pre")!.textContent).toContain("did it");
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("answer");
    expect(texts(".compacting .bubble")[0]).toContain("compressed");
  });

  it("flattens content-part arrays and handles null content", () => {
    ml.renderLogEntries([
      { source: "input", content: [{ type: "text", text: "part one" }, { type: "image" }, { type: "text", text: "part two" }] },
      { source: "input", content: null as unknown as string },
    ]);
    // Both text parts reach the row; markdown folds the join's newline the
    // way it folds any paragraph's soft break.
    expect(container.querySelector(".message.user .content")!.textContent).toBe("part one part two");
  });

  it("tolerates bookkeeping entries with plain-object content (old cold logs)", () => {
    // VIEW_LOG ships raw entries; bookkeeping sources carry object content.
    // renderLogEntries flattens content before the source switch, so this
    // must not throw (regression: "content is not iterable").
    expect(() =>
      ml.renderLogEntries([
        { source: "session_start", content: { sessionId: "abc", profile: "default" } as unknown as string },
        { source: "llm", content: "after the bookkeeping entry" },
      ]),
    ).not.toThrow();
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("after the bookkeeping entry");
  });

  it("log replay renders stored file-include parts as inline attachment boxes", () => {
    ml.renderLogEntries([
      {
        source: "input",
        content: [
          { type: "untrusted", text: "look" },
          { type: "file-include", path: "note.md", content: "BODY" },
        ],
      },
    ]);
    const bubble = container.querySelector(".message.user .bubble")!;
    expect(bubble.querySelector(".content")!.textContent).toBe("look");
    const box = bubble.querySelector(".attachment-box")!;
    expect(box.querySelector("summary")!.textContent).toBe("note.md");
    expect(box.querySelector(".attachment-content")!.textContent).toBe("BODY");
    // The at-rest JSON never reaches the chat surface.
    expect(container.innerHTML).not.toContain('{"type":"file-include"');
  });

  it("extractToolName falls back to prefix then 'tool'", () => {
    ml.renderLogEntries([
      { source: "llm", content: "", tool_calls: [{ id: "1", name: "read", args: { p: 1 } }] },
      { source: "tool_result", content: "not json at all" },
    ]);
    // extractToolName returns "tool"; no pending call has that name, so the
    // result is silently dropped and the block keeps no result section.
    expect(container.querySelector(".tool-call-block .tool-result-box")).toBeNull();
  });

  it("a stored tool-result part names its own tool and flattens for display", () => {
    ml.renderLogEntries([
      { source: "llm", content: "", tool_calls: [{ id: "1", name: "read", args: { p: "a" } }] },
      {
        source: "tool_result",
        content: [
          { type: "text", text: "harness text is not the tool name" },
          {
            type: "tool-result",
            tool: "read",
            status: "failure",
            meta: [["exit_code", "1"]],
            error: "boom",
            hint: "check the path",
            output: "partial",
          },
        ],
      },
    ]);
    // The entry carries no tool_name: the stored part names the tool, which
    // matches the pending call. The opened body shows the flattened fields,
    // not markup or at-rest JSON -- minus the META envelope, which never
    // reaches a chat surface (owner ruling 2026-11-18): the fact it carries either
    // renders structured (start_line) or restates the call header.
    openResult(container.querySelector(".tool-call-block")!);
    const pre = container.querySelector(".tool-result-pre")!;
    expect(pre.textContent).toContain("partial");
    expect(pre.textContent).toContain("Error: boom");
    expect(pre.textContent).toContain("HINT: check the path");
    expect(pre.textContent).not.toContain("META:");
  });

  it("reads wire-shaped tool_calls from the file log ({function:{name,arguments}})", () => {
    // The at-rest llm record stores the provider wire object, not the live
    // SSE-flattened {name,args} shape (see the gold log: every tool_calls
    // entry nests under `function` with `arguments` as a JSON string).
    // Regression: the cold renderer read the flat fields, so every call
    // row rendered as "unknown" with args "{}".
    ml.renderLogEntries([
      { source: "input", content: "do it" },
      {
        source: "llm",
        content: "",
        tool_calls: [
          {
            id: "call_f6xnpk6vdz7fadf86quh",
            type: "function",
            function: { name: "bash", arguments: '{"command":"ls -la"}' },
          },
        ],
      } as any,
      {
        source: "tool_result",
        content: "RESULT-OUT",
        tool_call_id: "call_f6xnpk6vdz7fadf86quh",
        tool_name: "bash",
      },
    ]);
    const block = container.querySelector(".tool-call-block")!;
    expect(block.querySelector(".tool-call-name")!.textContent).toContain("bash");
    expect(block.textContent).not.toContain("unknown");
    // The header fold reads the nested arguments string (the bug showed an
    // empty fold over literal "{}" args).
    expect(block.querySelector(".tool-call-display")!.textContent).toBe("ls -la");
    // The result pairs by tool_call_id onto the named call (box opened).
    openResult(block);
    expect(block.querySelector(".tool-result-pre")!.textContent).toBe("RESULT-OUT");
  });

  it("annotated display parts reach the block: a browsed edit renders the DIFF", () => {
    // The cold log-view carries the registry-resolved parts per tool_call
    // (handlers-logs.ts), so a browsed log hits the SAME posture code as a
    // live TOOL_CALL frame: the diff renders inline and consumes the result.
    ml.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "edit",
              arguments: JSON.stringify({ path: "a.ts", oldString: "one\ntwo\nthree", newString: "one\nTWO\nthree" }),
            },
            display: [{ kind: "diff", oldArg: "oldString", newArg: "newString" }],
          },
        ],
      } as any,
      { source: "tool_result", content: "ok", tool_call_id: "c1", tool_name: "edit" },
    ]);
    const block = container.querySelector(".tool-call-block")!;
    expect(block.querySelector(".diff-del")!.textContent).toContain("two");
    expect(block.querySelector(".diff-add")!.textContent).toContain("TWO");
    // Consumed by the diff: no generic result box anywhere in the block.
    expect(block.querySelector(".tool-result-box")).toBeNull();
  });

  it("an entry with NO display stays generic (the pre-fix cold posture)", () => {
    // Same call, same result, no annotated parts: the generic box is all the
    // client can build. This is the shape old servers (and hintless tools)
    // keep sending -- and the exact complaint the cold path used to cause.
    ml.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "edit",
              arguments: JSON.stringify({ path: "a.ts", oldString: "one", newString: "two" }),
            },
          },
        ],
      } as any,
      { source: "tool_result", content: "edited 1 line", tool_call_id: "c1", tool_name: "edit" },
    ]);
    const block = container.querySelector(".tool-call-block")!;
    // The tool NAME never decides the posture (spec-keyed doctrine).
    expect(block.querySelector(".tool-diff")).toBeNull();
    openResult(block);
    expect(block.querySelector(".tool-result-pre")!.textContent).toBe("edited 1 line");
  });

  it("an args-sourced all-add diff renders from a cold append entry, envelope in the footer", () => {
    ml.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "append", arguments: JSON.stringify({ path: "/srv/notes.md", content: "line one\nline two" }) },
            display: [{ kind: "diff", source: "args", arg: "content", pathArg: "path" }],
          },
        ],
      } as any,
      { source: "tool_result", content: '{"path":"/srv/notes.md","bytes_appended":17}', tool_call_id: "c1", tool_name: "append" },
    ]);
    const block = container.querySelector(".tool-call-block")!;
    // Cold replay wears exactly what the live frame would (owner ruling
    // 20261105-0435: writes render as all-add diffs): the written lines as
    // adds with blank rails (append declares no addStart), the path header
    // with its +2 stat (no −0 side), and the envelope as the quiet footer
    // line -- consumed, so no second generic box alongside.
    const diff = block.querySelector(".tool-diff")!;
    expect(block.querySelector(".tool-file")).toBeNull();
    expect(diff.querySelector(".part-path-dir")!.textContent).toBe("/srv/");
    expect(diff.querySelector(".part-path-base")!.textContent).toBe("notes.md");
    expect(diff.querySelector(".diff-stat-add")!.textContent).toBe("+2");
    expect(diff.querySelector(".diff-stat-del")).toBeNull();
    expect(diff.querySelectorAll(".diff-row")).toHaveLength(2);
    expect(block.querySelector(".tool-result-box")).toBeNull();
    expect(block.querySelector(".tool-diff .tool-file-meta")!.textContent).toContain("bytes_appended");
    // The diff header is NOT a fold (inline primary content): replayed
    // bytes can never be stranded behind a click.
    (diff.querySelector(".part-head") as HTMLElement).click();
    expect(diff.querySelectorAll(".diff-row")).toHaveLength(2);
  });
});

describe("scroll follow and lifecycle", () => {
  it("pins to bottom until the user scrolls up", () => {
    const c = container as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number };
    ml.handleUserMessage({ content: "a" });
    expect(c.scrollTop).toBe(c.scrollHeight);

    // Scroll far from bottom -> unfollow.
    c.scrollHeight = 5000;
    c.scrollTop = 100; // dist = 5000-100-500 = 4400 > 150
    container.dispatchEvent(new Event("scroll"));
    ml.handleUserMessage({ content: "b" });
    expect(c.scrollTop).toBe(100);

    // Back within threshold -> follow again.
    c.scrollTop = c.scrollHeight - 500 - 50;
    container.dispatchEvent(new Event("scroll"));
    ml.handleUserMessage({ content: "c" });
    expect(c.scrollTop).toBe(c.scrollHeight);
  });

  it("clear empties the container and resets streaming state", () => {
    ml.handleStreamingChunk({ content: "streaming" });
    ml.clear();
    expect(container.innerHTML).toBe("");
    // Streaming restarts from scratch.
    ml.handleStreamingChunk({ content: "fresh" });
    const content = container.querySelector(".message.assistant .content")!;
    expect(content.textContent).toBe("fresh");
    // Mid-stream the block rides the tail; the stamp lands with the flush.
    ml.finalizeAssistant({ ts: Date.now() });
    expect(content.children[0]!.getAttribute("data-block-index")).toBe("0");
  });

  it("destroy detaches the scroll listener", () => {
    ml.destroy();
    const c = container as unknown as { scrollTop: number; scrollHeight: number };
    // Scroll far from bottom; with the listener gone, followBottom stays
    // pinned at its initial true and a later append would still move scrollTop.
    c.scrollHeight = 5000;
    c.scrollTop = 100;
    container.dispatchEvent(new Event("scroll"));
    expect(c.scrollTop).toBe(100); // listener removed: follow state unchanged
  });
});

describe("images in messages", () => {
  const PNG_B64 = "iVBORw0KGgoAAAANSUhEUg==";

  it("renders a tool-result image as a data-URL <img> with escaped markup", () => {
    ml.handleToolCall({ name: "read", args: '{"path":"photo.png"}' });
    ml.handleToolResult({
      name: "read",
      output: "Image: photo.png (image/png, 1.0KB)",
      images: [{ mimeType: "image/png", data: PNG_B64 }],
    });
    const img = container.querySelector(".tool-call-block .message-images img")!;
    expect(img.getAttribute("src")).toBe(`data:image/png;base64,${PNG_B64}`);
    // innerHTML serializes attributes escaped: no raw quote injection.
    expect(container.innerHTML).toContain(`src="data:image/png;base64,${PNG_B64}"`);
    expect(container.innerHTML).not.toContain("<script");
  });

  it("click toggles full size on a thumbnail", () => {
    ml.handleToolCall({ name: "read", args: "{}" });
    ml.handleToolResult({ name: "read", output: "ok", images: [{ mimeType: "image/png", data: PNG_B64 }] });
    const img = container.querySelector("img.message-image") as HTMLElement;
    img.click();
    expect(img.classList.contains("fullsize")).toBe(true);
    img.click();
    expect(img.classList.contains("fullsize")).toBe(false);
  });

  it("renders images attached to a user message", () => {
    ml.handleUserMessage({ content: "look at this", images: [{ mimeType: "image/webp", data: "AAA" }] });
    const img = container.querySelector(".message.user img")!;
    expect(img.getAttribute("src")).toBe("data:image/webp;base64,AAA");
  });

  it("skipped (oversized) images render a note, never an <img>", () => {
    ml.handleToolCall({ name: "read", args: "{}" });
    ml.handleToolResult({
      name: "read",
      output: "ok",
      images: [{ mimeType: "image/png", skipped: true, note: "image too large to display (9.0MB base64 > 8MB cap)" }],
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".image-skipped")!.textContent).toContain("too large");
  });

  it("rejects non-image mimeTypes on the wire", () => {
    ml.handleUserMessage({ content: "hi", images: [{ mimeType: "text/html", data: "PHNjcmlwdD4=" }] });
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("<script");
    expect(container.querySelector(".image-skipped")!.textContent).toContain("unsupported");
  });

  it("log replay renders entry images", () => {
    ml.renderLogEntries([
      { source: "tool_result", tool_name: "read", content: "Image: x.png", images: [{ mimeType: "image/png", data: PNG_B64 }] },
    ] as any);
    // No preceding tool call block: images only attach to a matched block,
    // so nothing renders (matches existing no-match behavior).
    expect(container.querySelector("img")).toBeNull();
    ml.renderLogEntries([
      { source: "llm", content: "", tool_calls: [{ id: "t1", name: "read", arguments: "{}" }] },
      { source: "tool_result", tool_name: "read", content: "Image: x.png", images: [{ mimeType: "image/png", data: PNG_B64 }] },
    ] as any);
    expect(container.querySelector("img")!.getAttribute("src")).toBe(`data:image/png;base64,${PNG_B64}`);
  });
});

// ── Assistant message footer ────────────────────────────────────────────────

/** Local-wall-clock ts: formatClock renders local time, so build the Date
 *  from local components instead of an ISO string. */
function localTs(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

describe("assistant message footer", () => {
  it("renders a muted meta row with timestamp + copy button under a completed assistant message", () => {
    ml.handleAssistantMessage({ content: "all done", ts: localTs(2026, 5, 4, 1, 35) });
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-time")!.textContent).toBe("1:35 AM");
    const btn = footer.querySelector(".footer-copy")!;
    expect(btn.getAttribute("title")).toBe("Copy message");
    expect(btn.querySelector("svg")).not.toBeNull();
    // No turn data on this frame: the worked segment is omitted, never invented.
    expect(footer.querySelector(".footer-worked")).toBeNull();
    // The footer is its own row after the message, not part of the bubble.
    expect(container.querySelector(".message.assistant .footer-copy")).toBeNull();
  });

  it("user messages, tool results and system notices never get a footer", () => {
    ml.handleUserMessage({ content: "hi" });
    ml.handleCommandResult({ content: "cmd out" });
    ml.handleSystemMessage({ content: "note" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });

  it("midnight and noon format as 12 AM / 12 PM", () => {
    ml.handleAssistantMessage({ content: "a", ts: localTs(2026, 1, 1, 0, 5) });
    ml.handleAssistantMessage({ content: "b", ts: localTs(2026, 1, 1, 12, 0) });
    const times = [...container.querySelectorAll(".footer-time")].map((e) => e.textContent);
    expect(times).toEqual(["12:05 AM", "12:00 PM"]);
  });

  it("long durations pad the worked segment to h/m/s", () => {
    ml.handleAssistantMessage({ content: "a", ts: localTs(2026, 5, 4, 3, 0), durationMs: 3_909_000 });
    ml.handleAssistantMessage({ content: "b", ts: localTs(2026, 5, 4, 3, 1), durationMs: 61_000 });
    ml.handleAssistantMessage({ content: "c", ts: localTs(2026, 5, 4, 3, 2), durationMs: 900 });
    const worked = [...container.querySelectorAll(".footer-worked")].map((e) => e.textContent);
    expect(worked).toEqual(["Worked for 1h 05m 09s", "Worked for 1m 01s", "Worked for 1s"]);
  });

  it("copy click writes the RAW markdown to the clipboard and flashes the confirmed state", async () => {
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
      const raw = "# keep **me** raw\n\n<html-looking text> stays verbatim";
      ml.handleAssistantMessage({ content: raw, ts: localTs(2026, 5, 4, 9, 0) });
      const btn = container.querySelector(".footer-copy") as HTMLElement;
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(copied).toEqual([raw]);
      expect(btn.classList.contains("copied")).toBe(true);
    } finally {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("in-flight row shows no footer; turn end completes it with timestamp + measured duration", () => {
    let fakeNow = localTs(2026, 5, 4, 13, 5); // 1:05 PM
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      // Attach reports idle first (the baseline); only edges after it clock.
      ml.noteWorking(false);
      ml.noteWorking(true); // observed idle->working edge starts the clock
      ml.handleStreamingChunk({ content: "work" });
      ml.handleToolCall({ name: "bash", args: "{}" });
      // The mid-turn row committed (log-replay parity), but the turn duration
      // is unknowable while the turn runs: no worked segment yet.
      const midFooters = container.querySelectorAll(".message-assistant-footer");
      expect(midFooters).toHaveLength(1);
      expect(midFooters[0]!.querySelector(".footer-worked")).toBeNull();
      expect(midFooters[0]!.querySelector(".footer-time")!.textContent).toBe("1:05 PM");

      ml.handleStreamingChunk({ content: "done" });
      // In flight again: no new footer while chunks flow.
      expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);

      fakeNow = localTs(2026, 5, 4, 13, 21) + 21_000; // +16m21s from 1:05 PM
      ml.noteWorking(false);
      const footers = container.querySelectorAll(".message-assistant-footer");
      expect(footers).toHaveLength(2);
      expect(footers[1]!.querySelector(".footer-time")!.textContent).toBe("1:21 PM");
      expect(footers[1]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 16m 21s");
      // The completed row is no longer marked streaming, and the copy button
      // hands out this row's raw text only.
      const rows = container.querySelectorAll(".message.assistant");
      expect(rows[rows.length - 1]!.classList.contains("streaming")).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("turn end without an observed start (attach baseline) omits the duration segment", () => {
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      // A view attaching mid-turn gets the working state BEFORE any edge it
      // could clock: the real start is unknown, so no duration is printed.
      ml.noteWorking(true);
      ml.handleStreamingChunk({ content: "partial" });
      fakeNow += 5000;
      ml.noteWorking(false);
      const footer = container.querySelector(".message-assistant-footer")!;
      expect(footer.querySelector(".footer-time")!.textContent).toBe("9:00 AM");
      expect(footer.querySelector(".footer-worked")).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("an interrupted row (next user message / error) commits WITHOUT a footer", () => {
    ml.handleStreamingChunk({ content: "cut short" });
    ml.handleUserMessage({ content: "new thought" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
    ml.handleStreamingChunk({ content: "then failed" });
    ml.handleError({ message: "boom" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });
});

describe("assistant message footer (cold-log replay)", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const entry = (over: Record<string, unknown>) => over;

  it("renders footers from entry timestamps and turn-marker durations", () => {
    const t0 = localTs(2026, 5, 4, 1, 5);
    const t1 = t0 + (16 * 60 + 21) * 1000;
    ml.renderLogEntries([
      entry({ source: "turn_started", ts: iso(t0), content: { kind: "input" } }),
      entry({ source: "input", ts: iso(t0 + 10), content: "go" }),
      entry({ source: "llm", ts: iso(t1), content: "done" }),
      entry({ source: "turn_end", ts: iso(t1 + 250), content: { status: "completed" } }),
    ] as any);
    // Only the assistant message gets a footer (user / markers do not).
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-time")!.textContent).toBe("1:21 AM");
    expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 16m 21s");
  });

  it("timestamp-less legacy entries render NO footer at all (pinned degradation)", () => {
    ml.renderLogEntries([
      entry({ source: "input", content: "old question" }),
      entry({ source: "llm", content: "old answer" }),
    ] as any);
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
    // The message itself still renders -- the omission is only the meta row.
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("old answer");
  });

  it("a corrupt ts degrades like no ts", () => {
    ml.renderLogEntries([entry({ source: "llm", ts: "not-a-date", content: "x" })] as any);
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });

  it("ts without turn markers gives timestamp-only; an open turn likewise drops the duration", () => {
    const t0 = localTs(2026, 5, 4, 1, 0);
    ml.renderLogEntries([
      entry({ source: "llm", ts: iso(t0), content: "v1 style" }),
      entry({ source: "turn_started", ts: iso(t0 + 1000), content: { kind: "input" } }),
      entry({ source: "llm", ts: iso(t0 + 2000), content: "crash before turn_end" }),
    ] as any);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    expect(footers[0]!.querySelector(".footer-time")!.textContent).toBe("1:00 AM");
    expect(footers[0]!.querySelector(".footer-worked")).toBeNull();
    expect(footers[1]!.querySelector(".footer-time")!.textContent).toBe("1:00 AM");
    expect(footers[1]!.querySelector(".footer-worked")).toBeNull();
  });

  it("a multi-round turn: the turn total rides ONLY the turn-final bar", () => {
    const t0 = localTs(2026, 5, 4, 1, 5);
    ml.renderLogEntries([
      // ONE bracket spans the whole turn (turn_started lands on the run's
      // first iteration, turn_end when it stops), so a naive per-entry stamp
      // printed the same total under every round's bar.
      entry({ source: "turn_started", ts: iso(t0), content: { kind: "input" } }),
      entry({ source: "input", ts: iso(t0 + 10), content: "go" }),
      entry({
        source: "llm",
        ts: iso(t0 + 5000),
        content: "checking",
        tool_calls: [{ id: "t1", name: "bash", arguments: "{}" }],
      }),
      entry({ source: "tool_result", ts: iso(t0 + 5100), content: "ok" }),
      entry({ source: "llm", ts: iso(t0 + 9000), content: "done" }),
      entry({ source: "turn_end", ts: iso(t0 + 9000), content: { status: "completed" } }),
    ] as any);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    expect(footers[0]!.querySelector(".footer-worked")).toBeNull();
    expect(footers[1]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 9s");
  });
});

// ── Footer ctx gauge segment + hover breakdown ──────────────────────────────
// The legacy token-usage bubble is gone; its numbers ride the footer as a
// `used/total` segment (the exact pair the sidebar gauge shows) with the
// per-call breakdown on hover. Segments are honest per render path: absent
// data omits the segment, and an unattested tooltip line drops its line.

describe("assistant footer ctx segment (live path)", () => {
  /** TOKEN_USAGE frame shaped like s2cTokenUsage emits (ctx pair included). */
  function frame(over: Record<string, unknown> = {}) {
    return {
      promptTokens: 26112,
      cachedTokens: 98304,
      completionTokens: 1408,
      totalTokens: 125824,
      contextWindow: 262144,
      ctxUsed: 125824,
      ctxTotal: 262144,
      ...over,
    };
  }

  /** Drive one streamed turn with an optional usage frame; return its footer. */
  function liveTurn(withUsage: boolean): Element {
    ml.noteWorking(false); // baseline
    ml.noteWorking(true); // observed edge clocks the turn
    ml.handleStreamingChunk({ content: "answer" });
    if (withUsage) ml.handleTokenUsage(frame() as never);
    ml.noteWorking(false);
    const footers = container.querySelectorAll(".message-assistant-footer");
    return footers[footers.length - 1]!;
  }

  it("full line order: ts, gauge, worked, copy button", () => {
    const before = localTs(2026, 5, 4, 20, 52); // 8:52 PM
    const nowSpy = spyOn(Date, "now").mockImplementation(() => before);
    try {
      const footer = liveTurn(true);
      expect([...footer.children].map((c) => c.className)).toEqual([
        "footer-time",
        "footer-ctx",
        "footer-worked",
        "footer-copy",
      ]);
      expect(footer.querySelector(".footer-time")!.textContent).toBe("8:52 PM");
      expect(footer.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("hover tooltip carries the full breakdown in compact house format", () => {
    liveTurn(true);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.getAttribute("title")).toBe(
      "cached 98k\nprompt 26k\ncompletion 1.4k\ntotal 126k",
    );
    // Focusable so keyboard focus surfaces the title like the copy button.
    expect(gauge.getAttribute("tabindex")).toBe("0");
  });

  it("no usage frame this turn: ts + worked render, the gauge does not", () => {
    const footer = liveTurn(false);
    expect(footer.querySelector(".footer-time")).not.toBeNull();
    expect(footer.querySelector(".footer-worked")).not.toBeNull();
    // No gauge span means nothing hoverable exists either.
    expect(footer.querySelector(".footer-ctx")).toBeNull();
  });

  it("a frame without the ctx pair attests nothing: no gauge", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "answer" });
    // Legacy-shaped frame (pre-ctx-pair server): totalTokens alone does not
    // stamp a gauge -- the footer echoes the ctx pair, it re-derives nothing.
    ml.handleTokenUsage({ promptTokens: 950, cachedTokens: 2, completionTokens: 5, totalTokens: 957 });
    ml.noteWorking(false);
    expect(container.querySelector(".footer-ctx")).toBeNull();
    expect(container.querySelector(".token-usage")).toBeNull();
  });

  it("used without an attested window renders the bare number, no denominator", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "answer" });
    ml.handleTokenUsage(frame({ ctxTotal: undefined }) as never);
    ml.noteWorking(false);
    expect(container.querySelector(".footer-ctx")!.textContent).toBe("126k");
  });

  it("a prior turn's gauge never leaks into the next turn", () => {
    liveTurn(true); // turn 1 attests usage
    // Turn 2 produces no usage: the segment is this turn's or nothing.
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "again" });
    ml.noteWorking(false);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    expect(footers[0]!.querySelector(".footer-ctx")).not.toBeNull();
    expect(footers[1]!.querySelector(".footer-ctx")).toBeNull();
  });

  it("tool-boundary commit carries the gauge (usage precedes the tool frame in the sink)", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "let me check" });
    ml.handleTokenUsage(frame() as never);
    ml.handleToolCall({ name: "bash", args: "{}" });
    // Mid-turn row: duration stays omitted (turn open), ctx is attested.
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    expect(footer.querySelector(".footer-worked")).toBeNull();
  });

  it("question-boundary commit carries the gauge too", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "one question" });
    ml.handleTokenUsage(frame() as never);
    ml.handleQuestion({ questions: [{ prompt: "which?" }] });
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    expect(footer.querySelector(".footer-worked")).toBeNull();
  });
});

describe("assistant footer ctx segment (cold-log replay)", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const t0 = localTs(2026, 5, 4, 1, 5);

  it("gauge + tooltip derive from the token_usage record at the message's position", () => {
    ml.renderLogEntries([
      { source: "turn_started", ts: iso(t0), content: { kind: "input" } },
      { source: "input", ts: iso(t0 + 10), content: "go" },
      { source: "llm", ts: iso(t0 + 981_200), content: "done" },
      {
        source: "token_usage",
        ts: iso(t0 + 981_210),
        content: "",
        totalTokens: 125824,
        contextWindow: 262144,
        cachedTokens: 98304,
        promptTokens: 26112,
        completionTokens: 1408,
      },
      { source: "turn_end", ts: iso(t0 + 981_450), content: { status: "completed" } },
    ] as never);
    // The usage record renders NO transcript node of its own; the record's
    // data lands on the message footer (and stays in the log for every
    // other consumer: session index, resume gauge, replay frames).
    expect(container.querySelector(".token-usage")).toBeNull();
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    // The record predates the durationMs field, so the per-call segment is a
    // DERIVED log-gap value (input t0+10 -> llm t0+981200): it sits adjacent
    // to the gauge, before the turn-total. turn-total/ts/copy unchanged.
    expect([...footers[0]!.children].map((c) => c.className)).toEqual([
      "footer-time",
      "footer-ctx",
      "footer-call",
      "footer-worked",
      "footer-copy",
    ]);
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    expect(footers[0]!.querySelector(".footer-ctx")!.getAttribute("title")).toBe(
      "cached 98k\nprompt 26k\ncompletion 1.4k\ntotal 126k\ncall ~16m 21s (derived from log gap)",
    );
    expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 16m 21s");
  });

  it("logs predating usage records render ts+worked but no gauge (pinned omission)", () => {
    ml.renderLogEntries([
      { source: "turn_started", ts: iso(t0), content: { kind: "input" } },
      { source: "llm", ts: iso(t0 + 5000), content: "old style" },
      { source: "turn_end", ts: iso(t0 + 9000), content: { status: "completed" } },
    ] as never);
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-worked")).not.toBeNull();
    expect(footer.querySelector(".footer-ctx")).toBeNull();
  });

  it("a record attributes to its own llm entry only", () => {
    ml.renderLogEntries([
      {
        source: "llm",
        ts: iso(t0),
        content: "first",
      },
      { source: "token_usage", ts: iso(t0 + 5), content: "", totalTokens: 960 },
      { source: "llm", ts: iso(t0 + 60_000), content: "second" },
    ] as never);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    // The record follows (and belongs to) the first response; the second
    // response has no record of its own, so it borrows nothing.
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("960");
    expect(footers[1]!.querySelector(".footer-ctx")).toBeNull();
  });

  it("partial breakdown omits the missing tooltip lines, never zeros them", () => {
    ml.renderLogEntries([
      { source: "llm", ts: iso(t0), content: "done" },
      { source: "token_usage", ts: iso(t0 + 5), content: "", totalTokens: 960, contextWindow: 200000 },
    ] as never);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.textContent).toBe("960/200k");
    // Record carries no cached/prompt/completion fields: total is all it
    // attests, so the tooltip says exactly that.
    expect(gauge.getAttribute("title")).toBe("total 960");
  });

  it("a zero attested on the wire keeps its tooltip line (0 is a number, not an absence)", () => {
    ml.renderLogEntries([
      { source: "llm", ts: iso(t0), content: "done" },
      { source: "token_usage", ts: iso(t0 + 5), content: "", totalTokens: 960, cachedTokens: 0, completionTokens: 0 },
    ] as never);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.getAttribute("title")).toBe("cached 0\ncompletion 0\ntotal 960");
  });

  it("legacy entries without ts still get NO footer even when usage exists", () => {
    ml.renderLogEntries([
      { source: "llm", content: "undated answer" },
      { source: "token_usage", content: "", totalTokens: 1200 },
    ] as never);
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });
});

// ── One bar per response, text-less responses included ──────────────────────
// Every completed LLM response gets exactly one footer bar with its own ctx
// gauge, on every render path -- including responses that streamed no text
// (tool calls and/or reasoning only). The copy button is the action for
// text: a text-less bar has none. The TOKEN_USAGE frame is the per-response
// marker on the live path (providers that report no usage honestly have no
// text-less bar); TOOL_RESULT clears the marker so a replayed usage record
// (which lands before the NEXT entry's tool frames in log order) can never
// stamp a later response.

describe("assistant bar per response (text-less responses)", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const t0 = localTs(2026, 5, 4, 1, 5);

  function frame(over: Record<string, unknown> = {}) {
    return {
      promptTokens: 26112,
      cachedTokens: 98304,
      completionTokens: 1408,
      totalTokens: 125824,
      contextWindow: 262144,
      ctxUsed: 125824,
      ctxTotal: 262144,
      ...over,
    };
  }

  it("live tool-only response: one bar with gauge, no copy button, no bubble", () => {
    ml.noteWorking(false); // baseline
    ml.noteWorking(true);
    ml.handleTokenUsage(frame() as never);
    ml.handleToolCall({ name: "bash", args: "{}" });
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    expect(footers[0]!.querySelector(".footer-copy")).toBeNull();
    expect(footers[0]!.querySelector(".footer-worked")).toBeNull(); // turn still open
    // The response itself rendered no assistant bubble -- only the bar.
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(0);
  });

  it("parallel tool calls in one response stay ONE bar", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleTokenUsage(frame() as never);
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    ml.handleToolCall({ name: "read", args: "{}", toolCallId: "c2" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);
  });

  it("one bar per round: text round keeps its copy button, tool-only round gets none", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "let me check" });
    ml.handleTokenUsage(frame() as never);
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c1" });
    // Round 2: no text streamed, its own usage frame, then tools.
    ml.handleTokenUsage(frame({ ctxUsed: 130000 }) as never);
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c2" });
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    expect(footers[0]!.querySelector(".footer-copy")).not.toBeNull();
    expect(footers[1]!.querySelector(".footer-copy")).toBeNull();
    expect(footers[1]!.querySelector(".footer-ctx")!.textContent).toBe("130k/262k");
  });

  it("live reasoning-only response: bar lands once, thinking block stays rendered", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingReasoningChunk({ content: "pondering" });
    ml.handleTokenUsage(frame() as never);
    ml.handleToolCall({ name: "bash", args: "{}" });
    expect(container.querySelectorAll(".thinking-block")).toHaveLength(1);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-copy")).toBeNull();
  });

  it("silent final response: turn end gives it ts + gauge + worked, no copy", () => {
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      ml.noteWorking(false); // baseline
      ml.noteWorking(true);
      ml.handleTokenUsage(frame() as never);
      fakeNow += 65_000;
      ml.noteWorking(false);
      const footers = container.querySelectorAll(".message-assistant-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]!.querySelector(".footer-copy")).toBeNull();
      expect(footers[0]!.querySelector(".footer-ctx")).not.toBeNull();
      expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 1m 05s");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("stop after a tool round attaches the turn total to the round's bar", () => {
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      ml.noteWorking(false); // baseline (clocked turn starts now)
      ml.noteWorking(true);
      ml.handleTokenUsage(frame() as never);
      ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
      const footer = container.querySelector(".message-assistant-footer")!;
      expect(footer.querySelector(".footer-worked")).toBeNull(); // open turn
      ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c1" });
      fakeNow += 30_000;
      ml.noteWorking(false); // stopped: no further response
      // Still the one bar -- now carrying the turn total.
      expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);
      expect(footer.querySelector(".footer-worked")!.textContent).toBe("Worked for 30s");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("cancel after a round: the cut-off stream row still gets no footer, the round's bar keeps its honest total", () => {
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      ml.noteWorking(false); // baseline
      ml.noteWorking(true);
      ml.handleTokenUsage(frame() as never);
      ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
      fakeNow += 10_000;
      // A new response starts streaming, then a new user ask cuts it off: the
      // interrupted row is NOT a completed response, so it gets no bar.
      ml.handleStreamingChunk({ content: "half a thought" });
      ml.handleUserMessage({ content: "stop, do this instead" });
      ml.noteWorking(false); // cancelled turn closes
      const footers = container.querySelectorAll(".message-assistant-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 10s");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("a usage record cleared by a tool result never stamps the next response", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleTokenUsage(frame() as never);
    ml.handleToolResult({ name: "read", output: "x" }); // closes the record's response
    ml.handleToolCall({ name: "bash", args: "{}" }); // later response, no usage yet
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });

  it("provider with no usage frame: text-less response honestly renders no bar", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleToolCall({ name: "bash", args: "{}" });
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });

  it("empty-content frame with ts renders the bar only (replay path)", () => {
    ml.handleAssistantMessage({ content: "", ts: localTs(2026, 5, 4, 2, 30), ctx: { used: 960 } });
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-time")!.textContent).toBe("2:30 AM");
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("960");
    expect(footers[0]!.querySelector(".footer-copy")).toBeNull();
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(0);
  });

  it("empty-content frame without ts renders nothing (legacy omission)", () => {
    ml.handleAssistantMessage({ content: "" });
    expect(container.children).toHaveLength(0);
  });

  it("cold log: text-less llm entry gets bar + gauge from its usage record, no copy", () => {
    ml.renderLogEntries([
      { source: "turn_started", ts: iso(t0), content: { kind: "input" } },
      { source: "llm", ts: iso(t0 + 5000), content: "", tool_calls: [{ id: "t1", name: "bash", arguments: "{}" }] },
      { source: "token_usage", ts: iso(t0 + 5005), content: "", totalTokens: 125824, contextWindow: 262144 },
      { source: "turn_end", ts: iso(t0 + 9000), content: { status: "completed" } },
    ] as never);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
    expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 9s");
    expect(footers[0]!.querySelector(".footer-copy")).toBeNull();
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(0);
  });

  it("cold log: legacy text-less entry without ts renders nothing", () => {
    ml.renderLogEntries([
      { source: "llm", content: "", tool_calls: [{ id: "t1", name: "bash", arguments: "{}" }] },
      { source: "token_usage", content: "", totalTokens: 1200 },
    ] as never);
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
  });
});

// ── Pre-attach replay burst vs the first working report ─────────────────────
// A view attaches WITHOUT a working baseline: the replayed frames describe
// turns this view never watched and the first working report only lays the
// baseline down. A TOKEN_USAGE frame left behind by the burst is a
// per-response marker whose boundary the view never saw, so it must never
// close anything -- one bar per response rides only a turn end this view
// itself observed (the wasFirstReport swallow in noteWorking).

describe("pre-attach burst vs the first working report", () => {
  const frame = () => ({
    promptTokens: 26112,
    cachedTokens: 98304,
    completionTokens: 1408,
    totalTokens: 125824,
    contextWindow: 262144,
    ctxUsed: 125824,
    ctxTotal: 262144,
  });

  it("a usage frame replayed before the first working report paints no bar; the first watched turn end does", () => {
    ml.handleTokenUsage(frame() as never); // pre-attach leftover: nothing watched yet
    ml.noteWorking(false); // first report: idle attach -> baseline only, swallows the flag
    expect(container.children).toHaveLength(0); // the burst stays entirely unpainted
    expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(0);
    // The first honestly-watched response: the same frame shape, now with an
    // honest boundary to close it.
    ml.noteWorking(true);
    ml.handleTokenUsage(frame() as never);
    ml.noteWorking(false);
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("126k/262k");
  });
});


// ── Footer per-call duration segment (callMs) ───────────────────────────────
// The producing LLM call's own wall time renders as its own compact segment
// adjacent to the ctx gauge, on every render path, independently of the gauge
// and the turn-total. Recorded values come from the token_usage durationMs;
// derived ones from the strict-adjacency log gap and carry honest phrasing.

describe("assistant footer per-call duration segment", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const t0 = localTs(2026, 5, 4, 1, 5);

  it("live turn: the call segment renders from the TOKEN_USAGE durationMs", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "answer" });
    // A frame that attests both the gauge and this call's measured span.
    ml.handleTokenUsage({
      promptTokens: 26112,
      cachedTokens: 98304,
      completionTokens: 1408,
      totalTokens: 125824,
      contextWindow: 262144,
      ctxUsed: 125824,
      ctxTotal: 262144,
      durationMs: 4200,
    } as never);
    ml.noteWorking(false);
    const footer = container.querySelector(".message-assistant-footer")!;
    // Order: ts, gauge, call (adjacent to the gauge), worked, copy.
    expect([...footer.children].map((c) => c.className)).toEqual([
      "footer-time",
      "footer-ctx",
      "footer-call",
      "footer-worked",
      "footer-copy",
    ]);
    expect(footer.querySelector(".footer-call")!.textContent).toBe("4.2s");
  });

  it("live call segment keeps a tenth below 10s and reads sub-second", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "x" });
    ml.handleTokenUsage({ totalTokens: 50, ctxUsed: 50, durationMs: 900 } as never);
    ml.noteWorking(false);
    expect(container.querySelector(".footer-call")!.textContent).toBe("0.9s");
  });

  it("no duration on the frame: no call segment (omitted, never invented)", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "x" });
    ml.handleTokenUsage({ totalTokens: 50, ctxUsed: 50, ctxTotal: 100 } as never);
    ml.noteWorking(false);
    // The gauge is attested, the call duration is not.
    expect(container.querySelector(".footer-ctx")).not.toBeNull();
    expect(container.querySelector(".footer-call")).toBeNull();
  });

  it("a frame with duration but no usable ctx still stamps the call (independent segments)", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "x" });
    ml.handleTokenUsage({
      promptTokens: 10,
      cachedTokens: 0,
      completionTokens: 5,
      totalTokens: 0,
      durationMs: 3300,
    } as never);
    ml.noteWorking(false);
    // No gauge (totalTokens 0), but the measured span still renders.
    expect(container.querySelector(".footer-ctx")).toBeNull();
    expect(container.querySelector(".footer-call")!.textContent).toBe("3.3s");
  });

  it("the gauge tooltip gains a `call` line beside the breakdown", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "x" });
    ml.handleTokenUsage({
      promptTokens: 26112,
      cachedTokens: 98304,
      completionTokens: 1408,
      totalTokens: 125824,
      ctxUsed: 125824,
      ctxTotal: 262144,
      durationMs: 4200,
    } as never);
    ml.noteWorking(false);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.getAttribute("title")).toBe(
      "cached 98k\nprompt 26k\ncompletion 1.4k\ntotal 126k\ncall 4.2s",
    );
  });

  it("a derived replay value phrases the tooltip call line with ~ and 'derived from log gap'", () => {
    // Cold-log render, token_usage record WITHOUT durationMs + a clean gap:
    // the call is DERIVED and the tooltip must never present it as recorded.
    ml.renderLogEntries([
      { source: "input", ts: iso(t0), content: "go" },
      { source: "llm", ts: iso(t0 + 4200), content: "done" },
      { source: "token_usage", ts: iso(t0 + 4210), content: "", totalTokens: 1200, contextWindow: 8000 },
    ] as never);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.getAttribute("title")).toContain("call ~4.2s (derived from log gap)");
    const call = container.querySelector(".footer-call")!;
    expect(call.textContent).toBe("4.2s");
    // With a gauge present the derivation note lives on the gauge tooltip;
    // the segment itself carries no title.
    expect(call.getAttribute("title")).toBeNull();
  });

  it("a recorded replay value phrases the tooltip call line plainly (no ~, no derived note)", () => {
    ml.renderLogEntries([
      { source: "input", ts: iso(t0), content: "go" },
      { source: "llm", ts: iso(t0 + 9000), content: "done" },
      { source: "token_usage", ts: iso(t0 + 9010), content: "", totalTokens: 1200, contextWindow: 8000, durationMs: 4200 },
    ] as never);
    const gauge = container.querySelector(".footer-ctx")!;
    expect(gauge.getAttribute("title")).toContain("call 4.2s");
    expect(gauge.getAttribute("title")).not.toContain("derived");
    // The recorded value (4.2s) wins over the wider input->llm gap (9s).
    expect(container.querySelector(".footer-call")!.textContent).toBe("4.2s");
  });

  it("derived value with NO gauge states its derivation on the segment itself", () => {
    // Provider kept usage private (no attested tokens -> no gauge), but the
    // gap derives. Nothing is hoverable except the call segment, so it must
    // carry the derivation note itself.
    ml.renderLogEntries([
      { source: "input", ts: iso(t0), content: "go" },
      { source: "llm", ts: iso(t0 + 5100), content: "done" },
    ] as never);
    expect(container.querySelector(".footer-ctx")).toBeNull();
    const call = container.querySelector(".footer-call")!;
    expect(call.textContent).toBe("5.1s");
    expect(call.getAttribute("title")).toBe("~ derived from log gap");
    expect(call.getAttribute("tabindex")).toBe("0");
  });

  it("handleAssistantMessage renders/omits the call segment per frame", () => {
    ml.handleAssistantMessage({ content: "a", ts: t0, callMs: 2500 });
    ml.handleAssistantMessage({ content: "b", ts: t0 + 1000 });
    const footers = container.querySelectorAll(".message-assistant-footer");
    expect(footers[0]!.querySelector(".footer-call")!.textContent).toBe("2.5s");
    expect(footers[1]!.querySelector(".footer-call")).toBeNull();
  });

  it("call-only and turn-total+call are both valid rows (segments independent)", () => {
    ml.handleAssistantMessage({ content: "only call", ts: t0, callMs: 1234 });
    ml.handleAssistantMessage({ content: "call + turn", ts: t0 + 5000, callMs: 800, durationMs: 60000 });
    const footers = container.querySelectorAll(".message-assistant-footer");
    // call-only: no gauge, no worked.
    expect([...footers[0]!.children].map((c) => c.className)).toEqual([
      "footer-time", "footer-call", "footer-copy",
    ]);
    // turn-total + call: worked present, call present, no gauge.
    expect([...footers[1]!.children].map((c) => c.className)).toEqual([
      "footer-time", "footer-call", "footer-worked", "footer-copy",
    ]);
    expect(footers[1]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 1m 00s");
  });

  it("a non-finite callMs on the frame is omitted, not rendered NaN", () => {
    ml.handleAssistantMessage({ content: "a", ts: t0, callMs: NaN });
    expect(container.querySelector(".footer-call")).toBeNull();
  });

  it("tool-boundary commit carries the call duration the same ordered sink stamps the gauge", () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
    ml.handleStreamingChunk({ content: "let me check" });
    ml.handleTokenUsage({ totalTokens: 120, ctxUsed: 120, ctxTotal: 1000, durationMs: 2600 } as never);
    ml.handleToolCall({ name: "bash", args: "{}" });
    const footer = container.querySelector(".message-assistant-footer")!;
    expect(footer.querySelector(".footer-ctx")).not.toBeNull();
    expect(footer.querySelector(".footer-call")!.textContent).toBe("2.6s");
    // Turn is still open mid-turn: no worked segment, but the call is attested.
    expect(footer.querySelector(".footer-worked")).toBeNull();
  });
});


// ── Footer row mount: identity across the late attach ────────────
// The footer row is a mounted JSX tree (rows/footer-row.tsx) driven by a
// FooterBar controller (the old lastBar/lastBarWorked pair). The late
// "Worked for" attach PATCHES that row's tree -- same time/gauge/copy
// nodes, the copy listener survives -- and the flash timer belongs to the
// row, so unmount cancels it.

describe("footer row mount: attach identity + timer teardown (slice 2)", () => {
  /** Clipboard stub shaped like the flash test's; returns it to undo. */
  function stubClipboard(copied: string[]): () => void {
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
    return () => {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
      else delete (globalThis as Record<string, unknown>).navigator;
    };
  }

  it("the late worked-attach keeps the copy button node and it still copies", async () => {
    const copied: string[] = [];
    const restoreNav = stubClipboard(copied);
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      ml.noteWorking(false); // baseline
      ml.noteWorking(true); // observed edge clocks the turn
      ml.handleStreamingChunk({ content: "check this out" });
      ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
      const footer = container.querySelector(".message-assistant-footer")!;
      const btn = footer.querySelector(".footer-copy") as HTMLElement;
      expect(footer.querySelector(".footer-worked")).toBeNull(); // open turn
      ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c1" });
      fakeNow += 30_000;
      ml.noteWorking(false); // stop: the total attaches to the round's bar
      // Still the ONE bar, the worked slot filled BEFORE the copy button,
      // and the button is the very same node (not a rebuild).
      expect(container.querySelectorAll(".message-assistant-footer")).toHaveLength(1);
      expect([...footer.children].map((c) => c.className)).toEqual([
        "footer-time",
        "footer-worked",
        "footer-copy",
      ]);
      expect(footer.querySelector(".footer-worked")!.textContent).toBe("Worked for 30s");
      expect(footer.querySelector(".footer-copy")).toBe(btn);
      // ... and still functional: the mount's click listener survived the
      // patch and hands out this row's raw markdown.
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(copied).toEqual(["check this out"]);
      expect(btn.classList.contains("copied")).toBe(true);
      // The flash rides a row timer; drop it (unmount) before leaving.
      ml.clear();
    } finally {
      nowSpy.mockRestore();
      restoreNav();
    }
  });

  it("the late worked-attach does not re-create the time or gauge nodes", () => {
    let fakeNow = localTs(2026, 5, 4, 9, 0);
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      ml.noteWorking(false);
      ml.noteWorking(true);
      ml.handleStreamingChunk({ content: "answer" });
      ml.handleTokenUsage({ totalTokens: 120, ctxUsed: 120, ctxTotal: 1000 } as never);
      ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
      const footer = container.querySelector(".message-assistant-footer")!;
      const time = footer.querySelector(".footer-time");
      const gauge = footer.querySelector(".footer-ctx");
      const gaugeTitle = gauge!.getAttribute("title");
      expect(footer.querySelector(".footer-worked")).toBeNull();
      fakeNow += 15_000;
      ml.noteWorking(false); // the attach
      expect(footer.querySelector(".footer-worked")).not.toBeNull();
      // Node identity: the diff patched the worked placeholder and left
      // every other segment's DOM alone -- same nodes, same title string,
      // nothing re-serialized.
      expect(footer.querySelector(".footer-time")).toBe(time);
      expect(footer.querySelector(".footer-ctx")).toBe(gauge);
      expect(gauge!.getAttribute("title")).toBe(gaugeTitle);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clear() cancels the flash timer: no stale fire against an unmounted footer", async () => {
    const copied: string[] = [];
    const restoreNav = stubClipboard(copied);
    // Pass-through spies: the real timers still arm, but the callback and
    // the cancel become observable (no 1200ms real-time wait in the suite).
    const stSpy = spyOn(globalThis, "setTimeout");
    const ctSpy = spyOn(globalThis, "clearTimeout");
    try {
      ml.handleAssistantMessage({ content: "copy me", ts: localTs(2026, 5, 4, 9, 0) });
      const footer = container.querySelector(".message-assistant-footer")!;
      const btn = footer.querySelector(".footer-copy") as HTMLElement;
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(btn.classList.contains("copied")).toBe(true);
      const flashIdx = stSpy.mock.calls.findIndex((call) => call[1] === 1200);
      expect(flashIdx).toBeGreaterThanOrEqual(0);
      const flashId = (stSpy.mock.results[flashIdx] as { value: unknown }).value;
      const cb = stSpy.mock.calls[flashIdx]![0] as () => void;
      ctSpy.mockClear();
      ml.clear();
      // The unmount (teardown hook) must have cancelled THIS pending flash.
      expect(ctSpy.mock.calls.some((call) => call[0] === flashId)).toBe(true);
      // And even if a stale fire DID land, the dead bar stays inert: no
      // re-render resurrecting a tree inside the removed host.
      cb();
      expect(footer.childNodes).toHaveLength(0);
    } finally {
      stSpy.mockRestore();
      ctSpy.mockRestore();
      restoreNav();
    }
  });
});


// ── Live activity: the "Thinking" row + the in-flight tool bubbles ──────────
// The per-model-call tell (S2C working edges + the optimistic send) and the
// live-only preview bubbles (S2C streamingToolCall). These pins walk the
// lifecycle table: every appearance, every exit path, and the preview ->
// committed upgrade.

describe("live activity: the Thinking row", () => {
  const rows = () => container.querySelectorAll(".thinking-live");
  const shown = () => rows().length > 0;
  const bubbles = () => container.querySelectorAll(".tool-call-streaming");
  /** Idle-attach baseline, then the observed idle->working edge. */
  const startTurn = () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
  };

  it("shows on the optimistic send as one polite status row, and re-attesting never clones it", () => {
    ml.setRequestPending(true);
    const row = container.querySelector(".thinking-live")!;
    expect(row.getAttribute("role")).toBe("status");
    expect(row.getAttribute("aria-live")).toBe("polite");
    expect(row.querySelector(".thinking-live-text")!.textContent).toBe("Thinking");
    const dots = row.querySelector(".thinking-live-dots")!;
    expect(dots.getAttribute("aria-hidden")).toBe("true");
    expect([...dots.children].map((d) => d.textContent)).toEqual([".", ".", "."]);
    // The row's text is written once, so a reader hears "Thinking" once per
    // appearance: the wire's working edge and a repeat click keep the node.
    ml.noteWorking(true);
    ml.setRequestPending(true);
    expect(rows()).toHaveLength(1);
    expect(container.querySelector(".thinking-live")).toBe(row);
  });

  it("a text chunk retires it for the rest of the model call", () => {
    startTurn();
    expect(shown()).toBe(true);
    ml.handleStreamingChunk({ content: "here you go" });
    expect(shown()).toBe(false);
    // Nothing short of a call boundary brings it back.
    ml.handleStreamingChunk({ content: " more" });
    ml.handleAssistantMessage({ content: "committed", ts: Date.now() });
    expect(shown()).toBe(false);
  });

  it("a committed assistant message retires it (the non-streaming shape)", () => {
    startTurn();
    expect(shown()).toBe(true);
    ml.handleAssistantMessage({ content: "all at once", ts: Date.now() });
    expect(shown()).toBe(false);
  });

  it("visible reasoning retires it: a shown thinking block is visible activity", () => {
    startTurn();
    ml.handleStreamingReasoningChunk({ content: "pondering" });
    expect(shown()).toBe(false);
  });

  it("a final thinking frame retires it while reasoning is visible", () => {
    startTurn();
    ml.handleThinking({ content: "reasoned" });
    expect(shown()).toBe(false);
  });

  it("hidden reasoning keeps it up through the whole reasoning phase", () => {
    setup({ hideThinking: true });
    startTurn();
    ml.handleStreamingReasoningChunk({ content: "hidden thoughts" });
    ml.handleThinking({ content: "hidden thoughts" });
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(true);
    expect(shown()).toBe(true);
  });

  it("revealing reasoning mid-call retires it; hiding again re-derives the tell", () => {
    // The row COVERS the reasoning phase while reasoning
    // is hidden. The reveal puts real bytes on screen (the row retires for
    // them); hiding re-evaluates from state -- no PLAIN content streamed this
    // call, so the row comes back for the still-hidden reasoning phase.
    setup({ hideThinking: true });
    startTurn();
    ml.handleStreamingReasoningChunk({ content: "thoughts" });
    expect(shown()).toBe(true);
    ml.setHideThinking(false);
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(false);
    expect(shown()).toBe(false);
    ml.setHideThinking(true);
    expect(shown()).toBe(true);
  });

  // ── Reload/attach recovery: the row answers the
  // ATTACHED state, not the momentary event. A fresh view's first working
  // report is a mid-turn attach/reconnect re-attestation; the row is derived
  // from what THIS view holds UNCOMMITTED (the burst's committed rows are
  // earlier calls of the turn).

  it("a mid-turn attach whose burst ended on committed rows re-arms the tell", () => {
    // The reload-mid-turn case: the burst replays the turn's EARLIER calls
    // (committed assistant prose), the call actually running has shown
    // nothing yet, and the attach's working:true is this view's first
    // report. The tell recovers from the working state.
    ml.handleUserMessage({ content: "go" });
    ml.handleAssistantMessage({ content: "earlier in the turn", ts: Date.now() });
    expect(shown()).toBe(false);
    ml.noteWorking(true);
    expect(shown()).toBe(true);
    // The running call's own bytes retire it as always.
    ml.handleStreamingChunk({ content: "now streaming" });
    expect(shown()).toBe(false);
  });

  it("a mid-turn attach ending on a closed tool round re-arms the tell", () => {
    // Replay ends toolCall + toolResult (round closed, next call dispatched,
    // nothing streamed yet): the same state-derived recovery.
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c1" });
    ml.noteWorking(true);
    expect(shown()).toBe(true);
  });

  it("a mid-turn attach with a flushed partial keeps the row down", () => {
    // attach.ts flushes the running call's partial AFTER the log slice: that
    // flush IS the running call's content, so nothing is fabricated over
    // bytes already on screen.
    ml.handleStreamingChunk({ content: "flushed partial" });
    ml.noteWorking(true);
    expect(shown()).toBe(false);
  });

  it("a mid-turn attach with a flushed HIDDEN partial re-arms the tell", () => {
    setup({ hideThinking: true });
    ml.handleStreamingReasoningChunk({ content: "hidden thoughts" });
    ml.noteWorking(true);
    expect(shown()).toBe(true);
  });

  it("attaching between calls (working:false) never fabricates the tell", () => {
    // Honest absence: an idle attach -- committed rows land, working says
    // false -- then a REAL idle->working edge this view watches arms it.
    ml.handleAssistantMessage({ content: "old turn", ts: Date.now() });
    ml.noteWorking(false);
    expect(shown()).toBe(false);
    ml.noteWorking(true);
    expect(shown()).toBe(true);
  });

  // ── The reasoning toggle DURING a live phase: the
  // header chip's set-path RE-DERIVES the row (one evaluation, both callers)
  // instead of leaving the decision that fired when streaming began.

  it("toggling OFF mid-reasoning takes the row back for the hidden phase", () => {
    startTurn();
    ml.handleStreamingReasoningChunk({ content: "thinking out loud" });
    expect(shown()).toBe(false); // visible reasoning retired it
    ml.setHideThinking(true);
    expect(shown()).toBe(true); // hidden now: the row covers the phase
    expect(container.querySelector(".thinking-block")!.classList.contains("hidden")).toBe(true);
  });

  it("toggling OFF while plain text streams leaves the row down", () => {
    // "content already streaming" -- plain content outranks the toggle.
    startTurn();
    ml.handleStreamingChunk({ content: "plain answer prose" });
    ml.handleStreamingReasoningChunk({ content: "and some reasoning" });
    expect(shown()).toBe(false);
    ml.setHideThinking(true);
    expect(shown()).toBe(false);
  });

  it("toggling back ON mid-reasoning retires the row as blocks appear", () => {
    startTurn();
    ml.handleStreamingReasoningChunk({ content: "thinking out loud" });
    ml.setHideThinking(true);
    expect(shown()).toBe(true);
    ml.setHideThinking(false);
    expect(shown()).toBe(false);
  });

  it("the toggle never fabricates the row without a call in flight", () => {
    // Idle: requestPending is false, so hiding re-derives to "no row" -- the
    // row answers a request, not a preference.
    ml.handleStreamingReasoningChunk({ content: "settled thoughts" });
    ml.setHideThinking(true);
    expect(shown()).toBe(false);
  });

  it("toggling OFF over an open tool round keeps the row down", () => {
    // The round's committed call is plain content: hidden reasoning must not
    // raise the tell over a screen full of running tools.
    startTurn();
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    ml.handleStreamingReasoningChunk({ content: "planning the next call" });
    expect(shown()).toBe(false);
    ml.setHideThinking(true);
    expect(shown()).toBe(false);
  });

  it("a mid-turn attach trusts its replay burst instead of re-arming the tell", () => {
    // Fresh view, turn already running: the burst lands first (rows the log
    // already holds), and the attach's working frame is this view's first.
    ml.handleStreamingChunk({ content: "replayed partial" });
    ml.noteWorking(true);
    expect(shown()).toBe(false);
    // The next edge this view actually watched IS a fresh call: it comes back.
    ml.noteWorking(false);
    ml.noteWorking(true);
    expect(shown()).toBe(true);
  });

  it("a mid-turn attach with nothing visible on screen shows the tell", () => {
    // The reload/reconnect case: attach ends by re-posting working:true, and
    // this call has shown no bytes yet (hidden reasoning, or between rounds).
    ml.noteWorking(true);
    expect(shown()).toBe(true);
  });

  it("a mid-run steer does not resurrect it over the bytes still streaming", () => {
    startTurn();
    ml.handleStreamingChunk({ content: "streaming" });
    expect(shown()).toBe(false);
    ml.setRequestPending(true); // the steer click on a running turn
    expect(shown()).toBe(false);
  });

  it("the tool round closing brings it back while the turn is still working", () => {
    startTurn();
    ml.handleStreamingChunk({ content: "let me check" });
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    expect(shown()).toBe(false);
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c1" });
    expect(shown()).toBe(true); // a per-model-call tell, not a per-turn one
    ml.handleStreamingChunk({ content: "and the answer is" });
    expect(shown()).toBe(false);
  });

  it("a stopped round's unanswered call never mutes the next turn's tell", () => {
    startTurn();
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    ml.setRequestPending(false); // Stop mid-round: c1's result never lands
    startTurn();                 // the next turn
    expect(shown()).toBe(true);
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c2" });
    expect(shown()).toBe(false);
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "c2" });
    expect(shown()).toBe(true);
  });

  it("a retry re-shows the tell without ever leaving a second row", () => {
    startTurn();
    ml.handleStreamingChunk({ content: "DEAD" });
    expect(shown()).toBe(false);
    ml.handleStreamReset(); // the retry has streamed nothing yet
    expect(rows()).toHaveLength(1);
    ml.handleStreamingChunk({ content: "retry" });
    expect(shown()).toBe(false);
    ml.handleStreamReset();
    expect(rows()).toHaveLength(1);
    // Re-attesting the posture without a hide in between changes nothing.
    ml.setRequestPending(true);
    expect(rows()).toHaveLength(1);
  });

  it("the header spinner dies with the slot's first argument bytes", () => {
    ml.handleStreamingToolCall({ index: 0, name: "bash" });
    expect(container.querySelectorAll(".tool-call-streaming .spinner")).toHaveLength(1);
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"command"' });
    expect(container.querySelectorAll(".tool-call-streaming .spinner")).toHaveLength(0);
    // The committed upgrade keeps the posture retired either way.
    ml.handleToolCall({ name: "bash", args: "{}", toolCallId: "c1" });
    expect(container.querySelectorAll(".tool-call-streaming .spinner")).toHaveLength(0);
  });

  it("Stop takes the row and every preview with it", () => {
    ml.setRequestPending(true);
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    expect(bubbles()).toHaveLength(1);
    ml.setRequestPending(false);
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
  });

  it("working:false takes the row and every preview with it", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    ml.noteWorking(false);
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
  });

  it("the error frame takes the row and every preview with it", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    ml.handleError({ message: "provider exploded" });
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
  });

  it("clear() (session switch, cold log, new session) leaves neither row nor preview", () => {
    ml.setRequestPending(true);
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: "{}" });
    ml.clear();
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
    expect(container.children).toHaveLength(0);
  });

  it("a bare tool round with no working attestation leaves no tell", () => {
    // The tell is attestation-driven: only setRequestPending (send) and
    // noteWorking (the viewed session's `working` sessionState, chat.ts) arm
    // it. A round of tool frames carrying neither stays row-free -- the
    // pre-B4 task feed used to paint tool frames into this same manager
    // without ever calling either.
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "t1" });
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
  });

  it("a cold-log replay paints neither the tell nor a preview", () => {
    const t0 = localTs(2026, 5, 4, 1, 5);
    ml.renderLogEntries([
      { source: "input", ts: new Date(t0).toISOString(), content: "go" },
      {
        source: "llm",
        ts: new Date(t0 + 1000).toISOString(),
        content: "",
        tool_calls: [{ id: "t1", name: "bash", arguments: '{"command":"ls"}' }],
      },
      { source: "tool_result", ts: new Date(t0 + 2000).toISOString(), content: "ok" },
      { source: "llm", ts: new Date(t0 + 3000).toISOString(), content: "done" },
    ] as never);
    expect(container.textContent).toContain("done");
    expect(shown()).toBe(false);
    expect(bubbles()).toHaveLength(0);
  });
});

describe("live activity: the in-flight tool bubble", () => {
  const bubbles = () => container.querySelectorAll(".tool-call-streaming");
  const previews = () => container.querySelectorAll(".tool-call-stream-preview");
  const committed = () => container.querySelectorAll(".tool-call-block:not(.tool-call-streaming)");
  const startTurn = () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
  };

  it("a delta opens one bubble per slot: spinner until the first bytes, name once known, args REPLACED per frame", () => {
    startTurn();
    // A name-only frame has no content yet: the header's spinner rides it.
    ml.handleStreamingToolCall({ index: 0, name: "" });
    expect(bubbles()).toHaveLength(1);
    const host = bubbles()[0]!;
    // The bubble takes over from the row.
    expect(container.querySelector(".thinking-live")).toBeNull();
    // No toolName delta yet: the placeholder says a call is in flight.
    expect(host.querySelector(".tool-call-name")!.textContent).toBe("🛠 working…");
    expect(host.querySelector(".spinner")).not.toBeNull();

    // The slot's first argument bytes retire the spinner for good.
    ml.handleStreamingToolCall({ index: 0, name: "", args: '{"comm' });
    expect(host.querySelector(".spinner")).toBeNull();
    expect(previews()[0]!.textContent).toBe('{"comm');

    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"}' });
    expect(bubbles()).toHaveLength(1); // same slot: no second bubble
    expect(host.querySelector(".tool-call-name")!.textContent).toBe("🛠 bash");
    // Cumulative frames REPLACE; an accumulator would double every redelivery.
    expect(previews()[0]!.textContent).toBe('{"command":"ls"}');

    // A parallel call keeps its own slot.
    ml.handleStreamingToolCall({ index: 1, name: "read", args: '{"path":"a.ts"' });
    expect(bubbles()).toHaveLength(2);
  });

  it("preview bytes ride textContent only: a hostile name or args never inject markup", () => {
    ml.handleStreamingToolCall({ index: 0, name: "<img src=x>", args: '<script>alert(1)</script>' });
    expect(container.innerHTML).not.toContain("<img src=x>");
    expect(container.innerHTML).not.toContain("<script>alert");
    const host = bubbles()[0]!;
    expect(host.querySelector(".tool-call-name")!.textContent).toContain("<img src=x>");
    expect(previews()[0]!.textContent).toContain("<script>alert(1)</script>");
  });

  it("the final toolCall frame upgrades its preview in place, exactly once, pairing intact", () => {
    startTurn();
    ml.handleStreamingChunk({ content: "let me look" });
    ml.handleTokenUsage({ totalTokens: 120, ctxUsed: 120, ctxTotal: 1000 } as never);
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    const host = bubbles()[0]!;

    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });
    // The same node carries the committed block: no duplicate, no blank frame.
    expect(bubbles()).toHaveLength(0);
    expect(committed()).toHaveLength(1);
    expect([...container.children]).toContain(host);
    expect(host.className).toBe(""); // the in-progress posture died with the preview
    expect(host.querySelector(".tool-call-stream-preview")).toBeNull();
    expect(host.querySelector(".spinner")).toBeNull();
    expect(host.querySelector(".tool-call-name")!.textContent).toBe("🛠 bash");
    // The round's bar stays ABOVE the call, like a preview-less turn orders it.
    const footer = container.querySelector(".message-assistant-footer")!;
    const kids = [...container.children];
    expect(kids.indexOf(footer)).toBeLessThan(kids.indexOf(host));

    // The upgrade leaves result pairing byte-for-byte intact.
    ml.handleToolResult({ name: "bash", output: "RESULT", toolCallId: "t1" });
    openResult(host);
    expect(host.querySelector(".tool-result-pre")!.textContent).toBe("RESULT");
  });

  it("pairs the final frame by same name first, then a nameless preview, and never steals a mismatch", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "read", args: '{"path":"a"' });
    ml.handleStreamingToolCall({ index: 1, name: "bash", args: '{"command":"ls"' });
    const [readHost, bashHost] = [bubbles()[0]!, bubbles()[1]!];

    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "b" });
    // Same-name wins even though the read preview arrived first.
    expect([...container.children]).toContain(bashHost);
    expect(bashHost.className).toBe("");
    expect(readHost.classList.contains("tool-call-streaming")).toBe(true);

    // A preview whose name delta never landed is positionally this call's.
    ml.handleStreamingToolCall({ index: 2, name: "", args: '{"q"' });
    const nameless = bubbles()[1]!;
    expect(nameless).not.toBe(readHost);
    ml.handleToolCall({ name: "grep", args: '{"q":"x"}', toolCallId: "g" });
    expect([...container.children]).toContain(nameless);
    expect(nameless.className).toBe("");
    expect(readHost.classList.contains("tool-call-streaming")).toBe(true);

    // With neither a same-name nor a nameless preview, the frame takes a fresh
    // host exactly like a preview-less call: the labelled preview is its own.
    ml.handleToolCall({ name: "grep", args: '{"q":"y"}', toolCallId: "g2" });
    expect(committed()).toHaveLength(3);
    expect(bubbles()).toHaveLength(1);
    expect(readHost.classList.contains("tool-call-streaming")).toBe(true);
  });

  it("closing the round drops previews whose call was answered without a committed frame", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"' });
    ml.handleStreamingToolCall({ index: 1, name: "not-a-tool", args: "{}" });
    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });
    expect(bubbles()).toHaveLength(1); // the bogus call still only previews

    // Its answer lands, but the round is open until bash answers too.
    ml.handleToolResult({ name: "not-a-tool", error: "unknown tool" });
    expect(bubbles()).toHaveLength(1);
    ml.handleToolResult({ name: "bash", output: "ok", toolCallId: "t1" });
    // Round closed: the dead preview is gone and the tell takes the gap back.
    expect(bubbles()).toHaveLength(0);
    expect(container.querySelector(".thinking-live")).not.toBeNull();
  });

  it("a retry clears the previews and the retry re-streams fresh ones", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"comm' });
    ml.handleStreamReset();
    expect(bubbles()).toHaveLength(0);
    expect(container.querySelector(".thinking-live")).not.toBeNull();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"pwd"' });
    expect(bubbles()).toHaveLength(1);
    expect(previews()[0]!.textContent).toBe('{"command":"pwd"'); // fresh, not appended
  });
});

// ── Delta posture (the socket attested toolCallDeltas in AUTH) ──────────────
// s2cStreamingToolCall's increment frames: `delta` APPENDS to the slot's
// buffer, `args` still REPLACES (legacy posture / merged-window cumulative).
// The final toolCall frame's full args are the authority, and reset or the
// final frame wipes the buffer so a reused slot never shows a dead prefix.

describe("live activity: the in-flight tool bubble (delta posture)", () => {
  const bubbles = () => container.querySelectorAll(".tool-call-streaming");
  const previews = () => container.querySelectorAll(".tool-call-stream-preview");
  const startTurn = () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
  };

  it("a delta APPENDS to the slot buffer; a merged-window frame is just a bigger append", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"comm' });
    expect(bubbles()).toHaveLength(1);
    expect(previews()[0]!.textContent).toBe('{"comm');
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: 'and":"' });
    expect(previews()[0]!.textContent).toBe('{"command":"');
    // The batcher's burst collapse lands as ONE frame holding several
    // increments: the same append, no frame-shape special case.
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: 'ls"} // list' });
    expect(bubbles()).toHaveLength(1); // same slot: no second bubble
    expect(previews()[0]!.textContent).toBe('{"command":"ls"} // list');
  });

  it("interleaved parallel calls accumulate independently per slot", () => {
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "A" });
    ml.handleStreamingToolCall({ index: 1, name: "read", delta: "R" });
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "B" });
    ml.handleStreamingToolCall({ index: 1, name: "read", delta: "S" });
    const hosts = [...bubbles()];
    expect(hosts).toHaveLength(2);
    expect(hosts[0]!.querySelector(".tool-call-stream-preview")!.textContent).toBe("AB");
    expect(hosts[1]!.querySelector(".tool-call-stream-preview")!.textContent).toBe("RS");
  });

  it("the final toolCall frame is authoritative and releases the slot clean", () => {
    startTurn();
    // The attach-mid-call ceiling shape: the client's buffer holds only the
    // tail it saw; the final frame's full args replace everything.
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"comm' });
    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });
    expect(bubbles()).toHaveLength(0);
    expect(container.querySelector(".tool-call-name")!.textContent).toBe("🛠 bash");
    // The next round reuses slot 0: the dead buffer never resurfaces.
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"to' });
    expect(previews()[0]!.textContent).toBe('{"to');
  });

  it("streamReset clears the accumulators: the retry's first delta shows alone", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"DEAD' });
    ml.handleStreamReset();
    expect(bubbles()).toHaveLength(0);
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: '{"comm' });
    expect(previews()[0]!.textContent).toBe('{"comm'); // fresh, not appended
  });

  it("a cumulative frame on a delta-grown slot REPLACES (mid-call posture flip stays honest)", () => {
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "ab" });
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: "complete" });
    expect(previews()[0]!.textContent).toBe("complete");
    // The buffer behind the replace is the new base: later deltas continue
    // from the shown bytes, never from the pre-replace increment.
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "-more" });
    expect(previews()[0]!.textContent).toBe("complete-more");
  });
});

// ── The preview bubble as a mount (slice 4) ─────────────────────────────────
// The bubble chrome (header + pre.tool-call-stream-preview) is one JSX tree
// (rows/tool-preview.tsx) mounted per slot; the final toolCall frame takes
// the TREE down (RowHandle.takeTree) and hands the SAME host to the
// committed ToolBlockController. Pins: (a) the upgrade leaves no preview
// node behind and no host swap, (b) per-frame updates patch TEXT (node
// identity across frames -- the measured win: no counted mutation), and
// (c) a clear goes through the mount's unmount, so nothing can resurrect.

describe("live activity: the in-flight tool bubble as a mount", () => {
  const bubbles = () => container.querySelectorAll(".tool-call-streaming");
  const startTurn = () => {
    ml.noteWorking(false);
    ml.noteWorking(true);
  };

  it("the upgrade leaves no preview tree behind in the host, on the same node", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", args: '{"command":"ls"}' });
    const host = bubbles()[0]!;
    const header = host.querySelector(".tool-call-header")!;
    const pre = host.querySelector("pre.tool-call-stream-preview")!;
    const spinner = host.querySelector(".spinner")!;

    ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "t1" });

    // Same host node carries the committed block (node identity survives)...
    expect([...container.children]).toContain(host);
    expect(host.querySelector(".tool-call-block")).not.toBeNull();
    expect(host.querySelector(".tool-call-block .tool-call-name")!.textContent).toBe("🛠 bash");
    // ...and NONE of the preview tree survives it: the takeTree drop removed
    // the mount's own nodes (a hand-clear of innerHTML could have left the
    // mount's tables claiming nodes; nothing here was repurposed).
    expect(host.contains(header)).toBe(false);
    expect(host.contains(pre)).toBe(false);
    expect(host.contains(spinner)).toBe(false);
    expect(header.parentNode).toBeNull();
    expect(pre.parentNode).toBeNull();
  });

  it("per-frame updates patch text: pre, header and name nodes survive 3 frames", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "write", delta: "one" });
    const host = bubbles()[0]!;
    const header = host.querySelector(".tool-call-header")!;
    const nameEl = host.querySelector(".tool-call-name")!;
    const statusEl = host.querySelector(".tool-call-status")!;
    const pre = host.querySelector("pre.tool-call-stream-preview")!;

    ml.handleStreamingToolCall({ index: 0, name: "", delta: " two" });
    ml.handleStreamingToolCall({ index: 0, name: "", args: '{"path":"a.ts"}' });
    ml.handleStreamingToolCall({ index: 0, name: "", delta: "x" });

    // Node identity across three frames: the steady-state frame patches the
    // text nodes, it never rebuilds the chrome the old path re-appended.
    expect(host.querySelector(".tool-call-header")).toBe(header);
    expect(host.querySelector(".tool-call-name")).toBe(nameEl);
    expect(host.querySelector(".tool-call-status")).toBe(statusEl);
    expect(host.querySelector("pre.tool-call-stream-preview")).toBe(pre);
    // Posture semantics ride the same render: the args frame REPLACES, the
    // next delta APPENDS to the replaced base.
    expect(pre.textContent).toBe('{"path":"a.ts"}x');
    // Name stickiness: frames without a toolName never blank the header.
    expect(nameEl.textContent).toBe("🛠 write");
  });

  it("stop clears every bubble through its mount: no live mount can resurrect", () => {
    startTurn();
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "ls" });
    ml.handleStreamingToolCall({ index: 1, name: "read", delta: "a.ts" });
    const hosts = [...bubbles()];
    const pre = hosts[0]!.querySelector("pre.tool-call-stream-preview")!;

    ml.setRequestPending(false); // Stop -> clearInflightToolCalls

    expect(bubbles()).toHaveLength(0);
    // The trees went down WITH the hosts (mount unmount empties the host
    // before it is removed -- a bare host.remove() would have left a live
    // tree that a stale handle could still paint).
    for (const h of hosts) {
      expect(h.parentNode).toBeNull();
      expect(h.childNodes.length).toBe(0);
    }
    // A late frame for slot 0 opens a FRESH bubble: not the dead host, not
    // the dead <pre>, and not the dropped buffer either.
    ml.setRequestPending(true);
    ml.handleStreamingToolCall({ index: 0, name: "bash", delta: "pwd" });
    const fresh = bubbles();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).not.toBe(hosts[0]);
    expect(fresh[0]!.querySelector("pre.tool-call-stream-preview")!.textContent).toBe("pwd");
    expect(hosts[0]!.parentNode).toBeNull();
    expect(pre.parentNode).toBeNull();
  });
});

describe("lazy history: scroll-up trigger + prepend anchoring", () => {
  type Geo = { scrollTop: number; scrollHeight: number; clientHeight: number };

  /** Explicit geometry stub (allowed by the harness): scrollHeight grows a
   *  fixed px per rendered child, like a real list laying out bubbles; the
   *  returned setter bumps the base ("images landed" async growth). */
  function withLaidOutHeight(c: HTMLElement, perChild = 100): (grown: number) => void {
    let base = 0;
    Object.defineProperty(c, "scrollHeight", {
      configurable: true,
      get: () => base + c.children.length * perChild,
    });
    return (grown: number) => { base += grown; };
  }

  function turn(tag: string): Array<{ source: string; content: string }> {
    return [
      { source: "input", content: `Q ${tag}` },
      { source: "llm", content: `A ${tag}` },
    ];
  }

  it("entering the top zone fires onNearTop ONCE per entry (leaving re-arms)", () => {
    let fires = 0;
    setup({ onNearTop: () => { fires++; } });
    const c = container as unknown as Geo;
    c.scrollHeight = 5000;
    ml.setHasOlder(true);
    c.scrollTop = 4000;
    container.dispatchEvent(new Event("scroll")); // far from top: armed, no fire
    expect(fires).toBe(0);
    c.scrollTop = 80;
    container.dispatchEvent(new Event("scroll")); // EDGE into the zone
    expect(fires).toBe(1);
    c.scrollTop = 20; // more events INSIDE the zone: no repeat
    container.dispatchEvent(new Event("scroll"));
    expect(fires).toBe(1);
    c.scrollTop = 3000;
    container.dispatchEvent(new Event("scroll"));
    c.scrollTop = 80;
    container.dispatchEvent(new Event("scroll")); // re-entry fires again
    expect(fires).toBe(2);
  });

  it("the trigger is inert without hasOlder, and clear() disarms it", () => {
    let fires = 0;
    setup({ onNearTop: () => { fires++; } });
    const c = container as unknown as Geo;
    c.scrollHeight = 5000;
    c.scrollTop = 4000;
    container.dispatchEvent(new Event("scroll"));
    c.scrollTop = 50;
    container.dispatchEvent(new Event("scroll"));
    expect(fires).toBe(0); // hasOlder was never attested
    ml.setHasOlder(true);
    // Re-armed INSIDE the zone by the attestation itself -- it must never
    // fire retroactively; only the next entry-edge does.
    expect(fires).toBe(0);
    c.scrollTop = 3000;
    container.dispatchEvent(new Event("scroll"));
    c.scrollTop = 50;
    container.dispatchEvent(new Event("scroll"));
    expect(fires).toBe(1);
    ml.clear();
    c.scrollTop = 3000;
    container.dispatchEvent(new Event("scroll"));
    c.scrollTop = 50;
    container.dispatchEvent(new Event("scroll"));
    expect(fires).toBe(1); // clear() reset hasOlder with the view
  });

  it("a list that does not scroll never fires", () => {
    let fires = 0;
    setup({ onNearTop: () => { fires++; } });
    const c = container as unknown as Geo;
    c.scrollHeight = 500; // == clientHeight
    ml.setHasOlder(true);
    c.scrollTop = 0;
    container.dispatchEvent(new Event("scroll"));
    expect(fires).toBe(0);
  });

  it("prepend anchors the viewport: scrollTop += height delta, content lands on top", () => {
    setup();
    withLaidOutHeight(container);
    (container as unknown as Geo).clientHeight = 300;
    ml.renderLogEntries(turn("1").concat(turn("2")) as never);
    const oldFirstChild = container.firstChild;
    // The user is near the TOP of the window.
    (container as unknown as Geo).scrollTop = 50;
    container.dispatchEvent(new Event("scroll"));
    ml.setHasOlder(true);
    ml.renderOlderEntries(turn("0") as never);
    // The older turn PREPENDS (log order on screen: old Q first).
    expect(container.children).toHaveLength(6);
    expect(container.children[0]!.textContent).toContain("Q 0");
    // Anchor: 2 new children x 100px of height; the previously first visible
    // child is still under the same scroll offset (50 -> 250, it sits at 200).
    expect((container as unknown as Geo).scrollTop).toBe(250);
    expect(container.childNodes[2] ?? null).toBe(oldFirstChild);
  });

  it("the restore's scroll event is not a user scroll: follow survives async growth", () => {
    setup();
    // A race: the page lands while the user is pinned at the bottom.
    const grow = withLaidOutHeight(container);
    (container as unknown as Geo).clientHeight = 500;
    ml.renderLogEntries(turn("1") as never); // 2 children -> scrollHeight 200
    (container as unknown as Geo).scrollTop = 0; // content fits: bottom = 0
    container.dispatchEvent(new Event("scroll")); // follow engaged
    ml.renderOlderEntries(turn("0") as never);
    expect((container as unknown as Geo).scrollTop).toBe(200); // 0 + 200 delta
    // Async image growth between the restore and its (deferred) scroll event.
    // An unguarded listener would read distFromBottom > 150 as "the user
    // scrolled up" and silently kill live auto-scroll.
    grow(800);
    container.dispatchEvent(new Event("scroll")); // the browser's async echo
    // Follow SURVIVED the guarded event: a live append still pins to bottom.
    ml.handleUserMessage({ content: "live stream" });
    expect((container as unknown as Geo).scrollTop).toBe(800 + 5 * 100);
  });

  it("a page with a tool round pairs INSIDE the prepended block", () => {
    setup();
    withLaidOutHeight(container);
    ml.renderLogEntries(turn("now") as never);
    ml.renderOlderEntries([
      { source: "input", content: "run it" },
      {
        source: "llm",
        content: "",
        tool_calls: [{ id: "c1", function: { name: "bash", arguments: '{"command":"ls"}' } }],
      },
      { source: "tool_result", content: "ok", tool_call_id: "c1" },
    ] as never);
    const block = container.querySelector(".tool-result-box")!;
    expect(block.textContent).toContain("ok");
    // The whole page landed ABOVE the window that was already on screen.
    const kids = [...container.children];
    const olderIdx = kids.findIndex((k) => k.textContent?.includes("run it"));
    const newerIdx = kids.findIndex((k) => k.textContent?.includes("Q now"));
    expect(olderIdx).toBeGreaterThanOrEqual(0);
    expect(olderIdx).toBeLessThan(newerIdx);
  });

  it("revealMatch EXPANDS a folded user prompt on a lazily-loaded (mirrored) page", () => {
    setup();
    withLaidOutHeight(container);
    ml.handleUserMessage({ content: "current window row" });
    // A long folded prompt through renderOlderEntries: mounted by the
    // mirror's own (discarded) manager, host spliced into THIS live
    // container. Defect shape: host->controller routing held on the
    // manager instance -- the main manager cannot reach the spliced
    // row's controller; the scan finds the text, the flash lands, and
    // the clamp stays SHUT (HEAD's querySelector path opened it).
    const foldedPage = [
      { source: "input", content: "TASK header\nb\nc\nd\ne\nthe buried needle tail" },
      { source: "llm", content: "old answer" },
    ];
    ml.renderOlderEntries(foldedPage as never);
    const row = container.querySelector(".message.user") as HTMLElement;
    expect(row.textContent).toContain("buried needle");
    // Posture before the seek: clamped, toggle collapsed.
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    expect(ml.revealMatch("buried needle")).toBe(true);
    // THE assertion: the clamp is GONE (not merely "returned true").
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
    const toggle = row.querySelector(".user-fold-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(row.classList.contains("search-flash")).toBe(true);
  });

  it("a mirrored folded row's toggle click expands it in the live container", () => {
    setup();
    withLaidOutHeight(container);
    ml.renderOlderEntries([
      { source: "input", content: "TASK header\nb\nc\nd\ne\nmirror tail" },
    ] as never);
    const row = container.querySelector(".message.user") as HTMLElement;
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    // Same click path as a live row (the fold routes through the module
    // host->controller table): the spliced row answers its own toggle.
    (row.querySelector(".user-fold-toggle") as HTMLElement).click();
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
    (row.querySelector(".user-fold-toggle") as HTMLElement).click();
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
  });
});

// ── The mirror registry handoff (lazy-history teardown ownership) ──
// A lazy page renders through a throwaway mirror manager (renderOlderEntries)
// and its hosts splice into the live container. The mirror's row registry
// TRANSFERS its registrations at splice time (row-mount.ts transferAllTo:
// live map AND keyed index, refiled not copied), so the MAIN manager's
// clear()/destroy()/cut paths tear spliced rows down AS mounts: one
// registry per tree, one handle per host, the mirror unable to tear
// anything down afterwards. Pins (a)-(g): pixels land on spliced rows;
// clear(), a cut and destroy() drop mirrored rows and their nested strips
// (destroy's is a pinned deviation from HEAD's "leaves mirrored rows
// standing" posture); a spliced footer's flash timer dies with clear();
// the transfer is a REFILE, which the naive "copy the handle object"
// cannot fake; the emptied mirror answers for nothing.

describe("slice 9: mirror registry handoff (lazy-history teardown ownership)", () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  /** A lazily-loaded user page carrying ONE fetchable omitted stub; the
   *  fetch arms at render (headless, no IntersectionObserver) and stays
   *  pending until the caller resolves the captured resolver. */
  function stubPageWithFetch(): { page: unknown[]; resolve: (img: UiImage) => void } {
    let resolveFetch!: (img: UiImage) => void;
    setup({ onFetchImage: () => new Promise<UiImage>((res) => { resolveFetch = res; }) });
    return {
      page: [
        {
          source: "input",
          content: "old pic",
          images: [{ mimeType: "image/png", omitted: true, bytes: 5, entryIndex: 2, imageIndex: 1 }],
        },
      ],
      resolve: (img: UiImage) => resolveFetch(img),
    };
  }

  /** Clipboard stub (same shape as the footer suite's); returns undo. */
  function stubClipboard(copied: string[]): () => void {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
      configurable: true,
    });
    return () => {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
      else delete (globalThis as Record<string, unknown>).navigator;
    };
  }

  it("(a) a late stub fetch on a SPLICED mirror row paints real pixels in the live list", async () => {
    // Preservation pin (works today, NOTHING pinned it): the fetch answers
    // AFTER the splice + handoff (renderOlderEntries is synchronous) and
    // the pixels must land in the live tree of the spliced row -- the
    // mount owns the moved host's children by design.
    const { page, resolve } = stubPageWithFetch();
    ml.handleUserMessage({ content: "live tail" });
    ml.renderOlderEntries(page as never);
    const spliced = container.children[0] as HTMLElement; // the page lands on top
    expect(spliced.classList.contains("user")).toBe(true);
    expect(spliced.querySelector(".image-stub")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull(); // pending: the honest box stands
    resolve({ mimeType: "image/png", data: "QUJD" });
    await flush();
    const img = spliced.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(container.contains(spliced)).toBe(true); // real pixels, in the LIVE list
    expect(spliced.querySelector(".image-stub")).toBeNull(); // the swap replaced the box
  });

  it("(b) clear() after a splice drops mirrored rows AND their nested strip mounts as mounts", async () => {
    const { page, resolve } = stubPageWithFetch();
    ml.handleUserMessage({ content: "live tail" });
    ml.renderOlderEntries(page as never);
    const stripHost = (container.children[0] as HTMLElement).querySelector(".message-images") as HTMLElement;
    expect(stripHost.querySelector(".image-stub")).not.toBeNull();
    ml.clear();
    expect(container.innerHTML).toBe("");
    resolve({ mimeType: "image/png", data: "QUJD" });
    await flush();
    await flush();
    // The nested strip's mount died WITH the clear: the late settle is
    // DROPPED, the orphan paints nothing. Without the handoff (or with the
    // nested transfer skipped) the strip's handle still belongs to the
    // discarded mirror registry -- clear() never saw it -- stays alive,
    // and THIS is where it patches an <img> into the detached orphan:
    // invisible output, retained tree, the leak the handoff closes. The
    // strip's alive-gate makes "paints nothing" the indicator here, not a
    // warn; the warn-once shape is pinned at the registry level in (b2).
    expect(stripHost.querySelector("img")).toBeNull();
    expect(stripHost.querySelectorAll(".image-stub")).toHaveLength(0);
  });

  it("(b2) transferred handles die as MOUNTS: the receiver's unmountAllRows drops row + nested strip with the drop indicator (registry level)", () => {
    const scratch = document.createElement("div");
    const rmMirror = createRowMounts((el) => scratch.appendChild(el));
    const rmMain = createRowMounts((el) => container.appendChild(el));
    // The production shape (rows/user-prompt.tsx): the strip host is RENDERED
    // BY the row's own tree; the strip mounts INTO it through a ref.
    let stripEl: HTMLElement | null = null;
    const row = rmMirror.mountRow({
      className: "message user",
      node: createNode("div", {
        className: "message-images",
        ref: (el: DomNode | null) => {
          if (el !== null) stripEl = el as unknown as HTMLElement;
        },
      }),
    });
    const strip = rmMirror.mountInto(stripEl!, "pending stub");
    container.appendChild(row.host); // the splice
    rmMirror.transferAllTo(rmMain); // the handoff
    rmMain.unmountAllRows(); // the MAIN manager's clear() shape
    expect(row.host.parentNode).toBeNull();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      row.render("resurrect?");
      strip.render("resurrect?");
      // Snapshot INSIDE the try: bun's mockRestore() clears the call log.
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toHaveLength(2); // one per handle: both died as mounts
    expect(lines[0]).toContain("[row-mount]");
    expect(stripEl!.childNodes).toHaveLength(0); // nothing painted into the orphan strip host
  });

  it("(c) a cut range containing a transferred host tears it down through removeRow, nested mounts included (registry level)", () => {
    // PINNED AT THE REGISTRY LEVEL, deliberately: settleEdit addresses rows
    // by data-client-message-id, log replay NEVER stamps one (mirrored
    // rows carry no id), and spliced content sits ABOVE the addressable
    // tail -- the public surface cannot put a mirrored host into a cut
    // range today. The moment replay carries ids this is the path, so the
    // SHAPE (transferred host + the receiver's removeRow) is pinned
    // straight on createRowMounts.
    const scratch = document.createElement("div");
    const rmMirror = createRowMounts((el) => scratch.appendChild(el));
    const rmMain = createRowMounts((el) => container.appendChild(el));
    let stripEl: HTMLElement | null = null;
    const row = rmMirror.mountRow({
      className: "message user",
      node: createNode("div", {
        className: "message-images",
        ref: (el: DomNode | null) => {
          if (el !== null) stripEl = el as unknown as HTMLElement;
        },
      }),
    });
    const strip = rmMirror.mountInto(stripEl!, "strip body");
    let rowTore = 0;
    let stripTore = 0;
    row.setTeardown(() => { rowTore++; });
    strip.setTeardown(() => { stripTore++; });
    container.appendChild(row.host); // the splice
    rmMirror.transferAllTo(rmMain); // the handoff
    rmMain.removeRow(row.host); // the settleEdit cut, per-row
    expect(rowTore).toBe(1); // a mount's death, not a raw detach
    expect(stripTore).toBe(1); // the nested sweep sees the transferred strip
    expect(row.host.parentNode).toBeNull();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      row.render("resurrect?");
      strip.render("resurrect?");
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toHaveLength(2); // both dead; a late render is warn-once-paints-nothing
    expect(stripEl!.childNodes).toHaveLength(0);
  });

  it("(d) destroy() after a splice takes the mirrored rows down (PINNED DEVIATION from HEAD)", async () => {
    // HEAD left spliced rows STANDING after destroy -- it had no choice,
    // the mirror's registry was invisible to the main manager. With the
    // splice-time transfer they are THIS registry's rows, and destroy()'s
    // contract is that no row tree outlives the manager that mounted it
    // (the div outlives the chat across logins, app.tsx; listeners, timers
    // and retained controllers must not follow it). Taking them down is
    // the DECIDED posture, not a side effect of the handoff.
    const { page, resolve } = stubPageWithFetch();
    ml.renderOlderEntries(page as never);
    const spliced = container.children[0] as HTMLElement;
    const stripHost = spliced.querySelector(".message-images") as HTMLElement;
    expect(spliced.classList.contains("user")).toBe(true);
    expect(stripHost.querySelector(".image-stub")).not.toBeNull();
    ml.destroy();
    // The transferred row dies as a mount: host out of the transcript.
    expect(spliced.parentNode).toBeNull();
    expect(stripHost.parentNode).toBeNull(); // went down inside its row host
    // Scroll listener detached (same observable as the lifecycle pin).
    const c = container as unknown as { scrollTop: number; scrollHeight: number };
    c.scrollHeight = 5000;
    c.scrollTop = 100;
    container.dispatchEvent(new Event("scroll"));
    expect(c.scrollTop).toBe(100);
    // And the pending strip fetch resolves into NOTHING (alive=false),
    // where HEAD settled it into detached DOM.
    resolve({ mimeType: "image/png", data: "QUJD" });
    await flush();
    await flush();
    expect(stripHost.querySelector("img")).toBeNull();
  });

  it("(e) a copied footer on a SPLICED page: clear() cancels its 1200ms flash; a stale fire paints nothing", async () => {
    // The REAL timer callback is captured and fired and clearTimeout must
    // have cancelled THIS id -- the footer case itself, not a
    // drop-indicator proxy.
    const copied: string[] = [];
    const restoreNav = stubClipboard(copied);
    const stSpy = spyOn(globalThis, "setTimeout");
    const ctSpy = spyOn(globalThis, "clearTimeout");
    try {
      ml.renderOlderEntries([
        { source: "llm", content: "spliced answer words", ts: new Date(Date.UTC(2026, 10, 20, 9, 15)).toISOString() },
      ] as never);
      const footer = container.querySelector(".message-assistant-footer") as HTMLElement;
      expect(footer).not.toBeNull();
      const btn = footer.querySelector(".footer-copy") as HTMLElement;
      btn.click();
      await new Promise((r) => setTimeout(r, 0)); // the clipboard promise settles
      expect(copied).toEqual(["spliced answer words"]);
      expect(btn.classList.contains("copied")).toBe(true);
      const flashIdx = stSpy.mock.calls.findIndex((call) => call[1] === 1200);
      expect(flashIdx).toBeGreaterThanOrEqual(0);
      const flashId = (stSpy.mock.results[flashIdx] as { value: unknown }).value;
      const cb = stSpy.mock.calls[flashIdx]![0] as () => void;
      ctSpy.mockClear();
      ml.clear();
      // The footer's handle rides the MAIN registry now, so unmountAllRows
      // ran its teardown, which cancelled THIS pending flash. HEAD (or a
      // footer-skipping transfer) leaves the timer live on the dead mirror:
      // no cancel, and the stale fire below re-renders the detached orphan.
      expect(ctSpy.mock.calls.some((call) => call[0] === flashId)).toBe(true);
      cb(); // even if a stale fire lands anyway: the dead bar stays inert
      expect(footer.childNodes).toHaveLength(0);
      expect(container.querySelector(".copied")).toBeNull();
    } finally {
      stSpy.mockRestore();
      ctSpy.mockRestore();
      restoreNav();
    }
  });

  it("(f) the transferred registration SHRINKS the receiving registry: a transferred handle unfiles itself on unmount", () => {
    const scratch = document.createElement("div");
    const rmMirror = createRowMounts((el) => scratch.appendChild(el));
    const rmMain = createRowMounts((el) => container.appendChild(el));
    // Keyed is the observable shape: the live map is private and the keyed
    // index is the one handle-addressable query a registry answers (the
    // task-progress kind; replay cannot dispatch it, hence registry level).
    const h = rmMirror.mountRow({
      className: "message task-progress",
      node: "running",
      kind: "task-progress",
      key: "t9",
    });
    container.appendChild(h.host); // the splice
    rmMirror.transferAllTo(rmMain); // the handoff
    expect(rmMain.lookup("task-progress", "t9")).toBe(h); // the index moved
    expect(rmMirror.lookup("task-progress", "t9")).toBeUndefined(); // the source is emptied
    h.unmount();
    // THE pin (f): the receiving registry no longer holds the unmounted row.
    // The naive implementation that COPIES the handle object into the main
    // maps WITHOUT reassigning the handle's home passes every other pin in
    // this file (tree teardown, timers, cuts all work off the closure) and
    // fails HERE: unmount() deregisters from the DEAD mirror's maps and
    // leaves a stale forever-answering entry in the main one -- a live
    // upsert would then re-render the removed host invisibly instead of
    // rebuilding the row (the "clear() then a fresh frame lands as a NEW
    // visible row" contract, broken by a lazy page).
    expect(rmMain.lookup("task-progress", "t9")).toBeUndefined();
    expect(container.children).toHaveLength(0); // host removed exactly once, as a mount
    rmMain.unmountAllRows(); // the drained sweep shrugs
    expect(container.children).toHaveLength(0);
  });

  it("(g) the emptied mirror registry answers for NOTHING: a mirror-side teardown cannot reach transferred rows", () => {
    const scratch = document.createElement("div");
    const rmMirror = createRowMounts((el) => scratch.appendChild(el));
    const rmMain = createRowMounts((el) => container.appendChild(el));
    const h = rmMirror.mountRow({ className: "message assistant", node: "moved" });
    let tore = 0;
    h.setTeardown(() => { tore++; });
    container.appendChild(h.host); // the splice
    rmMirror.transferAllTo(rmMain); // the handoff
    // If anything ever speaks teardown to the mirror side, the transferred
    // row must be UNTOUCHED: exactly ONE registry owns each tree's teardown.
    rmMirror.unmountAllRows();
    expect(tore).toBe(0);
    expect(h.host.parentNode).toBe(container);
    // The handle is alive for its OWNER-side words: the live row still
    // renders, into the live tree it moved with.
    h.render("still mine");
    expect(h.host.textContent).toBe("still mine");
    // And the receiving side tears it down exactly once.
    rmMain.unmountAllRows();
    expect(tore).toBe(1);
    expect(container.children).toHaveLength(0);
  });
});

// ── Jump-to-bottom button ───────────────────────────────────────────────────
// The un-pinned view's affordance, mounted on the composer host the chat
// layer hands in (the app's #input-area). followBottom is the single
// predicate; the guarded restore must never touch the button.

describe("jump-to-bottom button", () => {
  type Geo = { scrollTop: number; scrollHeight: number; clientHeight: number };

  function setupJump(opts?: Parameters<typeof createMessageList>[1]): HTMLElement {
    const host = document.createElement("div");
    setup({ ...opts, jumpHost: host });
    return host;
  }

  function jumpBtn(host: HTMLElement): HTMLElement {
    return host.querySelector(".jump-to-bottom") as HTMLElement;
  }

  /** Same geometry stub as the lazy-history suite: fixed px per child. */
  function laidOutHeight(c: HTMLElement, perChild = 100): void {
    Object.defineProperty(c, "scrollHeight", {
      configurable: true,
      get: () => c.children.length * perChild,
    });
  }

  it("no host: no button, and the manager still works", () => {
    setup(); // the default: no jumpHost
    ml.handleUserMessage({ content: "hi" });
    expect(container.querySelector(".message.user")).not.toBeNull();
  });

  it("a real button on the host: aria-labelled, svg chrome is inert", () => {
    const host = setupJump();
    const btn = jumpBtn(host);
    expect(btn).not.toBeNull();
    expect(btn.tagName.toLowerCase()).toBe("button");
    expect(btn.getAttribute("aria-label")).toBe("Jump to end");
    const svg = btn.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("tabindex")).toBe("-1");
    expect(svg.querySelector("path")!.getAttribute("stroke")).toBe("currentColor");
  });

  it("visible exactly while the view is un-pinned (the same 150px rule)", () => {
    const host = setupJump();
    const btn = jumpBtn(host);
    const c = container as unknown as Geo;
    c.scrollTop = 4500;
    c.scrollHeight = 5000;
    c.clientHeight = 500;
    expect(btn.hidden).toBe(true); // born pinned: hidden from frame one
    container.dispatchEvent(new Event("scroll"));
    expect(btn.hidden).toBe(true); // dist 0: pinned
    c.scrollTop = 1000;
    container.dispatchEvent(new Event("scroll")); // dist 3500: un-pinned
    expect(btn.hidden).toBe(false);
    c.scrollTop = 4360;
    container.dispatchEvent(new Event("scroll")); // dist 140 <= 150: back
    expect(btn.hidden).toBe(true);
  });

  it("click pins instantly and re-engages follow for the next append", () => {
    const host = setupJump();
    const btn = jumpBtn(host);
    const c = container as unknown as Geo;
    c.scrollTop = 1000;
    c.scrollHeight = 5000;
    c.clientHeight = 500;
    container.dispatchEvent(new Event("scroll"));
    expect(btn.hidden).toBe(false);
    btn.click();
    expect(c.scrollTop).toBe(5000); // container.scrollHeight, INSTANT
    expect(btn.hidden).toBe(true);
    // Follow re-engaged: the next live append pins to the (new) bottom.
    c.scrollHeight = 6000;
    ml.handleUserMessage({ content: "live" });
    expect(c.scrollTop).toBe(6000);
  });

  it("a guarded restore never flashes the button", () => {
    const host = setupJump();
    const btn = jumpBtn(host);
    const c = container as unknown as Geo;
    c.clientHeight = 500;
    let base = 0;
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => base + container.children.length * 100,
    });
    ml.renderLogEntries([
      { source: "input", content: "Q 1" },
      { source: "llm", content: "A 1" },
    ] as never); // 2 children -> scrollHeight 200
    c.scrollTop = 0; // content fits: bottom = 0
    container.dispatchEvent(new Event("scroll")); // follow engaged
    expect(btn.hidden).toBe(true);
    ml.renderOlderEntries([
      { source: "input", content: "Q 0" },
      { source: "llm", content: "A 0" },
    ] as never);
    base = 800; // async image growth between the restore and its echo
    container.dispatchEvent(new Event("scroll")); // the browser's async echo
    expect(btn.hidden).toBe(true); // guarded: follow survived, no flash
    ml.handleUserMessage({ content: "live stream" });
    expect(c.scrollTop).toBe(800 + 5 * 100); // still pinning
  });

  it("jumping while a page is pending: bottom survives the prepend, no trigger re-fire", () => {
    let fires = 0;
    const host = setupJump({ onNearTop: () => { fires++; } });
    const btn = jumpBtn(host);
    laidOutHeight(container);
    const c = container as unknown as Geo;
    c.clientHeight = 300;
    for (let i = 0; i < 10; i++) ml.handleUserMessage({ content: `msg ${i}` }); // 1000px
    ml.setHasOlder(true);
    c.scrollTop = 500;
    container.dispatchEvent(new Event("scroll")); // outside the zone: arms
    c.scrollTop = 100;
    container.dispatchEvent(new Event("scroll")); // top-zone edge fires
    expect(fires).toBe(1);
    expect(btn.hidden).toBe(false);
    btn.click();
    container.dispatchEvent(new Event("scroll")); // the browser's echo
    expect(fires).toBe(1); // leaving the zone re-arms, never fires
    expect(btn.hidden).toBe(true);
    // The page lands while the jumped view sits pinned at the bottom.
    ml.renderOlderEntries([
      { source: "input", content: "older" },
      { source: "llm", content: "answer" },
    ] as never);
    container.dispatchEvent(new Event("scroll")); // the guarded restore echo
    expect(fires).toBe(1);
    expect(c.scrollTop).toBe(container.scrollHeight); // STILL the bottom
    expect(btn.hidden).toBe(true); // follow survived the anchor
  });

  it("destroy() removes the button from the host", () => {
    const host = setupJump();
    expect(jumpBtn(host)).not.toBeNull();
    ml.destroy();
    expect(jumpBtn(host)).toBeNull();
  });
});

describe("anchor landings disarm the autoscroller (the sub-session bounce)", () => {
  type Geo = { scrollTop: number; scrollHeight: number; clientHeight: number };

  it("a position-view anchor stays disarmed through the clamp echo and the next append", () => {
    const host = document.createElement("div");
    setup({ jumpHost: host });
    const btn = host.querySelector(".jump-to-bottom") as HTMLElement;
    const c = container as unknown as Geo;
    c.clientHeight = 500;
    // Recording scrollTop: every write the autoscroller makes is counted.
    let writes = 0;
    let top = 0;
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        writes++;
        top = v;
      },
    });
    (container as unknown as { _pinnedScrollHeight: number })._pinnedScrollHeight = 1000;
    // A stamped window renders; its own follow write is the render's, not
    // the subject here (counter reset after).
    ml.renderLogEntries(
      [
        { source: "input", content: "q1" },
        { source: "llm", content: "a1" },
      ] as never,
      0,
    );
    writes = 0;
    // The anchor lands on the stamped row (a position view is by definition
    // not a follow view).
    expect(ml.revealEntryIndex(0)).toBe(true);
    // The browser's echo of the anchor write, clamped to the bottom: the
    // era-tail geometry, distFromBottom 0 -- inside the 150px rule that
    // would re-derive followBottom=true.
    container.dispatchEvent(new Event("scroll"));
    // A live append lands while the position view is on screen, and the
    // content grows.
    (container as unknown as { _pinnedScrollHeight: number })._pinnedScrollHeight = 1200;
    ml.handleUserMessage({ content: "live" });
    expect(writes).toBe(0);
    expect(c.scrollTop).toBe(1000);
    expect(btn.hidden).toBe(false);
  });
});

describe("long user prompt fold (owner ruling 2026-11-18)", () => {
  const fourLines = "one\ntwo\nthree\nfour";
  const longPrompt = "TASK header line\nbody b\nc\nd\ne\nthe tail needle";

  it("folds prompts past 4 source lines with a chevron toggle; short ones stay alone", () => {
    ml.handleUserMessage({ content: fourLines });
    ml.handleUserMessage({ content: longPrompt });
    const rows = container.querySelectorAll(".message.user");
    expect(rows).toHaveLength(2);
    // Exactly 4 lines is not "long": no clamp, no toggle.
    expect(rows[0]!.querySelector(".content.prompt-folded")).toBeNull();
    expect(rows[0]!.querySelector(".user-fold-toggle")).toBeNull();
    const content = rows[1]!.querySelector(".content")!;
    expect(content.classList.contains("prompt-folded")).toBe(true);
    const toggle = rows[1]!.querySelector(".user-fold-toggle")!;
    expect(toggle.tagName.toLowerCase()).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The full text stays in the DOM: the fold is a clamp, not a truncation
    // (the search scan reads row.textContent with the hidden part included).
    // Markdown folds a paragraph's soft breaks into spaces, so the pin is on
    // the words: every source line is still rendered, none truncated.
    expect(content.textContent).toBe("TASK header line body b c d e the tail needle");
  });

  it("the toggle opens and closes the fold, keeping the aria pair honest", () => {
    ml.handleUserMessage({ content: longPrompt });
    const row = container.querySelector(".message.user")!;
    const toggle = row.querySelector(".user-fold-toggle") as HTMLElement;
    toggle.click();
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("revealMatch opens a folded prompt whose hit hides behind the clamp", () => {
    ml.handleUserMessage({ content: "unrelated row" });
    ml.handleUserMessage({ content: longPrompt });
    expect(ml.revealMatch("tail needle")).toBe(true);
    const row = container.querySelectorAll(".message.user")[1]!;
    expect(row.classList.contains("search-flash")).toBe(true);
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
    const toggle = row.querySelector(".user-fold-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Collapse full prompt");
    // The untouched row keeps its posture (no flash, no fold side effects).
    const first = container.querySelectorAll(".message.user")[0]!;
    expect(first.classList.contains("search-flash")).toBe(false);
    expect(first.querySelector(".user-fold-toggle")).toBeNull();
  });

  it("log-view user entries fold through the same path", () => {
    ml.renderLogEntries([{ source: "input", content: longPrompt }]);
    const row = container.querySelector(".message.user")!;
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
  });

  it("assistant messages never fold, however long", () => {
    ml.handleAssistantMessage({ content: `${longPrompt}\nmore\nlines` });
    expect(container.querySelector(".prompt-folded")).toBeNull();
    expect(container.querySelector(".user-fold-toggle")).toBeNull();
  });

  // The owner ruling (measure-then-hide): the source-line rule decides at
  // creation whether a row MAY fold; a post-paint measurement of the
  // RENDERED height decides whether the toggle has anything to expand. The
  // seam (setPromptFoldMeasure) swaps the layout reading so the decision
  // runs deterministically in the fake DOM; undefined/0 is "no layout" and
  // falls back to the source rule, which is what every test above pins.
  describe("the fold measurement seam (measure-then-hide)", () => {
    afterEach(() => setPromptFoldMeasure(null));

    it("an unavailable reading keeps today's source-line posture", () => {
      setPromptFoldMeasure(() => undefined);
      ml.handleUserMessage({ content: fourLines });
      ml.handleUserMessage({ content: longPrompt });
      const rows = container.querySelectorAll(".message.user");
      // The short prompt stays alone; the long one keeps clamp + toggle.
      expect(rows[0]!.querySelector(".content.prompt-folded")).toBeNull();
      expect(rows[0]!.querySelector(".user-fold-toggle")).toBeNull();
      expect(rows[1]!.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
      expect(rows[1]!.querySelector(".user-fold-toggle")).not.toBeNull();
    });

    it("a 0 reading is 'no layout', not 'fits': the toggle survives", () => {
      setPromptFoldMeasure(() => 0);
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user")!;
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
      expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
    });

    it("rendered content that fits the clamp drops the toggle and the clamp", () => {
      // 1em of rendered height: one line, well inside the 6.2em clamp.
      setPromptFoldMeasure(() => 1);
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user") as HTMLElement;
      expect(row.querySelector(".user-fold-toggle")).toBeNull();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      // Nothing to expand, and nothing hidden: the row reports unfolded and
      // every source word is still rendered (the fold was a clamp, not a cut).
      expect(userPromptRowFor(row)!.isFolded()).toBe(false);
      expect(row.querySelector(".content")!.textContent).toBe("TASK header line body b c d e the tail needle");
    });

    it("rendered content that overflows the clamp keeps today's posture", () => {
      // 50em of rendered height: far past the clamp; the toggle must stay and
      // keep working.
      setPromptFoldMeasure(() => 50);
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user")!;
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
      const toggle = row.querySelector(".user-fold-toggle") as HTMLElement;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      toggle.click();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    });

    it("a settled edit re-measures: content that now fits loses its toggle", () => {
      setPromptFoldMeasure((host) => ((host.textContent ?? "").includes("short now") ? 1 : 50));
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user") as HTMLElement;
      expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
      userPromptRowFor(row)!.applyEdit("a short replacement\nthat fits short now");
      expect(row.querySelector(".user-fold-toggle")).toBeNull();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      expect(userPromptRowFor(row)!.isFolded()).toBe(false);
    });

    it("a settled edit that overflows again brings the toggle back", () => {
      setPromptFoldMeasure((host) => ((host.textContent ?? "").includes("grows") ? 50 : 1));
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user") as HTMLElement;
      expect(row.querySelector(".user-fold-toggle")).toBeNull(); // fits at mount
      userPromptRowFor(row)!.applyEdit("now it\ngrows past the clamp");
      // The verdict flips with the fresh reading: the toggle returns (the row
      // was created long, so the pinned toggle exists), and the clamp follows
      // the source rule -- two source lines stay unfolded until opened.
      expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      expect(userPromptRowFor(row)!.isFolded()).toBe(false);
    });

    it("revealMatch lands on a hidden-toggle row: nothing to expand, no stale aria", () => {
      setPromptFoldMeasure(() => 1);
      ml.handleUserMessage({ content: "unrelated row" });
      ml.handleUserMessage({ content: longPrompt });
      expect(ml.revealMatch("tail needle")).toBe(true);
      const row = container.querySelectorAll(".message.user")[1] as HTMLElement;
      expect(row.classList.contains("search-flash")).toBe(true);
      // The scan found text that was never hidden: no toggle to open, no
      // clamp to lift, and the row reports unfolded (no stale aria pair).
      expect(row.querySelector(".user-fold-toggle")).toBeNull();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      expect(userPromptRowFor(row)!.isFolded()).toBe(false);
    });

    it("an edit that cannot be measured falls back to the visible toggle", () => {
      setPromptFoldMeasure(() => 1);
      ml.handleUserMessage({ content: longPrompt });
      const row = container.querySelector(".message.user") as HTMLElement;
      expect(row.querySelector(".user-fold-toggle")).toBeNull(); // hidden: it fits
      // Layout goes silent mid-session: the edit must not strand a clamped
      // row without its toggle (applyEdit resets the hidden verdict, so the
      // unavailable reading falls back to the source rule, toggle visible).
      setPromptFoldMeasure(() => undefined);
      userPromptRowFor(row)!.applyEdit("a different\nlong prompt\nthat\nstill\nfolds\nby source");
      expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
      expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    });

    it("the frame-later re-check corrects a row that mounted detached (the mirror path)", () => {
      // A counter stub: the mount's tail reading (detached, like a mirror's
      // scratch) cannot answer; the raf re-check after the splice can.
      let reads = 0;
      setPromptFoldMeasure(() => (++reads === 1 ? undefined : 1));
      const frames: Array<() => void> = [];
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => {
        frames.push(cb);
        return frames.length;
      };
      try {
        ml.handleUserMessage({ content: longPrompt });
        const row = container.querySelector(".message.user")!;
        // The tail could not answer: the source-rule posture stands.
        expect(row.querySelector(".user-fold-toggle")).not.toBeNull();
        expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
        for (const frame of frames) frame();
        // After the frame: the content fits, the toggle is gone.
        expect(row.querySelector(".user-fold-toggle")).toBeNull();
        expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
      } finally {
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      }
    });
  });
});

// ── settleEdit addressing (accepted-edit resend) ───────────────────────────
// settleEdit's boolean is the only signal that an accepted-edit frame
// addressed a row this view still holds, and chat.ts ignores it today --
// so the false path is pinned here: a miss returns false and stays as
// cheap as invisible (no new row, no text change, no removed row). The id
// a settle claims (`freshClientMessageId`) spends the row's address: the
// ORIGINAL id is a miss from then on.

describe("settleEdit false path (unknown / already-settled id)", () => {
  it("an unknown clientMessageId returns false and changes nothing in the DOM", () => {
    ml.handleUserMessage({ content: "keep me", clientMessageId: "c1" });
    ml.handleAssistantMessage({ content: "answer" });
    const kids = [...container.children];
    const before = container.innerHTML;
    expect(ml.settleEdit("ghost-id", "edited text", "fresh-id")).toBe(false);
    expect(container.innerHTML).toBe(before); // no text change, nothing added, nothing cut
    expect([...container.children]).toEqual(kids); // same rows, same order, same node identities
  });

  it("the id a settle claimed is spent: re-addressing the original id is false and inert", () => {
    ml.handleUserMessage({ content: "original", clientMessageId: "c1" });
    ml.handleUserMessage({ content: "next row", clientMessageId: "c2" }); // the row the cut drops
    expect(ml.settleEdit("c1", "edited prompt", "c1-fresh")).toBe(true);
    expect(container.querySelector(".message.user .content")!.textContent).toBe("edited prompt");
    const kids = [...container.children];
    const settled = container.innerHTML;
    expect(ml.settleEdit("c1", "edited prompt", "c1-fresh-2")).toBe(false);
    expect(container.innerHTML).toBe(settled); // no second "(edited)", no text change
    expect([...container.children]).toEqual(kids); // no row churn, nothing re-dropped
  });
});

describe("revealMatch (search peek landing seam)", () => {
  it("flashes + scrolls the FIRST message row containing the needle (case-insensitive)", () => {
    ml.handleUserMessage({ content: "first line" });
    ml.handleAssistantMessage({ content: "a Needle sits deep" });
    ml.handleUserMessage({ content: "another NEEDLE line" });
    expect(ml.revealMatch("needle")).toBe(true);
    const flashed = [...container.querySelectorAll(".search-flash")];
    expect(flashed).toHaveLength(1);
    expect(flashed[0]!.textContent).toContain("a Needle sits deep");
    expect(
      (flashed[0] as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls,
    ).toEqual([{ block: "center" }]);
  });

  it("never lands on non-message rows (the search corpus is user+assistant text)", () => {
    ml.handleThinking({ content: "a needle hidden in the reasoning" });
    expect(ml.revealMatch("needle")).toBe(false);
    expect(container.querySelectorAll(".search-flash")).toHaveLength(0);
  });

  it("an empty needle never lands", () => {
    ml.handleUserMessage({ content: "anything at all" });
    expect(ml.revealMatch("")).toBe(false);
  });
});

// ── Tool result meta strip (owner ruling 2026-11-18) ────────────────────────
// The raw META line never reaches a chat surface; the facts it carried ride
// STRUCTURED on the frame (additive `meta`) and render as ONE muted strip
// under the result block. Contract pinned here: fields the envelope ACTUALLY
// carries speak, absent ones stay silent (never invented), the header's own
// facts (path, command) are not repeated, nothing raw leaks, and the FULL
// envelope stays reachable behind the disclosure -- live AND cold replay.

describe("tool result meta strip (owner ruling 2026-11-18)", () => {
  function bashCall(toolCallId: string): void {
    ml.handleToolCall({ name: "bash", args: JSON.stringify({ command: "ls" }), toolCallId });
  }

  it("speaks the facts the envelope carries; unstamped facts stay silent", () => {
    bashCall("m1");
    ml.handleToolResult({
      name: "bash", output: "a\nb", toolCallId: "m1",
      meta: { command: "ls", exit_code: "0", truncated: "true" },
    });
    const strip = container.querySelector(".tool-result-meta")!;
    expect(strip.textContent).toContain("exit 0");
    expect(strip.textContent).toContain("truncated");
    // Durations and byte counts are not stamped by the house tools today:
    // an absent fact is omitted, not guessed at.
    expect(strip.textContent).not.toMatch(/ms\b/);
    expect(strip.textContent).not.toMatch(/bytes\b/);
    // No header echo (command lives in the block header) and no raw envelope.
    expect(strip.textContent).not.toContain("command");
    expect(container.textContent).not.toContain("META: ");
  });

  it("a failing exit code rides the house error tint", () => {
    bashCall("m2");
    ml.handleToolResult({
      name: "bash", output: "", error: "boom", toolCallId: "m2",
      meta: { exit_code: "1" },
    });
    const err = container.querySelector(".tool-result-meta .tool-meta-err")!;
    expect(err.textContent).toBe("exit 1");
  });

  it("read speaks its line window once; the path is the header's beat", () => {
    ml.handleToolCall({ name: "read", args: JSON.stringify({ path: "/p/a.md" }), toolCallId: "m3" });
    ml.handleToolResult({
      name: "read", output: "x", toolCallId: "m3",
      meta: { path: "/p/a.md", total_lines: "945", offset: "0", limit: "120", showing: "1-120 (of 945 total)" },
    });
    const strip = container.querySelector(".tool-result-meta")!;
    expect(strip.textContent).toContain("lines 1-120 of 945");
    expect(strip.textContent).not.toContain("/p/a.md");
    // The window already names the total: no second bare "945 lines" segment.
    expect(strip.textContent).not.toContain("945 lines");
  });

  it("no envelope, no strip (honest absence)", () => {
    ml.handleToolCall({ name: "touch", args: "{}", toolCallId: "m4" });
    ml.handleToolResult({ name: "touch", output: "done", toolCallId: "m4" });
    expect(container.querySelector(".tool-result-meta")).toBeNull();
  });

  it("the disclosure reveals the FULL raw envelope and collapses again", () => {
    bashCall("m5");
    ml.handleToolResult({
      name: "bash", output: "a", toolCallId: "m5",
      meta: { command: "ls", exit_code: "0" },
    });
    const block = container.querySelector(".tool-call-block")!;
    const toggle = block.querySelector(".tool-result-meta button") as HTMLElement;
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(block.querySelector(".tool-meta-envelope")).toBeNull();
    toggle.click();
    const pre = block.querySelector(".tool-meta-envelope")!;
    expect(pre.textContent).toContain('"command": "ls"');
    expect(pre.textContent).toContain('"exit_code": "0"');
    expect((block.querySelector(".tool-result-meta button") as HTMLElement).getAttribute("aria-expanded")).toBe("true");
    (block.querySelector(".tool-result-meta button") as HTMLElement).click();
    expect(block.querySelector(".tool-meta-envelope")).toBeNull();
  });

  it("cold log replay renders the SAME strip (parity)", () => {
    ml.renderLogEntries([
      { source: "llm", content: "", tool_calls: [{ id: "1", name: "bash", args: { command: "ls" } }] },
      {
        source: "tool_result",
        content: [
          {
            type: "tool-result", tool: "bash", status: "success",
            meta: [["command", "ls"], ["exit_code", "0"], ["truncated", "true"]],
            error: null, hint: null, output: "a\nb",
          },
        ],
      },
    ]);
    const strip = container.querySelector(".tool-result-meta")!;
    expect(strip.textContent).toContain("exit 0");
    expect(strip.textContent).toContain("truncated");
    expect(container.textContent).not.toContain("META: ");
    (strip.querySelector("button") as HTMLElement).click();
    expect(container.querySelector(".tool-meta-envelope")!.textContent).toContain('"exit_code": "0"');
  });
});

// ── History image stubs (byte-honest pages, pixels on demand) ───────────────
// History frames carry { omitted, mimeType, bytes, entryIndex, imageIndex }
// instead of base64. The list renders a placeholder box (media type + human
// size) and asks the host for the ONE image (onFetchImage): the browser path
// fires when the box scrolls on screen (IntersectionObserver); the headless
// test DOM has none, so the box fetches at render -- deterministic. Success
// swaps real pixels into the slot; a refusal paints the honest error IN the
// box. Live inline images stay covered by the tests above (unchanged).

describe("history image stubs (ruling C)", () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const stub = { mimeType: "image/png", omitted: true, bytes: 614_400, entryIndex: 7, imageIndex: 0 };

  it("renders a placeholder box (media type + human size) and fetches by coordinate, then swaps in pixels", async () => {
    const calls: Array<[number, number]> = [];
    setup({
      onFetchImage: (ei: number, ii: number) => {
        calls.push([ei, ii]);
        return Promise.resolve({ mimeType: "image/png", data: "QUJD" });
      },
    });
    ml.handleUserMessage({ content: "x", images: [stub] });
    const box = container.querySelector(".image-stub")!;
    expect(box.textContent).toContain("image/png");
    expect(box.textContent).toContain("600 KB");
    expect(container.querySelector("img")).toBeNull();
    expect(calls).toEqual([[7, 0]]);
    await flush();
    const img = container.querySelector("img.message-image")!;
    expect(img.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(container.querySelector(".image-stub")).toBeNull();
  });

  it("a refusal paints the honest error INTO the box (no <img>, no invented retry)", async () => {
    setup({ onFetchImage: () => Promise.reject(new Error("Entry 7 of log \"x\" carries no images.")) });
    ml.handleUserMessage({ content: "x", images: [stub] });
    await flush();
    const box = container.querySelector(".image-stub")!;
    expect(box.textContent).toContain("carries no images");
    expect(box.classList.contains("image-stub-failed")).toBe(true);
    expect(container.querySelector("img")).toBeNull();
  });

  it("an over-cap fetch answer (skipped+note) renders the note, never a broken image", async () => {
    setup({
      onFetchImage: () =>
        Promise.resolve({ mimeType: "image/png", skipped: true, note: "image too large to display (9.0MB base64 > 8MB cap)" }),
    });
    ml.handleUserMessage({ content: "x", images: [stub] });
    await flush();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".image-stub")!.textContent).toContain("too large");
  });

  it("a stub without a fetch callback or coordinates is a static honest box", () => {
    setup(); // no onFetchImage at all
    ml.handleUserMessage({ content: "x", images: [stub] });
    expect(container.querySelector(".image-stub")!.textContent).toContain("image/png");
    ml.handleUserMessage({
      content: "y",
      images: [{ mimeType: "image/png", omitted: true, bytes: 5 }], // no coordinates
    });
    expect(container.querySelectorAll(".image-stub")).toHaveLength(2);
  });

  it("older pages fetch through the mirror too (renderOlderEntries forwards)", async () => {
    const calls: Array<[number, number]> = [];
    setup({
      onFetchImage: (ei: number, ii: number) => {
        calls.push([ei, ii]);
        return Promise.resolve({ mimeType: "image/png", data: "QQ==" });
      },
    });
    ml.handleUserMessage({ content: "live tail" });
    ml.renderOlderEntries([
      { source: "input", content: "old pic", images: [{ mimeType: "image/png", omitted: true, bytes: 5, entryIndex: 2, imageIndex: 1 }] },
    ] as never);
    expect(calls).toEqual([[2, 1]]);
    await flush();
    // The spliced-in page now holds the real pixels.
    expect(container.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,QQ==");
  });

  it("log replay renders stubs (cold browse path)", () => {
    setup({ onFetchImage: () => new Promise<never>(() => {}) }); // pending forever: box stands
    ml.renderLogEntries([
      { source: "input", content: "look", images: [stub] },
    ] as never);
    expect(container.querySelector(".image-stub")!.textContent).toContain("600 KB");
    expect(container.querySelector("img")).toBeNull();
  });

  // The settle is slot state: teardown must make a late answer inert, and
  // one slot's settle must leave its siblings' nodes alone (the diff, not
  // the developer, owns the swap).
  it("a fetch resolving AFTER clear() is inert: no stub, no pixels, no error, no throw", async () => {
    const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    let resolveFetch!: (img: UiImage) => void;
    setup({ onFetchImage: () => new Promise<UiImage>((res) => { resolveFetch = res; }) });
    ml.handleUserMessage({ content: "x", images: [stub] });
    expect(container.querySelector(".image-stub")).not.toBeNull(); // armed, pending
    ml.clear(); // the strip's mount dies with the view; teardown flips its alive flag
    resolveFetch({ mimeType: "image/png", data: "QUJD" });
    await flush();
    // The resolution is dropped: nothing renders into the dead tree, and
    // an unguarded mounted.render() would have RECREATED DOM here.
    expect(container.querySelector(".image-stub")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("two stubs settle independently: the settled slot takes pixels, the pending sibling keeps its stub", async () => {
    const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    const stubA = { mimeType: "image/png", omitted: true, bytes: 614_400, entryIndex: 1, imageIndex: 0 };
    const stubB = { mimeType: "image/png", omitted: true, bytes: 204_800, entryIndex: 2, imageIndex: 0 };
    setup({
      onFetchImage: (ei: number) =>
        ei === 1 ? Promise.resolve({ mimeType: "image/png", data: "QUJD" }) : new Promise<UiImage>(() => {}),
    });
    ml.handleUserMessage({ content: "x", images: [stubA, stubB] });
    await flush();
    const strip = container.querySelector(".message-images")!;
    const kids = [...strip.children];
    expect(kids).toHaveLength(2);
    expect(kids[0]!.tagName.toLowerCase()).toBe("img");
    expect(kids[0]!.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(kids[1]!.classList.contains("image-stub")).toBe(true);
    // The pending slot's text is byte-stable: the sibling's settle did not
    // touch it (keyed slots, stable per-slot props, zero re-render churn).
    expect(kids[1]!.textContent).toBe("image/png image, not loaded (200 KB)");
  });

  it("a non-image mime and a skipped payload in one strip render both notes, in order, with no <img>", () => {
    ml.handleUserMessage({
      content: "x",
      images: [
        { mimeType: "text/html", data: "PHNjcmlwdD4=" },
        { mimeType: "image/png", skipped: true, note: "too big for the wire" },
      ],
    });
    const strip = container.querySelector(".message-images")!;
    const kids = [...strip.children];
    expect(kids).toHaveLength(2);
    expect(kids[0]!.classList.contains("image-skipped")).toBe(true);
    expect(kids[0]!.textContent).toBe("unsupported image type: text/html");
    expect(kids[1]!.classList.contains("image-skipped")).toBe(true);
    expect(kids[1]!.textContent).toBe("too big for the wire");
    expect(strip.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("<script");
  });
});

describe("stream-batch tolerance (the server-side coalescer's merged frames)", () => {
  // The coalescer (webui.streamBatchMs) ships the first frame of a burst and
  // ONE concatenated frame after it; the renderer must not assume per-token
  // granularity. The invariant: the merged posture leaves the DOM exactly as
  // the per-token posture (the unbatched stream) leaves it.
  function twin(): { el: HTMLElement; mgr: MessageListManager } {
    const el = document.createElement("div");
    (el as unknown as { clientHeight: number }).clientHeight = 500;
    return { el, mgr: createMessageList(el) };
  }

  it("one concatenated text frame renders exactly like the per-token stream", () => {
    const parts = [
      "Hello ", "# Head\n\n", "alpha **bold** ", "and a list\n\n",
      "- one\n", "- two\n\n", "```js\n", "const x = 1;\n", "```\n", "tail",
    ];
    const perToken = twin();
    for (const p of parts) perToken.mgr.handleStreamingChunk({ content: p });
    const merged = twin();
    merged.mgr.handleStreamingChunk({ content: parts[0]! });
    merged.mgr.handleStreamingChunk({ content: parts.slice(1).join("") });

    const a = perToken.el.querySelector(".message.assistant .content")!;
    const b = merged.el.querySelector(".message.assistant .content")!;
    // Both commit: the flush leaves engine-canonical stamped bytes, and
    // the per-block invariant holds again -- same blocks, same indices,
    // same per-block markup, same per-block text.
    perToken.mgr.finalizeAssistant({ ts: 1700000000000 });
    merged.mgr.finalizeAssistant({ ts: 1700000000000 });
    // The whole-container textContent may differ by whitespace TEXT NODES
    // between block tags (a block RANGE parsed through innerHTML keeps
    // mdTreeToHtml's join newlines; single-block promotes and JSX tail
    // frames carry none) -- invisible in a real browser, so the per-block
    // pairing is the true invariant.
    const blocksOf = (root: Element) =>
      [...root.children].map((n) => [n.getAttribute("data-block-index"), n.innerHTML, n.textContent]);
    expect(blocksOf(b)).toEqual(blocksOf(a));
  });

  it("one concatenated reasoning frame renders exactly like the per-token thinking stream", () => {
    const parts = ["thinking ", "about `code` ", "and *more*\n\n", "done"];
    const perToken = twin();
    for (const p of parts) perToken.mgr.handleStreamingReasoningChunk({ content: p });
    const merged = twin();
    merged.mgr.handleStreamingReasoningChunk({ content: parts[0]! });
    merged.mgr.handleStreamingReasoningChunk({ content: parts.slice(1).join("") });

    const a = perToken.el.querySelector(".thinking-block")!;
    const b = merged.el.querySelector(".thinking-block")!;
    expect(b.textContent).toBe(a.textContent); // mid-stream truth, any ownership split
    // Commit: finalize flushes the non-empty thinking block to engine-
    // canonical stamped bytes -- both postures end byte-identical modulo
    // the join-whitespace the two append routes differ by.
    perToken.mgr.finalizeAssistant();
    merged.mgr.finalizeAssistant();
    expect(b.innerHTML.replace(/\n/g, "")).toBe(a.innerHTML.replace(/\n/g, ""));
    expect(b.querySelector("code")!.textContent).toBe("code");
    expect(b.querySelector("em")!.textContent).toBe("more");
  });

  it("a latest-wins collapsed tool preview still lands the newest partial and upgrades on the final frame", () => {
    // What the batcher leaves on the wire for a collapsed burst: the FIRST
    // partial, then the NEWEST one. The preview replaces on each frame, so
    // the rendered state equals the unbatched stream's final state.
    ml.handleStreamingToolCall({ index: 0, name: "write", args: "{" });
    ml.handleStreamingToolCall({ index: 0, name: "write", args: "{\"path\":\"/tmp/a\",\"body\":\"...\"}" });
    const preview = container.querySelector(".tool-call-stream-preview")!;
    expect(preview.textContent).toBe("{\"path\":\"/tmp/a\",\"body\":\"...\"}");
    ml.handleToolCall({
      name: "write",
      args: '{"path":"/tmp/a","body":"..."}',
      toolCallId: "c0",
    });
    // The preview bubble upgrades into the final block (no second bubble).
    expect(container.querySelectorAll(".tool-call-block.tool-call-streaming")).toHaveLength(0);
    const blocks = [...container.querySelectorAll(".tool-call-block")];
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain("write");
  });
});

// ── windowed-page resilience (history-window.ts cuts at MESSAGE bounds) ─────
// The lazy-history window pages by MESSAGE (input | prompt | llm): a shipped
// slice can start mid-turn and a page can end right after an llm entry
// whose tool_results live in the newer page the client already holds. The
// renderer must tolerate both edges with the existing idioms.

describe("windowed-page entry mapping", () => {
  it("a page LEADING with a tool_result whose call is not in the set: no crash, the rest renders", () => {
    expect(() =>
      ml.renderLogEntries([
        { source: "tool_result", content: "orphan output", tool_call_id: "c-gone", tool_name: "bash" } as any,
        { source: "input", content: "hello" },
        { source: "llm", content: "hi there" },
      ]),
    ).not.toThrow();
    // The existing no-matching-call idiom: the orphan attaches nowhere and
    // mints no phantom block; the page's real content all renders.
    expect(container.querySelectorAll(".tool-call-block")).toHaveLength(0);
    expect(container.querySelector(".message.user .content")!.textContent).toContain("hello");
    expect(container.querySelector(".message.assistant .content")!.textContent).toContain("hi there");
  });

  it("an llm entry whose tool_results live in the newer held page renders PENDING blocks", () => {
    expect(() =>
      ml.renderLogEntries([
        { source: "input", content: "go" },
        {
          source: "llm",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
            { id: "c2", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
          ],
        } as any,
      ]),
    ).not.toThrow();
    // The ordinary pending posture (same idiom a crashed log's dangling
    // call gets): header-only blocks with the pending glyph, no result box.
    const blocks = container.querySelectorAll(".tool-call-block");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.className).toContain("status-pending");
    expect(blocks[0]!.querySelector(".tool-call-name")!.textContent).toContain("bash");
    expect(blocks[0]!.querySelector(".tool-result-box")).toBeNull();
    expect(blocks[1]!.querySelector(".tool-result-box")).toBeNull();
    expect(container.querySelector(".message.user .content")!.textContent).toContain("go");
  });

  it("a result riding the SAME page as its leading call still pairs", () => {
    // The seam starts AT a message, so the head call keeps its results
    // inside the page. Mapping pairs by id as usual.
    ml.renderLogEntries([
      {
        source: "llm",
        content: "",
        tool_calls: [{ id: "c9", type: "function", function: { name: "grep", arguments: "{}" } }],
      } as any,
      { source: "tool_result", content: "grep hit", tool_call_id: "c9", tool_name: "grep" },
    ]);
    const block = container.querySelector(".tool-call-block")!;
    openResult(block);
    expect(block.querySelector(".tool-result-pre")!.textContent).toContain("grep hit");
  });
});

// ── RowHandle after a drop: enforcement, not convention ──────
// Resurrection (a dropped handle painting children back into its host) is
// NOT reproducible through message-list's public surface: lookup() has
// already forgotten the row, so an upsert takes a fresh host. These pins
// drive createRowMounts directly.

describe("row-mount handle after a drop (enforcement, not docs)", () => {
  const mounts = () => createRowMounts((el) => container.appendChild(el));

  it("render() after unmount() produces no DOM anywhere and warns exactly once", () => {
    const handle = mounts().mountRow({ className: "row-root old-row", node: "live" });
    const host = handle.host;
    expect(host.childNodes).toHaveLength(1);
    handle.unmount();
    const containerCount = container.children.length; // host rode out with the row: 0
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      expect(() => handle.render("resurrect?")).not.toThrow();
      handle.render("resurrect?"); // still nothing, and still no second warn
      // Snapshot INSIDE the try: bun's mockRestore() clears the call log.
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(host.parentNode).toBeNull();
    expect(host.childNodes).toHaveLength(0);
    expect(container.children).toHaveLength(containerCount);
    // An unkeyed row is named by the host's className.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("old-row");
    expect(lines[0]).toContain("torn down");
  });

  it("render() after takeTree() produces no DOM anywhere and warns exactly once", () => {
    const handle = mounts().mountRow({ className: "row-root", node: "preview", kind: "preview", key: "3" });
    const host = handle.host;
    handle.takeTree();
    const containerCount = container.children.length; // host stays attached, emptied
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      handle.render("resurrect?");
      handle.render("resurrect?");
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect([...container.children]).toContain(host);
    expect(container.children).toHaveLength(containerCount);
    expect(host.childNodes).toHaveLength(0);
    expect(host.textContent).toBe("");
    expect(lines).toHaveLength(1);
    // A registered row is named by kind/key, not by its classes.
    expect(lines[0]).toContain("preview/3");
  });

  it("double unmount() and unmount() after takeTree() re-run no teardown hook", () => {
    const rm = mounts();
    let tearsA = 0;
    const a = rm.mountRow({ className: "row-a", node: "a" });
    a.setTeardown(() => { tearsA++; });
    expect(() => {
      a.unmount();
      a.unmount();
    }).not.toThrow();
    expect(tearsA).toBe(1);

    let tearsB = 0;
    const b = rm.mountRow({ className: "row-b", node: "b" });
    b.setTeardown(() => { tearsB++; });
    expect(() => {
      b.takeTree();
      b.unmount();
    }).not.toThrow();
    expect(tearsB).toBe(1);
    // Both hosts left exactly once: no double-remove, no phantom row.
    expect(container.children).toHaveLength(0);
  });

  it("setTeardown() after teardown is ignored with a warning", () => {
    const strip = document.createElement("div");
    strip.className = "message-images";
    const handle = mounts().mountInto(strip, "strip");
    handle.unmount(); // the mountInto host survives; only the tree died
    let late = 0;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      expect(() => handle.setTeardown(() => { late++; })).not.toThrow();
      handle.setTeardown(() => { late++; }); // one warn per site, same as render
      handle.unmount(); // a further drop must not resurrect the ignored hook
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(late).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("message-images");
  });

  it("two handles claiming the same kind+key: last wins, the loser's teardown does not unindex the winner", () => {
    const rm = mounts();
    let loserTears = 0;
    const loser = rm.mountRow({ className: "row-claim", node: "first", kind: "claim", key: "k" });
    loser.setTeardown(() => { loserTears++; });
    const winner = rm.mountRow({ className: "row-claim", node: "second", kind: "claim", key: "k" });
    // Registration overwrites: the index answers with the LAST claimant.
    expect(rm.lookup("claim", "k")).toBe(winner);
    loser.unmount();
    // The loser's drop still runs its own teardown and takes its own host
    // down...
    expect(loserTears).toBe(1);
    expect(loser.host.parentNode).toBeNull();
    // ...but it must NOT unindex the winner (dropTree's identity guard:
    // delete only while the entry points at THIS handle). Unreachable
    // through today's public surface -- every keyed caller lookup()s
    // before mounting -- which is why this pin sits at the registry
    // level: keyed queued/echoed rows are the collision it must survive.
    expect(rm.lookup("claim", "k")).toBe(winner);
    expect(rm.lookup("claim", "k")!.host.textContent).toBe("second");
    // The winner keeps owning its own life: its drop clears the index.
    winner.unmount();
    expect(rm.lookup("claim", "k")).toBeUndefined();
    expect(container.children).toHaveLength(0);
  });
});

// ── The command-result row as a mount + the retry chip ────────────
// The chip lives INSIDE the errored command-result row's mount tree
// (rows/command-result-row.tsx): the imperative path appended it into
// whatever row happened to be the tail, and a foreign node inside a
// JSX-managed subtree is how positional diffs misplace siblings. The tail
// rule as a contract: one offer, only on the last row, only interactive +
// idle + addressable prompt above; a changed answer patches the slot
// without re-creating or moving the row; the click re-resolves its source
// at click time, never from a paint-time capture.

describe("command-result row: the retry-chip tail rule (slice 6a)", () => {
  function promptWithRetry(): Array<[string, string]> {
    const resends: Array<[string, string]> = [];
    setup({ onEditResend: (id, text) => resends.push([id, text]) });
    ml.setEditAffordances(true);
    return resends;
  }
  const chip = () => container.querySelector(".retry-resend") as HTMLElement | null;
  const errored = () => [...container.querySelectorAll(".message.command-result.run-error")];

  it("offers on the last errored row while idle: chrome, slot, and an unchanged resend", () => {
    const resends = promptWithRetry();
    ml.handleUserMessage({ content: "prompt c1", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "provider exploded", isRunError: true });
    const row = errored()[0]!;
    const btn = chip();
    expect(btn).not.toBeNull();
    // Inside the ROW, trailing the bubble -- the old appendChild slot.
    expect([...row.children].map((c) => c.className)).toEqual(["bubble", "retry-resend"]);
    expect(btn!.className).toBe("retry-resend");
    expect(btn!.textContent).toBe("Retry");
    expect(btn!.getAttribute("type")).toBe("button");
    expect(btn!.getAttribute("title")).toBe("Resend the prompt this turn failed on");
    expect(btn!.getAttribute("aria-label")).toBe("Resend this prompt");
    // The echo renders as text, unsanitized by design (text node safety).
    expect(row.querySelector(".content")!.textContent).toBe("provider exploded");
    btn!.click();
    expect(resends).toEqual([["c1", "prompt c1"]]);
  });

  it("retires when any row lands below the errored row, and the new tail never wears a chip", () => {
    promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    expect(chip()).not.toBeNull();
    const row = errored()[0]!;
    ml.handleCompacting({ message: "later" }); // the ONE tail append moves
    expect(chip()).toBeNull();
    const tail = container.children[container.children.length - 1]!;
    expect(tail.className).toBe("message compacting");
    expect(tail.querySelector(".retry-resend")).toBeNull();
    // The retired row keeps its structure: class + echo intact.
    expect(row.className).toBe("message command-result run-error");
    expect(row.querySelector(".content")!.textContent).toBe("boom");
  });

  it("with two errored rows only the last offers; a non-last errored row never wears one", () => {
    const resends = promptWithRetry();
    ml.handleUserMessage({ content: "prompt c1", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "first boom", isRunError: true });
    const first = errored()[0]!;
    expect(chip()).not.toBeNull();
    ml.handleCommandResult({ content: "second boom", isRunError: true });
    expect(errored()).toHaveLength(2);
    expect(container.querySelectorAll(".retry-resend")).toHaveLength(1);
    expect(first.querySelector(".retry-resend")).toBeNull(); // never was, again is not
    expect(errored()[1]!.contains(chip())).toBe(true);
    chip()!.click();
    expect(resends).toEqual([["c1", "prompt c1"]]); // the prompt above BOTH
  });

  it("never with setEditAffordances(false); a re-attested posture paints it again", () => {
    promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    expect(chip()).not.toBeNull();
    ml.setEditAffordances(false);
    expect(chip()).toBeNull();
    ml.setEditAffordances(true);
    expect(chip()).not.toBeNull();
  });

  it("never while working, and it arrives on the idle edge (the wire's real order)", () => {
    promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.noteWorking(true);
    ml.handleCommandResult({ content: "boom", isRunError: true });
    // Mid-run: the row is marked structurally, the offer waits.
    expect(errored()).toHaveLength(1);
    expect(chip()).toBeNull();
    ml.noteWorking(false);
    expect(chip()).not.toBeNull();
  });

  it("a false->true->false offer cycle patches the slot: the row is never re-created or moved", () => {
    promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    const row = errored()[0]!;
    const bubble = row.querySelector(".bubble")!;
    const content = row.querySelector(".content")!;
    const childrenBefore = [...container.children];
    const chip1 = chip();
    expect(chip1).not.toBeNull();
    ml.noteWorking(true); // offer off (and a live row lands below it)
    expect(chip()).toBeNull();
    ml.noteWorking(false); // offer back on the errored tail
    const chip2 = chip();
    expect(chip2).not.toBeNull();
    expect(chip2).not.toBe(chip1); // the slot patched (placeholder <-> button)
    // The row itself never moved and was never rebuilt: same host at the
    // same position in the container, same bubble, same text node owner.
    expect([...container.children]).toEqual(childrenBefore);
    expect(row.parentNode).toBe(container);
    expect(row.querySelector(".bubble")).toBe(bubble);
    expect(row.querySelector(".content")).toBe(content);
    expect(content.textContent).toBe("boom");
    expect(row.className).toBe("message command-result run-error");
    // Falsy-child placeholders ride INSIDE row trees, never the
    // container -- rows() and the tail rule must keep reading clean kids.
    expect(container.childNodes.length).toBe(container.children.length);
  });

  it("a retry click resolves the nearest prompt ABOVE the errored row at click time", () => {
    const resends = promptWithRetry();
    ml.handleUserMessage({ content: "first", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true }); // chip painted over c1
    expect(chip()).not.toBeNull();
    // Geometry moves BELOW the chip: the offer retires with the tail...
    ml.handleUserMessage({ content: "second", clientMessageId: "c2", queued: true });
    expect(chip()).toBeNull();
    // ...and the next errored tail resolves against the NEW geometry --
    // c2 ("second"), not the c1 an earlier paint cycle saw.
    ml.handleCommandResult({ content: "boom 2", isRunError: true });
    chip()!.click();
    expect(resends).toEqual([["c2", "second"]]);
  });

  it("the click re-reads the source row's id and text at click time, not at paint time", () => {
    const resends = promptWithRetry();
    ml.handleUserMessage({ content: "original", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    const btn = chip()!;
    const promptRow = container.querySelector<HTMLElement>(".message.user")!;
    // The restamp half of settleEdit, reached directly because settleEdit
    // itself cuts everything after the prompt row -- and the errored row
    // is the chip's host, so the public cut would take the chip down too.
    promptRow.setAttribute("data-client-message-id", "c9");
    // The text half goes through the row's SOURCE (the controller the module
    // table hands out -- the same door settleEdit speaks through): the row
    // renders markdown now, so writing the DOM's text would not be a rewrite
    // the chip could see.
    userPromptRowFor(promptRow)?.applyEdit("rewritten");
    btn.click(); // the handler re-derives source, id AND text, right now
    expect(resends).toEqual([["c9", "rewritten"]]);
  });

  it("clear() leaves no offer: late sweeps stay silent and a fresh errored row offers normally", () => {
    const resends = promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    expect(chip()).not.toBeNull();
    ml.clear();
    expect(container.querySelectorAll(".retry-resend")).toHaveLength(0);
    // Every sweep trigger with an empty container: nothing to offer, and
    // no dead controller to speak to (no warning, no resurrected row).
    ml.setEditAffordances(false);
    ml.setEditAffordances(true);
    ml.noteWorking(true);
    ml.noteWorking(false);
    expect(container.children).toHaveLength(0);
    expect(container.querySelectorAll(".retry-resend")).toHaveLength(0);
    // A fresh view after the clear offers as if it had never offered.
    ml.handleUserMessage({ content: "prompt c2", clientMessageId: "c2" });
    ml.handleCommandResult({ content: "again", isRunError: true });
    expect(chip()).not.toBeNull();
    chip()!.click();
    expect(resends).toEqual([["c2", "prompt c2"]]);
  });

  it("a settleEdit cut that drops the offering row leaves the sweep silent and chip-free", () => {
    promptWithRetry();
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    ml.handleCommandResult({ content: "boom", isRunError: true });
    expect(chip()).not.toBeNull();
    // The sweep's "retire the old holder" lands on a controller whose row
    // the cut already took down: dead rows ignore the word -- silently,
    // because cut paths do this routinely (no post-drop warning may fire).
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      expect(ml.settleEdit("c1", "edited", "c1b")).toBe(true);
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toHaveLength(0);
    expect(container.querySelectorAll(".retry-resend")).toHaveLength(0);
    // The tail is now the rewritten prompt row: no error, no offer.
    expect(errored()).toHaveLength(0);
  });
});

// ── The user prompt row as a mount ────────────────────────────────
// The prompt row lives in ONE mount tree (rows/user-prompt.tsx): the fold,
// the queued settle, the pencil, the inline editor and the (edited)
// marker are controller STATE, rendered by the diff -- message-list writes
// nothing into a mounted row's internals. Four shapes hold:
//   1. the echo settles the queued row IN PLACE -- registry "last wins"
//      is index hygiene, not screen reconciliation,
//   2. the editor is an UNCONTROLLED textarea: a row re-render never
//      overwrites what the human typed,
//   3. removeRow reaches NESTED mounts: a cut user row tears down the
//      image-strip mount inside it, and a late fetch lands nowhere,
//   4. placeholders ride inside row hosts, never the container.

describe("user prompt row as a mount (slice 6b)", () => {
  const longPrompt = "TASK header\nb\nc\nd\ne\nthe tail needle";

  it("the echo settles the queued row IN PLACE: one row for the id, original position, settled content", () => {
    setup();
    ml.handleUserMessage({ content: "queued prompt", clientMessageId: "q1", queued: true });
    ml.handleUserMessage({ content: "later row", clientMessageId: "c2" });
    const queuedRow = container.children[0] as HTMLElement;
    expect(queuedRow.className).toBe("message user queued");
    expect(queuedRow.querySelector(".queued-note")?.textContent).toBe("Queued for reconnect.");

    // The echo: settle, never a re-mount. A naive re-mount would leave the
    // queued tree attached next to the echoed one -- the screen showing two
    // rows while the registry answers one.
    ml.handleUserMessage({ content: "queued prompt", clientMessageId: "q1" });
    const matches = [...container.querySelectorAll('[data-client-message-id="q1"]')];
    expect(matches).toHaveLength(1);
    expect(matches[0]).toBe(queuedRow); // same node, original position
    expect(container.children[0]).toBe(queuedRow); // not bumped to the tail
    expect(queuedRow.classList.contains("queued")).toBe(false);
    expect(queuedRow.querySelector(".queued-note")).toBeNull();
    expect(queuedRow.querySelector(".content")!.textContent).toBe("queued prompt");
    expect(container.children).toHaveLength(2);
    // The note slot's placeholder comment lives INSIDE the row host.
    expect(container.childNodes.length).toBe(container.children.length);
    // A repeat echo still drops on echoedIds (no churn, no second row).
    ml.handleUserMessage({ content: "queued prompt", clientMessageId: "q1" });
    expect(container.children).toHaveLength(2);
  });

  it("the editor chrome matches the imperative row: .editing host class, hidden content, bubble/pencil/form order", () => {
    setup({ onEditResend: () => {} });
    ml.setEditAffordances(true);
    ml.handleUserMessage({ content: "p", clientMessageId: "c1" });
    const row = container.querySelector(".message.user") as HTMLElement;
    expect([...row.children].map((c) => c.className)).toEqual(["bubble", "edit-resend"]);
    (row.querySelector(".edit-resend") as HTMLElement).click();
    expect(row.classList.contains("editing")).toBe(true);
    expect(row.querySelector(".content")!.getAttribute("hidden")).toBe("");
    // Same child order the imperative builder produced (pencil at creation,
    // form appended after it).
    expect([...row.children].map((c) => c.className)).toEqual(["bubble", "edit-resend", "edit-form"]);
    const area = row.querySelector(".edit-input")!;
    expect(area.tagName.toLowerCase()).toBe("textarea");
    expect((row.querySelector(".edit-save") as HTMLElement).textContent).toBe("Resend");
    expect((row.querySelector(".edit-cancel") as HTMLElement).textContent).toBe("Cancel");
    (row.querySelector(".edit-cancel") as HTMLElement).click();
    expect(row.classList.contains("editing")).toBe(false);
    expect(row.querySelector(".edit-form")).toBeNull();
    expect(row.querySelector(".content")!.hasAttribute("hidden")).toBe(false);
    expect(row.querySelector(".content")!.textContent).toBe("p");
    expect(container.childNodes.length).toBe(container.children.length);
  });

  it("the editor is UNCONTROLLED: an unrelated row re-render never overwrites typed text", () => {
    setup({ onEditResend: () => {} });
    ml.setEditAffordances(true);
    ml.handleUserMessage({ content: longPrompt, clientMessageId: "c1" });
    const row = container.querySelector(".message.user") as HTMLElement;
    (row.querySelector(".edit-resend") as HTMLElement).click();
    const area = row.querySelector(".edit-input") as unknown as { value: string };
    expect(area.value).toBe(longPrompt); // prefilled ONCE, when the form entered
    area.value = "typed by a human, not by state";

    // The trap this pin exists for: any later re-render of this row (a fold
    // toggle -- or an echo settle / posture flip) runs the diff over the
    // textarea. With a `value` prop the typed text would be overwritten by
    // the row's captured content; with no value prop the node is untouched.
    (row.querySelector(".user-fold-toggle") as HTMLElement).click(); // opens the fold (row re-render)
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(false);
    expect(row.querySelector(".edit-input") as unknown as { value: string }).toBe(area); // same node, not rebuilt
    expect(area.value).toBe("typed by a human, not by state");
    (row.querySelector(".user-fold-toggle") as HTMLElement).click(); // closes it (another re-render)
    expect(row.querySelector(".content")!.classList.contains("prompt-folded")).toBe(true);
    expect(area.value).toBe("typed by a human, not by state");
    // revealMatch also speaks to this row (expand-on-hit no-ops while it is
    // open, then the flash): still no overwrite.
    ml.revealMatch("tail");
    expect(area.value).toBe("typed by a human, not by state");
    // Submit hands over the HUMAN's text with the row's live id, then the
    // form closes.
    (row.querySelector(".edit-save") as HTMLElement).click();
    expect(row.querySelector(".edit-form")).toBeNull();
    expect(row.classList.contains("editing")).toBe(false);
  });

  it("settleEdit rewrites through the controller: text, re-derived fold, (edited) marker, and a submit that reads the re-stamped id", () => {
    const resends: Array<[string, string]> = [];
    setup({ onEditResend: (id, text) => resends.push([id, text]) });
    ml.setEditAffordances(true);
    ml.handleUserMessage({ content: "short", clientMessageId: "c1" });
    ml.handleUserMessage({ content: "dropped row", clientMessageId: "c2" });
    expect(ml.settleEdit("c1", `${longPrompt}\nextra long now`, "c1-fresh")).toBe(true);
    const row = container.children[0] as HTMLElement;
    expect(container.children).toHaveLength(1);
    const content = row.querySelector(".content")!;
    // Markdown folds the source's soft breaks; the words are the pin.
    expect(content.textContent).toBe("TASK header b c d e the tail needle extra long now");
    // The clamp re-derives; the toggle NEVER appears on a row created short
    // (the imperative builder only ever created it at row build time).
    expect(content.classList.contains("prompt-folded")).toBe(true);
    expect(row.querySelector(".user-fold-toggle")).toBeNull();
    expect(row.querySelector(".edited-marker")?.textContent).toBe("(edited)");
    expect(row.getAttribute("data-client-message-id")).toBe("c1-fresh");
    // The echo for the fresh id settles THIS row (claimed in echoedIds):
    // no second row appears.
    ml.handleUserMessage({ content: `${longPrompt}\nextra long now`, clientMessageId: "c1-fresh" });
    expect(container.children).toHaveLength(1);
    expect(container.querySelector('[data-client-message-id="c1-fresh"]')).toBe(row);
    // The editor prefills the EDITED text and submits against the re-stamped
    // dataset id (read at submit time, the click-time doctrine).
    (row.querySelector(".edit-resend") as HTMLElement).click();
    const area = row.querySelector(".edit-input") as unknown as { value: string };
    expect(area.value).toBe(`${longPrompt}\nextra long now`);
    area.value = "resend me";
    (row.querySelector(".edit-save") as HTMLElement).click();
    expect(resends).toEqual([["c1-fresh", "resend me"]]);
  });

  it("settleEdit spends a cut queued row's settle slot (queuedRows pruned on the cut path)", () => {
    setup();
    ml.handleUserMessage({ content: "anchor", clientMessageId: "c1" });
    ml.handleUserMessage({ content: "queued below", clientMessageId: "q1", queued: true });
    expect(ml.settleEdit("c1", "anchor edited", "c1b")).toBe(true);
    // The queued row was cut with the tail; its echo must not resurrect a
    // second row (echoedIds carries the spend, exactly like HEAD).
    ml.handleUserMessage({ content: "queued below", clientMessageId: "q1" });
    expect(container.querySelectorAll(".message.user")).toHaveLength(1);
    expect(container.querySelector('[data-client-message-id="q1"]')).toBeNull();
  });

  it("a late image fetch after a settleEdit cut is inert: the strip mount died with the row", async () => {
    const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    let resolveFetch!: (img: UiImage) => void;
    setup({
      onFetchImage: () => new Promise<UiImage>((res) => { resolveFetch = res; }),
      onEditResend: () => {},
    });
    ml.setEditAffordances(true);
    ml.handleUserMessage({ content: "anchor", clientMessageId: "c1" });
    ml.handleUserMessage({
      content: "has a picture",
      clientMessageId: "c2",
      images: [{ mimeType: "image/png", omitted: true, bytes: 2048, entryIndex: 4, imageIndex: 0 }],
    });
    expect(container.querySelectorAll(".image-stub")).toHaveLength(1);
    // Capture the strip host BEFORE the cut: the ROW TREE renders it, so
    // the cut detaches it and it is unreachable from the live list. It is
    // also the drop indicator -- an orphan that keeps PAINTING proves the
    // strip's mount survived the cut (defect shape: the sweep ran AFTER
    // the outer drop emptied the subtree and never saw this host). "Zero
    // warnings + no visible img" cannot tell "the strip died" from "the
    // strip silently repaints an orphan"; THIS can.
    const cutRow = container.querySelectorAll(".message.user")[1] as HTMLElement;
    const orphanStrip = cutRow.querySelector(".message-images") as HTMLElement;
    expect(orphanStrip.querySelector("img")).toBeNull();
    expect(ml.settleEdit("c1", "anchor edited", "c1b")).toBe(true);
    // The cut host is gone AND its nested strip mount is dropped.
    expect(container.querySelectorAll(".message.user")).toHaveLength(1);
    expect(container.querySelector(".image-stub")).toBeNull();
    resolveFetch({ mimeType: "image/png", data: "QUJD" });
    await flush(); // let the settle run before judging the orphan
    await flush(); // belt: one more turn in case the settle chains
    // THE drop indicator: the settle landed nowhere. A live strip handle
    // would have patched its stub slot into an <img> inside the detached
    // `.message-images` (invisible, no warning); a dropped handle runs
    // its teardown, and the strip's own late-settle gate drops the
    // outcome before it renders.
    expect(orphanStrip.querySelector("img")).toBeNull();
    expect(orphanStrip.querySelectorAll(".image-stub")).toHaveLength(0);
    // And NOTHING resurrects in the live list.
    expect(container.querySelector("img")).toBeNull();
    expect(container.childNodes.length).toBe(container.children.length);
  });

  it("removeRow tears down nested mounts RENDERED BY the cut row's own tree (registry level)", () => {
    const rm = createRowMounts((el) => container.appendChild(el));
    // The production shape (rows/user-prompt.tsx): the nested host is a
    // div the OUTER row's tree renders, so dropping the outer mount takes
    // it down with the subtree. Appending it from OUTSIDE (the old pin's
    // shape) leaves it in `el` after the drop where the sweep could still
    // find it -- that shape cannot exhibit the bug. The ref must KEEP the
    // element: teardown re-fires it with null, and the drop indicator
    // needs the (now orphaned) host in hand.
    let nestedEl: HTMLElement | null = null;
    const row = rm.mountRow({
      className: "row-outer",
      node: createNode("div", {
        className: "nested-host",
        ref: (el: DomNode | null) => {
          if (el !== null) nestedEl = el as unknown as HTMLElement;
        },
      }),
    });
    const nested = rm.mountInto(nestedEl!, "nested body");
    let nestedTore = 0;
    let outerTore = 0;
    row.setTeardown(() => { outerTore++; });
    nested.setTeardown(() => { nestedTore++; });
    rm.removeRow(row.host);
    expect(outerTore).toBe(1);
    expect(nestedTore).toBe(1); // the PRE-DROP sweep reached it
    expect(container.children).toHaveLength(0);
    // The drop indicator, registry level: the nested handle is DEAD. A
    // late render warns once and paints nothing -- the assertion that
    // separates "torn down" from "silently alive".
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      nested.render("resurrect?");
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[row-mount]");
    expect(nestedEl!.childNodes).toHaveLength(0); // nothing painted into the orphan host
    expect(container.children).toHaveLength(0);
  });
});

// ── The user prompt rides the markdown pipeline ────────────────────
// The user lane carries MODEL-authored text too (a drained steer re-enters
// the worker's stream as its USER_MESSAGE event -- subagent completion
// notices), so it renders through the same engine the assistant lane uses.
// The engine is the sanitizer, not a trust boundary: every text node rides
// escapeHtml(spoofSafe(x)), hrefs/src pass an allow-listed scheme gate, and
// there is no raw-HTML node type. Sharing it weakens no gate; it ADDS the
// spoof neutralization a bare JSX text child never had.

describe("user prompt markdown (the steer lane renders)", () => {
  it("a user prompt with markdown renders through the pipeline", () => {
    setup();
    ml.handleUserMessage({ content: "## Task done\n\n**bold** and `code`\n\n- one\n- two" });
    const content = container.querySelector(".message.user .content")!;
    expect(content.querySelector("h2")?.textContent).toBe("Task done");
    expect(content.querySelector("strong")?.textContent).toBe("bold");
    expect(content.querySelector("code.inline-code")?.textContent).toBe("code");
    expect([...content.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two"]);
    // The md class the engine's stylesheet keys on, so the bubble's blocks
    // are styled the way an assistant's are.
    expect(content.classList.contains("md-content")).toBe(true);
  });

  it("a row re-render does not touch the engine's nodes: the md host is childless to the diff", () => {
    setup();
    const lines = ["# Head", "", "a\nb\nc\nd\ne", "", "the tail"];
    ml.handleUserMessage({ content: lines.join("\n"), clientMessageId: "c1" });
    const content = container.querySelector(".message.user .content")!;
    const painted = [...content.children];
    expect(painted.length).toBeGreaterThan(1);
    // The clamp re-render (and the queued settle's) diff over this host: a
    // host WITH child slots would reconcile the engine's nodes away.
    (container.querySelector(".user-fold-toggle") as HTMLElement).click();
    expect(content.classList.contains("prompt-folded")).toBe(false);
    const after = [...content.children];
    expect(after).toHaveLength(painted.length);
    // Identity, not equality: the engine's nodes must be the SAME nodes.
    painted.forEach((el, i) => expect(after[i]).toBe(el));
    expect(content.querySelector("h1")?.textContent).toBe("Head");
  });

  it("the security posture holds: no raw markup, no script-capable href, no injected element", () => {
    setup();
    ml.handleUserMessage({
      content: "<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1))\n\n![i](javascript:alert(1))",
    });
    const content = container.querySelector(".message.user .content")!;
    expect(content.querySelector("script")).toBeNull();
    expect(content.querySelector("img")).toBeNull();
    expect(content.querySelectorAll("a")).toHaveLength(0);
    expect(content.querySelector("[onerror]")).toBeNull();
    // Pinned exactly, per the judge's read of the fixture: the <script> line
    // DISPLAYS escaped as text (the assertion below); an unsafe-scheme link
    // renders as its TEXT with no anchor (the zero-anchor check above); an
    // unsafe-scheme image is DROPPED by the sanitizer -- a known markdown
    // fidelity trade the owner accepted, not a display the bytes survive.
    expect(content.textContent).toContain("<script>alert(1)</script>");
    expect(container.innerHTML).not.toContain("<script>alert");
  });

  it("the posture is STRICTER than the old text child: bidi spoofing is neutralized", () => {
    setup();
    // The trojan-source class the attachment summaries already neutralize.
    ml.handleUserMessage({ content: "review report\u202Egpj.exe now" });
    const content = container.querySelector(".message.user .content")!;
    expect(content.textContent).toContain("[U+202E]");
  });

  it("the row's SOURCE stays the source of truth: a settled edit repaints, and the retry chip resends the raw prompt", () => {
    const resends: Array<[string, string]> = [];
    setup({ onEditResend: (id, text) => resends.push([id, text]) });
    ml.setEditAffordances(true);
    ml.handleUserMessage({ content: "**bold**\nsecond line", clientMessageId: "c1" });
    const content = container.querySelector(".message.user .content")!;
    expect(content.querySelector("strong")?.textContent).toBe("bold");

    // The renderer must not become the store: the retry chip re-derives the
    // prompt it resends from the row's SOURCE, not from the rendered text
    // (which has lost the markdown syntax and the line breaks).
    ml.handleCommandResult({ content: "provider exploded", isRunError: true });
    (container.querySelector(".retry-resend") as HTMLElement).click();
    expect(resends).toEqual([["c1", "**bold**\nsecond line"]]);

    // The editor prefills the SOURCE too.
    (container.querySelector(".edit-resend") as HTMLElement).click();
    expect((container.querySelector(".edit-input") as unknown as { value: string }).value).toBe(
      "**bold**\nsecond line",
    );
    (container.querySelector(".edit-cancel") as HTMLElement).click();

    // A settled edit repaints the row through the engine.
    expect(ml.settleEdit("c1", "## New\n\n*it*", "c1b")).toBe(true);
    const after = container.querySelector(".message.user .content")!;
    expect(after.querySelector("h2")?.textContent).toBe("New");
    expect(after.querySelector("em")?.textContent).toBe("it");
  });
});

describe("assistant row shell (slice 8: mounted shell, untouched md engine)", () => {
  // The row is a mount (host chrome + a CLASSLESS wrapper + the engine's
  // md host as a childless div); the markdown engine (updateMdDom driving
  // md-tail.tsx / renderFileLinkedMd / data-block-index / kickFences) keeps
  // writing into that div -- the ROW diff has no slots there. Pins: the
  // engine's ownership split mid-stream (stamped prefix + .md-tail JSX
  // suffix), node identity across growth frames, canonical engine bytes at
  // the finalize flush, mount-level drops on the reset/cut paths.
  it("the streaming shell is host > div > div.content.md-content, engine blocks under it", () => {
    ml.handleStreamingChunk({ content: "first paragraph\n\nsecond tail" });
    const row = container.querySelector(".message.assistant.streaming") as HTMLElement;
    // Host carries the classes; the wrapper is classless BY DESIGN
    // (styles.css: assistant messages render unadorned, no .bubble).
    expect(row.children).toHaveLength(1);
    const wrapper = row.children[0] as HTMLElement;
    expect(wrapper.className).toBe("");
    expect(wrapper.children).toHaveLength(1);
    const md = wrapper.children[0] as HTMLElement;
    expect(md.className).toBe("content md-content");
    // CHILDLESS means NO stray JSX child of the HOST -- caught HERE, not
    // downstream through whichever exact-text pin happens to read the
    // residue. Mid-stream the host's one JSX-bearing child is the ENGINE's
    // own tail mount (md-tail.tsx appends the .md-tail wrapper; the row
    // diff still has no slots in this div). The literal `childNodes ===
    // children` cannot apply mid-stream anyway: the engine's blessed join
    // whitespace ("\n" from the block-join innerHTML) sits BETWEEN painted
    // blocks. Head and tail pin the seam:
    expect(md.firstChild).toBe(md.children[0] ?? null);
    // (the fake DOM has no `lastChild` getter; index childNodes directly)
    expect(md.childNodes[md.childNodes.length - 1]).toBe(md.children[md.children.length - 1]);
    // The streamed blocks live INSIDE the tail wrapper and wear NO indices
    // -- data-block-index is engine-ownership's mark and the removal loop's
    // address space; mount nodes must never answer it.
    const tail = md.querySelector(".md-tail") as HTMLElement;
    expect(tail).toBeTruthy();
    expect([...tail.children].map((el) => el.tagName)).toEqual(["P", "P"]);
    expect(tail.querySelector("[data-block-index]")).toBeNull();
    // The finalize flush canonicalizes: committed hosts wear engine-owned,
    // stamped blocks and NO wrapper (styles.css reads .md-content's kids).
    ml.finalizeAssistant({ ts: Date.parse("2026-11-20T09:00:00.000Z") });
    expect(md.querySelector(".md-tail")).toBeNull();
    expect([...md.children].map((el) => (el as HTMLElement).dataset.blockIndex)).toEqual(["0", "1"]);
    ml.handleAssistantMessage({ content: "committed body", ts: Date.parse("2026-11-20T09:01:00.000Z") });
    const done = container.querySelectorAll(".message.assistant")[1] as HTMLElement;
    expect(done.classList.contains("streaming")).toBe(false);
    expect(done.children[0]!.className).toBe("");
    expect(done.children[0]!.children[0]!.className).toBe("content md-content");
    // Direct childless equality on the committed host: the engine's
    // single-block paint leaves zero non-element children. (The stray-JSX-
    // child catcher is the head check above -- updateMdDom only appends,
    // so a grafted JSX child rides at index 0 of a streaming host; the
    // committed route re-paints through innerHTML and would swallow one.)
    const doneMd = done.children[0]!.children[0]!;
    expect(doneMd.childNodes.length).toBe(doneMd.children.length);
    expect(done.querySelector(".content.md-content")!.textContent).toContain("committed body");
  });

  it("finalize commits the streamed tail as engine-canonical nodes (identity is a mid-stream property)", () => {
    ml.handleStreamingChunk({ content: "first paragraph" });
    const row = container.querySelector(".message.assistant.streaming") as HTMLElement;
    const md = row.querySelector(".content.md-content")!;
    const p = (md.querySelector(".md-tail") as HTMLElement).children[0] as HTMLElement;
    expect(p.tagName).toBe("P");
    ml.handleStreamingChunk({ content: " still growing" });
    // Mid-stream the keyed tail patch keeps the element: the same node,
    // text written into it, never re-parsed. THIS is where the streamed-
    // block identity lives: a growth frame does not rebuild blocks.
    expect((md.querySelector(".md-tail") as HTMLElement).children[0]).toBe(p);
    ml.finalizeAssistant({ ts: Date.parse("2026-11-20T09:00:00.000Z") });
    expect(row.classList.contains("streaming")).toBe(false);
    expect(row.classList.contains("assistant")).toBe(true);
    // The commit CANONICALIZES: the flush lands the block as an engine-owned
    // stamped node (a deliberate one-time rebuild at the commit boundary),
    // and no .md-tail wrapper survives into a committed row.
    const after = [...md.children] as HTMLElement[];
    expect(after).toHaveLength(1);
    expect(after[0]!.tagName).toBe("P");
    expect(after[0]!.dataset.blockIndex).toBe("0");
    expect(after[0]!.textContent).toBe("first paragraph still growing");
    expect(md.querySelector(".md-tail")).toBeNull();
    // The stream re-arms into a NEW row while the committed one stays put:
    // the toggle is a class write, not a rebuild.
    ml.handleStreamingChunk({ content: "next round" });
    expect(container.querySelectorAll(".message.assistant.streaming")).toHaveLength(1);
    const rows = container.querySelectorAll(".message.assistant");
    expect(rows[rows.length - 1]).not.toBe(row);
    expect(md.children[0]).toBe(after[0]);
  });

  it("handleStreamReset takes the row down as a mount: tree down, host emptied, orphan frozen, later chunk builds a FRESH row", () => {
    ml.handleStreamingChunk({ content: "half a sentence, " });
    ml.handleStreamingChunk({ content: "still streaming" });
    const row = container.querySelector(".message.assistant") as HTMLElement;
    const md = row.querySelector(".content.md-content")!;
    const block0 = md.children[0];
    expect(block0).toBeTruthy();
    ml.handleStreamReset();
    // The row is OUT of the transcript...
    expect(container.querySelector(".message.assistant")).toBeNull();
    // ...and it died AS A MOUNT: the drop takes the tree down through the
    // host, so the detached host arrives EMPTY; a raw `host.remove()` --
    // the shape this separates -- would leave the wrapper subtree attached
    // inside the orphan with the mount still registered behind it.
    expect(row.childNodes).toHaveLength(0);
    // ...a second reset shrugs (idempotent drop, no throw, no residue)...
    expect(() => ml.handleStreamReset()).not.toThrow();
    expect(container.children).toHaveLength(0);
    // A later chunk must NOT resurrect the dropped row: it streams into a
    // fresh host, and the engine's orphan nodes stay frozen (a live mount
    // behind the removal could still be spoken to -- the drop indicator).
    ml.handleStreamingChunk({ content: "retry text" });
    const fresh = container.querySelector(".message.assistant") as HTMLElement;
    expect(fresh).not.toBe(row);
    expect(fresh.textContent).toContain("retry text");
    expect(md.children[0]).toBe(block0); // nothing repainted into the orphan
    expect(row.childNodes).toHaveLength(0);
    expect(container.querySelectorAll(".message.assistant")).toHaveLength(1);
  });

  it("finalizeAssistant drops the EMPTY row as a mount too: the orphan arrives EMPTY, a later chunk builds a FRESH row", () => {
    // The THIRD unmount site (finalizeAssistant's !hasContent branch, the
    // tool-only/whitespace turn), pinned like the reset above because the
    // raw host.remove() shape -- HEAD's shape -- once left the ENTIRE
    // suite green. The signature is observable, just never asserted HERE:
    // the mount drop hands back an orphan with childNodes 0; the raw
    // remove strands the whole wrapper subtree (childNodes 1) with the
    // streamed bytes inside it and leaves the mount registered behind.
    ml.handleStreamingChunk({ content: "   " });
    ml.handleStreamingChunk({ content: " \n " });
    const row = container.querySelector(".message.assistant") as HTMLElement;
    expect(row).toBeTruthy(); // whitespace still mounts the shell; only finalize calls it empty
    ml.finalizeAssistant({ ts: Date.parse("2026-11-20T09:00:00.000Z") });
    // No committed row and no text-less bar (no usage frame arrived, so
    // usageAwaitingBar is false): the container must be pristine.
    expect(container.querySelector(".message.assistant")).toBeNull();
    expect(container.children).toHaveLength(0);
    // DIED AS A MOUNT: the tree came down through the host before it left
    // the container, so the detached host arrives EMPTY and carries no
    // streamed bytes (a raw remove leaves childNodes 1).
    expect(row.childNodes).toHaveLength(0);
    expect(row.textContent).toBe("");
    // A second finalize shrugs (handle already nulled), and the lane stays
    // clean: the next chunk streams into a FRESH row, never the orphan.
    expect(() => ml.finalizeAssistant()).not.toThrow();
    ml.handleStreamingChunk({ content: "words that count" });
    const fresh = container.querySelector(".message.assistant") as HTMLElement;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(row);
    expect(fresh.textContent).toContain("words that count");
    expect(row.childNodes).toHaveLength(0); // nothing repainted into the orphan
  });

  it("a settleEdit cut of a streaming tail drops the row once, silently: cut unmount + reset shrug", () => {
    ml.handleUserMessage({ content: "anchor", clientMessageId: "c1" });
    ml.handleStreamingChunk({ content: "half an answer" });
    const row = container.querySelector(".message.assistant") as HTMLElement;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      expect(ml.settleEdit("c1", "anchor edited", "c1b")).toBe(true);
      // Snapshot INSIDE the try (bun's mockRestore clears the call log).
      lines = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    // The cut unmounted the row; handleStreamReset's follow-up unmount hit
    // the dropped-handle guard. Zero warnings proves the drop ran through
    // the registry exactly once.
    expect(lines).toEqual([]);
    expect(container.querySelector(".message.assistant")).toBeNull();
    expect(row.childNodes).toHaveLength(0); // the cut dropped it as a mount too
    // The stream lane is clean for the retry: the next chunk builds fresh.
    ml.handleStreamingChunk({ content: "retry" });
    const rows = container.querySelectorAll(".message.assistant");
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toBe(row);
    expect(rows[0]!.classList.contains("streaming")).toBe(true);
    expect(rows[0]!.textContent).toContain("retry");
  });

  it("the assistant-row controller exposes NO render member: the no re-render surface claim, pinned at the API level", () => {
    // "No code path re-renders a live assistant row" is DOM-invisible; the
    // CONTROLLER SHAPE can attest it: add a render entry point to
    // mountAssistantRow's return and this goes red. The tripwire matters:
    // immunity to ref churn is structural only while no render exists to
    // fire the patch. Asserted against the module factory with the real
    // registry because the row object is never reachable through the
    // manager's public surface; a type-only check would not catch a
    // render added as an untyped extra member.
    const rm = createRowMounts((el) => container.appendChild(el));
    const row = mountAssistantRow(rm, true);
    expect(row.host.classList.contains("assistant")).toBe(true);
    expect(row.host.classList.contains("streaming")).toBe(true);
    expect(row.mdHost.className).toBe("content md-content"); // a live controller, not an empty shell
    expect((row as any).render).toBeUndefined();
    row.unmount();
    expect(container.children).toHaveLength(0); // the drop is the mount's own
  });
});
