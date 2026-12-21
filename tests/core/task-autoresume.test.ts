// Task auto-resume (owner ruling 2026-12-08): a restart orphan is re-dispatched
// from the FULL brief the worker's durable log holds -- never from the
// sidecar's 140-char display description -- through TaskManager.resumeOrphaned,
// with the completion buffered until the recorded manager session has a bus,
// and the doctrine comments rewritten to the new behavior.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { TaskManager } from "@core/session/task-manager.ts";
import { SessionManager } from "@core/session/index.ts";
import { createWsServer } from "@extensions/websocket/server.ts";
import { PlanStatusTool, TaskStatusTool } from "@extensions/subagents/subagents.ts";
import { createHooks, HOOKS } from "@core/hooks.ts";
import type { OutputEvent } from "@core/context/output.ts";
import { create as createSessionLog } from "@extensions/session-log/index.ts";
import { createToolRegistry } from "@core/extensions/tool-registry.ts";
import { createServiceRegistry } from "@core/extensions/service-registry.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { createCompletionService } from "@core/completion.ts";
import { ExtensionLoader } from "@core/extensions/extensions.ts";
import { MockLLMClient, createFixture, createMockCore } from "../helpers.ts";
import { createWsMockCore } from "../mocks/websocket.ts";
import type { AgentLike } from "@core/session/index.ts";

const ROOT = mkdtempSync(join(tmpdir(), "autoresume-"));
const SIDECAR = join(ROOT, "task-spawns.jsonl");
const SESSIONS = join(ROOT, "sessions");
let prevSessionsDir: string | undefined;

beforeAll(() => {
  prevSessionsDir = process.env.HOTDOG_SESSIONS_DIR;
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS;
  rmSync(SESSIONS, { recursive: true, force: true });
});
afterAll(() => {
  if (prevSessionsDir === undefined) delete process.env.HOTDOG_SESSIONS_DIR;
  else process.env.HOTDOG_SESSIONS_DIR = prevSessionsDir;
  rmSync(ROOT, { recursive: true, force: true });
});

/** A pid no process holds (the sidecar's liveness check is signal-0). */
function deadPid(): number {
  for (let pid = 999_999; ; pid++) {
    try {
      process.kill(pid, 0);
    } catch (e: unknown) {
      if ((e as { code?: string }).code === "EPERM") continue; // exists, not ours
      return pid;
    }
  }
}

/** The brief is LONG on purpose: describeTask truncates at 140 chars, so a
 *  resume built from the sidecar description would lose the tail marker. */
const BRIEF =
  "Rewrite the ingest pipeline so every record carries a source attribution.\n" +
  "Step by step: read src/ingest.ts, add the attribution field, update the\n" +
  "fixtures, then run the suite and report. Do not touch docs/. The tail of\n" +
  "this brief is the marker END_OF_BRIEF_TAIL_7391 and it must survive verbatim.";

/** Write one orphan record: an open spawn line plus the worker join line. */
function seedOrphan(opts: {
  taskId: string;
  managerSession: string | null;
  /** The worker's durable-log key; omitted = no `agent` line (no join). */
  agentSessionId?: string;
  /** The recorded worker profile (rides the spawn line when set). */
  profile?: string;
  /** The spawn-origin label (rides the spawn line when set). */
  spawnOrigin?: Record<string, unknown>;
}): void {
  const lines: Array<Record<string, unknown>> = [
    {
      t: new Date(Date.now() - 3_600_000).toISOString(),
      ev: "spawn",
      id: opts.taskId,
      desc: `${BRIEF.slice(0, 139)}…`,
      session: opts.managerSession,
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.spawnOrigin ? { spawn_origin: opts.spawnOrigin } : {}),
      pid: deadPid(),
      host: hostname(),
    },
  ];
  if (opts.agentSessionId) {
    lines.push({ t: new Date().toISOString(), ev: "agent", id: opts.taskId, agent: opts.agentSessionId });
  }
  writeFileSync(SIDECAR, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** The worker's durable log: its first input row IS the brief it ran with. */
function seedWorkerLog(agentSessionId: string, brief: string | unknown): void {
  rmSync(join(SESSIONS, `${agentSessionId}.jsonl`), { force: true });
  mkdirSync(SESSIONS, { recursive: true });
  const entry = {
    ts: new Date().toISOString(),
    session_id: agentSessionId,
    role: "user",
    source: "input",
    v: 2,
    content: brief,
  };
  writeFileSync(join(SESSIONS, `${agentSessionId}.jsonl`), JSON.stringify(entry) + "\n");
}

/** Records the prompt every worker agent is built and run with. The fake
 *  wires notifyCompletion the way Agent does (sink.onTaskComplete), so the
 *  completion travels the real delivery path. `gate` holds the turn open
 *  (a RUNNING worker a status surface can observe). */
function workerAgent(seen: Array<unknown>, gate?: Promise<void>) {
  return (config: { sink?: { onTaskComplete?: (result: string) => void } }) => {
    const sink = config?.sink;
    return {
      sessionId: `worker-${Math.random().toString(36).slice(2)}`,
      run: async (prompt: unknown) => {
        seen.push(prompt);
        await gate;
        return { type: "completion", content: "all done" };
      },
      notifyCompletion: (result: string) => sink?.onTaskComplete?.(result),
    };
  };
}

async function settle(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

interface BusDouble {
  enqueued: Array<{ content: unknown; opts?: Record<string, unknown> }>;
  enqueue(content: unknown, opts?: Record<string, unknown>): void;
}

function busDouble(): BusDouble {
  const enqueued: BusDouble["enqueued"] = [];
  return { enqueued, enqueue: (content, opts) => enqueued.push({ content, opts }) };
}

function managerFor(seen: Array<unknown>, buses: Map<string, BusDouble>, gate?: Promise<void>) {
  return new TaskManager({ healthCheckTimeoutSecs: 5,
    buildAgent: async (config) => workerAgent(seen, gate)(config) as never,
    modelRegistry: {},
    config: {},
    maxIterations: 3,
    taskProfile: "default",
    spawnLogPath: SIDECAR,
    spawnLogPidAlive: () => false,
    sessionManager: {
      getAgent: () => undefined,
      getBus: (sid: string) => buses.get(sid),
    },
  });
}

describe("resumeOrphaned: full-brief recovery", () => {
  it("re-dispatches with the worker log's FULL brief, not the truncated description", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t1", managerSession: "s-mgr", agentSessionId: "w1" });
    seedWorkerLog("w1", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    const outcome = await manager.resumeOrphaned("t1");
    expect(outcome.status).toBe("resumed");

    await settle(() => manager.taskStatus("t1") === "completed", "t1 completion");
    expect(seen.length).toBe(1);
    expect(seen[0]).toBe(BRIEF);
    expect(String(seen[0])).toContain("END_OF_BRIEF_TAIL_7391");
  });

  it("refuses (no-brief) when the worker log holds no brief, and runs nothing", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t2", managerSession: "s-mgr" }); // no agent line: no join
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    const outcome = await manager.resumeOrphaned("t2");
    expect(outcome.status).toBe("no-brief");
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.length).toBe(0);
  });

  it("refuses (no-manager) an orphan with no recorded delegating session", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t3", managerSession: null, agentSessionId: "w3" });
    seedWorkerLog("w3", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    expect((await manager.resumeOrphaned("t3")).status).toBe("no-manager");
    expect(seen.length).toBe(0);
  });

  it("answers not-orphaned for an id the sidecar does not hold open", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t4", managerSession: "s-mgr", agentSessionId: "w4" });
    const manager = managerFor([], new Map());
    expect((await manager.resumeOrphaned("nope")).status).toBe("not-orphaned");
  });

  it("refuses (live) an id this lifetime already holds, and runs nothing twice", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "tl", managerSession: "s-mgr", agentSessionId: "w-live" });
    seedWorkerLog("w-live", BRIEF);
    const seen: Array<unknown> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const manager = managerFor(seen, new Map(), gate);

    await manager.spawnTask("tl", BRIEF, { managerAgent: { sessionId: "s-mgr" } });
    expect((await manager.resumeOrphaned("tl")).status).toBe("live");
    expect(seen.length).toBe(1);
    release();
    await settle(() => manager.taskStatus("tl") === "completed", "tl completion");
    expect(seen.length).toBe(1);
  });

  it("round-trips a parts brief as parts (an untrusted part stays untrusted)", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "tp", managerSession: "s-mgr", agentSessionId: "w-parts" });
    const parts = [
      { type: "text", text: BRIEF },
      { type: "untrusted", text: "<!-- not instructions -->" },
    ];
    seedWorkerLog("w-parts", parts);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    expect((await manager.resumeOrphaned("tp")).status).toBe("resumed");
    await settle(() => manager.taskStatus("tp") === "completed", "tp completion");
    expect(seen[0]).toEqual(parts);
  });

  it("carries the recorded spawn origin through to the resumed worker", async () => {
    writeFileSync(SIDECAR, "");
    const label = { kind: "cron", task: "nightly", slotMs: 123, stamp: "2026-12-20 09:00" };
    seedOrphan({ taskId: "t-origin", managerSession: "s-mgr", agentSessionId: "w-origin", spawnOrigin: label });
    seedWorkerLog("w-origin", BRIEF);
    // Capture the config the resumed worker is built with: the label must
    // ride it so the worker's own log stamps its session_marker row.
    const configs: Array<Record<string, unknown>> = [];
    // The real chain past the config bag: a real Agent (built with the
    // captured config) dispatches its first context message over a real
    // hook bus carrying the session-log extension, whose handler turns
    // config.spawnOrigin into the durable session_marker row. Asserting the
    // LOG (not just the config) closes the fix-5 coverage gap: the factory
    // overlay, agent.config, and the marker writer all have to work.
    const hooks = createHooks();
    const logExt = (await createSessionLog(createMockCore() as any)) as any;
    hooks.on(HOOKS.CONTEXT_MESSAGE, logExt.hooks[HOOKS.CONTEXT_MESSAGE]);
    const workerSids: string[] = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (config) => {
        configs.push(config as Record<string, unknown>);
        const workerSid = `w-origin-log-${Date.now()}`;
        workerSids.push(workerSid);
        const { agent } = createFixture({
          hooks,
          sessionId: workerSid,
          config: config as Record<string, unknown>,
          sink: (config as { sink?: { emit: (event: OutputEvent) => void } }).sink ?? null,
        });
        return agent;
      },
      modelRegistry: {},
      config: {},
      maxIterations: 3,
      taskProfile: "default",
      spawnLogPath: SIDECAR,
      spawnLogPidAlive: () => false,
      sessionManager: { getAgent: () => undefined, getBus: () => undefined },
    });

    expect((await manager.resumeOrphaned("t-origin")).status).toBe("resumed");
    await settle(() => manager.taskStatus("t-origin") === "completed", "t-origin completion");
    expect(configs).toHaveLength(1);
    expect(configs[0]!.spawnOrigin).toEqual(label);

    // The resumed worker's own log carries the marker row.
    const workerLog = readFileSync(join(SESSIONS, `${workerSids[0]}.jsonl`), "utf8");
    const marker = workerLog
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.source === "session_marker");
    expect(marker).toBeDefined();
    expect(marker!.origin_kind).toBe("cron");
    expect(marker!.task).toBe("nightly");
    expect(marker!.slot).toBe("2026-12-20 09:00");
    expect(marker!.session_id).toBe(workerSids[0]);
  });

  it("refuses to re-dispatch a task that already reached a terminal state", async () => {
    // The orphan list is a boot snapshot; the task finishes inside this
    // lifetime, and the stale record must not re-run the brief.
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t9", managerSession: "s-mgr", agentSessionId: "w9" });
    seedWorkerLog("w9", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    expect((await manager.resumeOrphaned("t9")).status).toBe("resumed");
    await settle(() => manager.taskStatus("t9") === "completed", "t9 completion");
    expect((await manager.resumeOrphaned("t9")).status).toBe("not-orphaned");
    expect(seen.length).toBe(1);
  });
});

describe("resume delivery buffering", () => {
  it("buffers the result while the delegating session has no bus, lands it on attach", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t5", managerSession: "s-mgr", agentSessionId: "w5" });
    seedWorkerLog("w5", BRIEF);
    const seen: Array<unknown> = [];
    const buses = new Map<string, BusDouble>();
    const manager = managerFor(seen, buses);

    await manager.resumeOrphaned("t5");
    await settle(() => manager.taskStatus("t5") === "completed", "t5 completion");
    // No bus yet: the result must not be dropped and must not be misdelivered.
    expect(buses.size).toBe(0);

    const bus = busDouble();
    buses.set("s-mgr", bus);
    manager.flushDeliveries("s-mgr");
    expect(bus.enqueued.length).toBe(1);
    expect(JSON.stringify(bus.enqueued[0]!.content)).toContain("all done");
    // Flushing twice delivers once.
    manager.flushDeliveries("s-mgr");
    expect(bus.enqueued.length).toBe(1);
  });

  it("delivers straight through when the delegating session already has a bus", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t6", managerSession: "s-live", agentSessionId: "w6" });
    seedWorkerLog("w6", BRIEF);
    const seen: Array<unknown> = [];
    const bus = busDouble();
    const buses = new Map<string, BusDouble>([["s-live", bus]]);
    const manager = managerFor(seen, buses);

    await manager.resumeOrphaned("t6");
    await settle(() => bus.enqueued.length === 1, "the completion on the live bus");
    manager.flushDeliveries("s-live");
    expect(bus.enqueued.length).toBe(1);
  });

  it("still drops a result whose delegating session was never a resume target", async () => {
    // The pre-existing doctrine survives: a task result whose delegating
    // session has no bus is dropped -- never appended to some other agent's
    // context, and never buffered (only resumes buffer).
    const messages: unknown[] = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (config) => workerAgent([])(config) as never,
      modelRegistry: {},
      config: {},
      maxIterations: 3,
      taskProfile: "default",
      sessionManager: {
        getAgent: () => ({ addMessage: (m: unknown) => messages.push(m) }) as never,
        getBus: () => undefined,
      },
    });
    manager.deliverTaskCompletion("x1", "orphan result", { sessionId: "s-gone" });
    manager.flushDeliveries("s-gone");
    expect(messages.length).toBe(0);
  });
});

describe("resumeOrphans: the boot sweep", () => {
  it("re-dispatches every recoverable orphan and counts the refusals", async () => {
    const good = [
      {
        t: new Date().toISOString(),
        ev: "spawn",
        id: "ok-1",
        desc: `${BRIEF.slice(0, 139)}…`,
        session: "s-mgr",
        pid: deadPid(),
        host: hostname(),
      },
      { t: new Date().toISOString(), ev: "agent", id: "ok-1", agent: "w-ok" },
      {
        t: new Date().toISOString(),
        ev: "spawn",
        id: "lost",
        desc: "brief gone",
        session: "s-mgr",
        pid: deadPid(),
        host: hostname(),
      },
    ];
    writeFileSync(SIDECAR, good.map((l) => JSON.stringify(l)).join("\n") + "\n");
    seedWorkerLog("w-ok", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    const summary = await manager.resumeOrphans();
    expect(summary.resumed).toBe(1);
    expect(summary.refused).toBe(1);
    await settle(() => manager.taskStatus("ok-1") === "completed", "ok-1 completion");
    expect(seen).toEqual([BRIEF]);
  });
});

describe("the orphan view after a resume", () => {
  it("a resumed id stops reading as an orphan for the rest of this lifetime", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "to1", managerSession: "s-mgr", agentSessionId: "w-o1" });
    seedWorkerLog("w-o1", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    expect((await manager.orphanedTasks()).map((o) => o.taskId)).toEqual(["to1"]);
    expect((await manager.resumeOrphaned("to1")).status).toBe("resumed");
    await settle(() => manager.taskStatus("to1") === "completed", "to1 completion");

    // The fresh spawn re-records the id, so the stale boot snapshot must not
    // keep listing it beside the record this lifetime now holds.
    expect((await manager.orphanedTasks()).map((o) => o.taskId)).toEqual([]);
    const plan = await new PlanStatusTool({ taskManager: manager }).execute({});
    expect(plan.output).not.toContain("interrupted by restart");
    const status = await new TaskStatusTool({ taskManager: manager }).execute({ task_id: "to1" });
    expect(status.output).toContain("to1: completed");
  });

  it("a still-running resumed task reads as active work, never as an orphan too", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "to2", managerSession: "s-mgr", agentSessionId: "w-o2" });
    seedWorkerLog("w-o2", BRIEF);
    const seen: Array<unknown> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const manager = managerFor(seen, new Map(), gate);

    expect((await manager.resumeOrphaned("to2")).status).toBe("resumed");
    await settle(() => manager.taskStatus("to2") === "running", "the resumed worker to start");

    const plan = await new PlanStatusTool({ taskManager: manager }).execute({});
    expect(plan.output).toContain("to2");
    // One section, not two: the stale cache used to list the SAME running id
    // under "interrupted by restart" as well (the header itself is pre-existing
    // output; what must be gone is the row).
    const section = plan.output.slice(plan.output.indexOf("interrupted by restart:"));
    expect(section.trim()).toBe("interrupted by restart:");

    release();
    await settle(() => manager.taskStatus("to2") === "completed", "to2 completion");
  });
});

describe("SessionManager wiring: a reattached session flushes the buffer", () => {
  it("registerAgent lands the buffered result of a resumed task", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t7", managerSession: "s-mgr", agentSessionId: "w7" });
    seedWorkerLog("w7", BRIEF);

    const seen: Array<unknown> = [];
    const managerAgent = {
      sessionId: "s-mgr",
      addMessage: () => {},
      run: async () => ({ type: "completion", content: "" }),
    };
    const hooks = createHooks();
    const toolRegistry = createToolRegistry();
    const extensions = new ExtensionLoader({
      hooks,
      toolRegistry,
      services: createServiceRegistry(),
      configRegistry: new ConfigRegistry(),
      cliSubcommandRegistry: createSubcommandRegistry(),
      completion: createCompletionService(),
    });
    const buildAgent = async (config: Record<string, unknown>): Promise<AgentLike> => {
      if (config.sessionId === "s-mgr") return managerAgent as unknown as AgentLike;
      return workerAgent(seen)(config) as unknown as AgentLike;
    };
    const sm = new SessionManager({
      hooks: hooks as never,
      extensions,
      buildAgent,
      llmClient: new MockLLMClient() as never,
      modelRegistry: { "test-model": {} } as never,
      taskConfig: {
        maxIterations: 3,
        taskProfile: "default",
        spawnLogPath: SIDECAR,
      },
    });
    const tm = sm.getTaskManager()!;
    expect(tm).not.toBeNull();

    expect((await tm.resumeOrphaned("t7")).status).toBe("resumed");
    await settle(() => tm.taskStatus("t7") === "completed", "t7 completion");

    // The delegating session comes back (cold-log adoption reattaches by id);
    // the buffered completion rides its bus (checked at the queue, before any
    // async drain can move it).
    sm.registerAgent(managerAgent as unknown as AgentLike);
    const queued = sm.getBus("s-mgr")?.queue.join("\n") ?? "";
    expect(queued).toContain("all done");
  });
});

describe("boot auto-resume at the server wiring seam", () => {
  it("createWsServer re-dispatches a recoverable orphan with its full brief", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t8", managerSession: "s-mgr", agentSessionId: "w8", profile: "task-default" });
    seedWorkerLog("w8", BRIEF);

    const core = createWsMockCore();
    core.resolved.taskSpawnsPath = SIDECAR;
    const seen: Array<unknown> = [];
    const server = createWsServer(core, {
      buildAgent: (async (config: Record<string, unknown>) =>
        workerAgent(seen)(config)) as never,
    });
    try {
      await settle(() => seen.length === 1, "the boot sweep's worker run");
      expect(seen[0]).toBe(BRIEF);
    } finally {
      server.stopCleanupLoop();
      server.stopTaskManager();
    }
  });
});

describe("ws host shape: the registry is the flush seam that host actually has", () => {
  it("a boot-swept orphan's buffered result lands on the bus when its session reattaches", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "tws", managerSession: "s-mgr", agentSessionId: "w-ws" });
    seedWorkerLog("w-ws", BRIEF);

    const seen: Array<unknown> = [];
    // The reattaching manager session's own double: registry.create adopts the
    // id the sidecar recorded, so the agent must answer with THAT id. The bus
    // run loop starts at registration and drives the buffered completion
    // through agent.run, so the double answers the bus's minimal contract.
    const mgrTurns: Array<unknown> = [];
    const managerAgent = {
      sessionId: "s-mgr",
      model: "test-model",
      addMessage: () => {},
      resetCancel: () => {},
      run: async (prompt: unknown) => {
        mgrTurns.push(prompt);
        return { type: "completion", content: "" };
      },
    };
    const core = createWsMockCore();
    core.resolved.taskSpawnsPath = SIDECAR;
    // The ws host's shape, not the embedded one: its SessionManager is built
    // WITHOUT taskConfig (its TaskManager is published separately through
    // registry.setTaskManager), so the SessionManager-level cascade cannot
    // reach the tasks here.
    const server = createWsServer(core, {
      buildAgent: (async (config: Record<string, unknown>) =>
        config.sessionId === "s-mgr"
          ? (managerAgent as never)
          : (workerAgent(seen)(config) as never)) as never,
    });
    try {
      await settle(() => seen.length === 1, "the boot sweep's worker run");
      const tm = server.sessionRegistry.getTaskManager()!;
      expect(tm).not.toBeNull();
      await settle(() => tm.taskStatus("tws") === "completed", "the resumed task's completion");

      // Cold-log adoption reattaches the recorded session by id; the buffered
      // completion must ride that session's bus into its turn.
      const { sessionId } = await server.sessionRegistry.create({ sessionId: "s-mgr" });
      expect(sessionId).toBe("s-mgr");
      await settle(() => mgrTurns.length === 1, "the completion to reach the reattached session");
      expect(JSON.stringify(mgrTurns[0])).toContain("all done");
    } finally {
      server.stopCleanupLoop();
      server.stopTaskManager();
    }
  });
});

describe("doctrine: the old stance is gone from the sources", () => {
  const DOCTRINE_SOURCES = [
    "src/core/session/spawn-log.ts",
    "src/core/session/task-manager.ts",
    "src/extensions/subagents/subagents.ts",
    "src/core/core.config.json",
  ];
  const OLD_CLAIMS = [
    "nothing is ever auto-respawned",
    "nothing is auto-respawned",
    "nothing auto-respawns",
    "reruns it automatically",
    "not a scheduler input",
  ];

  it("no source still claims nothing is auto-respawned", () => {
    for (const rel of DOCTRINE_SOURCES) {
      const text = readFileSync(join(import.meta.dir, "../..", rel), "utf8");
      for (const claim of OLD_CLAIMS) {
        expect(text.includes(claim), `${rel} still says "${claim}"`).toBe(false);
      }
    }
  });

  it("the sidecar header documents the resume it now feeds", () => {
    const text = readFileSync(
      join(import.meta.dir, "../..", "src/core/session/spawn-log.ts"),
      "utf8",
    );
    expect(text).toContain("resumeOrphans");
  });
});
describe("resumeOrphaned: the claim", () => {
  it("two concurrent resumes of one orphan dispatch exactly one", async () => {
    writeFileSync(SIDECAR, "");
    seedOrphan({ taskId: "t-claim", managerSession: "s-mgr", agentSessionId: "w-claim" });
    seedWorkerLog("w-claim", BRIEF);
    const seen: Array<unknown> = [];
    const manager = managerFor(seen, new Map());

    const outcomes = await Promise.all([
      manager.resumeOrphaned("t-claim"),
      manager.resumeOrphaned("t-claim"),
    ]);

    expect(outcomes.filter((o) => o.status === "resumed")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "claimed")).toHaveLength(1);
    await settle(() => manager.taskStatus("t-claim") === "completed", "claim resume");
    expect(seen.length).toBe(1);
  });
});
