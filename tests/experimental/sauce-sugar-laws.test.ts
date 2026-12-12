// sauce P0: the sugar lexing laws of DESIGN 2.6, pinned one test per rule.
// These are the contract's checkable claims ("all checkable, all pinned by
// tests in Phase 0"): the seven cmdcall parse rules (2.6.1-2.6.7) and the
// whole-language quoting rules. Each test names the rule it pins.
//
// The rules, verbatim in spirit:
//   2.6.1  a statement whose first lexeme is not a keyword and not IDENT "="
//          parses as a cmdcall
//   2.6.2  each lexeme up to the end of the statement (delimited by | ; NL
//          } ) ] or EOF) becomes exactly one argv element; quotes stripped
//   2.6.3  no word-splitting, no globbing, no expansion; no IFS
//   2.6.4  brackets [ ] ( ) { } , inside a sugar argument must be quoted;
//          unquoted they terminate the argument (they are syntax)
//   2.6.5  $ is not legal inside a bare word; inside quotes it is literal
//   2.6.6  the command word is argv[0]
//   2.6.7  the result is the exec record; binding the term keeps it; the
//          merged stream is explicit (exec [...], merge: true)
// Quoting: '...' fully literal (only escape \'); "..." allows \\ \" \n \t
//   \uXXXX with no $/backtick/${} interpolation; """...""" raw block.

import { describe, expect, it } from "bun:test";

import { SauceParseError } from "@experimental/sauce/ast.ts";
import { parse } from "@experimental/sauce/parser.ts";

/** The argv of the (single) cmdcall term of the first statement. */
function argv(src: string): string[] {
  const term = firstTerm(src);
  expect(term.kind).toBe("cmdcall");
  return term.argv as string[];
}

type Rec = Record<string, unknown>;

/** The first statement, cast safely (test-only tree digging). */
function stmt(src: string, i = 0): Rec {
  const s = parse(src).statements[i];
  if (!s) throw new Error(`expected a statement at index ${i} in: ${JSON.stringify(src)}`);
  return s as unknown as Rec;
}

/** The first term of the first (or i-th) statement, unwrapping the Pipeline. */
function firstTerm(src: string, i = 0): Rec {
  const s = stmt(src, i);
  const terms = s.terms as unknown[] | undefined;
  if (!terms) return s;
  const t = terms[0];
  if (!t) throw new Error(`expected a term in: ${JSON.stringify(src)}`);
  return t as Rec;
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

describe("2.6.1 -- first lexeme decides cmdcall", () => {
  it("a bare-word first lexeme is a cmdcall", () => {
    expect(argv("git status")).toEqual(["git", "status"]);
    expect(argv("bun")).toEqual(["bun"]);
  });

  it("a quoted first lexeme is a cmdcall (and is never a keyword)", () => {
    // `"if" foo` runs the program `if`; the quote makes it data, not syntax.
    expect(argv('"if" foo')).toEqual(["if", "foo"]);
    expect(argv('"for" x')).toEqual(["for", "x"]);
  });

  it("a keyword first lexeme is NOT a cmdcall (it is a statement)", () => {
    // `if`/`for`/... parse as their statement forms, so these are not cmdcalls.
    const p = parse("if x { y }");
    expect((p.statements[0] as { kind: string }).kind).toBe("if");
  });

  it("IDENT \"=\" is a binding, not a cmdcall", () => {
    const p = parse("r = git status");
    expect((p.statements[0] as { terms: Array<{ kind: string }> }).terms[0]!.kind).toBe("bind");
  });

  it("literal words and numbers at term start: words are cmdcalls, numbers are expressions", () => {
    // true/false/null are bare words (rule 2.6.1: not keywords) -> cmdcall.
    expect(argv("true")).toEqual(["true"]);
    expect(argv("null")).toEqual(["null"]);
    // A number is not a command word; it is an expression term.
    const p = parse("42");
    const term = (p.statements[0] as { terms: Array<{ kind: string }> }).terms[0]!;
    expect(term.kind).toBe("lit");
  });
});

describe("2.6.2 -- each lexeme is exactly one argv element", () => {
  it("space-separated words become separate argv elements", () => {
    expect(argv("git commit -m hello")).toEqual(["git", "commit", "-m", "hello"]);
  });

  it("a quoted lexeme is ONE element even with spaces inside", () => {
    expect(argv('git commit -m "hello world"')).toEqual(["git", "commit", "-m", "hello world"]);
    expect(argv("echo 'a b c'")).toEqual(["echo", "a b c"]);
  });

  it("each delimiter ends the word list", () => {
    expect(argv("a b | c")).toEqual(["a", "b"]); // pipe
    expect(argv("a b; c")).toEqual(["a", "b"]); // semicolon
    expect(argv("a b\nc")).toEqual(["a", "b"]); // newline
    expect(argv("a b")).toEqual(["a", "b"]); // EOF
    // `}` and `)` end a command nested in a block / group (legitimate
    // closers); a leading `]` has no sugar context, so it is covered at the
    // lexer level (lexSugarWords stops at it) rather than here.
    const ifStmt = firstTerm("if x { a b }");
    expect(ifStmt).toMatchObject({ kind: "if" });
    const clause0 = (ifStmt.clauses as Rec[])[0]!;
    const blockStmt = ((clause0.body as Rec).statements as Rec[])[0]!;
    expect(blockStmt).toMatchObject({ kind: "pipeline", terms: [{ kind: "cmdcall", argv: ["a", "b"] }] });
    const group = firstTerm("(a b)");
    expect(group).toMatchObject({ kind: "group", pipeline: { terms: [{ kind: "cmdcall", argv: ["a", "b"] }] } });
  });

  it("quote marks are stripped; adjacent quoted and bare tokens are separate elements", () => {
    // `foo"bar"` is the bare word `foo` then the quoted word `bar` -- two
    // elements, not one concatenated word (cword is quoted OR bare).
    expect(argv('foo"bar"')).toEqual(["foo", "bar"]);
  });
});

describe("2.6.3 -- no word-splitting, no globbing, no expansion", () => {
  it("a bare glob is the literal argument", () => {
    expect(argv("ls *.ts")).toEqual(["ls", "*.ts"]);
    expect(argv("rm -rf /tmp/*")).toEqual(["rm", "-rf", "/tmp/*"]);
  });

  it("there is no IFS: spaces only separate, never split a quoted run", () => {
    // Whitespace is the only separator; a quoted run stays whole.
    expect(argv('echo "a  b"')).toEqual(["echo", "a  b"]);
    expect(argv("echo a b")).toEqual(["echo", "a", "b"]);
  });

  it("shell metacharacters must be quoted to be argument content", () => {
    // Unquoted `;` and `|` delimit; quoted, they are literal data.
    expect(argv('echo "a;b"')).toEqual(["echo", "a;b"]);
    expect(argv('echo "a|b"')).toEqual(["echo", "a|b"]);
    expect(argv("echo a>b")).toEqual(["echo", "a>b"]); // > is an ordinary word char
    expect(argv("echo a&b")).toEqual(["echo", "a&b"]); // & is an ordinary word char
  });

  it("; and | end the statement / stage even mid-line", () => {
    // `a;b` is two statements; argv() returns the first one's words.
    expect(argv("a;b")).toEqual(["a"]);
    expect(argv("a|b")).toEqual(["a"]);
    expect(parse("a;b").statements).toHaveLength(2);
  });
});

describe("2.6.4 -- unquoted brackets are syntax, quoted brackets are data", () => {
  it("an unquoted opening bracket ends the argument list and errors", () => {
    for (const ch of ["[", "(", "{", ","]) {
      expectParseError(`git status ${ch} x`, /rule 2\.6\.4/);
    }
  });

  it("quoted brackets are ordinary argument content", () => {
    expect(argv('grep "[" file')).toEqual(["grep", "[", "file"]);
    expect(argv('echo "(a, b)"')).toEqual(["echo", "(a, b)"]);
    expect(argv("f '[' ']' '(' ')'")).toEqual(["f", "[", "]", "(", ")"]);
  });

  it("a bracket immediately after the command word is the call syntax, not sugar", () => {
    // `f[` -- the `[` makes it... actually `f` then `[` is a rule-2.6.4 error
    // in sugar; but `f(` is a call. Pin the boundary: `f (x)` is a call.
    const p = parse("f(x)");
    const term = (p.statements[0] as { terms: Array<{ kind: string }> }).terms[0]!;
    expect(term.kind).toBe("call");
  });
});

describe("2.6.5 -- $ is illegal in a bare word, literal in quotes", () => {
  it("$ in a bare word is an error", () => {
    // Both the expression lexer (`$` at term start / operand position) and
    // the sugar lexer (`$` mid-command) refuse `$`, each citing rule 2.6.5.
    expectParseError("git $foo", /rule 2\.6\.5/);
    expectParseError("echo a$b", /rule 2\.6\.5/);
    expectParseError("$HOME", /rule 2\.6\.5/);
  });

  it("$ inside quotes is the literal character", () => {
    expect(argv('echo "$HOME"')).toEqual(["echo", "$HOME"]);
    expect(argv("echo '$HOME'")).toEqual(["echo", "$HOME"]);
    expect(argv('echo "a$b"')).toEqual(["echo", "a$b"]);
  });

  it("there is no ${} or backtick interpolation anywhere", () => {
    expect(argv('echo "${HOME}"')).toEqual(["echo", "${HOME}"]);
    expect(argv("echo `date`")).toEqual(["echo", "`date`"]);
  });
});

// Flight-3 defect 5, relaxed by the four-token allowlist: exactly
// four redirect tokens are recognized in a sugar command's word span --
// `2>&1` (merge: true on the exec envelope), `2>/dev/null` (the value is
// stdout), `>/dev/null` and `1>/dev/null` (the value is stderr). They are
// operators, never argv; quoted forms are data. EVERY other redirect shape
// still refuses at the sugar word, before any spawn -- file redirection is
// out of scope, and no file redirect is ever allowed.

describe("redirects -- the allowlist (flight-3 defect 5)", () => {
  it("the four allowlisted tokens parse as operators, never argv", () => {
    // The tokens never reach argv -- they are collected onto the node.
    expect(argv("bun run test 2>&1")).toEqual(["bun", "run", "test"]);
    expect(argv(`sh -c "echo hi" 2>/dev/null`)).toEqual(["sh", "-c", "echo hi"]);
    const redirectsOf = (src: string) => firstTerm(src).redirects as string[] | undefined;
    expect(redirectsOf("bun run test 2>&1")).toEqual(["2>&1"]);
    expect(redirectsOf(`sh -c "echo hi" 2>/dev/null`)).toEqual(["2>/dev/null"]);
    expect(redirectsOf("cmd >/dev/null")).toEqual([">/dev/null"]);
    expect(redirectsOf("cmd 1>/dev/null")).toEqual(["1>/dev/null"]);
    // No token: the field is absent (the AST shape stays minimal).
    expect(firstTerm("git status --short").redirects).toBeUndefined();
  });

  it("every other redirect shape refuses in command position", () => {
    const shapes = [
      "bun run test 2>&-",
      "cat f >out.txt",
      "cat f >>out.txt",
      "cat f <in.txt",
      "cat f &>out.txt",
      "cat f >&2",
      "cat f 1>&2",
      "cat f 2>err.log",
      "cat f > f",
    ];
    for (const src of shapes) {
      expectParseError(src, /file redirection is out of scope/);
    }
  });

  it("the refusal's hint names the allowed set and the write builtin", () => {
    try {
      parse("cat f >out.txt");
      throw new Error("expected a SauceParseError");
    } catch (e) {
      expect(e).toBeInstanceOf(SauceParseError);
      const hint = (e as SauceParseError).info.hint ?? "";
      // The allowed set, named.
      expect(hint).toContain("2>&1");
      expect(hint).toContain("2>/dev/null");
      expect(hint).toContain(">/dev/null");
      expect(hint).toContain("1>/dev/null");
      // File redirection's home: the write builtin.
      expect(hint).toContain("write builtin");
    }
  });

  it("a redirect at term start refuses too (a statement cannot start with one)", () => {
    expectParseError(">out.txt", /file redirection is out of scope/);
    expectParseError("<in.txt", /file redirection is out of scope/);
  });

  it("a quoted word containing > or < is data, untouched", () => {
    expect(argv('echo "a > b"')).toEqual(["echo", "a > b"]);
    expect(argv("echo 'a < b'")).toEqual(["echo", "a < b"]);
    expect(argv('echo "a > b" "c >> d" "e &> f"')).toEqual(["echo", "a > b", "c >> d", "e &> f"]);
    // The end-to-end form: the words survive quoting into the argv.
    expect(argv('write "d.txt" "a > b"')).toEqual(["write", "d.txt", "a > b"]);
  });

  it("an ordinary word that merely contains > or < inside quotes is unaffected", () => {
    // No false positive on the common shapes: comparisons in expression
    // position, and words with neither operator.
    expect(argv("git status --short")).toEqual(["git", "status", "--short"]);
    expect(argv("head 20")).toEqual(["head", "20"]);
  });
});

describe("2.6.6 -- the command word is argv[0]", () => {
  it("argv[0] is the first word, quoted or bare", () => {
    expect(argv("git status")[0]).toBe("git");
    expect(argv('"git" status')[0]).toBe("git");
    expect(argv("/usr/bin/env python3")[0]).toBe("/usr/bin/env");
  });

  it("a quoted argv[0] keeps its content exactly", () => {
    expect(argv('"my cmd" arg')[0]).toBe("my cmd");
  });
});

describe("2.6.7 -- the result shape (parser-side contract)", () => {
  it("binding the term keeps the whole pipeline result", () => {
    // `r = bun test` binds; the RHS pipeline's value is the exec record.
    const bind = firstTerm("r = bun test");
    expect(bind.kind).toBe("bind");
    expect(bind.name).toBe("r");
    const value = bind.value as Rec;
    expect((value.terms as Rec[])[0]).toMatchObject({ kind: "cmdcall", argv: ["bun", "test"] });
  });

  it("in a pipeline the cmdcall is a stage", () => {
    const pipe = stmt("bun test | tail 6");
    const ts = pipe.terms as Rec[];
    expect(ts).toHaveLength(2);
    expect(ts[0]).toMatchObject({ kind: "cmdcall", argv: ["bun", "test"] });
    expect(ts[1]).toMatchObject({ kind: "cmdcall", argv: ["tail", "6"] });
  });

  it("the merged stream is an explicit exec option, not sugar", () => {
    // merge: true is a keyword argument on an explicit exec call.
    const call = firstTerm('exec(["bun", "test"], merge: true)');
    expect(call.kind).toBe("call");
    expect(call.name).toBe("exec");
    expect(call.kwargs).toHaveLength(1);
  });
});

describe("quoting rules (the whole language)", () => {
  it("'...' is fully literal; the only escape is \\'", () => {
    expect(argv("'a\\'b'")).toEqual(["a'b"]);
    expect(argv("'a\\nb'")).toEqual(["a\\nb"]); // backslash-n is literal, not a newline
    expect(argv("'a\\\\b'")).toEqual(["a\\\\b"]); // backslash-backslash is two literal backslashes
    expect(argv("'100%'")).toEqual(["100%"]);
  });

  it('"..." allows \\\\ \\" \\n \\t \\uXXXX', () => {
    expect(argv('"a\\nb"')).toEqual(["a\nb"]);
    expect(argv('"a\\tb"')).toEqual(["a\tb"]);
    expect(argv('"a\\\\"')).toEqual(["a\\"]);
    expect(argv('"say \\"hi\\""')).toEqual(['say "hi"']);
    expect(argv('"\\u00e9"')).toEqual(["\u00e9"]);
  });

  it('"..." rejects unknown escapes', () => {
    expectParseError('"a\\qb"', /unknown escape/);
    expectParseError('"a\\u00"', /invalid \\u escape/);
  });

  it('"""...""" is a raw multi-line block', () => {
    // Raw: no escape processing; newlines allowed; ends at the first """.
    expect(argv('write "f" """line1\nline2"""')).toEqual(["write", "f", "line1\nline2"]);
    expect(argv('"""a\\nb"""')).toEqual(["a\\nb"]); // literal backslash-n
  });

  it("interpolation is explicit concatenation, not syntax", () => {
    // "exit " + r.exit_code -- the + is an expression operator; there is no
    // string-interpolation syntax. Pin that the concatenation parses.
    const call = firstTerm('f("exit " + r.exit_code)');
    const arg = (call.args as Rec[])[0]!;
    expect(arg.kind).toBe("add");
  });
});