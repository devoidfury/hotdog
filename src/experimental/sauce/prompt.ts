// sauce P3: the system-prompt chunk (DESIGN 7.2, learning channel 1).
//
// The ergonomics bar (7.1): a model that has never seen sauce must write
// correct sugar for the top-10 mined families FROM THIS CHUNK ALONE. The
// chunk carries the grammar card (2.1-2.6 compressed), the sugar rule, the
// frozen vocabulary, the argument-discipline and nesting rules (no flags,
// grep kwargs, read paging, bind-then-nest), the top-10 pattern examples
// (6.3, canonical forms per P0's normalization), and the door guidance. It
// is constant-size: no fleet inventory, no per-agent state (the shadow
// inventory is P5's surface).
//
// H3 (chunk honesty): every sauce example in the chunk is a real program.
// They live in SAUCE_CHUNK_EXAMPLES so the test suite can PARSE and EVALUATE
// each one -- an illustration that does not run teaches the wrong thing, and
// only running them catches it. Placeholders survive only inside quoted
// words (they are data there: "FILE", "DIR", "PAT").
//
// Shell-token audit (test-flight-3 defect 6): the top-pattern table's bash
// column is DELIBERATELY NOT RENDERED. A model reading the chunk as its sole
// door could copy a bash line (`2>&1`, `&&`, flagged pipes) as if it were
// sauce; the rendered chunk carries shell syntax only where it names what
// sauce does NOT have (prose), never as something to copy. The audit test
// scans the built chunk for teachable shell syntax.
//
// Door guidance note: the settled-set shadow (shadow.ts) takes bash/head/
// tail/grep/find off the wire while sauce is loaded; the chunk still does
// NOT name the shadowed set (the inventory is P5's surface). It points at
// exec as the program door and says so plainly.

/** Mid priority, the same band codemode occupies (after delegation, before
 *  project-context): sauce is a program door, not project context. */
export const SAUCE_CHUNK_PRIORITY = 260;

export const SAUCE_CHUNK_NAME = "sauce";

/** The top-10 mined families (6.3) in their canonical sauce form (P0's
 *  normalization: `exec [...]` -> exec([...]), no unquoted parens after
 *  sugar words). The mined pairs' BASH side is not rendered -- see the
 *  shell-token audit note above. */
const TOP_PATTERNS: readonly string[] = [
  'grep "PAT" "DIR" | head 20',
  'grep("PAT", lines(glob("DIR/**/*.ts"))) | head 20',
  'read_lines "FILE" | slice 2..3',
  'cd "DIR"; git status --short',
  'cd "DIR"; bun run test | tail 6',
  'read "FILE"',
  'read_lines "FILE" | head 20',
  'list_dir "DIR"',
  'exec(["git", "add", "FILE"])',
  'cd "DIR"; bun x tsc --noEmit | head 20',
  'exec(["ssh", "-i", "KEY", "user@host", "CMD"])',
];

/** The chunk's sauce examples: the ones the prose teaches, then the
 *  top-pattern translations. Exported for the suite that runs every one of
 *  them through the evaluator (H3). */
export const SAUCE_CHUNK_EXAMPLES: readonly string[] = [
  'read_lines "f" | head 20',
  "total = 0; for i in 1..5 { total = total + i }",
  'r = exec(["git", "status", "--short"]); str("exit " + str(r.exit_code))',
  // Ruling A: a quoted string on a binding's RHS is a string value.
  's = "a" + "b"',
  // The test-flight-2 guidance forms: each one the chunk's prose teaches is
  // itself an executed example (the two REFUSAL forms the chunk names --
  // `len(read_lines "f")` and `read_lines "f" | len` -- are pinned to refuse
  // by the suite instead; an example that must fail is not an example).
  'a = read "f"; b = read "g"; join(",", [a, b])',
  'grep("PAT", "DIR", ignore_case: true)',
  'read("f", limit: 500, offset: 1000)',
  'lines = read_lines "f"; len(lines)',
  ...TOP_PATTERNS,
];

export function buildSauceChunk(): string {
  const patterns = TOP_PATTERNS.map((sauce) => `  ${sauce}`).join("\n");
  return [
    "## sauce",
    "sauce is the shell language: one `sauce` tool call runs one sauce program, and its operations ride the host's gates, caps and journal. Programs are parsed to an AST and interpreted -- no JavaScript is ever evaluated from your text, so there is no shell string, no word splitting, no globbing, no `$VAR` expansion, no `&&`, no redirects.",
    "",
    "Program shape: statements separated by newlines or `;`; `#` starts a comment. Pipelines move VALUES, not byte soup: `read_lines \"f\" | head 20`. A pipeline stage is a builtin that declares a stage form; external commands are not stages (argv in, record out -- no stdin); sequence external work with `;` or bind the record. Values: null, bool, number, string, bytes, list, record. Only `false` and `null` are falsy. Control flow: `if`/`elif`/`else`, `for x in <list> { }`, `while`, `break`, `continue`, `fn name(a) { }`, `try { } catch e { }`, `return`.",
    "",
    "Variables: `n = 42` binds, and a bound name reads back as an expression -- `n`, `n + 1`, `r.exit_code` -- so an accumulator is what it looks like: `total = 0; for i in 1..5 { total = total + i }`. A pipeline ends in a VALUE, and a program ends in its LAST statement's value -- earlier statements run and their values are discarded, and the digest shows they ran. A program that ends with NOTHING (a loop, a bare `cd`, an untaken `if`) comes back as a trace instead of an empty result: `+ <statement>` then `= <value>` for each top-level statement. To see several results, make several calls or end with a join: `a = read \"f\"; b = read \"g\"; join(\",\", [a, b])`. `to_text` turns a stream into text (`read_lines \"f\" | head 20 | to_text`).",
    "",
    "Sugar (the dominant form): a statement whose first word is not a keyword is a command call -- each word is exactly one argument, quotes stripped, no expansion of any kind. `git status --short` runs git with argv [\"git\", \"status\", \"--short\"]. A word that names a builtin (`read`, `grep`, `head`, ...) is that builtin; any other word runs the external program (PATH-resolved, argv only, no shell). A bound name shadows a program of the same name -- a variable read is an expression, so reaching the program takes `exec`. Bracket characters inside a sugar word must be quoted. Quoting: `'...'` is fully literal; `\"...\"` allows `\\n \\t \\\\ \\\" \\uXXXX`; `\"\"\"...\"\"\"` is a multi-line block. The boundary: a quoted string in expression position -- a binding's RHS, a `+` operand, a group -- is a string value: `s = \"hello\"` binds hello, `s = \"a\" + \"b\"` is \"ab\"; a statement starting with a quoted string is still a command call. There is no interpolation -- concatenation is explicit, and only `str()` makes a value into text: `r = exec([\"git\", \"status\", \"--short\"]); str(\"exit \" + str(r.exit_code))`. sauce has no shell redirection of any kind -- no `>`, `>>`, `<`, `2>&1`, no redirect shape: merging streams means reading the exec record's `stderr` field (`merge: true` folds it into stdout), capturing means binding the record (`r.stdout` / `r.stderr`), and writing files means the `write` builtin.",
    "",
    "Vocabulary (frozen -- nothing can be added at runtime):",
    "  files:   read \"f\" | read_lines \"f\" | write \"f\" \"text\" | list_dir \"d\" | glob \"pat\" \"dir\" | grep \"pat\" \"dir\" | find \"pat\" \"dir\"",
    "  lines:   head N | tail N | slice A..B | fields \" \" 1 | sort | uniq | count_by | trim | sub \"old\" \"new\" | suball \"old\" \"new\" | find_line \"pat\"",
    "  data:    lines \"text\" | count list | split \"text\" \",\" | join \",\" list | field \"s\" \" \" 1 | json \"text\" | len v | keys rec | has rec \"k\" | range 1 10 | str v | to_text v | to_bytes v",
    "  process: exec([\"prog\", \"arg\", ...]) | sleep 5",
    "  cd \"dir\" moves the working directory; relative paths and execs follow it; cd persists per session across calls.",
    "",
    "Argument discipline: builtins take positional arguments only -- there are no flags and no options; `grep -n PAT FILE` refuses (the surplus is the flag, and builtins have no flags to take). `grep` takes pattern and path, plus optional keywords: `grep(\"PAT\", \"DIR\", ignore_case: true)` (also `max_results: N`, `context: N`, `type: \"ts\"`). Reads page at the host limit: `read`/`read_lines` return at most 500 lines by default, and a truncated default page carries a `--- [truncated: ...] ---` marker -- that is page 1, not the whole file; `limit` and `offset` page it: `read(\"f\", limit: 500, offset: 1000)` returns at most 500 lines starting at line 1001. glob patterns are not shell globs: `*` does not cross `/`, so `glob \"src/*.ts\"` stays one level under src -- recursion needs `**` (`glob \"src/**/*.ts\"`) or `depth: N`; a pattern without `/` matches file names at any depth. find is the mediated find -- `find(\"pat\", \"dir\", depth: N)` -- not GNU find; GNU find flags go through `exec([\"find\", ...])`.",
    "",
    "Nesting: a builtin call's argument list does not accept a sugar word carrying a quoted string -- `len(read_lines \"f\")` does not parse; bind first, then nest: `lines = read_lines \"f\"; len(lines)`. A pipe feeds declared stages, not calls -- `read_lines \"f\" | len` refuses, use the bound form.",
    "",
    "Top patterns (sauce; substitute your own names for the quoted ones):",
    patterns,
    "",
    "Doors: `exec` is the only program door -- argv only, never a shell string. A non-zero exit is a normal result: the record is { exit_code, stdout, stderr }, and stderr stays reachable (no `2>&1` folklore). File doors (read, read_lines, write, list_dir, glob, grep, cd) resolve inside the workspace and ride the approvals gate, the caps and the journal; every operation is one mediated step. Every error carries a `hint` -- read it: it names the rule or form that broke. Results come back as one assembled block (output, then the host-recorded digest of what ran).",
  ].join("\n");
}