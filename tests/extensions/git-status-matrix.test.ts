// Behavior-matrix edges, run against REAL git in temp repos (git is faked by
// being real; the suite skips when the binary is absent). Topology and
// staging-state shapes the synthetic suites cannot prove: the empty repo
// (`git init`, zero commits), detached HEAD, a linked worktree
// (`git worktree add`), staged-only combinations, the rename shapes under
// --no-renames (unstaged and staged are both delete + add, never an R),
// intent-to-add, sparse-checkout omission (skip-worktree), per-file untracked
// listing under --untracked-files=all, and the two documented lossy joins (a
// symlinked root, a case-differing path).
//
// The real runner and the real lstat oracle are the production posture: every
// claim here is the shipped path end to end (discover -> status -> snapshot
// -> issued-oid blob reads).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { discoverRepos, owningRepo } from "@extensions/git-status/discover.ts";
import { StatusEngine } from "@extensions/git-status/snapshot.ts";
import type { WorkspaceStatusRepoWire, WorkspaceStatusEntryWire } from "@extensions/websocket/protocol.ts";
import { decodeText, runGit } from "@extensions/git-status/git.ts";

const suite = Bun.which("git") !== null ? describe : describe.skip;

const tmpRoots: string[] = [];
afterAll(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
});

function tmpTagged(tag: string): string {
  // realpath the fresh dir: macOS TMP_PARENT (/tmp) is a symlink to
  // /private/tmp and git canonicalizes --show-toplevel, so byte-exact joins
  // against fixture paths need canonical inputs (identity on Linux).
  const dir = realpathSync(mkdtempSync(join(TMP_PARENT, `gs-matrix-${tag}-`)));
  tmpRoots.push(dir);
  return dir;
}

/** Real git through the production runner; fails loudly on a non-zero exit
 *  (the suite-level gate already ran). */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGit(["-C", cwd, ...args]);
  if (!r || r.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} in ${cwd}: exit ${r?.code} ${r ? decodeText(r.stderr).trim() : "unrunnable"}`,
    );
  }
  return decodeText(r.stdout).trim();
}

const AUTHOR = ["-c", "user.email=t@t", "-c", "user.name=t"];

async function makeRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
}

/** A repo with one commit touching the given files. */
async function seedRepo(dir: string, files: Record<string, string>): Promise<void> {
  await makeRepo(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  await git(dir, ...AUTHOR, "add", "-A");
  await git(dir, ...AUTHOR, "commit", "-qm", "seed");
}

function repoOf(eng: StatusEngine, root: string): WorkspaceStatusRepoWire {
  const found = eng.snapshot()!.repos.find((r) => r.root === root);
  expect(found, `repo ${root} missing from ${JSON.stringify(eng.snapshot()!.repos.map((r) => r.root))}`).toBeDefined();
  return found!;
}

function entryOf(repo: WorkspaceStatusRepoWire, p: string): WorkspaceStatusEntryWire | undefined {
  return repo.entries.find((e) => e.p === p);
}

suite("git-status matrix (real-git temp fixtures)", () => {
  test("empty repo: everything untracked, no gutter base anywhere", async () => {
    const root = join(tmpTagged("empty"), "repo");
    await makeRepo(root);
    writeFileSync(join(root, "first.ts"), "export const a = 1;\n");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const repo = repoOf(eng, root);
    expect(repo.stale).toBe(false);
    // The untracked file badges; there is no HEAD to base a gutter on.
    expect(entryOf(repo, "first.ts")).toEqual({ p: "first.ts", g: "U", t: "untracked" });
    // Nothing was issued, so a blob read (even the all-zeros oid git prints
    // for a file absent from HEAD) is refused.
    expect(await eng.readBlob("0".repeat(40))).toBeNull();
    eng.dispose();
  });

  test("detached HEAD: status, badges and the blob read all behave through the gitdir indirection", async () => {
    const root = join(tmpTagged("detached"), "repo");
    await seedRepo(root, { "f.ts": "one\ntwo\nthree\n" });
    await git(root, "checkout", "--detach");
    writeFileSync(join(root, "f.ts"), "one\nTWO\nthree\n");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const repo = repoOf(eng, root);
    const entry = entryOf(repo, "f.ts")!;
    expect(entry.g).toBe("M");
    expect(entry.t).toBe("modified");
    // The gutter base is the HEAD blob of the detached commit: issued, and
    // readable through the work tree's own `gitdir:` indirection.
    expect(entry.h).toBe(await git(root, "rev-parse", "HEAD:f.ts"));
    expect(decodeText((await eng.readBlob(entry.h!))!)).toBe("one\ntwo\nthree\n");
    eng.dispose();
  });

  test("staged-only change: M + staged keeps its HEAD base; the commit clears the entry", async () => {
    const root = join(tmpTagged("staged"), "repo");
    await seedRepo(root, { "f.ts": "one\ntwo\n" });
    writeFileSync(join(root, "f.ts"), "one\nTWO\n");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    expect(entryOf(repoOf(eng, root), "f.ts")!.t).toBe("modified");

    // `git add` moves the tone to staged but must NOT blank the gutter: the
    // base is HEAD, and HEAD did not move.
    await git(root, ...AUTHOR, "add", "f.ts");
    await eng.rescan([root]);
    const headBase = await git(root, "rev-parse", "HEAD:f.ts");
    const staged = entryOf(repoOf(eng, root), "f.ts")!;
    expect(staged).toEqual({ p: "f.ts", g: "M", t: "staged", h: headBase });

    // The commit moves HEAD and the file is clean: the entry is gone, which is
    // what clears marks client-side.
    await git(root, ...AUTHOR, "commit", "-qm", "staged");
    await eng.rescan([root]);
    expect(entryOf(repoOf(eng, root), "f.ts")).toBeUndefined();
    // The retired oid is no longer in the current set, but the previous
    // generation still serves it (in-flight reads survive one swap).
    expect(await eng.readBlob(staged.h!)).not.toBeNull();
    eng.dispose();
  });

  test("renames under --no-renames: unstaged AND staged are both delete + add, never an R", async () => {
    const root = join(tmpTagged("mv"), "repo");
    await seedRepo(root, { "old.ts": "content\n" });
    renameSync(join(root, "old.ts"), join(root, "new.ts"));

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const repo = repoOf(eng, root);
    // Unstaged: delete on the old path, untracked on the new one. Neither
    // carries a gutter base: the old path is gone from the work tree (the
    // snapshot build prunes its HEAD oid -- a base with nothing to diff),
    // and the new one was never in HEAD.
    expect(entryOf(repo, "old.ts")).toEqual({ p: "old.ts", g: "D", t: "deleted" });
    expect(entryOf(repo, "new.ts")).toEqual({ p: "new.ts", g: "U", t: "untracked" });

    // Staging does NOT produce a rename record (--no-renames is the spawn):
    // the pair becomes exactly D of the old path plus A of the new. This is
    // the absorbed vocabulary: no R glyph, no renamed tone, ever.
    await git(root, ...AUTHOR, "add", "-A");
    await eng.rescan([root]);
    const stagedMove = repoOf(eng, root);
    expect(entryOf(stagedMove, "old.ts")!.t).toBe("deleted");
    expect(entryOf(stagedMove, "old.ts")!.g).toBe("D");
    expect(entryOf(stagedMove, "new.ts")).toEqual({ p: "new.ts", g: "A", t: "added" });
    for (const e of stagedMove.entries) {
      expect(e.g).not.toBe("R");
      expect(e.t).not.toBe("renamed");
    }
    // And after the commit both paths are simply gone from the snapshot.
    await git(root, ...AUTHOR, "commit", "-qm", "moved");
    await eng.rescan([root]);
    expect(repoOf(eng, root).entries).toEqual([]);
    eng.dispose();
  });

  test("--untracked-files=all: every new file is its own entry; a fresh directory never is", async () => {
    const root = join(tmpTagged("uall"), "repo");
    await seedRepo(root, { "keep.ts": "keep\n" });
    mkdirSync(join(root, "freshdir", "deeper"), { recursive: true });
    writeFileSync(join(root, "freshdir", "a.ts"), "a\n");
    writeFileSync(join(root, "freshdir", "deeper", "b.ts"), "b\n");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const repo = repoOf(eng, root);
    expect(entryOf(repo, "freshdir/a.ts")).toEqual({ p: "freshdir/a.ts", g: "U", t: "untracked" });
    expect(entryOf(repo, "freshdir/deeper/b.ts")).toEqual({
      p: "freshdir/deeper/b.ts",
      g: "U",
      t: "untracked",
    });
    // No "freshdir/" entry: directory badges are the client's derivation.
    expect(entryOf(repo, "freshdir/")).toBeUndefined();
    expect(entryOf(repo, "freshdir")).toBeUndefined();
    eng.dispose();
  });

  test("linked worktree: each checkout is its own repo entry with its own status", async () => {
    const base = tmpTagged("worktree");
    const main = join(base, "main-repo");
    const feature = join(base, "feature");
    await seedRepo(main, { "a.ts": "shared\n" });
    await git(main, "worktree", "add", "-b", "feature", feature, "main");
    writeFileSync(join(feature, "a.ts"), "shared\nfeature work\n");

    // Discovery sees the worktree (a `gitdir:` FILE) as its own candidate.
    const roots = await discoverRepos([main, feature], runGit);
    expect(roots).toEqual([main, feature].sort());
    expect(await git(feature, "rev-parse", "--git-dir")).toContain(".git/worktrees/");

    const eng = new StatusEngine({ runGit });
    await eng.rescan(roots);
    const mainRepo = repoOf(eng, main);
    const featureRepo = repoOf(eng, feature);
    expect(entryOf(mainRepo, "a.ts")).toBeUndefined();
    expect(entryOf(featureRepo, "a.ts")!.t).toBe("modified");

    // A commit in the worktree cleans ITS entry only; the two repos'
    // snapshots stay independent, and the worktree's blob read resolves
    // through the common object store.
    const oldBase = entryOf(featureRepo, "a.ts")!.h!;
    await git(feature, ...AUTHOR, "commit", "-aqm", "feature work");
    await eng.rescan(roots);
    expect(entryOf(repoOf(eng, feature), "a.ts")).toBeUndefined();
    expect(entryOf(repoOf(eng, main), "a.ts")).toBeUndefined();
    // Allowlist honesty across the swap: the base that was issued while the
    // worktree file was dirty still serves one generation, and the committed
    // content (a clean file's blob) was never issued at all.
    expect(decodeText((await eng.readBlob(oldBase))!)).toBe("shared\n");
    const committed = await git(feature, "rev-parse", "HEAD:a.ts");
    expect(await eng.readBlob(committed)).toBeNull();
    eng.dispose();
  });

  test("git add -N (intent-to-add): the A badge rides, the zero HEAD oid means no gutter", async () => {
    const root = join(tmpTagged("intent"), "repo");
    await seedRepo(root, { "keep.ts": "keep\n" });
    writeFileSync(join(root, "fresh.ts"), "intent to add\n");
    await git(root, ...AUTHOR, "add", "-N", "fresh.ts");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const entry = entryOf(repoOf(eng, root), "fresh.ts")!;
    expect(entry.g).toBe("A");
    expect(entry.t).toBe("added");
    expect("h" in entry).toBe(false); // <hH> is all-zeros: absent from HEAD
    expect(await eng.readBlob("0".repeat(40))).toBeNull();
    eng.dispose();
  });

  test("skip-worktree (sparse checkout): the omitted file earns no badge and no gutter", async () => {
    const root = join(tmpTagged("sparse"), "repo");
    await seedRepo(root, { "sparse.ts": "original\n", "loud.ts": "noise\n" });
    await git(root, "update-index", "--skip-worktree", "sparse.ts");
    writeFileSync(join(root, "sparse.ts"), "edited under sparse checkout\n");
    writeFileSync(join(root, "loud.ts"), "NOISE\n");

    const eng = new StatusEngine({ runGit });
    await eng.rescan([root]);
    const repo = repoOf(eng, root);
    // git itself omits the skip-worktree path, so the snapshot simply has no
    // entry: no badge, no gutter, no error -- materializing it later gets its
    // base from the next snapshot.
    expect(entryOf(repo, "sparse.ts")).toBeUndefined();
    expect(entryOf(repo, "loud.ts")!.t).toBe("modified");
    eng.dispose();
  });

  test("a symlinked root joins to nothing (documented lossy family, never a wrong mark)", async () => {
    const base = tmpTagged("symroot");
    const real = join(base, "real");
    const link = join(base, "link");
    await seedRepo(real, { "f.ts": "one\n" });
    writeFileSync(join(real, "f.ts"), "TWO\n");
    symlinkSync(real, link);

    // Discovery walks through the symlink and keeps the path it was given,
    // while git reports the REAL toplevel. A webui that lists realpath'd
    // paths (resolveSafe realpaths) therefore finds no badge under the
    // symlinked root -- absence, never a wrong mark.
    const roots = await discoverRepos([link], runGit);
    expect(roots).toEqual([link]);
    expect(await git(link, "rev-parse", "--show-toplevel")).toBe(real);
    expect(owningRepo(roots, join(real, "f.ts"))).toBeNull();
    expect(owningRepo(roots, join(link, "f.ts"))).toBe(link);
  });

  test("byte-exact join: a case-differing path is a miss, never a fold", async () => {
    // core.ignorecase is a documented v1 miss (the same family as the
    // symlinked root above): the join is byte-exact, so a case-mismatched
    // path flickers a badge off rather than marking the wrong file.
    const roots = ["/w/repo"];
    expect(owningRepo(roots, "/w/repo/f.ts")).toBe("/w/repo");
    expect(owningRepo(roots, "/w/REPO/f.ts")).toBeNull();
    expect(owningRepo(["/w/REPO"], "/w/repo/f.ts")).toBeNull();
  });
});
