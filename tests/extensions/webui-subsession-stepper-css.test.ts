// Structural pins on styles.css for the sub-session stepper arrows (the
// same read-the-CSS doctrine as webui-file-view-foot-css.test.ts: the
// dom-helper has no CSSOM). The defect this guards: .icon-btn is a MARKER
// class with NO rule anywhere -- arrows wearing only it render as bare
// native buttons. The arrows wear .subsession-step, and that name must ride
// all FOUR house ghost-glyph selector lists: the base box, hover,
// focus-visible, and the disabled grammar. The last one matters most: the
// arrows disable at the log's bounds, and without the disabled tell they
// keep an accent hover and a pointer cursor.

import { describe, it, expect } from "bun:test";
import { readWebuiStyles, webuiDeclarations } from "./webui-styles.ts";

const CSS = readWebuiStyles();
const declarations = (sel: string): string => webuiDeclarations(CSS, sel);

describe("sub-session stepper arrows: house ghost-glyph members (styles.css)", () => {
  it("the base house box (28px ghost) claims them", () => {
    const body = declarations(".subsession-step");
    expect(body).toContain("width: 28px");
    expect(body).toContain("background: transparent");
    expect(body).toContain("color: var(--text-muted)");
    expect(body).toContain("cursor: pointer");
  });

  it("the hover accent skips the disabled state", () => {
    // The disableable member's hover carry (:not(:disabled), the
    // .file-reload-btn precedent): a ghost hover must not fake the
    // affordance disabled refuses.
    const body = declarations(".subsession-step:hover:not(:disabled)");
    expect(body).toContain("color: var(--accent)");
    expect(body).toContain("background: var(--accent-soft)");
  });

  it("the inset accent outline focus rides with them", () => {
    const body = declarations(".subsession-step:focus-visible");
    expect(body).toContain("outline: 1px solid var(--accent)");
    expect(body).toContain("outline-offset: -1px");
  });

  it("the bounds disable carries the house disabled tell", () => {
    const body = declarations(".subsession-step:disabled");
    expect(body).toContain("opacity: 0.5");
    expect(body).toContain("cursor: not-allowed");
  });
});