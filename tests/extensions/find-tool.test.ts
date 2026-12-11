import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import fsSync from "node:fs";
import path from "node:path";
import { FindTool, runFindFallback } from "@extensions/core-tools/find.ts";
import { getDisplay, tmpDir, toolCtx, cleanupDir } from "../helpers.ts";

let dir: string;

beforeAll(() => {
  dir = tmpDir();
});

afterAll(() => {
  cleanupDir(dir);
});

// ── Tool Definition ─────────────────────────────────────────────────────────

describe("FindTool.toToolDef", () => {
  it("returns a tool definition with correct name", () => {
    const def = new FindTool({ maxResults: 200, maxOutputLines: 600 }).toToolDef();
    expect(def.type).toBe("function");
    expect(def.function.name).toBe("find");
  });

  it("requires only pattern", () => {
    const def = new FindTool({ maxResults: 200, maxOutputLines: 600 }).toToolDef();
    expect(def.function.parameters.required).toEqual(["pattern"]);
  });
});


// ── execute: basic find ─────────────────────────────────────────────────────

describe("FindTool.execute — basic find", () => {
  it("finds files matching pattern", async () => {
    fsSync.writeFileSync(path.join(dir, "hello.txt"), "hello");
    fsSync.writeFileSync(path.join(dir, "world.txt"), "world");
    fsSync.writeFileSync(path.join(dir, "data.json"), '{"key": "value"}');

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "*.txt", path: dir },
      toolCtx(),
    );

    expect(getDisplay(result)).toContain("hello.txt");
    expect(getDisplay(result)).toContain("world.txt");
    expect(getDisplay(result)).not.toContain("data.json");
  },
  // spawn-bound (fd miss, then the find fallback): the 2026-11-24 macOS CI
  // run hit the bare 5 s default under full-suite load, not a hang.
  20_000);

  it("finds files recursively", async () => {
    fsSync.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fsSync.writeFileSync(path.join(dir, "root.txt"), "root");
    fsSync.writeFileSync(path.join(dir, "sub", "nested.txt"), "nested");

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "**/*.txt", path: dir },
      toolCtx(),
    );

    expect(getDisplay(result)).toContain("root.txt");
    expect(getDisplay(result)).toContain("nested.txt");
  });

  it('returns "No files found" when nothing matches', async () => {
    fsSync.writeFileSync(path.join(dir, "hello.txt"), "hello");

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "*.xyz", path: dir },
      toolCtx(),
    );

    expect(getDisplay(result)).toContain("No files found");
  });
});

// ── execute: file type filter ───────────────────────────────────────────────

describe("FindTool.execute — file type filter", () => {
  it("finds only files with file_type f", async () => {
    fsSync.writeFileSync(path.join(dir, "type_file.txt"), "file");
    fsSync.mkdirSync(path.join(dir, "type_subdir"));

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "*", file_type: "f", path: dir },
      toolCtx(),
    );

    expect(getDisplay(result)).toContain("type_file.txt");
    expect(getDisplay(result)).not.toContain("type_subdir");
  });

  it("finds only directories with file_type d", async () => {
    fsSync.writeFileSync(path.join(dir, "type_dir_file.txt"), "file");
    fsSync.mkdirSync(path.join(dir, "type_dir_subdir"));

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "*", file_type: "d", path: dir },
      toolCtx(),
    );

    expect(getDisplay(result)).toContain("type_dir_subdir");
    expect(getDisplay(result)).not.toContain("type_dir_file.txt");
  });
});

// ── execute: max_results ────────────────────────────────────────────────────

describe("FindTool.execute — max_results", () => {
  it("limits results to max_results", async () => {
    for (let i = 0; i < 10; i++) {
      fsSync.writeFileSync(path.join(dir, `max_file${i}.txt`), `content ${i}`);
    }

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "max_file*.txt", path: dir, max_results: 3 },
      toolCtx(),
    );

    // Should have at most 3 results
    const lines = getDisplay(result)
      .split("\n")
      .filter((l) => l.includes("max_file"));
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it("uses default max_results when not specified", async () => {
    for (let i = 0; i < 5; i++) {
      fsSync.writeFileSync(path.join(dir, `default_file${i}.txt`), `content ${i}`);
    }

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "default_file*.txt", path: dir },
      toolCtx(),
    );

    const lines = getDisplay(result)
      .split("\n")
      .filter((l) => l.includes("default_file"));
    expect(lines.length).toBe(5);
  });

  it("treats max_results 0 as the default instead of returning nothing", async () => {
    fsSync.writeFileSync(path.join(dir, "zero_file.txt"), "content");

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "zero_file.txt", path: dir, max_results: 0 },
      toolCtx(),
    );

    // 0 is below the schema minimum; it must fall back to the default so
    // a real match is not silently suppressed with "No files found".
    expect(getDisplay(result)).toContain("zero_file.txt");
  });
});

// ── execute: the find fallback (the no-fd path) ─────────────────────────────

describe("FindTool.execute — the find fallback (no fd)", () => {
  // The fallback shipped broken once: the fd path was the only one ever
  // exercised (fd exists on dev boxes), and CI runners have no fd at all --
  // every find ran the fallback and `glob "src/**/*.ts"` answered "No files
  // found" (find emitted absolute paths, the relative pattern never
  // matched). These pin the fallback's contract directly: search-path-
  // relative output, ** recursion, the depth bound -- and, wherever fd
  // exists, agreement with it.

  const deepFixture = () => {
    const dir = tmpDir();
    fsSync.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
    fsSync.writeFileSync(path.join(dir, "src", "a.ts"), "a");
    fsSync.writeFileSync(path.join(dir, "src", "b.ts"), "b");
    fsSync.writeFileSync(path.join(dir, "src", "deep", "c.ts"), "c");
    fsSync.writeFileSync(path.join(dir, "note.txt"), "note");
    return dir;
  };

  /** The fallback's stdout as a sorted file list (execute's own shape). */
  const files = (stdout: string): string[] =>
    stdout.trim().split("\n").filter(Boolean).sort();

  it("src/**/*.ts recurses and emits search-path-relative paths", async () => {
    const dir = deepFixture();
    try {
      const out = await runFindFallback("src/**/*.ts", null, dir, undefined);
      expect(files(out)).toEqual(["src/a.ts", "src/b.ts", "src/deep/c.ts"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("a bare *.ts matches at any depth (the tool's documented contract)", async () => {
    const dir = deepFixture();
    try {
      const out = await runFindFallback("*.ts", null, dir, undefined);
      expect(files(out)).toEqual(["src/a.ts", "src/b.ts", "src/deep/c.ts"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("a leading **/ matches at any depth, including the top level", async () => {
    const dir = deepFixture();
    try {
      const out = await runFindFallback("**/*.txt", null, dir, undefined);
      expect(files(out)).toEqual(["note.txt"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("the depth bound stops the walk (sauce's depth kwarg)", async () => {
    const dir = deepFixture();
    const src = path.join(dir, "src");
    try {
      const d1 = await runFindFallback("*.ts", null, src, 1);
      expect(files(d1)).toEqual(["a.ts", "b.ts"]); // the bound stops at the top level
      const d2 = await runFindFallback("*.ts", null, src, 2);
      expect(files(d2)).toEqual(["a.ts", "b.ts", "deep/c.ts"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("file_type filters survive the fallback", async () => {
    const dir = deepFixture();
    try {
      const dirs = await runFindFallback("*", "d", dir, undefined);
      // fd marks directories with a trailing "/"; the fallback matches it.
      expect(files(dirs)).toEqual(["src/", "src/deep/"]);
      const all = await runFindFallback("*", "f", dir, undefined);
      expect(files(all)).toEqual(["note.txt", "src/a.ts", "src/b.ts", "src/deep/c.ts"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("a missing search path answers empty, never throws", async () => {
    await expect(
      runFindFallback("*", null, "/nonexistent/path/that/does/not/exist", undefined),
    ).resolves.toBe("");
  });

  it("execute()'s output agrees with the fallback wherever they differ in source", async () => {
    // The differential: execute() runs fd when it exists (dev boxes) and
    // the fallback when it does not (CI); the helper always runs the
    // fallback. Equal output pins the two paths to one contract on every
    // host -- on CI the comparison is fallback-vs-fallback, and the
    // explicit assertions above carry the fd-semantics contract there.
    const dir = deepFixture();
    try {
      const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
      const cases: Array<[string, string, number | undefined]> = [
        ["src/**/*.ts", dir, undefined],
        ["*.ts", dir, undefined],
        ["**/*.txt", dir, undefined],
        ["*", dir, undefined],
        ["*.ts", path.join(dir, "src"), 2],
      ];
      for (const [pattern, searchPath, depth] of cases) {
        const viaTool = await tool.execute(
          { pattern, path: searchPath, depth },
          toolCtx(),
        );
        const display = getDisplay(viaTool);
        expect(display).not.toContain("No files found");
        const viaFallback = files(
          await runFindFallback(pattern, null, searchPath, depth),
        );
        expect(display.trim().split("\n").filter(Boolean).sort()).toEqual(viaFallback);
      }
    } finally {
      cleanupDir(dir);
    }
  });
});

// ── execute: fd argument-injection guard ────────────────────────────────────

describe("FindTool.execute — fd argument-injection guard", () => {
  // A model-supplied pattern must never reach fd as a flag. Without the
  // guard, a pattern like "--exec=rm" makes fd run rm on every file found
  // (argument-injection RCE, deletes the search tree). The payload below
  // proves execution: if the flag fires, the planted files vanish.
  it("treats a flag-shaped pattern as a literal (positional path)", async () => {
    const dir2 = tmpDir();
    try {
      fsSync.writeFileSync(path.join(dir2, "a.txt"), "a");
      fsSync.writeFileSync(path.join(dir2, "b.txt"), "b");

      const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
      await tool.execute(
        { pattern: "--exec=rm", path: dir2 },
        toolCtx(),
      );

      expect(fsSync.existsSync(path.join(dir2, "a.txt"))).toBe(true);
      expect(fsSync.existsSync(path.join(dir2, "b.txt"))).toBe(true);
    } finally {
      cleanupDir(dir2);
    }
  });

  it("treats a flag-shaped glob pattern as a literal (glob path)", async () => {
    const dir2 = tmpDir();
    try {
      fsSync.writeFileSync(path.join(dir2, "a.txt"), "a");
      fsSync.writeFileSync(path.join(dir2, "b.txt"), "b");

      const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
      await tool.execute(
        { pattern: "--exec=*rm", path: dir2 },
        toolCtx(),
      );

      expect(fsSync.existsSync(path.join(dir2, "a.txt"))).toBe(true);
      expect(fsSync.existsSync(path.join(dir2, "b.txt"))).toBe(true);
    } finally {
      cleanupDir(dir2);
    }
  });
});

// ── execute: error cases ────────────────────────────────────────────────────

describe("FindTool.execute — error cases", () => {
  it("returns error on invalid JSON input", async () => {
    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute("not json", toolCtx());
    expect(getDisplay(result)).toContain("Error parsing arguments");
  });

  it("returns error on missing pattern", async () => {
    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute({ path: "." }, toolCtx());
    expect(getDisplay(result)).toContain("Error parsing arguments");
  });

  it("handles non-existent search path gracefully", async () => {
    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const result = await tool.execute(
      { pattern: "*", path: "/nonexistent/path/that/does/not/exist" },
      toolCtx(),
    );
    // Should not crash and should indicate no files or an error
    expect(getDisplay(result)).toBeTruthy();
    expect(typeof getDisplay(result)).toBe("string");
  });
});
