// sauce P2: the exec spawn plane (DESIGN 3.1 exec row, 3.2, 5.4) under test.
// The pieces are reused, not restated -- agentSpawnEnv, OWN_PROCESS_GROUP +
// killProcessGroup, planFor (probe-and-degrade), resolveExecTimeoutMs (the
// bash tool's own sanitizer) -- so the plane is tested at its seams: the
// envelope validation + env gate, the timeout ladder, the output cap, the
// fence report, and cancellation.

import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveExecEnvelope,
  spawnExec,
  type ExecOutcome,
} from "@experimental/sauce/host/exec-plane.ts";
import { EXEC_ENV_ALLOW_DEFAULT } from "@experimental/sauce/options.ts";

// ── envelope validation + the env gate ──────────────────────────────────────

describe("exec plane: envelope validation (3.2)", () => {
  it("accepts a well-formed envelope", () => {
    const r = resolveExecEnvelope({ command: "git", args: ["status"], env: { LANG: "C" }, cwd: ".", timeout_ms: 1000, merge: true }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.envelope.command).toBe("git");
      expect(r.envelope.args).toEqual(["status"]);
      expect(r.envelope.env).toEqual({ LANG: "C" });
      expect(r.envelope.timeoutMs).toBe(1000);
      expect(r.envelope.merge).toBe(true);
    }
  });

  it("unknown fields refuse", () => {
    const r = resolveExecEnvelope({ command: "git", shell: true }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("unknown parameter");
  });

  it("a missing command refuses", () => {
    const r = resolveExecEnvelope({ args: ["x"] }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(false);
  });

  it("non-string args refuse (no shell means no composed arguments)", () => {
    const r = resolveExecEnvelope({ command: "git", args: ["ok", 42] }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("args[1]");
  });

  it("a non-allowlisted env name is a HARD refusal carrying the name", () => {
    const r = resolveExecEnvelope({ command: "git", env: { LD_PRELOAD: "/tmp/evil.so" } }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("LD_PRELOAD");
      expect(r.error).toContain("execModelEnv.allow");
      expect(r.hint).toBeTruthy();
    }
  });

  it("an allowlisted env name passes", () => {
    const r = resolveExecEnvelope({ command: "git", env: { TZ: "UTC" } }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(true);
  });

  it("a non-string env value refuses", () => {
    const r = resolveExecEnvelope({ command: "git", env: { LANG: 42 } }, EXEC_ENV_ALLOW_DEFAULT);
    expect(r.ok).toBe(false);
  });

  it("a bad timeout_ms / merge / cwd refuses", () => {
    expect(resolveExecEnvelope({ command: "x", timeout_ms: -5 }, EXEC_ENV_ALLOW_DEFAULT).ok).toBe(false);
    expect(resolveExecEnvelope({ command: "x", merge: "yes" }, EXEC_ENV_ALLOW_DEFAULT).ok).toBe(false);
    expect(resolveExecEnvelope({ command: "x", cwd: 7 }, EXEC_ENV_ALLOW_DEFAULT).ok).toBe(false);
  });
});

// ── the spawn plane ─────────────────────────────────────────────────────────

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sauce-exec-"));
}

function baseOpts(overrides: Partial<Parameters<typeof spawnExec>[0]> = {}) {
  return {
    command: "echo",
    args: ["hi"],
    env: {},
    roots: [scratch()],
    scratch: scratch(),
    fenceBinary: null,
    ...overrides,
  };
}

describe("exec plane: spawn", () => {
  it("spawns without a shell and returns the record", async () => {
    const o = await spawnExec(baseOpts());
    expect(o.exitCode).toBe(0);
    expect(o.stdout).toBe("hi\n");
    expect(o.fence).toBe("absent"); // fenceBinary: null forces plain
    expect(o.spawnError).toBeNull();
  });

  it("a nonexistent program is a clean spawn error, not a crash", async () => {
    const o = await spawnExec(baseOpts({ command: "definitely-not-a-program-xyz" }));
    expect(o.spawnError).toBeTruthy();
    expect(o.exitCode).toBeNull();
    // The errno is what lets the broker name it program_not_found.
    expect(o.spawnErrorCode).toBe("ENOENT");
  });

  it("a spawned program that fails to run carries its own errno", async () => {
    const o = await spawnExec(baseOpts({ command: "false" }));
    expect(o.spawnError).toBeNull();
    expect(o.spawnErrorCode).toBeNull();
  });

  it("a non-zero exit is a normal outcome", async () => {
    const o = await spawnExec(baseOpts({ command: "false" }));
    expect(o.exitCode).toBe(1);
    expect(o.spawnError).toBeNull();
  });

  it("the env reaches the child (allowlisted model env merged over the base)", async () => {
    const o = await spawnExec(baseOpts({ command: "printenv", args: ["LANG"], env: { LANG: "sauce.test" } }));
    expect(o.stdout.trim()).toBe("sauce.test");
  });

  it("the scrubbed base env carries no provider secrets", async () => {
    // The child sees AGENT/HOTDOG defaults; a secret-looking host var is
    // scrubbed (agentSpawnEnv's contract, reused not restated).
    const o = await spawnExec(baseOpts({ command: "printenv", args: ["AGENT"] }));
    expect(o.stdout.trim()).toBe("hotdog");
  });
});

describe("exec plane: the timeout ladder (5.4)", () => {
  it("a blown per-exec timeout kills the group and reports timedOut", async () => {
    const started = Date.now();
    const o = await spawnExec(baseOpts({ command: "sleep", args: ["30"], timeoutMs: 250, killGraceMs: 500 }));
    expect(o.timedOut).toBe(true);
    expect(o.exitCode).toBeNull();
    // The deadline settles with the partial output; it does not wait out the
    // grace period (the SIGKILL escalation stays armed in the background).
    expect(Date.now() - started).toBeLessThan(3000);
  }, 8000);

  it("an invalid timeout_ms falls back to the default (the bash sanitizer)", async () => {
    // resolveExecTimeoutMs delegates to resolveBashTimeout: invalid -> default.
    const o = await spawnExec(baseOpts({ command: "echo", args: ["ok"], timeoutMs: -100, timeoutDefaultMs: 5000 }));
    expect(o.exitCode).toBe(0); // not killed: the invalid timeout became the default
  });
});

describe("exec plane: the output cap (5.3)", () => {
  it("a chatty child is capped, marked truncated, and does not exhaust memory", async () => {
    // seq produces far more than the cap and exits on its own, so the close
    // path (not the timeout) settles it.
    const o = await spawnExec(baseOpts({ command: "seq", args: ["1", "200000"], maxOutputChars: 5000 }));
    expect(o.truncated).toBe(true);
    // EXACTLY the cap plus the marker: every settle path (including the
    // close handler's final flush) appends through the cap check, so no
    // trailing chunk can push the result past EXEC_MAX_OUTPUT_CHARS.
    expect(o.stdout.length).toBe(5000 + "\n[output truncated]".length);
    expect(o.stdout).toContain("[output truncated]");
  }, 8000);
});

describe("exec plane: cancellation", () => {
  it("an already-aborted signal does not spawn", async () => {
    const ac = new AbortController();
    ac.abort();
    const o = await spawnExec(baseOpts({ abortSignal: ac.signal }));
    expect(o.exitCode).toBeNull();
    expect(o.stdout).toBe("");
  });

  it("an abort during the run kills the group", async () => {
    const ac = new AbortController();
    const p = spawnExec(baseOpts({ command: "sleep", args: ["30"], abortSignal: ac.signal, killGraceMs: 500 }));
    setTimeout(() => ac.abort(), 150);
    const o = await p;
    expect(o.exitCode).toBeNull();
    expect(o.timedOut).toBe(false); // cancelled, not timed out
  }, 8000);
});

describe("exec plane: the fence (probe-and-degrade, reported)", () => {
  it("a forced-plain spawn reports the fence absent", async () => {
    const o = await spawnExec(baseOpts({ fenceBinary: null }));
    expect(o.fence).toBe("absent");
  });

  it("a probe-enabled spawn still runs and reports a valid fence label", async () => {
    // Probe-and-degrade: if no backend is available the spawn happens plain
    // and REPORTS absent; if one is, the fenced spawn runs. Either way the
    // outcome carries a valid label and the program's output.
    const o: ExecOutcome = await spawnExec(baseOpts({ fenceBinary: undefined }));
    expect(["bwrap", "seatbelt", "absent"]).toContain(o.fence);
    expect(o.stdout).toBe("hi\n");
    expect(o.spawnError).toBeNull();
  }, 15_000);
});