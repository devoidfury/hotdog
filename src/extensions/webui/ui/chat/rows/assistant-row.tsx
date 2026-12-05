/// <reference lib="dom" />
// Assistant row shell: one mount per row, streaming and committed alike.
// The HOST carries `message assistant` (+ `streaming` while live); host
// attributes are message-list's (row-mount.ts) and `streaming` is ROW STATE
// toggled through this controller, not a classList poke from
// finalizeAssistant.
// The body is the markdown engine's, not this tree's: `.content.md-content`
// renders CHILDLESS -- no children prop means no child slots in the diff
// (client.ts) -- and the engine (updateMdDom / renderFileLinkedMd /
// data-block-index stamping / lazy fence repaint) writes it exclusively.
// Engine nodes are never diff inputs: streaming frames and the finalize
// toggle leave them the same NODES, not merely the same markup. The md
// body's suffix-diff lives in md-tail.tsx: stable-prefix blocks stay
// engine-written, the unstable tail rides a keyed JSX mount (rebuilt per
// frame only through unkeyable innerHTML; the keyed patch is why this split
// exists), and finalize flushes it back to canonical engine bytes.
// A ref prop is compared by IDENTITY on every patch (client.ts): an inline
// arrow re-fires null-then-node each render and would re-bind the engine
// host every frame. The attach ref is created ONCE per row and its arms are
// non-destructive: first bind wins, a re-fire can neither wipe the body nor
// re-point the engine. This controller exposes NO render method -- the tree
// renders once at mount and no code path re-renders a live assistant row,
// an absence the assistant-row tests pin at the API level. If the row grows
// stateful chrome: keep the ref stable and the md host childless.

import type { Ref } from "@utils/jsx";
import type { RowMounts } from "../row-mount.ts";

export interface AssistantRow {
  /** The container child: `message assistant` (+ `streaming` while live).
   *  rows()/revealMatch read row classes off this host. */
  readonly host: HTMLElement;
  /** The `.content.md-content` div: the exclusive write target of the md
   *  engine. Captured by the once-per-row attach ref during mount() --
   *  synchronous with this factory, so it answers the moment a row exists. */
  readonly mdHost: HTMLDivElement;
  /** Row state for the `streaming` host class. Toggling writes ONLY the
   *  host class; the engine's nodes inside the md host are not inputs to
   *  the toggle and stay exactly the same nodes. */
  setStreaming(on: boolean): void;
  /** Drop the row as a MOUNT (teardown, deregistration, tree, host) --
   *  never a bare host.remove(), which strands the Mounted and lets it
   *  resurrect (row-mount.ts). Idempotent per the RowHandle contract: a
   *  settleEdit cut and the handleStreamReset after it may both speak for
   *  the same row. */
  unmount(): void;
}

export function mountAssistantRow(
  rowMounts: Pick<RowMounts, "mountRow">,
  streaming: boolean,
): AssistantRow {
  let streamingState = streaming;
  // Once-per-row attach ref: created HERE, never inline in the view.
  // Non-destructive -- first bind wins; `null` (a diff or teardown dropping
  // the div) leaves the capture alone: a stale handle to a detached div can
  // neither paint the live list nor re-initialize anything.
  let mdHost: HTMLDivElement | null = null;
  const attachMdHost: Ref = (el) => {
    if (el === null || mdHost !== null) return;
    mdHost = el as unknown as HTMLDivElement;
  };
  const row = rowMounts.mountRow({
    className: streamingState ? "message assistant streaming" : "message assistant",
    // Wrapper div deliberately CLASSLESS: assistant messages render
    // unadorned, no .bubble (styles.css). Shape host > div >
    // div.content.md-content is byte-identical to the imperative shell it
    // replaces; the md host has no children prop -- childless to the diff,
    // painted only by the engine.
    node: (
      <div>
        <div className="content md-content" ref={attachMdHost} />
      </div>
    ),
  });
  return {
    host: row.host,
    get mdHost() {
      // mount() paints synchronously: once mountRow has returned, the ref
      // has fired and the div exists for the row's whole life.
      return mdHost as HTMLDivElement;
    },
    setStreaming(on: boolean) {
      if (on === streamingState) return;
      streamingState = on;
      // The only imperative write, on the host -- the node the diff never
      // owns (row-mount.ts). Parity with HEAD's classList.remove("streaming").
      row.host.classList.toggle("streaming", on);
    },
    unmount(): void {
      row.unmount();
    },
  };
}
