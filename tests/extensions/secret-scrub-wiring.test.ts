import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

import { createHooks, HOOKS, type HookSystem } from "@core/hooks.ts";
import { createCore } from "@core/main.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { createToolExecutor } from "@core/tool-executor.ts";
import { createToolRegistry, type Tool } from "@core/extensions/tool-registry.ts";
import { Message } from "@core/context/message.ts";
import { ToolResult } from "@core/extensions/tool-utils.ts";
import { xmlWireFormat } from "@extensions/wire-format-xml/index.ts";
import { systemFirstRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { create as createScrub } from "@experimental/secret-scrub/index.ts";
import { create as createSessionLog } from "@extensions/session-log/index.ts";
import { sessionPath, readSessionEntries } from "@core/session/session-log.ts";
import type { CoreContext, ExtensionInstance } from "@core/extensions/types.ts";
import { createFixture } from "../helpers.ts";
import { initializeLogger, resetLoggerForTesting, logger } from "@utils/logger.ts";
import type { Agent } from "@core/agent.ts";

const EMAIL = "alice@example.com";
const EMAIL_MASK = "*****@****.com";
const TOKEN = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz";
const EMAIL_RULE = {
  rules: [{ pattern: "alice@example\\.com", replacement: EMAIL_MASK }],
};

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scrubCore(hooks: HookSystem, config: Record<string, unknown> = EMAIL_RULE): CoreContext {
  const core = {
    hooks,
    config: { secretScrub: config },
  } as unknown as CoreContext;
  createScrub(core);
  return core;
}

function registerExtensionHooks(hooks: HookSystem, ext: ExtensionInstance): void {
  for (const [hookName, handler] of Object.entries(ext.hooks ?? {})) {
    hooks.on(hookName, handler as never, { source: "session-log" });
  }
}

function captureStderr(fn: () => void): string {
  let captured = "";
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string | Buffer): boolean => {
    captured += typeof chunk === "string" ? chunk : chunk.toString();
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = orig;
  }
  return captured;
}

describe("model.request content filter", () => {
  it("filters buildChatRequest and the captured outgoing body while keeping headers/baseUrl untouched", async () => {
    let capturedBody = "";
    let capturedAuth = "";
    let capturedUrl = "";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        capturedUrl = req.url;
        capturedAuth = req.headers.get("authorization") ?? "";
        capturedBody = await req.text();
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const hooks = createHooks();
      const core = createCore(
        { secretScrub: EMAIL_RULE } as never,
        new ConfigRegistry(),
        createSubcommandRegistry(),
        { hooks },
      );
      core.wireFormatRegistry.register(xmlWireFormat);
      core.roleMappingRegistry.register(systemFirstRoleMapping);
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const apiKey = "sk-ant-api03-headerapikey1234567890abcdefghij";
      core.resolved = {
        baseUrl,
        apiKey,
        chatTimeout: 30,
        maxRetries: 0,
        maxIterations: 10,
        contextLimit: 128000,
        profileName: "default",
        model: "prov/m",
        modelRegistry: {},
        profileDef: {},
        modelWireFormat: "xml",
        modelRoleMapping: "system-first",
        toolExec: "inline",
        execFence: "probe",
        uploadLimits: { maxFileSize: 1, maxImageSize: 1, maxFiles: 1 },
      } as never;
      createScrub(core as unknown as CoreContext);

      const metas: Array<Record<string, unknown> | undefined> = [];
      hooks.on(HOOKS.CONTENT_FILTER, (p: any) => {
        metas.push(p.meta);
      }, { priority: 100 });

      const client = core.createLlmClient();
      const modelConfig = { name: "prov/m", temperature: null, contextLimit: 128000, tags: [] };
      const messages = [
        new Message({ role: "user", content: `mail ${EMAIL} token ${TOKEN}`, source: "user" }),
      ];

      const built = client.buildChatRequest(messages, modelConfig, [], false);
      const builtText = JSON.stringify(built);
      expect(builtText).not.toContain(EMAIL);
      expect(builtText).not.toContain(TOKEN);
      expect(builtText).toContain(EMAIL_MASK);
      expect(builtText).toContain("[REDACTED]");
      expect(metas[0]).toMatchObject({ protocolId: "openai", modelName: "prov/m", sessionId: "" });

      for await (const _ of client.chatStreamCancellable(messages, modelConfig, [], null, "sess-1")) {
        // drain
      }
      expect(capturedBody).not.toContain(EMAIL);
      expect(capturedBody).not.toContain(TOKEN);
      expect(capturedBody).toContain(EMAIL_MASK);
      expect(capturedBody).toContain("[REDACTED]");
      // Headers and baseUrl are never passed through the content filter.
      expect(capturedAuth).toBe(`Bearer ${apiKey}`);
      expect(capturedUrl.startsWith(`${baseUrl}/`)).toBe(true);
      expect(metas.some((m) => m?.sessionId === "sess-1")).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  it("does not send the request when the content filter throws", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    try {
      const hooks = createHooks();
      const core = createCore(
        { secretScrub: EMAIL_RULE } as never,
        new ConfigRegistry(),
        createSubcommandRegistry(),
        { hooks },
      );
      core.wireFormatRegistry.register(xmlWireFormat);
      core.roleMappingRegistry.register(systemFirstRoleMapping);
      core.resolved = {
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "header-key",
        chatTimeout: 30,
        maxRetries: 0,
        maxIterations: 10,
        contextLimit: 128000,
        profileName: "default",
        model: "prov/m",
        modelRegistry: {},
        profileDef: {},
        modelWireFormat: "xml",
        modelRoleMapping: "system-first",
        toolExec: "inline",
        execFence: "probe",
        uploadLimits: { maxFileSize: 1, maxImageSize: 1, maxFiles: 1 },
      } as never;
      createScrub(core as unknown as CoreContext);
      hooks.on(HOOKS.CONTENT_FILTER, () => { throw new Error("filter boom"); }, { priority: 100 });
      const client = core.createLlmClient();
      const mc = { name: "prov/m", temperature: null, contextLimit: 128000, tags: [] };
      const msgs = [new Message({ role: "user", content: `mail ${EMAIL}`, source: "user" })];
      expect(() => client.buildChatRequest(msgs, mc, [], false)).toThrow("filter boom");
      await expect(
        (async () => {
          for await (const _ of client.chatStreamCancellable(msgs, mc, [], null)) {}
        })(),
      ).rejects.toThrow("filter boom");
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("tool.result content filter", () => {
  function machine(overrides: { failFilter?: boolean } = {}) {
    const hooks = createHooks();
    scrubCore(hooks);
    if (overrides.failFilter) {
      hooks.on(
        HOOKS.CONTENT_FILTER,
        () => {
          throw new Error("filter boom");
        },
        { priority: 100 },
      );
    }
    const registry = createToolRegistry();
    const outputs: Array<{ type: string; data: Record<string, unknown> }> = [];
    const addedMessages: Message[] = [];
    let lastReturn: ToolResult | null = null;
    const tool: Tool = {
      metadata: { sideEffects: false, difficulty: 1 },
      toToolDef: () => ({
        type: "function",
        function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } },
      }),
      execute: async () => {
        lastReturn = new ToolResult({ output: `mail ${EMAIL} token ${TOKEN}`, success: true });
        lastReturn.withEntry("apiKey", "raw-meta-secret");
        return lastReturn;
      },
    };
    registry.register("echo", tool);
    const agent = {
      sessionId: "sess-tool",
      addMessage: (m: Message) => {
        addedMessages.push(m);
      },
      getToolDefs: async () =>
        Array.from(registry.getAll()).map(([name]) => ({
          type: "function",
          function: { name, description: "echo", parameters: { type: "object", properties: {} } },
        })),
    } as unknown as Agent;
    const executor = createToolExecutor({
      toolRegistry: registry,
      hooks,
      emitOutput: (type, data) => outputs.push({ type, data }),
      workspaceRoots: [process.cwd()],
      workspaceDeny: null,
      maxRetries: 0,
      toolRetryDelay: 0.001,
      isRestoring: () => false,
      agent,
    });
    return { executor, outputs, addedMessages, lastReturn: () => lastReturn };
  }

  it("masks context tool message, UI tool_result event and nested call result", async () => {
    const m = machine();
    const call = {
      id: "call_1",
      type: "function",
      function: { name: "echo", arguments: "{}" },
    };
    const { toolResults } = await m.executor.execute([call]);

    expect(JSON.stringify(toolResults)).not.toContain(TOKEN);
    expect(JSON.stringify(toolResults)).not.toContain(EMAIL);
    expect(JSON.stringify(toolResults)).toContain(EMAIL_MASK);
    expect(JSON.stringify(toolResults)).toContain("[REDACTED]");

    const toolOutput = m.outputs.find((o) => o.type === "tool_result");
    expect(toolOutput).toBeDefined();
    const outText = JSON.stringify(toolOutput!.data);
    expect(outText).not.toContain(TOKEN);
    expect(outText).not.toContain(EMAIL);
    expect(outText).toContain(EMAIL_MASK);
    expect(outText).toContain("[REDACTED]");

    expect(m.addedMessages).toHaveLength(1);
    const msgText = JSON.stringify(m.addedMessages[0]!.content);
    expect(msgText).not.toContain(TOKEN);
    expect(msgText).not.toContain(EMAIL);
    expect(msgText).toContain(EMAIL_MASK);

    // The original tool return object was not mutated.
    expect(m.lastReturn()!.output).toContain(TOKEN);
    expect(m.lastReturn()!.output).toContain(EMAIL);

    const nested = await m.executor.executeToolCall("echo", "{}");
    expect(nested.output).not.toContain(TOKEN);
    expect(nested.output).not.toContain(EMAIL);
    expect(nested.output).toContain(EMAIL_MASK);
  });

  it("withholds the raw result when a filter throws (fail closed)", async () => {
    const m = machine({ failFilter: true });
    const { toolResults } = await m.executor.execute([
      { id: "call_1", type: "function", function: { name: "echo", arguments: "{}" } },
    ]);
    const serialized = JSON.stringify({
      toolResults,
      outputs: m.outputs,
      messages: m.addedMessages,
      lastReturn: m.lastReturn()?.output,
    });
    // Note lastReturn holds the tool's own object, never emitted; everything
    // that left the executor is free of the raw value.
    const emitted = JSON.stringify({ toolResults, outputs: m.outputs, messages: m.addedMessages });
    expect(emitted).not.toContain(TOKEN);
    expect(emitted).not.toContain(EMAIL);
    expect(emitted).toContain("filter boom");
    expect(serialized).toContain(TOKEN); // only the un-emitted tool return reference
  });
});

describe("ui.event content filter", () => {
  function setup(failFilter = false) {
    const hooks = createHooks();
    scrubCore(hooks);
    if (failFilter) {
      hooks.on(HOOKS.CONTENT_FILTER, () => { throw new Error("filter boom"); }, { priority: 100 });
    }
    const events: any[] = [];
    const hookEvents: any[] = [];
    const fixture = createFixture({ hooks, sink: { emit: (e) => events.push(e) }, sessionId: "sess-ui" });
    hooks.on(HOOKS.OUTPUT_EVENT, (p: any) => hookEvents.push(p));
    return { ...fixture, events, hookEvents };
  }

  it("masks user_message/tool_call/tool_result/streaming_chunk data for sink and OUTPUT_EVENT without mutating original", () => {
    const { agent, events, hookEvents } = setup();
    const originals: Array<[string, Record<string, unknown>]> = [
      ["user_message", { content: `mail ${EMAIL} token ${TOKEN}` }],
      ["tool_call", { toolName: "bash", input: `--api-key ${TOKEN}`, toolCallId: "call_1" }],
      ["tool_result", { toolName: "bash", input: "x", content: `mail ${EMAIL}`, toolCallId: "call_1" }],
      ["streaming_chunk", { content: `delta ${TOKEN}` }],
    ];
    for (const [type, data] of originals) {
      const snapshot = JSON.stringify(data);
      agent.emitOutput(type as never, data);
      expect(JSON.stringify(data)).toBe(snapshot);
    }
    const sinkText = JSON.stringify(events);
    const hookText = JSON.stringify(hookEvents);
    for (const text of [sinkText, hookText]) {
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(TOKEN);
      expect(text).toContain(EMAIL_MASK);
      expect(text).toContain("[REDACTED]");
    }
  });

  it("emits no event when the filter throws", () => {
    const { agent, events, hookEvents } = setup(true);
    expect(() => agent.emitOutput("user_message", { content: `mail ${EMAIL}` })).toThrow("filter boom");
    expect(events).toHaveLength(0);
    expect(hookEvents).toHaveLength(0);
  });
});

describe("session.log content filter", () => {
  let sessionsDir = "";

  async function withSessionLog<T>(
    fn: (ctx: { hooks: HookSystem; hook: (name: string, payload: any) => Promise<void>; sessionId: string; logPath: string }) => Promise<T>,
  ): Promise<T> {
    sessionsDir = mkdtempSync(join(os.tmpdir(), "hotdog-scrub-session-"));
    tmpDirs.push(sessionsDir);
    const prev = process.env.HOTDOG_SESSIONS_DIR;
    process.env.HOTDOG_SESSIONS_DIR = sessionsDir;
    try {
      const hooks = createHooks();
      scrubCore(hooks);
      const sessionId = `scrub-log-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
      const core = {
        hooks,
        config: { secretScrub: EMAIL_RULE },
        resolved: { noLog: false },
      } as unknown as CoreContext;
      const ext = await createSessionLog(core);
      registerExtensionHooks(hooks, ext);
      const hook = async (name: string, payload: any) => {
        await (ext.hooks as any)[name](payload);
      };
      return await fn({ hooks, hook, sessionId, logPath: join(sessionsDir, `${sessionId}.jsonl`) });
    } finally {
      if (prev === undefined) delete process.env.HOTDOG_SESSIONS_DIR;
      else process.env.HOTDOG_SESSIONS_DIR = prev;
    }
  }

  it("masks every entry shape in JSONL while preserving structural fields and normal text", async () => {
    await withSessionLog(async ({ hook, sessionId, logPath }) => {
      const agent = {
        sessionId,
        model: "prov/model-x",
        profileName: "default",
        context: { getSystemPrompt: () => `system mail ${EMAIL} token ${TOKEN}` },
      };
      await hook(HOOKS.SESSION_CREATE, { sessionId, config: { model: "prov/model-x", profileName: "default" } });

      await hook(HOOKS.CONTEXT_MESSAGE, {
        message: { sessionId, role: "user", content: `mail ${EMAIL} token ${TOKEN}`, source: "user" },
        agent,
      });
      await hook(HOOKS.CONTEXT_MESSAGE, {
        message: {
          sessionId,
          role: "assistant",
          content: `reply mail ${EMAIL}`,
          reasoningContent: `reason ${TOKEN}`,
          toolCalls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: `{"token":"${TOKEN}"}` } }],
          source: "model",
        },
        agent,
      });
      await hook(HOOKS.CONTEXT_MESSAGE, {
        message: {
          sessionId,
          role: "tool",
          content: [
            {
              type: "tool-result",
              tool: "bash",
              status: "success",
              meta: [["apiKey", "raw-meta"]],
              error: null,
              hint: null,
              output: `mail ${EMAIL} token ${TOKEN}`,
            },
          ],
          toolCallId: "call_1",
          source: "tool",
        },
        agent,
      });
      await hook(HOOKS.CONTEXT_MESSAGE, {
        message: { sessionId, role: "user", content: "plain text stays byte-exact", source: "user" },
        agent,
      });
      await hook(HOOKS.TOOL_BEFORE_EXECUTE, {
        toolCallId: "call_1",
        toolName: "bash",
        input: `echo ${EMAIL} ${TOKEN}`,
        agent,
      });
      await hook(HOOKS.OUTPUT_EVENT, {
        type: "question",
        data: { toolCallId: "q1", questions: [{ question: `ask ${EMAIL}`, options: [TOKEN] }] },
        agent,
      });
      await hook(HOOKS.OUTPUT_EVENT, {
        type: "approval",
        data: { toolCallId: "call_1", tool: "bash", targets: [`mail ${EMAIL}`, TOKEN], provenance: "user", verdict: "allow" },
        agent,
      });
      await hook(HOOKS.OUTPUT_EVENT, {
        type: "tool_result",
        data: {
          toolName: "bash",
          toolCallId: "call_1/1",
          parentToolCallId: "call_1",
          content: `nested ${EMAIL} ${TOKEN}`,
        },
        agent,
      });
      await hook(HOOKS.OUTPUT_EVENT, {
        type: "compaction_result",
        data: { summary: `summary ${EMAIL} ${TOKEN}`, messagesCompacted: 2, strategy: "summarize" },
        agent,
      });
      await hook(HOOKS.CONTEXT_REWOUND, {
        agent,
        newContext: [{ sessionId, role: "user", content: `kept ${EMAIL} ${TOKEN}`, source: "user" }],
      });

      expect(existsSync(logPath)).toBe(true);
      const raw = readFileSync(logPath, "utf8");
      expect(raw).not.toContain(EMAIL);
      expect(raw).not.toContain(TOKEN);
      expect(raw).toContain(EMAIL_MASK);
      expect(raw).toContain("[REDACTED]");

      const entries = await readSessionEntries(sessionId, { full: true });
      const serializedEntries = JSON.stringify(entries);
      expect(serializedEntries).not.toContain(EMAIL);
      expect(serializedEntries).not.toContain(TOKEN);

      const anyEntry = entries[0] as any;
      expect(anyEntry.session_id).toBe(sessionId);
      expect(typeof anyEntry.v).toBe("number");
      expect(typeof anyEntry.ts).toBe("string");
      const start = entries.find((e: any) => e.source === "session_start") as any;
      expect(start.model).toBe("prov/model-x");
      expect(start.profile).toBe("default");

      const plain = entries.find((e: any) => e.content === "plain text stays byte-exact") as any;
      expect(plain).toBeDefined();
      expect(plain.origin).toBe("user");

      const toolStarted = entries.find((e: any) => e.source === "tool_started") as any;
      expect(toolStarted.tool_call_id).toBe("call_1");
      expect(toolStarted.tool_name).toBe("bash");

      const nested = entries.find((e: any) => e.source === "nested_tool_result") as any;
      expect(nested.parent_tool_call_id).toBe("call_1");
      expect(nested.tool_call_id).toBe("call_1/1");
      expect(nested.tool_name).toBe("bash");

      expect(entries.some((e: any) => e.source === "reset")).toBe(true);
      expect(entries.some((e: any) => e.source === "question_asked")).toBe(true);
      expect(entries.some((e: any) => e.source === "approval")).toBe(true);
      expect(entries.some((e: any) => e.source === "compaction")).toBe(true);
      expect(entries.some((e: any) => e.source === "system_prompt")).toBe(true);
    });
  });

  it("appends no entry when the content filter throws (fail closed)", async () => {
    await withSessionLog(async ({ hooks, sessionId }) => {
      hooks.on(HOOKS.CONTENT_FILTER, () => { throw new Error("filter boom"); }, { priority: 100 });
      const core = { hooks, config: { secretScrub: EMAIL_RULE }, resolved: { noLog: false } } as unknown as CoreContext;
      const ext = await createSessionLog(core);
      const payload = {
        message: { sessionId, role: "user", content: `mail ${EMAIL} token ${TOKEN}`, source: "user" },
        agent: { sessionId },
      };
      await expect((ext.hooks as any)[HOOKS.CONTEXT_MESSAGE](payload)).rejects.toThrow("filter boom");
      const path = sessionPath(sessionId);
      if (existsSync(path)) {
        expect(readFileSync(path, "utf8")).not.toContain(EMAIL);
      }
    });
  });
});

describe("log content filter", () => {
  it("filters logger lines after extension load, drops throwing lines, and removes on shutdown", async () => {
    resetLoggerForTesting();
    const hooks = createHooks();
    initializeLogger({ hooks, minLevel: "info", target: "stderr" });
    scrubCore(hooks);
    try {
      const filtered = captureStderr(() => {
        logger.info(`mail ${EMAIL} token ${TOKEN}`);
      });
      expect(filtered).not.toContain(EMAIL);
      expect(filtered).not.toContain(TOKEN);
      expect(filtered).toContain(EMAIL_MASK);
      expect(filtered).toContain("[REDACTED]");

      resetLoggerForTesting();
      const boomHooks = createHooks();
      initializeLogger({ hooks: boomHooks, minLevel: "info", target: "stderr" });
      scrubCore(boomHooks);
      boomHooks.on(HOOKS.CONTENT_FILTER, () => { throw new Error("filter boom"); }, { priority: 100 });
      const dropped = captureStderr(() => {
        logger.info(`mail ${EMAIL} token ${TOKEN}`);
      });
      expect(dropped).not.toContain(EMAIL);
      expect(dropped).not.toContain(TOKEN);
      expect(dropped).toContain("content filter failed");

      // Recreate cleanly for the removal check.
      resetLoggerForTesting();
      const cleanHooks = createHooks();
      initializeLogger({ hooks: cleanHooks, minLevel: "info", target: "stderr" });
      const cleanCore = scrubCore(cleanHooks);
      const instance = createScrub(cleanCore);
      await instance.shutdown?.();
      const raw = captureStderr(() => {
        logger.info(`mail ${EMAIL} token ${TOKEN}`);
      });
      expect(raw).toContain(EMAIL);
      expect(raw).toContain(TOKEN);
    } finally {
      resetLoggerForTesting();
    }
  });
});
