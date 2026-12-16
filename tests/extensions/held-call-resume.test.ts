// C1 regression suite: approval holds and MCP elicitation holds must not be
// replayed as ordinary question-tool results. Drives the real resume entry
// points (restoreSessionIntoAgent + ui-interactive-cli's
// resumeUnansweredQuestions + websocket seed/dismiss) over a real Agent,
// ToolExecutor, user-gate, and session-log extension.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createFixture, createMockCore, TMP_PARENT } from "../helpers.ts";
import { simpleTool } from "../mocks/tools.ts";
import { createHooks, HOOKS } from "@core/hooks.ts";
import type { QuestionSeam } from "@core/context/input.ts";
import { Message } from "@core/context/message.ts";
import { create as createSessionLog } from "@extensions/session-log/index.ts";
import { create as createUserGate } from "@extensions/user-gate/index.ts";
import { resumeUnansweredQuestions } from "@extensions/ui-interactive-cli/index.ts";
import { dismissResumedQuestions, seedResumedQuestions } from "@extensions/websocket/resume.ts";
import { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import {
  LOG_SOURCE,
  collectDurabilityFacts,
  restoreSessionIntoAgent,
  type LogEntry,
} from "@core/session/session-log.ts";
import { closeSessionIndex, deriveSessionState, SESSION_STATE } from "@core/session/session-index.ts";
import { INTERRUPTED_OUTCOME_UNKNOWN } from "@core/context/repair.ts";

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-held-resume-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  closeSessionIndex();
  try { rmSync(SESSIONS_DIR, { recursive: true, force: true }); } catch {}
});

const gateInstances: Array<Record<string, unknown>> = [];
afterEach(() => {
  for (const inst of gateInstances.splice(0)) {
    const shutdown = (inst.hooks as Record<string, (() => void) | undefined> | undefined)?.[
      HOOKS.SHUTDOWN_CLEANUP
    ];
    shutdown?.();
  }
});

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

type EntryInput = Partial<LogEntry> & Pick<LogEntry, "source">;

function writeLog(sessionId: string, entries: EntryInput[]): void {
  const lines = entries.map((e, i) =>
    JSON.stringify({
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      session_id: sessionId,
      v: 2,
      content: "",
      ...e,
    }),
  );
  writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

function toolCall(id: string, name = "bash", args: Record<string, unknown> = { command: "git status" }) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const APPROVAL_QUESTIONS = [
  { key: "approve", prompt: "Approve this tool call? (bash)", options: ["allow once", "deny"], default: "deny" },
];

function scriptedInput(answers: string[]) {
  const prompts: string[] = [];
  let n = 0;
  const input = {
    isInteractive: () => true,
    collectAnswers: async (
      questions: Array<{ key?: string; prompt?: string }>,
    ): Promise<Record<string, string>> => {
      n++;
      prompts.push(String(questions[0]?.prompt ?? ""));
      const answer = answers.shift() ?? "deny";
      const key = questions[0]?.key ?? "approve";
      return { [key]: answer };
    },
  };
  return { input, prompts, calls: () => n };
}

async function makeHarness(sessionId: string, input?: QuestionSeam) {
  const hooks = createHooks();
  const core = createMockCore({
    coreConfig: { userGate: { enabled: true, default: "ask" } },
  });
  const logExt = (await createSessionLog(core as never)) as unknown as {
    hooks: Record<string, (p: unknown) => unknown>;
    readEntries: () => Promise<LogEntry[]>;
  };
  for (const [name, handler] of Object.entries(logExt.hooks ?? {})) {
    hooks.on(name, handler as never, "session-log");
  }
  const gateExt = createUserGate(core as never) as unknown as {
    hooks: Record<string, (p: unknown) => unknown>;
  };
  gateInstances.push(gateExt as unknown as Record<string, unknown>);
  for (const [name, handler] of Object.entries(gateExt.hooks ?? {})) {
    hooks.on(name, handler as never, "user-gate");
  }
  if (input) {
    hooks.on(HOOKS.AGENT_TOOL_CONTEXT, (p: { toolCtx: { set: (k: string, v: unknown) => void } }) => {
      p.toolCtx.set("input", input);
    });
  }
  const { agent, toolRegistry } = createFixture({
    hooks,
    toolRegistry: core.toolRegistry as never,
    sessionId,
    config: { workspaceRoots: [process.cwd()] },
  });
  const bashTool = simpleTool("bash", "ran-bash", { sideEffects: true, difficulty: 1 });
  const mcpTool = simpleTool("mcp_tool", "ran-mcp", { sideEffects: true, difficulty: 1 });
  toolRegistry.register("bash", bashTool);
  toolRegistry.register("mcp_tool", mcpTool);
  return { hooks, core, logExt, agent, bashTool, mcpTool };
}

function toolMessages(agent: { getMessages(): Message[] }, toolCallId: string): Message[] {
  return agent
    .getMessages()
    .filter((m) => m.role === "tool" && m.toolCallId === toolCallId);
}

function resultView(m: Message): { status?: string; output: string } {
  if (typeof m.content === "string") return { status: "text", output: m.content };
  const part = (m.content as Array<Record<string, unknown>>).find((p) => p?.type === "tool-result");
  return {
    status: part?.status as string | undefined,
    output: String(part?.output ?? "") + String(part?.error ?? ""),
  };
}

describe("approval hold durability classification", () => {
  it("approval records are not answers: facts keep the hold pending with the latest verdict", () => {
    const entries = [
      { source: LOG_SOURCE.LLM, content: "", tool_calls: [toolCall("c1")] },
      {
        source: LOG_SOURCE.QUESTION_ASKED,
        tool_call_id: "c1",
        content: APPROVAL_QUESTIONS,
        hold_kind: "approval",
      },
      {
        source: LOG_SOURCE.APPROVAL,
        tool_call_id: "c1",
        content: { tool: "bash", verdict: "allow", scope: "once" },
      },
      {
        source: LOG_SOURCE.APPROVAL,
        tool_call_id: "c1",
        content: { tool: "bash", verdict: "deny" },
      },
    ] as LogEntry[];
    const facts = collectDurabilityFacts(entries);
    expect(facts.answered.has("c1")).toBe(false);
    expect(facts.approvals.get("c1")).toBe("deny");
    expect(facts.asked[0]!.kind).toBe("approval");
    expect(facts.asked[0]!.approvalVerdict).toBe("deny");
    expect(facts.asked[0]!.toolCall?.id).toBe("c1");
    // A decided approval hold is interrupted work, never awaiting a human.
    expect(deriveSessionState(facts)).toBe(SESSION_STATE.INTERRUPTED);
  });

  it("old logs without a hold marker stay ordinary questions", () => {
    const entries = [
      { source: LOG_SOURCE.LLM, content: "", tool_calls: [toolCall("c1", "question")] },
      {
        source: LOG_SOURCE.QUESTION_ASKED,
        tool_call_id: "c1",
        content: [{ key: "mode", prompt: "Which?" }],
      },
    ] as LogEntry[];
    const facts = collectDurabilityFacts(entries);
    expect(facts.asked).toEqual([
      { toolCallId: "c1", questions: [{ key: "mode", prompt: "Which?" }] },
    ]);
    expect(facts.asked[0]!.kind).toBeUndefined();
  });
});

describe("interactive CLI resume path (resumeUnansweredQuestions)", () => {
  it("approval ask crashed before a verdict: resumes by re-presenting; allow runs the tool and records the real result", async () => {
    const sessionId = uniqueId("appr-noverdict-allow");
    const id = "call_appr";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run it", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.TOOL_STARTED, tool_call_id: id, tool_name: "bash", content: '{"command":"git status"}' },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
    ]);
    const scripted = scriptedInput(["allow once"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toHaveLength(1);
    expect(pendingQuestions[0]!.kind).toBe("approval");
    expect(pendingQuestions[0]!.approvalVerdict).toBeUndefined();

    let continued = 0;
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {
      continued++;
    });

    expect(scripted.calls()).toBe(1); // the approval prompt was re-presented
    expect(scripted.prompts[0]).toContain("Approve this tool call");
    expect(env.bashTool.executeCount).toBe(1); // the tool ACTUALLY ran
    expect(continued).toBe(1);

    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    const view = resultView(results[0]!);
    expect(view.status).toBe("success");
    expect(view.output).toContain("ran-bash");
    expect(view.output).not.toContain('"approve"');
    expect(view.output).not.toContain("allow once");

    const log = await env.logExt.readEntries();
    expect(log.filter((e) => e.source === LOG_SOURCE.TOOL_RESULT && e.tool_call_id === id)).toHaveLength(1);
    const started = log.filter((e) => e.source === LOG_SOURCE.TOOL_STARTED && e.tool_call_id === id);
    expect(started.length).toBeGreaterThanOrEqual(1);
    expect(log.some((e) => e.source === LOG_SOURCE.APPROVAL && e.tool_call_id === id)).toBe(true);
  });

  it("approval ask crashed before a verdict: deny writes a blocked result and never runs the tool", async () => {
    const sessionId = uniqueId("appr-noverdict-deny");
    const id = "call_appr_deny";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run it", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.TOOL_STARTED, tool_call_id: id, tool_name: "bash", content: '{"command":"git status"}' },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
    ]);
    const scripted = scriptedInput(["deny"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {});

    expect(scripted.calls()).toBe(1);
    expect(env.bashTool.executeCount).toBe(0);
    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    const view = resultView(results[0]!);
    expect(view.status).toBe("error");
    expect(view.output).toContain("blocked");
    expect(view.output).not.toContain('"approve"');
  });

  it("durable allow verdict with no tool_started: executes without prompting and records tool_started + real result", async () => {
    const sessionId = uniqueId("appr-allow-run");
    const id = "call_appr_allow";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run it", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
      {
        source: LOG_SOURCE.APPROVAL,
        tool_call_id: id,
        content: { tool: "bash", targets: [], provenance: "human", verdict: "allow", scope: "once", reason: "approved" },
      },
    ]);
    const scripted = scriptedInput(["SHOULD NOT PROMPT"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toHaveLength(1);
    expect(pendingQuestions[0]!.approvalVerdict).toBe("allow");
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {});

    expect(scripted.calls()).toBe(0); // durable approval honoured, no re-prompt
    expect(env.bashTool.executeCount).toBe(1);
    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    expect(resultView(results[0]!).status).toBe("success");
    expect(resultView(results[0]!).output).toContain("ran-bash");

    const log = await env.logExt.readEntries();
    expect(log.some((e) => e.source === LOG_SOURCE.TOOL_STARTED && e.tool_call_id === id)).toBe(true);
    const toolResult = log.find((e) => e.source === LOG_SOURCE.TOOL_RESULT && e.tool_call_id === id);
    expect(toolResult).toBeDefined();
    expect(JSON.stringify(toolResult!.content)).toContain("ran-bash");
    expect(JSON.stringify(toolResult!.content)).not.toContain('"approve"');
  });

  it("durable deny verdict: writes a blocked result without prompting or executing", async () => {
    const sessionId = uniqueId("appr-deny");
    const id = "call_appr_deny_verdict";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run it", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
      {
        source: LOG_SOURCE.APPROVAL,
        tool_call_id: id,
        content: { tool: "bash", targets: [], provenance: "human", verdict: "deny", reason: "user denied" },
      },
    ]);
    const scripted = scriptedInput(["SHOULD NOT PROMPT"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toHaveLength(1);
    expect(pendingQuestions[0]!.approvalVerdict).toBe("deny");
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {});

    expect(scripted.calls()).toBe(0);
    expect(env.bashTool.executeCount).toBe(0);
    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    const view = resultView(results[0]!);
    expect(view.status).toBe("error");
    expect(view.output).toContain("blocked");
    expect(view.output.toLowerCase()).toContain("deny");
    expect(view.output).not.toContain('"approve"');
    const log = await env.logExt.readEntries();
    expect(log.filter((e) => e.source === LOG_SOURCE.TOOL_RESULT && e.tool_call_id === id)).toHaveLength(1);
  });

  it("durable allow verdict WITH tool_started: never re-executes; replay synthesizes interrupted outcome-unknown", async () => {
    const sessionId = uniqueId("appr-allow-started");
    const id = "call_appr_started";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run it", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.TOOL_STARTED, tool_call_id: id, tool_name: "bash", content: '{"command":"git status"}' },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
      {
        source: LOG_SOURCE.APPROVAL,
        tool_call_id: id,
        content: { tool: "bash", targets: [], provenance: "human", verdict: "allow", scope: "once", reason: "approved" },
      },
    ]);
    const scripted = scriptedInput(["SHOULD NOT PROMPT"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toEqual([]); // not re-offered as a pending hold

    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    expect(results[0]!.content).toBe(INTERRUPTED_OUTCOME_UNKNOWN);
    expect(results[0]!.source).toBe("harness");

    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {});
    expect(scripted.calls()).toBe(0);
    expect(env.bashTool.executeCount).toBe(0); // never re-executed
  });

  it("MCP elicitation hold on resume writes an honest error result, never an answer injection or question", async () => {
    const sessionId = uniqueId("mcp-elicit-resume");
    const id = "call_mcp_elicit";
    const questions = [{ key: "pin", prompt: "[mcp:stripe] Enter PIN?" }];
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "pay", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id, "mcp_tool")] },
      { source: LOG_SOURCE.TOOL_STARTED, tool_call_id: id, tool_name: "mcp_tool", content: "{}" },
      {
        source: LOG_SOURCE.QUESTION_ASKED,
        tool_call_id: id,
        content: questions,
        hold_kind: "elicitation",
        hold_server: "stripe",
      },
    ]);
    const scripted = scriptedInput(["SHOULD NOT PROMPT"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toHaveLength(1);
    expect(pendingQuestions[0]!.kind).toBe("elicitation");
    expect(pendingQuestions[0]!.server).toBe("stripe");

    let continued = 0;
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {
      continued++;
    });

    expect(scripted.calls()).toBe(0); // never re-presented as an ordinary question
    expect(env.mcpTool.executeCount).toBe(0);
    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    const view = resultView(results[0]!);
    expect(view.status).toBe("error");
    expect(view.output).toContain("interrupted");
    expect(view.output).toContain("not answered");
    expect(view.output).toContain("not completed");
    expect(view.output).not.toContain("SHOULD NOT PROMPT");
    expect(continued).toBe(1);
    const log = await env.logExt.readEntries();
    const rec = log.find((e) => e.source === LOG_SOURCE.TOOL_RESULT && e.tool_call_id === id);
    expect(rec).toBeDefined();
    expect(JSON.stringify(rec!.content)).toContain("not answered");
  });

  it("ordinary question-tool hold still re-presents and writes the answer JSON as its tool result", async () => {
    const sessionId = uniqueId("question-hold");
    const id = "call_question";
    const questions = [{ key: "mode", prompt: "Which mode?", options: ["a", "b"] }];
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "go", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id, "question", {})] },
      { source: LOG_SOURCE.TOOL_STARTED, tool_call_id: id, tool_name: "question", content: "{}" },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: questions },
    ]);
    const scripted = scriptedInput(["a"]);
    const env = await makeHarness(sessionId, scripted.input);

    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    expect(pendingQuestions).toEqual([{ toolCallId: id, questions }]);

    let continued = 0;
    await resumeUnansweredQuestions(env.agent, pendingQuestions, scripted.input, () => {
      continued++;
    });
    expect(scripted.calls()).toBe(1);
    expect(continued).toBe(1);
    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    expect(resultView(results[0]!).status).toBe("success");
    expect(JSON.parse(resultView(results[0]!).output)).toEqual({ mode: "a" });
  });
});

describe("websocket resume helpers (seed/dismiss)", () => {
  function fakeRegistry(agent: unknown, continued: { n: number }) {
    const broadcasts: Array<Record<string, unknown>> = [];
    return {
      broadcasts,
      reg: {
        get: (_sid: string) => ({ agent }),
        broadcast: (msg: Record<string, unknown>) => broadcasts.push(msg),
        getSessionManager: () => ({
          getBus: () => ({
            enqueue: (_c: string, opts?: { continuation?: boolean }) => {
              if (opts?.continuation) continued.n++;
            },
          }),
        }),
      } as never,
    };
  }
  function makeBridge(): WebSocketQuestionBridge {
    return new WebSocketQuestionBridge({
      getPolicy: () => ({ strategy: "wait", timeoutSecs: 300 }),
      hasChannels: () => true,
      interrupt: () => {},
    });
  }
  async function waitFor(fn: () => boolean, ms = 1000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("waitFor timed out");
  }

  it("seed re-presents an unanswered approval hold through the gate; allow runs the tool", async () => {
    const sessionId = uniqueId("ws-appr-allow");
    const id = "call_ws_appr";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
    ]);
    const bridge = makeBridge();
    const env = await makeHarness(sessionId, bridge.inputFor(sessionId) as never);
    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    const continued = { n: 0 };
    const { reg } = fakeRegistry(env.agent, continued);

    seedResumedQuestions(bridge, reg, sessionId, pendingQuestions);
    await waitFor(() => bridge.hasPending(sessionId));
    expect(await bridge.answer(sessionId, { approve: "allow once" })).toBe(true);
    await waitFor(() => env.bashTool.executeCount === 1);
    await waitFor(() => continued.n === 1);

    const results = toolMessages(env.agent, id);
    expect(results).toHaveLength(1);
    expect(resultView(results[0]!).status).toBe("success");
    expect(resultView(results[0]!).output).toContain("ran-bash");
  });

  it("dismiss closes an approval hold honestly without allowing or executing it", async () => {
    const sessionId = uniqueId("ws-appr-dismiss");
    const id = "call_ws_dismiss";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
    ]);
    const bridge = makeBridge();
    const env = await makeHarness(sessionId, bridge.inputFor(sessionId) as never);
    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    const continued = { n: 0 };
    const { reg } = fakeRegistry(env.agent, continued);

    seedResumedQuestions(bridge, reg, sessionId, pendingQuestions);
    dismissResumedQuestions(bridge, reg, sessionId);
    await waitFor(() => toolMessages(env.agent, id).length === 1);
    await new Promise((r) => setTimeout(r, 20));

    expect(env.bashTool.executeCount).toBe(0);
    expect(continued.n).toBe(0);
    const view = resultView(toolMessages(env.agent, id)[0]!);
    expect(view.status).toBe("error");
    expect(view.output.toLowerCase()).toContain("unanswered");
    expect(view.output).not.toContain("allow once");
  });

  it("dismiss releases a live resumed approval prompt as unanswered and never executes", async () => {
    const sessionId = uniqueId("ws-appr-live-dismiss");
    const id = "call_ws_live_dismiss";
    writeLog(sessionId, [
      { source: LOG_SOURCE.INPUT, content: "run", origin: "user" },
      { source: LOG_SOURCE.LLM, content: "", origin: "model", tool_calls: [toolCall(id)] },
      { source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: id, content: APPROVAL_QUESTIONS, hold_kind: "approval" },
    ]);
    const bridge = makeBridge();
    const env = await makeHarness(sessionId, bridge.inputFor(sessionId) as never);
    const { pendingQuestions } = await restoreSessionIntoAgent(env.agent, sessionId);
    const continued = { n: 0 };
    const { reg } = fakeRegistry(env.agent, continued);

    seedResumedQuestions(bridge, reg, sessionId, pendingQuestions);
    await waitFor(() => bridge.hasPending(sessionId));
    dismissResumedQuestions(bridge, reg, sessionId);
    await waitFor(() => toolMessages(env.agent, id).length === 1);

    expect(env.bashTool.executeCount).toBe(0);
    expect(continued.n).toBe(0);
    const view = resultView(toolMessages(env.agent, id)[0]!);
    expect(view.status).toBe("error");
    expect(view.output).toContain("blocked");
    expect(view.output.toLowerCase()).toContain("unanswered");
  });
});
