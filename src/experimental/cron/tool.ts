/**
 * The cron tool: one tool, six verbs, discriminated by `action`
 * (mimo-code's cron tool shape). schedule / list / get / delete / rename / run.
 *
 * `run` is the debugging verb: it spawns the task's worker right now without
 * touching the schedule or the debt ledger, so a schedule can be proven before
 * anyone trusts it to fire on its own.
 */

import { toolDef, param, ToolResult, parseToolInput } from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/types.ts";
import { formatError } from "@core/error.ts";
import { formatSlot, parseCron } from "./cron.ts";
import { oneLine, renderList, renderTask } from "./surfaces.ts";
import type { CronService } from "./scheduler.ts";

export const CRON_ACTIONS = ["schedule", "list", "get", "delete", "rename", "run"] as const;
export type CronAction = (typeof CRON_ACTIONS)[number];

export interface CronToolDeps {
  service: CronService;
}

export class CronTool {
  static readonly TOOL_NAME = "cron";
  // managerOnly: a worker session has no schedule of its own to bind a task
  // to (its session id never resumes), so the verb is manager-surface only.
  metadata: ToolMetadata = { sideEffects: true, difficulty: 1, managerOnly: true, tags: ["system", "manager"] };
  #service: CronService;

  constructor(deps: CronToolDeps) {
    this.#service = deps.service;
  }

  toToolDef() {
    return toolDef(
      CronTool.TOOL_NAME,
      "Schedule prompts to run later, or manage existing schedules. Actions: schedule (create), " +
        "list, get, delete, rename, run (fire now without waiting). `schedule` takes a 5-field cron " +
        "expression (minute hour dom month dow, local time) or @hourly/@daily/@weekly/@monthly/@yearly; " +
        "recurring false makes it a one-shot: it fires once, keeps its row (and its lastRun) until its " +
        "slot leaves the catchup window, then is removed. Missed runs pay late once, " +
        "within the catchup window.",
      {
        properties: {
          action: param("string", "What to do.", { enum: [...CRON_ACTIONS] }),
          name: param(
            "string",
            "Task name. Required for get/delete/rename/run; optional for schedule " +
              "(auto-generated when absent).",
          ),
          schedule: param("string", "Cron expression or @shortcut. Required for schedule."),
          prompt: param(
            "string",
            "Prompt the spawned worker runs when the task fires. Required for schedule.",
          ),
          profile: param(
            "string",
            "Optional worker profile name for the fire. Absent = the cron default (copied from the resolved task-default profile).",
          ),
          recurring: param(
            "boolean",
            "True (default) repeats on the schedule; false fires once and is removed.",
          ),
          newName: param("string", "New task name. Required for rename."),
        },
        required: ["action"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx?: ToolContext): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) return ToolResult.err("Error parsing cron arguments");

    const action = args.action;
    if (typeof action !== "string" || !CRON_ACTIONS.includes(action as CronAction)) {
      return ToolResult.err(`'action' must be one of: ${CRON_ACTIONS.join(", ")}`);
    }

    switch (action as CronAction) {
      case "schedule":
        return this.#schedule(args, ctx);
      case "list":
        await this.#service.reload();
        return ToolResult.ok(renderList(this.#service, this.#service.list()));
      case "get":
        return this.#get(args);
      case "delete":
        return this.#delete(args);
      case "rename":
        return this.#rename(args);
      case "run":
        return this.#run(args);
    }
  }

  #schedule(args: Record<string, unknown>, _ctx?: ToolContext): Promise<ToolResult> {
    const expr = typeof args.schedule === "string" ? args.schedule.trim() : "";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!expr) return Promise.resolve(ToolResult.err("'schedule' is required for action=schedule"));
    if (!parseCron(expr)) {
      return Promise.resolve(ToolResult.err(`'${oneLine(expr)}' is not a valid 5-field cron expression or @shortcut`));
    }
    if (!prompt) return Promise.resolve(ToolResult.err("'prompt' is required for action=schedule"));
    const profile = typeof args.profile === "string" && args.profile.trim() !== "" ? args.profile.trim() : undefined;
    const recurring = args.recurring !== false;
    const name = typeof args.name === "string" ? args.name : undefined;
    return this.#service
      .add({
        expr,
        prompt,
        recurring,
        // The tool's caller is the model: the prompt is model-authored text,
        // so the spawn rides source "model" (see the fire path in index.ts).
        origin: "model",
        ...(name !== undefined ? { name } : {}),
        ...(profile !== undefined ? { profile } : {}),
      })
      .then((t) =>
        ToolResult.ok(
          `Scheduled '${t.id}' (${recurring ? "recurring" : "one-shot"}) at ${oneLine(expr)}; ` +
            `next fire ${formatSlot(this.#service.nextFire(t))}.`,
        ),
      )
      .catch((e: unknown) => ToolResult.err(oneLine(formatError(e))));
  }

  async #get(args: Record<string, unknown>): Promise<ToolResult> {
    const id = typeof args.name === "string" ? args.name : "";
    if (!id) return ToolResult.err("'name' is required for action=get");
    await this.#service.reload();
    const task = this.#service.get(id);
    if (!task) return ToolResult.err(`No task named '${id}'.`);
    return ToolResult.ok(renderTask(this.#service, task));
  }

  async #delete(args: Record<string, unknown>): Promise<ToolResult> {
    const id = typeof args.name === "string" ? args.name : "";
    if (!id) return ToolResult.err("'name' is required for action=delete");
    const removed = await this.#service.remove(id);
    return removed ? ToolResult.ok(`Deleted '${id}'.`) : ToolResult.err(`No task named '${id}'.`);
  }

  async #rename(args: Record<string, unknown>): Promise<ToolResult> {
    const id = typeof args.name === "string" ? args.name : "";
    const newName = typeof args.newName === "string" ? args.newName : "";
    if (!id) return ToolResult.err("'name' is required for action=rename");
    if (!newName) return ToolResult.err("'newName' is required for action=rename");
    try {
      const task = await this.#service.rename(id, newName);
      if (!task) return ToolResult.err(`No task named '${id}'.`);
      return ToolResult.ok(`Renamed '${id}' to '${task.id}'.`);
    } catch (e: unknown) {
      return ToolResult.err(formatError(e));
    }
  }

  async #run(args: Record<string, unknown>): Promise<ToolResult> {
    const id = typeof args.name === "string" ? args.name : "";
    if (!id) return ToolResult.err("'name' is required for action=run");
    await this.#service.reload();
    const result = await this.#service.run(id);
    return result.ok ? ToolResult.ok(result.message) : ToolResult.err(result.message);
  }
}
