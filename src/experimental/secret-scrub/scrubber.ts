// Best-effort content scrubber rules. The extension owns every pattern; core
// only carries the generic content-filter channel and fail-closed pipeline.

import { ConfigError } from "@core/error.ts";

export interface ScrubRuleConfig {
  pattern: string;
  replacement: string;
  flags?: string;
}

export interface SecretScrubConfig {
  enabled?: boolean;
  rules?: ScrubRuleConfig[];
  extraKeyPatterns?: string[];
}

export interface CompiledScrubber {
  builtinValueRules: number;
  userRules: Array<{ re: RegExp; replacement: string }>;
  extraKeyPatterns: RegExp[];
  scrubString(value: string): string;
  scrubValue(value: unknown): unknown;
  isSensitiveKey(key: string, path?: string): boolean;
}

const ALLOWED_FLAGS = new Set(["g", "i", "m", "s", "u"]);

const REDACTED = "[REDACTED]";

// Built-in value shapes. Minimum lengths keep short ids such as sk-run,
// sk-live, sk-test and ghp_test out of the matcher.
const VALUE_RULES: Array<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: REDACTED,
  },
  { re: /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi, replacement: "$1***@" },
  { re: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, replacement: REDACTED },
  { re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, replacement: REDACTED },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: REDACTED },
  { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: REDACTED },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: REDACTED },
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: REDACTED },
  { re: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: REDACTED },
  { re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, replacement: REDACTED },
  { re: /\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: "$1 [REDACTED]" },
  {
    re: /([?&](?:access_token|refresh_token|id_token|session_token|api_key|apikey|api-key|key|secret|client_secret|token|password|passwd|pwd|passphrase|auth|authorization|signature|sig|credential|credentials)=)[^&\s#]+/gi,
    replacement: "$1[REDACTED]",
  },
];

const FLAG_RE =
  /(?<![\w-])--([A-Za-z][A-Za-z0-9-]*)([= \t]+)((?:"[^"]*")|(?:'[^']*')|(?:(?!--)[^\s]+))/g;

const ASSIGN_KEY_RE = /(?<![\w-])(["']?)([A-Za-z][A-Za-z0-9_.-]*)\1([ \t]*[:=][ \t]*)/g;

const PRESERVED_KEYS = new Set([
  "session_id",
  "source",
  "v",
  "ts",
  "tool_call_id",
  "tool_name",
  "parent_tool_call_id",
  "origin",
  "model",
  "modelName",
  "protocolId",
  "version",
  "type",
  "id",
  "toolCallId",
]);

const KEY_PREFIX_SENSITIVE = new Set(["api", "secret", "private", "signing", "access"]);
const SAFE_TOKEN_PREFIX = new Set(["reserve", "max", "min", "total", "num", "count", "context"]);

function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
}

/** Token-aware key-name matcher: no blanket suffix matching. */
export function isBuiltinSensitiveKey(key: string): boolean {
  const segs = keySegments(key);
  if (segs.length === 0) return false;
  const last = segs[segs.length - 1]!;
  const prev = segs.length >= 2 ? segs[segs.length - 2]! : "";

  if (segs.some((s) =>
    s === "secret" ||
    s === "password" ||
    s === "passwd" ||
    s === "pwd" ||
    s === "passphrase" ||
    s === "credential" ||
    s === "credentials" ||
    s === "authorization" ||
    s === "bearer" ||
    s === "cookie" ||
    s === "certificate" ||
    s === "certpem"
  )) return true;
  // certPem splits into cert + pem under camelCase.
  if (segs.includes("cert") && segs.includes("pem")) return true;
  if (segs.length === 1 && last === "apikey") return true;
  if (last === "key" && KEY_PREFIX_SENSITIVE.has(prev)) return true;
  if (last === "token" && !SAFE_TOKEN_PREFIX.has(prev)) return true;
  return false;
}

function resetTest(re: RegExp): void {
  re.lastIndex = 0;
}

function scrubFlags(s: string, isSensitive: (key: string) => boolean): string {
  return s.replace(FLAG_RE, (match, name: string, sep: string, value: string) => {
    if (!isSensitive(name)) return match;
    const quote = value[0] === '"' ? '"' : value[0] === "'" ? "'" : "";
    return `--${name}${sep}${quote}${REDACTED}${quote}`;
  });
}

function scrubAssignments(s: string, isSensitive: (key: string) => boolean): string {
  ASSIGN_KEY_RE.lastIndex = 0;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = ASSIGN_KEY_RE.exec(s)) !== null) {
    const name = m[2]!;
    if (!isSensitive(name)) continue;
    const valStart = ASSIGN_KEY_RE.lastIndex;
    const rest = s.slice(valStart);
    // Bearer/Basic credentials were already masked by the value-shape pass.
    if (/^(?:Bearer|Basic)\b/.test(rest)) continue;
    let consumed = 0;
    const q = rest[0];
    if (q === '"' || q === "'") {
      let esc = false;
      for (let i = 1; i < rest.length; i++) {
        const c = rest[i]!;
        if (esc) {
          esc = false;
          continue;
        }
        if (c === "\\") {
          esc = true;
          continue;
        }
        if (c === q) {
          consumed = i + 1;
          break;
        }
      }
    } else {
      const mm = rest.match(/^[^\s,;&'"`]+/);
      consumed = mm ? mm[0]!.length : 0;
    }
    if (consumed === 0) continue;
    const quote = q === '"' || q === "'" ? q : "";
    out += s.slice(last, valStart) + quote + REDACTED + quote;
    last = valStart + consumed;
    ASSIGN_KEY_RE.lastIndex = last;
  }
  out += s.slice(last);
  return out;
}

function compileUserRules(cfg: SecretScrubConfig | null | undefined): Array<{ re: RegExp; replacement: string }> {
  const raw = cfg?.rules ?? [];
  if (!Array.isArray(raw)) {
    throw new ConfigError("secretScrub.rules must be an array of { pattern, replacement, flags? }");
  }
  const rules: Array<{ re: RegExp; replacement: string }> = [];
  for (let i = 0; i < raw.length; i++) {
    const rule = raw[i] as Partial<ScrubRuleConfig> | null | undefined;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new ConfigError(`secretScrub.rules[${i}] must be an object with pattern and replacement`);
    }
    if (typeof rule.pattern !== "string" || rule.pattern.length === 0) {
      throw new ConfigError(`secretScrub.rules[${i}].pattern must be a non-empty string`);
    }
    if (typeof rule.replacement !== "string") {
      throw new ConfigError(`secretScrub.rules[${i}].replacement must be a string`);
    }
    if (rule.flags !== undefined && typeof rule.flags !== "string") {
      throw new ConfigError(`secretScrub.rules[${i}].flags must be a string`);
    }
    const flags = rule.flags ?? "";
    const seenFlags = new Set<string>();
    for (const ch of flags) {
      if (!ALLOWED_FLAGS.has(ch)) {
        throw new ConfigError(
          `secretScrub.rules[${i}].flags: unsupported flag "${ch}" (allowed: g i m s u; global is always enforced)`,
        );
      }
      if (seenFlags.has(ch)) {
        throw new ConfigError(`secretScrub.rules[${i}].flags: duplicate flag "${ch}"`);
      }
      seenFlags.add(ch);
    }
    const effectiveFlags = flags.includes("g") ? flags : `${flags}g`;
    let re: RegExp;
    try {
      re = new RegExp(rule.pattern, effectiveFlags);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ConfigError(`secretScrub.rules[${i}].pattern: invalid regular expression (${msg})`);
    }
    rules.push({ re, replacement: rule.replacement });
  }
  return rules;
}

function compileExtraKeyPatterns(cfg: SecretScrubConfig | null | undefined): RegExp[] {
  const raw = cfg?.extraKeyPatterns ?? [];
  if (!Array.isArray(raw)) {
    throw new ConfigError("secretScrub.extraKeyPatterns must be an array of regex strings");
  }
  const out: RegExp[] = [];
  for (let i = 0; i < raw.length; i++) {
    const pattern = raw[i];
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new ConfigError(`secretScrub.extraKeyPatterns[${i}] must be a non-empty regex string`);
    }
    try {
      out.push(new RegExp(pattern));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ConfigError(`secretScrub.extraKeyPatterns[${i}]: invalid regular expression (${msg})`);
    }
  }
  return out;
}

function isImageLike(obj: Record<string, unknown>): boolean {
  return (
    obj.type === "image_url" ||
    typeof obj.mimeType === "string" ||
    typeof obj.mediaType === "string"
  );
}

export function compileScrubber(config?: SecretScrubConfig | null): CompiledScrubber {
  const userRules = compileUserRules(config);
  const extraKeyPatterns = compileExtraKeyPatterns(config);

  const isSensitiveKey = (key: string, path?: string): boolean => {
    if (isBuiltinSensitiveKey(key)) return true;
    for (const re of extraKeyPatterns) {
      resetTest(re);
      if (re.test(key)) return true;
      if (path) {
        resetTest(re);
        if (re.test(path)) return true;
      }
    }
    return false;
  };

  const scrubString = (value: string): string => {
    let s = value;
    for (const rule of VALUE_RULES) {
      s = s.replace(rule.re, rule.replacement);
    }
    s = scrubFlags(s, (name) => isSensitiveKey(name));
    s = scrubAssignments(s, (name) => isSensitiveKey(name));
    for (const rule of userRules) {
      s = s.replace(rule.re, rule.replacement);
    }
    return s;
  };

  const scrubValue = (root: unknown): unknown => {
    const seen = new WeakMap<object, unknown>();

    const walk = (value: unknown, path: string): unknown => {
      if (typeof value === "string") return scrubString(value);
      if (value === null || typeof value !== "object") return value;
      if (value instanceof Date || value instanceof RegExp) return value;
      if (
        value instanceof Uint8Array ||
        value instanceof ArrayBuffer ||
        (typeof Buffer !== "undefined" && Buffer.isBuffer(value))
      ) {
        return value;
      }
      const cached = seen.get(value as object);
      if (cached !== undefined) return cached;

      if (Array.isArray(value)) {
        const out: unknown[] = [];
        seen.set(value, out);
        if (
          value.length === 2 &&
          typeof value[0] === "string" &&
          isSensitiveKey(value[0], path)
        ) {
          out.push(value[0], REDACTED);
          return out;
        }
        for (let i = 0; i < value.length; i++) {
          out.push(walk(value[i], `${path}[${i}]`));
        }
        return out;
      }

      if (value instanceof Map) {
        const out = new Map<unknown, unknown>();
        seen.set(value, out);
        for (const [k, v] of value) {
          if (typeof k === "string" && isSensitiveKey(k, path)) {
            out.set(k, REDACTED);
          } else {
            out.set(walk(k, path), walk(v, `${path}.${String(k)}`));
          }
        }
        return out;
      }

      if (value instanceof Set) {
        const out = new Set<unknown>();
        seen.set(value, out);
        for (const item of value) out.add(walk(item, path));
        return out;
      }

      const proto = Object.getPrototypeOf(value) as object | null;
      const out = Object.create(proto) as Record<PropertyKey, unknown>;
      seen.set(value as object, out);
      const obj = value as Record<string, unknown>;
      const image = isImageLike(obj);
      for (const key of Object.keys(obj)) {
        const childPath = path ? `${path}.${key}` : key;
        if (PRESERVED_KEYS.has(key)) {
          out[key] = obj[key];
          continue;
        }
        if (image && (key === "data" || key === "base64")) {
          out[key] = obj[key];
          continue;
        }
        if (isSensitiveKey(key, childPath)) {
          out[key] = REDACTED;
          continue;
        }
        out[key] = walk(obj[key], childPath);
      }
      for (const sym of Object.getOwnPropertySymbols(value as object)) {
        out[sym] = (value as Record<symbol, unknown>)[sym];
      }
      return out;
    };

    return walk(root, "");
  };

  return {
    builtinValueRules: VALUE_RULES.length,
    userRules,
    extraKeyPatterns,
    scrubString,
    scrubValue,
    isSensitiveKey,
  };
}
