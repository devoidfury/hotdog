// text-clean house-rule scanner. Pure function over a repo root.
//
// The rule text (quoted AGENTS.md), the reason it exists, and the known
// ceilings live in ../text-clean.test.ts; this module is the implementation.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lineText, normalizeSnippet, relPath, Violation } from "../harness.ts";

/** Formats that are binary by contract; text cleanliness does not bind them. */
const BINARY_EXTS = new Set([
  "woff", "woff2", "ttf", "otf", "eot",
  "png", "jpg", "jpeg", "gif", "webp", "ico", "avif",
  "gz", "tgz", "bz2", "xz", "zip", "pdf",
  "mp3", "mp4", "webm", "wav", "ogg",
  "a", "o", "so", "dylib", "dll", "exe", "wasm", "gguf", "pyc",
]);

/**
 * Directory names the walk never enters: dependencies, VCS internals and build
 * output, plus the ignored-but-present developer scratch trees. The scratch
 * trees are load-bearing for portability -- tmp/ holds captured CI logs and
 * experiments/ holds research droppings, both full of ANSI escapes, and a lint
 * that fails only on the developer machine is worse than no lint.
 */
const SKIP_DIRS = new Set(["node_modules", ".git", "tmp", "experiments", "secret-sauce", "coverage", "dist"]);

/** Planted-bait trees that exist to hold bad bytes; mirrors bunfig pathIgnorePatterns. */
const BAIT_TREES = ["tests/lints/fixtures", "evals/series"];

/**
 * Machine-local run output (bake-off session sqlite stores, captured logs):
 * gitignored and regenerable, binary by product, present only on the box that
 * ran the series -- the same one-machine-red failure the scratch trees exist
 * to prevent.
 */
const RESULT_TREES = ["evals/results", "pty-tests/results"];

/** Control bytes with a name worth printing instead of a bare hex code. */
const CONTROL_NAMES: Record<number, string> = { 0x00: "NUL", 0x0b: "VT", 0x0c: "FF", 0x1b: "ESC", 0x7f: "DEL" };

function hex(n: number): string {
  return "0x" + n.toString(16).padStart(2, "0");
}

/** Label for a byte that must not appear in source text; null when it may. */
function controlLabel(code: number): string | null {
  // Tab, LF and CR are the only sub-0x20 bytes that belong in a text file.
  if (code === 0x09 || code === 0x0a || code === 0x0d) return null;
  if (code < 0x20 || code === 0x7f) return `${CONTROL_NAMES[code] ?? "control byte"} (${hex(code)})`;
  return null;
}

/**
 * Render the invisible bytes that would otherwise make a violation unreadable:
 * control codes and a stray BOM become <0x00>/<U+FEFF>. Without this, the
 * baseline JSON and the failure message would themselves carry the bytes the
 * rule forbids -- the lint would manufacture the defect it detects.
 */
function printable(s: string): string {
  return s
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (c) => `<${hex(c.charCodeAt(0))}>`)
    .replace(/\ufeff/g, "<U+FEFF>");
}

/**
 * Byte index where strict UTF-8 first breaks, or -1 when it does not. Only
 * reached after a fatal decode, so it is never hot. Agrees with TextDecoder on
 * the cases that matter: bad lead byte, overlong lead (C0/C1, E0 8x, F0 8x),
 * surrogate half (ED A0..), out-of-range (F4 9x..), bad continuation byte, and
 * a truncated tail.
 */
function firstBadUtf8(buf: Buffer): number {
  for (let i = 0; i < buf.length; ) {
    const b = buf[i]!;
    let extra: number;
    if (b < 0x80) extra = 0;
    else if (b >= 0xc2 && b <= 0xdf) extra = 1;
    else if (b >= 0xe0 && b <= 0xef) extra = 2;
    else if (b >= 0xf0 && b <= 0xf4) extra = 3;
    else return i;
    if (i + extra >= buf.length) return i; // truncated tail
    for (let k = 1; k <= extra; k++) {
      const c = buf[i + k]!;
      if (c < 0x80 || c > 0xbf) return i;
    }
    if (b === 0xe0 && buf[i + 1]! < 0xa0) return i;
    if (b === 0xed && buf[i + 1]! >= 0xa0) return i;
    if (b === 0xf0 && buf[i + 1]! < 0x90) return i;
    if (b === 0xf4 && buf[i + 1]! > 0x8f) return i;
    i += extra + 1;
  }
  return -1;
}

/** Eight bytes of hex from `at`, so an undecodable file still says what it is. */
function hexWindow(buf: Buffer, at: number): string {
  const from = Math.max(0, at);
  const bytes = Array.from(buf.subarray(from, Math.min(buf.length, from + 8)), hex);
  return bytes.length > 0 ? `<${bytes.join(" ")}>` : "<empty>";
}

/**
 * Bait and result trees are pruned as directories, so no file inside one is
 * ever reached. Matching the repo-relative prefix (not the directory name)
 * keeps a fixture named `evals` inside a mini-tree from vanishing.
 */
function isPrunedTree(rel: string): boolean {
  return [...BAIT_TREES, ...RESULT_TREES].some((t) => rel === t || rel.startsWith(t + "/"));
}

/** Every non-binary, non-skipped file under root, sorted for stable output. */
function listTextFiles(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relPath(root, abs);
    if (entry.isDirectory()) {
      // Symlinks are neither dir nor file here, so the walk cannot leave the tree.
      if (!SKIP_DIRS.has(entry.name) && !isPrunedTree(rel)) listTextFiles(root, abs, out);
      continue;
    }
    if (!entry.isFile() || SKIP_DIRS.has(entry.name)) continue;
    const dot = entry.name.lastIndexOf(".");
    if (dot > 0 && BINARY_EXTS.has(entry.name.slice(dot + 1).toLowerCase())) continue;
    out.push(abs);
  }
}

function scanFile(rel: string, buf: Buffer, out: Violation[]): void {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text: string;
  try {
    // ignoreBOM keeps a leading BOM in the decoded text instead of swallowing
    // it, so the byte-order-mark report below sees exactly what is on disk.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    out.push({
      file: rel,
      snippet: normalizeSnippet(`invalid UTF-8 near ${hexWindow(buf, firstBadUtf8(buf))}`),
    });
    return;
  }
  if (hasBom) {
    out.push({ file: rel, snippet: normalizeSnippet("byte-order mark (U+FEFF) at file start") });
  }
  for (let i = 0; i < text.length; i++) {
    const label = controlLabel(text.charCodeAt(i));
    if (label === null) continue;
    out.push({ file: rel, snippet: normalizeSnippet(`${label} in ${printable(lineText(text, i))}`) });
  }
}

/** Pure scanner over a repo root: every file that is not clean UTF-8 text. */
export function scanTextClean(root: string): Violation[] {
  const out: Violation[] = [];
  const files: string[] = [];
  listTextFiles(root, root, files);
  for (const abs of files.sort()) scanFile(relPath(root, abs), readFileSync(abs), out);
  return out;
}
