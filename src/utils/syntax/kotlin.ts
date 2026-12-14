import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfAnnotation, endOfCharLiteral, endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Kotlin tokenizer over the shared clike scanner.
 *
 * Block comments nest; `//` runs to EOL. `"""…"""` is a raw string to the
 * next triple quote; `"…"` is escaped and splices; interpolation stays
 * inside the run. Char literals take one character or escape. `@name(…)`
 * is a decorator with one paren group.
 *
 * true/false boolean, null null; a name after `fun` or before `(` is a
 * function; Capitalized names are types. No primitive set. `===`/`!==` are
 * single runs; `.`, `?.` and `::` mark member positions. Numbers: hex/binary
 * with `_`, exponent floats, no octal, no leading-dot float.
 */
export function tokenizeKotlin(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) =>
      ctx.text[ctx.at] === "@" && IDENT_START_RE.test(ctx.text[ctx.at + 1] ?? "")
        ? {
            type: "decorator",
            end: endOfAnnotation(ctx.text, ctx.at, { charLiteral: true, lineComments: true, nestedBlock: true }, IDENT_RE),
          }
        : null,
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/", nested: true },
    literals: [
      {
        type: "string",
        scan: (t, i) => {
          if (t[i] !== '"' || t[i + 1] !== '"' || t[i + 2] !== '"') return -1;
          const end = t.indexOf('"""', i + 3);
          return end === -1 ? t.length : end + 3;
        },
      },
      { type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) },
      { type: "string", scan: (t, i) => (t[i] === "'" ? endOfCharLiteral(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: new Set(["===", "!=="]), two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "?.", "::"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["null"]),
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "fun",
      capitalized: true,
      fnPeek: true,
    },
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "interface", "object", "typealias"]);

/** Two-char operators; `?.` and `::` mark member positions. */
const TWO_CHAR_OPS = new Set(["::", "?.", "?:", "!!", "->", "==", "!=", "<=", ">=", "&&", "||", ".."]);

/** Numbers: hex/binary with `_`, exponent floats, u/U/l/L/f/F suffixes. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)(?:[uU][lL]?|[lL][uU]?|[fF])?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^(?:[uU][lL]?|[lL][uU]?|[fF])(?![\w])/;

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbB]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
  } else {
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
  }
  const suffix = NUM_SUFFIX_RE.exec(text.slice(i));
  if (suffix) i += suffix[0].length;
  return i;
}

/** Reserved words, minus booleans and null. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "actual",
  "annotation",
  "as",
  "break",
  "by",
  "catch",
  "class",
  "companion",
  "const",
  "continue",
  "crossinline",
  "data",
  "do",
  "dynamic",
  "else",
  "enum",
  "expect",
  "external",
  "final",
  "finally",
  "for",
  "fun",
  "if",
  "import",
  "in",
  "infix",
  "init",
  "inline",
  "inner",
  "interface",
  "internal",
  "is",
  "lateinit",
  "noinline",
  "object",
  "open",
  "operator",
  "out",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "reified",
  "return",
  "sealed",
  "super",
  "suspend",
  "tailrec",
  "this",
  "throw",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "vararg",
  "when",
  "where",
  "while",
]);

/** Registry entry. */
export const KOTLIN_SYNTAX: SyntaxDef = {
  lang: "kotlin",
  tokenize: tokenizeKotlin,
  extensions: ["kt", "kts"],
};
