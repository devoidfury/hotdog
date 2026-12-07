/// <reference lib="dom" />
// Bare-URL linkification over a PARSED markdown tree: the copy-on-change pass
// both in-body link families ride (file:// paths in file-links.ts, the webui
// session hash route in session-links.ts). One walk, two patterns -- the
// rules that make it safe live HERE once: it descends prose only (inline code
// and code blocks are bytes, never links), it never nests inside an existing
// link, and a document without a match comes back as the SAME tree object, so
// the streaming diff's block equality and the render cache see no change.

import type { MdBlock, MdDocument, MdInline, MdTableRow } from "@utils/md-parser.ts";

export interface BareUrlPass {
  /** Global pattern scanned over each text node; the whole match is the
   *  candidate URL. Must match at least one character (a zero-width match
   *  would spin the scan below forever). */
  pattern: RegExp;
  /** The href a raw match becomes, or null to leave that text as prose. */
  href: (raw: string) => string | null;
}

/** The url pieces of one text node, or null when it holds no candidate (null
 *  keeps the original node -- and the streaming diff's block equality --
 *  untouched). A rejected match stays TEXT: `last` does not move past it, so
 *  the following slice carries it verbatim. */
function splitBareUrls(content: string, pass: BareUrlPass): MdInline[] | null {
  pass.pattern.lastIndex = 0;
  if (!pass.pattern.test(content)) return null;
  pass.pattern.lastIndex = 0;
  const out: MdInline[] = [];
  let last = 0;
  for (let m = pass.pattern.exec(content); m !== null; m = pass.pattern.exec(content)) {
    const url = pass.href(m[0]);
    if (url === null) continue;
    if (m.index > last) out.push({ type: "text", content: content.slice(last, m.index) });
    out.push({ type: "link", url, children: [{ type: "text", content: url }] });
    // The href is a PREFIX of the match: whatever tail the pass did not take
    // (the file pass trims sentence punctuation) rides on as text after it.
    last = m.index + url.length;
  }
  if (out.length === 0) return null;
  if (last < content.length) out.push({ type: "text", content: content.slice(last) });
  return out;
}

/** Same-reference return means "nothing changed here" all the way up, so a
 *  document without a candidate costs no copy and no re-render churn. */
function mapInlines(inlines: MdInline[], pass: BareUrlPass): MdInline[] {
  let out: MdInline[] | null = null;
  for (let i = 0; i < inlines.length; i++) {
    const node = inlines[i]!;
    let mapped: MdInline[] | null = null;
    if (node.type === "text") {
      mapped = splitBareUrls(node.content, pass);
    } else if (node.type === "bold" || node.type === "italic" || node.type === "strikethrough") {
      const children = mapInlines(node.children, pass);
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

function mapBlock(block: MdBlock, pass: BareUrlPass): MdBlock {
  switch (block.type) {
    case "heading":
    case "paragraph": {
      const children = mapInlines(block.children, pass);
      return children === block.children ? block : { ...block, children };
    }
    case "list": {
      let changed = false;
      const items = block.items.map((item) => {
        const children = mapInlines(item.children, pass);
        if (children === item.children) return item;
        changed = true;
        return { ...item, children };
      });
      return changed ? { ...block, items } : block;
    }
    case "blockquote": {
      const children = block.children.map((b) => mapBlock(b, pass));
      return children.every((b, i) => b === block.children[i]) ? block : { ...block, children };
    }
    case "table": {
      const mapRow = (row: MdTableRow): MdTableRow => {
        let changed = false;
        const cells = row.cells.map((cell) => {
          const children = mapInlines(cell.children, pass);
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
      // code_block / horizontal_rule: bytes in a fence are bytes, not a link.
      return block;
  }
}

/** Pure copy-on-change pass; the streaming parser's own prevTree stays raw
 *  (the transform is deterministic per block content, so the stable-prefix
 *  diff is unaffected). */
export function linkifyBareUrls(tree: MdDocument, pass: BareUrlPass): MdDocument {
  const children = tree.children.map((b) => mapBlock(b, pass));
  return children.every((b, i) => b === tree.children[i]) ? tree : { ...tree, children };
}