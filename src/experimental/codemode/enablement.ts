// Effective enablement, per agent. The chain is:
//
//   sauce enabled  ->  codemode OFF for every agent (hard gate)
//   else: profile `codeMode` bool  >  config `codeMode.enabled` (default false)
//
// codemode is DEPRECATED in favor of sauce (owner directive), so the gate
// sits above the whole chain: while sauce is enabled codemode is off in
// EVERY configuration -- the profile bool and an explicit `codeMode.enabled`
// have nothing to override, because no configuration may enable both. The
// incoherence the gate forbids: codemode's full-tilt shadow subtracts
// sauce's tools off the wire while codemode is enabled (the `sauce` tool is
// neither keep-direct nor pinned), so "both on" means sauce is hidden behind
// codemode's surface. With the hard gate both-on is unreachable, so the
// incoherence cannot arise -- no override re-creates it.
//
// "sauce enabled" is a conjunction of two signals, each false-safe:
//
//   - LOADED: the `sauce` tool sits in core.toolRegistry. Its TOOLS_REGISTER
//     hook runs only when the loader imported the sauce module, and
//     selection filters `sauce.enabled: false` out BEFORE import
//     (getExtensionsToLoad -> isExtensionEnabled), so a killed sauce never
//     registers its tool; unload() removes it again. The name is MIRRORED
//     below rather than imported: the two experimental extensions stay
//     independent -- loading codemode must never require sauce to ship, load,
//     or even exist (sauce/shadow.ts states the mirror rule from its side);
//     a test pins the mirror against drift.
//   - NOT KILLED: the resolved `sauce.enabled` (the uniform seam's switch)
//     is not false. A post-boot flip to false leaves the loaded sauce running
//     (restart-bound), but the live "sauce off" statement still reads as off
//     here and the chain below resumes.
//
// Sauce absent -> no tool -> the chain decides (default false: opt-in tier).
// Sauce loaded but killed -> the gate kept it out of the load set (or the
// live edit says off) -> the chain decides.
//
// Below the gate the chain is untouched: a profile's boolean wins in BOTH
// directions (`codeMode: false` opts one profile out of a session the default
// leaves on, `codeMode: true` opts one back into one the default left off --
// while sauce is NOT enabled). Non-boolean profile values are ignored (a
// typo'd `codeMode: "yes"` must not silently read as false). The experimental
// tier stays the outer gate: nothing here runs unless `@experimental` loaded
// the extension. The uniform pre-load kill `codemode.enabled` is untouched
// and stays default true: false there means codemode never loads at all,
// independent of this gate.
//
// Read per use (hook fire), so a profile switch and a live config edit land
// on the next request. The profile comes from the AGENT's own profileName
// (worker agents carry their worker profile, never the session's); without a
// reachable profileManager (test hosts) the global config decides.

import { getExtensionConfig } from "@core/extensions/types.ts";
import type { CoreContext } from "@core/extensions/types.ts";

/** The config key this extension's configSchema registers. */
export const CODEMODE_CONFIG_KEY = "codeMode";

/** The uniform seam's switch for sauce: camelCase of its extension name. */
const SAUCE_CONFIG_KEY = "sauce";

/** Mirrors sauce's SAUCE_TOOL_NAME (src/experimental/sauce/options.ts):
 *  the tool its TOOLS_REGISTER hook registers. Mirrored, NOT imported --
 *  the two experimental extensions stay independent (the same rule
 *  sauce/shadow.ts states from its side); a test pins the mirror against
 *  drift. */
export const SAUCE_TOOL_NAME = "sauce";

/** sauce enabled == loaded AND its uniform switch not false. Both conjuncts
 *  are false-safe (see header): sauce absent -> no tool; sauce killed at
 *  selection -> the gate kept it out of the load set, so no tool; a
 *  post-boot `sauce.enabled: false` -> the config conjunct reads the live
 *  statement. */
function sauceEnabled(core: CoreContext): boolean {
  return (
    core.toolRegistry.has(SAUCE_TOOL_NAME) &&
    getExtensionConfig<{ enabled?: boolean }>(core, SAUCE_CONFIG_KEY).enabled !== false
  );
}

/** Resolve whether codemode is on for ONE agent. The hard gate first: with
 *  sauce enabled, codemode is off for EVERY agent -- no profile bool or
 *  explicit `codeMode.enabled` re-enables it (no configuration may enable
 *  both). Otherwise the pre-existing chain: the profile's boolean override
 *  if present, else the global `codeMode.enabled` default (false). */
export function codeModeEnabledFor(core: CoreContext, agent: unknown): boolean {
  if (sauceEnabled(core)) return false;
  const profileName = (agent as { profileName?: string } | undefined)?.profileName;
  const profile = profileName
    ? core.resolved?.profileManager?.getProfile(profileName)
    : null;
  const flag = (profile as { codeMode?: unknown } | null | undefined)?.codeMode;
  if (typeof flag === "boolean") return flag;
  // Default false: the tier is opt-in, so an absent key reads as off.
  return getExtensionConfig<{ enabled?: boolean }>(core, CODEMODE_CONFIG_KEY).enabled === true;
}