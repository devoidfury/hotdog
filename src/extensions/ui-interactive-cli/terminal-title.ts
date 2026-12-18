// The xterm window title on the run-state edges -- the same edge set the
// webui run-state chip reads (webui/ui/run-state.ts): working on a turn
// start, stuck on a blocked/timed-out tool result (naming the tool or call
// id), done/error at the turn's end, plain title when idle.
//
// The escape is OSC 0 + OSC 2, BEL-terminated, written as ONE chunk through
// the seam index.ts binds BEFORE the split mount patches stdout: the patched
// write commits transcript rows, and a title escape must never ride the line
// channel. Labels are control-free (a stray BEL would end the OSC early),
// and teardown clears the title so a dead session leaves no stale one.

export const TITLE_CLEAR_MS = 2500;

export type TitleState = "working" | "stuck" | "done" | "error";

/** The OSC 0 window-title escape for `label` (BEL-terminated). */
export function titleEscape(label: string): string {
  return `\x1b]0;${label}\x07`;
}

/** OSC 0 AND OSC 2 for `label`, one chunk. Terminals honour one or the
 *  other (and tmux passes neither through unless set-titles is on), so both
 *  ride; a duplicate title write is a no-op everywhere. */
export function titleEscapes(label: string): string {
  return `${titleEscape(label)}\x1b]2;${label}\x07`;
}

/** Control bytes cannot ride an OSC title: a stray BEL would end it early. */
function sanitize(label: string): string {
  return label.replace(/[\x00-\x1f\x7f]/g, " ");
}

export interface TerminalTitleOptions {
  /** The byte seam (stdout's pre-patch write in the real session). */
  write(s: string): void;
  /** false = no escape is ever written (uiInteractiveCli.terminalTitle). */
  enabled?: boolean;
  /** How long done/error ride before idle (mirrors webui RUN_CLEAR_MS). */
  clearMs?: number;
  /** Injectable timers so tests drive the clear without wall clock. */
  schedule?(cb: () => void, ms: number): unknown;
  cancel?(handle: unknown): void;
}

export class TerminalTitle {
  /** null = idle (plain title); else the state currently up. */
  #state: TitleState | null = null;
  #detail = "";
  #timer: unknown = null;
  readonly #opts: TerminalTitleOptions;

  constructor(opts: TerminalTitleOptions) {
    this.#opts = opts;
  }

  #write(label: string): void {
    if (this.#opts.enabled === false) return;
    this.#opts.write(titleEscapes(label));
  }

  #cancelTimer(): void {
    if (this.#timer !== null) {
      if (this.#opts.cancel) this.#opts.cancel(this.#timer);
      else clearTimeout(this.#timer as ReturnType<typeof setTimeout>);
      this.#timer = null;
    }
  }

  #label(): string {
    switch (this.#state) {
      case "working": return "Working";
      case "stuck": return `Stuck: ${this.#detail || "tool call"}`;
      case "done": return "Done";
      case "error": return "Error";
      case null: return "";
    }
  }

  /** A turn started: supersedes any stale glyph and arms working. */
  start(): void {
    this.#cancelTimer();
    this.#state = "working";
    this.#write(this.#label());
  }

  /** A tool call went out: demotes a stuck label back to working. No-op
   *  in any other state (the run was never stuck). */
  toolCall(): void {
    if (this.#state !== "stuck") return;
    this.#state = "working";
    this.#write(this.#label());
  }

  /** The harness reported a blocked or timed-out call: stuck, naming the
   *  tool (else the call id). Ignored outside an in-flight run. */
  stuck(name: string | undefined, toolCallId: string | undefined): void {
    if (this.#state !== "working" && this.#state !== "stuck") return;
    this.#state = "stuck";
    this.#detail = sanitize(name ?? toolCallId ?? "");
    this.#write(this.#label());
  }

  /** A turn committed cleanly / failed: the glyph rides, then idle. */
  done(): void {
    this.#settle("done");
  }

  error(): void {
    this.#settle("error");
  }

  #settle(state: TitleState): void {
    this.#cancelTimer();
    this.#state = state;
    this.#write(this.#label());
    this.#timer = (this.#opts.schedule ?? ((cb: () => void, ms: number) => setTimeout(cb, ms)))(
      () => {
        this.#timer = null;
        this.idle();
      },
      this.#opts.clearMs ?? TITLE_CLEAR_MS,
    );
  }

  /** Idle: restore the plain title. A stopped or dropped turn claims
   *  nothing and lands here directly; the done/error timer lands here too.
   *  No-op when already idle, so teardown is idempotent. */
  idle(): void {
    this.#cancelTimer();
    if (this.#state === null) return;
    this.#state = null;
    this.#detail = "";
    this.#write("");
  }

  /** Re-write the title currently up, for the row-commit seam: a prompt
   *  redraw (the shell's own PS1/PROMPT_COMMAND) or a terminal that drops
   *  the escape off-screen can leave the label stale between edges, and a
   *  committed row is the next honest moment to correct it. No-op when idle
   *  (nothing to re-assert) and when the title is disabled. */
  reassert(): void {
    if (this.#state === null) return;
    this.#write(this.#label());
  }
}