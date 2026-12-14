import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { endOfBracketAttribute, endOfEscapedString, isWs, tokenizeClike } from "./clike.ts";

/**
 * PHP tokenizer over the shared clike scanner.
 *
 * `<?php`, `<?=` and `?>` are preproc runs; `#`/`//` to EOL, `/*…*​/` to its
 * closer. `#[…]` is a decorator. `$vars` are variables. Strings cover both
 * quote forms and the `<<<LABEL` heredoc.
 *
 * Keywords are case-insensitive. true/false boolean, null null, primitives
 * type, `array` included. `function` then a name, and a name before `(`,
 * are functions. `.`, `->` and `::` mark member positions. `?->`, `<=>`,
 * `===`, `!==` and `...` are single runs. Numbers: radix forms with `_`,
 * 0o and legacy 0NNN octal, leading-dot floats.
 */
export function tokenizePhp(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    arm: (ctx) => {
      const { text: t, at } = ctx;
      const tag = openTagLen(t, at);
      if (tag !== 0) return { type: "preproc", end: at + tag };
      if (t[at] === "?" && t[at + 1] === ">") return { type: "preproc", end: at + 2 };
      if (t[at] === "#" && t[at + 1] === "[" && (IDENT_START_RE.test(t[at + 2] ?? "") || t[at + 2] === "\\")) {
        return { type: "decorator", end: endOfAttribute(t, at + 1) };
      }
      if (t[at] === "$" && IDENT_START_RE.test(t[at + 1] ?? "")) {
        let j = at + 1;
        while (j < t.length && IDENT_RE.test(t[j]!)) j++;
        return { type: "variable", end: j };
      }
      return null;
    },
    lineComments: ["#", "//"],
    blockComment: { open: "/*", close: "*/" },
    literals: [
      {
        type: "string",
        scan: (t, i) => (t.startsWith("<<<", i) ? endOfHeredoc(t, i) : -1),
      },
      { type: "string", scan: (t, i) => (t[i] === '"' || t[i] === "'" ? endOfEscapedString(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE, dotLed: true, gapClears: true },
    operators: { three: THREE_CHAR_OPS, two: TWO_CHAR_OPS, one: OPERATOR_RE },
    member: new Set([".", "->", "::"]),
    keywords: {
      booleans: new Set(["true", "false"]),
      nulls: new Set(["null"]),
      primitives: PRIMITIVES,
      reserved: KEYWORDS,
      decl: DECL_KW,
      fnAfter: "function",
      capitalized: true,
      fnPeek: true,
      caseInsensitive: true,
    },
  });
}

/** Opening tag length: 3 for `<?=`, 5 for `<?php`, 0 otherwise. */
function openTagLen(text: string, from: number): number {
  if (text[from] !== "<" || text[from + 1] !== "?") return 0;
  if (text[from + 2] === "=") return 3;
  if (/^php(?![\w])/i.test(text.slice(from + 2, from + 6))) return 5;
  return 0;
}

/** `<<<LABEL` heredoc to a line-leading label; -1 if the opener is
 * ill-formed. */
function endOfHeredoc(text: string, from: number): number {
  let j = from + 3;
  while (j < text.length && isWs(text[j]) && text[j] !== "\n" && text[j] !== "\r") j++;
  let quote: string | undefined;
  if (text[j] === "'" || text[j] === '"') {
    quote = text[j];
    j++;
  }
  const idStart = j;
  while (j < text.length && IDENT_RE.test(text[j]!)) j++;
  const label = text.slice(idStart, j);
  if (label === "") return -1;
  if (quote !== undefined) {
    if (text[j] !== quote) return -1; // unterminated label quote: not a readable heredoc
    j++;
  }
  let line = j;
  while (line < text.length) {
    const nl = text.indexOf("\n", line);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    let k = line;
    while (k < lineEnd && (text[k] === " " || text[k] === "\t")) k++;
    if (text.startsWith(label, k) && !IDENT_RE.test(text[k + label.length] ?? "")) {
      let e = k + label.length;
      if (text[e] === ";") e++;
      return e; // the newline after the closer rides the next whitespace run
    }
    line = lineEnd;
  }
  return text.length;
}

/** `#[…]` to its matching `]`, skipping strings and comments. */
function endOfAttribute(text: string, from: number): number {
  return endOfBracketAttribute(text, from, (t, j) => {
    const d = t[j]!;
    if (d === '"' || d === "'") return endOfEscapedString(t, j);
    if (d === "/" && t[j + 1] === "/") {
      let k = j;
      while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
      return k;
    }
    if (d === "#") {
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

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "interface", "trait", "enum", "extends", "implements"]);

/** Three-char operators. */
const THREE_CHAR_OPS = new Set(["?->", "<=>", "===", "!==", "..."]);

/** Two-char operators. */
const TWO_CHAR_OPS = new Set(["->", "=>", "::", "==", "!=", "<=", ">=", "&&", "||", "??", "?:"]);

/** Numbers: radix forms with `_`, 0o and legacy 0NNN octal, exponent
 * floats, leading-dot floats. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|0[oO][0-7](?:[0-7_]*[0-7])?|0[0-7](?:[0-7_]*[0-7])?|(?:0|[1-9](?:\d|_\d)*)(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?|\.\d(?:[\d_]*\d)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)$/;

const isNumberStart = (c: string, next: string | undefined): boolean =>
  /[0-9]/.test(c) || (c === "." && next !== undefined && /[0-9]/.test(next));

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

/** Primitive type names, matched case-insensitively. */
const PRIMITIVES: ReadonlySet<string> = new Set([
  "int",
  "float",
  "string",
  "bool",
  "void",
  "mixed",
  "never",
  "iterable",
  "callable",
  "object",
  "array",
]);

/** Reserved words, matched case-insensitively. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "function",
  "class",
  "interface",
  "trait",
  "enum",
  "extends",
  "implements",
  "namespace",
  "use",
  "new",
  "clone",
  "return",
  "if",
  "else",
  "elseif",
  "for",
  "foreach",
  "as",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "echo",
  "print",
  "global",
  "static",
  "public",
  "protected",
  "private",
  "abstract",
  "final",
  "readonly",
  "const",
  "var",
  "instanceof",
  "yield",
  "fn",
  "match",
  "require",
  "require_once",
  "include",
  "include_once",
  "die",
  "exit",
  "unset",
  "isset",
  "empty",
  "endswitch",
  "endfor",
  "endforeach",
  "endif",
]);

/** Registry entry. */
export const PHP_SYNTAX: SyntaxDef = {
  lang: "php",
  tokenize: tokenizePhp,
  extensions: ["php"],
};
