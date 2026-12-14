// Lazy-registry contract tests (src/utils/syntax/index.ts, run 20261202):
//
//  - the MANIFEST mirrors the defs (the drift pin: every entry's module
//    resolves to a def whose lang AND metadata match the entry),
//  - metadata answers are synchronous with nothing loaded
//    (guessLangForBase / listRenderableLangs / resolveSyntaxLang / the
//    prototype-shadow rule),
//  - getTokenizer stays sync-or-undefined (loaded only),
//  - ensureTokenizer: lazy registration, in-flight dedupe, honest failure
//    caching (no retry storm), drift rejection, markdown stays out.
//
// The lazy branches need a registry instance WITHOUT the bunfig preload's
// eager sibling -- a query-string import hands out a fresh module instance
// of the same file (all.ts registered into the base one only). Each test
// takes its own instance so one lang's load can't leak into another.

import { describe, expect, it } from "bun:test";
import { Glob } from "bun";
import {
  SYNTAX_MANIFEST,
  getTokenizer,
  syntaxDefSourceUrl,
  type SyntaxDef,
} from "@utils/syntax/index.ts";

// A computed specifier keeps tsc from resolving (and type-checking) the
// query-suffixed copy; runtime still resolves the @utils alias.
const freshRegistry = (): Promise<
  Awaited<typeof import("@utils/syntax/index.ts")>
> => import(`@utils/syntax/index.ts?probe=${PROBE_SEQ++}`);
let PROBE_SEQ = 0;

describe("manifest drift pin", () => {
  it("every manifest entry's module resolves to a def with the entry's lang and metadata", async () => {
    expect(SYNTAX_MANIFEST.length).toBe(40);
    for (const entry of SYNTAX_MANIFEST) {
      const mod = await entry.module();
      const defs = Object.values(mod).filter(
        (v): v is SyntaxDef =>
          v !== null && typeof v === "object" && typeof (v as SyntaxDef).lang === "string",
      );
      expect(defs.length, `${entry.slug}: def export`).toBe(1);
      const def = defs[0]!;
      expect(def.lang, `${entry.slug}: lang`).toBe(entry.lang);
      expect(typeof def.tokenize, `${entry.lang}: tokenize`).toBe("function");
      expect([...(def.aliases ?? [])], `${entry.lang}: aliases`).toEqual([...(entry.aliases ?? [])]);
      expect([...(def.extensions ?? [])], `${entry.lang}: extensions`).toEqual([...(entry.extensions ?? [])]);
      expect([...(def.basenames ?? [])], `${entry.lang}: basenames`).toEqual([...(entry.basenames ?? [])]);
    }
  });

  it("the manifest covers exactly the def files on disk (the non-def modules aside)", async () => {
    const files = new Set(
      Array.from(new Glob("src/utils/syntax/*.ts").scanSync()).map((f) =>
        f.slice("src/utils/syntax/".length, -".ts".length),
      ),
    );
    // The non-def modules: the registry itself, the stateful lang the
    // registry leaves scannerless, the eager node sibling, and the sinks'
    // file-body dispatch (no def, no slug, nothing to serve).
    for (const notADef of ["index", "markdown", "all", "file-runs", "clike"]) files.delete(notADef);
    const slugs = new Set(SYNTAX_MANIFEST.map((e) => e.slug));
    expect([...slugs].sort()).toEqual([...files].sort());
  });

  it("slugs are chunk-route-safe (lowercase stems) and langs unique", () => {
    const langs = SYNTAX_MANIFEST.map((e) => e.lang);
    expect(new Set(langs).size).toBe(langs.length);
    for (const e of SYNTAX_MANIFEST) {
      expect(e.slug).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(syntaxDefSourceUrl(e.slug)?.pathname.endsWith(`/src/utils/syntax/${e.slug}.ts`)).toBe(true);
    }
    expect(syntaxDefSourceUrl("Shell")).toBeUndefined();
    expect(syntaxDefSourceUrl("../index")).toBeUndefined();
    expect(syntaxDefSourceUrl("constructor")).toBeUndefined();
  });

  it("the eager sibling registers every manifest lang (node posture)", () => {
    // all.ts is preloaded by bunfig; the base instance must answer
    // synchronously for every lang.
    for (const e of SYNTAX_MANIFEST) expect(getTokenizer(e.lang), e.lang).toBeInstanceOf(Function);
    expect(getTokenizer("markdown")).toBeUndefined();
  });
});

describe("lazy metadata (nothing loaded)", () => {
  it("guess/list/resolve answer synchronously while every getTokenizer misses", async () => {
    const r = await freshRegistry();
    expect(r.getTokenizer("shell")).toBeUndefined();
    expect(r.guessLangForBase("x.sh")).toBe("shell");
    expect(r.guessLangForBase("Dockerfile.dev")).toBe("dockerfile");
    expect(r.guessLangForBase("nope.unknownext")).toBeUndefined();
    expect(r.resolveSyntaxLang("py")).toBe("python");
    expect(r.resolveSyntaxLang("rust")).toBe("rust");
    expect(r.resolveSyntaxLang("markdown")).toBeUndefined();
    const listed = r.listRenderableLangs();
    expect(listed).toEqual([...listed].sort());
    for (const e of SYNTAX_MANIFEST) expect(listed).toContain(e.lang);
    expect(listed).not.toContain("markdown");
  });

  it("prototype-shadow names never resolve (Map reads)", async () => {
    const r = await freshRegistry();
    expect(r.getTokenizer("constructor")).toBeUndefined();
    expect(r.resolveSyntaxLang("toString")).toBeUndefined();
    expect(r.guessLangForBase("x.toString")).toBeUndefined();
    expect(r.guessLangForBase("__proto__")).toBeUndefined();
  });

  it("markdown stays outside: no manifest entry, no ensure, plain forever", async () => {
    const r = await freshRegistry();
    expect(await r.ensureTokenizer("markdown")).toBeUndefined();
    expect(r.getTokenizer("markdown")).toBeUndefined();
  });
});

describe("ensureTokenizer", () => {
  it("lazy-loads once through the real thunk and registers (metadata survives)", async () => {
    const r = await freshRegistry();
    expect(r.getTokenizer("shell")).toBeUndefined();
    const tok = await r.ensureTokenizer("shell");
    expect(typeof tok).toBe("function");
    const shellTok = r.getTokenizer("shell")!;
    const runs: { type: string; text: string }[] = shellTok("echo one; ls");
    expect(runs.map((x) => x.text).join("")).toBe("echo one; ls");
    expect(runs[0]!.type).toBe("command");
    // Metadata from the manifest registration survived the scanner swap-in.
    expect(r.resolveSyntaxLang("sh")).toBe("shell");
  });

  it("in-flight calls share one promise; settled calls answer without one", async () => {
    const r = await freshRegistry();
    const a = r.ensureTokenizer("zig");
    const b = r.ensureTokenizer("zig");
    expect(a).toBe(b);
    expect(typeof (await a)).toBe("function");
    const c = r.ensureTokenizer("zig");
    expect(typeof (await c)).toBe("function");
  });

  it("an unknown lang resolves undefined, twice, without touching the network", async () => {
    const r = await freshRegistry();
    expect(await r.ensureTokenizer("not-a-lang")).toBeUndefined();
    expect(await r.ensureTokenizer("not-a-lang")).toBeUndefined();
    expect(r.getTokenizer("not-a-lang")).toBeUndefined();
  });

  it("a failed load is cached honestly: no retry, no late success", async () => {
    const r = await freshRegistry();
    let calls = 0;
    const boom = async (): Promise<Record<string, unknown>> => {
      calls++;
      throw new Error("chunk gone");
    };
    expect(await r.ensureTokenizer("rust", boom)).toBeUndefined();
    expect(calls).toBe(1);
    // The settled failure answers forever: neither the same loader nor the
    // real manifest thunk runs again (a retry would register and flip the
    // answer -- getTokenizer staying undefined proves it did not).
    expect(await r.ensureTokenizer("rust", boom)).toBeUndefined();
    expect(await r.ensureTokenizer("rust")).toBeUndefined();
    expect(calls).toBe(1);
    expect(r.getTokenizer("rust")).toBeUndefined();
  });

  it("a def whose lang does not match the manifest entry loads as a failure", async () => {
    const r = await freshRegistry();
    const wrong = async (): Promise<Record<string, unknown>> => ({
      WRONG_SYNTAX: { lang: "ruby", tokenize: (t: string) => [{ type: "default", text: t }] },
    });
    expect(await r.ensureTokenizer("python", wrong)).toBeUndefined();
    expect(r.getTokenizer("python")).toBeUndefined();
    expect(r.getTokenizer("ruby")).toBeUndefined(); // never registered either
  });

  it("a re-registration retargets a settled failure (replace-per-field)", async () => {
    const r = await freshRegistry();
    expect(
      await r.ensureTokenizer("lua", async () => {
        throw new Error("boom");
      }),
    ).toBeUndefined();
    r.registerTokenizer("lua", (t: string) => [{ type: "default", text: t }]);
    expect(r.getTokenizer("lua")).toBeInstanceOf(Function);
    expect(typeof (await r.ensureTokenizer("lua"))).toBe("function");
  });
});

describe("collectMdLangs (markdown pre-pass)", () => {
  it("resolves fence langs through the registry, frontmatter included", async () => {
    const { collectMdLangs } = await import("@utils/syntax/markdown.ts");
    const doc = [
      "---",
      "title: x",
      "lang: en",
      "---",
      "# H",
      "```py",
      "x = 1",
      "```",
      "text",
      "~~~rust",
      "fn main() {}",
      "~~~",
    ];
    expect(collectMdLangs(doc, true).sort()).toEqual(["python", "rust", "yaml"]);
    // Without the frontmatter opt-in the block is prose: fences only.
    expect(collectMdLangs(doc, false).sort()).toEqual(["python", "rust"]);
  });

  it("unresolvable info words and unterminated shapes add nothing false", async () => {
    const { collectMdLangs } = await import("@utils/syntax/markdown.ts");
    expect(collectMdLangs(["```", "plain"], false)).toEqual([]);
    expect(collectMdLangs(["```cobol", "x"], false)).toEqual([]);
    expect(collectMdLangs(["```py", "x"], false)).toEqual(["python"]); // unclosed rides
    // A backtick fence whose info carries a backtick never opens.
    expect(collectMdLangs(["```py`x", "not code"], false)).toEqual([]);
    // Fences are inert inside frontmatter (the ```py there is yaml text);
    // only the block after the closer contributes its lang.
    expect(collectMdLangs(["---", "```py", "...", "```py", "x", "```"], true).sort()).toEqual(["python", "yaml"]);
  });
});
