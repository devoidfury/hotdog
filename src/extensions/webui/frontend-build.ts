// The webui frontend build: an explicit Bun.build() pass over the ui tree,
// replacing the Bun HTML-import dev-server setup (`import page from
// "./ui/index.html"` + `"/": page`). The HTML-import route could not carry
// custom response headers (oven-sh/bun#16873), which is what held the CSP
// item; a real build pass hands us the bytes, so the routes can stamp them.
//
// Build timing: one build at server start, plus
// a staleness-triggered rebuild on GET / so a webui edit stays live-served
// without a restart (the posture the HTML import had). Output is memory-only
// (an outdir-less Bun.build writes nothing to disk). A rebuild failure keeps
// the last-good bundle and logs; a FIRST-build failure throws (the boot fails
// closed -- there is no last-good to fall back to).
//
// Extension seam: HOOKS.WEBUI_BUILD fires at
// every build with a mutable WebuiBuildPayload; extensions add bundle
// entrypoints and contributed static assets. A contribution whose file is
// missing/unreadable is dropped at collection with a warn log (fail closed
// for that contribution); a throwing handler is logged by the hook bus.

import { HOOKS } from "@core/hooks.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import type { CoreContext, WebuiBuildPayload } from "@core/extensions/types.ts";
import { createHash } from "node:crypto";
import { join, basename } from "node:path";
import { readFileSync, readdirSync, statSync } from "node:fs";

/** The ui directory (absolute). Source of the build entrypoints, the
 *  staleness walk, and the HTML template. */
export const WEBUI_UI_DIR = join(import.meta.dir, "ui");

/** The repo tsconfig (absolute): the build reads it explicitly so path
 *  aliases (@core/*, @utils/*, ...) and the JSX settings resolve the same
 *  no matter what cwd the daemon was started from. */
const WEBUI_TSCONFIG = join(import.meta.dir, "..", "..", "..", "tsconfig.json");

/** One served frontend byte string: a built chunk or a contributed asset. */
export interface FrontendAsset {
  bytes: string | Uint8Array;
  contentType: string;
  cacheControl: string;
}

/** A completed build: the page HTML plus every asset it (or an extension)
 *  contributes, keyed by URL path. Swapped atomically on a successful
 *  rebuild; the last-good bundle keeps serving through a failed one. */
export interface FrontendBundle {
  html: string;
  assets: Map<string, FrontendAsset>;
  /** Epoch ms stamped at build START: a source edited during the build has
   *  an mtime past this and triggers the next rebuild (conservative). */
  builtAt: number;
}

const IMMUTABLE = "public, max-age=31536000, immutable";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Content type for a path by extension; anything unknown rides
 *  application/octet-stream (a contributed asset is never sniffed into an
 *  executable type -- nosniff seals it). */
function contentTypeFor(path: string): string {
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}

/** Newest mtime under a directory tree (the staleness probe; the same
 *  stat-per-request pattern the syntax chunk route uses). */
export function newestSourceMtime(root: string): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // a vanished dir contributes nothing; the build will fail loudly
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.isFile()) {
        try {
          const m = statSync(p).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // unreadable file: the build itself will surface it
        }
      }
    }
  };
  walk(root);
  return newest;
}

/** Is a file a readable regular file? (contribution validation) */
function readableFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Collect + validate contributions. A missing/unreadable entrypoint or
 *  asset is dropped with a warn log (fail closed for that contribution);
 *  the build proceeds without it. Awaited so an async contributor's payload
 *  fills have settled before the arrays are read (notifyHooks settles once
 *  every handler has settled). */
async function collectContributions(core: CoreContext): Promise<{ entrypoints: string[]; assets: Array<{ path: string; file: string }> }> {
  const payload: WebuiBuildPayload = { uiDir: WEBUI_UI_DIR, entrypoints: [], assets: [] };
  // The hook bus catches a throwing handler per-handler and logs it, so one
  // broken extension cannot kill the build (same posture as TOOLS_REGISTER).
  await core.hooks.notifyHooks(HOOKS.WEBUI_BUILD, payload);

  const entrypoints: string[] = [];
  for (const ep of payload.entrypoints) {
    if (typeof ep === "string" && ep !== "" && readableFile(ep)) entrypoints.push(ep);
    else logger.warn(`[webui] build: dropped contributed entrypoint (not a readable file): ${JSON.stringify(ep)}`);
  }
  const assets: Array<{ path: string; file: string }> = [];
  for (const a of payload.assets) {
    // Sanitize the declared path: a clean relative segment only. URL parsing
    // already makes a traversal/absolute key unreachable from a request, but
    // a bad key never enters the map in the first place.
    const cleanPath =
      a !== null && typeof a === "object" &&
      typeof a.path === "string" && a.path !== "" &&
      !a.path.startsWith("/") && !a.path.split("/").includes("..");
    if (cleanPath && readableFile(a.file)) assets.push({ path: a.path, file: a.file });
    else logger.warn(`[webui] build: dropped contributed asset (bad path or unreadable file): ${JSON.stringify(a)}`);
  }
  return { entrypoints, assets };
}

/** Read a static file into an asset under /assets/<stem>-<hash>.<ext>.
 *  undefined when the file is unreadable (the caller has already validated). */
function staticAsset(file: string): { asset: FrontendAsset; url: string } | undefined {
  try {
    const bytes = readFileSync(file);
    const dot = file.lastIndexOf(".");
    const ext = dot === -1 ? "" : file.slice(dot);
    const stem = dot === -1 ? basename(file) : basename(file, ext);
    const hash = sha256(bytes).slice(0, 16);
    return {
      asset: { bytes, contentType: contentTypeFor(file), cacheControl: IMMUTABLE },
      url: `/assets/${stem}-${hash}${ext}`,
    };
  } catch (e: unknown) {
    logger.warn(`[webui] build: unreadable static asset ${file}: ${formatError(e)}`);
    return undefined;
  }
}

/**
 * Build the frontend bundle. Throws on a build failure (the caller decides:
 * boot fails closed; a staleness rebuild keeps the last-good). Contributions
 * are re-collected at EVERY build, so an extension's contributions are
 * dynamic per build.
 */
export async function buildFrontend(core: CoreContext): Promise<FrontendBundle> {
  const builtAt = Date.now();
  const { entrypoints: contributed, assets: contributedAssets } = await collectContributions(core);

  const result = await Bun.build({
    entrypoints: [join(WEBUI_UI_DIR, "app.tsx"), join(WEBUI_UI_DIR, "styles.css"), ...contributed],
    target: "browser",
    tsconfig: WEBUI_TSCONFIG,
  });
  if (!result.success) {
    const why = result.logs.map((l) => l.message).join("; ") || "no detail";
    throw new Error(`webui frontend build failed: ${why}`);
  }

  const assets = new Map<string, FrontendAsset>();
  const urlByStem = new Map<string, string>();

  // Bundled outputs: one per entrypoint (no splitting). Name each
  // /assets/<stem>-<hash>.<ext> from its content.
  for (const output of result.outputs) {
    const text = await output.text();
    const ext = output.path.endsWith(".css") ? ".css" : ".js";
    const stem = basename(output.path, ext);
    const hash = sha256(text).slice(0, 16);
    const url = `/assets/${stem}-${hash}${ext}`;
    assets.set(url, { bytes: text, contentType: contentTypeFor(output.path), cacheControl: IMMUTABLE });
    urlByStem.set(stem, url);
  }

  // The pre-paint theme bootstrap: a static asset (verbatim bytes, no
  // bundling -- it is plain JS with no imports), so the page runs under a
  // strict script-src 'self' with zero inline scripts.
  const bootstrap = staticAsset(join(WEBUI_UI_DIR, "theme-bootstrap.js"));
  if (bootstrap === undefined) {
    throw new Error("webui frontend build failed: ui/theme-bootstrap.js is missing or unreadable");
  }
  assets.set(bootstrap.url, bootstrap.asset);
  const bootstrapUrl = bootstrap.url;

  // Contributed static assets: served verbatim at /assets/<path> (the
  // declared path is the URL; mutable name, so a short window, not immutable).
  for (const a of contributedAssets) {
    try {
      const bytes = readFileSync(a.file);
      assets.set(`/assets/${a.path}`, {
        bytes,
        contentType: contentTypeFor(a.file),
        cacheControl: "public, max-age=30",
      });
    } catch (e: unknown) {
      logger.warn(`[webui] build: unreadable contributed asset ${a.file}: ${formatError(e)}`);
    }
  }

  const appUrl = urlByStem.get("app");
  const stylesUrl = urlByStem.get("styles");
  if (appUrl === undefined || stylesUrl === undefined) {
    throw new Error(`webui frontend build failed: expected app and styles outputs (got ${[...urlByStem.keys()].join(", ")})`);
  }

  return { html: renderHtml(appUrl, stylesUrl, bootstrapUrl), assets, builtAt };
}

/** Rewrite the HTML template's source references onto the built asset URLs.
 *  Each reference is a known exact string; a missing one is a build failure
 *  (fail closed) rather than a silently unreferenced chunk. */
function renderHtml(appUrl: string, stylesUrl: string, bootstrapUrl: string): string {
  let html = readFileSync(join(WEBUI_UI_DIR, "index.html"), "utf8");
  const swaps: Array<[string, string]> = [
    ['href="styles.css"', `href="${stylesUrl}"`],
    ['src="theme-bootstrap.js"', `src="${bootstrapUrl}"`],
    ['src="app.tsx"', `src="${appUrl}"`],
  ];
  for (const [from, to] of swaps) {
    if (!html.includes(from)) {
      throw new Error(`webui frontend build failed: index.html no longer references ${from}`);
    }
    html = html.replace(from, to);
  }
  return html;
}
