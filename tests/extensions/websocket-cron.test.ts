// The cron panel over the websocket (C2S cronOps -> S2C cronListed). The
// handler is a thin delegate onto the CronService the cron tool uses, resolved
// through CRON_SERVICE -- these pin the delegation, the post-op list and the
// honest refusals, not the store semantics.

import { describe, it, expect, afterEach, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWsServer } from "@extensions/websocket/server.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { CronStore } from "@experimental/cron/store.ts";
import { CronService } from "@experimental/cron/scheduler.ts";
import { cronPanelService } from "@experimental/cron/index.ts";
import { CRON_SERVICE } from "@extensions/websocket/cron.ts";
import { createWsMockCore, createWsMockAgentFactory, createWsMockWs, waitForMessage, waitForMessageOf } from "../mocks/websocket.ts";

type MockWs = ReturnType<typeof createWsMockWs>;
const roots: string[] = [];

async function makeService(): Promise<CronService> {
  const root = await mkdtemp(join(tmpdir(), "hotdog-ws-cron-"));
  roots.push(root);
  return new CronService({ store: new CronStore({ root }), catchupMs: 86_400_000, fire: () => true });
}

/** The cron reply for one op: the handler is async, so wait for the frame. */
function reply(ws: MockWs, requestId: number): Promise<any> {
  return waitForMessageOf(ws, (m) => m.type === S2C.CRON_LISTED && m.requestId === requestId, "cron reply");
}

afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

describe("C2S cronOps", () => {
  let wsServer: ReturnType<typeof createWsServer> | null = null;

  afterEach(() => {
    wsServer?.stopCleanupLoop();
    wsServer = null;
  });

  async function open(service: CronService, activeSessionId?: string): Promise<MockWs> {
    const core = createWsMockCore();
    core.services.register(CRON_SERVICE, cronPanelService(service));
    wsServer = createWsServer(core, { buildAgent: createWsMockAgentFactory() });
    const ws = createWsMockWs();
    wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    // After the upgrade AND its async attach burst, which rebinds activeSessionId.
    await new Promise((r) => setTimeout(r, 10));
    ws.activeSessionId = activeSessionId;
    return ws;
  }

  it("lists the store, then schedules and deletes through the same service", async () => {
    const service = await makeService();
    const ws = await open(service, "s-web");

    wsServer!.onMessage(ws, JSON.stringify({ type: C2S.CRON_OPS, op: "list", requestId: 1 }));
    expect(await reply(ws, 1)).toMatchObject({ type: S2C.CRON_LISTED, requestId: 1, tasks: [] });

    wsServer!.onMessage(
      ws,
      JSON.stringify({
      type: C2S.CRON_OPS,
      op: "add",
      requestId: 2,
      name: "n",
      expr: "0 9 * * *",
      prompt: "p",
      profile: "fixer",
    }),
    );
    const added = await reply(ws, 2);
    expect(added.error).toBeUndefined();
    expect(added.tasks).toHaveLength(1);
    expect(added.tasks[0]).toMatchObject({ id: "n", expr: "0 9 * * *", profile: "fixer", lastRun: null });
    expect(service.get("n")?.prompt).toBe("p");

    wsServer!.onMessage(ws, JSON.stringify({ type: C2S.CRON_OPS, op: "delete", requestId: 3, name: "n" }));
    expect((await reply(ws, 3)).tasks).toEqual([]);
  });

  it("an add with recurring false lands as a one-shot in the store", async () => {
    const service = await makeService();
    const ws = await open(service);

    wsServer!.onMessage(
      ws,
      JSON.stringify({ type: C2S.CRON_OPS, op: "add", requestId: 1, name: "once", expr: "@daily", prompt: "p", recurring: false }),
    );
    const added = await reply(ws, 1);
    expect(added.error).toBeUndefined();
    expect(added.tasks[0]).toMatchObject({ id: "once", recurring: false });
    expect(service.get("once")?.recurring).toBe(false);

    // Absent recurring still defaults to recurring.
    wsServer!.onMessage(
      ws,
      JSON.stringify({ type: C2S.CRON_OPS, op: "add", requestId: 2, name: "rep", expr: "@daily", prompt: "p" }),
    );
    expect((await reply(ws, 2)).tasks[1]).toMatchObject({ id: "rep", recurring: true });
  });

  it("rejects a non-boolean recurring value instead of making the task recurring", async () => {
    const service = await makeService();
    const ws = await open(service);

    wsServer!.onMessage(
      ws,
      JSON.stringify({ type: C2S.CRON_OPS, op: "add", requestId: 1, name: "bad", expr: "@daily", prompt: "p", recurring: "false" }),
    );
    const added = await reply(ws, 1);
    expect(added.error).toBe("The recurring field must be a boolean.");
    expect(added.tasks).toEqual([]);
    expect(service.get("bad")).toBeNull();
  });

  it("refuses an incomplete add, an unknown name and an unknown op, each with the unchanged list", async () => {
    const service = await makeService();
    const ws = await open(service);

    wsServer!.onMessage(
      ws,
      JSON.stringify({ type: C2S.CRON_OPS, op: "add", requestId: 1, name: "n", expr: "0 9 * * *", prompt: "" }),
    );
    expect(await reply(ws, 1)).toMatchObject({ error: "Name, expression and prompt are all required.", tasks: [] });

    wsServer!.onMessage(ws, JSON.stringify({ type: C2S.CRON_OPS, op: "delete", requestId: 2, name: "ghost" }));
    expect((await reply(ws, 2)).error).toBe("No task named 'ghost'.");

    wsServer!.onMessage(ws, JSON.stringify({ type: C2S.CRON_OPS, op: "nope", requestId: 3 }));
    expect((await reply(ws, 3)).error).toBe("Unknown cron op: nope");
  });

  it("answers honestly when the cron extension is not loaded", async () => {
    const core = createWsMockCore();
    wsServer = createWsServer(core, { buildAgent: createWsMockAgentFactory() });
    const ws = createWsMockWs();
    wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    wsServer.onMessage(ws, JSON.stringify({ type: C2S.CRON_OPS, op: "list", requestId: 7 }));
    expect(await reply(ws, 7)).toMatchObject({ type: S2C.CRON_LISTED, requestId: 7, error: "The cron extension is not loaded." });
  });
});

describe("authOk cron capability", () => {
  let wsServer: ReturnType<typeof createWsServer> | null = null;

  afterEach(() => {
    wsServer?.stopCleanupLoop();
    wsServer = null;
  });

  async function authOk(service: CronService | null): Promise<Record<string, unknown>> {
    const core = createWsMockCore();
    if (service) core.services.register(CRON_SERVICE, cronPanelService(service));
    wsServer = createWsServer(core, {
      buildAgent: createWsMockAgentFactory(),
      auth: { validateToken: (t: string) => t === "good" } as never,
    });
    const ws = createWsMockWs();
    wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "good" }));
    return (await waitForMessage(ws, S2C.AUTH_OK)) as Record<string, unknown>;
  }

  it("attests cron: true when the provider is registered", async () => {
    expect((await authOk(await makeService())).cron).toBe(true);
  });

  it("omits the flag when it is not", async () => {
    expect(Object.hasOwn(await authOk(null), "cron")).toBe(false);
  });
});
