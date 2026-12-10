// sauce P1: the step-limited backtracking regex engine (DESIGN 5.5, settled).
//
// Decision (settled 2): "a step-limited backtracking matcher, not a
// linear-time engine." The guarantee is a COUNT, not an asymptote: at most
// REGEX_STEP_BUDGET dispatches per attempt, then a clean hint-carrying error.
// That is exactly what a seeded PRNG suite can hammer (5.5): "every attempt
// returns a result or throws RegexBudget within the step cap."
//
// THE RESTRICTED LANGUAGE (frozen here; the differential suite pins it
// against host RegExp, which IS the reference implementation of the same
// restricted language):
//
//   atom      "." (any code unit except \n \r U+2028 U+2029 -- host parity)
//             ^ $ (string anchors: ^ at start, $ at end; host parity)
//             ( alt )          capturing group
//             (?: alt )        non-capturing group
//             [class]          character class: ranges, ^ negation, escapes
//             \d \D \w \W \s \S   (ASCII \d \w; the host's exact \s set)
//             \n \t \r \f \v   control escapes
//             \X               backslash + punctuation = literal X
//             literal          any other code unit
//   quant     * + ? {n} {n,} {n,m}   greedy only
//   alt       |
//
//   NOT supported (each a clean regex_syntax error, never a crash):
//   lazy quantifiers (*?), lookaround (?= (?! (?< (?<!, backreferences \1,
//   named groups, flags, \b, \xNN, \cX, unknown letter escapes, empty
//   classes ([] and [^]), quantified anchors, repeat bounds above
//   REGEX_REPEAT_MAX, and `{n,m}` with m < n (the host SyntaxErrors there
//   too -- parity).
//
// Matching semantics: leftmost match, then leftmost-first (Perl/JS
// preference order) -- the host's own semantics for flagless RegExp, which
// is what makes the differential suite meaningful. Everything is UTF-16
// code-unit based, like the host without the u flag.
//
// THE ENGINE, in one paragraph: recursive backtracking with continuation
// passing, one step charged per node dispatch. Quantifiers take two paths.
// The FAST path handles children with a unique instance end per position
// (width-1 atoms, sequences, equal-width alternations, groups thereof) and
// no captures inside: it collects instance ends iteratively (no per-
// repetition recursion, no JS-stack risk) and tries the continuation
// longest-first down to the minimum. Everything else takes the RECURSIVE
// path -- full backtracking into nested alternations and quantifiers, with
// a repetition-nesting depth cap so a pathological subject errors cleanly
// (regex_budget) instead of overflowing the JS stack. Captures use
// save/restore slots: when a node fails, its slots go back to their entry
// values, so a successful match reports the values of the successful path.
//
// KNOWN DIVERGENCE from the host (documented, pinned by tests): for
// quantified atoms that can match EMPTY (the nested-quantifier edge class,
// excluded from the differential generator by construction), sauce lets a
// zero-width iteration count toward the minimum and stop extension, and the
// zero-width iteration's capture persists. Host V8 differs on some capture
// VALUES there (e.g. `(a*)*` on "aaa" reports "aaa", sauce reports "");
// match/no-match, start and end agree.

import { SauceError, sauceError } from "./errors.ts";
import {
  REGEX_QUANT_DEPTH_CAP,
  REGEX_REPEAT_MAX,
  REGEX_STEP_BUDGET,
} from "./limits.ts";
// The source parser's nesting cap, shared rather than mirrored (M2): two
// recursive-descent parsers over untrusted text, one number to keep honest.
import { MAX_PARSE_DEPTH } from "./parser.ts";

/** The doc's exact recovery guidance for the catastrophic case (5.5). */
export const REGEX_BUDGET_HINT =
  "pattern may be catastrophic; simplify, anchor, or use a literal search";

const REGEX_SYNTAX_HINT =
  "sauce regex supports: literals, . (not newline/CR/U+2028/U+2029), ^ $ anchors, " +
  "classes [a-z0-9] with ^ negation, \\d \\w \\s (and negations), groups ( ) (?: ), " +
  "alternation |, greedy quantifiers * + ? {n} {n,} {n,m}. No lazy quantifiers, " +
  "lookaround, backreferences, named groups, flags, \\b, or empty classes.";

// Host-exact class sets (probed against the runtime, pinned by tests).
const DIGIT_RANGES: readonly (readonly [number, number])[] = [[0x30, 0x39]];
const WORD_RANGES: readonly (readonly [number, number])[] = [
  [0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a],
];
const SPACE_RANGES: readonly (readonly [number, number])[] = [
  [0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680],
  [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f],
  [0x3000, 0x3000], [0xfeff, 0xfeff],
];

const CONTROL_ESCAPES: ReadonlyMap<string, number> = new Map([
  ["n", 0x0a], ["t", 0x09], ["r", 0x0d], ["f", 0x0c], ["v", 0x0b],
]);

// ── compiled program ────────────────────────────────────────────────────────

type RNode =
  | { t: "char"; ch: string }
  | { t: "class"; negate: boolean; ranges: readonly (readonly [number, number])[] }
  | { t: "any" }
  | { t: "anchor"; which: "start" | "end" }
  | { t: "group"; index: number; child: RNode | null } // index 0 = non-capturing
  | { t: "alt"; branches: RNode[] }
  | { t: "seq"; parts: RNode[] }
  | { t: "quant"; child: RNode; min: number; max: number; fast: boolean };

export interface RegexProgram {
  readonly pattern: string;
  readonly groupCount: number;
  /** @internal -- the compiled tree; tests go through regexExec/regexFindAll. */
  readonly root: RNode;
}

export interface RegexMatch {
  /** Code-unit index of the match start in the subject. */
  readonly start: number;
  /** Code-unit index one past the match end. */
  readonly end: number;
  /** Capture group texts; groups[0] is the whole match, null = did not participate. */
  readonly groups: (string | null)[];
}

export interface RegexAttempt {
  readonly match: RegexMatch | null;
  /** Dispatches consumed by this attempt (never above the budget). */
  readonly steps: number;
}

/** Thrown when an attempt exhausts its step budget or the repetition-nesting
 *  cap. Carries the steps actually used so the fuzz suite can pin
 *  "the step counter never exceeds the cap". */
export class SauceRegexBudgetError extends SauceError {
  readonly stepsUsed: number;

  constructor(message: string, stepsUsed: number) {
    super("regex_budget", message, REGEX_BUDGET_HINT);
    this.name = "SauceRegexBudgetError";
    this.stepsUsed = stepsUsed;
  }
}

// ── compiler ────────────────────────────────────────────────────────────────

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

class PatternParser {
  #src: string;
  #i = 0;
  #groupCount = 0;
  /** Live group-nesting depth. Groups are the compiler's only recursion
   *  cycle (alt -> seq -> quantified -> atom -> group), so this one counter
   *  is the whole stack guard: 20k nested groups is a regex_syntax error,
   *  never a RangeError from the JS stack. */
  #depth = 0;

  constructor(src: string) {
    this.#src = src;
  }

  parse(): RegexProgram {
    const root = this.#parseAlt();
    const ch = this.#src[this.#i];
    if (ch === ")") this.#syntaxError("unmatched ')'");
    if (ch !== undefined) this.#syntaxError(`unexpected '${ch}'`);
    return { pattern: this.#src, groupCount: this.#groupCount, root };
  }

  #syntaxError(message: string): never {
    throw sauceError("regex_syntax", `regex: ${message}`, REGEX_SYNTAX_HINT);
  }

  #peek(): string | undefined {
    return this.#src[this.#i];
  }

  #parseAlt(): RNode {
    const branches: RNode[] = [this.#parseSeq()];
    while (this.#peek() === "|") {
      this.#i++;
      branches.push(this.#parseSeq());
    }
    return branches.length === 1 ? branches[0]! : { t: "alt", branches };
  }

  #parseSeq(): RNode {
    const parts: RNode[] = [];
    while (true) {
      const ch = this.#peek();
      if (ch === undefined || ch === "|" || ch === ")") break;
      parts.push(this.#parseQuantified());
    }
    if (parts.length === 0) return { t: "seq", parts: [] };
    return parts.length === 1 ? parts[0]! : { t: "seq", parts };
  }

  #parseQuantified(): RNode {
    const atom = this.#parseAtom();
    const q = this.#parseQuantifier();
    if (q === null) return atom;
    if (atom.t === "anchor") this.#syntaxError("quantifier after an anchor is not supported");
    return { t: "quant", child: atom, min: q.min, max: q.max, fast: false };
  }

  #parseAtom(): RNode {
    const ch = this.#peek();
    if (ch === undefined) this.#syntaxError("unexpected end of pattern");
    switch (ch) {
      case ".":
        this.#i++;
        return { t: "any" };
      case "^":
        this.#i++;
        return { t: "anchor", which: "start" };
      case "$":
        this.#i++;
        return { t: "anchor", which: "end" };
      case "(":
        return this.#parseGroup();
      case "[":
        return this.#parseClass();
      case "\\":
        return this.#parseEscapeAtom();
      case "*":
      case "+":
      case "?":
        this.#syntaxError("quantifier with nothing to repeat");
      case "{": {
        // A well-formed brace quantifier at atom position has nothing to
        // repeat (host: SyntaxError); a malformed one is a literal '{'.
        const form = this.#scanBraceForm();
        if (form !== null) this.#syntaxError("quantifier with nothing to repeat");
        this.#i++;
        return { t: "char", ch: "{" };
      }
      default: {
        this.#i++;
        return { t: "char", ch };
      }
    }
  }

  /** Scan a `{n}` / `{n,}` / `{n,m}` form at the cursor WITHOUT consuming on
   *  failure. Returns { min, max } (max Infinity for `{n,}`; max = min for
   *  `{n}`) or null when the text is not a well-formed form. Throws on the
   *  two well-formed-but-refused shapes: m < n (host SyntaxError parity) and
   *  bounds above REGEX_REPEAT_MAX (sauce tightening). */
  #scanBraceForm(): { min: number; max: number } | null {
    const save = this.#i;
    if (this.#peek() !== "{") return null;
    this.#i++;
    const min = this.#scanDigits();
    if (min === null) {
      this.#i = save;
      return null; // `{,5}` and `{` are literals in the host
    }
    let max = min;
    let comma = false;
    if (this.#peek() === ",") {
      comma = true;
      this.#i++;
      const d = this.#scanDigits();
      if (d !== null) max = d;
      else max = Infinity;
    }
    if (this.#peek() !== "}") {
      this.#i = save;
      return null;
    }
    if (comma && max < min) this.#syntaxError("numbers out of order in {} quantifier");
    if (min > REGEX_REPEAT_MAX || (max !== Infinity && max > REGEX_REPEAT_MAX)) {
      this.#syntaxError(`repeat bound above ${REGEX_REPEAT_MAX} is not supported`);
    }
    this.#i++; // past }
    return { min, max };
  }

  #scanDigits(): number | null {
    const start = this.#i;
    let value = 0;
    while (isDigit(this.#peek() ?? "")) {
      value = value * 10 + Number(this.#src[this.#i]);
      this.#i++;
      if (value > Number.MAX_SAFE_INTEGER) {
        this.#i = start;
        return null;
      }
    }
    return this.#i > start ? value : null;
  }

  #parseQuantifier(): { min: number; max: number } | null {
    const ch = this.#peek();
    if (ch === "*") {
      this.#i++;
      return { min: 0, max: Infinity };
    }
    if (ch === "+") {
      this.#i++;
      return { min: 1, max: Infinity };
    }
    if (ch === "?") {
      this.#i++;
      return { min: 0, max: 1 };
    }
    if (ch !== "{") return null;
    const form = this.#scanBraceForm();
    if (form === null) return null; // literal '{' handled by the caller's next atom
    return form;
  }

  #parseGroup(): RNode {
    this.#depth++;
    if (this.#depth > MAX_PARSE_DEPTH) {
      this.#syntaxError(`nesting deeper than ${MAX_PARSE_DEPTH} groups`);
    }
    try {
      return this.#parseGroupBody();
    } finally {
      this.#depth--;
    }
  }

  #parseGroupBody(): RNode {
    this.#i++; // (
    if (this.#peek() === "?") {
      this.#i++;
      if (this.#peek() === ":") {
        this.#i++;
        const child = this.#parseAlt();
        this.#expectClose();
        return { t: "group", index: 0, child };
      }
      this.#syntaxError("lookaround and named groups are not supported");
    }
    this.#groupCount++;
    // Capture the index BEFORE parsing the child: a nested group bumps the
    // counter while the child parses, and reading it afterwards would hand
    // the outer group the inner group's index.
    const index = this.#groupCount;
    const child = this.#parseAlt();
    this.#expectClose();
    return { t: "group", index, child };
  }

  #expectClose(): void {
    if (this.#peek() !== ")") this.#syntaxError("unmatched '(' -- expected ')'");
    this.#i++;
  }

  #parseEscapeAtom(): RNode {
    this.#i++; // backslash
    const ch = this.#peek();
    if (ch === undefined) this.#syntaxError("pattern ends with a backslash");
    this.#i++;
    if (ch === "d" || ch === "D" || ch === "w" || ch === "W" || ch === "s" || ch === "S") {
      const ranges =
        ch === "d" || ch === "D" ? DIGIT_RANGES :
        ch === "w" || ch === "W" ? WORD_RANGES : SPACE_RANGES;
      return { t: "class", negate: ch === "D" || ch === "W" || ch === "S", ranges };
    }
    const control = CONTROL_ESCAPES.get(ch);
    if (control !== undefined) return { t: "char", ch: String.fromCharCode(control) };
    if (isDigit(ch)) this.#syntaxError("backreferences are not supported");
    if (isAsciiLetter(ch)) {
      this.#syntaxError(`unknown escape \\${ch}`);
    }
    // Punctuation identity escape (host parity: \. \* \\ \( etc. are literal).
    return { t: "char", ch };
  }

  #parseClass(): RNode {
    this.#i++; // [
    const negate = this.#peek() === "^";
    if (negate) this.#i++;
    const ranges: [number, number][] = [];
    let first = true;
    while (true) {
      const ch = this.#peek();
      if (ch === undefined) this.#syntaxError("unterminated character class");
      if (ch === "]" && !first) {
        this.#i++;
        break;
      }
      first = false;
      const member = this.#parseClassMember();
      // A range applies only after a single-code-unit member and only when
      // the '-' is not the closing or a trailing literal.
      const next = this.#src[this.#i + 1];
      if (member.single !== null && this.#peek() === "-" && next !== undefined && next !== "]") {
        this.#i++; // past '-'
        const hiMember = this.#parseClassMember();
        if (hiMember.single === null) this.#syntaxError("range endpoint must be a single character");
        const hi = hiMember.single!;
        if (hi < member.single) this.#syntaxError("range out of order in character class");
        ranges.push([member.single, hi]);
      } else {
        for (const [lo, hi] of member.ranges) ranges.push([lo, hi]);
      }
    }
    if (ranges.length === 0) this.#syntaxError("empty character class is not supported");
    return { t: "class", negate, ranges };
  }

  #parseClassMember(): { ranges: (readonly [number, number])[]; single: number | null } {
    const ch = this.#peek()!;
    if (ch !== "\\") {
      this.#i++;
      const cu = ch.charCodeAt(0);
      return { ranges: [[cu, cu]], single: cu };
    }
    this.#i++; // backslash
    const esc = this.#peek();
    if (esc === undefined) this.#syntaxError("character class ends with a backslash");
    this.#i++;
    if (esc === "d" || esc === "D" || esc === "w" || esc === "W" || esc === "s" || esc === "S") {
      this.#syntaxError(`\\${esc} shorthand inside a class is not supported; list the ranges`);
    }
    const control = CONTROL_ESCAPES.get(esc);
    if (control !== undefined) return { ranges: [[control, control]], single: control };
    if (isDigit(esc)) this.#syntaxError("backreferences are not supported");
    if (isAsciiLetter(esc)) this.#syntaxError(`unknown escape \\${esc} in character class`);
    const cu = esc.charCodeAt(0);
    return { ranges: [[cu, cu]], single: cu };
  }
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

// ── linear classification (the fast path's precondition) ────────────────────

/** True when the node has exactly one possible instance end per position
 *  (so an iterative end-collection is faithful) and is never zero-width. */
function linearUnique(node: RNode): boolean {
  switch (node.t) {
    case "char":
    case "class":
    case "any":
      return true;
    case "anchor":
      return false;
    case "group":
      return node.child !== null && linearUnique(node.child);
    case "seq": {
      if (node.parts.length === 0) return false;
      for (const part of node.parts) {
        if (!linearUnique(part)) return false;
      }
      return true;
    }
    case "alt": {
      if (node.branches.length === 0) return false;
      let width = -1;
      for (const branch of node.branches) {
        if (!linearUnique(branch)) return false;
        const w = uniqueWidth(branch);
        if (width === -1) width = w;
        else if (w !== width) return false; // differing widths break end-uniqueness
      }
      return width >= 1;
    }
    case "quant":
      return false;
  }
}

function uniqueWidth(node: RNode): number {
  switch (node.t) {
    case "char":
    case "class":
    case "any":
      return 1;
    case "seq": {
      let sum = 0;
      for (const part of node.parts) sum += uniqueWidth(part);
      return sum;
    }
    case "alt":
      return uniqueWidth(node.branches[0]!);
    case "group":
      return node.child === null ? 0 : uniqueWidth(node.child);
    case "anchor":
      return 0;
    case "quant":
      return 0;
  }
}

function hasCaptures(node: RNode): boolean {
  switch (node.t) {
    case "group":
      return node.index >= 1 || (node.child !== null && hasCaptures(node.child));
    case "alt":
      return node.branches.some(hasCaptures);
    case "seq":
      return node.parts.some(hasCaptures);
    case "quant":
      return hasCaptures(node.child);
    default:
      return false;
  }
}

/** Post-compile pass: tag each quantifier with the fast-path flag. */
function annotateFast(root: RNode): void {
  switch (root.t) {
    case "group":
      if (root.child !== null) annotateFast(root.child);
      break;
    case "alt":
      for (const b of root.branches) annotateFast(b);
      break;
    case "seq":
      for (const p of root.parts) annotateFast(p);
      break;
    case "quant": {
      annotateFast(root.child);
      root.fast = linearUnique(root.child) && !hasCaptures(root.child);
      break;
    }
    default:
      break;
  }
}

// ── matcher ─────────────────────────────────────────────────────────────────

const EMPTY_SEQ: RNode = { t: "seq", parts: [] };
const ACCEPT = (p: number): number => p;

function inRanges(ranges: readonly (readonly [number, number])[], cu: number): boolean {
  for (const [lo, hi] of ranges) {
    if (cu >= lo && cu <= hi) return true;
  }
  return false;
}

class Matcher {
  #subject: string;
  #len: number;
  #budget: number;
  #steps = 0;
  #slots: number[]; // pairs [start, end] per capture slot; -1 = did not participate

  constructor(subject: string, budget: number, groupCount: number) {
    this.#subject = subject;
    this.#len = subject.length;
    this.#budget = budget;
    this.#slots = new Array<number>(2 * (groupCount + 1)).fill(-1);
  }

  get steps(): number {
    return this.#steps;
  }

  /** One step per node dispatch; the budget check precedes the dispatch, so
   *  the counter NEVER exceeds the budget (5.5 invariant 2, the tightest
   *  reading: "never exceeds the cap by more than one dispatch"). */
  #tick(): void {
    if (this.#steps >= this.#budget) {
      throw new SauceRegexBudgetError(
        `regex exhausted its ${this.#budget}-step budget`,
        this.#steps,
      );
    }
    this.#steps++;
  }

  /** Leftmost match at or after `from`, or null. One search shares the
   *  attempt's step counter and slot state. */
  search(root: RNode, from: number): RegexMatch | null {
    for (let s = from; s <= this.#len; s++) {
      this.#slots.fill(-1);
      this.#slots[0] = s;
      const end = this.#matchNode(root, s, ACCEPT);
      if (end >= 0) {
        this.#slots[1] = end;
        return this.#buildMatch();
      }
    }
    return null;
  }

  #matchNode(node: RNode, pos: number, k: (p: number) => number): number {
    this.#tick();
    switch (node.t) {
      case "char": {
        if (pos >= this.#len) return -1;
        return this.#subject[pos] === node.ch ? k(pos + 1) : -1;
      }
      case "class": {
        if (pos >= this.#len) return -1;
        const cu = this.#subject.charCodeAt(pos);
        const hit = inRanges(node.ranges, cu);
        return (node.negate ? !hit : hit) ? k(pos + 1) : -1;
      }
      case "any": {
        if (pos >= this.#len) return -1;
        const cu = this.#subject.charCodeAt(pos);
        // Host parity (probed): `.` excludes \n \r U+2028 U+2029.
        return cu !== 0x0a && cu !== 0x0d && cu !== 0x2028 && cu !== 0x2029 ? k(pos + 1) : -1;
      }
      case "anchor":
        return (node.which === "start" ? pos === 0 : pos === this.#len) ? k(pos) : -1;
      case "group": {
        if (node.index === 0) {
          return node.child === null ? k(pos) : this.#matchNode(node.child, pos, k);
        }
        const slot = 2 * node.index;
        const savedStart = this.#slots[slot]!;
        const savedEnd = this.#slots[slot + 1]!;
        this.#slots[slot] = pos;
        const r = this.#matchNode(
          node.child === null ? EMPTY_SEQ : node.child,
          pos,
          (p) => {
            this.#slots[slot + 1] = p;
            return k(p);
          },
        );
        if (r < 0) {
          this.#slots[slot] = savedStart;
          this.#slots[slot + 1] = savedEnd;
        }
        return r;
      }
      case "alt": {
        for (const branch of node.branches) {
          const r = this.#matchNode(branch, pos, k);
          if (r >= 0) return r;
        }
        return -1;
      }
      case "seq":
        return this.#matchSeq(node.parts, 0, pos, k);
      case "quant":
        return this.#matchQuant(node, pos, k, 0, 0);
    }
  }

  #matchSeq(parts: readonly RNode[], i: number, pos: number, k: (p: number) => number): number {
    if (i === parts.length) return k(pos);
    const part = parts[i]!;
    return this.#matchNode(part, pos, (p) => this.#matchSeq(parts, i + 1, p, k));
  }

  #matchQuant(node: RNode & { t: "quant" }, pos: number, k: (p: number) => number, count: number, depth: number): number {
    if (node.fast) return this.#matchQuantFast(node, pos, k);
    if (depth > REGEX_QUANT_DEPTH_CAP) {
      throw new SauceRegexBudgetError(
        `regex repetition nesting deeper than ${REGEX_QUANT_DEPTH_CAP} (subject too repetitive for the backtracker)`,
        this.#steps,
      );
    }
    const { child, min, max } = node;
    // Greedy preference: try one more instance first; when the extension
    // fails, fall back to the continuation at the current count. A
    // zero-width instance counts as one iteration and stops extension (the
    // documented divergence rule -- see the module header).
    if (count < max) {
      const r = this.#matchNode(child, pos, (p2) => {
        if (p2 === pos) {
          if (count + 1 >= min) return k(pos);
          return this.#matchQuant(node, pos, k, count + 1, depth + 1);
        }
        return this.#matchQuant(node, p2, k, count + 1, depth + 1);
      });
      if (r >= 0) return r;
    }
    if (count >= min) return k(pos);
    return -1;
  }

  /** Fast path: capture-free child with a unique instance end per position.
   *  Collect ends iteratively (no per-repetition recursion), then try the
   *  continuation longest-first down to the minimum. */
  #matchQuantFast(node: RNode & { t: "quant" }, pos: number, k: (p: number) => number): number {
    const { child, min, max } = node;
    const ends: number[] = [pos];
    let cur = pos;
    while (ends.length - 1 < max && cur < this.#len) {
      const e = this.#uniqueEnd(child, cur);
      if (e < 0) break;
      ends.push(e);
      cur = e;
    }
    const n = ends.length - 1;
    for (let c = n; c >= min; c--) {
      const r = k(ends[c]!);
      if (r >= 0) return r;
    }
    return -1;
  }

  /** The unique instance end of a linear-unique node, or -1. Ticks per
   *  dispatch like every other match path. */
  #uniqueEnd(node: RNode, pos: number): number {
    this.#tick();
    switch (node.t) {
      case "char":
        return pos < this.#len && this.#subject[pos] === node.ch ? pos + 1 : -1;
      case "class": {
        if (pos >= this.#len) return -1;
        const cu = this.#subject.charCodeAt(pos);
        const hit = inRanges(node.ranges, cu);
        return (node.negate ? !hit : hit) ? pos + 1 : -1;
      }
      case "any": {
        if (pos >= this.#len) return -1;
        const cu = this.#subject.charCodeAt(pos);
        return cu !== 0x0a && cu !== 0x0d && cu !== 0x2028 && cu !== 0x2029 ? pos + 1 : -1;
      }
      case "seq": {
        let p = pos;
        for (const part of node.parts) {
          p = this.#uniqueEnd(part, p);
          if (p < 0) return -1;
        }
        return p;
      }
      case "alt": {
        for (const branch of node.branches) {
          const r = this.#uniqueEnd(branch, pos);
          if (r >= 0) return r;
        }
        return -1;
      }
      case "group":
        return node.child === null ? pos : this.#uniqueEnd(node.child, pos);
      default:
        return -1; // unreachable: only linear-unique children reach here
    }
  }

  #buildMatch(): RegexMatch {
    const groups: (string | null)[] = [];
    const slotCount = this.#slots.length / 2;
    for (let i = 0; i < slotCount; i++) {
      const start = this.#slots[2 * i]!;
      const end = this.#slots[2 * i + 1]!;
      groups.push(start >= 0 && end >= start ? this.#subject.slice(start, end) : null);
    }
    return { start: this.#slots[0]!, end: this.#slots[1]!, groups };
  }
}

// ── public API ──────────────────────────────────────────────────────────────

/** Compile a pattern. Throws SauceError kind regex_syntax for anything
 *  outside the restricted language -- and ONLY that (the fuzz contract). */
export function compileRegex(pattern: string): RegexProgram {
  const program = new PatternParser(pattern).parse();
  annotateFast(program.root);
  return program;
}

/** One match attempt: fresh REGEX_STEP_BUDGET (5.5: "budget is per attempt
 *  and recharged per call"). Returns the leftmost match or null; throws
 *  SauceError regex_syntax (compile) or SauceRegexBudgetError (budget). */
export function regexExec(
  pattern: string,
  subject: string,
  budget: number = REGEX_STEP_BUDGET,
): RegexAttempt {
  const program = compileRegex(pattern);
  const matcher = new Matcher(subject, budget, program.groupCount);
  return { match: matcher.search(program.root, 0), steps: matcher.steps };
}

export interface RegexFindAllResult {
  readonly matches: RegexMatch[];
  /** Dispatches consumed by the whole call (never above the budget). */
  readonly steps: number;
}

/** All non-overlapping matches, JS `g`-flag advance semantics (an empty
 *  match advances the search by one; probed and pinned). ONE attempt's
 *  budget covers the whole call -- a chatty find-all cannot amortize. */
export function regexFindAll(
  pattern: string,
  subject: string,
  budget: number = REGEX_STEP_BUDGET,
): RegexFindAllResult {
  const program = compileRegex(pattern);
  const matcher = new Matcher(subject, budget, program.groupCount);
  const matches: RegexMatch[] = [];
  let from = 0;
  while (from <= subject.length) {
    const m = matcher.search(program.root, from);
    if (m === null) break;
    matches.push(m);
    from = m.end === m.start ? m.start + 1 : m.end;
  }
  return { matches, steps: matcher.steps };
}