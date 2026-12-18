// Fetch-tool extension — provides the fetch tool for making HTTP requests.

import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { hotdogFetch, readCappedBody, readCappedBytes, VALID_METHODS, METHODS_WITH_BODY } from "@utils/fetch.ts";
import {
  toolDef,
  param,
  ToolResult,
  parseToolInput,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { modelAcceptsImages } from "@core/config/providers.ts";
import { htmlToMarkdown } from "@utils/html-to-markdown.ts";
import { TransientError } from "@core/error.ts";
import { HOOKS } from "@core/hooks.ts";
import {
  type CoreContext,
  type ConfigKnob,
  type ExtensionInstance,
  type ToolContext,
  getExtensionConfig,
  readKnob,
} from "@core/extensions/types.ts";
import { logger } from "@utils/logger.ts";

/**
 * Content negotiation: hotdog converts HTML to markdown, but servers that
 * already speak markdown (GitHub, docs sites, raw endpoints) should send it
 * directly instead of making us parse far more bytes than we need. The
 * caller's own Accept header always wins (see withDefaultAccept).
 */
const ACCEPT_MARKDOWN_FIRST = "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1";
const ACCEPT_HTML_FIRST = "text/html, text/markdown;q=0.9, text/plain;q=0.8, */*;q=0.1";

/** Add the negotiation Accept header unless the caller supplied one (any case). */
export function withDefaultAccept(
  headers: Record<string, string>,
  showOriginal: boolean,
): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "accept") return headers;
  }
  return { Accept: showOriginal ? ACCEPT_HTML_FIRST : ACCEPT_MARKDOWN_FIRST, ...headers };
}

/** 3xx statuses with a Location header we may follow (after re-validation). */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Cap on manual redirect hops; deeper chains are almost never legitimate. */
const MAX_REDIRECTS = 5;

interface FetchArgs {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  showOriginal: boolean;
  host: string | null;
}

interface ParseResult {
  args: FetchArgs | null;
  error: string | null;
}

/**
 * The knobs the fetch tool is built with: scalar-or-reader.
 * Plain scalars stay pinned forever (test doubles, any host without a store);
 * the extension entry passes readers over the live fetchTool block, so every
 * request resolves its own caps AND its SSRF posture (a DANGER-class pair,
 * live per request, with the audit floor as mitigation).
 */
interface FetchToolOptions {
  timeoutMs: ConfigKnob<number>;
  maxBodyLength: ConfigKnob<number>;
  /**
   * Image response cap in bytes; larger images are rejected. Schema-owned:
   * fetchTool.maxImageSize.
   */
  maxImageSize: ConfigKnob<number>;
  /** URL schemes permitted by the fetch tool (schema-owned: fetchTool.allowedSchemes).
   *  DANGER-class: adding `file:` opens a local-read channel. Live per-request. */
  allowedSchemes: ConfigKnob<string[]>;
  /**
   * When false (default), hosts that are -- or resolve to -- private or
   * reserved addresses (loopback, RFC1918, link-local/metadata, ULA, CGNAT,
   * IPv4-mapped) are refused. DANGER-class: true opens the
   * link-local/cloud-metadata class (169.254.169.254-style credential
   * endpoints). Live per-request; the ruling's mitigation is the audit line.
   */
  allowPrivateHosts?: ConfigKnob<boolean | undefined>;
}

export class FetchTool {
  static readonly TOOL_NAME = "fetch";
  metadata: ToolMetadata = { sideEffects: true, difficulty: 1, tags: ["network"] };

  // The knob accessors below answer a scalar knob exactly
  // as the old readonly fields did and re-call a reader knob at each use.
  #timeoutMs: ConfigKnob<number>;
  #maxBodyLength: ConfigKnob<number>;
  #maxImageSize: ConfigKnob<number>;
  #allowedSchemes: ConfigKnob<string[]>;
  #allowPrivateHosts: ConfigKnob<boolean | undefined>;
  /** Last posture SEEN by execute() -- the baseline for the audit lines. */
  #lastPosture: { schemes: string[]; allowPrivate: boolean } | null = null;

  constructor(options: FetchToolOptions) {
    this.#timeoutMs = options.timeoutMs;
    this.#maxBodyLength = options.maxBodyLength;
    this.#maxImageSize = options.maxImageSize;
    this.#allowedSchemes = options.allowedSchemes;
    this.#allowPrivateHosts = options.allowPrivateHosts;
  }

  get timeoutMs(): number {
    return readKnob(this.#timeoutMs);
  }

  get maxBodyLength(): number {
    return readKnob(this.#maxBodyLength);
  }

  get maxImageSize(): number {
    return readKnob(this.#maxImageSize);
  }

  /** Scheme normalization moved from the ctor into the read: scalar and
   *  reader knobs both answer a lower-cased copy per use (byte-identical to
   *  the old ctor-normalized field for scalar hosts). */
  get allowedSchemes(): string[] {
    return readKnob(this.#allowedSchemes).map((s) => s.toLowerCase());
  }

  get allowPrivateHosts(): boolean {
    return readKnob(this.#allowPrivateHosts) ?? false;
  }

  /**
   * Audit floor for the DANGER row (live per request): the
   * posture reads live, so a trust change must never pass silently. Diff
   * against the posture last SEEN at a request; the first observation seeds
   * the baseline without logging (boot posture is not a change), then ONE
   * line per changed vector fires at the next request -- never per request.
   * Grep shape "[config-live] <keyPath>: <summary>". Schemes and the boolean
   * are NOT secrets (the ruling: scheme list / boolean may print); the vectors
   * stay explicit: `file:` in schemes opens local read, allowPrivateHosts
   * true opens the link-local/metadata class.
   */
  #auditPosture(schemes: string[], allowPrivate: boolean): void {
    const last = this.#lastPosture;
    if (last) {
      if (last.schemes.join(",") !== schemes.join(",")) {
        logger.warn(
          `[config-live] fetchTool.allowedSchemes: ${last.schemes.join(",")} -> ${schemes.join(",")}`,
        );
      }
      if (last.allowPrivate !== allowPrivate) {
        logger.warn(
          `[config-live] fetchTool.allowPrivateHosts: ${last.allowPrivate} -> ${allowPrivate}`,
        );
      }
    }
    this.#lastPosture = { schemes, allowPrivate };
  }

  toToolDef() {
    const restrictions = [
      `Only these URL schemes are allowed: ${this.allowedSchemes.join(", ")}.`,
      !this.allowPrivateHosts
        ? "Private or reserved hosts (localhost, 10.x, 192.168.x, 169.254.x, etc.) are not allowed, including as redirect targets."
        : null,
    ]
      .filter(Boolean)
      .join(" ");
    return toolDef(
      FetchTool.TOOL_NAME,
      `Perform a web request to a URL. Supports ${VALID_METHODS.join(", ")} methods with optional headers and body. Returns the response body, status code, and content type. When showOriginal is true, returns the raw response body without markdown conversion. Sends an Accept header preferring markdown (HTML when showOriginal is set); a caller-supplied Accept header overrides it. Image responses (PNG, JPEG, WebP, GIF) are returned as image attachments the model can see. ${restrictions}`,
      {
        properties: {
          url: param("string", "The URL to fetch"),
          method: param("string", "HTTP method to use", {
            enum: VALID_METHODS,
            default: "GET",
          }),
          headers: param("object", "Optional HTTP headers as key-value pairs"),
          body: param("string", `Optional request body (for ${METHODS_WITH_BODY.join(", ")})`),
          showOriginal: param(
            "boolean",
            "If true, return the original raw response body without markdown conversion.",
            { default: false },
          ),
        },
        required: ["url"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx?: ToolContext): Promise<ToolResult> {
    // One live read per request for the knobs used below (no torn
    // mid-call posture: the scheme gate, the redirect re-validation and the
    // timeout message all see the same generation). The DANGER vectors are
    // per-request; a posture change is audited here.
    const allowedSchemes = this.allowedSchemes;
    const allowPrivateHosts = this.allowPrivateHosts;
    const timeoutMs = this.timeoutMs;
    const maxBodyLength = this.maxBodyLength;
    const maxImageSize = this.maxImageSize;
    this.#auditPosture(allowedSchemes, allowPrivateHosts);

    const { args, error } = parseArgs(input, allowedSchemes);
    if (!args) {
      return ToolResult.err(error);
    }

    const { url, method, showOriginal, host } = args;
    const fetchArgs = { ...args, headers: withDefaultAccept(args.headers, showOriginal) };

    let pinnedAddress: string | null = null;
    if (!allowPrivateHosts && host) {
      const check = await resolvePublicHost(host);
      if (check.error) {
        return ToolResult.err(check.error);
      }
      pinnedAddress = check.address;
    }

    try {
      // Default fetch() follows redirects blindly, so a public host that 302s
      // to a private one would bypass the private-host gate. With protection
      // on, follow redirects manually and re-validate every hop.
      const resp = allowPrivateHosts
        ? await hotdogFetch(url, fetchArgs, timeoutMs)
        : await fetchWithSafeRedirects(url, fetchArgs, timeoutMs, {
            allowedSchemes,
            checkHost: resolvePublicHost,
            pinnedAddress,
          });
      const contentType = resp.headers.get("content-type") || "";
      const isJson = contentType.includes("application/json");
      const reason = resp.statusText || "Unknown";

      if (method === 'HEAD') {
        const respHeaders = Array.from(resp.headers.entries()).map(([name, val]) => `${name}: ${val}`).join("\n");
        return ToolResult.ok(`Headers:\n${respHeaders}`).withEntries({
          url,
          method,
          status: String(resp.status),
          status_text: reason,
        });
      }

      // Must run before readCappedBody (utf-8 decoding corrupts binary) and before any bytes are read the vision gate rejects
      const imageMime = imageMimeFor(contentType);
      if (imageMime) {
        return await readImageResponse(resp, imageMime, url, method, reason, maxImageSize, ctx);
      }

      // Hard cap on what we read, so a huge or never-ending response cannot exhaust memory before the display cap applies.
      const { text: rawBody, truncated: readTruncated } = await readCappedBody(resp, MAX_RESPONSE_CHARS);

      let respBody = rawBody;
      if (isJson) {
        try {
          respBody = JSON.stringify(JSON.parse(rawBody));
        } catch {
          // Truncated or malformed JSON -- keep the raw text.
        }
      }

      let bodyLength = respBody.length;

      let truncated = readTruncated || bodyLength > maxBodyLength;

      // When showOriginal is not true, convert HTML to GFM using our
      // built-in HTMLRewriter-based converter.
      if (!showOriginal && !isJson && contentType.includes("html")) {
        respBody = htmlToMarkdown(respBody);
        bodyLength = respBody.length;
        truncated = readTruncated || bodyLength > maxBodyLength;
      }

      return ToolResult.ok(truncated ? respBody.slice(0, maxBodyLength) : respBody).withEntries({
        url,
        method,
        status: String(resp.status),
        status_text: reason,
        content_type: contentType,
        body_length: String(bodyLength),
        ...(truncated ? { truncated: "true" } : {}),
      });
    } catch (e: unknown) {
      const err = e as Error;
      const msg = err.message || String(e);
      // TransientError makes the tool executor retry the call. Retrying is
      // only safe for idempotent methods: a timed-out or dropped POST/PUT/
      // PATCH to an arbitrary third-party endpoint may already have been
      // executed once, so non-GET/HEAD failures resolve as plain errors.
      const retryable = method === "GET" || method === "HEAD";
      const fail = (message: string) => {
        if (retryable) throw new TransientError(message);
        return ToolResult.err(message);
      };
      switch (classifyFetchFailure(e)) {
        case "timeout":
          return fail(`Request to ${url} timed out after ${timeoutMs}ms`);
        case "abort":
          return fail(`Request to ${url} was aborted`);
        case "network":
          return fail(`Connection failed for ${url}: ${msg}`);
        default:
          return ToolResult.err(`Error: ${msg}`);
      }
    }
  }
}

/** Bun tags transport failures with a machine-readable code; the message
 *  substrings are the fallback for errors that carry none. */
const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "CONNECT_TIMEOUT",
  "HEADERS_TIMEOUT",
  "BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
  "EPROTO",
  "UND_ERR_SOCKET",
]);

/**
 * Which failure a fetch threw: timeout, abort, transport, or none of those.
 * Bun's name and code decide while they say something; the message substrings
 * only run for errors carrying neither, or a code outside both sets.
 * @internal Exported for testing.
 */
export function classifyFetchFailure(err: unknown): "timeout" | "abort" | "network" | null {
  const e = err as { name?: string; code?: unknown; message?: string } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (e?.name === "TimeoutError" || TIMEOUT_CODES.has(code)) return "timeout";
  if (e?.name === "AbortError") return "abort";
  if (NETWORK_CODES.has(code)) return "network";
  const msg = e?.message ?? "";
  if (msg.includes("timed out") || msg.includes("timeout")) return "timeout";
  if (msg.includes("aborted")) return "abort";
  if (msg.includes("connect") || msg.includes("network")) return "network";
  return null;
}

export interface SafeRedirectOptions {
  allowedSchemes: string[];
  /** Public-host gate per hop: refusal message (or null when allowed) plus the resolved address to pin the hop's connection to. */
  checkHost: (host: string) => Promise<HostCheck>;
  maxRedirects?: number;
  /** Resolved address for the FIRST hop (from the caller's pre-check); pinned like redirect hops. */
  pinnedAddress?: string | null;
}

/**
 * Like hotdogFetch(), but follows redirects manually so every hop's target
 * passes the same scheme + host gate as the original URL.
 *
 * fetch() follows redirects by default, so a public host that 302s to a
 * private one (cloud metadata, localhost services) would bypass the
 * private-host check. Each hop is re-validated before following, and each
 * hop's connection is pinned to the address the gate validated (see
 * pinHop), so a hostile resolver cannot answer a different address at
 * connect time.
 * @internal Exported for testing.
 */
export async function fetchWithSafeRedirects(
  url: string,
  args: FetchArgs,
  timeoutMs: number,
  { allowedSchemes, checkHost, maxRedirects = MAX_REDIRECTS, pinnedAddress }: SafeRedirectOptions,
): Promise<Response> {
  let current = url;
  let method = args.method;
  let body = args.body;
  // ONE deadline for the whole chain: a fresh per-hop timeout would let an
  // N-hop redirect run N * timeoutMs.
  const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  // Credentials belong to the origin the caller aimed at; a hop to a
  // different origin must not carry them over (WHATWG fetch and curl both
  // strip authorization cross-host). Origin of the previous hop; null until
  // the first hop runs.
  let prevOrigin: string | null = null;
  // Hop 0's connection is pinned to the address the caller's pre-check
  // validated; redirect hops re-pin from their own checkHost result below.
  let pinned = pinnedAddress ? pinHop(url, pinnedAddress) : null;

  for (let hop = 0; ; hop++) {
    let headers = args.headers;
    const origin = new URL(current).origin;
    if (prevOrigin !== null && origin !== prevOrigin) {
      headers = withoutCredentialHeaders(headers);
    }
    prevOrigin = origin;

    // The shared deadline owns the timeout; a per-hop timeoutMs here would
    // multiply it across the chain.
    const resp = await hotdogFetch(pinned ? pinned.url : current, {
      ...args,
      method,
      body,
      redirect: "manual",
      headers: pinned ? { ...headers, host: pinned.host } : headers,
      // The URL host is the pinned IP, so SNI would be the IP and the cert's
      // altname check would fail; hand Bun the pre-pin name to validate.
      ...(pinned?.serverName ? { tls: { serverName: pinned.serverName } } : null),
      signal: deadline,
    });

    if (!REDIRECT_STATUSES.has(resp.status)) return resp;

    if (hop >= maxRedirects) {
      await discardBody(resp);
      throw new Error(`Too many redirects (limit ${maxRedirects}) starting from ${url}`);
    }

    const location = resp.headers.get("location");
    if (!location) return resp;
    await discardBody(resp);

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(`Redirect from ${current} has an invalid Location header: ${location}`);
    }

    const scheme = next.protocol.replace(/:$/, "").toLowerCase();
    if (!allowedSchemes.includes(scheme)) {
      throw new Error(`Redirect to disallowed scheme '${scheme}' refused: ${next.href}`);
    }

    const nextHost = next.hostname.replace(/^\[|\]$/g, "");
    if (nextHost) {
      const check = await checkHost(nextHost);
      if (check.error) {
        throw new Error(`Redirect refused: ${check.error}`);
      }
      pinned = check.address ? pinHop(next.href, check.address) : null;
    }

    // Per the fetch spec, 303 always becomes a GET, and 301/302 downgrade
    // non-GET/HEAD to GET (dropping the body). 307/308 preserve both.
    if (
      resp.status === 303 ||
      ((resp.status === 301 || resp.status === 302) &&
        method !== "GET" &&
        method !== "HEAD")
    ) {
      method = "GET";
      body = null;
    }

    current = next.href;
  }
}

/** Header names that must not cross an origin boundary on a redirect hop. */
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie"]);

/** Drop credential headers (matched case-insensitively) from a hop's bag. */
function withoutCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/** Release a redirect response's body so the connection can be recycled. */
async function discardBody(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    // connection already gone
  }
}

/** Image types the harness can hand to a vision model (same set as @-refs / read). */
const SUPPORTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/**
 * Normalize a content-type ("image/jpeg; charset=binary") to the attachable image MIME,
 * or null when the type isn't one vision models accept as input.
 * @internal Exported for testing.
 */
export function imageMimeFor(contentType: string): string | null {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return SUPPORTED_IMAGE_MIME.has(base) ? base : null;
}

/**
 * Turn an image response into a tool result carrying the base64 image attachment.
 * The vision gate runs before reading. Too-large images are rejected outright.
 */
async function readImageResponse(
  resp: Response,
  mimeType: string,
  url: string,
  method: string,
  reason: string,
  maxImageSize: number,
  ctx?: ToolContext,
): Promise<ToolResult> {
  const baseEntries = {
    url,
    method,
    status: String(resp.status),
    status_text: reason,
    content_type: mimeType,
  };

  const agent = ctx?.get?.("agent") as
    | { model?: string; modelRegistry?: Record<string, never> }
    | undefined;
  if (!modelAcceptsImages(agent?.model, agent?.modelRegistry ?? null)) {
    await discardBody(resp);
    return ToolResult.err(
      `Response is an image (${mimeType}) but the current model does not accept image input.`,
    ).withEntries(baseEntries);
  }

  const { bytes } = await readCappedBytes(resp, maxImageSize);
  if (!bytes) {
    return ToolResult.err(
      `Image response too large (max ${Math.round(maxImageSize / 1024 / 1024)}MB): ${url}`,
    ).withEntries(baseEntries);
  }

  return ToolResult.ok(`Image: ${url} (${mimeType}, ${(bytes.length / 1024).toFixed(1)}KB)`)
    .withImages([{ type: "image_url", mimeType, data: Buffer.from(bytes).toString("base64") }])
    .withEntries({ ...baseEntries, body_length: String(bytes.length) });
}

/** Parse and validate fetch tool arguments. */
function parseArgs(input: string | Record<string, unknown> | null, allowedSchemes: string[]): ParseResult {
  if (!input || (typeof input === "string" && input.trim().length === 0)) {
    return { args: null, error: "Missing required argument: url" };
  }

  const json = parseToolInput(input);
  if (!json) {
    return { args: null, error: "Error parsing arguments" };
  }

  const url = json.url;
  if (!url || typeof url !== "string") {
    return { args: null, error: "Missing required argument: url" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { args: null, error: `Invalid URL: ${url}` };
  }

  // Scheme gate: blocks file:// (local file reads), data://, gopher://, etc.
  const scheme = parsedUrl.protocol.replace(/:$/, "").toLowerCase();
  if (!allowedSchemes.some((s) => s.toLowerCase() === scheme)) {
    return {
      args: null,
      error: `URL scheme '${scheme}' is not allowed. Allowed schemes: ${allowedSchemes.join(", ")}`,
    };
  }

  // Validate method
  const method = ((json.method as string) || "GET").toUpperCase();
  if (!VALID_METHODS.includes(method)) {
    return {
      args: null,
      error: `Invalid HTTP method: '${method}'. Supported: ${VALID_METHODS.join(", ")}`,
    };
  }

  const headers =
    json.headers && typeof json.headers === "object" ? (json.headers as Record<string, string>) : {};
  const body = typeof json.body === "string" ? json.body : null;
  const showOriginal = json.showOriginal === true;

  return {
    // Bun (unlike Node) keeps the brackets in hostname for IPv6 literals.
    args: {
      url,
      method,
      headers,
      body,
      showOriginal,
      host: parsedUrl.hostname.replace(/^\[|\]$/g, "") || null,
    },
    error: null,
  };
}

/**
 * Refuse hosts that are, or resolve to, private/reserved addresses.
 * Returns an error message to hand to the model, or null when the host is
 * public. Fails closed: unresolvable hosts are rejected.
 *
 * Redirect targets are NOT checked here: callers must follow redirects
 * manually and re-validate each hop (see fetchWithSafeRedirects), because
 * fetch() follows redirects blindly by default.
 * @internal Exported for testing.
 */
export async function assertPublicHost(host: string): Promise<string | null> {
  return (await resolvePublicHost(host)).error;
}

/** Result of the public-host gate: a refusal message (or null when allowed) plus the resolved address. */
export interface HostCheck {
  error: string | null;
  /** First resolved address; null for refused hosts and IP literals (already pinned by definition). */
  address: string | null;
}

/**
 * The gate engine behind assertPublicHost. Also returns the resolved address
 * so callers can PIN the connection to it: fetch() re-resolves the hostname
 * at connect time, so a hostile resolver could answer public here and a
 * private one (169.254.169.254, any RFC1918 range) at connect -- the DNS
 * rebinding gap. Pinning the request to the validated address closes it.
 * `resolver` is a test seam; production uses node:dns lookup.
 */
export async function resolvePublicHost(
  host: string,
  resolver: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>> = lookup,
): Promise<HostCheck> {
  if (isIP(host) !== 0) {
    return isPrivateAddress(host)
      ? { error: privateHostError(host, host), address: null }
      : { error: null, address: host };
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolver(host, { all: true });
  } catch (e) {
    return { error: `Could not resolve host '${host}': ${(e as Error).message}. Refusing to fetch unresolved hosts.`, address: null };
  }
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      return { error: privateHostError(host, address), address: null };
    }
  }
  return { error: null, address: addresses[0]?.address ?? null };
}

/**
 * Pin a hop's fetch to the validated address: the URL's host becomes the IP
 * (bracketed for v6) so the connection cannot re-resolve, and a Host header
 * carries the original host[:port] for virtual hosting. Strategy note: Bun's
 * fetch exposes neither the connected socket nor a custom lookup, so the
 * post-connect re-check alternative is not achievable; pinning is.
 *
 * The pin also moves SNI: Bun derives the server name from the URL host, so
 * without `serverName` the handshake validates the certificate against the IP
 * literal and every hostname HTTPS request dies on altname (EPROTO). The
 * pre-pin hostname rides back as `serverName` (null for an IP-literal URL,
 * which has no name to restore) for the caller to pass as tls.serverName.
 */
function pinHop(url: string, address: string): { url: string; host: string; serverName: string | null } {
  const u = new URL(url);
  const host = u.host;
  const name = u.hostname.replace(/^\[|\]$/g, "");
  u.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return { url: u.href, host, serverName: isIP(name) ? null : name };
}

function privateHostError(host: string, resolved: string): string {
  const detail = resolved !== host ? ` (resolves to ${resolved})` : "";
  return (
    `Host '${host}' is a private or reserved address${detail}. ` +
    "Private hosts are not allowed. Set fetchTool.allowPrivateHosts to true in config to change this."
  );
}

/**  Pure classifier for IP literal text (dotted v4 or v6). Anything not a clean public IP counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);

  if (version === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = parts as [number, number, number, number];
    return (
      a === 0 || // 0.0.0.0/8 "this network"
      a === 10 || // RFC1918
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 172 && b >= 16 && b <= 31) || // RFC1918
      (a === 169 && b === 254) || // link-local (cloud metadata lives here)
      (a === 192 && b === 0 && c === 0) || // IETF Protocol Assignments (RFC 6890)
      (a === 192 && b === 0 && c === 2) || // TEST-NET-1 (documentation)
      (a === 192 && b === 88 && c === 99) || // 6to4 anycast relay (RFC 7526; deprecated, unassigned)
      (a === 192 && b === 168) || // RFC1918
      (a === 198 && (b === 18 || b === 19)) || // benchmarking (RFC2544)
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2 (documentation)
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3 (documentation)
      (a >= 224 && a <= 239) || // 224.0.0.0/4 multicast (SSDP/mDNS LAN targets)
      a >= 240 // 240.0.0.0/4 reserved + 255.255.255.255 broadcast
    );
  }

  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true; // malformed -- fail closed

    // :: (unspecified) and ::1 (loopback)
    if (groups.every((g) => g === 0)) return true;
    if (groups[6] === 0 && groups[7] === 1 && groups.slice(0, 7).every((g) => g === 0)) {
      return true;
    }

    // IPv4-mapped ::ffff:a.b.c.d and deprecated IPv4-compatible ::a.b.c.d carry a v4
    // address in the last 32 bits, so both must be unwrapped. WHATWG URL parsing
    // normalizes dotted embedded-IPv4 forms to these numeric shapes (e.g.
    // [::127.0.0.1] serializes as ::7f00:1).
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0)
    ) {
      const v4 = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
      return isPrivateAddress(v4);
    }

    // ::ffff:0:0/96 IPv4-translatable (RFC 6052 translator-local form):
    // WHATWG serializes [::ffff:0:127.0.0.1] to ::ffff:0:7f00:1, whose
    // groups sit just outside the unwrap shape above. The prefix is
    // unroutable on the public internet -- refuse it whole, same
    // fail-closed doctrine as the 6to4/NAT64 embedded-v4 prefixes.
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0xffff &&
      groups[5] === 0
    ) {
      return true;
    }

    // 2001:db8::/32 documentation
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

    // 2002::/16 6to4 and 64:ff9b:: NAT64 embed a v4 address in the low
    // bits, which may itself be private -- refuse the whole prefix. The
    // NAT64 well-known prefix is /96; this check covers the full /32, so
    // the unallocated 64:ff9b::/32 remainder is over-blocked fail-closed.
    if (groups[0] === 0x2002) return true;
    if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true;

    // 2001:0000::/32 Teredo carries IPv4 packets (the embedded endpoints are
    // XOR-obfuscated, so the v4 destination was never checked) -- refuse it
    // for the same reason as 6to4/NAT64. Note this is only the /32: the
    // adjacent documentation prefix (2001:db8::/32) and other 2001::
    // allocations are unaffected.
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;

    // ff00::/8 multicast (LAN amplification, mDNS/SSDP targets)
    if ((groups[0] & 0xff00) === 0xff00) return true;

    // fe80::/10 link-local, fc00::/7 unique-local
    return (groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xfe00) === 0xfc00;
  }

  return true; // not an IP literal
}

/** Expand an IPv6 literal to 8 groups; null if malformed. */
function expandIpv6(ip: string): [number, number, number, number, number, number, number, number] | null {
  const bare = ip.split("%")[0] ?? ip; // strip zone id
  const halves = bare.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  // With "::" the omitted run stands for at least one group; without it all
  // eight groups must be spelled out.
  const omitted = 8 - head.length - tail.length;
  if (halves.length === 2 && omitted < 1) return null; // "::" must omit at least one group
  const parts: string[] =
    halves.length === 2
      ? [...head, ...Array.from({ length: omitted }, () => "0"), ...tail]
      : [...head, ...tail];
  if (parts.length !== 8 || parts.some((p) => p.length > 4)) return null;

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups as [number, number, number, number, number, number, number, number];
}

/**
 * Max body cap: hard limit on characters read from the wire (memory safety).
 * Read cap only -- cleanup and HTML-to-markdown conversion run on the full
 * (capped) body, and the display cap (maxBodyLength) truncates after them,
 * so verbose HTML is not cut before it can shrink into markdown.
 */
const MAX_RESPONSE_CHARS = 2_000_000;

/** Extension Entry Point. Create the fetch-tool extension. */
export function create(core: CoreContext): ExtensionInstance {
  // Config defaults come from extension.json configSchema
  // (allowPrivateHosts carries the HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS env layer there)
  // The knobs reach the tool as READERS over the live block, so a
  // store publish changes the NEXT request of the already-registered tool.
  // The env/file/schema layering resolves upstream of the block, so these
  // per-request getExtensionConfig reads inherit it (including the
  // HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS env layer) by construction.
  const block = () =>
    getExtensionConfig<{
      maxBodyLength: number;
      maxImageSize: number;
      fetchTimeoutMs: number;
      allowedSchemes: string[];
      allowPrivateHosts?: boolean;
    }>(core, "fetchTool");

  const fetchTool = new FetchTool({
    maxBodyLength: () => block().maxBodyLength,
    timeoutMs: () => block().fetchTimeoutMs,
    maxImageSize: () => block().maxImageSize,
    // DANGER pair: both SSRF posture vectors are read per request;
    // every change audited (see #auditPosture).
    allowedSchemes: () => block().allowedSchemes,
    allowPrivateHosts: () => block().allowPrivateHosts,
  });

  return {
    hooks: {
      /** Register the fetch tool. */
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register("fetch", fetchTool);
      },
    },

    // Expose for external use
    fetchTool,
  };
}
