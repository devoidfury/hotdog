import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

import { HOOKS } from "@core/hooks.ts";
import { create as createScrub } from "@experimental/secret-scrub/index.ts";
import { create as createInfoCli } from "@extensions/ui-info-cli/index.ts";
import { runShowPrompt } from "@extensions/ui-info-cli/show-prompt.ts";
import { runRescue } from "@core/config/rescue.ts";
import { runExtensionValidate } from "@core/extensions/validate.ts";
import { buildConfigSnapshot } from "@extensions/websocket/handlers-config.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createMockCore } from "../helpers.ts";

const EMAIL = "alice@example.com";
const EMAIL_MASK = "*****@****.com";
const TOKEN = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz";
const URL_PASS = "URLPASS_SENTINEL";
const QUERY_TOKEN = "QUERY_SENTINEL";
const CFG_APIKEY = "sk-ant-api03-cfgapikey1234567890abcdefghijklmnop";
const EXT_SECRET = "EXTENSION_SENTINEL_VALUE";
const FLAG_SECRET = "FLAG_SENTINEL_VALUE";
const EMAIL_RULE = {
  rules: [{ pattern: "alice@example\\.com", replacement: EMAIL_MASK }],
};
const URL_VALUE = `https://user:${URL_PASS}@example.test/v1?api_key=${QUERY_TOKEN}&contact=${EMAIL}`;

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    try {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

function captureConsole(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const origLog = console.log;
  let out = "";
  console.log = (...args: unknown[]) => {
    out += args.map((a) => String(a)).join(" ") + "\n";
  };
  return fn()
    .then((code) => ({ code, out }))
    .finally(() => {
      console.log = origLog;
    });
}

function diagnosticsCore(configDir: string, coreConfig: Record<string, unknown>, resolvedOverride: Record<string, unknown> = {}): CoreContext {
  const core = createMockCore({
    coreConfig,
    resolved: {
      baseUrl: URL_VALUE,
      model: "test-model",
      configDir,
      systemPromptTemplate: `Prompt mail ${EMAIL} token ${TOKEN}`,
      ...resolvedOverride,
    },
    providers: [
      {
        name: "p1",
        url: URL_VALUE,
        models: [{ name: "m1" }],
      },
    ],
  });
  createScrub(core);
  return core;
}

async function infoRunner(core: CoreContext) {
  const ext = createInfoCli(core);
  await (ext.hooks![HOOKS.CLI_SUBCOMMANDS_REGISTER] as (registry: unknown) => Promise<void>)(
    core.cliSubcommandRegistry,
  );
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
  };
  return (sub: string, overrides: Record<string, unknown> = {}) => {
    const def = core.cliSubcommandRegistry.get(sub)!;
    const cli = { ...baseCli, ...overrides };
    return captureConsole(() => Promise.resolve(def.handler!(cli as never, core)));
  };
}

describe("diagnostic content filter: info/show-prompt/config-debug", () => {
  it("masks info plain, info --json, config-debug and show-prompt output", async () => {
    const tmp = makeTmp("hotdog-scrub-diag-");
    const configPath = join(tmp, "defaults.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        apiKey: CFG_APIKEY,
        aiUrl: URL_VALUE,
        logLevel: "info",
        someExtension: {
          apiKey: EXT_SECRET,
          note: `mail ${EMAIL} token ${TOKEN}`,
          command: `--api-key ${FLAG_SECRET}`,
        },
      }),
    );
    const coreConfig = {
      secretScrub: EMAIL_RULE,
      someExtension: {
        apiKey: EXT_SECRET,
        note: `mail ${EMAIL} token ${TOKEN}`,
        command: `--api-key ${FLAG_SECRET}`,
      },
    };
    const core = diagnosticsCore(tmp, coreConfig);
    const run = await infoRunner(core);

    const plain = await run("info");
    expect(plain.code).toBe(0);
    expect(plain.out).not.toContain(EMAIL);
    expect(plain.out).not.toContain(URL_PASS);
    expect(plain.out).not.toContain(QUERY_TOKEN);
    expect(plain.out).not.toContain(TOKEN);
    expect(plain.out).toContain(EMAIL_MASK);
    expect(plain.out).toContain("https://***@");

    const json = await run("info", { wantsJson: true });
    expect(json.code).toBe(0);
    expect(json.out).not.toContain(EMAIL);
    expect(json.out).not.toContain(URL_PASS);
    expect(json.out).not.toContain(QUERY_TOKEN);
    expect(json.out).not.toContain(CFG_APIKEY);
    expect(json.out).not.toContain(EXT_SECRET);
    expect(json.out).toContain(EMAIL_MASK);
    expect(() => JSON.parse(json.out.trim())).not.toThrow();

    const debug = await run("info", { config: configPath, configDir: tmp, configDebug: true });
    expect(debug.code).toBe(0);
    expect(debug.out).toContain("EXISTS");
    expect(debug.out).not.toContain("Content:");
    for (const sentinel of [EMAIL, URL_PASS, QUERY_TOKEN, CFG_APIKEY, EXT_SECRET, FLAG_SECRET, TOKEN]) {
      expect(debug.out).not.toContain(sentinel);
    }
    expect(debug.out).toContain(EMAIL_MASK);
    expect(debug.out).toContain("[REDACTED]");
    expect(debug.out).toContain("https://***@");

    const jsonDebug = await run("info", {
      config: configPath,
      configDir: tmp,
      configDebug: true,
      wantsJson: true,
    });
    expect(jsonDebug.code).toBe(0);
    for (const sentinel of [EMAIL, URL_PASS, QUERY_TOKEN, CFG_APIKEY, EXT_SECRET, FLAG_SECRET, TOKEN]) {
      expect(jsonDebug.out).not.toContain(sentinel);
    }
    expect(jsonDebug.out).toContain(EMAIL_MASK);

    // show-prompt uses the same scrubbed diagnostic string path.
    const show = await captureConsole(() => runShowPrompt({} as never, core));
    expect(show.code).toBe(0);
    expect(show.out).not.toContain(EMAIL);
    expect(show.out).not.toContain(TOKEN);
    expect(show.out).toContain(EMAIL_MASK);
    expect(show.out).toContain("[REDACTED]");
  });

  it("prints no diagnostic when the content filter throws (fail closed)", async () => {
    const tmp = makeTmp("hotdog-scrub-diag-throw-");
    const core = diagnosticsCore(tmp, { secretScrub: EMAIL_RULE });
    core.hooks.on(HOOKS.CONTENT_FILTER, () => { throw new Error("filter boom"); }, { priority: 100 });
    const origLog = console.log;
    let out = "";
    console.log = (...args: unknown[]) => {
      out += args.map((a) => String(a)).join(" ") + "\n";
    };
    try {
      const run = await infoRunner(core);
      await expect(run("info")).rejects.toThrow("filter boom");
      await expect(runShowPrompt({} as never, core)).rejects.toThrow("filter boom");
      expect(out).toBe("");
    } finally {
      console.log = origLog;
    }
  });
});

describe("diagnostic content filter: rescue and extension validate", () => {
  it("masks rescue text and JSON output", async () => {
    const tmp = makeTmp("hotdog-scrub-rescue-");
    const configPath = join(tmp, "defaults.json");
    writeFileSync(configPath, JSON.stringify({ logLevel: `mail ${EMAIL} ${TOKEN}` }));
    const hooks = createMockCore().hooks;
    createScrub({ hooks, config: { secretScrub: EMAIL_RULE } } as unknown as CoreContext);
    const params = [
      {
        key: "logLevel",
        description: "",
        defaults: { logLevel: "info" },
        schema: { type: "string", enum: ["debug", "info", "warn", "error"], default: "info" },
      },
    ];

    const text = await captureConsole(() =>
      runRescue({ configDirArg: tmp, configFileArg: configPath, fix: false, configParams: params, hooks }),
    );
    expect(text.code).toBe(1);
    expect(text.out).not.toContain(EMAIL);
    expect(text.out).not.toContain(TOKEN);
    expect(text.out).toContain(EMAIL_MASK);
    expect(text.out).toContain("[REDACTED]");

    const json = await captureConsole(() =>
      runRescue({ configDirArg: tmp, configFileArg: configPath, fix: false, configParams: params, json: true, hooks }),
    );
    expect(json.code).toBe(1);
    expect(json.out).not.toContain(EMAIL);
    expect(json.out).not.toContain(TOKEN);
    expect(json.out).toContain(EMAIL_MASK);
    expect(() => JSON.parse(json.out.trim())).not.toThrow();
  });

  it("masks extension validate text and JSON output", async () => {
    const tmp = makeTmp("hotdog-scrub-validate-");
    const dir = join(tmp, "ext");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "extension.json"),
      JSON.stringify({
        name: "scrub-bad-sdk",
        provides: [],
        loadOrder: 10,
        description: "fixture",
        sdk: `mail ${EMAIL} ${TOKEN}`,
        configSchema: {
          scrubBadSdk: {
            type: "object",
            properties: { enabled: { type: "boolean", default: true } },
            additionalProperties: false,
            layers: [{ source: "config", key: "scrubBadSdk" }, { default: {} }],
          },
        },
      }),
    );
    writeFileSync(join(dir, "index.ts"), "export function create() { return {}; }\n");
    const hooks = createMockCore().hooks;
    createScrub({ hooks, config: { secretScrub: EMAIL_RULE } } as unknown as CoreContext);

    const text = await captureConsole(() =>
      runExtensionValidate({ args: ["validate", dir], json: false, hooks }),
    );
    expect(text.out).not.toContain(EMAIL);
    expect(text.out).not.toContain(TOKEN);
    expect(text.out).toContain(EMAIL_MASK);
    expect(text.out).toContain("[REDACTED]");

    const json = await captureConsole(() =>
      runExtensionValidate({ args: ["validate", dir], json: true, hooks }),
    );
    expect(json.out).not.toContain(EMAIL);
    expect(json.out).not.toContain(TOKEN);
    expect(json.out).toContain(EMAIL_MASK);
    expect(() => JSON.parse(json.out.trim())).not.toThrow();
  });
});

describe("diagnostic content filter: webui config snapshot", () => {
  it("reaches snapshot strings for value shapes and custom email rules", async () => {
    const tmp = makeTmp("hotdog-scrub-snapshot-");
    const config = {
      theme: "dark",
      webui: {
        port: 4321,
        apiKey: CFG_APIKEY,
        trustedProxy: `mail ${EMAIL}`,
      },
      note: `mail ${EMAIL} token ${TOKEN}`,
    };
    writeFileSync(join(tmp, "defaults.json"), JSON.stringify(config));
    const hooks = createMockCore().hooks;
    createScrub({ hooks, config: { secretScrub: EMAIL_RULE } } as unknown as CoreContext);
    const schema = {
      type: "object",
      properties: {
        port: { type: "number", default: 3000, description: "port" },
        apiKey: {
          type: "string",
          default: null,
          description: "key",
          layers: [
            { source: "config", key: "webui.apiKey" },
            { default: null },
          ],
        },
        trustedProxy: { type: "string", default: "", description: "proxy" },
      },
      additionalProperties: false,
      layers: [{ source: "config", key: "webui" }, { default: {} }],
    };
    const core = {
      hooks,
      config,
      configRegistry: {
        getConfigParams: () => [{ key: "webui", description: "", defaults: {}, schema, layers: schema.layers }],
        getCliFlags: () => [],
      },
      resolved: { configDir: tmp, theme: "dark" },
    } as unknown as CoreContext;
    const payload = await buildConfigSnapshot(core, { argv: [] });
    const wire = JSON.stringify(payload);
    expect(wire).not.toContain(EMAIL);
    expect(wire).not.toContain(TOKEN);
    expect(wire).not.toContain(CFG_APIKEY);
    expect(wire).toContain(EMAIL_MASK);
    expect(wire).toContain("[REDACTED]");
  });
});
