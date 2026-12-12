// sauce P0: the lexer. Two scanning modes, one source:
//
//   Lexer (class)    -- expression mode, produced ON DEMAND. The parser pulls
//                       tokens (peek/next); nothing is tokenized until asked.
//                       This is what makes sugar possible: `git status --short`
//                       is never expression-tokenized as a whole, because the
//                       parser dispatches `git` to a cmdcall and the sugar
//                       scanner consumes the span before `--short` is ever
//                       read as expression syntax.
//   lexSugarWords()  -- re-lexes ONE cmdcall's words from an offset in "sugar"
//                       mode (DESIGN 2.6): bare words run to a delimiter,
//                       quoted words are single lexemes, `$` is illegal in a
//                       bare word (rule 2.6.5), unquoted brackets are syntax
//                       and end the argument list (rule 2.6.4).
//
// The two-mode design is what keeps rule 2.6.4's promise: `cmdcall` and
// `primary` stay parseable without backtracking. Dispatch peeks exactly ONE
// expression token; for an IDENT the token carries `identFollow` (what the
// next non-space char is: `=` -> binding, `(` -> call, else -> cmdcall), so
// the dispatch never tokenizes a second token that might be sugar-only
// syntax. A cmdcall re-lexes its span in sugar mode (deterministic, not a
// retry) and the Lexer seeks past it.
//
// Pure functions + one small stateful Lexer: no host I/O, no globals. Every
// failure throws SauceParseError with line/col and (where the doc names a
// rule) the rule.

import { SauceParseError, type ParseErrorInfo } from "./ast.ts";

export type TokenKind =
  | "ident"
  | "kw"
  | "num"
  | "str"
  | "word"
  | "nl"
  | "semi"
  | "pipe"
  | "lparen"
  | "rparen"
  | "lbracket"
  | "rbracket"
  | "lbrace"
  | "rbrace"
  | "comma"
  | "eq"
  | "eqeq"
  | "ne"
  | "lt"
  | "le"
  | "gt"
  | "ge"
  | "plus"
  | "dotdot"
  | "dot"
  | "colon"
  | "eof";

export interface Token {
  kind: TokenKind;
  /** Source text for ident/kw/punct. Not stored for strings (the decoded
   *  value is) or numbers (the numeric value is). */
  text: string;
  /** num: numeric value. str: decoded string. Everything else: undefined. */
  value?: number | string;
  /** Character offset of the token's first char (0-based, into the source). */
  offset: number;
  line: number;
  col: number;
  /** ident tokens only: what follows the ident (after spaces/tabs/CR, never
   *  across a newline) decides term dispatch without tokenizing a second
   *  token -- "eq" -> binding, "lparen" -> call, "free" -> cmdcall
   *  candidate. Computed by a raw-source look that cannot fail. */
  identFollow?: "eq" | "lparen" | "free";
}

/** Statement keywords (2.1) plus break/continue (2.5). true/false/null are
 *  NOT keywords: they are literals in expression position, and ordinary bare
 *  words for sugar dispatch (rule 2.6.1 -- a first lexeme that is not a
 *  keyword parses as a cmdcall; a program named `true` is spelled `true`). */
export const KEYWORDS: ReadonlySet<string> = new Set([
  "fn", "if", "elif", "else", "for", "in", "while", "try", "catch",
  "return", "break", "continue",
]);

function fail(message: string, line: number, col: number, hint?: string): never {
  const info: ParseErrorInfo = { message, line, col, ...(hint ? { hint } : {}) };
  throw new SauceParseError(info);
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= "0" && c <= "9";
}

function isIdentStart(c: string | undefined): boolean {
  return c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_");
}

function isIdentPart(c: string | undefined): boolean {
  return isIdentStart(c) || isDigit(c);
}

/** Inter-token whitespace: space, tab, CR. (LF is the newline token; CRLF is
 *  CR-then-LF. A lone CR is whitespace, not a statement separator -- NL is
 *  "\n" or ";" per 2.1.) */
function isSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\r";
}

// ── Quoted strings (shared by both scanners) ───────────────────────────────
//
// '...'  fully literal; the ONLY escape is \' (2.6 quoting rules).
// "..."  escapes \\ \" \n \t \uXXXX; no $, backtick, or ${} interpolation.
// """..."""  raw multi-line block; no escapes; ends at the first """.
// Neither '...' nor "..." may span lines (use """ for that).

export interface StrScan {
  value: string;
  /** Offset just past the closing quote. */
  end: number;
  line: number;
  col: number;
}

export function lexQuotedString(src: string, start: number, line0: number, col0: number): StrScan {
  const len = src.length;
  let i = start;
  let line = line0;
  let col = col0;

  // Triple-quote block?
  if (src.startsWith('"""', i)) {
    i += 3;
    col += 3;
    const closeAt = src.indexOf('"""', i);
    if (closeAt === -1) {
      fail("unterminated \"\"\" block string", line, col,
        "a \"\"\"...\"\"\" block must be closed by another \"\"\"");
    }
    const value = src.slice(i, closeAt);
    // Walk the content to land on the closing quotes' line/col.
    let l = line;
    let c = col;
    for (let j = i; j < closeAt; j++) {
      if (src[j] === "\n") {
        l++;
        c = 1;
      } else {
        c++;
      }
    }
    return { value, end: closeAt + 3, line: l, col: c + 3 };
  }

  const quote = src[i]!;
  const single = quote === "'";
  i++;
  col++;
  let out = "";
  const unterminated = single ? "unterminated single-quoted string" : "unterminated string";
  const unterminatedHint =
    "strings do not span lines; close the quote or use a \"\"\"...\"\"\" block";
  while (true) {
    if (i >= len) fail(unterminated, line, col, unterminatedHint);
    const c = src[i]!;
    if (c === "\n") fail(unterminated, line, col, unterminatedHint);
    if (c === quote) {
      return { value: out, end: i + 1, line, col: col + 1 };
    }
    if (c === "\\") {
      const e = src[i + 1];
      if (single) {
        // '...' -- the ONLY escape is \' (2.6). Any other backslash is
        // literal content.
        if (e === "'") {
          out += "'";
          i += 2;
          col += 2;
          continue;
        }
        out += "\\";
        i++;
        col++;
        continue;
      }
      // "..." -- \\ \" \n \t \uXXXX (2.6). Anything else is an error.
      switch (e) {
        case "\\": out += "\\"; i += 2; col += 2; continue;
        case '"': out += '"'; i += 2; col += 2; continue;
        case "n": out += "\n"; i += 2; col += 2; continue;
        case "t": out += "\t"; i += 2; col += 2; continue;
        case "u": {
          const hex = src.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            fail(`invalid \\u escape: expected four hex digits, got "${hex}"`, line, col,
              "write \\uXXXX with exactly four hex digits");
          }
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          col += 6;
          continue;
        }
        default:
          fail(e === undefined ? "string ends with a dangling backslash" : `unknown escape \\${e}`, line, col,
            'in "..." the only escapes are \\\\ \\" \\n \\t and \\uXXXX');
      }
    }
    out += c;
    i++;
    col++;
  }
}

// ── Expression-mode lexer (on demand) ──────────────────────────────────────

/** Lazy expression-mode tokenizer. The parser pulls tokens; nothing is
 *  scanned until asked, which is what lets sugar-only spans (`--short`,
 *  `*.ts`) go un-tokenized-as-expression. `seekPast` jumps the scan position
 *  forward over a sugar span, resyncing line/col. */
export class Lexer {
  #src: string;
  #pos = 0;
  #line = 1;
  #col = 1;
  #buf: Token[] = [];

  constructor(src: string) {
    this.#src = src;
  }

  /** Next token, without consuming it (buffered). */
  peek(): Token {
    if (this.#buf.length === 0) this.#buf.push(this.#lexOne());
    return this.#buf[0]!;
  }

  /** Second buffered token. Only safe in expression context (call argument
   *  lists); never at a term boundary, where the second token could be
   *  sugar-only syntax. */
  peek2(): Token {
    while (this.#buf.length < 2) this.#buf.push(this.#lexOne());
    return this.#buf[1]!;
  }

  /** Consume and return the next token. */
  next(): Token {
    if (this.#buf.length > 0) return this.#buf.shift()!;
    return this.#lexOne();
  }

  /** Advance the scan position forward to `offset`, resyncing line/col by
   *  counting newlines in the skipped region, and drop the lookahead buffer.
   *  Used after lexSugarWords consumes a cmdcall span. Forward-only. */
  seekPast(offset: number): void {
    while (this.#pos < offset) {
      if (this.#src[this.#pos] === "\n") {
        this.#line++;
        this.#col = 1;
      } else {
        this.#col++;
      }
      this.#pos++;
    }
    this.#buf.length = 0;
  }

  #lexOne(): Token {
    const src = this.#src;
    const len = src.length;

    while (this.#pos < len) {
      const c = src[this.#pos]!;

      if (isSpace(c)) {
        this.#pos++;
        this.#col++;
        continue;
      }
      if (c === "\n") {
        const t: Token = { kind: "nl", text: "\n", offset: this.#pos, line: this.#line, col: this.#col };
        this.#pos++;
        this.#line++;
        this.#col = 1;
        return t;
      }
      if (c === "#") {
        // Comment to end of line (2.1). The LF that ends it is lexed on the
        // next call.
        while (this.#pos < len && src[this.#pos] !== "\n") {
          this.#pos++;
          this.#col++;
        }
        continue;
      }
      break;
    }

    const offset = this.#pos;
    const line = this.#line;
    const col = this.#col;

    if (this.#pos >= len) {
      return { kind: "eof", text: "", offset, line, col };
    }

    const c = src[this.#pos]!;

    if (isIdentStart(c)) {
      let j = this.#pos;
      while (j < len && isIdentPart(src[j])) j++;
      const text = src.slice(this.#pos, j);
      this.#pos = j;
      this.#col += j - offset;
      const kind = KEYWORDS.has(text) ? "kw" : "ident";
      const tok: Token = { kind, text, offset, line, col };
      if (kind === "ident") tok.identFollow = this.#classifyIdent(j);
      return tok;
    }

    if (isDigit(c) || (c === "-" && isDigit(src[this.#pos + 1]))) {
      // Number: -? digits ( . digits )? ( [eE] [+-]? digits )?
      // The fraction is taken only when "." is followed by a digit, so
      // `1..120` lexes as NUM(1) DOTDOT NUM(120) and `1.5` as NUM(1.5).
      let j = this.#pos;
      if (src[j] === "-") j++;
      while (j < len && isDigit(src[j])) j++;
      if (src[j] === "." && isDigit(src[j + 1])) {
        j++;
        while (j < len && isDigit(src[j])) j++;
      }
      if ((src[j] === "e" || src[j] === "E") &&
          (isDigit(src[j + 1]) || ((src[j + 1] === "+" || src[j + 1] === "-") && isDigit(src[j + 2])))) {
        j += 2;
        if (src[j] === "+" || src[j] === "-") j++;
        while (j < len && isDigit(src[j])) j++;
      }
      const text = src.slice(this.#pos, j);
      const num = Number(text);
      if (!Number.isFinite(num)) {
        fail(`invalid number "${text}"`, line, col,
          "numbers are decimal: -?digits(.digits)?([eE][+-]?digits)?");
      }
      this.#pos = j;
      this.#col += j - offset;
      return { kind: "num", text, value: num, offset, line, col };
    }

    if (c === "'" || c === '"') {
      const scan = lexQuotedString(src, this.#pos, line, col);
      this.#pos = scan.end;
      this.#line = scan.line;
      this.#col = scan.col;
      return { kind: "str", text: src.slice(offset, scan.end), value: scan.value, offset, line, col };
    }

    // Two-char punctuation before one-char.
    const two = src.slice(this.#pos, this.#pos + 2);
    const twoChar: Array<[string, TokenKind]> = [
      ["..", "dotdot"], ["==", "eqeq"], ["!=", "ne"], ["<=", "le"], [">=", "ge"],
    ];
    for (const [text, kind] of twoChar) {
      if (two === text) {
        this.#pos += 2;
        this.#col += 2;
        return { kind, text, offset, line, col };
      }
    }

    const oneChar: Array<[string, TokenKind]> = [
      ["(", "lparen"], [")", "rparen"], ["[", "lbracket"], ["]", "rbracket"],
      ["{", "lbrace"], ["}", "rbrace"], [",", "comma"], ["|", "pipe"], [";", "semi"],
      ["+", "plus"], ["=", "eq"], [".", "dot"], [":", "colon"], ["<", "lt"], [">", "gt"],
    ];
    for (const [text, kind] of oneChar) {
      if (c === text) {
        this.#pos++;
        this.#col++;
        return { kind, text, offset, line, col };
      }
    }

    // Sugar-word fallback: a character that is a valid bare-word character but
    // not an expression-token start (`/`, `*`, `.`, `@`, `%`, `&`, `^`, `~`,
    // `-` not before a digit, `!` not as `!=`, backtick, and all non-ASCII)
    // begins a "word" token -- a run of bare-word characters. The parser
    // routes word tokens (and leading dots) to a cmdcall; in expression
    // position they are errors. This is what lets `/usr/bin/env`, `./script`,
    // `--flag` and `*.ts` lex at all: the expression lexer would otherwise
    // reject them before the parser could decide they are sugar.
    if (isSugarWordChar(c)) {
      let j = this.#pos;
      while (j < len && isSugarWordChar(src[j]!)) j++;
      const text = src.slice(this.#pos, j);
      this.#pos = j;
      this.#col += j - offset;
      return { kind: "word", text, offset, line, col };
    }

    // Not a word character: `$` (rule 2.6.5) or a control character.
    if (c === "$") {
      return fail("unexpected '$'", line, col,
        "rule 2.6.5: '$' implies expansion, which sauce does not have; quote it to pass a literal '$'");
    }
    return fail(`control character U+${c.charCodeAt(0).toString(16).padStart(4, "0")} is not allowed in source`,
      line, col, "control bytes are never source text; use escapes inside strings");
  }

  /** Raw-source look after an ident (offset j): skip spaces/tabs/CR (never a
   *  newline -- that would be a separate statement), then classify. Cannot
   *  fail: it reads at most a couple of characters and throws nothing. */
  #classifyIdent(j: number): "eq" | "lparen" | "free" {
    const src = this.#src;
    let k = j;
    while (k < src.length && isSpace(src[k]!)) k++;
    const c = src[k];
    if (c === "(") return "lparen";
    if (c === "=" && src[k + 1] !== "=") return "eq";
    return "free";
  }
}

// ── Sugar-mode word scanner (rule 2.6) ─────────────────────────────────────

export interface SugarScan {
  argv: string[];
  /** Each word's ORIGINAL SOURCE text (quotes and escapes intact), in argv
   *  order. C1: the evaluator parses these rejoined with single spaces when
   *  the head names a visible variable, and the source form is what keeps a
   *  quoted word a string -- `x + "5"` must not become `x + 5`. */
  words: string[];
  /** Offset of the delimiter that ended the word list (or src.length at EOF).
   *  The caller seeks its token stream to the first token at/after this. */
  end: number;
  /** The recognized redirect tokens in this span (the REDIRECT_ALLOWLIST
   *  set), in source order: "2>&1", "2>/dev/null", ">/dev/null",
   *  "1>/dev/null". They are OPERATORS, never argv. Empty for the
   *  overwhelming majority of calls. */
  redirects: string[];
}

/** Redirect-shaped bare words (test-flight-3 defect 5): `2>&1`, `2>&-`,
 *  `>f`, `>>f`, `<f`, `&>f`, `>&N` and any `N>&M` permutation are shell
 *  redirects. Passed through as argv they would run the program with stray
 *  arguments and LOOK like it worked -- the silent-wrong-answer class. The
 *  allowlist (REDIRECT_ALLOWLIST) carves exactly four tokens out of this
 *  refusal -- the rest still refuse at the sugar word (the rule-2.6.5 `$`
 *  refusal's shape), at parse time, so no program is ever started with a
 *  redirect argument. Quoted words are data and never reach this check: `echo "a > b"` passes `a > b` through untouched. */
const REDIRECT_SHAPES: readonly RegExp[] = [
  /^>/, // >f, >>f, >>>f, >
  /^</, // <f, <<f (a heredoc shape), <
  /^&>/, // &>f, &>
  /^[0-9]*>&[0-9-]*$/, // 2>&1, 2>&-, >&1, >&-, 1>&2 (any N>&M permutation)
  /^[0-9]+[<>]/, // 2>f, 2>>f, 2<f (an fd straight at a target)
];

/** True when a bare word is redirect-shaped (the shapes above). */
function isRedirectShapedWord(word: string): boolean {
  return REDIRECT_SHAPES.some((re) => re.test(word));
}

/** The redirect allowlist: `2>&1` maps to the exec envelope's merge: true;
 *  `2>/dev/null` makes the command's value its stdout string; `>/dev/null`
 *  and `1>/dev/null` discard stdout, making the value the stderr string (the
 *  symmetric reading -- an assumption, not stated anywhere). Exactly these
 *  four tokens, UNQUOTED, in a sugar command's word span; quoted forms are
 *  data. File redirection is out of scope: every other redirect shape
 *  refuses, and no file redirect is ever allowed. */
const REDIRECT_ALLOWLIST: ReadonlySet<string> = new Set([
  "2>&1",
  "2>/dev/null",
  ">/dev/null",
  "1>/dev/null",
]);

/** Ruling A: does another sugar word follow the quoted
 *  lexeme that ends at `end`? A quoted lexeme IN EXPRESSION POSITION (a
 *  binding's RHS or a group's contents) is a string value -- `s = "hello"`
 *  binds "hello", `"" + "a"` concatenates -- UNLESS another word follows
 *  it: `"ls" -la` is still a word list (rule 2.6.2), so the run stays a
 *  command call. A raw-source look that cannot fail, the same shape as the
 *  lexer's identFollow. The `+` is the one sugar-word character that is
 *  NOT a continuation: it is the concatenation operator, and the ruling's
 *  `s = "a" + "b"` -> "ab" turns on that. */
export function sugarWordsFollow(src: string, end: number): boolean {
  let i = end;
  while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\r")) i++;
  const c = src[i];
  if (c === undefined) return false; // EOF: nothing follows
  if (c === "'" || c === '"') return true; // another quoted word
  if (c === "+") return false; // concatenation, not an argument word
  return isSugarWordChar(c);
}

/** The refusal's hint: names the allowed set -- the four redirect tokens
 *  sauce recognizes -- and says file redirection is out of scope, pointing
 *  the output-file intent at the write builtin. */
const REDIRECT_HINT =
  "sauce recognizes exactly four redirect tokens in a command call -- " +
  "`2>&1` (merge stderr into stdout), `2>/dev/null` (the value is stdout), " +
  "`>/dev/null` and `1>/dev/null` (the value is stderr); file redirection is " +
  "out of scope -- write output files with the write builtin, and capture " +
  "instead of redirecting by binding the exec record (r.stdout / r.stderr)";

/** True when `c` continues a BARE word. Everything except: C0 controls, the
 *  statement delimiters (| ; LF), the rule-2.6.4 brackets and comma, `$`
 *  (rule 2.6.5), `#` (comment start), and quotes. `=`, `.`, `:`, `>`, `<`,
 *  `+`, `*`, `?`, `@`, `%`, `!`, `&`, `^`, `~`, `-`, `/`, `\` and all
 *  non-ASCII are ordinary word characters -- a bare `*.ts` is the literal
 *  argument `*.ts` (rule 2.6.3), `--short` and `FOO=bar` are single words.
 *  A word that happens to be redirect-SHAPED is refused by lexSugarWords
 *  (the shapes above), not by this predicate. */
function isSugarWordChar(c: string): boolean {
  const u = c.charCodeAt(0);
  if (u <= 0x20) return false; // C0 controls AND space (whitespace delimits words)
  if (u === 0x7c) return false; // |
  if (u === 0x3b) return false; // ;
  if (u === 0x5b || u === 0x5d) return false; // [ ]
  if (u === 0x28 || u === 0x29) return false; // ( )
  if (u === 0x7b || u === 0x7d) return false; // { }
  if (u === 0x2c) return false; // ,
  if (u === 0x24) return false; // $
  if (u === 0x23) return false; // #
  if (u === 0x27 || u === 0x22) return false; // ' "
  return true;
}

/** Lex one cmdcall's words starting at `start` (the first word's offset).
 *  Stops at the first statement delimiter (| ; LF } ) ] EOF -- rule 2.6.2)
 *  or at an unquoted bracket/comma, which is a rule-2.6.4 error: brackets are
 *  syntax, so they can never be part of a command's arguments. The one
 *  exception is a comma inside a CALL'S ARGUMENT LIST (`opts.stopAtComma`):
 *  there ',' is the argument separator -- syntax -- so a sugar stage's word
 *  list ENDS at it instead of refusing (pipelines parse as call arguments).
 *  Allowlisted redirect tokens (REDIRECT_ALLOWLIST) are collected into
 *  `redirects`, never argv; every other redirect shape refuses. Throws
 *  SauceParseError
 *  for `$` in a bare word (rule 2.6.5), for a non-allowlisted redirect-shaped
 *  bare word (test-flight-3 defect 5), for control characters, and for
 *  unterminated/invalid quoted words. */
export function lexSugarWords(
  src: string,
  start: number,
  line0: number,
  col0: number,
  opts?: { stopAtComma?: boolean },
): SugarScan {
  const len = src.length;
  let i = start;
  let line = line0;
  let col = col0;
  const argv: string[] = [];
  const words: string[] = [];
  const redirects: string[] = [];

  while (true) {
    while (i < len && isSpace(src[i]!)) {
      i++;
      col++;
    }
    if (i >= len) break; // EOF delimiter (rule 2.6.2)

    const c = src[i]!;
    if (c === "\n" || c === "|" || c === ";" || c === "}" || c === ")" || c === "]") {
      break; // statement delimiters (rule 2.6.2)
    }
    if (c === "," && opts?.stopAtComma === true) {
      break; // the call-argument boundary: ',' is the separator there
    }
    if (c === "[" || c === "(" || c === "{" || c === ",") {
      fail(`unquoted '${c}' in command arguments`, line, col,
        "rule 2.6.4: brackets and commas are syntax, not argument content -- quote them " +
        "(e.g. \"[\"), or end the command and start a new statement with a newline or ';'");
    }
    if (c === "$") {
      fail("'$' is not legal in a bare word", line, col,
        "rule 2.6.5: '$' would imply expansion; quote the argument to pass a literal '$'");
    }
    if (c === "#") {
      while (i < len && src[i] !== "\n") {
        i++;
        col++;
      }
      continue; // the LF (if any) is the next delimiter
    }
    if (c.charCodeAt(0) < 0x20) {
      fail(`control character U+${c.charCodeAt(0).toString(16).padStart(4, "0")} is not allowed in source`,
        line, col, "control bytes are never source text; use escapes inside strings");
    }
    if (c === "'" || c === '"') {
      const scan = lexQuotedString(src, i, line, col);
      argv.push(scan.value as string);
      words.push(src.slice(i, scan.end));
      line = scan.line;
      col = scan.col;
      i = scan.end;
      continue;
    }
    // Bare word.
    const wordStart = i;
    const wordLine = line;
    const wordCol = col;
    while (i < len && isSugarWordChar(src[i]!)) {
      i++;
      col++;
    }
    const word = src.slice(wordStart, i);
    if (isRedirectShapedWord(word)) {
      if (REDIRECT_ALLOWLIST.has(word)) {
        // An allowlisted token: an exec-door OPERATOR, recognized and
        // stripped -- it never reaches argv.
        redirects.push(word);
        continue;
      }
      // A redirect-shaped bare word outside the allowlist: refuse at the
      // word, before any spawn (test-flight-3 defect 5). File redirection
      // is out of scope; the hint names the allowed set.
      fail(`'${word}' is a shell redirect shape, and file redirection is out of scope`, wordLine, wordCol, REDIRECT_HINT);
    }
    argv.push(word);
    words.push(word);
  }

  return { argv, words, end: i, redirects };
}