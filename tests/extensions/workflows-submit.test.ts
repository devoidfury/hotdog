// Tests for the workflows `submit` tool: the jailed run-dir write path node
// workers get (read-only profiles included), its extension wiring, and the
// harness-side run-dir binding plumbing (TaskManager agentConfig stamp ->
// agent factory carry -> tool read). No mock.module anywhere.

import { afterAll, describe, expect, it } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { ToolRegistry } from "@core/extensions/tool-registry.ts";
import { HOOKS } from "@core/hooks.ts";
import { createAgentFactory } from "@core/agent-factory.ts";
import { TaskManager } from "@core/session/task-manager.ts";
import { create } from "@extensions/workflows/index.ts";
import { WorkflowRun } from "@extensions/workflows/engine.ts";
import { parseWorkflow } from "@extensions/workflows/workflow.ts";
import {
  MAX_SUBMIT_BYTES,
  WORKFLOW_SUBMIT_TOOL_NAME,
  WorkflowSubmitTool,
  boundWorkflowRunDir,
} from "@extensions/workflows/submit-tool.ts";

const tmpDirs: string[] = [];
function freshDir(prefix = "wf-submit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** A ToolContext shaped like the executor's: the calling agent mounted. */
function ctxFor(runDir: string | null): ToolContext {
  const ctx = new ToolContext();
  ctx.set("agent", runDir === null ? {} : { config: { workflowRunDir: runDir } });
  return ctx;
}

const tool = () => new WorkflowSubmitTool();

// ── tool definition ─────────────────────────────────────────────────────────

describe("WorkflowSubmitTool.toToolDef", () => {
  it("declares filename + content, both required", () => {
    const def = tool().toToolDef();
    expect(def.type).toBe("function");
    expect(def.function.name).toBe("submit");
    expect(def.function.parameters.required).toEqual(["filename", "content"]);
    // The run dir is NOT a parameter -- it is bound harness-side.
    expect(Object.keys(def.function.parameters.properties as object)).toEqual(["filename", "content"]);
  });

  it("metadata: pinned (read-only whitelists must not filter the contract tool), side-effecting", () => {
    const md = tool().metadata;
    expect(md.pinned).toBe(true);
    expect(md.sideEffects).toBe(true);
  });

  it("survives an explorer-style whitelist through the registry filter", () => {
    const reg = new ToolRegistry();
    reg.register(WORKFLOW_SUBMIT_TOOL_NAME, tool());
    reg.register("read", tool());
    // A read-only profile's whitelist keeps the contract tool (pinned).
    const filtered = reg.filter(["read"], null);
    expect(filtered.has(WORKFLOW_SUBMIT_TOOL_NAME)).toBe(true);
  });
});

// ── happy path ──────────────────────────────────────────────────────────────

describe("WorkflowSubmitTool.execute: happy path", () => {
  it("writes into the bound run dir and reports path + byte count", async () => {
    const dir = freshDir();
    const r = await tool().execute({ filename: "out.md", content: "hello" }, ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(r.output).toContain(join(realpathSync(dir), "out.md"));
    expect(r.output).toContain("5 bytes");
    // The tool jails via realpath (submit-tool.ts), so the reported path is
    // the resolved one; on macOS tmpdir is a symlink (/var -> /private/var).
    expect(r.metadata?.get("path")).toBe(join(realpathSync(dir), "out.md"));
    expect(r.metadata?.get("bytes")).toBe("5");
    expect(readFileSync(join(dir, "out.md"), "utf-8")).toBe("hello");
  });

  it("creates missing parent directories for nested filenames", async () => {
    const dir = freshDir();
    const r = await tool().execute({ filename: "sub/dir/out.txt", content: "x" }, ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(readFileSync(join(dir, "sub/dir/out.txt"), "utf-8")).toBe("x");
  });

  it("accepts a JSON-string input (the wire shape)", async () => {
    const dir = freshDir();
    const r = await tool().execute(JSON.stringify({ filename: "v.txt", content: "j" }), ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(readFileSync(join(dir, "v.txt"), "utf-8")).toBe("j");
  });

  it("writes the verdict file shape a node gate reads", async () => {
    const dir = freshDir();
    const r = await tool().execute({ filename: "a.verdict", content: "pass\nlooks good" }, ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(readFileSync(join(dir, "a.verdict"), "utf-8")).toBe("pass\nlooks good");
  });

  it("resolves the run dir through a symlinked path (jail root is canonical)", async () => {
    const parent = freshDir();
    const real = join(parent, "real-run");
    const link = join(parent, "link-run");
    mkdirSync(real);
    symlinkSync(real, link);
    const r = await tool().execute({ filename: "f.txt", content: "s" }, ctxFor(link));
    expect(r.isOk()).toBe(true);
    expect(readFileSync(join(real, "f.txt"), "utf-8")).toBe("s");
    // The reported path is the canonical one, inside the real dir.
    expect(r.metadata?.get("path")).toBe(join(realpathSync(real), "f.txt"));
  });
});

// ── jail: traversal, absolute paths, symlinks ───────────────────────────────

describe("WorkflowSubmitTool.execute: jail", () => {
  it("refuses '..' traversal (and the escaped target stays absent)", async () => {
    const parent = freshDir();
    const dir = join(parent, "run");
    mkdirSync(dir);
    for (const bad of ["../escape.txt", "a/../../escape.txt", "..", "a/.."]) {
      const r = await tool().execute({ filename: bad, content: "x" }, ctxFor(dir));
      expect(r.isErr()).toBe(true);
      expect(r.error).toContain(bad);
    }
    expect(existsSync(join(parent, "escape.txt"))).toBe(false);
  });

  it("refuses backslash-form traversal too (separator-agnostic)", async () => {
    const dir = freshDir();
    const r = await tool().execute({ filename: "..\\escape.txt", content: "x" }, ctxFor(dir));
    expect(r.isErr()).toBe(true);
  });

  it("refuses absolute paths", async () => {
    const dir = freshDir();
    for (const bad of ["/etc/hosts", "/tmp/wf-submit-abs.txt"]) {
      const r = await tool().execute({ filename: bad, content: "x" }, ctxFor(dir));
      expect(r.isErr()).toBe(true);
      expect(r.error).toContain("absolute");
    }
    expect(existsSync("/tmp/wf-submit-abs.txt")).toBe(false);
  });

  it("refuses a symlinked ancestor directory that resolves outside the run dir", async () => {
    const parent = freshDir();
    const dir = join(parent, "run");
    const outside = freshDir("wf-submit-outside-");
    mkdirSync(dir);
    symlinkSync(outside, join(dir, "evil"));
    const r = await tool().execute({ filename: "evil/x.txt", content: "x" }, ctxFor(dir));
    expect(r.isErr()).toBe(true);
    expect(r.error).toContain("symlink");
    expect(existsSync(join(outside, "x.txt"))).toBe(false);
  });

  it("allows a symlinked ancestor that resolves INSIDE the run dir", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "sub"), join(dir, "link"));
    const r = await tool().execute({ filename: "link/f.txt", content: "in" }, ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(readFileSync(join(dir, "sub/f.txt"), "utf-8")).toBe("in");
  });

  it("refuses a symlink sitting at the target (outside or inside)", async () => {
    const dir = freshDir();
    const outside = freshDir("wf-submit-outside-");
    writeFileSync(join(outside, "real.txt"), "old");
    symlinkSync(join(outside, "real.txt"), join(dir, "link-out"));
    writeFileSync(join(dir, "real2.txt"), "old2");
    symlinkSync(join(dir, "real2.txt"), join(dir, "link-in"));
    for (const name of ["link-out", "link-in"]) {
      const r = await tool().execute({ filename: name, content: "x" }, ctxFor(dir));
      expect(r.isErr()).toBe(true);
      expect(r.error).toContain("symlink");
    }
    // Neither the link nor its referent was touched.
    expect(readFileSync(join(outside, "real.txt"), "utf-8")).toBe("old");
    expect(readFileSync(join(dir, "real2.txt"), "utf-8")).toBe("old2");
  });
});

// ── size cap ────────────────────────────────────────────────────────────────

describe("WorkflowSubmitTool.execute: size cap", () => {
  it("refuses content over the cap before touching the fs", async () => {
    const dir = freshDir();
    const big = "x".repeat(MAX_SUBMIT_BYTES + 1);
    const r = await tool().execute({ filename: "big.bin", content: big }, ctxFor(dir));
    expect(r.isErr()).toBe(true);
    expect(r.error).toContain("cap");
    expect(existsSync(join(dir, "big.bin"))).toBe(false);
  });

  it("accepts content at the cap", async () => {
    const dir = freshDir();
    const atCap = "x".repeat(MAX_SUBMIT_BYTES);
    const r = await tool().execute({ filename: "cap.bin", content: atCap }, ctxFor(dir));
    expect(r.isOk()).toBe(true);
    expect(statSync(join(dir, "cap.bin")).size).toBe(MAX_SUBMIT_BYTES);
  });
});

// ── overwrite freshness ─────────────────────────────────────────────────────

describe("WorkflowSubmitTool.execute: resubmit freshness", () => {
  it("replaces the file with the new content, leaving nothing of the old one", async () => {
    const dir = freshDir();
    const p = join(dir, "f.txt");
    const t = tool();
    const first = await t.execute({ filename: "f.txt", content: "v1" }, ctxFor(dir));
    expect(first.isOk()).toBe(true);
    const before = statSync(p);
    const second = await t.execute({ filename: "f.txt", content: "v2-longer" }, ctxFor(dir));
    expect(second.isOk()).toBe(true);
    expect(second.output).toContain("9 bytes");
    // What the accept gate reads at turn end: exactly the new submission, no
    // old bytes, and no `.f.txt.new-*` sibling left by the exclusive create.
    expect(readFileSync(p, "utf-8")).toBe("v2-longer");
    expect(statSync(p).size).toBe(9);
    expect(readdirSync(dir)).toEqual(["f.txt"]);
    // Freshness is the gate's mtime check, not the file's identity: a
    // resubmit never leaves it older than the first submission. Inode numbers
    // are deliberately NOT compared -- unlink frees the number for immediate
    // reuse on ext4/overlay (never on tmpfs), so pinning it pins the allocator.
    expect(statSync(p).mtimeMs).toBeGreaterThanOrEqual(before.mtimeMs);
  });

  it("a resubmit is a new file: a reader holding the old copy never sees the new bytes", async () => {
    const dir = freshDir();
    const t = tool();
    expect((await t.execute({ filename: "f.txt", content: "v1" }, ctxFor(dir))).isOk()).toBe(true);
    const held = openSync(join(dir, "f.txt"), "r");
    try {
      expect((await t.execute({ filename: "f.txt", content: "v2-longer" }, ctxFor(dir))).isOk()).toBe(true);
      const buf = Buffer.alloc(32);
      const n = readSync(held, buf, 0, buf.length, 0);
      // rm-then-exclusive-create, not an in-place truncate: the old file is
      // unlinked, so no reader can observe a half-applied submission.
      expect(buf.toString("utf8", 0, n)).toBe("v1");
    } finally {
      closeSync(held);
    }
  });
});

// ── argument validation + no-binding hard fail ──────────────────────────────

describe("WorkflowSubmitTool.execute: inputs and context", () => {
  it("refuses an empty or missing filename", async () => {
    const dir = freshDir();
    expect((await tool().execute({ filename: "", content: "x" }, ctxFor(dir))).isErr()).toBe(true);
    expect((await tool().execute({ filename: "   ", content: "x" }, ctxFor(dir))).isErr()).toBe(true);
    expect((await tool().execute({ content: "x" }, ctxFor(dir))).isErr()).toBe(true);
  });

  it("refuses a missing or non-string content", async () => {
    const dir = freshDir();
    expect((await tool().execute({ filename: "f.txt" }, ctxFor(dir))).isErr()).toBe(true);
    expect((await tool().execute({ filename: "f.txt", content: 42 }, ctxFor(dir))).isErr()).toBe(true);
    expect((await tool().execute(null, ctxFor(dir))).isErr()).toBe(true);
  });

  it("hard-fails with no bound run dir and writes nowhere", async () => {
    const dir = freshDir();
    const noAgent = new ToolContext();
    const agentNoConfig = new ToolContext();
    agentNoConfig.set("agent", {});
    const cases: ToolContext[] = [noAgent, agentNoConfig, ctxFor("")];
    for (const ctx of cases) {
      const r = await tool().execute({ filename: "f.txt", content: "x" }, ctx);
      expect(r.isErr()).toBe(true);
      expect(r.error).toContain("only available inside a workflow node run");
    }
    // Undefined ctx (the standalone-call shape) answers the same way.
    const bare = await tool().execute({ filename: "f.txt", content: "x" }, undefined);
    expect(bare.isErr()).toBe(true);
    expect(existsSync(join(dir, "f.txt"))).toBe(false);
  });

  it("boundWorkflowRunDir reads the binding off the mounted agent", () => {
    expect(boundWorkflowRunDir(ctxFor("/x/run"))).toBe("/x/run");
    expect(boundWorkflowRunDir(new ToolContext())).toBe(null);
    expect(boundWorkflowRunDir(undefined)).toBe(null);
  });
});

// ── extension wiring ────────────────────────────────────────────────────────

describe("workflows extension wiring", () => {
  it("TOOLS_REGISTER registers submit alongside the manager tools", async () => {
    const reg = new ToolRegistry();
    const e = await create({} as never);
    await e.hooks![HOOKS.TOOLS_REGISTER]!(reg);
    expect(reg.has("submit")).toBe(true);
    expect(reg.has("workflow_validate")).toBe(true);
    expect(reg.getMetadata("submit")?.pinned).toBe(true);
  });

  it("PROVIDER_REQUEST strips submit from agents without a bound run dir", async () => {
    const e = await create({} as never);
    const hook = e.hooks![HOOKS.PROVIDER_REQUEST]!;
    const defs = [
      { type: "function", function: { name: "read", description: "", parameters: {} } },
      { type: "function", function: { name: "submit", description: "", parameters: {} } },
    ];
    // Plain session agent: submit is stripped.
    const stripped = hook({ messages: [], modelConfig: {}, toolDefs: defs, agent: { config: {} } } as never) as
      | { toolDefs: Array<{ function: { name: string } }> }
      | undefined;
    expect(stripped?.toolDefs.map((d) => d.function.name)).toEqual(["read"]);
    // Workflow-node worker: the request passes through untouched.
    const kept = hook({
      messages: [],
      modelConfig: {},
      toolDefs: defs,
      agent: { config: { workflowRunDir: "/x/run" } },
    } as never);
    expect(kept).toBe(undefined);
    // An agent whose defs lack submit: no-op (no adoption).
    expect(hook({ messages: [], modelConfig: {}, toolDefs: defs.slice(0, 1), agent: {} } as never)).toBe(undefined);
  });
});

// ── core plumbing: the run-dir binding rides the spawn ─────────────────────

function makeCore(): never {
  return ({
    hooks: {
      notifyHooks: () => {},
      on: () => () => {},
      runHookPipeline: async () => ({ results: [], stopped: false, data: {} }),
    },
    toolRegistry: {},
    config: { coreOnly: true },
  }) as never;
}

const factoryResolved = {
  model: "m",
  maxIterations: 5,
  contextLimit: 1000,
  profileName: "default",
  modelRegistry: {},
  maxToolCallsPerIteration: 5,
  maxRetries: 1,
  toolRetryDelay: 0,
  workspaceRoots: ["/tmp"],
  toolExec: "inline",
  execFence: "probe",
};

describe("agent factory carries the run-dir binding", () => {
  it("agent.config.workflowRunDir is present only when the spawn carried it", async () => {
    const factory = createAgentFactory(makeCore(), { resolved: factoryResolved as never, llmClient: {} as never });
    const bound = await factory({ workflowRunDir: "/x/run" });
    expect((bound.config as Record<string, unknown>).workflowRunDir).toBe("/x/run");
    const plain = await factory();
    expect((plain.config as Record<string, unknown>).workflowRunDir).toBe(undefined);
  });
});

describe("engine spawn stamps the run dir onto the worker agentConfig", () => {
  const WF = `
version: 1
name: submit-binding
description: binding check
nodes:
  - id: a
`;

  function makeManager(captured: Array<Record<string, unknown>>, dir: string): TaskManager {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      profileManager: { getProfile: () => null } as never,
      buildAgent: async (config: Record<string, unknown>) => {
        captured.push(config);
        return {
          run: async () => {
            writeFileSync(join(dir, "a.verdict"), "pass\n");
            return { type: "completion", content: "a done" };
          },
          notifyCompletion: () => {},
          steer: () => {},
        } as never;
      },
      modelRegistry: {},
      config: {},
      maxIterations: 5,
      taskProfile: "default",
    });
  }

  it("WorkflowRun spawns carry workflowRunDir; plain spawns do not", async () => {
    const dir = freshDir();
    const captured: Array<Record<string, unknown>> = [];
    const manager = makeManager(captured, dir);
    const parsed = parseWorkflow(WF);
    expect(parsed.workflow).toBeTruthy();
    const run = new WorkflowRun({
      workflow: parsed.workflow!,
      runId: "bind-1",
      runDir: dir,
      tasks: manager,
    });
    const summary = await run.run();
    expect(summary.outcome).toBe("succeeded");
    expect(captured.length).toBe(1);
    expect(captured[0]!.workflowRunDir).toBe(dir);

    // A delegate-style spawn (no runDir in options) never carries the key.
    const plainCaptured: Array<Record<string, unknown>> = [];
    const plainManager = makeManager(plainCaptured, dir);
    const handle = await plainManager.spawnTask("plain-1", "do the thing", {});
    await handle.done;
    expect(plainCaptured.length).toBe(1);
    expect("workflowRunDir" in plainCaptured[0]!).toBe(false);
  });
});