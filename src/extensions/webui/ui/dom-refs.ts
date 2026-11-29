/// <reference lib="dom" />
// Shared imperative handles into the tree. The runtime hands out structural
// DomElement nodes; domRef re-types them for DOM API use. Only mounts read
// across features live here -- feature-local refs stay with their feature.
import type { Ref } from "@utils/jsx";

export function domRef<T>(set: (el: T | null) => void): Ref {
  return (el) => set(el as unknown as T | null);
}

// The composer textarea. Its mount hook (draft restore, leave-flush wiring)
// lives with the composer; assignment crosses back through attach because ESM
// imports are read-only.
export let chatInputEl: HTMLTextAreaElement | null = null;

export function attachChatInput(el: HTMLTextAreaElement | null): void {
  chatInputEl = el;
}

export let messageListEl: HTMLElement | null = null;

// Composer wrapper: the mount host for the jump-to-bottom button.
export let inputAreaEl: HTMLElement | null = null;

// Stable refs: inline closures would re-attach on every render.
export const messageListRef = domRef<HTMLElement>((el) => {
  messageListEl = el;
});

export const inputAreaRef = domRef<HTMLElement>((el) => {
  inputAreaEl = el;
});
