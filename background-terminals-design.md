# Background terminals — design

Roadmap feature: long-lived processes (dev servers, watchers, builds) get a
`shell_id`, an owned process group, and poll/stop tools. The bash tool stays
synchronous for everything short. The wake matters more than the poll: when
the child exits, a MessageBus notice ends the waiting turn instead of a poll
loop.

Non-scope (explicit): no pty emulation (pipe capture only), no shell-state
persistence, no interactive stdin, no pager, no config knobs beyond the
uniform `enabled` switch the core injects automatically.

## Where the feature lives

A NEW default-tier extension, `src/extensions/background-terminals/`,
registering three tools. Not an addition to `bash-tool`:

- bash-tool is one synchronous tool with a timeout/settle promise shape that
  is the wrong lifecycle for a long-lived child; bolting a registry onto it
  would tangle two execution postures in one module.
- A new extension gets the uniform `enabled` switch for free (core injects it
  into every extension's configSchema and gates the load set before import).
- A new extension gets a clean `SESSION_END` home (the loop-detect /
  file-watch reclaim shape: one handler keyed by `sessionId`, state dropped
  wholesale), and a clean seam to wire the loop-detect hint without touching
  bash-tool at all.
- `loadOrder: 2` (after bash-tool's 1): the registry imports
  `agentSpawnEnv` from bash-tool, which is a module import, not a load-order
  dependency, but the pairing reads correctly in load order. Precedent for
  cross-extension imports: workflows imports `TASK_MANAGER_SERVICE` from
  subagents.

Execution plane: INLINE (no `execution: "worker"`). The terminal registry is
process state shared by all three tools across calls; the worker plane builds
tools per invoke from wire factories and shares nothing between invocations.
Known ceiling, stated honestly: the exec-plane filesystem fence (bwrap/
seatbelt, `src/utils/exec-plan.ts`) is applied by the pooled broker, which
inline tools do not ride. Background terminals therefore run with bash's
env-scrubbing and approvals posture but WITHOUT the jail fence. The approvals
gate still decides every command string identically (below), and the owned
process group still makes the kill ladder whole-tree. If the fence becomes a
must for inline spawners, that is a broker/exec-plan change, not an extension
change.

## Tool names and envelopes

Roadmap names kept: `run_terminal`, `terminal_output`, `stop_terminal`.
Nothing in the repo convention disagrees (tool names are
`^[a-zA-Z0-9_-]+$`, verb_noun, no collisions).

### run_terminal

Input: `{ command: string }` (required). Mirrors bash exactly:

- Metadata carries `shellCall: { shape: "text", commandParam: "command" }`,
  the same descriptor bash declares. The user-gate resolves it through
  `resolveShellCall` (registry metadata > overlay), tokenizes `command` with
  the same bash vocabulary (`parseCommandline`), and the shell-family flag
  means bash-anchored param rules (`bash.cmd=...`) alias onto this call.
  Deny rules, param rules, builtin SAFE/DANGEROUS tiers, and the ALWAYS_BAIL
  shapes all apply unchanged. The tool itself never calls `decide()` —
  neither does bash; the gate owns that decision upstream (user-gate
  TOOL_CALL handler), and parity is structural, not a reimplementation.
- Spawn: `spawn(command, [], { shell: "bash", ...OWN_PROCESS_GROUP, stdio:
  ["ignore", "pipe", "pipe"], cwd: workspace root, env: agentSpawnEnv(...) })`
  — explicit bash (not `/bin/sh`) and the owned process group exactly as
  bash-tool spawns, so the kill ladder reaches the whole tree.
- Env: `agentSpawnEnv(envScrubExtraKeys(config), bashTool.env, resolved
  envScrubbing)` — the same scrubbed base bash uses (hotdog's own secrets
  dropped, agent-friendly defaults set). Reused by import, not copied.
- Returns IMMEDIATELY: `{ shell_id, pid, status: "running" }`. No timeout
  knob: a background terminal has no timeout by definition (the bash timeout
  is the synchronous tool's lifeline; here it would kill the feature's
  purpose). `stop_terminal` and SESSION_END are the only reapers.
- stdin is `ignore`: no interactive stdin (non-scope), and it keeps
  stdin-reading commands from hanging.

`shell_id`: process-unique `term-<n>` (monotonic counter at the registry).

### terminal_output

Input: `{ shell_id: string, tail?: integer }`.
Output: `{ shell_id, status, exit_code?, duration_ms?, output, truncated? }`
where status is `running` or `exited`. `tail` = max output lines, default
200, clamped to [1, 600] (`INTERNAL_MAX_OUTPUT_LINES`, the house display
cap). Bounded output: the line cut is marked, and ring-buffer drops are
marked (below). Unknown `shell_id`: error result with a hint naming the live
ids — refuse, never invent.

### stop_terminal

Input: `{ shell_id: string }`.
Runs the kill ladder (SIGTERM to the group, `KILL_GRACE_MS` = 2000 like
bash, then SIGKILL) and returns the final status, awaiting the close event up
to `KILL_GRACE_MS + 500`; if the group somehow outlives that, returns
`status: "stopping"` (the KILL escalation stays armed, settle-once guarantees
the record still settles). Stopping an already-exited terminal is a no-op
that returns its recorded final status.

## Caps (constants, no config keys)

- `MAX_RING_BUFFER_CHARS = 262_144` (256 KiB) per terminal. A rolling ring:
  on overflow the OLDEST content is dropped and `droppedChars` counts it;
  reads prepend `[... N earlier chars dropped]`. Newer output is what a poll
  wants; bash's "cap and stop appending" would blind a long-lived server
  after its first burst. Known ceiling (same as bash): a single line longer
  than the cap is kept whole.
- `MAX_TERMINALS_PER_SESSION = 16`. Counts live AND exited-but-unreclaimed
  records; the error names the cap. A session that needs more has a leak,
  not a use case.
- No config keys. The caps are implementation posture, not operator policy;
  a knob would be a speculative config flag (AGENTS.md forbids). The only
  schema key is the core-injected `enabled`.

## The wake event shape (verbatim)

On child exit the registry settles the terminal EXACTLY ONCE (settle-once
doctrine: a `settled` flag guards the close/error path; a stop-initiated exit
suppresses the notice because `stop_terminal` already returned the final
status to its caller — nobody is waiting). Delivery rides the task-completion
path, the documented PUBLIC API for extensions owning async work
(`TaskManager.deliverTaskCompletion`, `src/core/session/task-manager.ts`),
which enqueues on the owner session's bus:

```ts
bus.enqueue(content, { source: "harness", steering: true, system: true })
```

Steering is the point: the notice joins the running turn (or wakes an idle
bus whose turn already ended) without waiting for a run-loop slot — waiting
means ENDING THE TURN, and the notice arrives. The `system` tag keeps it out
of the user's queue box. The sessionId is captured at `run_terminal` time
from the tool context's agent; delivery routes to THAT session's bus (the
last-known-bus fallback is unsafe and TaskManager already refuses it).

The heading is TaskManager's (`## Task <id> completed|failed|aborted`,
status-word per the owner ruling); `shell_id` rides as the task id, and the
status maps: exit 0 -> completed, non-zero/null -> failed, stopped via
`stop_terminal` -> aborted (suppressed, see above). The body (wrapped
`untrusted` — child output is model-unreachable text, same trust posture as
task results) is exactly:

```
Background terminal <shell_id> exited.
command: <first line of the command, <=60 chars>
exit_code: <number|null>
duration_ms: <ms since spawn>
output tail:
<last <=40 lines of the ring buffer>
```

A terminal whose owner session ends: SESSION_END suppresses its pending
wakes (the bus is going away; delivery would drop with a warn) and reclaims
(see below).

## Kill ladder (stop_terminal and SESSION_END)

Same ladder as bash-tool: `killProcessGroup(child, "SIGTERM")`, then after
`KILL_GRACE_MS` (2000) `killProcessGroup(child, "SIGKILL")`. The KILL timer
is never cleared early by a settle — a group that traps TERM must still die
(the bash `finish()` doctrine). SESSION_END fires the ladder without awaiting
it (teardown must not block on a grace period) and drops the session's state
immediately (the loop-detect/index.ts SESSION_END reclaim shape: delete the
session's map entry wholesale).

Orphans from an unclean hotdog death (SIGKILL/crash): the detached group
outlives hotdog, exactly as bash-tool's detached children do —
`src/utils/process-group.ts` documents this trade-off. There is NO orphan
scan for bare children (the TaskManager spawn-log orphan scan covers task
agents only), so the ceiling is documented, not solved: a crashed hotdog
leaks its background terminals until an operator reaps them.

## loop-detect wiring

loop-detect already flags the exact signature: repeated `terminal_output`
calls on a quiet terminal are identical (tool, args, result digest) and fire
the repeat ladder. The roadmap says wire the guidance INTO it instead of
fighting it. The change is confined to `noticeText()` in
`src/extensions/loop-detect/index.ts`: when the looped tool is
`terminal_output`, the nudge text teaches the wake pattern — end the turn,
the exit notice arrives on the bus, poll only when you expect the output to
have changed — instead of the generic "change your arguments" advice, which
is wrong advice here (the arguments are right; the waiting strategy is not).
Thresholds, escalation, and the stop rung are untouched.

## Tests (house style: no mock.module, real short-lived children)

`tests/extensions/background-terminals.test.ts`:

1. run -> poll running -> stop -> kill ladder lands (process gone).
2. self-exiting child -> wake delivered exactly once, right exit code,
   duration, shell_id in the notice (hand-built TaskManager double recording
   `deliverTaskCompletion` calls; a fake double, not mock.module).
3. terminal_output on unknown shell_id refuses with a hint.
4. ring buffer caps and marks drops.
5. approvals parity: `extractTargets` + `decide` over run_terminal with a
   bash-anchored deny rule denies the same command bash denies, and the tool
   metadata carries bash's shellCall descriptor verbatim.
6. env scrubbing drops secret-shaped vars from the spawned child's env.
7. SESSION_END kills owned groups and reclaims (state dropped; late exit
   delivers no wake).
8. loop-detect hint: the polling signature's notice text teaches the wake
   pattern (existing loop-detect test file gains the case).