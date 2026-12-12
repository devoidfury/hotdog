// sauce (experimental): the sauce shell language. P0 shipped the lexer and
// parser; P1 adds the tree-walking evaluator, the value model, the budgets
// (5.1-5.6) and the step-limited regex engine; P2 adds the operation bridge
// (the mediation seam, the exec spawn plane, the journal and the digest);
// P3 adds the model-facing surface: the frozen stdlib (2.4's pure
// vocabulary), the sugar external-program door (2.6.6), the `sauce` tool
// and its system-prompt chunk. The wire shadow (shadow.ts) takes the
// settled set {bash, head, tail, grep, find} off the model wire while
// sauce is loaded.
//
// The experimental tier is the opt-in gate (AGENTS.md): loaded only when the
// user adds `@experimental` to extensionPaths. There are no config knobs --
// the tier itself is the gate; create() registers the tool, the chunk and
// the shadow handler unconditionally when loaded (a non-loaded agent is
// byte-identical).

import { HOOKS } from "@core/hooks.ts";
import type { CoreContext, ExtensionInstance } from "@core/extensions/types.ts";
import { SAUCE_TOOL_NAME } from "./options.ts";
import { SauceTool } from "./host/tool.ts";
import { SAUCE_CHUNK_NAME, SAUCE_CHUNK_PRIORITY, buildSauceChunk } from "./prompt.ts";
import { createShadowHandler } from "./shadow.ts";

// The extension's surface: parser entry point (P0) + evaluator (P1) + the
// operation bridge (P2) + the stdlib and tool surface (P3). Re-exported so
// later phases (and any in-repo consumer) reach the language through one
// module.
export { parse } from "./parser.ts";
export { MAX_PARSE_DEPTH } from "./parser.ts";
export { Lexer, lexSugarWords, lexQuotedString, KEYWORDS } from "./lexer.ts";
export type { Token, TokenKind, SugarScan, StrScan } from "./lexer.ts";
export * from "./ast.ts";
export * from "./errors.ts";
export * from "./value.ts";
export * from "./limits.ts";
export * from "./stream.ts";
export * from "./regex.ts";
export * from "./options.ts";
export { run, runAsync } from "./evaluator.ts";
export type { BuiltinContext, BuiltinDef, RunOptions, RunResult } from "./evaluator.ts";
export { pureCommands } from "./stdlib.ts";
// P2: the operation bridge.
export { SauceBroker } from "./host/broker.ts";
export type { BrokerResult, BrokerTools, SauceBrokerOptions } from "./host/broker.ts";
export { brokerCommands, externalExecCommand } from "./host/commands.ts";
export { SauceJournal, runDirFor, sauceRunsRoot, newRunId, readRunJournal, RUN_JOURNAL_FILE } from "./host/journal.ts";
export type { JournalLine } from "./host/journal.ts";
// Ruling B: the per-session cwd persistence (host/cwd-state.ts); runSauce
// consumes it through RunSauceOptions.sessionKey.
export { readSessionCwd, writeSessionCwd, clearSessionCwdState } from "./host/cwd-state.ts";
export { resolveExecEnvelope, spawnExec } from "./host/exec-plane.ts";
export type { ExecEnvelope, ExecOutcome, SpawnExecOptions, FenceLabel } from "./host/exec-plane.ts";
export { runSauce } from "./host/run.ts";
export type { RunSauceOptions, SauceRun } from "./host/run.ts";
export {
  assembleRunResult,
  renderDigestRows,
  defangMarkers,
  elideOutput,
} from "./host/digest.ts";
export type { DigestRow, SauceRunOutcome, AssembledRun } from "./host/digest.ts";
// P3: the model-facing tool + prompt chunk.
export { SauceTool, resolveRunOptions, SAUCE_TOOL_DESCRIPTION } from "./host/tool.ts";
export type { SauceToolDeps, ResolvedRunOptions, RunOptionsResolution } from "./host/tool.ts";
export { buildSauceChunk, SAUCE_CHUNK_NAME, SAUCE_CHUNK_PRIORITY } from "./prompt.ts";
// The wire shadow (settled set + exemptions); the handler is registered
// below, the constants and exemption are exported for consumers/tests.
export {
  createShadowHandler,
  isSauceShadowExempt,
  SAUCE_SHADOWED_TOOL_NAMES,
  SAUCE_KEEP_DIRECT_TOOL_NAMES,
} from "./shadow.ts";

export function create(core: CoreContext): ExtensionInstance {
  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register(SAUCE_TOOL_NAME, new SauceTool(core));
      },

      /** The wire shadow: pure subtraction of the settled set off the
       *  request's defs (shadow.ts). Active iff this extension is loaded;
       *  independent of codemode's enabled flag. */
      [HOOKS.PROVIDER_REQUEST]: createShadowHandler(core),

      /** The language learning channel (7.2): grammar card, sugar rule,
       *  frozen vocabulary, top-10 patterns, door guidance. Constant-size;
       *  no per-agent state (the shadow inventory is P5's surface). */
      [HOOKS.SYSTEM_PROMPT_BUILD]: async () => ({
        name: SAUCE_CHUNK_NAME,
        priority: SAUCE_CHUNK_PRIORITY,
        content: buildSauceChunk(),
      }),
    },
  };
}