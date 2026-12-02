// The snapshot engine: cadence, the <= 0 disable, adaptive backoff,
// skip-if-running, the failure posture (last-good + stale + the issued-oid
// set PRESERVED), the 10k status-line overflow stop with its explicit
// refresh() escape hatch, the generation feed (onChanged fires only on a
// real gen bump), and the exact spawned argv (the owner-rung status command
// is part of the contract).
//
// git is faked through the single injectable choke point (plain DI, never
// module mocking): the fake answers `status` with byte-exact porcelain v2
// fixtures (the parser goldens own their shape) and records every argv, so
// spawn counts are the contract oracle. The 10k overflow uses the REAL
// STATUS_CAP constant with a synthetic 10k+1-line status run: the code has no
// env seam for the cap, and a cap-sized real fixture repo would only measure
// git, not the engine (the parser's own overflow goldens already prove the
// byte level). The closing describe is the real-fs
// half (real repo, real runner, real lstat for the gutter-base prune); every
// other test declares its synthetic world.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import {
  StatusEngine,
  STATUS_CAP,
  FORCE_REFRESH_MIN_MS,
  BACKOFF_AFTER_UNCHANGED,
  BACKOFF_MAX_MS,
} from "@experimental/git-status/snapshot.ts";
import { decodeText, runGit as realRunGit, type GitResult, RunGit } from "@experimental/git-status/git.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-gs-poller-"));

const NUL = "\u0000";
const enc = new TextEncoder();
const H1 = "a".repeat(40);

function ok(text: string): GitResult {
  return { code: 0, stdout: enc.encode(text), stderr: new Uint8Array() };
}
function out(...records: string[]): string {
  return records.join(NUL) + NUL;
}
function rec1(xy: string, path: string, hH = H1): string {
  return `1 ${xy} N... 100644 100644 100644 ${hH} ${"c".repeat(40)} ${path}`;
}

const GOOD = out(rec1(".M", "a.ts"));

interface Fake {
  run: RunGit;
  /** Every argv the engine passed through the choke point. */
  calls: string[][];
  statusCalls(): string[][];
  /** stdout for the next status runs. */
  setOutput(text: string): void;
  /** Exit code for status runs (non-zero reads as a failed status run). */
  setFail(fail: boolean): void;
  /** Hold status runs until release(); proves skip-if-running. */
  gate(): () => void;
}

function makeFake(initial = GOOD): Fake {
  const calls: string[][] = [];
  let output = initial;
  let fail = false;
  // When set, every status run waits on it: the release() flips it off.
  let blocker: Promise<void> | null = null;
  let releaseFn: (() => void) | null = null;
  const run: RunGit = async (argv) => {
    calls.push(argv);
    const sub = argv[2];
    if (sub === "status") {
      if (blocker) await blocker;
      return fail ? { code: 128, stdout: new Uint8Array(), stderr: enc.encode("fatal: boom") } : ok(output);
    }
    if (sub === "cat-file") return ok("BLOB-BYTES");
    return ok("");
  };
  return {
    run,
    calls,
    statusCalls: () => calls.filter((a) => a[2] === "status"),
    setOutput: (t) => {
      output = t;
    },
    setFail: (f) => {
      fail = f;
    },
    gate: () => {
      blocker = new Promise<void>((r) => (releaseFn = r));
      return () => {
        const done = releaseFn;
        blocker = null;
        releaseFn = null;
        done?.();
      };
    },
  };
}

/** A mutable clock: the engine's rate limiter reads it on every call. */
function clockAt(start = 10_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function engineAt(fake: Fake, clock = clockAt()) {
  // The synthetic roots here own no real files; these tests declare every
  // changed path a regular file (the real-fs prune owns its own test below).
  return new StatusEngine({ runGit: fake.run, now: clock.now, isRegular: () => true });
}

describe("the status argv (owner-rung contract)", () => {
  test("every status spawn is exactly -C <root> status --porcelain=v2 -z --untracked-files=all --no-renames", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA", "/tmp/repoB"]);
    const spawns = fake.statusCalls();
    expect(spawns.length).toBe(2);
    expect(spawns[0]).toEqual([
      "-C",
      "/tmp/repoA",
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ]);
    expect(spawns[1]).toEqual([
      "-C",
      "/tmp/repoB",
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ]);
    eng.dispose();
  });
});

describe("StatusEngine cadence (config 2.3 / 5)", () => {
  test("a positive refreshIntervalSecs drives the timer; every tick is one status per repo", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA"]);
    eng.setCadenceSecs(0.005); // 5 ms: the cadence knob is the contract, the value is test-scale
    const ticks0 = eng.tickCount();
    const calls0 = fake.statusCalls().length;
    await new Promise((r) => setTimeout(r, 120));
    eng.dispose();
    const ticks = eng.tickCount() - ticks0;
    expect(ticks).toBeGreaterThanOrEqual(2);
    // Exactly one status run per repo per tick: never two for one tick, never zero.
    expect(fake.statusCalls().length - calls0).toBe(ticks);
  });

  test("refreshIntervalSecs <= 0 disables the timer (explicit refresh still works)", async () => {
    for (const secs of [0, -1]) {
      const fake = makeFake();
      const eng = engineAt(fake);
      await eng.rescan(["/tmp/repoA"]); // the boot snapshot: exactly one tick
      eng.setCadenceSecs(secs);
      const afterBoot = eng.tickCount();
      expect(eng.nextDelayMs()).toBe(0);
      await new Promise((r) => setTimeout(r, 60));
      expect(eng.tickCount()).toBe(afterBoot);
      expect(eng.nextDelayMs()).toBe(0);
      // Parked-by-knob repos remain refreshable.
      const b = fake.statusCalls().length;
      await eng.refresh();
      expect(fake.statusCalls().length).toBe(b + 1);
      eng.dispose();
    }
  });

  test("backoff: x2 per unchanged result after 3, capped at 10s, reset by any change", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA"]);
    eng.setCadenceSecs(1);
    const step = async () => {
      await eng.tick();
      return eng.nextDelayMs();
    };
    // The rescan tick published changed content (streak 0); these ticks repeat it.
    expect(await step()).toBe(1000); //  streak 1
    expect(await step()).toBe(1000); //  streak 2
    expect(await step()).toBe(2000); //  streak 3 -> x2
    expect(await step()).toBe(4000);
    expect(await step()).toBe(8000);
    expect(await step()).toBe(BACKOFF_MAX_MS); // 16 s would break the cap
    fake.setOutput(out(rec1(".M", "changed.ts")));
    expect(await step()).toBe(1000); //  any change resets the streak
    eng.dispose();
    expect(BACKOFF_AFTER_UNCHANGED).toBe(3);
  });

  test("skip-if-running: an overlapping tick returns without queueing a second status", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA"]);
    const before = fake.statusCalls().length;
    const release = fake.gate();
    const first = eng.tick();
    await new Promise((r) => setTimeout(r, 10));
    const second = await Promise.race([
      eng.tick().then(() => "returned"),
      new Promise((r) => setTimeout(() => r("pending"), 30)),
    ]);
    expect(second).toBe("returned"); // the overlap is skipped, not queued
    release();
    await first;
    expect(fake.statusCalls().length).toBe(before + 1);
    eng.dispose();
  });
});

describe("StatusEngine generation feed (the push seam)", () => {
  test("onChanged fires only when gen bumps; unsubscribe silences it", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    let fired = 0;
    const off = eng.onChanged(() => fired++);
    await eng.rescan(["/tmp/repoA"]); // first publish: gen 0 -> 1
    expect(fired).toBe(1);
    await eng.tick(); // unchanged content: no bump, no fire
    expect(fired).toBe(1);
    fake.setOutput(out(rec1(".M", "other.ts")));
    await eng.tick(); // content changed: gen bumps, fires
    expect(fired).toBe(2);
    expect(eng.snapshot()!.gen).toBe(2);
    off();
    fake.setOutput(out(rec1(".M", "third.ts")));
    await eng.tick();
    expect(fired).toBe(2); // unsubscribed
    eng.dispose();
  });

  test("failure flips the feed exactly once: the stale transition is content, repeats are not", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA"]);
    let fired = 0;
    eng.onChanged(() => fired++);
    fake.setFail(true);
    await eng.tick();
    // The stale flip changes the published payload: one bump, one fire.
    expect(fired).toBe(1);
    expect(eng.snapshot()!.repos[0]!.stale).toBe(true);
    expect(eng.snapshot()!.repos[0]!.entries.length).toBe(1); // frozen last-good
    await eng.tick(); // the freeze repeats: no new content, no fire
    expect(fired).toBe(1);
    fake.setFail(false);
    await eng.tick(); // recovery flips stale back: one more bump
    expect(fired).toBe(2);
    eng.dispose();
  });
});

describe("StatusEngine failure posture", () => {
  test("a failed run keeps the last-good snapshot with stale:true AND its issued set", async () => {
    const fake = makeFake();
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoA"]);
    const frozen = eng.snapshot()!;
    expect(frozen.repos[0]!.stale).toBe(false);
    expect(await eng.readBlob(H1)).not.toBeNull();

    fake.setFail(true);
    await eng.tick();
    const staleSnapshot = eng.snapshot()!;
    // Same content, flagged stale: badges never clear on a failed poll.
    expect(staleSnapshot.repos[0]!.entries).toEqual(frozen.repos[0]!.entries);
    expect(staleSnapshot.repos[0]!.stale).toBe(true);
    expect(eng.lastError()).toContain("exit 128");
    // The issued-oid set the client was just handed keeps serving blobs.
    expect(await eng.readBlob(H1)).not.toBeNull();

    // Repeated failures keep the freeze; a recovery clears the flag only.
    await eng.tick();
    expect(eng.snapshot()!.repos[0]!.stale).toBe(true);
    expect(eng.snapshot()!.repos[0]!.entries).toEqual(frozen.repos[0]!.entries);
    fake.setFail(false);
    await eng.tick();
    expect(eng.snapshot()!.repos[0]!.stale).toBe(false);
    expect(eng.lastError()).toBeNull();
    eng.dispose();
  });

  test("a repo that has NEVER succeeded is absent from the wire, visible in the stats", async () => {
    // The snapshot only carries repos with data to serve; the never-good
    // one has no badges to freeze. Its failure is visible where the operator
    // looks (lastError + the panel's stale count), not as an empty entry the
    // client would have to special-case.
    let failA = true;
    const run: RunGit = async (argv) => {
      if (argv[2] !== "status") return ok("");
      if (argv[1] === "/tmp/repoA" && failA) {
        return { code: 128, stdout: new Uint8Array(), stderr: enc.encode("fatal: no") };
      }
      return ok(out(rec1(".M", `${argv[1] === "/tmp/repoA" ? "a" : "b"}.ts`)));
    };
    const eng = new StatusEngine({ runGit: run });
    await eng.rescan(["/tmp/repoA", "/tmp/repoB"]);
    const p = eng.snapshot()!;
    expect(p.repos.map((r) => r.root)).toEqual(["/tmp/repoB"]);
    expect(eng.stats().stale).toBe(1);
    // lastError() is the most recent failure reason and is cleared by any
    // success in the same tick; it only has to name a reason on the panel.
    // Recovery promotes it onto the wire with a real snapshot.
    failA = false;
    await eng.tick();
    expect(eng.snapshot()!.repos.map((r) => r.root)).toEqual(["/tmp/repoA", "/tmp/repoB"]);
    expect(eng.stats().stale).toBe(0);
    eng.dispose();
  });

  test("a failed repo never drags the healthy ones down", async () => {
    const calls: string[][] = [];
    let failA = false;
    const run: RunGit = async (argv) => {
      calls.push(argv);
      if (argv[2] !== "status") return ok("");
      if (argv[1] === "/tmp/repoA" && failA) {
        return { code: 128, stdout: new Uint8Array(), stderr: enc.encode("fatal: lock") };
      }
      return ok(out(rec1(".M", argv[1] === "/tmp/repoA" ? "a.ts" : "b.ts")));
    };
    const eng = new StatusEngine({ runGit: run });
    await eng.rescan(["/tmp/repoA", "/tmp/repoB"]);
    failA = true;
    await eng.tick();
    const p = eng.snapshot()!;
    const byRoot = new Map(p.repos.map((r) => [r.root, r]));
    expect(byRoot.get("/tmp/repoA")!.stale).toBe(true);
    expect(byRoot.get("/tmp/repoB")!.stale).toBe(false);
    // Both keep their entries; the failed one still has its last-good badge set.
    expect(byRoot.get("/tmp/repoA")!.entries.length).toBe(1);
    eng.dispose();
  });
});

describe("StatusEngine overflow (10k status lines, 2.3)", () => {
  const overflowOutput = (extra = 5) =>
    out(...Array.from({ length: STATUS_CAP + extra }, (_, i) => `? f${i}.ts`));

  test("overflow => first 10k entries, truncated:true, timer stops asking", async () => {
    const fake = makeFake(overflowOutput());
    const eng = engineAt(fake);
    await eng.rescan(["/tmp/repoBig"]);
    const p = eng.snapshot()!;
    expect(p.repos[0]!.truncated).toBe(true);
    expect(p.repos[0]!.entries.length).toBe(STATUS_CAP);
    expect(p.repos[0]!.entries[0]!.p).toBe("f0.ts");

    // The parked repo costs nothing on further ticks.
    const before = fake.statusCalls().length;
    await eng.tick();
    await eng.tick();
    expect(fake.statusCalls().length).toBe(before);
    expect(eng.stats().parked).toBe(1);
    eng.dispose();
  });

  test("refresh() forces exactly one run for the parked repo, rate-limited per repo", async () => {
    const clock = clockAt();
    const fake = makeFake(overflowOutput());
    const eng = engineAt(fake, clock);
    await eng.rescan(["/tmp/repoBig"]);
    expect(eng.stats().parked).toBe(1);

    await eng.refresh();
    expect(fake.statusCalls().length).toBe(2); // boot + the forced run
    // Inside the 5 s window a second explicit request is refused (still parked).
    clock.advance(FORCE_REFRESH_MIN_MS - 1);
    await eng.refresh();
    expect(fake.statusCalls().length).toBe(2);
    clock.advance(2);
    await eng.refresh();
    expect(fake.statusCalls().length).toBe(3);
    eng.dispose();
  });

  test("unparked repos keep polling while an overflowing repo is parked", async () => {
    const calls: string[][] = [];
    let big = overflowOutput();
    let small = out(rec1(".M", "s.ts"));
    const run: RunGit = async (argv) => {
      calls.push(argv);
      if (argv[2] !== "status") return ok("");
      return ok(argv[1] === "/tmp/repoBig" ? big : small);
    };
    const eng = new StatusEngine({ runGit: run });
    await eng.rescan(["/tmp/repoBig", "/tmp/repoSmall"]);
    const before = calls.length;
    await eng.tick();
    const spawned = calls.slice(before).filter((a) => a[2] === "status");
    expect(spawned.length).toBe(1);
    expect(spawned[0]![1]).toBe("/tmp/repoSmall");
    expect(eng.stats()).toEqual({ gen: eng.stats().gen, repos: 2, stale: 0, parked: 1 });
    // Explicit refresh re-runs the big repo and un-parks it once its output fits.
    big = out(rec1(".M", "fits.ts"));
    await eng.refresh();
    const p = eng.snapshot()!;
    const bigRepo = p.repos.find((r) => r.root === "/tmp/repoBig")!;
    expect(bigRepo.truncated).toBe(false);
    expect(eng.stats().parked).toBe(0);
    eng.dispose();
  });

  test("refresh() also re-runs healthy repos (it is the client's bump path), rate-limited", async () => {
    const clock = clockAt();
    const fake = makeFake();
    const eng = engineAt(fake, clock);
    await eng.rescan(["/tmp/repoA"]);
    const b = fake.statusCalls().length;
    await eng.refresh();
    expect(fake.statusCalls().length).toBe(b + 1);
    await eng.refresh(); // inside the window: refused, no extra spawn
    expect(fake.statusCalls().length).toBe(b + 1);
    eng.dispose();
  });
});

describe("decode posture (lossy TextDecoder, the v1 stance)", () => {
  test("non-UTF-8 status bytes decode to replacement chars, never a thrown parse", async () => {
    // A filename git emitted in a legacy encoding: the wire keeps it as
    // replacement characters (documented lossy-decode), and the record still
    // parses -- the pipeline must not blow up on a byte the client can't name.
    const raw = new Uint8Array([
      ...enc.encode(`1 .M N... 100644 100644 100644 ${H1} ${"c".repeat(40)} `),
      0xff,
      0xfe,
      ...enc.encode(`.ts${NUL}`),
    ]);
    let seen = "";
    const run: RunGit = async () => {
      seen = decodeText(raw);
      return { code: 0, stdout: raw, stderr: new Uint8Array() };
    };
    const eng = new StatusEngine({ runGit: run });
    await eng.rescan(["/tmp/repoBytes"]);
    expect(seen).toContain("\uFFFD\uFFFD.ts");
    const p = eng.snapshot()!;
    expect(p.repos[0]!.entries.length).toBe(1);
    expect(p.repos[0]!.entries[0]!.p).toBe("\uFFFD\uFFFD.ts");
    expect(p.repos[0]!.entries[0]!.t).toBe("modified");
    eng.dispose();
  });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

// `h` ships ONLY when a gutter can exist. The snapshot
// build lstats the h-carrying entries -- lstat, never stat, so a symlink to
// a perfectly regular outside file still refuses the gutter (VSCode's
// quick-diff posture). This is the only real-fs test here: real repo, real
// runner, default oracle.
const gitSuite = Bun.which("git") !== null ? describe : describe.skip;
gitSuite("gutter-base prune at snapshot build", () => {
  async function git(cwd: string, ...args: string[]): Promise<string> {
    const proc = Bun.spawn({
      cmd: ["git", "-C", cwd, ...args],
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    const text = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
    return text;
  }
  const author = ["-c", "user.email=t@t", "-c", "user.name=t"];

  test("symlink and missing worktree entries ship no h; regular files keep theirs", async () => {
    const parent = join(TMP, "prune");
    const root = join(parent, "repo");
    mkdirSync(root, { recursive: true });
    // The symlink target lives OUTSIDE the repo: stat would call it regular,
    // which is exactly why the prune lstats.
    writeFileSync(join(parent, "outside.txt"), "OUTSIDE\n");
    await git(root, "init", "-b", "main");
    writeFileSync(join(root, "reg.txt"), "REG-HEAD\n");
    writeFileSync(join(root, "lnk.txt"), "LNK-HEAD\n");
    writeFileSync(join(root, "del.txt"), "DEL-HEAD\n");
    await git(root, ...author, "add", "-A");
    await git(root, ...author, "commit", "-m", "seed");
    // Three changed shapes: a regular edit, a file replaced by a symlink,
    // and a staged change whose worktree copy is gone (porcelain MD).
    writeFileSync(join(root, "reg.txt"), "REG-EDITED\n");
    rmSync(join(root, "lnk.txt"));
    symlinkSync(join(parent, "outside.txt"), join(root, "lnk.txt"));
    writeFileSync(join(root, "del.txt"), "DEL-STAGED\n");
    await git(root, ...author, "add", "del.txt");
    rmSync(join(root, "del.txt"));

    // Real runner, default (real) lstat oracle: production's snapshot build.
    const eng = new StatusEngine({ runGit: realRunGit });
    await eng.rescan([root]);
    const found = eng.snapshot()!.repos.find((r) => r.root === root);
    expect(found, "fixture repo missing from the snapshot").toBeDefined();
    const byPath = new Map(found!.entries.map((e) => [e.p, e]));

    // Badges ride regardless of the worktree shape.
    expect(byPath.get("reg.txt")!.t).toBe("modified");
    expect(byPath.get("lnk.txt")).toEqual({ p: "lnk.txt", g: "T", t: "modified" });
    expect(byPath.get("del.txt")).toEqual({ p: "del.txt", g: "D", t: "deleted" });

    // Only the regular file keeps its gutter base.
    const regOid = (await git(root, "rev-parse", "HEAD:reg.txt")).trim();
    expect(byPath.get("reg.txt")!.h).toBe(regOid);

    // The pruned oids were never issued: the objects exist in the store, yet
    // the allowlist refuses them (no advertised gutter, no blob).
    const lnkOid = (await git(root, "rev-parse", "HEAD:lnk.txt")).trim();
    const delOid = (await git(root, "rev-parse", "HEAD:del.txt")).trim();
    expect(lnkOid).toMatch(/^[0-9a-f]{40}$/);
    expect(await eng.readBlob(lnkOid)).toBeNull();
    expect(await eng.readBlob(delOid)).toBeNull();
    expect(await eng.readBlob(regOid)).not.toBeNull();
    eng.dispose();
  });
});
