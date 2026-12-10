// sauce P2: the operation bridge -- the mediation seam (DESIGN 4.1) under
// test. Every step of the seam is pinned: validate -> resolveSafe -> decide()
// -> budgets -> existing implementations -> log. The required gate tests live
// here too: the approvals config vetoing `bash.cmd=rm` against sauce's
// `exec ["rm", ...]`, chmod's v1 refusal, the journal recording every
// operation, and budget/cap errors propagating as clean results.
//
// The bypass corpus (wrapper prefixes, env-prefix tricks, traversal, symlink
// escapes, denied-arg patterns) is sauce-gate-bypass.test.ts; the five
// families end to end are sauce-families.test.ts.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules, type ApprovalRules } from "@utils/approvals/rules.ts";
import { SauceBroker } from "@experimental/sauce/host/broker.ts";
import { SauceJournal, readRunJournal, type JournalLine } from "@experimental/sauce/host/journal.ts";

// ── harness ─────────────────────────────────────────────────────────────────

function tmpWs(files: Record<string, string> = {}, deny = true): { dir: string; ws: Workspace } {
  const dir = mkdtempSync(join(tmpdir(), "sauce-broker-"));
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { dir, ws: new Workspace(dir, deny ? undefined : []) };
}

type BrokerExtra = Partial<Omit<ConstructorParameters<typeof SauceBroker>[0], "workspace" | "rules" | "journal">>;

// Open journals must be closed explicitly: a FileHandle collected while open
// is an error in Bun (not a deprecation). Every test's journal is tracked and
// closed in afterEach; lines() also closes (double-close is a no-op).
const openJournals: SauceJournal[] = [];
afterEach(async () => {
  const pending = openJournals.splice(0);
  await Promise.all(pending.map((j) => j.close().catch(() => {})));
});

async function makeBroker(
  ws: Workspace,
  rules: ApprovalRules,
  extra: BrokerExtra = {},
): Promise<{ broker: SauceBroker; journal: SauceJournal; runDir: string; lines: () => Promise<JournalLine[]> }> {
  const runDir = join(ws.root, ".sauce-run");
  const journal = await SauceJournal.open(runDir);
  openJournals.push(journal);
  const broker = new SauceBroker({ workspace: ws, rules, journal, fenceBinary: null, ...extra });
  return {
    broker,
    journal,
    runDir,
    lines: async () => {
      await journal.close();
      return readRunJournal(runDir);
    },
  };
}

const ALLOW = () => compileApprovalRules({ default: "allow" });

// ── seam step 1: validate ───────────────────────────────────────────────────

describe("seam: validate (4.1 step 1)", () => {
  it("unknown fields refuse (the envelope doctrine)", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker, lines } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "a.txt", extra: 1 });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("unknown parameter");
    await lines();
  });

  it("a missing required param refuses", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", {});
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("`path` is required");
  });

  it("a wrong-typed param refuses", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("write", { path: "a.txt", content: 42 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("must be a string");
  });

  it("an unknown operation refuses with the frozen vocabulary", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("launch_missiles", {});
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("unknown operation");
  });
});

// ── seam step 2: resolveSafe (3.3) ──────────────────────────────────────────

describe("seam: resolveSafe (4.1 step 2, DESIGN 3.3)", () => {
  it("path traversal is refused", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "../../etc/passwd" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("path refused");
  });

  it("an absolute path outside the roots is refused", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "/etc/passwd" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
  });

  it("a symlink escape is refused (realpath check)", async () => {
    const { dir, ws } = tmpWs();
    const outside = mkdtempSync(join(tmpdir(), "sauce-outside-"));
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(dir, "link"));
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "link/secret.txt" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("path refused");
  });

  it("a denied-arg pattern is refused (the denylist)", async () => {
    const { dir, ws } = tmpWs({ ".env": "SECRET=1" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: ".env" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("path refused");
    void dir;
  });

  it("a refused path never reaches decide() (the refusal precedes the gate)", async () => {
    // A deny rule that would block the op anyway; the path refusal must win
    // (and name the path, not the rule).
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "deny", deny: ["sauce.read_lines.paths=*"] });
    const { broker } = await makeBroker(ws, rules);
    const r = await broker.handle("read_lines", { path: "../escape" });
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("path refused");
    expect(r.error).not.toContain("deny rule");
  });
});

// ── seam step 3: decide() (4.1 step 3) ──────────────────────────────────────

describe("seam: approvals (4.1 step 3)", () => {
  it("THE VETO: userGate.deny bash.cmd=rm blocks sauce's exec [\"rm\", ...]", async () => {
    const { dir, ws } = tmpWs({ "victim.txt": "x" });
    const rules = compileApprovalRules({ default: "allow", deny: ["bash.cmd=rm"] });
    const { broker, lines } = await makeBroker(ws, rules);
    const r = await broker.handle("exec", { command: "rm", args: ["victim.txt"] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("bash.cmd=rm");
    // The file is untouched: the veto happened before the spawn.
    expect(r.meta.deniedBy).toBe("rule");
    void lines;
    void dir;
  });

  it("bash.cmd=git admits exec [\"git\", ...] under a deny posture", async () => {
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "deny", allow: ["bash.cmd=git"] });
    const { broker } = await makeBroker(ws, rules);
    const r = await broker.handle("exec", { command: "git", args: ["--version"] });
    expect(r.ok).toBe(true);
    expect((r.value as Map<string, unknown>).get("exit_code")).toBe(0);
  });

  it("the DANGEROUS tier rides decide(): exec rm under allow posture asks, and a headless run fails closed", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "rm", args: ["-rf", "x"] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("built-in");
    expect(r.meta.asked).toBe("true");
  });

  it("an ask handler can approve (the prompt surface, wired)", async () => {
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "ask" });
    const { broker } = await makeBroker(ws, rules, { ask: async () => true });
    const r = await broker.handle("exec", { command: "echo", args: ["hi"] });
    expect(r.ok).toBe(true);
  });

  it("an ask the handler refuses is a clean denial", async () => {
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "ask" });
    const { broker } = await makeBroker(ws, rules, { ask: async () => false });
    // git is not in the built-in SAFE set, so the ask posture really asks.
    const r = await broker.handle("exec", { command: "git", args: ["--version"] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("the answer was no");
  });

  it("a deny posture blocks an op no allow rule names", async () => {
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "deny" });
    const { broker } = await makeBroker(ws, rules);
    const r = await broker.handle("exec", { command: "git", args: ["--version"] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
  });

  it("a path deny rule blocks a write to the named path", async () => {
    const { ws } = tmpWs({ "keep.txt": "x" });
    const rules = compileApprovalRules({ default: "allow", deny: ["sauce.write.paths=*.secret"] });
    const { broker } = await makeBroker(ws, rules);
    const r = await broker.handle("write", { path: "drop.secret", content: "x" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("deny rule");
  });
});

// ── chmod: refused in v1 (settled open item 1) ──────────────────────────────

describe("seam: chmod is refused in v1", () => {
  it("exec chmod refuses regardless of the rule-set", async () => {
    const { ws } = tmpWs({ "f.txt": "x" });
    // Even an explicit allow rule cannot admit it: the refusal is at validate.
    const rules = compileApprovalRules({ default: "allow", allow: ["bash.cmd=chmod"] });
    const { broker } = await makeBroker(ws, rules);
    const r = await broker.handle("exec", { command: "chmod", args: ["777", "f.txt"] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("denied");
    expect(r.error).toContain("chmod is refused");
  });

  it("a path-shaped chmod refuses too (basename check)", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "/bin/chmod", args: ["777", "x"] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("chmod is refused");
  });
});

// ── seam step 4: budgets ────────────────────────────────────────────────────

describe("seam: budgets (4.1 step 4)", () => {
  it("the operation cap exhausts as a clean fatal result", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker } = await makeBroker(ws, ALLOW(), { maxOps: 3 });
    const r1 = await broker.handle("read_lines", { path: "a.txt" });
    const r2 = await broker.handle("read_lines", { path: "a.txt" });
    const r3 = await broker.handle("read_lines", { path: "a.txt" });
    const r4 = await broker.handle("read_lines", { path: "a.txt" });
    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    expect(r4.ok).toBe(false);
    expect(r4.kind).toBe("op_limit");
    expect(r4.error).toContain("operation cap");
  });

  it("the op-limit error is fatal (a program cannot catch its own budget)", async () => {
    // The kind's fatality is pinned by the error vocabulary; here the broker
    // mints it and the command wrapper throws it (sauce-families pins the
    // uncatchability end to end).
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW(), { maxOps: 1 });
    await broker.handle("read_lines", { path: "nope.txt" }); // burns the cap
    const r = await broker.handle("read_lines", { path: "nope.txt" });
    expect(r.kind).toBe("op_limit");
  });
});

// ── seam step 5: execute (3.1 mapping) ──────────────────────────────────────

describe("seam: execute dispatches to the existing implementations (3.1)", () => {
  it("read_lines rides the core read tool", async () => {
    const { ws } = tmpWs({ "f.txt": "alpha\nbeta\n" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "f.txt" });
    expect(r.ok).toBe(true);
    expect(r.value).toBe("alpha\nbeta\n");
  });

  it("write rides the core overwrite tool and reports the bytes written", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("write", { path: "out.txt", content: "hello" });
    expect(r.ok).toBe(true);
    const rec = r.value as Map<string, unknown>;
    expect(rec.get("path")).toBe("out.txt");
    expect(rec.get("bytes")).toBe(5);
  });

  it("a missing file is a clean op_error with the tool's hint", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "missing.txt" });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("op_error");
    expect(r.error).toContain("File not found");
    expect(r.hint).toBeTruthy();
  });

  it("a missing PROGRAM is program_not_found, never an exit record", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "definitely-not-a-program-xyz", args: [] });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("program_not_found");
    expect(r.error).toContain("program not found");
    // The digest row is an error row: no exit code is invented for it.
    const [row] = broker.getDigest();
    expect(row?.status).toBe("error");
    expect(row?.note ?? "").not.toContain("exit");
  });

  it("grep rides the core grep tool", async () => {
    const { ws } = tmpWs({ "src/a.ts": "const x = 1;\n// target line\n" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("grep", { pattern: "target", path: "src" });
    expect(r.ok).toBe(true);
    expect(r.value as string).toContain("target line");
  });

  it("glob rides the core find tool", async () => {
    const { ws } = tmpWs({ "src/a.ts": "x", "src/b.ts": "y", "src/c.txt": "z" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("glob", { pattern: "*.ts", path: "src" });
    expect(r.ok).toBe(true);
    expect(r.value as string).toContain("a.ts");
    expect(r.value as string).toContain("b.ts");
    expect(r.value as string).not.toContain("c.txt");
  });

  it("cd moves the working directory and relative paths follow it", async () => {
    const { ws } = tmpWs({ "sub/f.txt": "deep" });
    const { broker } = await makeBroker(ws, ALLOW());
    const cd = await broker.handle("cd", { path: "sub" });
    expect(cd.ok).toBe(true);
    expect(broker.cwd).toBe(join(ws.root, "sub"));
    const r = await broker.handle("read_lines", { path: "f.txt" });
    expect(r.ok).toBe(true);
    expect(r.value).toBe("deep");
  });

  it("exec rides the spawn plane and returns the exec record", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "echo", args: ["hello"] });
    expect(r.ok).toBe(true);
    const rec = r.value as Map<string, unknown>;
    expect(rec.get("exit_code")).toBe(0);
    expect(rec.get("stdout")).toBe("hello\n");
    expect(r.meta.fence).toBe("absent"); // fenceBinary: null forces plain
  });

  it("a non-zero exit is a normal result, not an error", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "false" });
    expect(r.ok).toBe(true);
    expect((r.value as Map<string, unknown>).get("exit_code")).toBe(1);
  });

  it("merge: true folds stderr into stdout", async () => {
    const { ws } = tmpWs();
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("exec", { command: "sh", args: ["-c", "echo out; echo err >&2"], merge: true });
    expect(r.ok).toBe(true);
    const rec = r.value as Map<string, unknown>;
    expect(rec.get("stdout")).toContain("out");
    expect(rec.get("stdout")).toContain("err");
    expect(rec.get("stderr")).toBe("");
  });
});

// ── seam step 6: log ────────────────────────────────────────────────────────

describe("seam: the journal records every operation (4.1 step 6)", () => {
  it("every op writes op_started before the effect and op_result/op_refused after", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker, lines } = await makeBroker(ws, ALLOW());
    await broker.handle("read_lines", { path: "a.txt" }); // ok
    await broker.handle("read_lines", { path: "missing.txt" }); // op_error
    await broker.handle("read_lines", { path: "../escape" }); // refused at resolve
    const evs = (await lines()).map((l) => l.ev);
    // op_started is fsync'd before the effect; the refusal paths journal too.
    expect(evs.filter((e) => e === "op_started").length).toBeGreaterThanOrEqual(2);
    expect(evs).toContain("op_result");
    expect(evs).toContain("op_refused");
  });

  it("op_started carries the op name and a bounded args preview", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker, lines } = await makeBroker(ws, ALLOW());
    await broker.handle("write", { path: "a.txt", content: "y".repeat(5000) });
    const started = (await lines()).find((l) => l.ev === "op_started");
    expect(started?.op).toBe("write");
    const args = started?.args as string;
    // The preview is bounded, not the full payload.
    expect(args.length).toBeLessThanOrEqual(2100);
    expect(args).toContain("path");
  });

  it("a denial is journaled as op_refused with the gate's reason", async () => {
    const { ws } = tmpWs();
    const rules = compileApprovalRules({ default: "allow", deny: ["bash.cmd=rm"] });
    const { broker, lines } = await makeBroker(ws, rules);
    await broker.handle("exec", { command: "rm", args: ["x"] });
    const refused = (await lines()).find((l) => l.ev === "op_refused");
    expect(refused?.error as string).toContain("bash.cmd=rm");
  });

  it("every record carries a seq, so a reader can order results (8a)", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker, lines } = await makeBroker(ws, ALLOW());
    await broker.handle("read_lines", { path: "a.txt" });
    await broker.handle("read_lines", { path: "missing.txt" });
    const journal = await lines();
    const seqs = journal.map((l) => l.seq);
    // No record is seq-less, and the order is the arrival order.
    expect(seqs.every((s) => typeof s === "number")).toBe(true);
    expect(seqs).toEqual([...seqs].sort((a, b) => Number(a) - Number(b)));
    expect(new Set(seqs).size).toBe(seqs.length);
    // A result follows the op that started it.
    const started = journal.findIndex((l) => l.ev === "op_started");
    const result = journal.findIndex((l) => l.ev === "op_result");
    expect(result).toBeGreaterThan(started);
  });
});
// ── 8e: a failed journal write is visible ───────────────────────────────────
//
// The broker's `.catch(() => {})` keeps a slow or dead journal from holding a
// result (settle-once is the point of fsync-BEFORE-effect, not of blocking).
// What it must not do is hide the loss: the journal counts its failed writes
// and logs the first one through the house logger.

describe("seam: a failed journal write is counted, not swallowed (8e)", () => {
  it("a dead journal counts the losses and the operations still settle", async () => {
    const { ws } = tmpWs({ "a.txt": "x" });
    const { broker, journal } = await makeBroker(ws, ALLOW());
    const ok = await broker.handle("read_lines", { path: "a.txt" });
    expect(ok.ok).toBe(true);
    expect(journal.failedWrites).toBe(0);

    await journal.close(); // the handle is gone: every later append fails
    const after = await broker.handle("read_lines", { path: "a.txt" });
    expect(after.ok).toBe(true); // the effect and the result are unchanged
    expect(journal.failedWrites).toBeGreaterThanOrEqual(1);
    const counted = journal.failedWrites;
    await broker.handle("read_lines", { path: "a.txt" });
    expect(journal.failedWrites).toBeGreaterThan(counted);
  });
});

// ── test-flight-2: read paging + the loud host page ─────────────────────────
//
// read/read_lines passed only { path } to the core read tool, so a file
// longer than the tool's default page (500 lines) read as page 1 with no
// error, no marker, nothing in the digest. The envelope now carries the
// core tool's own limit/offset, and the default page is never silent.

describe("read paging (test-flight-2)", () => {
  // 1211 lines, no trailing newline: the tool counts 1211 lines, and the
  // pages below tile the file exactly.
  const big = Array.from({ length: 1211 }, (_, i) => `line ${i + 1}`).join("\n");

  it("limit/offset page through the core read tool", async () => {
    const { ws } = tmpWs({ "big.txt": big });
    const { broker } = await makeBroker(ws, ALLOW());
    const p1 = await broker.handle("read_lines", { path: "big.txt", limit: 500 });
    const p2 = await broker.handle("read_lines", { path: "big.txt", limit: 500, offset: 500 });
    const p3 = await broker.handle("read_lines", { path: "big.txt", limit: 211, offset: 1000 });
    expect(p1.ok && p2.ok && p3.ok).toBe(true);
    expect((p1.value as string).startsWith("line 1\n")).toBe(true);
    expect((p1.value as string).endsWith("\nline 500")).toBe(true);
    expect((p2.value as string).startsWith("line 501\n")).toBe(true);
    expect((p2.value as string).endsWith("\nline 1000")).toBe(true);
    expect((p3.value as string).startsWith("line 1001\n")).toBe(true);
    expect((p3.value as string).endsWith("line 1211")).toBe(true);
    // An explicit limit is the caller's chosen window: no marker.
    expect(p3.value).not.toContain("[truncated");
  });

  it("the default page truncates loudly: marker in the value, note in the digest", async () => {
    const { ws } = tmpWs({ "big.txt": big });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "big.txt" });
    expect(r.ok).toBe(true);
    const value = r.value as string;
    expect(value).toContain("--- [truncated: showing lines 1-500 of 1211");
    expect(value).toContain('page with read_lines("big.txt", limit: 500, offset: 500)');
    expect(r.meta.truncated).toBe("true");
    const [row] = broker.getDigest();
    expect(row?.note ?? "").toContain("truncated");
    expect(row?.note ?? "").toContain("1-500 of 1211");
  });

  it("the marker is absent when the file fits the page", async () => {
    const { ws } = tmpWs({ "small.txt": "a\nb\n" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "small.txt" });
    expect(r.ok).toBe(true);
    expect(r.value).toBe("a\nb\n");
    expect(r.meta.truncated).toBeUndefined();
    const [row] = broker.getDigest();
    expect(row?.note ?? "").not.toContain("truncated");
  });

  it("sugar-word integer strings coerce; a non-integer limit refuses", async () => {
    const { ws } = tmpWs({ "big.txt": big });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "big.txt", limit: "211", offset: "1000" });
    expect(r.ok).toBe(true);
    expect((r.value as string).endsWith("line 1211")).toBe(true);
    const bad = await broker.handle("read_lines", { path: "big.txt", limit: "abc" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("`limit` must be an integer >= 1");
    const neg = await broker.handle("read_lines", { path: "big.txt", offset: -1 });
    expect(neg.ok).toBe(false);
    expect(neg.error).toContain("`offset` must be an integer >= 0");
  });
});

// ── test-flight-2: grep carries the core tool's own knobs ───────────────────

describe("grep kwargs (test-flight-2)", () => {
  const files = {
    "a.ts": "const x = 1;\n// Target line\n",
    "b.txt": "target lower\n",
    "d.txt": "one\ntwo\nthree\n",
  };

  it("ignore_case widens the match set as the core tool does", async () => {
    const { ws } = tmpWs(files);
    const { broker } = await makeBroker(ws, ALLOW());
    const plain = await broker.handle("grep", { pattern: "target", path: ws.root });
    const ic = await broker.handle("grep", { pattern: "target", path: ws.root, ignore_case: true });
    expect(plain.ok && ic.ok).toBe(true);
    expect(plain.value as string).toContain("b.txt");
    expect(plain.value as string).not.toContain("a.ts");
    expect(ic.value as string).toContain("a.ts");
    expect(ic.value as string).toContain("Target line");
  });

  it("context adds the surrounding lines", async () => {
    const { ws } = tmpWs(files);
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("grep", { pattern: "two", path: "d.txt", context: 1 });
    expect(r.ok).toBe(true);
    const value = r.value as string;
    expect(value).toContain("d.txt:1:one");
    expect(value).toContain("d.txt:2:two");
    expect(value).toContain("d.txt:3:three");
  });

  it("max_results caps the displayed lines", async () => {
    const { ws } = tmpWs({ "m.txt": "hit one\nhit two\nhit three\n" });
    const { broker } = await makeBroker(ws, ALLOW());
    const all = await broker.handle("grep", { pattern: "hit", path: "m.txt" });
    const capped = await broker.handle("grep", { pattern: "hit", path: "m.txt", max_results: 1 });
    expect(all.ok && capped.ok).toBe(true);
    expect((all.value as string).split("\n").length).toBe(3);
    expect((capped.value as string).split("\n").length).toBe(1);
  });

  it("type filters by extension", async () => {
    const { ws } = tmpWs({ "a.ts": "needle here\n", "b.txt": "needle here\n" });
    const { broker } = await makeBroker(ws, ALLOW());
    const r = await broker.handle("grep", { pattern: "needle", path: ws.root, type: "ts" });
    expect(r.ok).toBe(true);
    expect(r.value as string).toContain("a.ts");
    expect(r.value as string).not.toContain("b.txt");
  });

  it("unknown and badly typed kwargs refuse (the envelope doctrine)", async () => {
    const { ws } = tmpWs(files);
    const { broker } = await makeBroker(ws, ALLOW());
    const unknown = await broker.handle("grep", { pattern: "target", path: "b.txt", bogus: 1 });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("unknown parameter(s) `bogus`");
    expect(unknown.error).toContain("type, max_results, context, ignore_case");
    const badCase = await broker.handle("grep", { pattern: "target", path: "b.txt", ignore_case: "yes" });
    expect(badCase.ok).toBe(false);
    expect(badCase.error).toContain("`ignore_case` must be a boolean");
    const badMax = await broker.handle("grep", { pattern: "target", path: "b.txt", max_results: 0 });
    expect(badMax.ok).toBe(false);
    expect(badMax.error).toContain("`max_results` must be an integer >= 1");
  });
});
