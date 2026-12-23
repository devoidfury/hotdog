import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FindTool } from "@extensions/core-tools/find.ts";
import { GrepTool } from "@extensions/core-tools/grep.ts";
import { ProjectInfoTool } from "@extensions/core-tools/project-info.ts";
import { ReadTool } from "@extensions/core-tools/read.ts";
import { Workspace } from "@utils/workspace.ts";
import { cleanupDir, resultStr, toolCtx, tmpDir } from "../helpers.ts";

const dirs: string[] = [];

function fixture(): string {
  const dir = tmpDir("hotdog-core-deny-");
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(dir, "foo.local"), { recursive: true });
  fs.writeFileSync(path.join(dir, "visible.txt"), "VISIBLE-SENTINEL\n");
  fs.writeFileSync(path.join(dir, ".env"), "DENIED-ENV-SENTINEL\n");
  fs.writeFileSync(path.join(dir, ".env.example"), "VISIBLE-EXAMPLE\n");
  fs.writeFileSync(path.join(dir, ".ssh", "id_rsa"), "DENIED-SSH-SENTINEL\n");
  fs.writeFileSync(path.join(dir, "foo.local", "secret.txt"), "DENIED-LOCAL-SENTINEL\n");
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function expectNoDeniedNames(output: string): void {
  const lines = output.split("\n").map((line) => line.trim().replace(/\/$/, ""));
  expect(lines).not.toContain(".env");
  expect(lines).not.toContain(".ssh");
  expect(lines).not.toContain("foo.local");
  expect(output).not.toContain("id_rsa");
  expect(output).not.toContain("secret.txt");
  expect(output).not.toContain("DENIED-");
}

async function withPath(bin: string, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PATH;
  process.env.PATH = bin;
  try {
    await fn();
  } finally {
    process.env.PATH = previous;
  }
}

function emptyBin(): string {
  const bin = tmpDir("hotdog-empty-path-");
  dirs.push(bin);
  return bin;
}

describe("core file tools enforce workspace.deny below the search root", () => {
  for (const fallback of [false, true]) {
    it(`find omits denied descendants (${fallback ? "find fallback" : "fd"})`, async () => {
      const dir = fixture();
      const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
      const run = async () => {
        const result = await tool.execute({ pattern: "*", path: dir }, toolCtx({ workspaceRoots: [dir] }));
        const output = resultStr(result);
        expect(output).toContain("visible.txt");
        expect(output).toContain(".env.example");
        expectNoDeniedNames(output);
      };

      if (!fallback) {
        await run();
        return;
      }
      if (process.platform === "win32") return;
      const bin = emptyBin();
      const find = execFileSync("which", ["find"], { encoding: "utf8" }).trim();
      fs.symlinkSync(find, path.join(bin, "find"));
      await withPath(bin, run);
    });
  }

  it("find does not resolve every entry before searching", async () => {
    const dir = fixture();
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(dir, `noise-${i}.dat`), "noise");
    }
    const workspace = new Workspace(dir);
    const resolveSafe = workspace.resolveSafe.bind(workspace);
    let resolutions = 0;
    workspace.resolveSafe = (value: string) => {
      resolutions++;
      return resolveSafe(value);
    };

    const tool = new FindTool({ maxResults: 200, maxOutputLines: 600 });
    const output = resultStr(
      await tool.execute({ pattern: "*.txt", path: dir }, toolCtx({ workspace })),
    );

    expect(output).toContain("visible.txt");
    expect(resolutions).toBeLessThanOrEqual(3);
  });

  for (const native of [false, true]) {
    it(`grep reads only allowed descendants (${native ? "native fallback" : "rg"})`, async () => {
      const dir = fixture();
      const tool = new GrepTool({ maxResults: 100, maxOutputLines: 600 });
      const run = async () => {
        const result = await tool.execute(
          { pattern: "SENTINEL", path: dir },
          toolCtx({ workspaceRoots: [dir] }),
        );
        const output = resultStr(result);
        expect(output).toContain("visible.txt");
        expect(output).toContain("VISIBLE-SENTINEL");
        expectNoDeniedNames(output);
      };

      if (!native) {
        await run();
        return;
      }
      await withPath(emptyBin(), run);
    });
  }

  it("project_info filters git, status, du, and non-git walk results", async () => {
    const dir = fixture();
    const tool = new ProjectInfoTool({ maxFiles: 100 });
    const ctx = toolCtx({ workspaceRoots: [dir] });

    const partial = resultStr(await tool.execute({ path: dir }, ctx));
    expect(partial).toContain("visible.txt");
    expectNoDeniedNames(partial);

    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: dir });
    execFileSync("git", ["mv", ".env", "renamed-visible.txt"], { cwd: dir });
    const output = resultStr(await tool.execute({ path: dir }, ctx));
    expect(output).toContain("visible.txt");
    expectNoDeniedNames(output);
    expect(output).not.toContain(".env ->");
    expect(output).not.toContain("Env:");
  });

  it("directory read omits denied entries but keeps the negation exception", async () => {
    const dir = fixture();
    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const output = resultStr(
      await tool.execute({ path: "." }, toolCtx({ workspaceRoots: [dir] })),
    );
    expect(output).toContain("visible.txt");
    expect(output).toContain(".env.example");
    expectNoDeniedNames(output);
  });
});
