/**
 * Shared scanner for C-like tokenizers. One pass, one run per token;
 * concatenating the runs reproduces the input. Display only, not a parser.
 *
 * The language files supply the dialect:
 *  - arm: rules before the standard tokens (preprocessor lines, annotations,
 *    attributes, variables, heredocs); per-call state lives in ctx.mem
 *  - literals: ordered string and char scanners
 *  - ident/word/wordMarks: identifier charset and glued forms
 *  - numbers/operators/member: number dialect, operator runs, member ops
 *
 * Whitespace leaves dot/prevDecl/prevFn alone; comments clear them unless
 * commentsSettle is false. A newline in a whitespace run sets lineStart.
 */

import type { SyntaxRun } from "./index.ts";

/** State a hook sees before the current token, plus its own scratch. */
export interface ClikeCtx {
  text: string;
  at: number;
  /** Previous token was a member operator. */
  dot: boolean;
  /** No significant token since the last newline. */
  lineStart: boolean;
  prevType: string | undefined;
  prevText: string;
  mem: Record<string, unknown>;
}

/** A consumed run; settle=false keeps dot/prevDecl/prevFn. */
export interface ClikeHit {
  type: string;
  end: number;
  settle?: boolean;
}

/** Literal scanner: run end at `at`, or -1 if the shape is absent. */
export interface ClikeLiteral {
  type: string;
  scan: (text: string, at: number) => number;
}

export interface ClikeConfig {
  arm?: (ctx: ClikeCtx) => ClikeHit | null;
  /** Per-call scratch factory (cs attribute arming). */
  state?: () => Record<string, unknown>;
  lineComments: readonly string[];
  blockComment?: { open: string; close: string; nested?: boolean };
  /** Whether comments clear dot/prevDecl/prevFn (default true). */
  commentsSettle?: boolean;
  literals: readonly ClikeLiteral[];
  ident: { start: RegExp; rest: RegExp };
  word?: (word: string, text: string, end: number, ctx: ClikeCtx) => ClikeHit | null;
  /** Extend the identifier over a trailing `?`/`!`. */
  wordMarks?: (text: string, end: number) => number;
  numbers: {
    start: (c: string, next: string | undefined) => boolean;
    scan: (text: string, at: number) => number;
    valid: RegExp;
    /** Leading-dot floats exist (`1.2.3` lookalike applies). */
    dotLed?: boolean;
    /** Whitespace clears prevType, breaking the lookalike chain. */
    gapClears?: boolean;
  };
  operators: {
    four?: ReadonlySet<string>;
    three?: ReadonlySet<string>;
    two: ReadonlySet<string>;
    one: RegExp;
  };
  /** Operator shapes that mark a member position. */
  member: ReadonlySet<string>;
  keywords: {
    booleans?: ReadonlySet<string>;
    nulls?: ReadonlySet<string>;
    primitives?: ReadonlySet<string>;
    /** Always keywords. */
    reserved: ReadonlySet<string>;
    /** Following identifier is a type. */
    decl?: ReadonlySet<string>;
    /** Following identifier is a function name. */
    fnAfter?: string | ReadonlySet<string>;
    /** Match sets case-insensitively. */
    caseInsensitive?: boolean;
    /** Reading that applies even after a member dot. */
    always?: (word: string, ctx: ClikeCtx) => string | undefined;
    /** Capitalized names read as types (`Widget`, not `MAX_SIZE`). */
    capitalized?: boolean;
    /** A name before `(` is a function. */
    fnPeek?: boolean;
    /** Extra word reading; undefined falls through. */
    hook?: (word: string, after: number, ctx: ClikeCtx) => string | undefined;
  };
}

const CAPITALIZED_RE = /^[A-Z][a-z0-9_]*$/;

export const isWs = (c: string | undefined): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\r";

export const skipWs = (text: string, from: number): number => {
  let j = from;
  while (j < text.length && isWs(text[j])) j++;
  return j;
};

/** Absorb a trailing `?` or a `!` that is not `!=`. */
export function absorbTrailingMark(text: string, end: number): number {
  if (text[end] === "?") return end + 1;
  if (text[end] === "!" && text[end + 1] !== "=") return end + 1;
  return end;
}

/** Greedy identifier run. */
export function scanIdent(text: string, from: number, rest: RegExp): number {
  let j = from;
  while (j < text.length && rest.test(text[j]!)) j++;
  return j;
}

/** `<<LABEL` heredoc with optional `-`/`~` indentation; the closer is a
 * line-leading label. -1 when the opener is ill-formed. */
export function endOfLabelledHeredoc(text: string, from: number, rest: RegExp): number {
  let j = from + 2;
  let indented = false;
  if (text[j] === "-" || text[j] === "~") {
    indented = true;
    j++;
  }
  let quote: string | undefined;
  if (text[j] === "'" || text[j] === '"' || text[j] === "`") {
    quote = text[j];
    j++;
  }
  const idStart = j;
  while (j < text.length && rest.test(text[j]!)) j++;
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
    if (indented) {
      while (k < lineEnd && (text[k] === " " || text[k] === "\t")) k++;
    }
    if (text.startsWith(label, k) && !rest.test(text[k + label.length] ?? "")) return k + label.length;
    line = lineEnd;
  }
  return text.length;
}

/** Escaped literal to its closer, an unescaped newline, or end of input.
 * A backslash before a newline splices the line. */
export function endOfEscapedString(text: string, from: number): number {
  const quote = text[from]!;
  let j = from + 1;
  while (j < text.length) {
    const d = text[j]!;
    if (d === "\\") {
      j += 2;
      continue;
    }
    if (d === "\n" || d === "\r") return j;
    if (d === quote) return j + 1;
    j++;
  }
  return text.length;
}

/** Char literal: one character or escape between quotes; -1 if the shape
 * does not hold. */
export function endOfCharLiteral(text: string, from: number): number {
  let j = from + 1;
  if (text[j] === "\\") {
    if (text[j + 1] === "u") {
      let k = j + 2;
      while (k < text.length && k < j + 6 && /[0-9a-fA-F]/.test(text[k]!)) k++;
      j = k;
    } else {
      j += 2;
    }
  } else {
    j++;
  }
  return text[j] === "'" ? j + 1 : -1;
}

/** Nested block comment to its matching closer or end of input. */
export function endOfNestedComment(text: string, from: number, open: string, close: string): number {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    if (text.startsWith(open, i)) {
      depth++;
      i += open.length;
    } else if (text.startsWith(close, i)) {
      depth--;
      i += close.length;
      if (depth === 0) return i;
    } else {
      i++;
    }
  }
  return text.length;
}

/** What an annotation scan skips inside its paren group. */
export interface AnnotationSkip {
  /** Skip both quote forms as escaped strings (no char-literal arm). */
  bothQuotes?: boolean;
  /** Skip `'…'` as a char literal. */
  charLiteral?: boolean;
  /** Skip line comments. */
  lineComments?: boolean;
  /** Block comments nest or stop at the first `*​/`. */
  nestedBlock?: boolean;
}

/** `@Name` or `@a.b.Name` plus at most one balanced paren group. */
export function endOfAnnotation(text: string, from: number, skip: AnnotationSkip, rest: RegExp): number {
  let j = from + 1; // spend the `@`
  while (j < text.length && (rest.test(text[j]!) || text[j] === ".")) j++;
  let k = skipWs(text, j);
  if (text[k] !== "(") return j;
  let depth = 0;
  while (k < text.length) {
    const d = text[k]!;
    if (d === "(") {
      depth++;
      k++;
    } else if (d === ")") {
      depth--;
      k++;
      if (depth === 0) return k;
    } else if (d === '"' || (skip.bothQuotes === true && d === "'")) {
      k = endOfEscapedString(text, k);
    } else if (d === "'" && skip.charLiteral === true) {
      const end = endOfCharLiteral(text, k);
      k = end === -1 ? k + 1 : end;
    } else if (d === "/" && text[k + 1] === "/" && skip.lineComments === true) {
      while (k < text.length && text[k] !== "\n" && text[k] !== "\r") k++;
    } else if (d === "/" && text[k + 1] === "*") {
      k =
        skip.nestedBlock === true
          ? endOfNestedComment(text, k, "/*", "*/")
          : (() => {
              const end = text.indexOf("*/", k + 2);
              return end === -1 ? text.length : end + 2;
            })();
    } else {
      k++;
    }
  }
  return text.length;
}

/** Bracket-balanced `[...]`; `skip` consumes strings and comments. */
export function endOfBracketAttribute(
  text: string,
  from: number,
  skip: (text: string, at: number) => number,
): number {
  let depth = 0;
  let j = from;
  while (j < text.length) {
    const d = text[j]!;
    const skipped = skip(text, j);
    if (skipped !== -1) {
      j = skipped;
      continue;
    }
    if (d === "[") {
      depth++;
      j++;
    } else if (d === "]") {
      depth--;
      j++;
      if (depth === 0) return j;
    } else {
      j++;
    }
  }
  return text.length;
}

/** Scan `text` under `cfg`. */
export function tokenizeClike(text: string, cfg: ClikeConfig): SyntaxRun[] {
  const runs: SyntaxRun[] = [];
  const push = (type: string, chunk: string): void => {
    if (chunk !== "") runs.push({ type, text: chunk });
  };

  const n = text.length;
  let i = 0;
  let dot = false;
  let lineStart = true;
  let prevDecl = false;
  let prevFn = false;
  let prevType: string | undefined;
  let prevText = "";
  const mem: Record<string, unknown> = cfg.state?.() ?? {};
  const kw = cfg.keywords;

  /** State handed to a hook. */
  const snapshot = (): ClikeCtx => ({ text, at: i, dot, lineStart, prevType, prevText, mem });

  const keyOf = (word: string): string => (kw.caseInsensitive === true ? word.toLowerCase() : word);

  const settle = (type: string, word: string | undefined, chunk: string): void => {
    prevType = type;
    prevText = chunk;
    lineStart = false;
    if (type !== "operator") dot = false;
    prevDecl = word !== undefined && (kw.decl?.has(keyOf(word)) ?? false);
    prevFn = word !== undefined
      && kw.fnAfter !== undefined
      && (typeof kw.fnAfter === "string" ? keyOf(word) === kw.fnAfter : kw.fnAfter.has(keyOf(word)));
  };

  const operator = (shape: string): void => {
    push("operator", shape);
    settle("operator", undefined, shape);
    dot = cfg.member.has(shape);
  };

  const classify = (word: string, after: number): string => {
    const key = keyOf(word);
    if (!dot) {
      if (kw.booleans?.has(key) === true) return "boolean";
      if (kw.nulls?.has(key) === true) return "null";
      if (kw.primitives?.has(key) === true) return "type";
      const hooked = kw.hook?.(word, after, snapshot());
      if (hooked !== undefined) return hooked;
      if (kw.reserved.has(key)) return "keyword";
      if (prevDecl) return "type";
      if (prevFn) return "fn";
    }
    const always = kw.always?.(word, snapshot());
    if (always !== undefined) return always;
    if (kw.fnPeek === true && text[skipWs(text, after)] === "(") return "fn";
    if (kw.capitalized === true && !dot && CAPITALIZED_RE.test(word)) return "type";
    return "default";
  };

  while (i < n) {
    const c = text[i]!;

    if (cfg.arm !== undefined) {
      const hit = cfg.arm(snapshot());
      if (hit !== null) {
        push(hit.type, text.slice(i, hit.end));
        if (hit.settle === false) lineStart = false;
        else settle(hit.type, undefined, text.slice(i, hit.end));
        i = hit.end;
        continue;
      }
    }

    if (isWs(c)) {
      let j = i;
      let sawNewline = false;
      while (j < n && isWs(text[j])) {
        if (text[j] === "\n") sawNewline = true;
        j++;
      }
      push("default", text.slice(i, j));
      i = j;
      if (sawNewline) lineStart = true;
      if (cfg.numbers.gapClears === true) prevType = undefined;
      continue;
    }

    let lineHit = 0;
    for (const opener of cfg.lineComments) {
      if (text.startsWith(opener, i)) {
        lineHit = opener.length;
        break;
      }
    }
    if (lineHit !== 0) {
      let j = i + lineHit;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") j++;
      push("comment", text.slice(i, j));
      if (cfg.commentsSettle !== false) settle("comment", undefined, text.slice(i, j));
      else lineStart = false;
      i = j;
      continue;
    }

    const block = cfg.blockComment;
    if (block !== undefined && text.startsWith(block.open, i)) {
      const j = block.nested === true
        ? endOfNestedComment(text, i, block.open, block.close)
        : (() => {
            const end = text.indexOf(block.close, i + block.open.length);
            return end === -1 ? n : end + block.close.length;
          })();
      push("comment", text.slice(i, j));
      if (cfg.commentsSettle !== false) settle("comment", undefined, text.slice(i, j));
      else lineStart = false;
      i = j;
      continue;
    }

    let literalEnd = -1;
    let literalType = "default";
    for (const arm of cfg.literals) {
      const end = arm.scan(text, i);
      if (end !== -1) {
        literalEnd = end;
        literalType = arm.type;
        break;
      }
    }
    if (literalEnd !== -1) {
      push(literalType, text.slice(i, literalEnd));
      settle(literalType, undefined, text.slice(i, literalEnd));
      i = literalEnd;
      continue;
    }

    if (cfg.ident.start.test(c)) {
      let j = i;
      while (j < n && cfg.ident.rest.test(text[j]!)) j++;
      if (cfg.wordMarks !== undefined) j = cfg.wordMarks(text, j);
      const word = text.slice(i, j);
      const glued = cfg.word?.(word, text, j, snapshot()) ?? null;
      if (glued !== null) {
        push(glued.type, text.slice(i, glued.end));
        settle(glued.type, undefined, text.slice(i, glued.end));
        i = glued.end;
        continue;
      }
      const type = classify(word, j);
      push(type, word);
      settle(type, word, word);
      i = j;
      continue;
    }

    if (cfg.numbers.start(c, text[i + 1])) {
      const end = cfg.numbers.scan(text, i);
      const word = text.slice(i, end);
      const lookalike = cfg.numbers.dotLed === true && c === "." && prevType === "number";
      const type = !lookalike && cfg.numbers.valid.test(word) ? "number" : "default";
      push(type, word);
      settle(type, undefined, word);
      i = end;
      continue;
    }

    if (cfg.operators.four !== undefined) {
      const shape = text.slice(i, i + 4);
      if (cfg.operators.four.has(shape)) {
        i += 4;
        operator(shape);
        continue;
      }
    }
    if (cfg.operators.three !== undefined) {
      const shape = text.slice(i, i + 3);
      if (cfg.operators.three.has(shape)) {
        i += 3;
        operator(shape);
        continue;
      }
    }
    const two = text.slice(i, i + 2);
    if (cfg.operators.two.has(two)) {
      i += 2;
      operator(two);
      continue;
    }
    if (cfg.operators.one.test(c)) {
      i += 1;
      operator(c);
      continue;
    }

    push("default", c);
    settle("default", undefined, c);
    i += 1;
  }

  return runs;
}
