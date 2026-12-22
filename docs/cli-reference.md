# CLI Reference

User-facing reference for subcommands, CLI flags, and interactive slash commands. For how extensions register subcommands, see [cli-subcommands.md](cli-subcommands.md).

## Subcommands

```
hotdog                           # Interactive CLI (default)
hotdog prompt "your prompt"      # One-shot mode
hotdog -p "your prompt"          # One-shot mode (shorthand)
hotdog info                      # System diagnostics
hotdog show-prompt               # Render system prompt to stdout
hotdog profiles                  # List all available profiles
hotdog sessions show             # Show session logs
hotdog sessions delete <id>      # Delete a session (+ its baton mirror)
hotdog sessions cleanup          # Remove old sessions; also reclaims leaked
                                 # <id>.baton.json mirrors (paired mirrors go
                                 # with their session; orphaned mirrors whose log
                                 # is gone go once past the same --older-than cutoff)
hotdog rescue                    # Diagnose config files (paths, syntax, unknown keys, unset $VAR refs, out-of-set enum values)
hotdog rescue fix                # ...and repair: strip comments/trailing commas, reset out-of-set enums to their schema default (.bak kept)
hotdog rescue --json             # ...as a JSON envelope (stdout pure JSON; findings, files, totals)
hotdog extension validate <dir>  # Diagnose an extension (or a bundle root to scan): strict-JSON manifest
                                 # with line/column findings, field types, sdk-range verdict, entry point,
                                 # config defaults, service contracts, then a dry-load through the real
                                 # loader. Unanchored "@read-receipt/hotdog" imports get the bun link fix.
                                 # Also accepts an installed npm/git/file spec (validates the installed
                                 # copy; never installs). Works with a broken defaults.json
                                 # (above-the-config seat, like rescue)
hotdog extension validate <dir> --json
                                 # ...as a JSON envelope (per-extension reports, findings, totals)
hotdog extension install <spec>...
                                 # Install extension bundles into the user-level tree (~/.hotdog/extensions,
                                 # HOTDOG_EXTENSIONS_DIR) from npm (npm:<name>[@version]; the prefix is
                                 # required, no implicit registry lookup), git
                                 # (github:user/repo#ref, git+https://...), or file:<path>. --ignore-scripts
                                 # always; floating requests are pinned and the pin is reported
hotdog extension update [name]...
                                 # Reconcile the tree within recorded ranges; recorded pins never move
                                 # silently -- install <name>@<version> to move one deliberately
hotdog extension list            # The install tree with resolved versions, cross-referenced against the
                                 # configured extensionPaths (uninstalled specs are named with the fix)
                                 # All three take --json for a machine envelope
hotdog webui                     # Start the web UI server
                                 # Hidden-tab signaling: title badge, favicon dot, and one browser
                                 # notification per turn end while the tab is hidden. Badge and
                                 # favicon need no permission and always work; the single
                                 # Notification permission ask rides the first off-edge and can be
                                 # spent silently by browser prompt policy
hotdog rpc                       # Machine interface: JSONL commands on stdin, records on stdout
                                 # (versioned protocol: prompts, cancel, status, question answers;
                                 # see docs/machine-rpc.md)
hotdog desktop                   # Experimental (@experimental): the WebUI in a desktop window. Hosts a private
                                 # loopback server (ephemeral port, one-boot key, token handed to the window in
                                 # the URL fragment); window closed = clean shutdown with the commit-point drain
hotdog desktop https://host[:port]
                                 # Experimental: window onto a REMOTE WebUI (no local server). https only;
                                 # http only for loopback names (the ssh -L tunnel shape). No --allow-insecure
                                 # on purpose: the webui token is bearer over cleartext. Self-signed certs:
                                 # terminal TOFU prompt, or pin HOTDOG_DESKTOP_TRUST=<sha256-fingerprint>
hotdog cron list               # The workspace's scheduled tasks: name, expression,
                                 # kind, next fire, last dispatch, last-run status, profile, prompt
hotdog cron delete <name>      # Remove one task
hotdog cron add <name> <expr> <prompt...> [--once] [--worker-profile <name>]
                                 # Schedule a task; --once makes it a ONE-SHOT (fires once, keeps
                                 # its row and lastRun until its slot leaves the catchup window,
                                 # then is removed); absent = recurring. --worker-profile names the
                                 # worker profile the fire spawns under; absent = the cron default
                                 # (copied from the resolved task-default profile, changing only
                                 # name and description). Namespaced away from
                                 # the core --profile session flag, which parseArgs consumes first.
                                 # Both flags are trailing-only, so a prompt may contain the tokens
                                 # elsewhere; --once is a boolean and never consumes a following token.
                                 # They are valid only with cron add: list and delete reject them.
                                 # A scoped flag before any subcommand is rejected; inside an already-started
                                 # prompt, non-trailing flag-like tokens remain prompt text.
hotdog workflow validate <f> [--param key=value]...
                                 # Validate a .workflow.yaml graph (errors + warnings, exit code).
                                 # --param values resolve {{params.x}} refs
                                 # (validate/render lenient, run is strict: required params without a value fail)
hotdog workflow render <f> [--param key=value]...
                                 # Deterministic topological rendering of a workflow
hotdog workflow run <f> [--id <run-id>] [--param key=value]...
                                 # Execute a workflow graph (foreground; Ctrl-C cancels gracefully).
                                 # --id re-runs a previous run dir, reusing filesystem-verified nodes
                                 # (refused while another live process owns that run dir)
hotdog workflow list             # List runs under <workflows.path>/runs
                                 # Runs whose owner died (no terminal event, stale/absent .owner)
                                 # are named "interrupted (resumable: run --id <run-id>)"
hotdog workflow status <run-id>  # Node states from a run's run.jsonl (works cross-process)
hotdog workflow reconcile <run-id>
                                 # Check completed claims against the filesystem (resume planning)
hotdog workflow cancel <run-id>  # Finished runs: idempotent report; live runs owned by another
                                 # process must be stopped there (Ctrl-C / '/workflow cancel')
                                 # The manager's workflow_control tool (action cancel) shares this
                                 # in-process ceiling: it only stops runs the calling session's
                                 # process dispatched, and refuses foreign owners with this pointer
```

## Exit Codes

```
0    success. Also what `webui` exits with after a graceful SIGINT/SIGTERM
     drain: its handler intercepts the signal, so a completed shutdown is
     reported as success
1    runtime failure (includes subcommands reporting problems, e.g. rescue findings)
2    usage error in the parse phase (unknown flag, unknown subcommand,
       missing or non-numeric flag value) -- getopt convention, so scripts
       can tell "invoked wrong" from "run failed"
130  killed by SIGINT during a one-shot run (Bun default signal death: no
       SIGINT handler is registered there). Interactive Ctrl-C cancels the
       turn instead of exiting
143  killed by SIGTERM (same default semantics, outside webui's drain)
```

Rejected argv tokens are echoed spoof-safe: terminal escapes and bidi marks
render as `[U+XXXX]` tokens, raw bytes never reach the terminal.

## CLI Options

```
-f, --config <path>          Config file path
-d, --config-dir <path>      Config directory
-m, --model <name>           Model name
    --ai-url <url>           AI backend URL
-k, --api-key <key>          API key
    --profile <name>         Profile name
    --provider <name>        AI provider name
-p, --prompt <text>          One-shot prompt
    --sandbox                Sandbox mode: only allow tools without side effects
    --tool-exec <mode>       Tool execution plane: worker (tagged tools run in pooled out-of-process executors) or inline (everything in-process)
    --exec-fence <policy>    Fence for pooled executors: probe (jail when the platform supports it) or off (plain spawn)
    --disable-env-scrubbing  Pass the full environment to subprocesses (bash tool, MCP stdio) without secret scrubbing.
    --shell-mode             Execute lines starting with a recognized system command directly in interactive mode
                               Tip: append | @ to send command output to the agent (e.g., "ls -la | @", "ls -la | @ show me the permissions")
    --no-markdown            Disable markdown highlighting of assistant prose on the split renderer (config uiInteractiveCli.markdown; on by default)
-l, --loud                   Print full JSON API responses
--json                       Output as JSON for the subcommands that support it (info, profiles,
                               sessions, rescue, extension validate/install/update/list); stdout
                               carries only the JSON, diagnostics go to stderr
    --json-schema <json|path>  One-shot structured output: a JSON Schema (inline or file path); the run ends when the model returns a valid payload, printed as bare JSON
    --json-events              One-shot machine-readable event stream on stdout (JSONL, see docs/machine-rpc.md);
                               ends with a terminal {"type":"result"} record; not combinable with --json-schema
--show-tools                 Show tool calls in output (default; overrides hideTools)
--show-thinking              Show reasoning/thinking output
--no-colors                  Disable colors (also honors NO_COLOR / TERM=dumb env)
--hook-trace                 Trace hook execution (requires debug level: HOTDOG_LOG_LEVEL or config logLevel)
-v, --version                Show version
-h, --help                   Show help
```

`--json-schema` is validated by a lightweight subset: type (single string),
enum, const, default, minLength/maxLength, pattern, minimum/maximum/
exclusiveMinimum/exclusiveMaximum, required, properties, additionalProperties
(false), items (single schema), and minItems/maxItems. A schema using a
construct outside that subset (anyOf/oneOf/allOf/not/if-then-else/$ref,
patternProperties, uniqueItems, contains, dependent*, multipleOf,
maxProperties/minProperties, prefixItems, unevaluated*, tuple items, an
array-valued type, or an unknown type name) is refused before the run starts
instead of silently accepting a payload the schema would reject.

## Slash Commands (Interactive Mode)

```
/help              Show available commands
/quit, /exit       Exit
/redraw            Purge scrollback and reprint the transcript (split renderer; ctrl-l also works)
/clear [profile]   Clear conversation history; with a profile name, switch to
                   that profile first (unknown name errors)
/undo              Undo the last turn (turn-based: user message + everything after it)
/rewind [N]        Cut to absolute visible message #N (keep #N, drop everything
                   after); bare /rewind cuts exactly one back, same as /rewind -1
/rewind -N         Cut N visible MESSAGES back (the status row's #N numbering)
/fork [-N | N] [prompt]
                   Branch a new session: N branches after visible
                   message #N, -N messages back, omitted = fork the head;
                   optionally send a prompt there
                     Fork auto-switches to the new session; the original stays
                     attached (interactive/switch-capable UIs)
/new               Create a new empty session and switch to it; the source
                   session stays attached (interactive/switch-capable UIs)
/sessions          Live sessions + stored logs: the split renderer opens the
                   interactive session browser (see below); other paths print
                   the plain live-session list
/attach <id>       Attach a live session by id (it becomes current if none is)
/switch <id>       Switch to an attached session
/detach <id>       Detach from a session
/loop <prompt>     Repeatedly run a prompt until cancelled
/model <name>      Switch model
/models            List available models
/profile           List profiles (current marked)
/profile <name>    Switch profile (also: /profile:<name>)
/tokens            Show token usage stats + context-window fill gauge
/tools             Toggle tool call display
/tools list        List registered tools with their domain tags
/compact [n]       Compact context
/compact <strategy>  Switch compaction strategy (also: /compact:<strategy>)
/prompt:name       Execute saved prompt from prompts directory
/skill             List available skills
/skill:<name>      Activate a skill
/thinking          Toggle thinking display
/theme <name>      Set theme (dark, light, monochrome)
/regenerate        Regenerate system prompt
/show-prompt       Show the rendered system prompt with tool definitions (live agent; the `show-prompt` subcommand renders a throwaway agent)
/reasoning <level> Set reasoning effort (none/minimal/low/medium/high/xhigh/max/unset). The override outranks the active profile's `reasoningEffort` pin and the model's `reasoning_effort`. With no argument it reports the effective effort and the rung supplying it -- `(set with /reasoning)`, `(profile pin)`, or `(from the model)`. `unset` falls back to them, and its reply names what now applies instead of claiming "omitted" under a pin or a model effort
/cron                List the workspace's scheduled tasks
/cron delete <name>  Remove one task
/cron add <name> <expr> <prompt> [--once] [--profile <name>]
                   Schedule a task; --once makes it fire once, else recurring; each fire spawns its own worker session.
                   Both flags are trailing-only and valid only with add; repeated profile pairs use the last value.
/fence on|off|status  Runtime exec-fence toggle for THIS session (worker plane)
```

The session browser (`/sessions`)
---------------------------------

On the split renderer (the default on a TTY), `/sessions` opens an interactive
browser over the live sessions and the stored session logs -- one list, newest
activity first, pinned rows leading. Every column rides an attestation: the
relative date (the webui idiom: `MM-DD HH:MM` in the current year, `YYYY-MM-DD
HH:MM` otherwise), the model, the message count, and the title (renamed or
derived) where the session index attests them; cost shows only when local
model pricing attests a number. Rows you cannot see data for simply lack the
column -- nothing is guessed. The `▶` glyph marks the current session, `●` the
other live ones.

Keys: type to filter; Up/Down move (walking off the bottom of the loaded page
pulls older rows in, the same paged walk the webui sidebar uses); Enter opens
the selected row; `p` pins or unpins it (shared with the webui sidebar; while
a query is live, typing wins over the pin key and Alt+P pins); Esc closes and
leaves any half-typed prompt line exactly as it was. The browser is modal: it
takes every keystroke, so while it is up Ctrl-C closes it instead of
interrupting the line, and Ctrl-D/Ctrl-L do nothing at all.

Enter resumes through the same machinery the typed commands and a
`--session-id` launch use: a live session attaches/switches; a cold log
restores in-process with the index-attested model precedence, including the
honest warning when the log attests no model. Enter on the current session is
a refused no-op that says so, and a cold resume is refused (list still up)
while THIS session has a turn in flight: the resume swaps the session, which
would abandon that turn with nobody reading its output. Esc closes the browser
so Ctrl-C can interrupt the turn, or wait for it to end. A frame's worth of
rows is capped to a third of the terminal height, and live sessions always ride
the loaded list -- a fresh session with no log yet is never paged away.

Typing filters on two tiers: instantly over the loaded rows' displayed
metadata (id, model, profile, title), and -- after a short debounce -- as a
full-text search of the conversation corpus across every log, even ones far
older than the loaded page. The corpus is user and assistant text only (tool
output is excluded; the empty state says so), matches are exact substrings
(`%` and `_` are literal), and search hits merge below a separator with a
snippet and match count, deduped against the instant hits. Subagent logs stay
hidden from the list per the usual doctrine; a search hit on one is labeled
"subagent of <task>" where the lineage attests the task. More matches than the
view ships are admitted honestly ("more matches; refine query"). The query is
capped at 64 characters and the header shows its newest end.

A browser that cannot load (an unreadable session index says so on the
transcript) hands the command back, and `/sessions` prints the plain live
session list instead.

Rename and delete are not part of the picker; they stay in the webui.

The visible-message index (the status row's `#N`)
-------------------------------------------------

`#N` numbers every message you see as conversation: USER_INPUT (your prompts,
including steering) and ASSISTANT_RESPONSE (assistant messages with text).
Tool results, the system prompt, harness notices, and tool-call-only assistant
messages are never numbered. The numbering is assigned as messages enter the
context and never reused: after a rewind the dropped numbers stay spent (the
next message continues above them), and compaction swallows the oldest numbers
entirely. So a stale number -- one cut away by a rewind, swallowed by
compaction, or past the newest message -- always errors with the valid range
named, and never silently cuts at a nearby message.

A cut keeps through the addressed message and drops everything strictly
after it -- whatever role that trailing content has. Its answered tool
results ride along with it (a cut never splits a tool call from a result);
everything past the end of that block goes: tool traffic, harness notices,
system reminders, compaction remnants. No stray entry of any role ever
dangles past the kept boundary, on `/rewind` and `/fork` and on `/undo`'s
turn trim alike. Example transcript:

```
#1  you:      fix the flaky test
              [call: read_file] [result]        <- tool traffic, unnumbered
#2  assistant: reading it now, one call left    (narration + tool call)
              [call: edit_file] [result]
#3  assistant: fixed -- the assertion was inverted
#4  you:      thanks, run the suite            <- status row reads #4
```

`/rewind 2` (or `/fork 2 [prompt]`) keeps through #2 (and its tool
results), dropping #3 and #4; `/rewind -1` (or `/fork -1`) drops the last
visible message and everything trailing it; bare `/rewind` cuts exactly
one message back -- the same cut and the same report as `/rewind -1`;
`/fork` alone branches the head. The absolute form also accepts a leading
hash, so `/fork #5` means `/fork 5` (sugar for the status row's `#N`).
Bare `N` addresses a visible index,
`-N` goes back N messages, and both commands resolve the number through
the same resolver, so one number means one boundary everywhere. The
deliberate split: `/undo` is the TURN-based undo (the last user message
plus everything after it, always exactly one turn); `/rewind` cuts by the
visible-message index. The old turn-count reading of bare `N` and the
`index N` keyword are retired -- `/rewind index 2` is an invalid argument,
not an alias for `/rewind 2`.

A `/fork` prompt whose FIRST token is a digit parses as the index spec:
`/fork 404 handling` branches at message #404 with the prompt "handling",
not a session forked from the head with the prompt "404 handling". Text
that must reach the fork verbatim cannot begin with a bare number.

`/fence` is runtime-only and never written to config, and it is session-scoped:
it changes the exec-fence policy of the CALLING session only. `on` maps to
`probe` (jail when the platform supports it), `off` to plain spawn, `status`
prints this session's live posture plus its override state and what the boot
config said. Every on/off change is a logged transcript notice on the toggled
session's log (it stays the audit trail; switching `off` states plainly that
tool code runs UNFENCED from the next spawn). Sessions that never toggle --
including future subagent sessions -- follow the boot config; a restart returns
every session to it. `hotdog info` reports the boot posture and, when runtime
overrides exist in its process, one extra line enumerating them (session id +
policy). On an inline plane the toggle refuses -- there is no pool to fence.

The webui carries the same toggle in its header strip: when the attached
session's posture shows a worker-plane fence, `tools: worker (fence: …)` is
click-to-toggle for the attached session only. Flipping `off` -> `probe`
applies directly; `probe` -> `off` requires an explicit confirm naming the
UNFENCED consequence (the webui's confirm idiom). The click sends a session-
scoped websocket message that the server authorizes like every other session-
scoped control -- authenticated socket, and the frame must name a live session
of this server -- and it lands through the same `/fence` helper, so the
toggled session's transcript gets the same audit notice. Like `/fence` it is
runtime-only: nothing is persisted, other sessions follow the boot config, and
a restart returns everything to it. Inline/degraded postures and log view keep
the strip inert; typing `/fence` as a chat command in the webui still prints
the honest fallback pointing at the interactive CLI (the toggle's wire path is
the header click, not the chat command).

## Interactive Input Behavior (split renderer)

With the split renderer mounted (`uiInteractiveCli.renderer: "split"`, a TTY
stdin+stdout, TERM not `dumb`):

- **Enter steers mid-run.** A submitted line while the agent is running is
  injected as steering -- delivered before the model's next LLM call
  instead of waiting for the turn to end. At idle it simply starts the next
  turn, and lines carrying images always queue normally. While a steering
  submission is still undelivered the frame shows a chip row:
  `↑ queued: <first 40 characters>`.
- **Esc / Ctrl-C interrupt**, never steer: the turn is cancelled, pending
  steering is untouched, the question/approval prompt (if any) releases the
  input. Ctrl-D on an empty buffer quits.
- **Alt+Enter and Ctrl+J insert newlines** (the set is
  `uiInteractiveCli.newLineKeys`; plain Enter always submits). A multi-line
  buffer stays in the frame across wrapped rows, kill ops work per logical
  line, and the submitted echo lands as padded scrollback rows. Multi-line
  bracketed pastes keep collapsing to `[Paste #N]` markers regardless.
- **Alt+I toggles the completion ignore layer** (session-scoped, nothing
  persisted; one chord shared with the webui): with it off, `@`/path
  completion also offers what the ignore rules hide (built-in noise dirs,
  `hotdog.ignore`, nested `.gitignore`). Each flip prints one transcript
  line (`ignores off -- Alt+I re-enables` / `ignores on`); an already-open
  popup re-answers its visible rows immediately, otherwise the posture
  lands on the next completion request. The workspace deny list is
  security and never part of the toggle.
- **Status line** (top frame row) mirrors the webui footer, with every
  segment gated on what the session has actually attested (no number is
  ever invented). The row paints as a full-width bar (palette `status_bar`:
  cyan ground on dark/light, inverse on monochrome) so it reads as chrome,
  not transcript content.
  It leads with the visible-message index (`#N`, the newest
  message's number in the USER_INPUT + ASSISTANT_RESPONSE counting described
  above -- owner ruling: the row's number counts those messages, and it is
  the number `/rewind N` / `/rewind -N` / `/fork N` / `/fork -N`
  address). During a turn it reads `#4 · working · 00:12` -- the elapsed
  timer ticks once per second -- or `#4 · waiting for lane · 00:03` while
  the provider lane is full; mid-call usage frames add the context gauge and
  the producing call's wall time (`#4 · working · 00:12 · 45k/200k · 4.2s`).
  At idle it mirrors the footer: the last response's local clock (24-hour),
  the ctx gauge, the last call's time, and the turn's worked total, e.g.
  `#4 · 21:47 · 45k/200k · 4.2s · worked 1m 03s`. On stop/interrupt the
  closing row shows the honest worked time to stop. The cost suffix
  (`· $0.0021`) appears only when the `modelPricing` config key exists for
  the session model. With no attestation yet (before the first message) the
  row is hidden. The old TURN counter stays dropped (owner ruling); this
  `#N` counts messages, not turns.
- **Streaming text shows above the input.** Output lines commit into the
  native scrollback as each line completes, exactly as before -- committed
  rows stay there and scroll naturally. The one in-progress (unterminated)
  line additionally paints live as the top row of the frame, above the
  status line, so tokens are visible as they arrive instead of appearing
  all at once at the line terminator. The partial carries the sink's own
  coloring (no restyle), and vanishes from the frame the moment its line
  commits; tool output and previously committed rows are unaffected.

On the legacy renderer (`renderer: "legacy"`, the kill-switch) mid-run
submissions queue and no status/chip rows appear; the bindings are readline's
own (Enter and Ctrl-J both submit; `newLineKeys` is split-only).
