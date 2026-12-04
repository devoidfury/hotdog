// A fake IntersectionObserver for the headless test DOM, per-test OPT-IN.
//
// Why opt-in: the image strip branches on the observer's PRESENCE
// (rows/images.tsx arms the omitted-history stub through its attach ref).
// No observer (the plain fake DOM) means fetch AT RENDER; an observer means
// observe-and-fetch-on-intersection. The fetch-at-render branch is
// deliberately pinned in message-list.test.ts's "history image stubs"
// block: every pin there (pixels swap, refusal error in the box, over-cap
// note, mirror pages, independent settles) starts the fetch WITHOUT anyone
// intersecting a box. Installing this class as a permanent preload global
// would flip production into the deferred branch and turn every one of
// those pins red. So it lives here, installed per test, restored in
// afterEach -- and the intersect is driven BY HAND: there is no layout
// engine, the test says "this box intersected".
//
// Fidelity contract (pinned in intersection-observer.test.ts):
// - observe() registers the target; unobserve() unregisters.
// - fire(el) delivers ONE intersecting record synchronously (browsers
//   deliver async; sync delivery keeps the pins readable and matches the
//   production code, which never assumes a frame boundary).
// - disconnect() STOPS DELIVERY: a later fire() is silent. That is what
//   makes "disconnect on the first intersecting record" observable.
// - fire(el, { force: true }) delivers anyway, simulating records already
//   queued when disconnect ran -- there the production `requested` guard
//   is the layer under test, not this fake's bookkeeping.
// - takeRecords() is always empty; threshold/root/rootMargin semantics are
//   NOT modeled (nothing in src reads them).

export interface FakeIntersectionRecord {
  isIntersecting: boolean;
  target: Element;
}

export type FakeIntersectionObserverCallback = (
  records: FakeIntersectionRecord[],
  observer: FakeIntersectionObserver,
) => void;

export class FakeIntersectionObserver {
  readonly observed: Element[] = [];
  /** disconnect() calls: production disconnects on the first intersecting
   *  record, on the ref going null, and via strip teardown. */
  disconnects = 0;
  /** Records actually delivered (force included); inert fires don't count. */
  deliveries = 0;
  private disconnected = false;

  constructor(private readonly cb: FakeIntersectionObserverCallback) {}

  observe(el: Element): void {
    this.observed.push(el);
  }

  unobserve(el: Element): void {
    const i = this.observed.indexOf(el);
    if (i >= 0) this.observed.splice(i, 1);
  }

  disconnect(): void {
    this.disconnected = true;
    this.disconnects++;
  }

  takeRecords(): FakeIntersectionRecord[] {
    return [];
  }

  /** The manual trigger: deliver one intersecting record for `el`. Inert
   *  after disconnect unless force is set (the queued-records posture). */
  fire(el: Element, opts?: { force?: boolean }): void {
    if (this.disconnected && !opts?.force) return;
    this.deliveries++;
    this.cb([{ isIntersecting: true, target: el }], this);
  }
}

export interface FakeIoRig {
  /** Every observer constructed since install, in construction order. */
  readonly instances: FakeIntersectionObserver[];
  /** The newest observer watching `el`; undefined if none (or unobserved). */
  forTarget(el: Element): FakeIntersectionObserver | undefined;
}

// Nesting-safe stack: install() captures whatever the global was (in the
// plain fake DOM: absent) and restore() pops back to it. A restore() on an
// empty stack is inert, so an afterEach restore is safe even when a test
// restored early to pin the headless path itself.
const stack: { had: boolean; prev: unknown }[] = [];

export function installFakeIntersectionObserver(): FakeIoRig {
  const g = globalThis as Record<string, unknown>;
  stack.push({ had: "IntersectionObserver" in g, prev: g.IntersectionObserver });
  const instances: FakeIntersectionObserver[] = [];
  class RiggedIntersectionObserver extends FakeIntersectionObserver {
    constructor(cb: FakeIntersectionObserverCallback) {
      super(cb);
      instances.push(this);
    }
  }
  g.IntersectionObserver = RiggedIntersectionObserver;
  return {
    instances,
    forTarget: (el) => {
      for (let i = instances.length - 1; i >= 0; i--) {
        if (instances[i]!.observed.includes(el)) return instances[i];
      }
      return undefined;
    },
  };
}

export function restoreIntersectionObserver(): void {
  const frame = stack.pop();
  if (!frame) return;
  const g = globalThis as Record<string, unknown>;
  if (frame.had) g.IntersectionObserver = frame.prev;
  else delete g.IntersectionObserver;
}
