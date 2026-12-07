/// <reference lib="dom" />
// The session route's half of in-body links: a bare `#/session/<id>[#<n>]` in
// prose becomes an anchor the click sink routes, the way file-links' pass turns
// a bare file:// URL into an openable one. Two rules live here: the autolink
// matches only the session-id alphabet (hostile prose stays text, never a dead
// anchor), and an EXPLICIT markdown link to a broken route still renders so the
// sink can refuse it with the reason -- the honest path for text typed on
// purpose. The tree walk itself is prose-links'.

import { type MdDocument } from "@utils/md-parser.ts";
import { linkifyBareUrls, type BareUrlPass } from "./prose-links.ts";
import { renderFileLinkedBlocks, renderFileLinkedMd } from "./file-links.ts";

// Core's SESSION_ID_RE alphabet, mirrored. The GATE still decides; this only
// keeps prose from growing an anchor that can only be refused.
const BARE_SESSION_ROUTE = /#\/session\/[a-zA-Z0-9][a-zA-Z0-9._-]*(?:#[0-9]+)?/g;

const SESSION_PASS: BareUrlPass = {
  pattern: BARE_SESSION_ROUTE,
  // The pattern cannot produce a partial match: the href is the text.
  href: (raw) => raw,
};

export function linkifySessionRoutes(tree: MdDocument): MdDocument {
  return linkifyBareUrls(tree, SESSION_PASS);
}

/** The transcript's prose render route: the session pass over the file pass. */
export function renderSessionLinkedMd(tree: MdDocument): string {
  return renderFileLinkedMd(linkifySessionRoutes(tree));
}

export function renderSessionLinkedBlocks(tree: MdDocument, from: number, to?: number): string {
  return renderFileLinkedBlocks(linkifySessionRoutes(tree), from, to);
}