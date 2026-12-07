// Tool-call -> approval targets, for the user-gate approvals layer.
//
// `extractTargets` knows four things and nothing else:
//   1. SHELL calls -- a tool with a shellCall descriptor. Text shape goes through ./bash.ts; argv
//      shape (program/args/env per the descriptor's commandParam/argsParam/envParam) through
//      parseArgvCall. Both share bash's vocab, so bash-anchored rules decide every shell door.
//   2. hotdog tools whose interesting argument has a name (`fetch.url`, `web_search.query`), plus
//      the two model-authored-code cases whose script IS the target (`agent_browser` evaluate, codemode).
//   3. the path-param heuristic -- `path`/`paths`/`file_path`/`filePath`/`dir`/`directory` -> file tool.
//   4. tools declared via userGate.tools get their named params as targets.
//
// A shellCall descriptor resolves: userGate.shellTools overlay (glob, first match) >
// registry metadata (getMetadata(name)?.shellCall, via readShellCall) > built-in bash.
//
// A call none of that covers is UNRECOGNIZED, which rules.ts turns into an ask unless an allow entry names the tool.
//
// Like the rest of this layer: convenience triage, not enforcement.

import { resolve as resolveAbs } from "node:path";
import type { Workspace } from "@utils/workspace.ts";
import type { ShellCallSpec } from "@core/extensions/tool-registry.ts";
import { parseCommandline, parseArgvCall } from "./bash.ts";
import { BUILT_IN_SAFE_COMMANDS, isSafeCommandLine } from "./safe.ts";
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

/** Built-in shell entries: recognized with no registry (test doubles, bare cores).
 *  Registry metadata and the overlay outrank this table. */
const BUILTIN_SHELL_CALLS: Record<string, ShellCallSpec> = {
  bash: { shape: "text", commandParam: "command" },
};

/** Spawn-gated doors: no env shadow (the tool's own allowlist is the gate). */
const EMPTY_ENV_SHADOWS: ReadonlySet<string> = new Set<string>();

/** Reads a tool's shell descriptor off the registry (getMetadata, like the display
 *  hints). Absent registry/metadata reads as "not a shell". */
export type ShellCallReader = (toolName: string) => ShellCallSpec | undefined;

/** Resolve the descriptor for one tool: overlay > registry > built-in. */
export function resolveShellCall(
  toolName: string,
  rules: ApprovalRules,
  readShellCall?: ShellCallReader,
): ShellCallSpec | undefined {
  for (const entry of rules.shellTools) {
    if (matchesGlob(entry.glob, toolName)) return entry;
  }
  const declared = readShellCall?.(toolName);
  if (declared && (declared.shape === "text" || declared.shape === "argv")) return declared;
  // Own-key only: a tool named like an Object.prototype member ("toString")
  // must not resolve to the inherited Function and read as a shell call.
  return Object.hasOwn(BUILTIN_SHELL_CALLS, toolName)
    ? BUILTIN_SHELL_CALLS[toolName]
    : undefined;
}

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
 * @param readShellCall - optional registry read for shellCall metadata
 *   (resolution: userGate.shellTools overlay > this reader > built-in bash).
 */
export function extractTargets(
  toolName: string,
  args: Record<string, unknown>,
  workspace: Workspace,
  rules: ApprovalRules,
  readShellCall?: ShellCallReader,
): ApprovalCall {
  // The two model-authored-code cases are script-target cases, not shellCall
  // cases: they answer first, so a greedy overlay glob (`*`) can never turn
  // the script IS the target into a cmd/path fold and lose the
  // bailOnToolAllow / envelope-key semantics that only a PARAM rule admits.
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

  const shellSpec = resolveShellCall(toolName, rules, readShellCall);
  const declared = declaredParams(toolName, rules);
  // Own-key, same guard as the shell table: an inherited member is not a
  // value-param declaration.
  const valueParams =
    (Object.hasOwn(VALUE_PARAM_BY_TOOL, toolName) ? VALUE_PARAM_BY_TOOL[toolName] : undefined) ?? [];
  const argNames = Object.keys(args);
  const heuristicPaths = argNames.filter(isPathLikeParam);

  const recognized =
    shellSpec !== undefined ||
    valueParams.length > 0 ||
    heuristicPaths.length > 0 ||
    declared.length > 0;

  if (shellSpec) {
    // Every shell door carries the family flag (see the aliasing in rules.ts).
    // `builtinSafe` rides bails too on purpose: safe.ts vouched for the WHOLE
    // line, so it outranks triage's "could not read it".
    const shapeShell = (parsed: ReturnType<typeof parseCommandline>, builtinSafe: boolean): ApprovalCall =>
      parsed.ok
        ? { tool: toolName, recognized: true, shell: true, targets: parsed.targets, builtinSafe }
        : {
            tool: toolName,
            recognized: true,
            shell: true,
            targets: parsed.targets ?? [],
            bailReason: parsed.reason,
            builtinSafe,
          };
    const pname = shellSpec.commandParam ?? "command";
    if (shellSpec.shape === "argv") {
      const program = args[pname];
      if (typeof program !== "string" || program === "") {
        return {
          tool: toolName,
          recognized: true,
          shell: true,
          targets: [],
          bailReason: "no command string to inspect",
        };
      }
      // An `envSpawnGated` door refuses any name outside its own allowlist at
      // spawn, so nothing here shadow-demotes (pass the empty set); every other
      // argv door reads the compiled `execEnvVars`. The env channel is
      // `envParam` (default "env") -- an undeclared renamed channel stays out of
      // approval scope entirely.
      const argvEnvShadows = shellSpec.envSpawnGated ? EMPTY_ENV_SHADOWS : rules.execEnvVars;
      const parsed = parseArgvCall(
        program,
        args[shellSpec.argsParam ?? "args"],
        args[shellSpec.envParam ?? "env"],
        workspace,
        argvEnvShadows,
      );
      // Argv shape has no shell text to analyze: the SAFE claim is the argv0
      // name plus "no exec-flag shadow anywhere in the fold" (a
      // `-c`/`--rcfile`/`-exec` value picks what runs). A path-shaped program
      // disqualifies too: a planted `/tmp/ls` must not ride a bare name.
      const safe =
        parsed.ok &&
        !program.includes("/") &&
        BUILT_IN_SAFE_COMMANDS.has(program) &&
        !parsed.targets.some((t) => t.execFlag === true);
      return shapeShell(parsed, safe);
    }
    const command = args[pname] ?? (pname === "command" ? args.cmd : undefined);
    if (typeof command !== "string") {
      return { tool: toolName, recognized: true, shell: true, targets: [], bailReason: "no command string to inspect" };
    }
    return shapeShell(parseCommandline(command, workspace, rules.execEnvVars), isSafeCommandLine(command));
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
