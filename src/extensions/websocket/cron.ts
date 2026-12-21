// The cron panel seam: the service-name const plus the provider contract the
// panel handler drives, phrased in UI vocabulary and naming nothing upstream
// (the workspace-status pattern). The provider (the cron extension) declares
// "services": { "cron": [] } in its manifest and registers the adapter on
// HOOKS.SERVICES_REGISTER; the handler has()s before it gets(). The wire rows
// carry PRE-FORMATTED host-local stamps (CronTaskWire): schedules are host
// wall-clock and the webui is often remote, so no browser-side re-derivation.

import type { CronTaskWire } from "./protocol.ts";

/** Service key. The provider declares it in its manifest `services` map;
 *  consumers `has()` before `get()` (get throws when missing). */
export const CRON_SERVICE = "cron";

/** The panel's view of the provider: rows are fully shaped (stamps included),
 *  so the handler is a thin delegate with no wire logic of its own. */
export interface CronPanelService {
  /** Re-read the store when another process wrote it. */
  reload(): Promise<void>;
  /** The full task list, shaped for the wire. */
  rows(): CronTaskWire[];
  /** Remove one task by name. False when no such task. */
  remove(id: string): Promise<boolean>;
  /** Schedule one task; `name`, `profile` and `recurring` are optional
   *  (recurring absent = true). */
  add(input: { expr: string; prompt: string; name?: string; profile?: string; recurring?: boolean }): Promise<void>;
}
