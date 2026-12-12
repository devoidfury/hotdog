/// <reference lib="dom" />
// Provider cards: the card-shaped rendering of the Providers category. One
// card per provider (bold name + mono providers[i] path + two-step Remove),
// the section heading as the providers chrome, read-only fallback blocks for
// an unparseable array, and the "+ Add provider" affordance.
//
// The panel.tsx <-> providers.tsx ESM cycle is safe: every cross-reference is
// a function declaration or a type, read lazily inside a render body, never
// at module-evaluation time.

import type { ConfigKeyEntryWire } from "@extensions/websocket/protocol.ts";
import { SettingsRow, type RowUI } from "./panel.tsx";
import { CATEGORY_TITLES } from "./categories.ts";
import { ListAwareRows } from "./list-blocks.tsx";

// ── Provider cards (one card per provider) ──────────────────────────────────
// The Providers category is NOT a flat row list: the snapshot ships the rows
// for a card layout, and the client renders them as ONE CARD PER PROVIDER:
//   - the `providers` row lands as the section heading (its chrome -- never a
//     whole-array dump);
//   - each `providers[i]` row is the card header (name bold + the mono
//     providers[i] path) with a two-step Remove;
//   - the field rows render inside the card via the existing control machinery
//     (apiKey keeps the writeOnly REPLACE idiom);
//   - an unknown extra key is a field row too (never dropped); a
//     known-but-absent child reads "(unset)" and gets a live control because
//     the server ships a create-on-write stamp for it.
//
// The unparseable-file FALLBACK ships dotted `providers.<name>.<field>` rows
// (name-keyed, read-only): they group into the same card shape by name, with
// no remove and no Add affordance (the list ops need a parseable array; the
// server refuses them and the file stays the interface -- the card hides
// "+ Add provider" with that one-line reason).

export const PROVIDERS_NAMESPACE = "providers";

/** True when `node` or an ancestor carries a list-affordance marker (the
 *  provider add/remove pair or a generic list block's inline add), so a
 *  "click-away" that lands inside one of them does NOT cancel it. (Manual
 *  walk -- the shared dom helper has no closest().) */
export function insideProviderAffordance(node: unknown): boolean {
  let cur = node as { getAttribute?: (n: string) => string | null; parentNode?: unknown } | null | undefined;
  const seen = new Set<unknown>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const cls = cur.getAttribute?.("class") ?? "";
    if (cls.includes("settings-provider-affordance") || cls.includes("settings-list-affordance")) return true;
    cur = cur.parentNode as typeof cur;
  }
  return false;
}

interface ProviderCardData {
  /** The element chrome row key ("providers[0]"). */
  key: string;
  /** The array index, or null for a fallback (name-keyed) card. */
  index: number | null;
  /** The provider name (header label), or the chrome key when unnameable. */
  name: string;
  /** The card header chrome row (present for element cards). */
  header?: ConfigKeyEntryWire;
  /** The element's field rows (present + known-but-absent create rows). */
  fields: ConfigKeyEntryWire[];
}

interface ProviderSplit {
  /** The top `providers` row (the section heading's chrome), if shipped. */
  top?: ConfigKeyEntryWire;
  /** Element cards, in array-index order. */
  cards: ProviderCardData[];
  /** Fallback name-keyed groups (unparseable-array shape), in first-seen order. */
  fallbacks: Array<{ name: string; rows: ConfigKeyEntryWire[] }>;
  /** Providers rows the split could not place (a malformed index, a bare
   *  "providers.x" with no field) -- still rendered once, flat, so NOTHING is
   *  ever dropped. */
  leftovers: ConfigKeyEntryWire[];
}

/** Read a provider element's name off its header row (the element object's
 *  `name` member) or its `providers[i].name` field row; never invented. */
export function providerNameOf(header: ConfigKeyEntryWire | undefined, fields: ConfigKeyEntryWire[]): string {
  const file = header?.file;
  if (file && typeof file === "object" && !Array.isArray(file)) {
    const n = (file as Record<string, unknown>).name;
    if (typeof n === "string" && n !== "") return n;
  }
  const nameRow = fields.find((r) => /\.name$/.test(r.key));
  const v = nameRow?.file ?? nameRow?.resolved;
  if (typeof v === "string" && v !== "") return v;
  return header?.key ?? "";
}

/** The provider-LIST chrome rows (the `providers` section heading + the per-
 *  element `providers[i]` card headers). Their container value must NEVER be
 *  painted as a flat dump -- heading form only, in the search list as in the
 *  category view. */
export function isProviderChromeKey(key: string): boolean {
  return key === PROVIDERS_NAMESPACE || /^providers\[\d+\]$/.test(key);
}

/** Partition a providers-category row list into the card shape. Every shipped
 *  row lands in exactly one place: top heading, one card's header, one card's
 *  fields, or a fallback group. */
export function splitProviderRows(rows: ConfigKeyEntryWire[]): ProviderSplit {
  const top = rows.find((r) => r.key === PROVIDERS_NAMESPACE);
  const byIndex = new Map<number, { header?: ConfigKeyEntryWire; fields: ConfigKeyEntryWire[] }>();
  const fallback = new Map<string, ConfigKeyEntryWire[]>();
  const leftovers: ConfigKeyEntryWire[] = [];
  for (const row of rows) {
    if (row.key === PROVIDERS_NAMESPACE) continue; // the top chrome (the heading)
    const elem = /^providers\[(\d+)\]/.exec(row.key);
    if (elem) {
      const idx = Number(elem[1]);
      const slot = byIndex.get(idx) ?? { fields: [] };
      if (row.key === `providers[${idx}]`) slot.header = row;
      else slot.fields.push(row); // providers[idx].something (field/create rows)
      byIndex.set(idx, slot);
      continue;
    }
    const dotted = /^providers\.([^.]+)\./.exec(row.key);
    if (dotted) {
      const name = dotted[1]!;
      const bucket = fallback.get(name) ?? [];
      bucket.push(row);
      fallback.set(name, bucket);
      continue;
    }
    leftovers.push(row);
  }
  const cards: ProviderCardData[] = [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, slot]) => ({
      key: `providers[${index}]`,
      index,
      name: providerNameOf(slot.header, slot.fields),
      header: slot.header,
      fields: slot.fields,
    }));
  return {
    ...(top ? { top } : {}),
    cards,
    fallbacks: [...fallback.entries()].map(([name, groupRows]) => ({ name, rows: groupRows })),
    leftovers,
  };
}

interface ProviderCardProps {
  card: ProviderCardData;
  ui: RowUI;
  confirmRemoveKey: string | null;
  listBusy: boolean;
  focusName: string | null;
  onArm: (cardKey: string, index: number, name: string) => void;
  onConfirm: (index: number, name: string) => void;
  onCancel: () => void;
}

/** One provider card: header (name + mono path + two-step Remove) + field rows. */
function ProviderCard({ card, ui, confirmRemoveKey, listBusy, focusName, onArm, onConfirm, onCancel }: ProviderCardProps) {
  const confirm = confirmRemoveKey === card.key;
  const removable = card.index !== null; // fallback cards have no array index to remove
  const busy = listBusy;
  return (
    <div
      className={`settings-provider-card${confirm ? " settings-provider-card-confirm" : ""}`}
      data-key={card.key}
      data-name={card.name}
      data-focus={focusName !== null && card.name === focusName ? "true" : undefined}
    >
      <div className="settings-provider-card-header settings-provider-affordance">
        <span className="settings-provider-name">{card.name}</span>
        <span className="settings-provider-path">{card.key}</span>
        {removable ? (
          confirm ? (
            <span className="settings-provider-remove-confirm">
              <button
                type="button"
                className="settings-btn settings-provider-remove-yes"
                disabled={busy}
                onClick={() => onConfirm(card.index as number, card.name)}
              >
                Confirm remove "{card.name}"
              </button>
              <button type="button" className="settings-btn" onClick={onCancel}>
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="settings-btn settings-provider-remove"
              disabled={busy}
              onClick={() => onArm(card.key, card.index as number, card.name)}
            >
              Remove
            </button>
          )
        ) : null}
      </div>
      <div className="settings-provider-card-body">
        {/* A chrome'd field inside the card (e.g. providers[0].models and its
            element rows) uses the SAME list block component -- models never
            renders as a dump row. */}
        <ListAwareRows rows={card.fields} ui={ui} />
      </div>
    </div>
  );
}

/** Fallback (unparseable-array) provider block: name header + read-only field
 *  rows. No add/remove (the file is unaddressable; the server refuses list ops). */
function ProviderFallbackCard({ name, rows, ui }: { name: string; rows: ConfigKeyEntryWire[]; ui: RowUI }) {
  return (
    <div className="settings-provider-card settings-provider-card-readonly" data-name={name}>
      <div className="settings-provider-card-header">
        <span className="settings-provider-name">{name}</span>
        <span className="settings-provider-path">providers.{name}</span>
      </div>
      <div className="settings-provider-card-body">
        {rows.map((row) => (
          <SettingsRow key={row.key} row={row} ui={ui} />
        ))}
      </div>
    </div>
  );
}

interface ProviderAddProps {
  adding: boolean;
  busy: boolean;
  error: string | null;
  onAdd: () => void;
  onCommit: (name: string) => void;
  onCancel: () => void;
}

/** The "+ Add provider" affordance: a button that opens an inline name field;
 *  Enter or Add commits; Cancel/Escape dismisses; the refusal renders verbatim
 *  below (including the LOCAL empty-name refusal -- that never touched the wire). */
function ProviderAddControl({ adding, busy, error, onAdd, onCommit, onCancel }: ProviderAddProps) {
  const commit = (e: Event): void => {
    const src = ((e as { currentTarget?: unknown }).currentTarget ?? (e as { target?: unknown }).target) as
      | (HTMLElement & { parentNode?: unknown })
      | null;
    const holder = (src?.parentElement ?? src?.parentNode) as HTMLElement | null | undefined;
    const field = holder?.querySelector(".settings-provider-add-input") as unknown as { value: string } | null;
    onCommit(field?.value ?? "");
  };
  return (
    <div className="settings-provider-add settings-provider-affordance">
      {adding ? (
        <span className="settings-provider-add-row">
          <input
            className="settings-provider-add-input"
            data-bwignore="true"
            data-1p-ignore="true"
            data-lpignore="true"
            type="text"
            placeholder="new provider name"
            aria-label="New provider name"
            onKeydown={(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                commit(e);
              }
            }}
          />
          <button type="button" className="settings-btn settings-provider-add-go" disabled={busy} onClick={(e: MouseEvent) => commit(e)}>
            Add
          </button>
          <button type="button" className="settings-btn" onClick={onCancel}>
            Cancel
          </button>
        </span>
      ) : (
        <button type="button" className="settings-btn settings-provider-add-btn" disabled={busy} onClick={onAdd}>
          + Add provider
        </button>
      )}
      {error !== null ? (
        <div className="settings-edit-error settings-provider-list-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}

/** The whole Providers category: one section heading (the top `providers` row's
 *  chrome -- carrying its data-key so the shipped row renders exactly once), one
 *  card per provider, the read-only fallback blocks, any un-placed rows flat, and
 *  the add affordance. No whole-array dump and no per-element JSON container row
 *  renders while the leaf rows render. The add/remove busy/adding/error posture
 *  comes from the SHARED list context on ui (providers are just one list). */
interface ProviderSectionProps {
  rows: ConfigKeyEntryWire[];
  ui: RowUI;
  confirmRemoveKey: string | null;
  focusProviderName: string | null;
  onAdd: () => void;
  onCommitAdd: (name: string) => void;
  onCancelAdd: () => void;
  onArm: (cardKey: string, index: number, name: string) => void;
  onConfirm: (index: number, name: string) => void;
  onCancelRemove: () => void;
}

export function ProviderSection(p: ProviderSectionProps) {
  const split = splitProviderRows(p.rows);
  const error = p.ui.lists.error !== null && p.ui.lists.error.key === PROVIDERS_NAMESPACE ? p.ui.lists.error.message : null;
  return (
    <>
      <h3 className="settings-section-title settings-providers-heading" data-key={PROVIDERS_NAMESPACE}>
        {CATEGORY_TITLES[PROVIDERS_NAMESPACE] ?? "Providers"}
      </h3>
      {split.cards.map((card) => (
        <ProviderCard
          key={card.key}
          card={card}
          ui={p.ui}
          confirmRemoveKey={p.confirmRemoveKey}
          listBusy={p.ui.lists.busy}
          focusName={p.focusProviderName}
          onArm={p.onArm}
          onConfirm={p.onConfirm}
          onCancel={p.onCancelRemove}
        />
      ))}
      {split.fallbacks.map((f) => (
        <ProviderFallbackCard key={`provider-fb-${f.name}`} name={f.name} rows={f.rows} ui={p.ui} />
      ))}
      <ListAwareRows rows={split.leftovers} ui={p.ui} />
      {split.cards.length === 0 && split.fallbacks.length > 0 ? (
        // Fallback-shape section (dotted providers.<name>.<field> rows): the file's
        // `providers` value is no parseable array, so the list ops cannot run --
        // no Add affordance, one honest line.
        <div className="settings-provider-add-none" data-key={PROVIDERS_NAMESPACE}>
          Add / remove need a parseable providers array -- {`edit in file: ${p.ui.filePath} (hotdog rescue validates it)`}
        </div>
      ) : (
        <ProviderAddControl
          adding={p.ui.lists.adding === PROVIDERS_NAMESPACE}
          busy={p.ui.lists.busy}
          error={error}
          onAdd={p.onAdd}
          onCommit={p.onCommitAdd}
          onCancel={p.onCancelAdd}
        />
      )}
    </>
  );
}
