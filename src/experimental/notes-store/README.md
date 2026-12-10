# notes-store (experimental)

An in-session key-value store for the model: `note(key, value)` parks a
string, `recall(key)` reads it back verbatim, `notes()` lists what is stored.
Plus a `/notes` chat command for the user to inspect the store, and a
expansion lever that rewrites `[-unpack-[key]-unpack-]` markers in the
model's output against the store (below). Opt-in like
every `@experimental` extension: nothing loads until the user adds
`@experimental` to `extensionPaths` (which **replaces** the default
`@extensions` list, so keep both):

```json
{ "extensionPaths": ["@extensions", "@experimental"] }
```

Two config toggles ride the `notesStore` key (owner-added, 2026-12-10;
both default **on** -- opt-outs under the tier, not additional opt-ins):

- `notesStore.enabled` -- the whole extension: the tools, the `/notes`
  command, and the expansion lever together. Off, nothing registers.
- `notesStore.expansionEnabled` -- the expansion lever only: off, markers
  pass through literally (no expansion, no notice) and the guidance chunk is
  omitted from the system prompt entirely -- no stub, no inertness sentence.

The caps below stay constants either way: tuning a cap needs a documented
reason.

The store is **harness-side state**: the tool pipeline executes every call
and the model never writes a file itself, so a read-only-profile worker uses
the store exactly as a write-enabled one does (profiles gate which tools are
declared, not what a declared tool does inside the host).

## Tool contract

| Tool | Args | Returns |
|---|---|---|
| `note` | `key`, `value` (both strings) | Confirmation with the stored size and the new totals. Overwrites any existing note under the key, in place (insertion position kept). |
| `recall` | `key` | The stored value, **verbatim**. A clear not-found error (with a hint to call `notes`) when the key holds nothing. |
| `notes` | none | JSON: every key with its value size in bytes, plus `count`, `totalBytes`, and the caps. **Values are never included** -- that is the whole point of the tool: inspect the store without spending context on it. |

All three error when the tool context carries no session (no silent global
store) and when the session id fails the safety gate (`isSafeSessionId`, the
same gate `sessionPath()` applies), so a hostile id can never escape the
store dir through the file name.

**Values are inert.** A value is stored and retrieved byte-for-byte: no
template expansion, no interpretation, no execution. The expansion lever
below *reads* the store to expand markers in model output; the values
themselves stay inert -- a marker inside a stored value is literal text.

## Key grammar and caps (constants, not config)

| Cap | Value | Notes |
|---|---|---|
| Key | `[a-zA-Z][a-zA-Z0-9_.-]{0,63}` | A letter first, then up to 63 letters/digits/underscore/dot/dash; 64 chars max. Enforced on `note` and `recall`, and re-validated on every hydration (a hand-edited file cannot smuggle a key in). |
| Value | 65,536 bytes (64 KiB) | UTF-8 bytes of the string. |
| Entries | 200 per session | Overwriting an existing key is not a new entry, so overwrites still work at the cap. |
| Total | 1,048,576 bytes (1 MiB) | Counts **entry bytes** (key + value, the codemode store's accounting). 200 x 64 KiB of values could reach 12.5 MiB, so for large values the total cap is the binding one. |

Tuning a cap needs a documented reason; these are the shipped ones. Exceeding
any cap **errors the call** -- nothing is evicted or truncated silently. A
failed `note` leaves memory untouched, so the retry is safe (overwrite
semantics).

## Storage: a per-session snapshot sidecar, NOT the session log

Each session's store is one JSON document at
`<data-dir>/notes-store/<sessionId>.json` -- `{ "v": 1, "entries": [[key,
value], ...] }` -- rewritten whole on every `note`. The data dir is
hotdog-owned runtime output (the codemode run store and the desktop lockfile
live there the same way); `HOTDOG_DATA_DIR` relocates it (`HOTDOG_SESSIONS_DIR`
relocates session logs only, not this).

Writes are atomic whole-file replaces: a hidden sibling temp file, then
`rename(2)` onto the target (the lane-ledger pattern; `fs-atomic`'s
`createExclusive` covers exclusive *creation*, not replacement). A reader
never sees a torn write, and the file never outgrows the live state.

Why not write into the session log (`src/extensions/session-log/`)? The log
would have to carry a new record type, and that door is not clean:

1. The record vocabulary (`LOG_SOURCE`) is core's. A new type needs a
   sanctioned source string, which is a core change this extension cannot
   make; replay only *tolerates* unknown sources by ignoring them, which is
   not the same as supporting them.
2. The log is append-only. `note()` overwrites would append a fresh record
   every time, growing the audit file without bound: the store's caps bound
   **live** state, never log bytes, and nothing ever rewrites a log.
3. The log is a user-facing audit surface (session viewer, search). Model
   scratch values would surface there -- an exposure path this design never
   intended.
4. Writing through the log means reaching into the session-log extension's
   private write queue (`record-count.ts`) and observing its hook-append
   ordering rules -- cross-extension coupling into another extension's
   internals.

A corrupt snapshot (hand-edited, truncated by something external) warns and
starts empty: scratch state is not an audit source, and a blocked session
over a broken sidecar is worse than lost scratch. The corrupt bytes stand
until the first `note()` renames a fresh snapshot over them.

## Lifetime

- **In-session, but durable across restart.** The sidecar is keyed by session
  id: entries survive a process restart and a session resume (a resumed
  session re-reads the file), and no other session can name the file -- there
  is no cross-session visibility.
- **Rewind-proof.** `/rewind`, `/clear`, and `/undo` rewrite the conversation
  epoch; the sidecar is harness state, not context, so notes outlive a rewind.
- **`SESSION_END` reclaims the in-memory store only.** The file stays on disk;
  a later resume re-reads it. Nothing deletes sidecars yet -- they accumulate
  like codemode run dirs until a GC lands (follow-up below).
- **One writer per session id.** Concurrent `note()` calls within a process
  serialize through a per-store write chain (validate, project, write, adopt),
  so caps cannot be raced past. Two *processes* on the same session id are
  last-snapshot-wins -- no cross-process lock, the same posture as the
  session log's per-process append queue.

## The `/notes` command

Registered through the command registry's handler step (the
`commands:register` hook; the loop/compaction/prompts pattern -- the
`command:dispatch` pipeline hook is for intercepting *other* extensions'
commands, not for adding new ones):

- `/notes` -- list every key with its value size, plus the entry count and total.
- `/notes <key>` -- show one stored value (an explicit user ask; the `notes`
  **tool** never dumps values into context by default, this is the user
  pulling one out).

## The expansion lever

A language-agnostic text lever for reusing stored values: the model may
write `[-unpack-[key]-unpack-]` markers in its output, and a
`provider:response` hook (registered by this extension;
`notesStore.expansionEnabled` gates it -- off, markers pass through
literally) expands them against the session's store before the response
becomes an assistant message. The opening (`[-unpack-[`) and the closing
(`]-unpack-]`) are distinct tokens -- a close can never be re-read as an
opening -- and the bracketed trigger word is a combination no other
convention uses, so accidental collisions in prose or code stay remote.
The lever is taught through a **system-prompt chunk** (one paragraph: the
marker grammar, inertness, the missing-key behavior, the escape rule, and
the when-to-use rule -- macroize ~40+ token values you repeat instead of
pasting them), built only while `notesStore.expansionEnabled` is on; off,
the chunk is omitted from the prompt entirely. The `note`/`recall` tool
descriptions carry contract only -- no lever guidance, one version, no
conditional text.

- **Grammar.** A marker is `[-unpack-[` + a note key + `]-unpack-]`, where
  the key follows the exact `note()` grammar
  (`[a-zA-Z][a-zA-Z0-9_.-]{0,63}`). Anything that only looks like a marker
  -- an unclosed `[-unpack-[key`, a digit-first or over-length key -- is
  not a marker and passes through verbatim. The scan is single-pass, left
  to right, no backtracking.
- **Log retention.** The hook never rewrites `response.fullText`: the
  persisted assistant message -- and every later round the model reads --
  carries the RAW marker, so the note's value never rides the assistant
  prose back into context. Tool-call arguments are the exception -- they
  expand in place (below), so their values do ride the message. The
  `assistant_text_replaced` event gives live surfaces (the webui, the
  split CLI) the expanded body; replay shows the marker.
- **Inert values.** An expanded value is never rescanned: a value
  containing `[-unpack-[...]-unpack-]` is output literally, so the store
  cannot bootstrap a second expansion round and a value cannot smuggle
  further markers through.
- **Tool-call arguments.** Markers inside a tool call's argument JSON
  expand too -- the tool receives the value. The inserted value is JSON-escaped (quotes, backslashes, control
  bytes -- `JSON.stringify` semantics), so the argument JSON stays valid;
  a JSON `\\` backslash pair is kept intact, and the expansion is a textual
  scan-with-escaping rather than parse-and-walk (the reasoning lives in the
  `expand.ts` header). `finalToolCalls` keeps its array, ids, and names;
  only the argument strings change. (The expanded arguments ride the
  persisted message as usual -- unlike the assistant text, which keeps its
  marker.)
- **Undefined keys.** A grammar-valid key with no note is not a refusal: the
  span passes through verbatim and the response proceeds. The model is told
  instead -- the hook parks the keys and the `context` hook appends one
  harness system-notice to the next request naming them (the loop-detect
  deferral: a harness message appended at response time would land between
  an assistant tool_calls block and its results, which 400s strict backends).
  The notice is persisted like any harness notice, and its text reports on
  that one response rather than claiming a standing fact, since the key may
  be stored by the time a later round reads it. One shot per parked set;
  dropped on context replacement and on session end.
- **Escape hatch.** A backslash immediately before the opening defuses the
  marker: `\[-unpack-[key]-unpack-]` outputs the literal
  `[-unpack-[key]-unpack-]`, and the backslash is consumed. Only the
  opening is defanged; a marker right after an escaped one still expands.

## Known limitations / follow-ups

- **No delete or clear**: entries leave the store only with the session's
  sidecar. A `delete`/`clear` tool is the obvious next surface.
- **No GC**: sidecars are never deleted; session deletion should reclaim the
  matching file.
- **No CLI subcommand** (deliberately out of scope) and **no compaction-table
  integration** (deliberately out of scope): the store is context-adjacent
  state, not conversation content, and compaction never touches it.
- **No cross-process locking** (see Lifetime).
- **The expansion lever expands model output only.** Reading the store into
  prompts or templates (compaction tables, system-prompt injection) is still
  a future consumer, deliberately not built.
