// Prefix-cache observability: the per-session triple (prompt / tools / markers
// djb2 hashes) logs exactly one info line per component that moved, and nothing
// for unchanged requests. Capture idiom mirrors tests/utils/json-lines.test.ts.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { LlmClient } from "@core/llm-client/client.ts";
import { Message } from "@core/context/message.ts";
import type { ModelConfig } from "@core/config/providers.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping } from "@extensions/role-mapping-default/index.ts";
import { HookSystem } from "@core/hooks.ts";
import { initializeLogger, resetLoggerForTesting, type LogEvent } from "@utils/logger.ts";

const roleReg = createRoleMappingRegistry();
roleReg.register(systemFirstRoleMapping);

let infoLines: string[] = [];

beforeAll(() => {
  resetLoggerForTesting();
  const hooks = new HookSystem();
  hooks.on("log", (data) => {
    const ev = data as LogEvent;
    if (ev.level === "info") infoLines.push(ev.message);
  });
  initializeLogger({ hooks, minLevel: "info", target: "none" });
});

beforeEach(() => {
  infoLines = [];
});

afterAll(() => {
  resetLoggerForTesting();
});

function client(sessionId: string): LlmClient {
  return new LlmClient({
    baseUrl: "http://x",
    sessionId,
    healthCheckTimeoutSecs: 5,
    streamIdleTimeoutSecs: 240,
    chatTimeoutSecs: 60,
    maxRetries: 3,
    roleMapping: "system-first",
    roleMappingRegistry: roleReg,
  });
}

function mc(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name: "prov/gpt-4", temperature: null, contextLimit: 128000, tags: [], ...overrides };
}

function msgs(system: string): Message[] {
  return [
    new Message({ role: "system", source: "system", content: system }),
    new Message({ role: "user", source: "user", content: "hi" }),
  ];
}

function tools(name: string) {
  return [{ type: "function", function: { name, description: "d", parameters: { type: "object" } } }];
}

function prefixLines(): string[] {
  return infoLines.filter((m) => m.includes("[prefix-cache]"));
}

describe("prefix-cache observability", () => {
  it("records the triple silently on first sight; an unchanged request logs nothing", () => {
    const c = client("pc-first");
    c.buildChatRequest(msgs("A"), mc(), tools("bash"), false);
    expect(prefixLines()).toEqual([]);
    c.buildChatRequest(msgs("A"), mc(), tools("bash"), false);
    expect(prefixLines()).toEqual([]);
  });

  it("a prompt change logs exactly one line naming prompt", () => {
    const c = client("pc-prompt");
    c.buildChatRequest(msgs("A"), mc(), tools("bash"), false);
    c.buildChatRequest(msgs("B"), mc(), tools("bash"), false);
    const lines = prefixLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("prompt");
    expect(lines[0]).toContain("pc-prompt");
  });

  it("a tools change logs exactly one line naming tools", () => {
    const c = client("pc-tools");
    c.buildChatRequest(msgs("A"), mc(), tools("bash"), false);
    c.buildChatRequest(msgs("A"), mc(), tools("grep"), false);
    const lines = prefixLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("tools");
  });

  it("a marker-set change logs exactly one line naming markers", () => {
    const c = client("pc-markers");
    c.buildChatRequest(msgs("A"), mc(), tools("bash"), false);
    c.buildChatRequest(msgs("A"), mc({ controlTokens: ["<ct>"] }), tools("bash"), false);
    const lines = prefixLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("markers");
  });
});