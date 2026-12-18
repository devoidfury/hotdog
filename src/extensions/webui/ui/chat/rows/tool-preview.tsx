/// <reference lib="dom" />
// In-flight tool-call preview bubble (S2C streamingToolCall): one mount per
// wire slot -- header (name slot + busy spinner) and the
// `pre.tool-call-stream-preview` argument buffer -- mounted by message-list
// through the row registry (kind "tool-preview", key the slot index). The
// host carries the row-root classes (row-mount.ts); this tree is exactly
// what the imperative builder appended into it.
// Security doctrine: NOTHING here uses innerHTML and no wire bytes ever
// reach mount as markup. Name and preview render as TEXT CHILDREN (real
// text nodes; hostile names/args display, never execute).
// The per-frame update is `handle.render(...)` with new props -- the
// measured win: the imperative steady-state frame wrote `pre.textContent`,
// whose setter detaches the old text node and appends a new one (bench
// `tool-preview-storm`: ~3 counted ops per frame per slot). The diff patches
// the same text node through `DomText.data` (client.ts) -- zero counted ops
// -- with the header nodes held across frames.
// Name display is the caller's resolved value, not the raw frame: a frame
// without a toolName delta must NOT blank the header (HEAD only wrote
// `🛠 {name}` on non-empty frames, so the label was sticky); message-list
// tracks it (slot record `shown`) and passes it in.

/** Header + preview for one in-flight slot. Pure: all state (buffer, resolved
 *  name) lives in the caller's ledger; re-render just retargets the text. */
export function ToolPreview(props: {
  /** Resolved header name; "" renders the pre-naming placeholder (the
   *  toolName delta can trail the first arg deltas; a mid-call attach opens
   *  without one -- without the placeholder the header would be a spinner
   *  on empty air). */
  name: string;
  /** The slot's preview buffer for this frame (delta posture appends, args
   *  posture replaces; the caller grows it, this just displays it). */
  preview: string;
  /** Busy posture: true until the slot's first argument bytes land. The
   *  header's spinner rides only this gap -- a spinner that outlives the
   *  unit's first token reads as a lie. */
  busy: boolean;
}) {
  const { name, preview, busy } = props;
  return (
    <>
      <div className="tool-call-header">
        <span className="tool-call-name">{name === "" ? "🛠 working…" : `🛠 ${name}`}</span>
        <span className="tool-call-status status-pending">
          {/* House busy affordance (composer/sidebar .spinner): a
              currentColor ring, tinted by the pending header. */}
          {busy ? <span className="spinner" /> : null}
        </span>
      </div>
      <pre className="tool-call-stream-preview">{preview}</pre>
    </>
  );
}
