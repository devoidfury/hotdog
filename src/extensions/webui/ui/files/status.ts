/// <reference lib="dom" />
// The workspace-status client half: the snapshot ingest, the PURE join/
// propagate ops the tree badges and tab tones project, the C2S bump +
// requestId-correlated blob bridge, and the gutter-mark engine
// (buffer-vs-base diff on a debounce).
//
// Capability doctrine (the whole feature hangs on it): DATA ARRIVAL. The
// server pushes S2C workspaceStatus frames only when a provider is
// registered (and never any blob response without a request); nothing is
// advertised anywhere else. No frame ever seen ⇒ statusJoinAtom stays null,
// every renderer gates to nothing, and this module sends exactly zero
// frames of its own (the bump gates on the transport, the gutter arms off
// the join). The vocabulary crossing the wire is tone + glyph + path; the
// palette in styles.css is tone-only, and no class is provider-named.
//
// Join doctrine (the tree.tsx:13-20 ops contract): buildStatusJoin/statusLookup
// are pure data -> data; renderers look up by the tree's own absolute paths.
// Directory badges are DERIVED, never sent: propagate up from descendants by
// priority conflict(4) > modified/staged(2) > everything-else(1), deleted does
// not propagate. Untracked files arrive individually (--untracked-files=all),
// so their directories light up through the same derivation. Absence is
// always "no badge", never a clean-claim -- a truncated repo simply stops
// having entries.

import { reactiveState } from "../utils.ts";
import type {
  WorkspaceStatusEntryWire,
  WorkspaceStatusRepoWire,
  WorkspaceStatusTone,
} from "@extensions/websocket/protocol.ts";
import { diffLineStatuses, type GutterMark } from "@utils/diff.ts";

/** The styling vocabulary the webui knows, verbatim from the snapshot.
 *  No "renamed": the provider runs with rename detection off, so a staged
 *  rename arrives as a delete of the old path plus an add of the new. */
export type StatusTone = WorkspaceStatusTone;

/** One badge: the server's glyph + tone (the server folds the two status
 *  axes into the single tone, worktree side winning; the client consumes it
 *  verbatim and never re-derives). `h` is the HEAD-blob oid a gutter can be
 *  based on -- present ONLY on a file entry the server said can have one,
 *  and never carried by a derived/dir badge. */
export interface StatusBadge {
  g: string;
  t: StatusTone;
  h?: string;
}

export interface StatusJoin {
  /** Absolute path -> badge: file entries and derived dirs. */
  byPath: Record<string, StatusBadge>;
  /** Absolute dir paths (trailing "/") whose WHOLE subtree inherits the
   *  entry's badge. -uall lists new files individually, so the only dir-
   *  shaped entry left is an EMBEDDED repo ("? inner/" -- the status tool never
   *  descends into another repo): from the outside the whole subtree is
   *  untracked, and the tree says so, byte-prefix-exact. */
  untracked: Array<{ dir: string; badge: StatusBadge }>;
}

/** A base oid the server will serve: 40-hex or nothing (junk degrades to
 *  no-gutter, the same defensive stance as tone/glyph). */
const OID40 = /^[0-9a-f]{40}$/;

// Propagation priorities, ported from the reference decoration model:
// conflict over everything, the modified family next, the rest at parity;
// deleted NEVER propagates (a folder is not itself dirty because a child is
// gone).
const TONE_PRIORITY: Record<StatusTone, number> = {
  conflict: 4,
  modified: 2,
  staged: 2,
  added: 1,
  untracked: 1,
  submodule: 1,
  deleted: 0,
};

function isTone(v: unknown): v is StatusTone {
  return typeof v === "string" && v in TONE_PRIORITY;
}

function parentOf(abs: string): string {
  const slash = abs.lastIndexOf("/");
  return slash > 0 ? abs.slice(0, slash) : "/";
}

/** Byte-exact join: repo root + "/" + repo-relative POSIX path (the lossy-
 *  decode / no-ignorecase stance: no normalization beyond this concat). */
function absUnder(root: string, rel: string): string {
  return root === "/" ? `/${rel}` : `${root}/${rel}`;
}

/** Raise `badge` from dir up to (and including) the repo root. A dir badge
 *  never carries `h`: the gutter base belongs to files only. */
function propagateUp(byPath: Record<string, StatusBadge>, root: string, dir: string, badge: StatusBadge): void {
  const under = (p: string): boolean => p === root || p.startsWith(root === "/" ? "/" : `${root}/`);
  const carried: StatusBadge = { g: badge.g, t: badge.t };
  let cur = dir;
  // Length floor bounds the walk even if the entry path escaped the root.
  while (cur.length >= root.length) {
    if (under(cur)) {
      const prev = byPath[cur];
      if (!prev || TONE_PRIORITY[badge.t] > TONE_PRIORITY[prev.t]) byPath[cur] = carried;
    }
    if (cur === root) break;
    cur = parentOf(cur);
  }
}

/** Rebuild the render-side join from one snapshot payload (O(entries x
 *  depth)). Junk degrades to misses, a junk snapshot to "no badges". */
export function buildStatusJoin(payload: unknown): StatusJoin {
  const byPath: Record<string, StatusBadge> = {};
  const untracked: Array<{ dir: string; badge: StatusBadge }> = [];
  const repos = (payload as { repos?: WorkspaceStatusRepoWire[] } | null)?.repos;
  if (!Array.isArray(repos)) return { byPath, untracked };
  // Shallow roots first: where two repos claim one path, the deepest root
  // wins (a nested repo's rows belong to the inner repo).
  const sorted = repos
    .filter((r): r is WorkspaceStatusRepoWire & { root: string } => typeof r?.root === "string")
    .sort((a, b) => a.root.length - b.root.length);
  for (const repo of sorted) {
    const root = repo.root.replace(/\/+$/, "") || "/";
    for (const e of (repo.entries ?? []) as WorkspaceStatusEntryWire[]) {
      if (!e || typeof e.p !== "string" || typeof e.g !== "string" || !isTone(e.t)) continue;
      const badge: StatusBadge = { g: e.g, t: e.t };
      // The gutter base rides file entries only, and only when the
      // server said one can exist (h present, 40-hex). A trailing-slash
      // entry is a directory: the ONLY dir-shaped entry this posture
      // produces is an embedded repo ("? inner/" -- the status tool never descends
      // into another repo, even with -uall); it badges the dir row and
      // propagates up, and claims nothing about the descendants (the
      // embedded repo's own snapshot covers them when tracked).
      const isDir = e.p.endsWith("/");
      const rel = isDir ? e.p.slice(0, -1) : e.p;
      if (!isDir && typeof e.h === "string" && OID40.test(e.h)) badge.h = e.h;
      const abs = absUnder(root, rel);
      byPath[abs] = badge;
      if (isDir && e.t === "untracked") untracked.push({ dir: `${abs}/`, badge });
      if (TONE_PRIORITY[e.t] > 0) propagateUp(byPath, root, abs, badge);
    }
  }
  return { byPath, untracked };
}

/** The one lookup renderers make: exact entry (file or derived dir), else
 *  the deepest inherited-untracked prefix, else null. null is absence of
 *  information, never a claim of "clean". */
export function statusLookup(join: StatusJoin | null | undefined, abs: string): StatusBadge | null {
  if (!join) return null;
  const exact = join.byPath[abs];
  if (exact) return exact;
  let best: StatusBadge | null = null;
  let bestLen = 0;
  for (const u of join.untracked) {
    if (u.dir.length > bestLen && abs.startsWith(u.dir)) {
      best = u.badge;
      bestLen = u.dir.length;
    }
  }
  return best;
}

// ── Join + marks atoms ─────────────────────────────────────────────────────

/** The rebuilt join, replaced per pushed frame (gen is the server's dedupe
 *  token; see the ingest). null = no workspaceStatus frame ever seen: every
 *  badge/tab/gutter render gates to nothing. */
export const statusJoinAtom = reactiveState<StatusJoin | null>(null);
/** Editor gutter marks by absolute path (the engine publishes whole
 *  records). Absence of a key = no marks, never a "clean" claim. */
export const marksAtom = reactiveState<Record<string, (GutterMark | null)[]>>({});
/** Atoms the app's render effect must subscribe to (filesAtoms spread). */
export const statusAtoms = [statusJoinAtom, marksAtom];

// ── Transport bridge (chat.ts owns the socket; this module owns the
//    correlation state) ─────────────────────────────────────────────────────

type StatusSender = (msg: Record<string, unknown>) => boolean;

let sender: StatusSender | null = null;
let blobSeq = 0;
/** requestId -> settle for the in-flight workspaceBlobRequests. */
const pendingBlobs = new Map<number, (data: string | null) => void>();

/** chat.ts wires the live socket's send here once the chat controller
 *  exists; null on socket close (pending blob reads settle as misses --
 *  the gutter clears, the next join/reattach is the retry). Detach is also
 *  where a vanished provider's state goes: the join clears so badges and
 *  marks never outlive the connection that produced them. */
export function attachStatusTransport(next: StatusSender | null): void {
  sender = next;
  if (next === null) {
    for (const settle of pendingBlobs.values()) settle(null);
    pendingBlobs.clear();
    statusJoinAtom(null);
  }
}

function sendBump(): void {
  // Data-arrival gating, client side too: no frame has EVER been seen, so
  // there is no provider to ask -- the off posture sends zero frames. (A
  // provider whose first snapshot has not landed yet is covered by the
  // generation broadcast the moment it does.)
  if (statusJoinAtom() === null || sender === null) return;
  sender({ type: "workspaceStatusRefresh" });
}

/** The bump (window focus / becoming visible / tree reopen / the tree's
 *  Refresh button): one C2S workspaceStatusRefresh. The server runs one
 *  forced pass (rate-limited per repo) and pushes the result back here.
 *  Gated on the transport AND on ever having seen a frame -- the off
 *  posture sends nothing, ever. */
export function bumpStatusRefresh(): void {
  sendBump();
}

/** The S2C workspaceStatus frame (chat.ts dispatch): rebuild the join. The
 *  join is content-derived, so the refresh reply racing the generation
 *  broadcast (same content twice) is idempotent -- no client-side gen state
 *  to keep. */
export function ingestWorkspaceStatus(payload: unknown): void {
  const gen = (payload as { gen?: unknown } | null)?.gen;
  if (typeof gen !== "number" || !Number.isFinite(gen)) return; // junk frame: no badges, no crash
  statusJoinAtom(buildStatusJoin(payload));
}

/** The S2C workspaceBlobResponse (chat.ts dispatch): settle the correlated
 *  request. Success carries base64 `data`; refusals carry `error`. An
 *  unknown/stale requestId is dropped (the fetchImage doctrine). */
export function resolveWorkspaceBlob(data: unknown): void {
  const d = data as { requestId?: unknown; data?: unknown; error?: unknown };
  if (typeof d?.requestId !== "number") return;
  const settle = pendingBlobs.get(d.requestId);
  if (!settle) return;
  pendingBlobs.delete(d.requestId);
  settle(typeof d.data === "string" && d.error === undefined ? d.data : null);
}

/** oid -> shared in-flight promise (the dedupe: N paths with the same base
 *  oid cost one round trip). */
const inFlightBlobs = new Map<string, Promise<string | null>>();

/** One base blob: requestId-correlated over the socket, base64-decoded to
 *  text (the same lossy stance the server-side decode carries). Resolves
 *  null for every honest miss (no transport, refusal, dead socket).
 *  Exported for tests (the DI choke-point idiom of the retired poller). */
export function requestBaseBlob(oid: string): Promise<string | null> {
  const live = inFlightBlobs.get(oid);
  if (live) return live;
  const pending = requestOnce(oid);
  inFlightBlobs.set(oid, pending);
  void pending.finally(() => {
    if (inFlightBlobs.get(oid) === pending) inFlightBlobs.delete(oid);
  });
  return pending;
}

function requestOnce(oid: string): Promise<string | null> {
  const send = sender;
  if (!send) return Promise.resolve(null);
  const requestId = ++blobSeq;
  return new Promise<string | null>((resolve) => {
    pendingBlobs.set(requestId, (data) => {
      if (data === null) return resolve(null);
      try {
        const bin = atob(data);
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        resolve(new TextDecoder().decode(bytes));
      } catch {
        resolve(null); // junk base64 reads as a miss, never a crash
      }
    });
    if (!send({ type: "workspaceBlobRequest", requestId, oid })) {
      pendingBlobs.delete(requestId);
      resolve(null); // send() reports the socket cannot take it
    }
  });
}

// ── Gutter marks: buffer-vs-base engine ────────────────────────────────────
//
// The editor gutter's data path: the buffer text diffed against the entry's
// HEAD blob (a base identified by immutable oid, read once per oid),
// recomputed client-side so unsaved edits are marks by construction and the
// wire sees zero traffic per keystroke.
//
// Arm rule: marks exist only for an entry whose tone is
// {modified, staged} AND that carries `h`. The worktree-wins tone fold
// lives server-side, so an edited path arrives tone `modified` and arms;
// `untracked`/`deleted`/conflict tones or a missing h (empty repo,
// conflicts, symlinks) never do. Cadence (constants, not knobs):
// typing recomputes on a trailing 250 ms debounce, identity-gated so a
// scroll repaint -- same lines array, zero content change -- never resets
// the timer; a snapshot arrival re-evaluates immediately. Over
// 20 000 lines the marks stay honestly absent (no diff, no read). A blob
// refusal clears that file's marks and negative-caches the oid: one attempt,
// ever -- never a retry spin.

/** Trailing debounce from the last buffer change to the recompute. */
export const GUTTER_DEBOUNCE_MS = 250;
/** Honest absence past this line count (constant, not a knob). */
export const GUTTER_MAX_LINES = 20000;
/** Base blobs are immutable-content entries; 64 is generous for open
 *  dirty files (immutable keys make eviction always safe). */
export const BASE_BLOB_CACHE_MAX = 64;

export interface GutterEngineDeps {
  /** The requestId-correlated blob bridge (module wiring passes
   *  requestBaseBlob; tests inject a counting stub). */
  requestBlob: (oid: string) => Promise<string | null>;
  join: () => StatusJoin | null;
  /** The line diff, injectable so a test counts calls (the real engine is
   *  diffLineStatuses; DI per the runGit choke-point idiom). */
  diff: (baseText: string, bufferText: string) => (GutterMark | null)[];
  setTimeoutFn: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn: (handle: unknown) => void;
  onMarks: (marks: Record<string, (GutterMark | null)[]>) => void;
}

export interface GutterEngine {
  /** Every editor render: identity-gated buffer note + debounce re-arm.
   *  endsNL rides because a line is its text WITH the terminator: "b" and
   *  "b\n" are different lines, so serialization must be exact. */
  noteBufferText(path: string, lines: readonly string[], endsNL: boolean): void;
  /** Snapshot arrival: every spoken-for file rearms (recompute, refetch,
   *  or clear). */
  reevaluate(): void;
}

export function createGutterEngine(deps: GutterEngineDeps): GutterEngine {
  const buffers = new Map<string, { lines: readonly string[]; endsNL: boolean }>();
  const timers = new Map<string, unknown>();
  /** What the live marks were computed FROM: makes recompute idempotent
   *  so a no-change push is zero work for open editors. */
  const computed = new Map<string, { oid: string; lines: readonly string[] }>();
  const marks = new Map<string, (GutterMark | null)[]>();
  // Map insertion order IS recency (a hit re-inserts): the LRU for free.
  // Correctness never rides it: oid keys are immutable, so a stale base is
  // structurally impossible -- eviction only bounds memory.
  const baseCache = new Map<string, string>();
  // Refused oids: the spin brake.
  const failed = new Set<string>();

  const publish = (): void => deps.onMarks(Object.fromEntries(marks));

  /** The arm rule: null = no gutter for this path right now. */
  const armedOid = (path: string): string | null => {
    const badge = statusLookup(deps.join(), path);
    if (badge === null || (badge.t !== "modified" && badge.t !== "staged")) return null;
    return badge.h ?? null;
  };

  async function baseFor(oid: string): Promise<string | null> {
    const hit = baseCache.get(oid);
    if (hit !== undefined) {
      baseCache.delete(oid);
      baseCache.set(oid, hit);
      return hit;
    }
    if (failed.has(oid)) return null;
    const text = await deps.requestBlob(oid);
    if (text === null) {
      failed.add(oid);
      return null;
    }
    baseCache.set(oid, text);
    if (baseCache.size > BASE_BLOB_CACHE_MAX) {
      const oldest = baseCache.keys().next().value;
      if (oldest !== undefined) baseCache.delete(oldest);
    }
    return text;
  }

  async function compute(path: string): Promise<void> {
    const buf = buffers.get(path);
    const oid = buf === undefined ? null : armedOid(path);
    if (buf === undefined || oid === null || buf.lines.length > GUTTER_MAX_LINES) {
      // Entry gone (clean/absent), tone unarmed, conflict, oversize: marks
      // clear -- presence always follows the CURRENT join entry.
      if (marks.delete(path)) publish();
      return;
    }
    const done = computed.get(path);
    if (done !== undefined && done.oid === oid && done.lines === buf.lines && marks.has(path)) return;
    const base = await baseFor(oid);
    if (base === null) {
      if (marks.delete(path)) publish();
      return;
    }
    // Text typed mid-read: that note owns the next pass (its timer re-armed).
    if (buffers.get(path) !== buf) return;
    marks.set(path, deps.diff(base, buf.lines.join("\n") + (buf.endsNL ? "\n" : "")));
    computed.set(path, { oid, lines: buf.lines });
    publish();
  }

  return {
    noteBufferText(path, lines, endsNL) {
      const prev = buffers.get(path);
      if (prev !== undefined && prev.lines === lines) return; // a scroll repaint is not an edit
      buffers.set(path, { lines, endsNL });
      const timer = timers.get(path);
      if (timer !== undefined) deps.clearTimeoutFn(timer);
      timers.set(path, deps.setTimeoutFn(() => {
        timers.delete(path);
        void compute(path);
      }, GUTTER_DEBOUNCE_MS));
    },
    reevaluate() {
      for (const path of new Set([...buffers.keys(), ...marks.keys()])) {
        const timer = timers.get(path);
        if (timer !== undefined) {
          deps.clearTimeoutFn(timer);
          timers.delete(path);
        }
        void compute(path);
      }
    },
  };
}

// ── Module wiring (the live singletons) ────────────────────────────────────

const gutters = createGutterEngine({
  requestBlob: requestBaseBlob,
  join: () => statusJoinAtom(),
  diff: diffLineStatuses,
  setTimeoutFn: (cb, ms) => setTimeout(cb, ms),
  clearTimeoutFn: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  onMarks: (marks) => marksAtom(marks),
});

/** The editor's per-render poke: identity-gated, so scroll repaints cost
 *  one Map probe and a snapshot change reaches the diff through the join
 *  effect below, not through re-notes. */
export function noteBufferText(path: string, lines: readonly string[], endsNL: boolean): void {
  gutters.noteBufferText(path, lines, endsNL);
}

/** The marks record for one open path (the editor reads this per render and
 *  indexes marks[n] per row). null = no marks, never a clean-claim. */
export function marksFor(path: string): (GutterMark | null)[] | null {
  return marksAtom()[path] ?? null;
}

// Snapshot arrivals re-evaluate every open path: entry gone or turned
// unarmed clears its marks, a new `h` re-reads and recomputes.
statusJoinAtom.effect(() => gutters.reevaluate());

// The resume bumps: focus always means visible; visibilitychange covers the
// un-minimize that never lands focus. Hiding needs nothing (the server
// keeps its own cadence; there is nothing here to pause).
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("focus", sendBump);
  document.addEventListener("visibilitychange", () => {
    if (!(typeof document !== "undefined" && document.hidden === true)) sendBump();
  });
}
