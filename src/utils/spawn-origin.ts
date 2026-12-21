export const SPAWN_MARKER_SOURCE = "session_marker";

export interface SpawnOriginFields {
  source?: unknown;
  origin_kind?: unknown;
  task?: unknown;
  slot?: unknown;
  session_id?: unknown;
  ts?: unknown;
  entryIndex?: unknown;
}

/** Stable identity shared by live and replayed spawn-origin notices. */
export function spawnOriginKey(entry: SpawnOriginFields): string | undefined {
  if (typeof entry.session_id !== "string" || entry.session_id === "") return undefined;
  if (typeof entry.ts === "string" && entry.ts !== "") return `${entry.session_id}:${entry.ts}`;
  if (typeof entry.entryIndex === "number" && Number.isSafeInteger(entry.entryIndex)) {
    return `${entry.session_id}:${entry.entryIndex}`;
  }
  return undefined;
}

export interface SpawnMarkerFields extends SpawnOriginFields {
  session_id: string;
  source: string;
  origin_kind: string;
  task: string;
  slot: string;
  slot_ms: number;
}

/** Validate the durable marker shape and its owning session at a view boundary. */
export function isSpawnMarkerEntry(value: unknown, sessionId: string): value is SpawnMarkerFields {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<SpawnMarkerFields>;
  return (
    entry.session_id === sessionId &&
    entry.source === SPAWN_MARKER_SOURCE &&
    typeof entry.origin_kind === "string" &&
    typeof entry.task === "string" &&
    typeof entry.slot === "string" &&
    typeof entry.slot_ms === "number" &&
    Number.isFinite(entry.slot_ms)
  );
}

/** Shared human-facing wording for a durable spawn-origin row. */
export function spawnOriginText(entry: SpawnOriginFields): string {
  const kind = typeof entry.origin_kind === "string" && entry.origin_kind !== "" ? entry.origin_kind : "spawn";
  const task = typeof entry.task === "string" && entry.task !== "" ? entry.task : null;
  const stamp = typeof entry.slot === "string" && entry.slot !== "" ? entry.slot : null;
  return (
    `This session was started by ${kind}` +
    (task !== null ? ` -- task "${task}"` : "") +
    (stamp !== null ? ` @ ${stamp}` : "")
  );
}
