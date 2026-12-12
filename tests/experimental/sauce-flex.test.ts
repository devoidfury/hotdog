// sauce-flex: the leniency package -- wherever the meaning parses, both
// forms work (relaxing the old "two forms exist and they are NOT
// interchangeable" rule). The four changes, each pinned here end to end:
//   1. stage call forms -- a stage invoked WITHOUT a carried stream takes the
//      stream as its first argument when the arity parses: tail(xs, 2),
//      sort(xs), slice(xs, "1..3") or slice(xs, 1, 3). A call that does not
//      parse cleanly (tail("80"), sub("a", "b"), find_line("pat")) refuses
//      with the corrected hint teaching BOTH forms;
//   2. pipelines as call arguments -- f(x | stage args...) parses: inside a
//      call's argument list, '|' starts a pipeline running to the next ','
//      or ')' at that depth;
//   3. + coercion -- string + list and list + string concatenate when every
//      element is a string or record (to_text's own conversion, elements
//      joined with \n); anything else stays a clean type_error;
//   4. sugar redirections -- the allowlist, exactly: `2>&1` (merge: true on
//      the exec envelope), `2>/dev/null` (the value is the stdout string),
//      `>/dev/null` / `1>/dev/null` (the value is the stderr string). Every
//      other redirect shape refuses; quoted redirects are data; the
//      exec([...]) list form never parses redirects.

import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules } from "@utils/approvals/rules.ts";
import { parse } from "@experimental/sauce/parser.ts";
import { SauceParseError } from "@experimental/sauce/ast.ts";
import { run, type BuiltinDef, type RunResult } from "@experimental/sauce/evaluator.ts";
import { brokerCommands } from "@experimental/sauce/host/commands.ts";
import { runSauce } from "@experimental/sauce/index.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { SauceBytes } from "@experimental/sauce/value.ts";

// ── harnesses ───────────────────────────────────────────────────────────────

// The REAL stage definitions (head/tail/slice + the whole pure stdlib) over
// an inert broker: the mediated ops would fail if called, and none of the
// unit tests below call one.
const CMDS: Record<string, BuiltinDef> = brokerCommands({} as never);
CMDS.mklines = { call: () => ["a", "b", "c", "d", "e"] as SauceValue[] };
CMDS.mktext = { call: () => "one\ntwo\nthree\n" };
CMDS.mkoo = { call: () => "ooo\nbar\n" };
CMDS.mkrev = { call: () => ["c", "a", "b"] as SauceValue[] };
CMDS.mkdup = { call: () => ["a", "a", "b"] as SauceValue[] };
CMDS.mkpad = { call: () => ["  x  ", " y "] as SauceValue[] };
CMDS.mkmixed = { call: () => [1, "a"] as SauceValue[] };
CMDS.mkrecs = { call: () => [new Map<string, SauceValue>([["a", 1]])] as SauceValue[] };
CMDS.mkrecStdout = { call: () => new Map<string, SauceValue>([["stdout", "p\nq\n"]]) };
CMDS.mkrecPlain = { call: () => new Map<string, SauceValue>([["a", 1]]) };
CMDS.mkbytesStub = { call: () => new SauceBytes(new Uint8Array()) };

function R(src: string): RunResult {
  return run(parse(src), { commands: CMDS });
}

/** Records for assertion: Map -> plain object (insertion order kept). */
function plain(v: SauceValue): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [k, plain(val)]));
  if (Array.isArray(v)) return v.map(plain);
  return v;
}

type Rec = Record<string, unknown>;

function stmt(src: string, i = 0): Rec {
  const s = parse(src).statements[i];
  if (!s) throw new Error(`expected a statement at index ${i} in: ${JSON.stringify(src)}`);
  return s as unknown as Rec;
}

function firstTerm(src: string, i = 0): Rec {
  const s = stmt(src, i);
  const terms = s.terms as unknown[] | undefined;
  if (!terms) return s;
  return terms[0] as Rec;
}

function expectParseError(src: string, match?: RegExp): SauceParseError {
  try {
    parse(src);
  } catch (e) {
    expect(e).toBeInstanceOf(SauceParseError);
    if (match) {
      const err = e as SauceParseError;
      expect(`${err.message} ${err.info.hint ?? ""}`).toMatch(match);
    }
    return e as SauceParseError;
  }
  throw new Error(`expected a SauceParseError for: ${JSON.stringify(src)}`);
}

// ── 1. stage call forms ─────────────────────────────────────────────────────

describe("stage call forms: the stream can be the first argument", () => {
  it("a stream-taking stage runs with the stream as its first argument", () => {
    // head/tail: one parameter after the stream.
    expect(plain(R(`xs = mklines()\ntail(xs, 2)`).value)).toEqual(["d", "e"]);
    expect(plain(R(`xs = mklines()\nhead(xs, 2)`).value)).toEqual(["a", "b"]);
    // slice: "a..b" (one param) or two ints (two params).
    expect(plain(R(`xs = mklines()\nslice(xs, "2..3")`).value)).toEqual(["b", "c"]);
    expect(plain(R(`xs = mklines()\nslice(xs, 2, 3)`).value)).toEqual(["b", "c"]);
    // fields: two parameters after the stream.
    expect(plain(R(`xs = mklines()\nfields(xs, ",", 1)`).value)).toEqual(["a", "b", "c", "d", "e"]);
    // sub/suball: two parameters after the stream (text converts to lines).
    expect(plain(R(`sub(mkoo(), "o", "0")`).value)).toEqual(["0oo", "bar"]);
    expect(plain(R(`suball(mkoo(), "o", "0")`).value)).toEqual(["000", "bar"]);
    // find_line: one parameter after the stream.
    expect(plain(R(`xs = mklines()\nfind_line(xs, "c")`).value)).toBe(3);
  });

  it("zero-parameter stages run with just the stream", () => {
    expect(plain(R(`xs = mkrev()\nsort(xs)`).value)).toEqual(["a", "b", "c"]);
    expect(plain(R(`xs = mkdup()\nuniq(xs)`).value)).toEqual(["a", "b"]);
    expect(plain(R(`xs = mkpad()\ntrim(xs)`).value)).toEqual(["x", "y"]);
    expect(plain(R(`xs = mkdup()\ncount_by(xs)`).value)).toEqual([
      { value: "a", count: 2 },
      { value: "b", count: 1 },
    ]);
  });

  it("the call form accepts the same seam conversions the pipeline does", () => {
    // text -> lines at the seam (mktext is text; the stages read lines).
    expect(plain(R(`head(mktext(), 1)`).value)).toEqual(["one"]);
    // A scalar record with a string stdout field carries its stdout (2.6.7),
    // in the call form too.
    expect(plain(R(`y = tail(mkrecStdout(), 1)\ny`).value)).toEqual(["q"]);
  });

  it("the pipeline form is unchanged", () => {
    expect(plain(R(`xs = mklines()\nxs | tail 2`).value)).toEqual(["d", "e"]);
    expect(plain(R(`xs = mkrev()\nxs | sort`).value)).toEqual(["a", "b", "c"]);
    expect(plain(R(`xs = mklines()\ny = (xs | head 2)\ny`).value)).toEqual(["a", "b"]);
    // to_text stays dual-form: call and stage.
    expect(plain(R(`xs = mklines()\nto_text(xs)`).value)).toBe("a\nb\nc\nd\ne");
    expect(plain(R(`xs = mklines()\nxs | head 2 | to_text`).value)).toBe("a\nb");
  });

  it("the misparse guards stay errors, with the corrected hint", () => {
    // sub needs a stream + 2 args; tail needs a stream + 1; find_line the
    // same. Each of these is a misparse (the stream is missing), never a
    // silent run over the first argument as data.
    for (const src of [`sub("a", "b")`, `tail("80")`, `find_line("pat")`]) {
      const res = R(src);
      expect(res.ok, src).toBe(false);
      expect(res.error?.kind, src).toBe("type_error");
      // The corrected hint teaches BOTH forms -- the old hint ("call it
      // without '|' as the first stage") described the failing program.
      const hint = String(res.error?.hint);
      expect(hint, src).toContain("pipe a value into this stage");
      expect(hint, src).toContain("first argument");
    }
  });

  it("a non-stream first argument refuses the same way", () => {
    // 42 is not a stream shape; a record without stdout is not either.
    for (const src of [`tail(42)`, `y = tail(mkrecPlain(), 1)\ny`]) {
      const res = R(src);
      expect(res.ok, src).toBe(false);
      expect(res.error?.kind, src).toBe("type_error");
      expect(String(res.error?.hint), src).toContain("first argument");
    }
  });

  it("a stage with the wrong arity for its declared params refuses", () => {
    // tail takes one param: tail(xs) has none, tail(xs, 1, 2) has two.
    for (const src of [`xs = mklines()\ntail(xs)`, `xs = mklines()\ntail(xs, 1, 2)`]) {
      const res = R(src);
      expect(res.ok, src).toBe(false);
      expect(res.error?.kind, src).toBe("type_error");
    }
  });
});

// ── 2. pipelines as call arguments ──────────────────────────────────────────

describe("pipelines as call arguments", () => {
  it("f(x | stage args...) evaluates the pipeline and passes its value on", () => {
    expect(plain(R(`xs = mklines()\nto_text(xs | tail 2)`).value)).toBe("d\ne");
    expect(plain(R(`xs = mklines()\njoin(",", xs | head 3)`).value)).toBe("a,b,c");
    // Multiple stages inside one argument.
    expect(plain(R(`xs = mklines()\nlen(xs | head 3 | sort)`).value)).toBe(3);
    // The two features compose: a pipeline argument feeding a stage call.
    expect(plain(R(`xs = mklines()\ntail(xs | head 3, 1)`).value)).toEqual(["c"]);
  });

  it("the argument boundary is ',' or ')' at that depth", () => {
    // A sugar stage's word list ends at the comma; the next argument follows.
    // (The argument's FIRST element is an expression -- sugar stages come
    // after the '|', the same boundary as every pipeline.)
    const call = firstTerm(`join(",", mklines() | head 2)`);
    expect(call.kind).toBe("call");
    const args = call.args as Rec[];
    expect(args).toHaveLength(2);
    expect(args[1]!.kind).toBe("group");
    // Parse level: the comma splits arguments, '|' builds the pipeline, and
    // the sugar stage's word list ends at the comma.
    const tree = firstTerm(`f(x | c d, e)`);
    expect(tree.kind).toBe("call");
    const targs = tree.args as Rec[];
    expect(targs).toHaveLength(2);
    const group = targs[0]!;
    expect(group.kind).toBe("group");
    const gterms = (group.pipeline as Rec).terms as Rec[];
    expect(gterms).toHaveLength(2);
    expect(gterms[0]).toMatchObject({ kind: "var", name: "x" });
    expect(gterms[1]).toMatchObject({ kind: "cmdcall", argv: ["c", "d"] });
    expect(targs[1]).toMatchObject({ kind: "var", name: "e" });
  });

  it("the existing parenthesized-pipeline positions keep working", () => {
    // A group as a statement's term, as a pipeline stage, and as a binding
    // RHS -- all pre-existing, all unchanged.
    expect(plain(R(`xs = mklines()\n(xs | tail 2)`).value)).toEqual(["d", "e"]);
    expect(plain(R(`xs = mklines()\ny = (xs | tail 2)\ny`).value)).toEqual(["d", "e"]);
  });

  it("a pipeline that does not close still refuses", () => {
    expectParseError(`xs = mklines()\nto_text(xs |)`);
    expectParseError(`to_text(| xs)`);
  });
});

// ── 3. + coercion for lists ─────────────────────────────────────────────────

describe("+ coercion for lists", () => {
  it("string + list concatenates through to_text's own conversion", () => {
    expect(plain(R(`xs = mklines()\ny = "x" + xs\ny`).value)).toBe("xa\nb\nc\nd\ne");
    // streamText joins elements with \n and adds no trailing one, so the
    // list side concatenates as-is: "...d\ne" + "x" = "...d\nex".
    expect(plain(R(`xs = mklines()\ny = xs + "x"\ny`).value)).toBe("a\nb\nc\nd\nex");
    // Records stringify (the to_text stage's records rule).
    expect(plain(R(`y = mkrecs() + "x"\ny`).value)).toBe('{"a":1}x');
    // The empty list is the empty text.
    expect(plain(R(`y = "x" + []\ny`).value)).toBe("x");
  });

  it("a non-conforming element is a clean type_error (streamText's own)", () => {
    const res = R(`y = "x" + mkmixed()\ny`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("type_error");
    // streamText's own error, with "+" as the named joiner.
    expect(String(res.error?.message)).toContain("joins a stream of text or records");
    expect(String(res.error?.hint)).toBeTruthy();
  });

  it("number + list, list + list, bytes + string and friends still refuse", () => {
    for (const src of [
      `xs = mklines()\ny = 1 + xs\ny`,
      `xs = mklines()\ny = xs + xs\ny`,
      `y = 1 + "a"`,
      `y = mkbytesStub() + "a"`,
    ]) {
      const res = R(src);
      expect(res.ok, src).toBe(false);
      expect(res.error?.kind, src).toBe("type_error");
    }
  });

  it("the refusal no longer claims there is no coercion table", () => {
    // The old hint's claim is false now; the error states the narrow rule.
    const res = R(`y = 1 + "a"`);
    expect(String(res.error?.hint)).not.toContain("no coercion table");
  });
});

// ── 4. redirections (the four-token allowlist) ──────────────────────────────

describe("sugar redirections: the parse side", () => {
  it("the allowlisted tokens are recognized and never reach argv", () => {
    const a = firstTerm(`bun run test 2>&1`);
    expect(a.kind).toBe("cmdcall");
    expect(a.argv).toEqual(["bun", "run", "test"]);
    expect(a.redirects).toEqual(["2>&1"]);

    const b = firstTerm(`sh -c "echo hi" 2>/dev/null`);
    expect(b.argv).toEqual(["sh", "-c", "echo hi"]);
    expect(b.redirects).toEqual(["2>/dev/null"]);

    expect(firstTerm(`cmd >/dev/null`).redirects).toEqual([">/dev/null"]);
    expect(firstTerm(`cmd 1>/dev/null`).redirects).toEqual(["1>/dev/null"]);
    // Several tokens in one command are all collected.
    expect(firstTerm(`cmd 2>&1 2>/dev/null`).redirects).toEqual(["2>&1", "2>/dev/null"]);
    // No redirects: the field is absent (the AST shape stays minimal).
    expect(firstTerm(`git status --short`).redirects).toBeUndefined();
  });

  it("a QUOTED redirect token is data, never an operator", () => {
    const a = firstTerm(`echo "2>&1"`);
    expect(a.argv).toEqual(["echo", "2>&1"]);
    expect(a.redirects).toBeUndefined();
    expect(firstTerm(`echo '>/dev/null'`).argv).toEqual(["echo", ">/dev/null"]);
  });

  it("any other redirect shape refuses, naming the allowed set", () => {
    for (const src of [
      `cat f >out.txt`,
      `cat f >>out.txt`,
      `cat f <in.txt`,
      `cat f &>out.txt`,
      `cat f 2>err.txt`,
      `cat f >&2`,
      `cat f 1>&2`,
      `cat f 2>&-`,
      `cat f > /dev/stdout`,
    ]) {
      expectParseError(src, /redirection/i);
    }
    // The refusal names the allowed set and says file redirection is out of scope.
    const err = expectParseError(`cat f >out.txt`);
    const text = `${err.message} ${err.info.hint ?? ""}`;
    expect(text).toContain("2>&1");
    expect(text).toContain("2>/dev/null");
    expect(text.toLowerCase()).toContain("out of scope");
  });

  it("the exec([...]) list form carries no redirect parsing (argv is data)", () => {
    // The list form's elements are strings; nothing is parsed as a redirect.
    const call = firstTerm(`exec(["sh", "-c", "echo hi"], merge: true)`);
    expect(call.kind).toBe("call");
    expect((call.kwargs as Rec[])[0]).toMatchObject({ name: "merge" });
  });
});

describe("sugar redirections: the end-to-end side", () => {
  // The harness: a real broker over a temp workspace, fence off, all allowed
  // (the sauce-families pattern). `sh -c` writes a known stdout AND stderr.
  let runSeq = 0;
  async function sauce(source: string) {
    const ws = new Workspace(mkdtempSync(join(tmpdir(), "sauce-flex-")));
    return runSauce(source, {
      workspace: ws,
      rules: compileApprovalRules({ default: "allow" }),
      runDir: join(ws.root, `.run-${(runSeq += 1)}`),
      broker: { fenceBinary: null },
    });
  }

  /** The output block's exact bytes: the digest carries the command text
   *  (the program's own words), so assertions on the VALUE must read the
   *  block, not the whole assembled result. */
  function outputBlock(result: string): string {
    const header = "==> text 1/1 <==\n";
    const start = result.indexOf(header);
    if (start < 0) throw new Error(`no output block in the result:\n${result}`);
    const rest = result.slice(start + header.length);
    const end = rest.indexOf("\nTool calls (host-recorded):");
    if (end < 0) throw new Error(`no digest header in the result:\n${result}`);
    return rest.slice(0, end);
  }

  it("2>&1 merges stderr into stdout (the record's stdout carries both)", async () => {
    const r = await sauce(`r = sh -c "echo out; echo err >&2" 2>&1\nr.stdout`);
    expect(r.ok).toBe(true);
    const block = outputBlock(r.result);
    expect(block).toContain("out");
    expect(block).toContain("err");
  });

  it("2>&1 keeps the record shape: stderr field is empty after the merge", async () => {
    // The record shape: exit_code as usual, stdout carrying the
    // merged text, stderr field "". (Asserted via == "" so the program's
    // value is non-empty -- an empty value would render as the auto-print
    // trace instead.)
    const r = await sauce(`r = sh -c "echo out; echo err >&2" 2>&1\nr.stderr == ""`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe("true");
  });

  it("2>/dev/null: the command's value IS its stdout string", async () => {
    const r = await sauce(`sh -c "echo out; echo err >&2" 2>/dev/null`);
    expect(r.ok).toBe(true);
    // The value is the stdout string -- not the record.
    expect(outputBlock(r.result)).toBe("out\n");
  });

  it(">/dev/null and 1>/dev/null: the value is the stderr string (the symmetric reading)", async () => {
    const a = await sauce(`sh -c "echo out; echo err >&2" >/dev/null`);
    expect(a.ok).toBe(true);
    expect(outputBlock(a.result)).toBe("err\n");
    const b = await sauce(`sh -c "echo out; echo err >&2" 1>/dev/null`);
    expect(b.ok).toBe(true);
    expect(outputBlock(b.result)).toBe("err\n");
  });

  it("a non-allowlisted redirect refuses end to end", async () => {
    const r = await sauce(`sh -c "echo hi" >out.txt`);
    expect(r.ok).toBe(false);
    expect(`${r.error ?? ""} ${r.hint ?? ""}`).toMatch(/redirection/i);
  });

  it("a quoted redirect token reaches the program as data", async () => {
    const r = await sauce(`echo "2>&1"`);
    expect(r.ok).toBe(true);
    // echo received "2>&1" as its argv and printed it: the record's stdout.
    expect(r.result).toContain("2>&1");
  });

  it("a redirect on a builtin or a variable head refuses (nothing to redirect)", () => {
    // head is a builtin: it has no stdout/stderr to redirect.
    const a = R(`head 2 2>&1`);
    expect(a.ok).toBe(false);
    expect(a.error?.kind).toBe("type_error");
    expect(String(a.error?.hint)).toContain("exec");
    // A variable head is not a program either.
    const b = R(`x = 7\nx 2>&1`);
    expect(b.ok).toBe(false);
    expect(b.error?.kind).toBe("type_error");
  });
});

// ── the acceptance shape ─────────────────────────────────────────────────────

describe("acceptance shape: exit-code line plus merged output tail", () => {
  /** The output block's exact bytes (the digest carries the command text). */
  function outputBlock(result: string): string {
    const header = "==> text 1/1 <==\n";
    const start = result.indexOf(header);
    if (start < 0) throw new Error(`no output block in the result:\n${result}`);
    const rest = result.slice(start + header.length);
    const end = rest.indexOf("\nTool calls (host-recorded):");
    if (end < 0) throw new Error(`no digest header in the result:\n${result}`);
    return rest.slice(0, end);
  }

  async function accRun(source: string, runDirName: string) {
    const ws = new Workspace(mkdtempSync(join(tmpdir(), "sauce-flex-acc-")));
    return runSauce(source, {
      workspace: ws,
      rules: compileApprovalRules({ default: "allow" }),
      runDir: join(ws.root, runDirName),
      broker: { fenceBinary: null },
    });
  }

  it("cd + exec(merge: true) + str(exit_code) + tail(stdout, N) is one string", async () => {
    // The acceptance program shape, with a fast stand-in for `bun run test`
    // (the top-10 suites' substitution doctrine -- running the suite inside
    // the suite would be circular): exec with merge, then the tail CALL form
    // and the + coercion, composed in one expression.
    const r = await accRun(
      `cd "."; r = exec(["sh", "-c", "echo out; echo err >&2"], merge: true); str(r.exit_code) + "\\n" + tail(r.stdout, 80)`,
      ".run-acc",
    );
    expect(r.ok).toBe(true);
    // One string: "0", then the merged lines (merge appends stderr after
    // stdout with a newline; the lines conversion drops the trailing one).
    const block = outputBlock(r.result);
    expect(block).toBe("0\nout\n\nerr");
    // The value is a STRING, not a record or list: no JSON brackets.
    expect(block).not.toContain("[");
    expect(block).not.toContain("exit_code");
  });

  it("the same shape with the sugar 2>&1 redirect", async () => {
    const r = await accRun(
      `cd "."; r = sh -c "echo out; echo err >&2" 2>&1; str(r.exit_code) + "\\n" + tail(r.stdout, 80)`,
      ".run-acc2",
    );
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe("0\nout\n\nerr");
  });
});