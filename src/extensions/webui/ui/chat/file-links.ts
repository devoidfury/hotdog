/// <reference lib="dom" />
// file:// links: the model points at files, the user opens them. One
// doctrine -- the browser never navigates to file:, and no path is trusted
// here: every open rides the opener seam whose server-side Workspace
// .resolveSafe gate (denylist, symlink escape) answers for it, and a refused
// or missing path lands on the SAME honest error a tree-open shows, never a
// silent no-op. The tree walk itself is prose-links' (shared with the session
// route's own pass); the renderFileLinked* route widens the accepted link
// schemes with "file" (escaping and the scheme gate unchanged);
// registerFileLinkClicks is the one delegated sink for everything openable in
// a body -- file: anchors, [data-open-path], [data-reveal-dir], and the
// webui's own #/session/ route anchors (session-links.ts owns that grammar).

import { mdTreeToHtml, renderBlocksToHtml, type MdDocument } from "@utils/md-parser.ts";
import { linkifyBareUrls, type BareUrlPass } from "./prose-links.ts";
import { registryFenceHtml } from "./md-fences.ts";
import { sessionHrefToRoute } from "../session-route.ts";

// http/https/mailto are the shared default; "file" joins only here, behind
// the click routing below.
const FILE_LINK_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto", "file"]);

const FILE_URL_PREFIX = "file://";
const BARE_FILE_URL = /file:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCT = '.,;:!?"\'';
const TRAILING_CLOSER = ")]}";
const CLOSER_OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function countOf(text: string, ch: string): number {
  let n = 0;
  for (let i = text.indexOf(ch); i !== -1; i = text.indexOf(ch, i + 1)) n++;
  return n;
}

/** Prose tails are punctuation the path never meant to swallow: "see
 *  file:///a/b." and "(file:///a/b)" both end at the b. Quotes and sentence
 *  marks always go; a bracket goes only when it does not match one inside
 *  the path. */
function trimUrlTail(url: string): string {
  let s = url;
  while (s.length > FILE_URL_PREFIX.length && TRAILING_PUNCT.includes(s[s.length - 1]!)) {
    s = s.slice(0, -1);
  }
  while (
    s.length > FILE_URL_PREFIX.length &&
    TRAILING_CLOSER.includes(s[s.length - 1]!) &&
    countOf(s, s[s.length - 1]!) > countOf(s, CLOSER_OPENER[s[s.length - 1]!]!)
  ) {
    s = s.slice(0, -1);
  }
  return s;
}

const FILE_PASS: BareUrlPass = {
  pattern: BARE_FILE_URL,
  href: (raw) => {
    const url = trimUrlTail(raw);
    // "file://" alone is not a path.
    return url.length <= FILE_URL_PREFIX.length ? null : url;
  },
};

/** Pure copy-on-change pass; the streaming parser's own prevTree stays raw
 *  (the transform is deterministic per block content, so the stable-prefix
 *  diff is unaffected). */
export function linkifyFileUrls(tree: MdDocument): MdDocument {
  return linkifyBareUrls(tree, FILE_PASS);
}

export function renderFileLinkedMd(tree: MdDocument): string {
  return mdTreeToHtml(linkifyFileUrls(tree), FILE_LINK_SCHEMES, registryFenceHtml);
}

export function renderFileLinkedBlocks(tree: MdDocument, from: number, to?: number): string {
  return renderBlocksToHtml(linkifyFileUrls(tree), from, to, FILE_LINK_SCHEMES, registryFenceHtml);
}

/** The local path a file: href names, or null when no opener can take it:
 *  absolute paths on THIS machine only (a file://HOST/ URL claims someone
 *  else's disk), percent-decoded, and never a guess. */
export function fileHrefToPath(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  if (url.hostname !== "" && url.hostname !== "localhost") return null;
  if (!url.pathname.startsWith("/")) return null;
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return null; // malformed percent-escape: refuse, never half-decode
  }
}

export interface FileLinkSeams {
  /** Open a path in the workbench (the tree-open funnel). */
  openPath: (path: string) => void;
  /** Open/focus a directory in the file tree (workflow run dirs). */
  revealDir: (path: string) => void;
  /** Honest one-liner for hrefs that map to no openable path. */
  notice: (text: string) => void;
  /** Follow a #/session/ route anchor. Optional so a sink with no chat pane
   *  (a test host, a bare tool block) stays a file sink; the route grammar is
   *  session-route.ts's and the id gate inside it is not this file's to skip. */
  openSession?: (route: { sessionId: string; entryIndex: number | null }) => void;
}

/** The one click sink for everything openable in the transcript and the tool
 *  blocks. The walk is manual because the house dom helper has no closest().
 *  javascript:/data: hrefs are not this handler's problem: the renderer's
 *  scheme gate never puts them in the DOM. */
export function registerFileLinkClicks(root: Element, seams: FileLinkSeams): () => void {
  const onClick = (e: MouseEvent): void => {
    if (e.defaultPrevented || e.button) return; // left clicks only
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // the browser's own gestures
    for (let node = e.target as Element | null; node && node !== root; node = node.parentElement) {
      if (node.tagName === "A") {
        const href = node.getAttribute("href");
        if (href === null) return;
        // A fragment anchor is ours only when it names the session route: a
        // malformed one is refused HERE (the browser would just sit on the
        // same page), and any other fragment stays the browser's.
        if (href.startsWith("#")) {
          const route = sessionHrefToRoute(href);
          if (route === null) return;
          e.preventDefault(); // the page never moves on its own for this route
          if (!route.ok) seams.notice(route.reason);
          else seams.openSession?.(route.route);
          return;
        }
        if (!/^file:/i.test(href)) return; // an http link stays an http link
        e.preventDefault(); // the top-level page never navigates to file:
        const path = fileHrefToPath(href);
        if (path === null) seams.notice(`Not a local file path: ${href}`);
        else seams.openPath(path);
        return;
      }
      const open = node.getAttribute("data-open-path");
      if (open !== null) {
        seams.openPath(open);
        return;
      }
      const dir = node.getAttribute("data-reveal-dir");
      if (dir !== null) {
        seams.revealDir(dir);
        return;
      }
    }
  };
  root.addEventListener("click", onClick as EventListener);
  return () => root.removeEventListener("click", onClick as EventListener);
}
