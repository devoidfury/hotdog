import { describe, it, expect } from "bun:test";
import { makeRng } from "../fuzz/prng.ts";
import {
  classifyGitignore,
  compileGitignore,
  compileIgnoreLayer,
  MAX_GITIGNORE_RULES,
  MAX_GITIGNORE_RULE_TOKENS,
  MAX_GITIGNORE_RULE_ARITY,
} from "@utils/gitignore.ts";

// Distinct never-matching rule bodies for cap fixtures.
const fillers = (k: number): string[] => Array.from({ length: k }, (_, i) => `pad${i}.pad`);

describe("compileGitignore", () => {
  const gitignore = (content: string) => compileGitignore(content);

  describe("basic patterns", () => {
    it("includes everything when gitignore is empty", () => {
      const filter = gitignore("");
      expect(filter("src/index.ts")).toBe(true);
      expect(filter("README.md")).toBe(true);
      expect(filter("a/b/c/d.txt")).toBe(true);
    });

    it("ignores files matching a simple name pattern", () => {
      const filter = gitignore("*.log");
      expect(filter("app.log")).toBe(false);
      expect(filter("debug.log")).toBe(false);
      expect(filter("src/app.log")).toBe(false);
      expect(filter("app.js")).toBe(true);
      expect(filter("README.md")).toBe(true);
    });

    it("ignores exact filenames", () => {
      const filter = gitignore("Thumbs.db");
      expect(filter("Thumbs.db")).toBe(false);
      expect(filter("src/Thumbs.db")).toBe(false);
      expect(filter("other.db")).toBe(true);
    });

    it("ignores directory names", () => {
      const filter = gitignore("node_modules");
      expect(filter("node_modules")).toBe(false);
      expect(filter("node_modules/index.js")).toBe(false);
      expect(filter("src/node_modules/pkg/index.js")).toBe(false);
      expect(filter("src/index.js")).toBe(true);
    });

    it("handles directory-only patterns with trailing slash", () => {
      const filter = gitignore("build/");
      expect(filter("build")).toBe(false);
      expect(filter("build/output.js")).toBe(false);
      expect(filter("src/build")).toBe(false);
      expect(filter("src/build/output.js")).toBe(false);
      expect(filter("buildfile.txt")).toBe(true);
    });
  });

  describe("wildcard patterns", () => {
    it("handles single-character wildcard ?", () => {
      const filter = gitignore("?.txt");
      expect(filter("a.txt")).toBe(false);
      expect(filter("b.txt")).toBe(false);
      expect(filter("ab.txt")).toBe(true);
      expect(filter(".txt")).toBe(true);
    });

    it("handles ** for recursive matching", () => {
      const filter = gitignore("**/test");
      expect(filter("test")).toBe(false);
      expect(filter("src/test")).toBe(false);
      expect(filter("a/b/c/test")).toBe(false);
      expect(filter("testing")).toBe(true);
    });

    it("handles **/ prefix pattern", () => {
      const filter = gitignore("**/node_modules");
      expect(filter("node_modules")).toBe(false);
      expect(filter("src/node_modules")).toBe(false);
      expect(filter("a/b/node_modules/pkg")).toBe(false);
    });

    it("treats a ** not adjacent to / as a greedy wildcard that crosses /", () => {
      // "foo**bar" is NOT the `**/` rule; it compiles to foo.*bar -- it may
      // cross directories, unlike a single *.
      const filter = gitignore("foo**bar");
      expect(filter("foobar")).toBe(false);
      expect(filter("fooXbar")).toBe(false);
      expect(filter("foo/x/bar")).toBe(false);
      expect(filter("fooXbaz")).toBe(true);
    });

    it("handles character classes", () => {
      const filter = gitignore("*.[oa]");
      // Pattern ".*[oa]" matches files with .o or .a extension
      expect(filter("file.o")).toBe(false);
      expect(filter("file.a")).toBe(false);
      expect(filter("file.b")).toBe(true);
    });
  });

  describe("anchored patterns", () => {
    it("patterns with / are anchored to root", () => {
      const filter = gitignore("src/build");
      expect(filter("src/build")).toBe(false);
      expect(filter("src/build/output.js")).toBe(false);
      expect(filter("other/src/build")).toBe(true);
    });

    it("patterns without / match anywhere", () => {
      const filter = gitignore("build");
      expect(filter("build")).toBe(false);
      expect(filter("src/build")).toBe(false);
      expect(filter("a/b/build")).toBe(false);
    });
  });

  describe("negation patterns", () => {
    it("re-includes files with ! negation", () => {
      const filter = gitignore("*.log\n!important.log");
      expect(filter("debug.log")).toBe(false);
      expect(filter("app.log")).toBe(false);
      expect(filter("important.log")).toBe(true);
    });

    it("negation is processed in order (last match wins)", () => {
      const filter = gitignore("*.log\n!important.log\n!secret.log\n*.log");
      // Last rule (*.log) wins for all .log files
      expect(filter("debug.log")).toBe(false);
      expect(filter("important.log")).toBe(false);
      expect(filter("secret.log")).toBe(false);
    });

    it("negation works with recursive patterns", () => {
      const filter = gitignore("build/\n!important.log");
      expect(filter("build/output.js")).toBe(false);
      expect(filter("important.log")).toBe(true);
    });
  });

  describe("comments and blank lines", () => {
    it("ignores comment lines", () => {
      const filter = gitignore("# This is a comment\n*.log");
      expect(filter("app.log")).toBe(false);
      expect(filter("app.js")).toBe(true);
    });

    it("ignores blank lines", () => {
      const filter = gitignore("\n\n*.log\n\n");
      expect(filter("app.log")).toBe(false);
      expect(filter("app.js")).toBe(true);
    });

    it("trims trailing whitespace from patterns", () => {
      const filter = gitignore("*.log   ");
      expect(filter("app.log")).toBe(false);
    });
  });

  describe("complex real-world scenarios", () => {
    it("handles a typical gitignore", () => {
      const filter = gitignore(`
# Dependencies
node_modules/

# Build output
dist/
build/

# Environment files
.env
.env.local

# IDE
.vscode/
.idea/

# OS files
.DS_Store
*.swp

# Logs
*.log

# Re-include important env
!.env.example
`);

      expect(filter("src/index.ts")).toBe(true);
      expect(filter("README.md")).toBe(true);
      expect(filter("node_modules/lodash/index.js")).toBe(false);
      expect(filter("dist/bundle.js")).toBe(false);
      expect(filter("build/output.css")).toBe(false);
      expect(filter(".env")).toBe(false);
      expect(filter(".env.local")).toBe(false);
      expect(filter(".env.example")).toBe(true);
      expect(filter(".vscode/settings.json")).toBe(false);
      expect(filter(".idea/workspace.xml")).toBe(false);
      expect(filter(".DS_Store")).toBe(false);
      expect(filter("debug.log")).toBe(false);
      expect(filter("app.js.swp")).toBe(false);
    });

    it("handles nested directory patterns", () => {
      const filter = gitignore("src/__tests__/coverage");
      expect(filter("src/__tests__/coverage/lcov.info")).toBe(false);
      expect(filter("__tests__/coverage")).toBe(true);
    });

    it("works as a .filter() predicate", () => {
      const filter = gitignore("*.log\nnode_modules/");

      const files = [
        "src/index.ts",
        "src/utils.ts",
        "debug.log",
        "node_modules/lodash/index.js",
        "README.md",
        "build.log",
        "src/helper.ts",
      ];

      const visible = files.filter(filter);
      expect(visible).toEqual([
        "src/index.ts",
        "src/utils.ts",
        "README.md",
        "src/helper.ts",
      ]);
    });
  });

  describe("edge cases", () => {
    it("handles paths with multiple slashes", () => {
      const filter = gitignore("*.log");
      expect(filter("src//index//app.log")).toBe(false);
      expect(filter("src//index.ts")).toBe(true);
    });

    it("handles single-character filenames", () => {
      const filter = gitignore("a");
      expect(filter("a")).toBe(false);
      expect(filter("b")).toBe(true);
    });

    it("returns true for paths when no rules match", () => {
      const filter = gitignore("*.log");
      expect(filter("anything.xyz")).toBe(true);
    });
  });

  describe("implicit patterns", () => {
    it("ignores .git by default", () => {
      const filter = compileGitignore("");
      expect(filter(".git")).toBe(false);
      expect(filter(".git/HEAD")).toBe(false);
      expect(filter(".git/objects/pack")).toBe(false);
      expect(filter("src/index.ts")).toBe(true);
    });

    it("user rules can override implicit patterns with negation", () => {
      const filter = compileGitignore("!.git");
      expect(filter(".git")).toBe(true);
      expect(filter(".git/HEAD")).toBe(true);
    });

    it("allows custom implicit patterns", () => {
      const filter = compileGitignore("", { implicitPatterns: ["node_modules", ".venv"] });
      expect(filter("node_modules/lodash/index.js")).toBe(false);
      expect(filter(".venv/bin/python")).toBe(false);
      expect(filter("src/index.ts")).toBe(true);
    });

    it("disables implicit patterns when set to empty array", () => {
      const filter = compileGitignore("", { implicitPatterns: [] });
      expect(filter(".git")).toBe(true);
      expect(filter(".git/HEAD")).toBe(true);
      expect(filter("src/index.ts")).toBe(true);
    });

    it("implicit patterns are applied before user rules (so user negation works)", () => {
      // .git is implicitly ignored, but user explicitly ignores *.log too
      const filter = compileGitignore("*.log\n!important.log");
      expect(filter(".git/config")).toBe(false);
      expect(filter("debug.log")).toBe(false);
      expect(filter("important.log")).toBe(true);
    });
  });
});

describe("classifyGitignore", () => {
  it("returns the last matching rule's verdict: ignore, reinclude, or null for no match", () => {
    const classify = classifyGitignore("*.log\n!important.log\n", { implicitPatterns: [] });
    expect(classify("debug.log")).toBe("ignore");
    expect(classify("important.log")).toBe("reinclude");
    expect(classify("app.js")).toBeNull();
    // Last match wins in both directions: re-negating a re-included name.
    const flipped = classifyGitignore("*.log\n!important.log\nimportant.log", { implicitPatterns: [] });
    expect(flipped("important.log")).toBe("ignore");
  });

  it("applies implicitPatterns first, like compileGitignore", () => {
    const classify = classifyGitignore("src/index.ts");
    expect(classify(".git")).toBe("ignore"); // the .git implicit default
    expect(classify(".git/HEAD")).toBe("ignore");
    expect(classify("src/index.ts")).toBe("ignore");
    expect(classify("README.md")).toBeNull(); // no rule matched (compileGitignore says keep)

    const custom = classifyGitignore("", { implicitPatterns: ["node_modules", ".venv"] });
    expect(custom("node_modules/lodash/index.js")).toBe("ignore");
    expect(custom(".git/HEAD")).toBeNull(); // the default .git is replaced, not extended
  });

  it("a user negation overrides an implicit pattern", () => {
    expect(classifyGitignore("!.git")(".git/HEAD")).toBe("reinclude");
    expect(classifyGitignore("", { implicitPatterns: [] })(".git/HEAD")).toBeNull();
  });

  it("compileGitignore agrees: keep exactly when the verdict is not ignore", () => {
    const cases: [string, string][] = [
      ["*.log\n!important.log", "app.log"],
      ["*.log\n!important.log", "important.log"],
      ["*.log\n!important.log", "app.js"],
      ["", ".git/HEAD"],
      ["!.git", ".git/HEAD"],
      ["dist/", "dist/bundle.js"],
    ];
    for (const [content, path] of cases) {
      for (const implicit of [undefined, [] as string[]]) {
        const options = implicit === undefined ? undefined : { implicitPatterns: implicit };
        const verdict = classifyGitignore(content, options)(path);
        const keep = compileGitignore(content, options)(path);
        expect(keep).toBe(verdict !== "ignore");
      }
    }
  });
});

describe("compiled rule cap (H1)", () => {
  const N = MAX_GITIGNORE_RULES;
  // Count rule positions against exactly the content (no implicit .git).
  const gitignore = (content: string) => compileGitignore(content, { implicitPatterns: [] });

  it("the first N rules apply; rules past the cap observably do not", () => {
    // Rule 1 ignores *.log; filler takes rules 2..N-1; the negation lands
    // exactly at rule N -- still inside the budget, last match still wins.
    const atCap = gitignore(["*.log", ...fillers(N - 2), "!important.log"].join("\n"));
    expect(atCap("important.log")).toBe(true);
    expect(atCap("debug.log")).toBe(false);

    // One filler more pushes the negation past N: it no longer applies.
    const overCap = gitignore(["*.log", ...fillers(N - 1), "!important.log"].join("\n"));
    expect(overCap("important.log")).toBe(false);
    expect(overCap("debug.log")).toBe(false);
  });

  it("truncation drops plain ignores past the cap too", () => {
    const content = [...fillers(N), "*.zzz"].join("\n");
    expect(gitignore(content)("a.zzz")).toBe(true); // rule N+1: gone
  });

  it("implicit patterns consume the budget, prepended first", () => {
    // 1 implicit + (N-2) filler + negation at N: inside.
    const inside = classifyGitignore([...fillers(N - 2), "!pad-implicit"].join("\n"), {
      implicitPatterns: ["pad-implicit"],
    });
    expect(inside("pad-implicit")).toBe("reinclude");
    // 1 implicit + (N-1) filler + negation at N+1: dropped, implicit stands.
    const outside = classifyGitignore([...fillers(N - 1), "!pad-implicit"].join("\n"), {
      implicitPatterns: ["pad-implicit"],
    });
    expect(outside("pad-implicit")).toBe("ignore");
  });

  it("comments and blank lines do not consume the budget", () => {
    const decorated = Array.from({ length: N }, (_, i) => `# c${i}\n\npad${i}.pad`).join("\n");
    expect(gitignore(decorated)(`pad${N - 1}.pad`)).toBe(false); // still N rules, not 3N
  });

  it("an oversized dense file stays compilable and bounded (first N keep)", () => {
    // 10k rules: compile succeeds, only the first N decide verdicts.
    const many = Array.from({ length: 10_000 }, (_, i) => `d${i}.dat`).join("\n");
    const filter = gitignore(many);
    expect(filter("d0.dat")).toBe(false); // within the first N
    expect(filter("d9999.dat")).toBe(true); // past the cap
  });
});

describe("per-rule token budget (J2)", () => {
  const T = MAX_GITIGNORE_RULE_TOKENS;
  const gitignore = (content: string) => compileGitignore(content, { implicitPatterns: [] });

  // Collapse equivalence: a chained dirGlob and the single-token pattern it
  // collapses to must verdict identically on every path of the matrix (the
  // fuzz oracle suite re-checks the same dialect differentially; these pins
  // die if the collapse is deleted or widened).
  const EQUIV: [string, string][] = [
    ["**/" + "**/x", "**/x"],
    ["**/".repeat(4) + "x", "**/x"],
    ["a/**/**/b", "a/**/b"],
    ["**/**/a/**/**/b", "**/a/**/b"],
    ["a/" + "**/**/b" + "/c", "a/**/b/c"],
    ["**/**/x/", "**/x/"],
    ["**/**", "**"],
    // Uncollapsed this chain is over budget and vanishes; collapsed it is
    // 2 tokens. This pair is what reddens a collapse deletion.
    ["**/".repeat(70) + "x", "**/x"],
  ];
  const MATRIX = [
    "x", "a/x", "a/b/x", "a/b/c/x", "ax/b/x", "x/y", "a/x/y", "q/x/y",
    "a/b", "a/b/c", "a/b/x/y", "z", "b/x", "a/q/b/x", "a/b/x/deep.txt",
  ];
  it("chained `**/` patterns verdict identically to the collapsed single form", () => {
    for (const [chained, single] of EQUIV) {
      const a = gitignore(chained);
      const b = gitignore(single);
      for (const path of MATRIX) {
        expect([chained, path, a(path)]).toEqual([chained, path, b(path)]);
      }
    }
    // Non-vacuity: the matrix actually exercises ignored verdicts.
    expect(gitignore("**/**/x")("a/b/x")).toBe(false);
    expect(gitignore("**/**/x")("a/b")).toBe(true);
  });

  it("collapse runs before the budget: 500 chained `**/` compile (5 tokens after collapse) and still ignore", () => {
    // Character-truncation of this body would be catastrophic; collapse makes
    // the whole rule fit the budget, so it compiles whole and ignores.
    const filter = gitignore("**/".repeat(500) + "q.js");
    expect(filter("deep/path/q.js")).toBe(false);
    expect(filter("q.js")).toBe(false);
    expect(filter("deep/path/r.js")).toBe(true);
  });

  it("an over-budget rule is DROPPED whole: the file it would ignore appears", () => {
    // Literal chain of T+1 units: would ignore its exact name, but drops.
    const over = gitignore("a".repeat(T + 1));
    expect(over("a".repeat(T + 1))).toBe(true); // dropped, not truncated:
    expect(over("a".repeat(T))).toBe(true); // a truncation to T units would match here
    // Wildcard mix priced at T+1 with in-budget arity (4): cost alone drops it.
    const overW = gitignore("a**".repeat(4) + "z".repeat(T - 8) + "s");
    expect(overW("aaaa" + "z".repeat(T - 8) + "s")).toBe(true);
  });

  it("a just-under-budget rule still ignores (budget boundary inclusive)", () => {
    const at = gitignore("a".repeat(T));
    expect(at("a".repeat(T))).toBe(false);
    // cost exactly T, arity 4: compiles whole and ignores.
    const cs = gitignore("a**".repeat(4) + "z".repeat(T - 9) + "s");
    expect(cs("aaaa" + "z".repeat(T - 9) + "s")).toBe(false);
  });

  it("an over-budget rule consumes its rule-cap slot (first N lines win, file order)", () => {
    const N = MAX_GITIGNORE_RULES;
    const bomb = "a".repeat(T + 1);
    // bomb lands on slot N-1, the negation exactly on slot N: it applies.
    const atCap = gitignore(["*.log", ...fillers(N - 3), bomb, "!important.log"].join("\n"));
    expect(atCap("important.log")).toBe(true);
    expect(atCap("debug.log")).toBe(false);
    // One filler more pushes the negation past the cap: dropped.
    const overCap = gitignore(["*.log", ...fillers(N - 2), bomb, "!important.log"].join("\n"));
    expect(overCap("important.log")).toBe(false);
  });

  it("an over-budget negation drops too: the file stays ignored (same posture as past-cap rules)", () => {
    // The body ends in .log so it would really match the path without the
    // budget; the `!` makes it a T+6-token re-include that gets dropped.
    const name = "im" + "a".repeat(T) + ".log";
    expect(gitignore(["*.log", "!" + name].join("\n"))(name)).toBe(false);
  });
});

describe("rule cost pricing (D1)", () => {
  const T = MAX_GITIGNORE_RULE_TOKENS;
  const gitignore = (content: string) => compileGitignore(content, { implicitPatterns: [] });

  // Class bodies are priced in (a member is one comparison per path char, a
  // range two): the matcher re-scans the whole body for EVERY char, so a
  // 60-member `[!...]` counted as one token was a budget-eligible 44 ms/entry
  // shape. These pairs are arity-legal by construction: only the pricing acts
  // (delete it and each "over" expectation goes red).
  it("class members price into the budget: 62 compile and ignore, 63 drop", () => {
    const at = gitignore("[" + "Q".repeat(T - 2) + "]*"); // (1+62)+1 = T
    expect(at("Qz")).toBe(false);
    const over = gitignore("[" + "Q".repeat(T - 1) + "]*"); // (1+63)+1 = T+1
    expect(over("Qz")).toBe(false === false ? true : false); // dropped, not truncated
  });

  it("ranges price at 2: 31 ranges compile and ignore, 32 drop", () => {
    const at = gitignore("[" + "a-b".repeat((T - 1) / 2 | 0) + "]"); // 1+2x31 = 63
    expect(at("a")).toBe(false);
    const over = gitignore("[" + "a-b".repeat(((T - 1) / 2 | 0) + 1) + "]"); // 65
    expect(over("a")).toBe(true);
  });

  it("the class-member bomb shape (63 tokens, cost 2047) drops: its path stays visible", () => {
    const fatCls = "[!" + "Q".repeat(60) + "]";
    const bomb = (fatCls + "*").repeat(31) + fatCls; // the judge's D1 rule body
    expect(gitignore(bomb)("a".repeat(33))).toBe(true); // under token pricing it ignored everything
  });

  it("an in-budget fat class still behaves byte-clean", () => {
    const f = gitignore("[!" + "Q".repeat(60) + "]*"); // cost 62, arity 2
    expect(f("az")).toBe(false); // negated class hits 'a', star absorbs the rest
    expect(f("Qz")).toBe(true); // class fails at the segment start; no later boundary to restart at
    expect(f("Qz/aQ")).toBe(false); // restart at the segment boundary hits
  });
});

describe("alive-wildcard arity (D1)", () => {
  const A = MAX_GITIGNORE_RULE_ARITY;
  const gitignore = (content: string) => compileGitignore(content, { implicitPatterns: [] });

  // star/any/class/crossStar re-arm the DP row on every path; their COUNT is
  // capped at A so chain shapes die at compile time even where no walk
  // aggregate exists (project-info's filter). Each shape below is COST-in-
  // budget: only the arity cap acts (delete it and each reds).
  it("stars: A compile and ignore, A+1 drops on the path it would match", () => {
    // `*z` pairs, not bare `*`: adjacent stars would tokenize as one `**`.
    expect(gitignore("*z".repeat(A))("z".repeat(64))).toBe(false);
    expect(gitignore("*z".repeat(A + 1))("z".repeat(64))).toBe(true);
  });

  it("?-chains: A compile and ignore, A+1 drops", () => {
    const name = "a".repeat(A) + "z".repeat(64 - A);
    expect(gitignore("?".repeat(A) + "z".repeat(64 - A))(name)).toBe(false);
    const name9 = "a".repeat(A + 1) + "z".repeat(64 - A - 1);
    expect(gitignore("?".repeat(A + 1) + "z".repeat(64 - A - 1))(name9)).toBe(true);
  });

  it("crossStar chains: A compile and ignore, A+1 drops", () => {
    expect(gitignore("a**".repeat(A) + "s")("a".repeat(A) + "s")).toBe(false);
    expect(gitignore("a**".repeat(A + 1) + "s")("a".repeat(A + 1) + "s")).toBe(true);
  });

  it("classes count toward arity: A compile and ignore, A+1 drops (cost 24/27, in budget)", () => {
    expect(gitignore("[ab]".repeat(A))("ab".repeat(A / 2))).toBe(false);
    expect(gitignore("[ab]".repeat(A + 1))("ab".repeat((A + 1) / 2) + "a")).toBe(true);
  });

  it("the budget-max `*a`x31+`*` chain drops: its matching path stays visible", () => {
    expect(gitignore("*a".repeat(31) + "*")("a".repeat(35))).toBe(true);
  });
});

describe("compileIgnoreLayer cost accounting", () => {
  it("sums the priced cost of compiled rules; drops and blanks contribute nothing", () => {
    expect(compileIgnoreLayer("*.log", { implicitPatterns: [] }).cost).toBe(5);
    expect(compileIgnoreLayer("", { implicitPatterns: [".git"] }).cost).toBe(4);
    // over-cost rule priced at 0; the cheap neighbor still counts
    const mixed = compileIgnoreLayer("a".repeat(MAX_GITIGNORE_RULE_TOKENS + 1) + "\n*.log", {
      implicitPatterns: [],
    });
    expect(mixed.cost).toBe(5);
    // over-arity rule too (63 tokens, cost 189 -- both caps bite, cost 0)
    expect(compileIgnoreLayer("[a-z]".repeat(63), { implicitPatterns: [] }).cost).toBe(0);
    // class pricing: members and ranges ride the number the walk charges
    expect(compileIgnoreLayer("[" + "Q".repeat(62) + "]*", { implicitPatterns: [] }).cost).toBe(64);
    expect(compileIgnoreLayer("[" + "Q".repeat(63) + "]*", { implicitPatterns: [] }).cost).toBe(0);
    // and the classifier agrees with classifyGitignore
    const l = compileIgnoreLayer("*.log\n!important.log", { implicitPatterns: [] });
    expect(l.classify("a.log")).toBe("ignore");
    expect(l.classify("important.log")).toBe("reinclude");
    expect(l.classify("a.ts")).toBeNull();
  });
});

describe("differential fuzz: class/arity/budget-boundary shapes (D12)", () => {
  // Seeded single-segment bodies over literals, star, any, crossStar and
  // classes (members + ranges), weighted so cost lands around
  // MAX_GITIGNORE_RULE_TOKENS and arity around MAX_GITIGNORE_RULE_ARITY.
  // In-budget bodies must agree with this file's independent hand-written
  // reference matcher (HEAD semantics for the dialect); over-budget bodies
  // must keep EVERY path -- the whole-drop posture.
  type Part =
    | { k: "lit"; c: string }
    | { k: "star" }
    | { k: "any" }
    | { k: "xstar" }
    | { k: "cls"; neg: boolean; members: string; ranges: [string, string][] };

  const rawOf = (t: Part): string => {
    if (t.k === "lit") return t.c;
    if (t.k === "star") return "*";
    if (t.k === "xstar") return "**";
    if (t.k === "any") return "?";
    return "[" + (t.neg ? "!" : "") + t.members + t.ranges.map(([lo, hi]) => lo + "-" + hi).join("") + "]";
  };

  function refMatch(parts: Part[], path: string): boolean {
    const m = (i: number, p: number): boolean => {
      if (i === parts.length) return p === path.length;
      const t = parts[i]!;
      if (t.k === "lit") return p < path.length && path[p] === t.c && m(i + 1, p + 1);
      if (t.k === "any") return p < path.length && path[p] !== "/" && m(i + 1, p + 1);
      if (t.k === "star") {
        for (let q = p; q <= path.length; q++) {
          if (q > p && path[q - 1] === "/") return false;
          if (m(i + 1, q)) return true;
        }
        return false;
      }
      if (t.k === "xstar") {
        for (let q = p; q <= path.length; q++) if (m(i + 1, q)) return true;
        return false;
      }
      if (p < path.length && path[p] !== "/") {
        const c = path[p]!;
        let hit = t.members.includes(c);
        for (const [lo, hi] of t.ranges) if (c >= lo && c <= hi) hit = true;
        if (hit !== t.neg) return m(i + 1, p + 1);
      }
      return false;
    };
    return m(0, 0);
  }

  const price = (parts: Part[]): [number, number] => {
    let cost = 0;
    let arity = 0;
    for (const t of parts) {
      if (t.k === "cls") {
        cost += 1 + t.members.length + 2 * t.ranges.length;
        arity++;
      } else {
        cost += 1;
        if (t.k !== "lit") arity++;
      }
    }
    return [cost, arity];
  };

  const PATHS = [
    "a", "b", "z", "Q", "ab", "ba", "az", "zb", "a.b", "abz", "QQ", "Qa", "zQ",
    "abab", "aabb", ".", "aab", "b.z", "azzz", "abcdefgh", "aaaaaaaaaaaa",
  ];

  it("1500 seeded boundary-weighted bodies: in-budget agree with the reference, over-budget keep all", () => {
    const rng = makeRng(0x0d12ba5e);
    const T = MAX_GITIGNORE_RULE_TOKENS;
    const A = MAX_GITIGNORE_RULE_ARITY;
    const problems: string[] = [];
    let nOverCost = 0;
    let nOverArity = 0;
    let nIn = 0;
    for (let iter = 0; iter < 1500 && problems.length < 5; iter++) {
      const parts: Part[] = [];
      let stars = 0;
      // arity zone: cheap single-unit tokens only, run long, so arity passes
      // A while cost stays inside T -- the shape the arity cap exists for.
      const zoneArity = rng.bool(0.3);
      const budget = zoneArity ? T - 2 + rng.int(6) : rng.bool(0.7) ? T - 6 + rng.int(12) : 2 + rng.int(20);
      for (let step = 0; step < 60; step++) {
        const [c] = price(parts);
        if (c >= budget) break;
        const roll = rng.float();
        const last = parts[parts.length - 1];
        const lastStar = last !== undefined && (last.k === "star" || last.k === "xstar");
        if (roll < 0.34 || (lastStar && roll < 0.62) || (stars > 6 && !zoneArity)) {
          parts.push({ k: "lit", c: rng.pick(["a", "b", "z", "Q", "."]) });
        } else if (roll < 0.46) {
          parts.push({ k: "star" });
          stars++;
        } else if (roll < 0.54) {
          parts.push({ k: "any" });
        } else if (roll < 0.62) {
          parts.push({ k: "xstar" });
          stars++;
        } else if (zoneArity) {
          parts.push({ k: "any" });
        } else if (roll < 0.76) {
          // member-only class, sized so classes straddle T
          const k = rng.bool(0.5) ? 1 + rng.int(4) : 55 + rng.int(10);
          parts.push({ k: "cls", neg: rng.bool(0.5), members: "Q".repeat(k), ranges: [] });
        } else if (roll < 0.9) {
          const nr = 1 + rng.int(34); // ranges price at 2 each
          parts.push({
            k: "cls",
            neg: false,
            members: "",
            ranges: Array.from({ length: nr }, () => ["a", "b"] as [string, string]),
          });
        } else {
          parts.push({ k: "cls", neg: rng.bool(0.5), members: "ab", ranges: [] });
        }
      }
      if (parts.length === 0) continue;
      const body = parts.map(rawOf).join("");
      if (body === "") continue;
      const [cost, arity] = price(parts);
      const inBudget = cost <= T && arity <= A;
      if (inBudget) nIn++;
      else if (cost > T) nOverCost++;
      else nOverArity++;
      const filter = compileGitignore(body, { implicitPatterns: [] });
      for (const path of PATHS) {
        const want = inBudget ? !refMatch(parts, path) : true;
        if (filter(path) !== want) {
          problems.push(`body=${JSON.stringify(body)} path=${JSON.stringify(path)} got=${filter(path)} want=${want} cost=${cost} arity=${arity}`);
          break;
        }
      }
    }
    expect(problems).toEqual([]);
    // non-vacuity: the run really produced in-budget, over-cost AND over-arity bodies
    expect(nIn).toBeGreaterThan(200);
    expect(nOverCost).toBeGreaterThan(50);
    expect(nOverArity).toBeGreaterThan(50);
  });
});
