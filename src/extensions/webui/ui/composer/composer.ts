/// <reference lib="dom" />
// The composer front door: the textarea and everything that operates it --
// submit + draft lifecycle, attachment staging (button/paste/drop),
// push-to-talk dictation, the Tab-completion menu, the profile/model/
// cancel/fence actions, and the caret restore seam. Handlers never call
// render(): the atoms ride composerAtoms. The "Work stopped" announcer
// marker is app state; its arm rides in as a parameter.

import { reactiveState } from "../utils.ts";
import { domRef, attachChatInput, chatInputEl } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import { composerForView, ATTACHED_VIEW } from "../chat/chat-view-state.ts";
import { type CompletionItem } from "../chat/chat-messages.ts";
import {
  loadDraft,
  loadDraftCaret,
  clearDraft,
  scheduleDraftSave,
  flushDraftSave,
  cancelDraftSave,
  type DraftCaret,
} from "./draft.ts";
import { loadAttachments, saveAttachments, type PendingAttachment } from "./attachment-store.ts";
import { audioBlobToWav } from "./wav.ts";
import { contextMenuAtom, showCopyToast } from "../sidebar/row-menus.ts";
import { searchAtom } from "../sidebar/search-panel.ts";
import { settingsAtom } from "../settings/settings.ts";
import { paletteAtom } from "./palette.tsx";
import { isIgnoresChord, loadRespectIgnores, storeRespectIgnores } from "../ignores-pref.ts";
import { type TaskInfoWire } from "@extensions/websocket/protocol.ts";

// Tab-completion popup for the composer (server-driven, see C2S.COMPLETE).
interface CompletionMenu {
  options: CompletionItem[];
  /** Text before the caret that a chosen option replaces. */
  prefix: string;
  index: number;
}
export const completionAtom = reactiveState<CompletionMenu | null>(null);

// Base64 payloads staged client-side (button/paste/drop), sent with the
// next message as C2S `send` files (protocol.ts UploadFileWire). Persisted
// and restored by attachment-store, same lifecycle as the draft. Limits are
// server-side; rejections surface as chat errors.
export const attachmentsAtom = reactiveState<PendingAttachment[]>([]);

// Bumped whenever the app stops caring about a pending completion
// (escape, blur, edit, apply), so a late reply cannot reopen the menu.
let completionToken = 0;

export function dismissCompletion(): void {
  completionToken++;
  if (completionAtom()) completionAtom(null);
}

type SttPhase = "idle" | "recording" | "transcribing";
export const sttPhaseAtom = reactiveState<SttPhase>("idle");

/** The fence toggle's two-step arm (the providers' Remove idiom): true while
 *  the first click has armed the OFF proposal. The header paints the armed
 *  state from it; the timeout in onFenceToggle disarms it. */
export const fenceArmAtom = reactiveState<boolean>(false);

/** Atoms the app's render effect must subscribe to. */
export const composerAtoms = [completionAtom, attachmentsAtom, sttPhaseAtom, paletteAtom, fenceArmAtom];

export let fileInputEl: HTMLInputElement | null = null;

// pagehide fires reliably everywhere modern; beforeunload only as the legacy
// fallback so an unload still flushes a pending draft save.
export const DRAFT_LEAVE_EVENT = "onpagehide" in window ? "pagehide" : "beforeunload";
function flushDraftOnLeave(): void {
  flushDraftSave();
}

// Reload restore: the selection always lands with the draft; focus only
// when the persisted marker says the composer held it AND nothing owns
// focus -- an open settings dialog, search panel, context menu or
// completion popup does, as does any live activeElement. Never steal,
// never guess. The mount ref below is the production caller; the DOM
// oracle drives this seam directly.
export function restoreComposerCaret(el: HTMLTextAreaElement, caret: DraftCaret): void {
  const len = el.value.length;
  const start = Math.min(Math.max(0, caret.start), len);
  const end = Math.min(Math.max(start, caret.end), len);
  el.setSelectionRange(start, end);
  if (!caret.focused) return;
  if (settingsAtom().open || searchAtom().open || contextMenuAtom() !== null || completionAtom() !== null) return;
  const active = document.activeElement as unknown as Node | null;
  if (active && active !== document.body) return;
  el.focus();
}

/** The composer's caret + focus posture, read live for the debounced save
 *  (draft.ts runs it at fire time). A detached composer answers null: the
 *  save drops the record rather than persisting a caret pointed at nothing. */
export function composerCaret(): DraftCaret | null {
  const el = chatInputEl;
  if (!el) return null;
  const active = document.activeElement as unknown as Node | null;
  return {
    start: el.selectionStart ?? el.value.length,
    end: el.selectionEnd ?? el.value.length,
    focused: active === (el as unknown as Node),
  };
}

// Stable ref identity: an inline closure would detach (null) and
// re-attach on every render.
export const chatInputRef = domRef<HTMLTextAreaElement>((el) => {
  attachChatInput(el);
  if (el) {
    // Composer mount: restore the draft (never clobber live text) and
    // hook the unload flush to the composer's own lifecycle.
    const draft = loadDraft();
    if (draft !== null && el.value === "") {
      el.value = draft;
      autoResize(el);
      // The caret/focus record hydrates with the text it belongs to
      // (strict decode: no record, no restore -- a wrong caret is worse
      // than none).
      const caret = loadDraftCaret();
      // create() fires refs DETACHED: a detached textarea measures
      // scrollHeight 0, so the call above pins a collapsed height (CSS
      // min-height clamps it; only the next measure would fix it). Re-run
      // one microtask later -- the mount/patch has inserted the subtree, so
      // scrollHeight is real -- and the identity guard skips a composer
      // unmounted before it ran.
      queueMicrotask(() => {
        if (chatInputEl !== el) return;
        autoResize(el);
        if (caret) restoreComposerCaret(el, caret);
      });
    }
    // Same reload-survival for staged attachments (never clobber live ones).
    if (attachmentsAtom().length === 0) {
      const stored = loadAttachments();
      if (stored.length > 0) {
        attachmentsAtom(stored.map((f) => ({ ...f, id: newAttachmentId() })));
      }
    }
    window.addEventListener(DRAFT_LEAVE_EVENT, flushDraftOnLeave);
    window.addEventListener("dragover", swallowFileDrop);
    window.addEventListener("drop", swallowFileDrop);
  } else {
    window.removeEventListener(DRAFT_LEAVE_EVENT, flushDraftOnLeave);
    window.removeEventListener("dragover", swallowFileDrop);
    window.removeEventListener("drop", swallowFileDrop);
  }
});
export const fileInputRef = domRef<HTMLInputElement>((el) => {
  fileInputEl = el;
});

/** The ATTACHED session is a worker row: steering rides taskFollowup (the
 *  worker's own send is refused server-side), and attachments, slash
 *  commands, fork/rename/pin and profile switches are refused too -- the
 *  chrome must not offer them. */
function inSubagentView(): boolean {
  return (getChat()?.sessionKindAtom() ?? null) === "subagent";
}

/** The ticker row of the worker session ON SCREEN (the steer/Stop target
 *  and the header label). The pane's SUBJECT, not the socket's attach: a
 *  peek/observe of a worker's log names the row that is on screen, while
 *  the steer/Stop callers only ever fire in the attached view (the composer
 *  capability gates them), where subject === the attached session. Evicted
 *  rows have nothing honest to steer -- the caller says so instead of
 *  dropping the text into silence. */
export function viewedWorkerTask(): TaskInfoWire | null {
  const view = getChat()?.sessionViewAtom() ?? null;
  const sid =
    view !== null && view.mode !== "attached"
      ? view.subjectId
      : (getChat()?.sessionIdAtom() ?? null);
  if (sid === null) return null;
  return (
    getChat()?.tasksAtom().find((t) => t.durable !== true && t.agentSessionId === sid) ?? null
  );
}

/** The pane shows something other than the interactive transcript (peek,
 *  cold log, worker view): file drops and the fence toggle stay inert --
 *  their actions are refused for the pane's subject. The composer's own
 *  posture comes from composerForView(view) alone, never from here. */
function inBrowseView(): boolean {
  const view = getChat()?.sessionViewAtom() ?? null;
  if (view === null) return false;
  return view.mode !== "attached" || view.workerView;
}

// ── Composer handlers ───────────────────────────────────────────────────────

export function autoResize(el: HTMLTextAreaElement): void {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 160) + "px";
}

export function onChatSubmit(e: Event): void {
  e.preventDefault();
  const el = chatInputEl;
  if (!el) return;
  // The capability is the gate, not the disabled attribute: a read-only
  // view (peek/observe) never writes, whatever path reached the submit.
  // Disconnected, Enter durably queues; the one view that cannot queue
  // (worker steer) says so instead of eating the Enter.
  const view = getChat()?.sessionViewAtom() ?? ATTACHED_VIEW;
  const connected = getChat()?.connectedAtom() ?? false;
  if (!composerForView(view, connected).enabled) {
    if (view.workerView && !connected) {
      showCopyToast("Disconnected -- steering waits for the reconnect; nothing was queued");
    }
    return;
  }
  const text = el.value.trim();
  const attachments = attachmentsAtom();
  if (!text && attachments.length === 0) return;

  // A worker-session view steers its TASK; taskFollowup is text-only on
  // the wire. With staged attachments the box and draft stay intact -- the
  // bytes are the user's until a route can carry them. No local echo: the
  // drained steer arrives through the worker's own stream.
  if (inSubagentView()) {
    if (attachments.length > 0) {
      showCopyToast("Attachments can't ride subagent steering -- send text only");
      return;
    }
    if (!text) return;
    el.value = "";
    autoResize(el);
    cancelDraftSave();
    clearDraft();
    dismissCompletion();
    const steerTask = viewedWorkerTask();
    if (steerTask === null) {
      showCopyToast("No live task on this manager's feed for this worker session -- nothing to steer");
      return;
    }
    getChat()?.taskFollowup(steerTask.taskId, text);
    return;
  }

  const files =
    attachments.length > 0
      ? attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data }))
      : undefined;

  // The composer clears only once the send owns the bytes: "sent" and
  // "queued" are both durable; a "refused" keeps the box intact and has
  // already shown its refusal row.
  if (text.startsWith("/") && !files) {
    // Slash commands are live-only (no queue): dead wire, visible refusal.
    if (!(getChat()?.sendSlashCommand(text) ?? false)) {
      showCopyToast("Disconnected -- commands aren't queued; reconnect and send again");
      return;
    }
  } else {
    // Steering-on is the webui default: every send steers (chat.ts's own
    // parameter default stays false for other callers).
    const result = getChat()?.sendMessage(text, files, true) ?? "refused";
    if (result === "refused") return;
  }

  el.value = "";
  autoResize(el);
  // Send consumes the draft: drop the pending save too, or a later unload
  // flush would resurrect text that already went out.
  cancelDraftSave();
  clearDraft();
  dismissCompletion();

  if (files) {
    attachmentsAtom([]);
    persistAttachments(); // sent: a reload must not resurrect consumed files
    if (fileInputEl) fileInputEl.value = "";
  }
}

// ── File uploads ────────────────────────────────────────────────────────────

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Read one File/Blob as base64 (data-URL payload with the prefix stripped). */
function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

let attachmentSeq = 0;

function newAttachmentId(): string {
  return `att-${++attachmentSeq}`;
}

/** Persist the staged set after every mutation (hydrate deliberately skips
 *  this: it restores what is already in storage). */
function persistAttachments(): void {
  saveAttachments(attachmentsAtom());
}

export async function onFilesPicked(e: Event): Promise<void> {
  const input = e.currentTarget as HTMLInputElement;
  const picked = Array.from(input.files ?? []);
  input.value = ""; // Allow re-picking the same file after a removal.
  if (picked.length === 0) return;
  await stageFiles(picked);
}

/** Stage picked/pasted/dropped files as pending attachments. One shared path
 *  for all three composer gestures; size/vision limits stay server-side. */
async function stageFiles(picked: File[]): Promise<void> {
  const added: PendingAttachment[] = [];
  for (const file of picked) {
    if (file.size === 0) continue;
    try {
      added.push({
        id: newAttachmentId(),
        name: displayNameFor(file),
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        data: await readFileAsBase64(file),
      });
    } catch {
      console.warn("[upload] failed to read", file.name);
    }
  }
  if (added.length > 0) {
    attachmentsAtom([...attachmentsAtom(), ...added]);
    persistAttachments();
  }
}

/** Pasted screenshots arrive as anonymous blobs ("blob"/empty name); give
 *  them a timestamped name so the chip and the server-side label mean something. */
function displayNameFor(file: File): string {
  if (file.name && file.name !== "blob") return file.name;
  const ext = file.type.split("/")[1]?.split("+")[0] || "bin";
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return `pasted-${stamp}.${ext}`;
}

export function removeAttachment(id: string): void {
  attachmentsAtom(attachmentsAtom().filter((a) => a.id !== id));
  persistAttachments();
}

// ── Paste & drag-drop into the composer ─────────────────────────────────────
// Both feed the same stageFiles pipeline as the Attach button. Plain-text
// pastes are never intercepted; a mixed text+file paste keeps both.

function hasFiles(dt: DataTransfer | null): boolean {
  return Array.from(dt?.types ?? []).includes("Files");
}

export function onComposerPaste(e: ClipboardEvent): void {
  const files = Array.from(e.clipboardData?.files ?? []);
  if (files.length === 0) return; // plain text: let the browser paste it
  e.preventDefault();
  const el = e.currentTarget as HTMLTextAreaElement;
  const text = e.clipboardData?.getData("text/plain") ?? "";
  if (text) {
    // Same splice pattern as applyCompletion: insert at the caret.
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    el.setSelectionRange(start + text.length, start + text.length);
    autoResize(el);
    scheduleDraftSave(() => el.value, undefined, composerCaret);
  }
  void stageFiles(files);
}

// dragenter/dragleave fire for every node crossed while hovering the composer,
// so track depth and only clear the highlight once the pointer truly leaves.
let dragDepth = 0;

function setDragHighlight(el: EventTarget | null, on: boolean): void {
  (el as HTMLElement | null)?.classList.toggle("drag-over", on);
}

export function onComposerDragenter(e: DragEvent): void {
  if (!hasFiles(e.dataTransfer) || inBrowseView()) return;
  e.preventDefault(); // without this the drop never fires on the composer
  dragDepth++;
  setDragHighlight(e.currentTarget, true);
}

export function onComposerDragover(e: DragEvent): void {
  if (hasFiles(e.dataTransfer) && !inBrowseView()) e.preventDefault();
}

export function onComposerDragleave(e: DragEvent): void {
  if (!hasFiles(e.dataTransfer)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDragHighlight(e.currentTarget, false);
}

export function onComposerDrop(e: DragEvent): void {
  dragDepth = 0;
  setDragHighlight(e.currentTarget, false);
  if (inBrowseView()) return; // read-only browse view: ignore file drops
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (files.length === 0) return;
  e.preventDefault();
  e.stopPropagation(); // the window guard would otherwise re-handle it
  void stageFiles(files);
  chatInputEl?.focus();
}

// Escape mid-drag fires dragcancel with no dragleave: reset the depth so a
// later drag-enter starts clean.
export function onComposerDragcancel(e: DragEvent): void {
  dragDepth = 0;
  setDragHighlight(e.currentTarget, false);
}

/** Dropping a file anywhere else on the page would navigate away to the blob
 *  and lose the composer draft; swallow it instead. The composer's own drop
 *  handler runs first (deeper target), so accepted drops are unaffected. */
function swallowFileDrop(e: DragEvent): void {
  if (hasFiles(e.dataTransfer)) e.preventDefault();
}

// ── Push-to-talk dictation ──────────────────────────────────────────────────
// Hold the mic button to record (MediaRecorder -> audio/webm); release
// sends a `transcribe`. Never auto-sends: the transcript lands as editable
// text in the composer.

let micRecorder: MediaRecorder | null = null;
// Set when the button was released while getUserMedia permission was pending.
let micStopArmed = false;

function sttFail(message: string): void {
  console.warn("[stt]", message);
  sttPhaseAtom("idle");
  getChat()?.messageListAtom()?.handleSystemMessage({ content: message });
}

function insertAtCaret(text: string): void {
  const el = chatInputEl;
  if (!el) return;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  autoResize(el);
}

async function micStart(): Promise<void> {
  if (!getChat() || sttPhaseAtom() !== "idle") return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    sttFail("Microphone capture needs a secure context (https or localhost).");
    return;
  }
  micStopArmed = false;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    sttFail("Microphone unavailable (permission denied?).");
    return;
  }
  if (micStopArmed) {
    // Released while the permission prompt was still up; nothing to record.
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const chunks: Blob[] = [];
  const rec = new MediaRecorder(stream);
  micRecorder = rec;
  rec.ondataavailable = (e: BlobEvent) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    micRecorder = null;
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    if (blob.size === 0) {
      sttPhaseAtom("idle");
      return;
    }
    sttPhaseAtom("transcribing");
    // Backend format sniffing: whisper/llama.cpp-style endpoints reject
    // webm/opus; re-encode to wav, falling back to the raw recording (a
    // backend error beats a silent drop).
    const toSend = await audioBlobToWav(blob).catch(() => blob);
    readFileAsBase64(toSend)
      .then((data) => getChat()!.transcribe(toSend.type, data))
      .then((text) => {
        insertAtCaret(text);
        sttPhaseAtom("idle");
      })
      .catch((err: unknown) => sttFail(err instanceof Error ? err.message : String(err)));
  };
  rec.start();
  sttPhaseAtom("recording");
}

function micStop(): void {
  if (micRecorder) micRecorder.stop();
  else micStopArmed = true; // stop as soon as the pending permission resolves
}

export function onMicMousedown(e: MouseEvent): void {
  // Hold to talk: stop on mouseup wherever the pointer ended up.
  e.preventDefault();
  if (sttPhaseAtom() === "recording") return;
  void micStart();
  const up = () => {
    document.removeEventListener("mouseup", up);
    micStop();
  };
  document.addEventListener("mouseup", up);
}

/** Keyboard route to the same start/stop split (Enter/Space on the mic
 *  button): toggle record on, toggle off on the next press. The mouse
 *  path's mouseup listener never arms here, so nothing double-stops. */
export function onMicKeyToggle(): void {
  if (sttPhaseAtom() === "recording") {
    micStop();
    return;
  }
  void micStart();
}

function requestCompletions(el: HTMLTextAreaElement): void {
  const cursor = el.selectionStart ?? el.value.length;
  const token = ++completionToken;
  getChat()?.requestCompletions(el.value, cursor, (options, prefix) => {
    // Results are for the line as it was at request time; any edit, escape,
    // or blur since then bumped the token, so a late reply is dropped --
    // and none may reopen the menu under the open palette either.
    if (token !== completionToken || paletteAtom()) return;
    if (options.length === 0) {
      completionAtom(null);
      return;
    }
    completionAtom({ options, prefix, index: 0 });
  });
}

export function applyCompletion(el: HTMLTextAreaElement, menu: CompletionMenu, item: CompletionItem): void {
  const cursor = el.selectionStart ?? el.value.length;
  const start = Math.max(0, cursor - menu.prefix.length);
  el.value = el.value.slice(0, start) + item.value + el.value.slice(cursor);
  const pos = start + item.value.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  dismissCompletion();
  autoResize(el);
}

export function onChatKeydown(e: KeyboardEvent): void {
  const el = e.currentTarget as HTMLTextAreaElement;
  const menu = completionAtom();

  if (menu) {
    if (isIgnoresChord(e)) {
      // Alt+I flips the shared ignore pref (ignores-pref.ts) and
      // re-requests the current word, so the visible rows re-answer. Bound
      // only while this popup is up: the palette owns the chord under its
      // overlay (the two must never double-handle), and outside the popup
      // it stays unbound rather than stealing plain typing.
      if (paletteAtom()) return;
      e.preventDefault();
      storeRespectIgnores(!loadRespectIgnores());
      requestCompletions(el);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      dismissCompletion();
      return;
    }
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      completionAtom({ ...menu, index: (menu.index + 1) % menu.options.length });
      return;
    }
    if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
      e.preventDefault();
      const n = menu.options.length;
      completionAtom({ ...menu, index: (menu.index - 1 + n) % n });
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.altKey) {
      // Accept instead of submit; Escape first to send the raw text.
      e.preventDefault();
      applyCompletion(el, menu, menu.options[menu.index]!);
      return;
    }
  } else if (e.key === "Tab" && !e.shiftKey) {
    // Forward Tab requests completions. Shift+Tab is deliberately NOT
    // caught: backward focus traversal is the keyboard's only way out of
    // the composer.
    e.preventDefault();
    requestCompletions(el);
    return;
  } else if (e.key === "Escape") {
    // No popup to dismiss -> Escape blurs the textarea: the keyboard
    // user's way out. Popup-open Escape is handled above (dismiss, no
    // blur).
    e.preventDefault();
    el.blur();
    return;
  }

  // Enter submits, Shift+Enter inserts a newline.
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    el.form?.requestSubmit();
  }
}

// Combobox onSelect arms, native change-event contract: a same-value
// pick never fires them.
export function onProfileChange(profileName: string): void {
  if (!getChat()) return;
  // Switching preserves the conversation (see SessionRegistry.switchProfile).
  getChat()!.switchProfile(profileName);
}

export function onModelChange(modelName: string): void {
  if (!modelName) return;
  getChat()?.sendSlashCommand(`/model ${modelName}`);
}

/** Effort vocabulary mirroring the core /reasoning command's valid list
 *  (command-handlers.ts, plus its "unset"). The server validates; the list
 *  only paints the option rows. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "unset"];

/** Pill suffix vocabulary: which rung of the chain answers (the server's
 *  reasoningEffortSource). */
export const REASONING_SOURCES: Record<string, { word: string; title: string }> = {
  override: { word: "you", title: "Set with /reasoning in this session" },
  profile: { word: "profile", title: "Pinned by the active profile" },
  model: { word: "model", title: "Declared by the model's registry entry" },
};

export function onReasoningChange(level: string): void {
  if (!level) return;
  getChat()?.sendSlashCommand(`/reasoning ${level}`);
}

export function onCancelSession(sessionId: string, armStopped: () => void): void {
  // A Stop on the ATTACHED running session arms the "Work stopped"
  // marker BEFORE the working flips (the optimistic one and chat.cancel's)
  // so the aria-live off-edge reads it. Attached + working only: a stray
  // flag would mislabel a later completion. The marker is app state, so
  // the arm rides in as a parameter.
  if (getChat() && sessionId === getChat()!.sessionIdAtom() && getChat()!.workingAtom()) armStopped();
  getChat()?.send({ type: "cancel", sessionId });
  getChat()?.sessionWorkingMap.set(sessionId, false);
  if (getChat()?.sessionIdAtom() === sessionId) {
    getChat()?.workingAtom(false);
  }
}

/**
 * Header strip fence toggle: flips the ATTACHED session's exec-fence
 * policy. Worker-plane postures only ("fence:" in the display); inline,
 * degraded and log view stay inert. probe -> off is a TWO-STEP ARM (the
 * providers' Remove idiom): the first click arms it with a visible armed
 * state and a timeout, the second within the window commits; off -> probe
 * applies in one click. The strip repaints ONLY from the server's push --
 * never optimistically -- so a refusal cannot leave it lying.
 */
export const FENCE_ARM_MS = 4000;
let fenceArmTimer: ReturnType<typeof setTimeout> | null = null;

function disarmFence(): void {
  if (fenceArmTimer !== null) {
    clearTimeout(fenceArmTimer);
    fenceArmTimer = null;
  }
  fenceArmAtom(false);
}

export function onFenceToggle(): void {
  if (inBrowseView()) return; // browse view: no live session to act on
  const sid = getChat()?.sessionIdAtom() ?? null;
  const posture = getChat()?.toolExecAtom() ?? "";
  if (!sid || !posture.includes("fence:")) return;
  if (posture.includes("fence: off)")) {
    disarmFence();
    getChat()?.setExecFencePolicy("probe");
    return;
  }
  if (!fenceArmAtom()) {
    // First click: arm the OFF proposal. The timeout disarms so a stale
    // arm never rides into an unrelated later click.
    fenceArmAtom(true);
    if (fenceArmTimer !== null) clearTimeout(fenceArmTimer);
    fenceArmTimer = setTimeout(() => {
      fenceArmTimer = null;
      fenceArmAtom(false);
    }, FENCE_ARM_MS);
    return;
  }
  // Second click inside the window: commit.
  disarmFence();
  getChat()?.setExecFencePolicy("off");
}
