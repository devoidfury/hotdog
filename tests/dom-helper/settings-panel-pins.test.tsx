/// <reference lib="dom" />
// CONTROLLER PINS for the settings panel: pin the controller's OBSERVABLE
// behavior at the module boundary -- rendered categories, the edit-row flows
// (control -> app callback), and the save-path interactions -- so the panel's
// internals can move between modules with THESE PINS STAYING GREEN, not by
// re-reading diffs.
//
// Boundary rule: every import below comes from settings/panel.tsx or
// settings/settings.ts (plus the session setChat seam and the wire types);
// panel.tsx re-exports every symbol it used to export, so nothing here ever
// edits. No mock.module; the wire double rides setChat like the existing
// controller test.

import { describe, it, expect, afterEach } from "bun:test";
import { setChat } from "@extensions/webui/ui/session.ts";
import {
  settingsAtom,
  openSettings,
  onConfigSnapshot,
  startSettingsEditRow,
  cancelSettingsEditRow,
  saveSettingsEditRow,
  onSetConfigKey,
  listAddCommit,
  listElementRemove,
  providerRemoveConfirm,
  onEditConfigList,
} from "@extensions/webui/ui/settings/settings.ts";
import {
  SettingsViewer,
  initialSettingsPanelState,
  openSettingsPanel,
  refreshSettingsPanel,
  closeSettingsPanel,
  applySnapshotReply,
  startSettingsEdit,
  cancelSettingsEdit,
  setSettingsQuery,
  setSettingsCategory,
  parseEditValue,
  pendingDisplay,
  requestSettingsSave,
  flushSettingsSave,
  applySetConfigReply,
  rejectSettingsSave,
  categoryGroups,
  categoryOf,
  rowMatchesQuery,
  fieldUnitKeys,
  fieldUnitCount,
  friendlyLabel,
  GENERAL_CATEGORY,
  OTHER_CATEGORY,
  CATEGORY_TITLES,
  keyNamespace,
  splitProviderRows,
  splitListBlocks,
  isChromeElementRow,
  listOwnerKey,
  requestListOp,
  flushListOp,
  applyListOpReply,
  parseListAddValue,
  type SettingsPanelState,
  type SettingsQueuedSave,
} from "@extensions/webui/ui/settings/panel.tsx";
import type { ChatController } from "@extensions/webui/ui/chat/chat.ts";
import type {
  ConfigKeyEditWire,
  ConfigKeyEntryWire,
  ConfigSnapshotResultWire,
} from "@extensions/websocket/protocol.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

// ── Fixtures ─────────────────────────────────────────────────────────────────
// PIN_SECRET rides a hostile resolved slot on a leafSecret row: a buggy frame
// must NEVER paint it (the sweep below asserts its absence).
const PIN_SECRET = "PIN-SENTINEL-7712-NEVER-IN-THE-DOM";

// PIN_SNAP: one section per category shape -- core scalars (General), a
// namespace (WebUI), a chrome'd array-of-primitives block family (Workspace),
// a card-shaped providers section, and a file-only unknown (Other). The rail
// numbers below are derived from the field-unit doctrine (leaf 1, array 1,
// object element/card 1 with everything under it rolling in, chrome 0).
const PIN_SNAP: ConfigSnapshotResultWire = {
  type: "configSnapshotResult",
  ts: 1700000000000,
  configDir: "/home/u/.config/hotdog",
  files: [{ path: "/home/u/.config/hotdog/defaults.json", inUse: true, status: "ok" }],
  findings: [],
  sections: [
    {
      name: "core",
      rows: [
        { key: "theme", description: "Theme", default: "dark", file: "light", resolved: "light" },
        { key: "maxIterations", description: "Max iterations", default: 25, resolved: 25 },
        { key: "systemPromptTemplate", description: "Big prose", default: null, file: "Once upon a time...[truncated]", resolved: "Once upon a time...[truncated]", edit: { type: "string", seedless: true } },
        { key: "modelGroups", description: "Model groups", file: { fast: ["m1"] }, edit: { type: "json" } },
      ],
    },
    {
      name: "webui",
      rows: [
        { key: "webui.port", description: "WebUI server port", default: 3000, file: 4321, resolved: 4321, edit: { type: "number" } },
        { key: "webui.host", description: "WebUI server host", default: "127.0.0.1", resolved: "127.0.0.1" },
        { key: "webui.flag", description: "A flag", default: false, resolved: true, edit: { type: "boolean" } },
      ],
    },
    {
      name: "loop-detect",
      rows: [{ key: "loopDetect.enabled", description: "Watch tool calls", default: true, resolved: true, edit: { type: "boolean" } }],
    },
    {
      name: "workspace",
      rows: [
        { key: "workspace.deny", description: "Denied path globs", arrayChrome: true, file: ["dist", "build"] },
        { key: "workspace.deny[0]", file: "dist", edit: { type: "string" } },
        { key: "workspace.deny[1]", file: "build", edit: { type: "string" } },
        { key: "workspace.tags", description: "Nothing appended yet", arrayChrome: true, file: [] },
        { key: "workspace.modes", description: "Active modes", arrayChrome: true, file: ["fast"] },
        { key: "workspace.modes[0]", file: "fast", edit: { type: "string", enum: ["fast", "balanced", "thorough"] } },
        { key: "workspace.flags", description: "Feature booleans", arrayChrome: true, file: [true] },
        { key: "workspace.flags[0]", file: true, edit: { type: "boolean" } },
      ],
    },
    {
      name: "providers",
      rows: [
        { key: "providers", description: "Model providers", file: [{ name: "p1" }, { name: "p2" }] },
        { key: "providers[0]", description: "Provider entry", file: { name: "p1", url: "http://a/v1" } },
        { key: "providers[0].url", description: "Provider base URL", file: "http://a/v1", edit: { type: "string" } },
        { key: "providers[0].apiKey", description: "Provider API key.", leafSecret: true, file: null, redacted: true, resolved: PIN_SECRET, edit: { type: "string", writeOnly: true } },
        { key: "providers[0].nickname", description: "A key the schema does not know", file: "kept-verbatim" },
        { key: "providers[1]", description: "Provider entry", file: { name: "p2" } },
        { key: "providers[1].contextLength", description: "Context window", edit: { type: "integer" } },
        { key: "providers[1].legend", description: "Nothing attests this" },
      ],
    },
    {
      name: "themee",
      rows: [{ key: "themee", file: "solarized" }],
    },
  ],
};

// The card-shaped providers section on its own.
const PIN_PROVIDERS: ConfigSnapshotResultWire = {
  ...PIN_SNAP,
  sections: [PIN_SNAP.sections[4]!],
};

// The fallback (unparseable-array) shape: dotted providers.<name>.<field>.
const PIN_PROVIDERS_FALLBACK: ConfigSnapshotResultWire = {
  type: "configSnapshotResult",
  ts: 1700000000000,
  configDir: "/home/u/.config/hotdog",
  files: [{ path: "/home/u/.config/hotdog/defaults.json", inUse: true, status: "ok" }],
  findings: [],
  sections: [
    {
      name: "providers",
      rows: [
        { key: "providers.slow.url", description: "Provider base URL", file: "http://slow/v1" },
        { key: "providers.slow.apiKey", description: "Provider API key.", leafSecret: true, file: null, redacted: true },
        { key: "providers.quick.url", description: "Provider base URL", file: "http://quick/v1" },
      ],
    },
  ],
};

// ── Harness (same shape as the dom-helper settings tests) ───────────────────

let current: Mounted | null = null;

function renderPanel(
  snapshot: ConfigSnapshotResultWire | null,
  opts: {
    pending?: boolean;
    onClose?: () => void;
    onRefresh?: () => void;
    editing?: string | null;
    pendingSave?: { key: string; reqId: number; shown: string } | null;
    queuedSaves?: SettingsQueuedSave[];
    editError?: { key: string; message: string } | null;
    needsRestart?: boolean;
    editedKeys?: string[];
    query?: string;
    category?: string | null;
    onQuery?: (q: string) => void;
    onCategory?: (c: string | null) => void;
    onEdit?: (key: string) => void;
    onCancelEdit?: () => void;
    onSaveEdit?: (key: string, raw: string, edit: ConfigKeyEditWire) => void;
    onListAddStart?: (key: string) => void;
    onListAddCommit?: (key: string, raw: string, edit?: ConfigKeyEditWire) => void;
    onListAddCancel?: () => void;
    onListRemove?: (elementKey: string) => void;
    addingList?: string | null;
    confirmRemoveKey?: string | null;
    listError?: { key: string; message: string } | null;
    listBusy?: boolean;
    focusProviderName?: string | null;
    onProviderRemoveArm?: (cardKey: string, index: number, name: string) => void;
    onProviderRemoveConfirm?: (index: number, name: string) => void;
    onProviderRemoveCancel?: () => void;
  } = {},
): HTMLElement {
  const host = document.createElement("div");
  current = mount(
    <SettingsViewer
      snapshot={snapshot}
      pending={opts.pending ?? false}
      rootRef={() => {}}
      onClose={opts.onClose ?? noop}
      onRefresh={opts.onRefresh ?? noop}
      editing={opts.editing ?? null}
      pendingSave={opts.pendingSave ?? null}
      queuedSaves={opts.queuedSaves ?? []}
      editError={opts.editError ?? null}
      needsRestart={opts.needsRestart ?? false}
      editedKeys={opts.editedKeys ?? []}
      query={opts.query ?? ""}
      category={opts.category ?? null}
      onQuery={opts.onQuery ?? noop}
      onCategory={opts.onCategory ?? noop}
      onEdit={opts.onEdit ?? noop}
      onCancelEdit={opts.onCancelEdit ?? noop}
      onSaveEdit={opts.onSaveEdit ?? noop}
      addingList={opts.addingList ?? null}
      confirmRemoveKey={opts.confirmRemoveKey ?? null}
      listError={opts.listError ?? null}
      listBusy={opts.listBusy ?? false}
      focusProviderName={opts.focusProviderName ?? null}
      onListAddStart={opts.onListAddStart ?? noop}
      onListAddCommit={opts.onListAddCommit ?? noop}
      onListAddCancel={opts.onListAddCancel ?? noop}
      onListRemove={opts.onListRemove ?? noop}
      onProviderRemoveArm={opts.onProviderRemoveArm ?? noop}
      onProviderRemoveConfirm={opts.onProviderRemoveConfirm ?? noop}
      onProviderRemoveCancel={opts.onProviderRemoveCancel ?? noop}
    />,
    host as unknown as DomNode,
  );
  return host.querySelector(".settings-view") as unknown as HTMLElement;
}

afterEach(() => {
  current?.unmount();
  current = null;
  setChat(null);
  // A test may leave a panel open or a save in flight; reset through the
  // public atom (closeSettings itself reaches for the header button --
  // DOM-oracle turf).
  settingsAtom({ ...initialSettingsPanelState, open: false });
});

const rows = (root: HTMLElement) => Array.from(root.querySelectorAll(".settings-row")) as unknown as HTMLElement[];
const rowForKey = (root: HTMLElement, key: string): HTMLElement =>
  rows(root).find((r) => r.getAttribute("data-key") === key)!;
const buttonLabeled = (scope: HTMLElement, label: string): HTMLElement | undefined =>
  (Array.from(scope.querySelectorAll("button")) as unknown as HTMLElement[]).find((b) => b.textContent === label);
const buttonByAria = (scope: HTMLElement, ariaLabel: string): HTMLElement | undefined =>
  (Array.from(scope.querySelectorAll("button")) as unknown as HTMLElement[]).find((b) => b.getAttribute("aria-label") === ariaLabel);
const dispatch = (el: HTMLElement, ev: Record<string, unknown>): void => {
  el.dispatchEvent(ev as unknown as Event);
};
const valueText = (row: HTMLElement): string =>
  (row.querySelector(".settings-value") as unknown as HTMLElement)?.textContent ?? "";

// ── The wire double (setChat seam, zero mock.module) ────────────────────────

const wire: {
  snapshots: number[];
  sets: Array<{ id: number; key: string; payload: unknown }>;
  lists: Array<{ id: number; keyPath: string; op: string; name: unknown; index: unknown; value: unknown }>;
} = { snapshots: [], sets: [], lists: [] };

function fakeChat(): void {
  wire.snapshots = [];
  wire.sets = [];
  wire.lists = [];
  setChat({
    requestConfigSnapshot: (id: number) => {
      wire.snapshots.push(id);
    },
    setConfigKey: (id: number, key: string, payload: unknown) => {
      wire.sets.push({ id, key, payload });
    },
    editConfigList: (id: number, keyPath: string, op: string, name: unknown, index: unknown, value: unknown) => {
      wire.lists.push({ id, keyPath, op, name, index, value });
    },
  } as unknown as ChatController);
}

// ── Lifecycle + snapshot doctrine (pure) ────────────────────────────────────

describe("pins: lifecycle + snapshot doctrine", () => {
  it("open re-fetches with a fresh id; close drops the snapshot; saveReqId rides both", () => {
    const opened = openSettingsPanel({ ...initialSettingsPanelState, saveReqId: 7 });
    expect(opened.open).toBe(true);
    expect(opened.pending).toBe(true);
    expect(opened.reqId).toBe(1);
    expect(opened.saveReqId).toBe(7); // the write sequence survives the visit churn
    const closed = closeSettingsPanel(opened);
    expect(closed.snapshot).toBeNull();
    expect(closed.open).toBe(false);
    expect(closed.saveReqId).toBe(7);
    const reopened = openSettingsPanel(closed);
    expect(reopened.reqId).toBe(3); // every open re-fetches (id bumped again)
  });

  it("refresh bumps the id; stale snapshot replies (older / undefined) drop whole", () => {
    let s = openSettingsPanel(initialSettingsPanelState);
    s = refreshSettingsPanel(s);
    expect(s.reqId).toBe(2);
    expect(applySnapshotReply(s, 1, PIN_SNAP)).toBe(s); // older: identity (nothing settled)
    expect(applySnapshotReply(s, undefined, PIN_SNAP)).toBe(s);
    const applied = applySnapshotReply(s, 2, PIN_SNAP);
    expect(applied.snapshot).toBe(PIN_SNAP);
    expect(applied.pending).toBe(false);
  });

  it("the controller applies a matching snapshot and drops a stale one (settings.ts boundary)", () => {
    fakeChat();
    openSettings(); // reqId 1 in flight
    onConfigSnapshot(settingsAtom().reqId + 5, PIN_SNAP);
    expect(settingsAtom().snapshot).toBeNull(); // stale: dropped whole
    onConfigSnapshot(settingsAtom().reqId, PIN_SNAP);
    expect(settingsAtom().snapshot).toBe(PIN_SNAP);
    expect(settingsAtom().pending).toBe(false);
  });
});

// ── Category rendering (pinned through the viewer) ───────────────────────────

describe("pins: category rendering", () => {
  it("the rail carries the present categories in display order with FIELD-UNIT counts", () => {
    const root = renderPanel(PIN_SNAP);
    const cats = Array.from(root.querySelectorAll(".settings-cat")) as unknown as HTMLElement[];
    expect(cats.map((c) => c.querySelector(".settings-cat-title")!.textContent)).toEqual([
      "All settings",
      "General",
      "WebUI",
      "Providers",
      "Loop Detect",
      "Workspace",
      OTHER_CATEGORY,
    ]);
    // Derived from the doctrine: General 4 leaves; WebUI 3; Providers 2 cards
    // (heading chrome 0, every field under a card rolls in); Loop Detect 1;
    // Workspace 4 (deny array 1 -- elements roll up, empty tags array 1, modes
    // 1, flags 1); Other 1. "All settings" is the SUM, never a row count.
    expect(cats.map((c) => c.querySelector(".settings-cat-count")!.textContent)).toEqual([
      "15",
      "4",
      "3",
      "2",
      "1",
      "4",
      "1",
    ]);
  });

  it("sections render in the same order and EVERY snapshot row lands in exactly one", () => {
    const root = renderPanel(PIN_SNAP);
    const titles = Array.from(root.querySelectorAll(".settings-section-title")).map((t) => t.textContent);
    expect(titles).toEqual(["General", "WebUI", "Providers", "Loop Detect", "Workspace", OTHER_CATEGORY]);
    const allKeys = PIN_SNAP.sections.flatMap((s) => s.rows.map((r) => r.key));
    const domKeys = (
      Array.from(
        root.querySelectorAll(".settings-row, .settings-list-block, .settings-providers-heading, .settings-provider-card"),
      ) as unknown as HTMLElement[]
    )
      .map((el) => el.getAttribute("data-key"))
      .filter((k): k is string => k !== null && allKeys.includes(k));
    expect(domKeys.length).toBe(allKeys.length);
    for (const k of allKeys) expect(domKeys.filter((d) => d === k)).toHaveLength(1);
  });

  it("categoryGroups is pure display: General first, Other last, exactly-once coverage", () => {
    const groups = categoryGroups(PIN_SNAP);
    expect(groups[0]!.title).toBe(GENERAL_CATEGORY);
    expect(groups[groups.length - 1]!.title).toBe(OTHER_CATEGORY);
    const covered = groups.flatMap((g) => g.rows.map((r) => r.key));
    const all = PIN_SNAP.sections.flatMap((s) => s.rows.map((r) => r.key));
    expect(covered.sort()).toEqual([...all].sort());
    expect(new Set(covered).size).toBe(covered.length);
  });

  it("categoryOf maps core scalars to General, namespaces to the map, unknowns to Other", () => {
    const row = (key: string): ConfigKeyEntryWire => ({ key });
    expect(categoryOf("core", row("theme"))).toBe(GENERAL_CATEGORY);
    expect(categoryOf("core", row("compaction.enabled"))).toBe("Compaction");
    expect(categoryOf("webui", row("webui.port"))).toBe("WebUI");
    expect(categoryOf("providers", row("providers[0].url"))).toBe("Providers");
    expect(categoryOf("themee", row("themee"))).toBe(OTHER_CATEGORY);
    // The map itself is the curated surface (rail order = declaration order).
    expect(CATEGORY_TITLES.webui).toBe("WebUI");
    expect(CATEGORY_TITLES.loopDetect).toBe("Loop Detect");
  });

  it("keyNamespace strips indices; friendlyLabel derives and invents nothing", () => {
    expect(keyNamespace("providers[0].url")).toBe("providers");
    expect(keyNamespace("webui.port")).toBe("webui");
    expect(keyNamespace("theme")).toBe("theme");
    expect(friendlyLabel("webui.port")).toBe("Port");
    expect(friendlyLabel("apiKey")).toBe("API Key");
  });

  it("rowMatchesQuery is case/kebab-insensitive over keyPath AND description", () => {
    const row: ConfigKeyEntryWire = { key: "loopDetect.repeatThreshold", description: "Identical repeats before the first nudge" };
    expect(rowMatchesQuery(row, "loop-detect")).toBe(true);
    expect(rowMatchesQuery(row, "LOOP_DETECT.repeat")).toBe(true);
    expect(rowMatchesQuery(row, "nudge")).toBe(true);
    expect(rowMatchesQuery(row, "zzz")).toBe(false);
    expect(rowMatchesQuery(row, "")).toBe(true);
  });

  it("a search narrows by category; a category with no matches is neutralized (state survives)", () => {
    // "port" matches ONLY webui.port: the rail is search-truth.
    const root = renderPanel(PIN_SNAP, { query: "port" });
    const rail = Array.from(root.querySelectorAll(".settings-cat")) as unknown as HTMLElement[];
    expect(rail.map((c) => c.querySelector(".settings-cat-title")!.textContent)).toEqual(["All settings", "WebUI"]);
    expect(rail.map((c) => c.querySelector(".settings-cat-count")!.textContent)).toEqual(["1", "1"]);
    const currentOf = (el: HTMLElement, title: string): string | null =>
      (Array.from(el.querySelectorAll(".settings-cat")) as unknown as HTMLElement[])
        .find((c) => c.querySelector(".settings-cat-title")!.textContent === title)!
        .getAttribute("aria-current");
    // A selection that holds no matches is NEUTRALIZED: "All settings" takes
    // the current marker and the pane shows every match...
    const dead = renderPanel(PIN_SNAP, { query: "port", category: "Bash Tool" });
    expect(currentOf(dead, "All settings")).toBe("true");
    expect(currentOf(dead, "WebUI")).toBe("false");
    expect(rows(dead).map((r) => r.getAttribute("data-key"))).toEqual(["webui.port"]);
    // ...while a LIVE selection marks itself and keeps the narrowed pane.
    const live = renderPanel(PIN_SNAP, { query: "port", category: "WebUI" });
    expect(currentOf(live, "WebUI")).toBe("true");
    expect(currentOf(live, "All settings")).toBe("false");
    expect(rows(live).map((r) => r.getAttribute("data-key"))).toEqual(["webui.port"]);
    // The rail filter ops are pure visits.
    let s = setSettingsQuery(openSettingsPanel(initialSettingsPanelState), "loop");
    s = setSettingsCategory(s, "WebUI");
    expect(s.query).toBe("loop");
    expect(s.category).toBe("WebUI");
    expect(closeSettingsPanel(s).query).toBe(""); // a new visit starts clean
  });

  it("field units: chrome headings count 0, cards and arrays count 1, under-rows roll up", () => {
    const providersRows = PIN_PROVIDERS.sections[0]!.rows;
    expect(fieldUnitCount(providersRows)).toBe(2); // two cards; heading chrome is 0
    const keys = fieldUnitKeys(providersRows);
    expect(keys).toEqual(["providers[0]", "providers[1]"]);
    // The workspace block family: deny array = 1 (elements roll up), tags
    // (empty chrome) = 1, modes = 1, flags = 1.
    const wsRows = PIN_SNAP.sections[3]!.rows;
    expect(fieldUnitKeys(wsRows)).toEqual(["workspace.deny", "workspace.tags", "workspace.modes", "workspace.flags"]);
  });
});

// ── Edit-row flows (control -> app callback, every stamp kind) ──────────────

describe("pins: edit-row flows", () => {
  it("startSettingsEditRow / cancelSettingsEditRow drive the atom (settings.ts boundary)", () => {
    settingsAtom({ ...initialSettingsPanelState, open: true, editError: { key: "x", message: "stale" } });
    startSettingsEditRow("modelGroups");
    expect(settingsAtom().editing).toBe("modelGroups");
    expect(settingsAtom().editError).toBeNull(); // the switch dismisses a prior refusal
    startSettingsEditRow("theme");
    expect(settingsAtom().editing).toBe("theme");
    cancelSettingsEditRow();
    expect(settingsAtom().editing).toBeNull();
    // cancel with nothing open and no error is identity.
    const before = settingsAtom();
    cancelSettingsEditRow();
    expect(settingsAtom()).toBe(before);
    // The pure transitions agree.
    expect(startSettingsEdit(before, "k").editing).toBe("k");
    expect(cancelSettingsEdit(startSettingsEdit(before, "k")).editing).toBeNull();
  });

  it("boolean: the toggle IS the save; the optimistic flip renders while pending", () => {
    const saves: Array<{ key: string; raw: string; edit: ConfigKeyEditWire }> = [];
    const root = renderPanel(PIN_SNAP, { onSaveEdit: (key, raw, edit) => saves.push({ key, raw, edit }) });
    const toggle = rowForKey(root, "webui.flag").querySelector('[role="switch"]') as unknown as HTMLElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    toggle.click();
    expect(saves).toEqual([{ key: "webui.flag", raw: "false", edit: { type: "boolean" } }]);
    const pending = renderPanel(PIN_SNAP, { pendingSave: { key: "webui.flag", reqId: 1, shown: "false" } });
    expect(
      rowForKey(pending, "webui.flag").querySelector('[role="switch"]')!.getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("number: the stepper steps and clamps; the value blurs/Enters raw; unchanged saves nothing", () => {
    const saves: Array<{ key: string; raw: string; edit: ConfigKeyEditWire }> = [];
    const root = renderPanel(PIN_SNAP, { onSaveEdit: (key, raw, edit) => saves.push({ key, raw, edit }) });
    const row = rowForKey(root, "webui.port");
    const input = row.querySelector(".settings-edit-input") as unknown as HTMLElement & { value: string };
    expect(input.getAttribute("value")).toBe("4321");
    input.value = "4321"; // the dom-helper does not reflect attributes into .value
    dispatch(input, { type: "blur" });
    expect(saves).toHaveLength(0); // unchanged blur: zero wire traffic
    input.value = "4399";
    dispatch(input, { type: "keydown", key: "Enter" });
    expect(saves.pop()).toEqual({ key: "webui.port", raw: "4399", edit: { type: "number" } });
    buttonByAria(row, "Increase webui.port")!.click();
    expect(saves.pop()!.raw).toBe("4400");
    // An in-flight save turns a step-back into a queue update (the undo rides).
    const pendingRoot = renderPanel(PIN_SNAP, {
      pendingSave: { key: "webui.port", reqId: 1, shown: "4400" },
      onSaveEdit: (key, raw) => saves.push({ key, raw, edit: { type: "number" } }),
    });
    buttonByAria(rowForKey(pendingRoot, "webui.port"), "Decrease webui.port")!.click();
    expect(saves.pop()).toEqual({ key: "webui.port", raw: "4399", edit: { type: "number" } });
  });

  it("seedless string: the box starts EMPTY and saves only non-empty", () => {
    const saves: Array<{ key: string; raw: string }> = [];
    const root = renderPanel(PIN_SNAP, { onSaveEdit: (key, raw) => saves.push({ key, raw }) });
    const input = rowForKey(root, "systemPromptTemplate").querySelector(
      ".settings-edit-input",
    ) as unknown as HTMLElement & { value: string };
    expect(input.value ?? "").toBe(""); // the truncation stub never seeds the field
    dispatch(input, { type: "blur" });
    dispatch(input, { type: "keydown", key: "Enter" });
    expect(saves).toHaveLength(0);
    input.value = "A brand new prompt.";
    dispatch(input, { type: "blur" });
    expect(saves).toEqual([{ key: "systemPromptTemplate", raw: "A brand new prompt." }]);
  });

  it("json: Edit JSON reveals the textarea; Save ships the raw text; Enter never saves", () => {
    const opens: string[] = [];
    const saves: Array<{ key: string; raw: string }> = [];
    let cancels = 0;
    const closed = renderPanel(PIN_SNAP, {
      onEdit: (k) => opens.push(k),
      onSaveEdit: (key, raw) => saves.push({ key, raw }),
      onCancelEdit: () => cancels++,
    });
    buttonLabeled(rowForKey(closed, "modelGroups"), "Edit JSON")!.click();
    expect(opens).toEqual(["modelGroups"]);
    const root = renderPanel(PIN_SNAP, {
      editing: "modelGroups",
      onSaveEdit: (key, raw) => saves.push({ key, raw }),
      onCancelEdit: () => cancels++,
    });
    const row = rowForKey(root, "modelGroups");
    const area = row.querySelector("textarea.settings-edit-input") as unknown as HTMLElement & { value: string };
    expect(area.textContent).toBe('{\n  "fast": [\n    "m1"\n  ]\n}'); // seeded from the shipped value
    dispatch(area, { type: "keydown", key: "Enter" });
    expect(saves).toHaveLength(0);
    area.value = '{"fast": ["m1", "m2"]}';
    buttonLabeled(row, "Save")!.click();
    expect(saves).toEqual([{ key: "modelGroups", raw: '{"fast": ["m1", "m2"]}' }]);
    dispatch(area, { type: "keydown", key: "Escape" });
    expect(cancels).toBe(1);
  });

  it("writeOnly: the REPLACE box is never prefilled; Set fires with the typed bytes and clears itself", () => {
    const saves: Array<{ key: string; raw: string }> = [];
    const root = renderPanel(PIN_PROVIDERS, { onSaveEdit: (key, raw) => saves.push({ key, raw }) });
    const row = rowForKey(root, "providers[0].apiKey");
    const box = row.querySelector(".settings-edit-secret") as unknown as HTMLElement & { value: string };
    expect(box.getAttribute("type")).toBe("password");
    expect(box.value ?? "").toBe("");
    expect(valueText(row)).toBe("set (redacted)");
    buttonLabeled(row, "Set")!.click();
    expect(saves).toEqual([{ key: "providers[0].apiKey", raw: "" }]); // the parse refuses it locally (pinned below)
    box.value = "FRESH-SECRET";
    buttonLabeled(row, "Set")!.click();
    expect(saves.pop()).toEqual({ key: "providers[0].apiKey", raw: "FRESH-SECRET" });
    expect(box.value).toBe(""); // the typed bytes leave the screen the moment Set fires
    expect(root.textContent).not.toContain(PIN_SECRET);
  });

  it("parseEditValue keeps obvious garbage off the wire (the courtesy parse)", () => {
    expect(parseEditValue({ type: "boolean" }, "truthy")).toEqual({ ok: false, error: "choose true or false" });
    expect(parseEditValue({ type: "integer" }, "2.5")).toEqual({ ok: false, error: "a whole number is required" });
    expect(parseEditValue({ type: "string", writeOnly: true }, "")).toEqual({ ok: false, error: "no new value entered" });
    expect(parseEditValue({ type: "json" }, "{")).toEqual({ ok: false, error: expect.stringContaining("invalid JSON") });
    expect(parseEditValue({ type: "string" }, "x")).toEqual({ ok: true, payload: { value: "x" } });
  });
});

// ── Save path at the module boundary (the DO-NOT-TOUCH queue contract) ──────

describe("pins: save path at the boundary", () => {
  it("a parse miss stays off the wire and lands the error on the row", () => {
    fakeChat();
    saveSettingsEditRow("webui.flag", "truthy", { type: "boolean" });
    expect(wire.sets.length).toBe(0);
    expect(settingsAtom().editError).toEqual({ key: "webui.flag", message: "choose true or false" });
  });

  it("a successful save goes out with a fresh id and the optimistic display", () => {
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" });
    expect(wire.sets).toEqual([{ id: 1, key: "webui.port", payload: { value: 4399 } }]);
    expect(settingsAtom().pendingSave).toEqual({ key: "webui.port", reqId: 1, shown: "4399" });
    expect(settingsAtom().editError).toBeNull();
  });

  it("writes SERIALIZE: one in flight, the rest queue last-write-wins per path", () => {
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" }); // in flight
    saveSettingsEditRow("theme", "solarized", { type: "string" }); // queued
    saveSettingsEditRow("theme", "dark", { type: "string" }); // REPLACES the queued theme entry
    expect(wire.sets.length).toBe(1);
    expect(settingsAtom().queuedSaves).toEqual([
      { key: "theme", payload: { value: "dark" }, shown: "dark" },
    ]);
    // The reply drains the OLDEST queued write with a fresh id.
    onSetConfigKey(1, { type: "setConfigKeyResult", requestId: 1, ok: true, value: 4399 });
    expect(wire.sets.length).toBe(2);
    expect(wire.sets[1]).toEqual({ id: 2, key: "theme", payload: { value: "dark" } });
    expect(settingsAtom().pendingSave?.key).toBe("theme");
    expect(settingsAtom().queuedSaves.length).toBe(0);
  });

  it("a reply for a superseded id drops whole: nothing settles, nothing drains", () => {
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" });
    saveSettingsEditRow("theme", "dark", { type: "string" });
    const before = settingsAtom();
    onSetConfigKey(before.saveReqId + 99, { type: "setConfigKeyResult", ok: true });
    expect(settingsAtom()).toBe(before);
    expect(wire.sets.length).toBe(1);
  });

  it("a refusal renders verbatim AND the queue still drains (newest intent rides)", () => {
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" });
    saveSettingsEditRow("theme", "dark", { type: "string" });
    onSetConfigKey(1, { type: "setConfigKeyResult", requestId: 1, ok: false, error: "port must be >= 1" });
    expect(settingsAtom().editError).toEqual({ key: "webui.port", message: "port must be >= 1" });
    expect(wire.sets.length).toBe(2); // the queued write goes out regardless
    expect(wire.sets[1]!.key).toBe("theme");
    // An error-less refusal still carries the honest fallback text.
    settingsAtom({ ...initialSettingsPanelState, open: true });
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" });
    onSetConfigKey(1, { type: "setConfigKeyResult", requestId: 1, ok: false });
    expect(settingsAtom().editError).toEqual({ key: "webui.port", message: "save failed" });
  });

  it("needsRestart folds from the reply FIELD; editedKeys only accumulate under it", () => {
    fakeChat();
    saveSettingsEditRow("webui.port", "4399", { type: "number" });
    onSetConfigKey(1, { type: "setConfigKeyResult", requestId: 1, ok: true, value: 4399 });
    expect(settingsAtom().needsRestart).toBe(false);
    expect(settingsAtom().editedKeys).toEqual([]);
    saveSettingsEditRow("theme", "dark", { type: "string" });
    onSetConfigKey(2, { type: "setConfigKeyResult", requestId: 2, ok: true, value: "dark", needsRestart: true });
    expect(settingsAtom().needsRestart).toBe(true);
    expect(settingsAtom().editedKeys).toEqual(["theme"]);
    // A later save WITHOUT needsRestart keeps the banner (this visit) and the badge.
    saveSettingsEditRow("webui.port", "4400", { type: "number" });
    onSetConfigKey(3, { type: "setConfigKeyResult", requestId: 3, ok: true, value: 4400 });
    expect(settingsAtom().needsRestart).toBe(true);
    expect(settingsAtom().editedKeys).toEqual(["theme"]);
  });

  it("an ok reply patches the row's FILE slot: scalar, re-parsed JSON, redacted secret", () => {
    const snap: ConfigSnapshotResultWire = {
      ...PIN_SNAP,
      sections: [
        {
          name: "webui",
          rows: [
            { key: "webui.port", file: 4321, resolved: 4321 },
            { key: "modelGroups", file: { fast: ["m1"] } },
            { key: "webSearch.braveApiKey", leafSecret: true, file: null, redacted: true },
          ],
        },
      ],
    };
    const base: SettingsPanelState = { ...initialSettingsPanelState, open: true, snapshot: snap };
    const rowOf = (s: SettingsPanelState, key: string): ConfigKeyEntryWire =>
      s.snapshot!.sections[0]!.rows.find((r) => r.key === key)!;
    // scalar -> the value
    let s: SettingsPanelState = { ...base, pendingSave: { key: "webui.port", reqId: 1, shown: "5" } };
    s = applySetConfigReply(s, 1, { type: "setConfigKeyResult", requestId: 1, ok: true, value: 5 });
    expect(rowOf(s, "webui.port")!.file).toBe(5);
    expect(s.pendingSave).toBeNull();
    // container -> the echoed JSON text re-parsed
    s = { ...base, pendingSave: { key: "modelGroups", reqId: 2, shown: "" } };
    s = applySetConfigReply(s, 2, { type: "setConfigKeyResult", requestId: 2, ok: true, valueText: '{"fast":["m2"]}' });
    expect(rowOf(s, "modelGroups")!.file).toEqual({ fast: ["m2"] });
    // writeOnly secret -> file:null + redacted:true (the only honest post-save ship)
    s = { ...base, pendingSave: { key: "webSearch.braveApiKey", reqId: 3, shown: "" } };
    s = applySetConfigReply(s, 3, { type: "setConfigKeyResult", requestId: 3, ok: true, redacted: true });
    expect(rowOf(s, "webSearch.braveApiKey")!.file).toBeNull();
    expect(rowOf(s, "webSearch.braveApiKey")!.redacted).toBe(true);
    // an unparsable echo patches nothing
    s = { ...base, pendingSave: { key: "modelGroups", reqId: 4, shown: "" } };
    const untouched = applySetConfigReply(s, 4, { type: "setConfigKeyResult", requestId: 4, ok: true, valueText: "not json" });
    expect(untouched.snapshot).toBe(snap);
  });

  it("pendingDisplay never carries secret or json bytes; the queue fns are pure", () => {
    expect(pendingDisplay({ type: "string", writeOnly: true }, { valueText: "S" })).toBe("");
    expect(pendingDisplay({ type: "json" }, { valueText: "{}" })).toBe("");
    expect(pendingDisplay({ type: "boolean" }, { value: true })).toBe("true");
    expect(pendingDisplay({ type: "number" }, { value: 5 })).toBe("5");
    // requestSettingsSave: idle -> send with a fresh id; busy -> queue replace.
    const idle = { ...initialSettingsPanelState, saveReqId: 4 };
    const r1 = requestSettingsSave(idle, "k", { value: 1 }, "1");
    expect(r1.send).toEqual({ reqId: 5, key: "k", payload: { value: 1 } });
    expect(r1.state.pendingSave).toEqual({ key: "k", reqId: 5, shown: "1" });
    const r2 = requestSettingsSave(r1.state, "j", { value: 2 }, "2");
    expect(r2.send).toBeNull();
    expect(r2.state.queuedSaves).toEqual([{ key: "j", payload: { value: 2 }, shown: "2" }]);
    // flush: nothing while pending; the oldest rides next, error cleared only for it.
    expect(flushSettingsSave(r1.state).send).toBeNull();
    const settled = { ...r2.state, pendingSave: null, editError: { key: "j", message: "x" } };
    const f = flushSettingsSave(settled);
    expect(f.send).toEqual({ reqId: 6, key: "j", payload: { value: 2 } });
    expect(f.state.editError).toBeNull();
    const other = { ...r2.state, pendingSave: null, editError: { key: "zzz", message: "x" } };
    expect(flushSettingsSave(other).state.editError).toEqual({ key: "zzz", message: "x" });
    // rejectSettingsSave lands the hint; cancelSettingsEdit drops it.
    const rej = rejectSettingsSave(idle, "k", "hint");
    expect(rej.editError).toEqual({ key: "k", message: "hint" });
    expect(cancelSettingsEdit(rej).editError).toBeNull();
  });
});

// ── List ops at the boundary ────────────────────────────────────────────────

describe("pins: list ops at the boundary", () => {
  it("an empty provider name is refused locally with zero wire traffic", () => {
    fakeChat();
    listAddCommit("providers", "   ");
    expect(wire.lists.length).toBe(0);
    expect(settingsAtom().listError?.message).toContain("Provider names can't be empty");
    expect(settingsAtom().listError?.key).toBe("providers");
  });

  it("a typed append parses against the element stamp and ships the frame", () => {
    fakeChat();
    listAddCommit("workspace.deny", "node_modules", { type: "string" });
    expect(wire.lists.length).toBe(1);
    expect(wire.lists[0]!.keyPath).toBe("workspace.deny");
    expect(wire.lists[0]!.op).toBe("append");
    expect(wire.lists[0]!.value).toBe("node_modules");
    // Off-kind is refused locally, never sent as a string.
    listAddCommit("workspace.deny", "abc", { type: "integer" });
    expect(wire.lists.length).toBe(1);
    expect(settingsAtom().listError?.message).toContain("not a number");
  });

  it("an element remove ships the frame; success re-reads the snapshot and folds needsRestart", () => {
    fakeChat();
    listElementRemove("workspace.deny[1]");
    expect(wire.lists.length).toBe(1);
    expect(wire.lists[0]).toEqual({ id: 1, keyPath: "workspace.deny[1]", op: "remove", name: undefined, index: undefined, value: undefined });
    const snapsBefore = wire.snapshots.length;
    onEditConfigList(1, { type: "editConfigListResult", requestId: 1, ok: true, needsRestart: true });
    expect(wire.snapshots.length).toBe(snapsBefore + 1); // the file is the truth: re-read
    expect(settingsAtom().needsRestart).toBe(true);
  });

  it("a provider remove ships the index in the frame AND the keyPath", () => {
    fakeChat();
    providerRemoveConfirm(1, "p2");
    expect(wire.lists.length).toBe(1);
    expect(wire.lists[0]!.keyPath).toBe("providers[1]");
    expect(wire.lists[0]!.op).toBe("remove");
    expect(wire.lists[0]!.index).toBe(1);
  });

  it("a stale list reply settles nothing (op survives, no drain) but an ok still re-reads", () => {
    fakeChat();
    listElementRemove("workspace.deny[1]");
    const before = settingsAtom();
    const snapsBefore = wire.snapshots.length;
    onEditConfigList(before.listReqId + 99, { type: "editConfigListResult", ok: true });
    expect(settingsAtom().pendingList).toBe(before.pendingList);
    expect(wire.lists.length).toBe(1);
    expect(wire.snapshots.length).toBe(snapsBefore + 1);
  });

  it("requestListOp: send shapes, busy-queue replacement, owner key", () => {
    // The owner key strips the TRAILING index (a remove's element keyPath);
    // an append's array keyPath has none and rides unchanged.
    expect(listOwnerKey("providers[1]")).toBe("providers");
    expect(listOwnerKey("workspace.deny[0]")).toBe("workspace.deny");
    expect(listOwnerKey("providers")).toBe("providers");
    const idle = { ...initialSettingsPanelState, listReqId: 2 };
    const a = requestListOp(idle, "append", "providers", { name: "p3" });
    expect(a.send).toEqual({ reqId: 3, op: "append", keyPath: "providers", name: "p3" });
    expect(a.state.pendingList?.reqId).toBe(3);
    expect(a.state.addingList).toBeNull(); // the field closes when the op goes out
    // Busy: a second op queues last-write-wins on its path.
    const b = requestListOp(a.state, "append", "workspace.deny", { value: "x" });
    expect(b.send).toBeNull();
    expect(b.state.queuedList).toEqual([{ op: "append", keyPath: "workspace.deny", value: "x" }]);
    const c = requestListOp(b.state, "append", "workspace.deny", { value: "y" });
    expect(c.state.queuedList).toEqual([{ op: "append", keyPath: "workspace.deny", value: "y" }]);
    // The drain sends the defined-fields-only shape with a fresh id.
    const settled = { ...c.state, pendingList: null };
    const d = flushListOp(settled);
    expect(d.send).toEqual({ reqId: 4, op: "append", keyPath: "workspace.deny", value: "y" });
    expect("name" in (d.send ?? {})).toBe(false);
  });

  it("applyListOpReply: ok clears + focuses a new provider; refusal re-opens the add on the owner", () => {
    let s: SettingsPanelState = {
      ...initialSettingsPanelState,
      open: true,
      pendingList: { reqId: 1, op: "append", keyPath: "providers", name: "p3" },
      addingList: "providers",
    };
    let next = applyListOpReply(s, 99, { type: "editConfigListResult", ok: true });
    expect(next).toBe(s); // stale drops whole
    s = { ...s, pendingList: { reqId: 2, op: "append", keyPath: "providers", name: "p3" } };
    next = applyListOpReply(s, 2, { type: "editConfigListResult", requestId: 2, ok: true, needsRestart: true });
    expect(next.pendingList).toBeNull();
    expect(next.addingList).toBeNull();
    expect(next.needsRestart).toBe(true);
    expect(next.focusProviderName).toBe("p3"); // the new card gets focused after the refresh
    // A refused append re-opens the field on the OWNING block; a remove does not.
    const refused = applyListOpReply(
      { ...initialSettingsPanelState, open: true, pendingList: { reqId: 3, op: "append", keyPath: "workspace.deny[0]", name: undefined } },
      3,
      { type: "editConfigListResult", requestId: 3, ok: false, error: "mixed types" },
    );
    expect(refused.listError).toEqual({ key: "workspace.deny", message: "mixed types" });
    expect(refused.addingList).toBe("workspace.deny");
    const refusedRemove = applyListOpReply(
      { ...initialSettingsPanelState, open: true, pendingList: { reqId: 4, op: "remove", keyPath: "workspace.deny[0]" } },
      4,
      { type: "editConfigListResult", requestId: 4, ok: false },
    );
    expect(refusedRemove.listError).toEqual({ key: "workspace.deny", message: "list change failed" });
    expect(refusedRemove.addingList).toBeNull();
  });

  it("parseListAddValue: typed scalars only; secrets and containers refuse honestly", () => {
    expect(parseListAddValue(undefined, "x")).toEqual({ ok: true, value: "x" });
    expect(parseListAddValue(undefined, "  ")).toEqual({ ok: false, error: "a value is required" });
    expect(parseListAddValue({ type: "integer" }, "7")).toEqual({ ok: true, value: 7 });
    expect(parseListAddValue({ type: "boolean" }, "false")).toEqual({ ok: true, value: false });
    expect(parseListAddValue({ type: "string", writeOnly: true }, "  ")).toEqual({ ok: false, error: "no new value entered" });
    expect(parseListAddValue({ type: "json" }, "{}")).toEqual({ ok: false, error: "a list element is not a container" });
  });
});

// ── Provider rendering ──────────────────────────────────────────────────────

describe("pins: provider rendering", () => {
  it("splitProviderRows partitions: top heading, index-sorted cards, fallbacks, leftovers", () => {
    const rowsIn: ConfigKeyEntryWire[] = [
      { key: "providers[2]", file: { name: "p3" } }, // out of order on purpose
      { key: "providers", file: [{ name: "p1" }] },
      { key: "providers[0]", file: { name: "p1", url: "http://a/v1" } },
      { key: "providers[0].url", file: "http://a/v1" },
      { key: "providers[1]", file: { url: "http://b/v1" } }, // name falls to the .name field row
      { key: "providers[1].name", file: "p2" },
      { key: "providers.slow.url", file: "http://slow/v1" },
      { key: "providers[", file: "junk" }, // malformed: a leftover, never dropped
      { key: "providers.bare", file: "x" }, // dotted with no field: also a leftover
    ];
    const split = splitProviderRows(rowsIn);
    expect(split.top?.key).toBe("providers");
    expect(split.cards.map((c) => c.key)).toEqual(["providers[0]", "providers[1]", "providers[2]"]);
    expect(split.cards.map((c) => c.name)).toEqual(["p1", "p2", "p3"]);
    expect(split.cards[0]!.fields.map((f) => f.key)).toEqual(["providers[0].url"]);
    expect(split.fallbacks.map((f) => f.name)).toEqual(["slow"]);
    expect(split.leftovers.map((r) => r.key)).toEqual(["providers[", "providers.bare"]);
    // Every shipped row lands in exactly one place.
    const placed = [split.top, ...split.cards.flatMap((c) => [c.header, ...c.fields]), ...split.fallbacks.flatMap((f) => f.rows), ...split.leftovers].filter(
      (r): r is ConfigKeyEntryWire => r !== undefined,
    );
    expect(placed.length).toBe(rowsIn.length);
  });

  it("one card per provider: bold name + mono path; the chrome never dumps", () => {
    const root = renderPanel(PIN_PROVIDERS);
    const cards = Array.from(root.querySelectorAll(".settings-provider-card")) as unknown as HTMLElement[];
    expect(cards.map((c) => c.getAttribute("data-key"))).toEqual(["providers[0]", "providers[1]"]);
    expect(cards[0]!.querySelector(".settings-provider-name")!.textContent).toBe("p1");
    expect(cards[0]!.querySelector(".settings-provider-path")!.textContent).toBe("providers[0]");
    expect(root.querySelector(".settings-providers-heading")!.getAttribute("data-key")).toBe("providers");
    // No whole-array dump, no per-element JSON editor.
    expect(root.textContent).not.toContain("name: p1, name: p2");
    expect(
      (Array.from(root.querySelectorAll(".settings-btn")) as unknown as HTMLElement[]).filter((b) => b.textContent === "Edit JSON"),
    ).toHaveLength(0);
    // Field rows live inside their card (unknown keys included).
    const inCard = (card: HTMLElement, key: string): HTMLElement | undefined =>
      (Array.from(card.querySelectorAll(".settings-row")) as unknown as HTMLElement[]).find((r) => r.getAttribute("data-key") === key);
    expect(inCard(cards[0]!, "providers[0].url")).toBeTruthy();
    expect(inCard(cards[0]!, "providers[0].nickname")).toBeTruthy();
    expect(inCard(cards[0]!, "providers[0].nickname")!.textContent).toContain("kept-verbatim");
    expect(inCard(cards[1]!, "providers[0].nickname")).toBeUndefined();
    // The absent UNstamped child stays inert with the honest hint.
    const legend = rowForKey(root, "providers[1].legend");
    expect(legend.querySelector(".settings-value")!.textContent).toBe("(unset)");
    expect(legend.querySelector("input, textarea, button")).toBeNull();
    // The absent STAMPED child gets a live control seeded empty.
    const stamped = rowForKey(root, "providers[1].contextLength");
    expect(stamped.querySelector(".settings-edit-input")).toBeTruthy();
    expect((stamped.querySelector(".settings-edit-input") as unknown as { value: string }).value).toBe("");
  });

  it("the two-step Remove rides the callbacks; busy disables it; Escape dismisses first", () => {
    const armed: Array<[string, number, string]> = [];
    const confirmed: Array<[number, string]> = [];
    let cancelled = 0;
    const root = renderPanel(PIN_PROVIDERS, {
      onProviderRemoveArm: (cardKey, index, name) => armed.push([cardKey, index, name]),
      onProviderRemoveConfirm: (index, name) => confirmed.push([index, name]),
      onProviderRemoveCancel: () => cancelled++,
    });
    const card0 = (Array.from(root.querySelectorAll(".settings-provider-card")) as unknown as HTMLElement[])[0]!;
    buttonLabeled(card0, "Remove")!.click();
    expect(armed).toEqual([["providers[0]", 0, "p1"]]);
    // Armed: the confirm pair replaces the button; Confirm/Cancel ride.
    const armedRoot = renderPanel(PIN_PROVIDERS, {
      confirmRemoveKey: "providers[0]",
      onProviderRemoveConfirm: (index, name) => confirmed.push([index, name]),
      onProviderRemoveCancel: () => cancelled++,
    });
    const armedCard = (Array.from(armedRoot.querySelectorAll(".settings-provider-card")) as unknown as HTMLElement[])[0]!;
    buttonLabeled(armedCard, 'Confirm remove "p1"')!.click();
    expect(confirmed).toEqual([[0, "p1"]]);
    buttonLabeled(armedCard, "Cancel")!.click();
    expect(cancelled).toBe(1);
    // The dialog's Escape retreats the armed Remove BEFORE anything else.
    const ladder = renderPanel(PIN_PROVIDERS, { confirmRemoveKey: "providers[0]", query: "port", onProviderRemoveCancel: () => cancelled++ });
    dispatch(ladder, { type: "keydown", key: "Escape", currentTarget: ladder });
    expect(cancelled).toBe(2);
    // Busy (a list op in flight) disables the Remove buttons.
    const busyRoot = renderPanel(PIN_PROVIDERS, { listBusy: true });
    for (const card of Array.from(busyRoot.querySelectorAll(".settings-provider-card")) as unknown as HTMLElement[]) {
      expect(buttonLabeled(card, "Remove")!.hasAttribute("disabled")).toBe(true);
    }
  });

  it("a fallback-shape section hides Add and says why in one honest line", () => {
    const root = renderPanel(PIN_PROVIDERS_FALLBACK);
    const cards = Array.from(root.querySelectorAll(".settings-provider-card")) as unknown as HTMLElement[];
    expect(cards.map((c) => c.getAttribute("data-name"))).toEqual(["slow", "quick"]);
    expect(
      (Array.from(root.querySelectorAll(".settings-btn")) as unknown as HTMLElement[]).find((b) => b.textContent === "+ Add provider"),
    ).toBeUndefined();
    const none = root.querySelector(".settings-provider-add-none") as unknown as HTMLElement;
    expect(none.textContent).toContain("parseable providers array");
    expect(none.textContent).toContain("edit in file: /home/u/.config/hotdog/defaults.json");
  });

  it("the providers add field commits the typed name; click-away inside the affordance does not cancel", () => {
    const committed: string[] = [];
    let cancelled = 0;
    const root = renderPanel(PIN_PROVIDERS, {
      addingList: "providers",
      onListAddCommit: (key, raw) => committed.push(`${key}:${raw}`),
      onListAddCancel: () => cancelled++,
      onProviderRemoveCancel: () => cancelled++,
    });
    const input = root.querySelector(".settings-provider-add-input") as unknown as HTMLElement & { value: string };
    input.value = "p3";
    buttonLabeled(root, "Add")!.click();
    expect(committed).toEqual(["providers:p3"]);
    // A mousedown inside the add affordance (settings-provider-affordance) does
    // NOT cancel it; one outside does.
    dispatch(root, { type: "mousedown", target: input });
    expect(cancelled).toBe(0);
    dispatch(root, { type: "mousedown", target: root.querySelector(".settings-search") });
    expect(cancelled).toBe(1);
  });
});

// ── List-block rendering ────────────────────────────────────────────────────

describe("pins: list-block rendering", () => {
  const listBlock = (root: HTMLElement, key: string): HTMLElement =>
    (Array.from(root.querySelectorAll(".settings-list-block")) as unknown as HTMLElement[]).find(
      (b) => b.getAttribute("data-key") === key,
    )!;
  const blockRows = (block: HTMLElement): HTMLElement[] =>
    Array.from(block.querySelectorAll(".settings-row")) as unknown as HTMLElement[];

  it("splitListBlocks: DIRECT children claim their chrome; nothing is dropped; order kept", () => {
    const rowsIn: ConfigKeyEntryWire[] = [
      { key: "workspace.deny", arrayChrome: true, file: ["a"] },
      { key: "workspace.deny[0]", file: "a" },
      { key: "plain" },
      { key: "workspace.deny[1]", file: "b" },
      { key: "workspace.tags", arrayChrome: true, file: [] },
      { key: "providers[0].models", arrayChrome: true, file: ["m"] },
      { key: "providers[0].models[0]", file: "m" }, // nested index claims the INNER chrome
      { key: "workspace.deny[0].x" }, // not a direct child: stays flat
    ];
    const parts = splitListBlocks(rowsIn);
    expect(parts.map((p) => (p.kind === "list" ? p.chrome.key : p.row.key))).toEqual([
      "workspace.deny",
      "plain",
      "workspace.tags",
      "providers[0].models",
      "workspace.deny[0].x",
    ]);
    expect(parts[0]).toEqual({ kind: "list", chrome: rowsIn[0]!, elements: [rowsIn[1]!, rowsIn[3]!] });
    expect(parts[2]).toEqual({ kind: "list", chrome: rowsIn[4]!, elements: [] }); // empty chrome: header + add only
    expect(parts[3]).toEqual({ kind: "list", chrome: rowsIn[5]!, elements: [rowsIn[6]!] });
    // Nothing dropped: every row lands in exactly one part.
    const covered = parts.flatMap((p) => (p.kind === "list" ? [p.chrome, ...p.elements] : [p.row]));
    expect(covered.length).toBe(rowsIn.length);
  });

  it("isChromeElementRow addresses direct children of a chrome'd array in context", () => {
    const context: ConfigKeyEntryWire[] = [
      { key: "workspace.deny", arrayChrome: true },
      { key: "providers[0].models", arrayChrome: true },
    ];
    expect(isChromeElementRow("workspace.deny[0]", context)).toBe(true);
    expect(isChromeElementRow("providers[0].models[0]", context)).toBe(true);
    expect(isChromeElementRow("workspace.deny[0]", [])).toBe(false); // no chrome in context
    expect(isChromeElementRow("webui.port", context)).toBe(false);
  });

  it("the chrome header renders label + count + badges and NEVER the value dump", () => {
    const root = renderPanel(PIN_SNAP);
    const block = listBlock(root, "workspace.deny");
    const header = block.querySelector(".settings-list-header")!;
    expect(header.querySelector(".settings-row-label")!.textContent).toBe("Deny");
    expect(header.querySelector(".settings-list-count")!.textContent).toBe("2 elements");
    expect(header.querySelector(".settings-value")).toBeNull();
    expect(root.textContent).not.toContain("dist, build");
    expect(blockRows(block).map((r) => r.getAttribute("data-key"))).toEqual(["workspace.deny[0]", "workspace.deny[1]"]);
    // Exactly ONE + on the block; the chrome itself is never a flat row.
    expect(Array.from(block.querySelectorAll(".settings-list-add-btn"))).toHaveLength(1);
    expect(rows(root).some((r) => r.getAttribute("data-key") === "workspace.deny")).toBe(false);
  });

  it("element rows carry the one-click x and the + opens the typed field per stamp", () => {
    const removed: string[] = [];
    const added: string[] = [];
    const root = renderPanel(PIN_SNAP, { onListRemove: (k) => removed.push(k), onListAddStart: (k) => added.push(k) });
    buttonByAria(rowForKey(root, "workspace.deny[0]"), "Remove workspace.deny[0]")!.click();
    expect(removed).toEqual(["workspace.deny[0]"]);
    buttonLabeled(listBlock(root, "workspace.deny"), "+ add")!.click();
    expect(added).toEqual(["workspace.deny"]);
    // The typed field follows the element stamp: text / number / enum / bool.
    const typed = (key: string): string => {
      const r = renderPanel(PIN_SNAP, { addingList: key });
      const field = listBlock(r, key).querySelector(".settings-list-add-input") as unknown as HTMLElement;
      return field.tagName === "SELECT" ? "select" : (field.getAttribute("type") ?? "");
    };
    expect(typed("workspace.deny")).toBe("text");
    const modesRoot = renderPanel(PIN_SNAP, { addingList: "workspace.modes" });
    const modesSel = listBlock(modesRoot, "workspace.modes").querySelector("select.settings-list-add-input") as unknown as HTMLElement;
    expect(Array.from(modesSel.querySelectorAll("option")).map((o) => o.textContent)).toEqual(["fast", "balanced", "thorough"]);
    const flagsRoot = renderPanel(PIN_SNAP, { addingList: "workspace.flags" });
    const flagsSel = listBlock(flagsRoot, "workspace.flags").querySelector("select.settings-list-add-input") as unknown as HTMLElement;
    expect(Array.from(flagsSel.querySelectorAll("option")).map((o) => o.textContent)).toEqual(["true", "false"]);
  });

  it("busy disables every x and +; a refusal renders VERBATIM under the owner only", () => {
    const busyRoot = renderPanel(PIN_SNAP, { listBusy: true });
    for (const x of Array.from(busyRoot.querySelectorAll(".settings-list-remove")) as unknown as HTMLElement[]) {
      expect(x.hasAttribute("disabled")).toBe(true);
    }
    for (const a of Array.from(busyRoot.querySelectorAll(".settings-list-add-btn")) as unknown as HTMLElement[]) {
      expect(a.hasAttribute("disabled")).toBe(true);
    }
    const message = '"workspace.deny" holds string elements -- appending a number would mix types';
    const root = renderPanel(PIN_SNAP, { listError: { key: "workspace.deny", message } });
    expect(listBlock(root, "workspace.deny").querySelector(".settings-list-error")!.textContent).toBe(message);
    expect(listBlock(root, "workspace.tags").querySelector(".settings-list-error")).toBeNull();
  });
});
