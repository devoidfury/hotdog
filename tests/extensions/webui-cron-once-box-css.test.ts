// Structural pins on styles.css for the cron panel's once-checkbox (the
// read-the-CSS doctrine: the dom-helper has no CSSOM, all-zero rects). The
// defect this guards is a cascade loss, not a missing rule: .cron-add input
// (class + type, 0-1-1) matches the bare .cron-once-box (0-1-0) and wins every
// contested longhand -- flex: 1 hands the box flex-basis: 0% (so width: 14px
// stops sizing it) and flex-shrink: 1, plus the field's padding and
// --radius-sm. The house box rule therefore carries the form class, the same
// lesson .cron-add-prompt already documents in the sheet.

import { describe, it, expect } from "bun:test";
import { readWebuiStyles, webuiRules } from "./webui-styles.ts";

const CSS = readWebuiStyles();
const rule = (sel: string) => webuiRules(CSS).find((r) => r.sel === sel);

describe("cron once-checkbox keeps the house box against .cron-add input (styles.css)", () => {
  it("the box rule carries the form class and re-claims the main axis", () => {
    const box = rule(".cron-add .cron-once-box");
    expect(box).toBeTruthy();
    // The form class is the specificity win over .cron-add input; dropping it
    // hands the box flex-basis: 0% and it can collapse at narrow widths.
    expect(box!.sel.startsWith(".cron-add ")).toBe(true);
    expect(box!.body).toContain("flex: 0 0 auto");
    expect(box!.body).toContain("width: 14px");
    expect(box!.body).toContain("height: 14px");
    expect(box!.body).toContain("margin: 0");
    expect(box!.body).toContain("padding: 0");
    expect(box!.body).toContain("appearance: none");
    expect(box!.body).toContain("border-radius: 3px");
  });

  it("the contested field rule still exists, so the pin above is a real contest", () => {
    const field = webuiRules(CSS).find((r) => r.sel.includes(".cron-add input"));
    expect(field).toBeTruthy();
    expect(field!.body).toContain("flex: 1");
    expect(field!.body).toContain("padding: 3px 6px");
    expect(field!.body).toContain("border-radius: var(--radius-sm)");
  });

  it("the checked face and focus outline still ride the box by name", () => {
    expect(rule(".cron-once-box:checked")!.body).toContain("background: var(--accent)");
    expect(rule(".cron-once-box:focus-visible")!.body).toContain("outline: 1px solid var(--accent)");
  });
});
