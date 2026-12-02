# Git status (experimental)

Read-only git status in the webui: badges on the file tree, a tone on open-tab
labels, and change marks in the editor gutter, like the decorations you know from
VS Code. Read-only means read-only: it never stages, commits, or runs anything
that touches your repo.

## Turning it on

Experimental extensions are not loaded by default. In your `defaults.json`:

```json
{ "extensionPaths": ["@extensions", "@experimental"] }
```

Keep `@extensions` in the list (the setting replaces the default, it does not
append). Then start `hotdog webui`. The server needs git 2.11 or newer on its
PATH; if git is missing or too old, the extension stays out of the way entirely
and the webui looks exactly like it did before.

Two settings, both under `gitStatus` (see also [config-reference.md](../config-reference.md)):

| Setting | Default | What it does |
|---|---|---|
| `enabled` | `true` | Turns the extension off at boot (needs a restart). |
| `refreshIntervalSecs` | `3` | How often the server re-checks git status. Applies live; `0` stops automatic checks (focusing the window or hitting Refresh still checks). |

## What you'll see

- **File tree:** changed files and folders show a small colored marker pinned
  to the panel's right edge, with the status as a hover tooltip, and the name
  itself takes the status color. Folder markers are derived from what's inside
  them.
- **Tabs:** the file name in the workbench tab takes the status color. No letter.
- **Editor gutter:** a thin rail on lines you changed, and a small triangle
  between lines where content was deleted (including at the top of the file).

Markers mean "reported changed", and their absence just means "nothing reported",
never a promise that a file is clean.

## Marker meanings

| Marker | Meaning |
|---|---|
| M | Modified. A staged change shows in its own color; edit it again and the "you changed it" color wins. |
| A | Added (new file, staged). |
| D | Deleted. |
| U | Untracked. Every new file is listed on its own; a new folder lights up from the files inside it. |
| ! | Conflict (any kind of unmerged state). |
| S | Submodule with changes. |

There is no R marker: the integration asks git with rename detection off, so a
rename shows as a delete of the old path plus an add of the new, staged or not.
Folder colors bubble up: a conflict beats a modification, and a deleted child
does not make its folder look dirty.

## About the gutter marks

- Marks compare your buffer to the **last commit** (HEAD), not the staging area.
  So `git add` does not blank the marks; committing (or a checkout) re-bases them.
- Unsaved edits count: the marks follow what you are typing.
- Files that are untracked, newly added, deleted, or in conflict get no gutter;
  there is no sensible base to show changes against.
- Very large files (over 20 000 lines) get no gutter marks.

## Keeping up, and the cost

The server runs one plain `git status` per repo every few seconds and backs off
to 10 s while nothing changes. When a check finds a change it pushes the new
status to every connected browser over the existing websocket; the browser
never polls. Focusing the window or hitting Refresh in the Files view asks for
one immediate re-check. Adding a workspace root live updates which repos are
covered.

Repos are found from each workspace root by walking up to the enclosing repo,
and, when that finds nothing, descending up to two directory levels (skipping
hidden directories and `node_modules`, bounded candidate lists, logged when a
bound bites). A discovered repo's own subtree is never descended into; a repo
nested inside another repo rides the outer repo's status.

Huge repos can overflow the marker list (10 000 entries); you get markers for
what fit, a stop, and a log line. The easy relief is git-side: gitignore your
build output so status has less to enumerate.

## Limitations you might notice

- **A rename is delete + add.** The status is gathered with rename detection
  off, so even a staged rename marks the old path deleted and the new path
  added. The gutter base rides the new path's blob once it is in HEAD, so the
  marks recover right after the commit.
- **Line-ending magic isn't understood.** Repos using `core.autocrlf` or textconv
  filters may show gutter marks that git itself would hide, or miss a few.
- **Some paths just won't badge:** a workspace root reached through a symlink, a
  path whose letter case disagrees on a case-insensitive filesystem, or a
  non-UTF-8 file name. These miss markers; they never get *wrong* markers.
- **Freshness follows the cadence.** Checks arrive on the server's interval and
  are pushed the moment one finds a change, so an edit surfaces within roughly
  one refresh interval, not instantly.
- **Files hidden by a sparse checkout** have no markers until they're on disk.
- Nothing else beyond badges: no blame, no incoming/outgoing counts, no ignore
  rules, no SCM view.

## Turning it off

Set `gitStatus.enabled` to `false` and restart. The webui returns to exactly its
unmodified behavior: nothing was ever mounted for it (no routes in any
posture), the login handshake is byte-for-byte the unmodified frame, no status
frames ever arrive, and the page markup is identical. The cadence, by contrast,
applies without restart.

---

*Contributors:* the webui never speaks git; it consumes a generic
`workspaceStatus` service mount, documented as a pattern in
[docs/agents/extensions.md](../agents/extensions.md). Everything above is pinned
by the `tests/extensions/git-status-*` and `tests/dom-helper/` suites.
