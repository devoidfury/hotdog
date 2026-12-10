// The webui's response security headers. One home so the page route, the
// asset route, and the syntax chunk route all stamp the SAME set (the
// HTML-import route they replace could not attach custom headers at all --
// oven-sh/bun#16873 -- which is why the CSP item was held).
//
// The CSP is verified against headless Chromium:
//  - script-src 'self': the bundle, syntax chunks, and the theme bootstrap
//    are all same-origin external JS; the pre-paint theme script moved
//    external (ui/theme-bootstrap.js), so the page has ZERO inline scripts.
//  - style-src 'self' 'unsafe-inline': the jsx runtime serializes style
//    objects to inline style attributes (editor line offsets, selection
//    positions, theme swatches), and 'self' alone blocks them. The app uses
//    no <style> elements, so the allowance is attribute-only in practice.
//  - connect-src 'self': covers fetch and the same-origin WS upgrade.
//  - img-src/font-src 'self' data:: /download inline images + data: URIs;
//    fonts are data:-inlined inside the built CSS.
//  - default-src 'none' + frame-ancestors/base-uri/form-action/object-src:
//    strict baseline; the login form preventDefaults (never submits natively).

export const WEBUI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");

/** The full set for the page and the bytes it loads (/, /assets/*,
 *  /syntax/*). Spread into a Response init alongside the route's own
 *  content-type/cache-control. The webui's JSON/download/upload routes and
 *  the 404 catch-all carry `X-Content-Type-Options: nosniff` alone (see the
 *  withNosniff wrapper in server.ts) -- no CSP on non-page responses. */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": WEBUI_CSP,
  "Referrer-Policy": "no-referrer",
};
