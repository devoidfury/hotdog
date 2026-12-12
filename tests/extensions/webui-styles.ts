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

// ── Rule readers over the expanded sheet ────────────────────────────────────
// The dom-helper has no CSSOM, so the read-the-CSS pins search the sheet's
// TEXT. These three readers cover the shapes those pins need; a missing rule
// throws rather than returning "" (an empty body would satisfy every `not`
// pin silently).

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The body of the first rule whose selector line is exactly `sel {`, at any
 *  indent, comments intact. Indent-tolerant on purpose: rules inside an
 *  @media ride an indent, and a `\n${sel} {` search misses them. */
export function webuiRuleBody(css: string, sel: string): string {
  const lines = css.split("\n");
  const idx = lines.findIndex((l) => l.trim() === `${sel} {`);
  if (idx < 0) throw new Error(`rule ${sel} missing from styles.css`);
  let body = "";
  for (let i = idx + 1; i < lines.length; i++) {
    if (lines[i]!.includes("}")) break;
    body += lines[i] + "\n";
  }
  return body;
}

/** As webuiRuleBody, comments stripped -- prose may name the very property a
 *  pin forbids. */
export function webuiDeclarations(css: string, sel: string): string {
  return stripComments(webuiRuleBody(css, sel));
}

/** Every rule body whose selector list ENDS with `sel` (the last selector
 *  before the `{`), so compound rules answer under every name they carry and
 *  a multi-line selector list answers under its tail. Unlike webuiRuleBody
 *  this returns [] for a miss, which is how the absence pins read it. */
export function webuiBodies(css: string, sel: string): string[] {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`${esc}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]!);
}

/** Every balanced rule block in the sheet as {sel, body}, comments stripped.
 *  The sheet's only nesting (@media/@keyframes) is transparent to this: the
 *  innermost blocks are what the regex yields. */
export function webuiRules(css: string): { sel: string; body: string }[] {
  const bare = stripComments(css);
  const out: { sel: string; body: string }[] = [];
  for (const m of bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ sel: m[1]!.trim(), body: m[2]! });
  }
  return out;
}
