// One-shot config migration: the pre-redesign userGate deny default.
//
// The access-control redesign (stage 1) emptied the `userGate.deny` schema
// default: the destructive six left the user deny list for the builtin
// DANGEROUS tier, which PROMPTS instead of blocking. An existing config that
// carried a userGate block with no explicit `deny` was relying on that old
// schema default -- its effective posture was a hard veto of the six. Under
// the new schema the same file would silently lose the veto (the six would
// prompt, and an `allow` rule could now lift them outright).
//
// So the first run that reads such a file writes the six into `userGate.deny`
// explicitly, preserving what the config actually did. The alias already holds
// (the keys never moved); the migration makes the OLD EFFECTIVE posture
// explicit so the alias resolves to the verdicts the user had.
//
// Mechanics: an in-place surgical rewrite, not a read-time translated view.
// A view cannot work here: a file that omits `deny` is textually identical
// whether it predates the redesign or was written today wanting the new
// built-in posture, and a view would have to pick one reading for every such
// file -- either forcing the old veto on new configs (breaking the documented
// new default) or silently weakening old ones (the exact thing migration is
// for). The rewrite resolves the ambiguity once, in the file itself: after it,
// `deny` present means the user's words, and the detection below is a no-op
// forever. The written key is also its own idempotence marker -- a marker
// FILE would add a second state to keep in sync for nothing.
//
// Safety: the edit rides the settings editor's own comment-preserving locator
// (editConfigText), then the repairFile discipline -- temp + rename, re-read,
// verify (bytes, parse, path value), rollback on any doubt. Never fatal: a
// failed migration leaves the file untouched, this run proceeds on the new
// built-in posture, and the warn says so.
//
// Scope: a config under the package checkout (the shipped examples) is never
// touched -- the runtime must not rewrite the product's own files; copying an
// example out makes it a user config, and then it migrates like any other.

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { camelCase } from "@utils/strings.ts";
import { logger } from "@utils/logger.ts";
import { atomicTempPath, writeAtomic } from "@utils/fs-atomic.ts";
import { formatError } from "../error.ts";
import { editConfigText, verifyEdit } from "./json-edit.ts";

/** The deny list the pre-redesign schema shipped as `userGate.deny`'s default
 *  (src/extensions/user-gate/extension.json at the redesign's parent commit).
 *  FROZEN HISTORY, deliberately not BUILT_IN_DANGEROUS: the design records the
 *  six as a lumped category worth revisiting, and if that tier ever grows,
 *  migrated users must not inherit entries their old config never had. */
export const PRE_REDESIGN_DENY_RULES: readonly string[] = [
  "bash.cmd=rm",
  "bash.cmd=curl",
  "bash.cmd=wget",
  "bash.cmd=nc",
  "bash.cmd=sudo",
  "bash.cmd=dd",
];

/** The fs seam, narrowed to what the migration writes. Injectable so the
 *  failed-write and failed-verify paths are testable without mocks (the
 *  data-migration seam's pattern). */
export interface MigrationFs {
  writeFile: (p: string, data: string, options?: { flag: "wx" }) => Promise<void>;
  writeAtomic?: (p: string, data: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  readFile: (p: string) => Promise<string>;
  rm: (p: string, options: { force: boolean }) => Promise<void>;
}

const REAL_FS: MigrationFs = {
  writeFile: (p, data, options) => fsPromises.writeFile(p, data, { encoding: "utf-8", ...options }),
  writeAtomic,
  rename: (from, to) => fsPromises.rename(from, to),
  readFile: (p) => fsPromises.readFile(p, "utf-8"),
  rm: (p, options) => fsPromises.rm(p, options),
};

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** The shipped examples live inside the package; a run must not rewrite them. */
function insidePackageCheckout(configPath: string): boolean {
  try {
    const real = fs.realpathSync(configPath);
    return real === PACKAGE_ROOT || real.startsWith(PACKAGE_ROOT + path.sep);
  } catch {
    return false; // an unreadable path fails the write below anyway; no guard needed
  }
}

/** The file's userGate block as written (last spelling wins, mirroring
 *  normalizeConfigKeys' object-literal semantics), or null. */
function userGateSlot(raw: unknown): { key: string; value: Record<string, unknown> } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  let hit: { key: string; value: Record<string, unknown> } | null = null;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (camelCase(key) === "userGate" && value && typeof value === "object" && !Array.isArray(value)) {
      hit = { key, value: value as Record<string, unknown> };
    }
  }
  return hit;
}

async function writeMigrationFile(
  fsImpl: MigrationFs,
  target: string,
  data: string,
): Promise<void> {
  if (fsImpl.writeAtomic) return fsImpl.writeAtomic(target, data);
  const tmp = atomicTempPath(target);
  try {
    await fsImpl.writeFile(tmp, data, { flag: "wx" });
    await fsImpl.rename(tmp, target);
  } catch (e) {
    try { await fsImpl.rm(tmp, { force: true }); } catch {}
    throw e;
  }
}

/**
 * Migrate one loaded config file. Returns the parsed config to merge: the
 * input `parsed` on every path except a successful migration, which carries
 * the written `deny` so THIS run decides under the preserved posture (the
 * file now says so too; the next load detects nothing and is a no-op).
 *
 * An explicit `deny` -- including `deny: []`, the new posture written out --
 * is the user's word and is never touched.
 */
export async function migrateUserGateDenyDefault(
  configPath: string,
  text: string,
  parsed: unknown,
  fsImpl: MigrationFs = REAL_FS,
): Promise<unknown> {
  if (insidePackageCheckout(configPath)) return parsed;
  const slot = userGateSlot(parsed);
  if (!slot) return parsed;
  if (Object.keys(slot.value).some((k) => camelCase(k) === "deny")) return parsed;

  const edit = editConfigText(text, ["userGate", "deny"], JSON.stringify(PRE_REDESIGN_DENY_RULES));
  if (!edit.ok) {
    // The file parsed, so this is the locator's fail-closed answer (a BOM,
    // depth, or a duplicate on the path). Not fatal; the file keeps loading.
    logger.warn(
      `[user-gate] could not migrate ${configPath} (${edit.reason}` +
        (edit.conflict ? `: ${edit.conflict}` : "") +
        `); the file is untouched and this run uses the built-in posture: the dangerous six prompt instead of hard-blocking. ` +
        `Add them to userGate.deny yourself to keep the old veto.`,
    );
    return parsed;
  }

  let renamed = false;
  try {
    await writeMigrationFile(fsImpl, configPath, edit.newText);
    renamed = true;
    // repairFile's verify: the bytes on disk must be exactly what was written,
    // parse, and carry the migrated value at the migrated path.
    const after = await fsImpl.readFile(configPath);
    if (after !== edit.newText) throw new Error("re-read bytes differ from what was written");
    JSON.parse(after);
    if (!verifyEdit(after, ["userGate", "deny"], PRE_REDESIGN_DENY_RULES)) {
      throw new Error("userGate.deny does not read back as the migrated list");
    }
  } catch (e) {
    if (!renamed) {
      logger.warn(
        `[user-gate] could not migrate ${configPath} (${formatError(e)}); the file is untouched and this run uses the built-in posture: ` +
          `the dangerous six prompt instead of hard-blocking. Add them to userGate.deny yourself to keep the old veto.`,
      );
    } else {
      // The rename landed but the read-back is in doubt: put the original
      // bytes back the same atomic way before declaring anything.
      try {
        await writeMigrationFile(fsImpl, configPath, text);
        logger.warn(
          `[user-gate] migration of ${configPath} was REJECTED (${formatError(e)}); the original bytes are restored and this run uses the built-in posture: ` +
            `the dangerous six prompt instead of hard-blocking. Add them to userGate.deny yourself to keep the old veto.`,
        );
      } catch (e2) {
        logger.error(
          `[user-gate] migration of ${configPath} was rejected (${formatError(e)}) AND the rollback FAILED (${formatError(e2)}); ` +
            `inspect the file by hand -- it may hold the migrated or a partial write.`,
        );
      }
    }
    return parsed;
  }

  logger.warn(
    `[user-gate] migrated ${configPath}: userGate carried no deny list, so the pre-redesign schema default applied and the dangerous six ` +
      `(rm, curl, wget, nc, sudo, dd) hard-blocked. They are now written into userGate.deny to keep this config's behavior. For the new ` +
      `built-in posture (the six prompt instead of blocking), set userGate.deny to [].`,
  );
  return { ...(parsed as Record<string, unknown>), [slot.key]: { ...slot.value, deny: [...PRE_REDESIGN_DENY_RULES] } };
}