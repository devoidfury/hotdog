import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfBracketAttribute, endOfEscapedString, tokenizeClike } from "./clike.ts";

/**
 * C++ tokenizer over the shared clike scanner.
 *
 * Same preproc and comment behavior as C. Raw strings `R"delim(…)delim"`
 * (and prefixed forms) take no escapes: the delimiter runs to `(`, the body
 * to `)`+delimiter+`"`. An ill-formed delimiter falls back to the ordinary
 * string scan. `[[…]]` is one decorator run.
 *
 * class/namespace make the next word a type; the remaining reserved words
 * and primitive spellings follow C++. `.`, `->`, `::`, `.*` and `->*` mark
 * member positions. `<=>`, `->*`, `...`, `<<=`, `>>=`, `&&=`, `||=` are
 * single runs.
 */
export function tokenizeCpp(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at, lineStart } = ctx;
      if (t[at] === "#" && lineStart) {
        let j = at;
        while (j < t.length && t[j] !== "\n" && t[j] !== "\r") j++;
        return { type: "preproc", end: j, settle: false };
      }
      if (t[at] === "[" && t[at + 1] === "[") {
        return { type: "decorator", end: endOfAttribute(t, at) };
      }
      return null;
    },
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    commentsSettle: false,
    literals: [{ type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) }],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    word: (word, t, end) => {
      if (t[end] === '"' && isRawHead(word)) {
        const rawEnd = endOfRawString(t, end);
        if (rawEnd !== -1) return { type: "string", end: rawEnd };
      }
      return (t[end] === '"' || t[end] === "'") && STRING_PREFIXES.has(word)
        ? { type: "string", end: endOfEscapedString(t, end) }
        : null;
    },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE, dotLed: true },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "->", "::", ".*", "->*"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["nullptr"]),
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      decl: DECL_KW,
      capitalized: true,
      fnPeek: true,
    },
  });
}

/** Raw-string head: `R`, or a prefix plus `R`. */
function isRawHead(word: string): boolean {
  return word === "R" || (word.length > 1 && word.endsWith("R") && STRING_PREFIXES.has(word.slice(0, -1)));
}

/** Raw string; -1 when the delimiter is ill-formed. */
function endOfRawString(text: string, from: number): number {
  let k = from + 1;
  while (k < text.length && text[k] !== "(") {
    if (/[\s"'\\()]/.test(text[k]!)) return -1;
    k++;
  }
  if (text[k] !== "(") return -1;
  const closer = ")" + text.slice(from + 1, k) + '"';
  const end = text.indexOf(closer, k + 1);
  return end === -1 ? text.length : end + closer.length;
}

/** `[[…]]` to its matching `]`, skipping strings and comments. */
function endOfAttribute(text: string, from: number): number {
  return endOfBracketAttribute(text, from, (t, j) => {
    const d = t[j]!;
    if (d === "R" && t[j + 1] === '"') {
      const end = endOfRawString(t, j + 1);
      return end === -1 ? j + 1 : end;
    }
    if (d === '"' || d === "'") return endOfEscapedString(t, j);
    if (d === "/" && t[j + 1] === "/") {
      let k = j;
      while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
      return k;
    }
    if (d === "/" && t[j + 1] === "*") {
      const end = t.indexOf("*/", j + 2);
      return end === -1 ? t.length : end + 2;
    }
    return -1;
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Prefixes glued to an opening quote. */
const STRING_PREFIXES = new Set(["L", "u", "U", "u8"]);

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["struct", "union", "enum", "class", "namespace"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["<=>", "->*", "...", "<<=", ">>=", "&&=", "||="]);

/** Two-char operators; `->`, `::` and `.*` mark member positions. */
const TWO_CHAR_OPS = new Set(["->", "::", ".*", "==", "!=", "<=", ">=", "&&", "||", "++", "--", "<<", ">>"]);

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

const PRIMITIVES: ReadonlySet<string> = new Set([
  "bool",
  "char",
  "char8_t",
  "char16_t",
  "char32_t",
  "double",
  "float",
  "int",
  "long",
  "short",
  "signed",
  "unsigned",
  "void",
  "wchar_t",
  "_Bool",
]);

const KEYWORDS: ReadonlySet<string> = new Set([
  "alignas",
  "alignof",
  "and",
  "and_eq",
  "asm",
  "auto",
  "bitand",
  "bitor",
  "break",
  "case",
  "catch",
  "class",
  "co_await",
  "co_return",
  "co_yield",
  "compl",
  "concept",
  "const",
  "consteval",
  "constexpr",
  "constinit",
  "continue",
  "decltype",
  "default",
  "delete",
  "do",
  "dynamic_cast",
  "else",
  "enum",
  "explicit",
  "export",
  "extern",
  "final",
  "for",
  "friend",
  "goto",
  "if",
  "inline",
  "mutable",
  "namespace",
  "new",
  "not",
  "not_eq",
  "noexcept",
  "operator",
  "or",
  "or_eq",
  "override",
  "private",
  "protected",
  "public",
  "register",
  "reinterpret_cast",
  "requires",
  "return",
  "sizeof",
  "static",
  "static_assert",
  "static_cast",
  "struct",
  "switch",
  "template",
  "this",
  "thread_local",
  "throw",
  "try",
  "typedef",
  "typeid",
  "typename",
  "union",
  "using",
  "virtual",
  "volatile",
  "while",
  "xor",
  "xor_eq",
]);

/** Registry entry. */
export const CPP_SYNTAX: SyntaxDef = {
  lang: "cpp",
  tokenize: tokenizeCpp,
  extensions: ["cpp", "cc", "cxx", "hpp", "hh", "hxx", "ipp"],
};
