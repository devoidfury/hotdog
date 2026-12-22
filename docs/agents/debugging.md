# Debugging

## One-Shot Mode (`-p` / `--prompt`)

Run the agent with a single prompt and exit:
```bash
bun bin/hotdog -p "hello"
# or
bun bin/hotdog --prompt "hello"
# or
bun bin/hotdog prompt "hello"
```

## Debug Flags

- **`--config <path>`** (`-f`) — config file path
- **`--config-dir <path>`** (`-d`) — config directory
- **`--loud`** (`-l`) — verbose stderr logging for LLM requests/responses
- **`--json-schema <json|path>`** — one-shot structured output. Passes a JSON Schema (inline or a file path) to a synthetic `structured_output` tool; the first call whose arguments validate ends the run and the payload is printed to stdout as bare JSON (pipeable into `jq`). Exits non-zero if the model finishes without a valid call. The tool is `pinned` (ToolMetadata), so profile tool whitelists/blacklists never filter it out of the request.
- **`--compact-debug`** — write compaction details to `compaction.out.json` (in the sessions dir)
- **`--hook-trace`** — trace hook execution (see below)
- **`--no-log`** — disable JSONL session logging
- **`--tokens`** — show token usage at the end of the session
- **`--show-tools`** — show tool calls (now the default; overrides `hideTools`)
- **`--hide-tools`** — hide tool calls (default: shown)
- **`--show-thinking`** — show thinking output (default: shown)
- **`--hide-thinking`** — hide thinking output
- **`--toolfmt <fmt>`** — custom tool call format string
- **`--tool-output-fmt <fmt>`** — custom tool result format string
- **`--session-id <id>`** (`-s`) — resumable session ID (restores from disk)
- **`--json`** — output in JSON format (for subcommands)
- **`--theme <name>`** — theme (dark, light, monochrome, or file path)
- **`--colors`** / **`--no-colors`** — enable/disable colors
- **`--config-debug`** — show config resolution details (sources and layers)
- **`--preload-skills <names>`** — preload skills by name (comma-separated)
- **`--max-iterations <n>`** — maximum agent loop iterations
- **`--provider <name>`** — override the AI provider
- **`--chat-timeout <secs>`** — timeout for chat/API requests
- **`--system-prompt-template <path>`** — custom system prompt template file
- **`--skills-path <path>`** — skills directory path
- **`--profiles-path <path>`** — profiles directory path
- **`--prompts-path <path>`** — prompts directory path
- **`--ai-url <url>`** — override the AI backend URL
- **`--api-key <key>`** (`-k`) — override the API key

## Common Debugging Patterns

### List Recent Sessions
```bash
bun bin/hotdog sessions show
```
- Shows last 10 sessions with timestamps and entry counts
- `--json` for raw JSONL output
- `--tool-index` for a compact tool call index
- `--session-id <ID>` to view a specific session

### Show System Info
```bash
bun bin/hotdog info
# or
bun bin/hotdog info --json
```
- Shows configuration, models, providers, skills, MCP servers, connectivity

### Diagnostic redaction

`info` (plain and `--json`), `info --config-debug`, `show-prompt`, webui config
snapshot/edit replies, `rescue`, and `extension validate` route their output
through the generic `content:filter` hook (channel `"diagnostic"`); with the
opt-in experimental `secret-scrub` extension, value-shape secrets, URL userinfo/query
tokens, sensitive config keys, and user-defined `secretScrub.rules` are masked
before printing. `--config-debug` reports only whether the config file exists,
never its raw bytes. `rescue` and `extension validate` run above the extension
loader, so the scrub extension is not loaded on those seats: their output is
filtered only when a host registers a filter (or in test harnesses that
thread hooks manually). The logger's line filter is installed when `secret-scrub`
loads, so boot lines emitted before extension load are not filtered (documented
caveat); a throwing filter drops the line and prints a fixed failure marker.
Streaming UI chunks are filtered per emitted delta, not reassembled across
deltas.

### Examine Specific Tool Call Results
```bash
# Extract a range of lines around the suspect tool calls
bun bin/hotdog sessions show --session-id <ID> | \
  sed -n '700,720p'  # Adjust line numbers based on grep results
```

### Hook Trace

When multiple extensions hook into the same data-modifying hook (e.g., `context`, `tool:call`, `tool:result`), it can be hard to tell which extension modified what. Hook trace logs each handler invocation with execution order, source extension, timing, and return value.

```bash
HOTDOG_LOG_LEVEL=debug bun bin/hotdog --hook-trace -p "hello"
```

Or via env var or config:
```bash
# Env var
HOTDOG_HOOK_TRACE=1 HOTDOG_LOG_LEVEL=debug bun bin/hotdog -p "hello"

# Config file (config/defaults.json)
{ "hook_trace": true }
```

**Output format:**
```
[DEBUG] [hook:trace] context — 1/3 (compaction) — 2ms returned { messages }
[DEBUG] [hook:trace] context — 2/3 (mcp-client) — 1ms returned { messages }
[DEBUG] [hook:trace] context — 3/3 (session-log) — 0ms no return
[DEBUG] [hook:trace] tool:call — 1/2 (bash-tool) — 1ms returned { action: "modify", input }
```

Each line shows: `hookName — N/M (source) — duration — return summary`
- **N/M** -- handler position in the chain (e.g., 1 of 3)
- **source** -- extension name that registered the handler
- **return summary** -- what the handler returned, or "no return" if it didn't modify data
- For `runHookPipeline` hooks (e.g., `input`), an additional "stopped at handler N/M" line appears when the chain terminates early

**Hooks traced:** All hooks except the internal `log` hook. Trace output uses `logger.debug()` so it requires `HOTDOG_LOG_LEVEL=debug` (or `HOTDOG_LOG_LEVEL=info` with `--loud`).

## Seatbelt (macOS) Jail Discovery

The exec plane's macOS fence is `sandbox-exec` (seatbelt). When a fenced
session misbehaves on a mac, the kernel's seatbelt denials are the ground
truth:

```bash
log show --predicate 'process == "sandboxd" or sender == "Sandbox"' --last 1m | grep -E "deny|violation"
```

Two readings from the owner's host (2026-10-31) that explain most surprises:

- **An execvp "Operation not permitted" under `(deny default)` proves mediation
  is LIVE.** sandbox-exec is not inert on that platform, so a profile that
  forgets `(allow process-exec* ...)` fails every spawn outright. This is the
  good failure: loud, immediate, and the probe catches it (posture drops to
  `none -- probe failed`).
- **Hangs on name resolution (especially `.local` hostnames) point at missing
  mach-lookup allows**, not at the network: Bonjour/mDNS lookups go through
  `com.apple.dnssd.service` mach, and a denied lookup stalls until timeout
  rather than erroring. The plan allows dnssd (plus logd, the notification
  center and its shm, lsd/cfprefsd, tccd) precisely to kill these hangs.

Posture checks without guessing: `bun bin/hotdog info` shows
`worker (fence: seatbelt)` when the two-leg probe passed; the live jail
assertions are `bun test tests/utils/exec-plan-seatbelt-live.test.ts` (macOS
only, skipped elsewhere).
