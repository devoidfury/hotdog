// Sub-session boundaries: the pure FULL-log scan that cuts a session log into
// the runs a context boundary separates. A RESET delimits (the marker belongs
// to neither side); a compaction checkpoint LEADS the context it replaced; a
// compaction marker WITHOUT `checkpoint: true` is inline audit and cuts
// nothing. The coordinate is the full-log entry index -- the same
// append-only space the image stubs and the replay cursor live in -- so a
// start stays valid as the session grows.

import { describe, it, expect } from "bun:test";
import { LOG_SOURCE, subSessionStarts, type LogEntry } from "@core/session/session-log.ts";

const at = (source: LogEntry["source"], extra: Record<string, unknown> = {}): LogEntry => ({
  ts: "2024-01-01T00:00:00Z",
  session_id: "s",
  source,
  content: "",
  ...extra,
});

/** The owner's fixture: two RESET-delimited epochs with a checkpoint
 *  compaction in the middle of the first one, plus a non-checkpoint
 *  compaction marker that must NOT cut. */
const FIXTURE: LogEntry[] = [
  at(LOG_SOURCE.SESSION_START), // 0
  at(LOG_SOURCE.INPUT, { content: "old-1" }), // 1  sub-session A
  at(LOG_SOURCE.LLM, { content: "a-1" }), // 2
  at(LOG_SOURCE.COMPACTION, { checkpoint: true }), // 3  BOUNDARY (leads B)
  at(LOG_SOURCE.COMPACTION, { content: "audit only" }), // 4  NOT a boundary
  at(LOG_SOURCE.INPUT, { content: "old-2" }), // 5
  at(LOG_SOURCE.LLM, { content: "a-2" }), // 6
  at(LOG_SOURCE.RESET), // 7  BOUNDARY (C starts at 8)
  at(LOG_SOURCE.INPUT, { content: "new-1" }), // 8
  at(LOG_SOURCE.LLM, { content: "a-3" }), // 9
];

describe("subSessionStarts", () => {
  it("an empty log is one sub-session starting at 0", () => {
    expect(subSessionStarts([])).toEqual([0]);
  });

  it("a log with no boundary is one sub-session starting at 0", () => {
    expect(subSessionStarts([at(LOG_SOURCE.INPUT), at(LOG_SOURCE.LLM)])).toEqual([0]);
  });

  it("the fixture cuts at the checkpoint (3) and the RESET (8)", () => {
    expect(subSessionStarts(FIXTURE)).toEqual([0, 3, 8]);
  });

  it("a checkpoint marker LEADS its sub-session (the marker is the first entry)", () => {
    const starts = subSessionStarts(FIXTURE);
    expect(FIXTURE[starts[1]!]!.source).toBe(LOG_SOURCE.COMPACTION);
    expect(FIXTURE[starts[1]!]!.checkpoint).toBe(true);
  });

  it("a RESET DELIMITS: its sub-session starts BELOW it, never on it", () => {
    const starts = subSessionStarts(FIXTURE);
    expect(FIXTURE[starts[2]!]!.source).toBe(LOG_SOURCE.INPUT);
    for (const start of starts) expect(FIXTURE[start]!.source).not.toBe(LOG_SOURCE.RESET);
  });

  it("a compaction marker without checkpoint: true cuts nothing", () => {
    const log = [at(LOG_SOURCE.INPUT), at(LOG_SOURCE.COMPACTION, { content: "audit" }), at(LOG_SOURCE.LLM)];
    expect(subSessionStarts(log)).toEqual([0]);
  });

  it("checkpoint: false and checkpoint: 'yes' are not checkpoints (strict true only)", () => {
    const log = [
      at(LOG_SOURCE.INPUT),
      at(LOG_SOURCE.COMPACTION, { checkpoint: false }),
      at(LOG_SOURCE.COMPACTION, { checkpoint: "yes" }),
      at(LOG_SOURCE.LLM),
    ];
    expect(subSessionStarts(log)).toEqual([0]);
  });

  it("every checkpoint is a boundary, not only the last one", () => {
    // Only the LAST checkpoint truncates the replay view (context), but every
    // checkpoint cut the context when it was written, so every one separates
    // a sub-session for viewing.
    const log = [
      at(LOG_SOURCE.INPUT),
      at(LOG_SOURCE.COMPACTION, { checkpoint: true }),
      at(LOG_SOURCE.LLM),
      at(LOG_SOURCE.COMPACTION, { checkpoint: true }),
      at(LOG_SOURCE.LLM),
    ];
    expect(subSessionStarts(log)).toEqual([0, 1, 3]);
  });

  it("a trailing RESET opens no empty sub-session", () => {
    expect(subSessionStarts([at(LOG_SOURCE.INPUT), at(LOG_SOURCE.RESET)])).toEqual([0]);
  });

  it("a RESET immediately followed by a checkpoint cuts once, not twice", () => {
    expect(subSessionStarts([at(LOG_SOURCE.INPUT), at(LOG_SOURCE.RESET), at(LOG_SOURCE.COMPACTION, { checkpoint: true })])).toEqual([0, 2]);
  });

  it("starts are strictly increasing and inside the log", () => {
    const starts = subSessionStarts(FIXTURE);
    for (let i = 1; i < starts.length; i++) expect(starts[i]!).toBeGreaterThan(starts[i - 1]!);
    expect(starts[starts.length - 1]!).toBeLessThan(FIXTURE.length);
  });
});