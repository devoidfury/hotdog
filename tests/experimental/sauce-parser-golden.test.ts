// sauce P0 golden parse trees: every construct of DESIGN 2.1-2.6 plus the
// worked examples of 2.7 and representative 6.3 rows. The tree shape is the
// contract the P1 evaluator builds on, so each construct is pinned -- by
// structural assertions (toMatchObject) and, for the worked examples, by a
// full pos-stripped deep-equal golden tree.
//
// The doc's 2.7/6.3 examples are written in an application style
// (`json (read X)`, `grep "PAT" (glob X)`, `exec [...]`) that conflicts with
// the doc's own strict parse rules: rule 2.6.1 makes any bare-word-first
// statement a cmdcall, and rule 2.6.4 makes an unquoted `(` syntax, so a
// parenthesized group can never follow sugar words, and a call argument can
// never be sugar. The strict rules (2.6.1-2.6.7) are the contract ("all
// checkable, all pinned by tests"); the examples are normalized to the
// canonical call form and each normalization is documented in p0-report.md.
//
// Normalizations used here:
//   #1  `grep "PAT" (glob "X") | head N`  ->  grep("PAT", glob("X")) | head(N)
//   #4  `exec ["git", ...]`               ->  exec(["git", ...])
//   #6  `(json (read "F"))["k"]`          ->  (json((read "F")))["k"]
//       (the single `(` after json is the CALL paren, so the group argument
//        needs its own explicit parens)
// #2, #3, #5 parse exactly as written (pure sugar pipelines).

import { describe, expect, it } from "bun:test";

import { SauceParseError } from "@experimental/sauce/ast.ts";
import { parse } from "@experimental/sauce/parser.ts";

/** Recursively drop `pos` fields so golden trees are position-independent. */
function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === "pos") continue;
      out[k] = strip(val);
    }
    return out;
  }
  return v;
}

function golden(src: string): unknown {
  return strip(parse(src));
}

function expectParseError(src: string, match?: RegExp) {
  try {
    parse(src);
  } catch (e) {
    expect(e).toBeInstanceOf(SauceParseError);
    if (match) {
      const err = e as SauceParseError;
      expect(`${err.message} ${err.info.hint ?? ""}`).toMatch(match);
    }
    return;
  }
  throw new Error(`expected a SauceParseError for: ${JSON.stringify(src)}`);
}

// Shorthands that dig into the parsed tree with type-safe casts. A
// non-keyword statement is a Pipeline wrapping its term; a keyword statement
// (fn/if/for/...) stands directly. `stmt` returns the statement, `term`
// returns its first term (unwrapping the Pipeline when present).
type Rec = Record<string, unknown>;

function stmt(src: string, i = 0): Rec {
  const s = parse(src).statements[i];
  if (!s) throw new Error(`expected a statement at index ${i} in: ${JSON.stringify(src)}`);
  return s as unknown as Rec;
}

function term(src: string, i = 0): Rec {
  const s = stmt(src, i);
  const terms = s.terms as unknown[] | undefined;
  if (!terms) return s;
  const t = terms[0];
  if (!t) throw new Error(`expected a term in: ${JSON.stringify(src)}`);
  return t as Rec;
}

/** The first term's first kwarg, for call-shape assertions. */
function kwarg(src: string, i = 0): Rec {
  const t = term(src, i);
  const kwargs = t.kwargs as unknown[] | undefined;
  const k = kwargs?.[0];
  if (!k) throw new Error(`expected a kwarg in: ${JSON.stringify(src)}`);
  return k as Rec;
}

/** All terms of the first (or i-th) statement, for pipeline assertions. */
function terms(src: string, i = 0): Rec[] {
  const s = stmt(src, i);
  const t = s.terms as unknown[] | undefined;
  if (!t) throw new Error(`expected a Pipeline in: ${JSON.stringify(src)}`);
  return t as Rec[];
}

/** A nested object field, cast safely (test-only tree digging). */
function field(o: Rec, key: string): Rec {
  const v = o[key];
  if (!v || typeof v !== "object") throw new Error(`expected object field '${key}' in ${JSON.stringify(o)}`);
  return v as Rec;
}

/** An array field, cast safely. */
function listField(o: Rec, key: string): Rec[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new Error(`expected array field '${key}' in ${JSON.stringify(o)}`);
  return v as Rec[];
}

describe("golden: program shape", () => {
  it("an empty / comment-only / whitespace-only program has no statements", () => {
    expect(golden("")).toEqual({ kind: "program", statements: [] });
    expect(golden("# just a comment")).toEqual({ kind: "program", statements: [] });
    expect(golden("\n\n  \n")).toEqual({ kind: "program", statements: [] });
  });

  it("newlines and semicolons separate statements", () => {
    expect(parse("a; b\nc").statements).toHaveLength(3);
  });
});

describe("golden: 2.7 worked examples", () => {
  it("#1 grep | head -- normalized to explicit calls", () => {
    const src = 'grep("resolveSafe", glob("src/**/*.ts")) | head(20)';
    expect(golden(src)).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "call",
              name: "grep",
              args: [
                { kind: "lit", value: "resolveSafe" },
                { kind: "call", name: "glob", args: [{ kind: "lit", value: "src/**/*.ts" }], kwargs: [] },
              ],
              kwargs: [],
            },
            { kind: "call", name: "head", args: [{ kind: "lit", value: 20 }], kwargs: [] },
          ],
        },
      ],
    });
  });

  it("#1b the same intent with a group-wrapped sugar glob and sugar head", () => {
    // grep's 2nd argument is a group whose pipeline is the sugar cmdcall;
    // `head 20` stays a bare-word cmdcall. Both are legal term forms.
    const src = 'grep("resolveSafe", (glob "src/**/*.ts")) | head 20';
    const ts = terms(src);
    const grepCall = ts[0]!;
    expect(grepCall.kind).toBe("call");
    expect(listField(grepCall, "args")[1]).toMatchObject({ kind: "group" });
    expect(ts[1]).toMatchObject({ kind: "cmdcall", argv: ["head", "20"], rejoin: "head 20" });
  });

  it("#2 read_lines | slice -- parses as written (two sugar cmdcalls)", () => {
    expect(golden('read_lines "README.md" | slice 1..120')).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            { kind: "cmdcall", argv: ["read_lines", "README.md"], rejoin: 'read_lines "README.md"' },
            { kind: "cmdcall", argv: ["slice", "1..120"], rejoin: "slice 1..120" },
          ],
        },
      ],
    });
  });

  it("#3 bun run test | tail 6 -- parses as written", () => {
    expect(golden("bun run test | tail 6")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            { kind: "cmdcall", argv: ["bun", "run", "test"], rejoin: "bun run test" },
            { kind: "cmdcall", argv: ["tail", "6"], rejoin: "tail 6" },
          ],
        },
      ],
    });
  });

  it("#4 exec [...] -- normalized to exec([...])", () => {
    const src = 'exec(["git", "status", "--short"])';
    expect(golden(src)).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "call",
              name: "exec",
              args: [{ kind: "list", elements: [
                { kind: "lit", value: "git" },
                { kind: "lit", value: "status" },
                { kind: "lit", value: "--short" },
              ] }],
              kwargs: [],
            },
          ],
        },
      ],
    });
  });

  it("#5 fields | count_by | sort_desc | head 10 -- parses as written", () => {
    const ts = terms('fields " " 1 | count_by | sort_desc | head 10');
    expect(ts).toHaveLength(4);
    expect(ts[0]).toMatchObject({ kind: "cmdcall", argv: ["fields", " ", "1"], rejoin: 'fields " " 1' });
    expect(ts[1]).toMatchObject({ kind: "cmdcall", argv: ["count_by"], rejoin: "count_by" });
    expect(ts[2]).toMatchObject({ kind: "cmdcall", argv: ["sort_desc"], rejoin: "sort_desc" });
    expect(ts[3]).toMatchObject({ kind: "cmdcall", argv: ["head", "10"], rejoin: "head 10" });
  });

  it("#6 (json (read F))[k] -- normalized to (json((read F)))[k]", () => {
    const src = '(json((read "data.json")))["k"]';
    // The statement is a Pipeline wrapping the index term.
    expect(golden(src)).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "index",
              target: {
                kind: "group",
                pipeline: {
                  kind: "pipeline",
                  terms: [
                    {
                      kind: "call",
                      name: "json",
                      args: [
                        {
                          kind: "group",
                          pipeline: {
                            kind: "pipeline",
                            terms: [{ kind: "cmdcall", argv: ["read", "data.json"], rejoin: 'read "data.json"' }],
                          },
                        },
                      ],
                      kwargs: [],
                    },
                  ],
                },
              },
              index: { kind: "lit", value: "k" },
            },
          ],
        },
      ],
    });
  });
});

describe("golden: 6.3 representative rows", () => {
  it("row 3: cd DIR; git status --short", () => {
    const p = parse("cd DIR; git status --short");
    expect(p.statements).toHaveLength(2);
    // Each non-keyword statement is a Pipeline wrapping its term.
    expect(p.statements[0]).toMatchObject({ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["cd", "DIR"], rejoin: "cd DIR" }] });
    expect(p.statements[1]).toMatchObject({ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["git", "status", "--short"], rejoin: "git status --short" }] });
  });

  it("row 19: glob with a keyword argument (normalized to a call)", () => {
    const src = 'glob("DIR/**/*.G", depth: N)';
    const call = term(src);
    expect(call).toMatchObject({ kind: "call", name: "glob" });
    expect(listField(call, "kwargs")).toHaveLength(1);
    expect(kwarg(src)).toMatchObject({ name: "depth", value: { kind: "var", name: "N" } });
  });

  it("row 20: for i in 1..N { if size(\"F\") > 0 { return } } (normalized)", () => {
    const forStmt = stmt('for i in 1..N { if size("F") > 0 { return } }');
    expect(forStmt.kind).toBe("for");
    expect(forStmt.varName).toBe("i");
    expect(forStmt.iterable).toMatchObject({ kind: "range" });
    const body = field(forStmt, "body");
    expect((body.statements as Rec[])[0]).toMatchObject({ kind: "if" });
  });

  it("2.6.7: binding keeps the exec record; merge is explicit", () => {
    const src = 'r = exec(["bun", "test"], merge: true)';
    const bind = term(src); // unwraps the statement Pipeline -> the bind term
    expect(bind.kind).toBe("bind");
    expect(bind.name).toBe("r");
    const value = field(bind, "value"); // the RHS pipeline
    const callNode = (value.terms as Rec[])[0]!; // its first term: the exec call
    expect(callNode).toMatchObject({ kind: "call", name: "exec" });
    expect((callNode.kwargs as Rec[])[0]).toMatchObject({ name: "merge" });
  });
});

describe("golden: statements 2.1", () => {
  it("fn with and without params", () => {
    // `return` is a keyword statement: it sits directly in the block, not
    // wrapped in a Pipeline (only cmdcall/bind/expression statements are).
    expect(golden("fn add(a, b) { return a + b }")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "fn",
          name: "add",
          params: ["a", "b"],
          body: {
            kind: "block",
            statements: [
              {
                kind: "return",
                value: { kind: "add", left: { kind: "var", name: "a" }, right: { kind: "var", name: "b" } },
              },
            ],
          },
        },
      ],
    });
    expect(golden("fn noop() { }")).toEqual({
      kind: "program",
      statements: [{ kind: "fn", name: "noop", params: [], body: { kind: "block", statements: [] } }],
    });
  });

  it("if / elif / else", () => {
    const ifStmt = stmt("if a { x } elif b { y } else { z }");
    expect(ifStmt.kind).toBe("if");
    expect(ifStmt.clauses).toHaveLength(2);
    expect(ifStmt.elseBody).toMatchObject({ kind: "block" });
    expect(stmt("if a { x }").elseBody).toBeNull();
  });

  it("for / while", () => {
    expect(golden("for x in xs { y }")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "for",
          varName: "x",
          iterable: { kind: "var", name: "xs" },
          body: { kind: "block", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["y"], rejoin: "y" }] }] },
        },
      ],
    });
    expect(stmt("while x < 10 { y }").kind).toBe("while");
  });

  it("try with and without catch", () => {
    expect(golden("try { a } catch e { b }")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "try",
          body: { kind: "block", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["a"], rejoin: "a" }] }] },
          catchName: "e",
          catchBody: { kind: "block", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["b"], rejoin: "b" }] }] },
        },
      ],
    });
    const noCatch = stmt("try { a }");
    expect(noCatch.catchName).toBeNull();
    expect(noCatch.catchBody).toBeNull();
  });

  it("return with and without a value; break; continue", () => {
    expect(stmt("return 1 + 2").kind).toBe("return");
    expect(stmt("return 1 + 2").value).toMatchObject({ kind: "add" });
    expect(stmt("return").value).toBeNull();
    expect(golden("break")).toEqual({ kind: "program", statements: [{ kind: "break" }] });
    expect(golden("continue")).toEqual({ kind: "program", statements: [{ kind: "continue" }] });
  });
});

describe("golden: expressions 2.2-2.3", () => {
  it("literals in expression position: null, bool, number, string, list", () => {
    // Literal words are literals ONLY in expression position (operands, call
    // args, conditions). At TERM START they are bare words -> sugar cmdcalls
    // (rule 2.6.1); pinned in the next test and in the sugar-laws suite.
    expect(term("f(null)")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "lit", value: null }], kwargs: [] });
    expect(term("f(true)")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "lit", value: true }], kwargs: [] });
    expect(term("f(false)")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "lit", value: false }], kwargs: [] });
    expect(term("f(42)")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "lit", value: 42 }], kwargs: [] });
    expect(term('f("s")')).toMatchObject({ kind: "call", name: "f", args: [{ kind: "lit", value: "s" }], kwargs: [] });
    expect(term("f([1, 2])")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "list", elements: [{ kind: "lit", value: 1 }, { kind: "lit", value: 2 }] }], kwargs: [] });
    expect(term("f([])")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "list", elements: [] }], kwargs: [] });
    // number and list literals are terms in their own right:
    expect(golden("42")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "lit", value: 42 }] }] });
    expect(golden("[1, 2]")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "list", elements: [{ kind: "lit", value: 1 }, { kind: "lit", value: 2 }] }] }] });
    expect(golden("[]")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "list", elements: [] }] }] });
    // a string literal after an operator (expression position):
    expect(golden('1 + "s"')).toEqual({
      kind: "program",
      statements: [{ kind: "pipeline", terms: [{ kind: "add", left: { kind: "lit", value: 1 }, right: { kind: "lit", value: "s" } }] }],
    });
  });

  it("literal words and bare strings at TERM START are sugar cmdcalls", () => {
    expect(golden("true")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["true"], rejoin: "true" }] }] });
    expect(golden("null")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["null"], rejoin: "null" }] }] });
    expect(golden('"s"')).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["s"], rejoin: '"s"' }] }] });
  });

  it("call shapes: empty, positional, nested", () => {
    expect(golden("f()")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "call", name: "f", args: [], kwargs: [] }] }] });
    expect(term("f(g(x))")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "call", name: "g", args: [{ kind: "var", name: "x" }], kwargs: [] }] });
  });

  it("member, index, slice are postfix operators in expression position", () => {
    // At term start a bare word is always sugar (rule 2.6.1), so `v.k` is a
    // cmdcall; the postfix forms live inside expressions.
    expect(golden("v.k")).toEqual({ kind: "program", statements: [{ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["v.k"], rejoin: "v.k" }] }] });
    expect(term("f(v.k)")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "member", target: { kind: "var", name: "v" }, name: "k" }] });
    expect(term("f(v[0])")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "index", target: { kind: "var", name: "v" }, index: { kind: "lit", value: 0 } }] });
    expect(term("f(v[1:2])")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "slice", target: { kind: "var", name: "v" }, start: { kind: "lit", value: 1 }, end: { kind: "lit", value: 2 } }] });
    // postfix chains on a group: (v).k is a member of a group
    expect(term("(v).k")).toMatchObject({ kind: "member", target: { kind: "group" }, name: "k" });
    // chained postfix: f(x).a.b and v[0][1] (the latter inside an expression,
    // since a bare `v[0][1]` at term start is sugar)
    expect(term("f(x).a.b")).toMatchObject({ kind: "member", target: { kind: "member", target: { kind: "call", name: "f" }, name: "a" }, name: "b" });
    expect(term("f(v[0][1])")).toMatchObject({ kind: "call", name: "f", args: [{ kind: "index", target: { kind: "index", target: { kind: "var", name: "v" } } }] });
  });

  it("add is left-associative; cmp and range are non-associative", () => {
    expect(golden("1 + 2 + 3")).toEqual({
      kind: "program",
      statements: [{ kind: "pipeline", terms: [{ kind: "add", left: { kind: "add", left: { kind: "lit", value: 1 }, right: { kind: "lit", value: 2 } }, right: { kind: "lit", value: 3 } }] }],
    });
    expect(term("1 < 2")).toMatchObject({ kind: "cmp", op: "<" });
    expect(term("1..5")).toMatchObject({ kind: "range", start: { kind: "lit", value: 1 }, end: { kind: "lit", value: 5 } });
    expectParseError("1 < 2 < 3", /do not chain/);
    expectParseError("1..2..3", /do not chain/);
  });

  it("precedence: range < cmp < + < primary", () => {
    // 1 + 2 < 3 + 4 parses as (1+2) < (3+4)
    expect(term("1 + 2 < 3 + 4")).toMatchObject({ kind: "cmp", left: { kind: "add" }, right: { kind: "add" } });
    // range's operands are cmp, and cmp's operand is add: `1..2 + 3` is
    // range(1, add(2,3)).
    expect(term("1..2 + 3")).toMatchObject({ kind: "range", start: { kind: "lit", value: 1 }, end: { kind: "add" } });
  });

  it("all six comparison operators", () => {
    for (const [src, op] of [["1 < 2", "<"], ["1 <= 2", "<="], ["1 > 2", ">"], ["1 >= 2", ">="], ["1 == 2", "=="], ["1 != 2", "!="]] as const) {
      expect(term(src)).toMatchObject({ kind: "cmp", op });
    }
  });
});

describe("golden: bindings and pipelines 2.3", () => {
  it("bind wraps the whole RHS pipeline", () => {
    expect(golden("r = a | b")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "bind",
              name: "r",
              value: {
                kind: "pipeline",
                terms: [
                  { kind: "cmdcall", argv: ["a"], rejoin: "a" },
                  { kind: "cmdcall", argv: ["b"], rejoin: "b" },
                ],
              },
            },
          ],
        },
      ],
    });
  });

  it("a pipeline may have several terms", () => {
    expect(terms("a | b | c | d")).toHaveLength(4);
  });

  it("group contains a pipeline (sugar reachable from an expression)", () => {
    expect(golden("(a | b)")).toEqual({
      kind: "program",
      statements: [{ kind: "pipeline", terms: [{ kind: "group", pipeline: { kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["a"], rejoin: "a" }, { kind: "cmdcall", argv: ["b"], rejoin: "b" }] } }] }],
    });
  });
});

// The leniency package: a pipeline parses inside a call's argument list
// (wrapping as a Group -- the AST's one Expr that holds a pipeline), and
// the recognized redirect tokens ride the cmdcall node as operators, never
// argv.
describe("golden: leniency -- pipelines as call arguments, redirect tokens", () => {
  it("a pipeline argument wraps as a group: to_text(xs | tail 2)", () => {
    expect(golden("to_text(xs | tail 2)")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "call",
              name: "to_text",
              args: [
                {
                  kind: "group",
                  pipeline: {
                    kind: "pipeline",
                    terms: [
                      { kind: "var", name: "xs" },
                      { kind: "cmdcall", argv: ["tail", "2"], rejoin: "tail 2" },
                    ],
                  },
                },
              ],
              kwargs: [],
            },
          ],
        },
      ],
    });
  });

  it("the argument boundary is the comma: f(x | g y, z) has two arguments", () => {
    expect(golden("f(x | g y, z)")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            {
              kind: "call",
              name: "f",
              args: [
                {
                  kind: "group",
                  pipeline: {
                    kind: "pipeline",
                    terms: [
                      { kind: "var", name: "x" },
                      { kind: "cmdcall", argv: ["g", "y"], rejoin: "g y" },
                    ],
                  },
                },
                { kind: "var", name: "z" },
              ],
              kwargs: [],
            },
          ],
        },
      ],
    });
  });

  it("a literal argument beside a pipeline argument: join(\",\", xs | head 3)", () => {
    const call = term('join(",", xs | head 3)');
    expect(call.kind).toBe("call");
    const args = call.args as Rec[];
    expect(args).toHaveLength(2);
    expect(args[0]).toMatchObject({ kind: "lit", value: "," });
    expect(args[1]).toMatchObject({ kind: "group" });
  });

  it("a lone expression argument stays unwrapped (no extra group node)", () => {
    expect(golden("f(x)")).toEqual({
      kind: "program",
      statements: [
        { kind: "pipeline", terms: [{ kind: "call", name: "f", args: [{ kind: "var", name: "x" }], kwargs: [] }] },
      ],
    });
  });

  it("the allowlisted redirect tokens ride the node as operators, never argv", () => {
    expect(golden("bun run test 2>&1")).toEqual({
      kind: "program",
      statements: [
        {
          kind: "pipeline",
          terms: [
            { kind: "cmdcall", argv: ["bun", "run", "test"], rejoin: "bun run test", redirects: ["2>&1"] },
          ],
        },
      ],
    });
    // Several tokens in one command, in source order.
    expect(term("cmd 2>&1 2>/dev/null").redirects).toEqual(["2>&1", "2>/dev/null"]);
  });

  it("a QUOTED redirect token is argv data -- the node carries no redirects", () => {
    expect(golden('echo "2>&1"')).toEqual({
      kind: "program",
      statements: [
        { kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["echo", "2>&1"], rejoin: 'echo "2>&1"' }] },
      ],
    });
  });

  it("a pipeline argument that does not close still refuses", () => {
    expectParseError("f(x |)", /unexpected/);
    expectParseError("f(| x)", /expected an expression/);
  });
});

describe("golden: error cases carry line/col and a hint", () => {
  it("reports position and a recovery hint", () => {
    try {
      parse("git $foo");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SauceParseError);
      const err = e as SauceParseError;
      expect(err.info.line).toBe(1);
      expect(err.info.col).toBeGreaterThan(0);
      expect(err.info.hint).toBeTruthy();
    }
  });

  it("pins a spread of structural errors", () => {
    expectParseError("if x { y", /never closed/);
    expectParseError("}", /unexpected/);
    expectParseError("1 +", /expected an expression/);
    expectParseError("f(1,)", /expected an expression/);
    expectParseError("fn 1(x) { }", /function name/);
    expectParseError("for x 1..2 { }", /'in'/);
    expectParseError("else { }", /outside an if-chain/);
    expectParseError("fn true(x) { }", /literal, not a nameable/);
    expectParseError("f(v[1:2:3])", /expected/);
    expectParseError("f(x = 1)", /expected/); // no assignment expressions
  });
});