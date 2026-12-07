// The webui hash route: `#/session/<sessionId>` and
// `#/session/<sessionId>#<entryIndex>`, a fragment that moves the pane inside
// the already-loaded page. The entry index is a FULL-LOG position -- the
// append-only coordinate the image stubs and the replay cursor already live
// in -- so it names a message inside any sub-session and stays valid as the
// session grows. Parsing touches no path; the id gate is core's.
//
// The login handoff token rides the SAME fragment (`#tok=...`), so ONE parser
// reads both halves; splitRoute owns where a route may start.

// The leaf, not session-log.ts: the client bundle transpiles for the browser
// and cannot carry that module's sqlite-backed index.
import { isSafeSessionId } from "@core/session/session-id.ts";

/** The route's path text, as it appears after the fragment's `#`. */
const ROUTE_HEAD = "/session/";

export interface SessionRoute {
  sessionId: string;
  /** Full-log entry index of the anchored message, or null for "the session". */
  entryIndex: number | null;
}

export type RouteRead = { ok: true; route: SessionRoute } | { ok: false; reason: string };

export interface WebuiHash {
  /** The desktop handoff token, or null. */
  token: string | null;
  /** The route the fragment names; null when it names none or names a broken
   *  one (then routeError carries the honest word). */
  route: SessionRoute | null;
  routeError: string | null;
}

const NO_HASH: WebuiHash = { token: null, route: null, routeError: null };

/** Split the fragment into the query text before the route and the route text
 *  itself. The route must begin the fragment or sit behind a `#`: a `/session/`
 *  INSIDE a token value is a token value. */
function splitRoute(body: string): { query: string; routeText: string | null } {
  if (body.startsWith(ROUTE_HEAD)) return { query: "", routeText: body };
  const at = body.indexOf(`#${ROUTE_HEAD}`);
  if (at === -1) return { query: body, routeText: null };
  return { query: body.slice(0, at), routeText: body.slice(at + 1) };
}

/** Parse the route text (everything from `/session/` on). The id is NEVER
 *  percent-decoded: its alphabet is already URL-safe, so decoding here would
 *  only invent a second meaning for the same bytes. */
function parseRouteText(text: string): RouteRead {
  const rest = text.slice(ROUTE_HEAD.length);
  const anchorAt = rest.indexOf("#");
  const sessionId = anchorAt === -1 ? rest : rest.slice(0, anchorAt);
  const anchor = anchorAt === -1 ? null : rest.slice(anchorAt + 1);
  if (!isSafeSessionId(sessionId)) {
    return { ok: false, reason: `Not a session link: ${JSON.stringify(sessionId.slice(0, 80))} is not a session id.` };
  }
  if (anchor === null) return { ok: true, route: { sessionId, entryIndex: null } };
  // Digits only, and a safe integer: the index reaches a server-side slice.
  if (!/^[0-9]+$/.test(anchor) || !Number.isSafeInteger(Number(anchor))) {
    return { ok: false, reason: `Not a session link: ${JSON.stringify(anchor.slice(0, 40))} is not an entry index.` };
  }
  return { ok: true, route: { sessionId, entryIndex: Number(anchor) } };
}

/** Read both halves of a location hash (anything but a fragment reads empty,
 *  including the undefined a hand-written caller can pass). */
export function readWebuiHash(hash: string): WebuiHash {
  if (typeof hash !== "string" || !hash.startsWith("#")) return NO_HASH;
  const { query, routeText } = splitRoute(hash.slice(1));
  const token = new URLSearchParams(query).get("tok");
  if (routeText === null) return { token: token || null, route: null, routeError: null };
  const read = parseRouteText(routeText);
  return read.ok
    ? { token: token || null, route: read.route, routeError: null }
    : { token: token || null, route: null, routeError: read.reason };
}

/** The href form of a route (what a body link carries and what the bar shows). */
export function buildSessionHash(sessionId: string, entryIndex: number | null): string {
  return `#${ROUTE_HEAD}${sessionId}${entryIndex === null ? "" : `#${entryIndex}`}`;
}

/** The route an href names, or null when the href is not one: fragment-only,
 *  and only the `/session/` shape. An absolute URL carrying the same fragment
 *  is deliberately NOT matched here -- the browser loads it and the boot path
 *  reads the route, which is the deep-link surface anyway. */
export function sessionHrefToRoute(href: string): RouteRead | null {
  if (!href.startsWith("#")) return null;
  const body = href.slice(1);
  return body.startsWith(ROUTE_HEAD) ? parseRouteText(body) : null;
}

/** The fragment minus the handoff token: what a scrub rewrites the bar to.
 *  The route half survives (a deep link is not a secret); the token does not. */
export function hashWithoutToken(hash: string): string {
  if (typeof hash !== "string" || !hash.startsWith("#")) return "";
  const { routeText } = splitRoute(hash.slice(1));
  return routeText === null ? "" : `#${routeText}`;
}

/** The live fragment, or "" off a browser: non-browser hosts (the dom-helper
 *  tests, the CLI) have no bare `location`, and a bare reference would throw
 *  before anything renders (login.tsx's boot path assumes the same). */
export function currentHash(): string {
  return typeof location === "undefined" ? "" : location.hash;
}

/** Point the address bar at a fragment WITHOUT navigating. replaceState, not
 *  an assignment: no history entry, so Back never lands on a fragment the view
 *  cannot re-open. Silent off a browser and on a blocked history write -- the
 *  bar is a convenience, the view is the fact. */
export function writeSessionHash(hash: string): void {
  if (typeof history === "undefined" || typeof location === "undefined") return;
  try {
    history.replaceState(null, "", hash);
  } catch {
    // Storage/history blocked: the pane still moves, the bar just lies.
  }
}