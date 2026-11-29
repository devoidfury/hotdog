/// <reference lib="dom" />
// Ctrl+K command palette: a slash-command launcher over the SAME server
// completion source the composer's Tab popup reads (C2S complete on "/":
// names plus each command's description, no new wire). The overlay borrows
// the settings dialog's aria-modal idiom and the completion menu's
// .completion-item/.active arrow grammar; Enter runs sendSlashCommand.
// Focus never leaves the palette's own input, so keystrokes cannot leak into
// the composer textarea; the Ctrl+K chord lives in the app's document
// keydown handler (one chord, one handler -- typing in the textarea bubbles
// there too).

import { reactiveState } from "../utils.ts";
import { domRef, chatInputEl } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import type { CompletionItem } from "../chat/chat-messages.ts";
import type { JsxChild } from "@utils/jsx";

export interface PaletteState {
  /** Full command list ("/name" values + descriptions), cached per connection. */
  options: CompletionItem[];
  /** Type-ahead text (case-insensitive substring of the name). */
  query: string;
  index: number;
}

export const paletteAtom = reactiveState<PaletteState | null>(null);

let paletteInputEl: HTMLInputElement | null = null;
export const paletteInputRef = domRef<HTMLInputElement>((el) => {
  paletteInputEl = el;
});

// Names cache keyed on the chat controller: a logout/re-login swaps the
// socket, so a new owner refetches.
let nameCache: CompletionItem[] | null = null;
let nameCacheOwner: object | null = null;

function fetchCommandNames(onNames: (options: CompletionItem[], owner: object) => void): void {
  // The owner is captured at REQUEST time: a reply landing after a
  // logout/re-login swap must not credit the NEW controller with the old
  // connection's names.
  const owner = getChat();
  if (!owner) return;
  owner.requestCompletions("/", 1, (options) => onNames(options, owner));
}

function storeNames(options: CompletionItem[], owner: object): void {
  nameCache = options;
  nameCacheOwner = owner;
}

export function openPalette(): void {
  if (paletteAtom()) return;
  const chat = getChat();
  paletteAtom({ options: nameCache ?? [], query: "", index: 0 });
  // The atom's render microtask is queued ahead of this one: the input
  // exists by the time we run.
  queueMicrotask(() => paletteInputEl?.focus());
  if (!chat || nameCacheOwner !== chat) {
    fetchCommandNames((options, owner) => {
      storeNames(options, owner);
      const st = paletteAtom();
      if (st) paletteAtom({ ...st, options, index: 0 });
    });
  }
}

export function closePalette(): void {
  if (!paletteAtom()) return;
  paletteAtom(null);
  // Focus back to the composer: that is where the chord was struck.
  chatInputEl?.focus();
  // Refresh for the next open (a lost round keeps the previous cache).
  fetchCommandNames(storeNames);
}

export function togglePalette(): void {
  if (paletteAtom()) closePalette();
  else openPalette();
}

export function filterPalette(st: PaletteState): CompletionItem[] {
  const q = st.query.trim().toLowerCase();
  if (q === "") return st.options;
  return st.options.filter(
    (o) => o.value.toLowerCase().includes(q) || (o.description?.toLowerCase().includes(q) ?? false),
  );
}

export function onPaletteQuery(text: string): void {
  const st = paletteAtom();
  if (st) paletteAtom({ ...st, query: text, index: 0 });
}

/** Keys the palette INPUT handles (focus lives here, never on the
 *  textarea): the completion menu's arrow grammar (wrap) + Escape/Enter. */
export function onPaletteKeydown(e: KeyboardEvent): void {
  const st = paletteAtom();
  if (!st) return;
  if (e.key === "Escape") {
    e.preventDefault();
    closePalette();
    return;
  }
  const list = filterPalette(st);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (list.length === 0) return;
    const n = list.length;
    const i = Math.min(st.index, n - 1);
    paletteAtom({ ...st, index: e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n });
    return;
  }
  if (e.key === "Enter") {
    // The palette input lives inside the chat form: Enter must never fall
    // through to the form's implicit submit.
    e.preventDefault();
    if (list.length === 0) return;
    runCommand(list[Math.min(st.index, list.length - 1)]!.value);
  }
}

function runCommand(command: string): void {
  closePalette();
  getChat()?.sendSlashCommand(command);
}

export function CommandPalette(): JsxChild {
  const st = paletteAtom();
  if (!st) return null;
  const list = filterPalette(st);
  const active = list.length > 0 ? Math.min(st.index, list.length - 1) : -1;
  return (
    <div
      id="command-palette"
      className="command-palette"
      role="dialog"
      aria-modal="true"
      aria-labelledby="command-palette-title"
      tabindex={-1}
    >
      <h2 id="command-palette-title" className="visually-hidden">
        Command palette
      </h2>
      <input
        id="command-palette-input"
        className="command-palette-input"
        type="text"
        autocomplete="off"
        placeholder="Type to filter commands"
        ref={paletteInputRef}
        onInput={(e: Event) => onPaletteQuery((e.currentTarget as HTMLInputElement).value)}
        onKeydown={onPaletteKeydown}
      />
      <div className="command-palette-list">
        {list.map((o, i) => (
          <div
            key={o.value}
            className={`completion-item${i === active ? " active" : ""}`}
            // mousedown + preventDefault: run without the blur-then-click
            // dance the completion menu already refuses.
            onMousedown={(e: MouseEvent) => {
              e.preventDefault();
              runCommand(o.value);
            }}
          >
            {o.display ?? o.value}
            {o.description ? (
              <span className="command-item-description">{o.description}</span>
            ) : null}
          </div>
        ))}
        {list.length === 0 ? <div className="combobox-empty">No matching command</div> : null}
      </div>
    </div>
  );
}
