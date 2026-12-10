// sauce P0 fuzz: the lexer and parser against seeded random and adversarial
// input, using the shared deterministic PRNG (tests/fuzz/prng.ts). The
// contract this pins is the P0 exit criterion's: "lexer fuzzed with makeRng
// (random + adversarial bytes)" and "random and adversarial byte inputs must
// not panic -- error results, not crashes".
//
// THE INVARIANT, for every generated input:
//   parse(src) either returns a Program (kind "program", statements array)
//   or throws a SauceParseError with a non-empty message and 1-based
//   line/col. It NEVER throws anything else -- no TypeError, no RangeError,
//   no stack overflow -- and never hangs. An internal bug that throws a
//   foreign error type fails the toBeInstanceOf below, so bugs surface as
//   test failures rather than passing as fuzz "success".
//
// Seeded and deterministic: the same seed always produces the same corpus, so
// a failure is reproducible. Generators:
//   1. character soup      -- lexer-boundary characters (quotes, brackets,
//                             $, #, control chars, sugar-word chars, non-ASCII)
//   2. random code units   -- lone surrogates, C0 controls, astral planes
//   3. adversarial fragments -- nasty tokens assembled at random, plus the
//                             house randomChunks adversarial-split reassembly
//   4. grammar-shaped input -- near-valid programs to reach parser structure
//   plus deterministic depth-cap pins (one per recursion site).

import { describe, expect, it } from "bun:test";

import { SauceParseError, type Program } from "@experimental/sauce/ast.ts";
import { parse } from "@experimental/sauce/parser.ts";
import { makeRng, randomChunks, type Rng } from "../fuzz/prng.ts";

/** The no-panic invariant. Returns true if parse threw a SauceParseError
 *  (an "error result"), false if it returned a Program -- both are OK. */
function assertNoPanic(src: string): boolean {
  let program: Program;
  try {
    program = parse(src);
  } catch (e) {
    // The ONLY acceptable throw is a structured parse error. Anything else
    // (TypeError, RangeError, stack overflow) is an internal bug: the
    // assertion below fails and names it.
    expect(e).toBeInstanceOf(SauceParseError);
    const err = e as SauceParseError;
    expect(typeof err.message).toBe("string");
    expect(err.message.length).toBeGreaterThan(0);
    expect(Number.isInteger(err.info.line)).toBe(true);
    expect(err.info.line).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(err.info.col)).toBe(true);
    expect(err.info.col).toBeGreaterThanOrEqual(1);
    return true;
  }
  expect(program.kind).toBe("program");
  expect(Array.isArray(program.statements)).toBe(true);
  return false;
}

// ── generator 1: character soup ────────────────────────────────────────────

const SOUP_POOL: readonly string[] = [
  "'", '"', "`", "\\", "$", "#", "?", "@", "%", "&", "^", "~", "!",
  "[", "]", "(", ")", "{", "}", ",", "|", ";", ":", "=", "+", "-", "*", ".",
  "/", "<", ">", " ", "\t", "\r", "\n",
  "a", "b", "c", "x", "y", "z", "_", "0", "1", "9",
  "é", "ß", "\u{1F600}",
];

function genSoup(rng: Rng, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += rng.pick(SOUP_POOL);
  return s;
}

// ── generator 2: random code units (lone surrogates, controls, astral) ─────

function genRandomUnits(rng: Rng, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) {
    const roll = rng.int(10);
    if (roll === 0) s += String.fromCharCode(0xd800 + rng.int(0x400)); // lone surrogate
    else if (roll === 1) s += String.fromCharCode(rng.int(0x20)); // C0 control
    else if (roll === 2) s += String.fromCodePoint(0x10000 + rng.int(0x100000)); // astral
    else s += String.fromCharCode(rng.int(0x100)); // random BMP unit
  }
  return s;
}

// ── generator 3: adversarial fragments ─────────────────────────────────────

const NASTY: readonly string[] = [
  "'", '"', '"""', "$", "#", "[", "]", "(", ")", "{", "}", ",",
  "\\", "\\u", "\\q", "\u0000", "\n", ";", "|",
  "if", "for", "fn", "return", "try", "catch", "else", "elif", "in", "while",
  "x = ", "1..", "==", "!=", "<=", ">=", "+",
  "git ", "echo ", "--", "*.ts", "/usr/bin/env", "./", "a b",
  "f(", "merge:", "depth:", "true", "null", "42", '"s"',
];

function genAdversarial(rng: Rng, pieces: number): string {
  let s = "";
  for (let i = 0; i < pieces; i++) s += rng.pick(NASTY);
  return s;
}

// ── generator 4: grammar-shaped near-valid programs ────────────────────────

function genExpr(rng: Rng, depth: number): string {
  if (depth <= 0) return rng.pick(["x", "1", '"s"', "f", "true", "null", "v.k", "v[0]", "1..9"]);
  switch (rng.int(6)) {
    case 0: return `${genExpr(rng, depth - 1)} + ${genExpr(rng, depth - 1)}`;
    case 1: return `${genExpr(rng, depth - 1)} < ${genExpr(rng, depth - 1)}`;
    case 2: return `f(${genExpr(rng, depth - 1)})`;
    case 3: return `(${genExpr(rng, depth - 1)})`;
    case 4: return `[${genExpr(rng, depth - 1)}]`;
    default: return `${genExpr(rng, depth - 1)}..${genExpr(rng, depth - 1)}`;
  }
}

function genStmt(rng: Rng, depth: number): string {
  if (depth <= 0) return rng.pick(["x", "git status", "return", "break", "continue", "f(1)"]);
  switch (rng.int(7)) {
    case 0: return `fn g${rng.int(1000)}(a, b) { ${genStmt(rng, depth - 1)} }`;
    case 1: return `if ${genExpr(rng, depth - 1)} { ${genStmt(rng, depth - 1)} }`;
    case 2: return `for i in 1..${rng.int(20)} { ${genStmt(rng, depth - 1)} }`;
    case 3: return `while ${genExpr(rng, depth - 1)} { ${genStmt(rng, depth - 1)} }`;
    case 4: return `try { ${genStmt(rng, depth - 1)} } catch e { ${genStmt(rng, depth - 1)} }`;
    case 5: return `r = ${genExpr(rng, depth - 1)} | ${genStmt(rng, depth - 1)}`;
    default: return genExpr(rng, depth - 1);
  }
}

function genProgram(rng: Rng): string {
  const n = 1 + rng.int(4);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(genStmt(rng, 1 + rng.int(3)));
  return parts.join(rng.bool() ? "\n" : "; ");
}

// ── the suites ─────────────────────────────────────────────────────────────

const SEEDS = [1, 2, 3, 17, 2026] as const;
const ITERATIONS = 200;

describe("fuzz: random character soup never panics the lexer/parser", () => {
  it("soup inputs only ever yield a Program or a SauceParseError", () => {
    for (const seed of SEEDS) {
      const rng = makeRng(seed);
      for (let i = 0; i < ITERATIONS; i++) {
        assertNoPanic(genSoup(rng, 1 + rng.int(60)));
      }
    }
  });
});

describe("fuzz: random code units (surrogates, controls) never panic", () => {
  it("unit-soup inputs only ever yield a Program or a SauceParseError", () => {
    for (const seed of SEEDS) {
      const rng = makeRng(seed + 1000);
      for (let i = 0; i < ITERATIONS; i++) {
        assertNoPanic(genRandomUnits(rng, 1 + rng.int(60)));
      }
    }
  });
});

describe("fuzz: adversarial fragments never panic", () => {
  it("fragment soup only ever yields a Program or a SauceParseError", () => {
    for (const seed of SEEDS) {
      const rng = makeRng(seed + 2000);
      for (let i = 0; i < ITERATIONS; i++) {
        assertNoPanic(genAdversarial(rng, 1 + rng.int(20)));
      }
    }
  });

  it("the house adversarial chunk split reassembles to the same parse", () => {
    // randomChunks(rng, s, k, "adversarial") cuts at off-by-one boundaries;
    // the parts must reassemble to s exactly, and parsing the reassembly must
    // behave identically to parsing s (the parser is chunk-boundary agnostic
    // and deterministic).
    for (const seed of SEEDS) {
      const rng = makeRng(seed + 3000);
      for (let i = 0; i < ITERATIONS; i++) {
        const s = genAdversarial(rng, 1 + rng.int(15));
        const chunks = randomChunks(rng, s, 1 + rng.int(6), "adversarial");
        expect(chunks.join("")).toBe(s);
        const threwOriginal = assertNoPanic(s);
        const threwReassembled = assertNoPanic(chunks.join(""));
        expect(threwReassembled).toBe(threwOriginal);
      }
    }
  });
});

describe("fuzz: grammar-shaped programs never panic", () => {
  it("near-valid programs only ever yield a Program or a SauceParseError", () => {
    for (const seed of SEEDS) {
      const rng = makeRng(seed + 4000);
      for (let i = 0; i < ITERATIONS; i++) {
        assertNoPanic(genProgram(rng));
      }
    }
  });
});

describe("depth caps: deep nesting errors, never overflows the JS stack", () => {
  // One pin per recursion site. Each must throw SauceParseError ("nesting
  // deeper than ..."), not a RangeError from a blown stack.
  const deep: Array<[string, string]> = [
    ["groups", "(".repeat(2000) + ")".repeat(2000)],
    ["lists", "[".repeat(2000) + "]".repeat(2000)],
    ["calls", "f(".repeat(2000) + "x" + ")".repeat(2000)],
    ["binds", "x = ".repeat(2000) + "1"],
    ["blocks", "if x { ".repeat(2000) + "}".repeat(2000)],
  ];
  for (const [name, src] of deep) {
    it(`caps deep ${name}`, () => {
      let caught: unknown;
      try {
        parse(src);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SauceParseError);
      expect((caught as SauceParseError).message).toMatch(/nesting deeper/);
    });
  }
});