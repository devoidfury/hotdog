/**
 * "Allow and save rule" against the REAL write transaction: the gate's save
 * path appends the vetted rule into userGate.allow through the panel's own
 * list-edit chain (edit lock, compile guard, post-write verify, rollback on
 * doubt) and then runs the live half (reresolve -> prepare -> swap -> apply),
 * so the very NEXT gated call is decided by the saved rule -- no restart, and
 * not by a session memo (the follow-up call runs with no prompt seam at all).
 * The persisted path is printed; a rule already carried is never duplicated;
 * and the offer itself is withheld for the unsafe shapes (the matrix of
 * vetting cases lives in tests/extensions/user-gate.test.ts -- here: the
 * handler-side wiring on a real host).
 */
import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOOKS, type GateAction } from "@core/hooks.ts";
import { logger } from "@utils/logger.ts";
import { create as createUserGate } from "@extensions/user-gate/index.ts";
import { saveApprovalRule } from "@extensions/user-gate/persist.ts";
import { Workspace } from "@utils/workspace.ts";
import type { HookPayloads } from "@core/extensions/types.ts";
import { bootLive, seedFile, withShadowEnvCleared, type LiveEnv } from "./probes.ts";

type ToolCallPayload = HookPayloads["tool:call"];
type ToolCallHandler = (payload: ToolCallPayload) => Promise<GateAction | undefined>;

const gateSeed = () => ({
  ...seedFile(),
  userGate: { enabled: true, default: "ask", allow: ["bash.cmd=git"], deny: [] },
});

let env: LiveEnv;
let gate: ToolCallHandler;
let releaseGate: (() => void) | null = null;

beforeAll(async () => {
  env = await bootLive(gateSeed());
  const instance = createUserGate(env.core);
  gate = instance.hooks?.[HOOKS.TOOL_CALL] as unknown as ToolCallHandler;
  releaseGate = instance.hooks?.[HOOKS.SHUTDOWN_CLEANUP] as unknown as (() => void) | null;
  expect(gate, "an enabled gate ships a TOOL_CALL handler").toBeTypeOf("function");
});

afterAll(() => {
  releaseGate?.();
  env?.cleanup();
});

const ws = new Workspace("/ws");
const file = () => JSON.parse(readFileSync(join(env.dir, "defaults.json"), "utf-8"));

let callSeq = 0;
function call(
  command: string,
  over: {
    answer?: string;
    asked?: Array<Record<string, unknown>>;
    emitted?: Array<{ type: string; data: unknown }>;
  } = {},
): ToolCallPayload {
  const bag: Record<string, unknown> = { workspace: ws };
  if (over.answer !== undefined) {
    bag["input"] = {
      isInteractive: () => true,
      collectAnswers: (qs: Record<string, unknown>[]) => {
        over.asked?.push(qs[0] ?? {});
        return { approve: over.answer };
      },
    };
  }
  return {
    toolCallId: `save-call-${++callSeq}`,
    toolName: "bash",
    input: JSON.stringify({ command }),
    agent: {
      sessionId: "gate-session",
      emitOutput: (t: string, d: unknown) => over.emitted?.push({ type: t, data: d }),
    },
    toolCtx: { get: (k: string) => bag[k] },
  } as unknown as ToolCallPayload;
}

describe("user-gate allow-and-save: the write lands and goes live", () => {
  it("the fourth answer appends the rule, prints the path, and journals scope persisted", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const emitted: Array<{ type: string; data: unknown }> = [];
    const logged: string[] = [];
    const spy = spyOn(logger, "info").mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });
    try {
      const action = await withShadowEnvCleared(() =>
        gate(call("make", { answer: "allow and save rule", asked, emitted })),
      );
      expect(action).toBeUndefined(); // allowed, no verdict adopted
    } finally {
      spy.mockRestore();
    }

    // The prompt carried the fourth answer between the two allows.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.options).toEqual([
      "allow once",
      "allow for session",
      "allow and save rule",
      "deny",
      "cancel turn",
    ]);

    // The file holds the appended rule, next to the boot one (byte-surgical
    // list append -- the existing element survived).
    expect(file().userGate.allow).toEqual(["bash.cmd=git", "bash.cmd=make"]);

    // The persisted path was printed for the operator.
    expect(logged.join("\n")).toContain(join(env.dir, "defaults.json"));
    expect(logged.join("\n")).toContain("rule saved");

    // The verdict journal: persisted scope, joined to the ask's toolCallId.
    const v = emitted.find((e) => e.type === "approval")!.data as Record<string, unknown>;
    expect(v.verdict).toBe("allow");
    expect(v.scope).toBe("persisted");
    expect(v.toolCallId).toBe("save-call-1");
  });

  it("the saved rule -- not the memo -- decides the next call: no seam, still allowed", async () => {
    // No input seam at all: an ask would fail closed here. Silence means the
    // live prepare/apply swap landed and the rule set covers the call.
    // `make`, not `ls`: under the mode matrix the safe set runs without a
    // rule at all, so only a command the SAFE tier does NOT vouch for proves
    // the SAVED RULE is what allows it.
    const action = await gate(call("make"));
    expect(action).toBeUndefined();
    // And a sibling command the rule does NOT cover still reaches the ask.
    const action2 = await gate(call("uptime"));
    expect(action2?.action).toBe("block"); // no seam -> fail-closed on the ask
  });

  it("an already-carried entry is never appended twice", async () => {
    const before = readFileSync(join(env.dir, "defaults.json"), "utf-8");
    const res = await withShadowEnvCleared(() =>
      saveApprovalRule(env.core, ["bash.cmd=git"]),
    );
    expect(res.ok).toBe(true);
    expect(readFileSync(join(env.dir, "defaults.json"), "utf-8")).toBe(before);
  });

  it("the unsafe shapes are not offered on a real host (banned argv0, compound)", async () => {
    // Commands no earlier row covers outright (a covered command would ALLOW
    // and never reach the prompt): sh is banned-class, and `git status | wc
    // -l` stays uncovered on the wc segment -- and a compound line never
    // earns a save offer no matter what it covers.
    for (const command of ["sh run.sh", "git status | wc -l"]) {
      const asked: Array<Record<string, unknown>> = [];
      const action = await gate(call(command, { answer: "allow once", asked }));
      expect(action).toBeUndefined(); // the call itself rides on (allow once)
      expect(asked).toHaveLength(1);
      expect(asked[0]!.options).not.toContain("allow and save rule");
    }
  });

  it("a mid-list failure reports the entries that landed", async () => {
    // Appends are per-entry: the good one persists, the invalid one is
    // refused by the pre-write compile guard, and `saved` says exactly what
    // is in the file (no silent partial writes).
    const res = await withShadowEnvCleared(() =>
      saveApprovalRule(env.core, ["bash.cmd=uptime", "oops."]),
    );
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("unreachable");
    expect(res.saved).toEqual(["bash.cmd=uptime"]);
    expect(file().userGate.allow).toContain("bash.cmd=uptime");
    expect(file().userGate.allow).not.toContain("oops.");
  });

  it("a first-entry failure saves nothing", async () => {
    const res = await withShadowEnvCleared(() => saveApprovalRule(env.core, ["oops."]));
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("unreachable");
    expect(res.saved).toEqual([]);
  });
});
