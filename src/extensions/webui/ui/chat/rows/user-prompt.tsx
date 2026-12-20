/// <reference lib="dom" />
// User prompt row (S2C userMessage + the optimistic queued send): the
// transcript's most-touched row, one mount tree per row. The HOST carries
// `message user` (+ `queued`, + `editing`) -- host attributes are
// message-list's (row-mount.ts), stamped before the append so rows()
// observers see the finished row the instant it lands; the id rides
// mountRow's `dataset` for the same reason.
//
// Every imperative touch on a LIVE row is now state on this controller,
// because the diff owns the nodes inside the host:
//   fold     -- HEAD's setPromptFolded wrote prompt-folded + the toggle's
//               aria pair from outside; now `folded`, rendered.
//   queued   -- the echo settle flips `queued` off (note slot ->
//               placeholder); message-list drops the host class.
//   pencil   -- HEAD's syncPencil appendChild; now a slot patched by
//               setAffordances (posture pushed, never a parallel sweep).
//   editor   -- HEAD's openEditor/closeEditor built div.edit-form by hand;
//               now the `editing` slot (see the uncontrolled-textarea note).
//   (edited) -- HEAD's settleEdit appendChild into .bubble; now `edited`.
// Any classList/querySelector WRITE into this tree from message-list is a
// defect: the next render owns those nodes.
//
// The image strip is NOT merged into this tree: the row renders
// `.message-images` as a childless div and mounts the strip into it through
// a once-per-row ref -- its own mount, its own teardown, reachable by
// removeRow's descendant sweep when a cut drops the row with a fetch in
// flight.
//
// THE EDITOR IS AN UNCONTROLLED INPUT: no `value` prop. openEditor sets the
// textarea's value exactly once, when the form enters the tree (stable ref;
// focus rides it). A controlled textarea would let any later re-render --
// echo settle, fold toggle, posture sweep -- overwrite what the human
// typed. The human owns the node until submit/cancel; the diff never reads
// or rewrites it.
//
// Security doctrine: the prompt rides the SAME engine the assistant lane
// rides (parseMarkdown + renderSessionLinkedMd); the queued note stays a
// TEXT CHILD. The engine is the sanitizer, not a trust boundary -- the user
// lane carries MODEL-authored text too (a drained steer re-enters the
// worker's stream as its USER_MESSAGE event: subagent completion notices),
// and the engine's rules are lane-blind: every text node is
// escapeHtml(spoofSafe(x)), hrefs/src pass an allow-listed scheme gate, and
// md-parser has no raw-HTML node type. Sharing it weakens no gate; it ADDS
// the spoof neutralization a bare JSX text child never had (jsx/core escapes
// text but does not spoofSafe it -- the same asymmetry the attachment
// summary note below spells out). The queued note is static prose with no
// markup in it, so a text node stays the honest render.
//
// The prompt's innerHTML sites are the md host and the attachment <pre>,
// both sanitizer-backed, both painted into CHILDLESS hosts through a
// once-per-row ref so the diff has no child slots there (the md-host idiom
// rows/assistant-row.tsx uses): engine nodes are never diff inputs, so a
// fold toggle or a queued settle cannot reconcile against them. The summary
// path -- HEAD ran it through sanitize() + innerHTML (parser decode, net-net
// spoofSafe) -- is a spoofSafe'd text node: same rendered bytes, no parser
// in the loop.

import { sanitize } from "../../utils.ts";
import { spoofSafe } from "@utils/spoof.ts";
import { kickLangs } from "../../syntax-load.ts";
import { parseMarkdown } from "@utils/md-parser.ts";
import { renderSessionLinkedMd } from "../session-links.ts";
import { mdFenceLangs } from "../md-fences.ts";
import { codeRuns, type CodeRun } from "../tool-block.tsx";
import { guessLangForBase } from "@utils/syntax/index.ts";
import { collectMdLangs, hasFrontmatter, tokenizeMarkdownDoc } from "@utils/syntax/markdown.ts";
import type { Ref } from "@utils/jsx";
import type { RowMounts } from "../row-mount.ts";
import type { UiImage } from "../message-list.ts";
import { mountImageStripInto } from "./images.tsx";

/**
 * Long user prompts (workflow task descriptions, pasted docs) render folded
 * to this many SOURCE lines with a chevron toggle (one message ate a
 * viewport). Source lines are the CREATION rule: no layout math, and a
 * replayed log folds identically to a live row. But the clamp is RENDERED
 * height, and markdown folds many source lines into one short paragraph --
 * the source rule alone would show a toggle with nothing to expand. So after
 * every paint a measurement asks layout whether the rendered content fits
 * inside the clamp height: a row that fits drops the toggle and the clamp,
 * a row that overflows keeps the source-rule posture. Layout that cannot
 * answer (the fake DOM, a host not yet in the document) falls back to the
 * source rule. Folding is a CSS clamp: nothing is cut for length, so the
 * text stays in the DOM and revealMatch opens the fold before flashing
 * (expand-on-hit). What the scan reads is the RENDERED text, so a needle
 * spanning a source newline no longer matches. User messages only --
 * assistant prose is structured markdown, and attachments already ride
 * details boxes.
 */
export const USER_PROMPT_FOLD_LINES = 4;

/** The clamp's height in the units the fold measure reports (em): styles.css
 *  caps the folded box at USER_PROMPT_FOLD_LINES * 1.55em, matching the
 *  bubble's 1.55 line-height. */
const PROMPT_CLAMP_HEIGHT_EM = USER_PROMPT_FOLD_LINES * 1.55;

/** The fold measurement: the md host's rendered height in em (its own
 *  font-size is 1em), or undefined when layout cannot answer. The real
 *  default lifts the clamp class, reads offsetHeight (the border box, the
 *  same box max-height caps) and divides by the computed font-size. */
type PromptFoldMeasure = (host: HTMLElement) => number | undefined;

function realPromptFoldMeasure(host: HTMLElement): number | undefined {
  // Lift the clamp so the reading is the content's true height; the restore
  // lands in the same task, so no paint sees the intermediate.
  const clamped = host.classList.contains("prompt-folded");
  if (clamped) host.classList.remove("prompt-folded");
  const px = (host as { offsetHeight?: number }).offsetHeight;
  if (clamped) host.classList.add("prompt-folded");
  // The fake DOM carries no offsetHeight; a detached host measures 0.
  // Both are "layout cannot answer" -- never "empty content fits".
  if (typeof px !== "number" || px <= 0) return undefined;
  const fontPx = parseFloat(getComputedStyle(host).fontSize);
  if (!Number.isFinite(fontPx) || fontPx <= 0) return undefined;
  return px / fontPx;
}

let promptFoldMeasure: PromptFoldMeasure = realPromptFoldMeasure;

/** Swap the fold measurement (the test seam); null restores the real DOM
 *  measurement. A stubbed height drives the fit decision deterministically
 *  where offsetHeight carries no layout. */
export function setPromptFoldMeasure(measure: PromptFoldMeasure | null): void {
  promptFoldMeasure = measure ?? realPromptFoldMeasure;
}

// Glyphs as JSX (footer-row precedent): client.ts keeps attribute case, so
// the SVGs land byte-identical to HEAD's innerHTML constants -- no innerHTML
// site survives for chrome. Module-level constants: the identical vnode
// object bails out of its subtree on every re-render. The fold chevron's
// open state rotates 180deg in CSS, keyed on the toggle's aria-expanded
// (styles.css .fold-chevron rule); the tree never re-renders to turn it.
const ICON_CHEVRON_FOLD = (
  <svg className="fold-chevron" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" tabindex="-1">
    <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);
const ICON_PENCIL = (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" tabindex="-1">
    <path d="M4 20h4L20 8l-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
  </svg>
);

/** Attachment bytes as escaped HTML, syntax-highlighted when the shared
 *  registry claims the path's language (tok-* classes, same as tool code
 *  blocks); plain escaped text otherwise. */
function highlightedContentHtml(content: string, path: string): string {
  const lang = guessLangForBase(path.split(/[/\\]/).pop() ?? "");
  // Markdown is the registry's one scannerless lang: its stateful scanner
  // (fences, YAML frontmatter) lives in markdown.ts, driven the same way
  // the file viewer drives it -- frontmatter opens only behind the prescan.
  if (lang === "markdown") {
    const lines = content.split("\n");
    const toRun = (r: { type: string; text: string }): CodeRun => ({
      cls: r.type === "default" ? null : `tok-${r.type}`,
      text: r.text,
    });
    return tokenizeMarkdownDoc(lines, hasFrontmatter(lines))
      .map((runs) => runsHtml(runs.map(toRun)))
      .join("\n");
  }
  const runs = codeRuns(content, lang);
  if (!runs) return sanitize(content);
  return runsHtml(runs);
}

function runsHtml(runs: CodeRun[]): string {
  return runs
    .map((r) => (r.cls === null ? sanitize(r.text) : `<span class="${r.cls}">${sanitize(r.text)}</span>`))
    .join("");
}

/** The langs one attachment's highlighted pass will pull (markdown docs
 *  contribute their fence langs plus the frontmatter yaml; every other lang
 *  is itself). */
function attachmentLangs(content: string, path: string): string[] {
  const lang = guessLangForBase(path.split(/[/\\]/).pop() ?? "");
  if (lang === undefined) return [];
  if (lang === "markdown") {
    const lines = content.split("\n");
    return collectMdLangs(lines, hasFrontmatter(lines));
  }
  return [lang];
}

/** The keydown shape the editor needs (fake DOM and KeyboardEvent both
 *  carry it; the fake DOM adopts plain test payloads into an object with
 *  preventDefault). */
interface EditKey {
  key?: string;
  shiftKey?: boolean;
  preventDefault(): void;
}

export interface UserPromptRow {
  readonly host: HTMLElement;
  /** The row's SOURCE bytes -- what was sent, markdown syntax and line
   *  breaks intact. The rendered DOM is never a reader's source: the retry
   *  chip resends this, and the editor prefills from it. */
  readonly source: string;
  /** The clamp + the toggle's aria pair, as state. Unchanged answers render
   *  nothing; a dead row ignores words silently (sweep policy: controllers
   *  outlive rows on cut paths without a warn). */
  setFolded(folded: boolean): void;
  /** revealMatch's expand-on-hit test: is the clamp on right now? */
  isFolded(): boolean;
  /** The queued echo: the note slot becomes a placeholder and the host's
   *  `queued` class drops -- SAME row, SAME position, never a re-mount
   *  (settle in place; "last wins" is index hygiene, not a screen). */
  settleQueued(): void;
  /** Push the edit-affordance posture (message-list owns the answer; the
   *  pencil slot patches). */
  setAffordances(on: boolean): void;
  /** Close an open editor without sending (posture flip, settle). */
  closeEditor(): void;
  /** settleEdit landed: the row IS the resent prompt -- text, a
   *  re-derived fold, the (edited) marker, the form closed. */
  applyEdit(content: string): void;
}

/** Host -> controller routing, at MODULE scope: fold state lives on the
 *  controller and revealMatch speaks through it, so the routing cannot be
 *  manager-scoped. A per-manager map made mirror-mounted rows (lazy
 *  history's short-lived manager, hosts spliced into the live container)
 *  invisible: revealMatch found the text, the flash landed, the clamp
 *  stayed shut. Keys are host elements: entries die with the host -- no
 *  prune obligation, no cross-session aliasing. */
const promptControllers = new WeakMap<HTMLElement, UserPromptRow>();

/** The controller that speaks for a mounted user-row host -- whoever
 *  mounted it: the live manager, a lazy-history mirror, a cold replay. */
export function userPromptRowFor(host: HTMLElement): UserPromptRow | undefined {
  return promptControllers.get(host);
}

/** Mount one user row and hand back its controller.
 *  `handlers.editAffordances` is the posture AT CREATION (HEAD's syncPencil
 *  at append time); later sweeps push through setAffordances.
 *  `handlers.onEditResend` is the submit seam -- the id is re-read from the
 *  host dataset at SUBMIT time, so a settled edit's re-stamp keeps a live
 *  editor aimed at the new id (click-time re-derivation, like the retry
 *  chip). */
export function mountUserPromptRow(
  rowMounts: Pick<RowMounts, "mountRow" | "mountInto">,
  wire: {
    content: string;
    images?: UiImage[];
    files?: Array<{ path: string; content: string }>;
    clientMessageId?: string;
    /** Non-human provenance from the wire (cron fires ride "model"): a
     *  quiet attribution label, so a scheduled prompt never reads as
     *  human-typed. Absent = human, renders nothing. */
    origin?: string;
    queued?: boolean;
    droppedAttachments?: boolean;
  },
  handlers: {
    onFetchImage?: (entryIndex: number, imageIndex: number) => Promise<UiImage>;
    onEditResend?: (clientMessageId: string, content: string) => void;
    editAffordances: boolean;
  },
): UserPromptRow {
  // Row state -- every post-creation mutation of the old imperative row
  // has a field here, and ONLY these methods write them.
  let content = wire.content;
  let folded = content.split("\n").length > USER_PROMPT_FOLD_LINES;
  // The toggle's existence is pinned at creation (the old builder only
  // ever created it there): a settleEdit that LENGTHENS a short prompt
  // re-derives the clamp but grows no toggle, exactly like HEAD.
  const hasFoldToggle = folded;
  // Measure-then-hide (owner ruling): set when a post-paint measurement
  // says the RENDERED content fits inside the clamp -- the toggle has
  // nothing to expand, so it and the clamp drop. Layout that cannot
  // answer (the fake DOM, a host not yet in the document) leaves the
  // source-rule posture: toggle as today, clamp as today.
  let foldHidden = false;
  // Wire `queued`: the outbox persisted this message, not yet acknowledged;
  // the ack echo settles it (settleQueued).
  let queued = wire.queued === true;
  let edited = false;
  let editing = false;
  // HEAD's truthiness gate: an empty-string id is the honest "no id"
  // (no dataset stamp, no affordance) -- keep it, do NOT "clean up" to
  // !== undefined.
  const hasId = wire.clientMessageId !== undefined && wire.clientMessageId !== "";
  let affordances = handlers.editAffordances;
  let alive = true;
  // The uncontrolled textarea: captured through ONE stable ref when the
  // form enters the tree, read at submit, gone on close. `prefill` is the
  // row's text at open time (the old rowPromptText prefill).
  let areaEl: { value: string } | null = null;
  let prefill = "";
  let stripMounted = false;
  // The md host: the engine's exclusive write target, childless to the diff.
  let mdHost: HTMLElement | null = null;

  /** Paint the row's markdown through the assistant lane's own route. The
   *  SOURCE (`content`) is the only input: the rendered DOM is never read
   *  back for BYTES, so the editor prefill, the retry resend and the fold
   *  count keep seeing what the human (or the steer) actually sent. The fold
   *  measurement is the one reader of the rendered GEOMETRY (see
   *  syncFoldPosture), and it never feeds back into `content`. */
  function paintMd(): void {
    if (mdHost === null) return;
    mdHost.innerHTML = renderSessionLinkedMd(parseMarkdown(content));
  }

  /** The measure-then-hide pass, re-run after EVERY paint of a live row:
   *  the rendered content fits the clamp -> the toggle has nothing to
   *  expand, so hide it and drop the clamp (folded=false); it overflows ->
   *  today's posture, untouched. An unavailable reading (undefined, or 0 --
   *  no layout) leaves the source-line rule standing, the documented
   *  fallback. Rows that never had a toggle (source lines within the fold
   *  count) are not the ruling's subject and stay untouched. */
  function syncFoldPosture(): void {
    if (!alive || mdHost === null || !hasFoldToggle) return;
    const height = promptFoldMeasure(mdHost);
    if (height === undefined || height === 0) return;
    const fits = height <= PROMPT_CLAMP_HEIGHT_EM;
    if (fits === foldHidden) return;
    foldHidden = fits;
    // A hiding toggle leaves nothing to fold; a toggle coming back (edited
    // bytes that overflow again) re-clamps by the source rule.
    folded = fits ? false : content.split("\n").length > USER_PROMPT_FOLD_LINES;
    row.render(view());
  }

  /** Every live-row repaint: the engine write, then the fold measurement.
   *  paintMd stays the pure write -- the FIRST bind paints detached (the ref
   *  fires before the element enters its parent), so the sync belongs to the
   *  callers that paint a row already in the document (applyEdit, a
   *  lang-chunk repaint) and to the mount's tail. */
  function repaintAndMeasure(): void {
    paintMd();
    syncFoldPosture();
  }

  // ── Stable identities, created once per row: an inline arrow re-fires
  // null-then-node every render -- for the strip that re-arms a fetch, for
  // the textarea it re-prefills over typed text. ────────────────────────
  const stripRef: Ref = (el) => {
    if (el === null || stripMounted) return;
    stripMounted = true;
    mountImageStripInto(rowMounts, el as unknown as HTMLElement, wire.images!, handlers.onFetchImage);
  };
  // One collapsible box per attached file: path as summary (text node),
  // highlighted content inside (highlightedContentHtml). Lazy registry:
  // bytes the registry cannot color YET render plain and kick their chunk;
  // when it lands the box's <pre> repaints once (textContent unchanged).
  // The pre is a CHILDLESS host: the highlighted HTML is sanitizer output
  // (doctrine), and the ref is created here once, never inline.
  const attachments = (wire.files ?? []).map((f) => {
    const ref: Ref = (el) => {
      if (el === null) return;
      const pre = el as unknown as HTMLElement;
      const paint = (): void => {
        pre.innerHTML = highlightedContentHtml(f.content, f.path);
      };
      paint();
      // kickLangs no-ops when the lang is already loaded (the common eager
      // and re-open case): this costs a Map read, never a refetch.
      kickLangs(attachmentLangs(f.content, f.path), paint);
    };
    return { path: f.path, ref };
  });
  // The md host's once-per-row attach ref (assistant-row.tsx's idiom): first
  // bind wins, a `null` re-fire leaves the capture alone. Fences render
  // PLAIN first and repaint once a lang's chunk lands -- the same lazy
  // registry posture the attachment boxes take.
  const mdRef: Ref = (el) => {
    if (el === null || mdHost !== null) return;
    mdHost = el as unknown as HTMLElement;
    paintMd();
    // A lang chunk landing repaints the row: the fold measurement re-runs on
    // the new geometry (repaintAndMeasure), not on the stale one.
    kickLangs(mdFenceLangs(parseMarkdown(content)), repaintAndMeasure);
  };
  const areaRef: Ref = (el) => {
    areaEl = el as unknown as { value: string } | null;
    if (el !== null) {
      // Set ONCE, on entry -- then the human owns the value (see the
      // header's uncontrolled note). focus() rides the same moment the old
      // openEditor ended on.
      areaEl!.value = prefill;
      (el as unknown as HTMLElement).focus();
    }
  };
  const onAreaKeydown = (e: EditKey): void => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeEditor();
    }
  };

  function view() {
    return (
      <>
        <div className="bubble">
          {/* Non-human attribution: a cron fire (origin "model") or a harness
              notice must not read as human-typed. The label is the origin
              word itself -- honest for every producer, no special casing. */}
          {wire.origin !== undefined && wire.origin !== "user" ? (
            <div className="prompt-origin">{wire.origin}</div>
          ) : null}
          <div
            className={folded ? "content md-content prompt-folded" : "content md-content"}
            {...(editing ? { hidden: "" } : {})}
            ref={mdRef}
          />
          {/* The toggle rides directly under the clamped text, above the
              images and attachment boxes: it owns the prompt, not the
              boxes below it. The measurement may hide it (and the clamp
              with it): a row whose rendered content fits has nothing to
              expand. */}
          {hasFoldToggle && !foldHidden ? (
            <button
              type="button"
              className="user-fold-toggle"
              aria-expanded={folded ? "false" : "true"}
              aria-label={folded ? "Expand full prompt" : "Collapse full prompt"}
              onClick={onToggleFold}
            >
              {ICON_CHEVRON_FOLD}
            </button>
          ) : null}
          {/* The strip host: childless to the row diff; its mount was (or
              will be) armed by the once-per-row ref. */}
          {wire.images && wire.images.length > 0 ? (
            <div className="message-images" ref={stripRef} />
          ) : null}
          {attachments.map((a, i) => (
            <details key={i} className="attachment-box">
              {/* Path neutralized, escaping left to the text node (doctrine
                  as rows/system-row.tsx). HEAD: sanitize(path) inside
                  innerHTML -- sanitize = escapeHtml(spoofSafe(x)) and the
                  parser decoded entities back, so HEAD's DOM text WAS
                  spoofSafe(path), bidi/zero-width shown as inert [U+XXXX]
                  tokens. A plain text child skips the parser, so it must
                  call spoofSafe itself or a crafted filename
                  (report<U+202E>gpj.exe) reorders visually again. Do not
                  re-drop this call. */}
              <summary>{spoofSafe(a.path)}</summary>
              <pre className="attachment-content" ref={a.ref} />
            </details>
          ))}
          {queued ? (
            <div className="queued-note">
              {wire.droppedAttachments
                ? "Queued for reconnect -- attachments were not kept; re-attach after reconnect."
                : "Queued for reconnect."}
            </div>
          ) : null}
          {edited ? <span className="edited-marker">(edited)</span> : null}
        </div>
        {/* Pencil then form: the old syncPencil appended the button at
            creation and openEditor appended the form after it -- the same
            child order, patched not appended. */}
        {affordances && hasId ? (
          <button
            type="button"
            className="edit-resend"
            title="Edit and resend this prompt"
            aria-label="Edit and resend this prompt"
            onClick={openEditor}
          >
            {ICON_PENCIL}
          </button>
        ) : null}
        {editing ? (
          <div className="edit-form">
            <textarea
              className="edit-input"
              rows={Math.min(12, Math.max(2, prefill.split("\n").length + 1))}
              aria-label="Edit and resend this prompt"
              ref={areaRef}
              onKeyDown={onAreaKeydown}
            />
            <button type="button" className="edit-save" onClick={submitEdit}>
              Resend
            </button>
            <button type="button" className="edit-cancel" onClick={closeEditor}>
              Cancel
            </button>
          </div>
        ) : null}
      </>
    );
  }

  function setFolded(next: boolean): void {
    if (!alive || next === folded) return;
    folded = next;
    row.render(view());
  }
  function onToggleFold(): void {
    // Click routes through the host->controller table, the same door
    // revealMatch uses: one route for every fold word, manager-agnostic --
    // a row spliced in from a lazy-history page answers exactly like a
    // live one.
    userPromptRowFor(row.host)?.setFolded(!folded);
  }
  function settleQueued(): void {
    if (!alive || !queued) return;
    queued = false;
    // Host class: message-list reads `queued` through rows() selectors --
    // it rides the host, which the diff never touches, so the controller
    // stamps it with the state it owns.
    row.host.classList.remove("queued");
    row.render(view());
  }
  function setAffordances(on: boolean): void {
    if (!alive || on === affordances) return;
    affordances = on;
    row.render(view());
  }
  function openEditor(): void {
    if (!alive || editing) return;
    prefill = content;
    editing = true;
    row.host.classList.add("editing");
    row.render(view());
  }
  function closeEditor(): void {
    if (!alive || !editing) return;
    editing = false;
    row.host.classList.remove("editing");
    row.render(view());
  }
  function submitEdit(): void {
    if (!alive) return;
    // Read the text FIRST (the old order), then close, then speak -- and
    // the id is re-read at submit time from the host dataset, so a
    // settleEdit re-stamp between open and Enter addresses the live id.
    const text = areaEl?.value ?? "";
    closeEditor();
    if (text.trim() === "") return;
    handlers.onEditResend?.(row.host.dataset.clientMessageId as string, text);
  }
  function applyEdit(next: string): void {
    if (!alive) return;
    content = next;
    folded = next.split("\n").length > USER_PROMPT_FOLD_LINES;
    // New bytes, new fit question: a hidden posture was a verdict on the OLD
    // render. Reset it so an unavailable measurement below cannot strand a
    // freshly-clamped row without its toggle; repaintAndMeasure re-asks
    // after the paint.
    foldHidden = false;
    edited = true;
    // The engine's bytes follow the SOURCE; the host is childless to the diff,
    // so this is the only route by which new content reaches the DOM.
    repaintAndMeasure();
    if (editing) {
      editing = false;
      row.host.classList.remove("editing");
    }
    row.render(view());
  }

  const row = rowMounts.mountRow({
    className: queued ? "message user queued" : "message user",
    // The row's identity: the ONLY thing an edit/resend addresses. Its
    // absence (a CLI turn, a pre-feature log) is the honest "no
    // affordance". Stamped before the append (row-mount.ts dataset); the
    // truthiness gate is HEAD's: "" carries no identity.
    ...(wire.clientMessageId ? { dataset: { "data-client-message-id": wire.clientMessageId } } : {}),
    node: view(),
  });
  // Dead rows ignore words: cut paths and clear() routinely leave a held
  // controller behind, and that is not an error worth a warn.
  row.setTeardown(() => {
    alive = false;
  });
  const ctl: UserPromptRow = {
    host: row.host,
    get source() {
      return content;
    },
    setFolded,
    isFolded: () => folded,
    settleQueued,
    setAffordances,
    closeEditor,
    applyEdit,
  };
  // Register the routing in the same synchronous tick as the mount, before
  // any caller (or click) can reach the host: revealMatch and the toggle
  // find the row through the module table, not through this manager.
  promptControllers.set(row.host, ctl);
  // The bind ref fired detached (a ref runs before the element enters its
  // parent), so the first reading that can see layout is the mount's tail:
  // the host is in the document now, and this still runs before the
  // browser's next paint -- a hiding verdict costs no flash.
  syncFoldPosture();
  // A mirror-mounted row (lazy history) renders into a detached scratch and
  // is spliced into the live container AFTER this returns, so its first
  // real answer can only come after the task: the frame-later re-check
  // (message-list's streaming idiom). Absent raf -- the fake DOM -- the
  // source-rule posture stands.
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncFoldPosture);
  return ctl;
}
