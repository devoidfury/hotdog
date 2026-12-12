// sauce P0: the recursive-descent parser. Source in, parse tree out. No
// evaluation, no host I/O -- the only output is Program or SauceParseError.
//
// Grammar (frozen for P0; DESIGN 2.1-2.6 plus the fills-in for the sketch's
// undefined `expr`, all recorded in p0-report.md):
//
//   program  ::= NL* ( stmt NL* )* EOF          -- NL = "\n" | ";"
//   stmt     ::= "fn" IDENT "(" params? ")" block
//             | "if" expr block ("elif" expr block)* ("else" block)?
//             | "for" IDENT "in" expr block
//             | "while" expr block
//             | "try" block ("catch" IDENT block)?
//             | "return" expr?
//             | "break" | "continue"
//             | pipeline
//   pipeline ::= term ("|" term)*
//   term     ::= IDENT "=" pipeline            (* binding; rule 2.6.7 *)
//             | cmdcall                         (* sugar; rule 2.6.1 *)
//             | expr
//   cmdcall  ::= cword cword+                   (* sugar mode, 2.6 *)
//   expr     ::= range
//   range    ::= cmp (".." cmp)?                (* non-associative *)
//   cmp      ::= add (cmpOp add)?               (* non-associative *)
//   add      ::= primary ("+" primary)*
//   primary  ::= literal | var | call | group | list
//                postfix: ("." IDENT | "[" expr "]" | "[" expr ":" expr "]")*
//   call     ::= IDENT "(" callArg ("," callArg)* ")"      (* both optional *)
//   callArg  ::= expr ("|" term)*                          (* a pipeline
//                parses inside an argument list, running to the next ',' or
//                ')' at that depth -- sugar stage args are plain words and
//                ',' there is the argument separator, rule 2.6.4 *)
//   group    ::= "(" pipeline ")"
//   block    ::= "{" NL* stmt* "}"
//
// Term dispatch is rule 2.6.1 verbatim, with the two syntax escapes the EBNF
// itself mandates: a first lexeme of IDENT followed by "=" is a binding and
// IDENT followed by "(" is a call (2.3); every other bare or quoted first
// lexeme is a cmdcall. Numbers, "(" and "[" at term start are expressions.
// The dispatch peeks at most two expression-mode tokens -- no backtracking
// (rule 2.6.4's promise): a cmdcall re-lexes its span in sugar mode, which is
// deterministic, not a retry.
//
// Ruling A: the string boundary. In EXPRESSION positions
// -- a binding's RHS and a group's contents -- a quoted first lexeme is a
// string VALUE, not a command word: `s = "hello"` binds "hello",
// `s = "a" + "b"` is "ab", `("" + "a") + "b"` groups. Statement-level sugar
// is untouched: a statement whose first lexeme is quoted is still a cmdcall
// (`"ls" -la` runs ls), and a quoted lexeme that another sugar word FOLLOWS
// is still a word list even in expression position (`s = "ls" -la` binds the
// exec record, rule 2.6.2). The boundary check is the raw-source look
// sugarWordsFollow (lexer.ts); `+` is the one word character that does not
// continue a sugar run, because it is the concatenation operator.

import {
  SauceParseError,
  type Block,
  type BreakStmt,
  type Call,
  type CmdCall,
  type CmpOp,
  type ContinueStmt,
  type Expr,
  type ForStmt,
  type FnDecl,
  type Group,
  type IfStmt,
  type KwArg,
  type Lit,
  type ListLit,
  type ParseErrorInfo,
  type Pipeline,
  type Pos,
  type Program,
  type ReturnStmt,
  type Stmt,
  type Term,
  type TryStmt,
  type Var,
  type WhileStmt,
} from "./ast.ts";
import { lexSugarWords, lexQuotedString, Lexer, sugarWordsFollow, type Token, type TokenKind } from "./lexer.ts";

/** Nesting cap for blocks, groups, list literals and binding RHS. Adversarial
 *  `((((...` or `x = x = x = ...` input errors here instead of overflowing
 *  the JS stack -- the fuzz contract needs "error, not crash" under any
 *  input. 256 is far beyond any real program (the design's eval cap is 1000
 *  call frames, 5.2; parse nesting is a different budget). */
export const MAX_PARSE_DEPTH = 256;

const LITERAL_WORDS: ReadonlyMap<string, null | boolean> = new Map([
  ["null", null],
  ["true", true],
  ["false", false],
]);

function posOf(t: Token): Pos {
  return { line: t.line, col: t.col };
}

function isCmpKind(kind: TokenKind): boolean {
  return kind === "lt" || kind === "le" || kind === "gt" || kind === "ge" ||
    kind === "eqeq" || kind === "ne";
}

class Parser {
  #src: string;
  #lexer: Lexer;
  #depth = 0;
  /** Ruling A: true while parsing an expression position -- a binding's RHS
   *  pipeline or a group's contents. A quoted first lexeme there is a string
   *  value unless another sugar word follows it (sugarWordsFollow). */
  #exprPosition = false;
  /** True while parsing a call argument's pipeline stages. A sugar stage's
   *  word list then ENDS at ',' -- the argument separator, syntax -- instead
   *  of refusing the rule-2.6.4 comma error it gets at statement level. */
  #inCallArg = false;

  constructor(src: string) {
    this.#src = src;
    this.#lexer = new Lexer(src);
  }

  // ── token access ─────────────────────────────────────────────────────────

  #peek(): Token {
    return this.#lexer.peek();
  }

  /** Only in expression context (call argument lists) -- at a term boundary
   *  the second token could be sugar-only syntax the lexer must not read. */
  #peek2(): Token {
    return this.#lexer.peek2();
  }

  #next(): Token {
    return this.#lexer.next();
  }

  #error(t: Token, message: string, hint?: string): never {
    const info: ParseErrorInfo = { message, line: t.line, col: t.col, ...(hint ? { hint } : {}) };
    throw new SauceParseError(info);
  }

  #expect(kind: TokenKind, what: string): Token {
    const t = this.#peek();
    if (t.kind !== kind) {
      this.#error(t, `expected ${what}, got ${describe(t)}`, undefined);
    }
    return this.#next();
  }

  // ── depth guard ──────────────────────────────────────────────────────────

  #enter(): void {
    this.#depth++;
    if (this.#depth > MAX_PARSE_DEPTH) {
      this.#error(this.#peek(), `nesting deeper than ${MAX_PARSE_DEPTH}`,
        "sauce programs nest shallowly; split the program into functions");
    }
  }

  #leave(): void {
    this.#depth--;
  }

  // ── program / statements ─────────────────────────────────────────────────

  parseProgram(): Program {
    const statements = this.#parseStmtSeq("eof");
    return { kind: "program", statements };
  }

  /** The expression-position entry (C1): the whole source must be ONE
   *  expression, nothing else. Term dispatch is skipped on purpose -- a
   *  leading bare word is a variable reference here, which is exactly what a
   *  cmdcall's rejoin needs (`r.exit_code` is a member, not a program). */
  parseExpressionOnly(): Expr {
    const e = this.#parseExpr();
    const t = this.#peek();
    if (t.kind !== "eof") {
      this.#error(t, `unexpected ${describe(t)} after the expression`,
        "one expression only; a command call is a word list, not an expression");
    }
    return e;
  }

  /** Statement sequence for the program (ends at EOF) or a block (ends at
   *  "}"). Statements must be separated by a newline or ";" -- two statements
   *  may not abut (there is no juxtaposition rule); structural closers
   *  (} ) ]) end a sequence without a separator. */
  #parseStmtSeq(end: "eof" | "rbrace"): Stmt[] {
    const statements: Stmt[] = [];
    this.#skipSeparators();
    let afterSeparator = true; // program/block start counts as separated

    while (true) {
      const t = this.#peek();
      if (t.kind === "eof") {
        if (end === "rbrace") {
          this.#error(t, "unexpected end of input: block is never closed",
            "every '{' needs a matching '}'");
        }
        break;
      }
      if (t.kind === "rbrace") {
        if (end !== "rbrace") this.#error(t, "unexpected '}'", undefined);
        this.#next();
        break;
      }
      if (t.kind === "rparen" || t.kind === "rbracket") {
        this.#error(t, `unexpected '${t.text}'`, "this closes nothing that is open");
      }
      if (!afterSeparator) {
        this.#error(t, "statements must be separated by a newline or ';'",
          "two statements may not abut; end the previous one with a newline or ';'");
      }
      afterSeparator = false;
      statements.push(this.#parseStatement());

      const t2 = this.#peek();
      if (t2.kind === "nl" || t2.kind === "semi") {
        this.#next();
        afterSeparator = true;
        continue;
      }
      if (t2.kind === "eof" || t2.kind === "rbrace" || t2.kind === "rparen" || t2.kind === "rbracket") {
        afterSeparator = true;
        continue; // loop head decides whether this ends the sequence
      }
      this.#error(t2, `expected a statement separator, got ${describe(t2)}`,
        "statements are separated by a newline or ';' (2.1)");
    }
    return statements;
  }

  #skipSeparators(): void {
    while (true) {
      const t = this.#peek();
      if (t.kind === "nl" || t.kind === "semi") this.#next();
      else break;
    }
  }

  #parseStatement(): Stmt {
    const t = this.#peek();
    if (t.kind === "kw") {
      switch (t.text) {
        case "fn": return this.#parseFn();
        case "if": return this.#parseIf();
        case "for": return this.#parseFor();
        case "while": return this.#parseWhile();
        case "try": return this.#parseTry();
        case "return": return this.#parseReturn();
        case "break": this.#next(); return { kind: "break", pos: posOf(t) } satisfies BreakStmt;
        case "continue": this.#next(); return { kind: "continue", pos: posOf(t) } satisfies ContinueStmt;
        default:
          // elif/else only appear inside an if-chain, never at statement start.
          return this.#error(t, `'${t.text}' outside an if-chain`,
            "'elif' and 'else' only follow an 'if' or another 'elif' clause");
      }
    }
    return this.#parsePipeline();
  }

  #parseFn(): FnDecl {
    const kw = this.#expect("kw", "'fn'");
    const name = this.#expect("ident", "a function name");
    // true/false/null are literals in every expression position, so a
    // function named after one could never be called; refuse it at the
    // definition rather than ship an unreachable function.
    if (LITERAL_WORDS.has(name.text)) {
      return this.#error(name, `'${name.text}' is a literal, not a nameable function`,
        "true, false and null are always literal values in expressions");
    }
    this.#expect("lparen", "'(' after the function name");
    const params: string[] = [];
    if (this.#peek().kind !== "rparen") {
      while (true) {
        params.push(this.#expect("ident", "a parameter name").text);
        if (this.#peek().kind === "comma") {
          this.#next();
          continue;
        }
        break;
      }
    }
    this.#expect("rparen", "')' after the parameter list");
    const body = this.#parseBlock();
    return { kind: "fn", pos: posOf(kw), name: name.text, params, body };
  }

  #parseIf(): IfStmt {
    const kw = this.#expect("kw", "'if'");
    const pos = posOf(kw);
    const clauses = [{ cond: this.#parseExpr(), body: this.#parseBlock() }];
    let elseBody: Block | null = null;
    while (this.#peek().kind === "kw" && this.#peek().text === "elif") {
      this.#next();
      clauses.push({ cond: this.#parseExpr(), body: this.#parseBlock() });
    }
    if (this.#peek().kind === "kw" && this.#peek().text === "else") {
      this.#next();
      elseBody = this.#parseBlock();
    }
    return { kind: "if", pos, clauses, elseBody };
  }

  #parseFor(): ForStmt {
    const kw = this.#expect("kw", "'for'");
    const varName = this.#expect("ident", "a loop variable name").text;
    this.#expect("kw", "'in' after the loop variable");
    const iterable = this.#parseExpr();
    const body = this.#parseBlock();
    return { kind: "for", pos: posOf(kw), varName, iterable, body };
  }

  #parseWhile(): WhileStmt {
    const kw = this.#expect("kw", "'while'");
    const cond = this.#parseExpr();
    const body = this.#parseBlock();
    return { kind: "while", pos: posOf(kw), cond, body };
  }

  #parseTry(): TryStmt {
    const kw = this.#expect("kw", "'try'");
    const body = this.#parseBlock();
    let catchName: string | null = null;
    let catchBody: Block | null = null;
    if (this.#peek().kind === "kw" && this.#peek().text === "catch") {
      this.#next();
      catchName = this.#expect("ident", "a catch binding name").text;
      catchBody = this.#parseBlock();
    }
    return { kind: "try", pos: posOf(kw), body, catchName, catchBody };
  }

  #parseReturn(): ReturnStmt {
    const kw = this.#expect("kw", "'return'");
    const t = this.#peek();
    // A bare `return` ends at a separator or structural closer; anything else
    // starts an expression.
    if (t.kind === "nl" || t.kind === "semi" || t.kind === "eof" ||
        t.kind === "rbrace" || t.kind === "rparen" || t.kind === "rbracket") {
      return { kind: "return", pos: posOf(kw), value: null };
    }
    return { kind: "return", pos: posOf(kw), value: this.#parseExpr() };
  }

  #parseBlock(): Block {
    const open = this.#expect("lbrace", "'{' to open the block");
    this.#enter();
    const statements = this.#parseStmtSeq("rbrace");
    this.#leave();
    return { kind: "block", pos: posOf(open), statements };
  }

  // ── pipelines and terms ──────────────────────────────────────────────────

  #parsePipeline(): Pipeline {
    const terms: Term[] = [this.#parseTerm()];
    while (this.#peek().kind === "pipe") {
      this.#next();
      terms.push(this.#parseTerm());
    }
    return { kind: "pipeline", terms };
  }

  #parseTerm(): Term {
    const t1 = this.#peek();

    // Binding: IDENT "=" pipeline (rule 2.6.7 binds the whole RHS). Only a
    // non-literal ident can bind; true/false/null are bare words here.
    // Ruling A: the RHS is an expression position -- a quoted first lexeme
    // there is a string value, not a command word (`s = "hello"`).
    if (t1.kind === "ident" && !LITERAL_WORDS.has(t1.text) && t1.identFollow === "eq") {
      this.#enter();
      this.#next(); // ident
      this.#next(); // "="
      const prevExpr = this.#exprPosition;
      this.#exprPosition = true;
      const value = this.#parsePipeline();
      this.#exprPosition = prevExpr;
      this.#leave();
      return { kind: "bind", pos: posOf(t1), name: t1.text, value };
    }

    // Sugar (rule 2.6.1): a bare or quoted first lexeme that is neither a
    // binding nor a call (IDENT "(") is a cmdcall. identFollow is the
    // raw-source look after the ident -- one token peeked, no second token
    // lexed (it could be sugar-only syntax), no backtracking (rule 2.6.4).
    // A "word" token (a bare-word run the expression lexer could not read as
    // an operator, e.g. `/usr/bin/env`, `--flag`, `*.ts`) and a leading dot
    // (`./script`) are sugar too. true/false/null at term start are bare
    // words as well (a program named `true` is spelled `true`); they are
    // literals only in expression position.
    if (t1.kind === "word" || t1.kind === "dot" || t1.kind === "str" ||
        (t1.kind === "ident" && t1.identFollow === "free")) {
      // Ruling A: in an expression position a quoted first lexeme is a
      // string value -- unless another sugar word follows it (then the run
      // is still a word list: `s = "ls" -la` binds the exec record).
      if (t1.kind === "str" && this.#exprPosition) {
        const end = lexQuotedString(this.#src, t1.offset, t1.line, t1.col).end;
        if (!sugarWordsFollow(this.#src, end)) return this.#parseExpr();
      }
      return this.#parseCmdCall(t1);
    }

    // Everything else is an expression: IDENT "(" (a call), a number, "(" or
    // "[". Routed through parseExpr so the postfix loop applies -- `f(x).a`
    // and `(v).k` are member accesses, not dangling dots.
    if (t1.kind === "ident" || t1.kind === "num" || t1.kind === "lparen" || t1.kind === "lbracket") {
      return this.#parseExpr();
    }

    // A redirect at term start (test-flight-3 defect 5): `>f` / `<f` as a
    // whole statement. File redirection is out of scope -- the allowlist
    // (2>&1, 2>/dev/null, >/dev/null, 1>/dev/null) belongs INSIDE a command
    // call; a statement cannot start with one. The sugar scanner refuses
    // redirect-shaped words in command position; a bare `>` / `<` at term
    // start is the same intent wearing an expression token, and it gets the
    // same doctrine back.
    if (t1.kind === "gt" || t1.kind === "lt") {
      return this.#error(t1, `unexpected ${describe(t1)} at the start of a statement`,
        "file redirection is out of scope -- write output files with the write builtin; the four redirect tokens sauce recognizes (`2>&1`, `2>/dev/null`, `>/dev/null`, `1>/dev/null`) belong inside a command call");
    }

    return this.#error(t1, `unexpected ${describe(t1)} at the start of a statement`,
      "a statement starts with a keyword, a binding (name = ...), a command word, or an expression");
  }

  #parseCmdCall(t1: Token): CmdCall {
    const scan = lexSugarWords(this.#src, t1.offset, t1.line, t1.col, {
      stopAtComma: this.#inCallArg,
    });
    this.#lexer.seekPast(scan.end);
    if (scan.argv.length === 0) {
      // Unreachable by construction (the dispatch guarantees a word or a
      // quoted lexeme at t1), guarded so the AST invariant "argv non-empty"
      // can never be violated silently.
      return this.#error(t1, "empty command", undefined);
    }
    const node: CmdCall = {
      kind: "cmdcall",
      pos: posOf(t1),
      argv: scan.argv,
      rejoin: scan.words.join(" "),
    };
    // Redirect tokens ride the node as exec-door operators, never argv;
    // absent otherwise (the AST shape stays minimal for the common call).
    if (scan.redirects.length > 0) node.redirects = scan.redirects;
    return node;
  }

  // ── expressions ──────────────────────────────────────────────────────────

  #parseExpr(): Expr {
    return this.#parseRange();
  }

  #parseRange(): Expr {
    const start = this.#parseCmp();
    if (this.#peek().kind === "dotdot") {
      this.#next();
      const end = this.#parseCmp();
      if (this.#peek().kind === "dotdot") {
        this.#error(this.#peek(), "ranges do not chain",
          "write (a..b)..c with explicit grouping if you really mean a range of ranges");
      }
      return { kind: "range", pos: start.pos, start, end };
    }
    return start;
  }

  #parseCmp(): Expr {
    const left = this.#parseAdd();
    const op = this.#peek();
    if (!isCmpKind(op.kind)) return left;
    this.#next();
    const right = this.#parseAdd();
    const e: Expr = { kind: "cmp", pos: left.pos, op: op.text as CmpOp, left, right };
    const next = this.#peek();
    if (isCmpKind(next.kind)) {
      this.#error(next, "comparisons do not chain",
        "write (a < b) == c or restructure; a chained comparison has no single truth value");
    }
    return e;
  }

  #parseAdd(): Expr {
    let left = this.#parsePrimary();
    while (this.#peek().kind === "plus") {
      this.#next();
      const right = this.#parsePrimary();
      left = { kind: "add", pos: left.pos, left, right };
    }
    return left;
  }

  #parsePrimary(): Expr {
    let e = this.#parsePrimaryCore();
    // Postfix chain: .name, [index], [start:end]. Iterative, so long chains
    // cost no stack.
    while (true) {
      const t = this.#peek();
      if (t.kind === "dot") {
        this.#next();
        const name = this.#peek();
        if (name.kind !== "ident") {
          this.#error(name, `expected a field name after '.', got ${describe(name)}`,
            "member access is name.field, e.g. r.exit_code");
        }
        this.#next();
        e = { kind: "member", pos: e.pos, target: e, name: name.text };
        continue;
      }
      if (t.kind === "lbracket") {
        this.#next();
        const start = this.#parseExpr();
        if (this.#peek().kind === "colon") {
          this.#next();
          const end = this.#parseExpr();
          this.#expect("rbracket", "']' to close the slice");
          e = { kind: "slice", pos: posOf(t), target: e, start, end };
        } else {
          this.#expect("rbracket", "']' to close the index");
          e = { kind: "index", pos: posOf(t), target: e, index: start };
        }
        continue;
      }
      break;
    }
    return e;
  }

  #parsePrimaryCore(): Expr {
    const t = this.#peek();

    if (t.kind === "num") {
      this.#next();
      return { kind: "lit", pos: posOf(t), value: t.value as number } satisfies Lit;
    }
    if (t.kind === "str") {
      this.#next();
      return { kind: "lit", pos: posOf(t), value: t.value as string } satisfies Lit;
    }
    if (t.kind === "ident") {
      // Literal words win first: true/false/null are always literals in
      // expression position, never calls (`true(x)` is a literal followed by
      // a dangling group, an error -- not a call to a function named true).
      if (LITERAL_WORDS.has(t.text)) {
        this.#next();
        return { kind: "lit", pos: posOf(t), value: LITERAL_WORDS.get(t.text)! } satisfies Lit;
      }
      // A call in expression position (argument lists, operands, conditions):
      // IDENT followed by "(" -- same dispatch as at term level, via the
      // ident's raw-source identFollow look (no second token lexed).
      if (t.identFollow === "lparen") {
        return this.#parseCall(t);
      }
      this.#next();
      return { kind: "var", pos: posOf(t), name: t.text } satisfies Var;
    }
    if (t.kind === "lparen") {
      this.#enter();
      this.#next();
      // A group is always an expression position (ruling A): its contents
      // read a quoted first lexeme as a string value -- `("" + "a") + "b"`
      // groups -- while bare-word terms stay cmdcalls (`(a | b)`).
      const prevExpr = this.#exprPosition;
      this.#exprPosition = true;
      const pipeline = this.#parsePipeline();
      this.#exprPosition = prevExpr;
      this.#leave();
      this.#expect("rparen", "')' to close the group");
      return { kind: "group", pos: posOf(t), pipeline } satisfies Group;
    }
    if (t.kind === "lbracket") {
      this.#enter();
      this.#next();
      const elements: Expr[] = [];
      if (this.#peek().kind !== "rbracket") {
        while (true) {
          elements.push(this.#parseExpr());
          if (this.#peek().kind === "comma") {
            this.#next();
            continue;
          }
          break;
        }
      }
      this.#leave();
      this.#expect("rbracket", "']' to close the list");
      return { kind: "list", pos: posOf(t), elements } satisfies ListLit;
    }

    return this.#error(t, `expected an expression, got ${describe(t)}`, expressionHint(t));
  }

  #parseCall(nameTok: Token): Call {
    // Calls nest through their argument lists (f(g(h(...)))), so this is a
    // recursion site like groups/lists/blocks -- cap it (the fuzz contract
    // needs "error, not crash" under any input).
    this.#enter();
    this.#next(); // ident
    this.#expect("lparen", "'(' after the call name");
    const args: Expr[] = [];
    const kwargs: KwArg[] = [];
    if (this.#peek().kind !== "rparen") {
      while (true) {
        const t = this.#peek();
        // Keyword argument: IDENT ":" expr (rule 2.6.7 `merge: true`,
        // 6.3 row 19 `depth: N`). One-token lookahead on ":"; a plain
        // IDENT is an expression (a var reference).
        if (t.kind === "ident" && this.#peek2().kind === "colon") {
          this.#next();
          this.#next(); // ":"
          const value = this.#parseExpr();
          kwargs.push({ name: t.text, value, pos: posOf(t) });
        } else {
          args.push(this.#parseCallArg());
        }
        if (this.#peek().kind === "comma") {
          this.#next();
          continue;
        }
        break;
      }
    }
    this.#expect("rparen", "')' to close the call");
    this.#leave();
    return { kind: "call", pos: posOf(nameTok), name: nameTok.text, args, kwargs };
  }

  /** A call argument: a full expression, optionally continued with pipeline
   *  stages -- `f(x | stage args...)`. Inside a call argument list, '|'
   *  starts a pipeline that runs until the next ',' or ')' at this depth:
   *  sugar stage args are plain words and ',' there is the argument
   *  separator (rule 2.6.4's comma is syntax HERE), so a sugar stage's word
   *  list ends at the boundary instead of refusing it. The stages parse as
   *  pipeline terms; a continued argument wraps as a Group -- the AST's one
   *  Expr that holds a pipeline -- which the evaluator runs with no carried
   *  stream. A lone expression is returned unwrapped (the common case). */
  #parseCallArg(): Expr {
    this.#enter();
    const first = this.#parseExpr();
    if (this.#peek().kind !== "pipe") {
      this.#leave();
      return first;
    }
    const terms: Term[] = [first];
    while (this.#peek().kind === "pipe") {
      this.#next();
      this.#inCallArg = true;
      const term = this.#parseTerm();
      this.#inCallArg = false;
      terms.push(term);
    }
    this.#leave();
    return { kind: "group", pos: first.pos, pipeline: { kind: "pipeline", terms } };
  }
}

function describe(t: Token): string {
  switch (t.kind) {
    case "eof": return "end of input";
    case "nl": return "a newline";
    case "semi": return "';'";
    case "ident": return `the name '${t.text}'`;
    case "kw": return `the keyword '${t.text}'`;
    case "num": return `the number ${t.text}`;
    case "str": return "a quoted string";
    default: return `'${t.text}'`;
  }
}

function expressionHint(t: Token): string | undefined {
  if (t.kind === "kw") {
    return `'${t.text}' is a keyword; quote it ('${t.text}') to use it as a command word or value`;
  }
  if (t.kind === "pipe") {
    return "'|' separates pipeline stages; a stage is a command, a binding, or an expression";
  }
  return undefined;
}

/** Parse `src` into a Program. Throws SauceParseError -- and only
 *  SauceParseError -- on any input (the fuzz contract). Pure: no I/O, no
 *  globals, deterministic. */
export function parse(src: string): Program {
  return new Parser(src).parseProgram();
}

/** Parse `src` as ONE expression (no term dispatch, no trailing tokens).
 *  C1's eval-time reinterpretation uses it on a cmdcall's rejoin: the same
 *  grammar, entered where a leading bare word is a variable. Throws
 *  SauceParseError -- and only that -- like parse(). */
export function parseExpression(src: string): Expr {
  return new Parser(src).parseExpressionOnly();
}