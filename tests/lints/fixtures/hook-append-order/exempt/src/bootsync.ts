// Exempt (documented ceiling): an enqueue OUTSIDE any function region is
// module bootstrap, not hook-dispatch ordering.
declare function queuedAppend(
  sessionId: string,
  logPath: string,
  line: string,
  source: string,
  dispatchSeq?: number,
): Promise<void>;

queuedAppend("boot", "/tmp/boot.jsonl", "boot\n", "boot");
