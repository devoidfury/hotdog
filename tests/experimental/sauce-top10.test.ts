// sauce P3: the static dry-run made executable (DESIGN 7.1/7.2). For each
// of the top-10 mined families (6.3, 95.8% of the corpus), the canonical
// sauce expression the prompt chunk teaches is run end to end against a
// seeded workspace. The report's dry-run table records these expressions;
// a real-model dry-run is a follow-up, not this node's.
//
// Substitutions (recorded in the report): family 4 (bun run test) and
// family 9 (bun x tsc) stand in with fast programs -- the families' sauce
// structure (cd + external exec + pipeline) is what is pinned, and running
// the real suite/tsc inside the suite would be circular; family 10 (ssh)
// stands in with echo -- the argv fidelity (the remote command stays data,
// not parsed twice) is what is pinned. Families 3 and 8 run real git in an
// initialized repo.
//
// SHAPE TRUTH (H2): every row asserts the output block EXACTLY. A list
// result renders as JSON, and a JSON array contains its own substrings, so
// `toContain("line two")` passes on a wrong shape (a record, an error text,
// a truncated list) as readily as on the right one. The harness keeps the
// run dir OUTSIDE the workspace: a run's journal and fence scratch are host
// artifacts, and leaving them inside the tree under inspection is what made
// the git-status and list_dir rows non-deterministic.

import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules } from "@utils/approvals/rules.ts";
import { runSauce } from "@experimental/sauce/index.ts";
import { parse } from "@experimental/sauce/parser.ts";
import { SauceParseError } from "@experimental/sauce/ast.ts";
import { runAsync, type BuiltinDef } from "@experimental/sauce/evaluator.ts";
import { SauceError } from "@experimental/sauce/errors.ts";
import { pureCommands } from "@experimental/sauce/stdlib.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { buildSauceChunk, SAUCE_CHUNK_EXAMPLES, SAUCE_CHUNK_NAME, SAUCE_CHUNK_PRIORITY } from "@experimental/sauce/prompt.ts";

const RUN_ROOT = mkdtempSync(join(tmpdir(), "sauce-top10-runs-"));
let runSeq = 0;

async function sauce(ws: Workspace, source: string) {
  return runSauce(source, {
    workspace: ws,
    rules: compileApprovalRules({ default: "allow" }),
    runDir: join(RUN_ROOT, `run-${(runSeq += 1)}`),
    broker: { fenceBinary: null },
  });
}

function seededGit(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-top10-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "note.txt"),
    "line one\nline two\nline three\nline four\nline five\n",
  );
  writeFileSync(join(dir, "src/a.ts"), "export const alpha = 1;\n// resolveSafe lives here\n");
  // Both files match, so the grep rows pin match lines only: the core grep
  // tool's "no matches" advice is prose this suite has no business pinning.
  writeFileSync(join(dir, "src/b.ts"), "export const beta = 2;\n// resolveSafe is called there\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return new Workspace(dir);
}

/** The output block's exact bytes: everything between the host's block
 *  header and the digest header. Asserting on this (not on substrings of the
 *  whole assembled result, which carries a wall time) is the shape pin. */
function outputBlock(result: string): string {
  const header = "==> text 1/1 <==\n";
  const start = result.indexOf(header);
  if (start < 0) throw new Error(`no output block in the result:\n${result}`);
  const rest = result.slice(start + header.length);
  const end = rest.indexOf("\nTool calls (host-recorded):");
  if (end < 0) throw new Error(`no digest header in the result:\n${result}`);
  return rest.slice(0, end);
}

/** The 2.6.7 exec record. */
function execRecord(exitCode: number, stdout: string): SauceValue {
  return new Map<string, SauceValue>([
    ["exit_code", exitCode],
    ["stdout", stdout],
    ["stderr", ""],
  ]);
}

/** The chunk's examples run against STUBBED mediated ops (the placeholders
 *  are quoted, so they are data) and the REAL pure stdlib plus the real
 *  line stages -- enough to prove each example parses, types and composes. */
const CHUNK_STUBS: Record<string, BuiltinDef> = {
  ...pureCommands(),
  read: { call: () => "line one\nline two\nline three\n" },
  read_lines: { call: () => "line one\nline two\nline three\n" },
  grep: { call: () => "src/a.ts:2: hit\n" },
  glob: { call: () => "src/a.ts\nsrc/b.ts\n" },
  list_dir: { call: () => ["src/", "note.txt"] as SauceValue[] },
  cd: { call: () => null },
  write: { call: () => null },
  exec: { call: () => execRecord(0, "test-output\n") },
  head: {
    input: "lines",
    call: (args, _kw, ctx) => (ctx.stream as string[]).slice(0, Math.max(0, Number(args[0]))),
  },
  tail: {
    input: "lines",
    call: (args, _kw, ctx) => {
      const lines = ctx.stream as string[];
      const n = Number(args[0]);
      return n <= 0 ? [] : lines.slice(Math.max(0, lines.length - n));
    },
  },
  slice: {
    input: "lines",
    call: (args, _kw, ctx) => {
      const lines = ctx.stream as string[];
      const bounds = typeof args[0] === "string" && args[0].includes("..")
        ? (args[0] as string).split("..").map(Number)
        : [Number(args[0]), Number(args[1])];
      return lines.slice(Math.max(0, (bounds[0] ?? 1) - 1), bounds[1] ?? bounds[0] ?? 1);
    },
  },
};

describe("top-10 families (6.3) writable from the prompt chunk alone", () => {
  it("1: grep -rn PAT DIR --include=G | head N  (37.5%)", async () => {
    const ws = seededGit();
    const r = await sauce(ws, `grep("resolveSafe", lines(glob("src/**/*.ts"))) | head 20`);
    expect(r.ok).toBe(true);
    // A LINES stream through head: a JSON array of the matching lines.
    expect(outputBlock(r.result)).toBe(
      JSON.stringify([
        `${ws.root}/src/a.ts:2:// resolveSafe lives here`,
        `${ws.root}/src/b.ts:2:// resolveSafe is called there`,
      ]),
    );
  });

  it("2: sed -n 'A,Bp' FILE  (14.9%)", async () => {
    const r = await sauce(seededGit(), `read_lines "note.txt" | slice 2..3`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(`["line two","line three"]`);
  });

  it("3: cd DIR && git status/diff/log ...  (12.6%)", async () => {
    const r = await sauce(seededGit(), `cd "src"; git status --short`);
    expect(r.ok).toBe(true);
    // An external exec binds the whole record (2.6.7); the program's value
    // IS that record, so the block is its JSON.
    expect(outputBlock(r.result)).toBe(`{"exit_code":0,"stdout":"?? ../note.txt\\n?? ./\\n","stderr":""}`);
  });

  it("4: cd DIR && bun run test 2>&1 | tail N  (12.2%; stand-in: fast program)", async () => {
    const r = await sauce(seededGit(), `cd "src"; echo test-output | tail 1`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(`["test-output"]`);
  });

  it("5: cat FILE  (5.0%)", async () => {
    const r = await sauce(seededGit(), `read "note.txt"`);
    expect(r.ok).toBe(true);
    // read is a text value, so the block is the file's bytes verbatim.
    expect(outputBlock(r.result)).toBe("line one\nline two\nline three\nline four\nline five\n");
  });

  it("6: head/tail -N FILE  (4.5%)", async () => {
    const r = await sauce(seededGit(), `read_lines "note.txt" | head 2`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(`["line one","line two"]`);
  });

  it("7: ls [-la] DIR  (4.3%)", async () => {
    const r = await sauce(seededGit(), `list_dir "."`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(`[".git/","note.txt","src/"]`);
  });

  it("8: other git (add/commit/checkout/push)  (2.0%)", async () => {
    const sugar = await sauce(seededGit(), `git status --short`);
    expect(sugar.ok).toBe(true);
    const listed = await sauce(seededGit(), `exec(["git", "status", "--short"])`);
    expect(listed.ok).toBe(true);
    // Both spellings bind the same record.
    const expected = `{"exit_code":0,"stdout":"?? note.txt\\n?? src/\\n","stderr":""}`;
    expect(outputBlock(sugar.result)).toBe(expected);
    expect(outputBlock(listed.result)).toBe(expected);
  });

  it("9: cd DIR && bun x tsc --noEmit | head N  (1.6%; stand-in: fast program)", async () => {
    const r = await sauce(seededGit(), `cd "src"; echo tsc-ok | head 1`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(`["tsc-ok"]`);
  });

  it("10: ssh -i KEY user@host 'CMD'  (1.2%; stand-in: argv fidelity)", async () => {
    const r = await sauce(
      seededGit(),
      `exec(["echo", "-i", "KEY", "user@host", "a;b|c$d"])`,
    );
    expect(r.ok).toBe(true);
    // The remote command stays data: one literal argument, no shell.
    expect(outputBlock(r.result)).toBe(
      `{"exit_code":0,"stdout":"-i KEY user@host a;b|c$d\\n","stderr":""}`,
    );
  });
});

// ── the chunk itself (the dry-run's subject) ────────────────────────────────

describe("the prompt chunk (7.1/7.2)", () => {
  it("carries the grammar card, the sugar rule, the vocabulary and the door guidance", () => {
    const chunk = buildSauceChunk();
    expect(chunk).toContain("## sauce");
    // Grammar card (2.1-2.6 compressed).
    expect(chunk).toContain("statements separated by newlines or `;`");
    expect(chunk).toContain("Pipelines move VALUES");
    // The sugar rule + the builtins-vs-external resolution.
    expect(chunk).toContain("each word is exactly one argument");
    expect(chunk).toContain("runs the external program");
    // The frozen vocabulary.
    expect(chunk).toContain("read_lines");
    expect(chunk).toContain("count_by");
    expect(chunk).toContain("to_bytes");
    // Door guidance.
    expect(chunk).toContain("argv only, never a shell string");
    expect(chunk).toContain("Every error carries a `hint`");
  });

  it("teaches the top-10 expressions in their canonical (parseable) forms", () => {
    const chunk = buildSauceChunk();
    // The list form needs parens (P0's normalization: `exec [...]` -> exec([...])).
    expect(chunk).toContain('exec(["ssh", "-i", "KEY", "user@host", "CMD"])');
    expect(chunk).toContain('grep("PAT", lines(glob("DIR/**/*.ts"))) | head 20');
    expect(chunk).toContain('read_lines "FILE" | slice 2..3');
    expect(chunk).toContain('cd "DIR"; bun run test | tail 6');
    // The chunk is constant-size: no per-agent state, no fleet inventory.
    expect(chunk.length).toBeLessThan(6000);
  });

  // H3: the chunk's examples are programs, not illustrations. Each one is
  // parsed AND run against a stubbed door, and each appears verbatim in the
  // chunk -- a list that drifts from the prose fails here. The door knows
  // only the programs the chunk actually names, so an example that silently
  // dispatches to some other "program" fails instead of passing.
  it("H3: every example the chunk teaches is in the chunk and runs", async () => {
    const chunk = buildSauceChunk();
    const seen: string[][] = [];
    const door = (argv: readonly string[]): SauceValue => {
      seen.push([...argv]);
      const name = (argv[0] ?? "").split("/").pop() ?? "";
      if (name !== "git" && name !== "bun") {
        throw new SauceError("program_not_found", `sauce: no such program in the chunk's door -- "${argv[0]}"`);
      }
      return execRecord(0, "test-output\n");
    };
    for (const src of SAUCE_CHUNK_EXAMPLES) {
      expect(chunk, src).toContain(src);
      const res = await runAsync(parse(src), { commands: CHUNK_STUBS, external: (argv) => door(argv) });
      expect(res.ok, `${src}\n${res.error?.message ?? ""}`).toBe(true);
    }
    // The sugar rows really did go out through the program door.
    expect(seen).toContainEqual(["git", "status", "--short"]);
  });

  it("H3: the chunk teaches the forms that now exist (accumulator, str, shadowing)", () => {
    const chunk = buildSauceChunk();
    expect(chunk).toContain("total = total + i");
    expect(chunk).toContain("only `str()` makes a value into text");
    expect(chunk).toContain("A bound name shadows a program of the same name");
    // The old illustration is gone: it never ran as a statement.
    expect(chunk).not.toContain('"exit " + r.exit_code`');
  });

  // Flight-3: the chunk's new guidance -- the pipeline boundary (defect 4),
  // the glob recursion and mediated-find semantics (defects 2/3). Each
  // sentence is pinned so a rewrite cannot quietly drop the doctrine. The
  // redirect doctrine changed with the four-token allowlist -- the
  // new sentence is pinned in the flex test below.
  it("flight-3: the chunk carries the pipeline boundary, glob and find guidance", () => {
    const chunk = buildSauceChunk();
    // Defect 4: the pipeline boundary, stated plainly.
    expect(chunk).toContain("A pipeline stage is a builtin that declares a stage form");
    expect(chunk).toContain("external commands are not stages (argv in, record out -- no stdin)");
    expect(chunk).toContain("sequence external work with `;` or bind the record");
    // Defect 2: glob recursion discoverability.
    expect(chunk).toContain("glob patterns are not shell globs");
    expect(chunk).toContain("recursion needs `**`");
    expect(chunk).toContain("depth: N");
    // Defect 3: the mediated find signature, next to the glob/grep rows.
    expect(chunk).toContain("find is the mediated find");
    expect(chunk).toContain("not GNU find");
    expect(chunk).toContain('exec(["find", ...])');
    expect(chunk).toContain('find "pat" "dir"');
  });

  // The leniency package: the chunk carries the
  // stage call forms, the pipeline-as-argument rule, the + coercion and the
  // redirect allowlist -- each pinned, so the model-facing doctrine cannot
  // drift from the runtime.
  it("flex: the chunk carries the leniency guidance", () => {
    const chunk = buildSauceChunk();
    // Stage call forms: both forms work where the meaning parses.
    expect(chunk).toContain("A stage also runs as a call with the stream first");
    expect(chunk).toContain("if the meaning parses, both forms work");
    // Pipelines parse inside a call's argument list.
    expect(chunk).toContain("A pipeline parses inside an argument list");
    // + coercion: the narrow string+list rule.
    expect(chunk).toContain("`+` concatenates a string with a list of strings or records");
    // The redirect allowlist (the old no-redirect doctrine is gone).
    expect(chunk).toContain("Redirection: four tokens are recognized in a command call");
    expect(chunk).toContain("`2>&1`");
    expect(chunk).toContain("`2>/dev/null`");
    expect(chunk).toContain("`>/dev/null`");
    expect(chunk).toContain("`1>/dev/null`");
    expect(chunk).toContain("file redirection is out of scope");
    expect(chunk).toContain("`write` builtin");
  });

  // Flight-3 defect 6: the shell-token audit. The top-pattern table's bash
  // column is dropped (not fenced): a model reading the chunk as its sole
  // door could copy a bash line (`2>&1`, `&&`, flagged pipes) as if it were
  // sauce. The audit scans the BUILT chunk: none of the mined pairs' bash
  // side is rendered, and outside backticked prose (where the chunk names
  // the forbidden shapes only to say sauce does not have them) no shell
  // operator survives.
  it("flight-3 defect 6: no shell syntax that reads as teachable sauce", () => {
    const chunk = buildSauceChunk();
    const bashSide = [
      "grep -rn PAT DIR",
      "sed -n 'A,Bp' FILE",
      "cd DIR && git status",
      "cd DIR && bun run test",
      "cd DIR && bun x tsc",
      "cat FILE",
      "head -N FILE",
      "ls DIR",
      "git add/commit/checkout/push",
      "ssh -i KEY user@host",
    ];
    for (const s of bashSide) {
      expect(chunk, `bash side rendered: ${s}`).not.toContain(s);
    }
    // Strip the backticked prose mentions, then scan what is left: no shell
    // operator, no bash pattern, nothing copyable as sauce.
    const stripped = chunk.replace(/`[^`]*`/g, "");
    for (const tok of ["&&", "2>&1", ">>", "<<", "$VAR", "> ", "< "]) {
      expect(stripped, `teachable shell token: ${tok}`).not.toContain(tok);
    }
  });

  // The chunk's nesting guidance names two forms that REFUSE (a sugar word
  // with a quoted string inside a call's argument list; a pipe into a call).
  // They are pinned here with their current errors, so the guidance stays
  // honest: if either form ever parses or runs, the chunk line must change.
  it("H3: the two refusal forms the chunk names do refuse, with their hints", async () => {
    // Nested quoted arg: expression position reads a bare word as a variable,
    // so the quoted string breaks the argument list.
    expect(() => parse('len(read_lines "f")')).toThrow(SauceParseError);
    try {
      parse('len(read_lines "f")');
      expect.unreachable("the nested sugar word must not parse");
    } catch (e) {
      expect((e as SauceParseError).info.message).toContain("expected ')' to close the call, got a quoted string");
    }
    // Pipe to a call: a pipe feeds declared stages, not calls (flight-3
    // defect 1: the refusal now names the stage rule, not the arity).
    const res = await runAsync(parse('read_lines "f" | len'), { commands: CHUNK_STUBS });
    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain("no stage form");
    expect(res.error?.hint).toContain("stage form");
  });

  it("the chunk name and priority are fixed", () => {
    expect(SAUCE_CHUNK_NAME).toBe("sauce");
    expect(SAUCE_CHUNK_PRIORITY).toBe(260);
  });
});