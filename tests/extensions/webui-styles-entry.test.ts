// Drift pin for the styles.css split: the entry's @import list is BOTH the
// cascade order AND the completeness contract. Bun.build inlines the imports
// into the built sheet in list order -- a reorder silently re-cascades the
// sheet, and a per-feature file nobody imports vanishes from the built sheet
// with no error anywhere. Both failures are silent at runtime; this test
// makes them loud before they ship.

import { describe, it, expect } from "bun:test";
import { webuiStylesImports, webuiStylesFilesOnDisk } from "./webui-styles.ts";

/** The pinned cascade order == the entry's @import order == every file under
 *  ui/styles/. Adding a feature file: append here AND one @import at the END
 *  of the entry. A mid-list insertion is a cascade decision -- the entry's
 *  header comment says why, and this list is where that decision gets stated. */
const PINNED_ORDER = [
  "base.css",
  "tokens.css",
  "themes.css",
  "scrollbar.css",
  "screens.css",
  "ghost-glyphs.css",
  "login.css",
  "layout.css",
  "sidebar.css",
  "chat.css",
  "messages.css",
  "markdown.css",
  "composer.css",
  "spinner.css",
  "workbench.css",
  "editor-mode.css",
  "editor.css",
  "responsive.css",
  "context-menu.css",
  "copy-toast.css",
  "message-images.css",
  "composer-uploads.css",
  "subagents.css",
  "settings.css",
  "cron.css",
  "responsive-collapse.css",
  "theme-editor.css",
];

describe("styles.css entry (drift pin)", () => {
  it("imports every per-feature file, in the pinned order", () => {
    expect(webuiStylesImports()).toEqual(PINNED_ORDER);
  });

  it("leaves no css rule file under ui/styles/ orphaned (and pins no phantom)", () => {
    expect(webuiStylesFilesOnDisk()).toEqual([...PINNED_ORDER].sort());
  });
});
