// The core-uniform ON/OFF seam: every extension -- shipped, experimental, or a
// temp-dir fixture -- gets `<camelCase(name)>.enabled` (boolean, default true)
// in its config schema, core injects it, and the loader's pre-import gate reads
// it so a disabled extension's module is never imported.
//
// Covers: the injected schema (sweep over the repo's extension directories),
// the gate against a fixture whose index.ts writes a marker file on import,
// a formerly hand-rolled key (`gitStatus.enabled`) still validating and still
// disabling through the real buildConfig pipeline, dependency-on-disabled
// following the existing omission behavior, and `additionalProperties: false`
// schemas accepting the injected property. Real temp dirs and the real loader;
// no mocks.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";

import {
  ExtensionLoader,
  discoverExtensionConfigKeys,
  discoverExtensionsInDir,
  extensionConfigKey,
  getExtensionConfigDefaults,
  getExtensionsToLoad,
  registerExtensionMetadata,
  resolveExtensionDependencies,
  resolveExtensionsToLoad,
  withEnabledSwitch,
  type LoaderCore,
} from "@core/extensions/extensions.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { createHooks } from "@core/hooks.ts";
import { createToolRegistry } from "@core/extensions/tool-registry.ts";
import { createServiceRegistry } from "@core/extensions/service-registry.ts";
import { createCompletionService } from "@core/completion.ts";
import { buildConfig, getDefaultConfig, validate } from "@core/config/index.ts";

const ROOT = nodePath.join(import.meta.dir, "../..");
const TIERS = ["src/extensions", "src/experimental"];

/** Every extension directory the repo ships, as [tier, dirName]. */
function shippedExtensionDirs(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const tier of TIERS) {
    const base = nodePath.join(ROOT, tier);
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!existsSync(nodePath.join(base, entry.name, "extension.json"))) continue;
      out.push([tier, entry.name]);
    }
  }
  return out;
}

function scratchCore(config?: Record<string, unknown>): LoaderCore {
  return {
    hooks: createHooks(),
    toolRegistry: createToolRegistry(),
    services: createServiceRegistry(),
    completion: createCompletionService(),
    config: config as LoaderCore["config"],
    configRegistry: new ConfigRegistry(),
    cliSubcommandRegistry: createSubcommandRegistry(),
  };
}

/** main.ts's loadExtensions, in the two calls that matter: select, then import. */
async function bootBundle(
  paths: string[],
  config: Record<string, unknown>,
): Promise<{ core: LoaderCore; loader: ExtensionLoader; selected: string[] }> {
  const core = scratchCore(config);
  const loader = new ExtensionLoader(core);
  const toLoad = await resolveExtensionsToLoad({
    extensionPaths: paths,
    extensionAutoload: true,
    extensions: [],
    ...config,
  } as never);
  for (const ext of toLoad) await loader.load(ext.name, ext.path ?? "");
  return { core, loader, selected: toLoad.map((ext) => ext.name) };
}

describe("the injected switch, swept over every shipped extension", () => {
  it("every extension directory declares a boolean enabled defaulting true", async () => {
    const dirs = shippedExtensionDirs();
    // Guard against a silently empty sweep (a renamed tier would pass vacuously).
    expect(dirs.length).toBeGreaterThan(30);

    for (const [tier, dir] of dirs) {
      const extDir = nodePath.join(ROOT, tier, dir);
      const [meta] = await discoverExtensionsInDir(extDir);
      expect(meta, `${tier}/${dir} did not discover`).toBeDefined();
      const key = extensionConfigKey(dir);
      const prop = (meta!.configSchema?.[key] as Record<string, any> | undefined)?.properties
        ?.enabled as Record<string, unknown> | undefined;
      expect(prop, `${tier}/${dir}: no injected ${key}.enabled`).toBeDefined();
      expect(prop!.type).toBe("boolean");
      // Owner opt-out (2026-12-10): background-terminals ships the switch
      // default-OFF by its own declaration -- run_terminal is only for
      // processes that outlive the call and models kept reaching for it on
      // run-to-completion commands. Every other extension defaults on.
      const shipsOff = dir === "background-terminals";
      expect(prop!.default).toBe(!shipsOff);
      if (!shipsOff) {
        expect(prop!.description).toBe("Whether this extension is enabled");
      }

      // The switch key is camelCase of the extension name -- the key the gate
      // reads. Every shipped extension that declares a namespace spells it that
      // way, so the switch lands inside the extension's own config block rather
      // than beside it. codemode is the one exception: its chain lives under
      // `codeMode` (kept, profile precedence and all) and its core switch sits
      // next door at `codemode.enabled`. Pinned so a future spelling drift is a
      // decision, not a surprise.
      if (dir !== "codemode") {
        const raw = JSON.parse(await fs.readFile(nodePath.join(extDir, "extension.json"), "utf8")) as {
          configSchema?: Record<string, unknown>;
        };
        const declared = Object.keys(raw.configSchema ?? {});
        expect(declared.length === 0 || declared.includes(key), `${tier}/${dir}: ${key} vs ${declared}`).toBe(true);
      }
    }
  });

  it("every extension resolves enabled out of the box (default-on; background-terminals ships off)", async () => {
    const dirs = shippedExtensionDirs();
    const config = getDefaultConfig(await getExtensionConfigDefaults(["@extensions", "@experimental"]));
    for (const [, dir] of dirs) {
      const key = extensionConfigKey(dir);
      // Owner opt-out (2026-12-10): the one declared default-off switch;
      // run_terminal is only for processes that outlive the call.
      const expected = dir === "background-terminals" ? false : true;
      expect((config as Record<string, any>)[key]?.enabled, `${key}.enabled`).toBe(expected);
    }
  });

  it("keeps a manifest's own enabled declaration instead of double-declaring", () => {
    // codemode's shape: hand-rolled prose on a closed schema.
    const own = {
      codeMode: {
        type: "object",
        properties: { enabled: { type: "boolean", default: true, description: "Global default" } },
        additionalProperties: false,
      },
    };
    const out = withEnabledSwitch("codemode", own) as Record<string, any>;
    expect(out.codeMode.properties.enabled.description).toBe("Global default");
    expect(Object.keys(out.codeMode.properties)).toEqual(["enabled"]);
  });

  it("synthesizes the block for an extension that declares no configSchema", () => {
    const out = withEnabledSwitch("aspects", null) as Record<string, any>;
    expect(out.aspects.properties.enabled).toMatchObject({ type: "boolean", default: true });
    expect(out.aspects.layers).toEqual([
      { source: "config", key: "aspects" },
      { default: {} },
    ]);
  });
});

describe("additionalProperties: false accepts the injected switch", () => {
  it("a closed schema validates <key>.enabled once core declares it", () => {
    const closed = {
      type: "object",
      properties: { allowLoopback: { type: "boolean", default: false } },
      additionalProperties: false,
    };
    // The pre-seam shape rejects the key outright...
    expect(validate({ enabled: false }, closed, "agentBrowser")).toEqual([
      "agentBrowser.enabled: additional property not allowed",
    ]);
    // ...and the injected one does not.
    const injected = withEnabledSwitch("agent-browser", { agentBrowser: closed }) as Record<string, any>;
    expect(validate({ enabled: false }, injected.agentBrowser, "agentBrowser")).toEqual([]);
    expect(validate({ enabled: false, allowLoopback: true }, injected.agentBrowser, "agentBrowser")).toEqual([]);
    // A typo'd switch is still a loud error, not a silently ignored key.
    expect(validate({ enable: false }, injected.agentBrowser, "agentBrowser")).not.toEqual([]);
  });

  it("the shipped agent-browser schema (closed, no hand-rolled enabled) takes enabled:false", async () => {
    const registry = new ConfigRegistry();
    await registerExtensionMetadata(
      { extensionPaths: ["@extensions"], extensionAutoload: true, extensions: [] },
      registry,
      createSubcommandRegistry(),
    );
    expect(registry.validateConfigByKey("agentBrowser", { enabled: false })).toEqual({
      valid: true,
      errors: [],
    });
    expect(registry.validateConfigByKey("agentBrowser", { enabled: "no" }).valid).toBe(false);
  });
});

describe("the pre-import gate", () => {
  // A fixture extension with NO configSchema: index.ts writes a marker file the
  // moment it is imported, and registers a tool through the real hook.
  const MARKER_TS = (marker: string) => `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "imported");

export function create() {
  return {
    name: "seam-probe",
    hooks: {
      "tools:register": async (registry) => {
        registry.register("seam_probe", {
          metadata: { sideEffects: false, difficulty: 1 },
          toToolDef: () => ({
            type: "function",
            function: { name: "seam_probe", description: "", parameters: { type: "object", properties: {}, required: [] } },
          }),
          execute: () => "ok",
        });
      },
    },
  };
}
`;

  async function makeProbeRoot(): Promise<{ root: string; marker: string }> {
    const tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), "hotdog-ext-seam-"));
    const dir = nodePath.join(tmp, "seam-probe");
    await fs.mkdir(dir);
    // Deliberately no "name" and no configSchema: the switch must be synthesized.
    await fs.writeFile(nodePath.join(dir, "extension.json"), JSON.stringify({ provides: [] }));
    const marker = nodePath.join(tmp, "imported.marker");
    await fs.writeFile(nodePath.join(dir, "index.ts"), MARKER_TS(marker));
    return { root: tmp, marker };
  }

  it("enabled: the fixture is selected, imported, and registers its tool", async () => {
    const { root, marker } = await makeProbeRoot();
    try {
      expect(existsSync(marker)).toBe(false);
      const { core, selected } = await bootBundle([root], {});
      expect(selected).toEqual(["seam-probe"]);
      expect(existsSync(marker)).toBe(true);
      expect(core.toolRegistry.has("seam_probe")).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("enabled:true is explicit and behaves the same", async () => {
    const { root, marker } = await makeProbeRoot();
    try {
      const { core, selected } = await bootBundle([root], { seamProbe: { enabled: true } });
      expect(selected).toEqual(["seam-probe"]);
      expect(existsSync(marker)).toBe(true);
      expect(core.toolRegistry.has("seam_probe")).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("disabled: never imported -- no marker, no tool, no hooks", async () => {
    const { root, marker } = await makeProbeRoot();
    try {
      const { core, loader, selected } = await bootBundle([root], { seamProbe: { enabled: false } });
      expect(selected).toEqual([]);
      expect(existsSync(marker)).toBe(false);
      expect(loader.size()).toBe(0);
      expect(core.toolRegistry.has("seam_probe")).toBe(false);
      expect(core.hooks.handlerCount("tools:register")).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("enabled:false dominates the extensions list (a listed-but-disabled extension stays out)", async () => {
    const { root } = await makeProbeRoot();
    try {
      const selected = await getExtensionsToLoad([root], false, ["seam-probe"], {
        seamProbe: { enabled: false },
      } as never);
      expect(selected).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("config diagnostics see disabled extensions", () => {
  it("discoverExtensionConfigKeys returns declared and injected keys even when disabled", async () => {
    const tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), "hotdog-ext-keys-"));
    const dir = nodePath.join(tmp, "seam-probe");
    try {
      await fs.mkdir(dir);
      // A manifest-declared block plus no hand-rolled enable switch: the
      // uniform one is injected into this schema at normalization time.
      await fs.writeFile(
        nodePath.join(dir, "extension.json"),
        JSON.stringify({
          provides: [],
          configSchema: {
            probeBox: { type: "object", properties: { mode: { type: "string", default: "a" } } },
          },
        }),
      );
      await fs.writeFile(nodePath.join(dir, "index.ts"), "export function create() { return {}; }\n");

      const config = { extensionPaths: [tmp], extensionAutoload: true, extensions: [], seamProbe: { enabled: false } };
      expect((await resolveExtensionsToLoad(config as never)).length).toBe(0);
      const keys = await discoverExtensionConfigKeys(config as never);
      expect(keys).toContain("probeBox");
      expect(keys).toContain("seamProbe");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("a formerly hand-rolled key keeps working", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(nodePath.join(os.tmpdir(), "hotdog-ext-seam-cfg-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(body: Record<string, unknown>): void {
    writeFileSync(nodePath.join(dir, "defaults.json"), JSON.stringify({ providers: [], ...body }));
  }

  async function registryAndConfig(body: Record<string, unknown>) {
    writeConfig(body);
    const registry = new ConfigRegistry();
    await registerExtensionMetadata(
      { extensionPaths: ["@extensions"], extensionAutoload: true, extensions: [] },
      registry,
      createSubcommandRegistry(),
    );
    const built = await buildConfig({ configDir: dir }, registry);
    const selected = (
      await getExtensionsToLoad(["@extensions"], true, [], built.config as never)
    ).map((ext) => ext.name);
    return { config: built.config as Record<string, any>, selected };
  }

  it("gitStatus.enabled:false validates and keeps git-status out of the load set", async () => {
    const { config, selected } = await registryAndConfig({ git_status: { enabled: false } });
    expect(config.gitStatus.enabled).toBe(false);
    expect(selected).not.toContain("git-status");
  });

  it("an absent gitStatus.enabled still resolves true", async () => {
    const { config, selected } = await registryAndConfig({});
    expect(config.gitStatus.enabled).toBe(true);
    expect(selected).toContain("git-status");
  });

  it("agentBrowser.enabled:false now validates (it was a hard config error before the seam)", async () => {
    const { config, selected } = await registryAndConfig({ agent_browser: { enabled: false } });
    expect(config.agentBrowser.enabled).toBe(false);
    expect(selected).not.toContain("agent-browser");
  });

  it("a non-boolean switch is still a loud config error", async () => {
    writeConfig({ git_status: { enabled: "nope" } });
    const registry = new ConfigRegistry();
    await registerExtensionMetadata(
      { extensionPaths: ["@extensions"], extensionAutoload: true, extensions: [] },
      registry,
      createSubcommandRegistry(),
    );
    await expect(buildConfig({ configDir: dir }, registry)).rejects.toThrow(/gitStatus\.enabled/);
  });

  it("a typo'd switch under a closed schema is refused, not ignored", async () => {
    writeConfig({ git_status: { enable: false } });
    const registry = new ConfigRegistry();
    await registerExtensionMetadata(
      { extensionPaths: ["@extensions"], extensionAutoload: true, extensions: [] },
      registry,
      createSubcommandRegistry(),
    );
    await expect(buildConfig({ configDir: dir }, registry)).rejects.toThrow(/gitStatus\.enable/);
  });
});

describe("a dependency on a disabled extension follows the omission behavior", () => {
  // The pinned semantics (resolveExtensionDependencies as it stands): the
  // dependency pass sees only the ENABLED pool, so a dependency that is not in
  // it -- disabled, or simply absent -- is dropped without a word. The dependent
  // still loads. That is the existing behavior for an omitted extension, and
  // enabled:false is now exactly that case.
  async function makeDepsRoot(withBase: boolean): Promise<string> {
    const tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), "hotdog-ext-seam-dep-"));
    if (withBase) {
      const base = nodePath.join(tmp, "dep-base");
      await fs.mkdir(base);
      await fs.writeFile(
        nodePath.join(base, "extension.json"),
        JSON.stringify({ name: "dep-base", provides: [], services: { depThing: [] } }),
      );
      await fs.writeFile(nodePath.join(base, "index.ts"), "export function create() { return { name: 'dep-base' }; }\n");
    }
    const user = nodePath.join(tmp, "dep-user");
    await fs.mkdir(user);
    await fs.writeFile(
      nodePath.join(user, "extension.json"),
      JSON.stringify({ name: "dep-user", provides: [], dependsOn: ["dep-base"] }),
    );
    await fs.writeFile(nodePath.join(user, "index.ts"), "export function create() { return { name: 'dep-user' }; }\n");
    return tmp;
  }

  it("a disabled dependency is dropped silently and the dependent still loads", async () => {
    const root = await makeDepsRoot(true);
    try {
      const selected = (
        await getExtensionsToLoad([root], true, [], { depBase: { enabled: false } } as never)
      ).map((ext) => ext.name);
      expect(selected).toEqual(["dep-user"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("identical to the dependency simply not existing", async () => {
    const withDisabled = await makeDepsRoot(true);
    const without = await makeDepsRoot(false);
    try {
      const meta = (name: string) =>
        ({ name, provides: [], dependsOn: name === "dep-user" ? ["dep-base"] : [], requires: {} }) as never;
      // The resolver itself WOULD pull a dependency in when it is in the pool it
      // is handed -- which is the point: the gate hands it the ENABLED pool only,
      // so a disabled dependency never reaches the resolver at all.
      expect(
        resolveExtensionDependencies([meta("dep-user")], [meta("dep-base"), meta("dep-user")]).map((e) => e.name),
      ).toEqual(["dep-base", "dep-user"]);

      const fromGate = (
        await getExtensionsToLoad([withDisabled], true, [], { depBase: { enabled: false } } as never)
      ).map((ext) => ext.name);
      const fromAbsent = (await getExtensionsToLoad([without], true, [], {} as never)).map(
        (ext) => ext.name,
      );
      // Disabled and absent land in the same place: the dependent loads, the dep
      // is simply not there. No error, no warning.
      expect(fromGate).toEqual(["dep-user"]);
      expect(fromGate).toEqual(fromAbsent);
    } finally {
      await fs.rm(withDisabled, { recursive: true, force: true });
      await fs.rm(without, { recursive: true, force: true });
    }
  });
});