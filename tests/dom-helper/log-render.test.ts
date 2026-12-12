/// <reference lib="dom.iterable" />
// Contract pins for webui/ui/chat/log-render.ts: the ?debug=1 instrumentation
// tap (dbg, dbgTree, updateMdDom's debug branch), the lazy fence repaint
// (kickFences -> landing -> rerenderMdTree), and the defensive guards around
// them. The suite reaches this module through message-list (which is why its
// cold-log helpers stay covered); this file pins the render module's own
// boundary behavior directly.
//
// Two seams, both established house idioms -- no mock.module:
//
//  - DEBUG is a module-level const evaluated once at import, so the tap is
//    pinned through a second module instance evaluated under
//    location.search "?debug" -- the ?query import idiom md-fences.test.ts
//    uses for the syntax registry. The shared (DEBUG=false) instance pins
//    the silent production posture next to it; window.location is restored
//    before the import settles either way.
//
//  - The fence landing is driven through kickLangs' CALL boundary. The base
//    registry is fully loaded under the test preload (syntax-load.ts's own
//    test-seam note: it "can never answer unloaded"), so the browser's
//    chunk-arrival trigger cannot fire in-process. The spy captures the REAL
//    repaint callback kickFences hands the kick; the test fires it, and every
//    actor downstream -- the callback itself, the tree, the DOM, the MdTail
//    -- is real. Only the network arrival is synthesized, the same way
//    md-fences.test.ts synthesizes it through the reg seam's hang/fire.

import { describe, it, expect, spyOn, beforeAll } from "bun:test";
import * as syntaxLoad from "@extensions/webui/ui/syntax-load.ts";
import {
  DEBUG,
  dbg,
  kickFences,
  mdTrees,
  updateMdDom,
} from "@extensions/webui/ui/chat/log-render.ts";
import { mdTailFor } from "@extensions/webui/ui/chat/md-tail.tsx";
import { parseMarkdown } from "@utils/md-parser.ts";

type LogRenderModule = typeof import("@extensions/webui/ui/chat/log-render.ts");

const DEBUG_TAP: string = "@extensions/webui/ui/chat/log-render.ts?log-render-debug";
let tap: LogRenderModule;

beforeAll(async () => {
  const win = globalThis.window as unknown as { location: { search: string } };
  const saved = win.location.search;
  win.location.search = "?debug";
  try {
    tap = (await import(DEBUG_TAP)) as LogRenderModule;
  } finally {
    win.location.search = saved;
  }
});

// A three-block document exercising every dbgTree branch: heading (the
// bare-type line), paragraph (the text-only filter over bold children, 40-char
// truncation), fence (30-char truncation, newlines as literal \n).
const TAP_FIXTURE_MD = [
  "# Title",
  "",
  "**bold** and **more** plain tail text that runs well past forty characters for the truncation pin",
  "",
  "```rust",
  "fn main() {",
  '    println!("hello");',
  "}",
  "```",
  "",
].join("\n");

/** Drive kickFences with the kick's call boundary captured: the words it was
 *  handed and its REAL repaint callback, out of kickLangs' reach. The capture
 *  swallows rather than forwards -- the base registry is fully loaded under
 *  the preload, so the real kick would find nothing to fetch and never fire;
 *  md-fences.test.ts pins the real kick body through the reg seam. */
function captureKick(fn: () => void): { words: Array<string | undefined>; onLanded: () => void } {
  let words: Array<string | undefined> | undefined;
  let onLanded: (() => void) | undefined;
  const spy = spyOn(syntaxLoad, "kickLangs");
  spy.mockImplementation((wordsArg, onLandedArg) => {
    words = [...wordsArg];
    onLanded = onLandedArg;
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  if (words === undefined || onLanded === undefined) throw new Error("kickLangs was never called");
  return { words, onLanded };
}

describe("?debug=1 instrumentation tap", () => {
  it("the tap instance reads DEBUG from location.search; the shared instance stays off", () => {
    expect(tap.DEBUG).toBe(true);
    expect(DEBUG).toBe(false);
  });

  it("dbg taps label and data behind a per-instance sequence", () => {
    const spy = spyOn(console, "log");
    try {
      tap.dbg("kick", { a: 1 });
      tap.dbg("land", { b: 2 });
      // Assertions ride INSIDE the spy's life: mockRestore resets the
      // recorded calls along with the implementation.
      expect(spy.mock.calls).toHaveLength(2);
      expect(spy.mock.calls[0]![0]).toBe("[streaming #0] kick");
      expect(spy.mock.calls[0]![1]).toEqual({ a: 1 });
      expect(spy.mock.calls[1]![0]).toBe("[streaming #1] land");
      expect(spy.mock.calls[1]![1]).toEqual({ b: 2 });
    } finally {
      spy.mockRestore();
    }
  });

  it("updateMdDom taps the feed frame and the block-tree summary, and still paints", () => {
    const tree = parseMarkdown(TAP_FIXTURE_MD);
    const div = document.createElement("div") as HTMLDivElement;
    const ref = { count: 0 };
    const spy = spyOn(console, "log");
    try {
      tap.updateMdDom(div, { tree, stableFrom: 0 }, ref);
      const calls = spy.mock.calls;
      const feedCall = calls.find((c) => String(c[0]).endsWith("] updateMdDom"));
      expect(feedCall).toBeDefined();
      expect(feedCall?.[1]).toEqual({ stableFrom: 0, prevLiveCount: 0, totalBlocks: 3 });
      const treeLine = calls.map((c) => String(c[0])).find((l) => l.includes("updateMdDom tree"));
      expect(treeLine).toMatch(/^\[streaming #\d+\]/);
      // The summary: heading bare, paragraph text-children only (bold filtered
      // out) truncated at 40, fence content truncated at 30 with literal \n.
      expect(
        treeLine!.endsWith(
          `updateMdDom tree  blocks=3  [0] heading | [1] paragraph( and   plain tail text that runs well pa) | [2] code_block(fn main() {\\n    println!("hell)`,
        ),
      ).toBe(true);
      // The debug branch leaves the real paint alone: engine-stamped rows.
      expect(ref.count).toBe(3);
      expect([...div.children].map((el) => (el as HTMLElement).dataset.blockIndex)).toEqual(["0", "1", "2"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("without ?debug the tap is silent: dbg and the feed frame log nothing", () => {
    const spy = spyOn(console, "log");
    try {
      dbg("silent", { a: 1 });
      updateMdDom(
        document.createElement("div") as HTMLDivElement,
        { tree: parseMarkdown("# Title\n"), stableFrom: 0 },
        { count: 0 },
      );
      expect(spy.mock.calls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("lazy fence repaint (the kickFences landing)", () => {
  it("kickFences remembers the tree and hands the kick the doc's fence langs", () => {
    const tree = parseMarkdown("```zig\nconst a = 1;\n```\n\nprose\n\n```rust\nfn main() {}\n```\n");
    const div = document.createElement("div");
    const kick = captureKick(() => kickFences(tree, div));
    expect(kick.words).toEqual(["zig", "rust"]);
    expect(mdTrees.get(div)).toBe(tree);
    expect(typeof kick.onLanded).toBe("function");
  });

  it("the landing repaints from the NEWEST tree, re-stamps every block, resets the tail", () => {
    const div = document.createElement("div");
    div.innerHTML = "<p>stale pre-paint content</p>";
    const v1 = parseMarkdown("# First title\n");
    const v2 = parseMarkdown("## Second title\n\nsecond body\n");
    captureKick(() => kickFences(v1, div));
    const kick = captureKick(() => kickFences(v2, div));
    // The landing arrives (the browser's chunk fetch is what fires this in
    // production): the div re-renders once from the tree mdTrees remembers --
    // v2, not the v1 the earlier kick carried.
    kick.onLanded();
    expect([...div.children].map((el) => (el as HTMLElement).dataset.blockIndex)).toEqual(["0", "1"]);
    expect(div.textContent).toContain("Second title");
    expect(div.textContent).toContain("second body");
    expect(div.textContent).not.toContain("First title");
    expect(div.innerHTML).not.toContain("stale");
    // The tail is marked fully engine-owned: the wipe stranded its mount.
    expect(mdTailFor(div).liveCount).toBe(2);
  });

  it("a landing for a div whose tree was forgotten changes nothing (defensive guard)", () => {
    const div = document.createElement("div");
    div.innerHTML = "<p>stale</p>";
    const kick = captureKick(() => kickFences(parseMarkdown("# Title\n"), div));
    mdTrees.delete(div); // the public side-channel forgetting the div
    kick.onLanded();
    expect(div.innerHTML).toBe("<p>stale</p>");
    expect(mdTailFor(div).liveCount).toBe(0);
  });

  it("an empty tree's landing clears the div and parks the tail at zero", () => {
    const div = document.createElement("div");
    div.innerHTML = "<p>stale</p>";
    const kick = captureKick(() => kickFences(parseMarkdown(""), div));
    kick.onLanded();
    expect([...div.children]).toHaveLength(0);
    expect(mdTailFor(div).liveCount).toBe(0);
  });
});
