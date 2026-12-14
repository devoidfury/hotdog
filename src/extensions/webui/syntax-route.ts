// Lazy tokenizer chunk route: GET /syntax/<slug>.js on the webui listener,
// the sibling of the DDG solve-page mount (server.ts): the client bundle
// ships zero tokenizer bodies, and ensureTokenizer's computed-specifier
// import() fetches exactly one of these per language, on demand.
//
// Allowlist: the fixed manifest plus the fixed shared-module set the defs
// import (both in @utils/syntax/index.ts). The request path only ever
// feeds a Map lookup -- an unknown slug (traversal, dot-dot, percent-encoded
// anything, uppercase, nested paths) is a plain 404 with the same body the
// catch-all fetch handler gives, and no such string is ever composed into a
// filesystem path. A def that imports a sibling def rewrites its specifier
// to /syntax/<dep>.js, itself allowlisted.
//
// Auth audit: the page route this replaces ("/", the webui HTML plus its
// bundle) is served UNAUTHENTICATED -- login gates the app's data paths,
// not the static bytes. A chunk is the same tokenizer bytes that used to
// ride inside that unauthenticated bundle, so the chunk route matches the
// page posture: unauthenticated, nothing more, nothing less.
//
// The bytes are DEV-MUTABLE: the transpile cache invalidates on source
// mtime every request (one stat per request, cheap next to a tokenize), so a
// webui edit is live-served without a restart. Cache-Control stays modest
// for the same reason -- we never promise immutable bytes.

import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { syntaxDefSourceUrl } from "@utils/syntax/index.ts";
import { SECURITY_HEADERS } from "./security-headers.ts";

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });

/** slug -> last transpiled body + the source mtime it came from. Process
 * scope: survives listener rebinds, dies with the process, honest per-slug. */
const CHUNKS = new Map<string, { mtimeMs: number; code: string }>();

/** A def's sibling imports (`from "./toml.ts"`) ride the chunk graph as
 * route paths; only allowlisted slugs are rewritten (anything else keeps
 * its specifier and fails its own fetch -- the allowlist never widens). */
function rewriteChunkImports(code: string): string {
  return code.replace(
    /\b(from|import)\s*"(\.\/([a-z0-9][a-z0-9-]*)\.ts)"/g,
    (whole, keyword: string, _spec: string, slug: string) =>
      syntaxDefSourceUrl(slug) !== undefined ? `${keyword} "/syntax/${slug}.js"` : whole,
  );
}

/** The transpiled ESM body for an allowlisted slug, undefined for anything
 * the resolver does not carry or a source file that vanished. */
function chunkBody(slug: string, sourceFor: (slug: string) => URL | undefined): string | undefined {
  const sourceUrl = sourceFor(slug);
  if (sourceUrl === undefined) return undefined;
  const path = fileURLToPath(sourceUrl);
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const hit = CHUNKS.get(slug);
    if (hit !== undefined && hit.mtimeMs === mtimeMs) return hit.code;
    const code = rewriteChunkImports(transpiler.transformSync(readFileSync(path, "utf8"), "ts"));
    CHUNKS.set(slug, { mtimeMs, code });
    return code;
  } catch {
    // Source gone (or unreadable): drop any cached copy and 404 plainly.
    CHUNKS.delete(slug);
    return undefined;
  }
}

/** The slug half of the request path, and only a clean allowlisted one:
 * exactly /syntax/<slug>.js, nothing else. No decoding, no normalization:
 * whatever the URL pathname holds must be a resolver key verbatim. */
function allowlistedSlug(pathname: string, sourceFor: (slug: string) => URL | undefined): string | undefined {
  if (!pathname.startsWith("/syntax/")) return undefined;
  const rest = pathname.slice("/syntax/".length);
  if (!rest.endsWith(".js")) return undefined;
  const slug = rest.slice(0, -".js".length);
  return sourceFor(slug) !== undefined ? slug : undefined;
}

function notFound(): Response {
  // Same plain body as the webui server's catch-all fetch 404 -- a slug
  // game gets "Not found", never an error page or a stack.
  return new Response("Not found", { status: 404 });
}

function syntaxChunkResponse(req: Request, sourceFor: (slug: string) => URL | undefined): Response {
  const slug = allowlistedSlug(new URL(req.url).pathname, sourceFor);
  if (slug === undefined) return notFound();
  const code = chunkBody(slug, sourceFor);
  if (code === undefined) return notFound();
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "Content-Type": "application/javascript; charset=utf-8",
    // Dev-mutable bytes: a short window, never immutable. (The first-line
    // refetch guard is the in-page registry: a loaded tokenizer answers
    // getTokenizer with zero network; this covers fresh page loads.)
    "Cache-Control": "public, max-age=30",
  };
  if (req.method === "HEAD") {
    return new Response(null, { status: 200, headers: { ...headers, "Content-Length": String(new Blob([code]).size) } });
  }
  return new Response(code, { status: 200, headers });
}

/** Route to spread into the webui Bun.serve routes map. GET/HEAD only: any
 * other method gets the same plain 404 the catch-all fetch gives (this
 * Bun.serve build has no method-prefixed route keys, so the verb gate
 * lives here). The source resolver defaults to the manifest allowlist --
 * the server always rides the default; the parameter exists so a test can
 * drive the vanished-file and mtime-invalidation branches with a temp
 * file. Request bytes never reach it: only allowlisted slug keys do. */
export function syntaxChunkRoutes(
  sourceFor: (slug: string) => URL | undefined = syntaxDefSourceUrl,
): Record<string, (req: Request) => Response> {
  return {
    "/syntax/*": (req) =>
      req.method === "GET" || req.method === "HEAD" ? syntaxChunkResponse(req, sourceFor) : notFound(),
  };
}
