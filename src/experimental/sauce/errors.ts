// sauce P1: the error model (DESIGN 2.5, 5.x).
//
// Errors are values in `catch e` -- a record { kind, message, hint? } -- so
// every interpreter-minted error carries a recovery hint (house pattern,
// DESIGN 7.2; docs/agents/tools-and-skills.md "Recovery hints"). The hint is
// a required constructor argument: an error without one is a bug, not a
// style choice.
//
// Two postures:
//   - fatal: budget/limit errors (step, frame, memory, output, wall-clock).
//     try/catch does NOT catch them -- a program that could catch its own
//     step budget could loop forever inside a catch (DESIGN 7.3 "budget
//     bypass"). They abort the run; run() reports them as the error result.
//   - catchable: everything else, including regex_syntax and regex_budget.
//     A caught regex budget cannot be amortized: each attempt is recharged
//     against the program step budget (DESIGN 5.5), so a catch-and-retry
//     loop still dies of step_limit.

/** Every error kind the evaluator and regex engine mint. Frozen vocabulary:
 *  P2 (broker) and P3 (stdlib) add kinds here, never side-tables. */
export type SauceErrorKind =
  | "type_error"        // operator/type violation (2.2), seam violation (2.3), arity
  | "name_error"        // unknown variable, function, or command
  | "index_error"       // out-of-range index, missing record key
  | "control_error"     // return outside fn, break/continue outside loop
  | "step_limit"        // 5.1 step budget exhausted (fatal)
  | "stack_limit"       // 5.2 frame cap exceeded (fatal)
  | "memory_limit"      // 5.3 retained-value cap (fatal)
  | "output_limit"      // 5.3 streamed-output caps (fatal)
  | "timeout"           // 5.4 wall-clock deadline (fatal)
  | "regex_syntax"      // 5.5 pattern outside the restricted language
  | "regex_budget"      // 5.5 per-attempt step budget exhausted
  | "line_too_long"     // 5.6 line-length cap on lines conversions
  // P2 (broker): mediated-operation failures. `denied` is a pre-execution
  // refusal (gate verdict, path discipline, sauce policy, envelope shape) and
  // `op_error` an execution failure of the dispatched implementation; both are
  // catchable -- a program may recover from a refused or failed op (DESIGN
  // 2.5: errors are values in catch e). `op_limit` is the run's operation-cap
  // budget (4.1 step 4, codemode's 255-call doctrine) and is fatal like the
  // other budget kinds: a program cannot catch its own budget and keep going.
  | "denied"            // operation refused before it ran (gate/path/policy)
  | "op_error"          // the dispatched implementation failed
  // The spawn itself failed because the program is not there (ENOENT). Its
  // own kind so a missing program never reads as an ordinary failed
  // operation -- and never as an exit-1 record.
  | "program_not_found"
  | "op_limit";         // operation-cap budget exhausted (fatal)

/** Kinds that abort the run past any catch live on the errors themselves
 *  (`SauceError.fatal`); this set is the single source of that flag. */
const FATAL_KINDS: ReadonlySet<SauceErrorKind> = new Set([
  "step_limit",
  "stack_limit",
  "memory_limit",
  "output_limit",
  "timeout",
  "op_limit",
]);

/** The catch-bound shape (2.5): a record { kind, message, hint? }. */
export interface SauceErrorInfo {
  kind: SauceErrorKind;
  message: string;
  hint?: string;
}

export class SauceError extends Error {
  readonly kind: SauceErrorKind;
  readonly hint?: string;
  /** True for budget/limit kinds: try/catch lets these through. */
  readonly fatal: boolean;

  constructor(kind: SauceErrorKind, message: string, hint?: string) {
    super(message);
    this.name = "SauceError";
    this.kind = kind;
    this.hint = hint;
    this.fatal = FATAL_KINDS.has(kind);
  }

  /** The 2.5 catch record. */
  toInfo(): SauceErrorInfo {
    return { kind: this.kind, message: this.message, ...(this.hint !== undefined ? { hint: this.hint } : {}) };
  }
}

/** Mint a sauce error. `hint` is required by contract (2.5: every
 *  interpreter-minted error carries one); the type makes an omission a
 *  compile error, and the fuzz suites assert it at runtime. */
export function sauceError(kind: SauceErrorKind, message: string, hint: string): SauceError {
  return new SauceError(kind, message, hint);
}