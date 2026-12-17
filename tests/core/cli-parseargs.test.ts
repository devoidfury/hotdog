// Tests for cli.js parseArgs() and generateHelpText().

import { describe, it, expect } from "bun:test";
import { parseArgs, generateHelpText } from "@core/cli.ts";

function withArgs(args: string[], fn: () => void) {
  const origArgv = process.argv;
  process.argv = ["bun", "hotdog", ...args];
  try {
    fn();
  } finally {
    process.argv = origArgv;
  }
}

describe("parseArgs", () => {
  // Hardcoded in cli.ts STRUCTURAL_FLAGS; parse without a registry.
  const structuralFlagTests = [
    { long: "--config", short: "-f", resultKey: "config", value: "/path/to/config.json" },
    { long: "--model", short: "-m", resultKey: "model", value: "gpt-4" },
    { long: "--ai-url", short: null, resultKey: "aiUrl", value: "http://localhost:8080" },
    { long: "--api-key", short: null, resultKey: "apiKey", value: "secret-key" },
  ];

  // Config-value flags: declared in core.config.json cliFlag entries, so they
  // are only known through a ConfigRegistry (without one they are fatal
  // unknown flags, like --session-id).
  const schemaFlagTests = [
    { long: "--profile", short: null, resultKey: "profile", value: "explorer" },
    { long: "--provider", short: null, resultKey: "provider", value: "openai" },
    { long: "--system-prompt-template", short: null, resultKey: "systemPromptTemplate", value: "/path/to/template.md" },
  ];

  const schemaFlagRegistry = {
    buildDefaults: () => ({}),
    getCliFlags: () => schemaFlagTests.map((t) => ({ long: t.long, type: "string", description: "" })),
  } as any;

  const numericFlagRegistry = {
    buildDefaults: () => ({}),
    getCliFlags: () => [
      { long: "--max-iterations", type: "number", description: "" },
      { long: "--max-steps", type: "int", description: "" },
    ],
  } as any;

  for (const { long, short, resultKey, value } of structuralFlagTests) {
    it(`parses ${long} flag`, () => {
      withArgs([long, value], () => {
        expect(parseArgs()[resultKey]).toBe(value);
      });
    });

    if (short) {
      it(`parses ${short} short flag for ${long}`, () => {
        withArgs([short, value], () => {
          expect(parseArgs()[resultKey]).toBe(value);
        });
      });
    }
  }

  for (const { long, resultKey, value } of schemaFlagTests) {
    it(`parses ${long} flag (schema-registered)`, () => {
      withArgs([long, value], () => {
        expect(parseArgs(schemaFlagRegistry)[resultKey]).toBe(value);
      });
    });
  }

  it("parses number flags with the full numeric grammar (1e3, 0x20), not parseInt", () => {
    withArgs(["--max-iterations", "1e3"], () => {
      expect(parseArgs(numericFlagRegistry).maxIterations).toBe(1000);
    });
    withArgs(["--max-iterations", "0x20"], () => {
      expect(parseArgs(numericFlagRegistry).maxIterations).toBe(32);
    });
  });

  it("rejects non-numeric values and non-integers for int flags", () => {
    withArgs(["--max-iterations", "abc"], () => {
      expect(() => parseArgs(numericFlagRegistry)).toThrow(/numeric value/);
    });
    withArgs(["--max-iterations", ""], () => {
      expect(() => parseArgs(numericFlagRegistry)).toThrow(/numeric value/);
    });
    withArgs(["--max-steps", "1.5"], () => {
      expect(() => parseArgs(numericFlagRegistry)).toThrow(/numeric value/);
    });
    withArgs(["--max-steps", "3"], () => {
      expect(parseArgs(numericFlagRegistry).maxSteps).toBe(3);
    });
  });

  it("treats schema-registered flags as unknown without a registry", () => {
    withArgs(["--profile", "explorer"], () => {
      expect(() => parseArgs()).toThrow(/Unknown flag: --profile/);
    });
  });

  it("parses boolean flags", () => {
    withArgs(["--loud", "--json", "--version"], () => {
      const result = parseArgs();
      expect(result.loud).toBe(true);
      expect(result.wantsJson).toBe(true);
      expect(result.version).toBe(true);
    });
  });

  it("parses subcommand", () => {
    withArgs(["info"], () => {
      expect(parseArgs(null, ["info", "show-prompt", "sessions"]).subcommand).toBe("info");
    });
  });

  it("parses show-prompt subcommand", () => {
    withArgs(["show-prompt"], () => {
      expect(parseArgs(null, ["info", "show-prompt", "sessions"]).subcommand).toBe("show-prompt");
    });
  });

  it("parses positional args after subcommand", () => {
    // --session-id is a registry-registered flag (core schema); without a
    // registry here it would now be fatal as an unknown flag.
    const registryStub = {
      buildDefaults: () => ({}),
      getCliFlags: () => [{ long: "--session-id", type: "string", description: "" }],
    } as any;
    withArgs(["sessions", "show", "--session-id", "abc123"], () => {
      expect(parseArgs(registryStub, ["sessions"]).subcommand).toBe("sessions");
    });
  });

  it("throws on unknown subcommand", () => {
    withArgs(["unknown-subcommand"], () => {
      expect(() => parseArgs()).toThrow(/Unknown subcommand/);
    });
  });

  it("unknown subcommand error carries the subcommand field", () => {
    withArgs(["unknown-subcommand"], () => {
      try {
        parseArgs();
        expect.unreachable();
      } catch (e) {
        expect((e as Error & { subcommand?: string }).subcommand).toBe("unknown-subcommand");
      }
    });
  });

  it("throws on unknown flag instead of warning and continuing", () => {
    withArgs(["--bogus-flag"], () => {
      expect(() => parseArgs()).toThrow(/Unknown flag: --bogus-flag/);
    });
  });

  it("unknown flag suggests a one-edit near-match", () => {
    withArgs(["--modl", "gpt-4"], () => {
      expect(() => parseArgs()).toThrow(/Did you mean: --model\?/);
    });
  });

  it("unknown flag points to --help when nothing is close", () => {
    withArgs(["--zzzzz"], () => {
      expect(() => parseArgs()).toThrow(/--help/);
    });
  });

  it("throws when flag with value is missing value", () => {
    withArgs(["--model"], () => {
      expect(() => parseArgs()).toThrow(/requires a value/);
    });
  });

  it("parses multiple flags together", () => {
    withArgs(["-m", "gpt-4", "--profile", "default", "--loud"], () => {
      const result = parseArgs(schemaFlagRegistry);
      expect(result.model).toBe("gpt-4");
      expect(result.profile).toBe("default");
      expect(result.loud).toBe(true);
    });
  });

  it("handles known subcommands parameter", () => {
    withArgs(["custom-cmd", "arg1", "arg2"], () => {
      const result = parseArgs(null, ["custom-cmd"]);
      expect(result.subcommand).toBe("custom-cmd");
      expect(result.args).toEqual(["arg1", "arg2"]);
    });
  });

  it("handles empty args", () => {
    withArgs([], () => {
      const result = parseArgs();
      expect(result.subcommand).toBeNull();
      expect(result.model).toBeNull();
      expect(result.args).toEqual([]);
    });
  });
});

describe("subcommand flags (isSubcommand)", () => {
  const registry = {
    buildDefaults: () => ({}),
    getCliFlags: () => [
      { long: "--prompt", short: "-p", type: "string", description: "", isSubcommand: true },
    ],
  } as any;

  it("selects the subcommand named after the long flag", () => {
    withArgs(["-p", "hello"], () => {
      const result = parseArgs(registry, ["prompt"]);
      expect(result.subcommand).toBe("prompt");
      expect(result.prompt).toBe("hello");
    });
  });

  it("throws when the flag has no value", () => {
    withArgs(["-p"], () => {
      expect(() => parseArgs(registry, ["prompt"])).toThrow(/value/i);
    });
  });
});

describe("generateHelpText", () => {
  it("returns help text without config flags when no registry", () => {
    const help = generateHelpText(null);
    expect(help).toContain("hotdog - AI agent harness with tool calling support");
    expect(help).toContain("<subcommands>");
  });

  it("replaces config_flags placeholder with registry help", () => {
    const mockRegistry = {
      getCliHelpText: () => "  --custom-flag   Custom flag\n",
    };
    const help = generateHelpText(mockRegistry);
    expect(help).toContain("--custom-flag");
    expect(help).not.toContain("<config_flags>");
  });

  it("removes config_flags placeholder when registry returns empty", () => {
    const mockRegistry = {
      getCliHelpText: () => null,
    };
    const help = generateHelpText(mockRegistry);
    expect(help).not.toContain("<config_flags>");
  });
});
