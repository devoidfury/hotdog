# webui

The Web UI for agent interaction: login, chat, session management, the file
workbench, and the settings panel. Served by `hotdog webui` on
`webui.port` (default 3000, loopback by default).

The frontend is a real `Bun.build()` pass over `ui/`, not Bun's HTML-import
dev server. That separation is what lets every served response carry real
headers -- the HTML-import route could not attach custom headers at all
([oven-sh/bun#16873](https://github.com/oven-sh/bun/issues/16873)), which is
what held the Content-Security-Policy item. The rationale lives in the
sections below; the CSP directives were verified empirically against a
headless Chromium (dynamic import, fetch, same-origin WS, style attributes).

## The build step

`createWebuiServer()` runs one `Bun.build()` over `ui/app.tsx` +
`ui/styles.css` (+ anything extensions contribute -- see below) before the
first listener binds. Output is memory-only; nothing is written to disk.

- **Boot is fail-closed**: a build failure rejects `createWebuiServer` (the
  subcommand handler turns the throw into exit code 1). A broken checkout
  fails loudly instead of serving a broken page.
- **Edits stay live**: every `GET /` checks source staleness (a recursive
  mtime walk of `ui/`, the same stat-per-request pattern the syntax chunk
  route uses) and rebuilds when a source file is newer than the served
  bundle. This preserves the live-edit workflow the HTML import had.
- **A failed rebuild keeps the last-good bundle** and logs; it never takes
  the listener down. A retry guard skips re-attempts until the source mtime
  moves again, so a persistently broken tree logs once, not per request.
- Asset names are content-hashed (`/assets/<name>-<hash>.<ext>`), so a
  rebuild changes the name and the regenerated HTML points at the new one;
  old names simply stop being referenced. A page load in flight across a
  rebuild can 404 on an old asset name -- a refresh fixes it.

## The route table

| Route | Method | Serves | Cache |
|-------|--------|--------|-------|
| `/` | GET/HEAD | the built `index.html` (references rewritten to hashed asset URLs) | `no-cache` |
| `/assets/*` | GET/HEAD | built JS/CSS chunks + contributed static assets, content-hashed names | `public, max-age=31536000, immutable` |
| `/syntax/<slug>.js` | GET/HEAD | lazy tokenizer chunks; fixed-manifest allowlist (unchanged) | `public, max-age=30` (dev-mutable) |
| `/export/<sessionId>` | GET/HEAD | raw JSONL session log download (token-gated) | -- |
| `/download/<path>` | GET/HEAD | workspace file download (token-gated; `?inline=1` for the image allow-list) | -- |
| `/upload/<path>` | POST | workspace file upload (token-gated) | -- |
| `/verify` | GET | token validation | -- |
| `/login` | POST | API-key login (throttled) | -- |
| `/ws` | upgrade | the session WebSocket (same-origin gated) | -- |
| `/solve/*`, `/tiles/*` | per the service | the DDG captcha solve page, mounted from the `web-search` service as-is | -- |

The WS upgrade, upload, file, and solveService routes keep their current
semantics byte-for-byte; the solveService responses belong to the web-search
extension and are mounted as-is (the webui never rewrites another extension's
responses).

## The header set

Every response for `/`, `/assets/*`, and `/syntax/*` carries:

```
X-Content-Type-Options: nosniff
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'
Referrer-Policy: no-referrer
```

The webui's JSON/download/upload routes and the 404 catch-all carry
`X-Content-Type-Options: nosniff` alone ("nosniff everywhere served").

Per-directive notes (each verified against headless Chromium; see the design
doc):

- `script-src 'self'` -- the bundle, syntax chunks, and the pre-paint theme
  bootstrap (`ui/theme-bootstrap.js`) are all same-origin external JS. The
  bootstrap used to be an inline `<script>`; it moved external so the page
  runs under a strict CSP with **zero inline scripts**. No `eval`/`new
  Function`/inline event handlers anywhere in the ui tree.
- `style-src 'self' 'unsafe-inline'` -- **the one named exception.** The jsx
  runtime serializes `style` objects to inline style attributes (editor line
  offsets, selection positions, theme swatches), and `'self'` alone blocks
  them. The app uses no `<style>` elements, so the allowance is
  attribute-only in practice. A jsx-runtime change to apply styles via CSSOM
  would let this drop to `'self'`.
- `connect-src 'self'` -- covers `fetch` and the same-origin WebSocket
  upgrade (Chromium matches `ws://same-host:port` under `'self'`). No
  `ws:`/`wss:` wildcards: the `/ws` route's own same-origin gate is the real
  boundary.
- `img-src`/`font-src 'self' data:` -- `/download` inline images + `data:`
  URIs; fonts are `data:`-inlined inside the built CSS.
- `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`,
  `object-src 'none'` -- hardening. The login form calls `preventDefault`
  (never submits natively), so `form-action 'none'` is safe.

## The extension hook seam: `WEBUI_BUILD`

`HOOKS.WEBUI_BUILD` (`"webui:build"`) fires at **every** frontend build (boot
+ each staleness rebuild) with a mutable payload, mirroring how
`TOOLS_REGISTER` handlers mutate their registry:

```ts
interface WebuiBuildPayload {
  /** The webui extension's ui directory (absolute). */
  uiDir: string;
  /** Extra bundle entrypoints (absolute paths). Each is bundled alongside
   *  the app and lands as its own /assets/<name>-<hash>.js chunk. */
  entrypoints: string[];
  /** Static asset contributions, served verbatim (no bundling) at
   *  /assets/<path>. `file` is the source file on disk. */
  assets: Array<{ path: string; file: string }>;
}
```

An extension contributes by mutating the payload in its handler:

```ts
[HOOKS.WEBUI_BUILD]: (payload) => {
  payload.entrypoints.push(join(import.meta.dir, "my-panel.tsx"));
  payload.assets.push({ path: "my-data.json", file: join(import.meta.dir, "data.json") });
},
```

**What an extension CAN contribute:** extra bundle entrypoints (its own UI
chunk) and static assets served under `/assets/`.

**What it CANNOT, and why:**

- *Arbitrary server middleware / route injection* -- no justified need; the
  webui's route table stays closed.
- *HTML/script-tag injection into the page* -- a larger surface than the seam
  is for; wiring a contributed chunk into the page is future work.
- *Aliases and build transforms* -- `Bun.build()` has no alias option, and a
  transform means exposing Bun plugins (build-time code execution), a much
  larger surface than an entrypoint. An extension needing a transform can
  pre-process its own file and contribute the output as an entrypoint.

**Failure posture:**

- A contribution whose file is missing or unreadable is **dropped at
  collection** with a warn log; the build proceeds without it (fail closed
  for that contribution, the server is unaffected).
- A contributed entry that breaks `Bun.build()` (e.g. a syntax error) fails
  the build: the last-good bundle keeps serving if one exists, otherwise the
  boot fails closed.
- A throwing hook handler is logged by the hook bus (per-handler, like every
  hook); its contributions are simply absent.
