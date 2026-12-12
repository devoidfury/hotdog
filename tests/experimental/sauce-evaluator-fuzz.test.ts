// sauce P1 budget-invariant fuzz: makeRng-driven PROGRAMS must terminate
// with bounded work or clean errors (the P1 exit criterion).
//
// THE INVARIANT, for every generated program:
//   1. parse() returns a Program or throws SauceParseError (the P0 contract;
//      the generator only emits grammar-legal source, so a parse failure
//      here is a GENERATOR bug and fails the suite);
//   2. run() returns a RunResult -- it never throws for program-level
//      problems (foreign throws are evaluator bugs and fail the suite);
//   3. steps <= maxSteps, always (the counter checks before incrementing);
//   4. a failed run carries error { kind, message, hint } with kind in the
//      frozen vocabulary and a non-empty hint (2.5: every interpreter-minted
//      error carries one);
//   5. wall-clock per run is under a generous hang-detector (5 s); with
//      maxSteps at 3000 nothing can come close except a bug;
//   6. the run is deterministic: the same program run twice reports the
//      same ok/steps/error kind.
//
// The generator emits grammar-shaped source (it goes through the REAL
// parser -- P1 consumes P0's trees, not hand-built ASTs): nested loops,
// accumulators, recursion (bounded and unbounded), giant ranges, try/catch,
// pipelines with seam violations, command calls with bad arity, unknown
// names, regex commands, output/memory-charging commands. Run under tight
// limits so every budget fires quickly.

import { describe, expect, it } from "bun:test";

import { parse } from "@experimental/sauce/parser.ts";
import { SauceParseError } from "@experimental/sauce/ast.ts";
import { run, type BuiltinDef } from "@experimental/sauce/evaluator.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { SauceBytes } from "@experimental/sauce/value.ts";
import { makeRng, type Rng } from "../fuzz/prng.ts";

const SEEDS = [7, 8, 9, 10, 11];
const PER_SEED = 150;

const LIMITS = {
  maxSteps: 3000,
  maxFrames: 24,
  maxMemoryBytes: 2_000_000,
  maxOutputBytes: 100_000,
  maxOutputItems: 500,
  regexStepBudget: 20_000,
};

const ALLOWED_KINDS = new Set([
  "type_error", "name_error", "index_error", "control_error",
  "step_limit", "stack_limit", "memory_limit", "output_limit", "timeout",
  "regex_syntax", "regex_budget", "line_too_long",
]);

const COMMANDS: Record<string, BuiltinDef> = {
  id: { call: (args) => args[0] ?? null },
  echo: { call: (args) => args.join(" ") },
  mkrec: { call: () => new Map<string, SauceValue>([["a", 1], ["b", "x"]]) },
  mklist: { call: () => [1, 2, 3] as SauceValue[] },
  mkbytes: { call: () => new SauceBytes(new Uint8Array([0x68, 0x69])) },
  mktext: { call: () => "one\ntwo\n" },
  mklines: { call: () => ["x", "y"] as SauceValue[] },
  upper: { input: "lines", call: (_a, _k, ctx) => (ctx.stream as string[]).map((l) => l.toUpperCase()) },
  joinl: { input: "lines", call: (_a, _k, ctx) => (ctx.stream as string[]).join("|") },
  catgrep: { call: (_a, _k, ctx) => (ctx.regexExec("(a+)+$", "a".repeat(40) + "b") !== null) },
  spew: { call: (_a, _k, ctx) => { ctx.chargeOutput(60_000, 100); return null; } },
  memhog: { call: (_a, _k, ctx) => { ctx.chargeMemory(1_500_000); return null; } },
  kw: { call: (_a, kwargs) => kwargs.get("depth") ?? null },
};

// ── the generator ───────────────────────────────────────────────────────────

interface GenState {
  names: string[];   // bind targets and fn params seen so far
  fns: string[];     // defined fn names
  loopDepth: number;
  inFn: boolean;
  counter: number;
}

const INTS = [0, 1, 2, 3, 5, -1, -2, 1.5, 10, 100, 1000, 100000];
const RANGE_BOUNDS = [0, 1, 2, 3, 5, 10, -2, 1.5, 100, 5000, 100000];

function freshName(state: GenState, prefix: string): string {
  state.counter++;
  return `${prefix}${state.counter}`;
}

function genExpr(rng: Rng, state: GenState, depth: number): string {
  const roll = rng.int(10);
  if (depth <= 0 || roll < 3) return String(rng.pick(INTS));
  if (roll < 4) return `"s${rng.int(5)}"`;
  if (roll < 5) return rng.pick(["true", "false", "null"]);
  if (roll < 6 && state.names.length > 0) return rng.pick(state.names);
  if (roll < 7) return `${rng.pick(INTS)} + ${rng.pick(INTS)}`;
  if (roll < 8) return `${rng.pick(INTS)}..${rng.pick(RANGE_BOUNDS)}`;
  if (roll < 9) return `[${rng.pick(INTS)}, ${rng.pick(INTS)}]`;
  // calls and postfix forms -- expression position is where the grammar
  // puts indexing, member access and concatenation
  const fname = rng.pick(["id", "echo", "mkrec", "mklist", "mktext", "kw", ...state.fns]);
  const nargs = rng.int(3);
  const args: string[] = [];
  for (let i = 0; i < nargs; i++) args.push(genExpr(rng, state, depth - 1));
  if (rng.int(5) === 0) args.push(`depth: ${rng.pick(INTS)}`);
  let call = `${fname}(${args.join(", ")})`;
  if (rng.int(4) === 0 && state.names.length > 0) {
    call = rng.int(2) === 0 ? `${call}[${rng.pick([0, 1, 99, -1])}]` : `${call}.field`;
  }
  return call;
}

function genCond(rng: Rng, state: GenState): string {
  const roll = rng.int(4);
  if (roll === 0) return "true";
  if (roll === 1) return "false";
  if (roll === 2 && state.names.length > 0) return `${rng.pick(state.names)} < ${rng.pick(INTS)}`;
  return `${rng.pick(INTS)} ${rng.pick(["<", "<=", ">", ">=", "==", "!="])} ${rng.pick(INTS)}`;
}

function genStmt(rng: Rng, state: GenState, depth: number): string {
  const roll = rng.int(12);
  if (depth <= 0) {
    // leaves: simple statements
    const leaf = rng.int(4);
    if (leaf === 0) {
      const name = freshName(state, "v");
      state.names.push(name);
      return `${name} = ${genExpr(rng, state, 0)}`;
    }
    if (leaf === 1) return rng.pick([`id ${rng.pick(INTS)}`, `echo "a" b`, `nosuchcmd x`]);
    if (leaf === 2) return `${rng.pick(["id", "echo"])}(${genExpr(rng, state, 0)})`;
    return `${rng.pick(INTS)} + ${rng.pick(INTS)}`;
  }
  if (roll === 0 || roll === 1) {
    // binding (the accumulator shape and friends)
    const name = freshName(state, "v");
    state.names.push(name);
    const rhs = rng.int(4);
    if (rhs === 0) return `${name} = 0 + ${name === "v1" ? rng.pick(state.names) : rng.pick(INTS)}`;
    if (rhs === 1) return `${name} = ${rng.pick(RANGE_BOUNDS)}..${rng.pick(RANGE_BOUNDS)}`;
    if (rhs === 2) return `${name} = ${genExpr(rng, state, depth - 1)}`;
    return `${name} = id(${genExpr(rng, state, depth - 1)})`;
  }
  if (roll === 2) {
    // if / elif / else -- P0's frozen dispatch: elif/else hug the '}'
    const body = () => genStmt(rng, state, depth - 1);
    const nElif = rng.int(3);
    let out = `if ${genCond(rng, state)} { ${body()} }`;
    for (let i = 0; i < nElif; i++) out += ` elif ${genCond(rng, state)} { ${body()} }`;
    if (rng.int(2) === 0) out += ` else { ${body()} }`;
    return out;
  }
  if (roll === 3) {
    // for over a range, list, or (sometimes) a record
    const varName = freshName(state, "i");
    const iterable = rng.int(5) === 0 ? "mkrec()" : rng.int(3) === 0 ? "mklist()" : `${rng.pick(RANGE_BOUNDS)}..${rng.pick(RANGE_BOUNDS)}`;
    const body = genBlockBody(rng, state, depth - 1);
    state.names.push(varName);
    return `for ${varName} in ${iterable} { ${body} }`;
  }
  if (roll === 4) {
    // while -- with or without a break; runaway is fine (budgets catch it)
    const cond = rng.int(2) === 0 ? "true" : genCond(rng, state);
    const body = genBlockBody(rng, state, depth - 1, true);
    return `while ${cond} { ${body} }`;
  }
  if (roll === 5) {
    // try / catch -- the catch body is a statement, so the binding is read
    // in expression position (a bare `e0["kind"]` term would be a cmdcall)
    const eName = freshName(state, "e");
    const body = genBlockBody(rng, state, depth - 1);
    const catchBody = rng.int(3) === 0
      ? `id(${eName}["kind"])`
      : `y = id(${eName}["kind"])`;
    return `try { ${body} } catch ${eName} { ${catchBody} }`;
  }
  if (roll === 6 && state.fns.length < 3) {
    // fn definition: bounded recursion, unbounded recursion, or plain
    const name = freshName(state, "f");
    state.fns.push(name);
    const shape = rng.int(3);
    let body: string;
    if (shape === 0) {
      body = `if n > 3 { return 0 }; return 1 + ${name}(n + 1)`;
    } else if (shape === 1) {
      body = `return ${name}(n + 1)`; // unbounded -> stack_limit
    } else {
      body = `return n`;
    }
    return `fn ${name}(n) { ${body} }`;
  }
  if (roll === 7) {
    // pipelines: valid seams and seam violations
    return rng.pick([
      `mklines | upper`,
      `mktext | upper | joinl`,
      `mklines | id("z")`,
      `mkrec | upper`, // records do not convert: clean type_error
      `mktext | (upper | joinl)`,
      `mkbytes | upper`, // bytes -> lines: valid conversion
      // A stage called without a stream takes the stream as its first
      // argument -- this used to be the expected-error "input-consuming
      // stage without a stream".
      `upper("no stream")`,
      // Pipelines parse inside a call's argument list: the argument is the
      // pipeline's value, fed on to the call.
      `id(mklines() | upper)`,
      `joinl(mktext() | upper)`,
    ]);
  }
  if (roll === 8) {
    // budget-charging commands
    return rng.pick([`spew()`, `memhog()`, `catgrep()`, `try { catgrep() } catch c0 { id(c0["kind"]) }`]);
  }
  if (roll === 9 && state.inFn) {
    return `return ${genExpr(rng, state, depth - 1)}`;
  }
  if (roll === 10 && state.loopDepth > 0) {
    return rng.int(2) === 0 ? `break` : `continue`;
  }
  // fallthrough: a call statement (possibly unknown fn, bad arity)
  const fname = rng.pick([...state.fns, "id", "nosuchfn"]);
  const nargs = rng.int(3);
  const args: string[] = [];
  for (let i = 0; i < nargs; i++) args.push(genExpr(rng, state, depth - 1));
  return `${fname}(${args.join(", ")})`;
}

function genBlockBody(rng: Rng, state: GenState, depth: number, inLoop = false): string {
  const prevLoop = state.loopDepth;
  state.loopDepth = inLoop ? prevLoop + 1 : prevLoop;
  const n = 1 + rng.int(2);
  const stmts: string[] = [];
  for (let i = 0; i < n; i++) stmts.push(genStmt(rng, state, depth));
  state.loopDepth = prevLoop;
  return stmts.join("; ");
}

function genProgram(rng: Rng): string {
  const state: GenState = { names: [], fns: [], loopDepth: 0, inFn: false, counter: 0 };
  const n = 3 + rng.int(6);
  const stmts: string[] = [];
  for (let i = 0; i < n; i++) {
    // sometimes wrap in a fn so `return` is legal
    if (rng.int(6) === 0 && state.fns.length < 3) {
      const name = freshName(state, "f");
      state.fns.push(name);
      const prevInFn = state.inFn;
      state.inFn = true;
      const body = genBlockBody(rng, state, 2);
      state.inFn = prevInFn;
      stmts.push(`fn ${name}(n) { ${body} }`);
      continue;
    }
    stmts.push(genStmt(rng, state, 1 + rng.int(3)));
  }
  // call whatever fns exist: this is what makes the unbounded-recursion
  // definition reach the frame cap (a defined-but-never-called fn proves
  // nothing about 5.2)
  if (state.fns.length > 0) {
    stmts.push(`${rng.pick(state.fns)}(${rng.pick(INTS)})`);
  }
  return stmts.join("\n");
}

// ── the invariant runner ────────────────────────────────────────────────────

describe("evaluator fuzz: budget invariants (seeded, deterministic)", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: ${PER_SEED} generated programs`, () => {
      const rng = makeRng(seed);
      let parsed = 0;
      let failed = 0;
      const kindsSeen = new Set<string>();
      for (let i = 0; i < PER_SEED; i++) {
        const src = genProgram(rng);
        // 1. parse: the generator emits grammar-legal source; a
        //    SauceParseError here is a generator bug.
        let program;
        try {
          program = parse(src);
        } catch (e) {
          if (e instanceof SauceParseError) {
            throw new Error(`generator emitted unparseable source (seed ${seed}, case ${i}):\n${src}\nparse error: ${e.message}`);
          }
          throw e;
        }
        parsed++;
        // 2. run: returns a result; never throws for program-level problems
        const t0 = Date.now();
        const res = run(program, { commands: COMMANDS, limits: LIMITS });
        // 5. generous hang-detector
        expect(Date.now() - t0, `hang on case ${i}:\n${src}`).toBeLessThan(5000);
        // 3. steps bounded
        expect(res.steps, `steps on case ${i}:\n${src}`).toBeLessThanOrEqual(LIMITS.maxSteps);
        // 4. error shape
        if (res.ok) {
          expect(res.error, `case ${i}:\n${src}`).toBe(null);
        } else {
          failed++;
          expect(res.error).toBeTruthy();
          expect(ALLOWED_KINDS.has(res.error!.kind), `kind on case ${i}:\n${src}`).toBe(true);
          expect(res.error!.message.length, `case ${i}:\n${src}`).toBeGreaterThan(0);
          expect(res.error!.hint, `hint on case ${i}:\n${src}`).toBeTruthy();
          kindsSeen.add(res.error!.kind);
        }
        // 6. determinism
        const res2 = run(program, { commands: COMMANDS, limits: LIMITS });
        expect(res2.ok).toBe(res.ok);
        expect(res2.steps).toBe(res.steps);
        expect(res2.error?.kind).toBe(res.error?.kind);
      }
      expect(parsed).toBe(PER_SEED);
      // The generator must actually reach the error surface (a fuzz that
      // never errors proves nothing about the error paths).
      expect(failed).toBeGreaterThan(0);
    });
  }

  it("the corpus reaches a broad slice of the error vocabulary", () => {
    // One combined pass over all seeds: which kinds does the generator hit?
    // Pinned loosely (>= 5 distinct kinds) so generator tweaks cannot
    // silently collapse coverage, strictly enough that a regression in the
    // error surface shows up.
    const kinds = new Set<string>();
    for (const seed of SEEDS) {
      const rng = makeRng(seed);
      for (let i = 0; i < 60; i++) {
        const src = genProgram(rng);
        let program;
        try {
          program = parse(src);
        } catch (e) {
          if (e instanceof SauceParseError) throw new Error(`unparseable:\n${src}`);
          throw e;
        }
        const res = run(program, { commands: COMMANDS, limits: LIMITS });
        if (!res.ok && res.error) kinds.add(res.error.kind);
      }
    }
    expect(kinds.size).toBeGreaterThanOrEqual(5);
    // The budget kinds must be reachable: runaway loops and recursion are
    // in every seed's corpus.
    for (const kind of ["step_limit", "stack_limit"]) {
      expect(kinds.has(kind), `kind ${kind} never reached`).toBe(true);
    }
  });
});