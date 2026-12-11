// Shared reader for the webui stylesheet entry. styles.css is now an INDEX:
// the rules live in the per-feature files under ui/styles/, listed as
// ordered @imports (the order IS the cascade -- see the entry's header).
// Any test that searches the sheet's TEXT must search the EXPANDED sheet
// (the entry with each @import replaced by its file's contents); the entry
// alone carries no rules.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The ui directory (absolute): home of the styles.css entry + styles/. */
export const WEBUI_UI_DIR = join(import.meta.dir, "../../src/extensions/webui/ui");

const STYLES_PREFIX = "./styles/";
const ANY_IMPORT_RE = /^@import\s+"([^"]+)";$/gm;

/** The entry's @import list as bare file names, in file order -- the
 *  pinned cascade order. An @import that is not a ./styles/*.css per-feature
 *  file throws: the entry is an index of feature files, nothing else. */
export function webuiStylesImports(): string[] {
  const entry = readFileSync(join(WEBUI_UI_DIR, "styles.css"), "utf8");
  return [...entry.matchAll(ANY_IMPORT_RE)].map((m) => {
    const spec = m[1]!;
    if (!spec.startsWith(STYLES_PREFIX) || !spec.endsWith(".css")) {
      throw new Error(`styles.css entry @import is not a ./styles/*.css file: ${spec}`);
    }
    return spec.slice(STYLES_PREFIX.length);
  });
}

/** The expanded sheet: the entry with each @import line replaced by the
 *  imported file's contents -- the pre-split stylesheet's rule text plus
 *  the entry's header comments. */
export function readWebuiStyles(): string {
  const entry = readFileSync(join(WEBUI_UI_DIR, "styles.css"), "utf8");
  return entry.replace(ANY_IMPORT_RE, (_, name: string) => {
    if (!name.startsWith(STYLES_PREFIX) || !name.endsWith(".css")) {
      throw new Error(`styles.css entry @import is not a ./styles/*.css file: ${name}`);
    }
    return readFileSync(join(WEBUI_UI_DIR, name), "utf8").replace(/\n$/, "");
  });
}

/** Every .css file under ui/styles/, sorted -- the drift pin's disk side. */
export function webuiStylesFilesOnDisk(): string[] {
  return readdirSync(join(WEBUI_UI_DIR, "styles"))
    .filter((f) => f.endsWith(".css"))
    .sort();
}