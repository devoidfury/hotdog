// Tests for the handoff tool — plan-execute handoff extension.

import { describe, it, expect, beforeEach, afterEach, vi } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HandoffTool, create } from "@extensions/handoff-tool/index.ts";
import { HOOKS } from "@core/hooks.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { contentToText } from "@core/context/message.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { bootLiveStore, publishLive, createWithLiveStore } from "../mocks/config-live.ts";

interface TestPayload {
  content: string;
  failedAttempts?: string[];
  files?: string[];
}

describe("HandoffTool", () => {
  let pending: Map<string, TestPayload>;
  let tool: HandoffTool;

  beforeEach(() => {
    pending = new Map();
    tool = new HandoffTool(pending);
  });

  describe("toToolDef", () => {
    it("has correct name and description", () => {
      const def = tool.toToolDef();
      expect(def.function.name).toBe("handoff");
      expect(def.function.description).toContain("Transition to a new phase");
      expect(def.function.description).toContain("clearing context");
    });

    it("requires content parameter", () => {
      const def = tool.toToolDef();
      expect(def.function.parameters.required).toContain("content");
    });

    it("defines all expected parameters", () => {
      const def = tool.toToolDef();
      const props = def.function.parameters.properties as Record<string, { type: string }>;
      expect(props.content).toEqual(expect.objectContaining({ type: "string" }));
      expect(props.failedAttempts).toEqual(expect.objectContaining({ type: "array" }));
      expect(props.files).toEqual(expect.objectContaining({ type: "array" }));
    });

    it("defines files and failedAttempts as string arrays", () => {
      const def = tool.toToolDef();
      const props = def.function.parameters.properties as Record<string, unknown>;
      const filesParam = props.files as { items: { type: string } };
      expect(filesParam.items.type).toBe("string");
      const attemptsParam = props.failedAttempts as { items: { type: string } };
      expect(attemptsParam.items.type).toBe("string");
    });
  });


  describe("execute", () => {
    it("stores handoff payload in state", async () => {
      const input = JSON.stringify({
        content: "Implement the feature",
        failedAttempts: ["Regex parser (backtracking blew up on nested input)"],
        files: ["src/main.ts"],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(true);
      expect(pending.get("default")).toEqual({
        content: "Implement the feature",
        failedAttempts: ["Regex parser (backtracking blew up on nested input)"],
        files: ["src/main.ts"],
      });
    });

    it("handles minimal input (content only)", async () => {
      const input = JSON.stringify({
        content: "Just the plan",
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(true);
      expect(pending.get("default")).toEqual({
        content: "Just the plan",
      });
    });

    it("filters non-string items from files array", async () => {
      const input = JSON.stringify({
        content: "Plan",
        files: ["src/main.ts", 123, null],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(true);
      expect(pending.get("default")?.files).toEqual(["src/main.ts"]);
    });

    it("filters non-string items from failedAttempts array", async () => {
      const input = JSON.stringify({
        content: "Plan",
        failedAttempts: ["curl approach", 42, null],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(true);
      expect(pending.get("default")?.failedAttempts).toEqual(["curl approach"]);
    });

    it("keys the payload by the agent's session id from the tool context", async () => {
      const ctx = new ToolContext();
      ctx.set("agent", { sessionId: "session-a" });
      const result = await tool.execute(JSON.stringify({ content: "Plan A" }), ctx);
      expect(result.success).toBe(true);
      expect(pending.get("session-a")).toEqual({ content: "Plan A" });
      expect(pending.has("default")).toBe(false);
    });

    it("keeps concurrent sessions' payloads independent", async () => {
      const ctxA = new ToolContext();
      ctxA.set("agent", { sessionId: "session-a" });
      const ctxB = new ToolContext();
      ctxB.set("agent", { sessionId: "session-b" });

      await tool.execute(JSON.stringify({ content: "Plan A" }), ctxA);
      await tool.execute(JSON.stringify({ content: "Plan B" }), ctxB);

      expect(pending.get("session-a")).toEqual({ content: "Plan A" });
      expect(pending.get("session-b")).toEqual({ content: "Plan B" });
    });

    it("returns error for missing content", async () => {
      const input = JSON.stringify({
        failedAttempts: ["nothing without a plan"],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
      expect(result.error).toContain("requires a non-empty 'content'");
    });

    it("returns error for empty content", async () => {
      const input = JSON.stringify({
        content: "",
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
    });

    it("returns error for non-string content", async () => {
      const input = JSON.stringify({
        content: 123,
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
    });

    it("returns error for invalid JSON", async () => {
      const result = await tool.execute("not json", null!);
      expect(result.success).toBe(false);
    });

    it("includes handoff_ready status in metadata", async () => {
      const input = JSON.stringify({
        content: "Plan",
        failedAttempts: ["the old approach"],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(true);
      expect(result.metadata!.get("status")).toBe("handoff_ready");
    });
  });
});

describe("handoff-tool create() extension", () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    // Restore KEY BY KEY: `process.env = {...}` swaps in a detached object on
    // this runtime -- later `process.env.TMPDIR = ...` writes then never reach
    // the real environment, silently poisoning tmpdir()-reading tests in a
    // shared runner process.
    for (const [k, v] of Object.entries(originalEnv)) {
      if (process.env[k] !== v) process.env[k] = v;
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
  });

  it("returns extension with all expected hooks", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    expect(ext).toBeDefined();
    expect(ext.hooks).toBeDefined();
    expect(ext.hooks!['tools:register']).toBeDefined();
    expect(ext.hooks!['turn:end']).toBeDefined();
    expect(ext.HandoffTool).toBe(HandoffTool);
  });

  it("returns empty extension when disabled", async () => {
    const ext = create({
      config: { handoffTool: { enabled: false } },
    } as unknown as CoreContext);
    expect(ext.hooks).toBeUndefined();
  });

  it("registers handoff tool via hook", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;
    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    expect(registered).toHaveLength(1);
    expect(registered[0]![0]).toBe("handoff");
    expect(registered[0]![1]).toBeInstanceOf(HandoffTool);
  });

  it("TURN_END hook clears context and enqueues handoff content", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    // First, trigger the tool to set pending state
    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;

    // Execute the handoff tool to set pending state
    await handoffTool.execute(
      JSON.stringify({
        content: "Execute the plan",
        failedAttempts: ["Rewriting the parser by hand (too slow to finish)"],
        files: ["src/main.ts"],
      }),
      null!,
    );

    // Mock agent
    const enqueuedMessages: Array<{
      content: Array<Record<string, unknown>>;
      opts: { source?: string } | undefined;
    }> = [];
    const mockAgent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: (content: Array<Record<string, unknown>>, opts: { source?: string } | undefined) =>
        enqueuedMessages.push({ content, opts }),
      emitOutput: vi.fn(),
    };

    // Trigger TURN_END with handoff tool in results
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: mockAgent,
      toolResults: [
        { toolName: "handoff", input: "{}", result: "ok" },
      ],
    });

    // Verify context was cleared and system prompt rebuilt
    expect(mockAgent.clearContext).toHaveBeenCalledTimes(1);
    expect(mockAgent.ensureSystemPrompt).toHaveBeenCalledTimes(1);

    // Verify handoff message was enqueued with proper structure: parts
    // (harness provenance is the only way they survive the queue boundary).
    expect(enqueuedMessages).toHaveLength(1);
    const { content, opts } = enqueuedMessages[0]!;
    expect(opts?.source).toBe("harness");
    const message = contentToText(content);
    expect(message).toContain("## Plan");
    expect(message).toContain("Execute the plan");
    expect(message).toContain("## Tried and Failed");
    expect(message).toContain("- Rewriting the parser by hand (too slow to finish)");
    expect(message).toContain("## Relevant Files");
    expect(message).toContain("src/main.ts");
    expect(message).toContain("started from a handoff");

    // Model-authored prose rides `untrusted` parts, never harness-trusted text.
    const untrusted = content
      .filter((p) => p.type === "untrusted")
      .map((p) => String(p.text))
      .join("\n");
    expect(untrusted).toContain("Execute the plan");
    expect(untrusted).toContain("Rewriting the parser by hand (too slow to finish)");
    // Structural framing is harness text.
    const trustedText = content
      .filter((p) => p.type === "text")
      .map((p) => String(p.text))
      .join("\n");
    expect(trustedText).toContain("## Plan");
    expect(trustedText).toContain("## Tried and Failed");
    expect(trustedText).toContain("## Relevant Files");
    expect(trustedText).toContain("started from a handoff");
  });

  it("TURN_END hook takes the turn claim and defers (keeping pending) when it is lost", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;
    await handoffTool.execute(JSON.stringify({ content: "the plan" }), null!);

    const enqueuedMessages: string[] = [];
    const mockAgent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: (content: Array<Record<string, unknown>>) => enqueuedMessages.push(contentToText(content)),
      emitOutput: vi.fn(),
    };
    const base = {
      stopped: true,
      cancelled: false,
      agent: mockAgent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    };

    // Another handler claimed first: no clear, no enqueue, pending survives.
    await (hooks[HOOKS.TURN_END] as Function)({ ...base, claimTurn: () => false });
    expect(enqueuedMessages).toHaveLength(0);
    expect(mockAgent.clearContext).not.toHaveBeenCalled();

    // A later turn end with the claim free: the pending handoff fires, and
    // handoff takes the claim itself (subsequent claimers lose).
    let claimed = false;
    const claimTurn = () => {
      if (claimed) return false;
      claimed = true;
      return true;
    };
    await (hooks[HOOKS.TURN_END] as Function)({ ...base, claimTurn });
    expect(enqueuedMessages).toHaveLength(1);
    expect(claimTurn()).toBe(false);
  });

  it("TURN_END hook consumes only the matching session's pending handoff", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;

    // Two concurrent sessions each call handoff.
    const ctxA = new ToolContext();
    ctxA.set("agent", { sessionId: "session-a" });
    const ctxB = new ToolContext();
    ctxB.set("agent", { sessionId: "session-b" });
    await handoffTool.execute(JSON.stringify({ content: "Plan A", failedAttempts: ["A dead end"] }), ctxA);
    await handoffTool.execute(JSON.stringify({ content: "Plan B" }), ctxB);

    const enqueuedA: string[] = [];
    const enqueuedB: string[] = [];
    const makeAgent = (sessionId: string, enqueued: string[]) => ({
      sessionId,
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: (content: Array<Record<string, unknown>>) => enqueued.push(contentToText(content)),
      emitOutput: vi.fn(),
    });
    const agentA = makeAgent("session-a", enqueuedA);
    const agentB = makeAgent("session-b", enqueuedB);
    const handoffResults = [{ toolName: "handoff", input: "{}", result: "ok" }];

    // Session A's turn ends: only A is cleared, with A's content.
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: agentA,
      toolResults: handoffResults,
    });
    expect(agentA.clearContext).toHaveBeenCalledTimes(1);
    expect(enqueuedA).toHaveLength(1);
    expect(enqueuedA[0]).toContain("Plan A");
    expect(agentB.clearContext).not.toHaveBeenCalled();
    expect(enqueuedB).toHaveLength(0);

    // Session B's turn ends: its own payload was not clobbered by A's.
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: agentB,
      toolResults: handoffResults,
    });
    expect(agentB.clearContext).toHaveBeenCalledTimes(1);
    expect(enqueuedB).toHaveLength(1);
    expect(enqueuedB[0]).toContain("Plan B");

    // A consumed turn must not replay on a later turn end for A.
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: agentA,
      toolResults: handoffResults,
    });
    expect(agentA.clearContext).toHaveBeenCalledTimes(1);
    expect(enqueuedA).toHaveLength(1);
  });

  it("TURN_END hook does nothing when not stopped", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    // Set up tool and pending state
    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;
    await handoffTool.execute(JSON.stringify({ content: "Plan" }), null!);

    const mockAgent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn(),
    };

    // stopped=false should not trigger handoff
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: false,
      cancelled: false,
      agent: mockAgent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    });

    expect(mockAgent.clearContext).not.toHaveBeenCalled();
  });

  it("TURN_END hook does nothing when cancelled", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;
    await handoffTool.execute(JSON.stringify({ content: "Plan" }), null!);

    const mockAgent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn(),
    };

    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: true,
      agent: mockAgent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    });

    expect(mockAgent.clearContext).not.toHaveBeenCalled();
  });

  it("TURN_END hook does nothing when handoff tool was not called", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;
    await handoffTool.execute(JSON.stringify({ content: "Plan" }), null!);

    const mockAgent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn(),
    };

    // Different tool was called, not handoff
    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: mockAgent,
      toolResults: [{ toolName: "read", input: "{}", result: "file content" }],
    });

    expect(mockAgent.clearContext).not.toHaveBeenCalled();
  });

  it("TURN_END hook handles errors gracefully", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;
    await handoffTool.execute(JSON.stringify({ content: "Plan" }), null!);

    const emitCalls: Array<{ type: string; data: unknown }> = [];
    const mockAgent = {
      clearContext: vi.fn().mockRejectedValue(new Error("Clear failed")),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn(),
      emitOutput: (type: string, data: unknown) => emitCalls.push({ type, data }),
    };

    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent: mockAgent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    });

    // Should emit error but not throw
    expect(emitCalls).toHaveLength(1);
    expect(emitCalls[0]!.type).toBe("command_result");
    expect(emitCalls[0]!.data).toHaveProperty("content");
    expect((emitCalls[0]!.data as { content: string }).content).toContain("Handoff error");
  });

  it("drops pending payloads on session end", async () => {
    const ext = create({
      config: { handoffTool: { autoIncludeFilesUnderBytes: 24576 } },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    const registered: Array<[string, unknown]> = [];
    const registry = {
      register: (name: string, tool: unknown) => registered.push([name, tool]),
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    const handoffTool = registered[0]![1] as HandoffTool;

    const ctxA = new ToolContext();
    ctxA.set("agent", { sessionId: "session-a" });
    const ctxB = new ToolContext();
    ctxB.set("agent", { sessionId: "session-b" });
    await handoffTool.execute(JSON.stringify({ content: "Plan A" }), ctxA);
    await handoffTool.execute(JSON.stringify({ content: "Plan B" }), ctxB);

    (hooks[HOOKS.SESSION_END] as Function)({ sessionId: "session-a" });

    const makeAgent = (sessionId: string) => ({
      sessionId,
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn(),
      emitOutput: vi.fn(),
    });
    const agentA = makeAgent("session-a");
    const agentB = makeAgent("session-b");
    const turnEnd = hooks[HOOKS.TURN_END] as Function;
    const toolResults = [{ toolName: "handoff", input: "{}", result: "ok" }];

    // A's payload was dropped: its turn end consumes nothing.
    await turnEnd({ stopped: true, cancelled: false, agent: agentA, toolResults });
    expect(agentA.clearContext).not.toHaveBeenCalled();
    expect(agentA.enqueue).not.toHaveBeenCalled();

    // ...and B's own payload survived A's teardown.
    await turnEnd({ stopped: true, cancelled: false, agent: agentB, toolResults });
    expect(agentB.clearContext).toHaveBeenCalledTimes(1);
    expect(agentB.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("handoff auto-inline files", () => {
  let tmpDir: string;

  interface RunResult {
    parts: Array<Record<string, unknown>>;
    text: string;
    source: string | undefined;
  }

  /** The file-include parts of a run result, in order. */
  function includesOf(result: RunResult): Array<{ path: string; content: string }> {
    return result.parts
      .filter((p) => p.type === "file-include")
      .map((p) => ({ path: String(p.path), content: String(p.content) }));
  }

  async function runHandoff(
    handoffConfig: Record<string, unknown>,
    files: string[],
    agentConfig: Record<string, unknown> = {},
  ): Promise<RunResult> {
    const ext = create({
      config: { handoffTool: handoffConfig },
    } as unknown as CoreContext);
    const hooks = ext.hooks! as Record<string, unknown>;

    let tool: unknown;
    const registry = {
      register: (_name: string, t: unknown) => {
        tool = t;
      },
      getAll: () => [],
    };
    await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
    await (tool as HandoffTool).execute(
      JSON.stringify({ content: "Plan", files }),
      null!,
    );

    const enqueued: Array<{ content: Array<Record<string, unknown>>; source: string | undefined }> = [];
    const agent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: (content: Array<Record<string, unknown>>, opts?: { source?: string }) =>
        enqueued.push({ content, source: opts?.source }),
      emitOutput: vi.fn(),
      config: agentConfig,
    };

    await (hooks[HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    });

    expect(enqueued).toHaveLength(1);
    return {
      parts: enqueued[0]!.content,
      text: contentToText(enqueued[0]!.content),
      source: enqueued[0]!.source,
    };
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "hotdog-handoff-test-"));
    writeFileSync(join(tmpDir, "small.txt"), "hello world\n"); // 12B
    writeFileSync(join(tmpDir, "big.txt"), "x".repeat(300)); // 300B
    writeFileSync(join(tmpDir, "kb.txt"), "y".repeat(5120)); // 5.0KB
    writeFileSync(join(tmpDir, "bin.dat"), Buffer.from([0x61, 0x00, 0x62])); // 3B, binary
    writeFileSync(join(tmpDir, "fence.md"), "before\n```\ncode\n```\nafter\n");
    writeFileSync(join(tmpDir, "fence5.md"), "a\n`````\nb\n`````\nc\n");
    mkdirSync(join(tmpDir, "sub"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inlines files under the limit, lists oversized and missing files with notes", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["small.txt", "big.txt", "kb.txt", "missing.txt"],
      { workspaceRoots: [tmpDir] },
    );

    // Harness provenance: the only way wrapper parts survive the queue boundary.
    expect(result.source).toBe("harness");
    expect(result.text).toContain("## Relevant Files");
    // small.txt inlined as a file-include wrapper part, not fenced prose.
    expect(includesOf(result)).toEqual([{ path: "small.txt", content: "hello world\n" }]);
    expect(result.text).not.toContain("### small.txt");
    expect(result.text).not.toContain("- small.txt");
    // oversized files listed with human sizes
    expect(result.text).toContain("- big.txt (300B)");
    expect(result.text).toContain("- kb.txt (5.0KB)");
    // missing files listed as not found (may be a file to create)
    expect(result.text).toContain("- missing.txt (not found)");
  });

  it("inlines everything at a generous limit with nothing left over", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 24576 },
      ["small.txt", "big.txt", "kb.txt"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result).map((f) => f.path)).toEqual(["small.txt", "big.txt", "kb.txt"]);
    // nothing left over
    expect(result.text).not.toContain("(not found)");
    expect(result.text).not.toContain("(300B)");
  });

  it("invalid autoIncludeFilesUnderBytes REFUSES the next file-carrying handoff loudly (B6b use-time doctrine)", async () => {
    // B6b (§4.1): the boot-time throw left with the boot-time capture; the
    // fail-loud doctrine moved to the point of use. create() no longer
    // throws; the file-carrying handoff fails at TURN_END with the
    // ConfigError text BEFORE any context is cleared -- a refusal, never a
    // silent default, never a zeroed feature (design §4.3 row + notes).
    for (const handoffConfig of [{}, { autoIncludeFilesUnderBytes: -1 }, { autoIncludeFilesUnderBytes: "24576" }]) {
      const ext = create({
        config: { handoffTool: handoffConfig },
      } as unknown as CoreContext);
      const hooks = ext.hooks! as Record<string, unknown>;

      let tool: HandoffTool | undefined;
      const registry = {
        register: (_name: string, t: unknown) => {
          tool = t as HandoffTool;
        },
        getAll: () => [],
      };
      await (hooks[HOOKS.TOOLS_REGISTER] as Function)(registry);
      await tool!.execute(
        JSON.stringify({ content: "Plan", files: ["small.txt"] }),
        null!,
      );

      const emitted: Array<{ type: string; data: unknown }> = [];
      const agent = {
        clearContext: vi.fn().mockResolvedValue(undefined),
        ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
        enqueue: vi.fn(),
        emitOutput: (type: string, data: unknown) => emitted.push({ type, data }),
        config: { workspaceRoots: [tmpDir] },
      };
      await (hooks[HOOKS.TURN_END] as Function)({
        stopped: true,
        cancelled: false,
        agent,
        toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
      });

      expect(emitted).toHaveLength(1);
      const content = String((emitted[0]!.data as { content: string }).content);
      expect(content).toContain("Handoff error");
      expect(content).toContain("autoIncludeFilesUnderBytes must be a non-negative number");
      // Refusal, not partial apply: context untouched, nothing enqueued.
      expect(agent.clearContext).not.toHaveBeenCalled();
      expect(agent.enqueue).not.toHaveBeenCalled();
    }
  });

  it("lists everything when autoIncludeFilesUnderBytes is 0", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 0 },
      ["small.txt"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toHaveLength(0);
    expect(result.text).not.toContain("hello world");
    expect(result.text).toContain("- small.txt (12B)");
  });

  it("does not inline 0-byte files when autoIncludeFilesUnderBytes is 0", async () => {
    writeFileSync(join(tmpDir, "empty.txt"), "");
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 0 },
      ["empty.txt"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toHaveLength(0);
    expect(result.text).toContain("- empty.txt (0B)");
  });

  it("does not inline binary files even under the limit", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["bin.dat"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toHaveLength(0);
    expect(result.text).toContain("- bin.dat (3B, binary)");
  });

  it("notes directories and workspace-rejected paths", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["sub", "../escape.txt"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toHaveLength(0);
    expect(result.text).toContain("- sub (directory)");
    expect(result.text).toContain("- ../escape.txt (path rejected)");
  });

  it("rides file content verbatim in the part; framing is the wire's job", async () => {
    // Backtick runs need no fence widening: the content is data inside a
    // file-include wrapper, not fenced markdown prose.
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["fence.md", "fence5.md"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toEqual([
      { path: "fence.md", content: "before\n```\ncode\n```\nafter\n" },
      { path: "fence5.md", content: "a\n`````\nb\n`````\nc\n" },
    ]);
  });

  it("inlines a duplicate path only once", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["small.txt", "small.txt"],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toEqual([{ path: "small.txt", content: "hello world\n" }]);
  });

  it("inlines the same file only once across different path notations", async () => {
    const result = await runHandoff(
      { autoIncludeFilesUnderBytes: 100 },
      ["small.txt", "./small.txt", join(tmpDir, "small.txt")],
      { workspaceRoots: [tmpDir] },
    );

    expect(includesOf(result)).toEqual([{ path: "small.txt", content: "hello world\n" }]);
  });
});

// ── B6b: the live handoffTool block moves the NEXT handoff (design §4.1) ──
//
// A REAL createConfigStore() drives the fake core's accessors (the createCore
// shape, §1.2): autoIncludeFilesUnderBytes is read PER HANDOFF inside
// collectFiles, so a publish flips what the NEXT file-carrying handoff does
// while prior handoffs answered the old cap. Fail-loud is per-handoff too:
// an invalid published value REFUSES the next handoff (loud "Handoff error"
// emission, context intact) and a later valid publish recovers it -- the
// feature never latches off and never silently defaults.

describe("B6b live handoffTool block (store publishes, per-handoff reads)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "hotdog-handoff-live-"));
    writeFileSync(join(tmp, "small.txt"), "hello world\n"); // 12B
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function liveExt(store: ReturnType<typeof bootLiveStore>) {
    return createWithLiveStore(store, create);
  }

  async function drive(ext: ReturnType<typeof liveExt>["ext"], tool: HandoffTool, files: string[]) {
    await tool.execute(JSON.stringify({ content: "Plan", files }), null!);
    const enqueued: Array<Array<Record<string, unknown>>> = [];
    const emitted: Array<{ type: string; data: unknown }> = [];
    const agent = {
      clearContext: vi.fn().mockResolvedValue(undefined),
      ensureSystemPrompt: vi.fn().mockResolvedValue(undefined),
      enqueue: (content: Array<Record<string, unknown>>) => enqueued.push(content),
      emitOutput: (type: string, data: unknown) => emitted.push({ type, data }),
      config: { workspaceRoots: [tmp] },
    };
    await (ext.hooks![HOOKS.TURN_END] as Function)({
      stopped: true,
      cancelled: false,
      agent,
      toolResults: [{ toolName: "handoff", input: "{}", result: "ok" }],
    });
    return { enqueued, emitted, agent };
  }

  it("autoIncludeFilesUnderBytes: the NEXT handoff enforces the published cap; prior handoff answered old", async () => {
    const store = bootLiveStore({ handoffTool: { autoIncludeFilesUnderBytes: 100 } });
    const { ext, tools } = liveExt(store);
    const tool = tools.get("handoff") as HandoffTool;

    const before = await drive(ext, tool, ["small.txt"]);
    expect(before.enqueued).toHaveLength(1);
    expect(before.enqueued[0]!.some((p) => p.type === "file-include")).toBe(true);

    publishLive(store, { handoffTool: { autoIncludeFilesUnderBytes: 10 } });
    const after = await drive(ext, tool, ["small.txt"]);
    expect(after.enqueued).toHaveLength(1);
    expect(after.enqueued[0]!.some((p) => p.type === "file-include")).toBe(false);
    expect(contentToText(after.enqueued[0]!)).toContain("- small.txt (12B)");
  });

  it("a published invalid value refuses the NEXT handoff loudly, then a valid publish recovers it", async () => {
    const store = bootLiveStore({ handoffTool: { autoIncludeFilesUnderBytes: 100 } });
    const { ext, tools } = liveExt(store);
    const tool = tools.get("handoff") as HandoffTool;

    publishLive(store, { handoffTool: { autoIncludeFilesUnderBytes: -5 } });
    const refused = await drive(ext, tool, ["small.txt"]);
    expect(refused.emitted).toHaveLength(1);
    const content = String((refused.emitted[0]!.data as { content: string }).content);
    expect(content).toContain("Handoff error");
    expect(content).toContain("autoIncludeFilesUnderBytes must be a non-negative number");
    expect(refused.agent.clearContext).not.toHaveBeenCalled();
    expect(refused.enqueued).toHaveLength(0);

    // Per-handoff read: the very next handoff after a valid publish works
    // again -- the bad value never latched a default or zeroed the feature.
    publishLive(store, { handoffTool: { autoIncludeFilesUnderBytes: 100 } });
    const recovered = await drive(ext, tool, ["small.txt"]);
    expect(recovered.enqueued).toHaveLength(1);
    expect(recovered.enqueued[0]!.some((p) => p.type === "file-include")).toBe(true);
  });
});
