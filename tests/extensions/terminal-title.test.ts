// Terminal-title writer unit tests: the escape sequence for each run state,
// the idle restore, the teardown clear, and the config pin that
// uiInteractiveCli.terminalTitle=false suppresses every write. Write-capture
// idiom (an array sink), no real tty, injectable timers for the clear.

import { describe, it, expect } from "bun:test";
import { TerminalTitle, titleEscape, titleEscapes, TITLE_CLEAR_MS } from "@extensions/ui-interactive-cli/terminal-title.ts";
import extensionMeta from "@extensions/ui-interactive-cli/extension.json" with { type: "json" };

function rig(enabled = true) {
  const writes: string[] = [];
  let scheduled: (() => void) | null = null;
  const title = new TerminalTitle({
    write: (s) => writes.push(s),
    enabled,
    schedule: (cb) => {
      scheduled = cb;
      return "t";
    },
    cancel: () => {
      scheduled = null;
    },
  });
  return { title, writes, fire: () => scheduled?.() };
}

describe("titleEscape", () => {
  it("is OSC 0, BEL-terminated", () => {
    expect(titleEscape("Working")).toBe("\x1b]0;Working\x07");
  });

  it("titleEscapes rides OSC 0 AND OSC 2, one chunk", () => {
    expect(titleEscapes("Working")).toBe("\x1b]0;Working\x07\x1b]2;Working\x07");
  });
});

describe("TerminalTitle", () => {
  it("writes the escape for each state", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck("bash", "call-1");
    title.done();
    expect(writes).toEqual([
      titleEscapes("Working"),
      titleEscapes("Stuck: bash"),
      titleEscapes("Done"),
    ]);
  });

  it("stuck names the call id when the tool is unnamed", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck(undefined, "call-9");
    expect(writes[1]).toBe(titleEscapes("Stuck: call-9"));
  });

  it("stuck unnamed and id-less falls back to the generic label", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck(undefined, undefined);
    expect(writes[1]).toBe(titleEscapes("Stuck: tool call"));
  });

  it("a turn start supersedes a pending done/error clear", () => {
    const { title, writes, fire } = rig();
    title.done();
    title.start();
    fire(); // the stale clear must not land after the new working title
    expect(writes).toEqual([titleEscapes("Done"), titleEscapes("Working")]);
  });

  it("a tool call demotes a stuck label back to working", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck("bash", "c1");
    title.toolCall();
    expect(writes).toEqual([
      titleEscapes("Working"),
      titleEscapes("Stuck: bash"),
      titleEscapes("Working"),
    ]);
  });

  it("toolCall is a no-op unless stuck", () => {
    const { title, writes } = rig();
    title.start();
    title.toolCall();
    expect(writes).toEqual([titleEscapes("Working")]);
  });

  it("stuck is ignored outside an in-flight run", () => {
    const { title, writes } = rig();
    title.stuck("bash", "c1"); // idle: history, not a live stuck
    title.start();
    title.done();
    title.stuck("bash", "c2"); // done riding: not a live stuck
    expect(writes).toEqual([titleEscapes("Working"), titleEscapes("Done")]);
  });

  it("idle restores the plain title after the done/error clear", () => {
    const { title, writes, fire } = rig();
    title.start();
    title.done();
    fire();
    expect(writes).toEqual([titleEscapes("Working"), titleEscapes("Done"), titleEscapes("")]);
  });

  it("the clear rides TITLE_CLEAR_MS", () => {
    const delays: number[] = [];
    const writes: string[] = [];
    new TerminalTitle({
      write: (s) => writes.push(s),
      schedule: (_cb, ms) => {
        delays.push(ms);
        return "t";
      },
    }).done();
    expect(delays).toEqual([TITLE_CLEAR_MS]);
  });

  it("teardown clear restores the plain title and is idempotent", () => {
    const { title, writes } = rig();
    title.start();
    title.idle();
    title.idle(); // already idle: no second escape
    expect(writes).toEqual([titleEscapes("Working"), titleEscapes("")]);
  });

  it("teardown clear on a never-titled session writes nothing", () => {
    const { title, writes } = rig();
    title.idle();
    expect(writes).toEqual([]);
  });

  it("sanitizes control bytes out of the stuck detail", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck("ba\x1b]0;sh", "c1");
    expect(writes[1]).toBe(titleEscapes("Stuck: ba ]0;sh"));
  });

  it("reassert re-writes the live label and is a no-op when idle", () => {
    const { title, writes } = rig();
    title.start();
    title.reassert();
    title.idle();
    title.reassert();
    expect(writes).toEqual([
      titleEscapes("Working"),
      titleEscapes("Working"),
      titleEscapes(""),
    ]);
  });

  it("reassert carries the stuck detail, not a bare label", () => {
    const { title, writes } = rig();
    title.start();
    title.stuck("bash", "c1");
    title.reassert();
    expect(writes[2]).toBe(titleEscapes("Stuck: bash"));
  });

  it("config pin: enabled=false suppresses every write", () => {
    const { title, writes, fire } = rig(false);
    title.start();
    title.toolCall();
    title.stuck("bash", "c1");
    title.done();
    title.error();
    title.idle();
    fire();
    expect(writes).toEqual([]);
  });
});

describe("uiInteractiveCli.terminalTitle schema pin", () => {
  const schema = extensionMeta.configSchema as unknown as {
    uiInteractiveCli: {
      properties: {
        terminalTitle?: { type?: string; default?: boolean };
        terminalTitleDiagnose?: { type?: string; default?: boolean };
      };
    };
  };
  const knob = schema.uiInteractiveCli.properties.terminalTitle;

  it("is a boolean defaulting to true", () => {
    expect(knob?.type).toBe("boolean");
    expect(knob?.default).toBe(true);
  });

  it("terminalTitleDiagnose is a boolean defaulting to false", () => {
    const diag = schema.uiInteractiveCli.properties.terminalTitleDiagnose;
    expect(diag?.type).toBe("boolean");
    expect(diag?.default).toBe(false);
  });
});