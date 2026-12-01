/// <reference lib="dom" />
// file:// links on the dom-helper: the tree pass (bare autolinks wrap, code
// stays code, existing links untouched), the render route (file anchors in;
// javascript:/data: stay plain text), href->path parsing, and the click sink
// (seam routing with preventDefault; honest notice, never a navigation).

import { describe, it, expect, afterEach } from "bun:test";
import {
  linkifyFileUrls,
  renderFileLinkedMd,
  renderFileLinkedBlocks,
  fileHrefToPath,
  registerFileLinkClicks,
} from "@extensions/webui/ui/chat/file-links.ts";
import { parseMarkdown } from "@utils/md-parser.ts";
import { DEvent } from "./index.ts";

// ── Parsing: what may become a workbench path ────────────────────────────────

describe("fileHrefToPath", () => {
  it("takes absolute paths off file:/// URLs, percent-decoded", () => {
    expect(fileHrefToPath("file:///home/a/b.txt")).toBe("/home/a/b.txt");
    expect(fileHrefToPath("file:///a%20b/c.txt")).toBe("/a b/c.txt");
    expect(fileHrefToPath("FILE:///X.TXT")).toBe("/X.TXT"); // scheme is case-insensitive
    expect(fileHrefToPath("file://localhost/home/a")).toBe("/home/a"); // WHATWG: localhost is the empty host
  });

  it("normalizes single-slash and empty-path hrefs to what they name", () => {
    // WHATWG parses these forms; the open still rides the server's gate.
    expect(fileHrefToPath("file:/etc/passwd")).toBe("/etc/passwd");
    expect(fileHrefToPath("file:")).toBe("/");
  });

  it("refuses hosts, other schemes and malformed escapes", () => {
    expect(fileHrefToPath("file://evil.example/etc/passwd")).toBeNull();
    expect(fileHrefToPath("javascript:alert(1)")).toBeNull();
    expect(fileHrefToPath("https://example.com/a")).toBeNull();
    expect(fileHrefToPath("file:///a/%zz")).toBeNull(); // half-decoded beats none: refuse whole
    expect(fileHrefToPath("not a url")).toBeNull();
  });
});

// ── The tree pass + the render route ─────────────────────────────────────────

const render = (md: string): string => renderFileLinkedMd(parseMarkdown(md));

describe("file:// markdown links", () => {
  it("a file:// scheme link renders as an anchor", () => {
    expect(render("[read it](file:///rootA/a.txt)")).toBe(
      '<p><a href="file:///rootA/a.txt" target="_blank" rel="noopener noreferrer">read it</a></p>',
    );
  });

  it("a bare file:// URL autolinks; prose around it survives", () => {
    expect(render("see file:///rootA/a.txt now")).toBe(
      '<p>see <a href="file:///rootA/a.txt" target="_blank" rel="noopener noreferrer">file:///rootA/a.txt</a> now</p>',
    );
  });

  it("sentence tails never join the path", () => {
    const html = render("open (file:///rootA/a.txt), please.");
    const href = /href="([^"]*)"/.exec(html)![1]!;
    expect(href).toBe("file:///rootA/a.txt");
    expect(html).toContain("</a>), please.");
  });

  it("a path's own matched bracket survives the tail trim", () => {
    const html = render("file:///rootA/keep(final)");
    expect(/href="([^"]*)"/.exec(html)![1]).toBe("file:///rootA/keep(final)");
  });

  it("code is never prose: fenced and inline file paths stay bytes", () => {
    expect(render("```\nfile:///rootA/a.txt\n```")).not.toContain("<a ");
    expect(render("`file:///rootA/a.txt`")).not.toContain("<a ");
  });

  it("the gate holds next to the widening: javascript: and data: stay plain text", () => {
    // (The house parser ends a link destination at the first ")": the tail
    // rides as escaped text; what matters is that NO anchor survives.)
    expect(render("[x](javascript:alert(1))")).toBe("<p>x)</p>");
    expect(render("[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)")).not.toContain("<a ");
    expect(render("<script>alert(1)</script>")).not.toContain("<script>");
  });

  it("http links render as they always did", () => {
    expect(render("[docs](https://example.com)")).toContain('href="https://example.com"');
  });

  it("renderFileLinkedBlocks widens the same slice the streaming diff paints", () => {
    const tree = parseMarkdown("para\n\nsee file:///p");
    expect(renderFileLinkedBlocks(tree, 1)).toContain('href="file:///p"');
  });
});

describe("linkifyFileUrls (the tree pass)", () => {
  it("returns the SAME tree when nothing carries a file URL", () => {
    const tree = parseMarkdown("plain text with [a](https://x.dev) link");
    expect(linkifyFileUrls(tree)).toBe(tree);
  });

  it("wraps the URL in a link node, leaving the surrounding text nodes", () => {
    const tree = linkifyFileUrls(parseMarkdown("before file:///p/x after"));
    const p = tree.children[0]! as { children: Array<{ type: string; content?: string; url?: string }> };
    expect(p.children.map((c) => c.type)).toEqual(["text", "link", "text"]);
    expect(p.children[1]!.url).toBe("file:///p/x");
  });

  it("does not nest inside an existing link", () => {
    const tree = linkifyFileUrls(parseMarkdown("[label file:///p](https://x.dev)"));
    const p = tree.children[0]! as { children: Array<{ type: string; children?: unknown[] }> };
    expect(p.children).toHaveLength(1);
    expect(p.children[0]!.type).toBe("link");
  });
});

// ── The click sink ───────────────────────────────────────────────────────────

interface Seams {
  opened: string[];
  revealed: string[];
  notices: string[];
}

function makeSink(html: string): { host: HTMLElement; seams: Seams; teardown: () => void } {
  const host = document.createElement("div");
  const inner = document.createElement("div");
  inner.innerHTML = html;
  host.appendChild(inner);
  document.body.appendChild(host);
  const seams: Seams = { opened: [], revealed: [], notices: [] };
  const teardown = registerFileLinkClicks(host, {
    openPath: (p) => seams.opened.push(p),
    revealDir: (p) => seams.revealed.push(p),
    notice: (t) => seams.notices.push(t),
  });
  return { host, seams, teardown };
}

/** Dispatch a bubbling DEvent and report what the sink did with the default
 *  (the dom-helper's preventDefault lives on DEvent; a native Event gets
 *  adopted into a fresh DEvent on dispatch, so the flag is written there). */
function clickAndCheck(el: Element | null, init: Record<string, unknown> = {}): boolean {
  const ev = new DEvent("click");
  Object.assign(ev, init);
  el!.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

describe("registerFileLinkClicks", () => {
  let current: { teardown: () => void; host: HTMLElement } | null = null;
  afterEach(() => {
    current?.teardown();
    current?.host.remove();
    current = null;
  });

  it("a file:// anchor click opens the path and preventDefaults", () => {
    const { host, seams, teardown } = makeSink('<a href="file:///rootA/a.txt">open</a>');
    current = { teardown, host };
    const prevented = clickAndCheck(host.querySelector("a"));
    expect(prevented).toBe(true);
    expect(seams.opened).toEqual(["/rootA/a.txt"]);
  });

  it("a click from INSIDE the anchor (the text node's element) routes too", () => {
    const { host, seams, teardown } = makeSink(
      '<a href="file:///rootA/a.txt"><span>deep</span></a>',
    );
    current = { teardown, host };
    clickAndCheck(host.querySelector("span"));
    expect(seams.opened).toEqual(["/rootA/a.txt"]);
  });

  it("a remote-host file URL gets the honest notice, still preventDefaulted", () => {
    const { host, seams, teardown } = makeSink('<a href="file://evil.example/x">x</a>');
    current = { teardown, host };
    const prevented = clickAndCheck(host.querySelector("a"));
    expect(prevented).toBe(true); // the page never navigates to file:, parseable or not
    expect(seams.opened).toEqual([]);
    expect(seams.notices).toHaveLength(1);
  });

  it("a malformed escape notices; the anchor never opens", () => {
    const { host, seams, teardown } = makeSink('<a href="file:///a/%zz">x</a>');
    current = { teardown, host };
    clickAndCheck(host.querySelector("a"));
    expect(seams.opened).toEqual([]);
    expect(seams.notices).toHaveLength(1);
  });

  it("data-open-path rows open the verbatim path; data-reveal-dir rows reveal", () => {
    const { host, seams, teardown } = makeSink(
      '<button data-open-path="src/a.ts">p</button><button data-reveal-dir="/runs/r1">d</button>',
    );
    current = { teardown, host };
    clickAndCheck(host.querySelector("[data-open-path]"));
    clickAndCheck(host.querySelector("[data-reveal-dir]"));
    expect(seams.opened).toEqual(["src/a.ts"]); // verbatim: the server resolves and gates
    expect(seams.revealed).toEqual(["/runs/r1"]);
  });

  it("http anchors and bare clicks pass through untouched", () => {
    const { host, seams, teardown } = makeSink('<a href="https://x.dev">x</a><div>plain</div>');
    current = { teardown, host };
    expect(clickAndCheck(host.querySelector("a"))).toBe(false);
    expect(clickAndCheck(host.querySelector("div"))).toBe(false);
    expect(seams.opened).toEqual([]);
    expect(seams.notices).toEqual([]);
  });

  it("middle clicks and modified clicks are the browser's own gestures", () => {
    const { host, seams, teardown } = makeSink('<a href="file:///rootA/a.txt">x</a>');
    current = { teardown, host };
    const a = host.querySelector("a");
    expect(clickAndCheck(a, { button: 1 })).toBe(false);
    expect(clickAndCheck(a, { metaKey: true })).toBe(false);
    expect(clickAndCheck(a, { ctrlKey: true })).toBe(false);
    expect(seams.opened).toEqual([]);
  });
});
