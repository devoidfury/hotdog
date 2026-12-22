// Tests for the first-run userGate deny-default migration and the alias it
// serves: a pre-redesign config (posture/default + deny lists) must be
// migrated in place, idempotently, safely on failure, and the shipped examples
// must never be touched. The second describe pins the design's alias contract
// -- old keys resolving to the old verdicts through the NEW decide() --
// end to end from a migrated file.

import { describe, it, expect, afterEach } from "bun:test";
import fsPromises from "node:fs/promises";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadConfig } from "@core/config/index.ts";
import {
  migrateUserGateDenyDefault,
  PRE_REDESIGN_DENY_RULES,
  type MigrationFs,
} from "@core/config/migration.ts";
import { compileApprovalRules, decide, type ResolvedUserGateConfig } from "@utils/approvals/rules.ts";
import { extractTargets } from "@utils/approvals/index.ts";
import { Workspace } from "@utils/workspace.ts";
import { createHooks } from "@core/hooks.ts";
import { initializeLogger, resetLoggerForTesting, type LogEvent } from "@utils/logger.ts";
import { TMP_PARENT } from "../helpers.ts";

/** Capture logger.warn lines through the real logger plumbing (house pattern). */
function captureWarns(): string[] {
  resetLoggerForTesting();
  const hooks = createHooks();
  const lines: string[] = [];
  hooks.on("log", (data) => {
    const ev = data as LogEvent;
    if (ev.level === "warn") lines.push(ev.message);
  });
  initializeLogger({ hooks, minLevel: "warn", target: "none" });
  return lines;
}

const dirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_PARENT, prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  resetLoggerForTesting();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SIX = [...PRE_REDESIGN_DENY_RULES];

/** An old-shape config: posture + allow list, no deny -- it relied on the
 *  pre-redesign schema default (the six, hard-blocked). */
function oldShapeFile(): string {
  const dir = tmpDir("hotdog-migration-");
  const cfg = join(dir, "defaults.json");
  writeFileSync(
    cfg,
    JSON.stringify(
      {
        logLevel: "info",
        userGate: {
          enabled: true,
          default: "ask",
          allow: ["bash.cmd=git"],
          tools: { "mcp__db__query": ["statement"] },
        },
      },
      null,
      2,
    ) + "\n",
  );
  return cfg;
}

describe("the userGate deny-default migration", () => {
  it("an old-shape config is migrated in place: the six are written into userGate.deny, every other byte's meaning survives", async () => {
    const warns = captureWarns();
    const cfg = oldShapeFile();
    const loaded = await loadConfig(cfg);

    const after = JSON.parse(readFileSync(cfg, "utf-8"));
    expect(after.userGate.deny).toEqual(SIX);
    // The user's own words survive the splice: mode, allow list, pattern maps,
    // the sibling top-level key.
    expect(after.userGate.default).toBe("ask");
    expect(after.userGate.enabled).toBe(true);
    expect(after.userGate.allow).toEqual(["bash.cmd=git"]);
    expect(after.userGate.tools).toEqual({ "mcp__db__query": ["statement"] });
    expect(after.logLevel).toBe("info");
    // THIS run decides under the preserved posture: the merged config carries
    // the written list (the file says so too from here on).
    expect((loaded.userGate as Record<string, unknown>).deny).toEqual(SIX);
    // The notice names the file, the old default, and the opt-out.
    expect(warns.some((w) => w.includes(cfg) && w.includes("userGate.deny") && w.includes("deny to []"))).toBe(true);
  });

  it("a pre-positioned legacy temp symlink cannot redirect migration", async () => {
    captureWarns();
    const cfg = oldShapeFile();
    const outside = join(dirname(cfg), "migration-outside-sentinel.txt");
    const legacyTmp = `${cfg}.${process.pid}.usergate-migration-tmp`;
    const text = readFileSync(cfg, "utf-8");
    writeFileSync(outside, "OUTSIDE-SENTINEL\n");
    symlinkSync(outside, legacyTmp);
    try {
      const parsed = JSON.parse(text);
      const result = await migrateUserGateDenyDefault(cfg, text, parsed);
      expect(result).not.toBe(parsed);
      expect(readFileSync(outside, "utf-8")).toBe("OUTSIDE-SENTINEL\n");
      expect(JSON.parse(readFileSync(cfg, "utf-8")).userGate.deny).toEqual(SIX);
    } finally {
      rmSync(legacyTmp, { force: true });
      rmSync(outside, { force: true });
    }
  });

  it("idempotent: the second load is a byte no-op with no temp leftovers", async () => {
    captureWarns();
    const cfg = oldShapeFile();
    await loadConfig(cfg);
    const afterFirst = readFileSync(cfg, "utf-8");
    await loadConfig(cfg);
    expect(readFileSync(cfg, "utf-8")).toBe(afterFirst);
    expect(readdirSync(dirname(cfg))).toEqual(["defaults.json"]);
  });

  it("an explicit deny list is the user's word: never touched, including deny: []", async () => {
    captureWarns();
    const dir = tmpDir("hotdog-migration-explicit-");
    for (const deny of [[], ["bash.cmd=git"]] as string[][]) {
      const cfg = join(dir, `defaults-${deny.length}.json`);
      writeFileSync(cfg, JSON.stringify({ userGate: { default: "allow", deny } }, null, 2));
      const before = readFileSync(cfg, "utf-8");
      const loaded = await loadConfig(cfg);
      expect(readFileSync(cfg, "utf-8")).toBe(before);
      expect((loaded.userGate as Record<string, unknown>).deny).toEqual(deny);
    }
  });

  it("no userGate block, or a non-object one: untouched (the schema stage owns that shape)", async () => {
    captureWarns();
    const dir = tmpDir("hotdog-migration-nogate-");
    const bare = join(dir, "bare.json");
    writeFileSync(bare, JSON.stringify({ logLevel: "info" }, null, 2));
    const weird = join(dir, "weird.json");
    writeFileSync(weird, JSON.stringify({ userGate: true }, null, 2));
    await loadConfig(bare);
    await loadConfig(weird);
    expect(JSON.parse(readFileSync(bare, "utf-8"))).toEqual({ logLevel: "info" });
    expect(JSON.parse(readFileSync(weird, "utf-8"))).toEqual({ userGate: true });
  });

  it("a failed write leaves the file untouched, the run continues, and the warn says so", async () => {
    const warns = captureWarns();
    const dir = tmpDir("hotdog-migration-writefail-");
    const cfg = join(dir, "defaults.json");
    const text = JSON.stringify({ userGate: { default: "allow" } }, null, 2);
    writeFileSync(cfg, text);
    const parsed = JSON.parse(text);
    const failing: MigrationFs = {
      writeFile: async () => {
        throw new Error("EACCES: permission denied");
      },
      rename: async () => {},
      readFile: async () => "",
      rm: async () => {},
    };
    const result = await migrateUserGateDenyDefault(cfg, text, parsed, failing);
    expect(result).toBe(parsed); // the run proceeds on the unmigrated shape
    expect(readFileSync(cfg, "utf-8")).toBe(text);
    expect(readdirSync(dir)).toEqual(["defaults.json"]); // no temp residue
    expect(warns.some((w) => w.includes("could not migrate") && w.includes(cfg))).toBe(true);
  });

  it("a failed read-back verification rolls the original bytes back", async () => {
    const warns = captureWarns();
    const dir = tmpDir("hotdog-migration-verifyfail-");
    const cfg = join(dir, "defaults.json");
    const text = JSON.stringify({ userGate: { default: "ask" } }, null, 2);
    writeFileSync(cfg, text);
    const parsed = JSON.parse(text);
    // The rename lands, but the read-back is in doubt: the migration must
    // restore the original bytes the same atomic way before declaring anything.
    const corrupting: MigrationFs = {
      writeFile: (p, data) => fsPromises.writeFile(p, data, "utf-8"),
      rename: (from, to) => fsPromises.rename(from, to),
      readFile: async () => "CORRUPTED BY SOMETHING",
      rm: (p, options) => fsPromises.rm(p, options),
    };
    const result = await migrateUserGateDenyDefault(cfg, text, parsed, corrupting);
    expect(result).toBe(parsed);
    expect(readFileSync(cfg, "utf-8")).toBe(text); // the original, byte-exact
    expect(readdirSync(dir)).toEqual(["defaults.json"]); // no temp residue
    expect(warns.some((w) => w.includes("REJECTED") && w.includes(cfg))).toBe(true);
  });

  it("a duplicate userGate spelling makes the write ambiguous: refused, untouched, warned", async () => {
    const warns = captureWarns();
    const dir = tmpDir("hotdog-migration-dup-");
    const cfg = join(dir, "defaults.json");
    // Two spellings of the same block: JSON.parse keeps both and the loader's
    // last-wins picks one, so "which userGate would the deny land in" has no
    // single answer -- the locator refuses the write instead of guessing.
    const text = '{\n  "user_gate": { "default": "ask" },\n  "userGate": { "default": "allow" }\n}\n';
    writeFileSync(cfg, text);
    const parsed = JSON.parse(text);
    const result = await migrateUserGateDenyDefault(cfg, text, parsed);
    expect(result).toBe(parsed);
    expect(readFileSync(cfg, "utf-8")).toBe(text);
    expect(warns.some((w) => w.includes("could not migrate") && w.includes("duplicate"))).toBe(true);
  });

  it("the shipped examples inside the checkout are never rewritten", async () => {
    captureWarns();
    // baseline carries a userGate block with no deny -- exactly the old shape.
    // The guard keeps the product's own files out of the runtime's reach; a
    // regression would rewrite a tracked file here and git status would catch
    // it. Copying an example out is what makes it migrate like any other.
    const example = new URL("../../examples/posture-presets/baseline/config/defaults.json", import.meta.url).pathname;
    const before = readFileSync(example, "utf-8");
    await loadConfig(example);
    expect(readFileSync(example, "utf-8")).toBe(before);
  });
});

describe("the alias: a pre-redesign block through the new decide()", () => {
  const ws = new Workspace("/ws");
  const decideText = (rules: ReturnType<typeof compileApprovalRules>, command: string) =>
    decide(extractTargets("bash", { command }, ws, rules), rules);

  it("old keys resolve to the verdicts the old config had: user deny hard-blocks, user allow runs", async () => {
    const cfg = oldShapeFile();
    const loaded = await loadConfig(cfg);
    const rules = compileApprovalRules(loaded.userGate as ResolvedUserGateConfig);

    // The migrated deny is a USER deny now: it blocks with no prompt, exactly
    // where the old schema default blocked (the matrix's first position).
    const rm = decideText(rules, "rm -rf /tmp/x");
    expect(rm.verdict).toBe("deny");
    expect(rm.deniedBy).toBe("rule");
    expect(rm.matched).toEqual(["bash.cmd=rm"]);
    expect(rm.matchedRules?.[0]?.source).toBe("userGate.deny");
    const sudo = decideText(rules, "sudo reboot");
    expect(sudo.verdict).toBe("deny");

    // The old allow list still silences its command by rule.
    const git = decideText(rules, "git status");
    expect(git.verdict).toBe("allow");
    expect(git.matched).toEqual(["bash.cmd=git"]);

    // The old posture still prompts for everything the lists do not name.
    const make = decideText(rules, "make build");
    expect(make.verdict).toBe("ask");
  });

  it("the disclosure's other side: without the migrated deny the six prompt instead of blocking", () => {
    // The new posture a config gets when it names no deny at all under the new
    // schema: the dangerous six are a builtin tier that escalates to ask.
    const rules = compileApprovalRules({ default: "allow", allow: ["bash.cmd=git"], deny: [] });
    const rm = decideText(rules, "rm -rf /tmp/x");
    expect(rm.verdict).toBe("ask");
    expect(rm.builtin).toBe("dangerous");
  });
});