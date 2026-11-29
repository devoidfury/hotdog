// Fuzz suite for src/utils/syntax/ -- EVERY registered tokenizer at once
// (listRenderableLangs), driven with baited code-point soup.
//
// Why: the webui file viewer and chat tool-blocks run untrusted file bytes --
// tool output, fetched content, repo files -- through these scanners at render
// time. The per-language corpus tests pin what a grammar SHOULD emit; they
// cannot pin what it must NEVER do, and the failure that actually hurts is not
// a wrong color. It is the zero-advance step in a hand-rolled scanner loop:
// input-dependent and infinite, and it wedges the render path (or, in-process,
// the test runner itself -- which is why the matrix runs in a worker under an
// idle watchdog; see syntax-fuzz-runner.ts). The watchdog's own detection is
// proven by planted-poison self-tests for all three failure classes, so the
// net cannot rot into a no-op.
//
// Invariants asserted per case (the registry contract):
//   1. termination          -- the watchdog; a case that never returns is
//                              attributed by index and the suite goes red.
//   2. losslessness         -- concat of run texts === input, no reordering.
//   3. no empty runs        -- every run carries at least one unit.
// Correctness of token CLASSES stays the corpus suites' job; this net is the
// "never crash, never hang, never drop a byte" floor.
//
// Alphabet: the characters the grammars branch on (quotes, comment/fence
// openers and closers, escapes, heredoc and doctype shapes) mixed with
// whitespace, C0/BOM/bidi/zero-width characters, lone surrogates, astral
// pairs, and plain identifier pieces. Lengths: mostly small, two large cases
// per lang; total matrix ~1.4M units.
//
// Deterministic: fixed seeds, no Math.random/Date.now. A failure prints its
// case index; `caseAt(i)` regenerates the exact string in-process.
//
// Stated ceilings: the watchdog flags a fully STALLED worker (no message for
// idleMs), so a quadratic-but-terminating scanner passes -- input is capped
// at ~20k units, and a pathological slowdown still surfaces as suite wall
// time, not a green light on hangs. Markdown is not in the matrix: its
// stateful scanner lives outside the registry and has its own seeded fuzz in
// syntax-markdown.test.ts.

import { describe, expect, it } from "bun:test";
import { getTokenizer, listRenderableLangs } from "@utils/syntax/index.ts";
import { makeRng, type Rng } from "../fuzz/prng.ts";
import type { FuzzCase, PoisonSpec } from "./syntax-fuzz-runner.ts";

// Pieces that open (or look like they open) the scanners' long-lived states:
// string quotes, comment markers, fences, doctype/processing shapes, escapes,
// heredocs -- plus the control and formatting characters renderers trip on.
const PIECES = [
  '"', "'", "`", "\\", "\\n", "\\\"", "\\\\", "/*", "*/", "//", "#", "#!",
  "<!--", "-->", "<!", "<?", "</", "'", "\"\"\"", "'''", "```", "~~~~",
  "<<EOF", "EOF", "0x", "{", "}", "(", ")", "[", "]", ";", ":", ",", "=",
  "==", "=>", "->", "<-", "&&", "||", "|", "!", "?", "@", "$", "%", "*",
  "+", "-", ".", "..", "...", "~", "^", "&", "<", ">", "\n", "\r\n", "\t",
  " ", "  ", "\u0000", "\u0007", "\u001b", "\ufeff", "\u200b", "\u202e",
  "id", "fn", "null", "true", "123", "abc", "\u4f60\u597d", "\u00e9", "\u{1f354}",
];

/** `len` code units of baited soup: 1/16 lone surrogate, 1/16 astral pair,
 * otherwise a PIECES draw (pieces are whole, so a draw can overshoot by
 * piece.length - 1 units; harmless, the contract is per-string). */
function genSoup(rng: Rng, len: number): string {
  const out: string[] = [];
  let n = 0;
  while (n < len) {
    const roll = rng.int(16);
    if (roll === 0) {
      out.push(String.fromCharCode(0xd800 + rng.int(0x400))); // lone surrogate, explicit
      n += 1;
      continue;
    }
    if (roll === 1) {
      out.push(String.fromCodePoint(0x10000 + rng.int(0x100000))); // astral: 2 units
      n += 2;
      continue;
    }
    const piece = rng.pick(PIECES);
    out.push(piece);
    n += piece.length;
  }
  return out.join("");
}

const LANGS = listRenderableLangs(); // sorted, tokenizer-bearing langs only
const CASES_PER_LANG = 16; // 14 small (<= ~500 units) + 2 large (12k-20k)

/** Case i of the matrix: derived ONLY from the index, so a reported index
 * reproduces the exact (lang, text) pair in-process. */
function caseAt(i: number): FuzzCase {
  const li = Math.floor(i / CASES_PER_LANG);
  const ci = i % CASES_PER_LANG;
  const rng = makeRng(li * 1000 + ci + 1);
  const len = ci < CASES_PER_LANG - 2 ? 1 + rng.int(500) : 12_000 + rng.int(8_000);
  return { lang: LANGS[li]!, text: genSoup(rng, len) };
}

function fullMatrix(): FuzzCase[] {
  return Array.from({ length: LANGS.length * CASES_PER_LANG }, (_, i) => caseAt(i));
}

/** stalled: -1 when every case returned; else the index of the case that
 * never did (its worker killed). fails: contract violations reported by the
 * cases that DID run. */
type RunOutcome = { stalled: number; fails: string[] };

/** Run cases in the fuzz worker. `idleMs` is the watchdog budget between
 * worker messages (each case posts `start` before running). The worker is
 * always terminated, hang or no hang. */
function runInWorker(cases: FuzzCase[], idleMs: number, poison?: PoisonSpec): Promise<RunOutcome> {
  const worker = new Worker(new URL("./syntax-fuzz-runner.ts", import.meta.url).href);
  return new Promise<RunOutcome>((resolve, reject) => {
    const fails: string[] = [];
    let started = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rearm = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => resolve({ stalled: started, fails: [] }), idleMs);
    };
    worker.onmessage = (ev: MessageEvent): void => {
      const m = ev.data as { p: string; i?: number; why?: string };
      if (m.p === "start") {
        started = m.i!;
        rearm();
      } else if (m.p === "fail") {
        const c = cases[m.i!]!;
        fails.push(`case ${m.i} (${c.lang}, ${c.text.length} units, repro: caseAt(${m.i})): ${m.why}`);
      } else if (m.p === "end") {
        if (timer !== undefined) clearTimeout(timer);
        resolve({ stalled: -1, fails });
      }
    };
    worker.onerror = (ev: ErrorEvent): void => {
      if (timer !== undefined) clearTimeout(timer);
      reject(new Error(`fuzz worker failed to boot: ${ev.message}`));
    };
    rearm();
    worker.postMessage({ cases, ...(poison ? { poison } : {}) });
  }).finally(() => worker.terminate());
}

describe("syntax tokenizer fuzz (all registered langs, worker watchdog)", () => {
  it("precondition: registry lists every tokenizer-bearing lang", () => {
    expect(LANGS.length).toBeGreaterThanOrEqual(40);
    for (const lang of LANGS) expect(typeof getTokenizer(lang)).toBe("function");
  });

  it("all tokenizers: termination + lossless + no empty runs over baited soup", async () => {
    const r = await runInWorker(fullMatrix(), 20_000);
    if (r.stalled >= 0) {
      const lang = LANGS[Math.floor(r.stalled / CASES_PER_LANG)]!;
      expect(
        `STALLED: the ${lang} scanner never returned on case ${r.stalled} ` +
          `(regenerate via caseAt(${r.stalled})); the watchdog killed its worker.`,
      ).toBe("");
    }
    expect(r.fails).toEqual([]);
  }, 120_000);

  it("self-test: planted hang is attributed and killed, not fatal to the suite", async () => {
    // The zero-advance bug, planted. Without the watchdog this run would hang
    // forever; with it, the suite must go red NAMING the case it stalled on.
    const cases: FuzzCase[] = [
      { lang: "json", text: genSoup(makeRng(9001), 64) },
      { lang: "json", text: genSoup(makeRng(9002), 64) },
    ];
    const r = await runInWorker(cases, 1_500, { lang: "json", mode: "hang" });
    expect(r.stalled).toBe(0);
  }, 30_000);

  it("self-test: planted lossy scanner is caught by the reassembly check", async () => {
    const cases: FuzzCase[] = [{ lang: "json", text: '{"a":1}' }];
    const r = await runInWorker(cases, 1_500, { lang: "json", mode: "lossy" });
    expect(r.stalled).toBe(-1);
    expect(r.fails).toHaveLength(1);
    expect(r.fails[0]).toContain("reassembly mismatch at 0");
  }, 30_000);

  it("self-test: planted zero-length run is caught by the empty-run check", async () => {
    const cases: FuzzCase[] = [{ lang: "json", text: '{"a":1}' }];
    const r = await runInWorker(cases, 1_500, { lang: "json", mode: "empty-run" });
    expect(r.stalled).toBe(-1);
    expect(r.fails).toHaveLength(1);
    expect(r.fails[0]).toContain("empty run in output");
  }, 30_000);
});
