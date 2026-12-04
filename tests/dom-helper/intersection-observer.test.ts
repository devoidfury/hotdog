/// <reference lib="dom.iterable" />
// Pins for the fake IntersectionObserver helper and, through it, for the
// production browser branch of the omitted-image stub (rows/images.tsx):
// observe -> intersect -> fetch exactly once -> disconnect, plus the
// unmount path (clear() while observed must end the story). The headless
// fake DOM defines no observer, so message-list.test.ts only exercises the
// fetch-at-render fork; this file owns the browser branch.
//
// The observer is installed ONLY inside this file (afterEach restores it):
// the no-observer path is pinned there with deliberate determinism, and
// this file must stay runnable before, between, or after it without
// touching that behavior.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  createMessageList,
  type MessageListManager,
  type UiImage,
} from "@extensions/webui/ui/chat/message-list.ts";
import {
  FakeIntersectionObserver,
  installFakeIntersectionObserver,
  restoreIntersectionObserver,
  type FakeIoRig,
} from "./intersection-observer.ts";

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const stub = (entryIndex: number, imageIndex: number): UiImage => ({
  mimeType: "image/png",
  omitted: true,
  bytes: 614_400,
  entryIndex,
  imageIndex,
});

// ── the fake's own contract ─────────────────────────────────────────────────
// These are not decoration: the production pins below read `disconnects`
// and rely on "disconnect stops delivery" to tell "the code disconnected"
// apart from "the code would have fetched again anyway".

describe("fake IntersectionObserver rig (contract)", () => {
  it("observe() registers the target; fire() delivers one intersecting record synchronously", () => {
    const seen: Array<[boolean, Element]> = [];
    const io = new FakeIntersectionObserver((records) => {
      for (const r of records) seen.push([r.isIntersecting, r.target]);
    });
    const el = document.createElement("div");
    io.observe(el);
    expect(io.observed.length).toBe(1);
    expect(io.observed[0]).toBe(el);
    expect(seen).toHaveLength(0);
    io.fire(el);
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe(true);
    expect(seen[0]![1]).toBe(el);
    expect(io.deliveries).toBe(1);
  });

  it("disconnect() stops delivery; unobserve() unregisters", () => {
    let hits = 0;
    const io = new FakeIntersectionObserver(() => hits++);
    const el = document.createElement("div");
    io.observe(el);
    io.fire(el);
    expect(hits).toBe(1);
    io.disconnect();
    expect(io.disconnects).toBe(1);
    io.fire(el);
    io.fire(el);
    expect(hits).toBe(1); // a dead observer stays silent...
    io.fire(el, { force: true });
    expect(hits).toBe(2); // ...except the queued-records posture
    io.unobserve(el);
    expect(io.observed.length).toBe(0);
  });

  it("install swaps the global; restore puts it back; restore is idempotent", () => {
    expect("IntersectionObserver" in globalThis).toBe(false);
    const rig = installFakeIntersectionObserver();
    expect(typeof IntersectionObserver).toBe("function");
    new IntersectionObserver(() => {}); // constructed through the GLOBAL, that's the point
    expect(rig.instances.length).toBe(1);
    restoreIntersectionObserver();
    expect("IntersectionObserver" in globalThis).toBe(false);
    restoreIntersectionObserver(); // idempotent (afterEach double-restore)
  });
});

// ── production: the browser branch of the image-stub fetch ─────────────────

describe("history image stubs with a fake IntersectionObserver (the browser branch)", () => {
  let rig: FakeIoRig;
  let container: HTMLElement;
  let ml: MessageListManager;

  function setup(opts?: Parameters<typeof createMessageList>[1]): void {
    container = document.createElement("div");
    (container as unknown as { clientHeight: number }).clientHeight = 500;
    ml = createMessageList(container, opts);
  }

  beforeEach(() => {
    rig = installFakeIntersectionObserver();
  });
  afterEach(() => {
    restoreIntersectionObserver();
  });

  it("render arms an observer per fetchable box and fetches NOTHING at render", () => {
    let calls = 0;
    setup({
      onFetchImage: () => {
        calls++;
        return new Promise<UiImage>(() => {});
      },
    });
    ml.handleUserMessage({
      content: "x",
      images: [stub(7, 0), stub(7, 1), { mimeType: "image/png", omitted: true, bytes: 5 }],
    });
    // The deferred fork: the fetch-at-render pins of message-list.test.ts
    // expect the opposite, and that contrast is the point.
    expect(calls).toBe(0);
    const boxes = container.querySelectorAll(".image-stub");
    expect(boxes.length).toBe(3);
    // one observer per FETCHABLE box (the coordinateless box is static:
    // no observer, ever); each observes exactly one target -- its own box.
    expect(rig.instances.length).toBe(2);
    expect(rig.instances.every((io) => io.observed.length === 1)).toBe(true);
    expect(rig.forTarget(boxes[0] as Element)).toBeDefined();
    expect(rig.forTarget(boxes[1] as Element)).toBeDefined();
    expect(rig.forTarget(boxes[2] as Element)).toBeUndefined();
  });

  it("the first intersecting record fetches exactly once and disconnects that observer", () => {
    const calls: Array<[number, number]> = [];
    setup({
      onFetchImage: (ei, ii) => {
        calls.push([ei, ii]);
        return new Promise<UiImage>(() => {});
      },
    });
    ml.handleUserMessage({ content: "x", images: [stub(7, 0), stub(7, 1)] });
    const boxes = container.querySelectorAll(".image-stub");
    const io0 = rig.forTarget(boxes[0] as Element)!;
    const io1 = rig.forTarget(boxes[1] as Element)!;

    io0.fire(boxes[0] as Element);
    expect(calls).toEqual([[7, 0]]);
    expect(io0.deliveries).toBe(1);
    // Production rule: disconnect on the first intersecting record.
    expect(io0.disconnects).toBe(1);
    // One fetch per box even if the observer would fire again: the fake
    // drops post-disconnect delivery (a browser's behavior)...
    io0.fire(boxes[0] as Element);
    expect(calls).toEqual([[7, 0]]);
    // ...and even a record queued past disconnect cannot re-fetch -- the
    // slot's `requested` guard is the net under the disconnect.
    io0.fire(boxes[0] as Element, { force: true });
    expect(calls).toEqual([[7, 0]]);
    // The untouched sibling is still armed and answers for its OWN box only.
    expect(io1.disconnects).toBe(0);
    io1.fire(boxes[1] as Element);
    expect(calls).toEqual([[7, 0], [7, 1]]);
  });

  it("a settle swaps pixels into the intersected slot; the pending sibling keeps its stub and its observer", async () => {
    const resolvers = new Map<number, (v: UiImage) => void>();
    setup({
      onFetchImage: (_ei, ii) => new Promise<UiImage>((res) => resolvers.set(ii, res)),
    });
    ml.handleUserMessage({ content: "x", images: [stub(7, 0), stub(7, 1)] });
    const boxes = container.querySelectorAll(".image-stub");
    const io0 = rig.forTarget(boxes[0] as Element)!;
    const io1 = rig.forTarget(boxes[1] as Element)!;
    io0.fire(boxes[0] as Element);
    resolvers.get(0)!({ mimeType: "image/png", data: "QUJD" });
    await flush();
    const strip = container.querySelector(".message-images")!;
    const kids = [...strip.children];
    expect(kids.length).toBe(2);
    expect(kids[0]!.tagName.toLowerCase()).toBe("img");
    expect(kids[0]!.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(kids[1]!.classList.contains("image-stub")).toBe(true);
    // The success swap never armed or killed the sibling's observer.
    expect(io1.disconnects).toBe(0);
    io1.fire(boxes[1] as Element);
    expect(io1.deliveries).toBe(1);
  });

  it("a strip torn down by clear() while observed disconnects and never fetches afterward", async () => {
    let calls = 0;
    setup({
      onFetchImage: () => {
        calls++;
        return new Promise<UiImage>(() => {});
      },
    });
    ml.handleUserMessage({ content: "x", images: [stub(7, 0), stub(7, 1)] });
    const boxes = [...container.querySelectorAll(".image-stub")] as Element[];
    const io0 = rig.forTarget(boxes[0]!)!;
    const io1 = rig.forTarget(boxes[1]!)!;
    ml.clear(); // the strip's mount dies with the view
    expect(container.querySelectorAll(".image-stub").length).toBe(0);
    // Belt AND braces both ran (teardown disconnect + ref-null disconnect);
    // the contract is "at least one" and "silent from here on".
    expect(io0.disconnects).toBeGreaterThanOrEqual(1);
    expect(io1.disconnects).toBeGreaterThanOrEqual(1);
    io0.fire(boxes[0]!);
    io1.fire(boxes[1]!);
    await flush();
    expect(calls).toBe(0);
    expect(container.querySelector("img")).toBeNull();
  });

  it("restore() puts the pinned headless path back: fetch at render, no observer", () => {
    restoreIntersectionObserver(); // afterEach's extra restore is a no-op
    let calls = 0;
    setup({
      onFetchImage: () => {
        calls++;
        return new Promise<UiImage>(() => {});
      },
    });
    expect(typeof IntersectionObserver).toBe("undefined");
    ml.handleUserMessage({ content: "x", images: [stub(7, 0)] });
    // The fetch-at-render determinism survives this file's existence: the
    // fetch starts SYNCHRONOUSLY with render, exactly as message-list.test.ts
    // pins.
    expect(calls).toBe(1);
    expect(rig.instances.length).toBe(0);
  });
});
