// sauce P2: the digest flow and result assembly (open item 4: "results flow
// back as ONE tool result in codemode's shape -- output blocks + host-minted
// call digest, host defanging script-forged digest markers").
//
// The digest is the audit trail the model sees; the session log and the run
// journal stay the truth. One line per mediated operation, host-recorded: a
// program printing a fake digest is bytes inside its own output block, and
// the host defangs its marker tokens at the section boundary, so script text
// can never pose as digest structure (codemode's doctrine, README "What comes
// back to the model").
//
// The digest is capped separately from the output budget (codemode's values):
// <= DIGEST_MAX_ROWS rows with an "and N more" tail, args capped per call and
// in total, errors at DIGEST_ERROR_MAX_CHARS.

import {
  DIGEST_ARGS_MAX_CHARS,
  DIGEST_ARGS_TOTAL_MAX_CHARS,
  DIGEST_ERROR_MAX_CHARS,
  DIGEST_MAX_ROWS,
} from "../options.ts";

/** One host-recorded operation row. Host-generated; the program's own text
 *  can never join this list. */
export interface DigestRow {
  op: string;
  /** The op's args, preview-bounded (JSON). Defanged at render. */
  args: string;
  status: "ok" | "error" | "denied";
  ms: number;
  error: string | null;
  /** A host-authored trailer: "-> exit 0", "fence: bwrap", ... */
  note: string | null;
}

/**
 * Marker hygiene: the host mints `Tool calls (host-recorded):`,
 * `==> text N/M <==` and `--- [output truncated...` -- so anywhere the host
 * re-emits CALLER-INFLUENCED text inside its own framing (digest rows, the
 * failure error line, the not-undone tail), those exact tokens are broken.
 * Idempotent: the broken forms contain none of the originals. Program text
 * inside the labeled output block stays raw bytes -- quarantine there is
 * structural (the block boundary is host-minted, the forgery is data).
 */
export function defangMarkers(text: string): string {
  return text
    .split("==>")
    .join("=->")
    .split("--- [")
    .join("-- -- [")
    .split("Tool calls (host-recorded):")
    .join("Tool calls (host-recorded) :");
}

/**
 * Line discipline for the host-recorded section: one physical line per row.
 * Tool errors re-echo caller-influenced content (failing output, gate
 * reasons), so CR/LF collapses to a space -- line forgery dies at the section
 * boundary -- before the marker defang and the 500-char cut.
 */
function digestSafe(err: string): string {
  // Fold FIRST: "Tool calls\n(host-recorded):" must not reassemble into the
  // exact header mid-collapse -- defang runs on the folded text.
  const s = defangMarkers(
    err.replace(/[\r\n]+/g, " ").replace(/[ \t]{2,}/g, " ").trim(),
  );
  return s.length > DIGEST_ERROR_MAX_CHARS ? `${s.slice(0, DIGEST_ERROR_MAX_CHARS)}...` : s;
}

function statusOf(row: DigestRow): string {
  switch (row.status) {
    case "ok":
      return `ok ${row.ms}ms`;
    case "denied":
      return `denied: ${digestSafe(row.error ?? "")}`;
    default:
      // "error", and a defensive home for anything unexpected.
      return `error: ${digestSafe(row.error ?? "")}`;
  }
}

/** The digest budgets: <= DIGEST_MAX_ROWS rows with an "and N more" tail,
 *  args capped per call and in total, errors at DIGEST_ERROR_MAX_CHARS. */
export function renderDigestRows(rows: readonly DigestRow[], dropped = 0): string[] {
  const out: string[] = [];
  let argsBudget = DIGEST_ARGS_TOTAL_MAX_CHARS;
  let tailDone = false;
  for (let i = 0; i < rows.length; i += 1) {
    if (out.length >= DIGEST_MAX_ROWS) {
      const more = rows.length - DIGEST_MAX_ROWS + dropped;
      if (more > 0) out.push(`(...and ${more} more)`);
      tailDone = true;
      break;
    }
    const row = rows[i]!;
    // Host-marker tokens arriving through ARGS are defanged too (the journal
    // keeps the exact args): a row's args are data, never digest structure.
    let args = defangMarkers(row.args);
    if (args.length > DIGEST_ARGS_MAX_CHARS) {
      args = `${args.slice(0, DIGEST_ARGS_MAX_CHARS)}...[+${args.length - DIGEST_ARGS_MAX_CHARS} chars]`;
    }
    if (args.length > argsBudget) {
      args = "<args elided>";
    } else {
      argsBudget -= args.length; // the pool counts ARGS bytes, not the marker
    }
    const note = row.note ? ` ${digestSafe(row.note)}` : "";
    out.push(`${row.op}(${args})(${statusOf(row)}${note})`);
  }
  // The retention cap can make the digest EXACTLY DIGEST_MAX_ROWS long with
  // ops still dropped: the in-loop tail never fires then, so print it here.
  if (dropped > 0 && !tailDone) {
    out.push(`(...and ${dropped} more)`);
  }
  return out;
}

/** Collapse identical CONSECUTIVE tail rows into one with a count: a program
 *  that retries the same failing op five times says "read_lines(error: ...)
 *  x5", not the same sentence five times. Non-adjacent repeats stay separate
 *  -- the order of the effects is the point of the tail. */
function collapseConsecutive(rows: readonly string[]): string[] {
  const out: Array<[string, number]> = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (last !== undefined && last[0] === row) last[1] += 1;
    else out.push([row, 1]);
  }
  return out.map(([row, n]) => (n > 1 ? `${row} x${n}` : row));
}

/** Head+tail keep over one output block within `budget` chars: exactly one
 *  dropped region, exactly one elision marker naming the run journal that
 *  holds the full bytes (codemode's pattern, simplified to sauce's single
 *  output block). */
export function elideOutput(text: string, budget: number, journalPath: string): string {
  if (text.length <= budget) return text;
  const half = Math.floor(budget / 2);
  const elided = text.length - 2 * half;
  const marker = `--- [output truncated, ${elided} chars elided; full bytes: ${journalPath}] ---`;
  return `${text.slice(0, half)}\n${marker}\n${text.slice(text.length - half)}`;
}

export interface SauceRunOutcome {
  ok: boolean;
  /** The program's final value, rendered (the output block's bytes). */
  output: string;
  error: string | null;
  hint: string | null;
  elapsedMs: number;
  /** The fence posture the run's exec plane used (probe-and-degrade). */
  fence: "bwrap" | "seatbelt" | "absent";
  journalPath: string;
  digest: readonly DigestRow[];
  digestDropped: number;
}

export interface AssembledRun {
  output: string;
  error: string | null;
  hint: string | null;
}

/**
 * The one tool result (codemode's shape). Success: header, the output block,
 * then the host-recorded digest. Failure: partial output, `Sauce failed`, the
 * error, and the tail -- "Tool calls made before the failure (they are not
 * undone): read_lines(ok) exec(denied: ...)". The failure tail carries no
 * args or times: the fact of what ran is what the model needs next.
 */
export function assembleRunResult(o: SauceRunOutcome, maxOutputChars: number): AssembledRun {
  const secs = (o.elapsedMs / 1000).toFixed(1);
  const header = o.ok
    ? `Sauce completed -- wall ${secs}s -- fence: ${o.fence}`
    : `Sauce failed -- wall ${secs}s -- fence: ${o.fence}`;
  // The output block is host-fenced: the boundary is minted here, so program
  // text inside it stays raw bytes (a forgery is data, not structure).
  const block = o.output.length > 0 ? [`==> text 1/1 <==`, elideOutput(o.output, maxOutputChars, o.journalPath)] : [];

  if (!o.ok) {
    const parts: string[] = [header];
    if (block.length > 0) parts.push(block.join("\n"));
    // Stays multi-line (a stack is useful), but the host marker tokens are
    // broken: an error quoting them cannot pose as digest structure.
    parts.push(defangMarkers(o.error ?? "Sauce error: unknown failure"));
    const effectRows = o.digest;
    if (effectRows.length > 0) {
      const tails = collapseConsecutive(effectRows.slice(0, DIGEST_MAX_ROWS).map((row) => {
        const base = statusOf(row).startsWith("ok") ? "ok" : statusOf(row);
        return `${row.op}(${base}${row.note ? ` ${digestSafe(row.note)}` : ""})`;
      }));
      if (effectRows.length > DIGEST_MAX_ROWS) tails.push(`...and ${effectRows.length - DIGEST_MAX_ROWS} more`);
      parts.push(`Tool calls made before the failure (they are not undone): ${tails.join(" ")}`);
    }
    return {
      output: parts.join("\n"),
      error: o.error ? defangMarkers(o.error) : null,
      hint: o.hint,
    };
  }

  const parts: string[] = [header];
  if (block.length > 0) parts.push(block.join("\n"));
  parts.push("Tool calls (host-recorded):");
  const rows = renderDigestRows(o.digest, o.digestDropped);
  parts.push(rows.length > 0 ? rows.join("\n") : "none");
  return { output: parts.join("\n"), error: null, hint: o.hint };
}