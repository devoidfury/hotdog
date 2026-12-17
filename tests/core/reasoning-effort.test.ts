// Reasoning-effort resolution: /reasoning override > profile pin > model entry > unset.
// The three edges around the chain get pinned here too -- subagents omit the
// override rung, a profile switch moves the pin (and only the pin), and the
// config-vs-.profile.md merge picks a winner per side.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Agent } from "@core/agent.ts";
import { HOOKS, createHooks } from "@core/hooks.ts";
import { createFixture, type MockLLMClient } from "../helpers.ts";
import { allProfilesForSwitch, ProfileManager } from "@core/config/profiles.ts";
import { normalizeConfigKeys } from "@core/config/index.ts";
import type { SwitchProfile } from "@core/config/profiles.ts";
import { TaskManager } from "@core/session/task-manager.ts";
import { DelegateTaskTool } from "@extensions/subagents/subagents.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { createAgentFactory } from "@core/agent-factory.ts";
import { handleReasoning } from "@core/command-handlers.ts";
import { sessionCreatedPayload } from "@extensions/websocket/session-created.ts";

const registry = {
  "p1/thinky": { name: "p1/thinky", contextLimit: 128000, reasoningEffort: "low" },
  "p1/plain": { name: "p1/plain", contextLimit: 128000 },
};

/** SwitchProfile shape (see config/profiles.ts). */
function profile(overrides: Partial<SwitchProfile> = {}): SwitchProfile {
  return {
    body: "",
    model: null,
    whitelistTools: null,
    blacklistTools: [],
    manager: false,
    ...overrides,
  };
}

/** One turn, then the effort the run actually put on the wire. */
async function wireEffort(agent: Agent, mock: MockLLMClient): Promise<unknown> {
  await agent.run("hi");
  return mock.lastModelConfig!.reasoningEffort;
}

describe("reasoning effort resolution chain", () => {
  it("the model entry supplies the effort when nothing is pinned", async () => {
    const { agent, mockLLM } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    expect(await wireEffort(agent, mockLLM)).toBe("low");
  });

  it("a profile pin beats the model entry", async () => {
    const { agent, mockLLM } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    expect(await wireEffort(agent, mockLLM)).toBe("max");
  });

  it("a profile pin beats a model that declares none", async () => {
    const { agent, mockLLM } = createFixture({
      model: "p1/plain",
      modelRegistry: registry,
      profileReasoningEffort: "medium",
    });
    expect(await wireEffort(agent, mockLLM)).toBe("medium");
  });

  it("nothing pinned anywhere leaves the effort off the request", async () => {
    const { agent, mockLLM } = createFixture({ model: "p1/plain", modelRegistry: registry });
    expect(await wireEffort(agent, mockLLM)).toBeUndefined();
  });

  it("the /reasoning override beats the profile pin", async () => {
    const { agent, mockLLM } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    agent.reasoningEffort = "high";
    expect(await wireEffort(agent, mockLLM)).toBe("high");
  });

  it("/reasoning unset falls back through the pin to the model", async () => {
    const { agent, mockLLM } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    agent.reasoningEffort = "high";
    expect(await wireEffort(agent, mockLLM)).toBe("high");

    agent.reasoningEffort = undefined;
    expect(await wireEffort(agent, mockLLM)).toBe("max");

    agent.applyProfile("bare", profile());
    expect(await wireEffort(agent, mockLLM)).toBe("low");
  });
});

describe("an empty effort means unset on both sides", () => {
  const entries = {
    "p1/blank": { name: "p1/blank", contextLimit: 128000, reasoningEffort: "" },
    "p1/low": { name: "p1/low", contextLimit: 128000, reasoningEffort: "low" },
    "p1/plain": { name: "p1/plain", contextLimit: 128000 },
  };

  // The label and the wire used to carry two different rules for "unset": the
  // getter truthiness-tested the model entry while the wire tested `!= null`,
  // so a hand-written `"reasoning_effort": ""` reached the provider as an empty
  // string under a label that said unset. Every case checks both sides against
  // ONE expectation, so a rule that drifts on either side fails here rather
  // than in two independent copies of the check.
  const cases: Array<{
    name: string;
    model: string;
    pin?: string;
    override?: string;
    want: string | undefined;
  }> = [
    { name: "a model entry declaring an empty effort", model: "p1/blank", want: undefined },
    { name: "an empty profile pin over a declaring model", model: "p1/low", pin: "", want: "low" },
    { name: "an empty profile pin over a bare model", model: "p1/plain", pin: "", want: undefined },
    { name: "a real pin still outranks an empty entry", model: "p1/blank", pin: "max", want: "max" },
    { name: "a real override still outranks an empty pin", model: "p1/low", pin: "", override: "high", want: "high" },
    // The public setter is an API boundary, so it coerces like every other
    // entry point: assigning "" is no override, not an empty level on the wire.
    { name: "an empty override assignment is no override", model: "p1/low", override: "", want: "low" },
  ];

  for (const c of cases) {
    it(`${c.name}: the label and the wire name the same effort`, async () => {
      const { agent, mockLLM } = createFixture({
        model: c.model,
        modelRegistry: entries,
        profileReasoningEffort: c.pin,
      });
      if (c.override !== undefined) agent.reasoningEffort = c.override;
      expect(agent.reasoningStatus.effort).toBe(c.want);
      expect(await wireEffort(agent, mockLLM)).toBe(c.want);
    });
  }
});

describe("applyProfile moves the pin, not the override", () => {
  it("lands the profile's pin on the session", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.applyProfile("pinned", profile({ reasoningEffort: "max" }));
    expect(agent.reasoningEffort).toBe("max");
  });

  it("a profile declaring no pin clears the previous profile's", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.applyProfile("pinned", profile({ reasoningEffort: "max" }));
    agent.applyProfile("bare", profile());
    expect(agent.reasoningEffort).toBeUndefined();
  });

  it("a runtime override survives the switch and outranks the new pin", async () => {
    const { agent, mockLLM } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.reasoningEffort = "high";
    agent.applyProfile("pinned", profile({ reasoningEffort: "max" }));
    expect(await wireEffort(agent, mockLLM)).toBe("high");
    agent.reasoningEffort = undefined;
    expect(await wireEffort(agent, mockLLM)).toBe("max");
  });

  it("emits one sessionState frame per effective change", () => {
    const emitted: Array<{ key: string; value: unknown }> = [];
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      sink: { emit: (e) => { emitted.push(e as never); } },
    });
    const frames = () => emitted.filter((e) => e.key === "effectiveReasoningEffort").map((e) => e.value);

    agent.reasoningEffort = "high";
    agent.applyProfile("pinned", profile({ reasoningEffort: "max" }));
    expect(frames()).toEqual(["high"]);

    agent.reasoningEffort = undefined;
    expect(frames()).toEqual(["high", "max"]);

    // The bare profile falls through to the model's own effort: the frame
    // carries the chain's answer, not just the pinned rungs.
    agent.applyProfile("bare", profile());
    expect(frames()).toEqual(["high", "max", "low"]);
  });
});

describe("reasoningStatus attributes the answering rung", () => {
  it("the /reasoning override answers", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.reasoningEffort = "high";
    expect(agent.reasoningStatus).toEqual({ effort: "high", source: "override" });
  });

  it("a profile pin answers when nothing overrides it", () => {
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    expect(agent.reasoningStatus).toEqual({ effort: "max", source: "profile" });
  });

  it("the override outranks the pin in the attribution too", () => {
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    agent.reasoningEffort = "high";
    expect(agent.reasoningStatus).toEqual({ effort: "high", source: "override" });
  });

  it("the model entry answers when nothing is pinned", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    expect(agent.reasoningStatus).toEqual({ effort: "low", source: "model" });
  });

  it("nothing pinned and no model effort leaves the chain unset", () => {
    const { agent } = createFixture({ model: "p1/plain", modelRegistry: registry });
    expect(agent.reasoningStatus).toEqual({ effort: undefined, source: null });
  });
});

describe("the wire pair carries the rung", () => {
  function frameSink() {
    const emitted: Array<{ key: string; value: unknown }> = [];
    return { emitted, sink: { emit: (e: unknown) => { emitted.push(e as never); } } };
  }
  const byKey = (emitted: Array<{ key: string; value: unknown }>, key: string) =>
    emitted.filter((e) => e.key === key).map((e) => e.value);

  it("emits the value and its rung together", () => {
    const { emitted, sink } = frameSink();
    const { agent } = createFixture({ model: "p1/plain", modelRegistry: registry, sink });
    agent.reasoningEffort = "high";
    expect(byKey(emitted, "effectiveReasoningEffort")).toEqual(["high"]);
    expect(byKey(emitted, "reasoningEffortSource")).toEqual(["override"]);
  });

  it("a model switch re-attributes the model rung", () => {
    // p1/thinky declares low; p1/plain declares none. The boot pair rides
    // the attach frame, so the first switch emits only the real move.
    const { emitted, sink } = frameSink();
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry, sink });
    expect(emitted).toHaveLength(0);

    agent.model = "p1/plain";
    expect(byKey(emitted, "effectiveReasoningEffort")).toEqual([null]);
    expect(byKey(emitted, "reasoningEffortSource")).toEqual([null]);

    agent.model = "p1/thinky";
    expect(byKey(emitted, "effectiveReasoningEffort")).toEqual([null, "low"]);
    expect(byKey(emitted, "reasoningEffortSource")).toEqual([null, "model"]);
  });
});

describe("/reasoning status text attributes the rung", () => {
  it("bare: names the override", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.reasoningEffort = "high";
    const { content } = handleReasoning(agent);
    expect(content).toContain("high");
    expect(content).toContain("set with /reasoning");
  });

  it("bare: names the profile pin", () => {
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    const { content } = handleReasoning(agent);
    expect(content).toContain("max");
    expect(content).toContain("profile pin");
  });

  it("bare: names the model entry when nothing is pinned", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    const { content } = handleReasoning(agent);
    expect(content).toContain("low");
    expect(content).toContain("from the model");
    expect(content).not.toContain("omitted");
  });

  it("bare: keeps the omitted-from-requests text when nothing answers", () => {
    const { agent } = createFixture({ model: "p1/plain", modelRegistry: registry });
    const { content } = handleReasoning(agent);
    expect(content).toContain("not set");
    expect(content).toContain("omitted from requests");
  });

  it("unset under a pinning profile says what now applies, not 'omitted'", () => {
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    agent.reasoningEffort = "high";
    const { content } = handleReasoning(agent, "unset");
    expect(agent.reasoningEffort).toBe("max"); // resolution unchanged: the pin answers
    expect(content).toContain("the profile pin (max) now applies");
    expect(content).not.toContain("omitted");
  });

  it("unset under a model-declaring entry names the model's effort", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.reasoningEffort = "high";
    const { content } = handleReasoning(agent, "unset");
    expect(content).toContain("the model's effort (low) now applies");
    expect(content).not.toContain("omitted");
  });

  it("unset with nothing underneath keeps the omitted text", () => {
    const { agent } = createFixture({ model: "p1/plain", modelRegistry: registry });
    agent.reasoningEffort = "high";
    const { content } = handleReasoning(agent, "unset");
    expect(content).toContain("omitted from requests");
  });
});

describe("the attach payload carries the rung", () => {
  function payloadFor(agent: Agent): Record<string, unknown> {
    return sessionCreatedPayload(
      { get: () => ({ agent }), getRow: () => null, sttEnabled: false, toolExecLabel: () => "" } as never,
      "attach-probe",
    ) as Record<string, unknown>;
  }

  it("override: the value and its rung ride the attach", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    agent.reasoningEffort = "high";
    const p = payloadFor(agent);
    expect(p.effectiveReasoningEffort).toBe("high");
    expect(p.reasoningEffortSource).toBe("override");
  });

  it("profile pin: the pin rides as the effective value", () => {
    const { agent } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    const p = payloadFor(agent);
    expect(p.effectiveReasoningEffort).toBe("max");
    expect(p.reasoningEffortSource).toBe("profile");
  });

  it("model entry: the model's own effort rides as the effective value", () => {
    const { agent } = createFixture({ model: "p1/thinky", modelRegistry: registry });
    const p = payloadFor(agent);
    expect(p.effectiveReasoningEffort).toBe("low");
    expect(p.reasoningEffortSource).toBe("model");
  });

  it("unset: null value, null rung", () => {
    const { agent } = createFixture({ model: "p1/plain", modelRegistry: registry });
    const p = payloadFor(agent);
    expect(p.effectiveReasoningEffort).toBeNull();
    expect(p.reasoningEffortSource).toBeNull();
  });
});

describe("subagents omit the override rung", () => {
  it("the spawn path carries no reasoning effort from the delegating session", async () => {
    let agentConfig: Record<string, unknown> | null = null;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (config: Record<string, unknown>) => {
        agentConfig = config;
        return { sessionId: "worker", hooks: { notifyHooks: async () => ({}) } } as never;
      },
      modelRegistry: registry as never,
      config: {} as never,
      maxIterations: 1,
      taskProfile: "default",
    });
    const tool = new DelegateTaskTool({ taskManager: manager });
    const ctx = new ToolContext();
    // The delegating session, mid-override: the parent runs at "high".
    ctx.set("agent", { sessionId: "sess-a", model: "p1/thinky", reasoningEffort: "high" });

    await tool.execute(JSON.stringify({ task_id: "t1", description: "go" }), ctx);

    expect(agentConfig).not.toBeNull();
    expect(agentConfig!.reasoningEffort).toBeUndefined();
    expect(Object.keys(agentConfig!)).not.toContain("reasoningEffort");
  });

  it("the factory wires the worker's profile pin, and nothing else", async () => {
    const factory = createAgentFactory(
      {
        hooks: { notifyHooks: async () => ({}), on: () => () => {} },
        toolRegistry: {},
        config: {},
      } as never,
      {
        resolved: {
          model: "p1/thinky",
          contextLimit: 128000,
          maxIterations: 1,
          profileName: "default",
          modelRegistry: registry,
          maxToolCallsPerIteration: 1,
          maxRetries: 1,
          toolRetryDelay: 0.001,
          toolExec: "inline",
          execFence: "probe",
        } as never,
        llmClient: {} as never,
        profiles: {
          pinned: { ...profile(), reasoningEffort: "max" },
          bare: profile(),
        },
      },
    );

    expect((await factory({ profileName: "pinned" })).reasoningEffort).toBe("max");
    expect((await factory({ profileName: "bare" })).reasoningEffort).toBeUndefined();
  });
});

describe("profile merge: config wins on reasoningEffort", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reasoning-effort-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allProfilesForSwitch takes the config value when both sides declare one", () => {
    const merged = allProfilesForSwitch({
      profileFiles: { fixer: { name: "fixer", reasoningEffort: "low" } },
      configProfiles: { fixer: { name: "fixer", reasoningEffort: "max" } },
    });
    expect(merged.fixer!.reasoningEffort).toBe("max");
  });

  it("the file's pin stands when config declares none", () => {
    const merged = allProfilesForSwitch({
      profileFiles: { fixer: { name: "fixer", reasoningEffort: "low" } },
      configProfiles: { fixer: { name: "fixer" } },
    });
    expect(merged.fixer!.reasoningEffort).toBe("low");
  });

  it("ProfileManager.getProfile agrees with the switch merge", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "fixer.profile.md"),
      "---\nreasoning_effort: low\n---\nBody",
    );
    const manager = await ProfileManager.create(tmpDir, {
      fixer: { name: "fixer", reasoningEffort: "max" } as never,
    });
    expect(manager.getProfile("fixer")!.reasoningEffort).toBe("max");
    expect(manager.getProfilesForSwitch().fixer!.reasoningEffort).toBe("max");
  });

  it("a defaults.json profile block normalizes like the rest of the file", () => {
    // profiles is not on normalizeConfigKeys' exception list (env objects,
    // modelPricing ids, userGate tool patterns): a profile's keys are field
    // names, so every spelling reaches reasoningEffort.
    const normalized = normalizeConfigKeys({
      profiles: { fixer: { reasoning_effort: "low", blacklist_tools: ["overwrite"] } },
    }) as { profiles: Record<string, Record<string, unknown>> };
    expect(normalized.profiles.fixer!.reasoningEffort).toBe("low");
    expect(normalized.profiles.fixer!.blacklistTools).toEqual(["overwrite"]);
  });

  it("a snake_case front-matter key normalizes like any other", async () => {
    fs.writeFileSync(path.join(tmpDir, "fixer.profile.md"), "---\nreasoning_effort: low\n---\nBody");
    const manager = await ProfileManager.create(tmpDir);
    expect(manager.getProfilesForSwitch().fixer!.reasoningEffort).toBe("low");
  });
});

// REASONING_CHANGE fires on REAL effective-effort moves only: never on the
// constructor's birth pin, never on a rung-only move (the effort did not move),
// and null is a real value (an attested unset), not a silence.

describe("REASONING_CHANGE fires on real effort moves only", () => {
  it("override moves fire old/new; rung-only moves stay silent", () => {
    const { agent, hooks } = createFixture({
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    const seen: Array<{ oldEffort: string | null; newEffort: string | null }> = [];
    hooks.on(HOOKS.REASONING_CHANGE, (p) => {
      const d = p as { oldEffort: string | null; newEffort: string | null };
      seen.push({ oldEffort: d.oldEffort, newEffort: d.newEffort });
    });
    // (The birth-pin silence is pinned by the next test, which wires its
    // listener before construction -- a post-hoc listener cannot see it.)

    agent.reasoningEffort = "high";
    expect(seen).toEqual([{ oldEffort: "max", newEffort: "high" }]);

    // Unset falls back to the pin: the effective effort moved again.
    agent.reasoningEffort = undefined;
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ oldEffort: "high", newEffort: "max" });

    // An override of the same value under the same pin: the rung changed,
    // the effort did not -- no attestation-worthy move.
    agent.reasoningEffort = "max";
    expect(seen).toHaveLength(2);
  });

  it("the constructor's birth pin fires nothing: the listener is wired before construction", () => {
    // createFixture builds the agent before a post-hoc hooks.on() could observe
    // a constructor-time fire, so this pre-wires the bus the agent is built on.
    const hooks = createHooks();
    const seen: Array<{ oldEffort: string | null; newEffort: string | null }> = [];
    hooks.on(HOOKS.REASONING_CHANGE, (p) => {
      const d = p as { oldEffort: string | null; newEffort: string | null };
      seen.push({ oldEffort: d.oldEffort, newEffort: d.newEffort });
    });
    const { agent } = createFixture({
      hooks,
      model: "p1/thinky",
      modelRegistry: registry,
      profileReasoningEffort: "max",
    });
    // The pin was seeded ("max" is the effective effort); the seeding guard keeps
    // that birth state from firing. Dropping !#reasoningSeeding makes the
    // constructor emit ["max"] into seen.
    expect(agent.reasoningStatus.effort).toBe("max");
    expect(seen).toHaveLength(0);
  });

  it("the model entry under a model switch fires with the effective move", () => {
    const { agent, hooks } = createFixture({ model: "p1/plain", modelRegistry: registry });
    const seen: Array<string | null> = [];
    hooks.on(HOOKS.REASONING_CHANGE, (p) => {
      seen.push((p as { newEffort: string | null }).newEffort);
    });
    agent.model = "p1/thinky";
    expect(seen).toEqual(["low"]);
  });
});