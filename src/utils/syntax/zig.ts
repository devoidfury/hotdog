import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * Zig tokenizer over the shared clike scanner.
 *
 * `//` to EOL; there is no block comment. A `\\` line is a raw multiline
 * string run to EOL. `"…"` and `'…'` are escaped and splice. `@import`,
 * `@as` and similar are one function run.
 *
 * Predeclared types are types, true/false boolean, null/undefined null,
 * reserved words keywords; struct/enum/union make the next word a type; a
 * name after `fn` or before `(` is a function. Compound assignments and the
 * wrapping/saturating pairs are single runs; `.*` marks a member position.
 * Numbers: hex/octal/binary with `_`, exponent floats, hex floats.
 */
export function tokenizeZig(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      if (t[at] === "\\" && t[at + 1] === "\\") {
        let j = at;
        while (j < t.length && t[j] !== "\n" && t[j] !== "\r") j++;
        return { type: "string", end: j };
      }
      if (t[at] === "@" && IDENT_START_RE.test(t[at + 1] ?? "")) {
        let j = at + 1;
        while (j < t.length && IDENT_RE.test(t[j]!)) j++;
        return { type: "fn", end: j };
      }
      return null;
    },
    lineComments: ["//"],
    literals: [{ type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) }],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { four: FOUR_CHAR_OPS, three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", ".*"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["null", "undefined"]),
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "fn",
      capitalized: true,
      fnPeek: true,
    },
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["struct", "enum", "union"]);

/** The four-char saturating shift-and-assign. */
const FOUR_CHAR_OPS = new Set(["<<|="]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["+%=", "-%=", "*%=", "+|=", "-|=", "*|=", "<<=", ">>=", "<<|"]);

/** Two-char operators; `.*` marks a member position. */
const TWO_CHAR_OPS = new Set([
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
  ">>",
  "+%",
  "-%",
  "*%",
  "+|",
  "-|",
  "*|",
  "==",
  "!=",
  "<=",
  ">=",
  "=>",
  "..",
  ".*",
  ".?",
  "++",
  "||",
]);

/** Numbers: hex/octal/binary with `_`, exponent floats, hex floats with a
 * fractional mantissa. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?(?:\.[0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?)?(?:[pP][+-]?\d(?:[\d_]*\d)?)?|0[oO][0-7](?:[0-7_]*[0-7])?|0[bB][01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXoObB]/.test(text[i + 1] ?? "")) {
    const radix = text[i + 1]!;
    i += 2;
    if (radix === "x" || radix === "X") {
      while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
      if (text[i] === "." && /[0-9a-fA-F]/.test(text[i + 1] ?? "")) {
        i++;
        while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
      }
      if (text[i] === "p" || text[i] === "P") {
        let j = i + 1;
        if (text[j] === "+" || text[j] === "-") j++;
        if (/[0-9]/.test(text[j] ?? "")) {
          i = j;
          while (i < n && /[0-9_]/.test(text[i]!)) i++;
        }
      }
      return i;
    }
    const digits = radix === "o" || radix === "O" ? /[0-7_]/ : /[01_]/;
    while (i < n && digits.test(text[i]!)) i++;
    return i;
  }
  while (i < n && /[0-9_]/.test(text[i]!)) i++;
  if (text[i] === "." && /[0-9]/.test(text[i + 1] ?? "")) {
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
  return i;
}

const PRIMITIVES: ReadonlySet<string> = new Set([
  "anyerror",
  "anyopaque",
  "bool",
  "c_char",
  "c_int",
  "c_long",
  "c_longdouble",
  "c_longlong",
  "c_short",
  "c_uint",
  "c_ulong",
  "c_ulonglong",
  "c_ushort",
  "comptime_float",
  "comptime_int",
  "f128",
  "f16",
  "f32",
  "f64",
  "f80",
  "i128",
  "i16",
  "i32",
  "i64",
  "i8",
  "isize",
  "noreturn",
  "type",
  "u128",
  "u16",
  "u32",
  "u64",
  "u8",
  "usize",
  "void",
]);

const KEYWORDS: ReadonlySet<string> = new Set([
  "addrspace",
  "align",
  "allowzero",
  "and",
  "anyframe",
  "anytype",
  "asm",
  "bitpack",
  "break",
  "callconv",
  "catch",
  "comptime",
  "const",
  "continue",
  "defer",
  "else",
  "enum",
  "errdefer",
  "error",
  "export",
  "extern",
  "fn",
  "for",
  "if",
  "inline",
  "linksection",
  "noalias",
  "noinline",
  "nosuspend",
  "opaque",
  "or",
  "orelse",
  "pub",
  "resume",
  "return",
  "struct",
  "suspend",
  "switch",
  "test",
  "threadlocal",
  "try",
  "union",
  "unreachable",
  "var",
  "volatile",
  "while",
]);

/** Registry entry. */
export const ZIG_SYNTAX: SyntaxDef = {
  lang: "zig",
  tokenize: tokenizeZig,
  extensions: ["zig"],
};
