// codemode bridge, cap + teardown half of the dispatch family (split from
// codemode-bridge.test.ts): the MAX_INNER_CALLS-call cap and its accounting,
// end-of-script cancellation of live calls, and kill-mid-frame journal
// durability. These are the fsync-heavy pins -- one real child, one real
// journal line fsync'd per dispatched call.

import {
  describe,
  expect,
  it,
} from "bun:test";
import {
  CodemodeBridge,
} from "@experimental/codemode/bridge.ts";
import {
  readRunJournal,
} from "@experimental/codemode/journal.ts";
import {
  assembleRunResult,
} from "@experimental/codemode/tool.ts";
import {
  MAX_INNER_CALLS,
} from "@experimental/codemode/options.ts";
import {
  mountCodemodeDataDir,
  freshState,
  makeSeam,
} from "../fixtures/codemode-bridge.ts";

mountCodemodeDataDir();

const bridge = new CodemodeBridge();

describe("codemode bridge dispatch (B3 §3.4)", () => {
  it(`the ${MAX_INNER_CALLS} cap ERRORS the call (not silently) and store/load never consume the budget`, async () => {
    const state = freshState();
    const outcome = await bridge.run({
      code: [
        "const results = [];",
        `for (let i = 0; i < ${MAX_INNER_CALLS + 3}; i++) {`,
        "  results.push(await tools.echo({ i }).then(() => 'ok', (e) => 'err:' + e.message));",
        "}",
        // Meta budget is about PIPELINE cost: after the call cap trips,
        // store/load still round-trip fine.
        'await store("after-cap", { ok: 1 });',
        'const back = await load("after-cap");',
        "return JSON.stringify({ results, back, over: results.filter(r => r.startsWith('err:')).length, ok: results.filter(r => r === 'ok').length });",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 30_000,
      dispatch: makeSeam(state),
    });
    expect(outcome.error).toBeNull();
    const got = JSON.parse(String(outcome.value)) as {
      results: string[];
      back: { ok: number };
      over: number;
      ok: number;
    };
    expect(got.ok).toBe(MAX_INNER_CALLS);
    expect(got.over).toBe(3);
    expect(got.results[MAX_INNER_CALLS]).toContain("inner call limit reached");
    expect(got.back).toEqual({ ok: 1 });
    // The host saw exactly the capped number of PIPELINE calls.
    expect(state.calls).toHaveLength(MAX_INNER_CALLS);
    expect(outcome.digest).toHaveLength(MAX_INNER_CALLS);
    // fsync-heavy: over bun's 5s default under --parallel; bridge's 30s stays the cap.
  }, 35_000);

  it("callsRemaining(): full when unused, charges at call time, floors at 0; the cap error names applied-vs-limit", async () => {
    const state = freshState();
    const outcome = await bridge.run({
      code: [
        "const seen = [callsRemaining()];", // full budget, nothing spent
        "await tools.echo({ msg: 1 });",
        "seen.push(callsRemaining());", // one less
        "const inflight = tools.echo({ msg: 2 });", // in-flight counts immediately
        "seen.push(callsRemaining());",
        "await inflight;",
        `for (let i = 0; i < ${MAX_INNER_CALLS} - 2; i++) await tools.echo({ i });`,
        "seen.push(callsRemaining());", // spent exactly
        "let over = '';",
        "try { await tools.echo({ over: 1 }); } catch (e) { over = e.message; }",
        "seen.push(callsRemaining());", // floored at 0, never negative
        "return JSON.stringify({ seen, over });",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 30_000,
      dispatch: makeSeam(state),
    });
    expect(outcome.error).toBeNull();
    const got = JSON.parse(String(outcome.value)) as { seen: number[]; over: string };
    expect(got.seen).toEqual([
      MAX_INNER_CALLS,
      MAX_INNER_CALLS - 1,
      MAX_INNER_CALLS - 2,
      0,
      0,
    ]);
    // The hard limit still fires, and the message counts applied vs limit.
    expect(got.over).toContain("inner call limit reached");
    expect(got.over).toContain(`${MAX_INNER_CALLS} applied of ${MAX_INNER_CALLS} per script`);
    // The over-cap attempt never reached the pipeline.
    expect(state.calls).toHaveLength(MAX_INNER_CALLS);
    expect(outcome.digest).toHaveLength(MAX_INNER_CALLS);
  }, 35_000);


  it("calls still running when the script ends are cancelled and the digest says so", async () => {
    const state = freshState();
    const outcome = await bridge.run({
      // slow STARTS (200ms of slack), then the script ends without
      // awaiting it: the in-flight dispatch must catch the cancellation.
      code: 'tools.slow({}); await new Promise((r) => setTimeout(r, 200)); return "ended-without-awaiting";',
      toolNames: ["slow"],
      timeoutMs: 30_000,
      dispatch: makeSeam(state),
    });
    expect(outcome.ok).toBe(true); // the script itself completed
    expect(state.calls).toHaveLength(1);
    expect(outcome.digest).toHaveLength(1);
    expect(outcome.digest[0]!.status).toBe("cancelled");
    const assembled = assembleRunResult(outcome, 40_000);
    expect(assembled.output).toContain("Tool calls (host-recorded):");
    expect(assembled.output).toMatch(/slow\(.*\)\(cancelled\)/);
    await new Promise((r) => setTimeout(r, 100)); // let the abort land
    expect(state.seenAborted).toBe(true); // the in-flight pipeline call got the signal
  });

  it("a child killed mid-frame leaves a started-not-answered journal line", async () => {
    const state = freshState();
    const outcome = await bridge.run({
      code: 'tools.stuck({ job: "long" }); await new Promise((r) => setTimeout(r, 5000)); return "never";',
      toolNames: ["stuck"],
      timeoutMs: 500, // killed while the dispatch is stuck
      dispatch: makeSeam(state),
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.killed).toBe(true);
    expect(outcome.digest[0]!.status).toBe("cancelled");
    const lines = await readRunJournal(outcome.runDir);
    const started = lines.filter((l) => l.ev === "call_started");
    expect(started).toHaveLength(1);
    expect(started[0]!.name).toBe("stuck");
    // The late answer cannot arrive into a closed journal: at read time the
    // durable record says started, and NOT answered.
    expect(lines.some((l) => l.ev === "call_answered")).toBe(false);
    const assembled = assembleRunResult(outcome, 40_000);
    expect(assembled.output).toContain(
      "Tool calls made before the failure (they are not undone): stuck(cancelled)",
    );
  });
});
