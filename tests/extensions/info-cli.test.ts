import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { createCommandRegistry } from "@core/extensions/registries.ts";
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createMockCore } from "../helpers.ts";
import { captureConsole } from "../test-helpers.ts";
import type { CoreContext } from "@core/extensions/types.ts";

// The info handler runs a connectivity sweep through hotdogFetch, which calls
// the global fetch. Stub it so tests never hit the network: a slow resolver
// for the fixture hosts blows the test timeout, and the late print then leaks
// into the next test's captureConsole window. The `down:` assertions still
// hold -- a rejected probe is exactly the verdict they expect.
let realFetch: typeof globalThis.fetch;
beforeEach(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("Unable to connect. Is the computer able to access the url?");
  }) as unknown as typeof globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ── Shared helper to reduce boilerplate ─────────────────────────────────────

async function infoCliRunner(coreConfig = {}, defaultCli = {}) {
  const core = createMockCore(coreConfig) as unknown as CoreContext;
  const { create } = await import("@extensions/ui-info-cli/index.ts");
  const ext = create(core);
  await (ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER] as (registry: unknown) => void)(core.cliSubcommandRegistry);

  const baseCli = {
    wantsJson: false,
    colors: false,
    theme: "dark",
    config: null,
    skillsPath: null,
    configDir: null,
    configDebug: false,
    profile: null,
    provider: null,
    ...defaultCli,
  };

  return async (subcommand: string, cliOverrides = {}) => {
    const def = core.cliSubcommandRegistry.get(subcommand)!;
    const cli = { ...baseCli, ...cliOverrides };
    const { output, result: exitCode } = await captureConsole(() => def.handler!(cli, core));
    return { exitCode, output };
  };
}

// ── printInfoText branches ──────────────────────────────────────────────────

describe("Info CLI - printInfoText branches", () => {
  it("shows whitelist tools when profile has whitelistTools", async () => {
    const run = await infoCliRunner({
      resolved: {
        profileName: "test",
        profileDef: { whitelistTools: ["read", "overwrite"] },
      },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Whitelist Tools:");
    expect(output).toContain("read");
    expect(output).toContain("overwrite");
  });

  it("shows blacklist tools when profile has blacklistTools", async () => {
    const run = await infoCliRunner({
      resolved: {
        profileName: "test",
        profileDef: { blacklistTools: ["bash", "fetch"] },
      },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Blacklist Tools:");
    expect(output).toContain("bash");
    expect(output).toContain("fetch");
  });

  it("shows providers when configured", async () => {
    const run = await infoCliRunner({
      providers: [
        {
          name: "test-provider",
          url: "http://test-provider:8080",
          models: [
            { name: "model-1", provider: "test-provider" },
            { name: "model-2", provider: "test-provider" },
          ],
        },
      ],
      resolved: {
        activeProvider: "test-provider",
      },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Providers:");
    expect(output).toContain("test-provider");
    expect(output).toContain("(active)");
    expect(output).toContain("model-1");
    expect(output).toContain("Active Provider:");
  });

  it("names the selected model and its fallback window when the catalog is empty", async () => {
    const run = await infoCliRunner();
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Models (0):");
    expect(output).toContain("catalog is empty");
    expect(output).toContain("Selected: test-model -- context window 128000 (fallback contextLimit)");
  });

  it("names the catalog entry's context window when the selected model is in the registry", async () => {
    const run = await infoCliRunner({
      modelRegistry: { "test-model": { tags: ["fast"], contextLimit: 32000 } },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("test-model [fast]");
    expect(output).toContain("Selected: test-model -- context window 32000 (catalog entry)");
  });

  it("shows MCP servers when configured", async () => {
    const run = await infoCliRunner({
      coreConfig: {
        mcpServers: [
          { name: "server-http", url: "http://localhost:3000", enabled: true },
          { name: "server-stdio", command: "uvicorn", enabled: false },
        ],
      },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("MCP Servers:");
    expect(output).toContain("server-http");
    expect(output).toContain("HTTP");
    expect(output).toContain("enabled");
    expect(output).toContain("server-stdio");
    expect(output).toContain("stdio");
    expect(output).toContain("disabled");
  });

  // Connectivity is one sweep: the Providers section carries every verdict, and
  // the JSON `connectivity` block is derived from the same pass -- no separate
  // ping. When no provider resolves to the global baseUrl, a synthetic probe
  // line covers it.
  const unreachableStub = () => ({
    buildConfig: async () => ({
      resolved: {
        baseUrl: "http://nonexistent.invalid:99999",
        apiKey: "test-key",
        model: "test-model",
        stream: false,
        chatTimeout: 1,
        maxRetries: 3,
        profileName: "default",
        profileDef: {},
        activeProvider: null,
        configDir: join(homedir(), ".config", "hotdog"),
        toolExec: "inline",
        execFence: "probe",
      },
      modelRegistry: {},
      providers: [],
    }),
  });

  it("probes the global baseUrl as an extra Providers line when nothing covers it", async () => {
    const run = await infoCliRunner(unreachableStub());
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).not.toContain("Connectivity:");
    expect(output).toContain("(base url) → http://nonexistent.invalid:99999");
    expect(output).toContain("down:");
  });

  it("an inheriting provider answers for the baseUrl: one line, no extra probe", async () => {
    const run = await infoCliRunner({
      buildConfig: async () => ({
        resolved: {
          baseUrl: "http://nonexistent.invalid:99999",
          apiKey: "test-key",
          model: "test-model",
          stream: false,
          chatTimeout: 1,
          maxRetries: 3,
          profileName: "default",
          profileDef: {},
          activeProvider: "inheriting",
          configDir: join(homedir(), ".config", "hotdog"),
          toolExec: "inline",
          execFence: "probe",
        },
        modelRegistry: {},
        // No url: the sweep probes this provider AT the baseUrl, so the
        // provider line is the baseUrl verdict -- no synthetic line.
        providers: [{ name: "inheriting", models: [] }],
      }),
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("inheriting (active) → http://nonexistent.invalid:99999 (inherited)");
    expect(output).toContain("down:");
    expect(output).not.toContain("(base url)");
  });

  it("derives JSON connectivity from the same sweep when the base url is down", async () => {
    const run = await infoCliRunner(unreachableStub(), { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output.trim());
    expect(parsed.connectivity.reachable).toBe(false);
    expect(parsed.connectivity.error).toBeTruthy();
  });
});

// ── printInfoJson branches ──────────────────────────────────────────────────

describe("Info CLI - printInfoJson branches", () => {
  it("includes mcp_servers in JSON output", async () => {
    const run = await infoCliRunner({
      coreConfig: {
        mcpServers: [{ name: "test-server", url: "http://localhost:3000", enabled: true }],
      },
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    expect(parsed.mcp_servers).toBeDefined();
    expect(parsed.mcp_servers.length).toBe(1);
    expect(parsed.mcp_servers[0].name).toBe("test-server");
    expect(parsed.mcp_servers[0].enabled).toBe(true);
  });

  it("includes connectivity error in JSON output", async () => {
    const run = await infoCliRunner({
      buildConfig: async () => ({
        resolved: {
          baseUrl: "http://nonexistent.invalid:99999",
          apiKey: "test-key",
          model: "test-model",
          stream: false,
          chatTimeout: 1,
          maxRetries: 3,
          profileName: "default",
          profileDef: {},
          activeProvider: null,
          configDir: join(homedir(), ".config", "hotdog"),
          toolExec: "inline",
          execFence: "probe",
        },
        modelRegistry: {},
        providers: [],
      }),
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    expect(parsed.connectivity.reachable).toBe(false);
    expect(parsed.connectivity.error).not.toBeNull();
  });

  it("includes profile whitelist and blacklist in JSON", async () => {
    const run = await infoCliRunner({
      resolved: {
        profileName: "test",
        profileDef: {
          whitelistTools: ["read", "overwrite"],
          blacklistTools: ["bash"],
        },
      },
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    expect(parsed.config.profile_whitelist).toEqual(["read", "overwrite"]);
    expect(parsed.config.profile_blacklist).toEqual(["bash"]);
  });

  it("includes providers in JSON output", async () => {
    const run = await infoCliRunner({
      providers: [
        {
          name: "test-provider",
          url: "http://test-provider:8080",
          models: [{ name: "model-1", provider: "test-provider" }],
        },
      ],
      resolved: {
        activeProvider: "test-provider",
      },
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    expect(parsed.providers.configured.length).toBe(1);
    expect(parsed.providers.configured[0].name).toBe("test-provider");
    expect(parsed.providers.active).toBe("test-provider");
  });

  it("includes model tags in JSON output", async () => {
    const run = await infoCliRunner({
      modelRegistry: {
        "test-model": { tags: ["fast", "coding"], provider: "test" },
      },
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    const model = parsed.models.find((m: { name: string }) => m.name === "test-model");
    expect(model).toBeDefined();
    expect(model.tags).toContain("fast");
    expect(model.tags).toContain("coding");
  });

  it("includes the selected model and its context window in JSON output", async () => {
    const run = await infoCliRunner({
      modelRegistry: { "test-model": { tags: [], contextLimit: 32000 } },
    }, { wantsJson: true });
    const { output } = await run("info");
    const parsed = JSON.parse(output.trim());
    expect(parsed.selected_model).toEqual({
      name: "test-model",
      in_catalog: true,
      context_window: 32000,
      context_window_source: "catalog entry",
    });
  });

  it("reports an empty catalog and the fallback window in JSON output", async () => {
    const run = await infoCliRunner({}, { wantsJson: true });
    const { output } = await run("info");
    const parsed = JSON.parse(output.trim());
    expect(parsed.selected_model.in_catalog).toBe(false);
    expect(parsed.selected_model.context_window).toBe(128000);
    expect(parsed.selected_model.context_window_source).toBe("fallback contextLimit");
  });
});

// ── Extensions section ───────────────────────────────────────────────────────

describe("Info CLI - Extensions section", () => {
  it("lists discovered extensions with loaded and disabled markers", async () => {
    const run = await infoCliRunner({
      coreConfig: { fetchTool: { enabled: false } },
      extensionInstances: [["compaction", {}]],
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Extensions (");
    expect(output).toContain("1 disabled");
    // Loaded instance shows unmarked; disabled-by-config shows marked.
    expect(output).toMatch(/^ {2}compaction$/m);
    expect(output).toContain("fetch-tool (disabled)");
    // Extensions section sits right after Configuration, before Providers.
    expect(output.indexOf("Extensions (")).toBeLessThan(output.indexOf("Providers:") >= 0 ? output.indexOf("Providers:") : output.length);
  });

  it("marks enabled-but-not-loaded extensions", async () => {
    const run = await infoCliRunner({
      coreConfig: { extensionAutoload: false, extensions: [] },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toMatch(/^ {2}compaction \(not loaded\)$/m);
  });

  it("includes extension_status in JSON output", async () => {
    const run = await infoCliRunner({
      coreConfig: { fetchTool: { enabled: false } },
      extensionInstances: [["compaction", {}]],
    }, { wantsJson: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    const fetchTool = parsed.extension_status.find((e: { name: string }) => e.name === "fetch-tool");
    expect(fetchTool).toEqual({ name: "fetch-tool", loaded: false, enabled: false });
    const compaction = parsed.extension_status.find((e: { name: string }) => e.name === "compaction");
    expect(compaction).toEqual({ name: "compaction", loaded: true, enabled: true });
  });
});

// ── configDebug ────────────────────────────────────────────────────────────

describe("Info CLI - configDebug", () => {
  it("runs configDebug when cli.configDebug is true", async () => {
    const run = await infoCliRunner({}, { configDebug: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("=== Config Resolution Debug ===");
    expect(output).toContain("Profile:");
    expect(output).toContain("Provider:");
    expect(output).toContain("=== Non-Declarative Values ===");
    expect(output).toContain("=== Config File Sources ===");
    expect(output).toContain("=== Extension Config ===");
  });

  it("configDebug with provider shows provider name", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-provider-"));
    const configPath = join(tmpDir, "defaults.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        defaultProvider: "test-provider",
        providers: [
          {
            name: "test-provider",
            url: "http://test:8080",
            models: [{ name: "m1", provider: "test-provider" }],
          },
        ],
      }),
    );

    try {
      const run = await infoCliRunner({
        providers: [
          {
            name: "test-provider",
            url: "http://test:8080",
            models: [{ name: "m1", provider: "test-provider" }],
          },
        ],
      }, { config: configPath, configDebug: true });
      const { exitCode, output } = await run("info");
      expect(exitCode).toBe(0);
      expect(output).toContain("test-provider");
    } finally {
      try { rmSync(configPath); rmSync(tmpDir); } catch {}
    }
  });

  it("configDebug shows config file content when exists", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-debug-"));
    const configPath = join(tmpDir, "defaults.json");
    writeFileSync(configPath, JSON.stringify({ defaultModel: "test-model" }));

    try {
      const run = await infoCliRunner({
        resolved: { configDir: tmpDir },
      }, { configDir: tmpDir, configDebug: true });
      const { exitCode, output } = await run("info");
      expect(exitCode).toBe(0);
      expect(output).toContain("EXISTS");
    } finally {
      try { rmSync(configPath); rmSync(tmpDir); } catch {}
    }
  });

  it("configDebug shows config file not found when absent", async () => {
    const tmpDir = join(tmpdir(), `hotdog-test-debug-absent-${Date.now()}`);

    try {
      const run = await infoCliRunner({
        resolved: { configDir: tmpDir },
      }, { configDir: tmpDir, configDebug: true });
      const { exitCode, output } = await run("info");
      expect(exitCode).toBe(0);
      expect(output).toContain("not found");
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});

// ── traceConfigResolution ───────────────────────────────────────────────────

describe("Info CLI - traceConfigResolution", () => {
  it("traces config resolution with default values", async () => {
    const run = await infoCliRunner({}, { configDebug: true });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Source:");
    expect(output).toContain("Type:");
  });
});

// ── show-prompt subcommand ──────────────────────────────────────────────────

describe("Info CLI - show-prompt subcommand", () => {
  it("shows system prompt and returns 0", async () => {
    const run = await infoCliRunner();
    const { exitCode, output } = await run("show-prompt");
    expect(exitCode).toBe(0);
    expect(output.length).toBeGreaterThan(0);
  });

});

// ── /show-prompt slash command ──────────────────────────────────────────────

describe("Info CLI - /show-prompt slash command", () => {
  async function registerSlashCommands() {
    const core = createMockCore() as unknown as CoreContext;
    const { create } = await import("@extensions/ui-info-cli/index.ts");
    const ext = create(core);
    const registry = createCommandRegistry();
    await ext.hooks![HOOKS.COMMANDS_REGISTER]!({ registry } as any);
    return registry;
  }

  it("registers show-prompt on the agent command registry", async () => {
    const registry = await registerSlashCommands();
    expect(registry.has("show-prompt")).toBe(true);
  });

  it("matches only the bare command name", async () => {
    const registry = await registerSlashCommands();
    const def = registry.get("show-prompt")!;
    expect(def.matches!("show-prompt")).toBe(true);
    expect(def.matches!("show-prompt extra")).toBe(false);
    expect(def.matches!("show")).toBe(false);
  });

  it("renders the live agent's system prompt as DISPLAY", async () => {
    const registry = await registerSlashCommands();
    const def = registry.get("show-prompt")!;
    const agent = {
      ensureSystemPrompt: async () => {},
      context: { getSystemPrompt: () => "LIVE SYSTEM PROMPT" },
      getToolDefs: async () => [
        { function: { name: "bash", description: "run a command", parameters: { type: "object" } } },
      ],
    };
    const result = await def.handler!(agent as any, null);
    expect(result.action).toBe(ACTIONS.DISPLAY);
    expect(result.content).toContain("LIVE SYSTEM PROMPT");
    expect(result.content).toContain("# Tools");
    expect(result.content).toContain("## bash");
  });
});

// ── model tags in text output ───────────────────────────────────────────────

describe("Info CLI - model tags in text output", () => {
  it("shows model tags in text output", async () => {
    const run = await infoCliRunner({
      modelRegistry: {
        "test-model": { tags: ["fast", "coding"], provider: "test" },
        "empty-tags": { tags: [], provider: "test" },
        "no-tags": { provider: "test" },
      },
    });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("fast, coding");
    expect(output).toContain("no tags");
  });
});

// ── profiles subcommand ─────────────────────────────────────────────────────

describe("Info CLI - profiles subcommand", () => {
  it("registers the profiles subcommand", async () => {
    await infoCliRunner();
    const core = createMockCore() as unknown as CoreContext;
    const { create } = await import("@extensions/ui-info-cli/index.ts");
    const ext = create(core);
    await (ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER] as (registry: unknown) => void)(core.cliSubcommandRegistry);

    const def = core.cliSubcommandRegistry.get("profiles")!;
    expect(def).toBeDefined();
    expect(def.description).toBe("List all available profiles with their tool restrictions");
  });

  it("shows no profiles when directory is empty", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-empty-"));
    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("No profiles configured.");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lists profiles from file system", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-files-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "default.profile.md"),
      "---\nname: default\ndescription: Default profile\nrole: You are a helpful assistant.\n---\nBody content here.",
    );
    writeFileSync(
      join(profilesDir, "coder.profile.md"),
      "---\nname: coder\ndescription: Coding specialist\nrole: You are a coding expert.\nblacklist-tools: [browser]\nmanager: true\n---\nCoding body.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("=== Profiles (2) ===");
      expect(output).toContain("Profile: coder");
      expect(output).toContain("Profile: default");
      expect(output).toContain("← current");
      expect(output).toContain("Coding specialist");
      // Legacy `role:` frontmatter lines are no longer displayed.
      expect(output).not.toContain("You are a coding expert.");
      expect(output).not.toContain("You are a helpful assistant.");
      expect(output).not.toContain("Role:");
      expect(output).toContain("Blacklisted tools: browser");
      expect(output).toContain("Manager: yes");
      expect(output).toContain("Body: 12 chars");
      expect(output).toContain("Source: file");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges file and config profiles", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-merge-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "test.profile.md"),
      "---\nname: test\ndescription: From file\nrole: File role\n---\nFile body.",
    );

    try {
      const run = await infoCliRunner({
        coreConfig: {
          profiles: {
            test: {
              description: "From config",
              model: "gpt-4",
              blacklist_tools: ["network"],
            },
          },
        },
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "test", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("Profile: test");
      expect(output).toContain("← current");
      expect(output).toContain("From file");
      expect(output).toContain("Model: gpt-4");
      expect(output).toContain("Blacklisted tools: network");
      expect(output).toContain("Source: file + config");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("outputs JSON when wantsJson is true", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-json-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "worker.profile.md"),
      "---\nname: worker\ndescription: A worker profile\nrole: Do work.\nvisible-worker: true\naspects:\n  - guidelines\n---\nWork body.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "worker", profilesPath: tmpDir + "/profiles" },
        }),
      }, { wantsJson: true });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(output.trim());
      expect(parsed).toHaveLength(1);
      expect(parsed[0].name).toBe("worker");
      expect(parsed[0].current).toBe(true);
      expect(parsed[0].description).toBe("A worker profile");
      expect(parsed[0]).not.toHaveProperty("role");
      expect(parsed[0].subagent).toBe(true);
      expect(parsed[0].aspects).toEqual(["guidelines"]);
      expect(parsed[0].sources).toEqual(["file"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles non-existent profiles directory gracefully", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-noexist-"));

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("No profiles configured.");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows visible-worker flag for profiles that have it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-visible-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "switchable.profile.md"),
      "---\nname: switchable\nvisible-worker: true\n---\nBody.",
    );
    writeFileSync(
      join(profilesDir, "hidden.profile.md"),
      "---\nname: hidden\n---\nBody.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("Subagent: yes");
      const hiddenIdx = output.indexOf("Profile: hidden");
      const subagentIdx = output.indexOf("Subagent: yes");
      expect(hiddenIdx).toBeLessThan(subagentIdx);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows manager with available subagents", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-manager-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "boss.profile.md"),
      "---\nname: boss\nmanager: true\n---\nManage.",
    );
    writeFileSync(
      join(profilesDir, "worker1.profile.md"),
      "---\nname: worker1\nvisible-worker: true\n---\nWork1.",
    );
    writeFileSync(
      join(profilesDir, "worker2.profile.md"),
      "---\nname: worker2\nvisible-worker: true\n---\nWork2.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("Manager: yes (subagents:");
      expect(output).toContain("worker1");
      expect(output).toContain("worker2");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows manager with no subagents available", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-managernone-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "lonely.profile.md"),
      "---\nname: lonely\nmanager: true\n---\nAlone.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("Manager: yes (no subagents available)");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows relative profile file path from cwd", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-relpath-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "test.profile.md"),
      "---\nname: test\n---\nBody.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      expect(output).toContain("Profile:");
      expect(output).toContain("profiles/test.profile.md");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes subagent and availableSubagents in JSON output", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hotdog-test-profiles-json-sub-"));
    const profilesDir = join(tmpDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });

    writeFileSync(
      join(profilesDir, "boss.profile.md"),
      "---\nname: boss\nmanager: true\n---\nManage.",
    );
    writeFileSync(
      join(profilesDir, "labeller.profile.md"),
      "---\nname: labeller\nvisible-worker: true\n---\nLabel.",
    );

    try {
      const run = await infoCliRunner({
        buildConfig: async () => ({
          resolved: { configDir: tmpDir, profileName: "default", profilesPath: tmpDir + "/profiles" },
        }),
      }, { wantsJson: true });
      const { exitCode, output } = await run("profiles");
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(output.trim());
      const boss = parsed.find((p: { name: string }) => p.name === "boss");
      const labeller = parsed.find((p: { name: string }) => p.name === "labeller");
      expect(boss.manager).toBe(true);
      expect(boss.subagent).toBe(false);
      expect(boss.availableSubagents).toEqual(["labeller"]);
      expect(labeller.subagent).toBe(true);
      expect(labeller.availableSubagents).toBeNull();
      expect(boss.profileRelPath).toBeDefined();
      expect(boss.profileRelPath).toContain("boss.profile.md");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ── extension info panels ───────────────────────────────────────────────────

describe("Info CLI - extension info panels", () => {
  // The surface must render whatever an extension contributes without knowing
  // anything about that extension, so these use a stand-in panel.
  const panel = {
    name: "widget",
    sections: [
      {
        fields: [
          { key: "path", value: "/tmp/widgets" },
          { key: "count", value: 3 },
        ],
      },
      {
        title: "health",
        fields: [
          { key: "warm", value: true },
          { key: "tags", value: ["fast", "cheap"] },
          { key: "note", value: null },
        ],
      },
    ],
    detail: [{ name: "sprocket" }],
  };

  function panelRunner(extensions: Array<[string, unknown]>, wantsJson = false) {
    return infoCliRunner({ extensionInstances: extensions }, { wantsJson });
  }

  it("renders a contributed panel under its own heading", async () => {
    const run = await panelRunner([["widget", { infoPanel: () => panel }]]);
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Widget:");
    expect(output).toContain("  Path:  /tmp/widgets");
    expect(output).toContain("  Count: 3");
    expect(output).toContain("  Health:");
    expect(output).toContain("    Warm: yes");
    expect(output).toContain("    Tags: fast, cheap");
    expect(output).toContain("    Note: (none)");
  });

  it("keeps values structured in JSON, keyed by panel name", async () => {
    const run = await panelRunner([["widget", { infoPanel: () => panel }]], true);
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(output.trim());
    expect(parsed.extensions.widget).toEqual({
      path: "/tmp/widgets",
      count: 3,
      health: { warm: true, tags: ["fast", "cheap"], note: null },
      detail: [{ name: "sprocket" }],
    });
  });

  it("prints nothing when no extension contributes a panel", async () => {
    const run = await panelRunner([["silent", {}]]);
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).not.toContain("Widget:");
  });

  // Diagnostics must survive one extension's bad panel.
  it("skips a panel that throws and still reports the others", async () => {
    const run = await panelRunner([
      ["broken", {
        infoPanel: () => {
          throw new Error("panel exploded");
        },
      }],
      ["widget", { infoPanel: () => panel }],
    ]);
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    expect(output).toContain("Widget:");
  });
});

// ── Tool execution plane posture line ────────

describe("Info CLI - tool exec plane", () => {
  it("shows the worker posture with the probe result, honestly either way", async () => {
    const run = await infoCliRunner({ resolved: { toolExec: "worker", execFence: "probe" } });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    // Environment-dependent by nature: "bwrap"/"seatbelt" where the probe
    // passes, "none -- probe failed" where the platform has no working jail.
    // What it must never be is silent or a false claim.
    expect(output).toMatch(/Tools Exec:\s+worker \(fence: (bwrap|seatbelt|none -- probe failed)\)/);
  });

  it("reports fence off without probing", async () => {
    const run = await infoCliRunner({ resolved: { toolExec: "worker", execFence: "off" } });
    const { output } = await run("info");
    expect(output).toContain("Tools Exec:      worker (fence: off)");
  });

  it("shows inline as unfenced (never a silent posture)", async () => {
    const run = await infoCliRunner({ resolved: { toolExec: "inline" } });
    const { output } = await run("info");
    expect(output).toContain("Tools Exec:      inline (unfenced)");
  });

  it("mirrors the posture in JSON output", async () => {
    const run = await infoCliRunner(
      { resolved: { toolExec: "worker", execFence: "off" } },
      { wantsJson: true },
    );
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output.trim());
    expect(parsed.config.tools_exec).toBe("worker");
    expect(parsed.config.tools_fence).toBe("off");
    // Degraded is runtime state on the shared broker: a process that
    // never exhausted its respawn budget reports false rather than omitting it.
    expect(parsed.config.tools_exec_degraded).toBe(false);
  });

  it("JSON fence mirrors the probe outcome for probe policy", async () => {
    const run = await infoCliRunner(
      { resolved: { toolExec: "worker", execFence: "probe" } },
      { wantsJson: true },
    );
    const { output } = await run("info");
    const parsed = JSON.parse(output.trim());
    // "bwrap"/"seatbelt" where the jail works, "none" where it does not;
    // never "off" (that is policy, not capability).
    expect(["bwrap", "seatbelt", "none"]).toContain(parsed.config.tools_fence);
  });
});

// ── renderer posture line (mount-gate projection, "never silent") ──

describe("Info CLI - renderer posture line", () => {
  it("prints the split knob with the honest gate decision for this environment", async () => {
    const run = await infoCliRunner({ coreConfig: { uiInteractiveCli: { renderer: "split" } } });
    const { exitCode, output } = await run("info");
    expect(exitCode).toBe(0);
    // mode rides the knob; the reason names whichever gate decides in the
    // test process. The decision is host-honest, so both shapes are valid:
    // piped stdio declines at the TTY gate, a TERM=dumb host declines at the
    // dumb gate, and a real terminal mounts. info never claims a mount it
    // cannot have: it runs outside any session.
    expect(output).toMatch(/Renderer:        split \((mounts here|declines here)(: [^)]*)?\)/);
  });

  it("knob default reads split; JSON mirrors the posture object", async () => {
    const run = await infoCliRunner();
    const { output } = await run("info");
    // Default-on: unset knob reads split; the reason names whichever gate
    // decides in this test process (see the mount-gate note above).
    expect(output).toMatch(/Renderer:        split \((mounts here|declines here)(: [^)]*)?\)/);

    const jsonRun = await infoCliRunner({ coreConfig: { uiInteractiveCli: { renderer: "split" } } }, { wantsJson: true });
    const { output: jsonOut, exitCode } = await jsonRun("info");
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(jsonOut.trim());
    expect(parsed.config.renderer.mode).toBe("split");
    expect(typeof parsed.config.renderer.mount).toBe("boolean");
    expect(typeof parsed.config.renderer.reason).toBe("string");
  });
});
