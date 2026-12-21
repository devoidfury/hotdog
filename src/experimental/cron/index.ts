/**
 * cron: scheduled prompts that fire as worker sessions.
 *
 * The fire path is the whole design: a due task's prompt spawns a subagent
 * worker in a NEW session under the resolved profile (the task-manager seam),
 * and the worker's durable log is the only record of the run -- nothing is
 * delivered back to any session. Everything else -- the store, the claims,
 * the debt ledger -- exists to decide WHEN that spawn happens: at-most-one
 * concurrent delivery, at-least-once retry on crash, and missed slots paid
 * late exactly once.
 */

import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { getExtensionConfig, type CoreContext, type ExtensionInstance } from "@core/extensions/types.ts";
import type { ServiceRegistry } from "@core/extensions/service-registry.ts";
import type { TaskManager } from "@core/session/task-manager.ts";
import { TASK_MANAGER_SERVICE } from "@extensions/subagents/index.ts";
import type { Agent } from "@core/agent.ts";
import type { CliArgv } from "@core/config/index.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { CronStore } from "./store.ts";
import { CronService } from "./scheduler.ts";
import { CronTool } from "./tool.ts";
import { formatSlot } from "./cron.ts";
import { runCronSlash, runCronVerbs } from "./surfaces.ts";
import { CRON_DEFAULT_PROFILE, ensureCronDefaultProfile } from "./profiles.ts";
import { CRON_SERVICE, type CronPanelService } from "@extensions/websocket/cron.ts";

interface CronExtensionConfig {
  catchupHours: number;
}

/** Live kill switch: read every tick, not once at load. */
function envDisabled(): boolean {
  const v = process.env.HOTDOG_CRON_DISABLE;
  if (v === undefined) return false;
  const s = v.trim().toLowerCase();
  return !(s === "false" || s === "off" || s === "0" || s === "");
}

/** The panel-facing adapter over the service: the websocket seam
 *  (CronPanelService) is phrased in UI vocabulary, so the wire shaping
 *  (host-local preformatted stamps) happens HERE, provider-side, and the
 *  websocket handler names nothing upstream. */
export function cronPanelService(service: CronService): CronPanelService {
  return {
    reload: () => service.reload(),
    rows: () =>
      service.list().map((t) => ({
        id: t.id,
        expr: t.expr,
        prompt: t.prompt,
        ...(t.profile !== undefined ? { profile: t.profile } : {}),
        recurring: t.recurring,
        nextFire: formatSlot(service.nextFire(t)),
        lastDispatch: t.lastDispatch === null ? "never" : formatSlot(t.lastDispatch),
        lastRun:
          t.lastRun === undefined || t.lastRun === null
            ? null
            : { at: formatSlot(t.lastRun.atMs), atMs: t.lastRun.atMs, ok: t.lastRun.ok, ...(t.lastRun.error !== undefined ? { error: t.lastRun.error } : {}) },
      })),
    remove: (id) => service.remove(id),
    add: async (input) => {
      // The panel is a human surface: its prompt is human-authored. The
      // "fires once" pick rides as optional recurring; absent = recurring.
      await service.add({ ...input, recurring: input.recurring !== false, origin: "user" });
    },
  };
}

export function create(core: CoreContext, opts: { tickMs?: number } = {}): ExtensionInstance {
  const cfg = getExtensionConfig<CronExtensionConfig>(core, "cron");
  // The config system supplies the schema default (getDefaultConfig derives
  // from configSchema), so the value is trusted as-is: no backup default and
  // no runtime schema read (docs/agents/extensions.md, "No Backup Defaults").
  const catchupHours = cfg.catchupHours;
  const catchupMs = catchupHours * 3_600_000;

  const store = new CronStore();

  const notice = (message: string): void => {
    logger.warn(`[cron] ${message}`);
  };

  // The subagent seam: the live TaskManager, resolved at fire time (extensions
  // load before any session builds the manager, so no eager reference).
  const taskManager = (): TaskManager | null =>
    core.services.has(TASK_MANAGER_SERVICE) ? (core.services.get(TASK_MANAGER_SERVICE) as TaskManager) : null;

  // The cron-default fallback profile is a copy of the task-default skeleton;
  // seed it into the resolved profiles dir so the spawn's profile layer can
  // resolve it (a config that never declared one still fires). core.resolved
  // is the only carrier of profilesPath: the compute-only schema key never
  // lands in core.config (schema-loader skips compute-only keys).
  void ensureCronDefaultProfile(core.resolved?.profilesPath);

  const service = new CronService({
    store,
    catchupMs,
    isDisabled: envDisabled,
    notice,
    ...(opts.tickMs !== undefined ? { tickMs: opts.tickMs } : {}),
    fire: async (task, slot) => {
      // Fire = spawn a worker session under the resolved profile. The prompt
      // rides the task's CREATOR origin (a model-scheduled task's prompt is
      // model-authored text and must not read as human-typed; a human-created
      // task's prompt is not tagged untrusted); absent origin reads "model".
      const tm = taskManager();
      if (!tm) throw new Error(`No task manager: '${task.id}' cannot spawn a worker.`);
      const profile = task.profile ?? CRON_DEFAULT_PROFILE;
      const pm = tm.profileManager;
      if (!pm) throw new Error(`No profile layer: '${task.id}' cannot resolve profile '${profile}'.`);
      if (!pm.getProfile(profile)) {
        if (profile !== CRON_DEFAULT_PROFILE) {
          throw new Error(`Task '${task.id}': profile '${profile}' does not resolve.`);
        }
        // The fallback may not be seeded yet (first boot before the seed
        // landed): seed it, THEN reload, or the reload can read the dir before
        // the write lands and the first fire calls a seeded profile missing.
        await ensureCronDefaultProfile(pm.profilesPath);
        await pm.reload();
        if (!pm.getProfile(profile)) {
          throw new Error(`Task '${task.id}': profile '${profile}' does not resolve.`);
        }
      }
      // Posture: a cron fire spawns a WORKER, and a manager profile would
      // graft manager gating (and the managerOnly tools) onto it. The
      // subagents path only ADVISES on posture (the delegation chunk lists
      // visible-worker profiles; planForSpawn checks none), and a task's
      // profile arrives via the tool, the CLI, the panel or a hand-edited
      // store, so cron enforces the posture itself at the one choke point
      // every spawn passes: refuse a manager profile here. The throw parks
      // the task (a deterministic refusal is not retried at 1 Hz).
      if (pm.getProfile(profile)?.manager) {
        throw new Error(
          `Task '${task.id}': profile '${profile}' is a manager profile; ` +
            `cron fires spawn workers, so it is refused.`,
        );
      }
      // One clock for the whole fire: a scheduled tick carries its slot, a
      // manual `cron run` carries null and fires now. slotMs and stamp must
      // agree (the stamp is slotMs preformatted), so both derive from this.
      const slotMs = slot ?? Date.now();
      const handle = await tm.spawnTask(`cron-${task.id}-${slotMs}`, task.prompt, {
        profile,
        // Result routing is NOWHERE: the worker's durable log is the record.
        deliver: false,
        source: task.origin ?? "model",
        // The origin label rides the spawn: the session-log extension stamps
        // it as a durable session_marker row at session start. The stamp is
        // the panel's own format (formatSlot), carried so renderers never
        // re-derive it.
        spawnOrigin: {
          kind: "cron",
          task: task.id,
          slotMs,
          stamp: formatSlot(slotMs),
        },
      });
      // The completion seam the subagent path already has: the handle's done
      // promise settles terminal. The task records the outcome; nothing is
      // delivered back to any session.
      void handle.done
        .then((completion) =>
          service.recordLastRun(task.id, {
            atMs: Date.now(),
            ok: completion.status === "completed",
            ...(completion.status === "completed" ? {} : { error: completion.result }),
          }),
        )
        .catch((e: unknown) => logger.warn(`[cron] last-run record failed for '${task.id}': ${formatError(e)}`));
      return true;
    },
  });

  const tool = new CronTool({ service });
  let started = false;
  let starting = false;

  // The human-facing surfaces (CLI subcommand, /cron, the webui panel) resolve
  // the panel adapter through this registry name -- the workspaceStatus
  // handshake. One service, one store, no second copy of the verbs.
  const panel = cronPanelService(service);

  // Load the store eagerly so `hotdog info` reports real task counts before
  // the first session has started the tick.
  void service.reload().catch((e: unknown) => logger.warn(`[cron] preload failed: ${formatError(e)}`));

  return {
    hooks: {
      [HOOKS.SERVICES_REGISTER]: (registry: ServiceRegistry) => {
        registry.register(CRON_SERVICE, panel);
      },

      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register(CronTool.TOOL_NAME, tool);
      },

      // The first SESSION_CREATE starts the tick; later ones are no-ops.
      // started is set only after start() succeeds: a failed first start
      // (corrupt tasks.json, transient fs error) resets `starting` so the
      // next session retries, instead of wedging the scheduler until restart.
      [HOOKS.SESSION_CREATE]: () => {
        if (started || starting) return;
        starting = true;
        void service
          .start()
          .then(() => {
            started = true;
            // A failing surface pass must not reset `starting`: the scheduler
            // is already running by this point.
            return service.surfaceMissedOneShots().catch((e: unknown) => {
              logger.warn(`[cron] missed-one-shot surface failed: ${formatError(e)}`);
            });
          })
          .catch((e: unknown) => {
            starting = false;
            logger.warn(`[cron] scheduler start failed: ${formatError(e)}`);
          });
      },

      [HOOKS.SHUTDOWN_CLEANUP]: async () => {
        service.stop();
      },

      // `hotdog cron list | delete <name> | add <name> <expr> [prompt...] [--once] [--worker-profile <name>]`.
      [HOOKS.CLI_SUBCOMMANDS_REGISTER]: async (registry: {
        register: (name: string, def: { description: string; handler: (cli: CliArgv) => Promise<number> }) => void;
      }) => {
        registry.register("cron", {
          description:
            "Scheduled tasks: 'cron list' | 'cron delete <name>' | 'cron add <name> <expr> <prompt...> [--once] [--worker-profile <name>]'",
          handler: async (cli: CliArgv) => {
            const argv = ((cli as { args?: unknown }).args as string[]) ?? [];
            // --worker-profile, not --profile: the core session-profile flag
            // owns --profile in parseArgs's flagMap. It is registered
            // trailing-only, so parseArgs lifts it ONLY as a trailing
            // `<flag> <value>` pair and a prompt may contain the token
            // elsewhere; the usage text must advertise the CLI's flag name.
            // --once is the same trailing discipline, boolean (no value).
            const workerProfile =
              typeof (cli as { workerProfile?: unknown }).workerProfile === "string"
                ? ((cli as { workerProfile: string }).workerProfile as string)
                : undefined;
            const once = (cli as { once?: unknown }).once === true;
            const outcome = await runCronVerbs(service, argv, {
              flagName: "--worker-profile",
              ...(workerProfile !== undefined ? { profile: workerProfile } : {}),
              ...(once ? { once: true } : {}),
            });
            for (const line of outcome.out) console.log(line);
            for (const line of outcome.err) console.error(line);
            return outcome.code;
          },
        });
      },

      [HOOKS.COMMANDS_REGISTER]: async ({ registry: cmdRegistry }: { registry: {
        register: (name: string, def: {
          description: string;
          matches: (cmd: string) => boolean;
          handler: (agent: Agent, value: string | null) => Promise<{ action: number; content?: string; error?: string }>;
        }) => void;
      } }) => {
        cmdRegistry.register("cron", {
          description: "Scheduled tasks: /cron (list) | /cron delete <name> | /cron add <name> <expr> <prompt>",
          matches: (cmd: string) => cmd === "cron" || cmd.startsWith("cron "),
          handler: async (_agent: Agent, value: string | null) => {
            const argText = (value ?? "").slice("cron".length);
            const r = await runCronSlash(service, argText);
            if (r.code !== 0) return { action: ACTIONS.ERROR, error: r.err.join("\n") };
            return { action: ACTIONS.DISPLAY, content: r.out.join("\n") };
          },
        });
      },
    },

    infoPanel: () => ({
      name: "cron",
      sections: [
        {
          fields: [
            // A pending signal, not 0: the eager preload is fire-and-forget,
            // so a cold `hotdog info` must not report a count it has not read.
            { key: "tasks", value: service.isLoaded() ? service.list().length : "loading" },
            { key: "store", value: store.root },
            { key: "catchupHours", value: catchupHours },
            { key: "disabled", value: envDisabled() },
          ],
        },
      ],
    }),
  };
}
