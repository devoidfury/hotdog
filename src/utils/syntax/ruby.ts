import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { absorbTrailingMark, endOfEscapedString, endOfLabelledHeredoc, scanIdent, tokenizeClike } from "./clike.ts";

/**
 * Ruby tokenizer over the shared clike scanner.
 *
 * `#` to EOL; a line-leading `=begin`…`=end` is one comment run. `"…"` and
 * `'…'` are escaped and splice; `<<LABEL`/`<<~LABEL` heredocs run to their
 * line-leading closer. `@ivar`, `@@cvar` and `$global` are variables; `:sym`
 * and `:"str"` are string runs; `?x` is a character literal.
 *
 * true/false boolean, nil null, class/module make the next word a type; a
 * name after `def` or before `(` is a function; a trailing `?`/`!` joins the
 * word. `::` marks a member position. Numbers: radix forms with `_`, 0o and
 * legacy 0NNN octal, exponent floats, r/i suffixes.
 */
export function tokenizeRuby(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at, lineStart } = ctx;
      const c = t[at]!;
      if (c === "=" && lineStart && t.startsWith("=begin", at) && !IDENT_RE.test(t[at + 6] ?? "")) {
        return { type: "comment", end: endOfBlockComment(t, at) };
      }
      if (c === "<" && t[at + 1] === "<") {
        const end = endOfLabelledHeredoc(t, at, IDENT_RE);
        return end === -1 ? null : { type: "string", end };
      }
      if ((c === "@" || c === "$")
        && (IDENT_START_RE.test(t[at + 1] ?? "") || (c === "@" && t[at + 1] === "@" && IDENT_START_RE.test(t[at + 2] ?? "")))) {
        let j = at + 1;
        if (t[j] === "@") j++;
        while (j < t.length && IDENT_RE.test(t[j]!)) j++;
        return { type: "variable", end: j };
      }
      if (c === ":" && (IDENT_START_RE.test(t[at + 1] ?? "") || t[at + 1] === '"' || t[at + 1] === "'")) {
        const j = t[at + 1] === '"' || t[at + 1] === "'"
          ? endOfEscapedString(t, at + 1)
          : absorbTrailingMark(t, scanIdent(t, at + 1, IDENT_RE));
        return { type: "string", end: j };
      }
      if (c === "?") {
        const end = endOfCharLiteral(t, at);
        return end === -1 ? null : { type: "string", end };
      }
      return null;
    },
    lineComments: ["#"],
    literals: [{ type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) }],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    wordMarks: (t, end) => absorbTrailingMark(t, end),
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "::"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["nil"]),
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "def",
      capitalized: true,
      fnPeek: true,
    },
  });
}

/** `=begin`…`=end` block comment. */
function endOfBlockComment(text: string, from: number): number {
  let line = from + 6; // spend the opener word; its line tail is comment too
  while (line < text.length) {
    const nl = text.indexOf("\n", line);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    let k = line;
    while (k < lineEnd && (text[k] === " " || text[k] === "\t")) k++;
    if (text.startsWith("=end", k) && !IDENT_RE.test(text[k + 4] ?? "")) return k + 4;
    line = lineEnd;
  }
  return text.length;
}


/** `?x` character literal; -1 when `?` is not a literal. */
function endOfCharLiteral(text: string, from: number): number {
  let j = from + 1;
  if (text[j] === "\\") {
    if (text[j + 1] === "u") {
      let k = j + 2;
      while (k < text.length && k < j + 6 && /[0-9a-fA-F]/.test(text[k]!)) k++;
      j = k;
    } else {
      j += 2;
    }
  } else if (j < text.length) {
    j++;
  } else {
    return -1;
  }
  return IDENT_RE.test(text[j] ?? "") ? -1 : j;
}



const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "module"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["<=>", "===", "..."]);

/** Two-char operators; `::` marks a member position. */
const TWO_CHAR_OPS = new Set(["=>", "**", "::", "==", "!=", "=~", "!~", "<=", ">=", "&&", "||", "..", "&:", "->"]);

/** Numbers: radix forms with `_`, 0o and legacy 0NNN octal, exponent
 * floats, r/i suffixes. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|0[oO][0-7](?:[0-7_]*[0-7])?|0[0-7](?:[0-7_]*[0-7])?|(?:0|[1-9](?:\d|_\d)*)(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)[ri]?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^[ri](?![\w])/;

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbBoO]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
    return i;
  }
  while (i < n && /[0-9_]/.test(text[i]!)) i++;
  if (text[i] === "." && /[0-9_]/.test(text[i + 1] ?? "")) {
    i++;
    while (i < n && /[0-9_]/.test(text[i]!)) i++;
  }
  if (text[i] === "e" || text[i] === "E") {
    let j = i + 1;
    if (text[j] === "+" || text[j] === "-") j++;
    if (/[0-9]/.test(text[j] ?? "")) {
      i = j;
      while (i < n && /[0-9_]/.test(text[i]!)) i++;
    }
  }
  const suffix = NUM_SUFFIX_RE.exec(text.slice(i));
  if (suffix) i += suffix[0].length;
  return i;
}

const KEYWORDS: ReadonlySet<string> = new Set([
  "__ENCODING__",
  "__LINE__",
  "BEGIN",
  "END",
  "alias",
  "and",
  "begin",
  "break",
  "case",
  "class",
  "def",
  "defined?",
  "do",
  "else",
  "elsif",
  "end",
  "ensure",
  "for",
  "if",
  "in",
  "module",
  "next",
  "not",
  "redo",
  "rescue",
  "retry",
  "return",
  "self",
  "super",
  "then",
  "undef",
  "unless",
  "until",
  "when",
  "while",
  "yield",
]);

/** Registry entry. */
export const RUBY_SYNTAX: SyntaxDef = {
  lang: "ruby",
  tokenize: tokenizeRuby,
  extensions: ["rb", "gemspec"],
};
