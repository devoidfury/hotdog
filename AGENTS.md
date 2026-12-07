# hotdog, an AI agent harness

## Quick CLI Reference

- Run one-shot: `bun bin/hotdog -p "hello"` or `bun bin/hotdog prompt "hello"`
- Interactive: `bun bin/hotdog` (starts readline session)
- Subcommands:
  - `bun bin/hotdog --help` — view additional subcommands and available arguments
  - `bun bin/hotdog info` — system info and diagnostics
  - `bun bin/hotdog show-prompt` — render system prompt to stdout
  - `bun bin/hotdog profiles` — list all available profiles
  - `bun bin/hotdog rescue` — diagnose config files (paths, resolution chain, JSON syntax, unknown keys); `rescue fix` repairs comments/trailing commas; `rescue --json` prints a machine envelope (stdout carries only JSON; diagnostics go to stderr in `--json` mode everywhere)
  - `bun bin/hotdog extension validate <dir>` — diagnose one extension directory or a bundle root: strict-JSON manifest findings with line/column, field types, sdk-range verdict, entry point, config defaults, service contracts, dry-load through the real loader; names unanchored SDK imports with the bun link fix; `--json` envelope; runs above the config layer (works with a broken defaults.json)
  - `bun bin/hotdog extension install <spec>... | update [name]... | list` — third-party bundle distribution: extensionPaths entries may be npm/git/file specifiers, installed with `bun add --ignore-scripts` into ~/.hotdog/extensions (HOTDOG_EXTENSIONS_DIR), pinned (floating requests resolved once and pinned loudly), loaded offline once installed; the tree anchors @read-receipt/hotdog to the running checkout; `--json` envelopes (docs/agents/extensions.md)
  - `bun bin/hotdog prompt "text"` — one-shot mode
  - `bun bin/hotdog rpc` — machine interface: JSONL commands/events over stdin/stdout (docs/machine-rpc.md)
- Run Tests: `bun run test` (expected runtime < 10 seconds)
  - with Coverage report: `bun run coverage`
  - NOTE: uses `--only-failures`, which runs all tests, prints failures, and suppresses green test output.

## Evals

`evals/` is a standalone (model x harness) eval runner -- real generation endpoints, never part of `bun test`. See `evals/README.md`. Unit tests for its libs live in `tests/evals/` and are endpoint-free.

## Rules & Guidelines

- The project uses Bun runtime. Instead of node, always use bun.
- Do not add dependencies.
- Do not add speculative config/feature flags "just in case".
- Never use mock.module in tests; footgun.
- Tracked source stays plain text: no control bytes beyond tab/LF/CR, no leading BOM, valid UTF-8.

### Module Imports
tsconfig path aliases defined: `@core/*`, `@extensions/*`, `@experimental/*`, `@utils/*`, `@package.json`.
`src/experimental/` holds opt-in extensions: never loaded unless the user's config adds
`@experimental` to `extensionPaths` (which replaces, not appends to, the `@extensions` default).
Within same alias scope, relative imports okay (e.g. `../error.ts` from `src/core/session/`).
Across alias scopes, use alias instead of `../../core` or `../../utils` climbing paths
(e.g. `@utils/logger.ts` from `src/core/`, `@core/hooks.ts` from `src/extensions/`).

### Marker Mangler
Protected markers are rewritten to a random per-session alias (`<m_...>`) in ALL text you receive.
Never write one to a file or edit based on it. Verify real bytes via the HEX column of `xxd` (not the ASCII column) or `sed -n 'Np' file | sha256sum` vs `printf '<expected>\n' | sha256sum`.

### Text-Only Sources

Tracked files are plain UTF-8 text: no control bytes other than tab, LF and CR, no
leading byte-order mark, no truncated multi-byte sequences. A raw control byte -- a NUL
used as a string separator is the classic -- makes `grep` and `rg` classify the file as
binary and silently suppress its matches, breaks `git log -S` on that content, and is
invisible in editors, diffs and model round-trips, so a later edit drops the byte and
whatever key or delimiter it carried changes meaning with nothing printed. Write
separators as escapes (`\u0000`), never as bytes. Pinned by
`tests/lints/text-clean.test.ts` against `tests/lints/baselines/text-clean.json`.

### Published Surface
Public API is exactly the `package.json` `"exports"` entries: `.` (`src/index.ts`, embedder host
primitives + the full author surface), `./sdk` (`src/sdk.ts`, the extension-authoring contract),
`./testing` (`src/testing.ts`, the extension test kit: a minimal core double, fakes, and payload
builders), and `./utils/*` (every leaf utility under `src/utils/`, mapped to `./src/utils/*.ts`);
plus `./package.json` for tooling. Everything else under `src/` is internal and moves freely between
minors. The `./testing` kit follows the same surface policy (additive within a major) and the double
stays minimal by design: registries plus a config bag, nothing the authoring contract does not give.
A few utils carry core types in their signatures (`workspace`, `tool-content`, the approvals
family); they resolve through the package's own anchors, but treat their parameter/return shapes as
internal-adjacent. Extensions import the SDK by package name (`@read-receipt/hotdog/sdk`); it
resolves by self-reference in the clone, by `bun link` for external bundles, and by install for
projects. Surface policy: additive within a major, breaking at majors. Pinned by
`tests/lints/package-exports.test.ts` and `tests/core/package-entry.test.ts`.

### Session-log write ordering
Hook handlers and helpers that append to the session log must reach their queue
call (`queuedAppend`/`queuedFsyncAppend`, directly or through a local append
helper) before their first suspending `await`: dispatch order equals handler-entry
order and the per-path write queue maps enqueue order to file order, so an append
delayed past an await lands below a later dispatch's records. Exemptions the rule
relies on: terminating guards (`if (...) { await ...; return; }`) never reach the
continuation, and an `await` ON an enqueue call does not suspend before enqueuing.
Pinned by `tests/lints/hook-append-order.test.ts`; the runtime canary
(dispatch stamps from the hook bus compared in `record-count.ts`) warns loudly if
a violation ever ships anyway.

### Centralized Defaults
The source of truth for all configurable values in core is `src/core/core.config.json`.
Config defaults are derived from the schema: `getDefaultConfig()` (`src/core/config/index.ts`) is built via `schemaDefaults()`, not hand-written; `src/core/config/defaults.ts` exports no default values -- only the static path constants, the runtime fallback template, and the config-dir resolver.
Keys in user's `defaults.json` are camelCased, supports camelCased, kebab-cased, snake_cased -- except `env` objects (`bashTool.env`, `mcpServers[].env`), `modelPricing` model ids, and the tool-name pattern keys of `userGate.tools`/`userGate.shellTools`, which pass through un-normalized.
Components (`Agent`, `LlmClient`, `TaskManager`, etc.) receive resolved values from callers -- do not re-derive defaults or import `DEFAULT_*` constants in components.
Static path constants (`DEFAULT_PROFILES_SUBPATH`, `DEFAULT_CONFIG_FILENAME`, `DEFAULT_SYSTEM_PROMPT_FILENAME`)
and runtime fallbacks (`DEFAULT_SYSTEM_PROMPT_TEMPLATE`) in `src/core/config/defaults.ts` are exempt from this rule.

Extensions may also define configSchema in the same way via `src/extensions/*/extension.json` file.

### Error Handling
All error catches must use `formatError()` from `src/core/error.ts`:
- Expected errors (cancelled, http, api, timeout, invalid_response, cli, tool, config): message only
- Unexpected errors (bugs, iteration errors, null derefs): message + full stack
- Never use `console.error(e.message)` directly — always use `formatError(e)`
- The `isExpectedError()` helper classifies errors; add new types to `EXPECTED_ERROR_TYPES`

## Documentation

| Doc | Purpose |
|-----|---------|
| `CONTEXT.md` | Domain glossary — core concepts, entities, architecture terms |
| `docs/agents/architecture.md` | Project structure, component breakdown, key types |
| `docs/agents/extensions.md` | Extension system, adding and configuring extensions |
| `docs/agents/tools-and-skills.md` | Tool system and skill system details |
| `docs/agents/jsx.md` | JSX runtime: renderToString, client mount, diffing, security guards |
| `docs/agents/model-and-config.md` | Model registry, config system, profiles |
| `docs/agents/debugging.md` | Debugging patterns, one-shot mode |
| `docs/agents/show-prompt.md` | show-prompt subcommand reference |
| `docs/cli-subcommands.md` | CLI subcommand extension registration |
| `docs/cli-reference.md` | User-facing CLI reference: subcommands, flags, slash commands |
| `docs/supply-chain.md` | Supply-chain posture write-up (README carries the summary) |
| `docs/config-reference.md` | Complete `defaults.json` config reference — all settings, extensions, providers |
| `docs/config-live.md` | Live config application: what a settings-panel save does without restart, reply attestation, the restart-required list |
| `docs/access-control.md` | The approvals gate's model: the mode matrix, the SAFE/DANGEROUS builtins, named rule-sets in `config/access/`, profile selection and overrides, the first-run migration |
| `docs/hook-lifecycle.md` | Hook system lifecycle and extension registration patterns |
| `docs/machine-rpc.md` | Machine interface: `hotdog rpc` JSONL protocol + one-shot `--json-events` |
| `docs/git-status.md` | git-status extension: webui workspace-status badges/tab tones/gutter marks, the vocabulary, and the known limitations |
