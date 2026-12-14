import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfAnnotation, endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Dart tokenizer over the shared clike scanner.
 *
 * `"""…"""`/`'''…'''` are multiline strings to the next same triple; `"…"`
 * and `'…'` are escaped and splice; a glued `r` opens a raw string.
 * Interpolation stays inside the run. `@name(…)` is a decorator.
 *
 * true/false boolean, null null, only `void` is a primitive; Capitalized
 * names are types. `.`/`?.` mark member positions; `??=`, `?..`, `...` and
 * `=>` are single runs. Numbers: lowercase 0x hex, decimal and exponent
 * floats, no octal, no binary, no suffixes.
 */
export function tokenizeDart(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) =>
      ctx.text[ctx.at] === "@" && IDENT_START_RE.test(ctx.text[ctx.at + 1] ?? "")
        ? { type: "decorator", end: endOfAnnotation(ctx.text, ctx.at, { bothQuotes: true, lineComments: true }, IDENT_RE) }
        : null,
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    literals: [
      {
        type: "string",
        scan: (t, i) => {
          const triple = t.slice(i, i + 3);
          if (triple !== '"""' && triple !== "'''") return -1;
          const end = t.indexOf(triple, i + 3);
          return end === -1 ? t.length : end + 3;
        },
      },
      { type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    word: (word, t, end) => {
      const quote = t[end];
      if (word !== "r" || (quote !== '"' && quote !== "'")) return null;
      // A raw triple runs to the same triple; the single form has no
      // escapes and stops at its quote or the newline.
      if (t[end + 1] === quote && t[end + 2] === quote) {
        const triple = t.slice(end, end + 3);
        const closer = t.indexOf(triple, end + 3);
        return { type: "string", end: closer === -1 ? t.length : closer + 3 };
      }
      let j = end + 1;
      while (j < t.length) {
        const d = t[j]!;
        if (d === "\n" || d === "\r") break;
        if (d === quote) {
          j++;
          break;
        }
        j++;
      }
      return { type: "string", end: j };
    },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "?."]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["null"]),
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      decl: DECL_KW,
      capitalized: true,
      fnPeek: true,
    },
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "mixin", "extension", "enum", "typedef", "implements", "extends"]);

/** Three-char operators: null-assign, null-aware cascade, spread. */
const THREE_CHAR_OPS = new Set(["??=", "?..", "..."]);

/** Two-char operators; `?.` marks a member position. */
const TWO_CHAR_OPS = new Set(["?.", "??", "..", "=>", "==", "!=", "<=", ">=", "&&", "||"]);

/** Numbers: lowercase 0x hex, decimal and exponent floats, no suffixes. */
const NUM_OK_RE = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && text[i + 1] === "x") {
    i += 2;
    while (i < n && /[0-9a-fA-F]/.test(text[i]!)) i++;
    return i;
  }
  while (i < n && /[0-9]/.test(text[i]!)) i++;
  if (text[i] === "." && /[0-9]/.test(text[i + 1] ?? "")) {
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

/** Type keywords. */
const PRIMITIVES: ReadonlySet<string> = new Set(["void"]);

/** Reserved words, minus booleans, null and void. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "covariant",
  "deferred",
  "default",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "extension",
  "external",
  "factory",
  "final",
  "finally",
  "for",
  "get",
  "hide",
  "if",
  "implements",
  "import",
  "in",
  "interface",
  "is",
  "late",
  "library",
  "mixin",
  "new",
  "on",
  "operator",
  "part",
  "required",
  "rethrow",
  "return",
  "set",
  "show",
  "static",
  "super",
  "switch",
  "sync",
  "this",
  "throw",
  "try",
  "typedef",
  "var",
  "while",
  "with",
  "yield",
]);

/** Registry entry. */
export const DART_SYNTAX: SyntaxDef = {
  lang: "dart",
  tokenize: tokenizeDart,
  extensions: ["dart"],
};
