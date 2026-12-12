// Owner rulings A + B (approved 2026-12-11 late), pinned.
//
// RULING A -- a quoted string in EXPRESSION POSITION (a binding's RHS, a
// concatenation operand, a group) is a string VALUE, not a command word:
// `s = "hello"` binds "hello" instead of executing the program `hello`.
// Statement-level sugar is untouched: a statement that starts with a quoted
// string is still a command call, and a quoted head that another word
// follows is still a word list (`s = "ls" -la` binds the exec record).
//
// RULING B -- the cd state persists per harness SESSION across calls:
// `cd` in one call changes the start cwd of the next call in the same
// session; a fresh session starts at the workspace root; a broken or
// refused cd never poisons the next call; persistence re-resolves against
// the workspace on entry (resolveSafe), never bypassing the fence.
//
// No mock.module (house rule): the cwd store is exercised through runSauce
// itself, and cleared between cases.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules } from "@utils/approvals/rules.ts";
import { parse } from "@experimental/sauce/parser.ts";
import { run } from "@experimental/sauce/evaluator.ts";
import { pureCommands } from "@experimental/sauce/stdlib.ts";
import { runSauce, clearSessionCwdState, writeSessionCwd } from "@experimental/sauce/index.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";

const COMMANDS = pureCommands();

/** The external door: every spawn is a recorded attempt, never a real one. */
function recordingDoor(): { argvs: string[][]; external: (argv: readonly string[]) => SauceValue } {
  const argvs: string[][] = [];
  return {
    argvs,
    external: (argv) => {
      argvs.push([...argv]);
      return new Map<string, SauceValue>([
        ["exit_code", 0],
        ["stdout", "door\n"],
        ["stderr", ""],
      ]);
    },
  };
}

/** Run a program with the pure stdlib and a recording external door. */
function evalWith(src: string): { ok: boolean; value: SauceValue | null; error: string | null; argvs: string[][] } {
  const door = recordingDoor();
  const r = run(parse(src), { commands: COMMANDS, external: door.external });
  return { ok: r.ok, value: r.value, error: r.error?.message ?? null, argvs: door.argvs };
}

type Rec = Record<string, unknown>;

function firstTerm(src: string): Rec {
  const s = parse(src).statements[0] as unknown as Rec;
  const terms = s.terms as unknown[] | undefined;
  if (!terms) return s;
  return terms[0] as Rec;
}

// ── ruling A: the parser side ───────────────────────────────────────────────

describe("ruling A: quoted strings in expression position are string values", () => {
  it('s = "hello" binds the string, not the program hello', () => {
    const bind = firstTerm('s = "hello"');
    expect(bind.kind).toBe("bind");
    const value = bind.value as Rec;
    expect((value.terms as Rec[])[0]).toMatchObject({ kind: "lit", value: "hello" });
    const r = evalWith('s = "hello"');
    expect(r.ok).toBe(true);
    expect(r.value).toBe("hello");
    expect(r.argvs).toEqual([]); // no program was ever attempted
  });

  it("s = 'hello' (single quotes) binds the same string", () => {
    const r = evalWith("s = 'hello'");
    expect(r.ok).toBe(true);
    expect(r.value).toBe("hello");
    expect(r.argvs).toEqual([]);
  });

  it('s = "a" + "b" concatenates to "ab"', () => {
    const r = evalWith('s = "a" + "b"');
    expect(r.ok).toBe(true);
    expect(r.value).toBe("ab");
    expect(r.argvs).toEqual([]);
  });

  it('s = "x" + str(2) parses and binds "x2"', () => {
    // The pre-ruling parse error ("unquoted '(' in command arguments") is gone.
    const r = evalWith('s = "x" + str(2)');
    expect(r.ok).toBe(true);
    expect(r.value).toBe("x2");
  });

  it('t = ("" + "a") + "b" -- parens group expressions (RHS and statement)', () => {
    const onRhs = evalWith('t = ("" + "a") + "b"');
    expect(onRhs.ok).toBe(true);
    expect(onRhs.value).toBe("ab");
    const asStatement = evalWith('("" + "a") + "b"');
    expect(asStatement.ok).toBe(true);
    expect(asStatement.value).toBe("ab");
  });

  it("a bound string reads back as an expression (the accumulator flow)", () => {
    const r = evalWith('s = "a"\ns');
    expect(r.ok).toBe(true);
    expect(r.value).toBe("a");
  });
});

describe("ruling A: statement-level sugar is UNCHANGED (regression pins)", () => {
  it("a quoted-led statement is still a command call", () => {
    expect(firstTerm('"ls" -la')).toMatchObject({ kind: "cmdcall", argv: ["ls", "-la"] });
    expect(firstTerm('"s"')).toMatchObject({ kind: "cmdcall", argv: ["s"] });
    const r = evalWith('"ls" -la');
    expect(r.argvs).toEqual([["ls", "-la"]]); // the program really ran
  });

  it("git status --short still runs git with argv [git, status, --short]", () => {
    expect(firstTerm("git status --short")).toMatchObject({
      kind: "cmdcall",
      argv: ["git", "status", "--short"],
    });
    const r = evalWith("git status --short");
    expect(r.argvs).toEqual([["git", "status", "--short"]]);
  });

  it("a quoted head with args stays a word list even on an RHS", () => {
    // `s = "ls" -la` is not a string: another sugar word follows the quoted
    // lexeme, so the run is still a command call whose result binds (2.6.2).
    const bind = firstTerm('s = "ls" -la');
    const value = bind.value as Rec;
    expect((value.terms as Rec[])[0]).toMatchObject({ kind: "cmdcall", argv: ["ls", "-la"] });
    const r = evalWith('s = "ls" -la');
    expect(r.argvs).toEqual([["ls", "-la"]]);
  });

  it("escapes are intact: double quotes decode, single quotes stay literal", () => {
    // "..." decodes \n; '...' does not (the only escape is \').
    expect(firstTerm('write "f" "a\\nb"')).toMatchObject({ kind: "cmdcall", argv: ["write", "f", "a\nb"] });
    expect(firstTerm("write 'f' 'a\\nb'")).toMatchObject({ kind: "cmdcall", argv: ["write", "f", "a\\nb"] });
    expect(evalWith('write "f" "a\\nb"').argvs).toEqual([["write", "f", "a\nb"]]);
  });

  it('cd "dir" and exec([...]) keep their meanings', () => {
    expect(firstTerm('cd "src"')).toMatchObject({ kind: "cmdcall", argv: ["cd", "src"] });
    expect(firstTerm('exec(["git", "status"])')).toMatchObject({ kind: "call", name: "exec" });
  });

  it("bracket quoting (2.6.x) is untouched", () => {
    expect(firstTerm('grep "[" file')).toMatchObject({ kind: "cmdcall", argv: ["grep", "[", "file"] });
    expect(evalWith('grep "[" file').argvs).toEqual([["grep", "[", "file"]]);
  });

  it("a quoted string AFTER an operator was already a literal (unchanged)", () => {
    expect(firstTerm('1 + "s"')).toMatchObject({ kind: "add", right: { kind: "lit", value: "s" } });
  });
});

describe("ruling A: the working forms are preserved", () => {
  it('str(2) + "a" -> "2a" and str("exit " + str(2)) -> "exit 2"', () => {
    expect(evalWith('x = str(2) + "a"').value).toBe("2a");
    expect(evalWith('x = str("exit " + str(2))').value).toBe("exit 2");
  });

  it("split binds the list; for runs over it", () => {
    const bound = evalWith('xs = split("alpha,beta", ",")');
    expect(bound.ok).toBe(true);
    expect(bound.value).toEqual(["alpha", "beta"]);
    const loop = evalWith('xs = split("a,b", ",")\nfor x in xs { x }');
    expect(loop.ok).toBe(true);
    expect(loop.argvs).toEqual([]); // no program named by the loop variable
  });

  it("l = [1,2] + [3] keeps its runtime type error (list concat is out of scope)", () => {
    const r = evalWith("l = [1,2] + [3]");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("+ adds numbers and concatenates strings");
  });
});

// ── ruling B: the cwd persists per session ──────────────────────────────────

const RUN_ROOT = mkdtempSync(join(tmpdir(), "sauce-rulings-runs-"));
let runSeq = 0;

/** A workspace with note.txt at the root and sub/deep.txt one level down. */
function seeded(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-rulings-ws-"));
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "note.txt"), "root-note\n");
  writeFileSync(join(dir, "sub", "deep.txt"), "deep-note\n");
  return new Workspace(dir);
}

function sauce(ws: Workspace, source: string, sessionKey?: string) {
  return runSauce(source, {
    workspace: ws,
    rules: compileApprovalRules({ default: "allow" }),
    runDir: join(RUN_ROOT, `run-${(runSeq += 1)}`),
    broker: { fenceBinary: null },
    ...(sessionKey !== undefined ? { sessionKey } : {}),
  });
}

// The store is process-wide: every case starts clean, so no case can leak
// its cd state into the next.
afterEach(() => clearSessionCwdState());

describe("ruling B: cwd persists per session across calls", () => {
  it("cd in one call changes the start cwd of the next call in the session", async () => {
    const ws = seeded();
    const cd = await sauce(ws, `cd "sub"`, "s1");
    expect(cd.ok).toBe(true);
    // The next call starts inside sub: the root's note.txt is NOT found,
    // the sub-local deep.txt is.
    const read = await sauce(ws, `read "deep.txt"`, "s1");
    expect(read.ok).toBe(true);
    expect(read.result).toContain("deep-note");
    const miss = await sauce(ws, `read "note.txt"`, "s1");
    expect(miss.ok).toBe(false); // from sub's vantage, note.txt is gone
  });

  it("a fresh session starts at the workspace root", async () => {
    const ws = seeded();
    await sauce(ws, `cd "sub"`, "s1");
    const other = await sauce(ws, `read "note.txt"`, "s2");
    expect(other.ok).toBe(true);
    expect(other.result).toContain("root-note");
  });

  it("no session key: no persistence (the pre-ruling behavior)", async () => {
    const ws = seeded();
    await sauce(ws, `cd "sub"`);
    const read = await sauce(ws, `read "note.txt"`);
    expect(read.ok).toBe(true);
    expect(read.result).toContain("root-note");
  });

  it("no cross-session cwd leakage", async () => {
    const ws = seeded();
    await sauce(ws, `cd "sub"`, "s1");
    await sauce(ws, `cd "sub"`, "s2"); // both sessions move, independently
    const a = await sauce(ws, `read "deep.txt"`, "s1");
    const b = await sauce(ws, `read "deep.txt"`, "s2");
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    // And s1's state does not follow s2 anywhere: a THIRD session is at root.
    const c = await sauce(ws, `read "note.txt"`, "s3");
    expect(c.ok).toBe(true);
    expect(c.result).toContain("root-note");
  });

  it("a refused cd leaves the next call sane (the broken cwd is never inherited)", async () => {
    const ws = seeded();
    const bad = await sauce(ws, `cd "/etc"`, "s1");
    expect(bad.ok).toBe(false); // resolveSafe refuses: outside the roots
    expect(bad.error).toContain("path refused");
    // The refused cd never moved the state: the session is still sane.
    const read = await sauce(ws, `read "note.txt"`, "s1");
    expect(read.ok).toBe(true);
    expect(read.result).toContain("root-note");
  });

  it("a stale persisted cwd re-resolves against the workspace on entry", async () => {
    const ws1 = seeded();
    await sauce(ws1, `cd "sub"`, "s1"); // s1's state: <ws1>/sub
    // A DIFFERENT workspace for the same session key: the persisted path is
    // outside these roots, so entry re-resolution falls back to THIS root.
    const ws2 = seeded();
    const read = await sauce(ws2, `read "note.txt"`, "s1");
    expect(read.ok).toBe(true);
    expect(read.result).toContain("root-note");
  });

  it("a broken store entry falls back to the root (persistence never bypasses resolveSafe)", async () => {
    const ws = seeded();
    writeSessionCwd("s1", "/nonexistent/outside");
    const read = await sauce(ws, `read "note.txt"`, "s1");
    expect(read.ok).toBe(true);
    expect(read.result).toContain("root-note");
  });

  it("the persisted cwd follows a later successful cd", async () => {
    const ws = seeded();
    await sauce(ws, `cd "sub"`, "s1");
    await sauce(ws, `cd ".."`, "s1"); // back to the root
    const read = await sauce(ws, `read "note.txt"`, "s1");
    expect(read.ok).toBe(true);
    expect(read.result).toContain("root-note");
  });
});