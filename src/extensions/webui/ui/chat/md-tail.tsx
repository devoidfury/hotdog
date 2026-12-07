/// <reference lib="dom" />
// The streaming md tail: everything the message-list engine has NOT yet
// committed to canonical ownership. A streaming frame's DOM bill is meant to
// be one text patch, but updateMdDom's engine route rebuilds every unstable
// block through a wrapper-div innerHTML parse (~10 DOM ops per block per
// frame). MdTail keeps the unstable suffix in a JSX mount: stable-prefix
// blocks are engine-owned nodes (data-block-index stamped, BEFORE the
// wrapper); the tail [liveCount, total) renders as keyed JSX (key = absolute
// block index) into a trailing div.md-tail. A growing paragraph then costs
// one DomText.data write per frame plus the parse-free keyed patch.
//
// Tail membership is CONSERVATIVE: tailJsxSafe rejects exactly what the
// engine does specially and this runtime cannot mirror -- tables (engine
// layout), code fences a LOADED tokenizer colors (registryFenceHtml's tok-
// spans; plain fences stay in the tail), file: links and bare "file:" text
// (the engine's opener routing owns those; the JSX runtime would silently
// drop a file: href), and links/images whose scheme gate would render
// differently between the engine's policy (file-links' widened set +
// md-parser's image gate) and the JSX runtime's. A rejected region falls
// back to the engine route: HEAD's exact per-frame churn, accepted cost.
//
// Canonicalization: committed rows must wear the engine's bytes, because
// styles.css and the row pins read .md-content's children. flushToEngine
// (finalize) unmounts the tail, engine-appends [liveCount, total) stamped,
// and the committed host is byte-identical to a no-tail paint.
// resetFullPaint marks an external full-HTML repaint (kickFences landing,
// handleThinking, handleAssistantMessage) as fully engine-owned -- and drops
// the mount stranded by the innerHTML wipe (the Mounted outlives its nodes;
// unmount() takes its entries down so nothing speaks to the orphan tree).

import { jsx, mount, type DomNode, type JsxChild, type Mounted } from "@utils/jsx";
import { isSafeUrl } from "@utils/html.ts";
import { spoofSafe } from "@utils/spoof.ts";
import type { FeedResult, MdBlock, MdDocument, MdInline } from "@utils/md-parser.ts";
import { getTokenizer } from "@utils/syntax/index.ts";
import { renderSessionLinkedBlocks } from "./session-links.ts";
import { mdFenceLang } from "./md-fences.ts";

// Scheme mirrors for the tail gate (policy lives at the call site; html.ts
// owns the strip+check). Links: file-links' FILE_LINK_SCHEMES minus "file"
// -- file: ALWAYS takes the engine route (click routing), so the tail only
// ever renders the shared http/https/mailto anchors; anything else
// (javascript:, tel:, blob:, ...) defers to the engine's plain-text
// fallback for byte parity. Images: the engine's gate verbatim -- http/
// https plus script-free raster data: URIs.
const TAIL_LINK_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"]);
const TAIL_IMAGE_GATE = {
  allowedSchemes: new Set(["http", "https"]),
  allowDataImage: /^data:image\/(png|jpe?g|gif|webp)(;|$)/i,
};

function tailLinkOk(url: string): boolean {
  return !url.startsWith("file:") && isSafeUrl(url, { allowedSchemes: TAIL_LINK_SCHEMES });
}

/** Would this inline region render byte-identically through JSX? Anything
 *  the engine rewrites or colors (or that differs between the two url
 *  gates) sends the whole tail region to the engine route. */
function tailJsxSafe(blocks: readonly MdBlock[]): boolean {
  for (const b of blocks) {
    if (!blockJsxSafe(b)) return false;
  }
  return true;
}

function blockJsxSafe(b: MdBlock): boolean {
  switch (b.type) {
    case "table":
      return false;
    case "code_block": {
      // A loaded tokenizer colors this fence (engine tok- spans); a plain
      // one (no word, unknown word, chunk not landed) is pure text.
      const lang = mdFenceLang(b.language);
      return !(lang !== undefined && getTokenizer(lang) !== undefined);
    }
    case "blockquote":
      return tailJsxSafe(b.children);
    case "heading":
    case "paragraph":
      return inlinesJsxSafe(b.children);
    case "list":
      return b.items.every((item) => inlinesJsxSafe(item.children));
    case "horizontal_rule":
      return true;
  }
}

function inlinesJsxSafe(nodes: readonly MdInline[]): boolean {
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        // The engine linkifies bare file URLs and session routes in prose
        // (JSX cannot); conservative substring reject -- both are rare in
        // streaming text and the fallback path costs nothing it did not
        // already pay at HEAD.
        if (n.content.includes("file:") || n.content.includes("#/session/")) return false;
        break;
      case "bold":
      case "italic":
      case "strikethrough":
        if (!inlinesJsxSafe(n.children)) return false;
        break;
      case "inline_code":
        break; // engine never linkifies code
      case "link":
        if (!tailLinkOk(n.url)) return false;
        break;
      case "image":
        if (!isSafeUrl(n.url, TAIL_IMAGE_GATE)) return false;
        break;
    }
  }
  return true;
}

// ── JSX mirror of md-parser's blockToHtml/inlineToHtml ──────────────────────
// Byte-shape parity is the contract: the engine escapes via
// escapeHtml(spoofSafe(x)); JSX text nodes are RAW, so every wire byte rides
// spoofSafe() here (bidi tokens and all) and the runtime's own url gate
// re-checks href/src. Block keys are absolute md-host indices (removal and
// promotion keep matching-kind nodes alive across frames).

function inlines(nodes: readonly MdInline[]): JsxChild[] {
  return nodes.map(inline);
}

function inline(n: MdInline): JsxChild {
  switch (n.type) {
    case "text":
      return spoofSafe(n.content);
    case "bold":
      return <strong>{inlines(n.children)}</strong>;
    case "italic":
      return <em>{inlines(n.children)}</em>;
    case "strikethrough":
      return <del>{inlines(n.children)}</del>;
    case "inline_code":
      return <code className="inline-code">{spoofSafe(n.content)}</code>;
    case "link":
      return (
        <a href={spoofSafe(n.url)} target="_blank" rel="noopener noreferrer">
          {inlines(n.children)}
        </a>
      );
    case "image":
      return <img src={spoofSafe(n.url)} alt={spoofSafe(n.alt)} />;
  }
}

function blockJsx(b: MdBlock, key?: number): JsxChild {
  switch (b.type) {
    case "heading": {
      // Factory call for the dynamic tag: a wide string never hits the
      // intrinsic index signature, and a 6-way switch is pure noise.
      return jsx(`h${b.level}`, { children: inlines(b.children) }, key ?? null);
    }
    case "paragraph":
      return <p key={key}>{inlines(b.children)}</p>;
    case "code_block":
      // Reachable only while the fence renders PLAIN (the gate colors nothing).
      return (
        <pre
          key={key}
          className={b.language ? `code-block lang-${spoofSafe(b.language)}` : "code-block"}
        >
          <code>{spoofSafe(b.content)}</code>
        </pre>
      );
    case "list": {
      const items = b.items.map((item) => <li>{inlines(item.children)}</li>);
      // start only when a numbered list does not start at 1 (engine rule).
      return b.ordered ? (
        <ol key={key} start={b.start !== 1 ? b.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "blockquote":
      // Inner blocks are positional (keyed entries live at the tail level).
      return <blockquote key={key}>{b.children.map((c) => blockJsx(c))}</blockquote>;
    case "horizontal_rule":
      return <hr key={key} />;
    case "table":
      return null; // tailJsxSafe never lets a table into the tail
  }
}

function tailView(blocks: readonly MdBlock[], start: number): JsxChild {
  return blocks.map((b, i) => blockJsx(b, start + i));
}

export class MdTail {
  /** Leading blocks the engine owns (stamped, before the wrapper). */
  #live = 0;
  #wrapper: HTMLElement | null = null;
  #mounted: Mounted | null = null;

  /** Debug/test view of the engine-owned leading count. */
  get liveCount(): number {
    return this.#live;
  }

  /**
   * Apply one streaming feed result. Removals and promotions hand block
   * ranges to the engine (querySelector only ever finds stamped engine
   * nodes; mount nodes never wear data-block-index); the remaining suffix
   * lives in the keyed JSX tail.
   */
  apply(div: HTMLElement, result: FeedResult): void {
    const { tree, stableFrom } = result;
    const total = tree.children.length;

    // Shrink below engine ownership (an unclosed fence re-parsing, a block
    // merging away): drop the stale engine nodes first.
    const s = Math.min(stableFrom, this.#live);
    if (s < this.#live) {
      for (let i = s; i < this.#live; i++) {
        div.querySelector(`[data-block-index="${i}"]`)?.remove();
      }
      this.#live = s;
    }

    // The parser declared blocks [0, stableFrom) stable that the tail still
    // owns: commit them to the engine (killTail + stamped append). stableFrom
    // <= total always, so the clamp is belt-and-braces.
    if (stableFrom > this.#live) {
      this.killTail();
      const to = Math.min(stableFrom, total);
      if (to > this.#live) this.engineAppend(div, tree, this.#live, to);
      this.#live = to;
    }

    if (total > this.#live) {
      const region = tree.children.slice(this.#live);
      if (tailJsxSafe(region)) {
        const wrapper = this.ensureWrapper(div);
        const view = tailView(region, this.#live);
        // Real HTMLElements satisfy the mount's structural DomNode surface
        // (the row-mount.ts cast precedent).
        if (this.#mounted) this.#mounted.render(view);
        else this.#mounted = mount(view, wrapper as unknown as DomNode);
      } else {
        // Engine fallback: HEAD's whole-region rebuild per frame.
        this.killTail();
        this.engineAppend(div, tree, this.#live, total);
        this.#live = total;
      }
    } else if (this.#mounted) {
      // The tree shrank to (or below) engine ownership: the tail's blocks no
      // longer exist; stale keyed nodes must not linger in the wrapper.
      this.killTail();
    }
  }

  /** Commit canonicalization: the whole host becomes engine-owned, stamped,
   *  in canonical bytes (what a no-tail full paint would have written).
   *  Called at finalize; committed rows must not keep the .md-tail wrapper. */
  flushToEngine(div: HTMLElement, tree: MdDocument): void {
    this.killTail();
    if (tree.children.length > this.#live) {
      this.engineAppend(div, tree, this.#live, tree.children.length);
    }
    this.#live = tree.children.length;
  }

  /** Mark a full external repaint (innerHTML wipe + optional stamp loop by
   *  the caller) as engine-owned: drops the mount the wipe stranded -- the
   *  wrapper node itself is gone with the wipe, its Mounted is not. */
  resetFullPaint(_div: HTMLElement, tree: MdDocument): void {
    this.#mounted?.unmount();
    this.#mounted = null;
    this.#wrapper = null;
    this.#live = tree.children.length;
  }

  /** Tear the tail down WITHOUT touching engine nodes. */
  killTail(): void {
    this.#mounted?.unmount();
    this.#mounted = null;
    this.#wrapper?.remove();
    this.#wrapper = null;
  }

  /** Trailing anchor child. mount() requires an EMPTY container, so a fresh
   *  tail always gets a fresh wrapper (killTail removes the old one). */
  ensureWrapper(div: HTMLElement): HTMLElement {
    if (this.#wrapper) return this.#wrapper;
    const wrapper = document.createElement("div");
    wrapper.className = "md-tail";
    div.appendChild(wrapper);
    this.#wrapper = wrapper;
    return wrapper;
  }

  /** Engine append [from, to) through the file-linked route, stamped with
   *  absolute indices, kept BEFORE the tail anchor (wrapper null -> plain
   *  append; every caller here has already killTailed, the insert is the
   *  invariant kept cheap). */
  engineAppend(div: HTMLElement, tree: MdDocument, from: number, to: number): void {
    const html = renderSessionLinkedBlocks(tree, from, to);
    const fragment = document.createDocumentFragment();
    const parser = document.createElement("div");
    parser.innerHTML = html;
    while (parser.firstChild) fragment.appendChild(parser.firstChild);
    const kids = fragment.children;
    for (let i = 0; i < kids.length; i++) {
      (kids[i] as HTMLElement).dataset.blockIndex = String(from + i);
    }
    div.insertBefore(fragment, this.#wrapper);
  }
}

// One tail per md host, side-channel like mdTrees: the host element is the
// identity (rows are mounted fresh per message; thinking blocks live until
// finalize and are dropped/recreated with their div).
const tails = new WeakMap<HTMLElement, MdTail>();

export function mdTailFor(div: HTMLElement): MdTail {
  let tail = tails.get(div);
  if (tail === undefined) {
    tail = new MdTail();
    tails.set(div, tail);
  }
  return tail;
}
