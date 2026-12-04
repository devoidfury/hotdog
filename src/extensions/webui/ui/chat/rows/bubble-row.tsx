// Bodies for the trivial transcript rows: each returns the tree mounted
// INSIDE the host div row-mount.ts appended. The host carries the row
// classes (`.message <kind>`), so these render only bubble chrome. Wire
// bytes arrive as text children -- mount creates real text nodes, so no
// escaping layer is needed for safety.

/** `div.bubble` of plain text: compacting, compaction result, task
 *  progress -- the one-shot notice rows that share exactly this shape. */
export function BubbleNotice({ text }: { text: string }) {
  return <div className="bubble">{text}</div>;
}

/** `div.bubble > div.content`: the error row body. The command-result row
 *  shares the shape but lives in its own file (the retry chip rides inside
 *  that row's tree, rows/command-result-row.tsx). `text` arrives
 *  pre-sanitized: HEAD wrote `Error: ${sanitize(message)}` through
 *  textContent, so the entities are visible text and stay so. */
export function ErrorRow({ text }: { text: string }) {
  return (
    <div className="bubble">
      <div className="content">{text}</div>
    </div>
  );
}
