import { describe, it, expect } from "bun:test";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOKS } from "@core/hooks.ts";
import { create } from "@experimental/cron/index.ts";
import { CRON_SERVICE } from "@extensions/websocket/cron.ts";
import { TASK_MANAGER_SERVICE } from "@extensions/subagents/index.ts";
import { CRON_DEFAULT_PROFILE, ensureCronDefaultProfile } from "@experimental/cron/profiles.ts";
import { formatSlot } from "@experimental/cron/cron.ts";
import { CronStore } from "@experimental/cron/store.ts";
import { ProfileManager } from "@core/config/profiles.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { registerExtensionMetadata } from "@core/extensions/extensions.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { parseArgs } from "@core/cli.ts";
import { TaskManager } from "@core/session/task-manager.ts";
import type { CronTask } from "@experimental/cron/store.ts";

/** Mirrors the two flags that collide on this path: the core session-profile
 *  flag (core.config.json profileName.cliFlag) and cron's own namespaced one
 *  (cron/extension.json cli:flags). */
const REGISTRY = new ConfigRegistry();
REGISTRY.registerCliFlags([
  { long: "--profile", type: "string", description: "Profile name" },
  // trailing, as the shipped manifest declares it: parseArgs consumes it only
  // as a last-pair flag, so a prompt may contain the token elsewhere. Both are
  // scoped to the cron subcommand, as the manifest's subcommands field says.
  { long: "--worker-profile", type: "string", description: "Worker profile a cron fire spawns under", trailing: true, subcommands: ["cron"] },
  { long: "--once", type: "boolean", description: "Schedule a one-shot", trailing: true, subcommands: ["cron"] },
]);

/** One spawn the fake TaskManager received. */
interface Spawn {
  taskId: string;
  prompt: string;
  profile: string | undefined;
  deliver: boolean | undefined;
  source: string | undefined;
  spawnOrigin: { kind: string; task: string; slotMs: number; stamp: string } | undefined;
}

/** Minimal core: the extension reads one config key, registers one tool and
 *  publishes its service under CRON_SERVICE (the webui panel's lookup). The
 *  optional taskManager rides the same services registry the real subagent
 *  extension publishes under, so the fire path resolves it at fire time. */
function makeCore(catchupHours: number, profilesPath?: string) {
  const tools = new Map<string, unknown>();
  const services = new Map<string, unknown[]>();
  const spawns: Spawn[] = [];
  const known = new Map<string, { name: string }>([[CRON_DEFAULT_PROFILE, { name: CRON_DEFAULT_PROFILE }]]);
  const tm = {
    profileManager: {
      profilesPath: profilesPath ?? "",
      getProfile: (name: string) => known.get(name) ?? null,
      reload: async () => {},
    },
    spawnTask: async (taskId: string, prompt: string, opts: Record<string, unknown>) => {
      spawns.push({
        taskId,
        prompt,
        profile: opts.profile as string | undefined,
        deliver: opts.deliver as boolean | undefined,
        source: opts.source as string | undefined,
        spawnOrigin: opts.spawnOrigin as Spawn["spawnOrigin"],
      });
      return { done: Promise.resolve({ status: "completed", result: "worker done" }) };
    },
  };
  services.set(TASK_MANAGER_SERVICE, [tm]);
  return {
    core: {
      // profilesPath rides core.resolved, never core.config: the schema key is
      // compute-only, so getDefaultConfig() has no such field.
      config: { cron: { catchupHours } },
      ...(profilesPath ? { resolved: { profilesPath } } : {}),
      services: {
        register: (name: string, impl: unknown) => services.set(name, [impl]),
        get: (name: string) => services.get(name)?.[0],
        has: (name: string) => services.has(name),
      },
    } as never,
    tools,
    services,
    spawns,
    tm,
    known,
  };
}

/** Run fn with a temp HOTDOG_DATA_DIR: create() eagerly preloads the store,
 *  so even tests that never fire must not read the real user data dir. */
async function hermetic<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "hotdog-cron-ext-"));
  const prev = process.env.HOTDOG_DATA_DIR;
  process.env.HOTDOG_DATA_DIR = root;
  try {
    return await fn(root);
  } finally {
    if (prev === undefined) delete process.env.HOTDOG_DATA_DIR;
    else process.env.HOTDOG_DATA_DIR = prev;
    await rm(root, { recursive: true, force: true });
  }
}

describe("cron extension entry", () => {
  it("registers the cron tool and exposes an info panel", async () => {
    await hermetic(async () => {
      const { core, tools } = makeCore(24);
      const ext = create(core);
      const register = (ext.hooks as Record<string, (r: unknown) => void>)[HOOKS.TOOLS_REGISTER]!;
      register({ register: (name: string, tool: unknown) => tools.set(name, tool) });
      expect([...tools.keys()]).toEqual(["cron"]);
      expect(ext.infoPanel!().sections[0]!.fields.map((f) => f.key)).toEqual([
        "tasks",
        "store",
        "catchupHours",
        "disabled",
      ]);
    });
  });

  it("registers the cron CLI subcommand and the /cron slash command", async () => {
    await hermetic(async () => {
      const { core } = makeCore(24);
      const ext = create(core);
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      const cli: string[] = [];
      await hooks[HOOKS.CLI_SUBCOMMANDS_REGISTER]!({
        register: (name: string) => cli.push(name),
      } as never);
      expect(cli).toEqual(["cron"]);

      const cmds = new Map<string, { matches: (c: string) => boolean }>();
      await hooks[HOOKS.COMMANDS_REGISTER]!({
        registry: { register: (name: string, def: never) => cmds.set(name, def) },
      } as never);
      expect([...cmds.keys()]).toEqual(["cron"]);
      const def = cmds.get("cron")!;
      expect(def.matches("cron")).toBe(true);
      expect(def.matches("cron list")).toBe(true);
      expect(def.matches("cronjob")).toBe(false);
    });
  });

  it("publishes the panel service the webui handler reads, under CRON_SERVICE, with wire-shaped rows", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "w",
          expr: "0 9 * * *",
          prompt: "wire",
          profile: "fixer",
          recurring: true,
          createdAt: 0,
          lastDispatch: new Date(2026, 11, 20, 14, 0).getTime(),
          lastRun: { atMs: new Date(2026, 11, 20, 14, 0).getTime(), ok: false, error: "boom" },
        },
      ]);
      const { core, services } = makeCore(24);
      const ext = create(core);
      const register = (ext.hooks as Record<string, (r: unknown) => void>)[HOOKS.SERVICES_REGISTER]!;
      register({
        register: (name: string, impl: unknown) => services.set(name, [impl]),
      } as never);
      expect([...services.keys()]).toEqual([TASK_MANAGER_SERVICE, CRON_SERVICE]);
      // The registered impl is the panel adapter, not the bare service:
      // rows() are wire-shaped -- host-local PREformatted stamps, not raw ms.
      const panel = services.get(CRON_SERVICE)![0] as {
        rows(): Array<Record<string, unknown>>;
        reload(): Promise<void>;
      };
      // The eager preload is fire-and-forget; settle it before reading rows.
      await panel.reload();
      const [row] = panel.rows();
      expect(row!.id).toBe("w");
      expect(row!.profile).toBe("fixer");
      expect(typeof row!.nextFire).toBe("string");
      expect(row!.lastDispatch).toBe("2026-12-20 14:00");
      const lr = row!.lastRun as { at: string; atMs: number; ok: boolean; error?: string };
      expect(lr.at).toBe("2026-12-20 14:00");
      expect(typeof lr.atMs).toBe("number");
      expect(lr.ok).toBe(false);
      expect(lr.error).toBe("boom");
    });
  });

  it("reads the kill switch from the environment, not from load time", async () => {
    await hermetic(async () => {
      const { core } = makeCore(24);
      const ext = create(core);
      const panel = () =>
        ext.infoPanel!().sections[0]!.fields.find((f) => f.key === "disabled")!.value;
      expect(panel()).toBe(false);
      process.env.HOTDOG_CRON_DISABLE = "1";
      try {
        expect(panel()).toBe(true);
      } finally {
        delete process.env.HOTDOG_CRON_DISABLE;
      }
      expect(panel()).toBe(false);
    });
  });

  it("treats false/off/0/empty as enabled and anything else as disabled", async () => {
    await hermetic(async () => {
      const { core } = makeCore(24);
      const ext = create(core);
      const panel = () =>
        ext.infoPanel!().sections[0]!.fields.find((f) => f.key === "disabled")!.value;
      for (const on of ["false", "off", "0", ""]) {
        process.env.HOTDOG_CRON_DISABLE = on;
        expect(panel()).toBe(false);
      }
      for (const off of ["1", "true", "yes", "on", "banana"]) {
        process.env.HOTDOG_CRON_DISABLE = off;
        expect(panel()).toBe(true);
      }
      delete process.env.HOTDOG_CRON_DISABLE;
    });
  });

  it("retries start on the next session after a failed first start", async () => {
    await hermetic(async (root) => {
      // A corrupt store makes the first start() reject; the scheduler must not
      // stay wedged once the file is fixed.
      const store = new CronStore();
      await mkdir(store.root, { recursive: true });
      await writeFile(store.tasksPath, "{not json");
      const { core, spawns, tm } = makeCore(24, join(root, "profiles"));
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      // Let the failed start land, then repair the store.
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
      // save() propagates a corrupt file instead of overwriting it: clear it first.
      await rm(store.tasksPath, { force: true });
      await store.save([
        {
          id: "t",
          expr: "* * * * *",
          prompt: "retried fire",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200 && spawns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(spawns.map((s) => s.prompt)).toEqual(["retried fire"]);
      expect(tm).toBeTruthy();
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("seeds the cron-default fallback profile into the RESOLVED profiles dir", async () => {
    await hermetic(async (root) => {
      const profiles = join(root, "profiles");
      const { core } = makeCore(24, profiles);
      create(core);
      for (let i = 0; i < 200; i++) {
        try {
          const body = await readFile(join(profiles, `${CRON_DEFAULT_PROFILE}.profile.md`), "utf-8");
          expect(body).toContain(`name: ${CRON_DEFAULT_PROFILE}`);
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      throw new Error("cron-default profile never seeded");
    });
  });

  it("the first fire copies a customized task-default profile, then resolves it", async () => {
    await hermetic(async (root) => {
      const store = new CronStore();
      await store.save([
        { id: "t", expr: "* * * * *", prompt: "first boot", recurring: true, createdAt: 0, lastDispatch: null },
      ]);
      const profiles = join(root, "profiles");
      await mkdir(profiles, { recursive: true });
      await writeFile(
        join(profiles, "task-default.profile.md"),
        `---
name: task-default
description: Custom user task default
model: user-model
reasoning-effort: high
aspects: [custom-aspect]
blacklist-tools:
  - bash
custom-field: keep-me
visible-worker: true
---
Custom worker body.`,
      );
      // A REAL ProfileManager over a dir with no cron-default file: the seed
      // and the reload it precedes are the race this pins, so neither seam is
      // mocked away (a no-op reload would pass with the write un-awaited).
      const pm = await ProfileManager.create(profiles);
      expect(pm.getProfile(CRON_DEFAULT_PROFILE)).toBeNull();
      const { core, spawns, tm } = makeCore(24, profiles);
      tm.profileManager = pm;
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200 && spawns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      // One fire, no spurious "does not resolve" first tick.
      expect(spawns.map((s) => [s.profile, s.prompt])).toEqual([[CRON_DEFAULT_PROFILE, "first boot"]]);
      const copied = pm.getProfile(CRON_DEFAULT_PROFILE);
      expect(copied).toMatchObject({
        name: CRON_DEFAULT_PROFILE,
        description: "Cron fire default worker profile (copy of task-default)",
        model: "user-model",
        reasoningEffort: "high",
        aspects: ["custom-aspect"],
        blacklistTools: ["bash"],
        customField: "keep-me",
        visibleWorker: true,
        body: "Custom worker body.",
      });
      expect(await readFile(join(profiles, `${CRON_DEFAULT_PROFILE}.profile.md`), "utf-8")).toContain(
        "custom-field: keep-me",
      );
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("does not overwrite an existing cron-default profile", async () => {
    await hermetic(async (root) => {
      const profiles = join(root, "profiles");
      await mkdir(profiles, { recursive: true });
      const existing = `---
name: cron-default
description: Keep this hand-authored profile
custom-field: original
---
Original body.`;
      await writeFile(join(profiles, `${CRON_DEFAULT_PROFILE}.profile.md`), existing);
      await writeFile(
        join(profiles, "task-default.profile.md"),
        `---
name: task-default
description: A different source
model: replacement-model
---
Replacement body.`,
      );

      await ensureCronDefaultProfile(profiles);

      expect(await readFile(join(profiles, `${CRON_DEFAULT_PROFILE}.profile.md`), "utf-8")).toBe(existing);
    });
  });

  it("CLI add persists without any session binding and honours --worker-profile", async () => {
    await hermetic(async () => {
      const { core } = makeCore(24);
      const ext = create(core);
      const defs = new Map<string, { handler: (cli: never) => Promise<number> }>();
      await (ext.hooks as Record<string, (r: unknown) => unknown>)[HOOKS.CLI_SUBCOMMANDS_REGISTER]!(
        { register: (name: string, def: never) => defs.set(name, def) } as never,
      );
      const handler = defs.get("cron")!.handler;
      // Through parseArgs, not a hand-built args array: the core session
      // --profile flag is in the same flagMap, and a direct handler call would
      // never see the hijack.
      const parse = (argv: string[]) => {
        const orig = process.argv;
        process.argv = ["bun", "hotdog", ...argv];
        try {
          return parseArgs(REGISTRY, ["cron"]);
        } finally {
          process.argv = orig;
        }
      };

      const plain = parse(["cron", "add", "cli-task", "* * * * *", "hello"]);
      expect(plain.subcommand).toBe("cron");
      expect(plain.args).toEqual(["add", "cli-task", "* * * * *", "hello"]);
      expect(await handler(plain as never)).toBe(0);

      const pro = parse(["cron", "add", "pro-task", "* * * * *", "hello", "--worker-profile", "fixer"]);
      // The cron flag is its own key: it never reaches args, and it does not
      // touch the core session profile.
      expect(pro.workerProfile).toBe("fixer");
      expect(pro.profile).toBeNull();
      expect(pro.args).toEqual(["add", "pro-task", "* * * * *", "hello"]);
      expect(await handler(pro as never)).toBe(0);

      // The core flag still belongs to the core: it sets the session profile
      // and leaves the task on the cron default.
      const hijack = parse(["cron", "add", "core-task", "* * * * *", "hello", "--profile", "fixer"]);
      expect(hijack.profile).toBe("fixer");
      expect(hijack.args).toEqual(["add", "core-task", "* * * * *", "hello"]);
      expect(await handler(hijack as never)).toBe(0);

      // A mid-prompt --worker-profile token is prompt text, not a flag: the
      // trailing-only rule leaves it in args and sets no profile.
      const mid = parse(["cron", "add", "mid-task", "@daily", "document", "the", "--worker-profile", "flag", "in", "README"]);
      expect(mid.workerProfile).toBeUndefined();
      expect(mid.args).toEqual(["add", "mid-task", "@daily", "document", "the", "--worker-profile", "flag", "in", "README"]);
      expect(await handler(mid as never)).toBe(0);

      const tasks = await new CronStore().load();
      expect(tasks.map((t) => t.id)).toEqual(["cli-task", "pro-task", "core-task", "mid-task"]);
      expect(tasks[0]!.profile).toBeUndefined();
      expect(tasks[1]!.profile).toBe("fixer");
      expect(tasks[2]!.profile).toBeUndefined();
      expect(tasks[3]!.profile).toBeUndefined();
      expect(tasks[3]!.prompt).toBe("document the --worker-profile flag in README");
    });
  });

  it("the manifest registers both cron flags as trailing-only", async () => {
    const url = new URL("../../src/experimental/cron/extension.json", import.meta.url);
    const manifest = JSON.parse(await readFile(url, "utf-8")) as {
      "cli:flags": Array<{ long: string; type?: string; trailing?: boolean; subcommands?: string[] }>;
    };
    // trailing is what stops parseArgs eating the token inside a prompt; both
    // flags ride it, and the test-local REGISTRY above mirrors it by hand, so
    // a manifest that drops it would otherwise stay green. --once's boolean
    // type is what makes it a flag at all (a dropped type derives hasValue and
    // throws MissingValue on "hi --once"), so it is pinned here too.
    for (const long of ["--worker-profile", "--once"]) {
      const flag = manifest["cli:flags"].find((f) => f.long === long);
      expect(flag).toBeTruthy();
      expect(flag!.trailing).toBe(true);
      expect(flag!.subcommands).toEqual(["cron"]);
      if (long === "--once") expect(flag!.type).toBe("boolean");
    }
  });

  it("forwards cron flag subcommand ownership through metadata registration", async () => {
    const registry = new ConfigRegistry();
    const dir = fileURLToPath(new URL("../../src/experimental/cron", import.meta.url));
    await registerExtensionMetadata(
      { extensionPaths: [dir] } as any,
      registry,
      createSubcommandRegistry(),
    );
    const flags = registry.getCliFlags();
    for (const long of ["--worker-profile", "--once"]) {
      expect(flags.find((flag) => flag.long === long)).toMatchObject({
        trailing: true,
        subcommands: ["cron"],
      });
    }
  });

  it("combines --once and --worker-profile through the CLI handler in either order", async () => {
    await hermetic(async () => {
      const { core } = makeCore(24);
      const ext = create(core);
      const defs = new Map<string, { handler: (cli: never) => Promise<number> }>();
      await (ext.hooks as Record<string, (r: unknown) => unknown>)[HOOKS.CLI_SUBCOMMANDS_REGISTER]!(
        { register: (name: string, def: never) => defs.set(name, def) } as never,
      );
      const handler = defs.get("cron")!.handler;
      const parse = (argv: string[]) => {
        const orig = process.argv;
        process.argv = ["bun", "hotdog", ...argv];
        try {
          return parseArgs(REGISTRY, ["cron"]);
        } finally {
          process.argv = orig;
        }
      };

      // Both flags are trailing-only, so the pair must be lifted from the end
      // in either order: neither flag may eat the other's token or fall into
      // the prompt.
      const pairFirst = parse(["cron", "add", "pair-a", "@daily", "hi", "--worker-profile", "fixer", "--once"]);
      expect(pairFirst.once).toBe(true);
      expect(pairFirst.workerProfile).toBe("fixer");
      expect(pairFirst.args).toEqual(["add", "pair-a", "@daily", "hi"]);
      expect(await handler(pairFirst as never)).toBe(0);

      const boolFirst = parse(["cron", "add", "pair-b", "@daily", "hi", "--once", "--worker-profile", "fixer"]);
      expect(boolFirst.once).toBe(true);
      expect(boolFirst.workerProfile).toBe("fixer");
      expect(boolFirst.args).toEqual(["add", "pair-b", "@daily", "hi"]);
      expect(await handler(boolFirst as never)).toBe(0);

      const tasks = await new CronStore().load();
      expect(tasks.map((t) => t.id)).toEqual(["pair-a", "pair-b"]);
      for (const t of tasks) {
        expect(t.recurring).toBe(false);
        expect(t.profile).toBe("fixer");
        expect(t.prompt).toBe("hi");
      }
    });
  });

  it("rejects add-only flags through the CLI handler for list and delete", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        { id: "n", expr: "@daily", prompt: "p", recurring: true, createdAt: 0, lastDispatch: null },
      ]);
      const { core } = makeCore(24);
      const ext = create(core);
      const defs = new Map<string, { handler: (cli: never) => Promise<number> }>();
      await (ext.hooks as Record<string, (r: unknown) => unknown>)[HOOKS.CLI_SUBCOMMANDS_REGISTER]!(
        { register: (name: string, def: never) => defs.set(name, def) } as never,
      );
      const handler = defs.get("cron")!.handler;
      const parse = (argv: string[]) => {
        const orig = process.argv;
        process.argv = ["bun", "hotdog", ...argv];
        try {
          return parseArgs(REGISTRY, ["cron"]);
        } finally {
          process.argv = orig;
        }
      };

      for (const argv of [
        ["cron", "list", "--once"],
        ["cron", "delete", "n", "--once"],
        ["cron", "list", "--worker-profile", "fixer"],
        ["cron", "delete", "n", "--worker-profile", "fixer"],
      ]) {
        expect(await handler(parse(argv) as never)).toBe(1);
      }
      expect((await store.load()).map((task) => task.id)).toEqual(["n"]);
    });
  });

  it("an unrelated subcommand's trailing --once throws UnknownFlag, not silent loss", async () => {
    // --once is scoped to the cron subcommand, so on the prompt subcommand it
    // is not a known flag: the token throws as it did before trailing flags
    // existed, instead of being silently swallowed into the prompt args.
    const orig = process.argv;
    process.argv = ["bun", "hotdog", "prompt", "deploy", "now", "--once"];
    try {
      expect(() => parseArgs(REGISTRY, ["prompt", "cron"])).toThrow(/Unknown flag: --once/);
    } finally {
      process.argv = orig;
    }
  });

  it("manual run stamps the marker with the actual fire time, not 'never'", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        { id: "m", expr: "* * * * *", prompt: "manual fire", recurring: true, createdAt: 0, lastDispatch: null },
      ]);
      const { core, tools, spawns } = makeCore(24);
      const ext = create(core);
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      const panels = new Map<string, unknown>();
      hooks[HOOKS.SERVICES_REGISTER]!({ register: (n: string, impl: unknown) => panels.set(n, impl) } as never);
      // The eager preload is fire-and-forget: settle it so run() finds the task.
      await (panels.get(CRON_SERVICE) as { reload: () => Promise<void> }).reload();
      await hooks[HOOKS.TOOLS_REGISTER]!({ register: (n: string, t: unknown) => tools.set(n, t) } as never);

      const tool = tools.get("cron") as { execute: (input: unknown) => Promise<unknown> };
      const before = Date.now();
      await tool.execute({ action: "run", name: "m" });
      expect(spawns).toHaveLength(1);
      // A manual run has no slot: the marker must still agree with itself,
      // stamping the actual fire time instead of "never".
      const origin = spawns[0]!.spawnOrigin;
      expect(origin).toBeDefined();
      expect(origin!.stamp).toBe(formatSlot(origin!.slotMs));
      expect(origin!.stamp).not.toBe("never");
      expect(origin!.slotMs).toBeGreaterThanOrEqual(before);
      expect(origin!.slotMs).toBeLessThanOrEqual(Date.now());
    });
  });

  it("reports the configured catchupHours (trusted as-is, no schema fallback)", async () => {
    await hermetic(async () => {
      const { core } = makeCore(6);
      const ext = create(core);
      const field = ext.infoPanel!().sections[0]!.fields.find((f) => f.key === "catchupHours")!.value;
      expect(field).toBe(6);
    });
  });

  it("bounds catchupHours in the config schema (no silent clamp at load)", async () => {
    const url = new URL("../../src/experimental/cron/extension.json", import.meta.url);
    const schema = JSON.parse(await readFile(url, "utf-8")) as {
      configSchema: { cron: { properties: { catchupHours: { minimum: number; maximum: number } } } };
    };
    const ch = schema.configSchema.cron.properties.catchupHours;
    expect(ch.minimum).toBe(1);
    expect(ch.maximum).toBe(8760);
  });

  it("fires a due task as a worker spawn under the cron default, source model", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "t",
          expr: "* * * * *",
          prompt: "tick fire",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);

      const { core, spawns } = makeCore(24);
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);

      for (let i = 0; i < 200 && spawns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(spawns).toHaveLength(1);
      expect(spawns[0]!.prompt).toBe("tick fire");
      // Absent task profile: the cron default fallback, never a wrong profile.
      expect(spawns[0]!.profile).toBe(CRON_DEFAULT_PROFILE);
      // Result routing is nowhere: the spawn suppresses completion delivery.
      expect(spawns[0]!.deliver).toBe(false);
      // Model-authored prompt rides source "model", not "user" or "harness".
      expect(spawns[0]!.source).toBe("model");
      // The origin label names the fire: kind, task, and the slot's
      // preformatted panel stamp.
      const origin = spawns[0]!.spawnOrigin;
      expect(origin).toBeDefined();
      expect(origin!.kind).toBe("cron");
      expect(origin!.task).toBe("t");
      expect(typeof origin!.slotMs).toBe("number");
      expect(origin!.stamp).toBe(formatSlot(origin!.slotMs));
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("fires a task with an explicit profile under that profile", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "p",
          expr: "* * * * *",
          prompt: "pro fire",
          profile: "fixer",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, spawns, known } = makeCore(24);
      known.set("fixer", { name: "fixer" });
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200 && spawns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(spawns.map((s) => s.profile)).toEqual(["fixer"]);
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("fires a human-created task with source user, not model", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "h",
          expr: "* * * * *",
          prompt: "human fire",
          recurring: true,
          origin: "user",
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, spawns } = makeCore(24);
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200 && spawns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(spawns.map((s) => s.source)).toEqual(["user"]);
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("fails honestly on an unresolvable profile, consuming no slot", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "bad",
          expr: "* * * * *",
          prompt: "no profile",
          profile: "ghost",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, spawns } = makeCore(24);
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 5));
      // The fire threw before spawning: no worker, and the slot was released
      // (lastDispatch still null) rather than consumed by a dead fire.
      expect(spawns).toEqual([]);
      const tasks = await store.load();
      expect(tasks[0]!.lastDispatch).toBeNull();
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("refuses a manager profile at fire time (no worker grafts manager gating)", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "mgr",
          expr: "* * * * *",
          prompt: "manager fire",
          profile: "boss",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, spawns, known } = makeCore(24);
      known.set("boss", { name: "boss", manager: true } as never);
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 5));
      // The fire threw before spawning: no worker under a manager profile,
      // and the slot was not consumed (the throw parks the task).
      expect(spawns).toEqual([]);
      const tasks = await store.load();
      expect(tasks[0]!.lastDispatch).toBeNull();
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("records last-run on a one-shot's spent row when the worker completes", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "o",
          expr: "* * * * *",
          prompt: "one shot",
          recurring: false,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, spawns } = makeCore(24);
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200; i++) {
        const tasks = await store.load();
        if (tasks[0]!.lastRun) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(spawns).toHaveLength(1);
      const tasks = await store.load();
      // The one-shot's row survives the fire (spent) and carries the outcome.
      expect(tasks[0]!.lastRun!.ok).toBe(true);
      expect(tasks[0]!.lastDispatch).not.toBeNull();
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("records last-run status when the worker completes", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "r",
          expr: "* * * * *",
          prompt: "record me",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core, tm } = makeCore(24);
      tm.spawnTask = async () => ({
        done: Promise.resolve({ status: "failed", result: "boom" }),
      });
      const ext = create(core, { tickMs: 10 });
      const hooks = ext.hooks as Record<string, (p: never) => unknown>;
      hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
      for (let i = 0; i < 200; i++) {
        const tasks = await store.load();
        if (tasks[0]!.lastRun) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      const tasks = await store.load();
      expect(tasks[0]!.lastRun!.ok).toBe(false);
      expect(tasks[0]!.lastRun!.error).toBe("boom");
      expect(tasks[0]!.lastRun!.atMs).toBeGreaterThan(0);
      await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    });
  });

  it("info panel reports real task counts before the first session", async () => {
    await hermetic(async () => {
      const store = new CronStore();
      await store.save([
        {
          id: "t",
          expr: "* * * * *",
          prompt: "p",
          recurring: true,
          createdAt: 0,
          lastDispatch: null,
        },
      ]);
      const { core } = makeCore(24);
      const ext = create(core);
      const tasksField = (): unknown =>
        ext.infoPanel!().sections[0]!.fields.find((f) => f.key === "tasks")!.value;
      // A cold info before the eager preload lands reports pending, not a
      // misleading 0; the count follows once the read completes.
      expect(tasksField()).toBe("loading");
      for (let i = 0; i < 200 && tasksField() !== 1; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(tasksField()).toBe(1);
    });
  });
});
/** The fire path's two options that no fake can prove: deliver:false silences
 *  BOTH the bus delivery and the current-agent fallback, and `source` rides
 *  the worker's run as its prompt provenance. Driven through the real
 *  TaskManager, so the seam under test is the one production uses. */
describe("cron fire through the real TaskManager seam", () => {
  async function realManager(captured: { source?: unknown; profile?: unknown }[], profiles: string) {
    const enqueued: unknown[][] = [];
    // The current-agent fallback deliverTaskCompletion reaches for: with no
    // managerAgent (cron's case) this is the ONLY path deliver:false suppresses.
    const appended: unknown[][] = [];
    const manager = new TaskManager({
      healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg: Record<string, unknown>) => ({
        run: (_prompt: string, _ctx: unknown, opts?: { source?: string }) => {
          captured.push({ source: opts?.source, profile: cfg.profileName });
          return Promise.resolve({ type: "completion", content: "worker done" });
        },
        // The real agent's wiring (agent.ts notifyCompletion): the completion
        // rides the sink, and the sink is where deliver:false bites.
        notifyCompletion: (result: string) =>
          (cfg.sink as { onTaskComplete: (r: string) => void }).onTaskComplete(result),
      }),
      modelRegistry: {} as never,
      config: {} as never,
      maxIterations: 10,
      taskProfile: "default",
      // The fire resolves the task's profile through the manager's layer.
      profileManager: await ProfileManager.create(profiles),
      sessionManager: {
        getBus: () => ({ enqueue: (...a: unknown[]) => enqueued.push(a) }),
        getAgent: () => ({ addMessage: (...a: unknown[]) => appended.push(a) }),
      } as never,
    } as never);
    return { manager, enqueued, appended };
  }

  async function fireOne(task: CronTask) {
    const captured: { source?: unknown; profile?: unknown }[] = [];
    const profiles = join(await mkdtemp(join(tmpdir(), "hotdog-cron-seam-")), "profiles");
    const { manager, enqueued, appended } = await realManager(captured, profiles);
    const store = new CronStore();
    await store.save([task]);
    const { core, services } = makeCore(24);
    services.set(TASK_MANAGER_SERVICE, [manager]);
    const ext = create(core, { tickMs: 10 });
    const hooks = ext.hooks as Record<string, (p: never) => unknown>;
    hooks[HOOKS.SESSION_CREATE]!({ sessionId: "s1", config: {} } as never);
    for (let i = 0; i < 200 && captured.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await hooks[HOOKS.SHUTDOWN_CLEANUP]!(undefined as never);
    return { captured, enqueued, appended };
  }

  it("a cron fire spawns with deliver:false and the task's origin as source", async () => {
    await hermetic(async () => {
      const { captured, enqueued, appended } = await fireOne({
        id: "seam",
        expr: "* * * * *",
        prompt: "real seam",
        recurring: true,
        createdAt: 0,
        lastDispatch: null,
      });
      expect(captured).toHaveLength(1);
      // Model-authored prompt: the worker's run sees source "model".
      expect(captured[0]!.source).toBe("model");
      expect(captured[0]!.profile).toBe(CRON_DEFAULT_PROFILE);
      // deliver:false: even with a routable delegating session, nothing is
      // enqueued back -- the worker's log is the only record.
      expect(enqueued).toEqual([]);
      // ...and the current-agent fallback (the only path deliver:false bites
      // with no managerAgent) appends nothing either.
      expect(appended).toEqual([]);
    });
  });

  it("the same harness DOES deliver when deliver is not false (control)", async () => {
    await hermetic(async () => {
      const captured: { source?: unknown; profile?: unknown }[] = [];
      const profiles = join(await mkdtemp(join(tmpdir(), "hotdog-cron-seam-")), "profiles");
      const { manager, enqueued } = await realManager(captured, profiles);
      await manager.spawnTask("control", "p", { managerAgent: { sessionId: "s" } });
      for (let i = 0; i < 200 && enqueued.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(enqueued).toHaveLength(1);
    });
  });

  it("the current-agent fallback DOES append when deliver is not false (control)", async () => {
    await hermetic(async () => {
      const captured: { source?: unknown; profile?: unknown }[] = [];
      const profiles = join(await mkdtemp(join(tmpdir(), "hotdog-cron-seam-")), "profiles");
      const { manager, appended } = await realManager(captured, profiles);
      // No managerAgent: delivery is null, so the fallback is the live branch.
      await manager.spawnTask("fallback-control", "p", {});
      for (let i = 0; i < 200 && appended.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(appended).toHaveLength(1);
    });
  });

  it("a human-created task's fire rides source user", async () => {
    await hermetic(async () => {
      const { captured } = await fireOne({
        id: "seam-user",
        expr: "* * * * *",
        prompt: "human authored",
        origin: "user",
        recurring: true,
        createdAt: 0,
        lastDispatch: null,
      });
      expect(captured[0]!.source).toBe("user");
    });
  });
});