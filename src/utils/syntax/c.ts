import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * C tokenizer over the shared clike scanner.
 *
 * A line-leading `#` is one preproc run to the line end. Comments do not
 * clear dot/prevDecl, so a member reading survives a comment after the dot.
 * `"…"` and `'…'` are escaped and splice across newlines; wide prefixes
 * (L, u, U, u8) join the string run.
 *
 * struct/union/enum make the next word a type; primitives are types;
 * Capitalized names are typedefs; a name before `(` is a function. `.` and
 * `->` mark member positions. Numbers: hex/binary/octal/decimal, exponent
 * floats, u/l/ll/f suffixes.
 */
export function tokenizeC(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at, lineStart } = ctx;
      if (t[at] !== "#" || !lineStart) return null;
      let j = at;
      while (j < t.length && t[j] !== "\n" && t[j] !== "\r") j++;
      return { type: "preproc", end: j, settle: false };
    },
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    commentsSettle: false,
    literals: [{ type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) }],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    word: (word, t, end) =>
      (t[end] === '"' || t[end] === "'") && STRING_PREFIXES.has(word)
        ? { type: "string", end: endOfEscapedString(t, end) }
        : null,
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE, dotLed: true },
    operators: { two: new Set(["->"]), one: OPERATOR_RE },
    member: new Set([".", "->"]),
    keywords: {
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

/** Prefixes glued to an opening quote. */
const STRING_PREFIXES = new Set(["L", "u", "U", "u8"]);

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["struct", "union", "enum"]);

/** Numbers: radix forms, octal, exponent floats, u/l/ll/f suffixes. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F]+[uUlL]*|0[bB][01]+[uUlL]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFuUlL]*)$/;

const isNumberStart = (c: string, next: string | undefined): boolean =>
  /[0-9]/.test(c) || (c === "." && next !== undefined && /[0-9]/.test(next));

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbB]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F]/.test(text[i]!)) i++;
    while (i < n && /[uUlL]/.test(text[i]!)) i++;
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
  while (i < n && /[fFuUlL]/.test(text[i]!)) i++;
  return i;
}

/** Primitives read as types. */
const PRIMITIVES: ReadonlySet<string> = new Set([
  "char",
  "double",
  "float",
  "int",
  "long",
  "short",
  "signed",
  "unsigned",
  "void",
  "_Bool",
]);

/** Reserved words. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "auto",
  "break",
  "case",
  "const",
  "continue",
  "default",
  "do",
  "else",
  "enum",
  "extern",
  "for",
  "goto",
  "register",
  "restrict",
  "return",
  "sizeof",
  "static",
  "struct",
  "switch",
  "typedef",
  "union",
  "volatile",
  "while",
]);

/** Registry entry. */
export const C_SYNTAX: SyntaxDef = {
  lang: "c",
  tokenize: tokenizeC,
  extensions: ["c", "h", "cu", "cuh", "glsl", "hlsl"],
};
