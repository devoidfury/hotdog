// Seam-level tests for utils/file-rank.ts, called directly (no DOM, no wire):
// the tier order both consumers share -- the webui's Ctrl+K palette and the
// file-attachment @ provider. The palette's end-to-end ranking rides the DOM
// reply in tests/dom-helper/palette.test.ts; the provider's rides a temp tree
// in tests/extensions/file-attachment-completions.test.ts.

import { describe, it, expect } from "bun:test";
import { rankFiles } from "@utils/file-rank.ts";

describe("rankFiles (pure)", () => {
  it("basename prefix > basename substring; ties shallower first, then by path", () => {
    const m = (path: string) => ({ root: "/rt", path });
    const ranked = rankFiles(
      [
        m("other/zz_gamma.ts"),
        m("src/gamma-long.ts"),
        m("a/b/c/gamma-deep.ts"),
        m("gamma.ts"),
        m("mm/gamma2.ts"),
        m("zz/gamma1.ts"),
      ],
      "gamma",
    ).map((x) => x.path);
    expect(ranked).toEqual([
      "gamma.ts", // prefix, depth 1
      "mm/gamma2.ts", // prefix, depth 2; path-sort beats src/ and zz/
      "src/gamma-long.ts", // prefix, depth 2
      "zz/gamma1.ts", // prefix, depth 2
      "a/b/c/gamma-deep.ts", // prefix, depth 4
      "other/zz_gamma.ts", // substring tier, last
    ]);
  });

  it("a basename hit outranks a hit that only rides in a directory", () => {
    // Equal depth, so the tier is the only thing separating these two: the
    // basename carries the term in one and only an ancestor dir in the other.
    const m = (path: string) => ({ root: "/r", path });
    expect(
      rankFiles([m("src/agent/foo.ts"), m("x/src/myagent.ts")], "agent").map((x) => x.path),
    ).toEqual(["x/src/myagent.ts", "src/agent/foo.ts"]);
  });

  it("empty term and empty list are inert", () => {
    expect(rankFiles([], "x")).toEqual([]);
    const one = [{ root: "/r", path: "a.txt" }];
    expect(rankFiles(one, "")).toEqual(one);
  });

  it("path terms: tier 0 needs the basename prefix AND the rest matched in the dirs", () => {
    const m = (path: string) => ({ root: "/rt", path });
    const fixture = [
      m("index2.ts"), // basename starts with "ind" but no "tests" dir -> tier 1
      m("tests/dom-helper/index.ts"), // tier 0, deeper
      m("tests/index.ts"), // tier 0, shallower: the legit basename hit that MAY outrank
    ];
    expect(rankFiles(fixture, "tests/ind").map((x) => x.path)).toEqual([
      "tests/index.ts",
      "tests/dom-helper/index.ts",
      "index2.ts",
    ]);
    // @dom-helper/: a path-segment-only match still beats a non-match,
    // so the dom-helper file tops the shallow decoy.
    expect(rankFiles([m("index2.ts"), m("tests/dom-helper/index.ts")], "dom-helper/").map((x) => x.path)).toEqual([
      "tests/dom-helper/index.ts",
      "index2.ts",
    ]);
  });
});
describe("rankFiles: a clean prefix on the typed segment outranks a substring hit", () => {
  it("prefix-on-last beats a shallower mid-name hit, whatever the old depth tiebreak said", () => {
    const m = (path: string) => ({ root: "/r", path });
    // "zz" only confirms the dir; "agent" is the segment being typed. The
    // root-level file matches it mid-name and sorts shallower, so the depth
    // tiebreak alone would have put it first.
    expect(
      rankFiles([m("bigagent.md"), m("docs/agent.md")], "zz/agent").map((x) => x.path),
    ).toEqual(["docs/agent.md", "bigagent.md"]);
  });

  it("the dir-confirming prefix still leads both", () => {
    const m = (path: string) => ({ root: "/r", path });
    expect(
      rankFiles([m("bigagent.md"), m("docs/agent.md"), m("zz/agent.md")], "zz/agent").map((x) => x.path),
    ).toEqual(["zz/agent.md", "docs/agent.md", "bigagent.md"]);
  });
});
