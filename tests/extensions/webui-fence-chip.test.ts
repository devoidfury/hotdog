// fence-chip pure half. The glyph classes stay pinned by the fence matrix in
// tests/dom-helper/app-logs.test.tsx.
import { describe, it, expect } from "bun:test";
import { classifyFence, fenceTitle } from "@extensions/webui/ui/fence-chip.tsx";

describe("classifyFence", () => {
  it("names the confined postures, the chosen-off, and the failed probe", () => {
    expect(classifyFence("worker (fence: bwrap)")).toBe("on");
    expect(classifyFence("worker (fence: seatbelt)")).toBe("on");
    expect(classifyFence("worker (fence: off)")).toBe("off");
    expect(classifyFence("worker (none -- probe failed)")).toBe("probe-failed");
  });
  it("reads inline and unknown as neutral", () => {
    expect(classifyFence("inline (unfenced)")).toBe("neutral");
    expect(classifyFence("")).toBe("neutral");
    expect(classifyFence("something new from the server")).toBe("neutral");
  });
  it("degraded outranks everything (the cap truth leads)", () => {
    expect(classifyFence("worker (fence: bwrap [degraded: respawn cap])")).toBe("degraded");
    expect(classifyFence("worker (fence: off [degraded: respawn cap])")).toBe("degraded");
  });
});

describe("fenceTitle", () => {
  it("states the jail for a live control and rides the toggle hint", () => {
    expect(fenceTitle("on", "worker (fence: bwrap)", true, false)).toBe(
      "Sandbox Mode: enabled (worker, bwrap) -- click to toggle this session's fence",
    );
    expect(fenceTitle("on", "worker (fence: seatbelt)", false, false)).toBe(
      "Sandbox Mode: enabled (worker, seatbelt)",
    );
  });
  it("reads chosen-off and failed-probe as partial, in different words", () => {
    expect(fenceTitle("off", "worker (fence: off)", false, false)).toBe("Sandbox Mode: partial (worker, fence off)");
    expect(fenceTitle("probe-failed", "worker (none -- probe failed)", false, false)).toBe(
      "Sandbox Mode: partial (worker, fence failed)",
    );
  });
  it("degraded names the respawn cap ON TOP of the jail sentence", () => {
    expect(fenceTitle("degraded", "worker (fence: off)", false, false)).toBe(
      "Sandbox Mode: partial (worker, fence off) -- degraded: broker respawn cap",
    );
  });
  it("neutral claims only what inline proves", () => {
    expect(fenceTitle("neutral", "inline (unfenced)", false, false)).toBe("Sandbox Mode: off (inline)");
    expect(fenceTitle("neutral", "", false, false)).toBe("Sandbox Mode: unknown posture");
  });
  it("a browsed view names the scope limit instead of the toggle", () => {
    expect(fenceTitle("on", "worker (fence: bwrap)", false, true)).toContain("live sessions only");
    expect(fenceTitle("on", "worker (fence: bwrap)", true, false)).toContain("click to toggle");
  });
});
