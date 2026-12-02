// Tool-call approval rules -- decision layer behind user-gate extension
// @see docs/config/reference.md "userGate"
//
// Grammar: `tool` or `tool.param=glob`. `*` works in the tool part (`mcp__*`).
// The param part names a target as the extractor produces it:
// - `cmd` for a bash command basename, 
// - `path` for a bash path argument,
// - `paths` for the file tools' path params,
// - and the tool's own param name otherwise (`url`, `query`, etc).
//
// Shell-family aliasing: a PARAM rule over shell vocab (`cmd`/`path`/`arg`/`env`)
// whose tool part matches the `bash` anchor also matches any call flagged
// `shell` -- same programs, same blast radius. One-directional (naming another
// shell tool never leaks onto bash), vocab-bounded (`script`/`statement` stay
// exact-tool), and tool-level rules never alias. See decide()/ruleCoversTool().
//
// Path-shaped values are matched with Workspace's rule matcher (`workspace.deny` dialect --
// component sequences matched at any depth, `*`/`?` within a component) against BOTH the
// resolved absolute path and the workspace-relative form. Everything else matches
// as a plain`*` / `?` glob over the value.
//
// Precedence: deny rules > allow rules > userGate.default, where default is:
// - "ask" (interactive mode),
// - "allow" (permissive),
// - "deny" (allowlist-only).
//
// A deny is never prompted and cannot be overridden from a prompt.
//
// This layer is convenience triage for honest mistakes. It is NOT an enforcement boundary --
// quoting tricks exist, and nothing below it enforces any more (see docs/postmortems/sysbox.md).

import { ConfigError } from "@core/error.ts";
import type { ShellCallSpec } from "@core/extensions/tool-registry.ts";
import { pathMatchesRule } from "@utils/workspace.ts";
// Shipped env-shadow base (the triage's fallback). One-directional: bash.ts
// imports only TYPES from this module.
import { EXEC_ENV_VARS } from "./bash.ts";

export type ApprovalVerdict = "allow" | "deny" | "ask";

/** One value a rule can be matched against. */
export interface ApprovalTarget {
  /** Rule param name: "cmd", "path", "paths", "url", "query", "arg", ... */
  param: string;
  /** The value; absolute for path-shaped targets. */
  value: string;
  /** Workspace-relative form, when the value sits inside a root. */
  relative?: string;
  /** Match with Workspace path semantics instead of a value glob. */
  pathy?: boolean;
  /** Deny-matchable only: an unmatched denyOnly target never demands an allow. */
  denyOnly?: boolean;
  /**
   * denyOnly shadow whose VALUE cannot be read as data: an exec-shaped flag
   * (`-c`, `--rcfile`, `-exec`, tar `-xz*`, bare or glued `--rcfile=x`) or a
   * command-position assignment of a variable whose value IS code / a trust
   * path (`LD_PRELOAD=`, `PATH=`). decide() demotes a tool/cmd-only allow when
   * one is present. Set by bash triage.
   */
  execFlag?: boolean;
}

/** Everything one tool call contributes to a decision. */
export interface ApprovalCall {
  tool: string;
  /** Known to the extractor (built-in table, path-shaped param heuristic, or userGate.tools). */
  recognized: boolean;
  targets: ApprovalTarget[];
  /**
   * Args/command could not be analyzed safely: the human is told what could
   * not be read. ASK under the "ask" posture, DENY under "deny" (unverifiable
   * is not allowed there); under "allow" the posture answers, since that
   * posture's promise is "only the deny list holds a call".
   */
  bailReason?: string;
  /**
   * Bail past blanket grants: a tool-level allow entry is not taken as consent
   * for this call. Only a matching PARAM rule (or a human at the prompt) may
   * admit it; under the "deny" posture it denies. Wired for `agent_browser`
   * action=evaluate, which runs model-authored JavaScript inside the loaded
   * page -- a grant made at tool level predates that consent surface, and "the
   * script is the payload" means the script itself is the target an allow rule
   * must name. `userGate.default: "allow"` outvotes it, deliberately: that
   * posture means "run everything the deny list does not veto".
   */
  bailOnToolAllow?: boolean;
  /**
   * Session-memo identity override: when set, the "allow for session" memo
   * keys on this canonical JSON of the WHOLE argument envelope instead of
   * the matched-target fold, because the consent covered the entire
   * execution envelope, not just the rule-matchable target -- a same-payload
   * call under a changed envelope is a new ask. Canonical (top-level keys
   * sorted): two spellings of one envelope key as one entry.
   */
  envelopeKey?: string;
  /**
   * Shell-family flag: the tool declares a shellCall descriptor (registry or
   * userGate.shellTools overlay), so bash-anchored PARAM rules reach this call.
   * Set by extractTargets for both shapes, bails included.
   */
  shell?: boolean;
}

export interface ApprovalRule {
  /** The raw config entry, for messages and hints. */
  raw: string;
  toolGlob: string;
  /** null for a tool-level rule (`tool`). */
  param: string | null;
  /** null for a tool-level rule. */
  valueGlob: string | null;
  /** Origin list ("userGate.allow" | "userGate.deny" | "shipped-default"),
   *  set by compileApprovalRules so verdicts can name their owner. */
  source?: string;
}

/** Built-in deny list; mirrors the `userGate.deny` schema default in
 *  extension.json (pinned equal by tests/utils/approvals/rules.test.ts). */
export const SHIPPED_DENY_RULES: readonly string[] = [
  "bash.cmd=rm",
  "bash.cmd=curl",
  "bash.cmd=wget",
  "bash.cmd=nc",
  "bash.cmd=sudo",
  "bash.cmd=dd",
];

/** Tools whose only effect is reaching the human -- gating them is a
 *  prompt-about-a-prompt. decide() allows these before the unrecognized-ask
 *  branch; deny rules still win. Work-spawners (delegate_task, handoff) are
 *  NOT here: they act, they do not ask. */
export const CONVERSATIONAL_TOOLS: ReadonlySet<string> = new Set(["question"]);

export type ApprovalDefault = "ask" | "allow" | "deny";

/** A compiled `userGate.shellTools` entry: one glob, one descriptor. */
export type CompiledShellTool = { glob: string } & ShellCallSpec;

/** The raw `userGate.shellTools` block: tool pattern -> shell descriptor.
 *  Loosely typed on purpose; compileApprovalRules validates every field. */
export type ShellToolsConfig = Record<
  string,
  { shape?: unknown; commandParam?: unknown; argsParam?: unknown; envParam?: unknown; envSpawnGated?: unknown } | undefined
>;

export interface ApprovalRules {
  /**
   * What an unmatched call does. `deny` is the allowlist-only mode: nothing prompts,
   * so it is the shape that works headless (one-shot, CI).
   */
  default: ApprovalDefault;
  /** userGate.tools: extra recognized tools + which of their params are targets. */
  tools: Array<{ glob: string; params: string[] }>;
  /**
   * userGate.shellTools: operator overlays marking tools as SHELL calls, for
   * hosts whose tools carry no registry descriptor. First match wins; read by
   * extractTargets, which falls back to registry metadata then built-in bash.
   */
  shellTools: CompiledShellTool[];
  /**
   * Command-position assignments that shadow a clean argv0 (value IS code or a
   * trust path), so a tool/cmd-only allow steps back to ask. userGate.execEnvVars
   * REPLACES this set (absent = shipped base, `[]` = nothing shadows). Read by
   * parseCommandline and parseArgvCall, except a door declaring `envSpawnGated`.
   */
  execEnvVars: ReadonlySet<string>;
  allow: ApprovalRule[];
  deny: ApprovalRule[];
}

export interface ApprovalDecision {
  verdict: ApprovalVerdict;
  /** Raw rule entries that matched. */
  matched: string[];
  /** The compiled rules behind `matched` (same order, deduped by raw), for
   *  provenance ("bash.cmd=rm (shipped-default)"). Absent when no rule spoke.
   *  Additive: existing consumers read `matched`/`reasons` only. */
  matchedRules?: ApprovalRule[];
  /** Human/model-readable lines -- the block text is built from these. */
  reasons: string[];
  /** On a deny: whether a deny rule said so (no in-session remedy) or the
   * default did (the allow-list line is the fix, so it is worth printing). */
  deniedBy?: "rule" | "default";
}

/** The raw `userGate` config shape (defaults live in extension.json). */
export interface UserGateConfig {
  enabled?: boolean;
  default?: ApprovalDefault;
  tools?: Record<string, string[]>;
  /** Tool patterns marked as shell calls, for registry metadata the operator
   *  cannot reach. Same glob matcher as `tools`; validated at compile. */
  shellTools?: ShellToolsConfig;
  /** ENV names whose command-position assignment shadows a clean argv0 (see
   *  ApprovalRules.execEnvVars). REPLACES the shipped base (dialect of `deny`);
   *  exact, case-sensitive names; validated at compile. */
  execEnvVars?: string[];
  allow?: string[];
  deny?: string[];
}

/** The RESOLVED userGate block: the config layer merges the schema-owned
 *  `default`, so it is always present in production (the only production
 *  caller passes getExtensionConfig's block). Hand-built test bags must
 *  supply `default` explicitly -- compileApprovalRules fails loudly without
 *  it, it never mirrors the schema default in code. */
export interface ResolvedUserGateConfig extends UserGateConfig {
  default: ApprovalDefault;
}

/** `*` = anything, `?` = one char, everything else literal. Shared with the
 * extractor so `userGate.tools` patterns and rule tool-parts mean one thing. */
export function matchesGlob(glob: string, value: string): boolean {
  return globToRegExp(glob).test(value);
}

function globToRegExp(glob: string): RegExp {
  let rx = "^";
  for (const ch of glob) {
    if (ch === "*") rx += "[\\s\\S]*";
    else if (ch === "?") rx += "[\\s\\S]";
    else rx += ch.replace(/[.*+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${rx}$`);
}

/**
 * Parse one `tool` | `tool.param=glob` entry.
 * @throws ConfigError on anything else.
 * Malformed rule must fail at load, never be silently ignored (a silently dropped deny is worse than a crash).
 */
export function parseRule(entry: string): ApprovalRule {
  if (typeof entry !== "string" || entry.trim() === "") {
    throw new ConfigError(`userGate rule must be a non-empty string, got: ${JSON.stringify(entry)}`);
  }
  const raw = entry.trim();
  if (raw.startsWith("!")) {
    throw new ConfigError(`userGate rules do not support '!' negation: '${raw}'`);
  }
  const eq = raw.indexOf("=");
  if (eq === -1) {
    // A dotted name with no `=glob` is a truncated `tool.param=glob` -- the kind of typo that would otherwise sit there matching nothing.
    if (raw.includes(".")) {
      throw new ConfigError(`userGate rule must be 'tool' or 'tool.param=glob', got: '${raw}'`);
    }
    return { raw, toolGlob: raw, param: null, valueGlob: null };
  }

  const lhs = raw.slice(0, eq);
  const valueGlob = raw.slice(eq + 1);
  const dot = lhs.lastIndexOf(".");
  if (dot <= 0 || dot === lhs.length - 1 || valueGlob === "") {
    throw new ConfigError(`userGate rule must be 'tool' or 'tool.param=glob', got: '${raw}'`);
  }
  return { raw, toolGlob: lhs.slice(0, dot), param: lhs.slice(dot + 1), valueGlob };
}

function asRuleList(value: unknown, key: "allow" | "deny"): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError(`userGate.${key} must be an array of rule strings`);
  }
  return value;
}

/** An env assignment's left side; any other spelling is a typo that matches nothing. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `userGate.execEnvVars` -> the shadow set. Absent compiles to the shipped base,
 *  not empty: an absent list silently unshadowing LD_PRELOAD is the wrong silence.
 *  Schema default mirrors the same base (pinned in tests/utils/approvals/rules.test.ts). */
function compileExecEnvVars(value: unknown): ReadonlySet<string> {
  if (value === undefined) return EXEC_ENV_VARS;
  if (!Array.isArray(value)) {
    throw new ConfigError("userGate.execEnvVars must be an array of environment variable names");
  }
  for (const name of value) {
    if (typeof name !== "string" || !ENV_NAME.test(name)) {
      throw new ConfigError(
        `userGate.execEnvVars entries are environment variable names like "LD_PRELOAD", got: ${JSON.stringify(name)}`,
      );
    }
  }
  return new Set(value as string[]);
}

/**
 * Validate + compile the RESOLVED config. Throws ConfigError on anything
 * malformed -- including a missing block or a missing/invalid `default`:
 * the enum check below fails loudly rather than silently mirroring the
 * schema default, which keeps hand-built hosts honest and (via user-gate's
 * catch) fails closed.
 */
export function compileApprovalRules(cfg: ResolvedUserGateConfig): ApprovalRules {
  if (cfg === undefined || cfg === null) {
    throw new ConfigError("userGate: resolved config block is required (the caller must pass getExtensionConfig's block)");
  }
  const def = cfg.default;
  if (def !== "ask" && def !== "allow" && def !== "deny") {
    throw new ConfigError(`userGate.default must be "ask", "allow" or "deny", got: ${JSON.stringify(cfg.default)}`);
  }

  const tools: Array<{ glob: string; params: string[] }> = [];
  if (cfg.tools !== undefined) {
    if (typeof cfg.tools !== "object" || cfg.tools === null || Array.isArray(cfg.tools)) {
      throw new ConfigError("userGate.tools must be an object mapping tool patterns to param-name lists");
    }
    for (const [glob, params] of Object.entries(cfg.tools)) {
      if (glob.trim() === "") throw new ConfigError("userGate.tools keys must be non-empty strings");
      if (!Array.isArray(params) || params.some((p) => typeof p !== "string" || p.trim() === "")) {
        throw new ConfigError(`userGate.tools['${glob}'] must be an array of non-empty param names`);
      }
      tools.push({ glob: glob.trim(), params: params.map((p) => p.trim()) });
    }
  }

  // shellTools: strict -- a half-written overlay is a tool nobody recognized,
  // worse than the crash that names it.
  const shellTools: CompiledShellTool[] = [];
  if (cfg.shellTools !== undefined) {
    if (typeof cfg.shellTools !== "object" || cfg.shellTools === null || Array.isArray(cfg.shellTools)) {
      throw new ConfigError('userGate.shellTools must be an object mapping tool patterns to { shape: "text" | "argv", commandParam?, argsParam?, envParam?, envSpawnGated? }');
    }
    for (const [glob, raw] of Object.entries(cfg.shellTools)) {
      if (glob.trim() === "") throw new ConfigError("userGate.shellTools keys must be non-empty strings");
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new ConfigError(`userGate.shellTools['${glob}'] must be an object: { shape: "text" | "argv", commandParam?, argsParam?, envParam?, envSpawnGated? }`);
      }
      if (raw.shape !== "text" && raw.shape !== "argv") {
        throw new ConfigError(`userGate.shellTools['${glob}'].shape must be "text" or "argv", got: ${JSON.stringify(raw.shape)}`);
      }
      const entry: CompiledShellTool = { glob: glob.trim(), shape: raw.shape };
      for (const key of ["commandParam", "argsParam", "envParam"] as const) {
        const v = raw[key];
        if (v === undefined) continue;
        if (typeof v !== "string" || v.trim() === "") {
          throw new ConfigError(`userGate.shellTools['${glob}'].${key} must be a non-empty string`);
        }
        entry[key] = v.trim();
      }
      if (raw.envSpawnGated !== undefined) {
        if (typeof raw.envSpawnGated !== "boolean") {
          throw new ConfigError(`userGate.shellTools['${glob}'].envSpawnGated must be a boolean`);
        }
        entry.envSpawnGated = raw.envSpawnGated;
      }
      shellTools.push(entry);
    }
  }

  const withSource = (rule: ApprovalRule, source: string): ApprovalRule => ({ ...rule, source });
  return {
    default: def,
    tools,
    shellTools,
    execEnvVars: compileExecEnvVars(cfg.execEnvVars),
    allow: asRuleList(cfg.allow, "allow").map((e) => withSource(parseRule(e as string), "userGate.allow")),
    // An entry equal to a shipped rule is labelled shipped-default either way.
    deny: asRuleList(cfg.deny, "deny").map((e) => {
      const rule = parseRule(e as string);
      return withSource(rule, SHIPPED_DENY_RULES.includes(rule.raw) ? "shipped-default" : "userGate.deny");
    }),
  };
}

function targetMatches(rule: ApprovalRule, target: ApprovalTarget): boolean {
  if (rule.param === null || rule.valueGlob === null) return false;
  if (rule.param !== target.param) return false;
  if (!target.pathy) return globToRegExp(rule.valueGlob).test(target.value);
  if (pathMatchesRule(target.value.split("/").filter(Boolean), rule.valueGlob)) return true;
  return (
    !!target.relative && pathMatchesRule(target.relative.split("/").filter(Boolean), rule.valueGlob)
  );
}

function uniqRules(matched: ApprovalRule[]): ApprovalRule[] {
  const seen = new Set<string>();
  return matched.filter((r) => (seen.has(r.raw) ? false : (seen.add(r.raw), true)));
}

/** The call's first exec shadow: a target marked `execFlag` -- an exec-shaped
 *  flag (bare `-c`/`--rcfile`/`-exec`/tar `-x*`, or their glued `--rcfile=x`
 *  form) or a command-position assignment of a variable whose value IS code /
 *  a trust path (`LD_PRELOAD=`, `PATH=`). Its value picks what really runs or
 *  writes; see the flag-value demotion in decide(). A plain glued DATA flag
 *  (`--color=auto`) is NOT a shadow: demoting on any `=` would hold half of
 *  all commands at the prompt, and the value hides nothing the parse missed
 *  (path-shaped glued values carry their own path target). Exported for
 *  suggestRuleLine, which must name the shadow's PARAM -- cmd/path lines
 *  alone can never lift a demotion. */
export function flagShadowTarget(call: ApprovalCall): ApprovalTarget | null {
  return call.targets.find((t) => t.execFlag === true) ?? null;
}

/** The params that mean something on EVERY shell door (the shellCall
 *  descriptor's shared target vocabulary). The alias anchor is the canonical
 *  name `bash`; rules naming any other tool keep plain glob meaning. */
const SHELL_VOCAB_PARAMS: ReadonlySet<string> = new Set(["cmd", "path", "arg", "env"]);
const SHELL_ANCHOR = "bash";

/**
 * Does one rule speak to this call's tool? Plain glob, plus the shell-family
 * alias: a PARAM rule over shell vocab matching the `bash` anchor covers any
 * `shell`-flagged call. Asymmetries per the file header: one-directional,
 * vocabulary-bounded, and tool-level rules never alias.
 */
function ruleCoversTool(rule: ApprovalRule, call: ApprovalCall): boolean {
  if (globToRegExp(rule.toolGlob).test(call.tool)) return true;
  return (
    call.shell === true &&
    rule.param !== null &&
    SHELL_VOCAB_PARAMS.has(rule.param) &&
    globToRegExp(rule.toolGlob).test(SHELL_ANCHOR)
  );
}

/**
 * deny > allow > default.
 *
 * Shell-family aliasing rides the tool-match (see ruleCoversTool): a
 * bash-anchored PARAM rule over shell vocab decides EVERY shell call.
 *
 * - a tool-level deny (`deny: ["bash"]`) blocks the whole call, no parse needed;
 * - a param deny that matches any target blocks, whatever else matches; bailed calls
 *   carry their analyzed argv0 names (bash triage), so deny reaches those too;
 * The posture then decides, and the three of them are three different promises:
 *
 * - **"allow"**: deny, then run. Nothing else withholds a call -- not a bail, not
 *   an unrecognized tool, not `bailOnToolAllow` model-authored code, not a flag-value
 *   shadow. The deny list is the whole mediation surface of the gate in this posture.
 * - **"ask"**: the allow list is the capability list; everything it does not cover
 *   prompts, and anything the layer could not read prompts too (a bail, an
 *   unrecognized tool, model-authored code that no PARAM rule names).
 * - **"deny"**: the allow list is the capability list; everything else blocks without
 *   a prompt, including the unreadable calls -- unverifiable is not allowed.
 *
 * Inside "ask"/"deny" the details are:
 *
 * - a tool-level allow (`allow: ["bash"]`) allows the whole call, even a command the parser refused 
 *   to analyze (the human said yes to the tool) -- UNLESS the call carries `bailOnToolAllow`
 *   (a tool-level grant never covered model-authored code) or a flag-carrier shadow (below);
 * - flag-value demotion: an allow earned by tool/cmd-level rules ALONE steps back to ask when the
 *   call carries an EXEC shadow (`-c`, `--rcfile=x`, `-exec`, tar's `-x*`, `LD_PRELOAD=`) -- the
 *   flag/assignment's value picks what runs or writes ("flag value cannot be verified"). Glued
 *   DATA flags (`--color=auto`) are not shadows: their values are data, and path-shaped ones carry
 *   their own required path target anyway. Param allows that name paths keep the allow;
 *   a default-posture allow is not a rule and is not demoted;
 * - conversational tools (`question`) allow before the unrecognized-ask branch: no side-effect surface;
 * - otherwise every non-denyOnly target needs an allow, and leftovers fall to the posture above.
 */
export function decide(call: ApprovalCall, rules: ApprovalRules): ApprovalDecision {
  const forTool = (list: ApprovalRule[]) => list.filter((r) => ruleCoversTool(r, call));
  // "allow" is a posture, not a fallback: whoever picked it said the deny list is
  // the only thing that should hold a call. Every withhold below (a bail, a
  // flag-value shadow, model-authored code, an unrecognized tool) exists to stop
  // an ask/deny config from over-reading a rule; none of them outvotes an
  // explicit trust posture.
  const postureAllows = rules.default === "allow";

  const denyTool = forTool(rules.deny).find((r) => r.param === null);
  if (denyTool) {
    return {
      verdict: "deny",
      deniedBy: "rule",
      matched: [denyTool.raw],
      matchedRules: [denyTool],
      reasons: [`tool '${call.tool}' is denied by the userGate rule '${denyTool.raw}'`],
    };
  }

  const denyRules = forTool(rules.deny).filter((r) => r.param !== null);
  const deniedHits = denyRules.flatMap((rule) =>
    call.targets.filter((t) => targetMatches(rule, t)).map((t) => ({ rule, t })),
  );
  if (deniedHits.length > 0) {
    const hitRules = uniqRules(deniedHits.map((h) => h.rule));
    return {
      verdict: "deny",
      deniedBy: "rule",
      matched: hitRules.map((r) => r.raw),
      matchedRules: hitRules,
      reasons: deniedHits.map((h) => `${h.t.param} '${h.t.value}' matches the deny rule '${h.rule.raw}'`),
    };
  }

  const allowTool = forTool(rules.allow).find((r) => r.param === null);
  if (allowTool && !call.bailOnToolAllow) {
    const shadow = flagShadowTarget(call);
    // A rule naming the shadow's exact value IS informed consent to it
    // (`bash.env=NODE_OPTIONS=--require ./p.js` next to `bash`); a rule for
    // some other target is not.
    const shadowConsented =
      shadow !== null && forTool(rules.allow).some((r) => r.param !== null && targetMatches(r, shadow));
    if (shadow && !shadowConsented && !postureAllows) {
      // A tool-level grant is not consent to a value it cannot see. Ask.
      return {
        verdict: "ask",
        matched: [allowTool.raw],
        matchedRules: [allowTool],
        reasons: [
          `flag value cannot be verified ('${shadow.value}'); a tool-level allow alone is not consent to it`,
        ],
      };
    }
    return {
      verdict: "allow",
      matched: [allowTool.raw],
      matchedRules: [allowTool],
      reasons: [`tool '${call.tool}' is allowed by '${allowTool.raw}'`],
    };
  }

  if (call.bailReason && !postureAllows) {
    // Under "ask" the human is told what could not be read; under an allowlist,
    // "could not verify" is not "allowed" at all.
    return rules.default === "deny"
      ? {
          verdict: "deny",
          deniedBy: "default",
          matched: [],
          reasons: [`could not verify the call (${call.bailReason}) and userGate.default is "deny"`],
        }
      : {
          verdict: "ask",
          matched: [],
          reasons: [`could not analyze the call safely: ${call.bailReason}`],
        };
  }

  const allowRules = forTool(rules.allow).filter((r) => r.param !== null);
  const unmatched = call.targets.filter(
    (t) => !t.denyOnly && !allowRules.some((r) => targetMatches(r, t)),
  );
  const covering = uniqRules(call.targets.flatMap((t) => allowRules.filter((r) => targetMatches(r, t))));
  const matched = covering.map((r) => r.raw);
  const provenance = covering.length > 0 ? covering : undefined;

  if (unmatched.length === 0 && call.targets.length > 0) {
    const shadow = flagShadowTarget(call);
    if (shadow && !postureAllows && covering.every((r) => r.param === null || r.param === "cmd")) {
      // Only tool/cmd rules covered it, and the call hides a flag value --
      // the basename says nothing about the glued target (git -c, tar --output).
      // A param rule naming paths IS informed consent, so it keeps the allow.
      return {
        verdict: "ask",
        matched,
        matchedRules: provenance,
        reasons: [`flag value cannot be verified ('${shadow.value}')`],
      };
    }
    return {
      verdict: "allow",
      matched,
      matchedRules: provenance,
      reasons:
        matched.length > 0
          ? [`allowed by ${matched.map((m) => `'${m}'`).join(", ")}`]
          : // Every target is deny-matchable only (an assignments-only segment
            // runs no program): nothing here ever needed a rule.
            [`no target in this call demands an allow rule`],
    };
  }

  // Either nothing needed covering (no targets at all) or something was left over:
  // unrecognized tools always ask, recognized ones fall to the default.
  const naming = unmatched.length > 0 ? unmatched.map((t) => `${t.param} '${t.value}'`).join(", ") : `'${call.tool}'`;
  if (call.bailOnToolAllow && !postureAllows) {
    // The tool-level allow was skipped above; only an explicit param rule may
    // cover this call under an ask/deny posture.
    return rules.default === "deny"
      ? {
          verdict: "deny",
          deniedBy: "default",
          matched,
          matchedRules: provenance,
          reasons: [`no userGate.allow rule covers ${naming} and userGate.default is "deny"`],
        }
      : {
          verdict: "ask",
          matched,
          matchedRules: provenance,
          reasons: [
            unmatched.length > 0
              ? `no userGate.allow param rule covers ${naming}; a tool-level allow and userGate.default are not consent for model-authored page JavaScript`
              : `no userGate.allow param rule covers '${call.tool}'; a tool-level allow is not consent for this call`,
          ],
        };
  }
  if (CONVERSATIONAL_TOOLS.has(call.tool)) {
    // Deny rules already lost; the tool's effect IS the human's answer.
    return {
      verdict: "allow",
      matched: [],
      reasons: [`tool '${call.tool}' is a conversational tool, no side-effect surface: its effect is the human's answer`],
    };
  }
  if (!call.recognized && !postureAllows) {
    // Unrecognized + default deny: the tool was never allowlisted, which under
    // an allowlist IS the answer (asking instead would swallow the mode whole,
    // since most unrecognized tools are MCP tools nobody has listed yet).
    return rules.default === "deny"
      ? {
          verdict: "deny",
          deniedBy: "default",
          matched,
          matchedRules: provenance,
          reasons: [`tool '${call.tool}' is not recognized and no userGate.allow entry names it (userGate.default is "deny")`],
        }
      : {
          verdict: "ask",
          matched,
          matchedRules: provenance,
          reasons: [`tool '${call.tool}' is not recognized by the approvals layer (${naming})`],
        };
  }
  if (rules.default === "allow") {
    return { verdict: "allow", matched, matchedRules: provenance, reasons: [`userGate.default is "allow"`] };
  }
  if (rules.default === "deny") {
    return {
      verdict: "deny",
      deniedBy: "default",
      matched,
      matchedRules: provenance,
      reasons: [`no userGate.allow rule covers ${naming} and userGate.default is "deny"`],
    };
  }
  return {
    verdict: "ask",
    matched,
    matchedRules: provenance,
    reasons:
      unmatched.length > 0
        ? [`no userGate.allow rule covers ${naming} and userGate.default is "ask"`]
        : [`no userGate.allow rule covers '${call.tool}' and userGate.default is "ask"`],
  };
}
