/// <reference lib="dom" />
// The cron panel's half of the app: the panel atom, the open/refresh/close
// lifecycle, the three op sends, and the one reply hook. Transitions are pure
// functions of the state; stale replies drop by requestId (the settings-viewer
// doctrine). The panel is live-at-open: every open re-asks the server.

import { reactiveState } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import type { CronListedWire, CronOpWire, CronTaskWire } from "@extensions/websocket/protocol.ts";

/** The no-match default: the placeholder entry the combobox offers (and the
 *  trigger shows) while no profile is picked -- an absent profile is the cron
 *  default, so the pick maps back to undefined on submit. */
export const CRON_DEFAULT_PROFILE_LABEL = "cron default";

export interface CronPanelState {
  open: boolean;
  /** null until the first reply lands (or while re-fetching on open). */
  tasks: CronTaskWire[] | null;
  /** A request is in flight. */
  pending: boolean;
  /** The last op's honest rejection, rendered verbatim. */
  error: string | null;
  /** The add form is open. */
  adding: boolean;
  /** The add form's picked profile label ("" = the cron-default placeholder). */
  profile: string;
  /** The add form's "fires once" pick: true = a one-shot, false = recurring. */
  once: boolean;
  /** Op id in flight, so a second click on the same row is inert. */
  reqId: number;
}

export const initialCronPanelState: CronPanelState = {
  open: false,
  tasks: null,
  pending: false,
  error: null,
  adding: false,
  profile: CRON_DEFAULT_PROFILE_LABEL,
  once: false,
  reqId: 0,
};

export const cronAtom = reactiveState<CronPanelState>(initialCronPanelState);

/** Provider availability, set from the authOk handshake's `cron` flag: the
 *  header's clock button renders only when the daemon says the cron service
 *  is registered (a disabled or absent extension never shows a dead button). */
export const cronAvailableAtom = reactiveState<boolean>(false);

// cronAvailableAtom rides the list: header.tsx reads it during render, and the
// app's render effect is subscription-driven.
export const cronAtoms = [cronAtom, cronAvailableAtom];

let cronRootEl: HTMLElement | null = null;
export const cronRootRef = domRef<HTMLElement>((el) => {
  cronRootEl = el;
});

function nextId(s: CronPanelState): number {
  return s.reqId + 1;
}

/** The op the live reqId is waiting on: onCronListed collapses the add form
 *  only for an add success, never for a list/refresh/delete reply. Keyed by
 *  reqId so a superseded op can never speak for the current one. */
let pendingOp: { reqId: number; op: CronOpWire["op"] } | null = null;

function beginOp(reqId: number, op: CronOpWire["op"]): void {
  pendingOp = { reqId, op };
}

/** Open AND always re-fetch -- no cached list is ever shown. */
export function openCron(): void {
  const reqId = nextId(cronAtom());
  beginOp(reqId, "list");
  cronAtom({ ...cronAtom(), open: true, pending: true, error: null, reqId });
  getChat()?.cronOps({ requestId: reqId, op: "list" });
  queueMicrotask(() => cronRootEl?.focus());
}

/** Close, invalidating any in-flight reply: reqId is BUMPED, not reset, so a
 *  reply from before the close can never match a future open's id. */
export function closeCron(): void {
  cronAtom({ ...initialCronPanelState, open: false, reqId: nextId(cronAtom()) });
  document.getElementById("cron-btn")?.focus();
}

/** Auth failure: the close reset without the focus (the header is gone). */
export function resetCron(): void {
  cronAtom({ ...initialCronPanelState, open: false, reqId: nextId(cronAtom()) });
}

export function refreshCron(): void {
  const reqId = nextId(cronAtom());
  beginOp(reqId, "list");
  cronAtom({ ...cronAtom(), pending: true, error: null, reqId });
  getChat()?.cronOps({ requestId: reqId, op: "list" });
}

export function setCronAdding(open: boolean): void {
  // A fresh form starts on the cron-default placeholder and the recurring
  // default: a stale pick from a closed form must not ride into the next one.
  cronAtom({ ...cronAtom(), adding: open, error: null, profile: CRON_DEFAULT_PROFILE_LABEL, once: false });
}

/** The add form's profile pick (the combobox's onSelect): a label from the
 *  offered list, "" the cron-default placeholder. */
export function setCronProfile(profile: string): void {
  cronAtom({ ...cronAtom(), profile });
}

/** The add form's "fires once" checkbox: like the profile pick, it rides the
 *  panel atom, not a form field. */
export function setCronOnce(once: boolean): void {
  cronAtom({ ...cronAtom(), once });
}

export function deleteCronTask(name: string): void {
  const reqId = nextId(cronAtom());
  beginOp(reqId, "delete");
  cronAtom({ ...cronAtom(), pending: true, error: null, reqId });
  getChat()?.cronOps({ requestId: reqId, op: "delete", name });
}

export function addCronTask(
  name: string,
  expr: string,
  prompt: string,
  profile: string | undefined,
  recurring: boolean,
): void {
  const reqId = nextId(cronAtom());
  beginOp(reqId, "add");
  // The form stays open across the round trip: a validation error must not
  // discard the typed text. onCronListed closes it on the success reply.
  cronAtom({ ...cronAtom(), pending: true, error: null, reqId });
  getChat()?.cronOps({
    requestId: reqId,
    op: "add",
    name,
    expr,
    prompt,
    recurring,
    ...(profile !== undefined && profile !== "" ? { profile } : {}),
  });
}

/** A stale id (a superseded op) drops; the live one replaces the list whole.
 *  Only an ADD success collapses the open add form (its submit is what
 *  succeeded); a refusal, or a list/refresh/delete reply landing mid-add,
 *  keeps the form and its text open. */
export function onCronListed(requestId: number | undefined, result: CronListedWire): void {
  const s = cronAtom();
  if (!s.open || requestId !== s.reqId) return;
  const pending = pendingOp?.reqId === requestId ? pendingOp.op : null;
  if (result.error === undefined) pendingOp = null;
  cronAtom({
    ...s,
    tasks: result.tasks,
    pending: false,
    error: result.error ?? null,
    adding: result.error === undefined && pending === "add" ? false : s.adding,
  });
}
