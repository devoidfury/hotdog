# `defaults.json` Configuration Reference

The `defaults.json` file is the main configuration file for hotdog. It lives in the [config directory](#config-directory-resolution) and controls providers, models, formatting, profiles, extensions, and more.

## Table of Contents

- [Config Directory Resolution](#config-directory-resolution)
- [File Format & Key Normalization](#file-format--key-normalization)
- [Resolution Layers](#resolution-layers)
- [Config Diagnostics & Repair (`hotdog rescue`)](#config-diagnostics--repair-hotdog-rescue)
- [Core Settings](#core-settings)
- [Providers & Models](#providers--models)
- [Profiles (in-config)](#profiles-in-config)
- [Extension Settings](#extension-settings)
- [Environment Variables](#environment-variables)
- [Example Configurations](#example-configurations)

---

## Config Directory Resolution

The config directory is resolved in the following order:

| Priority | Source | Example |
|----------|--------|---------|
| 1 | CLI flag `--config-dir` | `hotdog --config-dir /custom/config` |
| 2 | `HOTDOG_CONFIG_DIR` env var | `export HOTDOG_CONFIG_DIR=~/.hotdog` |
| 3 | `/etc/hotdog` (system-wide) | `/etc/hotdog/defaults.json` |
| 4 | XDG: `~/.config/hotdog` (user-specific, recommended) | `~/.config/hotdog/defaults.json` |
| 5 | Bundled example fallback: `examples/minimal-config/config` (shipped with hotdog) | `<hotdog>/examples/minimal-config/config/defaults.json` |

The config file itself is always named `defaults.json`.

Sources 1-2 are explicit: the directory must exist, or hotdog fails at startup instead of silently falling through. An existing explicit directory without a `defaults.json` is legal and means pure built-in defaults plus CLI flags (the isolation pattern). Only the unflagged chain (3-5) falls through, ending in the bundled example with a warning.

**Removed: `./config` (CWD-relative) auto-discovery.** A cloned repository shipping a `config/defaults.json` used to silently own the session -- repo-set `extensionPaths` load third-party code at startup, repo-set provider URLs redirect your conversations and API key. Resolution no longer touches the current working directory; an existing `./config` under unflagged resolution logs a one-time warning naming the skipped directory. Project-local configs are still available as an explicit opt-in for trusted directories: `hotdog --config-dir config` or `HOTDOG_CONFIG_DIR=./config`.

Copy the bundled `examples/minimal-config/config` to `~/.config/hotdog` or `/etc/hotdog` to persist your config, or use `HOTDOG_CONFIG_DIR`/`--config-dir` to keep this folder wherever you want it.

---

## File Format & Key Normalization

The config file is standard JSON. Keys may be written in `camelCase`, `kebab-case` or `snake_case`, internally normalized to `camelCased`:

```json
{
  "default_model": "provider/model-name",
  "hideTools": true,
  "chat-timeout-secs": 600
}
```

All three forms above are equivalent.

**Environment interpolation.** A string value that is *exactly* `$VAR` or `${VAR}` is replaced with that environment variable's value at load. This is how keys get into config without a wrapper script:

```json
{ "api_key": "$MY_API_TOKEN" }
```

Rules: whole-string only (`"http://$HOST"` and `"cost $5"` are left alone); an unset variable is a hard config error at startup, not a silent literal. No escape syntax -- there is no way to write a literal value that is exactly `$SOMETHING`. `env` objects (`bashTool.env`, `mcpServers[].env`) are exempt from key normalization and keep variable names verbatim (`http_proxy`, not `httpProxy`), and so are the model ids in [`modelPricing`](#modelpricing) -- their rate entries still normalize normally. The same exemption covers the keys of the two [`userGate`](#usergate) pattern maps (`tools`, `shellTools`): those keys are TOOL NAME patterns, not config keys, so `mcp__db__query` stays `mcp__db__query` (camelCasing it renames the tool the pattern was written to reach); the pattern map's own members and each entry below it still normalize.

---

## Resolution Layers

Each config value is resolved by walking a priority chain **defined per key** in `src/core/core.config.json` (and each extension's `configSchema`). There is no single global order. Common patterns:

- **Most keys:** CLI flag > `defaults.json` > schema default
- **Profile-aware keys** (e.g., `defaultModel`): a profile layer sits in the chain, between CLI and config
- **Env-aware keys:** an env layer is included where declared (see per-key entries)
- **`aiUrl`/`apiKey`:** resolve from the active **provider first** (provider > CLI > config > env > default), since the provider's URL and API key are the natural source

This document covers resolution (which layer wins); what a mid-run save actually applies to the live process, and what still needs a restart, is in [config-live.md](config-live.md).

### Available Layer Sources

| Layer | Source | Description |
|-------|--------|-------------|
| **CLI** | `--flag` arguments | Set via the command line. |
| **Config** | `defaults.json` | Your config file values. |
| **Env** | Environment variables | Set via `export` or shell. |
| **Profile** | Active profile | Values from the selected profile (model, tool restrictions). |
| **Provider** | Active provider | `aiUrl`/`apiKey` only: the provider's URL and API key. |
| **Default** | Schema defaults | Fallbacks declared in `core.config.json` / extension schemas. |

A numeric schema property may declare `"minimum"`. A layer value that casts to a number below the bound is rejected like a failed cast: resolution skips that layer and continues to the next (legacy alias, then default), so one out-of-bounds value can never override a sane default. Defaults are repo-authored and not bounds-checked. A config-file violation is also a hard startup error (the JSON-Schema validator enforces `minimum` on the merged config); the fall-through covers the CLI/env layers validation never sees. Bounds follow consumer semantics: `0` is kept legal where it is a coherent posture (`uploadLimits.*` reject-all, `maxToolCallsPerIteration: 0` = no tools, `bashTool.maxTimeoutMs: 0` = cap disabled) and illegal where it misfires (`bashTool.bashTimeoutMs: 0` arms a ~1ms kill timer, `contextLimit: 0` poisons compaction math). `taskLanesPerProvider` is deliberately unbounded: below 1 means unlimited.

---

## Config Diagnostics & Repair (`hotdog rescue`)

`hotdog rescue` runs **before** anything loads the config, so it reaches you exactly when startup cannot:

- `hotdog rescue` reports the config-dir resolution chain, per-file verdicts (missing / broken / ok), the exact line and caret for a JSON grammar error, JSONC-isms (comments, trailing commas, BOM), unknown/duplicate/removed keys with did-you-mean, schema violations, **unset `$VAR` / `${VAR}` references** (the whole-string values `interpolateEnvVars` dies on at boot) with file, line and column, and **out-of-set enum values** with key path, line, column, the offending value as shipped, and the accepted set.
- `hotdog rescue fix` repairs what it can and keeps a `.bak` of the pre-fix bytes: it strips JSONC-isms so the strict loader parses the file again, and resets each out-of-set enum value to the schema's default -- or, **when the schema declares no default, removes the key** so the built-in default applies (it says so plainly in the report). The enum edit is surgical: only the offending value token (plus, for a removal, one separator comma) is touched -- comments, formatting and every other byte of your file survive. Writes are atomic (temp + rename) and re-verified after landing; a repair that cannot be verified is rolled back to the exact pre-fix bytes. An unset environment reference is reported but never rewritten -- there is no value to put there; export the variable or remove the key.
- `hotdog rescue --json` answers with a pure JSON envelope (findings carry the key, line, column, accepted set, default and whether `fix` repaired it). The envelope also carries `model_in_config`: whether defaults.json itself names a model (top-level `defaultModel`, a provider `defaultModel`, or a non-empty provider `models` array; a missing file counts as `false`). `false` is advisory, not a problem -- `--model`, `HOTDOG_MODEL`, or a profile pin can still supply one -- and the prose renderer prints the same note as `Model readiness:`.

Enum coverage is schema-driven: core keys with closed sets (`logLevel`, `logTarget`, `toolExec`, `execFence`) and nested extension leaves (`compaction.strategy`, `webSearch.provider`, ...) ride the same stage -- any future enum gets diagnosis and repair with no special-casing. A value outside its set is a **hard startup error** (invalid settings keep failing boot); when that happens the fatal message names every offending key, its accepted set, and `hotdog rescue fix`:

```text
ENUM: "logLevel" (line 2, column 15) = "verbos" not in the accepted set ["debug", "info", "warn", "error"]
```

One honest note on comments: to the strict loader a file with comments is a *broken* file, so `fix` removes the comments too (that is how it makes the file bootable again) -- the `.bak` keeps them. The enum repair itself never touches comment bytes; when both problems share a file, one `fix` pass lands both repairs in one write behind one `.bak`.

---

## Core Settings

These are the top-level configuration keys available in `defaults.json`. Keys not listed here either have no config-file layer (CLI-only or schema-only) or are nested within extension objects.

### `defaultModel`

- **Type:** `string`
- **CLI flag:** `--model`
- **Default:** none (required)
- **Resolution:** config-file profile model > CLI `--model` > active provider's first model > schema chain (CLI > merged profile > env `HOTDOG_MODEL`/`AI_MODEL` > config) > null

The default AI model used when no other model is specified. Format: `providerName/modelName`.

There is no built-in fallback model: when nothing in the resolution chain supplies one, the resolved model is null and agent creation (interactive mode, one-shot prompts, WebUI sessions) fails with a `No model configured` configuration error. Model-free subcommands (`profiles`, `sessions`) still work with an incomplete config.

```json
{ "defaultModel": "ai365/dsv4" }
```

### `aiUrl`

- **Type:** `string`
- **CLI flag:** `--ai-url`
- **Default:** `null` (inherited from active provider)
- **Resolution:** provider > CLI `--ai-url` > config > env `AI_URL`/`HOTDOG_AI_URL` > default

The base URL for the AI API. If not set here, it is inherited from the active [provider](#providers--models).

```json
{ "aiUrl": "http://localhost:9292" }
```

### `apiKey`

- **Type:** `string`
- **CLI flag:** `-k, --api-key`
- **Default:** `null`
- **Resolution:** provider > CLI `--api-key` > config > env `HOTDOG_API_KEY`/`AI_API_KEY` > default

API key for authentication. Can also be set via the `HOTDOG_API_KEY` or `AI_API_KEY` environment variables.

```json
{ "apiKey": "sk-your-key-here" }
```

### `defaultProvider`

- **Type:** `string`
- **CLI flag:** `--provider`
- **Default:** `null`
- **Resolution:** CLI `--provider` > config > default

The name of the default provider to use (must match a `name` in the `providers` array).

```json
{ "defaultProvider": "ai365" }
```

### `sttUrl`

- **Type:** `string`
- **CLI flag:** `--stt-url`
- **Default:** `null` (auto-detect an audio-capable registry model)
- **Resolution:** CLI > config > env `HOTDOG_STT_URL` > default

Full URL of an OpenAI-compatible audio transcriptions endpoint, e.g.
`http://localhost:8080/v1/audio/transcriptions`. When unset (the default),
speech-to-text auto-detects its backend from the model registry: the first
model declaring `inputModalities: ["audio"]` + `outputModalities: ["text"]`
wins, and its provider supplies the endpoint URL (`<provider-url>
/v1/audio/transcriptions`) and transport API key -- the same way show-me
auto-picks image-output models. Set `sttUrl` to point at an endpoint outside
the registry. Credentials may ride the URL (`http://:KEY@host/...`): they are
stripped from the request and sent as an HTTP Basic Authorization header.
Transcripts are always inserted as editable text, never auto-sent. The CLI
capture uses `arecord` (alsa-utils), 16 kHz mono wav.

```json
{ "sttUrl": "http://localhost:8080/v1/audio/transcriptions" }
```

### `sttModel`

- **Type:** `string`
- **CLI flag:** `--stt-model`
- **Default:** `null`
- **Resolution:** CLI > config > env `HOTDOG_STT_MODEL` > default

With an explicit `sttUrl`: the model name sent as the multipart `model`
field. Without one: pins the registry model used for speech-to-text (must
declare audio input; entries with absent modality data are never
auto-picked).

### `toolCallDisplayFormat`

- **Type:** `string`
- **CLI flag:** `--toolfmt`
- **Default:** unset — tool calls print the tool's own semantic header (e.g. `bash: ls -la`, `src/a.ts (lines 200-402)`), falling back to `  → name args` when a tool cannot summarize the call
- **Resolution:** CLI > config > built-in fallback

Format string for tool call display -- layout only: the first `{}` is the tool name, the second `{}` is the arguments. The args slot always carries a human-readable summary, never raw JSON: a single-key call bares the value (`{"command":"ls"}` -> `ls`), multi-key calls read `key: value · ...`, multi-line values collapse to `N lines, M chars`, and unparseable args pass through verbatim. Setting the template opts out of the per-tool semantic headers. The tool name rides the palette `tool_call` color and the args print in the terminal's default foreground, all off under `NO_COLOR`/`TERM=dumb`; the arg classes are palette knobs: `arg_key` (summarized `key:` labels, default cyan), `shell_command` (bash command words, quote-aware, default cyan), `shell_operator` (`&&`/`||`/`|`/`;`, default bright_black), and `arg_separator` (the ` · ` between arg pairs, default bright_black). The legacy `toolfmt` config key is still honored as a fallback for pre-rename config files.

```json
{ "toolCallDisplayFormat": "🔧 {} {}" }
```

### `modelWireFormat`

- **Type:** `string`
- **CLI flag:** `--model-wire-format`
- **Default:** `"xml"`
- **Resolution:** CLI > config > default

Global default for the WireFormat registry name -- the session's presentation protocol for harness structure in the conversation: tool results, attached-file includes, and system notices all share one markup vocabulary per session. Provider and model entries can override this with their own `wireFormat` field (see [Providers & Models](#providers--models)). Core ships no shapes: the default value `"xml"` comes from the core config (`core.config.json`), and the shape itself (a `<tool name=... status=...>` wrapper) is registered by the autoloaded `wire-format-xml` extension. A name nothing registers -- including `"xml"` when that extension is disabled -- is a config error thrown at request build (`Unknown wire format "<name>"`), even on a request that carries no wrapper; a name that is simply unset resolves to nothing and throws at the wire only when a wrapper actually needs shaping. Never a silent fallback. Extensions can register additional formats under `EXTENSION_PROVIDES.WIRE_FORMATS`.

```json
{ "modelWireFormat": "md-table" }
```

### `modelRoleMapping`

- **Type:** `string`
- **CLI flag:** `--model-role-mapping`
- **Default:** `"system-first"`
- **Resolution:** CLI > config > default

Global default for the RoleMapping registry name -- where internal roles ride on the wire for a model's chat template. A separate concern from `modelWireFormat` on purpose: presentation is about model comprehension (which markup the conversation speaks), role mapping is about backend compatibility (which roles the endpoint accepts), and one provider can front ten models with ten different expectations. Provider and model entries override with their own `roleMapping` field. Both built-in ids, `"system-first"` and `"developer"`, come from the autoloaded `role-mapping-default` extension; core ships none. An unregistered name is a config error thrown at request build (`Unknown role mapping "<name>"`); with no name configured at all, serializing any non-empty request throws rather than guessing a convention.

```json
{ "modelRoleMapping": "developer" }
```

### `toolOutputFmt`

- **Type:** `string`
- **CLI flag:** `--tool-output-fmt`
- **Default:** `"----\n{}\n----"`
- **Resolution:** CLI > config > default

Format string for tool result display. `{}` is replaced with the tool output.

A tool that declares a `kind: "diff"` display part (edit, append, overwrite) gets the change itself in that slot instead of the
flattened result text: a capped ANSI block (`path +A -D`, a line-number gutter, `+`/`-` rows, then one `... N more changed lines`
summary) followed by the tool's own answer as its first line. Terminal scrollback is write-once, so it is bounded on both axes --
20 rows per side (`CLI_MAX_DIFF_LINES`) and 400 runes per row (`CLI_MAX_DIFF_ROW_RUNES`, with an inline `... +N chars` marker) --
and the `+A -D` header counts the SHOWN rows, with the elision line carrying the remainder. The same block, plain and labeled
`will change`, is what the user-gate approval prompt shows BEFORE you answer.

The posture is taken only on a result that ATTESTS success (a tool-result part with `status: "success"` and no error). A thrown tool
error, a gate block, a handled verdict and the harness's own bare-string failures (`Parameter validation error:`,
`Skipped due to maxToolCallsPerIteration limit (N)`, `[skipped: loop stop requested]`, `Tool execution failed: ...`) keep the generic
result bytes -- including the tool's `HINT:` line -- because a denied or failed write shown as a landed diff with the real path and
gutter is the worst reading this surface can produce. Undeclared tools and kinds the terminal cannot draw do the same. Substituting
into `{}` is literal: `$&`, `` $` ``, `$'` and `$$` in file content are printed as written, never as replace patterns.

```json
{ "toolOutputFmt": "<<< {} >>>" }
```

### `hideTools`

- **Type:** `boolean`
- **CLI flag:** `--show-tools` / `--hide-tools`
- **Default:** `false` (tool calls and results are shown)
- **Resolution:** CLI > config > default

When `true`, tool calls are hidden from output. Shown by default; set to `true` (or use `/tools` mid-session) to hide.

```json
{ "hideTools": true }
```

### `hideThinking`

- **Type:** `boolean`
- **CLI flag:** `--hide-thinking` / `--show-thinking`
- **Default:** `false`
- **Resolution:** CLI > config > default

When `true`, thinking/reasoning output is hidden.

The old `thinker` format-string knob is retired (its `{}` template shipped
broken): thinking always prints in the built-in `[Thinking: ...]` shape. A
`thinker` or `thinkerFormat` key left in `defaults.json` warns at boot and is
ignored; `hotdog rescue` names the line. `--thinker` / `-t` are gone.

```json
{ "hideThinking": true }
```

### `showTokenUse`

- **Type:** `boolean`
- **CLI flag:** `--tokens`
- **Default:** `true`
- **Resolution:** CLI > config > default

Display token usage statistics at the end of responses.

```json
{ "showTokenUse": true }
```

### `noLog`

- **Type:** `boolean`
- **CLI flag:** `--no-log`
- **Default:** `false`
- **Resolution:** CLI > env `HOTDOG_LOG` (inverted) > env `HOTDOG_NO_LOG` > config > default

Disable session logging. Can also be controlled via environment variables:
- `HOTDOG_LOG=false` enables no-log mode (inverted)
- `HOTDOG_NO_LOG=true` enables no-log mode

```json
{ "noLog": true }
```

### `logLevel`

- **Type:** `string` (`debug` | `info` | `warn` | `error`)
- **Default:** `info`
- **Resolution:** env `HOTDOG_LOG_LEVEL` > config > default

Minimum level for the diagnostic logger (the `[LEVEL] HH:MM:SS ...` lines on stderr/stdout). Unrelated to `noLog`, which silences the JSONL session log that resume/search read -- this key shapes the diagnostic logger only. Boot-only: the logger is initialized from an early peek at the in-use config file, before the config layer loads, so edits need a restart; an out-of-set value falls back to the default and the logger warns once (naming the value and the accepted set) as soon as it is up -- and a `logTarget` of `none` suppresses that warn by design. Session startup keeps failing hard on an out-of-set value (validation): `hotdog rescue` names the key, line and accepted set, and `hotdog rescue fix` resets the value to `info` (.bak kept).

```json
{ "logLevel": "debug" }
```

### `logTarget`

- **Type:** `string` (`stderr` | `stdout` | `none`)
- **Default:** `stderr`
- **Resolution:** env `HOTDOG_LOG_TARGET` > config > default

Where the diagnostic logger writes: `stderr`, `stdout`, or `none` (complete silence from the first boot line; unrelated to `noLog`, which kills the JSONL session log, not this logger). Boot-only like `logLevel` -- applied by the same early peek before the config layer loads, so edits need a restart, and `none` also swallows the invalid-value warn described under `logLevel`. Session startup fails hard on an out-of-set value like any enum key; `hotdog rescue fix` resets it to `stderr` (see [Config Diagnostics & Repair](#config-diagnostics--repair-hotdog-rescue)).

```json
{ "logTarget": "stdout" }
```

### `reindex`

- **Type:** `boolean`
- **CLI flag:** `--reindex`
- **Default:** `false`
- **Resolution:** CLI > config > default

Repair the session index (`sessions.sqlite` inside the sessions dir) on startup: full re-scan of every session log. Normally unnecessary -- the index is disposable (deleting it rebuilds from the logs) and boot reconcile is stat-only, reading a log only when its size/mtime disagree with the stored row.

```json
{ "reindex": true }
```

### `sandboxMode`

- **Type:** `boolean`
- **CLI flag:** `--sandbox`
- **Default:** `false`
- **Resolution:** CLI > config > default

When enabled, restricts the agent to tools that have no side effects (no file writes, no network access, no external commands). Tools are classified via their `sideEffects` metadata. Tools without metadata are excluded in sandbox mode. Useful for read-only exploration or when using untrusted models.

```json
{ "sandboxMode": true }
```

### `toolExec`

- **Type:** `"worker"` | `"inline"`
- **CLI flag:** `--tool-exec`
- **Default:** `"worker"`
- **Resolution:** CLI > config > default

Execution plane for tools tagged `execution: "worker"` (`ToolMetadata`). `worker`
runs them in pooled, out-of-process executor entries keyed `(session, class)`;
`inline` runs everything in-process — the pre-plane code path, with no pool object
and zero added cycles. Tools without the tag stay inline either way. `hotdog info`
reports the posture (`tools: worker (fence: …) | inline (unfenced)`), and the webui
header strip shows the same string, resolved for the session the client is
attached to (a per-session `/fence` override shows up there); the plane never
silently downgrades.

What the worker plane does once it is on:

- **Cancellation** — cancelling a run sends a cancel frame for the in-flight call
  and settles it immediately as an error tool result (`[tool-exec cancelled]`).
  `bash` kills the command's whole process group (SIGTERM, then SIGKILL); the
  file tools cannot be interrupted mid-syscall, so their late answer is dropped.
  Inline `bash` gets the same signal and dies the same way.
- **Crashes** — an executor entry that dies with a call in flight answers
  `[tool-exec crashed]` and the pool re-fills on the next call. A broker that
  dies respawns a capped number of times (3 consecutive, reset by any call that
  completes, or 3 crash deaths within any 60s window regardless of completions);
  past either cap calls reject loudly and the posture line gains
  `[degraded: broker respawn cap]`. It never falls back to inline execution.
- **Teardown** — an idle entry is dropped after 5 minutes; dropping an entry
  (idle reap, fence-plan change, session teardown) EOFs the runner, which
  cancels its in-flight calls and kills the command's whole process group, so
  a reaped `bash` never outlives its entry.

```json
{ "toolExec": "inline" }
```

### `execFence`

- **Type:** `"off"` | `"probe"`
- **CLI flag:** `--exec-fence`
- **Default:** `"probe"`
- **Resolution:** CLI > config > default

Whether pooled executor entries are wrapped in an OS jail plan when the platform
supports it. The backend is **bubblewrap** on Linux and **seatbelt** (`/usr/bin/sandbox-exec`)
on macOS: a probed plan gives the entry read-only system directories and read-write
access to ONLY the session's workspace roots plus a private scratch dir — no `$HOME`,
no hotdog config files, no sibling session roots. On Linux it is a fresh tmpfs root in
its own PID/IPC/UTS namespaces; on macOS it is an SBPL profile with no namespaces (host
pids visible, `sysctl-read` leaks process info; `process-signal` is denied so tool code
cannot kill host processes — process-info secrecy, not namespace isolation; see
SECURITY.md). The hotdog checkout itself rides the jail
read-only (the pooled runner imports it): its `.git` is readable by tool code but
never writable, except when the session's workspace roots include the repo.
The capability probe runs once per process; when the backend is missing or the probe fails,
entries spawn plain and the posture says so (`worker (fence: none -- probe failed)`).
Windows has no jail backend: the plane runs pooled but unfenced there, and the status line
shows it. Use `off` to skip the probe (dev loop, CI).

The posture quadrants:

| `toolExec` | `execFence` | Behavior |
|---|---|---|
| `worker` | `probe` (probe good) | Pooled executors, jailed per (session, class). Shipping default on Linux (bwrap) and macOS (seatbelt). |
| `worker` | `probe` (probe fails) | Pooled executors, plain spawn. Crash isolation + credential-scrubbed plane (while `envScrubbing` is on) + log integrity remain; the fence is flagged absent. |
| `worker` | `off` | Pooled executors, plain spawn, no probe. Dev loop, CI. |
| `inline` | any | Everything in-process, the pre-plane code path. No pool exists. `inline (unfenced)`. |

```json
{ "execFence": "off" }
```

Runtime: `/fence on|off|status` toggles the policy between `probe` and `off`
without a restart -- PER SESSION. The override belongs to the calling session;
other sessions and future subagent sessions keep following the boot value
above. The boot value itself is unchanged (never persisted; a restart returns
every session to it), and every change is a logged transcript notice in the
toggled session's log. `hotdog info` shows the boot posture plus, when runtime
overrides exist in that process, a compact line enumerating them (session id +
policy); sessions that never toggled follow the boot config.

The webui carries the same control in its header strip: when the attached
session's posture shows a worker-plane fence, `tools: worker (fence: …)` is
click-to-toggle for THAT session (`off` -> `probe` applies directly;
`probe` -> `off` first requires an explicit confirm naming the UNFENCED
consequence). It is session-scoped like `/fence` -- the C2S frame names the
session and the server binds it like every other session-scoped control
(a live session of this server, on an authenticated socket) -- it is
runtime-only (nothing is written to config), and the strip repaints only from
the server's per-session posture push, so a refused toggle never leaves a
lying posture. On an inline plane, a degraded broker, or in log view the strip
stays inert.

### `maxToolDifficulty` (CLI-only)

- **Type:** `number` (1–5)
- **CLI flag:** `--max-tool-difficulty`
- **Default:** `null` (no filtering)
- **Resolution:** CLI only

Overrides tool difficulty filtering at the command line. When set, only tools with `difficulty` at or below this value are exposed to the model. Takes highest priority over model-level and config-file settings.

```bash
hotdog --max-tool-difficulty 2
```

### `defaultMaxToolDifficulty`

- **Type:** `number` (1–5) or `null`
- **Default:** `null` (no filtering)
- **Resolution:** config > default

Sets a default maximum tool difficulty for all models. Tools with a higher difficulty score are hidden from the model. This can be overridden per-model via `maxToolDifficulty` in the model config, or globally via the `--max-tool-difficulty` CLI flag.

**Priority chain** (unset and `null` are treated the same):
1. CLI `--max-tool-difficulty`
2. Model config `maxToolDifficulty`
3. Config file `defaultMaxToolDifficulty`
4. No filtering

```json
{ "defaultMaxToolDifficulty": 2 }
```

### `compactDebug`

- **Type:** `boolean`
- **CLI flag:** `--compact-debug`
- **Default:** `false`
- **Resolution:** CLI > config > default

Write compaction output to `compaction.out.json` in the sessions dir for debugging. Applies to manual `/compact` runs (the `/compact --compact-debug` flag works independently of this setting).

```json
{ "compactDebug": true }
```

### `hookTrace`

- **Type:** `boolean`
- **CLI flag:** `--hook-trace`
- **Default:** `false`
- **Resolution:** CLI > env `HOTDOG_HOOK_TRACE` > config > default

Trace hook execution. Requires the debug log level: `HOTDOG_LOG_LEVEL=debug` or `"logLevel": "debug"` in the config file.

```json
{ "hookTrace": true }
```

### `theme`

- **Type:** `string`
- **CLI flag:** `--theme`
- **Default:** `"dark"`
- **Resolution:** CLI > config > default

UI theme. Built-in options: `dark`, `light`, `monochrome`. Also accepts a file path to a custom theme
-- a JSON file of `ColorPalette` overrides (merged over `dark`): `thinking`, `tool_call`, `tool_result`,
`final_response`, `compacting`, `progress`, `arg_key`, `shell_command`, `shell_operator`, `arg_separator`,
the tool-result diff classes `diff_add` (green), `diff_del` (red), `diff_ctx` (bright_black), `diff_meta`
(the diff's path/stat header and elision line), and `status_bar` (the interactive status bar; dark/light
default to `bg_cyan` -- the cyan accent as the bar's background with a pinned black foreground (the
256-color cube black, immune to themes that remap ANSI black to a tinted dark) -- and the
monochrome theme keeps `inverse`; any ANSI class name works, `""` gives a plain text row).
Color names are ANSI classes (`cyan`, `bright_black`, `bold_white`, ...); an empty or unknown name leaves
that class unstyled.

```json
{ "theme": "light" }
```

### `colors`

- **Type:** `boolean`
- **CLI flag:** `--colors` / `--no-colors`
- **Default:** `true`
- **Resolution:** CLI > config > default

Enable or disable colored output. Independently of this setting, color is always
disabled when the `NO_COLOR` environment variable is set to a non-empty value or
`TERM=dumb` (see [colors.ts](../src/utils/cli/colors.ts)).

```json
{ "colors": true }
```

### `sessionId`

- **Type:** `string`
- **CLI flag:** `--session-id` (`-s`)
- **Default:** `null`
- **Resolution:** CLI only (no config-file layer)

Resumable session ID. Restores from disk if a session with this ID exists.

The schema declares only a `cli` layer plus the default, and resolution walks
just that chain: a `sessionId` entry in `defaults.json` is never read. Set it on
the command line:

```bash
hotdog --session-id my-session-id
```

(Entries a settings panel may have written there earlier are inert bytes; delete
them by hand if you want a tidy file.)

### `chatTimeoutSecs`

- **Type:** `number`
- **CLI flag:** `--chat-timeout`
- **Default:** `600`
- **Resolution:** CLI > config > default

Timeout in seconds for chat/API requests.

```json
{ "chatTimeoutSecs": 300 }
```

### `healthCheckTimeoutSecs`

- **Type:** `number`
- **Default:** `5`
- **Resolution:** config > default

Timeout in seconds for provider health-check requests (used by `info` connectivity checks).

```json
{ "healthCheckTimeoutSecs": 10 }
```

### `providerHealthCheckIntervalSecs`

- **Type:** `number`
- **Default:** `30`
- **Resolution:** config > default

Interval in seconds for the provider-pool health sweep. A dead provider looks idle -- the preferred placement target -- until a task locks onto it and burns its retries on connection-refused. The sweep probes every provider with a resolvable url (providers with `fetchModels: true` are probed through `/v1/models`, which doubles as a live catalog refresh upserted into the running model registry; everything else through `/health`) on the `healthCheckTimeoutSecs` timeout, and `hotdog info` shows the resulting per-provider `up`/`down` verdict.

Reachability is status-agnostic: only connection refused / timeout / DNS at the socket level marks a provider down. A positive interval also fires one sweep at manager startup, so a provider already dead when the session boots is demoted before the first placement instead of after the first interval tick. Connection-level task chat failures (refused / DNS / reset) demote their provider immediately, active even at `0`; HTTP-status errors and request timeouts do not demote -- a 500 or a stalled generation proves the socket answers. A down provider is skipped during multi-candidate placement -- unless every candidate is down, in which case placement proceeds anyway (fail-open). Pinned tasks are never rerouted by health. Recovery clears a verdict through either path: a successful probe, or any task completing a turn against the provider -- so demotion is never process-permanent, even with the timer off. Catalog refresh is upsert-only: models a backend dropped stay selectable until restart, because evicting them would need in-use checks against running tasks. `0` removes the timer only -- failure-driven demotion and placement filtering stay active.

```json
{ "providerHealthCheckIntervalSecs": 60 }
```

### `streamIdleTimeoutSecs`

- **Type:** `number`
- **Default:** `240`
- **Resolution:** config > default

Inactivity watchdog for streaming chat responses: a stream that yields no
event for this many seconds is aborted and re-issued through the normal
retry path (a wedged local backend fails in minutes, not at `chatTimeoutSecs`).
Set to 0 to disable.

```json
{ "streamIdleTimeoutSecs": 120 }
```

### `maxIterations`

- **Type:** `number`
- **CLI flag:** `--max-iterations`
- **Default:** `1000`
- **Resolution:** CLI > config > default

Maximum agent loop iterations per run (safety mechanism; reset on a final response).

```json
{ "maxIterations": 200 }
```

### `maxToolCallsPerIteration`

- **Type:** `number`
- **CLI flag:** `--max-tool-calls`
- **Default:** `10`
- **Resolution:** CLI > config > default

Maximum number of tool calls allowed per LLM turn.

```json
{ "maxToolCallsPerIteration": 5 }
```

### `maxRetries`

- **Type:** `number` (minimum `0`, maximum `50`)
- **Default:** `5`
- **Resolution:** config > default

Retries after the initial attempt (total attempts = `1 + maxRetries`) for both
LLM request errors and transient tool failures; `0` disables retrying. Each
retry waits at most 60s, from the backoff ladder or a server `Retry-After`
hint alike; out-of-range values fall through to the default. Resolved at boot,
so an edit lands on the next start.

```json
{ "maxRetries": 3 }
```

### `toolRetryDelay`

- **Type:** `number` (minimum `0`)
- **Default:** `1`
- **Resolution:** config > default

Backoff base in seconds for retrying tools that throw a `TransientError`
(`delay = 2^(attempt-1) * toolRetryDelay`); `0` retries without waiting.
Resolved at boot, so an edit lands on the next start.

```json
{ "toolRetryDelay": 0.5 }
```

### `maxEmptyRetries`

- **Type:** `number`
- **Default:** `1`
- **Resolution:** config > default

How many times the loop re-issues the request when a completion arrives with
neither text nor tool calls (a common local-model stall) before ending the run
with the `empty_response` stop reason. The after-tools nudge counts against
this budget; 0 disables re-invoke entirely.

```json
{ "maxEmptyRetries": 2 }
```

### `maxToolResultChars`

- **Type:** `number`
- **Default:** `1000000`
- **Maximum:** `2000000`
- **Resolution:** config > default

Central character cap (UTF-16 units) on every finalized tool result, enforced at
the executor seam after the `tool:result` hook replacement and before the session
log, context, and the model request see it. Each text field over the cap keeps a
codepoint-safe prefix plus a trailing `--- [output truncated, N chars elided] ---`
marker; images pass through untouched. This replaces the per-tool
`maxToolOutputLines` knobs (bashTool/coreTools), which are retired: the tools keep
their internal line shaping below the cap, and the char cap is the binding
constraint on huge outputs. The tool-execution wire frame bound (4 MB) is enforced
independently at the runner: a legal-but-oversized pooled result comes back honestly
truncated in the result itself, never as a dead pool entry — this seam cap then shapes
what the model keeps. `0`
disables the cap. A `maxToolOutputLines` key left in `defaults.json` is flagged by
`hotdog rescue` with a pointer to this key.

```json
{ "maxToolResultChars": 500000 }
```

### `contextLimit`

- **Type:** `number`
- **Default:** `128000`
- **Resolution:** config > default

Base context window size in tokens. Used as the fallback for models that have no per-provider or per-model `contextLimit` override, for the agent, and for the compaction budget (unless `compaction.contextLimit` overrides it). Lower this for small-context local models.

```json
{ "contextLimit": 32000 }
```

### `taskProfile`

- **Type:** `string`
- **Default:** `"task-default"`
- **Resolution:** config > default

Profile used for spawned task agents (subagents); top-level sessions use
`profile` / `--profile` instead. Resolved at boot, so an edit lands on the
next start (like all file config).

```json
{ "taskProfile": "task-fast" }
```

### `taskLanesPerProvider`

- **Type:** `number`
- **Default:** `1`
- **Resolution:** config > default

Concurrent turns allowed per provider lane -- both task agents (subagents) **and top-level session turns** (interactive, one-shot, or webui/ws). The lane key is the provider part of the resolved `provider/model` string; bare model names share one conservative lane. Tasks beyond the cap wait in a `queued` state and start automatically when a lane frees; `task_status` reports `queued`, and interrupting a queued task cancels it without building the agent. llama.cpp backends evict KV caches when models swap, so a cap of 1 per node keeps worker traffic from thrashing warm caches; raise it on nodes whose llama-swap matrix explicitly allows co-residency. Values below 1 are treated as unlimited. With multiple providers, undelegated model names fan out across the copies on your fleet (see `modelGroups`) instead of serializing behind one lane; a first hit on a cold copy costs one model swap -- that is the price of parallelism, not a regression.

A top-level session holds its slot only while a turn is running: idle time at the prompt reserves nothing, so an open chat never blocks the fleet. A mid-turn wait (the `question` tool awaiting your answer) *does* hold the slot -- the turn is live and releasing it would let another model swap in and thrash the cache you are about to return to. When your model's lane is full, the message stays queued, the session prints a `Waiting for provider lane '<provider>'...` status line, and the acquire retries on a timer; Ctrl-C or cancel drops the wait cleanly (a slot landing mid-abort is handed straight back). The lane is chosen at turn start from the agent's current model, so `/model` or a profile switch between turns retargets it.

This is the fleet-wide default: a provider's own `taskLanes` overrides it for that machine (e.g. cap 2 on a roomy `-np 2` node, cap 1 on the cheap one). The bare-name lane has no provider def to override, so it always uses this value.

**The cap is machine-wide, not per process.** With the ledger dir configured (see `taskLanesDir`), every task-agent turn and every top-level session turn takes a numbered slot file under `<taskLanesDir>/<provider>/` when it starts and releases it on completion, so an interactive session, a foreground `hotdog workflow run`, and any other hotdog process on the box share one capacity. Slots are **heartbeat leases**: while a turn holds one, it refreshes the slot file's mtime every 15 seconds, and a slot quiet for 2 minutes has no live holder -- the next acquirer reclaims it whatever the marker inside says. A process killed on the same host frees its slot immediately (pid-liveness short-circuits the wait); a foreign-host, suspended, or lease-leaked slot clears itself within two minutes. No manual delete. A fresh heartbeat from a host this process cannot introspect still counts as busy (under-admission is the safe failure while the owner is demonstrably alive), so the ledger dir must not be synced or snapshotted: a restored marker with a fresh-looking timestamp blocks its slot until its lease expires. All processes sharing a lane must agree on that lane's cap: numbering follows the acquirer's cap, so mismatched caps make the effective limit the smallest one currently in play. With `taskLanesDir` unset, or a lane capped below 1 (unlimited), there is no coordination and the cap applies to the single process only.

```json
{ "taskLanesPerProvider": 1 }
```

### `taskLanesDir`

- **Type:** `string`
- **Default:** `<dataDir>/task-lanes` (i.e. `~/.cache/hotdog/task-lanes`, or `$HOTDOG_DATA_DIR/task-lanes`)
- **Resolution:** config > compute

Directory holding the cross-process lane slot ledger: one subdir per provider lane (`_` for the bare-name lane), each holding up to `taskLanesPerProvider` / `taskLanes` numbered slot files. Slot files are ephemeral bookkeeping -- live turns (task agents and top-level session turns) hold them and refresh their mtime every 15s, and quiet ones are reclaimed automatically -- so the dir is safe to delete when nothing is running, and it should not be synced or backed up. The ledger dir is swept at startup and hourly, and any file quiet for 60 minutes is deleted, so leftovers from killed or upgraded processes cannot accumulate. Sharing it between machines (NFS) or between container instances of a mounted data dir works precisely because of the heartbeat: host identity and pid numbering are not trustworthy across either boundary.

```json
{ "taskLanesDir": "/var/tmp/hotdog-lanes" }
```

### `taskSpawnsPath`

- **Type:** `string`
- **Default:** `<dataDir>/task-spawns.jsonl` (i.e. `~/.cache/hotdog/task-spawns.jsonl`, or `$HOTDOG_DATA_DIR/task-spawns.jsonl`)
- **Resolution:** config > compute

Append-only JSONL restart sidecar for task records: one spawn line per task (id, description, calling session, timestamp, writer pid/host; workflow-engine spawns additionally carry a `parked` mark and their `run` dir), one `agent` line naming the worker's own session, and one end line per terminal transition. A later process reads it to list never-ended tasks from dead processes as "interrupted by restart" (`plan_status`), to answer `task_status` on such ids honestly, and -- owner ruling 2026-12-08, overruling the older "surfacing only" stance -- to AUTO-RESUME them: the webui/ws server runs a one-shot boot sweep (`TaskManager.resumeOrphans`) that re-dispatches every orphan whose FULL brief the worker's durable log still holds (the `agent` line is that join; the sidecar's `desc` is a 140-char display string and is never a resume input). An orphan whose brief is gone, or whose record names no delegating session, stays interrupted and keeps surfacing. A resumed task's result buffers until its recorded manager session reattaches. Parked (workflow-engine) spawns rebuild the webui subagent lineage but never appear as orphans and are never auto-resumed: the run's own `run.jsonl` journal owns their reconciliation.

```json
{ "taskSpawnsPath": "/var/tmp/hotdog-spawns.jsonl" }
```

### `modelGroups`

- **Type:** `object`
- **Default:** `{}`

Named pools of interchangeable models for delegated work. Keys are group names (kebab-case); values list members as bare model names (expanded to every catalog provider holding that model -- copies) or `provider/model` strings (pinned to that machine). Reference a group with `worker_model: "group:<name>"` in `delegate_task`, `group: <name>` on a workflow node, or a profile's `group` field (`model:` frontmatter/property) so every worker spawned into that profile fans out without the manager naming a group. Declared groups are listed in the `delegate_task` tool description.

Placement semantics: a task waits for the first member with a free provider lane, preferring a provider that already has the model loaded (llama-swap `/running` peek), then group declaration order. When every lane of every member is busy, the task queues -- work never runs on a provider marked `noSpread` unless a member names it outright or a pin points at it. Copies of a single model (the implicit group formed by the default model's bare name) never degrade to another model; declared groups may use any member.

```json
{
  "modelGroups": {
    "mid-level": ["qwen3.8-flash-next", "llama-3.3-70b"],
    "frontier": ["vendor-x/big-model"]
  }
}
```

### `modelPricing`

- **Type:** `object`
- **Default:** `null` (feature off)
- **Resolution:** config > default

Opt-in price table that answers "what did this run cost" on paid endpoints. Maps a model name to per-million-token USD rates: `input` for prompt tokens that were not cache hits, `cachedInput` for cache hits, `output` for completion tokens. `/tokens` then appends a `cost:` line to the session block and the last-call block; nothing else changes and nothing is written to the session log -- the numbers are computed from the token tracker at display time.

`cachedInput` is optional and defaults to `0`, matching the house model that cached tokens are free (the tracker already treats prompt totals as net of cached). Keys must match the session model name exactly -- what `--model` / `defaultModel` / the log attests, usually `provider/model`. A model with no entry is not guessed at: the display says the model has no `modelPricing` entry and stays tokens-only otherwise.

Model ids are exempt from [key normalization](#file-format--key-normalization), so `"anthropic/claude-3.5-sonnet"` stays itself (`claude-3.5-sonnet` would otherwise camelCase into `claude-3.5Sonnet`); the rate fields inside each entry normalize as usual (`cached_input` works).

```json
{
  "modelPricing": {
    "openrouter/anthropic/claude-3.5-sonnet": { "input": 3, "cachedInput": 0.3, "output": 15 },
    "openrouter/google/gemini-2.5-flash": { "input": 0.3, "cachedInput": 0.03, "output": 2.5 },
    "ollama/qwen3": { "input": 0, "output": 0 }
  }
}
```

### `workspace`

- **Type:** `object`
- **Default:** `{}` (equivalent to a single root of the process CWD)
- **Resolution:** config > default

Configures the workspace roots that bound file tools (`read`, `edit`, `append`, `overwrite`, `find`, `grep`, `explore`, `project_info`) and `@file` attachment expansion.

#### `workspace.paths`

- **Type:** `string[]`
- **Default:** `["."]` (the process CWD)

Array of directory paths forming the workspace. Per entry:

- Relative paths resolve against the process CWD.
- A leading `~` or `~/...` expands to the home directory; `~user` and other tildes stay literal and are treated as ordinary relative paths, so they must exist on disk or the entry is dropped.
- Entries containing glob magic (`*`, `?`, `[`, `{`) are expanded at config resolution time (via `Bun.Glob`); a glob that matches nothing logs a warning and is dropped.
- A path (glob match or literal) that does not exist logs a warning and is dropped. If no entry survives, startup fails with a config error.

The first entry is the **primary root**: relative tool paths resolve against it only. Absolute paths are accepted if they fall inside any configured root; anything outside all roots is rejected (including symlink escapes, except symlinks whose real location is inside another configured root).

When `workspace.paths` is absent, the legacy raw keys `cwdBoundary` / `workspaceRoot` (if present in the config file) are honored as a single root, otherwise the process CWD is used.

```json
{ "workspace": { "paths": [".", "/skills", "/etc/cron*", "~/.tmp"] } }
```

#### `workspace.deny`

- **Type:** `string[]`
- **Default:** `[".ssh", ".config", ".git", ".aws", ".azure", ".docker", ".gnupg", ".kube", ".*profile", ".*rc", "*.local*", ".env*", "!.env.example"]`

Denylist of sensitive paths rejected by `resolveSafe` (and therefore by all file tools), evaluated inside every configured root.

- Rules are slash-separated globs matched against the path's components; a rule may start at any depth, so `.ssh` denies the `.ssh` directory itself and everything below it, wherever it sits.
- `*` and `?` glob within a single component and never cross `/`.
- Rules are evaluated in order and the **last match wins** (gitignore-style); a `!` prefix negates, e.g. `!.env.example` carves an exception out of `.env*`.
- A positive rule never applies to a root that itself sits at or below the denied level -- a configured root of `~/.config/tool` is trusted (the `.config` rule is skipped for it; other rules still fire).
- An explicit empty array `[]` disables the denylist entirely.

```json
{ "workspace": { "paths": ["."], "deny": [".ssh", ".env*", "!.env.example"] } }
```

### `uploadLimits`

- **Type:** `object`
- **Default:** `{ "maxFileSize": 102400, "maxImageSize": 10485760, "maxFiles": 10 }`
- **Resolution:** `uploadLimits.*` > legacy `fileAttachment.*` > default (each field declares `"minimum": 0`; negative values are rejected like failed casts and fall through)

Size ceilings for user-supplied content: webui upload parsing and `@file` reference expansion. A core posture, not an extension's private business: the values resolve with or without the `file-attachment`/`websocket`/`webui` extensions enabled, and every consumer reads the same resolved numbers. The websocket transport frame bound derives from `maxImageSize`, so raising it widens the frame bound too; lowering it never tightens the bound below the fixed 10 MiB transcribe audio ceiling (a max-size recording must always reach the app-level rejection, not die at the socket).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxFileSize` | `number` | `102400` | Per-file byte ceiling for non-image files (after base64 decode). |
| `maxImageSize` | `number` | `10485760` | Per-file byte ceiling for images (default: 10MB). |
| `maxFiles` | `number` | `10` | Maximum number of files per message/input. |

```json
{ "uploadLimits": { "maxFileSize": 204800, "maxImageSize": 4194304, "maxFiles": 20 } }
```

### `envScrub`

Env-var scrubbing for subprocesses spawned on the agent's behalf (bash tool, MCP stdio servers).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `extra` | `string[]` | `[]` | Additional env var **names** to strip from spawned processes, exact match (case-insensitive). Closes the case where an operator-known secret name carries none of the heuristic trigger tokens (see below). |

The built-in filter is a substring denylist (`KEY`, `SECRET`, `TOKE`, `PASS`, `_AUTH`, `_PWD`, ...) — a heuristic that can under-filter. Names it misses (e.g. `ACME_SSO_COOKIE2`) can be listed here:

```json
{ "envScrub": { "extra": ["ACME_SSO_COOKIE2"] } }
```

This is a leak heuristic, not a boundary. Caller-supplied env (`mcpServers[].env`) is user-trusted and never scrubbed.

Scrubbing can be turned off entirely with the `--disable-env-scrubbing` CLI flag or the top-level [`envScrubbing`](#envscrubbing) config key — spawned processes then inherit hotdog's full environment, including its own API keys. Only use it when a subprocess genuinely needs a variable the heuristic strips.

### `envScrubbing`

- **Type:** `boolean`
- **CLI flag:** `--disable-env-scrubbing` (inverted override)
- **Default:** `true`
- **Resolution:** CLI > config > default

Master switch for the subprocess env scrubbing described above. `false` in the config file turns it off:

```json
{ "envScrubbing": false }
```

The file entry is read under this plain name and is **not** re-inverted -- the inversion lives only in the CLI layer, whose parse key is `disableEnvScrubbing`. So the precedence reads: flag present -> off (the flag beats the file even when the file says `true`); no flag + `"envScrubbing": false` -> off; nothing set -> on. This is a leak heuristic being switched off, not a boundary: with it off, every secret-shaped variable in hotdog's own environment reaches the spawned process.

### `skillsPath` (top-level, backward compatible)

- **Type:** `string`
- **CLI flag:** `--skills-path`
- **Default:** `<configDir>/skills` (computed)
- **Resolution:** CLI > config (`skillsPath` or `skills.path`) > computed (configDir + "skills")

Path to the skills directory. Falls back to `<configDir>/skills` if not set.
**Note:** The canonical location is now `skills.path` (nested under `skills`), but `skillsPath` at the top level is still supported for backward compatibility.

### `profilesPath`

- **Type:** `string`
- **CLI flag:** `--profiles-path`
- **Default:** `<configDir>/profiles`
- **Resolution:** CLI > config > computed (configDir + "profiles")

Path to the profiles directory (contains `.profile.md` files).

```json
{ "profilesPath": "./my-profiles" }
```

### `promptsPath`

- **Type:** `string`
- **CLI flag:** `--prompts-path`
- **Default:** `<configDir>/prompts`
- **Resolution:** CLI > config > computed (configDir + "prompts")

Path to the prompts directory.

```json
{ "promptsPath": "./my-prompts" }
```

### `systemPromptTemplate`

- **Type:** `string`
- **CLI flag:** `--system-prompt-template`
- **Default:** `null` (auto-detected: `<configDir>/system_prompt.md`)
- **Resolution:** CLI > config > default

Path to a custom system prompt template file. If not set, hotdog looks for `system_prompt.md` in the config directory.

```json
{ "systemPromptTemplate": "./config/my_template.md" }
```

### `profile`

- **Type:** `string`
- **CLI flag:** `--profile`
- **Default:** `"default"`
- **Resolution:** CLI > config > default

Name of the active profile. Can reference either a profile defined in the `profiles` section of this file or a `.profile.md` file in the profiles directory.

```json
{ "profile": "explorer" }
```

### `extensionPaths`

- **Type:** `array` of `string`
- **Default:** `["@extensions"]`
- **Resolution:** config > default

Paths to extension directories. `"@extensions"` loads built-in extensions, `"@experimental"` loads bundled-but-opt-in experimental extensions (`src/experimental/`); neither is loaded when overridden, so include both to keep the builtins: `["@extensions", "@experimental"]`. Add paths to load custom extensions.

An entry may also be an installable **specifier**: an npm package **behind the explicit `npm:` prefix** (`"npm:@read-receipt/example-extension@1.2.3"`, `"npm:left-pad@^1.0.0"`; there is no implicit registry lookup -- `@read-receipt/example-extension` and `my-pkg@1.0.0` without the prefix are paths), a git URL (`"github:read-receipt/example-extension#v1.0.0"`, `"git+https://host/repo.git#ref"`), or `"file:<path>"`. Specifiers install with `bun add --ignore-scripts` into the user-level tree at `~/.hotdog/extensions` (`HOTDOG_EXTENSIONS_DIR`, env-only), pin floating requests to the resolved version, and never touch the network once installed. Manage the tree with `hotdog extension install|update|list`; see [agents/extensions.md](agents/extensions.md) and the supply-chain note in [supply-chain.md](supply-chain.md).

```json
{ "extensionPaths": ["@extensions", "@experimental", "./my-extensions", "npm:@read-receipt/example-extension@1.2.3"] }
```

### `extensionAutoload`

- **Type:** `boolean`
- **Default:** `true`
- **Resolution:** config > default

When `true`, extensions are automatically loaded from `extensionPaths` without explicit registration.

```json
{ "extensionAutoload": true }
```

### `extensions`

- **Type:** `array`
- **Default:** `[]`
- **Resolution:** config > default

Explicit list of extensions to load.

```json
{ "extensions": ["my-custom-ext"] }
```

### `defaultSubcommand`

- **Type:** `string`
- **Default:** `"cli"`
- **Resolution:** config > default

The default subcommand to run when no subcommand is specified.

```json
{ "defaultSubcommand": "cli" }
```

### `configDebug`

- **Type:** `boolean`
- **CLI flag:** `--config-debug`
- **Default:** `false`
- **Resolution:** CLI only (no config file layer)

Show config resolution details (sources and layers). Provided by the `ui-info-cli` extension; used with the `info` subcommand.

### `coreTools`

- **Type:** `object`
- **Default:** `{}`
- **Resolution:** config > default

Configuration for the [core-tools extension](#core-tools). See the extension section for available options.

```json
{
  "coreTools": {
    "readToolLimit": 1000,
    "findMaxResults": 500,
    "grepMaxResults": 200
  }
}
```

### `compaction`

- **Type:** `object`
- **Default:** `{}`
- **Resolution:** config > default

Configuration for the [compaction extension](#compaction). See the extension section for available options.

```json
{
  "compaction": {
    "strategy": "token-aware",
    "reserveTokens": 16000
  }
}
```

---

## Providers & Models

The `providers` array defines available AI providers and their models. Each provider entry configures a connection endpoint and the models available through it.

### Provider Object

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | `string` | yes | — | Unique provider identifier. Used in model references as `providerName/modelName`. |
| `url` | `string` | no | — | Base URL for the provider's API. Also resolves to the `baseUrl` config key. |
| `apiKey` | `string` | no | — | API key for this provider. Also resolves to the `apiKey` config key. |
| `defaultModel` | `string` | no | — | Default model name for this provider (used when no models array is present). |
| `temperature` | `number` | no | — | Default temperature for all models in this provider. |
| `contextLimit` | `number` | no | 128000 | Context window size limit for all models in this provider (triggers compaction when exceeded). |
| `roleMapping` | `string` | no | global `modelRoleMapping` (default `"system-first"`) | RoleMapping registry name for this provider's models: where the internal `harness` role rides on the wire (`"user"` under `"system-first"`, `"developer"` under `"developer"`). Both built-ins come from the autoloaded `role-mapping-default` extension; an unregistered name is a config error at request build. Overridable per model. |
| `noSpread` | `boolean` | no | `false` | Keep task-agent work off this provider when placement is implicit (the default-model/bare-name copy fanout). Explicit choices still land: pins, and model-group members that name this provider outright. Use it for paid-API copies of a model you also serve locally. |
| `taskLanes` | `number` | no | global `taskLanesPerProvider` (default `1`) | Concurrent turns (task agents and top-level session turns) allowed on this provider's lane, overriding the global default for this machine only (enforced across every hotdog process through the `taskLanesDir` slot ledger; all processes on the box must agree on the cap). Set it to the backend's real co-residency (`-np`) capacity: `2` on a roomy llama.cpp node, `1` where swaps thrash KV caches. Values below `1` mean unlimited on this lane (and skip ledger coordination). |
| `protocol` | `string` | no | `"openai"` | LlmProtocol registry name for this provider's models. The built-in `"openai"` protocol speaks the OpenAI chat-completions wire (Bearer auth, `data:` SSE). Extensions can register additional protocols under `EXTENSION_PROVIDES.LLM_PROTOCOLS`. Overridable per model. |
| `wireFormat` | `string` | no | global `modelWireFormat` (default `"xml"`) | WireFormat registry name for this provider's models: the markup shape of harness wrappers (tool results, file includes, system notices). Falls back to the global `modelWireFormat` (default `"xml"`, from the core config; the shape is registered by the autoloaded `wire-format-xml` extension, and an unregistered name is a config error at request build rather than falling back). Overridable per model. |
| `controlTokens` | `array` | no | `[]` | Server chat-template control tokens (e.g. reasoning-block delimiters, end-of-turn literals) to mangle in message content at the wire. Prevents untrusted tool output from forging template tokens. Overridable per model. |
| `models` | `array` | no | `[]` | Array of model definitions. |

### Model Object (inside `providers[].models[]`)

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | `string` | yes | — | Model identifier. Full reference: `providerName/modelName`. |
| `contextLimit` | `number` | no | 128000 | Context window size limit for this model (triggers compaction when exceeded). |
| `temperature` | `number` | no | — | Override temperature for this model. |
| `reasoning_effort` | `string` | no | — | Reasoning effort level (e.g. `"max"`, `"medium"`, `"low"`). Also accepts camelCase `reasoningEffort`. Lowest rung of the [reasoning effort chain](#reasoning-effort-resolution): a profile's `reasoningEffort` and a live `/reasoning` both win over it. |
| `roleMapping` | `string` | no | — | Per-model RoleMapping registry name override (`"system-first"` or `"developer"` are the built-ins). Falls back to the provider-level `roleMapping`, then to the global `modelRoleMapping`. |
| `protocol` | `string` | no | — | Per-model LlmProtocol registry name override. Falls back to the provider-level `protocol`, then to `"openai"`. |
| `wireFormat` | `string` | no | — | Per-model WireFormat registry name override. Falls back to the provider-level `wireFormat`, then to the global `modelWireFormat` (default `"xml"` from the core config; an unregistered name is a config error at request build rather than falling back). |
| `controlTokens` | `array` | no | — | Per-model list of server chat-template control tokens to mangle in message content at the wire. Falls back to the provider-level `controlTokens`, then to `[]`. |
| `tags` | `array` | no | `[]` | Arbitrary tags for model discovery and filtering. |
| `maxToolDifficulty` | `number` | no | — | Max tool difficulty (1–5) for this model. Tools above this score are hidden. Overrides `defaultMaxToolDifficulty`. Takes lower priority than CLI `--max-tool-difficulty`. |

### Example Providers Configuration

```json
{
  "providers": [
    {
      "name": "ai365",
      "url": "http://ai365.home:9292",
      "apiKey": "sk-your-key",
      "models": [
        {
          "name": "dsv4",
          "contextLimit": 350000,
          "tags": ["general", "huge", "coder"],
          "reasoning_effort": "max"
        },
        {
          "name": "qwen3.5-4b",
          "contextLimit": 262144,
          "tags": ["general", "fast", "instruct"]
        }
      ]
    },
    {
      "name": "openai",
      "url": "https://api.openai.com/v1",
      "apiKey": "sk-...",
      "defaultModel": "gpt-4o",
      "temperature": 0.7,
      "contextLimit": 128000
    }
  ]
}
```

When a provider has no `models` array but defines `defaultModel`, that model is automatically registered with the provider's `temperature` and `contextLimit`.

### Role Mapping

`roleMapping` controls where harness-injected messages (compaction summaries, task results, user-turn guards) ride in the chat request. Chat templates are per-model even on the same backend, so this is a per-model setting:

- `"system-first"` (default) — llama.cpp/Ollama-style templates where only the first message(s) may be `system`. Harness messages are sent as `role:"user"` with their real (un-mangled) marker content.
- `"developer"` — OpenAI-style templates. Harness messages are sent as `role:"developer"`; everything else is identical to `"system-first"`.

Set it at the provider level to apply to all of the provider's models, or on individual model entries to override. Both mappings are registered by the autoloaded `role-mapping-default` extension; core ships none. An unregistered name is a config error at request build, and with no name configured at all, serializing any non-empty request throws instead of guessing a convention.

### Protocol & Wire Format

`protocol` selects the LlmProtocol that builds requests and parses responses for a model (default `"openai"`, the OpenAI chat-completions wire). `wireFormat` selects the WireFormat that shapes harness wrappers for the model (default: global `modelWireFormat`, whose `"xml"` default comes from the core config while the shape itself comes from the autoloaded `wire-format-xml` extension; a name nothing registers is a config error at request build -- there is no core fallback shape). All three seams -- `protocol`, `wireFormat`, `roleMapping` -- follow the same provider-level → model-level fallback chain.

`controlTokens` declares server chat-template control tokens (reasoning-block delimiters, end-of-turn literals, template tool-call delimiters) that should be mangled in message content at the wire. This prevents untrusted tool output from forging template tokens that would otherwise become live control signals after the server applies its chat template. The mangler grows its protected set on model switch when the token set grows; existing aliases stay stable so context stored raw remains valid.

Extensions can register additional protocols (`EXTENSION_PROVIDES.LLM_PROTOCOLS`), wire formats (`EXTENSION_PROVIDES.WIRE_FORMATS`), and role mappings (`EXTENSION_PROVIDES.ROLE_MAPPINGS`) from outside core.

---

## Profiles (in-config)

The `profiles` key allows you to define profile configurations directly in `defaults.json`. These merge with `.profile.md` files in the profiles directory, with file profiles taking priority for `whitelistTools`, `blacklistTools`, and `manager`.

### Profile Object

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `model` | `string` | `null` | Model override for this profile (e.g. `"provider/model-name"`). |
| `group` | `string` | `null` | Model-group name (see [`modelGroups`](#modelgroups)) binding task-worker placement to group fanout. Mutually exclusive with `model` (group wins, warned at spawn); worker-only -- session turns ignore it with a warning. |
| `reasoningEffort` | `string` | `null` | Reasoning effort this profile pins (same values as a model's [`reasoning_effort`](#model-object-inside-providersmodels)): it beats the model entry's own effort, and a live `/reasoning` beats it. Snake-case `reasoning_effort` and kebab-case work too. |
| `accessRules` | `string` | `null` | Name of the approval rule-set file in `<configDir>/access/` this profile selects. Wins over [`userGate.accessRules`](#usergate) when both are present; the two are never merged. |
| `accessAllow` | `string[]` | — | Approval rules this profile allows on top of the selected rule set. REPLACES the effective allow list (same grammar as `userGate.allow`). |
| `accessAsk` | `string[]` | — | Same, for the ask list. |
| `accessDeny` | `string[]` | — | Same, for the deny list. |
| `blacklistTools` | `array` | `[]` | Tool names to disable in this profile. |
| `whitelistTools` | `array` | `null` | If set, only these tools are available. `null` means no restriction. |
| `manager` | `boolean` | `false` | Whether this profile enables subagent management. |
| `aspects` | `array` | `[]` | Aspect names to activate. |
| `codeMode` | `boolean` | — | Opt this profile in to (`true`) or out of (`false`) the codemode extension's global `codeMode.enabled` default. Experimental (`@experimental`); absent means the global default decides. Non-boolean values are ignored. codemode is deprecated in favor of sauce: while sauce is enabled, codemode is hard-off for every agent and this bool has nothing to override (no configuration enables both); see [`codeMode`](#codemode). |

### Example Profiles Configuration

```json
{
  "profiles": {
    "default": {
      "blacklistTools": ["explore"]
    },
    "explorer": {
      "model": "ai365/lfm2.5-8b-a1b",
      "blacklistTools": ["overwrite", "append", "model", "explore"]
    },
    "fixer": {
      "model": "ai365/qwen3.6-27b"
    },
    "test": {
      "model": "ai365/qwen3.5-4b:coder"
    }
  }
}
```

### Profile Resolution

When both a config profile and a `.profile.md` file profile exist for the same name:

| Field | Winner |
|-------|--------|
| `whitelistTools` | `.profile.md` file |
| `blacklistTools` | `.profile.md` file |
| `manager` | `.profile.md` file |
| `model` | Config file (`defaults.json`) |
| `group` | Config file (`defaults.json`) |
| `reasoningEffort` | Config file (`defaults.json`) when both declare it; the file's stands when config declares none |
| All other fields | Config file |

### Reasoning effort resolution

Reasoning effort resolves through one chain, everywhere it is read -- a session turn, the compaction estimator, and every spawned worker:

1. **`/reasoning`** -- an explicit override in the live session. Highest rung; survives a profile switch and a model switch until you `/reasoning unset`.
2. **Profile** -- `reasoningEffort` on the active profile (config or `.profile.md`, merged as above). A profile switch replaces the pin, including with "no pin".
3. **Model** -- the [`reasoning_effort`](#model-object-inside-providersmodels) of the active model entry in the provider config.
4. **Unset** -- no `reasoning_effort` field reaches the request.

Subagents omit rung 1: a worker resolves from profile -> model -> unset and never inherits the delegating session's `/reasoning`. Its profile pin still applies.

The effective effort and the rung that answers it are labeled, never silently merged: bare `/reasoning` names the rung after the value, the webui's Reasoning pill carries it as a suffix ("you" / "profile" / "model"), and `/reasoning unset` says which rung now applies instead of claiming the effort is omitted.

### Posture presets

[examples/posture-presets](../examples/posture-presets) ships three named boot postures that bundle the approval gate with the execution plane: `locked-down` (allowlist), `baseline` (the shipped defaults, named so it can be diffed against), and `headless-automated` (unattended). Each preset is a **config directory** -- `defaults.json` plus its own `profiles/` entry -- because `userGate.*`, `toolExec`, and `execFence` resolve from the config layer only. A `.profile.md` front-matter bag "rides along unread" (`src/core/config/profiles.ts`): a profile file applies body, model, tool filters, and the `codeMode` bool, and nothing else. So a preset that *was* only a profile file could not carry the gate at all; shipping one as a drop-in directory is what makes "the safe pairing ships as data" true instead of decorative.

| Knob | `locked-down` | `baseline` | `headless-automated` |
|------|----------|--------|---------|
| `userGate.enabled` | `true` | `true` | `true` |
| `userGate.default` | `"deny"` | `"allow"` | `"allow"` |
| `userGate.allow` | curated allow list (read/grep/find, `git`/`bun`/`ls`, edits under `src`/`docs`/`tests`) | omitted | omitted |
| `userGate.deny` | the six restated verbatim (a hard floor: they block, they do not prompt) | omitted -- the built-in dangerous tier PROMPTS instead of blocking when booted directly; adopting the block trips the first-run migration, which freezes the six into `deny` | the six + `mkfs`/`shutdown`/`reboot`/`ssh`/`scp`/`aws` + `.env*`/`.ssh`/`.aws` floors over `bash.path` and every file-tool param (`read`/`write`/`edit`/`append.paths`) |
| `userGate.tools` / `userGate.ask` | omitted -- inherits the shipped defaults (the cron `action` entry; the ask list for cron's schedule/delete/rename verbs) | omitted -- same | omitted -- same |
| `workspace.deny` | default | default | shipped list restated verbatim (freezes the enforcement floor) |
| `toolExec` | `"worker"` | `"worker"` | `"worker"` |
| `execFence` | `"probe"` | `"probe"` | `"probe"` |
| profile file extras | body only | body only | blacklists `question`; `codeMode: false` |

How these knobs compose, and where they stop composing:

- **`execFence` composes only with `toolExec: "worker"`.** The fence jails pooled executor entries; under `"inline"` nothing is pooled and `execFence` is inert. All three presets ship `worker` + `probe`. A failed probe spawns plain and the posture line says so (`bun bin/hotdog info` prints `fence: none -- probe failed`) -- a preset never claims a jail that is not there.
- **`default: "deny"` keeps the prompt-side knobs mostly moot.** An unmatched call never reaches the question seam, so `websocket.questionStrategy` and any prompt-wait behavior cannot stall `locked-down` -- except for the two things that still ask by design: the built-in dangerous six and any `ask` rule. That prompt is the escape hatch of a deny posture WITHOUT a restated floor; `locked-down` restates the six in `deny`, so `rm` hard-blocks instead of prompting and an unattended run parks on nothing. This is the headless shape: the config *is* the capability list, and a block carries the exact `allow` line that would have matched, so an unattended transcript is self-diagnosing. Pin `extensions`/`mcpServers` alongside it -- an allow list goes stale when a server connects mid-session.
- **`default: "allow"` composes with a deny list, and it is quiet, not silent.** Allow runs whatever deny did not refuse -- including the calls the analyzer could not read -- and the built-in safe set is inert in this mode. The exception to "runs" is the built-in dangerous six, which prompt in this mode UNLESS your `deny` list already blocks them: `baseline` (no deny list) prompts on the six and nothing else; `headless-automated` restates the six in `deny`, so they block and the run stalls on nothing. What you veto is what you get: name the tools and variables in `deny` (`agent_browser`, `codemode`, `bash.env=LD_PRELOAD=*`) because no prompt is coming to catch them. Switch a preset to `default: "ask"` if you want the capability-list-and-prompt shape instead. `locked-down` restates the six verbatim so its floor is a hard block that survives a later `default: "allow"` flip; `baseline` omits `deny` entirely, which under the current model means the six prompt -- it tracks the shipped posture, it no longer freezes a veto list.
- **The two path layers are complementary.** `workspace.deny` stops file tools inside `resolveSafe`; `userGate` path rules (`read`/`write`/`edit`/`append.paths`, `bash.path`) are the same dialect over the call surface the gate sees -- file-tool params and bash argv/redirection targets that never pass through `resolveSafe`. `headless-automated` bundles both floors on `.env*`/`.ssh`/`.aws` (and restates the shipped `workspace.deny` verbatim so its floor freezes like `locked-down`'s deny list), so one posture sets both planes.
- **A `/profile` switch does not move the gate.** Profile switching applies body, model, and tool filters; `userGate`/`toolExec`/`execFence` were resolved at boot. For that reason the preset profile files are deliberately not `visible-worker`: delegating a task to a posture-named profile must not imply a security posture that did not move with it.

Why each preset is safe to ship as bundled:

- **`locked-down`** fails closed on everything the list does not name -- including unrecognized tools and commands the bash analyzer bailed on -- with two designed exceptions: the built-in safe set runs unprompted, and the dangerous six prompt instead of blocking. The restated deny floor survives a later `default: "allow"` flip, and the fence degrades loudly, never silently.
- **`baseline`** is byte-for-byte the shipped defaults. Its whole job is to name that default so the other two are reviewable diffs. Booted directly it is "allow, with the dangerous six prompting" (the checkout guard keeps the first-run migration off the product's own files); adopting the block into your own config trips that migration, which writes the six into `userGate.deny` for you and keeps the old hard-block verdicts -- write `deny: []` for the prompt posture (see [`userGate`](#usergate)).
- **`headless-automated`** never pends a human and never trusts blindly: the `question` tool is blacklisted at the profile (nothing to stall on) and the `"allow"` posture asks on nothing this preset does not already block -- the dangerous six sit in its deny list, and allow mode prompts on no other builtin -- so the run cannot park -- the deny additions refuse credential-carrying egress (`ssh`, `scp`, `aws`), host-state damage (`mkfs`, `shutdown`, `reboot`), and the secret directories -- on the gate side for every file tool param (`read`/`write`/`edit`/`append.paths`) and bash, on the enforcement side via the verbatim-frozen `workspace.deny` -- while a build/test loop (`git`, `bun`) stays unimpeded. `codeMode: false` opts the profile out of model-authored JS that could only ever block headless anyway.

---

## Extension Settings

Extensions register their own configuration namespaces. Each extension's config is a top-level key in `defaults.json`.

### The uniform `enabled` switch

**Every extension has one, and you never declare it.** Core injects an `enabled` boolean (default `true`, description "Whether this extension is enabled") into every extension's config schema -- shipped, experimental, or a third-party bundle -- under `camelCase(extension name)`: `gitStatus`, `agentBrowser`, `notesStore`, `mcpClient`. `false` keeps the extension out of the load set, and the check runs at selection time, before any import: its module is **never loaded**, so it registers no tools, no hooks, no slash commands, and runs no import-time code.

The key is declared before validation, so a manifest that closes its schema (`additionalProperties: false`) accepts it like any other key, and a non-boolean value is a hard startup error rather than a silently truthy string. An extension that declares `enabled` in its own `configSchema` keeps its declaration; the injected one is only added when the manifest has none. That escape hatch remains available for an extension that wants to ship the switch default-OFF (declare `enabled` with `default: false`); no shipped extension currently uses it -- every shipped extension defaults on.

**Restart-bound.** Extension loading happens once, at startup, so flipping `<ext>.enabled` in either direction reaches a running host only after a restart (see [config-live.md](config-live.md)). A disabled extension that another enabled extension `dependsOn` follows the existing behavior for a missing extension: the dependency is dropped silently and the dependent still loads.

A per-extension key with richer meaning is unaffected and keeps working inside a loaded extension -- `notesStore.expansionEnabled`, `modelSwitch.toolEnabled`, and codemode's `codeMode` chain (global default plus the per-profile `codeMode` bool) are all read by the extension itself. Note that codemode's namespace is spelled `codeMode` in its manifest while its extension name camel-cases to `codemode`, so the core switch is `codemode.enabled` -- a separate pre-load kill sitting above that chain.

```json
{ "gitStatus": { "enabled": false }, "agentBrowser": { "enabled": false } }
```

### `secretScrub`

[Secret Scrub](../src/experimental/secret-scrub) -- **Experimental**: not loaded by default; add `@experimental` to `extensionPaths` (keeping `@extensions` too -- the setting replaces the default). Turn it off with `secretScrub.enabled`, the [uniform switch](#the-uniform-enabled-switch). A best-effort content scrubber on core's `content:filter` channels (`model.request`, `tool.result`, `session.log`, `ui.event`, `diagnostic`, `log`): built-in value shapes (provider keys, GitHub/AWS/Slack/Google/HF/Stripe tokens, JWTs, Bearer/Basic credentials, PEM blocks, URL userinfo, credential query params, secret-named CLI flags, secret env assignments), a token-aware sensitive key-name matcher applied structurally to object keys and as assignment syntax in free text (never mangling docs prose), and user-defined regex rules. Config is read once at extension load, so changes are **restart-bound**; `enabled: false` keeps the module out of the load set.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | [Uniform switch](#the-uniform-enabled-switch): `false` disables scrubbing entirely. Restart-bound. |
| `rules` | `array` | `[]` | Extra `{ pattern, replacement, flags? }` regex rules applied to every scrubbed string; `replacement` supports JS `$1` captures. `flags` allows `g i m s u` (global is always enforced). An invalid pattern or flag fails loudly at extension load naming the config path. |
| `extraKeyPatterns` | `string[]` | `[]` | Extra regex strings tested against object key names and dotted paths to add sensitive key shapes (structurally redacted and in free-text assignment syntax). |

```json
{
  "secretScrub": {
    "enabled": true,
    "rules": [
      { "pattern": "alice@example\\.com", "replacement": "*****@****.com" }
    ],
    "extraKeyPatterns": ["^tenant$", "^mcp\\."]
  }
}
```

Built-ins use `[REDACTED]` and `scheme://***@` for URL userinfo. Sensitive key
names are token-aware: `apiKey`, `api_key`, `x-api-key`, `apikey`, `accessToken`,
`refreshToken`, `authToken`, `sessionToken`, `clientSecret`, `secret`,
`password`/`passwd`/`pwd`/`passphrase`, `credential(s)`, `authorization`,
`proxy-authorization`, `bearer`, `cookie`/`set-cookie`, `certificate`/`certPem`,
`privateKey`, `secretKey`, `signingKey`, `GITHUB_TOKEN`/`OPENAI_API_KEY` and
nested env map entries are redacted; `monkey`, `hotkey`, `primaryKey`,
`reserveTokens`, `maxTokens`, `tokenizer`, `tokenCount`, `author`, `authorName`,
`oauth`, `keyboard`, `keyName`, `keyLabel` and generic `key` are not.

### `agentsMd`

[Agents MD](../src/extensions/agents-md) — Loads `AGENTS.md` for project context.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `autoload` | `boolean` | `true` | Auto-load `AGENTS.md` from CWD. |

```json
{ "agentsMd": { "enabled": true, "autoload": false } }
```

### `environment`

[Environment](../src/extensions/environment) — Contributes Environment section to the system prompt.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |

```json
{ "environment": { "enabled": true } }
```

### `fileAttachment`

[File Attachment](../src/extensions/file-attachment) — Expands @filepath references in user input to file contents.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `maxFileSize` | `number` | — | **Deprecated** alias for root [`uploadLimits.maxFileSize`](#uploadlimits) (the root key wins when both are set). |
| `maxImageSize` | `number` | — | **Deprecated** alias for root [`uploadLimits.maxImageSize`](#uploadlimits). |
| `maxFiles` | `number` | — | **Deprecated** alias for root [`uploadLimits.maxFiles`](#uploadlimits). |

```json
{ "fileAttachment": { "maxFileSize": 204800 } }
```

### `fileWatch`

[File Watch](../src/experimental/file-watch) — **Experimental**: not loaded by default; add `@experimental` to `extensionPaths` (keeping `@extensions` too — the setting replaces the default). Cooperative-editing awareness for a shared working tree. Tracks the files this session reads or writes and detects when the bytes on disk stop matching what the session believes (another agent session, your editor, or git). Each unresolved change is logged once as a persistent harness system-notice in the session — no repeat until the file is re-read or overwritten. A successful bash look (`cat`, `grep`, print-mode `sed`, `git diff`/`git status` naming the path) counts as re-reading.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `notify` | `boolean` | `true` | Log one persistent harness system-notice per file with an unresolved external change, instead of repeating a notice every request. |
| `writeGuard` | `boolean` | `true` | Block `overwrite` onto a file that changed externally since the session last read it, so foreign work is not silently clobbered. |
| `ignore` | `string[]` | `["node_modules/", ".git/"]` | Patterns matched on path-segment boundaries against absolute paths — `dist/` matches any `dist` directory but not `mydist/`. Matching files are never tracked. |

```json
{ "fileWatch": { "writeGuard": false, "ignore": ["node_modules/", ".git/", "dist/"] } }
```

### `agentBrowser`

[Agent Browser](../src/extensions/agent-browser) -- shipped in the default `@extensions` set, loaded on every boot (turn it off with `agentBrowser.enabled`, the [uniform switch](#the-uniform-enabled-switch)). The `agent_browser` tool drives headless browser views (`Bun.WebView`, forced-spawn Chromium — it never attaches to your running browser) for one session: named views that survive across tool calls (cap 3 per session, ephemeral storage, closed on session end), with `open`/`navigate`/`snapshot`/`click`/`type`/`press`/`screenshot`/`evaluate`/`close`/`list`. Navigation is admission-checked (https/http only, hosts resolved and private ranges blocked) and re-checked after redirects; this fences navigation only, not a page's own requests — see the extension README. The `evaluate` action runs model-authored JavaScript through `userGate`: under the shipped `default: "allow"` posture it runs (veto it with `"deny": ["agent_browser"]`), and under `"ask"`/`"deny"` a tool-level allow cannot admit it -- only a rule naming the script does, and an ask with no approval UI blocks.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | [Uniform switch](#the-uniform-enabled-switch): `false` keeps the extension out of the load set, so the tool is never registered. Restart-bound. |
| `allowLoopback` | `boolean` | `false` | Additionally admit navigation to loopback hosts (`localhost`, `127.0.0.0/8`, `::1`); all other private/reserved ranges stay blocked. The only config key the extension declares itself; `enabled` is the one core injects. |

```json
{ "agentBrowser": { "allowLoopback": true } }
```

### `codeMode`

[Codemode](../src/experimental/codemode) — **Experimental**: not loaded by default; add `@experimental` to `extensionPaths` (keeping `@extensions` too — the setting replaces the default). The `codemode` tool runs a model-authored JavaScript program whose `tools.<name>()` calls ride the ordinary tool pipeline; while enabled it shadows the direct tool set (keep-direct tools exempt). The caps are code constants, not config keys — see the extension README.

**Deprecated in favor of [sauce](agents/sauce.md).** While sauce is enabled (the sauce extension loaded and its `sauce.enabled` switch not false), codemode is OFF for every agent in every configuration: neither the profile `codeMode` bool nor an explicit `codeMode.enabled` re-enables it, because codemode's shadow would subtract sauce's tools off the wire (both-on would hide sauce), so no configuration may enable both. With sauce not enabled, the chain below applies unchanged.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `false` when sauce is not enabled; off while sauce is enabled | Sauce gate first (see above): while sauce is enabled this key is inert -- codemode is off for every agent. With sauce not enabled, `enabled` is the global default for the codemode surface (tool, shadow, prompt chunk), off by default -- the tier is opt-in in both senses. A profile's `codeMode` bool overrides it per agent, in both directions: `codeMode: false` opts one profile out of a session with the global default on, `codeMode: true` opts one profile into an off-by-default session. Off per agent means the `codemode`/`head`/`tail`/`exec` defs leave the wire and no prompt chunk renders; resolved per request, so a profile switch lands immediately. |

```json
{ "codeMode": { "enabled": false } }
```

### `cron`

[Cron](../src/experimental/cron) — lives in the experimental tier: it loads only when `extensionPaths` includes `@experimental` (opt-in, like the other experimental bundles), and once loaded it is on by default (`cron.enabled`). Scheduled prompts: the `cron` tool (schedule / list / get / delete / rename / run) creates tasks that a 1 s tick fires as WORKER SESSIONS: each fire spawns a subagent (the task-manager seam) in a new session under the resolved profile, and the worker's durable log is the only record of the run -- no result is delivered back to any session.

- **Schedules are local wall clock.** The 5-field expression (minute hour dom month dow, plus `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly`) has no timezone field; slots are computed in the host's local time. A DST spring-forward can skip a slot (a skipped 02:30 simply does not fire, no fabricated 03:30), a fall-back can repeat a wall time; the slot scan enumerates one occurrence of a repeated time, so a repeated slot pays at most once on that day (the displayed next fire may point at the second occurrence).
- **Missed runs pay late, once.** A task is due iff its most recent slot at-or-before now, within `catchupHours`, is newer than its last dispatch. A one-shot whose slot has fallen outside the window is reported and removed at startup and on every slow tick (every 60th second), so a long-lived process does not keep a dead one-shot; a one-shot whose first slot is still in the future is kept. A schedule that can never match (Feb 31, say) is rejected at schedule time instead of persisting as a dead task.
- **First fire anchors on creation.** A task created at 15:00 for `0 9 * * *` waits for tomorrow's 09:00; it never fires for a slot that predates its creation.
- **Profile resolution.** A fire spawns its worker under `task.profile` when set, else the cron default `cron-default` -- a copy of the resolved task-default profile, changing only name and description and preserving all other settings and content. It is seeded into the resolved profiles dir on first use; if no task-default file exists there, the bundled fallback is used so a config that never declared one still fires. A task whose profile does not resolve fails the fire honestly (the claim is released, no slot consumed) rather than running under a wrong profile, and the task is then PARKED -- a throwing fire is deterministic, so it is not retried at 1 Hz; it re-arms when its schedule/prompt/profile changes or the daemon restarts.
- **Result routing is nowhere.** The worker session log is the only record: the spawn suppresses completion delivery, so no session receives the result. The task records the outcome instead -- `lastRun` `{ atMs, ok, error? }` -- written when the worker's handle settles, and shown by `cron list`/`get` and the panel.
- **Spawn-origin marker.** A fire writes one durable `session_marker` row above the dispatch's prompt and message rows, so the worker transcript's first line says who started the session (`This session was started by cron -- task "<name>" @ <slot>`). It replays as a system notice at its log position on attach/reconnect and is painted by the webui cold-log path, tags the `hotdog sessions` list, and rides the `spawn_origin` JSON field; it is never counted and never replayed into the model context as conversation.
- **Store.** `<HOTDOG_DATA_DIR>/cron/<workspace-slug>/tasks.json`, one directory per workspace, plus a `claims/` directory of per-fire claim files. The claim seam gives at-most-one CONCURRENT delivery across processes sharing the store, with at-least-once retry on crash: a crash after the spawn but before the save leaves the claim behind, and sweeping the dead pid re-opens the slot, so that slot can fire a second time later. Claims from a foreign host die by TTL alone; local dead-pid claims are swept early, at scheduler start and on the slow tick (including while disabled or with an empty store). A corrupt or malformed `tasks.json` throws on load, and a save over a corrupt file throws instead of overwriting it.
- **Autonomy and trust posture.** The tool is `sideEffects: true` and `managerOnly`, and it ASKS before it changes the schedule: the shipped `userGate.ask` default carries `cron.action=schedule`, `cron.action=delete` and `cron.action=rename` (and `userGate.tools` names cron's `action` param so those rules can address one verb), so under every gate mode a schedule -- or the loss of one -- is a human confirmation, while `list`/`get`/`run` stay on the mode's answer. `managerOnly` keeps the tool off worker sessions entirely: a fire spawns a worker session, and a worker-created task would be owned by a manager that dies with it, so the verb is manager-surface only. This is still a durable, default-on, autonomous side-effect surface: the prompt is the one place a human sees the schedule before it persists, and a prompt injection can still get a schedule approved. Restating `userGate.ask` (or selecting a named rule-set, which replaces the lists wholesale) drops the shipped entries; `deny: ["cron"]` is the hard veto. A user `allow` rule does NOT lift an ask -- ask outranks allow in the precedence, so restating the ask list is the only way to stop the prompt. Humans also have three surfaces that bypass the model entirely: `hotdog cron list|delete <name>|add <name> <expr> <prompt> [--once] [--worker-profile <name>]`, `/cron` with the same verbs, and the webui's Cron panel (the header clock button), which lists name/expression/next fire/last dispatch/last-run status/profile with delete and add controls. One-shot tasks are reachable from all three human write surfaces: the CLI's `--once` flag (trailing-only boolean), `/cron add ... --once` (same trailing discipline, lifted by the slash parser) and the panel's "fires once" checkbox, which rides the add op as optional `recurring` (absent = recurring). `/cron` and the webui panel share the tool's in-process CronService instance; `hotdog cron` is a separate process with its own instance over the same store file. A fire rides the task's creator origin into the worker's first `user_message` event (`source: "model"` for a model-scheduled task, `"user"` for a human-created one), so the worker transcript never records a scheduled prompt as something the human typed. `HOTDOG_CRON_DISABLE` is the runtime kill switch: any truthy value stops firing -- scheduled ticks and the `run` verb alike -- without a restart, and clearing it resumes on the next tick. "Disabled" stops firing, not all writes: the slow-tick stale-claim sweep and the startup missed-one-shot pass still write the store while disabled, removing entries that are already unpayable.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `catchupHours` | `number` | `24` | How far back a missed slot still pays. Schema-bounded 1..8760; an out-of-range value is a config error, not a silent clamp. Read once at extension load: changing it is restart-bound, unlike the `HOTDOG_CRON_DISABLE` kill switch. |

```json
{ "cron": { "catchupHours": 6 } }
```

### `execModelEnv`

Env gate for the codemode `exec` tool (the argv-only program spawn; see the extension README). Registers as a top-level key through the extension `configSchema`; only reachable once `@experimental` is in `extensionPaths`. `exec` runs a program with `{ command, args?, env? }` and NO shell; the `env` object may set only the names on this allow. Any other name is a **hard spawn refusal carrying an error** -- the spawn does not happen, nothing is silently dropped. The base env is always the scrubbed agent env (`agentSpawnEnv`); allowlisted model names merge last. On the pooled exec plane the list rides the invoke frame as a required value and a missing one refuses the tool's construction -- the runner never re-reads config. The shipped list is disjoint by test from the bash approvals layer's code/trust-path variables (`LD_PRELOAD`, `NODE_OPTIONS`, ...), so a name the spawn gate admits is never one whose shell assignment the gate would hold at the prompt.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `allow` | `string[]` | `["LANG","LC_ALL","TZ","NO_COLOR"]` | Env variable NAMES a model-set `exec` call may carry. `[]` refuses every `env` a script sets (env-less spawns still run). |

```json
{ "execModelEnv": { "allow": ["LANG", "TZ", "NODE_ENV"] } }
```

### `showMe`

[Show Me](../src/experimental/show-me) — **Experimental**: not loaded by default; add `@experimental` to `extensionPaths` (keeping `@extensions` too — the setting replaces the default). The `show_me` tool and `/show-me` command generate images through an image-output model (OpenAI Images API on the model's provider endpoint, `response_format=b64_json`).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `imageModel` | `string` | `""` | Model used for image generation (registry key or bare name); must declare output modalities including `"image"`. Empty = auto-select the first registry model declaring text input and image output. |

```json
{ "showMe": { "imageModel": "ai365/sdxl-turbo" } }
```

### `notesStore`

[Notes Store](../src/experimental/notes-store) -- **Experimental**: not loaded by default; add `@experimental` to `extensionPaths` (keeping `@extensions` too -- the setting replaces the default). An in-session key-value store for the model (`note`/`recall`/`notes` tools plus the `/notes` command), with an expansion lever that rewrites `[-unpack-[key]-unpack-]` markers in model output against the session's store. The caps are code constants, not config keys -- see the extension README.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Whether the extension is active: the tools, the `/notes` command, and the lever together. `false` turns the whole extension off (nothing registers). Owner-added toggle (2026-12-10): the `@experimental` tier stays the outer opt-in; this is an opt-out. |
| `expansionEnabled` | `boolean` | `true` | The expansion lever and its `note`/`recall` tool-description guidance. `false` leaves markers literal in model output -- no expansion, no missing-key notice -- and the descriptions never teach the lever. Owner-added (2026-12-10), opt-out like `enabled`. |

```json
{ "notesStore": { "expansionEnabled": false } }
```

### `gitStatus`

[Git Status](../src/extensions/git-status) -- shipped in the default `@extensions` set, on by default (`gitStatus.enabled`); the server needs git 2.11+ on its PATH and degrades to the plain webui without it. Read-only git decorations in the webui: file-tree badges, tab-label tones, and editor gutter marks. Marker vocabulary, gutter semantics, and limitations: [docs/git-status.md](git-status.md).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `refreshIntervalSecs` | `number` | `3` | How often the server re-checks git status, in seconds (0-60; `0` stops automatic checks -- manual refresh still works). It backs off up to 10 s while nothing changes. Everything else (marker cap, gutter thresholds) is a code constant. |

```json
{ "gitStatus": { "refreshIntervalSecs": 10 } }
```

### `handoffTool`

[Handoff Tool](../src/extensions/handoff-tool) — Plan-execute handoff for multi-phase tasks.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `autoIncludeFilesUnderBytes` | `number` | `24576` | Files in the handoff `files` list that exist and are this size or smaller (bytes) are inlined into the handoff message; larger and missing files are listed with their size. Default 24KB. Set to `0` to list files without inlining any. |

```json
{ "handoffTool": { "autoIncludeFilesUnderBytes": 51200 } }
```

### `bashTool`

[Bash Tool](../src/extensions/bash-tool) — Execute shell commands.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `bashTimeoutMs` | `number` | `60000` | Timeout for bash commands (ms). |
| `maxTimeoutMs` | `number` | `600000` | Hard cap on a model-requested `timeoutMs` (ms). Model-supplied timeouts above this are clamped; invalid values fall back to `bashTimeoutMs`. |
| `env` | `object` | `{}` | Extra environment variables for commands the model runs. Variable names are preserved verbatim (not camel-cased); values must be strings. Merged over the scrubbed base env and the agent's own defaults, so they can override e.g. `CI`. |

```json
{ "bashTool": { "bashTimeoutMs": 30000, "env": { "http_proxy": "http://proxy:3128" } } }
```

Bash commands run with the user's own permissions -- nothing mediates a running command. Consequences: `workspace.deny` binds nothing under bash (`cat .env` succeeds; it binds only the **file tools** -- `read`/`grep`/`explore`), and no external isolation exists at the spawn boundary. For real isolation run hotdog itself in a container or VM (see `examples/`).

### `fetchTool`

[Fetch Tool](../src/extensions/fetch-tool) — Make HTTP requests.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `maxBodyLength` | `number` | `20000` | Maximum number of characters to return before truncating responses. |
| `maxImageSize` | `number` | `10485760` | Maximum image response size in bytes returned as an attachment (default: 10MB). Larger images are rejected outright. |
| `fetchTimeoutMs` | `number` | `30000` | Timeout in milliseconds for requests (headers and body). Slow or dead hosts abort instead of hanging the agent. |
| `allowedSchemes` | `string[]` | `["http", "https"]` | URL schemes the fetch tool may use. Blocks `file://` (local file reads) and other schemes by default. |
| `allowPrivateHosts` | `boolean` | `false` | Allow hosts that are, or resolve to, private/reserved addresses (localhost, RFC1918, link-local/metadata, ULA, CGNAT). Default `false` blocks SSRF against local and cloud-internal services. Env `HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS` (truthy/falsy cast: `1`/`0`/`true`/`false`/`on`/`off`) overrides the config file for a single process; used by eval tasks that fetch a local fixture webapp. |

```json
{ "fetchTool": { "enabled": true, "fetchTimeoutMs": 15000, "allowPrivateHosts": true } }
```

### `compaction`

[Compaction](../src/extensions/compaction) — Context compaction strategies.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable compaction. |
| `strategy` | `string` | `"pass-the-baton"` | Strategy: `pass-the-baton`, `summarize`, `drop`, `summarize-short`, `token-aware`, `trim`. Switch at runtime with `/compact <strategy>` or `/compact:<strategy>`. `pass-the-baton` keeps the largest oldest prefix byte-identical (prefix-cache hit), pops the newest messages, and appends a system-notice ordering the model to wrap up and hand off — no summarization call. When the handoff happens (handoff tool, or a narrated final summary with stop — treated the same), the popped tail is replayed verbatim after the plan message of the fresh session; it is also mirrored to `<session-id>.baton.json` in the sessions dir (one file per session, so concurrent pops cannot collide), consumed on replay and unlinked when the baton is dropped; ids that fail the session-log traversal guard skip the mirror and keep only the in-process stash. |
| `reserveTokens` | `number` | `8000` | Token budget to reserve for the response. |
| `contextLimit` | `number` | core `contextLimit` | Context window size in tokens used by the strategies; defaults to the core [`contextLimit`](#contextlimit). |
| `keepRecentMessages` | `number` | `3` | Recent messages to keep after compaction. |
| `userTurnGuardPrompt` | `string` | `"Continue from the compressed conversation context above."` | Prompt added when compaction ends in a non-user turn to ensure compatibility with some LLM templates. |
| `batonNoticePrompt` | `string` | `"We've reached the end of the session. Wrap up now: ..."` | System-notice text appended by `pass-the-baton`, ordering the model to stop and produce a handoff. Its presence in context also marks the baton as already passed (no repeated pops). |

Notes on `pass-the-baton`:

- A manual `/compact` uses the configured strategy, so with `pass-the-baton` active it arms the same handoff restart: the notice orders the model to wrap up and the session restarts on its summary (or on an explicit `handoff` call). For a trim that never restarts the session use `/compact trim` (or `summarize`, `drop`) — `/compact --keep N` is always a plain cut.
- Turns that happen between the pop and the handoff exist only inside the narrated summary: they are neither in the kept prefix nor in the stashed tail, so the summary is their only carrier into the fresh session.
- Task/subagent workers have no continuation seam (`enqueueCallback` unwired): they drop the baton on completion instead of clearing their context with no plan to restart on. The notice stays in their context, so no repeated pops.

```json
{ "compaction": { "strategy": "token-aware", "reserveTokens": 16000 } }
```

### `coreTools`

[Core Tools](../src/extensions/core-tools) — Write, read, edit, grep, find, explore.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `readToolLimit` | `number` | `500` | Max lines for the `read` tool. |
| `maxImageSize` | `number` | `10485760` | Maximum image file size in bytes the `read` tool will inline (default: 10MB). |
| `findMaxResults` | `number` | `200` | Max results for the `find` tool. |
| `grepMaxResults` | `number` | `100` | Max results for the `grep` tool. |
| `maxEditInputSize` | `number` | `16000` | Edit input size (oldString + newString) in characters above which the edit executes with a warning advising smaller edits. |

```json
{
  "coreTools": {
    "readToolLimit": 1000,
    "maxEditInputSize": 32000
  }
}
```

### `mcpClient`

[MCP Client](../src/extensions/mcp-client) — MCP client settings.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `httpTimeoutSecs` | `number` | `30` | Timeout in seconds for MCP HTTP requests (connect, headers, and body). Prevents a wedged HTTP server from hanging a tool call indefinitely. Invalid or missing values fall back to the default (never "no timeout"). |
| `requestTimeoutSecs` | `number` | `30` | Timeout in seconds for a stdio MCP server to answer one request. Prevents a wedged stdio server from hanging a tool call indefinitely. Invalid or missing values fall back to the default (never "no timeout"). |

```json
{
  "mcpClient": {
    "httpTimeoutSecs": 60,
    "requestTimeoutSecs": 120
  }
}
```

### `mcpServers`

[MCP Client](../src/extensions/mcp-client) — Model Context Protocol servers.

An array of MCP server definitions. Each server can use either HTTP transport (`url`) or stdio transport (`command`).

Stdio servers may send `elicitation/create` requests mid-tool-call (confirmations, credential prompts). Hotdog advertises the `elicitation` form capability on stdio connections only (HTTP transports carry no server→client channel, so an elicitation could never be delivered there) and bridges these onto the question seam: the ask is presented like a `question` tool call (prompt prefixed `[mcp:<server>]` so third-party text is attributed at the human boundary) and recorded as a durable `question_asked` marked `hold_kind: "elicitation"` with `hold_server`. While a human holds the elicitation, stdio request timeouts (`mcpClient.requestTimeoutSecs`) are suspended, including for requests armed mid-hold. Elicitations are declined when no interactive input seam is reachable. MCP does not tie an elicitation to the tool call that triggered it: with concurrent calls on one connection the ask attaches to the most recent call. URL-mode elicitations are declined. A held elicitation does not replay as an ordinary question after a restart: the restarted client cannot deliver an answer to the in-flight server call, so resume writes an honest interrupted error tool result (the request was not answered or completed) instead of injecting an answer as the MCP tool result.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | `string` | yes | — | Unique server name. |
| `url` | `string` | conditional | — | HTTP URL (use with HTTP transport; mutually exclusive with `command`). |
| `command` | `string` | conditional | — | Stdio command (use with stdio transport; mutually exclusive with `url`). |
| `args` | `array` | no | `[]` | Arguments for the stdio command. |
| `env` | `object` | no | `{}` | Environment variables for the stdio command. |
| `headers` | `object` | no | `{}` | HTTP headers for the server. |
| `enabled` | `boolean` | no | `true` | Enable/disable this server. |
| `blacklistTools` | `array` | no | `[]` | Tool names to exclude. |

```json
{
  "mcpServers": [
    {
      "name": "bun-docs",
      "url": "https://bun.com/docs/mcp"
    },
    {
      "name": "filesystem",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "enabled": true
    }
  ]
}
```

### `modelSwitch`

[Model Switch](../src/extensions/model-switch) — Runtime model switching.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `toolEnabled` | `boolean` | `false` | Register the model-switch tool. |
| `commandEnabled` | `boolean` | `true` | Register `/model` and `/models` slash commands. |

```json
{ "modelSwitch": { "toolEnabled": true } }
```

### `profileSwitch`

[Profile Switch](../src/extensions/profile-switch) — `/profile` lists profiles and `/profile <name>` (or `/profile:<name>`) switches the session's profile at runtime. The switch preserves the conversation; use `/clear` for a fresh start.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |

### `loop`

[Loop](../src/extensions/loop) — `/loop` slash command for repeatedly running a prompt until cancelled.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the `/loop` command. |
| `maxLoops` | `number` | `-1` | Maximum loop iterations (`-1` = unlimited). |

```json
{ "loop": { "maxLoops": 10 } }
```

### `loopDetect`

[Loop Detect](../src/extensions/loop-detect) — watches tool calls for stuck-loop patterns (consecutive identical calls, strict A/B ping-pong) and escalates: a system-notice nudge, then a stronger nudge, then stops the run.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable loop detection. |
| `repeatThreshold` | `number` | `3` | Consecutive identical tool calls before the first nudge. Stronger nudge at 2x, run stops at 3x. |
| `pingPongThreshold` | `number` | `4` | Strictly alternating calls (A,B,A,B,...) before the first nudge. Stronger nudge at 2x, stop at 3x. |

```json
{ "loopDetect": { "repeatThreshold": 5 } }
```

### `workflows`

[Workflows](../src/extensions/workflows) — multi-agent workflow (DAG) artifacts: `hotdog workflow validate|render|run|list|status|reconcile|cancel` (`--param key=value` supplies values for graphs that declare `params`), the manager tools `workflow_validate` / `workflow_dispatch` / `workflow_status` / `workflow_followup` / `workflow_control` (managerOnly), and the `/workflow` + `/followup` slash commands. `workflow_validate` persists a manager-designed graph under `path` on the spot (same-name validate updates in place) and returns its file; `workflow_dispatch(file=...)` runs a saved graph (the file reference only resolves inside the workflows dir), optionally with `args` filling the graph's declared `params` so saved graphs double as reusable templates. Runs orphaned by a process restart (no terminal `finished` event, owner claim dead/absent) get one `interrupted` event appended to their journal at activation and are listed as resumable by `workflow_status` (no run_id) and `workflow list`; nothing auto-resumes -- re-dispatch with `run_id` to reconcile. `workflow_followup(run_id, node, message)` reaches a RUNNING node's worker through the same steering seam as `/followup`; anything else (queued, settled, unknown node or run) is refused with the actual states. `workflow_control(run_id, action)` retires and steers runs: `skip` appends one terminal `skipped` journal event to a run with NO live owner (mirroring last-known node states: in-flight -> skipped, failed stays failed, never-started -> blocked; skipped is terminal everywhere -- never resumable, shown as `skipped` by `workflow_status` and `workflow list`); `resume` is a run_id-only convenience over the exact `workflow_dispatch(run_id)` resume path (graph resolved from the run journal; live or terminal runs refused with their actual outcome); `cancel` is the manager's version of `/workflow cancel` with the same IN-PROCESS ceiling -- runs dispatched by this process settle `cancelled` (whole run, or one `node`: that node ends cancelled with no retry respawn, a queued node never spawns a worker, descendants block with an honest reason, siblings keep running; a judge cancelled mid-gate blocks its producer rather than resurrecting it, and a producer cancelled while its judge holds the floor settles both cancelled with no judge respawn), while runs owned by another process are refused with a pointer to `/workflow cancel` there. Cancel is never a delete: the journal keeps full history.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxNodes` | `number` | `8` | Soft cap on nodes per workflow graph (exceeding it warns; validation refuses above the hard ceiling of 32). A workflow's own `limits.maxNodes` overrides. |
| `maxRuntimeMins` | `number` | `60` | Default per-node cap in minutes on actual worker run time (a node's `maxRuntimeMins` overrides); time queued waiting for a provider-lane slot does not count. When the cap elapses the in-flight attempt is interrupted and the node fails immediately; remaining attempts are not retried. Enforced only when `enableRuntimeTimeouts` is true. |
| `enableRuntimeTimeouts` | `boolean` | `false` | Enforce the per-node runtime caps. Off: caps are never enforced, nodes run to completion; stop a run with `/workflow cancel` (Ctrl-C for a CLI run). On: an over-cap in-flight attempt is interrupted and the node fails immediately; remaining attempts are not retried. The effective value is captured at dispatch; flipping it mid-run changes nothing for running runs. |
| `path` | `string` | `<data-dir>/workflows` (data dir = `$HOTDOG_DATA_DIR`, or `~/.cache/hotdog`) | Directory holding `*.workflow.yaml` graphs; run dirs live under `<path>/runs`. |

```json
{ "workflows": { "maxNodes": 12, "maxRuntimeMins": 45 } }
```

### `questionTool`

[Question Tool](../src/extensions/question-tool) — Ask the user questions.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |

### `toolCallRepair`

[Tool Call Repair](../src/extensions/tool-call-repair) — Recovers malformed Hermes/ChatML tool calls that local backends (llama.cpp / vLLM / Ollama) leak into plain text instead of emitting structured `tool_calls` (call token mid-sentence, missing block close, invoke-style tag synonyms, a leaked think token glued to the front). Runs on the `PROVIDER_RESPONSE` pipeline: when a response carries no structured calls, it scans content, then reasoning, for a leaked call block at the tail of the text, and if the grammar parses it, rewrites the response (forged call ids, stripped visible text) so the normal tool-execution path runs the calls.

Parsing is fail-closed: the call block must run to the end of the text (prose after the last block means the model is showing markup, not calling a tool); a truncated block (missing closes) still repairs; stray fences, commas, and whitespace are tolerated; plain numbers and booleans in parameter values are coerced. Never repairs on the final iteration of a run.

Also registers a `TOOL_CALL` gate fence that hard-blocks hallucinated file-proxy artifact URLs (fabricated signed Aliyun OSS relay links, e.g. from Qwen3.8-Flash-Next builds) before any tool dials out, answering the model with do-not-retry guidance. Core logic ported from [wtogami/qwen-block-proxy-artifacts](https://github.com/wtogami/qwen-block-proxy-artifacts) (MIT); see [block-proxy-artifacts.ts](../src/extensions/tool-call-repair/block-proxy-artifacts.ts). The fence shares this extension's `enabled` switch.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable repair. Set `false` for strict structured-tool-call enforcement (a leaked call then strands in the turn's text). |
| `maxRepairsPerTurn` | `number` | `2` | Max repairs per user turn (`-1` = unlimited). |

```json
{ "toolCallRepair": { "enabled": true, "maxRepairsPerTurn": 5 } }
```

### `userGate`

[User Gate](../src/extensions/user-gate) — Tool-call approvals: whether a tool call runs at all. Registers a `TOOL_CALL`
gate handler that allows the call, blocks it, or asks the human through the existing question-tool input seam (no second
prompt channel). The gate is **mode-relative**: `default` picks one verdict and `allow`/`ask`/`deny` are the other two
lists, so no list is ever redundant with the mode. Two built-in tiers sit under the user lists and **never deny** --
they only relax toward the mode's answer or escalate to a prompt. The full model (the matrix, the two tiers, the
rule-set files, the first-run migration): [access-control.md](access-control.md). **On by default, mode `default: "allow"`**:
everything runs except the built-in dangerous six (`rm`, `curl`, `wget`, `nc`, `sudo`, `dd`), which prompt. Set
`default: "ask"` to put everything else at the prompt while the built-in safe set just runs; set `"deny"` for an
allowlist-only run where the safe set still works and the six still prompt. Under `"ask"` and `"deny"` a blanket
tool-level allow is never consent to model-authored code, and only a matching PARAM rule admits it. Set
`enabled: false` to load nothing: the gate registers no hooks, so no prompts and no enforcement either -- not even the
built-in tiers. A disabled extension has no effects; the exec fence and `workspace.deny` are the enforcement planes.

It sits ABOVE the spawn boundary. **This is convenience triage over what the model is about to do, not an
enforcement boundary.** The bash analysis is best-effort by construction (see the bail list below): everything it cannot
read becomes a prompt, and a caller that wants to be misread can be. Nothing enforces below it -- the kernel sandbox that
once did is removed (`docs/postmortems/sysbox.md` explains why nothing mediates a running command). A gate that blocks
`rm` does not prevent the deletion, it moves it somewhere invisible: an agent that cannot `rm` reaches for
`git clean -f`, which matches no rule. That is the reason the built-in tiers escalate to a prompt instead of
hard-blocking, and the reason a hard veto is your word in `deny`, not the product's.

Rule grammar, for `allow`, `ask` and `deny` entries:

| Entry | Matches |
|-------|---------|
| `bash` | every call to that tool; `*` works in the tool part (`mcp__*`) |
| `bash.cmd=git` | a bash segment whose command basename is `git` -- and (shell-family aliasing, see below) the program of any shell-descriptor call, e.g. `exec {command:"git"}` |
| `edit.paths=src` | a file-tool path argument (any of `path`, `paths`, `file_path`, `filePath`, `dir`, `directory`), matched in the `workspace.deny` dialect -- component sequence at any depth, `*`/`?` inside one component -- against BOTH the absolute and the workspace-relative path |
| `bash.path=/etc/passwd` | a path-shaped bash argument or redirection target (same dialect) |
| `bash.env=LD_PRELOAD=/tmp/e.so` | a `NAME=value` assignment in **command position**; the matched value is the whole `NAME=value` text, so `bash.env=LD_PRELOAD=*` covers every value of that variable |
| `fetch.url=https://docs.example.com/*` | any other named parameter, as a plain `*`/`?` glob over the whole value |

Malformed entries are a startup `ConfigError`, and while the config stays malformed **every** tool call is blocked -- a
rule that silently vanished from a deny list would be worse than a broken session.

Precedence, most explicit first: **user deny > user ask > user allow > built-in DANGEROUS > built-in SAFE > the mode**.
Within the user lists deny beats ask beats allow. A user deny blocks with no prompt and no mid-run override; a user ask
prompts; a user allow runs, and it is also the lever that lifts a built-in verdict -- user config always beats builtins,
so `allow: ["bash.cmd=rm"]` under `"deny"` means `rm` runs.

The mode picks the default verdict; the three lists are the other two:

| mode (`default`) | unmatched | user allow | user ask | user deny | built-in SAFE | built-in DANGEROUS |
|------------------|-----------|------------|----------|-----------|---------------|--------------------|
| `"allow"` | run | lifts builtins | prompts | blocks | inert | **ask** |
| `"ask"` | prompt | allows | redundant | blocks | **allow** | inert |
| `"deny"` | block, no prompt | allows | prompts | redundant | **allow** | **ask** |

The invariant is **builtins never deny**: they only relax toward the mode's answer or escalate to a prompt. Every mode
is usable with zero user config -- `"allow"` runs everything but the six, `"ask"` prompts on everything but the safe
set, `"deny"` runs the safe set and prompts on the six.

Two shapes the mode alone does not settle, because a built-in tier outranks the mode's answer:

| mode | unrecognized tool | bash analysis bailed |
|------|------------------|----------------------|
| `"allow"` | run | run -- unless the built-in DANGEROUS tier recognizes the carried argv0, which asks |
| `"ask"` | prompt | prompt -- unless the SAFE analyzer vouched for the whole line, which runs |
| `"deny"` | block | block -- same two built-in overrides |

(`"allow"` is blanket trust, deliberately: a newly connected MCP server inherits it. Veto what you do not want it to
have with a deny rule -- `"deny": ["mcp__*"]`, `["agent_browser"]`, `["codemode"]` -- rather than expecting the mode to
ask first. The withholds for unreadable calls belong to `"ask"` and `"deny"`.)

So with `"deny"` the config *is* the capability list, and the block text carries the exact `allow` line that would have
matched -- the transcript of a headless run is then self-diagnosing. The hazard to accept with it: the tool surface is not
frozen at startup. MCP servers connect after boot, `subagents` registers `delegate_task`, `model-switch` adds `model`, so
an allow list that was complete at t=0 goes stale mid-session, and under `"deny"` that is a dead call rather than a
question. Pin `extensions`/`mcpServers` alongside it if you want the list to stay honest.

Only the interactive CLI and the websocket front ends provide a prompt seam. On a one-shot run (`-p`) `"ask"` therefore
blocks everything -- the fail-closed rule working, not a missing prompt -- which is exactly the case `"deny"` exists for.

The prompt offers `allow once` / `allow for session` / `allow and save rule` (only when a rule is safe to persist, see below) / `deny` / `cancel turn` (`deny` is the default answer). Free text
is also accepted and reads as **deny with an instruction**: the call blocks and the human's words ride back to the model
("denied by user: ..."), the channel for "not this -- do that instead". `cancel turn` is the emergency brake: it raises
the same interrupt an Esc or a webui stop raises (the run is cancelled; the model never plans over a synthetic denial).
Prompts queue one-at-a-time **per session** -- an unattended hold in one session no longer stalls another session's
approvals. `askTimeoutSecs` bounds the human wait (0 holds forever); on expiry the call denies with
"approval window expired" and no grant is written. A hold that settles *without an answer* -- an RPC disconnect, a
worker whose answerer went away -- is recorded as "no human decision (interrupted/disconnected)", not as a human veto,
and drops the "Do not re-attempt it." line from the block text. A session allow is in-memory only -- keyed on the tool
plus every extracted value, so an allow for `git status` never covers `git push --force` -- and it prints the config
line that would make it permanent. It is now also **visible and undoable**: over the machine RPC,
`status.sessionGrants` lists the live memos per session (`{key, addedAt}`) and `revoke` drops one or all of them
(docs/machine-rpc.md). Precedence, honestly: `decide` runs *before* the memo, so a deny rule already binds and a
saved allow already covers -- revoking removes the *prompt suppression*, it never retroactively denies a call that
already ran. `allow and save rule` is the one answer that DOES write config: it appends the rule the prompt printed
(`to persist:`) into `userGate.allow` through the webui panel's own write chain (edit lock, compile-before-write,
verify, rollback) plus the live re-resolve/apply, so the saved rule decides the NEXT call without a restart, and the
verdict log prints the file it landed in. The offer is withheld unless the rule is safe to persist: never while a named
rule set or a profile list override decides (the inline `userGate.allow` it would append to is the list the resolution
REPLACES, so the saved rule would land where nothing reads it -- see [access-control.md](access-control.md)), never for
model-authored code (`codemode`, `agent_browser` `evaluate` -- what would persist is a wildcard over code), never a
bare tool- or `cmd`-level rule whose program is on the banned list (`sh`, `bash`, `zsh`, `python`, `python3`, `node`,
`bun`, `npm`, `sudo`, `env` -- the basename is not consent when its arguments pick the program), never for a compound
command line (any `;`, `&&`, `||`, `|`, `&`, or newline), and the candidate is dry-run against the current rules --
one that still lands behind a deny, or that the flag-value check keeps asking, is not offered. A failed save still
runs the already-approved call (as allow-once) and says so plainly. Fail-closed everywhere: no input
seam, a non-interactive session, a throwing/rejecting UI, a cancelled run, an expired window, or an empty answer all
block, carrying the reason and that config line so the model can tell the human what to add. Only the interactive CLI
and the websocket front ends provide that seam, so on a one-shot run (`-p`) every tool call that reaches the prompt
blocks -- that is the fail-closed rule working, not a missing prompt. Under the default `"allow"` mode that is the
built-in dangerous tier and your `ask`/`deny` lists and nothing else; under `"ask"` it is every uncovered call,
including the calls the layer cannot read. Every ask is also *evented* (the same question event the `question` tool emits, carrying the tool-call
id): a webui sees the approval card on first hold, and the session log journals it durably. Every verdict the gate
actively renders follows on an `approval` output event with the same tool-call id -- tool, targets, the rule
and layer that decided, `allow`/`deny`, and the answer scope (`once` / `session` / `persisted`) -- which the session
log fsyncs as an `approval` record joined to the ask.

The prompt itself shows the **whole call**: every argument on its own line with the value verbatim (multi-line strings
included, nested values as raw JSON), every extracted target in full, and the `env` assignments an otherwise clean argv0
would hide. The summarizing fold the transcript rows use has a budget, and a byte past that budget is exactly the byte
consent would be missing -- the two scripts that share a visible prefix must not share a question. The durable `approval`
row keeps its bounded echoes (six targets, 200 chars each): the row indexes the call, whose own rows carry its bytes. Silent auto-allows adopt no verdict and journal nothing; an
asked row with no verdict row means the process died mid-hold.

Bash command lines are segmented on `;`, `&&`, `||`, `|`, `&` and newlines (every segment must pass; `cd` retargets the
base for later segments and bails when it leaves the workspace roots). The analysis **bails -- which withholds the call
under `"ask"` (a prompt) and `"deny"` (a block), while the `"allow"` posture runs it** -- on
`$(...)`, backticks, `${...}`/`$VAR`, `(`/`)`, `{`/`}`, unquoted globs, here-documents/here-strings, `xargs`, `eval`,
`env`, command wrappers that hide the real program (`time`, `nohup`, `command`, `exec`, `sudo`, `doas`, `nice`, `setsid`,
`timeout`, `stdbuf`, `watch`, `parallel`), `find -exec`/`-execdir`/`-delete`, and inline-code interpreters (`sh -c`,
`bash -c`, `python -c`, `node -e`/`-p`/`--print`, `perl -e`/`-E`, `ruby -e`, `awk`) in every shape: bundled one-letter
flags (`bash -lc '...'`, `perl -le '...'`, `ruby -ne '...'`) and flags glued to their operand (`python -c'print(1)'`)
bail like the plain flag. A bailed line still faces the deny floor: analyzed segments and the bailing argv0 ride along,
and a line the tokenizer refuses outright (globs, expansions, groups, an unbalanced quote) SALVAGES each segment's
leading argv0 from the raw bytes -- quote-aware, heredoc bodies skipped (an `rm` line inside a `cat <<EOF` script is
data, not this call's program), always denyOnly (a salvaged name can never demand an allow or lift a withhold). That is
how a `bash.cmd=rm` deny vetoes `rm -rf *` instead of letting the `*` erase the floor, and how the built-in dangerous
tier still recognizes `sudo reboot` on a line it could not read; the floor stays basename-scoped --
words behind wrappers, flags, or redirections stay invisible. Flags and non-path words never demand an allow. A glued
`--flag=/path` hides an operand: its value splits at the first `=` and gets path treatment. An EXEC-shaped flag -- `-c`,
`--rcfile`, `-exec`, tar's `-x*`, bare or glued (`--rcfile=x`) -- is an exec shadow: under `"ask"`/`"deny"` an allow earned
by a bare tool- or `cmd`-level rule alone steps back to ask ("flag value cannot be verified"), because the basename says
nothing about the program that flag selects. A glued DATA flag (`ls --color=auto`, `git log --format=%h`) is NOT a shadow:
its value is data, and a check that fired on any `=` would hold half of all commands at the prompt. A bare filename
(a word with no `/`) is not an allow-demanded path -- `git checkout main` needs no rule for `main` -- but it IS matched,
resolved against the segment's directory, by `bash.path` deny rules: deny is the one verdict that must never miss a file
name.

The built-in SAFE tier is a **second, narrower analyzer with the opposite contract**: the triage above refuses what it
cannot read, while SAFE vouches for the whole line or disqualifies it. `ls` is safe; `ls > out`, `ls | tee out` and
`$(ls > out)` are not. Output redirection disqualifies at ANY depth (inside a subshell or command substitution too),
input redirection is fine, here-documents are not, and pipes, lists, subshells and substitutions compose -- safe exactly
when every operation inside is. Unknown is unsafe: an expansion, glob, tilde, brace group, command-position assignment,
control structure, a path-shaped command word (`/bin/ls`, `./ls`), or any name outside the set disqualifies the line.
find's executing, deleting and file-writing words (`-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint`,
`-fprint0`, `-fprintf`, `-fls`) disqualify on top of the name, and a line that runs nothing earns no claim. The set is
small on purpose -- 22 names in `src/utils/approvals/safe.ts`: a construct miss costs a prompt, but a vouched NAME is
vouched whole, so a name with an unaudited write path stays out (`tree` left the set for its `-o`). A SAFE verdict
outranks the mode's answer for a bailed call in `"ask"`/`"deny"`; it is inert in `"allow"`.

A `NAME=value` word in **command position** is the environment, not the program: bash runs the first word after the
assignments with those variables set, and the analysis agrees. It consumes the assignments (they never demand an allow, so
`CI=true make` needs no rule), names the program behind them, and keeps each assignment as an `env` target for rules. This
is what the shipped floor depends on: without it `FOO=x rm -rf /` has `FOO=x` as its command basename and `bash.cmd=rm`
watches it walk past. Values are split the way their variables split (whitespace for `LD_PRELOAD`, `:` for `PATH`) so each
path-shaped piece reaches `bash.path` denies. Which variables count that way is a list you own: `execEnvVars`. Its shipped
base -- `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `PATH`, `BASH_ENV`, `ENV`,
`PROMPT_COMMAND`, `NODE_OPTIONS`, `PYTHONPATH`, `PERL5OPT`, `RUBYOPT`, `GIT_SSH_COMMAND`, `GIT_CONFIG_GLOBAL`,
`GIT_EXEC_PATH` -- is the schema default, not a hardcoded suspicion: a project whose `GIT_SSH_COMMAND` wrapper is routine
drops that name and stops paying a prompt for it, and a project whose in-house runtime selects code (`APP_JIT_HOOK`) adds
its own and gets held like the rest. The field REPLACES the base (the `deny` dialect), so trusting one shipped name means
restating the ones you still want held; `[]` turns the demotion off entirely. A name on the list is an exec shadow: under
`"ask"`/`"deny"`, an allow earned by a bare tool- or `cmd`-level rule alone steps back to ask ("flag value cannot be
verified"); under `"allow"` the posture runs it, so veto the variable itself (`"deny": ["bash.env=LD_PRELOAD=*"]`). A rule
naming the value lifts it (`bash.env=NODE_OPTIONS=--require ./preload.js`), as does `bash.env=NODE_OPTIONS=*` if you mean
every value. Dropping a name never hides anything from `deny`: the assignment stays an `env` target and its path-shaped
value pieces still reach `bash.path`. A quoted NAME is not an assignment to bash (`'LD_PRELOAD'=x` is a command literally
named `LD_PRELOAD=x`), and since one word of quoting cannot be resolved here, that bails; a quoted VALUE is an assignment,
as in bash.

**Shell-family aliasing -- one rule space for every shell door.** A tool with a
`shellCall` descriptor (built-in `bash`, or any tool declared via `shellTools`
or registry metadata) is a SHELL call, and its targets speak bash's vocabulary
(`cmd`, `path`, `arg`, `env`). A PARAM rule whose tool part matches the `bash`
anchor therefore decides EVERY shell call, not just `bash`: a
`bash.cmd=rm` deny vetoes a direct-spawn `exec {command:"rm"}`, and `allow:
["bash.cmd=git"]` admits it -- a second door onto the same programs cannot
escape the rules that cover the first, and no overlay pattern can make a
sibling self-scoping. The aliasing is deliberately **asymmetric**:
one-directional (a rule naming another shell tool like `exec` or `mcp__*` is
exact-glob and never leaks onto `bash` or a sibling); vocabulary-bounded (`paths`,
`url`, `query`, `script`, `statement` keep exact-tool meaning -- naming the bash
anchor is not consent for model-authored code, so `bash.script=*` matches
nothing); and tool-level rules never alias (naming a tool means that tool, so
`allow: ["bash"]` never admits a sibling). An argv-shaped call is triaged
without a tokenizer -- `command`/`args`/`env` are read directly and NEVER joined
back into shell text -- so a data value containing `;` or `&&` stays one
argument and is never misread as a compound; its `env` object yields
`bash`-vocabulary `env` targets. The bash BAIL DOCTRINE rides element-wise --
always-bail prefixes (`env`, `xargs`), program-as-argument interpreters (`awk`),
inline-code flags (`sh -lc`, `node -e`, glued `-c'...'`), find's executing words
-- so a cmd-level allow is never consent to inline code at either door. An
argv `env` object yields `env` targets that carry the SAME exec-flag shadow a
shell `LD_PRELOAD=` assignment earns, so an UNGATED argv door (an overlay MCP
runner -- nothing gates an external server's spawn) steps a tool-/cmd-level
allow back to one ask. The exception is a door whose descriptor declares
`envSpawnGated` -- the codemode `exec` tool refuses env names outside
`execModelEnv.allow` at spawn itself, so no prompt is spent on a value that
never spawns.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Gate on. Set `false` to load nothing: no prompts, no deny enforcement, no hooks. Boot-owned: toggling it is restart-required. |
| `default` | `string` | `"allow"` | The mode: it picks one default verdict, and `allow`/`ask`/`deny` are the other two lists (the matrix above). `"allow"` runs everything except the built-in dangerous six, which prompt; `"ask"` prompts on everything the built-in safe set does not cover, including anything unreadable; `"deny"` blocks without prompting (allowlist-only; also blocks unrecognized tools and unanalyzable bash) while the safe set runs and the six prompt. |
| `tools` | `object` | `{ "cron": ["action"] }` | Extra tool patterns and which of their params are approval targets, e.g. `{ "mcp__db__query": ["statement"] }`. Naming a tool also marks it recognized, so it follows `default` instead of always asking. The shipped entry names cron's `action` param so the shipped `ask` rules can address one VERB. This is an OBJECT and the config merge is per-key (`deepMerge`): restating OTHER keys keeps the shipped cron entry; only restating the `cron` key itself (e.g. `{ "cron": [] }`) replaces it. |
| `shellTools` | `object` | `{}` | Mark a tool pattern as a SHELL call for tools whose registry you do not own (argv-shaped MCP runners and the like), e.g. `{ "mcp__powershell__*": { "shape": "argv", "commandParam": "command", "argsParam": "arguments" } }`. Tools with a registry `shellCall` descriptor (`bash`: text; the codemode `exec` tool: argv) need no entry -- this overlay is only for registry-less tools, and it outranks metadata. `shape: "text"` reads `commandParam` as a shell command line through the bash triage; `"argv"` reads `commandParam` as a program name + `argsParam` as a string array + a plain-object env read from `envParam` (default `env`; name the real key if the runner spells it otherwise, or its env values stay invisible to approvals), triaged WITHOUT a tokenizer and never rejoined into shell text (an argument containing `;` is one argument, never a compound); the bash bail doctrine still rides element-wise (inline-code flags bail). A shell call shares bash's target vocabulary, so bash-anchored rules decide it (see below). First matching pattern wins. `envSpawnGated: true` (argv only) marks a door that refuses env names outside its own allowlist at spawn (the codemode `exec` tool); its env values skip the `execEnvVars` shadow -- leave it out for MCP runners, which nothing else gates. A malformed entry is a startup `ConfigError`, never a silently ignored overlay. |
| `execEnvVars` | `string[]` | `["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "PATH", "BASH_ENV", "ENV", "PROMPT_COMMAND", "NODE_OPTIONS", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "GIT_SSH_COMMAND", "GIT_CONFIG_GLOBAL", "GIT_EXEC_PATH"]` | The env variable NAMES whose command-position assignment is an exec shadow (see above): the value selects code or a trust path, so a tool-/`cmd`-level allow steps back to one ask. Exact names, case-sensitive. **Replacing the list replaces the base** -- adding one of your own means restating the shipped names you still want, and `[]` switches the demotion off. UNGATED argv doors consult this set too (`env: { LD_PRELOAD: ... }` on an MCP runner demotes just like the shell assignment); only a door declaring `envSpawnGated` -- the codemode `exec` tool, whose env is refused at spawn unless named by `execModelEnv.allow` -- skips it, and there a name that appears on BOTH lists behaves oppositely on the two doors: bash holds it at the prompt, the gated spawn accepts it. A spelling that could never be an assignment is a startup `ConfigError`. |
| `askTimeoutSecs` | `number` | `0` | How long an approval prompt holds for a human before it expires into a deny ("approval window expired (no human answer within Ns)"; never an allow, never a grant). `0` holds forever. Precedence vs `websocket.questionStrategy`/`questionTimeoutSecs`: the gate timer applies on **every** surface and the two race -- whichever fires first settles the hold, and both settle toward deny (`questionStrategy: "default"` resolves the question with its default, which for an approval is `deny`; `"cancel"` additionally interrupts the session). The timer is live-configurable under the `userGate` root. |
| `allow` | `string[]` | `[]` | Rules that run without a prompt. Never redundant with the mode: in `"allow"` mode an allow rule's whole job is lifting a built-in verdict (`"bash.cmd=rm"` here means `rm` runs with no prompt), and in `"ask"`/`"deny"` it outranks both built-ins. A selected rule set or a profile override REPLACES this list. |
| `ask` | `string[]` | `["cron.action=schedule", "cron.action=delete", "cron.action=rename"]` | Rules that escalate a call to a prompt regardless of mode. ask beats allow; deny beats ask. Redundant with the mode default in `"ask"` mode -- it exists so a rule-set file carries the same three lists in every mode. The shipped entries are cron's schedule, delete and rename verbs (see [cron](#cron)): a durable, self-firing prompt -- or the loss of one -- is what a human should see before it persists. Restating this list, or selecting a rule set, drops them. |
| `deny` | `string[]` | `[]` | Rules that block without prompting and cannot be overridden mid-run; deny beats ask beats allow. **Empty by default**: the classic destructive/exfiltrating six (`rm`, `curl`, `wget`, `nc`, `sudo`, `dd`) are a built-in tier that PROMPTS, never blocks, so the empty list IS the shipped posture. Write your own entries when you want a hard veto. A selected rule set or a profile override REPLACES this list. |
| `accessRules` | `string` | `null` (`null` = no selection) | Name (a stem; `.json` is appended) of a rule-set file in `<configDir>/access/` holding `{ mode, allow[], ask[], deny[] }`. A cleanly loaded set supplies the mode and all three lists wholesale, REPLACING the inline ones (a boot warning names them); a selection that cannot be honored (missing, broken, or unreadable file) refuses the set and runs the most restrictive fallback -- mode `"deny"` over your inline lists, safe set still running, six still prompting -- with every finding logged. Strict JSON: comments, trailing commas, unknown fields and duplicate keys are refused, never guessed. The active profile's [`accessRules`](#profile-object) field wins over this key. |

Keys of the two pattern maps (`tools`, `shellTools`) are TOOL NAME patterns, not config keys, and they survive config
key normalization verbatim: `mcp__db__query` stays `mcp__db__query` (the same rule that keeps `env` variable names and
`modelPricing` model ids intact). The block's own members still normalize -- `shell_tools` reads as `shellTools`, and a
`command_param` spelling inside an entry reads as `commandParam`.

**The first run migrates an old shape.** A config carrying a `userGate` block with NO `deny` member was relying on the
pre-redesign schema default, where an absent `deny` silently meant the six hard-blocking. The first run that reads such
a file writes those six into `userGate.deny` explicitly, so the verdicts an old config had are the verdicts it keeps,
and the written key is its own idempotence marker (every later run is a byte no-op). The boot notice names the file and
the opt-out. An explicit `deny` -- including `deny: []` -- is the user's word and is never touched, but the upgrade
changes its meaning under you: an old `deny: []` meant "restore broad trust, the six run", and it now
means "no veto list", so the six PROMPT (the mode rows above are the other silent delta). Configs inside the package checkout (the bundled examples) are never rewritten.

The default mode is the second shape below: broad trust, the built-in six prompting.

Interactive -- prompt on everything the safe set does not cover, name the commands you trust to run without a prompt
(`default: "ask"`):

```json
{
  "userGate": {
    "enabled": true,
    "default": "ask",
    "allow": ["bash.cmd=git", "bash.cmd=gh", "read", "edit.paths=src", "fetch.url=https://docs.example.com/*"]
  }
}
```

The default -- broad trust, with the built-in dangerous tier prompting and your own vetoes on top (`default: "allow"`).
The built-in six are NOT in this list (they prompt); name what you want hard-blocked instead, and `agent_browser`/
`codemode` by naming them (`"deny": ["codemode"]`) rather than by waiting for a prompt:

```json
{
  "userGate": {
    "enabled": true,
    "default": "allow",
    "deny": ["bash.cmd=mkfs", "edit.paths=.env", "mcp__*"]
  }
}
```

Allowlist-only, for a run nobody is watching (CI, `-p`): everything the list omits blocks with the line to add in its own
failure text. The built-in safe set still runs unprompted and the six still prompt -- "exactly one command" means
exactly one command the ALLOW list admits.

```json
{
  "userGate": {
    "enabled": true,
    "default": "deny",
    "allow": ["bash.cmd=git", "bash.cmd=bun", "read", "grep", "edit.paths=src", "edit.paths=docs"]
  }
}
```

Named rule sets, for a posture you keep in its own file and select by name -- `<configDir>/access/strict.json`:

```json
{ "mode": "deny", "allow": ["bash.cmd=git", "read", "grep"], "ask": [], "deny": [] }
```

```json
{ "userGate": { "accessRules": "strict" } }
```

The file holds the mode and all three lists; the selection replaces the inline ones wholesale. A profile can pick a
different set (`"accessRules": "team"` in its config entry or `.profile.md` front matter, and it wins over this key) or
override one list on top of either (`accessAllow`, `accessAsk`, `accessDeny`), each override REPLACING the effective
list rather than appending to it. File format, validation refusals, the failure posture and the merge semantics:
[access-control.md](access-control.md).

### `skills`

[Skills](../src/extensions/skills) — Skills loading, activation, and system prompt integration.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `preloadSkills` | `array` | `[]` | List of skill names to preload. |
| `path` | `string` | `<configDir>/skills` | Directory path where skills are stored. Also accepts top-level `skillsPath` for backward compatibility. |

CLI flags: `--preload-skills` (comma-separated skill names), `--skills-path`.

```json
{ "skills": { "preloadSkills": ["my-skill", "another-skill"] } }
```

### `prompts`

[Prompts](../src/extensions/prompts) — Prompt template loading and execution.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `path` | `string` | `<configDir>/prompts` | Directory path for prompt templates. |
| `displayPrompt` | `boolean` | `true` | Show rendered prompt in chat before LLM processing. |

CLI flag: `--prompts-path`.

```json
{ "prompts": { "path": "./my-prompts", "displayPrompt": false } }
```

### `subagents`

[Subagents](../src/extensions/subagents) — Task delegation tools (manager-only).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |

### `uiInteractiveCli`

[Interactive CLI](../src/extensions/ui-interactive-cli) — Interactive session with readline.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `shellMode` | `boolean` | `false` | When enabled, lines starting with a recognized system command are executed directly instead of sent to the agent. |
| `pasteMarkerMinChars` | `number` | `400` | Minimum length (characters) for a single-line pasted text to be shown as a `[Paste #N]` marker; shorter single-line pastes (with any surrounding newlines trimmed) are inserted into the line as-is. Set to `0` to always use the marker. |
| `newLineKeys` | `array` | `["alt-enter", "ctrl-j"]` | Key chords that insert a newline instead of submitting on the split-renderer editor (plain Enter always submits; the legacy readline path keeps Ctrl-J as submit). Spellings: `alt-enter`, `ctrl-j`, `ctrl-enter`, `alt-ctrl-enter`. `[]` disables newline keys. |
| `renderer` | `string` | `"split"` | Output renderer for the interactive session. `split` (default) = managed bottom-region renderer: permanent output commits as clean rows into native scrollback, the prompt lives in a managed frame, diagnostics write through an arbiter. `split` only takes effect when **both** stdin and stdout are TTYs and `TERM` is not the `dumb` convention string (a dumb terminal cannot host the cursor-addressed frame; the session then runs the legacy path) -- piped/redirected/CI output always uses the legacy path regardless of this knob. `legacy` is the kill-switch: direct stdout/stderr writes, byte-identical to the pre-renderer behavior. |
| `markdown` | `boolean` | `true` | Highlight markdown in streamed assistant prose on the split renderer: ATX headings, `**strong**`, inline code, list/blockquote markers, and fenced blocks (``` runs a language tokenizer when the info string resolves -- `sh`/`bash`/`zsh` -> shell, `yml`/`yaml` -> yaml, `jsonc` -> json, `htm` -> html, and `json`/`css`/`html` by name; the terminal paints shell classes, other langs ride plain). Completed lines paint once at the newline; the in-flight row re-paints on every frame repaint, so unclosed spans restyle as they close. Set `false` for the flat `final_response` wash. Ignored on the legacy renderer (byte-identity) and whenever colors are disabled (`NO_COLOR`, `TERM=dumb`, `--no-colors`). |
| `terminalTitle` | `boolean` | `true` | Write the xterm window title on the run-state edges the webui run-state chip reads: `Working` on a turn start, `Stuck: tool name or call id` on a blocked/timed-out call, `Done`/`Error` at the turn's end, and the plain title when idle (done/error ride ~2.5s, then clear). The escape goes out on stdout as OSC 0 and OSC 2 in one chunk, is re-asserted on every committed transcript row (a prompt redraw cannot leave it stale for long), and is cleared on teardown, so a dead session leaves no stale title. Set `false` to never write a title escape. |
| `terminalTitleDiagnose` | `boolean` | `false` | Print one startup line when `TMUX` is set and tmux's `set-titles` is off -- the case where the window title never reaches the terminal at all. Diagnostic only; off by default. |

CLI flags: `--shell-mode`, `--no-markdown`.

### `webSearch`

[Web Search](../src/extensions/web-search) — Internet search via DuckDuckGo, Brave, Tavily, or SearXNG.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `provider` | `string` | `"duckduckgo"` | Search provider: `duckduckgo`, `brave`, `tavily`, `searxng`. |
| `maxResults` | `number` | `5` | Max search results (1–10). |
| `timeout` | `number` | `15` | Request timeout in seconds. |
| `braveApiKey` | `string` | `""` | Brave API key (required when `provider=brave`). Also from env `BRAVE_API_KEY`. |
| `tavilyApiKey` | `string` | `""` | Tavily API key (required when `provider=tavily`). Also from env `TAVILY_API_KEY`. |
| `searxngInstanceUrl` | `string` | `""` | SearXNG instance URL (required when `provider=searxng`). Also from env `SEARXNG_INSTANCE_URL`. |

When DuckDuckGo serves a CAPTCHA challenge (rate limiting), the tile solve page is mounted on the **webui server's** existing port at `/solve/<nonce>` (via the `ddgSolveRoutes` service) -- no extra port or firewall rule. Without a running webui server the model relays the challenge as text and accepts picks through the `web_search` `tiles` argument.

```json
{
  "webSearch": {
    "provider": "brave",
    "braveApiKey": "your-brave-key",
    "maxResults": 10
  }
}
```

### `websocket`

[WebSocket](../src/extensions/websocket) — WebSocket-based server for agent session management.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `sessionTimeoutMin` | `number` | `30` | Idle session cleanup timeout (minutes). |
| `questionTimeoutSecs` | `number` | `300` | Default question timeout (seconds). Applies to interactive sessions only -- task-worker questions never arm a timer (see `questionStrategy`). |
| `questionStrategy` | `string` | `"wait"` | What happens when a question is unanswered. `wait` = hold until a client answers (no timeout); `default` = after `questionTimeoutSecs`, resolve with each question's default; `cancel` = after `questionTimeoutSecs`, interrupt the session. Both can be overridden per session at `createSession`. Task workers (subagents) are exempt: their questions always run `wait` -- no worker-facing timer -- and an inherited `default`/`cancel` is coerced to `wait` with a warn line. A cancelled manager releases its workers' held questions immediately as unanswered ("answerer gone, proceed"); the answer path is the delegating manager's `task_followup`. Approval prompts additionally race the gate's own `userGate.askTimeoutSecs` timer when set -- whichever fires first settles the hold, and both settle toward deny (see `userGate`). |

```json
{ "websocket": { "sessionTimeoutMin": 60 } }
```

### `webui`

[WebUI](../src/extensions/webui) — Web UI for agent interaction (login, chat, session management).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable/disable the extension. |
| `port` | `number` | `3000` | WebUI server port. |
| `host` | `string` | `"127.0.0.1"` | WebUI server host. Loopback by default; set `0.0.0.0` explicitly to expose beyond localhost. |
| `apiKey` | `string` | `null` | API key for login authentication (also from env `HOTDOG_WEBUI_API_KEY`). |
| `sessionTokenTtlMin` | `number` | `1440` | Session token TTL in minutes (default: 24 hours). |
| `streamBatchMs` | `number` | `200` | Stream-batch window (ms) for the session websocket. First streaming frame of a burst ships immediately; later `streamingChunk`/`streamingReasoningChunk` frames within the window concatenate and in-flight tool-call partials collapse latest-wins per call slot; ANY other frame flushes the batch before itself. `0` = off (today's one-frame-per-event wire, byte-identical). Read per frame: a panel edit applies to the next frame, no restart. |
| `trustedProxy` | `string` | `""` (off) | IP or CIDR of the reverse proxy allowed to speak for clients, e.g. `"203.0.113.10"` or `"10.0.0.0/8"`. See below. |

```json
{ "webui": { "port": 8080, "apiKey": "your-key", "streamBatchMs": 50 } }
```

**`streamBatchMs` and the streaming wire.** A provider streams one `streamingChunk` per token-ish delta, and the tool-call preview re-sends its CUMULATIVE partial on every argument delta (a client-side accumulator would need a reset doctrine a dropped frame would corrupt -- see `s2cStreamingToolCall`). Each of those frames is one websocket message paying ~70 bytes of JSON envelope: a 500-token answer measured 500 frames / 38 KB, of which the content is 3.5 KB. With the default 200 ms window the same burst ships 2 frames / ~4 KB (89% fewer bytes; a tool-call args stream 90%). The semantics are content-preserving: the FIRST frame of a burst never waits (zero added first-token latency), text and reasoning chunks CONCATENATE into one frame per kind (byte-equal to the unbatched stream), and tool-call partials collapse LATEST-WINS per call index (the partial is cumulative; every older frame is dead weight the client has already replaced). Worst-case added latency for a mid-stream frame is ONE window; flush points ship the buffer before anything else can: any non-streaming frame for the same session (assistant response, tool start/result, system message, question, stream reset, footer/state frame), window expiry, session switch/detach, and socket close. The `session_state` broadcast, the resume re-presented `question`, and the `question_answered` echo/dismiss fan RAW over every connection (bypassing each watcher's coalescer), so `ChannelHub.broadcast` drains the frame's-session watcher buffers before fanning (and `broadcastScoped` drains the scoped session's): with several tabs on one session, none can overtake another tab's still-buffered trailing chunk (that chunk would render as a stray post-commit row). Frames without a `sessionId` (sidebar lists) drain nothing -- coalescing survives sidebar traffic. The knob is read per frame from the live config (the question-`getPolicy` doctrine), so the panel edit lands on the next frame with no restart; `0` disables the coalescer and restores the pre-batching wire byte-for-byte. `bun scripts/measure-stream-batching.ts` prints the before/after table (frames and wire bytes per scenario, no network, deterministic).

**`trustedProxy` and the login throttle.** The login rate limiter keys on the client's address; after repeated failures that key is locked on a doubling ladder toward an up-to-24-hour lockout. The key starts from the direct socket peer, and this needs a caveat about the runtime: bun 1.4.2 (the Rust rewrite) exposes **no peer address on serve requests** -- `req.ip` is never populated and `proxy: true` is a silent no-op; `server.requestIP()` is the only peer primitive. The webui therefore reads the socket address via `server.requestIP()` at the `/login` boundary and attaches it as `req.ip` (a login-route shim, not server-wide forwarded-header trust). With that real peer in hand and `trustedProxy` empty (the default), `x-forwarded-for` is never believed -- the socket peer wins, so the header can no longer choose the bucket. Consequence: behind a reverse proxy every user shares the proxy's one bucket, so a single probing client can lock all real users out (blocked attempts count and slide the ladder); when an `x-forwarded-for` arrives without the knob set, a one-time warning is logged. When `trustedProxy` is set, `x-forwarded-for` is consulted only if the direct socket peer matches it; the client is then resolved by scanning the header right-to-left and taking the first entry outside the trusted range (all-trusted headers resolve to the leftmost entry). If the peer does **not** match, the header is ignored and the peer itself is the key -- misconfiguring in the "peer not trusted" direction fails safe: no spoof-driven bypass, just a coarser shared bucket. A malformed value is a startup error, not a silent disable. The proxy may sit on the same host (`trustedProxy: "127.0.0.1"`) or on a dedicated box (`"10.0.0.0/8"`); either way it must be the only way to reach the port and must set `X-Forwarded-For` itself (nginx: `proxy_set_header X-Forwarded-For $remote_addr`, **replacing** any client-supplied header). Setting the knob logs a startup INFO line restating the arrangement.

WebSocket upgrades at `/ws` are restricted to same-origin handshakes: the request's `Origin` (always sent by browsers) and `Host` must name the bound host -- a loopback name (all of `127.0.0.0/8`, `::1`, `localhost` and `*.localhost`, matching how browsers resolve "this machine") on a loopback bind, the bound name on a named bind, same-host on a wildcard (`0.0.0.0`) bind. Foreign, missing, or unparseable origins are refused with a 403 before the socket opens. Non-browser WS clients must therefore send an `Origin` header matching the server. Bun 1.4.2 consumes no forwarded headers for routing (`X-Forwarded-Host` has no effect on `req.url`/`Host`, even with the no-op `proxy: true` set), so the gate judges the literal `Host` header: whatever your reverse proxy forwards is what must name the bound host. Should a future Bun gain forwarded-header handling, a proxy that sends `X-Forwarded-Host` would move the gate's view along with it.

**Frontend build, route table, and security headers.** The webui frontend is a real `Bun.build()` pass over `ui/` (not Bun's HTML-import dev server, which could not attach custom response headers -- [oven-sh/bun#16873](https://github.com/oven-sh/bun/issues/16873)). One build runs at server start (fail-closed: a broken checkout fails the boot); every `GET /` rebuilds on source staleness so a webui edit stays live, and a failed rebuild keeps serving the last-good bundle. The route table: `/` (the built page, `no-cache`), `/assets/*` (content-hashed JS/CSS chunks + contributed assets, `immutable`), `/syntax/<slug>.js` (lazy tokenizer chunks, fixed manifest + shared-module allowlist, `max-age=30`), plus the unchanged `/export`, `/download`, `/upload`, `/verify`, `/login`, `/ws`, and the web-search service's `/solve`/`/tiles` mounts. Every page/asset/chunk response carries `X-Content-Type-Options: nosniff`, a `Content-Security-Policy` (`default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'`), and `Referrer-Policy: no-referrer`; the JSON/download/upload routes and the 404 catch-all carry `nosniff` alone. The one named CSP exception is `style-src 'unsafe-inline'`: the jsx runtime serializes `style` objects to inline style attributes (editor line offsets, selection positions), and `'self'` alone blocks them; the app uses no `<style>` elements. The pre-paint theme script moved out of the HTML into `ui/theme-bootstrap.js` so the page runs with zero inline scripts under `script-src 'self'`. Extensions hook the build via `HOOKS.WEBUI_BUILD` (`"webui:build"`, fired at every build): a mutable payload lets them add bundle entrypoints and contributed static assets; a contribution whose file is missing is dropped at collection with a warn log (fail closed for that contribution), and a contribution that breaks the build keeps the last-good bundle. Full detail -- the route table, the per-directive CSP verification, and the seam's what-can/what-cannot-contribute boundary -- is in [`src/extensions/webui/README.md`](../src/extensions/webui/README.md).

### Enabled-only extensions

These extensions declare no config key of their own, so the [uniform `enabled` switch](#the-uniform-enabled-switch) is their entire surface: `{ "<key>": { "enabled": <boolean, default true> } }`. Not an exhaustive list -- every extension carries that switch, the others just declare their own knobs alongside it.:

| Config key | Extension | Provides |
|------------|-----------|----------|
| `sessionLog` | `session-log` | JSONL session logging |
| `stringLength` | `string-length` | `string_length` tool |
| `uiInfoCli` | `ui-info-cli` | `info`, `show-prompt`, `profiles` subcommands |
| `uiOneShot` | `ui-one-shot` | One-shot prompt mode (`-p` / `prompt`) |
| `uiRpc` | `ui-rpc` | `rpc` subcommand (machine interface) |
| `uiSessionReviewCli` | `ui-session-review-cli` | `sessions` subcommand + `review` tool |

```json
{ "sessionLog": { "enabled": false } }
```

---

## Environment Variables

| Variable | Related Config | Description |
|----------|---------------|-------------|
| `HOTDOG_API_KEY` | `apiKey` | API key for the AI provider. |
| `AI_API_KEY` | `apiKey` | API key for the AI provider (alternate name). |
| `HOTDOG_AI_URL` | `aiUrl` | AI provider URL. |
| `AI_URL` | `aiUrl` | AI provider URL (alternate name). |
| `HOTDOG_MODEL` / `AI_MODEL` | `defaultModel` | Default model name. |
| `HOTDOG_CONFIG_DIR` | Config directory | Override the config directory path. |
| `HOTDOG_LOG` | `noLog` | Set to `false` to disable logging (inverted). |
| `HOTDOG_NO_LOG` | `noLog` | Set to `true` to disable logging. |
| `HOTDOG_HOOK_TRACE` | `hookTrace` | Set to `true` to enable hook tracing. |
| `HOTDOG_LOG_LEVEL` | `logLevel` | Log level (`debug`, `info`, `warn`, `error`); beats the `logLevel` config key. `debug` required for `hookTrace`. |
| `HOTDOG_LOG_TARGET` | `logTarget` | Log target (`stderr`, `stdout`, `none`); beats the `logTarget` config key. |
| `HOTDOG_DATA_DIR` | Data directory | Override the top-level runtime data dir (default `~/.cache/hotdog`). Holds `sessions/`, `workflows/`, `task-lanes/`, `cron/`. Env-only: schema computes resolve during config loading. |
| `HOTDOG_SESSIONS_DIR` | Session logs | Override the directory where JSONL session logs are stored. Wins over the `HOTDOG_DATA_DIR`-derived `<data>/sessions`. |
| `BRAVE_API_KEY` | `webSearch.braveApiKey` | Brave Search API key. |
| `TAVILY_API_KEY` | `webSearch.tavilyApiKey` | Tavily API key. |
| `SEARXNG_INSTANCE_URL` | `webSearch.searxngInstanceUrl` | SearXNG instance URL. |
| `HOTDOG_WEBUI_API_KEY` | `webui.apiKey` | WebUI API key for login authentication. |
| `HOTDOG_STT_URL` | `sttUrl` | OpenAI-compatible audio transcriptions endpoint (enables speech-to-text). |
| `HOTDOG_STT_MODEL` | `sttModel` | Model name sent to the STT endpoint. |
| `HOTDOG_EXTENSIONS_DIR` | `extensionPaths` | Override the tree installable `extensionPaths` specifiers land in (default `~/.hotdog/extensions`). Env-only: it resolves during config loading. |
| `HOTDOG_FETCH_ALLOW_PRIVATE_HOSTS` | `fetchTool.allowPrivateHosts` | Truthy/falsy cast (`1`/`0`/`true`/`false`/`on`/`off`) overriding the config file for a single process. |
| `HOTDOG_CRON_DISABLE` | `cron` | Runtime kill switch for the cron scheduler: any truthy value stops firing without a restart; `false`/`off`/`0`/empty resume. Read every tick. |

---

## Example Configurations

### Minimal Configuration

```json
{
  "default_model": "provider1/mystic-navel",
  "toolfmt": " 🔧 {} {}",
  "hide_tools": true,
  "show_token_use": true,
  "chat_timeout_secs": 1200,
  "extension_autoload": true,
  "providers": [
    {
      "name": "provider1",
      "url": "http://provider1.localnetwork:9292",
      "models": [
        { "name": "mystic-navel", "context-limit": 262144 },
        { "name": "hopus-popus", "context-limit": 262144 }
      ]
    }
  ]
}
```

### Full-Featured Configuration

```json
{
  "defaultModel": "ai365/dsv4",
  "defaultProvider": "ai365",
  "toolCallDisplayFormat": " 🔧 {} {}",
  "hideTools": true,
  "showTokenUse": true,
  "skillsPath": "/skills",
  "chatTimeoutSecs": 900,
  "profile": "default",
  "extensionPaths": ["@extensions"],
  "extensionAutoload": true,
  "agentsMd": { "enabled": true, "autoload": false },
  "coreTools": {
    "readToolLimit": 500,
    "findMaxResults": 200,
    "grepMaxResults": 100
  },
  "compaction": {
    "strategy": "token-aware",
    "reserveTokens": 8000
  },
  "webSearch": {
    "provider": "duckduckgo",
    "maxResults": 5
  },
  "mcpServers": [
    {
      "enabled": true,
      "name": "bun-docs-mcp",
      "url": "https://bun.com/docs/mcp"
    }
  ],
  "profiles": {
    "default": {
      "blacklistTools": ["explore"]
    },
    "explorer": {
      "model": "ai365/lfm2.5-8b-a1b",
      "blacklistTools": ["overwrite", "append", "model", "explore"]
    },
    "fixer": {
      "model": "ai365/qwen3.6-27b"
    }
  },
  "providers": [
    {
      "name": "ai365",
      "url": "http://ai365.home:9292",
      "models": [
        {
          "name": "dsv4",
          "context-limit": 350000,
          "tags": ["general", "huge", "coder"],
          "reasoning_effort": "max"
        },
        {
          "name": "qwen3.5-4b",
          "context-limit": 262144,
          "tags": ["general", "fast", "instruct"]
        }
      ]
    }
  ]
}
```

