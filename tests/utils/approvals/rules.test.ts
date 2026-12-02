// Approval rule engine: precedence truth table, grammar validation, and the
// Workspace-dialect path matching (absolute AND root-relative). Pure layer --
// no UI, no filesystem.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { ConfigError } from "@core/error.ts";
import {
  compileApprovalRules,
  decide,
  parseRule,
  SHIPPED_DENY_RULES,
  type ApprovalCall,
  type ApprovalTarget,
  type ResolvedUserGateConfig,
} from "@utils/approvals/rules.ts";

function call(
  tool: string,
  targets: ApprovalTarget[] = [],
  over: Partial<ApprovalCall> = {},
): ApprovalCall {
  return { tool, recognized: true, targets, ...over };
}

const pathTarget = (value: string, relative?: string): ApprovalTarget => ({
  param: "paths",
  value,
  ...(relative !== undefined ? { relative } : {}),
  pathy: true,
});

describe("parseRule", () => {
  it("parses tool-only and tool.param=glob entries", () => {
    expect(parseRule("bash")).toEqual({ raw: "bash", toolGlob: "bash", param: null, valueGlob: null });
    expect(parseRule("bash.cmd=git")).toEqual({
      raw: "bash.cmd=git",
      toolGlob: "bash",
      param: "cmd",
      valueGlob: "git",
    });
    expect(parseRule("mcp__*.paths=/srv/*")).toEqual({
      raw: "mcp__*.paths=/srv/*",
      toolGlob: "mcp__*",
      param: "paths",
      valueGlob: "/srv/*",
    });
  });

  it("rejects malformed entries with ConfigError (never silently ignored)", () => {
    for (const bad of ["", "   ", "bash.cmd=", ".cmd=git", "bash.=git", "=git", "!bash", "bash.cmd"]) {
      expect(() => parseRule(bad), bad).toThrow(ConfigError);
    }
    expect(() => parseRule(7 as any)).toThrow(ConfigError);
  });
});

describe("compileApprovalRules", () => {
  it("compiles empty rule lists around the resolved default", () => {
    const rules = compileApprovalRules({ default: "ask" });
    expect(rules.default).toBe("ask");
    expect(rules.allow).toEqual([]);
    expect(rules.deny).toEqual([]);
  });

  it("rejects a missing config block and a missing default (no code-side fallback)", () => {
    expect(() => compileApprovalRules(undefined as never)).toThrow(ConfigError);
    expect(() => compileApprovalRules(null as never)).toThrow(ConfigError);
    expect(() => compileApprovalRules({} as never)).toThrow(ConfigError);
  });

  it("rejects a bad default, bad tools map, and non-array lists", () => {
    expect(() => compileApprovalRules({ default: "yes" as never })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", allow: "bash" as never })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", deny: { a: 1 } as never })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", tools: [] as never })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", tools: { mcp: "path" as never } })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", tools: { mcp: [""] } })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", allow: ["nope."] })).toThrow(ConfigError);
  });
});

describe("decide precedence", () => {
  const bashGit = call("bash", [{ param: "cmd", value: "git" }]);

  it("ask is the default for a recognized tool with no rules", () => {
    expect(decide(bashGit, compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
  });

  it('userGate.default "allow" silences the ask for recognized tools', () => {
    expect(decide(bashGit, compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
  });

  it("a matching allow entry allows; a non-matching one does not", () => {
    expect(decide(bashGit, compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] })).verdict).toBe("allow");
    expect(decide(bashGit, compileApprovalRules({ default: "ask", allow: ["bash.cmd=jj"] })).verdict).toBe("ask");
    expect(decide(bashGit, compileApprovalRules({ default: "ask", allow: ["bash"] })).verdict).toBe("allow");
  });

  it("deny beats allow (same target, tool-level allow, tool-level deny)", () => {
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"], deny: ["bash.cmd=git"] });
    expect(decide(bashGit, rules).verdict).toBe("deny");

    // Tool-level allow does not rescue a param-level deny hit.
    expect(
      decide(bashGit, compileApprovalRules({ default: "ask", allow: ["bash"], deny: ["bash.cmd=git"] })).verdict,
    ).toBe("deny");
    // Tool-level deny beats tool-level allow.
    expect(
      decide(bashGit, compileApprovalRules({ default: "ask", allow: ["bash"], deny: ["bash"] })).verdict,
    ).toBe("deny");
  });

  it("a deny rule that does not match leaves the verdict alone", () => {
    const d = decide(bashGit, compileApprovalRules({ default: "allow", deny: ["bash.cmd=rm"] }));
    expect(d.verdict).toBe("allow");
  });

  it("every target must be covered: a partial allow still asks", () => {
    const two = call("bash", [
      { param: "cmd", value: "git" },
      { param: "path", value: "/ws/.env", relative: ".env", pathy: true },
    ]);
    expect(decide(two, compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] })).verdict).toBe("ask");
    expect(
      decide(two, compileApprovalRules({ default: "ask", allow: ["bash.cmd=git", "bash.path=.env*"] })).verdict,
    ).toBe("allow");
  });

  it("denyOnly targets never demand an allow but stay deny-matchable", () => {
    const targets = [
      { param: "cmd", value: "git" },
      { param: "arg", value: "--force", denyOnly: true },
    ];
    expect(decide(call("bash", targets), compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] })).verdict).toBe(
      "allow",
    );
    expect(
      decide(call("bash", targets), compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"], deny: ["bash.arg=*force*"] }))
        .verdict,
    ).toBe("deny");
  });

  it("unrecognized tools ask unless an allow entry names them", () => {
    const unknown = call("mcp__github__create", [{ param: "query", value: "hi" }], { recognized: false });
    expect(decide(unknown, compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
    // "allow" DOES rescue it: that posture's promise is "only the deny list
    // holds a call", so a newly connected MCP tool runs until something vetoes it.
    expect(decide(unknown, compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
    expect(decide(unknown, compileApprovalRules({ default: "ask", allow: ["mcp__*"] })).verdict).toBe("allow");
    expect(decide(unknown, compileApprovalRules({ default: "ask", allow: ["mcp__github__create.query=hi"] })).verdict).toBe(
      "allow",
    );
    // ...and a param-scoped allow for another value does not.
    expect(decide(unknown, compileApprovalRules({ default: "ask", allow: ["mcp__github__create.query=bye"] })).verdict).toBe(
      "ask",
    );
  });

  it("an unrecognized tool with nothing to match asks under ask, runs under allow", () => {
    const bare = call("mcp__weird__poke", [], { recognized: false });
    const d = decide(bare, compileApprovalRules({ default: "ask" }));
    expect(d.verdict).toBe("ask");
    expect(d.reasons[0]).toContain("not recognized");
    expect(decide(bare, compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
    expect(decide(bare, compileApprovalRules({ default: "deny" })).verdict).toBe("deny");
  });

  it("a recognized tool with no targets follows the default", () => {
    expect(decide(call("info"), compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
    expect(decide(call("info"), compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
  });

  it("a bail asks under ask, denies under deny, runs under allow", () => {
    const bail = call("bash", [], { bailReason: "command substitution" });
    const d = decide(bail, compileApprovalRules({ default: "ask" }));
    expect(d.verdict).toBe("ask");
    expect(d.reasons[0]).toContain("command substitution");
    expect(decide(bail, compileApprovalRules({ default: "ask", allow: ["bash"] })).verdict).toBe("allow");
    expect(decide(bail, compileApprovalRules({ default: "ask", deny: ["bash"] })).verdict).toBe("deny");
    // The allow posture is not a fallback to be talked out of by an unreadable
    // command: only a deny rule (the parsed names ride along) holds it.
    expect(decide(bail, compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
    expect(
      decide(call("bash", [{ param: "cmd", value: "curl" }], { bailReason: "x" }), compileApprovalRules({ default: "allow", deny: ["bash.cmd=curl"] }))
        .verdict,
    ).toBe("deny");
  });

  it("rules for other tools never apply", () => {
    expect(decide(bashGit, compileApprovalRules({ default: "ask", allow: ["write"] })).verdict).toBe("ask");
    expect(decide(bashGit, compileApprovalRules({ default: "ask", deny: ["write.paths=.env"] })).verdict).toBe("ask");
  });
});

describe("the three postures (the contract)", () => {
  // "allow": deny, then run. "ask": the allow list and the deny list, then ask.
  // "deny": the allow list, then block. Every withhold for a call the layer
  // could not fully read belongs to the ask/deny postures; none of them
  // outvotes an explicit trust posture.
  const cases: Array<[string, () => ApprovalCall]> = [
    [
      "a bash bail",
      () => call("bash", [{ param: "cmd", value: "bash" }], { bailReason: "'bash' is running inline code" }),
    ],
    [
      "model-authored code (bailOnToolAllow)",
      () => call("agent_browser", [{ param: "script", value: "alert(1)" }], { bailOnToolAllow: true }),
    ],
    ["an unrecognized tool", () => call("mcp__x__y", [{ param: "q", value: "1" }], { recognized: false })],
    [
      "an exec-flag shadow under a cmd-only allow",
      () =>
        call("bash", [
          { param: "cmd", value: "tar" },
          { param: "arg", value: "-c", denyOnly: true, execFlag: true },
        ]),
    ],
    ["a plain uncovered call", () => call("read", [{ param: "paths", value: "/etc/passwd", pathy: true }])],
  ];

  for (const [name, make] of cases) {
    it(`${name}: allow runs it, ask prompts it, deny blocks it`, () => {
      expect(decide(make(), compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
      expect(decide(make(), compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
      expect(decide(make(), compileApprovalRules({ default: "deny" })).verdict).toBe("deny");
    });
  }

  it("deny outranks the posture everywhere, and a covering allow lifts ask/deny", () => {
    const plain = call("read", [{ param: "paths", value: "/etc/passwd", pathy: true }]);
    for (const posture of ["allow", "ask", "deny"] as const) {
      expect(
        decide(plain, compileApprovalRules({ default: posture, deny: ["read.paths=/etc/passwd"] })).verdict,
      ).toBe("deny");
    }
    for (const posture of ["ask", "deny"] as const) {
      expect(
        decide(plain, compileApprovalRules({ default: posture, allow: ["read.paths=/etc/passwd"] })).verdict,
      ).toBe("allow");
    }
    // Under "allow" a cmd rule cannot be out-argued by a shadow either.
    const shadowed = call("bash", [
      { param: "cmd", value: "tar" },
      { param: "arg", value: "-c", denyOnly: true, execFlag: true },
    ]);
    expect(decide(shadowed, compileApprovalRules({ default: "allow", allow: ["bash.cmd=tar"] })).verdict).toBe(
      "allow",
    );
    expect(decide(shadowed, compileApprovalRules({ default: "ask", allow: ["bash.cmd=tar"] })).verdict).toBe("ask");
  });
});

describe('userGate.default "deny" (allowlist-only)', () => {
  const git = call("bash", [{ param: "cmd", value: "git" }]);

  it("blocks what the allow list does not cover, with no prompt possible", () => {
    const d = decide(git, compileApprovalRules({ default: "deny" }));
    expect(d.verdict).toBe("deny");
    expect(d.deniedBy).toBe("default");
    expect(d.reasons[0]).toContain('"deny"');
  });

  it("an allow entry still allows (tool-level and param-level)", () => {
    expect(decide(git, compileApprovalRules({ default: "deny", allow: ["bash"] })).verdict).toBe("allow");
    expect(
      decide(git, compileApprovalRules({ default: "deny", allow: ["bash.cmd=git"] })).verdict,
    ).toBe("allow");
  });

  it("deny rules still win and are reported as rule denials, not default ones", () => {
    const d = decide(
      git,
      compileApprovalRules({ default: "deny", allow: ["bash.cmd=git"], deny: ["bash.cmd=git"] }),
    );
    expect(d.verdict).toBe("deny");
    expect(d.deniedBy).toBe("rule");
  });

  it("partial coverage denies the call under an allowlist", () => {
    const two = call("bash", [
      { param: "cmd", value: "git" },
      { param: "path", value: "/ws/.env", relative: ".env", pathy: true },
    ]);
    const d = decide(two, compileApprovalRules({ default: "deny", allow: ["bash.cmd=git"] }));
    expect(d.verdict).toBe("deny");
    expect(d.deniedBy).toBe("default");
    expect(d.reasons[0]).toContain(".env");
  });

  it("unverifiable and unrecognized both deny: an allowlist does not ask", () => {
    const bail = call("bash", [], { bailReason: "command substitution" });
    const bd = decide(bail, compileApprovalRules({ default: "deny" }));
    expect(bd.verdict).toBe("deny");
    expect(bd.deniedBy).toBe("default");
    expect(bd.reasons[0]).toContain("command substitution");

    const unknown = call("mcp__x__y", [{ param: "q", value: "v" }], { recognized: false });
    const ud = decide(unknown, compileApprovalRules({ default: "deny" }));
    expect(ud.verdict).toBe("deny");
    expect(ud.deniedBy).toBe("default");
    expect(ud.reasons[0]).toContain("not recognized");
  });

  it("a recognized tool with nothing to match denies too", () => {
    expect(decide(call("info"), compileApprovalRules({ default: "deny" })).verdict).toBe("deny");
  });

  it("rejects any other default value", () => {
    expect(() => compileApprovalRules({ default: "prompt" as never })).toThrow(ConfigError);
  });
});

describe("path matching in the workspace.deny dialect", () => {
  it("matches a rule at any depth of the absolute path", () => {
    const t = call("read", [pathTarget("/home/u/project/.ssh/id_rsa")]);
    expect(decide(t, compileApprovalRules({ default: "ask", deny: ["read.paths=.ssh"] })).verdict).toBe("deny");
  });

  it("matches the root-relative form too", () => {
    const t = call("edit", [pathTarget("/ws/src/app.ts", "src/app.ts")]);
    expect(decide(t, compileApprovalRules({ default: "ask", allow: ["edit.paths=src"] })).verdict).toBe("allow");
    const outside = call("edit", [pathTarget("/ws/app.ts", "app.ts")]);
    expect(decide(outside, compileApprovalRules({ default: "ask", allow: ["edit.paths=src"] })).verdict).toBe("ask");
  });

  it("'*' stays inside one component, so 'src/*.ts' does not match nested files", () => {
    const nested = call("write", [pathTarget("/ws/src/deep/a.ts", "src/deep/a.ts")]);
    expect(decide(nested, compileApprovalRules({ default: "ask", allow: ["write.paths=src/*.ts"] })).verdict).toBe("ask");
    const direct = call("write", [pathTarget("/ws/src/a.ts", "src/a.ts")]);
    expect(decide(direct, compileApprovalRules({ default: "ask", allow: ["write.paths=src/*.ts"] })).verdict).toBe("allow");
  });

  it("non-path values match as plain globs over the whole value", () => {
    const t = call("fetch", [{ param: "url", value: "https://example.com/x" }]);
    expect(decide(t, compileApprovalRules({ default: "ask", allow: ["fetch.url=https://example.com/*"] })).verdict).toBe("allow");
    expect(decide(t, compileApprovalRules({ default: "ask", deny: ["fetch.url=*evil*"] })).verdict).toBe("ask");
  });
});

describe("decision reporting", () => {
  it("reports the matched rule lines and readable reasons", () => {
    const t = call("bash", [{ param: "cmd", value: "rm" }]);
    const d = decide(t, compileApprovalRules({ default: "ask", deny: ["bash.cmd=rm"] }));
    expect(d.matched).toEqual(["bash.cmd=rm"]);
    expect(d.reasons[0]).toContain("bash.cmd=rm");
    expect(d.reasons[0]).toContain("rm");
  });

  it("every verdict carries at least one reason", () => {
    for (const cfg of [
      { default: "ask" },
      { default: "allow" },
      { default: "ask", allow: ["bash"] },
      { default: "ask", deny: ["bash"] },
    ] as ResolvedUserGateConfig[]) {
      const d = decide(call("bash", [{ param: "cmd", value: "git" }]), compileApprovalRules(cfg));
      expect(d.reasons.length).toBeGreaterThan(0);
      expect(d.reasons[0]!.length).toBeGreaterThan(0);
    }
  });
});

describe("bailOnToolAllow (agent_browser evaluate)", () => {
  const scriptTarget = { param: "script", value: "alert(1)" } as const;
  const evaluate = () =>
    call("agent_browser", [scriptTarget], { bailOnToolAllow: true });

  it("a tool-level allow does NOT admit it", () => {
    const d = decide(evaluate(), compileApprovalRules({ default: "ask", allow: ["agent_browser"] }));
    expect(d.verdict).toBe("ask");
    expect(d.reasons[0]).toContain("not consent");
  });

  it("an explicit script param rule DOES admit it", () => {
    const d = decide(
      evaluate(),
      compileApprovalRules({ default: "ask", allow: ["agent_browser.script=alert(*)"] }),
    );
    expect(d.verdict).toBe("allow");
    expect(d.matched).toEqual(["agent_browser.script=alert(*)"]);
  });

  it('the "allow" posture outvotes the guard: deny is the only thing that holds it there', () => {
    expect(decide(evaluate(), compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
    expect(
      decide(evaluate(), compileApprovalRules({ default: "allow", deny: ["agent_browser"] })).verdict,
    ).toBe("deny");
    // Under "ask" the guard is fully armed: a tool-level grant and the
    // unmatched posture both leave the call at the prompt.
    expect(decide(evaluate(), compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
  });

  it("under the allowlist default it denies", () => {
    const d = decide(evaluate(), compileApprovalRules({ default: "deny" }));
    expect(d.verdict).toBe("deny");
    expect(d.deniedBy).toBe("default");
  });

  it("deny rules still win over everything", () => {
    const byTool = decide(evaluate(), compileApprovalRules({ default: "ask", deny: ["agent_browser"] }));
    expect(byTool.verdict).toBe("deny");
    expect(byTool.deniedBy).toBe("rule");
    const byScript = decide(
      evaluate(),
      compileApprovalRules({ default: "allow", deny: ["agent_browser.script=alert(*)"], allow: ["agent_browser.script=alert(1)"] }),
    );
    expect(byScript.verdict).toBe("deny");
  });

  it("ordinary agent_browser calls keep normal tool-level semantics", () => {
    const open = call("agent_browser", [{ param: "url", value: "https://example.com/" }]);
    expect(decide(open, compileApprovalRules({ default: "ask", allow: ["agent_browser"] })).verdict).toBe("allow");
  });
});

describe("flag-value demotion (item 3: an allow the flags outrun)", () => {
  const shadowed = (shadow: ApprovalTarget) => [
    { param: "cmd", value: "git" },
    shadow,
  ];

  it("an execFlag arg shadow demotes a tool-level allow to ask", () => {
    const d = decide(
      call("bash", shadowed({ param: "arg", value: "--rcfile=evil", denyOnly: true, execFlag: true })),
      compileApprovalRules({ default: "ask", allow: ["bash"] }),
    );
    expect(d.verdict).toBe("ask");
    expect(d.reasons.join(" ")).toContain("flag value cannot be verified");
    expect(d.matched).toEqual(["bash"]);
  });

  it('a bare "=" in an arg is NOT a shadow: no demotion without execFlag', () => {
    // The regression pin: matching any arg containing `=` held every glued
    // DATA flag (`--color=auto`, `--format=%h`) at the prompt forever.
    const d = decide(
      call("bash", shadowed({ param: "arg", value: "core.pager=cat", denyOnly: true })),
      compileApprovalRules({ default: "ask", allow: ["bash"] }),
    );
    expect(d.verdict).toBe("allow");
  });

  it("an execFlag-marked shadow demotes a cmd-only coverage", () => {
    const d = decide(
      call("bash", shadowed({ param: "arg", value: "-c", denyOnly: true, execFlag: true })),
      compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] }),
    );
    expect(d.verdict).toBe("ask");
    expect(d.reasons.join(" ")).toContain("flag value cannot be verified");
    expect(d.matchedRules?.map((r) => r.raw)).toEqual(["bash.cmd=git"]);
  });

  it("a param rule naming the shadow's exact value lifts the tool-level demotion", () => {
    // The config line the prompt prints for an env shadow, adopted verbatim,
    // must actually lift it: consent that names the value IS informed consent.
    const d = decide(
      call("bash", [
        { param: "cmd", value: "git" },
        { param: "env", value: "NODE_OPTIONS=--require ./p.js", denyOnly: true, execFlag: true },
      ]),
      compileApprovalRules({ default: "ask", allow: ["bash", "bash.env=NODE_OPTIONS=--require ./p.js"] }),
    );
    expect(d.verdict).toBe("allow");
  });

  it("a non-cmd param rule is informed consent: no demotion", () => {
    const d = decide(
      call("bash", [
        { param: "cmd", value: "tar" },
        { param: "path", value: "/tmp/out.cpio", pathy: true },
        { param: "arg", value: "--output=/tmp/out.cpio", denyOnly: true },
      ]),
      compileApprovalRules({ default: "ask", allow: ["bash.cmd=tar", "bash.path=/tmp/out.cpio"] }),
    );
    expect(d.verdict).toBe("allow");
  });

  it("a default-posture allow is not a rule and keeps its allow (scoped to rule-driven allows)", () => {
    const d = decide(
      call("bash", shadowed({ param: "arg", value: "-c", denyOnly: true, execFlag: true })),
      compileApprovalRules({ default: "allow" }),
    );
    expect(d.verdict).toBe("allow");
  });

  it("an execFlag env shadow demotes the same way; a data assignment does not", () => {
    // The mark, not the param name, is what decides: a command-position
    // assignment of LD_PRELOAD is an exec shadow, `CI=true` is data.
    const preloaded = call(
      "bash",
      shadowed({ param: "env", value: "LD_PRELOAD=/tmp/e.so", denyOnly: true, execFlag: true }),
    );
    expect(decide(preloaded, compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] })).verdict).toBe("ask");
    expect(
      decide(preloaded, compileApprovalRules({ default: "ask", allow: ["bash.cmd=git", "bash.env=LD_PRELOAD=*"] }))
        .verdict,
    ).toBe("allow");
    expect(
      decide(
        call("bash", shadowed({ param: "env", value: "CI=true", denyOnly: true })),
        compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] }),
      ).verdict,
    ).toBe("allow");
  });

  it("a call whose every target is deny-matchable demands no rule", () => {
    // An assignments-only segment runs no program.
    const d = decide(
      call("bash", [{ param: "env", value: "FOO=x", denyOnly: true }]),
      compileApprovalRules({ default: "ask" }),
    );
    expect(d.verdict).toBe("allow");
    expect(d.reasons.join(" ")).toContain("no target in this call demands an allow rule");
  });

  it("deny outranks the demotion, and bailOnToolAllow calls are untouched by it", () => {
    const d = decide(
      call("bash", shadowed({ param: "arg", value: "-c", denyOnly: true, execFlag: true })),
      compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"], deny: ["bash.cmd=git"] }),
    );
    expect(d.verdict).toBe("deny");
    // script target, no arg shadow: the param-rule allow stands.
    expect(
      decide(
        call("codemode", [{ param: "script", value: "return 1" }], { bailOnToolAllow: true }),
        compileApprovalRules({ default: "ask", allow: ["codemode.script=return 1"] }),
      ).verdict,
    ).toBe("allow");
  });
});

describe("conversational tools (item 6: no prompt-about-a-prompt)", () => {
  const question = () => call("question", [], { recognized: false });

  it("allows question under every posture, with its own reason", () => {
    for (const posture of ["ask", "allow", "deny"] as const) {
      const d = decide(question(), compileApprovalRules({ default: posture }));
      expect(d.verdict, posture).toBe("allow");
      expect(d.reasons[0]).toContain("conversational tool, no side-effect surface");
      expect(d.matchedRules).toBeUndefined();
    }
  });

  it("a deny rule still vetoes it (deny floors win first)", () => {
    const d = decide(question(), compileApprovalRules({ default: "allow", deny: ["question"] }));
    expect(d.verdict).toBe("deny");
    expect(d.deniedBy).toBe("rule");
  });

  it("work-spawners stay gated under ask/deny: they act, they do not ask", () => {
    for (const tool of ["delegate_task", "handoff"]) {
      expect(decide(call(tool, [], { recognized: false }), compileApprovalRules({ default: "ask" })).verdict).toBe("ask");
      expect(decide(call(tool, [], { recognized: false }), compileApprovalRules({ default: "deny" })).verdict).toBe("deny");
      // The exemption is `question`'s alone; under the trust posture these run
      // because that posture runs everything the deny list does not name.
      expect(decide(call(tool, [], { recognized: false }), compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
      expect(decide(call(tool, [], { recognized: false }), compileApprovalRules({ default: "allow", deny: ["delegate_task", "handoff"] })).verdict).toBe("deny");
    }
  });

  it("a malformed call bails before the conversational exemption (ask/deny postures)", () => {
    const malformed = () => call("question", [], { recognized: false, bailReason: "not valid JSON" });
    const d = decide(malformed(), compileApprovalRules({ default: "ask" }));
    expect(d.verdict).toBe("ask");
    expect(d.reasons[0]).toContain("not valid JSON");
    expect(decide(malformed(), compileApprovalRules({ default: "deny" })).verdict).toBe("deny");
    // Under "allow" there is nothing to bail past: the posture runs it, and the
    // tool itself rejects the garbage arguments.
    expect(decide(malformed(), compileApprovalRules({ default: "allow" })).verdict).toBe("allow");
  });
});

describe("provenance (item 9: every verdict names its owner)", () => {
  it("compileApprovalRules labels each rule list", () => {
    const rules = compileApprovalRules({
      default: "ask",
      allow: ["bash.cmd=git"],
      deny: ["bash.cmd=rm", "bash.cmd=mytool"],
    });
    expect(rules.allow[0]?.source).toBe("userGate.allow");
    expect(rules.deny[0]?.source).toBe("shipped-default");
    expect(rules.deny[1]?.source).toBe("userGate.deny");
  });

  it("SHIPPED_DENY_RULES mirrors the userGate.deny schema default in extension.json", () => {
    const extPath = new URL("../../../src/extensions/user-gate/extension.json", import.meta.url);
    const ext = JSON.parse(readFileSync(extPath, "utf8"));
    const schemaDefault = ext.configSchema.userGate.properties.deny.default as string[];
    expect([...SHIPPED_DENY_RULES]).toEqual(schemaDefault);
  });

  it("decide hands back the matched rule objects, shipped list included", () => {
    const rm = call("bash", [{ param: "cmd", value: "rm" }]);
    // The shipped six (as production passes them): provenance says "shipped-default".
    const shipped = compileApprovalRules({ default: "allow", deny: [...SHIPPED_DENY_RULES] });
    const d = decide(rm, shipped);
    expect(d.verdict).toBe("deny");
    expect(d.matched).toEqual(["bash.cmd=rm"]);
    expect(d.matchedRules?.[0]).toMatchObject({ raw: "bash.cmd=rm", source: "shipped-default" });
    // An allow names its config layer.
    const a = decide(rm, compileApprovalRules({ default: "ask", allow: ["bash.cmd=rm"] }));
    expect(a.verdict).toBe("allow");
    expect(a.matchedRules?.[0]?.source).toBe("userGate.allow");
    // A posture allow came from no rule.
    const p = decide(rm, compileApprovalRules({ default: "allow" }));
    expect(p.matchedRules).toBeUndefined();
  });

  it("a demoted ask still carries the rule that WOULD have allowed (audit debuggability)", () => {
    const d = decide(
      call("bash", [
        { param: "cmd", value: "git" },
        { param: "arg", value: "-c", denyOnly: true, execFlag: true },
      ]),
      compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] }),
    );
    expect(d.verdict).toBe("ask");
    expect(d.matchedRules?.map((r) => `${r.raw} (${r.source})`)).toEqual(["bash.cmd=git (userGate.allow)"]);
  });
});

describe("compileApprovalRules: shellTools overlay", () => {
  it("compiles glob -> descriptor entries (trimmed, fields carried)", () => {
    const rules = compileApprovalRules({
      default: "ask",
      shellTools: {
        "mcp__shell__*": { shape: "argv", commandParam: "program", argsParam: "argv", envParam: "environmentVariables", envSpawnGated: true },
        "mcp__ps": { shape: "text" },
      },
    });
    expect(rules.shellTools).toEqual([
      { glob: "mcp__shell__*", shape: "argv", commandParam: "program", argsParam: "argv", envParam: "environmentVariables", envSpawnGated: true },
      { glob: "mcp__ps", shape: "text" },
    ]);
  });

  it("defaults to empty when the block is absent", () => {
    expect(compileApprovalRules({ default: "ask" }).shellTools).toEqual([]);
  });

  it("rejects malformed overlays with ConfigError (never a silent no-overlay)", () => {
    // Unknown / missing shape.
    expect(() => compileApprovalRules({ default: "ask", shellTools: { x: { shape: "pipe" } } })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", shellTools: { x: {} } })).toThrow(ConfigError);
    // Non-object entry.
    expect(() => compileApprovalRules({ default: "ask", shellTools: { x: "argv" as never } })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", shellTools: { x: ["argv"] as never } })).toThrow(ConfigError);
    // Empty key.
    expect(() => compileApprovalRules({ default: "ask", shellTools: { "  ": { shape: "argv" } } })).toThrow(ConfigError);
    // Empty / non-string commandParam (and argsParam).
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", commandParam: "" } } }),
    ).toThrow(ConfigError);
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", commandParam: 7 } } }),
    ).toThrow(ConfigError);
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", argsParam: " " } } }),
    ).toThrow(ConfigError);
    // envSpawnGated must be a boolean when present.
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", envSpawnGated: "yes" } } }),
    ).toThrow(ConfigError);
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", envSpawnGated: 1 } } }),
    ).toThrow(ConfigError);
    // envParam must be a non-empty string like commandParam/argsParam.
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", envParam: "" } } }),
    ).toThrow(ConfigError);
    expect(() =>
      compileApprovalRules({ default: "ask", shellTools: { x: { shape: "argv", envParam: 7 } } }),
    ).toThrow(ConfigError);
    // The block itself must be an object.
    expect(() => compileApprovalRules({ default: "ask", shellTools: [] as never })).toThrow(ConfigError);
    expect(() => compileApprovalRules({ default: "ask", shellTools: "bash" as never })).toThrow(ConfigError);
  });
});

describe("shell-vocabulary aliasing (every shell door shares bash's rule space)", () => {
  // A shell-family call: what the extractor produces for `exec` (argv) or
  // any descriptor-bearing tool. `shell: true` is the family flag.
  const shellCall = (tool: string, targets: ApprovalTarget[]) =>
    call(tool, targets, { shell: true });

  it("the shipped bash.cmd denies reach a shell sibling's cmd target", () => {
    const shipped = compileApprovalRules({ default: "allow", deny: [...SHIPPED_DENY_RULES] });
    const d = decide(shellCall("exec", [{ param: "cmd", value: "rm" }]), shipped);
    expect(d.verdict).toBe("deny");
    expect(d.matched).toEqual(["bash.cmd=rm"]);
    expect(d.matchedRules?.[0]?.source).toBe("shipped-default");
  });

  it("an allow on the anchor admits the sibling for every shell-vocabulary param", () => {
    const rules = compileApprovalRules({
      default: "ask",
      allow: ["bash.cmd=git", "bash.path=src/**", "bash.env=LANG=C"],
    });
    const d = decide(
      shellCall("exec", [
        { param: "cmd", value: "git" },
        { param: "path", value: "/ws/src/a.ts", relative: "src/a.ts", pathy: true },
        { param: "env", value: "LANG=C", denyOnly: true },
      ]),
      rules,
    );
    expect(d.verdict).toBe("allow");
    expect(d.matched).toContain("bash.cmd=git");
    expect(d.matched).toContain("bash.path=src/**");
  });

  it("deny aliases too: bash.env rejects a sibling env assignment", () => {
    const rules = compileApprovalRules({ default: "allow", deny: ["bash.env=LD_PRELOAD=*"] });
    const d = decide(
      shellCall("exec", [
        { param: "cmd", value: "git" },
        { param: "env", value: "LD_PRELOAD=/tmp/e.so", denyOnly: true },
      ]),
      rules,
    );
    expect(d.verdict).toBe("deny");
    expect(d.matched).toEqual(["bash.env=LD_PRELOAD=*"]);
  });

  it("aliasing is one-directional: a sibling-scoped rule never covers bash", () => {
    const ask = compileApprovalRules({ default: "ask" });
    // allow exec.cmd=git: bash's own call is NOT covered (no leak upward).
    const bash = decide(call("bash", [{ param: "cmd", value: "git" }]), compileApprovalRules({ default: "ask", allow: ["exec.cmd=git"] }));
    expect(bash.verdict).toBe("ask");
    // deny mcp__x__run.cmd=rm: an exec call runs (the rule means its tool).
    const exec = decide(
      shellCall("exec", [{ param: "cmd", value: "rm" }]),
      compileApprovalRules({ default: "allow", deny: ["mcp__x__run.cmd=rm"] }),
    );
    expect(exec.verdict).toBe("allow");
    // Exact-tool rules keep plain glob semantics both ways.
    expect(decide(shellCall("exec", [{ param: "cmd", value: "git" }]), compileApprovalRules({ default: "ask", allow: ["exec.cmd=git"] })).verdict).toBe("allow");
    expect(ask.default).toBe("ask");
  });

  it("aliasing covers only the shell vocabulary: paths/url/query/script/statement stay exact", () => {
    // `bash.paths=x` cannot alias (a shell call carries no `paths` target)
    // and `bash.script=*` must never reach the call: naming the bash anchor
    // is not consent for model-authored code.
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.script=*", "bash.paths=*", "bash.url=*", "bash.query=*", "bash.statement=*"] });
    const d = decide(shellCall("exec", [{ param: "cmd", value: "git" }]), rules);
    expect(d.verdict).toBe("ask");
    expect(d.reasons.join(" ")).toContain("cmd 'git'");
  });

  it("tool-level rules never alias: naming a tool means that tool", () => {
    // deny bash does NOT deny the sibling...
    const d = decide(
      shellCall("exec", [{ param: "cmd", value: "git" }]),
      compileApprovalRules({ default: "allow", deny: ["bash"] }),
    );
    expect(d.verdict).toBe("allow");
    // ...and allow bash does NOT admit it.
    const a = decide(
      shellCall("exec", [{ param: "cmd", value: "git" }]),
      compileApprovalRules({ default: "ask", allow: ["bash"] }),
    );
    expect(a.verdict).toBe("ask");
  });

  it("any glob that matches the anchor aliases (*.cmd=rm vetoes every shell)", () => {
    const rules = compileApprovalRules({ default: "allow", deny: ["*.cmd=rm"] });
    expect(decide(shellCall("exec", [{ param: "cmd", value: "rm" }]), rules).verdict).toBe("deny");
  });

  it("a non-shell call reads unaffected: the family flag gates the alias", () => {
    // Same targets WITHOUT shell:true (a hand-built call, or an extractor
    // path that never marks the family): the anchored rule does not apply.
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] });
    expect(decide(call("some_runner", [{ param: "cmd", value: "git" }]), rules).verdict).toBe("ask");
  });

  it("an exec shadow on a sibling demotes a cmd-only allow (flag triage is shared too)", () => {
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=sh"] });
    const d = decide(
      shellCall("exec", [
        { param: "cmd", value: "sh" },
        { param: "arg", value: "-c", denyOnly: true, execFlag: true },
      ]),
      rules,
    );
    expect(d.verdict).toBe("ask");
    expect(d.reasons.join(" ")).toContain("flag value cannot be verified");
  });
});

describe("userGate.execEnvVars: the shadow set is config, not code", () => {
  it("absent compiles to the shipped base; a list REPLACES it; [] shadows nothing", async () => {
    const { EXEC_ENV_VARS } = await import("@utils/approvals/bash.ts");
    // Absent is the base, never the empty set: a hand-built host that says
    // nothing must not silently unshadow LD_PRELOAD.
    expect(compileApprovalRules({ default: "ask" }).execEnvVars).toBe(EXEC_ENV_VARS);

    const mine = compileApprovalRules({ default: "ask", execEnvVars: ["MY_HOOK", "LD_PRELOAD"] });
    expect([...mine.execEnvVars]).toEqual(["MY_HOOK", "LD_PRELOAD"]);
    // Replace, not extend (the `deny` dialect): trusting one shipped name
    // means restating the ones still wanted, so PATH is out here -- and the
    // schema description says so out loud.
    expect(mine.execEnvVars.has("PATH")).toBe(false);

    expect(compileApprovalRules({ default: "ask", execEnvVars: [] }).execEnvVars.size).toBe(0);
  });

  it("an entry that could never be an assignment is a ConfigError, never inert", async () => {
    for (const bad of [["LD PRELOAD"], ["LD_PRELOAD="], ["1BAD"], [""], ["LD_PRELOAD", 7], "LD_PRELOAD", null]) {
      expect(
        () => compileApprovalRules({ default: "ask", execEnvVars: bad as never }),
        JSON.stringify(bad),
      ).toThrow(ConfigError);
    }
  });
});

describe("EXEC_ENV_VARS <-> execModelEnv.allow disjointness mirror", () => {
  it("the shipped shadow base and the userGate schema default are one list", async () => {
    // The code-side base (what the triage falls back to) and the schema-owned
    // default (what production resolves) are twins; drift would mean a host
    // booting with a different shadow posture than the triage assumes.
    const { EXEC_ENV_VARS } = await import("@utils/approvals/bash.ts");
    const ext = JSON.parse(
      readFileSync(new URL("../../../src/extensions/user-gate/extension.json", import.meta.url), "utf8"),
    );
    const base: string[] = ext.configSchema.userGate.properties.execEnvVars.default;
    expect(new Set(base)).toEqual(new Set([...EXEC_ENV_VARS]));
    expect(base.length).toBe(EXEC_ENV_VARS.size); // neither list carries a duplicate
  });

  it("the exec spawn allowlist default shares no name with the bash env shadow set", async () => {
    // The two sets must never intersect: a name exec spawns on the model's
    // word must never be one whose bash assignment is an exec shadow (the
    // spawn gate makes the bash demotion moot for exec; an overlap would
    // mean exec spawns a code-bearing variable bash holds at the prompt).
    const { EXEC_ENV_VARS } = await import("@utils/approvals/bash.ts");
    const ext = JSON.parse(
      readFileSync(new URL("../../../src/experimental/codemode/extension.json", import.meta.url), "utf8"),
    );
    const allow: string[] = ext.configSchema.execModelEnv.properties.allow.default;
    for (const name of allow) {
      expect(EXEC_ENV_VARS.has(name), name).toBe(false);
    }
    expect(allow).toEqual(["LANG", "LC_ALL", "TZ", "NO_COLOR"]);
  });
});
