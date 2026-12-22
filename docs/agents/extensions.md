### Extension Architecture
The core is minimal -- default features (tools, compaction, MCP, skills, prompts, subcommands) live as extensions in `src/extensions/`; opt-in experimental extensions live in `src/experimental/`. Extensions plug into the core via hooks defined in `src/core/hooks.ts`.

When adding new functionality:
1. Check if an existing extension can be extended
2. If creating a new extension, place it in `src/extensions/<name>/` with `index.ts` and an `extension.json` metadata file. Use `src/experimental/<name>/` for extensions that are not ready for default loading
3. Register tools via `HOOKS.TOOLS_REGISTER`
4. Register CLI subcommands via `HOOKS.CLI_SUBCOMMANDS_REGISTER` (or via `core.cliSubcommandRegistry`)
5. **Define config options in `configSchema` in `extension.json`** (single source of truth)
6. **Define CLI flags in `cli:flags` in `extension.json`**

See [Hook Lifecycle](../hook-lifecycle.md) for additional hooks.

Tools declare their display policy on `Tool.metadata` (`src/core/extensions/tool-registry.ts`), never in the JSON Schema (which goes to the provider verbatim): `argDisplay` folds individual args into the summary line, the ordered `display` array (`ToolDisplaySpec`) names the parts a sink should render for the call -- `file` boxes, `diff` views, `prose` with a sink-owned `icon`, `code` blocks with a `lang` for the shared tokenizer registry (`src/utils/syntax/`) -- and `headerKeys` scopes the display-sink title bar: when present, the title bar summarizes only the declared arg keys (labeled `k: v`, declaration order, `summarizeHeaderArgs` in `src/core/extensions/tool-utils.ts`), and the fold rides the wire even when empty -- `argsSummary: ""` is the explicit "no summary", which also suppresses the client's fallback header (bash keeps `timeoutMs` in the title because the command is the body; read keeps the range args because the file box carries the path). Absent `headerKeys`, sinks keep the shared `argDisplay` fold; the terminal always keeps the shared fold, where a bash command preview IS the display. Sinks resolve the result server-side via `ToolRegistry.getMetadata`, skip kinds they don't know, and fall back to their generic posture when nothing renderable remains. A part's bytes follow its `source`: result bytes by default, or `source: "args"` + `arg` for tools whose args carry the content (a part with `source: "args"` renders the written text at call time and keeps the result envelope as a footer line; `append`/`overwrite` declare `kind: "diff"`, so the text renders as pure adds, and `addStart` -- a positive integer when the write knows the first line it produced, as in `overwrite` -- numbers the add rail; without it the rail stays blank, which is what `append` declares because it cannot know the existing content above it). The terminal covers the same `diff` kind: `CliOutputSink` takes a `display` seam (the sibling of its `argDisplay` seam, resolved through `getMetadata` per call) and commits the result of a declared-diff call as a bounded ANSI block -- `@utils/cli/diff-render.ts` resolves the part (`source: "args"` renders pure adds; `oldArg`/`newArg` go through the shared algorithm) and paints it, capped on both axes (`CLI_MAX_DIFF_LINES` rows per side, `CLI_MAX_DIFF_ROW_RUNES` per row with an inline `... +N chars` marker) with one `... N more changed lines` summary, because scrollback is write-once. The diff algorithm itself lives in `src/utils/diff.ts` (zero-dep: the webui's gutters and the terminal call the same `computeDiffLines`, so the two views of one edit cannot disagree). The user-gate approval prompt renders the identical block, plain and labeled `will change`, before the human answers -- ANSI never rides the question seam, which a non-terminal UI may present, and with no result fact yet its gutter numbers the snippet. The terminal takes the posture only on an attested success (`toolContentSuccess` in `src/utils/tool-content.ts`: a tool-result part with `status === "success"` and no error), never on the absence of an `error` field -- a thrown tool error, a gate block and a handled verdict all arrive as `{status: "error", error: null, output: <failure text>}`, and the harness's own failures arrive as bare strings, so a denied or failed write would otherwise print its diff as if it had landed. Nothing in either path keys off a tool name. The edit diff's line-number gutters read the real file: the tool's result part carries a `start_line` meta entry (where oldString matched), `s2cToolResult` forwards it as a structured `startLine` number on the frame (the cold log path reads the same fact off the stored parts), and the webui shifts both gutters' base by it; without the fact the rails fall back to the snippet's own 1..N.

The tokenizer registry (`src/utils/syntax/`) is lazy on the client and eager on node. `src/utils/syntax/index.ts` carries a static MANIFEST -- lang, aliases, extensions/basenames, slug, and a module thunk per scanner -- so `guessLangForBase` and `listRenderableLangs` answer synchronously from the manifest with nothing loaded, `getTokenizer` stays sync-or-undefined (loaded only), and `ensureTokenizer(lang)` fetches once: in-flight dedupe, failures cached so a dead chunk never retries, registration through the same replace-per-field seam. The webui bundle ships zero tokenizer bodies: the thunk's COMPUTED specifier stays a native `import()` through the bundler, and the webui listener serves `GET /syntax/<slug>.js` from `src/extensions/webui/syntax-route.ts` -- the slug set is the fixed manifest allowlist plus the fixed shared-module set the defs import (the scan cores, no request path reaches the filesystem), the bytes are transpiled once per slug per process with an mtime check per request (dev edits stay live-served), and the auth posture is exactly the static page/bundle's, which this route replaces. Client sinks render plain first and repaint once when a lang lands: the viewer/editor through the tokenizer-identity rule in `src/extensions/webui/ui/files/view.tsx`, the chat surfaces through the fence pre-pass in `src/extensions/webui/ui/chat/message-list.ts` and `src/extensions/webui/ui/chat/md-fences.ts` (fence langs collected per rendered block, `ensureTokenizer` each, one re-render when they resolve; the markdown frontmatter yaml pull degrades plain the same way), and the tool block's file posture through `src/utils/syntax/file-runs.ts` (`fileLangsToLoad` names exactly the langs a read body needs -- a markdown body's fence langs, any other lang itself -- kicked from the block's lazy-lang pass so a `.md` or `.py` read colors the same way in main chat, subagent views, and settled cold logs). Node never fetches: entry points that answer synchronously -- the code-render path in `src/utils/cli/code-render.ts` and the split renderer's markdown pass in `src/extensions/ui-interactive-cli/split-bridge.ts` -- import `src/utils/syntax/all.ts`, the eager sibling that registers every def at boot, and the test layer preloads the same file (bunfig `[test]` preload) so every suite sees a complete registry and the terminal goldens stay byte-identical.

Tools can also declare domain tags on `Tool.metadata.tags` (`src/core/extensions/tool-registry.ts`): a `string[]` drawn from the canonical vocabulary `files`, `network`, `utility`, `system`, `manager`, `guidance`, plus any custom domain an extension authors for itself (lowercase convention, multiple tags allowed, absent/empty = untagged). Declaring them in code is one metadata field:

```ts
metadata: ToolMetadata = { sideEffects: false, difficulty: 1, tags: ["files"] };
```

Annotating an *existing* tool's tags works via the `TOOL_METADATA` hook (`core/main.ts` fires it once after all registrations with the full mutable tools map; mutate the `ToolMetadata` object you get from it -- the values are the live metadata objects, so annotations survive to `ToolRegistry.getMetadata`). Read tags for comparison through `ToolRegistry.getTags(name)`, the normalized view (trim + lowercase, drop empty, dedupe; absent reads as `[]`). Tags reach humans, not the provider: the JSON Schema from `toToolDef()` is all that serializes into the request (`Agent.getToolDefs()` -> `openai-protocol.buildRequest`), and tags surface in the CLI `/tools list` listing only. Nothing enforces tags yet -- future profile access rules and dynamic tool queries will.

When adding new subcommands, create a new extension in `src/extensions/` and register via `CliSubcommandRegistry`.

### Extension.json Schema

Every extension directory must contain an `extension.json` metadata file. This is the **primary discovery signal**,
extension loader uses `extension.json` presence to identify valid extensions; loading the extension requires an `index.ts` entry point.

```json
{
  "name": "extension-name",
  "sdk": ">=0.16",
  "provides": ["tools", "cli:subcommands"],
  "loadOrder": 10,
  "description": "Brief description of what this extension does",
  "cli:subcommands": [
    {
      "name": "my-cmd",
      "description": "Do something useful"
    }
  ],
  "cli:flags": [
    {
      "short": "-x",
      "long": "--my-flag",
      "description": "My extension flag",
      "type": "string",
      "trailing": true,
      "subcommands": ["my-cmd"]
    }
  ],
  "configSchema": {
    "myExtension": {
      "type": "object",
      "properties": {
        "timeout": {
          "type": "number",
          "default": 30,
          "description": "Request timeout in seconds"
        }
      },
      "additionalProperties": false
    }
  }
}
```

`cli:flags[].trailing` changes consumption, not just help text: a boolean is
consumed only in the trailing argv region, and a value flag only as a trailing
`<flag> <value>` pair. Earlier tokens stay positional so a prompt can contain
flag-like words. `cli:flags[].subcommands` optionally scopes that behavior to
the named subcommands; absent means global. Before any subcommand is selected,
an unowned scoped flag is rejected instead of being appended to `options.args`,
and a value flag cannot consume it as its value. Once a subcommand (including
`--prompt`) has started, the existing positional behavior outside the trailing
region is preserved, while an unowned flag in the trailing region is rejected.
Repeated trailing value pairs use the last value. Add-only flags such as cron's
`--once` and `--worker-profile` are rejected for `list` and `delete`, not ignored.

Note what is NOT in that `configSchema`: `enabled`. Core injects a uniform
`enabled` boolean (default `true`) into every extension's schema under
`camelCase(name)` -- `myExtension.enabled` above -- before validation runs, so
`additionalProperties: false` never rejects it and `myExtension.enabled: false`
keeps the extension out of the load set without its module ever being imported.
Restart-bound, like every extension knob. Declaring `enabled` yourself is still
allowed (your prose wins; core does not double-declare), but it is redundant
unless the key means something beyond on/off. See
[config-reference.md](../config-reference.md#the-uniform-enabled-switch).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Unique extension identifier (used for loading/filtering) |
| `provides` | string[] | No | Capabilities: `"tools"`, `"cli:subcommands"` |
| `loadOrder` | number | No | Load priority (lower = earlier). Defaults to 10. |
| `dependsOn` | string[] | No | Names of extensions that must load before this one |
| `sdk` | string | No | Hotdog versions this extension was written against, e.g. `">=0.16"` or `">=0.16 <1.0"` (space-separated comparators `>= > <= < =`, bare version means `=`; no wildcards/carets). Malformed values break the manifest; a mismatch against the running version logs a loud warning and loads anyway |
| `description` | string | No | Human-readable description |
| `cli:subcommands` | array | No | Subcommand declarations for static discovery (help text, `--help`) |
| `cli:flags` | array | No | CLI flag declarations for static discovery |
| `configSchema` | object | No | JSON Schema for extension config options (**single source of truth**) |
| `autoload` | boolean | No | Whether to auto-discover. Default: true |
| `services` | object | No | Abstract services this extension provides. Keys are service names, values are method arrays. |
| `requires` | object | No | Abstract services this extension requires. Keys are service names, values are expected method arrays. |

**Load Order Constants** (from `LOAD_ORDER` in `extensions.ts`):
- `0` — REFRESH (must load first, tracks other extensions)
- `1` — CORE_TOOLS (needed by other extensions)
- `2` — CLI (loaded early for CLI subcommand registration)
- `10` — DEFAULT (most extensions)

**Discovery flow**: `extension.json` exists → valid extension (load additionally requires `index.ts`).

Check any manifest + entry point + config schema with `hotdog extension validate <dir>` (a bundle root scans; an installed npm/git/file specifier validates its installed copy; `--json` for the envelope). It runs above the config layer, so it works even when `defaults.json` is broken.

**Static discovery**: CLI flags, subcommand declarations, and config params from `configSchema` are read at startup without loading extension code. This enables `--help`, subcommand discovery, and config defaults to work immediately.

### Distribution: npm / git / file entries in `extensionPaths`

Beyond filesystem paths and the `@extensions`/`@experimental` aliases, an `extensionPaths` entry may name an installable specifier:

| Entry | Example | Notes |
|-------|---------|-------|
| npm | `npm:@read-receipt/example-extension@1.2.3`, unscoped `npm:left-pad@^1.0.0` | the `npm:` prefix is required; there is no implicit registry lookup |
| git | `github:read-receipt/example-extension#v1.0.0`, `git:github.com/read-receipt/example-extension#<commit>`, `git+https://host/repo.git#ref` | tags and commits are pins; a bare URL follows the default branch at install time only |
| file | `file:./checkout`, `file:/abs/path` | the same machinery, offline |

```json
{ "extensionPaths": ["@extensions", "npm:@read-receipt/example-extension@1.2.3", "github:read-receipt/example-extension#v2.0.0"] }
```

**How it works** (`src/core/extensions/install.ts`): specifiers install with `bun add --ignore-scripts` into a user-level opt-in tree at `~/.hotdog/extensions` (`HOTDOG_EXTENSIONS_DIR` overrides; env-only, because `extensionPaths` resolves during config loading). The tree is a private bun project: `package.json` records what was requested (and what was pinned), `node_modules/` holds the copies. Each installed package is then just another bundle root: discovery scans it, the loader loads it, nothing downstream knows where the bytes came from. A package may be a single extension (root `extension.json` + `index.ts`) or a bundle root with several extensions nested; a nested `node_modules/` is never scanned.

**There is no implicit registry access**: an entry installs from npm only behind the explicit `npm:` prefix. Everything else that is not a git prefix or a `file:` source is a filesystem path, even a token that looks exactly like a package (`@read-receipt/example-extension`, `my-ext@1.0.0` are paths). The registry is never consulted by guessing, which closes the dependency-confusion direction entirely.

**Install lifecycle** (above the config layer too, like `rescue`):

```
hotdog extension install <spec>...   # install now; reports the pin it chose
hotdog extension update [name]...    # reconcile within recorded ranges (pins never move silently)
hotdog extension list                # the tree, cross-referenced against extensionPaths
hotdog extension validate <spec>     # validator over the installed copy (never installs)
```

**Supply-chain posture** (full writeup: [docs/supply-chain.md](../supply-chain.md)): lifecycle scripts never run (`--ignore-scripts`); floating requests (`npm:pkg`, `npm:pkg@latest`) are pinned to the resolved version at install and the pin is named loudly; an installed dependency is never re-resolved, so boots are offline once the tree is populated; a spec that cannot install at boot is skipped with a loud error and a retry command, never a silent drop and never a dead session. The core's `dependencies` stays empty -- everything lands in the tree you opted into.

**The SDK anchor**: the tree carries `node_modules/@read-receipt/hotdog` as a symlink to the running checkout, so an installed extension's `@read-receipt/hotdog/sdk` import resolves to the same module graph the harness runs (one `sdk`, no duplicated error classes or registries). It is created on first install and retargeted if it goes stale; for hand-managed trees, the `bun link` story still works unchanged.

### Configuration

**`configSchema` is the single source of truth** for extension configuration. Defaults defined in `configSchema` are automatically extracted and registered as config params. CLI flags are declared in `cli:flags`. The loader handles all registration automatically -- no imperative hooks needed.

#### Rule: No Backup Defaults in Code

**Never duplicate config defaults in JavaScript.** The config system loads values from `configSchema` -- if a config value is missing or invalid, the code should fail, not silently fall back to a hardcoded value.

**Wrong** (backup default masks config errors):
```javascript
// DON'T DO THIS
const config = getExtensionConfig(core, "myExtension");
const timeout = config.timeout ?? 30; // backup default -- WRONG
const maxResults = config.maxResults ?? config.maxResults_from_schema ?? 100; // reading schema as backup -- WRONG
```

**Right** (trust the config system):
```javascript
// DO THIS
const config = getExtensionConfig<MyConfig>(core, "myExtension");
const timeout = config.timeout; // if missing, code fails -- CORRECT
const maxResults = config.maxResults; // same
```

**Rationale:**
- Backup defaults silently hide misconfiguration bugs
- They create drift when schema defaults change but JS defaults don't
- Reading `extension.json` at runtime as a fallback couples code to schema structure
- If config is wrong, you want to know immediately

**Exception:** Defensive null checks for optional values that are genuinely optional (e.g., `if (arr && arr.length > 0)`). This is not a backup default -- it's safe iteration.

The config key is the property name defined in `configSchema` (typically camelCase of the extension name):
- `core-tools` → configSchema key `coreTools` → `core.config.coreTools`
- `model-switch` → configSchema key `modelSwitch` → `core.config.modelSwitch`
- `mcp-client` → configSchema key `mcpServers` → `core.config.mcpServers`

Config values are accessed via `core.config.<configKey>`:
```javascript
export function create(core) {
  const config = core.config?.modelSwitch || {};
  if (config.toolEnabled) {
    // ...
  }
}
```

### Dependencies

Use `dependsOn` to declare that an extension must load after specific other extensions. The loader uses topological sort to resolve dependencies — a dependency's `loadOrder` is ignored if it would violate the dependency order. Circular dependencies are detected and reported as errors.

Example:
```json
{
  "name": "skills",
  "dependsOn": ["core-tools"],
  "provides": ["tools"]
}
```

### Abstract Service Dependencies

Extensions can declare abstract service dependencies via `requires` and `services` fields. This enables **swappable dependencies** — swap the implementation of a service (e.g., "session") without changing any extension that depends on it.

```json
{
  "name": "my-extension",
  "services": {
    "session": ["list", "get", "create", "swap"],
    "resourceLoader": ["read", "overwrite", "append", "exists"]
  },
  "requires": {
    "config": ["get", "set"]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `services` | `object` | Abstract services this extension *provides*. Keys are service names, values are method arrays. |
| `requires` | `object` | Abstract services this extension *requires*. Keys are service names, values are expected method arrays. |

**How it works:**
1. During static metadata discovery, the system scans all `services` declarations to build a service→provider map
2. For each `requires` entry, a dependency edge is added from the consumer to the provider extension
3. Topological sort ensures providers load before consumers
4. Extensions register their implementation via `core.services.register(name, impl)` in `create()`
5. Consumers access the implementation via `core.service(name)` in `create()` or hooks

**Service Registry API (available on `core`):**

```js
// Register a service implementation (in the provider's create())
core.services.register("session", {
  list:   ()        => core.sessionManager.sessionIds(),
  get:    (id)      => core.sessionManager.getAgentBySessionId(id),
  create: (config)  => core.sessionManager.create(config),
  swap:   (config)  => core.sessionManager.swap(config),
});

// Consume a service (in a dependent extension)
const session = core.service("session");
const sessions = session.list();
```

**Config-based service override:**

To swap which extension provides a service, set `services.<name>` in config:

```json
{
  "services": {
    "session": "my-custom-session-extension"
  }
}
```

If multiple extensions provide the same service and no override is set, the first-loaded wins (with a warning).

**Validation:** After all extensions load, the system validates that every `requires` declaration has a matching registered service satisfying the method contract. Missing or incomplete services are reported as warnings.

### Mounting an optional service on the webui

The shape for "an extension wants to feed a webui affordance without the webui ever learning
what computes it, and without touching the HTTP surface at all". It exists because the webui
client is one statically bundled module graph: an extension ships no client code, so every
UI affordance is core code that stays *dormant* until a provider shows up. Worked example
throughout: `workspaceStatus` (the file-tree/tab/gutter status feature; its provider is
`src/extensions/git-status/`).

1. **Define the seam in the wire-owning core extension, not in the provider.** A service-name
   const plus a TypeScript interface, phrased in UI vocabulary and naming nothing upstream:
   `src/extensions/websocket/workspace-status.ts` exports `WORKSPACE_STATUS_SERVICE` and
   `WorkspaceStatusService` (`snapshot()`, `onChanged(cb)`, `refresh()`, `readBlob(oid)`)
   plus the push frame pair the wire carries (`workspaceStatus`, and the requestId-correlated
   `workspaceBlobRequest` / `workspaceBlobResponse`). Both core files that consume it import
   that const; the provider imports it too. Nothing in the core mentions whatever the provider
   actually is.

2. **Declare the service in the provider's manifest and register it in `create()`.**
   `"services": { "workspaceStatus": [] }` in `extension.json` drives the provider map and the
   `services.<name>` override knob (see the table above); the implementation arrives via
   `registry.register(WORKSPACE_STATUS_SERVICE, impl)` on `HOOKS.SERVICES_REGISTER`. An
   *optional* consumer declares no `requires`: a `requires` edge makes absence a validation
   warning and forces load order, which is exactly the coupling this pattern exists to avoid.

3. **Consumer: relay it on an authenticated channel the webui already holds.** The websocket
   extension creates the relay when and only when a provider is registered (`core.services
   .has()` before `get()`, and a null relay is a no-op at every call site), and pushes the
   provider's snapshot on three sites: once per socket right after its auth gate opens, on
   every generation change while authenticated connections exist (count-gate FIRST, so an
   idle server pays zero serialization), and to the requester of a C2S refresh. Blob reads
   ride the same socket, requestId-correlated, with the provider's issued-oid allowlist as
   the access control and an honest `error` field on every refusal. The HTTP listener never
   hears about any of it: no routes are mounted in any posture, and the socket's own auth is
   the whole authentication story.

4. **Capability detection: DATA ARRIVAL, advertised nowhere.** No field rides `authOk` and no
   handshake changes. A client that never sees a `workspaceStatus` frame stays fully dormant,
   and clients predating the frames ignore the unknown S2C `type` (the additive-frame
   doctrine). The client only ever *asks* (refresh bumps, blob requests) after a frame has
   arrived, so an absent provider costs zero wire bytes in both directions.

   **The one exception to that rule: cron rides `authOk`.** `src/extensions/websocket/handlers-auth.ts`
   appends `cron: true` when the `cron` service is registered, because the webui's header button
   has to decide whether to render before any cron frame can arrive -- a data-arrival trigger was
   considered and rejected, since nothing else would ever prompt the panel's first `cronOps`.
   Absent means no provider means no button, so the flag stays additive and pre-cron clients
   ignore it. Both postures are pinned in `tests/extensions/websocket-cron.test.ts`.

5. **Client side: one ingest atom, and it is the only trigger.** `chat.ts` dispatches the
   frames into `files/status.ts` (`ingestWorkspaceStatus` rebuilds the join atom); every
   renderer reads that atom and gates on it (`cond ? <span/> : null`, the house
   conditional-slot shape). So absence costs zero network and zero DOM nodes. The styling
   vocabulary stays provider-blind: tone/shape enums in, provider nouns out. Class names
   follow (`ws-badge`, `ws-tone-*`, `ws-mark-*`, never a provider-named class), and a test
   greps the shipped core client sources for the provider's name to keep that literal.

**What "byte-identical when absent" claims, exactly.** Zero added wire bytes (the handshake
frame string-equals the provider-less serialization in both postures), zero added route keys
(no posture mounts anything for it), zero DOM nodes, zero network -- four behavioral
channels, each with a named negative test (the authOk byte-equality pin; the route-key set is
unchanged; the tree/tab/editor markup equals the pre-feature golden; a send spy counts
nothing). It is not a claim about the served bundle's asset bytes: the gated code is in the
static client bundle by construction, and no variant of this pattern can keep it out.

**Testing the seam.** Boot the real WS stack in the harness (`createBaseMockCore` + a real
`ServiceRegistry`, no `mock.module`) twice: with a fake provider registered (frames land,
blob round-trips answer) and with nothing registered (byte-equality pins, silent no-ops). The
provider side tests register into the same seam and assert the same pins from the other end,
so a future refactor of either half trips both.

**Where it stops.** Two optional mounts is a pattern; a pile of per-feature probes in
`server.ts` is a refactor. If a second UI-hungry extension lands, the probes fold into a
generic contribution seam (a list of mounted providers, one loop) rather than adding a third
bespoke `has/get` pair -- the seam stays the service interface either way.

### Capability Queries

The `ExtensionLoader` exposes methods to query extension capabilities:
- `loader.getProvides(name)` — get `provides` array for an extension
- `loader.hasCapability(capability)` — check if any extension provides a capability
- `loader.getProviders(capability)` — get all extensions providing a capability
- `loader.getDependsOn(name)` — get `dependsOn` array for an extension

When `extensionAutoload: false`, the loader auto-resolves transitive dependencies — if extension A depends on B, and A is explicitly listed but B is not, B is automatically included.

### Testing Your Extension

`@read-receipt/hotdog/testing` is the published test kit: `createTestCore({ config })` returns a
minimal core double (the real hook/tool/service/config registries plus a mutable config bag) that
feeds `new ExtensionLoader(core)` with no cast; `fakeQuestionSeam(answer, opts)` covers the seam's
fail-closed cases (non-interactive, throwing, rejecting, never-settling) and records every question
asked; `makeToolContext` and `toolResultPayload` build a real `ToolContext` and a properly-shaped
`tool:result` payload for driving the pipeline. Flip config knobs by direct assignment on
`core.config` -- the extension's next point-of-use read sees it. Both example tests
(`examples/*/*.test.ts`) run on the kit; the double stays minimal by design (no LLM client, no
resolved bag).
