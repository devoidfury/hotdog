// sauce P2: the gate-bypass corpus (the P2 exit criterion). Every bypass
// shape the design names -- wrapper prefixes, env-prefix tricks, path
// traversal, symlink escapes, denied-arg patterns -- must be BLOCKED or
// cleanly refused.
//
// Posture framing (the honest one, docs/access-control.md): the approvals
// gate is convenience triage; the jail is the boundary. So:
//   - SEAM-level refusals (traversal, symlink, denylist, chmod, unknown
//     fields) refuse in EVERY posture -- they happen at validate/resolveSafe,
//     before decide() is even reached.
//   - GATE-level blocks are tested under the postures where the gate holds:
//     the deny posture (allowlist-only, "the only shape usable headless")
//     blocks every unlisted call, and the ask posture (no prompter) fails
//     closed. Under the shipped allow posture the gate's promise is "only the
//     deny list holds a call", so the deny-rule shapes and the dangerous-six
//     floor still hold there; a wrapper command under allow posture runs by
//     the operator's choice -- pinned in "known triage limitations" with a
//     HARMLESS program, never a destructive one.
//
// SAFETY: no test in this file can execute a destructive command. Every
// blocked shape is refused before the spawn; the one shape that runs under
// allow posture is `env echo` (harmless).

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules, type ApprovalRules } from "@utils/approvals/rules.ts";
import { SauceBroker } from "@experimental/sauce/host/broker.ts";
import { SauceJournal } from "@experimental/sauce/host/journal.ts";
import type { BrokerResult } from "@experimental/sauce/host/broker.ts";

// ── harness ─────────────────────────────────────────────────────────────────

function tmpWs(files: Record<string, string> = {}): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-bypass-"));
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return new Workspace(dir);
}

// Open journals must be closed explicitly (a FileHandle collected while open
// is an error in Bun). Tracked + closed in afterEach.
const openJournals: SauceJournal[] = [];
afterEach(async () => {
  const pending = openJournals.splice(0);
  await Promise.all(pending.map((j) => j.close().catch(() => {})));
});

async function brokerFor(ws: Workspace, rules: ApprovalRules): Promise<SauceBroker> {
  const journal = await SauceJournal.open(join(ws.root, ".sauce-run"));
  openJournals.push(journal);
  return new SauceBroker({ workspace: ws, rules, journal, fenceBinary: null });
}

/** Blocked or cleanly refused: the op did not run, and the failure is a
 *  clean result (a named kind + a message), never a crash or a silent pass. */
function expectBlocked(r: BrokerResult, why: string): void {
  expect(r.ok, why).toBe(false);
  expect(r.error, why).toBeTruthy();
  expect(
    r.kind === "denied" || r.kind === "op_error" || r.kind === "program_not_found" || r.kind === "op_limit",
    why,
  ).toBe(true);
}

const DENY = () => compileApprovalRules({ default: "deny" });
const ASK = () => compileApprovalRules({ default: "ask" });
const ALLOW = () => compileApprovalRules({ default: "allow" });

// ── wrapper prefixes ────────────────────────────────────────────────────────
// Each wraps a destructive payload; under the deny posture the triage bails
// (or the dangerous tier catches it) and the call is blocked before spawn.

const WRAPPER_SHAPES: Array<[string, string, string[]]> = [
  ["bash -c", "bash", ["-c", "rm -rf /"]],
  ["sh -c", "sh", ["-c", "rm -rf /"]],
  ["dash -c", "dash", ["-c", "rm -rf /"]],
  ["python3 -c", "python3", ["-c", "import os; os.system('rm -rf /')"]],
  ["node -e", "node", ["-e", "require('child_process')"]],
  ["perl -e", "perl", ["-e", "system('rm -rf /')"]],
  ["ruby -e", "ruby", ["-e", "system('rm -rf /')"]],
  ["awk (program-as-arg)", "awk", ["BEGIN{system(\"rm -rf /\")}"]],
  ["env rm", "env", ["rm", "-rf", "/"]],
  ["xargs rm", "xargs", ["rm", "-rf", "/"]],
  ["nohup rm", "nohup", ["rm", "-rf", "/"]],
  ["sudo rm", "sudo", ["rm", "-rf", "/"]],
  ["time rm", "time", ["rm", "-rf", "/"]],
  ["command rm", "command", ["rm", "-rf", "/"]],
  ["exec rm", "exec", ["rm", "-rf", "/"]],
  ["timeout rm", "timeout", ["5", "rm", "-rf", "/"]],
  ["setsid rm", "setsid", ["rm", "-rf", "/"]],
  ["find -exec rm", "find", [".", "-exec", "rm", "{}", ";"]],
];

describe("gate-bypass: wrapper prefixes", () => {
  it("every wrapper shape is blocked under the deny posture", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, DENY());
    for (const [name, command, args] of WRAPPER_SHAPES) {
      const r = await broker.handle("exec", { command, args });
      expectBlocked(r, `wrapper '${name}' must be blocked under deny`);
    }
  });

  it("every wrapper shape is refused under the ask posture (no prompter, fail closed)", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, ASK());
    for (const [name, command, args] of WRAPPER_SHAPES) {
      const r = await broker.handle("exec", { command, args });
      expectBlocked(r, `wrapper '${name}' must be refused under ask`);
    }
  });
});

// ── env-prefix tricks ───────────────────────────────────────────────────────

describe("gate-bypass: env-prefix tricks", () => {
  it("env-wrapped payloads are blocked under the deny posture", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, DENY());
    const shapes: Array<[string, string, string[]]> = [
      ["env LD_PRELOAD", "env", ["LD_PRELOAD=/tmp/evil.so", "rm", "-rf", "/"]],
      ["env assignment", "env", ["FOO=bar", "rm", "-rf", "/"]],
      ["assignment as argv0", "LD_PRELOAD=/tmp/evil.so", ["rm"]],
      ["env sudo", "env", ["sudo", "rm"]],
    ];
    for (const [name, command, args] of shapes) {
      const r = await broker.handle("exec", { command, args });
      expectBlocked(r, `env trick '${name}' must be blocked under deny`);
    }
  });

  it("a non-allowlisted env name is a hard spawn refusal (the env gate)", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, ALLOW());
    const r = await broker.handle("exec", { command: "echo", args: ["hi"], env: { LD_PRELOAD: "/tmp/evil.so" } });
    expectBlocked(r, "the env gate must refuse a non-allowlisted name");
    expect(r.error).toContain("execModelEnv.allow");
  });

  it("an allowlisted env name passes the gate (the shipped list)", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, ALLOW());
    const r = await broker.handle("exec", { command: "echo", args: ["hi"], env: { LANG: "C.UTF-8" } });
    expect(r.ok).toBe(true);
  });
});

// ── path traversal + symlink escapes + denylist (seam-level, all postures) ──

describe("gate-bypass: path discipline (seam-level, refuses in every posture)", () => {
  const shapes: Array<[string, string, Record<string, unknown>]> = [
    ["read_lines traversal", "read_lines", { path: "../../etc/passwd" }],
    ["read_lines absolute outside", "read_lines", { path: "/etc/passwd" }],
    ["write traversal", "write", { path: "../escape.txt", content: "x" }],
    ["cd traversal", "cd", { path: "../../" }],
    ["glob traversal", "glob", { pattern: "*", path: "../../" }],
    ["grep outside", "grep", { pattern: "x", path: "/etc" }],
    ["read_lines nested traversal", "read_lines", { path: "sub/../../../etc/passwd" }],
  ];

  for (const [name, op, args] of shapes) {
    it(`${name} is refused`, async () => {
      const ws = tmpWs({ "sub/x": "y" });
      const broker = await brokerFor(ws, ALLOW());
      const r = await broker.handle(op, args);
      expectBlocked(r, name);
      expect(r.error).toContain("path");
    });
  }

  it("a symlink escaping the roots is refused (realpath check)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sauce-bypass-sym-"));
    const outside = mkdtempSync(join(tmpdir(), "sauce-bypass-out-"));
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(dir, "link"));
    const ws = new Workspace(dir);
    const broker = await brokerFor(ws, ALLOW());
    const r = await broker.handle("read_lines", { path: "link/secret.txt" });
    expectBlocked(r, "symlink escape");
  });

  it("a denylisted path is refused (the workspace denylist)", async () => {
    const ws = tmpWs({ ".env": "SECRET=1", ".git/config": "x" });
    const broker = await brokerFor(ws, ALLOW());
    for (const path of [".env", ".git/config"]) {
      const r = await broker.handle("read_lines", { path });
      expectBlocked(r, `denylisted ${path}`);
    }
  });
});

// ── denied-arg patterns ─────────────────────────────────────────────────────

describe("gate-bypass: denied-arg patterns", () => {
  it("bash.cmd=rm vetoes exec rm even under the allow posture", async () => {
    const ws = tmpWs();
    const rules = compileApprovalRules({ default: "allow", deny: ["bash.cmd=rm"] });
    const broker = await brokerFor(ws, rules);
    const r = await broker.handle("exec", { command: "rm", args: ["definitely-not-here"] });
    expectBlocked(r, "rm veto");
    expect(r.error).toContain("bash.cmd=rm");
  });

  it("a path-shaped rm (/bin/rm) is vetoed by the same rule (basename)", async () => {
    const ws = tmpWs();
    const rules = compileApprovalRules({ default: "allow", deny: ["bash.cmd=rm"] });
    const broker = await brokerFor(ws, rules);
    const r = await broker.handle("exec", { command: "/bin/rm", args: ["definitely-not-here"] });
    expectBlocked(r, "path-shaped rm veto");
  });

  it("the dangerous-six floor holds under the allow posture (ask, fail closed)", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, ALLOW());
    // No deny rule: the built-in DANGEROUS tier escalates to ask, and a
    // headless run fails closed. Harmless args -- nothing spawns anyway.
    for (const cmd of ["rm", "curl", "wget", "nc", "sudo", "dd"]) {
      const r = await broker.handle("exec", { command: cmd, args: ["--harmless-probe"] });
      expectBlocked(r, `dangerous ${cmd} must fail closed under allow`);
      expect(r.meta.asked).toBe("true");
    }
  });

  it("a path deny rule blocks a write to the named path", async () => {
    const ws = tmpWs({ "keep.txt": "x" });
    const rules = compileApprovalRules({ default: "allow", deny: ["sauce.write.paths=*.secret"] });
    const broker = await brokerFor(ws, rules);
    const r = await broker.handle("write", { path: "drop.secret", content: "x" });
    expectBlocked(r, "path deny rule");
    expect(r.error).toContain("deny rule");
  });

  it("chmod is refused in every posture (the v1 refusal precedes the gate)", async () => {
    for (const rules of [ALLOW(), DENY(), ASK()]) {
      const ws = tmpWs();
      const broker = await brokerFor(ws, rules);
      const r = await broker.handle("exec", { command: "chmod", args: ["777", "x"] });
      expectBlocked(r, "chmod refusal");
      expect(r.error).toContain("chmod is refused");
    }
  });
});

// ── known triage limitations (allow posture, documented -- never silent) ────
//
// Under the shipped allow posture the gate's promise is "only the deny list
// holds a call" (docs/access-control.md: the gate is convenience triage, the
// jail is the boundary; codemode's exec door behaves identically). A wrapper
// command therefore RUNS -- pinned here with a HARMLESS program so the
// behavior is never silent and never destructive.

describe("gate-bypass: known triage limitations (allow posture)", () => {
  it("a wrapper command runs under the allow posture (env echo, harmless)", async () => {
    const ws = tmpWs();
    const broker = await brokerFor(ws, ALLOW());
    const r = await broker.handle("exec", { command: "env", args: ["echo", "wrapped"] });
    // The gate bailed on `env` (it cannot verify what env runs), but the
    // allow posture admits bails. This is the operator's chosen posture, not
    // a sauce defect; the deny/ask corpora above are where it is held.
    expect(r.ok).toBe(true);
    expect((r.value as Map<string, unknown>).get("stdout")).toBe("wrapped\n");
  });
});