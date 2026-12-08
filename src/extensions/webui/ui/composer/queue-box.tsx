/// <reference lib="dom" />
// The queue box: what the session's bus is still holding (queued turns +
// pending steers), an in-flow composer child -- the .attachment-chips idiom
// one DOM away, joining the transcript's flex budget instead of floating
// over it (see .queue-box in styles.css). The view is a PUSH (queueUpdate
// frames, see chat.ts); cancel/edit are C2S frames correlated by requestId,
// and the server's next queueUpdate re-attests the list either way -- the
// box never mutates its own copy of the queue optimistically.

import { reactiveState } from "../utils.ts";
import { getChat } from "../session.ts";
import { domRef } from "../dom-refs.ts";
import type { QueuedItemWire } from "@extensions/websocket/protocol.ts";
import type { JsxChild } from "@utils/jsx";

export const queueAtom = reactiveState<QueuedItemWire[]>([]);

/** The row in editor mode (id + its open-time seed text); null = none open.
 *  The LIVE draft rides the uncontrolled input element (the composer's
 *  idiom), so keystrokes never write an atom and never schedule a render. */
export const queueEditingAtom = reactiveState<{ id: string; text: string } | null>(null);

/** Atoms the app's render effect must subscribe to (the composerAtoms
 *  idiom). The Edit button's atom was missing from the app's list for the
 *  box's whole life: its write scheduled no render, so the editor only
 *  appeared when some unrelated atom happened to repaint -- late, and
 *  empty. */
export const queueAtoms = [queueAtom, queueEditingAtom];

// The edit input is UNCONTROLLED (the JSX runtime does not reflect a value
// prop onto the element's property): the prefill rides the element directly,
// the palette's idiom.
let queueEditInputEl: HTMLInputElement | null = null;
const queueEditInputRef = domRef<HTMLInputElement>((el) => {
  queueEditInputEl = el;
  // The ref fires at create, BEFORE insertion: focus() here would be inert
  // (openQueueEditor's microtask focuses after the patch), but the VALUE
  // can ride the element now -- the editor is born holding its draft
  // whatever deferred the render, never empty-and-late.
  if (el) {
    const editing = queueEditingAtom();
    if (editing) el.value = editing.text;
  }
});

/** Ingest one queueUpdate frame's items (chat.ts, after the session-scope
 *  check). Malformed rows drop: a box row that cannot be addressed or
 *  rendered is worse than a missing one. */
export function ingestQueue(items: unknown): void {
  const clean = Array.isArray(items)
    ? items.filter(
        (i): i is QueuedItemWire =>
          !!i &&
          typeof i === "object" &&
          typeof (i as QueuedItemWire).id === "string" &&
          ((i as QueuedItemWire).mode === "steer" || (i as QueuedItemWire).mode === "turn") &&
          typeof (i as QueuedItemWire).text === "string",
      )
    : [];
  queueAtom(clean);
  // The edited item left the queue (started, cancelled elsewhere): close the
  // editor rather than offer to save onto a ghost.
  const editing = queueEditingAtom();
  if (editing && !clean.some((i) => i.id === editing.id)) queueEditingAtom(null);
}

function cancelQueuedItem(id: string): void {
  getChat()?.queueCancel(id);
}

function openQueueEditor(item: QueuedItemWire): void {
  queueEditingAtom({ id: item.id, text: item.text });
  // The atom's render microtask is queued ahead of this one (the palette's
  // ordering): the input exists by now, so FOCUS can ride the element. The
  // value is not this microtask's job -- the ref prefills at mount, so a
  // deferred render cannot birth an empty editor.
  queueMicrotask(() => queueEditInputEl?.focus());
}

function closeQueueEditor(): void {
  queueEditingAtom(null);
}

/** Save the inline edit (Enter or the button): one queueEdit frame, editor
 *  closes -- the server's next queueUpdate shows the replaced text. The live
 *  draft rides the uncontrolled element; the atom holds only WHICH row is
 *  open (plus its open-time seed, the mount fallback). */
function submitQueueEdit(): void {
  const editing = queueEditingAtom();
  if (!editing) return;
  const draft = queueEditInputEl?.value ?? editing.text;
  if (draft.trim() === "") return;
  getChat()?.queueEdit(editing.id, draft);
  queueEditingAtom(null);
}

/** One-row preview: newlines collapsed, single line, ellipsized. The full
 *  text rides in the row's title (and the editor). */
export const QUEUE_PREVIEW_MAX = 120;
export function queuePreview(text: string): string {
  const flat = text.replace(/[\r\n]+/g, " ").trim();
  return flat.length > QUEUE_PREVIEW_MAX ? `${flat.slice(0, QUEUE_PREVIEW_MAX)}…` : flat;
}

export function QueuedBox(): JsxChild {
  const items = queueAtom();
  if (items.length === 0) return null;
  const editing = queueEditingAtom();
  return (
    <div id="queue-box" className="queue-box" aria-label="Queued messages">
      <div className="queue-box-title">Queued</div>
      {items.map((item) =>
        editing?.id === item.id ? (
          <div key={item.id} className="queue-row queue-row-editing">
            <input
              className="queue-edit-input"
              ref={queueEditInputRef}
              aria-label="Edit queued message"
              onKeyDown={(e: Event) => {
                const ke = e as KeyboardEvent;
                if (ke.key === "Enter") {
                  ke.preventDefault();
                  submitQueueEdit();
                } else if (ke.key === "Escape") {
                  ke.preventDefault();
                  closeQueueEditor();
                }
              }}
            />
            <button type="button" className="queue-edit-save" onClick={() => submitQueueEdit()}>
              Save
            </button>
          </div>
        ) : (
          <div key={item.id} className="queue-row" title={item.text}>
            <span className={`queue-mode queue-mode-${item.mode}`}>
              {item.mode === "steer" ? "steering" : "queued"}
            </span>
            <span className="queue-preview">{queuePreview(item.text) || "(no text)"}</span>
            <button
              type="button"
              className="queue-row-edit"
              title="Edit this message"
              onClick={() => openQueueEditor(item)}
            >
              Edit
            </button>
            <button
              type="button"
              className="queue-row-cancel"
              title="Remove from the queue"
              onClick={() => cancelQueuedItem(item.id)}
            >
              ×
            </button>
          </div>
        ),
      )}
    </div>
  );
}