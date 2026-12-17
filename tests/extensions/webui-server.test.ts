// Tests for webui/server.ts — WebUI server creation and configuration.

import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import net from "node:net";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync, lstatSync } from "node:fs";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import { createWebuiServer as createWebuiServerServed, attachSocketPeerIp } from "@extensions/webui/server.ts";
import { DDG_SOLVE_SERVICE } from "@extensions/web-search/index.ts";
import { WORKSPACE_STATUS_SERVICE } from "@extensions/websocket/workspace-status.ts";
import { ServiceRegistry } from "@core/extensions/service-registry.ts";
import { logger } from "@utils/logger.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { createBaseMockCore } from "../test-helpers.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);

// Sequential-run isolation: a served webui registers live-config hooks and
// an audit surface process-wide, and `bun test` runs every file in ONE
// process when not --parallel. Track every server this file boots and drain
// them at file end through dispose() -- idempotent, so the per-test
// teardowns keep stopping their own listeners.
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

function createMockCore(config: Record<string, unknown> = {}) {
  return createBaseMockCore({
    config: {
      websocket: {
        sessionTimeoutMin: 30,
        questionTimeoutSecs: 300,
        questionStrategy: "wait",
      },
      webui: {},
      ...config,
    },
    // profilesPath makes createWebuiServer build a ProfileManager from the
    // repo's own profile directory (mirrors the real resolution chain).
    // Root uploadLimits (schema defaults as plain literals) come from the
    // base fixture's resolved bag; the transport frame bound reads it there.
    resolved: {
      profilesPath: "./config/profiles",
      maxToolCallsPerIteration: 10,
      toolRetryDelay: 1,
    },
    createLlmClient: ((overrides?: Record<string, unknown>) =>
        new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, baseUrl: "http://localhost:8000", apiKey: "test-key",
          chatTimeoutSecs: 30, maxRetries: 3, ...overrides })) as any,
  }) as any;
}

describe("createWebuiServer", () => {
  describe("validation", () => {
    it("throws when no API key is configured", async () => {
      const core = createMockCore();
      await expect(
        createWebuiServer(core, { port: 0 }),
      ).rejects.toThrow("No API key configured");
    });

    it("throws when apiKey is empty string", async () => {
      const core = createMockCore();
      await expect(
        createWebuiServer(core, { port: 0, apiKey: "" }),
      ).rejects.toThrow("No API key configured");
    });

    it("throws when apiKey is null", async () => {
      const core = createMockCore();
      await expect(
        createWebuiServer(core, { port: 0, apiKey: null }),
      ).rejects.toThrow("No API key configured");
    });

    it("throws when apiKey is undefined", async () => {
      const core = createMockCore();
      await expect(
        createWebuiServer(core, { port: 0, apiKey: undefined }),
      ).rejects.toThrow("No API key configured");
    });

    it("throws when trustedProxy is malformed (loud at boot, not silently off)", async () => {
      const core = createMockCore();
      await expect(
        createWebuiServer(core, { port: 0, apiKey: "test-key", trustedProxy: "not-a-cidr" }),
      ).rejects.toThrow(/webui\.trustedProxy/);
    });
  });

  describe("server creation", () => {
    let server: ReturnType<typeof Bun.serve> | null = null;
    let wsServer: { stopCleanupLoop: () => void } | null = null;

    afterEach(async () => {
      if (server) {
        server.stop(true);
        server = null;
      }
      if (wsServer) {
        wsServer.stopCleanupLoop();
        wsServer = null;
      }
    });

    it("creates a listening server with valid settings", async () => {
      const result = await createWebuiServer(createMockCore(), {
        port: 0,
        host: "127.0.0.1",
        apiKey: "test-key",
        sessionTokenTtlMin: 60,
      });
      server = result.server;
      wsServer = result.wsServer;
      expect(result.server.port).toBeGreaterThan(0);
    });

    it("mounts extension solve routes and reports its base URL", async () => {
      // web-search's captcha solve routes ride the webui port; webui reports
      // the base URL back so challenge hints are reachable addresses.
      const core = createMockCore();
      const seenBaseUrls: string[] = [];
      const registry = new ServiceRegistry();
      registry.register(DDG_SOLVE_SERVICE as any, {
        routes: {
          "/solve/*": () => new Response("solved"),
          "/tiles/*": () => new Response("tiles"),
        },
        setBaseUrl: (u: string) => seenBaseUrls.push(u),
      } as any);
      (core as any).services = registry;
      const result = await createWebuiServer(core, {
        port: 0,
        host: "127.0.0.1",
        apiKey: "test-key",
        sessionTokenTtlMin: 60,
      });
      server = result.server;
      wsServer = result.wsServer;

      const resp = await fetch(`http://127.0.0.1:${result.server.port}/solve/deadbeef`);
      expect(resp.status).toBe(200);
      expect(await resp.text()).toBe("solved");
      expect(seenBaseUrls).toContain(`http://127.0.0.1:${result.server.port}`);
    });

    // The webui's HTTP surface as a probe vector: every status below is what
    // the route table answers at HEAD. The workspace-status feature is a WS
    // PUSH service: registering a provider -- even one carrying `routes`-
    // shaped debris from the retired HTTP grammar -- must NOT touch this
    // table: no mount site exists anymore, in either posture.
    const ROUTE_SNAPSHOT: Record<string, number> = {
      "/": 200,
      "/export/x": 401,
      "/download/x": 401,
      "/upload/x": 405,
      "/verify": 401,
      "/ws": 403,
      "/solve/x": 404,
      "/tiles/x": 404,
      "/git/status": 404,
      "/git/blob/x": 404,
      "/login": 404,
      "/nope": 404,
    };

    async function routeProbe(port: number): Promise<Record<string, number>> {
      const seen: Record<string, number> = {};
      for (const path of Object.keys(ROUTE_SNAPSHOT)) {
        const resp = await fetch(`http://127.0.0.1:${port}${path}`);
        seen[path] = resp.status;
        await resp.body?.cancel();
      }
      return seen;
    }

    it("no workspace-status provider: the route table is unchanged", async () => {
      const result = await createWebuiServer(createMockCore(), {
        port: 0,
        host: "127.0.0.1",
        apiKey: "test-key",
        sessionTokenTtlMin: 60,
      });
      server = result.server;
      wsServer = result.wsServer;
      expect(await routeProbe(result.server.port!)).toEqual(ROUTE_SNAPSHOT);
    });

    it("workspace-status provider registered: the route table is STILL unchanged (push, not HTTP)", async () => {
      const core = createMockCore();
      const registry = new ServiceRegistry();
      registry.register(WORKSPACE_STATUS_SERVICE as any, {
        // The push-service surface. Even the retired grammar's leftovers
        // (a routes map) must not resurrect a mount: the webui listener
        // has no probe site for this service anymore.
        snapshot: () => null,
        onChanged: () => () => {},
        refresh: async () => {},
        readBlob: async () => null,
        routes: { "/git/status": () => Response.json({ repos: [] }) },
      } as any);
      (core as any).services = registry;
      const result = await createWebuiServer(core, {
        port: 0,
        host: "127.0.0.1",
        apiKey: "test-key",
        sessionTokenTtlMin: 60,
      });
      server = result.server;
      wsServer = result.wsServer;
      expect(await routeProbe(result.server.port!)).toEqual(ROUTE_SNAPSHOT);
    });
  });

  describe("host binding", () => {
    let server: ReturnType<typeof Bun.serve> | null = null;
    let wsServer: { stopCleanupLoop: () => void } | null = null;

    afterEach(async () => {
      if (server) {
        server.stop(true);
        server = null;
      }
      if (wsServer) {
        wsServer.stopCleanupLoop();
        wsServer = null;
      }
    });

    /** Run fn with logger.warn captured; returns the captured messages. */
    async function withWarnCapture(fn: () => Promise<void>): Promise<string[]> {
      const warnings: string[] = [];
      const loggerAny = logger as unknown as { warn: (msg: string) => void };
      const origWarn = loggerAny.warn;
      loggerAny.warn = (msg) => warnings.push(msg);
      try {
        await fn();
        return warnings;
      } finally {
        loggerAny.warn = origWarn;
      }
    }

    it("binds to loopback when no host is configured", async () => {
      const core = createMockCore();
      const result = await createWebuiServer(core, {
        port: 0,
        apiKey: "test-key",
      });
      server = result.server;
      wsServer = result.wsServer;
      expect(result.server.hostname).toBe("127.0.0.1");
    });

    it("warns when binding a non-loopback host", async () => {
      const warnings = await withWarnCapture(async () => {
        const core = createMockCore();
        const result = await createWebuiServer(core, {
          port: 0,
          host: "0.0.0.0",
          apiKey: "test-key",
        });
        server = result.server;
        wsServer = result.wsServer;
        expect(result.server.hostname).toBe("0.0.0.0");
      });
      expect(warnings.some((w) => w.includes("non-loopback"))).toBe(true);
      // The warning must name the consequence and the knob, not just the
      // cleartext risk (H-11: shared throttle bucket / up-to-24h lockout
      // behind a proxy without webui.trustedProxy).
      expect(warnings.some((w) => w.includes("webui.trustedProxy"))).toBe(true);
    });

    it("does not warn for loopback hosts", async () => {
      const warnings = await withWarnCapture(async () => {
        const core = createMockCore();
        const result = await createWebuiServer(core, {
          port: 0,
          host: "127.0.0.1",
          apiKey: "test-key",
        });
        server = result.server;
        wsServer = result.wsServer;
      });
      expect(warnings.some((w) => w.includes("non-loopback"))).toBe(false);
    });
  });

  describe("HTTP endpoints", () => {
    let server: ReturnType<typeof Bun.serve> | null = null;
    let wsServer: { stopCleanupLoop: () => void } | null = null;
    let baseUrl = "";

    afterEach(async () => {
      if (server) {
        server.stop(true);
        server = null;
      }
      if (wsServer) {
        wsServer.stopCleanupLoop();
        wsServer = null;
      }
    });

    async function startServer() {
      const core = createMockCore();
      const result = await createWebuiServer(core, {
        port: 0,
        host: "0.0.0.0",
        apiKey: "test-secret",
        sessionTokenTtlMin: 60,
      });

      server = result.server;
      wsServer = result.wsServer;
      baseUrl = `http://127.0.0.1:${server.port}`;
      return result;
    }

    /** Poll a received-message list until a predicate matches (deterministic on arrival, fails loudly on timeout). */
    async function waitForMessage(
      messages: Array<Record<string, unknown>>,
      predicate: (m: Record<string, unknown>) => boolean,
      timeoutMs = 2000,
    ): Promise<Record<string, unknown>> {
      const deadline = Date.now() + timeoutMs;
      let hit = messages.find(predicate);
      while (!hit && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
        hit = messages.find(predicate);
      }
      if (!hit) {
        throw new Error(
          `timed out waiting for message; got: ${JSON.stringify(messages)}`,
        );
      }
      return hit;
    }

    async function getToken(): Promise<string> {
      const res = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "test-secret" }),
      });
      const { token } = await res.json();
      return token as string;
    }

    /** Open a socket against /ws (no URL token) with message capture wired up. */
    async function openWs(): Promise<{
      ws: WebSocket;
      waitFor: (
        predicate: (m: Record<string, unknown>) => boolean,
      ) => Promise<Record<string, unknown>>;
    }> {
      // Browsers always send Origin on a WS handshake and the server refuses
      // upgrades without one; the Bun client doesn't send it on its own, so
      // the honest same-origin value goes in explicitly. (Bun's WS client
      // accepts headers; the DOM-flavored global typing here doesn't know it.)
      const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/ws`, {
        headers: { Origin: baseUrl },
      } as any);
      const received: Array<Record<string, unknown>> = [];
      ws.onmessage = (event) => {
        received.push(JSON.parse(event.data as string));
      };
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket connection failed"));
      });
      return { ws, waitFor: (predicate) => waitForMessage(received, predicate) };
    }

    it("serves frontend at /", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/`);
      expect(res.status).toBe(200);
      const text = await res.text();
      // Prove the real frontend page is served, not just any HTML body.
      expect(text).toContain("<title>hotdog</title>");
    });

    it("returns 404 for unknown paths", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/unknown-path`);
      expect(res.status).toBe(404);
    });

    it("POST /login with valid API key returns token", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "test-secret" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.token).toBeDefined();
      expect(typeof data.token).toBe("string");
    });

    it("POST /login with invalid API key returns 401", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "wrong-key" }),
      });
      expect(res.status).toBe(401);
    });

    it("GET /verify with valid token returns { valid: true }", async () => {
      await startServer();

      // First get a token
      const loginRes = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "test-secret" }),
      });
      const { token } = await loginRes.json();

      // Verify the token
      const verifyRes = await fetch(`${baseUrl}/verify`, {
        headers: { "x-hotdog-token": token },
      });
      expect(verifyRes.status).toBe(200);
      const data = await verifyRes.json();
      expect(data.valid).toBe(true);
    });

    it("GET /verify with invalid token returns 401", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/verify`, {
        headers: { "x-hotdog-token": "invalid-token" },
      });
      expect(res.status).toBe(401);
      const data = await res.json();
      expect(data.valid).toBe(false);
    });

    it("GET /verify without token returns 401", async () => {
      await startServer();
      const res = await fetch(`${baseUrl}/verify`);
      expect(res.status).toBe(401);
    });

    it("WebSocket upgrade succeeds without URL token and requires AUTH message", async () => {
      await startServer();
      const token = await getToken();

      // Connect via WebSocket with no token in the URL.
      const { ws, waitFor } = await openWs();

      // The server must ask for auth instead of rejecting the upgrade.
      await waitFor((m) => m.type === "authRequired");

      // An invalid token is rejected over the protocol, not at upgrade.
      ws.send(JSON.stringify({ type: "auth", token: "invalid-token" }));
      await waitFor((m) => m.type === "authError");

      // A valid token completes the handshake.
      ws.send(JSON.stringify({ type: "auth", token }));
      await waitFor((m) => m.type === "authOk");

      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });

    it("WebSocket rejects non-AUTH messages before authentication", async () => {
      await startServer();

      const { ws, waitFor } = await openWs();
      await waitFor((m) => m.type === "authRequired");

      // Gated: the socket has no validated token yet.
      ws.send(JSON.stringify({ type: "listSessions" }));
      await waitFor((m) => m.type === "authError" && m.code === "auth_required");

      ws.close();
    });

    it("WebSocket message handler forwards messages to wsServer", async () => {
      await startServer();
      const token = await getToken();

      // Connect via WebSocket (no URL token) and authenticate via AUTH
      const { ws, waitFor } = await openWs();
      ws.send(JSON.stringify({ type: "auth", token }));
      await waitFor((m) => m.type === "authOk");

      // LIST_SESSIONS must come back as a sessions list; accepting any
      // "error" here would let a broken forward pass.
      ws.send(JSON.stringify({ type: "listSessions" }));
      const sessionsMsg = await waitFor((m) => m.type === "sessions");
      expect(Array.isArray(sessionsMsg.sessions)).toBe(true);

      ws.close();
    });

    it("WebSocket close handler cleans up connection", async () => {
      await startServer();

      // Close bookkeeping is token-agnostic; no AUTH needed for this one.
      const { ws } = await openWs();
      expect(ws.readyState).toBe(WebSocket.OPEN);

      // Close the connection and wait for close to complete
      ws.close();
      await new Promise<void>((resolve) => {
        ws.onclose = () => resolve();
      });

      expect(ws.readyState).toBe(WebSocket.CLOSED);
    });

    it("GET /ws upgrade failure returns 400", async () => {
      await startServer();

      // A non-WebSocket GET to /ws fails Bun's upgrade and the app answers
      // with its own 400 "Upgrade failed" response (server.ts, not Bun).
      // Same-origin Origin keeps the origin gate out of this test's way.
      const res = await fetch(`${baseUrl}/ws`, {
        headers: { "Upgrade": "not-websocket", Origin: baseUrl },
      });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toBe("Upgrade failed");
    });

    it("GET /ws with a foreign Origin returns 403 before any upgrade", async () => {
      // Cross-site drive-by shape: the page's Origin is not the server's host.
      await startServer();
      const res = await fetch(`${baseUrl}/ws`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade", Origin: "http://evil.example" },
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(String(data.error)).toMatch(/same-origin/i);
    });

    it("GET /ws with no Origin returns 403 (fail closed)", async () => {
      // Browsers always send Origin on a WebSocket handshake; a handshake
      // without one is not a browser, and there are no non-browser WS
      // clients to accommodate. Bun's own WS client omits Origin -- this
      // pins that such a socket cannot reach the agent.
      await startServer();
      const res = await fetch(`${baseUrl}/ws`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      });
      expect(res.status).toBe(403);
    });
  });
});

// ── Export route (GET /export/<sessionId>) ─────────────────────────────────
// Raw JSONL download for the sidebar Export. Auth is the /verify check
// (validateToken); the id goes through the core session-path helper, so
// traversal/invalid ids are refused before any file lookup.

describe("webui export route", () => {
  let result: Awaited<ReturnType<typeof createWebuiServer>> | null = null;
  let baseUrl = "";
  let TMP = "";
  let prevSessionsDir: string | undefined;

  beforeEach(async () => {
    TMP = mkdtempSync(join(TMP_PARENT, "hotdog-export-"));
  });

  afterEach(async () => {
    if (result) {
      result.server.stop(true);
      result.wsServer.stopCleanupLoop();
      result.authMiddleware.stopCleanup();
      result = null;
    }
    if (prevSessionsDir === undefined) delete process.env.HOTDOG_SESSIONS_DIR;
    else process.env.HOTDOG_SESSIONS_DIR = prevSessionsDir;
    rmSync(TMP, { recursive: true, force: true });
  });

  async function start() {
    prevSessionsDir = process.env.HOTDOG_SESSIONS_DIR;
    process.env.HOTDOG_SESSIONS_DIR = TMP;
    const core = createMockCore();
    result = await createWebuiServer(core, {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    baseUrl = `http://127.0.0.1:${result.server.port}`;
    return baseUrl;
  }

  async function getToken(base: string): Promise<string> {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "test-secret" }),
    });
    const { token } = await res.json();
    return token as string;
  }

  it("refuses unauthenticated and wrong-token requests before touching the log", async () => {
    const base = await start();
    writeFileSync(join(TMP, "exp-live.jsonl"), '{"source":"input"}\n');

    const anon = await fetch(`${base}/export/exp-live`);
    expect(anon.status).toBe(401);

    const wrong = await fetch(`${base}/export/exp-live?token=not-a-real-token`);
    expect(wrong.status).toBe(401);

    // The header route is honored too (API clients).
    const headerOk = await fetch(`${base}/export/exp-live`, {
      headers: { "x-hotdog-token": await getToken(base) },
    });
    expect(headerOk.status).toBe(200);
  });

  it("the 401 responses stay generic: no log bytes on a missing or garbage token", async () => {
    const base = await start();
    writeFileSync(join(TMP, "exp-leak.jsonl"), '{"source":"input","content":"CANARY-LOG-LINE"}\n');

    for (const path of ["/export/exp-leak", "/export/exp-leak?token=", "/export/exp-leak?token=%00garbage"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(401);
      const body = await res.text();
      expect(body).not.toContain("CANARY-LOG-LINE");
      expect(body).not.toContain("exp-leak");
    }
  });

  it("refuses traversal and invalid session ids (400) even with a valid token", async () => {
    const base = await start();
    const token = await getToken(base);

    const traversal = await fetch(`${base}/export/${encodeURIComponent("../../etc/passwd")}?token=${token}`);
    expect(traversal.status).toBe(400);

    const encodedDot = await fetch(`${base}/export/%2e%2e%2fsecret?token=${token}`);
    expect(encodedDot.status).toBe(400);

    const badChars = await fetch(`${base}/export/bad%20id?token=${token}`);
    expect(badChars.status).toBe(400);

    const empty = await fetch(`${base}/export/?token=${token}`);
    expect(empty.status).toBe(400);
  });

  it("404s a valid-but-unknown session id", async () => {
    const base = await start();
    const token = await getToken(base);
    const res = await fetch(`${base}/export/no-such-session?token=${token}`);
    expect(res.status).toBe(404);
  });

  it("returns the raw JSONL bytes with an attachment Content-Disposition", async () => {
    const base = await start();
    const body =
      '{"ts":"2026-10-20T00:00:00.000Z","source":"input","content":"hi"}\n' +
      '{"ts":"2026-10-20T00:00:01.000Z","source":"llm","content":"yo"}\n';
    writeFileSync(join(TMP, "exp-cold.jsonl"), body);
    const token = await getToken(base);

    const res = await fetch(`${base}/export/exp-cold?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="exp-cold.jsonl"');
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(await res.text()).toBe(body);
  });
});

// ── Workspace file download route (GET /download/<path>) ───────────────────
// AUTH PARITY with /export (the same validateToken, the same 401 shape, the
// same before-any-byte posture) is pinned against the export section's own
// expectations; containment is Workspace.resolveSafe on the decoded path.

describe("webui download route", () => {
  let result: Awaited<ReturnType<typeof createWebuiServer>> | null = null;
  let baseUrl = "";
  let TMP = "";

  beforeEach(async () => {
    TMP = mkdtempSync(join(TMP_PARENT, "hotdog-dl-"));
  });

  afterEach(async () => {
    if (result) {
      result.server.stop(true);
      result.wsServer.stopCleanupLoop();
      result.authMiddleware.stopCleanup();
      result = null;
    }
    rmSync(TMP, { recursive: true, force: true });
  });

  async function start(workspaceRoots: string[]): Promise<string> {
    const core = createMockCore();
    core.resolved.workspaceRoots = workspaceRoots;
    result = await createWebuiServer(core, {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    baseUrl = `http://127.0.0.1:${result.server.port}`;
    return baseUrl;
  }

  async function getToken(base: string): Promise<string> {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "test-secret" }),
    });
    const { token } = await res.json();
    return token as string;
  }

  it("auth parity with /export: anon and wrong-token get the SAME 401 refusal, no bytes", async () => {
    const root = join(TMP, "root");
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "CANARY-FILE-BYTES\n");
    const base = await start([root]);

    const anon = await fetch(`${base}/download/${encodeURIComponent(join(root, "a.txt"))}`);
    expect(anon.status).toBe(401);
    const anonBody = await anon.text();
    expect(anonBody).toContain("Unauthorized"); // the export route's exact body shape
    expect(anonBody).not.toContain("CANARY-FILE-BYTES");

    const wrong = await fetch(`${base}/download/${encodeURIComponent(join(root, "a.txt"))}?token=nope`);
    expect(wrong.status).toBe(401);

    // The header auth works too (same posture as export).
    const headerOk = await fetch(`${base}/download/${encodeURIComponent(join(root, "a.txt"))}`, {
      headers: { "x-hotdog-token": await getToken(base) },
    });
    expect(headerOk.status).toBe(200);
  });

  it("streams the bytes with an attachment disposition and a sanitized filename", async () => {
    const root = join(TMP, "root");
    mkdirSync(join(root, "d"), { recursive: true });
    writeFileSync(join(root, "d", "report file.txt"), "streamed\n");
    const base = await start([root]);
    const token = await getToken(base);

    const res = await fetch(`${base}/download/${encodeURIComponent(join(root, "d", "report file.txt"))}?token=${token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("streamed\n");
    // Spaces/quotes fold to "_": the header cannot be quote-broken.
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="report_file.txt"');
    expect(res.headers.get("content-type")).toContain("application/octet-stream");
  });

  it("refuses traversal, absolute-outside, denylisted targets and symlink escapes (400)", async () => {
    const root = join(TMP, "root");
    const outside = join(TMP, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE-BYTES\n");
    writeFileSync(join(root, ".env"), "DENIED-BYTES\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "link-out"));
    // Deny dir reached THROUGH an in-root link: the target EXISTS here, so
    // resolveSafe's real-spelling deny recheck fires -- the download side of
    // the landing-gate story (writes gate the parent; this gates the read).
    mkdirSync(join(root, ".ssh"));
    writeFileSync(join(root, ".ssh", "id_ed25519"), "DENIED-BYTES\n");
    symlinkSync(".ssh", join(root, "sshlink"));
    const base = await start([root]);
    const token = await getToken(base);

    for (const raw of [
      "../outside/secret.txt",
      join(outside, "secret.txt"),
      join(root, ".env"),
      join(root, "link-out"),
      join(root, "sshlink", "id_ed25519"),
    ]) {
      const res = await fetch(`${base}/download/${encodeURIComponent(raw)}?token=${token}`);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain("BYTES");
    }
  });

  it("inline mode: the image allowlist gets its real type inline; all else stays an attachment", async () => {
    const root = join(TMP, "root");
    mkdirSync(root);
    writeFileSync(join(root, "shot.png"), "\x89PNG-not-really\n");
    writeFileSync(join(root, "notes.txt"), "text\n");
    const base = await start([root]);
    const token = await getToken(base);

    const pngSize = readFileSync(join(root, "shot.png")).byteLength;
    const img = await fetch(`${base}/download/${encodeURIComponent(join(root, "shot.png"))}?token=${token}&inline=1`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-disposition")).toContain("inline;");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    // The viewer's foot probe: HEAD on the same URL must answer size +
    // mtime (Content-Length is Bun's, Last-Modified the route's own).
    expect(img.headers.get("content-length")).toBe(String(pngSize));
    const head = await fetch(`${base}/download/${encodeURIComponent(join(root, "shot.png"))}?token=${token}&inline=1`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(pngSize));
    expect(head.headers.get("last-modified")).not.toBeNull();
    expect(Number.isNaN(Date.parse(head.headers.get("last-modified")!))).toBe(false);

    // Without inline=1 the SAME image keeps the old attachment shape (the
    // tree's Download item cannot silently turn into a viewer response).
    const plain = await fetch(`${base}/download/${encodeURIComponent(join(root, "shot.png"))}?token=${token}`);
    expect(plain.headers.get("content-type")).toContain("application/octet-stream");
    expect(plain.headers.get("content-disposition")).toContain("attachment;");

    // inline=1 on a non-allowlisted extension is ignored, never a way to
    // get arbitrary bytes rendered inline.
    const txt = await fetch(`${base}/download/${encodeURIComponent(join(root, "notes.txt"))}?token=${token}&inline=1`);
    expect(txt.headers.get("content-type")).toContain("application/octet-stream");
    expect(txt.headers.get("content-disposition")).toContain("attachment;");

    // inline never bypasses auth: the 401 stays before any byte.
    const anon = await fetch(`${base}/download/${encodeURIComponent(join(root, "shot.png"))}?inline=1`);
    expect(anon.status).toBe(401);
  });

  it("inline SVG rides a sandbox CSP; non-SVG inline and non-inline do not", async () => {
    const root = join(TMP, "root");
    mkdirSync(root);
    writeFileSync(join(root, "art.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>\n");
    writeFileSync(join(root, "shot.png"), "\x89PNG-not-really\n");
    const base = await start([root]);
    const token = await getToken(base);

    const svg = await fetch(`${base}/download/${encodeURIComponent(join(root, "art.svg"))}?token=${token}&inline=1`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe("default-src 'none'");

    const png = await fetch(`${base}/download/${encodeURIComponent(join(root, "shot.png"))}?token=${token}&inline=1`);
    expect(png.headers.get("content-security-policy")).toBeNull();

    const plain = await fetch(`${base}/download/${encodeURIComponent(join(root, "art.svg"))}?token=${token}`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-security-policy")).toBeNull();
  });

  it("refuses a DIRECTORY (400) and 404s a valid-but-missing path", async () => {
    const root = join(TMP, "root");
    mkdirSync(join(root, "dir"), { recursive: true });
    const base = await start([root]);
    const token = await getToken(base);

    const dir = await fetch(`${base}/download/${encodeURIComponent(join(root, "dir"))}?token=${token}`);
    expect(dir.status).toBe(400);
    expect(await dir.text()).toContain("is a directory");

    const missing = await fetch(`${base}/download/${encodeURIComponent(join(root, "nope.txt"))}?token=${token}`);
    expect(missing.status).toBe(404);
  });

  it("non-GET is 405; an undecodable path segment is 400", async () => {
    const root = join(TMP, "root");
    mkdirSync(root);
    const base = await start([root]);
    const token = await getToken(base);

    const post = await fetch(`${base}/download/${encodeURIComponent(join(root, "x.txt"))}?token=${token}`, { method: "POST" });
    expect(post.status).toBe(405);

    const garbage = await fetch(`${base}/download/%zz?token=${token}`);
    expect(garbage.status).toBe(400);
  });
});

// ── Workspace file upload route (POST /upload/<path>) ───────────────────────
// Auth and confinement mirror /download + createPayload (pinned end-to-end
// over real HTTP), plus the streaming byte ceiling.

describe("webui upload route", () => {
  let result: Awaited<ReturnType<typeof createWebuiServer>> | null = null;
  let baseUrl = "";
  let TMP = "";

  beforeEach(async () => {
    TMP = mkdtempSync(join(TMP_PARENT, "hotdog-ul-"));
  });

  afterEach(async () => {
    if (result) {
      result.server.stop(true);
      result.wsServer.stopCleanupLoop();
      result.authMiddleware.stopCleanup();
      result = null;
    }
    rmSync(TMP, { recursive: true, force: true });
  });

  async function start(workspaceRoots: string[], maxImageSize?: number): Promise<string> {
    const core = createMockCore();
    core.resolved.workspaceRoots = workspaceRoots;
    if (maxImageSize !== undefined) {
      core.resolved.uploadLimits = { maxFileSize: 102400, maxImageSize, maxFiles: 10 };
    }
    result = await createWebuiServer(core, {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    baseUrl = `http://127.0.0.1:${result.server.port}`;
    return baseUrl;
  }

  async function getToken(base: string): Promise<string> {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "test-secret" }),
    });
    const { token } = await res.json();
    return token as string;
  }

  /** Fixture: a root with a file, a dir, a deny hit (.ssh), an in-root link
   *  to it (sshlink), and an OUTSIDE sibling with a sentinel. */
  function fixture(): { root: string; outside: string } {
    const root = join(TMP, "root");
    const outside = join(TMP, "outside");
    mkdirSync(join(root, "dir"), { recursive: true });
    mkdirSync(join(root, ".ssh"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(root, "a.txt"), "ORIGINAL\n");
    writeFileSync(join(root, ".ssh", "id_ed25519"), "SENTINEL-SSH\n");
    writeFileSync(join(outside, "out-secret.txt"), "SENTINEL-OUTSIDE\n");
    symlinkSync(".ssh", join(root, "sshlink"));
    return { root, outside };
  }

  it("auth parity with /download: anon and wrong-token get the 401 refusal, no bytes land", async () => {
    const { root } = fixture();
    const base = await start([root]);
    const target = `${base}/upload/${encodeURIComponent(join(root, "up.txt"))}`;

    const anon = await fetch(target, { method: "POST", body: "x" });
    expect(anon.status).toBe(401);
    expect((await anon.text()).includes("Unauthorized")).toBe(true);
    expect(existsSync(join(root, "up.txt"))).toBe(false);

    const wrong = await fetch(`${target}?token=nope`, { method: "POST", body: "x" });
    expect(wrong.status).toBe(401);
    expect(existsSync(join(root, "up.txt"))).toBe(false);

    // Header auth works (the client's posture), and so does ?token=.
    const token = await getToken(base);
    const ok = await fetch(target, { method: "POST", headers: { "x-hotdog-token": token }, body: "header\n" });
    expect(ok.status).toBe(200);
    expect(readFileSync(join(root, "up.txt"), "utf8")).toBe("header\n");
    const query = await fetch(`${base}/upload/${encodeURIComponent(join(root, "q.txt"))}?token=${token}`, {
      method: "POST",
      body: "query\n",
    });
    expect(query.status).toBeLessThan(300);
    expect(readFileSync(join(root, "q.txt"), "utf8")).toBe("query\n");
  });

  it("lands a new file with the exact bytes and echoes the path", async () => {
    const { root } = fixture();
    const base = await start([root]);
    const token = await getToken(base);
    const res = await fetch(`${base}/upload/${encodeURIComponent(join(root, "dir", "new file.bin"))}?token=${token}`, {
      method: "POST",
      body: "BIN\x00BYTES",
    });
    expect(res.status).toBe(200);
    expect((await res.json()).path).toBe(join(root, "dir", "new file.bin"));
    expect(readFileSync(join(root, "dir", "new file.bin"), "latin1")).toBe("BIN\x00BYTES");
  });

  it("never clobbers: files, dirs and symlinks all refuse; the originals survive", async () => {
    const { root } = fixture();
    const base = await start([root]);
    const token = await getToken(base);
    const post = (p: string, body: string) =>
      fetch(`${base}/upload/${encodeURIComponent(p)}?token=${token}`, { method: "POST", body });

    const dup = await post(join(root, "a.txt"), "CLOBBER");
    expect(dup.status).toBe(400);
    expect((await dup.json()).error).toContain("already exists");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("ORIGINAL\n");

    const dir = await post(join(root, "dir"), "x");
    expect(dir.status).toBe(400);
    expect((await dir.json()).error).toContain("already exists");

    const link = await post(join(root, "sshlink"), "x");
    expect(link.status).toBe(400);
    expect(lstatSync(join(root, "sshlink")).isSymbolicLink()).toBe(true);
  });

  it("containment: outside targets, ../ walks and the landing-dir gate all refuse", async () => {
    const { root, outside } = fixture();
    const base = await start([root]);
    const token = await getToken(base);
    const post = (p: string) =>
      fetch(`${base}/upload/${encodeURIComponent(p)}?token=${token}`, { method: "POST", body: "x" });

    expect((await post(join(outside, "drop.txt"))).status).toBe(400);
    expect(existsSync(join(outside, "drop.txt"))).toBe(false);
    expect((await post(join(root, "..", "escape.txt"))).status).toBe(400);

    // The landing gate: both the direct .ssh spelling and the in-root
    // link's lexical spelling (which resolveSafe alone would bless) refuse.
    expect((await post(join(root, ".ssh", "drop.txt"))).status).toBe(400);
    expect((await post(join(root, "sshlink", "drop.txt"))).status).toBe(400);
    expect(existsSync(join(root, ".ssh", "drop.txt"))).toBe(false);

    // Parents are never invented.
    const missing = await post(join(root, "nope", "x.txt"));
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toContain("parent directory not found");
  });

  it("the ceiling refuses over-cap bodies -- declared up front, streamed mid-flight -- with zero surviving bytes", async () => {
    const { root } = fixture();
    const base = await start([root], 64);
    const token = await getToken(base);

    // Declared Content-Length over the cap: refused BEFORE the body reads.
    const big = await fetch(`${base}/upload/${encodeURIComponent(join(root, "big.bin"))}?token=${token}`, {
      method: "POST",
      body: "x".repeat(65),
    });
    expect(big.status).toBe(413);
    expect((await big.json()).error).toContain("over the 64-byte ceiling");
    expect(existsSync(join(root, "big.bin"))).toBe(false);

    // Chunked (no Content-Length): the streaming count catches it; the
    // partial file is swept.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("y".repeat(40)));
        c.enqueue(new TextEncoder().encode("y".repeat(40)));
        c.close();
      },
    });
    const chunked = await fetch(`${base}/upload/${encodeURIComponent(join(root, "chunk.bin"))}?token=${token}`, {
      method: "POST",
      body: stream,
    });
    expect(chunked.status).toBe(400);
    expect((await chunked.json()).error).toContain("over the 64-byte ceiling");
    expect(existsSync(join(root, "chunk.bin"))).toBe(false);

    // At the cap it lands.
    const fits = await fetch(`${base}/upload/${encodeURIComponent(join(root, "fit.bin"))}?token=${token}`, {
      method: "POST",
      body: "z".repeat(64),
    });
    expect(fits.status).toBeLessThan(300);
    expect(readFileSync(join(root, "fit.bin"), "utf8")).toBe("z".repeat(64));
  });

  it("non-POST refuses; a garbage path is a 400", async () => {
    const { root } = fixture();
    const base = await start([root]);
    const token = await getToken(base);
    const get = await fetch(`${base}/upload/${encodeURIComponent(join(root, "x.txt"))}?token=${token}`);
    expect(get.status).toBe(405);
    const garbage = await fetch(`${base}/upload/%zz?token=${token}`, { method: "POST", body: "x" });
    expect(garbage.status).toBe(400);
  });
});

// ── Login peer attachment (bun 1.4.2 requestIP shim) ───────────────────────
// bun 1.4.2 populates no req.ip on serve requests and proxy:true is a
// no-op (Rust rewrite), so the webui reads the direct socket peer via
// server.requestIP() at the /login boundary and attaches it as req.ip.
// These tests pin the attachment helper and the end-to-end throttle
// identity over real HTTP; the middleware-level resolution tables live in
// websocket-auth.test.ts.

describe("attachSocketPeerIp", () => {
  it("attaches the socket peer as req.ip when req.ip is absent", () => {
    const req = new Request("http://127.0.0.1/login");
    attachSocketPeerIp(req, "127.0.0.1");
    expect((req as Request & { ip?: string }).ip).toBe("127.0.0.1");
  });

  it("never overwrites an existing req.ip (a future native Bun ip wins)", () => {
    const req = new Request("http://127.0.0.1/login");
    Object.defineProperty(req, "ip", { value: "203.0.113.9" });
    attachSocketPeerIp(req, "127.0.0.1");
    expect((req as Request & { ip?: string }).ip).toBe("203.0.113.9");
  });

  it("is a no-op when the peer address is unavailable", () => {
    const req = new Request("http://127.0.0.1/login");
    attachSocketPeerIp(req, null);
    expect((req as Request & { ip?: string }).ip).toBeUndefined();
  });
});

describe("login throttle identity over HTTP (requestIP shim)", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let wsServer: { stopCleanupLoop: () => void } | null = null;

  afterEach(async () => {
    if (server) {
      server.stop(true);
      server = null;
    }
    if (wsServer) {
      wsServer.stopCleanupLoop();
      wsServer = null;
    }
  });

  async function startLoopback(config: { trustedProxy?: string } = {}) {
    const result = await createWebuiServer(createMockCore(), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
      trustedProxy: config.trustedProxy,
    });
    server = result.server;
    wsServer = result.wsServer;
    return `http://127.0.0.1:${server.port}`;
  }

  function badLogin(baseUrl: string, xff?: string): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (xff !== undefined) headers["x-forwarded-for"] = xff;
    return fetch(`${baseUrl}/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ apiKey: "wrong-key" }),
    });
  }

  it("knob unset: the bucket is the real socket peer; forged XFF cannot split or dodge it", async () => {
    const baseUrl = await startLoopback(); // trustedProxy unset
    // Five failures from rotating forged XFF values land in ONE peer
    // bucket (127.0.0.1): the socket peer outranks the header.
    for (const xff of ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4", "203.0.113.5"]) {
      expect((await badLogin(baseUrl, xff)).status).toBe(401);
    }
    // The shared bucket is now locked: even a CORRECT key and no header
    // draws the 429 -- proof the key was the peer, not any XFF value.
    const locked = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "test-secret" }),
    });
    expect(locked.status).toBe(429);
  });

  it("trustedProxy set: distinct XFF clients get independent buckets over the wire", async () => {
    const baseUrl = await startLoopback({ trustedProxy: "127.0.0.1" });
    // Drive client .7 to the lockout...
    for (let i = 0; i < 5; i++) {
      expect((await badLogin(baseUrl, "203.0.113.7")).status).toBe(401);
    }
    expect((await badLogin(baseUrl, "203.0.113.7")).status).toBe(429);
    // ...client .8 is untouched...
    expect((await badLogin(baseUrl, "203.0.113.8")).status).toBe(401);
    // ...and the plain peer bucket (no XFF) is untouched too.
    const ok = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "test-secret" }),
    });
    expect(ok.status).toBe(200);
    const { token } = (await ok.json()) as { token?: string };
    expect(typeof token).toBe("string");
  });

  it("trustedProxy set logs a startup INFO line naming requestIP", async () => {
    const infos: string[] = [];
    const loggerAny = logger as unknown as { info: (msg: string) => void };
    const origInfo = loggerAny.info;
    loggerAny.info = (msg) => infos.push(msg);
    try {
      await startLoopback({ trustedProxy: "10.0.0.0/8" });
    } finally {
      loggerAny.info = origInfo;
    }
    const line = infos.find((m) => m.includes("trustedProxy"));
    expect(line).toBeDefined();
    expect(line).toContain("10.0.0.0/8");
    expect(line).toContain("requestIP");
  });

  it("no INFO line when trustedProxy is unset", async () => {
    const infos: string[] = [];
    const loggerAny = logger as unknown as { info: (msg: string) => void };
    const origInfo = loggerAny.info;
    loggerAny.info = (msg) => infos.push(msg);
    try {
      await startLoopback();
    } finally {
      loggerAny.info = origInfo;
    }
    expect(infos.some((m) => m.includes("trustedProxy"))).toBe(false);
  });
});

describe("ws gate and Bun's forwarded-header inertness on a loopback bind", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let wsServer: { stopCleanupLoop: () => void } | null = null;

  afterEach(async () => {
    if (server) {
      server.stop(true);
      server = null;
    }
    if (wsServer) {
      wsServer.stopCleanupLoop();
      wsServer = null;
    }
  });

  /** Raw HTTP/1.1 upgrade handshake; resolves once headers are in. */
  function rawHandshake(
    port: number | undefined,
    headers: Record<string, string>,
  ): Promise<{ statusLine: string }> {
    return new Promise((resolve, reject) => {
      if (port === undefined) {
        reject(new Error("server has no TCP port"));
        return;
      }
      const sock = net.connect(port, "127.0.0.1", () => {
        const lines = [`GET /ws HTTP/1.1`, `Host: ${headers.host ?? `127.0.0.1:${port}`}`];
        if (headers.origin) lines.push(`Origin: ${headers.origin}`);
        lines.push(
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", // RFC 6455 example key
          "Sec-WebSocket-Version: 13",
        );
        if (headers["x-forwarded-host"]) lines.push(`X-Forwarded-Host: ${headers["x-forwarded-host"]}`);
        if (headers["x-forwarded-for"]) lines.push(`X-Forwarded-For: ${headers["x-forwarded-for"]}`);
        sock.write(lines.join("\r\n") + "\r\n\r\n");
      });
      let out = "";
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve({ statusLine: out.split("\r\n")[0] ?? "" });
        sock.destroy();
      };
      sock.on("data", (d) => {
        out += d.toString();
        // Only the status line is under test; settle once headers end.
        if (out.includes("\r\n\r\n")) settle();
      });
      sock.on("error", reject);
      setTimeout(settle, 500);
    });
  }

  it("nginx-style Host/Origin names pass the gate on a 127.0.0.1 bind (101)", async () => {
    const result = await createWebuiServer(createMockCore(), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
      trustedProxy: "127.0.0.1",
    });
    server = result.server;
    wsServer = result.wsServer;
    // Exactly what the owner's nginx forwards (Host rewritten to
    // localhost, browser Origin kept): loopback names on a loopback bind
    // are allowed by the gate.
    const res = await rawHandshake(server.port, {
      host: "localhost",
      origin: "http://localhost:3001",
    });
    expect(res.statusLine).toContain("101");
  });

  it("X-Forwarded-Host is invisible to Bun 1.4.2: the gate still reads the literal Host (101 stays 101, 403 stays 403)", async () => {
    const result = await createWebuiServer(createMockCore(), {
      port: 0,
      host: "127.0.0.1",
      apiKey: "test-secret",
      sessionTokenTtlMin: 60,
    });
    server = result.server;
    wsServer = result.wsServer;
    // Bogus XFH alongside loopback Host/Origin: Bun 1.4.2 consumes no
    // forwarded headers, so the gate's view is unchanged and the upgrade
    // still passes.
    const good = await rawHandshake(server.port, {
      host: "localhost",
      origin: "http://localhost:3001",
      "x-forwarded-host": "attacker.example",
    });
    expect(good.statusLine).toContain("101");
    // And a foreign Host cannot be laundered back to 101 by XFH either.
    const bad = await rawHandshake(server.port, {
      host: "attacker.example",
      origin: "http://attacker.example",
      "x-forwarded-host": "localhost",
    });
    expect(bad.statusLine).toContain("403");
  });
});
