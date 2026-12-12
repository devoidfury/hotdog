// sauce P1: the tree-walking evaluator (DESIGN 1.4, 2.2-2.6, 5.1-5.6).
//
// "The evaluator is a tree-walking interpreter over a frozen AST. Model text
// is data to the parser, never code to a JS engine." (1.4). This module walks
// the P0 parse tree; there is no eval, no Function, no import, no ambient
// global -- the only host reach is the command table the CALLER injects, and
// every command is mediated exactly like a builtin (the P2 broker will sit
// behind that same seam).
//
// Budgets (5.x), each a named error, each fatal (uncatchable) so a program
// cannot catch its own budget and keep going (7.3 "budget bypass"):
//   5.1 step budget        one step per AST node dispatch, loop iterations
//                          and calls included; regex attempts recharge their
//                          consumed steps here (5.5)
//   5.2 frame cap          1000 sauce frames; recursive fib errors, not
//                          crashes (the JS engine's own limit is ~10k)
//   5.3 memory cap         64 MiB, charged at every construction site; the
//                          accounting is monotonic (an over-approximation of
//                          the retained set by design -- see value.ts)
//   5.3 output caps        16 MiB / 100k items, charged by commands and
//                          builtins through the builtin context
//   5.4 wall deadline      codemode's pattern (60 s default / 300 s ceiling,
//                          clamp-down-never-honor); polled every 4096 steps,
//                          since every loop burns steps
//
// run() NEVER throws for program-level problems: a SauceError becomes the
// error result { ok: false, error: { kind, message, hint } }. Foreign
// exceptions (a genuine evaluator bug) propagate -- the same contract P0 set
// for parse(): bugs surface as crashes in tests, they do not pass as
// "error results".
//
// Futures (2.3): a command may return a Promise (the P2 broker's mediated
// operations are async). The evaluator auto-awaits wherever a value is
// consumed, so a program never sees a future. run() is the synchronous
// facade (synchronous command tables only); runAsync() drives the same
// interpreter for future-returning tables. A sync command stays synchronous
// -- no Promise is ever created for one (the dual-path keeps P1's contract).
//
// Control flow (2.5) is implemented with internal signal objects (return /
// break / continue) that are NOT SauceErrors, so try/catch (which catches
// only non-fatal SauceErrors) cannot swallow them, and loops catch exactly
// their own. A signal that escapes its loop or function becomes a clean
// control_error, never a crash.

import type {
  Block,
  Call,
  CmdCall,
  Expr,
  Pipeline,
  Program,
  Stmt,
  Term,
} from "./ast.ts";
import { SauceParseError } from "./ast.ts";
import { SauceError, sauceError, type SauceErrorInfo } from "./errors.ts";
import { clampWallDeadlineMs, DEADLINE_CHECK_INTERVAL, resolveLimits, type SauceLimits } from "./limits.ts";
import { parseExpression } from "./parser.ts";
import {
  regexExec as regexExecLib,
  regexFindAll as regexFindAllLib,
  SauceRegexBudgetError,
  type RegexMatch,
} from "./regex.ts";
import { convertStream, seamConvertible, seamValueOf, shapeOf, type StreamShape } from "./stream.ts";
import { streamText } from "./stdlib.ts";
import {
  compareOrderable,
  deepEqual,
  describeValue,
  estimateBytes,
  isList,
  isRecord,
  truthy,
  type SauceValue,
} from "./value.ts";

// ── public surface ──────────────────────────────────────────────────────────

/** 2.3: a command may return a FUTURE -- a host operation in flight (the P2
 *  broker's mediated ops are async). The evaluator auto-awaits wherever a
 *  value is consumed (binding sites, pipeline ends, call arguments,
 *  conditions, loop iterables), so a program never sees a future. `run()` is
 *  the synchronous facade for synchronous command tables; `runAsync()` serves
 *  mediated ones. A method's return is `MaybeValue` because a sync command
 *  stays synchronous -- no Promise is ever created for one. */
export type MaybeValue = SauceValue | Promise<SauceValue>;

/** Auto-await one level: `f` runs on the resolved value, sync or async. */
function then(v: MaybeValue, f: (x: SauceValue) => MaybeValue): MaybeValue {
  return v instanceof Promise ? v.then(f) : f(v);
}

/** Auto-await a fixed group of sub-values in order (call arguments, operand
 *  pairs); the sync fast path keeps a sync program Promise-free. */
function all(values: readonly MaybeValue[], f: (resolved: SauceValue[]) => MaybeValue): MaybeValue {
  const resolved: SauceValue[] = [];
  let i = 0;
  const step = (): MaybeValue => {
    if (i === values.length) return f(resolved);
    const v = values[i]!;
    if (v instanceof Promise) {
      return v.then((x) => {
        resolved.push(x);
        i += 1;
        return step();
      });
    }
    resolved.push(v);
    i += 1;
    return step();
  };
  return step();
}

/** Fixed-arity forms: typed parameters, no undefined under
 *  noUncheckedIndexedAccess (the expression cases destructure operands). */
function all2(a: MaybeValue, b: MaybeValue, f: (x: SauceValue, y: SauceValue) => MaybeValue): MaybeValue {
  return then(a, (x) => then(b, (y) => f(x, y)));
}
function all3(
  a: MaybeValue,
  b: MaybeValue,
  c: MaybeValue,
  f: (x: SauceValue, y: SauceValue, z: SauceValue) => MaybeValue,
): MaybeValue {
  return then(a, (x) => then(b, (y) => then(c, (z) => f(x, y, z))));
}

/** What a command/builtin may do to the run's budgets. Everything that
 *  leaves the interpreter's own accounting goes through here; the P3 stdlib
 *  contract is "charge your internal allocations" (chargeMemory), so the
 *  64 MiB cap means what it says. */
export interface BuiltinContext {
  readonly limits: SauceLimits;
  /** The stream this stage consumes, already converted at the seam (2.3),
   *  or null when the stage declared no input. */
  readonly stream: SauceValue | null;
  /** The run's wall deadline as an absolute epoch ms (5.4). The P3 stdlib's
   *  sleep clamps its wait to it, so a sleep-only program cannot outlive the
   *  wall (the deadline still errors the run on the program's next step). */
  readonly deadlineMs: number;
  /** Charge n program steps (5.1). Regex attempts use this to recharge
   *  their consumed steps (5.5). */
  chargeSteps(steps: number): void;
  /** Charge internal value bytes against the memory cap (5.3). */
  chargeMemory(bytes: number): void;
  /** Charge streamed output against the caps (5.3). */
  chargeOutput(bytes: number, items: number): void;
  /** One regex attempt under the run's regex budget (5.5); the attempt's
   *  steps are charged to the program (5.1). Throws regex_syntax /
   *  regex_budget as SauceErrors. */
  regexExec(pattern: string, subject: string): RegexMatch | null;
  /** All matches in one attempt; steps charged to the program (5.5). */
  regexFindAll(pattern: string, subject: string): RegexMatch[];
}

/** A command or builtin. `input` declares the stream shape the stage
 *  consumes at a pipeline seam (2.3); omitted = consumes no stream. `call`
 *  may return a future (2.3): a synchronous command stays synchronous; a
 *  mediated one (the P2 broker) returns a Promise the evaluator auto-awaits. */
export interface BuiltinDef {
  readonly input?: StreamShape;
  /** The call-form parameter count(s) a stage accepts when invoked with the
   *  stream as its FIRST argument: `tail(xs, 2)`, `sort(xs)`,
   *  `slice(xs, "1..3")` or `slice(xs, 1, 3)`. The evaluator shifts only when
   *  args[0] is seam-convertible to `input` AND the remaining positional
   *  count matches one of these; otherwise the stage refuses, teaching both
   *  forms. Absent = 0 (sort, uniq, trim, count_by). Meaningful only with
   *  `input`; kwargs never shift. */
  readonly callParams?: number | readonly number[];
  /** A CONVERTING stage (to_text, to_bytes): the stream shapes its pipeline
   *  form reads. Unlike `input`, the seam does NOT convert for these -- the
   *  evaluator checks the shape against this list and hands the stage the
   *  value as it stands, because what comes out is a VALUE (text/bytes), not
   *  another stream, and 2.3's four conversions say nothing about records.
   *  Mutually exclusive with `input`. Called without '|' it is a plain call. */
  readonly stage?: readonly StreamShape[];
  call(args: SauceValue[], kwargs: Map<string, SauceValue>, ctx: BuiltinContext): MaybeValue;
}

export interface RunOptions {
  /** Budget overrides; validated strictly (a garbage limit is a programming
   *  error and throws RangeError before the run starts). */
  limits?: Partial<SauceLimits>;
  /** Wall deadline request in ms from run start (5.4). Clamped: invalid ->
   *  default, above ceiling -> ceiling, never honored (codemode pattern). */
  deadlineMs?: number;
  /** The command table: every name a cmdcall or builtin call can resolve to.
   *  P1 ships none; P2/P3 inject the mediated operations. */
  commands?: Readonly<Record<string, BuiltinDef>>;
  /** The external-program door (2.6.6, the builtins-vs-external resolution
   *  P0 flagged for P3): a cmdcall whose first word is NOT in the command
   *  table resolves here -- argv[0] is the program (PATH-resolved or
   *  absolute), the remaining words are each exactly one argv element (2.6
   *  rule 2). `redirects` carries the command's recognized redirect tokens
   *  (the allowlist: "2>&1", "2>/dev/null", ">/dev/null", "1>/dev/null") --
   *  the door maps them onto the exec envelope (merge) or post-processes the
   *  record (/dev/null). The result is whatever the door returns (the P3
   *  table wires it to the broker's exec op: the { exit_code, stdout, stderr }
   *  record, 2.6.7). Absent = an unknown word is a name_error (P1's contract,
   *  unchanged). */
  external?: (argv: readonly string[], ctx: BuiltinContext, redirects: readonly string[]) => MaybeValue;
}

export interface RunResult {
  ok: boolean;
  /** The last statement's value on success; null on failure. */
  value: SauceValue | null;
  /** The error record on failure: { kind, message, hint? } (2.5). */
  error: SauceErrorInfo | null;
  /** Steps consumed (never above the step budget). */
  steps: number;
  /** Every TOP-LEVEL statement's value, in order -- parallel to
   *  program.statements, null where the statement yielded nothing. Blocks and
   *  function bodies are NOT traced (a loop body would print per iteration);
   *  the host renders this when a program ends with nothing at all
   *  (auto-print, host/run.ts). After a failure it holds only the statements
   *  that completed. */
  trace: readonly (SauceValue | null)[];
}

export function run(program: Program, options: RunOptions = {}): RunResult {
  const interp = makeInterpreter(options);
  const result = interp.runProgram(program);
  if (result instanceof Promise) {
    // A mediated (future-returning) command table reached the synchronous
    // facade. Suppress the rejection so an in-flight op's failure does not
    // surface as an unhandled rejection; the clean error below is the signal.
    result.catch(() => {});
    throw sauceError(
      "type_error",
      "run() requires a synchronous command table",
      "commands that return futures (mediated host operations) require runAsync(program, options)",
    );
  }
  return result;
}

/** The async facade (2.3): the same interpreter, driven to completion for
 *  command tables whose commands return futures -- the P2 broker's mediated
 *  operations. Program-level problems still never throw: a SauceError (from
 *  the program or a refused/failed op) becomes the error result; foreign
 *  exceptions (evaluator bugs) propagate, the same contract run() keeps. */
export async function runAsync(program: Program, options: RunOptions = {}): Promise<RunResult> {
  const interp = makeInterpreter(options);
  return await interp.runProgram(program);
}

function makeInterpreter(options: RunOptions): Interpreter {
  const limits = resolveLimits(options.limits);
  const wallMs = clampWallDeadlineMs(options.deadlineMs ?? limits.wallDeadlineMs);
  return new Interpreter(limits, options.commands ?? {}, Date.now() + wallMs, options.external);
}

// ── environments (2.5: lexical scope capture only) ──────────────────────────

interface Env {
  readonly parent: Env | null;
  readonly vars: Map<string, SauceValue>;
  readonly fns: Map<string, FnClosure>;
}

interface FnClosure {
  readonly name: string;
  readonly params: readonly string[];
  readonly body: Block;
  /** The environment the function was DEFINED in (lexical capture). */
  readonly env: Env;
}

function newEnv(parent: Env | null): Env {
  return { parent, vars: new Map(), fns: new Map() };
}

/** C1: the shape of a command word that can name a variable -- a bare
 *  identifier, optionally followed by `.field` segments (`x`, `r.exit_code`).
 *  Anything else (`./script`, `--flag`, `*.ts`) is a program word. */
const NAME_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

// Control-flow signals: deliberately NOT SauceErrors, so try/catch (which
// catches non-fatal SauceErrors only) lets them through and loops catch
// exactly their own.
class ReturnSignal {
  readonly value: SauceValue;
  constructor(value: SauceValue) {
    this.value = value;
  }
}
class BreakSignal {}
class ContinueSignal {}

// ── interpreter ─────────────────────────────────────────────────────────────

class Interpreter {
  #limits: SauceLimits;
  #commands: Readonly<Record<string, BuiltinDef>>;
  #external:
    | ((argv: readonly string[], ctx: BuiltinContext, redirects: readonly string[]) => MaybeValue)
    | undefined;
  #deadline: number;
  #steps = 0;
  #frames = 0;
  #memoryBytes = 0;
  #outputBytes = 0;
  #outputItems = 0;

  constructor(
    limits: SauceLimits,
    commands: Readonly<Record<string, BuiltinDef>>,
    deadline: number,
    external?: (argv: readonly string[], ctx: BuiltinContext, redirects: readonly string[]) => MaybeValue,
  ) {
    this.#limits = limits;
    this.#commands = commands;
    this.#deadline = deadline;
    this.#external = external;
  }

  runProgram(program: Program): RunResult | Promise<RunResult> {
    const global = newEnv(null);
    const trace: (SauceValue | null)[] = [];
    try {
      // #runStatements chains through every statement (a future at a
      // statement boundary continues the remainder, 2.3), so the program's
      // value is its LAST statement's -- sync or async alike.
      const v = this.#runStatements(program.statements, global, 0, null, trace);
      if (v instanceof Promise) {
        return v.then(
          (x) => ({ ok: true, value: x, error: null, steps: this.#steps, trace }),
          (e) => this.#fail(e, trace),
        );
      }
      return { ok: true, value: v, error: null, steps: this.#steps, trace };
    } catch (e) {
      return this.#fail(e, trace);
    }
  }

  /** The failure fold, shared by the sync catch and the async rejection path.
   *  SauceErrors become the error result; signals escaping their scope are
   *  control_error; anything else is an evaluator bug and propagates. */
  #fail(e: unknown, trace: readonly (SauceValue | null)[]): RunResult {
    if (e instanceof SauceError) {
      return { ok: false, value: null, error: e.toInfo(), steps: this.#steps, trace };
    }
    if (e instanceof ReturnSignal || e instanceof BreakSignal || e instanceof ContinueSignal) {
      const word = e instanceof ReturnSignal ? "return" : e instanceof BreakSignal ? "break" : "continue";
      return {
        ok: false,
        value: null,
        error: sauceError(
          "control_error",
          `'${word}' outside a function${word === "return" ? "" : " or loop"}`,
          word === "return"
            ? "return only appears inside a function body"
            : "break and continue only appear inside a for or while body",
        ).toInfo(),
        steps: this.#steps,
        trace,
      };
    }
    throw e; // an evaluator bug: surface it, do not pass it as an error result
  }

  // ── budgets ──────────────────────────────────────────────────────────────

  /** 5.1: one step per AST node dispatch. The check precedes the increment,
   *  so the counter never exceeds the budget. */
  #tick(): void {
    if (this.#steps >= this.#limits.maxSteps) {
      throw sauceError(
        "step_limit",
        `program exceeded its ${this.#limits.maxSteps}-step budget (5.1)`,
        "the program did too much work; split it into smaller runs or make the loops cheaper",
      );
    }
    this.#steps++;
    if (this.#steps % DEADLINE_CHECK_INTERVAL === 0) this.#checkDeadline();
  }

  #chargeSteps(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new RangeError(`sauce: chargeSteps needs a non-negative integer, got ${String(n)}`);
    }
    if (this.#steps + n > this.#limits.maxSteps) {
      throw sauceError(
        "step_limit",
        `program exceeded its ${this.#limits.maxSteps}-step budget (5.1)`,
        "the program did too much work; split it into smaller runs or make the loops cheaper",
      );
    }
    this.#steps += n;
    this.#checkDeadline();
  }

  #checkDeadline(): void {
    if (Date.now() >= this.#deadline) {
      throw sauceError(
        "timeout",
        "program exceeded its wall-clock deadline (5.4)",
        "the run hit its deadline; the host kills the process group and fails pending approvals closed -- shorten the work or raise the deadline within the ceiling",
      );
    }
  }

  /** 5.3: monotonic allocation accounting. Over-approximates the retained
   *  set by design (churn is charged), which can only over-error. */
  #chargeMemory(bytes: number): void {
    this.#memoryBytes += bytes;
    if (this.#memoryBytes > this.#limits.maxMemoryBytes) {
      throw sauceError(
        "memory_limit",
        `program exceeded its ${this.#limits.maxMemoryBytes}-byte memory budget (5.3)`,
        "the program retained or allocated too much; cap the input size or process it in chunks",
      );
    }
  }

  #chargeOutput(bytes: number, items: number): void {
    this.#outputBytes += bytes;
    this.#outputItems += items;
    if (this.#outputBytes > this.#limits.maxOutputBytes || this.#outputItems > this.#limits.maxOutputItems) {
      throw sauceError(
        "output_limit",
        `program exceeded the streamed-output caps (5.3: ${this.#limits.maxOutputBytes} bytes / ${this.#limits.maxOutputItems} items)`,
        "a command produced too much output; bound it with head/tail/slice or a smaller input",
      );
    }
  }

  // ── statements ───────────────────────────────────────────────────────────

  #evalStmt(stmt: Stmt, env: Env): MaybeValue {
    this.#tick();
    switch (stmt.kind) {
      case "fn": {
        // Defined at execution time, in the current scope (lexical capture:
        // the closure records where it was defined). Not hoisted: a fn
        // inside an untaken branch is never defined.
        env.fns.set(stmt.name, { name: stmt.name, params: stmt.params, body: stmt.body, env });
        return null;
      }
      case "if": {
        // A clause condition may be a future (2.3); the chain walks the
        // clauses, so an untaken async clause falls through to the next.
        const clauses = stmt.clauses;
        const tryClause = (i: number): MaybeValue => {
          if (i >= clauses.length) {
            return stmt.elseBody !== null ? this.#execBlock(stmt.elseBody, env) : null;
          }
          return then(this.#evalExpr(clauses[i]!.cond, env), (x) =>
            truthy(x) ? this.#execBlock(clauses[i]!.body, env) : tryClause(i + 1),
          );
        };
        return tryClause(0);
      }
      case "for": {
        return then(this.#evalExpr(stmt.iterable, env), (iterable) =>
          this.#runForRange(stmt, this.#iterItems(iterable), 0, env),
        );
      }
      case "while": {
        return this.#runWhile(stmt, env);
      }
      case "try": {
        // Only non-fatal SauceErrors are catchable (2.5: errors are values
        // in e). Fatal budget/limit errors pass through -- a program must
        // not be able to catch its own step budget (7.3). Signals and bugs
        // pass through too. A future body's rejection takes the same fold.
        const handle = (e: unknown): MaybeValue => {
          if (e instanceof SauceError && !e.fatal && stmt.catchBody !== null && stmt.catchName !== null) {
            const catchEnv = newEnv(env);
            catchEnv.vars.set(stmt.catchName, errorRecord(e));
            return this.#execBlock(stmt.catchBody, catchEnv);
          }
          throw e;
        };
        try {
          const v = this.#execBlock(stmt.body, env);
          return v instanceof Promise ? v.catch(handle) : v;
        } catch (e) {
          return handle(e);
        }
      }
      case "return": {
        const v = stmt.value === null ? null : this.#evalExpr(stmt.value, env);
        if (v instanceof Promise) {
          return v.then((x) => {
            throw new ReturnSignal(x);
          });
        }
        throw new ReturnSignal(v);
      }
      case "break":
        throw new BreakSignal();
      case "continue":
        throw new ContinueSignal();
      case "pipeline":
        return this.#evalPipeline(stmt, env, null);
    }
  }

  /** A block runs in a child scope; its value is its last statement's.
   *  `initial` carries the resolved value across a future at a statement
   *  boundary (2.3 auto-await): the remainder continues from it. */
  #execBlock(block: Block, env: Env): MaybeValue {
    return this.#runStatements(block.statements, newEnv(env), 0, null);
  }

  #runStatements(
    stmts: readonly Stmt[],
    env: Env,
    i: number,
    initial: SauceValue | null,
    /** Top-level only (runProgram passes it, blocks do not): one entry per
     *  statement, in order, for the host's auto-print. */
    trace: (SauceValue | null)[] | null = null,
  ): MaybeValue {
    let last: SauceValue | null = initial;
    for (; i < stmts.length; i++) {
      const v = this.#evalStmt(stmts[i]!, env);
      if (v instanceof Promise) {
        return v.then((x) => {
          trace?.push(x);
          return this.#runStatements(stmts, env, i + 1, x, trace);
        });
      }
      trace?.push(v);
      last = v;
    }
    return last;
  }

  /** The for loop. Sync iterations run in a plain loop; the first future
   *  chains the remainder (#runForRange re-entered from a .then, so the
   *  chain grows one link per future -- never per iteration, never on the
   *  JS stack). Signals thrown inside a future are control flow here. */
  #runForRange(
    stmt: Extract<Stmt, { kind: "for" }>,
    items: SauceValue[],
    start: number,
    env: Env,
  ): MaybeValue {
    for (let i = start; i < items.length; i++) {
      // A fresh scope per iteration: a fn defined in the body captures
      // THIS iteration's variable, never a later one.
      const loopEnv = newEnv(env);
      loopEnv.vars.set(stmt.varName, items[i]!);
      this.#tick(); // the iteration itself is a step (5.1)
      try {
        const v = this.#execBlock(stmt.body, loopEnv);
        if (v instanceof Promise) {
          return v.then(
            () => this.#runForRange(stmt, items, i + 1, env),
            (e) => {
              if (e instanceof BreakSignal) return null;
              if (e instanceof ContinueSignal) return this.#runForRange(stmt, items, i + 1, env);
              throw e;
            },
          );
        }
      } catch (e) {
        if (e instanceof BreakSignal) return null;
        if (e instanceof ContinueSignal) continue;
        throw e;
      }
    }
    return null;
  }

  /** The while loop, same sync-loop + async-escape shape as #runForRange.
   *  A sync body's signals fold in the loop's own catch (continue re-enters
   *  the loop, never nests a frame); a future body chains back into
   *  #runWhile, and a signal inside that chain folds through
   *  #runWhileSignal (a fresh frame per future, never stack growth). */
  #runWhile(stmt: Extract<Stmt, { kind: "while" }>, env: Env): MaybeValue {
    for (;;) {
      const cond = this.#evalExpr(stmt.cond, env);
      if (cond instanceof Promise) {
        return cond.then((x) => {
          if (!truthy(x)) return null;
          try {
            const v = this.#runWhileBody(stmt, env);
            // A sync body re-enters the loop from the chain (a fresh frame
            // per future, never stack growth); a future body chains itself.
            return v instanceof Promise ? v : this.#runWhile(stmt, env);
          } catch (e) {
            return this.#runWhileSignal(e, stmt, env);
          }
        });
      }
      if (!truthy(cond)) return null;
      try {
        const v = this.#runWhileBody(stmt, env);
        if (v instanceof Promise) return v;
      } catch (e) {
        if (e instanceof BreakSignal) return null;
        if (e instanceof ContinueSignal) continue;
        throw e;
      }
    }
  }

  /** One iteration's body; a future body chains back into #runWhile (the
   *  condition is re-evaluated there). */
  #runWhileBody(stmt: Extract<Stmt, { kind: "while" }>, env: Env): MaybeValue {
    this.#tick();
    const v = this.#execBlock(stmt.body, env);
    if (v instanceof Promise) {
      return v.then(
        () => this.#runWhile(stmt, env),
        (e) => this.#runWhileSignal(e, stmt, env),
      );
    }
    return v;
  }

  /** Fold a signal raised inside a while iteration's future: break ends the
   *  loop, continue re-enters it; anything else propagates. */
  #runWhileSignal(
    e: unknown,
    stmt: Extract<Stmt, { kind: "while" }>,
    env: Env,
  ): MaybeValue {
    if (e instanceof BreakSignal) return null;
    if (e instanceof ContinueSignal) return this.#runWhile(stmt, env);
    throw e;
  }

  /** 2.5: for iterates list elements; records iterate their keys (the doc
   *  says "for x in <list|record>" and "for iterates values only" -- the
   *  keys-plus-lookup reading keeps a record's data reachable; documented
   *  in p1-report.md). Everything else is a type error. */
  #iterItems(iterable: SauceValue): SauceValue[] {
    if (isList(iterable)) return iterable;
    if (isRecord(iterable)) return [...iterable.keys()];
    throw sauceError(
      "type_error",
      `cannot iterate ${describeValue(iterable)} (2.5: for iterates lists and records)`,
      "iterate a list (elements) or a record (keys); strings are not character sequences in sauce",
    );
  }

  // ── pipelines and terms (2.3, 2.6) ───────────────────────────────────────

  #evalPipeline(pipeline: Pipeline, env: Env, carried: SauceValue | null): MaybeValue {
    return this.#evalPipelineTerms(pipeline.terms, env, 0, carried, null);
  }

  /** Pipeline stages in order; `stream` is what the next stage consumes and
   *  `value` the pipeline's result so far. A future term chains the remainder
   *  (2.3: the resolved value becomes the carried stream). */
  #evalPipelineTerms(
    terms: readonly Term[],
    env: Env,
    i: number,
    stream: SauceValue | null,
    value: SauceValue | null,
  ): MaybeValue {
    for (; i < terms.length; i++) {
      const v = this.#evalTerm(terms[i]!, env, stream);
      if (v instanceof Promise) {
        return v.then((x) => this.#evalPipelineTerms(terms, env, i + 1, x, x));
      }
      stream = v;
      value = v;
    }
    return value;
  }

  #evalTerm(term: Term, env: Env, carried: SauceValue | null): MaybeValue {
    switch (term.kind) {
      case "bind": {
        // A binding mid-pipeline cannot consume the carried stream, and
        // dropping it silently is the loss this language refuses everywhere
        // (test-flight-3 defect 1): refuse, naming the restructure.
        if (carried !== null) {
          throw sauceError(
            "type_error",
            "a binding is not a pipeline stage -- it cannot consume the carried stream",
            "a binding ends a pipeline, it does not continue one: bind the producer in its own statement (xs = read_lines \"f\"), or drop the '|' and bind the whole pipeline's result",
          );
        }
        // Rule 2.6.7: the RHS is a full pipeline and binds its result; the
        // bound value is also the term's value (it flows to the next stage
        // or becomes the program result). The RHS pipeline starts fresh --
        // an outer carried stream does not leak into it.
        return then(this.#evalPipeline(term.value, env, null), (value) => {
          this.#assign(term.name, value, env);
          return value;
        });
      }
      case "cmdcall":
        return this.#evalCmdCall(term, env, carried);
      case "group":
        // A group at a non-first stage threads the carried stream into its
        // inner pipeline: `x | (head 5)` feeds x to head.
        return this.#evalPipeline(term.pipeline, env, carried);
      case "call":
        // A call is a legitimate pipeline stage: commands resolve the seam
        // like a cmdcall; user functions cannot consume streams.
        return this.#evalCall(term, env, carried);
      default: {
        if (carried !== null) {
          throw sauceError(
            "type_error",
            "a pipeline stage that is a bare expression cannot consume the stream",
            "a stage after '|' is a command (call or command word) or a binding; wrap a pure expression in its own pipeline only as the first stage",
          );
        }
        return this.#evalExpr(term, env);
      }
    }
  }

  /** C1: a command word that names a VISIBLE variable is that variable, not a
   *  program. Returns the expression to evaluate; null when the head is not a
   *  bound name, and the caller falls through to the command table and past
   *  it to the external door (rule (c): an unbound head stays a command).
   *
   *  Two lexical guards, both about what the SOURCE wrote:
   *   - the head must be a name path (`x`, `r.exit_code`);
   *   - the head must have been written BARE. The rejoin re-emits a quoted
   *     word as quoted source, so `"x" foo` is a program named x (a quoted
   *     word is data, 2.6 rule 2), while `x` and `x + 1` are expressions.
   *
   *  The rejoin is parsed in EXPRESSION position (parseExpression): term
   *  dispatch would send its leading bare word straight back to a cmdcall. */
  #variableExpression(term: CmdCall, env: Env): Expr | null {
    const head = term.argv[0]!;
    if (!NAME_PATH.test(head)) return null;
    if (term.rejoin.split(" ")[0] !== head) return null; // a quoted head is data
    const dot = head.indexOf(".");
    const root = dot < 0 ? head : head.slice(0, dot);
    let scope: Env | null = env;
    while (scope !== null) {
      if (scope.vars.has(root)) return this.#rejoinExpression(term, head);
      scope = scope.parent;
    }
    return null;
  }

  /** The rejoin as an expression, or the rule-(d) error: the head names a
   *  variable, so this is not a program call -- and a bound name shadows a
   *  program of that name, so the word list must not reach the spawn either. */
  #rejoinExpression(term: CmdCall, head: string): Expr {
    try {
      return parseExpression(term.rejoin);
    } catch (e) {
      if (!(e instanceof SauceParseError)) throw e; // an evaluator bug: surface it
      throw sauceError(
        "type_error",
        `'${head}' names a variable, so \`${term.rejoin}\` is not a program call -- and it is not an expression either`,
        "read the variable as an expression (x, r.exit_code, n + 1), or reach the program with exec([\"...\"]): a bound name shadows a same-named program",
      );
    }
  }

  #evalCmdCall(term: CmdCall, env: Env, carried: SauceValue | null): MaybeValue {
    const name = term.argv[0]!; // argv is non-empty by the parser invariant
    const redirects = term.redirects ?? [];
    const variable = this.#variableExpression(term, env);
    if (variable !== null) {
      // C1 (a)/(b): the head is a variable, so there is no command here. The
      // carried stream is NOT consumed -- reading a variable is not a stream
      // stage, and dropping it quietly is the loss this language refuses
      // everywhere else. A redirect token has nothing to redirect either: a
      // variable read spawns nothing (the silent-drop class refuses).
      if (redirects.length > 0) throw redirectOnNonExecError(name);
      if (carried !== null) {
        throw sauceError(
          "type_error",
          `'${name}' reads a variable, and a variable is not a pipeline stage`,
          "a stage after '|' is a command (call or command word) or a binding; read the variable in its own statement, or pass it as an argument",
        );
      }
      return this.#evalExpr(variable, env);
    }
    const def = this.#commands[name];
    if (def === undefined) {
      // 2.6.6: a word that is not a builtin is an EXTERNAL program -- argv[0]
      // PATH-resolved or absolute, the remaining words each exactly one argv
      // element (2.6 rule 2). The door is injected (the P3 table wires it to
      // the broker's exec op, so the result is the { exit_code, stdout,
      // stderr } record, 2.6.7); without one, the word is a name_error (P1's
      // contract, unchanged).
      if (this.#external !== undefined) {
        // Test-flight-3 defect 1: an external program AFTER '|' is a stage
        // that cannot consume the carried stream -- external commands have
        // no stdin plumbing (the exec plane spawns argv-only). The old
        // behavior dropped the stream and spawned the program with empty
        // stdin: four "independent invocations" that looked like a pipeline
        // and answered []. A silent wrong answer is the worst class; the
        // stage refuses, naming the restructure. (stdin plumbing for
        // external stages is a recorded recommendation, not built --
        // docs/agents/sauce.md Known limits.)
        if (carried !== null) {
          throw sauceError(
            "type_error",
            `'${name}' is an external program, and an external program is not a pipeline stage -- it has no stdin to consume the carried stream`,
            "sequence external work with ';' (prog a; prog b), bind the record and read its fields (r = prog; r.stdout), or pipe into a builtin that declares a stage form (head, tail, slice, sort, uniq, count_by, trim, sub, suball, fields, find_line, to_text, to_bytes)",
          );
        }
        this.#tick(); // a command dispatch is a step (5.1)
        // The redirect tokens cross with the argv: the door maps them onto
        // the exec envelope (2>&1 -> merge) or post-processes the record
        // (/dev/null -> the surviving stream).
        const result = this.#external(term.argv, this.#makeCtx(null), redirects);
        if (result instanceof Promise) {
          return result.then((v) => {
            this.#chargeMemory(estimateBytes(v));
            return v;
          });
        }
        this.#chargeMemory(estimateBytes(result));
        return result;
      }
      // Recovery hint (7.2): name the frozen vocabulary back, so a mis-parsed
      // sugar line or a typo'd builtin teaches the language instead of just
      // bouncing.
      const known = Object.keys(this.#commands).sort();
      throw sauceError(
        "name_error",
        `no command or builtin named '${name}'`,
        `command words resolve against the frozen command table; external programs arrive through exec (argv only, no shell). Available: ${known.join(", ")}`,
      );
    }
    // 2.6 rule 2: each remaining lexeme is exactly one argv element, quotes
    // stripped, content literal -- argv[1..] are plain strings.
    const args: SauceValue[] = term.argv.slice(1);
    // A recognized redirect token on a builtin: builtins have no stdout /
    // stderr to redirect -- the token belongs to the external program door
    // (dropping it silently is the wrong-answer class).
    if (redirects.length > 0) throw redirectOnNonExecError(name);
    // A builtin with no declared stage form used as a non-first stage cannot
    // consume the carried stream; the old behavior dropped it in silence
    // (test-flight-3 defect 1). Refuse, naming the stage forms.
    if (carried !== null && def.input === undefined && def.stage === undefined) {
      throw noStageFormError(name);
    }
    return this.#invoke(def, name, args, new Map(), carried);
  }

  #evalCall(call: Call, env: Env, carried: SauceValue | null): MaybeValue {
    // Resolution: user functions first (lexical chain from the call site),
    // then the command table. A user fn shadows a builtin of the same name
    // for CALLS; cmdcalls never see user functions (a variable is not a
    // command -- P0's rule-1 strictness).
    const fn = this.#lookupFn(call.name, env);
    if (fn !== null) {
      if (carried !== null) {
        throw sauceError(
          "type_error",
          "a user function cannot consume the pipeline stream",
          "commands declare input shapes at seams (2.3); user functions take positional arguments only",
        );
      }
      const args: MaybeValue[] = [];
      for (const arg of call.args) args.push(this.#evalExpr(arg, env));
      return all(args, (xs) => this.#callUserFn(fn, xs, call.kwargs));
    }
    const def = this.#commands[call.name];
    if (def !== undefined) {
      // A call with no declared stage form cannot consume the carried stream
      // (test-flight-3 defect 1): refuse before evaluating the arguments.
      if (carried !== null && def.input === undefined && def.stage === undefined) {
        throw noStageFormError(call.name);
      }
      const argValues: MaybeValue[] = [];
      for (const arg of call.args) argValues.push(this.#evalExpr(arg, env));
      const kwValues: MaybeValue[] = [];
      for (const kw of call.kwargs) kwValues.push(this.#evalExpr(kw.value, env));
      return all([...argValues, ...kwValues], (resolved) => {
        const args = resolved.slice(0, argValues.length);
        const kwargs = new Map<string, SauceValue>();
        for (let i = 0; i < call.kwargs.length; i++) {
          kwargs.set(call.kwargs[i]!.name, resolved[argValues.length + i]!);
        }
        return this.#invoke(def, call.name, args, kwargs, carried);
      });
    }
    throw sauceError(
      "name_error",
      `unknown function or command '${call.name}'`,
      "define it with fn name(...) { ... } first, or check the command table for a builtin of that name",
    );
  }

  /** Assignment updates the nearest existing binding in the scope chain --
   *  the accumulator pattern (`for i in 1..N { total = total + i }`) must
   *  mutate the visible `total`, not rebind a loop-local that dies with the
   *  iteration. A name not yet visible is defined in the current scope. The
   *  frozen command table is unreachable from here (2.8: there are no
   *  ambient globals to extend). */
  #assign(name: string, value: SauceValue, env: Env): void {
    let scope: Env | null = env;
    while (scope !== null) {
      if (scope.vars.has(name)) {
        scope.vars.set(name, value);
        return;
      }
      scope = scope.parent;
    }
    env.vars.set(name, value);
  }

  #lookupFn(name: string, env: Env): FnClosure | null {
    let scope: Env | null = env;
    while (scope !== null) {
      const fn = scope.fns.get(name);
      if (fn !== undefined) return fn;
      scope = scope.parent;
    }
    return null;
  }

  #callUserFn(fn: FnClosure, args: SauceValue[], kwargs: readonly { name: string }[]): MaybeValue {
    if (kwargs.length > 0) {
      throw sauceError(
        "type_error",
        `function '${fn.name}' takes no keyword arguments`,
        "keyword arguments belong to commands and builtins (rule 2.6.7); user functions take positional arguments only",
      );
    }
    if (args.length !== fn.params.length) {
      throw sauceError(
        "type_error",
        `function '${fn.name}' takes ${fn.params.length} argument(s), got ${args.length}`,
        "match the parameter list in the fn definition",
      );
    }
    this.#tick(); // a call is a step (5.1)
    // 5.2: the frame cap. Check precedes the push, so at most maxFrames
    // frames are ever active; the JS engine's own ~10k limit stays far
    // above, which is the point of 1000.
    if (this.#frames >= this.#limits.maxFrames) {
      throw sauceError(
        "stack_limit",
        `call stack deeper than ${this.#limits.maxFrames} frames (5.2)`,
        "the recursion never bottoms out; give the function a base case or make the recursion shallower",
      );
    }
    this.#frames++;
    const callEnv = newEnv(fn.env);
    for (let i = 0; i < fn.params.length; i++) {
      callEnv.vars.set(fn.params[i]!, args[i]!);
    }
    let v: MaybeValue;
    try {
      v = this.#runStatements(fn.body.statements, callEnv, 0, null);
    } catch (e) {
      this.#frames--;
      return this.#fnSettle(e);
    }
    if (v instanceof Promise) {
      // A future body holds its frame until it settles (2.3): the count is
      // decremented on the settle path, not before the body finishes.
      return v.then(
        (x) => {
          this.#frames--;
          return x;
        },
        (e) => {
          this.#frames--;
          return this.#fnSettle(e);
        },
      );
    }
    this.#frames--;
    return v;
  }

  /** The frame's settle fold: a return value ends the call; a signal that
   *  escaped its loop is a control_error; anything else propagates. */
  #fnSettle(e: unknown): SauceValue {
    if (e instanceof ReturnSignal) return e.value;
    if (e instanceof BreakSignal || e instanceof ContinueSignal) {
      const word = e instanceof BreakSignal ? "break" : "continue";
      throw sauceError(
        "control_error",
        `'${word}' outside a loop`,
        "break and continue only appear inside a for or while body",
      );
    }
    throw e;
  }

  /** Seam check + conversion (2.3): the carried stream becomes the stage's
   *  declared input shape through one of the four documented conversions,
   *  or the seam is a type error. A CONVERTING stage (`stage`) is checked
   *  against its declared shapes and passed through unconverted -- it turns
   *  the stream into a value, which is not a seam conversion.
   *
   *  A stage's stream is always PRESENT here by the time #invoke calls: the
   *  pipeline seam carried it, or the call form's shift put args[0] in its
   *  place. The null-carried branch below is the defensive invariant --
   *  unreachable unless #invoke's shift gate regresses. */
  #resolveStream(def: BuiltinDef, name: string, carried: SauceValue | null): SauceValue | null {
    if (def.stage !== undefined) {
      if (carried === null) return null;
      const value = seamValueOf(carried);
      const from = shapeOf(value);
      if (from === null || !def.stage.includes(from)) {
        throw sauceError(
          "type_error",
          `cannot pipe ${describeValue(carried)} into a converting stage (it reads ${def.stage.join(", ")})`,
          "a pipeline carries text, lines, bytes or records; a number, bool or null is a value, so call the builtin with it as an argument instead of piping",
        );
      }
      return value;
    }
    if (def.input === undefined) return null;
    if (carried === null) {
      throw stageWithoutStreamError(name, def.input);
    }
    const from = shapeOf(carried);
    if (from === null) {
      throw sauceError(
        "type_error",
        `cannot pipe ${describeValue(carried)} into a stage consuming ${def.input} (2.3)`,
        "only text, lines, bytes and records flow through pipeline seams; convert explicitly first",
      );
    }
    return convertStream(seamValueOf(carried), from, def.input, this.#limits.maxLineBytes);
  }

  /** The lenient stage call form: a stage invoked WITHOUT a carried stream
   *  takes the stream as its FIRST argument when the meaning parses
   *  unambiguously -- args[0] is seam-convertible to the declared input, and
   *  the remaining positional count matches one of the stage's declared call
   *  arities (`callParams`, absent = 0). This is what keeps the misparse
   *  guards errors: `tail("80")` has one argument where tail wants a stream
   *  plus one, `sub("a", "b")` two where sub wants three -- neither parses,
   *  and the caller refuses teaching both forms. Null = the form does not
   *  parse. Kwargs never shift (positional count only). */
  #stageCallForm(
    def: BuiltinDef,
    args: readonly SauceValue[],
  ): { carried: SauceValue; args: SauceValue[] } | null {
    const counts =
      def.callParams === undefined
        ? [0]
        : typeof def.callParams === "number"
          ? [def.callParams]
          : [...def.callParams];
    if (!counts.some((n) => args.length === n + 1)) return null;
    const first = args[0]!;
    const from = shapeOf(first);
    if (from === null || !seamConvertible(from, def.input!)) return null;
    return { carried: first, args: args.slice(1) };
  }

  #invoke(
    def: BuiltinDef,
    name: string,
    args: SauceValue[],
    kwargs: Map<string, SauceValue>,
    carried: SauceValue | null,
  ): MaybeValue {
    // A stage invoked without a carried stream: the call form shifts args[0]
    // into the stream when the arity parses, and refuses otherwise (the old
    // "the pipeline provides no stream" error described the failing program;
    // this one teaches both forms).
    let callArgs = args;
    if (carried === null && def.input !== undefined) {
      const shifted = args.length > 0 ? this.#stageCallForm(def, args) : null;
      if (shifted === null) throw stageWithoutStreamError(name, def.input);
      carried = shifted.carried;
      callArgs = shifted.args;
    }
    const stream = this.#resolveStream(def, name, carried);
    const ctx = this.#makeCtx(stream);
    this.#tick(); // a command/builtin call is a step (5.1)
    const result = def.call(callArgs, kwargs, ctx);
    // The builtin's internal allocations are its own accounting problem
    // (chargeMemory, P3 stdlib contract); the evaluator charges the shallow
    // footprint of whatever crossed the boundary back. A future's footprint
    // is charged when it resolves (2.3).
    if (result instanceof Promise) {
      return result.then((v) => {
        this.#chargeMemory(estimateBytes(v));
        return v;
      });
    }
    this.#chargeMemory(estimateBytes(result));
    return result;
  }

  #makeCtx(stream: SauceValue | null): BuiltinContext {
    return {
      limits: this.#limits,
      stream,
      deadlineMs: this.#deadline,
      chargeSteps: (n: number) => this.#chargeSteps(n),
      chargeMemory: (b: number) => this.#chargeMemory(b),
      chargeOutput: (b: number, items: number) => this.#chargeOutput(b, items),
      regexExec: (pattern: string, subject: string): RegexMatch | null => {
        try {
          const attempt = regexExecLib(pattern, subject, this.#limits.regexStepBudget);
          this.#chargeSteps(attempt.steps); // 5.5: attempts are charged as steps too
          return attempt.match;
        } catch (e) {
          // A failed attempt is charged as well -- otherwise a program could
          // spend unbounded regex work inside catch-and-retry loops.
          if (e instanceof SauceRegexBudgetError) this.#chargeSteps(e.stepsUsed);
          throw e;
        }
      },
      regexFindAll: (pattern: string, subject: string): RegexMatch[] => {
        try {
          const result = regexFindAllLib(pattern, subject, this.#limits.regexStepBudget);
          this.#chargeSteps(result.steps);
          return result.matches;
        } catch (e) {
          if (e instanceof SauceRegexBudgetError) this.#chargeSteps(e.stepsUsed);
          throw e;
        }
      },
    };
  }

  // ── expressions ──────────────────────────────────────────────────────────

  #evalExpr(expr: Expr, env: Env): MaybeValue {
    this.#tick();
    switch (expr.kind) {
      case "lit": {
        this.#chargeMemory(estimateBytes(expr.value));
        return expr.value;
      }
      case "var": {
        let scope: Env | null = env;
        while (scope !== null) {
          const v = scope.vars.get(expr.name);
          if (v !== undefined) return v;
          scope = scope.parent;
        }
        throw sauceError(
          "name_error",
          `unknown variable '${expr.name}'`,
          "variables are bound with `name = ...`; a bare word at statement start is a command, not a variable",
        );
      }
      case "add": {
        return all2(this.#evalExpr(expr.left, env), this.#evalExpr(expr.right, env), (left, right) => {
          if (typeof left === "number" && typeof right === "number") return left + right;
          if (typeof left === "string" && typeof right === "string") {
            const joined = left + right;
            this.#chargeMemory(estimateBytes(joined));
            return joined;
          }
          // string + list / list + string coerce the list through streamText
          // (the to_text conversion: elements joined with \n, records
          // JSON-ified) and concatenate. NARROW on purpose: a list with any
          // other element (number, bytes, bool, null, nested list) is a clean
          // type_error -- streamText's own -- never a silent coercion.
          // number + list and list + list stay errors.
          if (typeof left === "string" && isList(right)) {
            const joined = left + streamText(right, "+");
            this.#chargeMemory(estimateBytes(joined));
            return joined;
          }
          if (isList(left) && typeof right === "string") {
            const joined = streamText(left, "+") + right;
            this.#chargeMemory(estimateBytes(joined));
            return joined;
          }
          throw sauceError(
            "type_error",
            `+ adds numbers and concatenates strings; a string + list coerces the list only when every element is a string or record, got ${describeValue(left)} + ${describeValue(right)}`,
            "the list coercion is narrow on purpose (to_text's conversion: elements joined with \\n); convert explicitly (str/to_text) or fix the operand types",
          );
        });
      }
      case "cmp": {
        return all2(this.#evalExpr(expr.left, env), this.#evalExpr(expr.right, env), (left, right) => {
          if (expr.op === "==") return deepEqual(left, right);
          if (expr.op === "!=") return !deepEqual(left, right);
          const order = compareOrderable(left, right);
          if (order === null) {
            throw sauceError(
              "type_error",
              `cannot order ${describeValue(left)} ${expr.op} ${describeValue(right)}`,
              "ordering comparisons take numbers or strings; equality (== !=) works on any values",
            );
          }
          switch (expr.op) {
            case "<": return order < 0;
            case "<=": return order <= 0;
            case ">": return order > 0;
            default: return order >= 0;
          }
        });
      }
      case "range": {
        return all2(this.#evalExpr(expr.start, env), this.#evalExpr(expr.end, env), (start, end) => {
          if (typeof start !== "number" || typeof end !== "number" ||
              !Number.isInteger(start) || !Number.isInteger(end)) {
            throw sauceError(
              "type_error",
              `range bounds must be integers, got ${describeValue(start)}..${describeValue(end)}`,
              "write integer bounds like 1..120 (2.7); a reversed range is empty, not an error",
            );
          }
          const items: SauceValue[] = [];
          for (let v = start; v <= end; v++) {
            this.#tick(); // one step per element: a giant range dies on a budget, not on patience
            this.#chargeMemory(8);
            items.push(v);
          }
          this.#chargeMemory(16); // list header
          return items;
        });
      }
      case "member": {
        return then(this.#evalExpr(expr.target, env), (target) => {
          if (isRecord(target)) {
            const v = target.get(expr.name);
            if (v === undefined) {
              throw sauceError(
                "index_error",
                `record has no key '${expr.name}'`,
                "check the key with has(v, \"k\") or read it defensively",
              );
            }
            return v;
          }
          throw sauceError(
            "type_error",
            `.${expr.name} reads a record field, got ${describeValue(target)}`,
            "member access is record-only (2.2); lists index with [i]",
          );
        });
      }
      case "index": {
        return all2(this.#evalExpr(expr.target, env), this.#evalExpr(expr.index, env), (target, index) => {
          if (isList(target)) {
            if (typeof index !== "number" || !Number.isInteger(index)) {
              throw sauceError(
                "type_error",
                `list indices are integers, got ${describeValue(index)}`,
                "write v[i] with an integer i",
              );
            }
            if (index < 0 || index >= target.length) {
              throw sauceError(
                "index_error",
                `list index ${index} is out of range (length ${target.length})`,
                "sauce has no negative indices; use slice or check len first",
              );
            }
            return target[index]!;
          }
          if (isRecord(target)) {
            if (typeof index !== "string") {
              throw sauceError(
                "type_error",
                `record keys are strings, got ${describeValue(index)}`,
                "write v[\"k\"] for records",
              );
            }
            const v = target.get(index);
            if (v === undefined) {
              throw sauceError(
                "index_error",
                `record has no key '${index}'`,
                "check the key with has(v, \"k\") or read it defensively",
              );
            }
            return v;
          }
          throw sauceError(
            "type_error",
            `only lists and records are indexable (2.2), got ${describeValue(target)}`,
            "strings are not character sequences in sauce; use split/fields (P3) or slice on lists",
          );
        });
      }
      case "slice": {
        return all3(
          this.#evalExpr(expr.target, env),
          this.#evalExpr(expr.start, env),
          this.#evalExpr(expr.end, env),
          (target, start, end) => {
            if (typeof start !== "number" || typeof end !== "number" ||
                !Number.isInteger(start) || !Number.isInteger(end)) {
              throw sauceError(
                "type_error",
                `slice bounds must be integers, got ${describeValue(start)}:${describeValue(end)}`,
                "write v[a:b] with integer bounds",
              );
            }
            if (start < 0 || end < 0) {
              throw sauceError(
                "index_error",
                "slice bounds must be non-negative (sauce has no negative indices)",
                "clamp against len or count from 0",
              );
            }
            if (isList(target)) {
              const lo = Math.min(start, target.length);
              const hi = Math.min(Math.max(end, lo), target.length);
              return target.slice(lo, hi);
            }
            if (typeof target === "string") {
              const lo = Math.min(start, target.length);
              const hi = Math.min(Math.max(end, lo), target.length);
              const sliced = target.slice(lo, hi);
              this.#chargeMemory(estimateBytes(sliced));
              return sliced;
            }
            throw sauceError(
              "type_error",
              `only lists and strings slice (2.2), got ${describeValue(target)}`,
              "write v[a:b] on a list or a string",
            );
          },
        );
      }
      case "group":
        return this.#evalPipeline(expr.pipeline, env, null);
      case "list": {
        return all(expr.elements.map((element) => this.#evalExpr(element, env)), (items) => {
          const list: SauceValue[] = items;
          this.#chargeMemory(estimateBytes(list));
          return list;
        });
      }
      case "call":
        return this.#evalCall(expr, env, null);
    }
  }
}

/** The 2.5 catch record: { kind, message, hint? }. */
function errorRecord(e: SauceError): Map<string, SauceValue> {
  const rec: Map<string, SauceValue> = new Map([
    ["kind", e.kind],
    ["message", e.message],
  ]);
  if (e.hint !== undefined) rec.set("hint", e.hint);
  return rec;
}

/** Test-flight-3 defect 1: a builtin with no declared stage form used as a
 *  non-first pipeline stage cannot consume the carried stream -- the old
 *  behavior dropped it in silence (the stage ran "as if" the pipe were not
 *  there). Refuse, naming the stage forms and the bound restructure. */
function noStageFormError(name: string): SauceError {
  return sauceError(
    "type_error",
    `'${name}' declares no stage form, so it is a call, not a pipeline stage -- it cannot consume the carried stream`,
    "pipe into a builtin that declares a stage form (head, tail, slice, sort, uniq, count_by, trim, sub, suball, fields, find_line, to_text, to_bytes), or bind the stream and call: xs = read_lines \"f\"; len(xs)",
  );
}

/** The stage invoked without a stream whose call form does not parse: the
 *  stream is missing, and the args that are there do not shift into it (the
 *  first arg is not seam-convertible, or the count does not match one of the
 *  stage's declared call arities). The hint teaches BOTH forms -- the old
 *  hint ("call it without '|' as the first stage") described the failing
 *  program itself. */
function stageWithoutStreamError(name: string, input: StreamShape): SauceError {
  return sauceError(
    "type_error",
    `the stage consumes ${input}, but '${name}' was invoked without a stream`,
    `pipe a value into this stage (xs | ${name} 2), or call it with the stream as its first argument (${name}(xs, 2))`,
  );
}

/** A recognized redirect token on a command that is not an external program:
 *  a variable head or a builtin has no stdout/stderr to redirect -- dropping
 *  the token in silence is the silent-wrong-answer class, so it refuses. The
 *  hint points at the exec door, where the token's meaning lives. */
function redirectOnNonExecError(name: string): SauceError {
  return sauceError(
    "type_error",
    `'${name}' is not an external program, so a redirect token has nothing to redirect`,
    "redirect tokens are exec-door operators for external programs (prog 2>&1); builtins and variables take no redirects -- for the merged stream use exec([\"prog\", ...], merge: true), or bind the record (r = exec([...])) and read r.stdout / r.stderr",
  );
}