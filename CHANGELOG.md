# Changelog

## Unreleased

- **extensions - one uniform `enabled` switch, injected by core, checked before any
  extension code is imported.** Every extension now carries
  `<camelCase(name)>.enabled` (boolean, default `true`) in its resolved config
  schema, whether or not its manifest declares it: core injects the property at
  manifest normalization, upstream of the unified-schema merge and of config
  validation, so a manifest with `additionalProperties: false` accepts the key
  like any other and a non-boolean value is a hard startup error instead of a
  silently truthy string. Five extensions that declared no configSchema at all
  (`aspects`, `role-mapping-default`, `wire-format-xml`, `desktop`, `sauce`) gain
  the key and a settings row with it. A `false` drops the extension from the load
  set before its module is imported: no hooks, no tools, no commands, no
  import-time side effects. Restart-bound, like every extension knob. The 34
  manifests that hand-rolled a pure on/off `enabled` -- the 32 shipped and
  experimental ones plus the two bundled examples -- drop their copy; the
  injected one covers them, and `gitStatus.enabled: false` and friends keep
  validating and keep working. `agentBrowser`, which had no off switch, has one.
  Keys with meaning beyond on/off stay hand-rolled: `codeMode.enabled` (the
  global default under codemode's per-profile chain),
  `notesStore.expansionEnabled`, `modelSwitch.toolEnabled`/`commandEnabled`.
  Codemode's manifest spells its namespace `codeMode` while its name camel-cases
  to `codemode`, so its core switch is the separate `codemode.enabled`.

- **userGate - what the mode matrix means for your config, and where it is written down.**
  The three mode rows changed under the existing keys, so this records the user-facing
  change the three entries below build the machinery for: the dangerous six (`rm`, `curl`,
  `wget`, `nc`, `sudo`, `dd`) PROMPT in allow and deny mode instead of hard-blocking, the
  built-in safe set runs without a prompt in ask and deny mode, and an explicit `deny: []`
  no longer means "the six run" -- it means no veto list, so the six prompt. A config that
  never wrote `deny` keeps its old verdicts through the migration above. New:
  `docs/access-control.md` (the matrix, the two builtin tiers and the SAFE analyzer's rules,
  precedence, the rule-set file format, profile selection and REPLACE-merge overrides, the
  migration's per-key disclosure, and the honest limits -- convenience triage, not
  enforcement), the `userGate` and profile sections of `docs/config-reference.md` rewritten
  to match, and the settings panel's rule-set save (`userGate.accessRules`) now attests
  `live` in its reply instead of restart-required: the gate's hook recompiles the selection
  on the swap, so the badge was understating what the transaction did.

- **userGate - the first run migrates the pre-redesign deny default.** A config
  carrying a `userGate` block with no explicit `deny` was relying on the
  pre-redesign schema default: the dangerous six (rm, curl, wget, nc, sudo, dd)
  hard-blocked. The first run that reads such a file writes the six into
  `userGate.deny`, preserving what the config did -- the boot notice names the
  file and the opt-out (`deny: []` is the new built-in posture, the six prompt).
  The edit rides the settings editor's surgical locator, then temp + rename with
  read-back verification and rollback on doubt; a failure is never fatal -- the
  file stays untouched and the run continues on the built-in posture, warned.
  An explicit `deny` (including `[]`) is the user's word and never touched, and
  configs inside the package checkout (the bundled examples) are never rewritten.
  `hotdog rescue` learns the access surface: the selected rule-set file is
  diagnosed through the stage-2 loader's own located findings (`RULE SET:` lines;
  `access-rule-set` findings in the `--json` envelope), and `fix` splices nothing
  for them -- the fault is the selection's target, not the config's grammar.

- **userGate - named rule sets in `config/access/`.** `userGate.accessRules`
  selects a rule-set file -- `<configDir>/access/<name>.json`, holding
  `{ mode, allow[], ask[], deny[] }` -- which supplies the mode and all three
  lists wholesale. The active profile's `accessRules` field wins over the key
  when both are present, and a profile may override individual lists
  (`accessAllow`/`accessAsk`/`accessDeny`) on top of the selected set; every
  override REPLACES the effective list, so "deny mode plus one allow rule"
  stays exactly one command whatever the set holds. A cleanly loaded set
  replaces the inline `userGate.allow/ask/deny` lists (a boot warning names
  them); "allow and save rule" is withheld while a set or an override decides,
  because it writes a list nothing would read. Rule-set files are strict JSON
  -- comments, trailing commas, unknown fields and duplicate keys are refused
  with located findings, never guessed -- and a selection that cannot be
  honored (missing or broken file) refuses the set and runs the most
  restrictive fallback (mode `deny` over the inline lists, safe set still
  running, dangerous six still prompting) rather than guessing permissive or
  bricking the gate.

- **utils/approvals - SHIPPED_DENY_RULES renamed BUILT_IN_DANGEROUS, no alias.**
  The shipped six left the user deny list for the builtin DANGEROUS tier
  (builtins never deny), and the constant followed the semantics. No deprecated
  re-export: the rename lands inside the unreleased cycle -- the constant was
  added after the v0.17.1 tag and never shipped in one -- so no published
  consumer could have imported it, and `./utils/*` (additive within a major)
  loses nothing it ever promised. The same posture the file-search export pull
  below used: the changelog records the move, not an alias.

- **cli - a popup reply that lands after an Alt+I flip stays out of the popup.**
  The completer already keyed its provider cache by ignore posture, but the async
  repaint only checked that the typed span still matched: a reply gathered under
  the old posture could repaint a popup the user had since flipped, showing
  `node_modules/...` rows under ignores-on. The repaint now also compares the
  live posture with the one the request was made under and leaves the rows alone
  on a mismatch; the cache write stands (it is keyed by the posture it was
  gathered under, so only a same-posture request can serve it).

- **file-search - a root nested under another root walks once.** Roots
  `[outer, outer/inner]` used to answer every file in the inner subtree twice,
  once per root with two different `path` spellings. Roots lexically under
  another are now dropped before the walk (containment checked on resolved
  roots, so relative and `..` spellings count), the outer root answers with its
  own spelling whatever order the roots are listed in, and a duplicated root
  walks once. Deny verdicts are unchanged: `resolveSafe` still gates every fs
  touch on all configured roots.

- **utils/file-search - three accidental exports pulled off the public surface.**
  `ownerOf`, `DEFAULT_IGNORE_PATTERNS` and `queryMatchesPath` had no reference
  outside their own file, while `./utils/*` is additive-forever within a major.
  At 0.x they go back to internal (the bindings stay -- all three are used by
  the walk itself); the published surface gains nothing it never promised.

- **websocket - searchFiles query clamp.** The one file-facing C2S with an
  uncapped string input now slices the query at the seam to
  `MAX_SEARCH_QUERY_CHARS` (512) before the walk, the MAX_COMPLETE_LINE
  posture: clamped, never refused -- the kept prefix answers with honest
  match behavior and the empty-query error stands. A frame-sized query used
  to buy ~1s of blocking lower+split+per-entry work, repeatable per frame
  from any authenticated socket.

- **file-search - the lift test has a substring floor.** A query segment
  lifts an ignored entry by exact segment equality (any length, including a
  one-character sidecar name) or by case-insensitive substring IN EITHER
  DIRECTION only from 3 chars up: a single keystroke ("d") used to lift
  node_modules and spend the whole walk budget inside noise. "nod" still
  lifts deliberately; equality still lifts whatever it names.

- **webui - a late permission grant never notifies a visible tab.** The
  deferred `requestPermission()` resolve re-checks `isHidden()` before
  firing: when the user returns while the prompt sits (the ask was spent
  hidden, the sinks were cleared), the stale "Reply complete" Notification
  no longer lands in a tab that can already read it.

- **webui - an owner-dropped searchFiles reply unfreezes the palette.**
  The drop cleared the pane's only unfreeze mechanism (the search timeout)
  before returning, so a reply from a swapped-out owner left the files pane
  on "Searching..." forever; the drop now settles it non-loading, the same
  posture as the timeout branch's swap-drop.

- **workflows - wait-for cycle rejection in validation.** Validation now models
  the engine's real waits -- every node waits for its dependsOn and data refs, a
  gated producer additionally waits for its judge's verdict, and a judge waits
  for its deps minus the gated owner -- and rejects any cycle in that graph with
  the chain spelled out node by node (`deadlock cycle: p1 -> judge j1 -> p2 ->
  judge j2 -> p1`). Cross-judge shapes where each judge waits on the other's
  gated producer used to pass validation and hang the run with zero judge
  spawns; one-way judge ordering across gated producers stays legal.

- **codemode script surface: shell-door supersession, exit codes,
  enumeration.** While codemode is enabled, every tool declaring a
  `shellCall` descriptor (and every `userGate.shellTools` overlay name)
  leaves the script surface -- absent from the callable table,
  `searchTools`/`describeTool` and the domain index -- with `exec` the
  exempt door and the script's only program route. Table-external names
  answer a catchable `unknown tool` with a `searchTools` pointer, a
  non-zero `exit_code` folds into the script text as `[exit N]` and the
  digest row as `-> exit N`, and the `tools` proxy stays non-thenable so
  `return tools;` completes.

- **userGate - on by default, deny-then-run.**
    - **behavior change**: the gate now ships `enabled: true` with posture `default: "allow"` (was off / `ask`). That posture means **deny, then run**: the shipped `deny` list (`bash.cmd=rm`, `curl`, `wget`, `nc`, `sudo`, `dd`) is the only thing that withholds a call, and nothing prompts -- not a command the bash analyzer bailed on, not a newly connected MCP tool, not model-authored code (`agent_browser` evaluate, `codemode`). Veto what you do not want with a `deny` rule (`"deny": ["codemode"]`, `["mcp__*"]`); `default: "ask"` makes the allow list the capability list and prompts for whatever it omits, `"deny"` blocks that same set without prompting, and `enabled: false` loads nothing at all. Ready-made postures ship in `examples/posture-presets` (locked-down / baseline / headless-automated).
    - One rule space for every shell door: a tool carrying a `shellCall` descriptor (bash is text-shaped, codemode's `exec` is argv-shaped) is decided by bash-anchored rules, so the shipped `bash.cmd=rm` vetoes a direct `exec {command:"rm"}` and `allow: ["bash.cmd=git"]` admits it. A shell tool whose registry you do not own (an MCP runner) joins that space with one `userGate.shellTools` entry naming its command/args/env params; an env channel you do not name there is invisible to approvals. The aliasing is one-directional (naming the bash anchor never leaks rules onto siblings), an argv call is never rejoined into shell text (an argument containing `;` stays one argument), and a bare cmd allow at either door is still not consent to inline code (`sh -lc`, `node -e`, tar's `-x*`) -- those step back to a hold.
    - Which command-position env assignments (`LD_PRELOAD`, `NODE_OPTIONS`, `PATH`, `GIT_SSH_COMMAND`, ...) demote a bare tool/cmd allow is now the `userGate.execEnvVars` list; its default is the shipped set, replacing it replaces the base, and `[]` turns the demotion off.
    - Fix: config loading no longer camelCases the map keys of `userGate.tools` / `userGate.shellTools`, which are tool-name globs -- the documented `{ "mcp__db__query": [...] }` used to resolve as `mcp_Db_Query` and match nothing at runtime.

- **userGate - the approval plumbing.**
    - Asks are visible and durable: the webui shows the approval card on first hold (the `question` event carries the real tool-call id), and every verdict rides an fsynced `approval` row in the session log naming the matched rule and the layer it came from -- a crash mid-hold leaves an ask row with no verdict row, which is detectable.
    - Prompt queues are per session: one abandoned hold no longer stalls every other session's approvals, and two parallel identical calls answer once.
    - The prompt can talk back: free text denies WITH an instruction, a `cancel turn` option raises the real run interrupt instead of a synthetic denial, and a hold that settles with no human answer (disconnect, timeout) is recorded honestly as such, never as a human veto.
    - A new `allow and save rule` option appends the suggested rule into `userGate.allow` through the config write chain (compile-before-write, verify, rollback) and applies it live -- offered only for rules safe to persist (never model-authored code, never a bare rule for a banned interpreter or `sudo`/`env`, never compound command lines). A failed save still runs the approved call once and says so.
    - `userGate.askTimeoutSecs` (new key, default 0 = hold forever) bounds the human wait; expiry denies with its own reason and writes no grant.
    - Over the machine RPC, `status.sessionGrants` lists the live "allow for session" memos and the new `revoke` command drops one or all of them.
    - The `question` tool is no longer gated: the approval-about-a-prompt is gone.

- **codemode - the exec door, the env gate, the import gate.**
    - codemode registers `exec`: an argv-only program spawn (`{ command, args?, env? }`, no shell, no assembled command line, combined output plus an exit code, killed on timeout), shadowed from the model wire exactly like `head`/`tail` -- invisible to the model, fully callable from scripts. While codemode is enabled both shell doors leave the model's wire (the text door `bash` and the argv door `exec`), so the model reaches programs only through a script; with codemode off, the direct `bash` door stays.
    - `execModelEnv` (new top-level key) is the env gate: its `allow` list (default `["LANG","LC_ALL","TZ","NO_COLOR"]`) names the ONLY environment a model-set `exec` call may carry; any other name is a hard spawn refusal with an error, never a silent drop.
    - The import gate (breaking, experimental tier): `import`/`export` statements and dynamic `import(...)` in a script are refused before the child spawns, with an actionable error ("imports are not available in codemode; use tools.read/tools.exec"). The scan is syntax-level, so the word inside a string or comment runs clean, and a real syntax bug still reaches the runner's own located error.
    - The fenced jail pins `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, so runs no longer pile ~85 KB of never-reusable bun transpiler cache into every run's scratch dir; leftover junk lives in `.bun` dirs under the codemode data dir.

- **git workspace status in the webui.** Read-only git decorations in the workbench, like the editor you already know: it never stages, commits, or touches the repo. Shipped in the default extension set, on by default; the server needs git 2.11+ on its PATH, and without it everything looks exactly as before. Docs: `docs/git-status.md`.
    - A new extension polls `git status` per repo -- discovering repos nested under your configured workspace paths, bounded and deterministic -- and pushes snapshots over the websocket; nothing is polled or serialized while no client is connected.
    - The file tree pins a status letter (M / A / D / U / conflict / submodule) to the panel edge and tints the name; folder markers bubble up from their contents, and open tab labels take the status color. A marker means "reported changed"; absence never promises the file is clean.
    - The editor gutter marks your buffer against the last commit: a rail on changed lines and a marker where content was deleted, using git's own line identity (a trailing-newline edit marks exactly what git would mark).
    - `gitStatus.refreshIntervalSecs` (default 3) applies live; `0` stops automatic checks but focusing the window or hitting Refresh still updates. `gitStatus.enabled` needs a restart.

- **webui - the initial bundle stopped carrying every language.** All 41 syntax tokenizers are no longer inlined into the client: scanners ship as per-language chunks the page fetches on first use, and surfaces render plain immediately then repaint once a scanner lands. The terminal is untouched.

- **webui - workbench and chat.**
    - A reasoning-effort picker joins the composer controls: pick `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `unset` for the session (it sends the `/reasoning` command), and the display follows server-side changes.
    - The editor gained a word-wrap toggle (off by default, remembered per browser), and the goto-line chip's jump survives the focus handoff instead of snapping back to the stale caret row.
    - `file://` links in markdown and the path header on tool calls now open the file in the workbench -- still gated by the server's path safety check -- instead of the browser chasing `file:`.
    - File attachment boxes in chat are syntax-highlighted.
    - Sidebar subagent rows: the label tints by status (accent means moving or needing attention, completed fades, failed reddens), and a "?" pill marks a row waiting on your answer.
    - The Subagents section folds per card: collapsing one session's list no longer collapses the others, and the choice is remembered per session.
    - Ctrl/Cmd+F prefills the find query from a non-empty single-line selection, verbatim -- a caret or a multi-line selection leaves the running query exactly alone.
    - Regex replaces expand `$`-references against each match's own captures (`$1`/`$12`, `${1}`, `$&`, `` $` ``, `$'`, `$$`), so replace-all grows every occurrence from its own match; literal mode keeps `$` dead, and both replaces stay one undo step.
    - Workbench tabs drag-reorder: the dragged tab lands on the target's slot, the files tab is the fixed far-left anchor (never draggable, never a drop target), and the order rides the existing session record.
    - The tab hover wash covers the whole tab, close-button strip included; the active tab keeps its lifted surface.
    - A squeezed workbench tab strip floors each tab at 66px: labels ellipsize instead of crushing, and the hover, close, and drop affordances stay reachable.
    - An inactive workbench tab hides its close button only while the label is actually ellipsizing -- the filename gains the reclaimed width -- and hovering the tab, tabbing into it, or activating it brings the × back.
    - Clicking into a switched-to editor tab no longer jumps the view: the remounted viewport re-plants at its retained scroll position, and click-focus no longer teleports to the parked caret.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.17.1...main

## [v0.17.1] - 2026-11-29

- **webui - workbench fixes and polish.**
    - The tree now marks the file the viewer is showing and scrolls it into view when tabs change.
    - Directories gained an Upload action in their context menu.
    - editor drag-selection survives the pointer leaving the box.
    - the editor and viewer render faster.
    - now prevents 1pass/bitwarden/lastpass from hijacking search/text fields (except login).
    - the file viewer now shows images. A tab opened on an image renders centered in the pane; the bytes stream straight from the download route's new `?inline=1` mode.

- **webui - expanded themes.**
    - the palette button opens a full theme editor (settings-style dialog).
    - new builtin themes: `solarized-dark` and `solarized-light` styles (inspired by (ethanschoonover.com/solarized)[https://ethanschoonover.com/solarized/])
    - when the OS prefers a light scheme, new users now default to `solarized-light` (stored theme choice is used instead if set).

- **webui - chat polish and fixes.**
    - Ctrl+K opens a palette over the composer: type to filter the slash commands, arrows and Enter run a pick, Escape hands focus back. The deescription shows next to the command name, and the filter matches descriptions too -- type "usage" to find `/tokens`.
    - when the opt-in `modelPricing` table prices the session's model, the header stamps `session cost: $X`, replayed sessions included.
    - edit-and-resend, and a retry on failed turn. Edit a sent prompt inline and the session rewinds to that prompt and runs the edited text.
    - A failed turn's row shows a Retry action while it is the last row and the session is idle, re-running its prompt unchanged.
    - A disconnected Enter no longer evaporates, send persists to a per-session localStorage outbox, renders as queued while offline, and flushes FIFO on reconnect. The server admits each `clientMessageId` once per session to prevent double-submits.

- **ui-interactive-cli - UX polish and fixes.**
    - codemode - the split renderer's inner tool rows show more information what each call was doing. (eg, command passed to bash)
    - multi-line composer, Alt+Enter (and Ctrl+J; the set is `uiInteractiveCli.newLineKeys`) inserts a newline in the prompt instead of submitting, so composing a multi-line message no longer needs a paste. Only changed in split-renderer; legacy renderer keeps readline's old keys.
    - `/sessions` is a session browser now. On the split renderer it opens an interactive picker over live sessions and stored logs.
    - the split renderer's status row now shows the correct session info. It was subscribed to the session the process booted with, so after `/fork` (and now a `/sessions` resume) the working edge,
      in-flight call rows and queue chip stopped arriving while the abandoned session's cost and context numbers kept painting under the new session.

- **core/llm improvements**
    - fix for OpenRouter-style upstream/model ids. the old last-slash truncation turned `openrouter/nvidia/model:free` into `model:free` on every request.
    - quieter requests, OpenRouter's attribution headers (`HTTP-Referer`, `X-Title`, categories) now go only to openrouter.ai.
    - bounded retries, no retry ever waits more than 60s; `maxRetries` accepts up to 50.
    - endpoint URLs in error output strip `user:pass@` as well as query strings.
    - token usage from split usage events no longer undercounts. Gateways that stream prompt usage early and completion usage late were merged last-event-wins, silently zeroing the fields the earlier events carried -- plausible-looking stats that understated the context gauge and session cost. Usage now merges per field.

- **ui-rpc - `hotdog rpc`: a machine interface over stdin/stdout.** A persistent JSONL command/event session (versioned protocol): `prompt`, `cancel`, `interrupt`, `status`, `answer`, `shutdown`. Question-tool prompts and user-gate approvals round-trip as ask/answer records, and a cancel or a closed connection releases held asks honestly as unanswered, never as silent defaults. One-shot mode gains `--json-events`: the same records for a single turn on stdout, ending in a terminal `result` record. Protocol spec: `docs/machine-rpc.md`.

- **extensions - install bundles from npm, git, or file specifiers.** An `extensionPaths` entry may now name an npm specifier (`npm:` prefix), a git URL, or a local `file:` source; it installs with `bun add --ignore-scripts` into a user-level tree (`~/.hotdog/extensions`) and loads offline from there afterwards. Managed with `hotdog extension install / update / list`.

- **syntax - infinite loop in the markup scanner fixed (found by a new tokenizer fuzz).** The loop-head whitespace branch in `tokenizeMarkup` tested a literal set (`" " \t \n \r \f`) while the attribute scan excluded the whole `/\s/` class; a char in the difference (VT, NBSP, U+2000–200A, U+2028/9, U+205F, U+3000, U+FEFF) fell through every branch, matched the attribute scan at position 0, and produced a zero-length run no branch advances past: `<F` plus a single U+FEFF hung the tokenizer forever.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.17.0...v0.17.1

## [v0.17.0] - 2026-11-24

- **experimental/codemode - a new opt-in tool that runs model-authored JavaScript with tool calls.** The script runs in a fenced child process; `tools.*` call inside it round-trips through the normal pipeline (gate, approvals, caps) and is audited. While loaded, codemode shadows the other tools -- they leave the model's declaration list but stay callable from inside scripts. Opt in by adding `@experimental` to `extensionPaths`.

- **webui - editor mode layout.** A header button swaps between the chat layout and an editor layout where the file tree and viewer take the stage. Flipping is instant and lossless.

- **webui - the profile and model pills are searchable comboboxes.** Type to find an entry in a long list; fully keyboard-operable, and the actual current value keeps showing while you filter.

- **webui - workers adopted across a restart come back honest.** A restarted or reconnecting daemon re-adopts a still-live worker as a live row (running, since-spawn clock, opens the live tail); a cold-adopted workflow worker keeps its subagent identity -- hidden from top-level lists, nested under its manager -- and answers cancel/send with honest "adopted" refusals instead of pointing at a task that died with the old process. When the turn settles, the manager's card stops claiming "interrupted".

- **webui - workbench: a docked, resizable, tabbed column beside the chat** holding a workspace file tree and a file viewer. The tree reaches only your configured workspace roots, denylisted paths never even list, tabs and pane widths restore per browser tab, and every border drags and remembers.

- **webui - the file-view tab is also an editor.** A zero-dependency custom core (hidden textarea for focus/IME, windowed rendering): undo/redo with typing coalesced into word/timeout runs, Ctrl+S save with an mtime conflict gate, auto-indent, tab/dedent, clipboard through the native events, and a per-browser visible-whitespace toggle.

- **webui - streaming costs a handful of frames instead of hundreds.** Text and reasoning chunks coalesce behind `webui.streamBatchMs` (default 200 ms, 0 = off; the first frame of a burst ships immediately, and the knob applies live), and in-flight tool-call previews send only the new argument bytes instead of re-sending the whole partial every frame.

- **webui - editor - cursor position status** A `row:col` chip tracks the primary cursor; click it, type `N` (keeps the column) or `N:M`, Enter. Line and column clamp honestly, an invalid spec refuses and stays open for the fix, Escape cancels.

- **webui - keyboard and screen-reader access.** Sidebar rows, their context menus, and the settings panel are operable without a mouse, the composer is no longer a focus trap, and a polite live region announces the run: "Working", then "Reply complete" / "Run failed" / "Work stopped" / "Connection lost".

- **experimental/agent-browser - the `userGate` probe reads the config per use.** A live `userGate.enabled` flip no longer leaves the tool quoting a stale "not enabled" refusal; loading the extension itself still needs a boot.

- **webui - hold state across refresh.** The viewed subagent, the composer's caret and focus, and the live "Thinking" row all survive a reload, and toggling reasoning visibility mid-turn re-derives the row.

- **syntax - code highlighting.** The webui file viewer, chat tool blocks, and markdown fences highlight about forty languages (JS/TS/JSX, Python, Rust, Go, C-family, shell, SQL, YAML, JSON, and more); the foot bar names the detected language and clicking it overrides the guess; files open with the first 2,000 lines instead of 200. The interactive CLI colors assistant prose too (`uiInteractiveCli.markdown: false` turns it off).

- **webui - RECENT LOGS got cheap.** The cold list now ships the newest 50 rows plus a "load older" page, served from the session index (it used to re-serialize the entire log store -- ~350 kB of JSON -- on every attach, pin flip, and dismissal), and live refreshes ship only the rows newer than your last frame. Pinned rows always ship in full; search is untouched.

- **config** - most settings now apply without a restart.

- **config - keys that were silently ignored now work; two dead ones retired.** `maxRetries`, `toolRetryDelay`, and `taskProfile` are finally read from `defaults.json`; `logLevel`/`logTarget` move from env-only to real config keys; `temperature` and `prompt` are removed (nothing ever read them) and `hotdog rescue` names them.

- **cli - you see what the agent is doing by default.** Tool calls and results print in fresh sessions (`hideTools` default flipped; `hideTools: true` or `--hide-tools` opts out). 

- **core - the status row's `#N` is now an address.** `/rewind` and `/fork` take a visible-message index: `/fork #5` cuts through message 5, `/rewind -2` goes back two, bare `/rewind` is `-1`. An out-of-range target names the valid range instead of changing anything.

- **llm - `delta.reasoning` streams too.** Routers that echo `reasoning` instead of `reasoning_content` (the vLLM/Ollama family) produced invisible thinking; both spellings parse now.

- **tasks - cancelled means cancelled, and handoff results arrive as content.** Killing a workflow worker settles the node CANCELLED instead of logging a failure and respawning a fresh worker to burn tokens on work you just stopped. A subagent that ends on a handoff tool delivers that tool's actual content to its manager instead of the bare word "return".

- **extensions - published API, four entrypoints: `@read-receipt/hotdog`, `/sdk`, `/utils/*`, `/testing`.** Everything else under `src/` is internal. The new `/testing` kit lets an external bundle boot its extension in `bun test` with zero deep imports.

- **extensions - version ranges, a validator, two examples.** `extension.json` gained an optional `"sdk": ">=0.16"` claim, mismatch warns at load. `hotdog extension validate <dir>` diagnoses one extension or a whole bundle and works even with a broken `defaults.json`. An `extensionPaths` entry may now name a single extension directory. New examples: `extension-starter` and `extension-redactor`.

- **tools - domain tags.** Tools can declare domain tags (`files`, `network`, `system`, ...), and `/tools list` prints them.

- **compaction - the ctx gauge, the trigger, and the overflow rescue finally see images.** Image payloads now count in the token estimate -- an image-heavy session could blow its 262k window while the gauge read 25% and the rescue deleted text that was never the problem.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.16.0...v0.17.0

## [v0.16.0] - 2026-11-06

- **webui** - redesigned sidebar, expanded sesson list right click actions, server-persisted pinned sessions, tool call displays, diffs, added assistant message footers with metadata and other elements

- **core - session titles**, derived from user messages with no LLM call (can be overwritten by Renaming the session)

- webui - fixed /help

- **agent-browser (`@experimental`)** `agent_browser` tool over Bun.WebView that drives chrome/chromium/webkit instance for full browser use.

- **macOS now officially supported.** macOS gets an OS-enforced tool-exec fence (seatbelt). On darwin the fence is `sandbox-exec` with a deny-default profile: rw only on the session's realpath'd roots plus scratch.

- fence - runtime per-session policy toggle: `/fence` + webui header. `/fence on|off|status` changes the calling session's exec-fence posture without a restart. The override applies at plan time per session, every change is a logged transcript notice.

- **workflows - manager control tools: `workflow_followup` + `workflow_control`.** `workflow_followup` steers a RUNNING node's worker. `workflow_control` skips/resumes/cancels runs.

- **core - one char cap on every tool result: `maxToolResultChars`.** Replaces the `bashTool`/`coreTools` `maxToolOutputLines` knobs: one core-bound (default 1M chars, max 2M, 0 disables) enforced at the executor seam before metrics, the session log, context, and the wire ever see a result; over-cap text keeps a grapheme-safe prefix plus a `--- [output truncated, N chars elided] ---` marker.

- **edit tool - an ambiguous multi-match is refused instead of editing the first.** With `replace_all: false`, an `oldString` matching several places "succeeded" while silently editing only the first occurrence; it now fails with the exact match count and line numbers, file untouched.

- **loop-detect - a loop is now same call AND same output.** The signature gains a bounded result fingerprint, so legitimate progress, polling a command whose output changes or identical-args retries of a flaky test, no longer escalates to run-cancel. Identical args and identical output still walks the full nudge → nudge → cancel ladder; a genuinely stuck loop whose environment emits fresh output (`date`) is now indistinguishable from polling and no longer fires.

- **approvals: closed inline-code and wrapper bypasses in bash triage.** `node --print`/`-p`/`-pe` and perl/ruby bundled code flags (`perl -le`, `-ane`, `ruby -ne`, `--eval`) now parse as code, and wrappers (`nohup`, `time`, `command`, `exec`, `sudo`, `doas`, `nice`, `setsid`, `timeout`, `stdbuf`, `watch`, `parallel`) always bail -- previously `nohup perl -e 'system(q/id/)'` read as a clean `nohup`, so an allow that covered the wrapper admitted the payload inside it.

- **tool-exec - the frame wire is capped at 4 MB.** One newline-free line on runner stdout (the defined adversary's channel) used to grow the decoder until it OOMed the broker child; overflow now answers as executor death through the existing vocabulary: pool entry killed, every pending call gets the executor-died contract, the next call respawns fresh.

- **mcp-client - stuck servers get SIGKILL; `tools/list` pagination is bounded.** `destroy()` escalates SIGTERM to SIGKILL after a 2 s grace (a detached server that traps SIGTERM used to survive shutdown unreaped); a constant or oscillating `nextCursor` can no longer loop discovery forever (repeat-cursor set, 100-page cap, 1000-tool cap), and a failed init/discovery tears down the just-spawned transport instead of orphaning it.

- **llm-client - a gateway answering `stream: true` with a plain JSON body no longer yields empty turns.** The JSON fallback read only `choice.delta`, so content, reasoning, and tool calls were all dropped and the agent burned its full empty-retry budget misdiagnosing a protocol quirk as a model problem; the payload now falls back to `choice.message`.

- **core - three silent corruptions stopped (SSE poisoning, id divergence, lost rewinds).** A malformed `data:` line no longer poisons the SSE json buffer for the rest of the stream (it flushes-or-drops at the event boundary); a non-string or empty tool-call id is replaced with a fresh uuid at assembly, so a live-wire call can't become an unrepairable 400 on resume; and rewind checkpoints fsync the block's last record, so a power loss can no longer keep kept-history lines while losing the RESET (undone history resurrected).

- **core - the retry path honors cancellation; stream resets reach every sink.** Esc mid-attempt can no longer fire fresh HTTP on a `retry:true` provider-error verdict, and a mid-stream reset now clears the dead attempt's partial text everywhere (CLI, subagent activity panel, webui via a new `streamReset` frame), not just the internal assembly buffers.

- **session-log - restore replays no longer re-append usage history.** Every adoption (restart-resume, `loadLog`, reconnect) re-emitted the epoch's entire `token_usage` rows at EOF, doubling duplicates per restart -- which is why duplicated end-of-chat bubbles survived server restarts; the writer guard now early-returns before any write. Growth stops; damage already in old logs stays (history is append-only).

- **webui - the composer survives a reload, and attachments can be dropped or pasted.** Half-typed prompts persist to localStorage (debounced, flushed on unload, restored on mount without clobbering, never resurrecting a sent message); drag-and-dropped or clipboard-pasted files/images become attachments, and pending attachments persist alongside the draft (server re-validates on send regardless).

- **webui - browser sessions tell the model links are clickable.** When the webui is actually serving, a one-line system-prompt note states that responses render markdown to html; CLI prompts stay byte-identical.

- **webui-auth - `/login` gets a request-body cap and the throttle becomes a barrier** (concurrent attempts can no longer race through the same bucket).

- **extensions/rescue - custom `extensionPaths` load; documented config keys are accepted.** Bare relative extension specs resolved against the project root instead of ENOENTing out of `src/core/extensions/`, and `rescue` no longer false-flags `services`, `envScrub`, and `skillsPath` as UNKNOWN -- a new lint scans the config reference against rescue's verdict so the drift class dies, not just these instances.

- **tool-call-repair - length-truncated calls can no longer brick a session.** A `finish_reason=length` refusal now sanitizes any call whose truncated `arguments` fail `JSON.parse` to `"{}"` before the refusal round persists, so strict gateways that re-parse stored history accept the replay instead of answering every later request with `400 invalid_messages`; and the `provider:error` recovery matcher learned the gateway phrasing (`"tool arguments are not valid JSON"` / an unterminated-string JSON error naming a tool call), so already-bricked sessions strip the corrupt calls and retry instead of looping on the 400.

- **compaction - the trigger trusts provider usage, not just the local estimate.** The chars/4 heuristic UNDERcounts dense code (~3.2 real chars/token), so a session could sit at 100% of the window with the estimate still under the gate -- the window then died mid-tool-call with `finish_reason=length` before compaction ever fired. The CONTEXT trigger now also compacts when the provider's reported prompt size for the last call (net + cached) exceeds the budget, with the estimate kept as the pre-first-call signal.

- webui - sidebar now resizable

- **webui - `trustedProxy` knob for the login throttle.** Behind the recommended TLS reverse proxy the login rate limiter keyed on the proxy's IP, so every user shared one bucket and a single probing client could escalate the lockout ladder (up to the 24h cap) for everyone; an `x-forwarded-for` seen with no proxy configured now logs a one-time warning, and the non-loopback bind warning names the consequence. Set `webui.trustedProxy` to the proxy's IP or CIDR and the header is believed only from that peer, resolving the client by scanning right-to-left for the first untrusted hop; a header from any other peer is ignored (fails safe: coarse bucket, never spoof-driven bypass). Malformed values fail startup.

- **webui - reasoning visibility** a per-browser preference with a header toggle button.

- **session log - tool-result images persist as the TOOL_RESULT entry's images sidecar.** The executor stores a tool's images on `Message.images`, never in content parts, so the writer dropped them: an image shown live was gone on every rebuild path. `messageToLogEntry` now carries a non-empty `Message.images` onto the entry (gated to the TOOL_RESULT source), and all three rebuild paths -- replay slice, browsed-log mapping, in-memory history replay -- carry it through `wireImages`, the one egress cap (over-cap stored bytes come back as skipped+note, the frame survives). Imageless writes omit the key entirely (old logs byte-identical); display persistence only -- a stored image never rides a rebuilt provider-context message, and base64 stays out of the search corpus and the index mirror.

- **llm-client - model reasoning is mangled on replay like everything else.** A model-authored `reasoning_content` echoed back through the serialize gate carried real protected markers onto the wire on replay; it now goes through the same trust-resolved mangler as content and tool_calls.

- **prompts - directory scan sorted; name collisions resolve deterministically.** `readdir` order is filesystem-dependent, which made same-name prompt resolution a filesystem lottery between hosts; the scan now sorts by name, so the same prompt wins everywhere.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.15.1...v0.16.0

## [v0.15.1] - 2026-10-27

- interactive cli - foreground interactive programs called in shellMode handle input/output better, no longer eats half the keypresses and renders strangely.

- **provider:response - `refuseToolCalls` patch.** A handler can now make core refuse every tool call in a response: each call is paired with a tool result carrying the refusal's `reason` without executing, an optional `trailingNotice` persists after them as a harness system-notice, and the loop continues. The length-truncated refusal moved from the agent loop into `tool-call-repair`. With `toolCallRepair.enabled: false` a length-stopped call is no longer refused and fails schema validation generically.

- **config - schema `minimum` bounds** A schema property can declare `"minimum"`; the bound applies to every resolution layer, and a violating value is treated like a failed cast (fall through to the next layer, then the default). Config-file violations are a hard startup error via config validation; CLI/env values fall through silently, so one bad number can no longer override a sane default. Fields now bounded:

  - `uploadLimits.maxFileSize` / `maxImageSize` / `maxFiles` -- min `0` (0 = reject-all posture; negatives rejected every upload)
  - `maxIterations` -- min `1` (0 reads as "unlimited" but actually ended the run at the wrap-up call)
  - `maxToolCallsPerIteration` -- min `0` (0 = no tools)
  - `contextLimit` -- min `1` (0 poisons the compaction math)
  - `maxEmptyRetries` -- min `0` (0 = no retries)
  - `bashTool.bashTimeoutMs` -- min `1` (0 arms a ~1ms kill timer via the timeout clamp)
  - `bashTool.maxTimeoutMs` / `maxToolOutputLines` -- min `0` (falsy "cap disabled" / suppress-all stay legal)
  - `coreTools.readToolLimit` / `maxImageSize` / `findMaxResults` / `grepMaxResults` / `maxEditInputSize` / `maxToolOutputLines` -- min `0`

  `taskLanesPerProvider` is deliberately unbounded: below 1 means unlimited.

- **config - root `uploadLimits` key.** The upload size ceilings (`maxFileSize` / `maxImageSize` / `maxFiles`) moved from `fileAttachment.*` to a core root key, so the upload posture resolves with or without the `file-attachment` / `websocket` / `webui` extensions enabled and every consumer reads the same resolved numbers. The old `fileAttachment.*` keys keep working as deprecated aliases (root wins when both are set).

- **mcp-client - `elicitation/create` now asks instead of failing.** A stdio MCP server's mid-tool-call request (payment confirmations, credential prompts, out-of-band approvals) now uses the same path the question tool uses: a held elicitation re-presents after a restart exactly like a question-tool call and the answer lands as that call's real tool result. Interrupting answers `cancel`; nobody available to answer answers `decline`.

- **web-search - DDG captcha challenges are relayed to user.** When DuckDuckGo's anomaly detection fires, the challenge reaches a human: a tile-solve page mounted on the webui's existing port or inline tile URLs plus a `tiles="3,5,6"` argument in the text-only CLI; the next search relays the picks and retries. The pass is IP-bound, so the answer has to originate from the challenged host.

- **config - booting with a dead provider is faster and quieter.** `/v1/models` fetch failures surface as one clean typed error line instead of a stack dump per reason, `info` / `profiles` / `show-prompt` build config once per invocation instead of rebuilding (and re-probing) per subcommand, and the model registry probes providers in parallel -- one timeout burned, not N.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.15.0...v0.15.1

## [v0.15.0] - 2026-10-26

- [BRK] **config - `./config` auto-discovery removed (security).** The config resolution no longer reads the current working directory: a cloned repo shipping `config/defaults.json` silently owned the session -- repo-set `extensionPaths` load third-party code at startup, repo-set provider URLs redirect conversations and the API key. Chain is now CLI `--config-dir` > `HOTDOG_CONFIG_DIR` > `/etc/hotdog` > `~/.config/hotdog` > bundled example. Explicit opt-in is still available (`hotdog --config-dir config`, `HOTDOG_CONFIG_DIR=./config`), and unflagged resolution in a directory that has `config/` warns once, naming the skipped directory. Side effect: a stray `config/` directory can no longer shadow your global config either.

- **edit tool** - a miss now reports the nearest region and the first divergent line.

- bugfix - steering during the final response's streaming no longer drops the message.

- **websocket - loopback set widened.** now accepts the whole `127.0.0.0/8` range and every `*.localhost` name, not just `127.0.0.1`/`localhost`/`::1` -- browsing the webui at `http://app.localhost:PORT` or `127.0.0.2:PORT` was refused as cross-origin. Suffix-bounded, so `evil.localhost.attacker.tld` stays foreign. `LOOPBACK_HOSTS` became `isLoopbackHost()` in `websocket/origin.ts`.

- **interactive-cli** - explicit manual /redraw -- try re-drawing in case the output goes weird

- **skills** -  mid-run /skill activation steers instead of appending to context mid-await

- **tool-call-repair** - block and guide for hallucinated QFN proxy urls

- **rescue `--json` envelope.** Fatal-config guidance stays off stdout so the envelope stays parseable.

- **cli - usage errors exit 2**, and rejected argv echoes back spoof-safe.

- **tokens - context-window fill gauge** against the model's `contextLimit`.

- **sessions cleanup/delete - reclaim leaked baton mirrors** (paired plus age-gated orphans).

- **fuzz suites.** added fuzz suites covering SSE framing, stream-processor deltas, session-log and workflow-journal replay, MCP stdio framing, spoof neutralization, workspace path policy, gitignore, brace expansion, html-to-markdown, the tool-call repair grammar, the JSON-Schema validator, wire-format-xml, rescue/jsonc, output truncation, the fetch SSRF guard, renderer input parsing and widths, tool diffs, json-lines, and CLI arg parsing. The fixes below came out of this sweep.

- **fetch - SSRF guard tightened.** Private-address refusal now covers IPv4 multicast `224.0.0.0/4` (`239.255.255.250` and friends read as public before), the translator-local `::ffff:0:0/96` prefix (`http://[::ffff:0:127.0.0.1]/` serializes to `::ffff:0:7f00:1`, which walked past the old check), and the deprecated IPv4-compatible IPv6 form (`[::127.0.0.1]` serializes as `::7f00:1` and is now unwrapped and re-checked as v4).

- **gitignore** - a crafted `.gitignore` can no longer hang hotdog. patterns with several `*` runs (`*a*a*a*a*a*b`) backtracked exponentially -- seconds on a 200-char path, never for ten-plus stars. The rewrite also better aligns git: `/build` no longer matches a nested `build`, `a/**` matches work as expected, and malformed classes like `[z-a]` never match instead of throwing out of `new RegExp`.

- **context repair - unmatchable tool_calls are stripped.** A tool call with an empty id, a duplicate id, or a non-object entry can never legally receive a tool result; repair drops them before the pairing walk instead of leaving a dangling call that 400s the provider request.

- **workflows - garbage journals are tolerated.** Scalar and torn lines in `run.jsonl` are inert noise for resume and interruption scans instead of crashing them.

- **md-parser - adversarial nesting capped** and inline scans linearized, so pathological markdown from a fetched page or model output cannot stall the renderer.

- **session-index - quarantine gates on corruption codes** and self-heals mid-run instead of quarantining on anything unexpected.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.14.0...v0.15.0

## [v0.14.0] - 2026-10-22

- **interactive-cli - Enter steers mid-run.** A submitted line while the agent is running is injected as steering -- delivered before the model's next call instead of waiting for the turn to end -- and a still-undelivered submission shows a `↑ queued: ...` chip row in the frame. The frame's top row is now a status line: turn count with state (`#3 · working`, `#3 · waiting for lane`), plus a cost suffix only when `modelPricing` covers the session model. Esc/Ctrl-C interrupt, Ctrl-D on an empty buffer quits. On legacy, mid-run submissions still queue and no status/chip rows appear.

- **interactive-cli - split renderer is now the default.** The managed bottom-region renderer -- streaming text and in-flight tool calls painted live above the prompt, transcript rows committing into native scrollback so they stay and scroll -- now mounts by default in interactive sessions. The gates are unchanged: both stdin and stdout must be TTYs and `TERM` must not be `dumb`, so piped, redirected, and CI output is byte-identical to before regardless of the knob. `uiInteractiveCli.renderer: "legacy"` stays the kill-switch and rolls back exactly, with no globals touched.

- **split sessions run on a hand-rolled raw-mode editor.** `node:readline` is gone from the split path (legacy only). Partial escape sequences reassemble, so a fragmented arrow key can never masquerade as an Esc interrupt; history, kill-line, and the completion popup live in the frame; an interrupted input parks in a draft slot instead of vanishing. A crash now runs the full teardown -- terminal restored, error reported, non-zero exit -- instead of leaving the shell in raw mode.

- **tool-call lines no longer print raw JSON.** Calls render human-readable summaries everywhere: single-key args bare the value, multi-key args read `key: value · ...`, multi-line values collapse to `N lines, M chars`, and unparseable model input passes through so you see what it sent. MCP passthrough calls summarize the same way. Tools can declare per-parameter display policy (`argDisplay`: first-line preview with size stub, shell-syntax highlighting) instead of sinks hardcoding tool names -- bash's command preview and coloring are its declaration now.

- **Tool-call colors live in the palette.** `arg_key`, `shell_command`, `shell_operator`, and `arg_separator` resolve through `ColorPalette` like every other knob -- tunable from a theme file or the `colors` config, and `monochrome` no longer leaks hues. Dark defaults retuned (light-cyan commands, dim operators); light themes get a blue accent. Glued operators arm the next command too (`echo hi; ls` highlights `ls`), and only the command value gets the shell pass -- summary labels and size stubs stay plain.

- **Tab completes unique matches in place.** When Tab resolves to exactly one candidate -- the full list, the prefix-filtered matches, or a deferred provider reply -- it writes straight into the buffer instead of popping a one-row popup you Enter away. Multi-candidate behavior is unchanged (popup, Tab/Shift-Tab/Up/Down cycle, Enter accepts), and `data` / `data/` from different completers count as one directory candidate.

- **Session logs record the system prompt.** The built prompt is appended as an audit row at the first turn, and re-recorded whenever it actually changes mid-session (a `/model` switch, a prompt rebuild). Replay still regenerates it dynamically, so resume behavior is unchanged, and `hotdog review <session>` now prints its `[SYSTEM]` section.

- **webui tool-call headers reuse the terminal's arg summary.** The wire carries the same ANSI-free `argsSummary` the CLI prints, live and in log replay, so a multi-line bash call shows `git status… (2 lines, 431 chars)` instead of a raw wall of text.

- **Restart durability for workflows and tasks.** A process kill used to orphan in-flight work silently. Workflow runs whose journal has no terminal event are now marked interrupted on disk and listed by `workflow_status` with a re-dispatch hint (`workflow list` names them too); `plan_status` and `task_status` answer "interrupted by restart" for delegated tasks that never ended. Nothing auto-resumes -- resuming stays a human decision.

- **Workflow runtime timeouts are opt-in (`workflows.enableRuntimeTimeouts`, default off).** The runtime-cap kill was taking down near-complete workers, and the kill is terminal: it fails the node immediately and skips the rest of its retry ladder. `workflow_validate` still validates `maxRuntimeMins`, so graphs stay portable for when the toggle is on.

- webui - security - spoof-safe markdown render


**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.13.0...v0.14.0

## [v0.13.0] - 2026-10-20

- `$HOTDOG_DATA_DIR` (`<data>`) can be set to change where sessions/workflows/temp data is saved. defaults to ~/.cache/hotdog/

- [BRK] workflows directory moved to `<data>/workflows`
- [BRK] task-lanes directory moved to `<data>/task-lanes`
- **Auto-migration at startup.** The first run after upgrading moves a `workflows/` / `task-lanes/` dir found at the old sessions-dir location into the data dir (copy+delete across filesystems, e.g. `HOTDOG_SESSIONS_DIR` on tmpfs). If BOTH the old and new location exist, nothing is merged or deleted -- a warn names both paths and the new location wins, so a pre-upgrade process (webui daemon) is never cut out from under. Set `workflows.path` / `taskLanesDir` explicitly to keep data wherever it is.

- **split renderer kill-switch (`uiInteractiveCli.renderer`).** New `legacy` | `split` knob (default `legacy`, byte-identical to today) gates the stage-2 split-region terminal renderer in the interactive CLI: under `split`, transcript rows commit into native scrollback, readline paints into a managed frame, and diagnostics/stderr writes are arbitrated instead of fragmenting the frame. The renderer only mounts when stdin *and* stdout are TTYs; piped or redirected sessions always take the legacy path. Set `{"uiInteractiveCli": {"renderer": "split"}}` to try it; `legacy` rolls back with no residual global patches.
- **opt-in cost display (`modelPricing`).** A local model-name -> per-million-token rate table (`input` / `cachedInput` / `output`, `cachedInput` defaulting to 0 like the tracker's free-cache house model) adds a `cost:` line to `/tokens`, for the session and the last call. Display-only: no session-log records, no network fetch. Unset key = byte-identical display; a configured table with no entry for the session model says the model is unpriced instead of guessing.
- **model setter is a no-op on the same value.** `agent.model = <current model>` no longer fires `MODEL_CHANGE` or rebuilds caches, so every resume stopped writing a redundant model-change record into its own log. Real switches behave exactly as before.

- **baton stash is per-session.** The popped tail mirrored by `pass-the-baton` now lands in `<sessionsDir>/<session-id>.baton.json` instead of a shared `baton-popped.json`, so two sessions popping at once can no longer clobber each other's stash.
- **baton stash cleanup and id guard.** Abandoned batons (cancelled/errored turn, context rewritten, missing continuation seam, failed handoff) now unlink their `<session-id>.baton.json` mirror instead of leaving it behind; the mirror is only written when the session id passes the same traversal guard as the session logs (`isSafeSessionId` in `session-log.ts`), and an unsafe id degrades to the in-process stash only.

- **Tool exec plane ships on again.** `toolExec` default returns to `worker`. The crash behind the v0.12.1 rollback was the executor mount plan mishandling a `/`-mounted scenario; fixed in `exec-plan.ts` with regression tests.

- [BRK] dropped the dead `webui.maxAgeSecs` config key (no consumers since the run-3 housekeeping work); a config that still sets it now fails startup validation ("additional property not allowed") -- delete the key.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.12.1...v0.13.0

## [v0.12.1] - 2026-10-18

- set tool exec plane default to prior behavior, "inline", due to discovered tool crash that will be fixed in next release.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.12.0...v0.12.1

## [v0.12.0] - 2026-10-18

- [BRK] dropped support for bun older than 1.4.2.

- [BRK] the task-lanes ledger moved to `<sessionsDir>/task-lanes` (was `<configDir>/task-lanes`). The slot files are ephemeral, so the old dir can just go; only matters if you shared the ledger across machines via a mounted config dir -- share the sessions dir instead. An explicit `taskLanesDir` still wins.

- **speech-to-text input.** Dictation in the webui (mic button) and the interactive CLI, against any OpenAI-compatible audio transcriptions endpoint -- `sttUrl`/`sttModel` or an auto-picked audio model.

- **compaction: `pass-the-baton` is the new default -- no more summarization call.** The summarization request was the biggest a session makes (re-ships the entire conversation) and its output invalidated the prefix cache for the next one; on local runners compactions took ten minutes or timed out. Now the newest messages pop off, the model is told to wrap up and hand off, and the session continues on its own handoff summary with the popped tail re-appended verbatim. Kept context stays byte-identical, so the prompt cache keeps serving. Context-overflow errors from llama.cpp/Ollama/LM Studio/vLLM rescue through the same path. Keep the old behavior with `/compact summarize` or `compaction.strategy`.

- **session durability: crash, restart, continue.** The session log (protocol v2) now fsyncs records around every tool call, question, and turn: on resume, an interrupted tool call reads as *started* (outcome unknown -- verify before retrying, never blind-retried) or *never-started* (safe to retry); a pending question re-presents in the CLI and the webui; a turn that was mid-flight auto-resumes as a continuation turn. Five consecutive auto-resumes with no progress park the session -- only a manual resume brings it back, so a crash loop can't thrash. A disposable `sessions.sqlite` index (rebuilt from the logs by a directory sweep) backs the sidebar state. The webui re-attaches to *your* session with a replay cursor -- delta when it's safe, full replay when not, never a duplicate or a gap -- and the server drains in-flight turns to their commit point on SIGTERM. v1 logs still load, but their tails never auto-resume.

- **tool exec plane: out-of-process executors with a bubblewrap fence.** Tagged tools (`bash`, `read`, `grep`) run on a worker plane inside a bwrap jail when the platform provides one: fresh tmpfs, read-only system dirs, writable only the session's workspace roots plus a private scratch -- no `$HOME`, no hotdog config, no sibling sessions; the harness checkout rides the jail read-only (its `.git` is readable, writable only in a repo-rooted session). `execFence` defaults to `probe`; `hotdog info` reports the posture. Cancelling a run now kills the whole process group, a dead executor reports `[tool-exec crashed]` and re-fills, a broker respawns up to a cap and then shows degraded in `hotdog info` and the webui header, idle entries reap after 5 minutes, and the `envScrubbing` opt-out finally reaches the plane.

- **tool calls carry their semantic header everywhere.** The CLI prints each tool's display line instead of raw args JSON, and webui tool blocks render the header with the args behind a collapsed pretty/raw toggle -- edit calls render as a diff. `bun run preview` renders the real components into a standalone page for design review.

- **webui subagents, overhauled.** Chips show a one-line step label with a status glyph instead of a wrapped id plus badge, bounded at two rows with the rest behind a "+N" chip; steering is wired up; panels mount as their own render subtree with one flush per animation frame, so streamed tokens no longer re-render the whole page; the feed is session-scoped with buffered replay on reconnect, and reasoning deltas get their own dimmed lane. Elapsed clocks count active turn time, not wall time.

- **session resume restores profile and model.** Interactive, one-shot, and webui replay on the profile the session ended on -- a cold resume no longer rebuilds on `default`, and switching profile doesn't clear it.

- webui session turns now queue on the provider lane -- two live sessions wait their turn instead of hammering one backend.

- fix bash approval bypasses: inline-code flags now bail when bundled or glued (`bash -lc '...'`, `python -c'...'`), and path *deny* rules match bare filenames (`rm secrets.env`) resolved against the segment's `cd`-tracked base.

- fix forgeable file-watch notices (experimental, opt-in): file names could spell a wire tag in the harness-trust `system-notice`. Interpolated paths now go through a shared `sanitizeNoticeText`.

- fix mid-run `/model` switch leaving the rest of the turn without a system prompt.

- an explicit `--config-dir` / `HOTDOG_CONFIG_DIR` that does not exist now fails at startup instead of silently falling through to built-in defaults.

- fix subagent hangs around the `question` tool: the provider lane is released while waiting; interrupts and `task_followup` while a worker sits in a question now settle; stale pending questions outliving their task get cancelled.

- webui misc: activity panel rebind no longer orphans its previous mount; numbered loose lists and cold-session-view rendering fixed.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.11.3...v0.12.0

## [v0.11.3] - 2026-10-07

- **question tool - a pending question survives a tab refresh.** A `question` blocked when the webui reconnects now re-renders its card after history instead of hanging with no UI to answer. Replay moved from the SessionManager's QUESTION-event buffer to the question bridge itself: on attach or session switch the server peeks the live pending question.

- **webui - `wss://` on https pages.** The chat socket URL hardcoded `ws://`, which browsers block as mixed content on an https page.

- webui - dropped the pulsing glow on the connection indicator

- **evals** - added independent evals runner and a first easy series `kielbasa-1`

- **webui - attachments render inside the user bubble.** @-ref uploads echoed as an extra `SYSTEM_MESSAGE` per file while the bubble itself showed the file-include part's raw JSON. The user-message event now carries the text plus a `files[]` view, rendered as collapsible boxes in the bubble -- live, session replay, and cold log replay. `SystemMessageEvent` loses its `files` field.

- **Removed `--no-stream` / `stream` config (breaking).** The flag only gated display -- the request path always streamed -- so `--no-stream` runs silently dropped the answer. Output is now always streamed; `--no-stream` fails fast as an unknown flag and `"stream"` in `defaults.json` surfaces as an unknown key in `hotdog rescue`.

- **fetch tool returns images.** A fetched PNG/JPEG/WebP/GIF now attaches to the tool result as a base64 `image_url`, exactly like `read` -- a vision model can look at a chart or screenshot straight from a URL. Gated by `modelAcceptsImages` before any bytes are read (fail-closed on text-only models), capped at the shared 10MB image limit with a streaming byte cap so endless streams get cancelled, not buffered. Other `image/*` types (e.g. svg) keep the text path; `HEAD` still returns headers only.

- **@-ref image attachments get their own size budget.** `fileAttachment.maxFileSize` (100KB) gated text and images alike, so screenshots over 100KB were silently dropped from @-refs even on a vision model -- while `read` saw them fine under its 10MB cap. New `fileAttachment.maxImageSize` (default 10MB, matching `read`) applies to images; text budget unchanged. The webui Attach button shares the split: `image/*` uploads over the websocket are sized against `maxImageSize`.

- **llama.cpp model-modality detection.** `fetchModels` now understands plain llama.cpp's `/v1/models` shape, not just llama-swap: context from `data[].meta.n_ctx`, vision from the ollama-style `capabilities` list, `aliases` expand. When the payload has no modality data it falls back to `/props`. Vision models on bare llama.cpp now report `inputModalities: ["text","image"]` without hand-editing provider config; non-llama.cpp providers see no extra requests.

- **`--disable-env-scrubbing`** CLI flag: turns off env scrubbing for agent-spawned subprocesses (bash tool, MCP stdio); children inherit the full environment. Default stays scrubbed.

- **provider health tracking.** A dead provider looks idle -- the preferred placement target -- until a task locks onto it and burns its retries on connection-refused. Placement now consults reachability verdicts: a sweep every `providerHealthCheckIntervalSecs` (default 30, `0` disables the timer) probes each provider with a resolvable url -- `/v1/models` for `fetchModels: true` providers, which doubles as a live catalog refresh upserted into the running registry, `/health` otherwise -- and connection-level task failures (refused/DNS/reset) demote a provider immediately, active even at `0`. Reachability is status-agnostic: a 500 or a stalled generation still proves the socket answers. Recovery clears through a successful probe or any task completing a turn, so demotion is never process-permanent. A down provider is skipped during multi-candidate placement unless every candidate is down (fail-open); pins are never rerouted. `hotdog info` shows the per-provider `up`/`down` verdict.

- **fix tool-result blindness on strict chat templates.** Since the tool-result part refactor, `role: "tool"` messages rode the wire as part arrays; llama.cpp/Ollama templates interpolate tool content as a raw string and choke, so some models effectively never saw tool results. Text-only tool content now collapses back to a plain `\n`-joined string on the wire; arrays with non-text parts (images) stay arrays.

- **show-me now uses the OpenAI Images API** (`POST {provider-url}/v1/images/generations`, `response_format=b64_json`). Diffusion backends don't mount image models on chat completions -- they 404 there.

- **marker-mangler - chatML tokens are escaped too.** ChatML control tokens (`<|im_start|>`) in untrusted text are rewritten to a safe form and reversed on output -- chatML markers survive enough model templates to be common breakage.

- added `SECURITY.md` (security policy / reporting)

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.11.2...v0.11.3

## [v0.11.2] - 2026-09-29

- **Workflows: validate-is-save, file dispatch, and graph params.** Manager tool `workflow_save` is gone. `workflow_validate` now saves a valid design on the spot (as `<name>.workflow.yaml`, returning the path) and also accepts `file` to re-validate an existing graph. `workflow_dispatch` takes `file` (path or bare name resolved against the workflows dir) instead of pasted `yaml`, closing the loop so validation is a required step and designs avoid round-trip through the transcript. Graphs can declare a top-level `params` block (id -> default, empty = required) and reference values as `{{params.x}}` in any string; `workflow_dispatch(args={...})` and the CLI's repeatable `--param key=value` fill them, making saved graphs reusable templates. Substitution runs on the parsed YAML tree, so values can't inject graph structure.

- fix regression in startup `--profile` tool filtering, causing tools to be loaded based on the default profile regardless

- task-lanes - fix address issue causing cap+1 lanes on providers

- fix frontmatter-only (empty body) task agent profile

- updates to example profiles (meta updates, new manager)

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.11.1...v0.11.2

## [v0.11.1] - 2026-09-28

Small but important fix to solve an issue causing hangs when using task-lanes (lanesRetryTimer storm)

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.11.0...v0.11.1

## [v0.11.0] - 2026-09-27

This one's a footlong! Biggest new features: optimizations for local models, local infra subagent fan-out, /profile switch, session rewind/forking, tab completions in the webui.

- **Profile-bound model groups.** A worker profile can bind fanout itself: add a `group` field (frontmatter or in-config) naming a `modelGroups` pool, and every `delegate_task` / workflow node routed to that profile places across the group without the manager naming a group -- same precedence as everywhere (`pin` > `worker_model` in any form > profile `group` > profile `model` > default). `group` is mutually exclusive with `model` (group wins, warned at spawn), and a profile `model` spelled `group:<name>` now fails loud at spawn with a pointed error instead of launching with the literal string as the model. Groups remain worker-only: `applyProfile` skips a group profile's model with a warning, keeping the session's current model. `delegate_task`'s tool description now lists the declared groups so the manager can see what exists.

- **Workflows: multi-agent DAG orchestration.** A workflow is a YAML graph of worker nodes -- saved as `config/workflows/<name>.workflow.yaml` or designed by a manager -- where each node declares a profile, a model pin/requirements, inputs from upstream nodes, and a machine-checked accept gate: its declared output files must exist fresh inside the run dir plus a `<node>.verdict` file whose first line is `pass|fail|reject`. CLI: `hotdog workflow validate|render <file>`, `run <file> [--id <run-id>]` (foreground with live node lines, Ctrl-C cancels gracefully; one dir per run with an append-only `run.jsonl` state log; `--id` resumes a previous run, reusing only completed nodes that still verify on the filesystem, which `reconcile` reports on), plus `list`, `status`, `reconcile`, `cancel`. Manager tools `workflow_validate` / `workflow_save` / `workflow_dispatch` / `workflow_status` let an orchestrator profile design, persist, and dispatch graphs without polling -- completion posts to the delegating session on the task-completion path -- and `/workflow` / `/followup <node> <message>` list, inspect, cancel, and steer runs. Config `workflows`: `path` (default `<configDir>/workflows`), `maxNodes` (soft cap 8, hard ceiling 32), `maxRuntimeMins` (30).

- **Cross-provider placement fanout (`modelGroups`, provider `noSpread`).** Spawn model resolution now produces an ordered *placement plan* instead of a single pick, and TaskManager admits it lane-aware: the first candidate whose provider lane has capacity wins, locked for the task's lifetime. Two `delegate_task` calls with no model given now run in parallel across the providers carrying the default model's copies (warm llama-swap nodes preferred among those with room; the `/running` peek re-ranks queued tasks at placement time) instead of serializing behind one lane. `modelGroups` declares interchangeable pools (`mid-level: [qwen3.8-flash-next, llama-3.3-70b]`), referenced as `worker_model: "group:<name>"` or the workflow node `group` key -- placement degrades to the next free member instead of queueing, while bare-name copies never degrade. Strict pins and provider-qualified explicit values never fan out; `noSpread: true` on a provider keeps it off implicit fanout (explicit members and pins still land there). A multi-candidate task can return while still `queued` unplaced (`task_status` shows the intent, provider null, until a lane is granted), and a first worker on a cold copy pays one model swap by design. `spawnTask` now refuses an id already held by a queued/running task instead of silently orphaning the live one.

- **Empty-response-after-tools nudge.** When a completion arrives with no text and no tool calls while the context tail is a tool result (a common local-model stall that silently abandoned the task), the harness persists a `system-notice` asking the model to continue and advances the loop instead of stopping.

- **Loop detector** (`src/extensions/loop-detect/`, on by default). Hashes each tool call as (name, canonicalized arguments) and watches the tail for two spin patterns: k consecutive identical calls (default 3) and strict A/B/A/B ping-pong (default 4). Escalation follows the streak: a `system-notice` nudge injected before the next request, a stronger nudge at 2x, then `agent.cancel()` with a user-visible message at 3x. Every escalation fires the `loop:detected` hook (`{ agent, toolName, kind, streak, level }`). Per-session state, dropped on context replacement (compaction/rewind/`/clear`) and session end; tune via the `loopDetect` config block.

- **`/undo`, `/rewind [N]`, `/fork [N] [prompt]` -- turn-level time travel.** A turn is a user message plus everything after it until the next user message (tool chains never split). `/undo` drops the last turn; `/rewind [N]` drops N (default 1). Rewinds persist: the session-log extension checkpoints the log with a `reset` entry followed by the surviving messages (append-only, undone history kept above the marker for audit) -- the previously dead `reset` replay support in core finally has a writer, which also fixes resumed sessions replaying history that `/clear` removed. `/fork [N] [prompt]` branches a new session from N turns back (default 0 = full copy) and switches to it (interactive CLI re-attaches the channel; the source stays attached for `/switch` back); an optional prompt is enqueued by the UI only after its channel/socket is re-targeted onto the fork (interactive CLI and webui alike) -- core's `forkSession` never touches the prompt, so the fork's first output can never fire before anyone is listening. Session-mutating commands (`clear`/`undo`/`rewind`/`fork`) are rejected while a run is active -- replacing context mid-turn corrupted both histories. The webui handles `/fork` consistently with the interactive CLI: the ws layer registers the forked session's UI metadata, re-targets the requesting tab (sessionCreated + history replay), then enqueues the optional prompt there; `forkSession` itself also refuses to fork a running session (direct-call guard) and mirrors `create()`'s current-session ordering around `SESSION_CREATE`. New core pieces: `trimTurns` (`src/core/context/rewind.ts`), `context:rewound` hook, `Agent.rewindContext()`, `SessionManager.forkSession()` injected into agents as the `forkSession` seam (same pattern as `enqueueCallback`).

- tool-call-repair - handle a second kind of problem, when the JSON can end up malformed - interrupting a hung stream could leave an assistant message with truncated tool-call arguments (invalid JSON) in history; a llama.cpp-style backend then throws error 500 every subsequent request ("Failed to parse tool call arguments as JSON ..."), bricking the session. Now removes broken tool calls and retries.

- **`--json-schema` structured output for one-shot mode.** can be a file path or inline JSON object.

- **`/profile` command added** (list + switch). New extension `src/extensions/profile-switch/` adds: `/profile` lists profiles marking current; `/profile <name>` and `/profile:<name>` to switch.

- **rescue subcommand - config diagnostics that survive a broken config** -- a syntax error in defaults.json (the most common breakage: JSONC comments, trailing commas) would throw inside the early so every subcommand died with a one-line parse error and there was no way in. New core subcommand `hotdog rescue [fix]`: prints the config-dir resolution chain, diagnoses defaults.json along the chain (explicit `-f` overrides), and for broken files shows the parse error with an engine-independent line/column caret locator, repairs BOM/line-and-block-comments/trailing-commas, and with `fix` rewrites the file keeping a `.bak` (never clobbers an existing backup); non-fixable breakage gets the marked position. When JSON parses it also warns on unknown top-level keys ("did you mean" via shared `suggestCandidates`), silently-won duplicates, and core+extension schema violations (`validateConfig` against raw normalized file + registry schemas), plus system_prompt.md/profiles-dir presence.

- [BRK?] **bash-tool brace expansion fix** -- `BashTool.execute` was previously spawned with `shell: true`, which uses `/bin/sh` (dash on Debian-ish systems, where was run); dash has no brace expansion, so `mkdir -p x/{mcp,openai,sse}` created one literal `{mcp,openai,sse}` directory. Now uses 'bash' explicitly. Slight chance of breakage if you were using this in a slim container with `sh` but without `bash`.

- **`hotdog info`** added an `Extensions` section: every extension discovered in the scan paths, shows `(disabled)` if `enabled: false` in config (incl. schema defaults like user-gate's off-by-default), `(not loaded)` if enabled but excluded (autoload off, list selection, or `create()` returning null -- e.g. subagents on non-manager profiles).

- **`$VAR` interpolation in config files.** a string that is *exactly* `$VAR` or `${VAR}` resolves from `process.env`. Whole-string only -- `"http://$HOST"` / `"cost $5"` untouched.

- **webui - tab completion in chat input** -- Tab opens the popup, Tab/Shift+Tab/arrows cycle, Enter accepts (Escape first to submit raw), Esc/blur/edit dismiss, mousedown accepts without caret loss, invalidation token so a late reply can't reopen a dismissed menu.

- **tab completion for bare filepaths** -- file-attachment completion matcher/handler now also trigger on bare path-looking words (`./x`, `/x`, anything containing `/`) in addition to `@`-prefixed attachments; values are returned without the `@` in that case (prefix preserved, e.g. `./te` -> `./test.txt`). Plain prose like `test.txt` won't trigger (no `/`, no leading `.`); slash-containing prose like `and/or` does trip the matcher but the handler yields no matches and thus an empty list (readdir of the nonexistent `and` dir hits the catch-all), so it should be harmless in practice. 

- security
  - env scrubber - widen to redact *_PWD and add extra list in config
  - fetch-tool - widen blocklist for reserved addrs
  - session-log - validate session id before writing
  - marker-mangler - escape dashed-prefixed markers without terminator at end of string

- fixes
  - /compact N - no longer leaves orphaned tool messages, which can cause errors on some backends
  - mcp-client - handle write/stdin errors without full hotdog crash
  - avoid orphaning tool messages when interrupted (ctrl+C, or stop button)
  - fix `--no-log`, was writing log files anyway due to a regression during JS->TS rewrite
  - fix regression with `--compact-debug` - The flag/config promised `compaction.out.json` but nothing was ever written. `_handleCompactCommand` now dumps `{ts, session_id, mode, keep_requested, strategy, settings, messages:{before,after}}` to `compaction.out.json` in the sessions dir
  - file-tools **BOM/CRLF fidelity in the write tools.** silent-corruption bug - bun keeps `\uFEFF`/`\r\n` in utf-8 strings, so the edit trimmed-line fallback mixed bare LF into CRLF files and could drop the BOM when the first line was replaced; append/overwrite wrote model LF into CRLF files and overwrite always dropped the BOM. Fix = detect-on-read, re-apply-on-write
  - /loop + handoff - handoff now supercedes loop deterministically
  - interactive cli - mid-string tab completion clobbered input -- fixed completing `@pac` in `/loop review this software, including @pac<TAB>` replaced everything with `@package.json`

- internals
  - add session teardown hook
  - steering queue refactor (followQueue->steer)
  - `exitCommands` unused config key deleted
  - hook priority system to enable that loop/handoff fix

- experimental/file-watch - notices are no longer injected into every LLM request: each external change is logged **once** as a persistent harness message in the session (quiet until the file is re-read or overwritten). Bash looks count as reads: a successful `cat`, `grep`, print-mode `sed`, or `git diff`/`git status` naming a tracked path resolves its stale flag and write guard.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.10.0...v0.11.0

## [v0.10.0] - 2026-09-19

- **[BRK]** removed the profile-level `role` field. The only "role" concepts that remain are the message-format wire encoding (`Message.role`, role-mapping) and plain prose in user-supplied context files.
  - Profile files with `role:` frontmatter still parse -- the key is dropped and can never reach prompt assembly (covered by tests asserting a profile role can never leak into the system prompt).
  - Config keys `role` and `taskDefaultRole` and the `--role` flag are gone; the `{{ role }}` placeholder was removed from the default system prompt template. If you had a role line, fold it into the profile body.

- [BRK] internals / hooks - pipeline handlers now patch the payload. Whatever a handler returns is written onto the payload, field by field, so every later handler and core read one thing: the payload. This replaces reading "the last handler's whole return value" at each call site, which silently dropped earlier patches — a `provider:request` handler returning `{ modelConfig }` followed by one returning `{ messages }` used to lose the model. Same rule now covers `context` (`{ messages }`), `provider:request`, `provider:response`, `tool:result`, `tool:call`, `input`, and `command:dispatch`. Non-object returns (a bare array, a string) are not patches and are ignored. `runHookPipeline()` no longer returns a `lastResult` field; `results` (every return, in order) and `stopped` remain. The now-dead type-guard helpers (`isGateActionBlock/Modify/Continue/Handled`, `isInputTransform`, `isInputHandled`) are removed: call sites directly read the payload's `action`.

- extensions - new opt-in tier: `@experimental` in `extension_paths` loads `src/experimental/` (the setting replaces the default, so use `["@extensions", "@experimental"]` to keep the built-ins). First entry: `file-watch`, cooperative-editing awareness for a shared working tree — it tracks the files a session reads and writes, notices when the bytes on disk stop matching what the session believes, rides that onto each request as a harness system-notice, and blocks an `overwrite` onto a file that changed underneath the session.

- fix - duplicate message delivery in the core agent loop: a UI host calling `run()` after `SessionManager` had already started the loop spawned a second consumer on the same queue, so one queued message could drive two `agent.run()` calls (the loser threw `AlreadyRunning`). `run()`/`runUntilCancelled()` are now idempotent -- a later call joins the active loop instead of racing it.

- tools - a batch of core-tool and extension fixes found by auditing `src/extensions/`:
  - `project_info`: the non-git file listing was computed relative to the process CWD instead of the requested directory, so listing a directory from another launch dir produced absolute/`../` paths.
  - `web_search`: the `results` count entry reported the number of output lines instead of the number of results (e.g. 3 results with descriptions read as 9).
  - `find`: `max_results: 0` was accepted and silently returned "No files found" even when matches exist; it now falls back to the default like any other sub-minimum value. The `file_type` tool schema now documents the empty-file filter (`"e"`) the code already supported.
  - `read`: files above 1MB are now read with a single streaming pass (the whole-file read is kept for small files), so paginating a multi-GB log no longer materializes the entire file in memory per call.
- config - removed two dead config keys: `coreTools.maxDiffSize` and `handoffTool.systemPrompt` (declared in schema and docs, read by no code). Added the missing `layers` block to the `loop` config schema, which had left `loop.*` settings outside the config resolution pipeline.
- `question` tool: the schema no longer marks `key` as required — it was always auto-generated from the prompt when omitted.

- hooks - `notifyHooks()` is now awaitable: handlers start immediately in registration order (async ones run in parallel). Core call sites now await it where later code depends on the effect: the tool pipeline (`TOOL_BEFORE_EXECUTE`, `AGENT_TOOL_CONTEXT`, `TOOL_AFTER_EXECUTE`, `TOOL_METRICS`), turn boundaries (`TURN_START`/`TURN_END`), session create/swap, the bootstrap registration hooks, and `SHUTDOWN_CLEANUP`. Previously an async `AGENT_TOOL_CONTEXT` handler could complete its tool-context mount *after* the `TOOL_CALL` gate (e.g. the user-gate approval seam) had already run. Signature note: `notifyHooks()` returns `Promise<void>` (was `void`); unawaited call sites keep the old behavior.


**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.9.2...v0.10.0

## [v0.9.2] - 2026-09-17

- `tool-call-repair` - now handles both xml and chatml style tags, instead of just chatml style

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.9.1...v0.9.2

## [v0.9.1] - 2026-09-17

- added `tool-call-repair` extension: recovers malformed tool calls that often occur with local backend. When it detects a dropped tool call, the response is rewritten in place and the agent's normal tool-execution path runs the calls.
  - Config: `toolCallRepair.enabled` (default `true`), `toolCallRepair.maxRepairsPerTurn` (default `2`, `-1` = unlimited).
  - If you find any broken tool calls going forward, please make an issue on the tracker with the shape of the tool call, so that I can repro and fix it.

- internals
  - `PROVIDER_RESPONSE` became a real pipeline: handlers may return `{ response }` to replace the parsed response before the assistant message is built and tools execute.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.9.0...v0.9.1

## [v0.9.0] - 2026-09-15

- **[BRK]** llm-client / config: the tool-result seam split into two independently-selected seams.
  - `WireFormat` owns the model-facing *markup shape* of harness wrappers (tool results, attached-file includes, system notices): `modelToolFormat`/`--model-tool-format` became `modelWireFormat`/`--model-wire-format` (default still `"xml"`, but the shape -- and the `file-include`/`system-notice` marker protection -- now come from the autoloaded `wire-format-xml` extension).
  - `RoleMapping` owns where the internal `harness` role rides on the wire: the provider/model entry `wireFormat: "system-first" | "developer"` moved to `roleMapping` with the same two ids, registered by the new autoloaded `role-mapping-default`.
  - Tool results now travel as structured parts (tool/status/meta/error/hint/output) through context, session logs, hooks, and UI events instead of pre-rendered text. Rendering is up to each UI. The wire serializer is the only render point for the wire format. Fields are mangled before the format sees them.
  - Wire breaks for extension authors: the `turn:end` hook payload's `result` is `content`, same for the TOOL_RESULT output event; `ToolResult.outputTag` removed; `EXTENSION_PROVIDES.TOOL_FORMATS` replaced by `WIRE_FORMATS` + `ROLE_MAPPINGS`. A seam name configured but not registered by a handler throws `Unknown wire format/role mapping "<name>"`
  - **Config Migration**: a stale `wireFormat: "developer"` config fails on the first request with `Unknown wire format "developer"` -- rename the key to `roleMapping`/`role-mapping`.

- added visual display protection from zero-width characters / bidi spoofing (which a malicious llm could use to hide a dangerous command in an innocent-looking `ask` prompt) by escaping these characters prior to rendering.
- ui-interactive-cli: bracketed pastes whose content is a single line once surrounding newlines are trimmed no longer become a `[Paste #N]` marker -- the trimmed content is inserted inline (a pasted line with a trailing Enter behaves like typing it).
- ~~added experimental sysbox layer for bash-tool~~ -- kernel enforced resource limits, syscall-level sandboxing (seccomp launcher C, Landlock fence, capability probes, cgroup DoS limits).
- removed sysbox layer. Fun experiment but I was not confident enough shipping it. For real isolation run hotdog in a container or VM. More info at `docs/postmortems/sysbox.md`
- approvals - `user-gate`, a **tool-call** approval layer, above the spawn boundary.
  - Opt-in (`userGate.enabled` defaults false -- with `default: "ask"` an on-by-default gate would prompt every user on every call).
  - Grammar is `tool` or `tool.param=glob` -- `bash.cmd=git`, `edit.paths=src`, `fetch.url=https://docs.example.com/*` -- and path values reuse `Workspace` rule matcher (same as `workspace.deny`), matched against the absolute AND the workspace-relative path.
  - Precedence `deny` > `allow` > `default`. `deny` never prompts and cannot be overridden mid-run. `default` can be set to `ask` (interactive), `allow` or `deny` -- allowlist-only, nothing prompts, unrecognized tools and unanalyzable bash deny too. _`default` `deny` recommended in non-interactive mode, like on CI or with `-p`._
  - Bash commands are segmented on `;`/`&&`/`||`/`|`/newline with `cd` retargeting later segments, and the analysis **bails to an ask** on anything that could hide an effect: `$(...)`, backticks, `${}`/`$VAR`, parens, brace expansion, unquoted globs, here-documents, `xargs`, `eval`, `env`, `find -exec`/`-delete`, and inline-code interpreters (`sh -c`, `python -c`, `node -e`, `awk`...).
  - Fails closed -- no seam, non-interactive UI, throwing prompt, aborted run or empty answer all block, with the reason; malformed rule is a startup error and keeps every call blocked until fixed.
  - **What it does NOT stop**: the command is not executed and the final operation isn't checked; nothing enforced at system level once the command is started.
  - Nothing is written to config from a prompt; a session allow is in-memory only, keyed on the tool plus every extracted value.
- added `/show-prompt` command to see the active system prompt, as an interactive slash command and the `show-prompt` subcommand.
- cli - token usage line reworked; now also shows the context window size.
- workspace - now warns and continues when some configured roots are missing; errors only when **all** roots are missing. Also fix workspace handling when a root is `/`.
- extensions - an invalid `extension.json` now throws at load instead of being silently skipped. Fix nested extension import.
- sessions - resuming with an invalid session id now throws instead of silently starting a fresh session.
- sessions - interrupted or missing tool results are healed on load, so a session killed mid tool-call no longer produces API errors on resume.
- agent - fix per-model context-limit lookup; non-default models were falling back to the base limit.
- compaction - an unrecognized model now resolves the default context limit instead of erroring and skipping compaction.
- llm-client - connection errors now report the url being connected to.
- question tool - more robust Ctrl-C handling; clearer error in one-shot mode when no user is connected to answer.
- info - fix skills display.
- internals
  - tool-executor - `toolCtx` is now built (and `AGENT_TOOL_CONTEXT` fires) BEFORE the `TOOL_CALL` gate pipeline, and the gate payload carries `toolCtx`
  - bash-tool - add `truncated="true"` result metadata info when output is truncated, same as find/grep/etc
  - hooks - unrecognized hook name now logs a warning instead of being silently ignored.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.8.0...v0.9.0

# [v0.8.0] - 2026-09-06

Added `utils/jsx` to hook into [bun's jsx support](https://bun.com/docs/runtime/jsx) as a react-like jsx view layer for the UI, and then refactored most of the webui to use that. There's also a bunch of little QoL things and bug fixes in this release.

- llm-client - retries now honor a server `Retry-After` header (delta-seconds and HTTP-date forms, capped at 60s) instead of the fixed exponential backoff; absent or malformed headers fall back to the existing ladder
- llm-client - error responses are now read up to the 200K cap but quoted in the LlmError message up to 2K (with a `[truncated]` marker), so a broken endpoint returning a full HTML page no longer dumps hundreds of KB into the sink, logs, and retry lines
- agent - `run()` is now guarded against re-entrancy: a second overlapping `run()` throws `AgentError.AlreadyRunning` instead of silently interleaving loop state (iteration count, abort controller, stream replay buffers)
- tool-executor - "Tool 'x' is not available for this agent" now suggests near-matching tools from the set the model was offered (case/separator differences first, then prefix/substring near-matches), so a misspelled or case-flipped tool name self-corrects in one retry
- cli - unknown flags are now fatal (exit 1) with a "Did you mean" suggestion when a registered flag is a near-match, instead of a warning that let the run proceed with the flag silently dropped
- session - a throwing channel event handler is now logged at debug level instead of being swallowed silently; other handlers still run
- package - minimum bun bumped to 1.3.1 (the `--only-failures` flag used by the test scripts landed in 1.3.1)

- internals
  - webui - rewrote in jsx
  - marker mangler - compiled escape/unescape regexes are now built once per name pair instead of rebuilt per protected prefix on every escape() call
  - cleanup session - remove unused SessionManager.deserialize and related unused serialize/deserialize hooks
  - task-manager - drop unsafe last-set bus fallback
  - task-manager - release the finished task's Agent reference from the registry when a task reaches a terminal state (completed/failed/cancelled); previously dead tasks pinned their full agent context for the manager's lifetime, an unbounded leak on long-lived hosts like the webui
  - tool-utils - remove legacy parseToolArgs (its invalid-JSON `{input: ...}` fallback was a footgun); subagents now use parseToolInput like every other tool

- CLI colors now honor the NO_COLOR environment convention and TERM=dumb: color output is disabled regardless of config when either is present

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.7.3...v0.8.0

[v0.7.3] - 2026-09-01

This release includes some security fixes for grep/find, expands the default workspace path denylist to include cloud creds, and other improvements.

- find/grep tool - fix argument injection in the fd path: a model-supplied pattern starting with - was parsed as an fd flag (e.g. --exec=rm made fd run rm on every file found, recursively). Same issue with grep/rg. Dash-leading patterns now route to the find fallback, whose -name/-path consume the pattern as a literal, and the positional slot is additionally guarded with a -- separator.
- workspace denylist defaults expanded with cloud/credential directories: `.aws`, `.azure`, `.docker`, `.gnupg`, `.kube` (alongside `.ssh`, `.config`, `.git`). Projects that legitimately keep a directory of one of these names inside a workspace root can carve it out via `workspace.deny` (rules are last-match-wins, so `!.aws` after the positive rule disables it, or configure the exact rule set you want)
- fetch tool SSRF blocklist now refuses Teredo (`2001:0000::/32`) alongside the existing 6to4/NAT64 refusal -- a Teredo packet carries an unchecked (XOR-obfuscated) IPv4 destination; adjacent `2001::` allocations such as provider space (`2001:4860::/32`) and documentation (`2001:db8::/32`) are unaffected
- websocket/webui: renaming a session now sets a display title instead of changing the session's profile; the profile keeps driving behavior (role, tools, model) and is still switched via the profile switcher. Titles are in-memory only and are dropped when a session is rebuilt from a cold log or the server restarts
- ui-session-review-cli - sessions delete subcommand now validates sessionId before confirmation gate
- handoff-tool: listed handoff files that exist and are under the new `handoffTool.autoIncludeFilesUnderBytes` config (default 24KB) are now auto-inlined into the handoff message instead of just listed; oversized, binary, missing, and directory entries are listed with a note (size, `binary`, `not found`, `directory`, or `path rejected`)

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.7.2...v0.7.3

## [v0.7.2] - 2026-08-30

I've been wanting this feature for a while and took a few tries at it - this is the first implementation I'm happy with so it's worth cutting a release.

- ui-interactive-cli: clipboard paste detection and support in the interactive session (bracketed paste mode)
  - does not auto-submit on paste; pasted content appears inline as a numbered `[Paste #N - M lines]` marker in the input line.
  - one backspace, or the Delete key with the cursor on the marker, deletes the whole paste.
  - paste answers in question prompts are normalized the same way and should work the same.

- internal code cleanup, config resolution system consolidated

- removed action dependencies from CI test/coverage runner

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.7.1...v0.7.2

## [v0.7.1] - 2026-08-30

- mcp-client fix regression in http, incorrect DI
- internals code cleanup

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.7.0...v0.7.1

## [v0.7.0] - 2026-08-29

- requirements
  - minimum bun version bumped to 1.2

- [BRK] the placeholder `qwen3.5-0.8b` default model is gone -- when nothing in the model resolution chain (CLI `--model`, profile, env, config `default_model`, provider models) supplies a model, agent creation now fails with a `No model configured` configuration error instead of silently using a bogus model; model-free subcommands (`profiles`, `sessions`, `info`, `show-prompt`) keep working with an incomplete config
  - fix - the `HOTDOG_MODEL`/`AI_MODEL` env layers of the `defaultModel` schema were dead for the final resolved model (only the raw config value reached `resolveModel`); they are honored now

- llm-client
  - `chatStreamCancellable` now cancels the response body when the consumer abandons the stream (cancellation or early return), so the connection is released instead of lingering
  - fix - streaming no longer sees stale provider state: SSE parsing now receives the provider-resolved `baseUrl`/`apiKey`/session id instead of the raw client-level fallbacks, so protocols that read those values while streaming work with per-provider settings
  - `maxRetries: 0` now means exactly one attempt with no retries, instead of falling back to the configured default

- config
  - the previously hardcoded fallback context window is now the `contextLimit` core config key (default `128000`) -- it feeds the model registry fallback, the agent, and compaction, so small-context local models can lower the base limit from `defaults.json`; compaction can override it per-extension via `compaction.contextLimit`
  - **behavior change** -- `extensionAutoload` now defaults to `true` (was `false`); extensions on disk are loaded without being listed explicitly. Set `extensionAutoload: false` to restore the previous opt-in behavior
  - removed dead config keys that were never read: `defaultAiUrl`, `systemPromptDefaultTemplate`, `embeddingsTimeout` / `embeddingsTimeoutSecs`

- workspace
  - `.git` is now in the default deny list; workspace files inside `.git` are no longer reachable by file tools
  - fix - deny-list entries could be bypassed through symlinks that resolve outside the listed path; the resolved target is now checked as well

- mcp-client
  - new `mcpClient.httpTimeoutSecs` config (default `30`) -- bounds HTTP transport requests (connect, headers, body) so a wedged MCP HTTP server can't hang a tool call indefinitely; invalid values fall back to the default, never to "no timeout"
  - per-stream in-memory accumulation is now capped (2M chars) for stdio and HTTP transports; a chatty or hostile server can no longer exhaust memory, and truncated oversized lines are drained (not dispatched) to keep framing aligned

- fetch tool
  - default `maxBodyLength` raised from `8000` to `20000`

- file-attachment
  - fails closed (attachment rejected) when a workspace boundary check throws, instead of propagating the error

- internals
  - the tool-call hook pipeline now fails the call with an error when a hook errors, instead of swallowing the error and continuing
  - tool defs are resolved once per batch of parallel tool calls, not once per call (faster multi-tool turns)

- performance
  - read tool - fewer redundant disk reads for the same functionality
  - grep tool - the native fallback binary detection no longer reads whole file into memory

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.6.0...v0.7.0

## [v0.6.0] - 2026-08-27

- [BRK] the `"builtins"` magic string for extension paths is no longer accepted and now fails startup with a config error -- use the `@extensions` path alias instead

- workspace
  - multi-root workspace support: new `workspace.paths` config (array of directories; entries may be relative, `~`-expanded, or globs). Relative tool paths resolve against the first root; absolute paths must fall inside one of the configured roots. The roots are surfaced in the system prompt environment chunk when more than one is configured
  - **Notice for existing configs** -- legacy `cwdBoundary` / `workspaceRoot` keys are still honored (as a single root) when `workspace.paths` is absent, but their handling changed: they are now validated at startup, so a value pointing at a nonexistent path fails startup with a config error instead of degrading at runtime, and `~` / glob expansion is now applied to their values as well
  - fix - `project_info` path was not bounded by the workspace boundary; it now is, and escaping paths are rejected

- llm-client / tool-executor
  - `maxRetries` now means retries *after* the initial attempt (total attempts = `1 + maxRetries`); previously the value was the total number of attempts, so `maxRetries: 3` gave 1 + 2 rather than 1 + 3

- mcp-client
  - tool names no longer use `server/tool` as the `/` may be rejected by some APIs. Tools now register as `server__tool` with characters outside `[a-zA-Z0-9_-]` sanitized
  - tool registry now rejects names outside `[a-zA-Z0-9_-]` at registration, so a bad name fails fast instead of failing every LLM request

- bash tool
  - model-requested `timeoutMs` is now sanitized and clamped: invalid values (zero, negative, non-numeric) fall back to the configured default, and valid values are capped by the new `bashTool.maxTimeoutMs` config (default `600000`)

- fetch tool
  - transient failures (timeout, abort, network) are now only auto-retried for GET/HEAD; other methods resolve as a plain error so a dropped POST/PUT/PATCH is not re-executed against a third-party endpoint

- websocket
  - unauthenticated sockets can no longer join the broadcast group until authenticated (defense in depth for extensions that upgrade without a token)
  - profile switch now also switches the model when the profile specifies one, and rebuilds the cached system prompt and tool defs; session metadata reports the active model

- static file server
  - fix - sibling directories sharing a prefix with the root (e.g. `/srv/app2` under root `/srv/app`) no longer pass the path containment check

- render templates
  - fix - left-dash whitespace control (`{%-`) now actually strips the whitespace before the token

- explore tool
  - fix - the spawned sub-agent used outdated `-c` instead of `-p` flag
  - marked `sideEffects: true` (it spawns an agent process)

- sessions
  - fix - images duplicated on every save/load round-trip; content is now persisted raw and legacy sessions with inlined image parts are healed on load

- info CLI
  - fix - `info --config-debug`

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.5.0...v0.6.0

## [v0.5.0] - 2026-08-26

- add string-length tool
- add medium reasoning level support
- `/loop` - now keyed by session id, supports multi-agent sessions
- fix - tab completion for the `/reasoning` level argument
- fix - environment system prompt chunk referenced the wrong profile name
- bash tool - set `EDITOR=cat` in child process env to prevent hangs in some programs

- internals
  - split internal message format from wire formats
  - split the tool->model wire format (ToolFormat) and the LLM provider protocol (LlmProtocol) out of the llm-client
  - fetch util bugfix - remove default content-type json header
  - move token estimation (chars/4 heuristic) out of the compaction extension into `utils/token-estimate.ts`
  - hook system - dedupe trace logging into a single helper (notifyHooks + runHookPipeline)
  - fix - `retryWithBackoff` with `maxRetries: 0` made zero attempts
  - fix - tool registry logged "unknown" instead of the tool name when a tool's `toToolDef()` threw
  - fix - `switchSession` emitted `session:swap` with the switch target as both old and new agent; oldAgent is now the previously active agent
  - compaction - fix - abort listener leaked on the agent's long-lived signal; now removed after each summarization call

- llm-client
  - health check (`ping`) now accepts a model name to check a specific provider, instead of only the default base url
  - fix - health check (`ping`) now times out; configurable via `healthCheckTimeoutSecs`
  - LLM HTTP error bodies are now capped at 200k chars before being embedded into error messages
  - retry classification reads a structured `LlmError.status` instead of parsing the error message

- fetch tool
  - response read cap raised 100k -> 2mb; display truncation now runs after cleanup / md conversion, so verbose HTML isn't cut before it can shrink

- mcp-client
  - stdio servers now run detached; process group is killed on destroy (no orphaned processes)

- subagents
  - fix tool registration issue
  - remove noop complete_task tool
  - fix task result routing to the delegating session (instead of whatever session was created last)

- security
  - expand env var filter for child process secret scrubbing (bash/mcp-client)
  - fetch tool - fix redirect SSRF bypass (redirect targets are now re-validated)

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.4.1...v0.5.0

## [v0.4.1] - 2026-08-19

This is mostly a bug fixes and security hardening release.

- webui - interactive question tool support
- edit tool - support empty replacement string / deletion
- edit tool - fix - when using space-stripped fallback, the starting index to replace is now correct so lines aren't duplicated or cut off mid-line.
- explore tool - inherit and respect workspace/cwd boundary
- fetch tool - add configurable scheme filter, and disallow private addresses by default (SSRF filtering)
- tool executor now actually enforces tool filters. Previously these were just filtered from system prompt/tools param, but technically if the LLM was guided into calling a tool it couldn't see, it could do so if it guessed the syntax exactly right.
- compaction - no longer orphans tool results without tool call
- handoff tool - tighten up inlined ctx, remove system prompt chunk
- fix - reject path traversal in profile/aspect names
- webui/websocket - default bind to localhost instead of 0.0.0.0, warn when publicly accessible
- mcp-client - hide inherited env secrets from stdio mcp

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.4.0...v0.4.1

## [v0.4.0] - 2026-08-17

It's been a couple weeks since I cut a release, figure it's about time. The focus here has been around code cleanup, improving robustness, security, and QoL features.

- [BRK] renamed TokenTracker fields for clarity
- [BRK] improve /compaction syntax (see README.md or `--help`)
- [BRK] remove pager tool (used exactly once, by a model that did not believe it existed)
- add HOTDOG_MODEL, AI_MODEL, HOTDOG_API_KEY envvars for config
- fix some issues with profile loading & switching
- webui - add profile switching
- webui - markdown streaming formatting improvements
- webui - brute force hardening, rate-limit login endpoint
- websocket - stricter auth gate on ws lib backend
- refactor - drop duplicate configuration fallbacks and fail harder to uncover actual problems faster
- bash tool - kill whole process tree on timeout, not just shell
- bash tool - filter out sensitive env vars to reduce secrets exposure
- skills - fix - now mid-session loaded skills properly list files & resources section
- harden path resolution / path escape prevention for filesystem-related tools, default workspace boundary to cwd
- file-attachment no longer triggers in the middle of email addresses
- internals - add short import path aliases (`@core/`, `@utils/`, `@extensions/`, `@package.json`)
- html-to-md (fetch) - strip unsafe images and links
- use unified fetch wrapper everywhere, consistently use user agent string with hotdog version
- fix - rebuild system prompt when model changes
- subagents - fix result double-appended

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.6...v0.4.0

## [v0.3.6] - 2026-08-02

- interactive cli - added tab completions for slash commands, \@file-attachments, and shell mode.
- shell mode - better command foregrounding; color support
- shell mode - can now send the command & results to the agent by using the suffix `| @`.
  May include an optional note after that, for example `bun run test | @ review the failing tests.`
- better error output in logs

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.5...v0.3.6

## [v0.3.5] - 2026-07-31

- new extension: file-attachment - picks up on @file-include syntax in direct user input to automatically include files into the context.
- fixes in configuration system where missing values were silently dropped in favor of defaults; most noticeably in compaction context limit.
- `/model` switch now validates the target model and prints an error if not found.
- shortened handoff system prompt chunk.
- agents-md - added clear instructions to read docs before edits in system prompt chunk.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.4...v0.3.5

## [v0.3.4] - 2026-07-29

- add `fetchModels` option to provider config to automatically load model list from backend if supported (llama-swap tested)
- add maxToolCallsPerIteration to prevent runaway tool call storm
- webui: hide empty chat messages, eg during rapid tool calls
- md-to-html / webui: better handling of escape sequences like `\\`
- html-to-md / fetch: strip data: images which can be very long
- add transient / agent retry-able with hint error types
- fix: slash commands arguments no longer always lowercased
- more fixes and code cleanup

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.3...v0.3.4

## [v0.3.3] - 2026-07-26

- All tools now require a `sideEffects: bool` definition to indicate if they have any capacity for destruction, RCE, or exfil.
- Added `--sandbox` mode, which disables all tools with sideEffects.
- Added tool `difficulty: number (1-5)` indicating which tools are easier/harder to use, which can be used for automatically hiding more complex tools from smaller models that they would struggle with by setting a `max-tool-difficulty`/`maxToolDifficulty` on the model configuration.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.2...v0.3.3

## [v0.3.2] - 2026-07-24

- add "handoff" tool allowing the assistant to prepare a context, then start fresh on that in a new context window, as an alternative technique to compaction
- webui - add cold session history viewing/resuming
- webui - session switching and reload resume bug fixes
- fix - avoid mangling system prompt message
- core tool `write` rework into simpler tools that are easier for current llms to understand and use -> `overwrite` & `append`
- tool definitions cleaned up, base system prompt reduced ~5k -> 3.5k

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.1...v0.3.2

## [v0.3.1] - 2026-07-21

- add utils/md-parser, one-shot and streaming md->ast->html transforms
- webui - render md into better-looking html
- reworked internals between agent and ui, add SessionManager, Channels

Dev Notes: The webui is really coming along, but at the same time it's still rough. Particularly buggy around switching sessions - I want to lock down the state handling there next, then add cold session loading to it, profile switching, session forking, and settings management.

cli feels fairly solid to me in the current shape, although you can't do a whole lot while it's streaming. I am experimenting with wrapping stdout in another stream to keep the input prompt below the streaming output but it's super experimental right now and not solid enough to ship. I'll keep playing with it but this will unlock easy multi-agent switching and then we can open up autocomplete.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.3.0...v0.3.1

## [v0.3.0] - 2026-07-19

**Breaking Changes**

- rename prompt shorthand `-c` flag to `-p` to mirror most other tools
- rename `hotdog review` subcommand to `hotdog sessions show`

**Other Changes**

- add `sessions delete <id>`
- add `sessions cleanup [n-days: default 30]`
- internal code cleanup and type updates

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.2.1...v0.3.0

## [v0.2.1] - 2026-07-18

- grep - fix "No matches found" when path is a specific single file.
- add `/loop Some prompt here` command
- code cleanup and type improvements

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.2.0...v0.2.1

## [v0.2.0] - 2026-07-15

- Ported the codebase from JS->TS -- still some rough edges to iron out but mostly looking good.
- question tool - fixed it to prompt now instead of skip with an error
- bash tool - add env vars to get cleaner output for 3rd party tools, easier for agent to use (`TERM=dumb,NO_COLOR=1,CI=true,AGENT=1,GIT_EDITOR=cat,GIT_TERMINAL_PROMPT=0`)
- webui - fixed issues and worked on the interface to bring it up to a basic usable point (still has some visual bugs and no cold session resume yet)
- skills - fixed loading issues
- updated configuration system to do more runtime validation
- improved test suite
- file path handling - added simple autocorrects for paths input handling for various tools that hit the filesystem

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.1.5...v0.2.0

## [v0.1.5] - 2026-07-08

- webui stability fixes
- interactive cli shell mode - added word filter list for basic common words likely to trigger a false positive such as `if` / `yes` etc

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.1.4...v0.1.5

## [v0.1.4] - 2026-07-07

- [BRK] removed old /sh command extension in favor of --shell-mode
- fixed and fleshed out output for ui-info commands
- fixed some issues around config loading
- improve llm-client sse perser to be more robust
- improved tool error handling
- improved hooks for extension development

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.1.3...v0.1.4

## [v0.1.3] - 2026-07-05

Ironed out some issues around the display in interactive cli, fixed a couple bugs like double-print user messages, too few/too many line breaks.

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.1.2...v0.1.3

## [v0.1.2] - 2026-07-05

Some bugfixes in this release; also added the config reference docs and expanded on the examples.

**model**

- fix: `/model switch` no longer incorrectly clears the message log, keeps conversation history

**fetch**

- fix: output returning [object Object] when using md
- fix: use internal html->md function instead of invoking pandoc when using md output

**web-search**

- improvement: use proper HTML parser (bun HTMLRewriter) instead of regex for ddg search

**Full Changelog**: https://github.com/devoidfury/hotdog/compare/v0.1.0...v0.1.2

## [v0.1.0] (aka v0.1.1) - 2026-07-03

Well, hot-dog! I guess it's about cooked.

Here's what's stable and solid:

- One-shot prompt mode (`hotdog prompt "Hey! What's the word?"`)
- Interactive cli -- simple, but works great for one interactive session. `hotdog` or `hotdog cli`
- Extension system base -- I am happy with where this is at generally and ready to build on the foundations.
- Declarative config system.
- Profiles, aspects, skills, tool calling.

Experimental stuff that may be broken:

- explore tool (disabled by default).
- websocket/webui -- this part is rough; session swapping seems broken. Cleaning these up is my main goal for 0.2.0.

Features that generally work but have rough edges:

- Compaction. Not all strategies tested; haven't explored all the potential failure modes.
- Marker mangler / io escaping pipeline needs work, customizable tokens per model/backend, different format support, converting to extension.
- Tool result formatting - should be configurable/swappable via extension system; a bit too simplistic right now; needs work with io escaping pipeline.

**Full Changelog**: https://github.com/devoidfury/hotdog/releases/tag/v0.1.0
