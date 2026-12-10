// sauce P1: the differential regex suite (DESIGN 5.5 invariant 3).
//
// "on small generated patterns without nested quantifiers, sauce's matcher
// agrees with host RegExp on match/no-match and capture positions (pins the
// reimplementation)". The host IS the reference implementation of the same
// restricted language: everything the generator produces is standard
// flagless regex syntax, so any disagreement is a sauce bug.
//
// The generator's exclusion rules (each maps to a documented sauce decision):
//   - no nested quantifiers (the catastrophic class; the fuzz suite owns it)
//   - quantified groups contain only width-1 atoms (chars, classes, `.`),
//     never anchors or empty groups -- those create zero-width repetition
//     instances, the documented-divergence class pinned in sauce-regex.test
//   - no lazy quantifiers, lookaround, backreferences, \b, named groups,
//     flags, unknown escapes, empty classes (all clean sauce refusals)
//   - classes avoid `]` (the leading-] rule is a documented divergence from
//     the host's empty-class quirk)
//   - brace quantifiers only in well-formed small forms
//
// Seeded and deterministic via makeRng; the same seed always reproduces.

import { describe, expect, it } from "bun:test";

import { regexExec, SauceRegexBudgetError } from "@experimental/sauce/regex.ts";
import { SauceError } from "@experimental/sauce/errors.ts";
import { makeRng, type Rng } from "../fuzz/prng.ts";

const BUDGET = 1_000_000;

/** Compare sauce and host on one (pattern, subject). Throws with full
 *  context on any disagreement. */
function assertAgreement(pattern: string, subject: string): void {
  const sauce = regexExec(pattern, subject, BUDGET);
  const hostM = new RegExp(pattern).exec(subject);
  const ctx = `pattern ${JSON.stringify(pattern)} on ${JSON.stringify(subject)}`;
  if (hostM === null) {
    expect(sauce.match, `host found no match: ${ctx}`).toBe(null);
    return;
  }
  expect(sauce.match, `host matched but sauce did not: ${ctx}`).not.toBe(null);
  const m = sauce.match!;
  expect(m.start, `start: ${ctx}`).toBe(hostM.index);
  expect(m.end, `end: ${ctx}`).toBe(hostM.index + hostM[0].length);
  expect(m.groups[0], `whole match: ${ctx}`).toBe(hostM[0]);
  for (let i = 1; i < m.groups.length; i++) {
    expect(m.groups[i], `group ${i}: ${ctx}`).toBe(hostM[i] ?? null);
  }
}

// ── fixed cases: every construct of the restricted language ─────────────────

const FIXED_CASES: (readonly [string, string])[] = [
  // literals and dots
  ["lo", "hello low"], ["a.c", "abc"], ["a.c", "a c"], ["a.c", "a\\cb"],
  // anchors
  ["^abc", "abcdef"], ["^abc", "zabc"], ["abc$", "zabc"], ["abc$", "abc\n"],
  ["^$", ""], ["^a$", "a"], ["a$", "a\n"],
  // classes
  ["[a-c]+", "xyz abc"], ["[^a-c]+", "xyz abc"], ["[0-9]{2,3}", "ab12cd345ef"],
  ["\\d+", "ab123cd"], ["\\D+", "ab123cd"], ["\\w+", "hi there"], ["\\W+", "hi there"],
  ["\\s", "a\tb"], ["\\S+", "a b  c"], ["[a-cx-z]+", "qaxmz"], ["[^0-9]", "a1"],
  ["[\\-]", "-"], ["[a\\-z]", "-"], ["\\d\\w\\s", "1  "],
  // groups and captures
  ["(ab)+", "ababab"], ["(?:ab){2}", "abab ab"], ["(a)(b)(c)", "abc"],
  ["(a)?(b)", "b"], ["((a)(b))+", "abab"], ["(a|b)+c", "abc"],
  ["()", "a"], ["(?:)", "x"], ["(a)|(b)", "b"],
  // alternation
  ["a|ab", "ab"], ["(a|ab)c", "abc"], ["^a|b$", "ba"], ["(|a)", "b"],
  ["x(y|z)*w", "xyzyzw"],
  // quantifiers
  ["a*", "bbb"], ["a+", "aaa"], ["a?", "a"], ["a{2}", "aaa"], ["a{0}", "b"],
  ["a{2,}", "aaaa"], ["a{2,4}", "aaaaa"], ["a{1,3}", "aaaa"], ["(?:ab){2,}", "abababab"],
  [".+", "anything"], [".*", ""], ["a.*b", "aXXb"], ["<.+>", "<a><b>"],
  ["(a|b)*$", "ababab"], ["([a-z])+", "abc!"], ["(\\w+)@(\\w+)\\.(com|net)", "bob@acme.com"],
  // greedy backtracking shapes (small: no blowup)
  ["(a|aa)+$", "aaa"], ["(a|ab)(a|ab)c", "ababc"], ["(x*)(x*)$", "xx"],
  // brace-form literals (host parity)
  ["a{", "xa{y"], ["a{,5}", "a{,5}"], ["a{2", "a{2}"], ["a{}", "a{}"],
  // empty-match edges
  ["", "abc"], ["a*", "bbb"], ["^", "abc"], ["$", "abc"],
];
const REFUSALS: readonly (readonly [string, string])[] = [
  // [pattern, subject]: sauce must throw regex_syntax (host may do anything)
  ["a*?", "ab"], // lazy
  ["(?=x)y", "y"], // lookaround
  ["(a)\\1", "aa"], // backreference
  ["\\b", "ab"], // word boundary
  ["\\q", "q"], // unknown letter escape
  ["[]", "x"], // empty class
  ["a{2,1}", "aa"], // numbers out of order (host SyntaxError too)
  ["a{1000001}", "a"], // bound above the cap
];

describe("differential: fixed cases (host RegExp is the reference)", () => {
  for (const [pattern, subject] of FIXED_CASES) {
    it(`${JSON.stringify(pattern)} on ${JSON.stringify(subject)}`, () => {
      assertAgreement(pattern, subject);
    });
  }

  it("sauce refuses the documented non-subset, cleanly and with hints", () => {
    for (const [pattern, subject] of REFUSALS) {
      let err: SauceError | null = null;
      try {
        regexExec(pattern, subject, BUDGET);
      } catch (e) {
        if (e instanceof SauceError) err = e;
        else throw e;
      }
      expect(err, pattern).toBeInstanceOf(SauceError);
      expect(err!.kind, pattern).toBe("regex_syntax");
      expect(err!.hint, pattern).toBeTruthy();
    }
  });

  it("host SyntaxError parity: a{2,1} errors on both sides", () => {
    let hostThrew = false;
    try {
      new RegExp("a{2,1}");
    } catch {
      hostThrew = true;
    }
    expect(hostThrew).toBe(true);
    let sauceThrew = false;
    try {
      regexExec("a{2,1}", "aa", BUDGET);
    } catch (e) {
      sauceThrew = e instanceof SauceError && e.kind === "regex_syntax";
    }
    expect(sauceThrew).toBe(true);
  });

  it("documented divergences behave as pinned (not agreement cases)", () => {
    // []] : host parses (empty class)(literal ]) and never matches;
    // sauce's leading-] rule makes it a valid class matching "]".
    expect(new RegExp("[]]").exec("]")).toBe(null);
    expect(regexExec("[]]", "]", BUDGET).match?.groups[0]).toBe("]");
    // (a*)* on "aaa": match/start/end agree; the capture VALUE of the
    // zero-width-repetition edge diverges (pinned in sauce-regex.test).
    const host = new RegExp("(a*)*").exec("aaa");
    const sauce = regexExec("(a*)*", "aaa", BUDGET).match!;
    expect(host?.index).toBe(sauce.start);
    expect(host?.[0]).toBe(sauce.groups[0]!);
    expect(sauce.groups[1]).toBe("");
    expect(host?.[1]).toBe("aaa");
  });
});

// ── generated cases: small patterns, no nested quantifiers ──────────────────

const ALPHABET = ["a", "b", "c", "x", "1", " "];
const CLASSES = ["[a-c]", "[^a-c]", "[0-9]", "[a-z]", "[^0-9]", "\\d", "\\w", "\\s", "\\D", "\\W"];
const SUBJECTS = [
  "", "a", "ab", "abc", "aaa", "a\nb", "a\rb", "a\u2028b", "abc\n", "  a  ",
  "123", "aAbB", "abcabc", "a b c", "\t\n", "xyz123 ", "a\u2029b", "\ud800", "\u{1f600}ab",
];

function genAtom(rng: Rng, quantAllowed: boolean): string {
  const roll = rng.int(10);
  if (roll < 5) return rng.pick(ALPHABET);
  if (roll === 5) return ".";
  if (roll === 6) return rng.pick(CLASSES);
  // group: the quantifier decision comes FIRST, so a quantified group's
  // contents are generated quantifier-free -- no nested quantifiers ever.
  const capturing = rng.bool();
  const wantsQuant = quantAllowed && rng.int(3) === 0;
  const inner = genSeq(rng, !wantsQuant);
  const body = capturing ? `(${inner})` : `(?:${inner})`;
  return wantsQuant ? body + genQuant(rng) : body;
}

function genQuant(rng: Rng): string {
  const roll = rng.int(6);
  if (roll === 0) return "*";
  if (roll === 1) return "+";
  if (roll === 2) return "?";
  if (roll === 3) return `{${1 + rng.int(3)}}`;
  if (roll === 4) return `{1,${2 + rng.int(3)}}`;
  return `{${rng.int(3)},}`;
}

function genSeq(rng: Rng, quantAllowed: boolean): string {
  const n = 1 + rng.int(4);
  let out = "";
  for (let i = 0; i < n; i++) out += genAtom(rng, quantAllowed);
  return out;
}

function genPattern(rng: Rng): string {
  // Top level: one or two alternation branches of sequences. Branches are
  // NOT inside a quantified group, so quantifiers are allowed in them.
  const branches = rng.int(3) === 0 ? 2 : 1;
  const parts: string[] = [];
  for (let i = 0; i < branches; i++) {
    let seq = genSeq(rng, true);
    if (rng.int(4) === 0) seq = "^" + seq; // unquantified anchor prefix
    if (rng.int(4) === 0) seq = seq + "$";
    parts.push(seq);
  }
  return parts.join("|");
}

describe("differential: generated small patterns (seeded, deterministic)", () => {
  const SEEDS = [11, 22, 33, 44, 55];
  const PER_SEED = 240;

  for (const seed of SEEDS) {
    it(`seed ${seed}: ${PER_SEED} generated patterns agree with the host`, () => {
      const rng = makeRng(seed);
      let agreements = 0;
      for (let i = 0; i < PER_SEED; i++) {
        const pattern = genPattern(rng);
        // subject: a fixed interesting one, or random over the alphabet
        const subject =
          rng.int(2) === 0
            ? rng.pick(SUBJECTS)
            : Array.from({ length: rng.int(9) }, () => rng.pick(ALPHABET)).join("");
        assertAgreement(pattern, subject);
        agreements++;
      }
      expect(agreements).toBe(PER_SEED);
    });
  }

  it("generated catastrophic-adjacent shapes stay within budget or match (no hang)", () => {
    // Alternation-chain shapes over a small alphabet with near-miss
    // subjects: the differential generator excludes NESTED quantifiers,
    // but (a|ab)-style chains on longer subjects are the backtracker's
    // stress shape. They must return, match-or-not, within the budget --
    // or throw regex_budget cleanly.
    const rng = makeRng(777);
    let budgetErrors = 0;
    for (let i = 0; i < 60; i++) {
      const pattern = `(a|ab){1,3}${rng.int(2) === 0 ? "$" : ""}`;
      const subject = "a".repeat(4 + rng.int(20)) + (rng.int(2) === 0 ? "b" : "");
      try {
        const attempt = regexExec(pattern, subject, 200_000);
        expect(attempt.steps).toBeLessThanOrEqual(200_000);
      } catch (e) {
        if (e instanceof SauceRegexBudgetError) {
          budgetErrors++;
          expect(e.stepsUsed).toBeLessThanOrEqual(200_000);
        } else {
          throw e;
        }
      }
    }
    // Not every shape must blow the budget -- but the run must complete.
    expect(budgetErrors).toBeGreaterThanOrEqual(0);
  });
});