import { describe, it, expect } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore, workspaceSlug, type CronTask } from "@experimental/cron/store.ts";

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "hotdog-cron-"));
}

function task(id: string, over: Partial<CronTask> = {}): CronTask {
  return {
    id,
    expr: "*/5 * * * *",
    prompt: `do ${id}`,
    recurring: true,
    createdAt: 0,
    lastDispatch: null,
    ...over,
  };
}

describe("workspaceSlug", () => {
  it("is readable, filesystem-safe, and distinct per path", () => {
    const a = workspaceSlug("/home/agent/hotdog");
    expect(a.startsWith("home-agent-hotdog-")).toBe(true);
    expect(a).not.toBe(workspaceSlug("/home/agent/other"));
    expect(workspaceSlug("/")).toBe(`root-${workspaceSlug("/").split("-").pop()}`);
  });
});

describe("CronStore", () => {
  it("round-trips the task list", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a"), task("b", { recurring: false })]);
      expect((await store.load()).map((t) => t.id)).toEqual(["a", "b"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads [] on a missing file but throws on a corrupt one", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      expect(await store.load()).toEqual([]);
      await writeFile(store.tasksPath, "{not json");
      await expect(store.load()).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("throws on a malformed entry instead of dropping it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await writeFile(store.tasksPath, JSON.stringify({ tasks: [task("ok"), { id: "bad" }] }));
      await expect(store.load()).rejects.toThrow(/entry 1/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a hand-edited origin, profile or lastRun that breaks the shape", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const bad: Array<[string, unknown]> = [
        ["origin", { origin: "harness" }],
        ["profile", { profile: "" }],
        ["profile", { profile: 7 }],
        ["lastRun", { lastRun: { atMs: "now", ok: true } }],
        ["lastRun", { lastRun: { atMs: 1, ok: "yes" } }],
        ["lastRun", { lastRun: { atMs: 1, ok: true, error: 3 } }],
      ];
      for (const [, over] of bad) {
        await writeFile(store.tasksPath, JSON.stringify({ tasks: [task("x", over as Partial<CronTask>)] }));
        await expect(store.load()).rejects.toThrow(/entry 0/);
      }
      // The accepted forms round-trip: both origins, a profile, and a run.
      await writeFile(
        store.tasksPath,
        JSON.stringify({
          tasks: [
            task("u", { origin: "user", profile: "fixer", lastRun: { atMs: 5, ok: false, error: "boom" } }),
            task("m", { origin: "model", lastRun: null }),
          ],
        }),
      );
      const ok = await store.load();
      expect(ok.map((t) => t.id)).toEqual(["u", "m"]);
      expect(ok[0]!.lastRun).toEqual({ atMs: 5, ok: false, error: "boom" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a hand-edited id, prompt or error that breaks the caps", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const bad: Array<[string, unknown]> = [
        ["empty id", { id: "" }],
        ["traversal id", { id: "../x" }],
        ["long id", { id: "a".repeat(65) }],
        ["long prompt", { prompt: "p".repeat(8193) }],
        ["long error", { lastRun: { atMs: 1, ok: false, error: "e".repeat(4097) } }],
      ];
      for (const [, over] of bad) {
        await writeFile(store.tasksPath, JSON.stringify({ tasks: [task("x", over as Partial<CronTask>)] }));
        await expect(store.load()).rejects.toThrow(/entry 0/);
      }
      // Duplicate ids are rejected too.
      await writeFile(store.tasksPath, JSON.stringify({ tasks: [task("dup"), task("dup")] }));
      await expect(store.load()).rejects.toThrow(/duplicate id/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("throws on an over-long expression instead of keeping it as a 1 Hz CPU sink", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const long = task("big", { expr: "0,1,2".repeat(200) }); // 1800 chars > MAX_EXPR_CHARS
      await writeFile(store.tasksPath, JSON.stringify({ tasks: [long] }));
      await expect(store.load()).rejects.toThrow(/entry 0/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("throws on a record whose lastDispatch is missing (undefined never becomes due)", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const bad = {
        id: "bad",
        expr: "*/5 * * * *",
        prompt: "do bad",
        sessionId: "s1",
        recurring: true,
        createdAt: 0,
      };
      await writeFile(store.tasksPath, JSON.stringify({ tasks: [task("ok"), bad] }));
      await expect(store.load()).rejects.toThrow(/entry 1/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("save propagates a corrupt file instead of overwriting it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await writeFile(store.tasksPath, "{not json");
      await expect(store.save([task("a")])).rejects.toThrow();
      expect(await readFile(store.tasksPath, "utf-8")).toBe("{not json");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("propagates a write failure instead of reporting success", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await mkdir(store.tasksPath, { recursive: true }); // a dir where the file belongs
      await expect(store.save([task("a")])).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("merges a concurrent writer's task and lastDispatch instead of clobbering", async () => {
    const root = await tempRoot();
    try {
      const a = new CronStore({ root });
      const b = new CronStore({ root });
      await a.save([task("x", { lastDispatch: 500 })]);
      await b.save([task("x", { lastDispatch: null }), task("y")]); // b never saw x's fire
      const both = await a.load();
      expect(both.map((t) => t.id).sort()).toEqual(["x", "y"]);
      expect(both.find((t) => t.id === "x")!.lastDispatch).toBe(500);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CronStore claims", () => {
  it("gives one fire to exactly one of two claimants", async () => {
    const root = await tempRoot();
    try {
      const a = new CronStore({ root, pid: 111 });
      const b = new CronStore({ root, pid: 222 });
      const [first, second] = await Promise.all([a.claim("t", 1000), b.claim("t", 1000)]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("claims different slots of the same task independently", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      expect(await store.claim("t", 1000)).toBe(true);
      expect(await store.claim("t", 2000)).toBe(true);
      expect(await store.claim("t", 1000)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases so the slot can be claimed again", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.claim("t", 1000);
      await store.release("t", 1000);
      expect(await store.claim("t", 1000)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sweeps a claim whose pid is dead, and one past the TTL", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pid: 999, pidAlive: () => false, claimTtlMs: 1000 });
      await store.claim("dead", 1000);
      await store.claim("old", 2000);
      const swept = await store.sweepClaims(Date.now() + 5000);
      expect(swept).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a fresh claim from a live pid on this host", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pid: 4242, pidAlive: () => true });
      await store.claim("live", 1000);
      expect(await store.sweepClaims(Date.now() + 1000)).toBe(0);
      const raw = await readFile(store.claimPath("live", 1000), "utf-8");
      expect(JSON.parse(raw).pid).toBe(4242);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a traversal-shaped task id inside the claims dir", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const p = store.claimPath("../../outside", 1);
      expect(p.startsWith(store.claimsDir + "/")).toBe(true);
      expect(p).not.toContain("outside");
      expect(await store.claim("../../outside", 1)).toBe(true);
      expect(await readdir(store.claimsDir)).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sweeps a foreign host's claim by TTL alone, never by its pid", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pid: 7, host: "here", pidAlive: () => false, claimTtlMs: 1000 });
      await mkdir(store.claimsDir, { recursive: true });
      // A pid that is dead THERE says nothing about liveness HERE.
      await writeFile(
        store.claimPath("f", 1),
        JSON.stringify({ pid: 99, host: "elsewhere", ts: Date.now(), taskId: "f", slot: 1 }),
      );
      expect(await store.sweepClaims(Date.now() + 500)).toBe(0);
      expect(await store.sweepClaims(Date.now() + 5000)).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sweeps a shape-wrong claim record as inert litter", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pidAlive: () => true });
      await mkdir(store.claimsDir, { recursive: true });
      // Syntactically valid but shape-wrong: must not read as a live foreign
      // claim that blocks the slot forever.
      await writeFile(store.claimPath("x", 1), "{}");
      await writeFile(store.claimPath("y", 2), JSON.stringify({ host: "here", ts: Date.now() }));
      expect(await store.sweepClaims(Date.now() + 1000)).toBe(2);
      expect(await readdir(store.claimsDir)).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stamps a claim with the injected clock", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, now: () => 1234 });
      expect(await store.claim("t", 1000)).toBe(true);
      const raw = await readFile(store.claimPath("t", 1000), "utf-8");
      expect(JSON.parse(raw).ts).toBe(1234);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails open when the claims dir cannot be written", async () => {
    const root = await tempRoot();
    try {
      // A file where the claims directory belongs: every mkdir/claim throws.
      await writeFile(join(root, "claims"), "blocked");
      const store = new CronStore({ root });
      expect(await store.claim("t", 1000)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
