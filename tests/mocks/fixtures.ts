// Test fixtures for agent, core, and session testing.

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { Agent, ModelRegistry, AgentConfig } from "@core/agent.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { MessageLog } from "@core/context/message-log.ts";
import type { Message, MessageSource } from "@core/context/message.ts";
import { HookSystem } from "@core/hooks.ts";
import {
  ToolRegistry,
  createToolRegistry,
} from "@core/extensions/tool-registry.ts";
import { createHooks } from "@core/hooks.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { createServiceRegistry } from "@core/extensions/service-registry.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { MockLLMClient } from "./llm.ts";
import type { OutputEvent } from "@core/context/output.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);


// ── Agent Test Fixture ──────────────────────────────────────────────────────

export function createFixture(
  options: {
    hooks?: HookSystem;
    toolRegistry?: ToolRegistry;
    mockLLM?: MockLLMClient;
    model?: string;
    maxIterations?: number;
    contextLimit?: number;
    hideTools?: boolean;
    hideThinking?: boolean;
    showTokenUse?: boolean;
    sink?: { emit: (event: OutputEvent) => void } | null;
    modelRegistry?: Record<string, unknown>;
    profileName?: string;
    profileBody?: string;
    profileReasoningEffort?: string | null;
    config?: Record<string, unknown> | null;
    sessionId?: string;
    abortSignal?: AbortSignal | null;
    toolWhitelist?: string[] | null;
    managerProfile?: boolean;
    /** Host wiring (the owning bus); absent means a bus-less agent (task workers). */
    enqueueCallback?: (content: string | Array<Record<string, unknown>>, opts?: { source?: MessageSource; piped?: boolean }) => void;
  } = {},
): {
  hooks: HookSystem;
  toolRegistry: ToolRegistry;
  mockLLM: MockLLMClient;
  agent: Agent;
} {
  const hooks = options.hooks || createHooks();
  const toolRegistry = options.toolRegistry || createToolRegistry();
  const mockLLM = options.mockLLM || new MockLLMClient({ cancelable: false });

  const agent = new Agent({
    hooks,
    toolRegistry,
    llmClient: mockLLM as unknown as LlmClient,
    model: options.model || "test-model",
    maxIterations: options.maxIterations || 10,
    contextLimit: options.contextLimit || 128000,
    hideTools: options.hideTools ?? true,
    hideThinking: options.hideThinking ?? false,
    showTokenUse: options.showTokenUse ?? false,
    sink: options.sink || null,
    modelRegistry: (options.modelRegistry || {}) as ModelRegistry,
    profileName: options.profileName || "test",
    profileBody: options.profileBody || "",
    profileReasoningEffort: options.profileReasoningEffort,
    // Agent requires resolved values for these keys (no runtime fallbacks).
    config: {
      maxToolCallsPerIteration: 10,
      maxRetries: 5,
      // Seconds (executor doubles per attempt); keep tiny so a transient retry never
      // costs real backoff time. Timing of the backoff itself is pinned in tool-executor tests.
      toolRetryDelay: 0.001,
      maxEmptyRetries: 1,
      ...(options.config as Record<string, unknown> | undefined),
    } as AgentConfig,
    sessionId: options.sessionId || "test-session",
    abortSignal: options.abortSignal || null,
    toolWhitelist: options.toolWhitelist || null,
    managerProfile: options.managerProfile === true,
    enqueueCallback: options.enqueueCallback,
  });

  return { hooks, toolRegistry, mockLLM, agent };
}

// ── Mock Agent (lightweight) ───────────────────────────────────────────────

export class MockAgent {
  _cancelled: boolean;
  _runCalled: boolean;
  _runResult: string;
  _runError: Error | null;
  _sessionId: string;
  _log: MessageLog;
  _systemPrompt: string | null;

  constructor(runResult = "done", sessionId?: string) {
    this._cancelled = false;
    this._runCalled = false;
    this._runResult = runResult;
    this._runError = null;
    this._sessionId = sessionId || crypto.randomUUID();
    this._log = new MessageLog();
    this._systemPrompt = null;
  }

  get cancelled() {
    return this._cancelled;
  }
  get log() {
    return this._log;
  }
  get sessionId() {
    return this._sessionId;
  }
  get systemPrompt() {
    return this._systemPrompt;
  }

  cancel(reset = true) {
    this._cancelled = reset;
  }
  async run(_text: string): Promise<string> {
    this._runCalled = true;
    if (this._runError) throw this._runError;
    return this._runResult;
  }
  commandRegistry: null = null;
  addMessage(msg: Message): void {
    this._log.push(msg);
  }
  getMessages(): Message[] {
    return this._log.getAll();
  }
  serialize(): Record<string, unknown> {
    return { sessionId: this._sessionId };
  }
}

// ── Mock Readline ──────────────────────────────────────────────────────────

export function createMockRl(responses: string[] = []): {
  rl: readline.Interface;
  addedHandlers: unknown[];
} {
  let responseIndex = 0;
  const addedHandlers: unknown[] = [];
  const lineListeners: Array<(...args: unknown[]) => void> = [];

  const mockRl = {
    removeListener: function (event: string, handler: unknown) {
      if (event === "line") {
        const i = lineListeners.indexOf(handler as (...args: unknown[]) => void);
        if (i >= 0) lineListeners.splice(i, 1);
        const j = addedHandlers.indexOf(handler);
        if (j >= 0) addedHandlers.splice(j, 1);
      }
      return mockRl;
    },
    question: function (_prompt: string, cb: (response: string) => void) {
      if (responseIndex < responses.length) {
        const r = responses[responseIndex];
        if (r !== undefined) cb(r);
        responseIndex++;
      }
      return mockRl as any;
    },
    on: function (event: string, handler: (...args: unknown[]) => void) {
      if (event !== "line") return mockRl;
      lineListeners.push(handler);
      addedHandlers.push(handler);
      // Emulate readline: a queued response is delivered (synchronously, like
      // the question callback used to be) to the just-registered line
      // listener, the way a typed line reaches the active "line" handler.
      if (responseIndex < responses.length) {
        const r = responses[responseIndex++];
        handler(r);
      }
      return mockRl;
    },
    prompt: function () {
      return mockRl as any;
    },
    close: function () {},
  } as unknown as readline.Interface;

  return { rl: mockRl, addedHandlers };
}

// ── Mock Core ──────────────────────────────────────────────────────────────

export function createMockCore(
  config: {
    resolved?: Record<string, unknown>;
    coreConfig?: Record<string, unknown>;
    modelRegistry?: Record<string, unknown>;
    providers?: unknown[];
    buildConfig?: (cli: Record<string, unknown>) => Promise<{
      resolved: Record<string, unknown>;
      /** Merged config with extension config resolved, as core/buildConfig returns it. */
      config?: Record<string, unknown>;
      modelRegistry: Record<string, unknown>;
      providers: unknown[];
    }>;
    /** Instances surfaced through core.extensions.all(), e.g. info-panel contributors. */
    extensionInstances?: Array<[string, unknown]>;
  } = {},
): CoreContext {
  const hooks = new HookSystem();
  const toolRegistry = new ToolRegistry();
  const cliSubcommandRegistry = createSubcommandRegistry();
  const services = createServiceRegistry();
  const configRegistry = new ConfigRegistry();

  const resolved: Record<string, unknown> = {
    baseUrl: "http://localhost:8080",
    apiKey: "test-key",
    model: "test-model",
    chatTimeout: 30,
    maxRetries: 3,
    maxIterations: 100,
    maxToolCallsPerIteration: 10,
    toolRetryDelay: 0.001, // seconds; see Agent config fixture above
    contextLimit: 128000,
    profileName: "default",
    profile: {},
    hideTools: false,
    hideThinking: false,
    showTokenUse: false,
    profileBody: "",
    activeProvider: null,
    configDir: path.join(os.homedir(), ".config", "hotdog"),
    // Tool-exec plane keys are schema-owned and required on a resolved bag
    // (resolveAll always carries them); fixture bags mirror that.
    toolExec: "inline",
    execFence: "probe",
    // Root uploadLimits (schema defaults as plain literals): uploads/@refs
    // consumers read it from the resolved bag, never from an extension block.
    uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 },
    ...config.resolved,
  };

  return {
    hooks,
    toolRegistry,
    cliSubcommandRegistry,
    services,
    configRegistry,
    service: (name: string) => services.get(name),
    config: {
      theme: "dark",
      maxIterations: 100,
      ...config.coreConfig,
    },
    resolved,
    modelRegistry: config.modelRegistry || {},
    extensions: {
      has: () => false,
      all: () => config.extensionInstances || [],
      load: async () => null,
      cleanup: async () => {},
    } as unknown as NonNullable<CoreContext["extensions"]>,
    buildConfig:
      config.buildConfig ||
      ((async (_cli: Record<string, unknown>) => ({
        resolved,
        // Same merged config the real buildConfig hands back: consumers read
        // extension and file values here rather than re-loading the file.
        config: config.coreConfig || {},
        modelRegistry: config.modelRegistry || {},
        providers: config.providers || [],
      })) as CoreContext["buildConfig"]),
    createLlmClient: ((overrides?: Record<string, unknown>) =>
      new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
        baseUrl: "http://localhost:8080",
        apiKey: "test-key",
        chatTimeoutSecs: 30,
        maxRetries: 3,
        ...overrides,
      })) as CoreContext["createLlmClient"],
  } as unknown as CoreContext;
}
