import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfAnnotation, endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Groovy tokenizer over the shared clike scanner.
 *
 * `"""…"""`/`'''…'''` are multiline strings; `"…"`/`'…'` both honor escapes
 * and splice. Interpolation stays inside the run. `@name(…)` is a decorator;
 * inside it both quote forms and block comments are skipped.
 *
 * true/false boolean, null null, primitives type, Capitalized names type.
 * `==~` and `..<` are single runs; `.`, `?.` and `::` mark member positions.
 * Numbers: hex/binary with `_`, exponent floats, L/I/G/BD/F/D suffixes.
 */
export function tokenizeGroovy(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) =>
      ctx.text[ctx.at] === "@" && IDENT_START_RE.test(ctx.text[ctx.at + 1] ?? "")
        ? { type: "decorator", end: endOfAnnotation(ctx.text, ctx.at, { bothQuotes: true }, IDENT_RE) }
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
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "?.", "::"]),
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
const DECL_KW = new Set(["class", "interface", "trait", "enum", "extends", "implements"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["==~", "..<"]);

/** Two-char operators; `?.` and `::` mark member positions. */
const TWO_CHAR_OPS = new Set(["**", "?.", "::", "?:", "=~", "!~", "->", "==", "!=", "<=", ">=", "&&", "||", ".."]);

/** Numbers: hex/binary with `_`, exponent floats, L/I/G/BD/F/D suffixes. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)(?:[bB][dD]|[lLiIgGfFdD])?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^(?:[bB][dD]|[lLiIgGfFdD])(?![\w])/;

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
  "as",
  "assert",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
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
  "in",
  "instanceof",
  "interface",
  "new",
  "package",
  "return",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "trait",
  "transient",
  "try",
  "volatile",
  "while",
]);

/** Registry entry. */
export const GROOVY_SYNTAX: SyntaxDef = {
  lang: "groovy",
  tokenize: tokenizeGroovy,
  extensions: ["groovy", "gradle"],
  basenames: ["Jenkinsfile"],
};
