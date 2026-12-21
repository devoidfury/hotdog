import { describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CronStore, type CronTask } from "@experimental/cron/store.ts";
import { CronService } from "@experimental/cron/scheduler.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "hotdog-cron-sched-"));
}

function task(id: string, over: Partial<CronTask> = {}): CronTask {
  return {
    id,
    expr: "* * * * *",
    prompt: `run ${id}`,
    recurring: true, origin: "model",
    createdAt: 0,
    lastDispatch: null,
    ...over,
  };
}

function service(
  store: CronStore,
  fires: Array<{ id: string; slot: number | null }>,
  over: Partial<ConstructorParameters<typeof CronService>[0]> = {},
): CronService {
  return new CronService({
    store,
    catchupMs: 24 * HOUR,
    now: () => over.now?.() ?? at(2026, 3, 1, 10, 30),
    fire: (t, slot) => {
      fires.push({ id: t.id, slot });
      return true;
    },
    ...over,
  });
}

describe("CronService tick", () => {
  it("fires a due task once and records the slot", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);
      await svc.tick();
      expect(fires).toHaveLength(1);
      expect(fires[0]!.id).toBe("a");
      expect(svc.get("a")!.lastDispatch).toBe(fires[0]!.slot);
      // A second tick at the same instant owes nothing: no double fire.
      await svc.tick();
      expect(fires).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a fired one-shot as spent (no refire, no next fire) until its slot leaves the window", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("once", { expr: "* * * * *", recurring: false, origin: "model" })]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);
      await svc.tick();
      expect(fires).toHaveLength(1);
      // The row survives the fire so its lastRun stays recordable/visible...
      const spent = svc.get("once");
      expect(spent).not.toBeNull();
      expect(spent!.lastDispatch).not.toBeNull();
      // ...but it is spent: no next fire, and a later tick owes nothing.
      expect(svc.nextFire(spent!)).toBeNull();
      await svc.tick();
      expect(fires).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the missed pass removes a spent one-shot once its slot leaves the window", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      // Yearly so its latest slot ages out of the catchup window the next day.
      await store.save([
        task("y", { expr: "0 0 1 1 *", recurring: false, origin: "model", createdAt: at(2025, 1, 1, 0, 0) }),
      ]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { now: () => at(2026, 1, 1, 0, 0) });
      await svc.tick();
      expect(fires).toHaveLength(1);
      expect(svc.get("y")!.lastDispatch).not.toBeNull();
      // A day later the slot is outside the 24h window: removed, with a
      // notice naming the MISSING completion record (no recordLastRun ever
      // landed here -- distinct from the "done" wording).
      const notes: string[] = [];
      const svc2 = service(store, [], { now: () => at(2026, 1, 2, 1, 0), notice: (m) => notes.push(m) });
      await svc2.surfaceMissedOneShots();
      expect(svc2.get("y")).toBeNull();
      expect(notes.join("\n")).toContain("fired, completion never recorded");
      svc.stop();
      svc2.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes a fired every-minute one-shot after its dispatch leaves the catchup window", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const created = at(2026, 3, 1, 10, 0);
      let now = created;
      await store.save([
        task("once", { expr: "* * * * *", recurring: false, origin: "model", createdAt: created }),
      ]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const notes: string[] = [];
      const svc = service(store, fires, { now: () => now, notice: (m) => notes.push(m) });
      await svc.tick();
      expect(fires).toHaveLength(1);
      const dispatched = fires[0]!.slot!;
      now = dispatched + 24 * HOUR + MIN;
      const missed = await svc.surfaceMissedOneShots();
      expect(missed.map((t) => t.id)).toEqual(["once"]);
      expect(svc.get("once")).toBeNull();
      // Fired but never completed: the notice must say the completion record
      // is missing (the "done" wording belongs to the recorded path only).
      expect(notes.join("\n")).toContain("fired, completion never recorded");
      expect(fires).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retires a completed one-shot with a done notice, and neutralizes the expr", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([
        task("done", {
          // CR/LF as field separators survive parseCron (the store accepts
          // them); the prune notice must not carry them raw.
          expr: "0 9 *\r*\n*",
          recurring: false,
          origin: "model",
          createdAt: at(2026, 1, 1, 0, 0),
          lastDispatch: at(2026, 2, 28, 9, 0),
          lastRun: { atMs: at(2026, 2, 28, 9, 2), ok: true },
        }),
      ]);
      const notes: string[] = [];
      const svc = service(store, [], { now: () => at(2026, 3, 1, 10, 30), notice: (m) => notes.push(m) });
      const missed = await svc.surfaceMissedOneShots();
      expect(missed.map((t) => t.id)).toEqual(["done"]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("done, removed");
      expect(notes[0]!).not.toContain("never recorded");
      expect(notes[0]!).not.toMatch(/[\r\n]/);
      expect(notes[0]!).toContain("[U+000D]");
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retires a FAILED one-shot with a failed notice, never the done wording", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([
        task("failed", {
          recurring: false,
          origin: "model",
          createdAt: at(2026, 1, 1, 0, 0),
          lastDispatch: at(2026, 2, 28, 9, 0),
          // recordLastRun stores ok:false with the worker error; the prune
          // notice must report the failure, not claim completion.
          lastRun: { atMs: at(2026, 2, 28, 9, 2), ok: false, error: "boom" },
        }),
      ]);
      const notes: string[] = [];
      const svc = service(store, [], { now: () => at(2026, 3, 1, 10, 30), notice: (m) => notes.push(m) });
      const missed = await svc.surfaceMissedOneShots();
      expect(missed.map((t) => t.id)).toEqual(["failed"]);
      expect(notes).toHaveLength(1);
      expect(notes[0]!).toContain("last run failed, removed");
      expect(notes[0]!).not.toContain("done, removed");
      expect(notes[0]!).not.toContain("never recorded");
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes an exact-created-slot one-shot after downtime instead of firing a later slot", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const created = at(2026, 1, 1, 0, 0);
      let now = created;
      await store.save([
        task("exact", { expr: "0 0 1 1 *", recurring: false, origin: "model", createdAt: created }),
      ]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const notes: string[] = [];
      const svc = service(store, fires, { now: () => now, notice: (m) => notes.push(m) });
      await svc.surfaceMissedOneShots();
      expect(svc.get("exact")).not.toBeNull();
      now = at(2026, 1, 2, 1, 0);
      const missed = await svc.surfaceMissedOneShots();
      expect(missed.map((t) => t.id)).toEqual(["exact"]);
      expect(svc.get("exact")).toBeNull();
      expect(notes.join("\n")).toContain("never fired");
      now = at(2027, 1, 1, 0, 0);
      await svc.tick();
      expect(fires).toHaveLength(0);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries a failed delivery: the claim is released and the next tick fires", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      let deliver = false;
      const svc = service(store, fires, {
        fire: (t, slot) => {
          if (!deliver) return false;
          fires.push({ id: t.id, slot });
          return true;
        },
      });
      await svc.tick();
      expect(fires).toHaveLength(0);
      expect(svc.get("a")!.lastDispatch).toBeNull();
      deliver = true;
      await svc.tick(); // the released claim makes the retry possible
      expect(fires).toHaveLength(1);
      expect(svc.get("a")!.lastDispatch).toBe(fires[0]!.slot);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });


  it("serializes concurrent ticks so one slot fires once", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);
      await Promise.all([svc.tick(), svc.tick(), svc.tick()]);
      expect(fires).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not lose a fire's lastDispatch when a reload lands mid-tick", async () => {
    const root = await tempRoot();
    try {
      // A reload that swaps #tasks while the tick is parked in claim would
      // make the tick's post-fire save write the replaced array, losing the
      // lastDispatch it just set. Public reload is serialized, so it waits.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      class GatedStore extends CronStore {
        override async claim(id: string, slot: number): Promise<boolean> {
          await gate;
          return super.claim(id, slot);
        }
      }
      const store = new GatedStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);
      const tick = svc.tick(); // parks inside claim
      const reloading = svc.reload(); // queues behind the tick
      release();
      await Promise.all([tick, reloading]);
      const disk = await store.load();
      expect(disk.find((t) => t.id === "a")!.lastDispatch).not.toBeNull();
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("anchors a new recurring task on its first future slot, not today's past one", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const created = at(2026, 3, 1, 15, 0);
      await store.save([task("nine", { expr: "0 9 * * *", createdAt: created })]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      let now = created;
      const svc = service(store, fires, { now: () => now });
      await svc.tick(); // 15:00 today: today's 09:00 predates creation
      expect(fires).toHaveLength(0);
      now = at(2026, 3, 2, 9, 0);
      await svc.tick();
      expect(fires).toHaveLength(1);
      expect(fires[0]!.slot).toBe(at(2026, 3, 2, 9, 0));
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a future one-shot instead of surfacing it as missed", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([
        task("future", { expr: "0 0 1 1 *", recurring: false, origin: "model", createdAt: at(2026, 12, 18, 12, 0) }),
      ]);
      const notes: string[] = [];
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { now: () => at(2026, 12, 18, 12, 0), notice: (m) => notes.push(m) });
      await svc.surfaceMissedOneShots();
      expect(notes).toHaveLength(0);
      expect(svc.get("future")).not.toBeNull();
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a concurrent process's lastDispatch and additions across saves", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const one: Array<{ id: string; slot: number | null }> = [];
      const s1 = service(store, one);
      const s2 = service(store, []);
      await s1.tick(); // a fires and saves its lastDispatch
      await s2.add({ expr: "* * * * *", prompt: "b", recurring: true, origin: "model", name: "b" });
      const disk = await store.load();
      expect(disk.map((t) => t.id).sort()).toEqual(["a", "b"]);
      expect(disk.find((t) => t.id === "a")!.lastDispatch).not.toBeNull();
      s1.stop();
      s2.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("honours the kill switch live, every tick", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      let disabled = true;
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { isDisabled: () => disabled });
      await svc.tick();
      expect(fires).toHaveLength(0);
      disabled = false;
      await svc.tick();
      expect(fires).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("surfaces a missed one-shot once at startup and removes it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      // Yearly, so no slot falls inside a 24h catchup window: never payable.
      await store.save([task("stale", { expr: "0 0 1 1 *", recurring: false, origin: "model" })]);
      const notes: string[] = [];
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { notice: (m) => notes.push(m) });
      await svc.surfaceMissedOneShots();
      expect(fires).toHaveLength(0);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("stale");
      expect(svc.get("stale")).toBeNull();
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fires a one-shot still inside the catchup window instead of surfacing it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("soon", { expr: "30 10 * * *", recurring: false, origin: "model" })]);
      const notes: string[] = [];
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { notice: (m) => notes.push(m) });
      await svc.tick();
      expect(fires).toHaveLength(1);
      expect(notes).toHaveLength(0);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not fire the same slot twice across two services on one store", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const one: Array<{ id: string; slot: number | null }> = [];
      const two: Array<{ id: string; slot: number | null }> = [];
      const s1 = service(store, one);
      const s2 = service(store, two);
      await Promise.all([s1.tick(), s2.tick()]); // concurrent, not sequential
      expect(one.length + two.length).toBe(1);
      s1.stop();
      s2.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ── Sweeps, failure isolation, kill switch on run ─────────────────────────

describe("CronService sweeps and failure isolation", () => {
  it("sweeps stale claims at start, before the first tick", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pid: 999, pidAlive: () => false });
      await store.claim("a", 1000);
      const svc = service(store, []);
      await svc.start();
      // The dead-pid claim is gone: the slot is claimable again.
      expect(await store.claim("a", 1000)).toBe(true);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sweeps on the slow tick even with zero tasks and while disabled", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root, pid: 999, pidAlive: () => false });
      await store.claim("a", 1000);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { isDisabled: () => true });
      for (let i = 0; i < 60; i++) await svc.tick();
      expect(fires).toHaveLength(0);
      expect(await store.claim("a", 1000)).toBe(true); // swept despite the early returns
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates a throwing fire: claim released, peers still fire and save", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("boom"), task("ok")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, {
        fire: (t, slot) => {
          if (t.id === "boom") throw new Error("enqueue exploded");
          fires.push({ id: t.id, slot });
          return true;
        },
      });
      await svc.tick();
      expect(fires.map((f) => f.id)).toEqual(["ok"]);
      expect(svc.get("boom")!.lastDispatch).toBeNull();
      const disk = await store.load();
      expect(disk.find((t) => t.id === "ok")!.lastDispatch).not.toBeNull();
      // The peer is not refired, and the threw task stays parked (next test).
      await svc.tick();
      expect(fires.map((f) => f.id)).toEqual(["ok"]);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a throwing fire parks the task instead of retrying at 1 Hz; an edit re-arms it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("ghost", { profile: "nope" })]);
      let attempts = 0;
      const svc = service(store, [], {
        fire: () => {
          attempts++;
          throw new Error("profile 'nope' does not resolve");
        },
      });
      for (let i = 0; i < 5; i++) await svc.tick();
      // One attempt, not five: a deterministic failure does not flood.
      expect(attempts).toBe(1);
      expect(svc.get("ghost")!.lastDispatch).toBeNull();

      // A rename re-arms it under the new id (the park is per id).
      await svc.rename("ghost", "ghost2");
      await svc.tick();
      expect(attempts).toBe(2);
      // And the parked task stays parked while nothing changes.
      await svc.tick();
      expect(attempts).toBe(2);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses run while the kill switch is on", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { isDisabled: () => true });
      const out = await svc.run("a");
      expect(out.ok).toBe(false);
      expect(out.message).toContain("disabled");
      expect(fires).toHaveLength(0);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("re-fires a slot whose dead-pid claim was swept (at-least-once on crash)", async () => {
    const root = await tempRoot();
    try {
      // A crash after enqueue but before save leaves the claim and a null
      // lastDispatch; the startup sweep re-opens the slot and it fires again.
      const store = new CronStore({ root, pid: 999, pidAlive: () => false });
      await store.save([task("a")]);
      await store.claim("a", at(2026, 3, 1, 10, 30));
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);
      await svc.start();
      await svc.tick();
      expect(fires).toHaveLength(1);
      expect(fires[0]!.slot).toBe(at(2026, 3, 1, 10, 30));
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ── Hostile stored expr and sanity caps ───────────────────────────────────

describe("CronService hostile expr and caps", () => {
  it("treats a prototype-key expr as skip: no throw, no fire, no surface", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("proto", { expr: "constructor" })]);
      const notes: string[] = [];
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { notice: (m) => notes.push(m) });
      await svc.tick();
      expect(fires).toHaveLength(0);
      // Not surfaced as missed and not removed: an unparseable expr is a
      // per-tick skip with a warn-once, not a one-shot verdict.
      await svc.surfaceMissedOneShots();
      expect(notes).toHaveLength(0);
      expect(svc.get("proto")).not.toBeNull();
      expect(svc.nextFire(svc.get("proto")!)).toBeNull();
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an over-long prompt, an over-long expression and a 101st task", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      const svc = service(store, []);
      const long = await svc
        .add({ expr: "* * * * *", prompt: "x".repeat(8193) , recurring: true, origin: "model" })
        .then(() => null, (e: unknown) => String(e));
      expect(long).toContain("Prompt too long");
      // The expression text is bounded too: the tick reparses every stored
      // expression at 1 Hz, so an unbounded comma list is a CPU sink.
      const longExpr = await svc
        .add({ expr: "0,1,2".repeat(200), prompt: "p", recurring: true, origin: "model" })
        .then(() => null, (e: unknown) => String(e));
      expect(longExpr).toContain("Schedule too long");
      for (let i = 1; i <= 100; i++) {
        await svc.add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model", name: `t${i}` });
      }
      const over = await svc
        .add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model", name: "t101" })
        .then(() => null, (e: unknown) => String(e));
      expect(over).toContain("Task cap");
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
// ── Advancing-clock mutations: the save merge must not resurrect ──────────
// The harness above pins now() to a constant, so createdAt == loadedAt and a
// timestamp-bound merge can never see these. These tests advance the clock
// between reload, add, and delete/rename/fire.

describe("CronService advancing-clock mutations", () => {
  it("does not resurrect a task added and then deleted by this writer", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      let now = at(2026, 3, 1, 10, 0);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { now: () => now });
      await svc.add({ expr: "* * * * *", prompt: "x", recurring: true, origin: "model", name: "x" });
      now += MIN;
      expect(await svc.remove("x")).toBe(true);
      expect(await store.load()).toEqual([]);
      // A later save by the same writer must not push "x" back as a peer
      // addition: its createdAt is past the load, but this writer tombstoned it.
      await svc.add({ expr: "* * * * *", prompt: "y", recurring: true, origin: "model", name: "y" });
      expect((await store.load()).map((t) => t.id)).toEqual(["y"]);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not resurrect the old name of a renamed task", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      let now = at(2026, 3, 1, 10, 0);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { now: () => now });
      await svc.add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model", name: "old" });
      now += MIN;
      await svc.rename("old", "new");
      const disk = await store.load();
      expect(disk.map((t) => t.id)).toEqual(["new"]);
      expect(svc.get("old")).toBeNull();
      expect(svc.get("new")).not.toBeNull();
      // And a later save keeps it that way.
      await svc.add({ expr: "* * * * *", prompt: "q", recurring: true, origin: "model", name: "z" });
      expect((await store.load()).map((t) => t.id).sort()).toEqual(["new", "z"]);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a one-shot's lastRun is recorded on its spent row, and later saves keep the row", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      let now = at(2026, 3, 1, 10, 0);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { now: () => now });
      await svc.add({ expr: "* * * * *", prompt: "once", recurring: false, origin: "model", name: "o" });
      now += MIN;
      await svc.tick(); // fires; the row stays as a spent one-shot
      expect(fires).toHaveLength(1);
      // The completion lands on the spent row (the one-shot lastRun record).
      await svc.recordLastRun("o", { atMs: now, ok: true });
      const disk = await store.load();
      expect(disk.map((t) => t.id)).toEqual(["o"]);
      expect(disk[0]!.lastRun).toEqual({ atMs: now, ok: true });
      // A later save (a peer add) must not drop the spent row.
      await svc.add({ expr: "* * * * *", prompt: "other", recurring: true, origin: "model", name: "z" });
      const after = await store.load();
      expect(after.map((t) => t.id)).toEqual(["o", "z"]);
      expect(after.find((t) => t.id === "o")!.lastRun).toEqual({ atMs: now, ok: true });
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a peer's re-created task: the tombstone dies with the save that used it", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      let now = at(2026, 3, 1, 10, 0);
      const svcA = service(store, [], { now: () => now });
      await svcA.add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model", name: "n" });
      now += MIN;
      expect(await svcA.remove("n")).toBe(true);
      // A peer process schedules a NEW task with the deleted name.
      const svcB = service(store, [], { now: () => now });
      await svcB.reload();
      await svcB.add({ expr: "* * * * *", prompt: "peer", recurring: true, origin: "model", name: "n" });
      // A's next save must not drop the peer's re-created "n": A's tombstone
      // guarded A's own delete-save, and that save is done.
      now += MIN;
      await svcA.add({ expr: "* * * * *", prompt: "q", recurring: true, origin: "model", name: "m" });
      expect((await store.load()).map((t) => t.id).sort()).toEqual(["m", "n"]);
      svcA.stop();
      svcB.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a due task's pending slot, not the next future occurrence", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      // Created at 08:00 for the 09:00 slot; at 10:30 (inside the 24h catchup)
      // the task is due NOW -- the next tick fires the 09:00 slot, so the
      // display must show the pending slot, not tomorrow's occurrence.
      let now = at(2026, 3, 1, 8, 0);
      const svc = service(store, [], { now: () => now });
      await svc.add({ expr: "0 9 * * *", prompt: "p", recurring: true, origin: "model", name: "d" });
      now = at(2026, 3, 1, 10, 30);
      expect(svc.nextFire(svc.get("d")!)).toBe(at(2026, 3, 1, 9, 0));
      // A task whose slot is still in the future reports that future slot.
      await svc.add({ expr: "0 17 * * *", prompt: "p", recurring: true, origin: "model", name: "f" });
      expect(svc.nextFire(svc.get("f")!)).toBe(at(2026, 3, 1, 17, 0));
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves no timer behind when stop() lands during an in-flight start()", async () => {
    const root = await tempRoot();
    try {
      const store = new CronStore({ root });
      await store.save([task("a")]);
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires, { tickMs: 5 });
      const starting = svc.start(); // parks in reload/sweepClaims
      svc.stop(); // shutdown lands before the timer is armed
      await starting;
      // Without the disposed check, start() would arm the interval after
      // stop() cleared it and the leaked timer would keep ticking.
      await new Promise((r) => setTimeout(r, 30));
      expect(svc.tickCount).toBe(0);
      expect(fires).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describe("CronService persist failure", () => {
  it("rolls the in-memory list back when the save throws", async () => {
    const root = await tempRoot();
    try {
      const real = new CronStore({ root });
      let fail = true;
      const store = {
        load: () => real.load(),
        mtime: () => real.mtime(),
        save: async (tasks: CronTask[], opts: { removedIds?: ReadonlySet<string> }) => {
          if (fail) throw new Error("disk full");
          return real.save(tasks, opts);
        },
      } as unknown as CronStore;
      const svc = service(store, []);

      await expect(svc.add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model" })).rejects.toThrow("disk full");
      // The caller was told the add failed: memory must not keep the task, or
      // a later tick would retry-persist it.
      expect(svc.list()).toEqual([]);

      fail = false;
      await svc.add({ expr: "* * * * *", prompt: "p", recurring: true, origin: "model" });
      expect(svc.list()).toHaveLength(1);
      svc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rolls tick fire state back when the save throws", async () => {
    const root = await tempRoot();
    try {
      const real = new CronStore({ root });
      await real.save([task("a")]);
      let fail = true;
      const store = {
        load: () => real.load(),
        mtime: () => real.mtime(),
        claim: (id: string, slot: number) => real.claim(id, slot),
        release: (id: string, slot: number) => real.release(id, slot),
        sweepClaims: (now: number) => real.sweepClaims(now),
        save: async (tasks: CronTask[], opts: { removedIds?: ReadonlySet<string> }) => {
          if (fail) throw new Error("disk full");
          return real.save(tasks, opts);
        },
      } as unknown as CronStore;
      const fires: Array<{ id: string; slot: number | null }> = [];
      const svc = service(store, fires);

      await expect(svc.tick()).rejects.toThrow("disk full");
      // The fire landed and the save was rejected: memory must not keep the
      // dispatched slot the disk rejected. The claim still blocks the same
      // slot until it is swept/released, the normal at-least-once retry path.
      expect(fires).toHaveLength(1);
      expect(svc.get("a")!.lastDispatch).toBeNull();
      expect(svc.nextFire(svc.get("a")!)).toBe(fires[0]!.slot);

      fail = false;
      await real.release("a", fires[0]!.slot!);
      await svc.tick();
      expect(fires).toHaveLength(2);
      expect(svc.get("a")!.lastDispatch).toBe(fires[0]!.slot);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rolls remove, rename and missed-one-shot state back when the save throws", async () => {
    const root = await tempRoot();
    try {
      const real = new CronStore({ root });
      await real.save([task("keep"), task("gone")]);
      let fail = false;
      const store = {
        load: () => real.load(),
        mtime: () => real.mtime(),
        save: async (tasks: CronTask[], opts: { removedIds?: ReadonlySet<string> }) => {
          if (fail) throw new Error("disk full");
          return real.save(tasks, opts);
        },
      } as unknown as CronStore;
      const svc = service(store, []);
      await svc.reload();

      fail = true;
      await expect(svc.remove("keep")).rejects.toThrow("disk full");
      expect(svc.get("keep")).not.toBeNull();
      await expect(svc.rename("keep", "renamed")).rejects.toThrow("disk full");
      expect(svc.get("keep")).not.toBeNull();
      expect(svc.get("renamed")).toBeNull();

      // A missed one-shot is removed in memory only after its save lands.
      const missedRoot = await tempRoot();
      try {
        const missedStore = new CronStore({ root: missedRoot });
        await missedStore.save([task("old", {
          expr: "0 0 1 1 *",
          recurring: false, origin: "model",
          createdAt: at(2020, 1, 1, 0, 0),
        })]);
        const missed = {
          load: () => missedStore.load(),
          mtime: () => missedStore.mtime(),
          save: async (tasks: CronTask[], opts: { removedIds?: ReadonlySet<string> }) => {
            if (fail) throw new Error("disk full");
            return missedStore.save(tasks, opts);
          },
        } as unknown as CronStore;
        const svc2 = service(missed, [], { notice: () => {} });
        fail = true;
        await expect(svc2.surfaceMissedOneShots()).rejects.toThrow("disk full");
        expect(svc2.get("old")).not.toBeNull();
      } finally {
        await rm(missedRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

});
