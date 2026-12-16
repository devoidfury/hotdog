// user-gate: tool-call approvals, ABOVE the spawn boundary.
//
// One TOOL_CALL hook: decide -> (session memo) -> ask -> allow (no opinion,
// no verdict adopted) or block.
// This decides whether a call runs at all -- once a process is spawned there is no mediation inside it.
// This is NOT enforcement: the bash triage it builds on has a documented bail list, and the answer to
// "can a determined model get around this?" is yes.
//
// Fail-closed: no seam, a non-interactive UI, a throwing/rejecting prompt, an abort, or an empty
// answer all become an explicit block carrying the reason and the config line that would have allowed it.
// The handler never throws (TOOL_CALL pipeline is failOnError, throwing would surface as an execution error instead of a clean denial).
//
// Prompts are queued one-at-a-time PER SESSION: parallel tool calls of one session ask in turn,
// so only one question per session is ever live; an unattended hold in one session no longer
// stalls another session's approvals behind it.
//
// "Always allow" is a per-session memo (tool + required target values, keyed by
// payload.agent.sessionId; listable and revocable over ui-rpc) plus a printed
// config line. "Allow and save rule" is the one answer that DOES write config:
// the suggested rule appends to userGate.allow through the panel's own write
// chain plus the live prepare/apply transaction (persist.ts), and only when
// the rule is safe to persist.
//
// enabled:false (or missing): loads nothing. The gate enforces nothing unless it is on.

import { HOOKS, type GateAction } from "@core/hooks.ts";
import { canonEqual, registerConfigApplyHook } from "@core/config/apply-hooks.ts";
import path from "node:path";
import {
  CoreContext,
  ExtensionInstance,
  getExtensionConfig,
} from "@core/extensions/types.ts";
import type { HookPayloads } from "@core/extensions/types.ts";
import { unansweredReason, type QuestionDef, type QuestionSeam } from "@core/context/input.ts";
import { formatError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import {
  decide,
  type ApprovalCall,
  type ApprovalDecision,
  type ApprovalRules,
  type ResolvedUserGateConfig,
} from "@utils/approvals/rules.ts";
import {
  ACCESS_SUBPATH,
  resolveAccessRules,
  type AccessFinding,
  type AccessResolution,
} from "@utils/approvals/access.ts";
import { extractTargets, resolveShellCall, suggestRuleLine } from "@utils/approvals/index.ts";
import type { ToolDisplaySpec } from "@core/extensions/tool-registry.ts";
import { resolveCliDiff, renderCliDiff } from "@utils/cli/diff-render.ts";
import { spoofSafe } from "@utils/spoof.ts";
import { ABORTED, raceAbort } from "@utils/promise.ts";
import { saveApprovalRule, saveCandidates } from "./persist.ts";

type ToolCallPayload = HookPayloads["tool:call"];

/** The question-tool seam: the one route from an extension to the human. */
type InputLike = QuestionSeam;

const ANSWER_KEY = "approve";
const OPTIONS = ["allow once", "allow for session", "deny", "cancel turn"];
/** The fourth answer, inserted after "allow for session" only when a safe
 *  rule can be persisted (see persist.ts's saveCandidates). */
const SAVE_OPTION = "allow and save rule";
/** The session log's bounded target echoes: the approval row is an index into
 *  the call, and the full bytes already ride the call's own rows. The PROMPT
 *  shows everything (see approvalPromptText); display truncation here only. */
const MAX_TARGET_ECHO = 200;

/** How the human answered an ask. */
type AskOutcome =
  /** `viaGrant`: the slot's post-acquire re-check found a grant that landed while queued. */
  | {
      action: "allow";
      session: boolean;
      viaGrant?: boolean;
      /** Chose "allow and save rule"; the entries ran through saveApprovalRule. */
      save?: boolean;
      /** The entries landed in the file (live or restart-bound -- the notices say). */
      saved?: boolean;
      savedPath?: string;
      /** Non-null when the save did not fully land; the call still ran. */
      saveError?: string;
    }
  /** `reattemptHint` false drops the "Do not re-attempt it." line (no human veto was cast). */
  | { action: "deny"; reason: string; reattemptHint?: boolean };

/** Sentinel the gate timer races in with when the human window closes. */
const EXPIRED: unique symbol = Symbol("approval-window-expired");

/** One visible "allow for session" memo: key + grant time (epoch ms). */
export interface SessionGrantRow {
  key: string;
  addedAt: number;
}

/**
 * List/revoke surface for the in-memory session grants. Precedence: decide()
 * runs BEFORE the memo, so a live deny already binds and a saved allow already
 * covers -- revoking removes prompt suppression only, never retroactively.
 */
export interface UserGateGrantsService {
  list(): Array<{ sessionId: string; grants: SessionGrantRow[] }>;
  /** Drop one memo (key) or a whole session's set; returns how many went. */
  revoke(sessionId: string, key?: string): number;
}

/** Registry name for the grants surface (ui-rpc status/revoke consume it;
 *  same handshake shape as the subagents' TASK_MANAGER_SERVICE). */
export const USER_GATE_GRANTS_SERVICE = "userGate.grants";

/**
 * One at-a-time prompt lane PER session (a held approval in session A must
 * not stall session B behind it, as the old process-global tail did). No
 * session id -> one shared fallback lane. SESSION_END drops dead lanes.
 */
const queueTails = new Map<string, Promise<unknown>>();
let fallbackTail: Promise<unknown> = Promise.resolve();

export function enqueuePrompt<T>(sessionId: string | null, task: () => Promise<T>): Promise<T> {
  const prev = sessionId === null ? fallbackTail : (queueTails.get(sessionId) ?? Promise.resolve());
  const run = prev.then(task, task);
  const guard = run.catch(() => {}); // a failed ask must not poison the lane
  if (sessionId === null) fallbackTail = guard;
  else queueTails.set(sessionId, guard);
  return run;
}

/** Parse the call's JSON arguments; a bail reason on anything else. */
function parseToolArgs(
  input: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (e) {
    return { ok: false, reason: `tool arguments are not valid JSON (${formatError(e)})` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "tool arguments are not a JSON object" };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

/**
 * Key for the session memo: the tool plus EVERY extracted value. Deliberately
 * stricter than "the values that needed allowing" -- an allow for
 * `git status` must not silently cover `git push origin main` just because
 * both are covered by one `bash.cmd=git` rule. A call carrying an
 * `envelopeKey` keys on it instead: the consent covered the whole argument
 * envelope, so any envelope change -- even one that leaves every matched
 * target standing -- is a new ask.
 */
function memoKey(call: ApprovalCall): string {
  if (call.envelopeKey !== undefined) return `${call.tool}\u0000${call.envelopeKey}`;
  const parts = call.targets.map((t) => `${t.param}=${t.value}`).sort();
  return `${call.tool}\u0000${parts.join("\u0001")}`;
}

/** The args block, whole: every value verbatim (multi-line strings included,
 * nested values as raw JSON). The shared summarizeToolArgs fold exists so a
 * transcript ROW stays one line; a consent prompt is the human's only look at
 * what they are agreeing to, so it gets the bytes instead of the fold. */
function fullArgEcho(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

/** The args block when the prompt already carries a diff: the diff parts' OWN
 *  string args drop out (their bytes are the block below, and echoing a 4 KB
 *  oldString twice buries the question it belongs to); what remains -- the
 *  path, the flags, an `LD_PRELOAD=` the diff never shows -- is echoed whole. */
function diffArgEcho(args: Record<string, unknown>, display: ToolDisplaySpec[]): string {
  const rest = { ...args };
  for (const spec of display) {
    if (spec.kind !== "diff") continue;
    for (const key of [spec.arg, spec.oldArg, spec.newArg]) {
      if (key !== undefined) delete rest[key];
    }
  }
  return fullArgEcho(rest);
}

/**
 * The header line for a call dispatched from inside another running call
 * (the nested-call entry attributes every inner call to its parent): an
 * inner call arrives with no model turn behind it, and the human must see
 * WHERE it came from before approving. The parent's tool name resolves from
 * the context's tool_calls when the parent call is there (a model-issued
 * parent always is); otherwise the attribution rides the id alone.
 */
function parentAttribution(agent: unknown, parentToolCallId: string): string {
  let name: string | null = null;
  try {
    const messages = (
      agent as {
        context?: {
          getMessages?: () => Array<{ toolCalls?: Array<{ id?: string; function?: { name?: string } }> }>;
        };
      }
    )?.context?.getMessages?.();
    for (const m of messages ?? []) {
      for (const tc of m.toolCalls ?? []) {
        if (tc?.id === parentToolCallId && tc.function?.name) {
          name = tc.function.name;
          break;
        }
      }
      if (name) break;
    }
  } catch {
    // A host whose context is unreadable: the id alone still attributes.
  }
  return name
    ? `inner call from ${name} <${parentToolCallId}>`
    : `inner call from parent call <${parentToolCallId}>`;
}

/** What the human sees: the whole call, nothing folded, and always the
 * persistence hint.
 * `diffText` is the change itself -- the block `resolveCliDiff`/`renderCliDiff`
 * compose for this call's declaration: the human approves what they can read,
 * so a declared-diff call shows the same capped block the transcript commits,
 * before the answer rather than after it. `attribution` is the parent line
 * for a dispatched inner call; like every model-authored byte it rides
 * spoofSafe at the end. */
function approvalPromptText(
  call: ApprovalCall,
  reasons: string[],
  argsEcho: string,
  diffText: string | null,
  attribution: string | null,
): string {
  // Whole, not folded: a command-position assignment (`LD_PRELOAD=…`), a flag
  // the human has never seen, or the tail of a script past some budget is
  // exactly what consent would be missing. env shadows ride despite denyOnly
  // for the same reason -- they are the payload of an otherwise clean argv0.
  const targets = call.targets
    .filter((t) => !t.denyOnly || t.param === "env")
    .map((t) => `${t.param}: ${t.value}`);
  const lines = [`Approve this tool call? (${call.tool})`];
  if (attribution) lines.push(`  ${attribution}`);
  if (argsEcho !== "") {
    lines.push(`  args: ${argsEcho}`);
  }
  if (diffText) lines.push(diffText);
  if (targets.length > 0) lines.push(`  targets: ${targets.join(" | ")}`);
  lines.push(`  why: ${reasons.join("; ")}`);
  lines.push(`  ${suggestRuleLine(call)}`);
  return spoofSafe(lines.join("\n"));
}

/**
 * Event the ask on the output bus so surfaces SEE the hold: the webui's
 * first-hold card, the session log's fsynced `question_asked` (marked
 * holdKind "approval" so replay classifies it as an approval hold), and the
 * index's awaiting_question state all ride this event (same shape the
 * question tool emits; the answered side rides questionAnswered).
 * Never throws: the prompt works without the event.
 */
function emitQuestionEvent(agent: unknown, toolCallId: string, question: QuestionDef): void {
  const emit = (agent as { emitOutput?: (name: string, data: Record<string, unknown>) => void } | null | undefined)
    ?.emitOutput;
  if (typeof emit !== "function") return;
  try {
    emit.call(agent, "question", {
      questions: [question],
      holdKind: "approval",
      ...(typeof toolCallId === "string" && toolCallId !== "" ? { toolCallId } : {}),
    });
  } catch {
    // A surface that cannot take the event still gets the seam-rendered prompt.
  }
}

/** The journal's bounded target echoes: the row is an index into the call, and
 *  the call's own rows carry its bytes. Truncation is display-only; rule
 *  matching and the memo key keep full values. env shadows ride despite
 *  denyOnly -- they are the payload of an otherwise clean argv0. */
function journalTargets(call: ApprovalCall): string[] {
  return call.targets
    .filter((t) => !t.denyOnly || t.param === "env")
    .slice(0, 6)
    .map((t) =>
      `${t.param}: ${t.value.length > MAX_TARGET_ECHO ? `${t.value.slice(0, MAX_TARGET_ECHO)}…` : t.value}`,
    );
}

/**
 * Journal one verdict (OUTPUT_EVENT.APPROVAL): block, human allow
 * (scope once/session/persisted), or grant-suppressed allow. Joins the ask
 * by toolCallId. Silent auto-allows journal nothing -- a row per call would
 * bury the audit trail. Never throws: the verdict stands regardless.
 */
function emitApprovalVerdict(
  agent: unknown,
  ev: {
    toolCallId: string;
    tool: string;
    targets: string[];
    provenance: string;
    verdict: "allow" | "deny";
    reason: string;
    scope?: "once" | "session" | "persisted";
  },
): void {
  const emit = (agent as { emitOutput?: (name: string, data: Record<string, unknown>) => void } | null | undefined)
    ?.emitOutput;
  if (typeof emit !== "function") return;
  try {
    emit.call(agent, "approval", { ...ev });
  } catch {
    // Same posture as emitQuestionEvent: the verdict stands regardless.
  }
}

/** The real turn interrupt (the write; runSignal only reads). agent.cancel()
 *  is what the websocket and ui-rpc interrupt paths converge on; the run ends
 *  aborted, queued turns with it. Guarded: a double without cancel() still
 *  blocks the call. */
function cancelTurn(agent: unknown): void {
  try {
    (agent as { cancel?: () => void } | null | undefined)?.cancel?.();
  } catch {
    // Nothing else to do: the block below stops the call regardless.
  }
}

/** Who said so, for the verdict log: "bash.cmd=rm (builtin-dangerous)", a
 *  list of matched rules, a builtin tier, or the posture. Reads decide()'s
 *  provenance return. */
function provenanceOf(decision: ApprovalDecision, rules: ApprovalRules): string {
  // The SAFE tier vouches for a whole line, not a rule object: the marker is
  // the provenance. DANGEROUS carries its rule lines through matchedRules.
  if (decision.builtin === "safe") return "builtin safe";
  const hits = decision.matchedRules ?? [];
  if (hits.length > 0) return hits.map((r) => `${r.raw}${r.source ? ` (${r.source})` : ""}`).join(", ");
  return `posture default "${rules.default}"`;
}

/** Everything one ask needs. One bag: the ask grew past a readable
 *  positional list with the event, interrupt, and timeout. */
interface AskContext {
  call: ApprovalCall;
  reasons: string[];
  argsEcho: string;
  diffText: string | null;
  attribution: string | null;
  input: InputLike | null | undefined;
  signal: AbortSignal | null;
  /** The payload's agent: emitOutput (the QUESTION event) + cancel (turn cancel). */
  agent: unknown;
  toolCallId: string;
  /** 0 = hold forever (the pre-knob behavior). Deny-on-expiry, never allow. */
  askTimeoutSecs: number;
  /** The entries "allow and save rule" would persist; null = not offered. */
  saveCandidates: string[] | null;
}

/**
 * One ask -> one prompt -> allow/deny. Never throws: every non-allow is a deny
 * with a reason, including a UI that explodes mid-prompt.
 */
async function askUser(ctx: AskContext): Promise<AskOutcome> {
  try {
    if (ctx.signal?.aborted) return { action: "deny", reason: "cancelled before the prompt" };
    if (!ctx.input || !ctx.input.isInteractive()) {
      return { action: "deny", reason: `no interactive UI to approve ${ctx.call.tool} (${ctx.reasons.join("; ")})` };
    }

    const question: QuestionDef = {
      key: ANSWER_KEY,
      prompt: approvalPromptText(ctx.call, ctx.reasons, ctx.argsEcho, ctx.diffText, ctx.attribution),
      // The save option sits between the two allows, and only when a safe
      // vetted rule exists -- persistability was decided before the ask.
      options:
        ctx.saveCandidates && ctx.saveCandidates.length > 0
          ? ["allow once", "allow for session", SAVE_OPTION, "deny", "cancel turn"]
          : OPTIONS,
      required: true,
      default: "deny",
      // Free text is DENY WITH INSTRUCTION ("denied by user: ..."), not a
      // hole. Magic words, default-deny, and fail-closed paths unchanged.
      allowOther: true,
    };
    emitQuestionEvent(ctx.agent, ctx.toolCallId, question);

    let timer: ReturnType<typeof setTimeout> | null = null;
    // With a bounded window the seam sees a forwarded signal, not the raw
    // run signal: expiry must RELEASE the live prompt (the interactive CLI
    // holds readline takeover for as long as collectAnswers is pending),
    // not merely stop listening to its answer. The run abort forwards
    // through, so the interrupt path stays what it was. No window (the
    // default) -> the run signal passes through exactly as before.
    let seamSignal = ctx.signal;
    let detachForward: (() => void) | null = null;
    const expiry = ctx.askTimeoutSecs > 0 ? new AbortController() : null;
    if (expiry) {
      seamSignal = expiry.signal;
      if (ctx.signal) {
        if (ctx.signal.aborted) expiry.abort();
        else {
          const forward = () => expiry.abort();
          ctx.signal.addEventListener("abort", forward, { once: true });
          detachForward = () => ctx.signal!.removeEventListener("abort", forward);
        }
      }
    }
    try {
      // A prompt nobody will answer must resolve toward deny, not dangle:
      // race the run abort and, when set, the gate's own window. Whichever
      // fires first wins; on a WS surface the bridge's questionStrategy timer
      // may win the same race -- both settle toward deny, same polarity.
      const collected = raceAbort(() => ctx.input!.collectAnswers([question], seamSignal), [ctx.signal]);
      const outcome =
        ctx.askTimeoutSecs > 0
          ? await Promise.race([
              collected,
              new Promise<typeof EXPIRED>((res) => {
                timer = setTimeout(() => {
                  res(EXPIRED);
                  // Release the un-answered prompt. Its later settle is
                  // discarded: the window closing IS the deny.
                  expiry!.abort();
                }, ctx.askTimeoutSecs * 1000);
              }),
            ])
          : await collected;

      if (outcome === EXPIRED) {
        // No grant, no allow: the window closing is a deny like any other.
        return {
          action: "deny",
          reason: `approval window expired (no human answer within ${ctx.askTimeoutSecs}s)`,
        };
      }
      if (outcome === ABORTED) {
        return { action: "deny", reason: "cancelled while awaiting approval" };
      }

      // Interrupted is not denied: an input that settled WITHOUT an answer
      // (RPC EOF, worker answerer-gone) stamps the unanswered marker. "Do not
      // re-attempt it" there records a veto nobody cast -- drop it and say
      // what actually happened.
      const notAnswered = unansweredReason(outcome);
      if (notAnswered !== null) {
        return {
          action: "deny",
          reason: `no human decision (interrupted/disconnected): ${notAnswered}`,
          reattemptHint: false,
        };
      }

      const text = String((outcome as Record<string, unknown> | undefined)?.[ANSWER_KEY] ?? "").trim();
      const answer = text.toLowerCase();
      if (answer === "allow once") return { action: "allow", session: false };
      if (answer === "allow for session") return { action: "allow", session: true };
      if (answer === SAVE_OPTION) return { action: "allow", session: false, save: true };
      if (answer === "cancel turn") {
        // The human pressed the emergency brake, not the deny button: interrupt
        // the run (see cancelTurn) so the model never plans over a "denied" row.
        cancelTurn(ctx.agent);
        return { action: "deny", reason: "turn cancelled by the human at the approval prompt", reattemptHint: false };
      }
      if (answer === "deny") return { action: "deny", reason: "user denied (deny)" };
      if (answer === "") return { action: "deny", reason: "user denied (no answer)" };
      // Non-magic free text is deny with the human's words appended: the only
      // channel for "not this -- do THAT instead". Fail-closed polarity holds.
      return { action: "deny", reason: `denied by user: ${text}` };
    } finally {
      if (timer) clearTimeout(timer);
      // One listener per ask: the run signal outlives it and serves the
      // next gated call in the same run.
      detachForward?.();
    }
  } catch (e) {
    return { action: "deny", reason: `approval UI failed, denied: ${formatError(e)}` };
  }
}

function blockText(reasons: string[], hint: string | null, withReattempt = true): string {
  return [
    `Tool call blocked: ${reasons.join("; ")}`,
    ...(hint ? [hint] : []),
    ...(withReattempt
      ? ["Do not re-attempt it. Tell the user what you were trying to do and let them decide."]
      : []),
  ].join("\n");
}

/**
 * The run's abort, when there is one (null in standalone callers). Q-CANCEL-1
 * twin: prefer the run-lifetime signal the executor wires onto the tool
 * context -- interrupt() aborts it. The per-iteration runAbortController is
 * null while tools run, so a held approval can never be interrupted through
 * it; kept only as the fallback for callers with an agent but no wired ctx.
 */
function runSignal(agent: unknown, toolCtx?: { get(key: string): unknown } | null): AbortSignal | null {
  const fromCtx = toolCtx?.get("abortSignal") as AbortSignal | null | undefined;
  if (fromCtx) return fromCtx;
  const controller = (agent as { runAbortController?: AbortController | null } | null)?.runAbortController;
  return controller?.signal ?? null;
}

/** The candidate userGate block a hook should compile. The hook arguments are
 *  the generation's value at "userGate" -- the RESOLVED extension block (the
 *  re-resolve merges the resolved blocks back into the config bag), so defaults
 *  are already in it; falling back to the live accessor covers a hook fired by
 *  a host whose generation carries no block for this extension. */
function candidateBlock(next: unknown, core: CoreContext): ResolvedUserGateConfig {
  return ((next ?? getExtensionConfig<ResolvedUserGateConfig>(core, "userGate")) ??
    {}) as ResolvedUserGateConfig;
}

/** Did a write under the userGate root move anything the compiled rules read?
 *  `enabled` is deliberately NOT one of them: the boot gate owns that field
 *  (toggling it mid-run is a restart-bound decision), so an enabled-adjacent
 *  sibling write must not churn the rule set. */
function ruleFieldsMoved(previous: unknown, next: unknown): boolean {
  const pick = (v: unknown) => {
    const b = (v ?? {}) as Record<string, unknown>;
    return {
      default: b.default ?? null,
      allow: b.allow ?? null,
      ask: b.ask ?? null,
      deny: b.deny ?? null,
      accessRules: b.accessRules ?? null,
      tools: b.tools ?? null,
      shellTools: b.shellTools ?? null,
      execEnvVars: b.execEnvVars ?? null,
    };
  };
  return !canonEqual(pick(previous), pick(next));
}

/** Rule-set shape, secret-free: counts + the default posture. A summary, not a
 *  dump. shellTools and env shadows each get their own count: a new shell pattern
 *  or a list that dropped LD_PRELOAD is a posture change "same shape" would bury. */
function describeRuleSwap(before: ApprovalRules, after: ApprovalRules): string {
  const shape = (r: ApprovalRules) =>
    `default=${r.default}, ${r.allow.length} allow, ${r.ask.length} ask, ${r.deny.length} deny, ${r.tools.length} tool patterns, ${r.shellTools.length} shell patterns, ${r.execEnvVars.size} env shadows`;
  const b = shape(before);
  const a = shape(after);
  return b === a ? `same shape, rule contents changed (${a})` : `${b} -> ${a}`;
}

/** The loader's diagnostics, once per resolution: problems (a refused set, an
 *  ignored field) are errors; the inline-replaced note is a warning. */
function logAccessFindings(findings: AccessFinding[]): void {
  for (const f of findings) {
    const where = [f.file, f.field ? `(${f.field})` : undefined].filter(Boolean).join(" ");
    const pos =
      f.line !== undefined
        ? ` [line ${f.line}${f.column !== undefined ? `, column ${f.column}` : ""}]`
        : "";
    const line = `[user-gate] ${f.severity === "problem" ? "access rule set problem" : "access rule set note"}${where ? ` ${where}` : ""}${pos}: ${f.message}`;
    if (f.severity === "problem") logger.error(line);
    else logger.warn(line);
  }
}

/** Human window from a userGate block. Garbage (absent, non-finite, negative)
 *  reads as 0 = hold forever: an unreadable knob must not close windows. */
function readAskTimeout(block: unknown): number {
  const v = (block as { askTimeoutSecs?: unknown } | null | undefined)?.askTimeoutSecs;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function create(core: CoreContext): ExtensionInstance {
  const raw = getExtensionConfig<ResolvedUserGateConfig>(core, "userGate");
  // Inert unless enabled === true: no prompts, no deny enforcement, no hooks.
  // A disabled extension has no effects -- enforcement lives in the exec
  // fence and workspace.deny, not here. (A raw block with no `enabled` is a
  // hand-built test double that never resolved the schema: also hook-less.)
  if (raw.enabled !== true) return {};

  // Mutable: the config-write path swaps a freshly compiled rule set in here
  // and the handler reads it per call, so the next call sees the current file.
  // The boot fail-closed branch below is for a config that could never boot,
  // and a runtime write cannot reach it (the prepare hook refuses bad rules
  // before the store moves).

  // The access directory is fixed: <configDir>/access (the design names the
  // directory, not a knob). The rule source resolves from the block + the
  // BOOT profile: extension config does not follow runtime /profile switches
  // anywhere in the repo (applyProfile moves agent-local fields only), so a
  // per-call profile lookup here would be new machinery. A session that
  // switches profiles keeps the boot profile's access rules until restart --
  // disclosed, not silent.
  const configDir =
    typeof core.resolved?.configDir === "string" && core.resolved.configDir !== ""
      ? core.resolved.configDir
      : null;
  const accessDir = configDir !== null ? path.join(configDir, ACCESS_SUBPATH) : null;
  const bootProfile = core.resolved?.profileDef ?? null;

  function resolveAccess(block: ResolvedUserGateConfig): AccessResolution {
    return resolveAccessRules({
      block,
      accessDir,
      profileSelection: bootProfile?.accessRules,
      profileOverrides: {
        allow: bootProfile?.accessAllow,
        ask: bootProfile?.accessAsk,
        deny: bootProfile?.accessDeny,
      },
    });
  }

  const gate: {
    rules: ApprovalRules;
    askTimeoutSecs: number;
    /** The save offer is honest only while the inline block is exactly what
     *  decides (see AccessResolution.pureInline). */
    pureInline: boolean;
  } = {
    rules: undefined as unknown as ApprovalRules,
    askTimeoutSecs: readAskTimeout(raw),
    pureInline: true,
  };
  try {
    const resolution = resolveAccess(raw);
    logAccessFindings(resolution.findings);
    gate.rules = resolution.rules;
    gate.pureInline = resolution.pureInline;
  } catch (e) {
    // Malformed rule with the gate ON: fail closed. Not silently dropped,
    // not fail-open -- every call blocks until the config is fixed.
    const why = formatError(e);
    logger.error(`[user-gate] invalid userGate config: ${why}`);
    return {
      hooks: {
        [HOOKS.TOOL_CALL]: (): GateAction => ({
          action: "block",
          result: blockText([`the userGate config is invalid (${why})`], null),
        }),
      },
    };
  }

  /**
   * In-memory, dies with the process. Keyed by sessionId -> (memo-key ->
   * addedAt ms), so the grants service can list/revoke. Per-session so a
   * grant in one webui/ws session does not silence another. No session id ->
   * no memo (fail toward prompting: "allow for session" becomes "allow once").
   */
  const sessionGrants = new Map<string, Map<string, number>>();

  // The list/revoke surface (ui-rpc status + `revoke`). Precedence is the
  // interface's contract (decide before memo), restated in docs/machine-rpc.md.
  const grantsService: UserGateGrantsService = {
    list: () =>
      Array.from(sessionGrants.entries(), ([sessionId, grants]) => ({
        sessionId,
        grants: Array.from(grants, ([key, addedAt]) => ({ key, addedAt })),
      })),
    revoke: (sessionId, key) => {
      if (key === undefined) {
        const n = sessionGrants.get(sessionId)?.size ?? 0;
        sessionGrants.delete(sessionId);
        return n;
      }
      const mine = sessionGrants.get(sessionId);
      if (!mine) return 0;
      const had = mine.delete(key) ? 1 : 0;
      if (mine.size === 0) sessionGrants.delete(sessionId);
      return had;
    },
  };
  core.services?.register?.(USER_GATE_GRANTS_SERVICE, grantsService);

  /**
   * The tool's declared display parts, read through the registry like every
   * other display policy (the sink's own `display` seam is the same call).
   * Optional chain: bare core doubles in tests carry no registry, and a gate
   * that cannot see the declaration simply prompts without the diff.
   */
  const displayOf = (toolName: string): ToolDisplaySpec[] | undefined =>
    core.toolRegistry?.getMetadata(toolName)?.display;

  /** Shell descriptor via getMetadata, like the display hints (optional chain:
   *  bare doubles have no registry). Overlay/built-in resolution is in resolveShellCall. */
  const shellCallOf = (toolName: string) =>
    core.toolRegistry?.getMetadata(toolName)?.shellCall;

  const handler = async (payload: ToolCallPayload): Promise<GateAction | undefined> => {
    try {
      const parsedArgs = parseToolArgs(payload.input);
      const workspace = payload.toolCtx?.get("workspace");
      let call: ApprovalCall;
      if (!parsedArgs.ok) {
        call = { tool: payload.toolName, recognized: false, targets: [], bailReason: parsedArgs.reason };
      } else if (!workspace) {
        call = {
          tool: payload.toolName,
          recognized: false,
          targets: [],
          bailReason: "no workspace on the tool context",
        };
      } else {
        call = extractTargets(payload.toolName, parsedArgs.args, workspace, gate.rules, shellCallOf);
      }

      const decision = decide(call, gate.rules);

      if (decision.verdict === "deny") {
        logger.info(`[user-gate] deny [${provenanceOf(decision, gate.rules)}]: ${decision.reasons.join("; ")}`);
        emitApprovalVerdict(payload.agent, {
          toolCallId: payload.toolCallId,
          tool: payload.toolName,
          targets: journalTargets(call),
          provenance: provenanceOf(decision, gate.rules),
          verdict: "deny",
          reason: decision.reasons.join("; "),
        });
        // A deny rule has no in-session remedy; say so and the model stops
        // negotiating. A default-deny block DOES have one: the allow-list
        // line that would have matched (makes allowlist runs debuggable).
        const hint =
          decision.deniedBy === "default"
            ? suggestRuleLine(call)
            : "A deny rule cannot be overridden mid-run; edit userGate.deny to change that.";
        return { action: "block", result: blockText(decision.reasons, hint) };
      }

      // Allow returns NOTHING (no-opinion), matching how file-watch defers:
      // an explicit `{ action: "continue" }` is still adopted onto the
      // payload and rewrites an earlier handler's verdict record. With the
      // gate's shouldStop a returned block/handled can no longer be
      // disarmed, but the no-opinion form stays the correct allow shape --
      // the gate never claims a verdict it did not make.
      if (decision.verdict === "allow") return;

      // Resumed approval hold whose durable verdict is allow: honour that
      // verdict without re-prompting. Live deny rules already returned above,
      // so a hard veto still wins; silent auto-allows still journal nothing.
      if (payload.toolCtx?.get("durableApproval") === "allow") {
        logger.info(
          `[user-gate] allowed (durable approval): ${payload.toolName} ${call.bailReason ? "(unparsed call)" : memoKey(call).split("\u0000")[1] || "it"}`,
        );
        emitApprovalVerdict(payload.agent, {
          toolCallId: payload.toolCallId,
          tool: payload.toolName,
          targets: journalTargets(call),
          provenance: "durable approval record",
          verdict: "allow",
          scope: "once",
          reason: "a durable allow verdict from before the interruption was honoured without re-prompting",
        });
        return;
      }

      const key = memoKey(call);
      const rawSessionId = (payload.agent as { sessionId?: unknown } | undefined)?.sessionId;
      const grantKey = typeof rawSessionId === "string" ? rawSessionId : null;
      const hasGrant = () => grantKey !== null && sessionGrants.get(grantKey)?.has(key) === true;
      const what = call.bailReason ? "(unparsed call)" : key.split("\u0000")[1] || "it";
      if (hasGrant()) {
        logger.info(`[user-gate] allowed (session grant): ${payload.toolName} ${what}`);
        emitApprovalVerdict(payload.agent, {
          toolCallId: payload.toolCallId,
          tool: payload.toolName,
          targets: journalTargets(call),
          provenance: "session grant",
          verdict: "allow",
          scope: "session",
          reason: "a prior 'allow for session' answer suppressed this prompt",
        });
        return;
      }

      // The text the persist-time compound sniff may inspect: a text-shape shell
      // command line, or a non-shell tool's `command`/`cmd`. argv passes undefined
      // -- its elements are data, separators mean nothing.
      const persistCommandText = (): unknown => {
        if (!parsedArgs.ok) return undefined;
        const args = parsedArgs.args;
        const spec = resolveShellCall(payload.toolName, gate.rules, shellCallOf);
        if (!spec) return args.command ?? args.cmd;
        if (spec.shape === "argv") return undefined;
        const pname = spec.commandParam ?? "command";
        return args[pname] ?? (pname === "command" ? args.cmd : undefined);
      };

      // "Allow and save rule" is offered only when the host can persist
      // (live store + bound config dir), saveCandidates vetted the rule, AND
      // pureInline: the save writes userGate.allow, which a selected set or a
      // profile override replaces -- a rule saved into a list nothing reads
      // never applies, so the offer is withheld. Doubles without a store keep
      // the plain options. The compound sniff applies ONLY to text-shape (an
      // argv filename containing `;` is one arg, so it must not silently lose
      // the save offer).
      const saveEntries =
        core.configStore &&
        gate.pureInline &&
        typeof core.resolved?.configDir === "string" &&
        core.resolved.configDir !== ""
          ? saveCandidates(call, candidateBlock(undefined, core), persistCommandText())
          : null;

      // Approve what you can read: a call whose tool declares a kind "diff"
      // part shows that part in the prompt -- the same capped block the
      // transcript commits, PLAIN (no palette: the question rides the input
      // seam and may be presented by a UI that has no terminal), and labeled
      // as the proposal it is, since the call has not run yet. With no result
      // fact in sight, its gutter numbers the snippet, not the file.
      const diffDisplay = displayOf(payload.toolName) ?? [];
      const proposed = resolveCliDiff(diffDisplay, payload.input);
      const diffText = proposed
        ? renderCliDiff(proposed, { indent: "  ", label: "will change" })
        : null;
      const attribution =
        typeof payload.parentToolCallId === "string" && payload.parentToolCallId !== ""
          ? parentAttribution(payload.agent, payload.parentToolCallId)
          : null;
      // The grant is re-checked and written INSIDE the acquired slot: two
      // parallel identical calls with one "allow for session" answer produce
      // one prompt -- nothing slips between the answer and the memo.
      const outcome = await enqueuePrompt(grantKey, async (): Promise<AskOutcome> => {
        if (hasGrant()) return { action: "allow", session: false, viaGrant: true };
        const out = await askUser({
          call,
          reasons: decision.reasons,
          argsEcho: !parsedArgs.ok
            ? payload.input
            : proposed
              ? diffArgEcho(parsedArgs.args, diffDisplay)
              : fullArgEcho(parsedArgs.args),
          diffText,
          attribution,
          input: (payload.toolCtx?.get("input") as InputLike | undefined) ?? null,
          signal: runSignal(payload.agent, payload.toolCtx as { get(key: string): unknown } | undefined),
          agent: payload.agent,
          toolCallId: payload.toolCallId,
          askTimeoutSecs: gate.askTimeoutSecs,
          saveCandidates: saveEntries,
        });
        // The human consented to the CALL first, so a failed save never
        // un-runs it: the call rides on as allow-once, loudly.
        if (out.action === "allow" && out.save && saveEntries) {
          try {
            const res = await saveApprovalRule(core, saveEntries, {
              actor: grantKey ?? undefined,
            });
            if (res.ok) {
              out.saved = true;
              out.savedPath = res.path;
              if (!res.liveApplied) out.saveError = res.notices.join("; ");
              logger.info(
                `[user-gate] rule saved to ${res.path}: ${res.entries.join(", ")}${res.liveApplied ? " (live)" : ` (not live: ${res.notices.join("; ")})`}`,
              );
            } else {
              out.saveError =
                res.saved.length > 0
                  ? `${res.error}; entries already in the file: ${res.saved.join(", ")}`
                  : res.error;
              logger.warn(
                `[user-gate] allow-and-save failed (${out.saveError}); the call ran on a one-time allow`,
              );
            }
          } catch (e) {
            out.saveError = formatError(e);
            logger.warn(
              `[user-gate] allow-and-save failed (${out.saveError}); the call ran on a one-time allow`,
            );
          }
        }
        if (out.action === "allow" && out.session && grantKey !== null) {
          let mine = sessionGrants.get(grantKey);
          if (!mine) {
            mine = new Map();
            sessionGrants.set(grantKey, mine);
          }
          mine.set(key, Date.now());
        }
        return out;
      });

      if (outcome.action === "allow") {
        if (outcome.viaGrant) {
          logger.info(`[user-gate] allowed (session grant): ${payload.toolName} ${what}`);
          emitApprovalVerdict(payload.agent, {
            toolCallId: payload.toolCallId,
            tool: payload.toolName,
            targets: journalTargets(call),
            provenance: "session grant",
            verdict: "allow",
            scope: "session",
            reason: "a prior 'allow for session' answer suppressed this prompt",
          });
          return;
        }
        // Without a session to remember by, "allow for session" degrades to
        // "allow once" -- and the log line says what actually happened.
        const remembered = outcome.session && grantKey !== null;
        logger.info(
          `[user-gate] allowed${remembered ? " for session" : " once"} by human [asked via ${provenanceOf(decision, gate.rules)}]: ${payload.toolName} ${what}${outcome.saved ? "" : `\n  ${suggestRuleLine(call)}`}`,
        );
        emitApprovalVerdict(payload.agent, {
          toolCallId: payload.toolCallId,
          tool: payload.toolName,
          targets: journalTargets(call),
          provenance: `asked via ${provenanceOf(decision, gate.rules)}`,
          verdict: "allow",
          scope: outcome.saved ? "persisted" : remembered ? "session" : "once",
          reason: outcome.saveError
            ? `approved by the human; the rule save did not fully land: ${outcome.saveError}`
            : "approved by the human",
        });
        return;
      }

      logger.info(`[user-gate] deny [asked via ${provenanceOf(decision, gate.rules)}]: ${outcome.reason}`);
      emitApprovalVerdict(payload.agent, {
        toolCallId: payload.toolCallId,
        tool: payload.toolName,
        targets: journalTargets(call),
        provenance: `asked via ${provenanceOf(decision, gate.rules)}`,
        verdict: "deny",
        reason: outcome.reason,
      });
      return {
        action: "block",
        result: blockText([outcome.reason], suggestRuleLine(call), outcome.reattemptHint !== false),
      };
    } catch (e) {
      // Belt and braces: the handler must never throw into a failOnError hook
      // pipeline, or the denial reads as a tool crash instead of a denial.
      return {
        action: "block",
        result: blockText([`the approvals layer failed (${formatError(e)})`], null),
      };
    }
  };

  // ── Live rule swap (config writes under the userGate root) ───────────────
  // Registered only when the gate is enabled: an off gate registers no hook,
  // so a userGate.* write on that host honestly answers restart-required.
  // PREPARE does the compile so a bad rule set can never reach the holder:
  // the hook match is root-granular (any userGate.* write lands here), hence
  // the value-changed guard on the fields the compile actually reads.
  const unregisterPrepare = registerConfigApplyHook({
    keyPath: "userGate",
    phase: "prepare",
    handle: (_ctx, previous, next) => {
      if (!ruleFieldsMoved(previous, next)) return;
      // Throws -> the swap is refused: the file keeps the write, the running
      // rules keep gating, and the reply carries this error verbatim. The
      // resolve compiles the candidate block (its inline rules, any profile
      // override entry), so a write whose rules do not compile is refused
      // pre-swap. A broken SET FILE is not a refusal: boot and swap share one
      // posture -- the set is refused and the fallback runs, loudly.
      resolveAccess(candidateBlock(next, core));
    },
  });

  const unregisterApply = registerConfigApplyHook({
    keyPath: "userGate",
    phase: "apply",
    handle: (ctx, previous, next) => {
      const block = candidateBlock(next, core);
      // askTimeoutSecs is not a rule field, but it lives under the same root:
      // fold it in on every apply so a window edit is live without a restart.
      gate.askTimeoutSecs = readAskTimeout(block);
      if (!ruleFieldsMoved(previous, next)) return;
      const before = gate.rules;
      const resolution = resolveAccess(block);
      logAccessFindings(resolution.findings);
      gate.rules = resolution.rules;
      gate.pureInline = resolution.pureInline;
      ctx.notice(
        `userGate: approval rules recompiled (${describeRuleSwap(before, resolution.rules)})${resolution.source !== "inline" ? ` via ${resolution.source}` : ""}${ctx.actor ? ` (written by session ${ctx.actor})` : ""} -- in-memory session grants survive the swap, and a decision already in flight keeps the answer that was asked about it`,
      );
    },
  });

  return {
    hooks: {
      // A process winding down drops its rows from the shared hook table; a
      // later host in the same process compiles its own.
      [HOOKS.SHUTDOWN_CLEANUP]: () => {
        unregisterPrepare();
        unregisterApply();
      },
      [HOOKS.TOOL_CALL]: handler,
      // A dead session must not keep its grants alive forever: in a 24/7
      // host (webui/ws) sessionGrants would grow with every session that
      // ever said "allow for session". Fires on session delete and on task
      // agent teardown (same reclaim hook file-watch/loop-detect use); the
      // grants are in-memory-only anyway, so dropping them only forgets
      // what could never be honoured again. The session's queue tail goes
      // with it (a settled lane is a dead promise chain in a growing Map).
      [HOOKS.SESSION_END]: ({ sessionId }: { sessionId: string }) => {
        sessionGrants.delete(sessionId);
        queueTails.delete(sessionId);
      },
    },
  };
}
