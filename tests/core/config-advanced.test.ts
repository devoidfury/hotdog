// Extended tests for config/index.js — normalizeConfigKeys, buildAgentConfig, buildConfig.

import { describe, it, expect } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {
  normalizeConfigKeys,
  envRefName,
  interpolateEnvVars,
  loadConfig,
  validateConfig,
  buildAgentConfig,
  buildConfig,
} from "@core/config/index.ts";
import type { CoreConfigWithExtensions } from "@core/config/schema-loader.ts";
import { ConfigError } from "@core/error.ts";
import { resolveLoadOrder } from "@core/extensions/extensions.ts";
import { createHooks } from "@core/hooks.ts";
import type { LogEvent } from "@utils/logger.ts";
import { initializeLogger, resetLoggerForTesting } from "@utils/logger.ts";

// ── interpolateEnvVars ($VAR in config files) ───────────────────────────────

describe("interpolateEnvVars", () => {
  it("resolves whole-string $VAR and ${VAR} from the env", () => {
    const env = { MY_TOKEN: "sekret" };
    const result = interpolateEnvVars(
      {
        apiKey: "$MY_TOKEN",
        url: "${MY_TOKEN}",
        partial: "http://x/$MY_TOKEN",
        literal: "cost $5",
        notVar: "$9LIVES",
        nested: { deep: ["$MY_TOKEN", 42, null] },
      },
      env,
    ) as Record<string, unknown>;
    expect(result.apiKey).toBe("sekret");
    expect(result.url).toBe("sekret");
    expect(result.partial).toBe("http://x/$MY_TOKEN");
    expect(result.literal).toBe("cost $5");
    expect(result.notVar).toBe("$9LIVES");
    const nested = result.nested as Record<string, unknown>;
    expect((nested.deep as unknown[])[0]).toBe("sekret");
    expect((nested.deep as unknown[])[1]).toBe(42);
    expect((nested.deep as unknown[])[2]).toBeNull();
  });

  it("throws on unset variables (fail loud; no silent empty string)", () => {
    // The doc doctrine: an unset $VAR is a hard config error at startup, not
    // a literal and not an empty value that surfaces later as dead creds.
    expect(() => interpolateEnvVars({ apiKey: "$NOPE_MISSING" }, {})).toThrow(ConfigError);
    expect(() => interpolateEnvVars({ apiKey: "$NOPE_MISSING" }, {})).toThrow(/NOPE_MISSING/);
    expect(() => interpolateEnvVars({ url: "${NOPE_MISSING}" }, {})).toThrow(ConfigError);
    expect(() => interpolateEnvVars([{ a: "$NOPE_MISSING" }], {})).toThrow(ConfigError);
  });

  it("envRefName names exactly the whole-string references the loader resolves", () => {
    expect(envRefName("$A")).toBe("A");
    expect(envRefName("${A_1}")).toBe("A_1");
    expect(envRefName("prefix $A")).toBeNull();
    expect(envRefName("$1BAD")).toBeNull();
    expect(envRefName("$$A")).toBeNull();
    expect(envRefName("$A suffix")).toBeNull();
  });

  it("loadConfig interpolates config-file values from process.env", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-envvar-cfg-"));
    try {
      fs.writeFileSync(
        path.join(dir, "defaults.json"),
        JSON.stringify({ api_key: "$HOTDOG_TEST_INTERP", default_model: "m-$HOTDOG_TEST_INTERP" }),
      );
      process.env.HOTDOG_TEST_INTERP = "from-env";
      try {
        const cfg = await loadConfig(path.join(dir, "defaults.json"));
        expect(cfg.apiKey).toBe("from-env");
        // Not a whole-string reference -- left alone.
        expect(cfg.model).toBeUndefined();
      } finally {
        delete process.env.HOTDOG_TEST_INTERP;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadConfig throws for an unset variable reference", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-envvar-missing-"));
    try {
      fs.writeFileSync(
        path.join(dir, "defaults.json"),
        JSON.stringify({ api_key: "$HOTDOG_TEST_UNSET_VAR" }),
      );
      await expect(loadConfig(path.join(dir, "defaults.json"))).rejects.toThrow(
        /HOTDOG_TEST_UNSET_VAR/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("normalizeConfigKeys", () => {
  it("converts snake_case keys to camelCase", () => {
    const result = normalizeConfigKeys({
      default_model: "gpt-4",
      hide_tools: true,
      chat_timeout_secs: 30,
    }) as Record<string, unknown>;
    expect(result.defaultModel).toBe("gpt-4");
    expect(result.hideTools).toBe(true);
    expect(result.chatTimeoutSecs).toBe(30);
  });

  it("handles nested objects, arrays, and primitives", () => {
    const result = normalizeConfigKeys({
      simple_key: "value",
      nested_key: { inner_key: "inner" },
      array_key: [{ item_key: "item" }, "string", 42],
      level_one: { level_two: { level_three_key: "deep" } },
    }) as Record<string, unknown>;

    expect(result.simpleKey).toBe("value");
    expect((result.nestedKey as Record<string, unknown>).innerKey).toBe("inner");
    expect((result.arrayKey as Record<string, unknown>[])[0]!.itemKey).toBe("item");
    expect((result.arrayKey as unknown[])[1]).toBe("string");
    expect((result.arrayKey as unknown[])[2]).toBe(42);
    expect(((result.levelOne as Record<string, unknown>).levelTwo as Record<string, unknown>).levelThreeKey).toBe("deep");
  });

  it("returns primitives unchanged", () => {
    expect(normalizeConfigKeys("string")).toBe("string");
    expect(normalizeConfigKeys(42)).toBe(42);
    expect(normalizeConfigKeys(true)).toBe(true);
    expect(normalizeConfigKeys(null)).toBeNull();
    expect(normalizeConfigKeys(undefined)).toBeUndefined();
  });

  it("leaves profiles map keys verbatim (dashed profile names must survive and be found)", () => {
    const result = normalizeConfigKeys({
      profiles: { "front-desk": { model: "m", whitelist_tools: ["bash"] } },
    }) as Record<string, Record<string, Record<string, unknown>>>;
    expect(result.profiles!["front-desk"]).toBeDefined();
    expect(result.profiles!["frontDesk"]).toBeUndefined();
    // The entry's own keys still normalize like any config.
    expect(result.profiles!["front-desk"]!.whitelistTools).toEqual(["bash"]);
  });

  it("leaves env-object property names untouched (env var names must not be mangled)", () => {
    const result = normalizeConfigKeys({
      bash_tool: { bash_timeout_ms: 100, env: { http_proxy: "http://p", aws_secret_key: "s" } },
      mcp_servers: [{ name: "s", env: { some_token: "t", "MY-FLAG": "f" } }],
    }) as Record<string, unknown>;

    expect((result.bashTool as Record<string, unknown>).bashTimeoutMs).toBe(100);
    const bashEnv = (result.bashTool as Record<string, unknown>).env as Record<string, unknown>;
    expect(bashEnv.http_proxy).toBe("http://p");
    expect(bashEnv.aws_secret_key).toBe("s");
    const mcpEnv = ((result.mcpServers as Record<string, unknown>[])[0]!.env) as Record<string, unknown>;
    expect(mcpEnv.some_token).toBe("t");
    expect(mcpEnv["MY-FLAG"]).toBe("f");
  });

  it("keeps modelPricing model ids verbatim while normalizing each rate entry", () => {
    const result = normalizeConfigKeys({
      model_pricing: {
        "anthropic/claude-3.5-sonnet": { input: 3, cached_input: 0.3, output: 15 },
      },
    }) as Record<string, unknown>;

    expect(result.modelPricing).toEqual({
      "anthropic/claude-3.5-sonnet": { input: 3, cachedInput: 0.3, output: 15 },
    });
  });

  it("keeps services override keys verbatim so the raw-name lookup at extensions.ts finds them", () => {
    // `services` keys are raw manifest service names, read verbatim at
    // extensions.ts:642/:770. camelCasing "my-svc" to "myService" makes the
    // override lookup miss: the override is dropped and the "Multiple
    // extensions provide" warning fires instead.
    const result = normalizeConfigKeys({
      services: { "my-svc": "ext-b" },
    }) as Record<string, unknown>;

    expect(result.services).toEqual({ "my-svc": "ext-b" });

    // The false warning: two extensions provide the same dashed service, the
    // override picks one -- no warning may fire when the override is honored.
    const exts = [
      { name: "ext-a", loadOrder: 1, dependsOn: [], requires: {}, services: { "my-svc": ["do"] }, provides: [] },
      { name: "ext-b", loadOrder: 1, dependsOn: [], requires: {}, services: { "my-svc": ["do"] }, provides: [] },
    ] as unknown as Parameters<typeof resolveLoadOrder>[0];
    const warns: string[] = [];
    const hooks = createHooks();
    hooks.on("log", (data) => {
      const ev = data as LogEvent;
      if (ev.level === "warn") warns.push(ev.message);
    });
    initializeLogger({ hooks, minLevel: "warn", target: "none" });
    try {
      resolveLoadOrder(exts, result.services as Record<string, string>);
    } finally {
      resetLoggerForTesting();
    }
    expect(warns).toEqual([]);
  });

  it("handles empty object and arrays", () => {
    expect(normalizeConfigKeys({})).toEqual({});
    expect(normalizeConfigKeys([])).toEqual([]);
  });

  it("keeps the userGate pattern maps keyed verbatim (their keys are tool names, not config keys)", () => {
    // `userGate.tools` / `userGate.shellTools` match tools by GLOB. camelCasing
    // a pattern renames the tool it was written to reach -- "mcp__db__query"
    // became "mcp_Db_Query" once, and the operator's overlay read correctly in
    // the file while matching nothing at runtime. The block's own members and
    // each entry's fields normalize as usual.
    const result = normalizeConfigKeys({
      user_gate: {
        ask_timeout_secs: 5,
        tools: { "mcp__db__query": ["statement"], "srv-X_tool": ["body"] },
        shell_tools: { "mcp__ps__*": { shape: "argv", command_param: "command", args_param: "argv" } },
      },
    }) as Record<string, unknown>;

    const gate = result.userGate as Record<string, unknown>;
    expect(gate.askTimeoutSecs).toBe(5);
    expect(Object.keys(gate.tools as Record<string, unknown>)).toEqual(["mcp__db__query", "srv-X_tool"]);
    expect(gate.shellTools).toEqual({ "mcp__ps__*": { shape: "argv", commandParam: "command", argsParam: "argv" } });

    // The carve-out is the userGate block's, not a blanket rule for any object
    // named `tools` elsewhere in the config.
    const other = normalizeConfigKeys({ some_root: { tools: { mcp__db__query: true } } }) as Record<string, unknown>;
    expect(Object.keys(((other.someRoot as Record<string, unknown>).tools) as Record<string, unknown>)).toEqual([
      "mcp_Db_Query",
    ]);
  });
});

// ── modelPricing (opt-in cost display) ──────────────────────────────────────

describe("modelPricing resolution", () => {
  it("is null when unset, and reaches the config bag with model ids intact", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-pricing-cfg-"));
    try {
      const priced = path.join(dir, "priced.json");
      fs.writeFileSync(
        priced,
        JSON.stringify({
          model_pricing: { "anthropic/claude-3.5-sonnet": { input: 3, cached_input: 0.3, output: 15 } },
        }),
      );
      const cfg = await loadConfig(priced);
      expect(cfg.modelPricing).toEqual({
        "anthropic/claude-3.5-sonnet": { input: 3, cachedInput: 0.3, output: 15 },
      });
      expect(validateConfig({ modelPricing: cfg.modelPricing }).valid).toBe(true);

      const bare = path.join(dir, "bare.json");
      fs.writeFileSync(bare, JSON.stringify({ default_model: "m" }));
      expect((await loadConfig(bare)).modelPricing).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildAgentConfig", () => {
  const baseOpts = {
    cli: {},
    config: { providers: [], defaultModel: "test-model", hideTools: true, profilesPath: "./config/profiles" } as CoreConfigWithExtensions,
    configDir: "/tmp/test-config",
    providers: [],
    defaultModel: "qwen3.5-0.8b",
    profilesPath: "/tmp/test-config/profiles",
  };

  it("resolves basic config with all expected fields", async () => {
    const result = await buildAgentConfig(baseOpts);
    expect(result.model).toBe("test-model");
    expect(result.configDir).toBe("/tmp/test-config");
    expect(result.profileName).toBe("default");
    expect(typeof result.systemPromptTemplate).toBe("string");
    expect(result.systemPromptTemplate.length).toBeGreaterThan(0);
    expect(typeof result.profiles).toBe("object");
    expect(result.profiles).not.toBeNull();
    expect(typeof result.modelRegistry).toBe("object");
    expect(result.modelRegistry).not.toBeNull();
  });

  it("resolves model from CLI override", async () => {
    const result = await buildAgentConfig({ ...baseOpts, cli: { model: "cli-model" }, config: { ...baseOpts.config, defaultModel: "config-model" }, defaultModel: "default-model" });
    expect(result.model).toBe("cli-model");
  });

  it("resolves model from the HOTDOG_MODEL env var", async () => {
    // Regression: the env layers of the defaultModel schema must reach the
    // final resolved model, not just resolved.defaultModel.
    const original = process.env.HOTDOG_MODEL;
    process.env.HOTDOG_MODEL = "env-provider/env-model";
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: { ...baseOpts.config, defaultModel: "test-model" } as CoreConfigWithExtensions,
        defaultModel: null,
      });
      // The env layer sits above the config layer per the schema.
      expect(result.model).toBe("env-provider/env-model");
    } finally {
      if (original === undefined) delete process.env.HOTDOG_MODEL;
      else process.env.HOTDOG_MODEL = original;
    }
  });

  it("resolves model from provider default", async () => {
    const provider = { name: "test-provider", models: [{ name: "provider-model" }] };
    const result = await buildAgentConfig({
      ...baseOpts,
      cli: { provider: "test-provider" },
      config: { ...baseOpts.config, providers: [provider], defaultModel: "config-model" },
      providers: [provider],
      defaultModel: "default-model",
    });
    expect(result.activeProvider).toBe("test-provider");
  });

  it("resolves profile from config", async () => {
    const result = await buildAgentConfig({ ...baseOpts, config: { ...baseOpts.config, profile: "fixer" } });
    expect(result.profileName).toBe("fixer");
  });

  it("CLI profile overrides config profile", async () => {
    const result = await buildAgentConfig({
      ...baseOpts,
      cli: { profile: "explorer" },
      config: { ...baseOpts.config, profileName: "fixer" },
    });
    expect(result.profileName).toBe("explorer");
  });

  it("resolves hideTools and hideThinking from config", async () => {
    const result = await buildAgentConfig({
      ...baseOpts,
      config: { ...baseOpts.config, hideTools: false, hideThinking: true },
    });
    expect(result.hideTools).toBe(false);
    expect(result.hideThinking).toBe(true);
  });
});

describe("buildConfig", () => {
  it("resolves config directory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdog-config-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'defaults.json'), JSON.stringify({ providers: [], defaultModel: "test" }));
      fs.mkdirSync(path.join(tmpDir, 'profiles'));
      fs.writeFileSync(path.join(tmpDir, 'profiles', 'test.profile.md'), `---\nmodel: test\n---\nTest profile`);
      const result = await buildConfig({ configDir: tmpDir });
      expect(result.resolved).toBeDefined();
      expect(result.resolved.model).toBe('test');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when an explicitly supplied config dir does not exist", async () => {
    // A typo'd --config-dir must not silently discard the model/keys/providers
    // and surface later as a generic resolution failure.
    await expect(buildConfig({ configDir: '/nonexistent/path' })).rejects.toThrow(
      /explicitly requested/,
    );
  });

  it("accepts an explicit EMPTY config dir: the isolation pattern (pure defaults + flags)", async () => {
    // Existing dir, no defaults.json -- the wire-conformance harness runs this
    // shape on purpose. Isolation stays legal; only a missing dir is fatal.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdog-empty-config-'));
    try {
      const result = await buildConfig({ configDir: tmpDir });
      expect(result.resolved).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when HOTDOG_CONFIG_DIR points at a directory without defaults.json", async () => {
    const prev = process.env.HOTDOG_CONFIG_DIR;
    process.env.HOTDOG_CONFIG_DIR = '/nonexistent/env/path';
    try {
      await expect(buildConfig({})).rejects.toThrow(/explicitly requested/);
    } finally {
      if (prev === undefined) delete process.env.HOTDOG_CONFIG_DIR;
      else process.env.HOTDOG_CONFIG_DIR = prev;
    }
  });

  it("skipRemoteModelFetch builds static-only catalogs with zero network", async () => {
    // The remote-desktop seat (extension.json skipRemoteModelFetch): a
    // fetchModels provider must not fire /v1/models at boot -- offline, that
    // timeout is pure launch latency before a window that serves no model.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdog-skipmodels-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'defaults.json'),
        JSON.stringify({
          providers: [
            {
              name: "stubprov",
              url: "http://127.0.0.1:9/v1",
              fetchModels: true,
              models: [{ name: "static-one" }],
            },
          ],
        }),
      );
      const origFetch = globalThis.fetch;
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls++;
        throw new Error("stub: fetch must not run when skipped");
      }) as unknown as typeof fetch;
      try {
        const skipped = await buildConfig({ configDir: tmpDir }, undefined, {
          skipRemoteModelFetch: true,
        });
        expect(fetchCalls).toBe(0);
        expect(Object.keys(skipped.modelRegistry)).toContain("stubprov/static-one");
        expect(skipped.resolved.modelRegistry).toBe(skipped.modelRegistry);

        // Control: without the flag the same config DOES hit the network
        // (stub throws; buildModelRegistry swallows and keeps static models).
        await buildConfig({ configDir: tmpDir });
        expect(fetchCalls).toBeGreaterThan(0);
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges profile from file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdog-config-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'defaults.json'), JSON.stringify({ providers: [], defaultModel: "test" }));
      fs.mkdirSync(path.join(tmpDir, 'profiles'));
      fs.writeFileSync(path.join(tmpDir, 'profiles', 'fixer.profile.md'), `---\nrole: fixer\nwhitelistTools: [bash, read]\nmanager: true\n---\nFixer profile`);
      const result = await buildConfig({ configDir: tmpDir, profile: 'fixer' });
      expect(result.resolved.profileName).toBe('fixer');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("buildAgentConfig — workspaceRoots", () => {
  const baseOpts = {
    cli: {},
    config: { providers: [], defaultModel: "test-model", hideTools: true, profilesPath: "./config/profiles" } as CoreConfigWithExtensions,
    configDir: "/tmp/test-config",
    providers: [],
    defaultModel: "qwen3.5-0.8b",
    profilesPath: "/tmp/test-config/profiles",
  };

  it("defaults to the process CWD", async () => {
    const result = await buildAgentConfig(baseOpts);
    expect(result.workspaceRoots).toEqual([process.cwd()]);
  });

  it("honors workspace.paths from the config file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-ws-roots-"));
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: { ...baseOpts.config, workspace: { paths: [".", dir] } },
      });
      expect(result.workspaceRoots).toEqual([process.cwd(), dir]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy cwdBoundary when workspace.paths is absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-legacy-boundary-"));
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: { ...baseOpts.config, cwdBoundary: dir },
      });
      expect(result.workspaceRoots).toEqual([dir]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy workspaceRoot when cwdBoundary is absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-legacy-root-"));
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: { ...baseOpts.config, workspaceRoot: dir },
      });
      expect(result.workspaceRoots).toEqual([dir]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("workspace.paths takes precedence over legacy keys", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-paths-wins-"));
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: {
          ...baseOpts.config,
          cwdBoundary: dir,
          workspaceRoot: dir,
          workspace: { paths: ["."] },
        },
      });
      expect(result.workspaceRoots).toEqual([process.cwd()]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a non-array workspace.paths", async () => {
    await expect(
      buildAgentConfig({
        ...baseOpts,
        config: { ...baseOpts.config, workspace: { paths: "/somewhere" } },
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("drops a workspace path that does not exist but keeps the rest", async () => {
    const result = await buildAgentConfig({
      ...baseOpts,
      config: {
        ...baseOpts.config,
        workspace: { paths: ["/definitely/not/a/real/path", "."] },
      },
    });
    expect(result.workspaceRoots).toEqual([process.cwd()]);
  });

  it("rejects a workspace.paths where no entry exists", async () => {
    await expect(
      buildAgentConfig({
        ...baseOpts,
        config: {
          ...baseOpts.config,
          workspace: { paths: ["/definitely/not/a/real/path"] },
        },
      }),
    ).rejects.toThrow(ConfigError);
  });
});

describe("buildAgentConfig — workspaceDeny", () => {
  const baseOpts = {
    cli: {},
    config: { providers: [], defaultModel: "test-model", hideTools: true, profilesPath: "./config/profiles" } as CoreConfigWithExtensions,
    configDir: "/tmp/test-config",
    providers: [],
    defaultModel: "qwen3.5-0.8b",
    profilesPath: "/tmp/test-config/profiles",
  };

  it("defaults to the built-in deny list", async () => {
    const result = await buildAgentConfig(baseOpts);
    expect(result.workspaceDeny).toEqual([
      ".ssh",
      ".config",
      ".git",
      ".aws",
      ".azure",
      ".docker",
      ".gnupg",
      ".kube",
      ".*profile",
      ".*rc",
      "*.local*",
      ".env*",
      "!.env.example",
    ]);
  });

  it("honors workspace.deny from the config file", async () => {
    const result = await buildAgentConfig({
      ...baseOpts,
      config: { ...baseOpts.config, workspace: { deny: [".ssh"] } },
    });
    expect(result.workspaceDeny).toEqual([".ssh"]);
  });

  it("resolves workspace.deny alongside workspace.paths", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotdog-ws-deny-"));
    try {
      const result = await buildAgentConfig({
        ...baseOpts,
        config: {
          ...baseOpts.config,
          workspace: { paths: [dir], deny: [] },
        },
      });
      expect(result.workspaceRoots).toEqual([dir]);
      // Explicit empty array is an opt-out, not a fall-back to the default.
      expect(result.workspaceDeny).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
