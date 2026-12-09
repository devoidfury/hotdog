// Named rule-set files for the approval gate: the `config/access/` surface
// from the access-control design ("Configuration layout").
//
// A rule-set file is a STRICT-JSON artifact: { mode, allow[], ask[], deny[] },
// parsed with JSON.parse (comments and trailing commas are fatal, the same
// discipline the extension manifests use), located findings (file, field,
// line/column where locatable), and refused-never-guessed semantics: an
// unknown field or a duplicate key refuses the whole set, because a file is a
// complete artifact, not an overlay -- an unread `allows` typo would silently
// change the posture.
//
// resolveAccessRules() applies the settled precedence, most explicit first:
//   profile list overrides > selected set's lists > inline userGate lists.
// Every layer REPLACES the one below it (never appends): a profile's one-entry
// allow list is exactly the effective allow list whatever the set holds, so
// the design's power-user case -- "deny mode plus one allow rule equals
// exactly one command" -- falls out with no extra machinery.
//
// Selection: the profile's `accessRules` field wins over `userGate.accessRules`
// when both are present -- the same dialect as defaultModel, where the profile
// layer beats the config layer.
//
// Failure posture: a selection that cannot be honored (unreadable name,
// missing file, broken file, unresolvable config dir) REFUSES the set and the
// gate falls back to the most restrictive posture that still runs -- mode
// "deny" over the user's inline lists (profile overrides still replace
// individual lists on top) -- with every finding logged. Never a silent fall
// to the schema defaults (allow mode would admit everything the user did not
// sanction, and a silently dropped deny is worse than a crash), and never a
// brick: deny mode is a designed posture -- the built-in safe set still runs
// and the dangerous six still prompt.

import fs from "node:fs";
import path from "node:path";
import { formatError } from "@core/error.ts";
import { findJsonError, lineColAt, scanTopLevelKeys } from "@utils/jsonc.ts";
import {
  compileApprovalRules,
  parseRule,
  type ApprovalDefault,
  type ApprovalRules,
  type ResolvedUserGateConfig,
} from "./rules.ts";

/** Subdirectory of the config dir holding named rule-set files. Fixed, not a
 *  config key: the design names the directory, not a knob. */
export const ACCESS_SUBPATH = "access";

/** One honest diagnostic: which file, which field, why, where. */
export interface AccessFinding {
  /** "problem" refuses the set (or names an ignored field); "warning" records
   *  a designed behavior the user should see (inline lists replaced). */
  severity: "problem" | "warning";
  /** The rule-set file the finding names, when it is file-level. */
  file?: string;
  /** The offending field ("mode", "allow[2]"), when it is field-level. */
  field?: string;
  message: string;
  line?: number;
  column?: number;
}

/** A validated rule-set file's contents. */
export interface AccessRuleSet {
  mode: ApprovalDefault;
  allow: string[];
  ask: string[];
  deny: string[];
}

export type AccessSetLoad =
  | { ok: true; set: AccessRuleSet }
  | { ok: false; findings: AccessFinding[] };

/** File-stem allowlist mirroring the profile-name discipline (path safety: a
 *  selection is joined onto the access dir, so no separator, no dot-dot, no
 *  absolute path, bounded length). The name is a STEM: ".json" is appended. */
const SET_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SET_NAME_MAX_LEN = 64;

const SET_FIELDS: ReadonlySet<string> = new Set(["mode", "allow", "ask", "deny"]);
const MODES: readonly string[] = ["ask", "allow", "deny"];
const LIST_FIELDS = ["allow", "ask", "deny"] as const;

/** The profile field carrying each list override (ProfileDef, core/config/
 *  profiles.ts). Named in the findings so the log says the key an operator
 *  actually edits, not the effective list it lands on. */
const PROFILE_LIST_KEYS: Record<(typeof LIST_FIELDS)[number], string> = {
  allow: "accessAllow",
  ask: "accessAsk",
  deny: "accessDeny",
};

/**
 * Read + strictly validate one rule-set file. Never throws: every fault is a
 * finding, and any problem refuses the whole set (a partially loaded set is a
 * guessed set).
 */
export function readAccessRuleSet(accessDir: string, name: string): AccessSetLoad {
  if (
    typeof name !== "string" ||
    name.trim() === "" ||
    name.length > SET_NAME_MAX_LEN ||
    !SET_NAME_RE.test(name)
  ) {
    return {
      ok: false,
      findings: [
        {
          severity: "problem",
          message: `rule-set name ${JSON.stringify(String(name))} is not a valid file stem (first char alphanumeric; then alphanumerics, dots, underscores, hyphens; max ${SET_NAME_MAX_LEN} chars; ".json" is appended)`,
        },
      ],
    };
  }

  const file = path.join(accessDir, `${name}.json`);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return {
      ok: false,
      findings: [
        {
          severity: "problem",
          file,
          message:
            code === "ENOENT"
              ? "rule-set file not found"
              : `rule-set file is unreadable: ${formatError(e)}`,
        },
      ],
    };
  }

  const findings: AccessFinding[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const idx = findJsonError(raw);
    if (idx !== null) {
      const { line, column } = lineColAt(raw, idx);
      findings.push({
        severity: "problem",
        file,
        message:
          "not valid strict JSON (the loader parses with JSON.parse: no comments, no trailing commas)",
        line,
        column,
      });
    } else {
      findings.push({
        severity: "problem",
        file,
        message: `failed to parse: ${(e as Error).message}`,
      });
    }
    return { ok: false, findings };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, findings: [{ severity: "problem", file, message: "the rule set must be a JSON object" }] };
  }

  // Key-level findings from the raw text (line numbers survive the parse):
  // unknown fields and duplicate keys both refuse the set.
  const seen = new Set<string>();
  for (const { key, line } of scanTopLevelKeys(raw)) {
    if (!SET_FIELDS.has(key)) {
      findings.push({
        severity: "problem",
        file,
        field: key,
        message: "unknown field (a rule set holds only mode, allow, ask, deny)",
        line,
      });
    } else if (seen.has(key)) {
      findings.push({ severity: "problem", file, field: key, message: "duplicate field", line });
    } else {
      seen.add(key);
    }
  }

  const obj = parsed as Record<string, unknown>;
  const modeRaw = obj.mode;
  if (modeRaw === undefined) {
    findings.push({ severity: "problem", file, field: "mode", message: 'mode is required ("ask", "allow" or "deny")' });
  } else if (typeof modeRaw !== "string" || !MODES.includes(modeRaw)) {
    findings.push({
      severity: "problem",
      file,
      field: "mode",
      message: `mode must be "ask", "allow" or "deny", got: ${JSON.stringify(modeRaw)}`,
    });
  }

  // Lists are optional (absent = empty); every entry must compile under the
  // rule grammar, with the field-level diagnostic the gate gives inline rules.
  const lists: Record<(typeof LIST_FIELDS)[number], string[]> = { allow: [], ask: [], deny: [] };
  for (const field of LIST_FIELDS) {
    const value = obj[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      findings.push({ severity: "problem", file, field, message: "must be an array of rule strings" });
      continue;
    }
    for (let i = 0; i < value.length; i++) {
      try {
        lists[field].push(parseRule(value[i] as string).raw);
      } catch (e) {
        findings.push({ severity: "problem", file, field: `${field}[${i}]`, message: formatError(e) });
      }
    }
  }

  if (findings.length > 0) return { ok: false, findings };
  return {
    ok: true,
    set: { mode: modeRaw as ApprovalDefault, allow: lists.allow, ask: lists.ask, deny: lists.deny },
  };
}

/** The profile's list overrides: each list REPLACES the effective list. */
export interface AccessOverrides {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export interface AccessResolution {
  /** Compiled, decide()-ready rules: the same shape compileApprovalRules
   *  produces from an inline block. */
  rules: ApprovalRules;
  /** Every refusal, ignored field, and fallback, with file/field/line/column
   *  where locatable. Empty on a clean inline resolution. */
  findings: AccessFinding[];
  /** What decided the rules, for the boot log and the swap audit:
   *  "inline", "ruleset <name>", or "fallback (ruleset <name> refused)" --
   *  with a profile list override on top, "profile <accessAllow/...> over
   *  <that base>", so the label never claims a list the profile replaced. */
  source: string;
  /** True when the effective rules are EXACTLY compileApprovalRules(block):
   *  no set selected and no profile override applied. The gate's
   *  "allow and save rule" path writes userGate.allow and dry-runs the block,
   *  so it is only faithful to the running rules under this. */
  pureInline: boolean;
}

/** A readable selection string, or a finding for an unreadable one. An absent
 *  field (undefined/null/empty) is neither: it simply does not select.
 *  Exported for `hotdog rescue`: the diagnostic must read a selection exactly
 *  the way the gate does, never re-guess the semantics. */
type SelectionRead =
  | { ok: true; value: string }
  | { ok: false; finding?: AccessFinding };

export function readSelection(value: unknown, from: string): SelectionRead {
  if (value === undefined || value === null) return { ok: false };
  if (typeof value !== "string") {
    return {
      ok: false,
      finding: {
        severity: "problem",
        field: from,
        message: `must be a rule-set name string, got: ${JSON.stringify(value)}; ignored`,
      },
    };
  }
  const trimmed = value.trim();
  if (trimmed === "") return { ok: false };
  return { ok: true, value: trimmed };
}

/**
 * Resolve the gate's rule source (selection precedence: module header).
 * Compiles through compileApprovalRules, so a malformed rule fails here as
 * loudly as it would inline.
 */
export function resolveAccessRules(input: {
  /** The resolved userGate block: inline lists + default + everything else. */
  block: ResolvedUserGateConfig;
  /** <configDir>/access, or null when the config dir is unresolvable. */
  accessDir: string | null;
  /** The profile's accessRules field; a readable string wins over
   *  block.accessRules. */
  profileSelection?: unknown;
  /** The profile's list overrides; each replaces the effective list. */
  profileOverrides?: AccessOverrides;
}): AccessResolution {
  const { block, accessDir, profileSelection, profileOverrides } = input;
  const findings: AccessFinding[] = [];

  // Profile layer wins; an unreadable field is ignored loudly, a readable but
  // unhonorable one takes the failure posture.
  let selection: string | null = null;
  const profileSel = readSelection(profileSelection, "profile accessRules");
  if (profileSel.ok) selection = profileSel.value;
  else if (profileSel.finding) findings.push(profileSel.finding);
  if (selection === null) {
    const blockSel = readSelection(block.accessRules, "userGate.accessRules");
    if (blockSel.ok) selection = blockSel.value;
    else if (blockSel.finding) findings.push(blockSel.finding);
  }

  // Baseline: the inline lists; the selected set replaces them wholesale.
  let mode: ApprovalDefault | null = null;
  let allow = block.allow ?? [];
  let ask = block.ask ?? [];
  let deny = block.deny ?? [];
  let source = "inline";

  if (selection !== null) {
    const load =
      accessDir === null
        ? {
            ok: false as const,
            findings: [
              {
                severity: "problem" as const,
                message: `rule set "${selection}" is selected but the config dir is unresolvable, so <configDir>/${ACCESS_SUBPATH}/ cannot be read`,
              },
            ],
          }
        : readAccessRuleSet(accessDir, selection);
    if (load.ok) {
      mode = load.set.mode;
      allow = load.set.allow;
      ask = load.set.ask;
      deny = load.set.deny;
      source = `ruleset ${selection}`;
      const replaced = LIST_FIELDS.filter((f) => (block[f]?.length ?? 0) > 0);
      if (replaced.length > 0) {
        findings.push({
          severity: "warning",
          message: `rule set "${selection}" replaces the inline userGate.${replaced.join("/")} ${replaced.length === 1 ? "list" : "lists"} (${replaced.map((f) => `${f}: ${block[f]?.length}`).join(", ")})`,
        });
      }
    } else {
      findings.push(...load.findings);
    }
  }

  if (selection !== null && mode === null) {
    // The selection cannot be honored: the most restrictive posture that
    // still runs. The inline lists (plus any profile overrides below) are the
    // user's own words and stay in force; the mode does not get to guess.
    mode = "deny";
    findings.push({
      severity: "problem",
      message: `rule set "${selection}" was refused; the gate runs on the most restrictive fallback (mode "deny" over the inline rule lists) until the file or the selection is fixed`,
    });
    source = `fallback (ruleset ${selection} refused)`;
  }

  // Profile overrides: each readable list replaces the effective list. The
  // grammar is validated by the compile below, so a malformed entry fails
  // closed exactly like a malformed inline rule. A replacement is never quiet:
  // displacing a NON-EMPTY list pushes the warning the set replacement above
  // pushes, on the same surface (the gate logs findings at boot and at every
  // swap), and the source stops calling the result "inline".
  let overrideApplied = false;
  const overriddenKeys: string[] = [];
  const displaced: Array<{ field: string; count: number }> = [];
  for (const field of LIST_FIELDS) {
    const override = profileOverrides?.[field];
    if (override === undefined) continue;
    if (!Array.isArray(override)) {
      findings.push({
        severity: "problem",
        field: `profile ${field}`,
        message: `the profile's ${field} override must be an array of rule strings, got: ${JSON.stringify(override)}; ignored`,
      });
      continue;
    }
    overrideApplied = true;
    overriddenKeys.push(PROFILE_LIST_KEYS[field]);
    const effective = field === "allow" ? allow : field === "ask" ? ask : deny;
    if (effective.length > 0) displaced.push({ field, count: effective.length });
    if (field === "allow") allow = override;
    else if (field === "ask") ask = override;
    else deny = override;
  }
  if (displaced.length > 0) {
    findings.push({
      severity: "warning",
      message: `the profile's ${overriddenKeys.join("/")} replaces the effective userGate.${displaced.map((d) => d.field).join("/")} ${displaced.length === 1 ? "list" : "lists"} (${displaced.map((d) => `${d.field}: ${d.count}`).join(", ")})`,
    });
  }
  if (overrideApplied) source = `profile ${overriddenKeys.join("/")} over ${source}`;

  const rules = compileApprovalRules({
    ...block,
    default: mode ?? block.default,
    allow,
    ask,
    deny,
  });
  return { rules, findings, source, pureInline: selection === null && !overrideApplied };
}