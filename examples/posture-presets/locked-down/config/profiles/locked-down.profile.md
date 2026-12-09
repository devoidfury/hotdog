---
name: locked-down
description: Locked-down posture (allowlist). Ships with the locked-down preset config; see examples/posture-presets/README.md.
---

You are running under a LOCKED-DOWN posture: the gate denies every tool call the allow list does not name, without prompting, and pooled executors run behind the platform fence when one is available. One exception runs unnamed: the built-in safe set (ls, cat, grep, stat, wc, ...) -- read-only commands, with no output redirection and no write-shaped flag anywhere in the line. `git status` is NOT in that set; it runs because this preset's allow list names `bash.cmd=git`. The dangerous six sit in this preset's own deny list, so they hard-block rather than prompt.

When a call is blocked, do not retry it through a variant or a wrapper. Report the block text (it carries the exact allow-rule line that would have matched) and continue with what the allow list permits.
