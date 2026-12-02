// The diff algorithm behind every declared `kind: "diff"` display part
// (ToolDisplaySpec / ToolDisplayWire): the common prefix/suffix trim, the
// two-gutter line numbering, the per-side cap, and the all-add rail an
// args-sourced write part needs.
//
// Lifted verbatim from the webui tool block (where it was UI-local) so the
// browser's gutters and the terminal's ANSI block can never disagree about
// what one edit changed. Zero dependencies, no I/O, no color: safe in the
// browser bundle and in the sink alike. Coloring and elision WORDING are sink
// policy (see src/utils/cli/diff-render.ts); this file only decides which
// lines exist, on which side, and at what number.

/**
 * The per-side render cap `computeDiffLines` applies when the caller says
 * nothing: 300, the posture the webui has always used (it can afford it, the
 * rest folds behind an expand affordance). A sink with a smaller budget passes
 * its own number -- the terminal caps at `CLI_MAX_DIFF_LINES` because its
 * scrollback is write-once -- but a caller that says nothing gets this, never
 * an unbounded render. (Not `DEFAULT_*`: that prefix is the config-resolution
 * namespace, and this is a render posture.)
 */
export const MAX_DIFF_LINES = 300;

export interface DiffLine {
  kind: "ctx" | "add" | "del" | "info";
  text: string;
  /** 1-based line number in the OLD file; absent on add/info rows (the side
   *  that line does not exist on renders an empty gutter cell). */
  oldNo?: number;
  /** 1-based line number in the NEW file; absent on del/info rows. */
  newNo?: number;
  /** kind "info" only: how many changed lines this placeholder stands for.
   * Sinks that fold the per-side placeholders into one elision line (the
   * terminal prints a single `… N more changed lines`) read the count
   * instead of parsing the placeholder's text. */
  elided?: number;
}

/**
 * Diff lines for an old/new string pair: common prefix/suffix trimmed, the
 * changed middles rendered as del-then-add with one context line on each
 * side. Far kinder than a positional line-pairing diff for insertions.
 *
 * Numbering (the GitHub body's two gutters), with `start` the trimmed prefix
 * length and `base = (fileStartLine ?? 1) - 1`: removed oldLines[start..endOld-1]
 * number base+start+1+i in the old file, added newLines[start..endNew-1] number
 * base+start+1+i in the new one, the leading context row is line base+start on
 * both sides, the trailing one base+endOld+1 / base+endNew+1. A pure insertion
 * therefore shows only new numbers and a pure deletion only old ones -- the two
 * sides never share a row. The cap placeholders are `info` rows: they say
 * something about the diff, not about a line, so they carry no numbers.
 *
 * `fileStartLine` is the file line of the rendered snippet's FIRST line
 * (edit's `start_line` meta: where oldString matched, context included): it
 * shifts the base, so the gutters read the file, not the snippet. Both sides
 * share the base because everything above the snippet is unchanged:
 * oldString and newString start at the same line in their respective files.
 * Absent (no result fact) -> base 0, the snippet's own 1..N -- the honest
 * fallback, and what a multi-match replace_all renders against (its gutters
 * describe the first match).
 *
 * `maxLines` caps EACH side (del rows and add rows separately) and drops an
 * `info` placeholder per side beyond it; absent means MAX_DIFF_LINES.
 * The number itself is the sink's posture, not this file's policy.
 */
export function computeDiffLines(
  oldText: string,
  newText: string,
  maxLines: number = MAX_DIFF_LINES,
  fileStartLine?: number,
): DiffLine[] {
  const base = (fileStartLine !== undefined && Number.isInteger(fileStartLine) && fileStartLine > 0
    ? fileStartLine
    : 1) - 1;
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start++;
  }
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const removed = oldLines.slice(start, endOld);
  const added = newLines.slice(start, endNew);

  const lines: DiffLine[] = [];
  if (start > 0) lines.push({ kind: "ctx", text: oldLines[start - 1]!, oldNo: base + start, newNo: base + start });
  removed.forEach((text, i) => {
    if (i === maxLines) lines.push({ kind: "info", text: `… ${removed.length - maxLines} more removed`, elided: removed.length - maxLines });
    else if (i < maxLines) lines.push({ kind: "del", text, oldNo: base + start + 1 + i });
  });
  added.forEach((text, i) => {
    if (i === maxLines) lines.push({ kind: "info", text: `… ${added.length - maxLines} more added`, elided: added.length - maxLines });
    else if (i < maxLines) lines.push({ kind: "add", text, newNo: base + start + 1 + i });
  });
  if (endOld < oldLines.length) {
    lines.push({ kind: "ctx", text: oldLines[endOld]!, oldNo: base + endOld + 1, newNo: base + endNew + 1 });
  }
  return lines;
}

/**
 * Every line of a written body as an add row: append/overwrite have no old
 * side to pair against, so their part is all-green and no diff is computed.
 * Line accounting is the house diff idiom: split on `\n` only (a `\r` rides
 * inside the line; a trailing `\n` yields a final empty add row, the same way
 * the file posture counts it).
 *
 * `addStart` is what line of the new file the rail begins at: only a positive
 * integer is a number (overwrite replaces the whole file, so `1` is the
 * truth); anything else -- absent, 0, negative, fractional -- leaves the
 * numbering off. A fake 1..N for an unknown offset is the one lie the gutters
 * exist to prevent (append declares nothing: it lands after content of
 * unknown length). `maxLines` caps the rendered rows like computeDiffLines
 * and reports what it dropped as `elided`.
 */
export function addOnlyDiffLines(
  body: string,
  addStart?: number,
  maxLines: number = Number.POSITIVE_INFINITY,
): { lines: DiffLine[]; elided: number } {
  const start = typeof addStart === "number" && Number.isInteger(addStart) && addStart > 0
    ? addStart
    : undefined;
  const all = body.split("\n");
  const keep = Number.isFinite(maxLines) ? Math.max(0, Math.floor(maxLines)) : all.length;
  const lines: DiffLine[] = all.slice(0, keep).map((text, i) => ({
    kind: "add",
    text,
    ...(start === undefined ? {} : { newNo: start + i }),
  }));
  return { lines, elided: all.length - lines.length };
}

/** The diff's stat: add/del row counts of the resolved lines (info
 *  placeholders are not counted -- they are not lines). */
export function diffStat(lines: DiffLine[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.kind === "add") add++;
    else if (l.kind === "del") del++;
  }
  return { add, del };
}

/**
 * What a gutter mark says about ONE line of the new side: `added` (the line is
 * new), `modified` (its content changed against the base), or `deleted-before`
 * (a zero-width anchor for base lines deleted between this line and the one
 * above; index 0 is the top of the file -- the unified-diff `+B,0` /
 * deleted_hunk_anchor contract, which is what gives a deletion a stable home
 * while the buffer keeps editing around it).
 */
export type GutterMark = "added" | "modified" | "deleted-before";

/**
 * Budget for the middle diff, counted in frontier visits (diagonal positions the
 * search scans): ~128k edit-script steps. Over it the middle
 * degrades to a coarse `modified` run: a truthful coarse mark beats a wrong
 * precise one and beats freezing a keystroke. The backtrack trace is bounded to
 * the same order (one diagonal window per edit step, every step costs a visit).
 */
const MAX_EDIT_UNITS = 1 << 17;

/**
 * Per-new-line gutter marks for an old/new text pair: the whole-file multi-hunk
 * shape a gutter needs (`computeDiffLines` renders ONE prefix/suffix-trimmed
 * hunk with a display cap -- the wrong shape here, and it stays byte-stable for
 * the tool-diff and terminal consumers). The result is `(GutterMark | null)[]`:
 * `null` marks the unchanged rows, which a plain mark array could not spell
 * (documented on this additive `./utils/*` export).
 *
 * Length is `newText.split("\n").length`, the HOUSE row count, which carries a
 * phantom final empty row when the text ends with a newline. The diff itself runs
 * on git's line identity: a line INCLUDES its terminator, so `"b"` and `"b\n"`
 * are different lines. Consequences worth stating: a trailing-newline-only edit
 * marks the LAST REAL line `modified` (never `added` on the phantom row, which is
 * what a naive line-split diff does), and a deletion at end of file anchors on the
 * phantom row where there is one, clamped onto the last row where there is not.
 * Parity with real `git diff HEAD --no-ext-diff --no-textconv -U0` hunk headers is
 * pinned in tests -- with the HEAD rev, since a no-rev diff is worktree-vs-index.
 */
export function diffLineStatuses(oldText: string, newText: string): (GutterMark | null)[] {
  const newRows = newText.split("\n");
  const marks: (GutterMark | null)[] = new Array(newRows.length).fill(null);
  const oldRows = oldText.split("\n");
  const oldU = unitCount(oldText, oldRows);
  const newU = unitCount(newText, newRows);
  const oldNL = endsWithNewline(oldText);
  const newNL = endsWithNewline(newText);
  // Only a final unit may lack its terminator, so the newline flags above say it all.
  const closedOld = (i: number): boolean => i < oldU - 1 || oldNL;
  const closedNew = (j: number): boolean => j < newU - 1 || newNL;
  const unitEqual = (i: number, j: number): boolean =>
    oldRows[i] === newRows[j] && closedOld(i) === closedNew(j);

  let start = 0;
  while (start < oldU && start < newU && unitEqual(start, start)) start++;
  let endOld = oldU;
  let endNew = newU;
  while (endOld > start && endNew > start && unitEqual(endOld - 1, endNew - 1)) {
    endOld--;
    endNew--;
  }
  const nOld = endOld - start;
  const nNew = endNew - start;
  if (nOld === 0) return nNew > 0 ? fill(marks, start, nNew, "added") : marks;
  if (nNew === 0) return anchor(marks, start);

  const ids = new Map<string, number>();
  const intern = (rows: string[], closed: (i: number) => boolean, from: number, to: number): Int32Array => {
    const out = new Int32Array(to - from);
    for (let i = from; i < to; i++) {
      let id = ids.get(rows[i]!);
      if (id === undefined) {
        id = ids.size;
        ids.set(rows[i]!, id);
      }
      out[i - from] = id * 2 + (closed(i) ? 1 : 0);
    }
    return out;
  };
  const ops = myersOps(intern(oldRows, closedOld, start, endOld), intern(newRows, closedNew, start, endNew));
  if (ops === null) return fill(marks, start, nNew, "modified"); // over budget: coarse, honest

  // Walk the script, grouping each run of changes (one hunk): a run with BOTH
  // sides changed marks every new line in it `modified` (git's `-U0` hunk does the
  // same -- `+B,0` only happens for a pure delete), adds-only marks `added`, and a
  // pure delete leaves one zero-width anchor at the run's new-side index.
  let ni = start;
  let run: { at: number; dels: number; inss: number } | null = null;
  for (const op of ops) {
    if (op === 0) {
      run = flushRun(marks, run);
      ni++;
      continue;
    }
    run ??= { at: ni, dels: 0, inss: 0 };
    if (op === 1) run.dels++;
    else {
      run.inss++;
      ni++;
    }
  }
  flushRun(marks, run);
  return marks;
}

const unitCount = (text: string, rows: string[]): number =>
  text === "" ? 0 : rows.length - (endsWithNewline(text) ? 1 : 0);

const endsWithNewline = (text: string): boolean => text.charCodeAt(text.length - 1) === 10;

function flushRun(
  marks: (GutterMark | null)[],
  run: { at: number; dels: number; inss: number } | null,
): null {
  if (run === null) return null;
  if (run.inss > 0) fill(marks, run.at, run.inss, run.dels > 0 ? "modified" : "added");
  else anchor(marks, run.at);
  return null;
}

function fill(marks: (GutterMark | null)[], at: number, count: number, mark: GutterMark): (GutterMark | null)[] {
  for (let i = at; i < at + count && i < marks.length; i++) marks[i] = mark;
  return marks;
}

function anchor(marks: (GutterMark | null)[], at: number): (GutterMark | null)[] {
  marks[Math.min(at, marks.length - 1)] = "deleted-before";
  return marks;
}

/**
 * Myers edit script over interned line keys (`0` equal, `1` delete, `2` insert,
 * forward order), or `null` when the frontier budget runs out. Snapshots keep
 * only the diagonals the next step can read, so the trace costs the same order
 * as the visits it is bounded by.
 */
function myersOps(a: Int32Array, b: Int32Array): Uint8Array | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  // -1 is unreachable; |k| <= max + 1 (the reads below reach off +/- (d+1)),
  // so the buffer spans every index the search can touch, in bounds by shape.
  const v = new Int32Array(2 * max + 3).fill(-1);
  v[off + 1] = 0;
  const read = (k: number): number => v[off + k] ?? -1;
  const trace: Int32Array[] = [];
  let visits = 0;
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // frontier of step d-1
    for (let k = -d; k <= d; k += 2) {
      // Boundaries force the move; inside them both neighbors were set last
      // round (parity), so the comparison sees only reachable diagonals.
      const down = k === -d || (k !== d && read(k - 1) < read(k + 1));
      const from = down ? read(k + 1) : read(k - 1) + 1;
      let x = from;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      visits += 1 + (x - from);
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
    if (visits > MAX_EDIT_UNITS) return null;
  }
  if (found < 0) return null;
  const ops = new Uint8Array(n + m);
  let pos = ops.length;
  let x = n;
  let y = m;
  for (let d = found; d >= 1; d--) {
    const prev = trace[d]!; // trace.length is found + 1 once found >= 0
    const r = d + 1;
    const k = x - y;
    const down = k === -d || (k !== d && frontAt(prev, r, k - 1) < frontAt(prev, r, k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = frontAt(prev, r, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops[--pos] = 0;
      x--;
      y--;
    }
    ops[--pos] = down ? 2 : 1; // down advanced the new side (insert); right deleted
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops[--pos] = 0;
    x--;
    y--;
  }
  return ops.subarray(pos);
}

/** Diagonal `k` of a snapshot whose stored range is `[-r, r]`; `-1` = unreachable. */
const frontAt = (s: Int32Array, r: number, k: number): number => (k < -r || k > r ? -1 : s[k + r] ?? -1);
