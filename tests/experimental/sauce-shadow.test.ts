// The sauce wire shadow: the settled set {bash, head, tail, grep, find} off
// the MODEL WIRE while sauce is loaded. Real machinery end to end: the
// shipped extension loaded through the ./testing kit onto a real HookSystem +
// ToolRegistry shared with real fixture Agents driven by MockLLMClient, plus
// the handler driven directly for the exemption mechanics. Nothing here
// stubs the hook: the filter runs exactly where core runs it (post policy
// chain, pre wire).
//
// The data dir is pinned per file (the sauce-tool test's pattern): the sauce
// tool mints run journals under joinDataDir("sauce"), so the host-side
// callability test must not touch the real cache.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createTestCore, ExtensionLoader } from "@read-receipt/hotdog/testing";
import type { Agent } from "@core/agent.ts";
import type {
  ToolDef,
  ToolMetadata,
  ToolRegistry,
} from "@core/extensions/tool-registry.ts";
import type { CoreContext, ProviderRequestPayload } from "@core/extensions/types.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { Workspace } from "@utils/workspace.ts";
import type { SauceTool } from "@experimental/sauce/host/tool.ts";
import { MockLLMClient, MockTool, buildStreamResponse, createFixture } from "../helpers.ts";
import {
  SAUCE_KEEP_DIRECT_TOOL_NAMES,
  SAUCE_SHADOWED_TOOL_NAMES,
  createShadowHandler,
} from "@experimental/sauce/shadow.ts";
import { KEEP_DIRECT_TOOL_NAMES } from "@experimental/codemode/catalog.ts";
import { SAUCE_TOOL_NAME } from "@experimental/sauce/options.ts";

const SAUCE_EXT_SPEC = "@experimental/sauce/index.ts";
const CODEMODE_EXT_SPEC = "@experimental/codemode/index.ts";

// The keep-direct table (the same list shadow.ts and the prompt chunk consume
// via catalog.ts), kept literal here so this test fails if the extension
// list drifts.
const KEEP_DIRECT = [
  "question",
  "wait",
  "handoff",
  "load_skill",
  "model",
  "delegate_task",
  "task_status",
  "task_followup",
  "task_interrupt",
  "plan_status",
  "workflow_validate",
  "workflow_dispatch",
  "workflow_status",
  "workflow_followup",
  "workflow_control",
  "review",
  "edit",
  "overwrite",
  "append",
  "note",
  "recall",
  "notes",
];

function fixtureTool(name: string, metadata: Partial<ToolMetadata> = {}): MockTool {
  return new MockTool({
    name,
    metadata: { sideEffects: false, difficulty: 1, tags: [], ...metadata },
    execute: async () => `${name} result`,
  });
}

/** Full population: keep-direct class, one pinned contract tool, one
 *  non-settled name that must survive (the shadow is narrow, unlike
 *  codemode's full-tilt), and the settled set. Returns the MockTools by
 *  name. */
function populate(registry: ToolRegistry): Map<string, MockTool> {
  const tools = new Map<string, MockTool>();
  const add = (name: string, metadata?: Partial<ToolMetadata>) => {
    const t = fixtureTool(name, metadata);
    tools.set(name, t);
    registry.register(name, t);
  };
  for (const n of KEEP_DIRECT) add(n);
  add("contract_out", { pinned: true });
  add("read");
  for (const n of SAUCE_SHADOWED_TOOL_NAMES) add(n);
  return tools;
}

async function bootSauce(config?: Record<string, unknown>) {
  const core = createTestCore(config ? { config } : {});
  const loader = new ExtensionLoader(core);
  const inst = await loader.load("sauce", SAUCE_EXT_SPEC);
  expect(inst).not.toBeNull();
  return { core, loader };
}

function wireNames(mockLLM: MockLLMClient): string[] {
  return (mockLLM.lastToolDefs ?? []).map(
    (d) => (d as { function?: { name?: string } }).function?.name ?? "",
  );
}

function policyNames(agent: Agent): Promise<string[]> {
  return agent.getToolDefs().then((defs) => defs.map((d) => d.function.name));
}

function textResponse(content: string) {
  return buildStreamResponse({ content, usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
}

function def(name: string): ToolDef {
  return { type: "function", function: { name, description: "", parameters: {} } };
}

function payloadWith(defs: ToolDef[]): ProviderRequestPayload {
  return { messages: [], modelConfig: {}, toolDefs: defs, agent: {} } as unknown as ProviderRequestPayload;
}

// ── harness for the host-side callability test ──────────────────────────────

function tmpWs(files: Record<string, string> = {}): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-shadow-ws-"));
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return new Workspace(dir);
}

let dataRoot: string;
const savedDataDir = process.env.HOTDOG_DATA_DIR;

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "sauce-shadow-data-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
});

// ── the settled set off the wire ────────────────────────────────────────────

describe("sauce wire shadow (settled set)", () => {
  it("the five are off the wire while sauce is loaded; keep-direct, pinned and narrow-scope names ride", async () => {
    const { core } = await bootSauce();
    populate(core.toolRegistry);
    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({ hooks: core.hooks, toolRegistry: core.toolRegistry, mockLLM });

    await agent.run("hi");

    const wire = wireNames(mockLLM);
    for (const n of SAUCE_SHADOWED_TOOL_NAMES) expect(wire).not.toContain(n);
    for (const kept of KEEP_DIRECT) expect(wire).toContain(kept);
    expect(wire).toContain("contract_out"); // pinned exemption, hook leg
    expect(wire).toContain("read"); // narrow shadow: not in the settled set
    expect(wire).toContain(SAUCE_TOOL_NAME); // sauce's own tool survives
    // Exact set: nothing else leaked, nothing kept was dropped.
    expect([...wire].sort()).toEqual(
      [...KEEP_DIRECT, "contract_out", "read", SAUCE_TOOL_NAME].sort(),
    );
  });

  it("negative control: without sauce loaded the five ride the wire (byte-identical defs)", async () => {
    const core = createTestCore(); // NOT loaded
    populate(core.toolRegistry);
    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({ hooks: core.hooks, toolRegistry: core.toolRegistry, mockLLM });

    await agent.run("hi");

    expect(core.toolRegistry.has(SAUCE_TOOL_NAME)).toBe(false);
    for (const n of SAUCE_SHADOWED_TOOL_NAMES) expect(wireNames(mockLLM)).toContain(n);
    // Byte-identical to the untouched policy set: no handler registered.
    expect(JSON.stringify(mockLLM.lastToolDefs)).toBe(JSON.stringify(await agent.getToolDefs()));
  });

  it("the pinned exemption outranks the settled set; nameless defs pass through (handler level)", () => {
    const core = createTestCore();
    core.toolRegistry.register("grep", fixtureTool("grep", { pinned: true }));
    const handler = createShadowHandler(core as unknown as CoreContext);

    const defs = [
      def("grep"), // in the settled set, but registry-pinned
      def("bash"), // in the settled set, not exempt
      def("question"), // keep-direct (not in the set anyway)
      def("read"), // narrow scope: not subtracted
      def(""), // nameless: cannot match, left for the wire layer
    ];
    const out = handler(payloadWith(defs));
    expect(out).toBeDefined();
    const names = out!.toolDefs.map((d) => d.function.name);
    expect(names).toContain("grep"); // pinned beats the settled set
    expect(names).not.toContain("bash");
    expect(names).toContain("question");
    expect(names).toContain("read");
    expect(names).toContain("");
    // out ⊆ in by construction.
    expect(names.every((n) => defs.some((d) => d.function.name === n))).toBe(true);
  });
});

// ── precedence: policy filters first, shadow narrows after ──────────────────

describe("sauce wire shadow (precedence + subset property)", () => {
  it("sandboxed + difficulty-capped + blacklist profile: wire ⊆ getToolDefs ⊆ registry; policy-filtered names stay gone", async () => {
    const { core } = await bootSauce();
    const tools = populate(core.toolRegistry);
    const add = (name: string, metadata?: Partial<ToolMetadata>) => {
      const t = fixtureTool(name, metadata);
      tools.set(name, t);
      core.toolRegistry.register(name, t);
    };
    add("sidey", { sideEffects: true });
    add("hardy", { difficulty: 5 });
    add("blacked");

    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({
      hooks: core.hooks,
      toolRegistry: core.toolRegistry,
      mockLLM,
      config: { sandboxMode: true, maxToolDifficulty: 1, blacklistTools: ["blacked"] },
    });

    await agent.run("go");

    const wire = wireNames(mockLLM);
    const policy = await policyNames(agent);
    const registry = [...core.toolRegistry.tools.keys()];
    expect(wire.every((n) => policy.includes(n))).toBe(true);
    expect(policy.every((n) => registry.includes(n))).toBe(true);

    // Each policy leg wins: gone from the wire.
    for (const gone of ["sidey", "hardy", "blacked"]) expect(wire).not.toContain(gone);
    // The shadow's own legs: the settled set is gone even where policy kept it.
    for (const n of SAUCE_SHADOWED_TOOL_NAMES) expect(wire).not.toContain(n);
    for (const kept of KEEP_DIRECT) expect(wire).toContain(kept);
    expect(wire).toContain("contract_out");
    expect(wire).toContain("read");
    // The sauce tool itself is sideEffects:true / difficulty 4: sandboxMode
    // and the difficulty cap remove it at POLICY (pre-shadow), like
    // codemode's own tool in the same posture -- not the shadow's doing.
    expect(wire).not.toContain(SAUCE_TOOL_NAME);
    // Exact set on the surviving side.
    expect([...wire].sort()).toEqual([...KEEP_DIRECT, "contract_out", "read"].sort());
  });
});

// ── wire-only doctrine ───────────────────────────────────────────────────────

describe("sauce wire shadow (wire-only doctrine)", () => {
  it("a shadowed name's host-side implementation still works through the sauce builtin", async () => {
    const { core } = await bootSauce();
    populate(core.toolRegistry);
    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({ hooks: core.hooks, toolRegistry: core.toolRegistry, mockLLM });

    await agent.run("hi");

    // The wire door is gone...
    expect(wireNames(mockLLM)).not.toContain("grep");
    // ...while the host-side implementation still runs: the registered sauce
    // tool's grep op goes through the broker's core GrepTool (the same
    // implementation the wire door wraps) against a seeded workspace.
    const ws = tmpWs({
      "src/a.ts": "export const alpha = 1;\n// resolveSafe lives here\n",
    });
    const sauceTool = core.toolRegistry.get(SAUCE_TOOL_NAME) as SauceTool | undefined;
    expect(sauceTool).toBeTruthy();
    if (!sauceTool) return;
    const r = await sauceTool.execute({ source: `grep "resolveSafe" "src"` }, new ToolContext({ workspace: ws }));
    expect(r.success).toBe(true);
    expect(r.output).toContain("resolveSafe lives here");
  });
});

// ── interaction with codemode's shadow ──────────────────────────────────────

describe("sauce wire shadow (interaction with codemode's shadow)", () => {
  it("sauce on, codemode off: the five are gone, keep-direct + pinned + sauce survive (codemode's gate ran in the same chain)", async () => {
    const core = createTestCore({ config: { codeMode: { enabled: false } } });
    const loader = new ExtensionLoader(core);
    await loader.load("codemode", CODEMODE_EXT_SPEC);
    await loader.load("sauce", SAUCE_EXT_SPEC);
    populate(core.toolRegistry);
    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({ hooks: core.hooks, toolRegistry: core.toolRegistry, mockLLM });

    await agent.run("hi");

    const wire = wireNames(mockLLM);
    for (const n of SAUCE_SHADOWED_TOOL_NAMES) expect(wire).not.toContain(n);
    for (const kept of KEEP_DIRECT) expect(wire).toContain(kept);
    expect(wire).toContain("contract_out");
    expect(wire).toContain(SAUCE_TOOL_NAME);
    // codemode's own gate fired in the same chain: its surface is gone too.
    expect(wire).not.toContain("codemode");
    expect(wire).not.toContain("exec");
  });

  it("codemode on but silent for this agent (defs lack the trigger): sauce still shadows the five", async () => {
    const core = createTestCore(); // codemode enabled (the config default)
    const loader = new ExtensionLoader(core);
    await loader.load("codemode", CODEMODE_EXT_SPEC);
    await loader.load("sauce", SAUCE_EXT_SPEC);
    populate(core.toolRegistry);
    const mockLLM = new MockLLMClient({ responseSequences: [textResponse("done")] });
    const { agent } = createFixture({
      hooks: core.hooks,
      toolRegistry: core.toolRegistry,
      mockLLM,
      config: { blacklistTools: ["codemode"] },
    });

    await agent.run("hi");

    const wire = wireNames(mockLLM);
    for (const n of SAUCE_SHADOWED_TOOL_NAMES) expect(wire).not.toContain(n);
    // codemode's full-tilt shadow did NOT fire (its trigger name is absent):
    // a non-settled, non-keep-direct name proves it -- "read" rides the wire.
    expect(wire).toContain("read");
    for (const kept of KEEP_DIRECT) expect(wire).toContain(kept);
    expect(wire).toContain(SAUCE_TOOL_NAME);
    expect(wire).not.toContain("codemode");
  });
});

// ── the local mirror's drift pin ────────────────────────────────────────────

describe("sauce wire shadow (keep-direct mirror)", () => {
  it("the local keep-direct mirror matches codemode's table (drift pin)", () => {
    expect(SAUCE_KEEP_DIRECT_TOOL_NAMES).toEqual(KEEP_DIRECT_TOOL_NAMES);
    expect([...SAUCE_KEEP_DIRECT_TOOL_NAMES].sort()).toEqual([...KEEP_DIRECT].sort());
  });
});