// sauce P1 regex fuzz (DESIGN 5.5, the settled integration).
//
// "new suite using makeRng(seed). Generators: (a) grammar-driven patterns --
// nested quantifiers, alternation chains, lookaround shapes over a small
// alphabet; (b) near-miss subjects (catastrophic shapes need length
// n+epsilon near-misses); (c) adversarial split mode applied to subjects.
// Invariants, seeded and deterministic:
//   (1) every attempt returns a result or throws RegexBudget within the
//       step cap -- wall-clock is a generous hang-detector only;
//   (2) the step counter never exceeds the cap (the engine checks before
//       dispatching, so it never exceeds it at all -- tighter than the
//       doc's "by more than one dispatch");
//   (3) differential agreement -- the separate sauce-regex-differential
//       suite, against host RegExp as the reference implementation;
//   (4) error text stable and hint-carrying: the budget error carries the
//       doc's guidance verbatim.
//
// Plus: determinism (same input -> same outcome, same step count, same
// message), and lone-surrogate subjects through adversarial chunk
// reassembly (the house randomChunks contract: concat of parts === input).
//
// Budget choice: the generated catastrophic shapes run at 20k steps so the
// suite stays fast; a handful of cases run the real 10M default. The
// invariant is budget-relative, so both pin it.

import { describe, expect, it } from "bun:test";

import {
  regexExec,
  SauceRegexBudgetError,
  REGEX_BUDGET_HINT,
} from "@experimental/sauce/regex.ts";
import { SauceError } from "@experimental/sauce/errors.ts";
import { makeRng, randomChunks, type Rng } from "../fuzz/prng.ts";

const FUZZ_BUDGET = 20_000;
const SEEDS = [101, 202, 303, 404, 505];
const PER_SEED = 120;

type Outcome =
  | { kind: "match" | "nomatch"; steps: number }
  | { kind: "regex_syntax" | "regex_budget"; steps: number; message: string; hint: string };

/** Run one attempt; classify the outcome; assert the invariants that hold
 *  for EVERY generated input. Any foreign throw is an internal bug and
 *  fails here (the P0 fuzz contract, applied to the engine). */
function exercise(pattern: string, subject: string, budget: number): Outcome {
  const t0 = Date.now();
  let outcome: Outcome;
  try {
    const attempt = regexExec(pattern, subject, budget);
    outcome = { kind: attempt.match ? "match" : "nomatch", steps: attempt.steps };
  } catch (e) {
    if (e instanceof SauceError && (e.kind === "regex_syntax" || e.kind === "regex_budget")) {
      const steps = e instanceof SauceRegexBudgetError ? e.stepsUsed : 0;
      outcome = { kind: e.kind, steps, message: e.message, hint: e.hint ?? "" };
    } else {
      throw e; // TypeError/RangeError/anything else: a bug, not a fuzz result
    }
  }
  // (2) the step counter never exceeds the cap
  expect(outcome.steps, `steps for ${JSON.stringify(pattern)}`).toBeLessThanOrEqual(budget);
  // (1) wall-clock is a generous hang-detector only
  expect(Date.now() - t0, `hang for ${JSON.stringify(pattern)}`).toBeLessThan(5000);
  // (4) every error is hint-carrying; the budget error carries the doc text
  if (outcome.kind === "regex_budget") {
    expect(outcome.hint).toBe(REGEX_BUDGET_HINT);
    expect(outcome.message.length).toBeGreaterThan(0);
  }
  if (outcome.kind === "regex_syntax") {
    expect(outcome.hint.length, `hint for ${JSON.stringify(pattern)}`).toBeGreaterThan(0);
    expect(outcome.message.length).toBeGreaterThan(0);
  }
  return outcome;
}

// ── (a) grammar-driven patterns over a small alphabet ───────────────────────

function genFuzzNode(rng: Rng, depth: number): string {
  if (depth <= 0) return rng.pick(["a", "b", "[ab]", "."]);
  const roll = rng.int(6);
  if (roll <= 1) {
    // quantified group -- the child may itself be quantified: nested
    // quantifiers are the catastrophic class, and the budget must catch it
    const inner = genFuzzNode(rng, depth - 1);
    const q = rng.pick(["*", "+", "?", "{1,3}", "{2,}"]);
    const group = rng.bool() ? `(${inner})` : `(?:${inner})`;
    return group + q;
  }
  if (roll === 2) {
    // alternation chain
    const n = 2 + rng.int(3);
    const branches: string[] = [];
    for (let i = 0; i < n; i++) branches.push(genFuzzNode(rng, depth - 1));
    return "(" + branches.join("|") + ")" + rng.pick(["", "*", "+"]);
  }
  if (roll === 3) {
    // sequence
    const n = 1 + rng.int(3);
    let out = "";
    for (let i = 0; i < n; i++) out += genFuzzNode(rng, depth - 1);
    return out;
  }
  return rng.pick(["a", "b", "[ab]", "."]);
}

function genFuzzPattern(rng: Rng): string {
  const depth = 1 + rng.int(4);
  let p = genFuzzNode(rng, depth);
  if (rng.int(3) === 0) p += "$";
  return p;
}

function genNearMissSubject(rng: Rng): string {
  const n = 4 + rng.int(28);
  const miss = rng.pick(["b", "!", "", "c"]);
  return "a".repeat(n) + miss;
}

// ── (b) catastrophic templates with near-miss subjects ──────────────────────

const CATASTROPHIC_TEMPLATES = [
  "(a+)+$", "(a+)+b", "(a|aa)+$", "(a*)*b", "(a+)(a+)$", "(|a)+$",
  "(a|ab)*$", "(a*)+$", "((a)*)*$", "(a+a)+$",
];

// ── lookaround shapes: clean regex_syntax refusals ──────────────────────────

const LOOKAROUND_SHAPES = [
  "(?=a)b", "(?!a)b", "(?<=a)b", "(?<!a)b", "(?<n>a)", "(?'n'a)",
  "(?i)a", "\\b", "a\\1", "\\q", "[]", "[^]", "a{2,1}", "a*?", "a**", "^*",
];

// ── (c)/(d) subjects: adversarial chunk reassembly + code-unit soup ─────────

function genSoupSubject(rng: Rng): string {
  // random code units including the surrogate block and C0 controls: the
  // matcher must not crash on any of it
  let out = "";
  const n = rng.int(12);
  for (let i = 0; i < n; i++) {
    const roll = rng.int(4);
    if (roll === 0) out += String.fromCharCode(0xd800 + rng.int(0x800)); // lone surrogates
    else if (roll === 1) out += String.fromCharCode(rng.int(0x20)); // C0 controls
    else if (roll === 2) out += String.fromCodePoint(0x1f600 + rng.int(8)); // astral
    else out += rng.pick(["a", "b", " ", "\n", "\t", "1"]);
  }
  return out;
}

const PATTERN_SOUP_POOL = ["a", "b", "(", ")", "*", "+", "?", "[", "]", "|", "^", "$", "\\", "d", "w", "s", "n", "q", "1", "{", "2", "}", ".", "x", "-", ":", "!"];

function genSoupPattern(rng: Rng): string {
  const n = 1 + rng.int(12);
  let out = "";
  for (let i = 0; i < n; i++) out += rng.pick(PATTERN_SOUP_POOL);
  return out;
}

// ── the suites ──────────────────────────────────────────────────────────────

describe("regex fuzz: grammar-driven patterns (nested quantifiers, alternation chains)", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, () => {
      const rng = makeRng(seed);
      for (let i = 0; i < PER_SEED; i++) {
        const pattern = genFuzzPattern(rng);
        const subject = rng.int(2) === 0 ? genNearMissSubject(rng) : genSoupSubject(rng);
        exercise(pattern, subject, FUZZ_BUDGET);
      }
    });
  }
});

describe("regex fuzz: lookaround and refusal shapes error cleanly", () => {
  it("every unsupported shape is a hint-carrying regex_syntax, never a crash", () => {
    for (const pattern of LOOKAROUND_SHAPES) {
      const outcome = exercise(pattern, "aab", FUZZ_BUDGET);
      expect(outcome.kind, pattern).toBe("regex_syntax");
    }
  });
});

describe("regex fuzz: catastrophic templates with near-miss subjects", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, () => {
      const rng = makeRng(seed);
      for (let i = 0; i < 24; i++) {
        const template = rng.pick(CATASTROPHIC_TEMPLATES);
        const subject = rng.int(4) === 0 ? genNearMissSubject(rng) : "a".repeat(4 + rng.int(28)) + rng.pick(["b", "!", ""]);
        const outcome = exercise(template, subject, FUZZ_BUDGET);
        // The point of 5.5: these either complete or die on the budget --
        // and when they die on the budget, the doc's guidance is present
        // (asserted inside exercise). Some templates match trivially; that
        // is fine. The invariant is the boundary, not the outcome.
        expect(["match", "nomatch", "regex_budget"]).toContain(outcome.kind);
      }
    });
  }

  it("the real 10M default budget still bounds the worst shapes (hang-detector)", () => {
    // A handful of cases at the shipped default: the suite would take
    // ~seconds if the budget were not real, which is itself the check.
    for (const template of ["(a+)+$", "(a|aa)+$"]) {
      const t0 = Date.now();
      let kind = "";
      try {
        const attempt = regexExec(template, "a".repeat(34) + "b");
        kind = attempt.match ? "match" : "nomatch";
        expect(attempt.steps).toBeLessThanOrEqual(10_000_000);
      } catch (e) {
        expect(e).toBeInstanceOf(SauceRegexBudgetError);
        kind = "regex_budget";
        expect((e as SauceRegexBudgetError).stepsUsed).toBeLessThanOrEqual(10_000_000);
      }
      expect(["match", "nomatch", "regex_budget"]).toContain(kind);
      expect(Date.now() - t0).toBeLessThan(10_000);
    }
  });
});

describe("regex fuzz: adversarial chunk reassembly and code-unit soup", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, () => {
      const rng = makeRng(seed);
      for (let i = 0; i < 20; i++) {
        // The house reassembly law: concat of the adversarial pieces === input.
        const full = genSoupSubject(rng);
        const pieces = randomChunks(rng, full, 2 + rng.int(6), "adversarial");
        expect(pieces.join("")).toBe(full);
        // The matcher sees the reassembled subject (lone surrogates and all)
        // and must not crash on it.
        exercise(rng.int(2) === 0 ? genFuzzPattern(rng) : genSoupPattern(rng), full, FUZZ_BUDGET);
        // ...and on the pieces' boundaries: a subject cut at every piece edge
        for (const piece of pieces) {
          if (piece.length > 0) exercise(genSoupPattern(rng), piece, FUZZ_BUDGET);
        }
      }
    });
  }
});

describe("regex fuzz: determinism and error stability", () => {
  it("same input twice: same outcome, same step count, same message", () => {
    const rng = makeRng(909);
    for (let i = 0; i < 40; i++) {
      const pattern = genFuzzPattern(rng);
      const subject = genNearMissSubject(rng);
      const a = captureOutcome(pattern, subject, FUZZ_BUDGET);
      const b = captureOutcome(pattern, subject, FUZZ_BUDGET);
      expect(a).toEqual(b);
    }
  });

  it("error text is stable across repeated calls for refusal shapes", () => {
    for (const pattern of LOOKAROUND_SHAPES.slice(0, 8)) {
      const a = captureOutcome(pattern, "aab", FUZZ_BUDGET);
      const b = captureOutcome(pattern, "aab", FUZZ_BUDGET);
      expect(a).toEqual(b);
      expect(a.kind).toBe("regex_syntax");
    }
  });
});

function captureOutcome(pattern: string, subject: string, budget: number): Record<string, unknown> {
  try {
    const attempt = regexExec(pattern, subject, budget);
    return { kind: attempt.match ? "match" : "nomatch", steps: attempt.steps, match: attempt.match };
  } catch (e) {
    if (e instanceof SauceError) {
      return { kind: e.kind, message: e.message, hint: e.hint ?? null };
    }
    throw e;
  }
}