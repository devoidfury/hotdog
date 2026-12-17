import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import {
  resolveKey,
  resolveAll,
  CONFIG_SCHEMA as CONFIG_KEYS,
  type ResolutionContext,
} from "@core/config/schema-loader.ts";
import { loadConfig } from "@core/config/index.ts";
import { uploadLimits } from "@core/config/upload-limits.ts";
import { ConfigError } from "@core/error.ts";

// ── CONFIG_KEYS schema ───────────────────────────────────────────────────

describe("CONFIG_KEYS schema", () => {
  const baseContext: ResolutionContext = {
    cli: {},
    config: {},
    provider: null,
    profile: null,
    profileName: "default",
    profilesPath: "./config/profiles",
  };

  it("timeout schemas reject negatives via minimum: 0 and fall through to the default", () => {
    expect(resolveKey("chatTimeout", CONFIG_KEYS.chatTimeout, { ...baseContext, cli: { chatTimeout: -5 } })).toBe(600);
    expect(resolveKey("healthCheckTimeout", CONFIG_KEYS.healthCheckTimeout, { ...baseContext, config: { healthCheckTimeoutSecs: -1 } })).toBe(5);
    expect(resolveKey("streamIdleTimeout", CONFIG_KEYS.streamIdleTimeout, { ...baseContext, config: { streamIdleTimeoutSecs: -3 } })).toBe(240);
    // Positive values still resolve normally.
    expect(resolveKey("chatTimeout", CONFIG_KEYS.chatTimeout, { ...baseContext, cli: { chatTimeout: 30 } })).toBe(30);
  });

  it("baseUrl resolves with correct priority: provider > cli > config > env > default", () => {
    // Provider wins
    let context: ResolutionContext = {
      ...baseContext,
      provider: { name: "test", models: [], url: "http://provider" },
      cli: { aiUrl: "http://cli" },
      config: { aiUrl: "http://config" },
    };
    expect(resolveKey("baseUrl", CONFIG_KEYS.baseUrl, context)).toBe("http://provider");

    // CLI when no provider
    context = { ...baseContext, cli: { aiUrl: "http://cli" } };
    expect(resolveKey("baseUrl", CONFIG_KEYS.baseUrl, context)).toBe("http://cli");

    // Config when no provider or cli
    context = { ...baseContext, config: { aiUrl: "http://config" } };
    expect(resolveKey("baseUrl", CONFIG_KEYS.baseUrl, context)).toBe("http://config");
  });

  it("apiKey resolves with correct priority including env fallback", () => {
    // HOTDOG_API_KEY outranks AI_API_KEY in the schema, so it must be cleared
    // for the env-fallback leg to actually exercise AI_API_KEY. Deliberately
    // not restored: tests must set the env they depend on, not inherit one.
    delete process.env.HOTDOG_API_KEY;
    process.env.AI_API_KEY = "env-key";
    try {
      // Provider wins
      let context: ResolutionContext = {
        ...baseContext,
        provider: { name: "test", models: [], apiKey: "provider-key" },
        cli: { apiKey: "cli-key" },
        config: { apiKey: "config-key" },
      };
      expect(resolveKey("apiKey", CONFIG_KEYS.apiKey, context)).toBe("provider-key");

      // Env as fallback
      context = { ...baseContext };
      expect(resolveKey("apiKey", CONFIG_KEYS.apiKey, context)).toBe("env-key");
    } finally {
      delete process.env.AI_API_KEY;
      // Not restoring HOTDOG_API_KEY: a leaked ambient key makes later
      // env-fallback assertions order-dependent. Tests must set what they need.
    }
  });

  it("envScrubbing: default true, config file boolean, the disable flag overrides both", () => {
    // The layer chain is cli(disableEnvScrubbing, falsy cast) > config(envScrubbing)
    // > default true (owner ruling 2026-11-11: the key became file-configurable).
    expect(CONFIG_KEYS.envScrubbing!.layers!.map((l) => [l.source ?? "default", l.key])).toEqual([
      ["cli", "disableEnvScrubbing"],
      ["config", "envScrubbing"],
      ["default", undefined],
    ]);
    // 1. No flag, no file value -> the default.
    expect(resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, baseContext)).toBe(true);
    // 2. No flag, file false -> the file is effective, read under the PLAIN name
    //    and NOT re-inverted (the inversion lives only in the cli layer's cast).
    expect(resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, { ...baseContext, config: { envScrubbing: false } })).toBe(false);
    expect(resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, { ...baseContext, config: { envScrubbing: true } })).toBe(true);
    // 3. Flag present -> false, whatever the file says (falsy cast on the
    //    INVERTED parse key; a false-valued layer is still a SET value).
    expect(
      resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, { ...baseContext, cli: { disableEnvScrubbing: true } }),
    ).toBe(false);
    expect(
      resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, {
        ...baseContext,
        cli: { disableEnvScrubbing: true },
        config: { envScrubbing: true },
      }),
    ).toBe(false);
    // resolveAll (the startup chain) agrees with the single-key walk.
    expect(resolveAll(CONFIG_KEYS, { ...baseContext, config: { envScrubbing: false } }).envScrubbing).toBe(false);
  });

  it("hideTools respects cli and config flags", () => {
    // --show-tools sets showTools=true -> cast falsy -> hideTools=false
    expect(resolveKey("hideTools", CONFIG_KEYS.hideTools, { ...baseContext, cli: { showTools: true } })).toBe(false);
    // --hide-tools sets hideTools=true
    expect(resolveKey("hideTools", CONFIG_KEYS.hideTools, { ...baseContext, cli: { hideTools: true } })).toBe(true);
    // CLI wins over config
    expect(resolveKey("hideTools", CONFIG_KEYS.hideTools, { ...baseContext, cli: { hideTools: true }, config: { hideTools: false } })).toBe(true);
  });

  it("showTokenUse respects cli.tokens and config", () => {
    expect(resolveKey("showTokenUse", CONFIG_KEYS.showTokenUse, { ...baseContext, cli: { tokens: true } })).toBe(true);
    expect(resolveKey("showTokenUse", CONFIG_KEYS.showTokenUse, { ...baseContext, config: { showTokenUse: true } })).toBe(true);
    // CLI overrides config
    expect(resolveKey("showTokenUse", CONFIG_KEYS.showTokenUse, {
      ...baseContext,
      cli: { tokens: true },
      config: { showTokenUse: false },
    })).toBe(true);
  });

  it("toolCallDisplayFormat falls back to the legacy toolfmt config key", () => {
    // New config key wins when both are present
    expect(resolveKey("toolCallDisplayFormat", CONFIG_KEYS.toolCallDisplayFormat, {
      ...baseContext,
      config: { toolCallDisplayFormat: "new", toolfmt: "legacy" },
    })).toBe("new");
    // Legacy key applies when the new key is absent (pre-rename config files)
    expect(resolveKey("toolCallDisplayFormat", CONFIG_KEYS.toolCallDisplayFormat, {
      ...baseContext,
      config: { toolfmt: "legacy" },
    })).toBe("legacy");
    // CLI flag wins over both config spellings
    expect(resolveKey("toolCallDisplayFormat", CONFIG_KEYS.toolCallDisplayFormat, {
      ...baseContext,
      cli: { toolfmt: "cli" },
      config: { toolCallDisplayFormat: "new", toolfmt: "legacy" },
    })).toBe("cli");
    // Unset resolves to undefined: the schema carries NO default, so a CLI
    // sink can tell "user chose a template" from "nothing chosen" and apply
    // its own default cue (the ` 🔧 {} {}` wrench line) in between.
    expect(resolveKey("toolCallDisplayFormat", CONFIG_KEYS.toolCallDisplayFormat, baseContext)).toBeUndefined();
  });

  it("timeouts resolve with correct fallback", () => {
    expect(resolveKey("chatTimeout", CONFIG_KEYS.chatTimeout, { ...baseContext, cli: { chatTimeout: 300 } })).toBe(300);
    expect(resolveKey("chatTimeout", CONFIG_KEYS.chatTimeout, { ...baseContext, config: { chatTimeoutSecs: 900 } })).toBe(900);
    expect(resolveKey("chatTimeout", CONFIG_KEYS.chatTimeout, baseContext)).toBe(600);

    // Health-check timeout: config key (loadConfig normalizes snake_case to
    // camelCase before resolution), default 5
    expect(resolveKey("healthCheckTimeout", CONFIG_KEYS.healthCheckTimeout, { ...baseContext, config: { healthCheckTimeoutSecs: 7 } })).toBe(7);
    expect(resolveKey("healthCheckTimeout", CONFIG_KEYS.healthCheckTimeout, baseContext)).toBe(5);

    // Provider-pool health sweep interval: config key, default 30; 0 is a
    // real value (disables the interval), not skipped to the default
    expect(resolveKey("providerHealthCheckIntervalSecs", CONFIG_KEYS.providerHealthCheckIntervalSecs, { ...baseContext, config: { providerHealthCheckIntervalSecs: 7 } })).toBe(7);
    expect(resolveKey("providerHealthCheckIntervalSecs", CONFIG_KEYS.providerHealthCheckIntervalSecs, baseContext)).toBe(30);
    expect(resolveKey("providerHealthCheckIntervalSecs", CONFIG_KEYS.providerHealthCheckIntervalSecs, { ...baseContext, config: { providerHealthCheckIntervalSecs: 0 } })).toBe(0);
  });

  it("contextLimit resolves from config, defaulting to 128000", () => {
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, baseContext)).toBe(128000);
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, { ...baseContext, config: { contextLimit: 32000 } })).toBe(32000);
    // Non-numeric config values fall through to the default
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, { ...baseContext, config: { contextLimit: "not-a-number" } })).toBe(128000);
  });

});

describe("Phase 2: Complex values", () => {
  const baseContext: ResolutionContext = {
    cli: {},
    config: {},
    provider: null,
    profile: null,
    profileName: "default",
    profilesPath: "./config/profiles",
  };

  describe("theme", () => {
    it("defaults to 'dark' and resolves with trim", () => {
      expect(resolveKey("theme", CONFIG_KEYS.theme, baseContext)).toBe("dark");
      expect(resolveKey("theme", CONFIG_KEYS.theme, { ...baseContext, cli: { theme: "  light  " } })).toBe("light");
    });

    it("falls through empty values to next layer", () => {
      expect(resolveKey("theme", CONFIG_KEYS.theme, {
        ...baseContext,
        cli: { theme: "  " },
        config: { theme: "nord" },
      })).toBe("nord");
    });
  });

  describe("noLog", () => {
    it("defaults to false and respects cli flag", () => {
      expect(resolveKey("noLog", CONFIG_KEYS.noLog, baseContext)).toBe(false);
      expect(resolveKey("noLog", CONFIG_KEYS.noLog, { ...baseContext, cli: { noLog: true } })).toBe(true);
    });

    it("resolves from HOTDOG_LOG env with falsy cast", () => {
      process.env.HOTDOG_LOG = "false";
      try {
        expect(resolveKey("noLog", CONFIG_KEYS.noLog, baseContext)).toBe(true);
      } finally {
        delete process.env.HOTDOG_LOG;
      }

      process.env.HOTDOG_LOG = "true";
      try {
        expect(resolveKey("noLog", CONFIG_KEYS.noLog, baseContext)).toBe(false);
      } finally {
        delete process.env.HOTDOG_LOG;
      }
    });

    it("resolves from HOTDOG_NO_LOG env", () => {
      process.env.HOTDOG_NO_LOG = "1";
      try {
        expect(resolveKey("noLog", CONFIG_KEYS.noLog, baseContext)).toBe(true);
      } finally {
        delete process.env.HOTDOG_NO_LOG;
      }
    });
  });

  describe("hideThinking", () => {
    it("defaults to false and respects cli/config", () => {
      expect(resolveKey("hideThinking", CONFIG_KEYS.hideThinking, baseContext)).toBe(false);
      expect(resolveKey("hideThinking", CONFIG_KEYS.hideThinking, { ...baseContext, cli: { hideThinking: true } })).toBe(true);
      expect(resolveKey("hideThinking", CONFIG_KEYS.hideThinking, { ...baseContext, config: { hideThinking: true } })).toBe(true);
    });
  });

  describe("useColors", () => {
    it("defaults to true and respects noColors/colors flags", () => {
      expect(resolveKey("useColors", CONFIG_KEYS.useColors, baseContext)).toBe(true);
      expect(resolveKey("useColors", CONFIG_KEYS.useColors, { ...baseContext, cli: { noColors: true } })).toBe(false);
      expect(resolveKey("useColors", CONFIG_KEYS.useColors, { ...baseContext, cli: { colors: false } })).toBe(false);
    });

    it("passes color palette object through from config", () => {
      const context: ResolutionContext = { ...baseContext, config: { colors: { thinking: "cyan" } } };
      expect(resolveKey("useColors", CONFIG_KEYS.useColors, context)).toEqual({ thinking: "cyan" });
    });
  });

});

describe("integration: resolveAll with CONFIG_KEYS", () => {
  it("produces complete resolved object with correct priorities", () => {
    const context: ResolutionContext = {
      cli: {
        url: "http://cli-url",
        apiKey: "cli-key",
        hideTools: false,
        tokens: true,
        chatTimeout: 300,
        sessionId: "test-session",
        compactDebug: true,
        theme: "  light  ",
        noLog: true,
        hideThinking: false,
        noColors: true,
      },
      config: {
        aiUrl: "http://config-url",
        apiKey: "config-key",
        toolCallDisplayFormat: "config-tool",
        toolOutputFmt: "config-output",
        chatTimeoutSecs: 900,
        promptsPath: "/config/prompts",
        compactDebug: false,
        hideTools: false,
        showTokenUse: false,
        theme: "nord",
        noLog: false,
        hideThinking: true,
        colors: { thinking: "cyan" },
      },
      provider: { name: "test", models: [], url: "http://provider-url", apiKey: "provider-key" },
      profile: {
        name: "test",
        description: "test",
        body: "",
        model: null,
        blacklistTools: [],
        whitelistTools: null,
        manager: false,
        visibleWorker: false,
      },
      profileName: "default",
      profilesPath: "./config/profiles",
    };

    const result = resolveAll(CONFIG_KEYS, context);

    // Provider wins for baseUrl and apiKey
    expect(result.baseUrl).toBe("http://provider-url");
    expect(result.apiKey).toBe("provider-key");

    // CLI wins for flags
    expect(result.hideTools).toBe(false);
    expect(result.showTokenUse).toBe(true);
    expect(result.compactDebug).toBe(true);

    // CLI wins for timeouts and paths
    expect(result.chatTimeout).toBe(300);
    expect(result.sessionId).toBe("test-session");

    // Display-format config key (UI sinks read `resolved.toolCallDisplayFormat`)
    expect(result.toolCallDisplayFormat).toBe("config-tool");

    // Phase 2: Complex values
    expect(result.theme).toBe("light");
    expect(result.noLog).toBe(true);
    expect(result.hideThinking).toBe(false);
    expect(result.useColors).toBe(false);
  });

  it("respects defaults when no values provided", () => {
    const context: ResolutionContext = {
      cli: {},
      config: {},
      provider: null,
      profile: null,
      profileName: "default",
      profilesPath: "./config/profiles",
    };

    const result = resolveAll(CONFIG_KEYS, context);

    expect(result.theme).toBe("dark");
    expect(result.noLog).toBe(false);
    expect(result.hideThinking).toBe(false);
    expect(result.useColors).toBe(true);
    expect(result.contextLimit).toBe(128000);
  });
});

// ── Tool execution plane keys ────────────────

describe("toolExec / execFence", () => {
  const baseContext: ResolutionContext = {
    cli: {},
    config: {},
    provider: null,
    profile: null,
    profileName: "default",
    profilesPath: "./config/profiles",
  };

  it("ships the plane on: toolExec defaults to worker, execFence to probe", () => {
    expect(resolveKey("toolExec", CONFIG_KEYS.toolExec, baseContext)).toBe("worker");
    expect(resolveKey("execFence", CONFIG_KEYS.execFence, baseContext)).toBe("probe");
  });

  it("resolves layers cli > config for both keys", () => {
    expect(resolveKey("toolExec", CONFIG_KEYS.toolExec, { ...baseContext, config: { toolExec: "inline" } })).toBe("inline");
    expect(resolveKey("toolExec", CONFIG_KEYS.toolExec, { ...baseContext, cli: { toolExec: "inline" }, config: { toolExec: "worker" } })).toBe("inline");
    expect(resolveKey("execFence", CONFIG_KEYS.execFence, { ...baseContext, config: { execFence: "off" } })).toBe("off");
    expect(resolveKey("execFence", CONFIG_KEYS.execFence, { ...baseContext, cli: { execFence: "off" }, config: { execFence: "probe" } })).toBe("off");
  });
});

// ── Core numeric bounds (minimum fall-through) ─────────────────────────

describe("core numeric minimums", () => {
  const baseContext: ResolutionContext = {
    cli: {},
    config: {},
    provider: null,
    profile: null,
    profileName: "default",
    profilesPath: "./config/profiles",
  };

  it("maxIterations: negative CLI/config falls through to the default; 1 is legal", () => {
    expect(resolveKey("maxIterations", CONFIG_KEYS.maxIterations, { ...baseContext, cli: { maxIterations: -1 } })).toBe(1000);
    expect(resolveKey("maxIterations", CONFIG_KEYS.maxIterations, { ...baseContext, config: { maxIterations: -5 } })).toBe(1000);
    expect(resolveKey("maxIterations", CONFIG_KEYS.maxIterations, { ...baseContext, cli: { maxIterations: 1 } })).toBe(1);
  });

  it("maxToolCallsPerIteration: negative falls through; 0 is the no-tools posture", () => {
    expect(resolveKey("maxToolCallsPerIteration", CONFIG_KEYS.maxToolCallsPerIteration, { ...baseContext, config: { maxToolCallsPerIteration: -3 } })).toBe(10);
    expect(resolveKey("maxToolCallsPerIteration", CONFIG_KEYS.maxToolCallsPerIteration, { ...baseContext, config: { maxToolCallsPerIteration: 0 } })).toBe(0);
  });

  it("contextLimit: negatives and zero fall through (0 poisons the compaction math)", () => {
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, { ...baseContext, config: { contextLimit: -5 } })).toBe(128000);
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, { ...baseContext, config: { contextLimit: "0" } })).toBe(128000);
    expect(resolveKey("contextLimit", CONFIG_KEYS.contextLimit, { ...baseContext, config: { contextLimit: 8192 } })).toBe(8192);
  });

  it("maxEmptyRetries: negative falls through; 0 means no retries", () => {
    expect(resolveKey("maxEmptyRetries", CONFIG_KEYS.maxEmptyRetries, { ...baseContext, config: { maxEmptyRetries: -1 } })).toBe(1);
    expect(resolveKey("maxEmptyRetries", CONFIG_KEYS.maxEmptyRetries, { ...baseContext, config: { maxEmptyRetries: 0 } })).toBe(0);
  });

  it("taskLanesPerProvider is deliberately unbounded: below 1 means unlimited", () => {
    // makeLaneCaps normalizes <1 to POSITIVE_INFINITY; a bound here would
    // break the documented "unlimited" knob.
    expect(resolveKey("taskLanesPerProvider", CONFIG_KEYS.taskLanesPerProvider, { ...baseContext, config: { taskLanesPerProvider: 0 } })).toBe(0);
  });
});

// ── Root upload ceilings (uploadLimits + legacy fileAttachment alias) ────

describe("uploadLimits", () => {
  const baseContext: ResolutionContext = {
    cli: {},
    config: {},
    provider: null,
    profile: null,
    profileName: "default",
    profilesPath: "./config/profiles",
  };

  const DEFAULTS = { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 };

  it("resolves the schema defaults with no config at all", () => {
    expect(resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, baseContext)).toEqual(DEFAULTS);
  });

  it("legacy fileAttachment.* keys alias in, per-field, siblings stay default", () => {
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { fileAttachment: { maxFileSize: 123 } },
      }),
    ).toEqual({ ...DEFAULTS, maxFileSize: 123 });
  });

  it("root uploadLimits wins per-field over the legacy alias", () => {
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: {
          uploadLimits: { maxFileSize: 5 },
          fileAttachment: { maxFileSize: 999, maxFiles: 3 },
        },
      }),
    ).toEqual({ ...DEFAULTS, maxFileSize: 5, maxFiles: 3 });
  });

  it("casts numeric strings from either layer; junk falls through to the next", () => {
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxFiles: "20" }, fileAttachment: { maxFileSize: "42" } },
      }),
    ).toEqual({ ...DEFAULTS, maxFileSize: 42, maxFiles: 20 });

    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxFileSize: "abc" }, fileAttachment: { maxFileSize: 7 } },
      }),
    ).toEqual({ ...DEFAULTS, maxFileSize: 7 });
  });

  it("schema minimum: negative values fall through like a failed cast", () => {
    // Negative at the top layer falls through to the alias layer
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxFileSize: -5 }, fileAttachment: { maxFileSize: 7 } },
      }),
    ).toEqual({ ...DEFAULTS, maxFileSize: 7 });

    // Negative at every layer lands on the default
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxFiles: -1 }, fileAttachment: { maxFiles: -2 } },
      }),
    ).toEqual(DEFAULTS);

    // The legacy alias is bounds-checked too: a negative fileAttachment value
    // must NOT alias in
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { fileAttachment: { maxFileSize: -5 } },
      }),
    ).toEqual(DEFAULTS);

    // Negative numeric string is rejected after the cast
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxImageSize: "-1" } },
      }),
    ).toEqual(DEFAULTS);

    // Boundary: exactly at the minimum passes; 0 is a coherent "reject all"
    expect(
      resolveKey("uploadLimits", CONFIG_KEYS.uploadLimits, {
        ...baseContext,
        config: { uploadLimits: { maxFiles: 0 } },
      }),
    ).toEqual({ ...DEFAULTS, maxFiles: 0 });
  });

  it("the accessor hands out resolved values and fails loud when resolution never ran", () => {
    // The upload path (websocket SEND, file-attachment @refs) enforces these
    // numbers; a resolved bag without them means sizes would be compared
    // against undefined, so the accessor throws instead of papering over.
    const core = { resolved: { uploadLimits: { ...DEFAULTS } } } as any;
    expect(uploadLimits(core)).toEqual(DEFAULTS);
    expect(() => uploadLimits({} as any)).toThrow(ConfigError);
    expect(() => uploadLimits({ resolved: {} } as any)).toThrow(ConfigError);
    // Partial garbage (post-cast values missing) must throw too: the schema
    // guarantees the shape, a hand-built core bag that lacks it is a bug.
    expect(() => uploadLimits({ resolved: { uploadLimits: { maxFiles: 1 } } } as any)).toThrow(ConfigError);
    // The message echoes the offending value so the diagnosis points at the
    // config (e.g. uploadLimits given a string), not at resolveAll.
    expect(() => uploadLimits({ resolved: { uploadLimits: "nope" } } as any)).toThrow(/got "nope"/);
  });
});

// ── envScrubbing through the REAL loader (owner ruling 2026-11-11: the key is
//    file-configurable; --disable-env-scrubbing overrides the file) ──────────

describe("envScrubbing resolves from the config file bytes", () => {
  const dirs: string[] = [];
  function cfgWith(text: string): string {
    const dir = mkdtempSync(join(TMP_PARENT, "hotdog-envscrub-cfg-"));
    dirs.push(dir);
    writeFileSync(join(dir, "defaults.json"), text);
    return join(dir, "defaults.json");
  }
  const context = (config: Record<string, unknown>, cli: Record<string, unknown> = {}): ResolutionContext => ({
    cli,
    config: config as never,
    configDir: ".",
  });

  afterAll(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("the three precedence rows, read through loadConfig with the bytes untouched", async () => {
    // Row 1: file false, no flag -> false (the file decides; the value is read
    // under the plain key and NOTHING re-inverts it).
    const offFile = cfgWith('{\n  "envScrubbing": false\n}\n');
    const offText = readFileSync(offFile, "utf-8");
    let resolved = resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, context(await loadConfig(offFile) as never));
    expect(resolved).toBe(false);
    // Row 2: file true, no flag -> true.
    const onFile = cfgWith('{\n  "envScrubbing": true\n}\n');
    resolved = resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, context(await loadConfig(onFile) as never));
    expect(resolved).toBe(true);
    // Row 3: file true + the flag (the INVERTED parse key) -> false: flag beats file.
    resolved = resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, context(await loadConfig(onFile) as never, { disableEnvScrubbing: true }));
    expect(resolved).toBe(false);
    // No file value at all -> the schema default, and the resolveAll chain agrees.
    const bareFile = cfgWith('{\n  "theme": "dark"\n}\n');
    const bare = await loadConfig(bareFile);
    expect(resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, context(bare as never))).toBe(true);
    expect(resolveAll(CONFIG_KEYS, context(bare as never)).envScrubbing).toBe(true);
    // bytes-exact: resolution reads, it never rewrites (the panel is the writer).
    expect(readFileSync(offFile, "utf-8")).toBe(offText);
  });

  it("the kebab/snake spellings normalize onto the same key (loader semantics)", async () => {
    const file = cfgWith('{\n  "env-scrubbing": false\n}\n');
    const cfg = await loadConfig(file);
    expect(resolveKey("envScrubbing", CONFIG_KEYS.envScrubbing, context(cfg as never))).toBe(false);
  });
});

// ── The revived trio through the REAL loader (B0 inert-key fix): maxRetries,
//    toolRetryDelay and taskProfile gained config layers; the file bytes now
//    decide what resolution returns ──────────────────────────────────────────

describe("maxRetries / toolRetryDelay / taskProfile resolve from the config file bytes", () => {
  const dirs: string[] = [];
  function cfgWith(text: string): string {
    const dir = mkdtempSync(join(TMP_PARENT, "hotdog-revived-cfg-"));
    dirs.push(dir);
    writeFileSync(join(dir, "defaults.json"), text);
    return join(dir, "defaults.json");
  }
  const context = (config: Record<string, unknown>, cli: Record<string, unknown> = {}): ResolutionContext => ({
    cli,
    config: config as never,
    configDir: ".",
  });

  afterAll(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("the layer chains are spelled as the design pins them (config layer BEFORE the default)", () => {
    // CONFIG_SCHEMA arrives COMPILED (cast:"number" becomes the cast fn), so
    // the chains are pinned as [source, key] pairs + the compiled cast, the
    // way the envScrubbing pin reads them.
    expect(CONFIG_KEYS.maxRetries!.layers!.map((l) => [l.source ?? "default", l.key])).toEqual([
      ["config", "maxRetries"],
      ["default", undefined],
    ]);
    expect(typeof CONFIG_KEYS.maxRetries!.layers?.[0]?.cast).toBe("function");
    expect(CONFIG_KEYS.maxRetries!.minimum).toBe(0);
    expect(CONFIG_KEYS.maxRetries!.maximum).toBe(50);
    expect(CONFIG_KEYS.toolRetryDelay!.layers!.map((l) => [l.source ?? "default", l.key])).toEqual([
      ["config", "toolRetryDelay"],
      ["default", undefined],
    ]);
    expect(typeof CONFIG_KEYS.toolRetryDelay!.layers?.[0]?.cast).toBe("function");
    expect(CONFIG_KEYS.toolRetryDelay!.minimum).toBe(0);
    expect(CONFIG_KEYS.taskProfile!.layers!.map((l) => [l.source ?? "default", l.key])).toEqual([
      ["config", "taskProfile"],
      ["default", undefined],
    ]);
  });

  it("absent file entries resolve to the defaults (5 / 1 / task-default)", async () => {
    const cfg = await loadConfig(cfgWith('{\n  "theme": "dark"\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(5);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(1);
    expect(resolveKey("taskProfile", CONFIG_KEYS.taskProfile, context(cfg))).toBe("task-default");
    const all = resolveAll(CONFIG_KEYS, context(cfg));
    expect(all.maxRetries).toBe(5);
    expect(all.toolRetryDelay).toBe(1);
    expect(all.taskProfile).toBe("task-default");
  });

  it("file numbers resolve; a numeric STRING casts to the number; junk and NEGATIVES fall through to the default", async () => {
    // Numbers and the cast:"number" leg (a numeric string becomes the number).
    let cfg = await loadConfig(cfgWith('{\n  "maxRetries": 2,\n  "toolRetryDelay": 0.25,\n  "taskProfile": "task-fast"\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(2);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(0.25);
    expect(resolveKey("taskProfile", CONFIG_KEYS.taskProfile, context(cfg))).toBe("task-fast");
    cfg = await loadConfig(cfgWith('{\n  "maxRetries": "3",\n  "toolRetryDelay": "2.5"\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(3);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(2.5);
    // Junk strings fail the cast and negative values fail minimum:0 bounds --
    // documented loader posture: bounds on a NON-default layer behave like a
    // failed cast (skip the layer, let the next speak, schema-loader.ts
    // resolveKey), so both land on the trusted default.
    cfg = await loadConfig(cfgWith('{\n  "maxRetries": "lots",\n  "toolRetryDelay": -1\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(5);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(1);
    cfg = await loadConfig(cfgWith('{\n  "maxRetries": -1,\n  "toolRetryDelay": -0.5\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(5);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(1);
  });

  it("maxRetries past the maximum:50 bound falls through to the default; the boundary passes", async () => {
    // Bound failure skips the layer; the trusted default speaks (schema-loader).
    let cfg = await loadConfig(cfgWith('{\n  "maxRetries": 1000\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(5);
    cfg = await loadConfig(cfgWith('{\n  "maxRetries": 50\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(50);
  });

  it("EXPLICIT ZERO resolves as zero (bounds keep 0 legitimate; the consumers' ?? doctrine preserves it)", async () => {
    // 0 is a real setting ("no retries" / "retry without waiting"), NOT unset:
    // the bounds leg accepts it (0 < minimum 0 is false) and resolveKey ships
    // the number itself. Consumers read resolved.* through ??-preserving reads
    // (main.ts createLlmClient `resolved?.maxRetries ?? default` keeps 0 --
    // pinned live in tests/core/main.test.ts "a falsy resolved maxRetries (0)
    // survives"; agent-factory.ts copies resolved.maxRetries/toolRetryDelay
    // straight into the agent config, 0 included).
    const cfg = await loadConfig(cfgWith('{\n  "maxRetries": 0,\n  "toolRetryDelay": 0\n}\n')) as never;
    expect(resolveKey("maxRetries", CONFIG_KEYS.maxRetries, context(cfg))).toBe(0);
    expect(resolveKey("toolRetryDelay", CONFIG_KEYS.toolRetryDelay, context(cfg))).toBe(0);
    const all = resolveAll(CONFIG_KEYS, context(cfg));
    expect(all.maxRetries).toBe(0);
    expect(all.toolRetryDelay).toBe(0);
  });

  it("the trio is no longer default-only: notFileResolvable semantics (config layer present)", async () => {
    // A file value that only the config layer can read: if the layer were
    // missing (the old shape) these would resolve to the defaults regardless.
    const cfg = await loadConfig(cfgWith('{\n  "maxRetries": 9,\n  "toolRetryDelay": 8,\n  "taskProfile": "task-x"\n}\n')) as never;
    expect(resolveAll(CONFIG_KEYS, context(cfg))).toMatchObject({
      maxRetries: 9,
      toolRetryDelay: 8,
      taskProfile: "task-x",
    });
  });

  it("temperature and prompt are RETIRED: the schema carries neither, resolution answers undefined", async () => {
    // The keys left core.config.json for REMOVED_KEYS tombstones (rescue.ts);
    // resolution cannot see them any more even when the file still carries them.
    expect(CONFIG_KEYS.temperature).toBeUndefined();
    expect(CONFIG_KEYS.prompt).toBeUndefined();
    const cfg = await loadConfig(cfgWith('{\n  "temperature": 0.7,\n  "prompt": "> "\n}\n')) as never;
    expect((cfg as Record<string, unknown>).temperature).toBe(0.7); // loadConfig keeps unknown bytes
    const all = resolveAll(CONFIG_KEYS, context(cfg));
    expect(all.temperature).toBeUndefined();
    expect(all.prompt).toBeUndefined();
  });
});
