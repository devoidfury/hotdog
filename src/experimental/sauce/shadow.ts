// sauce: the wire shadow -- the settled set of doors comes off the MODEL
// WIRE while sauce is loaded. One PROVIDER_REQUEST handler per request,
// PURE SUBTRACTION: out = defs.filter(...), so out ⊆ in by construction.
// The hook runs after the agent.getToolDefs() policy chain (registry ->
// filterByMetadata -> whitelist -> blacklist -> SHADOW -> wire) and core
// never subset-checks a returned toolDefs, so subtract-only is the
// extension discipline that keeps shadow from re-adding anything
// sandboxMode / maxToolDifficulty / whitelist / blacklist removed; the
// subset-property tests pin it on sandboxed/difficulty-capped/blacklist
// profiles.
//
// Scope (owner-settled): exactly {bash, head, tail, grep, find} -- the
// verified registered names, not assumed strings:
//   bash   BashTool.TOOL_NAME   src/extensions/bash-tool/index.ts
//   grep   GrepTool.TOOL_NAME   src/extensions/core-tools/grep.ts
//   find   FindTool.TOOL_NAME   src/extensions/core-tools/find.ts
//   head   HEAD_TOOL_NAME       src/experimental/codemode/files-tools.ts
//   tail   TAIL_TOOL_NAME       src/experimental/codemode/files-tools.ts
// read/fetch/web_search/agent_browser/show_me/MCP stay on the wire until P5
// (the `tool` op + the deferred http/append/exists/size builtins): do NOT
// shadow them here.
//
// Exemptions: the keep-direct table and registry-pinned tools survive. The
// pinned exemption covers the hook leg ONLY -- a pinned def already dropped
// upstream by filterByMetadata (difficulty / sandboxMode / managerOnly)
// never reaches this handler to be exempted, same as codemode's.
//
// Enablement: the handler is registered iff the sauce extension is loaded
// (the @experimental tier gate; there is no per-agent knob yet), so it is
// active for every agent of a loaded session and INDEPENDENT of codemode's
// enabled flag -- "sauce on, codemode off" still shadows (owner decision).
// This intentionally diverges from DESIGN.md section 8's migration
// kill-switch sentence ("codemode: { enabled: false } flips sauce's surface
// (including shadow) off"), which is stale pending the P5 config migration.
// DESIGN.md is the owner's doc outside the repo and is NOT edited here; the
// divergence is recorded in this comment and in docs/agents/sauce.md.
//
// Wire-only doctrine: a shadowed door is gone from the MODEL WIRE only.
// Host-side reachability is untouched -- sauce's builtins call the existing
// tool implementations directly (the broker constructs the core read/grep/
// find/overwrite tools at their shipped postures), and codemode scripts
// keep their own pre-shadow view. The tests pin both halves: the wire loses
// the name while the host-side implementation still runs through the sauce
// builtin.
//
// Interaction with codemode's shadow: both handlers may run in one chain;
// each is pure subtraction, so the union is safe regardless of order.

import type { ToolDef } from "@core/extensions/tool-registry.ts";
import type { CoreContext, ProviderRequestPayload } from "@core/extensions/types.ts";

/** The settled wire doors (verified names, see the header). This list IS
 *  the shadow's scope; nothing else is subtracted. */
export const SAUCE_SHADOWED_TOOL_NAMES: readonly string[] = ["bash", "head", "tail", "grep", "find"];

/** The keep-direct table, mirrored LOCALLY rather than imported from
 *  codemode's catalog.ts: a static import would make sauce's module graph
 *  hard-depend on codemode shipping (the two are independent experimental
 *  extensions -- loading sauce must never require codemode to be present,
 *  loaded, or even in the tree), and sauce has no cross-experimental imports
 *  today (index.ts reaches only local files and @core/*). codemode's own
 *  catalog.ts uses this same mirror-then-pin pattern for SCRIPT_SHELL_EXEMPT;
 *  tests/experimental/sauce-shadow.test.ts pins the mirror against drift. */
export const SAUCE_KEEP_DIRECT_TOOL_NAMES: readonly string[] = [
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
  "edit",
  "overwrite",
  "append",
  "note",
  "recall",
  "notes",
];

const SAUCE_SHADOWED = new Set<string>(SAUCE_SHADOWED_TOOL_NAMES);
const KEEP_DIRECT = new Set<string>(SAUCE_KEEP_DIRECT_TOOL_NAMES);

/**
 * The only reasons a def survives the filter: the keep-direct table or the
 * registry `pinned` flag (payload defs carry no metadata, so the exemption
 * consults getMetadata).
 */
export function isSauceShadowExempt(core: CoreContext, name: string): boolean {
  return KEEP_DIRECT.has(name) || core.toolRegistry.getMetadata(name)?.pinned === true;
}

export function createShadowHandler(core: CoreContext) {
  return (payload: ProviderRequestPayload): { toolDefs: ToolDef[] } | undefined => {
    const defs = payload?.toolDefs;
    if (!Array.isArray(defs)) return undefined;
    const kept = defs.filter(
      // A nameless def cannot match the table; leave it for the wire layer.
      (def) =>
        !def?.function?.name ||
        !SAUCE_SHADOWED.has(def.function.name) ||
        isSauceShadowExempt(core, def.function.name),
    );
    return kept.length === defs.length ? undefined : { toolDefs: kept };
  };
}