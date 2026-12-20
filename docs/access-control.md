# Access control

The approvals gate (`userGate`) decides whether a tool call runs at all. This document describes the model it now runs:
the mode matrix, the two built-in tiers, named rule-set files, how a profile selects and overrides one, and what the
first-run migration does to an old config. The key-by-key reference, the rule grammar, the bash bail list and the
shell-door aliasing live in [config-reference.md](config-reference.md#usergate); this is the shape of the thing.

**Read this first: it is convenience triage, not enforcement.** The gate sits above the spawn boundary and nothing
mediates a running command. An agent that cannot `rm` reaches for `git clean -f`, and one that cannot `git clean -f`
writes its own little script in `python3 -c`. A gate that hard-blocks a command does not prevent the deletion, it moves
it somewhere you are not looking. That is why the built-in tiers escalate to a prompt instead of denying, and why the
honest use of a hard veto is a human watching the prompt, not a rule pretending to be a sandbox.

## The mode matrix

`default` picks one verdict; `allow`, `ask` and `deny` are the other two, so no list is ever redundant with the mode.

| mode (`default`) | unmatched | user allow | user ask | user deny | built-in SAFE | built-in DANGEROUS |
|------------------|-----------|------------|----------|-----------|---------------|--------------------|
| `"allow"` | run | lifts builtins | prompts | blocks | inert | **ask** |
| `"ask"` | prompt | allows | redundant | blocks | **allow** | inert |
| `"deny"` | block, no prompt | allows | prompts | redundant | **allow** | **ask** |

Every mode is usable with zero user config:

- **allow** -- everything runs; the dangerous six prompt.
- **ask** -- everything prompts; the safe set just runs, so the human is not clicking through `ls`.
- **deny** -- nothing runs; the safe set works, and the dangerous six prompt instead of hard-failing. The prompt is the
  escape hatch that keeps a power user from editing config just to run `rm`.

One shipped exception to "zero user config": the schema's own `userGate.ask` default carries cron's `schedule`, `delete`
and `rename` verbs (and `userGate.tools` names cron's `action` param so those rules address one verb), so under every
mode those three calls prompt. Restating the ask list, or selecting a rule set, drops them; see
[config-reference.md](config-reference.md#usergate).

"Deny mode plus one allow rule equals exactly one command" falls out of the deny row with no extra machinery: the mode
default already denies everything else. Read it precisely -- exactly one command is admitted BY THE ALLOW LIST. The
built-in safe set still runs in deny mode and the six still prompt.

## The two built-in tiers

Builtins are a starter kit that sits UNDER the user lists. **They never deny**: they only relax toward the mode's
answer or escalate to a prompt. There is no builtin path in `decide()` that can return `deny`.

### SAFE

A verdict on the WHOLE command line, never on a command name. `src/utils/approvals/safe.ts` is a recursive verifier
over a small construct set, not a shell parser: it accepts what it can vouch for and disqualifies everything else.

- **Output redirection is never safe, at any depth.** `pwd > hello` writes a file, so `pwd` stops being safe the moment
  one appears -- inside a subshell or a command substitution too (`$(ls > out)` is not safe).
- **Input redirection is fine.** `< file` reads. Here-documents are not: an unquoted body expands and executes, and
  proving a body inert is not worth the machinery.
- **Pipes and lists compose.** `ls | wc -l` stays safe because `wc` is safe; `ls | tee out` does not, because `tee` is
  not in the set.
- **Subshells and command substitutions compose** on the same rule: safe exactly when every operation inside is.
- **Unknown is unsafe.** An expansion, glob, tilde, brace group, command-position assignment, control structure, a
  path-shaped command word (`/bin/ls`, `./ls`, so a planted binary cannot ride a bare name), or any name outside the
  set disqualifies the line. Within a SAFE claim the default is denial, not permission.
- **find's executing, deleting and file-writing words** disqualify on top of the name: `-exec`, `-execdir`, `-ok`,
  `-okdir`, `-delete`, `-fprint`, `-fprint0`, `-fprintf`, `-fls`. The same nine words make the bash triage bail, so
  `find . -fprint out` is neither vouched for nor silently readable.
- A line that runs nothing (`""`, `;`, `()`) earns no SAFE claim.

The set is 22 names: `cd`, `pwd`, `whoami`, `date`, `uname`, `hostname`, `id`, `ls`, `cat`, `head`, `tail`, `grep`,
`rg`, `find`, `stat`, `du`, `df`, `wc`, `file`, `which`, `echo`, `printf`. Write-capable tools (`tee`, `sed -i`,
`sort -o`, `xargs`, every interpreter) are out by omission.

The ceiling, stated plainly: a CONSTRUCT miss costs a prompt, but a vouched NAME is vouched whole, so a write-capable
flag the set does not know about runs with no prompt. That is why the set is audited per name and small -- `tree` is
out because `-o FILE` writes the listing and a blanket `-o` disqualifier would break the live read flag on `grep`,
`ls` and `find`. The argv door (`command` + `args`, no shell text) carries a weaker claim by construction: the
program name, a bare-name check, and "no exec-flag shadow anywhere in the fold". There is no command line there to
redirect, and no analyzer to recurse into.

### DANGEROUS

The six the pre-redesign schema shipped as a deny list: `rm`, `curl`, `wget`, `nc`, `sudo`, `dd`. They now ASK in
allow and deny mode and are inert in ask mode. They are one lumped category and worth revisiting as three (destructive
`rm`/`dd`, fetching `curl`/`wget`/`nc`, escalating `sudo`); the redesign carried them over as-is rather than re-litigating
the taxonomy and the matrix in one change.

The tier reaches a call the bash analyzer bailed on, because the triage carries the argv0 names of an unreadable line
alongside its refusal: a bailed `sudo reboot` prompts in allow and deny mode instead of sailing past.

## Precedence

Most explicit first:

1. user deny -- blocks, no prompt, no mid-run override
2. user ask -- prompts
3. user allow -- runs, and lifts any built-in verdict
4. built-in DANGEROUS -- ask (allow and deny mode)
5. built-in SAFE -- allow (ask and deny mode)
6. the mode's default

User config always beats builtins, so `allow: ["bash.cmd=rm"]` in deny mode means `rm` runs. Within the user lists,
deny beats ask beats allow.

## Approval holds across a crash

A gate prompt is a durable **approval hold**, not an ordinary question. The ask's `question_asked` row carries
`hold_kind: "approval"` and joins its verdict row (`approval`, keyed by the gated call's `tool_call_id`) instead of
being answered directly.

On resume the latest verdict decides the held call, never the human's answer JSON as a tool result: `deny` writes a
blocked result and never executes; `allow` with no `tool_started` re-enters the gate/executor with the durable approval
honoured (a live hard deny rule still wins, and no prompt is shown again); `allow` with a `tool_started` row is
outcome-unknown and never re-executed; and no verdict re-presents the approval prompt through the gate's normal flow
(allow runs the tool through the executor, deny writes a blocked result). Dismissing a hold (a new prompt, session
deletion, or an interrupted re-presentation) writes an honest unanswered error result, keeping the context wire-valid.

## Named rule sets

A rule-set file is `<configDir>/access/<name>.json` -- the same fixed-subpath reading the repo already uses for
`<configDir>/profiles/`. The name is a stem; `.json` is appended. The directory is not configurable: the design names a
place, not a knob.

```json
{ "mode": "deny", "allow": ["bash.cmd=git", "read", "grep"], "ask": [], "deny": [] }
```

`mode` is required (a set without one is a set whose mode somebody has to guess); the three lists are optional and
absent means empty. Select one with `userGate.accessRules`, or from the active profile (next section).

Files are validated with the extension-manifest discipline and then some:

- **Strict JSON.** No comments, no trailing commas. A syntax fault is located (file, field, line, column).
- **Unknown fields and duplicate keys refuse the whole set.** This is deliberately stricter than the extension
  manifest, which warns and ignores: a manifest is a loose descriptor, but a rule-set file is a complete artifact, and
  an unread `allows` typo would silently empty the allow list and change the posture.
- **Wrong types and unknown mode values refuse.** A list that is not an array, an entry that is not a string, a mode
  that is not ask/allow/deny.
- **Every rule entry compiles through the same parser the inline lists use**, so the grammar has one source of truth
  and a bad entry is named by field and index (`allow[0]`).
- **A name that is not a file stem is refused before any filesystem touch**: first character alphanumeric, then
  alphanumerics, dots, underscores and hyphens, 64 characters at most. No `../evil`, no `a/b`, no empty name.

A cleanly loaded set REPLACES the inline `userGate.allow`/`ask`/`deny` lists, and a warning finding names the lists it
replaced with their counts -- a replaced deny rule is never silently dropped.

### When a selection cannot be honored

A missing file, a broken file, a name that is not a stem, or an unresolvable config dir refuses the set, and the
gate runs:

- **mode `deny`** -- the most restrictive of the three,
- over **the user's inline lists** (their own words survive; profile overrides still replace individual lists on top),
- with **every finding logged** at boot and re-logged on every live swap, and the source label riding the audit line
  (`fallback (ruleset <name> refused)`).

Never fail-open: a broken file cannot say what mode it wanted, and falling back to the schema defaults would mean allow
mode, admitting everything the user did not sanction. Never silent: the findings are errors, not a shrug. Never a
brick: deny mode is a designed posture -- the safe set runs, the six prompt, and every block carries the allow line
that would have matched. The trade-off to accept: this posture overrides an explicit `userGate.default` when a
selection is present but broken, because the selection signaled that the set governs the mode.

## Profiles: selection and overrides

A profile may select a set and tweak individual lists on top of it. Four fields, on a config `profiles` entry or in a
`.profile.md` front-matter bag (both normalize like any other config key, so `access_rules` reads as `accessRules`):

| field | effect |
|---|---|
| `accessRules` | selects a rule-set file; **wins over `userGate.accessRules`** when both are present |
| `accessAllow` | REPLACES the effective allow list |
| `accessAsk` | REPLACES the effective ask list |
| `accessDeny` | REPLACES the effective deny list |

The profile's selection is not merged with the config's: the profile IS the per-session override, and merging two
sets' lists would resurrect exactly the "which set am I in" ambiguity the selection exists to resolve. Same shape as
`defaultModel`, where the profile layer beats the config layer outright.

Every override REPLACES the list it names; nothing appends. That is the only merge semantics under which "deny mode
plus one allow rule equals exactly one command" holds unconditionally -- take any shared set, override allow with
`["bash.cmd=git"]`, and git is the only command the allow list admits, whatever the set held. It matches the repo's
existing dialect for a list that shadows another (`userGate.execEnvVars`, `userGate.deny`): restating a list to tweak
it is the cost of unambiguous precedence, and only the tweaked list is restated -- the mode and the other lists still
come from the set.

An override that displaces a NON-EMPTY list pushes the warning finding the set replacement pushes, on the same boot
and swap log surface, naming the profile key and the counts it replaced; the source label on the audit line then reads
`profile accessAllow over <base>` instead of claiming `inline`. A replaced list is never dropped quietly, whichever
layer did the replacing.

Effective order, most explicit first: **profile override > selected set > inline `userGate` lists > empty.**

## The first-run migration

A config carrying a `userGate` block with NO `deny` member was relying on the pre-redesign schema default, where an
absent `deny` silently meant the six hard-blocking. The first run that reads such a file writes those six into
`userGate.deny` explicitly, and that same run merges the migrated shape.

- The edit rides the settings editor's surgical locator (the same comment-preserving, duplicate-refusing machinery the
  websocket write chain uses), then temp + rename with read-back verification and atomic rollback on any doubt.
- The written key is its own idempotence marker: every later run is a byte no-op.
- A failure is never fatal. A refused or failed edit leaves the user's bytes intact, warns with the consequence and
  the manual fix, and the run continues on the built-in posture.
- An explicit `deny` -- including `deny: []` -- is the user's word and is never touched.
- Configs inside the package checkout are never rewritten (the bundled posture presets are the product's own files).
  An old-shape config that lives inside the checkout is not auto-migrated; it keeps working through the alias except
  for the deny default, where the six would prompt.

### What the old keys do now

All eight old keys survive 1:1. Nothing was dropped, renamed, or re-spelled, and **a user deny still hard-blocks**
under the new precedence. The whole semantic delta is the absent-`deny` default and the mode rows:

| old key | after |
|---|---|
| `enabled`, `tools`, `shellTools`, `execEnvVars`, `askTimeoutSecs` | identical |
| `default` | same key, same enum; the mode ROWS changed (the matrix above) |
| `allow` | unchanged, plus it now lifts a built-in verdict; it still never lifts a user deny |
| `deny` (explicit) | identical: blocks, no prompt |
| `deny: []` (explicit) | **changed**: the six now PROMPT in allow and deny mode (before: they ran in allow, blocked in deny). Migration deliberately does not touch it -- it is the user's word |
| `deny` (absent) | the migration writes the six in, so the verdicts are the old ones |

## What this is not

- **Not an enforcement boundary.** See the top of this document. `git clean -f` and `find -delete` are the standing
  example; any script the model writes is the general one.
- **Not per-agent.** The gate resolves its rule source from the BOOT profile only. A session that `/profile`-switches,
  and task workers spawned under `taskProfile`, keep the boot profile's access rules until restart: extension config
  does not follow runtime profile switches anywhere in this repo, and wiring a per-call lookup would be new machinery
  rather than a use of the existing one.
- **Not writable from the prompt while a set decides.** "Allow and save rule" is withheld when a named set or a
  profile override is in force, because the save writes `userGate.allow` -- the list the resolution REPLACES -- so the
  saved rule would land where nothing reads it. The rest of the prompt triad (allow once, allow for session, deny,
  cancel turn) still offers. Persisting a rule INTO a set file is not built.
- **Not merged with `workspace.deny`.** That is the file-path security boundary, enforced inside `resolveSafe`; this
  is command approvals over the call surface. Conflating them is how a rule ends up silently stopping to protect
  paths, so the two surfaces stay separate on purpose.
- **Not fully self-diagnosing.** `hotdog rescue` diagnoses the selection the main config names (the file it points at,
  with the loader's own located findings); a profile-level `accessRules` is session state the pre-config pass cannot
  know, and resolution-level findings (a set replacing inline lists, a refused selection) are the gate's boot log, not
  rescue's beat. The block text's "to persist:" line still names `userGate.allow` even while a set decides -- the
  suggestion is right about the grammar and wrong about the list that is being read.

## Seeing it

- **Settings panel** (webui): `userGate.default` renders as the mode's dropdown, `allow`/`ask`/`deny` as rule lists
  with per-element editing, and `accessRules` as the selected set's name. The rule-set FILES themselves are not
  editable there -- the panel writes config keys, and a set is a separate artifact. Saving the selection recompiles the
  rules in the same transaction and the reply attests `live`; what every other `userGate` save does is in
  [config-live.md](config-live.md).
- **Boot and swap logs**: every access finding is logged with its file, field and position, and the rule-swap audit
  line reports the compiled shape (`default=..., N allow, N ask, N deny, ...`) plus the source when it is not inline.
- **`hotdog rescue`**: the selected rule-set file is diagnosed through the loader's own findings (`RULE SET:` lines,
  `access-rule-set` findings in the `--json` envelope). `rescue fix` splices nothing for them: the fault is the
  selection's target, not the config's grammar.
