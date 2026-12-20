# Architecture

## Overview

`hotdog` is an AI agent harness with tool calling support. It connects to an LLM API, sends conversation messages, handles tool calls from the LLM, and executes tools. The architecture is built around a **minimal core** with **extension-based features** -- all features (tools, compaction, MCP, skills, prompts, subcommands) live as extensions that plug into the core via hooks.

## Architecture Philosophy

The core (`src/core/`) provides:
1. **Agent run loop** — dequeue → LLM call → tool exec → repeat
2. **Hook/event system** — where extensions plug in
3. **Extension loader** — discovery, loading, hot-reload
4. **Config resolution** — core defaults + extension config keys
5. **Session management** — create, swap, serialize, switch sessions
6. **Tool registry** — tool storage, lookup, serialization
7. **MessageBus** — owns the agent run loop, drains messages sequentially

Everything else is an extension. This keeps the core minimal, testable, and fully decoupled from feature implementations.

## Core Modules (`src/core/`)

### Entry Point (`src/core/main.ts`)
Thin orchestrator: create config registry -> discover extension metadata -> parse CLI args -> build config -> create core infrastructure -> load extensions -> dispatch subcommand. All initialization logic is in config modules and core modules. Config building uses `buildConfig(cli, configRegistry)` from `src/core/config/index.ts` (the single pipeline, incl. extension config resolution + validation) and is exposed to extensions as `core.buildConfig`.

### CLI (`src/core/cli.ts`)
Argument parsing with support for dynamic CLI flags registered by extensions via `ConfigRegistry`. Exports `parseArgs()` and `HELP_TEXT`. Supports core flags plus extension-provided flags.

### Config (`src/core/config/`)
Split into sub-modules. The single source of truth is `src/core/core.config.json`. Key exports:
- `src/core/config/index.ts` — re-exports all from sub-modules; plus `mergeExtensionConfigDefaults()`, `normalizeConfigKeys()`, `getDefaultConfig()` (derived from the schema via `schemaDefaults()`, not hand-written), `loadConfig()`, `validateConfig()`, `failOnInvalidConfig()`, `buildConfig(cliArgv, configRegistry?)` (the single config build pipeline: load → `buildAgentConfig()` → model registry → resolve + validate extension config when a registry is passed), `buildAgentConfig()`
- `src/core/config/defaults.ts` — static path constants, runtime fallbacks (e.g., `DEFAULT_PROFILES_SUBPATH`, `DEFAULT_SYSTEM_PROMPT_TEMPLATE`), and `resolveConfigDir()` — the single config-dir resolution chain (CLI arg > `HOTDOG_CONFIG_DIR` > `/etc/hotdog` > `~/.config/hotdog` > bundled `examples/minimal-config/config` as last resort; CWD `./config` auto-discovery removed — the chain never reads the current directory); all configurable defaults are resolved from the schema; components receive resolved values from callers instead of importing these directly
- `src/core/config/schema-loader.ts` — reads `core.config.json`, builds `CONFIG_SCHEMA`, cast functions, CLI flags, and resolvers (`resolveKey()`, `resolveAll()`, `resolveModel()`, `resolveModelWithProvider()`, `resolveExtensionConfig()`, `cliFlagsFromSchema()`); also `getLayerDefault()` and `schemaDefaults()` (literal schema defaults, skipping compute defaults)
- `src/core/config/profiles.ts` — `loadProfileFile()`, `loadProfileFiles()`, `resolveProfile()`, `mergeProfile()`
- `src/core/config/providers.ts` — `buildModelRegistry()`, `initSystemPromptTemplate(templatePath?, configDir?)` (pure loader, no cache; template file = `templatePath ?? <configDir ?? resolveConfigDir()>/system_prompt.md`). `buildConfig()` calls it once and hands the loaded text to agents via `resolved.systemPromptTemplate` / `AgentOptions.systemPromptTemplate`

### Config Registry (`src/core/extensions/config.ts`)
Manages extension-registered CLI flags and config parameters. Config params and CLI flags are defined in `extension.json` (configSchema and cli:flags), with defaults automatically extracted and registered by the extension loader.

### Hook System (`src/core/hooks.ts`)
The foundation for the extension architecture. `HookSystem` class with `on()`, `off()`, `notifyHooks()`, `runHookPipeline()`, `clear()` methods. Standard hook names defined in the `HOOKS` constant (session, tools, context, system prompt, commands, output, provider, turn, CLI, logging). `notifyHooks()` starts all handlers immediately (async ones in parallel) and returns a promise that settles once every handler has settled; core call sites await it wherever later code depends on handler side effects (tool pipeline, turn boundaries, session lifecycle, shutdown). Full per-hook reference — names, patterns, payloads, when each fires: `docs/hook-lifecycle.md`.

**Hook trace:** Set `trace = true` on the HookSystem instance (`hooks.trace = true`; via the `--hook-trace` CLI flag, `HOTDOG_HOOK_TRACE=1` env, or `hook_trace: true` config) to log each handler invocation with execution order, source extension, timing, and return value. Output uses `logger.debug()` so it requires `HOTDOG_LOG_LEVEL=debug`. See `docs/agents/debugging.md` for details.

### Extension Loader (`src/core/extensions/extensions.ts`)
Discovers, loads, and manages extensions. Key exports:
- `HOOKS`, `EXTENSION_PROVIDES` — re-exported from hooks.ts
- `ExtensionLoader` class — manages extension lifecycle (load, unload, reload, get, all, has, size)
- `createExtensionLoader(core)` — factory function
- `discoverExtensions(extensionPaths)` — discovers extensions from configured paths
- `discoverExtensionsInDir(dirPath)` — discovers extensions in a single directory
- `getExtensionsToLoad(extensionPaths, extensionAutoload, extensions)` — filters extensions based on config
- `resolveExtensionPath(spec)` — resolves "@extensions" (builtin extensions) or path specs to absolute directories
- `LOAD_ORDER` — constants for extension load ordering (REFRESH: 0, CORE_TOOLS: 1, CLI: 2, DEFAULT: 10)
- `registerExtensionMetadata(configRegistry, cliSubcommandRegistry)` — reads extension.json metadata, auto-registers configSchema defaults
- `extractSchemaDefaults(schema)` — extracts defaults from JSON Schema as config params

### Agent (`src/core/agent.ts`)
Minimal Agent class that runs the LLM loop and delegates behavior to hooks. Key features:
- Constructor takes `options` object: `hooks`, `toolRegistry`, `llmClient`, `model`, `maxIterations`, `contextLimit`, `hideTools`, `hideThinking`, `showTokenUse`, `sink`, `modelRegistry`, `profileName`, `profileBody`, `systemPromptTemplate` (loaded template text from the resolved config), `stream`, `config`, `sessionId`, `abortSignal`, `toolWhitelist`, `commandRegistry`, `enqueueCallback`
- `run(userInput)` — main iteration loop: add user message → build messages → LLM call → process stream → execute tools → repeat
- `ensureSystemPrompt()` — builds system prompt via hooks (extensions contribute)
- `executeCommand(cmd)` — executes commands
- `cancel()` — cancels the running agent loop
- Properties: `model` (setter emits `MODEL_CHANGE`, clears tool defs and system prompt cache), `context` (`ContextManager`), `isRestoring`, `iterationCount`, `sessionId`, `cancelled`, `hideTools`, `hideThinking`, `llmClient`, `reasoningEffort`, `steeringQueue`, `commandRegistry`, `enqueueCallback`
- Task agent support: `abortSignal`, `toolWhitelist`, `steeringQueue`
- `enqueue(text)` — enqueue a message on the owning MessageBus
- `steer(content)` — in-core steering seam: queue a steering message, drained as a user message before every LLM call (mid-turn injection). User submission goes through `MessageBus.enqueue(..., { steering: true })`, which runs the INPUT pipeline first; task follow-ups use this seam directly. Nothing parks: with no run in flight (and a host bus wired) `steer()` hands straight to the host queue instead, and items the run never drained (submitted after its final drain, e.g. during the last response's streaming) are taken at run end via `takeUndeliveredSteering()` — the bus re-queues them as a normal turn

### Commands (`src/core/commands.ts`)
Command parsing — commands are the abstract concept, slash commands (/cmd) are one UI implementation. Key exports:
- `Command` const object (string values): `Command.Help`, `Command.Quit`, `Command.Redraw`, `Command.Clear`, `Command.Tools`, `Command.Thinking`, `Command.Tokens`, `Command.Regenerate`, `Command.Reasoning`, `Command.Sessions`, `Command.Attach`, `Command.Detach`, `Command.Switch`, `Command.Undo`, `Command.Rewind`, `Command.Fork`, `Command.Fence`, `Command.Unknown`
- `parseCommand(cmd, registry)` — parses raw command string into typed command object

### Session Management (`src/core/session/index.ts`)
- `SessionStore` — holds agents keyed by session ID (addAgent, getAgent, removeAgent, agents, size)
- `SessionManager` — manages session lifecycle (create, swap, getAgent, switchSession, serialize)
- `SessionManager.create(options)` — static factory that builds initial agent

### Registries (`src/core/extensions/registries.ts`)
Separate registries for agent commands and CLI subcommands. Key exports:
- `AgentCommandRegistry` — agent-level commands (e.g., /compact, /model). Supports `match()` for custom pattern matching and `isUiCommand` flag.
- `CliSubcommandRegistry` — CLI subcommands (e.g., `hotdog info`, `hotdog sessions`). Supports metadata merging (extension.json placeholder → handler attachment).
- `createCommandRegistry()` — factory for agent command registry
- `createSubcommandRegistry()` — factory for CLI subcommand registry
- Common methods: `register()`, `has()`, `names()`, `get()`, `all()`, `generateHelpText()`
- Agent-only: `match(cmd)` — pattern matching for custom commands

### Tool Registry (`src/core/extensions/tool-registry.ts`)
Tool registry and common utilities. Key exports:
- `ToolRegistry` — stores tools by name, provides lookup, serialization, and `getToolDefs()` accessor (both `getToolDef()` and `getToolDefs()` are cached; `register()`/`remove()`/`removeAll()`/`clear()`/`clearToolDefs()` invalidate)
- `createToolRegistry()` — factory function
- Methods: `register()`, `get()`, `has()`, `getMetadata()`, `getAll()`, `getAllWithMetadata()`, `getToolDefs()`, `getToolDef(name)`, `clearToolDefs()`, `remove(name)`, `removeAll(names)`, `clear()`, `filter()`, `filterByDifficulty()`, `filterBySideEffects()`, `filterByMetadata()`, `validateToolArgs()`
- `ToolMetadata` — per-tool characteristics `{ sideEffects, difficulty }`; required on every tool and used by `filterByMetadata()` (sandbox mode / difficulty-based hiding)

### Tool Context (`src/core/extensions/tool-context.ts`)
Shared context container for tool execution. Backed by a Map. Extensions mount objects via `AGENT_TOOL_CONTEXT` hook so tools can access them during execution. Key exports:
- `ToolContext` class — `set(key, value)`, `get(key)`, `has(key)`, `delete(key)`, `keys()`, `mount(data)`, `toJSON()`

### Service Registry (`src/core/extensions/service-registry.ts`)
Maps abstract interface names to implementations. Extensions declare services via `extension.json` `services`/`requires` fields. Key exports:
- `ServiceRegistry` class — `register(name, implementation)`, `get(name)`, `has(name)`, `names()`, `checkContract(name, expectedMethods)`
- `createServiceRegistry()` — factory function
- Extensions register services via the `SERVICES_REGISTER` hook, which fires synchronously during `ExtensionLoader.load()` so services are available to downstream extensions.

### Wire Seams (`src/core/extensions/wire-format.ts`, `src/core/extensions/role-mapping.ts`)
Two pluggable, independently selected seams sit between the LlmClient and the serializer. Core ships no implementations for either; the built-ins come from autoloaded extensions, and selection is by registry name (model -> provider -> global default). Extensions see them as `core.wireFormatRegistry` / `core.roleMappingRegistry`.
- `WireFormat` -- the session's PRESENTATION protocol for harness structure: `renderToolResult`, `renderFileInclude`, `renderSystemNotice`, plus `markers` feeding the mangler union (framing protection travels with the format). Default name `"xml"` (core.config.json); shape registered by `extensions/wire-format-xml`. A configured name nothing registers is a config error at request build; with no format resolved at all, any wrapper part meeting the wire throws -- never a silent fallback.
- `RoleMapping` -- where internal roles RIDE on the wire (the internal `harness` role as `"user"` or `"developer"`; everything else maps to itself). A backend-compatibility concern, deliberately separate from presentation: one provider can front ten models with ten different expectations. Default name `"system-first"` (core.config.json); both built-ins registered by `extensions/role-mapping-default`. An unregistered name is a config error at request build; with no mapping resolved at all, serializing any message throws -- never a guessed convention.

### Tool Utilities (`src/core/extensions/tool-utils.ts`)
Tool definition helpers and utilities. Key exports:
- `ToolResult` — structured result with `output`, `error`, `hint`, `metadata`, `success`, `images`. Static constructors: `ok(output)`, `err(message)`, `from({...})`
- `toolDef(name, description, parameters)` — creates OpenAI function-calling schema
- `param(typeName, description, extra)` — creates parameter definition with JSON Schema fields
- `toolResult(result, toolName)` — builds a tool-result PART (`ToolResultPart` in `context/wrappers.ts`), never text: the session's WireFormat shapes it at the wire
- `formatToolResult(result, toolName, success, hint?)` — the executor's seam; duck-types `ToolResult.toApiContent()`, else builds the part
- `truncateOutput(text, maxLines)` — truncates output
- `generateDiff(oldText, newText, maxLines)` — simple unified diff
- `parseToolInput(input)` — safer argument parsing returning null on failure
- `defaultCallDisplay(input, templateFn, options)` — default display formatter for tools
- `ToolContext` — context object for tool execution (defined in `src/core/extensions/tool-context.ts`)

### File Utilities (`src/utils/file-utils.ts`)
File I/O and path resolution helpers. Key exports:
- `writeFileWithParents(filePath, content)` — writes file with parent dirs
- `parseFrontMatter(content)` — extracts YAML front matter from markdown
- `loadAspects(aspectNames, aspectsDir)` — loads aspect files from a directory
- `validateNameable(name, label, dirName)` — validates nameable entity names

### Logger (`src/utils/logger.ts`)
Centralized, swappable logging via the hook system. Singleton pattern with pre-init buffering. Key exports:
- `logger` — singleton with `debug()`, `info()`, `warn()`, `error()` methods
- `initializeLogger({ hooks, minLevel, target })` — bootstrap initialization
- `resolveLogLevel(configLevel)` — resolves level from `HOTDOG_LOG_LEVEL` env or config
- `resolveLogTarget(configTarget)` — resolves target from `HOTDOG_LOG_TARGET` env or config (`stderr`, `stdout`, `none`)
- `LOG_LEVELS` — `{ debug: 0, info: 1, warn: 2, error: 3 }`

### Template Engine (`src/utils/render.ts`)
Tera-like template engine supporting `{{ vars }}`, `{% if %}`, `{% for %}`, filters (`|trim`, `|length`, `|default`), and block tags. Key exports:
- `render(template, context, cache)` — renders template string with context
- `compile(template)` — compiles template into render function

### System Prompt (`src/core/context/system-prompt.ts`)
System prompt building. Key exports:
- `buildSystemPrompt(body, model, profileName, chunks, template?)` — builds full system prompt from chunks contributed by extensions via `SYSTEM_PROMPT_BUILD` hook. `template` is the loaded template **text**; when omitted it is loaded from the config dir via `initSystemPromptTemplate()` (standalone callers only — the agent pipeline always passes the resolved template)
- `collectSystemPromptChunks(results)` — collects and sorts system prompt chunks from hook results
- `SystemPromptBuilder` class — manages system prompt lifecycle with caching (`build()`, `ensureBuilt()`, `getPrompt()`, `clear()`). Constructor takes the loaded template **text** (not a path); it is passed in from the resolved config

There is no process-wide template cache: the resolved template travels explicitly (buildConfig → `AgentOptions.systemPromptTemplate` → `ContextManager` → `SystemPromptBuilder`).

**Note**: `loadAspects()` lives in `src/utils/file-utils.ts` and `loadAgentsMd()` lives in `src/extensions/agents-md/index.ts` — neither is in this file.

### Context Manager (`src/core/context/context-manager.ts`)
Composes `MessageLog`, `TokenTracker`, and `SystemPromptBuilder` behind a single interface held by the agent as `agent.context`. Key methods: `addMessage()`, `getMessages()`, `replaceMessages()`, `clear()`, `getSystem()`/`getNonSystem()`, `getSystemPrompt()`, `clearSystemPrompt()`, `ensureSystemPrompt()`, `recordUsage()`, `getTokenUsage()`, `estimateTokens()`, `buildForLlmCall()`. `createContextManager(template?)` — factory (template is the loaded template text).

### Command Handlers (`src/core/command-handlers.ts`)
Built-in command handler implementations for core commands. Extracted from `agent.ts` so the agent only does generic dispatch. Key exports:
- `CORE_COMMAND_HANDLERS` — Record of Command values to `{ handler, description, mutatesSession }`: `handleClear`, `handleQuit`, `handleHelp`, `handleRedraw`, `handleTokens`, `handleTools`, `handleThinking`, `handleRegenerate`, `handleUndo`, `handleRewind`, `handleFork`, `handleFence`, `handleReasoning`
- Each handler is `(agent, value, cmd) => { content?, error? }`

### Tool Executor (`src/core/tool-executor.ts`)
Runs the full tool call pipeline (TOOL_BEFORE_EXECUTE → AGENT_TOOL_CONTEXT → TOOL_CALL gate → validate → execute → TOOL_AFTER_EXECUTE → TOOL_RESULT → TOOL_METRICS); the notify hooks in this chain are awaited, so context mounts (even from async handlers) are complete before the gate runs and before `tool.execute()` — the gate payload carries the `toolCtx` so an approval-style handler can prompt through it. Extracted from Agent so tool execution is testable independently. Key exports:
- `ToolExecutor` class — manages the tool execution pipeline
- `createToolExecutor(deps)` — factory function
- `ToolExecutorDeps` — dependency interface (toolRegistry, hooks, emitOutput, workspaceRoots, maxRetries, toolRetryDelay, isRestoring, agent, runSignal, toolExec/toolExecLink/toolExecConfig)
- `ToolCall` — typed tool call object

The execute site is the plane's one fork: with `toolExec: "worker"` a tool tagged `execution: "worker"` is dispatched through the `ToolExecLink` (`src/core/tool-exec-broker.ts`) into a pooled runner (the layout's `RUNNER_ENTRY`: `src/workers/tool-exec-dynamic.ts`) instead of running in-process; untagged tools and inline mode take today's path. Tagging a tool means shipping its `WIRE_TOOL_FACTORIES` entry beside it (frame-pinned scalars via `reqWireNum`); the tagged set today is `bash`, `read`, `grep`, `find`, `project_info`, pinned by `tests/core/tool-exec-plane.test.ts` and the wire-plane e2e's exact `collected` list. The write tools (`overwrite`, `append`, `edit`) stay inline on purpose -- their ARGS carry unbounded file content and invoke frames are byte-capped too, with no honest partial shape for a truncated write -- and `explore` stays inline because its sub-agent needs provider keys and harness services the scrubbed plane does not have. The runner caps every answer against `MAX_FRAME_BYTES` BEFORE serializing it (`capWireResult`/`capWireError`, reported in the result itself), so a legal huge result truncates honestly instead of overflowing the decoder and killing its pool entry. The runner entry ships zero static imports from `@extensions/*`: which modules it may load arrives over the wire as descriptors (tool name + module file URL + factory-export name, `WireToolDescriptor`), collected from each loaded extension's `WIRE_TOOL_FACTORIES` export beside its `create()` (captured by the loader, handed over by the agent factory), shipped to the broker child as a `register` frame at every broker spawn, and replayed by the child as the first frame to every runner; the runner dynamic-imports lazily on first use and refuses any descriptor that is not a `file:` URL under `PROJECT_ROOT` (the broker is the trusted host; that check is the belt against forged frames, not the containment boundary). The runner entry is read at each broker-child boot, so this activates on daemon restart. `runSignal` is the run-lifetime cancellation signal (`Agent.cancel()`): a worker call races it and sends a cancel frame, an inline call gets it on the tool context as `abortSignal`, so long-running tools interrupt either way. Frames, error/result serialization and the crash vocabulary (`executor-died` → `[tool-exec crashed]`) live in `src/core/tool-exec-protocol.ts`. The fence is argv: the supervisor computes a jail plan per (session, class, roots) tuple with `planFor()` (`src/utils/exec-plan.ts`, shared probe-and-degrade with the evals harness) over a scratch dir that is ONE per session (shared by every plan tuple of that session; `dropSession` replans a fresh one), rides it on the invoke/warm frame as `{id, prefix}`, and the broker prepends it verbatim at entry spawn (`bwrap <plan> -- bun <runner>`); a fence-id change replaces the entry, a probe failure spawns plain and is reported by `execFenceDisplay()`.

### Token Tracker (`src/core/token-tracker.ts`)
Accumulates session token usage and tracks last-reported values. Key exports:
- `TokenTracker` class — `record(rawUsage, onRecorded?)`, `getUsage()`, `clear()`
- `TokenUsage` — `{ turns, sessionPromptTokens, sessionCachedTokens, sessionCompletionTokens, sessionTotalTokens, promptTokens?, cachedTokens?, completionTokens?, totalTokens? }`

### Error Handling (`src/core/error.ts`)
Centralized error formatting. Key exports:
- `EXPECTED_ERROR_TYPES` — Set of expected error types (cancelled, http, api, timeout, invalid_response, cli, tool, config)
- `isExpectedError(err)` — checks if error is expected vs unexpected
- `formatError(err)` — formats error (expected: message only; unexpected: message + stack)

### Output Events (`src/core/context/output.ts`)
Output event types and OutputSink base class. Key exports:
- `OUTPUT_EVENT` — enum with 18 event types (USER_MESSAGE, ASSISTANT_MESSAGE, THINKING, TOOL_CALL, TOOL_RESULT, COMPACTING, COMMAND_RESULT, QUESTION, STREAMING_CHUNK, STREAMING_REASONING_CHUNK, TASK_PROGRESS, TOKEN_USAGE, COMPACTION_RESULT, SESSION_STATE, SYSTEM_MESSAGE, QUEUE_UPDATE, TOOL_CALL_DELTA, STREAM_RESET)
- `EVENT_HANDLERS` — maps event types to handler method names on OutputSink
- `OutputSink` — base class with `emit()` plus convenience methods
- `NoopSink` — no-op implementation for testing

### Messages (`src/core/context/message.ts`)
Message types and message log. Key exports:
- `Message` — conversation message with `role`, `content`, `reasoningContent`, `toolCalls`, `toolCallId`, `images` (optional array of `{ type, mimeType, data }`)
- Accepts both camelCase (API/JS) and snake_case (JSON/log files) field names
- `contentToText()` — plain-text form of a content value; flattens part arrays (text/untrusted parts, wrapper parts rendered at rest, images dropped)
- `context/wrappers.ts` — semantic wrapper parts (`file-include`, `system-notice`, `tool-result`). `isWrapperPart()` / `isToolResultPart()`. Two render modes: `renderWrapperForWire(part, mangler, format)` (the wire serializer is the only render + mangle point: fields mangle per the type's trust spec -- file-include: path + content; system-notice: none; tool-result: every tool-authored field -- then the session's WireFormat emits the framing) and `renderWrapperAtRest(part)` (context, logs, hooks, UI: every wrapper passes through as JSON DATA; display consumers compose their own prose, see `utils/tool-content.ts`). Core ships NO markup: serializing any wrapper without a resolved WireFormat throws. Wrapper parts are harness-generated only -- the bus queue flattens parts arrays arriving without harness provenance

### Input (`src/core/context/input.ts`)
Question/answer collection, decoupled from the question tool so each UI (CLI, web, etc.) provides its own implementation. Key exports:
- `QuestionDef` — shape of a question passed to `collectAnswers()`
- `NoopInput` — no-op input implementation (non-interactive modes: CI, pipes, one-shot)

### Channel (`src/core/channel.ts`)
Abstract UI connection. A `Channel` attaches to one or more sessions via a `SessionManager`, routes text input and `/`-prefixed commands, and handles channel-level commands locally (`quit`, `help`, `sessions`, `attach`, `detach`, `switch`) before forwarding the rest to the current session's agent. UI extensions implement the abstract `write()`, `read()`, and subscription methods.

### Completion (`src/core/completion.ts`)
Tab-completion service. Completion providers register matchers + handlers; when a completion is requested, matching handlers run (async, with timeout) and results are merged for the UI. Reusable across UIs (CLI, web).

### LLM Client (`src/core/llm-client/`)
- `client.ts` — `LlmClient` with streaming, cancellation, retry support. Keeps only transport concerns (retry, timeout, cancellation) and delegates backend-specific work to the resolved LlmProtocol. For streaming, the retry unit is the request **plus full stream consumption** (a half-read SSE body cannot be resumed): a mid-stream network failure re-issues the whole request and the client emits a `reset` StreamEvent so consumers discard the failed attempt's partial output (see `StreamEvent` in `client.ts` and the `reset` case in `StreamProcessor.process`). The per-attempt timeout stays on `hotdogFetch`'s independent `AbortSignal.timeout`; the shared abort controller is reserved for user cancellation, which never retries.
- `protocol.ts` — `LlmProtocol` interface + `LlmProtocolRegistry`. A protocol owns everything backend-specific: request building, auth headers, response stream parsing, health checks, model listing. `LlmClient` resolves a protocol per model via the model → provider → default chain
- `openai-protocol.ts` — the built-in default protocol (OpenAI chat completions: Bearer auth, `data:` SSE). Lives in core because it is the zero-config default
- `serialize.ts` — wire serialization of internal `Message`s to the OpenAI-compatible wire shape, per-model chat-template format (system-first vs developer), including provenance-based marker mangling at the wire boundary and rendering of semantic wrapper parts (file-include, system-notice) via `context/wrappers.ts`
- `retry.ts` — retry classification: `shouldRetryLlmError(e, attempt, maxRetries)` (http/timeout always transient; api only on retryable status; cancelled never). The retry wait is the shared `sleep(ms, signal?)` (`@utils/promise.ts`, aborts early on user cancellation, detaches its listener when done). `LlmClient.chatStreamCancellable` drives its own backoff loop with these. `maxRetries` counts retries *after* the initial attempt (total attempts = `1 + maxRetries`); `0`/negative means one attempt, no retries. `ToolExecutor` uses the same convention.
- `stream-processor.ts` — `StreamProcessor` accumulates streamed content/reasoning/tool calls into a `StreamResult`. On a `reset` event it clears the assembly AND replay buffers, then fires `StreamCallbacks.onReset` (last, so display sinks wake to already-clean state) -- the seam every live surface uses to drop the failed attempt's fragments (`stream_reset` OutputEvent → `CliOutputSink`, the split bridge's frame rows, and the additive `streamReset` S2C for browsers).
- `LlmError` class (with `Http`, `Api`, `Timeout`, `Cancelled`, `InvalidResponse` static constructors) is defined in `src/core/error.ts`

### Session (`src/core/session/`)
- `session-log.ts` — Session log reading/replaying (JSONL format). Key exports: `readSessionEntries()`, `sessionExists()`, `replayEntriesIntoContext()` (returns `{ replayed, pendingQuestions }` -- unanswered question_asked records replay HELD, not synthesized; each carry an explicit `kind`/`approvalVerdict`/`server` classification while ordinary questions stay unmarked), `dataDir()`, `joinDataDir()`, `sessionsDir()`, `sessionPath()`, `LOG_SOURCE` constants including the durability records `TOOL_STARTED`, `QUESTION_ASKED`, and `APPROVAL`. Dir layout: data dir (default `~/.cache/hotdog`, overridable via `HOTDOG_DATA_DIR`, env-only because schema computes resolve during config load) holds `sessions/` (logs; `HOTDOG_SESSIONS_DIR` overrides it directly), plus `workflows/` and `task-lanes/` via the `joinDataDir` schema compute
- `held-calls.ts` — The one resume action for non-question holds (`PendingQuestion` from session-log): approval holds resolve by latest durable verdict (deny -> blocked result, allow + no `tool_started` -> execute through the gate/executor honouring the durable approval, allow + `tool_started` -> outcome-unknown left to replay synthesis, no verdict -> re-present through the gate), and elicitation holds write an honest interrupted error result. Ordinary questions are left to the caller's existing question UI.
- `task-manager.ts` — `TaskManager` manages background task agents: the task registry (status writes, observer notifications, terminal-record eviction), spawn + id-reservation, completion/question delivery, interrupts, and the worker-session report (`onWorkerSessionStarted` host seam, fired at agent build so the websocket session book gets the worker's row; see the websocket extension below). Key exports: `TaskManager` (spawnTask, taskStatus, sendFollowUp, interruptTask, activeTasks, taskCounts, progressMessage). Task agents get a silent inline sink (no UI output) and report results via `onTaskComplete`. Split into three collaborating modules, all constructed by the manager:
- `task-types.ts` — shared task types and constants: `TASK_STATUS` (RUNNING, QUEUED, COMPLETED, FAILED, CANCELLED), `TaskStatus`, `MAX_TERMINAL_TASKS`, `TaskInfo`, `TaskObserverEvent`/`TaskObserver`, `TurnResult`, `TaskCompletion`, `TurnPrompt`, `TaskHandle` (status, interrupt, done), `TaskResultBus`, `TaskManagerSessionManager`, `SpawnTaskOptions`, `TaskManagerOptions`/`TaskManagerRequiredOptions`, `TaskEntry`, `SpawnPlan`.
- `task-scheduler.ts` — `TaskScheduler` owns provider-lane placement and admission: per-lane caps, cross-process slot ledger + retry timer, health-based candidate filtering, spawn planning (`planSpawn`/warm placement), and the `admit()` scan that starts queued tasks and grants waiting warm turns. Talks back to the manager through a small env interface (`tasks()`, `sessionManager()`).
- `task-execution.ts` — `TaskExecution` runs a started task's agent turns: agent build (`launch`), one-turn drive with provider health notes, parked-task accounting, and `finalizeTurn` (status, agent release, lane free, settle). Talks back through an env interface (`setStatus`, `notifyTask`, `buildAgent`, `scheduler`).
- `message-bus.ts` — `MessageBus` owns the agent run loop. Drains messages sequentially through `agent.run()`. Provides input preprocessing via `INPUT` hook (shared by the run loop and mid-run steering delivery). Queue-boundary rule: parts arrays enqueued without harness provenance are flattened to plain text (wrapper parts render with real tags at the wire, so only harness producers may carry parts). Key exports: `MessageBus` (enqueue, cancel, isIdle, run, runUntilCancelled, executeCommand). `enqueue(content, { source, steering })` is the single submission point: a `steering` item during an active run passes the INPUT pipeline then hands to the agent's steering queue (reaches the model before the next LLM call, never between a tool call and its results); when idle it falls through to the normal queue. Steering handoff: after every run the bus takes `agent.takeUndeliveredSteering()` -- items that arrived after the run's final drain, which no LLM call would ever inject -- and re-queues them as normal turns marked `piped` (the INPUT pipeline already ran at submission; a second pass would double-transform), settling the queue chip at the handoff

### Marker Mangler (`src/core/marker-mangler.ts`)
Randomly aliases protected marker names (tool call actions, internal markers) to per-session aliases so crafted input cannot trigger special behavior (prompt injection defense). Mangling is applied at the wire: `escape()` before serialization in `src/core/llm-client/serialize.ts`. `unescape()` runs once on the **assembled** response (not per SSE delta, since an alias can straddle a delta boundary): `StreamProcessor.process()` for the agent stream and the compaction extension for its summary. Stream events carry raw wire content. Key exports: `CORE_PROTECTED_PREFIXES` constant and `MarkerMangler` class with `escape()`, `unescape()`, `addPrefixes()`, `protectedPrefixes()`.

### Spoof Neutralizer (`src/utils/spoof.ts`)
Protects the HUMAN's eyes where the mangler protects the model's. `neutralizeSpoofing(text)` replaces every spoofing code point (bidi controls U+202A..U+202E, isolates U+2066..U+2069, zero-widths, BOM, C0/C1 controls incl. ESC -- terminal control sequences are spoofing vectors where Unicode isn't) with a visible `[U+XXXX]` token and counts it; never silently stripped. `spoofSafe(text)` is the text-only convenience. INVARIANT: neutralize at RENDER, never at storage -- the session log keeps original bytes (audit), every human-facing surface neutralizes. Applied at one choke per surface: `CliOutputSink` tool-call/question display, `ui-interactive-cli` collectAnswers prompts, `user-gate` approval prompt composition, webui `sanitize()`. Idempotent (tokens are pure ASCII), so stacked choke points are harmless.

### Utilities (`src/utils/`)
- `file-utils.ts` — `parseFrontMatter(content)`, `validateNameable(name, label, dirName)`
- `token-estimate.ts` — `estimateMessageTokens(msg)`, `estimateContextTokens(messages)`: chars/4 token heuristic shared by core (`ContextManager.estimateTokens()`) and the compaction extension (which re-exports them)
- `workspace.ts` — multi-root `Workspace` class: escape-safe path resolution against `workspace.paths` roots (rejects traversal and symlink escapes), plus a path-component denylist driven by the `workspace.deny` config key (default in core.config.json: `.ssh`, `.config`, `.git`, `.aws`, `.azure`, `.docker`, `.gnupg`, `.kube`, `.*profile`, `.*rc`, `*.local*`, `.env*` with gitignore-style `!` negations; a root sitting at/below a denied level is exempt from that rule; `DEFAULT_DENY_PATTERNS` is the standalone-construction fallback), used by all file tools. `expandWorkspacePaths()` resolves raw config entries (tilde, globs via `Bun.Glob`, existence checks) into concrete absolute roots at config time
- `diff.ts` — the diff algorithm behind every `kind: "diff"` display part: `computeDiffLines(old, new, maxLines?, fileStartLine?)` (prefix/suffix trim, two-gutter line numbers, per-side cap whose `info` placeholders carry an `elided` count), `addOnlyDiffLines(body, addStart?, maxLines?)` (a write's pure-add rail), `diffStat(lines)`. Zero-dep and shared by the webui gutters and the terminal; coloring and elision wording are sink policy
- `objects.ts` — `deepMerge(...sources)`
- `render.ts` — Template engine with `{{ vars }}`, `{% if %}`, `{% for %}`, filters
- `jsx/` — Zero-dependency JSX runtime (element factory, `renderToString` SSR, keyed-diff `mount` for the browser; tsconfig `jsxImportSource: "@utils/jsx"`). See `docs/agents/jsx.md`
- `reactive-state.ts` — `reactiveState<T>(initial)` tiny reactive atom returning a getter/setter callable with `.effect(fn)`; pairs with `jsx` `mount()` for UI updates
- `json-schema.ts` — `validate()`, `validateParams()`, `formatValidationErrors()`
- `sse-parser.ts` — incremental SSE stream parser (used by `openai-protocol.ts`)
- `md-parser.ts` — Markdown parser for LLM output formatting. Key exports: `parseMarkdown(markdown)` — parse complete markdown to `MdDocument` tree; `StreamingMdParser` — incremental/streaming parser with `feed()`, `finalize()`, `reset()`; `createStreamingParser()` — factory; `mdTreeToPlainText(tree)` — flatten tree to plain text; `walkTree(tree, callback)` — tree walker; Block types: `MdHeading`, `MdParagraph`, `MdCodeBlock`, `MdList`, `MdBlockquote`, `MdHorizontalRule`, `MdThematicBreak`; Inline types: `MdText`, `MdBold`, `MdItalic`, `MdStrikethrough`, `MdInlineCode`, `MdLink`, `MdImage`

### CLI Utilities (`src/utils/cli/`)
- `cli.ts` — `CliOutputSink` class: formatting + color emission, extends `OutputSink`; the `{}` templaters (`formatToolCall`, `formatToolResult`, `formatThinking`) substitute through one positional pass with a literal replacement (no `$&`/`` $` ``/`$'`/`$$` token expansion, no re-scan of substituted text), and the diff posture is taken only on an attested success (`toolContentSuccess`). Key exports: `formatCompacting()`, `formatToolCall()`, `formatToolResult()`, `formatTokenUsage()`, `formatThinking()`, `formatTaskProgress()`, `CliOutputSink`
- `colors.ts` — Color palettes, ANSI helpers, theme resolution. Key exports: `ColorPalette`, `resolvePalette()`, `applyThinking()`, `applyToolCall()`, `applyToolResult()`, `applyFinalResponse()`, `applyCompacting()`, `applyProgress()`
- `diff-render.ts` — the terminal posture for a declared `kind: "diff"` part: `resolveCliDiff(display, args, {failed, startLine, maxLines})` picks the first renderable part (or `null` = generic posture), `renderCliDiff(view, {palette, indent, label})` paints the block (path+stat header, gutter, one elision line, spoof-neutralized rows; no palette = plain text, which is what the user-gate prompt uses). Write-once-scrollback caps:  `CLI_MAX_DIFF_LINES` (20 rows per side) and `CLI_MAX_DIFF_ROW_RUNES` (400 runes per row, marked `... +N chars`); the header stat counts the shown rows

## Extensions (`src/extensions/`)

All features live as extensions that plug into the core via hooks. Extensions are auto-discovered from configured paths.

### Extension Anatomy
Each extension has:
- `index.ts` — entry point with `create(core, options)` function
- `extension.json` — metadata file with `provides` array (e.g., `["cli:subcommands"]`)

### Extension Loading
1. **Static metadata discovery** — `registerExtensionMetadata()` reads `extension.json` files without loading any extension code. This enables `--help`, subcommand discovery, and config defaults to work immediately.
2. **CLI arg parsing** — `parseArgs()` uses the registered CLI flags and subcommand names.
3. **Config resolution** — `buildConfig()` resolves all config values.
4. **Extension loading** — `loadExtensions()` loads all extensions in dependency order. Extensions register tools via `HOOKS.TOOLS_REGISTER`, CLI subcommands via `HOOKS.CLI_SUBCOMMANDS_REGISTER`, and contribute to the system prompt via `HOOKS.SYSTEM_PROMPT_BUILD`.

### Built-in Extensions

| Extension | Purpose |
|-----------|---------|
| `core-tools` | Core tools: overwrite, append, read, edit, grep, find, explore (disabled), project_info |
| `bash-tool` | Bash tool -- execute shell commands |
| `fetch-tool` | Fetch tool -- make HTTP requests |
| `question-tool` | Question tool -- ask interactive questions |
| `model-switch` | Model switching tool + `/model` slash commands |
| `profile-switch` | List and switch profiles at runtime via the `/profile` slash command |
| `compaction` | Compaction strategies: pass-the-baton, summarize, summarize-short, drop, token-aware, trim |
| `mcp-client` | MCP server connections (HTTP + stdio); server-initiated elicitations bridge onto the question seam (`elicitation.ts`) |
| `skills` | Skills discovery and loading |
| `prompts` | Prompt template loading |
| `session-log` | JSONL session logging |
| `ui-session-review-cli` | `sessions` CLI subcommand (show, delete, cleanup) + `review` tool |
| `ui-info-cli` | Info, show-prompt, and profiles CLI subcommands |
| `ui-one-shot` | One-shot prompt mode (`-p`/`--prompt` flag, `prompt` subcommand) |
| `ui-rpc` | Machine interface: `hotdog rpc` subcommand (versioned JSONL records over stdin/stdout) |
| `ui-interactive-cli` | Interactive CLI session with readline loop |
| `subagents` | Subagent tools for task delegation (manager-only) |
| `workflows` | Multi-agent workflow (DAG) artifacts from `*.workflow.yaml` graphs: `workflow validate|render|run|list|status|reconcile|cancel` CLI, manager tools (`workflow_validate`/`dispatch`/`status`/`followup`/`control` -- control retires ownerless interrupted runs (`skip`), re-dispatches them (`resume`), and cancels in-process runs/nodes (`cancel`); run outcomes: succeeded/failed/cancelled/skipped), and `/workflow` + `/followup` slash commands. Node workers (and judges) also get the `submit` tool -- the one write path into the run dir they are guaranteed: the dir is bound harness-side at spawn (`SpawnTaskOptions.runDir` -> worker `agent.config.workflowRunDir`), never a model parameter; `submit(filename, content)` jails the filename to the run dir (absolute paths, `..` segments and symlink escapes refused), caps content at 10MB, and writes atomically, replacing any previous submission with a fresh file (the gate's mtime check accepts a resubmit). The tool is `pinned` and stripped from every non-worker request, so read-only-profile nodes (e.g. an `explorer` whitelist with no file-write tools) can satisfy their accept files and verdict via `submit` instead of running to completion and failing the freshness gate. Built on `TaskManager` |
| `agents-md` | Loads AGENTS.md and contributes Project Context section |
| `aspects` | Loads aspect files and contributes Guidelines section |
| `environment` | Contributes Environment section to system prompt |
| `file-attachment` | Expands @filepath references in user input to file contents |
| `handoff-tool` | Plan-execute handoff tool — clears context and restarts with a prepared plan |
| `loop` | `/loop` slash command — repeatedly run a prompt until cancelled |
| `loop-detect` | Detects stuck tool-call loops (identical repeats, ping-pong) and escalates: nudge, stronger nudge, stop the run |
| `web-search` | Web search tool — search the web for information |
| `websocket` | WebSocket server for agent session management — core backend utility for UI extensions |
| `webui` | Web UI for agent interaction — login, chat, session management |
| `user-gate` | Tool-call approvals (`userGate` config, on by default): `TOOL_CALL` gate handler — allow / deny / ask via the question input seam |
| `tool-call-repair` | Repairs malformed Hermes/ChatML tool calls leaked into text by local backends (`toolCallRepair` config): `PROVIDER_RESPONSE` pipeline handler — fail-closed grammar recovers the call and the agent loop executes it |
| `wire-format-xml` | Registers the built-in `"xml"` WireFormat (harness wrapper markup) |
| `role-mapping-default` | Registers the built-in `"system-first"` and `"developer"` RoleMappings (wire roles for the `harness` role) |
| `string-length` | `string_length` tool — measure a string in utf16/codepoints/bytes/graphemes/words/lines |
| `cron` | Scheduled prompts: the manager-only `cron` tool (schedule/list/get/delete/rename/run); a 1s tick fires due tasks as worker sessions (a spawn through the subagent/task-manager seam, under the resolved profile, result routed nowhere), with per-fire claim files, a debt ledger for missed runs, and `HOTDOG_CRON_DISABLE` as a live kill switch. Publishes its panel adapter as the `cron` service (the websocket seam's contract); `hotdog cron`, `/cron` and the webui panel are thin surfaces over it |

### The websocket extension (`src/extensions/websocket/`)
Split along two seams behind one facade, so a session row never implies a socket and a socket never implies a session:
- `session-registry.ts` — `SessionRegistry`, the facade every handler imports, delegating to the two collaborators below. Transitional by design: it shrinks as handlers migrate and dies with the last delegator.
- `agent-sessions.ts` — `AgentSessions`, the session book: rows keyed by `sessionId` with a birth attribute (absent reads interactive; `"worker"` is a task-agent session), the interactive projection (`list()`/`size`, worker rows excluded -- the SESSIONS payload and the fallback attach can never see one), the pending-question badge, the sidebar mirrors, and the idle sweep. Question policy is NOT stored per row: it resolves at question-armed time (`server.ts` `getPolicy`, reading the live row and the live config block). Worker rows are book-only: they never enter the private `SessionManager` (no bus, no run loop -- `getBus(workerSid)` stays undefined, keeping the manager-side oracle honest).
- `channel-hub.ts` — `ChannelHub`, the observer-attach transport: connections, the pending-auth reaper, channels, `broadcast`/`broadcastExcept`/`broadcastScoped`, worker-scoped `publish`, and `channelCount` (the live-tail producer gates on it first, so an unwatched worker pays nothing).
- Worker-row lifecycle: born through the `TaskManager` host seam `onWorkerSessionStarted` (the `recordAgentSession` site, before the first turn; the row holds a `getAgent()` ACCESSOR that goes null when `finalizeTurn` releases the agent, so a terminal row never pins a dead context), released at the task's terminal event (`releaseWorker` + the question bridge's `dropSession` -- frames stop, watcher channels are NOT force-closed). The idle sweep never reclaims a RUNNING worker row at zero clients (an unwatched worker is the normal state; the client metric is an interactive-sessions policy); a released row sweeps once it holds zero clients, outside the hot-idle exemption.
- `history-window.ts` — the lazy-history seam: one definition of "a page of conversation messages" aligning the cold `LOG_VIEWED` page, the live attach's windowed FULL replay, and `loadOlder` (epoch-relative `oldestIndex` plus the `epochToken` that refuses a page across a mid-socket RESET). The same doctrine over ROWS for the cold sidebar: `LOG_LIST_WINDOW` (50) cuts the `LOGS_LISTED` head (DESCENDING `lastActivityAt`, id DESC tie-break), the FULL frame carries `hasOlder` + the exclusive `olderCursor` + `pinnedLogs`, and `loadOlderLogs` (capped by `MAX_LOG_LIST_PAGE`) pages the RECENT LOGS list from its bottom edge. A worker's transcript is the same story as any session's: windowed replay of the durable log, live tail only while a socket watches.
- `list-gen.ts` + the `LOGS_LISTED` refresh postures — sidebar refresh is DELTA-cost, not a re-fan-out. C2S `listLogs` takes an optional `since` cursor: absent answers the full head frame, present the rows strictly newer than it (`full:false`, complete `pinnedLogs`, no seam fields; more than a window of newer rows falls back to the full head). Every frame stamps a `gen` watermark (`"<bootToken>-<counter>"`): the client applies frames continuing its held gen at +0/+1; a gap or foreign boot token drops the frame and re-attests with one `since`-less `listLogs`. Membership changes push targeted frames — `logRowAdded` (a demoted row), `logRowRemoved` (a cold adoption), `logPins` (the complete pin set, gen-free); transitions with no cheap push site (idle sweep, destructive Delete, failed-attach promote) bump silently and lean on the gap-reattest. One client merge rule (`compareLogRowsDesc`) keeps the held list total DESC, and the paging seam survives every re-sort because `olderCursor` is a value, not a slot.

### Extension Load Order
Extensions are loaded in order: REFRESH (0) → CORE_TOOLS (1) → CLI (2) → DEFAULT (10). CLI extensions are loaded early so their subcommand handlers are registered before dispatch. Core tools load before other extensions that depend on them.

## Data Flow

### Normal Agent Run
```
User input → MessageBus.enqueue() → Agent.run()
  → build messages (hooks: CONTEXT)
  → LLM call (streaming)
  → process stream (content, reasoning, tool calls, usage)
  → emit events to sink
  → execute tool calls (hooks: TOOL_BEFORE_EXECUTE, TOOL_AFTER_EXECUTE, TOOL_CALL, TOOL_RESULT)
  → repeat or return result
```

### Task Delegation
```
Parent agent calls delegate_task()
  → TaskManager.spawnTask(taskId, description, options)
  → Load task profile
  → Create Agent instance with:
    - sink = silent no-op sink (task agents emit nothing to the UI; onTaskComplete routes the final result)
    - toolWhitelist from profile
    - hideTools/hideThinking: true
  → Run agent.run(description) in background
  → On completion: enqueue result on the MessageBus of the session that owns the delegating agent.
    The bus run loop appends it to the manager's context via agent.run(), so it is injected exactly once.
    When no delegating session was captured (or the session manager exposes no getBus, sessionless harnesses),
    the result falls back to a direct context add. If the delegating session no longer has a bus at completion
    time (deleted, or the delegator owns no session entry), the result is dropped with a warning.
```

### Subcommand Dispatch
```
User runs: bun bin/hotdog info
  → parseArgs() detects subcommand
  → CliSubcommandRegistry.get("info") → handler
  → Load config
  → Load all extensions (full hook chain)
  → Execute handler(cli, core)
```
