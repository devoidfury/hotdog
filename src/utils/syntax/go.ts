import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Go tokenizer over the shared clike scanner.
 *
 * `//` to EOL, `/*…*​/` to its closer, not nested; comments do not clear
 * dot/prevDecl. Backtick strings are raw; `"…"` and `'…'` (strings and
 * runes) are escaped and splice.
 *
 * Predeclared types are types; reserved words are keywords; a name after
 * `func` or before `(` is a function; Capitalized names are types. `:=`,
 * `<-` and `->` are single runs; `.` marks a member position. Numbers:
 * 0x/0b/0o and legacy leading-zero octal, exponent floats; `_` separators
 * are not scanned into a literal.
 */
export function tokenizeGo(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    commentsSettle: false,
    literals: [
      {
        type: "string",
        scan: (t, i) => {
          if (t[i] !== "`") return -1;
          const end = t.indexOf("`", i + 1);
          return end === -1 ? t.length : end + 1;
        },
      },
      { type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE, dotLed: true },
    operators: { two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set(["."]),
    keywords: {
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      fnAfter: "func",
      capitalized: true,
      fnPeek: true,
    },
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Two-char operators, with `->` kept as one run for display. */
const TWO_CHAR_OPS = new Set([":=", "<-", "->"]);

/** Radix forms and exponent floats; `_` separators are not scanned. */
const NUM_OK_RE = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;

const isNumberStart = (c: string, next: string | undefined): boolean =>
  /[0-9]/.test(c) || (c === "." && next !== undefined && /[0-9]/.test(next));

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbBoO]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F]/.test(text[i]!)) i++;
    return i;
  }
  while (i < n && /[0-9]/.test(text[i]!)) i++;
  if (text[i] === ".") {
    i++;
    while (i < n && /[0-9]/.test(text[i]!)) i++;
  }
  if (text[i] === "e" || text[i] === "E") {
    let j = i + 1;
    if (text[j] === "+" || text[j] === "-") j++;
    if (/[0-9]/.test(text[j] ?? "")) {
      i = j;
      while (i < n && /[0-9]/.test(text[i]!)) i++;
    }
  }
  return i;
}

/** Predeclared types. */
const PRIMITIVES: ReadonlySet<string> = new Set([
  "any",
  "bool",
  "byte",
  "comparable",
  "complex64",
  "complex128",
  "error",
  "float32",
  "float64",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "rune",
  "string",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
]);

/** Reserved words. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "break",
  "case",
  "chan",
  "const",
  "continue",
  "default",
  "defer",
  "else",
  "fallthrough",
  "for",
  "func",
  "go",
  "goto",
  "if",
  "import",
  "interface",
  "map",
  "package",
  "range",
  "return",
  "select",
  "struct",
  "switch",
  "type",
  "var",
]);

/** Registry entry. */
export const GO_SYNTAX: SyntaxDef = {
  lang: "go",
  tokenize: tokenizeGo,
  extensions: ["go"],
};
