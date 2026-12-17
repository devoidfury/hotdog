// The un-pinned view's affordance and the scroll/follow/near-top state that
// drives it. Cut out of message-list.ts: the jump-to-bottom button element,
// its scroll/visibility logic, and the near-top signalling (onNearTop). The
// only outer identifiers it touches are container, jumpHost and onNearTop;
// everything else (followBottom, the trigger zone, the restore mark, the
// button) is owned here and reached through the returned methods.

export interface JumpButtonSeam {
  /** Pin to the bottom iff the view is following it (the autoscroller). */
  scrollBottom(): void;
  /** clear(): reset follow, near-top and restore state to a fresh list. */
  resetScroll(): void;
  /** renderOlderEntries: mark the programmatic restore write so its echo
   *  never re-evaluates follow state. */
  markRestore(target: number): void;
  /** renderOlderEntries: re-arm the trigger zone after the restore moved
   *  scrollTop past the page height. */
  resyncNearTop(): void;
  /** landOnAnchor: disarm follow, mark the anchor write, offer the way back. */
  disarmForAnchor(): void;
  /** setHasOlder: attest older-history availability, re-arm the trigger. */
  setHasOlder(hasOlder: boolean): void;
  destroy(): void;
}

export function createJumpButton(opts: {
  container: HTMLElement;
  jumpHost?: HTMLElement;
  onNearTop?: () => void;
}): JumpButtonSeam {
  const { container, jumpHost, onNearTop } = opts;

  // Auto-scroll follow state: the view stays pinned to the bottom unless the
  // user has scrolled up (within 150px of the bottom counts as "at bottom").
  // Checking distance after append would block follow whenever a single
  // message is taller than the threshold — e.g. a long history replay on
  // load, which would otherwise leave the view stuck at the top.
  let followBottom = true;
  // Lazy history scroll-up trigger: the TOP mirror of the 150px bottom rule.
  // Edging INTO the top zone (scrollTop <= 150px, with older history to load
  // and a scrollable list) fires onNearTop exactly once per entry; leaving
  // the zone re-arms it. hasOlder is the chat layer's attestation (the
  // server's window flag), never a client guess; clear() resets both.
  const TOP_TRIGGER_PX = 150;
  let hasOlderValue = false;
  // Starts "inside" so a fresh/opened list never fires on its own way to the
  // bottom; the first real entry-edge is what triggers.
  let nearTopInside = true;
  // The scrollTop our prepend restore just wrote (see renderOlderEntries).
  // A scroll event landing exactly on this value is OUR programmatic write,
  // not the user scrolling: it never re-evaluates follow state (numeric
  // restore keeps distFromBottom invariant anyway) and never edges a fresh
  // trigger. The first event at any other value is the user's; the mark dies.
  let restoreTarget: number | null = null;
  function syncNearTop(): void {
    const scrollable = container.scrollHeight - container.clientHeight > 0;
    const inside = scrollable && container.scrollTop <= TOP_TRIGGER_PX;
    if (inside && !nearTopInside && hasOlderValue) onNearTop?.();
    nearTopInside = inside;
  }
  const onScroll = () => {
    if (restoreTarget !== null) {
      const ours = container.scrollTop === restoreTarget;
      restoreTarget = null;
      if (ours) {
        // Programmatic restore: keep follow as-is, only re-sync the trigger
        // zone so the next real scroll-up edges honestly.
        syncNearTop();
        return;
      }
    }
    const distFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    followBottom = distFromBottom <= 150;
    syncJumpButton();
    syncNearTop();
  };
  // Passive: a scroll listener cannot cancel its event, and the hint tells
  // the browser it never has to wait for this handler before continuing.
  container.addEventListener("scroll", onScroll, { passive: true });

  // ── Jump-to-bottom button ────────────────────────────────────────────────
  // The un-pinned view's affordance: a round chevron docked on the composer
  // seam (jumpHost = the app's #input-area), visible exactly when the
  // transcript is NOT following the bottom. followBottom is the single
  // source of truth -- syncJumpButton rides the user scroll path, clear(),
  // and the click; the guarded restore never touches it (follow survives the
  // restore, so the button is already right -- and syncing there could flash
  // it mid-anchoring). The click pins INSTANTLY, no smooth scroll: a native
  // animation emits intermediate scroll events whose distFromBottom > 150
  // would flip followBottom off mid-flight, killing the very follow it seeks.
  // Same glyph and size as the sidebar header chevron (#logs-toggle).
  const ICON_CHEVRON_DOWN =
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" tabindex="-1">' +
    '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  let jumpButton: HTMLButtonElement | null = null;
  function syncJumpButton(): void {
    if (jumpButton) jumpButton.hidden = followBottom;
  }
  function onJumpClick(): void {
    followBottom = true;
    container.scrollTop = container.scrollHeight;
    syncJumpButton();
  }
  if (jumpHost) {
    jumpButton = document.createElement("button");
    jumpButton.type = "button";
    jumpButton.className = "jump-to-bottom";
    jumpButton.setAttribute("aria-label", "Jump to end");
    jumpButton.hidden = true; // followBottom starts true; hide from frame one
    jumpButton.innerHTML = "Jump to end" + ICON_CHEVRON_DOWN;
    jumpButton.addEventListener("click", onJumpClick);
    jumpHost.appendChild(jumpButton);
  }

  function scrollBottom(): void {
    if (followBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function resetScroll(): void {
    followBottom = true;
    syncJumpButton();
    hasOlderValue = false;
    nearTopInside = true;
    restoreTarget = null;
  }

  function markRestore(target: number): void {
    restoreTarget = target;
  }

  function resyncNearTop(): void {
    nearTopInside = container.scrollTop > TOP_TRIGGER_PX ? false : nearTopInside;
  }

  function disarmForAnchor(): void {
    followBottom = false;
    restoreTarget = container.scrollTop;
    syncJumpButton();
  }

  function setHasOlder(hasOlder: boolean): void {
    hasOlderValue = hasOlder;
    // Re-arm WITHOUT firing: the view just opened; the next top-zone ENTRY
    // (a real scroll) is the trigger.
    nearTopInside = true;
  }

  function destroy(): void {
    container.removeEventListener("scroll", onScroll);
    if (jumpButton) {
      jumpButton.removeEventListener("click", onJumpClick);
      jumpButton.remove();
      jumpButton = null;
    }
  }

  return {
    scrollBottom,
    resetScroll,
    markRestore,
    resyncNearTop,
    disarmForAnchor,
    setHasOlder,
    destroy,
  };
}