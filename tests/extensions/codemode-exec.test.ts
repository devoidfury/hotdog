// exec: the argv-only program spawn registered by the codemode extension.
// Direct spawn (NO shell), the spawn-time env allowlist (the top-level
// `execModelEnv` block), the shared agentSpawnEnv builder on both paths, the
// E1 required-scalar wire factory, registration, the two-door visibility rule
// (the shell doors are never on the wire while codemode shadows), and the door
// used the way it exists to be used: `tools.exec` from a real script, over the
// real bridge and executor.

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError } from "@core/error.ts";
import { HOOKS } from "@core/hooks.ts";
import { createToolExecutor } from "@core/tool-executor.ts";
import type { ToolContext } from "@core/extensions/tool-context.ts";
import type { Tool, ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { Workspace } from "@utils/workspace.ts";
import { createTestCore, ExtensionLoader } from "@read-receipt/hotdog/testing";
import {
  ExecTool,
  EXEC_TOOL_NAME,
  WIRE_TOOL_FACTORIES,
} from "@experimental/codemode/exec-tool.ts";
import { callableInfos, CodemodeBridge } from "@experimental/codemode/bridge.ts";
import { readRunJournal } from "@experimental/codemode/journal.ts";
import { createShadowHandler } from "@experimental/codemode/shadow.ts";
import { MockLLMClient, buildStreamResponse, createFixture, MockTool } from "../helpers.ts";
import { mountCodemodeDataDir } from "../fixtures/codemode-bridge.ts";

const root = mkdtempSync(join(tmpdir(), "hotdog-exec-tool-"));
const ws = new Workspace(root);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function ctx(store: Record<string, unknown> = { workspace: ws }): ToolContext {
  return { get: (k: string) => store[k] } as unknown as ToolContext;
}

interface ResultLike {
  success: boolean;
  output: string;
  error: string | null;
  metadata?: Map<string, string>;
  hint?: string | null;
}

function makeTool(over: Partial<ConstructorParameters<typeof ExecTool>[0]> = {}): ExecTool {
  return new ExecTool({
    timeoutMs: 15_000,
    killGraceMs: 200,
    maxOutputChars: 1_000_000,
    modelEnvAllow: [],
    ...over,
  });
}

async function run(t: ExecTool, args: Record<string, unknown>): Promise<ResultLike> {
  return (await t.execute(args, ctx())) as unknown as ResultLike;
}

describe("exec envelope", () => {
  const tool = makeTool();

  it("declares exactly {command, args?, env?} with additionalProperties false", () => {
    const def = tool.toToolDef() as {
      function: { parameters: Record<string, unknown> };
    };
    const params = def.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(Object.keys(params.properties).sort()).toEqual(["args", "command", "env"]);
    expect(params.required).toEqual(["command"]);
    expect(params.additionalProperties).toBe(false);
  });

  it("carries the argv shellCall descriptor and rides the worker plane", () => {
    expect(tool.metadata.shellCall).toEqual({
      shape: "argv",
      commandParam: "command",
      argsParam: "args",
      envSpawnGated: true,
    });
    expect(tool.metadata.execution).toBe("worker");
    expect(tool.metadata.sideEffects).toBe(true);
  });

  it("rejects unknown keys, non-string argv, and non-string env values BEFORE spawning", async () => {
    const r1 = await run(tool, { command: "echo", timeout: 5 });
    expect(r1.success).toBe(false);
    expect(r1.error).toContain("timeout");
    const r2 = await run(tool, { command: "echo", args: ["ok", 7] });
    expect(r2.success).toBe(false);
    expect(r2.error).toContain("args");
    const r3 = await run(tool, { command: "echo", env: { A: 5 } });
    expect(r3.success).toBe(false);
    expect(r3.error).toContain("env");
    const r4 = await run(tool, null as unknown as Record<string, unknown>);
    expect(r4.success).toBe(false);
  });
});

describe("exec spawn (no shell)", () => {
  it("argv elements pass through verbatim: shell metacharacters are data", async () => {
    const r = await run(makeTool(), { command: "echo", args: ["a;b && c", "|", "x > y"] });
    expect(r.success).toBe(true);
    expect(r.output).toBe("a;b && c | x > y\n");
    expect(r.metadata?.get("exit_code")).toBe("0");
  });

  it("runs from the workspace root and reports the exit code", async () => {
    const { realpathSync } = await import("node:fs");
    const r = await run(makeTool(), { command: "pwd" });
    expect(r.success).toBe(true);
    expect(r.output.trim()).toBe(realpathSync(ws.root));
    const bad = await run(makeTool(), { command: "false" });
    expect(bad.success).toBe(true); // the SPAWN succeeded; the program failed
    expect(bad.metadata?.get("exit_code")).toBe("1");
  });

  it("a missing program is an error result, not a crash", async () => {
    const r = await run(makeTool(), { command: "definitely-not-a-program-xyz" });
    expect(r.success).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it("timeout kills the group and rejects with the retryable timeout line", async () => {
    await expect(
      makeTool({ timeoutMs: 200 }).execute({ command: "sleep", args: ["30"] }, ctx()),
    ).rejects.toThrow(/timed out after 200ms/);
  });

  it("an already-aborted run never spawns", async () => {
    const ac = new AbortController();
    ac.abort();
    const c = ctx({ workspace: ws, abortSignal: ac.signal });
    await expect(makeTool().execute({ command: "echo" }, c)).rejects.toThrow(/cancel/i);
  });
});

describe("exec env gate", () => {
  it("a model-set name outside the allowlist is a hard refusal carrying an error", async () => {
    const tool = makeTool({ modelEnvAllow: ["LANG"] });
    const r = await run(tool, { command: "printenv", env: { LD_PRELOAD: "/tmp/evil.so" } });
    expect(r.success).toBe(false);
    expect(r.error).toContain("LD_PRELOAD");
    expect(r.error).toContain("LANG"); // names the allowlist it tripped on
  });

  it("allowlisted env merges last over the scrubbed agent env", async () => {
    process.env.HOTDOG_EXEC_TEST_SECRET = "s3cr3t-never-spawns";
    try {
      const tool = makeTool({ modelEnvAllow: ["LANG", "LC_ALL"], envScrubbing: true });
      const r = await run(tool, {
        command: "printenv",
        env: { LANG: "zz_ZZ.model", LC_ALL: "C" },
      });
      expect(r.success).toBe(true);
      const lines = new Map(
        r.output
          .split("\n")
          .filter((l) => l.includes("="))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      );
      expect(lines.get("LANG")).toBe("zz_ZZ.model"); // model value WINS (merged last)
      expect(lines.get("AGENT")).toBe("hotdog"); // the scrubbed agent defaults survive
      expect(r.output).not.toContain("s3cr3t-never-spawns"); // the base is scrubbed
    } finally {
      delete process.env.HOTDOG_EXEC_TEST_SECRET;
    }
  });

  it("no allowlist (unset config, bare double): ANY env name refuses, env-less calls run", async () => {
    const tool = makeTool({ modelEnvAllow: [] });
    const denied = await run(tool, { command: "echo", env: { HARMLESS: "1" } });
    expect(denied.success).toBe(false);
    expect(denied.error).toContain("HARMLESS");
    const plain = await run(tool, { command: "echo", args: ["fine"] });
    expect(plain.success).toBe(true);
  });
});

describe("exec wire factory (E1 required scalar)", () => {
  it("refuses a wire ctx without execModelEnv.allow instead of defaulting it", () => {
    expect(() => WIRE_TOOL_FACTORIES.exec!({} as never)).toThrow(ConfigError);
    expect(() => WIRE_TOOL_FACTORIES.exec!({ execModelEnv: {} })).toThrow(ConfigError);
    expect(() => WIRE_TOOL_FACTORIES.exec!({ execModelEnv: { allow: "LANG" } } as never)).toThrow(ConfigError);
  });

  it("builds from a complete ctx and enforces the ALLOWLIST that rode the wire", async () => {
    const tool = WIRE_TOOL_FACTORIES.exec!({
      execModelEnv: { allow: ["LANG"] },
      envScrubbing: true,
    });
    const ok = (await tool.execute({ command: "echo", args: ["hi"] }, ctx())) as unknown as ResultLike;
    expect(ok.success).toBe(true);
    expect(ok.output).toBe("hi\n");
    const denied = (await tool.execute({ command: "echo", env: { FOO: "1" } }, ctx())) as unknown as ResultLike;
    expect(denied.success).toBe(false);
    expect(denied.error).toContain("FOO");
  });
});

describe("exec registration + two-door visibility", () => {
  const EXT_SPEC = "@experimental/codemode/index.ts";

  async function bootCodemode(config: Record<string, unknown> = {}) {
    const core = createTestCore({ config });
    const loader = new ExtensionLoader(core);
    const inst = await loader.load("codemode", EXT_SPEC);
    expect(inst).not.toBeNull();
    // A second shell door, declared the way the shipped bash declares itself.
    core.toolRegistry.register(
      "bash",
      new MockTool({
        name: "bash",
        metadata: {
          sideEffects: true,
          difficulty: 2,
          shellCall: { shape: "text", commandParam: "command" },
        },
      }) as never,
    );
    return core;
  }

  it("codemode registers exec with its argv descriptor (and only codemode does)", async () => {
    const core = await bootCodemode();
    const meta = core.toolRegistry.getMetadata(EXEC_TOOL_NAME) as ToolMetadata;
    expect(meta?.shellCall).toEqual({
      shape: "argv",
      commandParam: "command",
      argsParam: "args",
      envSpawnGated: true,
    });
    // The bare core (no codemode loaded) has no exec door at all.
    const bare = createTestCore();
    expect(bare.toolRegistry.has(EXEC_TOOL_NAME)).toBe(false);
  });

  it("two doors, never both on the wire: shadow drops every shellCall-bearing def", async () => {
    const core = await bootCodemode({ codeMode: { enabled: true } });
    const handler = createShadowHandler(core as unknown as CoreContext);
    const names = core.toolRegistry.getAll().map(([n]) => n);
    expect(names).toContain("bash");
    expect(names).toContain(EXEC_TOOL_NAME);
    const defs = names.map((name) => ({
      type: "function" as const,
      function: { name, description: "", parameters: { type: "object", properties: {} } },
    }));
    const out = handler({ toolDefs: defs, agent: {} } as never);
    const wire = new Set((out?.toolDefs ?? defs).map((d) => d.function.name));
    // Expressed on the descriptor, not a name table: NO tool carrying a
    // shellCall descriptor is declared while codemode shadows -- neither the
    // text door (bash) nor the argv door (exec).
    const shellNames = core.toolRegistry
      .getAllWithMetadata()
      .filter((t) => t.metadata.shellCall)
      .map((t) => t.name);
    expect(shellNames.length).toBeGreaterThan(0);
    for (const n of shellNames) expect(wire.has(n)).toBe(false);
    // And the model never sees exec either way: it is script-only.
    expect(wire.has("codemode")).toBe(true);
  });

  it("codemode disabled: the whole codemode surface (exec included) leaves the wire, the text door stays", async () => {
    const core = await bootCodemode({ codeMode: { enabled: false } });
    const handler = createShadowHandler(core as unknown as CoreContext);
    const defs = ["codemode", "head", "tail", "exec", "bash", "read"].map((name) => ({
      type: "function" as const,
      function: { name, description: "", parameters: { type: "object", properties: {} } },
    }));
    const out = handler({ toolDefs: defs, agent: {} } as never);
    const wire = new Set((out?.toolDefs ?? defs).map((d) => d.function.name));
    for (const gone of ["codemode", "head", "tail", EXEC_TOOL_NAME]) expect(wire.has(gone)).toBe(false);
    expect(wire.has("bash")).toBe(true); // no codemode -> shadow silent, bash declared
  });

  it("the inline env gate follows the config block (no code-resident default)", async () => {
    const core = await bootCodemode(); // no codeMode block: allowlist absent
    const tool = core.toolRegistry.get(EXEC_TOOL_NAME) as Tool;
    const denied = (await tool.execute({ command: "echo", env: { LANG: "C" } }, ctx())) as unknown as ResultLike;
    expect(denied.success).toBe(false); // unset allowlist denies every name
    const ok = (await tool.execute({ command: "echo", args: ["ok"] }, ctx())) as unknown as ResultLike;
    expect(ok.success).toBe(true);

    const configured = await bootCodemode({ execModelEnv: { allow: ["LANG"] } });
    const tool2 = configured.toolRegistry.get(EXEC_TOOL_NAME) as Tool;
    const allowed = (await tool2.execute({ command: "printenv", args: ["LANG"], env: { LANG: "x_y" } }, ctx())) as unknown as ResultLike;
    expect(allowed.success).toBe(true);
    expect(allowed.output.trim()).toBe("x_y");
  });
});

// ── script end-to-end: the door exists FOR the script ───────────────────────
// A real fenced/absent child calls `tools.exec({...})`; the frame crosses to
// the real host pipeline (schema validation, TOOL_CALL gate, digest, run
// journal) and the host spawns. Everything the unit pins, proven across the
// NDJSON boundary: argv arriving verbatim is a WIRE property here, not only a
// tool property, and the env gate's refusal must reach the script as a
// rejection it can catch.

describe("exec from a script (real bridge, real executor)", () => {
  mountCodemodeDataDir();

  it("argv stays data across the frames, the env gate answers as a rejection, and the host records every call", async () => {
    const core = createTestCore({ config: { codeMode: { enabled: true } } });
    const loader = new ExtensionLoader(core);
    const inst = await loader.load("codemode", "@experimental/codemode/index.ts");
    expect(inst).not.toBeNull();

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: "done",
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      ],
    });
    const { agent } = createFixture({
      hooks: core.hooks,
      toolRegistry: core.toolRegistry,
      mockLLM,
    });
    await agent.run("go");

    // Policy set (the script authority) carries exec; the wire does not.
    const defs = await agent.getToolDefs();
    const policy = defs.map((d) => d.function.name);
    expect(policy).toContain(EXEC_TOOL_NAME);
    const wire = (mockLLM.lastToolDefs ?? []).map(
      (d) => (d as { function?: { name?: string } }).function?.name ?? "",
    );
    expect(wire).toContain("codemode");
    expect(wire).not.toContain(EXEC_TOOL_NAME);

    const gateRows: Array<{ toolName: string; parentToolCallId?: string }> = [];
    core.hooks.on(
      HOOKS.TOOL_CALL,
      (p: { toolName: string; parentToolCallId?: string }) => {
        gateRows.push({ toolName: p.toolName, parentToolCallId: p.parentToolCallId });
      },
      "exec-e2e-gate-spy",
    );

    const executor = createToolExecutor({
      toolRegistry: core.toolRegistry,
      hooks: core.hooks,
      emitOutput: () => {},
      workspaceRoots: [root],
      workspaceDeny: null,
      maxRetries: 0,
      toolRetryDelay: 0,
      isRestoring: () => false,
      agent,
    });

    const bridge = new CodemodeBridge();
    const outcome = await bridge.run({
      code: [
        // Operators are data: the whole element crosses as ONE argument.
        "const verbatim = await tools.exec({ command: 'echo', args: ['a;b && c', '|', 'x > y'] });",
        // A non-zero exit is a normal result, not a rejection; the code
        // folds into the text as `[exit 3]` so the script can branch.
        "const failed = await tools.exec({ command: 'sh', args: ['-c', 'echo oops >&2; exit 3'] });",
        // Unconfigured host: the env allowlist is empty, so ANY name refuses,
        // and the refusal is a catchable rejection, not a silent drop.
        "let refused = 'NOT REFUSED';",
        "try { await tools.exec({ command: 'echo', env: { LD_PRELOAD: '/tmp/e.so' } }); }",
        "catch (e) { refused = String(e && e.message ? e.message : e); }",
        "return JSON.stringify({ verbatim, failed, refused });",
      ].join("\n"),
      toolNames: policy,
      toolDefs: callableInfos(defs, (n) => core.toolRegistry.getMetadata(n)),
      timeoutMs: 30_000,
      roots: [root],
      callId: "cm-exec-1",
      dispatch: (name, input, opts) => executor.executeToolCall(name, input, opts),
    });

    expect(outcome.error).toBeNull();
    const value = JSON.parse(String(outcome.value)) as {
      verbatim: string;
      failed: string;
      refused: string;
    };
    expect(value.verbatim).toBe("a;b && c | x > y\n");
    expect(value.failed).toBe("oops\n[exit 3]");
    expect(value.refused).toContain("LD_PRELOAD");
    expect(value.refused).toContain("execModelEnv.allow");

    // Gate rows: every inner exec passed the real gate, parented to the
    // codemode call that dispatched it.
    expect(gateRows.map((g) => g.toolName)).toEqual([EXEC_TOOL_NAME, EXEC_TOOL_NAME, EXEC_TOOL_NAME]);
    for (const g of gateRows) expect(g.parentToolCallId).toBe("cm-exec-1");

    // Host-recorded digest: the refusal is an error row (the script caught it;
    // the host still says what happened). The non-zero exit rides the row as
    // a `-> exit 3` note: an ok call whose PROGRAM failed stays legible.
    expect(outcome.digest.map((d) => `${d.name}(${d.status}${d.note ? ` ${d.note}` : ""})`)).toEqual([
      "exec(ok)",
      "exec(ok -> exit 3)",
      "exec(error)",
    ]);

    // The run journal answers "what actually ran" for the whole script.
    const journalLines = await readRunJournal(outcome.runDir);
    expect(journalLines.filter((l) => l.ev === "call_started").map((l) => l.name)).toEqual([
      EXEC_TOOL_NAME,
      EXEC_TOOL_NAME,
      EXEC_TOOL_NAME,
    ]);
    expect(journalLines.filter((l) => l.ev === "call_answered")).toHaveLength(3);
  });
});
