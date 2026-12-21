// Tests for TaskManager -- manages background task agents.

import { describe, it, expect } from "bun:test";
import { readdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskManager } from "@core/session/task-manager.ts";
import { TaskHandle, TASK_STATUS, MAX_TERMINAL_TASKS, type WorkerSessionStartedInfo } from "@core/session/task-types.ts";
import { makeProviderHealth } from "@core/session/provider-health.ts";
import { contentToText } from "@core/context/message.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { createHooks } from "@core/hooks.ts";
import { initializeLogger, resetLoggerForTesting, type LogEvent } from "@utils/logger.ts";
import { LlmError } from "@core/error.ts";
import { createConfigStore } from "@core/config/store.ts";
import { MockLLMClient, buildStreamResponse } from "../helpers.ts";
import { createFixture } from "../mocks/fixtures.ts";
import { MockTool } from "../mocks/tools.ts";

/** The harness structure a task result is delivered as. */
function resultParts(taskId: string, result: string) {
  return [
    { type: "text", text: `## Task ${taskId} completed\n` },
    { type: "untrusted", text: result },
  ];
}

// Poll until a condition holds (fails loudly on timeout) instead of a
// fixed sleep, which is racy under parallel test load. Async predicates
// (ledger file reads) are fine too.
async function settle(fn: () => boolean | Promise<boolean>, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 1));
  }
}

describe("TaskHandle", () => {
  it("creates with taskId and status", () => {
    const statusRef = { value: TASK_STATUS.RUNNING };
    const handle = new TaskHandle("task-1", statusRef, new AbortController());
    expect(handle.taskId).toBe("task-1");
    expect(handle.status).toBe(TASK_STATUS.RUNNING);
  });

  it("interrupt() aborts when running", () => {
    const statusRef = { value: TASK_STATUS.RUNNING };
    const abortController = new AbortController();
    const handle = new TaskHandle("task-1", statusRef, abortController);
    expect(handle.interrupt()).toBe(true);
    expect(abortController.signal.aborted).toBe(true);
  });

  it("interrupt() returns false when not running", () => {
    const statusRef = { value: TASK_STATUS.COMPLETED };
    const handle = new TaskHandle("task-1", statusRef, new AbortController());
    expect(handle.interrupt()).toBe(false);
  });
});

describe("TaskManager", () => {
  function createManager(options = {}) {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => ({} as any),
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 100,
      taskProfile: "default",
      ...options,
    });
  }

  describe("query methods with no tasks", () => {
    it("returns null for unknown task status", () => {
      expect(createManager().taskStatus("unknown")).toBeNull();
    });

    it("returns false for operations on unknown task", () => {
      const manager = createManager();
      expect(manager.sendFollowUp("unknown", "message")).toBe(false);
      expect(manager.interruptTask("unknown")).toBe(false);
    });
  });

  describe("sendFollowUp (steering only)", () => {
    // Fake task agent whose run hangs until released, keeping the task RUNNING.
    function makeHangingAgent(extra: Record<string, unknown> = {}) {
      let releaseRun!: () => void;
      const agent = {
        run: () => new Promise<void>((resolve) => { releaseRun = resolve; }),
        notifyCompletion: () => {},
        ...extra,
      };
      return { agent, releaseRun: () => releaseRun() };
    }

    function managerFor(agent: Record<string, unknown>) {
      return new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: async () => agent as any,
        modelRegistry: {} as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });
    }

    it("steers the running task agent via its steering queue", async () => {
      const steered: string[] = [];
      const added: unknown[] = [];
      const { agent, releaseRun } = makeHangingAgent({
        steer: (m: string) => steered.push(m),
        addMessage: (m: unknown) => added.push(m),
      });
      const manager = managerFor(agent);

      await manager.spawnTask("task-1", "Do it");
      // #launch builds the agent asynchronously after admission; wait for it.
      await settle(() => manager._test_tasks.get("task-1")!.agent !== null, "agent build");
      expect(manager.sendFollowUp("task-1", "steer me")).toBe(true);
      expect(steered).toEqual(["steer me"]);
      // No direct context append -- that could land between an
      // assistant(tool_calls) message and its tool results.
      expect(added).toHaveLength(0);

      releaseRun();
      await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "completion");
    });

    it("returns false when the agent cannot be steered (no addMessage back door)", async () => {
      const added: unknown[] = [];
      const { agent, releaseRun } = makeHangingAgent({
        addMessage: (m: unknown) => added.push(m),
      });
      const manager = managerFor(agent);

      await manager.spawnTask("task-1", "Do it");
      await settle(() => manager._test_tasks.get("task-1")!.agent !== null, "agent build");
      expect(manager.sendFollowUp("task-1", "back door")).toBe(false);
      expect(added).toHaveLength(0);

      releaseRun();
      await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "completion");
    });
  });

  // The step-2 gap: a subagent view's composer steers through this seam
  // (C2S taskFollowup), and a worker agent has NO MessageBus -- so the item
  // carried no id, emitted no QUEUE_UPDATE, and the box never showed it.
  describe("worker steer queue (the queue box for a subagent)", () => {
    /** A fake worker agent carrying the Agent steering seam (steer /
     *  steeringQueue / removeSteering / editSteering) under the contract the
     *  real-Agent pin below drives for real. */
    function workerAgent(sid = "worker-queue-1") {
      const steeringQueue: Array<{ content: string; onDelivered?: () => void; id?: string }> = [];
      let releaseRun!: () => void;
      const agent = {
        sessionId: sid,
        steeringQueue,
        run: () => new Promise<void>((resolve) => { releaseRun = resolve; }),
        notifyCompletion: () => {},
        steer: (content: string, onDelivered?: () => void, opts?: { id?: string }) => {
          steeringQueue.push({
            content,
            ...(onDelivered ? { onDelivered } : {}),
            ...(opts?.id !== undefined ? { id: opts.id } : {}),
          });
        },
        removeSteering: (id: string) => {
          const i = steeringQueue.findIndex((e) => e.id === id);
          if (i < 0) return false;
          steeringQueue.splice(i, 1);
          return true;
        },
        editSteering: (id: string, content: string) => {
          const item = steeringQueue.find((e) => e.id === id);
          if (!item) return false;
          item.content = content;
          return true;
        },
      };
      return { agent, steeringQueue, releaseRun: () => releaseRun() };
    }

    function managerFor(agent: Record<string, unknown>) {
      return new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: async () => agent as any,
        modelRegistry: {} as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });
    }

    /** QUEUE_UPDATE frames the observer relayed for this manager. */
    function queueUpdates(observed: unknown[]): Array<{ pending: number; preview: string; items: unknown[] }> {
      return observed
        .filter(
          (e) =>
            (e as { kind?: string }).kind === "activity" &&
            (e as { event?: { type?: number } }).event?.type === OUTPUT_EVENT.QUEUE_UPDATE,
        )
        .map((e) => (e as { event: { pending: number; preview: string; items: unknown[] } }).event);
    }

    it("a worker steer carries an id and re-attests the queue over the observer", async () => {
      const { agent, steeringQueue } = workerAgent();
      const manager = managerFor(agent);
      const observed: unknown[] = [];
      manager.setObserver((ev) => observed.push(ev));

      await manager.spawnTask("task-1", "Do it");
      await settle(() => manager._test_tasks.get("task-1")!.agent !== null, "agent build");

      expect(manager.sendFollowUp("task-1", "steer me")).toBe(true);

      const updates = queueUpdates(observed);
      expect(updates).toHaveLength(1);
      expect(updates[0]!.items).toEqual([{ id: expect.any(String), mode: "steer", text: "steer me" }]);
      // The id is not decorative: it addresses the item in the agent's own
      // steering queue, which is what cancel/edit act on.
      expect(steeringQueue.map((e) => e.id)).toEqual([
        (updates[0]!.items[0] as { id: string }).id,
      ]);
      expect(updates[0]!.pending).toBe(1);
      expect(updates[0]!.preview).toBe("steer me");

      // The model has now seen it: the drain settles the entry, and the box
      // re-attests empty at that moment (not at the next steer).
      steeringQueue.shift()!.onDelivered?.();
      const settled = queueUpdates(observed);
      expect(settled).toHaveLength(2);
      expect(settled[1]!.items).toEqual([]);
    });

    // The fake above stands in for the Agent steering seam; this one drives
    // the REAL Agent (bus-less, like a task worker) so a refactor of either
    // half cannot keep the suite green while the join is broken.
    it("the real Agent's steering queue is the view: id in, drain settles it out", async () => {
      const observed: unknown[] = [];
      let manager: TaskManager;
      const hold = new MockTool({
        name: "hold",
        execute: async () => {
          expect(manager.sendFollowUp("task-1", "steer me")).toBe(true);
          return "held";
        },
      });
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: "", toolCalls: [{ index: 0, name: "hold", arguments: "{}", id: "c1" }] }),
          buildStreamResponse({ content: "Done." }),
        ],
      });
      const { agent, toolRegistry } = createFixture({ mockLLM, sink: null });
      toolRegistry.register("hold", hold);
      manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: async () => agent as any,
        modelRegistry: {} as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });
      manager.setObserver((ev) => observed.push(ev));

      await manager.spawnTask("task-1", "Do it");
      await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "turn end");

      const updates = queueUpdates(observed);
      const id = (updates[0]!.items[0] as { id: string }).id;
      expect(id).toBeTruthy();
      // The real Agent parked it under that id, and the drain took it out.
      expect(agent.steeringQueue).toHaveLength(0);
      expect(updates.at(-1)!.items).toEqual([]);
    });

    it("a task ending with an undelivered steer re-attests the box empty", async () => {
      const { agent, steeringQueue, releaseRun } = workerAgent();
      const manager = managerFor(agent);
      const observed: unknown[] = [];
      manager.setObserver((ev) => observed.push(ev));

      await manager.spawnTask("task-1", "Do it");
      await settle(() => manager._test_tasks.get("task-1")!.agent !== null, "agent build");
      expect(manager.sendFollowUp("task-1", "never drained")).toBe(true);
      expect(queueUpdates(observed).at(-1)!.items).toHaveLength(1);

      // The turn ends with the steer still parked: no turn is left to drain
      // it, so the row must not survive as a claim the model will answer.
      releaseRun();
      await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "completion");

      const frames = queueUpdates(observed);
      expect(frames.at(-1)!.items).toEqual([]);
      expect(manager.workerQueueView("worker-queue-1")).toEqual([]);
      expect(steeringQueue).toHaveLength(1); // the parked item is the agent's, not the box's
    });
  });

  describe("spawnTask", () => {
    it("creates a task handle", async () => {
      const buildAgent = async (_config: Record<string, unknown>) => ({
        context: [],
        run: async () => "Task result",
        notifyCompletion: () => {},
      } as any);

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: { profilesPath: "./config/profiles" } as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      const handle = await manager.spawnTask("task-1", "Do something");
      expect(handle.taskId).toBe("task-1");
      expect([TASK_STATUS.RUNNING, TASK_STATUS.COMPLETED]).toContain(handle.status as typeof TASK_STATUS.RUNNING | typeof TASK_STATUS.COMPLETED);
    });

    it("stamps a spawn-origin label onto the built agent's config, and only when given", async () => {
      const seen: Array<Record<string, unknown> | null> = [];
      const buildAgent = async (config: Record<string, unknown>) => {
        seen.push(config);
        return { context: [], run: async () => "done", notifyCompletion: () => {} } as any;
      };
      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: {} as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });
      const label = { kind: "cron", task: "t", slotMs: 123, stamp: "2026-12-20 09:00" };
      await manager.spawnTask("origin-1", "go", { spawnOrigin: label });
      await manager.spawnTask("origin-2", "go");
      expect(seen[0]!.spawnOrigin).toEqual(label);
      expect("spawnOrigin" in seen[1]!).toBe(false);
    });

    it("refuses to reuse a live task id", async () => {
      let release!: () => void;
      const buildAgent = async (_config: Record<string, unknown>) => ({
        context: [],
        run: () => new Promise<string>((resolve) => { release = () => resolve("done"); }),
        notifyCompletion: () => {},
      } as any);

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      const first = await manager.spawnTask("dup", "first");
      let msg = "";
      try {
        await manager.spawnTask("dup", "second");
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("task id already in use");
      // The first task is untouched by the refused collision.
      expect(manager.taskStatus("dup")).toBe(TASK_STATUS.RUNNING);
      release();
      await first.done;
    });

    it("refuses a concurrent same-id spawn during the planning window (C-M2)", async () => {
      let release!: () => void;
      const builds: string[] = [];
      const buildAgent = async (config: Record<string, unknown>) => {
        builds.push(String(config.model));
        return {
          context: [],
          run: () => new Promise<string>((resolve) => { release = () => resolve("done"); }),
          notifyCompletion: () => {},
        } as any;
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      // The second spawn starts while the first is still awaiting its profile
      // load / model plan. Before the synchronous reservation, both calls
      // passed the collision check and the second's registration silently
      // replaced the first registry entry, orphaning the first task.
      const first = manager.spawnTask("dup", "first");
      const second = manager.spawnTask("dup", "second");
      await expect(second).rejects.toThrow(/task id already in use/);
      const handle = await first;
      expect(handle.status).toBe(TASK_STATUS.RUNNING);
      expect(manager.taskStatus("dup")).toBe(TASK_STATUS.RUNNING);
      await settle(() => builds.length === 1, "first task builds");
      release();
      const completion = await handle.done;
      expect(completion.status).toBe(TASK_STATUS.COMPLETED);
      // The losing spawn launched nothing.
      expect(builds).toHaveLength(1);
    });

    it("a planning-window snapshot omits the profile key (omit-when-absent on #infoOf)", async () => {
      let release!: () => void;
      const builds: string[] = [];
      const buildAgent = async (config: Record<string, unknown>) => {
        builds.push(String(config.model));
        return {
          context: [],
          run: () => new Promise<string>((resolve) => { release = () => resolve("done"); }),
          notifyCompletion: () => {},
        } as any;
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      // Unawaited: the entry registers synchronously and the spawn suspends
      // at its first await (profile load / plan), so the planning window is
      // readable through the SYNC listTasks() right here -- the one moment
      // agentConfig.profileName is not yet stamped.
      const pending = manager.spawnTask("task-plan-window", "planning window");
      const info = manager.listTasks().find((t) => t.taskId === "task-plan-window");
      expect(info).toBeDefined();
      // The key must be ABSENT, never `profile: null`: an unconditional key
      // would widen every old-frame consumer's byte-identity (the gate's
      // whole contract, shared with agentSessionId/runDir).
      expect("profile" in info!).toBe(false);

      const handle = await pending;
      await settle(() => builds.length === 1, "planning resolves");
      release();
      await handle.done;
      // After planning resolves the same snapshot CARRIES the profile.
      const after = manager.listTasks().find((t) => t.taskId === "task-plan-window");
      expect(after?.profile).toBe("default");
    });

    it("allows reusing a terminal task id (long-lived managers)", async () => {
      const buildAgent = async (_config: Record<string, unknown>) => ({
        context: [],
        run: async () => ({ type: "completion", content: "r" }),
        notifyCompletion: () => {},
      } as any);

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: {} as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      const first = await manager.spawnTask("reuse", "one");
      await first.done;
      const second = await manager.spawnTask("reuse", "two");
      expect(second.taskId).toBe("reuse");
      await second.done;
    });

    it("uses custom worker model when provided", async () => {
      let agentConfig: Record<string, unknown> | null = null;
      const buildAgent = async (config: Record<string, unknown>) => {
        agentConfig = config;
        return {
          context: [],
          run: async () => "result",
          notifyCompletion: () => {},
        } as any;
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "default-model" } as any,
        config: { profilesPath: "./config/profiles" } as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      await manager.spawnTask("task-1", "Do something", { workerModel: "custom-model" });
      expect((agentConfig as any)?.model).toBe("custom-model");
    });

    it("names the worker profile and pins its manager flag in agentConfig (meta-leak regression)", async () => {
      // Session runs the meta manager profile; a delegate_task without an
      // explicit profile must build the worker as task-default with
      // managerProfile false, not fall through to the session profile.
      let agentConfig: Record<string, unknown> | null = null;
      const buildAgent = async (config: Record<string, unknown>) => {
        agentConfig = config;
        return { context: [], run: async () => "result", notifyCompletion: () => {} } as any;
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "default-model" } as any,
        config: { profilesPath: "./config/profiles" } as any,
        maxIterations: 100,
        taskProfile: "task-default",
        profileManager: {
          // Frontmatter-only profile: body is "" -- must reach the factory
          // as "" (explicit), never dropped for the session profile's body.
          getProfile: (name: string) =>
            name === "task-default"
              ? { body: "", model: undefined, group: undefined, whitelistTools: undefined, blacklistTools: undefined, manager: false, aspects: [] }
              : null,
        } as any,
      });

      await manager.spawnTask("task-leak", "Do something");
      expect((agentConfig as any)?.profileName).toBe("task-default");
      expect((agentConfig as any)?.managerProfile).toBe(false);
      expect((agentConfig as any)?.profileBody).toBe("");
    });

    it("tracks active tasks and provides task counts", async () => {
      let resolveRun1: () => void;
      let resolveRun2: () => void;
      const buildAgent = async () => ({
        context: [],
        run: async () => new Promise<void>((resolve) => {
          // Keep tasks running until explicitly resolved
          if (!resolveRun1) resolveRun1 = resolve;
          else resolveRun2 = resolve;
        }),
        notifyCompletion: () => {},
      } as any);

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent,
        modelRegistry: { default: "test-model" } as any,
        config: { profilesPath: "./config/profiles", customKey: "customValue" } as any,
        maxIterations: 100,
        taskProfile: "default",
      });

      // Initially no tasks
      expect(manager.activeTasks()).toEqual([]);
      expect(manager.taskCounts()).toBeNull();
      expect(manager.progressMessage()).toBeNull();

      // Spawn two tasks
      await manager.spawnTask("task-1", "First task");
      await manager.spawnTask("task-2", "Second task");

      // Verify active tasks tracking
      expect(manager.activeTasks()).toEqual(["task-1", "task-2"]);
      expect(manager.taskCounts()).toEqual([2, 2]);
      expect(manager.progressMessage()).toBe("2 tasks running");

      // Verify config is accessible
      expect(manager.config).toHaveProperty("customKey", "customValue");

      // Complete one task; wait for the manager to observe it
      resolveRun1!();
      await settle(() => manager.activeTasks().length === 1, "task-1 completion");

      expect(manager.activeTasks()).toEqual(["task-2"]);
      expect(manager.taskCounts()).toEqual([1, 2]);
      expect(manager.progressMessage()).toBe("1 task running");

      // Complete second task
      resolveRun2!();
      await settle(() => manager.activeTasks().length === 0, "task-2 completion");

      expect(manager.activeTasks()).toEqual([]);
      expect(manager.taskCounts()).toBeNull();
      expect(manager.progressMessage()).toBeNull();
    });
  });

  describe("fan-out placement", () => {
    it("two simultaneous group spawns never double-book a capped lane", async () => {
      // Regression: #warmPlace dropped the `placing` reservation before its
      // slot await and committed on a stale occupancy snapshot, so two
      // sibling placements that resumed inside each other's window both saw
      // the lane free and started on it (cap 1 -> two concurrent turns on one
      // provider). The sync profileManager removes the profile-read fs await
      // from #planForSpawn, pinning the spawn continuations into that
      // worst-case microtask interleaving.
      let arrived = 0;
      let bothHere!: () => void;
      const gate = new Promise<void>((res) => (bothHere = res));
      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        profileManager: { getProfile: () => null } as never,
        buildAgent: async () => ({
          run: async () => {
            arrived++;
            if (arrived === 2) bothHere();
            // Escape hatch: with a serialization bug the two workers still
            // arrive together; the assertion below catches it. Never hang.
            await Promise.race([gate, new Promise((r) => setTimeout(r, 1500))]);
            return { type: "completion", content: "done" };
          },
        } as never),
        modelRegistry: {
          "p1/q": { name: "q", temperature: null, contextLimit: 131072, tags: [] },
          "p2/q": { name: "q", temperature: null, contextLimit: 131072, tags: [] },
        } as never,
        config: { modelGroups: { pair: ["q"] } } as never,
        maxIterations: 1,
        taskProfile: "default",
        lanesPerProvider: 1,
      });
      const [ha, hb] = await Promise.all([
        manager.spawnTask("t1", "go", { group: "pair" }),
        manager.spawnTask("t2", "go", { group: "pair" }),
      ]);
      await Promise.all([ha.done, hb.done]);
      const lanes = [manager.taskLane("t1")?.provider, manager.taskLane("t2")?.provider].sort();
      expect(lanes).toEqual(["p1", "p2"]);
    });
  });

  describe("interruptTasksForSession", () => {
    // Agent whose run() stays pending until its abortSignal fires --
    // #driveTurn assigns agent.abortSignal before calling run(), so the mock
    // reads it off `this` at call time.
    const hangingBuildAgent = async () =>
      ({
        abortSignal: null as AbortSignal | null,
        run: function (this: { abortSignal: AbortSignal }) {
          return new Promise((_resolve: (v?: unknown) => void, reject: (e: Error) => void) => {
            if (this.abortSignal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            this.abortSignal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
        notifyCompletion: () => {},
      }) as any;

    it("aborts only RUNNING tasks owned by the session and returns the count", async () => {
      const manager = createManager({ buildAgent: hangingBuildAgent });

      await manager.spawnTask("t-a1", "work", { managerAgent: { sessionId: "sess-a" } });
      await manager.spawnTask("t-a2", "work", { managerAgent: { sessionId: "sess-a" } });
      await manager.spawnTask("t-b1", "work", { managerAgent: { sessionId: "sess-b" } });
      await manager.spawnTask("t-0", "work"); // no delegating session

      expect(manager.activeTasks()).toEqual(["t-a1", "t-a2", "t-b1", "t-0"]);
      expect(manager.interruptTasksForSession("sess-a")).toBe(2);

      await settle(() => manager.taskStatus("t-a1") === TASK_STATUS.CANCELLED, "t-a1 -> CANCELLED");
      await settle(() => manager.taskStatus("t-a2") === TASK_STATUS.CANCELLED, "t-a2 -> CANCELLED");
      // Other sessions' tasks and null-sessionId tasks are untouched.
      expect(manager.taskStatus("t-b1")).toBe(TASK_STATUS.RUNNING);
      expect(manager.taskStatus("t-0")).toBe(TASK_STATUS.RUNNING);

      // Clean up the survivors so no run promises stay pending.
      manager.interruptTask("t-b1");
      manager.interruptTask("t-0");
      await settle(() => manager.activeTasks().length === 0, "survivor cleanup");
    });

    it("returns 0 for unknown sessions and leaves non-running tasks alone", async () => {
      const manager = createManager({
        buildAgent: async () =>
          ({ run: async () => ({ type: "completion", content: "done" }), notifyCompletion: () => {} } as any),
      });
      await manager.spawnTask("t-a", "work", { managerAgent: { sessionId: "sess-a" } });
      await settle(() => manager.taskStatus("t-a") === TASK_STATUS.COMPLETED, "t-a -> COMPLETED");

      expect(manager.interruptTasksForSession("no-such-session")).toBe(0);
      // The task is completed, so nothing for the cascade to abort.
      expect(manager.interruptTasksForSession("sess-a")).toBe(0);
    });
  });

  describe("task failure reporting", () => {
    // Capture logger.error output via the "log" hook (no mock.module).
    function captureLoggedErrors(): string[] {
      resetLoggerForTesting();
      const hooks = createHooks();
      const lines: string[] = [];
      hooks.on("log", (data) => {
        const ev = data as LogEvent;
        if (ev.level === "error") lines.push(ev.message);
      });
      initializeLogger({ hooks, minLevel: "error", target: "none" });
      return lines;
    }

    function managerWithRun(run: () => Promise<unknown>, onResult: (r: string) => void) {
      return createManager({
        buildAgent: async () =>
          ({ run, notifyCompletion: (r: string) => onResult(r) }) as any,
      });
    }

    it("logs unexpected failures with a stack; model gets the message only", async () => {
      const logged = captureLoggedErrors();
      try {
        let delivered = "";
        const manager = managerWithRun(
          async () => { throw new Error("null deref bug"); },
          (r) => { delivered = r; },
        );
        await manager.spawnTask("t-boom", "work");
        await settle(() => manager.taskStatus("t-boom") === TASK_STATUS.FAILED, "t-boom -> FAILED");

        // The delegating model's result is message-only -- no stack.
        expect(delivered).toBe("Task failed: null deref bug");
        const line = logged.find((m) => m.includes("t-boom"));
        expect(line).toBeDefined();
        expect(line).toContain("null deref bug");
        // formatError() appends the full stack for unexpected errors.
        expect(/\n\s+at\s/.test(line!)).toBe(true);
      } finally {
        resetLoggerForTesting();
      }
    });

    it("logs nothing for expected failures; model still gets the message only", async () => {
      const logged = captureLoggedErrors();
      try {
        let delivered = "";
        const manager = managerWithRun(
          async () => { throw LlmError.Api("HTTP 400 bad input", 400); },
          (r) => { delivered = r; },
        );
        await manager.spawnTask("t-api", "work");
        await settle(() => manager.taskStatus("t-api") === TASK_STATUS.FAILED, "t-api -> FAILED");

        // Expected errors are the task result, not a log line: the failure is
        // already delivered to the delegating model and queryable via the task record.
        expect(delivered).toBe("Task failed: HTTP 400 bad input");
        expect(logged.find((m) => m.includes("t-api"))).toBeUndefined();
      } finally {
        resetLoggerForTesting();
      }
    });

    it("logs nothing for cancellations", async () => {
      const logged = captureLoggedErrors();
      try {
        let delivered = "";
        const manager = managerWithRun(
          async () => { throw LlmError.Cancelled("user cancelled"); },
          (r) => { delivered = r; },
        );
        await manager.spawnTask("t-cancel", "work");
        await settle(() => manager.taskStatus("t-cancel") === TASK_STATUS.CANCELLED, "t-cancel -> CANCELLED");

        expect(delivered).toBe("Task aborted");
        expect(logged.length).toBe(0);
      } finally {
        resetLoggerForTesting();
      }
    });
  });

  describe("deliverTaskCompletion", () => {
    it("steers result via the delegating session's bus without also adding to context", () => {
      const enqueued: Array<{ content: any; source?: string; steering?: boolean; system?: boolean }> = [];
      const added: any[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => ({
          addMessage(msg: any) { added.push(msg); },
        }) as any,
        getBus: () => ({
          enqueue: (msg: any, opts?: { source?: string; steering?: boolean; system?: boolean }) =>
            enqueued.push({ content: msg, source: opts?.source, steering: opts?.steering, system: opts?.system }),
        }) as any,
      } as any);

      manager.deliverTaskCompletion("task-1", "Result text", { sessionId: "sess-a" });

      // Exactly one injection: the bus path only. The bus run loop appends
      // the enqueued content to the manager's context via agent.run(), so a
      // direct addMessage() here as well would double it.
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]!.source).toBe("harness");
      // The owner's ruling: a completion STEERS into the busy session (the
      // plain-queue slot makes it wait for the run to end end-to-end) and
      // carries the system tag (never in the user's queue box).
      expect(enqueued[0]!.steering).toBe(true);
      expect(enqueued[0]!.system).toBe(true);
      const enqueuedText = contentToText(enqueued[0]!.content);
      expect(enqueuedText).toContain("## Task task-1 completed");
      expect(enqueuedText).toContain("Result text");
      expect(added).toHaveLength(0);
    });

    it("falls back to direct context add when no bus is wired", () => {
      const managerContext: any[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => ({
          context: managerContext,
          addMessage(msg: any) { managerContext.push(msg); },
        }) as any,
      });

      manager.deliverTaskCompletion("task-1", "Result text");

      expect(managerContext).toHaveLength(1);
      expect(managerContext[0].role).toBe("harness");
      // Trusted framing around the raw (unescaped) model result.
      expect(managerContext[0].content).toEqual(resultParts("task-1", "Result text"));
    });

    it("enqueues results with harness provenance (bus path)", () => {
      const enqueued: Array<{ content: any; source?: string }> = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => null,
        getBus: () => ({
          enqueue: (content: any, opts?: { source?: string }) =>
            enqueued.push({ content, source: opts?.source }),
        }),
      } as any);

      manager.deliverTaskCompletion("task-1", "Result text", { sessionId: "sess-a" });

      expect(enqueued).toHaveLength(1);
      // Harness structure: trusted framing + raw result in an untrusted
      // part (stored raw on disk, mangled only at the wire).
      expect(enqueued[0]!.content).toEqual(resultParts("task-1", "Result text"));
      expect(enqueued[0]!.source).toBe("harness");
    });

    it("tags the no-bus fallback message with harness provenance", () => {
      const added: any[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => ({ addMessage(msg: any) { added.push(msg); } }) as any,
      });

      manager.deliverTaskCompletion("task-1", "Result text");

      expect(added).toHaveLength(1);
      expect(added[0].role).toBe("harness");
      expect(added[0].source).toBe("harness");
      expect(added[0].content).toEqual(resultParts("task-1", "Result text"));
    });

    it("handles missing session manager and bus gracefully", () => {
      const manager = createManager();
      expect(() => manager.deliverTaskCompletion("task-1", "result")).not.toThrow();
    });

    it("routes result to the spawning agent's session bus", () => {
      const enqueued: Record<string, Array<Array<Record<string, unknown>>>> = {
        "sess-a": [],
        "sess-b": [],
      };
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => null,
        getBus: (sessionId: string) =>
          sessionId in enqueued
            ? { enqueue: (m: any) => enqueued[sessionId]!.push(m) }
            : undefined,
      } as any);

      manager.deliverTaskCompletion("task-1", "Result text", { sessionId: "sess-a" });

      expect(enqueued["sess-a"]).toHaveLength(1);
      const routed = contentToText(enqueued["sess-a"]![0]);
      expect(routed).toContain("## Task task-1 completed");
      expect(routed).toContain("Result text");
      expect(enqueued["sess-b"]).toHaveLength(0);
    });

    it("drops the result when the delivery session has no bus (deleted session / non-session delegator)", () => {
      const added: unknown[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => ({ addMessage(msg: any) { added.push(msg); } }) as any,
        getBus: () => undefined, // e.g. a deleted session or a task agent with no session entry
      } as any);

      manager.deliverTaskCompletion("task-1", "Result text", { sessionId: "no-such-session" });

      // Misdelivery to an unrelated session is worse than dropping the result.
      expect(added).toHaveLength(0);
    });

    it("appends directly when the session manager exposes no getBus", () => {
      const added: unknown[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => ({ addMessage(msg: any) { added.push(msg); } }) as any,
      } as any);

      manager.deliverTaskCompletion("task-1", "Result text", { sessionId: "sess-a" });

      expect(added).toHaveLength(1);
    });

    it("spawnTask delivers completion to the managerAgent's session bus", async () => {
      const enqueued: Record<string, Array<Array<Record<string, unknown>>>> = {
        "sess-a": [],
        "sess-b": [],
      };
      // Mirrors the real Agent: notifyCompletion() delegates to sink.onTaskComplete.
      let sink: any;
      const buildAgent = async (config: any) => {
        sink = config.sink;
        return {
          run: async () => ({ type: "completion", content: "task done" }),
          notifyCompletion: (result: string) => sink?.onTaskComplete?.(result),
        };
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: buildAgent as any,
        modelRegistry: { default: "test-model" } as any,
        config: { profilesPath: "./config/profiles" } as any,
        maxIterations: 100,
        taskProfile: "default",
      });
      manager.setSessionManager({
        getAgent: () => null,
        getBus: (sessionId: string) =>
          sessionId in enqueued
            ? { enqueue: (m: any) => enqueued[sessionId]!.push(m) }
            : undefined,
      } as any);

      await manager.spawnTask("task-1", "Do it", { managerAgent: { sessionId: "sess-a" } });
      // runTask is fire-and-forget; give it a tick to settle.
      await new Promise((r) => setTimeout(r, 10));

      expect(enqueued["sess-a"]).toHaveLength(1);
      const delivered = contentToText(enqueued["sess-a"]![0]);
      expect(delivered).toContain("## Task task-1 completed");
      expect(delivered).toContain("task done");
      expect(enqueued["sess-b"]).toHaveLength(0);
    });

    it("the heading word follows the terminal status; unset stays completed", () => {
      const enqueued: string[] = [];
      const manager = createManager();
      manager.setSessionManager({
        getAgent: () => null,
        getBus: () => ({ enqueue: (content: any) => enqueued.push(contentToText(content)) }),
      } as any);

      manager.deliverTaskCompletion("task-c", "Task aborted", { sessionId: "sess-a" }, TASK_STATUS.CANCELLED);
      manager.deliverTaskCompletion("task-f", "Task failed: boom", { sessionId: "sess-a" }, TASK_STATUS.FAILED);
      manager.deliverTaskCompletion("task-o", "Result text", { sessionId: "sess-a" }, TASK_STATUS.COMPLETED);
      manager.deliverTaskCompletion("task-u", "Result text", { sessionId: "sess-a" });

      expect(enqueued[0]).toContain("## Task task-c aborted");
      expect(enqueued[1]).toContain("## Task task-f failed");
      expect(enqueued[2]).toContain("## Task task-o completed");
      // Unset stays "completed": the callers that predate statuses (workflow
      // run summaries) mean completion; delivery only fires on a terminal.
      expect(enqueued[3]).toContain("## Task task-u completed");
    });

    it("an aborted task's notice heads 'aborted', not 'completed' (the owner's abort scenario)", async () => {
      const enqueued: Array<Array<Record<string, unknown>>> = [];
      // Mirrors the real Agent: notifyCompletion() delegates to
      // sink.onTaskComplete. run() BLOCKS until the abort signal fires, so
      // the interrupt lands mid-turn -- the owner's exact scenario (cancel a
      // running agent; the manager's notice must not claim "completed").
      let sink: any;
      const buildAgent = async (config: any) => {
        sink = config.sink;
        let rejectRun!: (e: Error) => void;
        const gate = new Promise<never>((_, rej) => { rejectRun = rej; });
        let signal: AbortSignal | undefined;
        return {
          get abortSignal() { return signal; },
          set abortSignal(s: AbortSignal | undefined) {
            signal = s;
            // Both orderings: the signal may already be aborted when
            // driveTurn assigns it (interrupt before the turn started).
            if (s?.aborted) rejectRun(new Error("aborted"));
            else s?.addEventListener("abort", () => rejectRun(new Error("aborted")), { once: true });
          },
          run: () => gate,
          notifyCompletion: (result: string) => sink?.onTaskComplete?.(result),
        };
      };

      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: buildAgent as any,
        modelRegistry: { default: "test-model" } as any,
        config: { profilesPath: "./config/profiles" } as any,
        maxIterations: 100,
        taskProfile: "default",
      });
      manager.setSessionManager({
        getAgent: () => null,
        getBus: () => ({ enqueue: (m: any) => enqueued.push(m) }),
      } as any);

      await manager.spawnTask("abort-me", "run for a while", { managerAgent: { sessionId: "sess-a" } });
      // Wait for RUNNING so the interrupt takes the abort path (the queued
      // path settles without delivering a notice).
      await settle(() => manager.taskStatus("abort-me") === TASK_STATUS.RUNNING, "running");
      manager.interruptTask("abort-me");
      await settle(() => enqueued.length > 0, "the completion notice");
      const delivered = contentToText(enqueued[0]);
      expect(delivered).toContain("## Task abort-me aborted");
      expect(delivered).toContain("Task aborted");
    });
  });
});

describe("task registry release", () => {
  function makeManager(buildAgent: (config: Record<string, unknown>) => Promise<any>) {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: buildAgent as any,
      modelRegistry: { default: "test-model" } as any,
      config: { profilesPath: "./config/profiles" } as any,
      maxIterations: 100,
      taskProfile: "default",
    });
  }

  it("releases the agent reference when a task completes", async () => {
    const manager = makeManager(async () => ({
      run: async () => ({ type: "completion", content: "done" }),
      notifyCompletion: () => {},
    }));
    await manager.spawnTask("task-1", "Do it");
    await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "completion");
    // The slim entry survives (status stays queryable) but the Agent -- and
    // with it the task's full message context -- is no longer pinned.
    expect(manager._test_tasks.get("task-1")!.agent).toBeNull();
    expect(manager.taskStatus("task-1")).toBe(TASK_STATUS.COMPLETED);
    expect(manager.sendFollowUp("task-1", "late message")).toBe(false);
  });

  it("fires session:end through the finished agent's own hooks", async () => {
    const ended: Array<{ hook: string; sessionId: string }> = [];
    const agent = {
      sessionId: "task-agent-9",
      hooks: {
        notifyHooks: (hook: string, data: { sessionId: string }) => {
          ended.push({ hook, sessionId: data.sessionId });
          return Promise.resolve();
        },
      },
      run: async () => ({ type: "completion", content: "done" }),
      notifyCompletion: () => {},
    };
    const manager = makeManager(async () => agent);
    await manager.spawnTask("task-1", "Do it");
    await settle(() => ended.length > 0, "session:end");
    expect(ended).toEqual([{ hook: "session:end", sessionId: "task-agent-9" }]);
  });

  it("interrupt during the build window still fires session:end on the discarded agent", async () => {
    const ended: Array<{ hook: string; sessionId: string }> = [];
    let runs = 0;
    let finishBuild!: () => void;
    const built = new Promise<void>((resolve) => (finishBuild = resolve));
    const manager = makeManager(async () => {
      await built; // hold the build open while the task is interrupted
      return {
        sessionId: "task-agent-11",
        hooks: {
          notifyHooks: (hook: string, data: { sessionId: string }) => {
            ended.push({ hook, sessionId: data.sessionId });
            return Promise.resolve();
          },
        },
        run: async () => {
          runs++;
          return { type: "completion", content: "never" };
        },
        notifyCompletion: () => {},
      };
    });
    const handle = await manager.spawnTask("task-1", "Do it");
    expect(manager.taskStatus("task-1")).toBe(TASK_STATUS.RUNNING); // started, still building
    expect(manager.interruptTask("task-1")).toBe(true); // aborts the never-run agent
    finishBuild();
    const completion = await handle.done;
    expect(completion.status).toBe(TASK_STATUS.CANCELLED);
    expect(runs).toBe(0); // the turn never ran
    expect(ended).toEqual([{ hook: "session:end", sessionId: "task-agent-11" }]);
  });

  it("releases the agent reference when a task fails", async () => {
    const manager = makeManager(async () => ({
      run: async () => {
        throw new Error("boom");
      },
      notifyCompletion: () => {},
    }));
    await manager.spawnTask("task-1", "Do it");
    await settle(() => manager.taskStatus("task-1") === TASK_STATUS.FAILED, "failure");
    expect(manager._test_tasks.get("task-1")!.agent).toBeNull();
  });

  it("releases the agent reference when a task is interrupted", async () => {
    const manager = makeManager(async () => {
      const agent: any = { notifyCompletion: () => {} };
      agent.run = () =>
        new Promise((_resolve, reject) => {
          // TaskManager assigns agent.abortSignal before invoking run().
          agent.abortSignal.addEventListener("abort", () =>
            reject(LlmError.Cancelled("aborted")),
          );
        });
      return agent;
    });
    const handle = await manager.spawnTask("task-1", "Do it");
    handle.interrupt();
    await settle(() => manager.taskStatus("task-1") === TASK_STATUS.CANCELLED, "cancellation");
    expect(manager._test_tasks.get("task-1")!.agent).toBeNull();
  });

  it("keeps a running task's agent until it settles", async () => {
    let release!: () => void;
    const manager = makeManager(async () => ({
      run: () => new Promise<void>((resolve) => { release = resolve; }),
      notifyCompletion: () => {},
    }));
    await manager.spawnTask("task-1", "Do it");
    // Yield a tick so #runTask enters agent.run, then check liveness.
    await new Promise((r) => setTimeout(r, 5));
    expect(manager._test_tasks.get("task-1")!.agent).not.toBeNull();
    release();
    await settle(() => manager.taskStatus("task-1") === TASK_STATUS.COMPLETED, "completion");
    expect(manager._test_tasks.get("task-1")!.agent).toBeNull();
  });
});

describe("provider lanes (capacity lite)", () => {
  // Poll until a condition holds (fails loudly on timeout).
  async function settle(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  function makeLanedManager(
    opts: { lanes?: number; failBuild?: () => boolean; providers?: Array<Record<string, unknown>> } = {},
  ) {
    const runs: Array<{ model: string; release: () => void }> = [];
    let builds = 0;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        builds++;
        if (opts.failBuild?.()) throw new Error("boom");
        let release!: () => void;
        runs.push({
          model: String((cfg as Record<string, unknown>).model ?? ""),
          release: () => release(),
        });
        return {
          run: () => new Promise<void>((resolve) => { release = resolve; }),
          notifyCompletion: () => {},
        } as never;
      },
      modelRegistry: {} as never,
      config: { providers: opts.providers ?? [] } as never,
      maxIterations: 100,
      taskProfile: "default",
      lanesPerProvider: opts.lanes,
    });
    return { manager, runs, buildCount: () => builds };
  }

  const spawn = (m: TaskManager, id: string, model: string, extra = {}) =>
    m.spawnTask(id, "do it", { workerModel: model, ...extra } as never);

  it("cap 1: second same-provider task queues and starts on release", async () => {
    const { manager, runs, buildCount } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m");
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.RUNNING && runs.length === 1, "t1 running");

    await spawn(manager, "t2", "p1/m");
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);
    expect(buildCount()).toBe(1); // queued tasks do not even build

    runs[0]!.release();
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.COMPLETED, "t1 done");
    await settle(() => manager.taskStatus("t2") === TASK_STATUS.RUNNING, "t2 admitted");
  });

  it("cap 1: different providers run concurrently", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m");
    await spawn(manager, "t2", "p2/m");
    await settle(() => runs.length === 2, "both started");
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.RUNNING);
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.RUNNING);
    runs.forEach((r) => r.release());
  });

  it("cap 2: third task queues behind two", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 2 });
    await spawn(manager, "t1", "p1/m");
    await spawn(manager, "t2", "p1/m");
    await spawn(manager, "t3", "p1/m");
    await settle(() => runs.length === 2, "two running");
    expect(manager.taskStatus("t3")).toBe(TASK_STATUS.QUEUED);
    runs[0]!.release();
    await settle(() => manager.taskStatus("t3") === TASK_STATUS.RUNNING, "t3 admitted");
    runs[1]!.release();
  });

  it("provider taskLanes raises that lane only; others keep the global cap", async () => {
    const { manager, runs } = makeLanedManager({
      lanes: 1,
      providers: [{ name: "p1", taskLanes: 2 }],
    });
    await spawn(manager, "t1", "p1/a");
    await spawn(manager, "t2", "p1/b");
    await settle(() => runs.length === 2, "p1 runs two");
    await spawn(manager, "t3", "p1/c");
    expect(manager.taskStatus("t3")).toBe(TASK_STATUS.QUEUED);
    await spawn(manager, "t4", "p2/a");
    await settle(() => manager.taskStatus("t4") === TASK_STATUS.RUNNING, "p2 runs its own");
    await spawn(manager, "t5", "p2/b");
    expect(manager.taskStatus("t5")).toBe(TASK_STATUS.QUEUED); // p2 stays cap 1
    runs.forEach((r) => r.release());
  });

  it("provider taskLanes caps a lane while the global is unlimited", async () => {
    const { manager, runs } = makeLanedManager({
      providers: [{ name: "p1", taskLanes: 1 }],
    });
    await spawn(manager, "t1", "p1/a");
    await spawn(manager, "t2", "p1/b");
    await settle(() => runs.length === 1, "t1 running");
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);
    runs[0]!.release();
    await settle(() => manager.taskStatus("t2") === TASK_STATUS.RUNNING, "t2 admitted");
  });

  it("provider taskLanes below 1 means unlimited on that lane", async () => {
    const { manager, runs } = makeLanedManager({
      lanes: 1,
      providers: [{ name: "p1", taskLanes: 0 }],
    });
    await spawn(manager, "t1", "p1/a");
    await spawn(manager, "t2", "p1/b");
    await spawn(manager, "t3", "p1/c");
    await settle(() => runs.length === 3, "all three run");
    runs.forEach((r) => r.release());
  });

  it("bare model names ignore provider taskLanes (no def for the shared lane)", async () => {
    const { manager, runs } = makeLanedManager({
      lanes: 1,
      providers: [{ name: "p1", taskLanes: 5 }],
    });
    await spawn(manager, "t1", "model-x");
    await spawn(manager, "t2", "model-x");
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.RUNNING, "t1 running");
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);
    runs[0]!.release();
  });

  it("no cap configured: unlimited regardless of provider", async () => {
    const { manager, runs } = makeLanedManager();
    for (let i = 0; i < 3; i++) await spawn(manager, `t${i}`, "p1/m");
    await settle(() => runs.length === 3, "all started");
    runs.forEach((r) => r.release());
  });

  it("bare model names share one conservative lane", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "model-a");
    await spawn(manager, "t2", "model-b");
    await settle(() => runs.length === 1, "t1 running");
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);
    runs[0]!.release();
  });

  it("interrupting a queued task cancels it; it never starts", async () => {
    const { manager, runs, buildCount } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m");
    await settle(() => runs.length === 1, "t1 running");
    const h2 = await spawn(manager, "t2", "p1/m");
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);

    expect(h2.interrupt()).toBe(true);
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.CANCELLED);

    runs[0]!.release();
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.COMPLETED, "t1 done");
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.CANCELLED);
    expect(buildCount()).toBe(1);
  });

  it("interruptTask and interruptTasksForSession also cancel queued", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m", { managerAgent: { sessionId: "s1" } });
    await settle(() => runs.length === 1, "t1 running");
    await spawn(manager, "t2", "p1/m", { managerAgent: { sessionId: "s1" } });
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);

    expect(manager.interruptTasksForSession("s1")).toBe(2);
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.CANCELLED);
    runs[0]!.release();
  });

  it("sendFollowUp on a queued task returns false", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m");
    await settle(() => runs.length === 1, "t1 running");
    await spawn(manager, "t2", "p1/m");
    expect(manager.sendFollowUp("t2", "hello?")).toBe(false);
    runs[0]!.release();
  });

  it("progressMessage reports running and queued", async () => {
    const { manager, runs } = makeLanedManager({ lanes: 1 });
    await spawn(manager, "t1", "p1/m");
    await settle(() => runs.length === 1, "t1 running");
    await spawn(manager, "t2", "p1/m");
    expect(manager.progressMessage()).toBe("1 task running, 1 queued");
    runs[0]!.release();
  });

  it("build failure becomes a failed task, not a spawnTask rejection", async () => {
    let boom = true;
    const { manager } = makeLanedManager({ failBuild: () => boom });
    const handle = await spawn(manager, "t1", "p1/m");
    expect(handle.taskId).toBe("t1"); // resolved, did not throw
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.FAILED, "failed status");
    boom = false;
  });

  it("a throwing consumer onTurn becomes a failed task, not an unhandled rejection", async () => {
    // The fire-and-forget #launch must swallow residual consumer faults:
    // an unhandled rejection would kill the process (there is no global
    // handler), and a dangled entry would hang `done` and pin its lane.
    const { manager, runs } = makeLanedManager();
    const handle = await spawn(manager, "t1", "p1/m", {
      onTurn: () => {
        throw new Error("consumer boom");
      },
    });
    runs[0]!.release();
    const completion = await handle.done;
    expect(completion.status).toBe("failed");
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.FAILED);
  });
});

describe("pinned spawn (resolver integration)", () => {
  async function settle(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  const cfgEntry = (name: string, over: Record<string, unknown> = {}) => ({
    name,
    temperature: null,
    contextLimit: 131072,
    tags: [],
    ...over,
  });

  function makeResolvedManager(over: Record<string, unknown> = {}) {
    const built: Array<Record<string, unknown>> = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        built.push(cfg);
        // Run hangs forever; tests interrupt tasks explicitly.
        return {
          run: () => new Promise<void>(() => {}),
          notifyCompletion: () => {},
        } as never;
      },
      modelRegistry: {
        "p1/heavy": cfgEntry("p1/heavy", { contextLimit: 262144, maxToolDifficulty: 4, capabilities: { toolCalling: true } }),
        "p1/light": cfgEntry("p1/light"),
        "p2/mid": cfgEntry("p2/mid", { contextLimit: 262144, maxToolDifficulty: 3 }),
      } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      runningPeek: async (provider: string) =>
        provider === "p2" ? new Set(["mid"]) : new Set<string>(),
      ...over,
    });
    return { manager, built };
  }

  it("pin locks the resolved registry key into the agent config", async () => {
    const { manager, built } = makeResolvedManager();
    await manager.spawnTask("t1", "do it", { pin: { model: "mid", provider: "p2" } } as never);
    expect(built[0]!.model).toBe("p2/mid");
    expect(manager.taskLane("t1")).toEqual({ model: "p2/mid", provider: "p2" });
    manager.interruptTask("t1");
  });

  it("invalid pin rejects spawnTask before the task is registered", async () => {
    const { manager, built } = makeResolvedManager();
    await expect(manager.spawnTask("t1", "do it", { pin: { model: "ghost" } } as never)).rejects
      .toThrow(/not in the model catalog/);
    expect(built).toHaveLength(0);
    expect(manager.taskStatus("t1")).toBeNull();
  });

  it("requirements prefer the loaded model via the injected peek", async () => {
    const { manager, built } = makeResolvedManager();
    // p1/heavy has higher difficulty, but p2 has "mid" loaded. A
    // requirements spawn is a multi-candidate plan: placement (warm peek ->
    // start) completes asynchronously after spawnTask returns.
    await manager.spawnTask("t1", "do it", { requires: { ctx: 200000 } } as never);
    await settle(() => built.length > 0, "t1 placed & built");
    expect(built[0]!.model).toBe("p2/mid");
    manager.interruptTask("t1");
  });

  it("unsatisfiable requirements reject spawnTask", async () => {
    const { manager } = makeResolvedManager();
    await expect(
      manager.spawnTask("t1", "do it", { requires: { vision: true } } as never),
    ).rejects.toThrow(/no catalog model satisfies/);
    expect(manager.taskStatus("t1")).toBeNull();
  });

  it("interrupting a planning reservation cancels without launching", async () => {
    // Gate the peek so the plan is observably still awaiting while the id is
    // already reserved (the spawnTask planning window, C-M2).
    let peekGate!: () => void;
    const gate = new Promise<void>((r) => (peekGate = r));
    const { manager, built } = makeResolvedManager({
      runningPeek: async () => {
        await gate;
        return new Set<string>();
      },
    });
    const spawned = manager.spawnTask("slow", "x", { requires: { ctx: 200000 } } as never);
    // Registered synchronously as a QUEUED reservation; #admit must skip it.
    expect(manager.taskStatus("slow")).toBe(TASK_STATUS.QUEUED);
    expect(built).toHaveLength(0);
    expect(manager.interruptTask("slow")).toBe(true);
    expect(manager.taskStatus("slow")).toBe(TASK_STATUS.CANCELLED);
    peekGate();
    const handle = await spawned;
    expect(handle.status).toBe(TASK_STATUS.CANCELLED);
    expect((await handle.done).status).toBe(TASK_STATUS.CANCELLED);
    // The continuation saw the terminal state: nothing was ever built.
    expect(built).toHaveLength(0);
  });

  it("unknown bare worker_model rejects spawnTask before the task is registered", async () => {
    const { manager, built } = makeResolvedManager();
    await expect(manager.spawnTask("t1", "do it", { workerModel: "cl100k" } as never)).rejects
      .toThrow(/worker model 'cl100k' is not in the model catalog/);
    expect(built).toHaveLength(0);
    expect(manager.taskStatus("t1")).toBeNull();
  });

  it("unknown qualified worker_model rejects spawnTask before the task is registered", async () => {
    const { manager, built } = makeResolvedManager();
    await expect(manager.spawnTask("t1", "do it", { workerModel: "whatever/not-here" } as never)).rejects
      .toThrow(/worker model 'whatever\/not-here' is not in the model catalog/);
    expect(built).toHaveLength(0);
    expect(manager.taskStatus("t1")).toBeNull();
  });

  it("worker_model naming a catalog model still spawns (bare name resolves across providers)", async () => {
    const { manager, built } = makeResolvedManager();
    await manager.spawnTask("t1", "do it", { workerModel: "mid" } as never);
    // Single copy: legacy head label stays the bare name (unchanged behavior);
    // the point is the spawn is accepted, not rejected.
    expect(built[0]!.model).toBe("mid");
    manager.interruptTask("t1");
  });

  it("worker_model with no catalog at all stays an unvalidated passthrough (bare baseUrl setups)", async () => {
    const built: Array<Record<string, unknown>> = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        built.push(cfg);
        return { run: () => new Promise<void>(() => {}), notifyCompletion: () => {} } as never;
      },
      modelRegistry: { default: "some-default" } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
    });
    await manager.spawnTask("t1", "do it", { workerModel: "whatever/not-here" } as never);
    expect(built[0]!.model).toBe("whatever/not-here");
    manager.interruptTask("t1");
  });

  it("queued tasks hold their admitted lane", async () => {
    const { manager, built } = makeResolvedManager({ lanesPerProvider: 1 });
    await manager.spawnTask("t1", "a", { pin: { model: "p1/heavy" } } as never);
    await settle(() => built.length === 1, "t1 built");
    await manager.spawnTask("t2", "b", { pin: { model: "p1/light" } } as never);
    expect(manager.taskStatus("t2")).toBe("queued");
    expect(manager.taskLane("t2")).toEqual({ model: "p1/light", provider: "p1" });
    manager.interruptTask("t1");
    manager.interruptTask("t2");
  });
});

describe("parked tasks & completion promise (workflow engine seam)", () => {
  // Fake agent whose turns are scripted; records every prompt it receives.
  function makeTurnAgent(turns: Array<() => Promise<unknown>>) {
    const prompts: string[] = [];
    const turnResults: unknown[] = [];
    let i = 0;
    let notifyCompletion: ((r: string) => void) | undefined;
    const agent = {
      run: async (prompt: string) => {
        prompts.push(prompt);
        const next = turns[Math.min(i, turns.length - 1)]!;
        i++;
        const r = await next();
        turnResults.push(r);
        return r;
      },
      notifyCompletion: (r: string) => notifyCompletion?.(r),
    };
    return {
      agent,
      prompts,
      setNotify: (fn: (r: string) => void) => {
        notifyCompletion = fn;
      },
    };
  }

  function parkedOnTurn(): { onTurn: (t: unknown) => void; results: unknown[]; next: () => Promise<unknown> } {
    const results: unknown[] = [];
    const waiters: Array<(t: unknown) => void> = [];
    return {
      onTurn: (t: unknown) => {
        results.push(t);
        waiters.shift()?.(t);
      },
      results,
      next: () =>
        results.length > 0
          ? Promise.resolve(results[results.length - 1])
          : new Promise((resolve) => waiters.push(resolve)),
    };
  }

  it("done resolves with final status and result (non-parked)", async () => {
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => makeTurnAgent([async () => ({ type: "completion", content: "all done" })]).agent as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work");
    expect(await handle.done).toEqual({ status: TASK_STATUS.COMPLETED, result: "all done" });
  });

  it("interruptTask settles done for queued and running tasks", async () => {
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        const agent: any = { notifyCompletion: () => {} };
        agent.run = () =>
          new Promise((_resolve, reject) => {
            agent.abortSignal.addEventListener("abort", () => reject(LlmError.Cancelled("aborted")));
          });
        return agent;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      lanesPerProvider: 1,
    });
    const h1 = await manager.spawnTask("t1", "work", { workerModel: "p/m" });
    const h2 = await manager.spawnTask("t2", "work", { workerModel: "p/m" });
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);

    manager.interruptTask("t2");
    expect(await h2.done).toEqual({ status: TASK_STATUS.CANCELLED, result: "Task aborted" });

    h1.interrupt(); // handle interrupt routes through the same settle path
    expect((await h1.done).status).toBe(TASK_STATUS.CANCELLED);
  });

  it("build failure settles done as FAILED", async () => {
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        throw new Error("no profile");
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work");
    const completion = await handle.done;
    expect(completion.status).toBe(TASK_STATUS.FAILED);
    expect(completion.result).toContain("no profile");
  });

  it("build failure fires onTurn failed for a parked task (engine gate cannot hang)", async () => {
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        throw new Error("no profile");
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    const completion = await handle.done;
    expect(completion.status).toBe(TASK_STATUS.FAILED);
    expect(gate.results).toEqual([{ status: "failed", result: expect.stringContaining("no profile") }]);
  });

  it("interrupting a parked QUEUED task fires onTurn cancelled", async () => {
    const gate = parkedOnTurn();
    let releaseT1!: () => void;
    let builds = 0;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        builds++;
        if (builds === 1) {
          return {
            run: () =>
              new Promise((resolve) => {
                releaseT1 = () => resolve({ type: "completion", content: "t1 done" });
              }),
            notifyCompletion: () => {},
          } as any;
        }
        return makeTurnAgent([async () => ({ type: "completion", content: "never runs" })]).agent as any;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      lanesPerProvider: 1,
    });
    await manager.spawnTask("t1", "work", { workerModel: "p/m" });
    const h2 = await manager.spawnTask("t2", "work", {
      workerModel: "p/m",
      park: true,
      onTurn: gate.onTurn,
    });
    expect(manager.taskStatus("t2")).toBe(TASK_STATUS.QUEUED);

    expect(manager.interruptTask("t2")).toBe(true);
    expect(await h2.done).toEqual({ status: TASK_STATUS.CANCELLED, result: "Task aborted" });
    expect(gate.results).toEqual([{ status: "cancelled", result: "Task aborted" }]);
    releaseT1();
  });

  it("interrupting a parked-idle task delivers exactly one synthesized cancelled onTurn", async () => {
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        makeTurnAgent([async () => ({ type: "completion", content: "out" })]).agent as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    await gate.next(); // first (completed) turn delivered; now parked-idle
    expect(gate.results).toHaveLength(1);

    manager.interruptTask("t1");
    expect((await handle.done).status).toBe(TASK_STATUS.CANCELLED);
    expect(gate.results).toHaveLength(2);
    expect(gate.results[1]).toEqual({ status: "cancelled", result: "Task aborted" });
  });

  it("parked idle yields its lane; completeTask still finalizes, warm turn re-acquires", async () => {
    const gate = parkedOnTurn();
    let releaseT2!: () => void;
    let builds = 0;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        builds++;
        if (builds === 1) {
          return makeTurnAgent([
            async () => ({ type: "completion", content: "out1" }),
            async () => ({ type: "completion", content: "warm" }),
          ]).agent as any;
        }
        return {
          run: () =>
            new Promise((resolve) => {
              releaseT2 = () => resolve({ type: "completion", content: "t2 done" });
            }),
          notifyCompletion: () => {},
        } as any;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      lanesPerProvider: 1,
    });
    const h1 = await manager.spawnTask("t1", "work", { workerModel: "p/m", park: true, onTurn: gate.onTurn });
    await gate.next();
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.RUNNING); // parked, not completed

    // An idle parked session generates no model traffic: the lane is yielded.
    const h2 = await manager.spawnTask("t2", "work", { workerModel: "p/m" });
    await settle(() => manager.taskStatus("t2") === TASK_STATUS.RUNNING, "t2 admits behind parked-idle t1");

    // A warm turn on the parked task queues behind the now-running t2.
    const warmP = manager.taskTurn("t1", "retry critique");
    await new Promise((r) => setTimeout(r, 10));
    const entry = manager._test_tasks.get("t1") as unknown as { turnPending: boolean };
    expect(entry.turnPending).toBe(true);

    releaseT2();
    expect((await h2.done).status).toBe(TASK_STATUS.COMPLETED);
    expect(await warmP).toEqual({ status: "completed", result: "warm" });
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.RUNNING); // parked again after warm turn
    expect(manager.completeTask("t1")).toBe(true);
    expect((await h1.done).status).toBe(TASK_STATUS.COMPLETED);
    h2.interrupt();
  });

  it("two warm waiters on one cap-1 lane are granted FIFO, never mutually stuck", async () => {
    // Regression: #admit counted other pending waiters as lane occupancy, so
    // each waiter saw the next one as the blocker and neither was ever
    // granted once the running task finished -- both warm retries hung and
    // any workflow relying on them deadlocked until cancel.
    let builds = 0;
    let releaseT2!: () => void;
    const turnResults: string[] = []; // onTurn fires synchronously at turn end: proves order
    const wrapTurn = (id: string, gate: ReturnType<typeof parkedOnTurn>) => (t: unknown) => {
      turnResults.push(`${id}:${(t as { result?: string }).result ?? "?"}`);
      gate.onTurn(t);
    };
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        builds++;
        if (builds <= 2) {
          const n = builds;
          return makeTurnAgent([
            async () => ({ type: "completion", content: `out${n}` }),
            async () => ({ type: "completion", content: `warm${n}` }),
          ]).agent as any;
        }
        return {
          run: () =>
            new Promise((resolve) => {
              releaseT2 = () => resolve({ type: "completion", content: "t2 done" });
            }),
          notifyCompletion: () => {},
        } as any;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      lanesPerProvider: 1,
    });

    const g1 = parkedOnTurn();
    const h1 = await manager.spawnTask("t1", "work", {
      workerModel: "p/m",
      park: true,
      onTurn: wrapTurn("t1", g1),
    });
    await g1.next(); // parked-idle, lane yielded
    const g4 = parkedOnTurn();
    const h4 = await manager.spawnTask("t4", "work", {
      workerModel: "p/m",
      park: true,
      onTurn: wrapTurn("t4", g4),
    });
    await g4.next(); // parked-idle too

    const h2 = await manager.spawnTask("t2", "work", { workerModel: "p/m" });
    await settle(() => manager.taskStatus("t2") === TASK_STATUS.RUNNING, "t2 admits");

    let warmSettled = 0;
    const warm1 = manager.taskTurn("t1", "retry").then((t) => {
      warmSettled++;
      return t;
    });
    await new Promise((r) => setTimeout(r, 10));
    const warm4 = manager.taskTurn("t4", "retry").then((t) => {
      warmSettled++;
      return t;
    });
    await new Promise((r) => setTimeout(r, 10));
    const e1 = manager._test_tasks.get("t1") as unknown as { turnPending: boolean };
    const e4 = manager._test_tasks.get("t4") as unknown as { turnPending: boolean };
    expect(e1.turnPending).toBe(true);
    expect(e4.turnPending).toBe(true);

    releaseT2();
    expect((await h2.done).status).toBe(TASK_STATUS.COMPLETED);

    // The admit scan at t2's terminal transition faces two pending waiters:
    // both must run (no mutual deadlock), one at a time, insertion order.
    await settle(() => warmSettled === 2, "both warm turns granted and completed");
    expect(turnResults).toEqual(["t1:out1", "t4:out2", "t1:warm1", "t4:warm2"]);
    expect((await warm1).status).toBe("completed");
    expect((await warm4).status).toBe("completed");

    manager.completeTask("t1");
    manager.completeTask("t4");
    await h1.done;
    await h4.done;
  });

  it("taskTurn runs a warm follow-up on the same session", async () => {
    const scripted = makeTurnAgent([
      async () => ({ type: "completion", content: "v1" }),
      async () => ({ type: "completion", content: "v2" }),
    ]);
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => scripted.agent as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    await manager.spawnTask("t1", "first prompt", { park: true, onTurn: gate.onTurn });
    await gate.next();

    const turn = await manager.taskTurn("t1", "retry critique");
    expect(turn).toEqual({ status: "completed", result: "v2" });
    expect(scripted.prompts).toEqual(["first prompt", "retry critique"]);
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.RUNNING); // still parked after turn 2
    expect(manager.completeTask("t1")).toBe(true);
  });

  it("interruptTask terminates a parked-idle task and settles done", async () => {
    const gate = parkedOnTurn();
    let builds = 0;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        builds++;
        if (builds === 1) return makeTurnAgent([async () => ({ type: "completion", content: "out" })]).agent as any;
        const agent: any = { notifyCompletion: () => {} };
        agent.run = () =>
          new Promise((_resolve, reject) => {
            (agent.abortSignal as AbortSignal).addEventListener("abort", () =>
              reject(LlmError.Cancelled("aborted")),
            );
          });
        return agent;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      lanesPerProvider: 1,
    });
    const h1 = await manager.spawnTask("t1", "work", { workerModel: "p/m", park: true, onTurn: gate.onTurn });
    await gate.next();

    manager.interruptTask("t1");
    expect((await h1.done).status).toBe(TASK_STATUS.CANCELLED);

    // The second task runs on the yielded lane; cancelling it settles done too.
    const h2 = await manager.spawnTask("t2", "work", { workerModel: "p/m" });
    await settle(() => manager.taskStatus("t2") === TASK_STATUS.RUNNING, "t2 running");
    manager.interruptTask("t2");
    expect((await h2.done).status).toBe(TASK_STATUS.CANCELLED);
  });

  it("completeTask during an in-flight turn releases after the turn ends", async () => {
    let release!: () => void;
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        ({
          run: () => new Promise((resolve) => { release = () => resolve({ type: "completion", content: "late" }); }),
          notifyCompletion: () => {},
        }) as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    await settle(() => manager._test_tasks.get("t1")!.agent !== null, "agent build");
    expect(manager.completeTask("t1")).toBe(true);
    // Still running: the in-flight turn gets its chance to finish first.
    expect(manager.taskStatus("t1")).toBe(TASK_STATUS.RUNNING);
    release();
    expect((await handle.done).status).toBe(TASK_STATUS.COMPLETED);
    expect(gate.results).toHaveLength(1);
  });

  it("a failing turn ends a parked task as FAILED and fires onTurn", async () => {
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        ({
          run: async () => {
            throw new Error("agent exploded");
          },
          notifyCompletion: () => {},
        }) as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    const completion = await handle.done;
    expect(completion.status).toBe(TASK_STATUS.FAILED);
    expect(gate.results).toEqual([{ status: "failed", result: "Task failed: agent exploded" }]);
  });

  it("taskTurn throws for unparked, terminal or busy tasks", async () => {
    let release!: () => void;
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        ({
          run: () => new Promise((resolve) => { release = () => resolve({ type: "completion", content: "x" }); }),
          notifyCompletion: () => {},
        }) as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    await expect(manager.taskTurn("nope", "hi")).rejects.toThrow("not ready");
    const handle = await manager.spawnTask("t1", "work"); // non-parked
    expect(manager.completeTask("t1")).toBe(false); // non-parked refuses completion too
    await settle(() => manager._test_tasks.get("t1")!.agent !== null, "agent build");
    // Busy mid-turn: parked would reject too; here the task is not parked.
    expect(manager.sendFollowUp("t1", "steer")).toBe(false); // no steer() on the fake
    release();
    await settle(() => manager.taskStatus("t1") === TASK_STATUS.COMPLETED, "completion");
    await expect(manager.taskTurn("t1", "hi")).rejects.toThrow("not ready");
    handle.interrupt();
  });

  it("park suppresses bus delivery of results", async () => {
    const added: unknown[] = [];
    const sessionManager = { getAgent: () => ({ addMessage: (m: unknown) => added.push(m) }) as any };
    const mk = () =>
      new TaskManager({ healthCheckTimeoutSecs: 5,
        // Mirrors the real Agent: notifyCompletion delegates to sink.onTaskComplete.
        buildAgent: async (cfg) => {
          const scripted = makeTurnAgent([async () => ({ type: "completion", content: "r" })]);
          scripted.setNotify((r) => (cfg.sink as { onTaskComplete: (r: string) => void }).onTaskComplete(r));
          return scripted.agent as any;
        },
        modelRegistry: {} as any,
        config: {} as any,
        maxIterations: 10,
        taskProfile: "default",
        sessionManager,
      });

    const plain = mk();
    await plain.spawnTask("t1", "work");
    await settle(() => plain.taskStatus("t1") === TASK_STATUS.COMPLETED, "plain completion");
    expect(added).toHaveLength(1); // existing behavior preserved

    const parkedMgr = mk();
    const gate = parkedOnTurn();
    const h = await parkedMgr.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    await gate.next();
    parkedMgr.completeTask("t1");
    await h.done;
    expect(added).toHaveLength(1); // nothing new delivered
  });

  it("sendFollowUp works mid-turn but not while parked-idle", async () => {
    let release!: () => void;
    const steered: string[] = [];
    const gate = parkedOnTurn();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        ({
          run: () => new Promise((resolve) => { release = () => resolve({ type: "completion", content: "x" }); }),
          notifyCompletion: () => {},
          steer: (m: string) => steered.push(m),
        }) as any,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });
    const handle = await manager.spawnTask("t1", "work", { park: true, onTurn: gate.onTurn });
    await settle(() => manager._test_tasks.get("t1")!.agent !== null && manager._test_tasks.has("t1"), "run start");
    // inRun becomes true in the same tick agent is assigned and run is entered
    await new Promise((r) => setTimeout(r, 2));
    expect(manager.sendFollowUp("t1", "mid-turn steer")).toBe(true);
    release();
    await gate.next();
    // parked-idle: no steering queue is draining; steer must not be accepted.
    expect(manager.sendFollowUp("t1", "stranded")).toBe(false);
    expect(steered).toEqual(["mid-turn steer"]);
    manager.completeTask("t1");
    await handle.done;
  });
});

describe("placement fanout (cross-provider)", () => {
  async function settle(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  const cfgEntry = (name: string, over: Record<string, unknown> = {}) => ({
    name,
    temperature: null,
    contextLimit: 131072,
    tags: [],
    ...over,
  });

  // Two nodes carry "qwen"; "other" is the spare member on a third. The
  // default model is the qualified n1/qwen -- the user-flagship scenario:
  // delegate twice with no model given, expect both nodes used.
  function makeFanoutManager(over: Record<string, unknown> = {}) {
    const built: Array<Record<string, unknown>> = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        built.push(cfg);
        const agent = {
          abortSignal: null as AbortSignal | null,
          run: () =>
            new Promise<never>((_res, rej) => {
              agent.abortSignal!.addEventListener("abort", () =>
                rej(LlmError.Cancelled("aborted")),
              );
            }),
          notifyCompletion: () => {},
        };
        return agent as never;
      },
      modelRegistry: {
        "n1/qwen": cfgEntry("n1/qwen"),
        "n2/qwen": cfgEntry("n2/qwen"),
        "n3/other": cfgEntry("n3/other"),
        default: "n1/qwen",
      } as never,
      config: { modelGroups: { mid: ["qwen", "n3/other"] } } as never,
      maxIterations: 100,
      taskProfile: "default",
      lanesPerProvider: 1,
      runningPeek: async () => new Set<string>(),
      ...over,
    });
    return { manager, built };
  }

  it("two default-model delegates land on different providers, both running", async () => {
    const { manager, built } = makeFanoutManager();
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "both placed");
    expect(manager.taskStatus("t1")).toBe("running");
    expect(manager.taskStatus("t2")).toBe("running");
    expect(new Set([manager.taskLane("t1")!.provider, manager.taskLane("t2")!.provider])).toEqual(
      new Set(["n1", "n2"]),
    );
    manager.interruptTask("t1");
    manager.interruptTask("t2");
  });

  it("no catalog default: the parent session's model drives the chain and fans out", async () => {
    // The real-world shape: buildModelRegistry sets no `.default`, so without
    // a parent the chain collapses to "" (the old bare-name-lane bug). The
    // delegating manager's own model (qualified n2/qwen) supplies it instead,
    // and the same bare name fans across every provider that carries it.
    const { manager, built } = makeFanoutManager({
      modelRegistry: {
        "n1/qwen": cfgEntry("n1/qwen"),
        "n2/qwen": cfgEntry("n2/qwen"),
        "n3/other": cfgEntry("n3/other"),
      } as never,
    });
    manager.setSessionManager({
      getAgent: () => undefined,
      getAgentBySessionId: (id) =>
        id === "mgr" ? ({ sessionId: "mgr", model: "n2/qwen" } as never) : undefined,
    });
    await manager.spawnTask("t1", "a", { managerAgent: { sessionId: "mgr" } });
    await settle(() => built.length === 1, "placed");
    // n2 is the parent's provider but neither copy is warm, so the tie-break
    // is provider order (n1 < n2) -- what matters is that it fanned to a
    // real catalog provider lane, NOT the bare-name "" lane.
    expect(built[0]!.model).toBe("n1/qwen");
    expect(manager.taskLane("t1")!.provider).toBe("n1");
    manager.interruptTask("t1");
  });

  it("parent model with no catalog copies stays a single qualified candidate", async () => {
    const { manager, built } = makeFanoutManager({
      modelRegistry: { "n9/solo": cfgEntry("n9/solo") } as never,
    });
    manager.setSessionManager({
      getAgent: () => undefined,
      getAgentBySessionId: (id) =>
        id === "mgr" ? ({ sessionId: "mgr", model: "n9/solo" } as never) : undefined,
    });
    await manager.spawnTask("t1", "a", { managerAgent: { sessionId: "mgr" } });
    await settle(() => built.length === 1, "placed");
    expect(built[0]!.model).toBe("n9/solo");
    expect(manager.taskLane("t1")!.provider).toBe("n9");
    manager.interruptTask("t1");
  });

  it("prefers the warm node when both lanes are free", async () => {
    const { manager, built } = makeFanoutManager({
      runningPeek: async (p: string) => (p === "n2" ? new Set(["qwen"]) : new Set<string>()),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await settle(() => built.length === 1, "placed");
    expect(built[0]!.model).toBe("n2/qwen");
    expect(manager.taskLane("t1")).toEqual({ model: "n2/qwen", provider: "n2" });
    manager.interruptTask("t1");
  });

  it("queues when every copy is busy (no silent downgrade) and shows the intent", async () => {
    const { manager, built } = makeFanoutManager();
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "qwen fleet busy");
    await manager.spawnTask("t3", "c", {} as never);
    expect(manager.taskStatus("t3")).toBe("queued");
    const lane3 = manager.taskLane("t3")!;
    expect(lane3.provider).toBeNull();
    expect(lane3.model).toBe("n1/qwen"); // the intent, not a placement
    manager.interruptTask("t1");
    await settle(() => built.length === 3, "t3 placed on release");
    expect(manager.taskLane("t3")!.provider).not.toBeNull();
    manager.interruptTask("t2");
    manager.interruptTask("t3");
  });

  it("provider taskLanes makes an already-busy copy eligible for a third task", async () => {
    const { manager, built } = makeFanoutManager({
      config: {
        modelGroups: {},
        providers: [{ name: "n1", taskLanes: 2 }],
      },
    });
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "two placed on the raised-cap fleet");
    await manager.spawnTask("t3", "c", {} as never);
    // Under the global cap of 1 t3 would queue (both copies hold a task);
    // n1's raised cap leaves a free slot, so it places instead.
    await settle(() => built.length === 3, "t3 placed, never queued");
    expect(manager.taskLane("t3")!.provider).not.toBeNull();
    manager.interruptTask("t1");
    manager.interruptTask("t2");
    manager.interruptTask("t3");
  });

  it("group delegates degrade to a free member when the preferred model is saturated", async () => {
    const { manager, built } = makeFanoutManager();
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "qwen fleet busy");
    await manager.spawnTask("t3", "c", { group: "mid" } as never);
    await settle(() => built.length === 3, "group task ran the spare member");
    expect(built[2]!.model).toBe("n3/other");
    manager.interruptTask("t1");
    manager.interruptTask("t2");
    manager.interruptTask("t3");
  });

  const profileMgr = (profiles: Record<string, Record<string, unknown>>) =>
    ({
      getProfile: (name: string) => (profiles[name] ? ({ name, ...profiles[name] } as never) : null),
    }) as never;

  it("profile group binds fanout without worker_model", async () => {
    const { manager, built } = makeFanoutManager({
      profileManager: profileMgr({ farm: { group: "mid" } }),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "qwen fleet busy");
    await manager.spawnTask("t3", "c", { profile: "farm" } as never);
    await settle(() => built.length === 3, "profile-group task ran the spare member");
    expect(built[2]!.model).toBe("n3/other");
    manager.interruptTask("t1");
    manager.interruptTask("t2");
    manager.interruptTask("t3");
  });

  it("explicit worker_model overrides the profile group (no degrade to members)", async () => {
    const { manager, built } = makeFanoutManager({
      profileManager: profileMgr({ farm: { group: "mid" } }),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await manager.spawnTask("t2", "b", {} as never);
    await settle(() => built.length === 2, "qwen fleet busy");
    await manager.spawnTask("t3", "c", { profile: "farm", workerModel: "qwen" } as never);
    // Bare-name expansion never degrades to another model: t3 queues on the
    // qwen copies rather than taking the group's spare member.
    expect(manager.taskStatus("t3")).toBe("queued");
    expect(manager.taskLane("t3")!.model).toBe("qwen"); // not "group:mid"
    manager.interruptTask("t1");
    await settle(() => built.length === 3, "t3 placed on a freed qwen copy");
    expect(built[2]!.model).toContain("qwen");
    manager.interruptTask("t2");
    manager.interruptTask("t3");
  });

  it("unknown profile group fails loud at spawn", async () => {
    const { manager } = makeFanoutManager({
      profileManager: profileMgr({ ghostly: { group: "ghost" } }),
    });
    await expect(manager.spawnTask("t1", "a", { profile: "ghostly" } as never)).rejects.toThrow(
      /unknown model group 'ghost'/,
    );
  });

  it("worker_model group ref resolves kebab-case to the declared camelCase group", async () => {
    const { manager, built } = makeFanoutManager({
      config: { modelGroups: { basicTechnician: ["qwen", "n3/other"] } } as never,
    });
    await manager.spawnTask("t1", "a", { workerModel: "group:basic-technician" } as never);
    await settle(() => built.length === 1, "group task placed");
    expect(built[0]!.model).toBe("n1/qwen"); // group's first member in declaration order
    manager.interruptTask("t1");
  });

  // B3: the scheduler no longer pins the boot generation's map. The reader
  // shape mirrors websocket/server.ts (a real store behind the placement
  // read), and the config bag here deliberately carries NOTHING: only the
  // live reader can resolve a group, so a green placement proves the read.
  it("modelGroups is read per placement: placement N+1 sees the swapped member set", async () => {
    const store = createConfigStore();
    const bag = (groups: Record<string, string[]>) => ({ modelGroups: groups });
    store.adopt(bag({ basicTechnician: ["qwen"] }) as never, {} as never);
    const { manager, built } = makeFanoutManager({
      config: {} as never,
      getModelGroups: () =>
        ((store.current().config as { modelGroups?: Record<string, string[]> }).modelGroups) ?? {},
    });

    // Placement 1: the group does not exist in this generation -- loud failure,
    // the same error path the boot-captured map produced (old read pin).
    await expect(
      manager.spawnTask("t1", "a", { workerModel: "group:mid" } as never),
    ).rejects.toThrow(/unknown model group 'mid'/);

    // Swap adds the group; the NEXT placement resolves it from the new map.
    store.swap({
      config: bag({ basicTechnician: ["qwen"], mid: ["n3/other"] }) as never,
      resolved: {} as never,
    })();
    await manager.spawnTask("t2", "b", { workerModel: "group:mid" } as never);
    await settle(() => built.length === 1, "placement 2 built on the swapped member");
    expect(built[0]!.model).toBe("n3/other");
    manager.interruptTask("t2");
  });

  it("worker_model with an unknown group ref fails loud at spawn", async () => {
    const { manager } = makeFanoutManager({
      config: { modelGroups: { basicTechnician: ["qwen"] } } as never,
    });
    await expect(
      manager.spawnTask("t1", "a", { workerModel: "group:ghost-worker" } as never),
    ).rejects.toThrow(/unknown model group 'ghost-worker'/);
  });

  it("profile model spelled as group:... fails with a pointed error", async () => {
    const { manager } = makeFanoutManager({
      profileManager: profileMgr({ legacy: { model: "group:mid" } }),
    });
    await expect(manager.spawnTask("t1", "a", { profile: "legacy" } as never)).rejects.toThrow(
      /looks like a group reference; declare it with the profile 'group' field/,
    );
  });

  it("strict pin waits on its provider instead of using a copy", async () => {
    const { manager, built } = makeFanoutManager();
    await manager.spawnTask("t1", "a", { pin: { model: "n1/qwen" } } as never);
    await settle(() => built.length === 1, "t1 built");
    await manager.spawnTask("t2", "b", { pin: { model: "qwen" } } as never);
    expect(manager.taskStatus("t2")).toBe("queued");
    expect(manager.taskLane("t2")).toEqual({ model: "n1/qwen", provider: "n1" });
    manager.interruptTask("t1");
    manager.interruptTask("t2");
  });

  it("noSpread providers never receive implicit fanout", async () => {
    const { manager, built } = makeFanoutManager({
      config: {
        modelGroups: { mid: ["qwen", "n3/other"] },
        providers: [{ name: "n2", noSpread: true }],
      },
    });
    await manager.spawnTask("t1", "a", {} as never);
    await settle(() => built.length === 1, "t1 built");
    expect(built[0]!.model).toBe("n1/qwen");
    await manager.spawnTask("t2", "b", {} as never);
    expect(manager.taskStatus("t2")).toBe("queued"); // n2 is off-limits implicitly
    manager.interruptTask("t1");
    await settle(() => built.length === 2, "t2 starts when n1 frees");
    expect(built[1]!.model).toBe("n1/qwen");
    manager.interruptTask("t2");
  });

  it("cancelling mid-placement releases the reservation", async () => {
    const slowPeek = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return new Set<string>();
    };
    const { manager } = makeFanoutManager({ runningPeek: slowPeek });
    await manager.spawnTask("t1", "a", {} as never);
    expect(manager.taskStatus("t1")).toBe("queued"); // mid-placement
    manager.interruptTask("t1");
    expect(manager.taskStatus("t1")).toBe("cancelled");
    await manager.spawnTask("t2", "b", {} as never);
    await settle(
      () => manager.taskStatus("t2") === "running",
      "t2 places despite the dead reservation",
    );
    manager.interruptTask("t2");
  });
});

describe("provider-health placement filtering", () => {
  async function settleH(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  const cfgEntry = (name: string) => ({
    name,
    temperature: null,
    contextLimit: 131072,
    tags: [],
  });

  /** Recording fake covering the whole ProviderHealth surface. */
  function fakeHealth(downNames: string[]) {
    const down = new Set(downNames);
    const markDowns: Array<{ provider: string; reason: string }> = [];
    const noteUps: string[] = [];
    return {
      down,
      markDowns,
      noteUps,
      health: {
        isDown: (n: string) => down.has(n),
        markDown: (n: string, reason: string) => {
          markDowns.push({ provider: n, reason });
          down.add(n);
        },
        noteUp: (n: string) => {
          noteUps.push(n);
          down.delete(n);
        },
        sweep: async () => {},
        status: () => [],
        stop: () => {},
      },
    };
  }

  // Same fleet as the fanout suite: n1/qwen + n2/qwen, cap 1, quiet peek.
  // The agent's run rejects with a caller-supplied error, completes with a
  // completion result when runOk is set, or hangs until interrupted when
  // neither is given.
  function makeHealthManager(
    health: unknown,
    over: { runError?: () => Error; runOk?: boolean; built?: Array<Record<string, unknown>> } = {},
  ) {
    const built = over.built ?? [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        built.push(cfg);
        const agent = {
          abortSignal: null as AbortSignal | null,
          run: async () => {
            if (over.runError) throw over.runError();
            if (over.runOk) return { type: "completion", content: "done" };
            return new Promise<never>((_res, rej) => {
              agent.abortSignal!.addEventListener("abort", () =>
                rej(LlmError.Cancelled("aborted")),
              );
            });
          },
          notifyCompletion: () => {},
        };
        return agent as never;
      },
      modelRegistry: {
        "n1/qwen": cfgEntry("n1/qwen"),
        "n2/qwen": cfgEntry("n2/qwen"),
        default: "n1/qwen",
      } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      lanesPerProvider: 1,
      runningPeek: async () => new Set<string>(),
      providerHealth: health as never,
    });
    return { manager, built };
  }

  it("skips a down provider in multi-candidate fanout", async () => {
    const { health } = fakeHealth(["n1"]);
    const { manager, built } = makeHealthManager(health);
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => built.length === 1, "t1 placed");
    // n1 is marked down: the plan head is n1/qwen, but the task must land on n2.
    expect(manager.taskLane("t1")!.provider).toBe("n2");
    manager.interruptTask("t1");
  });

  it("all candidates down fails open: the task still starts", async () => {
    const { health } = fakeHealth(["n1", "n2"]);
    const { manager, built } = makeHealthManager(health);
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => built.length === 1, "fail-open placement despite every provider down");
    expect(manager.taskStatus("t1")).toBe("running");
    manager.interruptTask("t1");
  });

  it("locked pins are immune to health filtering", async () => {
    const { health } = fakeHealth(["n1", "n2"]);
    const { manager, built } = makeHealthManager(health);
    await manager.spawnTask("t1", "a", { pin: { model: "n2/qwen", provider: "n2" } } as never);
    await settleH(() => built.length === 1, "pinned task starts despite n2 down");
    expect(manager.taskLane("t1")!.provider).toBe("n2");
    manager.interruptTask("t1");
  });

  it("connection-level chat failure marks the placed provider down", async () => {
    const { health, markDowns } = fakeHealth([]);
    const { manager } = makeHealthManager(health, {
      runError: () => LlmError.Http("connect ECONNREFUSED 127.0.0.1:8080"),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => manager.taskStatus("t1") === "failed", "t1 fails");
    expect(markDowns.length).toBe(1);
    // Compare from the nullable side so tsc accepts the lane lookup.
    expect(manager.taskLane("t1")!.provider).toBe(markDowns[0]!.provider);
    expect(markDowns[0]!.reason).toContain("connect ECONNREFUSED");
  });

  it("HTTP-status API errors do NOT demote (a 500 proves the machine is up)", async () => {
    const { health, markDowns } = fakeHealth([]);
    const { manager } = makeHealthManager(health, {
      runError: () => LlmError.Api("HTTP 500", 500),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => manager.taskStatus("t1") === "failed", "t1 fails");
    expect(markDowns).toEqual([]);
  });

  it("chat timeouts do NOT demote (a stalled generation proves the socket answers)", async () => {
    // chatTimeout / stream-idle stalls surface as LlmError.Timeout on a live
    // provider; demoting on those would flap the pool around slow-but-up backends.
    const { health, markDowns } = fakeHealth([]);
    const { manager } = makeHealthManager(health, {
      runError: () => LlmError.Timeout("Chat request timed out after 600s"),
    });
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => manager.taskStatus("t1") === "failed", "t1 fails");
    expect(markDowns).toEqual([]);
  });

  it("a completed turn clears the verdict on the provider that ran it (interval-0 recovery)", async () => {
    // Both providers down and no sweep timer in this setup: fail-open places
    // the task anyway, and the completed turn is up-evidence -- noteUp on the
    // placed provider only, the other keeps its verdict.
    const { health, down, noteUps } = fakeHealth(["n1", "n2"]);
    const { manager } = makeHealthManager(health, { runOk: true });
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => manager.taskStatus("t1") === "completed", "t1 completes");
    const placed = manager.taskLane("t1")!.provider!;
    expect(noteUps).toEqual([placed]);
    expect(down.has(placed)).toBe(false);
    expect(down.has(placed === "n1" ? "n2" : "n1")).toBe(true);
  });

  it("interval 0 still builds a registry: no timer, failure-driven demotion active", async () => {
    // Regression for the docs promise "0 disables the timer only": the
    // manager must own a ProviderHealth even with no interval, demote on a
    // connection-level chat failure, and filter the dead provider out of the
    // next placement.
    const built: Array<Record<string, unknown>> = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async (cfg) => {
        built.push(cfg);
        const agent = {
          abortSignal: null as AbortSignal | null,
          run: async () => {
            if (built.length === 1) {
              throw LlmError.Http("connect ECONNREFUSED 127.0.0.1:8080");
            }
            return new Promise<never>((_res, rej) => {
              agent.abortSignal!.addEventListener("abort", () =>
                rej(LlmError.Cancelled("aborted")),
              );
            });
          },
          notifyCompletion: () => {},
        };
        return agent as never;
      },
      modelRegistry: {
        "n1/qwen": cfgEntry("n1/qwen"),
        "n2/qwen": cfgEntry("n2/qwen"),
        default: "n1/qwen",
      } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      lanesPerProvider: 1,
      runningPeek: async () => new Set<string>(),
      healthIntervalSecs: 0,
    });
    expect(manager.providerHealth).not.toBeNull();
    await manager.spawnTask("t1", "a", {} as never);
    await settleH(() => manager.taskStatus("t1") === "failed", "t1 fails");
    const dead = manager.taskLane("t1")!.provider!;
    expect(manager.providerHealth!.isDown(dead)).toBe(true);

    await manager.spawnTask("t2", "b", {} as never);
    await settleH(() => manager.taskStatus("t2") === "running", "t2 placed away from the dead provider");
    expect(manager.taskLane("t2")!.provider).not.toBe(dead);
    manager.interruptTask("t2");
  });

  it("probe recovery wakes a task queued behind a down candidate", async () => {
    // Real makeProviderHealth so the noteUp -> onRecover -> re-admit chain is
    // the production one; only the probe is injected. n2's probe says down,
    // n1 is occupied by a pinned task, so the second task queues; the sweep
    // that flips n2 up must re-admit it with no other event.
    const { mkTaskManager, verdicts } = buildRecoveryPair();
    const { manager } = mkTaskManager();
    verdicts.n2 = false;
    await manager.providerHealth!.sweep();
    expect(manager.providerHealth!.isDown("n2")).toBe(true);

    await manager.spawnTask("t1", "a", { pin: { model: "n1/qwen", provider: "n1" } } as never);
    await settleH(() => manager.taskStatus("t1") === "running", "t1 occupies n1");
    await manager.spawnTask("t2", "b", {} as never);
    await settleH(() => manager.taskStatus("t2") === "queued", "t2 queued (n1 full, n2 down)");

    verdicts.n2 = true;
    await manager.providerHealth!.sweep(); // noteUp fires onRecover -> retryQueued
    expect(manager.providerHealth!.isDown("n2")).toBe(false);
    await settleH(() => manager.taskStatus("t2") === "running", "t2 admitted on recovery");
    expect(manager.taskLane("t2")!.provider).toBe("n2");
    manager.interruptTask("t1");
    manager.interruptTask("t2");
  });

  it("recovery clears a cross-process lane block: the fleet-blocked task wakes onto the returning provider", async () => {
    // Health and the lane ledger meeting on one placement: manager A holds
    // n1's ledger slot; manager B's sweep says n2 is down. B's fanout task
    // health-filters n2 out of the plan, finds n1's slot fleet-wide busy, and
    // blocks with the lanes-retry timer deliberately too slow to help. Flipping
    // n2 up must clear the block and place the task onto n2's free slot.
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const lanesDir = await mkdtemp(join(tmpdir(), "hotdog-health-lanes-"));
    try {
      const registry = {
        "n1/qwen": cfgEntry("n1/qwen"),
        "n2/qwen": cfgEntry("n2/qwen"),
        default: "n1/qwen",
      } as never;
      const mgrOpts = (extra: Record<string, unknown>) => ({
        modelRegistry: registry,
        config: {} as never,
        maxIterations: 10,
        taskProfile: "default",
        lanesPerProvider: 1,
        lanesDir,
        runningPeek: async () => new Set<string>(),
        ...extra,
      }) as never;

      // A: foreign holder of n1's slot, turn never ends on its own.
      const mkHolder = () => {
        const agent = {
          abortSignal: null as AbortSignal | null,
          run: () =>
            new Promise<never>((_res, rej) => {
              agent.abortSignal!.addEventListener("abort", () =>
                rej(LlmError.Cancelled("aborted")),
              );
            }),
          notifyCompletion: () => {},
        };
        return agent;
      };
      const mA = new TaskManager(
        mgrOpts({ buildAgent: async () => mkHolder() as never }),
      );
      await mA.spawnTask("holder", "work", { workerModel: "n1/qwen" } as never);
      await settleH(() => mA.taskStatus("holder") === "running", "holder runs on n1");

      const verdicts: Record<string, boolean> = { n1: true, n2: false };
      let mBRef: TaskManager | null = null;
      const health = makeProviderHealth({
        providers: [
          { name: "n1", url: "http://n1.test", models: [] },
          { name: "n2", url: "http://n2.test", models: [] },
        ],
        intervalMs: 0,
        timeoutMs: 500,
        probe: async (p) => ({ up: verdicts[p.name] === true }),
        onRecover: () => mBRef?.retryQueued(),
      });
      const bG = {
        build: () => {
          const agent = {
            abortSignal: null as AbortSignal | null,
            run: () =>
              new Promise<never>((_res, rej) => {
                agent.abortSignal!.addEventListener("abort", () =>
                  rej(LlmError.Cancelled("aborted")),
                );
              }),
            notifyCompletion: () => {},
          };
          return agent;
        },
      };
      const mB = new TaskManager(
        mgrOpts({
          buildAgent: async () => bG.build() as never,
          providerHealth: health,
          lanesRetryMs: 600_000, // recovery must be what wakes the task, not the lanes timer
        }),
      );
      mBRef = mB;

      await mB.spawnTask("b1", "fan", {} as never);
      await settleH(() => mB.taskStatus("b1") === "queued", "b1 blocked (n1 fleet-busy, n2 down)");

      verdicts.n2 = true;
      await health.sweep(); // noteUp -> onRecover -> retryQueued clears the block
      await settleH(() => mB.taskStatus("b1") === "running", "b1 wakes onto recovered n2");
      expect(mB.taskLane("b1")!.provider).toBe("n2");
      const n2slots = await readdir(join(lanesDir, "n2")).catch(() => [] as string[]);
      expect(n2slots.filter((n) => n.startsWith("slot-")).length).toBe(1);

      mB.interruptTask("b1");
      mA.interruptTask("holder");
    } finally {
      await rm(lanesDir, { recursive: true, force: true });
    }
  });

  function buildRecoveryPair() {
    const verdicts: Record<string, boolean> = { n1: true, n2: false };
    let managerRef: TaskManager | null = null;
    const health = makeProviderHealth({
      providers: [
        { name: "n1", url: "http://n1.test", models: [] },
        { name: "n2", url: "http://n2.test", models: [] },
      ],
      intervalMs: 0,
      timeoutMs: 500,
      probe: async (p) => ({ up: verdicts[p.name] === true }),
      onRecover: () => managerRef?.retryQueued(),
    });
    const mk = () => {
      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: async () => {
          const agent = {
            abortSignal: null as AbortSignal | null,
            run: () =>
              new Promise<never>((_res, rej) => {
                agent.abortSignal!.addEventListener("abort", () =>
                  rej(LlmError.Cancelled("aborted")),
                );
              }),
            notifyCompletion: () => {},
          };
          return agent as never;
        },
        modelRegistry: {
          "n1/qwen": cfgEntry("n1/qwen"),
          "n2/qwen": cfgEntry("n2/qwen"),
          default: "n1/qwen",
        } as never,
        config: {} as never,
        maxIterations: 100,
        taskProfile: "default",
        lanesPerProvider: 1,
        runningPeek: async () => new Set<string>(),
        providerHealth: health,
      });
      managerRef = manager;
      return { manager };
    };
    return { mkTaskManager: mk, verdicts };
  }
});

describe("cross-process lane ledger (two TaskManagers, one lanesDir)", () => {
  async function freshLanesDir(): Promise<string> {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    return mkdtemp(join(tmpdir(), "task-lanes-"));
  }

  async function slotCount(lanesDir: string, lane: string): Promise<number> {
    try {
      const names = await readdir(join(lanesDir, lane));
      return names.filter((n) => n.startsWith("slot-")).length;
    } catch {
      return 0;
    }
  }

  async function settleCount(
    get: () => Promise<number>,
    want: number,
    what: string,
    timeoutMs = 2000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await get()) === want) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** Agent whose turns resolve only when the test says so. */
  function gatedAgent() {
    const gates: Array<{ resolve: (v: unknown) => void }> = [];
    const agent: any = {
      run: () => new Promise((resolve) => gates.push({ resolve })),
      notifyCompletion: () => {},
    };
    return {
      agent,
      finishTurn: (content: string) =>
        gates.shift()!.resolve({ type: "completion", content }),
      pending: () => gates.length,
    };
  }

  it("a foreign manager's task blocks the lane; it starts when the slot frees", async () => {
    const lanesDir = await freshLanesDir();
    const aG = gatedAgent();
    const bG = gatedAgent();
    const mgrOpts = (build: () => any) => ({
      buildAgent: async () => build(),
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      healthCheckTimeoutSecs: 5,
      lanesPerProvider: 1,
      lanesDir,
      lanesRetryMs: 25,
    });
    const mA = new TaskManager(mgrOpts(() => aG.agent));
    const mB = new TaskManager(mgrOpts(() => bG.agent));

    const hA = await mA.spawnTask("a1", "work", { workerModel: "prov/ma" } as never);
    await settle(() => mA.taskStatus("a1") === "running", "a1 runs");
    expect(await slotCount(lanesDir, "prov")).toBe(1);

    await mB.spawnTask("b1", "work", { workerModel: "prov/mb" } as never);
    // Let any first acquire pass complete; b1 cannot start while a1 holds the slot.
    await new Promise((r) => setTimeout(r, 80));
    expect(mB.taskStatus("b1")).toBe("queued");
    expect(await slotCount(lanesDir, "prov")).toBe(1);

    aG.finishTurn("done A");
    await hA.done;
    await settle(() => mB.taskStatus("b1") === "running", "b1 starts once the slot frees");
    bG.finishTurn("done B");
    await settle(() => mB.taskStatus("b1") === "completed", "b1 completes");
    await settleCount(() => slotCount(lanesDir, "prov"), 0, "all slots released");
    await import("node:fs/promises").then((fs) => fs.rm(lanesDir, { recursive: true, force: true }));
  });

  it("full-lane retries do not multiply timers (one pending retry tick at a time)", async () => {
    // Regression: #armLanesRetry used a setInterval whose callback nulled the
    // tracked handle before re-admitting; each re-arm then created a SECOND
    // live interval that nothing ever cleared, so blocked lanes escalated
    // into a retry storm (hundreds of full ledger scans per second froze the
    // machine). The timer must be a chained one-shot: at most one per window.
    const lanesDir = await freshLanesDir();
    const aG = gatedAgent();
    const mkMgr = () => ({
      buildAgent: async () => aG.agent,
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      healthCheckTimeoutSecs: 5,
      lanesPerProvider: 1,
      lanesDir,
      lanesRetryMs: 20,
    });
    const mA = new TaskManager(mkMgr());
    const mB = new TaskManager(mkMgr());

    const hA = await mA.spawnTask("holder", "work", { workerModel: "prov/ma" } as never);
    await settle(() => mA.taskStatus("holder") === "running", "holder runs");

    // Three managers-blocked spawns on the same lane: every pass lands
    // "ledger full", each failure re-arms through #armLanesRetry.
    for (const id of ["b1", "b2", "b3"]) {
      await mB.spawnTask(id, "work", { workerModel: "prov/mb" } as never);
    }
    await settle(() => mB._test_retryTicks > 0, "mB arms a retry");

    const window = 200;
    await new Promise((r) => setTimeout(r, window));
    const ticks = mB._test_retryTicks;
    // One chained timer => ~window/20 = 10 ticks (slack for timer jitter).
    // The old setInterval code grew one live interval per window: 1+2+...+10
    // >= 55 ticks in this span -- well clear of the bound.
    expect(ticks).toBeLessThanOrEqual(20);
    expect(mA._test_retryTicks).toBe(0); // mA never waits: never arms

    aG.finishTurn("done");
    await hA.done;
    await import("node:fs/promises").then((fs) => fs.rm(lanesDir, { recursive: true, force: true }));
  });

  it("a parked task yields its cross-process slot between turns and takes it back for a warm turn", async () => {
    const lanesDir = await freshLanesDir();
    const { rm } = await import("node:fs/promises");
    const aGate: unknown[] = [];
    const waiters: Array<(t: unknown) => void> = [];
    const onTurn = (t: unknown) => {
      aGate.push(t);
      waiters.shift()?.(t);
    };
    const aG = gatedAgent();
    const bG = gatedAgent();
    const mgrOpts = (build: () => any) => ({
      buildAgent: async () => build(),
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
      healthCheckTimeoutSecs: 5,
      lanesPerProvider: 1,
      lanesDir,
      lanesRetryMs: 25,
    });
    const mA = new TaskManager(mgrOpts(() => aG.agent));
    const mB = new TaskManager(mgrOpts(() => bG.agent));

    await mA.spawnTask("a1", "first", {
      park: true,
      onTurn,
      workerModel: "prov/ma",
    } as never);
    await settle(() => mA.taskStatus("a1") === "running", "a1 runs");
    await settleCount(() => slotCount(lanesDir, "prov"), 1, "a1 holds the slot in-flight");

    aG.finishTurn("v1"); // parked-idle now
    await new Promise((r) => waiters.push(r));
    await settleCount(() => slotCount(lanesDir, "prov"), 0, "parked-idle released the slot");

    await mB.spawnTask("b1", "work", { workerModel: "prov/mb" } as never);
    await settle(() => mB.taskStatus("b1") === "running", "b1 took the yielded slot");

    const warm = mA.taskTurn("a1", "retry");
    await new Promise((r) => setTimeout(r, 80)); // b1 still holds the lane
    expect(aGate.length).toBe(1); // warm turn has not run yet

    bG.finishTurn("done B");
    await settle(() => mB.taskStatus("b1") === "completed", "b1 completes and frees the slot");
    await settle(() => aG.pending() === 1, "warm turn starts once the slot frees");
    aG.finishTurn("v2");
    const turn = await warm;
    expect(turn).toEqual({ status: "completed", result: "v2" });
    mA.completeTask("a1");
    await settleCount(() => slotCount(lanesDir, "prov"), 0, "all slots released");
    await rm(lanesDir, { recursive: true, force: true });
  });
});

// ── Task questions: lane handoff, manager wake, follow-up as answer ─────────
// A worker blocked in a question must yield its lane slot (the delegating
// manager often sits on the same lane and cannot wake to answer while the
// asker holds it), get it back only when the question settles, and treat a
// follow-up as the answer rather than a queued steer.

describe("task questions (lane handoff + manager wake)", () => {
  function slotCount(lanesDir: string, lane: string): Promise<number> {
    return readdir(join(lanesDir, lane))
      .then((names) => names.filter((n) => n.startsWith("slot-")).length)
      .catch(() => 0);
  }

  // Hanging agent with a stable session id so the entry is findable by session.
  function makeWorkerAgent(extra: Record<string, unknown> = {}) {
    let releaseRun!: () => void;
    const agent = {
      sessionId: "worker-1",
      abortSignal: null as AbortSignal | null,
      run: () => new Promise<void>((resolve) => { releaseRun = resolve; }),
      notifyCompletion: () => {},
      ...extra,
    };
    return { agent, releaseRun: () => releaseRun() };
  }

  function makeManager(agent: Record<string, unknown>, opts: Record<string, unknown> = {}) {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => agent as never,
      modelRegistry: { "n1/qwen": { name: "n1/qwen" }, default: "n1/qwen" } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      ...opts,
    } as never);
  }

  it("a question yields the lane slot and wakes the delegating session", async () => {
    const lanesDir = await mkdtemp(join(tmpdir(), "task-question-lanes-"));
    try {
      const { agent, releaseRun } = makeWorkerAgent();
      const busCalls: Array<{ content: Array<{ type: string; text: string }>; source: string }> = [];
      const manager = makeManager(agent, {
        lanesPerProvider: 1,
        lanesDir,
        sessionManager: {
          getAgent: () => undefined,
          getBus: () => ({
            enqueue: (content: Array<{ type: string; text: string }>, opts: { source?: string } = {}) =>
              busCalls.push({ content, source: opts.source ?? "" }),
          }),
        },
      });

      const handle = await manager.spawnTask("task-q1", "work", {
        workerModel: "n1/qwen",
        managerAgent: { sessionId: "mgr-1" },
      } as never);
      await settle(() => manager._test_tasks.get("task-q1")!.agent !== null, "agent build");
      await settle(async () => (await slotCount(lanesDir, "n1")) === 1, "started task holds its slot");

      // The question lands: the slot is yielded and the manager bus gets it.
      manager.onTaskQuestionAsked("worker-1", [
        { key: "how", prompt: "How should I finish?", options: ["proceed", "stop"] },
      ]);
      await settle(async () => (await slotCount(lanesDir, "n1")) === 0, "question yields the slot");
      expect(busCalls).toHaveLength(1);
      expect(busCalls[0]!.source).toBe("harness");
      expect(busCalls[0]!.content[0]!.text).toContain("## Task task-q1 question");
      expect(busCalls[0]!.content[1]!.type).toBe("untrusted");
      expect(busCalls[0]!.content[1]!.text).toContain("task-q1");
      expect(busCalls[0]!.content[1]!.text).toContain("How should I finish?");
      expect(busCalls[0]!.content[1]!.text).toContain("proceed | stop");
      expect(busCalls[0]!.content[1]!.text).toContain('task_followup("task-q1"');

      // The answer settles: the slot comes back before the turn may continue.
      await manager.onTaskQuestionSettled("worker-1");
      await settle(async () => (await slotCount(lanesDir, "n1")) === 1, "settle re-acquires the slot");

      releaseRun();
      await settle(() => manager.taskStatus("task-q1") === TASK_STATUS.COMPLETED, "completion");
      await settle(async () => (await slotCount(lanesDir, "n1")) === 0, "final release");
      expect(handle.status).toBe(TASK_STATUS.COMPLETED);
    } finally {
      await rm(lanesDir, { recursive: true, force: true });
    }
  });

  it("an interrupted question-taker re-takes no slot on settle", async () => {
    const lanesDir = await mkdtemp(join(tmpdir(), "task-question-lanes-"));
    try {
      // Like the real agent, this fake's run rejects when the signal
      // #driveTurn wires to the entry's abort controller.
      let agent: Record<string, unknown> = {};
      agent.sessionId = "worker-1";
      agent.abortSignal = null;
      agent.notifyCompletion = () => {};
      agent.run = () =>
        new Promise<never>((_res, rej) => {
          (agent.abortSignal as AbortSignal).addEventListener("abort", () =>
            rej(LlmError.Cancelled("aborted")),
          );
        });
      const manager = makeManager(agent, { lanesPerProvider: 1, lanesDir });

      await manager.spawnTask("task-q2", "work", { workerModel: "n1/qwen" } as never);
      await settle(() => manager._test_tasks.get("task-q2")!.agent !== null, "agent build");
      await settle(async () => (await slotCount(lanesDir, "n1")) === 1, "started task holds its slot");

      manager.onTaskQuestionAsked("worker-1", [{ key: "how", prompt: "How?" }]);
      await settle(async () => (await slotCount(lanesDir, "n1")) === 0, "question yields the slot");

      // Interrupt lands while the worker sits in its question: the settle must
      // not re-acquire (the turn is dying; #finalizeTurn owns the lane).
      expect(manager.interruptTask("task-q2")).toBe(true);
      await manager.onTaskQuestionSettled("worker-1");
      expect(await slotCount(lanesDir, "n1")).toBe(0);

      await settle(() => manager.taskStatus("task-q2") === TASK_STATUS.CANCELLED, "cancellation");
      expect(await slotCount(lanesDir, "n1")).toBe(0);
    } finally {
      await rm(lanesDir, { recursive: true, force: true });
    }
  });

  it("getTaskAgentSession names the worker session, not the delegating one", async () => {
    const { agent, releaseRun } = makeWorkerAgent();
    const manager = makeManager(agent);

    const handle = await manager.spawnTask("task-sess", "work", {
      managerAgent: { sessionId: "mgr-1" },
    } as never);
    await settle(() => manager._test_tasks.get("task-sess")!.agent !== null, "agent build");

    expect(manager.getTaskAgentSession("task-sess")).toBe("worker-1");
    expect(manager.getTaskAgentSession("nope")).toBeUndefined();

    releaseRun();
    await settle(() => manager.taskStatus("task-sess") === TASK_STATUS.COMPLETED, "completion");
    // finalizeTurn released the agent: nothing left to key a cleanup on.
    expect(manager.getTaskAgentSession("task-sess")).toBeNull();
    expect(handle.status).toBe(TASK_STATUS.COMPLETED);
  });

  it("sendFollowUp hands the text to a pending question instead of the steer queue", async () => {
    const resolved: Array<[string, string]> = [];
    const steered: string[] = [];
    const { agent, releaseRun } = makeWorkerAgent({ steer: (m: string) => steered.push(m) });
    const manager = makeManager(agent, {
      resolvePendingQuestion: (sid: string, text: string) => {
        resolved.push([sid, text]);
        return true;
      },
    });

    await manager.spawnTask("task-fu", "work", {} as never);
    await settle(() => manager._test_tasks.get("task-fu")!.agent !== null, "agent build");

    expect(manager.sendFollowUp("task-fu", "the answer")).toBe(true);
    // The question bridge (here: the hook) consumed the text for the worker's
    // session; the steering queue must stay empty.
    expect(resolved).toEqual([["worker-1", "the answer"]]);
    expect(steered).toEqual([]);

    releaseRun();
    await settle(() => manager.taskStatus("task-fu") === TASK_STATUS.COMPLETED, "completion");
  });

  it("sendFollowUp falls back to the steer queue when nothing is pending", async () => {
    const resolved: Array<[string, string]> = [];
    const steered: string[] = [];
    const { agent, releaseRun } = makeWorkerAgent({ steer: (m: string) => steered.push(m) });
    const manager = makeManager(agent, {
      resolvePendingQuestion: (sid: string, text: string) => {
        resolved.push([sid, text]);
        return false;
      },
    });

    await manager.spawnTask("task-fu2", "work", {} as never);
    await settle(() => manager._test_tasks.get("task-fu2")!.agent !== null, "agent build");

    expect(manager.sendFollowUp("task-fu2", "keep going")).toBe(true);
    expect(resolved).toEqual([["worker-1", "keep going"]]);
    expect(steered).toEqual(["keep going"]);

    releaseRun();
    await settle(() => manager.taskStatus("task-fu2") === TASK_STATUS.COMPLETED, "completion");
  });
});

// ── B2: releaseQuestionsForManager (the manager-gone closure seam) and the
// questionPending badge on the task wire. The ruled posture (owner rulings
// 2026-11-16): no worker-facing timer -- when the delegating manager's run is
// cancelled, the HOST calls this and the worker's held question resolves
// immediately as "answerer gone, proceed" through the bridge seam. The
// manager-DELETE cascade (interruptTasksForSession) stays exactly as before;
// this seam never interrupts anything.

describe("releaseQuestionsForManager + the questionPending badge (B2)", () => {
  /** Worker whose run rejects on abort, like the real agent under the
   *  entry's abort controller (same fake the question-block suites use). */
  function makeRejectingWorker(sessionId: string) {
    const worker: Record<string, unknown> = {
      sessionId,
      abortSignal: null,
      notifyCompletion: () => {},
      run: () =>
        new Promise<never>((_res, rej) => {
          (worker.abortSignal as AbortSignal).addEventListener("abort", () =>
            rej(LlmError.Cancelled("aborted")),
          );
        }),
    };
    return worker as never;
  }

  function makeManager(buildAgent: () => Promise<never>, extra: Record<string, unknown> = {}) {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => buildAgent(),
      modelRegistry: { "n1/qwen": { name: "n1/qwen" }, default: "n1/qwen" } as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      ...extra,
    } as never);
  }

  it("releases the held question with the reason, keeps the task RUNNING, and the badge flips notify both ways", async () => {
    const worker = makeRejectingWorker("worker-rel");
    const released: Array<[string, string]> = [];
    const manager = makeManager(async () => worker, {
      releaseWorkerQuestion: (sid: string, reason: string) => {
        released.push([sid, reason]);
        return true;
      },
    });
    const events: Array<{ questionPending: boolean; status: string }> = [];
    manager.setObserver((ev) => {
      if (ev.kind === "task" && ev.task.taskId === "task-rel") {
        events.push({ questionPending: ev.task.questionPending, status: ev.task.status });
      }
    });

    await manager.spawnTask("task-rel", "work", { managerAgent: { sessionId: "mgr-rel" } } as never);
    await settle(() => manager._test_tasks.get("task-rel")!.agent !== null, "agent build");
    const info = () => manager.listTasks().find((t) => t.taskId === "task-rel")!;
    expect(info().questionPending).toBe(false);

    manager.onTaskQuestionAsked("worker-rel", [{ key: "q", prompt: "Q?" }]);
    await settle(() => manager.listTasks().find((t) => t.taskId === "task-rel")!.questionPending === true, "yield lands");
    expect(info().questionPending).toBe(true);

    expect(
      manager.releaseQuestionsForManager("mgr-rel", "the delegating manager's run was cancelled"),
    ).toBe(1);
    expect(released).toEqual([["worker-rel", "the delegating manager's run was cancelled"]]);
    // NOT an interrupt: the release leaves the worker task RUNNING (a kill
    // is interrupt_task/manager/user territory, D2).
    expect(manager.taskStatus("task-rel")).toBe(TASK_STATUS.RUNNING);

    // The settle (what the real bridge resolution fires through the host
    // hook) flips the badge back; both flips rode the observer.
    await manager.onTaskQuestionSettled("worker-rel");
    expect(info().questionPending).toBe(false);
    expect(events.some((e) => e.questionPending === true && e.status === TASK_STATUS.RUNNING)).toBe(true);
    expect(events.some((e) => e.questionPending === false && e.status === TASK_STATUS.RUNNING)).toBe(true);

    expect(manager.interruptTask("task-rel")).toBe(true);
    await settle(() => manager.taskStatus("task-rel") === TASK_STATUS.CANCELLED, "cancel");
  });

  it("releases only the named manager's held RUNNING tasks", async () => {
    const workerA = makeRejectingWorker("worker-a");
    const workerB = makeRejectingWorker("worker-b");
    const queue: never[] = [workerA, workerB];
    const released: string[] = [];
    const manager = makeManager(async () => queue.shift()!, {
      releaseWorkerQuestion: (sid: string) => {
        released.push(sid);
        return true;
      },
    });

    await manager.spawnTask("task-a", "work", { managerAgent: { sessionId: "mgr-a" } } as never);
    await manager.spawnTask("task-b", "work", { managerAgent: { sessionId: "mgr-b" } } as never);
    await settle(
      () =>
        manager._test_tasks.get("task-a")!.agent !== null &&
        manager._test_tasks.get("task-b")!.agent !== null,
      "both agents built",
    );
    // Only A holds a question; B runs on.
    manager.onTaskQuestionAsked("worker-a", [{ key: "q", prompt: "Q?" }]);
    await settle(() => manager.listTasks().find((t) => t.taskId === "task-a")!.questionPending === true, "A yields");

    expect(manager.releaseQuestionsForManager("mgr-a", "gone")).toBe(1);
    expect(released).toEqual(["worker-a"]);
    // mgr-b never held one; an unknown manager releases nothing.
    expect(manager.releaseQuestionsForManager("mgr-b", "gone")).toBe(0);
    expect(manager.releaseQuestionsForManager("mgr-unknown", "gone")).toBe(0);

    expect(manager.interruptTask("task-a")).toBe(true);
    expect(manager.interruptTask("task-b")).toBe(true);
    await settle(
      () =>
        manager.taskStatus("task-a") === TASK_STATUS.CANCELLED &&
        manager.taskStatus("task-b") === TASK_STATUS.CANCELLED,
      "both cancelled",
    );
  });

  it("terminal while a question is held clears the badge (frame + snapshot false; late settle no-ops)", async () => {
    // The order the settle hook can never reach: a terminal transition races
    // ahead of the settle (bare interruptTask; the manager-delete cascade).
    // #setStatus owns the badge clear BEFORE its notify, so the terminal
    // TASK_UPDATE and every retained snapshot carry questionPending false.
    const worker = makeRejectingWorker("worker-term");
    const manager = makeManager(async () => worker);
    const events: Array<{ questionPending: boolean; status: string }> = [];
    manager.setObserver((ev) => {
      if (ev.kind === "task" && ev.task.taskId === "task-term") {
        events.push({ questionPending: ev.task.questionPending, status: ev.task.status });
      }
    });
    await manager.spawnTask("task-term", "work", { managerAgent: { sessionId: "mgr-t" } } as never);
    await settle(() => manager._test_tasks.get("task-term")!.agent !== null, "agent build");
    manager.onTaskQuestionAsked("worker-term", [{ key: "q", prompt: "Q?" }]);
    await settle(() => manager.listTasks().find((t) => t.taskId === "task-term")!.questionPending === true, "yield");

    expect(manager.interruptTask("task-term")).toBe(true);
    await settle(() => manager.taskStatus("task-term") === TASK_STATUS.CANCELLED, "cancel");

    const info = manager.listTasks().find((t) => t.taskId === "task-term")!;
    expect(info.status).toBe(TASK_STATUS.CANCELLED);
    expect(info.questionPending).toBe(false);
    const terminalEvent = events.at(-1)!;
    expect(terminalEvent.status).toBe(TASK_STATUS.CANCELLED);
    expect(terminalEvent.questionPending).toBe(false);

    // The late bridge resolution fires the settle hook afterwards: it
    // early-returns on the cleared flag (lane stays #finalizeTurn-owned) and
    // adds no frame, no flip, no lie.
    const framesBefore = events.length;
    await manager.onTaskQuestionSettled("worker-term");
    expect(events.length).toBe(framesBefore);
    expect(manager.listTasks().find((t) => t.taskId === "task-term")!.questionPending).toBe(false);
  });

  it("a host without the seam: the method is a honest no-op (returns 0, state untouched)", async () => {
    const worker = makeRejectingWorker("worker-noseam");
    const manager = makeManager(async () => worker);
    await manager.spawnTask("task-noseam", "work", { managerAgent: { sessionId: "mgr-n" } } as never);
    await settle(() => manager._test_tasks.get("task-noseam")!.agent !== null, "agent build");
    manager.onTaskQuestionAsked("worker-noseam", [{ key: "q", prompt: "Q?" }]);
    await settle(() => manager.listTasks().find((t) => t.taskId === "task-noseam")!.questionPending === true, "yield");
    expect(manager.releaseQuestionsForManager("mgr-n", "gone")).toBe(0);
    expect(manager.listTasks().find((t) => t.taskId === "task-noseam")!.questionPending).toBe(true);
    expect(manager.interruptTask("task-noseam")).toBe(true);
    await settle(() => manager.taskStatus("task-noseam") === TASK_STATUS.CANCELLED, "cancel");
  });
});

describe("accumulated active-turn time (TaskInfo.activeMs)", () => {
  // Regression: the webui subagents strip clocked wall time since startedAt,
  // so a parked RUNNING task (its judge running / lane waiting / between warm
  // retries) kept ticking. The snapshot now carries the accumulated active
  // turn time: banked at each turn end, with a live anchor while a turn is in
  // flight. RUNNING + inRun=false => parked => the clock freezes.

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const infoOf = (m: TaskManager, id: string) => m.listTasks().find((t) => t.taskId === id)!;
  /** Banked + live contribution of the in-flight turn (what the strip displays). */
  const liveMs = (m: TaskManager, id: string) => {
    const i = infoOf(m, id);
    return i.activeMs + (i.turnStartedAt === null ? 0 : Date.now() - i.turnStartedAt);
  };
  /** Gate collecting onTurn deliveries (parked consumer). */
  function turnGate() {
    const results: unknown[] = [];
    const waiters: Array<(t: unknown) => void> = [];
    return {
      onTurn: (t: unknown) => {
        results.push(t);
        waiters.shift()?.(t);
      },
      next: () =>
        results.length > 0
          ? Promise.resolve(results[results.length - 1])
          : new Promise((resolve) => waiters.push(resolve)),
    };
  }

  it("freezes while parked, grows only during turns, sibling keeps ticking", async () => {
    let releaseSlow!: () => void;
    let builds = 0;
    const gate = turnGate();
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        builds++;
        if (builds === 1) {
          return {
            run: async () => {
              await sleep(40); // one ~40ms worker turn
              return { type: "completion", content: "out1" };
            },
            notifyCompletion: () => {},
          } as any;
        }
        return {
          run: () =>
            new Promise((resolve) => {
              releaseSlow = () => resolve({ type: "completion", content: "slow done" });
            }),
          notifyCompletion: () => {},
        } as any;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });

    const h1 = await manager.spawnTask("t1", "parked worker", { park: true, onTurn: gate.onTurn });
    await settle(() => infoOf(manager, "t1").inRun === true, "t1 turn in flight");
    expect(infoOf(manager, "t1").turnStartedAt).not.toBeNull(); // live anchor armed
    await gate.next(); // turn delivered; t1 is now parked-idle (RUNNING, no turn)

    const parked = infoOf(manager, "t1");
    expect(parked.status).toBe(TASK_STATUS.RUNNING);
    expect(parked.inRun).toBe(false);
    expect(parked.turnStartedAt).toBeNull();
    expect(parked.activeMs).toBeGreaterThanOrEqual(25); // the turn counted...
    expect(parked.activeMs).toBeLessThan(5000); // ...as active time, not since-spawn wall

    // A sibling task keeps running its own turn the whole time below.
    const h2 = await manager.spawnTask("t2", "slow sibling");
    await settle(() => infoOf(manager, "t2").inRun === true, "t2 turn in flight");
    const t2Early = liveMs(manager, "t2");
    await sleep(80);

    // Parked t1: clock frozen despite status RUNNING...
    expect(infoOf(manager, "t1").activeMs).toBe(parked.activeMs);
    expect(infoOf(manager, "t1").turnStartedAt).toBeNull();
    // ...while the in-flight sibling's clock keeps growing.
    expect(liveMs(manager, "t2")).toBeGreaterThanOrEqual(t2Early + 60);

    releaseSlow();
    expect((await h2.done).status).toBe(TASK_STATUS.COMPLETED);
    const done2 = infoOf(manager, "t2");
    expect(done2.turnStartedAt).toBeNull();
    expect(done2.activeMs).toBeGreaterThanOrEqual(t2Early + 60); // turn banked at end
    const frozen2 = done2.activeMs;
    await sleep(40);
    expect(infoOf(manager, "t2").activeMs).toBe(frozen2); // terminal total frozen

    // Releasing the parked task reports its accumulated time -- no jump.
    expect(manager.completeTask("t1")).toBe(true);
    expect((await h1.done).status).toBe(TASK_STATUS.COMPLETED);
    expect(infoOf(manager, "t1").activeMs).toBe(parked.activeMs);
  });

  it("banks the partial turn when a running task is interrupted", async () => {
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => {
        const agent: any = { notifyCompletion: () => {} };
        agent.run = () =>
          new Promise((_resolve, reject) => {
            agent.abortSignal.addEventListener("abort", () => reject(LlmError.Cancelled("aborted")));
          });
        return agent;
      },
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 10,
      taskProfile: "default",
    });

    const h = await manager.spawnTask("t1", "aborted mid turn");
    await settle(() => infoOf(manager, "t1").inRun === true, "turn in flight");
    await sleep(30);
    h.interrupt();
    expect((await h.done).status).toBe(TASK_STATUS.CANCELLED);
    const last = infoOf(manager, "t1");
    expect(last.turnStartedAt).toBeNull();
    expect(last.activeMs).toBeGreaterThanOrEqual(20); // the partial turn was banked
    await sleep(30);
    expect(infoOf(manager, "t1").activeMs).toBe(last.activeMs); // stays frozen
  });
});

describe("terminal-record eviction (improvement #6)", () => {
  const doneAgent = () =>
    ({ run: async () => ({ type: "completion", content: "done" }), notifyCompletion: () => {} }) as any;

  function managerWith(buildAgent: () => any) {
    return new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () => buildAgent(),
      modelRegistry: {} as any,
      config: {} as any,
      maxIterations: 100,
      taskProfile: "default",
    });
  }

  it("bounds the registry: terminal records stop at MAX_TERMINAL_TASKS, oldest-ended evicted first", async () => {
    const manager = managerWith(doneAgent);
    for (let i = 0; i < MAX_TERMINAL_TASKS + 5; i++) {
      const h = await manager.spawnTask(`t-${i}`, `job ${i}`);
      await h.done;
    }
    expect(manager._test_tasks.size).toBe(MAX_TERMINAL_TASKS);
    // The oldest-ended records are gone; the most recent finishers stay
    // queryable (panel replay, status polls).
    expect(manager.taskStatus("t-0")).toBeNull();
    expect(manager.taskStatus(`t-${MAX_TERMINAL_TASKS + 4}`)).toBe(TASK_STATUS.COMPLETED);
    expect(manager.sendFollowUp("t-0", "still there?")).toBe(false);
  });

  it("never evicts queued/running entries, and a long runner keeps its record after a flood", async () => {
    // First built agent hangs until released; all later agents finish at once.
    let release!: () => void;
    let builds = 0;
    const manager = managerWith(() => {
      builds++;
      if (builds === 1) {
        return {
          run: () => new Promise<any>((resolve) => { release = () => resolve({ type: "completion", content: "late" }); }),
          notifyCompletion: () => {},
        } as any;
      }
      return doneAgent();
    });

    const long = await manager.spawnTask("t-long", "the long one");
    await settle(() => manager._test_tasks.get("t-long")!.agent !== null, "agent build");

    // Flood past the bound while the long task runs: eviction is terminal-only.
    for (let i = 0; i < MAX_TERMINAL_TASKS + 3; i++) {
      const h = await manager.spawnTask(`t-${i}`, `job ${i}`);
      await h.done;
    }
    expect(manager.taskStatus("t-long")).toBe(TASK_STATUS.RUNNING);
    expect(manager._test_tasks.size).toBe(MAX_TERMINAL_TASKS + 1);

    // The late finish is the most recently ENDED record: the sweep must keep
    // it even though it was the first spawn (insertion order says otherwise).
    release();
    expect((await long.done).status).toBe(TASK_STATUS.COMPLETED);
    expect(manager.taskStatus("t-long")).toBe(TASK_STATUS.COMPLETED);
    expect(manager._test_tasks.size).toBe(MAX_TERMINAL_TASKS);
  });

  it("a reused terminal id gets a fresh record that survives a same-ms completion flood", async () => {
    const manager = managerWith(doneAgent);
    // Fill the registry to exactly the bound.
    for (let i = 0; i < MAX_TERMINAL_TASKS; i++) {
      const h = await manager.spawnTask(`r-${i}`, `job ${i}`);
      await h.done;
    }
    // Reuse the id of an old (would-be-first-victim) record and complete it.
    const reused = await manager.spawnTask("r-0", "second life");
    await reused.done;
    // One more completion tips the sweep: r-0 is freshest (ended last), so
    // it stays even though Map-insertion would put it at the old spot.
    const tip = await manager.spawnTask("r-tip", "tip over");
    await tip.done;
    expect(manager.taskStatus("r-0")).toBe(TASK_STATUS.COMPLETED);
    expect(manager.taskStatus("r-1")).toBeNull(); // oldest ended, gone first
    expect(manager._test_tasks.size).toBe(MAX_TERMINAL_TASKS);
  });
});

// ── B1 worker-row seam: TaskManagerOptions.onWorkerSessionStarted ──────────

describe("onWorkerSessionStarted (B1 worker-row birth seam)", () => {
  it("fires at the recordAgentSession site before the first turn, with distinct ids and a LIVE accessor that nulls at finalize", async () => {
    const events: string[] = [];
    const infos: WorkerSessionStartedInfo[] = [];
    let agentRef: Record<string, unknown> | null = null;
    let releaseRun!: () => void;
    const buildAgent = async (_config: Record<string, unknown>) => {
      agentRef = {
        sessionId: "worker-seam-1",
        context: [],
        run: async () => {
          events.push("run");
          await new Promise<void>((r) => {
            releaseRun = r;
          });
          return "done";
        },
        notifyCompletion: () => {},
      };
      return agentRef as never;
    };
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent,
      modelRegistry: {} as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      onWorkerSessionStarted: (info) => {
        infos.push(info);
        events.push("seam");
      },
    });

    const handle = await manager.spawnTask("t-seam", "Do it", {
      managerAgent: { sessionId: "sess-a" },
    });
    await settle(() => infos.length === 1, "seam fires once");
    // Before the first turn: the seam lands at the recordAgentSession site,
    // so the host's row exists before any question can arm.
    expect(events[0]).toBe("seam");
    const info = infos[0]!;
    expect(events).toContain("run"); // the task actually ran
    // D4: DISTINCT ids, never conflated.
    expect(info.taskId).toBe("t-seam");
    expect(info.workerSid).toBe("worker-seam-1");
    expect(info.managerSid).toBe("sess-a");
    expect(info.profile).toBe("default");
    // The agent travels as a LIVE accessor: entry.agent is in hand exactly at
    // the call site...
    expect(info.getAgent()).toBe(agentRef);
    releaseRun();
    await settle(() => handle.status === TASK_STATUS.COMPLETED, "t-seam -> COMPLETED");
    // ...and goes null once finalizeTurn nulls entry.agent (the log becomes
    // the only transcript source -- the TaskEntry contract).
    expect(info.getAgent()).toBeNull();
    expect(infos).toHaveLength(1);
  });

  it("reports a session-less (engine-style) spawn with managerSid null", async () => {
    const infos: WorkerSessionStartedInfo[] = [];
    const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
      buildAgent: async () =>
        ({
          sessionId: "worker-seam-null",
          context: [],
          run: async () => "done",
          notifyCompletion: () => {},
        }) as never,
      modelRegistry: {} as never,
      config: {} as never,
      maxIterations: 100,
      taskProfile: "default",
      onWorkerSessionStarted: (info: WorkerSessionStartedInfo) => infos.push(info),
    });
    await manager.spawnTask("t-seam0", "Do it");
    await settle(() => infos.length === 1, "seam fires");
    expect(infos[0]!.managerSid).toBeNull();
    expect(infos[0]!.workerSid).toBe("worker-seam-null");
    await settle(() => manager.taskStatus("t-seam0") === TASK_STATUS.COMPLETED, "completion");
  });

  it("a throwing host callback does not disturb task execution (observer-guard doctrine)", async () => {
    // Capture logger.error output via the "log" hook (no mock.module).
    resetLoggerForTesting();
    const hooks = createHooks();
    const logged: string[] = [];
    hooks.on("log", (data) => {
      const ev = data as LogEvent;
      if (ev.level === "error") logged.push(ev.message);
    });
    initializeLogger({ hooks, minLevel: "error", target: "none" });
    try {
      let seamCalls = 0;
      const manager = new TaskManager({ healthCheckTimeoutSecs: 5,
        buildAgent: async () =>
          ({
            sessionId: "worker-seam-boom",
            context: [],
            run: async () => "still done",
            notifyCompletion: () => {},
          }) as never,
        modelRegistry: {} as never,
        config: {} as never,
        maxIterations: 100,
        taskProfile: "default",
        onWorkerSessionStarted: () => {
          seamCalls++;
          throw new Error("host row table exploded");
        },
      });
      const handle = await manager.spawnTask("t-throw", "Do it");
      await settle(() => handle.status === TASK_STATUS.COMPLETED, "t-throw -> COMPLETED");
      expect(seamCalls).toBe(1);
      // The throw is logged, not propagated: the task ran, settled, and the
      // seam fired exactly once.
      const line = logged.find((m) => m.includes("t-throw"));
      expect(line).toBeDefined();
      expect(line).toContain("host row table exploded");
    } finally {
      resetLoggerForTesting();
    }
  });
});
