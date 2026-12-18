/// <reference lib="dom" />
// Single owner of the page-title base. Two writers prefix a label onto the
// title (run-state.ts for the run glyph, notify.ts for hidden-tab signals);
// if each cached its own base, each would capture the OTHER's modified title
// as its base and stack a second label on every run. One lazy capture, from
// the plain title, is the only race-free source.

let base: string | null = null;

/** The plain page title, captured on first use (always before any writer
 *  has modified it, so it is the true base). */
export function titleBase(): string {
  if (base === null) base = document.title;
  return base;
}

/** Put the plain title back. Writers call this on their idle edge. */
export function restoreTitle(): void {
  if (base === null) return;
  try {
    document.title = base;
  } catch {
    // a frozen title still leaves the chip / favicon
  }
}
