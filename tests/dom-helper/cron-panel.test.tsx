/// <reference lib="dom" />
// CONTROLLER PINS for the cron panel: the open/refresh/close lifecycle over
// the wire double, the stale-reply drop, and the rendered row + add/delete
// controls. Same boundary rule as the settings pins: imports come from
// cron/cron.ts and cron/cron-panel.tsx, the wire double rides setChat, and no
// mock.module is used.

import { describe, it, expect, afterEach } from "bun:test";
import { setChat } from "@extensions/webui/ui/session.ts";
import {
  cronAtom,
  initialCronPanelState,
  openCron,
  refreshCron,
  closeCron,
  setCronAdding,
  addCronTask,
  deleteCronTask,
  onCronListed,
  CRON_DEFAULT_PROFILE_LABEL,
} from "@extensions/webui/ui/cron/cron.ts";
import { CronPanel } from "@extensions/webui/ui/cron/cron-panel.tsx";
import type { ChatController } from "@extensions/webui/ui/chat/chat.ts";
import type { CronOpWire, CronTaskWire } from "@extensions/websocket/protocol.ts";
import { mount, type DomNode } from "@utils/jsx";

const noop = (): void => {};

function keyDown(root: HTMLElement, key: string): void {
  root.dispatchEvent({
    type: "keydown",
    key,
    preventDefault: noop,
    stopPropagation: noop,
  } as unknown as Event);
}

const TASK: CronTaskWire = {
  id: "nightly",
  expr: "0 9 * * *",
  prompt: "summarize the repo",
  recurring: true,
  nextFire: "2026-03-02 09:00",
  lastDispatch: "never",
};

const wire: { ops: CronOpWire[] } = { ops: [] };

function fakeChat(): void {
  wire.ops = [];
  setChat({ cronOps: (op: CronOpWire) => wire.ops.push(op) } as unknown as ChatController);
}

let current: { unmount: () => void } | null = null;

function render(opts: {
  tasks?: CronTaskWire[] | null;
  profiles?: string[];
  pending?: boolean;
  error?: string | null;
  adding?: boolean;
  onDelete?: (name: string) => void;
  onAdd?: (name: string, expr: string, prompt: string, profile: string | undefined, recurring: boolean) => void;
  onAdding?: (open: boolean) => void;
  onClose?: () => void;
} = {}): HTMLElement {
  const host = document.createElement("div");
  current = mount(
    <CronPanel
      tasks={opts.tasks ?? null}
      profiles={opts.profiles ?? []}
      pending={opts.pending ?? false}
      error={opts.error ?? null}
      adding={opts.adding ?? false}
      rootRef={() => {}}
      onClose={opts.onClose ?? noop}
      onRefresh={noop}
      onAdding={opts.onAdding ?? noop}
      onDelete={opts.onDelete ?? noop}
      onAdd={opts.onAdd ?? noop}
    />,
    host as unknown as DomNode,
  );
  return host.querySelector(".cron-view") as unknown as HTMLElement;
}

afterEach(() => {
  current?.unmount();
  current = null;
  setChat(null);
  cronAtom({ ...initialCronPanelState, open: false });
});

describe("cron panel controller", () => {
  it("open asks for the list with a fresh id; close resets and refresh re-asks", () => {
    fakeChat();
    openCron();
    expect(cronAtom().open).toBe(true);
    expect(cronAtom().pending).toBe(true);
    expect(wire.ops).toEqual([{ requestId: 1, op: "list" }]);

    onCronListed(1, { type: "cronListed", requestId: 1, tasks: [TASK] });
    expect(cronAtom().tasks).toEqual([TASK]);
    expect(cronAtom().pending).toBe(false);

    refreshCron();
    expect(wire.ops[1]).toEqual({ requestId: 2, op: "list" });

    closeCron();
    expect(cronAtom().open).toBe(false);
    expect(cronAtom().tasks).toBeNull();
  });

  it("a stale reply drops; a live one replaces the list and carries the refusal", () => {
    fakeChat();
    openCron();
    onCronListed(99, { type: "cronListed", requestId: 99, tasks: [TASK] });
    expect(cronAtom().tasks).toBeNull();

    onCronListed(1, { type: "cronListed", requestId: 1, tasks: [], error: "No task named 'x'." });
    expect(cronAtom().tasks).toEqual([]);
    expect(cronAtom().error).toBe("No task named 'x'.");
  });

  it("delete and add ride the wire; the add form survives until the success reply", () => {
    fakeChat();
    openCron();
    setCronAdding(true);
    expect(cronAtom().adding).toBe(true);
    deleteCronTask("nightly");
    expect(wire.ops[1]).toEqual({ requestId: 2, op: "delete", name: "nightly" });

    addCronTask("n", "0 9 * * *", "p", undefined, true);
    expect(wire.ops[2]).toEqual({ requestId: 3, op: "add", name: "n", expr: "0 9 * * *", prompt: "p", recurring: true });
    // The round trip is in flight: the form stays open so a refusal cannot
    // discard the typed text.
    expect(cronAtom().adding).toBe(true);

    // A refusal keeps the form open.
    onCronListed(3, { type: "cronListed", requestId: 3, tasks: [], error: "Name, expression and prompt are all required." });
    expect(cronAtom().adding).toBe(true);
    expect(cronAtom().error).toBe("Name, expression and prompt are all required.");

    // The success reply (same live op id) collapses it.
    onCronListed(3, { type: "cronListed", requestId: 3, tasks: [TASK] });
    expect(cronAtom().adding).toBe(false);
  });

  it("close bumps the request id: a pre-close reply cannot match a reopen", () => {
    fakeChat();
    openCron(); // reqId 1, reply in flight
    closeCron(); // reqId 2: the in-flight id is dead
    openCron(); // reqId 3
    // The first open's late reply still carries id 1: it must not land on
    // the reopened panel (a reset-to-zero reqId would have matched it).
    onCronListed(1, { type: "cronListed", requestId: 1, tasks: [TASK] });
    expect(cronAtom().tasks).toBeNull();
    onCronListed(3, { type: "cronListed", requestId: 3, tasks: [TASK] });
    expect(cronAtom().tasks).toEqual([TASK]);
  });

  it("a list reply landing mid-add keeps the add form open", () => {
    fakeChat();
    openCron();
    setCronAdding(true);
    refreshCron(); // a list op supersedes: only an ADD success may collapse
    onCronListed(2, { type: "cronListed", requestId: 2, tasks: [] });
    expect(cronAtom().adding).toBe(true);
    expect(cronAtom().pending).toBe(false);
  });
});

describe("cron panel view", () => {
  it("renders one row per task with the attested fields and a delete control", () => {
    const root = render({ tasks: [TASK] });
    const row = root.querySelector(".cron-row") as unknown as HTMLElement;
    expect(row.getAttribute("data-name")).toBe("nightly");
    const text = row.textContent ?? "";
    expect(text).toContain("nightly");
    expect(text).toContain("0 9 * * *");
    expect(text).toContain("recurring");
    expect(text).toContain("profile cron default");
    expect(text).toContain("last-run never");
    expect(text).toContain("last never");
    expect(text).toContain("next 2026-03-02 09:00");
    // The scheduled prompt is visible: a human can verify what will fire.
    expect(text).toContain("summarize the repo");
    expect(root.querySelectorAll(".cron-row")).toHaveLength(1);
  });

  it("says so when the store is empty, and stays pending before the first reply", () => {
    expect(render({ tasks: [] }).textContent).toContain("No scheduled tasks.");
    expect(render({ tasks: null }).textContent).toContain("Reading scheduled tasks...");
  });

  it("renders the server's refusal verbatim and nothing of its own", () => {
    const root = render({ tasks: [], error: "No task named 'ghost'." });
    expect((root.querySelector(".cron-error") as unknown as HTMLElement).textContent).toBe("No task named 'ghost'.");
  });

  it("the add form submits name, expr and prompt, and refuses an incomplete one", () => {
    const seen: Array<[string, string, string, string | undefined, boolean]> = [];
    const root = render({ adding: true, onAdd: (...a) => seen.push(a) });
    const form = root.querySelector(".cron-add") as unknown as HTMLFormElement;
    // Addressed by name, not declaration order: the once-checkbox is a third
    // <input> inside this form now.
    const name = form.querySelector('[name="name"]') as unknown as { value: string };
    const expr = form.querySelector('[name="expr"]') as unknown as { value: string };
    const ta = form.querySelector("textarea") as unknown as { value: string; rows: number };
    // The prompt is a textarea on its own line: readable and editable before
    // it becomes a durable side effect.
    expect(ta).toBeTruthy();
    form.dispatchEvent(new Event("submit"));
    expect(seen).toEqual([]);

    name.value = "n";
    expr.value = "0 9 * * *";
    ta.value = "p";
    form.dispatchEvent(new Event("submit"));
    expect(seen).toEqual([["n", "0 9 * * *", "p", undefined, true]]);
  });

  it("the add form's profile combobox leads with the cron default and submits the pick", () => {
    const seen: Array<[string, string, string, string | undefined, boolean]> = [];
    const root = render({ adding: true, profiles: ["fixer", "explorer"], onAdd: (...a) => seen.push(a) });
    const form = root.querySelector(".cron-add") as unknown as HTMLFormElement;
    const trigger = form.querySelector("#cron-profile-select") as unknown as HTMLElement;
    // Placeholder first: an unpicked form reads as the cron default.
    expect(trigger.textContent).toBe(CRON_DEFAULT_PROFILE_LABEL);
    const name = form.querySelector('[name="name"]') as unknown as { value: string };
    const expr = form.querySelector('[name="expr"]') as unknown as { value: string };
    const ta = form.querySelector("textarea") as unknown as { value: string };
    name.value = "n";
    expr.value = "0 9 * * *";
    ta.value = "p";
    form.dispatchEvent(new Event("submit"));
    expect(seen).toEqual([["n", "0 9 * * *", "p", undefined, true]]);
    // The pick rides the panel atom (the trigger is a button, not a field).
    cronAtom({ ...cronAtom(), profile: "fixer" });
    form.dispatchEvent(new Event("submit"));
    expect(seen[1]).toEqual(["n", "0 9 * * *", "p", "fixer", true]);
  });

  it("the fires-once checkbox rides the atom and submits recurring false/true", () => {
    const seen: Array<[string, string, string, string | undefined, boolean]> = [];
    const root = render({ adding: true, onAdd: (...a) => seen.push(a) });
    const form = root.querySelector(".cron-add") as unknown as HTMLFormElement;
    // Addressed by name, not declaration order: the once-checkbox is a third
    // <input> inside this form now.
    const name = form.querySelector('[name="name"]') as unknown as { value: string };
    const expr = form.querySelector('[name="expr"]') as unknown as { value: string };
    const ta = form.querySelector("textarea") as unknown as { value: string };
    name.value = "n";
    expr.value = "0 9 * * *";
    ta.value = "p";
    // Checkbox off: the op carries recurring true.
    form.dispatchEvent(new Event("submit"));
    expect(seen).toEqual([["n", "0 9 * * *", "p", undefined, true]]);
    // The checkbox itself toggles the atom (a change event off the input).
    const box = form.querySelector(".cron-once-box") as unknown as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    expect(cronAtom().once).toBe(true);
    // Checkbox on: the op carries recurring false.
    form.dispatchEvent(new Event("submit"));
    expect(seen[1]).toEqual(["n", "0 9 * * *", "p", undefined, false]);
    // A fresh form resets the pick: no stale one-shot rides into the next add.
    setCronAdding(false);
    setCronAdding(true);
    expect(cronAtom().once).toBe(false);
  });

  it("Escape closes the staged add form before the dialog", () => {
    const adding: boolean[] = [];
    let closes = 0;
    const root = render({
      adding: true,
      onAdding: (open) => adding.push(open),
      onClose: () => closes++,
    });
    keyDown(root, "Escape");
    expect(adding).toEqual([false]);
    expect(closes).toBe(0);
  });

  it("Escape closes the dialog when no add form is staged, and ignores other keys", () => {
    const adding: boolean[] = [];
    let closes = 0;
    const root = render({
      adding: false,
      onAdding: (open) => adding.push(open),
      onClose: () => closes++,
    });
    keyDown(root, "a");
    expect(adding).toEqual([]);
    expect(closes).toBe(0);
    keyDown(root, "Escape");
    expect(adding).toEqual([]);
    expect(closes).toBe(1);
  });

  it("renders a failed last-run stamp with its server error", () => {
    const root = render({
      tasks: [{
        ...TASK,
        lastRun: { at: "Dec 20 14:00", atMs: 1766224800000, ok: false, error: "worker exited" },
      }],
    });
    expect(root.querySelector(".cron-lastrun")!.textContent).toBe(
      "last-run FAIL Dec 20 14:00 worker exited",
    );
  });

  it("the last-run stamp renders the wire value verbatim (no client re-derivation)", () => {
    const root = render({ tasks: [{ ...TASK, lastRun: { at: "Dec 20 14:00", atMs: 1766224800000, ok: true } }] });
    expect(root.querySelector(".cron-lastrun")!.textContent).toBe("last-run ok Dec 20 14:00");
  });

  it("a row's delete button calls back with that row's name", () => {
    const deleted: string[] = [];
    const root = render({ tasks: [TASK], onDelete: (n) => deleted.push(n) });
    (root.querySelector(".cron-delete") as unknown as HTMLElement).dispatchEvent(new Event("click"));
    expect(deleted).toEqual(["nightly"]);
  });
});
