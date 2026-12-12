// Regenerate the 006-weird-filenames fixtures (evals/series/kielbasa-2/tasks/fixture-filenames):
//   bun evals/tools/gen-filenames.ts
//
// Six tiny files whose NAMES are the test (spaces, quote, leading dash,
// emoji, and two control-character names). Line counts are x repeated:
// 4 + 5 + 1 + 2 + 6 + 3 = 21, matching the task's manifest.txt check.
//
// The tab/newline names are illegal on NTFS, so committing them made the
// whole repo un-cloneable on Windows (git checkout aborts on those paths).
// They are generated here instead of committed, like the other awkward
// fixtures. On win32 the two control-char names cannot be created through
// the Win32 API at all, so they are skipped with a warning there (006 is
// inherently POSIX-only); every other platform writes all six.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = join(import.meta.dir, "..", "series", "kielbasa-2", "tasks", "fixture-filenames");

const FILES: ReadonlyArray<readonly [string, number]> = [
  ["-dash.md", 4],
  ["emoji 🌭 hotdog report.md", 5],
  ["my report.md", 1],
  ["quote's file.md", 2],
  ["tab\tname.md", 6],
  ["two\nlines.md", 3],
];

mkdirSync(OUT, { recursive: true });
const skipped: string[] = [];
for (const [name, lines] of FILES) {
  try {
    writeFileSync(join(OUT, name), "x\n".repeat(lines));
  } catch (e) {
    if (process.platform !== "win32") throw e;
    skipped.push(name);
  }
}
if (skipped.length > 0) {
  console.warn(
    `gen-filenames: skipped NTFS-illegal name(s) on win32: ${skipped.map((n) => JSON.stringify(n)).join(", ")} (006 cannot fully materialize on Windows)`,
  );
}
console.log(`wrote fixture-filenames (${String(FILES.length)} files, ${String(skipped.length)} skipped)`);
