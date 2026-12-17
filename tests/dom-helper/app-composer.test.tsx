/// <reference lib="dom" />
// Composer, tab completion, attachments, push-to-talk and the comboboxes.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SVG_NS } from "./index.ts";
import { DRAFT_CARET_STORAGE_KEY, DRAFT_STORAGE_KEY } from "@extensions/webui/ui/composer/draft.ts";
import { ATTACHMENTS_STORAGE_KEY } from "@extensions/webui/ui/composer/attachment-store.ts";
import {
  FakeMediaRecorder,
  SEEDED_DRAFT,
  SID,
  attach,
  clearSent,
  comboOpen,
  el,
  els,
  fireWin,
  g,
  key,
  prepare,
  restoreGlobals,
  sent,
  setComposer,
  sleep,
  store,
  stubMic,
  submitComposer,
  tick,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── Composer ────────────────────────────────────────────────────────────────

describe("composer", () => {
  it("text send goes straight to the socket and clears the box + draft", async () => {
    await attach();
    clearSent();
    await submitComposer(); // draft text restored -> non-empty
    const [msg] = sent<{ type: string; content: string; steering: boolean }>("send");
    expect(msg?.content).toBe(SEEDED_DRAFT);
    expect(msg?.steering).toBe(true);
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("");
    expect(store.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  it("empty composer is inert", async () => {
    clearSent();
    await submitComposer();
    expect(sent("send")).toHaveLength(0);
  });

  it("leading slash routes through the command wire, not send", async () => {
    setComposer("/help me");
    clearSent();
    await submitComposer();
    const [cmd] = sent<{ command: string }>("command");
    expect(cmd?.command).toBe("/help me");
    expect(sent("send")).toHaveLength(0);
  });

  it("Enter submits via the form; Shift+Enter does not", async () => {
    const box = el("#chat-input");
    setComposer("enter send");
    clearSent();
    key(box, "Enter");
    await tick();
    expect(sent<{ content: string }>("send")[0]?.content).toBe("enter send");

    (box as unknown as { value: string }).value = "shift enter";
    clearSent();
    key(box, "Enter", { shiftKey: true });
    await tick();
    expect(sent("send")).toHaveLength(0);
  });

  it("typing schedules the debounced draft save; pagehide flushes it", async () => {
    setComposer("typing work");
    el("#chat-input").dispatchEvent(new Event("input"));
    await tick();
    expect(store.get(DRAFT_STORAGE_KEY)).toBeUndefined(); // still debounced
    // The dom-helper window has no `onpagehide`, so the composer's leave
    // flush bound the beforeunload fallback.
    fireWin("beforeunload");
    expect(store.get(DRAFT_STORAGE_KEY)).toBe("typing work");
    await sleep(280); // the timer fires on the stale closure, harmless
  });

  it("emptying the box clears the stored draft outright", async () => {
    store.set(DRAFT_STORAGE_KEY, "stale");
    setComposer("");
    el("#chat-input").dispatchEvent(new Event("input"));
    await tick();
    expect(store.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  it("the debounced save carries the caret and the focus marker in one write", async () => {
    setComposer("caret work");
    const box = el("#chat-input") as unknown as {
      selectionStart: number | null;
      selectionEnd: number | null;
      focus(): void;
      blur(): void;
    };
    box.selectionStart = 3;
    box.selectionEnd = 5;
    box.focus();
    el("#chat-input").dispatchEvent(new Event("input"));
    await tick();
    expect(store.get(DRAFT_CARET_STORAGE_KEY)).toBeUndefined(); // debounced, same as the text
    fireWin("beforeunload"); // the leave flush runs text+caret as ONE snapshot
    expect(store.get(DRAFT_STORAGE_KEY)).toBe("caret work");
    expect(store.get(DRAFT_CARET_STORAGE_KEY)).toBe(JSON.stringify({ s: 3, e: 5, f: 1 }));
    // Focus given away WITHOUT a keystroke: the composer's blur write demotes
    // the marker, so a reload must not re-grab focus the user abandoned.
    box.blur(); // dom-helper moves activeElement without firing events...
    el("#chat-input").dispatchEvent(new Event("blur")); // ...the handler is the event
    fireWin("beforeunload");
    expect(store.get(DRAFT_CARET_STORAGE_KEY)).toBe(JSON.stringify({ s: 3, e: 5, f: 0 }));
    // An emptied box takes the caret record with the text (clearDraft clears
    // both keys: no orphan marker waiting to focus an empty composer).
    setComposer("");
    el("#chat-input").dispatchEvent(new Event("input"));
    expect(store.has(DRAFT_STORAGE_KEY)).toBe(false);
    expect(store.has(DRAFT_CARET_STORAGE_KEY)).toBe(false);
  });
});

// ── Tab completion ──────────────────────────────────────────────────────────

describe("tab completion", () => {
  const menuItems = () => els(".completion-item");

  async function requestCompletions(line: string): Promise<void> {
    setComposer(line);
    const box = el("#chat-input");
    (box as unknown as { selectionStart: number | null }).selectionStart = line.length;
    clearSent();
    key(box, "Tab");
    await tick();
  }

  function replyCompletions(options: Array<{ value: string; display?: string }>, prefix = "/mod"): void {
    const req = sent<{ requestId: number }>("complete")[0]!;
    ws.fireMessage({ type: "completions", requestId: req.requestId, prefix, options });
  }

  it("Tab with no session is inert; with a session it asks the server", async () => {
    await attach();
    await requestCompletions("/mod");
    const [req] = sent<{ line: string; cursorPos: number }>("complete");
    expect(req?.line).toBe("/mod");
    expect(req?.cursorPos).toBe(4);
  });

  it("reply renders the menu; arrows/Tab cycle; Escape dismisses", async () => {
    await requestCompletions("/mod");
    replyCompletions([{ value: "/model" }, { value: "/models", display: "/models (all)" }]);
    await tick();
    expect(menuItems().map((n) => n.textContent)).toEqual(["/model", "/models (all)"]);
    expect(menuItems()[0]!.classList.contains("active")).toBe(true);

    key(el("#chat-input"), "ArrowDown");
    await tick();
    expect(menuItems()[1]!.classList.contains("active")).toBe(true);
    key(el("#chat-input"), "ArrowUp");
    key(el("#chat-input"), "ArrowUp");
    await tick();
    expect(menuItems()[1]!.classList.contains("active")).toBe(true); // wraps

    key(el("#chat-input"), "Escape");
    await tick();
    expect(document.querySelector("#completion-menu")).toBeNull();
  });

  it("Enter accepts the selection instead of submitting", async () => {
    await requestCompletions("/mod");
    replyCompletions([{ value: "/model" }]);
    await tick();
    clearSent();
    key(el("#chat-input"), "Enter");
    await tick();
    expect(sent("send")).toHaveLength(0);
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("/model");
    expect(document.querySelector("#completion-menu")).toBeNull();
  });

  it("mousedown on an option accepts it; blur dismisses", async () => {
    await requestCompletions("/mod");
    replyCompletions([{ value: "/model" }]);
    await tick();
    menuItems()[0]!.dispatchEvent({ type: "mousedown", preventDefault: () => {} } as unknown as Event);
    await tick();
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("/model");

    await requestCompletions("/mod");
    replyCompletions([{ value: "/model" }]);
    await tick();
    expect(menuItems()).toHaveLength(1);
    el("#chat-input").dispatchEvent(new Event("blur"));
    await tick();
    expect(document.querySelector("#completion-menu")).toBeNull();
  });

  it("a multi-segment path option renders and inserts every segment", async () => {
    await requestCompletions("see src/");
    replyCompletions([{ value: "src/core/completion.ts" }], "src/");
    await tick();
    expect(menuItems().map((n) => n.textContent)).toEqual(["src/core/completion.ts"]);
    key(el("#chat-input"), "Enter");
    await tick();
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("see src/core/completion.ts");
  });

  it("an empty option list closes the menu", async () => {
    await requestCompletions("/mod");
    replyCompletions([]);
    await tick();
    expect(document.querySelector("#completion-menu")).toBeNull();
  });

  it("a reply invalidated by an edit is dropped", async () => {
    await requestCompletions("/mod");
    const req = sent<{ requestId: number }>("complete")[0]!;
    // Any composer edit dismisses the menu and bumps the completion token;
    // the in-flight reply must then reopen nothing.
    setComposer("/mode");
    el("#chat-input").dispatchEvent(new Event("input"));
    ws.fireMessage({ type: "completions", requestId: req.requestId, prefix: "/mod", options: [{ value: "/model" }] });
    await tick();
    expect(document.querySelector("#completion-menu")).toBeNull();
  });
});

// ── Attachments ─────────────────────────────────────────────────────────────

describe("attachments", () => {
  const makeFile = (name: string, type: string, size: number): unknown => ({ name, type, size });

  function dropAll(): void {
    els(".attachment-remove").forEach((b) => b.click());
  }

  async function pick(files: unknown[]): Promise<void> {
    dropAll();
    const fileInput = el("#file-input");
    (fileInput as unknown as { files: unknown[] }).files = files;
    fileInput.dispatchEvent({ type: "change", currentTarget: fileInput } as unknown as Event);
    await tick();
  }

  it("Attach button opens the file picker", () => {
    const fileInput = el("#file-input");
    let opened = 0;
    (fileInput as unknown as { click: () => void }).click = () => {
      opened++;
    };
    el("#attach-btn").click();
    expect(opened).toBe(1);
  });

  it("Attach button is an SVG paperclip with an aria-label", () => {
    const btn = el("#attach-btn");
    expect(btn.getAttribute("aria-label")).toBe("Attach files to the next message");
    // The icon only renders because the JSX runtime mounts the <svg> subtree
    // via createElementNS; assert the mounted node really is namespaced.
    const svg = btn.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg!.namespaceURI).toBe(SVG_NS);
    expect(svg!.querySelector("path")!.namespaceURI).toBe(SVG_NS);
    expect(svg!.getAttribute("aria-hidden")).toBe("true");
  });

  it("picked files become chips with size labels; empty files are skipped", async () => {
    await pick([makeFile("a.txt", "text/plain", 2048), makeFile("empty.txt", "text/plain", 0)]);
    const chips = els(".attachment-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.querySelector(".attachment-name")!.textContent).toBe("a.txt");
    expect(chips[0]!.querySelector(".attachment-size")!.textContent).toBe("2.0 KB");
    expect(el("#file-input").getAttribute("value")).not.toBe("a.txt"); // input reset for re-pick
  });

  it("the staged set persists to storage (payload only; ids are per-boot)", async () => {
    await pick([makeFile("note.txt", "text/plain", 7)]);
    const raw = JSON.parse(store.get(ATTACHMENTS_STORAGE_KEY) ?? "[]");
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ name: "note.txt", mimeType: "text/plain", size: 7 });
    expect(raw[0].id).toBeUndefined();
    dropAll();
    await tick();
    expect(store.has(ATTACHMENTS_STORAGE_KEY)).toBe(false);
  });

  it("the remove button drops a chip", async () => {
    await pick([makeFile("b.bin", "", 1024 * 1024)]);
    expect(els(".attachment-chip")).toHaveLength(1);
    expect(els(".attachment-size")[0]!.textContent).toBe("1.0 MB");
    els(".attachment-remove")[0]!.click();
    await tick();
    expect(els(".attachment-chip")).toHaveLength(0);
  });

  it("sending with attachments ships files and never takes the slash path", async () => {
    await pick([makeFile("note.txt", "text/plain", 512)]);
    setComposer("/not-a-command");
    clearSent();
    await submitComposer();
    const [msg] = sent<{ content: string; files: Array<{ name: string; mimeType: string }> }>("send");
    expect(msg?.content).toBe("/not-a-command");
    expect(msg?.files?.[0]?.name).toBe("note.txt");
    expect(sent("command")).toHaveLength(0);
    expect(els(".attachment-chip")).toHaveLength(0);
    expect(store.has(ATTACHMENTS_STORAGE_KEY)).toBe(false); // sent: never resurrected
  });

  it("a lone attachment sends even with no text", async () => {
    await pick([makeFile("only.txt", "text/plain", 1)]);
    setComposer("   ");
    clearSent();
    await submitComposer();
    const [msg] = sent<{ content: string; files: unknown[] }>("send");
    expect(msg?.files).toHaveLength(1);
  });

  it("size grammar: bytes, KB with one decimal, MB with one decimal", async () => {
    await pick([makeFile("tiny.bin", "x", 5), makeFile("k.bin", "x", 1536), makeFile("m.bin", "x", 3 * 1024 * 1024)]);
    expect(els(".attachment-size").map((n) => n.textContent)).toEqual(["5 B", "1.5 KB", "3.0 MB"]);
    await tick();
  });

  // ── Paste & drag-drop ─────────────────────────────────────────────────────

  function paste(clipboard: { types: string[]; files: unknown[]; text?: string }): { prevented: boolean } {
    const input = el("#chat-input");
    const state = { prevented: false };
    input.dispatchEvent({
      type: "paste",
      currentTarget: input,
      clipboardData: {
        types: clipboard.types,
        files: clipboard.files,
        getData: (kind: string) => (kind === "text/plain" ? clipboard.text ?? "" : ""),
      },
      preventDefault: () => {
        state.prevented = true;
      },
    } as unknown as Event);
    return state;
  }

  function dragForm(type: string, dt: { types: string[]; files?: unknown[] }): { prevented: boolean } {
    const form = el("#chat-form");
    const state = { prevented: false };
    form.dispatchEvent({
      type,
      currentTarget: form,
      dataTransfer: dt,
      preventDefault: () => {
        state.prevented = true;
      },
      stopPropagation: () => {},
    } as unknown as Event);
    return state;
  }

  it("pasted files attach and the paste is intercepted", async () => {
    dropAll();
    await tick();
    const r = paste({ types: ["Files"], files: [makeFile("shot.png", "image/png", 64)] });
    expect(r.prevented).toBe(true);
    await tick();
    expect(els(".attachment-chip")).toHaveLength(1);
    expect(els(".attachment-name")[0]!.textContent).toBe("shot.png");
  });

  it("an anonymous pasted screenshot gets a timestamped name", async () => {
    dropAll();
    await tick();
    paste({ types: ["Files"], files: [makeFile("blob", "image/png", 32)] });
    await tick();
    expect(els(".attachment-name")[0]!.textContent).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png$/);
  });

  it("a mixed text+file paste keeps both", async () => {
    dropAll();
    await tick();
    setComposer("");
    paste({ types: ["Files", "text/plain"], files: [makeFile("d.txt", "text/plain", 8)], text: "look: " });
    await tick();
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("look: ");
    expect(els(".attachment-chip")).toHaveLength(1);
  });

  it("plain-text paste is left to the browser", () => {
    const r = paste({ types: ["text/plain"], files: [], text: "hello" });
    expect(r.prevented).toBe(false);
  });

  it("dragging files highlights the composer; drop attaches and clears it", async () => {
    dropAll();
    await tick();
    const files = [makeFile("drop.txt", "text/plain", 16)];
    const dt = { types: ["Files"], files };
    dragForm("dragenter", dt);
    expect(el("#chat-form").classList.contains("drag-over")).toBe(true);
    expect(dragForm("dragover", dt).prevented).toBe(true);
    const dropped = dragForm("drop", dt);
    expect(dropped.prevented).toBe(true);
    expect(el("#chat-form").classList.contains("drag-over")).toBe(false);
    await tick();
    expect(els(".attachment-chip")).toHaveLength(1);
    expect(els(".attachment-name")[0]!.textContent).toBe("drop.txt");
  });

  it("dragcancel clears the highlight so the next drag starts clean", async () => {
    const dt = { types: ["Files"], files: [] };
    dragForm("dragenter", dt);
    dragForm("dragenter", dt); // nested crossing: depth 2
    dragForm("dragcancel", dt);
    expect(el("#chat-form").classList.contains("drag-over")).toBe(false);
    dragForm("dragenter", dt);
    expect(el("#chat-form").classList.contains("drag-over")).toBe(true);
    dragForm("dragcancel", dt);
  });

  it("dragleave for a non-file drag and a stray drop without files are inert", () => {
    const before = els(".attachment-chip").length;
    dragForm("dragleave", { types: ["text/plain"] });
    expect(el("#chat-form").classList.contains("drag-over")).toBe(false);
    expect(dragForm("drop", { types: ["text/plain"], files: [] }).prevented).toBe(false);
    expect(els(".attachment-chip")).toHaveLength(before);
  });
});

// ── Push-to-talk ────────────────────────────────────────────────────────────

describe("push-to-talk", () => {
  const mousedownMic = (): void => {
    el("#mic-btn").dispatchEvent({ type: "mousedown", preventDefault: () => {} } as unknown as Event);
  };
  const release = (): void => {
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
  };

  it("no mediaDevices: a system notice, never a crash", async () => {
    await attach();
    // Keep `navigator` defined (browsers always have it) but strip capture.
    Object.defineProperty(g, "navigator", { value: {}, configurable: true, writable: true });
    delete g.MediaRecorder;
    clearSent();
    mousedownMic();
    await tick(2);
    expect(el("#message-list").textContent).toContain("secure context");
    expect(document.querySelector("#mic-btn.recording")).toBeNull();
  });

  it("denied permission: mic unavailable notice", async () => {
    stubMic({ deny: true });
    mousedownMic();
    await tick(2);
    expect(el("#message-list").textContent).toContain("permission denied");
  });

  it("released while permission is pending: tracks stop, nothing records", async () => {
    const mic = stubMic({ pending: true });
    mousedownMic();
    release(); // lands before the permission promise resolves
    mic.resolve();
    await tick(2);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    // Idle is glyph-only; the name rides aria-label + title, the glyph is
    // the aria-hidden svg.
    expect(el("#mic-btn").textContent).toBe("");
    expect(el("#mic-btn").getAttribute("aria-label")).toBe(
      "Hold to record; the transcript is inserted into the input",
    );
    expect(el("#mic-btn").querySelector("svg[aria-hidden='true']")).toBeTruthy();
  });

  it("empty recording: back to idle with no transcribe", async () => {
    stubMic({ chunkSize: 0 });
    mousedownMic();
    await tick(2);
    expect(el("#mic-btn").textContent).toBe("● Recording");
    release();
    await tick(3);
    expect(el("#mic-btn").textContent).toBe("");
    expect(sent("transcribe")).toHaveLength(0);
  });

  it("full round trip: record, transcribe, transcript inserted at the caret", async () => {
    stubMic({ chunkSize: 4 });
    setComposer("hello ");
    const box = el("#chat-input");
    (box as unknown as { selectionStart: number | null; selectionEnd: number | null }).selectionStart = 6;
    (box as unknown as { selectionStart: number | null; selectionEnd: number | null }).selectionEnd = 6;

    mousedownMic();
    await tick(2);
    release();
    await tick(2);
    const req = sent<{ id: string; mimeType: string }>("transcribe")[0]!;
    expect(req.mimeType).toContain("audio/");
    expect(el("#mic-btn").textContent).toBe("..."); // transcribing phase
    ws.fireMessage({ type: "transcript", id: req.id, ok: true, text: "dictated words" });
    await tick(2);
    expect((el("#chat-input") as unknown as { value: string }).value).toBe("hello dictated words");
    expect(el("#mic-btn").textContent).toBe("");
  });

  it("failed transcription lands as a system message", async () => {
    stubMic({ chunkSize: 4 });
    clearSent();
    mousedownMic();
    await tick(2);
    release();
    await tick(2);
    const req = sent<{ id: string }>("transcribe")[0]!;
    ws.fireMessage({ type: "transcript", id: req.id, ok: false, error: "backend down" });
    await tick(2);
    expect(el("#message-list").textContent).toContain("backend down");
    expect(el("#mic-btn").textContent).toBe("");
  });
});

// ── Profile / model comboboxes (searchable dropdowns) ──────────────────────
// The controls replaced their native <select>s; these pins ARE the contract:
// open (click/keyboard), live substring filter, arrow highlight + Enter
// dispatch (exactly once), Escape keeps the value, outside mousedown closes
// clean, same-value no-op, server pushes move the display. The switch paths
// underneath are the native selects' own (chat.switchProfile / the /model
// slash command) -- the frame shapes are pinned here end to end.

const comboFilter = (): HTMLElement => el(".combobox-filter");
const comboOptions = (id: string): HTMLElement[] => els(`#${id}-list [role=option]`);
function typeFilter(text: string): void {
  const filter = comboFilter() as unknown as { value: string };
  filter.value = text;
  (filter as unknown as EventTarget).dispatchEvent({ type: "input", currentTarget: filter } as unknown as Event);
}

describe("profile / model comboboxes (searchable dropdowns)", () => {
  it("click opens: listbox + options + a11y flags, and the caret lands in the filter", async () => {
    await attach();
    const trigger = el("#profile-select");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-label")).toBe("Profile");
    trigger.click();
    await tick();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe("profile-select-list");
    expect(el("#profile-select-list").getAttribute("role")).toBe("listbox");
    expect(comboOptions("profile-select").map((o) => o.textContent)).toEqual(["manager", "coder"]);
    // The current value enters selected AND highlighted (a bare Enter re-picks
    // it -- the native "open and press Enter does nothing" shape).
    expect(comboOptions("profile-select")[0]!.getAttribute("aria-selected")).toBe("true");
    expect(comboOptions("profile-select")[0]!.classList.contains("active")).toBe(true);
    // Keyboard-only operation: the popup took the caret to its filter input.
    expect(document.activeElement).toBe(comboFilter());
    // Trigger click toggles closed (same control, same value, nothing sent).
    clearSent();
    trigger.click();
    await tick();
    expect(comboOpen()).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(sent("switchProfile")).toHaveLength(0);
    // Keyboard-only re-open: ArrowDown on the trigger (Enter/Space open via
    // the button's native click activation, which .click() above already
    // exercised).
    key(trigger, "ArrowDown");
    await tick();
    expect(comboOpen()).not.toBeNull();
    expect(document.activeElement).toBe(comboFilter());
    key(comboFilter(), "Escape");
    await tick();
    expect(comboOpen()).toBeNull();
  });

  it("typing filters live (case-insensitive substring); the control keeps its real value", async () => {
    await attach();
    el("#model-select").click();
    await tick();
    typeFilter("M2");
    await tick();
    expect(comboOptions("model-select").map((o) => o.textContent)).toEqual(["m2"]);
    // Filtering never mutates the control: the trigger still shows m1, and a
    // current value that no longer matches the filter IS still the value.
    expect(el("#model-select").textContent).toBe("m1");
    typeFilter("nothing-matches");
    await tick();
    expect(comboOptions("model-select")).toHaveLength(0);
    expect(comboOpen()).not.toBeNull();
    expect(el("#model-select").textContent).toBe("m1");
    typeFilter("");
    await tick();
    expect(comboOptions("model-select")).toHaveLength(2);
    key(comboFilter(), "Escape");
    await tick();
    expect(comboOpen()).toBeNull();
    expect(sent("command")).toHaveLength(0);
  });

  it("ArrowDown + Enter dispatches the profile switch EXACTLY once, then focus is back", async () => {
    await attach();
    clearSent();
    el("#profile-select").click();
    await tick();
    key(comboFilter(), "ArrowDown");
    await tick();
    // Highlight (not native focus) moves; exactly one option carries it.
    expect(comboOptions("profile-select").map((o) => o.classList.contains("active"))).toEqual([
      false,
      true,
    ]);
    expect(comboFilter().getAttribute("aria-activedescendant")).toBe("profile-select-opt-1");
    key(comboFilter(), "Enter");
    await tick();
    const msgs = sent<{ profileName: string }>("switchProfile");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.profileName).toBe("coder");
    expect(comboOpen()).toBeNull();
    expect(el("#profile-select").textContent).toBe("manager"); // display follows the SERVER, not the click
    expect(document.activeElement).toBe(el("#profile-select"));
  });

  it("ArrowUp wraps, and Enter on the already-current value is a no-op (native change parity)", async () => {
    await attach();
    clearSent();
    el("#profile-select").click();
    await tick();
    key(comboFilter(), "ArrowUp"); // from index 0 wrap to the last option
    await tick();
    const opts = comboOptions("profile-select");
    expect(opts.map((o) => o.classList.contains("active"))).toEqual([false, true]);
    // Wrap back down onto the current value and Enter: close WITHOUT a wire.
    key(comboFilter(), "ArrowDown");
    await tick();
    key(comboFilter(), "Enter");
    await tick();
    expect(sent("switchProfile")).toHaveLength(0);
    expect(comboOpen()).toBeNull();
    expect(el("#profile-select").textContent).toBe("manager");
  });

  it("option mousedown selects, closes, and rides the existing slash command once", async () => {
    await attach();
    clearSent();
    el("#model-select").click();
    await tick();
    typeFilter("2");
    await tick();
    const opt = comboOptions("model-select")[0]!;
    opt.dispatchEvent({ type: "mousedown", preventDefault: () => {} } as unknown as Event);
    await tick();
    const cmds = sent<{ command: string }>("command");
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toBe("/model m2");
    expect(comboOpen()).toBeNull();
    // Double-fire guard: in a real browser the picking mousedown is followed
    // by a click on the same press. The options carry NO click listener (the
    // pick is mousedown-only, completion-menu idiom), so the trailing click
    // dispatches nothing.
    opt.dispatchEvent({ type: "click" } as unknown as Event);
    await tick();
    expect(sent("command")).toHaveLength(1);
    expect(el("#model-select").textContent).toBe("m1"); // display waits for the server like before
  });

  it("Escape closes without changing the value -- never commits, even on a NON-current highlight", async () => {
    await attach();
    clearSent();
    el("#profile-select").click();
    await tick();
    // The mutation this pin exists for: Escape routed to the pick path. A
    // filter that matched only the CURRENT value (or nothing) would make
    // that commit a same-value no-op and the test vacuous -- so filter onto
    // a NOT-current option and prove the highlight is genuinely on it:
    // "cod" leaves one option (coder), and typing resets the highlight to
    // it while the control's value is still manager.
    typeFilter("cod");
    await tick();
    expect(comboOptions("profile-select").map((o) => o.textContent)).toEqual(["coder"]);
    expect(comboOptions("profile-select")[0]!.classList.contains("active")).toBe(true);
    expect(comboFilter().getAttribute("aria-activedescendant")).toBe("profile-select-opt-0");
    expect(el("#profile-select").textContent).toBe("manager");
    key(comboFilter(), "Escape");
    await tick();
    expect(comboOpen()).toBeNull();
    expect(el("#profile-select").textContent).toBe("manager");
    expect(sent("switchProfile")).toHaveLength(0);
    expect(document.activeElement).toBe(el("#profile-select"));
  });

  it("mousedown outside closes without a change; mousedown inside does not", async () => {
    await attach();
    clearSent();
    el("#model-select").click();
    await tick();
    // Inside: the filter input itself.
    document.dispatchEvent({ type: "mousedown", target: comboFilter() } as unknown as Event);
    expect(comboOpen()).not.toBeNull();
    // Outside: anywhere else.
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();
    expect(comboOpen()).toBeNull();
    expect(sent("command")).toHaveLength(0);
    expect(el("#model-select").textContent).toBe("m1");
  });

  it("opening one control closes the other (one popup app-wide)", async () => {
    await attach();
    el("#profile-select").click();
    await tick();
    // The real browser's sequence: mousedown lands outside the open popup
    // first (closes it), then the click opens the new one.
    document.dispatchEvent({
      type: "mousedown",
      target: el("#model-select"),
    } as unknown as Event);
    await tick();
    expect(comboOpen()).toBeNull();
    el("#model-select").click();
    await tick();
    expect(comboOptions("model-select")).toHaveLength(2);
    key(comboFilter(), "Escape");
    await tick();
  });

  it("server pushes move the control display (external value sync)", async () => {
    await attach();
    expect(el("#profile-select").textContent).toBe("manager");
    ws.fireMessage({ type: "profileSwitched", sessionId: SID, profile: "coder", success: true });
    await tick();
    expect(el("#profile-select").textContent).toBe("coder");
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "model", value: "m2" });
    await tick();
    expect(el("#model-select").textContent).toBe("m2");
    // A push while OPEN repaints the trigger too (the filter text is its own
    // space; the control's display is server truth either way). Escape here
    // also lands on a NON-current highlight (filter "cod" highlighted coder,
    // the push moved the value back to manager): zero wire after it is the
    // second face of the Escape-never-commits pin.
    clearSent();
    el("#profile-select").click();
    await tick();
    typeFilter("cod");
    ws.fireMessage({ type: "profileSwitched", sessionId: SID, profile: "manager", success: true });
    await tick();
    expect(el("#profile-select").textContent).toBe("manager");
    key(comboFilter(), "Escape");
    await tick();
    expect(comboOpen()).toBeNull();
    expect(sent("switchProfile")).toHaveLength(0);
    // Put the fixture back for the sections behind this one.
    await attach();
  });

  it("reasoning pill: unset baseline, picks ride /reasoning ONCE, server pushes repaint", async () => {
    await attach();
    // No effectiveReasoningEffort on the attach payload: the pill shows the command's
    // own "unset" (the value round-trips: /reasoning unset is the CLI verb).
    const trigger = el("#reasoning-select");
    expect(trigger.localName).toBe("button");
    expect(trigger.getAttribute("aria-label")).toBe("Reasoning");
    expect(trigger.textContent).toBe("unset");
    clearSent();
    trigger.click();
    await tick();
    expect(comboOptions("reasoning-select").map((o) => o.textContent)).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "unset",
    ]);
    const opt = comboOptions("reasoning-select")[4]!; // "high"
    opt.dispatchEvent({ type: "mousedown", preventDefault: () => {} } as unknown as Event);
    await tick();
    const cmds = sent<{ command: string }>("command");
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toBe("/reasoning high");
    expect(comboOpen()).toBeNull();
    // Display follows the SERVER echo, not the click.
    expect(el("#reasoning-select").textContent).toBe("unset");
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "effectiveReasoningEffort", value: "high" });
    await tick();
    expect(el("#reasoning-select").textContent).toBe("high");
    // null (and a JSON-dropped value) lands back on "unset".
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "effectiveReasoningEffort", value: null });
    await tick();
    expect(el("#reasoning-select").textContent).toBe("unset");
  });

  it("reasoning effort rides the attach payload; re-picking the current value is a no-op", async () => {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: SID,
      profile: "manager",
      currentModel: "m1",
      models: ["m1"],
      effectiveReasoningEffort: "medium",
    });
    await tick();
    expect(el("#reasoning-select").textContent).toBe("medium");
    clearSent();
    el("#reasoning-select").click();
    await tick();
    // Enter on the entered-highlight (the current value) closes WITHOUT a wire.
    key(comboFilter(), "Enter");
    await tick();
    expect(sent("command")).toHaveLength(0);
    expect(comboOpen()).toBeNull();
    // Put the fixture back for the sections behind this one.
    await attach();
  });
  it("reasoning pill: the rung suffix attributes where the value comes from", async () => {
    await attach();
    // No attribution on the wire: no suffix (the baseline attach carries none).
    expect(el("#reasoning-selector .reasoning-source")).toBeNull();
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: SID,
      profile: "manager",
      currentModel: "m1",
      models: ["m1"],
      effectiveReasoningEffort: "high",
      reasoningEffortSource: "override",
    });
    await tick();
    expect(el("#reasoning-select").textContent).toBe("high");
    expect(el("#reasoning-selector .reasoning-source")?.textContent).toBe("you");
    // Live pushes repaint the suffix; null clears it.
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "reasoningEffortSource", value: "profile" });
    await tick();
    expect(el("#reasoning-selector .reasoning-source")?.textContent).toBe("profile");
    expect(el("#reasoning-selector .reasoning-source")?.getAttribute("title")).toContain("profile");
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "reasoningEffortSource", value: "model" });
    await tick();
    expect(el("#reasoning-selector .reasoning-source")?.textContent).toBe("model");
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "reasoningEffortSource", value: null });
    await tick();
    expect(el("#reasoning-selector .reasoning-source")).toBeNull();
    // Put the fixture back for the sections behind this one.
    await attach();
  });
});

describe("composer send steering", () => {
  it("every webui send carries steering: true (the switch retired; the wire shape did not move)", async () => {
    // The composer's send site passes steer=true unconditionally; chat.ts
    // still ADDS the field conditionally (its default false is for other
    // callers), so the frame matches the old steer-checked case.
    await attach();
    setComposer("first line");
    clearSent();
    await submitComposer();
    setComposer("second line");
    await submitComposer();
    const sends = sent<{ steering?: boolean }>("send");
    expect(sends).toHaveLength(2);
    expect(sends.every((m) => m.steering === true)).toBe(true);
  });
});

describe("queue box mount (real app wiring)", () => {
  it("the queue box renders as a plain in-flow child of the form", async () => {
    // The overlay fix's DOM half: the box must stay a direct child of
    // #chat-form. The CSS pins (webui-queue-box-css.test.ts) read the
    // stylesheet for the missing overlay geometry; this pins the mount so
    // CSS and DOM cannot drift apart.
    await attach();
    ws.fireMessage({ type: "queueUpdate", sessionId: SID, items: [{ id: "q1", mode: "turn", text: "mine" }] });
    await tick();
    const box = el("#queue-box");
    expect(box).toBeTruthy();
    expect(box.parentElement!.id).toBe("chat-form");
    // The sibling the box joined: also a plain form child.
    expect(el("#attachment-chips").parentElement!.id).toBe("chat-form");
    // Collapse the box again (the queue atom outlives the test).
    ws.fireMessage({ type: "queueUpdate", sessionId: SID, items: [] });
    await tick();
  });

  it("Edit opens the inline editor through the REAL wiring: one flush, no other atom", async () => {
    // The subscription pin: queueEditingAtom must be in the app's render
    // effect list (queueAtoms). Without it the click writes an atom that
    // schedules no render and the editor only appears when some unrelated
    // atom repaints -- late, and empty. Exactly one tick between click and
    // assert, and no other atom touched in between: the incidental-
    // resurrection path cannot mask a missing subscription.
    await attach();
    ws.fireMessage({
      type: "queueUpdate",
      sessionId: SID,
      items: [{ id: "q1", mode: "steer", text: "original words" }],
    });
    await tick();
    el(".queue-row-edit").click();
    await tick();
    const input = el(".queue-edit-input");
    expect(input).toBeTruthy();
    expect((input as unknown as { value: string }).value).toBe("original words");
    expect(document.activeElement).toBe(input);
    // Collapse the box and close the editor (the atoms outlive the test).
    ws.fireMessage({ type: "queueUpdate", sessionId: SID, items: [] });
    await tick();
  });
});

