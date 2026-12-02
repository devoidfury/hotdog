// Webui lazy-tokenizer chunk route (src/extensions/webui/syntax-route.ts):
// the fixed-manifest allowlist, the plain-404 doctrine for every path game,
// the verb gate, the sibling-import rewrite, and the dev-liveness branches
// (mtime invalidation, vanished source) driven through the test resolver
// with a temp file. Own listener, port 0; the daemon's :3001 is untouched.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { syntaxChunkRoutes } from "@extensions/webui/syntax-route.ts";
import { SYNTAX_MANIFEST } from "@utils/syntax/index.ts";
import { TMP_PARENT } from "../mocks/io.ts";

const served: { stop(): void }[] = [];

function listen(routes: Record<string, (req: Request) => Response>): string {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: { "/": () => new Response("page"), ...routes },
    fetch: () => new Response("Not found", { status: 404 }),
  });
  served.push(s);
  return `http://127.0.0.1:${s.port}`;
}

afterAll(() => {
  for (const s of served.splice(0)) s.stop();
});

describe("GET /syntax/<slug>.js (manifest allowlist)", () => {
  const base = listen(syntaxChunkRoutes());

  it("serves every manifest slug as transpiled ESM with its def", async () => {
    for (const entry of SYNTAX_MANIFEST) {
      const res = await fetch(`${base}/syntax/${entry.slug}.js`);
      expect(res.status, entry.slug).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("public, max-age=30");
      const body = await res.text();
      expect(body, `${entry.slug}: ESM export`).toContain("export");
      expect(body, `${entry.slug}: def lang`).toContain(`"${entry.lang}"`);
      expect(body, `${entry.slug}: no TS left`).not.toContain(": SyntaxRun");
      expect(body, `${entry.slug}: no type-only import left`).not.toContain("index.ts");
    }
  });

  it("rewrites def sibling imports onto the route (allowlisted chunk graph)", async () => {
    const cases: [string, string][] = [
      ["ini", "toml"],
      ["typescript", "javascript"],
      ["xml", "html"],
    ];
    for (const [slug, dep] of cases) {
      const body = await (await fetch(`${base}/syntax/${slug}.js`)).text();
      expect(body, `${slug}: import rewritten`).toContain(`from "/syntax/${dep}.js"`);
      expect(body, `${slug}: raw ts specifier gone`).not.toContain(`./${dep}.ts`);
      // The dependency itself is a real served chunk.
      expect((await fetch(`${base}/syntax/${dep}.js`)).status).toBe(200);
    }
  });

  it("404s unknown slugs, path games, encodings and case -- plain body, never an error", async () => {
    const paths = [
      "/syntax/nothere.js",
      "/syntax/Shell.js", // uppercase variant of a real slug
      "/syntax/SHELL.js",
      "/syntax/shell.ts", // wrong extension
      "/syntax/shell", // no extension
      "/syntax/../index.js",
      "/syntax/%2e%2e/index.js",
      "/syntax/..%2findex.js",
      "/syntax/%2e%2e%2findex.js",
      "/syntax/a/b.js", // nested path
      "/syntax//shell.js",
      "/syntax/.js",
      "/syntax/constructor.js", // prototype-shadow name is not a slug
      "/syntax/toString.js",
      "/syntax/%00shell.js",
    ];
    for (const p of paths) {
      const res = await fetch(base + p);
      expect(res.status, p).toBe(404);
      // The plain catch-all body -- no stack, no JSON error, no listing.
      expect(await res.text(), p).toBe("Not found");
    }
  });

  it("serves GET and HEAD only; other verbs get the plain 404", async () => {
    const head = await fetch(`${base}/syntax/shell.js`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    const get = await fetch(`${base}/syntax/shell.js`);
    const body = await get.text();
    expect(Number(head.headers.get("content-length"))).toBe(body.length);
    expect(await head.text()).toBe("");
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await fetch(`${base}/syntax/shell.js`, { method });
      expect(res.status, method).toBe(404);
      expect(await res.text(), method).toBe("Not found");
    }
  });
});

describe("dev liveness (mtime invalidation, vanished source)", () => {
  const dir = mkdtempSync(join(TMP_PARENT ?? tmpdir(), "syntax-route-"));
  const src = join(dir, "ghost.ts");
  const ghost = (slug: string): URL | undefined => (slug === "ghost" ? pathToFileURL(src) : undefined);
  const base = listen(syntaxChunkRoutes(ghost));

  it("re-serves edited bytes (mtime flip) and 404s cleanly when the file vanishes", async () => {
    // The marker is a STRING (comments do not survive transpile): the body
    // carries `"ghost", marker: "<phase>"` and the flip is observable.
    const write = (marker: string): void => {
      writeFileSync(
        src,
        `export const GHOST_SYNTAX = { lang: "ghost", marker: "${marker}", tokenize: (t: string) => [{ type: "default", text: t }] };\n`,
      );
    };
    write("alpha");
    const first = await (await fetch(`${base}/syntax/ghost.js`)).text();
    expect(first).toContain("alpha");
    // Same-second edits still flip: bump mtime explicitly (the check is the
    // source's own mtimeMs, so the file IS the invalidation).
    write("beta");
    utimesSync(src, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    const after = await (await fetch(`${base}/syntax/ghost.js`)).text();
    expect(after).toContain("beta");
    rmSync(src);
    const gone = await fetch(`${base}/syntax/ghost.js`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toBe("Not found");
    // The stale cached body is dropped, not silently kept serving alpha.
    write("gamma");
    utimesSync(src, new Date(Date.now() + 6000), new Date(Date.now() + 6000));
    expect(await (await fetch(`${base}/syntax/ghost.js`)).text()).toContain("gamma");
  });

  it("a resolver that carries nothing 404s every path (empty allowlist shape)", async () => {
    const empty = listen(syntaxChunkRoutes(() => undefined));
    const res = await fetch(`${empty}/syntax/shell.js`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not found");
  });
});
