# Tools and Skills

## Tools

### Tool System (`src/extensions/core-tools/`)

Core tools are provided by the `core-tools` extension. Tools are registered via the `HOOKS.TOOLS_REGISTER` hook.

**Tool interface** — all tools implement: `execute(input, ctx) → result`
- `input` — JSON string or parsed object from LLM
- `ctx` — `ToolContext` with agent, isSessionRestoring, and a `workspace` (multi-root `Workspace`) always built from the configured workspace roots (defaulting to process CWD) that file tools use for escape-safe path resolution
- Result can be: string, ToolResult instance, or object

**ToolRegistry** — stores tools by name, provides lookup, serialization, filtering, and `getToolDefs()` accessor. Located in `src/core/extensions/tool-registry.ts`.
- Tool definitions are cached after first computation; cache is invalidated on `register()`, `remove()`, or `clearToolDefs()`.
- `getToolDef(name)` — get a single tool's definition with caching.
- `clearToolDefs()` — explicitly clear the definition cache (e.g., after MCP server reconnect).
- `filterByDifficulty(maxDifficulty)` — returns a new registry with only tools at or below the given difficulty.
- `filterBySideEffects(allowSideEffects)` — returns a new registry filtered by side-effect safety.
- `filterByMetadata({ maxDifficulty, allowSideEffects })` — combines both filters.

**ToolMetadata** — each tool declares metadata via a `metadata` property:
- `sideEffects: boolean` — `true` if the tool performs writes, network access, or other external effects. Used by sandbox mode.
- `difficulty: number` (1–5) — how often models of different sizes misuse or fail to comprehend the tool. Lower = simpler, more reliable.
- `tags?: string[]` — author-declared domain tags. Canonical vocabulary: `"files"`, `"network"`, `"utility"`, `"system"`, `"manager"`, `"guidance"`; arbitrary additional strings are first-class (extensions author their own domains). Lowercase spelling convention, no ordering guarantee, a tool may declare several; absent or empty means untagged. The field stores exactly as declared — the normalized comparison view is `ToolRegistry.getTags()` (trim + lowercase, drop empty, dedupe, declaration order), which also reads absent/unknown tools as the empty array. Purpose is forward-looking: profile access assignment/restriction and future dynamic tool queries. **Nothing enforces tags yet** — they are declared and displayed only.
- `shellCall?: { shape: "text" | "argv"; commandParam?: string; argsParam?: string; envParam?: string; envSpawnGated?: boolean }` — tells the approvals layer (`src/utils/approvals/`) how to read this tool's arguments as a SHELL call, so it shares bash's target vocabulary (`cmd`/`path`/`arg`/`env`) and bash-anchored rules (`bash.cmd=rm`) decide its calls. `shape: "text"` reads `commandParam` (default `command`) as a command line through the bash triage; `"argv"` reads `commandParam` as a program name, `argsParam` (default `args`) as a string array, and a plain-object `envParam` (default `env`) — spawned directly, never rejoined into shell text, and bailed element-wise on the bash doctrine (always-bail prefixes, awk-style interpreters, inline-code flags like `-lc`/`-e`, find's executing words), so a cmd-level allow never consents to inline code at either door. The env channel is read ONLY through `envParam`: a runner whose env arg is spelled otherwise must name the real key or its env values stay invisible to approvals. `envSpawnGated` (argv) declares the tool refuses env names outside its own allowlist at spawn, so its env skips the `userGate.execEnvVars` shadow; an ungated argv door earns that demotion like a shell assignment. Declared next to the metadata, never inside the JSON Schema; read through `ToolRegistry.getMetadata` like the display hints. `bash` declares `text`; the codemode `exec` tool declares `argv` + `envSpawnGated`. For tools whose registry you do not own (MCP), the operator overlays the same shape via `userGate.shellTools`. Absent means the tool is not a shell call. While codemode is enabled, shell-descriptor tools (overlay names included) are superseded INSIDE scripts: `exec` is the only script-callable program door, and the callable table, discovery and the domain index drop the rest (`src/experimental/codemode/README.md`, Shadow posture).

Tools without metadata are excluded when filtering is active (conservative default).

**Tool definition helpers** (from `src/core/extensions/tool-utils.ts`):
- `toolDef(name, description, parameters)` — creates OpenAI function-calling schema
- `param(typeName, description, extra)` — creates parameter definition with JSON Schema fields (enum, min/max, etc.)
- `ToolResult` — structured result with `output`, `error`, `hint`, `metadata`, `success`, `toDisplay()`, `toApiContent()` (returns a `ToolResultPart`, never markup)

**Recovery hints** — tools that detect a model mistake (wrong path, bad regex, missing arg) attach recovery guidance so the model can self-correct in the next call:
- Returned errors: `ToolResult.err("File not found: x").withHint("Use the find tool...")`
- Thrown errors: `AssistantRetryableError.WithHint(message, hint)` (kept for flows where the tool genuinely cannot produce a result, e.g. mid-stream validation)

Both render identically for the model: the WireFormat seam emits the hint as a structured `hint` element after the error (the element name is in `xmlWireFormat.markers`, so the wire mangler protects it). Human-facing `toDisplay()` shows it as a `HINT:` line.
- `parseToolInput(input)` — safe argument parsing returning null on failure
- `defaultCallDisplay(input, templateFn, options)` — default display formatter for tools

**Tool descriptors** — declarative table in `src/extensions/core-tools/index.ts`:
- `TOOL_DESCRIPTORS` — array of `{ name, disabled }` for all core tools
- `CORE_TOOL_NAMES` — all core tool names
- `TOOL_FACTORIES` — declarative map of tool names to factory functions

**Disabled by default** — `ExploreTool` has `disabled: true` in its descriptor; it requires explicit inclusion via profile `whitelist_tools`. Subagent tools require the `manager: true` profile flag; the `taskManager` they use is resolved lazily from the `taskManager` service at tool-execution time (see Subagent Tools below).

### Core Tool Implementations

| Tool | Extension | Description | Key Params |
|------|-----------|-------------|------------|
| `overwrite` | `core-tools` | Writes content to a file, replacing everything | `path`, `content` |
| `append` | `core-tools` | Appends content to a file | `path`, `content` |
| `read` | `core-tools` | Reads file contents with pagination | `path`, `limit`, `offset` |
| `edit` | `core-tools` | Edits a file by finding and replacing exact text | `path`, `oldString`, `newString`, `replace_all` |
| `grep` | `core-tools` | Searches file contents for regex patterns, with optional case-insensitive matching | `pattern`, `path`, `type`, `context`, `ignore_case` |
| `find` | `core-tools` | Glob-based file search | `pattern`, `path`, `file_type`, `max_results` |
| `project_info` | `core-tools` | Gathers project information | `path` |
| `explore` *(disabled)* | `core-tools` | Runs the agent in explorer mode against a project directory | `path`, `outline` |
| `bash` | `bash-tool` | Executes shell commands via system shell | `command`, `timeoutMs` |
| `run_terminal` | `background-terminals` | Starts a long-lived process in the background; returns a `shell_id` immediately and a completion notice arrives when it exits | `command` |
| `terminal_output` | `background-terminals` | Reads a background terminal's captured output tail plus status (`running` / `exited` + `exit_code` + `duration_ms`) | `shell_id`, `tail` |
| `stop_terminal` | `background-terminals` | Stops a background terminal (process-group kill ladder: SIGTERM, then SIGKILL after a 2s grace) | `shell_id` |
| `fetch` | `fetch-tool` | Fetches URLs via HTTP; image responses (PNG/JPEG/WebP/GIF) attach as images on vision models | `url`, `method`, `headers`, `body`, `showOriginal` |
| `question` | `question-tool` | Asks interactive questions to the user | `questions` array with `key`, `prompt`, `options`, `required`, `default`, `allow_other` |
| `model` | `model-switch` | Switches to a different model mid-conversation | `name` |
| `web_search` | `web-search` | Searches the web for information | `query` |
| `string_length` | `string-length` | Measures a string in utf16, codepoints, bytes (UTF-8), graphemes, words, and lines | `string` |
| `review` | `ui-session-review-cli` | Lists recent sessions, gets a session summary (user input + final responses), reads an index range of entries, or gets tool call index. | `operation`, `session_id`, `limit`, `message_start`, `message_end` |
| `handoff` | `handoff-tool` | Clears context and restarts the agent with a prepared plan for a new phase | `content`, `failedAttempts`, `files` |
| `exec` *(Experimental)* | `codemode` (`src/experimental/codemode`) | Runs one program directly (argv, no shell) from the codemode extension; model-invisible through the shadow, callable from scripts and any dispatcher. Env names outside `execModelEnv.allow` refuse the spawn | `command`, `args`, `env` |

### Background Terminals (`src/extensions/background-terminals/`)

Ships OFF by default: set `backgroundTerminals.enabled: true` to load it. The
tools are only for processes that outlive the call (dev servers, watchers,
builds that keep running); a command you run to completion belongs in `bash`,
which returns its full output synchronously.

Long-lived processes (dev servers, watchers, builds) leave the synchronous
`bash` tool and get their own lifecycle.

Three tools, one registry (inline plane; the registry is process state the
three tools share across calls):

- `run_terminal { command }` — spawns under bash with an OWNED process group
  (`OWN_PROCESS_GROUP`, same spawn posture as `bash`: scrubbed env via
  `agentSpawnEnv`, workspace-root cwd, stdin ignored) and returns
  `{ shell_id, pid, status: "running" }` IMMEDIATELY. No timeout: a background
  terminal is stopped only by `stop_terminal` or session end. Output is
  captured to a per-terminal ring buffer capped at 256 KiB
  (`MAX_RING_BUFFER_CHARS`); on overflow the OLDEST content drops and a
  `[... N earlier chars dropped]` marker rides reads. Cap of 16 terminals per
  session (`MAX_TERMINALS_PER_SESSION`, live + exited-unreclaimed).
- `terminal_output { shell_id, tail? }` — the captured tail (default 200
  lines, clamped to 600) plus status: `running`, or `exited` with `exit_code`
  and `duration_ms`. Exited terminals keep answering until session end. An
  unknown `shell_id` refuses with a hint naming the live ids.
- `stop_terminal { shell_id }` — the kill ladder: SIGTERM to the whole
  process group, SIGKILL after a 2s grace (bash's ladder, verbatim), awaiting
  the close up to grace + 500ms; returns the final status. Stopping an
  exited terminal is a no-op that returns its recorded outcome.

**The wake pattern, not polling.** When the child exits, the registry fires
exactly one completion notice (settle-once) through the task-completion path
(`TaskManager.deliverTaskCompletion` -> the owner session's MessageBus,
`{ source: "harness", steering: true, system: true }`). The notice names the
`shell_id`, exit code, and duration, and carries the output tail. So WAITING
MEANS ENDING THE TURN: the turn ends, the notice arrives, a new turn begins.
Repeated `terminal_output` polls of a quiet terminal trip loop-detect's repeat
signature on purpose -- its nudge now teaches this pattern (end the turn; the
notice arrives; poll only when you expect output to have changed) instead of
the generic "change your arguments" advice. Stop-initiated exits suppress the
notice (the `stop_terminal` caller already has the outcome).

Approvals parity with `bash` is structural: `run_terminal` declares bash's
exact `shellCall` descriptor (`{ shape: "text", commandParam: "command" }`),
so the user-gate tokenizes `command` with the same bash vocabulary and
bash-anchored param rules (`bash.cmd=...`) alias onto these calls via the
shell-family flag. The tool never calls `decide()` -- neither does bash.

Session end: `SESSION_END` kills every owned process group for the session
(ladder fired, not awaited), suppresses pending wakes, and reclaims the
registry wholesale. Ceiling, stated honestly: a hotdog crash (SIGKILL) leaves
detached groups behind -- the same trade-off as bash-tool's detached children
(`src/utils/process-group.ts`); no orphan scan covers bare children.

Non-scope: no pty emulation (pipe capture only, stdout+stderr interleaved by
arrival), no shell-state persistence, no interactive stdin, no pager, and no
config knobs beyond the core-injected `enabled` switch. Known ceiling: the
exec-plane filesystem fence (bwrap/seatbelt) is a pooled-broker feature;
inline-spawned terminals ride the approvals + env-scrub posture without it.

### Question Tool Answer Flow

The `question` tool is UI-agnostic: it emits a `QUESTION` event and delegates answer collection to an `Input` implementation registered in the tool context (`agent:toolContext` hook). Each front end supplies its own:

- **Interactive CLI** (`ui-interactive-cli`): takes over readline and prompts per question (number/text selection, required + default validation).
- **WebUI / WebSocket** (`websocket` + `webui`): a per-session bridge (`question-input.ts`) blocks the tool call until a connected client sends `questionAnswer`; the WebUI renders an interactive form (option buttons + free text). Unanswered questions resolve per `websocket.questionStrategy` (`wait` / `default` / `cancel` + `questionTimeoutSecs`), and session interrupt/delete cancels pending questions with defaults. Task workers (subagents) are the exception: their questions always run `wait` -- no worker-facing timer; an inherited strategy coerces to `wait` with a warn -- the delegating manager answers via `task_followup`, a cancelled manager releases a held question immediately as unanswered, and a `questionAnswer` sent directly for a worker session is refused. When a question resolves, the server broadcasts `questionAnswered` so all connected clients can finalize their forms.
- **No input registered** (CI, one-shot): `NoopInput` silently fills each answer with its default.

### Tool Filtering

Tools can be filtered before being sent to the LLM based on two dimensions:

**Sandbox mode** (`sandboxMode` config / `--sandbox` CLI flag):
- Only tools with `sideEffects: false` are exposed.
- Tools without metadata are excluded (conservative default).
- Blocks file writes, network access, shell commands, and other external effects.

**Difficulty filtering** (`maxToolDifficulty`):
- Only tools with `difficulty <= maxToolDifficulty` are exposed.
- Useful for restricting smaller/less capable models to simpler tools.
- Priority chain (unset and `null` are treated the same):
  1. CLI `--max-tool-difficulty` (highest)
  2. Model config `maxToolDifficulty`
  3. Config file `defaultMaxToolDifficulty`
  4. No filtering (lowest)

Both filters can be combined — e.g., sandbox mode + difficulty 1 gives only the safest, simplest tools.

Filtering runs via the `PROVIDER_REQUEST` hook before each LLM call, so it respects runtime config and model changes.

### Subagent Tools *(disabled by default, enabled in manager profile)*

Provided by the `subagents` extension. Always registered; hidden from non-manager profiles via `metadata.managerOnly` in the same per-request metadata filter as sandbox mode and difficulty (`Agent.getToolDefs()`), so switching profiles with `/profile` shows or hides them without a restart.

The `TaskManager` is resolved **lazily**: extensions load in `main()` before any session exists, so the tools look the manager up at use time via the `taskManager` service (`TASK_MANAGER_SERVICE` in `src/extensions/subagents/index.ts`). The UI entry points call `registerTaskManagerService(core, sessionManager.getTaskManager())` right after `SessionManager.create()`. An eager `taskManager` option to `create()` takes precedence and is used by tests and custom hosts.

| Tool | Description |
|------|-------------|
| `delegate_task` | Spawn a background task agent |
| `task_status` | Check status of a running task |
| `task_followup` | Send follow-up to a running task |
| `task_interrupt` | Interrupt (cancel) a running task |
| `plan_status` | Check status of task agents — shows all active tasks or a specific task's status; tasks spawned by a previous process that never ended appear in an "interrupted by restart" section (the ws server re-dispatches such tasks at boot when the worker log still holds their full brief; a row still listed means the brief was unrecoverable) |
| `wait` | Model yields control back to user |

## Skills

### Skill System (`src/extensions/skills/`)

Skills are load-on-demand guides/workflows. They are discovered by name + description and can reference external files and scripts.

**Skill states**:
- **Unknown** (invisible to agent)
- **Available** (known, can be loaded)
- **Loaded** (body text inlined into context + additional files listed)

**Skill data** — parsed from `SKILL.md` files:
- `name` — skill identifier (matches directory name)
- `description` — human-readable description
- `license` — skill license
- `compatibility` — compatibility info
- `metadata` — additional metadata
- `allowed_tools` — array of tool names (from space-separated YAML string)
- `include_tools` — tools to include
- `tool_dependencies` — tools the skill depends on
- `visible` — whether the skill is visible to the agent
- `disable_model_invocation` — whether model invocation is disabled
- `loaded` — whether the skill is currently loaded
- `content` — markdown body
- `location` — file path
- `additional_files` — additional files referenced by the skill

**SkillsLoader** — loads SKILL.md files from directories:
- `loadSkills()` — loads all skills from all configured paths
- `loadFromDirectory(path)` — loads from a single directory
- `parseSkillFromMd(content, dirName)` — parses YAML frontmatter + markdown body
- `setAvailableTools(coreToolNames)` — marks skills visible when their tool-dependencies are met (skills without dependencies stay visible; does not set `loaded`)
- `allSkills()`, `getSkill(name)`, `directories()`, `activeSkills()`
- Non-existent paths are silently skipped
- Name validation: lowercase alphanumeric + hyphens only (1-64 chars, no leading/trailing hyphens, no consecutive hyphens)

**Skill loading**: Skills are loaded by the `skills` extension via `HOOKS.SYSTEM_PROMPT_BUILD` hook, contributing a skills preamble to the system prompt. Skills can also be loaded mid-conversation via the `load_skill` tool.
