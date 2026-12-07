// user-gate x config/access: the gate boots on a named rule set (main config
// or profile field), rides the profile's list overrides on top of it, and
// takes the conservative fallback when the selected set is broken. The
// rule-set fixtures live in tests/fixtures/access/ and are copied into a temp
// config dir -- the user's real config is never read or written, and no
// mock.module: the gate runs through its real hooks over a faked input seam.

import { describe, it, expect, afterAll } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookSystem, HOOKS, type GateAction } from "@core/hooks.ts";
import type { CoreContext, HookPayloads } from "@core/extensions/types.ts";
import type { ProfileDef } from "@core/config/profiles.ts";
import { Workspace } from "@utils/workspace.ts";
import { create as createUserGate } from "@extensions/user-gate/index.ts";
import type { UserGateConfig } from "@utils/approvals/rules.ts";

const FIXTURES = join(import.meta.dir, "../fixtures/access");

// Sequential-run isolation: every enabled create() registers live-config
// hooks in a process-wide table, so drain at file end through the same
// SHUTDOWN_CLEANUP seam the extension uses (the pattern user-gate.test.ts
// pins).
const gated: Array<ReturnType<typeof createUserGate>> = [];
function create(core: CoreContext): ReturnType<typeof createUserGate> {
  const instance = createUserGate(core);
  gated.push(instance);
  return instance;
}
afterAll(() => {
  for (const instance of gated.splice(0)) {
    const shutdown = instance.hooks?.[HOOKS.SHUTDOWN_CLEANUP] as (() => void) | undefined;
    shutdown?.();
  }
});

// One temp config dir for the file: the gate only READS the access sets, so
// the fixtures can be shared across the rows.
const tmpDirs: string[] = [];
let sharedDir: string | null = null;
function configDir(): string {
  if (sharedDir !== null) return sharedDir;
  const dir = mkdtempSync(join(tmpdir(), "hotdog-usergate-access-"));
  mkdirSync(join(dir, "access"));
  for (const f of readdirSync(FIXTURES)) {
    cpSync(join(FIXTURES, f), join(dir, "access", f));
  }
  tmpDirs.push(dir);
  sharedDir = dir;
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ToolCallPayload = HookPayloads["tool:call"];

const ws = new Workspace("/ws");

interface FakeInput {
  isInteractive: () => boolean;
  collectAnswers: (qs: Record<string, unknown>[]) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

function answerWith(...answers: string[]): { input: FakeInput; asked: string[] } {
  const asked: string[] = [];
  let n = 0;
  return {
    asked,
    input: {
      isInteractive: () => true,
      collectAnswers: (qs) => {
        asked.push(String(qs[0]?.prompt ?? ""));
        const answer = answers[Math.min(n++, answers.length - 1)] ?? "deny";
        return { approve: answer };
      },
    },
  };
}

function payload(
  over: Partial<ToolCallPayload> & { inputOverride?: unknown; command?: string } = {},
): ToolCallPayload {
  const { inputOverride, command, ...rest } = over;
  const store: Record<string, unknown> = { workspace: ws };
  if (inputOverride !== undefined) store["input"] = inputOverride;
  return {
    toolCallId: "call-1",
    toolName: "bash",
    input: JSON.stringify({ command: command ?? "git status" }),
    agent: { sessionId: "s" },
    toolCtx: { get: (k: string) => store[k] },
    ...rest,
  } as unknown as ToolCallPayload;
}

async function run(
  cfg: UserGateConfig,
  p: ToolCallPayload,
  profile?: ProfileDef,
  coreOver?: Record<string, unknown>,
): Promise<{ action: string | undefined; result: string }> {
  const hooks = new HookSystem();
  const core = {
    hooks,
    config: { userGate: cfg },
    resolved: { configDir: configDir(), ...(profile ? { profileDef: profile } : {}) },
    ...coreOver,
  } as unknown as CoreContext;
  const instance = create(core);
  for (const [name, handler] of Object.entries(instance.hooks ?? {})) {
    hooks.on(name, handler as never, "user-gate");
  }
  await hooks.runHookPipeline<GateAction, "tool:call">(HOOKS.TOOL_CALL, p, {
    failOnError: true,
  });
  return { action: p.action, result: String(p.result ?? "") };
}

describe("user-gate x config/access rule sets", () => {
  it("boots on the main config's selection: the set's mode and lists decide", async () => {
    // strict = { mode: deny, allow: [git] }.
    const cfg: UserGateConfig = { enabled: true, accessRules: "strict" };

    // The one allowed command runs with no prompt and no opinion.
    const git = await run(cfg, payload({ command: "git status" }));
    expect(git.action).toBeUndefined();

    // Everything else denies with the allow-line fix in its own block text.
    const make = await run(cfg, payload({ command: "make build" }));
    expect(make.action).toBe("block");
    expect(make.result).toContain("userGate.default is \"deny\"");
    expect(make.result).toContain("bash.cmd=make");

    // The dangerous six still prompt in deny mode (builtins never deny).
    const { input, asked } = answerWith("allow once");
    const rm = await run(cfg, payload({ command: "rm -rf /tmp/x", inputOverride: input } as never));
    expect(asked).toHaveLength(1);
    expect(rm.action).toBeUndefined();
  });

  it("the profile selection wins over the main config when both are present", async () => {
    // team would ASK for make (its mode); strict DENIES it. A block pins the
    // profile as the winner; a prompt would mean team leaked through.
    const cfg: UserGateConfig = { enabled: true, accessRules: "team" };
    const profile = { name: "p", description: "", body: "", model: null, accessRules: "strict" } as ProfileDef;

    const make = await run(cfg, payload({ command: "make build" }), profile);
    expect(make.action).toBe("block");
    expect(make.result).toContain("userGate.default is \"deny\"");

    const git = await run(cfg, payload({ command: "git status" }), profile);
    expect(git.action).toBeUndefined();
  });

  it("a profile list override replaces the selected set's list at the gate", async () => {
    // strict allows git; the profile's accessAllow replaces that list with
    // make -- git stops being allowed (replace, not append), make runs.
    const cfg: UserGateConfig = { enabled: true, accessRules: "strict" };
    const profile = {
      name: "p",
      description: "",
      body: "",
      model: null,
      accessAllow: ["bash.cmd=make"],
    } as ProfileDef;

    const make = await run(cfg, payload({ command: "make build" }), profile);
    expect(make.action).toBeUndefined();

    const git = await run(cfg, payload({ command: "git status" }), profile);
    expect(git.action).toBe("block");
    expect(git.result).toContain("bash.cmd=git");
  });

  it("a broken rule-set file falls back to the most restrictive posture, and the gate still runs", async () => {
    const cfg: UserGateConfig = { enabled: true, accessRules: "broken" };

    // Fallback = deny over the (empty) inline lists: the set's intended
    // command does NOT run just because the file named it.
    const git = await run(cfg, payload({ command: "git status" }));
    expect(git.action).toBe("block");
    expect(git.result).toContain("userGate.default is \"deny\"");

    // Not bricked: the built-in safe set still runs, the dangerous six still
    // prompt -- the design's deny-mode row.
    const ls = await run(cfg, payload({ command: "ls" }));
    expect(ls.action).toBeUndefined();

    const { input, asked } = answerWith("deny");
    const rm = await run(cfg, payload({ command: "rm -rf /tmp/x", inputOverride: input } as never));
    expect(asked).toHaveLength(1);
    expect(rm.action).toBe("block");
  });

  it("with no selection anywhere the gate behaves exactly as the inline block says", async () => {
    const cfg: UserGateConfig = { enabled: true, default: "ask" };
    const { input, asked } = answerWith("deny");
    const git = await run(cfg, payload({ command: "git status", inputOverride: input } as never));
    expect(asked).toHaveLength(1);
    expect(git.action).toBe("block");
  });

  it("withholds the save offer while a rule set decides: userGate.allow is not what reads it", async () => {
    // The save writes userGate.allow, which the selected set replaces -- a
    // rule saved into a list nothing reads never applies, so the offer is
    // withheld rather than made. The dangerous six still prompt in the set's
    // deny mode (builtins never deny); the prompt just carries no save.
    const captured: Array<Record<string, unknown>> = [];
    const input = {
      isInteractive: () => true,
      collectAnswers: (qs: Record<string, unknown>[]) => {
        captured.push(qs[0] as Record<string, unknown>);
        return { approve: "deny" };
      },
    };
    const withSet = await run(
      // `default` makes the block compilable on its own, so saveCandidates
      // would happily offer a rule -- the ONLY thing withholding the offer is
      // the selected set (pureInline), not a dry-run that could not compile.
      { enabled: true, default: "allow", accessRules: "strict" },
      payload({ command: "rm -rf /tmp/x", inputOverride: input } as never),
      undefined,
      { configStore: {} },
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]!.options).not.toContain("allow and save rule");
    expect(withSet.action).toBe("block");

    // Control: the same call under a pure inline block DOES carry the offer
    // (the host can persist, the rule vets, and the inline list is what
    // decides), so the withholding above is the set's doing, not the harness.
    captured.length = 0;
    await run(
      { enabled: true, default: "ask" },
      payload({ command: "rm -rf /tmp/x", inputOverride: input } as never),
      undefined,
      { configStore: {} },
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]!.options).toContain("allow and save rule");
  });
});