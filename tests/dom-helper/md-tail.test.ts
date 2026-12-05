/// <reference lib="dom" />
// MdTail unit pins (md-tail.tsx): the ownership split the streaming engine
// runs on. The integration suite (message-list.test.ts) proves the pipeline
// end to end; these drive MdTail directly so each branch answers for itself:
// promotion stamps and moves blocks OUT of the wrapper; the JSX tail keeps
// nodes alive across growth frames; tailJsxSafe defers exactly the regions
// the engine does specially (loaded-lang fences, tables, file: routing, and
// urls whose engine/JSX gates disagree) to engine rebuild; shrink removes
// stale engine and keyed nodes; resetFullPaint drops the mount an innerHTML
// wipe strands; flushToEngine leaves canonical engine bytes.
// (the dom-helper selector compiler knows no ">" combinator and only plain
// [attr="value"] brackets -- attribute checks read getAttribute.)

import { describe, it, expect, beforeEach } from "bun:test";
import { mdTailFor, MdTail } from "@extensions/webui/ui/chat/md-tail.tsx";
import { createStreamingParser, parseMarkdown, type FeedResult } from "@utils/md-parser.ts";

let div: HTMLElement;
let tail: MdTail;
let parser: ReturnType<typeof createStreamingParser>;

beforeEach(() => {
  div = document.createElement("div");
  div.className = "content md-content";
  tail = mdTailFor(div);
  parser = createStreamingParser();
});

const kids = (): HTMLElement[] => [...div.children] as HTMLElement[];
const kid = (el: Element, i: number): HTMLElement => el.children[i] as HTMLElement;
const wrapper = (): HTMLElement | null => div.querySelector(".md-tail");
const engineStamps = (): (string | undefined)[] =>
  kids().map((el) => el.dataset.blockIndex).filter((s) => s !== undefined);

describe("tail mount and promotion", () => {
  it("a first feed mounts the whole tree into one .md-tail wrapper, unstamped", () => {
    tail.apply(div, parser.feed("Hello "));
    expect(kids()).toHaveLength(1);
    expect(wrapper()).toBe(kid(div, 0));
    expect(wrapper()!.children).toHaveLength(1);
    expect(div.querySelector("[data-block-index]")).toBeNull();
    expect(tail.liveCount).toBe(0);
  });

  it("a growth frame patches the same node (keyed text write, no re-parse)", () => {
    tail.apply(div, parser.feed("Hello "));
    const p = kid(wrapper()!, 0);
    tail.apply(div, parser.feed("world"));
    expect(kid(wrapper()!, 0)).toBe(p);
    expect(p.textContent).toBe("Hello world");
  });

  it("stability promotes: the stable block leaves the wrapper as a stamped engine node BEFORE it", () => {
    tail.apply(div, parser.feed("one\n\n")); // [p one] rides the tail
    tail.apply(div, parser.feed("two\n\nthree")); // p0 equal vs prev -> stableFrom 1
    expect(tail.liveCount).toBe(1);
    expect(kids()).toHaveLength(2);
    expect(kid(div, 0).dataset.blockIndex).toBe("0");
    expect(kid(div, 0).textContent).toBe("one");
    expect(kid(div, 1)).toBe(wrapper() as HTMLElement);
    expect([...wrapper()!.children].map((el) => el.textContent)).toEqual(["two", "three"]);
    expect(wrapper()!.querySelector("[data-block-index]")).toBeNull();
  });

  it("promotion is once per block: a stable engine node is never re-touched by later frames", () => {
    tail.apply(div, parser.feed("one\n\n"));
    tail.apply(div, parser.feed("two"));
    const promoted = kid(div, 0);
    tail.apply(div, parser.feed(" three"));
    tail.apply(div, parser.feed("\n\nfour"));
    expect(kid(div, 0)).toBe(promoted);
    expect(promoted.dataset.blockIndex).toBe("0");
    expect(engineStamps()).toEqual(["0", "1"]);
  });

  it("the wrapper persists between frames (one anchor, not a fresh div per paint)", () => {
    tail.apply(div, parser.feed("a"));
    const w = wrapper();
    tail.apply(div, parser.feed("b"));
    tail.apply(div, parser.feed("c"));
    expect(wrapper()).toBe(w);
  });
});

describe("shrink", () => {
  it("an unclosed fence re-parse (LOADED lang, engine route) keeps indices contiguous", () => {
    tail.apply(div, parser.feed("para\n\n```js\nconst a=1;"));
    expect(engineStamps()).toEqual(["0", "1"]);
    expect(wrapper()).toBeNull(); // engine fallback: no wrapper at all
    tail.apply(div, parser.feed("\n```\n")); // closes; tail region re-renders engine
    expect(engineStamps()).toEqual(["0", "1"]);
    expect(div.querySelector("pre code")!.textContent).toContain("const a=1;");
  });

  it("a shrinking tail region drops its stale keyed nodes (wrapper stays, blocks go)", () => {
    tail.apply(div, parser.feed("a\n\nb\n\nc"));
    expect(wrapper()!.children).toHaveLength(3);
    tail.apply(div, { tree: parseMarkdown("a"), stableFrom: 0 } as FeedResult);
    const w = wrapper();
    expect(w).not.toBeNull();
    expect(w!.children).toHaveLength(1);
    expect(w!.textContent).toBe("a");
  });

  it("a tree shrinking to engine ownership kills the wrapper entirely", () => {
    tail.apply(div, parser.feed("one\n\n"));
    tail.apply(div, parser.feed("two")); // promote one, tail = [two]
    expect(wrapper()).not.toBeNull();
    tail.apply(div, { tree: parseMarkdown("one\n"), stableFrom: 1 } as FeedResult);
    expect(wrapper()).toBeNull();
    expect(engineStamps()).toEqual(["0"]);
    expect(div.textContent).toBe("one");
  });
});

describe("tailJsxSafe engine fallback", () => {
  it("a LOADED-lang fence sends the region to the engine every frame (HEAD churn, accepted)", () => {
    tail.apply(div, parser.feed("intro\n\n```rust\nfn m"));
    expect(wrapper()).toBeNull();
    const code = div.querySelector("pre code")!;
    tail.apply(div, parser.feed("ain() {}"));
    // Rebuilt, not patched: a fresh node each engine frame, tok- colored.
    expect(div.querySelector("pre code")).not.toBe(code);
    expect(div.querySelector(".tok-keyword")).not.toBeNull();
  });

  it("an UNLOADED-lang fence renders plain through the tail (no engine fallback)", () => {
    // "cobol" resolves to nothing: registryFenceHtml answers plain, so the
    // JSX tail can carry the fence.
    tail.apply(div, parser.feed("```cobol\nDISPLAY X\n```"));
    expect(wrapper()).not.toBeNull();
    const pre = div.querySelector("pre.code-block")!;
    expect(pre.className).toContain("lang-cobol");
    expect(pre.textContent).toBe("DISPLAY X");
    expect(pre.querySelector("span")).toBeNull();
  });

  it("a table defers to the engine (no JSX table in the tail)", () => {
    tail.apply(div, parser.feed("| a | b |\n| - | - |\n| 1 | 2 |"));
    expect(wrapper()).toBeNull();
    expect(div.querySelector("table.md-table")).not.toBeNull();
  });

  it("file: links and bare file: prose take the engine route (click routing + linkify parity)", () => {
    tail.apply(div, parser.feed("see file:///tmp/x.ts"));
    expect(wrapper()).toBeNull();
    const anchor = div.querySelector("a")!;
    expect(anchor.getAttribute("href")).toContain("file:///tmp/x.ts");
  });

  it("javascript: links defer (engine plain-text fallback), mailto rides the tail", () => {
    tail.apply(div, parser.feed("[x](javascript:alert(1))"));
    expect(wrapper()).toBeNull(); // engine renders the text, no anchor
    expect(div.querySelector("a")).toBeNull();
    const d2 = document.createElement("div");
    const p2 = createStreamingParser();
    mdTailFor(d2).apply(d2, p2.feed("[mail](mailto:a@b.c)"));
    const a = d2.querySelector("a")!;
    expect(d2.querySelector(".md-tail")).not.toBeNull();
    expect(a.getAttribute("href")).toBe("mailto:a@b.c");
  });

  it("svg data: images defer to the engine (which drops them); raster png rides the tail", () => {
    tail.apply(div, parser.feed("![x](data:image/svg+xml,%3Csvg/%3E)"));
    expect(wrapper()).toBeNull(); // engine gate drops it -- no img anywhere
    expect(div.querySelector("img")).toBeNull();
    const d2 = document.createElement("div");
    const p2 = createStreamingParser();
    mdTailFor(d2).apply(d2, p2.feed("![p](data:image/png;base64,AAA)"));
    expect(d2.querySelector(".md-tail img")!.getAttribute("src")).toBe(
      "data:image/png;base64,AAA",
    );
  });
});

describe("JSX byte-shape (the mirror contract)", () => {
  it("renders heading/list/blockquote/hr bytes the commit would produce", () => {
    tail.apply(div, { tree: parseMarkdown("# T\n\n- a\n- b\n\n> q\n\n---"), stableFrom: 0 });
    const w = wrapper()!;
    expect(kid(w, 0).tagName).toBe("H1");
    const list = kid(w, 1);
    expect(list.tagName).toBe("UL");
    expect(list.children).toHaveLength(2);
    expect(kid(w, 2).tagName).toBe("BLOCKQUOTE");
    expect(kid(kid(w, 2), 0).tagName).toBe("P");
    expect(kid(w, 3).tagName).toBe("HR");
  });

  it("ol start mirrors the engine: start only when a numbered list does not start at 1", () => {
    tail.apply(div, { tree: parseMarkdown("3. c\n4. d"), stableFrom: 0 });
    const ol = kid(wrapper()!, 0);
    expect(ol.tagName).toBe("OL");
    expect(ol.getAttribute("start")).toBe("3");
    tail.apply(div, { tree: parseMarkdown("1. a\n2. b"), stableFrom: 0 });
    expect(kid(wrapper()!, 0).hasAttribute("start")).toBe(false);
  });

  it("spoof code points land as visible tokens, exactly as escapeHtml(spoofSafe()) does", () => {
    tail.apply(div, { tree: parseMarkdown("evil \u202e df command"), stableFrom: 0 });
    expect(wrapper()!.textContent).toContain("[U+202E]");
  });

  it("inline bytes: strong/em/del/inline-code/link through the gate", () => {
    tail.apply(
      div,
      {
        tree: parseMarkdown("**b** *i* ~~s~~ `c` [l](https://x.y)"),
        stableFrom: 0,
      },
    );
    const w = wrapper()!;
    expect(w.querySelector("strong")!.textContent).toBe("b");
    expect(w.querySelector("em")!.textContent).toBe("i");
    expect(w.querySelector("del")!.textContent).toBe("s");
    expect(w.querySelector("code.inline-code")!.textContent).toBe("c");
    const a = w.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://x.y");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("flushToEngine + resetFullPaint", () => {
  it("flush lands engine-canonical stamped bytes: the tail nodes are replaced, the wrapper dies", () => {
    tail.apply(div, parser.feed("Hello "));
    const streamed = kid(wrapper()!, 0);
    tail.apply(div, parser.feed("world\n\nmore"));
    tail.flushToEngine(div, parseMarkdown("Hello world\n\nmore"));
    expect(wrapper()).toBeNull();
    expect(engineStamps()).toEqual(["0", "1"]);
    expect(div.querySelector("p")!.textContent).toBe("Hello world");
    // Canonical means engine nodes: the JSX node is gone, replaced bytes-identical.
    expect(kids().includes(streamed)).toBe(false);
    expect(tail.liveCount).toBe(2);
  });

  it("flush on an all-engine host is a no-op", () => {
    tail.apply(div, parser.feed("```rust\nfn m\n```"));
    const kidsBefore = kids();
    tail.flushToEngine(div, parseMarkdown("```rust\nfn m\n```"));
    expect(kids()).toEqual(kidsBefore);
  });

  it("resetFullPaint drops the mount the innerHTML wipe stranded; frames rebuild clean", () => {
    tail.apply(div, parser.feed("live tail"));
    const tree = parseMarkdown("FULL PAINT");
    div.innerHTML = ""; // the wipe (rerenderMdTree / handleThinking shape)
    tail.resetFullPaint(div, tree);
    expect(wrapper()).toBeNull();
    expect(div.children).toHaveLength(0); // the wipe removed the wrapper with everything
    expect(tail.liveCount).toBe(1);
    // The host streams again from the reset baseline: a fresh wrapper, fresh
    // mount, no ghost of the stranded one.
    tail.apply(div, { tree: parseMarkdown("FULL PAINT\n\ntail"), stableFrom: 1 });
    expect(wrapper()).not.toBeNull();
    expect(div.children).toHaveLength(1); // only the wrapper (block 0 was wiped, nobody repaints it here)
    expect(wrapper()!.textContent).toBe("tail");
  });

  it("resetFullPaint then an unstable re-feed re-renders the tail region cleanly", () => {
    tail.apply(div, parser.feed("one\n\ntwo"));
    div.innerHTML = "";
    tail.resetFullPaint(div, parseMarkdown("one"));
    expect(tail.liveCount).toBe(1);
    // A re-feed whose prefix is NOT stable: the stale engine index is gone
    // with the wipe -- the removal loop finds nothing (its honest HEAD-shape
    // miss) and the region renders fresh from the wrapper.
    tail.apply(div, { tree: parseMarkdown("zero\n\ntwo"), stableFrom: 0 });
    expect(wrapper()!.children).toHaveLength(2);
    expect(wrapper()!.textContent).toContain("zero");
    expect(wrapper()!.textContent).toContain("two");
  });
});
