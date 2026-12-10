// The compact DOMAIN INDEX: a constant-size "domains + counts" view of the
// callable set that rides the codemode tool description.
//
// Authority rule: the index is built over the POLICY-FILTERED name set -- the
// agent.getToolDefs()-equivalent -- never over a raw registry traversal, so a
// tool removed by sandboxMode / difficulty / whitelist / blacklist appears in
// no bucket and no count. The name list is supplied by the caller; per-name
// metadata is read through an injected reader (ToolRegistry.getMetadata),
// which touches no def cache. That is what keeps the recursion trap
// unreachable: rendering NEVER calls registry.getToolDefs()/getToolDef() from
// inside toToolDef(), which would recurse into the all-defs cache being
// populated.
//
// Without an Agent handle at def-build time, `policyFilteredNames` reproduces
// the filter chain with the registry's own primitives over the legs visible
// from config; per run the bridge uses `agent.getToolDefs()`, where the real
// set is reachable.

import type { ToolMetadata, ToolRegistry } from "@core/extensions/tool-registry.ts";
import { matchesGlob } from "@utils/approvals/rules.ts";

/** Canonical bucket vocabulary (ToolMetadata.tags doc); extension-authored
 *  domains are first-class and render after the canonical ones, sorted. */
export const CANONICAL_DOMAINS: readonly string[] = [
  "files",
  "network",
  "utility",
  "system",
  "manager",
  "guidance",
];

const UNTAGGED_BUCKET = "untagged";

/** Mirrors EXEC_TOOL_NAME (exec-tool.ts): the argv door codemode registers
 *  stays script-callable; every other shell-descriptor tool is superseded.
 *  Same mirror pattern as NON_CALLABLE (host/protocol.ts) -- the import keeps
 *  catalog.ts free of the bash-tool module chain exec-tool.ts pulls in; a
 *  test pins the mirror against drift. */
export const SCRIPT_SHELL_EXEMPT = "exec";

/**
 * Shell-door supersession: codemode supersedes bash. A tool declaring a
 * `shellCall` descriptor (bash's text door) or named by the operator's
 * `userGate.shellTools` overlay (MCP runners the registry does not own)
 * leaves the SCRIPT surface entirely: no callable-table entry, no
 * searchTools row, no describeTool answer, no domain-index count. `exec`
 * (argv, env-gated) is the exempt door and the script's only program route:
 * execution control comes from argv + the spawn env gate instead of
 * resolving shell-text parsing edge cases.
 */
export function isShellSuperseded(
  name: string,
  metadata: ToolMetadata | undefined,
  overlayPatterns: readonly string[] = [],
): boolean {
  if (name === SCRIPT_SHELL_EXEMPT) return false;
  return (
    metadata?.shellCall != null || overlayPatterns.some((glob) => matchesGlob(glob, name))
  );
}

/** The operator overlay's globs (`userGate.shellTools` keys) from a resolved
 *  config bag (`CoreConfigWithExtensions` is index-typed, so callers pass
 *  `core.config` unwrapped). Shape-checked at runtime: absent or malformed
 *  means no extra supersession. */
export function shellOverlayPatterns(config: Record<string, unknown> | undefined): string[] {
  const gate = config?.userGate;
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return [];
  const raw = (gate as Record<string, unknown>).shellTools;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw);
}

/** Same normalization as ToolRegistry.getTags: trim + lowercase, drop empty,
 *  dedupe, declaration order. Operates on the metadata object, not the
 *  registry, so it works from the injected per-name reader. */
export function normalizeMetadataTags(tags: readonly string[] | undefined): string[] {
  if (!tags || tags.length === 0) return [];
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const t = tag.trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export type MetadataReader = (name: string) => ToolMetadata | undefined;

/**
 * Render the domain index line: non-empty canonical buckets in canonical
 * order, then other domains sorted, then the `untagged` bucket (always
 * present -- MCP tools carry no tags). Size is constant in fleet size:
 * buckets carry counts, never names.
 */
export function buildDomainIndex(
  names: Iterable<string>,
  readMetadata: MetadataReader,
  selfName: string,
  overlayPatterns: readonly string[] = [],
): string {
  const counts = new Map<string, number>();
  let untagged = 0;
  for (const name of names) {
    if (!name || name === selfName) continue;
    const metadata = readMetadata(name);
    // Supersession authority: a door dispatch can never reach counts in
    // no bucket either.
    if (isShellSuperseded(name, metadata, overlayPatterns)) continue;
    const tags = normalizeMetadataTags(metadata?.tags);
    if (tags.length === 0) {
      untagged++;
      continue;
    }
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }

  const buckets: string[] = [];
  for (const domain of CANONICAL_DOMAINS) {
    const n = counts.get(domain);
    if (n) {
      buckets.push(`${domain}(${n})`);
      counts.delete(domain);
    }
  }
  for (const domain of [...counts.keys()].sort()) {
    buckets.push(`${domain}(${counts.get(domain)})`);
  }
  buckets.push(`${UNTAGGED_BUCKET}(${untagged})`);

  return (
    `Domains: ${buckets.join(" ")}. ` +
    `searchTools("<domain>") lists names + descriptions; describeTool(name) gives arguments.`
  );
}

/** The config legs of Agent.getToolDefs()'s filter chain that are visible
 *  without an Agent handle. */
export interface PolicyConfig {
  sandboxMode?: boolean;
  /** null = no filtering (the resolved-bag spelling); see policyFilteredNames. */
  maxToolDifficulty?: number | null;
  defaultMaxToolDifficulty?: number | null;
  blacklistTools?: string[];
}

/**
 * Policy-filtered callable names, assembled with the registry's own filter
 * primitives (reused, not re-implemented). Legs invisible without an Agent
 * handle over-include and are corrected when the run's callable table is
 * rebuilt from agent.getToolDefs(): the profile whitelist, and managerOnly
 * filtering against the ACTIVE profile (kept here, the manager-session truth;
 * a non-manager session sees manager counts until then).
 */
export function policyFilteredNames(
  registry: ToolRegistry,
  config: PolicyConfig | undefined,
): string[] {
  const cfg = config ?? {};
  // Resolved config bags carry these difficulty knobs as null (= "no
  // filtering", schema semantics, mirroring agent.ts's `!= null` guard);
  // filterByMetadata only skips on undefined, so null must normalize or the
  // index empties fleet-wide.
  const maxDifficulty = cfg.maxToolDifficulty ?? cfg.defaultMaxToolDifficulty;
  let reg = registry.filterByMetadata({
    maxDifficulty: maxDifficulty ?? undefined,
    allowSideEffects: !cfg.sandboxMode,
  });
  if (Array.isArray(cfg.blacklistTools) && cfg.blacklistTools.length > 0) {
    reg = reg.filter(null, cfg.blacklistTools);
  }
  return reg.getAll().map(([name]) => name);
}

/**
 * Keep-direct table: the tools the shadow layer never hides. Two classes:
 * conversation-contract tools that cannot ride a script leg (human channel,
 * turn-contract tools, manager/orchestration class, the skills preamble
 * partner, session config), and the file-mutation ops, where the content
 * crosses context as the ARGUMENT either way, so a script buys no filtering
 * and charges escaping hazards plus whole-content replay after a mid-script
 * failure (shadow.ts's scope note carries the same split). Reads stay
 * shadowed: their OUTPUT is the expensive, filterable side.
 * shadow.ts consumes this same list for the PROVIDER_REQUEST filter; the
 * prompt chunk needs it to name the shadow inventory.
 */
export const KEEP_DIRECT_TOOL_NAMES: readonly string[] = [
  "question",
  "wait",
  "handoff",
  "load_skill",
  "model",
  "delegate_task",
  "task_status",
  "task_followup",
  "task_interrupt",
  "plan_status",
  "workflow_validate",
  "workflow_dispatch",
  "workflow_status",
  "workflow_followup",
  "workflow_control",
  "review",
  // File-mutation ops: argument-size writes are better direct (see above).
  "edit",
  "overwrite",
  "append",
  // Notes-store memory tools: the model must SEE them (and the expansion-lever
  // guidance riding their descriptions) even while codemode scripts the
  // shell doors -- a memory store is not a door to supersede, and shadowing
  // it would hide the guidance from exactly the agents that script most.
  // Wire visibility only: keep-direct does not exempt side effects, so
  // read-only profile whitelists still filter note() out.
  "note",
  "recall",
  "notes",
];

/**
 * The shadow inventory: names shadowed by codemode's full-tilt posture --
 * policy set minus the keep-direct table, minus pinned tools (the pinned
 * exemption covers the shadow leg only), minus codemode itself (the entry
 * point). The filter itself lives in shadow.ts; this computes what the
 * system-prompt chunk names.
 */
export function shadowedNames(
  names: Iterable<string>,
  opts: { isPinned?: (name: string) => boolean; selfName: string },
): string[] {
  const keep = new Set<string>(KEEP_DIRECT_TOOL_NAMES);
  const out: string[] = [];
  for (const name of names) {
    if (!name || name === opts.selfName || keep.has(name)) continue;
    if (opts.isPinned?.(name)) continue;
    out.push(name);
  }
  return out.sort();
}
