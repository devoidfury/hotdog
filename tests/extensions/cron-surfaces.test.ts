// The human-facing cron surfaces: the `hotdog cron` subcommand verbs and the
// /cron slash command. Both land in the same runCronVerbs over one service, so
// these pin the parse, the honest refusals and the exit codes -- not a second
// copy of the store.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore } from "@experimental/cron/store.ts";
import { CronService } from "@experimental/cron/scheduler.ts";
import { runCronSlash, runCronVerbs } from "@experimental/cron/surfaces.ts";

const roots: string[] = [];
const HOUR = 3_600_000;

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "hotdog-cron-surf-"));
  roots.push(root);
  const service = new CronService({
    store: new CronStore({ root }),
    catchupMs: 24 * HOUR,
    now: () => new Date(2026, 2, 1, 10, 0).getTime(),
    fire: () => true,
  });
  return { service, run: (args: string[]) => runCronVerbs(service, args) };
}

afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

describe("hotdog cron subcommand verbs", () => {
  it("list on an empty store says so and exits 0", async () => {
    const { run } = await harness();
    const r = await run(["list"]);
    expect(r).toEqual({ out: ["No scheduled tasks."], err: [], code: 0 });
  });

  it("add schedules, list shows the row, delete removes it", async () => {
    const { run, service } = await harness();
    const added = await run(["add", "nightly", "0 9 * * *", "summarize", "the", "repo"]);
    expect(added.code).toBe(0);
    expect(added.out[0]).toContain("Scheduled 'nightly'");
    expect(service.get("nightly")?.prompt).toBe("summarize the repo");
    // A human surface created this task: its fire must not escape as untrusted.
    expect(service.get("nightly")?.origin).toBe("user");

    const listed = await run(["list"]);
    expect(listed.out[0]).toContain("'nightly' 0 9 * * * recurring");
    expect(listed.out[0]).toContain("profile=cron-default");

    expect((await run(["delete", "nightly"])).out).toEqual(["Deleted 'nightly'."]);
    expect((await run(["list"])).out).toEqual(["No scheduled tasks."]);
  });

  it("a bare invocation lists", async () => {
    const { run } = await harness();
    expect((await run([])).out).toEqual(["No scheduled tasks."]);
  });

  it("refuses a bad expression, a missing prompt and an unknown verb", async () => {
    const { run } = await harness();
    expect((await run(["add", "x", "feb 31", "p"])).err[0]).toContain("not a valid");
    expect((await run(["add", "x", "0 9 * * *"])).err[0]).toContain("usage:");
    expect((await run(["nope"])).code).toBe(1);
    expect((await run(["delete"])).err[0]).toContain("usage:");
    expect((await run(["delete", "ghost"])).err[0]).toContain("No task named 'ghost'.");
  });

  it("add carries --profile onto the task; list shows it", async () => {
    const { run, service } = await harness();
    const added = await run(["add", "pro", "0 9 * * *", "hi", "--profile", "fixer"]);
    expect(added.code).toBe(0);
    expect(service.get("pro")?.profile).toBe("fixer");
    expect((await run(["list"])).out[0]).toContain("profile=fixer");
    // An empty --profile value is a refusal, not a silent default.
    expect((await run(["add", "q", "0 9 * * *", "hi", "--profile"])).err[0]).toContain("--profile");
  });

  it("only a TRAILING --profile pair is a flag: the token survives elsewhere", async () => {
    const { run, service } = await harness();
    const added = await run(["add", "tok", "@daily", "document", "the", "--profile", "flag", "in", "README"]);
    expect(added.code).toBe(0);
    expect(service.get("tok")?.prompt).toBe("document the --profile flag in README");
    expect(service.get("tok")?.profile).toBeUndefined();
    // The flag still works in its one defined position: last.
    expect((await run(["add", "tok2", "@daily", "hi", "--profile", "fixer"])).code).toBe(0);
    expect(service.get("tok2")?.profile).toBe("fixer");
    // The documented ambiguity: a prompt ENDING in "--profile <word>" reads as
    // the flag. Quote it or move it off the end.
    expect((await run(["add", "tok3", "@daily", "the", "--profile", "word"])).code).toBe(0);
    expect(service.get("tok3")?.prompt).toBe("the");
    expect(service.get("tok3")?.profile).toBe("word");
  });

  it("the CLI's --worker-profile value lands on the task without argv", async () => {
    const { service } = await harness();
    const r = await runCronVerbs(service, ["add", "cli", "@daily", "hi"], { profile: "fixer" });
    expect(r.code).toBe(0);
    expect(service.get("cli")?.profile).toBe("fixer");
    // A trailing --profile still wins over the flag value.
    const r2 = await runCronVerbs(service, ["add", "cli2", "@daily", "hi", "--profile", "other"], {
      profile: "fixer",
    });
    expect(r2.code).toBe(0);
    expect(service.get("cli2")?.profile).toBe("other");
  });

  it("list shows the last-run status once a fire's worker completes", async () => {
    const { run, service } = await harness();
    await run(["add", "lr", "0 9 * * *", "hi"]);
    await service.recordLastRun("lr", {
      atMs: new Date(2026, 2, 1, 9, 0).getTime(),
      ok: false,
      error: "boom",
    });
    const listed = await run(["list"]);
    expect(listed.out[0]).toContain("last-run FAIL");
    expect(listed.out[0]).toContain("boom");
  });
});

describe("/cron slash command", () => {
  it("bare /cron lists; the arg text routes to the same verbs", async () => {
    const { service } = await harness();
    expect((await runCronSlash(service, "")).out).toEqual(["No scheduled tasks."]);
    await service.add({ expr: "@daily", prompt: "p", recurring: true, name: "d", origin: "model" });
    const listed = await runCronSlash(service, "list");
    expect(listed.out[0]).toContain("'d' @daily");
    expect((await runCronSlash(service, "delete d")).out).toEqual(["Deleted 'd'."]);
  });

  it("keeps a multi-word prompt intact, and reads an @shortcut as one field", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add n 0 9 * * * hello big world");
    expect(r.code).toBe(0);
    expect(service.get("n")?.prompt).toBe("hello big world");
    expect((await runCronSlash(service, "add m @hourly tick")).code).toBe(0);
    expect(service.get("m")?.expr).toBe("@hourly");
    expect(service.get("m")?.prompt).toBe("tick");
  });
});
