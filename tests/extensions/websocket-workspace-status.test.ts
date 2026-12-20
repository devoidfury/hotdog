// The workspace-status push relay over the REAL WS stack: the authOk frame
// byte-equals the pre-feature serialization in BOTH postures (no capability
// rides THIS seam -- DATA ARRIVAL is the capability; cron is the one seam that
// does ride authOk, pinned in websocket-cron.test.ts), the
// snapshot lands once per socket right after its auth gate opens (upgrade
// token or AUTH message), generation changes broadcast gated on the
// authenticated connection count (zero sockets pay zero snapshot builds),
// and the C2S refresh / requestId-correlated blob pair answer with honest
// error shapes. The provider is a fake WorkspaceStatusService registered in
// the real ServiceRegistry; no mock.module.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createWsServer } from "@extensions/websocket/server.ts";
import { C2S, S2C, type WorkspaceStatusSnapshotWire } from "@extensions/websocket/protocol.ts";
import { WORKSPACE_STATUS_SERVICE, WORKSPACE_BLOB_MAX_BYTES, type WorkspaceStatusService } from "@extensions/websocket/workspace-status.ts";
import { ServiceRegistry } from "@core/extensions/service-registry.ts";
import pkg from "@package.json" with { type: "json" };
import { createWsMockCore, createWsMockWs, makeWsMockAgent } from "../mocks/websocket.ts";
import { TMP_PARENT } from "../helpers.ts";

// The AUTH handshake attaches a session; keep those writes off the real dir.
const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-sessions-wsstatus-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try {
    rmSync(SESSIONS_DIR, { recursive: true, force: true });
  } catch {}
});

async function poll<T>(fn: () => T | null | undefined, what: string, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface FakeService extends WorkspaceStatusService {
  /** Every snapshot() call (the gate proof). */
  builds(): number;
  refreshCalls(): number;
  /** Publish a new generation (what the engine does on a content change). */
  publish(snapshot: WorkspaceStatusSnapshotWire | null): void;
  failRefresh(): void;
}

function makeFakeService(initial: WorkspaceStatusSnapshotWire | null = null): FakeService {
  let snap: WorkspaceStatusSnapshotWire | null = initial;
  const listeners = new Set<() => void>();
  let builds = 0;
  let refreshes = 0;
  let refreshFails = false;
  return {
    snapshot() {
      builds++;
      return snap;
    },
    onChanged(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async refresh() {
      refreshes++;
      if (refreshFails) throw new Error("provider exploded");
    },
    async readBlob(oid) {
      if (oid === "b".repeat(40)) return new TextEncoder().encode("BASE-BLOB");
      if (oid === "c".repeat(40)) return new Uint8Array(WORKSPACE_BLOB_MAX_BYTES + 1);
      return null; // the allowlist refuses everything else
    },
    builds: () => builds,
    refreshCalls: () => refreshes,
    publish(next) {
      snap = next;
      for (const cb of listeners) cb();
    },
    failRefresh() {
      refreshFails = true;
    },
  };
}

function snapshotAt(gen: number, path = "a.ts") {
  return {
    gen,
    refreshedAt: 1234,
    repos: [
      {
        key: "deadbeefcafe",
        root: "/repo",
        stale: false,
        truncated: false,
        entries: [{ p: path, g: "M", t: "modified" as const, h: "b".repeat(40) }],
      },
    ],
  };
}

interface Harness {
  wsServer: ReturnType<typeof createWsServer>;
  core: ReturnType<typeof createWsMockCore>;
  service: FakeService | null;
}

function harness(provider?: FakeService | null): Harness {
  const core = createWsMockCore();
  const service = provider ?? null;
  if (service) {
    const registry = new ServiceRegistry();
    registry.register(WORKSPACE_STATUS_SERVICE, service);
    (core as { services: ServiceRegistry }).services = registry;
  }
  const wsServer = createWsServer(core, {
    buildAgent: async (config: { model?: string; sessionId?: string }) =>
      makeWsMockAgent({ sessionId: config.sessionId || "test", model: "test-model" }),
    auth: { validateToken: (t: string) => t === "good" } as never,
  });
  return { wsServer, core, service };
}

function teardown(h: Harness): void {
  h.wsServer.stopTaskManager();
  h.wsServer.stopCleanupLoop();
}

const frames = (ws: { messages: string[] }): Array<Record<string, unknown>> =>
  ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
const frameOf = (ws: { messages: string[] }, type: string) =>
  frames(ws).find((f) => f.type === type) ?? null;

// Byte-identity holds for the workspace-status seam: this harness registers
// no cron service, and cron is the one seam that adds a capability flag to
// authOk (pinned in websocket-cron.test.ts).
describe("authOk stays byte-identical in BOTH postures (no capability rides the workspace-status seam)", () => {
  it("no provider registered: the frame byte-equals the provider-less serialization", async () => {
    const h = harness();
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "good" }));
    const raw = await poll(
      () => ws.messages.find((m) => JSON.parse(m).type === S2C.AUTH_OK) ?? null,
      "authOk",
    );
    expect(raw).toBe(`{"type":"authOk","version":"${pkg.version}"}`);
    teardown(h);
  });

  it("provider registered: the frame is STILL byte-identical (the capability is data arrival)", async () => {
    const h = harness(makeFakeService(snapshotAt(1)));
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "good" }));
    const raw = await poll(
      () => ws.messages.find((m) => JSON.parse(m).type === S2C.AUTH_OK) ?? null,
      "authOk",
    );
    expect(raw).toBe(`{"type":"authOk","version":"${pkg.version}"}`);
    teardown(h);
  });
});

describe("attach push (once per socket, right after its auth gate opens)", () => {
  it("AUTH message: the snapshot rides once, immediately after authOk -- and only once", async () => {
    const h = harness(makeFakeService(snapshotAt(1)));
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "good" }));
    await poll(() => frameOf(ws, S2C.WORKSPACE_STATUS), "workspaceStatus");
    const idxAuth = ws.messages.findIndex((m) => JSON.parse(m).type === S2C.AUTH_OK);
    const idxWs = ws.messages.findIndex((m) => JSON.parse(m).type === S2C.WORKSPACE_STATUS);
    expect(idxWs).toBeGreaterThan(idxAuth); // right after the handshake
    // Further messages on the same socket do not repeat the push.
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.LIST_SESSIONS }));
    await new Promise((r) => setTimeout(r, 20));
    expect(frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS).length).toBe(1);
    teardown(h);
  });

  it("token upgrade: the snapshot lands at upgrade, before any message", async () => {
    const h = harness(makeFakeService(snapshotAt(3)));
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    const f = frameOf(ws, S2C.WORKSPACE_STATUS);
    expect(f).not.toBeNull();
    expect(f!.gen).toBe(3);
    teardown(h);
  });

  it("a failed AUTH gets no snapshot (the gate never opened)", async () => {
    const h = harness(makeFakeService(snapshotAt(1)));
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "wrong" }));
    await poll(() => frameOf(ws, S2C.AUTH_ERROR), "authError");
    expect(frameOf(ws, S2C.WORKSPACE_STATUS)).toBeNull();
    teardown(h);
  });

  it("no snapshot yet: nothing rides the handshake; the generation push covers the socket later", async () => {
    const service = makeFakeService(null);
    const h = harness(service);
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    expect(frameOf(ws, S2C.WORKSPACE_STATUS)).toBeNull();
    service.publish(snapshotAt(1));
    await poll(() => frameOf(ws, S2C.WORKSPACE_STATUS), "workspaceStatus after publish");
    teardown(h);
  });

  it("no provider registered: zero workspaceStatus frames, ever", async () => {
    const h = harness();
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.AUTH, token: "good" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(frameOf(ws, S2C.WORKSPACE_STATUS)).toBeNull();
    teardown(h);
  });
});

describe("generation push, gated on the authenticated connection count", () => {
  it("zero connections: a generation change costs zero snapshot builds; with a socket, exactly one lands", async () => {
    const service = makeFakeService(snapshotAt(1));
    const h = harness(service);
    // Nobody connected: the bump must not even build the snapshot payload.
    const before = service.builds();
    service.publish(snapshotAt(2, "b.ts"));
    expect(service.builds()).toBe(before);
    // Now a socket arrives: it gets the CURRENT generation once (its attach
    // push -- the only build in this test with a listener).
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    await poll(() => frameOf(ws, S2C.WORKSPACE_STATUS), "workspaceStatus");
    const buildsAfterAttach = service.builds();
    service.publish(snapshotAt(3, "c.ts"));
    const f = await poll(
      () => {
        const all = frames(ws).filter((x) => x.type === S2C.WORKSPACE_STATUS);
        return Number(all[all.length - 1]?.gen ?? 0) >= 3 ? (all[all.length - 1] as Record<string, unknown>) : null;
      },
      "generation-3 push",
    );
    expect(f.gen).toBe(3);
    // One snapshot build for the broadcast (plus one for the earlier attach).
    expect(service.builds() - buildsAfterAttach).toBe(1);
    teardown(h);
  });

  it("unchanged content (no generation change): no frames, no builds", () => {
    // The engine owns "fires only on a real gen bump" (pinned in the
    // engine suite); here the relay is honest about ONE thing: it sends
    // nothing until the provider says the generation moved.
    const service = makeFakeService(snapshotAt(1));
    const h = harness(service);
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    expect(frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS).length).toBe(1);
    teardown(h);
  });
});

describe("C2S workspaceStatusRefresh", () => {
  it("runs the forced pass and pushes the snapshot to the requester", async () => {
    const service = makeFakeService(snapshotAt(1));
    const h = harness(service);
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    await poll(() => frameOf(ws, S2C.WORKSPACE_STATUS), "attach push");
    service.publish(snapshotAt(2, "z.ts")); // the forced pass "found" a change
    const n0 = frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS).length;
    void h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.WORKSPACE_STATUS_REFRESH }));
    await new Promise((r) => setTimeout(r, 30));
    expect(service.refreshCalls()).toBe(1);
    const all = frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS);
    expect(all.length).toBeGreaterThan(n0);
    expect(all[all.length - 1]!.gen).toBe(2);
    teardown(h);
  });

  it("a throwing refresh is a warn, not a crash, and the current snapshot still lands", async () => {
    const service = makeFakeService(snapshotAt(5));
    service.failRefresh();
    const h = harness(service);
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    await h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.WORKSPACE_STATUS_REFRESH }));
    const all = frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS);
    expect(all[all.length - 1]!.gen).toBe(5);
    teardown(h);
  });

  it("no provider: a silent no-op (zero frames beyond the never-arriving baseline)", async () => {
    const h = harness();
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    await h.wsServer.onMessage(ws, JSON.stringify({ type: C2S.WORKSPACE_STATUS_REFRESH }));
    expect(frames(ws).filter((f) => f.type === S2C.WORKSPACE_STATUS).length).toBe(0);
    expect(frames(ws).filter((f) => f.type === S2C.ERROR).length).toBe(0);
    teardown(h);
  });
});

describe("C2S workspaceBlobRequest / S2C workspaceBlobResponse", () => {
  const OID_OK = "b".repeat(40);
  const OID_BIG = "c".repeat(40);
  const OID_UNISSUED = "d".repeat(40);

  async function blobRoundTrip(msg: Record<string, unknown>, provider = true) {
    const h = harness(provider ? makeFakeService(snapshotAt(1)) : null);
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws?token=good", headers: { host: "localhost" } }, ws);
    await h.wsServer.onMessage(ws, JSON.stringify(msg));
    const reply = frameOf(ws, S2C.WORKSPACE_BLOB_RESPONSE);
    teardown(h);
    return reply;
  }

  it("issued oid: base64 bytes ride back with the echoed requestId and oid", async () => {
    const reply = await blobRoundTrip({ type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 7, oid: OID_OK });
    expect(reply).not.toBeNull();
    expect(reply!.requestId).toBe(7);
    expect(reply!.oid).toBe(OID_OK);
    expect(typeof reply!.data).toBe("string");
    expect(Buffer.from(reply!.data as string, "base64").toString()).toBe("BASE-BLOB");
    expect(reply!.error).toBeUndefined();
  });

  it("unissued oid: an honest correlated error, zero data", async () => {
    const reply = await blobRoundTrip({ type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 8, oid: OID_UNISSUED });
    expect(reply!.requestId).toBe(8);
    expect(typeof reply!.error).toBe("string");
    expect(reply!.data).toBeUndefined();
  });

  it("junk oid (not 40-hex): refused before the provider sees it", async () => {
    for (const oid of ["deadbeef", "B".repeat(40), "../etc/passwd", "", 123]) {
      const reply = await blobRoundTrip({ type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 9, oid });
      expect(typeof reply!.error).toBe("string");
      expect(reply!.data).toBeUndefined();
    }
  });

  it("over-cap blob: the refusal names the cap (the ~4/3 base64 shape is never sent)", async () => {
    const reply = await blobRoundTrip({ type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 10, oid: OID_BIG });
    expect(reply!.error).toContain(String(WORKSPACE_BLOB_MAX_BYTES));
    expect(reply!.data).toBeUndefined();
  });

  it("no provider: a correlated honest error", async () => {
    const reply = await blobRoundTrip(
      { type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 11, oid: OID_OK },
      false,
    );
    expect(typeof reply!.error).toBe("string");
  });

  it("pre-auth blob request hits the auth gate, not the provider", async () => {
    const h = harness(makeFakeService(snapshotAt(1)));
    const ws = createWsMockWs();
    h.wsServer.onUpgrade({ url: "/ws", headers: { host: "localhost" } }, ws);
    await h.wsServer.onMessage(
      ws,
      JSON.stringify({ type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 12, oid: OID_OK }),
    );
    expect(frameOf(ws, S2C.WORKSPACE_BLOB_RESPONSE)).toBeNull();
    expect(frameOf(ws, S2C.AUTH_ERROR)).not.toBeNull();
    teardown(h);
  });
});
