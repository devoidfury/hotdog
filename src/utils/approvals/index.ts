// Tool-call -> approval targets, for the user-gate approvals layer.
//
// `extractTargets` knows three things and nothing else:
//   1. bash, whose command line goes through ./bash.ts (triage, not parsing);
//   2. a handful of hotdog tools whose interesting argument has a name (`fetch.url`, `web_search.query`),
//      and the two model-authored-code cases whose script IS the target (`agent_browser` evaluate, `codemode`);
//   3. the path-shaped-parameter heuristic -- any tool with `path`, `paths`, `file_path`, `filePath`, `dir` or `directory` argument is a file tool,
//      makes some MCP/extension file tools recognized too.
//
// A call none of that covers is UNRECOGNIZED, which rules.ts turns into an ask unless an allow entry names the tool.
//
// Like the rest of this layer: convenience triage, not enforcement.

import { resolve as resolveAbs } from "node:path";
import type { Workspace } from "@utils/workspace.ts";
import { parseCommandline } from "./bash.ts";
import { matchesGlob, flagShadowTarget } from "./rules.ts";
import type { ApprovalCall, ApprovalRules, ApprovalTarget } from "./rules.ts";

/** Parameters whose value is a filesystem path (the recognition heuristic). */
const PATH_PARAM_NAMES = new Set([
  "path",
  "paths",
  "file_path",
  "filePath",
  "dir",
  "directory",
]);

/** Tool whose arguments are a shell command line. */
const SHELL_TOOLS = new Set(["bash"]);

/** Hotdog tools whose value of interest is not a path. */
const VALUE_PARAM_BY_TOOL: Record<string, string[]> = {
  fetch: ["url"],
  web_search: ["query"],
  agent_browser: ["url"],
};

/** Cap on how many targets a single ask lists (approval text stays readable). */
const MAX_LISTED_TARGETS = 6;

function isPathLikeParam(name: string): boolean {
  return PATH_PARAM_NAMES.has(name);
}

/** Canonical JSON of the call's argument envelope (top-level keys sorted --
 *  the envelope that carries an envelopeKey is flat, so nested key order
 *  cannot vary). Same envelope, one memo entry; any envelope change, a new
 *  ask. */
function canonicalEnvelope(args: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) sorted[key] = args[key];
  return JSON.stringify(sorted);
}

/** Extra tools declared in userGate.tools: params to treat as targets. */
function declaredParams(toolName: string, rules: ApprovalRules): string[] {
  return rules.tools.flatMap((t) => (matchesGlob(t.glob, toolName) ? t.params : []));
}

function pathTargets(workspace: Workspace, values: unknown, param: string): ApprovalTarget[] {
  const list = Array.isArray(values) ? values : [values];
  const out: ApprovalTarget[] = [];
  for (const item of list) {
    if (typeof item !== "string" || item === "") continue;
    const value = resolveAbs(workspace.root, item);
    const relative = workspace.relative(value);
    out.push({ param, value, ...(relative !== null ? { relative } : {}), pathy: true });
  }
  return out;
}

/**
 * Build the approval view of one tool call.
 *
 * @param args - the call's arguments, already JSON-parsed by the caller.
 */
export function extractTargets(
  toolName: string,
  args: Record<string, unknown>,
  workspace: Workspace,
  rules: ApprovalRules,
): ApprovalCall {
  const declared = declaredParams(toolName, rules);
  const valueParams = VALUE_PARAM_BY_TOOL[toolName] ?? [];
  const argNames = Object.keys(args);
  const heuristicPaths = argNames.filter(isPathLikeParam);

  const recognized =
    SHELL_TOOLS.has(toolName) ||
    valueParams.length > 0 ||
    heuristicPaths.length > 0 ||
    declared.length > 0;

  if (SHELL_TOOLS.has(toolName)) {
    const command = args.command ?? args.cmd;
    if (typeof command !== "string") {
      return { tool: toolName, recognized, targets: [], bailReason: "no command string to inspect" };
    }
    const parsed = parseCommandline(command, workspace);
    if (!parsed.ok) {
      // The bail's carry rides along (analyzed segments, the bailing argv0,
      // and the salvaged segment-start names for tokenizer-refused lines):
      // deny rules can veto a call the analysis could not finish.
      return { tool: toolName, recognized, targets: parsed.targets ?? [], bailReason: parsed.reason };
    }
    return { tool: toolName, recognized, targets: parsed.targets };
  }

  // agent_browser's evaluate action runs model-authored JavaScript inside the
  // loaded page. A tool-level allow (`agent_browser`) was granted without that
  // consent surface, so it must not admit this call (bailOnToolAllow): the
  // script itself is the target, coverable only by an explicit
  // `agent_browser.script=...` rule or a human at the prompt -- and the
  // session "allow for session" memo keys on the exact script, so a new script
  // prompts again instead of inheriting the grant.
  if (toolName === "agent_browser" && args.action === "evaluate") {
    const call: ApprovalCall = { tool: toolName, recognized: true, targets: [], bailOnToolAllow: true };
    if (typeof args.script === "string" && args.script !== "") {
      call.targets.push({ param: "script", value: args.script });
    } else {
      call.bailReason = "evaluate was called with no script string to inspect";
    }
    return call;
  }

  // The `codemode` case mirrors evaluate (model-authored code is the target,
  // `codemode.script=...` is the only rule shape that admits it), with one
  // difference: the consent covers the whole execution ENVELOPE,
  // so the session memo keys on canonical JSON of the whole argument object
  // (`code` + `timeout_ms`/`max_output_chars` as requested). A same-script
  // call with a changed deadline or output cap is a new ask -- any envelope
  // change re-prompts once. (The tool clamps over-ceiling options down at run
  // time; keying the REQUESTED envelope is strictly stricter than keying the
  // executed one, and this layer must not reach into the runner's ceilings.)
  // Display stays a truncated echo; the full text lives in the memo key and
  // the rule match, so two scripts sharing a visible prefix are separate
  // asks with separate grants.
  if (toolName === "codemode") {
    const call: ApprovalCall = {
      tool: toolName,
      recognized: true,
      targets: [],
      bailOnToolAllow: true,
      envelopeKey: canonicalEnvelope(args),
    };
    if (typeof args.code === "string" && args.code !== "") {
      call.targets.push({ param: "script", value: args.code });
    } else {
      call.bailReason = "codemode was called with no code string to inspect";
    }
    return call;
  }

  const targets: ApprovalTarget[] = [];
  const seen = new Set<string>();
  const push = (list: ApprovalTarget[]) => {
    for (const t of list) {
      const key = `${t.param}\u0000${t.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(t);
    }
  };

  // Recognized path parameters normalise to `paths` (so one rule covers read/write/edit/append and others).
  for (const name of heuristicPaths) push(pathTargets(workspace, args[name], "paths"));

  // userGate.tools params keep the name the user wrote -- that is the name they will write in a rule.
  // Path - shaped ones still match with path semantics.
  for (const name of declared) {
    if (isPathLikeParam(name)) continue; // the heuristic already covers it
    const value = args[name];
    if (typeof value !== "string" || value === "") continue;
    if (/path|dir|file/i.test(name)) push(pathTargets(workspace, value, name));
    else push([{ param: name, value }]);
  }

  for (const name of valueParams) {
    const value = args[name];
    if (typeof value !== "string" || value === "") continue;
    push([{ param: name, value }]);
  }

  return { tool: toolName, recognized, targets };
}

/** The config line that would have prevented the ask, for the prompt hint and the denial text. */
export function suggestRuleLine(call: ApprovalCall): string {
  const entries: string[] = [];
  const required = call.targets.filter((t) => !t.denyOnly);
  for (const t of required.slice(0, MAX_LISTED_TARGETS)) {
    const value = t.pathy ? (t.relative ?? t.value) : t.value;
    entries.push(`${call.tool}.${t.param}=${value}`);
  }
  // An exec-env shadow is the one demotion liftable by a printed line, and
  // ONLY by its exact value: `bash.env=LD_PRELOAD=*` would be a skeleton key
  // over the environment. Exec-shaped flags (`-c`, `--rcfile=x`, `-exec`)
  // carry no liftable glob -- naming the flag without its value consents to
  // any program it selects -- so they suggest nothing beyond the cmd line.
  const shadow = flagShadowTarget(call);
  if (shadow && shadow.param === "env") {
    entries.push(`${call.tool}.env=${shadow.value}`);
  }
  if (entries.length === 0) entries.push(call.tool);
  if (required.length > MAX_LISTED_TARGETS) entries.push("...");
  return `to persist:  "userGate": { "allow": [${entries.map((e) => JSON.stringify(e)).join(", ")}] }`;
}
