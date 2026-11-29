// Fuzz suite for the JSONC masks (src/utils/jsonc.ts), differential against
// pinned PRE-REFACTOR copies (rescue's maskJsonc, handlers-config's
// maskComments). INVARIANTS (all seeded corpora):
//   both masks: length-preserving; newlines never move; differing bytes are
//     spaces (masks only blank, never add).
//   maskJsoncComments === maskCommentsLegacy on EVERY input (the move was a
//     rename; any divergence is a regression, full stop).
//   maskJsonc === maskJsoncLegacy on every input that fix-resolves to a parse
//     (the only inputs consumers mask). Pinned divergence behind the gate: an
//     unterminated string -- legacy blanked everything from the opening quote,
//     the composed mask keeps it. Carve-out: a double BOM breaks both masks
//     alike (pre-existing; JSON.parse eats ONE leading BOM), so parity
//     requires <= 1 BOM.
//   parse parity: JSON.parse(mask) equals the stripJsonc view whenever the
//     stripped text parses.

import { describe, it, expect } from "bun:test";
import { findJsonError, maskJsonc, maskJsoncComments, stripJsonc } from "@utils/jsonc.ts";
import { makeRng, type Rng } from "../fuzz/prng.ts";

// ── Pre-refactor references (verbatim from HEAD; do not "fix") ──────────────

function stringEndRef(t: string, i: number): number {
  if (t[i] !== '"') return -1;
  let j = i + 1;
  while (j < t.length) {
    const s = t[j]!;
    if (s === "\\") {
      j += 2;
      continue;
    }
    if (s === '"') return j + 1;
    j++;
  }
  return -1;
}

function maskJsoncLegacy(src: string): string {
  const n = src.length;
  let out = "";
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  out += " ".repeat(i); // BOM -> space (length preserved)
  while (i < n) {
    const c = src[i]!;
    if (c === '"') {
      const end = stringEndRef(src, i);
      if (end < 0) return src.slice(0, i) + " ".repeat(n - i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let j = i + 2;
      while (j < n && !(src[j] === "*" && src[j + 1] === "/")) j++;
      j = Math.min(j + 2, n);
      for (let k = i; k < j; k++) out += src[k] === "\n" ? "\n" : " ";
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  // Trailing commas (outside strings): stripJsonc's rule -- a comma whose next
  // significant char is } or ] -- blanked in place.
  const chars = out.split("");
  let inStr = false;
  for (let p = 0; p < chars.length; p++) {
    const ch = chars[p]!;
    if (inStr) {
      if (ch === "\\") p++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === ",") {
      let q = p + 1;
      while (q < chars.length && /\s/.test(chars[q]!)) q++;
      if (chars[q] === "}" || chars[q] === "]") chars[p] = " ";
    }
  }
  return chars.join("");
}

function maskCommentsLegacy(src: string): string {
  const n = src.length;
  const chars = src.split("");
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    const c = src[i]!;
    if (c === '"') {
      i++;
      while (i < n) {
        const s = src[i]!;
        if (s === "\\") {
          i += 2;
          continue;
        }
        i++;
        if (s === '"') break;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i < n) {
        chars[i] = " ";
        i++;
        if (i < n) {
          chars[i] = " ";
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return chars.join("");
}

// ── Corpus generator ────────────────────────────────────────────────────────

const BS = String.fromCharCode(92); // backslash, spelled without escape soup
const TRAP_STRINGS = [
  '"a"', '"b c"', '"http://x //y"', '"/*in*/"', '"esc' + BS + '"q"', '"}]"',
  '","', '"a, }"', '"//"', '"/*"', '"' + BS + '"',
];
const JUNK = ['"', BS, "//", "/*", "*/", "}", "]", ",", ":", "nul", "tru", "\uFEFF", "0x1"];

const ws = (rng: Rng): string => {
  let out = "";
  const n = rng.int(4);
  for (let k = 0; k < n; k++) {
    const roll = rng.int(10);
    if (roll < 4) out += rng.bool() ? " " : "\n";
    else if (roll < 7) out += "// line\n";
    else if (roll < 9) out += rng.bool() ? "/* b */" : "/* b1\nb2 */";
    else out += "\t";
  }
  return out;
};

function value(rng: Rng, depth: number): string {
  const leaf = rng.int(10);
  if (depth >= 3 || leaf < 5) {
    if (rng.bool(0.55)) return rng.pick(TRAP_STRINGS);
    if (rng.bool(0.5)) return String(rng.int(1000));
    return rng.pick(["true", "false", "null"]);
  }
  const n = rng.int(3);
  if (rng.bool()) {
    let s = "{";
    for (let k = 0; k < n; k++) {
      s += ws(rng) + '"' + rng.pick(["a", "b", "c", "kdot", "x_y"]) + '"' + ws(rng) + ":" + ws(rng) + value(rng, depth + 1);
      if (k < n - 1 || rng.bool(0.25)) s += ",";
    }
    return s + ws(rng) + "}";
  }
  let s = "[";
  for (let k = 0; k < n; k++) {
    s += ws(rng) + value(rng, depth + 1);
    if (k < n - 1 || rng.bool(0.25)) s += ",";
  }
  return s + ws(rng) + "]";
}

function corpus(rng: Rng, junky: boolean): string {
  let src = "";
  if (rng.bool(0.2)) src += "\uFEFF";
  src += ws(rng) + value(rng, 0) + ws(rng);
  if (rng.bool(0.1)) src += rng.pick(JUNK);
  if (junky && rng.bool(0.4)) {
    const cut = rng.int(src.length + 1);
    src = src.slice(0, cut) + rng.pick(JUNK) + src.slice(cut);
  }
  return src;
}

// ── Properties ──────────────────────────────────────────────────────────────

function checkMasks(src: string): void {
  const mc = maskJsoncComments(src);
  const m = maskJsonc(src);
  expect(mc.length).toBe(src.length);
  expect(m.length).toBe(src.length);
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") {
      expect(mc[i]).toBe("\n");
      expect(m[i]).toBe("\n");
    }
    if (mc[i] !== src[i]) expect(mc[i]).toBe(" ");
    if (m[i] !== src[i]) expect(m[i]).toBe(" ");
  }
  expect(mc).toBe(maskCommentsLegacy(src));
  const stripped = stripJsonc(src).text;
  if (findJsonError(stripped) === null) {
    // The only inputs consumers ever mask (diagnosis gated the parse first).
    // Outside this gate the legacy blanking of unterminated strings diverges
    // -- pinned in its own test below. Double BOM is a shared quirk (both
    // masks keep the second BOM, JSON.parse eats only the first), so parity
    // requires <= 1 BOM.
    expect(m).toBe(maskJsoncLegacy(src));
    const boms = src.split("﻿").length - 1;
    if (boms <= 1) {
      expect(JSON.stringify(JSON.parse(m))).toBe(JSON.stringify(JSON.parse(stripped)));
    }
  }
}

describe("jsonc fuzz: masks invariants + differential vs pre-refactor copies", () => {
  it("seeded JSONC corpora: blank-only, newline-stable, legacy-equal when parseable", () => {
    const rng = makeRng(0x4a6e6331); // "Jnc1"
    for (let k = 0; k < 4000; k++) checkMasks(corpus(rng, false));
  });
  it("seeded junky corpora: same, through mid-text corruptions", () => {
    const rng = makeRng(0x4a6e6332); // "Jnc2"
    for (let k = 0; k < 4000; k++) checkMasks(corpus(rng, true));
  });
  it("pinned: unterminated-string divergence stays inside the unobservable zone", () => {
    const src = '{"a": 1} "oops';
    expect(findJsonError(stripJsonc(src).text)).not.toBeNull(); // gate: consumers never mask this
    expect(maskJsonc(src)).toBe(src); // composed mask keeps the dangling tail
    const legacy = maskJsoncLegacy(src);
    expect(legacy.length).toBe(src.length);
    expect(legacy.startsWith('{"a": 1}')).toBe(true);
    expect([...legacy.slice(9)].every((c) => c === " ")).toBe(true); // legacy blanked it
  });
});
