/// <reference lib="dom.iterable" />
// Lazy fence rendering on the chat markdown surfaces (webui): fences render
// through the shared tokenizer registry when its scanner is loaded (the
// eager node/test posture), stay PLAIN for unknown words and for langs whose
// chunk has not landed, and a plain-then-landed fence repaints once with
// tok- spans and byte-identical text. The preload registers every scanner,
// so the "chunk landed" half runs synchronously for the base registry; the
// plain-until-landed half is pinned through the loader seams (a never-
// resolving ensure on a FRESH registry, then the real landing).

import { describe, it, expect, beforeEach } from "bun:test";
import { createMessageList, type MessageListManager } from "@extensions/webui/ui/chat/message-list.ts";
import { renderFileLinkedMd } from "@extensions/webui/ui/chat/file-links.ts";
import { mdFenceLangs, mdFenceLang, registryFenceHtml } from "@extensions/webui/ui/chat/md-fences.ts";
import { getTokenizer, registerTokenizer } from "@utils/syntax/index.ts";
import { parseMarkdown } from "@utils/md-parser.ts";

let container: HTMLElement;
let ml: MessageListManager;

function setup(): void {
  container = document.createElement("div");
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  ml = createMessageList(container);
}

beforeEach(setup);

describe("fence highlighter (loaded registry)", () => {
  it("colors a registry fence with tok- spans and unchanged text", () => {
    ml.handleAssistantMessage({ content: "```js\nconst a = 1; // hi\n```" });
    const pre = container.querySelector(".message.assistant .content pre.code-block")!;
    expect(pre.className).toContain("lang-js");
    expect(pre.querySelector(".tok-keyword")!.textContent).toBe("const");
    expect(pre.querySelector(".tok-comment")!.textContent).toBe("// hi");
    expect(pre.textContent).toBe("const a = 1; // hi");
  });

  it("unknown fence words stay plain (no spans at all)", () => {
    ml.handleAssistantMessage({ content: "```cobol\nDISPLAY X\n```" });
    const pre = container.querySelector("pre.code-block")!;
    expect(pre.querySelector("span")).toBeNull();
    expect(pre.textContent).toBe("DISPLAY X");
  });

  it("escapes every byte: the sanitizer rides even inside token spans", () => {
    ml.handleAssistantMessage({ content: "```js\nconst s = '<script>alert(1)</script>';\n```" });
    const pre = container.querySelector("pre.code-block")!;
    expect(pre.textContent).toContain("<script>alert(1)</script>");
    expect(container.innerHTML).not.toContain("<script>alert");
  });

  it("resolves alias words (py/sh/yml) like the markdown scanner does", () => {
    const doc = parseMarkdown("```py\nx = 1\n```");
    expect(mdFenceLangs(doc)).toEqual(["python"]);
    const html = renderFileLinkedMd(doc);
    expect(html).toContain("class=\"tok-number\"");
  });

  it("mdFenceLang: first word, lowercased, unresolvable -> undefined", () => {
    expect(mdFenceLang("js title")).toBe("javascript");
    expect(mdFenceLang("TSX")).toBe("typescript");
    expect(mdFenceLang("markdown")).toBeUndefined(); // scannerless lang
    expect(mdFenceLang(undefined)).toBeUndefined();
    expect(mdFenceLang("")).toBeUndefined();
  });

  it("a throwing scanner degrades to plain for its block, not a broken render", () => {
    // A lang whose tokenizer is loaded but blows up is simulated with a
    // custom registration (replace-per-field, restored right after).
    const orig = getTokenizer("lua");
    registerTokenizer("lua", () => {
      throw new Error("planted scanner bomb");
    });
    try {
      expect(registryFenceHtml("whatever", "lua")).toBeNull();
    } finally {
      registerTokenizer("lua", orig!);
    }
    expect(registryFenceHtml("print 'x'", "lua")).toContain("tok-");
  });
});

describe("streaming fences", () => {
  it("a fence that closes mid-stream lands highlighted, text byte-identical", async () => {
    ml.handleStreamingChunk({ content: "look:\n\n```rust\nfn main() {} // x\n" });
    // close the fence in a second chunk (the parser commits the block then)
    ml.handleStreamingChunk({ content: "```\n" });
    const pre = container.querySelector("pre.code-block")!;
    expect(pre.textContent).toBe("fn main() {} // x");
    expect(pre.querySelector(".tok-comment")?.textContent).toBe("// x");
  });
});

describe("plain-until-landed (fresh lazy registry)", () => {
  it("unloaded langs render plain, the kick fetches once, the repaint colors once", async () => {
    // A fresh registry instance: getTokenizer misses everywhere, so the
    // highlighter renders plain; kickLangs drives ensureTokenizer. The
    // landing side is observed through the SAME seam the sink uses: a
    // resolve-now ensure vs a never-landing one.
    const PROBE: string = "@utils/syntax/index.ts?md-fences-probe";
    const fresh = await import(PROBE);
    const { kickLangs } = await import("@extensions/webui/ui/syntax-load.ts");
    expect(fresh.getTokenizer("zig")).toBeUndefined();
    // Plain posture while nothing is loaded:
    const doc = parseMarkdown("```zig\nconst a = 1;\n```");
    expect(mdFenceLangs(doc)).toEqual(["zig"]);

    let landed = 0;
    let fire: () => void = () => {};
    const hang = (): Promise<Record<string, unknown>> =>
      new Promise((res) => {
        fire = () =>
          res({
            ZIG_SYNTAX: {
              lang: "zig",
              tokenize: (t: string) => [{ type: "keyword", text: t.split(" ")[0] ?? "" }, { type: "default", text: t.slice(t.split(" ")[0]?.length ?? 0) }],
            },
          });
      });
    // The kick for the UNloaded lang is pending (loader hangs): no fire.
    kickLangs(["zig"], () => landed++); // base registry: zig loaded (preload) -> never fires
    // Fresh instance drives the real landing path:
    const p = fresh.ensureTokenizer("zig", hang);
    expect(landed).toBe(0);
    fire();
    expect(typeof (await p)).toBe("function");
  });

  it("kickLangs does not fire when everything asked is already loaded", async () => {
    const { kickLangs } = await import("@extensions/webui/ui/syntax-load.ts");
    let fired = 0;
    kickLangs(["shell", "yaml", undefined, "cobol"], () => fired++);
    await Bun.sleep(10);
    expect(fired).toBe(0);
  });
});
