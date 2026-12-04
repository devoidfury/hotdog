// Unit tests for the bench counting layer itself (the message-list.bench.test.ts
// scenarios are BENCH=1 gated; these always run, because the op ledger is only
// worth trusting if a change to it fails something).
//
// Ops legend, as bench-instrument.ts defines it -- one op per call of a public
// fake-DOM mutator:
//   0 createElement (createElement + createElementNS)   4 setAttribute
//   1 appendChild                                       5 textContent (write)
//   2 insertBefore                                      6 innerHTML (set)
//   3 remove (removeChild)                              7 dataWrite
// dataWrite was APPENDED after baseline.json was cut (it counts a text node's
// `data` write and one per document.createTextNode -- the two text paths the jsx
// mount uses, client.ts:197/:336, which the first seven counters could not see).
// Artifacts cut before it hold 7 keys, so anything comparing artifacts must
// match ops BY NAME and treat an absent key as "no data", never 0.
//
// WHY the assertions are ROW-SCOPED, not totals: the instrument patches
// prototypes, so it sees every mutation in the process. A leaked timer from
// another file in the same worker (the copy-button flash, the webfont settle)
// lands in totals/unresolved. Ops attributed to a row that only THIS test holds
// cannot be polluted, so every expectation below reads a row's counter set.

import { describe, expect, it } from "bun:test";
import { DDocument, DText } from "./index.ts";
import { BENCH_OPS, BenchInstrument, NUM_OPS, opsObject, type BenchOp } from "./bench-instrument.ts";

/** Fresh container + instrument; `drive` builds into one row. Returns that row's
 *  op counts (including the row's own createElement) and the report. */
function rowLedger(
  drive: (row: HTMLElement) => void,
  label = "pin-row",
): { ops: number[]; rep: ReturnType<BenchInstrument["report"]> } {
  const container = document.createElement("div");
  const inst = new BenchInstrument(container);
  inst.start();
  try {
    inst.beginWindow("w");
    const row = document.createElement("div");
    row.setAttribute("class", label);
    container.appendChild(row);
    drive(row);
    inst.endWindow();
  } finally {
    inst.stop();
  }
  const rep = inst.report();
  const found = rep.rows.find((r) => r.label === label);
  if (!found) throw new Error(`bench-instrument.test: row "${label}" never appeared`);
  return { ops: found.ops, rep };
}

/** Named ledger view MINUS createElement -- see the note in the second test:
 *  another file can shadow document.createElement in a shared serial process,
 *  which would make an exact create count a cross-file artifact, not a fact. */
function ledger(ops: number[]): Omit<Record<BenchOp, number>, "createElement"> {
  const { createElement: _dropped, ...rest } = opsObject(ops);
  return rest;
}

describe("bench-instrument op ledger", () => {
  it("ops 0-6 are unchanged and dataWrite is index 7", () => {
    expect(BENCH_OPS.slice(0, 7)).toEqual([
      "createElement",
      "appendChild",
      "insertBefore",
      "remove",
      "setAttribute",
      "textContent",
      "innerHTML",
    ]);
    expect(BENCH_OPS[7]).toBe("dataWrite");
    expect(NUM_OPS).toBe(8);
    expect(Object.keys(opsObject([1, 2, 3, 4, 5, 6, 7, 8]))).toEqual([...BENCH_OPS]);
  });

  it("dataWrite counts the mount's two text paths and nothing else", () => {
    const { ops } = rowLedger((row) => {
      const t = document.createTextNode("a"); // dataWrite: birth (client.ts:197)
      row.appendChild(t); // appendChild
      t.data = "b"; // dataWrite: in-place patch (client.ts:336)
      const host = document.createElement("p"); // createElement
      host.textContent = "hello"; // textContent + its internal appendChild
      row.appendChild(host); // appendChild
    });
    // [appendChild, insertBefore, remove, setAttribute, textContent, innerHTML,
    // dataWrite] -- createElement is left out ON PURPOSE: the editor gutter
    // micro-bench (editor-gutter.test.tsx:590) wraps document.createElement as an
    // own property on the global document, and in one shared serial process that
    // shadow can outlive its file and hide the instrument's prototype patch. The
    // ledger ops below are unaffected; `bun run test` isolates files in workers.
    expect(ledger(ops)).toEqual({
      appendChild: 3, // text, the setter's own text node, <p>
      insertBefore: 0,
      remove: 0,
      setAttribute: 1, // the row's own class
      textContent: 1,
      innerHTML: 0,
      dataWrite: 2, // birth + patch
    });
  });

  it("an element textContent write adds no dataWrite (data and textContent are one slot)", () => {
    const { ops } = rowLedger((row) => {
      const el = document.createElement("div"); // createElement
      row.appendChild(el); // appendChild
      el.textContent = "one"; // textContent + appendChild
      el.textContent = "two"; // textContent + removeChild + appendChild
    });
    expect(ops[5]).toBe(2); // textContent
    expect(ops[7]).toBe(0); // dataWrite: the setter's text node is internal cost
  });

  it("data writes attribute to the row the text lives in, detached builds included", () => {
    const { ops, rep } = rowLedger((row) => {
      // Built detached (a mount's build phase), then landed: the birth and the
      // patch resolve at report time by the node's final resting place.
      const t = document.createTextNode("a");
      t.data = "b";
      row.appendChild(t);
    });
    expect(ops[7]).toBe(2);
    expect(rep.containerOps[7]).toBe(0);
  });

  it("a plain-field `data` fails loudly instead of counting zero", () => {
    const orig = Object.getOwnPropertyDescriptor(DText.prototype, "data")!;
    // Simulate dom-helper regressing to `data: string` as a plain field: the
    // prototype hook could not see a write, and the honest answer is a throw.
    Object.defineProperty(DText.prototype, "data", { value: "", writable: true, configurable: true });
    try {
      const inst = new BenchInstrument(document.createElement("div"));
      expect(() => inst.start()).toThrow(/data` accessor/);
    } finally {
      Object.defineProperty(DText.prototype, "data", orig);
    }
    // The failed start published nothing, so the next instrument still counts.
    expect(rowLedger((row) => row.appendChild(document.createTextNode("x"))).ops[7]).toBe(1);
  });

  it("stop() removes the data hooks and leaves the fake DOM working", () => {
    // getOwnPropertyDescriptor returns a fresh object every call, so identity is
    // asserted on the accessor FUNCTIONS: the counting wrapper must be gone.
    const data = Object.getOwnPropertyDescriptor(DText.prototype, "data")!;
    const text = Object.getOwnPropertyDescriptor(DText.prototype, "textContent")!;
    const createText = DDocument.prototype.createTextNode;
    rowLedger(() => {});
    const dataAfter = Object.getOwnPropertyDescriptor(DText.prototype, "data")!;
    const textAfter = Object.getOwnPropertyDescriptor(DText.prototype, "textContent")!;
    expect(dataAfter.get).toBe(data.get);
    expect(dataAfter.set).toBe(data.set);
    expect(textAfter.set).toBe(text.set);
    expect(DDocument.prototype.createTextNode).toBe(createText);
    const t = document.createTextNode("x");
    t.data = "y";
    expect(t.data).toBe("y");
    // A later window records no data write at all: the row's class attribute is
    // the only op it holds (createElement excluded per the note above), so the
    // write above went uncounted and no stale hook survives.
    const after = rowLedger(() => {});
    expect(ledger(after.ops)).toEqual({
      appendChild: 0,
      insertBefore: 0,
      remove: 0,
      setAttribute: 1,
      textContent: 0,
      innerHTML: 0,
      dataWrite: 0,
    });
  });
});
