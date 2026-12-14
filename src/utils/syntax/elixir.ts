import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { absorbTrailingMark, endOfEscapedString, scanIdent, tokenizeClike } from "./clike.ts";

/**
 * Elixir tokenizer over the shared clike scanner.
 *
 * `#` to EOL. `"""…"""`/`'''…'''` are heredocs; `"…"` and `'…'` are escaped
 * and splice. A `~` sigil (`~r/…/`, `~S"…"`) is one string run. `@attr` is a
 * decorator; `:atom`/`:"str"` are string runs; `foo:` is a key run when the
 * colon is single. A trailing `?`/`!` joins the word.
 *
 * true/false boolean, nil null, defmodule/defprotocol make the next word a
 * type; a name after def/defp/defmacro or before `(` is a function. Only `.`
 * marks a member position. Numbers: hex/octal/binary with `_`, exponent
 * floats.
 */
export function tokenizeElixir(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      const c = t[at]!;
      if (c === "~") {
        const end = endOfSigil(t, at);
        return end === -1 ? null : { type: "string", end };
      }
      if (c === "@" && IDENT_START_RE.test(t[at + 1] ?? "")) {
        return { type: "decorator", end: endOfAnnotation(t, at) };
      }
      if (c === ":" && (IDENT_START_RE.test(t[at + 1] ?? "") || t[at + 1] === '"' || t[at + 1] === "'")) {
        const j = t[at + 1] === '"' || t[at + 1] === "'"
          ? endOfEscapedString(t, at + 1)
          : absorbTrailingMark(t, scanIdent(t, at + 1, IDENT_RE));
        return { type: "string", end: j };
      }
      if (c === "?") {
        const end = endOfCodepoint(t, at);
        return { type: end === -1 ? "default" : "number", end: end === -1 ? at + 1 : end };
      }
      return null;
    },
    lineComments: ["#"],
    literals: [
      {
        type: "string",
        scan: (t, i) => {
          const triple = t.slice(i, i + 3);
          if (triple !== '"""' && triple !== "'''") return -1;
          let j = i + 3;
          while (j < t.length) {
            const d = t[j]!;
            if (d === "\\") {
              j += 2;
              continue;
            }
            if (d === triple[0] && t[j + 1] === triple[0] && t[j + 2] === triple[0]) return j + 3;
            j++;
          }
          return t.length;
        },
      },
      { type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    wordMarks: (t, end) => absorbTrailingMark(t, end),
    word: (_word, t, end) =>
      t[end] === ":" && t[end + 1] !== ":" ? { type: "key", end: end + 1 } : null,
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set(["."]),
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

/** Sigil run to its closing delimiter and modifiers; -1 if not a sigil. */
function endOfSigil(text: string, from: number): number {
  const n = text.length;
  let k = from + 1;
  const head = k;
  while (k < n && /[A-Za-z]/.test(text[k]!)) k++;
  const letters = text.slice(head, k);
  if (letters !== "" && !/^[a-z]$|^[A-Z]+$/.test(letters)) return -1;
  const open = text[k];
  if (open === undefined) return -1;
  const close = PAIRS[open];
  if (close === undefined) return -1;
  const triple = (open === '"' || open === "'") && text[k + 1] === open && text[k + 2] === open;
  let j = k + 1 + (triple ? 2 : 0);
  if (open === close) {
    while (j < n) {
      const d = text[j]!;
      if (d === "\\") {
        j += 2;
        continue;
      }
      if (triple) {
        if (d === open && text[j + 1] === open && text[j + 2] === open) {
          j += 3;
          break;
        }
      } else if (d === open) {
        j++;
        break;
      }
      j++;
    }
  } else {
    let depth = 1;
    while (j < n) {
      const d = text[j]!;
      if (d === "\\") {
        j += 2;
        continue;
      }
      if (d === open) depth++;
      else if (d === close) {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
      j++;
    }
  }
  while (j < n && /[0-9A-Za-z]/.test(text[j]!)) j++; // modifiers ride the run
  return j;
}

/** `@attr` plus at most one balanced group. */
function endOfAnnotation(text: string, from: number): number {
  let j = from + 1; // spend the `@`
  while (j < text.length && IDENT_RE.test(text[j]!)) j++;
  if (text[j] !== "(") return j;
  let depth = 0;
  while (j < text.length) {
    const d = text[j]!;
    if (d === "(") {
      depth++;
      j++;
    } else if (d === ")") {
      depth--;
      j++;
      if (depth === 0) return j;
    } else if (d === '"' || d === "'") {
      j = text[j + 1] === d && text[j + 2] === d ? endOfHeredoc(text, j) : endOfEscapedString(text, j);
    } else if (d === "#") {
      while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j++;
    } else j++;
  }
  return text.length;
}

/** Heredoc to the same triple. */
function endOfHeredoc(text: string, from: number): number {
  const triple = text.slice(from, from + 3);
  let j = from + 3;
  while (j < text.length) {
    const d = text[j]!;
    if (d === "\\") {
      j += 2;
      continue;
    }
    if (d === triple[0] && text[j + 1] === triple[0] && text[j + 2] === triple[0]) return j + 3;
    j++;
  }
  return text.length;
}

/** `?x` codepoint, a number run; -1 when `?` is not a literal. */
function endOfCodepoint(text: string, from: number): number {
  let j = from + 1;
  if (text[j] === "\\") {
    if (text[j + 1] === "u") {
      let k = j + 2;
      while (k < text.length && k < j + 6 && /[0-9a-fA-F]/.test(text[k]!)) k++;
      j = k;
    } else {
      j += 2;
    }
  } else if (j < text.length) {
    j++;
  } else {
    return -1;
  }
  return IDENT_RE.test(text[j] ?? "") ? -1 : j;
}



const PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
  "/": "/",
  '"': '"',
  "'": "'",
};

const IDENT_START_RE = /[A-Za-z_\u00a0-\uffff]/;
const IDENT_RE = /[\w\u00a0-\uffff]/;
const OPERATOR_RE = /[{}()[\];,.:?+\-*/%&|^!~=<>]/;

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["defmodule", "defprotocol"]);

/** Keywords that make the next word a function name. */
const PREV_FN = new Set(["def", "defp", "defmacro"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["===", "!==", "<<<", ">>>", "|||", "&&&"]);

/** Two-char operators. */
const TWO_CHAR_OPS = new Set([
  "|>",
  "**",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "=~",
  "<-",
  "->",
  "::",
  "..",
  "//",
  "++",
  "--",
  "<>",
  "&&",
  "||",
]);

/** Numbers: hex/octal/binary with `_`, exponent floats. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[oO][0-7](?:[0-7_]*[0-7])?|0[bB][01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

function scanNumber(text: string, from: number): number {
  const n = text.length;
  let i = from;
  if (text[i] === "0" && /[xXbBoO]/.test(text[i + 1] ?? "")) {
    i += 2;
    while (i < n && /[0-9a-fA-F_]/.test(text[i]!)) i++;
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

const KEYWORDS: ReadonlySet<string> = new Set([
  "after",
  "alias",
  "and",
  "case",
  "catch",
  "cond",
  "def",
  "defguard",
  "defguardp",
  "defimpl",
  "defmacro",
  "defmacrop",
  "defmodule",
  "defprotocol",
  "defp",
  "defstruct",
  "do",
  "else",
  "end",
  "for",
  "fn",
  "if",
  "import",
  "in",
  "not",
  "or",
  "quote",
  "receive",
  "require",
  "rescue",
  "try",
  "unless",
  "unquote",
  "unquote_splicing",
  "use",
  "when",
  "with",
]);

/** Registry entry. */
export const ELIXIR_SYNTAX: SyntaxDef = {
  lang: "elixir",
  tokenize: tokenizeElixir,
  extensions: ["ex", "exs"],
};
