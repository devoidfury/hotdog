// Machine-surface stdout purity (CONF-002): a machine invocation --
// `hotdog rpc`, `rescue --json`, anything on --json/--json-events -- shares
// stdout with machine records, so a configured logTarget "stdout" must not
// contaminate it: AGENTS.md sends diagnostics to stderr in --json mode
// everywhere, and docs/machine-rpc.md promises stdout carries only records
// ("piping to jq always works"). Human invocations keep the configured
// target -- forcing is machine-surface-only.
//
// Subprocess tier on purpose: the claim is about the real process's two
// streams, and both the pre-parse writers (the removed-key nudge held across
// the early config peek) and the post-parse ones (boot warns, the data-layout
// migration) have to land on the decided stream.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "..", "..", "bin", "hotdog");
const LOG_LINE = /^\[(DEBUG|INFO|WARN|ERROR)\] /;

let sandbox: string;
let seq = 0;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "hotdog-purity-"));
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** A config dir with the given defaults.json body; isolated from the rest. */
function writeConfig(body: Record<string, unknown>): string {
  const dir = join(sandbox, `config-${seq++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "defaults.json"), JSON.stringify(body, null, 2));
  return dir;
}

/** One isolated CLI run: scrubbed env (replaced, not merged -- the harness
 *  env carries HOTDOG_AI_URL/HOTDOG_API_KEY and log posture of its own),
 *  HOME and cwd inside the sandbox so no user config is picked up. */
function runCli(args: string[], configDir: string): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, BIN, ...args], {
    cwd: sandbox,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: sandbox,
      HOTDOG_CONFIG_DIR: configDir,
    },
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

// logTarget=stdout with a model that has no URL: the boot "No AI URL
// configured" warn (post-parse) plus a removed-key nudge (pre-parse, held
// across the early config peek) both fire -- two writers, two boot phases.
const MACHINE_CONFIG = {
  log_target: "stdout",
  log_level: "info",
  thinker: { enabled: true },
  default_model: "local/test-model",
  providers: [{ name: "local", models: [{ id: "test-model", context_limit: 128000 }] }],
};

describe("machine-surface stdout purity (logTarget=stdout configured)", () => {
  it("hotdog rpc: stdout carries only JSONL records, log output rides stderr", () => {
    const configDir = writeConfig(MACHINE_CONFIG);
    const { code, stdout, stderr } = runCli(["rpc"], configDir);
    expect(code).toBe(0);

    // Every non-empty stdout line is a machine record, and no log line shape
    // rides it -- the hello handshake proves the session booted.
    const lines = stdout.split("\n").filter((l) => l.trim());
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(LOG_LINE.test(line)).toBe(false);
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(lines.some((l) => JSON.parse(l).type === "hello")).toBe(true);

    // Both boot warns still emit -- they just land on stderr: the removed-key
    // nudge (pre-parse) and the no-AI-URL warn (post-parse).
    expect(stderr).toContain('config key "thinker" is removed');
    expect(stderr).toContain("No AI URL configured");
    expect(stdout).not.toContain("thinker");
  }, 30_000);

  it("rescue --json: stdout stays a single parseable envelope, warns ride stderr", () => {
    const configDir = writeConfig(MACHINE_CONFIG);
    const { stdout, stderr } = runCli(["rescue", "--json"], configDir);
    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(LOG_LINE.test(stdout)).toBe(false);
    expect(stderr).toContain('config key "thinker" is removed');
  }, 30_000);

  it("a human invocation keeps the configured stdout target (forcing is machine-only)", () => {
    const configDir = writeConfig(MACHINE_CONFIG);
    const { stdout } = runCli(["rescue"], configDir);
    // Human rescue prints its diagnostics on stdout; with logTarget=stdout
    // the boot warn rides the same stream there, exactly as configured.
    expect(stdout).toContain("[WARN]");
    expect(stdout).toContain('config key "thinker" is removed');
    expect(stdout).toContain("hotdog rescue - config diagnostics");
  }, 30_000);
});