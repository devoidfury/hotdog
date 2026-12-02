/// <reference lib="dom" />
// file:// links: the model points at files, the user opens them. One
// doctrine -- the browser never navigates to file:, and no path is trusted
// here: every open rides the opener seam whose server-side Workspace
// .resolveSafe gate (denylist, symlink escape) answers for it, and a refused
// or missing path lands on the SAME honest error a tree-open shows, never a
// silent no-op. linkifyFileUrls walks the PARSED tree (inline code, code
// blocks and existing links stay untouched by construction); the
// renderFileLinked* route widens the accepted link schemes with "file"
// (escaping and the scheme gate unchanged); registerFileLinkClicks is the
// one delegated sink (file: anchors, [data-open-path], [data-reveal-dir]).

import {
  mdTreeToHtml,
  renderBlocksToHtml,
  type MdBlock,
  type MdDocument,
  type MdInline,
  type MdTableRow,
} from "@utils/md-parser.ts";
import { registryFenceHtml } from "./md-fences.ts";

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

/** The url pieces of one text node, or null when it holds no bare file URL
 *  (null keeps the original node -- and the streaming diff's block
 *  equality -- untouched). */
function splitFileUrls(content: string): MdInline[] | null {
  BARE_FILE_URL.lastIndex = 0;
  if (!BARE_FILE_URL.test(content)) return null;
  BARE_FILE_URL.lastIndex = 0;
  const out: MdInline[] = [];
  let last = 0;
  for (let m = BARE_FILE_URL.exec(content); m !== null; m = BARE_FILE_URL.exec(content)) {
    const url = trimUrlTail(m[0]);
    if (url.length <= FILE_URL_PREFIX.length) continue; // "file://" alone is not a path
    if (m.index > last) out.push({ type: "text", content: content.slice(last, m.index) });
    out.push({ type: "link", url, children: [{ type: "text", content: url }] });
    last = m.index + url.length;
  }
  if (out.length === 0) return null;
  if (last < content.length) out.push({ type: "text", content: content.slice(last) });
  return out;
}

/** Same-reference return means "nothing changed here" all the way up, so a
 *  document without file URLs costs no copy and no re-render churn. */
function mapInlines(inlines: MdInline[]): MdInline[] {
  let out: MdInline[] | null = null;
  for (let i = 0; i < inlines.length; i++) {
    const node = inlines[i]!;
    let mapped: MdInline[] | null = null;
    if (node.type === "text") {
      mapped = splitFileUrls(node.content);
    } else if (node.type === "bold" || node.type === "italic" || node.type === "strikethrough") {
      const children = mapInlines(node.children);
      if (children !== node.children) mapped = [{ ...node, children }];
    }
    // link (already routed by its href -- never nest), image and inline
    // code pass through: code is never prose.
    if (mapped !== null) {
      if (out === null) out = inlines.slice(0, i);
      out.push(...mapped);
    } else if (out !== null) {
      out.push(node);
    }
  }
  return out ?? inlines;
}

function mapBlock(block: MdBlock): MdBlock {
  switch (block.type) {
    case "heading":
    case "paragraph": {
      const children = mapInlines(block.children);
      return children === block.children ? block : { ...block, children };
    }
    case "list": {
      let changed = false;
      const items = block.items.map((item) => {
        const children = mapInlines(item.children);
        if (children === item.children) return item;
        changed = true;
        return { ...item, children };
      });
      return changed ? { ...block, items } : block;
    }
    case "blockquote": {
      const children = block.children.map(mapBlock);
      return children.every((b, i) => b === block.children[i]) ? block : { ...block, children };
    }
    case "table": {
      const mapRow = (row: MdTableRow): MdTableRow => {
        let changed = false;
        const cells = row.cells.map((cell) => {
          const children = mapInlines(cell.children);
          if (children === cell.children) return cell;
          changed = true;
          return { ...cell, children };
        });
        return changed ? { ...row, cells } : row;
      };
      const header = mapRow(block.header);
      const rows = block.rows.map(mapRow);
      return header === block.header && rows.every((r, i) => r === block.rows[i])
        ? block
        : { ...block, header, rows };
    }
    default:
      // code_block / horizontal_rule: a path in code is bytes, not a link.
      return block;
  }
}

/** Pure copy-on-change pass; the streaming parser's own prevTree stays raw
 *  (the transform is deterministic per block content, so the stable-prefix
 *  diff is unaffected). */
export function linkifyFileUrls(tree: MdDocument): MdDocument {
  const children = tree.children.map(mapBlock);
  return children.every((b, i) => b === tree.children[i]) ? tree : { ...tree, children };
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
        if (href === null || !/^file:/i.test(href)) return; // an http link stays an http link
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
