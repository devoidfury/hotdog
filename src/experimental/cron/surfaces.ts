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

/** One rendered task row: name, schedule, kind, next/last fire, profile,
 *  last-run status, prompt. */
export function renderTask(service: CronService, t: CronTask): string {
  const next = formatSlot(service.nextFire(t));
  const last = t.lastDispatch === null ? "never" : formatSlot(t.lastDispatch);
  const kind = t.recurring ? "recurring" : "one-shot";
  const profile = t.profile ?? CRON_DEFAULT_PROFILE;
  const run =
    t.lastRun === undefined || t.lastRun === null
      ? "last-run never"
      : t.lastRun.ok
        ? `last-run ok ${formatSlot(t.lastRun.atMs)}`
        : `last-run FAIL ${formatSlot(t.lastRun.atMs)} ${t.lastRun.error ?? ""}`.trimEnd();
  return `'${t.id}' ${t.expr} ${kind} next=${next} last=${last} ${run} profile=${profile} prompt=${t.prompt}`;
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
 * lifts its own pair here.
 */
export async function runCronVerbs(
  service: CronService,
  args: string[],
  base: { profile?: string; flagName?: string } = {},
): Promise<CronVerbOutcome> {
  const flag = base.flagName ?? "--profile";
  const [verb, ...rest] = args;
  switch (verb) {
    case undefined:
    case "list":
      await service.reload();
      return ok(renderList(service, service.list()));
    case "delete": {
      const name = rest[0] ?? "";
      if (!name) return bad("usage: hotdog cron delete <name>");
      const removed = await service.remove(name);
      return removed ? ok(`Deleted '${name}'.`) : bad(`No task named '${name}'.`);
    }
    case "add": {
      // Only a TRAILING `--profile <name>` pair is a flag: a prompt may
      // legitimately contain the token ("document the --profile flag in
      // README"), and lifting the first occurrence anywhere would eat it. The
      // cost is the documented ambiguity of a prompt that ENDS in the pair.
      const positional = [...rest];
      let profile = base.profile;
      let profileFlag = false;
      if (positional[positional.length - 1] === "--profile") {
        positional.pop();
        profileFlag = true;
      } else if (positional[positional.length - 2] === "--profile") {
        profile = positional.pop();
        positional.pop();
        profileFlag = true;
      }
      const [name, expr, ...promptParts] = positional;
      const prompt = promptParts.join(" ").trim();
      const usage = `usage: hotdog cron add <name> <expr> <prompt> [${flag} <name>]`;
      if (!name || !expr) return bad(usage);
      if (!prompt) return bad(usage);
      if (!parseCron(expr)) return bad(`'${expr}' is not a valid 5-field cron expression or @shortcut`);
      if (profileFlag && !profile) return bad(`${flag} needs a name.`);
      try {
        // A human surface created this task: its prompt is human-authored,
        // so the spawn rides source "user" (see the fire path in index.ts).
        const task = await service.add({
          expr,
          prompt,
          recurring: true,
          name,
          origin: "user",
          ...(profile !== undefined ? { profile } : {}),
        });
        return ok(
          `Scheduled '${task.id}' (recurring) at ${expr}; next fire ${formatSlot(service.nextFire(task))}.`,
        );
      } catch (e: unknown) {
        return bad(formatError(e));
      }
    }
    default:
      return bad(`Unknown cron verb '${verb}'. Use: list | delete <name> | add <name> <expr> <prompt>`);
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
  if (verb !== "add" || rest.length < 2) return runCronVerbs(service, [verb, ...rest]);
  const shortcut = (rest[1] ?? "").startsWith("@");
  // rest.length >= 2 is checked above, so both are present.
  const expr = shortcut ? rest[1]! : rest.slice(1, 6).join(" ");
  return runCronVerbs(service, ["add", rest[0]!, expr, ...rest.slice(shortcut ? 2 : 6)]);
}
