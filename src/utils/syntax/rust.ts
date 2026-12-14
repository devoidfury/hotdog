import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfBracketAttribute, endOfEscapedString, endOfNestedComment, tokenizeClike } from "./clike.ts";

/**
 * Rust tokenizer over the shared clike scanner.
 *
 * Block comments nest; `//` to EOL. `#[…]`/`#![…]` is one decorator run.
 * `'` starts a char literal when the shape holds (`\u{…}`, `\xNN`), else a
 * lifetime variable (`'a`). Prefixes glued to a quote form strings: `r"…"`,
 * `r#"…"#`, `b"…"`, `b'…'`. A macro name before `!` (not `!=`) is a function
 * run.
 *
 * true/false boolean, primitives type, struct/enum/trait/union make the next
 * word a type; a name after `fn` or before `(` is a function; Capitalized
 * names are types. `await` stays a keyword after a dot. Only `.` marks a
 * member position. Numbers: radix forms, `_` separators, exponent floats,
 * iN/uN/fN suffixes.
 */
export function tokenizeRust(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      if (t[at] === "#" && (t[at + 1] === "[" || (t[at + 1] === "!" && t[at + 2] === "["))) {
        return { type: "decorator", end: endOfAttribute(t, at) };
      }
      if (t[at] !== "'") return null;
      const charEnd = endOfChar(t, at);
      if (charEnd !== -1) return { type: "string", end: charEnd };
      if (IDENT_START_RE.test(t[at + 1] ?? "")) {
        let j = at + 1;
        while (j < t.length && IDENT_RE.test(t[j]!)) j++;
        return { type: "variable", end: j };
      }
      return null;
    },
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/", nested: true },
    literals: [{ type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) }],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    word: (word, t, end) => {
      if (STRING_PREFIXES.has(word)) {
        let k = end;
        while (t[k] === "#") k++;
        if (t[k] === '"' && word.includes("r")) {
          const closer = '"' + "#".repeat(k - end);
          const close = t.indexOf(closer, k + 1);
          return { type: "string", end: close === -1 ? t.length : close + closer.length };
        }
        if (word === "b" && t[end] === '"') return { type: "string", end: endOfEscapedString(t, end) };
        if (t[end] === "'") {
          const charEnd = endOfChar(t, end);
          if (charEnd !== -1) return { type: "string", end: charEnd };
        }
      }
      if (t[end] === "!" && t[end + 1] !== "=") return { type: "fn", end: end + 1 };
      return null;
    },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: new Set(["..="]), two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set(["."]),
    keywords: {
      booleans: new Set(["true", "false"]),
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "fn",
      capitalized: true,
      fnPeek: true,
      always: (word) => (word === "await" ? "keyword" : undefined),
    },
  });
}

/** Char literal, including `\u{…}` and `\xNN`; -1 if the shape fails. */
function endOfChar(text: string, from: number): number {
  let j = from + 1;
  if (text[j] === "\\") {
    if (text[j + 1] === "u") {
      const close = text.indexOf("}", j + 2);
      if (close === -1) return -1;
      j = close + 1;
    } else if (text[j + 1] === "x") {
      let k = j + 2;
      while (k < text.length && k < j + 4 && /[0-9a-fA-F]/.test(text[k]!)) k++;
      j = k;
    } else {
      j += 2;
    }
  } else {
    j++;
  }
  return text[j] === "'" ? j + 1 : -1;
}

/** `#[…]`/`#![…]` to its matching `]`, skipping strings and comments. */
function endOfAttribute(text: string, from: number): number {
  return endOfBracketAttribute(text, from, (t, j) => {
    const d = t[j]!;
    if (d === '"') return endOfEscapedString(t, j);
    if (d === "'") {
      const end = endOfChar(t, j);
      return end === -1 ? j + 1 : end;
    }
    if (d === "/" && t[j + 1] === "/") {
      let k = j;
      while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
      return k;
    }
    if (d === "/" && t[j + 1] === "*") return endOfNestedComment(t, j, "/*", "*/");
    return -1;
  });
}

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Prefixes glued to an opening quote or char. */
const STRING_PREFIXES = new Set(["r", "b", "br", "rb"]);

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["struct", "enum", "trait", "union"]);

/** Two-char operators; only `.` marks a member position. */
const TWO_CHAR_OPS = new Set(["..", "->", "=>", "::", "==", "!=", "<=", ">=", "&&", "||"]);

/** Numbers: radix forms, `_` separators, exponent floats, iN/uN/fN
 * suffixes. */
const NUM_SUFFIX_RE = /^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))(?![\w])/;
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|0[oO][0-7](?:[0-7_]*[0-7])?|\d(?:[\d_]*\d)?)(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?(?:(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)))?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbBoO]/.test(text[i + 1] ?? "")) {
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
      if (/[0-9_]/.test(text[j] ?? "")) {
        i = j;
        while (i < n && /[0-9_]/.test(text[i]!)) i++;
      }
    }
  }
  const suffix = NUM_SUFFIX_RE.exec(text.slice(i));
  if (suffix) i += suffix[0].length;
  return i;
}

const PRIMITIVES: ReadonlySet<string> = new Set([
  "bool",
  "char",
  "f32",
  "f64",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "isize",
  "str",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "usize",
]);

const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "as",
  "async",
  "await",
  "become",
  "box",
  "break",
  "const",
  "continue",
  "crate",
  "do",
  "dyn",
  "else",
  "enum",
  "extern",
  "final",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "macro",
  "match",
  "mod",
  "move",
  "mut",
  "override",
  "priv",
  "pub",
  "ref",
  "return",
  "Self",
  "self",
  "static",
  "struct",
  "super",
  "trait",
  "try",
  "type",
  "typeof",
  "union",
  "unsafe",
  "unsized",
  "use",
  "virtual",
  "where",
  "while",
  "yield",
]);

/** Registry entry. */
export const RUST_SYNTAX: SyntaxDef = {
  lang: "rust",
  tokenize: tokenizeRust,
  extensions: ["rs"],
};
