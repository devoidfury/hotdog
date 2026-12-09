// access.ts: the named rule-set loader -- strict-JSON discipline, selection
// precedence, profile list overrides, and the failure posture. Pure layer
// over the COMMITTED fixtures in tests/fixtures/access/: a test never reads
// or writes the user's real config, and the fixtures are the exact bytes the
// line/column pins assert on.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@core/error.ts";
import {
  readAccessRuleSet,
  resolveAccessRules,
  ACCESS_SUBPATH,
  type AccessFinding,
} from "@utils/approvals/access.ts";
import { compileApprovalRules, decide } from "@utils/approvals/rules.ts";
import { extractTargets } from "@utils/approvals/index.ts";
import { Workspace } from "@utils/workspace.ts";

const FIXTURES = join(import.meta.dir, "../../fixtures/access");

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const problems = (findings: AccessFinding[]): AccessFinding[] =>
  findings.filter((f) => f.severity === "problem");

describe("readAccessRuleSet: happy paths (each mode, each list)", () => {
  it("loads the deny-mode set: mode + allow list, absent lists default to empty", () => {
    const load = readAccessRuleSet(FIXTURES, "strict");
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.set).toEqual({ mode: "deny", allow: ["bash.cmd=git"], ask: [], deny: [] });
  });

  it("loads the ask-mode set with all three lists present", () => {
    const load = readAccessRuleSet(FIXTURES, "team");
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.set).toEqual({
      mode: "ask",
      allow: ["bash.cmd=git"],
      ask: ["bash.cmd=make"],
      deny: ["bash.cmd=rm"],
    });
  });

  it("loads the allow-mode set with no lists at all (absent = empty, never an error)", () => {
    const load = readAccessRuleSet(FIXTURES, "open");
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.set).toEqual({ mode: "allow", allow: [], ask: [], deny: [] });
  });
});

describe("readAccessRuleSet: strict JSON, refused never guessed", () => {
  it("refuses a trailing comma with a located finding (the manifest discipline)", () => {
    const load = readAccessRuleSet(FIXTURES, "broken");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.message).toContain("not valid strict JSON");
    // The fixture's trailing comma sits before the `]` on line 3; the locator
    // points at the token that violates the grammar.
    expect(p[0]!.line).toBe(3);
    expect(p[0]!.column).toBe(28);
    expect(p[0]!.file?.endsWith("broken.json")).toBe(true);
  });

  it("refuses a comment with a located finding (strict JSON, the manifest discipline)", () => {
    const load = readAccessRuleSet(FIXTURES, "comment");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.message).toContain("not valid strict JSON");
    expect(p[0]!.line).toBe(2);
    expect(p[0]!.column).toBe(3);
  });

  it("refuses a root that is not an object", () => {
    const load = readAccessRuleSet(FIXTURES, "not-object");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(problems(load.findings)[0]?.message).toContain("must be a JSON object");
  });

  it("reports an unreadable file (a directory in the file's place) as unreadable, not missing", () => {
    // A directory named <name>.json is the honest non-ENOENT read failure:
    // the diagnostic must say unreadable, never claim the file is missing.
    const dir = mkdtempSync(join(tmpdir(), "hotdog-access-eisdir-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "weird.json"));
    const load = readAccessRuleSet(dir, "weird");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(problems(load.findings)[0]?.message).toContain("unreadable");
  });

  it("refuses a name that is not a file stem (path safety: the name is joined onto the dir)", () => {
    for (const bad of ["../evil", "a/b", "..", "...", "", "a b", "x".repeat(65)]) {
      const load = readAccessRuleSet(FIXTURES, bad);
      expect(load.ok, bad).toBe(false);
      if (load.ok) continue;
      expect(problems(load.findings)[0]?.message).toContain("not a valid file stem");
    }
  });

  it("refuses a missing file by name", () => {
    const load = readAccessRuleSet(FIXTURES, "no-such-set");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(problems(load.findings)[0]?.message).toContain("rule-set file not found");
  });

  it("refuses an unknown field (a file is a complete artifact, not an overlay)", () => {
    const load = readAccessRuleSet(FIXTURES, "unknown-field");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("allows");
    expect(p[0]!.message).toContain("unknown field");
    expect(p[0]!.line).toBe(3);
  });

  it("refuses wrong types on every field it can see", () => {
    const load = readAccessRuleSet(FIXTURES, "wrong-type");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p.map((f) => f.field).sort()).toEqual(["allow", "mode"]);
    expect(p.find((f) => f.field === "mode")!.message).toContain('must be "ask", "allow" or "deny"');
    expect(p.find((f) => f.field === "allow")!.message).toContain("array of rule strings");
  });

  it("refuses a rule entry that does not compile, naming the field and index", () => {
    const load = readAccessRuleSet(FIXTURES, "bad-rule");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("allow[0]");
    expect(p[0]!.message).toContain("userGate rule must be");
  });

  it("refuses a duplicate key (two truths for one field)", () => {
    const load = readAccessRuleSet(FIXTURES, "dup-key");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("mode");
    expect(p[0]!.message).toContain("duplicate field");
    expect(p[0]!.line).toBe(3);
  });

  it("refuses an unknown mode value", () => {
    const load = readAccessRuleSet(FIXTURES, "bad-mode");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("mode");
    expect(p[0]!.message).toContain('must be "ask", "allow" or "deny"');
    expect(p[0]!.message).toContain('"strict"');
  });

  it("refuses a set with no mode (the file declares its own posture)", () => {
    const load = readAccessRuleSet(FIXTURES, "missing-mode");
    expect(load.ok).toBe(false);
    if (load.ok) return;
    const p = problems(load.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("mode");
    expect(p[0]!.message).toContain("mode is required");
  });
});

describe("resolveAccessRules: selection precedence", () => {
  const inline = { default: "ask" as const, allow: ["bash.cmd=git"] };

  it("no selection: the inline block governs, untouched (current behavior)", () => {
    const res = resolveAccessRules({ block: { ...inline }, accessDir: FIXTURES });
    expect(res.source).toBe("inline");
    expect(res.findings).toEqual([]);
    expect(res.rules).toEqual(compileApprovalRules({ ...inline }));
    // The save path is honest exactly here: the block IS the decision.
    expect(res.pureInline).toBe(true);
  });

  it("the main config's accessRules selects the set: mode + lists come from the file", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict" },
      accessDir: FIXTURES,
    });
    expect(res.source).toBe("ruleset strict");
    expect(res.findings).toEqual([]);
    expect(res.rules.default).toBe("deny");
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=git"]);
    expect(res.rules.allow[0]?.source).toBe("userGate.allow");
    expect(res.pureInline).toBe(false);
  });

  it("the profile selection wins over the main config when both are present", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "team" },
      accessDir: FIXTURES,
      profileSelection: "strict",
    });
    // strict (deny) beats team (ask): the profile layer wins outright, the
    // main config's set is not merged in.
    expect(res.source).toBe("ruleset strict");
    expect(res.rules.default).toBe("deny");
  });

  it("a profile selection that cannot be read is ignored loudly; the block's selection governs", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "team" },
      accessDir: FIXTURES,
      profileSelection: 42,
    });
    expect(res.source).toBe("ruleset team");
    expect(res.rules.default).toBe("ask");
    const p = problems(res.findings);
    expect(p).toHaveLength(1);
    expect(p[0]!.field).toBe("profile accessRules");
    expect(p[0]!.message).toContain("ignored");
  });

  it("a block selection that cannot be read is ignored loudly; no set loads", () => {
    const res = resolveAccessRules({
      block: { default: "ask", accessRules: 7 as never },
      accessDir: FIXTURES,
    });
    expect(res.source).toBe("inline");
    expect(res.rules.default).toBe("ask");
    expect(problems(res.findings)).toHaveLength(1);
  });

  it("an unreadable selection name takes the failure posture (it is readable but unhonorable)", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "../evil" },
      accessDir: FIXTURES,
    });
    expect(res.rules.default).toBe("deny");
    expect(res.source).toBe("fallback (ruleset ../evil refused)");
    expect(problems(res.findings).some((f) => f.message.includes("not a valid file stem"))).toBe(true);
    expect(problems(res.findings).some((f) => f.message.includes("most restrictive fallback"))).toBe(true);
  });

  it("a missing set file refuses the set and falls back to deny over the inline lists", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "nope", deny: ["bash.cmd=rm"] },
      accessDir: FIXTURES,
    });
    expect(res.rules.default).toBe("deny");
    // The user's own words survive the fallback: the inline deny still binds.
    expect(res.rules.deny.map((r) => r.raw)).toEqual(["bash.cmd=rm"]);
    expect(res.source).toContain("fallback");
    expect(problems(res.findings).some((f) => f.message.includes("not found"))).toBe(true);
  });

  it("a broken set file refuses the set: the file's findings travel with the fallback", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "broken" },
      accessDir: FIXTURES,
    });
    expect(res.rules.default).toBe("deny");
    expect(res.source).toBe("fallback (ruleset broken refused)");
    const p = problems(res.findings);
    expect(p.some((f) => f.message.includes("not valid strict JSON"))).toBe(true);
    expect(p.some((f) => f.message.includes("most restrictive fallback"))).toBe(true);
    expect(res.pureInline).toBe(false);
  });

  it("a selection with no resolvable config dir is a problem finding + the fallback", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict" },
      accessDir: null,
    });
    expect(res.rules.default).toBe("deny");
    expect(problems(res.findings).some((f) => f.message.includes("config dir is unresolvable"))).toBe(true);
  });

  it("a cleanly loaded set REPLACES non-empty inline lists, with a warning that says so", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict", allow: ["bash.cmd=make"], deny: ["bash.cmd=rm"] },
      accessDir: FIXTURES,
    });
    expect(res.source).toBe("ruleset strict");
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=git"]);
    expect(res.rules.deny).toEqual([]);
    const w = res.findings.find((f) => f.severity === "warning");
    expect(w?.message).toContain("replaces the inline userGate.allow/deny");
  });
});

describe("resolveAccessRules: profile list overrides", () => {
  it("the profile's allow REPLACES the set's allow (the power-user lever)", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict" },
      accessDir: FIXTURES,
      profileOverrides: { allow: ["bash.cmd=make"] },
    });
    expect(res.rules.default).toBe("deny");
    // Replace, not append: git is GONE because the override replaced the list.
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=make"]);
  });

  it("overrides apply on top of the fallback too (inline lists survive a broken set)", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "broken", allow: ["bash.cmd=ls"] },
      accessDir: FIXTURES,
      profileOverrides: { deny: ["bash.cmd=rm"] },
    });
    expect(res.rules.default).toBe("deny");
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=ls"]);
    expect(res.rules.deny.map((r) => r.raw)).toEqual(["bash.cmd=rm"]);
  });

  it("an override with no selection replaces the inline list (uniform semantics)", () => {
    const res = resolveAccessRules({
      block: { default: "ask", allow: ["bash.cmd=git"] },
      accessDir: FIXTURES,
      profileOverrides: { allow: ["bash.cmd=make"] },
    });
    // The label names what replaced what: "inline" alone would claim the block
    // decided a list the profile swapped (the same understatement pureInline
    // below already refuses to make).
    expect(res.source).toBe("profile accessAllow over inline");
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=make"]);
    // A profile override replaces the inline list, so the save path (which
    // writes the inline list) is no longer faithful either.
    expect(res.pureInline).toBe(false);
  });

  it("an override that displaces a non-empty list warns, and the source names it", () => {
    // The design's rule for this surface is that a replaced list is never
    // dropped quietly; the set-replacement warning is the beat. An override
    // that swaps a curated list gets the same warning and the same log
    // surface (the gate logs findings at boot), and the source stops claiming
    // "inline" for rules the profile decided.
    const res = resolveAccessRules({
      block: { default: "ask", allow: ["bash.cmd=git"], deny: ["bash.cmd=rm"] },
      accessDir: FIXTURES,
      profileOverrides: { allow: ["bash.cmd=make"], deny: [] },
    });
    const w = res.findings.find((f) => f.severity === "warning");
    expect(w?.message).toContain("accessAllow/accessDeny");
    expect(w?.message).toContain("userGate.allow/deny");
    expect(w?.message).toContain("allow: 1, deny: 1");
    expect(res.source).toBe("profile accessAllow/accessDeny over inline");

    // Control: displacing an EMPTY list drops nothing, so there is no warning
    // to give -- but the source still names the override, because the rules
    // are no longer the inline block's.
    const quiet = resolveAccessRules({
      block: { default: "ask" },
      accessDir: FIXTURES,
      profileOverrides: { allow: ["bash.cmd=make"] },
    });
    expect(quiet.findings.find((f) => f.severity === "warning")).toBeUndefined();
    expect(quiet.source).toBe("profile accessAllow over inline");
  });

  it("a non-array override is ignored loudly; the effective list stands", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict" },
      accessDir: FIXTURES,
      profileOverrides: { allow: "bash.cmd=make" as never },
    });
    expect(res.rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=git"]);
    expect(problems(res.findings).some((f) => f.message.includes("must be an array"))).toBe(true);
  });

  it("a malformed override ENTRY fails closed exactly like a malformed inline rule", () => {
    expect(() =>
      resolveAccessRules({
        block: { default: "allow", accessRules: "strict" },
        accessDir: FIXTURES,
        profileOverrides: { allow: ["bash.cmd="] },
      }),
    ).toThrow(ConfigError);
  });
});

describe("the power-user case end-to-end through decide()", () => {
  // The design's owner case: deny mode plus one allow rule equals exactly one
  // command. The set is the whole config; the matrix does the rest.
  const ws = new Workspace("/ws");
  const decideText = (rules: ReturnType<typeof compileApprovalRules>, command: string) => {
    const call = extractTargets("bash", { command }, ws, rules);
    return decide(call, rules);
  };

  it("deny mode + one allow rule: exactly the named command runs by rule, everything else denies", () => {
    const res = resolveAccessRules({
      block: { default: "allow" },
      accessDir: FIXTURES,
      profileSelection: "strict",
    });
    const rules = res.rules;
    expect(rules.default).toBe("deny");
    expect(rules.allow).toHaveLength(1);

    // The one command: allowed BY THE RULE, provenance naming the user's list.
    const git = decideText(rules, "git status");
    expect(git.verdict).toBe("allow");
    expect(git.matched).toEqual(["bash.cmd=git"]);
    expect(git.matchedRules?.[0]?.source).toBe("userGate.allow");

    // Any other command: the mode default denies, with the allow-line fix.
    const make = decideText(rules, "make build");
    expect(make.verdict).toBe("deny");
    expect(make.deniedBy).toBe("default");

    // The built-in tiers ride the design's deny-mode row (not the allow list):
    // the safe set runs, the dangerous six prompt.
    const ls = decideText(rules, "ls");
    expect(ls.verdict).toBe("allow");
    expect(ls.builtin).toBe("safe");
    const rm = decideText(rules, "rm -rf /tmp/x");
    expect(rm.verdict).toBe("ask");
    expect(rm.builtin).toBe("dangerous");
  });

  it("the profile override replaces the set's allow: the set's one command stops being allowed", () => {
    const res = resolveAccessRules({
      block: { default: "allow", accessRules: "strict" },
      accessDir: FIXTURES,
      profileOverrides: { allow: ["bash.cmd=make"] },
    });
    const rules = res.rules;
    expect(rules.default).toBe("deny");
    expect(rules.allow.map((r) => r.raw)).toEqual(["bash.cmd=make"]);
    // The override's command runs by rule...
    const make = decideText(rules, "make build");
    expect(make.verdict).toBe("allow");
    expect(make.matched).toEqual(["bash.cmd=make"]);
    // ...and the SET's only allow (git) is gone: replace, not append, so git
    // falls to the mode default and denies.
    const git = decideText(rules, "git status");
    expect(git.verdict).toBe("deny");
    expect(git.deniedBy).toBe("default");
  });
});

describe("ACCESS_SUBPATH", () => {
  it("is the fixed 'access' subdirectory of the config dir", () => {
    expect(ACCESS_SUBPATH).toBe("access");
  });
});