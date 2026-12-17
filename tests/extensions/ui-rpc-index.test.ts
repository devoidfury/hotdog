// Tests for src/extensions/ui-rpc/index.ts -- the `hotdog rpc` subcommand boot:
// SessionManager bootstrap, `-s` resume contract, RpcServer hand-off, the
// readline/stdin run loop, error paths, and the question seam mount.
//
// The boot's real stdio shape (a live process reading stdin / writing stdout)
// is process glue; this suite drives the same wiring in-process with the
// established one-shot/interactive rigs: a stub SessionManager.create, a fake
// readline line-queue, a REAL RpcServer over a REAL agent factory, and
// captured stdout writes. The resume contract replays a REAL session log.

import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import readline from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOKS, HookSystem } from "@core/hooks.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { CliSubcommandRegistry } from "@core/extensions/registries.ts";
import { createCompletionService } from "@core/completion.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { LOG_SOURCE } from "@core/session/session-log.ts";
import { closeSessionIndex, syncSessionFromLog } from "@core/session/session-index.ts";
import { TestSessionLog } from "../mocks/io.ts";
import { logger } from "@utils/logger.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);

// ── rig: mock core + stub SessionManager.create + fake readline ─────────────

function createMockCore(cleanupSpy?: () => void) {
  const hooks = new HookSystem();
  const resolved = {
    baseUrl: "http://localhost:8000",
    apiKey: "test-key",
    model: "test-model",
    stream: true,
    chatTimeout: 30,
    maxRetries: 3,
    maxIterations: 100,
    contextLimit: 128000,
    hideTools: false,
    hideThinking: true,
    showTokenUse: true,
    profileName: "default",
    modelRegistry: { "test-model": { contextLimit: 128000 } },
    maxToolCallsPerIteration: 10,
    toolRetryDelay: 1,
    taskProfile: "task-default",
    profileBody: "",
    theme: "dark",
    toolExec: "inline",
    execFence: "probe",
    profileManager: null as never,
  };

  return {
    hooks,
    config: {
      theme: "dark",
      colors: null,
      providers: [],
    },
    resolved,
    toolRegistry: {
      getAll: () => [],
      get: () => null,
      register: () => {},
      names: () => [],
      isEmpty: () => true,
      clearToolDefs: () => {},
    },
    extensions: {
      has: () => false,
      load: async () => null,
      cleanup: async () => cleanupSpy?.(),
    },
    cliSubcommandRegistry: new CliSubcommandRegistry(),
    createLlmClient: (() =>
      new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240,
        roleMapping: "system-first",
        roleMappingRegistry: testRoleReg,
        baseUrl: "http://localhost:8000",
        apiKey: "test-key",
        chatTimeoutSecs: 30,
        maxRetries: 3,
      })) as any,
    completion: createCompletionService(),
  } as any;
}

/** A ChannelSessionManager-shaped fake for the booted RpcServer (same shape
 *  rpc-server.test.ts uses), plus the boot wiring (sessionId, getTaskManager). */
function fakeSessionManager() {
  const handlers = new Map<string, (event: never) => void>();
  return {
    sessionId: () => "s1",
    getSessionInfo: (id: string) => ({ id, model: "test-model" }),
    getTaskManager: () => null,
    enqueue: () => {},
    cancel: () => {},
    interrupt: () => {},
    executeCommand: async () => undefined,
    onSessionEvents: (sessionId: string, handler: (event: never) => void) => {
      handlers.set(sessionId, handler);
      return () => handlers.delete(sessionId);
    },
    sessionIds: () => ["s1"],
  } as any;
}

/** An async-iterable line queue: push() feeds more lines; server.run races a
 *  shutdown so an open queue never hangs the boot. close() mirrors readline. */
function lineQueue(initial: string[] = []) {
  const queue: string[] = [...initial];
  let waiter: ((v: IteratorResult<string>) => void) | null = null;
  let done = false;
  return {
    push(line: string) {
      queue.push(line);
      if (waiter) {
        waiter({ value: queue.shift()!, done: false });
        waiter = null;
      }
    },
    close() {},
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
        if (done) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<string>>((r) => {
          waiter = r;
        });
      },
    }),
  };
}

async function bootRpc(cli: Record<string, unknown>, readlineFactory: () => unknown) {
  const { create } = await import("@extensions/ui-rpc/index.ts");
  const { SessionManager } = await import("@core/session/index.ts");
  const core = createMockCore();
  const ext = create(core);

  let capturedBuildAgent: any = null;
  let capturedCreateOpts: any = null;
  const rlSpy = spyOn(readline, "createInterface").mockImplementation(readlineFactory as never);
  const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
  const originalCreate = SessionManager.create;
  try {
    (SessionManager as any).create = async (opts: any) => {
      capturedCreateOpts = opts;
      capturedBuildAgent = opts.buildAgent;
      return fakeSessionManager();
    };

    await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!(core.cliSubcommandRegistry);
    const def = core.cliSubcommandRegistry.get("rpc");
    const code = await def.handler(cli, core);

    const records = stdoutSpy.mock.calls.map((c) => String(c[0])).map((l) => JSON.parse(l));
    return { code, records, core, capturedBuildAgent, capturedCreateOpts, stdoutSpy, rlSpy, ext };
  } finally {
    (SessionManager as any).create = originalCreate;
    stdoutSpy.mockRestore();
    rlSpy.mockRestore();
  }
}

// ── session-log rig for the `-s` resume contract ────────────────────────────

const TEST_SESSIONS_DIR = mkdtempSync(join(tmpdir(), "hotdog-rpc-sessions-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = TEST_SESSIONS_DIR;
});

afterAll(async () => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try {
    closeSessionIndex();
  } catch {
    /* already closed */
  }
  try {
    rmSync(TEST_SESSIONS_DIR, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
});

describe("hotdog rpc subcommand boot", () => {
  it("registers the rpc subcommand and boots: hello, status/shutdown replies, clean exit", async () => {
    const q = lineQueue([
      JSON.stringify({ id: 1, cmd: "status" }),
      JSON.stringify({ id: 2, cmd: "shutdown" }),
    ]);
    const { code, records, capturedCreateOpts, capturedBuildAgent } = await bootRpc(
      {},
      () => q,
    );

    expect(code).toBe(0);
    // hello names the attached session and model before any command.
    expect(records[0]).toMatchObject({ type: "hello", session: "s1", model: "test-model" });
    const replies = records.filter((r) => r.type === "reply");
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
    expect(replies[0]!.ok).toBe(true);
    expect(replies[0]!.data.current).toBe("s1");

    // The SessionManager bootstrap contract: buildAgent rides the options,
    // and the agent factory hands back a live agent.
    expect(typeof capturedCreateOpts.buildAgent).toBe("function");
    expect(capturedCreateOpts.modelRegistry["test-model"]).toBeDefined();
    const built = await capturedBuildAgent({});
    expect(typeof built.sessionId).toBe("string");
    expect(built.model).toBe("test-model");
  });

  it("server wiring carries the real question seam to AGENT_TOOL_CONTEXT", async () => {
    const { create } = await import("@extensions/ui-rpc/index.ts");
    const { SessionManager } = await import("@core/session/index.ts");
    const core = createMockCore();
    const ext = create(core);

    const q = lineQueue([JSON.stringify({ id: 1, cmd: "status" })]);
    let rlCalled: (() => void) | null = null;
    const rlReady = new Promise<void>((r) => {
      rlCalled = r;
    });
    const rlSpy = spyOn(readline, "createInterface").mockImplementation((() => {
      rlCalled?.();
      return q;
    }) as never);
    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const originalCreate = SessionManager.create;
    try {
      (SessionManager as any).create = async () => fakeSessionManager();
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!(core.cliSubcommandRegistry);
      const def = core.cliSubcommandRegistry.get("rpc");
      const bootPromise = def.handler({}, core);

      await rlReady; // server constructed + currentServer set, run loop live
      let seamValue: unknown;
      const set = spyOn({ set: () => {} }, "set").mockImplementation((...args: unknown[]) => {
        seamValue = args[1];
        return {} as never;
      });
      ext.hooks![HOOKS.AGENT_TOOL_CONTEXT]!({ toolCtx: { set } } as never);
      expect(set).toHaveBeenCalled();
      expect(typeof (seamValue as { collectAnswers: Function }).collectAnswers).toBe("function");
      expect(typeof (seamValue as { answer: Function }).answer).toBe("function");

      q.push(JSON.stringify({ id: 2, cmd: "shutdown" }));
      const code = await bootPromise;
      expect(code).toBe(0);
    } finally {
      (SessionManager as any).create = originalCreate;
      stdoutSpy.mockRestore();
      rlSpy.mockRestore();
    }
  });

  it("a run-loop failure degrades to exit 1, logs via formatError, and still cleans up", async () => {
    let cleaned = 0;
    const throwingIterable = {
      close() {},
      [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<string>> {
          throw new Error("boom");
        },
      }),
    };
    const { create } = await import("@extensions/ui-rpc/index.ts");
    const { SessionManager } = await import("@core/session/index.ts");
    const core = createMockCore(() => {
      cleaned++;
    });
    const ext = create(core);
    const rlSpy = spyOn(readline, "createInterface").mockImplementation((() => throwingIterable) as never);
    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const errSpy = spyOn(logger, "error").mockImplementation(() => {});
    const originalCreate = SessionManager.create;
    try {
      (SessionManager as any).create = async () => fakeSessionManager();
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!(core.cliSubcommandRegistry);
      const def = core.cliSubcommandRegistry.get("rpc");
      const code = await def.handler({}, core);
      expect(code).toBe(1);
      expect(errSpy).toHaveBeenCalled();
      expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("boom");
      expect(cleaned).toBe(1);
      // The seam is unmounted after the connection closes.
      const set = spyOn({ set: () => {} }, "set").mockImplementation(() => {});
      ext.hooks![HOOKS.AGENT_TOOL_CONTEXT]!({ toolCtx: { set } } as never);
      expect(set).not.toHaveBeenCalled();
      set.mockRestore();
    } finally {
      (SessionManager as any).create = originalCreate;
      stdoutSpy.mockRestore();
      rlSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("-s resume: profile restored, attested model honored, unanswered questions closed honestly", async () => {
    const { SessionManager } = await import("@core/session/index.ts");

    // A real log for the resumed session: profile + model in the header, a
    // question tool call that never got an answer.
    const sid = "rpc-resume-s1";
    const log = new TestSessionLog(sid);
    await log.append({
      ts: new Date().toISOString(),
      session_id: sid,
      source: LOG_SOURCE.SESSION_START,
      profile: "p",
      model: "test-model",
      content: "",
    });
    await log.append({
      ts: new Date().toISOString(),
      session_id: sid,
      source: LOG_SOURCE.LLM,
      content: "let me ask",
      tool_calls: [
        { id: "call_q", type: "function", function: { name: "question", arguments: "{}" } },
      ],
    });
    await log.append({
      ts: new Date().toISOString(),
      session_id: sid,
      source: LOG_SOURCE.QUESTION_ASKED,
      tool_call_id: "call_q",
      content: [{ key: "mode", prompt: "Which mode?" }],
    });
    await log.append({
      ts: new Date().toISOString(),
      session_id: sid,
      source: LOG_SOURCE.TURN_END,
      content: "",
    });
    // Build the session-index row so getSessionRow can attest the model.
    await syncSessionFromLog(sid);

    let profileLookups = 0;
    const core = createMockCore();
    core.resolved.profileManager = {
      getProfilesForSwitch: () => {
        profileLookups++;
        return { p: { name: "p" } };
      },
    };

    const q = lineQueue([JSON.stringify({ id: 1, cmd: "shutdown" })]);
    const rlSpy = spyOn(readline, "createInterface").mockImplementation((() => q) as never);
    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    const originalCreate = SessionManager.create;
    let capturedBuildAgent: any = null;
    try {
      (SessionManager as any).create = async (opts: any) => {
        capturedBuildAgent = opts.buildAgent;
        return fakeSessionManager();
      };
      const { create: createExt } = await import("@extensions/ui-rpc/index.ts");
      const ext = createExt(core);
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!(core.cliSubcommandRegistry);
      const def = core.cliSubcommandRegistry.get("rpc");
      const code = await def.handler({ sessionId: sid }, core);
      expect(code).toBe(0);

      // The resume contract, driven through the real buildAgent:
      const built = await capturedBuildAgent({ sessionId: sid });
      expect(built.sessionId).toBe(sid);
      expect(profileLookups).toBe(1); // profile restored through the manager
      expect(built.model).toBe("test-model"); // attested model honored
      const messages = built.getMessages();
      expect(
        messages.some(
          (m: { role: string; content: unknown }) => m.role === "tool" && JSON.stringify(m.content).includes("this question was not answered"),
        ),
      ).toBe(true);
    } finally {
      (SessionManager as any).create = originalCreate;
      stdoutSpy.mockRestore();
      rlSpy.mockRestore();
      try {
        rmSync(join(TEST_SESSIONS_DIR, `${sid}.jsonl`), { force: true });
      } catch {
        /* already gone */
      }
    }
  });

  it("create without hooks exposes no hook table (the extension is inert)", async () => {
    const { create } = await import("@extensions/ui-rpc/index.ts");
    const ext = create({} as never);
    expect(ext.hooks).toBeUndefined();
  });
});
