// Git Status Extension (experimental)
//
// Registers the optional `workspaceStatus` push service
// (src/extensions/websocket/workspace-status.ts): the polled status snapshot
// plus oid-gated HEAD-blob reads, relayed over the websocket's own
// authenticated sockets. This extension mounts NO routes and knows NOTHING
// about HTTP or tokens: auth is the socket's own auth.
// Read-only git: `status`, `cat-file blob`, and the discovery `rev-parse` --
// nothing that writes, nothing under .git, fixed argv arrays only (the
// fence-is-argv doctrine).
//
// Boot posture: probe `git --version` once; absent or < 2.11 ⇒
// NOTHING registers (no service, no timer, no feed; the client never sees a
// workspaceStatus frame) and only an infoPanel explains. create() is async
// and the loader awaits it inside loadExtensions -- strictly before the webui
// subcommand boots the listener -- so registration and the websocket relay's
// boot-time probe can never disagree.
//
// Test seam: create(core, deps) takes a plain-DI { runGit, isRegular }
// override (never module mocking); the loader passes its own options bag,
// which carries neither key, so production always gets the real runner and
// the real lstat.

import { HOOKS } from "@core/hooks.ts";
import { formatError } from "@core/error.ts";
import { canonEqual, registerConfigApplyHook } from "@core/config/apply-hooks.ts";
import {
  getExtensionConfig,
  type CoreContext,
  type ExtensionInstance,
} from "@core/extensions/types.ts";
import type { ServiceRegistry } from "@core/extensions/service-registry.ts";
import { logger } from "@utils/logger.ts";
import {
  WORKSPACE_STATUS_SERVICE,
  type WorkspaceStatusService,
} from "@extensions/websocket/workspace-status.ts";
import { probeGitVersion, runGit, supportsPorcelainV2, type RunGit } from "./git.ts";
import { discoverRepos } from "./discover.ts";
import { StatusEngine } from "./snapshot.ts";

interface GitStatusConfig {
  enabled: boolean;
  refreshIntervalSecs: number;
}

export async function create(
  core: CoreContext,
  deps: { runGit?: RunGit; isRegular?: (absPath: string) => boolean } = {},
): Promise<ExtensionInstance> {
  const run = deps.runGit ?? runGit;
  const cfg = () => getExtensionConfig<GitStatusConfig>(core, "gitStatus");

  const version = await probeGitVersion(run);
  if (!version || !supportsPorcelainV2(version)) {
    // Too-old / absent git: the feature registers nothing at all --
    // no service means the websocket relay never exists and no status frame
    // is ever sent; the webui stays byte-identical to the pre-feature render.
    return {
      infoPanel: () => ({
        name: "git-status",
        sections: [
          {
            fields: [
              {
                key: "git",
                value: version
                  ? `git ${version.text} < 2.11 (porcelain v2 unsupported)`
                  : "git not found",
              },
            ],
          },
        ],
      }),
    };
  }

  const engine = new StatusEngine({
    runGit: run,
    isRegular: deps.isRegular,
  });

  // The whole cross-extension surface: four methods, no transport knowledge.
  const service: WorkspaceStatusService = {
    snapshot: () => engine.snapshot(),
    onChanged: (cb) => engine.onChanged(cb),
    refresh: () => engine.refresh(),
    readBlob: (oid) => engine.readBlob(oid),
  };

  // Live-config knobs (extension.json configSchema is the source of truth).
  const unregisters: Array<() => void> = [];
  unregisters.push(
    registerConfigApplyHook({
      keyPath: "gitStatus.refreshIntervalSecs",
      phase: "apply",
      handle: (_ctx, previous, next) => {
        if (canonEqual(previous, next)) return;
        // 0 (or junk) disables the timer; explicit refresh still works
        // (the engine's refresh posture covers the parked-everything case).
        engine.setCadenceSecs(typeof next === "number" ? next : 0);
      },
    }),
  );
  unregisters.push(
    registerConfigApplyHook({
      keyPath: "workspace.paths",
      phase: "apply",
      timeoutMs: 5000, // awaited rediscovery runs inside the config-edit lock
      handle: async () => {
        try {
          await engine.rescan(await discoverRepos(rootsOf(core), run));
        } catch (e: unknown) {
          logger.warn(`[git-status] roots rescan failed: ${formatError(e)}`);
        }
      },
    }),
  );

  // Boot discovery + first snapshot, then arm the cadence. Awaited here (the
  // loader awaits create) so the websocket relay's boot probe already sees a
  // provider and the very first post-auth push carries a live snapshot.
  await engine.rescan(await discoverRepos(rootsOf(core), run));
  const cadence = cfg().refreshIntervalSecs;
  engine.setCadenceSecs(typeof cadence === "number" ? cadence : 0);

  return {
    hooks: {
      [HOOKS.SERVICES_REGISTER]: (registry: ServiceRegistry) => {
        registry.register(WORKSPACE_STATUS_SERVICE, service);
      },
    },
    infoPanel: () => {
      const stats = engine.stats();
      return {
        name: "git-status",
        sections: [
          {
            fields: [
              { key: "gitVersion", value: version.text },
              { key: "refreshIntervalSecs", value: cfg().refreshIntervalSecs ?? null },
              { key: "nextTickDelayMs", value: engine.nextDelayMs() },
              { key: "tickCount", value: engine.tickCount() },
              { key: "snapshotGen", value: stats.gen },
              { key: "staleRepos", value: stats.stale },
              { key: "parkedRepos", value: stats.parked },
            ],
          },
          {
            title: "Repos",
            fields: [{ key: "roots", value: engine.trackedRoots() }],
          },
        ],
      };
    },
    shutdown: async () => {
      engine.dispose();
      for (const off of unregisters.splice(0)) off();
    },
  };
}

function rootsOf(core: CoreContext): string[] {
  return [...(core.resolved?.workspaceRoots ?? []), process.cwd()];
}

// Re-exported for tests: the pure pieces and the dormant-version gate.
export { discoverRepos, owningRepo, walkUpToGitRoot } from "./discover.ts";
export { foldXy, parsePorcelainV2 } from "./porcelain.ts";
export { StatusEngine } from "./snapshot.ts";
export { probeGitVersion, supportsPorcelainV2 } from "./git.ts";
export type { GitVersion, RunGit } from "./git.ts";
