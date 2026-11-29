// The header fence chip. Posture classification and hover wording are pure;
// only fenceGlyph builds JSX. The raw server posture rides the aria-label --
// the title is the human sentence.
import type { JsxChild } from "@utils/jsx";
import { IconBan, IconShield, IconShieldCheck } from "./icons.tsx";

export type FenceState = "on" | "off" | "probe-failed" | "degraded" | "neutral";

export function classifyFence(toolExec: string): FenceState {
  if (toolExec.includes("degraded")) return "degraded";
  if (toolExec.includes("fence: off")) return "off";
  if (toolExec.includes("none -- probe failed")) return "probe-failed";
  if (toolExec.includes("fence: bwrap") || toolExec.includes("fence: seatbelt")) return "on";
  return "neutral";
}

/* One grammar: seatbelt names the backend, a failed probe is an accident
 * ("fence failed"), chosen-off is a choice, degraded adds the respawn-cap
 * truth on top, and an unknown posture claims nothing. A live control rides
 * the toggle hint; a browsed view names the scope limit instead.
 */
export function fenceTitle(state: FenceState, toolExec: string, clickable: boolean, browseView: boolean): string {
  const jail = toolExec.includes("fence: off")
    ? "partial (worker, fence off)"
    : `enabled (worker, ${toolExec.includes("fence: seatbelt") ? "seatbelt" : "bwrap"})`;
  let base: string;
  switch (state) {
    case "on":
      base = `Sandbox Mode: ${jail}`;
      break;
    case "off":
      base = "Sandbox Mode: partial (worker, fence off)";
      break;
    case "probe-failed":
      base = "Sandbox Mode: partial (worker, fence failed)";
      break;
    case "degraded":
      base = `Sandbox Mode: ${jail} -- degraded: broker respawn cap`;
      break;
    case "neutral":
      base = toolExec.includes("inline") ? "Sandbox Mode: off (inline)" : "Sandbox Mode: unknown posture";
      break;
  }
  if (clickable) return `${base} -- click to toggle this session's fence`;
  if (browseView) return `${base} -- the fence toggle acts on live sessions only, not on a viewed log or subagent transcript`;
  return base;
}

/** The chip's icon; the fence-* class is the CSS tint hook and test-pinned. */
export function fenceGlyph(state: FenceState): JsxChild {
  switch (state) {
    case "on":
      return <IconShieldCheck className="fence-on" />;
    case "off":
      return <IconBan className="fence-off" />;
    case "probe-failed":
      return <IconBan className="fence-probe-failed" />;
    case "degraded":
      return <IconShield className="fence-degraded" />;
    case "neutral":
      return <IconShield className="fence-neutral" />;
  }
}
