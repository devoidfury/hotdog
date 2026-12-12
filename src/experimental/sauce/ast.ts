// sauce P0: the parse tree. Pure data -- no evaluation, no host I/O.
//
// Shape notes (frozen for P0; see p0-report.md for the full decision log):
//   - A program is a list of statements. A statement is a keyword statement
//     (fn/if/for/while/try/return/break/continue) or a pipeline.
//   - A pipeline is a list of terms separated by "|". A term is a binding
//     (IDENT = pipeline), a cmdcall (sugar: implicit exec), or an expression.
//   - CmdCall.argv is fully resolved at parse time: sugar has no expansion
//     (DESIGN 2.6 rule 3), so every argv element is a final string (quotes
//     stripped, escapes processed).
//   - Expression precedence, loosest first: range (..), comparison, +, then
//     primary with postfix (.name, [i], [a:b]). Only operators named in the
//     design doc are present: `+` (2.2) and the comparisons implied by 6.3
//     row 20 (`> 0`); ranges by 2.7/6.3 (`1..120`, `1..N`). No logical
//     operators, no other arithmetic, no unary ops -- the grammar is closed
//     (2.8); these gaps are flagged as open items in the report.

/** 1-based source position, for error reporting and P3 diagnostics. */
export interface Pos {
  line: number;
  col: number;
}

/** Literal values representable in source at P0. Bytes and records have no
 *  literal syntax (they only arise from builtins); listed here so the Lit
 *  node's value type is honest about what a literal can hold. */
export type LiteralValue = null | boolean | number | string;

export interface Program {
  kind: "program";
  statements: Stmt[];
}

export type Stmt =
  | FnDecl
  | IfStmt
  | ForStmt
  | WhileStmt
  | TryStmt
  | ReturnStmt
  | BreakStmt
  | ContinueStmt
  | Pipeline;

export interface Block {
  kind: "block";
  pos: Pos;
  statements: Stmt[];
}

export interface FnDecl {
  kind: "fn";
  pos: Pos;
  name: string;
  params: string[];
  body: Block;
}

/** if + zero or more elif clauses, plus an optional else. Flattened (not
 *  nested elifs) so the evaluator walks one list. */
export interface IfStmt {
  kind: "if";
  pos: Pos;
  clauses: IfClause[];
  elseBody: Block | null;
}

export interface IfClause {
  cond: Expr;
  body: Block;
}

export interface ForStmt {
  kind: "for";
  pos: Pos;
  varName: string;
  iterable: Expr;
  body: Block;
}

export interface WhileStmt {
  kind: "while";
  pos: Pos;
  cond: Expr;
  body: Block;
}

export interface TryStmt {
  kind: "try";
  pos: Pos;
  body: Block;
  catchName: string | null;
  catchBody: Block | null;
}

export interface ReturnStmt {
  kind: "return";
  pos: Pos;
  value: Expr | null;
}

export interface BreakStmt {
  kind: "break";
  pos: Pos;
}

export interface ContinueStmt {
  kind: "continue";
  pos: Pos;
}

export interface Pipeline {
  kind: "pipeline";
  terms: Term[];
}

export type Term = Bind | CmdCall | Expr;

/** `IDENT = pipeline`. The RHS is a full pipeline so `r = bun test` (rule
 *  2.6.7) binds the exec record and `r = a | b` binds the pipeline result. */
export interface Bind {
  kind: "bind";
  pos: Pos;
  name: string;
  value: Pipeline;
}

/** Sugar: bare command words -> implicit mediated exec (2.6). argv is final
 *  at parse time. argv[0] is the command word (rule 2.6.6); whether it names
 *  a builtin, a visible variable, or an external program is the evaluator's
 *  call (P3), not the parser's. */
export interface CmdCall {
  kind: "cmdcall";
  pos: Pos;
  argv: string[];
  /** argv rejoined with single spaces, every word in its ORIGINAL source form
   *  (quotes and escapes intact). This is NOT the exec argv -- argv is what a
   *  command receives (2.6 rule 2); the rejoin is what a *variable* head
   *  means (C1): the evaluator parses it in expression position when the head
   *  names a visible variable, so `x` reads x and `n + 1` is arithmetic
   *  instead of a program named n. The source form is load-bearing: a quoted
   *  word stays quoted, so `x + "5"` is not `x + 5`. */
  rejoin: string;
  /** The recognized redirect tokens in this command's word span (the
   *  lexer's REDIRECT_ALLOWLIST): "2>&1", "2>/dev/null", ">/dev/null",
   *  "1>/dev/null", in source order. They are exec-door operators, never
   *  argv. ABSENT when the command carries none (the common case -- the AST
   *  shape stays minimal for golden trees). */
  redirects?: readonly string[];
}

export type Expr =
  | Lit
  | Var
  | Call
  | Member
  | Index
  | Slice
  | Group
  | ListLit
  | Add
  | Cmp
  | Range;

export interface Lit {
  kind: "lit";
  pos: Pos;
  value: LiteralValue;
}

export interface Var {
  kind: "var";
  pos: Pos;
  name: string;
}

export interface KwArg {
  name: string;
  value: Expr;
  pos: Pos;
}

/** `IDENT "(" args? ")"`. Whitespace between the name and "(" is irrelevant.
 *  Keyword arguments (`merge: true`, rule 2.6.7; `depth: N`, 6.3 row 19) are
 *  `IDENT ":" expr` entries in the argument list, kept in source order and
 *  separate from positional args. */
export interface Call {
  kind: "call";
  pos: Pos;
  name: string;
  args: Expr[];
  kwargs: KwArg[];
}

export interface Member {
  kind: "member";
  pos: Pos;
  target: Expr;
  name: string;
}

/** `target[i]` */
export interface Index {
  kind: "index";
  pos: Pos;
  target: Expr;
  index: Expr;
}

/** `target[a:b]` -- the full form only (the doc shows no partial slices). */
export interface Slice {
  kind: "slice";
  pos: Pos;
  target: Expr;
  start: Expr;
  end: Expr;
}

/** `"(" pipeline ")"` -- the one place sugar is reachable from an expression. */
export interface Group {
  kind: "group";
  pos: Pos;
  pipeline: Pipeline;
}

export interface ListLit {
  kind: "list";
  pos: Pos;
  elements: Expr[];
}

/** `left + right` -- addition (numbers) or concatenation (strings), 2.2. */
export interface Add {
  kind: "add";
  pos: Pos;
  left: Expr;
  right: Expr;
}

export type CmpOp = "<" | "<=" | ">" | ">=" | "==" | "!=";

/** Non-associative: `a < b < c` is a parse error. */
export interface Cmp {
  kind: "cmp";
  pos: Pos;
  op: CmpOp;
  left: Expr;
  right: Expr;
}

/** `start..end`, inclusive. Non-associative. */
export interface Range {
  kind: "range";
  pos: Pos;
  start: Expr;
  end: Expr;
}

// ── Errors ─────────────────────────────────────────────────────────────────

export interface ParseErrorInfo {
  message: string;
  /** Recovery hint (house pattern, DESIGN 7.2): a mis-parsed sugar line says
   *  which rule broke. */
  hint?: string;
  line: number;
  col: number;
}

/** The ONLY error type the lexer and parser throw. `parse()` never throws
 *  anything else -- that invariant is the fuzz contract (no panics on random
 *  or adversarial bytes: structured error results, not crashes). */
export class SauceParseError extends Error {
  readonly info: ParseErrorInfo;

  constructor(info: ParseErrorInfo) {
    super(`sauce: ${info.message} (line ${info.line}, col ${info.col})`);
    this.name = "SauceParseError";
    this.info = info;
  }
}