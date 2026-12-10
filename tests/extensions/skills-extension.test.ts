// Tests for skills extension — create(), hooks, and SkillsLoader.

import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { create } from "@extensions/skills/index.ts";
import { SkillsLoader, patternMatches } from "@extensions/skills/loader.ts";
import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { createCompletionService } from "@core/completion.ts";
import { logger } from "@utils/logger.ts";
import { createFixture, simpleTool } from "../helpers.ts";
import fs from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";

// ── patternMatches Tests ────────────────────────────────────────────────────

describe("patternMatches", () => {
  it("matches exact strings", () => {
    expect(patternMatches("read", "read")).toBe(true);
    expect(patternMatches("bash", "bash")).toBe(true);
  });

  it("does not match different strings", () => {
    expect(patternMatches("read", "overwrite")).toBe(false);
    expect(patternMatches("bash", "cat")).toBe(false);
  });

  it("matches wildcard at end", () => {
    expect(patternMatches("read*", "read")).toBe(true);
    expect(patternMatches("read*", "read_file")).toBe(true);
    expect(patternMatches("read*", "read-something")).toBe(true);
  });

  it("matches wildcard at beginning", () => {
    expect(patternMatches("*read", "read")).toBe(true);
    expect(patternMatches("*read", "file_read")).toBe(true);
  });

  it("matches wildcard in middle", () => {
    expect(patternMatches("read_*", "read_file")).toBe(true);
    expect(patternMatches("file_*_tool", "file_read_tool")).toBe(true);
  });

  it("matches multiple wildcards", () => {
    expect(patternMatches("*_*", "a_b")).toBe(true);
    expect(patternMatches("*_*_*", "a_b_c")).toBe(true);
  });

  it("matches full wildcard", () => {
    expect(patternMatches("*", "anything")).toBe(true);
    expect(patternMatches("*", "")).toBe(true);
  });

  it("returns false for no match with wildcard", () => {
    expect(patternMatches("read*", "overwrite")).toBe(false);
    expect(patternMatches("*bash", "cat")).toBe(false);
  });

  it("handles empty pattern", () => {
    expect(patternMatches("", "")).toBe(true);
    expect(patternMatches("", "read")).toBe(false);
  });

  it("handles empty tool name", () => {
    expect(patternMatches("read", "")).toBe(false);
    expect(patternMatches("*", "")).toBe(true);
  });

  it("is case sensitive", () => {
    expect(patternMatches("Read", "read")).toBe(false);
    expect(patternMatches("READ", "read")).toBe(false);
  });

  it("matches complex patterns", () => {
    expect(patternMatches("core-*", "core-read")).toBe(true);
    expect(patternMatches("core-*", "core-write")).toBe(true);
    expect(patternMatches("core-*", "core-read-file")).toBe(true);
    expect(patternMatches("core-*", "other-read")).toBe(false);
  });
});

// ── SkillsLoader Tests ──────────────────────────────────────────────────────

describe("SkillsLoader", () => {
  let tempDir: string;

  async function createTempSkill(name: string, content: string): Promise<string> {
    const skillDir = join(tempDir, name);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(join(skillDir, "SKILL.md"), content);
    return skillDir;
  }

  beforeEach(async () => {
    // mkdtemp: unique per call. A Date.now()-named dir collides across
    // concurrent test runs, and one run's cleanup wipes the other's files.
    tempDir = await fs.mkdtemp(join(os.tmpdir(), "hotdog-skills-test-"));
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("constructor", () => {
    it("accepts a single path string", () => {
      const loader = new SkillsLoader("/some/path");
      expect(loader.directories()).toEqual(["/some/path"]);
    });

    it("accepts a colon-separated path string", () => {
      const loader = new SkillsLoader("/path1:/path2");
      expect(loader.directories()).toEqual(["/path1", "/path2"]);
    });

    it("accepts an array of paths", () => {
      const loader = new SkillsLoader(["/path1", "/path2"]);
      expect(loader.directories()).toEqual(["/path1", "/path2"]);
    });

    it("trims and filters empty paths", () => {
      const loader = new SkillsLoader(" /path1 : :/path2: ");
      expect(loader.directories()).toEqual(["/path1", "/path2"]);
    });
  });

  describe("loadSkills", () => {
    it("returns 0 for non-existent directory", async () => {
      const loader = new SkillsLoader("/non-existent");
      const count = await loader.loadSkills();
      expect(count).toBe(0);
    });

    it("loads a valid skill", async () => {
      await createTempSkill("test-skill", `---
name: Test Skill
description: A test skill for testing
---

Skill content here.
`);

      const loader = new SkillsLoader(tempDir);
      const count = await loader.loadSkills();
      expect(count).toBe(1);

      const skill = loader.getSkill("Test Skill");
      expect(skill).not.toBeNull();
      expect(skill!.name).toBe("Test Skill");
      expect(skill!.description).toBe("A test skill for testing");
      expect(skill!.content).toContain("Skill content here");
      expect(skill!.loaded).toBe(false);
    });

    it("uses directory name when no name in frontmatter", async () => {
      await createTempSkill("my-skill", `---
description: No name skill
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("my-skill");
      expect(skill).not.toBeNull();
      expect(skill!.name).toBe("my-skill");
    });

    it("skills directory without SKILL.md", async () => {
      const emptyDir = join(tempDir, "empty-skill");
      await fs.mkdir(emptyDir, { recursive: true });

      const loader = new SkillsLoader(tempDir);
      const count = await loader.loadSkills();
      expect(count).toBe(0);
    });

    it("skips skill with missing description", async () => {
      await createTempSkill("bad-skill", `---
name: Bad Skill
---

Content without description.
`);

      const loader = new SkillsLoader(tempDir);
      const count = await loader.loadSkills();
      expect(count).toBe(0);
    });

    it("parses allowed-tools from frontmatter", async () => {
      await createTempSkill("tool-skill", `---
name: Tool Skill
description: A skill with tool restrictions
allowed-tools: ["read", "overwrite"]
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("Tool Skill");
      expect(skill).not.toBeNull();
      expect(skill!.allowedTools).toEqual(["read", "overwrite"]);
    });

    it("parses include-tools from frontmatter", async () => {
      await createTempSkill("include-skill", `---
name: Include Skill
description: A skill with include tools
include-tools: grep edit read
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("Include Skill");
      expect(skill).not.toBeNull();
      expect(skill!.includeTools).toEqual(["grep", "edit", "read"]);
    });

    it("parses tool-dependencies from frontmatter", async () => {
      await createTempSkill("dep-skill", `---
name: Dep Skill
description: A skill with tool dependencies
tool-dependencies: ["bash", "read"]
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("Dep Skill");
      expect(skill).not.toBeNull();
      expect(skill!.toolDependencies).toEqual(["bash", "read"]);
      expect(skill!.visible).toBe(false); // Not visible until dependencies are met
    });

    it("parses allowed_tools (snake_case) from frontmatter", async () => {
      await createTempSkill("snake-skill", `---
name: Snake Skill
description: Snake case tools
allowed_tools: read,overwrite,bash
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("Snake Skill");
      expect(skill).not.toBeNull();
      expect(skill!.allowedTools).toEqual(["read", "overwrite", "bash"]);
    });

    it("collects additional files", async () => {
      const skillDir = join(tempDir, "file-skill");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(join(skillDir, "SKILL.md"), `---
name: File Skill
description: Skill with files
---

Content.
`);
      await fs.writeFile(join(skillDir, "template.md"), "Template content");
      await fs.mkdir(join(skillDir, "subdir"), { recursive: true });
      await fs.writeFile(join(skillDir, "subdir", "data.json"), "{}");

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skill = loader.getSkill("File Skill");
      expect(skill).not.toBeNull();
      expect(skill!.additionalFiles.length).toBeGreaterThan(0);
    });

    it("handles skill name collision", async () => {
      // Create two skills with the same name in different directories
      await createTempSkill("skill1", `---
name: Same Name
description: First skill
---

Content 1.
`);

      await createTempSkill("skill2", `---
name: Same Name
description: Second skill
---

Content 2.
`);

      const loader = new SkillsLoader(tempDir);
      const count = await loader.loadSkills();
      expect(count).toBe(2);

      // Second one should overwrite the first
      const skill = loader.getSkill("Same Name");
      expect(skill).not.toBeNull();
      expect(skill!.description).toBe("Second skill");
    });
  });

  describe("getSkill / allSkills / activeSkills", () => {
    it("returns null for non-existent skill", () => {
      const loader = new SkillsLoader("/non-existent");
      expect(loader.getSkill("nonexistent")).toBeNull();
    });

    it("allSkills returns sorted skills", async () => {
      await createTempSkill("z-skill", `---
name: Z Skill
description: Last
---

Content.
`);
      await createTempSkill("a-skill", `---
name: A Skill
description: First
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const skills = loader.allSkills();
      expect(skills).toHaveLength(2);
      expect(skills[0]!.name).toBe("A Skill");
      expect(skills[1]!.name).toBe("Z Skill");
    });

    it("activeSkills returns only loaded skills", async () => {
      await createTempSkill("active-skill", `---
name: Active Skill
description: Active
---

Content.
`);
      await createTempSkill("inactive-skill", `---
name: Inactive Skill
description: Inactive
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      expect(loader.activeSkills()).toHaveLength(0);

      loader.activateSkill("Active Skill");
      expect(loader.activeSkills()).toHaveLength(1);
      expect(loader.activeSkills()[0]!.name).toBe("Active Skill");
    });
  });

  describe("activateSkill / preloadSkills", () => {
    it("activates a skill by name", async () => {
      await createTempSkill("test-skill", `---
name: Test Skill
description: Test
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      expect(loader.getSkill("Test Skill")!.loaded).toBe(false);
      loader.activateSkill("Test Skill");
      expect(loader.getSkill("Test Skill")!.loaded).toBe(true);
    });

    it("preloads multiple skills", async () => {
      await createTempSkill("skill1", `---
name: Skill One
description: One
---

Content.
`);
      await createTempSkill("skill2", `---
name: Skill Two
description: Two
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      loader.preloadSkills(["Skill One", "Skill Two"]);
      expect(loader.getSkill("Skill One")!.loaded).toBe(true);
      expect(loader.getSkill("Skill Two")!.loaded).toBe(true);
    });

    it("preloadSkills with empty array does nothing", async () => {
      await createTempSkill("test-skill", `---
name: Test Skill
description: Test
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      loader.preloadSkills([]);
      expect(loader.getSkill("Test Skill")!.loaded).toBe(false);
    });
  });

  describe("setAvailableTools", () => {
    it("makes skills without dependencies visible", async () => {
      await createTempSkill("no-dep-skill", `---
name: No Dep Skill
description: No dependencies
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      loader.setAvailableTools([]);
      expect(loader.getSkill("No Dep Skill")!.visible).toBe(true);
    });

    it("makes skills visible when dependencies match", async () => {
      await createTempSkill("dep-skill", `---
name: Dep Skill
description: Has dependencies
tool-dependencies: ["bash", "read"]
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      // Initially not visible
      expect(loader.getSkill("Dep Skill")!.visible).toBe(false);

      // Set available tools that match
      loader.setAvailableTools(["bash", "overwrite"]);
      expect(loader.getSkill("Dep Skill")!.visible).toBe(true);
    });

    it("keeps skill hidden when no dependency matches", async () => {
      await createTempSkill("dep-skill", `---
name: Dep Skill
description: Has dependencies
tool-dependencies: ["bash", "read"]
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      loader.setAvailableTools(["overwrite", "grep"]);
      expect(loader.getSkill("Dep Skill")!.visible).toBe(false);
    });

    it("matches wildcard dependencies", async () => {
      await createTempSkill("wildcard-dep-skill", `---
name: Wildcard Dep Skill
description: Has wildcard dependencies
tool-dependencies: ["core-*"]
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      loader.setAvailableTools(["core-read", "other-tool"]);
      expect(loader.getSkill("Wildcard Dep Skill")!.visible).toBe(true);
    });
  });

  describe("agentViewableSkills", () => {
    it("returns skills not disabled for model invocation", async () => {
      await createTempSkill("visible-skill", `---
name: Visible Skill
description: Visible skill
---

Content.
`);
      await createTempSkill("hidden-skill", `---
name: Hidden Skill
description: Hidden from model
disable-model-invocation: true
---

Content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();

      const viewable = loader.agentViewableSkills();
      expect(viewable).toHaveLength(1);
      expect(viewable[0]!.name).toBe("Visible Skill");
    });
  });

  describe("buildSkillsPreamble", () => {
    it("returns empty string when no visible skills", async () => {
      const loader = new SkillsLoader("/non-existent");
      await loader.loadSkills();
      const preamble = await loader.buildSkillsPreamble();
      expect(preamble).toBe("");
    });

    it("returns preamble with visible skills", async () => {
      await createTempSkill("test-skill", `---
name: Test Skill
description: A test skill
---

# Test Skill

This is the skill content.
`);

      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();
      const preamble = await loader.buildSkillsPreamble();
      expect(preamble).toContain("Test Skill");
    });
  });

  describe("description length cap", () => {
    // The cap is enforced at parse: the stored manifest holds exactly what
    // the preamble (and every other description consumer) renders, and the
    // loader's "truncating" warning says what actually happened.
    it("truncates an over-length description: preamble bounded, log claim true", async () => {
      const long = "x".repeat(1025);
      await createTempSkill("long-desc", `---
name: Long Desc
description: ${long}
---

Content.
`);

      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();
      const preamble = await loader.buildSkillsPreamble();
      const warns = warnSpy.mock.calls.map((c) => String(c[0]));
      warnSpy.mockRestore();

      // The stored manifest holds the truncated text ...
      expect(loader.getSkill("Long Desc")!.description).toHaveLength(1024);
      // ... and the rendered preamble ships the truncated text, never the full one.
      expect(preamble).toContain(long.slice(0, 1024));
      expect(preamble).not.toContain(long);
      // The warning's "truncating" claim is now true.
      expect(
        warns.some(
          (w) => w.includes("Long Desc") && w.includes("truncating") && w.includes("(1025 chars)"),
        ),
      ).toBe(true);
    });

    it("leaves a 1024-character description unchanged", async () => {
      const exact = "y".repeat(1024);
      await createTempSkill("exact-desc", `---
name: Exact Desc
description: ${exact}
---

Content.
`);

      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();
      const preamble = await loader.buildSkillsPreamble();
      const warns = warnSpy.mock.calls.map((c) => String(c[0]));
      warnSpy.mockRestore();

      expect(loader.getSkill("Exact Desc")!.description).toBe(exact);
      expect(preamble).toContain(exact);
      // No length-cap warning fires at exactly the cap. (Name-shape warnings
      // for the mixed-case name are unrelated and may fire.)
      expect(warns.some((w) => w.includes("exceeds 1024"))).toBe(false);
    });

    it("leaves an under-length description unchanged", async () => {
      await createTempSkill("short-desc", `---
name: Short Desc
description: short
---

Content.
`);

      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      const loader = new SkillsLoader(tempDir);
      await loader.loadSkills();
      const preamble = await loader.buildSkillsPreamble();
      warnSpy.mockRestore();

      expect(loader.getSkill("Short Desc")!.description).toBe("short");
      expect(preamble).toContain("short");
    });
  });
});

// ── Skills Extension Tests ──────────────────────────────────────────────────

describe("Skills Extension", () => {
  let tempDir: string;

  async function createTempSkill(name: string, content: string): Promise<void> {
    const skillDir = join(tempDir, name);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(join(skillDir, "SKILL.md"), content);
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(os.tmpdir(), "hotdog-skill-ext-test-"));
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  function createMockCore(config: Record<string, unknown> = {}) {
    return {
      config: {
        skills: {
          path: tempDir,
          preloadSkills: [],
          ...config,
        },
      },
      completion: createCompletionService(),
    } as any;
  }

  it("throws when skills path is not configured", async () => {
    const core = createMockCore({ path: undefined });
    await expect(create(core)).rejects.toThrow("skills path not configured");
  });

  it("preloads skills from config", async () => {
    await createTempSkill("preload-skill", `---
name: Preload Skill
description: Preloaded
---

Content.
`);

    const core = createMockCore({ preloadSkills: ["Preload Skill"] });
    const ext = (await create(core)) as any;

    const skill = ext.loader.getSkill("Preload Skill");
    expect(skill).not.toBeNull();
    expect(skill!.loaded).toBe(true);
  });

  it("registers AGENT_TOOL_CONTEXT hook", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    expect(ext.hooks![HOOKS.AGENT_TOOL_CONTEXT]).toBeDefined();

    // Test the hook
    const toolCtx: any = {};
    const setSpy = mock(() => {});
    toolCtx.set = setSpy;

    await ext.hooks![HOOKS.AGENT_TOOL_CONTEXT]({ toolCtx, toolName: "test", agent: {} });
    expect(setSpy).toHaveBeenCalledWith("skillsLoader", expect.anything());
  });

  it("registers TOOLS_REGISTER hook", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    expect(ext.hooks![HOOKS.TOOLS_REGISTER]).toBeDefined();

    const registry: any = { register: mock(() => {}) };
    await ext.hooks![HOOKS.TOOLS_REGISTER](registry);
    expect(registry.register).toHaveBeenCalledWith("load_skill", expect.anything());
  });

  it("registers COMMANDS_REGISTER hook", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    expect(ext.hooks![HOOKS.COMMANDS_REGISTER]).toBeDefined();

    const registry: any = { register: mock(() => {}) };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });
    expect(registry.register).toHaveBeenCalledWith("skill", expect.anything());
  });

  it("exposes getAllSkills method", async () => {
    await createTempSkill("all-skill", `---
name: All Skill
description: All skills test
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const skills = ext.getAllSkills();
    expect(skills).toHaveLength(1);
  });

  it("exposes getActiveSkills method", async () => {
    await createTempSkill("active-skill", `---
name: Active Skill
description: Active test
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const active = ext.getActiveSkills();
    expect(active).toHaveLength(0); // None loaded yet

    ext.loader.activateSkill("Active Skill");
    const activeAfter = ext.getActiveSkills();
    expect(activeAfter).toHaveLength(1);
  });

  it("exposes getCombinedToolPatterns method", async () => {
    await createTempSkill("pattern-skill", `---
name: Pattern Skill
description: Pattern test
include-tools: ["read", "overwrite"]
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    // Initially empty (skill not loaded)
    expect(ext.getCombinedToolPatterns().size).toBe(0);

    // Load the skill
    ext.loader.activateSkill("Pattern Skill");
    const patterns = ext.getCombinedToolPatterns();
    expect(patterns.has("read")).toBe(true);
    expect(patterns.has("overwrite")).toBe(true);
  });

  it("isToolAllowed returns true when no patterns", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    expect(ext.isToolAllowed("any-tool")).toBe(true);
  });

  it("isToolAllowed matches patterns", async () => {
    await createTempSkill("allowed-skill", `---
name: Allowed Skill
description: Allowed tools test
include-tools: ["read", "bash"]
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    // Load the skill
    ext.loader.activateSkill("Allowed Skill");

    expect(ext.isToolAllowed("read")).toBe(true);
    expect(ext.isToolAllowed("bash")).toBe(true);
    expect(ext.isToolAllowed("overwrite")).toBe(false);
  });

  it("isToolAllowed is case insensitive", async () => {
    await createTempSkill("case-skill", `---
name: Case Skill
description: Case test
include-tools: ["Read"]
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    ext.loader.activateSkill("Case Skill");

    expect(ext.isToolAllowed("read")).toBe(true);
    expect(ext.isToolAllowed("READ")).toBe(true);
  });

  it("skill command lists skills", async () => {
    await createTempSkill("list-skill", `---
name: List Skill
description: For listing
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const result = await registry.registeredCmd.handler({}, "skill");
    expect(result.action).toBe(ACTIONS.DISPLAY);
    expect(result.content).toContain("Available Skills");
  });

  it("skill:<name> command activates skill", async () => {
    await createTempSkill("activate-cmd-skill", `---
name: Activate Cmd Skill
description: For activation
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const result = await registry.registeredCmd.handler({}, "skill:Activate Cmd Skill");
    expect(result.action).toBe(ACTIONS.DISPLAY);
    expect(result.content).toContain("activated");

    expect(ext.loader.getSkill("Activate Cmd Skill")!.loaded).toBe(true);
  });

  it("command matching does not swallow lookalike commands like 'skills'", async () => {
    // Regression: matches() was a bare startsWith("skill"), so typing
    // "/skills" matched the command and the handler's slice(6) "activated"
    // a nonexistent skill named "s" while reporting success.
    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });
    const { matches } = registry.registeredCmd;

    expect(matches("skill")).toBe(true);
    expect(matches("skill:foo")).toBe(true);
    expect(matches("skill foo")).toBe(true);
    expect(matches("skills")).toBe(false);
    expect(matches("skillo")).toBe(false);
    expect(matches("skillful")).toBe(false);
  });

  it("getCombinedToolPatterns includes allowed-tools", async () => {
    await createTempSkill("allowed-tools-skill", `---
name: Allowed Tools Skill
description: Allowed tools pattern test
allowed-tools: ["bash", "Grep"]
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    expect(ext.getCombinedToolPatterns().size).toBe(0);

    ext.loader.activateSkill("Allowed Tools Skill");
    const patterns = ext.getCombinedToolPatterns();
    expect(patterns.has("bash")).toBe(true);
    expect(patterns.has("grep")).toBe(true);
    expect(ext.isToolAllowed("bash")).toBe(true);
    expect(ext.isToolAllowed("grep")).toBe(true);
    expect(ext.isToolAllowed("read")).toBe(false);
  });

  it("skill command injects skill content as a harness message mid-conversation", async () => {
    await createTempSkill("inject-skill", `---
name: Inject Skill
description: For injection
---

Inject body text.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const added: any[] = [];
    const agent = {
      context: { getMessages: () => [{ role: "user", content: "earlier turn" }] },
      addMessage: (m: any) => added.push(m),
    };

    const result = await registry.registeredCmd.handler(agent, "skill:Inject Skill");
    expect(result.content).toContain("activated");

    expect(added).toHaveLength(1);
    expect(added[0].role).toBe("harness");
    expect(added[0].source).toBe("harness");
    expect(added[0].content).toContain("Inject body text");
  });

  it("skill command mid-run routes the body through steer instead of appending", async () => {
    await createTempSkill("midrun-skill", `---
name: Midrun Skill
description: Steered
---

Midrun body text.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const added: any[] = [];
    const steered: { content: any; source?: string }[] = [];
    const agent = {
      isRunning: true,
      context: { getMessages: () => [{ role: "user", content: "earlier turn" }] },
      addMessage: (m: any) => added.push(m),
      steer: (content: any, _onDelivered?: () => void, opts?: { source?: string }) =>
        steered.push({ content, source: opts?.source }),
    };

    const result = await registry.registeredCmd.handler(agent, "skill:Midrun Skill");
    expect(result.content).toContain("activated");
    expect(result.content).toContain("delivers before the model's next call");

    // No direct append -- it would wedge between tool calls and results.
    expect(added).toHaveLength(0);
    expect(steered).toHaveLength(1);
    expect(steered[0]!.content).toContain("Midrun body text");
    expect(steered[0]!.source).toBe("harness");
    // Activation itself is still immediate: tool patterns apply from now on.
    expect(ext.loader.getSkill("Midrun Skill")!.loaded).toBe(true);
  });

  it("skill command skips injection when the conversation has no turns", async () => {
    await createTempSkill("quiet-skill", `---
name: Quiet Skill
description: No turns
---

Quiet body.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const added: any[] = [];
    const agent = {
      context: { getMessages: () => [{ role: "system", content: "prompt" }] },
      addMessage: (m: any) => added.push(m),
    };

    const result = await registry.registeredCmd.handler(agent, "skill:Quiet Skill");
    expect(result.content).toContain("activated");
    expect(added).toHaveLength(0);
    expect(ext.loader.getSkill("Quiet Skill")!.loaded).toBe(true);
  });

  it("skill command with unknown name injects nothing but still responds", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    const registry: any = {
      register: mock((_name: string, opts: any) => { registry.registeredCmd = opts; }),
      registeredCmd: null,
    };
    await ext.hooks![HOOKS.COMMANDS_REGISTER]({ registry, agent: {} });

    const added: any[] = [];
    const agent = {
      context: { getMessages: () => [{ role: "user", content: "hi" }] },
      addMessage: (m: any) => added.push(m),
    };

    const result = await registry.registeredCmd.handler(agent, "skill:Nope");
    expect(result.action).toBe(ACTIONS.DISPLAY);
    expect(added).toHaveLength(0);
  });

  // The handler gates on the agent's effective tool set (whitelist/blacklist/
  // profile), so tests pass an agent stand-in exposing getToolDefs.
  function agentWithTools(toolNames: string[]) {
    return {
      getToolDefs: async () =>
        toolNames.map((name) => ({
          type: "function",
          function: { name, description: "", parameters: {} },
        })),
    };
  }

  it("SYSTEM_PROMPT_BUILD hook returns preamble when load_skill is in the agent's tools", async () => {
    await createTempSkill("preamble-skill", `---
name: Preamble Skill
description: For preamble
---

# Preamble Skill

This is the skill content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const hook = ext.hooks![HOOKS.SYSTEM_PROMPT_BUILD];
    const result = await hook({ agent: agentWithTools(["read", "load_skill"]) });

    expect(result).toBeDefined();
    expect(result.name).toBe("preamble");
    expect(result.priority).toBe(400);
    expect(result.content).toContain("Preamble Skill");
  });

  it("SYSTEM_PROMPT_BUILD hook returns undefined when no visible skills", async () => {
    const core = createMockCore();
    const ext = (await create(core)) as any;

    const hook = ext.hooks![HOOKS.SYSTEM_PROMPT_BUILD];
    const result = await hook({ agent: agentWithTools(["read", "load_skill"]) });

    expect(result).toBeUndefined();
  });

  it("SYSTEM_PROMPT_BUILD hook omits the preamble when load_skill is not in the agent's effective tools", async () => {
    // Regression: a profile whose toolWhitelist excludes load_skill still
    // got the "Use the load_skill tool" preamble, advertising an uncallsable tool.
    await createTempSkill("gated-skill", `---
name: Gated Skill
description: For gating
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const hook = ext.hooks![HOOKS.SYSTEM_PROMPT_BUILD];
    const result = await hook({ agent: agentWithTools(["read", "bash"]) });

    expect(result).toBeUndefined();
  });

  it("registers completion handler for /skill command", async () => {
    await createTempSkill("complete-skill", `---
name: Complete Skill
description: For completion
---

Content.
`);

    const core = createMockCore();
    await create(core);

    // Check that completion handler was registered
    expect(core.completion.handlerCount()).toBeGreaterThan(0);

    // Test completion request
    const mockAgent = {} as any;
    const completions = await core.completion.request({
      line: "/skill comp",
      cursorPos: 10,
      command: "skill",
      commandArg: "comp",
      agent: mockAgent,
    });

    expect(completions).toHaveLength(1);
    expect(completions[0].value).toBe("Complete Skill");
  });

  it("completion handler filters by prefix case-insensitively", async () => {
    await createTempSkill("case-skill", `---
name: Case Skill
description: For case test
---

Content.
`);

    const core = createMockCore();
    await create(core);

    const mockAgent = {} as any;
    const completions = await core.completion.request({
      line: "/skill CASE",
      cursorPos: 10,
      command: "skill",
      commandArg: "CASE",
      agent: mockAgent,
    });

    expect(completions).toHaveLength(1);
    expect(completions[0].value).toBe("Case Skill");
  });

  it("completion handler returns empty when no matches", async () => {
    await createTempSkill("test-skill", `---
name: Test Skill
description: Test
---

Content.
`);

    const core = createMockCore();
    await create(core);

    const mockAgent = {} as any;
    const completions = await core.completion.request({
      line: "/skill nonexistent",
      cursorPos: 18,
      command: "skill",
      commandArg: "nonexistent",
      agent: mockAgent,
    });

    expect(completions).toEqual([]);
  });

  it("completion handler returns all skills with empty prefix", async () => {
    await createTempSkill("skill-a", `---
name: Skill A
description: First
---

Content.
`);
    await createTempSkill("skill-b", `---
name: Skill B
description: Second
---

Content.
`);

    const core = createMockCore();
    await create(core);

    const mockAgent = {} as any;
    const completions = await core.completion.request({
      line: "/skill ",
      cursorPos: 7,
      command: "skill",
      commandArg: "",
      agent: mockAgent,
    });

    expect(completions).toHaveLength(2);
    const values = completions.map((c: { value: string }) => c.value).sort();
    expect(values).toEqual(["Skill A", "Skill B"]);
  });

  it("isToolAllowed uses getCombinedToolPatterns internally", async () => {
    await createTempSkill("pattern-test-skill", `---
name: Pattern Test Skill
description: Pattern test
include-tools: ["read*"]
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    ext.loader.activateSkill("Pattern Test Skill");

    // This exercises line 53 (getCombinedToolPatterns call inside isToolAllowed)
    expect(ext.isToolAllowed("read")).toBe(true);
    expect(ext.isToolAllowed("read_file")).toBe(true);
    expect(ext.isToolAllowed("write")).toBe(false);
  });

  it("infoPanel reports the resolved path and what was discovered", async () => {
    await createTempSkill("panel-skill", `---
name: Panel Skill
description: For panels
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    const panel = ext.infoPanel();
    expect(panel.name).toBe("skills");
    expect(panel.sections).toHaveLength(1);

    const fields = Object.fromEntries(
      panel.sections[0].fields.map((f: { key: string; value: unknown }) => [f.key, f.value]),
    );
    expect(fields.path).toBe(tempDir);
    // Discovered on disk, and a count -- not a formatted string, which would
    // push display decisions onto every surface.
    expect(fields.loaded).toBe(1);
    expect(typeof fields.loaded).toBe("number");
    expect(panel.sections[0].title).toBeUndefined();

    // detail is machine-readable; skill names, not a rendered list.
    expect(panel.detail).toEqual([
      {
        name: "Panel Skill",
        description: "For panels",
        activated: false,
        location: expect.any(String),
      },
    ]);
  });

  it("infoPanel counts skills that were never activated", async () => {
    await createTempSkill("dormant-skill", `---
name: Dormant Skill
description: Never activated
---

Content.
`);

    const core = createMockCore();
    const ext = (await create(core)) as any;

    // Regression: the count came from activeSkills(), which only fills in once
    // a skill is activated inside a running session -- so info always said 0.
    expect(ext.getActiveSkills()).toHaveLength(0);
    const loaded = ext.infoPanel().sections[0].fields.find((f: { key: string }) => f.key === "loaded");
    expect(loaded.value).toBe(1);
  });
});

// ── Preamble gating against a live agent's tool set ────────────────────────

describe("Skills preamble gating against a live agent's tool set", () => {
  let tempDir: string;

  async function createTempSkill(name: string, content: string): Promise<void> {
    const skillDir = join(tempDir, name);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(join(skillDir, "SKILL.md"), content);
  }

  function createMockCore(config: Record<string, unknown> = {}) {
    return {
      config: {
        skills: {
          path: tempDir,
          preloadSkills: [],
          ...config,
        },
      },
      completion: createCompletionService(),
    } as any;
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(os.tmpdir(), "hotdog-skill-gate-test-"));
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  it("drops the preamble after a profile switch removes load_skill from the tool set", async () => {
    // Regression: the SystemPromptBuilder cache is per-agent, but a stale
    // build must never survive a tool-set change. applyProfile clears the
    // cache; the rebuild must reflect the new effective tools, so a prompt
    // built with load_skill available cannot leak into a restricted one.
    await createTempSkill("cache-skill", `---
name: Cache Skill
description: For cache
---

Content.
`);

    const { hooks, toolRegistry, agent } = createFixture({});
    toolRegistry.register("load_skill", simpleTool("load_skill"));
    toolRegistry.register("read", simpleTool("read"));

    const core = createMockCore();
    const ext = (await create(core)) as any;
    hooks.on(HOOKS.SYSTEM_PROMPT_BUILD, ext.hooks![HOOKS.SYSTEM_PROMPT_BUILD], { source: "skills" });

    await agent.ensureSystemPrompt();
    expect(agent.context.getSystemPrompt()).toContain("# Available Skills");

    // A meta-style profile whose whitelist excludes load_skill.
    agent.applyProfile("meta", {
      body: "Meta profile body",
      model: null,
      whitelistTools: ["read"],
      blacklistTools: [],
      manager: false,
    });
    expect(agent.context.getSystemPrompt()).toBeNull();

    await agent.ensureSystemPrompt();
    const prompt = agent.context.getSystemPrompt()!;
    expect(prompt).toContain("Meta profile body");
    expect(prompt).not.toContain("# Available Skills");
  });

  it("keeps the preamble when the profile switch keeps load_skill in the tool set", async () => {
    await createTempSkill("kept-skill", `---
name: Kept Skill
description: For cache
---

Content.
`);

    const { hooks, toolRegistry, agent } = createFixture({});
    toolRegistry.register("load_skill", simpleTool("load_skill"));
    toolRegistry.register("read", simpleTool("read"));

    const core = createMockCore();
    const ext = (await create(core)) as any;
    hooks.on(HOOKS.SYSTEM_PROMPT_BUILD, ext.hooks![HOOKS.SYSTEM_PROMPT_BUILD], { source: "skills" });

    agent.applyProfile("meta", {
      body: "Meta profile body",
      model: null,
      whitelistTools: ["read", "load_skill"],
      blacklistTools: [],
      manager: false,
    });

    await agent.ensureSystemPrompt();
    const prompt = agent.context.getSystemPrompt()!;
    expect(prompt).toContain("# Available Skills");
    expect(prompt).toContain("Kept Skill");
  });
});
