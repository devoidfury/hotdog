/// <reference lib="dom" />
// Question row (S2C question): one mount tree per `.message.question` host.
// The HOST carries `message question` only (row-mount.ts): `answered` rides
// the CARD inside the tree, where HEAD put it -- host attributes are
// message-list's, card classes are the tree's.
//
// Every post-creation mutation of HEAD's card is state on this controller,
// because the diff owns the nodes inside the host:
//   selection -- HEAD's classList.toggle("selected", b === btn) sweep is
//                `selected`, an OPTION INDEX not the string: HEAD toggled
//                by element identity, so duplicate option strings light
//                only the clicked button -- an index keeps a parity that a
//                value-equal prop cannot.
//   errors    -- per-item errEl.textContent writes become one render of the
//                errors array after validate.
//   answered  -- HEAD's markQuestionAnswered (card class + disabled loop +
//                appended summary) is one render: className, conditional
//                disabled props, the q-answers slot.
// Any classList/querySelector WRITE into this tree from message-list is a
// defect: the next render owns those nodes.
//
// THE CONTROLS ARE UNCONTROLLED: no `value`/`checked` prop anywhere. The
// free-text inputs belong to the human from the first keystroke; a later
// re-render (failed validation, answered flip) must not overwrite what was
// typed. The one surviving imperative `.value` write is HEAD's -- option
// click clears the free-text box (`textEl.value = ""`) -- through the
// once-per-row ref on explicit human click, never a render path. Every ref
// and handler is created ONCE per row: an inline arrow re-fires
// null-then-node and rebinds listeners on every render.
//
// Cross-card routing: handleQuestionAnswered (multi-tab sync) locks every
// UNANSWERED card -- HEAD's container-wide querySelectorAll sweep is now a
// rows() scan plus this module's host->controller WeakMap: the lazy-history
// mirror mounts cards with its OWN manager and splices hosts into the live
// container, so a per-instance table cannot answer for them. Keys are host
// elements: entries die with the host, no prune obligation. Read-only
// cards are NOT registered -- HEAD's `.question-card` selector never
// matched them (they carry no card), and the sweep must keep skipping them.
//
// Security provenance: interactive labels, prompts, answers and errors are
// TEXT CHILDREN, raw -- HEAD wrote them via textContent; adding spoofSafe
// here would change visible bytes. The one spoofSafe site is the read-only
// render, whose HEAD path was sanitize() + innerHTML (parser decode,
// net-net spoofSafe). Swap either side: wrong bytes or re-exposed bidi
// spoofing. Escaping is the text node's job; neutralizing is not.

import { spoofSafe } from "@utils/spoof.ts";
import { resolveQuestionAnswer } from "../../utils.ts";
import type { Ref } from "@utils/jsx";
import type { RowMounts } from "../row-mount.ts";
import type { NormalizedQuestion } from "../message-list.ts";

/** What a live question card answers to. Everything else -- selection,
 *  errors, the free-text boxes -- is driven by the human inside the tree. */
export interface QuestionRow {
  readonly host: HTMLElement;
  /** handleQuestionAnswered's word: lock the card and show the answers.
   *  Silent when already answered (HEAD's `:not(.answered)` + the class
   *  guard) and silent once the row is unmounted. */
  markAnswered(answers: Record<string, string>): void;
}

// Host -> controller routing, at MODULE scope: the sweep must reach rows
// the lazy-history mirror mounted, and that manager is discarded after the
// splice.
const questionControllers = new WeakMap<HTMLElement, QuestionRow>();

/** The controller that speaks for a mounted question host -- whoever
 *  mounted it: the live manager, a lazy-history mirror, a cold replay.
 *  Undefined for read-only cards (no card, nothing to lock). */
export function questionRowFor(host: HTMLElement): QuestionRow | undefined {
  return questionControllers.get(host);
}

/** Mount one question row and hand back its controller. Read-only display
 *  when `readOnly` (worker view -- the delegating manager owns the answer)
 *  or no answer callback (cold log replay) -- HEAD's gate
 *  (`!onQuestionAnswer || questionReadOnly`). `wire` never changes after
 *  mount: one question message, one card. */
export function mountQuestionRow(
  rowMounts: Pick<RowMounts, "mountRow">,
  wire: {
    questions: NormalizedQuestion[];
    readOnly: boolean;
    onAnswer?: (answers: Record<string, string>) => void;
  },
): QuestionRow {
  const interactive = wire.readOnly !== true && wire.onAnswer !== undefined;
  let alive = true;
  // Answered posture: the class, the disabled controls, the summary line.
  let answered = false;
  let answeredLine = "";
  // Per-question validation errors ("" until a failed submit -- HEAD kept
  // the div empty and wrote textContent on validate).
  let errors: string[] = wire.questions.map(() => "");

  // Per-question state + the STABLE identities the tree references. Built
  // once, in wire order; the closures mutate THIS object (one shared
  // identity -- a spread copy here would strand every write) and never
  // change identity across renders.
  interface QState {
    q: NormalizedQuestion;
    // Default preselect exactly like HEAD: only a default that is one of
    // the options lights a button (null index = nothing selected).
    selected: number | null;
    inputEl: HTMLInputElement | null;
    inputRef: Ref;
    optClicks: Array<() => void>;
    onInput: () => void;
  }
  const qs: QState[] = wire.questions.map((q) => {
    const p: QState = {
      q,
      selected: q.default !== undefined && q.options.includes(q.default) ? q.options.indexOf(q.default) : null,
      inputEl: null,
      inputRef: () => {},
      optClicks: [],
      onInput: () => {},
    };
    // Once-per-row ref: captures the uncontrolled input; nothing imperative
    // here -- HEAD grew q-text with no value too.
    p.inputRef = (el) => {
      p.inputEl = el === null ? null : (el as unknown as HTMLInputElement);
    };
    // Option click selects (no deselect -- HEAD's toggle(b===btn) kept the
    // selection) and clears the free-text box: the ONE imperative .value
    // write, human-gesture-triggered, via the captured ref.
    p.optClicks = q.options.map((_, oi) => (): void => {
      if (!alive || answered) return;
      p.selected = oi;
      if (p.inputEl) p.inputEl.value = ""; // HEAD's clear (see above)
      row.render(view());
    });
    p.onInput = (): void => {
      if (!alive || answered) return;
      // HEAD: typing clears the selection only when the text is not
      // whitespace-only; whitespace keeps the selection alive.
      if (p.selected !== null && (p.inputEl?.value.trim() ?? "") !== "") {
        p.selected = null;
        row.render(view());
      }
    };
    return p;
  });

  const onSubmit = (): void => {
    if (!alive || answered) return;
    const next: string[] = [];
    const out: Record<string, string> = {};
    let ok = true;
    qs.forEach((p, i) => {
      // Read the LIVE input value at submit (HEAD read textEl.value too);
      // the selection comes from row state.
      const { value, error } = resolveQuestionAnswer(p.q, {
        text: p.inputEl?.value ?? "",
        selectedOption: p.selected === null ? null : p.q.options[p.selected] ?? null,
      });
      next[i] = error ?? "";
      if (error) ok = false;
      else out[p.q.key] = value;
    });
    errors = next;
    if (!ok) {
      row.render(view()); // HEAD wrote each errEl as the loop ran; same result
      return;
    }
    wire.onAnswer!(out);
    markAnswered(out);
  };

  function markAnswered(answers: Record<string, string>): void {
    if (!alive || answered) return;
    answered = true;
    // HEAD's summary, textContent-injected: raw, no escaping wanted.
    const parts = Object.entries(answers).map(([k, v]) => `${k}: ${v || "(empty)"}`);
    answeredLine = `Answered \u2014 ${parts.join("; ")}`;
    row.render(view());
  }

  function view() {
    if (!interactive) {
      // HEAD's innerHTML static display: header (the worker's "who answers
      // this" line) then sanitized prompt/option lines; sanitize() +
      // innerHTML decoded back to spoofSafe(text), so spoofSafe children
      // reproduce it byte-for-byte (two-space bullet prefix included).
      return (
        <div className="bubble">
          <div className="content">
            <strong>
              {wire.readOnly
                ? "Question -- asked the delegating manager, awaiting answer:"
                : "Question:"}
            </strong>
            <br />
            {wire.questions.map((q) => [
              spoofSafe(q.prompt),
              <br />,
              ...q.options.map((opt) => [`  \u2022 ${spoofSafe(opt)}`, <br />]),
            ])}
          </div>
        </div>
      );
    }
    return (
      <div className="bubble">
        <div className="content">
          <div className={answered ? "question-card answered" : "question-card"}>
            {qs.map((p, i) => (
              <div className="q-item">
                <div className="q-prompt">
                  {p.q.prompt + (p.q.required !== false ? " *" : " (optional)")}
                </div>
                <div className="q-options">
                  {p.q.options.map((opt, oi) => (
                    <button
                      type="button"
                      className={p.selected === oi ? "q-option selected" : "q-option"}
                      {...(answered ? { disabled: "" } : {})}
                      onClick={p.optClicks[oi]}
                    >
                      {opt}
                    </button>
                  ))}
                  {p.q.allowOther !== false ? (
                    <input
                      type="text"
                      className="q-text"
                      placeholder={p.q.default ? `default: ${p.q.default}` : "Your answer\u2026"}
                      {...(answered ? { disabled: "" } : {})}
                      ref={p.inputRef}
                      onInput={p.onInput}
                    />
                  ) : null}
                </div>
                <div className="q-error">{errors[i]}</div>
              </div>
            ))}
            <button
              type="button"
              className="q-submit"
              {...(answered ? { disabled: "" } : {})}
              onClick={onSubmit}
            >
              Submit answers
            </button>
            {answered ? <div className="q-answers">{answeredLine}</div> : null}
          </div>
        </div>
      </div>
    );
  }

  const row = rowMounts.mountRow({ className: "message question", node: view() });
  // Dead rows ignore words: a cut or clear can leave a held controller
  // behind, and a late handleQuestionAnswered for it is not an error worth
  // a warn.
  row.setTeardown(() => {
    alive = false;
  });
  const ctl: QuestionRow = { host: row.host, markAnswered };
  // Register in the same synchronous tick as the mount (user-prompt's
  // shape), and only for interactive cards: HEAD's sweep selector was
  // `.question-card`, which a read-only row never carried.
  if (interactive) questionControllers.set(row.host, ctl);
  return ctl;
}
