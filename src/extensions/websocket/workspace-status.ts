// The workspace-status PUSH seam: an optional extension computes a workspace
// status (a VCS status is one flavor; nothing here names it) and registers
// this service. The websocket extension is the only relay: it pushes the
// provider's snapshot over its own authenticated sockets (S2C
// workspaceStatus), answers the C2S refresh/blob pair, and pays NOTHING when
// no provider is registered -- no frame is ever sent, the client feature
// stays dormant by DATA ARRIVAL (no workspaceStatus frame ever seen = no
// badges, no gutters, zero DOM), and the HTTP surface never hears about it.

import { formatError } from "@core/error.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { logger } from "@utils/logger.ts";
import { S2C, type WorkspaceStatusSnapshotWire } from "./protocol.ts";
import type { RouteContext } from "./route-types.ts";
import { SessionRegistry } from "./session-registry.ts";
import type { HotdogServerSocket } from "./socket.ts";

/** Service key. The provider declares it in its manifest `services` map;
 *  consumers `has()` before `get()` (get throws when missing). */
export const WORKSPACE_STATUS_SERVICE = "workspaceStatus";

/** Provider contract (VCS-free). `snapshot()` is the current publish (null
 *  while nothing has EVER succeeded); `onChanged` fires only when the
 *  snapshot GENERATION changes (unchanged ticks stay silent); `refresh()`
 *  runs one provider-side forced pass; `readBlob` answers base-blob bytes
 *  ONLY for oids the provider itself issued in a snapshot (the allowlist is
 *  the access control -- no path ever crosses the seam). */
export interface WorkspaceStatusService {
  snapshot(): WorkspaceStatusSnapshotWire | null;
  onChanged(cb: () => void): () => void;
  refresh(): Promise<void>;
  readBlob(oid: string): Promise<Uint8Array | null>;
}

/** Base blobs ride the socket base64 (the wireImages encoding convention).
 *  A base blob is a text file's content diffed by the editor gutter; 2 MiB
 *  of raw bytes is generous there, and its base64 (~4/3 expansion, ~2.7 MiB)
 *  sits comfortably under the transport frame bound the host derives in
 *  constants.ts `wsMaxPayloadBytes` and under the 8 MiB base64 ceiling the
 *  live image frames carry. Over-cap blobs refuse honestly, never crash. */
export const WORKSPACE_BLOB_MAX_BYTES = 2 * 1024 * 1024;

const OID_RE = /^[0-9a-f]{40}$/;

function providerOf(core: CoreContext): WorkspaceStatusService | undefined {
  // Hand-built mock cores may carry no registry at all (the same guard the
  // task-manager hookup uses); no registry reads as no provider.
  if (!core.services || !core.services.has(WORKSPACE_STATUS_SERVICE)) return undefined;
  return core.services.get(WORKSPACE_STATUS_SERVICE) as WorkspaceStatusService | undefined;
}

/**
 * The socket relay. Created once by createWsServer when (and only when) a
 * provider is registered. Push sites:
 *  (a) generation change -> broadcast, gated FIRST on the authenticated
 *      connection count (zero sockets pays zero serialization, the
 *      worker-tail channelCount doctrine);
 *  (b) once per socket right after its auth gate opens (token upgrade in
 *      onUpgrade, a successful AUTH message via the first routed message),
 *      when a snapshot exists;
 *  (c) after an explicit workspaceStatusRefresh, to the requester (the
 *      handler, not the relay).
 */
export interface WorkspaceStatusRelay {
  /** Call after any event that may have opened a socket's auth gate. At
   *  most one snapshot frame lands per socket. */
  onAuthGate(ws: HotdogServerSocket<unknown>): void;
}

export function createWorkspaceStatusRelay(
  service: WorkspaceStatusService,
  registry: SessionRegistry,
  authEnabled: boolean,
): WorkspaceStatusRelay {
  const pushed = new WeakSet<HotdogServerSocket<unknown>>();
  // The generation feed (push site (a)): the provider fires only on a real
  // generation change, and the gate runs BEFORE snapshot() so a tick with
  // zero listeners costs one Set/Map lookup and nothing else.
  service.onChanged(() => {
    if (registry.connectionCount() === 0) return;
    const snapshot = service.snapshot();
    if (snapshot) registry.broadcast({ type: S2C.WORKSPACE_STATUS, ...snapshot });
  });
  return {
    onAuthGate(ws) {
      if (pushed.has(ws)) return;
      // Registered-and-gate-open test: with auth enabled the token lives on
      // the socket (upgrade or AUTH); with auth off every socket counts.
      if (authEnabled && !ws.authToken) return;
      pushed.add(ws);
      const snapshot = service.snapshot();
      if (snapshot) SessionRegistry.sendSafe(ws, { type: S2C.WORKSPACE_STATUS, ...snapshot });
    },
  };
}

/** C2S workspaceStatusRefresh: one forced provider-side pass, then the
 *  snapshot to the requester. No provider (dormant posture): a silent no-op
 *  -- the client never sends this without ever having seen a frame, and an
 *  error frame would only teach junk clients about a feature they cannot
 *  have. */
export async function handleWorkspaceStatusRefresh(ctx: RouteContext): Promise<void> {
  const { ws, core } = ctx;
  const service = providerOf(core);
  if (!service) return;
  try {
    await service.refresh();
  } catch (err: unknown) {
    logger.warn(`[websocket] workspaceStatusRefresh failed: ${formatError(err)}`);
  }
  const snapshot = service.snapshot();
  if (snapshot) SessionRegistry.sendSafe(ws, { type: S2C.WORKSPACE_STATUS, ...snapshot });
}

/** C2S workspaceBlobRequest: ONE base blob, requestId-correlated (the
 *  fetchImage doctrine). The oid is checked against the strict 40-hex shape
 *  BEFORE the provider sees it; the provider's issued-oid allowlist is the
 *  access control. Refusals (junk oid, unissued oid, over-cap bytes, read
 *  failure) all ride the reply's `error` field, still correlated -- never a
 *  crash, never an uncorrelated guess. */
export async function handleWorkspaceBlobRequest(ctx: RouteContext): Promise<void> {
  const { ws, msg, core } = ctx;
  const requestId = typeof msg.requestId === "number" ? msg.requestId : undefined;
  const refuse = (message: string): void => {
    SessionRegistry.sendSafe(ws, { type: S2C.WORKSPACE_BLOB_RESPONSE, requestId, error: message });
  };
  const service = providerOf(core);
  if (!service) return refuse("No workspace-status provider is registered.");
  const oid = typeof msg.oid === "string" ? msg.oid : "";
  if (!OID_RE.test(oid)) {
    return refuse(`workspaceBlobRequest oid must be a 40-hex oid, got ${JSON.stringify(msg.oid)}.`);
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await service.readBlob(oid);
  } catch (err: unknown) {
    logger.warn(`[websocket] workspaceBlobRequest read failed: ${formatError(err)}`);
    return refuse(`Blob ${oid} could not be read.`);
  }
  if (!bytes) return refuse(`Blob ${oid} was never issued to this client.`);
  if (bytes.byteLength > WORKSPACE_BLOB_MAX_BYTES) {
    return refuse(
      `Blob ${oid} is ${bytes.byteLength} bytes, over the ${WORKSPACE_BLOB_MAX_BYTES}-byte wire cap.`,
    );
  }
  SessionRegistry.sendSafe(ws, {
    type: S2C.WORKSPACE_BLOB_RESPONSE,
    requestId,
    oid,
    data: Buffer.from(bytes).toString("base64"),
  });
}
