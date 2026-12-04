/**
 * bench-instrument: mutation counting for the message-list bench
 * (message-list.bench.test.ts). Patches the dom-helper prototypes for one
 * scenario run, counts the manager's DOM mutations per operation, and
 * attributes each to the transcript ROW whose subtree it lands in.
 * Measurement only; touches no production code.
 *
 * Unit of count -- one call of a public fake-DOM mutator, the granularity a
 * MutationObserver sees:
 *   createElement   createElement + createElementNS folded (the mount routes
 *                   inline <svg> through createElementNS; splitting them
 *                   would fragment one "nodes built" signal).
 *   appendChild     once per call; the wrapper delegates to the ORIGINAL
 *                   insertBefore, so an append is never double-tallied as an
 *                   insert. Appending a DOCUMENT FRAGMENT does tally the
 *                   expansion's per-child insertBefore calls -- the browser
 *                   performs those N insertions too.
 *   insertBefore    explicit inserts, fragment expansions, and the mount's
 *                   ordering pass (mount only inserts, never appendChild;
 *                   the append/insert split is a signal on its own).
 *   remove          removeChild; DNode.remove() delegates here, so one
 *                   removal counts once. The textContent/innerHTML setters
 *                   detach old children via removeChild (index.ts), so their
 *                   removals land here the way a browser reports them.
 *   setAttribute    classList add/remove/toggle sync, className and dataset
 *                   writes all funnel through it. removeAttribute is not in
 *                   the op list (rare in this code).
 *   textContent     property write; its internal cost (k removals + one
 *                   DText appendChild) tallies alongside.
 *   innerHTML       set, counted once; the parse's createElement/
 *                   setAttribute/appendChild are genuine node-building work
 *                   and tally too -- exactly the work the mount must
 *                   reproduce when it replaces a parse.
 *   dataWrite       a TEXT node's `data` write (the mount's in-place text
 *                   patch, `(e.dom as DomText).data = value`) plus one per
 *                   createTextNode (a text node's birth). Added AFTER the
 *                   baseline was cut: the mount's two text paths were
 *                   invisible to the counters, and the JSX text win landed
 *                   exactly there. NOT charged for text nodes the fake DOM
 *                   materializes internally (the textContent setter's own
 *                   `new DText`, the innerHTML parser's text nodes): that
 *                   cost already tallies through the removals + appendChild
 *                   they perform, and a browser reports one mutation, not
 *                   two. A text node's own textContent write stays ONE op
 *                   (textContent): data and textContent are the same slot.
 *
 * Blind spots (fixed 8-op list):
 *   - createComment / createDocumentFragment are not counted; a comment
 *     placeholder costs as an insert, not a create.
 *   - Moving an attached node tallies the insertion only; the implicit
 *     detach is an internal splice, not a public removeChild call.
 *   - Artifacts cut before dataWrite carry 7 keys; compare ops BY NAME --
 *     a missing key reads as "no data", never as zero.
 *
 * Attribution rule (every number follows it): for the node mutated -- for
 * insert/remove that is the PARENT being mutated -- walk parentNode up to
 * the direct child of the scenario's message-list container element. That
 * child is the "row" (transcript row, thinking block, tool block, footer
 * bar: all container children). Buckets:
 *   perRow                one counter set per row identity, reported with
 *                         the container child index and the class-derived
 *                         labels seen (creation label first; e.g. "message
 *                         assistant streaming" before finalize drops
 *                         "streaming").
 *   container             mutations OF the container itself -- rows
 *                         appended/removed. Container chrome (a jump
 *                         button) would land here too; the bench passes no
 *                         jumpHost, so container ops are exactly row add /
 *                         row remove.
 *   detachedUnresolved    mutations that never anchor under this container
 *                         by run end. Dominant case: the streaming renderer
 *                         parses each block into a fresh detached wrapper div
 *                         (updateMdDom's scaffold) and appends into it --
 *                         cost the imperative pipeline pays and the mount
 *                         would not, surfaced here instead of hiding in a
 *                         total.
 * Resolution is two-pass: a mutation on an ATTACHED node resolves to its row
 * at record time (authoritative even if the row is later removed); a mutation
 * on a detached node (a row's build phase) resolves at window end by the
 * node's final resting place. A build whose row landed and was later removed
 * (a stream-reset row, the transient Thinking row) still attributes to that
 * row via the ever-a-row set. Appends INTO a document fragment follow the
 * fragment: the row that first consumes it absorbs those build ops.
 *
 * One instrument at a time (prototypes are global); start/stop is explicit
 * and scenarios never overlap. beginWindow/endWindow carve a run into
 * windows (one per streaming frame for the curves): windows are labels on
 * events, aggregated by report() after resolution.
 */

import { DDocument, DElement, DText } from "./index.ts";

export const BENCH_OPS = [
  "createElement",
  "appendChild",
  "insertBefore",
  "remove",
  "setAttribute",
  "textContent",
  "innerHTML",
  // Index 7, appended: artifacts cut before this op carry 7 keys. Compare
  // ops BY NAME -- a missing dataWrite key means NOT MEASURED, never "0".
  "dataWrite",
] as const;

export type BenchOp = (typeof BENCH_OPS)[number];
export const NUM_OPS = BENCH_OPS.length;

// Op indexes into the numeric arrays, matching BENCH_OPS order.
const OP_CREATE = 0;
const OP_APPEND = 1;
const OP_INSERT = 2;
const OP_REMOVE = 3;
const OP_ATTR = 4;
const OP_TEXT = 5;
const OP_HTML = 6;
const OP_DATA = 7;

/** Pseudo-row ids: the container itself, and the never-anchored bucket. */
export const ROW_OUTSIDE = -2;
export const ROW_UNRESOLVED = -3;

/** Parent-chain walk cap: the transcript tree is shallow; a longer chain is
 *  a cycle (a fake-DOM bug), not a deep document. */
const WALK_LIMIT = 4096;

// Structural view of the fake DOM sufficient for the walk. The real objects
// are dom-helper's DNode/DElement/DText/DFragment; only parentNode,
// childNodes, nodeType, tagName and class access are touched.
interface DomLike {
  parentNode: DomLike | null;
  childNodes: DomLike[];
  nodeType?: number;
  tagName?: string;
  getAttribute?(name: string): string | null;
}

interface Event {
  op: number;
  win: number; // window index at record, -1 = outside any window
  row: number; // rowId | ROW_OUTSIDE | ROW_UNRESOLVED; -1 = resolve at stop()
  node: DomLike;
}

export interface RowOut {
  id: number;
  /** Container child index at window end; -1 when removed / never attached. */
  index: number;
  label: string;
  /** Deduped class labels seen (creation label first), max 6. */
  labelsSeen: string[];
  removed: boolean;
  ops: number[];
}

export interface WindowRowOps {
  row: number; // rowId | ROW_OUTSIDE (unresolved never lands per-row)
  label: string;
  ops: number[];
}

export interface WindowOut {
  label: string;
  ms: number;
  ops: number[];
  rows: WindowRowOps[]; // rows (and the container pseudo-row) with ops in it
}

export interface Report {
  totals: number[];
  containerOps: number[];
  unresolvedOps: number[];
  /** What the never-anchored scaffolding was: node kind -> op count. */
  unresolvedNodes: Record<string, number>;
  /** Attached rows in container order, then removed/never-attached ones. */
  rows: RowOut[];
  windows: WindowOut[];
}

/** Keyed-op view for JSON output. */
export function opsObject(ops: number[]): Record<BenchOp, number> {
  const out = {} as Record<BenchOp, number>;
  BENCH_OPS.forEach((name, i) => {
    out[name] = ops[i] ?? 0;
  });
  return out;
}

function nodeLabel(node: DomLike): string {
  if (node.nodeType === 3) return "#text";
  if (node.nodeType === 8) return "#comment";
  if (node.nodeType === 11) return "#fragment";
  return `el:${(node.tagName ?? "?").toLowerCase()}`;
}

function rowLabel(node: DomLike): string {
  const cls = node.getAttribute?.("class") ?? "";
  return cls !== "" ? cls : (node.tagName ?? "?").toLowerCase();
}

// ── prototype patching (one instrument at a time) ──────────────────────────

type DNodeProtoShape = {
  insertBefore: (this: DomLike, node: DomLike, ref: DomLike | null) => void;
  appendChild: (this: DomLike, node: DomLike) => DomLike;
  removeChild: (this: DomLike, node: DomLike) => void;
};
type DElementProtoShape = {
  setAttribute: (this: DomLike, name: string, value: string) => void;
};
type DDocProtoShape = {
  createElement: (this: DDocument, tag: string) => DomLike;
  createElementNS: (this: DDocument, ns: string, tag: string) => DomLike;
  createTextNode: (this: DDocument, data: string) => DomLike;
};

const nodeProto = Object.getPrototypeOf(DElement.prototype) as DNodeProtoShape;
const elProto = DElement.prototype as unknown as DElementProtoShape;
const docProto = DDocument.prototype as unknown as DDocProtoShape;

let current: BenchInstrument | null = null;
let undo: (() => void) | null = null;

export class BenchInstrument {
  private readonly container: DomLike;
  private readonly evs: Event[] = [];
  private readonly rowIds = new Map<DomLike, number>();
  private readonly rowNodes: DomLike[] = [];
  private readonly rowLabels: string[] = [];
  /** Rows that were EVER a child of the container: a build whose row landed
   *  and was later removed still attributes to it (resolution via wasRow). */
  private readonly wasRow = new WeakSet<DomLike>();
  /** Fragment -> the row that first consumed it: append-into-fragment build
   *  ops follow the fragment into that row. */
  private readonly fragRow = new WeakMap<DomLike, DomLike>();
  /** Creation-time class per row node (labelsSeen[0]; before later churn). */
  private readonly addLabels = new Map<DomLike, string>();
  private readonly winDefs: { label: string; t0: number; t1: number }[] = [];
  private openWin = -1;
  private active = false;
  private reported = false;

  constructor(container: HTMLElement) {
    // Same-module sanity: the patched classes must be the ones the GLOBAL
    // document instantiates (the dom-helper preload's module instance).
    if (!(document instanceof DDocument)) {
      throw new Error("bench-instrument: global document is not the dom-helper DDocument");
    }
    this.container = container as unknown as DomLike;
  }

  /** Install prototype patches. Throws when the bench is already patched, or
   *  when a hook point is missing -- and publishes nothing in either case, so a
   *  failed start cannot leave a live `current` behind. */
  start(): void {
    if (undo !== null) throw new Error("bench-instrument: already patched (overlapping scenarios?)");
    const restore = installPatches();
    current = this;
    this.active = true;
    undo = restore;
  }

  /** Restore the prototypes. Resolution + counting happen in report(). */
  stop(): void {
    if (undo === null) throw new Error("bench-instrument: not patched");
    if (this.openWin >= 0) this.endWindow();
    this.active = false;
    const restore = undo;
    undo = null;
    current = null;
    restore();
  }

  beginWindow(label: string): void {
    if (this.openWin >= 0) {
      throw new Error(`bench-instrument: "${label}" opened inside "${this.winDefs[this.openWin]?.label}"`);
    }
    this.openWin = this.winDefs.length;
    this.winDefs.push({ label, t0: performance.now(), t1: performance.now() });
  }

  endWindow(): void {
    if (this.openWin < 0) throw new Error("bench-instrument: endWindow without beginWindow");
    this.winDefs[this.openWin]!.t1 = performance.now();
    this.openWin = -1;
  }

  /** Called by every wrapper BEFORE the original mutation. Returns the
   *  record-time row id (>=0), ROW_OUTSIDE, or -1 when the chain is detached
   *  (resolved later by report()). */
  rec(op: number, node: DomLike): number {
    if (!this.active) return ROW_UNRESOLVED;
    const { row } = this.locate(node);
    this.evs.push({ op, win: this.openWin, row, node });
    return row;
  }

  /** The scenario container (used by the appendChild wrapper for wasRow). */
  containerRef(): DomLike {
    return this.container;
  }

  /** Post-insert bookkeeping: wasRow marking (row lifecycle) and fragment
   *  consumption (a fragment's build ops follow its first consumer). */
  noteInsert(target: DomLike, node: DomLike, prevParent: DomLike | null, row: number): void {
    if (target === this.container && node.nodeType !== 11) {
      this.wasRow.add(node);
      if (!this.addLabels.has(node)) this.addLabels.set(node, rowLabel(node));
    }
    if (prevParent !== null && prevParent.nodeType === 11 && row >= 0 && !this.fragRow.has(prevParent)) {
      this.fragRow.set(prevParent, this.rowNodes[row]!);
    }
  }

  /** Row id of a node if it has a bucket (scenario leak probes); null when
   *  the node never received a single attributed mutation. */
  rowIdOf(node: Element): number | null {
    return this.rowIds.get(node as unknown as DomLike) ?? null;
  }

  report(): Report {
    if (this.reported) throw new Error("bench-instrument: report() is one-shot (fresh instrument per run)");
    this.reported = true;

    // Second-pass resolution for record-time-detached events: follow the
    // node's FINAL chain; removed rows via wasRow; fragments via fragRow.
    for (const ev of this.evs) {
      if (ev.row !== -1) continue;
      const now = this.locate(ev.node);
      if (now.row !== -1) {
        ev.row = now.row;
        continue;
      }
      if (this.wasRow.has(ev.node)) {
        ev.row = this.rowId(ev.node);
        continue;
      }
      if (this.wasRow.has(now.top)) {
        ev.row = this.rowId(now.top);
        continue;
      }
      if (ev.node.nodeType === 11 && this.fragRow.has(ev.node)) {
        ev.row = this.rowId(this.fragRow.get(ev.node)!);
        continue;
      }
      ev.row = ROW_UNRESOLVED;
    }

    const zero = (): number[] => new Array<number>(NUM_OPS).fill(0);
    const totals = zero();
    const containerOps = zero();
    const unresolvedOps = zero();
    const unresolvedNodes: Record<string, number> = {};
    const rowOps = new Map<number, number[]>();
    const winOps = this.winDefs.map(zero);
    const winRowOps = this.winDefs.map(() => new Map<number, number[]>());

    for (const ev of this.evs) {
      totals[ev.op] = (totals[ev.op] ?? 0) + 1;
      if (ev.row === ROW_OUTSIDE) {
        containerOps[ev.op] = (containerOps[ev.op] ?? 0) + 1;
      } else if (ev.row === ROW_UNRESOLVED) {
        unresolvedOps[ev.op] = (unresolvedOps[ev.op] ?? 0) + 1;
        const key = nodeLabel(ev.node);
        unresolvedNodes[key] = (unresolvedNodes[key] ?? 0) + 1;
      } else {
        let arr = rowOps.get(ev.row);
        if (!arr) rowOps.set(ev.row, (arr = zero()));
        arr[ev.op] = (arr[ev.op] ?? 0) + 1;
      }
      if (ev.win >= 0) {
        const wop = winOps[ev.win]!;
        wop[ev.op] = (wop[ev.op] ?? 0) + 1;
        if (ev.row !== ROW_UNRESOLVED) {
          let w = winRowOps[ev.win]!.get(ev.row);
          if (!w) winRowOps[ev.win]!.set(ev.row, (w = zero()));
          w[ev.op] = (w[ev.op] ?? 0) + 1;
        }
      }
    }

    const indexOf = (id: number) => this.container.childNodes.indexOf(this.rowNodes[id]!);
    const order = this.rowList().sort((a, b) => {
      const ia = indexOf(a);
      const ib = indexOf(b);
      if (ia < 0 && ib >= 0) return 1;
      if (ib < 0 && ia >= 0) return -1;
      return ia !== ib ? ia - ib : a - b;
    });
    const rows: RowOut[] = order.map((id) => {
      const node = this.rowNodes[id]!;
      const index = indexOf(id);
      // labelsSeen: container-insert label (creation posture) first, then
      // the bucket label (first attributed mutation), then the label at
      // window end. Committed tool-block hosts are unclassed divs --
      // ToolBlockController mounts .tool-call-block as a CHILD -- so those
      // rows correctly report as "div" (preview-bubble hosts set the class
      // on the host itself).
      const labelsSeen = [...new Set([this.addLabels.get(node), this.rowLabels[id], rowLabel(node)])]
        .filter((l): l is string => l !== undefined)
        .slice(0, 6);
      return { id, index, label: this.rowLabels[id]!, labelsSeen, removed: index < 0, ops: rowOps.get(id) ?? zero() };
    });

    const windows: WindowOut[] = this.winDefs.map((w, i) => {
      const rowsOut: WindowRowOps[] = [];
      for (const [rowId, ops] of winRowOps[i]!) {
        const label = rowId === ROW_OUTSIDE ? "(container)" : this.rowLabels[rowId] ?? `row#${rowId}`;
        rowsOut.push({ row: rowId, label, ops });
      }
      return { label: w.label, ms: Math.round((w.t1 - w.t0) * 1000) / 1000, ops: winOps[i]!, rows: rowsOut };
    });

    return { totals, containerOps, unresolvedOps, unresolvedNodes, rows, windows };
  }

  // ── internals ───────────────────────────────────────────────────────────

  private rowList(): number[] {
    return this.rowNodes.map((_, i) => i);
  }

  private locate(node: DomLike): { row: number; top: DomLike } {
    let prev: DomLike | null = null;
    let n: DomLike | null = node;
    let top: DomLike = node;
    for (let steps = 0; steps < WALK_LIMIT && n !== null; steps++) {
      if (n === this.container) {
        return prev === null ? { row: ROW_OUTSIDE, top } : { row: this.rowId(prev), top };
      }
      prev = n;
      top = n;
      n = n.parentNode;
    }
    return { row: -1, top };
  }

  private rowId(rowNode: DomLike): number {
    const hit = this.rowIds.get(rowNode);
    if (hit !== undefined) return hit;
    const id = this.rowNodes.length;
    this.rowIds.set(rowNode, id);
    this.rowNodes.push(rowNode);
    this.rowLabels.push(rowLabel(rowNode));
    return id;
  }
}

// ── the patches ─────────────────────────────────────────────────────────────
// Every wrapper tallies through `current`, then calls the untouched
// original; append delegation and fragment expansion are in the header.

function installPatches(): () => void {
  const inst = (): BenchInstrument => current as BenchInstrument;

  const origInsertBefore = nodeProto.insertBefore;
  const origAppendChild = nodeProto.appendChild;
  const origRemoveChild = nodeProto.removeChild;
  const origSetAttribute = elProto.setAttribute;
  const origCreateElement = docProto.createElement;
  const origCreateElementNS = docProto.createElementNS;
  const origCreateTextNode = docProto.createTextNode;

  const textDesc = Object.getOwnPropertyDescriptor(nodeProto, "textContent");
  const innerDesc = Object.getOwnPropertyDescriptor(DElement.prototype, "innerHTML");
  const textTextDesc = Object.getOwnPropertyDescriptor(DText.prototype, "textContent");
  const dataDesc = Object.getOwnPropertyDescriptor(DText.prototype, "data");
  if (!textDesc?.set || !innerDesc?.set || !textTextDesc?.set) {
    throw new Error("bench-instrument: expected textContent/innerHTML accessors on the fake DOM");
  }
  // Loud, not silent: if DText's `data` accessor (index.ts) ever reverts to
  // a plain field, prototype patching cannot see writes and the dataWrite
  // ledger quietly reads zero -- the blind spot this op exists to close.
  if (!dataDesc?.set || !dataDesc.get) {
    throw new Error("bench-instrument: expected a `data` accessor on DText (dom-helper index.ts)");
  }
  const origTextSet = textDesc.set;
  const origInnerSet = innerDesc.set;
  const origTextTextSet = textTextDesc.set;
  const origDataSet = dataDesc.set;

  nodeProto.insertBefore = function (this: DomLike, node: DomLike, ref: DomLike | null): void {
    const prevParent = node.parentNode;
    const row = inst().rec(OP_INSERT, this);
    origInsertBefore.call(this, node, ref);
    inst().noteInsert(this, node, prevParent, row);
  };
  nodeProto.appendChild = function (this: DomLike, node: DomLike): DomLike {
    inst().rec(OP_APPEND, this);
    // wasRow for direct container appends (appendRow's hot path); the
    // fragment case is covered per child by the nested patched insertBefore.
    const i = inst();
    if (this === i.containerRef() && node.nodeType !== 11) i.noteInsert(this, node, null, -1);
    origInsertBefore.call(this, node, null);
    return node;
  };
  nodeProto.removeChild = function (this: DomLike, node: DomLike): void {
    inst().rec(OP_REMOVE, this);
    origRemoveChild.call(this, node);
  };
  elProto.setAttribute = function (this: DomLike, name: string, value: string): void {
    inst().rec(OP_ATTR, this);
    origSetAttribute.call(this, name, value);
  };
  docProto.createElement = function (this: DDocument, tag: string): DomLike {
    const el = origCreateElement.call(this, tag);
    inst().rec(OP_CREATE, el);
    return el;
  };
  docProto.createElementNS = function (this: DDocument, ns: string, tag: string): DomLike {
    const el = origCreateElementNS.call(this, ns, tag);
    inst().rec(OP_CREATE, el);
    return el;
  };
  // A text node's BIRTH is a dataWrite: the mount builds text children
  // through createTextNode, so without this text work reads as free. The
  // node is detached here and resolves at report() like every createElement.
  // The dom-helper constructor writes the backing field directly, so this
  // counts exactly one op per created node (no initializer double-charge).
  docProto.createTextNode = function (this: DDocument, data: string): DomLike {
    const node = origCreateTextNode.call(this, data);
    inst().rec(OP_DATA, node);
    return node;
  };
  Object.defineProperty(nodeProto, "textContent", {
    ...textDesc,
    set(this: unknown, value: string) {
      inst().rec(OP_TEXT, this as DomLike);
      origTextSet.call(this, value);
    },
  });
  Object.defineProperty(DElement.prototype, "innerHTML", {
    ...innerDesc,
    set(this: unknown, html: string) {
      inst().rec(OP_HTML, this as DomLike);
      origInnerSet.call(this, html);
    },
  });
  Object.defineProperty(DText.prototype, "textContent", {
    ...textTextDesc,
    set(this: unknown, value: string) {
      inst().rec(OP_TEXT, this as DomLike);
      origTextTextSet.call(this, value);
    },
  });
  // The mount's in-place text patch. Counted on the TEXT node; attribution
  // walks up from it like every other op.
  Object.defineProperty(DText.prototype, "data", {
    ...dataDesc,
    set(this: unknown, value: string) {
      inst().rec(OP_DATA, this as DomLike);
      origDataSet.call(this, value);
    },
  });

  return () => {
    nodeProto.insertBefore = origInsertBefore;
    nodeProto.appendChild = origAppendChild;
    nodeProto.removeChild = origRemoveChild;
    elProto.setAttribute = origSetAttribute;
    docProto.createElement = origCreateElement;
    docProto.createElementNS = origCreateElementNS;
    docProto.createTextNode = origCreateTextNode;
    Object.defineProperty(nodeProto, "textContent", textDesc);
    Object.defineProperty(DElement.prototype, "innerHTML", innerDesc);
    Object.defineProperty(DText.prototype, "textContent", textTextDesc);
    Object.defineProperty(DText.prototype, "data", dataDesc);
  };
}
