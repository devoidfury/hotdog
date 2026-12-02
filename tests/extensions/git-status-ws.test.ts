// The git-status extension's WS surface: the REAL extension (create() with a
// fake git runner and real repo dirs) publishes the workspaceStatus service;
// the REAL message-routing table answers the new C2S pair. Where the HTTP
// transport used to be probed end to end, this suite pins the same
// guarantees on the socket: the payload shape the client joins (repos /
// entries / h, plus the generation token and the stale/overflow flags), the
// issued-oid blob gate (real git: HEAD bytes come back base64, anything
// unissued refuses), the refresh pass, and the auth gate ahead of it all.
// No mock.module: the git fake is the plain DI choke point.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { ServiceRegistry } from "@core/extensions/service-registry.ts";
import { createBaseMockCore } from "../test-helpers.ts";
import { createWsMockWs } from "../mocks/websocket.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { WORKSPACE_STATUS_SERVICE } from "@extensions/websocket/workspace-status.ts";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { create as createGitStatus } from "@experimental/git-status/index.ts";
import { runGit as realRunGit, decodeText, type GitResult, type RunGit } from "@experimental/git-status/git.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-gs-ws-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const NUL = "\u0000";
const enc = new TextEncoder();
const ok = (text: string): GitResult => ({ code: 0, stdout: enc.encode(text), stderr: new Uint8Array() });

const HEAD_BLOB_OID = "f".repeat(40);
const INDEX_OID = "e".repeat(40);

/** status: one modified file with a HEAD base + one untracked file; the
 *  cat-file answer names the HEAD blob's bytes. */
const FIXTURE_STATUS = `1 .M N... 100644 100644 100644 ${HEAD_BLOB_OID} ${INDEX_OID} dirty.ts${NUL}? fresh.ts${NUL}`;

function fakeGit(repos: string[]): RunGit {
  return async (argv) => {
    if (argv[0] === "--version") return ok("git version 2.56.0\n");
    // The allow-list matters: the suite runs INSIDE a checkout and rootsOf()
    // appends process.cwd(); a yes-to-everything fake would adopt the hotdog
    // repo and drift every payload in this file.
    if (argv[2] === "rev-parse") {
      if (!repos.includes(argv[1] ?? "")) {
        return { code: 128, stdout: new Uint8Array(), stderr: enc.encode("not a repo") };
      }
      return ok("true\n");
    }
    if (argv[2] === "status") return ok(FIXTURE_STATUS);
    if (argv[2] === "cat-file") {
      const oid = argv[argv.length - 1];
      if (oid === HEAD_BLOB_OID) return ok("HEAD-BASE-BYTES\n");
      return { code: 128, stdout: new Uint8Array(), stderr: enc.encode("fatal: bad object") };
    }
    return ok("");
  };
}

function fakeRepo(tag: string): string {
  const root = join(TMP, tag);
  mkdirSync(join(root, ".git"), { recursive: true });
  return root;
}

interface Stack {
  core: unknown;
  service: {
    snapshot(): { gen: number; refreshedAt: number; repos: unknown[] } | null;
    refresh(): Promise<void>;
    readBlob(oid: string): Promise<Uint8Array | null>;
  };
  shutdown(): Promise<void>;
}

async function bootStack(root: string): Promise<Stack> {
  const registry = new ServiceRegistry();
  const core = createBaseMockCore({
    config: { gitStatus: { enabled: true, refreshIntervalSecs: 0 } },
    resolved: { workspaceRoots: [root] },
    services: registry,
  }) as never;
  const instance = await createGitStatus(core, {
    runGit: fakeGit([root]),
    isRegular: () => true,
  } as never);
  const hook = (instance as { hooks: Record<string, (r: ServiceRegistry) => void> }).hooks[
    "services:register"
  ]!;
  hook(registry);
  const service = registry.get(WORKSPACE_STATUS_SERVICE as never) as Stack["service"];
  return { core, service, shutdown: () => (instance as { shutdown(): Promise<void> }).shutdown() };
}

/** Route one C2S frame through the real table with the given auth posture. */
async function send(
  core: unknown,
  msg: Record<string, unknown>,
  opts: { token?: string } = {},
): Promise<Array<Record<string, unknown>>> {
  const ws = createWsMockWs();
  if (opts.token) ws.authToken = opts.token;
  const auth = { validateToken: (t: string) => t === "good" } as never;
  await routeMessage(ws, msg as never, {} as never, auth, {} as never, core as never);
  return ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
}

describe("the git-status snapshot on the WS channel (payload shape)", () => {
  test("the snapshot is the repos/entries/h shape plus gen and the stale/overflow flags", async () => {
    const root = fakeRepo("shape");
    const stack = await bootStack(root);
    try {
      const snap = stack.service.snapshot()!;
      expect(typeof snap.gen).toBe("number");
      expect(snap.gen).toBeGreaterThanOrEqual(1);
      expect(typeof snap.refreshedAt).toBe("number");
      expect(snap.repos.length).toBe(1);
      const repo = snap.repos[0] as {
        key: string;
        root: string;
        stale: boolean;
        truncated: boolean;
        entries: Array<{ p: string; g: string; t: string; h?: string }>;
      };
      expect(repo.root).toBe(root);
      expect(repo.key).toMatch(/^[0-9a-f]{12}$/);
      expect(repo.stale).toBe(false);
      expect(repo.truncated).toBe(false);
      expect(repo.entries).toEqual([
        { p: "dirty.ts", g: "M", t: "modified", h: HEAD_BLOB_OID },
        { p: "fresh.ts", g: "U", t: "untracked" },
      ]);
    } finally {
      await stack.shutdown();
    }
  });

  test("an identical refresh does not bump the generation (the feed stays silent)", async () => {
    const root = fakeRepo("feed");
    const stack = await bootStack(root);
    try {
      const gen0 = stack.service.snapshot()!.gen;
      // The fake always answers the same status: a forced pass must not
      // move the generation (the "unchanged ticks are silent" contract the
      // push gate rides on).
      await stack.service.refresh();
      expect(stack.service.snapshot()!.gen).toBe(gen0);
    } finally {
      await stack.shutdown();
    }
  });
});

describe("C2S workspaceStatusRefresh through the real routing table", () => {
  test("pre-auth: the gate answers, the provider is untouched", async () => {
    const root = fakeRepo("gate-refresh");
    const stack = await bootStack(root);
    try {
      const frames = await send(stack.core, { type: C2S.WORKSPACE_STATUS_REFRESH });
      expect(frames.length).toBe(1);
      expect(frames[0]!.type).toBe(S2C.AUTH_ERROR);
      expect(frames[0]!.code).toBe("auth_required");
    } finally {
      await stack.shutdown();
    }
  });

  test("authenticated: one forced pass, the snapshot frame lands on the requester", async () => {
    const root = fakeRepo("ok-refresh");
    const stack = await bootStack(root);
    try {
      const frames = await send(stack.core, { type: C2S.WORKSPACE_STATUS_REFRESH }, { token: "good" });
      const frame = frames.find((f) => f.type === S2C.WORKSPACE_STATUS);
      expect(frame).toBeDefined();
      expect(typeof frame!.gen).toBe("number");
      expect((frame!.repos as unknown[]).length).toBe(1);
    } finally {
      await stack.shutdown();
    }
  });
});

describe("C2S workspaceBlobRequest against the real issued-oid gate", () => {
  test("the snapshot-issued h reads back its bytes (base64, correlated); junk and unissued refuse", async () => {
    const root = fakeRepo("blob");
    const stack = await bootStack(root);
    try {
      const hit = await send(
        stack.core,
        { type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 1, oid: HEAD_BLOB_OID },
        { token: "good" },
      );
      const reply = hit.find((f) => f.type === S2C.WORKSPACE_BLOB_RESPONSE)!;
      expect(reply.requestId).toBe(1);
      expect(reply.oid).toBe(HEAD_BLOB_OID);
      expect(Buffer.from(reply.data as string, "base64").toString()).toBe("HEAD-BASE-BYTES\n");

      const miss = await send(
        stack.core,
        { type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 2, oid: INDEX_OID },
        { token: "good" },
      );
      const denial = miss.find((f) => f.type === S2C.WORKSPACE_BLOB_RESPONSE)!;
      expect(denial.requestId).toBe(2);
      expect(typeof denial.error).toBe("string");
      expect(denial.data).toBeUndefined();
    } finally {
      await stack.shutdown();
    }
  });

  test("a real git repo end to end: the issued HEAD blob comes back byte-exact", async () => {
    if (Bun.which("git") === null) return;
    const root = join(TMP, "realgit");
    mkdirSync(root, { recursive: true });
    const git = async (...args: string[]): Promise<void> => {
      const proc = Bun.spawn({
        cmd: ["git", "-C", root, ...args],
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      });
      if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed`);
    };
    await git("init", "-b", "main");
    writeFileSync(join(root, "f.ts"), "one\ntwo\n");
    await git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    await git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "seed");
    writeFileSync(join(root, "f.ts"), "one\nTWO\n");

    const headOid = decodeText(
      (await realRunGit(["-C", root, "rev-parse", "HEAD:f.ts"]))!.stdout,
    ).trim();

    const registry = new ServiceRegistry();
    const core = createBaseMockCore({
      config: { gitStatus: { enabled: true, refreshIntervalSecs: 0 } },
      resolved: { workspaceRoots: [root] },
      services: registry,
    }) as never;
    const instance = await createGitStatus(core, {} as never);
    (instance as { hooks: Record<string, (r: ServiceRegistry) => void> }).hooks["services:register"]!(
      registry,
    );
    try {
      const frames = await send(
        core,
        { type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 42, oid: headOid },
        { token: "good" },
      );
      const reply = frames.find((f) => f.type === S2C.WORKSPACE_BLOB_RESPONSE)!;
      expect(reply.requestId).toBe(42);
      expect(Buffer.from(reply.data as string, "base64").toString()).toBe("one\ntwo\n");
      // An oid the snapshot never issued (a tree object git happily
      // cat-files, but no status entry ever advertised) stays denied.
      const indexOid = decodeText(
        (await realRunGit(["-C", root, "rev-parse", "HEAD^{tree}"]))!.stdout,
      ).trim();
      const denied = await send(
        core,
        { type: C2S.WORKSPACE_BLOB_REQUEST, requestId: 43, oid: indexOid },
        { token: "good" },
      );
      const denial = denied.find((f) => f.type === S2C.WORKSPACE_BLOB_RESPONSE)!;
      expect(typeof denial.error).toBe("string");
    } finally {
      await (instance as { shutdown(): Promise<void> }).shutdown();
    }
  });

  test("pre-auth: the gate answers; the blob never leaves the process", async () => {
    const root = fakeRepo("gate-blob");
    const stack = await bootStack(root);
    try {
      const frames = await send(stack.core, {
        type: C2S.WORKSPACE_BLOB_REQUEST,
        requestId: 3,
        oid: HEAD_BLOB_OID,
      });
      expect(frames[0]!.type).toBe(S2C.AUTH_ERROR);
      expect(frames.some((f) => f.type === S2C.WORKSPACE_BLOB_RESPONSE)).toBe(false);
    } finally {
      await stack.shutdown();
    }
  });
});
