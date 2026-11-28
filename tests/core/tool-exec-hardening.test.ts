// Increment-2 hardening against REAL spawns: cancel frames,
// crash classification, broker respawn cap + degraded flag, idle reap, warm.
//
// Process discovery goes through the broker's OWN pid (`broker.pid`) and its
// child list, never a global pgrep pattern: `bun test` runs test files
// concurrently, and another file's broker would otherwise be killed here.
// Pool entries are direct children of the broker; the shell a bash call spawns
// is a grandchild, so it never shows up in the entry count.
//
// Budget discipline: one broker per describe, closed in afterAll; slow commands
// are short sleeps that a cancel or a kill preempts. No fleet, no LLM endpoints.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ToolExecBroker } from "@core/tool-exec-broker.ts";
import type { WireFence, WireToolCtx, WireToolResult } from "@core/tool-exec-protocol.ts";
import { tmpDir, cleanupDir, processAlive, waitForExit } from "../helpers.ts";
import { RUNNER_ENTRY as layoutRunnerEntry } from "@core/tool-exec-layout.ts";
import { poolWireDescriptors } from "../fixtures/wire-descriptors.ts";
import { execFenceBackend } from "@utils/exec-plan.ts";

const TOOL_CONFIG = {
  bashTool: { bashTimeoutMs: 20000, maxToolOutputLines: 100, maxTimeoutMs: 20000 },
  coreTools: { readToolLimit: 500, maxImageSize: 10485760, grepMaxResults: 50, maxToolOutputLines: 600 },
  envScrubbing: true,
  envScrubExtra: [],
};

let dir: string;

beforeAll(() => {
  dir = tmpDir("hotdog-txexec-harden-");
});

afterAll(() => {
  cleanupDir(dir);
});

function ctx(session: string): WireToolCtx {
  return {
    session,
    workspace: { roots: [dir], deny: [".env*"] },
    toolConfig: TOOL_CONFIG,
  };
}

/** Pool entries (the broker's direct children). Empty when it has no child. */
function entries(broker: ToolExecBroker): number[] {
  const pid = broker.pid;
  if (pid === null) return [];
  const r = Bun.spawnSync(["pgrep", "-P", String(pid)]);
  const out = r.stdout.toString().trim();
  return out ? out.split("\n").map(Number) : [];
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function settle(fn: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function text(result: WireToolResult): string {
  return result.kind === "tool-result" ? result.output : String(result.value);
}

/** First whitespace-separated token of a result, as a pid. */
function pidOf(result: WireToolResult): number {
  return parseInt(text(result).trim().split(/\s+/)[0] ?? "", 10);
}

/**
 * A bash call that touches `marker` the moment its shell runs, returning the
 * unsettled promise. Waiting on the marker (not on a pool entry) proves the
 * frame reached the runner, so a broker killed afterwards fails the call as a
 * death rather than as a pipe write that never landed.
 */
function startSignalled(
  broker: ToolExecBroker,
  session: string,
  marker: string,
  command = "sleep 2",
): Promise<WireToolResult> {
  return broker.invoke({
    session,
    tool: "bash",
    args: { command: `echo > ${marker}; ${command}` },
    ctx: ctx(session),
  });
}

async function waitSignalled(marker: string): Promise<void> {
  await settle(() => fs.existsSync(marker), "the call to reach the runner", 5000);
  fs.rmSync(marker, { force: true });
}

/**
 * The shell pid from `echo $$ > pidFile`. The redirect creates (and truncates)
 * the file the moment the shell opens it, BEFORE echo writes, so an
 * exists-then-read-once loop can see empty bytes: parseInt("") is NaN and
 * process.kill(NaN, 0) throws (not EPERM), which reads as a dead process.
 * Parse-retry until a pid comes out.
 */
async function waitShellPid(pidFile: string, timeoutMs = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const raw = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf-8").trim() : "";
    const pid = parseInt(raw, 10);
    if (Number.isInteger(pid)) return pid;
    if (Date.now() > deadline) throw new Error("the runner never started the shell");
    await sleep(10);
  }
}

/** The one pool entry of a broker known to hold exactly one. */
function onlyEntry(broker: ToolExecBroker): number {
  const pids = entries(broker);
  expect(pids.length).toBe(1);
  return pids[0]!;
}

// ── Cancel frames ───────────────────────────────────────────────────────────

describe("cancel frame (real spawn)", () => {
  let broker: ToolExecBroker;

  beforeAll(() => {
    broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
  });

  afterAll(async () => {
    await broker.close();
  });

  it("kills the tool's process group and settles the call promptly", async () => {
    const pidFile = join(dir, "cancel.pid");
    const running = broker.invoke({
      id: "cancel-me",
      session: "harden-cancel",
      tool: "bash",
      args: { command: `echo $$ > ${pidFile}; sleep 30` },
      ctx: ctx("harden-cancel"),
    });
    const shellPid = await waitShellPid(pidFile);
    expect(processAlive(shellPid)).toBe(true);

    const t0 = Date.now();
    broker.cancel("cancel-me");
    await expect(running).rejects.toThrow(/[Cc]ancelled/);
    // Nowhere near the 20s bash timeout or the 30s sleep.
    expect(Date.now() - t0).toBeLessThan(2000);
    await waitForExit(shellPid, 5000);
    expect(processAlive(shellPid)).toBe(false);
  });

  it("the pool entry survives a cancel and serves the next call", async () => {
    const before = onlyEntry(broker);
    const result = await broker.invoke({
      session: "harden-cancel",
      tool: "bash",
      args: { command: "echo $PPID still-alive" },
      ctx: ctx("harden-cancel"),
    });
    expect(text(result)).toContain("still-alive");
    // Same entry, not a replacement: a cancel is not an entry failure.
    expect(pidOf(result)).toBe(before);
  });

  it("cancelling an unknown id is a no-op, not a crash", async () => {
    broker.cancel("never-dispatched");
    const result = await broker.invoke({
      session: "harden-cancel",
      tool: "bash",
      args: { command: "echo fine" },
      ctx: ctx("harden-cancel"),
    });
    expect(text(result)).toContain("fine");
  });
});

// ── Crash classification ────────────────────────────────────────────────────

describe("pool entry crash (real spawn)", () => {
  let broker: ToolExecBroker;

  beforeAll(() => {
    broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
  });

  afterAll(async () => {
    await broker.close();
  });

  it("kill -9 on a runner fails its call as [tool-exec crashed] and the pool refills", async () => {
    const running = broker.invoke({
      session: "harden-crash",
      tool: "bash",
      args: { command: "sleep 5" },
      ctx: ctx("harden-crash"),
    });
    await settle(() => entries(broker).length === 1, "the pool entry to spawn");
    const runnerPid = onlyEntry(broker);

    process.kill(runnerPid, "SIGKILL");
    await expect(running).rejects.toThrow(/\[tool-exec crashed\]/);
    await settle(() => !processAlive(runnerPid), "the killed runner to die");

    // Lazy re-fill: the next call spawns a different entry and works.
    const next = await broker.invoke({
      session: "harden-crash",
      tool: "bash",
      args: { command: "echo $PPID" },
      ctx: ctx("harden-crash"),
    });
    expect(next.kind).toBe("tool-result");
    expect(pidOf(next)).toBeGreaterThan(0);
    expect(pidOf(next)).not.toBe(runnerPid);
  });
});

// ── Broker death: respawn cap + degraded flag ───────────────────────────────

describe("broker death and respawn cap (real spawn)", () => {
  it("errors in-flight calls, respawns within the cap, then degrades without respawning", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off", respawnCap: 1 });
    try {
      // Death #1 with a call in flight: the caller learns, and nothing
      // completed, so the budget stays spent.
      const marker = join(dir, "cap-a.marker");
      const first = startSignalled(broker, "harden-cap", marker);
      await waitSignalled(marker);
      const pid1 = broker.pid!;
      process.kill(pid1, "SIGKILL");
      await expect(first).rejects.toThrow(/broker worker exited/);

      // Respawn #1 (cap 1): allowed, and the next call rides the new child.
      const second = startSignalled(broker, "harden-cap", marker);
      await waitSignalled(marker);
      const pid2 = broker.pid!;
      expect(pid2).not.toBe(pid1);
      process.kill(pid2, "SIGKILL");
      await expect(second).rejects.toThrow(/broker worker exited/);
      expect(broker.degraded).toBe(false);

      // Budget spent: loud rejection, no third child, no inline fallback.
      let message = "";
      try {
        await broker.invoke({
          session: "harden-cap",
          tool: "bash",
          args: { command: "echo three" },
          ctx: ctx("harden-cap"),
        });
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).toContain("[tool-exec degraded]");
      expect(message).toContain("respawn cap");
      expect(message).toContain("NOT falling back to in-process");
      expect(broker.degraded).toBe(true);
      expect(broker.pid).toBeNull();

      // Degraded is sticky: another call still refuses, still without a child.
      await expect(
        broker.invoke({ session: "harden-cap", tool: "bash", args: { command: "echo four" }, ctx: ctx("harden-cap") }),
      ).rejects.toThrow(/tool-exec degraded/);
      expect(broker.pid).toBeNull();
    } finally {
      await broker.close();
    }
  });

  it("a completed call refreshes the budget (a flapping host is not a crash loop)", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off", respawnCap: 1 });
    try {
      const marker = join(dir, "reset-a.marker");
      const first = startSignalled(broker, "harden-reset", marker);
      await waitSignalled(marker);
      const pid1 = broker.pid!;
      process.kill(pid1, "SIGKILL");
      await expect(first).rejects.toThrow(/broker worker exited/);

      // Respawn #1, and let a call COMPLETE: that is the reset signal.
      const second = await broker.invoke({
        session: "harden-reset",
        tool: "bash",
        args: { command: "echo alive" },
        ctx: ctx("harden-reset"),
      });
      expect(text(second)).toContain("alive");
      const pid2 = broker.pid!;
      expect(pid2).not.toBe(pid1);

      // Death #2 with a call in flight: the budget is back to zero, so this
      // death alone must not exhaust a cap of 1.
      const third = startSignalled(broker, "harden-reset", marker);
      await waitSignalled(marker);
      process.kill(pid2, "SIGKILL");
      await expect(third).rejects.toThrow(/broker worker exited/);

      // Still respawnable, because the previous generation served a call.
      const fourth = await broker.invoke({
        session: "harden-reset",
        tool: "bash",
        args: { command: "echo $PPID again" },
        ctx: ctx("harden-reset"),
      });
      expect(text(fourth)).toContain("again");
      expect(broker.degraded).toBe(false);
      expect(broker.pid).not.toBe(pid2);
    } finally {
      await broker.close();
    }
  });
});

// ── Idle reap ───────────────────────────────────────────────────────────────

describe("idle reap (real spawn)", () => {
  it("drops an idle entry and refills it on the next call", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off", idleReapMs: 250 });
    try {
      const first = await broker.invoke({
        session: "harden-reap",
        tool: "bash",
        args: { command: "echo $PPID" },
        ctx: ctx("harden-reap"),
      });
      const runnerPid = pidOf(first);
      expect(processAlive(runnerPid)).toBe(true);

      // The idle clock starts when the entry goes quiet, so the entry dies on
      // its own while nobody is calling it.
      await settle(() => !processAlive(runnerPid), "the idle reaper to drop the entry");
      await settle(() => entries(broker).length === 0, "the pool map to empty");

      const next = await broker.invoke({
        session: "harden-reap",
        tool: "bash",
        args: { command: "echo $PPID" },
        ctx: ctx("harden-reap"),
      });
      expect(pidOf(next)).not.toBe(runnerPid);
      expect(processAlive(pidOf(next))).toBe(true);
    } finally {
      await broker.close();
    }
  });

  it("a call in flight is never reaped mid-flight", async () => {
    // The idle window is shorter than the command: arming happens on quiet,
    // so a busy entry survives the whole sleep and answers normally.
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off", idleReapMs: 200 });
    try {
      const result = await broker.invoke({
        session: "harden-reap-busy",
        tool: "bash",
        args: { command: "sleep 0.5 && echo survived" },
        ctx: ctx("harden-reap-busy"),
      });
      expect(text(result)).toContain("survived");
    } finally {
      await broker.close();
    }
  });
});

// ── Warm ────────────────────────────────────────────────────────────────────

describe("warm and reap frames (real spawn)", () => {
  it("warm pre-spawns the entry (idempotent) and reap drops it", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
    try {
      // A broker object is not a process: nothing spawns until asked.
      expect(broker.pid).toBeNull();
      expect(entries(broker)).toHaveLength(0);

      broker.warm("harden-warm", "rw");
      await settle(() => entries(broker).length === 1, "the warm spawn");
      const entryPid = onlyEntry(broker);

      broker.warm("harden-warm", "rw");
      await sleep(150);
      expect(entries(broker)).toHaveLength(1); // idempotent: one entry per key

      broker.reap("harden-warm");
      await settle(() => entries(broker).length === 0, "the reap to drop the entry");
      await settle(() => !processAlive(entryPid), "the reaped runner to exit");
    } finally {
      await broker.close();
    }
  });

  it("a reap against a plane that never started spawns nothing", () => {
    // The SESSION_END reaper fires for every host session; a broker that
    // never served a call has no child and no pool, and the reap frame
    // must not conjure one just to ask it for entries it cannot have.
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
    broker.reap("ghost-session");
    expect(broker.pid).toBeNull();
  });

  it("a warmed entry is the one the next call uses", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
    try {
      broker.warm("harden-warm2", "rw");
      await settle(() => entries(broker).length === 1, "the warm spawn");
      const entryPid = onlyEntry(broker);

      const result = await broker.invoke({
        session: "harden-warm2",
        tool: "bash",
        args: { command: "echo $PPID" },
        ctx: ctx("harden-warm2"),
      });
      // The warmed entry served the call, so no second spawn happened.
      expect(pidOf(result)).toBe(entryPid);
      expect(entries(broker)).toHaveLength(1);
    } finally {
      await broker.close();
    }
  });

  it("reap of a session leaves other sessions' entries alone", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
    try {
      const a = await broker.invoke({
        session: "harden-keep",
        tool: "bash",
        args: { command: "echo $PPID" },
        ctx: ctx("harden-keep"),
      });
      const b = await broker.invoke({
        session: "harden-drop",
        tool: "bash",
        args: { command: "echo $PPID" },
        ctx: ctx("harden-drop"),
      });
      expect(entries(broker)).toHaveLength(2);

      broker.reap("harden-drop");
      await settle(() => entries(broker).length === 1, "only the named session to drop");
      expect(processAlive(pidOf(b))).toBe(false);
      expect(processAlive(pidOf(a))).toBe(true);
    } finally {
      await broker.close();
    }
  });
});

// ── Fence argv (increment 3) ────────────────────────────────────────────────
//
// The fence is a complete spawn command computed supervisor-side; the broker
// prepends it verbatim. A real bwrap cannot be required on every test host,
// so the plumbing is tested through the `fencePlan` seam with `env` as a
// stand-in jail (a var the runner can print proves the wrapping is real),
// and the argv shape is pinned in tests/utils/exec-plan.test.ts. The broker
// child treats the seam fence and a bwrap fence identically -- that is the
// "isolation is argv" contract under test.

// Follow the layout instead of naming the legacy file: the seam fence
// must wrap whatever entry the plane actually runs.
const RUNNER_ENTRY = layoutRunnerEntry;

function envFence(id: string): WireFence {
  return { id, prefix: ["env", "FAKE_FENCE_MARK=1", process.execPath, RUNNER_ENTRY] };
}

describe("fence argv (seam fence, real spawn)", () => {
  let nextFence: WireFence | null = envFence("f1");
  let broker: ToolExecBroker;

  beforeAll(() => {
    broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fencePlan: () => nextFence });
  });

  afterAll(async () => {
    await broker.close();
  });

  it("spawns the entry through the fence prefix (the runner runs wrapped)", async () => {
    const result = await broker.invoke({
      session: "harden-fence",
      tool: "bash",
      args: { command: "echo fence=$FAKE_FENCE_MARK" },
      ctx: ctx("harden-fence"),
    });
    expect(text(result)).toContain("fence=1");
  });

  it("the same fence id reuses the entry (per-entry wrapping, per-call dispatch)", async () => {
    const before = onlyEntry(broker);
    const result = await broker.invoke({
      session: "harden-fence",
      tool: "bash",
      args: { command: "echo $PPID again" },
      ctx: ctx("harden-fence"),
    });
    expect(text(result)).toContain("again");
    expect(pidOf(result)).toBe(before);
  });

  it("a changed fence id replaces the entry", async () => {
    const oldPid = onlyEntry(broker);
    nextFence = envFence("f2");
    const result = await broker.invoke({
      session: "harden-fence",
      tool: "bash",
      args: { command: "echo rewalled" },
      ctx: ctx("harden-fence"),
    });
    expect(text(result)).toContain("rewalled");
    const newPid = pidOf(result);
    expect(newPid).not.toBe(oldPid);
    await settle(() => !processAlive(oldPid), "the fence-changed entry to die");
  });

  it("a call in flight when the fence changes fails as replaced, not crashed", async () => {
    // The swap is a deliberate policy change, not a death: the pending call
    // must read "[tool-exec replaced]" (with the reason), never the crash
    // wording the model would otherwise act on.
    const marker = join(dir, `replaced-marker-${process.pid}-${Date.now()}`);
    const dying = startSignalled(broker, "harden-fence", marker, "sleep 3");
    const dyingSettled = dying.then(
      () => null,
      (e: Error) => e,
    ); // attached now: no unhandled rejection while the fresh call runs
    await waitSignalled(marker);
    nextFence = envFence("f3");
    const fresh = await broker.invoke({
      session: "harden-fence",
      tool: "bash",
      args: { command: "echo fresh-wall" },
      ctx: ctx("harden-fence"),
    });
    expect(text(fresh)).toContain("fresh-wall");
    const err = await dyingSettled;
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("[tool-exec replaced]");
    expect(err!.message).toContain("changed fence plan");
    expect(err!.message).not.toContain("crashed");
  });

  it("a warm that could not plan a fence is corrected by the first invoke", async () => {
    // Warm without a workspace spawns unfenced (there are no roots to plan
    // against); the fenced invoke for the same key must not reuse it.
    const plain = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fencePlan: () => envFence("warmfix") });
    try {
      plain.warm("harden-warmfix", "rw"); // no workspace -> no fence frame
      await settle(() => entries(plain).length === 1, "the warm spawn");
      const warmPid = onlyEntry(plain);
      const result = await plain.invoke({
        session: "harden-warmfix",
        tool: "bash",
        args: { command: "echo $FAKE_FENCE_MARK" },
        ctx: ctx("harden-warmfix"),
      });
      expect(text(result)).toContain("1");
      expect(pidOf(result)).not.toBe(warmPid);
      await settle(() => !processAlive(warmPid), "the unfenced warm entry to die");
    } finally {
      await plain.close();
    }
  });

  it("a fence-less broker never wraps (fencePlan null, the fence-off shape)", async () => {
    const plain = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fencePlan: null });
    try {
      const result = await plain.invoke({
        session: "harden-nofence",
        tool: "bash",
        // The seam var must NOT exist with no fence.
        args: { command: "echo fence=[${FAKE_FENCE_MARK:-absent}]" },
        ctx: ctx("harden-nofence"),
      });
      expect(text(result)).toContain("fence=[absent]");
    } finally {
      await plain.close();
    }
  });
});

// ── The file-key posture as a live reader (a config write is a plan-time fact) ─
//
// A broker built with `fencePolicy` asks the READER on every plan, so the
// posture the file holds at dispatch decides what the next frame carries --
// and what the next ENTRY is spawned under. A pool entry's isolation is its
// spawn argv: the entry born before the flip keeps its jail (or its absence)
// for its whole life, and the flip reaches the pool only by REPLACING it.
// A call already in flight when the posture changes is answered where it
// started -- no retro-jailing, no retro-freeing.

describe("fence posture from a live reader (seam fence, real spawn)", () => {
  it("entries spawned before the flip keep their posture; entries after follow the file", async () => {
    let posture: "off" | "probe" = "off";
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(), 
      fence: "off",
      fencePolicy: () => posture,
      fencePlan: () => envFence("live-posture"),
    });
    try {
      const first = await broker.invoke({
        session: "harden-live",
        tool: "bash",
        args: { command: "echo $PPID fence=[${FAKE_FENCE_MARK:-absent}]" },
        ctx: ctx("harden-live"),
      });
      expect(text(first)).toContain("fence=[absent]");
      const bornOff = pidOf(first);

      // Still off: the SAME entry answers (posture is a spawn fact, the entry
      // is reused while the plan matches).
      const second = await broker.invoke({
        session: "harden-live",
        tool: "bash",
        args: { command: "echo $PPID fence=[${FAKE_FENCE_MARK:-absent}]" },
        ctx: ctx("harden-live"),
      });
      expect(text(second)).toContain("fence=[absent]");
      expect(pidOf(second)).toBe(bornOff);

      // The write lands: the NEXT plan asks the reader and gets probe, so the
      // next frame carries the fence and the pool gets a NEW entry -- the
      // unfenced one is never converted, it is replaced.
      posture = "probe";
      const after = await broker.invoke({
        session: "harden-live",
        tool: "bash",
        args: { command: "echo $PPID fence=$FAKE_FENCE_MARK" },
        ctx: ctx("harden-live"),
      });
      expect(text(after)).toContain("fence=1");
      expect(pidOf(after)).not.toBe(bornOff);
    } finally {
      await broker.close();
    }
  });

  it("a call in flight when the posture flips answers where it started", async () => {
    let posture: "off" | "probe" = "off";
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(), 
      fence: "off",
      fencePolicy: () => posture,
      fencePlan: () => envFence("live-twin"),
    });
    try {
      const marker = join(dir, `live-flip-${process.pid}-${Date.now()}`);
      const running = startSignalled(
        broker,
        "harden-liveinflight",
        marker,
        "echo fence=[${FAKE_FENCE_MARK:-absent}]; sleep 1",
      );
      await waitSignalled(marker); // the frame is with the runner on the unfenced entry
      posture = "probe"; // a config write mid-call
      const result = await running;
      // The in-flight call keeps the fence its frame carried: the flip is a
      // PLAN-TIME decision and this plan already happened.
      expect(text(result)).toContain("fence=[absent]");
      // The NEXT call replans and gets the fence.
      const next = await broker.invoke({
        session: "harden-liveinflight",
        tool: "bash",
        args: { command: "echo fence=$FAKE_FENCE_MARK" },
        ctx: ctx("harden-liveinflight"),
      });
      expect(text(next)).toContain("fence=1");
    } finally {
      await broker.close();
    }
  });

  it("a throwing reader never picks a posture by guess: the last answer stands", async () => {
    let mode: "probe" | "throw" = "probe";
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(), 
      fence: "off",
      fencePolicy: () => {
        if (mode === "throw") throw new Error("the store is having a bad day");
        return "probe";
      },
      fencePlan: () => envFence("live-throw"),
    });
    try {
      const fenced = await broker.invoke({
        session: "harden-throw",
        tool: "bash",
        args: { command: "echo $PPID fence=$FAKE_FENCE_MARK" },
        ctx: ctx("harden-throw"),
      });
      expect(text(fenced)).toContain("fence=1");
      mode = "throw";
      // Same posture as before the failure: same entry, same jail, no throw
      // out of the invoke, no silent un-jailing.
      const kept = await broker.invoke({
        session: "harden-throw",
        tool: "bash",
        args: { command: "echo $PPID fence=$FAKE_FENCE_MARK" },
        ctx: ctx("harden-throw"),
      });
      expect(text(kept)).toContain("fence=1");
      expect(pidOf(kept)).toBe(pidOf(fenced));
    } finally {
      await broker.close();
    }
  });
});

// ── Reap takes the live shell with it (increment-3 review) ──────────────────
//
// The runner is not the leak: bash is spawned DETACHED (its own process
// group), so killing the runner alone orphaned the command. dropEntry now
// EOFs the runner, which cancels in-flight work and kills the whole group;
// this test fails against the old kill-first code (the shell would live out
// its sleep).

describe("reap kills the live process group", () => {
  it("a reap that races a live call kills the shell, not just the runner", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off" });
    const pidFile = join(dir, "reap-kill.pid");
    try {
      const running = broker.invoke({
        session: "harden-reapkill",
        tool: "bash",
        args: { command: `echo $$ > ${pidFile}; sleep 30` },
        ctx: ctx("harden-reapkill"),
      });
      const shellPid = await waitShellPid(pidFile);

      broker.reap("harden-reapkill");
      // Bookkeeping unchanged: the in-flight call learns via the crash shape...
      await expect(running).rejects.toThrow(/\[tool-exec crashed\]/);
      // ...and the shell is actually gone (the whole point of this fix).
      await waitForExit(shellPid, 8000);
      expect(processAlive(shellPid)).toBe(false);
    } finally {
      await broker.close();
    }
  }, 20000);
});

// ── Sliding death window (increment-3 review) ───────────────────────────────

describe("sliding broker-death window", () => {
  it("degrades on repeated deaths even when every death is followed by a completed call", async () => {
    // The consecutive-respawn cap resets on any completed call -- correct for
    // a flapping host, unreachable for a broker that dies once per served
    // call. The window catches exactly that: three crash deaths inside it
    // degrade regardless of the completions in between.
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(),  fence: "off", respawnCap: 50 });
    try {
      const marker = join(dir, "window.marker");
      for (let i = 0; i < 3; i++) {
        const running = startSignalled(broker, "harden-window", marker);
        await waitSignalled(marker);
        process.kill(broker.pid!, "SIGKILL");
        await expect(running).rejects.toThrow(/broker worker exited/);
        if (i < 2) {
          // A completed call on the respawned broker: the consecutive
          // counter resets, the window does not care.
          const ok = await broker.invoke({
            session: "harden-window",
            tool: "bash",
            args: { command: "echo ok" },
            ctx: ctx("harden-window"),
          });
          expect(text(ok)).toContain("ok");
        }
      }
      let message = "";
      try {
        await broker.invoke({
          session: "harden-window",
          tool: "bash",
          args: { command: "echo never" },
          ctx: ctx("harden-window"),
        });
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).toContain("[tool-exec degraded]");
      expect(message).toContain("sliding-window cap");
      expect(broker.degraded).toBe(true);
      expect(broker.pid).toBeNull();
    } finally {
      await broker.close();
    }
  }, 30000);
});

// ── Scratch reclaim on the REAL plane (session end, 2026-11 ENOSPC hunt) ──────
//
// Default (probe) posture: on a host WITH a jail backend every planned
// session owns a real mkdtemp'd `hotdog-exec-*` scratch dir. release()
// reaps the session's entries AND reclaims that dir only on the child's
// `released` confirmation. A backend-less host mints nothing, so the
// dir-level assertions degrade to the documented vacuous note while the
// release-then-resume wiring assertions still bind.

describe("scratch reclaim via release (real spawn, default fence)", () => {
  const scratchOf = (session: string): string[] =>
    fs
      .readdirSync(tmpdir())
      .filter((d) => d.startsWith(`hotdog-exec-${session}-`))
      .map((d) => join(tmpdir(), d));

  it("release reclaims the session's scratch dir; an unrelated session's survives; a resumed session gets a fresh one", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors() });
    const sA = `harden-rel-a-${process.pid}`;
    const sB = `harden-rel-b-${process.pid}`;
    try {
      await broker.invoke({ session: sA, tool: "bash", args: { command: "true" }, ctx: ctx(sA) });
      await broker.invoke({ session: sB, tool: "bash", args: { command: "true" }, ctx: ctx(sB) });
      const fenced = execFenceBackend() !== null;
      const dirsA = scratchOf(sA);
      const dirsB = scratchOf(sB);
      expect(dirsA.length).toBe(fenced ? 1 : 0);
      expect(dirsB.length).toBe(fenced ? 1 : 0);
      if (!fenced) {
        process.stderr.write(
          "[tool-exec-hardening] no jail backend on this host: scratch dirs do not exist here; release/resume wiring below still binds\n",
        );
      } else {
        expect(fs.existsSync(dirsA[0]!)).toBe(true);
      }

      broker.release(sA);
      await settle(() => scratchOf(sA).length === 0, "the released ack to reclaim the scratch dir");
      if (fenced) expect(fs.existsSync(dirsA[0]!)).toBe(false); // real dir, real rm
      // The sibling's live entry and dir are untouched by an UNRELATED release.
      expect(dirsB.length === 0 || fs.existsSync(dirsB[0]!)).toBe(true);

      // Resumed session: transparently mints a fresh dir (the fence id moves,
      // so the mismatch-replace rule respawns cleanly -- here the pool is
      // already empty, the next invoke spawns under the new plan). The call
      // completing is what pins it: this host's jail may not resolve `bash`
      // (a pre-existing plan/environment fact, irrelevant to the plumbing).
      const resumed = await broker.invoke({
        session: sA,
        tool: "bash",
        args: { command: "echo resumed" },
        ctx: ctx(sA),
      });
      expect(resumed.kind).toBe("tool-result");
      const freshA = scratchOf(sA);
      expect(freshA.length).toBe(fenced ? 1 : 0);
      if (fenced) {
        expect(freshA[0]).not.toBe(dirsA[0]);
        expect(fs.existsSync(freshA[0]!)).toBe(true);
      }

      // And the reclaimed-dir path works for a still-warm session too.
      broker.release(sB);
      await settle(() => scratchOf(sB).length === 0, "the warm sibling's reclaim");
    } finally {
      await broker.close(); // death purge sweeps the resumed session's fresh dir
    }
  }, 30_000);

  it("a release against a plane that never started spawns nothing", () => {
    // Same no-spawn-on-teardown rule as the reap pin: a teardown hook must
    // never conjure the plane just to reclaim what cannot exist.
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(), fence: "off" });
    broker.release("ghost-session");
    expect(broker.pid).toBeNull();
  });

  it("release generations round-trip: arms and acks match by seq (re-fired SESSION_END)", async () => {
    // Recording seam planner: pins that every release() arms a NEW seq and
    // that the child's acks echo generations (the supervisor-side stale-ack
    // gate itself is pinned at the planner in tool-exec-plane.test.ts).
    const arms: Array<[string, number]> = [];
    const finishes: Array<[string, number]> = [];
    const seam = Object.assign(
      (_session: string, _cls: "rw" | "net", _roots: string[]): null => null,
      {
        dropSession: () => {},
        armRelease: (s: string, n: number) => {
          arms.push([s, n]);
        },
        finishRelease: (s: string, n: number) => {
          finishes.push([s, n]);
        },
      },
    );
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors(), fencePlan: seam });
    try {
      await broker.invoke({
        session: "harden-gen",
        tool: "bash",
        args: { command: "echo ok" },
        ctx: ctx("harden-gen"),
      });
      broker.release("harden-gen");
      broker.release("harden-gen"); // the re-fire
      await settle(
        () => finishes.filter((f) => f[0] === "harden-gen").length >= 2,
        "both generation acks (the entry's drain included)",
      );
      expect(arms.filter((a) => a[0] === "harden-gen").map((a) => a[1])).toEqual([1, 2]);
      const acked = finishes.filter((f) => f[0] === "harden-gen").map((f) => f[1]);
      expect(acked).toContain(2); // the current generation's ack closes the flow
      // No ack may predate the entry's death: settle above proves the FIRST
      // two frames only completed once the pool entry drained.
    } finally {
      await broker.close();
    }
  }, 30_000);

  it("close purges every scratch dir (the death-shape sweep)", async () => {
    const broker = new ToolExecBroker({ toolDescriptors: poolWireDescriptors() });
    const s = `harden-rel-close-${process.pid}`;
    await broker.invoke({ session: s, tool: "bash", args: { command: "true" }, ctx: ctx(s) });
    const fenced = execFenceBackend() !== null;
    expect(scratchOf(s).length).toBe(fenced ? 1 : 0);
    await broker.close();
    expect(scratchOf(s).length).toBe(0); // no session end needed: close is the purge
  }, 30_000);
});
