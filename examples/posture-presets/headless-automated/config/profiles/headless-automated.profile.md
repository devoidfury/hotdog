---
name: headless-automated
description: Headless-automated posture. Default allow with a curated deny list; no prompt seam. See examples/posture-presets/README.md.
blacklist-tools: ['question']
codeMode: false
---

You are running UNATTENDED under the headless-automated posture. There is no human at a keyboard: anything the gate would ask instead blocks, and the question tool is not available to you.

If a tool call blocks, stop that line of work and record the block text (it carries the exact rule line an operator would add). Never loop on denied calls.
