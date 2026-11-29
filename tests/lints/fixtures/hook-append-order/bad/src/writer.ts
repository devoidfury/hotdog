// PLANTED VIOLATION: write-queue users whose handlers await before their
// enqueue. Two shapes, one violation each:
//   1. direct: mirror awaited first, the fsync enqueue lands second.
//   2. transitive: the enqueue rides a local helper, called after the await.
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

const HOOKS = { CONTEXT_MESSAGE: "context:message", TURN_END: "turn:end" } as const;

export const hooks = {
  [HOOKS.CONTEXT_MESSAGE]: async (payload: { path: string }) => {
    const seq = 1;
    await mirror("index first");
    await queuedFsyncAppend("s", payload.path, "line\n", "input", seq);
  },

  [HOOKS.TURN_END]: async (payload: { path: string }) => {
    await mirror("index first");
    await appendEnd(payload.path);
  },
};

/** The helper itself is compliant (enqueues before its first await). */
const appendEnd = async (path: string): Promise<void> => {
  await queuedAppend("s", path, "end\n", "turn_end");
};
