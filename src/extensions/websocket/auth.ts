// Authentication middleware for WebSocket connections.
// Session tokens with TTL; validateApiKey is injected so the webui
// extension can supply its own API key source.

import crypto from "node:crypto";
import { logger } from "@utils/logger.ts";
import { ExtensionError } from "@core/error.ts";

// ── Login rate limiting ─────────────────────────────────────────────────────
// Per-IP barrier: after RATE_LIMIT_MAX_FAILURES consecutive failed attempts
// the IP is locked out for a 60 s base that doubles per further counted
// failure, capped at 15 min. Blocked (429) attempts count too: they slide
// lastFailedAt, so active probing extends the lockout and escalates the
// ladder toward the lifetime cap. Once an IP racks up
// RATE_LIMIT_LIFETIME_CAP_FAILURES counted attempts inside the entry TTL it
// stays locked until the entry ages out (24 h without a counted attempt).
// A successful login resets the entry. The sliding lastFailedAt keeps
// actively-probed entries alive against cleanup(); idle ones age out.

const RATE_LIMIT_MAX_FAILURES = 5;
const RATE_LIMIT_BASE_LOCKOUT_MS = 60_000;
const RATE_LIMIT_MAX_LOCKOUT_MS = 15 * 60_000;
const RATE_LIMIT_ENTRY_TTL_MS = 24 * 60 * 60_000;
const RATE_LIMIT_LIFETIME_CAP_FAILURES = 100;
// The login body is { apiKey }; anything bigger is not a login.
const MAX_LOGIN_BODY_BYTES = 8192;

interface RateLimitEntry {
  failures: number;
  lastFailedAt: number;
}

interface SessionEntry {
  createdAt: number;
  expiresAt: number;
}

function lockoutRemainingMs(
  entry: RateLimitEntry,
  now: number,
): number {
  if (entry.failures < RATE_LIMIT_MAX_FAILURES) return 0;
  if (entry.failures >= RATE_LIMIT_LIFETIME_CAP_FAILURES) {
    // Lifetime cap reached: locked until the entry ages out past its TTL.
    return Math.max(0, entry.lastFailedAt + RATE_LIMIT_ENTRY_TTL_MS - now);
  }
  const excess = entry.failures - (RATE_LIMIT_MAX_FAILURES - 1); // 1 at the threshold
  const lockout = Math.min(
    RATE_LIMIT_BASE_LOCKOUT_MS * 2 ** (excess - 1),
    RATE_LIMIT_MAX_LOCKOUT_MS,
  );
  return Math.max(0, entry.lastFailedAt + lockout - now);
}

// ── Client identity resolution (webui.trustedProxy, H-11) ─────────────────
// The throttle keys on the string resolveClientIp returns, so that
// resolution is a security decision: behind a reverse proxy req.ip is the
// proxy and every user shares one bucket (one probing client escalates the
// lockout ladder for everyone); trusting x-forwarded-for unconditionally
// makes the key spoofable. The trustedProxy knob (resolved by the webui
// server from webui.trustedProxy; empty = off) states which direct peer may
// be believed.

/** A parsed webui.trustedProxy value: an IP (=/32 or /128) or a CIDR. */
export interface TrustedProxy {
  matches(ip: string): boolean;
}

/**
 * Textual IPv4/IPv6 address → network-order bytes (4 or 16). IPv4-mapped
 * IPv6 (::ffff:a.b.c.d) normalizes to 4 bytes so both spellings of one v4
 * address compare equal. Ceilings, stated honestly: zone ids (fe80::1%eth0)
 * are rejected, and a dotted quad inside an IPv6 literal is only expanded in
 * trailing position. Unparseable input returns null; this never throws.
 */
function parseIpBytes(text: string): Uint8Array | null {
  const t = text.trim();
  if (!t) return null;

  if (!t.includes(":")) {
    const parts = t.split(".");
    if (parts.length !== 4) return null;
    const v4 = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      const p = parts[i]!;
      if (!/^\d{1,3}$/.test(p)) return null;
      const n = Number(p);
      if (n > 255) return null;
      v4[i] = n;
    }
    return v4;
  }

  // IPv6: at most one "::" elision.
  const elision = t.indexOf("::");
  if (elision !== -1 && t.indexOf("::", elision + 1) !== -1) return null;
  const head = parseIpv6Groups(elision === -1 ? t : t.slice(0, elision));
  if (head === null) return null;
  // Empty tail is legal; null from parseIpv6Groups means malformed.
  const tail = elision === -1 ? [] : parseIpv6Groups(t.slice(elision + 2));
  if (tail === null) return null;
  // No elision: exactly 8 groups. With elision: "::" must stand for at
  // least one zero group, so head + tail ≤ 7.
  if (elision === -1 ? head.length !== 8 : head.length + tail.length > 7) return null;

  const bytes = new Uint8Array(16);
  const put = (groups: number[], atEnd: boolean) => {
    const base = atEnd ? 16 - groups.length * 2 : 0;
    groups.forEach((g, i) => {
      bytes[base + i * 2] = g >> 8;
      bytes[base + i * 2 + 1] = g & 0xff;
    });
  };
  put(head, false);
  put(tail, true); // empty tail (no elision) is a no-op

  if (
    bytes.subarray(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return bytes.slice(12); // v4-mapped → plain v4
  }
  return bytes;
}

/** 1–8 hex groups (1–4 digits each); a trailing dotted quad counts as two groups. */
function parseIpv6Groups(text: string): number[] | null {
  if (text === "") return [];
  const parts = text.split(":");
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.includes(".")) {
      if (i !== parts.length - 1) return null;
      const v4 = parseIpBytes(p);
      if (v4 === null) return null;
      out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
  }
  return out;
}

/**
 * Parse a webui.trustedProxy value: a bare IP (treated as /32 for v4, /128
 * for v6) or "addr/prefix" (0–32 for v4, 0–128 for v6; host bits in the
 * network part are ignored). Returns null when malformed; callers that must
 * not accept silence (extension init) turn null into a config error
 * themselves. A v4-mapped network (::ffff:10.0.0.0/8) normalizes to plain
 * v4, so prefixes above /32 are malformed.
 */
export function parseTrustedProxy(value: string): TrustedProxy | null {
  const v = value.trim();
  if (!v) return null;
  const slash = v.indexOf("/");
  const net = parseIpBytes(slash === -1 ? v : v.slice(0, slash));
  if (net === null) return null;
  const bits = net.length * 8;
  let prefix = bits;
  if (slash !== -1) {
    const p = v.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p);
    if (prefix > bits) return null;
  }
  return {
    matches(ip: string): boolean {
      const probe = parseIpBytes(ip);
      if (probe === null || probe.length !== net.length) return false;
      let remaining = prefix;
      for (let i = 0; i < net.length && remaining > 0; i++) {
        const mask = remaining >= 8 ? 0xff : (0xff << (8 - remaining)) & 0xff;
        if ((probe[i]! & mask) !== (net[i]! & mask)) return false;
        remaining -= Math.min(8, remaining);
      }
      return true;
    },
  };
}

/**
 * Resolve the login-throttle key for a request.
 *
 * - trustedProxy unset (legacy semantics, preserved for the no-proxy case):
 *   req.ip when present, else the first x-forwarded-for entry, else "unknown".
 * - set, and the direct peer (req.ip) matches the trusted range: scan
 *   x-forwarded-for right-to-left and return the first entry outside the
 *   range (intermediate trusted hops are skipped); if every entry is
 *   trusted, the leftmost; with no header, the peer itself.
 * - set but the peer does not match (or req.ip is unavailable):
 *   x-forwarded-for is untrusted noise and ignored entirely -- per-attempt
 *   XFF rotation collapses onto the one real-peer bucket. Misconfiguring in
 *   this direction fails safe (shared bucket, never spoof-driven bypass).
 *
 * Unparseable entries never match the range and are returned verbatim as
 * keys: deterministic, and a junk token cannot masquerade as a trusted hop.
 */
export function resolveClientIp(
  req: Request,
  trusted: TrustedProxy | null,
): string {
  const peer = (req as Request & { ip?: string }).ip;
  const xff = req.headers.get("x-forwarded-for");
  if (!trusted) {
    if (peer) return peer;
    const first = xff?.split(",")[0]?.trim();
    if (first) return first;
    return "unknown";
  }
  if (!peer || !trusted.matches(peer)) return peer || "unknown";
  if (!xff) return peer;
  const hops = xff
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trusted.matches(hops[i]!)) return hops[i]!;
  }
  return hops.length > 0 ? hops[0]! : peer;
}

/**
 * Constant-time API key comparison.
 * Both keys are hashed first so the comparison never leaks key length.
 */
export function apiKeyEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** The swappable half of the middleware: what a request-time decision reads.
 *  A config write to webui.apiKey / sessionTokenTtlMin / webui.trustedProxy
 *  produces a NEW policy object and an AuthRef swaps it over unchanged state. */
export interface AuthPolicy {
  validateApiKey: (apiKey: string) => Promise<boolean>;
  tokenTtlMin?: number;
  /** Resolved webui.trustedProxy: an IP or CIDR, or ""/unset to disable. */
  trustedProxy?: string;
}

/**
 * The CARRIED state: everything a middleware REBUILD must not touch. Sessions,
 * throttle buckets, the x-forwarded-for once-flag and the cleanup-timer handle
 * belong here rather than in the middleware closure, so swapping policy over
 * the SAME state keeps: issued tokens alive to the expiresAt stamped at THEIR
 * issuance, a lockout ladder a probing client already climbed, the once-only
 * xff warning, and exactly ONE 60s sweep for the server's life. Rebuilding
 * inside the closure instead would silently log everyone out, hand an
 * under-throttle attacker a fresh ladder mid-probe, and leak a sweep timer per
 * config write.
 */
export interface AuthState {
  /** token -> issuance record (expiresAt is stamped from the TTL in force AT issuance). */
  sessions: Map<string, SessionEntry>;
  /** throttle key -> failure record; survives a rebuild so a rebuild is never a throttle reset. */
  rateLimits: Map<string, RateLimitEntry>;
  /** Carried once-flag: the warning is per server, not per middleware instance. */
  xffWarned: boolean;
  /** The single sweep handle; startCleanup on any instance over this state re-arms nothing. */
  cleanupInterval: ReturnType<typeof setInterval> | null;
}

export function createAuthState(): AuthState {
  return { sessions: new Map(), rateLimits: new Map(), xffWarned: false, cleanupInterval: null };
}

export interface AuthMiddleware {
  loginHandler: (req: Request) => Promise<Response>;
  validateToken: (token: string) => boolean;
  cleanup: () => void;
  startCleanup: () => void;
  stopCleanup: () => void;
}

/**
 * Parse webui.trustedProxy into the matcher the throttle uses, or throw the
 * one canonical message. Shared by every path that adopts the value: boot (a
 * malformed CIDR fails the boot -- silently trusting nothing would leave the
 * operator thinking the proxy is believed) and the runtime prepare hook (the
 * same throw, one level up, becomes a refused write while the running
 * middleware keeps serving). One home for the message means the reply the
 * panel shows is the message boot would have printed.
 */
export function assertTrustedProxy(trustedProxy?: string): TrustedProxy | null {
  if (!trustedProxy || trustedProxy.trim() === "") return null;
  const parsed = parseTrustedProxy(trustedProxy);
  if (!parsed) {
    throw ExtensionError.ConfigFailed(
      "webui",
      `Invalid webui.trustedProxy "${trustedProxy}": expected an IP address ` +
        `or CIDR (e.g. "203.0.113.10" or "10.0.0.0/8").`,
    );
  }
  return parsed;
}

/** One middleware instance: the POLICY (key compare, the TTL stamped on the
 *  NEXT issuance, the parsed proxy) over the state it operates on. A malformed
 *  trustedProxy throws here -- at boot that is a failed boot (silently falling
 *  back to "trust nothing" would lie about the throttle), and at runtime the
 *  webui prepare hook builds the candidate instance BEFORE the store swap, so
 *  the same throw refuses the write instead of killing a live server. */
/**
 * Stream-read a request body against a hard byte ceiling. Pulls the body chunk
 * by chunk (the uploadPayload shape -- handlers-files.ts: count while
 * streaming, refuse past the ceiling) and stops the instant the running total
 * passes maxBytes, cancelling the reader so an unauthenticated chunked flood is
 * refused after ~maxBytes instead of being buffered whole. Returns the decoded
 * text, or null when the body is over the ceiling. The decoder streams, so a
 * multi-byte sequence split across chunks is never corrupted (the StdinBuffer
 * lesson, renderer seams.ts).
 */
async function readBodyCapped(req: Request, maxBytes: number): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined || value.byteLength === 0) continue;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      // Over the ceiling: abort the stream (stop the client sending) and let
      // the caller refuse; the partial text is dropped. The cancel rejection is
      // a documented no-op -- once we are refusing, there is nobody to tell.
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function buildAuth(
  { validateApiKey, tokenTtlMin = 1440, trustedProxy }: AuthPolicy,
  state: AuthState,
): AuthMiddleware {
  const trusted = assertTrustedProxy(trustedProxy);

  // One proxy-looking header is enough to tell the operator the throttle is
  // mis-keyed; repeating it per request would turn a probe into a log flood.
  // The flag is CARRIED state: a policy rebuild must not re-warn.
  function warnXffWithoutTrustedProxy(): void {
    if (state.xffWarned) return;
    state.xffWarned = true;
    logger.warn(
      "[auth] x-forwarded-for received but webui.trustedProxy is unset -- " +
        "the login throttle keys on the direct peer: behind a reverse proxy " +
        "every user shares one bucket, so a single probing client escalates " +
        "the lockout ladder (up to the 24h cap) for all of them. The header " +
        "is ignored unless the socket peer is unknown. " +
        "Set webui.trustedProxy to the proxy's IP or CIDR. (warned once)",
    );
  }

  // Aliases onto the CARRIED maps: the instance owns no state of its own, so
  // a rebuild over the same AuthState keeps every token, every throttle bucket,
  // and the sweep handle exactly where the clients left them.
  const sessions = state.sessions;
  const rateLimits = state.rateLimits;

  function recordFailure(ip: string, now: number): void {
    const entry = rateLimits.get(ip) || { failures: 0, lastFailedAt: now };
    entry.failures++;
    entry.lastFailedAt = now;
    rateLimits.set(ip, entry);
  }

  /** POST /login — expects JSON { apiKey }; returns { token } (401 on bad key, 413 on oversize body, 429 when rate-limited). */
  async function loginHandler(req: Request): Promise<Response> {
    const hasXff = req.headers.get("x-forwarded-for") !== null;
    if (hasXff && !trusted) warnXffWithoutTrustedProxy();
    const ip = resolveClientIp(req, trusted);
    const now = Date.now();

    const entry = rateLimits.get(ip);
    if (entry) {
      const remaining = lockoutRemainingMs(entry, now);
      if (remaining > 0) {
        // Blocked attempts still count: probing slides the lockout end and
        // escalates the ladder toward the lifetime cap.
        entry.failures++;
        entry.lastFailedAt = now;
        return Response.json(
          { error: "Too many failed login attempts. Try again later." },
          {
            status: 429,
            headers: { "Retry-After": String(Math.ceil(remaining / 1000)) },
          },
        );
      }
    }

    // Reject oversize bodies before reading them (an oversize request is
    // not an auth failure, so it neither records nor resets anything).
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_LOGIN_BODY_BYTES) {
      return Response.json({ error: "Request body too large" }, { status: 413 });
    }

    let response: Response;
    try {
      // Chunked bodies arrive without a content-length, so the declared-size
      // fast path above cannot see them: stream-read under the same cap and
      // refuse at ~cap bytes instead of buffering the whole body first.
      const text = await readBodyCapped(req, MAX_LOGIN_BODY_BYTES);
      if (text === null) {
        return Response.json({ error: "Request body too large" }, { status: 413 });
      }
      const body = JSON.parse(text) as { apiKey?: string };
      const apiKey = body?.apiKey || "";

      if (!apiKey || typeof apiKey !== "string") {
        response = Response.json({ error: "API key required" }, { status: 401 });
      } else {
        const valid = await validateApiKey(apiKey);
        if (!valid) {
          response = Response.json({ error: "Invalid API key" }, { status: 401 });
        } else {
          const token = crypto.randomUUID();
          sessions.set(token, {
            createdAt: now,
            expiresAt: now + tokenTtlMin * 60 * 1000,
          });
          response = Response.json({ token });
        }
      }
    } catch {
      response = Response.json({ error: "Invalid request body" }, { status: 400 });
    }

    if (response.status >= 400) {
      recordFailure(ip, now);
    } else {
      rateLimits.delete(ip);
    }
    return response;
  }

  function validateToken(token: string): boolean {
    if (!token || typeof token !== "string") return false;
    const session = sessions.get(token);
    if (!session) return false;
    if (Date.now() > session.expiresAt) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  function cleanup(): void {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (now > session.expiresAt) {
        sessions.delete(token);
      }
    }
    for (const [ip, entry] of rateLimits) {
      if (now - entry.lastFailedAt > RATE_LIMIT_ENTRY_TTL_MS) {
        rateLimits.delete(ip);
      }
    }
  }

  function startCleanup(): void {
    // The handle lives on the CARRIED state: a rebuilt instance re-arming is a
    // no-op, so the server holds exactly one sweep however many policies it
    // goes through. The old interval keeps firing THIS function shape after a
    // swap -- cleanup() only touches the carried maps, so it stays correct.
    if (state.cleanupInterval) return;
    state.cleanupInterval = setInterval(cleanup, 60_000);
  }

  function stopCleanup(): void {
    if (state.cleanupInterval) {
      clearInterval(state.cleanupInterval);
      state.cleanupInterval = null;
    }
  }

  return {
    loginHandler,
    validateToken,
    cleanup,
    startCleanup,
    stopCleanup,
  };
}

/** A middleware over fresh state -- the boot shape (webui start, tests). */
export function createAuthMiddleware(options: AuthPolicy): AuthMiddleware {
  return buildAuth(options, createAuthState());
}

/**
 * The holder every consumer holds (webui routes, the websocket AUTH chain, the
 * upgrade-time validateToken, the shutdown stopCleanup). Its methods resolve
 * the CURRENT instance per call, so one swap reaches every consumer at once --
 * a captured instance reference would leave whichever consumer grabbed it
 * first serving the retired policy while the reply claimed the change was
 * live. `swap` builds the candidate BEFORE replacing anything, so a policy that
 * throws (malformed trustedProxy) leaves the running instance untouched.
 */
export interface AuthRef extends AuthMiddleware {
  /** Rebuild policy over the carried state; returns the new instance. Throws
   *  with the new instance uncommitted if the policy is malformed. */
  swap(policy: AuthPolicy): AuthMiddleware;
  /** The instance in force right now (test/inspection seam). */
  current(): AuthMiddleware;
  /** The carried state (test/inspection seam). */
  state(): AuthState;
}

export function createAuthRef(initialPolicy: AuthPolicy, state: AuthState = createAuthState()): AuthRef {
  let instance = buildAuth(initialPolicy, state);
  return {
    loginHandler: (req) => instance.loginHandler(req),
    validateToken: (token) => instance.validateToken(token),
    cleanup: () => instance.cleanup(),
    startCleanup: () => instance.startCleanup(),
    stopCleanup: () => instance.stopCleanup(),
    swap(policy: AuthPolicy): AuthMiddleware {
      // Build first: a throw here is the refuse-the-swap signal, and nothing
      // on the state or on `instance` moved.
      const next = buildAuth(policy, state);
      instance = next;
      return next;
    },
    current: () => instance,
    state: () => state,
  };
}
