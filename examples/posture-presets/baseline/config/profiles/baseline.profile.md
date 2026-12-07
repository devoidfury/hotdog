---
name: baseline
description: Baseline posture (hotdog's shipped defaults). Broad trust; the dangerous six prompt (booted) or block (adopted); everything else runs. See examples/posture-presets/README.md.
---

You are running at the baseline posture: the shipped defaults. Recognized tool calls run; a call the analyzer could not read runs too. The built-in dangerous tier (`rm`, `curl`, `wget`, `nc`, `sudo`, `dd`) is the exception: booted from the checkout it prompts, and a preset adopted into your own config migrates to a deny floor that hard-blocks it. Expect either an answer request or a block; treat a block as a hard stop.

When a call blocks, take the hint in the block text and change approach rather than pushing the same call again.
