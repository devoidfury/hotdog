/// <reference lib="dom" />
// The image strip: one mount tree per `.message-images` div, rendering the
// wire's per-image postures in order -- the OMITTED history stub (honest
// media-type + size box that trades its coordinate for pixels), the skipped
// note, the unsupported-mime rejection note, and the inline data-URL
// thumbnail (click toggles full size).
//
// Security doctrine: NOTHING here uses innerHTML and no markup comes from
// the wire. Slots render as host elements with text children (real text
// nodes); the thumbnail's `src` is the same `data:<mime>;base64,<bytes>`
// string HEAD set. The JSX runtime's URL guard is the second net: `data:`
// passes only for `data:image/*` on `<img>` (core.ts), and a non-image
// mimeType never reaches an `<img>` at all.
//
// Ownership: the `.message-images` wrapper is a plain div. Imperative
// parents (the tool-result host) get it from mountImageStrip, which creates
// and appends it -- a mount may never append into or reach through a tree
// it does not own. The user row's tree renders the wrapper itself as a
// childless host and mountImageStripInto mounts the slots into it: the
// strip stays its own mount and the row diff has no child slots there to
// disturb it (the md-host idiom). Either way teardown rides the transcript
// registry: clear()/destroy() and removeRow's descendant sweep kill these
// trees.
//
// The stub's async settle is STATE, not DOM surgery: the outcome lives in
// the slot closure and the strip re-renders. The diff performs HEAD's swap
// (`insertBefore(el, box); box.remove()` -> pending stub div -> img) or its
// in-place repaint (same div, patched class/text); nothing can race a
// half-applied mutation.

import type { DomNode, JsxChild, Ref } from "@utils/jsx";
import type { RowHandle, RowMounts } from "../row-mount.ts";
import type { UiImage } from "../message-list.ts";

/** Human size for a stub box (display copy only; the wire attests the
 *  base64 payload length). KB below a MB, MB above, one decimal. */
function formatImageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Pending-stub text, byte-identical to the imperative box. */
const stubText = (img: UiImage): string =>
  `${img.mimeType} image, not loaded (${formatImageBytes(img.bytes ?? NaN)})`;

/** What a stub fetch settled to. `note` keeps the `.image-stub` class (the
 *  over-cap answer repaints the box, never replaces it -- pinned);
 *  `failed` adds `.image-stub-failed`; `img` swaps the box for pixels. */
type Settled =
  | { kind: "img"; mimeType: string; data: string }
  | { kind: "note"; text: string }
  | { kind: "failed"; text: string };

/** One wire image plus the closure state a settle can add. Every callback a
 *  slot renders is created ONCE here, so re-renders pass identical prop
 *  values: no listener rebinds, no ref identity churn (client.ts compares
 *  refs by identity; a null-then-node re-fire would re-arm the observer
 *  into a double-fetch). */
interface Slot {
  wire: UiImage;
  /** Stub one-fetch guard. Survives every re-render because the slot
   *  closure does; a double trigger (observer + render, or a re-attach)
   *  can start no second fetch. */
  requested: boolean;
  settled?: Settled;
  /** Stub-box callback ref, created once per fetchable slot. Fires with
   *  the box when it enters the tree and with null when the diff removes
   *  it -- the disconnect signal for the observer. */
  attach?: Ref;
  io?: IntersectionObserver;
  /** Thumbnail element capture (the tool-block Thumb idiom): the click
   *  handler toggles `.fullsize` on the ref-captured node, so the toggle
   *  survives re-renders (className prop unchanged => applyProps skips
   *  it) and no stale element is ever written to. */
  thumbRef: Ref;
  thumbEl: HTMLElement | null;
  onThumbClick: () => void;
}

/** Render one slot: the wire posture, or the settled posture once a stub
 *  fetch answered. Check order is HEAD's appendImages, branch for branch
 *  (omitted > skipped/no-data > non-image mime > img). */
function slotNode(slot: Slot, i: number): JsxChild {
  if (!slot.wire.omitted) {
    const w = slot.wire;
    if (w.skipped || !w.data) {
      return <div key={i} className="image-skipped">{w.note || "image not displayed"}</div>;
    }
    if (!w.mimeType.startsWith("image/")) {
      return <div key={i} className="image-skipped">{`unsupported image type: ${w.mimeType}`}</div>;
    }
    return (
      <img
        key={i}
        className="message-image"
        loading="lazy"
        src={`data:${w.mimeType};base64,${w.data}`}
        ref={slot.thumbRef}
        onClick={slot.onThumbClick}
      />
    );
  }
  const st = slot.settled;
  if (st?.kind === "img") {
    return (
      <img
        key={i}
        className="message-image"
        loading="lazy"
        src={`data:${st.mimeType};base64,${st.data}`}
        ref={slot.thumbRef}
        onClick={slot.onThumbClick}
      />
    );
  }
  if (st?.kind === "failed") {
    return <div key={i} className="image-stub image-stub-failed" ref={slot.attach}>{st.text}</div>;
  }
  if (st) {
    // The over-cap / note answer repaints the stub box (same class, note
    // text) -- shape and selector unchanged from HEAD.
    return <div key={i} className="image-stub" ref={slot.attach}>{st.text}</div>;
  }
  return <div key={i} className="image-stub" ref={slot.attach}>{stubText(slot.wire)}</div>;
}

/** Mount the image strip INTO `host`: slots (stub / skipped note /
 *  unsupported note / thumbnail) mount as the host's children through the
 *  transcript's row registry. The caller owns the host and its placement;
 *  this never appends or touches the parent. Used by mountImageStrip
 *  (imperative parents) and the user-prompt row, whose tree renders the
 *  `.message-images` host itself and arms the strip through a once-per-row
 *  ref: a mount may not append into a subtree it does not own, but may
 *  mount inside a childless host it does (the md-host idiom). */
export function mountImageStripInto(
  rowMounts: Pick<RowMounts, "mountInto">,
  host: HTMLElement,
  images: UiImage[],
  onFetchImage?: (entryIndex: number, imageIndex: number) => Promise<UiImage>,
): void {
  // Late-settlement inertness: unmount() (clear/destroy, via the registry)
  // flips this and promise callbacks drop the outcome -- no render into a
  // dead tree (mount.render would RECREATE DOM the transcript no longer
  // holds), no throw. HEAD guarded only the swap (`if (parent)`); the
  // mount makes the whole settle inert.
  let alive = true;
  let row: RowHandle;
  const view = (): JsxChild => slots.map((s, i) => slotNode(s, i));

  function makeSlot(wire: UiImage): Slot {
    const slot: Slot = {
      wire,
      requested: false,
      thumbRef: (el: DomNode | null) => {
        slot.thumbEl = el as unknown as HTMLElement | null;
      },
      thumbEl: null,
      // Click toggles full size (tool-block Thumb's ref-capture idiom).
      onThumbClick: () => slot.thumbEl?.classList.toggle("fullsize"),
    };
    const fetchable =
      wire.omitted === true
      && onFetchImage !== undefined
      && Number.isInteger(wire.entryIndex) && (wire.entryIndex as number) >= 0
      && Number.isInteger(wire.imageIndex) && (wire.imageIndex as number) >= 0;
    if (!fetchable) return slot;
    const load = (): void => {
      if (slot.requested) return;
      slot.requested = true;
      onFetchImage!(wire.entryIndex as number, wire.imageIndex as number).then(
        (got) => {
          if (!alive) return;
          if (got && got.data && got.mimeType.startsWith("image/")) {
            slot.settled = { kind: "img", mimeType: got.mimeType, data: got.data };
          } else {
            slot.settled = { kind: "note", text: got?.note || "image not displayed" };
          }
          row.render(view());
        },
        (err: unknown) => {
          if (!alive) return;
          slot.settled = { kind: "failed", text: err instanceof Error ? err.message : String(err) };
          row.render(view());
        },
      );
    };
    // The observer arms through THIS ref and no other identity: created
    // once per slot, so a sibling's settle re-render patches the stub in
    // place without re-firing null-then-el -- an inline arrow would
    // re-observe every render and re-arm the fetch path for a box that
    // already answered. null (the diff dropped the box, e.g. the success
    // swap) disconnects; teardown disconnects as belt-and-braces for trees
    // torn from underneath the diff.
    slot.attach = (el: DomNode | null) => {
      if (el === null) {
        slot.io?.disconnect();
        slot.io = undefined;
        return;
      }
      if (slot.requested) return;
      if (typeof IntersectionObserver === "undefined") {
        // No observer (headless fake DOM): fetch at render; that
        // determinism is pinned. Never defer into an effect/rAF -- the box
        // must stand or settle synchronously with render.
        load();
        return;
      }
      const io = new IntersectionObserver((records) => {
        for (const rec of records) {
          if (rec.isIntersecting) {
            io.disconnect();
            slot.io = undefined;
            load();
            break;
          }
        }
      });
      slot.io = io;
      io.observe(el as unknown as Element);
    };
    return slot;
  }

  const slots = images.map((img) => makeSlot(img));
  row = rowMounts.mountInto(host, view());
  // Teardown: observers die with the tree (an IO outliving its box holds a
  // detached element and could arm a fetch for pixels nobody will see).
  // `alive = false` is the essential half: an in-flight fetch resolving
  // after this point is dropped, not rendered.
  row.setTeardown(() => {
    alive = false;
    for (const s of slots) {
      s.io?.disconnect();
      s.io = undefined;
    }
  });
}

/** The imperative shape: create the plain `.message-images` div, mount the
 *  slots into it, append the div to `parent`. For parents still imperative
 *  (the tool-result host); the user row renders its own strip host and
 *  calls mountImageStripInto through a ref. `onFetchImage` is the
 *  history-fetch seam from MessageListOptions; absent (or coordinates
 *  absent) the stub is a static honest box, never a fetch. */
export function mountImageStrip(
  rowMounts: Pick<RowMounts, "mountInto">,
  parent: HTMLElement,
  images: UiImage[],
  onFetchImage?: (entryIndex: number, imageIndex: number) => Promise<UiImage>,
): void {
  const wrap = document.createElement("div");
  wrap.className = "message-images";
  mountImageStripInto(rowMounts, wrap, images, onFetchImage);
  parent.appendChild(wrap);
}
