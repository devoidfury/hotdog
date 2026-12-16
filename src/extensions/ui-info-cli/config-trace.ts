// `hotdog info --config-debug`: the config-resolution layer trace. Resolves
// via the real resolver, then re-walks the schema layers purely for display.
import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG_FILENAME } from "@core/config/defaults.ts";
import type { BuildAgentConfig, CliArgv, DefaultConfig } from "@core/config/index.ts";
import { getDefaultConfig, ProviderDef, resolveConfigDir } from "@core/config/index.ts";
import { ProfileDef } from "@core/config/profiles.ts";
import {
  CONFIG_SCHEMA,
  resolveKey,
  resolveLayerValue,
  type SchemaProperty,
  type SchemaLayer,
} from "@core/config/schema-loader.ts";
import { ensureProfileManager } from "./profiles.ts";
import { applyContentFilter } from "@core/content-filter.ts";
import type { HookSystem } from "@core/hooks.ts";

interface TraceLayer extends SchemaLayer {
  matched?: boolean;
  value?: unknown;
  castSkipped?: boolean;
  castedValue?: unknown;
}

interface TraceResult {
  key: string;
  type: string;
  layers: TraceLayer[];
  resolvedValue: unknown;
  resolvedFrom: string | null;
}

interface TraceContext {
  cli: CliArgv;
  config: Record<string, unknown>;
  provider: ProviderDef | null;
  profile: Partial<ProfileDef>;
  profileName: string;
  profilesPath: string;
  [key: string]: unknown;
}

// Resolves via the real resolver, then re-walks layers only for the trace display.
function traceConfigResolution(keyName: string, schema: SchemaProperty, context: TraceContext): TraceResult {
  const layers = schema.layers as SchemaLayer[] | undefined;
  const result: TraceResult = {
    key: keyName,
    type: schema.type || "unknown",
    layers: [],
    resolvedValue: undefined,
    resolvedFrom: null,
  };

  result.resolvedValue = resolveKey(keyName, schema, context);

  for (const layer of layers || []) {
    const layerInfo: TraceLayer = {
      ...layer,
      matched: false,
      value: undefined,
    };

    if ("default" in layer) {
      const defaultValue = resolveLayerValue(layer, context);
      layerInfo.matched = true;
      layerInfo.value = defaultValue;
      result.resolvedFrom = "default";
      result.layers.push(layerInfo);
      break;
    }

    const value = resolveLayerValue(layer, context);
    layerInfo.value = value;

    if (value !== undefined && value !== null && value !== "") {
      if (layer.cast && typeof layer.cast === "function") {
        const casted = layer.cast(value, context);
        if (casted === undefined) {
          layerInfo.castSkipped = true;
          result.layers.push(layerInfo);
          continue;
        }
        layerInfo.matched = true;
        layerInfo.castedValue = casted;
        result.resolvedFrom = `${layer.source}${layer.key ? ` (${layer.key})` : layer.path ? ` (${layer.path})` : ""}`;
        result.layers.push(layerInfo);
        break;
      }
      layerInfo.matched = true;
      result.resolvedFrom = `${layer.source}${layer.key ? ` (${layer.key})` : layer.path ? ` (${layer.path})` : ""}`;
      result.layers.push(layerInfo);
      break;
    }

    result.layers.push(layerInfo);
  }

  return result;
}

export async function printConfigDebug(
  cli: CliArgv,
  config: DefaultConfig,
  providers: ProviderDef[],
  resolved: BuildAgentConfig,
  hooks?: HookSystem,
): Promise<number> {
  const out = (line = "") => console.log(
    hooks ? (applyContentFilter(hooks, "diagnostic", line, { surface: "config-debug", format: "text" }) as string) : line,
  );
  const jsonText = (value: unknown): string => JSON.stringify(
    hooks ? applyContentFilter(hooks, "diagnostic", value, { surface: "config-debug", format: "json" }) : value,
  );
  // Wrap a keyed value so structural key-name redaction sees the config key.
  const filterForKey = (key: string, value: unknown): unknown => {
    if (!hooks) return value;
    const wrapped = applyContentFilter(hooks, "diagnostic", { [key]: value }, {
      surface: "config-debug",
      format: "json",
    }) as Record<string, unknown>;
    return wrapped[key];
  };
  const profileName = (cli.profile as string) || config.profileName || "default";
  const configDir = resolved.configDir || resolveConfigDir(cli.configDir);
  const profilesPath = resolved.profilesPath || path.join(configDir, "profiles");
  const profileManager = await ensureProfileManager(resolved, config, profilesPath);
  const configProfile: ProfileDef | null = config.profiles?.[profileName] ?? null;
  const fileProfile: ProfileDef | null = profileManager.getFileProfiles()[profileName] ?? null;

  const providerName = (cli.provider as string) || config.defaultProvider;
  const provider = providerName ? (providers.find((p) => p.name === providerName) ?? null) : null;

  // File profile wins on conflict, but only for fields it actually sets.
  const profile: Partial<ProfileDef> = {};
  if (configProfile) {
    Object.assign(profile, configProfile);
  }
  if (fileProfile) {
    if (fileProfile.whitelistTools != null) profile.whitelistTools = fileProfile.whitelistTools;
    if (fileProfile.blacklistTools?.length) profile.blacklistTools = fileProfile.blacklistTools;
    if (fileProfile.manager) profile.manager = true;
  }

  const context: TraceContext = {
    cli,
    config,
    provider,
    profile,
    profileName,
    profilesPath,
  };

  out("=== Config Resolution Debug ===");
  out();
  out(`Profile: ${profileName}`);
  out(`Provider: ${provider?.name || "(none)"}`);
  out(`CLI config path: ${cli.config || "(none)"}`);
  out(
    `Config file: ${cli.config || (config.profilesPath ? path.join(config.profilesPath, "..", "defaults.json") : "(defaults only)")}`,
  );
  out();

  for (const [keyName, keySchema] of Object.entries(CONFIG_SCHEMA)) {
    const trace = traceConfigResolution(keyName, keySchema, context);
    const resolvedShown = filterForKey(keyName, trace.resolvedValue);
    const valueStr =
      resolvedShown === undefined
        ? "(undefined)"
        : typeof resolvedShown === "object"
          ? jsonText(resolvedShown)
          : String(resolvedShown);

    out(`  ${keyName.padEnd(25)} → ${valueStr}`);
    out(`    Source: ${trace.resolvedFrom || "(none)"}`);
    out(`    Type: ${trace.type}`);

    for (const layer of trace.layers) {
      const status = layer.matched ? "✓" : layer.castSkipped ? "✗ (cast)" : "·";
      const layerDesc =
        layer.source === "default"
          ? `default: ${jsonText(filterForKey(keyName, layer.default))}`
          : `${layer.source}${layer.key ? ` [${layer.key}]` : layer.path ? ` [${layer.path}]` : ""}`;
      const layerValueShown = layer.value === undefined ? undefined : filterForKey(keyName, layer.value);
      out(
        `      ${status} ${layerDesc}${layerValueShown !== undefined ? ` → ${jsonText(layerValueShown)}` : ""}`,
      );
    }
    out();
  }

  out("=== Non-Declarative Values ===");
  out();
  out(`  ${"model".padEnd(25)} → ${resolved.model || "(none)"}`);
  out(`  ${"profileName".padEnd(25)} → ${resolved.profileName}`);
  out(`  ${"activeProvider".padEnd(25)} → ${resolved.activeProvider || "(none)"}`);
  out(
    `  ${"profile.whitelistTools".padEnd(25)} → ${(resolved.profileDef?.whitelistTools as string[]) ? JSON.stringify(resolved.profileDef!.whitelistTools) : "(none)"}`,
  );
  out(
    `  ${"profile.blacklistTools".padEnd(25)} → ${JSON.stringify((resolved.profileDef?.blacklistTools as string[]) || [])}`,
  );
  out(`  ${"profile.manager".padEnd(25)} → ${(resolved.profileDef?.manager as boolean) || false}`);
  out(
    `  ${"profile.body".padEnd(25)} → ${resolved.profileBody ? `(${(resolved.profileBody as string).length} chars)` : "(none)"}`,
  );
  out();

  out("=== Config File Sources ===");
  out();
  const resolvedConfigPath = path.join(configDir, DEFAULT_CONFIG_FILENAME);

  const resolvedExists = await checkFileExists(resolvedConfigPath);

  out(`  Config dir: ${configDir}`);
  out(`  Config file (${resolvedConfigPath}): ${resolvedExists ? "EXISTS" : "not found"}`);
  out();

  out("=== Extension Config ===");
  out();
  const coreConfigKeys = new Set([...Object.keys(getDefaultConfig())]);
  const extConfigs = Object.entries(config).filter(([k]) => !coreConfigKeys.has(k));
  if (extConfigs.length > 0) {
    for (const [extKey, extVal] of extConfigs) {
      const shown = filterForKey(extKey, extVal);
      out(
        `  ${extKey.padEnd(25)} → ${typeof shown === "object" ? jsonText(shown) : String(shown)}`,
      );
    }
  } else {
    out("  (no extension-specific config)");
  }
  out();

  return 0;
}

async function checkFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
