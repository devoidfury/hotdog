/// <reference lib="dom" />
// Run-state visibility (run-state.ts + the header's RunStateChip): the
// title and the chip track a synthetic turn lifecycle, and idle clears
// both. The chip is mounted through the real JSX runtime; the lifecycle is
// driven through the same seams the app wires (workingAtom effect, toolCall/
// toolResult frames).

import { describe, it, expect, beforeEach, afterEach, jest } from "bun:test";
import { mount, type DomNode, type Mounted } from "@utils/jsx";
import { RunStateChip } from "@extensions/webui/ui/header.tsx";
import {
  runStarted,
  toolCallStarted,
  toolStuck,
  turnDone,
  turnFailed,
  turnSettled,
  seedRunState,
  RUN_CLEAR_MS,
} from "@extensions/webui/ui/run-state.ts";

let current: Mounted | null = null;
let host: HTMLElement;

const chip = (): HTMLElement | null => host.querySelector("#run-state-chip");

beforeEach(() => {
  document.title = "hotdog";
  turnSettled(); // pristine: idle, plain title
  host = document.createElement("div");
  current = mount(RunStateChip(), host as unknown as DomNode);
});

afterEach(() => {
  current?.unmount();
  current = null;
  host.remove();
  jest.useRealTimers();
});

describe("run-state title", () => {
  it("working prefixes the plain title; idle restores it", () => {
    runStarted();
    expect(document.title).toBe("Working \u00b7 hotdog");
    turnSettled();
    expect(document.title).toBe("hotdog");
  });

  it("stuck names the tool, then the call id when unnamed", () => {
    runStarted();
    toolStuck("bash", "call-1");
    expect(document.title).toBe("Stuck: bash \u00b7 hotdog");
    toolStuck(undefined, "call-9");
    expect(document.title).toBe("Stuck: call-9 \u00b7 hotdog");
  });

  it("done and error ride the title, then clear through the timer", () => {
    jest.useFakeTimers();
    runStarted();
    turnDone();
    expect(document.title).toBe("Done \u00b7 hotdog");
    jest.advanceTimersByTime(RUN_CLEAR_MS);
    expect(document.title).toBe("hotdog");

    runStarted();
    turnFailed();
    expect(document.title).toBe("Error \u00b7 hotdog");
    jest.advanceTimersByTime(RUN_CLEAR_MS);
    expect(document.title).toBe("hotdog");
  });
});

describe("run-state header chip", () => {
  it("the region is mounted and polite even when idle", () => {
    const el = chip();
    expect(el).not.toBeNull();
    expect(el!.getAttribute("role")).toBe("status");
    expect(el!.getAttribute("aria-live")).toBe("polite");
    expect(el!.textContent).toBe("");
  });

  it("tracks a synthetic turn lifecycle: start, tool, stuck, demote, end", () => {
    runStarted();
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("working");
    expect(chip()!.getAttribute("aria-label")).toBe("Working");

    toolCallStarted(); // a call goes out mid-stuck-free run: stays working
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("working");

    toolStuck("bash", "call-1");
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("stuck");
    expect(chip()!.getAttribute("aria-label")).toBe("Stuck: bash");
    expect(chip()!.getAttribute("title")).toBe("Stuck: bash");

    toolCallStarted(); // the retry: demoted back to working
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("working");

    turnDone();
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("done");
  });

  it("error state and idle clear the glyph", () => {
    jest.useFakeTimers();
    runStarted();
    turnFailed();
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("error");
    expect(chip()!.getAttribute("aria-label")).toBe("Error");
    jest.advanceTimersByTime(RUN_CLEAR_MS);
    current!.render(RunStateChip());
    expect(chip()!.textContent).toBe("");
    expect(chip()!.hasAttribute("data-state")).toBe(false);
    expect(document.title).toBe("hotdog");
  });

  it("a stopped turn claims no glyph", () => {
    runStarted();
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("working");
    turnSettled();
    current!.render(RunStateChip());
    expect(chip()!.textContent).toBe("");
  });

  it("a seeded glyph persists past the clear window; a live timer and the next run start cannot eat it", () => {
    jest.useFakeTimers();
    seedRunState("done");
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("done");
    jest.advanceTimersByTime(RUN_CLEAR_MS * 2);
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("done");

    // A live clear timer armed before the seed must not eat the seed.
    runStarted();
    turnDone();
    seedRunState("error");
    jest.advanceTimersByTime(RUN_CLEAR_MS * 2);
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("error");

    runStarted();
    current!.render(RunStateChip());
    expect(chip()!.getAttribute("data-state")).toBe("working");
    turnSettled();
  });
});