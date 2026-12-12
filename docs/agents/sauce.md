# sauce (experimental): the shell language

sauce is a designed shell language whose program plane is not a runtime: the model writes sauce, the harness parses it to an AST, and a tree-walking interpreter dispatches over AST nodes. No JavaScript is ever evaluated from model text, so there is no realm to fence -- capability hygiene is by construction (no eval, no import, no reflection, no ambient globals), and the only host effects are mediated operation events. The design doc is `shell-language-design-2026-12-09/DESIGN.md` (outside the repo); this page is the navigation index.

**Status:** experimental prototype, phases P0-P3 built (parser, evaluator, operation bridge, stdlib + tool surface); the wire shadow's settled-set slice ships (see Shadow below). P4 (readiness evals + red-team corpus), P5's parity work (the `tool` op + discovery builtins + shadow expansion), P6 (codemode retirement) are not started. Loaded only when the user adds `@experimental` to `extensionPaths`; there are no config knobs -- the tier itself is the gate, and a non-loaded agent is byte-identical.

## Where the pieces live

| Path | Role |
|---|---|
| `src/experimental/sauce/ast.ts`, `lexer.ts`, `parser.ts` | P0: the frozen grammar (2.1-2.6) incl. the bare-command-word sugar and its seven parse rules; `parse()` returns a Program or throws `SauceParseError` |
| `src/experimental/sauce/value.ts`, `errors.ts`, `limits.ts`, `stream.ts`, `regex.ts` | P1: the seven-value model, the error model (frozen kinds, fatal-vs-catchable), the budget table, the 2.3 seam conversions, the step-limited backtracking regex engine (5.5) |
| `src/experimental/sauce/evaluator.ts` | P1/P2: the tree-walking interpreter -- statements, pipelines/seams, scoping, all budgets, the 2.3 future seam (dual-path), the 2.6.6 external-program door |
| `src/experimental/sauce/stdlib.ts` | P3: the pure stdlib -- 2.4's pure vocabulary (line ops, data ops, sleep), no host surface |
| `src/experimental/sauce/host/broker.ts` | P2/P3: the single mediation seam (4.1): validate -> resolveSafe -> decide() -> budgets -> existing implementations -> log |
| `src/experimental/sauce/host/exec-plane.ts` | P2: the exec spawn plane -- argv only, agentSpawnEnv, planFor fence, process-group kill ladder, output cap |
| `src/experimental/sauce/host/commands.ts` | P2/P3: the command table -- the mediated ops over the broker + the pure stdlib + the external door |
| `src/experimental/sauce/host/journal.ts`, `digest.ts`, `run.ts` | P2: the run journal (fsync-before-effect), the digest/result assembly (codemode's shape), the end-to-end runner |
| `src/experimental/sauce/host/cwd-state.ts` | P3: the per-session cwd persistence (ruling B below): the session-key -> last-cd map runSauce reads on entry and writes back |
| `src/experimental/sauce/host/tool.ts` | P3: the model-facing `sauce` tool -- envelope discipline, schema, execute() |
| `src/experimental/sauce/prompt.ts` | P3: the system-prompt learning chunk (grammar card, sugar rule, vocabulary, top-10 patterns, door guidance) |
| `src/experimental/sauce/shadow.ts` | the wire shadow: the settled set {bash, head, tail, grep, find} off the model wire while loaded (pure subtraction; keep-direct + pinned exempt) |
| `tests/experimental/sauce-*.test.ts` | the suites: lexer/parser/sugar laws, evaluator/budgets/regex (+fuzz+differential), broker/gate-bypass/exec-plane/families, stdlib/tool/top10 |

## The language at a glance

Seven values (null, bool, number, string, bytes, list, record), no prototype chain, one truthiness rule (only `false` and `null` are falsy). Pipelines move values, not byte soup; the only conversions are the four documented seams (text<->lines, bytes<->text). Sugar: a statement whose first word is not a keyword is a command call -- each word exactly one argv element, no word splitting, no globbing, no `$VAR`. A quoted string in EXPRESSION position (a binding's RHS, a `+` operand, a group) is a string value -- `s = "hello"` binds "hello" -- while a statement that starts with a quoted string is still a command call (ruling A below). A word naming a builtin is that builtin; any other word runs the external program (PATH-resolved, argv only, no shell). Quoting: `'...'` literal, `"..."` with `\n \t \\ \" \uXXXX`, `"""..."""` multi-line. No interpolation, no heredocs, no `&&`; redirection is the four-token allowlist only (the leniency package below). A bound name shadows a program of the same name -- a variable read is an expression, so reaching the program takes `exec` (rule 2.6.8 below). The cd state persists per session across calls (ruling B below).

The frozen vocabulary (2.4): files `read`/`read_lines`/`write`/`list_dir`/`glob`/`grep`/`find`; lines `head`/`tail`/`slice`/`fields`/`sort`/`uniq`/`count_by`/`trim`/`sub`/`suball`/`find_line`; data `lines`/`count`/`split`/`join`/`field`/`json`/`len`/`keys`/`has`/`range`/`str`/`to_text`/`to_bytes`; process `exec`/`sleep`; plus `cd`. Promotion candidates (line_count, hash, which, diff, each) are deliberately NOT in v1. Deferred (they need host surface): `append`, `exists`, `size`, `rm` (rides `exec`), `http`.

## The seams that matter

- **One mediation seam (4.1).** Every effect is one broker operation: validate (unknown fields refuse) -> resolveSafe (roots + denylist, lexical and realpath; refusal precedes the gate) -> decide() under the session's compiled rule-set (read-only ops pass under default rules; asks fail closed in a headless run) -> budgets -> the existing implementation (the core read/grep/find/overwrite tools, the exec spawn plane) -> journal (op_started fsync'd before the effect).
- **exec is argv only (3.2).** No field holds a shell string; the SEC-01-style wrapper-evasion class evaporates for language-originated work. The exec op carries the argv `shellCall` descriptor, so bash-anchored rules decide it: `bash.cmd=rm` vetoes `exec(["rm", ...])` with no new rule vocabulary. The env gate is a hard spawn refusal for any non-allowlisted name. chmod is refused in v1 (settled open item 1).
- **Budgets are fatal (5.x).** Step (50M), frame (1000), memory (64 MiB), output (16 MiB / 100k items), wall (60 s default / 300 s ceiling, clamp-down-never-honor), op cap (255). Budget errors are uncatchable; regex errors are catchable but recharged per attempt, so a catch-and-retry loop still dies of step_limit.
- **The jail is the boundary.** A sauce-spawned program gets the real `planFor` fence (bwrap/seatbelt, probe-and-degrade, reported never silent) and the process-group kill ladder. sauce removes the realm; it does not remove the jail.

## Auto-print: a program that returns nothing still answers

A program's value is its LAST statement's, so a program ending in a loop, a bare `cd` or an untaken `if` yields null -- and an empty result used to come back as a header plus a digest and nothing else: the model could see that work happened and never what any step produced. When a successful run renders to an empty output block, the host traces it instead (`set -x` shape, `host/run.ts`):

```
--- [auto-print: the program returned no value; each statement and its result] ---
+ for x in 1..3 {
  write "f.txt" "x"
}
= null
+ cd "src"
= null
```

- **The trigger is the rendered result, not the AST.** Any successful program whose output block would be empty (a null value, an empty string) prints the trace; a program that returns a value is byte-identical to before. A FAILED run keeps the error path -- the error and the not-undone tail are the answer there.
- **Top-level statements only.** The evaluator carries `RunResult.trace`, one entry per top-level statement (parallel to `program.statements`, null where the statement yielded nothing); a block or function body is not traced, because a loop body would print once per iteration. Entries are pushed as statements complete, so a failure's trace holds only what ran.
- **The source text is sliced, not stored.** Consecutive statement starts partition the source, so each statement's span runs from its own first token to the next statement's first token (EOF for the last) and the trailing separator, comment and newlines are trimmed. `Pos` already carries line/col, so the frozen AST is untouched -- a pipeline statement has no pos of its own, and its first term's is the statement's.
- **The trace rides the ordinary caps.** It is the output block: journaled under the same cap and elided at `max_output_chars` like any other result.

## Pilot-review fixes (2026-12-10)

A first-contact pilot (reading only this page and the system-prompt chunk) found one Critical and eight further defects in the P3 surface. The fixes landed in the same tree; the prose below is the fix worktree's `docs-sync-notes.md`, merged verbatim.

### Rule 2.6.8: a command word that names a variable is that variable

A term-start bare word dispatches to a command call (2.6.1), and the parser holds no symbol table -- so before C1, `x = 42` followed by a bare `x` ran a program named `x`, `n = n + 1` ran `["n","+","1"]`, and `r.exit_code` ran `["r.exit_code"]`. The evaluator now reinterprets at run time:

- **(a)** a single-word command call whose word names a visible variable resolves to that variable's value;
- **(b)** a multi-word command call whose head names a visible variable evaluates its **rejoin** as an expression;
- **(c)** anything else is unchanged: an UNBOUND head is still a program, so `r = bun test` still binds the exec record (rule 2.6.7 survives);
- **(d)** a bound name shadows a same-named program -- reaching the program takes `exec`.

The **rejoin** is argv joined with single spaces in each word's ORIGINAL source form, recorded on the parse node (`CmdCall.rejoin`) by the sugar scanner. The source form is load-bearing: `x + 5` and `x + "5"` have the same argv and different meanings, and only the source tells them apart. The rejoin is parsed in EXPRESSION position (`parseExpression`), because term dispatch would send its leading bare word straight back to a command call.

A quoted head is data, never a name: `"x" --flag` runs a program called `x` even when `x` is bound.

A bound head whose words are not an expression is a `type_error`, not a spawn: `'ls' names a variable, so `ls --all` is not a program call`.

A variable read is not a pipeline stage: `mklines | x` refuses instead of dropping the carried stream.

**Collision rule (one sentence for the chunk and this doc):** a bound name shadows a command or program of the same name -- a variable read is an expression, so reaching the program takes `exec([...])` (and a builtin stays reachable through its call form, `read("f")`).

Accumulators no longer need the literal-first workaround: `t = 0 + t + v` and `t = t + v` mean the same thing; the first only ever existed so the RHS did not start with a bare word.

### Converting stages: to_text and to_bytes

Every stage declares an input and produced a stream, so nothing turned a stream back into text: `read_lines "f" | head 5` ended in a JSON array and `| to_text` failed as "takes one argument" (a call does not consume streams).

`to_text` and `to_bytes` are now **stages as well as calls**. Piped, they read the carried stream and produce a VALUE:

| stage reads | produces |
|---|---|
| text | the same text |
| lines | the lines joined with `\n` |
| bytes | UTF-8 decoded with U+FFFD replacement |
| records | one JSON text per record, joined with `\n` |

`to_bytes` produces the same conversions encoded as UTF-8 (bytes pass through). Called without `|`, both behave exactly as before.

The four documented value-seam conversions (2.3) are UNCHANGED and remain the only seam conversions. The records row is the stage's own conversion, not a fifth seam: a records-valued stage result (`count_by`) had nowhere else to go. A value that is not a stream (`42 | to_text`) is refused at the seam.

So `read_lines "README.md" | head 5 | to_text` yields five lines of text, and `read_lines "f" | count_by | to_text` flows onward.

### New error kind: program_not_found

`program_not_found` -- the spawn itself failed with ENOENT. It is its own kind so a missing program never reads as an ordinary failed operation, and never as an exit-1 success record: the exec plane reports the errno, the broker mints `program_not_found`, and the digest row is an error row with no exit code.

### Argument discipline: surplus positionals refuse

A mediated command maps its positional arguments onto the envelope's keys in order and REFUSES a surplus, naming the keys and the extra arguments: `grep "PAT" "a" "b"` used to search one path and look complete; it now says `grep takes 2 argument(s) (`pattern`, `path`), got 3 -- extra: "b"`. Several paths are one argument: pass a list, or run the op once per path.

Related language gotcha worth a line of its own:

Inside a sugar word, `\n` is two characters -- content, not a newline. A real statement separator is a real newline. `write "f" "a\nb"` writes the two characters; anything after it on the same line is still that command's arguments.

### Regex nesting cap

`compileRegex` recurses per group. It now carries the source parser's `MAX_PARSE_DEPTH` (256, shared not mirrored): `((((...` 20k deep is a `regex_syntax` error, not a RangeError from the JS stack. It is a NESTING cap, not a group count -- 300 sibling groups compile fine.

### Journal output cap

The `ev:"output"` journal line carries the program's final value capped at the run's output budget (`max_output_chars`, default 40,000 chars), with an explicit marker: `--- [journal output truncated: N chars, kept B] ---`. Uncapped, one awaited append plus fsync could be the whole 64 MiB memory budget.

### Low-severity batch

- **(8a)** Every journal record carries `seq`, including `op_result` and the `op_refused` written after an effect. A journal reader can order results against the `op_started` that preceded them.
- **(8b)** The exec plane's settle paths (close, timeout, cancel) append their final decoded chunk through the same cap check as every other chunk, so no path can push a result past `EXEC_MAX_OUTPUT_CHARS`.
- **(8c)** The failure tail collapses identical CONSECUTIVE rows with a count (`read_lines(error: ...) x4`). Non-adjacent repeats stay separate: the order of the effects is the point of the tail.
- **(8d)** `checkLineLengths` compares `line.length` against the cap first and UTF-8-encodes only near the boundary (UTF-8 is 1..3 bytes per code unit, so a line shorter than a third of the cap cannot reach it). Same verdicts, no encode per line on the common path.
- **(8e)** A failed journal write is still swallowed by the caller (settle-once is the point of fsync-before-effect, not of blocking), but it is no longer invisible: `SauceJournal.failedWrites` counts them and the first failure logs one line through the house logger (`[sauce] journal write failed: ... -- the run continues; the journal is missing records`). The doc's claim can now say a dead journal is reported, not silent.

### Chunk honesty and top-10 shapes

- The top-10 suite asserts the output block EXACTLY. A lines-valued result renders as a JSON array (`["line one","line two"]`); that is the honest shape for a lines stream, and `| to_text` is the seam to text. The chunk's top-pattern rows still stop at the lines form; adding `| to_text` to the text-shaped families is a judgment call, not a fix.
- The chunk's examples are programs: `SAUCE_CHUNK_EXAMPLES` is exported and the suite parses AND runs every one against a stubbed door. The illustration `"exit " + r.exit_code` is gone -- it was never a runnable statement (a term-start string is a command word, and `string + number` is a type error). What the chunk teaches instead: variables read back as expressions, and `total = total + i` is the accumulator; `str()` is the only way to make a value into text (`r = exec(["git", "status", "--short"]); str("exit " + str(r.exit_code))`); the collision rule; and `read_lines "f" | head 20 | to_text` as the text seam.
- Chunk size: 3441 chars before, 4041 after (the cap in the suite is 6000).
- The parser's `CmdCall` node gained `rejoin`; the golden trees pin it.

## Test-flight-2 fixes (2026-12-10)

A second test flight found four defects in the P3 surface; all landed in the same tree (unstaged).

### Reads page, and the host page is never silent

`read`/`read_lines` passed only `{ path }` to the core read tool, so a 1,211-line file read as 500 lines with no error, no marker and nothing in the digest -- `read_lines "f" | slice 501..1211` returned an empty list, and page 1 could pass for the whole file (top-10 family 2 became a silent wrong answer). The core read tool already supported the paging -- its schema carries `limit` (lines to return) and `offset` (lines to skip) -- so no core file changed: the sauce envelope now carries both as optional kwargs (the exec op's `merge: true` idiom). `read("f", limit: 500, offset: 1000)` returns at most 500 lines starting at line 1001; integer strings coerce (a sugar word is a string; the parser does not coerce). An explicit limit is the caller's chosen window: no marker. The default page is never silent: when it truncates and the caller gave no explicit limit, the value carries `--- [truncated: showing lines 1-500 of 1211; page with read("f", limit: 500, offset: 500)] ---` and the digest row's note reflects it (`truncated: showing 1-500 of 1211 lines`). The marker is absent when the file fits the page.

### grep carries the core tool's own knobs

Sauce's grep was strictly weaker than the core GrepTool it delegates to: `grepParams` refused `type`, `max_results`, `context`, `ignore_case`. The envelope now carries all four as optional kwargs, mapped onto the core tool's own params: `grep("PAT", "DIR", ignore_case: true)`. Every kwarg crosses to the broker's validate, so an unknown kwarg still refuses (the envelope doctrine: tighten, never loosen).

### Surplus refusals name the flag, not the path

`grep -n PAT FILE` refused but named the PATH as the extra, reading as "your path is wrong". The surplus refusal now names the first flag-shaped argument and appends "builtins take positional arguments only; there are no flags". The pure-surplus case (two paths) still names the extra path.

### Chunk facts

- New guidance lines (each an executed example in `SAUCE_CHUNK_EXAMPLES`): the no-flags rule + grep kwargs (`grep("PAT", "DIR", ignore_case: true)`); the last-statement rule + the join form (`a = read "f"; b = read "g"; join(",", [a, b])`); read paging at the host limit (`read("f", limit: 500, offset: 1000)`); the nesting rules (`lines = read_lines "f"; len(lines)`).
- The two refusal forms the chunk names -- `len(read_lines "f")` (a sugar word carrying a quoted string does not fit a call's argument list) and `read_lines "f" | len` (a pipe feeds declared stages, not calls) -- are pinned by the suite to refuse with their current errors. The grammar is frozen post-P0, so the chunk teaches the bound form instead of changing the parser; a possible expression-position rule is recorded in the flight report, not implemented.
- Chunk size: 4041 chars before, 5187 after (the cap in the suite is 6000).

## Test-flight-3 fixes (2026-12-10)

A third test flight ran the exact program `find src -name "*.ts" -o -name "*.tsx" | xargs wc -l | sort -rn | head -20` and hit six friction defects; all landed in the same tree (unstaged). The through-line is the house doctrine: a silent wrong answer is the worst class, so every stage that cannot consume the carried stream now REFUSES with a hint naming the restructure.

### A pipeline stage that cannot consume the stream refuses (defect 1)

The flight's program ran as four INDEPENDENT INVOCATIONS, not a pipeline: each external stage after `|` ran detached. The evaluator's external door (`#evalCmdCall`) ignored the carried stream -- external commands have no stdin plumbing (the exec plane spawns argv-only) -- and the lines stages that followed (`sort`, `head`) consumed the leftover exec record as junk. The result was an empty array with `ok: true` and confusing tool-call records: a silent wrong answer.

The fix is three refusals, all in `evaluator.ts`, all before any spawn:

- **An external program after `|` refuses** (`'wc' is an external program, and an external program is not a pipeline stage -- it has no stdin...`). The hint names the restructure: sequence external work with `;`, bind the record and read its fields (`r = prog; r.stdout`), or pipe into a builtin that declares a stage form. An external program as the FIRST stage still runs (argv in, record out); the record's stdout flows to a declared stage through the 2.6.7 seam.
- **A builtin with no declared stage form refuses after `|`** (`'len' declares no stage form, so it is a call, not a pipeline stage`). Both the cmdcall form (`| len`) and the call form (`| id("z")`) refuse; the old behavior dropped the stream and ran the call as if the pipe were not there.
- **A binding mid-pipeline refuses** (`a binding is not a pipeline stage -- it cannot consume the carried stream`); a binding ends a pipeline, it does not continue one.

A valid declared-stage pipeline (`read_lines "f" | head 20 | to_text`) and a bound-record sequence (`r = exec([...]); r.stdout | head 1`) still work, pinned by the suite.

**Recommendation (recorded, not built).** External commands COULD consume the stream via stdin plumbing -- feed the converted stream to the child's stdin. Not built, per the parser-recommendation precedent. Cost estimate: ~100-150 lines across the exec plane (a stdin pipe + write/close on settle), the evaluator's external door (carry the stream through `#makeCtx`), and the broker's exec op (a new envelope field + validation), plus tests. The deeper cost is semantic: stdin turns every external stage into an effect surface the approvals gate's target extraction does not see, and the journal would carry program-controlled bytes into op records. The refusal is the fix; the plumbing remains a recommendation.

### Glob recursion is discoverable (defect 2)

`glob "*.ts" "src"` returned the top level and the flight fell back to `project_info` -- they never found `**`. The capability existed but was undiscoverable, and the `depth:` kwarg did not actually work (the glob envelope dropped kwargs silently).

- **Recovery hint:** an EMPTY glob result whose pattern carries no `**` and no depth kwarg gets a hint appended to the value (the way the read page's truncation marker is): the pattern has no `**`, `*` does not cross `/` in a pattern containing one, add `**` for recursion (`glob "src/**/*.ts"`) or pass `depth: N`. A pattern that already has `**`, or a depth-bounded walk, gets no hint.
- **Chunk + docs sentence:** glob patterns are not shell globs -- `*` does not cross `/`, so `glob "src/*.ts"` stays one level under src; recursion needs `**` (`glob "src/**/*.ts"`) or `depth: N`; a pattern without `/` matches file names at any depth.
- **`depth:` works end to end:** the glob envelope now crosses kwargs to the broker's validate (the envelope doctrine: tighten, never loosen -- they were dropped here in silence before), the broker validates `depth` as an integer >= 1, and the core FindTool carries it (fd `--max-depth` / find `-maxdepth`). Both `glob "src/**/*.ts"` and `glob("*.ts", "src", depth: N)` are pinned end to end. The two-positional form is NOT refused; its semantics are documented above. The wire tool's schema does not advertise `depth` (sauce reaches `execute()` directly); that is a deliberate scope cut, recorded here.

### sauce's find is the mediated find, not GNU find (defect 3)

The flight's `-o -name ...` hit the surplus-argument refusal and misread it as quoting trouble. sauce's find is the mediated core FindTool (pattern, path, `depth:`) -- a glob-pattern matcher -- not GNU find. The find-shaped surplus refusal now carries a hint: `sauce's find takes pattern, path, depth:; for GNU find flags use exec(["find", ...])`. The chunk and this doc state the mediated find signature next to the glob/grep rows (`find "pat" "dir"` in the vocabulary; the find sentence in argument discipline). `exec(["find", ...])` still passes GNU flags through as data, pinned by the suite.

### The chunk states the pipeline boundary (defect 4) and the no-redirect guidance

One sentence each, both pinned:

- Pipeline boundary: "A pipeline stage is a builtin that declares a stage form; external commands are not stages (argv in, record out -- no stdin); sequence external work with `;` or bind the record."
- No redirects (up-front guidance that agrees with the runtime refusal): "sauce has no shell redirection of any kind -- no `>`, `>>`, `<`, `2>&1`, no redirect shape: merging streams means reading the exec record's `stderr` field (`merge: true` folds it into stdout), capturing means binding the record (`r.stdout` / `r.stderr`), and writing files means the `write` builtin." The tool's description mirrors both. (The redirect guidance -- chunk, tool description, runtime -- was later replaced by the four-token redirect allowlist; see the leniency package below. The pipeline-boundary sentence stands.)

### Redirect-shaped words refuse (defect 5)

`2>&1`, `2>&-`, `>f`, `>>f`, `<f`, `&>f`, `>&N` and any `N>&M` permutation as bare words silently became literal argv elements -- sauce has no redirects by design, and a program started with a stray redirect argument LOOKED like it worked. The refusal fires at the sugar word (`lexer.ts`, the `$`-in-bare-word refusal's shape), at parse time, so no program is ever started with a redirect argument. The hint names the three places the redirect's intent belongs: the exec record's `stderr` field (merging; `merge: true` folds it into stdout), the `write` builtin (output files), and the record itself (capture: `r = exec([...])`, then `r.stdout` / `r.stderr`). A `>` / `<` at term start (an expression token, not a sugar word) gets the same doctrine from the parser. A QUOTED word containing `>` is data and passes through untouched (`echo "a > b"` -> argv `a > b`), pinned by the suite.

**Partly superseded by the four-token redirect allowlist (leniency package below):** exactly four tokens -- `2>&1`, `2>/dev/null`, `>/dev/null`, `1>/dev/null` -- are now recognized in a sugar command's word span; every other redirect shape still refuses (with a hint naming the allowed set), and quoted redirects are still data.

### The chunk's shell-token audit: the bash column is dropped (defect 6)

The top-pattern table rendered bash -> sauce pairs whose bash side carried `2>&1`, `&&` and other shell syntax; a model reading the chunk as its sole door could copy the left column. The fix DROPS the bash column rather than fencing it: a fence still renders copyable bash, and the audit test would then have to carve out the fenced region -- dropping removes the question entirely. The rendered chunk now carries shell syntax only where it names what sauce does NOT have (prose: "no `&&`", "no `2>&1` folklore", the no-redirect sentence), never as something to copy. The audit test scans the BUILT chunk: none of the mined pairs' bash side is rendered, and outside backticked prose no shell operator survives (`&&`, `2>&1`, `>>`, `<<`, `$VAR`, `> `, `< `).

### Chunk facts

- New guidance lines (each pinned): the pipeline boundary, the no-redirect sentence, the glob recursion sentence, the mediated-find sentence. The top-pattern table now renders sauce forms only.
- Chunk size: 5187 chars before, 5530 after (the cap in the suite is 6000).

## Rulings A + B (2026-12-11)

Two rulings landed together; both are pinned by `tests/experimental/sauce-string-rhs-cwd.test.ts`.

### Ruling A: a quoted string in expression position is a string value

Before, `s = "hello"` EXECUTED the program `hello` (a binding's RHS is a pipeline of terms, and a term whose first lexeme is quoted was a cmdcall -- rule 2.6.1 at term level). The RHS is an EXPRESSION position: quoted strings there are data.

- `s = "hello"` binds "hello"; `s = 'hello'` the same; `s = "a" + "b"` is "ab"; `s = "x" + str(2)` is "x2" (the old "unquoted '(' in command arguments" parse error is gone); parens group expressions: `("" + "a") + "b"` is "ab", in an RHS or as a statement.
- **The boundary (one sentence):** a quoted string in EXPRESSION position -- a binding's RHS, a `+` operand, a group -- is a string value; a statement that STARTS with a quoted string is still a command call.
- Statement-level sugar is untouched: `"ls" -la` runs ls; `git status --short` runs git; escapes (`\n \t \" \\ \uXXXX` in `"..."`, literal in `'...'`), the bracket-quoting rules (2.6.4) and the single-vs-double quote rules keep their current meaning.
- **The one carve-back:** a quoted lexeme that another sugar word FOLLOWS is still a word list even in expression position -- `s = "ls" -la` binds the exec record, not the string "ls". The check is `sugarWordsFollow` (lexer.ts): a raw-source look after the quoted lexeme -- another quote or a bare-word character continues the run; `+` (the concatenation operator), a delimiter, or EOF does not. It cannot fail, the same shape as the lexer's `identFollow`.
- Implementation: the parser carries an `#exprPosition` flag, set while parsing a binding's RHS pipeline and a group's contents (`parser.ts`); a `str` term there becomes `#parseExpr()` unless `sugarWordsFollow` says a word continues it. The evaluator needed no change: a `lit` term is already a legitimate first pipeline stage.
- No pinned sugar law (2.6.x) or golden tree contradicted the ruling -- 2.6.1's "a quoted first lexeme is a cmdcall" is a STATEMENT-level claim and stays true -- so no law text changed. The behavior change is confined to the expression positions the ruling names.

### Ruling B: the cwd persists per session

Before, every sauce call started at the workspace root: the broker's cd state (`#cwd`) died with its run, so `cd "dir"` never reached the next call.

- **The keying design:** `runSauce` takes an optional `sessionKey` (the harness session identity -- the tool wiring passes the agent's sessionId). `host/cwd-state.ts` is the process-wide map from session key to that session's last cd state (an absolute, fence-accepted path). With a key, the run's end writes the broker's cwd back to the map; the next call in the same session starts there. Absent key = no persistence = the pre-ruling behavior (byte-for-byte: every call starts at the workspace root). A fresh session has no entry and starts at the root.
- **The fence is never bypassed:** the persisted cwd is re-resolved through `workspace.resolveSafe` ON ENTRY (run.ts). A stale or broken entry -- the workspace changed under the session, the directory left the roots -- falls back to the workspace root. A `cd` that ERRORED never moved the broker's cwd (the refusal precedes the move), so a failed cd cannot poison the next call; what persists is only what the fence already accepted once.
- The broker gained `initialCwd` (its starting point, default the workspace root); the run's cd state and the `cd` op semantics are otherwise unchanged.
- **Production wiring is pending on `host/tool.ts`** (not touched here): `SauceTool.execute` must pass `sessionKey: <the agent's sessionId>` in its `runSauce` options (the agent rides the tool context as `ctx.get("agent")`). Until that line lands, production calls carry no key and behave as before; the mechanism and the tests are complete and pinned.

## Leniency package

The strict "two forms exist and they are NOT interchangeable" rule is relaxed: wherever the meaning parses unambiguously, both forms work. Four changes landed together; `tests/experimental/sauce-flex.test.ts` pins them end to end, with the evaluator/fuzz/sugar-laws/families/top10/golden suites updated to match.

### 1. Stage call forms: the stream can be the first argument

A stage (`input` declared) invoked WITHOUT a carried stream takes the stream as its FIRST argument when the arity parses:

- `tail(xs, 2)`, `head(xs, 2)`, `slice(xs, "1..3")` or `slice(xs, 1, 3)`, `fields(xs, " ", 1)`, `sub(xs, "o", "0")`, `suball(xs, "o", "0")`, `find_line(xs, "pat")`, and the zero-param stages `sort(xs)`, `uniq(xs)`, `trim(xs)`, `count_by(xs)`.
- The shift fires only when args[0] is seam-convertible to the declared input (the SAME `shapeOf`/`convertStream` seam the pipeline uses -- text->lines, bytes->text, a record-with-stdout carrying its stdout) AND the remaining positional count matches one of the stage's declared call arities.
- The arity metadata is `BuiltinDef.callParams?: number | readonly number[]` (absent = 0). head/tail: 1; slice: [1, 2]; fields/sub/suball: 2; find_line: 1; sort/uniq/trim/count_by: 0. Kwargs never shift (positional count only).
- A call that does not parse cleanly keeps the clean type_error, but the hint is CORRECTED -- it teaches both forms (`pipe a value into this stage (xs | tail 2), or call it with the stream as its first argument (tail(xs, 2))`). The old hint ("call it without '|' as the first stage") described the failing program itself.
- The misparse guards stay errors, never silent misexecutions: `sub("a", "b")` (2 args, sub wants a stream + 2), `tail("80")` (1 arg, tail wants a stream + 1), `find_line("pat")` (1 arg, wants 2), `tail(42)` / a record without stdout (not a stream shape), `tail(xs)` / `tail(xs, 1, 2)` (wrong arity).
- The PIPELINE form is untouched: `xs | tail 2` behaves exactly as before. `to_text`/`to_bytes` stay dual-form (their own mechanism).
- DESIGN 2.3's four seam conversions are unchanged -- the call form reuses them, it does not add a fifth.

### 2. Pipelines parse as call arguments

`f(x | stage args...)` parses: inside a call's argument list, after an expression, `|` starts a pipeline that runs until the next `,` or `)` at that depth -- `to_text(r.stdout | tail 2)`, `join(",", xs | head 3)`, `tail(xs | head 3, 1)` (the two features compose).

- The boundary is unambiguous because sugar stage args are plain words and an unquoted `,` inside an argument list is syntax (rule 2.6.4) -- the argument separator. `lexSugarWords` grows a `stopAtComma` option (set only for stages inside a call's argument list): there the comma ENDS the sugar stage's word list instead of refusing. At statement level the rule-2.6.4 comma error is unchanged.
- The argument's first element stays a full expression (a sugar word can still not START an argument list: `f(read_lines "f" | head 2)` does not parse -- bind first, the nesting rule is unchanged). The stages parse as pipeline terms; a continued argument wraps as a Group node (the AST's one Expr that holds a pipeline), which the evaluator already runs with no carried stream. No evaluator change was needed for this.
- The existing parenthesized-pipeline positions (binding RHS, pipeline stage, group) keep working; the goldens pin all of it.

### 3. `+` coerces string + list (narrowly)

`string + list` and `list + string` concatenate: the list coerces through the to_text stage's OWN conversion (the exported `streamText`: elements joined with `\n`, records JSON-ified) and the result is one string. This is the acceptance shape's missing piece: `str(r.exit_code) + "\n" + tail(r.stdout, 80)` is one string.

- NARROW on purpose: every element must be a string or a record. A non-conforming element (number, bytes, bool, null, nested list) is a clean type_error -- `streamText`'s own -- never a silent coercion. `number + list`, `list + list`, `bytes + string` and friends still refuse.
- The list side adds no trailing newline (streamText joins BETWEEN elements): `xs + "x"` is `"...dex"`, `"x" + xs` is `"xa\n..."`.
- The `+` error text/hint no longer claims "there is no coercion table in sauce" (now false); it states the narrow rule.
- This narrows DESIGN 2.2 ("no coercion table -- `+` on numbers adds, on strings concatenates, anything else is a type error") and 2.8's "Numeric coercion table" non-feature: string/list only, reusing an existing conversion, with streamText as the single place that owns the list->text rule.

### 4. Redirections: the four-token allowlist

Recognized in a sugar command's UNQUOTED word span (`lexer.ts`, `lexSugarWords`); the tokens are operators on the exec door and NEVER reach argv:

| token | meaning | the command's value |
|---|---|---|
| `2>&1` | `merge: true` on the exec envelope | the exec record, shape kept: `{ exit_code, stdout, stderr }` with stdout carrying the merged text (stdout, then stderr joined with `\n` when both are non-empty) and the stderr field `""` |
| `2>/dev/null` | stderr discarded | the stdout STRING -- "(cmd).stdout" |
| `>/dev/null`, `1>/dev/null` | stdout discarded | the stderr STRING -- the symmetric reading (an assumption, not stated anywhere) |

- The merge capability lives in the broker (`#finishExec` folds the two pipes); the sugar door crosses `merge: true` to the envelope.
- ANY other redirection (`> file`, `2> err.txt`, `&>`, `> /dev/stdout`, `2>&-`, `>&2`, ...) refuses at the sugar word with a hint naming the allowed set and saying file redirection is out of scope. No file redirect is ever allowed; output files are the `write` builtin's. A redirect at TERM START (`>out.txt`) refuses the same way.
- QUOTED forms (`echo "2>&1"`) are data -- consistent with "sugar words are plain strings"; they pass through to argv untouched.
- The `exec([...])` list form does NO redirect parsing (argv strings are data; `sh -c` covers the shell-redirect use).
- A redirect token on a BUILTIN head (including the sugar `exec` builtin) or a VARIABLE head is a clean type_error -- there is no stream to redirect, and dropping the token silently is the wrong-answer class. The hint points at the call form: `exec(["prog", ...], merge: true)`.
- The external door's signature grew a third parameter (`redirects`); the P3 table wires it to the broker's exec op.

### Judgment calls

- **`>/dev/null` == `(cmd).stderr`** is an assumption; only the stdout-side equivalence (`2>/dev/null` == `(cmd).stdout`) was stated.
- **`2>&1` keeps the record shape** (merge is an envelope field; the record stays `{exit_code, stdout, stderr}`); the `/dev/null` forms replace the record with a string.
- **list + string adds no separator newline** (streamText's as-is join).
- **Redirects on builtins/variables refuse** rather than being ignored or magically applied -- including the sugar `exec` builtin (use `exec([...], merge: true)`).
- **A pipeline argument's first element stays an expression** -- sugar can only follow the `|`, so `f(read_lines "f" | head 2)` still needs the bind-first nesting rule.
- **The chunk stayed under its 6000-char cap** by trimming: the auto-print trace explanation (the trace self-labels in output), the glob "any depth" tail, the paging sentence's verbosity, and similar. The new guidance is pinned in `sauce-top10.test.ts`.

### DESIGN.md sections this contradicts or extends (doc not edited)

- **2.2 Values** -- "no coercion table -- `+` ... anything else is a type error": contradicted (narrowly) by the string+list coercion.
- **2.8 Explicit non-features** -- "Numeric coercion table" row: extended by the same narrow coercion; "Shell metacharacters (`&&`, `||`, `>`, `<`)" row: contradicted for exactly the four allowlisted redirect tokens (still true for `&&`, `||`, and every file redirect).
- **2.3 Pipelines** -- extended: the four seam conversions are unchanged, but a stage's stream may now arrive as the call's first argument, and a pipeline may live inside a call's argument list (`call ::= IDENT "(" callArg ")"` with `callArg ::= expr ("|" term)*`).
- **2.6 rule 7** -- "Merged stream is explicit: `exec ["bun","test"], merge: true`": extended -- `2>&1` is now a sugar spelling of the same envelope field.
- **2.6 rule 4** -- unquoted commas are syntax: extended -- inside a call's argument list the comma terminates a sugar stage's word list (it already "terminated the argument" in spirit; now the stage parse respects it).

## Loading and wiring

Opt-in via `extensionPaths` (the `@experimental` tier). `create()` registers the `sauce` tool (`HOOKS.TOOLS_REGISTER`), the wire shadow handler (`HOOKS.PROVIDER_REQUEST`, see Shadow below) and the system-prompt chunk (`HOOKS.SYSTEM_PROMPT_BUILD`, constant-size, no per-agent state). The tool's inner-op rules resolve the way the user-gate resolves them at boot (the same `resolveAccessRules` utility, the same inputs); a run has no prompt surface, so an ask verdict fails closed. Run journals land under `<data-dir>/sauce/<runId>/run.jsonl`.

## Shadow

While sauce is loaded, the settled set {`bash`, `head`, `tail`, `grep`, `find`} comes off the MODEL WIRE: one `HOOKS.PROVIDER_REQUEST` handler (`src/experimental/sauce/shadow.ts`) subtracts exactly those five names from the request's tool defs -- pure subtraction (`out = defs.filter(...)`, so `out` is a subset of `in` by construction), running after the agent's policy chain (registry -> filterByMetadata -> whitelist -> blacklist -> shadow -> wire). The five are the verified registered names, not assumed strings: `bash` (bash-tool's `TOOL_NAME`), `grep`/`find` (core-tools' `TOOL_NAME`s), `head`/`tail` (codemode's files-tools).

**Exemptions.** The keep-direct table (the conversation-contract + file-mutation list codemode's shadow uses; mirrored locally in sauce and drift-pinned against `src/experimental/codemode/catalog.ts` by `tests/experimental/sauce-shadow.test.ts`) and registry-`pinned` tools survive. The pinned exemption covers the hook leg only -- a def already dropped upstream by filterByMetadata never reaches the handler.

**Enablement.** The handler is registered iff the sauce extension is loaded (the `@experimental` tier gate; there is no per-agent knob yet), so it is active for every agent of a loaded session and is INDEPENDENT of `codeMode.enabled` -- "sauce on, codemode off" still shadows. This intentionally diverges from DESIGN.md section 8's migration kill-switch sentence ("`codemode: { enabled: false }` flips sauce's surface (including shadow) off"), which is stale pending the P5 config migration; DESIGN.md is outside the repo and is not edited -- the divergence is recorded in `shadow.ts`'s header comment.

Codemode is deprecated in favor of sauce: while sauce is enabled, codemode is hard-off for every agent in every configuration -- `src/experimental/codemode/enablement.ts` gates on sauce being loaded (the `sauce` tool in the registry) and `sauce.enabled` not false, ABOVE codemode's profile bool and `codeMode.enabled`; no override re-enables both, because codemode's full-tilt shadow would subtract sauce's tools off the wire. With sauce not enabled, codemode's chain applies unchanged.

**Wire-only doctrine.** A shadowed door is gone from the model wire only. Host-side reachability is untouched: sauce's builtins call the existing tool implementations directly (the broker constructs the core read/grep/find/overwrite tools at their shipped postures), and codemode scripts keep their own pre-shadow view. A shadowed direct call bounces as "not available" (dispatch availability inherits the request's adopted names, post-shadow).

**P5 expansion (not started).** `read`, `fetch`, `web_search`, `agent_browser`, `show_me` and MCP/extension tools stay on the wire until the `tool` op + the deferred `http`/`append`/`exists`/`size` builtins land; the prompt-chunk shadow inventory is also P5's surface.

## Known limits (P3 state)

- The grep list fan-out (`grep("PAT", lines(glob("DIR/**/*.ts")))`) needs a ROOTED glob pattern: the find tool's results are relative to its search path, so a pattern that omits the directory resolves the fan-out's paths against the wrong base.
- An empty glob result is the find tool's "No files found" message, not an empty list; feeding it to `lines` + the grep fan-out produces a confusing file-not-found error.
- `sleep` clamps its wait to the wall deadline; a sleep-only program ends at the deadline instead of hanging.
- `SauceParseError`/`SauceError` are not in `EXPECTED_ERROR_TYPES` (`src/core/error.ts`) -- a core-repo change flagged since P0, still open.
- `program_not_found` covers a PLAIN spawn only. Under a fence (bwrap/seatbelt) a program missing inside the jail surfaces as the fence's own exit status, so it still reads as a non-zero exit rather than `program_not_found`.
- The assembled result's elision marker says "full bytes: <journalPath>", but past the output budget the journal no longer holds the full bytes (see the journal output cap above), so that sentence over-promises. Either raise the journal cap to something honest (the exec plane's 1,000,000 chars is the obvious candidate) or reword the marker.
- The broker constructs the core read tool at the SHIPPED default page (500 lines, `DEFAULT_READ_LIMIT`); the live `coreTools.readToolLimit` config knob moves the standalone core tool's page but not sauce's. Paging around the page is `limit`/`offset` (see Test-flight-2 above), not config.
- The shadow's settled-set slice ships (Shadow above); its P5 expansion (read/fetch/web_search/agent_browser/show_me/MCP), the prompt-chunk shadow inventory, and the `tool` op + discovery builtins are not started.
- External commands are NOT pipeline stages (test-flight-3 defect 1): a stage after `|` that cannot consume the carried stream refuses rather than running detached. This holds because external commands have no stdin plumbing -- the exec plane spawns argv-only. Feeding the carried stream to an external stage's stdin would make it a stage, but that is recorded as a recommendation (with a cost estimate in the flight-3 section), not built; until it is, `prog a | prog b` is a refusal, not a pipe.
- sauce's `find` is the mediated core FindTool (pattern, path, `depth:`), not GNU find; GNU find flags belong to `exec(["find", ...])`. The wire `find` tool's schema does not advertise `depth` (sauce reaches `execute()` directly), so a wire-only caller cannot pass it -- a deliberate scope cut, recorded in the flight-3 section.
- The glob recursion hint fires on an EMPTY result whose pattern carries no `**` and no depth. A NON-empty but shallow result (the flight's `glob "*.ts" "src"` returning the top level) gets no hint -- the hint is a recovery aid for the empty case, not a shape-correctness checker.
- Redirect recognition is at the sugar word and at a term-start `>`/`<`: the four allowlisted tokens (`2>&1`, `2>/dev/null`, `>/dev/null`, `1>/dev/null`) are operators on the external-program door; every other redirect shape refuses (the hint names the allowed set), and a redirect shape that lexes as an EXPRESSION (e.g. a stray `&>1` after a number) still refuses, but with the generic expression error rather than the redirect hint -- same doctrine (file redirection is out of scope), only the message differs. Redirects on builtin or variable heads refuse (there is no stream to redirect); the sugar `exec` builtin takes no redirect tokens either -- `exec([...], merge: true)` is its merged-stream form.