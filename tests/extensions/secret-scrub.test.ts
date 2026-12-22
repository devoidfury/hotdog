import { describe, it, expect } from "bun:test";
import { compileScrubber, isBuiltinSensitiveKey } from "@experimental/secret-scrub/scrubber.ts";
import { create as createScrub } from "@experimental/secret-scrub/index.ts";
import { HOOKS } from "@core/hooks.ts";
import { applyContentFilter, type ContentChannel } from "@core/content-filter.ts";
import { createMockCore } from "../helpers.ts";

const scrub = compileScrubber();

describe("secret-scrub built-in value shapes", () => {
  const cases: Array<[string, string]> = [
    ["openai", "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz"],
    ["anthropic", "sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz0123456789"],
    ["github classic", "ghp_1234567890abcdefghijklmnopqrstuvwxyz"],
    ["github pat", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuv"],
    ["aws AKIA", "AKIAIOSFODNN7EXAMPLE"],
    ["aws ASIA", "ASIAIOSFODNN7EXAMPLE"],
    ["slack", "xoxb-1234567890-abcdefghij-xyz"],
    ["google", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
    ["huggingface", "hf_abcdefghijklmnopqrstuvwx"],
    ["stripe live", "sk_live_1234567890abcdef"],
    ["stripe test", "rk_test_1234567890abcdef"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"],
    ["bearer", "Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["basic", "Basic dXNlcjpwYXNzd29yZF94eA=="],
    ["pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"],
  ];

  it("masks every built-in value shape", () => {
    for (const [label, secret] of cases) {
      const out = scrub.scrubString(`before ${secret} after`);
      expect(out, label).not.toContain(secret);
      expect(out, label).toContain("[REDACTED]");
      expect(scrub.scrubString(out), `${label} idempotent`).toBe(out);
    }
  });

  it("does not match short test ids such as sk-run/sk-live/sk-test", () => {
    for (const shortId of ["sk-run", "sk-live", "sk-test", "sk-ant-short", "ghp_test"]) {
      expect(scrub.scrubString(`id=${shortId}`)).toBe(`id=${shortId}`);
    }
  });

  it("scrubs URL userinfo to scheme://***@", () => {
    const out = scrub.scrubString("see https://user:supersecret@example.com/path?x=1 now");
    expect(out).toBe("see https://***@example.com/path?x=1 now");
  });

  it("scrubs credential query params", () => {
    const out = scrub.scrubString("https://x.test/a?api_key=querysecret123&token=tokensecret456&x=1");
    expect(out).not.toContain("querysecret123");
    expect(out).not.toContain("tokensecret456");
    expect(out).toContain("api_key=[REDACTED]");
    expect(out).toContain("token=[REDACTED]");
    expect(out).toContain("x=1");
  });

  it("scrubs secret-named CLI flags", () => {
    const out = scrub.scrubString("curl --api-key flagsecret123 --token=anothersecret456 https://x");
    expect(out).not.toContain("flagsecret123");
    expect(out).not.toContain("anothersecret456");
    expect(out).toContain("--api-key [REDACTED]");
    expect(out).toContain("--token=[REDACTED]");
  });

  it("scrubs secret env assignments", () => {
    const out = scrub.scrubString("OPENAI_API_KEY=envsecret123 GITHUB_TOKEN=envsecret456 PATH=/bin");
    expect(out).not.toContain("envsecret123");
    expect(out).not.toContain("envsecret456");
    expect(out).toContain("OPENAI_API_KEY=[REDACTED]");
    expect(out).toContain("GITHUB_TOKEN=[REDACTED]");
    expect(out).toContain("PATH=/bin");
  });
});

describe("secret-scrub token-aware key names", () => {
  const truePositives = [
    "apiKey",
    "api_key",
    "x-api-key",
    "apikey",
    "accessToken",
    "refreshToken",
    "authToken",
    "sessionToken",
    "clientSecret",
    "secret",
    "password",
    "passwd",
    "pwd",
    "passphrase",
    "credential",
    "credentials",
    "authorization",
    "proxy-authorization",
    "bearer",
    "cookie",
    "set-cookie",
    "certificate",
    "certPem",
    "privateKey",
    "private_key",
    "secretKey",
    "signingKey",
    "GITHUB_TOKEN",
    "OPENAI_API_KEY",
  ];

  const falsePositives = [
    "monkey",
    "hotkey",
    "primaryKey",
    "reserveTokens",
    "maxTokens",
    "tokenizer",
    "tokenCount",
    "author",
    "authorName",
    "oauth",
    "keyboard",
    "keyName",
    "keyLabel",
    "key",
  ];

  it("accepts every true-positive key shape", () => {
    for (const k of truePositives) expect(isBuiltinSensitiveKey(k), k).toBe(true);
  });

  it("rejects every explicit false-positive key shape", () => {
    for (const k of falsePositives) expect(isBuiltinSensitiveKey(k), k).toBe(false);
  });

  it("redacts sensitive object keys structurally and recurses into env maps", () => {
    const input = {
      apiKey: "raw-api-secret",
      secretKey: "raw-secret-key",
      password: "hunter2",
      maxTokens: 4096,
      primaryKey: "keep-me",
      monkey: "keep-monkey",
      env: { GITHUB_TOKEN: "raw-gh-token", PATH: "/usr/bin" },
      providers: { openai: { apiKey: "raw-provider-key" } },
    };
    const out = scrub.scrubValue(input) as any;
    expect(out.apiKey).toBe("[REDACTED]");
    expect(out.secretKey).toBe("[REDACTED]");
    expect(out.password).toBe("[REDACTED]");
    expect(out.maxTokens).toBe(4096);
    expect(out.primaryKey).toBe("keep-me");
    expect(out.monkey).toBe("keep-monkey");
    expect(out.env.GITHUB_TOKEN).toBe("[REDACTED]");
    expect(out.env.PATH).toBe("/usr/bin");
    expect(out.providers.openai.apiKey).toBe("[REDACTED]");
  });

  it("leaves docs prose mentioning apiKey/token names untouched", () => {
    const prose = "Set apiKey in defaults.json; maxTokens and reserveTokens tune limits. The apiKey field.";
    expect(scrub.scrubString(prose)).toBe(prose);
  });
});

describe("secret-scrub user rules and extra key patterns", () => {
  it("applies a custom email rule everywhere with the exact mask and supports $1 captures", () => {
    const s = compileScrubber({
      rules: [
        { pattern: "alice@example\\.com", replacement: "*****@****.com" },
        { pattern: "(\\w+)@capture\\.test", replacement: "$1@masked.test" },
      ],
    });
    const out = s.scrubString("mail alice@example.com and alice@example.com and bob@capture.test");
    expect(out).toBe("mail *****@****.com and *****@****.com and bob@masked.test");
    expect(out).not.toContain("alice@example.com");
    expect(s.scrubValue({ content: "alice@example.com" })).toEqual({ content: "*****@****.com" });
  });

  it("adds user-defined sensitive key shapes by key name and dotted path", () => {
    const s = compileScrubber({ extraKeyPatterns: ["^tenant$", "^mcp\\."] });
    expect(s.isSensitiveKey("tenant")).toBe(true);
    const out = s.scrubValue({ tenant: "raw-tenant", mcp: { alpha: "raw-alpha" }, ok: "fine" }) as any;
    expect(out.tenant).toBe("[REDACTED]");
    expect(out.mcp.alpha).toBe("[REDACTED]");
    expect(out.ok).toBe("fine");
  });

  it("fails loudly with actionable config paths for invalid regex and flags", () => {
    expect(() =>
      compileScrubber({ rules: [{ pattern: "(", replacement: "x" }] }),
    ).toThrow(/secretScrub\.rules\[0\]\.pattern/);
    expect(() =>
      compileScrubber({ rules: [{ pattern: "a", replacement: "x", flags: "x" }] }),
    ).toThrow(/secretScrub\.rules\[0\]\.flags/);
    expect(() => compileScrubber({ extraKeyPatterns: ["["] })).toThrow(
      /secretScrub\.extraKeyPatterns\[0\]/,
    );
  });
});

describe("secret-scrub deep scrub", () => {
  it("returns a transformed copy, preserves structure/types and image payload fields", () => {
    const s = compileScrubber({ rules: [{ pattern: "alice@example\\.com", replacement: "*****@****.com" }] });
    const imageData = "sk-ant-api03-" + "A".repeat(60);
    const input = {
      content: "mail alice@example.com token sk-proj-1234567890abcdefghijklmnopqrstuvwxyz",
      images: [{ type: "image_url", mimeType: "image/png", data: imageData }],
      nested: [{ apiKey: "raw-secret" }],
      n: 7,
      ok: true,
      nil: null,
    };
    const out = s.scrubValue(input) as any;
    expect(out).not.toBe(input);
    expect(out.content).toBe("mail *****@****.com token [REDACTED]");
    expect(out.images[0].data).toBe(imageData);
    expect(out.nested[0].apiKey).toBe("[REDACTED]");
    expect(out.n).toBe(7);
    expect(out.ok).toBe(true);
    expect(out.nil).toBeNull();
    // Input is never mutated.
    expect(input.content).toContain("alice@example.com");
    expect(input.nested[0]!.apiKey).toBe("raw-secret");
  });

  it("is idempotent for built-ins and typical user rules", () => {
    const s = compileScrubber({ rules: [{ pattern: "alice@example\\.com", replacement: "*****@****.com" }] });
    const input =
      "OPENAI_API_KEY=rawenv alice@example.com https://user:pw@x.test/?token=qtok --api-key flagtok sk-proj-1234567890abcdefghijklmnopqrstuvwxyz";
    const once = s.scrubString(input);
    const twice = s.scrubString(once);
    expect(twice).toBe(once);
    expect(once).not.toContain("rawenv");
    expect(once).not.toContain("alice@example.com");
    expect(once).not.toContain("qtok");
    expect(once).not.toContain("flagtok");
  });
});

describe("secret-scrub extension create()", () => {
  it("enabled=false registers no content-filter handler", async () => {
    const core = createMockCore({ coreConfig: { secretScrub: { enabled: false } } });
    const ext = createScrub(core);
    expect(ext.hooks).toBeUndefined();
    expect(core.hooks.handlerCount(HOOKS.CONTENT_FILTER)).toBe(0);
  });

  it("fails at extension create() with the config path for an invalid rule", () => {
    const core = createMockCore({
      coreConfig: { secretScrub: { rules: [{ pattern: "(", replacement: "x" }] } },
    });
    expect(() => createScrub(core)).toThrow(/secretScrub\.rules\[0\]\.pattern/);
  });

  it("scrubs every content channel and fails closed for an unknown channel", async () => {
    const core = createMockCore({
      coreConfig: {
        secretScrub: {
          rules: [{ pattern: "alice@example\\.com", replacement: "*****@****.com" }],
          extraKeyPatterns: ["^tenant$"],
        },
      },
    });
    const ext = createScrub(core);
    const value = { content: "alice@example.com", tenant: "raw-tenant" };
    const expected = { content: "*****@****.com", tenant: "[REDACTED]" };
    try {
      for (const channel of ["model.request", "tool.result", "session.log", "ui.event", "diagnostic"] as ContentChannel[]) {
        expect(applyContentFilter(core.hooks, channel, value)).toEqual(expected);
      }
      expect(applyContentFilter(core.hooks, "log", "mail alice@example.com")).toBe("mail *****@****.com");
      expect(applyContentFilter(core.hooks, "log", value)).toEqual(expected);
      expect(applyContentFilter(core.hooks, "future.channel" as ContentChannel, value)).toEqual(expected);
    } finally {
      await ext.shutdown?.();
    }
  });

  it("reports compiled rule counts and cleans up idempotently", async () => {
    const core = createMockCore({
      coreConfig: {
        secretScrub: {
          rules: [{ pattern: "alice@example\\.com", replacement: "*****@****.com" }],
          extraKeyPatterns: ["^tenant$"],
        },
      },
    });
    const ext = createScrub(core);
    expect(ext.infoPanel!()).toEqual({
      name: "secret-scrub",
      sections: [{
        fields: [
          { key: "builtin_value_rules", value: scrub.builtinValueRules },
          { key: "custom_rules", value: 1 },
          { key: "extra_key_patterns", value: 1 },
        ],
      }],
    });

    const cleanup = ext.hooks![HOOKS.SHUTDOWN_CLEANUP] as () => void;
    cleanup();
    expect(core.hooks.handlerCount(HOOKS.CONTENT_FILTER)).toBe(0);
    await ext.shutdown?.();
    cleanup();
    expect(core.hooks.handlerCount(HOOKS.CONTENT_FILTER)).toBe(0);
  });
});
