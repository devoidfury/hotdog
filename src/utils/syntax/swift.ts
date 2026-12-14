import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfAnnotation, endOfCharLiteral, endOfEscapedString, skipWs, tokenizeClike } from "./clike.ts";

/**
 * Swift tokenizer over the shared clike scanner.
 *
 * Block comments nest; `//` runs to EOL. `#"""…"""#`/`#"…"#` are raw
 * strings with hash-delimited closers; `"""…"""` skips escaped quotes in
 * its closer scan; `"…"` is escaped and splices. A `#` not glued to a quote
 * stays plain (`#if`). `@name(…)` is a decorator.
 *
 * true/false boolean, nil null, no lowercase primitives; a name after
 * `func` or before `(` is a function, as is `init`/`init?`/`init!` before
 * a paren. `.`/`?.` mark member positions. Numbers: hex/octal/binary with
 * `_`, exponent floats, hex floats with a `p` exponent.
 */
export function tokenizeSwift(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      if (t[at] === "@" && IDENT_START_RE.test(t[at + 1] ?? "")) {
        return {
          type: "decorator",
          end: endOfAnnotation(t, at, { charLiteral: true, lineComments: true, nestedBlock: true }, IDENT_RE),
        };
      }
      if (t[at] !== "#") return null;
      let k = at + 1;
      while (t[k] === "#") k++;
      return t[k] === '"' ? { type: "string", end: endOfHashRaw(t, at) } : null;
    },
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/", nested: true },
    literals: [
      {
        type: "string",
        scan: (t, i) => {
          if (t[i] !== '"' || t[i + 1] !== '"' || t[i + 2] !== '"') return -1;
          let j = i + 3;
          while (j < t.length) {
            const d = t[j]!;
            if (d === "\\") {
              j += 2;
              continue;
            }
            if (d === '"' && t[j + 1] === '"' && t[j + 2] === '"') return j + 3;
            j++;
          }
          return t.length;
        },
      },
      { type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) },
      { type: "string", scan: (t, i) => (t[i] === "'" ? endOfCharLiteral(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "?."]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["nil"]),
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "func",
      capitalized: true,
      fnPeek: true,
      hook: (word, after, ctx) =>
        word === "init" ? (isInitHead(ctx.text, after) ? "fn" : undefined) : undefined,
    },
  });
}

/** Hash-delimited raw string; the hash count picks the closer. */
function endOfHashRaw(text: string, from: number): number {
  let k = 0;
  while (text[from + k] === "#") k++;
  const q = from + k; // the first opening quote
  const multiline = text[q + 1] === '"' && text[q + 2] === '"';
  const closer = (multiline ? '"""' : '"') + "#".repeat(k);
  let j = q + (multiline ? 3 : 1);
  while (j < text.length) {
    if (!multiline && (text[j] === "\n" || text[j] === "\r")) return j;
    if (text.startsWith(closer, j)) return j + closer.length;
    j++;
  }
  return text.length;
}

/** `init`, `init?` or `init!` followed by a paren. */
function isInitHead(text: string, from: number): boolean {
  let j = skipWs(text, from);
  if (text[j] === "?" || text[j] === "!") j = skipWs(text, j + 1);
  return text[j] === "(";
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set([
  "class",
  "struct",
  "enum",
  "protocol",
  "extension",
  "actor",
  "typealias",
  "associatedtype",
]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["...", "..<", "??=", "&<<", "&>>"]);

/** Two-char operators; `?.` marks a member position. */
const TWO_CHAR_OPS = new Set([
  "?.",
  "??",
  "->",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "&+",
  "&-",
  "&*",
  "&/",
]);

/** Numbers: hex/octal/binary with `_`, exponent floats, hex floats with a
 * `p` exponent. */
const NUM_OK_RE =
  /^(?:0x[0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?(?:[pP][+-]?\d(?:[\d_]*\d)?)?|0o[0-7](?:[0-7_]*[0-7])?|0b[01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xob]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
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
  return i;
}

/** Reserved words, minus booleans and nil. No primitive set. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "actor",
  "any",
  "as",
  "associatedtype",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "convenience",
  "continue",
  "default",
  "defer",
  "deinit",
  "do",
  "else",
  "enum",
  "extension",
  "fallthrough",
  "fileprivate",
  "final",
  "for",
  "func",
  "guard",
  "if",
  "import",
  "in",
  "inout",
  "init",
  "internal",
  "is",
  "let",
  "mutating",
  "nonisolated",
  "open",
  "operator",
  "override",
  "package",
  "private",
  "protocol",
  "public",
  "repeat",
  "required",
  "rethrows",
  "return",
  "self",
  "some",
  "static",
  "struct",
  "subscript",
  "super",
  "switch",
  "throw",
  "throws",
  "try",
  "typealias",
  "var",
  "where",
  "while",
]);

/** Registry entry. */
export const SWIFT_SYNTAX: SyntaxDef = {
  lang: "swift",
  tokenize: tokenizeSwift,
  extensions: ["swift"],
};
