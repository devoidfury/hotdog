import { describe, it, expect, spyOn, beforeAll, afterAll } from "bun:test";
import readline from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import {
  AsyncInteractiveCliInput,
  isSystemCommand,
  SEND_TO_ASSISTANT_SUFFIX_RE,
  executeShellCommand,
  handleSlashCommand,
  parseCompletionContext,
  registerSlashCommandNameCompletion,
  registerCommandCompletions,
  registerShellCompletion,
  registerChannelCommandCompletion,
  applyCommandReplacements,
  buildReadlineCompleter,
  buildOnQuitHandler,
  resumeUnansweredQuestions,
} from "@extensions/ui-interactive-cli/index.ts";
import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { createCompletionService } from "@core/completion.ts";
import { LlmClient } from "@core/llm-client/client.ts";
import { runInteractiveSession } from "@extensions/ui-interactive-cli/index.ts";
import { runWithSuppressedStdout } from "../test-helpers.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

const testRoleReg = createRoleMappingRegistry();
testRoleReg.register(systemFirstRoleMapping);
testRoleReg.register(developerRoleMapping);

// The runInteractiveSession rigs in this file drive the real mount gate (no
// options.bridge injection), and the mount gate opens on any host with a TTY
// pair and a non-dumb TERM: a direct `bun run coverage` in a terminal would
// mount the real split renderer (raw mode, bracketed paste, signal handlers)
// on the shared process and bleed into every later file in the single-process
// run. Pin stdio to the piped shape the CI runners always have, so the gate
// declines and no test can take over the terminal. Same defineProperty
// pattern as session-review-cli.test.ts.
const origStdinIsTTY = process.stdin.isTTY;
const origStdoutIsTTY = process.stdout.isTTY;
beforeAll(() => {
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
});
afterAll(() => {
  Object.defineProperty(process.stdin, "isTTY", { value: origStdinIsTTY, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: origStdoutIsTTY, configurable: true });
});



// ── SEND_TO_ASSISTANT_SUFFIX_RE ────────────────────────────────────────────

describe("SEND_TO_ASSISTANT_SUFFIX_RE", () => {
  const shouldMatch = [
    "ls -la |@",
    "ls -la | @",
    "ls -la |   @",
    "ls -la|\t@",
    "ls -la | @ ",
    "ls -la | @  ",
    "ls -la |@   ",
    "ls -la |   @   ",
    "ls -la|\t@\t",
    "git diff |@",
    "git diff | @",
    "echo hello | @",
    "|@",
    "| @",
    "ls -la ||@",
    // With notes (space required after @)
    "ls -la | @ show me the permissions",
    "ls -la |@ foo",
    "git diff | @ what changed?",
    "echo hello | @   multiple spaces",
  ];

  const shouldNotMatch = [
    "ls -la",
    "ls -la |",
    "ls -la | something",
    "ls -la | foo",
    "ls -la | bar@",
    "ls -la | @@ ",
    "ls -la | @note",
    "ls -la @",
    "ls -la ||",
    "",
    "   ",
    "|",
    "@",
  ];

  for (const cmd of shouldMatch) {
    it(`matches "${cmd}"`, () => {
      expect(SEND_TO_ASSISTANT_SUFFIX_RE.test(cmd)).toBe(true);
    });
  }

  for (const cmd of shouldNotMatch) {
    it(`does not match "${cmd}"`, () => {
      expect(SEND_TO_ASSISTANT_SUFFIX_RE.test(cmd)).toBe(false);
    });
  }

  // Note extraction tests
  describe("note extraction", () => {
    it("extracts note when present", () => {
      const match = "ls -la | @ show me the permissions".match(
        SEND_TO_ASSISTANT_SUFFIX_RE,
      );
      expect(match).not.toBeNull();
      expect((match![1] || "").trim()).toBe("show me the permissions");
    });

    it("returns empty note when no note provided", () => {
      const match = "ls -la | @".match(SEND_TO_ASSISTANT_SUFFIX_RE);
      expect(match).not.toBeNull();
      expect((match![1] || "").trim()).toBe("");
    });

    it("returns empty note for trailing whitespace only", () => {
      const match = "ls -la | @   ".match(SEND_TO_ASSISTANT_SUFFIX_RE);
      expect(match).not.toBeNull();
      expect((match![1] || "").trim()).toBe("");
    });

    it("extracts note with multiple spaces after @", () => {
      const match = "echo hello | @   what is this".match(
        SEND_TO_ASSISTANT_SUFFIX_RE,
      );
      expect(match).not.toBeNull();
      expect((match![1] || "").trim()).toBe("what is this");
    });

    it("strips suffix to get command", () => {
      const cmd = "ls -la | @ show me".replace(
        SEND_TO_ASSISTANT_SUFFIX_RE,
        "",
      );
      expect(cmd.trim()).toBe("ls -la");
    });
  });
});

// ── parseCompletionContext ─────────────────────────────────────────────────

describe("parseCompletionContext", () => {
  it("returns undefined command for non-slash input", () => {
    const mockAgent = {} as never;
    const ctx = parseCompletionContext("hello world", 11, mockAgent);
    expect(ctx.command).toBeUndefined();
    expect(ctx.commandArg).toBeUndefined();
  });

  it("parses slash command name (no space)", () => {
    const mockAgent = {} as never;
    const ctx = parseCompletionContext("/model", 6, mockAgent);
    expect(ctx.command).toBe("model");
    expect(ctx.commandArg).toBe("");
  });

  it("parses slash command with argument", () => {
    const mockAgent = {} as never;
    const ctx = parseCompletionContext("/model gpt-4", 12, mockAgent);
    expect(ctx.command).toBe("model");
    expect(ctx.commandArg).toBe("gpt-4");
  });

  it("handles colon syntax in command (e.g., /prompt:name)", () => {
    const mockAgent = {} as never;
    const ctx = parseCompletionContext("/prompt:deploy", 14, mockAgent);
    expect(ctx.command).toBe("prompt:deploy");
    expect(ctx.commandArg).toBe("");
  });

  it("handles just slash", () => {
    const mockAgent = {} as never;
    const ctx = parseCompletionContext("/", 1, mockAgent);
    expect(ctx.command).toBe("");
    expect(ctx.commandArg).toBe("");
  });
});

// ── applyCommandReplacements ───────────────────────────────────────────────

describe("applyCommandReplacements", () => {
  it("adds --color=always to bare ls", () => {
    expect(applyCommandReplacements("ls")).toBe("ls --color=always");
  });

  it("adds --color=always to ls with args", () => {
    expect(applyCommandReplacements("ls -la")).toBe("ls --color=always -la");
  });

  it("does not add --color when already specified", () => {
    expect(applyCommandReplacements("ls --color=never")).toBe("ls --color=never");
    expect(applyCommandReplacements("ls --color=always")).toBe("ls --color=always");
    expect(applyCommandReplacements("ls --color")).toBe("ls --color");
  });

  it("does not modify non-ls commands", () => {
    expect(applyCommandReplacements("lsyncd")).toBe("lsyncd");
    expect(applyCommandReplacements("echo hello")).toBe("echo hello");
  });
});

// ── registerSlashCommandNameCompletion ─────────────────────────────────────

describe("registerSlashCommandNameCompletion", () => {
  it("registers slash command name completion provider", () => {
    const registeredProviders: string[] = [];
    const mockCompletionService = {
      register: (_matcher: unknown, _provider: unknown, name: string) => {
        registeredProviders.push(name);
      },
    } as never;

    registerSlashCommandNameCompletion(mockCompletionService);

    expect(registeredProviders).toContain("core:slash-commands");
  });

  it("matcher and handler complete command names only before the first space", () => {
    let matcher: ((ctx: { line: string; cursorPos: number; agent: unknown }) => boolean) | null = null;
    let handler: ((ctx: { line: string; cursorPos: number; agent: unknown }) => { value: string }[]) | null = null;
    const mockCompletionService = {
      register: (m: unknown, h: unknown, _name: string) => {
        matcher = m as never;
        handler = h as never;
      },
    } as never;

    registerSlashCommandNameCompletion(mockCompletionService);
    expect(matcher).not.toBeNull();
    expect(handler).not.toBeNull();

    const agent = { commandRegistry: { names: () => ["help", "model", "tokens"], get: () => ({}) } };

    // Matcher: only while typing the command name itself.
    expect(matcher!({ line: "/he", cursorPos: 3, agent })).toBe(true);
    expect(matcher!({ line: "/", cursorPos: 1, agent })).toBe(true);
    expect(matcher!({ line: "/model ", cursorPos: 7, agent })).toBe(false);
    expect(matcher!({ line: "help", cursorPos: 4, agent })).toBe(false);

    // Handler: filters registered command names by prefix.
    expect(handler!({ line: "/he", cursorPos: 3, agent })).toEqual([{ value: "/help" }]);
    expect(handler!({ line: "/m", cursorPos: 2, agent })).toEqual([{ value: "/model" }]);
    expect(handler!({ line: "/", cursorPos: 1, agent })).toEqual([
      { value: "/help" },
      { value: "/model" },
      { value: "/tokens" },
    ]);
    expect(handler!({ line: "/zz", cursorPos: 3, agent })).toEqual([]);
  });
});

// ── registerChannelCommandCompletion ───────────────────────────────────────

describe("registerChannelCommandCompletion", () => {
  function capture() {
    const captured: {
      name: string;
      matcher: (ctx: { line: string; cursorPos: number }) => boolean;
      handler: (ctx: { line: string; cursorPos: number }) => { value: string }[];
    }[] = [];
    const service = {
      register: (m: unknown, h: unknown, name: string) => {
        captured.push({ name, matcher: m as never, handler: h as never });
      },
    } as never;
    registerChannelCommandCompletion(service);
    return captured[0]!;
  }

  it("registers a provider for channel command names", () => {
    expect(capture().name).toBe("ui-interactive-cli:channel-commands");
  });

  it("matches only the command word span, same rule as name completion", () => {
    const p = capture();
    expect(p.matcher({ line: "/se", cursorPos: 3 })).toBe(true);
    expect(p.matcher({ line: "/", cursorPos: 1 })).toBe(true);
    expect(p.matcher({ line: "/attach abc", cursorPos: 11 })).toBe(false);
    expect(p.matcher({ line: "sessions", cursorPos: 8 })).toBe(false);
  });

  it("completes channel commands by prefix; arg-taking ones carry a trailing space", () => {
    const h = capture().handler;
    expect(h({ line: "/ses", cursorPos: 4 })).toEqual([{ value: "/sessions" }]);
    expect(h({ line: "/attach", cursorPos: 7 })).toEqual([{ value: "/attach " }]);
    expect(h({ line: "/s", cursorPos: 2 })).toEqual([
      { value: "/sessions" },
      { value: "/switch " },
    ]);
    expect(h({ line: "/zz", cursorPos: 3 })).toEqual([]);
    expect(h({ line: "/", cursorPos: 1 }).map((o) => o.value)).toEqual([
      "/quit",
      "/help",
      "/sessions",
      "/attach ",
      "/detach ",
      "/switch ",
    ]);
  });

  it("merges with agent-registry names without duplicates", async () => {
    const service = createCompletionService();
    registerSlashCommandNameCompletion(service);
    registerChannelCommandCompletion(service);
    const agent = { commandRegistry: { names: () => ["help", "model"], get: () => ({}) } } as never;
    const options = await service.request(parseCompletionContext("/", 1, agent), 50);
    const values = options.map((o) => o.value);
    expect(values).toContain("/model");
    expect(values).toContain("/sessions");
    expect(values.filter((v) => v.trimEnd() === "/help").length).toBe(1);
  });
});

// ── registerCommandCompletions ─────────────────────────────────────────────

describe("registerCommandCompletions", () => {
  it("registers completions from command definitions", () => {
    const registeredProviders: Array<{ name: string; matcher: (ctx: unknown) => boolean }> = [];
    const mockCompletionService = {
      register: (matcher: (ctx: unknown) => boolean, _provider: unknown, name: string) => {
        registeredProviders.push({ name, matcher });
      },
    } as never;

    const mockRegistry = {
      all: () => new Map([
        ["model", { completion: () => [] }],
        ["skill", { completion: () => [] }],
        ["compact", {}], // no completion
      ]),
    };

    registerCommandCompletions(mockCompletionService, mockRegistry as never, "test-ext");

    expect(registeredProviders).toHaveLength(2);
    expect(registeredProviders.map((p) => p.name)).toContain("test-ext:model");
    expect(registeredProviders.map((p) => p.name)).toContain("test-ext:skill");
    expect(registeredProviders.map((p) => p.name)).not.toContain("test-ext:compact");
  });

  it("matcher matches exact command name", () => {
    const registeredProviders: Array<{ name: string; matcher: (ctx: unknown) => boolean }> = [];
    const mockCompletionService = {
      register: (matcher: (ctx: unknown) => boolean, _provider: unknown, name: string) => {
        registeredProviders.push({ name, matcher });
      },
    } as never;

    const mockRegistry = {
      all: () => new Map([["model", { completion: () => [] }]]),
    };

    registerCommandCompletions(mockCompletionService, mockRegistry as never, "test-ext");
    const matcher = registeredProviders[0]!.matcher;

    expect(matcher({ command: "model", commandArg: "" })).toBe(true);
    expect(matcher({ command: "other", commandArg: "" })).toBe(false);
    expect(matcher({ command: undefined, commandArg: "" })).toBe(false);
  });

  it("matcher matches colon-prefixed command variants", () => {
    const registeredProviders: Array<{ name: string; matcher: (ctx: unknown) => boolean }> = [];
    const mockCompletionService = {
      register: (matcher: (ctx: unknown) => boolean, _provider: unknown, name: string) => {
        registeredProviders.push({ name, matcher });
      },
    } as never;

    const mockRegistry = {
      all: () => new Map([["example", { completion: () => [] }]]),
    };

    registerCommandCompletions(mockCompletionService, mockRegistry as never, "test-ext");
    const matcher = registeredProviders[0]!.matcher;

    expect(matcher({ command: "example", commandArg: "" })).toBe(true);
    expect(matcher({ command: "example:sub", commandArg: "" })).toBe(true);
    expect(matcher({ command: "other", commandArg: "" })).toBe(false);
  });
});

// ── registerShellCompletion ────────────────────────────────────────────────

describe("registerShellCompletion", () => {
  it("does not register when shellModeEnabled is false", () => {
    const registeredProviders: string[] = [];
    const mockCompletionService = {
      register: (_matcher: unknown, _provider: unknown, name: string) => {
        registeredProviders.push(name);
      },
    } as never;

    registerShellCompletion(mockCompletionService, false);
    expect(registeredProviders).toHaveLength(0);
  });

  it("registers shell completion provider when enabled", () => {
    const registeredProviders: string[] = [];
    const mockCompletionService = {
      register: (_matcher: unknown, _provider: unknown, name: string) => {
        registeredProviders.push(name);
      },
    } as never;

    registerShellCompletion(mockCompletionService, true);
    expect(registeredProviders).toContain("ui-interactive-cli:shell");
  });

  function captureShellProvider() {
    let matcher: ((ctx: { line: string; cursorPos: number; agent: unknown }) => boolean) | null = null;
    let handler: ((ctx: { line: string; cursorPos: number; agent: unknown }) => Promise<{ value: string }[]>) | null = null;
    const mockCompletionService = {
      register: (m: unknown, h: unknown, _name: string) => {
        matcher = m as never;
        handler = h as never;
      },
    } as never;
    registerShellCompletion(mockCompletionService, true);
    return { matcher: matcher!, handler: handler! };
  }

  it("shell completion handler runs bash and returns file matches", async () => {
    const { matcher, handler } = captureShellProvider();
    const agent = {};

    // Matcher: active for plain text, inactive for slash commands.
    expect(matcher({ line: "ls ", cursorPos: 3, agent })).toBe(true);
    expect(matcher({ line: "/model", cursorPos: 6, agent })).toBe(false);

    // "ls " (trailing space) completes files in the current directory.
    const results = await handler({ line: "ls ", cursorPos: 3, agent });
    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => typeof r.value === "string")).toBe(true);
  });

  it("shell completion handler returns [] when nothing matches", async () => {
    const { handler } = captureShellProvider();
    const results = await handler({
      line: "no_such_hotdog_command_xyz",
      cursorPos: "no_such_hotdog_command_xyz".length,
      agent: {},
    });
    expect(results).toEqual([]);
  });

  it("shell completion handler returns [] for empty or too-short lines", async () => {
    const { handler } = captureShellProvider();
    expect(await handler({ line: "", cursorPos: 0, agent: {} })).toEqual([]);
    expect(await handler({ line: "l", cursorPos: 1, agent: {} })).toEqual([]);
  });
});

// ── isSystemCommand ────────────────────────────────────────────────────────

describe("isSystemCommand", () => {
  it("returns true for existing system command", async () => {
    expect(await isSystemCommand("echo")).toBe(true);
  });

  it("returns false for non-existent command", async () => {
    expect(await isSystemCommand("nonexistent_cmd_xyz_12345")).toBe(false);
  });

  it("returns false when PATH contains no match", async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "/completely/nonexistent";
    try {
      expect(await isSystemCommand("anycommand")).toBe(false);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

// ── executeShellCommand ────────────────────────────────────────────────────

describe("executeShellCommand", () => {

  it("runs command without capture returns empty content", async () => {
    const result = await runWithSuppressedStdout(() => executeShellCommand("true"));
    expect(result.content).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("runs command with capture returns output", async () => {
    const result = await runWithSuppressedStdout(() =>
      executeShellCommand("echo 'test output'", { captureOutput: true })
    );
    expect(result.content).toContain("test output");
    expect(result.exitCode).toBe(0);
  });

  it("captures stderr into the transcript too (|@ sends diagnostics to the model)", async () => {
    const result = await runWithSuppressedStdout(() =>
      executeShellCommand("echo out-line; echo err-line >&2", { captureOutput: true })
    );
    expect(result.content).toContain("out-line");
    expect(result.content).toContain("err-line");
    expect(result.exitCode).toBe(0);
  });

  it("returns non-zero exit code for failing command", async () => {
    const result = await runWithSuppressedStdout(() => executeShellCommand("exit 42"));
    expect(result.exitCode).toBe(42);
  });

  it("returns error when spawn fails (non-capture mode)", async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "/nonexistent/path";
    try {
      const result = await runWithSuppressedStdout(() => executeShellCommand("echo hello"));
      expect(result.error).toContain("Error:");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("returns error when spawn fails (capture mode)", async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "/nonexistent/path";
    try {
      const result = await runWithSuppressedStdout(() =>
        executeShellCommand("echo hello", { captureOutput: true })
      );
      expect(result.error).toContain("Error:");
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

// AsyncInteractiveCliInput, handleSlashCommand and subcommand registration are
// covered in interactive-cli-input.test.ts and interactive-cli-extended.test.ts.

// ── buildReadlineCompleter ─────────────────────────────────────────────────

type Completer = (line: string, cb: (err: Error | null, result: [string[], string]) => void) => void;

/** Invoke the completer and resolve with the (async) callback result. */
function invokeCompleter(completer: Completer, line: string): Promise<[string[], string]> {
  return new Promise((resolve) => {
    completer(line, (err, result) => {
      expect(err).toBeNull();
      resolve(result);
    });
  });
}

describe("buildReadlineCompleter", () => {
  const mockAgent = { commandRegistry: { names: () => ["help"] }, modelRegistry: {} };
  const mockCore = { completion: { request: async () => [] } };

  it("handles no agent available", async () => {
    const mockSessionManager = { getAgent: () => null } as never;
    const completer = buildReadlineCompleter(mockSessionManager, mockCore as never);

    await expect(invokeCompleter(completer, "test-line")).resolves.toEqual([[], "test-line"]);
  });

  it("handles slash command name completion", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const coreWithResults = { completion: { request: async () => [{ value: "/help" }] } };
    const completer = buildReadlineCompleter(mockSessionManager, coreWithResults as never);

    const [matches, prefix] = await invokeCompleter(completer, "/hel");
    expect(prefix).toBe("/hel");
    expect(matches).toEqual(["/help"]);
  });

  it("handles command argument prefix after a space", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const completer = buildReadlineCompleter(mockSessionManager, mockCore as never);

    const [, prefix] = await invokeCompleter(completer, "/model prov/a");
    expect(prefix).toBe("prov/a");
  });

  it("uses only the last word as prefix for mid-string slash-command attachments", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const coreWithResults = { completion: { request: async () => [{ value: "@package.json" }] } };
    const completer = buildReadlineCompleter(mockSessionManager, coreWithResults as never);

    const line = "/loop I want you to review this software, including @pac";
    const [matches, prefix] = await invokeCompleter(completer, line);
    expect(prefix).toBe("@pac");
    expect(matches).toEqual(["@package.json"]);
  });

  it("uses only the last word as prefix for non-slash input", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const coreWithResults = { completion: { request: async () => [{ value: "@readme.md" }] } };
    const completer = buildReadlineCompleter(mockSessionManager, coreWithResults as never);

    const [matches, prefix] = await invokeCompleter(completer, "see the docs in @read");
    expect(prefix).toBe("@read");
    expect(matches).toEqual(["@readme.md"]);
  });

  it("handles colon syntax prefix", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const completer = buildReadlineCompleter(mockSessionManager, mockCore as never);

    const [, prefix] = await invokeCompleter(completer, "/prompt:dep");
    expect(prefix).toBe("dep");
  });

  it("handles plain-text shell-mode prefix (last word)", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const completer = buildReadlineCompleter(mockSessionManager, mockCore as never);

    const [, prefix] = await invokeCompleter(completer, "ls fil");
    expect(prefix).toBe("fil");
  });

  it("handles completion request error gracefully", async () => {
    const mockSessionManager = { getAgent: () => mockAgent } as never;
    const failingCore = { completion: { request: async () => { throw new Error("fail"); } } };
    const completer = buildReadlineCompleter(mockSessionManager, failingCore as never);

    await expect(invokeCompleter(completer, "/test")).resolves.toEqual([[], "/test"]);
  });
});

// ── buildOnQuitHandler ─────────────────────────────────────────────────────

describe("buildOnQuitHandler", () => {
  /** Run a quit handler with console.log captured and process.exit stubbed. */
  function runQuitHandler(sessionId: string | null): { logCalls: string[]; exitCalled: boolean; tmStopped: boolean } {
    const logCalls: string[] = [];
    const restoreLog = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logCalls.push(args.map(String).join(" "));
    });
    const originalExit = process.exit;
    let exitCalled = false;
    process.exit = (() => { exitCalled = true; }) as never;
    let tmStopped = false;

    try {
      const handler = buildOnQuitHandler(
        { sessionId: () => sessionId, getTaskManager: () => ({ stop: () => { tmStopped = true; } }) } as never,
        { cleanup: () => {} } as never,
      );
      handler();
    } finally {
      restoreLog.mockRestore();
      process.exit = originalExit;
    }

    return { logCalls, exitCalled, tmStopped };
  }

  it("logs goodbye and session ID", () => {
    const { logCalls, exitCalled, tmStopped } = runQuitHandler("test-session-123");
    expect(logCalls.some((c) => c.includes("Goodbye"))).toBe(true);
    expect(logCalls.some((c) => c.includes("test-session-123"))).toBe(true);
    expect(exitCalled).toBe(true);
    // The quit path must release the TaskManager's provider-health sweep timer.
    expect(tmStopped).toBe(true);
  });

  it("includes how to resume the session (--session-id is the documented resume flag)", () => {
    const { logCalls } = runQuitHandler("resume-me-42");
    expect(logCalls.some((c) => c.includes("--session-id resume-me-42"))).toBe(true);
  });

  it("prints and exits exactly once when invoked twice (slash-quit + rl close race)", () => {
    const logCalls: string[] = [];
    const restoreLog = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logCalls.push(args.map(String).join(" "));
    });
    const originalExit = process.exit;
    let exitCount = 0;
    process.exit = (() => { exitCount += 1; }) as never;
    try {
      const handler = buildOnQuitHandler(
        { sessionId: () => "dup-session", getTaskManager: () => ({ stop: () => {} }) } as never,
        { cleanup: () => {} } as never,
      );
      handler();
      handler();
    } finally {
      restoreLog.mockRestore();
      process.exit = originalExit;
    }
    expect(logCalls.filter((c) => c.includes("Goodbye")).length).toBe(1);
    expect(logCalls.filter((c) => c.includes("dup-session")).length).toBe(1);
    expect(exitCount).toBe(1);
  });

  it("handles null session ID gracefully", () => {
    const { logCalls, exitCalled } = runQuitHandler(null);
    expect(logCalls.some((c) => c.includes("Goodbye"))).toBe(true);
    expect(logCalls.some((c) => c.includes("Session:"))).toBe(false);
    expect(exitCalled).toBe(true);
  });
});

// ── runInteractiveSession integration tests ────────────────────────────────
// NOTE: "throws when resolved config is missing" is covered in
// interactive-cli-session.test.ts. The completer's prefix behavior (slash,
// colon, shell mode) is covered by the buildReadlineCompleter unit tests above;
// the integration tests below only verify that runInteractiveSession wires the
// completer and handlers into readline.

const createMockSessionManager = (
  agent: Record<string, unknown> | null,
  shouldBusResolve = false,
) => ({
  getAgent: () => agent,
  sessionId: () => "test-session",
  getBus: () => ({
    run: async () => {
      if (shouldBusResolve) return;
      return new Promise(() => {});
    },
  }),
  getTaskManager: () => null,
  executeCommand: async () => undefined,
  onSessionEvents: (_sessionId: string, _handler: unknown) => () => {},
  interrupt: () => {},
});

function createMockCore(overrides: Record<string, unknown> = {}): never {
  const { resolved, config, ...rest } = overrides;
  return {
    resolved: {
      model: "test-model",
      theme: "dark",
      apiKey: "test-key",
      baseUrl: "http://test",
      stream: true,
      chatTimeout: 60,
      maxRetries: 3,
      maxIterations: 100,
      contextLimit: 128000,
      profileName: "test",
      hideTools: false,
      hideThinking: false,
      showTokenUse: false,
      profileBody: undefined,
      taskProfile: "task-default",
      modelRegistry: {},
      toolExec: "inline",
      execFence: "probe",
      ...(resolved as Record<string, unknown> ?? {}),
    },
    config: {
      providers: [],
      // mirrors the extension schema defaults the real config layer always merges in
      uiInteractiveCli: { shellMode: false, pasteMarkerMinChars: 80 },
      ...(config as Record<string, unknown> ?? {}),
    },
    hooks: {
      on: () => {},
      notifyHooks: () => {},
    },
    toolRegistry: {
      names: () => [],
      get: () => undefined,
      getAll: () => [],
      isEmpty: () => true,
    },
    extensions: {
      get: () => undefined,
      getAll: () => [],
      cleanup: () => {},
    },
    completion: {
      register: () => {},
      request: async () => [],
    },
    createLlmClient: (o?: Record<string, unknown>) =>
      new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, roleMapping: "system-first", roleMappingRegistry: testRoleReg, baseUrl: "http://test", apiKey: "test-key",
        chatTimeoutSecs: 60, maxRetries: 3, ...o }),
    ...rest,
  } as never;
}

const createMockRl = () =>
  ({
    on: () => {},
    removeListener: () => {},
    question: () => {},
    prompt: () => {},
    pause: () => {},
    resume: () => {},
    setPrompt: () => {},
    close: () => {},
  }) as unknown as readline.Interface;

/** Run `fn` with SessionManager.create stubbed; always restores the original. */
async function withMockSessionManager(
  createFn: (opts?: Record<string, unknown>) => Promise<unknown>,
  fn: () => Promise<void>,
): Promise<void> {
  const { SessionManager: SM } = await import("@core/session/index.ts");
  const original = SM.create;
  (SM as unknown as { create: unknown }).create = createFn;
  try {
    await fn();
  } finally {
    (SM as unknown as { create: unknown }).create = original;
  }
}

describe("runInteractiveSession integration", () => {
  it("wires the completer into readline options", async () => {
    let capturedCompleter: Completer | null = null;
    let resolveRlCreated: () => void;
    const rlCreated = new Promise<void>((resolve) => { resolveRlCreated = resolve; });

    await withMockSessionManager(
      async () => createMockSessionManager(null),
      async () => {
        runInteractiveSession({}, createMockCore(), {
          createReadline: (opts: Record<string, unknown>) => {
            capturedCompleter = opts.completer as Completer;
            resolveRlCreated();
            return createMockRl();
          },
          onClose: () => {},
          onSIGINT: () => {},
          setupInput: () => {},
        });
        await rlCreated;
      },
    );

    expect(capturedCompleter).not.toBeNull();
    // No agent: the wired completer degrades to empty completions.
    await expect(invokeCompleter(capturedCompleter!, "test-line")).resolves.toEqual([[], "test-line"]);
  });

  const mockAgent = { commandRegistry: { names: () => ["test"] }, modelRegistry: {} };

  /** Readline mock that records handlers per event. */
  function captureRl() {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const rl = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        (handlers[event] ||= []).push(handler);
        return rl;
      },
      removeListener: () => rl,
      question: () => rl,
      prompt: () => rl,
      pause: () => rl,
      resume: () => rl,
      setPrompt: () => rl,
      close: () => {},
      line: "",
      cursor: 0,
    } as unknown as readline.Interface;
    return { rl, get: (event: string) => handlers[event] ?? [] };
  }

  it("uses custom onSIGINT handler when provided", async () => {
    let customSigintCalled = false;
    const { rl, get } = captureRl();

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        await runInteractiveSession({}, createMockCore(), {
          createReadline: () => rl,
          onClose: () => {},
          onSIGINT: () => { customSigintCalled = true; },
          setupInput: () => {},
        });
      },
    );

    const [sigint] = get("SIGINT");
    expect(get("SIGINT")).toHaveLength(1);
    sigint!();
    expect(customSigintCalled).toBe(true);
  });

  it("prints the session id when readline closes (Ctrl+D / EOF exit path)", async () => {
    const { rl, get } = captureRl();
    const logCalls: string[] = [];
    let exitCalled = false;
    const originalExit = process.exit;

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        await runInteractiveSession({}, createMockCore(), {
          createReadline: () => rl,
          setupInput: () => {},
        });

        const restoreLog = spyOn(console, "log").mockImplementation((msg: string) => {
          logCalls.push(msg);
        });
        process.exit = (() => { exitCalled = true; }) as never;
        try {
          for (const handler of get("close")) handler();
        } finally {
          restoreLog.mockRestore();
          process.exit = originalExit;
        }
      },
    );

    expect(logCalls.some((c) => c.includes("Session: test-session"))).toBe(true);
    expect(logCalls.some((c) => c.includes("--session-id test-session"))).toBe(true);
    expect(exitCalled).toBe(true);
  });

  it("uses default SIGINT handler when not provided", async () => {
    const { rl, get } = captureRl();
    const consoleLogCalls: string[] = [];

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        const restoreLog = spyOn(console, "log").mockImplementation((msg: string) => {
          consoleLogCalls.push(msg);
        });
        try {
          await runInteractiveSession({}, createMockCore(), {
            createReadline: () => rl,
            onClose: () => {},
            setupInput: () => {},
          });

          // Invoke while the console spy is still active.
          expect(get("SIGINT")).toHaveLength(1);
          get("SIGINT")[0]!();
          expect(consoleLogCalls.some((c) => c.includes("Interrupted"))).toBe(true);
        } finally {
          restoreLog.mockRestore();
        }
      },
    );
  });

  it("uses custom setupInput when provided", async () => {
    let customSetupCalled = false;

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        await runInteractiveSession({}, createMockCore(), {
          createReadline: () => createMockRl(),
          onClose: () => {},
          onSIGINT: () => {},
          setupInput: () => { customSetupCalled = true; },
        });
      },
    );

    expect(customSetupCalled).toBe(true);
  });

  it("passes the resolved maxIterations through to taskConfig without a backup default", async () => {
    // Regression: taskConfig used `resolved.maxIterations || 100`, so a
    // falsy resolved value silently became a stale 100-iteration budget
    // instead of surfacing the config resolution failure. The resolved
    // value (schema default 1000) must pass through unchanged.
    let taskConfig: Record<string, unknown> | null = null;

    await withMockSessionManager(
      async (opts?: Record<string, unknown>) => {
        taskConfig = (opts?.taskConfig as Record<string, unknown> | undefined) ?? null;
        return createMockSessionManager(mockAgent, true);
      },
      async () => {
        await runInteractiveSession(
          {},
          createMockCore({ resolved: { maxIterations: 1000 } }),
          {
            createReadline: () => createMockRl(),
            onClose: () => {},
            onSIGINT: () => {},
            setupInput: () => {},
          },
        );
      },
    );

    expect(taskConfig).not.toBeNull();
    expect(taskConfig!.maxIterations).toBe(1000);
  });

  it("shell mode line handler executes system command", async () => {
    const { rl, get } = captureRl();

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        await runInteractiveSession(
          {},
          createMockCore({ config: { uiInteractiveCli: { shellMode: true, pasteMarkerMinChars: 80 } } }),
          {
            createReadline: () => rl,
            onClose: () => {},
            onSIGINT: () => {},
            setupInput: () => {},
          },
        );
      },
    );

    const lineHandlers = get("line") as Array<(line: string) => Promise<void>>;
    expect(lineHandlers.length).toBeGreaterThan(0);
    // "grep x /dev/null" is a real system command that exits 1 silently; the
    // child spawns with stdio:inherit, so an echoing command would print to
    // the test fd directly and no stream patch could catch it.
    await runWithSuppressedStdout(() => lineHandlers[0]!("grep x /dev/null"));
  });
});

describe("runInteractiveSession defaults", () => {
  const mockAgent = { commandRegistry: { names: () => ["test"] }, modelRegistry: {} };

  it("falls back to default setupInput when not provided", async () => {
    let rlCreated = false;

    await withMockSessionManager(
      async () => createMockSessionManager(mockAgent, true),
      async () => {
        await runInteractiveSession({}, createMockCore(), {
          createReadline: () => { rlCreated = true; return createMockRl(); },
          onClose: () => {},
          onSIGINT: () => {},
          // No setupInput - the default (AsyncInteractiveCliInput) must run.
        });
      },
    );

    // Session completed and readline was set up, so the default input
    // construction did not throw.
    expect(rlCreated).toBe(true);
  });

  it("wires command argument completions fired during initial SessionManager.create", async () => {
    // Regression: buildInteractiveAgent fires COMMANDS_REGISTER inside
    // SessionManager.create, so the completion listener must be registered
    // before create. Otherwise initial-agent argument completions
    // (e.g. /reasoning <levels>) are never wired up.
    const { createCompletionService } = await import("@core/completion.ts");
    const { HookSystem } = await import("@core/hooks.ts");

    const completion = createCompletionService();
    const hooks = new HookSystem();

    const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "unset"];
    const commandRegistry = {
      all: () =>
        new Map([
          [
            "reasoning",
            {
              completion: (ctx: { commandArg?: string }) =>
                levels
                  .filter((l) => l.startsWith((ctx.commandArg ?? "").toLowerCase()))
                  .map((l) => ({ value: l })),
            },
          ],
        ]),
      names: () => ["reasoning"],
    };
    const reasoningAgent = { commandRegistry, modelRegistry: {} };

    await withMockSessionManager(
      async () => {
        // Mimics buildInteractiveAgent: the hook fires during create.
        hooks.notifyHooks(HOOKS.COMMANDS_REGISTER, {
          registry: commandRegistry as never,
          agent: reasoningAgent as never,
        });
        return createMockSessionManager(reasoningAgent, true);
      },
      async () => {
        await runInteractiveSession(
          {},
          createMockCore({ hooks, completion }),
          {
            createReadline: () => createMockRl(),
            onClose: () => {},
            onSIGINT: () => {},
            setupInput: () => {},
          },
        );
      },
    );

    // Tab after "/reasoning " should offer all levels.
    const line = "/reasoning ";
    const ctx = parseCompletionContext(line, line.length, reasoningAgent as never);
    const options = await completion.request(ctx, 200);
    expect(options.map((o) => o.value).sort()).toEqual([...levels].sort());

    // Tab after a partial level should filter.
    const partial = "/reasoning med";
    const ctx2 = parseCompletionContext(partial, partial.length, reasoningAgent as never);
    const options2 = await completion.request(ctx2, 200);
    expect(options2.map((o) => o.value)).toEqual(["medium"]);
  });
});

// ── buildInteractiveAgent ──────────────────────────────────────────────────

describe("buildInteractiveAgent", () => {
  const defaultResolved = {
    model: "test-model",
    maxIterations: 50,
    contextLimit: 128000,
    profileName: "test-profile",
    hideTools: true,
    hideThinking: false,
    showTokenUse: true,
    modelRegistry: {},
    maxToolCallsPerIteration: 10,
    maxRetries: 5,
    toolRetryDelay: 1,
    toolExec: "inline",
    execFence: "probe",
  };

  async function buildAgent(
    agentConfig: Record<string, unknown> = {},
    core: Record<string, unknown> = {},
    cli: Record<string, unknown> = {},
  ) {
    const { buildInteractiveAgent } = await import(
      "../../src/extensions/ui-interactive-cli/index.ts"
    );
    return buildInteractiveAgent(
      agentConfig as never,
      {
        hooks: { on: () => {}, notifyHooks: () => {} },
        toolRegistry: {
          names: () => [],
          get: () => undefined,
          getAll: () => [],
          isEmpty: () => true,
          // The real Agent's model setter clears cached tool defs.
          clearToolDefs: () => {},
        },
        ...core,
      } as never,
      defaultResolved as never,
      { providers: [] },
      {} as never,
      cli,
    );
  }

  it("creates agent with default config values", async () => {
    const agent = await buildAgent();

    expect(agent).toBeDefined();
    expect(agent.model).toBe("test-model");
  });

  it("uses agentConfig overrides when provided", async () => {
    const agent = await buildAgent({
      model: "override-model",
      llmClient: {} as never,
      hideTools: false,
      stream: true,
    });

    expect(agent.model).toBe("override-model");
  });

  it("notifies COMMANDS_REGISTER hook", async () => {
    const notifyHooksCalls: unknown[] = [];
    await buildAgent({}, {
      hooks: {
        on: () => {},
        notifyHooks: (...args: unknown[]) => { notifyHooksCalls.push(args); },
      },
    });

    expect((notifyHooksCalls as [string, unknown][]).some((c) => c[0] === HOOKS.COMMANDS_REGISTER)).toBe(true);
  });

  // ── resume: replays an existing session log (shared with one-shot) ──────

  describe("resume", () => {
    // restoreSessionIntoAgent reads HOTDOG_SESSIONS_DIR on every call, so an
    // isolated dir keeps tests away from the real ~/.cache.
    const sessionsDir = mkdtempSync(join(TMP_PARENT, "hotdog-interactive-resume-"));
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

    it("replays the log and prints the banner when the explicit id was adopted", async () => {
      const { LOG_SOURCE } = await import("@core/session/session-log.ts");
      const sessionId = "interactive-resume";
      await writeFile(
        join(sessionsDir, `${sessionId}.jsonl`),
        [
          { ts: "2024-01-01T00:00:00Z", session_id: sessionId, source: LOG_SOURCE.INPUT, content: "Earlier question" },
          { ts: "2024-01-01T00:00:01Z", session_id: sessionId, source: LOG_SOURCE.LLM, content: "Earlier answer" },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );

      const logs: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((msg: unknown) => {
        logs.push(String(msg));
      });
      const agent = await buildAgent({ sessionId }, {}, { sessionId });

      const messages = agent.getMessages();
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(messages[0]!.content).toBe("Earlier question");
      expect(agent.isRestoring).toBe(false);
      // The banner stays interactive-only (one-shot prints nothing).
      expect(logs).toContain(`Session restored: 2 messages replayed from ${sessionId}`);
      logSpy.mockRestore();
    });

    it("does not replay or print the banner for a fresh session", async () => {
      const logs: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((msg: unknown) => {
        logs.push(String(msg));
      });
      const agent = await buildAgent({}, {});

      expect(agent.getMessages().length).toBe(0);
      expect(agent.isRestoring).toBe(false);
      expect(logs.some((l) => l.includes("Session restored"))).toBe(false);
      logSpy.mockRestore();
    });

    it("throws an invalid session id error when the explicit id has no log", async () => {
      const id = "interactive-missing-id";
      await expect(
        buildAgent({ sessionId: id }, {}, { sessionId: id }),
      ).rejects.toThrow("Invalid session id");
    });

    // ── resume model fidelity: the CLI consumes the log's attestation ──────
    // The session index mirrors the model the session ran on (session_start
    // + model_change records, derived on rebuild). `-s <id>` must apply it;
    // an explicit -m always wins; attesting nothing is announced, never a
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
        // Mirror the log's attestation into the index row the resume reads.
        await reconcileSessionIndex();
      }

      it("applies the attested model on resume (runtime switch survives)", async () => {
        const sessionId = "interactive-resume-model";
        await writeLog(sessionId, "switched-model");
        const agent = await buildAgent({ sessionId }, {}, { sessionId });
        expect(agent.model).toBe("switched-model");
      });

      it("an explicit -m/--model beats the attested model", async () => {
        const sessionId = "interactive-resume-model-explicit";
        await writeLog(sessionId, "switched-model");
        const agent = await buildAgent(
          { sessionId, model: "explicit-model" },
          {},
          { sessionId, model: "explicit-model" },
        );
        expect(agent.model).toBe("explicit-model");
      });

      it("prints an honest line when the log attests no model and none was given", async () => {
        const sessionId = "interactive-resume-model-unknown";
        await writeLog(sessionId, null);
        const logs: string[] = [];
        const logSpy = spyOn(console, "log").mockImplementation((msg: unknown) => {
          logs.push(String(msg));
        });
        try {
          const agent = await buildAgent({ sessionId }, {}, { sessionId });
          expect(logs.some((l) => /no model attested/i.test(l))).toBe(true);
          // Honest about what runs: the default (no silent claim otherwise).
          expect(agent.model).toBe("test-model");
        } finally {
          logSpy.mockRestore();
        }
      });

      it("stays quiet when -m is explicit and the log attests nothing", async () => {
        const sessionId = "interactive-resume-model-explicit-unknown";
        await writeLog(sessionId, null);
        const logs: string[] = [];
        const logSpy = spyOn(console, "log").mockImplementation((msg: unknown) => {
          logs.push(String(msg));
        });
        try {
          const agent = await buildAgent(
            { sessionId, model: "explicit-model" },
            {},
            { sessionId, model: "explicit-model" },
          );
          expect(logs.some((l) => /no model attested/i.test(l))).toBe(false);
          expect(agent.model).toBe("explicit-model");
        } finally {
          logSpy.mockRestore();
        }
      });
    });
  });
});

describe("AsyncInteractiveCliInput.collectAnswers - abort handling", () => {
  /** Fake readline that tracks "line" listeners so tests can drive input. */
  function makeFakeRl() {
    const listeners: Array<(line: string) => void> = [];
    return {
      listeners,
      on: (ev: string, cb: (line: string) => void) => {
        if (ev === "line") listeners.push(cb);
      },
      removeListener: (ev: string, cb: (line: string) => void) => {
        if (ev !== "line") return;
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
      emitLine: (line: string) => {
        for (const cb of [...listeners]) cb(line);
      },
    };
  }

  function makeMainHandler() {
    const lines: string[] = [];
    return { handler: (line: string) => { lines.push(line); }, lines };
  }

  /** Wait until a "line" listener is registered (the prompt is pending). */
  async function waitForLineListener(rl: ReturnType<typeof makeFakeRl>): Promise<void> {
    const start = Date.now();
    while (rl.listeners.length === 0) {
      if (Date.now() - start > 2000) throw new Error("Timed out waiting for prompt listener");
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  it("resolves answers, restores the main handler, and leaves no stray listeners", async () => {
    const rl = makeFakeRl();
    const main = makeMainHandler();
    const input = new AsyncInteractiveCliInput(
      rl as never,
      main.handler,
      (h) => rl.on("line", h),
    );

    const pending = runWithSuppressedStdout(() =>
      input.collectAnswers([
        { key: "a", prompt: "Q1?", required: true },
        { key: "b", prompt: "Q2?", required: true },
      ]),
    );
    // Answer each question once its prompt listener is registered (the
    // previous question's listener is consumed on delivery, so a line typed
    // before re-registration would be lost).
    await waitForLineListener(rl);
    rl.emitLine("yes");
    await waitForLineListener(rl);
    rl.emitLine("no");
    const answers = await pending;

    expect(answers).toEqual({ a: "yes", b: "no" });
    // Main handler restored; our question listener consumed, not leaked.
    expect(rl.listeners.length).toBe(1);
    rl.emitLine("afterwards");
    expect(main.lines).toEqual(["afterwards"]);
  });

  it("bails on abort: partial answers, own listener detached, main handler restored", async () => {
    const rl = makeFakeRl();
    const main = makeMainHandler();
    const controller = new AbortController();
    const input = new AsyncInteractiveCliInput(
      rl as never,
      main.handler,
      (h) => rl.on("line", h),
    );

    const pending = runWithSuppressedStdout(() =>
      input.collectAnswers(
        [
          { key: "a", prompt: "Q1?", required: true },
          { key: "b", prompt: "Q2?", required: true },
        ],
        controller.signal,
      ),
    );
    await waitForLineListener(rl);
    expect(rl.listeners.length).toBe(1); // only our question listener
    controller.abort();
    const answers = await pending;

    // Partial answers (nothing was typed), no throw (a reject here could go
    // unhandled once the caller's race already decided "aborted").
    expect(answers).toEqual({});
    // Our listener is gone; the main handler is back. The next line the user
    // types goes to the main loop, not into the dead question loop.
    expect(rl.listeners.length).toBe(1);
    rl.emitLine("next-turn-input");
    expect(main.lines).toEqual(["next-turn-input"]);
  });

  it("returns immediately without prompting when the signal is already aborted", async () => {
    const rl = makeFakeRl();
    const main = makeMainHandler();
    const controller = new AbortController();
    controller.abort();
    const input = new AsyncInteractiveCliInput(rl as never, main.handler, (h) => rl.on("line", h));

    const answers = await runWithSuppressedStdout(() =>
      input.collectAnswers([{ key: "a", prompt: "Q?", required: true }], controller.signal),
    );

    expect(answers).toEqual({});
    // Never prompted: only the restored main handler remains.
    expect(rl.listeners.length).toBe(1);
  });
});

describe("handleSlashCommand error handling", () => {
  it("recovers from executeCommand rejection without crashing", async () => {
    const consoleLogCalls: string[] = [];
    const restoreLog = spyOn(console, "log").mockImplementation((msg: string) => {
      consoleLogCalls.push(msg);
    });
    const mockRl = { prompt: () => {}, close: () => {} } as never;
    let prompted = false;
    (mockRl as { prompt: () => void }).prompt = () => { prompted = true; };

    const mockSessionManager = {
      sessionId: () => "test",
      executeCommand: () => Promise.reject(new Error("command failed")),
    } as never;

    handleSlashCommand("bad-command", mockSessionManager, {} as never, mockRl, () => {});
    // The rejection lands in the .then handler one microtask later.
    await Promise.resolve();

    restoreLog.mockRestore();
    expect(prompted).toBe(true);
    expect(consoleLogCalls).toContain("");
  });
});

describe("handleSlashCommand branch coverage (UI-only and channel/fence routes)", () => {
  function consoleCapture() {
    const calls: string[] = [];
    const restore = spyOn(console, "log").mockImplementation((msg: string) => {
      calls.push(msg);
    });
    return { calls, restore };
  }
  function promptUi() {
    let prompted = 0;
    let closed = 0;
    const ui = {
      prompt: () => {
        prompted++;
      },
      close: () => {
        closed++;
      },
    } as never;
    return { ui, prompted: () => prompted, closed: () => closed };
  }

  it("/help prints the help text and re-prompts", () => {
    const c = consoleCapture();
    const { ui, prompted } = promptUi();
    handleSlashCommand("help", {} as never, {} as never, ui, () => {});
    c.restore.mockRestore();
    expect(prompted()).toBe(1);
    expect(c.calls.join("\n")).toContain("/quit");
  });

  it("/quit closes the prompt and runs onQuit exactly once", () => {
    const { ui, closed } = promptUi();
    let quit = 0;
    handleSlashCommand("quit", {} as never, {} as never, ui, () => {
      quit++;
    });
    expect(closed()).toBe(1);
    expect(quit).toBe(1);
  });

  it("/redraw without the split renderer names the gap and re-prompts", () => {
    const c = consoleCapture();
    const { ui, prompted } = promptUi();
    handleSlashCommand("redraw", {} as never, {} as never, ui, () => {});
    c.restore.mockRestore();
    expect(prompted()).toBe(1);
    expect(c.calls.join("\n")).toContain("/redraw needs the split renderer");
  });

  it("/sessions routes through the channel handler: success re-prompts, failure prints", async () => {
    const c = consoleCapture();
    const { ui, prompted } = promptUi();
    let resolve: (() => void) | null = null;
    const channel = {
      handleChannelCommand: () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
    } as never;
    handleSlashCommand("sessions", {} as never, channel, ui, () => {});
    expect(resolve).not.toBeNull();
    resolve!();
    await Promise.resolve();
    expect(prompted()).toBe(1);

    // Failure lands on the transcript, not an unhandled rejection.
    const { ui: ui2, prompted: prompted2 } = promptUi();
    const channel2 = {
      handleChannelCommand: () => Promise.reject(new Error("boom")),
    } as never;
    handleSlashCommand("sessions", {} as never, channel2, ui2, () => {});
    await Promise.resolve();
    expect(prompted2()).toBe(1);
    expect(c.calls.join("\n")).toContain("Command failed");
    c.restore.mockRestore();
  });

  it("fence on an inline plane refuses loudly; no session prints the honest no-op", () => {
    const c = consoleCapture();
    const { ui, prompted } = promptUi();
    const sm = {
      sessionId: () => "s1",
      getAgent: () => null,
    } as never;
    handleSlashCommand(
      "fence on",
      sm,
      {} as never,
      ui,
      () => {},
      { toolExec: "inline", execFence: "off" },
    );
    expect(prompted()).toBe(1);
    expect(c.calls.join("\n")).toContain("/fence on refused");
    c.restore.mockRestore();

    // No active session: the toggle names the gap instead of touching state.
    const c2 = consoleCapture();
    const { ui: ui2, prompted: prompted2 } = promptUi();
    const sm2 = { sessionId: () => null, getAgent: () => null } as never;
    handleSlashCommand("fence on", sm2, {} as never, ui2, () => {}, { toolExec: "inline", execFence: "off" });
    expect(prompted2()).toBe(1);
    expect(c2.calls.join("\n")).toContain("Fence: no active session");
    c2.restore.mockRestore();
  });

  it("fallback: a successful fork retargets the channel and enqueues the prompt", async () => {
    const { ui, prompted } = promptUi();
    const attached: string[] = [];
    const switched: string[] = [];
    const enqueued: string[] = [];
    const sm = {
      sessionId: () => "fork-session",
      executeCommand: async () => ACTIONS.PROMPT,
      enqueue: (id: string, text: string) => {
        enqueued.push(`${id}:${text}`);
      },
    } as never;
    const channel = {
      attach: (id: string) => attached.push(id),
      switchSession: (id: string) => switched.push(id),
    } as never;
    handleSlashCommand("fork hello", sm, channel, ui, () => {});
    await Promise.resolve();
    expect(attached).toEqual(["fork-session"]);
    expect(switched).toEqual(["fork-session"]);
    expect(enqueued).toEqual(["fork-session:hello"]);
    // PROMPT action keeps the prompt surface quiet (no double prompt).
    expect(prompted()).toBe(0);
  });
});

describe("registerShellCompletion provider", () => {
  it("shell completion provider returns empty for short commands", () => {
    const registeredProviders: Array<{
      matcher: (ctx: unknown) => boolean;
      provider: (ctx: unknown) => Promise<Array<{ value: string }>>;
      name: string;
    }> = [];

    const mockCompletionService = {
      register: (
        matcher: (ctx: unknown) => boolean,
        provider: (ctx: unknown) => Promise<Array<{ value: string }>>,
        name: string,
      ) => {
        registeredProviders.push({ matcher, provider, name });
      },
    } as never;

    registerShellCompletion(mockCompletionService, true);

    const shellProvider = registeredProviders.find(
      (p) => p.name === "ui-interactive-cli:shell",
    );
    expect(shellProvider).toBeDefined();

    // Test with short command (< MIN_CMD_LEN = 2)
    const matches = shellProvider!.provider({
      line: "a",
      cursorPos: 1,
    });
    expect(matches).resolves.toEqual([]);
  });

  it("shell completion matcher only matches in shell mode", () => {
    const registeredProviders: Array<{
      matcher: (ctx: unknown) => boolean;
      name: string;
    }> = [];

    const mockCompletionService = {
      register: (
        matcher: (ctx: unknown) => boolean,
        _provider: unknown,
        name: string,
      ) => {
        registeredProviders.push({ matcher, name });
      },
    } as never;

    registerShellCompletion(mockCompletionService, true);

    const shellProvider = registeredProviders.find(
      (p) => p.name === "ui-interactive-cli:shell",
    );

    // Should not match slash commands
    expect(shellProvider!.matcher({ line: "/help", cursorPos: 5 })).toBe(false);

    // Should match non-slash input
    expect(shellProvider!.matcher({ line: "ls -la", cursorPos: 6 })).toBe(true);
  });
});

// ── resumeUnansweredQuestions (durability resume re-presentation) ──────────

describe("resumeUnansweredQuestions", () => {
  type ToolResultPartView = { type: string; status: string; output: string };

  function fakeAgent() {
    const added: Array<{
      role: string;
      content: unknown;
      toolCallId?: string | null;
    }> = [];
    return {
      added,
      agent: { addMessage: (m: unknown) => added.push(m as never) } as never,
    };
  }

  const pending = [
    { toolCallId: "call_q1", questions: [{ key: "a", prompt: "A?" }] },
    { toolCallId: "call_q2", questions: [{ key: "b", prompt: "B?" }] },
  ];

  function parts(m: { content: unknown }): ToolResultPartView[] {
    return m.content as ToolResultPartView[];
  }

  it("answers each held call and continues once", async () => {
    const { added, agent } = fakeAgent();
    let continued = 0;
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await resumeUnansweredQuestions(
        agent,
        pending,
        {
          isInteractive: () => true,
          collectAnswers: async (qs: Array<{ key: string }>) => ({ [qs[0]!.key]: "yes" }),
        } as never,
        () => {
          continued++;
        },
      );
    } finally {
      logSpy.mockRestore();
    }
    expect(added).toHaveLength(2);
    expect(added[0]!.toolCallId).toBe("call_q1");
    expect(parts(added[0]!)[0]!.status).toBe("success");
    expect(JSON.parse(parts(added[0]!)![0]!.output)).toEqual({ a: "yes" });
    expect(added[1]!.toolCallId).toBe("call_q2");
    expect(continued).toBe(1);
  });

  it("an interrupted re-presentation sweeps every remaining held call closed", async () => {
    // The whole point: the context must never end on unanswered tool_calls
    // after a resume interrupt (guaranteed 400 on strict backends), and the
    // continuation must NOT run over questions that went unanswered.
    const { added, agent } = fakeAgent();
    let continued = 0;
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        resumeUnansweredQuestions(
          agent,
          pending,
          {
            isInteractive: () => true,
            collectAnswers: async (qs: Array<{ key: string }>) => {
              if (qs[0]!.key === "b") throw new Error("User cancelled");
              return { a: "yes" };
            },
          } as never,
          () => {
            continued++;
          },
        ),
      ).rejects.toThrow("User cancelled");
    } finally {
      logSpy.mockRestore();
    }
    // First answered normally, second closed with an honest error result.
    expect(added).toHaveLength(2);
    expect(parts(added[0]!)[0]!.status).toBe("success");
    expect(added[1]!.toolCallId).toBe("call_q2");
    expect(parts(added[1]!)[0]!.status).toBe("error");
    expect(parts(added[1]!)[0]!.output).toContain("resume was interrupted");
    expect(continued).toBe(0);
  });

  it("resolves honestly as unanswered when there is no input seam", async () => {
    const { added, agent } = fakeAgent();
    let continued = 0;
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await resumeUnansweredQuestions(agent, pending, null, () => {
        continued++;
      });
    } finally {
      logSpy.mockRestore();
    }
    expect(added).toHaveLength(2);
    for (const m of added) {
      expect(parts(m)[0]!.status).toBe("error");
      expect(parts(m)[0]!.output).toContain("not answered");
    }
    expect(continued).toBe(1);
  });
});
