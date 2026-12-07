# Posture Presets

Three boot postures that bundle the approval gate (`userGate.*`) with the execution plane (`toolExec` / `execFence`), so the safe pairings ship as data instead of folklore.

| Preset | Shape | For |
|--------|-------|-----|
| `locked-down` | `default: "deny"` + a small allow list, the dangerous six restated verbatim (they block, they do not prompt), `execFence: "probe"` | Untrusted work, anything that should see only what the list names |
| `baseline` | hotdog's shipped defaults (`default: "allow"`, no deny list -- the built-in dangerous tier prompts) | Interactive use: the dangerous six prompt, nothing else does, when booted directly. Adopting the block into your config trips the first-run migration, which freezes the six into `deny` (they block) -- write `deny: []` for the prompt posture. The named default the other two diff against |
| `headless-automated` | `default: "allow"` + curated deny (the dangerous six, plus egress/host-state vetoes and secret-dir floors over `read`/`write`/`edit`/`append.paths` and `bash.path`), shipped `workspace.deny` frozen verbatim, `question` blacklisted, `codeMode: false` | Headless runs (`-p`, CI): the deny list blocks -- the dangerous six are IN it, so they block rather than prompt -- and nothing else asks, so the run parks on nothing |

Each preset is a **config directory** (`<preset>/config/defaults.json` plus `<preset>/config/profiles/<preset>.profile.md`), because `userGate.*`, `toolExec`, and `execFence` resolve from config only; a `.profile.md` carries extra front-matter keys but nothing in the core reads them as config. The profile file is the preset's agent-side half: body, and (for `headless-automated`) the tool-surface promises the profile mechanism *can* keep.

Boot one directly:

```sh
bun bin/hotdog --config-dir examples/posture-presets/headless-automated/config -p "your task"
```

Or adopt it into your own config: merge its `userGate` / `toolExec` / `execFence` keys into your `defaults.json` and copy the profile file into your `config/profiles/`. The preset configs ship `providers: []` on purpose -- they are postures, not model configs; add your own providers when adopting a directory wholesale.

Two honest limits:

- **`/profile` switches do not move the gate.** A profile switch applies body, model, and tool filters; `userGate`/`toolExec`/`execFence` were resolved at boot. That is why these presets are config directories, and why the profile files are not `visible-worker`.
- **A failed fence probe spawns plain** (no bubblewrap/seatbelt on the platform). `bun bin/hotdog info` says so on the posture line (`fence: none -- probe failed`); a preset never claims a jail that is not there.

The pairing table and the reasoning behind each bundle live in [docs/config-reference.md](../../docs/config-reference.md) (see "Posture presets" under Profiles).
