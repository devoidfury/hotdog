/// <reference lib="dom" />
// The settings dialog's half of the app (front door): the panel atom, the
// mount ref, the open/refresh/close lifecycle, the row + list writes, and
// the three reply hooks (configSnapshot / setConfigKey / editConfigList).
// Transitions are pure panel.tsx functions; stale replies drop by requestId
// and every open/refresh re-fetches (live-at-open). Focus handoffs ride
// every destroy: focusRevealed into a control the render created,
// refocusStranded back when focus would dangle.

import { reactiveState } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import {
  type ConfigKeyEditWire,
  type ConfigSnapshotResultWire,
  type EditConfigListResultWire,
  type SetConfigKeyResultWire,
} from "@extensions/websocket/protocol.ts";
import {
  initialSettingsPanelState,
  openSettingsPanel,
  refreshSettingsPanel,
  closeSettingsPanel,
  applySnapshotReply,
  startSettingsEdit,
  cancelSettingsEdit,
  parseEditValue,
  rejectSettingsSave,
  requestSettingsSave,
  flushSettingsSave,
  pendingDisplay,
  applySetConfigReply,
  setSettingsQuery,
  setSettingsCategory,
  startListAdd,
  cancelListAdd,
  armProviderRemove,
  cancelProviderRemove,
  requestListOp,
  applyListOpReply,
  flushListOp,
  parseListAddValue,
  rejectListAdd,
  clearProviderFocus,
  type SettingsPanelState,
  type ListOpSend,
} from "./panel.tsx";

export const settingsAtom = reactiveState<SettingsPanelState>(initialSettingsPanelState);

/** Atoms the app's render effect must subscribe to. */
export const settingsAtoms = [settingsAtom];

// The dialog root (focus-in on open). Stable ref identity so patch() never
// re-attaches it.
let settingsRootEl: HTMLElement | null = null;
export const settingsRootRef = domRef<HTMLElement>((el) => {
  settingsRootEl = el;
});

/** Open AND always re-fetch -- no cached snapshot is ever shown. Focus
 *  moves into the dialog so Escape is caught by its keydown. */
export function openSettings(): void {
  const next = openSettingsPanel(settingsAtom());
  settingsAtom(next);
  getChat()?.requestConfigSnapshot(next.reqId);
  queueMicrotask(() => settingsRootEl?.focus());
}

/** Escape/✕ leave the way they entered: focus back on the header button
 *  (out of ref reach). The close invalidates any in-flight reply. */
export function closeSettings(): void {
  settingsAtom(closeSettingsPanel(settingsAtom()));
  document.getElementById("settings-btn")?.focus();
}

/** Refresh: re-issue with a fresh requestId (the stale in-flight reply
 *  drops by id in onConfigSnapshot). */
export function refreshSettings(): void {
  const next = refreshSettingsPanel(settingsAtom());
  settingsAtom(next);
  getChat()?.requestConfigSnapshot(next.reqId);
}

export function onConfigSnapshot(requestId: number | undefined, snapshot: ConfigSnapshotResultWire): void {
  settingsAtom(applySnapshotReply(settingsAtom(), requestId, snapshot));
  // A fresh append asked to bring the new card into view: focus it
  // (data-name match) once the refreshed snapshot is on screen, then
  // consume the request. Only the CURRENT snapshot id fires.
  const st = settingsAtom();
  if (st.focusProviderName !== null && requestId === st.reqId) {
    queueMicrotask(() => {
      // Attribute iteration, never a built selector: provider names are
      // user data, and a throw inside queueMicrotask would strand the focus
      // marker forever (every later snapshot re-throwing).
      const cards = (Array.from(settingsRootEl?.querySelectorAll(".settings-provider-card") ?? []) as unknown as (
        | (HTMLElement & { focus?: () => void })
        | null
      )[]);
      const card = cards.find((c) => c !== null && c.getAttribute("data-name") === st.focusProviderName);
      card?.focus?.();
      card?.scrollIntoView?.({ block: "nearest" });
      settingsAtom(clearProviderFocus(settingsAtom()));
    });
  }
}

/** Find a panel container by data-key value (GENERAL, providers[0], a row
 *  keyPath...). ATTRIBUTE ITERATION, never a built selector: the keys are
 *  user data carrying dots/brackets/quotes. */
function findSettingsNodeByDataKey(containerClass: string, dataKey: string): HTMLElement | null {
  const nodes = Array.from(settingsRootEl?.querySelectorAll("." + containerClass) ?? []) as HTMLElement[];
  return nodes.find((n) => n.getAttribute("data-key") === dataKey) ?? null;
}

/** Focus an element the last render just revealed (unconditional: the
 *  interaction demands it). */
function focusRevealed(el: HTMLElement | null): void {
  if (!el) return;
  el.focus();
  el.scrollIntoView?.({ block: "nearest" });
}

/** Return focus to a control that replaced a destroyed one, ONLY when
 *  focus is stranded (body, gone, detached). A click-away that landed on a
 *  live control already moved focus -- this never steals it back. */
function refocusStranded(el: HTMLElement | null): void {
  if (!el) return;
  const active = document.activeElement as Node | null;
  if (active && active !== document.body && settingsRootEl?.contains(active)) return;
  el.focus();
}

/** Edit pressed: open the JSON textarea and focus THAT row's field. The
 *  reveal destroys the focused button (rows re-key on the shown value),
 *  dropping focus to <body> without this; the textarea is found INSIDE the
 *  named row (a document-wide query would hit any row's control). Scalar
 *  rows have no edit mode -- their controls save immediately. */
export function startSettingsEditRow(keyPath: string): void {
  settingsAtom(startSettingsEdit(settingsAtom(), keyPath));
  queueMicrotask(() => {
    const area = findSettingsNodeByDataKey("settings-row", keyPath)?.querySelector(".settings-edit-json") ?? null;
    focusRevealed(area as HTMLElement | null);
  });
}

/** Collapse the JSON reveal (Cancel, Escape, root ladder): focus back to
 *  the row's Edit JSON button so the user keeps their place. */
export function cancelSettingsEditRow(): void {
  const keyPath = settingsAtom().editing;
  settingsAtom(cancelSettingsEdit(settingsAtom()));
  if (keyPath === null) return;
  queueMicrotask(() => {
    const btn = findSettingsNodeByDataKey("settings-row", keyPath)?.querySelector(".settings-json-open") ?? null;
    refocusStranded(btn as HTMLElement | null);
  });
}

export function setSettingsQueryRow(query: string): void {
  settingsAtom(setSettingsQuery(settingsAtom(), query));
}

export function setSettingsCategoryRow(category: string | null): void {
  settingsAtom(setSettingsCategory(settingsAtom(), category));
}

/** A control save: parse against the server-stamped type (a miss never
 *  goes to the wire; the row keeps its hint), then SEND or QUEUE. Writes
 *  serialize through one in-flight slot -- a further change on a pending
 *  path updates the queued value (last-write-wins). The server revalidates
 *  regardless: this parse is courtesy, not gate. */
export function saveSettingsEditRow(keyPath: string, raw: string, edit: ConfigKeyEditWire): void {
  const parsed = parseEditValue(edit, raw);
  if (!parsed.ok) {
    settingsAtom(rejectSettingsSave(settingsAtom(), keyPath, parsed.error));
    return;
  }
  // The optimistic display NEVER carries a writeOnly replace or a json
  // container's bytes (pendingDisplay is "" there).
  const r = requestSettingsSave(settingsAtom(), keyPath, parsed.payload, pendingDisplay(edit, parsed.payload));
  settingsAtom(r.state);
  if (r.send) getChat()?.setConfigKey(r.send.reqId, keyPath, parsed.payload);
}

/** Write reply: stale ids drop in the pure state fn. ok updates the row
 *  from the server's echo (restart marker follows the reply's needsRestart
 *  field); refusal renders verbatim. Then the queue drains: the oldest
 *  waiting write goes out with a fresh id. */
export function onSetConfigKey(requestId: number | undefined, result: SetConfigKeyResultWire): void {
  const settled = applySetConfigReply(settingsAtom(), requestId, result);
  const drained = flushSettingsSave(settled);
  settingsAtom(drained.state);
  if (drained.send) getChat()?.setConfigKey(drained.send.reqId, drained.send.key, drained.send.payload);
}

// List ops (editConfigList): the provider cards' Add / two-step Remove and
// every chrome'd list block's + / x. One op in flight (requestListOp queues
// on a busy path). On success the snapshot is RE-READ -- the file is the
// truth, rows are never patched locally; refusals render verbatim under the
// owning block.

const PROVIDERS_KEY = "providers";

/** Fire a send the pure state decided on (null = nothing in flight or a
 *  local refusal -- those never reach the wire). Fields ride the frame
 *  only when defined. */
function sendListOp(send: ListOpSend | null): void {
  if (!send) return;
  getChat()?.editConfigList(send.reqId, send.keyPath, send.op, send.name, send.index, send.value);
}

/** Open a list block's inline add field: providers keep the name-field
 *  idiom, every other list the typed field on the header (focus via the
 *  attribute walk -- no selector is built from a keyPath). */
export function listAddStart(keyPath: string): void {
  settingsAtom(startListAdd(settingsAtom(), keyPath));
  queueMicrotask(() => {
    if (keyPath === PROVIDERS_KEY) {
      (settingsRootEl?.querySelector(".settings-provider-add-input") as HTMLElement | null)?.focus();
      return;
    }
    const field = findSettingsNodeByDataKey("settings-list-block", keyPath)?.querySelector(".settings-list-add-input");
    focusRevealed((field as HTMLElement | null) ?? null);
  });
}

/** Commit an open add field: providers ship the NAME (their elements are
 *  objects), every other list the TYPED scalar from the element stamp.
 *  Unparseable/off-kind/empty is refused LOCALLY, field open for a fix. */
export function listAddCommit(keyPath: string, raw: string, edit?: ConfigKeyEditWire): void {
  if (keyPath === PROVIDERS_KEY) {
    const r = requestListOp(settingsAtom(), "append", PROVIDERS_KEY, { name: raw });
    settingsAtom(r.state);
    sendListOp(r.send);
    return;
  }
  const parsed = parseListAddValue(edit, raw);
  if (!parsed.ok) {
    settingsAtom(rejectListAdd(settingsAtom(), keyPath, parsed.error));
    return;
  }
  const r = requestListOp(settingsAtom(), "append", keyPath, { value: parsed.value });
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Cancel / Escape on an open add field: pure client state, zero wire
 *  traffic. The cancel destroys the field, so refocusStranded hands focus
 *  back to the + the re-render created (steal-safe: a click-away that
 *  landed on a live control keeps it). */
export function listAddCancel(): void {
  const keyPath = settingsAtom().addingList;
  settingsAtom(cancelListAdd(settingsAtom()));
  if (keyPath === null) return;
  queueMicrotask(() => {
    const btn =
      keyPath === PROVIDERS_KEY
        ? (settingsRootEl?.querySelector(".settings-provider-add-btn") ?? null)
        : (findSettingsNodeByDataKey("settings-list-block", keyPath)?.querySelector(".settings-list-add-btn") ?? null);
    refocusStranded(btn as HTMLElement | null);
  });
}

/** One-click x on a list ELEMENT row: the remove frame rides immediately
 *  (the index lives IN the keyPath; duplicates address by occurrence).
 *  Whole-provider deletion is NOT this path -- cards keep the confirm. */
export function listElementRemove(elementKey: string): void {
  const r = requestListOp(settingsAtom(), "remove", elementKey);
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Arm the two-step Remove on a provider card. The arm replaces the
 *  focused Remove button with the confirm pair, so focus goes to the
 *  Confirm control the render just created. */
export function providerRemoveArm(cardKey: string, _index: number, _name: string): void {
  settingsAtom(armProviderRemove(settingsAtom(), cardKey));
  queueMicrotask(() => {
    const yes = findSettingsNodeByDataKey("settings-provider-card", cardKey)?.querySelector(
      ".settings-provider-remove-yes",
    );
    focusRevealed((yes as HTMLElement | null) ?? null);
  });
}

export function providerRemoveConfirm(index: number, _name: string): void {
  const r = requestListOp(settingsAtom(), "remove", `providers[${index}]`, { index });
  settingsAtom(r.state);
  sendListOp(r.send);
}

/** Disarm (Cancel / Escape / click-away): focus returns to the Remove
 *  button the armed flow started from (stranded guard; zero wire traffic
 *  either way). */
export function providerRemoveCancel(): void {
  const cardKey = settingsAtom().confirmRemoveKey;
  settingsAtom(cancelProviderRemove(settingsAtom()));
  if (cardKey === null) return;
  queueMicrotask(() => {
    const btn = findSettingsNodeByDataKey("settings-provider-card", cardKey)?.querySelector(
      ".settings-provider-remove",
    );
    refocusStranded((btn as HTMLElement | null) ?? null);
  });
}

/** editConfigList reply: stale ids drop in the pure state fn; the queue
 *  drains, and an ok re-reads the snapshot so the rows reflect the file
 *  (needsRestart folds from the reply field). */
export function onEditConfigList(requestId: number | undefined, result: EditConfigListResultWire): void {
  const settled = applyListOpReply(settingsAtom(), requestId, result);
  const drained = flushListOp(settled);
  settingsAtom(drained.state);
  if (drained.send) sendListOp(drained.send);
  if (result.ok) {
    // Re-read: the file changed; bring the rows current (never patch locally).
    const next = refreshSettingsPanel(settingsAtom());
    settingsAtom(next);
    getChat()?.requestConfigSnapshot(next.reqId);
  }
}
