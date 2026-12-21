/// <reference lib="dom" />
// The cron panel: an overlay dialog (the settings-viewer idiom) listing the
// workspace's scheduled tasks -- name, expression, session, next fire, last
// dispatch, prompt -- with a per-row delete and an inline add form. The fire
// stamps arrive PRE-FORMATTED from the server (host wall clock): the browser
// must not re-derive them in its own timezone.
//
// Every value is a plain-text JSX child (the runtime escapes text), and the
// server's refusal text renders VERBATIM: this layer adds no prose of its own.

import type { Ref } from "@utils/jsx";
import { IconReload } from "../icons.tsx";
import { Combobox } from "../combobox.tsx";
import { cronAtom, setCronProfile, setCronOnce, CRON_DEFAULT_PROFILE_LABEL } from "./cron.ts";
import type { CronTaskWire } from "@extensions/websocket/protocol.ts";

export interface CronPanelProps {
  tasks: CronTaskWire[] | null;
  /** Worker profile names from the daemon's profiles frame (the combobox). */
  profiles: string[];
  pending: boolean;
  error: string | null;
  adding: boolean;
  rootRef: Ref;
  onClose: () => void;
  onRefresh: () => void;
  onAdding: (open: boolean) => void;
  onDelete: (name: string) => void;
  onAdd: (name: string, expr: string, prompt: string, profile: string | undefined, recurring: boolean) => void;
}

export function CronPanel({
  tasks,
  profiles,
  pending,
  error,
  adding,
  rootRef,
  onClose,
  onRefresh,
  onAdding,
  onDelete,
  onAdd,
}: CronPanelProps) {
  return (
    <div
      id="cron-view"
      className="cron-view"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cron-view-title"
      tabindex={-1}
      ref={rootRef}
      onKeydown={(e: KeyboardEvent) => {
        // Escape retreats in stages: an open add form closes first, only then
        // does the dialog (the settings-viewer's collapse-before-you-close).
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (adding) onAdding(false);
        else onClose();
      }}
    >
      <div className="settings-view-header">
        <h2 id="cron-view-title">Cron</h2>
        <button
          type="button"
          className="icon-btn file-reload-btn"
          title="Re-read the task store"
          aria-label="Refresh"
          disabled={pending}
          onClick={onRefresh}
        >
          <IconReload className="file-reload-glyph" />
        </button>
        <button type="button" className="settings-btn" disabled={pending} onClick={() => onAdding(!adding)}>
          {adding ? "Cancel" : "Add"}
        </button>
        <button type="button" className="settings-btn settings-close" title="Close (Esc)" aria-label="Close cron" onClick={onClose}>
          ✕
        </button>
      </div>

      {error !== null ? (
        <div className="cron-error" role="alert">
          {error}
        </div>
      ) : null}

      {adding ? (
        <form
          className="cron-add"
          onSubmit={(e: Event) => {
            e.preventDefault();
            // currentTarget is the form in a browser; the test DOM leaves it
            // unset, so the target (the form itself) is the fallback.
            const form = ((e as { currentTarget?: unknown }).currentTarget ??
              (e as { target?: unknown }).target) as HTMLFormElement | null;
            if (!form) return;
            const get = (n: string): string =>
              (form.querySelector(`[name="${n}"]`) as unknown as { value?: string } | null)?.value ?? "";
            const name = get("name").trim();
            const expr = get("expr").trim();
            const prompt = get("prompt").trim();
            // The profile rides the panel atom, not a form field: the
            // combobox trigger is a button, so the form's value grammar does
            // not reach it. The placeholder label maps back to no profile.
            // The "fires once" pick rides the atom too (like the profile).
            const profile = cronAtom().profile;
            if (!name || !expr || !prompt) return;
            onAdd(name, expr, prompt, profile === CRON_DEFAULT_PROFILE_LABEL ? undefined : profile, !cronAtom().once);
          }}
        >
          <input name="name" type="text" placeholder="name" aria-label="Task name" />
          <input name="expr" type="text" placeholder="0 9 * * *" aria-label="Cron expression" />
          <textarea name="prompt" rows={3} placeholder="prompt" aria-label="Prompt" className="cron-add-prompt" />
          <div className="cron-add-foot">
            <Combobox
              id="cron-profile-select"
              label="Worker profile"
              value={cronAtom().profile}
              options={[CRON_DEFAULT_PROFILE_LABEL, ...profiles]}
              onSelect={setCronProfile}
            />
            <label className="cron-once">
              <input
                type="checkbox"
                className="cron-once-box"
                checked={cronAtom().once}
                aria-label="Fires once"
                onChange={(e: Event) =>
                  setCronOnce(((e as { target?: unknown }).target as HTMLInputElement | null)?.checked === true)
                }
              />
              once
            </label>
            <button type="submit" className="settings-btn" disabled={pending}>
              Schedule
            </button>
          </div>
        </form>
      ) : null}

      {tasks === null ? (
        <div className="settings-pending">Reading scheduled tasks...</div>
      ) : tasks.length === 0 ? (
        <div className="settings-pending">No scheduled tasks.</div>
      ) : (
        <ul className="cron-list">
          {tasks.map((t) => (
            <li className="cron-row" key={t.id} data-name={t.id}>
              <span className="cron-name">{t.id}</span>
              <span className="cron-expr">{t.expr}</span>
              <span className="cron-kind">{t.recurring ? "recurring" : "one-shot"}</span>
              <span className="cron-next">next {t.nextFire}</span>
              <span className="cron-last">last {t.lastDispatch}</span>
              <span className="cron-profile">profile {t.profile ?? CRON_DEFAULT_PROFILE_LABEL}</span>
              <span className="cron-lastrun">
                {/* The stamp rides the wire pre-formatted from the host clock
                    (CronLastRunWire.at, same format as nextFire/lastDispatch):
                    the browser must not re-derive it in its own timezone. */}
                {t.lastRun === null || t.lastRun === undefined
                  ? "last-run never"
                  : t.lastRun.ok
                    ? `last-run ok ${t.lastRun.at}`
                    : `last-run FAIL ${t.lastRun.at} ${t.lastRun.error ?? ""}`.trimEnd()}
              </span>
              <span className="cron-prompt" title={t.prompt}>{t.prompt}</span>
              <button
                type="button"
                className="settings-btn cron-delete"
                disabled={pending}
                aria-label={`Delete ${t.id}`}
                onClick={() => onDelete(t.id)}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
