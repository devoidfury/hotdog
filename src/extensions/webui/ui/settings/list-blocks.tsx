/// <reference lib="dom" />
// List blocks: the arrayChrome rendering. splitListBlocks partitions a row
// list into list blocks (a chrome row plus its DIRECT element rows) and plain
// rows; ListAwareRows renders them (a category group, a provider card's
// fields).
//
// The panel.tsx <-> list-blocks.tsx ESM cycle is safe: every cross-reference
// is a function declaration or a type, read lazily inside a render body,
// never at module-evaluation time.

import type { ConfigKeyEntryWire } from "@extensions/websocket/protocol.ts";
import { SettingsRow, friendlyLabel, sourceBadges, type RowUI } from "./panel.tsx";

// ── List blocks (arrayChrome rows render as ONE list) ───────────────────────
// The chrome row IS the array field's header: label + description + its
// attested badges + an element-count summary derived from the SHIPPED element
// rows -- NEVER a flattened dump of the array value. Below it: one element
// row per shipped index, each rendered through the UNTOUCHED SettingsControl
// machinery (stepper, enum dropdown, writeOnly REPLACE, seed formatter --
// seeds never re-route through displayConfigValue) with a trailing one-click
// x. The ONE "+ add" affordance lives ON THE HEADER: the server always ships
// the chrome row ahead of its elements, so a truncated snapshot (row cap) can
// never strand the add from its array. An empty chrome array (or a
// schema-declared list the file omits) renders header + add with ZERO element
// rows -- no phantom inputs.

const ELEMENT_CHILD = /^(.*)\[(\d+)\]$/;

/** One render block: a chrome'd list (chrome row + its DIRECT element rows,
 *  shipped order kept) or a plain row. */
export type ListBlockPart =
  | { kind: "list"; chrome: ConfigKeyEntryWire; elements: ConfigKeyEntryWire[] }
  | { kind: "row"; row: ConfigKeyEntryWire };

/** Partition a row list into chrome'd list blocks and plain rows. An element
 *  row (key === chromeKey + "[i]" -- DIRECT children only, one trailing
 *  index) belongs to its chrome row wherever it ships; every other row stays
 *  flat. A chrome row whose elements are absent is an empty/omitted list
 *  (header + add only). Nothing is dropped: every shipped row lands in
 *  exactly one part. */
export function splitListBlocks(rows: ConfigKeyEntryWire[]): ListBlockPart[] {
  const elementsBy = new Map<string, ConfigKeyEntryWire[]>();
  for (const r of rows) if (r.arrayChrome === true) elementsBy.set(r.key, []);
  const claimed = new Set<string>();
  for (const r of rows) {
    if (r.arrayChrome === true) continue;
    const m = ELEMENT_CHILD.exec(r.key);
    const els = m !== null ? elementsBy.get(m[1]!) : undefined;
    if (els !== undefined) {
      els.push(r);
      claimed.add(r.key);
    }
  }
  const parts: ListBlockPart[] = [];
  for (const r of rows) {
    if (claimed.has(r.key)) continue;
    const els = elementsBy.get(r.key);
    parts.push(els !== undefined ? { kind: "list", chrome: r, elements: els } : { kind: "row", row: r });
  }
  return parts;
}

/** Is `key` a DIRECT element row of some chrome'd array in `context` (the
 *  full group, so search subsets still address their x)? */
export function isChromeElementRow(key: string, context: ConfigKeyEntryWire[]): boolean {
  const m = ELEMENT_CHILD.exec(key);
  if (m === null) return false;
  return context.some((r) => r.key === m[1]! && r.arrayChrome === true);
}

/** One list block: the compact chrome header (label/description/badges/count
 *  + the typed inline add) over its element rows. THE array value itself is
 *  never painted anywhere on this block. */
function ListBlock({ chrome, elements, ui }: { chrome: ConfigKeyEntryWire; elements: ConfigKeyEntryWire[]; ui: RowUI }) {
  const lists = ui.lists;
  const adding = lists.adding === chrome.key;
  const error = lists.error !== null && lists.error.key === chrome.key ? lists.error.message : null;
  // The add input is TYPED from the list's element stamp where one is
  // attestable (the FIRST shipped element row's edit). No elements shipped
  // (empty/absent list) -> plain string; the server's kind gate stays honest.
  const addEdit = elements.length > 0 ? elements[0]!.edit : undefined;
  const commit = (e: Event): void => {
    const src = ((e as { currentTarget?: unknown }).currentTarget ?? (e as { target?: unknown }).target) as
      | (HTMLElement & { parentNode?: unknown })
      | null;
    const holder = (src?.parentElement ?? src?.parentNode) as HTMLElement | null | undefined;
    const field = holder?.querySelector(".settings-list-add-input") as unknown as { value: string } | null;
    lists.onAddCommit(chrome.key, field?.value ?? "", addEdit);
  };
  const onEnter = (e: KeyboardEvent): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commit(e);
    }
    // Escape belongs to the dialog's staged ladder (zero wire on cancel).
  };
  const n = elements.length;
  const isEnum = addEdit !== undefined && addEdit.type === "string" && Array.isArray(addEdit.enum) && addEdit.enum.length > 0;
  const isBool = addEdit !== undefined && addEdit.type === "boolean";
  const isNum = addEdit !== undefined && (addEdit.type === "number" || addEdit.type === "integer");
  return (
    <div className="settings-list-block" data-key={chrome.key}>
      <div className="settings-list-header" title={chrome.key}>
        <span className="settings-row-label">{friendlyLabel(chrome.key)}</span>
        {chrome.description !== undefined && chrome.description !== "" ? (
          <span className="settings-row-desc">{chrome.description}</span>
        ) : (
          // No schema description: the raw keyPath in monospace (row doctrine;
          // the panel never invents prose).
          <span className="settings-row-desc settings-row-key">{chrome.key}</span>
        )}
        <span className="settings-row-meta">
          {/* Count derived from the SHIPPED element rows -- under a truncated
              snapshot this says what the ship holds. */}
          <span className="settings-badge settings-list-count" title="Element rows shipped in this snapshot">
            {n} {n === 1 ? "element" : "elements"}
          </span>
          {sourceBadges(chrome).map((b) => (
            <span key={b.label} className="settings-badge" title={b.title}>
              {b.label}
            </span>
          ))}
        </span>
        <span className="settings-list-add settings-list-affordance">
          {adding ? (
            <span className="settings-list-add-row">
              {isEnum ? (
                <select className="settings-list-add-input" aria-label={`New value for ${chrome.key}`} onKeydown={onEnter}>
                  {(addEdit!.enum ?? []).map((v, i) => (
                    <option key={v} value={v} selected={i === 0}>
                      {v}
                    </option>
                  ))}
                </select>
              ) : isBool ? (
                <select className="settings-list-add-input" aria-label={`New value for ${chrome.key}`} onKeydown={onEnter}>
                  <option value="true" selected={true}>
                    true
                  </option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  className="settings-list-add-input"
                  data-bwignore="true"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  type={addEdit?.writeOnly === true ? "password" : isNum ? "number" : "text"}
                  placeholder={addEdit?.writeOnly === true ? "new value (never shown)" : "new value"}
                  autocomplete={addEdit?.writeOnly === true ? "new-password" : undefined}
                  min={isNum ? addEdit?.minimum : undefined}
                  max={isNum ? addEdit?.maximum : undefined}
                  aria-label={`New value for ${chrome.key}`}
                  onKeydown={onEnter}
                />
              )}
              <button type="button" className="settings-btn settings-list-add-go" disabled={lists.busy} onClick={(e: MouseEvent) => commit(e)}>
                Add
              </button>
              <button type="button" className="settings-btn" onClick={lists.onAddCancel}>
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="settings-btn settings-list-add-btn"
              title={`Append a new ${friendlyLabel(chrome.key)} element`}
              disabled={lists.busy}
              onClick={() => lists.onAddStart(chrome.key)}
            >
              + add
            </button>
          )}
        </span>
        {error !== null ? (
          // Verbatim server text (or the local honest refusal) -- the panel
          // adds no prose of its own to a refusal.
          <div className="settings-edit-error settings-list-error" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      {elements.map((el) => (
        <SettingsRow key={el.key} row={el} ui={ui} onRemove={() => lists.onRemove(el.key)} removeBusy={lists.busy} />
      ))}
    </div>
  );
}

/** Render a row list (a category group, a provider card's fields) with the
 *  chrome'd arrays gathered into their list blocks; plain rows keep their
 *  existing flat rendering untouched. */
export function ListAwareRows({ rows, ui, catLabel = null }: { rows: ConfigKeyEntryWire[]; ui: RowUI; catLabel?: string | null }) {
  return (
    <>
      {splitListBlocks(rows).map((part) =>
        part.kind === "list" ? (
          <ListBlock key={part.chrome.key} chrome={part.chrome} elements={part.elements} ui={ui} />
        ) : (
          <SettingsRow key={part.row.key} row={part.row} ui={ui} catLabel={catLabel} />
        ),
      )}
    </>
  );
}
