// sauce P1: evaluator unit tests -- every construct of DESIGN 2.5 (control
// flow, functions, errors), the 2.2 value model, the 2.3 pipeline seams and
// the 2.6 sugar dispatch, exercised through the REAL parser (source in,
// RunResult out). Term-position note (P0 rule 2.6.1 + C1): a term-start bare
// word is a command call, and a command call whose head names a VISIBLE
// variable reads that variable instead (C1, pinned below) -- so `x`,
// `x + y` and `r.exit_code` are expressions once x and r are bound, while an
// unbound head stays a command. Strings, true/false/null and any other bare
// word at TERM START are still cmdcalls.

import { describe, expect, it } from "bun:test";

import { parse } from "@experimental/sauce/parser.ts";
import {
  run,
  type BuiltinDef,
  type RunResult,
} from "@experimental/sauce/evaluator.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { isList, SauceBytes } from "@experimental/sauce/value.ts";
import type { SauceLimits } from "@experimental/sauce/limits.ts";

// ── harness ─────────────────────────────────────────────────────────────────

const DEFAULT_COMMANDS: Record<string, BuiltinDef> = {
  id: { call: (args) => args[0] ?? null },
  echo: { call: (args) => args.join(" ") },
  mkrec: { call: () => new Map<string, SauceValue>([["a", 1], ["b", 2]]) },
  mklist: { call: () => [10, 20, 30] as SauceValue[] },
  mkbytes: { call: () => new SauceBytes(new Uint8Array([0x68, 0x69])) }, // "hi"
  mktext: { call: () => "alpha\nbeta\n" },
  mklines: { call: () => ["x", "y"] as SauceValue[] },
  upper: { input: "lines", call: (_a, _k, ctx) => (ctx.stream as string[]).map((l) => l.toUpperCase()) },
  joinl: { input: "lines", call: (_a, _k, ctx) => (ctx.stream as string[]).join("|") },
  first: { input: "lines", call: (_a, _k, ctx) => (ctx.stream as string[])[0] ?? null },
  showtext: { input: "text", call: (_a, _k, ctx) => ctx.stream },
};

function R(
  src: string,
  commands: Record<string, BuiltinDef> = DEFAULT_COMMANDS,
  limits?: Partial<SauceLimits>,
  deadlineMs?: number,
): RunResult {
  return run(parse(src), { commands, limits, deadlineMs });
}

/** Records for assertion: Map -> plain object (insertion order kept). */
function plain(v: SauceValue): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [k, plain(val)]));
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof SauceBytes) return [...v.data];
  return v;
}

/** The external-program door, recording every argv it is asked to run. C1's
 *  collision rule is a claim about THIS door: a bound name must keep the
 *  spawn from happening at all. */
function withDoor(src: string, seen: string[][]): RunResult {
  const door = (argv: readonly string[]): SauceValue => {
    seen.push([...argv]);
    return new Map<string, SauceValue>([
      ["exit_code", 0],
      ["stdout", "out\n"],
      ["stderr", ""],
    ]);
  };
  return run(parse(src), {
    commands: {
      ...DEFAULT_COMMANDS,
      // The explicit door, so a test can show a shadowed name is still
      // reachable through exec([...]).
      exec: {
        call: (args) => {
          const first = args[0];
          const list = first !== undefined && isList(first) ? first : args;
          return door(list.map((w) => String(w)));
        },
      },
    },
    external: (argv) => door(argv),
  });
}

// ── 2.2 values ──────────────────────────────────────────────────────────────

describe("values (2.2)", () => {
  it("the seven value kinds round-trip", () => {
    expect(plain(R(`x = id(null)`).value)).toBe(null);
    expect(plain(R(`x = id(true)`).value)).toBe(true);
    expect(plain(R(`x = 1 + 2`).value)).toBe(3);
    expect(plain(R(`x = id("str")`).value)).toBe("str");
    expect(plain(R(`x = id(mkbytes())`).value)).toEqual([0x68, 0x69]);
    expect(plain(R(`x = id(mklist())`).value)).toEqual([10, 20, 30]);
    expect(plain(R(`x = id(mkrec())`).value)).toEqual({ a: 1, b: 2 });
  });

  it("+ adds numbers and concatenates strings, nothing else (2.2)", () => {
    expect(plain(R(`x = 1 + 2`).value)).toBe(3);
    expect(plain(R(`x = id("a" + "b")`).value)).toBe("ab");
    const mixed = R(`x = id(1 + "a")`);
    expect(mixed.ok).toBe(false);
    expect(mixed.error?.kind).toBe("type_error");
    const listPlus = R(`x = id(mklist() + mklist())`);
    expect(listPlus.ok).toBe(false);
    expect(listPlus.error?.kind).toBe("type_error");
    const bytesPlus = R(`x = id(mkbytes() + mkbytes())`);
    expect(bytesPlus.ok).toBe(false);
    expect(bytesPlus.error?.kind).toBe("type_error");
  });

  it("truthiness: only false and null are falsy (2.5)", () => {
    // 0, "" and [] are true; false and null are false.
    expect(plain(R(`if 0 { id("t") }`).value)).toBe("t");
    expect(plain(R(`if "" { id("t") }`).value)).toBe("t");
    expect(plain(R(`if mklist() { id("t") }`).value)).toBe("t");
    expect(plain(R(`if false { id("t") }`).value)).toBe(null);
    expect(plain(R(`if null { id("t") }`).value)).toBe(null);
  });

  it("== / != are structural; ordering is numbers and strings only", () => {
    expect(plain(R(`x = mklist() == mklist()`).value)).toBe(true);
    expect(plain(R(`x = mkrec() != mkrec()`).value)).toBe(false);
    expect(plain(R(`x = id("ab") < "bb"`).value)).toBe(true);
    expect(plain(R(`x = 1 < 2`).value)).toBe(true);
    const mixed = R(`x = mklist() < 1`);
    expect(mixed.ok).toBe(false);
    expect(mixed.error?.kind).toBe("type_error");
  });

  it("records index by string key, missing key is an index_error", () => {
    expect(plain(R(`x = id(mkrec()["b"])`).value)).toBe(2);
    const missing = R(`x = id(mkrec()["z"])`);
    expect(missing.ok).toBe(false);
    expect(missing.error?.kind).toBe("index_error");
    expect(missing.error?.hint).toBeTruthy();
  });

  it("lists index by integer; out of range and negative are index_error", () => {
    expect(plain(R(`x = id(mklist()[1])`).value)).toBe(20);
    expect(R(`x = id(mklist()[3])`).error?.kind).toBe("index_error");
    expect(R(`x = id(mklist()[-1])`).error?.kind).toBe("index_error");
    expect(R(`x = id(mklist()["a"])`).error?.kind).toBe("type_error");
  });

  it("slices list and string; bounds clamp, negatives error", () => {
    expect(plain(R(`x = id(mklist()[0:2])`).value)).toEqual([10, 20]);
    expect(plain(R(`x = id(mklist()[1:99])`).value)).toEqual([20, 30]);
    expect(plain(R(`x = id(mklist()[2:1])`).value)).toEqual([]);
    expect(R(`x = id(mklist()[-1:2])`).error?.kind).toBe("index_error");
    expect(plain(R(`x = id("abcdef"[1:3])`).value)).toBe("bc");
    expect(R(`x = id(mkrec()[0:1])`).error?.kind).toBe("type_error");
  });

  it("strings are not indexable (no single-char strings, 2.2)", () => {
    const res = R(`x = id("ab"[0])`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
  });

  it("member access is record-only", () => {
    const res = R(`x = id(mklist().k)`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
  });
});

// ── 2.5 control flow ────────────────────────────────────────────────────────

describe("control flow (2.5)", () => {
  it("if / elif / else picks the first true clause", () => {
    // P0's frozen dispatch: elif/else must hug the closing '}' (the golden
    // tests pin `if a { x } elif b { y } else { z }`; a newline between
    // '}' and 'elif' ends the chain at statement level).
    const src = `x = id(0)
if false { x = id("one") } elif 1 < 2 { x = id("two") } elif 2 < 1 { x = id("three") } else { x = id("four") }
`;
    expect(plain(R(src).value)).toBe("two");
    const src2 = src.replace("elif 1 < 2", "elif false").replace("elif 2 < 1", "elif false");
    expect(plain(R(src2).value)).toBe("four");
  });

  it("for iterates list elements and record keys", () => {
    expect(plain(R(`t = 0\nfor v in mklist() { t = 0 + t + v }\nid(t)`).value)).toBe(60);
    // records iterate keys (P1 decision, p1-report.md)
    expect(plain(R(`t = id("")\nfor k in mkrec() { t = id(t + k + ",") }\nid(t)`).value)).toBe("a,b,");
    expect(plain(R(`n = id(0)\nfor v in mklist() { n = 1 + n }\nid(n)`).value)).toBe(3);
  });

  it("for over a non-iterable is a type_error", () => {
    for (const src of [
      `for v in 1 { x = id(0) }`,
      `for v in "ab" { x = id(0) }`,
      `for v in null { x = id(0) }`,
    ]) {
      const res = R(src);
      expect(res.ok).toBe(false);
      expect(res.error?.kind).toBe("type_error");
      expect(res.error?.hint).toBeTruthy();
    }
  });

  it("while runs until the condition is falsy; break and continue work", () => {
    expect(plain(R(`i = 0\nwhile i < 5 { i = 1 + i }\nid(i)`).value)).toBe(5);
    // break
    expect(plain(R(`i = 0\nwhile true { i = 1 + i\nif i > 3 { break } }\nid(i)`).value)).toBe(4);
    // continue
    expect(
      plain(R(`i = 0\nt = 0\nwhile i < 6 { i = 1 + i\nif i < 3 { continue }\nt = 0 + t + i }\nid(t)`).value),
    ).toBe(3 + 4 + 5 + 6);
  });

  it("break / continue outside a loop are control_errors, not crashes", () => {
    for (const src of [`break`, `continue`, `fn f() { break }\nf()`]) {
      const res = R(src);
      expect(res.ok).toBe(false);
      expect(res.error?.kind).toBe("control_error");
      expect(res.error?.hint).toBeTruthy();
    }
  });

  it("fn defines, calls by name, captures lexically, and recurses", () => {
    // A terminating recursion (the grammar has no subtraction, so the
    // recursion ascends with +; the frame-cap tests carry the deep cases).
    const src = `
fn down(n) {
  if n > 5 { return 0 }
  return 1 + down(n + 1)
}
x = down(0)
`;
    expect(plain(R(src).value)).toBe(6);
    // lexical capture: a fn sees the scope it was defined in
    const src2 = `
fn mk() { return id("inner") }
fn call() { return mk() }
x = call()
`;
    expect(plain(R(src2).value)).toBe("inner");
    // a fn defined in an untaken branch is never defined (not hoisted)
    const src3 = `
if false { fn ghost() { return 1 } }
x = ghost()
`;
    expect(R(src3).error?.kind).toBe("name_error");
  });

  it("arity and kwargs are enforced on user fns", () => {
    expect(R(`fn f(a, b) { return a }\nf(1)`).error?.kind).toBe("type_error");
    expect(R(`fn f(a) { return a }\nf(1, 2)`).error?.kind).toBe("type_error");
    expect(R(`fn f(a) { return a }\nf(a: 1)`).error?.kind).toBe("type_error");
  });

  it("user fns shadow same-named commands for calls; cmdcalls never see fns", () => {
    const src = `
fn id(v) { return "fn" }
x = id("arg")
`;
    expect(plain(R(src).value)).toBe("fn");
    // `echo a b` is a cmdcall: the command table answers, the fn does not.
    const src2 = `
fn echo(a) { return "fn-echo" }
x = echo a b
`;
    expect(plain(R(src2).value)).toBe("a b");
  });

  it("return yields the value; bare return is null; return outside fn errors", () => {
    expect(plain(R(`fn f() { return 42 }\nf()`).value)).toBe(42);
    expect(plain(R(`fn f() { return }\nf()`).value)).toBe(null);
    const res = R(`return 1`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("control_error");
  });

  it("the program result is the last statement's value", () => {
    // C1: a term-start bare word whose head names a visible variable IS that
    // variable, so `x + y` is arithmetic at term position.
    expect(plain(R(`x = 1\ny = 2\nx + y`).value)).toBe(3);
    expect(plain(R(`x = 1\ny = 2\nid(x + y)`).value)).toBe(3);
    expect(plain(R(``).value)).toBe(null);
  });
});

// ── 2.5 errors ──────────────────────────────────────────────────────────────

describe("errors (2.5)", () => {
  it("catch binds the error as a { kind, message, hint } record", () => {
    const src = `
try { bad = unknownfn(1) } catch e { id(e) }
`;
    const res = R(src);
    expect(res.ok).toBe(true);
    const rec = res.value as Map<string, SauceValue>;
    expect(rec.get("kind")).toBe("name_error");
    expect(String(rec.get("message"))).toContain("unknownfn");
    expect(rec.get("hint")).toBeTruthy();
  });

  it("try without catch propagates; the catch binding dies with the block", () => {
    expect(R(`try { bad = unknownfn(1) }`).error?.kind).toBe("name_error");
    const res = R(`try { bad = unknownfn(1) } catch e { y = id(e["kind"]) }\nz = id(e)`);
    expect(res.error?.kind).toBe("name_error"); // `e` died with the catch block
  });

  it("every interpreter-minted error carries a hint", () => {
    const cases = [
      `x = 1 + "a"`,
      `x = unknownvar`,
      `x = id(mklist()[99])`,
      `x = id(mkrec()["nope"])`,
      `for v in 1 { x = id(0) }`,
      `return 1`,
      `break`,
      `nosuchcommand arg`,
      `fn f(a) { return a }\nf(1, 2)`,
      `x = 1 < mklist()`,
      `x = id(mklist()[0:1]) `,
    ];
    for (const src of cases) {
      const res = R(src);
      // the last case is valid (a slice); every other case must error
      if (src.endsWith("[0:1]) ")) {
        expect(res.ok, src).toBe(true);
        continue;
      }
      expect(res.ok, src).toBe(false);
      expect(res.error?.hint, src).toBeTruthy();
    }
  });
});

// ── 2.3 pipelines and seams ─────────────────────────────────────────────────

describe("pipelines and seams (2.3, 2.6.7)", () => {
  it("a lines-consuming stage receives the converted stream", () => {
    expect(plain(R(`mktext | upper`).value)).toEqual(["ALPHA", "BETA"]);
    expect(plain(R(`mktext | upper | joinl`).value)).toBe("ALPHA|BETA");
    expect(plain(R(`mklines | first`).value)).toBe("x");
  });

  it("bytes convert to text and lines with U+FFFD replacement", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...DEFAULT_COMMANDS,
      // "hi", invalid 0xff byte, newline, "!"
      badbytes: { call: () => new SauceBytes(new Uint8Array([0x68, 0x69, 0xff, 0x0a, 0x21])) },
    };
    expect(plain(R(`badbytes | showtext`, cmds).value)).toBe("hi\uFFFd\n!");
    expect(plain(R(`badbytes | upper`, cmds).value)).toEqual(["HI\uFFFd", "!"]);
  });

  it("records do not convert at seams (only the four documented conversions)", () => {
    const res = R(`mkrec | upper`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("cannot pipe");
  });

  it("a scalar record with a string stdout field carries stdout (2.6.7 rule 7)", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...DEFAULT_COMMANDS,
      fakeexec: {
        call: () =>
          new Map<string, SauceValue>([
            ["exit_code", 0],
            ["stdout", "one\ntwo\n"],
            ["stderr", ""],
          ]),
      },
    };
    expect(plain(R(`fakeexec | upper`, cmds).value)).toEqual(["ONE", "TWO"]);
  });

  it("a stage that declares no input refuses the carried stream; an expression stage after | errors", () => {
    // Flight-3 defect 1: "ignores the carried value" was the silent wrong
    // answer -- the pipe dropped and the call ran as if there were no pipe.
    // A stage that cannot consume the stream now refuses, naming the rule.
    const res = R(`mklines | id("z")`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("no stage form");
    const expr = R(`mklines | 1 + 2`);
    expect(expr.ok).toBe(false);
    expect(expr.error?.kind).toBe("type_error");
  });

  it("a group stage threads the carried stream into its inner pipeline", () => {
    expect(plain(R(`mktext | (upper | joinl)`).value)).toBe("ALPHA|BETA");
  });

  it("a stage called without a stream takes the stream as its first argument", () => {
    // The leniency rule: wherever the meaning parses, both forms work (the
    // old strict "two forms are NOT interchangeable" rule is relaxed). The
    // harness stages here are zero-parameter (callParams absent = 0), so
    // upper(xs) shifts the stream in -- the old type_error is gone BY DESIGN.
    // The misparse guards (an arity that does not parse: tail("80"),
    // sub("a", "b")) still refuse, teaching both forms -- pinned in
    // sauce-flex.test.ts against the real stages.
    expect(plain(R(`x = upper("no stream")`).value)).toEqual(["NO STREAM"]);
    expect(plain(R(`x = upper(mklines())`).value)).toEqual(["X", "Y"]);
    expect(plain(R(`x = joinl(mklines())`).value)).toBe("x|y");
    expect(plain(R(`x = first(mklines())`).value)).toBe("x");
  });

  it("bindings take the pipeline result and flow it on (2.6.7)", () => {
    expect(plain(R(`r = mklines | upper\nid(r)`).value)).toEqual(["X", "Y"]);
  });
});

// ── flight-3 defect 1: a pipeline stage that cannot consume the carried
// stream REFUSES. The old behavior ran such a stage detached -- the carried
// stream dropped, the program spawned with empty stdin -- and answered with
// a silent wrong answer (the flight's `find ... | xargs wc -l | sort -rn |
// head -20` ran as independent invocations and returned []).

describe("flight-3 defect 1: stages that cannot consume the stream refuse", () => {
  it("an external program after '|' refuses, naming the restructure, and never spawns", () => {
    const seen: string[][] = [];
    const res = withDoor(`mktext | wc -l`, seen);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("not a pipeline stage");
    expect(String(res.error?.hint)).toContain(";");
    expect(String(res.error?.hint)).toContain("stage form");
    expect(seen).toEqual([]); // the stage refused BEFORE any spawn
  });

  it("a builtin with no declared stage form refuses after '|'", () => {
    const res = R(`mktext | id`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("no stage form");
  });

  it("a call-form stage with no declared input refuses after '|'", () => {
    const res = R(`mktext | id("z")`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("no stage form");
  });

  it("a binding mid-pipeline refuses (it cannot consume the stream)", () => {
    const res = R(`mktext | y = 5`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("binding is not a pipeline stage");
  });

  it("an external program as the FIRST stage still runs; its stdout flows to a declared stage", () => {
    const seen: string[][] = [];
    const res = withDoor(`git status --short | upper`, seen);
    expect(res.ok).toBe(true);
    expect(plain(res.value)).toEqual(["OUT"]); // the record's stdout is the stream (2.6.7)
    expect(seen).toEqual([["git", "status", "--short"]]);
  });

  it("a valid declared-stage pipeline still works", () => {
    expect(plain(R(`mktext | upper | joinl`).value)).toBe("ALPHA|BETA");
  });

  it("a bound-record sequence still works: bind, then read the record", () => {
    const seen: string[][] = [];
    const res = withDoor(`r = git status --short\nr.stdout | upper`, seen);
    expect(res.ok).toBe(true);
    expect(plain(res.value)).toEqual(["OUT"]);
    expect(seen).toEqual([["git", "status", "--short"]]);
  });
});

// ── 2.6 sugar dispatch ──────────────────────────────────────────────────────

describe("sugar dispatch (2.6)", () => {
  it("each remaining lexeme is exactly one argv element, quotes stripped", () => {
    expect(plain(R(`echo "hi" there 'two words'`).value)).toBe("hi there two words");
    // no word-splitting: a glob char is literal (rule 2.6.3)
    expect(plain(R(`echo *.ts`).value)).toBe("*.ts");
    // `=` is a word character mid-command
    expect(plain(R(`echo a=b`).value)).toBe("a=b");
  });

  it("argv[0] resolves against the command table; unknown commands error cleanly", () => {
    const res = R(`nosuchcommand arg`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("name_error");
    expect(String(res.error?.message)).toContain("nosuchcommand");
  });

  it("a cmdcall result is the term's value (2.6.7)", () => {
    expect(plain(R(`x = echo a b\nid(x)`).value)).toBe("a b");
  });
});

// ── C1: a command word that names a variable ────────────────────────────────
//
// The rule, as implemented: a single-word command call whose word names a
// visible variable resolves to that variable's value; a multi-word command
// call whose head names a visible variable evaluates its argv rejoined with
// single spaces (in the ORIGINAL source form, so a quoted word stays a
// string) as an expression; anything else behaves as before, so an UNBOUND
// head is still a program. A bound name therefore shadows a same-named
// command or program -- the exec op is how a program is reached.

describe("C1: a command word that names a variable", () => {
  it("a bare word reads the variable", () => {
    expect(plain(R(`x = 42\nx`).value)).toBe(42);
    expect(plain(R(`x = id("s")\nx`).value)).toBe("s");
    expect(plain(R(`x = mklist()\nx`).value)).toEqual([10, 20, 30]);
  });

  it("a dotted head reads the record's field at term position", () => {
    expect(plain(R(`r = mkrec()\nr.a`).value)).toBe(1);
    expect(plain(R(`r = mkrec()\nr.b + 1`).value)).toBe(3);
    // A missing key is the same index_error an expression-position read mints.
    const missing = R(`r = mkrec()\nr.exit_code`);
    expect(missing.ok).toBe(false);
    expect(missing.error?.kind).toBe("index_error");
  });

  it("arithmetic at term position is arithmetic, not a program", () => {
    expect(plain(R(`x = 1\ny = 2\nx + y`).value)).toBe(3);
    expect(plain(R(`x = id("a")\nx + "b"`).value)).toBe("ab");
    // An unbound head is still a program: nothing here reads as arithmetic.
    const unbound = R(`q + 1`);
    expect(unbound.ok).toBe(false);
    expect(unbound.error?.kind).toBe("name_error");
  });

  it("the accumulator needs no literal-first workaround any more", () => {
    // The old shape (`0 + t + v`) exists only so the RHS does not START with
    // a bare word; `t = t + v` is reachable now, and both mean the same.
    expect(plain(R(`t = 0\nfor v in mklist() { t = 0 + t + v }\nid(t)`).value)).toBe(60);
    expect(plain(R(`t = 0\nfor v in mklist() { t = t + v }\nid(t)`).value)).toBe(60);
    expect(plain(R(`n = 0\nn = n + 1\nn`).value)).toBe(1);
    expect(plain(R(`i = 0\nwhile i < 5 { i = i + 1 }\nid(i)`).value)).toBe(5);
  });

  it("the rejoin keeps the source's quoting: a quoted word stays a string", () => {
    // argv is ["x", "+", "5"] either way; only the SOURCE form tells `x + 5`
    // from `x + "5"`, and the rejoin carries it.
    expect(plain(R(`x = id(1)\nx + 5`).value)).toBe(6);
    // Same argv (["x", "+", "5"]); the source's quotes are what keep the
    // right operand a string, and + refuses number + string.
    const quoted = R(`x = id(1)\nx + "5"`);
    expect(quoted.ok).toBe(false);
    expect(quoted.error?.kind).toBe("type_error");
  });

  it("an unbound head stays a command call (rule 2.6.7 survives)", () => {
    const seen: string[][] = [];
    const res = withDoor(`r = bun test\nr.exit_code`, seen);
    expect(res.ok).toBe(true);
    expect(plain(res.value)).toBe(0);
    expect(seen).toEqual([["bun", "test"]]);
  });

  it("a bound name shadows a same-named program; exec is how it is reached", () => {
    const seen: string[][] = [];
    const shadowed = withDoor(`ls = 7\nls`, seen);
    expect(plain(shadowed.value)).toBe(7);
    expect(seen).toEqual([]); // the program never ran
    const viaDoor = withDoor(`ls = 7\nexec(["ls"])`, seen);
    expect(viaDoor.ok).toBe(true);
    expect(seen).toEqual([["ls"]]);
  });

  it("a quoted head is data, never a name", () => {
    const seen: string[][] = [];
    const res = withDoor(`x = 7\n"x" --flag`, seen);
    expect(res.ok).toBe(true);
    expect(seen).toEqual([["x", "--flag"]]);
  });

  it("a bound head with words that are not an expression refuses, naming the rule", () => {
    const seen: string[][] = [];
    const res = withDoor(`ls = 7\nls --all`, seen);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("ls");
    expect(String(res.error?.hint)).toContain("exec");
    expect(seen).toEqual([]);
  });

  it("a variable read is not a pipeline stage: the stream is refused, not dropped", () => {
    const res = R(`x = mklist()\nmklines | x`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    expect(String(res.error?.message)).toContain("pipeline stage");
  });
});

// ── ranges ──────────────────────────────────────────────────────────────────

describe("ranges", () => {
  it("a..b is an inclusive integer list; reversed is empty", () => {
    expect(plain(R(`x = 1..5`).value)).toEqual([1, 2, 3, 4, 5]);
    expect(plain(R(`x = 3..3`).value)).toEqual([3]);
    expect(plain(R(`x = 5..1`).value)).toEqual([]);
    expect(plain(R(`x = -2..1`).value)).toEqual([-2, -1, 0, 1]);
  });

  it("non-integer bounds are a type_error", () => {
    const res = R(`x = 1.5..3`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
  });
});

// ── scoping ─────────────────────────────────────────────────────────────────

describe("scoping (2.5: lexical capture only)", () => {
  it("blocks scope; assignment updates the nearest existing binding", () => {
    // total is visible outside the loop: assignment updates the binding,
    // it does not rebind a loop-local (the accumulator pattern must work).
    expect(plain(R(`t = 0\nfor i in 1..4 { t = 0 + t + i }\nid(t)`).value)).toBe(10);
    // a name not yet visible is block-local
    expect(R(`if true { fresh = 1 }\nx = id(fresh)`).error?.kind).toBe("name_error");
  });

  it("loop variables are fresh per iteration (closure capture)", () => {
    // each iteration may define a fn capturing THAT iteration's variable;
    // the loop must simply run clean under the budget
    const src = `
mk = id(0)
for i in 1..3 {
  fn get() { return i }
  mk = id(mk + 0)
}
`;
    expect(R(src).ok).toBe(true);
  });

  it("fns capture their defining environment, not the call site", () => {
    const src = `
fn outer() {
  secret = id("s")
  fn inner() { return secret }
  return inner()
}
x = outer()
`;
    expect(plain(R(src).value)).toBe("s");
  });

  it("unknown variables error cleanly", () => {
    const res = R(`x = id(nope)`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("name_error");
  });
});

// ── kwargs ──────────────────────────────────────────────────────────────────

describe("keyword arguments", () => {
  it("commands receive kwargs as a Map", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...DEFAULT_COMMANDS,
      kw: { call: (_a, kwargs) => kwargs.get("depth") ?? null },
    };
    expect(plain(R(`x = kw(depth: 3)`, cmds).value)).toBe(3);
  });

  it("duplicate kwargs: the last wins (documented)", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...DEFAULT_COMMANDS,
      kw: { call: (_a, kwargs) => kwargs.get("d") ?? null },
    };
    expect(plain(R(`x = kw(d: 1, d: 2)`, cmds).value)).toBe(2);
  });
});

// ── run() contract ──────────────────────────────────────────────────────────

describe("run() contract", () => {
  it("program-level errors come back as results, never throws", () => {
    const res = R(`x = 1\ny = id(nope)`);
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(res.steps).toBeGreaterThan(0);
  });

  it("a host command throwing a foreign error propagates (bug contract, P0 parity)", () => {
    const cmds: Record<string, BuiltinDef> = {
      boom: { call: () => { throw new TypeError("host bug"); } },
    };
    expect(() => R(`boom()`, cmds)).toThrow(TypeError);
  });

  it("steps are reported and bounded by the budget", () => {
    const res = R(`while true { x = 0 + 1 }`, DEFAULT_COMMANDS, { maxSteps: 1234 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("step_limit");
    expect(res.steps).toBeLessThanOrEqual(1234);
  });
});