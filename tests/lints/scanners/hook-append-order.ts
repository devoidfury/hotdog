import { readFileSync } from "node:fs";
// Session-log write-ordering scanner. Pure function over a repo root.
//
// The rule text (quoted AGENTS.md), sub-patterns, and known ceilings live in
// ../hook-append-order.test.ts; this module is the implementation.
//
// Method: over every file that calls the write queue, extract function-body
// regions (computed hook entries, assigned arrows, async methods), compute the
// transitive enqueue-bearing name set (queuedAppend/queuedFsyncAppend plus
// local helpers whose bodies call an enqueuer), then walk each region that
// enqueues, statement-ordered. State: SUSPENDED (an await has run on the live
// path) -- an enqueue call reached while suspended is a violation. Every
// await suspends, but the enqueue calls inside an awaited expression
// evaluate synchronously BEFORE the suspension, so they are checked against
// the pre-await state first (the `await enq(...)` shape is how every
// durability record lands). A block ending in return/throw only applies to
// paths that LEAVE, so its awaits never poison the continuation after it.

import {
  findMatching,
  lineText,
  listSourceFiles,
  maskCode,
  normalizeSnippet,
  relPath,
  Violation,
} from "../harness.ts";

const QUEUE_FNS = ["queuedAppend", "queuedFsyncAppend"];

interface Region {
  name: string | null;
  hook: boolean;
  /** Body span, exclusive of the braces. */
  start: number;
  end: number;
}

function skipWs(src: string, i: number, end: number): number {
  while (i < end && /\s/.test(src[i]!)) i++;
  return i;
}

/** Index of the `=>` at bracket-depth 0 after a parameter list; -1 when the
 *  body opens as a block instead (method) or a `;` aborts the declaration. */
function findArrow(src: string, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length - 1; i++) {
    const c = src[i]!;
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth === 0 && c === "=" && src[i + 1] === ">") return i;
    else if (depth === 0 && c === "{") return -1;
  }
  return -1;
}

/** Extract every function-body region (masked source). */
function extractRegions(masked: string): Region[] {
  const regions: Region[] = [];
  const push = (name: string | null, hook: boolean, bodyOpen: number): void => {
    const end = findMatching(masked, bodyOpen, "{", "}");
    if (end !== -1) regions.push({ name, hook, start: bodyOpen + 1, end });
  };

  // Computed hook entries: [HOOKS.X]: async (payload: ...) => { ... }
  for (const m of masked.matchAll(/\[HOOKS\.[A-Z_]+\]\s*:\s*(?:async\s*)?\(/g)) {
    const open = m.index! + m[0].length - 1;
    const close = findMatching(masked, open, "(", ")");
    if (close === -1) continue;
    const arrow = findArrow(masked, close + 1);
    if (arrow === -1) continue;
    const body = skipWs(masked, arrow + 2, masked.length);
    if (masked[body] === "{") push(null, true, body);
  }

  // Assigned arrows: const NAME[: Type] = async? (...) => { ... }
  // The `(` must follow `=` directly (`= name(` is a call, not a param list).
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+?)?=\s*(?:async\s*)?\(/g)) {
    const open = m.index! + m[0].length - 1;
    const close = findMatching(masked, open, "(", ")");
    if (close === -1) continue;
    const arrow = findArrow(masked, close + 1);
    if (arrow === -1) continue;
    const body = skipWs(masked, arrow + 2, masked.length);
    if (masked[body] === "{") push(m[1]!, false, body);
  }

  // Async method shorthand: async NAME(...): T { ... } / async NAME(...) {
  for (const m of masked.matchAll(/\basync\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const close = findMatching(masked, open, "(", ")");
    if (close === -1) continue;
    let i = skipWs(masked, close + 1, masked.length);
    if (masked[i] === ":") i = masked.indexOf("{", i);
    if (i !== -1 && masked[i] === "{") push(m[1]!, false, i);
  }
  return regions;
}

/** Awaited-expression text: until `;` or newline at bracket-depth 0. */
function awaitExprText(masked: string, from: number, end: number): string {
  let depth = 0;
  for (let i = from; i < end; i++) {
    const c = masked[i]!;
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth <= 0 && (c === ";" || c === "\n")) return masked.slice(from, i);
  }
  return masked.slice(from, end);
}

/** Next depth-0 `;` at/after i (terminates a return/throw statement). */
function nextSemi(masked: string, i: number, end: number): number {
  let depth = 0;
  for (; i < end; i++) {
    const c = masked[i]!;
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth <= 0 && c === ";") return i;
  }
  return end;
}

interface WalkCtx {
  enqRe: RegExp; // \b(?:name|...)\s*\( over the enqueue-bearing set
  childRanges: Array<{ start: number; end: number }>;
}

interface State {
  suspended: boolean;
  /** terminated=true was set AT this position; any statement token after it
   *  un-terminates (the block does not end in return/throw after all). -1 =
   *  not terminated. */
  termIdx: number;
  enqTest(name: string): boolean;
}

const TOK =
  /\b(await|if|else|for|while|switch|try|catch|finally|return|throw)\b|[{}]|=>|\b[A-Za-z_$][\w$]*(?=\s*\()/g;

function walk(
  masked: string,
  raw: string,
  rel: string,
  start: number,
  end: number,
  ctx: WalkCtx,
  state: State,
  out: Violation[],
  seenLines: Set<number>,
): void {
  const lineOfRaw = (idx: number): number => {
    let n = 1;
    for (let i = 0; i < idx && i < masked.length; i++) if (masked[i] === "\n") n++;
    return n;
  };
  const flagEnqueue = (pos: number): void => {
    const line = lineOfRaw(pos);
    if (seenLines.has(line)) return;
    seenLines.add(line);
    out.push({ file: rel, snippet: normalizeSnippet(lineText(raw, pos)) });
  };

  TOK.lastIndex = start;
  let m: RegExpExecArray | null;
  while ((m = TOK.exec(masked)) !== null) {
    if (m.index >= end) {
      // Un-read the past-end match so the enclosing walk sees this token.
      TOK.lastIndex = m.index;
      return;
    }
    const i = m.index;
    if (state.termIdx >= 0 && i > state.termIdx) {
      state.termIdx = -1;
    }
    const child = ctx.childRanges.find((c) => i >= c.start && i < c.end);
    if (child) {
      TOK.lastIndex = child.end;
      continue;
    }
    const tok = m[1];

    if (tok === "await") {
      // Enqueue calls inside the awaited text evaluate before the suspension.
      const exprStart = skipWs(masked, i + 5, end);
      const expr = awaitExprText(masked, exprStart, end);
      if (state.suspended) {
        const inner = new RegExp(ctx.enqRe.source, "g");
        for (let cm; (cm = inner.exec(expr)) !== null; ) flagEnqueue(exprStart + cm.index);
      }
      state.suspended = true;
      TOK.lastIndex = exprStart + expr.length;
      continue;
    }

    if (tok === "return" || tok === "throw") {
      state.termIdx = nextSemi(masked, i + tok.length, end);
      continue;
    }

    if (tok === "if") {
      walkIf(masked, raw, rel, i, end, ctx, state, out, seenLines);
      continue;
    }

    if (tok === "for" || tok === "while") {
      const close = findMatching(masked, masked.indexOf("(", i), "(", ")");
      if (close === -1) continue;
      const bodyStart = skipWs(masked, close + 1, end);
      if (masked[bodyStart] === "{") {
        const bodyEnd = findMatching(masked, bodyStart, "{", "}");
        if (bodyEnd === -1) continue;
        walk(masked, raw, rel, bodyStart + 1, bodyEnd, ctx, state, out, seenLines);
        TOK.lastIndex = Math.max(TOK.lastIndex, bodyEnd + 1);
      }
      continue;
    }

    if (tok === "try" || tok === "catch" || tok === "finally") {
      let j = skipWs(masked, i + tok.length, end);
      if (tok === "catch" && masked[j] === "(") {
        const close = findMatching(masked, j, "(", ")");
        if (close === -1) continue;
        j = skipWs(masked, close + 1, end);
      }
      if (masked[j] === "{") {
        const bodyEnd = findMatching(masked, j, "{", "}");
        if (bodyEnd === -1) continue;
        walk(masked, raw, rel, j + 1, bodyEnd, ctx, state, out, seenLines);
        TOK.lastIndex = Math.max(TOK.lastIndex, bodyEnd + 1);
      }
      continue;
    }

    if (m[0] === "=>") {
      // Anonymous arrow body: not this region's synchronous path.
      // (Ceiling: enqueues inside anonymous callbacks are not ordered here.)
      let j = skipWs(masked, i + 2, end);
      if (masked[j] === "{") {
        const bodyEnd = findMatching(masked, j, "{", "}");
        TOK.lastIndex = bodyEnd === -1 ? j + 1 : bodyEnd + 1;
      } else {
        let depth = 0;
        while (j < end) {
          const c = masked[j]!;
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") {
            if (depth === 0) break;
            depth--;
          } else if (depth === 0 && (c === "," || c === ";")) break;
          j++;
        }
        TOK.lastIndex = j;
      }
      continue;
    }

    if (m[0] === "{") {
      // Object literal / switch body (no statement-flow inside).
      const close = findMatching(masked, i, "{", "}");
      TOK.lastIndex = close === -1 ? i + 1 : close + 1;
      continue;
    }

    // A call site (tokenizer matched the name before `(`).
    if (state.enqTest(m[0]!)) {
      if (state.suspended) flagEnqueue(i);
    }
  }
}

/** if/else-if chain with poison-merge semantics. Advances TOK past the arm
 *  taken structurally; merges then/else suspension into `state`. */
function walkIf(
  masked: string,
  raw: string,
  rel: string,
  ifIdx: number,
  end: number,
  ctx: WalkCtx,
  state: State,
  out: Violation[],
  seenLines: Set<number>,
): void {
  const condOpen = masked.indexOf("(", ifIdx);
  if (condOpen === -1 || condOpen >= end) {
    TOK.lastIndex = ifIdx + 2;
    return;
  }
  const condClose = findMatching(masked, condOpen, "(", ")");
  if (condClose === -1) {
    TOK.lastIndex = ifIdx + 2;
    return;
  }
  const thenStart = skipWs(masked, condClose + 1, end);

  const arm = (from: number): { st: State; next: number } => {
    const st: State = { suspended: state.suspended, termIdx: -1, enqTest: state.enqTest };
    let next: number;
    if (masked[from] === "{") {
      const e = findMatching(masked, from, "{", "}");
      if (e === -1) return { st, next: from + 1 };
      walk(masked, raw, rel, from + 1, e, ctx, st, out, seenLines);
      next = Math.max(TOK.lastIndex, e + 1);
    } else {
      // Single-statement arm: walk to its `;` (a leading return/throw marks
      // it terminating through the same termIdx machinery).
      const semi = nextSemi(masked, from, end);
      walk(masked, raw, rel, from, semi, ctx, st, out, seenLines);
      next = Math.max(TOK.lastIndex, semi + 1);
    }
    return { st, next };
  };

  const thenArm = arm(thenStart);
  TOK.lastIndex = thenArm.next;
  const thenTerm = thenArm.st.termIdx >= 0;
  const thenSusp = thenArm.st.suspended;

  const after = skipWs(masked, thenArm.next, end);
  if (!masked.startsWith("else", after) || /[\w$]/.test(masked[after + 4] ?? "")) {
    // No else: terminating arm leaves (no poison); falling arm poisons.
    if (!thenTerm) state.suspended ||= thenSusp;
    // The if itself is the region/block tail only if the arm terminated AND
    // it was the last statement -- the enclosing loop's termIdx rule handles
    // later statements, so mark terminated with termIdx at the arm's end.
    if (thenTerm) state.termIdx = Math.max(0, thenArm.next - 1);
    return;
  }
  const elseStart = skipWs(masked, after + 4, end);
  if (masked.startsWith("if", elseStart)) {
    // Chain: poison from the then arm if it falls through, then re-enter.
    if (!thenTerm) state.suspended ||= thenSusp;
    TOK.lastIndex = elseStart;
    return;
  }
  const elseArm = arm(elseStart);
  TOK.lastIndex = elseArm.next;
  const elseTerm = elseArm.st.termIdx >= 0;
  const elseSusp = elseArm.st.suspended;
  if (thenTerm && elseTerm) state.termIdx = Math.max(0, elseArm.next - 1);
  else if (thenTerm) state.suspended = elseSusp;
  else if (elseTerm) state.suspended = thenSusp;
  else state.suspended ||= thenSusp || elseSusp;
}

export function scanHookAppendOrder(root: string): Violation[] {
  const out: Violation[] = [];
  const fileRe = new RegExp(`\\b(?:${QUEUE_FNS.join("|")})\\s*\\(`);
  for (const file of listSourceFiles(root, "src", [".ts"])) {
    const raw = readFileSync(file, "utf8");
    if (!fileRe.test(raw)) continue; // the rule binds only write-queue users
    const masked = maskCode(raw);
    const rel = relPath(root, file);

    const regions = extractRegions(masked);

    // Transitive enqueue-bearing names.
    const enqNames = new Set<string>(QUEUE_FNS);
    for (let pass = 0; pass < 5; pass++) {
      let grew = false;
      for (const r of regions) {
        if (!r.name || enqNames.has(r.name)) continue;
        const body = masked.slice(r.start, r.end);
        if ([...enqNames].some((n) => new RegExp(`\\b${n}\\s*\\(`).test(body))) {
          enqNames.add(r.name);
          grew = true;
        }
      }
      if (!grew) break;
    }

    for (const r of regions) {
      const body = masked.slice(r.start, r.end);
      const direct = QUEUE_FNS.some((n) => new RegExp(`\\b${n}\\s*\\(`).test(body));
      if (!direct && !r.hook) continue; // plain callers are not the risk surface
      const viaHelper = [...enqNames].some(
        (n) => !QUEUE_FNS.includes(n) && new RegExp(`\\b${n}\\s*\\(`).test(body),
      );
      if (!direct && !viaHelper) continue;
      const ctx: WalkCtx = {
        enqRe: new RegExp(`\\b(?:${[...enqNames].join("|")})\\s*\\(`),
        childRanges: regions
          .filter((c) => c !== r && c.start >= r.start && c.end <= r.end)
          .map((c) => ({ start: c.start - 1, end: c.end + 1 })),
      };
      const state: State = {
        suspended: false,
        termIdx: -1,
        enqTest: (name: string) => enqNames.has(name),
      };
      walk(masked, raw, rel, r.start, r.end, ctx, state, out, new Set<number>());
    }
  }
  return out;
}
