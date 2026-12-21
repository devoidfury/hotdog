// Cron task panel controls. Thin delegates onto the provider the seam names
// (CRON_SERVICE): no control logic here, no wire shaping here (the provider's
// rows() are already wire-shaped), and no second copy of the store.
//
// One frame family, one reply: every op answers CRON_LISTED with the FULL
// post-op list, so a write refreshes the panel in the same frame that confirms
// it and a refusal carries the unchanged list plus the honest one-liner.

import { S2C, type CronListedWire } from "./protocol.ts";
import { SessionRegistry } from "./session-registry.ts";
import type { RouteContext } from "./route-types.ts";
import { CRON_SERVICE, type CronPanelService } from "./cron.ts";
import { errorText } from "./protocol.ts";

async function reply(
  ctx: RouteContext,
  service: CronPanelService | undefined,
  error: string | undefined,
): Promise<void> {
  const tasks = service ? service.rows() : [];
  const frame: CronListedWire = {
    type: S2C.CRON_LISTED,
    requestId: typeof ctx.msg.requestId === "number" ? ctx.msg.requestId : undefined,
    tasks,
    ...(error !== undefined ? { error } : {}),
  };
  SessionRegistry.sendSafe(ctx.ws, frame);
}

export async function handleCronOps(ctx: RouteContext): Promise<void> {
  const { msg } = ctx;
  // has() before get(): the real ServiceRegistry.get() THROWS when the
  // service is absent, so the not-loaded reply has to be guarded here --
  // a falsy get would never happen and the error would escape to the socket.
  if (!ctx.core.services.has(CRON_SERVICE)) {
    return reply(ctx, undefined, "The cron extension is not loaded.");
  }
  const service = ctx.core.services.get(CRON_SERVICE) as CronPanelService;

  const op = msg.op;
  try {
    if (op === "list") {
      await service.reload();
      return reply(ctx, service, undefined);
    }
    if (op === "delete") {
      const name = typeof msg.name === "string" ? msg.name : "";
      if (!name) return reply(ctx, service, "A task name is required.");
      const removed = await service.remove(name);
      return reply(ctx, service, removed ? undefined : `No task named '${name}'.`);
    }
    if (op === "add") {
      const name = typeof msg.name === "string" ? msg.name.trim() : "";
      const expr = typeof msg.expr === "string" ? msg.expr.trim() : "";
      const prompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
      const profile = typeof msg.profile === "string" ? msg.profile.trim() : "";
      if (!name || !expr || !prompt) return reply(ctx, service, "Name, expression and prompt are all required.");
      if (msg.recurring !== undefined && typeof msg.recurring !== "boolean") {
        return reply(ctx, service, "The recurring field must be a boolean.");
      }
      await service.add({
        expr,
        prompt,
        name,
        recurring: msg.recurring ?? true,
        ...(profile !== "" ? { profile } : {}),
      });
      return reply(ctx, service, undefined);
    }
    return reply(ctx, service, `Unknown cron op: ${String(op)}`);
  } catch (e: unknown) {
    return reply(ctx, service, errorText(e));
  }
}
