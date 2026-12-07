/// <reference lib="dom" />
// Session-route links in chat bodies: the tree pass (a bare #/session/... in
// prose becomes an anchor; code stays code; existing links stay untouched),
// the render route composing the file pass, and the ONE delegated click sink
// (session anchors route through the seam and never let the browser move the
// page; a malformed route gets the honest notice; every other anchor passes).

import { describe, it, expect, afterEach } from "bun:test";
import { linkifySessionRoutes, renderSessionLinkedMd } from "@extensions/webui/ui/chat/session-links.ts";
import { parseMarkdown } from "@utils/md-parser.ts";
import { DEvent } from "./index.ts";

const render = (md: string): string => renderSessionLinkedMd(parseMarkdown(md));

describe("session links in prose", () => {
  it("a bare route linkifies; the prose around it survives", () => {
    expect(render("jump to #/session/abc-1 now")).toBe(
      '<p>jump to <a href="#/session/abc-1" target="_blank" rel="noopener noreferrer">#/session/abc-1</a> now</p>',
    );
  });

  it("the anchored form carries the entry index", () => {
    expect(render("see #/session/abc-1#3")).toContain('href="#/session/abc-1#3"');
  });

  it("an explicit markdown link to the route renders as an anchor too", () => {
    expect(render("[message 3](#/session/abc-1#3)")).toContain('href="#/session/abc-1#3"');
  });

  it("sentence tails never join the link", () => {
    const html = render("open (#/session/abc-1#3), please.");
    expect(/href="([^"]*)"/.exec(html)![1]).toBe("#/session/abc-1#3");
    expect(html).toContain("</a>), please.");
  });

  it("code is never prose: fenced and inline routes stay bytes", () => {
    expect(render("```\n#/session/abc-1#3\n```")).not.toContain("<a ");
    expect(render("`#/session/abc-1#3`")).not.toContain("<a ");
  });

  it("a route inside a table cell or list item linkifies like any other prose", () => {
    expect(render("- see #/session/abc-1")).toContain("<li>see <a href=");
    expect(render("| a | b |\n| - | - |\n| #/session/abc-1 | x |")).toContain('href="#/session/abc-1"');
  });

  it("an existing link is never nested inside", () => {
    const tree = linkifySessionRoutes(parseMarkdown("[label #/session/abc-1](https://x.dev)"));
    const p = tree.children[0]! as { children: Array<{ type: string; children?: unknown[] }> };
    expect(p.children).toHaveLength(1);
    expect(p.children[0]!.type).toBe("link");
  });

  it("returns the SAME tree when nothing carries a route (no re-render churn)", () => {
    const tree = parseMarkdown("plain text with [a](https://x.dev) link");
    expect(linkifySessionRoutes(tree)).toBe(tree);
  });

  it("the file pass still runs beside it", () => {
    expect(render("file:///rootA/a.txt and #/session/abc-1")).toContain('href="file:///rootA/a.txt"');
    expect(render("file:///rootA/a.txt and #/session/abc-1")).toContain('href="#/session/abc-1"');
  });

  it("the linkified alphabet is the gate's alphabet (drift guard)", () => {
    // A real id (crypto.randomUUID: hex and dashes) linkifies whole; the two
    // shapes the gate forbids (a leading non-alphanumeric, a separator) stay
    // prose. If the pattern and the gate drift, this fails instead of the
    // transcript growing dead links.
    expect(render("#/session/3f2b1c0e-5a4d-4b6a-9c8e-1f2e3d4c5b6a#12")).toContain(
      'href="#/session/3f2b1c0e-5a4d-4b6a-9c8e-1f2e3d4c5b6a#12"',
    );
    expect(render("#/session/.hidden")).not.toContain("<a ");
    expect(render("#/session/-lead")).not.toContain("<a ");
    expect(render("#/session/a/b")).not.toContain('href="#/session/a/b"');
  });

  it("an underscored id survives an EXPLICIT link (the house parser splits prose on _)", () => {
    // Bare autolinks stop at the emphasis delimiter; a written link keeps its
    // destination whole, so hand-supplied ids stay reachable that way.
    expect(render("[go](#/session/hand_made#3)")).toContain('href="#/session/hand_made#3"');
  });

  it("a session-looking string with a bad id is prose, not a dead link", () => {
    // The autolink only matches the id alphabet, so a traversal or a path
    // never becomes an anchor. An EXPLICIT link to one still routes (and the
    // sink refuses it below) -- that is the honest path for hostile text.
    expect(render("#/session/../etc/passwd")).not.toContain("<a ");
  });
});

// ── The click sink ───────────────────────────────────────────────────────────

interface Seams {
  opened: string[];
  sessions: Array<{ sessionId: string; entryIndex: number | null }>;
  notices: string[];
}

async function makeSink(html: string): Promise<{ host: HTMLElement; seams: Seams; teardown: () => void }> {
  const { registerFileLinkClicks } = await import("@extensions/webui/ui/chat/file-links.ts");
  const host = document.createElement("div");
  const inner = document.createElement("div");
  inner.innerHTML = html;
  host.appendChild(inner);
  document.body.appendChild(host);
  const seams: Seams = { opened: [], sessions: [], notices: [] };
  const teardown = registerFileLinkClicks(host, {
    openPath: (p) => seams.opened.push(p),
    revealDir: () => {},
    notice: (t) => seams.notices.push(t),
    openSession: (route) => seams.sessions.push(route),
  });
  return { host, seams, teardown };
}

function click(el: Element | null): boolean {
  const ev = new DEvent("click");
  el!.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

describe("the session half of the click sink", () => {
  let current: { teardown: () => void; host: HTMLElement } | null = null;
  afterEach(() => {
    current?.teardown();
    current?.host.remove();
    current = null;
  });

  it("a session anchor routes to the seam and prevents the page move", async () => {
    const { host, seams, teardown } = await makeSink('<a href="#/session/abc-1#3">go</a>');
    current = { teardown, host };
    expect(click(host.querySelector("a"))).toBe(true);
    expect(seams.sessions).toEqual([{ sessionId: "abc-1", entryIndex: 3 }]);
  });

  it("a click from INSIDE the anchor routes too", async () => {
    const { host, seams, teardown } = await makeSink('<a href="#/session/abc-1"><span>deep</span></a>');
    current = { teardown, host };
    click(host.querySelector("span"));
    expect(seams.sessions).toEqual([{ sessionId: "abc-1", entryIndex: null }]);
  });

  it("a malformed session anchor gets the honest notice, still prevented", async () => {
    const { host, seams, teardown } = await makeSink('<a href="#/session/../etc">x</a>');
    current = { teardown, host };
    expect(click(host.querySelector("a"))).toBe(true);
    expect(seams.sessions).toEqual([]);
    expect(seams.notices).toHaveLength(1);
    expect(seams.notices[0]).toMatch(/session id/i);
  });

  it("an ordinary in-page anchor is left to the browser", async () => {
    const { host, seams, teardown } = await makeSink('<a href="#top">x</a><a href="#tok=S">x</a>');
    current = { teardown, host };
    expect(click(host.querySelector("a"))).toBe(false);
    expect(seams.sessions).toEqual([]);
    expect(seams.notices).toEqual([]);
  });

  it("file and http anchors keep routing exactly as before", async () => {
    const { host, seams, teardown } = await makeSink(
      '<a href="file:///rootA/a.txt">f</a><a href="https://x.dev">h</a>',
    );
    current = { teardown, host };
    const links = host.querySelectorAll("a");
    click(links[0]!);
    expect(click(links[1]!)).toBe(false);
    expect(seams.opened).toEqual(["/rootA/a.txt"]);
    expect(seams.sessions).toEqual([]);
  });
});