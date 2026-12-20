// The cron tool's shipped posture, end to end through the real gate: the
// schedule verb ASKS under the default config (the schema's own ask + tools
// defaults, not a hand-built bag), and the tool is manager-only so a worker
// session never sees it.

import { describe, it, expect } from "bun:test";
import { Workspace } from "@utils/workspace.ts";
import { deepMerge } from "@utils/objects.ts";
import { compileApprovalRules, decide, type ResolvedUserGateConfig } from "@utils/approvals/rules.ts";
import { extractTargets } from "@utils/approvals/index.ts";
import gateSchema from "@extensions/user-gate/extension.json";
import { CronTool } from "@experimental/cron/tool.ts";

const ws = new Workspace("/ws");

/** The SHIPPED userGate posture: the schema's own defaults, mode "allow". */
function shippedRules(): ReturnType<typeof compileApprovalRules> {
  const p = gateSchema.configSchema.userGate.properties;
  return compileApprovalRules({
    default: "allow",
    tools: p.tools.default as Record<string, string[]>,
    ask: p.ask.default as string[],
    deny: p.deny.default as string[],
  } satisfies ResolvedUserGateConfig);
}

function call(action: string) {
  const args = { action, schedule: "0 9 * * *", prompt: "p" };
  return { ...extractTargets("cron", args, ws, shippedRules()), tool: "cron" };
}

describe("cron's shipped gate posture", () => {
  it("the schedule, delete and rename verbs ask under the default allow mode", () => {
    for (const action of ["schedule", "delete", "rename"]) {
      const d = decide(call(action), shippedRules());
      expect(d.verdict).toBe("ask");
      expect(d.matched).toEqual([`cron.action=${action}`]);
    }
  });

  it("the read-only verbs and run stay on the mode's answer", () => {
    for (const action of ["list", "get", "run"]) {
      expect(decide(call(action), shippedRules()).verdict).toBe("allow");
    }
  });

  it("a user deny still blocks, and ask outranks allow (restating the list is the only way to stop asking)", () => {
    const blocked = compileApprovalRules({
      default: "allow",
      tools: { cron: ["action"] },
      ask: ["cron.action=schedule"],
      deny: ["cron"],
    });
    expect(decide(call("schedule"), blocked).verdict).toBe("deny");

    const bothLists = compileApprovalRules({
      default: "allow",
      tools: { cron: ["action"] },
      ask: ["cron.action=schedule"],
      allow: ["cron"],
    });
    expect(decide(call("schedule"), bothLists).verdict).toBe("ask");

    const restated = compileApprovalRules({ default: "allow", tools: { cron: ["action"] }, ask: [] });
    expect(decide(call("schedule"), restated).verdict).toBe("allow");
  });
});

describe("cron tool visibility", () => {
  it("is managerOnly, so a worker session never sees it", () => {
    expect(new CronTool({ service: null as never }).metadata.managerOnly).toBe(true);
  });
});

describe("the shipped tools entry under the config merge", () => {
  // userGate.tools is an OBJECT and the config merge is per-key (deepMerge):
  // restating OTHER keys keeps the shipped cron entry; only restating the
  // cron key itself replaces it. The docs must not claim otherwise.
  it("survives a restatement of other keys, and only cron: [] replaces it", () => {
    const shipped = { cron: ["action"] };
    expect(deepMerge(shipped, { other: ["statement"] })).toEqual({
      cron: ["action"],
      other: ["statement"],
    });
    expect(deepMerge(shipped, { cron: [] })).toEqual({ cron: [] });
  });
});
