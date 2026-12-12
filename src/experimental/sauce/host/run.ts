// sauce P2: the end-to-end runner -- the prototype's "one tool result" path
// (open item 4). Parse -> evaluate against the broker's command table ->
// mediated operations -> the assembled result in codemode's shape (header,
// output block, host-recorded digest), with the full output bytes in the run
// journal so the elision marker has somewhere to point.
//
// This is the P2 slice of the pipeline; P3's tool def (the model-facing
// `sauce` tool) wraps this same entry. The journal is opened here (a run dir
// under the data dir) unless the caller injects one -- tests inject a tmp
// dir; production mints a fresh run id.

import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Workspace } from "@utils/workspace.ts";
import type { ApprovalRules } from "@utils/approvals/rules.ts";
import { execFenceBackend } from "@utils/exec-plan.ts";
import { parse } from "../parser.ts";
import { SauceParseError, type Pos, type Program, type Stmt } from "../ast.ts";
import { runAsync } from "../evaluator.ts";
import type { SauceLimits } from "../limits.ts";
import { SauceBytes, type SauceValue } from "../value.ts";
import { OUTPUT_KEEP_CHARS } from "../options.ts";
import { RUN_JOURNAL_FILE, SauceJournal, newRunId, runDirFor } from "./journal.ts";
import { readSessionCwd, writeSessionCwd } from "./cwd-state.ts";
import { SauceBroker, type SauceBrokerOptions } from "./broker.ts";
import { brokerCommands, externalExecCommand } from "./commands.ts";
import { assembleRunResult, type SauceRunOutcome } from "./digest.ts";

export interface RunSauceOptions {
  workspace: Workspace;
  /** The session's compiled rule-set. */
  rules: ApprovalRules;
  /** Ruling B (owner, 2026-12-11): the harness SESSION identity (the tool
   *  wiring passes the agent's sessionId). With a key, the run's cd state
   *  persists across calls: `cd` in one call changes the start cwd of the
   *  next call in the same session, and the persisted cwd is re-resolved
   *  against the workspace on entry (a stale/broken entry falls back to the
   *  root -- persistence never bypasses resolveSafe). Absent = no
   *  persistence: every call starts at the workspace root (the pre-ruling
   *  behavior). */
  sessionKey?: string;
  /** Injected run dir (tests); production mints one under the data dir. */
  runDir?: string;
  /** Injected journal (tests); opened from runDir otherwise, closed here. */
  journal?: SauceJournal;
  /** Run-scoped cancellation. */
  abortSignal?: AbortSignal;
  /** Wall deadline request in ms (5.4; clamped). */
  deadlineMs?: number;
  limits?: Partial<SauceLimits>;
  /** Broker option passthrough (exec knobs, env gate, fence, ask, tools). */
  broker?: Partial<SauceBrokerOptions>;
  /** Output characters kept before elision (5.3). */
  maxOutputChars?: number;
}

export interface SauceRun {
  ok: boolean;
  /** The assembled one-tool-result text (header + output block + digest). */
  result: string;
  error: string | null;
  hint: string | null;
  runId: string;
  journalPath: string;
  steps: number;
}

export async function runSauce(source: string, opts: RunSauceOptions): Promise<SauceRun> {
  const runId = opts.runDir !== undefined ? basename(opts.runDir) : newRunId();
  const runDir = opts.runDir ?? runDirFor(runId);
  const openedJournal = opts.journal === undefined;
  const journal = opts.journal ?? (await SauceJournal.open(runDir));
  const journalPath = join(runDir, RUN_JOURNAL_FILE);
  const scratch = join(runDir, "scratch");
  // The run's output budget: the same number the assembled result elides
  // against and the journaled final value is capped at (M3).
  const outputBudget = opts.maxOutputChars ?? OUTPUT_KEEP_CHARS;
  await mkdir(scratch, { recursive: true });

  // Ruling B: the session's persisted cd state, re-resolved against the
  // workspace ON ENTRY -- a stale or broken entry (the workspace changed
  // under the session) falls back to the root, so persistence never inherits
  // a broken cwd and never bypasses resolveSafe. No session key: no
  // persistence, the pre-ruling behavior.
  let initialCwd: string | undefined;
  if (opts.sessionKey !== undefined) {
    const stored = readSessionCwd(opts.sessionKey);
    if (stored !== undefined) {
      try {
        initialCwd = opts.workspace.resolveSafe(stored);
      } catch {
        initialCwd = undefined; // broken entry: the run starts at the root
      }
    }
  }

  const brokerOpts: SauceBrokerOptions = {
    workspace: opts.workspace,
    rules: opts.rules,
    journal,
    runId,
    scratch,
    ...(initialCwd !== undefined ? { initialCwd } : {}),
    ...(opts.broker ?? {}),
  };
  const broker = new SauceBroker(brokerOpts);
  const commands = brokerCommands(broker);

  await journal
    .append({
      ev: "run_started",
      runId,
      root: opts.workspace.root,
      fence: brokerOpts.fenceBinary === null ? "absent" : (execFenceBackend() ?? "absent"),
      max_ops: brokerOpts.maxOps ?? 255,
    })
    .catch(() => {});

  const started = Date.now();
  let outcome: SauceRunOutcome;
  let steps = 0;
  try {
    const program = parse(source);
    const run = await runAsync(program, {
      commands,
      external: externalExecCommand(broker),
      limits: opts.limits,
      deadlineMs: opts.deadlineMs,
    });
    steps = run.steps;
    const elapsedMs = Date.now() - started;
    let output = renderValue(run.value);
    // Auto-print: a program that ends with nothing (a loop, a bare `cd`, an
    // untaken `if`) would come back as a header and a digest and no answer.
    // The trace stands in for it.
    if (run.ok && output === "") output = renderAutoPrint(source, program, run.trace);
    // The full output bytes land in the journal; the assembled result's
    // elision marker points here (codemode's "full bytes: <journalPath>").
    // M3: the journaled value is capped at the run's output budget -- the
    // worst case was one awaited ~64 MB single-line append with fsync.
    await journal
      .append({
        ev: "output",
        runId,
        ok: run.ok,
        output: capJournalOutput(output, outputBudget),
        error: run.error?.message ?? null,
      })
      .catch(() => {});
    outcome = {
      ok: run.ok,
      output,
      error: run.error?.message ?? null,
      hint: run.error?.hint ?? null,
      elapsedMs,
      fence: brokerOpts.fenceBinary === null ? "absent" : (execFenceBackend() ?? "absent"),
      journalPath,
      digest: broker.getDigest(),
      digestDropped: 0,
    };
  } catch (e) {
    const elapsedMs = Date.now() - started;
    const message = e instanceof SauceParseError ? e.message : `(sauce) ${(e as Error).message}`;
    outcome = {
      ok: false,
      output: "",
      error: message,
      hint: e instanceof SauceParseError ? (e.info.hint ?? null) : null,
      elapsedMs,
      fence: brokerOpts.fenceBinary === null ? "absent" : (execFenceBackend() ?? "absent"),
      journalPath,
      digest: broker.getDigest(),
      digestDropped: 0,
    };
  }

  // Ruling B: persist this run's cd state for the next call in the same
  // session. The broker's #cwd only ever moves on a SUCCESSFUL cd (a refusal
  // precedes the move), so a failed cd cannot poison the next call -- and a
  // parse failure never reached a cd at all (its write-back is a no-op on
  // the entry the run started from).
  if (opts.sessionKey !== undefined) writeSessionCwd(opts.sessionKey, broker.cwd);

  await journal
    .append({
      ev: "run_finished",
      runId,
      ok: outcome.ok,
      error: outcome.error,
      steps,
      elapsed_ms: outcome.elapsedMs,
      ops: broker.opCount,
    })
    .catch(() => {});
  if (openedJournal) await journal.close().catch(() => {});

  const assembled = assembleRunResult(outcome, outputBudget);
  return {
    ok: outcome.ok,
    result: assembled.output,
    error: assembled.error,
    hint: assembled.hint,
    runId,
    journalPath,
    steps,
  };
}

/** M3: the journaled final value, capped at the run's output budget. A
 *  program's value is bounded by the 64 MiB memory cap, and the journal
 *  fsyncs every line -- uncapped, one awaited append could be that whole
 *  budget. The marker is explicit: the line is a truncation, not the run. */
function capJournalOutput(text: string, budget: number): string {
  if (text.length <= budget) return text;
  return `${text.slice(0, budget)}\n--- [journal output truncated: ${text.length} chars, kept ${budget}] ---`;
}

/** The program's final value, rendered for the output block: a string is
 *  itself; anything else is JSON (records are data, 2.2). */
function renderValue(v: SauceValue | null): string {
  if (v === null) return "";
  if (typeof v === "string") return v;
  return JSON.stringify(toPlain(v)) ?? "";
}

/** Auto-print (`set -x` shape): a program that returned nothing shows every
 *  top-level statement's SOURCE followed by the value it produced, so an
 *  empty result still answers "what ran, and what did each step give me".
 *  Top-level only -- a traced loop body would print once per iteration. */
function renderAutoPrint(
  source: string,
  program: Program,
  trace: readonly (SauceValue | null)[],
): string {
  const spans = statementSpans(source, program);
  const out = ["--- [auto-print: the program returned no value; each statement and its result] ---"];
  for (let i = 0; i < spans.length; i++) {
    out.push(`+ ${spans[i]}`, `= ${renderTraceValue(trace[i])}`);
  }
  return out.join("\n");
}

/** Each top-level statement's source text. Consecutive statement starts
 *  partition the source, so a statement's slice runs from its own first token
 *  to the next statement's first token (EOF for the last); the separators,
 *  comments and trailing newlines that ride along are trimmed. A pipeline
 *  statement carries no pos of its own -- its first term's is the
 *  statement's. */
function statementSpans(source: string, program: Program): string[] {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") lineStarts.push(i + 1);
  }
  const offsetOf = (p: Pos): number => (lineStarts[p.line - 1] ?? 0) + p.col - 1;
  const starts = program.statements.map((s) => offsetOf(statementPos(s)));
  // A trailing ';' is a separator, not part of the statement (a quoted word
  // cannot end the slice: its closing quote does).
  return starts.map((start, i) =>
    source.slice(start, i + 1 < starts.length ? starts[i + 1]! : source.length).replace(/[;\s]+$/, ""),
  );
}

function statementPos(s: Stmt): Pos {
  return s.kind === "pipeline" ? s.terms[0]!.pos : s.pos;
}

/** A traced value, rendered where an empty line would be ambiguous: null says
 *  null, an empty string says `""`. */
function renderTraceValue(v: SauceValue | null | undefined): string {
  if (v === null || v === undefined) return "null";
  if (v === "") return '""';
  return renderValue(v);
}

function toPlain(v: SauceValue): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [k, toPlain(val)]));
  if (v instanceof SauceBytes) return `[${v.data.length} bytes]`;
  if (Array.isArray(v)) return v.map(toPlain);
  return v;
}