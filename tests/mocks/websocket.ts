// Shared mock helpers for websocket server tests.

import { mock } from "bun:test";
import type { AgentLike } from "@core/session/index.ts";
import type { HookSystem } from "@core/hooks.ts";
import type { HotdogServerSocket } from "@extensions/websocket/socket.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { createCompletionService } from "@core/completion.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);


const mockHooks = {
  notifyHooks: () => {},
  runHookPipeline: async () => undefined,
  registerHook: () => {},
  unregisterHook: () => {},
} as unknown as HookSystem;

function makeMockAgent(overrides: Partial<AgentLike> = {}): AgentLike {
  return {
    sessionId: "test",
    model: "test-model",
    profileName: "default",
    hooks: mockHooks,
    getMessages: () => [],
    sink: null,
    toolWhitelist: null,
    profileBody: undefined,
    enqueueCallback: null,
    serialize: () => ({}),
    applyProfile: () => {},
    run: async () => undefined,
    clearContext: async () => {},
    cancel: () => {},
    resetCancel: () => {},
    executeCommand: async () => null,
    addMessage: () => {},
    ...overrides,
  };
}

export function createWsMockCore(): any {
  // Hook handlers registered via hooks.on(), keyed by hook name.
  const registeredHooks: Record<string, Array<(data: unknown) => unknown>> = {};
  const mockServices = new Map<string, unknown>();
  const resolved: Record<string, unknown> = {
    baseUrl: "http://localhost:8000",
    apiKey: "test-key",
    model: "test-model",
    chatTimeout: 30,
    maxRetries: 3,
    maxIterations: 100,
    contextLimit: 128000,
    hideTools: false,
    hideThinking: true,
    showTokenUse: true,
    profileName: "default",
    modelRegistry: { "test-model": {} },
    // Plane keys are schema-owned and required on a resolved bag; the mock
    // stands in for a resolved host, so it carries them like resolveAll does.
    toolExec: "inline",
    execFence: "probe",
    // Root uploadLimits (schema defaults as plain literals): the websocket
    // upload path enforces them regardless of which extensions load.
    uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 },
  };
  return {
    hooks: {
      notifyHooks: () => {},
      notifyHooksAsync: async () => {},
      on: (name: string, handler: (data: unknown) => unknown) => {
        (registeredHooks[name] ||= []).push(handler);
        return () => {
          const arr = registeredHooks[name] || [];
          const idx = arr.indexOf(handler);
          if (idx !== -1) arr.splice(idx, 1);
        };
      },
    },
    _registeredHooks: registeredHooks,
    config: {},
    completion: createCompletionService(),
    resolved,
    toolRegistry: {
      getAll: () => [],
      get: () => null,
      register: () => {},
    },
    // Extension-published services (the cron panel reads CRON_SERVICE).
    services: {
      register: (name: string, impl: unknown) => {
        mockServices.set(name, impl);
      },
      get: (name: string) => mockServices.get(name),
      has: (name: string) => mockServices.has(name),
    },
    _services: mockServices,
    extensions: {
      cleanup: async () => {},
    },
    createLlmClient: (overrides?: Record<string, unknown>) =>
      new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg,
        baseUrl: resolved.baseUrl as string,
        apiKey: resolved.apiKey as string,
        chatTimeoutSecs: 30,
        maxRetries: 3,
        ...overrides,
      }),
  };
}

export function createWsMockAgentFactory(): (config: { model?: string; sessionId?: string }) => Promise<AgentLike> {
  return async (config: { model?: string; sessionId?: string }) =>
    makeMockAgent({
      sessionId: config.sessionId || "test",
      model: config.model || "test-model",
    });
}

export function makeWsMockAgent(overrides?: Partial<AgentLike>): AgentLike {
  return makeMockAgent(overrides);
}

export function createWsMockWs(): HotdogServerSocket & { messages: string[] } {
  const messages: string[] = [];
  return {
    readyState: 1,
    send: (data: string) => { messages.push(data); },
    sendText: (data: string) => { messages.push(data); },
    sendBinary: () => {},
    close: mock((_code?: number, _reason?: string) => {}),
    terminate: mock(() => {}),
    ping: mock(() => true),
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    data: undefined,
    url: "",
    protocol: "",
    extensions: "",
    binaryType: "arraybuffer",
    messages,
  } as unknown as HotdogServerSocket & { messages: string[] };
}

// ── Message pollers over a mock socket's `messages` log ─────────────────────
// The server under test pushes frames asynchronously, so a pin that reads the
// log immediately races it. These replace fixed sleeps: deterministic on
// arrival, loud on timeout. Every one parses leniently (a frame mid-write is
// not yet JSON) and polls at 5ms.

/** A mock socket's message log, or anything shaped like it. */
export type WsMessageLog = { messages: string[] };

const parseAll = (ws: WsMessageLog): any[] =>
  ws.messages.map((m) => { try { return JSON.parse(m); } catch { return null; } }).filter(Boolean);

/** Poll until a message of the given type arrives. `after` limits the scan to
 *  messages sent after that index, which is how a pin waits for the NEXT
 *  frame of a type the socket has already sent. */
export async function waitForMessage(
  ws: WsMessageLog,
  type: string,
  opts: { timeoutMs?: number; after?: number } = {},
): Promise<any> {
  const { timeoutMs = 2000, after = 0 } = opts;
  const start = Date.now();
  for (;;) {
    const found = parseAll({ messages: ws.messages.slice(after) }).find((m) => m.type === type);
    if (found) return found;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${type} message`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Poll until a message matching the predicate arrives. `after` limits the
 *  scan to messages sent after that index; `what` names the wait in the
 *  timeout error. Both are re-read every tick, so a caller may pass a socket
 *  whose log is still growing (or one it truncates mid-wait). */
export async function waitForMessageOf(
  ws: WsMessageLog,
  pred: (m: any) => boolean,
  what = "matching message",
  opts: { timeoutMs?: number; after?: number } = {},
): Promise<any> {
  const { timeoutMs = 2000, after = 0 } = opts;
  const start = Date.now();
  for (;;) {
    const found = parseAll({ messages: ws.messages.slice(after) }).find((m) => pred(m));
    if (found) return found;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
