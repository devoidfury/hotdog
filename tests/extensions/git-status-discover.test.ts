// Repo-discovery matrix for the git-status extension, run against REAL git in
// temp dirs (git is faked by being real; the suite skips when the binary is
// absent). Pins the discovery posture: walk-up from each start dir (a `.git`
// DIRECTORY or the linked-worktree `gitdir:` FILE), the BOUNDED DESCENT where
// walk-up finds nothing (depth <= 2, per-dir entry cap, candidate cap, never
// into a repo, skipping hidden dirs and node_modules), dedupe, bare/corrupt
// candidates dropped, and the longest-prefix path->repo join.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESCENT_DIR_ENTRY_CAP,
  DESCENT_MAX_CANDIDATES,
  discoverRepos,
  owningRepo,
  walkUpToGitRoot,
} from "@experimental/git-status/discover.ts";
import { runGit, decodeText, type GitResult, type RunGit } from "@experimental/git-status/git.ts";
import { logger } from "@utils/logger.ts";

const suite = Bun.which("git") !== null ? describe : describe.skip;

const tmpRoots: string[] = [];
afterAll(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
});

function tmpTagged(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `gs-disc-${tag}-`));
  tmpRoots.push(dir);
  return dir;
}

/** Real git; fails loudly (the suite-level gate already ran). */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGit(["-C", cwd, ...args]);
  if (!r || r.code !== 0) {
    throw new Error(`git ${args.join(" ")} in ${cwd}: exit ${r?.code} ${r ? decodeText(r.stderr) : "unrunnable"}`);
  }
  return decodeText(r.stdout).trim();
}

/** A small committed repo at `dir` on branch main. */
async function makeRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "seed");
}

suite("discoverRepos (real-git temp fixtures)", () => {
  test("root inside a repo: the walk-up lands on the repo root", async () => {
    const repo = join(tmpTagged("in"), "proj");
    await makeRepo(repo);
    expect(await discoverRepos([repo], runGit)).toEqual([repo]);
  });

  test("start dir below the repo root walks up to it", async () => {
    const base = tmpTagged("above");
    const repo = join(base, "proj");
    const deep = join(repo, "src", "deep");
    mkdirSync(deep, { recursive: true });
    await makeRepo(repo);
    expect(await discoverRepos([deep], runGit)).toEqual([repo]);
    expect(walkUpToGitRoot(deep)).toBe(repo);
  });

  test("two roots with nested repos: both discovered, deduped, sorted", async () => {
    const base = tmpTagged("nested");
    const outer = join(base, "a");
    const inner = join(base, "a", "b");
    await makeRepo(outer);
    await makeRepo(inner);
    // Same repo reached twice is one entry.
    expect(await discoverRepos([outer, inner, join(inner, "..")], runGit)).toEqual([outer, inner].sort());
  });

  test("longest-prefix join binds inner paths to the inner repo", async () => {
    const base = tmpTagged("join");
    const outer = join(base, "a");
    const inner = join(base, "a", "b");
    await makeRepo(outer);
    await makeRepo(inner);
    const roots = await discoverRepos([outer, inner], runGit);
    expect(owningRepo(roots, join(inner, "f.ts"))).toBe(inner);
    expect(owningRepo(roots, join(outer, "x.ts"))).toBe(outer);
    expect(owningRepo(roots, outer)).toBe(outer); // the root itself is owned
    expect(owningRepo(roots, join(base, "outside.ts"))).toBeNull();
    // A byte-prefix sibling ("a2") must NOT join to root "a".
    expect(owningRepo([outer], outer + "2/f.ts")).toBeNull();
    // Trailing-separator roots still prefix-match; the given string is returned
    // verbatim (wire roots come from discovery, which normalizes).
    expect(owningRepo([outer + "/"], join(outer, "x.ts"))).toBe(outer + "/");
  });

  test("linked worktree: the .git FILE (gitdir:) is followed by git itself", async () => {
    const base = tmpTagged("worktree");
    const repo = join(base, "main-repo");
    const wt = join(base, "feature");
    await makeRepo(repo);
    await git(repo, "worktree", "add", "-b", "feature", wt, "main");
    // The fixture IS the linked-worktree shape: .git is a file, not a dir.
    const dotGit = readFileSync(join(wt, ".git"), "utf8");
    expect(dotGit.startsWith("gitdir:")).toBe(true);
    expect(await discoverRepos([wt], runGit)).toEqual([wt]);
    // Each worktree is its own repo entry alongside the main checkout.
    const both = await discoverRepos([repo, wt], runGit);
    expect(both).toEqual([repo, wt].sort());
  });

  test("bare repo is dropped: no work tree, no entries, no crash", async () => {
    const base = tmpTagged("bare");
    const bare = join(base, "nude.git");
    mkdirSync(bare, { recursive: true });
    await git(bare, "init", "--bare");
    expect(await discoverRepos([bare], runGit)).toEqual([]);
    // A start dir INSIDE the bare repo finds no .git entry either.
    expect(await discoverRepos([join(bare, "refs")], runGit)).toEqual([]);
  });

  test("a .git file with a dead gitdir fails the rev-parse verify and drops", async () => {
    const base = tmpTagged("deadgitdir");
    const fake = join(base, "checkout");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, ".git"), "gitdir: /nonexistent/.git\n");
    expect(await discoverRepos([fake], runGit)).toEqual([]);
  });

  test("not a repo => no candidates", async () => {
    const base = tmpTagged("plain");
    expect(await discoverRepos([base], runGit)).toEqual([]);
    expect(walkUpToGitRoot(base)).toBeNull();
  });

  test("a repo path carrying a .git segment is rejected (belt-and-suspenders)", async () => {
    const base = tmpTagged("gitsegment");
    const repo = join(base, "host.git", "proj"); // a "...git" SEGMENT NAME is fine
    await makeRepo(repo);
    expect(await discoverRepos([repo], runGit)).toEqual([repo]);
    const trapped = join(base, ".git", "proj");
    await makeRepo(trapped);
    expect(await discoverRepos([trapped], runGit)).toEqual([]);
  });
});

// ── The bounded descent (the live daemon shape: broad roots, nested repos) ──

/** Fake git that says yes to every candidate: descent is pure fs until the
 *  rev-parse verify, so topology tests own the dirs and skip the spawns. */
const yesGit: RunGit = async () => ({
  code: 0,
  stdout: new TextEncoder().encode("true\n"),
  stderr: new Uint8Array(),
} satisfies GitResult);

function captureDebug(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = logger.debug;
  logger.debug = (m: string) => {
    lines.push(m);
  };
  return { lines, restore: () => (logger.debug = orig) };
}

suite("discoverRepos bounded descent (topology fixtures)", () => {
  test("repos nested at depth 1 AND depth 2 under a non-repo root are found; depth 3 is not", async () => {
    const base = tmpTagged("descend");
    const d1 = join(base, "one");
    const d2 = join(base, "group", "two");
    const d3 = join(base, "group", "deeper", "three");
    for (const dir of [d1, d2, d3]) mkdirSync(join(dir, ".git"), { recursive: true });
    const found = await discoverRepos([base], yesGit);
    expect(found).toEqual([d1, d2].sort());
    expect(found).not.toContain(d3);
  });

  test("descent runs only where walk-up found nothing: a repo start never scans its siblings", async () => {
    const base = tmpTagged("descend-walkup-first");
    const repo = join(base, "repo");
    const sibling = join(base, "other");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(sibling, ".git"), { recursive: true });
    // Start INSIDE the repo: walk-up lands on repo; no descent, so the
    // sibling (outside the found repo) is never scanned.
    expect(await discoverRepos([join(repo, "src")], yesGit)).toEqual([repo]);
    // Start AT the non-repo base: descent finds both.
    expect(await discoverRepos([base], yesGit)).toEqual([repo, sibling].sort());
  });

  test("never descends INTO a directory that has .git (nested-repo-in-repo is a documented miss)", async () => {
    const base = tmpTagged("descend-stops-at-repo");
    const outer = join(base, "outer");
    const inner = join(outer, "inner");
    mkdirSync(join(outer, ".git"), { recursive: true });
    mkdirSync(join(inner, ".git"), { recursive: true });
    // inner sits at depth 2 and WOULD be a candidate -- but outer has .git,
    // so its subtree is never listed (outer's own status covers it).
    expect(await discoverRepos([base], yesGit)).toEqual([outer]);
  });

  test("skip rules: hidden directories and node_modules never descend", async () => {
    const base = tmpTagged("descend-skips");
    const hidden = join(base, ".cache", "proj");
    const modules = join(base, "node_modules", "pkg");
    const normal = join(base, "work", "proj");
    for (const dir of [hidden, modules, normal]) mkdirSync(join(dir, ".git"), { recursive: true });
    expect(await discoverRepos([base], yesGit)).toEqual([normal]);
  });

  test("candidate cap: the first DESCENT_MAX_CANDIDATES (traversal order) land, the rest refuse quietly -- with a debug log", async () => {
    const base = tmpTagged("descend-candidate-cap");
    const names = Array.from({ length: DESCENT_MAX_CANDIDATES + 2 }, (_, i) => `repo${String(i).padStart(2, "0")}`);
    for (const n of names) mkdirSync(join(base, n, ".git"), { recursive: true });
    const dbg = captureDebug();
    try {
      const found = await discoverRepos([base], yesGit);
      expect(found.length).toBe(DESCENT_MAX_CANDIDATES);
      expect(found).toContain(join(base, "repo00"));
      expect(found).not.toContain(join(base, names[DESCENT_MAX_CANDIDATES]!));
      expect(dbg.lines.some((l) => l.includes("candidate cap"))).toBe(true);
    } finally {
      dbg.restore();
    }
  });

  test("per-directory entry cap: only the sorted first DESCENT_DIR_ENTRY_CAP names scan -- with a debug log", async () => {
    const base = tmpTagged("descend-entry-cap");
    // Filler dirs sort ahead of the repo candidate: with the cap at N, the
    // (N+2)th name in sort order never gets its .git checked.
    for (let i = 0; i < DESCENT_DIR_ENTRY_CAP - 1; i++) {
      mkdirSync(join(base, `a${String(i).padStart(4, "0")}`), { recursive: true });
    }
    const late = join(base, "zz-repo");
    mkdirSync(join(late, ".git"), { recursive: true });
    const dbg = captureDebug();
    try {
      // N-1 fillers + the repo = N names: exactly at the cap, still found.
      expect(await discoverRepos([base], yesGit)).toEqual([late]);
      mkdirSync(join(base, `a${String(DESCENT_DIR_ENTRY_CAP - 1).padStart(4, "0")}`), { recursive: true });
      // Now N+1 names: zz-repo falls outside the scanned prefix.
      expect(await discoverRepos([base], yesGit)).toEqual([]);
      expect(
        dbg.lines.some((l) => l.includes("entries") && l.includes(String(DESCENT_DIR_ENTRY_CAP))),
      ).toBe(true);
    } finally {
      dbg.restore();
    }
  });

  test("the live-daemon shape: a repo two levels under a broad non-repo root, real git end to end", async () => {
    const base = tmpTagged("descend-real");
    const repo = join(base, "projects", "app");
    await makeRepo(repo);
    // Unrelated noise the descent must skip past, and a depth-3 repo it
    // must not reach.
    mkdirSync(join(base, "scratch", "notes"), { recursive: true });
    mkdirSync(join(base, "projects", "app-old", "deep", ".git"), { recursive: true });
    expect(await discoverRepos([base], runGit)).toEqual([repo]);
  });
});
