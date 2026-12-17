// codemode enablement chain: sauce enabled -> hard OFF for every agent;
// else profile `codeMode` bool > global `codeMode.enabled` (default false).
// Same real machinery as codemode-shadow.test.ts: the shipped extension on
// the testing-kit double, real HookSystem + ToolRegistry, fixture agents
// driven by MockLLMClient. The off path runs THROUGH the PROVIDER_REQUEST
// hook (where core runs it), never a hand-rolled call.

import { describe, expect, it } from "bun:test";
import nodePath from "node:path";

import { createTestCore, ExtensionLoader } from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import { resolveExtensionsToLoad } from "@core/extensions/extensions.ts";
import type { CoreContext, HookPayloads } from "@core/extensions/types.ts";
import {
  codeModeEnabledFor,
  SAUCE_TOOL_NAME as CODEMODE_SAUCE_MIRROR,
} from "@experimental/codemode/enablement.ts";
import { SAUCE_TOOL_NAME } from "@experimental/sauce/options.ts";
import { MockLLMClient, MockTool, buildStreamResponse, createFixture } from "../helpers.ts";

const EXT_SPEC = "@experimental/codemode/index.ts";
const SAUCE_EXT_SPEC = "@experimental/sauce/index.ts";

const SURFACE = ["codemode", "head", "tail"];

async function bootCodemode(
  config: Record<string, unknown> = {},
  profiles: Record<string, Record<string, unknown>> = {},
) {
  const core = createTestCore({ config });
  // The extension reads the profile through core.resolved.profileManager;
  // the test double ships no resolved bag, so attach a minimal one.
  (core as unknown as { resolved: unknown }).resolved = {
    profileManager: {
      getProfile: (name: string) => profiles[name] ?? null,
    },
  };
  const loader = new ExtensionLoader(core);
  const inst = await loader.load("codemode", EXT_SPEC);
  expect(inst).not.toBeNull();
  return core;
}

/** The kit double is not the full CoreContext the resolver's signature asks
 *  for; the cast is sauce-shadow.test.ts's idiom (it hands the double to the
 *  shipped handler the same way). */
function resolverCore(core: Awaited<ReturnType<typeof bootCodemode>>): CoreContext {
  return core as unknown as CoreContext;
}

/** codemode AND sauce loaded on one core (sauce second, the sauce-shadow
 *  test's order). The kit's loader bypasses the pre-load gate, so a
 *  `sauce.enabled: false` config here is the live-edit shape: loaded, but
 *  not enabled. */
async function bootSauceCodemode(
  config: Record<string, unknown> = {},
  profiles: Record<string, Record<string, unknown>> = {},
) {
  const core = await bootCodemode(config, profiles);
  const loader = new ExtensionLoader(core);
  await loader.load("sauce", SAUCE_EXT_SPEC);
  return core;
}

function registerEverything(core: ReturnType<typeof createTestCore>) {
  for (const name of ["read", "bash", "question", ...SURFACE]) {
    core.toolRegistry.register(
      name,
      new MockTool({
        name,
        metadata: { sideEffects: false, difficulty: 1, tags: [] },
        execute: async () => `${name} result`,
      }),
    );
  }
}

function wireNames(mockLLM: MockLLMClient): string[] {
  return (mockLLM.lastToolDefs ?? []).map(
    (d) => (d as { function?: { name?: string } }).function?.name ?? "",
  );
}

function textResponse(content: string) {
  return buildStreamResponse({ content, usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
}

async function wireFor(
  core: Awaited<ReturnType<typeof bootCodemode>>,
  profileName?: string,
): Promise<string[]> {
  const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
  const { agent } = createFixture({
    hooks: core.hooks,
    toolRegistry: core.toolRegistry,
    mockLLM,
    ...(profileName ? { profileName } : {}),
  });
  await agent.run("hi");
  return wireNames(mockLLM);
}

async function codemodeChunk(core: Awaited<ReturnType<typeof bootCodemode>>, agent: unknown) {
  const payload = { agent } as HookPayloads["systemPrompt:build"];
  const { results } = await core.hooks.runHookPipeline(HOOKS.SYSTEM_PROMPT_BUILD, payload);
  return results
    .map((r) => r.result as { name?: string } | undefined)
    .find((r) => r && typeof r === "object" && r.name === "codemode");
}

describe("codemode enablement (global default + profile override)", () => {
  it("default off: codemode stays off the wire; direct tools ride untouched", async () => {
    const core = await bootCodemode();
    registerEverything(core);
    const wire = await wireFor(core);
    for (const name of SURFACE) expect(wire).not.toContain(name);
    expect(wire).toContain("read"); // no shadow: direct tools ride
  });

  it("codeMode.enabled=false turns the whole surface off: no codemode/head/tail, shadow silent", async () => {
    const core = await bootCodemode({ codeMode: { enabled: false } });
    registerEverything(core);
    const wire = await wireFor(core);
    for (const name of SURFACE) expect(wire).not.toContain(name);
    expect(wire).toContain("read"); // untouched direct tools
    expect(wire).toContain("question");
  });

  it("profile codeMode:true opts back in when the global default is off", async () => {
    const core = await bootCodemode(
      { codeMode: { enabled: false } },
      { on: { codeMode: true } },
    );
    registerEverything(core);
    const wire = await wireFor(core, "on");
    expect(wire).toContain("codemode");
    expect(wire).not.toContain("read"); // shadow active again
    // An agent on a profile WITHOUT the bool still follows the global off.
    const wireOff = await wireFor(core, "plain");
    expect(wireOff).not.toContain("codemode");
    expect(wireOff).toContain("read");
  });

  it("profile codeMode:false opts out while everyone else keeps codemode", async () => {
    const core = await bootCodemode({ codeMode: { enabled: true } }, { strict: { codeMode: false } });
    registerEverything(core);
    const wireOff = await wireFor(core, "strict");
    for (const name of SURFACE) expect(wireOff).not.toContain(name);
    expect(wireOff).toContain("read");
    const wireOn = await wireFor(core, "plain");
    expect(wireOn).toContain("codemode");
    expect(wireOn).not.toContain("read");
  });

  it("a non-boolean profile codeMode is ignored; the global default decides", async () => {
    const core = await bootCodemode({ codeMode: { enabled: true } }, { typo: { codeMode: "no" } });
    registerEverything(core);
    const wire = await wireFor(core, "typo");
    expect(wire).toContain("codemode"); // "no" must not read as false
  });

  it("no system-prompt chunk for a disabled agent; present when enabled", async () => {
    const core = await bootCodemode({ codeMode: { enabled: true } }, { strict: { codeMode: false } });
    registerEverything(core);
    expect(await codemodeChunk(core, { profileName: "strict" })).toBeUndefined();
    expect(await codemodeChunk(core, { profileName: "plain" })).toBeDefined();
  });

  it("global off also suppresses the chunk for agents without a profile flag", async () => {
    const core = await bootCodemode({ codeMode: { enabled: false } });
    registerEverything(core);
    expect(await codemodeChunk(core, { profileName: "plain" })).toBeUndefined();
  });
});

describe("codemode hard-off while sauce is enabled (no configuration enables both)", () => {
  it("sauce loaded, no override: the resolver says false and the surface leaves the wire", async () => {
    const core = await bootSauceCodemode();
    registerEverything(core);
    expect(codeModeEnabledFor(resolverCore(core), {})).toBe(false);
    const wire = await wireFor(core);
    for (const name of [...SURFACE, "exec"]) expect(wire).not.toContain(name);
    // sauce's own shadow ran (the settled set is gone): proof sauce is
    // loaded AND enabled -- the gate's loaded conjunct is real.
    expect(wire).not.toContain("bash");
    expect(wire).toContain(SAUCE_TOOL_NAME);
    // codemode's full-tilt shadow did NOT run: untouched direct tools ride.
    expect(wire).toContain("read");
    expect(wire).toContain("question");
  });

  it("explicit codeMode.enabled: true cannot re-enable codemode while sauce is enabled", async () => {
    const core = await bootSauceCodemode({ codeMode: { enabled: true } });
    registerEverything(core);
    expect(codeModeEnabledFor(resolverCore(core), {})).toBe(false);
    const wire = await wireFor(core);
    expect(wire).not.toContain("codemode");
    expect(wire).not.toContain("exec");
    expect(wire).toContain("read"); // no full-tilt shadow
  });

  it("profile codeMode: true cannot opt back in while sauce is enabled", async () => {
    const core = await bootSauceCodemode({}, { on: { codeMode: true } });
    registerEverything(core);
    expect(codeModeEnabledFor(resolverCore(core), { profileName: "on" })).toBe(false);
    const wire = await wireFor(core, "on");
    expect(wire).not.toContain("codemode");
    expect(wire).toContain("read");
  });

  it("sauce loaded but sauce.enabled: false: the chain resumes (profile bool works both ways)", async () => {
    const core = await bootSauceCodemode(
      { sauce: { enabled: false }, codeMode: { enabled: true } },
      { off: { codeMode: false } },
    );
    registerEverything(core);
    // The flip only applies while sauce is actually enabled: killed sauce
    // (here: the live-edit shape the kit's loader can produce) hands the
    // decision back to the pre-existing chain.
    expect(codeModeEnabledFor(resolverCore(core), {})).toBe(true);
    expect(codeModeEnabledFor(resolverCore(core), { profileName: "off" })).toBe(false);
    const wire = await wireFor(core);
    expect(wire).toContain("codemode");
    expect(wire).not.toContain("read"); // full-tilt shadow active again
  });

  it("sauce absent: the resolver defaults OFF (opt-in tier, pinned)", async () => {
    const core = await bootCodemode();
    registerEverything(core);
    expect(codeModeEnabledFor(resolverCore(core), {})).toBe(false);
    expect(codeModeEnabledFor(resolverCore(core), { profileName: "strict" })).toBe(false);
  });

  it("the uniform codemode.enabled pre-load kill is untouched: it drops codemode with sauce present, killed, or absent", async () => {
    const pick = async (paths: string[], config: Record<string, unknown> = {}) =>
      (
        await resolveExtensionsToLoad({
          extensionPaths: paths,
          extensionAutoload: true,
          extensions: [],
          ...config,
        } as never)
      ).map((ext) => ext.name);

    // Baseline: the gate does not touch pre-load selection.
    const baseline = await pick(["@experimental"]);
    expect(baseline).toContain("codemode");
    expect(baseline).toContain("sauce");
    // Sauce present, codemode killed.
    const withSauce = await pick(["@experimental"], { codemode: { enabled: false } });
    expect(withSauce).toContain("sauce");
    expect(withSauce).not.toContain("codemode");
    // Sauce killed too: neither is in the load set.
    const bothKilled = await pick(["@experimental"], {
      codemode: { enabled: false },
      sauce: { enabled: false },
    });
    expect(bothKilled).not.toContain("codemode");
    expect(bothKilled).not.toContain("sauce");
    // Sauce absent from the path set entirely (a direct extension dir, the
    // seam test's ROOT pattern): the kill still drops codemode.
    const codemodeDir = nodePath.join(import.meta.dir, "../..", "src/experimental/codemode");
    const solo = await pick([codemodeDir], {});
    expect(solo).toEqual(["codemode"]);
    expect(await pick([codemodeDir], { codemode: { enabled: false } })).toEqual([]);
  });
});

describe("codemode enablement (sauce tool-name mirror)", () => {
  it("the mirrored sauce tool name matches sauce's export (drift pin)", () => {
    expect(CODEMODE_SAUCE_MIRROR).toBe(SAUCE_TOOL_NAME);
  });
});
