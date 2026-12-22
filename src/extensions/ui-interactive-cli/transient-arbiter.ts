// The transient-line arbitrator: ONE layer that owns "what is on the
// transient line right now" for the interactive CLI's frame chrome.
//
// The frame's transients (the status row's activity words, the queue chip,
// any future hint or spinner) used to repaint ad hoc from their own setters,
// so two of them could stack or fight and a stale one could outlive the work
// it attested. This layer holds the transients as keyed entries and exposes
// exactly ONE visible line: the most recent entry's text. A second transient
// shown while the first is live takes the line (most recent wins); clearing
// an entry removes it and the line falls back to the older live one, or goes
// empty when none is left. Committed output never rides this layer -- it
// commits through the bridge's ordinary row path, untouched.

/** One keyed transient entry; seq is the arrival order (recency arbiter). */
interface Entry {
  text: string;
  seq: number;
}

export class TransientArbiter {
  #entries = new Map<string, Entry>();
  #seq = 0;

  constructor(private readonly repaint: () => void) {}

  /** Claim the line for `key` with `text`; null clears that key. Same text
   *  under the same key is a no-op (no repaint storm from tick-driven
   *  re-attestation). Shown entries are ordered by arrival, so a later
   *  show wins the visible line. */
  show(key: string, text: string | null): void {
    if (text === null) {
      this.clear(key);
      return;
    }
    const prev = this.#entries.get(key);
    if (prev !== undefined && prev.text === text) return;
    this.#entries.set(key, { text, seq: ++this.#seq });
    this.repaint();
  }

  /** Drop `key`'s entry (its work settled). A no-op when the key is absent,
   *  so a late clear can never kill a newer transient that took the line. */
  clear(key: string): void {
    if (!this.#entries.delete(key)) return;
    this.repaint();
  }

  /** Drop every entry (session swap, teardown-adjacent resets). */
  clearAll(): void {
    if (this.#entries.size === 0) return;
    this.#entries.clear();
    this.repaint();
  }

  /** The one visible line: the most recent entry's text, null when idle. */
  visible(): string | null {
    let best: Entry | null = null;
    for (const e of this.#entries.values()) {
      if (best === null || e.seq > best.seq) best = e;
    }
    return best?.text ?? null;
  }
}
