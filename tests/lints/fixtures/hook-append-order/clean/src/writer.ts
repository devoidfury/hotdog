// Compliant shapes mirrored from src/extensions/session-log/index.ts. Each
// exemption carries the load-bearing rule in the quoted AGENTS.md text.
declare function queuedAppend(
  sessionId: string,
  logPath: string,
  line: string,
  source: string,
  dispatchSeq?: number,
): Promise<void>;
declare function queuedFsyncAppend(
  sessionId: string,
  logPath: string,
  line: string,
  source: string,
  dispatchSeq?: number,
): Promise<void>;
declare function mirror(what: string): Promise<void>;

const HOOKS = { A: "a", B: "b", C: "c", D: "d" } as const;

export const hooks = {
  // Exempt: the enqueue IS the awaited call; the suspension lands after it.
  [HOOKS.A]: async (payload: { path: string }) => {
    await queuedFsyncAppend("s", payload.path, "l\n", "x");
    await mirror("post-commit index: suspension AFTER the enqueue");
  },

  // Exempt (TURN_START shape): awaits live in early-return guards only;
  // the path reaching the enqueue never suspends first.
  [HOOKS.B]: async (payload: { path: string; turn: number; ok: boolean }) => {
    const promptWrite = recordPrompt(payload.path);
    if (payload.turn !== 1) {
      if (promptWrite) await promptWrite;
      return;
    }
    if (!payload.ok) {
      if (promptWrite) await promptWrite;
      return;
    }
    await queuedFsyncAppend("s", payload.path, "t\n", "turn", 1);
    if (promptWrite) await promptWrite;
  },

  // Exempt (appendMessageEntry shape): ternary of enqueues under one await.
  [HOOKS.C]: async (payload: { path: string; hard: boolean }) => {
    await (payload.hard
      ? queuedFsyncAppend("s", payload.path, "h\n", "x")
      : queuedAppend("s", payload.path, "s\n", "x"));
  },

  // Exempt (CONTEXT_REWOUND shape): atomic block enqueued synchronously,
  // awaits after every enqueue.
  [HOOKS.D]: async (payload: { path: string }) => {
    let done = queuedAppend("s", payload.path, "1\n", "x");
    done = appendMsg(payload.path, true);
    await done;
    await mirror("tail");
  },
};

/** Helpers reach their enqueue synchronously. */
const recordPrompt = (path: string): Promise<void> | undefined => {
  return queuedAppend("s", path, "p\n", "prompt");
};

const appendMsg = async (path: string, tail: boolean): Promise<void> => {
  await (tail ? queuedFsyncAppend("s", path, "m\n", "msg") : queuedAppend("s", path, "m\n", "msg"));
};
