// House-rule lint: Session-log write ordering (AGENTS.md).
//
// Quoted rule (AGENTS.md, "Session-log write ordering"):
//   "Hook handlers and helpers that append to the session log must reach
//    their queue call (`queuedAppend`/`queuedFsyncAppend`, directly or
//    through a local append helper) before their first suspending `await`:
//    dispatch order equals handler-entry order and the per-path write queue
//    maps enqueue order to file order, so an append delayed past an await
//    lands below a later dispatch's records. Exemptions the rule relies on:
//    terminating guards (`if (...) { await ...; return; }`) never reach the
//    continuation, and an `await` ON an enqueue call does not suspend before
//    enqueuing. Pinned by `tests/lints/hook-append-order.test.ts`; the
//    runtime canary (dispatch stamps from the hook bus compared in
//    `record-count.ts`) warns loudly if a violation ever ships anyway."
//
// What is flagged (scanner: ./scanners/hook-append-order.ts):
//   Over files that CALL the write queue: each extracted function region
//   that enqueues (directly, or for hook entries, via a transitively
//   enqueue-bearing local helper), the statement-ordered walk marks a
//   SUSPENDING await anywhere on the live path and flags every enqueue call
//   reached after it. Enqueue calls inside an awaited expression are checked
//   against the PRE-await state -- they evaluate before the suspension,
//   which is exactly the `await enq(...)` durability shape -- and then the
//   await suspends. Blocks whose last statement is return/throw contribute
//   their awaits only to paths that leave, so early-return guards (the
//   TURN_START shape) never poison the continuation; a non-terminating arm's
//   awaits do (correctly: on that path they really suspend first).
//
// Deliberate pattern narrowing (known ceilings):
//   - Enqueues outside any extracted function (module bootstrap) are not
//     ordered: they are not hook-dispatch writes (fixtures/exempt/bootsync).
//   - Enqueues inside anonymous callbacks (`() => enq()`) are not ordered:
//     callback deferral semantics vary; none exist in the writer today.
//   - switch bodies, for/while HEADERS, and object literals are skipped --
//     the writer file carries no enqueue in these shapes; enqueues inside a
//     LOOP BODY are ordered (iteration N+1 really follows iteration N).
//   - await-expression classification is textual (the awaited text either
//     contains an enqueue call or it does not); `await foo(await enq())`
//     nests wrong-side-safe (the inner check still fires).
//   - Detection is name-based on the queue API: a file writing the session
//     log with raw fs calls bypasses this lint entirely -- that bypass is
//     itself out of the rule (single-writer doctrine, see record-count.ts).
//   - The runtime canary (hooks.ts stamp -> record-count noteEnqueueSeq)
//     catches at runtime what a ceiling could hide statically.
//
// Baseline: tests/lints/baselines/hook-append-order.json (shrink-only; the
// writer is compliant today, so the file is an empty array by intent).

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { compareViolations, loadBaseline } from "./harness.ts";
import { scanHookAppendOrder } from "./scanners/hook-append-order.ts";

export { scanHookAppendOrder } from "./scanners/hook-append-order.ts";

const REPO = join(import.meta.dir, "../..");
const BASELINE_REL = "tests/lints/baselines/hook-append-order.json";

describe("lint: session-log write ordering (AGENTS.md)", () => {
  const FIX = join(import.meta.dir, "fixtures", "hook-append-order");

  it("self-test: detection fires on planted violations (direct + helper)", () => {
    const found = scanHookAppendOrder(join(FIX, "bad"));
    expect(found).toHaveLength(2);
    expect(JSON.stringify(found)).toContain("queuedFsyncAppend");
    expect(JSON.stringify(found)).toContain("appendEnd");
  });

  it("self-test: compliant shapes pass (awaited enqueue, guard awaits, ternary, atomic block)", () => {
    expect(scanHookAppendOrder(join(FIX, "clean"))).toEqual([]);
  });

  it("self-test: exempt shapes pass (non-user file, module-level bootstrap write)", () => {
    expect(scanHookAppendOrder(join(FIX, "exempt"))).toEqual([]);
  });

  it("repo scan matches the committed baseline (shrink-only)", () => {
    const violations = scanHookAppendOrder(REPO);
    const failure = compareViolations(violations, loadBaseline(join(REPO, BASELINE_REL)), BASELINE_REL);
    expect(failure).toBeNull();
  });
});
