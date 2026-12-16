// Tests for the question tool — no-input (non-interactive) path and the
// mounted-input path (interactive semantics are covered by the
// run-cancellation block below and by the UI input tests).

import { describe, it, expect, beforeEach } from "bun:test";
import { QuestionTool, create } from "@extensions/question-tool/index.ts";
import { markAnswersFollowup, markAnswersUnanswered } from "@core/context/input.ts";
import type { CoreContext, ToolContext } from "@core/extensions/types.ts";

describe("QuestionTool", () => {
  let tool: QuestionTool;

  beforeEach(() => {
    tool = new QuestionTool();
  });

  describe("toToolDef", () => {
    it("has correct name and description", () => {
      const def = tool.toToolDef();
      expect(def.function.name).toBe("question");
      expect(def.function.description).toContain("Ask the user");
    });

    it("requires questions parameter", () => {
      const def = tool.toToolDef();
      expect(def.function.parameters.required).toContain("questions");
    });

    it("defines question item schema with key and prompt", () => {
      const def = tool.toToolDef();
      const questionsParam = (def.function.parameters.properties as Record<string, unknown>).questions as { items: { properties: Record<string, { type: string }>; required: string[] } };
      const props = questionsParam.items.properties;
      expect(props.key).toEqual(expect.objectContaining({ type: "string" }));
      expect(props.prompt).toEqual(expect.objectContaining({ type: "string" }));
      expect(props.options).toEqual(expect.objectContaining({ type: "array" }));
      expect(props.required).toEqual(expect.objectContaining({ type: "boolean" }));
      expect(props.default).toEqual(expect.objectContaining({ type: "string" }));
      expect(props.allow_other).toEqual(expect.objectContaining({ type: "boolean" }));
      // key is optional (auto-generated from the prompt); only prompt is required
      expect(questionsParam.items.required).toEqual(["prompt"]);
    });
  });


  describe("execute - no input mounted (one-shot / piped / CI)", () => {
    const payload = JSON.stringify({
      questions: [
        { key: "name", prompt: "Name?", default: "Anonymous" },
        { key: "notes", prompt: "Notes?", default: "None" },
      ],
    });

    it("fails with guidance instead of phantom defaults", async () => {
      const result = await tool.execute(payload, null!);
      expect(result.success).toBe(false);
      expect(result.error).toContain("non-interactive");
      expect(result.hint).toContain("sensible default");
    });

    it("does not emit a QUESTION event for a question no UI can show", async () => {
      const events: string[] = [];
      const ctx = {
        get: (key: string) =>
          key === "agent" ? { emitOutput: (t: string) => events.push(t) } : undefined,
      } as unknown as ToolContext;
      await tool.execute(payload, ctx);
      expect(events).not.toContain("question");
    });

    it("rejects empty questions array", async () => {
      const input = JSON.stringify({ questions: [] });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
      expect(result.error).toContain("At least one question");
    });

    it("rejects invalid JSON", async () => {
      const result = await tool.execute("not json", null!);
      expect(result.success).toBe(false);
    });

    it("rejects empty key", async () => {
      const input = JSON.stringify({
        questions: [{ key: "", prompt: "Q?" }],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
      expect(result.error).toContain("key cannot be empty");
    });

    it("rejects missing prompt", async () => {
      const input = JSON.stringify({
        questions: [{ key: "a" }],
      });
      const result = await tool.execute(input, null!);
      expect(result.success).toBe(false);
      expect(result.error).toContain("missing a prompt");
    });
  });

  describe("execute - mounted input", () => {
    function makeCtx(input: unknown, agent?: unknown): ToolContext {
      const values: Record<string, unknown> = {};
      if (input !== undefined) values.input = input;
      if (agent !== undefined) values.agent = agent;
      return { get: (key: string) => values[key] } as unknown as ToolContext;
    }

    it("handles field alias: question -> prompt", async () => {
      const input = {
        isInteractive: () => true,
        collectAnswers: async () => ({ choice: "A" }),
      };
      const result = await tool.execute(
        JSON.stringify({
          questions: [{ key: "choice", question: "Which one?", choices: ["A", "B"] }],
        }),
        makeCtx(input),
      );
      expect(result.success).toBe(true);
    });

    it("generates key from prompt when missing", async () => {
      let seen: Array<Record<string, unknown>> = [];
      const input = {
        isInteractive: () => true,
        collectAnswers: (qs: Array<Record<string, unknown>>) => {
          seen = qs;
          return Promise.resolve({ what_is_your_name: "Tom" });
        },
      };
      const result = await tool.execute(
        JSON.stringify({ questions: [{ prompt: "What is your name?" }] }),
        makeCtx(input),
      );
      expect(result.success).toBe(true);
      const output = JSON.parse(result.output);
      expect("what_is_your_name" in output).toBe(true);
      // Normalization happens before collection, not in the answers.
      expect(seen[0]?.key).toBe("what_is_your_name");
    });

    it("includes metadata entries", async () => {
      const input = {
        isInteractive: () => true,
        collectAnswers: async () => ({ a: "yes" }),
      };
      const result = await tool.execute(
        JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] }),
        makeCtx(input),
      );
      expect(result.success).toBe(true);
      expect(result.metadata!.get("mode")).toBe("interactive");
      expect(result.metadata!.get("questions_asked")).toBe("1");
      expect(result.metadata!.get("questions_answered")).toBe("1");
    });

    it("labels a followup-marked answer honestly even while a watcher is attached", async () => {
      // Worker-row grammar (B3 carry, fixed in B4): the delegating manager's
      // task_followup answered the held question and the bridge stamped the
      // followup marker. isInteractive() is channel-driven, so plain "interactive"
      // would claim a human at a channel that never answered.
      const input = {
        isInteractive: () => true,
        collectAnswers: async () => markAnswersFollowup({ a: "manager answer" }),
      };
      const result = await tool.execute(
        JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] }),
        makeCtx(input),
      );
      expect(result.success).toBe(true);
      expect(result.metadata!.get("mode")).toBe("followup-answer");
      expect(result.metadata!.get("questions_answered")).toBe("1");
      // The marker is symbol-keyed/non-enumerable: the answer JSON stays clean.
      expect(JSON.parse(result.output)).toEqual({ a: "manager answer" });
    });

    it("carries the toolCallId from the tool context on the question event", async () => {
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      const input = {
        isInteractive: () => true,
        collectAnswers: async () => ({ a: "yes" }),
      };
      const agent = {
        emitOutput: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
      };
      const values: Record<string, unknown> = { input, agent, toolCallId: "call_42" };
      const ctx = { get: (key: string) => values[key] } as unknown as ToolContext;
      await tool.execute(JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] }), ctx);
      const ev = events.find((e) => e.type === "question");
      expect(ev).toBeDefined();
      expect(ev!.data.toolCallId).toBe("call_42");
      // Ordinary question-tool asks carry no hold kind (old-compatible).
      expect(ev!.data).not.toHaveProperty("holdKind");
    });

    it("defers to a mounted bridge even when it reports non-interactive", async () => {
      // The websocket bridge reports isInteractive() from hasChannels() and
      // owns the wait/timeout strategy: no channel connected right now still
      // means "hold and wait", so a mounted input is never bounced.
      const input = {
        isInteractive: () => false,
        collectAnswers: async () => ({ a: "bridge answer" }),
      };
      const result = await tool.execute(
        JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] }),
        makeCtx(input),
      );
      expect(result.success).toBe(true);
      const output = JSON.parse(result.output);
      expect(output.a).toBe("bridge answer");
      expect(result.metadata!.get("mode")).toBe("non-interactive");
    });
  });
});

// ── execute - run cancellation (abort during a pending prompt) ─────────────

describe("execute - run cancellation", () => {
  let tool: QuestionTool;

  const payload = JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] });

  beforeEach(() => {
    tool = new QuestionTool();
  });

  /** Poll a condition until true (deterministic replacement for fixed sleeps). */
  async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** Fake interactive input whose collectAnswers never resolves on its own. */
  function makeHangingInput() {
    let resolveCollect: (a: Record<string, string>) => void = () => {};
    const collectPromise = new Promise<Record<string, string>>((r) => {
      resolveCollect = r;
    });
    let calls = 0;
    let lastSignal: AbortSignal | null | undefined;
    const input = {
      isInteractive: () => true,
      collectAnswers: (_q: unknown, signal?: AbortSignal | null) => {
        calls++;
        lastSignal = signal;
        return collectPromise;
      },
    };
    return {
      input,
      collectPromise,
      resolveCollect,
      get calls() { return calls; },
      get lastSignal() { return lastSignal; },
    };
  }

  function makeCtx(agent: Record<string, unknown> | null, input: unknown): ToolContext {
    const values: Record<string, unknown> = {};
    if (agent) values.agent = agent;
    if (input) values.input = input;
    return { get: (key: string) => values[key] } as unknown as ToolContext;
  }

  it("returns a cancelled error when the run aborts during collectAnswers", async () => {
    const controller = new AbortController();
    const hanging = makeHangingInput();
    const agent = { emitOutput: () => {}, runAbortController: controller };

    const pending = tool.execute(payload, makeCtx(agent, hanging.input));
    // Abort only after the prompt is actually pending (not before it).
    await waitFor(() => hanging.calls > 0);
    controller.abort();

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    // The run's signal must reach the input: it is what makes the
    // interactive input bail out of its prompt loop and release readline.
    expect(hanging.lastSignal).toBe(controller.signal);

    // A late answer must not surface: resolve the dangling prompt and let
    // microtasks drain; nothing may throw (it is swallowed fire-and-forget).
    hanging.resolveCollect({ a: "late answer" });
    await new Promise((r) => setTimeout(r, 10));
  });

  it("removes the abort listener when the prompt resolves normally", async () => {
    const abortListeners: Array<() => void> = [];
    const signal = {
      aborted: false,
      addEventListener: (_t: string, cb: () => void) => { abortListeners.push(cb); },
      removeEventListener: (_t: string, cb: () => void) => {
        const i = abortListeners.indexOf(cb);
        if (i >= 0) abortListeners.splice(i, 1);
      },
    };
    const input = {
      isInteractive: () => true,
      collectAnswers: async () => ({ a: "yes" }),
    };
    const agent = { emitOutput: () => {}, runAbortController: { signal } };

    const result = await tool.execute(payload, makeCtx(agent, input));
    expect(result.success).toBe(true);
    const output = JSON.parse(result.output);
    expect(output.a).toBe("yes");
    expect(result.metadata!.get("mode")).toBe("interactive");
    // The listener must be gone in finally, or it would fire on the NEXT run.
    expect(abortListeners.length).toBe(0);
  });

  it("removes the abort listener and drops the late answer on cancellation", async () => {
    const abortListeners: Array<() => void> = [];
    const signal = {
      aborted: false,
      addEventListener: (_t: string, cb: () => void) => { abortListeners.push(cb); },
      removeEventListener: (_t: string, cb: () => void) => {
        const i = abortListeners.indexOf(cb);
        if (i >= 0) abortListeners.splice(i, 1);
      },
    };
    const hanging = makeHangingInput();
    const agent = { emitOutput: () => {}, runAbortController: { signal } };

    const pending = tool.execute(payload, makeCtx(agent, hanging.input));
    await waitFor(() => hanging.calls > 0);
    for (const cb of [...abortListeners]) cb();
    signal.aborted = true;

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(abortListeners.length).toBe(0);

    hanging.resolveCollect({ a: "late" });
    await new Promise((r) => setTimeout(r, 10));
  });

  it("cancels immediately when the run is already aborted before the prompt", async () => {
    const controller = new AbortController();
    controller.abort();
    const hanging = makeHangingInput();
    const agent = { emitOutput: () => {}, runAbortController: controller };

    const result = await tool.execute(payload, makeCtx(agent, hanging.input));
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(hanging.calls).toBe(0); // the prompt never started
  });

  it("still returns answers when the run signal never aborts", async () => {
    const controller = new AbortController();
    const input = {
      isInteractive: () => true,
      collectAnswers: async () => ({ a: "yes" }),
    };
    const agent = { emitOutput: () => {}, runAbortController: controller };

    const result = await tool.execute(payload, makeCtx(agent, input));
    expect(result.success).toBe(true);
    const output = JSON.parse(result.output);
    expect(output.a).toBe("yes");
    expect(result.metadata!.get("mode")).toBe("interactive");
  });

  it("ignores a missing agent (standalone callers) and keeps the old path", async () => {
    const hanging = makeHangingInput();
    const pending = tool.execute(payload, makeCtx(null, hanging.input));
    // No agent, no signal: the promise is awaited normally.
    hanging.resolveCollect({ a: "no-agent" });
    const result = await pending;
    expect(result.success).toBe(true);
    const output = JSON.parse(result.output);
    expect(output.a).toBe("no-agent");
    // No agent, no signal: the input gets null (its legacy path).
    expect(hanging.lastSignal).toBeNull();
  });

  // ── Q-CANCEL-1: the interrupt seam is the run-lifetime ctx signal ──────
  // interrupt() -> agent.cancel() aborts #runAbort, which the executor wires
  // onto the tool ctx as "abortSignal"; while tools run the per-iteration
  // runAbortController is null (nulled in the LLM-call finally). If the tool
  // read only the controller, collectAnswers got a null signal and the held
  // question swallowed the next line after Ctrl-C.

  function makeCtxWithAbortSignal(
    agent: Record<string, unknown> | null,
    input: unknown,
    abortSignal: AbortSignal,
  ): ToolContext {
    const values: Record<string, unknown> = { abortSignal };
    if (agent) values.agent = agent;
    if (input) values.input = input;
    return { get: (key: string) => values[key] } as unknown as ToolContext;
  }

  it("Q-CANCEL-1: the ctx run-lifetime signal reaches collectAnswers when the per-iteration controller is null", async () => {
    const controller = new AbortController();
    const hanging = makeHangingInput();
    // The live shape while a tool runs: controller null, ctx carries the run signal.
    const agent = { emitOutput: () => {}, runAbortController: null };

    const pending = tool.execute(payload, makeCtxWithAbortSignal(agent, hanging.input, controller.signal));
    await waitFor(() => hanging.calls > 0);
    expect(hanging.lastSignal).toBe(controller.signal);

    controller.abort(); // the interrupt
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    // The dangling prompt resolves late and must stay swallowed.
    hanging.resolveCollect({ a: "late" });
    await new Promise((r) => setTimeout(r, 10));
  });

  it("Q-CANCEL-1: the ctx signal wins over a stale per-iteration controller", async () => {
    const runController = new AbortController(); // on the ctx: the interrupt fires here
    const stale = new AbortController(); // per-iteration leftover, never fires after tool start
    const hanging = makeHangingInput();
    const agent = { emitOutput: () => {}, runAbortController: stale };

    const pending = tool.execute(payload, makeCtxWithAbortSignal(agent, hanging.input, runController.signal));
    await waitFor(() => hanging.calls > 0);
    expect(hanging.lastSignal).toBe(runController.signal);

    runController.abort();
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
  });
});

// ── execute - agent-level abort (task interrupt) ───────────────────────────
// The run controller is per-iteration; a task interrupt fires only the
// agent-level signal. The wait must honor both, or an interrupted worker
// sits in its question forever, still "running".

describe("execute - agent-level abort (task interrupt)", () => {
  let tool: QuestionTool;

  const payload = JSON.stringify({ questions: [{ key: "a", prompt: "Q?" }] });

  beforeEach(() => {
    tool = new QuestionTool();
  });

  async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  function makeHangingInput() {
    let resolveCollect: (a: Record<string, string>) => void = () => {};
    const collectPromise = new Promise<Record<string, string>>((r) => {
      resolveCollect = r;
    });
    let calls = 0;
    const input = {
      isInteractive: () => true,
      collectAnswers: () => { calls += 1; return collectPromise; },
    };
    return { input, collectPromise, resolveCollect, get calls() { return calls; } };
  }

  function makeCtx(agent: Record<string, unknown>, input: unknown): ToolContext {
    const values: Record<string, unknown> = { agent, input };
    return { get: (key: string) => values[key] } as unknown as ToolContext;
  }

  it("cancels when the agent-level signal aborts while the run signal does not", async () => {
    const run = new AbortController();
    const agentLevel = new AbortController();
    const hanging = makeHangingInput();
    const agent = {
      emitOutput: () => {},
      runAbortController: run,
      abortSignal: agentLevel.signal,
    };

    const pending = tool.execute(payload, makeCtx(agent, hanging.input));
    await waitFor(() => hanging.calls > 0);
    agentLevel.abort();

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(run.signal.aborted).toBe(false); // only the agent-level source fired

    // A late answer must not surface.
    hanging.resolveCollect({ a: "late answer" });
    await new Promise((r) => setTimeout(r, 10));
  });

  it("cancels immediately when the agent-level signal is already aborted", async () => {
    const agentLevel = new AbortController();
    agentLevel.abort();
    const hanging = makeHangingInput();
    const agent = { emitOutput: () => {}, abortSignal: agentLevel.signal };

    const result = await tool.execute(payload, makeCtx(agent, hanging.input));
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(hanging.calls).toBe(0); // the prompt never started
  });
});

describe("QuestionTool create() extension", () => {
  it("returns extension with tools:register hook", async () => {
    const ext = create({} as CoreContext);
    expect(ext).toBeDefined();
    expect(ext.hooks).toBeDefined();
    expect(ext.hooks!['tools:register']).toBeDefined();
    expect(ext.QuestionTool).toBe(QuestionTool);
  });

  it("registers question tool via hook", async () => {
    const ext = create({} as CoreContext);
    const registry = { register: (name: string, tool: unknown) => { expect(name).toBe('question'); expect(tool).toBeInstanceOf(QuestionTool); }, getAll: () => [] };
    await (ext.hooks!['tools:register'] as Function)(registry);
  });
});

// ── D10 honesty marker: marked resolutions render mode "unanswered" ────────
// A worker-path resolution (manager-gone release, terminal release) arrives
// with the Symbol-keyed non-enumerable marker on the answers object. The
// tool must say "not answered" with the reason -- never ToolResult.ok of the
// defaults JSON. UNMARKED results (every interactive path, defaults included)
// keep the byte-identical ok-JSON shape.

describe("QuestionTool - unanswered marker (D10)", () => {
  const tool = new QuestionTool();
  function makeCtx(input: unknown): ToolContext {
    const values: Record<string, unknown> = { input };
    return { get: (key: string) => values[key] } as unknown as ToolContext;
  }

  it("renders mode unanswered + honest proceed-text carrying the reason, never the defaults JSON", async () => {
    const input = {
      isInteractive: () => true,
      collectAnswers: async () =>
        markAnswersUnanswered({ path: "fallback" }, "the delegating manager's run was cancelled"),
    };
    const result = await tool.execute(
      JSON.stringify({ questions: [{ key: "path", prompt: "Which path?", default: "fallback" }] }),
      makeCtx(input),
    );
    expect(result.success).toBe(true);
    expect(result.output).toContain("the question was not answered");
    expect(result.output).toContain("the delegating manager's run was cancelled");
    expect(result.output).toContain("proceed without an answer and state the missing assumption");
    expect(result.output).not.toContain("fallback");
    expect(result.metadata!.get("mode")).toBe("unanswered");
    expect(result.metadata!.get("questions_answered")).toBe("0");
  });

  it("an UNMARKED default-resolution (interactive policy) keeps the ok-JSON shape byte-identically", async () => {
    const input = {
      isInteractive: () => true,
      collectAnswers: async () => ({ path: "fallback" }),
    };
    const result = await tool.execute(
      JSON.stringify({ questions: [{ key: "path", prompt: "Which path?", default: "fallback" }] }),
      makeCtx(input),
    );
    expect(result.success).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ path: "fallback" });
    expect(result.metadata!.get("mode")).toBe("interactive");
    expect(result.metadata!.get("questions_answered")).toBe("1");
  });
});
