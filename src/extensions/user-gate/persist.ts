// "allow and save rule": persist the suggested userGate.allow entry with
// codex's amendment discipline -- never write a rule that does not compile,
// never one that lands behind a deny, never a skeleton key.
//
// The FILE half rides the websocket panel's own write chain
// (applyConfigListEdit: edit lock, surgical append, pre-write compile guard,
// verify, rollback) -- one copy of that discipline, not two. That chain does
// list ops only; the LIVE half (reresolve -> prepare -> swap -> apply) runs
// here, mirroring handlers-config's runLiveConfigApply. The panel module
// loads lazily; a bundle without the websocket tree fails honestly.

import { join, resolve as resolvePath } from "node:path";
import { formatError } from "@core/error.ts";
import { DEFAULT_CONFIG_FILENAME } from "@core/config/defaults.ts";
import { diffChanged, type ConfigGeneration, type ConfigStore } from "@core/config/store.ts";
import { reresolveConfig } from "@core/config/reresolve.ts";
import {
  hooksForPhase,
  runConfigApplyHook,
  type ConfigApplyContext,
} from "@core/config/apply-hooks.ts";
import { configAuditNotice } from "@core/config/audit.ts";
import type { CliArgv } from "@core/config/index.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import {
  compileApprovalRules,
  decide,
  type ApprovalCall,
  type ResolvedUserGateConfig,
} from "@utils/approvals/rules.ts";

/** Programs whose arguments pick what runs, so a basename rule over them is
 *  a skeleton key. Mirrors codex's BANNED_PREFIX_SUGGESTIONS
 *  (exec_policy.rs:104-193). */
const PERSIST_BANNED_ARGV0 = new Set([
  "sh",
  "bash",
  "zsh",
  "python",
  "python3",
  "node",
  "bun",
  "npm",
  "sudo",
  "env",
]);

/** Control operators that make a command line compound: every segment needs
 *  its own covering, and a basename suggestion cannot promise that. */
const COMPOUND = /[;\n|&]/;

/** The same cap the prompt hint uses (suggestRuleLine); a truncated rule
 *  would claim coverage it does not have. */
const MAX_PERSIST_TARGETS = 6;

/** The entries "allow and save rule" would persist, or null (offer withheld):
 *  never model-authored code (bailOnToolAllow), unanalyzable calls, or
 *  compound command lines; never a bare tool/cmd rule over a banned program;
 *  never a candidate the dry-run would not carry (re-decide against CURRENT
 *  rules + candidates -- only a verdict of allow is offered; a deny behind
 *  the new rule or a flag-value demotion kills the offer). */
export function saveCandidates(
  call: ApprovalCall,
  block: ResolvedUserGateConfig,
  command: unknown,
): string[] | null {
  try {
    if (call.bailOnToolAllow || call.bailReason) return null;
    if (typeof command === "string" && COMPOUND.test(command)) return null;
    const required = call.targets.filter((t) => !t.denyOnly);
    if (required.length > MAX_PERSIST_TARGETS) return null;
    const entries =
      required.length === 0
        ? [call.tool]
        : required.map(
            (t) => `${call.tool}.${t.param}=${t.pathy ? (t.relative ?? t.value) : t.value}`,
          );
    for (const entry of entries) {
      const eq = entry.indexOf("=");
      if (eq === -1) {
        if (PERSIST_BANNED_ARGV0.has(entry)) return null;
        continue;
      }
      const lhs = entry.slice(0, eq);
      const param = lhs.slice(lhs.lastIndexOf(".") + 1);
      if (param === "cmd" && PERSIST_BANNED_ARGV0.has(entry.slice(eq + 1))) return null;
    }
    const compiled = compileApprovalRules({
      ...block,
      allow: [...(block.allow ?? []), ...entries],
    });
    if (decide(call, compiled).verdict !== "allow") return null;
    return entries;
  } catch {
    // A candidate that will not compile is a candidate that is not offered.
    return null;
  }
}

export interface SaveOk {
  ok: true;
  /** The config file the entries landed in (printed to the operator). */
  path: string;
  entries: string[];
  /** True when the running process picked the rules up (prepare+apply ran). */
  liveApplied: boolean;
  notices: string[];
}
/** `saved`: entries that hit the file before the failure (appends are
 *  per-entry; partial persistence is reported, not hidden). */
export type SaveOutcome = SaveOk | { ok: false; error: string; saved: string[] };

/** The panel module, loaded on first save (see the header). */
let listEditor: Promise<typeof import("../websocket/handlers-config.ts")> | null = null;

/** The one write target: an explicit --config/-f on the live argv wins, else
 *  <configDir>/defaults.json (the same rule handlers-config's inUseConfigPath
 *  applies; it is module-local there). */
function inUseConfigPath(argv: string[], configDir: string): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === "--config" || a === "-f") && typeof argv[i + 1] === "string" && argv[i + 1] !== "") {
      return resolvePath(argv[i + 1]!);
    }
    if (a.startsWith("--config=") && a.length > "--config=".length) {
      return resolvePath(a.slice("--config=".length));
    }
  }
  return join(configDir, DEFAULT_CONFIG_FILENAME);
}

/**
 * Append the entries to userGate.allow and run the live transaction.
 * Never throws: every failure comes back as { ok: false, error } so the
 * gate can run the already-approved call as a plain allow-once and say so.
 */
export async function saveApprovalRule(
  core: CoreContext,
  entries: string[],
  opts: { actor?: string } = {},
): Promise<SaveOutcome> {
  const store = core.configStore;
  if (!store) return { ok: false, error: "this host has no live config store", saved: [] };
  // The boot-resolved config dir, or nothing: a host that never resolved
  // config (hand-built double, embedded bag) has no honest write target, and
  // falling back to the default chain could aim at a file this process does
  // not read. The gate's offer condition mirrors this guard.
  const configDir =
    typeof core.resolved?.configDir === "string" && core.resolved.configDir !== ""
      ? core.resolved.configDir
      : null;
  if (!configDir) {
    return { ok: false, error: "this host has no bound config directory to write to", saved: [] };
  }
  const filePath = inUseConfigPath(process.argv, configDir);

  // Dedupe against the LIVE block first: an entry a higher layer already
  // carries needs no bytes, and a repeated append would only pile duplicates.
  const liveBlock = (core.config as Record<string, unknown> | undefined)?.userGate as
    | { allow?: unknown }
    | undefined;
  const liveAllow = Array.isArray(liveBlock?.allow) ? (liveBlock!.allow as unknown[]) : [];
  const missing = entries.filter((e) => !liveAllow.includes(e));
  if (missing.length > 0) {
    let mod: typeof import("../websocket/handlers-config.ts");
    try {
      listEditor ??= import("../websocket/handlers-config.ts");
      mod = await listEditor;
    } catch (e) {
      return { ok: false, error: `the config write chain is not available here (${formatError(e)})`, saved: [] };
    }
    // Appends are per-entry (the panel chain has no batch op), so a failure
    // mid-list can leave earlier entries persisted. Report them in `saved`
    // -- the gate's message must match the file, not claim nothing landed.
    const saved: string[] = [];
    for (const entry of missing) {
      const res = await mod.applyConfigListEdit(core, "userGate.allow", "append", { value: entry });
      if (!res.ok) return { ok: false, error: res.error, saved };
      saved.push(entry);
    }
  }

  const { liveApplied, notices } = await liveApply(core, store, filePath, opts.actor);
  return { ok: true, path: filePath, entries, liveApplied, notices };
}

/** The live half, mirroring handlers-config's runLiveConfigApply: reresolve
 *  the file into a candidate generation, let every prepare hook veto the
 *  swap, swap, run the apply hooks, commit once. */
async function liveApply(
  core: CoreContext,
  store: ConfigStore,
  filePath: string,
  actor?: string,
): Promise<{ liveApplied: boolean; notices: string[] }> {
  const notices: string[] = [];
  let previous: ConfigGeneration;
  let candidate;
  try {
    previous = store.current();
    // The same argv the file was read with at boot, with `config` pinned to
    // the exact file this write verified.
    const cliArgv: CliArgv = { ...(core.cliArgv ?? {}), config: filePath };
    candidate = await reresolveConfig(cliArgv, core.configRegistry, previous);
  } catch (e) {
    notices.push(
      `persisted to ${filePath}; the running process kept its current rules because re-resolution failed: ${formatError(e)} -- fix the file and the next write applies live, otherwise restart.`,
    );
    return { liveApplied: false, notices };
  }
  const changed = diffChanged(previous, candidate);
  const ctx: ConfigApplyContext = {
    store,
    notice: (text: string) => configAuditNotice(text),
    core,
    actor,
  };
  const valueAt = (bags: { config: object; resolved?: object }, keyPath: string): unknown => {
    for (const bag of [bags.config, bags.resolved]) {
      let cur: unknown = bag;
      for (const seg of keyPath.split(".")) {
        if (!cur || typeof cur !== "object") {
          cur = undefined;
          break;
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      if (cur !== undefined) return cur;
    }
    return undefined;
  };
  try {
    for (const hook of hooksForPhase("prepare", changed)) {
      const report = await runConfigApplyHook(
        ctx,
        hook,
        valueAt(previous, hook.keyPath),
        valueAt(candidate, hook.keyPath),
      );
      if (report.status !== "applied") {
        notices.push(
          `persisted to ${filePath}; the live apply was refused before the swap at "${report.keyPath}": ${report.error ?? "prepare hook failed"}`,
        );
        return { liveApplied: false, notices };
      }
    }
    const commit = store.swap(candidate);
    const degraded: Array<{ keyPath: string; why: string }> = [];
    try {
      for (const hook of hooksForPhase("apply", changed)) {
        const report = await runConfigApplyHook(
          ctx,
          hook,
          valueAt(previous, hook.keyPath),
          valueAt(candidate, hook.keyPath),
        );
        if (report.status !== "applied") {
          degraded.push({ keyPath: report.keyPath, why: report.error ?? "apply hook failed" });
        }
      }
    } finally {
      commit(degraded.length > 0 ? degraded : undefined);
    }
    if (degraded.length > 0) {
      notices.push(
        `persisted to ${filePath}; the swap landed but these apply hooks degraded: ${degraded
          .map((d) => `${d.keyPath}: ${d.why}`)
          .join("; ")} -- the saved rule holds at restart either way.`,
      );
      return { liveApplied: false, notices };
    }
  } catch (e) {
    notices.push(
      `persisted to ${filePath}; the live apply failed: ${formatError(e)} -- the rule takes effect at restart.`,
    );
    return { liveApplied: false, notices };
  }
  return { liveApplied: true, notices };
}
