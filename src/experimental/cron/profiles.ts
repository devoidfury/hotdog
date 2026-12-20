/**
 * The cron fire's default worker profile.
 *
 * A cron fire spawns a worker session (the subagent seam), and a spawn runs
 * under a named profile. A task that sets `profile` uses it; a task that does
 * not uses CRON_DEFAULT_PROFILE, whose skeleton is COPIED FROM the shipped
 * task-default profile (examples/minimal-config/config/profiles/
 * task-default.profile.md, the bundled fallback every config starts from):
 * same aspects, same manager/visible-worker posture, only the name and the
 * description differ. Keeping the copy here (rather than shipping a second
 * file in every config) means the fallback survives a config that never
 * declared one; ensureCronDefaultProfile seeds it into the resolved profiles
 * dir on first use so the spawn's profile layer can resolve it.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";

export const CRON_DEFAULT_PROFILE = "cron-default";

/** The task-default skeleton, mirrored: name/description are the only deltas. */
export const CRON_DEFAULT_PROFILE_SKELETON = `---
name: ${CRON_DEFAULT_PROFILE}
description: Cron fire default worker profile (copy of the task-default skeleton)
aspects: ['proactive', 'coding', 'commit-careful', 'concise']
manager: false
visible-worker: true
---
`;

/** Seed the fallback profile into the resolved profiles dir when absent.
 *  Resolves once the write has landed (or failed): the fire path awaits this
 *  before reloading the profile manager, so a first fire can never race the
 *  seed. Callers that only want a best-effort boot seed `void` it -- an
 *  unwritable dir must not wedge the extension. */
export async function ensureCronDefaultProfile(profilesPath: string | undefined): Promise<void> {
  if (!profilesPath) return;
  const file = join(profilesPath, `${CRON_DEFAULT_PROFILE}.profile.md`);
  try {
    await mkdir(profilesPath, { recursive: true });
    await writeFile(file, CRON_DEFAULT_PROFILE_SKELETON, { flag: "wx" });
  } catch (e: unknown) {
    // EEXIST is the steady state (the seed already landed): not a failure.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    logger.warn(`[cron] could not seed ${CRON_DEFAULT_PROFILE} profile: ${formatError(e)}`);
  }
}