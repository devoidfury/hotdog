import type { SyntaxDef, SyntaxRun } from "./index.ts";
import {
  endOfBracketAttribute,
  endOfCharLiteral,
  endOfEscapedString,
  isWs,
  tokenizeClike,
} from "./clike.ts";

/**
 * C# tokenizer over the shared clike scanner.
 *
 * `"…"` is escaped and splices; `$"…"` keeps its holes inside one run;
 * `@"…"` (and `$@"…"`/`@$"…"`) is verbatim, where only `""` escapes.
 * `[Name(…)]` is a decorator only at a position where an attribute may
 * start (input start, after a newline, `;`, `{`, `}`, or another attribute)
 * and glued to a name; any other `[` is an index operator.
 *
 * Keywords are case-sensitive. true/false boolean, null null, primitives
 * type, Capitalized names type. Contextual words (var, async, nameof, get,
 * set) stay plain. `.`, `?.` and `::` mark member positions. Numbers:
 * hex/binary with `_`, decimals, no octal, no leading-dot float, u/l/ul/
 * f/d/m suffixes.
 */
export function tokenizeCs(text: string): SyntaxRun[] {
  return tokenizeClike(text, {
    state: () => ({ attr: true }),
    arm: (ctx) => {
      const { text: t, at, mem } = ctx;
      const c = t[at]!;
      if (c === "[" && mem.attr === true && IDENT_START_RE.test(t[at + 1] ?? "")) {
        const end = endOfAttribute(t, at);
        mem.attr = true; // stacked attributes stay armed
        return { type: "decorator", end };
      }
      // An attribute can begin at input start, after a newline or `;{}`,
      // and after another attribute.
      if (isWs(c)) {
        let j = at;
        let sawNewline = false;
        while (j < t.length && isWs(t[j])) {
          if (t[j] === "\n") sawNewline = true;
          j++;
        }
        if (sawNewline) mem.attr = true;
        return null;
      }
      mem.attr = c === ";" || c === "{" || c === "}";
      return null;
    },
    lineComments: ["//"],
    blockComment: { open: "/*", close: "*/" },
    literals: [
      { type: "string", scan: (t, i) => (t[i] === "@" && t[i + 1] === '"' ? endOfVerbatim(t, i + 1) : -1) },
      {
        type: "string",
        scan: (t, i) => {
          if (t[i] !== "$") return -1;
          if (t[i + 1] === '"') return endOfEscapedString(t, i + 1);
          if (t[i + 1] === "@" && t[i + 2] === '"') return endOfVerbatim(t, i + 2);
          return -1;
        },
      },
      {
        type: "string",
        scan: (t, i) => (t[i] === "@" && t[i + 1] === "$" && t[i + 2] === '"' ? endOfVerbatim(t, i + 2) : -1),
      },
      { type: "string", scan: (t, i) => (t[i] === '"' ? endOfEscapedString(t, i) : -1) },
      { type: "string", scan: (t, i) => (t[i] === "'" ? endOfCharLiteral(t, i) : -1) },
    ],
    ident: { start: IDENT_START_RE, rest: IDENT_RE },
    numbers: { start: isNumberStart, scan: scanNumber, valid: NUM_OK_RE },
    operators: { two: TWO_CHAR_OPS, one: OPERATOR_RE },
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

/** Verbatim string; only `""` escapes, and it may span lines. */
function endOfVerbatim(text: string, quoteIdx: number): number {
  let j = quoteIdx + 1;
  while (j < text.length) {
    if (text[j] === '"') {
      if (text[j + 1] === '"') {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j++;
  }
  return text.length;
}

/** `[Name(…)]` to its matching `]`, skipping strings and comments. */
function endOfAttribute(text: string, from: number): number {
  return endOfBracketAttribute(text, from, (t, j) => {
    const d = t[j]!;
    if (d === "@" && t[j + 1] === '"') return endOfVerbatim(t, j + 1);
    if (d === "$" && t[j + 1] === '"') return endOfEscapedString(t, j + 1);
    if ((d === "$" && t[j + 1] === "@" && t[j + 2] === '"') || (d === "@" && t[j + 1] === "$" && t[j + 2] === '"')) {
      return endOfVerbatim(t, j + 2);
    }
    if (d === '"') return endOfEscapedString(t, j);
    if (d === "'") {
      const end = endOfCharLiteral(t, j);
      return end === -1 ? j + 1 : end;
    }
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

/** Two-char operators; `?.` marks a member position. */
const TWO_CHAR_OPS = new Set(["::", "?.", "??", "==", "!=", "<=", ">=", "&&", "||"]);

/** Declarations that make the next word a type. */
const DECL_KW = new Set(["class", "interface", "enum", "record", "struct", "namespace"]);

/** Numbers: hex/binary with `_`, decimals and exponent floats, no octal,
 * no leading-dot float. */
const NUM_OK_RE =
  /^(?:0[xX][0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?|0[bB][01](?:[01_]*[01])?|\d(?:[\d_]*\d)?(?:\.\d(?:[\d_]*\d)?)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?)(?:[uU][lL]?|[lL][uU]?|[fFdDmM])?$/;

const isNumberStart = (c: string): boolean => /[0-9]/.test(c);

const NUM_SUFFIX_RE = /^(?:[uU][lL]?|[lL][uU]?|[fFdDmM])(?![\w])/;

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
  "bool",
  "byte",
  "char",
  "decimal",
  "double",
  "float",
  "int",
  "long",
  "nint",
  "nuint",
  "object",
  "sbyte",
  "short",
  "string",
  "uint",
  "ulong",
  "ushort",
  "void",
]);

/** Reserved words, minus booleans, null, and the primitives. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "abstract",
  "as",
  "base",
  "break",
  "case",
  "catch",
  "checked",
  "class",
  "const",
  "continue",
  "default",
  "delegate",
  "do",
  "else",
  "enum",
  "event",
  "explicit",
  "extern",
  "finally",
  "fixed",
  "for",
  "foreach",
  "goto",
  "if",
  "implicit",
  "in",
  "interface",
  "internal",
  "is",
  "lock",
  "namespace",
  "new",
  "operator",
  "out",
  "override",
  "params",
  "private",
  "protected",
  "public",
  "readonly",
  "record",
  "ref",
  "return",
  "sealed",
  "sizeof",
  "stackalloc",
  "static",
  "struct",
  "switch",
  "this",
  "throw",
  "try",
  "typeof",
  "unchecked",
  "unsafe",
  "using",
  "virtual",
  "volatile",
  "while",
]);

/** Registry entry. */
export const CS_SYNTAX: SyntaxDef = {
  lang: "csharp",
  tokenize: tokenizeCs,
  extensions: ["cs"],
};
