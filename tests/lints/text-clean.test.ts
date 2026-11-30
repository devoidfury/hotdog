// House-rule lint: text-only sources (AGENTS.md).
//
// Quoted rule (AGENTS.md, "Text-Only Sources"):
//   "Tracked files are plain UTF-8 text: no control bytes other than tab, LF and
//    CR, no leading byte-order mark, no truncated multi-byte sequences."
// and (AGENTS.md, "Rules & Guidelines"):
//   "Tracked source stays plain text: no control bytes beyond tab/LF/CR, no
//    leading BOM, valid UTF-8."
//
// Why this rule exists (the defect it was written for): a cache key in
// src/core/extensions/install.ts used a raw NUL byte as its root/spec separator.
// The byte did its job at runtime and was invisible everywhere else:
//   - `grep -rn` and `rg` classify the file as binary and SUPPRESS ITS MATCHES
//     (reviewing the codebase, that file silently contributed nothing);
//   - `git log -S` on that content errors out inside git (diffcore-pickaxe);
//   - no editor, diff or model round-trip shows it, so the next edit to the line
//     drops it and the key degrades to plain `root + spec` concatenation --
//     exactly the collision the separator was there to prevent, silently.
// The fix keeps the runtime byte and writes it as an escape; this lint keeps it
// from coming back. Snippets here print control bytes as <0xNN> so the baseline
// and the failure message cannot themselves carry the bytes the rule forbids.
//
// What is flagged (scanner: ./scanners/text-clean.ts):
//   1. control bytes below 0x20 other than tab/LF/CR, plus DEL (0x7f);
//   2. a byte-order mark at byte 0;
//   3. bytes that are not valid UTF-8 (overlong leads, surrogate halves,
//      out-of-range leads, bad continuation bytes, truncated tails).
//
// What is deliberately NOT flagged:
//   - U+FEFF anywhere but byte 0. This repo tests BOM handling, so a mid-text BOM
//     is payload, not defects: tests/extensions/wire-format-xml-fuzz.test.ts,
//     tests/utils/jsonc-fuzz.test.ts, tests/utils/cli/renderer/width.test.ts and
//     tests/conformance/fixtures/sse/derived-streams.json all carry one on purpose.
//     Flagging them would train everyone to ignore this lint.
//   - binary-by-contract extensions (fonts, images, archives, wasm, gguf).
//   - scratch trees (tmp/, experiments/, secret-sauce/): they are gitignored but
//     present on disk and full of captured ANSI logs, and a lint that goes red
//     only on one developer's machine is worse than no lint.
//   - planted-bait trees (tests/lints/fixtures/, evals/series/), the same way
//     bunfig.toml pathIgnorePatterns treats them as bait.
//   - result trees (evals/results/, pty-tests/results/): gitignored local run
//     output -- bake-off session sqlite stores and captured logs, binary by
//     product, present only on the machine that ran the series.
//
// Known ceilings:
//   - the binary list is a denylist: a new binary format needs an entry there,
//     and until it has one this lint fails on it loudly. That failure is the
//     right kind -- a false alarm on a file nobody knew was binary.
//   - the walk is disk-based, not `git ls-files`, so untracked files inside a
//     scanned directory are judged too (tracked files are covered because the
//     repo checkout IS the tree).
//   - firstBadUtf8 only names an offset for the message; the fatal TextDecoder
//     is the authority on whether a file is valid.
//
// Baseline: tests/lints/baselines/text-clean.json (shrink-only; empty today).

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { compareViolations, loadBaseline } from "./harness.ts";
import { scanTextClean } from "./scanners/text-clean.ts";

export { scanTextClean } from "./scanners/text-clean.ts";

const REPO = join(import.meta.dir, "../..");
const BASELINE_REL = "tests/lints/baselines/text-clean.json";

/** True when every char is printable (>= 0x20): the report itself must be text. */
function allPrintable(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return false;
  return true;
}

describe("lint: text-only sources (AGENTS.md Text-Only Sources)", () => {
  const FIX = join(import.meta.dir, "fixtures", "text-clean");

  it("self-test: one violation per planted defect", () => {
    const found = scanTextClean(join(FIX, "bad"));
    expect(found.map((v) => v.file).sort()).toEqual([
      "src/leading-bom.ts",
      "src/nul-byte.ts",
      "src/truncated-utf8.ts",
    ]);
  });

  it("self-test: the raw NUL is reported and rendered as <0x00>, never echoed raw", () => {
    const nul = scanTextClean(join(FIX, "bad")).find((v) => v.file === "src/nul-byte.ts")!;
    expect(nul.snippet).toContain("NUL (0x00)");
    expect(nul.snippet).toContain("<0x00>");
    expect(allPrintable(nul.snippet)).toBe(true);
  });

  it("self-test: truncated UTF-8 and a leading BOM are both reported", () => {
    const found = scanTextClean(join(FIX, "bad"));
    const utf8 = found.find((v) => v.file === "src/truncated-utf8.ts")!;
    const bom = found.find((v) => v.file === "src/leading-bom.ts")!;
    expect(utf8.snippet).toContain("invalid UTF-8 near <0xc3");
    expect(bom.snippet).toContain("byte-order mark (U+FEFF)");
    expect(allPrintable(utf8.snippet) && allPrintable(bom.snippet)).toBe(true);
  });

  it("self-test: clean tree passes, including the <0x00>-as-escape form and extensionless files", () => {
    expect(scanTextClean(join(FIX, "clean"))).toEqual([]);
  });

  it("self-test: sanctioned bytes pass (tab, CRLF, non-ASCII, mid-text BOM, binary ext)", () => {
    expect(scanTextClean(join(FIX, "exempt"))).toEqual([]);
  });

  it("repo scan matches the committed baseline (shrink-only)", () => {
    const violations = scanTextClean(REPO);
    const failure = compareViolations(violations, loadBaseline(join(REPO, BASELINE_REL)), BASELINE_REL);
    expect(failure).toBeNull();
  });
});
