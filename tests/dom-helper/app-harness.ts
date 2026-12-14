/// <reference lib="dom" />
// Boot harness for the app-wiring suites: browser stubs, the seeded session,
// the app import, and the helpers every app-wiring file uses. A file that
// imports this boots app.tsx in ITS OWN process (`bun run test`/`coverage`
// run --parallel, which implies --isolate), so the scenario families live in
// separate files and each one boots a clean app with the same seed.
//
// All browser stubs below are installed before the import. A caller that
// wants the globals restored registers `afterAll(restoreGlobals)`; isolated
// processes would drop them anyway.

import { FakeWebSocket } from "./index.ts";
import { DRAFT_STORAGE_KEY, DRAFT_CARET_STORAGE_KEY } from "@extensions/webui/ui/composer/draft.ts";
import { ATTACHMENTS_STORAGE_KEY } from "@extensions/webui/ui/composer/attachment-store.ts";

export const SID = "s-ui-0001";
export const L1 = "l-ui-0001";

// ── Browser env (before the app import) ─────────────────────────────────────

export const g = globalThis as Record<string, unknown>;
const prev = {
  localStorage: g.localStorage,
  WebSocket: g.WebSocket,
  fetch: g.fetch,
  confirm: g.confirm,
  prompt: g.prompt,
  FileReader: g.FileReader,
  MediaRecorder: g.MediaRecorder,
  location: g.location,
};

// The fragment the page loads AT: read once at boot, spent on the first
// connected frame, so it has to be in the bar before app.tsx is imported.
const BOOT_HASH = "#/session/boot-1#7";

// Three lines on purpose: the boot pin asserts the composer autoExpands a
// restored multi-line draft WITHOUT any key event (the draft-restore seam
// re-measures once the node is connected).
export const SEEDED_DRAFT = "restored draft\nsecond line of the draft\nthird";
export const store = new Map<string, string>([
  ["hotdog-webui-token", "tok"],
  // The composer mounts with this draft restored (ref contract)...
  [DRAFT_STORAGE_KEY, SEEDED_DRAFT],
  // ...and with the caret that went down with the reload (marker CLEAR: the
  // selection hydrates, the composer must NOT grab focus at boot -- the
  // no-steal matrix continues on the exported seam below).
  [DRAFT_CARET_STORAGE_KEY, JSON.stringify({ s: 5, e: 9, f: 0 })],
  // ...and with one attachment staged by the previous page load.
  [
    ATTACHMENTS_STORAGE_KEY,
    JSON.stringify([{ name: "kept.png", mimeType: "image/png", size: 4, data: "QUJDRA==" }]),
  ],
  // The sessions sidebar boots COLLAPSED from the previous visit's choice:
  // the boot read is only observable through a seeded key, so the boot file
  // verifies the restore and then reopens the panel (prepare() does that for
  // every other file).
  ["hotdog.sidebarCollapsed", "1"],
  // Chat mode (the default side) seeded EXPLICITLY so the chat/editor-mode
  // section can observe the boot read without ever booting the app swapped:
  // the whole suite renders the chat layout. The section flips and returns.
  ["hotdog.editorMode", "0"],
]);
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};
// draft.ts reaches storage through window.localStorage (the dom-helper stub
// window has none) -- point both at the same map.
(window as unknown as { localStorage: unknown }).localStorage = g.localStorage;
g.WebSocket = FakeWebSocket;

/** State the suite mutates: login replies, confirm/prompt answers, fetch log. */
export const app = {
  loginReply: { status: 200, ok: true, json: async () => ({ token: "fresh-tok" }) } as {
    status: number;
    ok: boolean;
    json?: () => Promise<unknown>;
  },
  confirmAnswer: true,
  confirmSeen: [] as string[],
  promptAnswer: "renamed" as string | null,
  fetchLog: [] as Array<{ url: string; init?: RequestInit }>,
};

g.fetch = async (url: unknown, init?: RequestInit) => {
  app.fetchLog.push({ url: String(url), init });
  // Boot's /verify always passes: the auth section drives /login instead.
  return (String(url) === "/login" ? app.loginReply : { status: 200, ok: true, json: async () => ({}) }) as unknown as Response;
};
g.confirm = (msg?: unknown) => {
  app.confirmSeen.push(String(msg ?? ""));
  return app.confirmAnswer;
};
g.prompt = () => app.promptAnswer;

// FileReader/Blob readers: base64 payloads are stubbed, never real audio.
class FakeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(file: Blob): void {
    const size = (file as unknown as { size: number }).size ?? 0;
    this.result = `data:audio/webm;base64,${"A".repeat(size)}`;
    queueMicrotask(() => this.onload?.());
  }
}
g.FileReader = FakeFileReader;

// MediaRecorder double: stop() replays one chunk and fires onstop.
export class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static nextChunkSize = 8;
  mimeType = "audio/webm";
  stream: unknown;
  ondataavailable: ((e: { data: { size: number } }) => void) | null = null;
  onstop: (() => void) | null = null;
  startCount = 0;
  stopCount = 0;
  chunkSize: number;
  constructor(stream: unknown) {
    this.stream = stream;
    this.chunkSize = FakeMediaRecorder.nextChunkSize;
    FakeMediaRecorder.instances.push(this);
  }
  start(): void {
    this.startCount++;
  }
  stop(): void {
    this.stopCount++;
    if (this.chunkSize > 0) this.ondataavailable?.({ data: { size: this.chunkSize } });
    this.onstop?.();
  }
}

export function stubMic(opts: { deny?: boolean; pending?: boolean; chunkSize?: number } = {}): { resolve: () => void } {
  FakeMediaRecorder.nextChunkSize = opts.chunkSize ?? 8;
  g.MediaRecorder = FakeMediaRecorder;
  const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
  let release: () => void = () => {};
  const getUserMedia = () => {
    if (opts.deny) return Promise.reject(new Error("denied"));
    if (opts.pending) return new Promise<unknown>((res) => { release = () => res({ getTracks: () => tracks }); });
    return Promise.resolve({ getTracks: () => tracks });
  };
  Object.defineProperty(g, "navigator", {
    value: { mediaDevices: { getUserMedia } },
    configurable: true,
    writable: true,
  });
  return { resolve: () => release() };
}

const appEl = document.createElement("div");
appEl.setAttribute("id", "app");
document.body.appendChild(appEl);

export const win = window as unknown as Record<string, unknown>;
const prevWin = {
  innerWidth: win.innerWidth,
  innerHeight: win.innerHeight,
  addEventListener: win.addEventListener,
  removeEventListener: win.removeEventListener,
  localStorage: win.localStorage,
};
win.innerWidth = 1200;
// The Recent Logs height clamp reads the viewport height the same way the
// sidebar width reads the viewport width (half of it, at most).
win.innerHeight = 900;
export const winListeners = new Map<string, Set<(e: unknown) => void>>();
win.addEventListener = (type: string, cb: (e: unknown) => void) => {
  (winListeners.get(type) ?? winListeners.set(type, new Set()).get(type)!).add(cb);
};
win.removeEventListener = (type: string, cb: (e: unknown) => void) => {
  winListeners.get(type)?.delete(cb);
};
export function fireWin(type: string): void {
  for (const cb of [...(winListeners.get(type) ?? [])]) cb({ type });
}

export function restoreGlobals(): void {
  appEl.remove();
  win.innerWidth = prevWin.innerWidth;
  win.innerHeight = prevWin.innerHeight;
  win.addEventListener = prevWin.addEventListener;
  win.removeEventListener = prevWin.removeEventListener;
  if (prevWin.localStorage === undefined) delete win.localStorage;
  else win.localStorage = prevWin.localStorage;
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  delete (g as { navigator?: unknown }).navigator;
}

// A boot deep link cannot be typed after the fact, and no `history` here: the
// bar write is a no-op off a browser, which is the posture under test anyway.
g.location = {
  hash: BOOT_HASH,
  host: "localhost:0",
  pathname: "/",
  search: "",
  href: `http://localhost:0/${BOOT_HASH}`,
};

const wsBase = FakeWebSocket.instances.length;
await import("@extensions/webui/ui/app.tsx");
export const composerModule = await import("@extensions/webui/ui/composer/composer.ts");
export const paletteModule = await import("@extensions/webui/ui/composer/palette.tsx");
await tick();
export const ws = FakeWebSocket.instances[wsBase]!;

// ── Helpers ─────────────────────────────────────────────────────────────────

export function tick(times = 1): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < times; i++) p = p.then(() => new Promise<void>((r) => setTimeout(r, 0)));
  return p;
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const el = (sel: string): HTMLElement => document.querySelector(sel) as unknown as HTMLElement;
export const els = (sel: string): HTMLElement[] => Array.from(document.querySelectorAll(sel)) as unknown as HTMLElement[];

/** The settings dialog header's Refresh is the glyph-button standard
 *  (.file-reload-btn, no text node): find it by aria-label, scoped to the
 *  dialog so a workbench pane elsewhere can never shadow the lookup. */
export const settingsRefresh = (): HTMLElement =>
  els(".settings-view .file-reload-btn").find((b) => b.getAttribute("aria-label") === "Refresh")!;

export function sent<T = Record<string, unknown>>(type: string): T[] {
  return ws.sent
    .map((s) => JSON.parse(s) as T & { type: string })
    .filter((m) => (m as { type: string }).type === type);
}
export const clearSent = (): void => {
  ws.sent.length = 0;
};
export const sentTypes = (): string[] => ws.sent.map((s) => String((JSON.parse(s) as { type: string }).type));
export const comboOpen = (): HTMLElement | null => document.querySelector(".combobox-popup");
export const composerDisabled = () => el("#chat-input").hasAttribute("disabled");
export const activeRows = (sel: string) => els(`${sel}.active`);

export const sessionRow = {
  id: SID,
  profile: "manager",
  title: null,
  model: "m1",
  createdAt: 1,
  lastActivityAt: 2,
  connectedClients: 1,
  messageCount: 3,
};
export const logRow = { id: L1, createdAt: 1, lastActivityAt: 2, messageCount: 5 };

export async function attach(): Promise<void> {
  ws.fireMessage({
    type: "sessionCreated",
    sessionId: SID,
    profile: "manager",
    title: null,
    currentModel: "m1",
    models: ["m1", "m2"],
    sttEnabled: true,
  });
  ws.fireMessage({ type: "sessionState", sessionId: SID, key: "cursor", value: 3 });
  ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
  ws.fireMessage({ type: "logsListed", logs: [logRow] });
  ws.fireMessage({ type: "profiles", profiles: { manager: { body: "", model: null }, coder: { body: "", model: null } } });
  await tick();
}

export function setComposer(text: string): void {
  const box = el("#chat-input");
  (box as unknown as { value: string }).value = text;
}

export async function submitComposer(): Promise<void> {
  el("#chat-form").dispatchEvent(new Event("submit"));
  await tick();
}

/** Keyboard event on a node: plain object keeps key/shiftKey/target fields. */
export function key(node: Element, k: string, over: Record<string, unknown> = {}): void {
  // currentTarget rides on the payload: the dom-helper does not rewrite it
  // during the bubbling walk, and the app reads handlers off it.
  node.dispatchEvent({ type: "keydown", key: k, currentTarget: node, preventDefault: () => {}, ...over } as unknown as Event);
}

/** Authenticate the boot socket (what the server does on a valid token). */
async function connect(): Promise<void> {
  ws.fireOpen();
  ws.fireMessage({ type: "authOk" });
  await tick();
}

/** The state a scenario family (other than the boot file) starts from:
 *  connected, one attached session, seeded chips dismissed, sidebar open. */
export async function prepare(): Promise<void> {
  await connect();
  await attach();
  const remove = document.querySelector(".attachment-remove") as HTMLElement | null;
  if (remove !== null) {
    remove.click();
    await tick();
  }
  if (el("#sidebar").classList.contains("sidebar-hidden")) {
    el("#sidebar-toggle").click();
    await tick();
  }
}
