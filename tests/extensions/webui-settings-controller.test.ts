// The settings controller's wire doctrine, driven through setChat(fake):
// fresh snapshot ids on every open, the one-save / one-op serialization
// slots (queue + drain), stale-reply drops, local refusals with zero wire
// traffic, and the success re-read. Focus handoffs and the dialog render
// ride the oracle in tests/dom-helper/app-workbench.test.tsx.
import { describe, it, expect, afterEach } from "bun:test";
import { setChat } from "@extensions/webui/ui/session.ts";
import {
  settingsAtom,
  openSettings,
  saveSettingsEditRow,
  onSetConfigKey,
  listAddCommit,
  listElementRemove,
  onEditConfigList,
} from "@extensions/webui/ui/settings/settings.ts";
import type { ChatController } from "@extensions/webui/ui/chat/chat.ts";

const wire: {
  snapshots: number[];
  sets: Array<{ id: number; key: string; payload: unknown }>;
  lists: Array<{ id: number; keyPath: string; op: string; name: unknown }>;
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
    editConfigList: (id: number, keyPath: string, op: string, name: unknown) => {
      wire.lists.push({ id, keyPath, op, name });
    },
  } as unknown as ChatController);
}

afterEach(() => {
  setChat(null);
  // A test may leave a panel open; close it through the pure transition
  // (closeSettings itself reaches for the header button -- DOM-oracle turf).
  settingsAtom({ ...settingsAtom(), open: false, pendingSave: null, queuedSaves: [], pendingList: null, queuedList: [] });
});

describe("openSettings", () => {
  it("issues a fresh snapshot request on every open (live-at-open)", () => {
    fakeChat();
    openSettings();
    const first = wire.snapshots[wire.snapshots.length - 1]!;
    openSettings();
    const second = wire.snapshots[wire.snapshots.length - 1]!;
    expect(second).toBeGreaterThan(first);
    expect(settingsAtom().open).toBe(true);
  });
});

describe("saveSettingsEditRow", () => {
  it("a parse miss stays off the wire and lands the error on the row", () => {
    fakeChat();
    saveSettingsEditRow("core.a", "truthy", { type: "boolean" });
    expect(wire.sets.length).toBe(0);
    expect(settingsAtom().editError?.key).toBe("core.a");
  });
  it("serializes through one in-flight slot; the reply drains the queue", () => {
    fakeChat();
    saveSettingsEditRow("core.a", "true", { type: "boolean" });
    saveSettingsEditRow("core.b", "false", { type: "boolean" });
    expect(wire.sets.length).toBe(1);
    expect(settingsAtom().queuedSaves.length).toBe(1);
    const first = wire.sets[0]!;
    expect(first.payload).toEqual({ value: true });
    onSetConfigKey(first.id, { type: "setConfigKeyResult", requestId: first.id, ok: true, value: true });
    expect(wire.sets.length).toBe(2);
    expect(wire.sets[1]!.key).toBe("core.b");
    expect(settingsAtom().pendingSave?.key).toBe("core.b");
    expect(settingsAtom().queuedSaves.length).toBe(0);
  });
  it("a reply for a superseded id drops whole: nothing settles, nothing drains", () => {
    fakeChat();
    saveSettingsEditRow("core.a", "true", { type: "boolean" });
    saveSettingsEditRow("core.b", "false", { type: "boolean" });
    const before = settingsAtom();
    onSetConfigKey(before.saveReqId + 99, { type: "setConfigKeyResult", ok: true, value: true });
    expect(settingsAtom()).toBe(before);
    expect(wire.sets.length).toBe(1);
  });
});

describe("list ops", () => {
  it("an empty provider name is refused locally, zero wire traffic", () => {
    fakeChat();
    listAddCommit("providers", "   ");
    expect(wire.lists.length).toBe(0);
    expect(settingsAtom().listError?.message).toContain("Provider names can't be empty");
  });
  it("an element remove ships the frame; success re-reads the snapshot", () => {
    fakeChat();
    listElementRemove("core.tags[1]");
    expect(wire.lists.length).toBe(1);
    expect(wire.lists[0]!.keyPath).toBe("core.tags[1]");
    expect(wire.lists[0]!.op).toBe("remove");
    const reqId = wire.lists[0]!.id;
    const snapsBefore = wire.snapshots.length;
    onEditConfigList(reqId, { type: "editConfigListResult", requestId: reqId, ok: true, needsRestart: true });
    expect(wire.snapshots.length).toBe(snapsBefore + 1);
    expect(settingsAtom().needsRestart).toBe(true);
  });
  it("a stale reply settles nothing (op stays pending, no drain) but an ok still re-reads", () => {
    fakeChat();
    listElementRemove("core.tags[1]");
    const before = settingsAtom();
    const snapsBefore = wire.snapshots.length;
    onEditConfigList(before.listReqId + 99, { type: "editConfigListResult", ok: true });
    // applyListOpReply drops the id (in-flight op survives untouched, the
    // queue never drains); the re-read is unconditional on ok -- the file
    // may have moved either way, and a fresh snapshot settles nothing.
    expect(settingsAtom().pendingList).toBe(before.pendingList);
    expect(wire.lists.length).toBe(1);
    expect(wire.snapshots.length).toBe(snapsBefore + 1);
  });
});
