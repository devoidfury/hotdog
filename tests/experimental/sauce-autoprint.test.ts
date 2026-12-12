// sauce: auto-print -- a program that ends with NOTHING (a bare `cd`, a loop,
// an untaken `if`) used to come back as a header and a digest and no answer.
// The host now traces the run instead: each top-level statement's SOURCE,
// then the value it produced. Two halves are pinned here -- the evaluator's
// per-statement trace (the pure side) and the rendered block (the host side).
//
// SHAPE TRUTH: the block is asserted EXACTLY (the top-10 suite's doctrine). A
// trace is a sequence of pairs; a substring check passes just as readily on a
// trace missing half its statements as on the right one.

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules } from "@utils/approvals/rules.ts";
import { parse } from "@experimental/sauce/parser.ts";
import { run } from "@experimental/sauce/evaluator.ts";
import { pureCommands } from "@experimental/sauce/stdlib.ts";
import { runSauce } from "@experimental/sauce/index.ts";

const AUTO_PRINT_HEADER =
  "--- [auto-print: the program returned no value; each statement and its result] ---";

const RUN_ROOT = mkdtempSync(join(tmpdir(), "sauce-autoprint-runs-"));
let runSeq = 0;

function seeded(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-autoprint-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "note.txt"), "line one\nline two\n");
  return new Workspace(dir);
}

async function sauce(source: string): Promise<Awaited<ReturnType<typeof runSauce>>> {
  return runSauce(source, {
    workspace: seeded(),
    rules: compileApprovalRules({ default: "allow" }),
    runDir: join(RUN_ROOT, `run-${(runSeq += 1)}`),
    broker: { fenceBinary: null },
  });
}

/** The output block's exact bytes: between the host's block header and the
 *  digest header (the assembled result carries a wall time). */
function outputBlock(result: string): string {
  const header = "==> text 1/1 <==\n";
  const start = result.indexOf(header);
  if (start < 0) throw new Error(`no output block in the result:\n${result}`);
  const rest = result.slice(start + header.length);
  const end = rest.indexOf("\nTool calls (host-recorded):");
  if (end < 0) throw new Error(`no digest header in the result:\n${result}`);
  return rest.slice(0, end);
}

const COMMANDS = pureCommands();

// ── the evaluator's trace ───────────────────────────────────────────────────

describe("evaluator: the per-statement trace", () => {
  it("one entry per top-level statement, in order", () => {
    const r = run(parse("total = 0\nfor i in 1..5 { total = total + i }\ntotal"), {
      commands: COMMANDS,
    });
    expect(r.ok).toBe(true);
    expect(r.trace).toEqual([0, null, 15]);
    expect(r.value).toBe(15);
  });

  it("a block's statements are not traced -- the statement is the entry", () => {
    const r = run(parse("if true { 1 + 1 }\n7"), { commands: COMMANDS });
    expect(r.trace).toEqual([2, 7]);
  });

  it("a failure carries only the statements that completed", () => {
    const r = run(parse("1\nnope(\"x\")"), { commands: COMMANDS });
    expect(r.ok).toBe(false);
    expect(r.trace).toEqual([1]);
  });
});

// ── the host's auto-print ───────────────────────────────────────────────────

describe("host: auto-print", () => {
  it("a program that returns nothing shows every statement and its result", async () => {
    const r = await sauce(`write "out.txt" "x"\ncd "src"`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe(
      [
        AUTO_PRINT_HEADER,
        `+ write "out.txt" "x"`,
        `= {"path":"out.txt","bytes":1}`,
        `+ cd "src"`,
        `= null`,
      ].join("\n"),
    );
  });

  it("a program that returns a value is untouched", async () => {
    const r = await sauce(`write "out.txt" "x"\nread "note.txt"`);
    expect(r.ok).toBe(true);
    expect(outputBlock(r.result)).toBe("line one\nline two\n");
    expect(r.result).not.toContain("auto-print");
  });

  it("statements separated by ';' on one line slice separately", async () => {
    const r = await sauce(`write "a.txt" "1"; write "b.txt" "2"; cd "src"`);
    expect(outputBlock(r.result)).toBe(
      [
        AUTO_PRINT_HEADER,
        `+ write "a.txt" "1"`,
        `= {"path":"a.txt","bytes":1}`,
        `+ write "b.txt" "2"`,
        `= {"path":"b.txt","bytes":1}`,
        `+ cd "src"`,
        `= null`,
      ].join("\n"),
    );
  });

  it("a multi-line block is ONE entry, printed whole", async () => {
    const r = await sauce(`for x in 1..2 {\n  write "f.txt" "x"\n}\ncd "src"`);
    expect(outputBlock(r.result)).toBe(
      [
        AUTO_PRINT_HEADER,
        `+ for x in 1..2 {`,
        `  write "f.txt" "x"`,
        `}`,
        `= null`,
        `+ cd "src"`,
        `= null`,
      ].join("\n"),
    );
  });

  it("a failed run keeps the error path -- no trace", async () => {
    const r = await sauce(`read "missing.txt"`);
    expect(r.ok).toBe(false);
    expect(r.result).not.toContain("auto-print");
  });
});