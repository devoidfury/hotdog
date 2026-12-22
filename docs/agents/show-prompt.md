# `show-prompt` Subcommand Reference

## Purpose

`hotdog show-prompt` renders and prints the system prompt and tool definitions to stdout, then exits — without connecting to any LLM or running the agent loop. The interactive CLI has a `/show-prompt` slash command that renders the live agent's prompt the same way (both share one renderer).

## Usage

```bash
# Basic usage — renders with current config/model
bun bin/hotdog show-prompt

# With profile
bun bin/hotdog show-prompt --profile fixer

# With specific model
bun bin/hotdog show-prompt --model qwen3.5-0.8b
```

## Output Format

```
[rendered system prompt]

# Tools

Note: actual format of tools prompt may be different than this output depending on provider.

## ToolName
description

{"type":"object","properties":{...}}   (compact JSON of the tool's parameter schema)
```

## Implementation Details

- **No API calls**: The prompt is rendered entirely locally using templates and the available tool definitions. No LLM connection is needed.
- **Hook-based**: The agent uses the real hook mechanism to build the system prompt, so extensions (skills, compaction, etc.) contribute to the prompt as they would in normal operation.
- **No session**: No session is actually started.
- **Tool definitions**: After the system prompt, each tool is printed as a `## ToolName` heading, its description, and its compact JSON parameter schema.

## Redaction

The rendered prompt (subcommand stdout and the `/show-prompt` slash command)
passes through the diagnostic content-filter channel, so with the opt-in experimental
`secret-scrub` extension loaded, sensitive values in the prompt/tool descriptions are masked before
printing. See `docs/agents/debugging.md` for the caveats (boot lines, rescue /
validate seats above the extension loader, streaming deltas).

## Related Subcommands

- `info` — Shows system diagnostics, providers, models, connectivity
- `sessions` — Manages session logs (show, delete, cleanup)

All subcommands are provided by extensions registered via `CliSubcommandRegistry`.
