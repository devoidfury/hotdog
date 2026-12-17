// WebUI frontend build + serving: the Bun.build() route table, the security
// header set (the CSP item the HTML-import route could not carry,
// oven-sh/bun#16873), and the WEBUI_BUILD extension seam. Own listeners,
// port 0; every server this file boots is disposed at file end.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { createWebuiServer as createWebuiServerServed } from "@extensions/webui/server.ts";
import { buildFrontend, newestSourceMtime, WEBUI_UI_DIR } from "@extensions/webui/frontend-build.ts";
import { WEBUI_CSP } from "@extensions/webui/security-headers.ts";
import { createHooks, HOOKS } from "@core/hooks.ts";
import type { WebuiBuildPayload } from "@core/extensions/types.ts";
import { createBaseMockCore } from "../test-helpers.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { logger } from "@utils/logger.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);

const served: Array<{ dispose(): void }> = [];
async function createWebuiServer(
  ...args: Parameters<typeof createWebuiServerServed>
): Promise<Awaited<ReturnType<typeof createWebuiServerServed>>> {
  const result = await createWebuiServerServed(...args);
  served.push(result);
  return result;
}
afterAll(() => {
  for (const webui of served.splice(0)) webui.dispose();
});

function createMockCore(hooks?: ReturnType<typeof createHooks>) {
  return createBaseMockCore({
    // The base helper types `hooks` for a shallow mock; a real HookSystem is
    // what production hands the server, so cast it through (the field is only
    // read as notifyHooks/notifyHooksAsync).
    ...(hooks ? { hooks: hooks as any } : {}),
    config: {
      websocket: { sessionTimeoutMin: 30, questionTimeoutSecs: 300, questionStrategy: "wait" },
      webui: {},
    },
    resolved: {
      profilesPath: "./config/profiles",
      maxToolCallsPerIteration: 10,
      toolRetryDelay: 1,
    },
    createLlmClient: ((overrides?: Record<string, unknown>) =>
      new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240,
        roleMapping: "system-first",
        roleMappingRegistry: testRoleReg,
        baseUrl: "http://localhost:8000",
        apiKey: "test-key",
        chatTimeoutSecs: 30,
        maxRetries: 3,
        ...overrides,
      })) as any,
  }) as any;
}

const TMP_DIRS: string[] = [];
function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_PARENT, prefix));
  TMP_DIRS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The header set every page/asset/chunk response must carry. */
function expectSecurityHeaders(headers: Headers, what: string): void {
  expect(headers.get("x-content-type-options"), `${what}: nosniff`).toBe("nosniff");
  expect(headers.get("referrer-policy"), `${what}: referrer-policy`).toBe("no-referrer");
  const csp = headers.get("content-security-policy");
  expect(csp, `${what}: CSP present`).toBe(WEBUI_CSP);
  expect(csp, `${what}: CSP has frame-ancestors 'none'`).toContain("frame-ancestors 'none'");
  expect(csp, `${what}: CSP has script-src 'self'`).toContain("script-src 'self'");
}

describe("webui frontend serving: headers + bundle", () => {
  let baseUrl = "";

  async function start(): Promise<void> {
    const result = await createWebuiServer(createMockCore(), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    baseUrl = `http://127.0.0.1:${result.server.port}`;
  }

  it("GET / carries the full security set and no-cache", async () => {
    await start();
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expectSecurityHeaders(res.headers, "/");
    const html = await res.text();
    expect(html).toContain("<title>hotdog</title>");
  });

  it("the served page has NO inline script (the script-src 'self' contract)", async () => {
    await start();
    const html = await (await fetch(`${baseUrl}/`)).text();
    // Every <script> must carry a src= (the theme bootstrap + the module
    // bundle); an inline <script> would be blocked by the CSP and is a bug.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    // And the two external scripts are the bootstrap (classic) + the app (module).
    expect(html).toContain('src="/assets/theme-bootstrap-');
    expect(html).toMatch(/<script type="module" src="\/assets\/app-/);
  });

  it("the built bundle is served: the page's module script loads as JS", async () => {
    await start();
    const html = await (await fetch(`${baseUrl}/`)).text();
    const appSrc = html.match(/<script type="module" src="([^"]+)"/)?.[1];
    expect(appSrc).toBeDefined();
    const res = await fetch(`${baseUrl}${appSrc}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    // Immutable: the name is content-hashed, so it never changes in place.
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expectSecurityHeaders(res.headers, "asset chunk");
    const body = await res.text();
    expect(body.length).toBeGreaterThan(1000);
  });

  it("the stylesheet asset carries the full set + immutable", async () => {
    await start();
    const html = await (await fetch(`${baseUrl}/`)).text();
    const cssSrc = html.match(/<link rel="stylesheet" href="([^"]+)"/)?.[1];
    expect(cssSrc).toBeDefined();
    const res = await fetch(`${baseUrl}${cssSrc}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expectSecurityHeaders(res.headers, "stylesheet");
  });

  it("the syntax chunk carries the full set + its dev-mutable window", async () => {
    await start();
    const res = await fetch(`${baseUrl}/syntax/shell.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    // The chunk route keeps its own short window (dev-mutable bytes).
    expect(res.headers.get("cache-control")).toBe("public, max-age=30");
    expectSecurityHeaders(res.headers, "syntax chunk");
  });

  it("an unknown asset name is the plain 404, and data routes get nosniff", async () => {
    await start();
    const missing = await fetch(`${baseUrl}/assets/nope-deadbeef.js`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("Not found");

    // "nosniff everywhere served": the JSON routes carry it too.
    const verify = await fetch(`${baseUrl}/verify`);
    expect(verify.status).toBe(401);
    expect(verify.headers.get("x-content-type-options")).toBe("nosniff");
    const notFound = await fetch(`${baseUrl}/nope`);
    expect(notFound.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("WEBUI_BUILD extension seam", () => {
  it("a contributed build entrypoint appears in the built bundle", async () => {
    const dir = tmpDir("hotdog-webui-seam-");
    const entry = join(dir, "contributed.ts");
    const marker = "hotdog-seam-marker-9f3c7e";
    writeFileSync(entry, `export const SEAM_MARKER = "${marker}";\n`);

    const hooks = createHooks();
    hooks.on(HOOKS.WEBUI_BUILD, (payload: WebuiBuildPayload) => {
      payload.entrypoints.push(entry);
    });

    const bundle = await buildFrontend(createMockCore(hooks));
    // The contributed entry lands as its own /assets/<stem>-<hash>.js chunk
    // carrying the marker (entry exports survive tree-shaking: an entry is a
    // bundle root).
    let found = false;
    for (const [url, asset] of bundle.assets) {
      if (!url.endsWith(".js")) continue;
      const text = typeof asset.bytes === "string" ? asset.bytes : new TextDecoder().decode(asset.bytes);
      if (text.includes(marker)) {
        found = true;
        expect(asset.cacheControl).toBe("public, max-age=31536000, immutable");
      }
    }
    expect(found).toBe(true);
  });

  it("a contributed static asset is served verbatim at its declared path", async () => {
    const dir = tmpDir("hotdog-webui-seamasset-");
    const file = join(dir, "extra.js");
    const marker = "hotdog-seam-asset-marker-2b8d";
    writeFileSync(file, `export const EXTRA = "${marker}";\n`);

    const hooks = createHooks();
    hooks.on(HOOKS.WEBUI_BUILD, (payload: WebuiBuildPayload) => {
      payload.assets.push({ path: "seam-extra.js", file });
    });

    const result = await createWebuiServer(createMockCore(hooks), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    const base = `http://127.0.0.1:${result.server.port}`;
    const res = await fetch(`${base}/assets/seam-extra.js`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(marker);
    expectSecurityHeaders(res.headers, "contributed asset");
  });

  it("a broken contribution (missing file) is dropped, logged, and does not kill the server", async () => {
    const warnings: string[] = [];
    const loggerAny = logger as unknown as { warn: (msg: string) => void };
    const origWarn = loggerAny.warn;
    loggerAny.warn = (msg: string) => warnings.push(msg);

    const hooks = createHooks();
    hooks.on(HOOKS.WEBUI_BUILD, (payload: WebuiBuildPayload) => {
      // Both contributions name files that do not exist.
      payload.entrypoints.push(join(tmpDir("hotdog-webui-broken-"), "ghost.ts"));
      payload.assets.push({ path: "ghost.js", file: join(tmpDir("hotdog-webui-broken-"), "ghost.js") });
    });

    try {
      const result = await createWebuiServer(createMockCore(hooks), {
        port: 0,
        host: "127.0.0.1",
        apiKey: "test-secret",
        sessionTokenTtlMin: 60,
      });
      const base = `http://127.0.0.1:${result.server.port}`;
      // The server serves the page regardless: the broken contributions are
      // dropped at collection (fail closed for those contributions only).
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>hotdog</title>");
    } finally {
      loggerAny.warn = origWarn;
    }
    expect(warnings.some((w) => w.includes("dropped contributed entrypoint"))).toBe(true);
    expect(warnings.some((w) => w.includes("dropped contributed asset"))).toBe(true);
  });

  it("a rebuild whose contribution breaks the build keeps serving the last-good bundle", async () => {
    // A real hook system the test keeps a handle on: the server's core uses
    // it, so a handler registered AFTER boot still fires at the next build.
    const hooks = createHooks();
    const result = await createWebuiServer(createMockCore(hooks), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    const base = `http://127.0.0.1:${result.server.port}`;
    const before = await (await fetch(`${base}/`)).text();
    expect(before).toContain("<title>hotdog</title>");

    // A syntax-error entrypoint contributed after boot: the hook fires at
    // every build, so the next rebuild hits it and Bun.build throws.
    const dir = tmpDir("hotdog-webui-rebuildfail-");
    const broken = join(dir, "broken.ts");
    writeFileSync(broken, "export const x = ;\n");
    hooks.on(HOOKS.WEBUI_BUILD, (payload: WebuiBuildPayload) => {
      payload.entrypoints.push(broken);
    });

    // The rebuild fails closed for the bundle: false, the last-good stays.
    const ok = await result.rebuildFrontend();
    expect(ok).toBe(false);

    // The running listener still serves the ORIGINAL bundle, byte-identical.
    const after = await (await fetch(`${base}/`)).text();
    expect(after).toBe(before);
    expect(result.server.port).toBeGreaterThan(0);
  });
});

describe("frontend staleness probe", () => {
  it("newestSourceMtime tracks the newest file under a tree", () => {
    const dir = tmpDir("hotdog-webui-stale-");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    const before = newestSourceMtime(dir);
    expect(before).toBeGreaterThan(0);
    // A newer file pushes the watermark up.
    writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
    const after = newestSourceMtime(dir);
    expect(after).toBeGreaterThanOrEqual(before);
  });

  it("the real ui tree reports a positive watermark (the walk works in place)", () => {
    expect(newestSourceMtime(WEBUI_UI_DIR)).toBeGreaterThan(0);
  });
});
