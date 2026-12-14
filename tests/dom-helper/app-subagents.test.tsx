/// <reference lib="dom" />
// The Subagents board and the main-view worker transcript.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { HIDE_THINKING_STORAGE_KEY } from "@extensions/webui/ui/thinking-pref.ts";
import { workbenchStore } from "@extensions/webui/ui/files/workbench.tsx";
import {
  L1,
  SID,
  activeRows,
  app,
  attach,
  clearSent,
  comboOpen,
  composerDisabled,
  el,
  els,
  key,
  logRow,
  prepare,
  restoreGlobals,
  sent,
  sessionRow,
  setComposer,
  sleep,
  store,
  submitComposer,
  tick,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── Subagents sidebar + main-view transcript ────────────────────────────────

describe("subagents sidebar and main-view transcript", () => {
  const task = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    taskId: "task-1",
    description: "do the thing",
    sessionId: SID,
    status: "running",
    createdAt: Date.now() - 5000,
    startedAt: Date.now() - 4000,
    endedAt: null,
    activeMs: 1000,
    inRun: true,
    turnStartedAt: Date.now() - 1000,
    // B4: the worker session a row opens (openTargetFor reads it; without
    // it the row is informational-only).
    agentSessionId: "wsess-1",
    ...over,
  });

  /** A settled row to stand beside the test's own task: an UNATTESTED
   *  session's board of exactly one SETTLED row renders no section at all
   *  (the sidebar's one-row guard -- a lone settled row is a partial truth,
   *  not a deck; these fixture sessions carry no `subagents` stamp), so the
   *  flows that reach a settled badge need a second row to earn theirs. The
   *  older stamp keeps the deck's newest-first order: the test's own row
   *  still leads. */
  const settledPeer = (): Record<string, unknown> =>
    task({
      taskId: "task-peer",
      description: "the peer",
      status: "completed",
      inRun: false,
      endedAt: Date.now(),
      createdAt: Date.now() - 600_000,
    });

  /** Live row press: sends the plain switchSession for the worker's own
   *  session (B4 -- the pane becomes the worker's session view), and the
   *  fake server answers with the standard attach burst (sessionCreated
   *  rides kind/parentSessionId additively, B3). */
  function workerAttach(workerSid = "wsess-1"): void {
    ws.fireMessage({ type: "sessionCreated", sessionId: workerSid, kind: "subagent", parentSessionId: SID });
    // The worker attach answers `working` with the task's inRun (B3 source);
    // tests whose turn is open flip it true on top of this burst.
    ws.fireMessage({ type: "sessionState", sessionId: workerSid, key: "working", value: false });
    ws.fireMessage({ type: "sessionState", sessionId: workerSid, key: "cursor", value: 2 });
  }

  async function openSubagent(): Promise<void> {
    ws.fireMessage({ type: "taskList", tasks: [task()] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    await tick();
  }

  /** Leave an open worker view BEFORE shipping the MANAGER's task snapshot:
   *  the daemon scopes attach-burst snapshots to the ATTACHED session, so a
   *  manager-scoped taskList frame only ever arrives while the manager owns
   *  the pane (a worker attach ships its own scoped one, which never
   *  re-attests the board -- owner ruling 2026-11-18). */
  async function toManagerView(): Promise<void> {
    if (document.querySelector("#close-subagent-view-btn")) {
      el("#close-subagent-view-btn").click();
      await attach();
    }
  }

  it("sidebar rows scope to the attached session; null-parent tasks never show", async () => {
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task(), task({ taskId: "task-2", sessionId: "other-session" }), task({ taskId: "task-3", sessionId: null })],
    });
    await tick();
    // The section nests under the manager card; task-2 has no card in this
    // fixture's sidebar and the null-parent task belongs to none at all.
    expect(els(".subagents-section")).toHaveLength(1);
    const rows = els(".subagent-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.getAttribute("data-task-id")).toBe("task-1");
    // The deck top line is the SHORT NAME (the bare id when it has no ":"
    // suffix -- the description fallback left the label); the description
    // rides the meta line, never the label.
    expect(rows[0]!.querySelector(".subagent-row-label")!.textContent).toBe("task-1");
    expect(rows[0]!.querySelector(".subagent-row-meta")!.textContent).toBe("do the thing");
    // Disclosure grammar: the header names the section, the chevron is open.
    expect(el(".subagents-header").textContent).toContain("Subagents");
    expect(el(`#subagents-toggle-${SID}`).getAttribute("aria-expanded")).toBe("true");
  });

  it("the collapse chevron folds the list and persists the choice", async () => {
    el(`#subagents-toggle-${SID}`).click();
    await tick();
    expect(el(".subagents-section").getAttribute("class")).toContain("collapsed");
    expect(el(`#subagents-toggle-${SID}`).getAttribute("aria-expanded")).toBe("false");
    expect(store.get("hotdog.subagentsCollapsed")).toBe(JSON.stringify([SID]));
    el(`#subagents-toggle-${SID}`).click();
    await tick();
    expect(el(".subagents-section").getAttribute("class")).not.toContain("collapsed");
    expect(store.get("hotdog.subagentsCollapsed")).toBe("[]");
  });

  it("cards fold independently; the store carries only the collapsed sids", async () => {
    ws.fireMessage({ type: "sessions", sessions: [sessionRow, { ...sessionRow, id: "s-mgr-2" }] });
    ws.fireMessage({ type: "taskList", tasks: [task(), task({ taskId: "task-2", sessionId: "s-mgr-2" })] });
    await tick();
    expect(els(".subagents-section")).toHaveLength(2);
    el(`#subagents-toggle-${SID}`).click();
    await tick();
    // Card A folds; card B never moves with it.
    expect(el(`#subagent-list-${SID}`).parentElement!.getAttribute("class")).toContain("collapsed");
    expect(el("#subagent-list-s-mgr-2").parentElement!.getAttribute("class")).not.toContain("collapsed");
    expect(el(`#subagents-toggle-${SID}`).getAttribute("aria-expanded")).toBe("false");
    expect(el("#subagents-toggle-s-mgr-2").getAttribute("aria-expanded")).toBe("true");
    expect(store.get("hotdog.subagentsCollapsed")).toBe(JSON.stringify([SID]));
    // B folds too; releasing A leaves only B behind.
    el("#subagents-toggle-s-mgr-2").click();
    await tick();
    expect(store.get("hotdog.subagentsCollapsed")).toBe(JSON.stringify([SID, "s-mgr-2"]));
    el(`#subagents-toggle-${SID}`).click();
    await tick();
    expect(el(`#subagents-toggle-${SID}`).getAttribute("aria-expanded")).toBe("true");
    expect(el("#subagents-toggle-s-mgr-2").getAttribute("aria-expanded")).toBe("false");
    expect(store.get("hotdog.subagentsCollapsed")).toBe('["s-mgr-2"]');
    // Card B's card going away prunes its stored mark; the sidebar returns
    // to the one-card fixture the sections below expect.
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
    expect(store.get("hotdog.subagentsCollapsed")).toBe("[]");
    ws.fireMessage({ type: "taskList", tasks: [task()] });
    await tick();
  });

  it("clicking a row opens the transcript in the main view (history seeded)", async () => {
    await openSubagent();
    // B4: a live row opens the worker session through the STANDARD attach
    // -- the transcript seeds from the session's own replay, no relay frames.
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-1");
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "delegate prompt" });
    ws.fireMessage({ type: "assistantMessage", sessionId: "wsess-1", content: "thinking out loud" });
    ws.fireMessage({
      type: "toolCall", sessionId: "wsess-1", name: "bash", args: "{\"cmd\":\"ls\"}", toolCallId: "t1",
    });
    ws.fireMessage({ type: "toolResult", sessionId: "wsess-1", name: "bash", output: "file.txt", toolCallId: "t1" });
    await tick();
    expect(el("#message-list").textContent).toContain("thinking out loud");
    expect(el("#message-list").textContent).toContain("bash");
    // Header affordance (the log-view label idiom): what is on screen + exit.
    expect(el("#subagent-view-label").textContent).toContain("do the thing");
    // B4: the label's title is the WORKER session id (the key its durable
    // log rides), not the task id.
    expect(el("#current-subagent-label").getAttribute("title")).toBe("wsess-1");
    // Doctrine (owner ruling 2026-11-13): viewing a subagent works like any
    // other live view -- the composer stays enabled (it steers the task).
    // The ONLY thing that locks in this mode is the profile/model switching.
    expect(el("#chat-input").hasAttribute("disabled")).toBe(false);
    expect((el("#input-area").getAttribute("class") ?? "")).not.toContain("read-only");
    // B4 (N2): profile/model switching is refused for a worker row, so the
    // affordances are ABSENT here -- hidden, never disabled-and-tempting.
    // Attachments ride the same fence (taskFollowup is text-only on the wire).
    expect(document.querySelector("#profile-select")).toBeNull();
    expect(document.querySelector("#model-select")).toBeNull();
    expect(document.querySelector("#attach-btn")).toBeNull();
    // The viewed row carries the active mark (its worker session IS the pane).
    expect(els(".subagent-row")[0]!.getAttribute("class")).toContain("active");
  });

  it("live worker output streams into the MAIN transcript; manager events stay out", async () => {
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "chunk one" });
    await tick();
    expect(el("#message-list").textContent).toContain("chunk one");

    // The manager keeps streaming underneath the viewed transcript: the pane
    // is the worker's session view now, so manager-session events are
    // dropped (and never dirty the manager's attach cursor).
    ws.fireMessage({ type: "assistantMessage", sessionId: SID, content: "MANAGER LEAK" });
    await tick();
    expect(el("#message-list").textContent).not.toContain("MANAGER LEAK");

    // Another delta rides the same streaming row.
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: " chunk two" });
    await tick();
    expect(el("#message-list").textContent).toContain("chunk one chunk two");

    // The attested assistant message commits the row: no streaming class left.
    ws.fireMessage({ type: "assistantMessage", sessionId: "wsess-1", content: "chunk one chunk two" });
    await tick();
    expect(el("#message-list").querySelectorAll(".message.assistant.streaming")).toHaveLength(0);

    // The turn boundary in the ticker (inRun false) is chrome only: it never
    // repaints the transcript a second time.
    ws.fireMessage({ type: "taskUpdate", task: task({ inRun: false }) });
    await tick();
    expect(el("#message-list").textContent).toContain("chunk one chunk two");
  });

  it("clicking the manager row switches back to the live transcript", async () => {
    clearSent();
    els(".session-item")[0]!.click(); // the ATTACHED manager: the browse view ends
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe(SID);
    await attach(); // the server answers with the re-attach burst
    expect(document.querySelector("#subagent-view-label")).toBeNull();
    expect(el("#chat-input").hasAttribute("disabled")).toBe(false);
    // Live manager output flows again.
    ws.fireMessage({ type: "assistantMessage", sessionId: SID, content: "back live" });
    await tick();
    expect(el("#message-list").textContent).toContain("back live");
  });

  it("the header close button re-switches too (onCloseLogView idiom)", async () => {
    await openSubagent();
    clearSent();
    el("#close-subagent-view-btn").click();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe(SID);
    await attach();
    expect(document.querySelector("#subagent-view-label")).toBeNull();
  });

  it("the header shows the VIEWED subagent's identity; returning to the manager reverts", async () => {
    await openSubagent();
    // The badge is the pane's subject id: while the task transcript is on
    // screen the identity speaks for the task, not for the hidden manager.
    expect(el("#session-label").textContent).toContain("Subagent:");
    // B4: the badge is the worker's OWN session id (its durable-log key).
    expect(el("#current-session-id").textContent).toBe("wsess-1".slice(0, 8));
    expect(el("#current-session-id").getAttribute("title")).toBe("Copy full session id");
    // Not dimmed: the badge is what the pane is showing (log view keeps the
    // dim, where the badge is NOT the record on screen).
    expect(el("#session-label").getAttribute("style")).toBeNull();
    const copied: string[] = [];
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
      configurable: true,
    });
    try {
      clearSent();
      el("#current-session-id").click();
      await tick();
      // The copy button copies the FULL worker session id (badge idiom kept).
      expect(copied).toEqual(["wsess-1"]);
      expect(ws.sent).toHaveLength(0); // copy stays inert on the wire
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
    // Re-switching back to the manager reverts the whole identity block.
    el("#close-subagent-view-btn").click();
    await attach();
    expect(el("#session-label").textContent).toContain("Session:");
    expect(el("#current-session-id").textContent).toBe(SID.slice(0, 8));
    expect(el("#current-session-id").getAttribute("title")).toBe("Copy full session id");
    // The profile/model dropdowns unlock with the mode.
    expect(el("#profile-select").hasAttribute("disabled")).toBe(false);
    expect(el("#model-select").hasAttribute("disabled")).toBe(false);
  });

  it("the selects vanish entering the worker view (a popup open when the mode lands goes with them)", async () => {
    // B4 (N2): the switchers are refused for a worker row, so they are
    // absent in the view -- a popup open when the mode lands unmounts with
    // its trigger, and the wire stays clean throughout.
    clearSent();
    el("#profile-select").click();
    await tick();
    expect(comboOpen()).not.toBeNull();
    await openSubagent(); // the row click enters the worker view
    expect(comboOpen()).toBeNull();
    expect(document.querySelector("#profile-select")).toBeNull();
    expect(document.querySelector("#model-select")).toBeNull();
    // Keyboard lands nowhere: nothing to expand, nothing to send.
    key(document.body, "ArrowDown");
    await tick();
    expect(comboOpen()).toBeNull();
    expect(sent("switchProfile")).toHaveLength(0);
    // Back to the canonical unlocked, attached shape for the sections behind.
    el("#close-subagent-view-btn").click();
    await attach();
    expect(el("#profile-select").hasAttribute("disabled")).toBe(false);
    expect(el("#model-select").hasAttribute("disabled")).toBe(false);
  });

  // ── Subagent settings readouts ───────────────────────────────────────────
  // The switchers' seats carry read-only readouts in a worker view: the
  // values ride the worker's OWN attach payload (session-created.ts reads the
  // task agent, so they are never the parent's), and nothing there is a
  // control.

  /** The live worker attach as the daemon builds it: profile/model/effort
   *  are the task agent's, additive to the kind/parent pair. */
  function workerAttachWithSettings(over: Record<string, unknown> = {}): void {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: "wsess-1",
      kind: "subagent",
      parentSessionId: SID,
      profile: "coder",
      currentModel: "w-model",
      effectiveReasoningEffort: "high",
      ...over,
    });
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "cursor", value: 2 });
  }

  /** The row-press path, landing on an attach that attests the trio. */
  async function openSubagentWithSettings(over: Record<string, unknown> = {}): Promise<void> {
    ws.fireMessage({ type: "taskList", tasks: [task()] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttachWithSettings(over);
    await tick();
  }

  const readout = (id: string): string => el(`#${id} .subagent-readout-value`).textContent!;
  const backToManager = async (): Promise<void> => {
    el("#close-subagent-view-btn").click();
    await attach();
  };

  it("the worker view names the subagent's own profile, model and effort", async () => {
    await openSubagentWithSettings();
    expect(el("#profile-readout .subagent-readout-name").textContent).toBe("Profile");
    expect(el("#model-readout .subagent-readout-name").textContent).toBe("Model");
    expect(el("#reasoning-readout .subagent-readout-name").textContent).toBe("Reasoning");
    // The WORKER's trio, not this fixture's manager (profile "manager",
    // model "m1"): the attach overwrote all three.
    expect(readout("profile-readout")).toBe("coder");
    expect(readout("model-readout")).toBe("w-model");
    expect(readout("reasoning-readout")).toBe("high");
    // A live effort push repaints the readout through the seam the pill used.
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "effectiveReasoningEffort", value: "low" });
    await tick();
    expect(readout("reasoning-readout")).toBe("low");
    await backToManager();
    // The readouts are the worker view's: the attached manager shows the
    // switchers and no readout at all (replacement, not a layer).
    expect(document.querySelector("#profile-readout")).toBeNull();
    expect(document.querySelector("#model-readout")).toBeNull();
    expect(document.querySelector("#reasoning-readout")).toBeNull();
    expect(el("#profile-select").textContent).toBe("manager");
  });

  it("an unattested setting reads unset, never a guessed default", async () => {
    // "?" is the daemon's "no model attested" sentinel; a dropped effort field
    // is the wire's unset. Both render as unset -- the manager's own m1 must
    // not stand in for a model this session never attested.
    await openSubagentWithSettings({ currentModel: "?", effectiveReasoningEffort: null });
    expect(readout("model-readout")).toBe("unset");
    expect(readout("reasoning-readout")).toBe("unset");
    expect(el("#model-readout .subagent-readout-value").getAttribute("class")).toContain("unset");
    expect(el("#reasoning-readout .subagent-readout-value").getAttribute("class")).toContain("unset");
    expect(el("#profile-readout .subagent-readout-value").getAttribute("class")).not.toContain("unset");
    // The profile IS attested on every worker payload (the daemon's own
    // fallback), so it keeps naming itself.
    expect(readout("profile-readout")).toBe("coder");
    await backToManager();
  });

  it("the readouts carry no control: no focusable node, no click on the wire", async () => {
    await openSubagentWithSettings();
    for (const id of ["profile", "model", "reasoning"]) {
      const node = el(`#${id}-readout`);
      expect(node.localName).toBe("span");
      // Every control surface a user could mistake for the switcher: the
      // trigger element, a tab stop, a button role, or an editable region.
      expect(
        node.querySelector("button, input, select, textarea, a, [tabindex], [role=button], [role=combobox], [contenteditable]"),
      ).toBeNull();
      // The switchers themselves stay out of the worker view (R4).
      expect(document.querySelector(`#${id}-select`)).toBeNull();
      expect(document.querySelector(`#${id}-selector`)).toBeNull();
    }
    clearSent();
    el("#profile-readout").click();
    el("#model-readout").click();
    el("#reasoning-readout").click();
    await tick();
    expect(ws.sent).toHaveLength(0);
    await backToManager();
  });

  // ── Cold-route posture (the settled row's real click) ────────────────────
  // The owner's symptom lived on the COLD route: a settled/durable row
  // opens the worker's durable log through viewLog -- no attach ever lands,
  // so sessionCreated never attests the kind. These tests pin the posture
  // that follows: the readouts mount, the switchers unmount, and a subject
  // that is NOT a worker CLEARS the kind (the peek-staleness reset).

  /** The daemon's cold-route answer for a worker-attested log: the birth
   *  pair plus the worker's OWN session-row trio (never the manager's). */
  function settledWorkerLog(over: Record<string, unknown> = {}): void {
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-1",
      entries: [{ source: "prompt", content: "the delegated prompt" }],
      kind: "subagent",
      parentSessionId: SID,
      profile: "coder",
      currentModel: "w-model",
      effectiveReasoningEffort: "high",
      ...over,
    });
  }

  /** Open the search panel and deliver results (the peek suite's idiom). */
  async function searchWith(results: Array<Record<string, unknown>>): Promise<void> {
    el("#search-btn").click();
    await tick();
    const input = el("#search-input");
    (input as unknown as { value: string }).value = "needle";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    clearSent();
    await sleep(300); // the search debounce
    const [req] = sent<{ requestId: number }>("searchLogs");
    ws.fireMessage({ type: "searchResults", requestId: req!.requestId, query: "needle", results });
    await tick();
  }

  const assertSeatsAreReadouts = (): void => {
    for (const id of ["profile", "model", "reasoning"]) {
      // The switchers stay ABSENT (the readouts took their seats)...
      expect(document.querySelector(`#${id}-select`)).toBeNull();
      expect(document.querySelector(`#${id}-selector`)).toBeNull();
      // ...and the seats are non-interactive spans, nothing mistakable for
      // a control (the :2980 idiom, in the cold view).
      const node = el(`#${id}-readout`);
      expect(node.localName).toBe("span");
      expect(
        node.querySelector("button, input, select, textarea, a, [tabindex], [role=button], [role=combobox], [contenteditable]"),
      ).toBeNull();
    }
  };

  it("a settled subagent's log view carries no control surface", async () => {
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ status: "completed", inRun: false, endedAt: Date.now() }), settledPeer()],
    });
    await tick();
    clearSent();
    // Settled tasks render as deck badges since the step-6 rework; the
    // badge press routes through the same openTargetFor (cold path intact).
    els(".subagent-badge")[0]!.click();
    await tick();
    // The cold route: the durable log read, ZERO attach frames.
    expect(sent<{ logId: string }>("viewLog").map((m) => m.logId)).toEqual(["wsess-1"]);
    expect(sent("switchSession")).toHaveLength(0);
    settledWorkerLog();
    await tick();
    assertSeatsAreReadouts();
    // The readouts name the WORKER's attested trio, not this fixture's
    // manager (profile "manager", model "m1").
    expect(readout("profile-readout")).toBe("coder");
    expect(readout("model-readout")).toBe("w-model");
    expect(readout("reasoning-readout")).toBe("high");
    // The header tells the truth about the pane's subject: the "Subagent:"
    // prefix, and the step label of the task row whose worker IS on screen
    // (viewedWorkerTask reads the pane's subject, not the socket's attach --
    // the fallback would name the manager's id here).
    expect(el("#session-label").textContent).toContain("Subagent:");
    expect(el("#current-subagent-label").textContent).toBe("do the thing");
    // A seat click puts ZERO frames on the socket (the :2990 idiom, run in
    // the log view): read-only seats have no handler to fire.
    clearSent();
    el("#profile-readout").click();
    el("#model-readout").click();
    el("#reasoning-readout").click();
    await tick();
    expect(ws.sent).toHaveLength(0);
    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("an unattested trio field on the cold read reads unset, never the manager's", async () => {
    // The session row attests no model/effort for this worker: the frame
    // omits the fields and the seats say "unset" -- the manager's m1 must
    // not stand in for a value this session never attested.
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [task({ status: "completed", inRun: false, endedAt: Date.now() }), settledPeer()] });
    await tick();
    els(".subagent-badge")[0]!.click();
    await tick();
    settledWorkerLog({ currentModel: undefined, effectiveReasoningEffort: undefined });
    await tick();
    assertSeatsAreReadouts();
    expect(readout("model-readout")).toBe("unset");
    expect(readout("reasoning-readout")).toBe("unset");
    expect(el("#model-readout .subagent-readout-value").getAttribute("class")).toContain("unset");
    expect(el("#reasoning-readout .subagent-readout-value").getAttribute("class")).toContain("unset");
    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("a peek at a live worker session carries the same readout posture", async () => {
    await attach();
    await searchWith([
      { logId: "wsess-1", lastActivityAt: 2, matchCount: 1, profile: "coder", live: true, snippets: ["a needle line"] },
    ]);
    el(".search-hit").click();
    await tick();
    // The peek rides the durable-log read; no attach frame.
    expect(sent("switchSession")).toHaveLength(0);
    expect(sent<{ logId: string }>("viewLog")[0]?.logId).toBe("wsess-1");
    settledWorkerLog();
    await tick();
    assertSeatsAreReadouts();
    expect(readout("profile-readout")).toBe("coder");
    expect(readout("model-readout")).toBe("w-model");
    expect(readout("reasoning-readout")).toBe("high");
    // The peek banner names the state; the composer stays locked.
    expect(el("#peek-view-label")).toBeTruthy();
    expect(composerDisabled()).toBe(true);
    clearSent();
    el("#profile-readout").click();
    await tick();
    expect(ws.sent).toHaveLength(0);
    el("#close-peek-view-btn").click();
    await attach();
  });

  it("an anchored deep link into a worker log carries the same posture", async () => {
    await attach();
    clearSent();
    ws.fireMessage({ type: "assistantMessage", sessionId: SID, content: "resume at #/session/wsess-1#2" });
    await tick();
    el(".message.assistant .md-content a").dispatchEvent({ type: "click" } as unknown as Event);
    await tick();
    expect(sent("switchSession")).toHaveLength(0);
    expect(sent("viewLog")).toEqual([
      { type: "viewLog", logId: "wsess-1", atIndex: 2 },
    ]);
    settledWorkerLog();
    await tick();
    assertSeatsAreReadouts();
    expect(readout("profile-readout")).toBe("coder");
    el("#close-log-view-btn").click();
    await attach();
  });

  it("peeking away from a live worker view clears the kind (readouts never name an absent session)", async () => {
    // The staleness twin: a peek opened FROM a live worker view used to
    // keep the kind true while showing someone else's log.
    await openSubagentWithSettings();
    expect(readout("profile-readout")).toBe("coder");
    await searchWith([
      { logId: "s-plain-1", lastActivityAt: 2, matchCount: 1, profile: "manager", live: true, snippets: ["a needle line"] },
    ]);
    el(".search-hit").click();
    await tick();
    // The plain subject's frame attests NO kind: the pane's kind CLEARS.
    ws.fireMessage({ type: "logViewed", logId: "s-plain-1", entries: [{ source: "prompt", content: "plain log" }] });
    await tick();
    expect(document.querySelector("#profile-readout")).toBeNull();
    expect(document.querySelector("#model-readout")).toBeNull();
    expect(document.querySelector("#reasoning-readout")).toBeNull();
    // The switchers come back -- LOCKED: their handlers address the
    // ATTACHED session, never the peeked subject, so a pick is inert.
    expect(el("#profile-select").hasAttribute("disabled")).toBe(true);
    expect(el("#model-select").hasAttribute("disabled")).toBe(true);
    expect(el("#reasoning-select").hasAttribute("disabled")).toBe(true);
    expect(el("#session-label").textContent).toContain("Session:");
    clearSent();
    el("#profile-select").click();
    await tick();
    expect(comboOpen()).toBeNull();
    expect(ws.sent).toHaveLength(0);
    el("#close-peek-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the composer steers the viewed subagent (taskFollowup frame addressed to the task)", async () => {
    await openSubagent();
    // No staged attachments: steering is text-only on the wire, and the
    // fixture's restored attachment must not skew this pin.
    els(".attachment-remove").forEach((b) => b.click());
    clearSent();
    setComposer("use the -la flag");
    await submitComposer();
    // Exactly the existing C2S taskFollowup frame, scoped to the VIEWED task.
    expect(sent<{ type: string; taskId: string; message: string }>("taskFollowup")).toEqual([
      { type: "taskFollowup", taskId: "task-1", message: "use the -la flag" },
    ]);
    // Nothing rides the manager's send frame; the working flip is the
    // manager's own state and steering never forges it.
    expect(sent("send")).toHaveLength(0);
    // B4: no optimistic echo. The steer reaches the worker's log and the
    // drained USER_MESSAGE rides the session's live tail -- that event is
    // the row's sole bearer, so it can never double up.
    expect(el("#message-list").querySelector(".message.user")).toBeNull();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "use the -la flag" });
    await tick();
    expect(el("#message-list").querySelectorAll(".message.user")).toHaveLength(1);
    expect(el("#message-list").textContent).toContain("use the -la flag");
    // A refusal (the requester-only taskControl reply) lands as a notice.
    ws.fireMessage({
      type: "taskControl",
      taskId: "task-1",
      action: "followup",
      ok: false,
      error: "Steering needs a running task with a live turn",
    });
    await tick();
    expect(el("#message-list").textContent).toContain("Steering needs a running task with a live turn");
  });

  it("the steering row survives the pane switch: reopening repaints it (real layout)", async () => {
    // A task id of its own: reopening is a fresh attach, and the transcript
    // is painted from the worker session's OWN replay -- no second render
    // path, no DOM survivor.
    await toManagerView(); // the manager's snapshot ships only in the manager's pane
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: "task-echo", inRun: true })] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    await tick();
    els(".attachment-remove").forEach((b) => b.click());
    setComposer("check the fixtures first");
    await submitComposer();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "check the fixtures first" });
    await tick();
    expect(el("#message-list").querySelectorAll(".message.user")).toHaveLength(1);

    // Leave for the manager (the re-attach clears the pane and replays the
    // manager's transcript)...
    el("#close-subagent-view-btn").click();
    await attach();
    // ...and back: the full attach paints the worker log's rows -- the
    // delegated prompt and the drained steer -- exactly once each.
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "task task-echo" });
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "check the fixtures first" });
    await tick();
    const rows = el("#message-list").querySelectorAll(".message.user");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("task task-echo");
    expect(rows[1]!.textContent).toContain("check the fixtures first");
    expect(els(".subagent-row")[0]!.getAttribute("data-task-id")).toBe("task-echo");
  });

  it("the composer Stop is the VIEWED task's: taskInterrupt for it, never the manager's cancel", async () => {
    // A task with a live turn, viewed, and the ATTACHED manager idle: the
    // pane's Stop affordance belongs to the task on screen (owner ruling
    // 2026-11-13 -- "the send/stop buttons you see are for THAT subagent
    // session, not the parent session").
    await toManagerView();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    ws.fireMessage({ type: "taskList", tasks: [task({ inRun: true })] });
    await tick();
    els(".subagent-row")[0]!.click(); // the one and only row: task-1
    await tick();
    workerAttach();
    // The worker attach answers `working` with the task's inRun (B3 source);
    // here the turn is open, so the burst carries the true.
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "working", value: true });
    await tick();
    const stop = el("#composer-actions #cancel-btn");
    expect(stop.textContent).toContain("Stop");
    expect(stop.querySelector(".spinner")).toBeTruthy();
    clearSent();
    stop.click();
    // Exactly the existing C2S taskInterrupt frame, addressed to the task...
    expect(sent<{ type: string; taskId: string }>("taskInterrupt")).toEqual([
      { type: "taskInterrupt", taskId: "task-1" },
    ]);
    // ...and the manager's cancel frame is never sent.
    expect(sent("cancel")).toHaveLength(0);
    // The worker session's own turn boundary retires the button (server
    // truth; the click never flips a working flag optimistically).
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "working", value: false });
    ws.fireMessage({ type: "taskUpdate", task: task({ inRun: false, status: "cancelled" }) });
    await tick();
    expect(document.querySelector("#cancel-btn")).toBeNull();
    // The manager's aria-live narration stays honest: a task Stop is not a
    // user-initiated end of the MANAGER's run, so the next manager turn still
    // announces a completion, not "Work stopped".
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
    expect(el("#live-status").textContent).toBe("Reply complete");
  });

  it("a refused task Stop lands the server's text in the viewed transcript", async () => {
    await toManagerView();
    ws.fireMessage({ type: "taskList", tasks: [task({ inRun: true })] });
    await tick();
    els(".subagent-row")[0]!.click(); // the one and only row: task-1
    await tick();
    workerAttach();
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "working", value: true });
    await tick();
    el("#composer-actions #cancel-btn").click();
    ws.fireMessage({
      type: "taskControl",
      taskId: "task-1",
      action: "interrupt",
      ok: false,
      error: "Task not found or no longer active",
    });
    await tick();
    expect(el("#message-list").textContent).toContain(
      "Stop refused: Task not found or no longer active",
    );
  });

  it("the working posture tracks the VIEWED task, never the hidden manager", async () => {
    // Manager busy, viewed task parked (no turn in flight): the pane is the
    // task's, and a parked task has nothing to stop -- no Stop.
    await toManagerView();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    ws.fireMessage({ type: "taskList", tasks: [task({ inRun: false })] });
    await tick();
    els(".subagent-row")[0]!.click(); // the one and only row: task-1
    await tick();
    // Parked task: the attach burst carries working=false (inRun source),
    // so there is nothing to stop.
    workerAttach();
    await tick();
    expect(document.querySelector("#cancel-btn")).toBeNull();
    expect(el("#chat-input").hasAttribute("disabled")).toBe(false);
    // The task opens a turn: the worker session's own working flip returns
    // the Stop (the server derives it from the task's inRun).
    ws.fireMessage({ type: "taskUpdate", task: task({ inRun: true }) });
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "working", value: true });
    await tick();
    expect(el("#composer-actions #cancel-btn").textContent).toContain("Stop");
    // Leave the view: the manager's own working flag drives the composer again.
    el("#close-subagent-view-btn").click();
    await attach();
    expect(el("#composer-actions #cancel-btn").textContent).toContain("Stop");
    clearSent();
    el("#composer-actions #cancel-btn").click();
    expect(sent("cancel")).toHaveLength(1);
    expect(sent("taskInterrupt")).toHaveLength(0);
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
  });

  it("subagent rows carry an honest context menu (right-click, kebab, keyboard twins)", async () => {
    // Start from a clean pane: a leftover viewed task would blur the
    // "kebab does not row-click-open" pin below.
    if (document.querySelector("#close-subagent-view-btn")) {
      el("#close-subagent-view-btn").click();
      await attach();
    }
    ws.fireMessage({ type: "taskList", tasks: [task(), task({ taskId: "task-2", agentSessionId: "wsess-2" })] });
    await tick();
    const menuItems = () => els(".context-menu-item").map((b) => b.textContent);
    const rows = els(".subagent-row");
    expect(rows).toHaveLength(2);

    // Right-click: the task-honest action set (live task -> Cancel rides).
    rows[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuItems()).toEqual(["Open", "Copy task id", "Export", "Cancel"]);
    key(el(".context-menu"), "Escape");
    await tick();
    expect(document.querySelector(".context-menu")).toBeNull();

    // The visible trigger: the row-menu-btn idiom, same menu, and a
    // kebab press must NOT row-click-open the transcript.
    const kebab = rows[0]!.querySelector(".row-menu-btn") as HTMLElement;
    expect(kebab).toBeTruthy();
    expect(kebab.getAttribute("aria-label")).toBe("Subagent actions");
    kebab.click();
    await tick();
    expect(menuItems()).toEqual(["Open", "Copy task id", "Export", "Cancel"]);
    expect(document.querySelector("#subagent-view-label")).toBeNull();
    key(el(".context-menu"), "Escape");
    await tick();

    // Keyboard twin on the row itself.
    key(rows[1]!, "ContextMenu");
    await tick();
    expect(menuItems()).toEqual(["Open", "Copy task id", "Export", "Cancel"]);
    // "Open" is the row-click action, aimed at the menu's task: B4 opens the
    // worker's OWN session (task-2 rides its own worker row).
    clearSent();
    menuItems(); // no-op read keeps the ordering explicit
    els(".context-menu-item").find((b) => b.textContent === "Open")!.click();
    await tick();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-2");
    workerAttach("wsess-2");
    await tick();
    expect(el("#current-subagent-label").getAttribute("title")).toBe("wsess-2");

    // Cancel is confirm-gated and refuses stay silent on the wire.
    rows[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    clearSent();
    app.confirmAnswer = false;
    els(".context-menu-item").find((b) => b.textContent === "Cancel")!.click();
    await tick();
    expect(sent("taskInterrupt")).toHaveLength(0);
    app.confirmAnswer = true;
    rows[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Cancel")!.click();
    await tick();
    expect(sent<{ type: string; taskId: string }>("taskInterrupt")).toEqual([{ type: "taskInterrupt", taskId: "task-1" }]);

    // Copy task id lands the full id on the clipboard seam.
    const copied: string[] = [];
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
      configurable: true,
    });
    try {
      rows[1]!.dispatchEvent(new Event("contextmenu"));
      await tick();
      els(".context-menu-item").find((b) => b.textContent === "Copy task id")!.click();
      await tick();
      expect(copied).toEqual(["task-2"]);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }

    // Settled tasks lose Cancel (zero dead menu items). DECK REWORK: the
    // settled pair rides the badge field now; the menu grammar follows them.
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "task-1", status: "completed", inRun: false, endedAt: Date.now() }) });
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: "task-2", status: "completed", inRun: false, endedAt: Date.now() }) });
    await tick();
    els(".subagent-badge")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuItems()).toEqual(["Open", "Copy task id", "Export"]);
    key(el(".context-menu"), "Escape");
    await tick();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the row menu grows Export/Copy-log-path on the worker session and Reveal on runDir (matrix)", async () => {
    const menuItems = () => els(".context-menu-item").map((b) => b.textContent);
    // Address tasks by their data-task-id (the section re-sorts: live cards
    // first, settled badges after -- DECK REWORK: settled tasks ride the
    // badge field; the menu grammar follows them onto the badges).
    const rowOf = (taskId: string): HTMLElement =>
      els(".subagent-row, .subagent-badge").find((r) => r.getAttribute("data-task-id") === taskId)! as HTMLElement;
    const openMenu = async (taskId: string): Promise<void> => {
      rowOf(taskId).dispatchEvent(new Event("contextmenu"));
      await tick();
    };
    const dismiss = async (): Promise<void> => {
      key(el(".context-menu"), "Escape");
      await tick();
    };
    // Four shapes: LIVE task with every field; SETTLED task with the worker
    // session but no run dir; QUEUED engine task whose agent never built
    // (no worker session, runDir present); plain delegate task (nothing).
    await toManagerView(); // the previous section ended inside a worker view
    ws.fireMessage({
      type: "taskList",
      tasks: [
        task({
          taskId: "run-a:fix#1",
          agentSessionId: "worker-101",
          agentLogPath: "/srv/sessions/worker-101.jsonl",
          runDir: "/rootA/runs/run-a",
        }),
        task({
          taskId: "task-settled",
          status: "completed",
          inRun: false,
          endedAt: Date.now(),
          agentSessionId: "worker-202",
          agentLogPath: "/srv/sessions/worker-202.jsonl",
        }),
        task({
          taskId: "run-b:juge#1",
          status: "queued",
          inRun: false,
          startedAt: null,
          runDir: "/rootA/runs/run-b",
          // Queued engine task with the agent not built yet: no worker row.
          agentSessionId: undefined,
        }),
        task({ taskId: "task-plain" }),
      ],
    });
    await tick();
    try {
      // Live workflow task: full set, Cancel last.
      await openMenu("run-a:fix#1");
      expect(menuItems()).toEqual([
        "Open",
        "Copy task id",
        "Copy log file path",
        "Export",
        "Reveal run directory",
        "Cancel",
      ]);
      // Copy log file path lands the SERVER-computed path (copy idiom).
      const copied: string[] = [];
      const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
      Object.defineProperty(globalThis, "navigator", {
        value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
        configurable: true,
      });
      try {
        els(".context-menu-item").find((b) => b.textContent === "Copy log file path")!.click();
        await tick();
        expect(copied).toEqual(["/srv/sessions/worker-101.jsonl"]);
      } finally {
        if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
        else delete (globalThis as Record<string, unknown>).navigator;
      }
      // Export keys the EXISTING /export/:id route with the WORKER session
      // id (never the task id, never the manager session): the hidden anchor
      // carries the whole download request. The click never bubbles (the
      // anchor is a detached body child), so capture the element itself.
      const created: HTMLElement[] = [];
      const docAny = document as unknown as { createElement: (t: string) => HTMLElement };
      const prevCreate = docAny.createElement;
      docAny.createElement = (tag: string) => {
        const el = prevCreate.call(document, tag);
        if (tag === "a") created.push(el);
        return el;
      };
      try {
        rowOf("run-a:fix#1").dispatchEvent(new Event("contextmenu"));
        await tick();
        els(".context-menu-item").find((b) => b.textContent === "Export")!.click();
        await tick();
      } finally {
        (document as unknown as { createElement: (t: string) => HTMLElement }).createElement = prevCreate;
      }
      expect(created).toHaveLength(1);
      const anchor = created[0] as unknown as { href: string; download: string };
      expect(anchor.href.startsWith("/export/worker-101?token=")).toBe(true);
      expect(anchor.download).toBe("worker-101.jsonl");

      // Settled task: the log stays reachable (triage!), no Reveal (no dir).
      await openMenu("task-settled");
      expect(menuItems()).toEqual(["Open", "Copy task id", "Copy log file path", "Export"]);
      await dismiss();

      // Queued engine task (agent never built -> no worker row at all): the
      // log items AND B4's Open are absent (never dead), Reveal and Cancel ride.
      await openMenu("run-b:juge#1");
      expect(menuItems()).toEqual(["Copy task id", "Reveal run directory", "Cancel"]);
      await dismiss();

      // Plain LIVE delegate task: nothing new (exactly the pre-existing menu).
      await openMenu("task-plain");
      expect(menuItems()).toEqual(["Open", "Copy task id", "Export", "Cancel"]);
      await dismiss();
    } finally {
      ws.fireMessage({ type: "taskList", tasks: [] });
      await tick();
    }
  });

  it("Reveal run directory opens/focuses the tree tab, expands the chain, selects the dir", async () => {
    const RUN = "/wsfxA/runs/run-c";
    await toManagerView(); // the manager's snapshot ships only in the manager's pane
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ taskId: "run-c:fix#1", runDir: RUN })],
    });
    await tick();
    // Open the pane from whatever state the earlier sections left it in.
    if (document.querySelector("#workbench-panel")) {
      for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
      await tick();
    }
    clearSent();
    els(".subagent-row")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Reveal run directory")!.click();
    await tick();

    // The pane is visible and the Files tab is open AND active (focus).
    expect(document.querySelector("#workbench-panel")).toBeTruthy();
    const tabs = els("#workbench-tabs [role=tab]");
    expect(tabs.map((b) => b.getAttribute("title"))).toEqual(["Files"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    // The reveal re-ran the tree-open machinery: roots + every expanded
    // ancestor of the run dir, through the plain listDir frame.
    const reqs = sent<{ requestId: number; path?: string }>("listDir");
    const paths = reqs.map((r) => r.path ?? "<roots>");
    expect(paths).toContain("<roots>");
    expect(paths).toContain("/wsfxA");
    expect(paths).toContain("/wsfxA/runs");
    expect(paths).toContain(RUN);

    // Serve the listings: root -> runs -> run-c (empty dir).
    for (const r of reqs) {
      if (r.path === undefined) {
        ws.fireMessage({
          type: "listDirResult",
          requestId: r.requestId,
          roots: [{ name: "wsfxA", path: "/wsfxA" }],
        });
      } else if (r.path === "/wsfxA") {
        ws.fireMessage({
          type: "listDirResult",
          requestId: r.requestId,
          path: r.path,
          entries: [{ name: "runs", path: "/wsfxA/runs", isDir: true }],
        });
      } else if (r.path === "/wsfxA/runs") {
        ws.fireMessage({
          type: "listDirResult",
          requestId: r.requestId,
          path: r.path,
          entries: [{ name: "run-c", path: RUN, isDir: true }],
        });
      } else {
        ws.fireMessage({
          type: "listDirResult",
          requestId: r.requestId,
          path: r.path,
          entries: [],
        });
      }
    }
    await tick();
    // The run dir rendered, expanded, and carries the selection mark.
    const rows = els(".ft-row").filter((r) => r.getAttribute("data-path") === RUN);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.getAttribute("class")).toContain("ft-selected");
    expect(rows[0]!.getAttribute("aria-current")).toBe("true");
    expect(rows[0]!.getAttribute("class")).toContain("ft-dir");
    // Cleanup: collapse the revealed chain (deepest first) -- module-level
    // tree state must not leak into the later file-tree sections (their
    // roots/expand requests would ride the leftover expansions). The reveal
    // uses a DEDICATED root ("/wsfxA") so its cached listings can never be
    // mistaken for the later sections' "/rootA" fixture either.
    for (const p of [RUN, "/wsfxA/runs", "/wsfxA"]) {
      const row = els(".ft-row").find((r) => r.getAttribute("data-path") === p);
      if (row) (row.querySelector(".ft-row-btn") as HTMLElement).click();
    }

    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    if (document.querySelector("#workbench-panel")) el("#workbench-toggle").click();
    await tick();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("running rows tick; the last live task ending freezes the clocks", async () => {
    await toManagerView();
    ws.fireMessage({ type: "taskList", tasks: [task(), settledPeer()] });
    await tick();
    const before = el(".subagent-row-elapsed").textContent;
    await sleep(1100); // the once-per-second nowAtom tick while a task is live
    expect(el(".subagent-row-elapsed").textContent).not.toBe(before);

    // Settle the task: the tick timer stops and the deck freezes. DECK
    // REWORK: the settled task leaves the card vocabulary for the badge
    // field -- its frozen duration rides the badge tooltip now.
    ws.fireMessage({ type: "taskUpdate", task: task({ status: "done", endedAt: Date.now(), inRun: false }) });
    await tick();
    expect(document.querySelector(".subagent-row")).toBeNull(); // the card is gone
    const badge = document.querySelector(".subagent-badge")!;
    const after = badge.getAttribute("title");
    await sleep(1100);
    expect(badge.getAttribute("title")).toBe(after); // no more ticking
  });

  it("the strip and the popup path are gone from the DOM", async () => {
    // The retired surface may not resurrect anywhere: no strip, no overlay,
    // no steering form, no control note.
    expect(document.querySelector("#subagents-strip")).toBeNull();
    expect(document.querySelector(".subagent-chip")).toBeNull();
    expect(document.querySelector(".task-overlay")).toBeNull();
    expect(document.querySelector(".task-followup-form")).toBeNull();
    expect(document.querySelector(".task-control-note")).toBeNull();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the reasoning toggle sweeps the viewed subagent's transcript (doctrine: only the switchers disappear)", async () => {
    // The owner doctrine (2026-11-13) removes ONLY the profile/model
    // switchers while a worker session is viewed; everything else in the
    // header keeps working, reasoning visibility included. The toggle is a
    // per-browser VIEW setting and must sweep the transcript (which renders
    // into the one MessageListManager, exactly like any session view), and
    // never touch the wire.
    await openSubagent();
    ws.fireMessage({ type: "thinking", sessionId: "wsess-1", content: "planning the next move" });
    await tick();
    const flags = () => els(".thinking-block").map((b) => b.classList.contains("hidden"));
    const chip = el("#thinking-toggle");
    expect(chip.hasAttribute("disabled")).toBe(false); // never locked by the view mode
    expect(flags()).toEqual([false]); // shown at rest

    const before = ws.sent.length;
    chip.click();
    await tick();
    expect(flags()).toEqual([true]); // swept the subagent's reasoning row
    expect(el("#thinking-toggle").getAttribute("aria-label")).toContain("Reasoning hidden");
    expect(store.get(HIDE_THINKING_STORAGE_KEY)).toBe("1");
    expect(ws.sent.length).toBe(before); // a view toggle never touches the wire

    // Restore shown for the suites that follow (default is reasoning shown).
    el("#thinking-toggle").click();
    await tick();
    expect(flags()).toEqual([false]);
    expect(store.get(HIDE_THINKING_STORAGE_KEY)).toBe("0");
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("opening a subagent from log view clears the stale log label (browse mirrors stay honest)", async () => {
    // Sidebar-batch finding 1 is FIXED in the tree and now pinned. Opening a
    // live row (switchSession -> SESSION_VIEWED) drops the chat-side
    // viewedLogId; app.tsx's onOpenTask clears the
    // app-side activeLogId mirror in the SAME click, so the header never carries
    // both #log-view-label and #subagent-view-label and the cold log row drops
    // its highlight (browse modes are exclusive -- owner doctrine).
    await attach();
    els(".log-item")[0]!.click(); // onViewLog -> chat.viewLog
    ws.fireMessage({ type: "logViewed", logId: L1, entries: [{ source: "prompt", content: "cold line" }] });
    await tick();
    expect(el("#log-view-label")).toBeTruthy();
    expect(activeRows(".log-item")).toHaveLength(1); // the cold log row is highlighted

    // The task feed keeps flowing in log view; opening a live row hands the
    // header over to the worker session cleanly -- no double label, no stale
    // log highlight (openTaskRow clears the log mirror in the SAME click).
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: "task-hand" })] });
    await tick();
    clearSent();
    els(".subagent-row")[0]!.click();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-1");
    workerAttach();
    await tick();
    expect(document.querySelector("#log-view-label")).toBeNull(); // mirror cleared by the open
    expect(el("#subagent-view-label")).toBeTruthy(); // only the subagent label now
    expect(activeRows(".log-item")).toHaveLength(0); // log row highlight gone

    // Exit the browse mode for the suites that follow.
    el("#close-subagent-view-btn").click();
    await attach();
  });

  // ── Settled/live transcript authority (B4: the session surface IS the pane) ──
  // The relay's activity buffer is gone: a LIVE worker pane holds exactly the
  // session events it received, and a SETTLED row's authority is the worker's
  // durable log through the standard viewLog machinery. The client half pinned
  // here: the settle flip is chrome-only (zero traffic, zero repaint), a
  // settled reopen asks the log ONCE and the fold replaces wholesale.

  it("the settle flip is chrome-only; a settled reopen asks the durable log once and replaces wholesale", async () => {
    const T = "task-flip";
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: T }), settledPeer()] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    ws.fireMessage({ type: "assistantMessage", sessionId: "wsess-1", content: "the streamed tail" });
    await tick();
    els(".attachment-remove").forEach((b) => b.click());
    setComposer("use the -la flag");
    await submitComposer();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "use the -la flag" });
    await tick();

    clearSent();
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }) });
    await tick();
    // Chrome-only: no log/history traffic on the flip; the pane keeps its bytes.
    expect(sent("viewLog")).toHaveLength(0);
    expect(sent("switchSession")).toHaveLength(0);
    expect(el("#message-list").textContent).toContain("the streamed tail");
    // A double flip requests nothing more (nothing ever requested).
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }) });
    await tick();
    expect(sent("viewLog")).toHaveLength(0);

    // Settled NOW: leaving and re-clicking routes to the durable log (once),
    // and the fold REPLACES the pane wholesale -- the steer row exists exactly
    // once, because the log's user lane is its only carrier. (DECK REWORK:
    // the settled task rides the badge field now.)
    els(".session-item")[0]!.click();
    await attach();
    clearSent();
    els(".subagent-badge")[0]!.click();
    await tick();
    expect(sent<{ logId: string }>("viewLog").map((m) => m.logId)).toEqual(["wsess-1"]);
    expect(sent("switchSession")).toHaveLength(0);
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-1",
      entries: [
        { source: "prompt", content: "the delegated prompt" },
        { source: "llm", content: "the whole conversation" },
        { source: "prompt", content: "use the -la flag" },
        { source: "llm", content: "FINAL ANSWER" },
      ],
    });
    await tick();
    const pane = el("#message-list");
    expect(pane.textContent).toContain("FINAL ANSWER");
    expect(pane.textContent).not.toContain("the streamed tail");
    expect(pane.querySelectorAll(".message.user")).toHaveLength(2); // prompt + steer, once each

    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  // The owner's staleness report, client half: the daemon now carries the
  // settle frame out to a pane watching one of the manager's workers
  // (server.ts's observer fan-out), and the client already accepts
  // taskUpdate unconditionally. This pins the client side -- the board moves
  // WHILE the pane stays on the worker; nothing trips back to the manager.
  it("a settle frame arriving in the worker view moves the card to Settled in place", async () => {
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [
        task({ taskId: "task-a", agentSessionId: "wsess-1" }),
        task({ taskId: "task-b", agentSessionId: "wsess-2", createdAt: Date.now() - 9000 }),
      ],
    });
    await tick();
    expect(els(".subagent-row")).toHaveLength(2);
    expect(el(".subagents-meta")!.textContent).toBe("2 live");

    // Watch worker-1: the pane becomes the worker's session view.
    clearSent();
    els(".subagent-row")
      .find((r) => r.getAttribute("data-task-id") === "task-a")!
      .click();
    await tick();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-1");
    workerAttach("wsess-1");
    await tick();

    // The settle frame lands while the pane is on the worker.
    clearSent();
    ws.fireMessage({
      type: "taskUpdate",
      task: task({
        taskId: "task-a",
        agentSessionId: "wsess-1",
        status: "completed",
        inRun: false,
        endedAt: Date.now(),
      }),
    });
    await tick();

    // task-a LEFT the live deck and rides the Settled badge field; task-b is
    // still live. The board moved in place.
    expect(els(".subagent-row")).toHaveLength(1);
    expect(els(".subagent-row")[0]!.getAttribute("data-task-id")).toBe("task-b");
    expect(el(".subagents-meta")!.textContent).toBe("1 live");
    expect(el(".subagents-settled-label")!.textContent).toBe("Settled · 1");
    expect(els(".subagent-badge")[0]!.getAttribute("data-task-id")).toBe("task-a");
    // No navigation: the pane never asked to leave the worker view.
    expect(sent("switchSession")).toHaveLength(0);
    expect(sent("viewLog")).toHaveLength(0);

    // Leave the worker view and clear the board for the next test.
    el("#close-subagent-view-btn").click();
    await tick();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("reopening a SETTLED row goes through the durable log; a live reopen is a plain attach", async () => {
    const S = "task-settle-reopen";
    const L = "task-live-reopen";
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [
        task({ taskId: L, agentSessionId: "wsess-live" }),
        task({ taskId: S, agentSessionId: "wsess-settled", status: "completed", inRun: false, endedAt: Date.now() }),
      ],
    });
    await tick();
    clearSent();

    // The settled task (DECK REWORK: S rides the badge field, L the only
    // card): the durable log route, whatever this client watched before.
    els(".subagent-badge")[0]!.click();
    await tick();
    expect(sent<{ logId: string }>("viewLog").map((m) => m.logId)).toEqual(["wsess-settled"]);
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-settled",
      entries: [{ source: "llm", content: "THE WHOLE CONVERSATION" }],
    });
    await tick();
    expect(el("#message-list").textContent).toContain("THE WHOLE CONVERSATION");

    // Reopen after navigating away: refetches again (the log is the authority,
    // not any client-side cache; identical bytes make the replace idempotent).
    els(".session-item")[0]!.click();
    await attach();
    clearSent();
    els(".subagent-badge")[0]!.click();
    await tick();
    expect(sent("viewLog")).toHaveLength(1);
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-settled",
      entries: [{ source: "llm", content: "THE WHOLE CONVERSATION" }],
    });
    await tick();
    expect(el("#message-list").textContent).toContain("THE WHOLE CONVERSATION");

    // The live row: the STANDARD attach (the server replays on its own);
    // no log request, and the streamed bytes land in the pane.
    els(".session-item")[0]!.click();
    await attach();
    clearSent();
    els(".subagent-row")[0]!.click();
    await tick();
    expect(sent("viewLog")).toHaveLength(0);
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-live");
    workerAttach("wsess-live");
    ws.fireMessage({ type: "assistantMessage", sessionId: "wsess-live", content: "live tail" });
    await tick();
    expect(el("#message-list").textContent).toContain("live tail");

    el("#close-subagent-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("an empty settled log paints the pane honestly (no cache authority to hide behind)", async () => {
    // The relay's warm-buffer degradation rule retired with the relay: for a
    // settled worker the durable log IS the whole truth, so an empty record
    // paints empty instead of keeping bytes no log can vouch for.
    const T = "task-settle-empty";
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }), settledPeer()],
    });
    await tick();
    clearSent();
    els(".subagent-badge")[0]!.click(); // DECK REWORK: settled -> badge
    await tick();
    expect(sent("viewLog")).toHaveLength(1);
    ws.fireMessage({ type: "logViewed", logId: "wsess-1", entries: [] });
    await tick();
    expect(el("#message-list").textContent).toBe("");
    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the settled fold renders UNCAPPED: 205 log entries keep their head", async () => {
    // The relay's live cap (MAX_ACTIVITY_BLOCKS) retired with the relay; the
    // durable fold writes the WHOLE log through the standard render pipeline,
    // so the head of a long transcript survives (the real run-2155 worker
    // folds 402 records).
    const T = "task-settle-uncapped";
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }), settledPeer()],
    });
    await tick();
    els(".subagent-badge")[0]!.click(); // DECK REWORK: settled -> badge
    await tick();
    const head = "THE HEAD OF A VERY LONG TRANSCRIPT";
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-1",
      entries: [
        { source: "llm", content: head },
        ...Array.from({ length: 204 }, (_, i) => ({
          source: "llm",
          content: "",
          tool_calls: [{ id: `t${i}`, name: `t${i}`, args: {} }],
        })),
      ],
    });
    await tick();
    const pane = el("#message-list");
    expect(pane.textContent).toContain(head);
    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("a live usage attestation finalizes the viewed subagent's rows with the footer", async () => {
    // B4: the worker pane IS the session view, so the session lane's usage
    // footer machinery applies verbatim: held for the next commit, no lane of
    // its own, gauge + call time on the footer it feeds.
    const T = "task-live-footer";
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: T })] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    const usage = () =>
      ws.fireMessage({
        type: "tokenUsage",
        sessionId: "wsess-1",
        ctxUsed: 62000,
        ctxTotal: 262000,
        promptTokens: 50000,
        completionTokens: 12000,
        cachedTokens: 0,
        durationMs: 13000,
      });

    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "thinking out loud" });
    await tick();
    usage();
    await tick();
    // Held, not a lane: no footer yet, no gauge text on its own.
    expect(el("#message-list").querySelectorAll(".message-assistant-footer")).toHaveLength(0);
    expect(el("#message-list").textContent).not.toContain("62k");

    // The tool-call boundary commits the row with the held numbers.
    ws.fireMessage({ type: "toolCall", sessionId: "wsess-1", name: "bash", args: "", toolCallId: "t1" });
    await tick();
    const footer = el("#message-list").querySelector(".message-assistant-footer");
    expect(footer).toBeTruthy();
    expect(footer!.querySelector(".footer-ctx")!.textContent).toBe("62k/262k");
    expect(footer!.querySelector(".footer-call")!.textContent).toBe("13s");

    // The final text row: the turn boundary (the worker session's
    // working=false edge) stamps it with the turn's last attested numbers.
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "final words" });
    await tick();
    ws.fireMessage({ type: "sessionState", sessionId: "wsess-1", key: "working", value: false });
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }) });
    await tick();
    const footers = el("#message-list").querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(2);
    expect(footers[1]!.querySelector(".footer-ctx")!.textContent).toBe("62k/262k");
    expect(footers[1]!.querySelector(".footer-call")!.textContent).toBe("13s");

    el("#close-subagent-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("a settled fold finalizes with the LOG-stamped footer: 9:55 PM 62k/262k 13s Worked for 7m 37s", async () => {
    // The settled pane is the worker log's cold render: the token_usage
    // record at the message's position feeds the gauge, the log's own clock
    // stamps the time -- the owner's example footer, byte for byte.
    const T = "task-settled-footer";
    const t0 = new Date(2026, 10, 15, 21, 47, 23, 0).getTime(); // turn open
    const t1 = new Date(2026, 10, 15, 21, 55, 0, 0).getTime(); //  local 9:55 PM
    const iso = (ms: number): string => new Date(ms).toISOString();
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ taskId: T, status: "completed", inRun: false, endedAt: Date.now() }), settledPeer()],
    });
    await tick();
    els(".subagent-badge")[0]!.click(); // DECK REWORK: settled -> badge
    await tick();
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-1",
      entries: [
        { source: "prompt", content: "audit the fixtures", ts: iso(t0) },
        { source: "turn_started", content: "", ts: iso(t0) },
        { source: "llm", content: "FINAL ANSWER", ts: iso(t1) },
        {
          source: "token_usage",
          content: "",
          ts: iso(t1),
          totalTokens: 62000,
          contextWindow: 262000,
          promptTokens: 50000,
          completionTokens: 12000,
          cachedTokens: 0,
          durationMs: 13000,
        },
        { source: "turn_end", content: "", ts: iso(t1) },
      ],
    });
    await tick();
    const footers = el("#message-list").querySelectorAll(".message-assistant-footer");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.querySelector(".footer-time")!.textContent).toBe("9:55 PM");
    expect(footers[0]!.querySelector(".footer-ctx")!.textContent).toBe("62k/262k");
    expect(footers[0]!.querySelector(".footer-call")!.textContent).toBe("13s");
    expect(footers[0]!.querySelector(".footer-worked")!.textContent).toBe("Worked for 7m 37s");

    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the delegated prompt lands exactly once across live replay, settle, and re-view", async () => {
    const T = "task-prompt-once";
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [task({ taskId: T, description: "audit the fixtures" }), settledPeer()],
    });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    // The attach replay carries the delegated prompt -- ONCE.
    workerAttach();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "audit the fixtures (the full log prompt)" });
    await tick();
    let rows = el("#message-list").querySelectorAll(".message.user");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("the full log prompt");
    expect(el("#message-list").querySelectorAll(".message.assistant")).toHaveLength(0);

    // Live bytes ride behind the prompt...
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "ring tail" });
    await tick();
    expect(el("#message-list").querySelectorAll(".message.user")).toHaveLength(1);

    // The settle flip is chrome-only: no repaint, no re-seed.
    ws.fireMessage({ type: "taskUpdate", task: task({ taskId: T, description: "audit the fixtures", status: "completed", inRun: false, endedAt: Date.now() }) });
    await tick();
    expect(el("#message-list").querySelectorAll(".message.user")).toHaveLength(1);

    // Re-view as a settled row: the fold leads with the log's own prompt row,
    // and the wholesale replace keeps ONE prompt row -- the log's version.
    // (DECK REWORK: the settled task rides the badge field now.)
    els(".session-item")[0]!.click();
    await attach();
    els(".subagent-badge")[0]!.click();
    await tick();
    ws.fireMessage({
      type: "logViewed",
      logId: "wsess-1",
      entries: [
        { source: "prompt", content: "audit the fixtures (the full log prompt)" },
        { source: "llm", content: "the whole conversation" },
      ],
    });
    await tick();
    rows = el("#message-list").querySelectorAll(".message.user");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("the full log prompt");
    expect(el("#message-list").textContent).toContain("the whole conversation");

    el("#close-log-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("the streamReset sentinel retracts the dead attempt (prompt and tool blocks survive the trim)", async () => {
    const T = "task-reset-kinds";
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [task({ taskId: T })] });
    await tick();
    els(".subagent-row")[0]!.click();
    await tick();
    workerAttach();
    ws.fireMessage({ type: "userMessage", sessionId: "wsess-1", content: "the delegated prompt" });
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "kept prose" });
    ws.fireMessage({ type: "toolCall", sessionId: "wsess-1", name: "bash", args: "", toolCallId: "t1" });
    ws.fireMessage({ type: "toolResult", sessionId: "wsess-1", name: "bash", output: "ok", toolCallId: "t1" });
    await tick();
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "dead attempt prose" });
    await tick();
    ws.fireMessage({ type: "streamReset", sessionId: "wsess-1" });
    await tick();
    // The dead attempt's streamed row is gone from the pane; the committed
    // prose, the tool block, and the replayed prompt stand.
    expect(el("#message-list").textContent).not.toContain("dead attempt");
    expect(el("#message-list").textContent).toContain("kept prose");
    expect(el("#message-list").textContent).toContain("the delegated prompt");
    ws.fireMessage({ type: "streamingChunk", sessionId: "wsess-1", content: "retry text" });
    await tick();
    expect(el("#message-list").textContent).toContain("retry text");

    el("#close-subagent-view-btn").click();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [] });
    await tick();
  });

  it("a durable lineage row under a cold log card opens the worker's durable log", async () => {
    // Owner-reported bug (2026-11-14): a subagent row nested under a COLD
    // Recent Logs card must open the worker's own log (viewLog keyed by
    // agentSessionId), not the live-task activity route.
    await attach();
    ws.fireMessage({
      type: "logsListed",
      logs: [
        {
          ...logRow,
          subagents: [
            {
              taskId: "run:one#1",
              description: "durable survivor",
              sessionId: L1,
              status: "completed",
              createdAt: 1,
              startedAt: null,
              endedAt: 2,
              activeMs: 1000,
              inRun: false,
              turnStartedAt: null,
              durable: true,
              agentSessionId: "worker-log-1",
            },
          ],
        },
      ],
    });
    await tick();
    // Scope to the cold list: the previous test's LIVE task feed keeps its
    // own .subagent-row under the attached card. DECK REWORK: the cold
    // lineage is settled work -- it rides the badge field.
    const coldRows = Array.from(
      el("#log-list").querySelectorAll(".subagent-badge"),
    ) as unknown as HTMLElement[];
    expect(coldRows).toHaveLength(1);
    clearSent();
    coldRows[0]!.click();
    await tick();
    expect(sent<{ logId: string }>("viewLog")[0]?.logId).toBe("worker-log-1");
    expect(sent("switchSession")).toHaveLength(0);
    ws.fireMessage({ type: "logsListed", logs: [logRow] });
    await tick();
  });
});

// ── Viewing a live worker keeps the parent's Subagents board (owner ruling 2026-11-18) ──
// The attach burst ends with the socket's task-list snapshot (attach.ts),
// scoped to the ATTACHED session -- and a worker attach ships an empty one,
// because every task row carries the MANAGER's sessionId. Taking that empty
// snapshot at face value deletes the parent card's Subagents section: the
// very menu that hops between siblings, hidden the moment a child is picked.
// The worker attach therefore must not re-attest the manager's board.

describe("worker view keeps the parent's Subagents section", () => {
  const boardTask = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    taskId: "task-1",
    description: "do the thing",
    sessionId: SID,
    status: "running",
    createdAt: Date.now() - 1000,
    startedAt: Date.now() - 900,
    endedAt: null,
    activeMs: 100,
    inRun: true,
    turnStartedAt: Date.now() - 100,
    agentSessionId: "wsess-1",
    ...over,
  });

  /** The burst the daemon ships for a worker-row attach (attach.ts order):
   *  sessionCreated(kind) -> cursor -> working -> the scoped TASK_LIST. */
  function workerBurst(workerSid: string): void {
    ws.fireMessage({ type: "sessionCreated", sessionId: workerSid, kind: "subagent", parentSessionId: SID });
    ws.fireMessage({ type: "sessionState", sessionId: workerSid, key: "cursor", value: 2 });
    ws.fireMessage({ type: "sessionState", sessionId: workerSid, key: "working", value: true });
    ws.fireMessage({ type: "taskList", tasks: [] }); // scoped to the worker: no rows are its own
  }

  it("the scoped snapshot of a worker attach leaves the board and its selection intact", async () => {
    await attach();
    ws.fireMessage({
      type: "taskList",
      tasks: [boardTask(), boardTask({ taskId: "task-sib", createdAt: Date.now() - 9000, agentSessionId: "wsess-2" })],
    });
    await tick();
    expect(els(".subagents-section")).toHaveLength(1);
    expect(els(".subagent-row")).toHaveLength(2);
    clearSent();
    els(".subagent-row")[0]!.click();
    await tick();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("wsess-1");
    workerBurst("wsess-1");
    await tick();
    // The menu that hops between siblings SURVIVES the child's attach: the
    // parent's section is still there with both rows...
    expect(els(".subagents-section")).toHaveLength(1);
    expect(els(".subagent-row")).toHaveLength(2);
    // ...and the viewed row carries the active mark (the selection the
    // section had before the attach, kept through it).
    const viewed = els('.subagent-row[data-task-id="task-1"]')[0]!;
    expect(viewed.getAttribute("class")).toContain("active");
    expect(viewed.getAttribute("aria-current")).toBe("true");
    expect(els('.subagent-row[data-task-id="task-sib"]')[0]!.getAttribute("class")).not.toContain("active");
    // The join survives the worker view (owner ask 2026-12-07): while a
    // worker of this board is the pane's subject, the manager card stays
    // joined and the section keeps its hung borders.
    expect(el("#session-list .session-item").getAttribute("class")).toContain("joined");
    expect(el(".subagents-section").getAttribute("class")).toContain("hung");
    // Leave back to the manager: a NON-worker attach re-attests the board
    // wholesale exactly as before (the guard rides the worker view only).
    el("#close-subagent-view-btn").click();
    await tick();
    await attach();
    ws.fireMessage({ type: "taskList", tasks: [boardTask({ taskId: "task-only" })] });
    await tick();
    expect(els(".subagent-row")).toHaveLength(1);
    expect(els(".subagent-row")[0]!.getAttribute("data-task-id")).toBe("task-only");
    clearSent();
  });
});

// ── Log-view header controls ────────────────────────────────────────────────

