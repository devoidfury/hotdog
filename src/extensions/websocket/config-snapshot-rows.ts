/**
 * The settings viewer's row model for the config snapshot: handlers-config
 * owns the route, the transaction and the file reads; THIS module computes
 * the wire content from a pure read (unified schema, the in-use file's
 * parsed view, process.env/argv, the registries). The snapshot header in
 * handlers-config.ts states the full doctrine; the rules enforced here:
 * - READ-ONLY, honest: a slot ships only when a declared layer attests it;
 *   an unattested layer rides OMITTED, never invented.
 * - REDACTION: every shipped value crosses wireValue (secret-shaped keys
 *   null out deep -- bashTool.env.GITHUB_TOKEN too; URL userinfo scrubs;
 *   long prose stubs). Findings carry keys and line numbers, never values.
 * - STAMP = WRITE GATE: every row carries row.edit except the two honest
 *   refusals (A/B, defined in the stamp section). The predicates below are
 *   the SAME tests the write path applies -- hiding the button is not a
 *   gate -- so gate and stamp share one home and can never drift;
 *   handlers-config imports them back.
 */

import { diagnoseConfigFile, EXTRA_KNOWN_KEYS } from "@core/config/rescue.ts";
import { formatKeyPath, normalizeKey, parseKeyPath, spellPath, type KeySeg } from "@core/config/key-path.ts";
import { REMOVED_KEYS } from "@core/config/removed-keys.ts";
import {
  getLayerDefault,
  extractConfigLayerKeys,
  type ConfigSchema,
  type SchemaProperty,
} from "@core/config/schema-loader.ts";
import { PROVIDER_DEF_FIELDS, type ProviderDef } from "@core/config/providers.ts";
import { scanKeys, scanTopLevelKeys } from "@utils/jsonc.ts";
import { suggestCandidates } from "@utils/strings.ts";
import { getNested } from "@utils/objects.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import {
  isSecretConfigPath,
  MAX_CONFIG_VALUE_CHARS,
  MAX_CONFIG_FINDINGS,
  type ConfigFileEntryWire,
  type ConfigFindingWire,
  type ConfigKeyEditWire,
  type ConfigKeyEntryWire,
} from "./protocol.ts";

// ── Value wire-shaping (redaction + truncation) ─────────────────────────────

// URL userinfo never ships: an authority carrying user[:pass]@ is basic-auth
// in disguise (judge hardening 2026-11-09). Matches scheme://userinfo@ only;
// an "@" in a path or an email-shaped string rides untouched.
const URL_USERINFO_RE = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/i;

/**
 * Serialize one slot value for the wire: null every entry whose own key
 * segment is secret-shaped (isSecretConfigPath applied per segment inside
 * container values), scrub URL userinfo, truncate long strings with the
 * "[truncated]" marker. Returns [value, hit (redacted), lossy]; never
 * mutates the source.
 *
 * `lossy` is the byte-faithfulness signal: a truncated, stubbed, depth-cut
 * or scrubbed value is NOT a faithful copy, and editing FROM it would write
 * stubs over real bytes -- exactly the harm the secret refusal exists for.
 * So lossy ships never carry an edit stamp (children-per-row and the
 * writeOnly secret box are the escapes that do not need the old value).
 */
export function wireValue(value: unknown, depth = 0): { value: unknown; hit: boolean; lossy: boolean } {
  if (depth > 24) return { value: "[depth-limit]", hit: false, lossy: true };
  if (typeof value === "string") {
    const s = value.replace(URL_USERINFO_RE, "$1***@");
    const scrubbed = s !== value;
    // Inside a container a long string is body text (prompts, pasted docs):
    // the viewer shows structure, not prose (owner 2026-11-09). Top-level
    // slots keep the truncation marker instead.
    if (depth >= 1 && s.length > 80) return { value: `[${s.length}-char text omitted]`, hit: false, lossy: true };
    if (s.length > MAX_CONFIG_VALUE_CHARS) {
      return { value: `${s.slice(0, MAX_CONFIG_VALUE_CHARS)}...[truncated]`, hit: false, lossy: true };
    }
    return { value: s, hit: false, lossy: scrubbed };
  }
  if (Array.isArray(value)) {
    let hit = false;
    let lossy = false;
    const items = value.map((item) => {
      const r = wireValue(item, depth + 1);
      hit = hit || r.hit;
      lossy = lossy || r.lossy;
      return r.value;
    });
    return { value: items, hit, lossy };
  }
  if (value && typeof value === "object") {
    let hit = false;
    let lossy = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretConfigPath(k)) {
        hit = true;
        out[k] = null;
        continue;
      }
      const r = wireValue(v, depth + 1);
      hit = hit || r.hit;
      lossy = lossy || r.lossy;
      out[k] = r.value;
    }
    return { value: out, hit, lossy };
  }
  return { value, hit: false, lossy: false };
}

const removedHit = (key: string) =>
  REMOVED_KEYS.find((r) => normalizeKey(r.key) === normalizeKey(key));

/** Depth-aware tombstone match: a topLevelOnly entry judges its ROOT
 *  occurrence only (temperature's replacement is providers[].temperature;
 *  nested fields of the survivor stay themselves). */
export const removedHitAt = (key: string, depth: number) =>
  REMOVED_KEYS.find((r) => normalizeKey(r.key) === normalizeKey(key) && (!r.topLevelOnly || depth === 1));

export interface LeafEntry {
  path: string;
  prop: SchemaProperty;
}

/** One row per LEAF (objects with declared properties recurse; scalars,
 *  arrays and free-form maps like bashTool.env are rows). Unreachable leaves
 *  are STILL collected: they own their path in `covered`, so a stale file
 *  byte stays silent instead of surfacing as a file-only row; the emission
 *  loop drops them. */
export function collectLeaves(prefix: string, prop: SchemaProperty, out: LeafEntry[]): void {
  const props = prop.properties;
  if (props && typeof props === "object" && Object.keys(props).length > 0) {
    for (const [name, child] of Object.entries(props)) {
      collectLeaves(`${prefix}.${name}`, child, out);
    }
    return;
  }
  out.push({ path: prefix, prop });
}

/** The config-file key a layer reads (its declared `key`, else the dotted path). */
function configLayerKey(prop: SchemaProperty, path: string): string {
  for (const layer of prop.layers ?? []) {
    if (layer.source === "config" && typeof layer.key === "string") return layer.key;
  }
  return path;
}

/** True when a layer value counts as SET (resolveKey semantics: "" is unset). */
const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** Flag literal present in the live argv? Mirrors the core parser (cli.ts)
 *  exactly: `--flag value`/`-f value` tokens, bare booleans. `--flag=value`
 *  is NOT a parser form, so it attests nothing. */
export function cliFlagInArgv(argv: string[], flag: { long: string; short?: string; type?: string }): { literal: string; value?: unknown } | null {
  const hasValue = flag.type !== "boolean";
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    for (const name of [flag.long, flag.short]) {
      if (!name || tok !== name) continue;
      if (!hasValue) return { literal: name, value: true };
      const next = argv[i + 1];
      return { literal: name, ...(next !== undefined ? { value: next } : {}) };
    }
  }
  return null;
}

// ── Editor stamps (ALL-the-settings row editability) ────────────────────────
// EVERY rendered row carries row.edit EXCEPT the two honest refusals:
//   A) NOT BYTE-FAITHFUL SHIP -- the seed slot was redacted (a secret inside
//      a container), URL-scrubbed, stubbed or truncated: editing from the
//      stub would write stubs over real bytes. Containers surface their
//      children as own stamped rows instead; secret-shaped LEAVES are
//      unaffected (the writeOnly box never needs the old value).
//   B) NOT ADDRESSABLE -- a duplicated key anywhere on the path (the loader
//      and the editor both refuse to guess which occurrence), a file the
//      locator cannot walk, or a key the grammar cannot spell ('.', '[' or
//      ']'). Fix in file; rescue names duplicates.

/** True when every key segment round-trips through the grammar (row keys
 *  for the client, locator targets for the write path). */
function grammarSafe(segs: KeySeg[]): boolean {
  return segs.every((s) => typeof s === "number" || (s !== "" && !".[]".includes(s[0]!) && !/[.\[\]]/.test(s)));
}

/** Secret test on a PARSED path: the last KEY segment decides (an index is
 *  not a name; isSecretConfigPath's dotted rule applies to it verbatim). */
export function secretSegs(segs: KeySeg[]): boolean {
  const lastKey = [...segs].reverse().find((s) => typeof s === "string");
  return typeof lastKey === "string" ? isSecretConfigPath(lastKey) : false;
}

/** True when `segs` or any ANCESTOR path is duplicated in the file. */
function hasDuplicatePrefix(dups: Set<string>, segs: KeySeg[]): boolean {
  if (dups.size === 0) return false;
  for (let d = segs.length; d >= 1; d--) {
    if (dups.has(spellPath(segs.slice(0, d)))) return true;
  }
  return false;
}

/** The shape class of a parsed value, as the write path and the stamp agree
 *  on it. "null" is its own class: it attests nothing about what to write. */
export const shapeClass = (v: unknown): "object" | "array" | "null" | "scalar" | undefined =>
  v === undefined
    ? undefined
    : v === null
      ? "null"
      : Array.isArray(v)
        ? "array"
        : typeof v === "object"
          ? "object"
          : "scalar";

/** Runtime scalar type for a file-only value (no schema to ask). */
const runtimeScalarType = (v: unknown): "number" | "integer" | "boolean" | "string" | null =>
  typeof v === "boolean"
    ? "boolean"
    : typeof v === "number"
      ? Number.isFinite(v)
        ? Number.isInteger(v)
          ? "integer"
          : "number"
        : null
      : typeof v === "string"
        ? "string"
        : null;

export const isEditScalarType = (t: unknown): t is "number" | "integer" | "boolean" | "string" =>
  t === "number" || t === "integer" || t === "boolean" || t === "string";

/** LIST-CHROME array test: every element a writable scalar (the same four
 *  types isEditScalarType gates on the write side -- predicate and gate
 *  share one definition). Chrome row + one stamped row per element.
 *  Object/null-membered arrays keep their posture (whole-json stamp,
 *  provider cards, or class-A child rows). */
export function primitiveArrayItems(v: unknown): unknown[] | null {
  return Array.isArray(v) && v.every((el) => typeof el === "string" || typeof el === "number" || typeof el === "boolean")
    ? v
    : null;
}

/** The declared items schema of a schema array leaf when it names a
 *  primitive type (null: element stamps fall back to each element's runtime
 *  shape -- the file-only doctrine). Object-item arrays are NOT chrome. */
export function arrayItemsProp(prop: SchemaProperty | null | undefined): SchemaProperty | null {
  return prop?.type === "array" && prop.items && isEditScalarType(prop.items.type) ? prop.items : null;
}

/** True when the schema declares the path a LIST-chrome array: type array
 *  with no items or primitive items (even absent from the file the chrome
 *  row owns the interface -- append creates the array element by element). */
export function schemaListChrome(prop: SchemaProperty | null | undefined): boolean {
  return prop?.type === "array" && (prop.items === undefined || isEditScalarType(prop.items.type));
}

/** Parse a layer's raw token (env/argv) into the array it attests.
 *  Unparseable or non-array: null -- the element rows omit that layer slot,
 *  never a fabricated source chip. */
function parseLayerArray(value: unknown): unknown[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface StampRequest {
  /** The row's parsed path (already grammar-checked by the caller). */
  segs: KeySeg[];
  /** The schema property when the path is a declared leaf (null: file-only
   *  or a child inside a free-form container). */
  prop: SchemaProperty | null;
  /** The RAW current value the editor would seed from (file ?? resolved),
   *  undefined when nothing sets the path. */
  rawSeed: unknown;
  /** False when the seed slot's SHIPPED form was redacted/stubbed/truncated
   *  (wireValue's hit/lossy). Secrets ignore it: their box starts empty. */
  faithful: boolean;
  /** False when the file (or the path) is not addressable. */
  addressable: boolean;
  /** The file's duplicated member paths (collectDuplicatePaths). */
  dups: Set<string>;
}

/** THE stamp decision, shared by every row builder (schema leaves, file-only
 *  keys, container children). null = an honest refusal (see the classes). */
function stampFor(r: StampRequest): ConfigKeyEditWire | null {  if (!r.addressable || !grammarSafe(r.segs) || hasDuplicatePrefix(r.dups, r.segs)) return null;
  if (secretSegs(r.segs)) return { type: "string", writeOnly: true };
  const schemaKind = r.prop && (!r.prop.properties || Object.keys(r.prop.properties).length === 0)
    ? r.prop.type === "number" || r.prop.type === "integer" || r.prop.type === "boolean" || r.prop.type === "string"
      ? "scalar"
      : r.prop.type === "array"
        ? "array"
        : r.prop.type === "object"
          ? "object"
          : undefined
    : r.prop
      ? "object" // declared sub-properties: collectLeaves never lands here
      : undefined;
  const fileShape = shapeClass(r.rawSeed);
  if (schemaKind === "scalar") {
    // A schema scalar the file currently holds as a container/null would
    // splice a type the loader never reads: honest refusal (class B shape).
    if (fileShape !== undefined && fileShape !== "scalar") return null;
    // A lossy SHIP (truncated string, scrubbed URL) does not refuse a
    // SCALAR: the write replaces the whole value token, so it rides a
    // seedless REPLACE stamp (empty input, not a summary; a third refusal
    // class for big prose was never sanctioned).
    const bounds = r.prop!;
    return {
      type: r.prop!.type as "number" | "integer" | "boolean" | "string",
      ...(typeof bounds.minimum === "number" ? { minimum: bounds.minimum } : {}),
      ...(typeof bounds.maximum === "number" ? { maximum: bounds.maximum } : {}),
      ...(Array.isArray(bounds.enum) && bounds.enum.length > 0 ? { enum: [...bounds.enum] } : {}),
      ...(!r.faithful ? { seedless: true } : {}),
    };
  }
  const containerKind: "object" | "array" | undefined =
    schemaKind === "array" || schemaKind === "object"
      ? schemaKind
      : fileShape === "object" || fileShape === "array"
        ? fileShape
        : undefined;
  if (containerKind) {
    if (fileShape !== undefined && fileShape !== "object" && fileShape !== "array") return null; // null/scalar where a container belongs
    if (!r.faithful) return null; // refusal A: the shipped payload is a summary, not the bytes
    // Schema/array vs file/object disagreements are the write path's
    // (shape-class) refusal; a stamp whose write must fail is a lying
    // stamp, so align here too.
    if (schemaKind && fileShape && schemaKind !== fileShape) return null;
    return { type: "json" };
  }
  if (fileShape === "null") return null; // no shape to hold the write to
  const t = runtimeScalarType(r.rawSeed);
  if (!t) return null; // absent file-only key: nothing validates it (fail closed)
  // Lossy ship: REPLACE seedless, same doctrine as schema scalars above.
  return { type: t, ...(!r.faithful ? { seedless: true } : {}) };
}

// ── Rows ────────────────────────────────────────────────────────────────────

export interface RowCtx {
  fileConfig: Record<string, unknown> | null;
  core: CoreContext;
  argv: string[];
  registryFlags: Map<string, { long: string; short?: string; type?: string }>;
  /** Duplicated member paths in the in-use file (class-B refusal). */
  dups: Set<string>;
  /** False when the file exists but the locator cannot walk it: nothing is
   *  addressable, so nothing is stamped (class-B refusal). A MISSING file is
   *  addressable (the write path creates it). */
  addressable: boolean;
}

/**
 * Element rows for a LIST-chrome array (one per element, keyed `parent[i]`),
 * shaped like a field row: the parent's slot rides through (class-A /
 * provider child: one slot; schema-leaf arrays get the full layer set via
 * schemaListElementRows). Stamps via stampFor: secret-shaped paths keep the
 * writeOnly REPLACE box (coherent per element -- one string into one slot,
 * value:null echo, no byte ships); everything else rides the items schema
 * when given, else the element's runtime type (seedless when lossy).
 * Class-B gates stamp nothing, like every other row.
 */
function listElementRows(
  segs: KeySeg[],
  arr: unknown[],
  ctx: RowCtx,
  slot: "file" | "resolved",
  depth: number,
  items: SchemaProperty | null,
): ConfigKeyEntryWire[] {
  const out: ConfigKeyEntryWire[] = [];
  arr.forEach((el, index) => {
    const esegs: KeySeg[] = [...segs, index];
    const row: ConfigKeyEntryWire = { key: formatKeyPath(esegs) };
    let faithful = false;
    if (secretSegs(esegs)) {
      row.leafSecret = true;
      row[slot] = null;
      if (isSet(el)) row.redacted = true; // an element slot is by definition set
    } else {
      const wv = wireValue(el, depth);
      row[slot] = wv.value;
      if (wv.hit) row.redacted = true;
      faithful = !wv.hit && !wv.lossy;
    }
    const stamp = stampFor({
      segs: esegs,
      prop: items,
      rawSeed: el,
      faithful,
      addressable: ctx.addressable,
      dups: ctx.dups,
    });
    if (stamp) row.edit = stamp;
    out.push(row);
  });
  return out;
}

/** Layer slots an array element can attest (computed by buildRows; absent
 *  layer, absent slot -- the same honesty rule as every other row). */
interface ArrayLayerSlots {
  def: unknown;
  hasDefault: boolean;
  resolved: unknown;
  envSet?: { set: boolean; source?: string; value?: unknown };
  envNameSecret: boolean;
  cliHit?: { literal: string; value?: unknown } | null;
}

/**
 * Element rows for a SCHEMA-leaf LIST-chrome array: full per-layer slots so
 * the source chips stay honest (file element, plus resolved/default/env/cli
 * when those layers carry an array reaching index i; env/cli hand one token,
 * so an unparseable token attests nothing and the slot rides omitted).
 * Secret arrays mirror the parent per element: null slots + REPLACE box.
 */
function schemaListElementRows(
  segs: KeySeg[],
  arr: unknown[],
  items: SchemaProperty | null,
  slots: ArrayLayerSlots,
  secret: boolean,
  ctx: RowCtx,
): ConfigKeyEntryWire[] {
  const resolvedArr = Array.isArray(slots.resolved) ? slots.resolved : null;
  const defArr = slots.hasDefault && Array.isArray(slots.def) ? slots.def : null;
  const envArr = slots.envSet?.set === true ? parseLayerArray(slots.envSet.value) : null;
  const cliArr = slots.cliHit ? parseLayerArray(slots.cliHit.value) : null;
  const out: ConfigKeyEntryWire[] = [];
  arr.forEach((el, index) => {
    const esegs: KeySeg[] = [...segs, index];
    const row: ConfigKeyEntryWire = { key: formatKeyPath(esegs) };
    let faithful = false;
    if (secret) {
      row.leafSecret = true;
      if (defArr !== null && index < defArr.length) row.default = null;
      row.file = null;
      if (envArr !== null && index < envArr.length && slots.envSet?.source) {
        row.env = { set: true, source: slots.envSet.source };
      }
      if (cliArr !== null && index < cliArr.length && slots.cliHit) {
        row.cli = { flag: slots.cliHit.literal, value: null };
      }
      if (resolvedArr !== null && index < resolvedArr.length) row.resolved = null;
      row.redacted = true; // the file element is set; its bytes are not shippable
    } else {
      const wf = wireValue(el, 0); // an element is its own row: scalar shaping, not container stubs
      row.file = wf.value;
      faithful = !wf.hit && !wf.lossy;
      let hit = wf.hit;
      if (defArr !== null && index < defArr.length) {
        const r = wireValue(defArr[index], 0);
        row.default = r.value;
        hit = hit || r.hit;
      }
      if (resolvedArr !== null && index < resolvedArr.length) {
        const r = wireValue(resolvedArr[index], 0);
        row.resolved = r.value;
        hit = hit || r.hit;
      }
      if (envArr !== null && index < envArr.length && slots.envSet) {
        // The env var NAME keeps its own redaction test (the parent rule).
        row.env = {
          set: true,
          ...(slots.envSet.source ? { source: slots.envSet.source } : {}),
          ...(slots.envNameSecret ? { value: null } : { value: wireValue(envArr[index], 0).value }),
        };
        hit = hit || slots.envNameSecret;
      }
      if (cliArr !== null && index < cliArr.length && slots.cliHit) {
        row.cli = { flag: slots.cliHit.literal, value: wireValue(cliArr[index], 0).value };
      }
      if (hit) row.redacted = true;
    }
    const stamp = stampFor({
      segs: esegs,
      prop: items,
      rawSeed: el,
      faithful,
      addressable: ctx.addressable,
      dups: ctx.dups,
    });
    if (stamp) row.edit = stamp;
    out.push(row);
  });
  return out;
}

/**
 * Row(s) for one schema leaf, redaction boundary applied: a secret-shaped
 * path nulls every slot VALUE (slot PRESENCE survives -- how the UI says
 * "set (redacted)" vs "unset") and rides redacted:true; a redacted row with
 * nothing set drops the flag (the honest "unset"). Stamping: the ALL-the-
 * settings ruling (every row stamped except the two refusals); a class-A
 * refusal surfaces its children as their own rows.
 */
export function buildRows(entry: LeafEntry, ctx: RowCtx): ConfigKeyEntryWire[] {
  const { path, prop } = entry;
  const row: ConfigKeyEntryWire = { key: path };
  if (prop.description) row.description = prop.description;

  // default: schema literal only (computed defaults stay omitted).
  let def = getLayerDefault(prop);
  if (def === undefined) def = prop.default;
  const hasDefault = def !== undefined && typeof def !== "function";

  // file: the parsed in-use file (or explicit --config), camelCased like the
  // load pipeline; raw text, so "$VAR" references are NOT interpolated.
  let fileValue: unknown;
  if (ctx.fileConfig) {
    const v = getNested(ctx.fileConfig, configLayerKey(prop, path));
    if (v !== undefined) fileValue = v;
  }

  // env: only attested when the schema declares env sources for this key.
  const envSources = (prop.layers ?? [])
    .filter((l) => l.source === "env" && typeof l.key === "string")
    .map((l) => l.key as string);
  let envSet: { set: boolean; source?: string; value?: unknown } | undefined;
  if (envSources.length > 0) {
    const first = envSources.find((name) => isSet(process.env[name]));
    envSet = first !== undefined
      ? { set: true, source: first, value: process.env[first] }
      : { set: false, source: envSources[0] };
  }

  // cli: declared flag + live argv; extension-registered flags come from the
  // same registry table cliFlagsFromSchema feeds. Unattested: rides omitted.
  const flagDecl = prop.cliFlag ?? ctx.registryFlags.get(path);
  const cliHit = flagDecl ? cliFlagInArgv(ctx.argv, flagDecl) : null;

  // The env var NAME is redaction-tested too: a schema naming its env var
  // like a credential behind a non-secret path must not ship its value (the
  // key-path rule alone would miss it). Used by the whole-array and element
  // env slots.
  const envNameSecret = envSet?.source !== undefined && isSecretConfigPath(envSet.source.replace(/_/g, "."));

  // resolved: core.resolved carries the startup resolution chain for core
  // keys; extension-resolved keys live on core.config (resolveExtensionConfig
  // assigns them there).
  const fromResolved = ctx.core.resolved ? getNested(ctx.core.resolved, path) : undefined;
  const resolvedValue = fromResolved !== undefined ? fromResolved : getNested(ctx.core.config ?? {}, path);

  const segs = parseKeyPath(path) ?? [];
  const secret = isSecretConfigPath(path);
  const gates = ctx.addressable && grammarSafe(segs) && !hasDuplicatePrefix(ctx.dups, segs);
  const fileArr = primitiveArrayItems(fileValue);
  if (secret) {
    const anySet = isSet(fileValue) || envSet?.set === true || cliHit !== null || isSet(resolvedValue);
    // A secret-shaped key never ships a value, set or not (defense in depth).
    row.leafSecret = true;
    if (hasDefault) row.default = null;
    if (fileValue !== undefined) row.file = null;
    if (envSet) row.env = { set: envSet.set, ...(envSet.source ? { source: envSet.source } : {}) };
    if (cliHit) row.cli = { flag: cliHit.literal, value: null };
    if (resolvedValue !== undefined) row.resolved = null;
    if (anySet) row.redacted = true;
    // SECRET-SHAPED LIST chrome (owner 2026-11-11): a primitive array (or
    // schema list) under a secret-shaped path gets chrome posture with the
    // REPLACE box MOVED TO THE ELEMENTS -- per element the writeOnly write
    // is coherent (one string into one slot, value:null + redacted:true
    // echo, no byte ships). The chrome row is unstamped and its bulk write
    // refused (the old bulk-REPLACE-that-flattens is gone); secret SCALARS
    // keep their single writeOnly box.
    if (fileArr !== null && gates) {
      row.arrayChrome = true;
      const out = [row];
      out.push(
        ...schemaListElementRows(
          segs,
          fileArr,
          arrayItemsProp(prop),
          { def, hasDefault, resolved: resolvedValue, envSet, envNameSecret, cliHit },
          true,
          ctx,
        ),
      );
      return out;
    }
    if (fileValue === undefined && schemaListChrome(prop) && gates) {
      row.arrayChrome = true; // absent schema list: chrome with zero elements (append creates)
      return [row];
    }
    // writeOnly REPLACE (scalars, arrays not all-scalar): the one stamp that
    // never needs the old value, immune to class A; class B still refuses.
    if (gates) {
      row.edit = { type: "string", writeOnly: true };
    }
    return [row];
  }

  let hit = false;
  let seedFaithful = true; // file ?? resolved is the editor's seed; its ship must be byte-faithful
  if (hasDefault) {
    const r = wireValue(def);
    row.default = r.value;
    hit = hit || r.hit;
  }
  if (fileValue !== undefined) {
    const r = wireValue(fileValue);
    row.file = r.value;
    hit = hit || r.hit;
    seedFaithful = !r.hit && !r.lossy;
  }
  if (envSet) {
    const r =
      !envNameSecret && envSet.value !== undefined ? wireValue(envSet.value) : { value: undefined, hit: false, lossy: false };
    row.env = {
      set: envSet.set,
      ...(envSet.source ? { source: envSet.source } : {}),
      ...(envSet.set ? (envNameSecret ? { value: null } : { value: r.value }) : {}),
    };
    hit = hit || r.hit || envNameSecret;
  }
  if (cliHit) {
    const r = cliHit.value !== undefined ? wireValue(cliHit.value) : { value: undefined, hit: false, lossy: false };
    row.cli = { flag: cliHit.literal, ...(cliHit.value !== undefined ? { value: r.value } : {}) };
    hit = hit || r.hit;
  }
  if (resolvedValue !== undefined) {
    const r = wireValue(resolvedValue);
    row.resolved = r.value;
    hit = hit || r.hit;
    if (fileValue === undefined) seedFaithful = !r.hit && !r.lossy; // resolved seeds when the file slot is absent
  }
  // A secret-shaped entry nulled inside a container value (bashTool.env,
  // mcpServers[].env) is a redaction event too -- flag it so the UI says so.
  if (hit) row.redacted = true;
  // ARRAY LIST chrome: a primitive-valued array -- or a schema list the file
  // lacks yet -- ships as this chrome row (slots intact, NO stamp) plus one
  // stamped row per element with its own per-layer slots. The wholesale
  // array write is refused server-side to match (the stamp predicate IS the
  // write gate); element rows + editConfigList ops are the interface. EMPTY
  // rides chrome + zero rows; absent rides chrome alone (append creates).
  // Class B ships the plain unstamped row: elements of a duplicated path
  // address nothing.
  if (fileArr !== null && gates) {
    row.arrayChrome = true;
    return [
      row,
      ...schemaListElementRows(
        segs,
        fileArr,
        arrayItemsProp(prop),
        { def, hasDefault, resolved: resolvedValue, envSet, envNameSecret, cliHit },
        false,
        ctx,
      ),
    ];
  }
  if (fileValue === undefined && schemaListChrome(prop) && gates) {
    row.arrayChrome = true;
    return [row];
  }
  // Editor affordance: every row stamped except the two refusals (stamp
  // section); type/bounds ride as input hints, the write path revalidates.
  const rawSeed = fileValue !== undefined ? fileValue : resolvedValue;
  const stamp = stampFor({
    segs,
    prop,
    rawSeed,
    faithful: seedFaithful,
    addressable: ctx.addressable,
    dups: ctx.dups,
  });
  if (stamp) {
    row.edit = stamp;
    return [row];
  }
  // Class-A refusal: the ship redacts/stubs something inside, so the
  // whole-value editor would write the summary back. Surface the immediate
  // children per row instead (each judged on its own ship). Class B stamps
  // nothing -- children too.
  const rawSeedObj = rawSeed !== null && typeof rawSeed === "object" ? (rawSeed as Record<string, unknown> | unknown[]) : null;
  if (ctx.addressable && grammarSafe(segs) && !hasDuplicatePrefix(ctx.dups, segs) && rawSeedObj !== null) {
    return [row, ...childRows(segs, rawSeedObj, ctx, fileValue !== undefined ? "file" : "resolved", 1)];
  }
  return [row];
}

/**
 * Rows for the immediate children of a class-A refused container (env
 * entries, provider fields, array elements -- the shapes the refusal exists
 * to keep honest). Redaction shape unchanged (80-char stubs, secret names
 * nulled); per child: writeOnly REPLACE for secrets, runtime scalar for a
 * faithful scalar, JSON box for a faithful container, one more recursion
 * level for an unfaithful container (depth-bounded).
 */
function childRows(
  segs: KeySeg[],
  container: Record<string, unknown> | unknown[],
  ctx: RowCtx,
  slot: "file" | "resolved",
  depth: number,
): ConfigKeyEntryWire[] {
  if (depth > 8) return [];
  const out: ConfigKeyEntryWire[] = [];
  const entries: Array<[KeySeg, unknown]> = Array.isArray(container)
    ? container.map((v, i) => [i, v] as [KeySeg, unknown])
    : Object.entries(container).map(([k, v]) => [k, v] as [KeySeg, unknown]);
  for (const [seg, v] of entries) {
    const childSegs = [...segs, seg];
    const childKey = formatKeyPath(childSegs);
    const secret = secretSegs(childSegs);
    const row: ConfigKeyEntryWire = { key: childKey };
    let faithful = false;
    if (secret) {
      row.leafSecret = true;
      row[slot] = null;
      if (isSet(v)) row.redacted = true;
    } else {
      const wv = wireValue(v, 1); // container-member shaping: prose stays stubbed
      row[slot] = wv.value;
      if (wv.hit) row.redacted = true;
      faithful = !wv.hit && !wv.lossy;
    }
    // LIST chrome (provider-card doctrine generalized): a primitive array
    // child ships as this chrome row (NO stamp; the card-field/json dump is
    // retired as providers[0].models retired it) + stamped element rows.
    // Secret arrays: every slot null, per-element REPLACE. Class B ships the
    // plain row (no element rows: nothing addresses them).
    const chromeArr = primitiveArrayItems(v);
    if (
      chromeArr !== null &&
      ctx.addressable &&
      grammarSafe(childSegs) &&
      !hasDuplicatePrefix(ctx.dups, childSegs)
    ) {
      row.arrayChrome = true;
      out.push(row);
      out.push(...listElementRows(childSegs, chromeArr, ctx, slot, depth, null));
      continue;
    }
    const stamp = stampFor({
      segs: childSegs,
      prop: null, // children of free-form containers are shape-validated, not schema-validated
      rawSeed: v,
      faithful,
      addressable: ctx.addressable,
      dups: ctx.dups,
    });
    if (stamp) {
      row.edit = stamp;
      out.push(row);
      continue;
    }
    out.push(row);
    const rawChild = v !== null && typeof v === "object" ? (v as Record<string, unknown> | unknown[]) : null;
    if (
      rawChild !== null &&
      !secret &&
      ctx.addressable &&
      grammarSafe(childSegs) &&
      !hasDuplicatePrefix(ctx.dups, childSegs)
    ) {
      out.push(...childRows(childSegs, rawChild, ctx, slot, depth + 1));
    }
  }
  return out;
}

/** The providers passthrough FALLBACK (EXTRA_KNOWN_KEYS, not a schema entry):
 *  when the file does not parse its providers array, show the
 *  startup-resolved block (url + model names + redacted apiKey), name-keyed
 *  and honest. NOT editable: the only write target is unaddressable or lacks
 *  the array -- class B, the hint says fix it in file. When the file parses,
 *  the file walk below renders indexed editable rows instead. */
export function providerRows(core: CoreContext): ConfigKeyEntryWire[] {
  const providers = Array.isArray(core.config?.providers) ? (core.config.providers as ProviderDef[]) : [];
  const rows: ConfigKeyEntryWire[] = [];
  for (const p of providers) {
    if (!p || typeof p !== "object" || typeof p.name !== "string") continue;
    const base = `providers.${p.name}`;
    if (p.url !== undefined) {
      rows.push({ key: `${base}.url`, description: "Provider base URL", resolved: wireValue(p.url).value });
    }
    if (Array.isArray(p.models) && p.models.length > 0) {
      const names = p.models.map((m) => (typeof m === "string" ? m : m?.name)).filter((n): n is string => typeof n === "string");
      if (names.length > 0) {
        rows.push({ key: `${base}.models`, description: "Models served by this provider", resolved: wireValue(names).value });
      }
    }
    const apiKeySet = isSet(p.apiKey);
    rows.push({
      key: `${base}.apiKey`,
      description: "Provider API key (never leaves the server)",
      leafSecret: true,
      resolved: null,
      ...(apiKeySet ? { redacted: true } : {}),
    });
  }
  return rows;
}

/**
 * Rows for a providers array the IN-USE FILE carries, shaped for the panel's
 * provider CARDS: one card per provider, no whole-array dump, no per-element
 * JSON container row while the leaf rows render. Shipped:
 *  - the top `providers` row MINUS its edit stamp (section-heading chrome;
 *    the whole-array JSON editor is retired -- the card's add/remove ops own
 *    the list and the write gate refuses the bulk write to match);
 *  - per element: the `providers[i]` header chrome row (also unstamped -- its
 *    fields own the editing) + every field the element carries (childRows
 *    machinery: faithful scalars stamped, secrets writeOnly, lossy ships
 *    recursing) + one CREATE row per KNOWN ProviderDef child the file does
 *    not set: no value slot (nothing attests one) but a create-on-write
 *    stamp -- the staged transaction inserts providers[i].url-style and
 *    applyConfigKeyEditLocked accepts exactly these (same providerDefField
 *    declaration), so every live control saves. Fields the declaration does
 *    not know never get a create row: the file stays the interface there.
 * Non-object elements keep the plain file-only row -- a card needs an object.
 */
export function providerArrayRows(providers: unknown[], topRow: ConfigKeyEntryWire, ctx: RowCtx): ConfigKeyEntryWire[] {
  const top = { ...topRow };
  delete top.edit; // chrome: the section heading renders this row; no array-level JSON dump
  const out: ConfigKeyEntryWire[] = [top];
  providers.forEach((el, index) => {
    const segs: KeySeg[] = ["providers", index];
    if (el === null || typeof el !== "object" || Array.isArray(el)) {
      out.push(...fileOnlyRows(segs, el, ctx, 1));
      return;
    }
    const element = el as Record<string, unknown>;
    const header: ConfigKeyEntryWire = { key: formatKeyPath(segs) };
    const wv = wireValue(element, 1); // container-member shaping, same as the child rows
    header.file = wv.value;
    if (wv.hit) header.redacted = true;
    // NO edit on the chrome row (see the doc): fields and list ops own it.
    out.push(header);
    out.push(...childRows(segs, element, ctx, "file", 1));
    // Known-but-absent children: create-on-write rows (class-B gates apply
    // to the CREATION too -- an unspellable/duplicated path ships nothing).
    const present = new Set(Object.keys(element).map((k) => normalizeKey(k)));
    for (const [field, def] of Object.entries(PROVIDER_DEF_FIELDS)) {
      if (present.has(normalizeKey(field))) continue;
      const fsegs: KeySeg[] = [...segs, field];
      if (!ctx.addressable || !grammarSafe(fsegs) || hasDuplicatePrefix(ctx.dups, fsegs)) continue;
      const row: ConfigKeyEntryWire = { key: formatKeyPath(fsegs), description: def.description };
      row.edit = secretSegs(fsegs)
        ? { type: "string", writeOnly: true }
        : def.type === "json"
          ? { type: "json" }
          : { type: def.type };
      out.push(row);
    }
  });
  return out;
}

/**
 * Rows for everything the file holds that the schema walk did NOT cover --
 * unknown keys, EXTRA_KNOWN passthroughs, unknown members inside known
 * objects. Same name-based redaction; stamped by shape except the two
 * refusals. Removed keys stay findings-only (the loader never reads them, an
 * editor for them would lie); schema-covered LEAVES are skipped (their rows
 * own them), schema interiors are descended without a row. A stamped
 * container owns its subtree; a class-A refusal surfaces child rows. */
export function collectFileRows(
  node: unknown,
  segs: KeySeg[],
  covered: Set<string>,
  interiors: Set<string>,
  ctx: RowCtx,
  depth: number,
  out: Array<{ segs: KeySeg[]; rows: ConfigKeyEntryWire[] }>,
): void {
  if (depth > 10) return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const childSegs = [...segs, k];
    const sp = spellPath(childSegs);
    if (covered.has(sp)) continue; // a schema row (or its class-A children) owns this path
    if (removedHitAt(k, childSegs.length)) continue; // tombstone findings own removed keys (topLevelOnly: root only); the loader ignores them
    if (interiors.has(sp)) {
      collectFileRows(v as Record<string, unknown>, childSegs, covered, interiors, ctx, depth + 1, out);
      continue; // known schema object: its own rows ride the schema walk
    }
    out.push({ segs: childSegs, rows: fileOnlyRows(childSegs, v, ctx, depth === 0 ? 0 : 1) });
  }
}

/** One file-only row (unknown / passthrough), plus class-A child rows when
 *  the shipped payload redacts or stubs something inside. A primitive-valued
 *  array becomes LIST chrome instead (heading unstamped + stamped elements;
 *  the write gate refuses the bulk splice to match). */
function fileOnlyRows(segs: KeySeg[], v: unknown, ctx: RowCtx, wireDepth: number): ConfigKeyEntryWire[] {
  const row: ConfigKeyEntryWire = { key: formatKeyPath(segs) };
  const secret = secretSegs(segs);
  let faithful = false;
  if (secret) {
    row.leafSecret = true;
    row.file = null;
    if (isSet(v)) row.redacted = true;
  } else {
    const wv = wireValue(v, wireDepth);
    row.file = wv.value;
    if (wv.hit) row.redacted = true;
    faithful = !wv.hit && !wv.lossy;
  }
  const chromeArr = primitiveArrayItems(v);
  if (chromeArr !== null && ctx.addressable && grammarSafe(segs) && !hasDuplicatePrefix(ctx.dups, segs)) {
    row.arrayChrome = true;
    return [row, ...listElementRows(segs, chromeArr, ctx, "file", wireDepth, null)];
  }
  const stamp = stampFor({
    segs,
    prop: null,
    rawSeed: v,
    faithful,
    addressable: ctx.addressable,
    dups: ctx.dups,
  });
  if (stamp) {
    row.edit = stamp;
    return [row];
  }
  const shape = shapeClass(v);
  if (
    (shape === "object" || shape === "array") &&
    !secret &&
    ctx.addressable &&
    grammarSafe(segs) &&
    !hasDuplicatePrefix(ctx.dups, segs)
  ) {
    return [row, ...childRows(segs, v as Record<string, unknown> | unknown[], ctx, "file", wireDepth)];
  }
  return [row];
}

// ── Findings (rescue's key stages, in-process) ──────────────────────────────

/** rescue.ts checkKeys replayed on the unified schema (its own checkKeys is
 *  module-private; every primitive it composes is reused verbatim).
 *  Findings carry keys and line numbers, never values. */
export function buildFindings(usableText: string, unified: ConfigSchema, configParamKeys: string[]): { findings: ConfigFindingWire[]; truncated: boolean } {
  const allowed = [
    ...Object.keys(unified),
    ...extractConfigLayerKeys(unified),
    ...EXTRA_KNOWN_KEYS,
    ...configParamKeys,
  ];
  const findings: ConfigFindingWire[] = [];
  let truncated = false;
  const push = (f: ConfigFindingWire): void => {
    if (findings.length >= MAX_CONFIG_FINDINGS) truncated = true;
    else findings.push(f);
  };

  const seen = new Map<string, number>();
  for (const { key, line } of scanTopLevelKeys(usableText)) {
    const norm = normalizeKey(key);
    const first = seen.get(norm);
    if (first !== undefined) {
      push({ type: "duplicate-key", key, line, firstLine: first });
      continue;
    }
    seen.set(norm, line);
    if (removedHit(key)) continue;
    if (!allowed.some((a) => normalizeKey(a) === norm)) {
      const hints = suggestCandidates(norm, allowed.map(normalizeKey), { limit: 3 });
      const real = hints.map((h) => allowed.find((a) => normalizeKey(a) === h)!);
      push({ type: "unknown-key", key, line, ...(real.length > 0 ? { didYouMean: real } : {}) });
    }
  }
  for (const hit of scanKeys(usableText, Number.POSITIVE_INFINITY)) {
    const r = removedHitAt(hit.key, hit.depth);
    if (!r) continue;
    push({
      type: "removed-key",
      key: hit.key,
      line: hit.line,
      // Plain user-facing copy only: the replacement, plus the tombstone's
      // user note when it has one.
      message:
        `"${hit.key}" is no longer read; replaced by "${r.replacement}"` +
        (r.note ? ` (${r.note})` : ""),
    });
  }
  return { findings, truncated };
}

export function fileEntryWire(pathStr: string, report: Awaited<ReturnType<typeof diagnoseConfigFile>>, inUse: boolean): ConfigFileEntryWire {
  const entry: ConfigFileEntryWire = { path: pathStr, inUse, status: report.status };
  if (report.status === "broken") {
    // Parse messages quote the offending token -- FILE BYTES. Scrub the
    // quoted runs (both quote styles) so a file broken after boot can never
    // echo content through the error text; the position wording survives,
    // rescue owns the diagnosis.
    entry.parseError = (report.parseErrorMessage ?? "invalid JSON")
      .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '"…"')
      .slice(0, 200);
    entry.fixable = report.fixable === true;
    if (report.jsoncIssues.length > 0) {
      const byKind = new Map<string, number[]>();
      for (const iss of report.jsoncIssues) {
        const list = byKind.get(iss.kind) ?? [];
        list.push(iss.line);
        byKind.set(iss.kind, list);
      }
      entry.jsoncIssues = Array.from(byKind.entries()).map(([kind, lines]) => ({ kind, lines }));
    }
  }
  return entry;
}
