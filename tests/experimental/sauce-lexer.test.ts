// sauce P0 lexer: expression-mode tokenization, the sugar word scanner, and
// the quoted-string rules. Pure unit tests -- no host, no execution. Each
// error case pins that parse() throws SauceParseError (never a raw TypeError),
// which is the fuzz contract's other half.

import { describe, expect, it } from "bun:test";

import { SauceParseError } from "@experimental/sauce/ast.ts";
import { Lexer, lexSugarWords, lexQuotedString } from "@experimental/sauce/lexer.ts";
import { parse } from "@experimental/sauce/parser.ts";

function toks(src: string) {
  const lexer = new Lexer(src);
  const out = [];
  for (;;) {
    const t = lexer.peek();
    if (t.kind === "eof") {
      out.push(t);
      break;
    }
    out.push(lexer.next());
  }
  return out;
}

function kinds(src: string): string[] {
  return toks(src).map((t) => t.kind);
}

function expectParseError(src: string, match?: RegExp) {
  try {
    parse(src);
  } catch (e) {
    expect(e).toBeInstanceOf(SauceParseError);
    if (match) {
      const err = e as SauceParseError;
      // Match against message + hint: the doc rule references live in the hint.
      expect(`${err.message} ${err.info.hint ?? ""}`).toMatch(match);
    }
    return;
  }
  throw new Error(`expected a SauceParseError for: ${JSON.stringify(src)}`);
}

describe("lexer: identifiers, keywords, numbers", () => {
  it("lexes identifiers and keywords", () => {
    expect(kinds("if x")).toEqual(["kw", "ident", "eof"]);
    expect(toks("return")[0]).toMatchObject({ kind: "kw", text: "return" });
    // true/false/null are NOT keywords -- they are idents (literals in
    // expression position, bare words for sugar dispatch).
    expect(kinds("true false null")).toEqual(["ident", "ident", "ident", "eof"]);
  });

  it("lexes the number forms", () => {
    expect(toks("42")[0]).toMatchObject({ kind: "num", value: 42 });
    expect(toks("3.14")[0]).toMatchObject({ kind: "num", value: 3.14 });
    expect(toks("1e3")[0]).toMatchObject({ kind: "num", value: 1000 });
    expect(toks("1e-3")[0]).toMatchObject({ kind: "num", value: 0.001 });
    expect(toks("-7")[0]).toMatchObject({ kind: "num", value: -7 });
    // The fraction is taken only when "." is followed by a digit, so a range
    // does not swallow its dots into a float.
    expect(kinds("1..120")).toEqual(["num", "dotdot", "num", "eof"]);
    expect(toks("1..120")[0]).toMatchObject({ value: 1 });
    expect(toks("1..120")[2]).toMatchObject({ value: 120 });
  });

  it("rejects a bare minus (no subtraction/unary minus in v1)", () => {
    // `-` not before a digit is a sugar word character, so `1 - 2` leaves a
    // stray word "-" where a statement separator is required -> parse error.
    expectParseError("1 - 2", /statement separator/);
    // A leading `-` IS part of a negative number literal (tested above).
  });
});

describe("lexer: quoted strings (2.6 quoting rules)", () => {
  it("'...' is fully literal; the only escape is \\'", () => {
    expect(toks("'a\\'b'")[0]).toMatchObject({ kind: "str", value: "a'b" });
    // A backslash before anything other than ' is literal content.
    expect(toks("'a\\nb'")[0]).toMatchObject({ value: "a\\nb" });
    expect(toks("'a\\\\b'")[0]).toMatchObject({ value: "a\\\\b" });
    // No interpolation ever: $ and backticks are literal.
    expect(toks("'$x`y`'")[0]).toMatchObject({ value: "$x`y`" });
  });

  it('"..." allows \\\\ \\" \\n \\t \\uXXXX and nothing else', () => {
    expect(toks('"a\\nb"')[0]).toMatchObject({ value: "a\nb" });
    expect(toks('"a\\tb"')[0]).toMatchObject({ value: "a\tb" });
    expect(toks('"a\\\\"')[0]).toMatchObject({ value: "a\\" });
    expect(toks('"a\\"b"')[0]).toMatchObject({ value: 'a"b' });
    expect(toks('"\\u0041"')[0]).toMatchObject({ value: "A" });
    // $ and backticks are literal (no interpolation).
    expect(toks('"$x`y`"')[0]).toMatchObject({ value: "$x`y`" });
  });

  it('"""...""" is a raw multi-line block ending at the first """', () => {
    expect(toks('"""a\nb"""')[0]).toMatchObject({ kind: "str", value: "a\nb" });
    // Raw: backslash escapes are NOT processed inside a block (a literal
    // backslash followed by n, two chars).
    expect(toks('"""a\\nb"""')[0]).toMatchObject({ value: "a\\nb" });
    // Ends at the FIRST triple quote: content is "a", and what follows is
    // read fresh (here: an identifier, then a new block).
    const t = toks('"""a""" x """b"""');
    expect(t[0]).toMatchObject({ kind: "str", value: "a" });
    expect(t[1]).toMatchObject({ kind: "ident", text: "x" });
    expect(t[2]).toMatchObject({ kind: "str", value: "b" });
  });

  it("rejects unterminated strings, bad escapes, and bad \\u", () => {
    expectParseError("'abc", /unterminated single-quoted/);
    expectParseError('"abc', /unterminated string/);
    expectParseError('"""abc', /unterminated """/);
    expectParseError('"a\\qb"', /unknown escape/);
    expectParseError('"a\\u00"', /invalid \\u escape/);
    expectParseError('"a\\uZZZZ"', /invalid \\u escape/);
  });

  it("strings do not span lines (except \"\"\")", () => {
    expectParseError("'a\nb'", /do not span lines/);
    expectParseError('"a\nb"', /do not span lines/);
  });

  it("lexQuotedString reports the offset just past the closing quote", () => {
    const scan = lexQuotedString('"ab"', 0, 1, 1);
    expect(scan).toMatchObject({ value: "ab", end: 4 });
  });
});

describe("lexer: comments, separators, punctuation", () => {
  it("# starts a comment to end of line and emits no token", () => {
    expect(kinds("a # comment\nb")).toEqual(["ident", "nl", "ident", "eof"]);
    // A comment at EOF leaves just the eof token.
    expect(kinds("# only a comment")).toEqual(["eof"]);
  });

  it("newline and semicolon are the two separators", () => {
    expect(kinds("a\nb")).toEqual(["ident", "nl", "ident", "eof"]);
    expect(kinds("a;b")).toEqual(["ident", "semi", "ident", "eof"]);
    // CR is whitespace, not a separator.
    expect(kinds("a\rb")).toEqual(["ident", "ident", "eof"]);
  });

  it("lexes every punctuation kind", () => {
    const src = "( ) [ ] { } , | = == != < <= > >= + .. . :";
    expect(kinds(src)).toEqual([
      "lparen", "rparen", "lbracket", "rbracket", "lbrace", "rbrace", "comma",
      "pipe", "eq", "eqeq", "ne", "lt", "le", "gt", "ge", "plus",
      "dotdot", "dot", "colon", "eof",
    ]);
  });

  it("tracks line and col across lines", () => {
    const t = toks("a\n  bc")[1]; // the nl
    expect(t).toMatchObject({ kind: "nl", line: 1 });
    const bc = toks("a\n  bc")[2];
    expect(bc).toMatchObject({ kind: "ident", text: "bc", line: 2, col: 3 });
  });
});

describe("lexer: identFollow dispatch classification", () => {
  const follow = (src: string) => toks(src)[0]!.identFollow;
  it("classifies = (not ==) as a binding target", () => {
    expect(follow("x = 1")).toBe("eq");
    expect(follow("x=1")).toBe("eq");
    expect(follow("x =1")).toBe("eq");
  });
  it("classifies == as free (a comparison is not a binding)", () => {
    expect(follow("x == 1")).toBe("free");
    expect(follow("x==1")).toBe("free");
  });
  it("classifies ( as a call", () => {
    expect(follow("f(x)")).toBe("lparen");
    expect(follow("f (x)")).toBe("lparen"); // whitespace before ( is irrelevant
  });
  it("classifies anything else as free", () => {
    expect(follow("git status")).toBe("free");
    expect(follow("x")).toBe("free");
    expect(follow("x.y")).toBe("free");
    // A newline separates statements: the ident is not bound to the next line.
    expect(follow("x\n= 1")).toBe("free");
  });
});

describe("lexer: expression-mode character errors", () => {
  // These characters only error in EXPRESSION context. In sugar context they
  // are ordinary word characters (`a $b` is a cmdcall whose `$` trips rule
  // 2.6.5; a backtick, `!`, `-`, `.` or `*` inside a bare word is just data).
  // The only true expression-mode CHARACTER errors are `$` and control bytes;
  // everything else sugar-legal lexes as a "word" token.
  it("rejects $ and control characters as characters", () => {
    expectParseError("1 + $b", /unexpected '\$'/);
    expectParseError("$HOME", /rule 2\.6\.5/);
    expectParseError("a\u0000b", /control character/);
  });

  it("treats backtick, !, -, . and * as ordinary sugar word characters", () => {
    // In sugar context they are data, not expression-mode errors.
    expect(sugarArgv("a $b")).toBeUndefined(); // $ still trips rule 2.6.5 in a BARE word
    expect(sugarArgv("a `b` c")).toEqual(["a", "`b`", "c"]);
    expect(sugarArgv("a ! c")).toEqual(["a", "!", "c"]);
    expect(sugarArgv("--flag -x")).toEqual(["--flag", "-x"]);
    expect(sugarArgv("./run.sh *.ts")).toEqual(["./run.sh", "*.ts"]);
  });
});

function sugarArgv(src: string): string[] | undefined {
  try {
    return lexSugarWords(src, 0, 1, 1).argv;
  } catch {
    return undefined;
  }
}

describe("lexer: sugar word scanner (lexSugarWords)", () => {
  const sugar = (src: string, start = 0) => lexSugarWords(src, start, 1, start + 1);

  it("collects bare words up to a delimiter", () => {
    expect(sugar("git status --short").argv).toEqual(["git", "status", "--short"]);
    expect(sugar("git status --short").end).toBe(18); // EOF
  });

  it("stops at each rule-2.6.2 delimiter", () => {
    expect(sugar("a b | c").argv).toEqual(["a", "b"]);
    expect(sugar("a b | c").end).toBe(4); // at the |
    expect(sugar("a b\nc").argv).toEqual(["a", "b"]);
    expect(sugar("a b; c").argv).toEqual(["a", "b"]);
    expect(sugar("a b}").argv).toEqual(["a", "b"]);
    expect(sugar("a b)").argv).toEqual(["a", "b"]);
    expect(sugar("a b]").argv).toEqual(["a", "b"]);
  });

  it("treats quoted words as single lexemes with quotes stripped", () => {
    expect(sugar('git commit -m "hello world"').argv).toEqual(["git", "commit", "-m", "hello world"]);
    expect(sugar("'single' word").argv).toEqual(["single", "word"]);
  });

  it("keeps glob/metacharacter characters literal (rule 2.6.3)", () => {
    expect(sugar("ls *.ts").argv).toEqual(["ls", "*.ts"]);
    expect(sugar("echo a?b").argv).toEqual(["echo", "a?b"]);
  });

  it("rejects $ in a bare word (rule 2.6.5) but allows it quoted", () => {
    expect(() => sugar("git $foo")).toThrow(SauceParseError);
    expect(() => sugar("git $foo")).toThrow(/not legal in a bare word/);
    expect(sugar('git "$foo"').argv).toEqual(["git", "$foo"]);
  });

  it("rejects unquoted opening brackets and commas in arguments (rule 2.6.4)", () => {
    // Opening brackets and the comma have no role after a command, so they
    // are rule-2.6.4 errors (the rule reference is in the hint).
    for (const ch of ["[", "(", "{", ","]) {
      let caught: unknown;
      try {
        sugar(`a b${ch} c`);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SauceParseError);
      expect(`${(caught as SauceParseError).message} ${(caught as SauceParseError).info.hint ?? ""}`)
        .toMatch(/rule 2\.6\.4/);
    }
    // Closing brackets are rule-2.6.2 delimiters, not errors: they legitimately
    // end a command nested in a block/group/index (e.g. `if x { git status }`).
    for (const ch of [")", "]", "}"]) {
      const scan = sugar(`a b${ch} c`);
      expect(scan.argv).toEqual(["a", "b"]);
      expect(scan.end).toBe(3); // stopped AT the closing bracket (index of `a bX`)
    }
    // Quoted brackets are fine.
    expect(sugar('a "[" b').argv).toEqual(["a", "[", "b"]);
  });

  it("skips # comments within a sugar span", () => {
    expect(sugar("git status # note\n").argv).toEqual(["git", "status"]);
  });

  it("rejects control characters", () => {
    expect(() => sugar("a\u0001b")).toThrow(/control character/);
  });
});