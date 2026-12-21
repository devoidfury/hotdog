/**
 * The human-facing verbs over ONE CronService: the `hotdog cron` subcommand,
 * the /cron slash command and the webui panel all land here, so there is
 * exactly one parse, one render and one set of store calls behind all three
 * (the cron tool keeps its own richer per-verb output but shares the renderer).
 */

import { formatSlot, parseCron } from "./cron.ts";
import { CRON_DEFAULT_PROFILE } from "./profiles.ts";
import type { CronService } from "./scheduler.ts";
import type { CronTask } from "./store.ts";
import { formatError } from "@core/error.ts";
import { spoofSafe } from "@utils/spoof.ts";

/** Neutralize controls first, then fold the remaining line breaks. */
export const oneLine = (value: string): string =>
  spoofSafe(value).replace(/\s*[\n\u2028\u2029]+\s*/g, " ");

/** One rendered task row: name, schedule, kind, next/last fire, profile,
 *  last-run status, prompt. */
export function renderTask(service: CronService, t: CronTask): string {
  const next = formatSlot(service.nextFire(t));
  const last = t.lastDispatch === null ? "never" : formatSlot(t.lastDispatch);
  const kind = t.recurring ? "recurring" : "one-shot";
  const id = oneLine(t.id);
  const expr = oneLine(t.expr);
  const profile = oneLine(t.profile ?? CRON_DEFAULT_PROFILE);
  const error = t.lastRun?.error === undefined ? "" : oneLine(t.lastRun.error);
  const run =
    t.lastRun === undefined || t.lastRun === null
      ? "last-run never"
      : t.lastRun.ok
        ? `last-run ok ${formatSlot(t.lastRun.atMs)}`
        : `last-run FAIL ${formatSlot(t.lastRun.atMs)} ${error}`.trimEnd();
  const prompt = oneLine(t.prompt);
  return `'${id}' ${expr} ${kind} next=${next} last=${last} ${run} profile=${profile} prompt=${prompt}`;
}

export function renderList(service: CronService, tasks: CronTask[]): string {
  if (tasks.length === 0) return "No scheduled tasks.";
  return tasks.map((t) => renderTask(service, t)).join("\n");
}

export interface CronVerbOutcome {
  out: string[];
  err: string[];
  code: number;
}

const ok = (...out: string[]): CronVerbOutcome => ({ out, err: [], code: 0 });
const bad = (...err: string[]): CronVerbOutcome => ({ out: [], err, code: 1 });

/**
 * `list` | `delete <name>` | `add <name> <expr> [prompt...] [FLAG <name>]`.
 *
 * The prompt is everything after the expression, joined; a TRAILING
 * `<flag> <name>` pair (if present) names the worker profile the fire spawns
 * under, absent = the cron default. The flag is `--profile` on the /cron
 * slash surface and `--worker-profile` on the CLI (where `--profile` is the
 * core session flag); `base.flagName` says which the usage text should
 * advertise. The CLI's trailing pair is lifted by parseArgs itself (the flag
 * is registered trailing-only), so it never reaches `args`; the slash surface
 * lifts its own pair here. `base.once` is the `--once` boolean: the CLI's is
 * trailing-only and lifted by parseArgs, the slash surface lifts its own
 * trailing token; true makes the add a one-shot. `base.profileLifted` tells
 * the shared parser that the slash pre-pass already consumed valid profile
 * pairs, so any remaining `--profile` token is prompt text.
 */
export async function runCronVerbs(
  service: CronService,
  args: string[],
  base: { profile?: string; flagName?: string; once?: boolean; profileLifted?: boolean } = {},
): Promise<CronVerbOutcome> {
  const flag = base.flagName ?? "--profile";
  const [verb, ...rest] = args;
  const addOnlyFlagUsed =
    base.once === true ||
    base.profile !== undefined ||
    rest.some((arg) => arg === "--once" || arg === flag || arg === "--profile" || arg === "--worker-profile");
  if ((verb === undefined || verb === "list" || verb === "delete") && addOnlyFlagUsed) {
    const usage = verb === "delete" ? "usage: hotdog cron delete <name>" : "usage: hotdog cron list";
    return bad(`add-only flags (--once, --profile, --worker-profile) require the add verb; ${usage}`);
  }
  switch (verb) {
    case undefined:
    case "list":
      await service.reload();
      return ok(renderList(service, service.list()));
    case "delete": {
      const name = rest[0] ?? "";
      if (!name) return bad("usage: hotdog cron delete <name>");
      const removed = await service.remove(name);
      return removed
        ? ok(`Deleted '${oneLine(name)}'.`)
        : bad(`No task named '${oneLine(name)}'.`);
    }
    case "add": {
      // Only a TRAILING `--profile <name>` pair is a flag: a prompt may
      // legitimately contain the token ("document the --profile flag in
      // README"), and lifting the first occurrence anywhere would eat it. The
      // cost is the documented ambiguity of a prompt that ENDS in the pair.
      const positional = [...rest];
      let profile = base.profile;
      let profileFlag = false;
      if (!base.profileLifted) {
        if (positional[positional.length - 1] === "--profile") {
          positional.pop();
          profileFlag = true;
        } else if (positional[positional.length - 2] === "--profile") {
          profile = positional.pop();
          positional.pop();
          profileFlag = true;
        }
      }
      const [name, expr, ...promptParts] = positional;
      const prompt = promptParts.join(" ").trim();
      const usage = `usage: hotdog cron add <name> <expr> <prompt> [--once] [${flag} <name>]`;
      if (!name || !expr) return bad(usage);
      if (!prompt) return bad(usage);
      if (!parseCron(expr)) return bad(`'${oneLine(expr)}' is not a valid 5-field cron expression or @shortcut`);
      if (profileFlag && !profile) return bad(`${flag} needs a name.`);
      try {
        // A human surface created this task: its prompt is human-authored,
        // so the spawn rides source "user" (see the fire path in index.ts).
        // --once (CLI) is the only one-shot route here: absent = recurring.
        const recurring = base.once !== true;
        const task = await service.add({
          expr,
          prompt,
          recurring,
          name,
          origin: "user",
          ...(profile !== undefined ? { profile } : {}),
        });
        return ok(
          `Scheduled '${task.id}' (${recurring ? "recurring" : "one-shot"}) at ${oneLine(expr)}; next fire ${formatSlot(service.nextFire(task))}.`,
        );
      } catch (e: unknown) {
        return bad(oneLine(formatError(e)));
      }
    }
    default:
      return bad(
        `Unknown cron verb '${oneLine(verb)}'. Use: list | delete <name> | add <name> <expr> <prompt>`,
      );
  }
}

/** The /cron slash surface: the same verbs, argument text instead of argv.
 *  `add` is the one verb whose expression is not one token, so the text is
 *  re-split here: a 5-field expression takes fields 2..6, an @shortcut takes
 *  field 2, and everything after is the prompt. */
export async function runCronSlash(service: CronService, argText: string): Promise<CronVerbOutcome> {
  const text = argText.trim();
  if (text === "") return runCronVerbs(service, ["list"]);
  const sp = text.indexOf(" ");
  const verb = sp === -1 ? text : text.slice(0, sp);
  const rest = sp === -1 ? [] : text.slice(sp + 1).trim().split(/\s+/).filter((s) => s !== "");
  // Trailing-region lift mirroring the CLI pre-pass (src/core/cli.ts): pop
  // trailing --once booleans, then a trailing --profile <name> pair, repeated
  // until stable, so either order works and a doubled --once leaves no residue
  // in the prompt. Everything before the region is positional: a prompt may
  // hold --once anywhere but the tail.
  let once = false;
  let profile: string | undefined;
  let sawProfilePair = false;
  let tail = rest.length;
  for (;;) {
    while (tail > 0 && rest[tail - 1] === "--once") {
      tail--;
      once = true;
    }
    if (tail >= 2 && rest[tail - 2] === "--profile") {
      // The scan starts at the rightmost pair; earlier pairs must not replace it.
      if (!sawProfilePair) profile = rest[tail - 1];
      sawProfilePair = true;
      tail -= 2;
      continue;
    }
    break;
  }
  const args = rest.slice(0, tail);
  if (verb !== "add" || args.length < 2) {
    return runCronVerbs(service, [verb, ...args], { once, profile, profileLifted: sawProfilePair });
  }
  const shortcut = (args[1] ?? "").startsWith("@");
  // args.length >= 2 is checked above, so both are present.
  const expr = shortcut ? args[1]! : args.slice(1, 6).join(" ");
  return runCronVerbs(service, ["add", args[0]!, expr, ...args.slice(shortcut ? 2 : 6)], {
    once,
    profile,
    profileLifted: sawProfilePair,
  });
}
