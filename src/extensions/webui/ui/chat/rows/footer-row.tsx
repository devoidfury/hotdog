// Assistant footer row: the muted meta bar under a completed response;
// segments render in exactly the appended order of the imperative path --
// time / ctx gauge / call / worked / copy button (pinned in
// message-list.test.ts). The host carries `message-assistant-footer`; falsy
// segments render as comment placeholders INSIDE the row (the runtime
// forbids placeholders only as direct container children), which keeps
// positions stable when the turn total arrives late: the worked attach
// patches one slot and the time/gauge/copy nodes survive with their
// listeners -- a re-render of unchanged props does not re-apply them.
// FooterBar is the row's state home: the meta, the late turn total (HEAD's
// `lastBarWorked` boolean is just `workedMs !== undefined`), the copy-flash
// timer. Row state lives with the row, not a parallel map in message-list:
// the handle, worked flag and timer all died with the row anyway, so they
// close over the RowHandle, and the flash timer cancels through its
// teardown hook (clear() must not leave a live timer rendering into a
// removed host).

import { formatClock, formatDuration, formatCallDuration, formatTokenCount, copyText } from "../../utils.ts";
import type { CtxUsage } from "@utils/session-turns.ts";
import type { RowMounts } from "../row-mount.ts";

/** How long the confirmed-copy check rides before falling back to the copy
 *  glyph (HEAD's 1200ms flash timer). */
const FLASH_MS = 1200;

// Glyphs as JSX (tool-block.tsx inline-svg precedent): client.ts keeps
// attribute case, so `viewBox` lands as the SVG's real attribute and no
// innerHTML site is needed. Module-level constants: re-rendering the
// identical vnode object bails out of the subtree patch entirely, so a
// flash re-render never rebuilds an unchanged glyph.
const ICON_COPY = (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" tabindex="-1">
    <rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="2" />
    <path d="M5 15V6a2 2 0 0 1 2-2h9" fill="none" stroke="currentColor" stroke-width="2" />
  </svg>
);
const ICON_CHECK = (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" tabindex="-1">
    <path d="M4 12l5 5L20 6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

/** The footer's attested meta at commit time (the shape appendFooterRow
 *  receives; ts must already have passed the trustworthy-ts gate). */
export interface FooterMeta {
  ts: number;
  durationMs?: number;
  ctx?: CtxUsage;
  callMs?: number;
  callDerived?: boolean;
}

const isTrustworthyDuration = (ms: number | undefined): ms is number =>
  ms !== undefined && Number.isFinite(ms) && ms >= 0;

export function FooterRow(props: {
  meta: FooterMeta;
  /** Validated turn total -- the "Worked for X" claim, once attached. */
  workedMs?: number;
  /** Raw markdown exists (trimmed non-empty): the copy button rides. */
  hasText: boolean;
  /** A real copy just landed: check glyph + `.copied` class until the
   *  timer back (the class rides a prop, so the diff owns the toggle). */
  copied: boolean;
  onCopy: () => void;
}) {
  const { meta, workedMs, hasText, copied, onCopy } = props;
  // Segment gates: an unattested number is omitted, never guessed, never
  // printed as NaN.
  const callMs = isTrustworthyDuration(meta.callMs) ? meta.callMs : undefined;
  const callTip = callMs === undefined
    ? undefined
    : meta.callDerived === true
      ? `call ~${formatCallDuration(callMs)} (derived from log gap)`
      : `call ${formatCallDuration(callMs)}`;
  const ctx = meta.ctx;
  const gauge = ctx !== undefined && Number.isFinite(ctx.used) && ctx.used > 0 ? ctx : undefined;
  // Hover breakdown: cached / prompt / completion / total (the total echoes
  // the segment's used value -- they are one number), call line last (it
  // names the producing call, not the usage); "prompt" is what the usage
  // record attests, net of cache, in the retired token-usage bubble's
  // format. The native title attribute carries multi-line content; tabIndex
  // surfaces it on keyboard focus, as on the copy button.
  let gaugeText = "";
  let gaugeTitle = "";
  if (gauge) {
    const tip: string[] = [];
    if (gauge.cached !== undefined) tip.push(`cached ${formatTokenCount(gauge.cached)}`);
    if (gauge.prompt !== undefined) tip.push(`prompt ${formatTokenCount(gauge.prompt)}`);
    if (gauge.completion !== undefined) tip.push(`completion ${formatTokenCount(gauge.completion)}`);
    tip.push(`total ${formatTokenCount(gauge.used)}`);
    if (callTip !== undefined) tip.push(callTip);
    gaugeTitle = tip.join("\n");
    gaugeText =
      formatTokenCount(gauge.used)
      + (gauge.total !== undefined && Number.isFinite(gauge.total) ? "/" + formatTokenCount(gauge.total) : "");
  }
  // With no gauge there is no tooltip to carry the derivation note; the
  // call segment states it itself, so a derived number never reads as
  // recorded even without the gauge. Conditional spread, not
  // undefined-valued props: a null-valued prop forces applyProps to wipe
  // and re-apply the whole bag on every re-render.
  const callDerivesAlone = callMs !== undefined && meta.callDerived === true && gauge === undefined;
  return (
    <>
      <span className="footer-time">{formatClock(meta.ts)}</span>
      {gauge ? <span className="footer-ctx" title={gaugeTitle} tabindex="0">{gaugeText}</span> : null}
      {callMs !== undefined ? (
        <span
          className="footer-call"
          {...(callDerivesAlone ? { title: "~ derived from log gap", tabindex: "0" } : {})}
        >
          {formatCallDuration(callMs)}
        </span>
      ) : null}
      {workedMs !== undefined ? <span className="footer-worked">{`Worked for ${formatDuration(workedMs)}`}</span> : null}
      {hasText ? (
        <button
          type="button"
          className={copied ? "footer-copy copied" : "footer-copy"}
          title="Copy message"
          aria-label="Copy message"
          onClick={onCopy}
        >
          {copied ? ICON_CHECK : ICON_COPY}
        </button>
      ) : null}
    </>
  );
}

/** What message-list holds as `lastBar`: the pending bar a closing turn
 *  can still credit with its total. */
export interface FooterBar {
  /** Late turn total: re-renders THIS row's tree, patching the worked slot
   *  in place. Idempotent -- a bar claims one "Worked for"; silent once the
   *  row is unmounted. */
  setWorked(durationMs: number): void;
}

/** Mount the footer row and hand back its controller. The controller owns
 *  the render (it closes over the row state), so callers only ever speak
 *  through FooterBar -- no element handle escapes. */
export function mountFooterBar(
  rowMounts: Pick<RowMounts, "mountRow">,
  rawMarkdown: string,
  meta: FooterMeta,
): FooterBar {
  let workedMs = isTrustworthyDuration(meta.durationMs) ? meta.durationMs : undefined;
  let copied = false;
  let alive = true;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  const view = () => FooterRow({ meta, workedMs, hasText: rawMarkdown.trim() !== "", copied, onCopy });
  function onCopy(): void {
    void copyText(rawMarkdown).then((ok) => {
      // No fake confirmation: the check rides a real copy. A bar unmounted
      // mid-clipboard stays quiet (its host is gone; rendering would
      // rebuild a tree nobody can see or cancel).
      if (!ok || !alive) return;
      if (flashTimer !== null) clearTimeout(flashTimer); // repeat clicks reset the flash
      copied = true;
      row.render(view());
      flashTimer = setTimeout(() => {
        copied = false;
        flashTimer = null;
        if (alive) row.render(view()); // inert if the row died mid-flash
      }, FLASH_MS);
    });
  }
  const row = rowMounts.mountRow({ className: "message-assistant-footer", node: view() });
  // The flash timer is the row's: unmount (clear/destroy/edit-cut) cancels
  // it before the tree comes down, so it can never fire against a removed
  // row -- the leak the imperative button had.
  row.setTeardown(() => {
    alive = false;
    if (flashTimer !== null) clearTimeout(flashTimer);
    flashTimer = null;
  });
  return {
    setWorked(durationMs: number): void {
      if (!alive || workedMs !== undefined) return;
      workedMs = durationMs;
      row.render(view());
    },
  };
}
