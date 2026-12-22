import pkg from "@package.json" with { type: "json" };
import readline from "node:readline";
import { spawn } from "node:child_process";
import { CliOutputSink, Modes, inflightCallText } from "@utils/cli/cli.ts";
import { resolveQuestionAnswer } from "@utils/question-answer.ts";
import { spoofSafe } from "@utils/spoof.ts";
import { ABORTED, raceAbort } from "@utils/promise.ts";
import { parseCommand, Command, ACTIONS } from "@core/commands.ts";
import { parseForkArg } from "@core/command-handlers.ts";
import { HOOKS } from "@core/hooks.ts";
import type { QuestionDef } from "@core/context/input.ts";
import type { LlmClient } from "@core/llm-client/client.ts";
import { buildTaskConfigOptions, SessionManager, type AgentLike } from "@core/session/index.ts";
import { Agent } from "@core/agent.ts";
import { Message } from "@core/context/message.ts";
import { formatToolResult } from "@core/extensions/tool-utils.ts";
import { createAgentFactory } from "@core/agent-factory.ts";
import { restoreSessionIntoAgent, type PendingQuestion } from "@core/session/session-log.ts";
import {
  resumeHeldCall,
  writeUnansweredHeldResult,
  type HeldResumeAgent,
} from "@core/session/held-calls.ts";
import { getSessionRow } from "@core/session/session-index.ts";
import { CoreContext, ExtensionInstance } from "@core/extensions/types.ts";
import { ExtensionError, formatError } from "@core/error.ts";
import { OUTPUT_EVENT, type OutputEvent } from "@core/context/output.ts";
import {
  computeTokenCost,
  findModelPrice,
  formatUsd,
  isPricingConfigured,
  type CostableUsage,
} from "@core/token-pricing.ts";
import type { CliArgv } from "@core/config/index.ts";
import { registerTaskManagerService } from "../subagents/index.ts";
import { CliChannel } from "./cli-channel.ts";
import { fenceCommand } from "./fence-command.ts";
import { ClipboardPasteInterceptor } from "./clipboard-paste.ts";
import { DictationInterceptor, DictationCore, type CaptureFactory } from "./dictation.ts";
import { EditorPasteMarkers } from "./paste-markers.ts";
import { mountSplitRenderer, type OutputBridge } from "./split-bridge.ts";
import { TerminalTitle } from "./terminal-title.ts";
import { createSessionBrowser, defaultSearch } from "./session-browser.ts";
import { NestedRowsView, attachNestedRows, parentOf } from "./nested-rows.ts";
import { StdinKeySource, SystemClock, LIST_PICKER_MAX_ROWS, type KeySource } from "@utils/cli/renderer/index.ts";
import { resolveSttTarget } from "@core/config/stt.ts";
import {
  parseCompletionContext,
  registerSlashCommandNameCompletion,
  registerCommandCompletions,
  registerShellCompletion,
  registerFenceCompletion,
  registerChannelCommandCompletion,
  buildReadlineCompleter,
  buildEditorCompleter,
} from "./completions.ts";

export {
  parseCompletionContext,
  registerSlashCommandNameCompletion,
  registerCommandCompletions,
  registerShellCompletion,
  registerFenceCompletion,
  registerChannelCommandCompletion,
  buildReadlineCompleter,
};

const HELP_TEXT = `
Commands:
  /quit, /exit  - Exit
  /help         - Show help
  /redraw       - Purge scrollback and reprint the transcript (split renderer; also ctrl-l)
  /clear        - Clear context
  /undo         - Undo the last turn (turn-based; /rewind cuts messages)
  /rewind [N]   - Cut to visible message #N (keep #N; #N form accepted); bare /rewind cuts one back, exactly /rewind -1
  /rewind -N    - Cut N visible messages back
  /fork [-N | N] [prompt] - Branch a new session: N (or #N) after message #N, -N messages back, omitted = head; optionally send prompt there
  /new          - Create a new session and switch to it
  /sessions     - Live sessions + stored logs. Split renderer: opens an interactive
                  browser (type to filter the loaded rows and full-text search the
                  conversation corpus; Up/Down move and page older rows, Enter opens
                  the row - attach/switch a live session or resume a cold log -
                  p pins a row, Esc closes). Other paths print the plain live-session list.
  /attach <id>  - Attach a live session by id (it becomes current if none is)
  /switch <id>  - Switch to an attached session
  /detach <id>  - Detach from a session
  /loop <prompt> - Repeatedly run prompt until cancelled
  /model <name> - Switch model
  /models       - List available models
  /tokens       - Show token usage
  /tools        - Toggle tool call display
  /tools list   - List tools with their domain tags
  /compact [n] [--compact-debug]  - Compact context
  /compact <strategy>             - Switch compaction strategy
  /compact:<strategy>             - Switch compaction strategy
  /prompt:name [args] - Execute saved prompt
  /skill        - List skills
  /skill:<name> - Activate skill
  /thinking     - Toggle thinking display
  /theme <name> - Set theme (dark, light, monochrome)
  /regenerate   - Regenerate system prompt
  /reasoning none|minimal|low|high|xhigh|max|unset - Set reasoning effort level
  /fence on|off|status - Exec-fence toggle for THIS session only (worker plane; not persisted; other sessions and subagents follow the boot config)

Keys:
  Ctrl+X        - Start/stop voice dictation (needs an audio-capable model);
                  the transcript is inserted at the cursor, never auto-sent.
`;

// In shellMode, first words that look like common conversational openers are
// never treated as commands to execute.
const IGNORED_CMDS = new Set([
  "alert",
  "as",
  "clear",
  "continue",
  "do",
  "done",
  "else",
  "enable",
  "eval",
  "export",
  "false",
  "for",
  "help",
  "hotdog",
  "if",
  "in",
  "let",
  "local",
  "login",
  "logout",
  "man",
  "test",
  "then",
  "true",
  "wait",
  "yes",
]);
const MIN_CMD_LEN = 2;

interface ShellCommandResult {
  content?: string;
  error?: string;
  exitCode?: number;
}

interface InteractiveSessionOptions {
  createReadline?: (opts: Record<string, unknown>) => readline.Interface;
  onClose?: () => void;
  onSIGINT?: () => void;
  setupInput?: () => void;
  /**
   * Test seams (constructor-injected objects, never
   * mock.module): inject a mounted bridge built on the Grid/FakeClock rig
   * instead of mountSplitRenderer, and hand the editor input a scripted
   * KeySource instead of process.stdin. Omitted on the legacy path, so
   * existing tests drive the byte-identical readline flow.
   */
  bridge?: OutputBridge | null;
  keySource?: KeySource;
  /**
   * Test seam for the editor-path dictation: inject the fake audio capture
   * and fake transcription so a rigged ctrl-x drives the real toggle state
   * machine without arecord or an STT endpoint.
   */
  dictation?: { capture?: CaptureFactory; transcribe?: (audio: Uint8Array) => Promise<string> };
}

// Sync on purpose: handleShellMode must reach the suspend() that detaches
// stdin in the SAME macrotask as the line submit. A spawn-based lookup left
// an await window where the editor was still attached and ate the bytes the
// user was already typing to the child (autorepeat arrows pressed right
// after Enter vanished, or landed as ESC debris in a pager). Bun.which is a
// PATH scan: no spawn, no macrotask.
export function isSystemCommand(cmd: string): boolean {
  const cached = cmdLookupCache.get(cmd);
  if (cached !== undefined) return cached;
  const found = Bun.which(cmd) !== null;
  cmdLookupCache.set(cmd, found);
  return found;
}
const cmdLookupCache = new Map<string, boolean>();

// Deterministic aliases applied before execution (no user bashrc sourcing).
const COMMAND_REPLACEMENTS: [string, (cmd: string) => string][] = [
  [
    "ls",
    (cmd) => {
      if (!cmd.includes("--color")) {
        return cmd.replace(/^ls(\b|$)/, "ls --color=always$1");
      }
      return cmd;
    },
  ],
];

// "cmd |@" pipes the output to the assistant; an optional note follows after a space.
export const SEND_TO_ASSISTANT_SUFFIX_RE = /\|\s*@(?:\s+(.*))?$/;

export function applyCommandReplacements(command: string): string {
  let result = command;
  for (const [pattern, transform] of COMMAND_REPLACEMENTS) {
    if (
      result.startsWith(pattern) &&
      (result[pattern.length] === " " || result[pattern.length] === "\t" || result.length === pattern.length)
    ) {
      result = transform(result);
    }
  }
  return result;
}

// Runs via bash; with captureOutput, output is still streamed but also collected.
export async function executeShellCommand(
  command: string,
  options: { captureOutput?: boolean } = {},
): Promise<ShellCommandResult> {
  const { captureOutput = false } = options;
  const finalCommand = applyCommandReplacements(command);

  return new Promise((resolve) => {
    const proc = spawn("bash", ["-c", finalCommand], {
      env: process.env,
      stdio: captureOutput ? ["inherit", "pipe", "pipe"] : "inherit",
    });

    if (!captureOutput) {
      proc.on("close", (exitCode: number) => {
        resolve({ content: "", exitCode: exitCode ?? 0 });
      });
      proc.on("error", (err: Error) => {
        resolve({ error: `Error: ${err.message}` });
      });
      return;
    }

    let captured = "";

    proc.stdout!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      process.stdout.write(text);
      captured += text;
    });

    proc.stderr!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      process.stderr.write(text);
      captured += text;
    });

    proc.on("close", (exitCode: number) => {
      resolve({ content: captured, exitCode: exitCode ?? 0 });
    });

    proc.on("error", (err: Error) => {
      resolve({ error: `Error: ${err.message}` });
    });
  });
}

interface InputInterface {
  isInteractive(): boolean;
  /** `signal` is the run's abort */
  collectAnswers(questions: QuestionDef[], signal?: AbortSignal | null): Promise<Record<string, string>>;
}

/**
 * One cancellable wait for the next submitted line. cancel() exists for the
 * abort path: a line typed after the caller gave up must flow back to the
 * normal handler, never into a dead question loop.
 */
interface LineWait {
  line: Promise<string>;
  cancel(): void;
}

/**
 * The question/approval prompt loop shared by the readline takeover
 * (AsyncInteractiveCliInput) and the editor focus (EditorCliInput).
 * It only knows how to print the model-supplied menu and judge answers;
 * where lines come from is the caller's waitLine(). Abort semantics are the
 * rule: the run's abort signal wins the race, ALREADY-GATHERED answers
 * resolve (never reject -- the caller drops the partials) and the pending
 * wait is cancelled, so the input is released the moment the prompt is.
 */
async function runQuestions(
  questions: QuestionDef[],
  signal: AbortSignal | null | undefined,
  normalize: (line: string) => string,
  waitLine: () => LineWait,
): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  if (signal?.aborted) return answers;

  for (const q of questions) {
    const key = q.key;
    const promptText = q.prompt || "";
    const options = q.options || [];
    const defaultValue = q.default ?? "";

    // prompt, options and default are model-supplied. spoofSafe is idempotent, so double neutralization upstream is harmless.
    process.stdout.write(`\n  ? ${spoofSafe(promptText)}\n`);

    if (options.length > 0) {
      for (let i = 0; i < options.length; i++) {
        process.stdout.write(`    [${i + 1}] ${spoofSafe(options[i] ?? "")}\n`);
      }
    }

    if (defaultValue !== "") {
      process.stdout.write(`    (default: ${spoofSafe(defaultValue)})\n`);
    }

    // Echo rule: in split mode the committed
    // answer row carries this question's text as its prefix, so hand the
    // bridge the same spoof-safe question line printed above. The live
    // prompt is the editor frame, so the bare answer-prompt row (`" "` or
    // `" [default] "`) is legacy-only: split's echo is self-describing and
    // the default is already shown in its own row above. Legacy never has
    // a bridge mounted, so uiBridge doubles as the mode gate.
    const splitEcho = uiBridge !== null;
    uiBridge?.setQuestionLabel(`  ? ${spoofSafe(promptText)}`);

    let answer = "";
    let valid = false;

    while (!valid) {
      if (!splitEcho) {
        const prompt = defaultValue !== "" ? ` [${defaultValue}] ` : " ";
        process.stdout.write(prompt);
        uiFlush();
      }
      const wait = waitLine();

      // Race the line against the run abort: a cancelled run must stop
      // prompting and release the input, not keep owning it. We RESOLVE
      // (partial answers, dropped by the caller) rather than reject, so
      // the never-awaited promise can never go unhandled.
      const outcome = await raceAbort(() => wait.line, [signal]);
      if (outcome === ABORTED) {
        wait.cancel();
        return answers;
      }
      const line = outcome;

      const trimmed = normalize(line).trim();

      // The CLI renders options as a numbered menu, so index ("2") and
      // exact option-text input become a selection; anything else stays
      // free text for the shared resolver to judge.
      let text = trimmed;
      let selectedOption: string | null = null;
      if (trimmed !== "" && options.length > 0) {
        const idx = parseInt(trimmed, 10);
        if (!isNaN(idx) && idx >= 1 && idx <= options.length) {
          selectedOption = options[idx - 1] ?? "";
          text = "";
        } else if (options.includes(trimmed)) {
          selectedOption = trimmed;
          text = "";
        }
      }

      const resolvedAnswer = resolveQuestionAnswer(q, { text, selectedOption });
      if (resolvedAnswer.error) {
        process.stderr.write(`  ${spoofSafe(resolvedAnswer.error)}\n`);
        continue;
      }

      answer = resolvedAnswer.value;
      valid = true;
    }

    answers[key] = answer;
  }

  return answers;
}

export class AsyncInteractiveCliInput implements InputInterface {
  readonly #rl: readline.Interface;
  readonly #onLine: (line: string) => void;
  readonly #addLineHandler: (handler: (line: string) => void) => void;
  readonly #normalize: (line: string) => string;

  constructor(
    rl: readline.Interface,
    onLine: (line: string) => void,
    addLineHandler: (handler: (line: string) => void) => void,
    normalize: (line: string) => string = (line) => line,
  ) {
    this.#rl = rl;
    this.#onLine = onLine;
    this.#addLineHandler = addLineHandler;
    this.#normalize = normalize;
  }

  isInteractive(): boolean {
    return true;
  }

  async collectAnswers(questions: QuestionDef[], signal?: AbortSignal | null): Promise<Record<string, string>> {
    const rl = this.#rl;

    // Take over readline for the duration of the prompt.
    rl.removeListener("line", this.#onLine);

    // Our pending one-shot "line" listener, the cancellable stand-in for rl.question:
    // readline's question callback cannot be removed once pending, so a line typed after cancel would be fed into a dead loop.
    // A plain listener we own can be detached when the wait loses the race.
    let pendingLine: ((line: string) => void) | null = null;
    // Split mode: the takeover prints via owned channels (never raw
    // stdout); the bridge question-mode flag switches the submit echo to the
    // answer echo shape (question prefix, blanks as "(no answer)") and
    // suppresses the completion popup.
    uiBridge?.setQuestionMode(true);
    try {
      return await runQuestions(questions, signal, this.#normalize, () => ({
        line: new Promise<string>((resolve) => {
          const onLine = (line: string) => {
            pendingLine = null;
            rl.removeListener("line", onLine);
            resolve(line ?? "");
          };
          pendingLine = onLine;
          rl.on("line", onLine);
        }),
        cancel: () => {
          if (pendingLine) {
            rl.removeListener("line", pendingLine);
            pendingLine = null;
          }
        },
      }));
    } finally {
      if (pendingLine) rl.removeListener("line", pendingLine);
      uiBridge?.setQuestionMode(false);
      this.#addLineHandler(this.#onLine);
    }
  }
}

/**
 * Question input for the EDITOR path. There is no listener takeover
 * to perform: the bridge routes a submitted editor line to the open
 * question's wait instead of the normal handler, which is exactly the
 * exclusive question focus (Esc still interrupts, the answer buffer is the
 * editor buffer).
 */
export class EditorCliInput implements InputInterface {
  readonly #bridge: OutputBridge;
  readonly #normalize: (line: string) => string;

  constructor(bridge: OutputBridge, normalize: (line: string) => string = (line) => line) {
    this.#bridge = bridge;
    this.#normalize = normalize;
  }

  isInteractive(): boolean {
    return true;
  }

  async collectAnswers(questions: QuestionDef[], signal?: AbortSignal | null): Promise<Record<string, string>> {
    this.#bridge.setQuestionMode(true);
    // The bridge routes submitted lines to the OPEN wait, so at most one is
    // live per collectAnswers run and the finally drops it if the abort won.
    const activeWaits: LineWait[] = [];
    try {
      return await runQuestions(questions, signal, this.#normalize, () => {
        const wait = this.#bridge.waitForLine();
        activeWaits.push(wait);
        return wait;
      });
    } finally {
      for (const wait of activeWaits) wait.cancel();
      this.#bridge.setQuestionMode(false);
    }
  }
}

// Shared with the question tool via AGENT_TOOL_CONTEXT.
let currentInput: InputInterface | null = null;

/**
 * Printer for permanent console.log output sites (these rows
 * commit in split mode). Default is plain console.log -- legacy mode keeps
 * today's exact bytes and stays visible to test spies. runInteractiveSession
 * rebinds it to the sink's log channel each session (which itself only
 * diverges from console.log once the split bridge installs its router).
 */
function defaultUiOut(message: string): void {
  console.log(message);
}

/** Commit pending partial rows before blocking on user input (split mode; no-op in legacy). */
function defaultUiFlush(): void {}

/** Session-scoped printer slots: rebound by runInteractiveSession at session start, released back to the defaults by resetUiSlotsForTesting. */
let uiOut: (message: string) => void = defaultUiOut;
let uiFlush: () => void = defaultUiFlush;

/** The live split bridge when the renderer is mounted; module slot like currentInput (one session per process). */
let uiBridge: OutputBridge | null = null;

/**
 * Release the session-scoped uiOut/uiFlush/uiBridge module slots back to
 * their console defaults. Production doctrine is one session per process, so
 * the rebinding normally dies with the process and this function has no role
 * there. It exists for shared test processes: plain sequential `bun test`
 * (and the coverage script, which lacks --parallel) runs every file in one
 * process, so a split-mode session that ran in an earlier file would keep
 * uiOut pointed at its dead rig sink and later files' console spies would
 * capture nothing. The split rig suite releases the slots in its afterAll;
 * any new file that mounts a bridge session must do the same.
 */
export function resetUiSlotsForTesting(): void {
  uiOut = defaultUiOut;
  uiFlush = defaultUiFlush;
  uiBridge = null;
}

/**
 * Unanswered questions reconstructed by a resume, keyed by the session that
 * adopted the log. A single slot carried the launch path's "one session per
 * process" doctrine, but a resume no longer has to be the boot one: the
 * /sessions browser swaps one in at any time, while task and worker builds
 * run through the same builder -- so each resume reads (and clears) its own
 * entry, and a worker build can never clobber a resume that has not drained.
 * Only non-empty entries are stored: a build that found nothing pending leaves
 * no trace, so the map holds nothing but questions waiting for a prompt.
 */
const resumePendingQuestions = new Map<string, PendingQuestion[]>();

/**
 * Build the shared shutdown handler. Idempotent, every exit path invokes it, and the notice must print exactly once.
 */
export function buildOnQuitHandler(
  sessionManager: SessionManager,
  extensions: CoreContext["extensions"],
): () => void {
  let quitStarted = false;
  return () => {
    if (quitStarted) return;
    quitStarted = true;
    uiOut("\nGoodbye!");
    const interactiveSessionId = sessionManager.sessionId();
    if (interactiveSessionId) {
      uiOut(`Session: ${interactiveSessionId} (resume with: hotdog --session-id ${interactiveSessionId})`);
    }
    // Stop the provider-health sweep timer: unref'd so it never blocks exit,
    // but a discarded manager must not keep probing providers.
    sessionManager.getTaskManager()?.stop();
    extensions.cleanup();
    process.exit(0);
  };
}

export async function buildInteractiveAgent(
  agentConfig: Record<string, unknown>,
  core: CoreContext,
  resolved: Record<string, unknown>,
  config: Record<string, unknown>,
  llmClient: LlmClient,
  cli: Record<string, unknown>,
): Promise<Agent> {
  const factory = createAgentFactory(core, { resolved, config, llmClient });
  const agent = await factory(agentConfig);

  // The explicit id rides the BUILD config: identical to the boot `cli` bag
  // on a launch (initialConfig IS cli), and lets an in-process cold resume
  // (the /sessions browser) reuse THIS path through sessionManager.swap by
  // building with { ...cli, sessionId } instead of forking a second resume.
  const explicitSessionId = (agentConfig.sessionId as string | undefined) ??
    (cli.sessionId as string | undefined);
  const { replayed, pendingQuestions, profile } = await restoreSessionIntoAgent(agent, explicitSessionId);
  if (replayed > 0) {
    uiOut(`Session restored: ${replayed} messages replayed from ${explicitSessionId}`);
  }
  if (pendingQuestions.length > 0) resumePendingQuestions.set(agent.sessionId, pendingQuestions);

  // Restore the profile the session ended on so the resumed agent runs with
  // the same tools / model / body it had before the crash.
  if (profile && core.resolved?.profileManager) {
    const profiles = core.resolved.profileManager.getProfilesForSwitch();
    const p = profiles[profile];
    if (p) agent.applyProfile(profile, p);
  }

  // Model precedence on resume: explicit -m > the model the index attests from the log (what the session actually ran on; wins over a profile-implied model from applyProfile above) > profile/boot default.
  if (explicitSessionId && agent.sessionId === explicitSessionId) {
    const cliModel = typeof cli.model === "string" && cli.model ? cli.model : null;
    const attestedModel = getSessionRow(explicitSessionId)?.model ?? null;
    if (!cliModel && attestedModel) {
      agent.model = attestedModel;
    } else if (!cliModel && !attestedModel) {
      uiOut(
        `Resuming ${explicitSessionId} with no model attested in its log (legacy log or an index rebuilt from one): ` +
          `continuing on the default model (${agent.model}). Pass -m <model> if that is wrong.`,
      );
    }
  }

  return agent;
}

/**
 * Re-present questions a killed session never answered: ask each through the
 * live input, write the answer as the held call's tool result (the executor's
 * part shape), then queue a continuation turn through the bus -- never a
 * direct agent call racing a typed prompt. No input seam (tests, piped
 * stdin): resolve honestly as unanswered rather than hang. If the
 * re-presentation is itself interrupted, sweep every still-held call closed
 * with an honest error result: context must never end on unanswered
 * tool_calls (guaranteed 400 on strict backends).
 */
export async function resumeUnansweredQuestions(
  agent: AgentLike,
  pending: PendingQuestion[],
  input: InputInterface | null,
  continueTurn: () => void,
): Promise<void> {
  uiOut(
    `Resuming: ${pending.length} unanswered question${pending.length > 1 ? "s" : ""} from before the interruption.`,
  );
  const held = pending.slice();
  const writeToolResult = (toolCallId: string, content: string, success: boolean): void => {
    agent.addMessage(
      new Message({
        role: "tool",
        content: [formatToolResult(content, "question", success)],
        toolCallId,
        source: "tool",
      }),
    );
  };
  const writeUnanswered = (h: PendingQuestion, why?: string): void => {
    if (h.kind === undefined) {
      writeToolResult(
        h.toolCallId,
        why
          ? `Question unanswered: the resume was interrupted (${why}); the question was not answered.`
          : "Question unanswered: the hold was dismissed before an answer.",
        false,
      );
    } else {
      writeUnansweredHeldResult(agent as unknown as HeldResumeAgent, h, why);
    }
  };
  while (held.length > 0) {
    const q = held[0]!;
    if (q.kind !== undefined) {
      try {
        const running = resumeHeldCall(agent as unknown as HeldResumeAgent, q);
        if (running) await running;
      } catch (e: unknown) {
        // Sweep this and every remaining held call closed, then rethrow:
        // the prompt returns on a wire-valid context.
        const why = formatError(e);
        for (const h of held.splice(0)) writeUnanswered(h, why);
        throw e;
      }
      held.shift();
      continue;
    }
    let content: string;
    let success = true;
    try {
      if (input) {
        const answers = await input.collectAnswers(q.questions as QuestionDef[], null);
        content = JSON.stringify(answers, null, 2);
      } else {
        // No human reachable: honest unanswered, same wording class as one-shot.
        content = "User is not connected (no interactive input); this question was not answered.";
        success = false;
      }
    } catch (e: unknown) {
      const why = formatError(e);
      for (const h of held.splice(0)) writeUnanswered(h, why);
      throw e;
    }
    writeToolResult(q.toolCallId, content, success);
    held.shift();
  }
  continueTurn();
}

/**
 * Fire-and-forget re-presentation of the restored log's unanswered questions:
 * the launch path and the in-session cold resume (/sessions browser) consume
 * what buildInteractiveAgent left for THEIR OWN session id through this ONE
 * drain, so a resumed session presents its questions identically no matter
 * which door it came in through. True when questions were pending (the launch
 * path skips its first-prompt reprint in that case).
 */
function drainPendingResumeQuestions(
  agent: AgentLike | undefined,
  continueTurn: () => void,
  onError: (err: unknown) => void,
): boolean {
  if (!agent) return false;
  const pending = resumePendingQuestions.get(agent.sessionId);
  if (!pending || pending.length === 0) return false;
  resumePendingQuestions.delete(agent.sessionId);
  void resumeUnansweredQuestions(agent, pending, currentInput, continueTurn).catch(onError);
  return true;
}

export async function runInteractiveSession(
  cli: Record<string, unknown>,
  core: CoreContext,
  options: InteractiveSessionOptions = {},
): Promise<void> {
  const { resolved, config } = core;

  if (!resolved) {
    throw ExtensionError.ConfigFailed("ui-interactive-cli", "configuration must be resolved first");
  }

  const palette = await CliOutputSink.resolve(
    cli.colors !== false,
    (resolved.theme as string) || "dark",
    (config.colors as Record<string, unknown>) || null,
  );

  const sink = new CliOutputSink({
    ...resolved,
    palette,
    toolCallDisplayFormat: resolved.toolCallDisplayFormat,
    toolOutputFmt: resolved.toolOutputFmt,
    hideUserMessage: true,
    // Tools declare per-argument display hints in their metadata (folding,
    // syntax); the sink stays generic and asks the registry per call.
    // Optional chain: test rigs hand in bare core doubles.
    argDisplay: (toolName) => core.toolRegistry?.getMetadata(toolName)?.argDisplay,
    // Same seam one level up: the declared display parts (kind "diff" renders
    // as a committed ANSI diff on the result; see @utils/cli/diff-render.ts).
    display: (toolName) => core.toolRegistry?.getMetadata(toolName)?.display,
  });

  // Split-renderer mount gate (default-on): mounts iff the
  // knob is NOT "legacy" AND both stdio streams are TTYs AND TERM is not the
  // "dumb" convention string (the exact comparison colors.ts makes). Non-TTY
  // is passthrough regardless of the knob; only "legacy" never touches a
  // global.
  // options.bridge injects an already-mounted rig bridge for the split-mode
  // session tests (constructor injection); omitting it keeps the real
  // mount decision untouched.
  const uiCli = (config.uiInteractiveCli as Record<string, unknown>) || {};
  // Terminal title: the xterm window title tracks the run-state edges (the
  // same set the webui chip reads). The seam is stdout's write BOUND HERE,
  // before the split mount patches it -- the patched write commits
  // transcript rows, and a title escape must never ride the line channel.
  const title = new TerminalTitle({
    write: process.stdout.write.bind(process.stdout),
    enabled: uiCli.terminalTitle !== false,
  });
  // Teardown: a dead session leaves no stale title. Idempotent -- idle()
  // only writes when a title is actually up.
  process.on("exit", () => title.idle());
  // tmux swallows both OSCs unless set-titles is on, and the knob defaults
  // off -- silent by design, so only the diagnose knob says so, once.
  if (uiCli.terminalTitleDiagnose === true && process.env.TMUX) {
    const set = Bun.spawnSync(["tmux", "show-options", "-gv", "set-titles"], {
      stdout: "pipe",
      stderr: "ignore",
    }).stdout.toString().trim();
    if (set !== "on") {
      sink.log(
        "[title] tmux is set and set-titles is off: the window title stays hidden " +
          "until `tmux set -g set-titles on`.",
      );
    }
  }
  const bridge =
    options.bridge !== undefined
      ? options.bridge
      : mountSplitRenderer({
          knob: uiCli.renderer,
          stdinIsTTY: process.stdin.isTTY,
          stdoutIsTTY: process.stdout.isTTY,
          // Status bar chrome: the session palette (colors off / NO_COLOR
          // arrives here as use_colors=false -> plain rows).
          statusPalette: palette,
        });
  uiBridge = bridge;
  // A prompt redraw can leave the label stale between edges; every committed
  // transcript row re-asserts it (a no-op while idle).
  if (bridge) bridge.onCommit = () => title.reassert();
  // The nested inner-call view: tool_call/tool_result events carrying a
  // parentToolCallId (the nested dispatcher's attribution) render as indented
  // ↳ rows under the open parent row instead of top-level
  // rows. Mounted ONLY in split mode -- the legacy path keeps rendering
  // those events exactly as before (byte-identical), and an unparented event
  // on either path never reaches this view's logic at all.
  const nested = bridge
    ? new NestedRowsView({
        now: () => Date.now(),
        repaint: () => bridge.refreshNestedRows(),
        // Orphan history rows ride the sink's own newline/mode machinery:
        // the leading "\n" closes whatever row the pipeline left open.
        commit: (rows) => {
          if (rows.length > 0) sink._processContent(`\n${rows.join("\n")}`);
        },
      })
    : null;
  if (bridge && nested) {
    bridge.setNestedRows(() => nested.snapshot());
    attachNestedRows(sink, nested);
    sink.logRouter = (message: string) => bridge.commitText(message + "\n");
    // Markdown prose highlighting (split renderer only, default-on; colors-off
    // stays on the plain byte path). The sink stops washing Default-mode text
    // and reports mode edges; the bridge paints whole lines on commit and
    // re-paints the in-flight row on every frame repaint.
    if (uiCli.markdown !== false && cli.noMarkdown !== true && palette.use_colors) {
      bridge.enableProseMarkdown(palette);
      sink.markdownHighlight = true;
      sink.onOutputMode = (mode) => bridge.setProseMode(mode === Modes.Default);
    }
  }
  uiOut = (message: string) => sink.log(message);
  uiFlush = () => {
    bridge?.flushPending();
  };

  const llmClient = core.createLlmClient();

  const buildAgent = async (agentConfig: Record<string, unknown>): Promise<AgentLike> => {
    return buildInteractiveAgent(agentConfig, core, resolved, config, llmClient, cli);
  };

  // Wire up completion handlers BEFORE the session (and its agent) is created:
  // the initial agent fires COMMANDS_REGISTER during SessionManager.create, so a
  // listener registered afterwards would miss it and command-argument completions
  // (e.g. /reasoning <levels>) would never be registered.
  registerSlashCommandNameCompletion(core.completion);
  registerFenceCompletion(core.completion);
  registerChannelCommandCompletion(core.completion);
  core.hooks.on(
    HOOKS.COMMANDS_REGISTER,
    ({ registry }) => {
      registerCommandCompletions(core.completion, registry, "ui-interactive-cli");
    },
    "ui-interactive-cli",
  );

  const sessionManager = await SessionManager.create({
    hooks: core.hooks,
    extensions: core.extensions,
    buildAgent,
    initialConfig: cli,
    llmClient,
    modelRegistry: resolved.modelRegistry,
    coreConfig: config,
    taskConfig: buildTaskConfigOptions(resolved),
    profileManager: resolved.profileManager,
  });

  // Publish the TaskManager for lazy lookup by subagent tools; extensions
  // (and their tools) were loaded before this session existed.
  registerTaskManagerService(core, sessionManager.getTaskManager());

  const agent = sessionManager.getAgent();
  sink.log(`hotdog ${pkg.version} (interactive mode)`);
  sink.log(`Model: ${resolved.model}`);
  sink.log(`Profile: ${resolved.profileName}`);
  sink.log(`Session: ${agent?.sessionId || "unknown"}`);
  sink.log("Type /quit or /exit to exit.\n");

  const shellMode = uiCli.shellMode;

  // Editor swap: when a bridge is mounted the session runs ENTIRELY on the
  // editor input path. node:readline is never constructed there and neither
  // the rl-shaped paste nor dictation interceptor exists; their semantics
  // re-hang off the editor's events (paste markers on the view's paste hook,
  // ctrl-x on unhandled keys, questions on the bridge's line focus). The
  // legacy branch keeps its pre-swap construction shape exactly.
  let rl: readline.Interface | null = null;
  let normalizeLine: (line: string) => string = (line) => line;
  let resetPasteState: () => void = () => {};
  let cancelDictation: () => void = () => {};
  let toggleDictation: () => void = () => {};
  let editorPasteHandler: ((raw: string) => void) | null = null;

  const sttTarget = resolveSttTarget(resolved, llmClient);

  const onQuit = buildOnQuitHandler(sessionManager, core.extensions);
  // Teardown pairs with every exit path: restore the terminal first so
  // the goodbye rows land on a plain screen via passthrough stdout. An
  // in-flight dictation recording exits with the session too.
  const exitSession = bridge
    ? (): void => {
        cancelDictation();
        bridge.shutdown();
        onQuit();
      }
    : onQuit;

  if (bridge) {
    // The prompt text is echoed into committed rows on submit, so the bridge
    // tracks it (the same string the readline prompt used to carry).
    bridge.setPrompt(`(${resolved.model})> `);

    // Bracketed-paste payloads on the editor path: multi-line (or long)
    // pastes collapse into an inline `[Paste #N - M lines]` marker in the
    // buffer with the real content restored by normalize() at submit; short
    // single-line pastes insert as-is. config record is untyped; the
    // constructor validates and fails loud on a missing or invalid value.
    const pasteMarkers = new EditorPasteMarkers({
      pasteMarkerMinChars: uiCli.pasteMarkerMinChars as number,
      insert: (text) => bridge.editor?.insertText(text),
    });
    normalizeLine = (line) => pasteMarkers.normalize(line);
    resetPasteState = () => pasteMarkers.onInterrupt();
    editorPasteHandler = (raw) => pasteMarkers.handlePaste(raw);

    // Ctrl+X dictation on the editor path: it binds from the editor's
    // unhandled-key event (the first editor mount left ctrl-x unhandled) and
    // the transcript lands at the cursor via the view -- never auto-sent.
    if (sttTarget) {
      const dictationCore = new DictationCore({
        target: sttTarget,
        capture: options.dictation?.capture,
        transcribe: options.dictation?.transcribe,
        hooks: {
          recording: () => sink.log("● Recording… press Ctrl+X to stop"),
          transcribing: () => sink.log("Transcribing…"),
          transcript: (text) => bridge.editor?.insertText(text),
          failed: (err) => sink.log(`Dictation failed: ${formatError(err)}`),
        },
      });
      toggleDictation = () => dictationCore.toggle();
      cancelDictation = () => dictationCore.cancel();
    }
  } else {
    const createReadline = options.createReadline || readline.createInterface;

    rl = createReadline({
      input: process.stdin,
      output: process.stdout,
      prompt: `(${resolved.model})> `,
      completer: buildReadlineCompleter(sessionManager, core),
    });

    // Intercept bracketed paste before readline: pasted payloads become inline
    // `[Paste #N - M lines]` markers (real content restored in `lineHandler`),
    // except short single-line pastes which are inserted as-is.
    const paste = new ClipboardPasteInterceptor(rl, {
      pasteMarkerMinChars: uiCli.pasteMarkerMinChars as number,
    });

    // Ctrl+X dictation: sits in front of the paste chain, swallows only the
    // Ctrl+X byte. Disables itself when no STT target resolved (no sttUrl and
    // no audio-capable registry model) or input is not a TTY.
    const dictation = new DictationInterceptor(rl, { target: sttTarget });

    normalizeLine = (line) => paste.normalize(line);
    resetPasteState = () => paste.onInterrupt();
    cancelDictation = () => dictation.cancel();
  }

  const channel = new CliChannel({
    sessionManager,
    sessionId: sessionManager.sessionId()!,
    sink,
    rl,
    onQuit: exitSession,
  });

  // Define the line handler
  let lineHandler: (line: string) => Promise<void>;

  const addLineHandler = (handler: (line: string) => void) => {
    rl?.on("line", handler);
  };

  // The prompt surface handleSlashCommand drives: readline on the legacy
  // path; on the editor path there is nothing to repaint (the frame keeps the
  // live editor row on screen) and close() performs the bridge teardown that
  // readline's "close" event used to trigger on /quit.
  const uiHost: PromptUi = bridge
    ? { prompt: () => {}, close: () => bridge.shutdown(), redraw: () => bridge.redraw() }
    : (rl as readline.Interface);

  // Listen for model changes and update the prompt: the mounted editor's
  // frame is the prompt painter when the bridge is up, readline's echo when
  // it is not.
  core.hooks.on(HOOKS.MODEL_CHANGE, ({ newModel }) => {
    if (bridge) bridge.setPrompt(`(${newModel})> `);
    else (rl as readline.Interface).setPrompt(`(${newModel})> `);
  });

  // Re-display prompt after agent finishes
  core.hooks.on(HOOKS.TURN_END, ({ stopped }) => {
    if (stopped) {
      // Status row: the settled turn drops the working/lane-wait hints;
      // the working-edge close stamps the worked/last-response segments
      // (idempotent against the bus's working:false, either order).
      bridge?.endTurn();
      setImmediate(() => {
        sink.log("");
        // The editor path has no readline to re-prompt: its frame is
        // persistently on screen.
        if (!bridge) (rl as readline.Interface).prompt();
      });
    }
  });

  registerShellCompletion(core.completion, !!shellMode);

  async function handleShellMode(trimmed: string) {
    const match = trimmed.match(SEND_TO_ASSISTANT_SUFFIX_RE);
    const sendToAssistant = !!match;
    const note = sendToAssistant ? (match[1] || "").trim() : "";
    const cmd = sendToAssistant ? trimmed.replace(SEND_TO_ASSISTANT_SUFFIX_RE, "").trim() : trimmed;

    const firstWord = cmd.split(/\s+/)[0];

    // Everything above the suspend below must stay synchronous (no await,
    // no spawn): keystrokes that arrive after submit belong to the child,
    // and the editor may not eat any of them.
    if (!firstWord || firstWord.length < MIN_CMD_LEN || IGNORED_CMDS.has(firstWord) || !isSystemCommand(firstWord)) {
      return false;
    }
    
    // The child handoff: rl.pause() is the legacy half of the bracket
    // and a no-op on the editor path, which has no readline; while the
    // renderer is mounted the real work is bridge.suspend() -- it releases
    // the input listeners AND pauses the stream with the real pause
    // installIoPatches stashed (detaching alone is not enough: Bun's stdin
    // poller keeps pulling tty bytes into the JS buffer and the child
    // starves, shredding arrow escapes). The paired restore resumes the
    // stream, re-attaches the listeners and repaints on child exit; settled
    // shell output lands before the rows printed below.
    rl?.pause();
    const resumeChildTerminal = bridge?.suspend(process.stdin);
    const result = await executeShellCommand(cmd, {
      captureOutput: sendToAssistant,
    });
    resumeChildTerminal?.();
    rl?.resume();
    uiFlush();

    if (sendToAssistant) {
      const notePart = note ? `Note: ${note}\n\n` : "";
      const msg = `I ran: ${cmd}\n\n${notePart}Output:\n${result.content || "(no output)"}`;
      await channel.send(msg);
    } else {
      if (result.content) {
        sink.log(result.content);
      } else if (result.error) {
        sink.log(`${result.error}`);
      }
      if (result.exitCode != 0) {
        sink.log(`[exec: exit code ${result.exitCode}]`);
      }
    }
    rl?.prompt();
    return true;
  };

  lineHandler = async (line: string) => {
    const trimmed = normalizeLine(line).trim();

    if (!trimmed) {
      rl?.prompt();
      return;
    }

    if (trimmed.startsWith("/")) {
      const cmdText = trimmed.slice(1).trim();
      // `resolved` rides along for /fence: the live plane posture is the one
      // thing the slash surface cannot derive from the session itself.
      handleSlashCommand(cmdText, sessionManager, channel, uiHost, exitSession, resolved);
      return;
    }

    if (shellMode) {
      const handled = await handleShellMode(trimmed);
      if (handled) return;
    }

    await channel.send(trimmed);
  };

  // Create the input interface for question tool
  const setupInput =
    options.setupInput ||
    (bridge
      ? () => {
          currentInput = new EditorCliInput(bridge, normalizeLine);
        }
      : () => {
          currentInput = new AsyncInteractiveCliInput(
            rl as readline.Interface,
            lineHandler,
            addLineHandler,
            normalizeLine,
          );
        });
  setupInput();

  const handleSigint =
    options.onSIGINT ||
    (() => {
      channel.interrupt();
      // Drop any in-flight dictation recording with the interrupted turn.
      cancelDictation();
      // Blank readline's line buffer. The editor path has no buffer to blank
      // (the view stashed the draft itself before firing the interrupt event,
      // and the bridge already pinned the echoed rows -- flushing the echo
      // again here would commit them twice).
      if (rl) {
        (rl as { line: string; cursor: number }).line = "";
        (rl as { line: string; cursor: number }).cursor = 0;
      }
      resetPasteState();
      // A stopped turn claims nothing: straight to the plain title.
      title.idle();
      sink.log("\nInterrupted (/quit, /exit, or ctrl-d to exit)");
      rl?.prompt();
    });

  // ── Terminal title edges ──────────────────────────────────────────────
  // The title follows the CURRENT session on BOTH renderer paths: the split
  // chrome row already taps this stream for its own row, legacy has no other
  // tap. A swapped-away session's turn is dead: straight to idle, no claim.
  let runErrorSeen = false;
  const feedTitleEvent = (ev: OutputEvent): void => {
    switch (ev.type) {
      case OUTPUT_EVENT.SESSION_STATE:
        if (ev.key !== "working") return;
        if (ev.value === true) {
          runErrorSeen = false;
          title.start();
        } else if (runErrorSeen) {
          title.error();
        } else {
          title.done();
        }
        return;
      case OUTPUT_EVENT.COMMAND_RESULT:
        // The bus's turn-catch marker: the failed turn's error edge.
        if (ev.isRunError === true) runErrorSeen = true;
        return;
      case OUTPUT_EVENT.TOOL_CALL:
        title.toolCall();
        return;
      case OUTPUT_EVENT.TOOL_RESULT:
        if (ev.error) title.stuck(ev.toolName, ev.toolCallId);
        return;
    }
  };
  let detachTitle: (() => void) | null = null;
  const attachTitle = (sessionId: string): void => {
    detachTitle?.();
    detachTitle = sessionManager.onSessionEvents(sessionId, feedTitleEvent);
    title.idle();
  };
  attachTitle(sessionManager.sessionId() ?? "");
  core.hooks.on(HOOKS.SESSION_SWAP, () => {
    const swapped = sessionManager.sessionId();
    if (swapped) attachTitle(swapped);
  });

  if (bridge) {
    // Editor input mount: submit/interrupt/quit replace readline's
    // line/SIGINT/close listeners, popup answers Tab synchronously, and
    // unhandled keys carry the ctrl-x dictation toggle. The KeySource attaches
    // HERE, after bridge.mount() established raw mode + bracketed paste
    // (mount() is idempotent), and stopping input only ever means detaching
    // listeners -- stray pauses stay neutered (the stray-pause pitfall); the
    // one pause that does land is suspend()'s real pause during a child handoff.
    bridge.mount();
    // Session-scoped completion-ignore posture (no persistence, no config
    // key): Alt+I flips it (the chord is shared with the webui). The popup
    // model has no footer seam, so each flip prints one transcript line;
    // an open popup re-answers immediately via refreshOpenPopup.
    let respectsIgnores = true;
    const editorCompleter = buildEditorCompleter(sessionManager, core, () => bridge.editor, !!shellMode, {
      respectIgnores: () => respectsIgnores,
    });
    bridge.mountEditorInput(options.keySource ?? new StdinKeySource(process.stdin), {
      submit: (line) => {
        // Fire-and-forget like the readline "line" wiring, with the
        // rejection reported instead of left dangling.
        void lineHandler(line).catch((e: unknown) => {
          sink.log(formatError(e));
        });
      },
      interrupt: handleSigint,
      quit: options.onClose || exitSession,
      popup: (word, from) => {
        // The completion popup is suppressed while a question owns the
        // input (numbers + free text need no interference).
        if (bridge.questionMode) return undefined;
        return editorCompleter(word, from);
      },
      unhandled: (key) => {
        if (key === "ctrl-x") toggleDictation();
        else if (key === "alt-i") {
          respectsIgnores = !respectsIgnores;
          sink.log(
            respectsIgnores
              ? "[completions] ignores on -- Alt+I includes them"
              : "[completions] ignores off -- Alt+I re-enables",
          );
          editorCompleter.refreshOpenPopup();
        }
      },
    });
    if (bridge.editor && editorPasteHandler) {
      // Raw paste payloads route to the marker controller instead of the
      // view's default as-is insertion.
      bridge.editor.pasteHandler = editorPasteHandler;
    }
    if (bridge.editor && Array.isArray(uiCli.newLineKeys)) {
      // Default ["alt-enter", "ctrl-j"] from the extension schema; a user set
      // replaces it wholesale (Enter itself is never rebindable here).
      bridge.editor.newLineKeys = new Set(
        (uiCli.newLineKeys as string[]).map((k) => String(k).trim().toLowerCase()).filter((k) => k !== ""),
      );
    }

    // ── Status line + queue chip ─────────────────────────────────────────
    // Tap the session's event fan-out (the same seam Channel uses; N
    // subscribers supported). Working edges, lane-wait, and the footer-style
    // segments (ctx pair, producing-call time) come from bus events; the
    // TURN_END hook below settles the row when a turn stops; cost exists
    // only while the modelPricing key is configured (dark by default).
    // The row never shows a number the session has not attested.
    const pricing = resolved.modelPricing;
    let pricedModel = String(resolved.model ?? "");
    let usage: CostableUsage | null = null;
    const sessionCost = (): string | null => {
      if (!usage || !isPricingConfigured(pricing)) return null;
      const price = findModelPrice(pricing, pricedModel);
      if (!price) return null;
      const total = computeTokenCost(usage, price).total;
      return formatUsd(total);
    };
    // Status row #N counts the current context's user and assistant messages.
    // It is separate from the visible-message ordinals used by /rewind and /fork.
    const refreshIndex = (): void => {
      const agent = sessionManager.getAgent();
      const count = agent
        ? agent.getMessages().filter((m) => m.role === "user" || m.role === "assistant").length
        : 0;
      bridge.updateStatus({ messageIndex: count > 0 ? count : null });
    };
    const isCurrentAgent = (a: unknown): boolean => a === sessionManager.getAgent();
    // Assistant responses do not all emit ASSISTANT_MESSAGE; the context hook
    // observes the actual append for both roles.
    core.hooks.on(
      HOOKS.CONTEXT_MESSAGE,
      ({ agent, message }: { agent?: unknown; message?: Message }) => {
        if (!isCurrentAgent(agent)) return;
        if (message?.role === "user" || message?.role === "assistant") refreshIndex();
      },
    );
    core.hooks.on(HOOKS.CONTEXT_REPLACED, ({ agent }: { agent?: unknown }) => {
      if (isCurrentAgent(agent)) refreshIndex();
    });
    core.hooks.on(HOOKS.CONTEXT_REWOUND, ({ agent }: { agent?: unknown }) => {
      if (isCurrentAgent(agent)) refreshIndex();
    });
    // ── The chrome subscription follows the CURRENT session ──────────────
    // onSessionEvents keys handlers by session id, and both /fork and a
    // /sessions cold resume move the current session to a fresh id. Staying
    // subscribed to the boot id would strand the row twice over: the new
    // session's working edge, in-flight calls and queue chip would never
    // arrive, while the abandoned session's cost/ctx numbers kept painting
    // under it -- an unattested claim, which is exactly what this row is
    // built never to do. So: one named handler, re-attached on every swap.
    let chromeSessionId = sessionManager.sessionId() ?? "";
    let detachChrome: (() => void) | null = null;
    const attachChrome = (sessionId: string): void => {
      if (detachChrome) detachChrome();
      chromeSessionId = sessionId;
      // Neither of the previous session's attested numbers describes this
      // one: cost goes dark until this session's own TOKEN_USAGE lands, and
      // the pricing key follows the session's own model.
      usage = null;
      pricedModel = String(sessionManager.getAgent()?.model ?? resolved.model ?? "");
      detachChrome = sessionManager.onSessionEvents(sessionId, (ev) => handleChromeEvent(ev));
      // The abandoned session's turn is not this session's turn: settle the
      // working/lane hints it may have left, drop its dead in-flight and
      // nested rows (the same dead-stream rule the working:false edge
      // applies), then take its numbers down with it -- a swapped-in row that
      // still showed the old session's cost or ctx gauge would be the
      // unattested claim this row forbids.
      bridge.updateStatus({ working: false, laneWait: false });
      bridge.clearInflightCalls();
      // The abandoned session's queued items are not this session's queue:
      // its chip must not ride under the new session's frame.
      bridge.setQueueChip(0, "");
      bridge.endAttemptOutput();
      nested?.clearAll();
      bridge.updateStatus({
        cost: sessionCost(),
        ctxUsed: null,
        ctxTotal: null,
        callMs: null,
        workedMs: null,
        lastAtMs: null,
      });
    };
    // Fork, /switch and the cold resume: the row tracks the session it moved to.
    core.hooks.on(HOOKS.SESSION_SWAP, () => {
      const swapped = sessionManager.sessionId();
      if (swapped) attachChrome(swapped);
      refreshIndex();
    });
    refreshIndex();

    // ── Session browser (/sessions) ──────────────────────────────────────
    // The split renderer mounts the interactive picker; every other surface
    // keeps Channel.handleSessions' plain-text list (the hook is installed
    // ONLY on this branch). Cost attests only for the session this chrome
    // subscription tracks (its own TOKEN_USAGE frames) and only while
    // modelPricing is configured -- every other row omits the column.
    const taskManager = sessionManager.getTaskManager();
    channel.sessionBrowser = createSessionBrowser({
      liveSessions: () =>
        sessionManager.sessionIds().flatMap((id) => {
          const info = sessionManager.getSessionInfo(id);
          return info ? [{ id: info.id, model: info.model, profile: info.profile }] : [];
        }),
      currentId: () => channel.getCurrentSessionId(),
      joinedWorkers: async () =>
        taskManager ? await taskManager.joinedAgentSessionIds() : new Set<string>(),
      taskDescriptions: async () => {
        // The webui search-label grammar: sidecar lineage UNION this
        // lifetime's task registry (records the boot snapshot cannot see).
        const descs = new Map<string, string>();
        if (taskManager) {
          for (const rec of await taskManager.lineageTasks()) {
            if (rec.agentSessionId !== null) descs.set(rec.agentSessionId, rec.description);
          }
          for (const info of taskManager.listTasks()) {
            if (info.agentSessionId) descs.set(info.agentSessionId, info.description);
          }
        }
        return descs;
      },
      costOf: (id) => (id === chromeSessionId ? sessionCost() : null),
      search: defaultSearch,
      currentRunning: () => {
        const id = sessionManager.sessionId();
        return id !== null && sessionManager.isSessionRunning(id);
      },
      resumeCold: async (id) => {
        // The launch-resume path, reused: swap builds through
        // buildInteractiveAgent, which restores the log into the adopted id
        // and applies the index-attested model precedence with the honest
        // no-attestation warning. Retarget the channel like the /fork flow
        // does, then drain the restored log's pending questions through the
        // same seam launch uses.
        await sessionManager.swap({ ...cli, sessionId: id });
        channel.attach(id);
        channel.switchSession(id);
        drainPendingResumeQuestions(
          sessionManager.getAgent(),
          () => {
            sessionManager.getBus(id)?.enqueue("", { continuation: true });
          },
          (e: unknown) => sink.log(formatError(e)),
        );
      },
      activator: {
        isLive: (id) => sessionManager.getSessionInfo(id) !== null,
        isAttached: (id) => channel.attachedSessions.has(id),
        attach: async (id) => {
          await channel.handleAttach(`attach ${id}`);
        },
        switchTo: async (id) => {
          await channel.handleSwitch(`switch ${id}`);
        },
      },
      clock: new SystemClock(),
      now: () => Date.now(),
      output: (text) => sink.log(text),
      editor: () => bridge.editor,
      paintRows: (source) => bridge.setListPicker(source),
      repaint: () => bridge.repaintFrame(),
      // The picker rows are frame chrome, so they ride the height budget: a
      // short terminal gets a shorter list rather than a one-line editor.
      maxRows: Math.max(3, Math.min(LIST_PICKER_MAX_ROWS, Math.floor(bridge.capture.rows / 3))),
    });

    const handleChromeEvent = (ev: OutputEvent): void => {
      switch (ev.type) {
        case OUTPUT_EVENT.SESSION_STATE:
          if (ev.key === "working") {
            bridge.updateStatus({ working: ev.value === true });
            // Turn over (done, cancelled, errored): any call still "in
            // flight" on the frame is a dead stream -- drop the row, and no
            // later reset may claim this turn's bytes for the marker.
            if (ev.value === false) {
              bridge.clearInflightCalls();
              bridge.endAttemptOutput();
              // Same dead-stream rule for the nested tree: nothing will
              // answer an open inner row after the turn stops.
              nested?.clearAll();
            }
          } else if (ev.key === "model") {
            pricedModel = String(ev.value ?? "");
            bridge.updateStatus({ cost: sessionCost() });
          }
          return;
        case OUTPUT_EVENT.SYSTEM_MESSAGE:
          if (ev.content.startsWith("Waiting for provider lane")) {
            bridge.updateStatus({ laneWait: true });
          }
          // A visible harness row: the previous attempt's bytes settled live.
          bridge.endAttemptOutput();
          return;
        case OUTPUT_EVENT.TOOL_CALL_DELTA:
          // In-flight tool call: one frame row per wire index, composed with
          // the sink's summarizer/highlighters (palette decides color, the
          // tool's metadata argDisplay drives folding and shell syntax).
          bridge.setInflightCall(
            ev.index,
            inflightCallText(
              ev.name,
              ev.args,
              palette,
              core.toolRegistry?.getMetadata(ev.name)?.argDisplay,
            ),
          );
          bridge.updateStatus({ laneWait: false });
          // Bytes of the live attempt (a reset before the boundary marks them).
          bridge.markAttemptOutput();
          return;
        case OUTPUT_EVENT.TOOL_CALL:
          // A PARENTED call is inner activity: its ↳ rows are the nested
          // view's state, not frame chrome -- the in-flight row belongs to
          // the model's own streaming and must survive inner events.
          if (parentOf(ev) !== null) return;
          // The committed line is about to print through the sink; the
          // in-flight row would duplicate it -- clear first (idempotent).
          bridge.clearInflightCalls();
          // First sign the turn is actually running: the lane wait is over.
          bridge.updateStatus({ laneWait: false });
          bridge.endAttemptOutput();
          return;
        case OUTPUT_EVENT.TOOL_RESULT:
          // Parented answers stay the nested view's business too (the sink
          // wrap commits their rows; nothing here to settle).
          if (parentOf(ev) !== null) return;
          // Covers the paths that answer a call without ever emitting
          // TOOL_CALL (invalid name, unavailable tool). Idempotent after
          // the TOOL_CALL clear.
          bridge.clearInflightCalls();
          bridge.endAttemptOutput();
          return;
        case OUTPUT_EVENT.STREAM_RESET:
          // Mid-stream provider failure being retried: the dead attempt's
          // partial line and in-flight call rows must not sit under the
          // retry's fresh deltas. (The legacy sink clears its own buffers
          // via its emitStreamReset override.)
          bridge.resetStream();
          return;
        case OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED:
          // A PROVIDER_RESPONSE handler rewrote the streamed body after the
          // last chunk (the notes-store expansion lever): the frame's open streaming
          // row is corrected in place. Committed scrollback is write-once and
          // stays raw (the same ceiling resetStream documents); no open row is
          // a no-op, never an append.
          bridge.replaceStreamingText(ev.content);
          return;
        case OUTPUT_EVENT.USER_MESSAGE:
          // Input echoed into context: the sent-message count moves.
          refreshIndex();
          bridge.endAttemptOutput();
          return;
        case OUTPUT_EVENT.STREAMING_CHUNK:
          // First sign the turn is actually running: the lane wait is over.
          bridge.updateStatus({ laneWait: false });
          // Bytes of the live attempt: a reset before the next boundary marks
          // them as dead-but-shown for the marker (split-bridge resetStream).
          bridge.markAttemptOutput();
          return;
        case OUTPUT_EVENT.STREAMING_REASONING_CHUNK:
          // First sign the turn is actually running: the lane wait is over.
          bridge.updateStatus({ laneWait: false });
          // Mark ONLY when the reasoning bytes can actually render here: the
          // agent emits reasoning chunks unconditionally, and the SINK drops
          // them under hideThinking (cli.ts emitStreamingReasoningChunk). The
          // frame receives stream bytes only through the sink, so with
          // thinking hidden the bridge holds nothing and a reset must not
          // claim dead bytes that were never shown (the marker would
          // announce a duplication that cannot exist). sink.hideThinking is
          // the live value: config/CLI at construction, every SESSION_STATE
          // hideThinking toggle (/thinking) the sink itself consumes.
          if (!sink.hideThinking) bridge.markAttemptOutput();
          return;
        case OUTPUT_EVENT.THINKING:
        case OUTPUT_EVENT.ASSISTANT_MESSAGE:
          // First sign the turn is actually running: the lane wait is over.
          bridge.updateStatus({ laneWait: false });
          // Non-streaming output: the previous attempt's bytes settled live.
          bridge.endAttemptOutput();
          // A committed response also enters the sent-message count.
          if (ev.type === OUTPUT_EVENT.ASSISTANT_MESSAGE) refreshIndex();
          return;
        case OUTPUT_EVENT.TOKEN_USAGE: {
          // The producing call completed: its streamed text is a committed
          // response now, so a later reset cannot claim it as dead.
          bridge.endAttemptOutput();
          usage = {
            promptTokens: ev.sessionPromptTokens,
            cachedTokens: ev.sessionCachedTokens,
            completionTokens: ev.sessionCompletionTokens,
          };
          // Footer-style segments from the same in-process frame the webui
          // reads (no wire/protocol path): ctx used/total and call =
          // durationMs, the agent's measured span (agent.ts run()).
          // Unattested fields patch NOTHING: the last honest value held this
          // turn stays (webui's rule), and a frame with no usable
          // used-number renders no gauge. used = max(reported totalTokens,
          // image-aware estimate) -- the honest floor when the provider
          // excludes image payloads from its numbers (2026-11-18 incident),
          // same rule as the sidebar's #trackUsage cache.
          const attested = (n: unknown): number =>
            typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
          const honestCtxUsed = Math.max(attested(ev.totalTokens), attested(ev.estimatedContextTokens));
          bridge.updateStatus({
            cost: sessionCost(),
            ...(honestCtxUsed > 0 ? { ctxUsed: honestCtxUsed } : {}),
            ...(Number.isFinite(ev.contextWindow) && ev.contextWindow > 0 ? { ctxTotal: ev.contextWindow } : {}),
            ...(typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs >= 0
              ? { callMs: ev.durationMs }
              : {}),
          });
          return;
        }
        case OUTPUT_EVENT.QUEUE_UPDATE:
          bridge.setQueueChip(ev.pending, ev.preview);
          return;
      }
    };
    attachChrome(chromeSessionId);
  } else {
    const legacyRl = rl as readline.Interface;
    legacyRl.on("line", lineHandler);
    legacyRl.on("SIGINT", handleSigint);
    // Ctrl+D (EOF) closes readline: shut down through the shared handler so the session id still prints.
    // options.onClose overrides (tests).
    legacyRl.on("close", options.onClose || exitSession);
  }

  // Mid-question resume: re-present the restored log's unanswered questions
  // before the first prompt; the TURN_END hook re-prompts when done.
  if (!drainPendingResumeQuestions(agent ?? undefined, () => {
    // Through the bus like every other turn: lane bookkeeping applies and
    // a mid-continuation prompt queues instead of racing.
    sessionManager.getBus(agent!.sessionId)?.enqueue("", { continuation: true });
  }, (e: unknown) => {
    sink.log(formatError(e));
    rl?.prompt();
  })) {
    // First prompt on the legacy path; the editor path's mounted input is
    // already painting the prompt row inside the frame.
    rl?.prompt();
  }

  // Keep the process alive until the bus ends. SessionManager.create already
  // started the run loop; bus.run() is join-idempotent, so this JOINS that
  // loop (it used to start a second consumer on the same queue — the
  // duplicate-delivery bug; see MessageBus.#ensureLoop).
  const bus = sessionManager.getBus(sessionManager.sessionId()!);
  if (bus) {
    await bus.run();
  }
}

/**
 * The slice handleSlashCommand needs to redraw the prompt after a command
 * finishes (and to tear the input down on /quit): readline satisfies it on
 * the legacy path, the editor path passes a no-op host whose close() runs
 * the bridge teardown.
 */
export interface PromptUi {
  prompt(): unknown;
  close(): unknown;
  /** Split renderer only: purge scrollback and reprint the transcript. Absent on legacy. */
  redraw?(): unknown;
}

export function handleSlashCommand(
  cmdText: string,
  sessionManager: SessionManager,
  channel: CliChannel,
  ui: PromptUi,
  onQuit: () => void,
  resolved?: Record<string, unknown> | null,
): void {
  const cmd = parseCommand(cmdText);

  // UI-only commands handled directly by the UI layer
  switch (cmd.type) {
    case Command.Help:
      uiOut(HELP_TEXT);
      ui.prompt();
      return;

    case Command.Quit:
      ui.close();
      onQuit();
      return;

    case Command.Redraw:
      // Split renderer only (recovery, same path as ctrl-l): purge
      // scrollback, reprint the transcript, repaint the frame. Legacy has no
      // managed region to recover -- say so instead of silently re-prompting.
      if (ui.redraw) ui.redraw();
      else uiOut("/redraw needs the split renderer (uiInteractiveCli.renderer: \"split\").");
      ui.prompt();
      return;

    case Command.Sessions:
    case Command.Attach:
    case Command.Detach:
    case Command.Switch:
      // Live-session (channel) commands run through the SAME Channel
      // handlers read-loop channels use: /sessions opens the interactive
      // browser where the split renderer installed one (Channel.handleSessions
      // consults the hook), else prints the plain-text list; attach/detach/
      // switch run the typed-command paths verbatim. The handler is async
      // (the browser reads the session index and the pin store before it
      // paints), so the prompt redraws first and a failure lands on the
      // transcript instead of an unhandled rejection.
      channel.handleChannelCommand(cmdText).then(
        () => ui.prompt(),
        (err: unknown) => {
          uiOut(`Command failed: ${formatError(err)}`);
          ui.prompt();
        },
      );
      return;

    case Command.Fence: {
      // Per-session runtime exec-fence toggle: decided and applied in
      // fence-command.ts (the inline-plane refusal and the transcript notice
      // live with it). It applies to the CALLING session only; other sessions
      // and future subagent sessions follow the boot config. The decision
      // needs the resolved plane posture, so the session hands its resolved
      // bag in; the notice itself is a logged transcript record (harness
      // system-notice via agent.addMessage) on this session's log, never just
      // channel output -- the session log stays the audit trail of posture
      // changes.
      const sessionId = sessionManager.sessionId();
      if (!sessionId) {
        uiOut("Fence: no active session to toggle. Nothing changed.");
      } else {
        const outcome = fenceCommand(
          cmd.value,
          resolved ?? null,
          sessionManager.getAgent() ?? null,
          sessionId,
        );
        uiOut(outcome.output);
      }
      ui.prompt();
      return;
    }
  }

  sessionManager.executeCommand(sessionManager.sessionId()!, cmdText).then(
    (action: number | undefined) => {
      if (cmd.type === Command.Fork || cmd.type === Command.New) {
        // Successful branch/new only (a running-session rejection or failure returns ERROR and
        // current still points at the source). The manager switched to the new session; retarget
        // this channel's input and event subscription onto it -- THEN enqueue the optional fork
        // prompt, so no output fires before anyone is listening.
        // The source session stays attached, reachable via /switch back.
        const switchedSessionId = sessionManager.sessionId();
        if (switchedSessionId && action !== undefined && !(action & ACTIONS.ERROR)) {
          channel.attach(switchedSessionId);
          channel.switchSession(switchedSessionId);
          if (cmd.type === Command.Fork) {
            const { prompt } = parseForkArg(cmd.value ?? "");
            if (prompt) {
              sessionManager.enqueue(switchedSessionId, prompt);
            }
          }
        }
      }
      if (!action || !(action & ACTIONS.PROMPT)) {
        uiOut("");
        ui.prompt();
      }
    },
    (err: unknown) => {
      // Surface the failure before restoring the prompt (same shape as the
      // resume-continuation catch: formatted error, then prompt).
      uiOut(`Command failed: ${formatError(err)}`);
      uiOut("");
      ui.prompt();
    },
  );
}

/** Create the interactive-cli extension. */
export function create(_core: CoreContext): ExtensionInstance {
  return {
    hooks: {
      [HOOKS.CLI_SUBCOMMANDS_REGISTER]: async (registry) => {
        registry.register("cli", {
          description: "Interactive CLI session",
          handler: async (cli: CliArgv, core: CoreContext) => {
            await runInteractiveSession(cli, core);
            return 0;
          },
        });
      },

      [HOOKS.AGENT_TOOL_CONTEXT]: (payload) => {
        const toolCtx = payload.toolCtx;
        if (currentInput) {
          toolCtx.set("input", currentInput);
        }
      },
    },

    cleanup: async () => {
      currentInput = null;
    },
  };
}
