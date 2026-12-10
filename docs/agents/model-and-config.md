# Model and Config

## Model System (`src/core/config/`)

### Core Types
- **ModelRegistry**: stores models by name from provider configs. Built by `buildModelRegistry(config)`.
- **Live refresh**: for `fetchModels: true` providers, the provider-health sweep piggybacks `/v1/models` onto its probe -- fired once at manager startup, then on the interval -- and upserts results into the SHARED live registry with the same local-wins merge as boot. Upsert-only, never removal (running tasks hold locked placements), so a model a backend dropped stays selectable until restart. See [`providerHealthCheckIntervalSecs`](../config-reference.md#providerhealthcheckintervalsecs).
- **ModelEntry**: `{ name, temperature, contextLimit, reasoningEffort, tags, maxToolDifficulty }` per model in registry
- Model names use `provider/model` format (e.g., `ai365/qwen3.5-4b`) when a provider is active
- **`maxToolDifficulty`** on a model entry limits which tools are exposed to that model (1–5 scale). See [Tool Filtering](tools-and-skills.md#tool-filtering).
- **Modalities**: `inputModalities`/`outputModalities` are captured from `/v1/models` `architecture.*_modalities` when the provider reports them. Main-model selection surfaces (`/models`, `/model`, the `model` tool) hide entries that don't declare text in AND text out (`selectableModelKeys()` in `providers.ts`); entries without modality data always pass. The registry itself keeps every model, so pins and task placement are unaffected.

### Model Switching
- **By name**: `agent.model = "provider/model-name"` (setter emits `MODEL_CHANGE` hook)
- **Via ModelTool**: The LLM can call the `model` tool mid-conversation: `{"name": "model", "arguments": {"name": "provider/model-name"}}`

## Config System (`src/core/config/`)

### Core Defaults
All configurable defaults are defined in `src/core/core.config.json` as schema default layers.
Each config key defines its own resolution layers. Common patterns:
- **`defaultModel`**: schema chain CLI → profile → env → config (no built-in default); final selection then prefers config-file profile model, then CLI, then the provider's first model; see Model Resolution below (agent construction errors when nothing resolves)
- **`aiUrl`/`apiKey`**: provider → CLI → config → env → default (provider is the natural source)

Components (`Agent`, `LlmClient`, `TaskManager`, etc.) receive resolved values from callers
rather than importing constants directly. The `src/core/config/defaults.ts` module exports
only static path constants (`DEFAULT_PROFILES_SUBPATH`, `DEFAULT_CONFIG_FILENAME`, etc.)
and runtime fallbacks (`DEFAULT_SYSTEM_PROMPT_TEMPLATE`) that are not schema-configurable.
The skills path is computed dynamically via the config schema's `joinConfigDir:skills` compute function.

Extension-specific defaults (e.g., `bashTool` timeouts, `coreTools` search limits, compaction settings) are defined in each extension's `extension.json` configSchema.

### Config Resolution
- **`loadConfig(configPath, cliConfigDir, extParams)`**: loads config from file, else the config file at the resolved config dir (CLI `--config-dir` > `HOTDOG_CONFIG_DIR` env > `/etc/hotdog` > `~/.config/hotdog` XDG > bundled `examples/minimal-config/config` last resort; CWD `./config` auto-discovery removed). Merges extension defaults.
- **`buildConfig(cli)`**: single entry point for config resolution. Returns `{ resolved, modelRegistry, providers }`. Resolves each config key through its declared layers (CLI, config file, env, provider, profile, default).
- **`mergeExtensionConfigDefaults(defaultConfig, extParams)`**: merges extension-registered config defaults into base config
- **`normalizeConfigKeys(obj)`**: normalizes config keys to camelCase (snake_case and kebab-case both accepted, recursively); `env` objects (`bashTool.env`, `mcpServers[].env`) and `modelPricing` model ids pass through un-normalized (normalizing would rename env-var names and model ids; modelPricing rate entries still normalize)
- **`validateConfig(config, extensionSchemas)`**: validates config against core schema and extension schemas
- Schema numeric properties may declare `"minimum"`: a layer value below the bound is treated like a failed cast and resolution falls through to the next layer (see `uploadLimits.*` in `core.config.json`)

### Providers
Models are declared inside providers. Each provider has `name`, `url`, optional `apiKey`, and a list of `models`. The active provider is selected via the `--provider` CLI flag or the `defaultProvider` config key (`api_key`/`default_provider` work too: keys normalize to camelCase).

### Example Config
```json
{
  "providers": [
    {
      "name": "ai365",
      "url": "http://ai365.home:9292",
      "apiKey": "sk-...",
      "models": [
        {
          "name": "qwen3.5-4b",
          "tags": ["fast", "general"],
          "temperature": 0.3,
          "contextLimit": 32000,
          "maxToolDifficulty": 1
        },
        {
          "name": "qwen3.6-35b",
          "tags": ["powerful", "think"],
          "contextLimit": 64000
        }
      ]
    }
  ],
  "defaultProvider": "ai365",
  "defaultMaxToolDifficulty": 2,
  "toolCallDisplayFormat": "Tool [{}] {}",
  "tool_output_fmt": "  → {}",
  "hide_tools": false
}
```

In this example:
- The 4b model is restricted to difficulty-1 tools only.
- The 35b model inherits the config default of 2 (unless overridden by CLI).
- `--max-tool-difficulty 1` on the CLI would override both.

### Model Resolution
Model names flow through `buildConfig()` → `resolveModel()`. Effective priority:
1. Model of the active in-config profile (`profiles[profileName].model`)
2. CLI `--model`
3. First model of the active provider (when the provider defines a `models` array)
4. Schema chain: `--model` → merged profile model (`.profile.md` file wins over in-config) → env `HOTDOG_MODEL`/`AI_MODEL` → config `defaultModel`
5. Default: `null`, agent construction fails with `No model configured`; model-free subcommands (`profiles`, `sessions`) still work

At each step, `resolveModelWithProvider()` qualifies the name: if it contains `/` it is used as-is; if it matches a model of the active provider it is prefixed `provider/`; otherwise the bare name passes through (errors at validation if not in the registry).

### Profiles
Tool profiles control which tools are available to the agent. Profiles are defined in the config file under `profiles` and selected via `--profile` CLI flag or the `profile` config key.

- **`whitelist_tools`**: If specified, only these tools are available.
- **`blacklist_tools`**: These tools are excluded. All other tools remain available.
- **`model`**: Override the default model for this profile.
- **`reasoningEffort`**: Reasoning effort this profile pins. Chain: `/reasoning` override > profile pin > the model entry's `reasoningEffort` > unset.
- **`group`**: Model-group name (config `modelGroups`) binding task-worker placement to group fanout. Mutually exclusive with `model` (group wins, warned at spawn). Worker-only: session turns ignore it with a warning.
- **`manager`**: When true, enables manager-specific tools (`metadata.managerOnly` filtering, applied per-request before whitelist/blacklist).
- **`aspects`**: List of aspect names to include (loaded from `config/aspects/<name>.aspect.md`).
- **`codeMode`**: Experimental (`@experimental` tier). Opt this profile in to (`true`) or out of (`false`) the codemode extension's global `codeMode.enabled` default. Absent means the global default decides; non-boolean values are ignored. codemode is deprecated in favor of sauce: while sauce is enabled, codemode is hard-off for every agent and this bool has nothing to override (no configuration enables both).

**Profile Selection Priority**: `--profile` CLI flag > config `profile` > `"default"`

#### File-Based Profiles

Profiles can also be defined as `.profile.md` files in a `profiles/` directory (configurable via `profiles_path` in config). Each file uses YAML frontmatter followed by markdown body.

**Frontmatter fields**:
- **`name`**: Profile identifier (falls back to filename)
- **`description`**: Human-readable description
- **`blacklist-tools`**: Tools to exclude
- **`whitelist-tools`**: Tools to include
- **`model`**: Override model
- **`reasoning-effort`**: Reasoning effort pin (camelCase `reasoningEffort` also accepted)
- **`group`**: Model-group name for task-worker fanout (mutually exclusive with `model`; worker-only)
- **`aspects`**: List of aspect names
- **`codeMode`**: Opt in/out of codemode (experimental); overrides the global `codeMode.enabled` default for this profile. No effect while sauce is enabled (codemode is hard-off then; deprecated in favor of sauce)
- **`manager`**: Enable manager tools
- **`visible-worker`**: Mark as visible worker profile

**Markdown body**: Content that fills the `{body}` placeholder in the system prompt template.

**Merge rules**: When both a config profile and a `.profile.md` file profile exist for the same name, the file profile wins for `whitelistTools`, `blacklistTools`, and `manager`. The config profile wins for `model` and all other fields. `reasoningEffort` takes the config value when both sides declare it; the file's stands when config declares none.

**Reasoning effort**: resolved as `/reasoning` override > profile pin > model entry > unset, at every read site (session turns, the compaction estimator, spawned workers). Task workers omit the override rung -- they never inherit the delegating session's `/reasoning`.

### Config Registry (`src/core/extensions/config.ts`)

Manages extension-registered CLI flags and config parameters. Config params and CLI flags are defined declaratively in `extension.json` (configSchema and cli:flags) and automatically registered by the extension loader.

**Key methods**: `registerCliFlags(flags)`, `registerConfigParams(params)`, `getCliFlags()`, `getConfigParams()`, `getCliHelpText()`, `buildDefaults()`, `registerConfigSchema(key, schema)`, `validateConfig(config, schema)`.
