// Per-session single-writer claim: the cross-process half of the session-log
// write guarantee.
//
// The write queue in extensions/session-log/record-count.ts serializes
// appends WITHIN one process; two hotdog processes sharing a session id
// still interleave turns, because nothing outside a process says who owns
// the log. This module is that outside: one claim file per session id
// (<log path>.claim, {pid, startedAt}) held by exactly one process for the
// session's lifetime. It sits beside the log (no directory of its own) so a
// missing or unwritable sessions dir fails the claim exactly the way it
// fails the append itself.
//
// Semantics:
//  - claimSessionWriter creates the file atomically (wx). A live foreign
//    owner loses; a dead pid, an unparseable file, or the same pid keeps/
//    reclaims the claim. Two reclaimers racing a stale file are resolved by
//    the second EEXIST: the winner stands.
//  - Crash safety needs no heartbeat: a dead owner's claim is stale on sight
//    (process.kill(pid, 0) says so) and the next claimant sweeps it. A
//    recycled pid can misreport a dead claim as live -- the same accepted
//    ceiling desktop/lock.ts states; release-on-session-end covers the
//    normal path.
//  - Callers: record-count.ts claims lazily on a session's first append and
//    refuses (warn-once, drop) appends while a live foreign owner holds it;
//    websocket resume.ts claims inside the adoption attempt and refuses the
//    adoption (adopted:false) when a live foreign owner holds it. The claim
//    is released at session end (dropRecordCount).
//
// The `pid` option is a contention-test seam: it records a foreign owner
// identity without spawning a second process.

import { readFile, rm, writeFile } from "node:fs/promises";

import { sessionPath } from "./session-log.ts";

export interface ClaimOwner {
  pid: number;
  startedAt: string;
}

export type ClaimResult = { ok: true } | { ok: false; owner: ClaimOwner };

export function writerClaimPath(sessionId: string): string {
  return `${sessionPath(sessionId)}.claim`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseOwner(raw: string): ClaimOwner | null {
  try {
    const data = JSON.parse(raw) as Partial<ClaimOwner>;
    if (typeof data?.pid !== "number") return null;
    return { pid: data.pid, startedAt: typeof data.startedAt === "string" ? data.startedAt : "" };
  } catch {
    return null;
  }
}

/** Claim this session's log for one process. EEXIST is the contention path:
 *  a live owner (or our own pid) loses, a dead/unparseable one is stale and
 *  gets replaced -- once, because a second EEXIST means a real race with
 *  another claimant that won. */
export async function claimSessionWriter(
  sessionId: string,
  opts: { pid?: number } = {},
): Promise<ClaimResult> {
  const path = writerClaimPath(sessionId);
  const pid = opts.pid ?? process.pid;
  const json = JSON.stringify({ pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, json, { flag: "wx" });
      return { ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = parseOwner(await readFile(path, "utf8").catch(() => ""));
      if (owner && owner.pid === pid) return { ok: true };
      if (owner && isPidAlive(owner.pid)) return { ok: false, owner };
      await rm(path, { force: true });
    }
  }
  const owner = parseOwner(await readFile(path, "utf8").catch(() => ""));
  return { ok: false, owner: owner ?? { pid: -1, startedAt: "" } };
}

/** Drop this process's claim at session end. A raced-over file belongs to
 *  whoever won and is left alone. */
export async function releaseSessionWriter(sessionId: string): Promise<void> {
  const path = writerClaimPath(sessionId);
  const owner = parseOwner(await readFile(path, "utf8").catch(() => ""));
  if (owner && owner.pid === process.pid) {
    await rm(path, { force: true }).catch(() => {});
  }
}