// Tests for ui-one-shot/index.ts — one-shot prompt mode extension.
// Covers create(), hook handlers, handlePromptSubcommand(), and runOneShot().
// The real subprocess `-p` path (argv -> wire) is covered by
// tests/conformance/subprocess-wire-conformance.test.ts, not these mocks.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { HOOKS } from "@core/hooks.ts";
import { HookSystem } from "@core/hooks.ts";
import { CliSubcommandRegistryLike, SubcommandDefinition } from "@core/extensions/registries.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import type { Message } from "@core/context/message.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);


describe("ui-one-shot extension", () => {
  let originalSessionManagerCreate: unknown = null;
  let SessionManagerModule: typeof import("@core/session/index.ts") | null = null;

  beforeEach(async () => {
    SessionManagerModule = await import("@core/session/index.ts");
    originalSessionManagerCreate = SessionManagerModule.SessionManager.create;
  });

  afterEach(() => {
    if (SessionManagerModule && originalSessionManagerCreate) {
      (SessionManagerModule.SessionManager as any).create = originalSessionManagerCreate;
    }
  });

  function createMockCore() {
    const hooks = new HookSystem();
    const resolved = {
      baseUrl: "http://localhost:8000",
      apiKey: "test-key",
      model: "test-model",
      stream: true,
      chatTimeout: 30,
      maxRetries: 3,
      maxIterations: 100,
      maxToolCallsPerIteration: 10,
      toolRetryDelay: 1,
      contextLimit: 128000,
      hideTools: false,
      hideThinking: true,
      showTokenUse: true,
      profileName: "default",
      modelRegistry: { "test-model": { contextLimit: 128000 } },
      taskProfile: "task-default",
      profileBody: "",
      theme: "dark",
      toolExec: "inline",
      execFence: "probe",
    };

    return {
      hooks,
      config: {
        theme: "dark",
        colors: null,
        providers: [],
      },
      buildConfig: async () => ({ resolved, modelRegistry: resolved.modelRegistry, providers: [] }),
      resolved,
      toolRegistry: {
        getAll: () => [],
        get: () => null,
        register: () => {},
        // The real Agent's model setter clears cached tool defs.
        clearToolDefs: () => {},
      },
      extensions: {
        has: () => false,
        load: async () => null,
        cleanup: async () => {},
      },
      createLlmClient: ((overrides?: Record<string, unknown>) =>
        new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, baseUrl: "http://localhost:8000", apiKey: "test-key",
          chatTimeoutSecs: 30, maxRetries: 3, ...overrides })) as any,
    } as any;
  }

  describe("create", () => {
    it("returns extension without hooks when core.hooks is undefined", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const core = { ...createMockCore(), hooks: undefined };

      const ext = create(core);
      expect(ext.hooks).toBeUndefined();
    });
  });

  // The `-p` flag must resolve to the "prompt" subcommand from static
  // metadata alone: main() bails before loading extensions when no
  // subcommand will run, so a hook-based mapping would strand `-p` (and did).
  describe("-p subcommand resolution from metadata", () => {
    const origArgv = process.argv;

    async function parseWith(args: string[]) {
      const { registerExtensionMetadata } = await import("@core/extensions/extensions.ts");
      const { ConfigRegistry } = await import("@core/extensions/config.ts");
      const { createSubcommandRegistry } = await import("@core/extensions/registries.ts");
      const { parseArgs } = await import("@core/cli.ts");

      const configRegistry = new ConfigRegistry();
      const subcommandRegistry = createSubcommandRegistry();
      await registerExtensionMetadata(
        { extensionPaths: ["@extensions"] } as any,
        configRegistry,
        subcommandRegistry,
      );
      process.argv = ["bun", "hotdog", ...args];
      try {
        return parseArgs(configRegistry, subcommandRegistry.names());
      } finally {
        process.argv = origArgv;
      }
    }

    it("maps -p to the prompt subcommand without loading extensions", async () => {
      const cli = await parseWith(["-p", "hello world"]);
      expect(cli.subcommand).toBe("prompt");
      expect(cli.prompt).toBe("hello world");
    });

    it("maps --prompt to the prompt subcommand", async () => {
      const cli = await parseWith(["--prompt", "hello world"]);
      expect(cli.subcommand).toBe("prompt");
      expect(cli.prompt).toBe("hello world");
    });

    it("leaves subcommand unset when no prompt flag is given", async () => {
      const cli = await parseWith([]);
      expect(cli.subcommand).toBeNull();
    });
  });

  describe("CLI_SUBCOMMANDS_REGISTER hook", () => {
    it("registers the 'prompt' subcommand", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const registered: Record<string, unknown> = {};
      const registry: CliSubcommandRegistryLike = {
        register: (name: string, def: SubcommandDefinition) => {
          registered[name] = def;
        },
      };

      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!(registry);

      expect(registered).toHaveProperty("prompt");
      expect((registered.prompt as any).description).toContain("One-shot prompt mode");
      expect(typeof (registered.prompt as any).handler).toBe("function");
    });
  });

  describe("handlePromptSubcommand", () => {
    it("throws when resolved config is missing", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const core = createMockCore();
      core.resolved = undefined;
      const ext = create(core);

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await expect((registry.prompt as any).handler({}, core)).rejects.toThrow();
    });

    it("creates SessionManager and runs one-shot with prompt", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let createOpts: any = null;
      let enqueuedPrompt = "";
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        createOpts = opts;
        return {
          sessionId: () => "oneshot-test-session",
          getAgent: () => ({ sessionId: "oneshot-test-session" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: (_sessionId: string, prompt: string) => { enqueuedPrompt = prompt; },
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      let cleanupCalled = false;
      core.extensions.cleanup = async () => { cleanupCalled = true; };

      const exitCode = await (registry.prompt as any).handler({ prompt: "test prompt" }, core);

      expect(exitCode).toBe(0);
      expect(createOpts).not.toBeNull();
      expect(createOpts!.initialConfig).toBeDefined();
      expect(createOpts!.taskConfig).toBeDefined();
      expect(createOpts!.taskConfig.maxIterations).toBe(100);
      expect(createOpts!.taskConfig.taskProfile).toBe("task-default");
      expect(enqueuedPrompt).toBe("test prompt");
      expect(cleanupCalled).toBe(true);
    });

    it("does not echo the user prompt to stdout", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const { OUTPUT_EVENT } = await import("@core/context/output.ts");
      const core = createMockCore();
      const ext = create(core);

      let listener: ((event: any) => void) | null = null;
      const mockBus = {
        // Fire a user_message through the channel while the bus "runs".
        runUntilCancelled: async () => {
          listener?.({ type: OUTPUT_EVENT.USER_MESSAGE, content: "echo me please" });
        },
      };
      (SessionManager as any).create = async () => ({
        sessionId: () => "hide-user-session",
        getAgent: () => ({ sessionId: "hide-user-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: (_sessionId: string, cb: (event: any) => void) => {
          listener = cb;
          return () => {};
        },
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
      try {
        const exitCode = await (registry.prompt as any).handler({ prompt: "echo me please" }, core);
        expect(exitCode).toBe(0);
        // The listener was wired (channel attached) but the sink suppressed it.
        expect(listener).not.toBeNull();
        const writes = stdoutSpy.mock.calls.map((c) => String(c[0]));
        expect(writes.some((w) => w.includes("echo me please"))).toBe(false);
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it("handles null bus gracefully", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      (SessionManager as any).create = async () => ({
        sessionId: () => "null-bus-session",
        getAgent: () => ({ sessionId: "null-bus-session" }),
        getBus: () => null,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(exitCode).toBe(0);
    });

    it("propagates SessionManager.create failures", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      (SessionManager as any).create = async () => {
        throw new Error("SessionManager creation failed");
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await expect(
        (registry.prompt as any).handler({ prompt: "test" }, core),
      ).rejects.toThrow("SessionManager creation failed");
    });

    it("enqueues an empty prompt when neither prompt nor args are given", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let enqueuedPrompt = "";
      (SessionManager as any).create = async () => ({
        sessionId: () => "empty-prompt-session",
        getAgent: () => ({ sessionId: "empty-prompt-session" }),
        getBus: () => ({ runUntilCancelled: async () => {} }),
        getTaskManager: () => null,
        enqueue: (_sessionId: string, prompt: string) => { enqueuedPrompt = prompt; },
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: undefined, args: undefined }, core);

      expect(enqueuedPrompt).toBe("");
    });

    it("uses args joined as prompt when prompt is not provided", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let enqueuedPrompt = "";
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "oneshot-args-session",
        getAgent: () => ({ sessionId: "oneshot-args-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: (_sessionId: string, prompt: string) => { enqueuedPrompt = prompt; },
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ args: ["hello", "world"] }, core);

      expect(exitCode).toBe(0);
      expect(enqueuedPrompt).toBe("hello world");
    });

    it("uses custom sessionId from cli", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let createOpts: any = null;
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        createOpts = opts;
        return {
          sessionId: () => "custom-session-id",
          getAgent: () => ({ sessionId: "custom-session-id" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test", sessionId: "custom-session-id" }, core);

      expect(createOpts!.initialConfig.sessionId).toBe("custom-session-id");
    });

    it("returns non-zero exit code when bus.runUntilCancelled throws", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const mockBus = {
        runUntilCancelled: async () => { throw new Error("bus error"); },
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "error-session",
        getAgent: () => ({ sessionId: "error-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(exitCode).toBe(1);
    });

    it("preserves custom exit code from error", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const mockBus = {
        runUntilCancelled: async () => {
          const err = new Error("custom exit") as Error & { exitCode: number };
          err.exitCode = 42;
          throw err;
        },
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "custom-exit-session",
        getAgent: () => ({ sessionId: "custom-exit-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(exitCode).toBe(42);
    });

    it("returns 1 when the bus swallowed the run error into an event", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      // The bus keeps its loop alive after a failed turn and reports the error
      // as an isRunError COMMAND_RESULT; runUntilCancelled resolves normally.
      const mockBus = {
        runUntilCancelled: async () => {},
        lastRunError: new Error("ECONNREFUSED"),
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "run-error-session",
        getAgent: () => ({ sessionId: "run-error-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
        cancel: () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(exitCode).toBe(1);
    });

    it("preserves the run error's own exit code", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const err = new Error("bad config") as Error & { exitCode: number };
      err.exitCode = 7;
      const mockBus = { runUntilCancelled: async () => {}, lastRunError: err };

      (SessionManager as any).create = async () => ({
        sessionId: () => "run-error-code-session",
        getAgent: () => ({ sessionId: "run-error-code-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
        cancel: () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const exitCode = await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(exitCode).toBe(7);
    });

    it("--json-events result record reports ok:false for a swallowed run error", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const mockBus = { runUntilCancelled: async () => {}, lastRunError: new Error("ECONNREFUSED") };

      (SessionManager as any).create = async () => ({
        sessionId: () => "json-run-error-session",
        getAgent: () => ({ sessionId: "json-run-error-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
        cancel: () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      const writes: string[] = [];
      const stdoutSpy = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as never);
      try {
        const exitCode = await (registry.prompt as any).handler({ prompt: "test", jsonEvents: true }, core);
        expect(exitCode).toBe(1);
        const records = writes.join("").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
        const result = records[records.length - 1]!;
        expect(result.type).toBe("result");
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(1);
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it("calls extensions.cleanup in finally block", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let cleanupCalled = false;
      core.extensions.cleanup = async () => { cleanupCalled = true; };

      const mockBus = {
        runUntilCancelled: async () => { throw new Error("error before cleanup"); },
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "cleanup-session",
        getAgent: () => ({ sessionId: "cleanup-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test" }, core);

      expect(cleanupCalled).toBe(true);
    });

    it("executes buildAgent callback with agent configuration", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let buildAgentFn: any = null;
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        buildAgentFn = opts.buildAgent;
        return {
          sessionId: () => "build-agent-execute-session",
          getAgent: () => ({ sessionId: "build-agent-execute-session" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test" }, core);

      // Now invoke buildAgent to cover lines 128-160
      const agent = await buildAgentFn({ sessionId: "explicit-session-id" });

      expect(agent).toBeDefined();
      expect(agent.sessionId).toBe("explicit-session-id");
      expect(agent.model).toBe("test-model");
      expect(agent.maxIterations).toBe(100);
      expect(agent.contextLimit).toBe(128000);
    });

    it("buildAgent generates UUID when sessionId not provided", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let buildAgentFn: any = null;
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        buildAgentFn = opts.buildAgent;
        return {
          sessionId: () => "uuid-session",
          getAgent: () => ({ sessionId: "uuid-session" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test" }, core);

      const agent = await buildAgentFn({});

      expect(agent).toBeDefined();
      // Should be a valid UUID format
      expect(agent.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    });

    it("buildAgent uses agentConfig overrides for model and maxIterations", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let buildAgentFn: any = null;
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        buildAgentFn = opts.buildAgent;
        return {
          sessionId: () => "override-session",
          getAgent: () => ({ sessionId: "override-session" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test" }, core);

      const agent = await buildAgentFn({
        model: "override-model",
        maxIterations: 50,
      });

      expect(agent.model).toBe("override-model");
      expect(agent.maxIterations).toBe(50);
    });

    it("buildAgent fires COMMANDS_REGISTER hook", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      let commandsRegisterCalled = false;
      let hookData: any = null;
      core.hooks.on(HOOKS.COMMANDS_REGISTER, (data: any) => {
        commandsRegisterCalled = true;
        hookData = data;
      });

      let buildAgentFn: any = null;
      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async (opts: any) => {
        buildAgentFn = opts.buildAgent;
        return {
          sessionId: () => "commands-hook-session",
          getAgent: () => ({ sessionId: "commands-hook-session" }),
          getBus: () => mockBus,
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler({ prompt: "test" }, core);

      const agent = await buildAgentFn({ sessionId: "hook-test-session" });

      expect(commandsRegisterCalled).toBe(true);
      expect(hookData.registry).toBe(agent.commandRegistry);
      expect(hookData.agent).toBe(agent);
    });

    it("uses custom colors and theme from cli", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      const ext = create(core);

      const mockBus = {
        runUntilCancelled: async () => {},
      };

      (SessionManager as any).create = async () => ({
        sessionId: () => "theme-session",
        getAgent: () => ({ sessionId: "theme-session" }),
        getBus: () => mockBus,
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
      });

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

      // Should not throw with custom colors/theme
      const exitCode = await (registry.prompt as any).handler(
        { prompt: "test", colors: false, theme: "light" },
        core
      );

      expect(exitCode).toBe(0);
    });
  });

  // ── one-shot resume: `-s <existing-id>` must replay the log ──────────────

  describe("one-shot session resume (-s <existing-id>)", () => {
    // restoreSessionIntoAgent reads HOTDOG_SESSIONS_DIR on every call, so an
    // isolated dir keeps tests away from the real ~/.cache.
    const sessionsDir = mkdtempSync(join(TMP_PARENT, "hotdog-oneshot-resume-"));
    let originalEnv: string | undefined;

    beforeAll(() => {
      originalEnv = process.env.HOTDOG_SESSIONS_DIR;
      process.env.HOTDOG_SESSIONS_DIR = sessionsDir;
    });

    afterAll(() => {
      if (originalEnv === undefined) delete process.env.HOTDOG_SESSIONS_DIR;
      else process.env.HOTDOG_SESSIONS_DIR = originalEnv;
      rmSync(sessionsDir, { recursive: true, force: true });
    });

    /** Run the prompt subcommand with the given CLI argv and return the buildAgent
     *  that SessionManager.create would call (the one-shot's wrapped factory).
     *  prepareCore mutates the mock core before create() (e.g. profileManager). */
    async function captureBuildAgent(
      cli: Record<string, unknown>,
      prepareCore?: (core: any) => void,
    ) {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();
      prepareCore?.(core);
      const ext = create(core);

      let buildAgentFn: any = null;
      (SessionManager as any).create = async (opts: any) => {
        buildAgentFn = opts.buildAgent;
        return {
          sessionId: () => "capture-session",
          getAgent: () => ({ sessionId: "capture-session" }),
          getBus: () => ({ runUntilCancelled: async () => {} }),
          getTaskManager: () => null,
          enqueue: () => {},
          executeCommand: async () => 0,
          onSessionEvents: () => () => {},
        };
      };

      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({
        register: (name: string, def: SubcommandDefinition) => { registry[name] = def; },
      } as CliSubcommandRegistryLike);

      await (registry.prompt as any).handler(cli, core);
      return buildAgentFn;
    }

    it("replays an existing session log into the one-shot agent", async () => {
      const { LOG_SOURCE } = await import("@core/session/session-log.ts");
      const sessionId = "oneshot-resume";
      await writeFile(
        join(sessionsDir, `${sessionId}.jsonl`),
        [
          { ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.INPUT, content: "What is 2+2?" },
          { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.LLM, content: "4" },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );

      const cli = { prompt: "Now what is 3+3?", sessionId };
      const buildAgentFn = await captureBuildAgent(cli);

      // SessionManager.create calls buildAgent(initialConfig); initialConfig
      // is the CLI argv, which carries the adopted sessionId.
      const agent = await buildAgentFn(cli);

      // The model must see the first half of the conversation, not only its
      // own fresh prompt (the old bug: append to a log it never read).
      const messages = agent.getMessages() as Message[];
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(messages[0]!.content).toBe("What is 2+2?");
      expect(messages[1]!.content).toBe("4");
      // The restore guard must not be left stuck on.
      expect(agent.isRestoring).toBe(false);
    });

    it("replays only from the last RESET marker", async () => {
      const { LOG_SOURCE } = await import("@core/session/session-log.ts");
      const sessionId = "oneshot-resume-reset";
      await writeFile(
        join(sessionsDir, `${sessionId}.jsonl`),
        [
          { ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.INPUT, content: "Before reset" },
          { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.RESET, content: "" },
          { ts: "2024-01-01T00:00:02Z", session_id: sessionId, source: LOG_SOURCE.LLM, content: "After reset" },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );

      const cli = { prompt: "continue", sessionId };
      const buildAgentFn = await captureBuildAgent(cli);
      const agent = await buildAgentFn(cli);

      const messages = agent.getMessages() as Message[];
      expect(messages.length).toBe(1);
      expect(messages[0]!.content).toBe("After reset");
    });

    it("throws an invalid session id error when the adopted id has no log", async () => {
      const cli = { prompt: "test", sessionId: "oneshot-missing-id" };
      const buildAgentFn = await captureBuildAgent(cli);
      // An explicit `-s <id>` means "continue THIS session"; an id with no
      // log is a typo/stale id, so it must fail loudly instead of silently
      // starting fresh.
      await expect(buildAgentFn(cli)).rejects.toThrow("Invalid session id");
    });

    it("does not replay for a fresh session (no -s)", async () => {
      const cli = { prompt: "test" };
      const buildAgentFn = await captureBuildAgent(cli);
      const agent = await buildAgentFn(cli);
      // A fresh UUID can never match an existing log.
      expect(agent.getMessages().length).toBe(0);
    });

    it("restores the profile the session ended on", async () => {
      const { LOG_SOURCE } = await import("@core/session/session-log.ts");
      const sessionId = "oneshot-resume-profile";
      await writeFile(
        join(sessionsDir, `${sessionId}.jsonl`),
        [
          { ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", profile: "alpha" },
          { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.INPUT, content: "Earlier question" },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );

      const cli = { prompt: "continue", sessionId };
      const buildAgentFn = await captureBuildAgent(cli, (core) => {
        core.resolved.profileManager = {
          getProfilesForSwitch: () => ({ alpha: { body: "PROFILED BODY", model: "profiled-model" } }),
        };
      });
      const agent = await buildAgentFn(cli);

      // applyProfile ran: the resumed agent carries the ended-on profile's
      // name and body (and its model, absent an explicit -m or attestation).
      expect(agent.profileName).toBe("alpha");
      expect(agent.profileBody).toBe("PROFILED BODY");
      expect(agent.model).toBe("profiled-model");
    });

    it("closes a held question as unanswered (no human on a one-shot resume)", async () => {
      const { LOG_SOURCE } = await import("@core/session/session-log.ts");
      const { contentToText } = await import("@core/context/message.ts");
      const sessionId = "oneshot-resume-question";
      const questions = [{ key: "mode", prompt: "Which mode?" }];
      await writeFile(
        join(sessionsDir, `${sessionId}.jsonl`),
        [
          {
            ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.LLM, content: "let me ask",
            tool_calls: [{ id: "call_q", type: "function", function: { name: "question", arguments: "{}" } }],
          },
          { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "call_q", tool_name: "question" },
          { ts: "2024-01-01T00:00:02Z", session_id: sessionId, source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: "call_q", content: questions },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );

      const cli = { prompt: "continue", sessionId };
      const buildAgentFn = await captureBuildAgent(cli);
      const agent = await buildAgentFn(cli);

      // The replay holds the call open; the one-shot entry point must close
      // it with an honest wire-valid tool result, never leave a dangling call.
      const messages = agent.getMessages() as Message[];
      const toolMsg = messages.find((m) => m.role === "tool");
      expect(toolMsg).toBeDefined();
      expect((toolMsg as { toolCallId?: string }).toolCallId).toBe("call_q");
      expect(contentToText(toolMsg!.content)).toContain("User is not connected");
    });

    // ── resume model fidelity: the CLI consumes the log's attestation ──────
    // Same contract as the interactive CLI: attested model applies on resume,
    // explicit -m wins, attesting nothing is announced (stderr: safe even in
    // --json-schema mode where stdout carries only the payload), never a
    // quiet swap onto the default.
    describe("resume model fidelity", () => {
      async function writeLog(sessionId: string, model: string | null): Promise<void> {
        const { LOG_SOURCE } = await import("@core/session/session-log.ts");
        const { reconcileSessionIndex } = await import("@core/session/session-index.ts");
        await writeFile(
          join(sessionsDir, `${sessionId}.jsonl`),
          [
            ...(model
              ? [{ ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model }]
              : []),
            { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.INPUT, content: "Earlier question" },
          ]
            .map((e) => JSON.stringify(e))
            .join("\n") + "\n",
        );
        await reconcileSessionIndex();
      }

      it("applies the attested model on resume (runtime switch survives)", async () => {
        const sessionId = "oneshot-resume-model";
        await writeLog(sessionId, "switched-model");
        const cli = { prompt: "continue", sessionId };
        const buildAgentFn = await captureBuildAgent(cli);
        const agent = await buildAgentFn(cli);
        expect(agent.model).toBe("switched-model");
      });

      it("an explicit -m/--model beats the attested model", async () => {
        const sessionId = "oneshot-resume-model-explicit";
        await writeLog(sessionId, "switched-model");
        const cli = { prompt: "continue", sessionId, model: "explicit-model" };
        const buildAgentFn = await captureBuildAgent(cli);
        const agent = await buildAgentFn(cli);
        expect(agent.model).toBe("explicit-model");
      });

      it("prints an honest line when the log attests no model and none was given", async () => {
        const sessionId = "oneshot-resume-model-unknown";
        await writeLog(sessionId, null);
        const errLines: string[] = [];
        const errSpy = spyOn(console, "error").mockImplementation((msg: unknown) => {
          errLines.push(String(msg));
        });
        try {
          const cli = { prompt: "continue", sessionId };
          const buildAgentFn = await captureBuildAgent(cli);
          const agent = await buildAgentFn(cli);
          expect(errLines.some((l) => /no model attested/i.test(l))).toBe(true);
          expect(agent.model).toBe("test-model");
        } finally {
          errSpy.mockRestore();
        }
      });
    });
  });

  // ── --json-schema structured output ────────────────────────────────────────

  describe("handlePromptSubcommand — --json-schema", () => {
    const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
    const MAIN_ID = "structured-session";

    async function setupStructured() {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const { SessionManager } = await import("@core/session/index.ts");
      const core = createMockCore();

      const registered: { name: string; tool: any }[] = [];
      core.toolRegistry.register = (name: string, tool: any) => { registered.push({ name, tool }); };

      let resolveLoop: () => void = () => {};
      const loopDone = new Promise<void>((r) => { resolveLoop = r; });

      (SessionManager as any).create = async () => ({
        sessionId: () => MAIN_ID,
        getAgent: () => ({ sessionId: MAIN_ID }),
        getBus: () => ({ runUntilCancelled: () => loopDone }),
        getTaskManager: () => null,
        enqueue: () => {},
        executeCommand: async () => 0,
        onSessionEvents: () => () => {},
        cancel: () => { resolveLoop(); },
      });

      const ext = create(core);
      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (n: string, d: SubcommandDefinition) => { registry[n] = d; } } as CliSubcommandRegistryLike);
      return { core, registry, registered, loopDone };
    }

    const tick = () => new Promise((r) => setTimeout(r, 10));

    it("registers the structured_output tool and prints the payload as bare JSON", async () => {
      const { core, registry, registered } = await setupStructured();

      const logs: string[] = [];
      const spy = spyOn(console, "log").mockImplementation(((...args: unknown[]) => { logs.push(args.join(" ")); }) as never);
      try {
        const handlerP = (registry.prompt as any).handler(
          { prompt: "x", jsonSchema: JSON.stringify(SCHEMA) }, core,
        );
        await tick();

        expect(registered.length).toBe(1);
        expect(registered[0]!.name).toBe("structured_output");
        await registered[0]!.tool.execute({ answer: "hi" });

        core.hooks.notifyHooks(HOOKS.TURN_END, { stopped: true, agent: { sessionId: MAIN_ID } });
        const exitCode = await handlerP;

        expect(exitCode).toBe(0);
        expect(logs).toContain(JSON.stringify({ answer: "hi" }));
        // The Session:/newline chatter must not pollute structured stdout.
        expect(logs.some((l) => l.includes("Session:"))).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it("exits non-zero when the model never calls the tool", async () => {
      const { core, registry } = await setupStructured();
      const errSpy = spyOn(console, "error").mockImplementation(((..._args: unknown[]) => {}) as never);
      try {
        const handlerP = (registry.prompt as any).handler(
          { prompt: "x", jsonSchema: JSON.stringify(SCHEMA) }, core,
        );
        await tick();
        core.hooks.notifyHooks(HOOKS.TURN_END, { stopped: true, agent: { sessionId: MAIN_ID } });
        const exitCode = await handlerP;
        expect(exitCode).toBe(1);
      } finally {
        errSpy.mockRestore();
      }
    });

    it("a subagent TURN_END does not end the run", async () => {
      const { core, registry } = await setupStructured();
      const handlerP = (registry.prompt as any).handler(
        { prompt: "x", jsonSchema: JSON.stringify(SCHEMA) }, core,
      );
      await tick();

      core.hooks.notifyHooks(HOOKS.TURN_END, { stopped: true, agent: { sessionId: "some-worker-session" } });
      const settled = await Promise.race([
        handlerP.then(() => "settled"),
        tick().then(() => "pending"),
      ]);
      expect(settled).toBe("pending");

      // Finish it properly so the test process isn't left with a live promise.
      core.hooks.notifyHooks(HOOKS.TURN_END, { stopped: true, agent: { sessionId: MAIN_ID } });
      await handlerP;
    });

    it("an invalid schema argument fails before the session is created", async () => {
      const { create } = await import("@extensions/ui-one-shot/index.ts");
      const core = createMockCore();
      const ext = create(core);
      const registry: Record<string, SubcommandDefinition> = {};
      await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (n: string, d: SubcommandDefinition) => { registry[n] = d; } } as CliSubcommandRegistryLike);

      const errSpy = spyOn(console, "error").mockImplementation(((..._args: unknown[]) => {}) as never);
      try {
        const exitCode = await (registry.prompt as any).handler(
          { prompt: "x", jsonSchema: "{ not json" }, core,
        );
        expect(exitCode).toBe(1);
      } finally {
        errSpy.mockRestore();
      }
    });
  });
describe("one-shot sink argDisplay wiring", () => {
  it("a tool_call event consults the tool registry for display hints", async () => {
    const { create } = await import("@extensions/ui-one-shot/index.ts");
    const { SessionManager } = await import("@core/session/index.ts");
    const { OUTPUT_EVENT } = await import("@core/context/output.ts");
    const core = createMockCore();

    const asked: string[] = [];
    core.toolRegistry.getMetadata = (name: string) => {
      asked.push(name);
      return name === "echo"
        ? { argDisplay: { text: { preview: "first-line" } }, display: undefined }
        : undefined;
    };

    const ext = create(core);
    let listener: ((event: any) => void) | null = null;
    const mockBus = {
      runUntilCancelled: async () => {
        listener?.({
          type: OUTPUT_EVENT.TOOL_CALL,
          toolName: "echo",
          input: '{"text":"hi"}',
          toolCallId: "call_1",
        });
      },
    };
    (SessionManager as any).create = async () => ({
      sessionId: () => "argdisplay-session",
      getAgent: () => ({ sessionId: "argdisplay-session" }),
      getBus: () => mockBus,
      getTaskManager: () => null,
      enqueue: () => {},
      executeCommand: async () => 0,
      onSessionEvents: (_sessionId: string, cb: (event: any) => void) => {
        listener = cb;
        return () => {};
      },
    });

    const registry: Record<string, SubcommandDefinition> = {};
    await ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER]!({ register: (name: string, def: SubcommandDefinition) => { registry[name] = def; } } as CliSubcommandRegistryLike);

    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    try {
      const exitCode = await (registry.prompt as any).handler({ prompt: "run echo" }, core);
      expect(exitCode).toBe(0);
      // The hint lookup fired for the streamed tool, and the tool line printed.
      expect(asked).toContain("echo");
      const writes = stdoutSpy.mock.calls.map((c) => String(c[0]));
      expect(writes.some((w) => w.includes("echo"))).toBe(true);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

});

// ── Sink display wiring: the registry reaches the terminal ─────────────────
// The one-shot sink is built with argDisplay/display lookups into the tool
// registry. A tool_call event streaming through the channel must consult the
// registry for the tool's declared display hints (the seam the interactive
// CLI shares; pinned here byte-simple).
