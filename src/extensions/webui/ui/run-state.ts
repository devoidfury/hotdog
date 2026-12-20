/// <reference lib="dom" />
// Run-state visibility: document.title plus the header chip (#run-state-chip,
// rendered by header.tsx). The state source is the SAME edge set the footer
// and the hidden-tab sinks already read -- workingAtom flips (the turn
// boundary), the error frame behind it, and toolResult error frames (the
// harness reporting a blocked/timed-out call). No second state source: every
// entry point below is called from a seam that already fires.
//
// Transitions: working on a run start; stuck on a toolResult error while a
// run is in flight (demoted back to working by the next toolCall frame);
// done briefly after a clean turn commit; error on a failed turn; a stopped
// or dropped turn claims nothing and goes straight to idle. Idle restores
// the plain title and empties the chip. done/error clear through one timer,
// so the glyph never outlives its moment by accident.

import { reactiveState } from "./utils.ts";
import { restoreTitle, titleBase } from "./title-base.ts";

export type RunState = "working" | "stuck" | "done" | "error";

/** How long the done/error glyph rides before idle. */
export const RUN_CLEAR_MS = 2500;

// Atom value encoding: null = idle, else `${state}:${detail}` (detail is the
// stuck call's name or id, "" when unnamed). A string keeps reactiveState's
// change-detection exact -- an object value would fire on every set.
export const runStateAtom = reactiveState<string | null>(null);

let clearTimer: ReturnType<typeof setTimeout> | null = null;

function parse(value: string): { state: RunState; detail: string } {
  const at = value.indexOf(":");
  return { state: value.slice(0, at) as RunState, detail: at === -1 ? "" : value.slice(at + 1) };
}

export function runStateTitle(value: string, base: string): string {
  const { state, detail } = parse(value);
  const label =
    state === "stuck" ? `Stuck: ${detail || "tool call"}` :
    state === "done" ? "Done" :
    state === "error" ? "Error" : "Working";
  return `${label} \u00b7 ${base}`;
}

function setState(value: string | null): void {
  runStateAtom(value);
  if (value === null) {
    restoreTitle();
    return;
  }
  try {
    document.title = runStateTitle(value, titleBase());
  } catch {
    // as above
  }
}

function setStateThenClear(value: string): void {
  if (clearTimer !== null) clearTimeout(clearTimer);
  setState(value);
  clearTimer = setTimeout(() => {
    clearTimer = null;
    setState(null);
  }, RUN_CLEAR_MS);
}

/** A turn started: supersedes any stale glyph and arms the working state. */
export function runStarted(): void {
  if (clearTimer !== null) clearTimeout(clearTimer);
  clearTimer = null;
  setState("working:");
}

/** A tool call went out: demotes a stuck glyph back to working (the run is
 *  making progress again). No-op in any other state. */
export function toolCallStarted(): void {
  const cur = runStateAtom();
  if (cur !== null && parse(cur).state === "stuck") setState("working:");
}

/** The harness reported a blocked or timed-out call: stuck, naming the call
 *  (tool name, else call id) in the title and the chip's accessible label.
 *  Ignored outside an in-flight run (a replayed cold-log frame is history,
 *  not a live stuck). */
export function toolStuck(name: string | undefined, toolCallId: string | undefined): void {
  const cur = runStateAtom();
  if (cur === null) return;
  const s = parse(cur).state;
  if (s !== "working" && s !== "stuck") return;
  setState(`stuck:${name ?? toolCallId ?? ""}`);
}

/** A turn committed cleanly: done, briefly. */
export function turnDone(): void {
  setStateThenClear("done:");
}

/** A turn failed: error, briefly. */
export function turnFailed(): void {
  setStateThenClear("error:");
}

/** A turn ended without committing or failing (local Stop, dead socket):
 *  no claim, straight to idle. */
export function turnSettled(): void {
  if (clearTimer !== null) clearTimeout(clearTimer);
  clearTimer = null;
  setState(null);
}

/** Seed the chip from a VIEWED session's last turn state (the log-view
 *  attach seam): no clear timer rides it, so the glyph persists while that
 *  session is on screen. A pending live clear timer is cancelled here -- the
 *  timer must not eat a seeded state. Switch-away (turnSettled at the attach
 *  seams) or the next run start (runStarted) clears it. */
export function seedRunState(state: RunState): void {
  if (clearTimer !== null) clearTimeout(clearTimer);
  clearTimer = null;
  setState(`${state}:`);
}

/** The atom the header chip renders from. */
export function runState(): string | null {
  return runStateAtom();
}