import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfAnnotation, endOfCharLiteral, endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Java tokenizer over the shared clike scanner.
 *
 * `//` to EOL; `/*…*​/` to its closer, not nested. `"…"` is escaped and
 * splices across newlines; a text block degrades to an empty string plus
 * the normal scan. Char literals take one character or escape. `@name(…)`
 * is one decorator run with at most one paren group.
 *
 * Keywords are case-sensitive. true/false boolean, null null, primitives
 * type, Capitalized names type, other reserved words keyword. `::` marks a
 * member position; `->` is a lambda arrow. Numbers: legacy 0NNN octal, `_`
 * separators, L/l/F/f/D/d suffixes, no leading-dot float.
 */
export function tokenizeJava(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) =>
      ctx.text[ctx.at] === "@" && IDENT_START_RE.test(ctx.text[ctx.at + 1] ?? "")
        ? { type: "decorator", end: endOfAnnotation(ctx.text, ctx.at, JAVA_ANNOTATION_SKIP, IDENT_RE) }
        : null,
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    literals: [
      { type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) },
      { type: "string", scan: (t, i) => (t[i] === "'" ? endOfCharLiteral(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: new Set(["..."]), two: JAVA_TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "::"]),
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

/** What the annotation scan skips inside its paren group. */
const JAVA_ANNOTATION_SKIP = { charLiteral: true, lineComments: true };

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Two-char operators, including the lambda arrow. */
const JAVA_TWO_CHAR_OPS = new Set(["::", "==", "!=", "<=", ">=", "&&", "||", "->"]);

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "interface", "enum", "record", "extends", "implements"]);

/** Primitives read as types. */
const PRIMITIVES: ReadonlySet<string> = new Set([
  "boolean",
  "byte",
  "char",
  "double",
  "float",
  "int",
  "long",
  "short",
  "void",
]);

/** Reserved words, minus booleans, null, and the primitives. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "assert",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "interface",
  "native",
  "new",
  "package",
  "permits",
  "private",
  "protected",
  "public",
  "record",
  "return",
  "sealed",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "volatile",
  "while",
  "yield",
  "yields",
]);

const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|0[0-7](?:[0-7_]*[0-7])?|(?:0|[1-9](?:\d|_\d)*)(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)[lLfFdD]?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^[lLfFdD](?![\w])/;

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

/** Registry entry. */
export const JAVA_SYNTAX: SyntaxDef = {
  lang: "java",
  tokenize: tokenizeJava,
  extensions: ["java"],
};
