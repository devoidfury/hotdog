# codemode (experimental)

One model-facing tool, `codemode`: the model writes a JavaScript **program**,
the harness runs it in a fenced subprocess, and the program's
`tools.<name>({...})` calls round-trip to the host and ride the **ordinary
tool pipeline** (gate, approvals, durability, caps, logs). One `codemode`
call replaces a sequence of model↔tool round trips. While loaded, codemode
**shadows** the other tools -- they leave the model's declaration list but
stay fully callable from inside scripts. Opt-in: nothing loads until the user
adds `@experimental` to `extensionPaths` (which **replaces** the default
`@extensions` list, so keep both).

```json
{ "extensionPaths": ["@extensions", "@experimental"] }
```

**Deprecated in favor of sauce** (`docs/agents/sauce.md`). While sauce is
enabled -- the sauce extension loaded and its `sauce.enabled` switch not
false -- codemode is off for every agent in every configuration: the profile
`codeMode` bool and `codeMode.enabled` cannot re-enable it. The rule's
reason: with codemode enabled, its shadow subtracts sauce's tools off the
wire, so both-on means sauce is hidden; no configuration may enable both.
The gate lives in `enablement.ts` (the sauce tool name is mirrored there and
drift-pinned by test).

Loading is the outer opt-in; with sauce NOT enabled, **enablement** is a
chain: a profile's `codeMode` bool (front matter / in-config profile) beats
the global `codeMode.enabled` config default (**true**), per agent.
`enabled: false`
with no opting-in profile means the `codemode`/`head`/`tail`/`exec` defs leave the
wire, no prompt chunk renders, and the shadow never fires -- per-request, so
a profile switch lands on the next turn. Non-boolean profile values are
ignored (a typo'd `codeMode: "yes"` never reads as false). Unloaded means
byte-identical tool defs.

```json
{ "codeMode": { "enabled": false } }
```
```markdown
---
codeMode: true
---
```

Four tools register: `codemode` (the runner), `head` / `tail` (bounded line
readers, below), and `exec` (the argv program spawn, below). The
`SYSTEM_PROMPT_BUILD` chunk carries the usage guidance, the shadow inventory
and the superseded shell doors (below); nothing renders for a disabled agent
or when the extension is not loaded.

## The envelope

`{ code, timeout_ms?, max_output_chars? }` -- `additionalProperties: false`,
an invented key is a schema error, not silently carried.

- `code`: plain JavaScript (not TS), run as the **body of an async
  function** -- top-level `await` and `return` work. `import`/`export`
  statements and dynamic `import(...)` are refused by the bridge **before the
  child spawns** (the script is a function body with no module graph; the
  runner plane resolves nothing on its behalf). `Bun.*` references are
  refused the same way, and the runner fences the runtime regardless (The Bun
  ban, below); so are `Worker` references, because a script-spawned realm
  would carry an unfenced `Bun` (The Worker ban, below); and so is
  `process.getBuiltinModule`, the loader door that needs no import syntax
  (The node-builtin ban, below). Filesystem work goes
  through `tools.read`/`tools.head`/`tools.tail`, programs through
  `tools.exec` -- the script's ONLY program door: shell-descriptor tools are
  superseded outright (Shadow posture, below). A bare `require` was never
  available either; there is no compat shim.
- `timeout_ms`: wall-clock deadline. Default 60 000; host ceiling 300 000.
  Non-integer / zero / negative values are refused pre-execution with a
  schema error; values above the ceiling are **clamped down, never honored**.
- `max_output_chars`: output characters kept (head + tail). Default 40 000,
  and the default **is** the ceiling -- it can only be lowered.

Envelope params can tighten the host defaults, never loosen them. The
approval memo keys the **whole canonical envelope** (see Approvals): the same
script with a different `timeout_ms` is a fresh ask.

## Globals in the script

| Global | One-liner |
|---|---|
| `await tools.<name>({...})` | Calls the host tool; resolves to a string (a `hint` folds after it), rejects on failure -- including a user denial, which the script can `catch` and branch on. The table is enumerable: `Object.keys(tools)` lists every callable name. A parameter-validation rejection also carries the expected parameter names with requiredness plus a `describeTool(name)` pointer (512-char budget: on wide defs the list is a prefix plus `...`; the pointer survives truncation) -- the direct schema is shadowed out of the model's context, so the rejection itself says what fits. |
| `searchTools(query, limit?)` | Discovery: exact domain first, else case-insensitive substring over name + description + tags; resolves to `{name, description}` rows, default limit 8. |
| `describeTool(name)` | The declaration sample: def description + each parameter's type, description, requiredness. Unknown or policy-outside name → `null` with a `searchTools("<fragment>")` pointer. |
| `text(v)` | Coerce and emit into the output stream. |
| `console.log(...)` | Streams to the host's output blocks. |
| `return <value>` | The script's final value, rendered into the output tail. |
| `exit()` | End the run early (success). |
| `store(key, value)` / `load(key)` | JSON values in the run store; writes **commit only on script success**. Quotas below. |
| `callsRemaining()` | Tool calls left against the 255-per-script cap: full when unused, charges at call time (in-flight counts, meta/store/load never charge), floors at 0. Plan batches up front instead of discovering the cap mid-run. |
| `Bun` | The fence, not the runtime: every property read, call, and `new` throws the gate phrase (The Bun ban, below). |
| `Worker` | Also the fence: constructing it throws the gate phrase -- a script-spawned realm would carry a real `Bun` (The Worker ban, below). |
| `process` | Ambient, and otherwise untouched (`pid`, `env`, `argv`, `hrtime` ... behave as they do anywhere): the one fenced property is `process.getBuiltinModule`, which throws the gate phrase (The node-builtin ban, below). |

No `image()`, no `models.*`: inner-call **images are dropped** with the
visible note `[image from read omitted: not supported inside codemode]` --
a text bridge in v1.

## Caps (constants, not config)

| Cap | Value | Notes |
|---|---|---|
| Wall time | 60 s default / 300 s ceiling | `timeout_ms` may lower, ceiling clamps down. |
| Inner tool calls | 255 per script | Not parameter-tunable; exceeding **errors the call**, not silently (the error names applied-vs-limit; applied calls are not undone). `callsRemaining()` reports the budget from inside the script. |
| Script output | 40 000 chars kept / 16 MiB streamed / 100 000 items | Kept = head + tail around one elision marker naming the run journal that holds the full bytes; streamed past the hard caps the **child is killed** (the host keeps all output until the script ends, so the child enforces). |
| NDJSON frame | 1 MiB both directions | A quarter of the exec-wire bound `MAX_FRAME_BYTES` (4 000 000); an oversize frame kills the child with a protocol error. |
| Live children | 2 per process | The third waits FIFO 60 s, then errors "all runners busy". |
| Inner concurrency | 4 in-flight dispatches per script | Overlap (`Promise.all`) is allowed; a 255-way fan-out at the gate is not. |
| `store` | 256 KiB/value, 1 MiB total, 1 KiB key, 4096 entries | JSON only; commit-on-success semantics. |
| `searchTools` limit | default 8 | Explicit limits below 1 or non-finite fall back to 8. |
| head/tail window | 64 KiB chunks, 8 MiB total scan | See the head/tail section. |
| Digest | ≤ 256 rows, 8 KiB args/call, 32 KiB args total, 500-char errors, `(...and N more)` tail | Capped separately from the script-output budget. |

## What comes back to the model

One tool result. Success: a header `Script completed -- wall 3.2s -- fence:
bwrap`, the script's output blocks (each under an explicit `==> text N/M <==`
boundary), then a host-minted `Tool calls (host-recorded):` digest -- one
line per inner call and per meta-op (`searchTools(...)` queries are
host-recorded too). Failure: partial output, the error, and the tail
"Tool calls made before the failure (they are not undone): read(ok)
exec(ok -> exit 1) …" (meta ops excluded -- nothing to un-undo).
A script printing a fake digest is bytes inside its own output block;
the host defangs its marker tokens at the section boundary, so script text can
never pose as digest structure. The result rides the ordinary cap stack
(`maxToolResultChars`).

## The fence

The script runs in a **fenced `bun` child**: the same OS jail the exec plane
ships (`planFor` -- bwrap on Linux, seatbelt on macOS; tmpfs root, ro system,
rw only session roots + scratch, no `$HOME`, no config chain, private pidns,
`--die-with-parent`). Probe-and-degrade: if no backend is available the run
still happens plain, **reported** -- every result header names the backend
(`fence: bwrap|seatbelt|absent`), never silently. Jailed env is `PATH`/`LANG`
via `setEnv`; the degrade path uses `copyScrubbedEnv` (provider keys are in
no env var the child can read either way). Timeout and cancel kill the
process group; a killed child releases its admission slot on actual exit.
Per-run scratch and the append-only `run.jsonl` journal (fsync-before-dispatch)
live under `<data-dir>/codemode/<runId>/`.

The posture: **the script is a bash command with better syntax -- same fence,
same blast radius, same approval triage of the program text.**

What the fence does **not** protect:

- **The fenced filesystem and the shared network are reachable by the script
  directly** (bypassing inner calls): rw session roots, shared net. Inner-call
  gating covers *tool* effects only; `fetch(...)` inside the script is
  bash-with-JSON. Mitigations: the whole-script approval gate, fence-state
  honesty in every header, the same operator rule language that guards bash.
  (`--unshare-net` is reserved for a future `no-net` fence class; not here.)
- **The JS realm inside the child is not a boundary** -- the boundary is the
  OS jail, never the language. The bridge refuses `import`/`export`/dynamic
  `import(...)` before the child spawns (the script has no module to resolve
  against), but that gate is about honesty-of-surface, not containment: a
  script still reaches the fenced filesystem and network through its globals
  (`fetch`, the inner-call dispatch). Do not read the import gate as a wall.
  The fence does not cross realms, so the runner fences the runtime surfaces
  the scope-level guarantee cannot reach on its own: `Bun` (The Bun ban,
  below), `Worker` (The Worker ban, below), and `process.getBuiltinModule`
  (The node-builtin ban, below) -- tool-pipeline guarantees, not containment
  claims.
- **Tools executing in the host on the program's behalf** are as privileged
  as the model's own calls -- that is the design: the child holds *no*
  authority; every frame passes the host gate anew (validation, approval,
  durability, cap, log).

## The Bun ban

Model-authored code must not touch the `Bun` runtime API: `Bun.spawn`,
`Bun.file`, `Bun.write`, `Bun.$`, `Bun.serve`, `Bun.connect` are escape
hatches around the tool pipeline (gate, logs, caps, approvals). The ban runs
in two layers, with one phrase:

> Bun.\* APIs are not available in codemode; use tools.\* -- runtime access
> is intentionally gated

1. **Static (pre-spawn).** The bridge's scan pass refuses a script that
   references the `Bun` identifier before any child spawns: `Bun.foo`,
   `Bun["foo"]`, `Bun?.foo`, destructuring (`const { spawn } = Bun`),
   `globalThis.Bun` / `this.Bun`, computed `globalThis["Bun"]`. Comments and
   string/template literal text are blanked first (the word "Bun" in data is
   data -- the import gate's doctrine); `${...}` template expressions are
   kept and regex literals are skipped by a prev-token heuristic.
   Best-effort by design: a reference built at runtime
   (`globalThis["B"+"un"]`) passes it, and the bare identifier counts as a
   reference everywhere it appears -- the name is effectively reserved inside
   a script, object-literal keys included. The refusal is a normal
   pre-spawn tool error: no child, no journal, no fence decision.
2. **Runtime fence (the guarantee).** The runner builds the script's scope
   with `Bun` as an AsyncFunction parameter bound to an inert fence -- every
   property read, call, and `new` throws the phrase above -- so bare
   references and **direct** `eval` resolve to the fence, never the runtime.
   On top, the runner swaps every **writable** own property of the child's
   `Bun` namespace for the same fence, which is what the global-scope paths
   the scope shadow cannot reach hit: indirect `eval`, the `Function`
   constructor, computed `globalThis["B"+"un"]` lookups.
   `globalThis.Bun` itself is non-writable/non-configurable in Bun and
   cannot be replaced; its non-writable residual properties stay real
   (`fetch`, `dns` -- the network-adjacent globals that are not banned
   anyway; `env` -- mirrors the scrubbed `process.env` the script can read
   regardless; `plugin`, `WebView`, inert data) plus the `main` accessor.
   The fence also does not cross realms: a script-spawned `Worker` gets a
   fresh, REAL `Bun` namespace -- which is why `Worker` is banned outright
   (The Worker ban, below). The escape-hatch names are writable today and
   pinned by `tests/extensions/codemode-bun-ban.test.ts`: a Bun upgrade that
   locks one of them fails the suite loudly instead of silently reopening the
   door.

The fence fences the **child's** realm only: the host's own `Bun` use (the
import gate's Transpiler, the bridge's spawn) lives in the parent process
and is untouched. A fence hit inside a script surfaces as the script's own
catchable error -- or the run's `Script error:` when uncaught -- the same
phrase, the same adaptation route as the import gate.

## The Worker ban

The Bun fence fences one realm. A script that could spawn a `Worker` would
hand that fence to nothing: the new realm arrives with a **fresh, real,
unfenced** `Bun` namespace (`Bun.spawn` works in there -- measured, not
assumed), so the escape the Bun ban closes would simply reopen one level
out. The owner's call: ban `Worker` too, so script-created realms cannot
exist. Same two layers, same envelope, one sibling phrase:

> Worker threads are not available in codemode; use tools.\* -- runtime
> access is intentionally gated

1. **Static (pre-spawn).** The same scan pass refuses `Worker` exactly the
   way it refuses `Bun`: `new Worker(...)`, the bare identifier,
   `globalThis.Worker` / `this.Worker` (and `?.`), computed
   `globalThis["Worker"]`, destructuring, template `${...}` substitutions,
   nested functions -- comments and literal text blanked first, so the word
   in data stays data. One table drives both names; the first banned name the
   scan finds answers with its own phrase. Same refusal surface: a normal
   pre-spawn tool error, no child, no journal, no fence decision.
2. **Runtime fence (the guarantee).** `Worker` rides in as an AsyncFunction
   scope parameter bound to an inert fence (bare references and **direct**
   `eval`), and -- unlike `globalThis.Bun`, which Bun ships non-writable --
   `globalThis.Worker` is a plain writable own property the runner swaps for
   the same fence, which is what indirect `eval`, the `Function`
   constructor, and computed `globalThis["W"+"orker"]` lookups reach. That
   swap is the one property carrying the whole door, so a Bun release that
   makes it non-writable **fails the run closed** ("runtime fence could not
   be installed") instead of shipping a realm.

`globalThis.Worker` is writable and configurable, so a determined script can
still delete it -- that costs it the fence and gains it nothing: the real
constructor is gone with the swap. The one residual realm path is the module
one: the bridge refuses `import`/`export`/dynamic `import(...)`, but an
`import()` hidden inside a `Function` string or an `eval` is text to the
scanner (measured: `(0, eval)('import("node:worker_threads")')` still yields
the real `Worker`). The other one -- `process.getBuiltinModule`, which needs
no import syntax at all -- is closed by the ban below. What is left is the
same class as the documented residuals above: the realm is not the boundary,
the OS jail is.

`importScripts` needs no fence of its own: it is only defined inside a Worker,
and with `Worker` banned there is no Worker for it to live in.

## The node-builtin ban

`process.getBuiltinModule("node:child_process")` is the loader door with no
import syntax attached: it hands the script `node:worker_threads`,
`node:child_process`, `node:vm` -- realms, spawn, and a fresh realm context
in one call -- and the bridge's import gate never sees a word of it. So the
property is banned outright, same two layers, same envelope, one sibling
phrase:

> process.getBuiltinModule is not available in codemode; use tools.\* --
> runtime access is intentionally gated

1. **Static (pre-spawn).** The same scan pass refuses the member on a
   `process` receiver: `process.getBuiltinModule`, `process?.getBuiltinModule`,
   `globalThis.process.getBuiltinModule` / `this.process....` (and `?.`),
   computed `process["getBuiltinModule"]` / `process?.[...]`, the
   destructuring source (`const { getBuiltinModule } = process`, renamed or
   not), template `${...}` substitutions, nested functions -- comments and
   literal text blanked first, so the name in data stays data, and a member
   of some other object (`mod.getBuiltinModule`) is that object's data. The
   bare identifier keeps the over-block the global names get: a shorthand key
   or a local by that name is refused too. Same refusal surface as the other
   two: a normal pre-spawn tool error, no child, no journal, no fence
   decision. `process` itself is **not** reserved -- `process.pid`, `.env`,
   `.argv`, `.hrtime` and friends stay clean and behave as anywhere.
2. **Runtime fence (the guarantee).** No scope binding here: the door is a
   property of an object the script already has, so the runner swaps the one
   property for an inert fence that throws the phrase on any read, call, or
   `new`. In Bun today `process.getBuiltinModule` is an **own, writable,
   configurable** data property (verified, not assumed), so the swap is the
   whole fence: the member read, indirect `eval`, the `Function`
   constructor, and a computed `process["getBuiltin" + "Module"]` lookup all
   land on it. A Bun release that turns it into an accessor or moves it onto
   the prototype **fails the run closed** ("runtime fence could not be
   installed") instead of shipping the loader.

**The floor.** The property is configurable, so a script can delete or
overwrite the fence. Both cost it the fence and gain it nothing: after a
delete the property is simply gone (`TypeError`, not a loader), and after an
overwrite the script has its own value. The real reference lives nowhere
else the script can reach -- no copy on the prototype chain
(`EventEmitter` -> `Object`), no other own property of `process` carrying it,
no global alias, and `globalThis.process` is the same object -- and the
runner's own module scope is out of reach, because the script body is
compiled by `new AsyncFunction` in the *global* scope. A test pins all four
facts, so a Bun release that relocates the loader trips the suite instead of
quietly reopening the door.

**Residual doors, measured after this ban** (one line each; none of them is
this property):

- `import()` hidden in an `eval` / `Function` string -- **open**
  (`node:child_process`, `node:vm` both resolve). The import gate's
  documented residual, and now the only route back to a loader.
- `process.binding("buffer")` -- **open** (returns an internal binding
  object). Native bindings, not the module loader; pre-existing.
- `process.dlopen` -- **present** (loads a `.node` file from the fenced
  filesystem). Pre-existing; same class as reading a file.
- `process._linkedBinding("buffer")` -- dead end in Bun (answers `undefined`).
- `require` -- **not defined** in the runner's ESM realm, `eval` included.
- `Bun.fetch` / `Bun.dns` / `Bun.env` (the non-writable Bun residuals above)
  -- **open**, unbanned by design; `Bun.spawn` and `Worker` stay fenced.

Pinned by `tests/extensions/codemode-bun-ban.test.ts` (all three bans share
the suite). The host process is untouched by any of the three fences: its own
`Bun` use -- the Transpiler, the child spawn -- lives in the parent.

## Shadow posture

While the extension is loaded, a `PROVIDER_REQUEST` handler subtracts shadowed
defs from the wire declaration. Zero core: nothing in `src/core/` learns a
shadow exists (pinned by `tests/lints/no-codemode-in-core.test.ts`).

- **Trigger:** the filter fires on a request iff its own def array already
  carries `codemode`. An agent whose profile filtered codemode out is
  untouched -- the model never loses a tool in a request that does not offer
  the alternative.
- **Pure subtraction:** `out = defs.filter(...)`, so the hook can never
  re-add what sandboxMode / maxToolDifficulty / whitelist / blacklist
  removed. Policy ⊇ shadow, both directions tested: a policy-filtered
  name is unreachable from **both** surfaces -- the model bounce *and*
  in-script dispatch.
- **Both surfaces, one set:** a shadowed model call bounces as "not
  available" (candidates drawn only from the offered set -- never pointing
  at another shadowed tool), while script-initiated dispatch re-derives the
  **pre-shadow** policy-filtered view: a shadowed tool stays fully callable
  inside a script -- except the superseded shell doors, below.

**Shell-door supersession (script surface):** while codemode is enabled for
the agent, every tool declaring a `shellCall` descriptor -- and every name
matching the `userGate.shellTools` overlay -- is also gone from the SCRIPT
side: no `tools.bash` key (`Object.keys(tools)` and `in` stay the script's
truth); calling a superseded name round-trips like any call and the host
guard answers `unknown tool` with a `searchTools` pointer -- journal-
recorded, nothing applied -- and discovery never shows it (no `searchTools`
row, no `describeTool` answer, no domain-index count). `then` is the one
miss that answers `undefined` instead of the rejection leg: Promise
adoption discards `then()`'s return value, so an adopted `tools` object
would take the unhandled rejection as a dead child (opaque run failure). `exec` is the exempt door -- codemode
registers it, argv-only with the spawn env gate -- and the script's only
program route: control over what executes comes from argv and the gate, not
from resolving shell-text parsing edge cases. `Object.keys(tools)` is the
script's truth. The chunk lists superseded doors on their own line, out of
the shadowed inventory, so each name carries exactly one claim. The mirror
constant `SCRIPT_SHELL_EXEMPT` (catalog.ts) is pinned against
`EXEC_TOOL_NAME` by test.

**Keep-direct list** (everything else is shadowed, other extensions' and MCP
servers' tools wholesale):

| Tool / class | Kept because |
|---|---|
| `question` | The human channel; the ask-the-user contract. |
| `wait` | Manager-turn stop-loop contract; the turn's terminal signal cannot ride a script. |
| `handoff` | Harness exit path (`TURN_END` detection keys on it). |
| manager class: `delegate_task`, `task_status`, `task_followup`, `task_interrupt`, `plan_status`, `workflow_validate/dispatch/status/followup/control`, `review` | Lifecycle/orchestration turn contracts, not data ops. |
| `load_skill` | The skills preamble chunk gates on the def set and is blind to a payload shadow. |
| `model` | Session config surface; nothing to script. |
| file-mutation ops: `edit`, `overwrite`, `append` | Argument-size writes: the content crosses context as the argument on either surface, so a script buys zero filtering and charges escaping hazards plus whole-file replay after a mid-script failure. Reads stay shadowed -- their output is the expensive, filterable side. |
| anything `pinned` | Run-contract tools (structural rule via registry metadata; the exemption covers the hook leg only). |
| `codemode` | The entry point (also self-excluded from the callable table). |

**Recovery when the model calls a shadowed tool anyway:** the generic
not-available bounce plus the system-prompt chunk -- which names the exact
shadowed inventory and the substitution rule ("script it as
`tools.<name>({...})`") -- recovers the turn in one retry. No core error text
changes. **Wire stability:** the shadow changes the wire set only at
load/unload or registry/policy changes, never iteration-to-iteration (the
keep-direct list is a code constant); pinned by test.

## Discovery

The tool description carries a **constant-size domain index** (buckets +
counts + an `untagged` bucket -- MCP tools are deliberately untagged and get
no synthesized bucket; the substring half of `searchTools` is their discovery
path). `searchTools` / `describeTool` are **host-side meta ops** (frames, not
registry invocations): they read the same policy-filtered set as script
dispatch (discovery ⊆ policy in both directions), are read-only, pay no gate,
and land host-recorded in the digest and run journal. Detail surfaces inside
script output, billed against `max_output_chars` -- not in every request.
Supersession authority: shell-descriptor doors never appear here -- no
bucket, no row, no answer; discovery offers only what dispatch can reach.

## head / tail

`head(path, { lines = 200 })` / `tail(path, { lines = 200 })`, `lines`
integer 1..10 000. Real read-only tools (`sideEffects: false`, difficulty 1,
tags `files`+`utility`), registered by the extension and shadowed like
everything else while the shadow is on -- invisible to the model, fully
callable from scripts. Posture mirrors `read`: plain line output, meta
entries `path` + `showing`; head reports `"1-N (of T total)"` at EOF or
`"1-N (more exists)"`, tail reports `"last N lines (window starts at byte
B)"` and deliberately no total line count (getting it would mean the
whole-file pass the tool exists to avoid). Implementation is seek-from-EOF
(backwards) / forward chunked reads, 64 KiB growing ×4, total scan capped at
8 MiB with an honest "window capped at B bytes" degrade; large logs narrow
the window, they never refuse outright. Paths go through the same
`resolveToolPath` → `Workspace.resolveSafe` boundary (roots
+ denylist, lexical and realpath) that read/grep/bash use; binary content is
refused with a pointer to `read` (which handles images).

## exec

`await tools.exec({ command, args?, env? })` -- **argv, never a shell**.
`command` is the program (PATH-resolved or an absolute path), `args` its
argument vector verbatim, `env` optional extra variables. There is no command
line to tokenize and none is ever assembled: an argument containing `;`, `|`,
`&&`, `$VAR`, or a glob is passed as **one literal argument** -- operators are
data, not syntax. If you need pipes/redirection/globs, batch and filter around
`exec` in the script (`args` derived from `await tools.read(...)`, results
filtered in JS), which is exactly what the shell was doing badly.
`{ command, args?, env? }`, `additionalProperties: false`; combined
stdout/stderr returned, a non-zero exit is a normal result whose `exit_code`
meta entry folds into the script's text as an `[exit N]` line and notes the
digest row (`-> exit N`, carried into the failure tail too), a missing
program is an error result, and a fixed `EXEC_TIMEOUT_MS` deadline kills the
process group (constants in `options.ts`, no envelope override).
`sideEffects: true`, `execution: worker`, tagged `system`, and it carries
the **argv shellCall descriptor**, so the approvals layer reads it as a
shell call sharing bash's rule space (Approvals, below). It is also the
EXEMPT door of script-side supersession: every other shell descriptor stays
out of the script's callable table (Shadow posture).

### The env gate (`execModelEnv`)

A spawn env IS mediable, so it is enforced here: `env` may set **only** the
names on the top-level `execModelEnv.allow` config (schema default: `LANG`,
`LC_ALL`, `TZ`, `NO_COLOR`). Any other name is a **hard spawn refusal carrying
an error** -- never a silent drop -- and the spawn does not happen. The base
env is always the scrubbed agent env (`agentSpawnEnv`, `utils/env.ts`, the same
builder the bash tool uses; provider keys never cross), and the allowlisted
model names merge last so a model `LANG` wins. On the pooled plane the
allowlist rides the invoke frame as a required plain value (E1 doctrine -- the
runner never re-reads config and a silently-defaulted second copy of the gate
would enforce differently than the host); a missing value **refuses
construction**. The shipped list is provably disjoint from the bash approvals
layer's shipped env-shadow base (its `EXEC_ENV_VARS`, the default of the
operator-editable `userGate.execEnvVars`; pinned by test), so no name the
spawn gate admits is one whose bash assignment the gate would hold at the
prompt -- and because THIS door gates env at spawn, its descriptor declares
`envSpawnGated`, so the approvals layer skips the bash env-flag demotion for
it (an ask about a value that never spawns is theater); an UNGATED argv door --
an MCP runner an overlay names -- keeps that demotion, earning it exactly like a
shell `LD_PRELOAD=` assignment.
The two lists are configured separately: a name an operator adds to
`execEnvVars` that already sits on this allowlist behaves oppositely at the two
doors, held at the prompt by bash and accepted by the spawn.

## Approvals

Two gates, both pre-existing mechanisms:

1. **The whole script, at approve time.** The approvals table
   (`src/utils/approvals/index.ts`) treats `codemode` like
   `agent_browser.evaluate`: the **script text is the target**,
   `bailOnToolAllow` -- a blanket tool-level `allow: ["codemode"]` never
   admits an unseen script, and `userGate.default: "allow"` cannot let it
   through; only a `codemode.script=<glob>` param rule or a human at the
   prompt does. The session memo keys the **canonical JSON of the whole
   argument envelope as requested** (`code` + the requested options,
   pre-clamp), so "allow for session" covers that exact envelope; a changed
   deadline or output cap re-prompts once, and two envelopes that would clamp
   to the same run are still two asks. This is the only mediation point for
   the fence's residual hole (direct fs/net from the script).
2. **Every inner call, individually.** Inner calls run the real `TOOL_CALL`
   gate: a mutating inner call prompts exactly as a model-issued one, with
   parent attribution in the prompt header -- `inner call from codemode
   <tool-call-id>`, where `<tool-call-id>` is the dispatching
   codemode tool call's own id, not the bridge run id (a parent whose name
   the gate cannot read shows as `inner call from parent call
   <tool-call-id>`) -- while read-only calls pass under the default
   rules (a fan-out
   script is not 60 prompts). A denial is a rejected Promise the script can
   catch -- and the digest shows the denial either way. A held inner
   question rides the open parent row; parented `question_asked` records are
   **not** journaled (a parented pending question would replay as a live
   prompt with no call to answer), and the script's deadline or an abort
   releases the prompt fail-closed: the call is denied.

Because `exec` carries the argv shellCall descriptor, an inner `tools.exec`
is decided in bash's rule space: the shipped `bash.cmd=rm` vetoes
`exec {command:"rm"}` and an `allow: ["bash.cmd=git"]` admits it, with the same
`cmd`/`path`/`arg` targets -- no separate exec rule vocabulary. See the
shell-family aliasing in `src/utils/approvals/rules.ts`.

Durability: inner dispatch fsyncs its own `tool_started` barrier before any
side effect, and answers land as `nested_tool_result` audit records keyed by
the inner id with `parent_tool_call_id` -- never replayed into the
conversation, and the session-log index mirror closes on them like it does on
any `tool_result`. A cold log answers "what actually ran"; the run journal answers
"with what bytes". A crash mid-script classifies at the retry unit exactly
like a mid-bash crash (outcome-unknown parent; the model re-decides on
resume -- inner calls are never blind-re-run).

## Display

Inner calls emit the existing `tool_call`/`tool_result` events carrying
`parentToolCallId`; the interactive CLI renders them as indented
`↳ read ✓ 12ms` rows under the open codemode row (orphaned rows from old
logs are skipped-tolerant, never a render break). The `codemode` call itself
shows the script through the display DSL. The webui has no nesting model
yet: parented events render as ordinary top-level frames there, or browse
skips them -- no break either way (pinned).

## Graduation

To `src/extensions/codemode/` (directory move + autoload flip) when, and
only when: (i) both generic core seams (the nested-call dispatcher, the
`nested_tool_result` log source) have shipped and been consumed unchanged
across real sessions; (ii) the eval series
(`evals/series/codemode-1/README.md` -- how to run it) shows the
batch/round-trip win on multi-tool tasks; (iii) display + approvals are done
for the terminal sink *and* one remote sink; (iv) the owner accepts
default-off-but-shipped; (v) the shadow posture has been eval'd for the
habit mismatch (profiles and prompts that name shadowed tools).
Until (v) passes, this stays experimental-tier-only.

## Tests

`tests/extensions/codemode*.test.ts` (envelope/index/chunk, fenced host with
probe-gated live runs, bridge/caps/digest/journal, gates + approvals,
shadow precedence law, discovery, head/tail, the Bun + Worker + node-builtin
bans),
`tests/core/nested-tool-call.test.ts` (the dispatcher seam),
`tests/extensions/ui-interactive-cli-nested.test.ts` (the nested rows), and
`tests/lints/no-codemode-in-core.test.ts` (the leak guard: the string
"codemode" appears nowhere under `src/core/` -- comments included -- and the
negative probe proves the guard bites). Live-fence tests skip-and-report
when bwrap/sandbox-exec is absent; the degrade path pins the `absent`
honesty either way.
