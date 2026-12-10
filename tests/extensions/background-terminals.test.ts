// Background terminals: real short-lived children, no mock.module. The
// TaskManager wake path is exercised through a hand-built recording double
// (the delivery framing itself is TaskManager's, tested in its own suite).

import { describe, it, expect } from "bun:test";
import {
  RunTerminalTool,
  TerminalOutputTool,
  StopTerminalTool,
  create as createBackgroundTerminals,
} from "@extensions/background-terminals/index.ts";
import {
  TerminalRegistry,
  MAX_RING_BUFFER_CHARS,
  MAX_TERMINALS_PER_SESSION,
  type TerminalExitInfo,
} from "@extensions/background-terminals/terminals.ts";
import { agentSpawnEnv } from "@extensions/bash-tool/index.ts";
import { BashTool } from "@extensions/bash-tool/index.ts";
import { create as createLoopDetect } from "@extensions/loop-detect/index.ts";
import { HookSystem, HOOKS } from "@core/hooks.ts";
import type { TaskManager } from "@core/session/task-manager.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { Workspace } from "@utils/workspace.ts";
import {
  extractTargets,
} from "@utils/approvals/index.ts";
import {
  compileApprovalRules,
  decide,
  type ApprovalRules,
} from "@utils/approvals/rules.ts";
import { resultStr, tmpDir, cleanupDir, processAlive, waitForExit } from "../helpers.ts";

interface FakeDelivery {
  taskId: string;
  result: string;
  delivery: { sessionId: string } | null;
  status?: string;
}

function makeTasks(): {
  tasks: Record<string, unknown>;
  deliveries: FakeDelivery[];
} {
  const deliveries: FakeDelivery[] = [];
  const tasks = {
    deliverTaskCompletion(
      taskId: string,
      result: string,
      delivery: { sessionId: string } | null,
      status?: string,
    ) {
      deliveries.push({ taskId, result, delivery, status });
    },
  };
  return { tasks, deliveries };
}

function makeToolCtx(sessionId = "s1", tasks?: Record<string, unknown>): ToolContext {
  return new ToolContext({
    workspace: new Workspace([tmpDir("bg-term-")]),
    agent: { sessionId },
    ...(tasks ? { taskManager: tasks } : {}),
  });
}

function makeDeps(tasks?: Record<string, unknown>) {
  const registry = new TerminalRegistry();
  const deps = {
    registry,
    spawnEnv: () => agentSpawnEnv(undefined, undefined, true),
    taskManager: (ctx: ToolContext) =>
      ((ctx?.get?.("taskManager") as TaskManager | null | undefined) ??
        (tasks as TaskManager | null | undefined) ??
        null),
  };
  return { registry, deps };
}

/** Poll until `fn()` is true or the deadline passes. */
async function until(fn: () => boolean, deadlineMs = 5000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > deadlineMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("run_terminal / terminal_output / stop_terminal", () => {
  it("tool names match the roadmap", () => {
    expect(RunTerminalTool.TOOL_NAME).toBe("run_terminal");
    expect(TerminalOutputTool.TOOL_NAME).toBe("terminal_output");
    expect(StopTerminalTool.TOOL_NAME).toBe("stop_terminal");
  });

  it("run_terminal carries bash's exact shellCall descriptor (approvals parity is structural)", () => {
    const { deps } = makeDeps();
    const tool = new RunTerminalTool(deps);
    const bash = new BashTool({ timeoutMs: 1000, maxOutputLines: 100 });
    // Same descriptor, verbatim: the gate tokenizes `command` with the bash
    // vocabulary for both tools; nothing tool-specific to re-prove.
    expect(tool.metadata.shellCall).toEqual(bash.metadata.shellCall);
    expect(tool.metadata.shellCall).toEqual({ shape: "text", commandParam: "command" });
  });

  it("run -> poll running -> stop -> the kill ladder lands", async () => {
    const { deps } = makeDeps();
    const run = new RunTerminalTool(deps);
    const out = new TerminalOutputTool(deps);
    const stop = new StopTerminalTool(deps);
    const ctx = makeToolCtx();

    const started = await run.execute(JSON.stringify({ command: "sleep 30" }), ctx);
    expect(started.success).toBe(true);
    const shellId = started.metadata?.get("shell_id")!;
    const pid = Number(started.metadata?.get("pid"));
    expect(started.metadata?.get("status")).toBe("running");
    expect(processAlive(pid)).toBe(true);

    const polled = await out.execute(JSON.stringify({ shell_id: shellId }), ctx);
    expect(polled.metadata?.get("status")).toBe("running");

    const stopped = await stop.execute(JSON.stringify({ shell_id: shellId }), ctx);
    expect(stopped.metadata?.get("status")).toBe("exited");
    await waitForExit(pid);
    expect(processAlive(pid)).toBe(false);

    // The exited terminal keeps answering (until session reclaim).
    const after = await out.execute(JSON.stringify({ shell_id: shellId }), ctx);
    expect(after.metadata?.get("status")).toBe("exited");
    expect(after.metadata?.get("exit_code")).not.toBeUndefined();
    expect(after.metadata?.get("duration_ms")).not.toBeUndefined();
  });

  it("a self-exiting child produces the wake exactly once with the right outcome", async () => {
    const { tasks, deliveries } = makeTasks();
    const { deps } = makeDeps(tasks);
    const run = new RunTerminalTool(deps);
    const ctx = makeToolCtx("s-wake", tasks);

    const started = await run.execute(JSON.stringify({ command: "echo bye; exit 3" }), ctx);
    const shellId = started.metadata?.get("shell_id")!;

    await until(() => deliveries.length === 1);
    await new Promise((r) => setTimeout(r, 150)); // settle-once: no second notice
    expect(deliveries.length).toBe(1);

    const d = deliveries[0]!;
    expect(d.taskId).toBe(shellId);
    expect(d.delivery).toEqual({ sessionId: "s-wake" });
    expect(d.status).toBe("failed"); // non-zero exit -> FAILED heading word
    expect(d.result).toContain(`Background terminal ${shellId} exited.`);
    expect(d.result).toContain("exit_code: 3");
    expect(d.result).toContain("duration_ms:");
    expect(d.result).toContain("bye");

    // Zero exit maps to completed.
    deliveries.length = 0;
    const ok = await run.execute(JSON.stringify({ command: "true" }), ctx);
    await until(() => deliveries.length === 1);
    expect(deliveries[0]!.status).toBe("completed");
    expect(deliveries[0]!.result).toContain(`Background terminal ${ok.metadata?.get("shell_id")} exited.`);
    expect(deliveries[0]!.result).toContain("exit_code: 0");
  });

  it("a stop-initiated exit suppresses the wake (the caller already has the outcome)", async () => {
    const { tasks, deliveries } = makeTasks();
    const { deps } = makeDeps(tasks);
    const run = new RunTerminalTool(deps);
    const stop = new StopTerminalTool(deps);
    const ctx = makeToolCtx("s-stop", tasks);

    const started = await run.execute(JSON.stringify({ command: "sleep 30" }), ctx);
    const shellId = started.metadata?.get("shell_id")!;
    await stop.execute(JSON.stringify({ shell_id: shellId }), ctx);
    await new Promise((r) => setTimeout(r, 150));
    expect(deliveries.length).toBe(0);
  });

  it("terminal_output on an unknown shell_id refuses with a hint", async () => {
    const { deps } = makeDeps();
    const run = new RunTerminalTool(deps);
    const out = new TerminalOutputTool(deps);
    const ctx = makeToolCtx("s-unknown");

    await run.execute(JSON.stringify({ command: "sleep 30" }), ctx);
    const res = await out.execute(JSON.stringify({ shell_id: "term-999" }), ctx);
    expect(res.success).toBe(false);
    expect(res.error).toContain("unknown terminal 'term-999'");
    expect(res.hint).toContain("term-1");
  });

  it("run_terminal refuses an empty command", async () => {
    const { deps } = makeDeps();
    const run = new RunTerminalTool(deps);
    const res = await run.execute(JSON.stringify({ command: "" }), makeToolCtx());
    expect(resultStr(res)).toContain("Error: command is required");
  });

  it("the per-session terminal cap refuses the overflow", async () => {
    const { deps } = makeDeps();
    const run = new RunTerminalTool(deps);
    const ctx = makeToolCtx("s-cap");
    for (let i = 0; i < MAX_TERMINALS_PER_SESSION; i++) {
      const r = await run.execute(JSON.stringify({ command: "sleep 30" }), ctx);
      expect(r.success).toBe(true);
    }
    const over = await run.execute(JSON.stringify({ command: "sleep 30" }), ctx);
    expect(over.success).toBe(false);
    expect(resultStr(over)).toContain(`Terminal cap reached`);
    deps.registry.endSession("s-cap");
  });

  it("env scrubbing drops secret-shaped vars from the spawned child", async () => {
    process.env.HOTDOG_TEST_SECRET_VALUE = "leaked";
    process.env.HOTDOG_TEST_PASSPHRASE = "leaked";
    try {
      const { deps } = makeDeps();
      const run = new RunTerminalTool(deps);
      const out = new TerminalOutputTool(deps);
      const ctx = makeToolCtx();
      const started = await run.execute(
        JSON.stringify({
          command:
            'echo "S=${HOTDOG_TEST_SECRET_VALUE:-SCRUBBED} P=${HOTDOG_TEST_PASSPHRASE:-SCRUBBED}"',
        }),
        ctx,
      );
      const shellId = started.metadata?.get("shell_id")!;
      // Re-poll until the child has exited so the output is final.
      let final = await out.execute(JSON.stringify({ shell_id: shellId }), ctx);
      for (let i = 0; i < 100 && final.metadata?.get("status") !== "exited"; i++) {
        await new Promise((r) => setTimeout(r, 25));
        final = await out.execute(JSON.stringify({ shell_id: shellId }), ctx);
      }
      expect(final.output).toContain("S=SCRUBBED P=SCRUBBED");
      deps.registry.endSession("s1");
    } finally {
      delete process.env.HOTDOG_TEST_SECRET_VALUE;
      delete process.env.HOTDOG_TEST_PASSPHRASE;
    }
  });

  it("the ring buffer caps and marks dropped content", async () => {
    const exits: TerminalExitInfo[] = [];
    const registry = new TerminalRegistry();
    // ~1.2 MB of output through a 256 KiB ring: the head must drop.
    const rec = registry.start({
      sessionId: "s-ring",
      command: "seq 1 200000",
      cwd: undefined,
      env: agentSpawnEnv(undefined, undefined, true),
      onExit: (info) => exits.push(info),
    });
    await rec.closed;
    expect(rec.ring.length).toBeLessThanOrEqual(MAX_RING_BUFFER_CHARS);
    expect(rec.droppedChars).toBeGreaterThan(0);
    const tail = registry.outputTail(rec, 10);
    expect(tail.cut).toBe(true);
    expect(tail.text).toContain("more lines]");
    // The wake tail is bounded even though the ring held its cap.
    expect(exits.length).toBe(1);
    expect(exits[0]!.tail.split("\n").length).toBeLessThanOrEqual(40);
  });

  it("SESSION_END kills owned groups, reclaims state, and suppresses wakes", async () => {
    const exits: TerminalExitInfo[] = [];
    const registry = new TerminalRegistry();
    const rec = registry.start({
      sessionId: "s-end",
      command: "sleep 30",
      cwd: undefined,
      env: agentSpawnEnv(undefined, undefined, true),
      onExit: (info) => exits.push(info),
    });
    const pid = rec.proc.pid!;
    expect(processAlive(pid)).toBe(true);

    registry.endSession("s-end");
    // Reclaimed wholesale: the record is gone from the registry.
    expect(registry.get(rec.shellId)).toBeUndefined();
    expect(registry.countFor("s-end")).toBe(0);
    // The ladder landed: the group dies (TERM, KILL armed for the grace).
    await waitForExit(pid);
    expect(processAlive(pid)).toBe(false);
    // The session's bus is gone: no wake.
    await new Promise((r) => setTimeout(r, 100));
    expect(exits.length).toBe(0);
  });

  it("the extension reclaims through the SESSION_END hook", async () => {
    const core = {
      hooks: new HookSystem(),
      config: {},
      resolved: {},
      services: { has: () => false, get: () => null },
    } as never;
    const ext = createBackgroundTerminals(core);
    // Register through the hook to prove the wiring, then end a session that
    // never spawned: the handler must tolerate an unknown session.
    const registered: string[] = [];
    const regHook = (ext.hooks as Record<string, (p: unknown) => unknown>)[HOOKS.TOOLS_REGISTER]!;
    await regHook({
      register: (name: string) => registered.push(name),
      getAll: () => [],
    });
    expect(registered.sort()).toEqual(["run_terminal", "stop_terminal", "terminal_output"]);

    const endHook = (ext.hooks as Record<string, (p: unknown) => unknown>)[HOOKS.SESSION_END]!;
    expect(() => endHook({ sessionId: "never-spawned" })).not.toThrow();
  });
});

describe("approvals parity: a denied command refuses without spawning", () => {
  function gateWithDeny(deny: string[]): ApprovalRules {
    return compileApprovalRules({ default: "ask", deny });
  }

  it("a bash-anchored deny rule denies run_terminal's identical command", () => {
    // The rule vocabulary matches the command BASENAME (`bash.cmd=rm`),
    // exactly as it does for bash itself.
    const rules = gateWithDeny(["bash.cmd=rm"]);
    const ws = new Workspace([tmpDir("bg-term-deny-")]);
    // The registry-metadata reader user-gate uses: run_terminal declares
    // bash's descriptor, so it resolves as a shell call through the same
    // tokenizer (parseCommandline) and the same rule vocabulary.
    const shellReader = (name: string) =>
      name === "run_terminal"
        ? new RunTerminalTool(makeDeps().deps).metadata.shellCall
        : undefined;

    const bashCall = extractTargets("bash", { command: "rm -rf /tmp/x" }, ws, rules, shellReader);
    const termCall = extractTargets(
      "run_terminal",
      { command: "rm -rf /tmp/x" },
      ws,
      rules,
      shellReader,
    );
    expect(decide(bashCall, rules).verdict).toBe("deny");
    expect(decide(termCall, rules).verdict).toBe("deny");
    // Same fold: the shell-family flag is what aliases the bash rule.
    expect(termCall.shell).toBe(true);
    cleanupDir(ws.root);
  });

  it("an unrecognized tool without the descriptor is NOT aliased (control)", () => {
    const rules = gateWithDeny(["bash.cmd=rm"]);
    const ws = new Workspace([tmpDir("bg-term-ctl-")]);
    const call = extractTargets(
      "some_other_tool",
      { command: "rm -rf /tmp/x" },
      ws,
      rules,
      () => undefined,
    );
    expect(decide(call, rules).verdict).not.toBe("deny");
    cleanupDir(ws.root);
  });
});

describe("loop-detect wires the wake pattern into the polling signature", () => {
  function loopCore() {
    return {
      hooks: new HookSystem(),
      config: {
        loopDetect: { enabled: true, repeatThreshold: 3, pingPongThreshold: 4 },
      },
      resolved: {},
      toolRegistry: { getAll: () => [], register: () => {}, has: () => false, remove: () => {} },
      extensions: { get: () => undefined },
    } as never;
  }

  function agent(sessionId: string) {
    return {
      sessionId,
      isRestoring: false,
      cancel: () => {},
      emitOutput: () => {},
      addMessage: () => {},
    };
  }

  it("repeated terminal_output polling carries the wake guidance, not generic advice", async () => {
    const ext = createLoopDetect(loopCore());
    const hooks = ext.hooks as Record<string, (p: any) => unknown>;
    const a = agent("s-poll");
    for (let i = 0; i < 3; i++) {
      hooks[HOOKS.TOOL_RESULT]!({
        toolName: "terminal_output",
        input: '{"shell_id":"term-1"}',
        result: "running\n(no output yet)",
        success: true,
        agent: a,
      });
    }
    const ctxResult = (hooks[HOOKS.CONTEXT] as any)({
      messages: [],
      agent: a,
    });
    expect(ctxResult).toBeTruthy();
    const notice = ctxResult.messages[0];
    const text = JSON.stringify(notice);
    expect(text).toContain("End the turn");
    expect(text).toContain("wake notice");
    expect(text).toContain("stop_terminal");
  });

  it("a generic tool loop keeps the generic nudge", async () => {
    const ext = createLoopDetect(loopCore());
    const hooks = ext.hooks as Record<string, (p: any) => unknown>;
    const a = agent("s-generic");
    for (let i = 0; i < 3; i++) {
      hooks[HOOKS.TOOL_RESULT]!({
        toolName: "read",
        input: '{"path":"x"}',
        result: "same",
        success: true,
        agent: a,
      });
    }
    const ctxResult = (hooks[HOOKS.CONTEXT] as any)({ messages: [], agent: a });
    const text = JSON.stringify(ctxResult.messages[0]);
    expect(text).toContain("Do not repeat that call unchanged");
    expect(text).not.toContain("wake notice");
  });
});