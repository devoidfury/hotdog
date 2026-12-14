import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { absorbTrailingMark, endOfBracketAttribute, endOfEscapedString, endOfLabelledHeredoc, scanIdent, tokenizeClike } from "./clike.ts";

/**
 * Crystal tokenizer over the shared clike scanner.
 *
 * `#` to EOL. `"…"` and `'…'` are escaped and splice; `<<LABEL`/`<<~LABEL`
 * heredocs run to their line-leading closer. `@[…]` is a decorator;
 * `@ivar`/`@@cvar` are variables; `:sym`/`:"str"` are string runs; `'x'` is
 * a char literal.
 *
 * true/false boolean, nil null, class/module/struct/union/lib/enum/alias
 * make the next word a type; a name after `def` or `fun` (or before `(`) is
 * a function; a trailing `?`/`!` joins the word. `::` marks a member
 * position. Numbers: radix forms with `_`, exponent floats, `_iN`/`_uN`/
 * `_fN` suffixes.
 */
export function tokenizeCrystal(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      const c = t[at]!;
      if (c === "@" && t[at + 1] === "[") {
        return { type: "decorator", end: endOfAttribute(t, at + 1) };
      }
      if (c === "@" && (IDENT_START_RE.test(t[at + 1] ?? "")
        || (t[at + 1] === "@" && IDENT_START_RE.test(t[at + 2] ?? "")))) {
        let j = at + 1;
        if (t[j] === "@") j++;
        while (j < t.length && IDENT_RE.test(t[j]!)) j++;
        return { type: "variable", end: j };
      }
      if (c === "<" && t[at + 1] === "<") {
        const end = endOfLabelledHeredoc(t, at, IDENT_RE);
        return end === -1 ? null : { type: "string", end };
      }
      if (c === ":" && (IDENT_START_RE.test(t[at + 1] ?? "") || t[at + 1] === '"' || t[at + 1] === "'")) {
        const j = t[at + 1] === '"' || t[at + 1] === "'"
          ? endOfEscapedString(t, at + 1)
          : absorbTrailingMark(t, scanIdent(t, at + 1, IDENT_RE));
        return { type: "string", end: j };
      }
      return null;
    },
    lineComments: ["#"],
    literals: [
      { type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) },
      { type: "string", scan: (t, i) => (t[i] === "'" ? endOfCharLiteral(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    wordMarks: (t, end) => absorbTrailingMark(t, end),
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "::"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["nil"]),
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: PREV_FN,
      capitalized: true,
      fnPeek: true,
    },
  });
}

/** `@[…]` to its matching `]`, skipping strings and comments. */
function endOfAttribute(text: string, from: number): number {
  return endOfBracketAttribute(text, from, (t, j) => {
    const d = t[j]!;
    if (d === '"' || d === "'") return endOfEscapedString(t, j);
    if (d === "#") {
      let k = j;
      while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
      return k;
    }
    return -1;
  });
}


/** Char literal, including `\u{…}`; -1 if the shape fails. */
function endOfCharLiteral(text: string, from: number): number {
  let j = from + 1;
  if (text[j] === "\\") {
    if (text[j + 1] === "u") {
      let k = j + 2;
      if (text[k] === "{") {
        k++;
        while (k < text.length && /[0-9a-fA-F]/.test(text[k]!)) k++;
        j = text[k] === "}" ? k + 1 : -1;
        if (j === -1) return -1;
      } else {
        while (k < text.length && k < j + 6 && /[0-9a-fA-F]/.test(text[k]!)) k++;
        j = k;
      }
    } else {
      j += 2;
    }
  } else {
    j++;
  }
  return text[j] === "'" ? j + 1 : -1;
}



const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "module", "struct", "union", "lib", "enum", "alias"]);

/** Keywords that make the next word a function name. */
const PREV_FN = new Set(["def", "fun"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["<=>", "===", "...", "&**", "**=", "<<=", ">>=", "&&=", "||=", "//=", "&+=", "&-=", "&*="]);

/** Two-char operators; `::` marks a member position. */
const TWO_CHAR_OPS = new Set([
  "=>",
  "**",
  "::",
  "==",
  "!=",
  "=~",
  "!~",
  "<=",
  ">=",
  "&&",
  "||",
  "..",
  "->",
  "&+",
  "&-",
  "&*",
  "//",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "|=",
  "&=",
  "^=",
]);

/** Numbers: radix forms with `_`, exponent floats, `_iN`/`_uN`/`_fN`
 * suffixes. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|0[oO][0-7](?:[0-7_]*[0-7])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)(?:_?(?:i(?:8|16|32|64|128)|u(?:8|16|32|64|128)|f(?:32|64)))?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^_?(?:i(?:8|16|32|64|128)|u(?:8|16|32|64|128)|f(?:32|64))(?![\w])/;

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

const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "alias",
  "alignof",
  "annotation",
  "as",
  "asm",
  "begin",
  "break",
  "case",
  "class",
  "def",
  "do",
  "else",
  "elsif",
  "end",
  "ensure",
  "enum",
  "extend",
  "for",
  "fun",
  "if",
  "include",
  "instance_alignof",
  "instance_sizeof",
  "is_a?",
  "lib",
  "macro",
  "module",
  "next",
  "nil?",
  "of",
  "offsetof",
  "out",
  "pointerof",
  "private",
  "protected",
  "require",
  "rescue",
  "responds_to?",
  "return",
  "select",
  "self",
  "sizeof",
  "struct",
  "super",
  "then",
  "type",
  "typeof",
  "uninitialized",
  "union",
  "unless",
  "until",
  "verbatim",
  "when",
  "while",
  "with",
  "yield",
]);

/** Registry entry. */
export const CRYSTAL_SYNTAX: SyntaxDef = {
  lang: "crystal",
  tokenize: tokenizeCrystal,
  extensions: ["cr"],
};
