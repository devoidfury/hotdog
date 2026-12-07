// The queue box must be an in-flow composer child, not a floating overlay:
// the old absolute box covered the bottom band of #message-list -- exactly
// where the autoscroller pins streaming rows -- so the user could not see
// tool calls render under it. As an in-flow child of .chat-form it joins
// .attachment-chips: #message-list is flex:1, so the box growing SHRINKS
// the transcript instead of covering it. Read-the-CSS pins (the dom-helper
// has no CSSOM), same style as webui-resize-seam-css.test.ts.
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CSS = readFileSync(
  join(import.meta.dir, "../../src/extensions/webui/ui/styles.css"),
  "utf8",
);

/** Every rule body whose selector list ENDS with `sel` (the last selector
 *  before the `{`), so compound rules answer under the name. */
function bodies(sel: string): string[] {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...CSS.matchAll(new RegExp(`${esc}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]!);
}

describe("queue box is an in-flow composer child (styles.css)", () => {
  it("the .queue-box rule declares NO overlay geometry", () => {
    const rules = bodies(".queue-box");
    expect(rules.length).toBe(1);
    const body = rules[0]!;
    // position/bottom/left/right/z-index are the overlay; any of them
    // returning means the box floats over the transcript again.
    for (const decl of ["position:", "bottom:", "top:", "left:", "right:", "z-index:"]) {
      expect(body).not.toContain(decl);
    }
  });

  it("it keeps the scroll cap and surface (the in-flow posture still scrolls)", () => {
    const body = bodies(".queue-box")[0]!;
    expect(body).toContain("max-height: 180px");
    expect(body).toContain("overflow-y: auto");
    expect(body).toContain("background:");
    expect(body).toContain("border:");
    expect(body).toContain("box-shadow:");
  });

  it("the .attachment-chips sibling stays in-flow too (the idiom joined)", () => {
    const chips = bodies(".attachment-chips");
    expect(chips.length).toBeGreaterThan(0);
    for (const body of chips) {
      expect(body).not.toContain("position:");
    }
  });

  it("the form is a flex column: an in-flow child stacks, it does not cover", () => {
    // The shrink-rather-than-cover claim rides the form's flex layout:
    // .chat-form is a flex column and #message-list is flex:1, so a taller
    // form (box visible) takes its height from the transcript, never from
    // the rows painted under it.
    const form = bodies(".chat-form");
    expect(form.some((b) => b.includes("display: flex"))).toBe(true);
    expect(form.some((b) => b.includes("flex-direction: column"))).toBe(true);
    expect(bodies("#message-list").some((b) => b.includes("flex: 1"))).toBe(true);
  });
});