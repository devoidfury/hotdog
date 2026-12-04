/// <reference lib="dom" />
// Command-result row (S2C commandResult): echo of a ran command,
// `.bubble > .content` plus the retry chip when the tail rule says this row
// owns one. The HOST carries `message command-result` (+ `run-error` when
// errored) -- rows() and the retry sweep read host classes, which must be
// on the host at append time, before the tree mounts (row-mount.ts owns
// host attributes; the tree owns the children).
// The chip lives INSIDE this tree because it lives inside the ROW: the
// imperative path appended it into whatever host was last, a foreign child
// -- exactly how a positional diff misplaces siblings. As a falsy-child
// slot it toggles by patching (comment placeholder <-> button), never by
// re-creating or moving the row.
// Security doctrine: the wire text renders as a TEXT CHILD -- unsanitized
// BY DESIGN, a real text node is the safety mechanism (HEAD's
// `content.textContent`). Nothing here touches innerHTML.

import type { RowMounts } from "../row-mount.ts";

/** The row body: echo bubble, plus the chip in its trailing slot.
 *  `onRetry` must be a stable identity per row: message-list builds it once
 *  per row and it re-resolves its source at CLICK time, so re-renders never
 *  capture paint-time prompt text or ids. */
export function CommandResultView(props: {
  /** The wire echo, verbatim -- text node, never markup. */
  text: string;
  /** The tail rule's answer for THIS row (message-list refreshRetryAffordance):
   *  last row + `run-error` + interactive posture + idle. */
  retryOffered: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <div className="bubble">
        <div className="content">{props.text}</div>
      </div>
      {props.retryOffered ? (
        <button
          type="button"
          className="retry-resend"
          title="Resend the prompt this turn failed on"
          aria-label="Resend this prompt"
          onClick={props.onRetry}
        >
          Retry
        </button>
      ) : null}
    </>
  );
}

/** What message-list holds: the host (for rows()-side bookkeeping) and
 *  the offer toggle. The offer STATE lives here with the row. */
export interface CommandResultRow {
  readonly host: HTMLElement;
  /** Flip the chip: re-renders THIS row's tree so the diff patches the chip
   *  slot in place. Unchanged answers render nothing (short-circuit: a
   *  streaming transcript must not repaint committed rows); a dead row
   *  stays silent -- the sweep may speak to a controller whose row a cut
   *  already took down. */
  setRetryOffered(on: boolean): void;
}

/** Mount the row and hand back its controller (the mountFooterBar model:
 *  callers never hold elements, only the controller). `runError` stamps
 *  the host class -- the chip's ONLY host is this row, marked
 *  structurally from the wire so the retry sweep has exactly one tail
 *  candidate to ask. */
export function mountCommandResultRow(
  rowMounts: Pick<RowMounts, "mountRow">,
  text: string,
  runError: boolean,
  onRetry: () => void,
): CommandResultRow {
  let retryOffered = false;
  let alive = true;
  const view = () => CommandResultView({ text, retryOffered, onRetry });
  const row = rowMounts.mountRow({
    className: runError ? "message command-result run-error" : "message command-result",
    node: view(),
  });
  // A row taken down by a cut (or clear/destroy) must ignore later sweep
  // words instead of tripping the handle's post-drop warning: the sweep's
  // "retire the old holder" call is routine on cut paths, not an error.
  row.setTeardown(() => {
    alive = false;
  });
  return {
    host: row.host,
    setRetryOffered(on: boolean): void {
      if (!alive || on === retryOffered) return;
      retryOffered = on;
      row.render(view());
    },
  };
}
