import fsPromises from "node:fs/promises";
import path from "node:path";
import { ConfigError } from "../error.ts";
import { deepMerge } from "@utils/objects.ts";
import { render } from "@utils/render.ts";
import { validate as validateSchema, castAs } from "@utils/json-schema.ts";
import { camelCase } from "@utils/strings.ts";
import { expandWorkspacePaths, DEFAULT_DENY_PATTERNS } from "@utils/workspace.ts";
import { findRemovedKeyHit, normalizeRemovedKey } from "./removed-keys.ts";
import { migrateUserGateDenyDefault } from "./migration.ts";
import { logger } from "@utils/logger.ts";

export * from "./defaults.ts";
export * from "./schema-loader.ts";
export * from "./profiles.ts";
export * from "./providers.ts";

export { validate, validateParams, formatValidationErrors } from "@utils/json-schema.ts";

import { DEFAULT_CONFIG_FILENAME, resolveConfigDir } from "./defaults.ts";
import {
  CONFIG_SCHEMA,
  getLayerDefault,
  ResolutionContext,
  type CoreConfigWithExtensions,
} from "./schema-loader.ts";
import {
  resolveAll,
  resolveKey,
  resolveModel,
  schemaDefaults,
  resolveExtensionConfig,
} from "./schema-loader.ts";
import type { ConfigRegistry } from "../extensions/config.ts";
import { ProfileManager, type ProfileDef, type SwitchProfile } from "./profiles.ts";
import { buildModelRegistry, initSystemPromptTemplate, ProviderDef, type ModelConfig } from "./providers.ts";

export function mergeExtensionConfigDefaults(
  defaultConfig: Record<string, unknown>,
  extParams: Array<{ key: string; defaults: unknown }> | null | undefined,
): Record<string, unknown> {
  if (!extParams || extParams.length === 0) {
    return defaultConfig;
  }

  const merged = { ...defaultConfig };

  for (const param of extParams) {
    if (merged[param.key] === undefined) {
      merged[param.key] = param.defaults;
    } else if (
      typeof merged[param.key] === "object" &&
      merged[param.key] !== null &&
      typeof param.defaults === "object" &&
      param.defaults !== null
    ) {
      merged[param.key] = deepMerge(merged[param.key] as object, param.defaults as object);
    }
  }

  return merged;
}

export function normalizeConfigKeys(obj: unknown): unknown {
  if (typeof obj !== "object" || obj === null) return obj;
  if (Array.isArray(obj)) return obj.map((item) => normalizeConfigKeys(item));

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    // `env` objects (mcpServers[].env, bashTool.env) map environment variable NAMES to values.
    // camelCasing their properties would rename the variables (http_proxy -> httpProxy); pass through verbatim.
    if (key === "env" && typeof value === "object" && value !== null) {
      normalized[key] = value;
      continue;
    }
    const camelKey = camelCase(key);
    // Same problem in `modelPricing`: its keys are model IDs, and "claude-3.5-sonnet" would camelCase into "claude3.5Sonnet"
    // Model keys stay verbatim; the rate entries below them normalize like any config.
    // Same in `services`: keys are raw manifest service names, read verbatim at
    // extensions.ts:642/:770; values are extension names (strings, pass through).
    // Same in `profiles`: keys are profile NAMES ("front-desk" would camelCase
    // into "frontDesk" and `--profile front-desk` would find nothing).
    if (
      (camelKey === "modelPricing" || camelKey === "services" || camelKey === "profiles") &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      normalized[camelKey] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .map(([model, rates]) => [model, normalizeConfigKeys(rates)])
      );
      continue;
    }
    // Same problem in `userGate`: `tools`/`shellTools` keys are TOOL NAME PATTERNS
    // ("mcp__db__query"); camelCase would mangle them so the approval glob matches
    // nothing while the file reads fine. Map keys stay verbatim; entries normalize.
    if (camelKey === "userGate" && typeof value === "object" && value !== null && !Array.isArray(value)) {
      const out: Record<string, unknown> = {};
      for (const [member, memberValue] of Object.entries(value as Record<string, unknown>)) {
        const camelMember = camelCase(member);
        const isPatternMap =
          (camelMember === "tools" || camelMember === "shellTools") &&
          typeof memberValue === "object" &&
          memberValue !== null &&
          !Array.isArray(memberValue);
        out[camelMember] = isPatternMap
          ? Object.fromEntries(
              Object.entries(memberValue as Record<string, unknown>)
                  .map(([pattern, entry]) => [pattern, normalizeConfigKeys(entry)]),
            )
          : normalizeConfigKeys(memberValue);
      }
      normalized[camelKey] = out;
      continue;
    }
    normalized[camelKey] = normalizeConfigKeys(value);
  }
  return normalized;
}

// Loaded (non-resolved) config: schema keys with literal defaults (schemaDefaults),
// plus raw config-file passthrough keys that are not schema keys (providers, colors palette).
// profileDef is set at runtime.
export type DefaultConfig = CoreConfigWithExtensions & {
  providers: ProviderDef[] | null;
  colors: unknown;
};

export function getDefaultConfig(extParams?: Array<{ key: string; defaults: unknown }>): DefaultConfig {
  const baseConfig: Record<string, unknown> = {
    ...schemaDefaults(CONFIG_SCHEMA),
    providers: [],
    colors: null,
    profileDef: null,
  };

  return castAs<DefaultConfig>(mergeExtensionConfigDefaults(baseConfig, extParams));
}

// A config value that is EXACTLY "$VAR" or "${VAR}" resolves from the environment at load.
// Whole-string only: embedded interpolation would collide with legitimate `$` in prompts, display formats, and prices.
const ENV_REF_REGEX = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/;

/** The variable name a whole-string `$VAR` / `${VAR}` config value refers to,
 *  or null. The one reader of ENV_REF_REGEX, so diagnostics (rescue) and the
 *  loader agree on exactly which strings are references. */
export function envRefName(value: string): string | null {
  const match = ENV_REF_REGEX.exec(value);
  return match ? (match[1] ?? match[2]!) : null;
}

/**
 * Replace whole-string `$VAR` / `${VAR}` config values with environment values (recursing through objects and arrays).
 * An unset variable is a hard config error at startup: the whole-string shape
 * is an explicit reference with no escape syntax, so failing loud beats the
 * old resolve-to-empty -- a typo'd name would otherwise sail through as no
 * credentials and die at the first provider request.
 */
export function interpolateEnvVars(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
): unknown {
  if (typeof value === "string") {
    const name = envRefName(value);
    if (name === null) return value;
    const resolved = env[name];
    if (resolved === undefined) {
      throw new ConfigError(
        `Config value "${value}" references unset environment variable "${name}". ` +
          `Export ${name} or remove the reference.`,
      );
    }
    return resolved;
  }
  if (Array.isArray(value)) return value.map((item) => interpolateEnvVars(item, env));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = interpolateEnvVars(item, env);
    }
    return out;
  }
  return value;
}

export async function loadConfig(
  configPath?: string | null,
  cliConfigDir?: string | null,
  extParams?: Array<{ key: string; defaults: unknown }>,
): Promise<DefaultConfig> {
  let configPathToUse = configPath;
  if (!configPathToUse) {
    const configDir = resolveConfigDir(cliConfigDir);
    const configFilePath = path.join(configDir, DEFAULT_CONFIG_FILENAME);
    try {
      await fsPromises.access(configFilePath);
      configPathToUse = configFilePath;
    } catch {}
  }

  if (!configPathToUse) {
    return getDefaultConfig(extParams);
  }

  // Validate that the path actually exists when user explicitly provided one
  if (configPath) {
    try {
      await fsPromises.access(configPathToUse);
    } catch {
      throw ConfigError.LoadFailed(configPathToUse, "Config file does not exist or is not readable");
    }
  }

  try {
    const content = await fsPromises.readFile(configPathToUse, "utf-8");
    // First-run migration rides every read of the file: an old-shape userGate
    // (no explicit deny) gets the pre-redesign default written in, and THIS
    // run merges the migrated shape. Idempotent -- after the write the file
    // carries `deny` and detection is a no-op.
    const raw = await migrateUserGateDenyDefault(configPathToUse, content, JSON.parse(content));
    warnRemovedConfigKeys(raw);
    return deepMerge(
      getDefaultConfig(extParams),
      normalizeConfigKeys(interpolateEnvVars(raw)) as object,
    ) as DefaultConfig;
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    const err = ConfigError.LoadFailed(configPathToUse, (e as Error).message);
    err.cause = e;
    throw err;
  }
}

/**
 * Boot nudge for removed config keys: presence must not be fatal (the load
 * path never failed on them, and the value is ignored), but silence lets a
 * dead knob masquerade as a live one. Every REMOVED_KEYS occurrence at the
 * file's ROOT warns once per load -- the retired `thinker` knob's file key
 * lives there. Nested occurrences (maxToolOutputLines inside bashTool) are
 * rescue's beat, not this pass: it reads the parsed root, not the tree.
 * The tombstone table is shared with `hotdog rescue`, which carries the full
 * line-pointing verdict.
 *
 * Once per key per process: boot reads the file twice (the pre-config early
 * error check and buildConfig), and a duplicated nudge reads as a bug.
 * Ceiling, stated: an embedded host that loads a second config file carrying
 * the same key stays quiet about the second file.
 */
const warnedRemovedKeys = new Set<string>();

// Machine surfaces (docs/machine-rpc.md: stdout carries only records) decide
// their log stream after argv is parsed, but the early pre-parse config peek
// reads the same file before that decision exists. main() holds removed-key
// warnings across the peek and flushes them once the stream is decided, so a
// boot nudge never rides a machine surface's record stream.
let holdRemovedKeys = false;
const heldRemovedKeyWarnings: Array<[norm: string, message: string]> = [];

/** Begin holding removed-key warnings (main.ts wraps the early peek with it). */
export function holdRemovedKeyWarnings(): void {
  holdRemovedKeys = true;
}

/**
 * Release the hold and emit what it collected. Idempotent -- a flush without
 * a hold is a no-op. The dedupe mark lands HERE, not at hold time, so a later
 * loadConfig in the same process stays quiet about the same key; a held copy
 * that duplicates one already marked is dropped at flush.
 */
export function flushRemovedKeyWarnings(): void {
  holdRemovedKeys = false;
  for (const [norm, message] of heldRemovedKeyWarnings.splice(0)) {
    if (warnedRemovedKeys.has(norm)) continue;
    warnedRemovedKeys.add(norm);
    logger.warn(message);
  }
}

/** Test seam: the process-wide dedupe is the documented ceiling, but a test
 *  that WARNED the key (rescue's own harness) must not silence the next
 *  file's load in a shared runner process. Never called in product paths. */
export function resetRemovedKeyWarningsForTesting(): void {
  warnedRemovedKeys.clear();
}

function warnRemovedConfigKeys(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    const hit = findRemovedKeyHit(key);
    if (!hit) continue;
    const norm = normalizeRemovedKey(key);
    if (warnedRemovedKeys.has(norm)) continue;
    // Name the key as the user wrote it (rescue's style), explain with the
    // tombstone's plain user note (the boot nudge is user output and never
    // speaks retirement archaeology).
    const message =
      `config key "${key}" is removed and ignored - replaced by ${hit.replacement}. ` +
      (hit.note ? `${hit.note} ` : "") +
      "Run `hotdog rescue` for the line.";
    if (holdRemovedKeys) {
      heldRemovedKeyWarnings.push([norm, message]);
      continue;
    }
    warnedRemovedKeys.add(norm);
    logger.warn(message);
  }
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateConfig(
  config: unknown,
  extensionSchemas?: Array<{ key: string; schema: unknown }>,
): ValidationResult {
  const errors: string[] = [];
  const configAny = config as Record<string, unknown>;

  for (const [keyName, schemaKey] of Object.entries(CONFIG_SCHEMA)) {
    const value = configAny[keyName];
    if (value === undefined || value === null) continue;

    const schemaErrors = validateSchema(value, schemaKey, keyName);
    errors.push(...schemaErrors);
  }

  if (extensionSchemas) {
    for (const { key, schema } of extensionSchemas) {
      const value = configAny[key];
      if (value && schema) {
        const schemaErrors = validateSchema(value, schema, key);
        errors.push(...schemaErrors);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function failOnInvalidConfig(result: ValidationResult): void {
  if (!result.valid) {
    throw ConfigError.ValidationError(result.errors);
  }
}

// Keys match config schema property names; nullable strings also accept null since the CLI parser emits null for missing values.
export interface CliArgv {
  config?: string | null;
  configDir?: string | null;
  profilesPath?: string | null;
  model?: string | null;
  prompt?: string | null;
  systemPromptTemplate?: string | null;
  [key: string]: unknown;
}

// Added by buildAgentConfig on top of the schema-resolved keys.
export interface BuildAgentConfigExtra {
  /** Resolved model, or null when no layer supplies one (agent creation fails with a ConfigError). */
  model: string | null;
  configDir: string;
  profile: Record<string, unknown>;
  profileBody: string;
  activeProvider: string | null;
  systemPromptTemplate: string;
  profiles: Record<string, SwitchProfile>;
  modelRegistry: Record<string, ModelConfig>;
  /** Centralized profile manager - use this instead of manual path construction. */
  profileManager: ProfileManager;
  /** Concrete absolute workspace roots (expanded from workspace.paths). */
  workspaceRoots: string[];
  /** Workspace path denylist rules (resolved workspace.deny). */
  workspaceDeny: readonly string[];
  chatTimeout: number;
  maxRetries: number;
}

// Resolved schema keys + extra properties, as returned by buildAgentConfig()/buildConfig().
// Not to be confused with Agent.AgentConfig, the runtime config the Agent class reads.
export type BuildAgentConfig = CoreConfigWithExtensions & BuildAgentConfigExtra;

// Single config build pipeline:
// load config with extension defaults -> buildAgentConfig -> model registry -> resolve + validate extension config.
// Pass a ConfigRegistry to include extension config resolution/validation; without one this is the core-only pipeline.
export async function buildConfig(
  cliArgv: CliArgv,
  configRegistry?: ConfigRegistry,
  opts: { skipRemoteModelFetch?: boolean } = {},
): Promise<{
  resolved: BuildAgentConfig;
  config: CoreConfigWithExtensions;
  modelRegistry: Record<string, ModelConfig>;
  providers: ProviderDef[];
}> {
  const extParams = configRegistry?.getConfigParams();

  // An explicitly requested config dir must exist: a typo'd --config-dir / HOTDOG_CONFIG_DIR
  // would otherwise silently discard the providers/keys/model and surface later as a generic "No AI URL configured".
  // An EXISTING dir with no defaults.json stays legal -- that is the isolation pattern (pure defaults + CLI flags).
  // Enforced here, on the session-launch path, instead of loadConfig: diagnostics (info --config-debug, the early bootstrap)
  // must be able to look at a missing/broken config without crashing.
  if ((cliArgv.configDir || process.env.HOTDOG_CONFIG_DIR) && !cliArgv.config) {
    const explicitDir = resolveConfigDir(cliArgv.configDir ?? undefined);
    try {
      await fsPromises.access(explicitDir);
    } catch {
      throw ConfigError.LoadFailed(
        explicitDir,
        "Config directory does not exist (explicitly requested via --config-dir / HOTDOG_CONFIG_DIR)",
      );
    }
  }

  const configDir = resolveConfigDir(cliArgv.configDir ?? undefined);

  const config = await loadConfig(cliArgv.config ?? undefined, cliArgv.configDir ?? undefined, extParams);

  const resolved = await buildAgentConfig({
    cli: cliArgv,
    config: config as CoreConfigWithExtensions,
    configDir,
    providers: config.providers || [],
    defaultModel: getLayerDefault(CONFIG_SCHEMA.defaultModel) as string | null,
  });

  // opts.skipRemoteModelFetch comes from the subcommand's metadata
  // (SubcommandDefinition.skipRemoteModelFetch): the no-local-model seats
  // (remote desktop window) must not pay a fetchModels timeout at boot.
  // The registry stays a static-only catalog -- present, truthy, hydratable
  // later via buildModelRegistry by a handler that does serve models.
  const modelRegistry = await buildModelRegistry(
    {
      providers: castAs<ProviderDef[]>(config.providers || []),
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
    },
    castAs<number>(resolved.contextLimit),
    { skipRemoteFetch: opts.skipRemoteModelFetch === true },
  );
  resolved.modelRegistry = modelRegistry;

  if (extParams) {
    const extContext: ResolutionContext = {
      cli: cliArgv,
      config: config as Record<string, unknown>,
      configDir: resolved.configDir,
      provider: null,
      profile: resolved.profileDef,
      profileName: resolved.profileName,
    };
    const resolvedExtConfig = resolveExtensionConfig(extParams, extContext);
    Object.assign(config as Record<string, unknown>, resolvedExtConfig);

    const extensionSchemas = extParams.filter((p) => p.schema).map((p) => ({ key: p.key, schema: p.schema }));
    failOnInvalidConfig(validateConfig(config as CoreConfigWithExtensions, extensionSchemas));
  }

  return {
    resolved,
    config: config as CoreConfigWithExtensions,
    modelRegistry,
    providers: (config.providers || []) as ProviderDef[],
  };
}

export async function buildAgentConfig(options: {
  cli: CliArgv;
  config: CoreConfigWithExtensions;
  configDir: string;
  providers?: ProviderDef[];
  defaultModel?: string | null;
}): Promise<BuildAgentConfig> {
  const {
    cli,
    config,
    configDir,
    providers = [],
    defaultModel = getLayerDefault(CONFIG_SCHEMA.defaultModel) as string | null,
  } = options;

  const context: ResolutionContext = { cli, config, configDir };

  const profileName = castAs<string>(resolveKey("profileName", CONFIG_SCHEMA.profileName, context));
  // Resolve profilesPath through schema layers (cli -> config -> compute joinConfigDir)
  const profilesPath = castAs<string>(resolveKey("profilesPath", CONFIG_SCHEMA.profilesPath, context));

  const profileManager = await ProfileManager.create(profilesPath, config.profiles || {});
  const configProfile = config.profiles?.[profileName] ?? null;
  const fileProfile = profileManager.getFileProfiles()[profileName] || null;

  const providerName = castAs<string | undefined>(resolveKey("provider", CONFIG_SCHEMA.provider, context));
  const provider = providerName ? providers.find((p) => p.name === providerName) : null;

  let profile: ProfileDef = {
    ...configProfile,
    ...(normalizeConfigKeys(fileProfile || {}) as ProfileDef),
  };
  const resolvedContext: ResolutionContext = {
    ...context,
    provider,
    profile,
    profileName,
    profilesPath,
  };
  const resolved = resolveAll(CONFIG_SCHEMA, resolvedContext);

  // resolved.defaultModel is the full schema chain (CLI > profile > env > config > default), so
  // the HOTDOG_MODEL / AI_MODEL env layers reach the final model; the raw config.defaultModel would bypass the env vars.
  const model = resolveModel(
    cli.model ?? undefined,
    configProfile?.model,
    resolved.defaultModel ?? null,
    provider,
    defaultModel,
  );

  const profileBody = fileProfile?.body?.trim()
    ? cli.prompt
      ? (() => {
          try {
            return render(fileProfile.body, { ARGS: cli.prompt });
          } catch {
            return fileProfile.body;
          }
        })()
      : fileProfile.body
    : "";

  const systemPromptTemplate = await initSystemPromptTemplate(
    cli.systemPromptTemplate || config.systemPromptTemplate,
    configDir,
  );

  const profiles = profileManager.getProfilesForSwitch();

  // Workspace roots: workspace.paths when present, else the legacy raw cwdBoundary/workspaceRoot keys,
  // else the process CWD. expandWorkspacePaths validates and expands tilde and globs;
  // paths that do not exist are dropped with a warning (fatal only if nothing survives).
  const legacyRoot =
    typeof config.cwdBoundary === "string" && config.cwdBoundary
      ? config.cwdBoundary
      : typeof config.workspaceRoot === "string" && config.workspaceRoot
        ? config.workspaceRoot
        : null;
  const workspaceRoots = expandWorkspacePaths(
    ((resolved.workspace?.paths as readonly string[] | undefined) ??
      (legacyRoot ? [legacyRoot] : ["."])) as readonly string[],
  );
  // workspace.deny resolves through the schema (default in core.config.json); the ?? only guards non-schema resolution paths.
  const workspaceDeny = (resolved.workspace?.deny as string[] | undefined) ?? DEFAULT_DENY_PATTERNS;

  return castAs<BuildAgentConfig>({
    ...resolved,
    profilesPath,
    model,
    configDir,
    profileDef: profile,
    profileBody,
    activeProvider: provider?.name || null,
    systemPromptTemplate,
    profiles,
    workspaceRoots,
    workspaceDeny,
    modelRegistry: {},
    profileManager,
  });
}
