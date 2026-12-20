import { describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore } from "@experimental/cron/store.ts";
import { CronService } from "@experimental/cron/scheduler.ts";
import { CronTool, CRON_ACTIONS } from "@experimental/cron/tool.ts";
import type { ToolResult } from "@core/extensions/tool-utils.ts";

const HOUR = 3_600_000;

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "hotdog-cron-tool-"));
  const store = new CronStore({ root });
  const fired: string[] = [];
  const service = new CronService({
    store,
    catchupMs: 24 * HOUR,
    now: () => new Date(2026, 2, 1, 10, 0).getTime(),
    fire: (t) => {
      fired.push(t.id);
      return true;
    },
  });
  const tool = new CronTool({ service });
  const call = async (input: Record<string, unknown>, ctx?: never): Promise<ToolResult> =>
    (await tool.execute(input, ctx)) as ToolResult;
  return { root, service, tool, fired, call };
}


describe("CronTool.toToolDef", () => {
  it("is named cron and requires only the action", () => {
    const { tool } = { tool: new CronTool({ service: null as never }) };
    const def = tool.toToolDef();
    expect(def.function.name).toBe("cron");
    expect(def.function.parameters.required).toEqual(["action"]);
    const props = def.function.parameters.properties as Record<string, { enum?: unknown }>;
    expect(props.action!.enum).toEqual([...CRON_ACTIONS]);
  });
});

describe("CronTool verbs", () => {
  it("schedules, lists, gets, renames, and deletes", async () => {
    const { root, call, service } = await harness();
    try {
      const made = await call({
        action: "schedule",
        schedule: "*/5 * * * *",
        prompt: "check mail",
        name: "mail",
      });
      expect(made.success).toBe(true);
      expect(made.output).toContain("mail");

      const list = await call({ action: "list" });
      expect(list.output).toContain("'mail'");
      expect(list.output).toContain("*/5 * * * *");

      const got = await call({ action: "get", name: "mail" });
      expect(got.output).toContain("profile=cron-default");

      const renamed = await call({ action: "rename", name: "mail", newName: "inbox" });
      expect(renamed.success).toBe(true);
      expect(service.get("inbox")).not.toBeNull();

      const del = await call({ action: "delete", name: "inbox" });
      expect(del.success).toBe(true);
      expect((await call({ action: "list" })).output).toBe("No scheduled tasks.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("auto-generates a name when schedule omits one", async () => {
    const { root, call } = await harness();
    try {
      const made = await call({ action: "schedule", schedule: "@daily", prompt: "standup" });
      expect(made.success).toBe(true);
      expect(made.output).toContain("task-1");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a schedule that can never match instead of persisting a dead task", async () => {
    const { root, call } = await harness();
    try {
      // Feb 31 never exists: nextSlotAfter finds no slot in the scan window.
      const bad = await call({ action: "schedule", schedule: "0 0 31 2 *", prompt: "p" });
      expect(bad.success).toBe(false);
      expect(bad.error).toContain("never matches");
      expect((await call({ action: "list" })).output).toBe("No scheduled tasks.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a bad schedule, a missing prompt, and an unknown action", async () => {
    const { root, call } = await harness();
    try {
      expect((await call({ action: "schedule", schedule: "nope", prompt: "x" })).error).toContain(
        "not a valid",
      );
      expect((await call({ action: "schedule", schedule: "* * * * *", prompt: "" })).error).toContain(
        "prompt",
      );
      expect((await call({ action: "frobnicate" })).error).toContain("action");
      expect((await call({})).error).toContain("action");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a duplicate name and a rename onto a taken name", async () => {
    const { root, call } = await harness();
    try {
      await call({ action: "schedule", schedule: "* * * * *", prompt: "a", name: "dup" });
      expect(
        (await call({ action: "schedule", schedule: "* * * * *", prompt: "b", name: "dup" })).error,
      ).toContain("already exists");
      await call({ action: "schedule", schedule: "* * * * *", prompt: "c", name: "other" });
      expect((await call({ action: "rename", name: "dup", newName: "other" })).error).toContain(
        "already exists",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tags a tool-scheduled task with origin model", async () => {
    const { root, call, service } = await harness();
    try {
      await call({ action: "schedule", schedule: "* * * * *", prompt: "p", name: "m" });
      expect(service.get("m")?.origin).toBe("model");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs a task now without touching its schedule", async () => {
    const { root, call, fired, service } = await harness();
    try {
      await call({ action: "schedule", schedule: "0 0 * * *", prompt: "nightly", name: "n" });
      const run = await call({ action: "run", name: "n" });
      expect(run.success).toBe(true);
      expect(fired).toEqual(["n"]);
      expect(service.get("n")!.lastDispatch).toBeNull();
      expect((await call({ action: "run", name: "ghost" })).error).toContain("No task");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks a one-shot when recurring is false", async () => {
    const { root, call } = await harness();
    try {
      const made = await call({
        action: "schedule",
        schedule: "30 10 * * *",
        prompt: "once",
        recurring: false,
        name: "o",
      });
      expect(made.output).toContain("one-shot");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes a profile through to the task and shows it in get", async () => {
    const { call, service } = await harness();
    const made = await call({
      action: "schedule",
      schedule: "* * * * *",
      prompt: "p",
      name: "bind",
      profile: "fixer",
    });
    expect(made.success).toBe(true);
    expect(service.get("bind")!.profile).toBe("fixer");
    expect((await call({ action: "get", name: "bind" })).output).toContain("profile=fixer");
    // Absent profile: the row reads the cron default, never a wrong name.
    await call({ action: "schedule", schedule: "* * * * *", prompt: "p", name: "fb" });
    expect(service.get("fb")!.profile).toBeUndefined();
    expect((await call({ action: "get", name: "fb" })).output).toContain("profile=cron-default");
  });

  it("refuses traversal-shaped and oversized names on schedule and rename", async () => {
    const { root, call } = await harness();
    try {
      const bad = await call({ action: "schedule", schedule: "* * * * *", prompt: "p", name: "../../outside" });
      expect(bad.error).toContain("invalid");
      await call({ action: "schedule", schedule: "* * * * *", prompt: "p", name: "ok" });
      expect((await call({ action: "rename", name: "ok", newName: "../nope" })).error).toContain("invalid");
      const long = await call({ action: "rename", name: "ok", newName: "x".repeat(65) });
      expect(long.error).toContain("invalid");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
