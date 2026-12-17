// File-attachment completion on the shared search seam: fuzzy @ matches, the
// relevance order inside a typed query, the two emit postures, the ignore layer
// (+ lift-by-query), the respectIgnores opt-out, and the provider cap. Ignores
// filter suggestions only: an EXPLICIT @reference in submitted text still
// attaches an ignored path through the input hook.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { completion, matcher } from "@extensions/file-attachment/completions.ts";
import { create } from "@extensions/file-attachment/index.ts";
import { HOOKS } from "@core/hooks.ts";
import { createCompletionService, registerSlashCommandNameCompletion } from "@core/completion.ts";
import { TMP_PARENT } from "../mocks/io.ts";

let tmpDir: string;
let originalCwd: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "fatt-completion-"));
  originalCwd = process.cwd();
  process.chdir(tmpDir);

  fs.writeFileSync(path.join(tmpDir, "test.txt"), "content");
  fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "src", "main.ts"), "code");
  fs.mkdirSync(path.join(tmpDir, "src", "core"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "src", "core", "agent.ts"), "agent code");
  // Default-ignored noise with a file only the noise dir holds.
  fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg", "deep.js"), "dep");
  // Denied (security): even respectIgnores=false never surfaces these.
  fs.mkdirSync(path.join(tmpDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, ".ssh", "id_completion"), "SENTINEL-SSH\n");
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ctx(line: string, opts: { respectIgnores?: boolean } = {}) {
  const agent = { config: { workspaceRoots: [tmpDir] } };
  return { line, cursorPos: line.length, agent, ...(opts.respectIgnores !== undefined ? { respectIgnores: opts.respectIgnores } : {}) } as any;
}

const values = (r: Array<{ value: string }>): string[] => r.map((o) => o.value);

describe("file-attachment fuzzy completion", () => {
  it("ordered fuzzy segments match like the palette: @core/age finds src/core/agent.ts", async () => {
    const r = values(await completion(ctx("Read @core/age")));
    expect(r).toContain("@src/core/agent.ts");
    expect(r).not.toContain("@src/main.ts");
  });

  it("ancestor directories ride for narrowing, deduped, ending in /", async () => {
    const r = values(await completion(ctx("Read @a")));
    expect(r).toContain("@src/"); // ancestor of every src file
    expect(r).toContain("@src/core/"); // ancestor of the match itself
    expect(r.filter((v) => v === "@src/")).toHaveLength(1); // deduped across matches
    expect(r.filter((v) => v === "@src/core/")).toHaveLength(1);
    expect(r).toContain("@src/core/agent.ts");
  });

  it("files lead, the narrowing dir for the same match rides behind them", async () => {
    const r = values(await completion(ctx("Read @ts")));
    const dirIdx = r.findIndex((v) => v === "@src/core/");
    const fileIdx = r.findIndex((v) => v === "@src/core/agent.ts");
    expect(dirIdx).toBeGreaterThanOrEqual(0);
    expect(fileIdx).toBeGreaterThanOrEqual(0);
    expect(fileIdx).toBeLessThan(dirIdx);
  });

  it("an empty @ browses: the dirs lead, the files follow", async () => {
    const r = values(await completion(ctx("Read @")));
    const firstDir = r.findIndex((v) => v.endsWith("/"));
    const firstFile = r.findIndex((v) => !v.endsWith("/"));
    expect(firstDir).toBeGreaterThanOrEqual(0);
    expect(firstFile).toBeGreaterThanOrEqual(0);
    expect(firstDir).toBeLessThan(firstFile);
  });

  it("every empty-posture spelling browses, not just the bare @", async () => {
    for (const w of ["Read @", "Read ./", "Read /", "Read @/"]) {
      const r = values(await completion(ctx(w)));
      expect(r.findIndex((v) => v.endsWith("/"))).toBe(0);
    }
  });

  it("bare-path triggers keep values undecorated; prose never completes", async () => {
    expect(values(await completion(ctx("see src/ma")))).toContain("src/main.ts");
    expect(await completion(ctx("test.txt"))).toEqual([]); // the trigger rule survives unchanged
    expect(await completion(ctx("see test.txt here"))).toEqual([]);
  });

  it("empty @ lists what is here, but the ignore layer binds: no node_modules rows", async () => {
    const r = values(await completion(ctx("Read @")));
    expect(r).toContain("@test.txt");
    expect(r).toContain("@src/");
    expect(r.some((v) => v.includes("node_modules"))).toBe(false);
  });

  it("ignore-aware: a file only node_modules holds is NOT suggested -- until the query lifts the dir", async () => {
    const hidden = values(await completion(ctx("Read @deep")));
    expect(hidden).toEqual([]);
    const lifted = values(await completion(ctx("Read @node_mod/deep")));
    expect(lifted).toContain("@node_modules/pkg/deep.js");
    expect(lifted).toContain("@node_modules/"); // its ancestors ride for further narrowing
  });

  it("respectIgnores=false on an @ query walks node_modules; .ssh (deny) stays hidden", async () => {
    const off = values(await completion(ctx("Read @pkg/deep", { respectIgnores: false })));
    expect(off).toContain("@node_modules/pkg/deep.js");
    const on = values(await completion(ctx("Read @pkg/deep")));
    expect(on).toEqual([]); // with the layer ON nothing lifts "node_modules" here
    const ssh = values(await completion(ctx("Read @id_completion", { respectIgnores: false })));
    expect(ssh).toEqual([]); // the SECURITY layer is not the toggle's to touch
    expect(JSON.stringify(ssh)).not.toContain("SENTINEL-SSH");
  });

  it("hidden entries are not suggested even with the ignore layer off", async () => {
    const r = values(await completion(ctx("Read @id_completion", { respectIgnores: false })));
    expect(r).toEqual([]);
  });

  it("the provider caps the visible list", async () => {
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(tmpDir, `wide${String(i).padStart(2, "0")}.txt`), "w");
    const r = await completion(ctx("Read @wide"));
    expect(r.length).toBeLessThanOrEqual(50);
    expect(r.length).toBeGreaterThan(40);
  });

  it("query-never-a-path: traversal-shaped words match as text and surface nothing outside", async () => {
    fs.mkdirSync(path.join(tmpDir, "..", "outside2"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "..", "outside2", "leak.txt"), "SENTINEL-LEAK");
    try {
      for (const w of ["Read @../../outside2/leak", "see ../../outside2/leak", "Read @/etc/passwd"]) {
        const r = await completion(ctx(w));
        expect(JSON.stringify(r)).not.toContain("SENTINEL-LEAK");
        expect(JSON.stringify(r)).not.toContain("outside2");
      }
    } finally {
      fs.rmSync(path.join(tmpDir, "..", "outside2"), { recursive: true, force: true });
    }
  });
});

describe("explicit references bypass the suggestion layer (negative pin)", () => {
  it("the INPUT hook attaches an explicit @node_modules reference that completion never suggests", async () => {
    // The same ignored path, from the two doors:
    // 1) COMPLETION refuses to suggest it ("deep" lives only in node_modules).
    const suggested = values(await completion(ctx("Read @deep")));
    expect(suggested).toEqual([]);
    // 2) the INPUT-hook expansion attaches it anyway: explicit intent is
    //    never refused by the UX ignore layer.
    const core = {
      resolved: { uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 } },
      completion: createCompletionService(),
    } as any;
    const hook = create(core).hooks![HOOKS.INPUT]!;
    const result = (await hook({ text: "Read @node_modules/pkg/deep.js", agent: null } as any)) as {
      action: string;
      content: Array<Record<string, unknown>>;
    };
    expect(result.action).toBe("transform");
    const included = result.content.filter((p) => p.type === "file-include");
    expect(included).toEqual([{ type: "file-include", path: "node_modules/pkg/deep.js", content: "dep" }]);
  });
});

describe("multi-root completion: values carry the owning root (M1)", () => {
  // Roots configured as siblings so match.root can differ from roots[0].
  function makeRoots(): { rootA: string; rootB: string } {
    const rootA = path.join(tmpDir, "rootA");
    const rootB = path.join(tmpDir, "rootB");
    fs.mkdirSync(path.join(rootA, "src"), { recursive: true });
    fs.mkdirSync(path.join(rootB, "src"), { recursive: true });
    return { rootA, rootB };
  }

  function ctxRoots(line: string, roots: string[]) {
    const agent = { config: { workspaceRoots: roots } };
    return { line, cursorPos: line.length, agent } as any;
  }

  function attachWith(roots: string[]) {
    const core = {
      resolved: { uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 } },
      completion: createCompletionService(),
    } as any;
    const hook = create(core).hooks![HOOKS.INPUT]!;
    return async (text: string) => {
      const result = (await hook({ text, agent: { config: { workspaceRoots: roots } } } as any)) as {
        action: string;
        content: Array<Record<string, unknown>>;
      };
      return result.content.filter((p) => p.type === "file-include");
    };
  }

  it("a file only in the SECOND root yields a root-qualified value that attaches", async () => {
    const { rootA, rootB } = makeRoots();
    fs.writeFileSync(path.join(rootB, "uniquematch-r2.ts"), "R2ONLY");
    const r = values(await completion(ctxRoots("Read @uniquematch", [rootA, rootB])));
    expect(r).toContain(`@${rootB}/uniquematch-r2.ts`);
    expect(r).not.toContain("@uniquematch-r2.ts"); // the dead spelling: bare paths resolve against roots[0]
    // splitWord round-trips the qualified spelling (selecting it keeps completing):
    const rt = values(await completion(ctxRoots(`Read @${rootB}/uniquem`, [rootA, rootB])));
    expect(rt).toContain(`@${rootB}/uniquematch-r2.ts`);
    // And the real INPUT hook attaches exactly that file.
    expect(await attachWith([rootA, rootB])(`Read @${rootB}/uniquematch-r2.ts`)).toEqual([
      { type: "file-include", path: `${rootB}/uniquematch-r2.ts`, content: "R2ONLY" },
    ]);
  });

  it("twin files across roots yield two distinct values, each attaching its OWN file", async () => {
    const { rootA, rootB } = makeRoots();
    fs.writeFileSync(path.join(rootA, "src", "twin.ts"), "TWIN-A");
    fs.writeFileSync(path.join(rootB, "src", "twin.ts"), "TWIN-B");
    const r = values(await completion(ctxRoots("Read @twin", [rootA, rootB])));
    expect(r).toContain("@src/twin.ts"); // roots[0]: the bare spelling still resolves right
    expect(r).toContain(`@${rootB}/src/twin.ts`); // root2: only this value can reach it
    const attach = attachWith([rootA, rootB]);
    const both = await attach(`@src/twin.ts @${rootB}/src/twin.ts`);
    expect(both).toEqual([
      { type: "file-include", path: "src/twin.ts", content: "TWIN-A" },
      { type: "file-include", path: `${rootB}/src/twin.ts`, content: "TWIN-B" },
    ]);
  });

  it("ancestor dir rows of a foreign-root match carry the root too", async () => {
    const { rootA, rootB } = makeRoots();
    fs.writeFileSync(path.join(rootB, "src", "onlyb-mod.ts"), "B");
    const r = values(await completion(ctxRoots("Read @onlyb", [rootA, rootB])));
    expect(r).toContain(`@${rootB}/src/`); // narrowing rows must round-trip too
    expect(r).toContain(`@${rootB}/src/onlyb-mod.ts`);
    expect(r).not.toContain("@src/"); // no roots[0] file matches this query
  });
});

describe("relevance: a name-prefix hit outranks a mid-name hit, and the dirs follow", () => {
  // The reported case at fixture scale: "@se" over the hotdog repo led with
  // evals/control-tokens/ByteDance-Seed-OSS.txt, a DFS walk's first hit on
  // "se" -- mid-name there, at the START of the name in seed.txt. The walk
  // still sees "evals/" first.
  function seedFixture() {
    const deep = path.join(tmpDir, "evals", "control-tokens", "deep");
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, "uses.txt"), "u");
    fs.writeFileSync(path.join(tmpDir, "seed.txt"), "s");
  }

  it("a name-prefix hit leads a mid-name hit, whatever the walk put first", async () => {
    seedFixture();
    const r = values(await completion(ctx("Read @se")));
    expect(r).toContain("@seed.txt");
    expect(r).toContain("@evals/control-tokens/deep/uses.txt");
    expect(r.indexOf("@seed.txt")).toBeLessThan(r.indexOf("@evals/control-tokens/deep/uses.txt"));
  });

  it("the narrowing dirs follow the ranked files, not the walk", async () => {
    // Dirs are synthesized while walking the match list, so this pins the
    // ranking happening BEFORE that synthesis and not only in the file rows.
    fs.mkdirSync(path.join(tmpDir, "aa", "deep"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "aa", "deep", "uses.txt"), "u");
    fs.mkdirSync(path.join(tmpDir, "zz"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "zz", "seed.txt"), "s");
    const r = values(await completion(ctx("Read @se")));
    expect(r.indexOf("@zz/")).toBeLessThan(r.indexOf("@aa/"));
  });

  it("the empty posture keeps WALK order: relevance has no term to rank against", async () => {
    // aa/deep/x.md matches first in the walk but ranks LAST by depth, so a
    // ranked browse would open on @bb/ instead.
    fs.mkdirSync(path.join(tmpDir, "aa", "deep"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "aa", "deep", "x.md"), "x");
    fs.mkdirSync(path.join(tmpDir, "bb"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "bb", "y.md"), "y");
    fs.writeFileSync(path.join(tmpDir, "z.md"), "z");
    const r = values(await completion(ctx("Read @")));
    expect(r[0]).toBe("@aa/");
  });
});

describe("result budget: file hits own the window", () => {
  // 60 siblings two levels deep, all matching one query: their ancestor dirs
  // alone (120 rows) are 2.4x the provider cap, so a dir-first list holds no
  // file at all.
  function dirWall() {
    for (let i = 0; i < 60; i++) {
      const d = path.join(tmpDir, `q${String(i).padStart(2, "0")}`, "deep");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "needle.txt"), "n");
    }
  }
  const files = (r: string[]) => r.filter((v) => !v.endsWith("/"));

  it("a typed query is answered with files, not only directories", async () => {
    dirWall();
    const r = values(await completion(ctx("Read @q")));
    expect(files(r).length).toBeGreaterThan(0);
  });

  it("file hits sit in the first screenful of a deep tree", async () => {
    dirWall();
    const r = values(await completion(ctx("Read @q")));
    expect(files(r.slice(0, 10)).length).toBeGreaterThan(0);
    expect(r.length).toBeLessThanOrEqual(50);
  });
});

describe("@-completion: the reported defects", () => {
  // The owner's report: "@hot<tab> should complete to @hotdog", "@hotdog/A<tab>
  // should complete to hotdog/AGENTS.md -- "actually I cannot get AGENTS.md to
  // tab complete at all". Both are the walk's fault: it stopped at 200 matches
  // in listing order, so the file the ranking would have led with sat past the
  // cut, and the directory row was never reachable behind 50 file rows.

  it("a wall of earlier-directory fills cannot bury the file the query names", async () => {
    // 250 files under a directory that sorts BEFORE hotdog/ and matches the
    // query too: at a 200-row cut, walk order alone never reaches AGENTS.md.
    const fill = path.join(tmpDir, "blossom", "hotdog");
    fs.mkdirSync(fill, { recursive: true });
    for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(fill, `fill-${String(i).padStart(3, "0")}-a.md`), "f");
    fs.mkdirSync(path.join(tmpDir, "hotdog"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "hotdog", "AGENTS.md"), "a");
    const r = values(await completion(ctx("Read @hotdog/A")));
    expect(r).toContain("@hotdog/AGENTS.md");
    expect(r[0]).toBe("@hotdog/AGENTS.md");
  });

  it("a directory the query names is offered as a narrowing row, ahead of the files", async () => {
    // 60 sibling files match "@hot", so the 50-row window holds no dirs at all
    // unless the named directory is carried to the front.
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(tmpDir, `fill-${String(i).padStart(2, "0")}-hot.md`), "h");
    fs.mkdirSync(path.join(tmpDir, "hotdog"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "hotdog", "inner-hot.md"), "h");
    const r = values(await completion(ctx("Read @hot")));
    expect(r[0]).toBe("@hotdog/");
    expect(r.slice(1, 11).every((v) => !v.endsWith("/"))).toBe(true); // files still lead the body
    expect(r.length).toBeLessThanOrEqual(50);
  });

  it("hidden entries: 'hotdog' does not ask for .hotdog, '.hotdog' does", async () => {
    fs.mkdirSync(path.join(tmpDir, ".hotdog"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".hotdog", "notes.md"), "n");
    expect(values(await completion(ctx("Read @hotdog")))).not.toContain("@.hotdog/notes.md");
    expect(values(await completion(ctx("Read @.hotdog")))).toContain("@.hotdog/notes.md");
    // The dot being typed still reaches it by prefix.
    expect(values(await completion(ctx("Read @.hot")))).toContain("@.hotdog/notes.md");
  });

  it("a root's own basename is searchable: @hotdog/A answers with the root's files", async () => {
    // splitWord strips only a CONFIGURED root's absolute prefix and the walk
    // answers root-relative text, so with the repo itself as the only root the
    // typed "hotdog/" segment matches nothing at all.
    const root = path.join(tmpDir, "hotdog");
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "AGENTS.md"), "a");
    const agent = { config: { workspaceRoots: [root] } } as any;
    const line = "Read @hotdog/A";
    const r = values(await completion({ line, cursorPos: line.length, agent } as any));
    expect(r).toContain("@AGENTS.md");
  });
});

describe("a line-initial '/' is the command-name position", () => {
  // The ambiguity is owned here: the file provider stands down rather than
  // letting CompletionService's registration order decide who answers.
  it("slash commands answer alone, over a workspace full of matching paths", async () => {
    const service = createCompletionService();
    service.register(matcher, completion, "file-attachment");
    registerSlashCommandNameCompletion(service);
    const agent = { commandRegistry: { names: () => ["src", "status"], get: () => ({}) } } as any;
    const opts = await service.request({ line: "/sr", cursorPos: 3, agent } as any, 200);
    expect(opts.map((o) => o.value)).toEqual(["/src"]);
  });

  it("a '/'-prefixed word anywhere ELSE in the line is still a path", () => {
    expect(matcher(ctx("read @sr") as never)).toBe(true);
    expect(matcher(ctx("cd ./sr") as never)).toBe(true);
    expect(matcher(ctx("/sr") as never)).toBe(false);
    expect(matcher(ctx("  /sr") as never)).toBe(false); // trimStart-ed: still command position
  });
});

describe("an absolute word is answered from the filesystem root", () => {
  // splitWord used to strip the leading slash and search root-relative, so
  // "cd /ho" answered with hotdog/ and "/home/x/s" searched "home/x/s" under
  // the workspace. The configured roots must not enter an absolute word.
  function absCtx(line: string) {
    const agent = { config: { workspaceRoots: [path.join(tmpDir, "unrelated")] } } as any;
    return { line, cursorPos: line.length, agent } as any;
  }

  it("a mid-line '/ho' offers the filesystem's /home, not the workspace's hotdog", async () => {
    fs.mkdirSync(path.join(tmpDir, "hotdog"), { recursive: true });
    const r = values(await completion(absCtx("cd /ho")));
    expect(r).toContain("/home/");
    expect(r.some((v) => v.startsWith(tmpDir))).toBe(false); // not re-rooted onto the workspace
  });

  it("a deep absolute word answers from '/' and keeps its absolute spelling", async () => {
    const root = path.join(tmpDir, "absroot");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "a");
    fs.writeFileSync(path.join(root, "scripts", "b.sh"), "b");
    const r = values(await completion(absCtx(`read ${root}/s`)));
    expect(r).toContain(`${root}/src/`);
    expect(r).toContain(`${root}/scripts/`);
    expect(r.every((v) => v.startsWith("/"))).toBe(true);
  });
});
describe("@-words with a leading slash are ABSOLUTE (owner ruling)", () => {
  // An "@" word whose path part starts with "/" walks from the filesystem
  // root and its values replay the "@" + "/" spelling ("@/ho" -> "@/home/").
  // An "@" word WITHOUT the slash stays workspace-relative ("@foo" -> "@foo").
  // A configured root's own absolute prefix ("@<root>/src/c") is still
  // stripped and answered root-relative.

  it("@/ho offers the filesystem's /home, nothing workspace-relative", async () => {
    fs.mkdirSync(path.join(tmpDir, "ho"), { recursive: true }); // workspace-relative decoy
    const r = values(await completion(ctx("Read @/ho")));
    expect(r).toContain("@/home/");
    expect(r.some((v) => v.startsWith(`@${tmpDir}/`))).toBe(false);
  });

  // No fs seam exists for a fake root (mock.module is banned), so the descent
  // is pinned against the real "/": every answer must be a prefix-matching
  // child of the root, and a non-matching word must come back empty.
  it("@/hom offers @/home/ and nothing but prefix-matching children of /", async () => {
    const r = values(await completion(ctx("Read @/hom")));
    expect(r).toContain("@/home/");
    expect(r.every((v) => v.toLowerCase().startsWith("@/hom"))).toBe(true);
  });

  it("a non-matching absolute word returns empty", async () => {
    expect(values(await completion(ctx("Read @/zzqq-nope")))).toEqual([]);
  });

  it("@/ browses from the filesystem root with absolute values", async () => {
    const r = values(await completion(ctx("Read @/")));
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((v) => v.startsWith("@/"))).toBe(true);
    expect(r.some((v) => v.startsWith(`@${tmpDir}/`))).toBe(false); // not re-rooted onto the workspace
  });

  it("a hand-typed absolute '@/' reference under a root completes from there", async () => {
    const r = values(await completion(ctx(`Read @${tmpDir}/src/c`)));
    expect(r).toContain(`@${tmpDir}/src/core/agent.ts`);
    expect(r.every((v) => v.startsWith(`@${tmpDir}/`))).toBe(true);
  });

  it("a bare '@' word keeps its relative spelling, no root prepended", async () => {
    const r = values(await completion(ctx("Read @sr")));
    expect(r).toContain("@src/");
    expect(r.some((v) => v.startsWith(tmpDir))).toBe(false);
  });

  it("the inserted '@' + absolute value attaches through the input hook", async () => {
    const core = {
      resolved: { uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 } },
      completion: createCompletionService(),
    } as any;
    const hook = create(core).hooks![HOOKS.INPUT]!;
    const result = (await hook({ text: `Read @${tmpDir}/test.txt`, agent: { config: { workspaceRoots: [tmpDir] } } } as any)) as {
      action: string;
      content: Array<Record<string, unknown>>;
    };
    expect(result.action).toBe("transform");
    expect(result.content.filter((p) => p.type === "file-include")).toEqual([
      { type: "file-include", path: `${tmpDir}/test.txt`, content: "content" },
    ]);
  });
});