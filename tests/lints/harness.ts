// Shared harness for the house-rule lints (AGENTS.md rules as plain bun tests).
//
// Baseline semantics are SHRINK-ONLY, both directions are failures:
//   (a) a violation NOT in the baseline  -> "new violation, fix your code"
//   (b) a baseline entry no longer found -> "violation fixed, prune the baseline entry"
// So the baseline can only ever get smaller. Matching is file path +
// whitespace-normalized code snippet (never line numbers -- lines drift).

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Violation {
  /** Repo-relative path, posix separators. */
  file: string;
  /** Whitespace-normalized offending code snippet (see normalizeSnippet). */
  snippet: string;
}

/** Collapse all runs of whitespace to a single space and trim. */
export function normalizeSnippet(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function violationKey(v: Violation): string {
  return `${v.file}\u0000${v.snippet}`;
}

function tally(violations: Violation[]): Map<string, { v: Violation; n: number }> {
  const m = new Map<string, { v: Violation; n: number }>();
  for (const v of violations) {
    const key = violationKey(v);
    const hit = m.get(key);
    if (hit) hit.n++;
    else m.set(key, { v, n: 1 });
  }
  return m;
}

/**
 * Compare a scan result against the committed baseline.
 * Returns null when they agree exactly; otherwise a failure message that
 * names both directions (new violations AND prunable baseline entries).
 */
export function compareViolations(
  actual: Violation[],
  baseline: Violation[],
  baselineRelPath: string,
): string | null {
  const a = tally(actual);
  const b = tally(baseline);
  const fresh: string[] = [];
  const stale: string[] = [];
  for (const [key, { v, n }] of a) {
    const inBase = b.get(key);
    if (!inBase) fresh.push(`  ${v.file}: ${v.snippet}`);
    else if (n > inBase.n) fresh.push(`  ${v.file}: ${v.snippet}  (x${n - inBase.n} more)`);
  }
  for (const [key, { v, n }] of b) {
    const inActual = a.get(key);
    if (!inActual) stale.push(`  ${v.file}: ${v.snippet}`);
    else if (n > inActual.n) stale.push(`  ${v.file}: ${v.snippet}  (x${n - inActual.n} fewer)`);
  }
  if (fresh.length === 0 && stale.length === 0) return null;
  const parts: string[] = [];
  if (fresh.length > 0) {
    parts.push(
      `NEW VIOLATION(S), FIX YOUR CODE (${fresh.length}) -- not in the committed baseline:\n${fresh.join("\n")}`,
    );
  }
  if (stale.length > 0) {
    parts.push(
      `BASELINE ENTRY NO LONGER FOUND (${stale.length}) -- violation fixed, prune the entry from ${baselineRelPath}:\n${stale.join("\n")}`,
    );
  }
  return parts.join("\n\n");
}

export function loadBaseline(baselinePath: string): Violation[] {
  if (!existsSync(baselinePath)) {
    throw new Error(
      `Baseline file missing: ${baselinePath}. Generate it with \`bun tests/lints/regenerate.ts\`.`,
    );
  }
  const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`Baseline ${baselinePath} must be a JSON array`);
  return parsed.map((e, i) => {
    const rec = e as Partial<Violation>;
    if (typeof rec.file !== "string" || typeof rec.snippet !== "string") {
      throw new Error(`Baseline ${baselinePath} entry ${i} needs string file+snippet`);
    }
    return { file: rec.file, snippet: normalizeSnippet(rec.snippet) };
  });
}

/** Write a baseline (sorted, deduped-preserving-count). Used by regenerate.ts only. */
export function saveBaseline(baselinePath: string, violations: Violation[]): void {
  const norm = violations
    .map((v) => ({ file: v.file, snippet: normalizeSnippet(v.snippet) }))
    .sort((x, y) => (x.file === y.file ? (x.snippet < y.snippet ? -1 : 1) : x.file < y.file ? -1 : 1));
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(norm, null, 2) + "\n", "utf8");
}

/** Recursively list files under root/subDir whose name ends with one of `exts`. */
export function listSourceFiles(root: string, subDir: string, exts: string[]): string[] {
  const base = join(root, subDir);
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) out.push(p);
    }
  };
  walk(base);
  return out.sort();
}

/** Repo-relative posix path for display/baseline keys. */
export function relPath(root: string, absPath: string): string {
  return absPath.slice(root.length + 1).split("\\").join("/");
}

const F_CODE = 0;
const F_LINE = 1;
const F_BLOCK = 2;
const F_STR = 3;
const F_TPL = 4;

const RX_POS = new Uint8Array(128);
for (const ch of "(,=:[!&|?{};+-*%~^<>") RX_POS[ch.charCodeAt(0)] = 1;

function isRegexPosU(prev: number): boolean {
  return prev === 0 || (prev < 128 && RX_POS[prev] === 1);
}

// The set matched by a non-unicode /\s/ over BMP code units; keep in sync.
function isWsU(u: number): boolean {
  return (
    u === 0x20 ||
    (u >= 0x09 && u <= 0x0d) ||
    u === 0xa0 ||
    u === 0x1680 ||
    (u >= 0x2000 && u <= 0x200a) ||
    u === 0x2028 ||
    u === 0x2029 ||
    u === 0x202f ||
    u === 0x205f ||
    u === 0x3000 ||
    u === 0xfeff
  );
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function fromCodes(out: Uint16Array, tail: boolean): string {
  let s: string;
  if (LITTLE_ENDIAN) {
    s = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("utf16le");
  } else {
    // Big-endian fallback: Buffer("utf16le") would byte-swap the code units.
    const CH = 8192;
    s = "";
    for (let i = 0; i < out.length; i += CH) {
      s += String.fromCharCode.apply(null, Array.prototype.slice.call(out.subarray(i, i + CH)));
    }
  }
  return tail ? s + " " : s;
}

/**
 * Blank out comment and string/template *text* so scanners never match prose,
 * while preserving: length, newline positions, code inside `${...}` template
 * interpolations, and quote characters. Regex literals are skipped when a
 * `/` appears in regex position (heuristic: after `( , = : ! & | ? { } ; + - * % ~ ^ < >`).
 * Known ceiling: exotic regex/JSX-text constructs can mis-mask; the repo
 * self-tests below pin the constructs that matter here.
 */
export function maskCode(src: string): string {
  const len = src.length;
  const out = new Uint16Array(len);
  for (let i = 0; i < len; i++) out[i] = src.charCodeAt(i);
  let tail = false;
  // blank() past the last index mirrors the old split/join behavior: a
  // trailing backslash inside a string extended the output by one space.
  const blank = (i: number): void => {
    if (i >= len) tail = true;
    else if (out[i] !== 0x0a) out[i] = 0x20;
  };
  const st: number[] = [F_CODE];
  const sq: number[] = [0];
  const sd: number[] = [0];
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i);
    const top = st[st.length - 1]!;
    if (top === F_LINE) {
      let j = i;
      while (j < len && src.charCodeAt(j) !== 0x0a) j++;
      out.fill(0x20, i, j);
      if (j < len) {
        st.pop();
        sq.pop();
        sd.pop();
      }
      i = j;
      continue;
    }
    if (top === F_BLOCK) {
      let j = i;
      while (j < len && !(src.charCodeAt(j) === 0x2a && src.charCodeAt(j + 1) === 0x2f)) j++;
      const end = j < len ? j + 2 : len;
      // Blank per line: newlines inside a block comment stay newlines.
      let k = i;
      while (k < end) {
        let n = k;
        while (n < end && src.charCodeAt(n) !== 0x0a) n++;
        out.fill(0x20, k, n);
        k = n + 1;
      }
      if (j < len) {
        st.pop();
        sq.pop();
        sd.pop();
        i = j + 1;
      } else i = end;
      continue;
    }
    if (top === F_STR) {
      const q = sq[st.length - 1]!;
      if (c === 0x5c) {
        blank(i);
        blank(i + 1);
        i++;
        continue;
      }
      if (c === q) {
        st.pop();
        sq.pop();
        sd.pop();
        prev = c;
        continue;
      }
      let j = i;
      for (;;) {
        if (j >= len) break;
        const r = src.charCodeAt(j);
        if (r === 0x5c || r === q) break;
        j++;
      }
      let k = i;
      while (k < j) {
        let n = k;
        while (n < j && src.charCodeAt(n) !== 0x0a) n++;
        out.fill(0x20, k, n);
        k = n + 1;
      }
      i = j - 1; // the backslash or quote is handled by the next iteration
      continue;
    }
    if (top === F_TPL) {
      if (c === 0x5c) {
        blank(i);
        blank(i + 1);
        i++;
        continue;
      }
      if (c === 0x60) {
        blank(i);
        st.pop();
        sq.pop();
        sd.pop();
        prev = c;
        continue;
      }
      if (c === 0x24 && src.charCodeAt(i + 1) === 0x7b) {
        st.push(F_CODE);
        sq.push(0);
        sd.push(1);
        i++;
        prev = 0x7b;
        continue;
      }
      let j = i;
      for (;;) {
        if (j >= len) break;
        const r = src.charCodeAt(j);
        if (r === 0x5c || r === 0x60) break;
        if (r === 0x24 && src.charCodeAt(j + 1) === 0x7b) break;
        j++;
      }
      let k = i;
      while (k < j) {
        let n = k;
        while (n < j && src.charCodeAt(n) !== 0x0a) n++;
        out.fill(0x20, k, n);
        k = n + 1;
      }
      i = j - 1;
      continue;
    }
    if (c === 0x2f && src.charCodeAt(i + 1) === 0x2f) {
      blank(i);
      blank(i + 1);
      i++;
      st.push(F_LINE);
      sq.push(0);
      sd.push(0);
      continue;
    }
    if (c === 0x2f && src.charCodeAt(i + 1) === 0x2a) {
      blank(i);
      blank(i + 1);
      i++;
      st.push(F_BLOCK);
      sq.push(0);
      sd.push(0);
      continue;
    }
    if (c === 0x2f && isRegexPosU(prev)) {
      let inClass = false;
      let j = i + 1;
      blank(i);
      for (; j < len; j++) {
        const r = src.charCodeAt(j);
        if (r === 0x0a) break;
        if (r === 0x5c) {
          blank(j - 1);
          blank(j);
          continue;
        }
        if (r === 0x5b) inClass = true;
        else if (r === 0x5d) inClass = false;
        else if (r === 0x2f && !inClass) {
          blank(j);
          break;
        }
        blank(j);
      }
      i = j;
      prev = 0x2f;
      continue;
    }
    if (c === 0x22 || c === 0x27) {
      st.push(F_STR);
      sq.push(c);
      sd.push(0);
      prev = c;
      continue;
    }
    if (c === 0x60) {
      st.push(F_TPL);
      sq.push(0);
      sd.push(0);
      blank(i);
      prev = c;
      continue;
    }
    if (sd[sd.length - 1]! > 0) {
      if (c === 0x7b) sd[sd.length - 1]!++;
      else if (c === 0x7d) {
        sd[sd.length - 1]!--;
        if (sd[sd.length - 1] === 0) {
          st.pop();
          sq.pop();
          sd.pop();
          prev = 0x7d;
          continue;
        }
      }
    }
    if (!isWsU(c)) prev = c;
  }
  return fromCodes(out, tail);
}


/**
 * Blank line/block comments only; strings, templates, and everything else are
 * left intact. Used where the scan target lives inside string literals
 * (import specifiers) but prose must stay invisible.
 */
export function maskCommentsOnly(src: string): string {
  const len = src.length;
  const out = new Uint16Array(len);
  for (let i = 0; i < len; i++) out[i] = src.charCodeAt(i);
  const blank = (i: number): void => {
    if (out[i] !== 0x0a) out[i] = 0x20;
  };
  const st: number[] = [F_CODE];
  const sq: number[] = [0];
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i);
    const top = st[st.length - 1]!;
    if (top === F_LINE) {
      let j = i;
      while (j < len && src.charCodeAt(j) !== 0x0a) j++;
      out.fill(0x20, i, j);
      if (j < len) {
        st.pop();
        sq.pop();
      }
      i = j;
      continue;
    }
    if (top === F_BLOCK) {
      let j = i;
      while (j < len && !(src.charCodeAt(j) === 0x2a && src.charCodeAt(j + 1) === 0x2f)) j++;
      const end = j < len ? j + 2 : len;
      let k = i;
      while (k < end) {
        let n = k;
        while (n < end && src.charCodeAt(n) !== 0x0a) n++;
        out.fill(0x20, k, n);
        k = n + 1;
      }
      if (j < len) {
        st.pop();
        sq.pop();
        i = j + 1;
      } else i = end;
      continue;
    }
    if (top === F_STR) {
      if (c === 0x5c) i++;
      else if (c === sq[st.length - 1]!) {
        st.pop();
        sq.pop();
      }
      continue;
    }
    if (top === F_TPL) {
      if (c === 0x5c) i++;
      else if (c === 0x60) {
        st.pop();
        sq.pop();
      }
      continue;
    }
    if (c === 0x2f && src.charCodeAt(i + 1) === 0x2f) {
      blank(i);
      blank(i + 1);
      i++;
      st.push(F_LINE);
      sq.push(0);
      continue;
    }
    if (c === 0x2f && src.charCodeAt(i + 1) === 0x2a) {
      blank(i);
      blank(i + 1);
      i++;
      st.push(F_BLOCK);
      sq.push(0);
      continue;
    }
    if (c === 0x2f && isRegexPosU(prev)) {
      let inClass = false;
      let j = i + 1;
      for (; j < len; j++) {
        const r = src.charCodeAt(j);
        if (r === 0x0a) break;
        if (r === 0x5c) {
          j++;
          continue;
        }
        if (r === 0x5b) inClass = true;
        else if (r === 0x5d) inClass = false;
        else if (r === 0x2f && !inClass) break;
      }
      i = j;
      prev = 0x2f;
      continue;
    }
    if (c === 0x22 || c === 0x27 || c === 0x60) {
      st.push(c === 0x60 ? F_TPL : F_STR);
      sq.push(c);
    }
    if (!isWsU(c)) prev = c;
  }
  return fromCodes(out, false);
}

/** Index of the bracket matching the one at openIdx (same type). -1 if unbalanced. */
export function findMatching(src: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 1-based line number of idx in src. */
export function lineOf(src: string, idx: number): number {
  let line = 1;
  for (let i = 0; i < idx && i < src.length; i++) if (src[i] === "\n") line++;
  return line;
}

/** The raw source line containing idx (unmasked). */
export function lineText(src: string, idx: number): string {
  const s = src.lastIndexOf("\n", idx) + 1;
  let e = src.indexOf("\n", idx);
  if (e === -1) e = src.length;
  return src.slice(s, e);
}
