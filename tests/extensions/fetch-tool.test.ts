import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import {
  FetchTool,
  isPrivateAddress,
  assertPublicHost,
  resolvePublicHost,
  create as createFetchExtension,
  fetchWithSafeRedirects,
  classifyFetchFailure,
} from "@extensions/fetch-tool/index.ts";
import { buildUnifiedSchema, resolveKey } from "@core/config/schema-loader.ts";
import { TransientError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import { getDisplay, resultStr, withMockFetch, textResponse } from "../helpers.ts";
import { bootLiveStore, publishLive, registerWithLiveStore } from "../mocks/config-live.ts";

// ── Local Test Server ──────────────────────────────────────────────────────

// Ephemeral port (0): fixed ports collide when two `bun test` runs are
// concurrent. Assigned in startTestServer, read by the tests at run time.
let TEST_PORT = 0;
let BASE_URL = "";

let server: ReturnType<typeof Bun.serve> | null = null;

const sampleHtml = `<!DOCTYPE html>
<html>
<head><title>Test Page</title></head>
<body><h1>Hello World</h1><p>This is a test page.</p></body>
</html>`;

const sampleJson = { id: 1, title: "Test Post", body: "Lorem ipsum", userId: 1 };

function startTestServer(): void {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const method = req.method;

      // /html — serves HTML content
      if (url.pathname === "/html") {
        return new Response(sampleHtml, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // /json — serves JSON content
      if (url.pathname === "/json") {
        return new Response(JSON.stringify(sampleJson), {
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }

      // /echo — echoes back request details (method, headers, body)
      if (url.pathname === "/echo") {
        const headers: Record<string, string> = {};
        req.headers.forEach((value, key) => {
          headers[key] = value;
        });
        let body: string | null = null;
        if (["POST", "PUT", "PATCH"].includes(method)) {
          body = ""; // will be filled below
        }
        return req.text().then((text) => {
          body = text || null;
          return new Response(JSON.stringify({ method, headers, body }), {
            headers: { "Content-Type": "application/json" },
          });
        });
      }

      // /status/:code — returns a specific HTTP status code
      if (url.pathname.startsWith("/status/")) {
        const code = parseInt(url.pathname.split("/")[2] ?? "404", 10);
        return new Response(`Status ${code}`, {
          status: code,
          headers: { "Content-Type": "text/plain" },
        });
      }

      // /headers — returns the request headers as JSON
      if (url.pathname === "/headers") {
        const headers: Record<string, string> = {};
        req.headers.forEach((value, key) => {
          headers[key] = value;
        });
        return new Response(JSON.stringify(headers), {
          headers: { "Content-Type": "application/json" },
        });
      }

      // /plaintext — serves plain text
      if (url.pathname === "/plaintext") {
        return new Response("Hello, plain text!", {
          headers: { "Content-Type": "text/plain" },
        });
      }

      // /empty — returns empty body
      if (url.pathname === "/empty") {
        return new Response("", {
          headers: { "Content-Type": "text/plain" },
        });
      }

      // /slow — responds after a 2s delay (timeout tests)
      if (url.pathname === "/slow") {
        return new Promise<Response>((resolve) =>
          setTimeout(
            () =>
              resolve(
                new Response("slow", {
                  headers: { "Content-Type": "text/plain" },
                }),
              ),
            2000,
          ),
        );
      }

      // /huge — large response body (read-cap + truncation tests).
      // Must exceed MAX_RESPONSE_CHARS (2_000_000) to exercise the read cap.
      if (url.pathname === "/huge") {
        return new Response("x".repeat(2_500_000), {
          headers: { "Content-Type": "text/plain" },
        });
      }

      // 1x1 transparent PNG, reused by the image-response tests.
      const TINY_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );

      // /image.png — a real PNG served as image/png (image attachment tests)
      if (url.pathname === "/image.png") {
        return new Response(TINY_PNG, { headers: { "Content-Type": "image/png" } });
      }

      // /image-params — jpeg content-type with a charset parameter
      if (url.pathname === "/image-params") {
        return new Response(TINY_PNG, {
          headers: { "Content-Type": "image/jpeg; charset=binary" },
        });
      }

      // /image-unsupported — image type outside the supported set
      if (url.pathname === "/image-unsupported") {
        return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
      }

      // /image-huge — exceeds the 10MB image cap (without allocating 10MB:
      // one shared 64KB chunk pulled 170x, then closed; the byte cap must bail out)
      if (url.pathname === "/image-huge") {
        const chunk = new Uint8Array(64 * 1024).fill(7);
        let pulls = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            // Finite on purpose: an endless stream deadlocks bun <=1.3.x servers
            // (oven-sh/bun#32469 — Bun.serve ignores backpressure, pull floods
            // the event loop and the client fetch never resolves).
            if (++pulls > 170) {
              controller.close(); // 170 * 64KB = 10.6MB > 10MB cap
              return;
            }
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { headers: { "Content-Type": "image/png" } });
      }

      // /redirect/* — redirect endpoints for SSRF redirect-protection tests
      if (url.pathname === "/redirect/ok") {
        return new Response(null, { status: 302, headers: { Location: "/json" } });
      }
      if (url.pathname === "/redirect/private") {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1:1/none" },
        });
      }
      if (url.pathname === "/redirect/scheme") {
        return new Response(null, {
          status: 302,
          headers: { Location: "file:///etc/passwd" },
        });
      }
      if (url.pathname === "/redirect/loop") {
        return new Response(null, {
          status: 302,
          headers: { Location: "/redirect/loop" },
        });
      }
      if (url.pathname === "/redirect/post303") {
        return new Response(null, { status: 303, headers: { Location: "/echo" } });
      }
      if (url.pathname === "/redirect/keep307") {
        return new Response(null, { status: 307, headers: { Location: "/echo" } });
      }
      // Cross-origin hop: localhost -> 127.0.0.1 is a different origin to
      // WHATWG fetch even though it lands on the same test server.
      if (url.pathname === "/redirect/crosshost") {
        return new Response(null, {
          status: 302,
          headers: { Location: `http://127.0.0.1:${TEST_PORT}/echo` },
        });
      }
      if (url.pathname === "/redirect/samehost") {
        return new Response(null, { status: 302, headers: { Location: "/echo" } });
      }

      // /slowhop — 150ms delay, then a self-redirect: a chain of slow hops
      // for the shared-deadline test.
      if (url.pathname === "/slowhop") {
        return new Promise<Response>((resolve) =>
          setTimeout(
            () =>
              resolve(
                new Response(null, { status: 302, headers: { Location: "/slowhop" } }),
              ),
            150,
          ),
        );
      }

      // Default: 404
      return new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain" },
      });
    },
  });
  TEST_PORT = server.port!;
  BASE_URL = `http://localhost:${TEST_PORT}`;
}

async function stopTestServer(): Promise<void> {
  if (server) {
    server.stop();
    server = null;
  }
}

// Started once for the whole file: the input-validation and URL-restriction
// tests reference BASE_URL without issuing requests, so the port must be
// assigned before any test runs.
beforeAll(() => {
  startTestServer();
});

afterAll(async () => {
  await stopTestServer();
});

// ── Tool Definition ─────────────────────────────────────────────────────────

describe("FetchTool", () => {
  it("has correct tool name", () => {
    expect(FetchTool.TOOL_NAME).toBe("fetch");
  });

  it("generates tool definition with all HTTP methods", () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const def = tool.toToolDef();
    expect(def.function.name).toBe("fetch");
    expect(def.function.parameters.required).toEqual(["url"]);
    const props = def.function.parameters.properties as Record<string, unknown>;
    expect(props).toHaveProperty("method");
    expect(props).toHaveProperty("headers");
    expect(props).toHaveProperty("body");
    expect(props).toHaveProperty("showOriginal");
    expect((props.showOriginal as Record<string, unknown>).type).toBe("boolean");
  });


});

// ── Input validation ───────────────────────────────────────────────────────

describe("FetchTool input validation", () => {
  it("returns error for missing URL", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(JSON.stringify({ method: "GET" }));
    expect(getDisplay(result)).toContain("Missing required argument: url");
  });

  it("returns error for empty input", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute("");
    expect(getDisplay(result)).toContain("Missing required argument: url");
  });

  it("returns error for null input", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(null);
    expect(getDisplay(result)).toContain("Missing required argument: url");
  });

  it("returns error for invalid JSON", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute("not valid json");
    expect(getDisplay(result)).toContain("Error parsing arguments");
  });

  it("returns error for invalid HTTP method", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(
      JSON.stringify({ url: `${BASE_URL}/html`, method: "INVALID" }),
    );
    expect(getDisplay(result)).toContain("Invalid HTTP method");
  });

  it("normalizes method to uppercase", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    let result: unknown;
    let threw = false;
    try {
      result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/html`, method: "get" }),
      );
    } catch (e) {
      threw = true;
      result = e;
    }
    const str = threw ? (result as Error).message : getDisplay(result as Record<string, unknown>);
    expect(str).not.toContain("Invalid HTTP method");
    expect(str).not.toContain("Error parsing arguments");
  });

  it("handles object input", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    let result: unknown;
    let threw = false;
    try {
      result = await tool.execute({ url: `${BASE_URL}/html` });
    } catch (e) {
      threw = true;
      result = e;
    }
    const str = threw ? (result as Error).message : getDisplay(result as Record<string, unknown>);
    expect(str).not.toContain("Error parsing arguments");
  });

  for (const val of [true, false, "true"]) {
    it(`accepts showOriginal: ${JSON.stringify(val)} without parse error`, async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      let result: unknown;
      let threw = false;
      try {
        result = await tool.execute(
          JSON.stringify({ url: `${BASE_URL}/html`, showOriginal: val }),
        );
      } catch (e) {
        threw = true;
        result = e;
      }
      const str = threw ? (result as Error).message : getDisplay(result as Record<string, unknown>);
      expect(str).not.toContain("Error parsing arguments");
      expect(str).not.toContain("Invalid");
    });
  }
});

// ── URL restrictions (scheme gate + private host gate) ─────────────────────

describe("FetchTool URL restrictions", () => {
  const PRIVATE_V4 = [
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.255",
    "192.0.2.1",
    "192.0.0.1",
    "192.88.99.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "240.0.0.1",
    "254.1.2.3",
    "255.255.255.255",
  ];
  const PUBLIC_V4 = [
    "8.8.8.8",
    "93.184.216.34",
    "11.0.0.1",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.0.1.1",
    "192.0.3.1",
    "192.88.98.255",
    "192.88.100.1",
    "198.17.255.255",
    "198.20.0.1",
  ];
  const PRIVATE_V6 = [
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "ff02::1",
    "ff0e::1",
    "2001:db8::1",
    "2002::1",
    "64:ff9b::1",
    "2001::1",
    "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
  ];
  const PUBLIC_V6 = [
    "2606:2800:220:1:248:1893:25c8:1946",
    "2001:4860:4860::8888",
    "2001:db9::1",
    "2003::1",
    "64:ff9c::1",
  ];

  describe("isPrivateAddress (pure classifier)", () => {
    for (const ip of PRIVATE_V4) {
      it(`treats ${ip} as private`, () => {
        expect(isPrivateAddress(ip)).toBe(true);
      });
    }
    for (const ip of PUBLIC_V4) {
      it(`treats ${ip} as public`, () => {
        expect(isPrivateAddress(ip)).toBe(false);
      });
    }
    for (const ip of PRIVATE_V6) {
      it(`treats [${ip}] as private`, () => {
        expect(isPrivateAddress(ip)).toBe(true);
      });
    }
    for (const ip of PUBLIC_V6) {
      it(`treats [${ip}] as public`, () => {
        expect(isPrivateAddress(ip)).toBe(false);
      });
    }
    for (const bad of ["", "garbage", "999.1.1.1", "1.2.3", "12345:::1", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8::"]) {
      it(`fails closed on malformed input ${JSON.stringify(bad)}`, () => {
        expect(isPrivateAddress(bad)).toBe(true);
      });
    }
    it("treats a full-form public IPv6 as public", () => {
      // Full (uncompressed) form of 2001:4860:4860::8888 -- exercises
      // expandIpv6's no-:: path, outside every reserved prefix.
      expect(isPrivateAddress("2001:0486:0486:0000:0000:0000:0000:0888")).toBe(false);
    });
    it("treats a full-form documentation IPv6 as private", () => {
      expect(isPrivateAddress("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe(true);
    });
  });

  describe("scheme gate", () => {
    it("rejects file:// URLs (local file read vector)", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(JSON.stringify({ url: "file:///etc/hostname" }));
      const display = getDisplay(result);
      expect(display).toContain("scheme 'file' is not allowed");
      expect(display).toContain("http, https");
    });

    it("rejects ftp:// by default", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(JSON.stringify({ url: "ftp://example.com/file" }));
      expect(getDisplay(result)).toContain("scheme 'ftp' is not allowed");
    });

    it("rejects data:// by default", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(
        JSON.stringify({ url: "data:text/plain,hello" }),
      );
      expect(getDisplay(result)).toContain("scheme 'data' is not allowed");
    });

    it("accepts a configured additional scheme (no scheme error)", async () => {
      const tool = new FetchTool({
        timeoutMs: 30000,
        maxBodyLength: 8000,
        maxImageSize: 10485760,
        allowedSchemes: ["http", "https", "ftp"],
      });
      // localhost still trips the private-host gate (default) -- the point
      // here is that the error is NOT a scheme rejection.
      const result = await tool.execute(JSON.stringify({ url: "ftp://localhost/pub" }));
      const display = getDisplay(result);
      expect(display).not.toContain("is not allowed. Allowed schemes");
      expect(display).toContain("private or reserved");
    });

    it("rejects an unparseable URL", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(JSON.stringify({ url: "not a url" }));
      expect(getDisplay(result)).toContain("Invalid URL");
    });
  });

  describe("private host gate", () => {
    for (const ip of PRIVATE_V4) {
      it(`rejects ${ip} (literal)`, async () => {
        const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
        const result = await tool.execute(JSON.stringify({ url: `http://${ip}/` }));
        expect(getDisplay(result)).toContain("private or reserved");
      });
    }

    for (const ip of PRIVATE_V6) {
      it(`rejects [${ip}] (literal)`, async () => {
        const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
        const result = await tool.execute(JSON.stringify({ url: `http://[${ip}]/` }));
        expect(getDisplay(result)).toContain("private or reserved");
      });
    }

    it("passes public IP literals through the gate (no fetch, no DNS)", async () => {
      // IP literals short-circuit before any network access, so this is safe
      // offline.
      for (const ip of [...PUBLIC_V4, ...PUBLIC_V6]) {
        expect(await assertPublicHost(ip)).toBeNull();
      }
    });

    it("blocks private IP literals at the gate level", async () => {
      for (const ip of [...PRIVATE_V4, ...PRIVATE_V6]) {
        const err = await assertPublicHost(ip);
        expect(err).not.toBeNull();
        expect(err).toContain("private or reserved");
      }
    });

    it("rejects localhost by name (resolves to loopback)", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(
        JSON.stringify({ url: "http://localhost:18932/html" }),
      );
      const display = getDisplay(result);
      expect(display).toContain("private or reserved");
      expect(display).toContain("resolves to");
    });

    it("fails closed on an unresolvable host", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      const result = await tool.execute(
        JSON.stringify({ url: "http://nonexistent.invalid/" }),
      );
      expect(getDisplay(result)).toContain("Could not resolve host");
    });

    it("allows localhost when allowPrivateHosts is true", async () => {
      // Closed port on localhost: the point is that the request is not
      // stopped by the private-host gate (error is connection-level, not
      // "private or reserved").
      const tool = new FetchTool({
        timeoutMs: 30000,
        maxBodyLength: 8000,
        maxImageSize: 10485760,
        allowedSchemes: ["http", "https"],
        allowPrivateHosts: true,
      });
      const result = await tool.execute(
        JSON.stringify({ url: "http://localhost:19999/x" }),
      ).catch((e: unknown) => e);
      const display = result instanceof Error ? result.message : getDisplay(result);
      expect(display).not.toContain("private or reserved");
    });
  });
});

// ── Integration tests (local server) ────────────────────────────────────────

describe("FetchTool integration", () => {
  describe("HTML handling", () => {
    it("converts HTML to GFM when showOriginal is not true", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/html` }),
      );
      expect(typeof result.output).toBe("string");
      const contentType = result.metadata?.get("content_type") || "";
      expect(contentType).toContain("text/html");
      const bodyLength = result.metadata?.get("body_length");
      expect(bodyLength).toBeDefined();
      // Should be converted to markdown — no raw HTML or DOCTYPE
      expect(result.output).not.toContain("<!DOCTYPE html>");
      expect(result.output).not.toContain("<body>");
      expect(result.output).not.toContain("</body>");
    });

    it("returns original HTML when showOriginal is true", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/html`, showOriginal: true }),
      );
      expect(typeof result.output).toBe("string");
      const contentType = result.metadata?.get("content_type") || "";
      expect(contentType).toContain("text/html");
      expect(result.output.toLowerCase()).toContain("<!doctype html>");
    });
  });

  describe("JSON handling", () => {
    it("returns JSON content as-is regardless of showOriginal", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/json` }),
      );
      expect(typeof result.output).toBe("string");
      const contentType = result.metadata?.get("content_type") || "";
      expect(contentType).toContain("application/json");
      const parsed = JSON.parse(result.output);
      expect(parsed.id).toBe(1);
      expect(parsed.title).toBe("Test Post");
    });

    it("returns JSON content unchanged when showOriginal is true", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/json`, showOriginal: true }),
      );
      expect(typeof result.output).toBe("string");
      const contentType = result.metadata?.get("content_type") || "";
      expect(contentType).toContain("application/json");
      const parsed = JSON.parse(result.output);
      expect(parsed.id).toBe(1);
    });
  });

  describe("HTTP methods", () => {
    it("sends GET request", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/echo`, method: "GET" }),
      );
      const data = JSON.parse(result.output);
      expect(data.method).toBe("GET");
    });

    it("sends POST request with body", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({
          url: `${BASE_URL}/echo`,
          method: "POST",
          body: '{"hello":"world"}',
        }),
      );
      const data = JSON.parse(result.output);
      expect(data.method).toBe("POST");
      expect(data.body).toBe('{"hello":"world"}');
    });

    it("sends PUT request with body", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({
          url: `${BASE_URL}/echo`,
          method: "PUT",
          body: '{"id":1}',
        }),
      );
      const data = JSON.parse(result.output);
      expect(data.method).toBe("PUT");
      expect(data.body).toBe('{"id":1}');
    });

    it("sends PATCH request with body", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({
          url: `${BASE_URL}/echo`,
          method: "PATCH",
          body: '{"name":"updated"}',
        }),
      );
      const data = JSON.parse(result.output);
      expect(data.method).toBe("PATCH");
      expect(data.body).toBe('{"name":"updated"}');
    });

    it("sends DELETE request", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/echo`, method: "DELETE" }),
      );
      const data = JSON.parse(result.output);
      expect(data.method).toBe("DELETE");
    });

    it("sends HEAD request", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/status/200`, method: "HEAD" }),
      );
      // HEAD succeeds with a 200 status and no body content
      expect(result.error).toBeFalsy();
      expect(result.metadata?.get("status")).toBe("200");
    });
  });

  describe("custom headers", () => {
    it("sends custom headers", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({
          url: `${BASE_URL}/headers`,
          headers: { "X-Custom-Header": "test-value" },
        }),
      );
      const data = JSON.parse(result.output);
      expect(data["x-custom-header"]).toBe("test-value");
    });
  });

  describe("content negotiation (Accept)", () => {
    it("prefers markdown over html by default", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(JSON.stringify({ url: `${BASE_URL}/headers` }));
      const accept: string = JSON.parse(result.output)["accept"];
      expect(accept).toBeDefined();
      expect(accept.indexOf("text/markdown")).toBeLessThan(accept.indexOf("text/html"));
      expect(accept).toContain("*/*");
    });

    it("prefers html when showOriginal is true", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/headers`, showOriginal: true }),
      );
      const accept: string = JSON.parse(result.output)["accept"];
      expect(accept.indexOf("text/html")).toBeLessThan(accept.indexOf("text/markdown"));
    });

    it("does not override a caller-supplied Accept header", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/headers`, headers: { accept: "application/xml" } }),
      );
      expect(JSON.parse(result.output)["accept"]).toBe("application/xml");
    });
  });

  describe("status codes", () => {
    it("handles 200 OK", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/status/200` }),
      );
      const status = result.metadata?.get("status");
      expect(status).toBe("200");
    });

    it("handles 404 Not Found", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/status/404` }),
      );
      const status = result.metadata?.get("status");
      expect(status).toBe("404");
    });

    it("handles 500 Internal Server Error", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/status/500` }),
      );
      const status = result.metadata?.get("status");
      expect(status).toBe("500");
    });
  });

  describe("metadata", () => {
    it("returns correct metadata fields", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/json` }),
      );
      expect(result.metadata?.get("url")).toBe(`${BASE_URL}/json`);
      expect(result.metadata?.get("method")).toBe("GET");
      expect(result.metadata?.get("status")).toBe("200");
      expect(result.metadata?.get("content_type")).toContain("application/json");
      expect(result.metadata?.get("body_length")).toBeDefined();
    });

    it("reports body_length correctly", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/plaintext` }),
      );
      const bodyLength = Number(result.metadata?.get("body_length"));
      expect(bodyLength).toBe(result.output.length);
    });
  });

  describe("plain text", () => {
    it("returns plain text content unchanged", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/plaintext` }),
      );
      expect(result.output).toBe("Hello, plain text!");
      const contentType = result.metadata?.get("content_type") || "";
      expect(contentType).toContain("text/plain");
    });
  });

  describe("empty responses", () => {
    it("handles empty response body", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/empty` }),
      );
      expect(result.output).toBe("");
      const bodyLength = Number(result.metadata?.get("body_length"));
      expect(bodyLength).toBe(0);
    });
  });

  describe("connection errors", () => {
    it("throws TransientError on unreachable host", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      await expect(
        tool.execute(JSON.stringify({ url: "http://localhost:19999/nonexistent" }))
      ).rejects.toThrow(/Connection failed/);
    });
  });

  describe("timeouts and large bodies", () => {
    it("aborts slow responses with TransientError when the timeout fires", async () => {
      const tool = new FetchTool({ timeoutMs: 120, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const t0 = Date.now();
      await expect(
        tool.execute(JSON.stringify({ url: `${BASE_URL}/slow` })),
      ).rejects.toThrow(/timed out/);
      // Must not wait for the server's full 2s delay.
      expect(Date.now() - t0).toBeLessThan(1500);
    });

    it("caps large response reads and truncates the display", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/huge` }),
      );
      expect(result.output.length).toBeLessThanOrEqual(8000);
      expect(result.metadata?.get("truncated")).toBe("true");
      // body_length reports the body before display truncation.
      const bodyLength = Number(result.metadata?.get("body_length"));
      expect(bodyLength).toBeGreaterThan(8000);
    });
  });

  describe("retry safety (non-idempotent methods)", () => {
    // TransientError makes the tool executor retry; that must stay
    // available for idempotent GET/HEAD only.
    it("keeps throwing TransientError on GET timeout (safe to retry)", async () => {
      const tool = new FetchTool({ timeoutMs: 120, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      await expect(
        tool.execute(JSON.stringify({ url: `${BASE_URL}/slow`, method: "GET" })),
      ).rejects.toBeInstanceOf(TransientError);
    });

    it("resolves with an error (no retry) when a POST times out", async () => {
      const tool = new FetchTool({ timeoutMs: 120, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const t0 = Date.now();
      const result = await tool.execute(
        JSON.stringify({ url: `${BASE_URL}/slow`, method: "POST", body: "payload" }),
      );
      // Must abort on the tool timeout, not wait out the server's 2s delay.
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(result.success).toBe(false);
      expect(result.error).toContain("timed out");
    });

    it("resolves with an error (no retry) when a PUT cannot connect", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      const result = await tool.execute(
        JSON.stringify({ url: "http://localhost:19999/nonexistent", method: "PUT", body: "payload" }),
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Connection failed");
    });
  });

  describe("error classification", () => {
    it("prefers Bun's code over the message", () => {
      // No "connect"/"network"/"timeout" substring anywhere in the message.
      expect(classifyFetchFailure(Object.assign(new TypeError("boom"), { code: "ECONNREFUSED" }))).toBe("network");
      expect(classifyFetchFailure(Object.assign(new Error("boom"), { code: "ETIMEDOUT" }))).toBe("timeout");
      expect(classifyFetchFailure(Object.assign(new Error("boom"), { code: "ENOTFOUND" }))).toBe("network");
    });

    it("prefers the name when there is no usable code", () => {
      expect(classifyFetchFailure(new DOMException("x", "TimeoutError"))).toBe("timeout");
      expect(classifyFetchFailure(new DOMException("x", "AbortError"))).toBe("abort");
    });

    it("falls back to message substrings when the error carries no code", () => {
      expect(classifyFetchFailure(new Error("socket hang up on connect"))).toBe("network");
      expect(classifyFetchFailure(new Error("request timed out"))).toBe("timeout");
      expect(classifyFetchFailure(new Error("the operation was aborted"))).toBe("abort");
      expect(classifyFetchFailure(new Error("HTTP 418"))).toBeNull();
    });

    it("falls back to substrings for an unrecognised code", () => {
      expect(classifyFetchFailure(Object.assign(new Error("connect reset"), { code: "ERR_WEIRD" }))).toBe("network");
    });

    it("routes a coded transport failure to the retry path", async () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
      await withMockFetch(
        () => Promise.reject(Object.assign(new TypeError("boom"), { code: "ECONNREFUSED" })),
        async () => {
          await expect(
            tool.execute(JSON.stringify({ url: "http://example.com/" })),
          ).rejects.toBeInstanceOf(TransientError);
        },
      );
    });
  });

  describe("redirect SSRF protection", () => {
    const allowAll = async () => ({ error: null, address: null });

    function args(
      overrides: { method?: string; body?: string | null; headers?: Record<string, string> } = {},
    ) {
      return {
        url: "",
        method: (overrides.method || "GET") as "GET",
        headers: overrides.headers ?? {},
        body: overrides.body ?? null,
        showOriginal: false,
        host: null,
      };
    }

    const opts = (checkHost: (host: string) => Promise<{ error: string | null; address: string | null }>) => ({
      allowedSchemes: ["http", "https"],
      checkHost,
    });

    it("follows a relative redirect when the target passes the gates", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/redirect/ok`,
        args(),
        5000,
        opts(allowAll),
      );
      expect(resp.status).toBe(200);
      expect(await resp.text()).toContain("Lorem ipsum");
    });

    it("refuses a redirect to a private host", async () => {
      await expect(
        fetchWithSafeRedirects(
          `${BASE_URL}/redirect/private`,
          args(),
          5000,
          opts(async (h) => ({ error: await assertPublicHost(h), address: null })),
        ),
      ).rejects.toThrow(/private or reserved/);
    });

    it("refuses a redirect to a disallowed scheme", async () => {
      await expect(
        fetchWithSafeRedirects(
          `${BASE_URL}/redirect/scheme`,
          args(),
          5000,
          opts(allowAll),
        ),
      ).rejects.toThrow(/disallowed scheme 'file'/);
    });

    it("stops at the redirect hop limit", async () => {
      await expect(
        fetchWithSafeRedirects(
          `${BASE_URL}/redirect/loop`,
          args(),
          5000,
          { ...opts(allowAll), maxRedirects: 3 },
        ),
      ).rejects.toThrow(/Too many redirects \(limit 3\)/);
    });

    it("downgrades a 303 POST to a GET without body", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/redirect/post303`,
        args({ method: "POST", body: "payload" }),
        5000,
        opts(allowAll),
      );
      const echoed = (await resp.json()) as { method: string; body: unknown };
      expect(echoed.method).toBe("GET");
      expect(echoed.body).toBeNull();
    });

    it("preserves method and body on a 307", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/redirect/keep307`,
        args({ method: "POST", body: "payload" }),
        5000,
        opts(allowAll),
      );
      const echoed = (await resp.json()) as { method: string; body: unknown };
      expect(echoed.method).toBe("POST");
      expect(echoed.body).toBe("payload");
    });

    it("returns a redirect without a Location header as-is, body intact", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/status/302`,
        args(),
        5000,
        opts(allowAll),
      );
      expect(resp.status).toBe(302);
      expect(resp.headers.get("location")).toBeNull();
      expect(await resp.text()).toBe("Status 302");
    });

    it("drops authorization and cookie when a redirect hop crosses origins", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/redirect/crosshost`,
        args({
          headers: {
            Authorization: "Bearer secret-token",
            cookie: "session=abc",
            "X-Keep": "yes",
          },
        }),
        5000,
        opts(allowAll),
      );
      // What the NEXT hop actually receives, per its own echo:
      const echoed = (await resp.json()) as { headers: Record<string, string> };
      expect(echoed.headers.authorization).toBeUndefined();
      expect(echoed.headers.cookie).toBeUndefined();
      expect(echoed.headers["x-keep"]).toBe("yes");
    });

    it("keeps authorization and cookie on a same-origin redirect hop", async () => {
      const resp = await fetchWithSafeRedirects(
        `${BASE_URL}/redirect/samehost`,
        args({ headers: { Authorization: "Bearer secret-token", cookie: "session=abc" } }),
        5000,
        opts(allowAll),
      );
      const echoed = (await resp.json()) as { headers: Record<string, string> };
      expect(echoed.headers.authorization).toBe("Bearer secret-token");
      expect(echoed.headers.cookie).toBe("session=abc");
    });

    it("shares one deadline across the whole redirect chain", async () => {
      // 150ms per hop, deadline 400ms, limit 3: the shared deadline must
      // abort mid-hop-3 (~400ms). Per-hop timeouts would let the chain run
      // to the hop limit (~600ms) and throw "Too many redirects" instead.
      const t0 = Date.now();
      const err = await fetchWithSafeRedirects(
        `${BASE_URL}/slowhop`,
        args(),
        400,
        { ...opts(allowAll), maxRedirects: 3 },
      ).then(() => null, (e: unknown) => e as Error);
      const elapsed = Date.now() - t0;

      expect(err).not.toBeNull();
      expect(err!.name).toBe("TimeoutError");
      expect(err!.message).not.toMatch(/Too many redirects/);
      expect(elapsed).toBeLessThan(550);
    });

    it("tool description advertises redirect checking when protection is on", () => {
      const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"] });
      expect(tool.toToolDef().function.description).toContain("redirect targets");

      const openTool = new FetchTool({
        timeoutMs: 30000,
        maxBodyLength: 8000,
        maxImageSize: 10485760,
        allowedSchemes: ["http", "https"],
        allowPrivateHosts: true,
      });
      expect(openTool.toToolDef().function.description).not.toContain("redirect targets");
    });
  });
});

// ── DNS rebinding: the connection is pinned to the validated address ──

describe("fetch-tool DNS rebinding pinning", () => {
  const pinArgs = (url: string) => ({
    url,
    method: "GET" as const,
    headers: {},
    body: null,
    showOriginal: false,
    host: null,
  });

  it("pins the hop to the validated address so a hostile resolver cannot answer private at connect time", async () => {
    const seen: Array<{ url: string; host: string | null }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), host: new Headers(init?.headers as HeadersInit).get("host") });
      return new Response("ok");
    }) as typeof fetch;
    try {
      // First resolution is public; a hostile resolver would answer
      // 169.254.169.254 at connect time. Pinned, the connection never
      // re-resolves, so that answer is unreachable.
      const resolver = async () => [{ address: "93.184.216.34" }];
      const check = await resolvePublicHost("rebind.example", resolver);
      expect(check.error).toBeNull();
      const resp = await fetchWithSafeRedirects(
        "http://rebind.example/x",
        pinArgs("http://rebind.example/x"),
        5000,
        { allowedSchemes: ["http", "https"], checkHost: (h) => resolvePublicHost(h, resolver), pinnedAddress: check.address },
      );
      expect(resp.status).toBe(200);
      expect(seen[0]!.url).toContain("93.184.216.34");
      expect(seen[0]!.url).not.toContain("rebind.example");
      expect(seen[0]!.host).toBe("rebind.example");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("re-pins each redirect hop to that hop's validated address", async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      calls++;
      return calls === 1
        ? new Response(null, { status: 302, headers: { location: "http://second.example/y" } })
        : new Response("ok");
    }) as typeof fetch;
    try {
      const resp = await fetchWithSafeRedirects(
        "http://first.example/x",
        pinArgs("http://first.example/x"),
        5000,
        {
          allowedSchemes: ["http", "https"],
          checkHost: async (h) => (h === "second.example" ? { error: null, address: "93.184.216.35" } : { error: null, address: null }),
          pinnedAddress: "93.184.216.33",
        },
      );
      expect(resp.status).toBe(200);
      expect(seen[0]).toContain("93.184.216.33");
      expect(seen[1]!).toContain("93.184.216.35");
      expect(seen[1]!).not.toContain("second.example");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("carries the pre-pin hostname as tls.serverName so SNI survives the pin", async () => {
    const sni: Array<string | undefined> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sni.push((init as { tls?: { serverName?: string } } | undefined)?.tls?.serverName);
      return new Response("ok");
    }) as typeof fetch;
    try {
      await fetchWithSafeRedirects(
        "https://tls.example/x",
        pinArgs("https://tls.example/x"),
        5000,
        { allowedSchemes: ["http", "https"], checkHost: async () => ({ error: null, address: "93.184.216.34" }), pinnedAddress: "93.184.216.34" },
      );
      expect(sni).toEqual(["tls.example"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("re-pins the SNI name per redirect hop", async () => {
    const sni: Array<string | undefined> = [];
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sni.push((init as { tls?: { serverName?: string } } | undefined)?.tls?.serverName);
      calls++;
      return calls === 1
        ? new Response(null, { status: 302, headers: { location: "https://second.example/y" } })
        : new Response("ok");
    }) as typeof fetch;
    try {
      await fetchWithSafeRedirects(
        "https://first.example/x",
        pinArgs("https://first.example/x"),
        5000,
        {
          allowedSchemes: ["http", "https"],
          checkHost: async (h) => (h === "second.example" ? { error: null, address: "93.184.216.35" } : { error: null, address: null }),
          pinnedAddress: "93.184.216.33",
        },
      );
      expect(sni).toEqual(["first.example", "second.example"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("passes no serverName for an IP-literal hop", async () => {
    const sni: Array<string | undefined | "absent"> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tls = (init as { tls?: { serverName?: string } } | undefined)?.tls;
      sni.push(tls === undefined ? "absent" : tls.serverName);
      return new Response("ok");
    }) as typeof fetch;
    try {
      await fetchWithSafeRedirects(
        "https://93.184.216.34/x",
        pinArgs("https://93.184.216.34/x"),
        5000,
        { allowedSchemes: ["http", "https"], checkHost: async () => ({ error: null, address: "93.184.216.34" }), pinnedAddress: "93.184.216.34" },
      );
      expect(sni).toEqual(["absent"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── Image responses ─────────────────────────────────────────────────────────

import { ToolContext } from "@core/extensions/tool-context.ts";
import { imageMimeFor } from "@extensions/fetch-tool/index.ts";

function imageCtx(vision: boolean): ToolContext {
  const registry = vision
    ? { "prov/m": { capabilities: { vision: true } } }
    : { "prov/m": { capabilities: {} } };
  return new ToolContext().set("agent", { model: "prov/m", modelRegistry: registry });
}

describe("imageMimeFor", () => {
  it("normalizes supported image types, params and case included", () => {
    expect(imageMimeFor("image/png")).toBe("image/png");
    expect(imageMimeFor("IMAGE/GIF; charset=binary")).toBe("image/gif");
    expect(imageMimeFor("image/webp")).toBe("image/webp");
    expect(imageMimeFor("image/jpeg")).toBe("image/jpeg");
  });

  it("rejects non-images and images outside the supported set", () => {
    expect(imageMimeFor("text/html")).toBeNull();
    expect(imageMimeFor("application/json")).toBeNull();
    expect(imageMimeFor("image/svg+xml")).toBeNull();
    expect(imageMimeFor("")).toBeNull();
  });
});

describe("FetchTool image responses", () => {
  it("attaches a PNG response as an image the model can see", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(JSON.stringify({ url: `${BASE_URL}/image.png` }), imageCtx(true));

    expect(result.success).toBe(true);
    expect(result.images).toHaveLength(1);
    const img = result.images![0] as Record<string, unknown>;
    expect(img.type).toBe("image_url");
    expect(img.mimeType).toBe("image/png");
    // Bytes survive intact: base64 round-trips through the tool result.
    const fetched = Buffer.from(img.data as string, "base64");
    expect(fetched.subarray(1, 4).toString()).toBe("PNG");
    expect(result.output).toContain("Image:");
    expect(result.metadata?.get("content_type")).toBe("image/png");
    expect(result.metadata?.get("status")).toBe("200");
  });

  it("normalizes image content types with parameters", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(
      JSON.stringify({ url: `${BASE_URL}/image-params` }),
      imageCtx(true),
    );
    expect(result.images).toHaveLength(1);
    expect((result.images![0] as Record<string, unknown>).mimeType).toBe("image/jpeg");
  });

  it("fails closed for a non-vision model: error, no image, no bytes read", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(JSON.stringify({ url: `${BASE_URL}/image.png` }), imageCtx(false));

    expect(result.success).toBe(false);
    expect(result.images ?? null).toBeNull();
    expect(result.error).toContain("does not accept image input");
    expect(result.metadata?.get("content_type")).toBe("image/png");
  });

  it("no tool context = unknown model = fail closed", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(JSON.stringify({ url: `${BASE_URL}/image.png` }));
    expect(result.success).toBe(false);
    expect(result.images ?? null).toBeNull();
  });

  it("rejects an endless image stream at the byte cap", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(JSON.stringify({ url: `${BASE_URL}/image-huge` }), imageCtx(true));
    expect(result.success).toBe(false);
    expect(result.error).toContain("too large");
    expect(result.images ?? null).toBeNull();
  });

  it("unsupported image types keep the old text path", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(
      JSON.stringify({ url: `${BASE_URL}/image-unsupported` }),
      imageCtx(true),
    );
    expect(result.images ?? null).toBeNull();
    expect(result.metadata?.get("content_type")).toContain("image/svg+xml");
  });

  it("HEAD on an image URL still returns headers, not an image", async () => {
    const tool = new FetchTool({ timeoutMs: 30000, maxBodyLength: 8000, maxImageSize: 10485760, allowedSchemes: ["http", "https"], allowPrivateHosts: true });
    const result = await tool.execute(
      JSON.stringify({ url: `${BASE_URL}/image.png`, method: "HEAD" }),
      imageCtx(true),
    );
    expect(result.images ?? null).toBeNull();
    expect(result.output).toContain("Headers:");
  });
});

describe("allowPrivateHosts env layer (config schema)", () => {
  // Resolves the REAL fetch-tool extension.json schema through the shared
  // config layer, like every other HOTDOG_* env var.
  const ENV = "HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS";
  const saved = process.env[ENV];
  const setEnv = (v: string | undefined) => {
    if (v === undefined) delete process.env[ENV];
    else process.env[ENV] = v;
  };
  afterAll(() => setEnv(saved));

  const extJson = JSON.parse(
    readFileSync(new URL("../../src/extensions/fetch-tool/extension.json", import.meta.url), "utf-8"),
  );
  const schema = buildUnifiedSchema([{ configSchema: extJson.configSchema }]);
  const resolve = (config: Record<string, unknown> = {}): boolean | undefined =>
    (resolveKey("fetchTool", schema.fetchTool, { config }) as { allowPrivateHosts?: boolean }).allowPrivateHosts;

  it("defaults false with no env and no config", () => {
    setEnv(undefined);
    expect(resolve()).toBe(false);
  });

  it("config file value still works", () => {
    setEnv(undefined);
    expect(resolve({ fetchTool: { allowPrivateHosts: true } })).toBe(true);
  });

  it("env truthy overrides config false", () => {
    setEnv("1");
    expect(resolve()).toBe(true);
    expect(resolve({ fetchTool: { allowPrivateHosts: false } })).toBe(true);
  });

  it("env falsy overrides config true (standard truthy cast)", () => {
    setEnv("0");
    expect(resolve({ fetchTool: { allowPrivateHosts: true } })).toBe(false);
  });

  it("non-castable env values fall through to config", () => {
    setEnv("maybe");
    expect(resolve({ fetchTool: { allowPrivateHosts: true } })).toBe(true);
    expect(resolve()).toBe(false);
  });

  it("sibling properties keep their defaults", () => {
    setEnv("1");
    const resolved = resolveKey("fetchTool", schema.fetchTool, { config: {} }) as Record<string, unknown>;
    expect(resolved.maxBodyLength).toBe(20000);
    expect(resolved.fetchTimeoutMs).toBe(30000);
    expect(resolved.allowedSchemes).toEqual(["http", "https"]);
  });
});

// ── B6b: the live fetchTool block moves the NEXT request (design §4.1, §5.2/§5.3) ──
//
// A REAL createConfigStore() drives the fake core's accessors (the createCore
// shape, §1.2): the tool registers ONCE, publishes go through adopt+swap+
// commit, and every migrated knob -- the caps AND the SSRF posture -- answers
// from the CURRENT generation at the next request. The posture keys are the
// §5.2 DANGER row RULED LIVE 2026-11-10: per-request reads with the §5.3
// audit floor as the mitigation (one line per CHANGE seen at a request, never
// per request). Static-scalar hosts (every suite above) stay pinned forever,
// unchanged. The HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS env layer is resolved
// INTO the block upstream (pinned unmodified in "allowPrivateHosts env layer"
// above), so these per-request getExtensionConfig reads inherit it by
// construction.

describe("B6b live fetchTool block (store publishes, one registration)", () => {
  // Mirrors the extension.json schema defaults the real block carries.
  const bootBlock = (): Record<string, unknown> => ({
    maxBodyLength: 8000,
    maxImageSize: 10485760,
    fetchTimeoutMs: 30000,
    allowedSchemes: ["http", "https"],
    allowPrivateHosts: true, // mock-hosted tests: keep the host gate off the network
  });
  const warnSpy = () => spyOn(logger, "warn").mockImplementation(() => {});
  const liveLines = (spy: ReturnType<typeof warnSpy>): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[config-live]"));

  it("maxBodyLength: the NEXT request truncates at the published cap; prior use answered old", async () => {
    const store = bootLiveStore({ fetchTool: bootBlock() });
    const tool = registerWithLiveStore(store, createFetchExtension).get("fetch");
    await withMockFetch(() => textResponse("x".repeat(100)), async () => {
      const before = await tool.execute(JSON.stringify({ url: "http://8.8.8.8/a" }));
      expect(String(before.output)).toBe("x".repeat(100));
      expect(before.metadata?.get("truncated")).toBeUndefined();

      publishLive(store, { fetchTool: { ...bootBlock(), maxBodyLength: 10 } });
      const after = await tool.execute(JSON.stringify({ url: "http://8.8.8.8/a" }));
      expect(String(after.output)).toBe("x".repeat(10));
      expect(after.metadata?.get("truncated")).toBe("true");
    });
  });

  it("fetchTimeoutMs: the NEXT request races the published timeout; prior use answered old", async () => {
    const store = bootLiveStore({ fetchTool: bootBlock() });
    const tool = registerWithLiveStore(store, createFetchExtension).get("fetch");
    // Prior use answers the boot 30s cap: a fast mock settles with room to spare.
    await withMockFetch(() => textResponse("done"), async () => {
      const before = await tool.execute(JSON.stringify({ url: "http://8.8.8.8/fast" }));
      expect(resultStr(before)).toBe("done");
    });
    publishLive(store, { fetchTool: { ...bootBlock(), fetchTimeoutMs: 1 } });
    // A fetch that only settles when its abort signal fires (the 1ms cap).
    const slowFetch = (_url: string, opts?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    await withMockFetch(slowFetch as never, async () => {
      // GET -> TransientError carrying the timeout that was in force.
      await expect(
        tool.execute(JSON.stringify({ url: "http://8.8.8.8/slow" })),
      ).rejects.toThrow(/timed out after 1ms/);
    });
  });

  it("allowedSchemes (DANGER, live per ruling): the NEXT request honors the published list", async () => {
    const store = bootLiveStore({ fetchTool: bootBlock() });
    const tool = registerWithLiveStore(store, createFetchExtension).get("fetch");

    // Prior use answers old: ftp refused, and the advertised def names the gate.
    const before = await tool.execute(JSON.stringify({ url: "ftp://8.8.8.8/x" }));
    expect(resultStr(before)).toContain("URL scheme 'ftp' is not allowed");

    publishLive(store, { fetchTool: { ...bootBlock(), allowedSchemes: ["http", "https", "ftp"] } });
    await withMockFetch(() => textResponse("ftp ok"), async () => {
      const after = await tool.execute(JSON.stringify({ url: "ftp://8.8.8.8/x" }));
      expect(resultStr(after)).toBe("ftp ok");
    });
  });

  it("allowPrivateHosts (DANGER, live per ruling): flips the SSRF gate both ways, notice honest", async () => {
    const store = bootLiveStore({ fetchTool: { ...bootBlock(), allowPrivateHosts: false } });
    const tool = registerWithLiveStore(store, createFetchExtension).get("fetch");

    // Gate ON (boot): the private target is refused before any bytes move.
    const blocked = await tool.execute(JSON.stringify({ url: "http://127.0.0.1:9/x" }));
    expect(resultStr(blocked)).toContain("Private hosts are not allowed");
    expect(tool.toToolDef().function.description).toContain("Private or reserved hosts");

    publishLive(store, { fetchTool: { ...bootBlock(), allowPrivateHosts: true } });
    await withMockFetch(() => textResponse("metadata-ish"), async () => {
      const opened = await tool.execute(JSON.stringify({ url: "http://127.0.0.1:9/x" }));
      expect(resultStr(opened)).toBe("metadata-ish");
    });
    expect(tool.toToolDef().function.description).not.toContain("Private or reserved hosts");

    // And back off: a security posture never latches loose through a stale capture.
    publishLive(store, { fetchTool: { ...bootBlock(), allowPrivateHosts: false } });
    const reblocked = await tool.execute(JSON.stringify({ url: "http://127.0.0.1:9/x" }));
    expect(resultStr(reblocked)).toContain("Private hosts are not allowed");
  });

  it("§5.3 audit floor: ONE line per posture change at the next request, never per request", async () => {
    const spy = warnSpy();
    try {
      const store = bootLiveStore({ fetchTool: { ...bootBlock(), allowPrivateHosts: false } });
      const tool = registerWithLiveStore(store, createFetchExtension).get("fetch");

      // First requests seed the baseline silently (boot posture is not a
      // change). Mocked: with the gate on, 8.8.8.8 passes the IP check
      // without DNS, but nothing leaves the process.
      await withMockFetch(() => textResponse("ok"), async () => {
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/a" }));
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/b" }));
      });
      expect(liveLines(spy)).toHaveLength(0);

      publishLive(store, {
        fetchTool: { ...bootBlock(), allowPrivateHosts: true, allowedSchemes: ["http", "https", "file"] },
      });
      await withMockFetch(() => textResponse("ok"), async () => {
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/c" }));
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/d" }));
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/e" }));
      });

      // One line per CHANGED vector (the scheme list and the boolean are not
      // secrets -- the ruling prints both sides), zero for the repeat requests.
      const lines = liveLines(spy);
      expect(lines).toEqual([
        "[config-live] fetchTool.allowedSchemes: http,https -> http,https,file",
        "[config-live] fetchTool.allowPrivateHosts: false -> true",
      ]);

      // A no-op publish (same posture) changes nothing and logs nothing.
      publishLive(store, {
        fetchTool: { ...bootBlock(), allowPrivateHosts: true, allowedSchemes: ["http", "https", "file"] },
      });
      await withMockFetch(() => textResponse("ok"), async () => {
        await tool.execute(JSON.stringify({ url: "http://8.8.8.8/f" }));
      });
      expect(liveLines(spy)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("static-scalar hosts stay pinned forever (no store behind them)", () => {
    const tool = new FetchTool({
      timeoutMs: 30000,
      maxBodyLength: 8000,
      maxImageSize: 10485760,
      allowedSchemes: ["HTTP", "https"],
      allowPrivateHosts: true,
    });
    expect(tool.timeoutMs).toBe(30000);
    expect(tool.maxBodyLength).toBe(8000);
    expect(tool.maxImageSize).toBe(10485760);
    expect(tool.allowedSchemes).toEqual(["http", "https"]);
    expect(tool.allowPrivateHosts).toBe(true);
    const store = bootLiveStore({ fetchTool: { ...bootBlock(), maxBodyLength: 1 } });
    publishLive(store, { fetchTool: { ...bootBlock(), maxBodyLength: 1, allowPrivateHosts: false } });
    expect(tool.maxBodyLength).toBe(8000);
    expect(tool.allowPrivateHosts).toBe(true);
  });
});
