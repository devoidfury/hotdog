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
import { renderTask, runCronSlash, runCronVerbs } from "@experimental/cron/surfaces.ts";
import { CronTool } from "@experimental/cron/tool.ts";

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

  it("neutralizes control characters in raw argv (delete name, unknown verb)", async () => {
    // delete/verb names are argv tokens, not validated store ids: the reply
    // is echoed straight to the terminal, so escapes must arrive neutralized.
    const { run } = await harness();
    const miss = await run(["delete", "victim\n\u001b[2J"]);
    expect(miss.code).toBe(1);
    expect(miss.err[0]!).not.toMatch(/[\r\n\u001b]/);
    expect(miss.err[0]).toContain("No task named 'victim [U+001B][2J'.");
    const verb = await run(["frob\r\u001bcation"]);
    expect(verb.code).toBe(1);
    expect(verb.err[0]!).not.toMatch(/[\r\n\u001b]/);
    expect(verb.err[0]).toContain("Unknown cron verb 'frob[U+000D][U+001B]cation'.");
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

  it("--once stores a one-shot and the prompt survives", async () => {
    const { service } = await harness();
    const r = await runCronVerbs(service, ["add", "one", "@daily", "hi", "there"], { once: true });
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("one-shot");
    const t = service.get("one");
    expect(t?.recurring).toBe(false);
    expect(t?.prompt).toBe("hi there");
  });

  it("a mid-sentence --once in the prompt is not a flag", async () => {
    const { run, service } = await harness();
    const r = await run(["add", "mid", "@daily", "document", "the", "--once", "flag", "in", "README"]);
    expect(r.code).toBe(0);
    expect(service.get("mid")?.prompt).toBe("document the --once flag in README");
    expect(service.get("mid")?.recurring).toBe(true);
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

describe("/cron slash surface: --once and multi-line prompts", () => {
  it("lifts a TRAILING --once; the same token mid-prompt is prompt text", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add n @daily hi --once");
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("one-shot");
    expect(service.get("n")?.recurring).toBe(false);
    expect(service.get("n")?.prompt).toBe("hi");

    const mid = await runCronSlash(service, "add m @daily document the --once flag");
    expect(mid.code).toBe(0);
    expect(service.get("m")?.recurring).toBe(true);
    expect(service.get("m")?.prompt).toBe("document the --once flag");
  });

  it("combines a trailing --once with the trailing --profile pair", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add b @daily hi --profile fixer --once");
    expect(r.code).toBe(0);
    expect(service.get("b")?.profile).toBe("fixer");
    expect(service.get("b")?.recurring).toBe(false);
    expect(service.get("b")?.prompt).toBe("hi");
  });

  it("lifts --once in the usage-printed order (--once before the pair) too", async () => {
    const { service } = await harness();
    // The shared usage line prints "[--once] [--profile <name>]", so this is
    // the order a user copies; it must not fold --once into the prompt.
    const r = await runCronSlash(service, "add u @daily hi --once --profile fixer");
    expect(r.code).toBe(0);
    expect(service.get("u")?.profile).toBe("fixer");
    expect(service.get("u")?.recurring).toBe(false);
    expect(service.get("u")?.prompt).toBe("hi");
  });

  it("consumes a doubled --once with no residue in the prompt", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add d @daily hi --once --once");
    expect(r.code).toBe(0);
    expect(service.get("d")?.recurring).toBe(false);
    expect(service.get("d")?.prompt).toBe("hi");
  });

  it("does not lift a second profile flag out of the prompt", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add p @daily hi --profile --once --profile fixer");
    expect(r.code).toBe(0);
    expect(service.get("p")?.prompt).toBe("hi --profile");
    expect(service.get("p")?.profile).toBe("fixer");
    expect(service.get("p")?.recurring).toBe(false);
  });

  it("still rejects a dangling profile flag before a trailing once", async () => {
    const { service } = await harness();
    const r = await runCronSlash(service, "add dangling @daily hi --profile --once");
    expect(r.code).toBe(1);
    expect(r.err).toContain("--profile needs a name.");
    expect(service.get("dangling")).toBeNull();
  });

  it("list keeps one line per task across a multi-line prompt", async () => {
    const { run } = await harness();
    await run(["add", "ml", "@daily", "one\ntwo\n  three"]);
    const listed = await run(["list"]);
    expect(listed.out).toHaveLength(1);
    expect(listed.out[0]).toContain("prompt=one two three");
  });

  it("renders every dynamic field on one spoof-safe line", () => {
    const row = renderTask({ nextFire: () => null } as any, {
      id: "n",
      expr: "@daily\rbad",
      prompt: "one\r\ntwo\rthree\u2028four",
      recurring: true,
      createdAt: 0,
      lastDispatch: null,
      profile: "fixer\nbad",
      lastRun: { atMs: 0, ok: false, error: "boom\r\nfake\u001b[2J" },
    } as any);
    expect(row).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(row).toContain("@daily[U+000D]bad");
    expect(row).toContain("profile=fixer bad");
    expect(row).toContain("boom[U+000D] fake[U+001B][2J");
    expect(row).toContain("prompt=one[U+000D] two[U+000D]three four");
  });
});

describe("cron verb flag ownership and output boundaries", () => {
  it("rejects add-only flags for CLI list and delete without deleting", async () => {
    const { service } = await harness();
    await service.add({ expr: "@daily", prompt: "p", recurring: true, name: "n", origin: "user" });

    for (const base of [{ once: true }, { profile: "fixer" }]) {
      const listed = await runCronVerbs(service, ["list"], base);
      expect(listed.code).toBe(1);
      expect(listed.err[0]).toContain("add verb");
      const deleted = await runCronVerbs(service, ["delete", "n"], base);
      expect(deleted.code).toBe(1);
      expect(deleted.err[0]).toContain("add verb");
      expect(service.get("n")).not.toBeNull();
    }

    expect((await runCronVerbs(service, ["list", "--once"])).code).toBe(1);
    expect((await runCronVerbs(service, ["delete", "n", "--once"])).code).toBe(1);
    expect(service.get("n")).not.toBeNull();
  });

  it("rejects add-only flags through slash list and delete without deleting", async () => {
    const { service } = await harness();
    await service.add({ expr: "@daily", prompt: "p", recurring: true, name: "n", origin: "user" });

    for (const text of ["list --once", "delete n --once", "list --profile fixer", "delete n --profile fixer"]) {
      const result = await runCronSlash(service, text);
      expect(result.code).toBe(1);
      expect(result.err[0]).toContain("add verb");
      expect(service.get("n")).not.toBeNull();
    }
  });

  it("uses the last repeated slash profile pair", async () => {
    const { service } = await harness();
    const result = await runCronSlash(service, "add repeated @daily hi --profile first --profile second");
    expect(result.code).toBe(0);
    expect(service.get("repeated")?.profile).toBe("second");
    expect(service.get("repeated")?.prompt).toBe("hi");
  });

  it("neutralizes expressions in verb success and validation output", async () => {
    const { service } = await harness();
    const added = await runCronVerbs(service, ["add", "line", "0 9 *\r*\n*", "p"]);
    expect(added.code).toBe(0);
    expect(added.out).toHaveLength(1);
    expect(added.out[0]!).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(added.out[0]!).toContain("[U+000D]");

    const bad = await runCronVerbs(service, ["add", "bad", "0 9 *\n* * nope\u001b[2J", "p"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toHaveLength(1);
    expect(bad.err[0]!).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(bad.err[0]!).toContain("[U+001B]");

    const never = await runCronVerbs(service, ["add", "never", "0 0 31\r2\n*", "p"]);
    expect(never.code).toBe(1);
    expect(never.err[0]!).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(never.err[0]!).toContain("[U+000D]");
  });

  it("neutralizes expressions in CronTool schedule success and error output", async () => {
    const { service } = await harness();
    const tool = new CronTool({ service });
    const made = await tool.execute({
      action: "schedule",
      name: "tool-line",
      schedule: "0 9 *\r*\n*",
      prompt: "p",
    });
    expect(made.success).toBe(true);
    expect(made.output).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(made.output).toContain("[U+000D]");

    const bad = await tool.execute({
      action: "schedule",
      schedule: "0 9 *\n* * nope\u001b[2J",
      prompt: "p",
    });
    expect(bad.success).toBe(false);
    expect(bad.error!).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(bad.error!).toContain("[U+001B]");

    const never = await tool.execute({
      action: "schedule",
      schedule: "0 0 31\r2\n*",
      prompt: "p",
    });
    expect(never.success).toBe(false);
    expect(never.error!).not.toMatch(/[\r\n\u2028\u2029\u001b]/);
    expect(never.error!).toContain("[U+000D]");
  });
});
