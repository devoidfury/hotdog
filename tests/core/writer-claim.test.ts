// Per-session single-writer claim (core/session/writer-claim.ts) and its
// wiring into the session-log write path (record-count.ts).
//
// The claim is the cross-process half of the log write guarantee: exactly
// one process owns a session id's log at a time, stale claims from dead pids
// are reclaimed, and an unclaimed single-process session behaves exactly as
// before (claim-then-append, released at session end).

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import {
  claimSessionWriter,
  releaseSessionWriter,
  writerClaimPath,
} from "@core/session/writer-claim.ts";
import { queuedAppend, dropRecordCount } from "@extensions/session-log/record-count.ts";
import { TMP_PARENT } from "../helpers.ts";

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-sessions-claim-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try {
    rmSync(SESSIONS_DIR, { recursive: true, force: true });
  } catch {}
});

function cleanup(sessionId: string) {
  try {
    rmSync(writerClaimPath(sessionId), { force: true });
  } catch {}
  try {
    rmSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), { force: true });
  } catch {}
}

/** A live child process; kill it (and reap it, so its pid stops reading as
 *  alive) with killChild. */
function spawnChild(ms: number): Bun.Subprocess {
  return Bun.spawn([process.execPath, "-e", `setTimeout(() => {}, ${ms})`]);
}

async function killChild(child: Bun.Subprocess): Promise<void> {
  try {
    child.kill(9);
  } catch {}
  await child.exited;
}

describe("session writer claim", () => {
  it("two competing claimants on one session id: exactly one wins, the other sees the loss", async () => {
    const sid = `claim-race-${Date.now()}`;
    const child = spawnChild(5000);
    const loserPid = child.pid;
    try {
      const winner = await claimSessionWriter(sid, { pid: loserPid });
      expect(winner.ok).toBe(true);
      const second = await claimSessionWriter(sid, { pid: process.pid });
      expect(second.ok).toBe(false);
      expect(second.ok === false && second.owner.pid).toBe(loserPid);
      // The same claimant re-claiming its own file is idempotent, not a loss.
      const again = await claimSessionWriter(sid, { pid: loserPid });
      expect(again.ok).toBe(true);
    } finally {
      await killChild(child);
      cleanup(sid);
    }
  });

  it("three stale claimants race through the final EEXIST fallback", async () => {
    const sid = `claim-race-final-${Date.now()}`;
    // Negative pids are the existing dead-owner seam: no process can be alive
    // for them, so a loss can only be the final fallback after both attempts.
    writeFileSync(
      writerClaimPath(sid),
      JSON.stringify({ pid: -100, startedAt: new Date().toISOString() }),
    );
    try {
      const results = await Promise.all(
        [-101, -102, -103].map((pid) => claimSessionWriter(sid, { pid })),
      );
      expect(results.some((result) => result.ok)).toBe(true);
      expect(results.some((result) => !result.ok)).toBe(true);
    } finally {
      cleanup(sid);
    }
  });

  it.skipIf(process.platform === "win32")("recovers when a claim vanishes before the owner read", async () => {
    const sid = `claim-vanish-${Date.now()}`;
    const claimPath = writerClaimPath(sid);
    // A dangling symlink makes the EEXIST read fail deterministically. The
    // claimant must remove that stale entry and retry with a regular file.
    symlinkSync(join(SESSIONS_DIR, "missing-claim-target"), claimPath);
    try {
      expect(await claimSessionWriter(sid, { pid: -101 })).toEqual({ ok: true });
      expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(-101);
    } finally {
      cleanup(sid);
    }
  });

  it("reclaims a stale claim from a dead pid", async () => {
    const sid = `claim-stale-${Date.now()}`;
    const deadChild = spawnChild(0); // exits immediately: dead by the time we claim
    await deadChild.exited;
    const deadPid = deadChild.pid;
    expect(await claimSessionWriter(sid, { pid: deadPid })).toEqual({ ok: true });
    // The dead owner's file is swept by the next claimant, which becomes the owner.
    const reclaim = await claimSessionWriter(sid);
    expect(reclaim.ok).toBe(true);
    expect(JSON.parse(readFileSync(writerClaimPath(sid), "utf8")).pid).toBe(process.pid);
    // Releasing our own claim drops the file; a foreign owner's file survives.
    await releaseSessionWriter(sid);
    expect(existsSync(writerClaimPath(sid))).toBe(false);
    await claimSessionWriter(sid, { pid: deadPid });
    await releaseSessionWriter(sid);
    expect(existsSync(writerClaimPath(sid))).toBe(true);
    cleanup(sid);
  });

  it("single-process behaviour is unchanged: append claims, session end releases", async () => {
    const sid = `claim-single-${Date.now()}`;
    const logPath = join(SESSIONS_DIR, `${sid}.jsonl`);
    try {
      await queuedAppend(sid, logPath, '{"source":"input"}\n', "input");
      expect(readFileSync(logPath, "utf8")).toContain('"source":"input"');
      expect(JSON.parse(readFileSync(writerClaimPath(sid), "utf8")).pid).toBe(process.pid);
      // A second append reuses the claim instead of re-claiming.
      await queuedAppend(sid, logPath, '{"source":"llm"}\n', "llm");
      expect(readFileSync(logPath, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
      dropRecordCount(sid);
      for (let i = 0; i < 50 && existsSync(writerClaimPath(sid)); i++) {
        await new Promise((r) => setTimeout(r, 1));
      }
      expect(existsSync(writerClaimPath(sid))).toBe(false);
    } finally {
      cleanup(sid);
    }
  });

  it("the write path refuses to interleave under a live foreign claim", async () => {
    const sid = `claim-refuse-${Date.now()}`;
    const logPath = join(SESSIONS_DIR, `${sid}.jsonl`);
    const child = spawnChild(5000);
    const ownerPid = child.pid;
    try {
      expect((await claimSessionWriter(sid, { pid: ownerPid })).ok).toBe(true);
      await queuedAppend(sid, logPath, '{"source":"input"}\n', "input");
      expect(existsSync(logPath)).toBe(false);
      // Once the owner dies, the next append reclaims and lands.
      await killChild(child);
      await queuedAppend(sid, logPath, '{"source":"input"}\n', "input");
      expect(readFileSync(logPath, "utf8")).toContain('"source":"input"');
    } finally {
      await killChild(child);
      cleanup(sid);
    }
  });
});