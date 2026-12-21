# CLI Subcommand Registration

Extensions can register CLI subcommands that are automatically discovered and dispatched without needing to be explicitly wired up in `src/core/main.ts`.

## How It Works

At startup, the CLI discovers extensions by reading `extension.json` files.
CLI flags and subcommand declarations from `extension.json` are registered immediately.

This enables `--help`, subcommand discovery, config loading without loading any extension code.
When a subcommand is invoked, extensions are loaded.

## Extension Metadata (extension.json)

Subcommands and CLI flags are declared in `extension.json`:

```json
{
  "name": "my-extension",
  "provides": ["cli:subcommands"],
  "cli:subcommands": [
    {
      "name": "my-cmd",
      "description": "Do something useful",
      "options": [
        {
          "name": "--verbose",
          "type": "boolean",
          "description": "Enable verbose output"
        }
      ]
    }
  ],
  "cli:flags": [
    {
      "short": "-x",
      "long": "--my-flag",
      "description": "My extension flag",
      "type": "string",
      "default": null
    }
  ]
}
```

### Subcommand Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | (required) | Subcommand name (e.g., "info", "show-prompt") |
| `description` | string | "" | Short description shown in help text |
| `options` | array | [] | Subcommand-specific options for help text |
| `skipRemoteModelFetch` | boolean | false | Boot without the network half of the model registry: providers' `fetchModels` `/v1/models` round trips are skipped entirely (static models only, no request, no offline timeout). For seats that serve no local model -- the desktop subcommand declares it so a remote window opens instantly. Because `buildConfig` runs before extension code loads, this must be declared here in metadata, not attached by the registration hook; a handler that does serve models hydrates `core.resolved.modelRegistry` itself via `buildModelRegistry` (see the desktop extension's local mode). |

### Option Fields

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Option name (e.g., "--json", "--session-id") |
| `type` | string | Option type: "boolean", "string", or "number" |
| `description` | string | Option description for help text |

### CLI Flag Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `short` | string | null | Short flag (e.g., '-x') |
| `long` | string | (required) | Long flag (e.g., '--my-flag') |
| `description` | string | "" | Help text for this flag |
| `type` | string | "string" | Flag type: 'string', 'boolean', 'number', 'array' |
| `default` | any | null | Default value when flag is not provided |
| `isSubcommand` | boolean | false | Also selects the subcommand named after the long form |

### Flags that select a subcommand

`isSubcommand: true` makes a flag an alias for a subcommand of the same name:
`-p`/`--prompt` sets `cli.subcommand = "prompt"` and puts the value in `cli.prompt`.

```json
"cli:flags": [
  { "short": "-p", "long": "--prompt", "description": "One-shot prompt", "type": "string", "isSubcommand": true }
]
```

This has to be declared in metadata rather than mapped in `create()`, because
`main()` exits before loading any extension when no subcommand will run. A flag
mapped by a `CLI_ARGS_PARSED` handler would be parsed, then dropped on the floor
with "No subcommand provided" -- the extension code that maps it never runs.
A flag declared `isSubcommand` without a `long` form is a config error.

## Creating a CLI Extension

### Minimal Example

```javascript
// extensions/my-subcommand/index.ts

export function create(core) {
  // Register subcommands if the registry is available
  if (core.cliSubcommandRegistry) {
    core.cliSubcommandRegistry.register("my-cmd", {
      description: "Do something useful",
      handler: async (cli, core) => {
        const { config, buildConfig } = core;
        console.log("Hello from my-cmd!");
      },
    });
  }

  return {};
}
```

### Extension Metadata

Each CLI extension needs an `extension.json` file declaring its capability:

```json
{
  "name": "example-ext",
  "provides": ["cli:subcommands"],
  "cli:subcommands": [
    {
      "name": "my-cmd",
      "description": "Do something useful"
    }
  ]
}
```

The `cli:subcommands` array is used for **discovery** (help text, `--help`, unknown subcommand messages). The actual handler is registered at runtime by the extension's `create()` function.

## Hook Registration (Alternative)

For more complex setups, extensions can register via the hook:

```javascript
import { HOOKS } from '../../core/hooks.ts';

export function create(core) {
  return {
    hooks: core.hooks ? {
      [HOOKS.CLI_SUBCOMMANDS_REGISTER]: async (registry) => {
        registry.register("my-cmd", {
          description: "Do something useful",
          handler: async (cli, core) => {
            // ...
          },
        });
      },
    } : undefined,
  };
}
```

## Built-in Subcommands

| Subcommand | Extension | Description |
|-----------|-----------|-------------|
| `info` | `ui-info-cli` | Show system info and diagnostics |
| `show-prompt` | `ui-info-cli` | Show rendered system prompt |
| `profiles` | `ui-info-cli` | List all available profiles with their tool restrictions |
| `sessions` | `ui-session-review-cli` | Manage session logs (show, delete, cleanup) |
| `prompt` | `ui-one-shot` | One-shot prompt mode — run a single prompt and exit |
| `cli` | `ui-interactive-cli` | Interactive CLI session (default when stdin is TTY) |
| `webui` | `webui` | Start the WebUI server (HTTP + WebSocket + frontend) |
| `rpc` | `ui-rpc` | Machine interface: persistent JSONL command/event session over stdin/stdout (`docs/machine-rpc.md`) |
| `cron` | `cron` | Scheduled tasks: `list` / `delete <name>` / `add <name> <expr> <prompt> [--once] [--worker-profile <name>]` |
| `workflow` | `workflows` | Workflow graphs: `validate`/`render`/`run`/`list`/`status`/`reconcile`/`cancel` over `*.workflow.yaml` |
| `rescue` | *(core)* | Config diagnostics; registered in `main()` and dispatched **before** `buildConfig()`, so it works when the config itself is broken (an extension-registered handler could never load in that state) |
