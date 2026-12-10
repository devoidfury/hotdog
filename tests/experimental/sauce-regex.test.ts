// sauce P1: regex engine unit tests (DESIGN 5.5). The restricted language
// is frozen in regex.ts's header; these tests pin the matcher semantics
// (leftmost, leftmost-first, capture save/restore), the fast/recursive
// quantifier paths, the error surface (regex_syntax with hints, regex_budget
// with the doc's guidance), and the two documented divergences from the host
// on empty-repetition capture values. The differential suite
// (sauce-regex-differential.test.ts) pins agreement with host RegExp on the
// shared subset; the fuzz suite pins the budget invariant.

import { describe, expect, it } from "bun:test";

import {
  compileRegex,
  regexExec,
  regexFindAll,
  SauceRegexBudgetError,
  REGEX_BUDGET_HINT,
} from "@experimental/sauce/regex.ts";
import { SauceError } from "@experimental/sauce/errors.ts";
import type { RegexMatch } from "@experimental/sauce/regex.ts";

/** Run and assert a successful match, returning the match. */
function M(pattern: string, subject: string, budget = 100_000): RegexMatch {
  const m = regexExec(pattern, subject, budget).match;
  if (m === null) throw new Error(`expected a match: ${pattern} on ${JSON.stringify(subject)}`);
  return m;
}

/** Assert a clean regex_syntax error with a hint. */
function syntaxError(pattern: string): SauceError {
  try {
    compileRegex(pattern);
  } catch (e) {
    if (e instanceof SauceError && e.kind === "regex_syntax") {
      expect(e.hint).toBeTruthy();
      return e;
    }
    throw e;
  }
  throw new Error(`expected regex_syntax for ${JSON.stringify(pattern)}`);
}

describe("matching semantics", () => {
  it("literal match, leftmost, with start/end and whole-match group", () => {
    const m = M("lo", "hello low");
    expect([m.start, m.end]).toEqual([3, 5]);
    expect(m.groups[0]).toBe("lo");
    expect(regexExec("z", "hello").match).toBe(null);
  });

  it("leftmost-first: alternation prefers the first branch that completes the match", () => {
    const m = M("(a|ab)c", "abc");
    expect(m.groups[1]).toBe("ab"); // branch "a" leads to a dead end; "ab" completes
    const m2 = M("a|ab", "ab");
    expect(m2.groups[0]).toBe("a"); // no continuation: first branch wins outright
  });

  it("captures: nested groups, optional groups, non-participating groups are null", () => {
    const m = M("(a)(b)?(c*)", "ac");
    expect(m.groups).toEqual(["ac", "a", null, "c"]);
    const m2 = M("(\\w+)@(\\w+)\\.(com|net)", "contact bob@acme.com now");
    expect(m2.groups).toEqual(["bob@acme.com", "bob", "acme", "com"]);
    expect([m2.start, m2.end]).toEqual([8, 20]);
  });

  it("non-capturing groups do not consume a group slot", () => {
    const m = M("(?:ab)+", "abab");
    expect(m.groups).toEqual(["abab"]);
  });

  it("empty group () participates with an empty capture", () => {
    const m = M("()a", "a");
    expect(m.groups).toEqual(["a", ""]);
  });

  it("anchors: ^ at start, $ at end (host parity: $ does not match before a trailing \\n)", () => {
    expect(M("^hello", "hello there").start).toBe(0);
    expect(regexExec("^hello", "oh hello").match).toBe(null);
    expect(M("there$", "hello there").end).toBe(11);
    expect(regexExec("there$", "hello there\n").match).toBe(null);
    expect(M("^$", "").groups[0]).toBe("");
  });

  it(". excludes \\n \\r U+2028 U+2029 (host parity, probed)", () => {
    expect(M("a.b", "a b").groups[0]).toBe("a b");
    expect(regexExec("a.b", "a\nb").match).toBe(null);
    expect(regexExec("a.b", "a\rb").match).toBe(null);
    expect(regexExec("a.b", "a\u2028b").match).toBe(null);
    expect(regexExec("a.b", "a\u2029b").match).toBe(null);
  });

  it("empty patterns and zero-width matches sit at the leftmost position", () => {
    const m = M("", "abc");
    expect([m.start, m.end]).toEqual([0, 0]);
    const m2 = M("a*", "bbb");
    expect([m2.start, m2.end]).toEqual([0, 0]);
    expect(M("a{0}", "b").start).toBe(0);
  });
});

describe("character classes", () => {
  it("ranges, negation, and escapes", () => {
    expect(M("[a-c]+", "abc xy").groups[0]).toBe("abc");
    expect(M("[^a-c]+", "xyz").groups[0]).toBe("xyz");
    expect(M("\\d\\d", "ab12").groups[0]).toBe("12");
    expect(M("\\D", "ab1").groups[0]).toBe("a");
    expect(M("\\w+", "hi there").groups[0]).toBe("hi");
    expect(M("\\s", "a\tb").groups[0]).toBe("\t");
    expect(M("\\S+", "ab cd").groups[0]).toBe("ab");
    expect(M("[\\]a]", "]").groups[0]).toBe("]"); // leading ] is a literal (POSIX rule)
    expect(M("[a\\-z]", "-").groups[0]).toBe("-");
  });

  it("\\s is the host's exact set (swept)", () => {
    const known = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);
    for (let i = 0x2000; i <= 0x200a; i++) known.add(i);
    for (let cu = 0; cu < 0x10000; cu++) {
      const ch = String.fromCharCode(cu);
      const host = /\s/.test(ch);
      const sauce = regexExec("\\s", ch).match !== null;
      expect(sauce, `cu ${cu.toString(16)}`).toBe(host);
      expect(known.has(cu), `known cu ${cu.toString(16)}`).toBe(host);
    }
  });

  it("\\w and \\d are ASCII-only (swept)", () => {
    for (let cu = 0; cu < 0x10000; cu += 1) {
      const ch = String.fromCharCode(cu);
      expect(regexExec("\\w", ch).match !== null, `w cu ${cu.toString(16)}`).toBe(/[A-Za-z0-9_]/.test(ch));
      expect(regexExec("\\d", ch).match !== null, `d cu ${cu.toString(16)}`).toBe(/[0-9]/.test(ch));
    }
  });

  it("class errors are clean regex_syntax errors with hints", () => {
    syntaxError("[]");        // empty class: refused (host: never matches)
    syntaxError("[^]");       // negated empty class: refused
    syntaxError("[z-a]");     // range out of order (host: SyntaxError too)
    syntaxError("[a-");       // unterminated
    syntaxError("[\\q]");     // unknown escape in class
    syntaxError("[\\1]");     // backreference-shaped
  });
});

describe("quantifiers", () => {
  it("* + ? and brace forms, greedy longest-first", () => {
    expect(M("ab*c", "abbbbc").groups[0]).toBe("abbbbc");
    expect(M("ab+c", "abbbbc").groups[0]).toBe("abbbbc");
    expect(M("ab?c", "abc").groups[0]).toBe("abc");
    expect(M("ab?c", "ac").groups[0]).toBe("ac");
    expect(M("a{2}", "aaa").groups[0]).toBe("aa");
    expect(M("a{2,}", "aaaa").groups[0]).toBe("aaaa");
    expect(M("a{2,4}", "aaaaa").groups[0]).toBe("aaaa");
    expect(M("(?:ab){3}", "abababab").groups[0]).toBe("ababab");
    // greedy: the quantifier takes as much as the continuation allows
    expect(M("<.+>", "<a><b>").groups[0]).toBe("<a><b>");
  });

  it("quantified groups backtrack into inner alternations (recursive path)", () => {
    // (a|ab)* cannot take the fast path (differing branch widths): the
    // recursive path must still find the completing split.
    const m = M("(a|ab)*c", "ababc");
    expect(m.groups[0]).toBe("ababc");
    expect(m.groups[1]).toBe("ab");
  });

  it("capturing quantified groups restore their captures on failure", () => {
    // The inner group must report the LAST successful repetition, and a
    // failed whole match must not leak captures.
    const m = M("([a-z])+", "abc!");
    expect(m.groups[0]).toBe("abc");
    expect(m.groups[1]).toBe("c"); // host parity: last repetition wins
    expect(regexExec("([a-z])+!", "abc").match).toBe(null);
  });

  it("brace forms that are not quantifiers are literals (host parity)", () => {
    expect(M("a{", "xa{y").groups[0]).toBe("a{");
    expect(M("a{,5}", "a{,5}").groups[0]).toBe("a{,5}");
    expect(M("a{2", "a{2}").groups[0]).toBe("a{2");
  });

  it("quantifier errors are clean regex_syntax errors with hints", () => {
    syntaxError("a{2,1}");   // host SyntaxError parity: numbers out of order
    syntaxError("*a");       // nothing to repeat
    syntaxError("+");        // nothing to repeat
    syntaxError("a**");      // double quantifier
    syntaxError("^*");       // quantifier after anchor
    syntaxError("a{1000001}"); // bound above the cap
    syntaxError("(?=x)");    // lookaround
    syntaxError("(?!x)");
    syntaxError("(?<=x)");
    syntaxError("(?<n>x)");  // named group
    syntaxError("(a)\\1");   // backreference
    syntaxError("\\b");      // word boundary
    syntaxError("\\q");      // unknown letter escape
    syntaxError("a\\");      // trailing backslash
    syntaxError("(a");       // unmatched (
    syntaxError("a)");       // unmatched )
  });

  it("[]] is a valid class under sauce's leading-] rule (documented divergence from the host quirk)", () => {
    // The host parses []] as (empty class)(literal ]) and never matches;
    // sauce treats the leading ] as a literal member.
    expect(M("[]]", "]").groups[0]).toBe("]");
    expect(regexExec("[]]", "x").match).toBe(null);
  });

  it("lazy quantifiers are refused (strict subset)", () => {
    syntaxError("a*?");
    syntaxError("a+?");
    syntaxError("a??");
  });
});

describe("step budget (5.5)", () => {
  it("deeply nested groups are a regex_syntax error, not a stack overflow (M2)", () => {
    // The compiler recurses per group; without a cap 20k nested groups took
    // the JS stack down with a bare RangeError. The cap is the source
    // parser's MAX_PARSE_DEPTH, shared not mirrored.
    const deep = "(".repeat(20_000) + "a" + ")".repeat(20_000);
    const err = syntaxError(deep);
    expect(err.message).toContain("nesting deeper than");
    // The cap is a NESTING cap, not a group count: siblings still compile.
    expect(compileRegex("(a)".repeat(300)).groupCount).toBe(300);
  });

  it("a catastrophic pattern throws SauceRegexBudgetError with the doc's guidance", () => {
    let err: SauceRegexBudgetError | null = null;
    try {
      regexExec("(a+)+$", "a".repeat(34) + "b", 100_000);
    } catch (e) {
      if (e instanceof SauceRegexBudgetError) err = e;
      else throw e;
    }
    expect(err).toBeInstanceOf(SauceRegexBudgetError);
    expect(err!.kind).toBe("regex_budget");
    expect(err!.hint).toBe(REGEX_BUDGET_HINT);
    expect(REGEX_BUDGET_HINT).toBe("pattern may be catastrophic; simplify, anchor, or use a literal search");
    expect(err!.stepsUsed).toBeLessThanOrEqual(100_000); // invariant 2: never above the cap
    expect(err!.message).toContain("100000");
  });

  it("the step counter never exceeds the budget on success either", () => {
    const budget = 50_000;
    const attempt = regexExec("(a|b)+c", "a".repeat(200) + "c", budget);
    expect(attempt.match?.groups[0]).toBe("a".repeat(200) + "c");
    expect(attempt.steps).toBeLessThanOrEqual(budget);
  });

  it("the repetition-depth guard fires before the JS stack can", () => {
    // (a|ab)* takes the recursive path (differing widths); on a long run of
    // a's the instance nesting exceeds the guard -- a clean regex_budget,
    // not a RangeError.
    let err: SauceRegexBudgetError | null = null;
    try {
      regexExec("(a|ab)*!", "a".repeat(2000), 10_000_000);
    } catch (e) {
      if (e instanceof SauceRegexBudgetError) err = e;
      else throw e;
    }
    expect(err).toBeInstanceOf(SauceRegexBudgetError);
    expect(err!.message).toContain("nesting deeper");
  });

  it("attempts are deterministic: same input, same result, same step count", () => {
    const a = regexExec("(a|b)+$", "ababababac", 1_000_000);
    const b = regexExec("(a|b)+$", "ababababac", 1_000_000);
    expect(a.steps).toBe(b.steps);
    expect(a.match?.groups[0]).toBe(b.match?.groups[0]);
  });

  it("regex_syntax errors are stable across repeated calls", () => {
    const e1 = syntaxError("(?=x)(a");
    const e2 = syntaxError("(?=x)(a");
    expect(e1.message).toBe(e2.message);
    expect(e1.hint).toBe(e2.hint);
  });
});

describe("regexFindAll", () => {
  it("matches all non-overlapping occurrences with JS g-flag advance semantics", () => {
    const matches = regexFindAll("a*", "bbb", 100_000).matches; // host: ["","","",""]
    expect(matches.length).toBe(4);
    expect(matches.map((m) => m.start)).toEqual([0, 1, 2, 3]);
    const words = regexFindAll("\\w+", "hi there, bob", 100_000).matches;
    expect(words.map((m) => m.groups[0])).toEqual(["hi", "there", "bob"]);
  });

  it("one attempt's budget covers the whole call", () => {
    // A pattern that would blow the budget mid-find-all: the call throws,
    // it does not return a partial list.
    let threw = false;
    try {
      regexFindAll("(a+)+$", "a".repeat(30) + "b".repeat(50), 50_000);
    } catch (e) {
      threw = e instanceof SauceRegexBudgetError;
    }
    expect(threw).toBe(true);
  });

  it("find-all steps are reported and bounded", () => {
    const result = regexFindAll("[a-c]+", "abc abc abc", 1_000_000);
    expect(result.matches.length).toBe(3);
    expect(result.steps).toBeLessThanOrEqual(1_000_000);
  });
});

describe("documented divergences from the host (empty-repetition edges)", () => {
  it("(a*)* on \"aaa\": sauce reports the zero-width iteration's capture (host: \"aaa\")", () => {
    // Match/no-match/start/end agree with the host; only the capture VALUE
    // of a quantified atom that can match empty differs. Pinned, not hidden.
    const sauce = M("(a*)*", "aaa");
    expect([sauce.start, sauce.end]).toEqual([0, 3]);
    expect(sauce.groups[1]).toBe(""); // host reports "aaa"
    const host = new RegExp("(a*)*").exec("aaa");
    expect(host?.[1]).toBe("aaa");
  });

  it("(a*)+ on \"\" and (a?){2} on \"b\" agree with the host", () => {
    const m1 = M("(a*)+", "");
    expect([m1.start, m1.end, m1.groups[1]]).toEqual([0, 0, ""]);
    const host1 = new RegExp("(a*)+").exec("");
    expect(host1?.[1]).toBe("");
    const m2 = M("(a?){2}", "b");
    expect([m2.start, m2.end]).toEqual([0, 0]);
    const host2 = new RegExp("(a?){2}").exec("b");
    expect(host2?.index).toBe(0);
  });

  it("(a|)* on \"b\" agrees with the host (empty match at 0)", () => {
    const m = M("(a|)*", "b");
    expect([m.start, m.end]).toEqual([0, 0]);
    const host = new RegExp("(a|)*").exec("b");
    expect([host?.index, host?.[0]]).toEqual([0, ""]);
  });
});