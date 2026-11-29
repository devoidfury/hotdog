/**
 * The comment-preserving JSONC editor for the in-use config file (INTERNAL:
 * the websocket settings editor's byte surgery, free of fs/schema/wire so it
 * tests directly). The walk is mask-aware (maskJsoncComments keeps offsets
 * 1:1) with one JSONC grace (a trailing comma before a closer); paths match
 * through spellPath. Fail closed everywhere: anything the locator cannot
 * follow returns null or a refusal naming the conflict -- never a partial
 * answer, never invented bytes. Comments survive byte-identical except the
 * one pinned exception (the cut doctrine in providerRemoveCuts).
 */

import { maskJsoncComments, stripJsonc } from "@utils/jsonc.ts";
import { formatKeyPath, spellPath, type KeySeg } from "./key-path.ts";

// ── The JSONC locator ───────────────────────────────────────────────────────

export interface EditObjectNode {
  open: number;
  close: number;
  /** First member's key-token start (-1 while no member parsed). */
  firstKeyStart: number;
  /** End of the last member's value token -- the safe insertion point: an
   *  existing trailing comma rises to the separator (stays exactly one). */
  lastValueEnd: number;
  memberCount: number;
}

export interface EditMember {
  /** Full path: object keys plus the `[i]` index of every ARRAY the member
   *  sits in (providers[0].url -- the same address space the rows show). */
  segs: KeySeg[];
  valueStart: number;
  valueEnd: number;
  /** The value's object node when the value is an object (null otherwise). */
  object: EditObjectNode | null;
}

/** Geometry of a walked ARRAY (recorded apart from members: an array value
 *  keeps `object: null` so the absent-key walk refuses to "insert into" an
 *  array it cannot re-shape). Consumers: the list ops (append before the
 *  closing bracket, remove one element range). The shared fields carry the
 *  same meaning over ELEMENTS. */
export interface EditArrayNode {
  segs: KeySeg[];
  open: number;
  close: number;
  firstKeyStart: number;
  lastValueEnd: number;
  memberCount: number;
}

/**
 * Walk the (comment-masked) text: every object member with its key segments
 * and value range, plus the geometry of every object/array. Strict JSON
 * grammar with one JSONC grace (trailing comma before a closer) -- rescue
 * calls such files fixable, their users deserve an editor that keeps their
 * style. The mask keeps a BOM as-is, so such a file fails the walk (fail
 * closed; `hotdog rescue fix` removes it). Never a partial answer.
 */
export function locateJsonStructure(text: string): { members: EditMember[]; root: EditObjectNode; arrays: Map<string, EditArrayNode> } | null {
  const t = maskJsoncComments(text);
  const n = t.length;
  const members: EditMember[] = [];
  const arrays = new Map<string, EditArrayNode>();
  let i = 0;
  const ws = () => {
    while (i < n && (t[i] === " " || t[i] === "\t" || t[i] === "\n" || t[i] === "\r")) i++;
  };

  const parseString = (): { value: string; start: number; end: number } | null => {
    if (t[i] !== '"') return null;
    const start = i;
    i++;
    while (i < n) {
      const c = t[i]!;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === '"') {
        i++;
        try {
          const value = JSON.parse(text.slice(start, i)) as unknown;
          return typeof value === "string" ? { value, start, end: i } : null;
        } catch {
          return null;
        }
      }
      i++;
    }
    return null;
  };

  const parseLiteral = (): boolean => {
    const num = /^(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(t.slice(i));
    if (num && num[0].length > 0) {
      i += num[0].length;
      return true;
    }
    for (const lit of ["true", "false", "null"]) {
      if (t.startsWith(lit, i)) {
        i += lit.length;
        return true;
      }
    }
    return false;
  };

  function parseValue(
    segs: KeySeg[],
    depth: number,
  ): { start: number; end: number; object: EditObjectNode | null } | null {
    ws();
    if (depth > 256) return null; // config files nest in the tens; deeper is a hostile guess
    const start = i;
    const c = t[i];
    if (c === "{") return parseObject(segs, depth + 1);
    if (c === "[") return parseArray(segs, depth + 1);
    if (c === '"') {
      const s = parseString();
      return s ? { start, end: s.end, object: null } : null;
    }
    return parseLiteral() ? { start, end: i, object: null } : null;
  }

  function parseArray(segs: KeySeg[], depth: number): { start: number; end: number; object: null } | null {
    const start = i;
    // Geometry for the list ops; same shape the object insert borrows from.
    // memberCount counts ELEMENTS.
    const node: EditArrayNode = { segs, open: start, close: -1, firstKeyStart: -1, lastValueEnd: -1, memberCount: 0 };
    const record = (end: number): { start: number; end: number; object: null } => {
      node.close = end - 1; // the "]" itself
      arrays.set(spellPath(segs), node);
      return { start, end, object: null };
    };
    i++; // [
    ws();
    if (t[i] === "]") {
      i++;
      return record(i);
    }
    let index = 0;
    for (;;) {
      // Elements ADDRESS by index: an element's members carry the `[i]`
      // segment (providers[0].url), exactly like the row keys.
      const v = parseValue([...segs, index], depth);
      if (!v) return null;
      if (node.firstKeyStart < 0) node.firstKeyStart = v.start;
      node.lastValueEnd = v.end;
      node.memberCount++;
      members.push({ segs: [...segs, index], valueStart: v.start, valueEnd: v.end, object: v.object });
      index++;
      ws();
      if (t[i] === ",") {
        i++;
        ws();
        if (t[i] === "]") {
          i++; // trailing comma (JSONC grace)
          return record(i);
        }
        continue;
      }
      if (t[i] === "]") {
        i++;
        return record(i);
      }
      return null;
    }
  }

  function parseObject(
    segs: KeySeg[],
    depth: number,
  ): { start: number; end: number; object: EditObjectNode } | null {
    const node: EditObjectNode = { open: i, close: -1, firstKeyStart: -1, lastValueEnd: -1, memberCount: 0 };
    const start = i;
    i++; // {
    ws();
    if (t[i] === "}") {
      node.close = i;
      i++;
      return { start, end: i, object: node };
    }
    for (;;) {
      ws();
      const key = parseString();
      if (!key) return null;
      if (node.firstKeyStart < 0) node.firstKeyStart = key.start;
      ws();
      if (t[i] !== ":") return null;
      i++;
      const memberSegs: KeySeg[] = [...segs, key.value];
      const v = parseValue(memberSegs, depth + 1);
      if (!v) return null;
      node.memberCount++;
      node.lastValueEnd = v.end;
      members.push({ segs: memberSegs, valueStart: v.start, valueEnd: v.end, object: v.object });
      ws();
      if (t[i] === ",") {
        i++;
        ws();
        if (t[i] === "}") {
          node.close = i;
          i++; // trailing comma (JSONC grace)
          return { start, end: i, object: node };
        }
        continue;
      }
      if (t[i] === "}") {
        node.close = i;
        i++;
        return { start, end: i, object: node };
      }
      return null;
    }
  }

  ws();
  if (t[i] !== "{") return null; // a config file is an object
  const root = parseObject([], 0);
  if (!root) return null;
  ws();
  if (i < n) return null; // trailing garbage after the root object
  return { members, root: root.object, arrays };
}

/** `"a": { "b": { "c": V } }` at column `indent` (multiline: one nesting
 *  per two spaces). An INDEX head (creation through an absent array) wraps
 *  the rest in `[ ... ]` inline -- synthetic shape, no user formatting to
 *  borrow. */
export function buildChainText(segs: KeySeg[], valueJson: string, indent: string, multiline: boolean): string {
  const head = segs[0]!;
  if (typeof head === "number") {
    if (segs.length === 1) return `[ ${valueJson} ]`;
    return `[ ${buildChainText(segs.slice(1), valueJson, indent, multiline)} ]`;
  }
  const headText = JSON.stringify(head);
  if (segs.length === 1) return `${headText}: ${valueJson}`;
  const childIndent = multiline ? indent + "  " : indent;
  const rest = buildChainText(segs.slice(1), valueJson, childIndent, multiline);
  return multiline ? `${headText}: {\n${childIndent}${rest}\n${indent}}` : `${headText}: { ${rest} }`;
}

export type ConfigTextEdit =
  | { ok: true; newText: string }
  | { ok: false; reason: "unparseable" | "duplicate" | "ancestor" | "empty"; conflict?: string };

/** Leading whitespace of the line containing `pos`. */
function indentAtOf(text: string, pos: number): string {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0]!;
}

/** `entry` as `node`'s LAST member, formatting borrowed from it (members
 *  sharing the node's line keep it inline; multiline hangs off the first
 *  member's indent). THE COMMENT-RUN RULE: a comment on the last member's
 *  value line belongs to THAT member -- inserting at lastValueEnd would
 *  strand it behind the new key ("200 // page size" describing readToolLimit
 *  landing on grepMaxResults). So advance past a comment run contiguous with
 *  the value (whitespace and at most one comma) and hang the separator comma
 *  on the value token instead. No comment in the gap: old geometry stands
 *  (an existing trailing comma still becomes the single comma behind the new
 *  member). Shared by value-set and list-append. */
function insertEntryIntoNode(text: string, node: EditObjectNode | EditArrayNode, entry: string): string {
  const multiline =
    node.firstKeyStart >= 0
      ? text.slice(node.firstKeyStart, node.close).includes("\n")
      : text.slice(node.open + 1, node.close).includes("\n");
  const childIndent =
    node.firstKeyStart >= 0 ? indentAtOf(text, node.firstKeyStart) : indentAtOf(text, node.open) + "  ";

  if (node.memberCount === 0) {
    // No comma to hang off: slot the member before the closer (interior
    // comment lines ride untouched, above the new key).
    return text.slice(0, node.close) + (multiline ? childIndent + entry : entry) + text.slice(node.close);
  }
  let p = node.lastValueEnd;
  let sawComma = false;
  let sawComment = false;
  run: while (p < node.close) {
    while (p < node.close && (text[p] === " " || text[p] === "\t")) p++;
    if (text[p] === "/" && (text[p + 1] === "/" || text[p + 1] === "*")) {
      sawComment = true;
      if (text[p + 1] === "/") {
        while (p < node.close && text[p] !== "\n") p++;
      } else {
        p += 2;
        while (p < node.close && !(text[p] === "*" && text[p + 1] === "/")) p++;
        p += 2;
      }
      continue run;
    }
    if (!sawComma && text[p] === ",") {
      sawComma = true;
      p++;
      continue run;
    }
    break;
  }
  if (!sawComment) {
    return text.slice(0, node.lastValueEnd) + "," + (multiline ? "\n" + childIndent : " ") + entry + text.slice(node.lastValueEnd);
  }
  // head: reuse the member's own trailing comma if it wrote one; else the
  // separator lands on the value token, before its comment.
  const head = sawComma ? "" : ",";
  const sep = multiline ? "\n" + childIndent : " ";
  return text.slice(0, node.lastValueEnd) + head + text.slice(node.lastValueEnd, p) + sep + entry + text.slice(p);
}

/** Full file text with ONE path's value set to `newValueText` (already
 *  validated JSON: scalar, accepted container text, or the secret's JSON
 *  string). Replace swaps the WHOLE value range -- interior comments of the
 *  replaced value go with it (the value was replaced); siblings and
 *  surrounding comments stay byte-identical. */
export function editConfigText(text: string, segs: KeySeg[], newValueText: string): ConfigTextEdit {
  if (text.trim() === "") return { ok: false, reason: "empty" };
  const located = locateJsonStructure(text);
  if (!located) return { ok: false, reason: "unparseable" };

  // Count members on the target's own PATH only (prefixes; siblings and
  // deeper paths cannot collide with this write). spellPath keeps indices
  // exact: providers[0] and providers[1] are distinct addresses.
  const prefixCounts: number[] = new Array(segs.length).fill(0);
  let target: EditMember | null = null;
  for (const m of located.members) {
    if (m.segs.length > segs.length) continue;
    if (spellPath(m.segs) !== spellPath(segs.slice(0, m.segs.length))) continue;
    prefixCounts[m.segs.length - 1] = (prefixCounts[m.segs.length - 1] ?? 0) + 1;
    if (m.segs.length === segs.length) target = m;
  }
  // A duplicate ANYWHERE on the path is ambiguous: which occurrence would the
  // loader (or this edit) mean? rescue names duplicates; we refuse them.
  for (let d = segs.length; d >= 1; d--) {
    if (prefixCounts[d - 1]! > 1) {
      return { ok: false, reason: "duplicate", conflict: formatKeyPath(segs.slice(0, d)) };
    }
  }

  if (target) {
    return { ok: true, newText: text.slice(0, target.valueStart) + newValueText + text.slice(target.valueEnd) };
  }

  // Absent key: the deepest EXISTING ancestor is the insert target.
  let node: EditObjectNode = located.root;
  let create: KeySeg[] = segs;
  for (let d = segs.length - 1; d >= 0; d--) {
    const ancestorSpelled = spellPath(segs.slice(0, d));
    const hit = located.members.find((m) => m.segs.length === d && spellPath(m.segs) === ancestorSpelled);
    if (!hit) continue;
    if (!hit.object) return { ok: false, reason: "ancestor", conflict: formatKeyPath(segs.slice(0, d)) };
    node = hit.object;
    create = segs.slice(d);
    break;
  }

  // Formatting borrowed from the target object (see insertEntryIntoNode).
  const multiline =
    node.firstKeyStart >= 0
      ? text.slice(node.firstKeyStart, node.close).includes("\n")
      : text.slice(node.open + 1, node.close).includes("\n");
  const childIndent = node.firstKeyStart >= 0 ? indentAtOf(text, node.firstKeyStart) : indentAtOf(text, node.open) + "  ";
  const chain = buildChainText(create, newValueText, childIndent, multiline);
  return { ok: true, newText: insertEntryIntoNode(text, node, chain) };
}

/** Post-write read-back: the file parses (raw or JSONC-repaired), the path
 *  resolves to EXACTLY one occurrence, and its value deep-equals what was
 *  written (canonical JSON: member order and key spelling as parsed).
 *  Anything else trips the rollback. */
export function verifyEdit(text: string, segs: KeySeg[], canonicalValue: unknown): boolean {
  let parses = false;
  try {
    JSON.parse(text);
    parses = true;
  } catch {
    try {
      JSON.parse(stripJsonc(text).text);
      parses = true;
    } catch {
      parses = false;
    }
  }
  if (!parses) return false;
  const located = locateJsonStructure(text);
  if (!located) return false;
  const want = spellPath(segs);
  let hit: EditMember | null = null;
  for (const m of located.members) {
    if (spellPath(m.segs) !== want) continue;
    if (hit) return false; // the write must not have created an ambiguity
    hit = m;
  }
  if (!hit) return false;
  const range = text.slice(hit.valueStart, hit.valueEnd);
  let got: unknown;
  try {
    got = JSON.parse(range);
  } catch {
    try {
      got = JSON.parse(stripJsonc(range).text); // the replaced value may carry JSONC-isms around the splice
    } catch {
      return false;
    }
  }
  try {
    return JSON.stringify(got) === JSON.stringify(canonicalValue);
  } catch {
    return false;
  }
}

export type ListByteEdit = { ok: true; newText: string } | { ok: false; reason: "no-array" | "out-of-range" };

/** First structural character at or after `from` (whitespace and comments
 *  transparent). Only ever run on the GAPS between array elements, which
 *  hold no string a stray "/" could impersonate. */
function firstStructuralChar(text: string, from: number): { at: number; ch: string } {
  let i = from;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    return { at: i, ch: c };
  }
  return { at: text.length, ch: "" };
}

/** Does a comment START within [from, to)? Same gap-only guarantee. */
function commentInside(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const c = text[i] as string;
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) return true;
  }
  return false;
}

/** End of the comment starting at `at`: line comments end AT their newline
 *  (the newline is not part of them); block comments past the terminator. */
function commentEndAt(text: string, at: number): number {
  if (text[at + 1] === "/") {
    const nl = text.indexOf("\n", at);
    return nl < 0 ? text.length : nl;
  }
  const end = text.indexOf("*/", at + 2);
  return end < 0 ? text.length : end + 2;
}

/** The byte ranges a remove of elems[pos] deletes (apply last start first).
 *  THE CUT DOCTRINE: a cut swallows ONLY whitespace, at most one separator
 *  comma (plus a bare JSONC trailing comma riding on it), and -- the one
 *  pinned exception -- a comment that STARTS on the removed element's closing
 *  line (spaces/tabs and at most its own comma in between): it describes the
 *  line that is vanishing. Every other comment is user data and survives: the
 *  run between the element and its SUCCESSOR belongs to the successor, the
 *  run after the PREDECESSOR to the predecessor. Never a dangling comma
 *  before the successor or before "]". Cut shapes:
 *  - glued same-line comment: erase the element's whole LINE (leading
 *    newline+indent only when comment-free); if the line swallowed no comma,
 *    or the element is last, the preceding separator comma dies too.
 *  - comment-free interior: non-last cuts [preceding comma, element end] (the
 *    element's own comma rises to separate survivors, trailing comment run
 *    untouched); last cuts [preceding comma, element end + a bare trailing
 *    comma]; first cuts [just past "[", own comma] so the successor keeps its
 *    newline+indent.
 *  - an interior comment PINS the cut to the element: delete the element (its
 *    own comma only when nothing comments between) plus the whitespace right
 *    after -- never a following comment run.
 *  null = accepted by the locator but this doctrine cannot cut it safely;
 *  the caller refuses the write. */
function providerRemoveCuts(
  text: string,
  arrNode: { open: number; close: number },
  elems: Array<{ valueStart: number; valueEnd: number }>,
  pos: number,
): Array<[number, number]> | null {
  const n = elems.length;
  const e = elems[pos]!;
  const prev = pos > 0 ? elems[pos - 1]! : null;
  const isLast = pos === n - 1;
  const killPrevComma = (cuts: Array<[number, number]>): Array<[number, number]> | null => {
    if (!prev) return null;
    const pc = firstStructuralChar(text, prev.valueEnd);
    if (pc.ch !== ",") return null;
    cuts.push([pc.at, pc.at + 1]);
    return cuts;
  };
  const cuts: Array<[number, number]> = [];

  // The same-line glued comment (the pinned exception) -- found through only
  // spaces/tabs and at most the element's own comma, never across a newline.
  let gp = e.valueEnd;
  while (" \t".includes(text[gp] as string)) gp++;
  let commaEaten = false;
  if (text[gp] === ",") {
    commaEaten = true;
    gp++;
    while (" \t".includes(text[gp] as string)) gp++;
  }
  if (text[gp] === "/" && (text[gp + 1] === "/" || text[gp + 1] === "*")) {
    let start = e.valueStart;
    while (start > arrNode.open + 1 && " \t".includes(text[start - 1] as string)) start--;
    if (text[start - 1] === "\n" && !commentInside(text, prev ? prev.valueEnd : arrNode.open + 1, e.valueStart)) start--;
    let end = commentEndAt(text, gp);
    for (;;) {
      let p = end;
      while (" \t\r".includes(text[p] as string)) p++;
      if (text[p] === ",") {
        if (commaEaten) break; // a second separator is the file's problem, not this cut's
        commaEaten = true;
        end = p + 1;
        continue;
      }
      if (text[p] === "\n") {
        let q = p + 1;
        while (" \t\r".includes(text[q] as string)) q++;
        if (text[q] === "," && !commaEaten) {
          commaEaten = true; // the comma sits on the line BELOW the comment: still this element's separator
          end = q + 1;
          continue;
        }
        break; // the line simply ends here -- a successor's newline belongs to the successor
      }
      break; // real content follows on this line: stop right after the comment
    }
    cuts.push([start, end]);
    if (isLast && n > 1) return killPrevComma(cuts); // no orphan trailing comma before "]"
    if (!commaEaten) {
      const nx = firstStructuralChar(text, end);
      if (nx.ch === ",") {
        cuts.push([nx.at, nx.at + 1]);
        return cuts;
      }
      return killPrevComma(cuts); // the element's comma eluded the line -- the preceding one dies instead
    }
    return cuts;
  }

  if (n === 1) {
    // Sole element: brackets AND everything commented between them survive;
    // only the element's bytes die (whitespace residue stays, still valid).
    return [[e.valueStart, e.valueEnd]];
  }

  if (pos === 0) {
    const oc = firstStructuralChar(text, e.valueEnd);
    if (oc.ch !== ",") return null;
    if (!commentInside(text, arrNode.open + 1, e.valueStart)) {
      cuts.push([arrNode.open + 1, oc.at + 1]); // the element's own line vanishes into "["
      return cuts;
    }
    let end = oc.at + 1; // interior comment pins the start; the element + its comma go
    while (" \t\r\n".includes(text[end] as string)) end++;
    cuts.push([e.valueStart, end]);
    return cuts;
  }

  const pc = firstStructuralChar(text, prev!.valueEnd);
  if (pc.ch !== ",") return null;
  const interiorClean = !commentInside(text, pc.at + 1, e.valueStart);
  if (!isLast) {
    if (interiorClean) {
      cuts.push([pc.at, e.valueEnd]); // the audit fixture: successor's comment run survives whole
      return cuts;
    }
    const oc = firstStructuralChar(text, e.valueEnd);
    if (oc.ch !== ",") return null;
    if (commentInside(text, e.valueEnd, oc.at)) {
      cuts.push([e.valueStart, e.valueEnd]); // even the element's own comma is comment-shielded
      let end = oc.at + 1;
      while (" \t\r\n".includes(text[end] as string)) end++;
      cuts.push([oc.at, end]);
      return cuts;
    }
    let end = oc.at + 1;
    while (" \t\r\n".includes(text[end] as string)) end++;
    cuts.push([e.valueStart, end]);
    return cuts;
  }

  if (interiorClean) {
    let end = e.valueEnd;
    let q = end;
    while (q < arrNode.close && " \t\n\r".includes(text[q] as string)) q++;
    if (text[q] === ",") end = q + 1; // a bare JSONC trailing comma dies with the last element
    cuts.push([pc.at, end]);
    return cuts;
  }
  cuts.push([e.valueStart, e.valueEnd]);
  const tc = firstStructuralChar(text, e.valueEnd);
  if (tc.ch === "," && tc.at < arrNode.close) cuts.push([tc.at, tc.at + 1]);
  return killPrevComma(cuts); // kills the separator so no dangling comma precedes the surviving comment run
}

/** Splice an ARRAY (provider cards and primitive lists share one byte
 *  discipline). append: `args.entry` (already-built JSON text) as the last
 *  element, formatting borrowed from the array. remove: delete
 *  `args.index` per the CUT DOCTRINE. Elements address by INDEX, so two
 *  equal values are two addresses and the right one dies. `located` =
 *  locateJsonStructure(text). */
export function editArrayText(
  text: string,
  located: NonNullable<ReturnType<typeof locateJsonStructure>>,
  op: "append" | "remove", // ConfigListOp (websocket protocol.ts) is exactly this union; core may not import the wire module
  path: KeySeg[],
  args: { entry?: string; index?: number },
): ListByteEdit {
  const arrNode = located.arrays.get(spellPath(path));
  if (!arrNode) return { ok: false, reason: "no-array" };
  if (op === "append") {
    return { ok: true, newText: insertEntryIntoNode(text, arrNode, args.entry as string) };
  }
  const idx = args.index as number;
  const elems = located.members
    .filter(
      (m) =>
        m.segs.length === path.length + 1 &&
        typeof m.segs[path.length] === "number" &&
        spellPath(m.segs.slice(0, path.length)) === spellPath(path),
    )
    .sort((a, b) => a.valueStart - b.valueStart);
  const pos = elems.findIndex((m) => m.segs[path.length] === idx);
  if (pos < 0) return { ok: false, reason: "out-of-range" };
  const cuts = providerRemoveCuts(text, arrNode, elems, pos);
  if (!cuts) return { ok: false, reason: "no-array" }; // the locator parsed it; the doctrine still refuses to cut it blind
  let out = text;
  for (const [s, end] of [...cuts].sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + out.slice(end);
  return { ok: true, newText: out };
}
