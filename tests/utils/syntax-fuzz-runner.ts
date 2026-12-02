// Worker-side runner for the syntax tokenizer fuzz (syntax-fuzz.test.ts).
//
// Why a worker: a synchronous infinite loop in a tokenizer can NEVER fail an
// in-process test -- it wedges the runner instead. The matrix therefore runs
// here, under the parent's idle watchdog: a `start` message precedes every case,
// so when a grammar stops returning, the parent names the culprit case, kills
// this worker, and the suite goes red instead of hanging.
//
// Per-case invariants (the registry contract, src/utils/syntax/index.ts): no
// throw, no empty runs, and concatenating every run's text reproduces the input
// exactly. `poison` is the self-test channel the parent uses to prove each
// failure class is actually detected: it registers a malicious tokenizer for
// one lang, and the planted failure must surface in that lang's cases.

// The worker does not inherit the bunfig [test] preload, and the fuzz matrix
// needs every scanner registered synchronously: this worker entry rides the
// eager registration sibling, same as the node CLI sinks.
import "@utils/syntax/all.ts";
import { getTokenizer, registerTokenizer, type SyntaxRun } from "@utils/syntax/index.ts";

declare const self: Worker;

export interface FuzzCase {
  lang: string;
  text: string;
}

export type PoisonMode = "hang" | "lossy" | "empty-run";

export interface PoisonSpec {
  lang: string;
  mode: PoisonMode;
}

type Request = { cases: FuzzCase[]; poison?: PoisonSpec };
type Reply =
  | { p: "start"; i: number }
  | { p: "fail"; i: number; why: string }
  | { p: "end" };

const post = (m: Reply): void => {
  self.postMessage(m);
};

/** The planted scanners for the watchdog self-tests: each is exactly one
 * documented failure class, nothing else. */
function poisonTokenizer(mode: PoisonMode): (text: string) => SyntaxRun[] {
  if (mode === "hang") {
    return (text: string): SyntaxRun[] => {
      let s = text.length; // touch the input so the spin is not dead code
      while (true) s = (s + 1) % 7; // a zero-advance scanner step, forever
    };
  }
  if (mode === "lossy") {
    // Drops the first unit: reassembly must catch it at offset 0.
    return (text: string): SyntaxRun[] => [{ type: "code", text: text.slice(1) }];
  }
  // "empty-run": correct text plus a zero-length run that must never ship.
  return (text: string): SyntaxRun[] => [
    { type: "code", text },
    { type: "code", text: "" },
  ];
}

/** One case's verdict: null when the tokenizer upheld the contract. */
function checkCase(c: FuzzCase): string | null {
  const tok = getTokenizer(c.lang);
  if (!tok) return "no tokenizer registered";
  let runs: SyntaxRun[];
  try {
    runs = tok(c.text);
  } catch (e) {
    return `threw: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (runs.length === 0) return c.text.length > 0 ? "empty runs for non-empty input" : null;
  for (const r of runs) {
    if (r.text === "") return "empty run in output";
  }
  let joined = "";
  for (const r of runs) joined += r.text;
  if (joined === c.text) return null;
  let off = 0;
  const lim = Math.min(joined.length, c.text.length);
  while (off < lim && joined[off] === c.text[off]) off++;
  const win = (s: string): string => JSON.stringify(s.slice(off, off + 16));
  return `reassembly mismatch at ${off}: in=${win(c.text)} out=${win(joined)} (input ${c.text.length} units, output ${joined.length})`;
}

self.onmessage = (ev: MessageEvent): void => {
  const { cases, poison } = ev.data as Request;
  if (poison) registerTokenizer(poison.lang, poisonTokenizer(poison.mode));
  for (let i = 0; i < cases.length; i++) {
    post({ p: "start", i });
    const why = checkCase(cases[i]!);
    if (why) post({ p: "fail", i, why });
  }
  post({ p: "end" });
};
