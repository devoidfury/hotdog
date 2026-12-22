/**
 * The cron fire's default worker profile.
 *
 * A cron fire spawns a worker session (the subagent seam), and a spawn runs
 * under a named profile. A task that sets `profile` uses it; a task that does
 * not uses CRON_DEFAULT_PROFILE. The seed copies task-default.profile.md from
 * the resolved profiles directory and changes only its name and description,
 * retaining every other front matter field and the profile body. If that file
 * does not exist, the bundled fallback keeps a config without one able to fire.
 * ensureCronDefaultProfile seeds the copy into the resolved profiles dir on
 * first use so the spawn's profile layer can resolve it.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { parseFrontMatter } from "@utils/file-utils.ts";

export const CRON_DEFAULT_PROFILE = "cron-default";

const TASK_DEFAULT_PROFILE = "task-default";
const CRON_DEFAULT_PROFILE_DESCRIPTION = "Cron fire default worker profile (copy of task-default)";

/** Last-resort fallback when the resolved directory has no task-default file. */
export const CRON_DEFAULT_PROFILE_SKELETON = `---
name: ${CRON_DEFAULT_PROFILE}
description: ${CRON_DEFAULT_PROFILE_DESCRIPTION}
aspects: ['proactive', 'coding', 'commit-careful', 'concise']
manager: false
visible-worker: true
---
`;

/** Replace one top-level YAML field without reformatting the rest of the file. */
function replaceFrontMatterField(frontMatter: string, field: string, value: string): string {
  const lines = frontMatter.split("\n");
  const fieldStart = lines.findIndex((line) => new RegExp(`^${field}[\\t ]*:`).test(line));
  const insertedEol = frontMatter.includes("\r\n") ? "\r" : "";
  if (fieldStart === -1) {
    lines.unshift(`${field}: ${value}${insertedEol}`);
    return lines.join("\n");
  }

  // Indented lines belong to the field being replaced (including block
  // scalars). Stop at the next top-level key or comment.
  let fieldEnd = fieldStart + 1;
  while (fieldEnd < lines.length) {
    const line = lines[fieldEnd]!;
    if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
    fieldEnd++;
  }
  const eol = lines[fieldStart]!.endsWith("\r") ? "\r" : "";
  lines.splice(fieldStart, fieldEnd - fieldStart, `${field}: ${value}${eol}`);
  return lines.join("\n");
}

/** Copy a profile file, changing only its name and description fields. */
function copyTaskDefaultProfile(content: string): string {
  if (!parseFrontMatter(content)) throw new Error("task-default profile has invalid front matter");
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const opening = content.match(/^---\r?\n/);
  if (!match || match[1] === undefined || !opening) {
    throw new Error("task-default profile has invalid front matter");
  }

  const frontMatter = match[1];
  let copied = replaceFrontMatterField(frontMatter, "name", CRON_DEFAULT_PROFILE);
  copied = replaceFrontMatterField(copied, "description", CRON_DEFAULT_PROFILE_DESCRIPTION);
  const frontMatterStart = opening[0].length;
  return content.slice(0, frontMatterStart) + copied + content.slice(frontMatterStart + frontMatter.length);
}

/** Seed the fallback profile into the resolved profiles dir when absent.
 *  Resolves once the write has landed (or failed): the fire path awaits this
 *  before reloading the profile manager, so a first fire can never race the
 *  seed. Callers that only want a best-effort boot seed `void` it -- an
 *  unwritable dir must not wedge the extension. */
export async function ensureCronDefaultProfile(profilesPath: string | undefined): Promise<void> {
  if (!profilesPath) return;
  const file = join(profilesPath, `${CRON_DEFAULT_PROFILE}.profile.md`);
  try {
    let content = CRON_DEFAULT_PROFILE_SKELETON;
    try {
      const source = await readFile(join(profilesPath, `${TASK_DEFAULT_PROFILE}.profile.md`), "utf8");
      content = copyTaskDefaultProfile(source);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await mkdir(profilesPath, { recursive: true });
    await writeFile(file, content, { flag: "wx" });
  } catch (e: unknown) {
    // EEXIST is the steady state (the seed already landed): not a failure.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    logger.warn(`[cron] could not seed ${CRON_DEFAULT_PROFILE} profile: ${formatError(e)}`);
  }
}
