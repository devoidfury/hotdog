// Boot posture and the infoPanel of the git-status extension:
//  - git absent => NOTHING registers (no service, no timer, no push feed),
//    and the only git invocation is the version probe. Proven twice:
//    in-process through the injectable choke point, and out-of-process with a
//    real empty PATH through the REAL runner (Bun.which resolves the env
//    captured at process start, so an honest empty-PATH proof has to be a
//    child process).
//  - git < 2.11 => the same nothing, with the panel saying which version.
//  - no repo anywhere (including the process cwd) => the service DOES
//    register, the snapshot is the honest empty state (repos: []), and ticks
//    cost zero status spawns.
//  - the shipped infoPanel reports git version / repos / tick stats honestly.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { ServiceRegistry } from "@core/extensions/service-registry.ts";
import { registeredHooks } from "@core/config/apply-hooks.ts";
import { createBaseMockCore } from "../test-helpers.ts";
import { isExtensionEnabled } from "@core/extensions/extensions.ts";
import { WORKSPACE_STATUS_SERVICE } from "@extensions/websocket/workspace-status.ts";
import {
  create as createGitStatus,
  probeGitVersion,
  supportsPorcelainV2,
} from "@extensions/git-status/index.ts";
import type { GitResult, RunGit } from "@extensions/git-status/git.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-gs-boot-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const NUL = "\u0000";
const enc = new TextEncoder();
const ok = (text: string): GitResult => ({ code: 0, stdout: enc.encode(text), stderr: new Uint8Array() });
const GIT_FAIL: GitResult = { code: 128, stdout: new Uint8Array(), stderr: enc.encode("fatal: cannot read index") };

/** A git binary that is not there: every call reads as "unrunnable". */
function absentGit() {
  const calls: string[][] = [];
  const run: RunGit = async (argv) => {
    calls.push(argv);
    return null;
  };
  return { run, calls };
}

function versionedGit(text: string): RunGit {
  return async (argv) => (argv[0] === "--version" ? ok(`git version ${text}\n`) : ok(""));
}

/** A repo is a filesystem fact discovery reads directly, so fixtures are real
 *  dirs with a `.git` entry; only the git invocation itself is the fake.
 *  The allow-list matters: the suite runs INSIDE a checkout, and rootsOf()
 *  appends process.cwd(), so a fake that says yes to everything would adopt the
 *  hotdog repo and drift every root/spawn count in this file. */
function fakeRepo(tag: string): string {
  const root = join(TMP, tag);
  mkdirSync(join(root, ".git"), { recursive: true });
  return root;
}

function gitFor(repos: string[], status: () => GitResult = () => ok("")) {
  const calls: string[][] = [];
  const run: RunGit = async (argv) => {
    calls.push(argv);
    if (argv[0] === "--version") return ok("git version 2.56.0\n");
    const root = argv[1] ?? "";
    if (!repos.includes(root)) return GIT_FAIL;
    if (argv[2] === "rev-parse") return ok("true\n");
    if (argv[2] === "status") return status();
    return ok("");
  };
  return { run, calls };
}

function coreAt(roots: string[], refreshIntervalSecs = 3) {
  return createBaseMockCore({
    config: { gitStatus: { enabled: true, refreshIntervalSecs } },
    resolved: { workspaceRoots: roots },
    services: new ServiceRegistry(),
  }) as never;
}

type WithServices = { services: ServiceRegistry };
type InstanceLike = {
  hooks?: Record<string, (r: ServiceRegistry) => void>;
  infoPanel(): { name: string; sections: Array<{ title?: string; fields: Array<{ key: string; value: unknown }> }> };
  shutdown?: () => Promise<void>;
};

function registered(instance: unknown, core: unknown): boolean {
  const inst = instance as InstanceLike;
  const hook = inst.hooks?.["services:register"];
  if (!hook) return false;
  hook((core as WithServices).services);
  return (core as WithServices).services.has(WORKSPACE_STATUS_SERVICE as never);
}

function panelFields(instance: unknown): Map<string, unknown> {
  const panel = (instance as InstanceLike).infoPanel();
  expect(panel.name).toBe("git-status");
  const fields = new Map<string, unknown>();
  for (const section of panel.sections) for (const f of section.fields) fields.set(f.key, f.value);
  return fields;
}

/** Register the instance and hand back its push-service surface. */
function serviceOf(instance: unknown, core: unknown) {
  const reg = (core as WithServices).services;
  registered(instance, core);
  return reg.get(WORKSPACE_STATUS_SERVICE as never) as {
    snapshot(): { gen: number; refreshedAt: number; repos: unknown[] } | null;
    onChanged(cb: () => void): () => void;
    refresh(): Promise<void>;
    readBlob(oid: string): Promise<Uint8Array | null>;
  };
}

describe("git absent => nothing registers", () => {
  test("in-process: the probe fails through the choke point, no service, one spawn only", async () => {
    const fake = absentGit();
    const core = coreAt([TMP]);
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    expect(registered(instance, core)).toBe(false);
    // Not a timer, not a push feed, not a hook of any kind.
    expect((instance as { hooks?: unknown }).hooks).toBeUndefined();
    expect((instance as { shutdown?: unknown }).shutdown).toBeUndefined();
    // Zero spawns beyond the single version probe.
    expect(fake.calls).toEqual([["--version"]]);
    const fields = panelFields(instance);
    expect(fields.get("git")).toBe("git not found");
    // The panel is the whole surface: no cadence/tick/stats fields to lie about.
    expect([...fields.keys()]).toEqual(["git"]);
  });

  test("git 2.10 registers nothing and says which version was too old", async () => {
    const calls: string[][] = [];
    const run: RunGit = async (argv) => {
      calls.push(argv);
      return versionedGit("2.10.0")(argv);
    };
    const core = coreAt([TMP]);
    const instance = await createGitStatus(core, { runGit: run } as never);
    expect(registered(instance, core)).toBe(false);
    expect(calls).toEqual([["--version"]]);
    expect(panelFields(instance).get("git")).toBe("git 2.10 < 2.11 (porcelain v2 unsupported)");
  });

  test("the 2.11 boundary is the gate (pure predicate)", async () => {
    expect(await probeGitVersion(versionedGit("2.11.0"))).toEqual({ text: "2.11", major: 2, minor: 11 });
    expect(supportsPorcelainV2({ text: "2.11", major: 2, minor: 11 })).toBe(true);
    expect(supportsPorcelainV2({ text: "2.10", major: 2, minor: 10 })).toBe(false);
    expect(supportsPorcelainV2({ text: "2.56", major: 2, minor: 56 })).toBe(true);
    expect(supportsPorcelainV2({ text: "3.0", major: 3, minor: 0 })).toBe(true);
    expect(await probeGitVersion(absentGit().run)).toBeNull();
    expect(await probeGitVersion(async () => ok("not a version banner"))).toBeNull();
  });

  test("empty PATH through the REAL runner: same posture, probe-only, in a child process", async () => {
    // Bun.which resolves against the environment captured at process start, so
    // the honest empty-PATH proof spawns the shipped module in a child.
    const script = `
      import { create } from "@extensions/git-status/index.ts";
      import { runGit } from "@extensions/git-status/git.ts";
      const seen = [];
      const counting = async (argv) => { seen.push(argv); return runGit(argv); };
      const services = [];
      const core = { config: {}, resolved: { workspaceRoots: [] }, services: { register: (n) => services.push(n) } };
      const inst = await create(core, { runGit: counting });
      const panel = inst.infoPanel ? inst.infoPanel() : null;
      console.log(JSON.stringify({
        which: Bun.which("git"),
        services,
        hooks: Object.keys(inst.hooks ?? {}),
        seen,
        panel
      }));
    `;
    const proc = Bun.spawn({
      cmd: [process.execPath, "-e", script],
      cwd: join(import.meta.dir, "..", ".."),
      env: { PATH: "", HOME: process.env.HOME ?? "/tmp", HOTDOG_LOG_TARGET: "none" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
    const outp = JSON.parse(stdout.trim()) as {
      which: string | null;
      services: string[];
      hooks: string[];
      seen: string[][];
      panel: { sections: Array<{ fields: Array<{ value: unknown }> }> } | null;
    };
    expect(outp.which).toBeNull();
    expect(outp.services).toEqual([]);
    expect(outp.hooks).toEqual([]);
    expect(outp.seen).toEqual([["--version"]]);
    expect(outp.panel!.sections[0]!.fields[0]!.value).toBe("git not found");
  });
});

describe("no-repo workspace (negative pin)", () => {
  test("registers, snapshot repos:[], and a tick costs zero status spawns", async () => {
    // The suite runs inside a checkout and rootsOf() appends process.cwd(), so
    // the honest no-repo posture (nothing discovered at all) needs a child with
    // a work-tree-free cwd and the REAL runner.
    const ws = join(TMP, "empty-ws", "work");
    mkdirSync(ws, { recursive: true });
    const SRC = join(import.meta.dir, "..", "..", "src");
    const script = `
      import { create } from "${SRC}/extensions/git-status/index.ts";
      import { runGit } from "${SRC}/extensions/git-status/git.ts";
      const seen = [];
      const counting = async (argv, opts) => { seen.push(argv); return runGit(argv, opts); };
      const reg = { entries: [], register(name, impl) { this.entries.push([name, impl]); } };
      const core = { config: { gitStatus: { enabled: true, refreshIntervalSecs: 0.005 } }, resolved: { workspaceRoots: [] }, services: reg };
      const inst = await create(core, { runGit: counting });
      const hook = (inst.hooks ?? {})["services:register"];
      hook?.(reg);
      const service = reg.entries[0] ? reg.entries[0][1] : null;
      const snapshot = service ? service.snapshot() : null;
      const panel = inst.infoPanel ? inst.infoPanel() : null;
      const before = seen.length;
      await new Promise(r => setTimeout(r, 150));
      const after = seen.slice(before);
      console.log(JSON.stringify({
        cwd: process.cwd(),
        registered: reg.entries.map(e => e[0]),
        snapshot,
        panel,
        before,
        afterStatus: after.filter(a => a[2] === "status").length,
        afterAny: after.length,
        seen
      }));
    `;
    const proc = Bun.spawn({
      cmd: [process.execPath, "-e", script],
      cwd: ws,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", HOTDOG_LOG_TARGET: "none" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
    const outp = JSON.parse(stdout.trim()) as {
      cwd: string;
      registered: string[];
      snapshot: { gen: number; refreshedAt: number; repos: unknown[] } | null;
      panel: { sections: Array<{ fields: Array<{ key: string; value: unknown }> }> };
      before: number;
      afterStatus: number;
      afterAny: number;
      seen: string[][];
    };
    // The service registers (git is present); nothing was discovered.
    expect(outp.registered).toEqual(["workspaceStatus"]);
    // The empty snapshot is a REAL snapshot (a generation with no repos),
    // not the "never succeeded" null: a client that connects sees repos:[]
    // and the badges simply never appear.
    expect(outp.snapshot!.repos).toEqual([]);
    expect(outp.snapshot!.gen).toBeGreaterThanOrEqual(1);
    expect(typeof outp.snapshot!.refreshedAt).toBe("number");
    const panel = new Map<string, unknown>();
    for (const s of outp.panel.sections) for (const f of s.fields) panel.set(f.key, f.value);
    expect(panel.get("roots")).toEqual([]);
    expect(panel.get("gitVersion")).toMatch(/^\d+\.\d+$/);
    // Ticks ran, and every one of them spawned nothing at all.
    expect(panel.get("tickCount") as number).toBeGreaterThanOrEqual(1);
    expect(outp.afterStatus).toBe(0);
    expect(outp.afterAny).toBe(0);
    expect(outp.seen).toEqual([["--version"]]);
  });

  test("the empty snapshot is a real snapshot: gen >= 1 with repos:[], not the null posture", async () => {
    // In-process, with the cwd repo dropped by the fake's allow-list: the
    // engine tracks zero repos and snapshot() is the published empty state.
    const core = coreAt([], 0);
    const fake = gitFor([]);
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    const service = serviceOf(instance, core);
    const snapshot = service.snapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot!.repos).toEqual([]);
    expect(typeof snapshot!.refreshedAt).toBe("number");
    await (instance as InstanceLike).shutdown!();
  });

  test("the null snapshot posture: a repo whose status NEVER succeeded publishes nothing", async () => {
    const root = fakeRepo("failing-repo");
    const core = coreAt([root], 0);
    const fake = gitFor([root], () => ({
      code: 128,
      stdout: new Uint8Array(),
      stderr: enc.encode("fatal: cannot read index"),
    }));
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    const service = serviceOf(instance, core);
    // snapshot() is null while NOTHING has ever succeeded: no frame content
    // exists to push. The failure reason still exists for the panel.
    expect(service.snapshot()).toBeNull();
    // The refresh path must not crash on the all-failed engine either.
    await service.refresh();
    expect(service.snapshot()).toBeNull();
    // The panel reports the failure honestly instead of hiding it.
    const fields = panelFields(instance);
    expect(fields.get("staleRepos")).toBe(1);
    expect(fields.get("roots")).toEqual([root]);
    await (instance as InstanceLike).shutdown!();
  });
});

describe("gitStatus.enabled:false never reaches registration", () => {
  // The loader filters extensions BEFORE create() runs, so the disable posture
  // is the filter itself: no instance, therefore no service, no routes, no
  // authOk field -- every absent-pin above holds verbatim. Membership is
  // decided during load, which is exactly why the key is restart-bound.
  test("the shipped filter drops the extension on enabled:false (and keeps it by default)", () => {
    expect(isExtensionEnabled("git-status", { gitStatus: { enabled: false } } as never)).toBe(false);
    expect(isExtensionEnabled("git-status", { gitStatus: { enabled: true } } as never)).toBe(true);
    expect(isExtensionEnabled("git-status", {} as never)).toBe(true);
  });
});

describe("infoPanel honesty", () => {
  const ONE_DIRTY = `1 .M N... 100644 100644 100644 ${"a".repeat(40)} ${"1".repeat(40)} a.ts${NUL}`;

  test("a live engine reports version, cadence, tick stats and the tracked roots", async () => {
    const root = fakeRepo("panel-repo");
    let failStatus = false;
    const fake = gitFor([root], () => (failStatus ? GIT_FAIL : ok(ONE_DIRTY)));
    const core = coreAt([root], 0.005);
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    try {
      const fields = panelFields(instance);
      expect(fields.get("gitVersion")).toBe("2.56");
      expect(fields.get("refreshIntervalSecs")).toBe(0.005);
      expect(fields.get("roots")).toEqual([root]);
      expect(fields.get("snapshotGen")).toBe(1);
      expect(fields.get("staleRepos")).toBe(0);
      expect(fields.get("parkedRepos")).toBe(0);
      const t0 = fields.get("tickCount") as number;
      expect(t0).toBeGreaterThanOrEqual(1);
      expect(fields.get("nextTickDelayMs")).toBe(5);

      await new Promise((r) => setTimeout(r, 60));
      const later = panelFields(instance);
      expect((later.get("tickCount") as number) > t0).toBe(true);
      // Unchanged results stretch the cadence: the panel shows the stretch.
      expect((later.get("nextTickDelayMs") as number) >= 5).toBe(true);

      // A failure shows up as a stale repo in the same panel.
      failStatus = true;
      const start = Date.now();
      while ((panelFields(instance).get("staleRepos") as number) === 0 && Date.now() - start < 2000) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const staleFields = panelFields(instance);
      expect(staleFields.get("staleRepos")).toBe(1);
      expect(staleFields.get("roots")).toEqual([root]);
    } finally {
      await (instance as InstanceLike).shutdown!();
    }
  });

  test("shutdown disarms the timer and unregisters the config hooks", async () => {
    const root = fakeRepo("shutdown-repo");
    const fake = gitFor([root], () => ok(ONE_DIRTY));
    const core = coreAt([root], 0.005);
    const before = registeredHooks().filter((h) => h.keyPath.startsWith("gitStatus")).length;
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    expect(registeredHooks().filter((h) => h.keyPath.startsWith("gitStatus")).length).toBe(before + 1);
    await (instance as InstanceLike).shutdown!();
    expect(registeredHooks().filter((h) => h.keyPath.startsWith("gitStatus")).length).toBe(before);
    const ticks = panelFields(instance).get("tickCount") as number;
    await new Promise((r) => setTimeout(r, 60));
    expect(panelFields(instance).get("tickCount")).toBe(ticks); // the timer is gone
  });
});

describe("live-config apply hooks", () => {
  // The handler bodies behind the two registerConfigApplyHook rows, driven
  // through the registered-hook table (the same object registerConfigApplyHook
  // kept). The pipeline around them is tests/core/config-live/'s job; what
  // lives here is the engine reaction the rows promise.
  test("refreshIntervalSecs re-arms the cadence; equal values leave the engine alone", async () => {
    const root = fakeRepo("cadence-hook");
    const fake = gitFor([root]);
    const core = coreAt([root], 3);
    const instance = await createGitStatus(core, { runGit: fake.run } as never);
    try {
      expect(panelFields(instance).get("nextTickDelayMs")).toBe(3000);
      const hook = registeredHooks().find((h) => h.keyPath === "gitStatus.refreshIntervalSecs");
      expect(hook).toBeDefined();
      // Equal values short-circuit (canonEqual): a publish whose changed root
      // still matches must not re-arm the timer and wipe the backoff streak.
      await hook!.handle({} as never, 3, 3);
      expect(panelFields(instance).get("nextTickDelayMs")).toBe(3000);
      // A real change re-arms at the new cadence.
      await hook!.handle({} as never, 3, 30);
      expect(panelFields(instance).get("nextTickDelayMs")).toBe(30000);
      // Junk (or 0) disables the timer; explicit refresh still reaches the engine.
      await hook!.handle({} as never, 30, "thirty");
      expect(panelFields(instance).get("nextTickDelayMs")).toBe(0);
    } finally {
      await (instance as InstanceLike).shutdown!();
    }
  });

  test("workspace.paths rescans the resolved roots; a failed discovery keeps the last good set", async () => {
    const repoA = fakeRepo("paths-a");
    const repoB = fakeRepo("paths-b"); // on disk at boot, but NOT a workspace root yet
    const fake = gitFor([repoA, repoB]);
    // A runner that goes bad AFTER boot: rev-parse rejects the way an
    // unrunnable spawn does, exercising the hook's swallow (apply phase may
    // not veto: a throw there would only degrade the report, and the engine
    // must keep the roots it already has).
    let broken = false;
    const run: RunGit = async (argv) => {
      if (broken && argv[2] === "rev-parse") throw new Error("git died");
      return fake.run(argv);
    };
    const core = coreAt([repoA]);
    const instance = await createGitStatus(core, { runGit: run } as never);
    try {
      const hook = registeredHooks().find((h) => h.keyPath === "workspace.paths");
      expect(hook).toBeDefined();
      // A settings-panel workspace.paths save mutates the resolved bag, then
      // fires the hook: rediscovery adopts the new root.
      ((core as unknown as { resolved: { workspaceRoots: string[] } }).resolved).workspaceRoots = [repoA, repoB];
      await hook!.handle({} as never, undefined, [repoA, repoB]);
      expect(panelFields(instance).get("roots")).toEqual([repoA, repoB]);
      // Discovery rejects: the hook swallows and logs; the root set survives.
      broken = true;
      await hook!.handle({} as never, undefined, []);
      expect(panelFields(instance).get("roots")).toEqual([repoA, repoB]);
    } finally {
      await (instance as InstanceLike).shutdown!();
    }
  });
});
