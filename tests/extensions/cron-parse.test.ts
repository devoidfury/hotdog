import { describe, it, expect } from "bun:test";
import { parseCron, cronMatches, nextSlotAfter, latestSlotAtOrBefore } from "@experimental/cron/cron.ts";

const MIN = 60_000;
/** Build a local-time Date from parts (the parser is wall-clock local). */
function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

describe("parseCron", () => {
  it("accepts a plain expression and records its fields", () => {
    const spec = parseCron("30 9 * * 1-5");
    expect(spec).not.toBeNull();
    expect(spec!.minute.has(30)).toBe(true);
    expect(spec!.hour.has(9)).toBe(true);
    expect(spec!.dom).toBeNull();
    expect([...spec!.dow!].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("folds dow 7 onto 0", () => {
    const spec = parseCron("0 0 * * 7");
    expect(spec!.dow!.has(0)).toBe(true);
    expect(spec!.dow!.has(7)).toBe(false);
  });

  it("expands @shortcuts", () => {
    expect(parseCron("@hourly")!.expr).toBe("0 * * * *");
    expect(parseCron("@daily")!.expr).toBe("0 0 * * *");
    expect(parseCron("@weekly")!.expr).toBe("0 0 * * 0");
    expect(parseCron("@yearly")!.expr).toBe("0 0 1 1 *");
  });

  it("rejects malformed input loudly (null, not a silent default)", () => {
    expect(parseCron("")).toBeNull();
    expect(parseCron("* * * *")).toBeNull();
    expect(parseCron("* * * * * *")).toBeNull();
    expect(parseCron("60 * * * *")).toBeNull();
    expect(parseCron("* 24 * * *")).toBeNull();
    expect(parseCron("0 0 * * 8")).toBeNull();
    expect(parseCron("*/0 * * * *")).toBeNull();
    expect(parseCron("5-1 * * * *")).toBeNull();
    expect(parseCron("a b c d e")).toBeNull();
  });

  it("returns null for prototype-key names instead of throwing", () => {
    // SHORTCUTS is a plain object: bare lookup would hit Object.prototype.
    expect(parseCron("constructor")).toBeNull();
    expect(parseCron("__proto__")).toBeNull();
    expect(parseCron("toString")).toBeNull();
    expect(parseCron("hasOwnProperty")).toBeNull();
  });

  it("rejects a step term with extra slash components", () => {
    expect(parseCron("1/2/3 * * * *")).toBeNull();
    expect(parseCron("*/1/2 * * * *")).toBeNull();
  });

  it("rejects a dash range with extra components and an empty range before a step", () => {
    // "1-2-3" parses as nothing, not silently as 1-2.
    expect(parseCron("1-2-3 * * * *")).toBeNull();
    expect(parseCron("* *-2 * * *")).toBeNull();
    // "/5" is a step with no range: not silently */5.
    expect(parseCron("/5 * * * *")).toBeNull();
    expect(parseCron("0 /5 * * *")).toBeNull();
  });

  it("treats a bare number with a step as 'from here, every n'", () => {
    const spec = parseCron("5/20 * * * *");
    expect([...spec!.minute].sort((a, b) => a - b)).toEqual([5, 25, 45]);
  });

  it("treats a stepped dom as restricted, entering the dom/dow OR path", () => {
    // Only the literal "*" is unrestricted (Vixie semantics): "*/2" counts as
    // restricted, so both-restricted OR matching applies.
    const spec = parseCron("0 0 */2 * 5")!;
    expect(spec.dom).not.toBeNull();
    expect(spec.dow).not.toBeNull();
  });
});

describe("cronMatches", () => {
  it("applies the Vixie dom/dow OR rule when both are restricted", () => {
    const spec = parseCron("0 0 13 * 5")!;
    // The 13th, a Friday: matches.
    expect(cronMatches(spec, new Date(at(2026, 10, 13, 0, 0)))).toBe(true);
    // A Friday the 13th is not required: any Friday matches.
    expect(cronMatches(spec, new Date(at(2026, 10, 16, 0, 0)))).toBe(true);
    // Neither: no match.
    expect(cronMatches(spec, new Date(at(2026, 10, 14, 0, 0)))).toBe(false);
  });

  it("ANDs dom and dow when only one is restricted", () => {
    const onlyDom = parseCron("0 0 13 * *")!;
    expect(cronMatches(onlyDom, new Date(at(2026, 10, 13, 0, 0)))).toBe(true);
    expect(cronMatches(onlyDom, new Date(at(2026, 10, 16, 0, 0)))).toBe(false);
  });
});

describe("nextSlotAfter", () => {
  it("finds the next minute strictly after the query", () => {
    const spec = parseCron("* * * * *")!;
    expect(nextSlotAfter(spec, at(2026, 3, 1, 10, 30))).toBe(at(2026, 3, 1, 10, 31));
  });

  it("rolls over hour, day, month, and year", () => {
    const hourly = parseCron("0 * * * *")!;
    expect(nextSlotAfter(hourly, at(2026, 3, 1, 10, 59))).toBe(at(2026, 3, 1, 11, 0));
    const daily = parseCron("0 0 * * *")!;
    expect(nextSlotAfter(daily, at(2026, 3, 1, 23, 59))).toBe(at(2026, 3, 2, 0, 0));
    const monthly = parseCron("0 0 1 * *")!;
    expect(nextSlotAfter(monthly, at(2026, 3, 1, 0, 0))).toBe(at(2026, 4, 1, 0, 0));
    const yearly = parseCron("0 0 1 1 *")!;
    expect(nextSlotAfter(yearly, at(2026, 3, 1, 0, 0))).toBe(at(2027, 1, 1, 0, 0));
  });

  it("reaches Feb 29 across a non-leap year", () => {
    const spec = parseCron("0 12 29 2 *")!;
    expect(nextSlotAfter(spec, at(2026, 3, 1, 0, 0))).toBe(at(2028, 2, 29, 12, 0));
  });

  it("reaches Feb 29 2104 from March 2096 without burning the scan budget", () => {
    const spec = parseCron("59 23 29 2 *")!;
    expect(nextSlotAfter(spec, at(2096, 3, 1, 0, 0))).toBe(at(2104, 2, 29, 23, 59));
  });

  it("does not return the query instant itself", () => {
    const spec = parseCron("0 0 * * *")!;
    const at0 = at(2026, 3, 1, 0, 0);
    expect(nextSlotAfter(spec, at0)).toBe(at(2026, 3, 2, 0, 0));
  });
});

describe("latestSlotAtOrBefore", () => {
  it("includes the exact slot when now lands on one", () => {
    const spec = parseCron("*/15 * * * *")!;
    expect(latestSlotAtOrBefore(spec, at(2026, 3, 1, 10, 45), 60 * MIN)).toBe(at(2026, 3, 1, 10, 45));
  });

  it("returns null when the window holds no slot", () => {
    const spec = parseCron("0 0 1 1 *")!;
    expect(latestSlotAtOrBefore(spec, at(2026, 3, 1, 10, 0), 24 * 60 * MIN)).toBeNull();
  });

  it("bounds the search by the window", () => {
    const spec = parseCron("0 0 * * *")!;
    // 25h back reaches yesterday's midnight; 20min back does not.
    const now = at(2026, 3, 2, 0, 30);
    expect(latestSlotAtOrBefore(spec, now, 25 * 60 * MIN)).toBe(at(2026, 3, 2, 0, 0));
    expect(latestSlotAtOrBefore(spec, now, 20 * MIN)).toBeNull();
  });
});

describe("DST (America/New_York, isolated subprocess)", () => {
  // Bun runs every test file in one process, so mutating process.env.TZ here
  // would be process-global state for every other file. The DST assertions
  // run in a child process with TZ set instead.
  const cronUrl = new URL("../../src/experimental/cron/cron.ts", import.meta.url).pathname;
  const script = `
    import { parseCron, cronMatches, latestSlotAtOrBefore, nextSlotAfter } from ${JSON.stringify(cronUrl)};
    const HOUR = 3_600_000;
    const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
    const eq = (a, b, msg) => { if (a !== b) throw new Error(msg + ": " + a + " != " + b); };

    // 2026-03-08: 02:30 does not exist; the clock jumps 02:00 -> 03:00.
    const spec = parseCron("30 2 * * *");
    const now = at(2026, 3, 8, 3, 45);
    eq(latestSlotAtOrBefore(spec, now, 24 * HOUR), null, "24h window holds no slot");
    eq(latestSlotAtOrBefore(spec, now, 72 * HOUR), at(2026, 3, 7, 2, 30), "wider window pays yesterday's real 02:30");
    // nextSlotAfter skips the nonexistent 02:30 and lands on the next day's.
    eq(nextSlotAfter(spec, at(2026, 3, 8, 1, 45)), at(2026, 3, 9, 2, 30), "spring-forward skips the nonexistent slot");

    // 2026-11-01: 01:30 happens twice (EDT then EST); the slot still exists.
    const fall = parseCron("30 1 * * *");
    const slot = latestSlotAtOrBefore(fall, at(2026, 11, 1, 1, 45), HOUR);
    if (slot === null) throw new Error("fall-back slot missing");
    if (!cronMatches(fall, new Date(slot))) throw new Error("fall-back slot does not match");
    // nextSlotAfter returns the first occurrence from 00:45, and the second
    // (the repeated, EST) occurrence from 01:45 -- exactly one hour later.
    const n1 = nextSlotAfter(fall, at(2026, 11, 1, 0, 45));
    const n2 = nextSlotAfter(fall, at(2026, 11, 1, 1, 45));
    if (n1 === null || !cronMatches(fall, new Date(n1))) throw new Error("first fall-back occurrence missing");
    if (n2 === null || n2 - n1 !== HOUR) throw new Error("second fall-back occurrence missing");
    if (!cronMatches(fall, new Date(n2))) throw new Error("second fall-back occurrence does not match");
    console.log("OK");
  `;

  it("spring-forward skips a nonexistent slot; fall-back keeps the repeated hour", () => {
    const r = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, TZ: "America/New_York" },
    });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("OK");
  });
});
