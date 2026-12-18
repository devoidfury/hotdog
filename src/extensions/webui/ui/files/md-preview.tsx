/// <reference lib="dom" />
// The rendered-markdown tab body: the chat's renderer seam (md-parser's
// markdownToHtml, the parse + mdTreeToHtml pair the transcript rides) painted
// into one div wearing the SAME .md-content styling the transcript wears.
// Read-only by construction -- nothing here edits -- and the bytes ride the
// SAME fileViews entry the text tab holds for the path, so a reload re-renders
// this body exactly when the text tab's would. The client JSX runtime ignores
// dangerouslySetInnerHTML, so the html lands through a ref (the editor's
// goto-input idiom: an inline ref re-fires per patch). The ref guards on the
// html it last painted, so an unchanged parent re-render (atom tick,
// streaming frame, tab-strip update) leaves the body -- and any live text
// selection inside it -- untouched; only a content change repaints.

import type { JsxChild } from "@utils/jsx";
import { markdownToHtml } from "@utils/md-parser.ts";
import type { FileViewEntry } from "./view.tsx";

export function MarkdownPreview({ path, view, onRetry }: { path: string; view: FileViewEntry | undefined; onRetry?: (path: string) => void }): JsxChild {
  if (!view || view.status === "loading") {
    return <div className="file-view-note">Reading file...</div>;
  }
  if (view.status === "error") {
    // A STALLED read (never answered) adds the Retry door; server
    // rejections ride verbatim with no button.
    return (
      <div className="file-view-note file-view-error" role="alert">
        {view.error}
        {view.stalled && onRetry ? (
          <button type="button" className="file-view-btn md-preview-retry" onClick={() => onRetry(path)}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }
  const html = markdownToHtml(view.lines.join("\n"));
  return (
    <div
      className="md-content md-preview-body"
      data-path={path}
      ref={(el) => {
        if (!el) return;
        const node = el as unknown as HTMLElement & { __mdPainted?: string };
        if (node.__mdPainted === html) return;
        node.__mdPainted = html;
        node.innerHTML = html;
      }}
    />
  );
}