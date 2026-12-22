// Config snapshot for the webui settings VIEWER (C2S configSnapshot ->
// S2C configSnapshotResult). Computed LIVE per request (the config may have
// changed on disk since startup; the viewer's honest framing is a
// live-at-open read -- every open re-reads the file, but there is no push
// feed, so staleness only ends at the next open/Refresh, never mid-visit).
// The bottom of this file adds the
// settings EDITOR (C2S setConfigKey -> S2C setConfigKeyResult): the file's
// one write path -- editability for EVERY SETTING THE CONFIG FILE CAN AFFECT
// (a schema leaf whose declared layers never read the file -- the CLI-only
// and default-only keys -- is not a setting the panel can write, so it ships
// no row and its write is refused), gated by the two honest refusals +
// schema/shape revalidation + surgical JSONC edit + atomic rescue-verified
// write described there.
//
// Hard rules:
// - The snapshot is READ-ONLY. Zero new config keys anywhere.
// - Diagnostics only: FileReport.rawText and parse-error excerpts NEVER
//   serialize. File bytes are not a viewer deliverable.
// - REDACTION IS THE WHOLE BALLGAME: at this wire boundary every value whose
//   dotted key path names an API key / token / secret (isSecretConfigPath in
//   ./protocol.ts, which covers providers.*.apiKey, webui.apiKey,
//   webSearch.{brave,tavily}ApiKey and the env slots behind them) ships as
//   value null + redacted:true, and container values are walked deep so a
//   secret-shaped entry inside a map (bashTool.env.GITHUB_TOKEN,
//   mcpServers[].env.*) is nulled too. Unknown-key findings carry key + line,
//   never the key's value.
//
// Layer attestation honesty:
// - default: schema literal (getLayerDefault / the property's own `default`);
//   computed (function) defaults ride OMITTED.
// - file: the in-use file's parsed value (normalizeConfigKeys, like the load
//   pipeline; raw `$VAR` references stay un-interpolated -- it is the raw text).
// - env: process.env at request time for the sources the schema declares.
// - cli: the key's declared cliFlag (schema + configRegistry) matched against
//   the live process.argv -- the same argv the parser consumed, so a present
//   flag is honestly attestable. Absent flags ride OMITTED (the registry holds
//   flag definitions, not parsed values; an alias parsed by a custom parse fn
//   is not attestable and is never invented).
// - resolved: core.resolved for core keys (the startup resolution chain),
//   falling back to the merged core.config where extension-resolved keys live.

import path from "node:path";
import fs from "node:fs/promises";
import { diagnoseConfigFile } from "@core/config/rescue.ts";
import { formatKeyPath, normalizeKey, parseKeyPath, spellPath, type KeySeg } from "@core/config/key-path.ts";
import {
  buildChainText,
  editArrayText,
  editConfigText,
  locateJsonStructure,
  verifyEdit,
  type EditMember,
} from "@core/config/json-edit.ts";
import {
  arrayItemsProp,
  buildFindings,
  buildRows,
  cliFlagInArgv,
  collectFileRows,
  collectLeaves,
  fileEntryWire,
  isEditScalarType,
  primitiveArrayItems,
  providerArrayRows,
  providerRows,
  removedHitAt,
  schemaListChrome,
  secretSegs,
  shapeClass,
  wireValue,
  type LeafEntry,
  type RowCtx,
} from "./config-snapshot-rows.ts";
import { stripJsonc } from "@utils/jsonc.ts";
import {
  buildUnifiedSchema,
  CONFIG_SCHEMA,
  type ConfigSchema,
  type CoreConfigWithExtensions,
  type SchemaProperty,
} from "@core/config/schema-loader.ts";
import { normalizeConfigKeys, type CliArgv } from "@core/config/index.ts";
import { resolveConfigDir, DEFAULT_CONFIG_FILENAME } from "@core/config/defaults.ts";
import { diffChanged, type ConfigGeneration, type ConfigStore } from "@core/config/store.ts";
import { configAuditNotice } from "@core/config/audit.ts";
import { reresolveConfig } from "@core/config/reresolve.ts";
import {
  canonEqual,
  hooksForPhase,
  runConfigApplyHook,
  type ApplyHookRunReport,
  type ConfigApplyContext,
} from "@core/config/apply-hooks.ts";
import { compileApprovalRules, type ResolvedUserGateConfig } from "@utils/approvals/rules.ts";
import { getNested } from "@utils/objects.ts";
import { formatError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { discoverExtensionConfigSchemas } from "@core/extensions/extensions.ts";
import { applyContentFilter } from "@core/content-filter.ts";
import { providerDefField } from "@core/config/providers.ts";
import {
  S2C,
  errorFrame,
  errorText,
  MAX_CONFIG_ROWS,
  type ConfigFindingWire,
  type ConfigKeyEntryWire,
  type ConfigListOp,
  type ConfigSectionWire,
  type ConfigSnapshotResultWire,
} from "./protocol.ts";
import { SessionRegistry } from "./session-registry.ts";
import type { RouteContext } from "./route-types.ts";

/** The write-gate tombstone refusal, shared by both write gates (the rescue /
 *  snapshot verdict already owns the file side; the gate must not contradict it
 *  by adding dead bytes). Matches a path SEGMENT: non-topLevelOnly tombstones
 *  judge at any nesting (bashTool.maxToolOutputLines), topLevelOnly ones judge
 *  the ROOT path only (providers[0].temperature keeps writing -- it is the
 *  replacement). No restart hint: a reboot would not make these bytes mean
 *  anything. */
function removedKeyRefusal(keyPath: string, segs: KeySeg[]): string | null {
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (typeof seg !== "string") continue;
    const r = removedHitAt(seg, i + 1);
    if (r) {
      return (
        `"${keyPath}" is a removed key -- no longer read; replaced by "${r.replacement}"` +
        `${r.note ? ` (${r.note})` : ""}; refusing to write dead bytes`
      );
    }
  }
  return null;
}

/** One predicate for byte-faithfulness of a value's SHIP (no secret nulled,
 *  nothing stubbed/truncated, no URL userinfo scrubbed, no depth cut). The
 *  STAMP decision (StampRequest.faithful rides this same wireValue signal)
 *  and the WRITE GATE (applyConfigKeyEditLocked) share it: a wholesale
 *  container write the stamp was withheld for must be refused server-side
 *  too -- hiding the button is not a gate, and writing the shipped summary
 *  back would splice stubs over the user's real bytes -- the invariant is
 *  server-side. Lossy SCALARS are the exception by doctrine:
 *  scalar writes replace the whole token, so they carry a seedless REPLACE
 *  stamp instead of a refusal (fresh value, no seed faithfulness needed). */
function shipFaithful(value: unknown): boolean {
  const r = wireValue(value);
  return !r.hit && !r.lossy;
}

// ── Schema walk ──────────────────────────────────────────────────────────────

/** Extension config schemas selected by the LIVE file's extensionPaths.
 *  Discovery mirrors rescue: extensions the running registry omits (disabled,
 *  excluded, or selected after boot) still own legal config blocks. */
async function discoverFileExtensionSchemas(
  fileConfig: Record<string, unknown> | null,
): Promise<Record<string, Record<string, unknown>>> {
  if (!fileConfig || !Array.isArray(fileConfig.extensionPaths)) return {};
  try {
    return await discoverExtensionConfigSchemas(fileConfig as CoreConfigWithExtensions);
  } catch {
    return {};
  }
}

/** The unified schema for the RUNNING server: core CONFIG_SCHEMA plus the
 *  extension schemas registered on core.configRegistry (extractSchemaDefaults
 *  keeps each configSchema entry's layers on param.schema), optionally
 *  completed with schemas discovered from the live file's extensionPaths. */
function unifiedSchemaFor(
  core: CoreContext,
  discovered?: Record<string, Record<string, unknown>>,
): ConfigSchema {
  const params = core.configRegistry?.getConfigParams?.() ?? [];
  const configSchema: Record<string, unknown> = {};
  for (const p of params) {
    if (p.schema && typeof p.schema === "object") configSchema[p.key] = p.schema;
  }
  if (discovered) {
    const known = new Set(
      [...Object.keys(CONFIG_SCHEMA), ...Object.keys(configSchema)].map(normalizeKey),
    );
    for (const [key, schema] of Object.entries(discovered)) {
      const norm = normalizeKey(key);
      if (known.has(norm)) continue;
      configSchema[key] = schema;
      known.add(norm);
    }
  }
  return buildUnifiedSchema(Object.keys(configSchema).length > 0 ? [{ configSchema }] : undefined);
}

/** A parsed-file overlay for write/list gates: the live file's extensionPaths
 *  can select extensions the running registry never registered (disabled or
 *  added since boot). Best-effort -- a malformed tree leaves the base schema. */
async function unifiedSchemaForText(
  core: CoreContext,
  parsedText: string | null,
  base: ConfigSchema,
): Promise<ConfigSchema> {
  if (parsedText === null) return base;
  let fileConfig: Record<string, unknown>;
  try {
    fileConfig = normalizeConfigKeys(JSON.parse(parsedText)) as Record<string, unknown>;
  } catch {
    return base;
  }
  const discovered = await discoverFileExtensionSchemas(fileConfig);
  return Object.keys(discovered).length > 0
    ? unifiedSchemaFor(core, discovered)
    : base;
}

/** THE shared config-file-reachability predicate.
 *  resolveKey walks ONLY the declared layers chain, so a leaf that declares
 *  layers but none of them reads the settings file can never be affected by
 *  one: a cli-only key resolves from its flag and a default-only key never
 *  moves at all -- writing either lands dead bytes. Such leaves ship no row
 *  and accept no write, in core and in every extension section, unconditionally
 *  (a flag present in argv does not resurrect the row: the cli-slot
 *  attestation retires with it). Leaves declaring NO layers stay visible --
 *  they inherit resolution from their parent section's config layer. Consulted
 *  by the row-emission loop AND both write gates. */
export function notFileResolvable(prop: SchemaProperty | null | undefined): boolean {
  const layers = prop?.layers;
  return layers !== undefined && layers.length > 0 && !layers.some((l) => l.source === "config");
}

/** Honest refusal for one of those keys, shipped by both write gates. It names
 *  the source that actually decides the value -- the declared flag for a cli
 *  layer (the property's own cliFlag, else the registry's flag table: the same
 *  table the row builder consults) -- and says plainly that the file entry
 *  would be ignored. No needsRestart, no restart hint: a reboot would not make
 *  the bytes mean anything. */
function notSettableFromFileDialog(keyPath: string, prop: SchemaProperty, core: CoreContext): string {
  if ((prop.layers ?? []).some((l) => l.source === "cli")) {
    const flag =
      prop.cliFlag?.long ??
      (core.configRegistry?.getCliFlags?.() ?? []).find((f) => normalizeKey(f.key ?? "") === normalizeKey(keyPath))?.long;
    return `"${keyPath}" is not settable from the config file -- it resolves from ${flag ?? "the command line"}; a settings.json entry would be ignored`;
  }
  return `"${keyPath}" is not resolvable from the config file; the entry would be ignored`;
}

/** The write-side form of the ship filter, shared by setConfigKey and
 *  editConfigList: walk the path's schema ancestors (trailing array indices
 *  stripped, so an ELEMENT of a hidden list inherits its key's posture) and
 *  refuse on the first config-file-unreachable LEAF the schema declares. Only
 *  leaves decide -- an interior node's own layers govern the container's value,
 *  never its children, whose layers are consulted against the config by
 *  resolveNestedProperties (the row filter drops leaves for the same reason).
 *  Null when the path is file-reachable. */
function unreachableLeaf(unified: ConfigSchema, segs: KeySeg[]): SchemaProperty | null {
  for (let d = segs.length; d >= 1; d--) {
    const prefix = segs.slice(0, d);
    while (prefix.length > 0 && typeof prefix[prefix.length - 1] === "number") prefix.pop();
    if (prefix.length === 0) continue;
    const prop = findLeafProp(unified, prefix);
    if (prop && (!prop.properties || Object.keys(prop.properties).length === 0) && notFileResolvable(prop)) return prop;
  }
  return null;
}

/** The locator member list (indexed, see locateJsonStructure) reduced to the
 *  spellings that occur MORE THAN ONCE: every path under (or equal to) one
 *  of those is ambiguous and stays un-stamped. */
function collectDuplicatePaths(members: EditMember[]): Set<string> {
  const counts = new Map<string, number>();
  for (const m of members) counts.set(spellPath(m.segs), (counts.get(spellPath(m.segs)) ?? 0) + 1);
  const dups = new Set<string>();
  for (const [sp, c] of counts) if (c > 1) dups.add(sp);
  return dups;
}

// ── Files ───────────────────────────────────────────────────────────────────

/** The in-use config file: an explicit --config/-f on the live argv (the same
 *  argv loadConfig consumed) wins, else <configDir>/defaults.json. Other
 *  chain candidates stay `hotdog rescue`'s job -- the viewer reports what the
 *  running server actually reads. */
function inUseConfigPath(argv: string[], configDir: string): string {
  const hit = cliFlagInArgv(argv, { long: "--config", short: "-f", type: "string" });
  if (typeof hit?.value === "string" && hit.value) return path.resolve(hit.value);
  return path.join(configDir, DEFAULT_CONFIG_FILENAME);
}

// ── Snapshot build + handler ────────────────────────────────────────────────

/** Compute the live snapshot payload (pure read: config files, process.env,
 *  process.argv, the registries and the resolved config). Exported for tests. */
export async function buildConfigSnapshot(
  core: CoreContext,
  opts: { argv?: string[] } = {},
): Promise<Omit<ConfigSnapshotResultWire, "type">> {
  const argv = opts.argv ?? process.argv;
  const configDir = (typeof core.resolved?.configDir === "string" && core.resolved.configDir) || resolveConfigDir();
  const inUsePath = inUseConfigPath(argv, configDir);

  const report = await diagnoseConfigFile(inUsePath);
  const files = [fileEntryWire(inUsePath, report, true)];

  // Key checks need text that parses (original or JSONC-repaired) -- exactly
  // runRescue's usableText gate.
  let fileConfig: Record<string, unknown> | null = null;
  let findings: ConfigFindingWire[] = [];
  let truncatedFindings = false;
  let unified = unifiedSchemaFor(core);
  const configParamKeys = (core.configRegistry?.getConfigParams?.() ?? []).map((p) => p.key);
  if (report.parsedText !== null) {
    try {
      fileConfig = normalizeConfigKeys(JSON.parse(report.parsedText)) as Record<string, unknown>;
    } catch {
      // diagnoseConfigFile already attests parseability; a racing rewrite can
      // still land unparseable bytes -- treat it as "no file layer" and keep
      // every other slot honest.
      fileConfig = null;
    }
    const discovered = await discoverFileExtensionSchemas(fileConfig);
    if (Object.keys(discovered).length > 0) {
      unified = unifiedSchemaFor(core, discovered);
    }
    const r = buildFindings(report.parsedText, unified, configParamKeys);
    findings = r.findings;
    truncatedFindings = r.truncated;
  }

  // Flag table the registry holds for extension-registered flags (core schema
  // flags carry cliFlag on the property itself).
  const registryFlags = new Map<string, { long: string; short?: string; type?: string }>();
  for (const f of core.configRegistry?.getCliFlags?.() ?? []) {
    if (f.key && !registryFlags.has(f.key)) {
      registryFlags.set(f.key, { long: f.long, short: f.short, type: f.type });
    }
  }

  // Addressability (class-B refusal, shared by every row stamp): the locator
  // must be able to walk the in-use file's OWN bytes. A missing file is
  // addressable (the write path creates it); an un-walkable one stamps
  // nothing. The same member list yields the duplicated paths whose whole
  // subtree stays un-stamped.
  const located = report.status === "missing" ? null : locateJsonStructure(report.rawText);
  const dups = located ? collectDuplicatePaths(located.members) : new Set<string>();
  const addressable = report.status === "missing" || located !== null;

  const ctx: RowCtx = { fileConfig, core, argv, registryFlags, dups, addressable };

  // Schema leaves drive the row set; their paths (and interiors) also tell
  // the file walk what the schema already owns.
  const allLeaves: LeafEntry[] = [];
  for (const [topKey, topProp] of Object.entries(unified)) collectLeaves(topKey, topProp, allLeaves);
  const covered = new Set<string>();
  const interiors = new Set<string>();
  for (const leaf of allLeaves) {
    const segs = parseKeyPath(leaf.path);
    if (!segs) continue;
    covered.add(spellPath(segs));
    for (let d = 1; d < segs.length; d++) interiors.add(spellPath(segs.slice(0, d)));
  }

  const sections: ConfigSectionWire[] = [];
  const sectionFor = (name: string): ConfigSectionWire => {
    let s = sections.find((x) => x.name === name);
    if (!s) {
      s = { name, rows: [] };
      sections.push(s);
    }
    return s;
  };

  let rowCount = 0;
  let truncatedRows = false;
  const addRow = (sectionName: string, row: ConfigKeyEntryWire): boolean => {
    if (rowCount >= MAX_CONFIG_ROWS) {
      truncatedRows = true;
      return false;
    }
    sectionFor(sectionName).rows.push(row);
    rowCount++;
    return true;
  };
  const sectionNameOf = (topKey: string): string => (Object.hasOwn(CONFIG_SCHEMA, topKey) ? "core" : topKey);

  for (const leaf of allLeaves) {
    // THE SHIP FILTER: a leaf the config file cannot
    // affect ships no row, so the panel never offers a file write for it (and
    // the rail counts, the search and the every-row stamp sweep simply lose it
    // -- the client renders what arrives, zero webui changes). Still collected
    // above, so `covered` keeps the path schema-owned: a stale file byte for
    // one rides silent + unknown-key-free, never as a file-only row.
    if (notFileResolvable(leaf.prop)) continue;
    for (const row of buildRows(leaf, ctx)) {
      if (!addRow(sectionNameOf(leaf.path.split(".")[0]!), row)) break;
    }
  }

  // File-only rows: unknown keys, passthrough blocks (the providers array
  // edits as providers[0].url here), unknown members inside known objects.
  if (fileConfig) {
    const fileGroups: Array<{ segs: KeySeg[]; rows: ConfigKeyEntryWire[] }> = [];
    collectFileRows(fileConfig, [], covered, interiors, ctx, 0, fileGroups);
    for (const g of fileGroups) {
      const top = g.segs[0];
      const name = sectionNameOf(typeof top === "string" ? top : "");
      // The providers passthrough gets the CARD shape (chrome rows + always-
      // expanded fields + known-but-absent create rows) instead of the
      // generic dump-or-container walk. Exact-key match: a "Providers"
      // misspelling keeps the unknown-key story as before.
      const rows =
        g.rows.length > 0 && typeof top === "string" && top === "providers" && Array.isArray(fileConfig.providers)
          ? providerArrayRows(fileConfig.providers, g.rows[0]!, ctx)
          : g.rows;
      for (const row of rows) {
        if (!addRow(name, row)) break;
      }
    }
  }

  // Provider fallback: startup-resolved name-keyed rows, only when the file
  // does not itself carry the array (the file walk owns it when it does).
  // These rows are class-B (the write target has no such path): honest hint,
  // no affordance.
  if (!Array.isArray(fileConfig?.providers)) {
    for (const row of providerRows(core)) {
      if (!addRow("providers", row)) break;
    }
  }

  const payload = {
    ts: Date.now(),
    configDir,
    files,
    findings,
    sections,
    ...(truncatedFindings || truncatedRows ? { truncated: true } : {}),
  };
  return applyContentFilter(core.hooks, "diagnostic", payload, {
    surface: "webui.configSnapshot",
    format: "json",
  }) as Omit<ConfigSnapshotResultWire, "type">;
}

function filteredConfigReply<T extends Record<string, unknown>>(core: CoreContext, frame: T): T {
  return applyContentFilter(core.hooks, "diagnostic", frame, {
    surface: "webui.configSnapshot",
    format: "json",
  }) as T;
}

export async function handleConfigSnapshot(ctx: RouteContext): Promise<void> {
  const { ws, msg, core } = ctx;
  const requestId = typeof msg.requestId === "number" ? msg.requestId : undefined;
  // Awaited for the settle contract: this reads the config file off disk.
  await buildConfigSnapshot(core)
    .then((payload) => {
      // requestId rides last so an echoed non-number (undefined) simply
      // drops out of the JSON instead of shadowing the payload.
      SessionRegistry.sendSafe(ws, filteredConfigReply(core, {
        ...payload,
        type: S2C.CONFIG_SNAPSHOT_RESULT,
        requestId,
      }));
    })
    .catch((err: unknown) => {
      logger.warn(`[websocket] configSnapshot failed: ${formatError(err)}`);
      SessionRegistry.sendSafe(ws, errorFrame(err));
    });
}

// ── Settings EDITOR (C2S setConfigKey → S2C setConfigKeyResult) ────────────
// Owner ruling (2026-11-09, scoped honestly 2026-11-11): every setting the
// CONFIG FILE CAN AFFECT is editable -- the whitelist is retired.
// Config-file-unreachable leaves (notFileResolvable: layers, none of them the
// file) never reach this path: no row, and both write gates refuse them before
// any byte moves. The invariant moved from a constant list to the STAMP: every
// row the snapshot renders carries row.edit except the two honest refusals
// (class A: the shipped payload is a redacted/stubbed summary, never the
// bytes -- editing it would write stubs over real values; class B: the
// surgical locator cannot address the path -- duplicated key, un-walkable
// file, un-spellable key). Raw-JSON editing of the FILE is still REJECTED:
// the browser never sends a file, a path, or a blob -- only a config keyPath
// (dotted, with `[i]` array indices) and one value (scalar `value`, or
// `valueText` for JSON containers and writeOnly secret replaces).
//
// The write path, in order, each stage refusing before any byte moves:
// 1. PATH + CHANNEL: keyPath must parse (parseKeyPath); scalars ride
//    `value`, containers/secrets ride `valueText`. A writeOnly (secret-shaped)
//    path accepts ONLY a non-empty valueText ("no new value entered") -- and
//    its reply never carries the new or the old bytes (success echoes
//    value:null + redacted:true; the sentinel sweep covers write replies).
// 2. VALIDATION: where a schema leaf exists, the value is revalidated against
//    the RUNNING server's unified CONFIG_SCHEMA (type + declared bounds);
//    where none exists (unknown keys, providers, container children), the
//    CURRENT file value is the gate: scalars must keep their primitive kind,
//    containers must JSON.parse AND keep their shape class (object stays
//    object, array stays array). An unknown key absent from the file has
//    nothing to validate against -- refused (fail closed; the file remains
//    the interface, rescue rechecks it after every write).
// 3. SURGICAL JSONC EDIT: the single target value's byte range is located in
//    the file's ORIGINAL text and swapped; nothing else is re-emitted.
//    Comments, key order, indentation, blank lines, trailing commas are user
//    data and survive byte-identical -- for a CONTAINER splice the replaced
//    range is the whole value, so comments INSIDE that value legitimately go
//    with it (the value was replaced) while siblings' and the surrounding
//    comments survive untouched. Locating fails CLOSED on any ambiguity:
//    duplicate target, duplicate ancestor segment, a non-object ancestor
//    where the path needs one, or grammar the locator cannot follow (the
//    file must also pass rescue's usableText gate first).
// 4. ATOMIC WRITE + VERIFY: temp file in the same dir + rename (pin-store
//    idiom). After the rename the file is re-read, re-parsed, and the target
//    must resolve to exactly one occurrence carrying the value written (deep
//    JSON comparison for containers). Any post-write failure restores the
//    exact pre-write bytes (rollback) and reports ok:false -- the restore
//    itself is re-verified, so the reply never claims a restore over bytes a
//    cross-process writer moved in. The whole read->write->verify->rollback
//    chain holds a module-level in-process lock (concurrent saves compose
//    instead of interleaving, across every value kind).
// 5. HONESTY: success carries needsRestart:true -- config resolves at
//    startup, so the running server NEVER claims live effect.

/** The schema property for a parsed keyPath in the unified schema. Null when
 *  the path is not a declared leaf (an array index is never one) -- the write
 *  path then falls back to the file shape as the validation gate.
 *  Keys resolve through normalizeKey, the SAME equivalence the locator
 *  (spellPath), fileRawValue and rescue use: "core-tools" === "coreTools".
 *  Byte-exact schema lookup here would let the alias spelling skip the
 *  declared type/bounds gate and write a value startup revalidation would
 *  then reject -- an ACKed save guaranteeing a dead daemon. */
function findLeafProp(unified: ConfigSchema, segs: KeySeg[]): SchemaProperty | null {
  if (segs.length === 0 || typeof segs[0] === "number") return null;
  const rootKey = Object.keys(unified).find((k) => normalizeKey(k) === normalizeKey(segs[0] as string));
  if (rootKey === undefined) return null;
  let prop: SchemaProperty | undefined = unified[rootKey];
  for (let i = 1; i < segs.length; i++) {
    const s = segs[i]!;
    if (typeof s === "number") return null; // array element: below any schema leaf
    const hit = Object.keys(prop?.properties ?? {}).find((k) => normalizeKey(k) === normalizeKey(s));
    prop = hit !== undefined ? prop!.properties![hit] : undefined;
  }
  return prop ?? null;
}

/** The schema property that governs the ITEM an indexed path addresses:
 *  walks `items` on every array hop ("ports[2]" -> ports.items,
 *  "servers[0].ports[1]" -> servers.items.properties.ports.items). Null when
 *  the path is not an array element or the schema declares no items -- the
 *  element gate then falls back to the file's shape (the file-only doctrine,
 *  same as the shape-derived element STAMP). */
function findItemProp(unified: ConfigSchema, segs: KeySeg[]): SchemaProperty | null {
  if (segs.length === 0 || typeof segs[0] === "number") return null;
  const rootKey = Object.keys(unified).find((k) => normalizeKey(k) === normalizeKey(segs[0] as string));
  if (rootKey === undefined) return null;
  let prop: SchemaProperty | undefined = unified[rootKey];
  for (let i = 1; i < segs.length; i++) {
    const s = segs[i]!;
    if (typeof s === "number") {
      if (prop?.type !== "array" || prop.items === undefined) return null;
      prop = prop.items;
    } else {
      const hit = Object.keys(prop?.properties ?? {}).find((k) => normalizeKey(k) === normalizeKey(s));
      prop = hit !== undefined ? prop!.properties![hit] : undefined;
    }
  }
  return prop ?? null;
}

type EditScalar = string | number | boolean;

/** Server-side validation against the schema's declared type + bounds. The
 *  error strings ride the reply and render verbatim -- they name the key and
 *  what it wanted, nothing else. */
function validateEditValue(type: string, value: unknown, prop: SchemaProperty, keyPath: string): string | null {
  switch (type) {
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `invalid value for "${keyPath}": expected a number`;
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `invalid value for "${keyPath}": expected a whole number`;
      break;
    case "boolean":
      if (typeof value !== "boolean") return `invalid value for "${keyPath}": expected true or false`;
      break;
    case "string":
      if (typeof value !== "string") return `invalid value for "${keyPath}": expected a string`;
      break;
    default:
      return `"${keyPath}" is not a scalar in the schema -- refusing to write`;
  }
  if (typeof value === "number") {
    if (prop.minimum !== undefined && value < prop.minimum) return `"${keyPath}" must be >= ${prop.minimum} (got ${value})`;
    if (prop.maximum !== undefined && value > prop.maximum) return `"${keyPath}" must be <= ${prop.maximum} (got ${value})`;
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enum.includes(value as string)) {
    return `"${keyPath}" must be one of: ${prop.enum.join(", ")} (got ${JSON.stringify(value)})`;
  }
  return null;
}


/** The fs surface the write path uses, injectable for the rollback test (no
 *  mock.module in this repo). Production always gets the real promises fs. */
export interface ConfigEditDeps {
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, data: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  unlink: (path: string) => Promise<void>;
}

const realConfigEditDeps: ConfigEditDeps = {
  readFile: (p) => fs.readFile(p, "utf-8"),
  writeFile: (p, data) => fs.writeFile(p, data, "utf-8"),
  rename: (from, to) => fs.rename(from, to),
  unlink: (p) => fs.unlink(p),
};

/** Attestation classes (the wire type lives in ./protocol.ts; the write
 *  path produces the same union). */
type ConfigAppliedClass = "live" | "rebind" | "next-session" | "restart-required";

export type ConfigKeyEditOutcome =
  | {
      ok: true;
      /** LEGACY shim, DERIVED from `applied` at reply build, never maintained
       *  by hand: true iff applied === "restart-required". */
      needsRestart: boolean;
      /** What actually happened in THIS process for THIS write. */
      applied: ConfigAppliedClass;
      /** Human one-liners rendered verbatim under the row; the last-good
       *  error text rides here (the wire type has no liveApplyError field). */
      appliedNotices?: string[];
      /** Per-hook ledger for this batch; omitted when no hook ran. */
      applyHooks?: ApplyHookRunReport[];
      value?: EditScalar | null;
      valueText?: string;
      redacted?: true;
    }
  | { ok: false; error: string };

/** What the write path receives from the frame: scalars ride `value`;
 *  JSON containers and writeOnly secret replaces ride `valueText`. */
export interface ConfigKeyEditInput {
  value?: unknown;
  valueText?: unknown;
}

/** Unique-per-writer temp name (pin-store idiom: sibling processes never
 *  truncate each other's in-flight file; the in-process counter keeps two
 *  concurrent edits from sharing one). */
let configEditSeq = 0;

/** In-process promise mutex: the whole read->splice->verify->(rollback)
 *  chain runs ONE at a time (FIFO by arrival), so two concurrent
 *  setConfigKey calls cannot interleave -- unserialized, the loser's
 *  rollback restored its own stale pre-write bytes over the winner's ACKED
 *  value. The lock also keeps the temp-name contract honest: only one chain
 *  is ever mid-write. CROSS-PROCESS writers (a second daemon, rescue, an
 *  editor saving the same file) stay OUTSIDE any lock this module can hold;
 *  the post-write verify and the rollback re-verify below are what bound
 *  them. */
let configEditTail: Promise<unknown> = Promise.resolve();

function withConfigEditLock<T>(task: () => Promise<T>): Promise<T> {
  const run = configEditTail.then(task, task);
  // The chain survives its task failing (enqueuePrompt idiom): the NEXT edit
  // must not inherit a rejected tail -- its own errors are its own.
  configEditTail = run.catch(() => {});
  return run;
}

/** Serialized entry point: see withConfigEditLock. Exported for tests.
 *  `opts.actor`: the writing panel's session id, threaded to
 *  the audit lines of the trust-class hooks; tests/direct callers omit it. */
export function applyConfigKeyEdit(
  core: CoreContext,
  keyPath: string,
  input: ConfigKeyEditInput,
  opts: { argv?: string[]; deps?: ConfigEditDeps; actor?: string } = {},
): Promise<ConfigKeyEditOutcome> {
  return withConfigEditLock(() => applyConfigKeyEditLocked(core, keyPath, input, opts));
}

/** Read the raw value the PARSED in-use file holds at segs (normalized-key
 *  walking, exactly like the load pipeline sees it). The shape gate's
 *  reference: what is there now decides what may be written. */
function fileRawValue(parsed: unknown, segs: KeySeg[]): { found: boolean; value: unknown } {
  let cur: unknown = parsed;
  for (const s of segs) {
    if (typeof s === "number") {
      if (!Array.isArray(cur) || s >= cur.length) return { found: false, value: undefined };
      cur = cur[s];
    } else {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return { found: false, value: undefined };
      const hitKey = Object.keys(cur as object).find((k) => normalizeKey(k) === normalizeKey(s));
      if (hitKey === undefined) return { found: false, value: undefined };
      cur = (cur as Record<string, unknown>)[hitKey];
    }
  }
  return { found: true, value: cur };
}

const shapeWord = (s: "object" | "array" | "null" | "scalar"): string =>
  s === "array" ? "an array" : s === "null" ? "null" : s === "scalar" ? "a different scalar" : "an object";

/** The provider array as the PARSED file spells it (normalized-key lookup,
 *  the loader's equivalence). undefined: absent; the value otherwise (the
 *  caller decides whether it is an array). */
function parsedProviders(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const hitKey = Object.keys(parsed as object).find((k) => normalizeKey(k) === "providers");
  return hitKey === undefined ? undefined : (parsed as Record<string, unknown>)[hitKey];
}

/** True when the path addresses the providers ARRAY itself or one of its
 *  OBJECT elements -- the snapshot's card chrome (heading / card header).
 *  The snapshot never stamps these and the write gate refuses the wholesale
 *  container write; the element's FIELDS stay individually writable. */
function providerListChromePath(segs: KeySeg[], parsedFile: unknown): boolean {
  if (typeof segs[0] !== "string" || normalizeKey(segs[0]) !== "providers") return false;
  const providers = parsedProviders(parsedFile);
  if (segs.length === 1) return Array.isArray(providers);
  if (segs.length === 2 && typeof segs[1] === "number") {
    const el = Array.isArray(providers) ? providers[segs[1]] : undefined;
    return el !== null && typeof el === "object" && !Array.isArray(el);
  }
  return false;
}

/** The declared ProviderDef child this path would CREATE: set when segs is
 *  providers[<i>].<knownField>, the provider ELEMENT exists in the file as an
 *  object, and the field is not there yet (normalized comparison, loader
 *  semantics). undefined otherwise -- everything else fail-closes as before. */
function providerChildCreateTarget(segs: KeySeg[], parsedFile: unknown): { type: "string" | "boolean" | "number" | "json" } | undefined {
  if (segs.length !== 3 || typeof segs[0] !== "string" || normalizeKey(segs[0]) !== "providers" || typeof segs[1] !== "number") {
    return undefined;
  }
  const providers = parsedProviders(parsedFile);
  if (!Array.isArray(providers)) return undefined;
  const el: unknown = providers[segs[1]];
  if (el === null || typeof el !== "object" || Array.isArray(el)) return undefined;
  const field = String(segs[2]);
  for (const k of Object.keys(el as object)) {
    if (normalizeKey(k) === normalizeKey(field)) return undefined; // present: the normal write path owns it
  }
  const def = providerDefField(field);
  return def ? { type: def.type } : undefined;
}

/**
 * The whole edit, from keyPath to persisted byte. Only ever touches the ONE
 * resolved config file path (the snapshot's in-use path: explicit --config/-f
 * on the live argv, else <configDir>/defaults.json). Runs under the
 * module-level edit lock; never call it outside withConfigEditLock.
 */
async function applyConfigKeyEditLocked(
  core: CoreContext,
  keyPath: string,
  input: ConfigKeyEditInput,
  opts: { argv?: string[]; deps?: ConfigEditDeps; actor?: string } = {},
): Promise<ConfigKeyEditOutcome> {
  const deps = opts.deps ?? realConfigEditDeps;
  const argv = opts.argv ?? process.argv;
  const configDir = (typeof core.resolved?.configDir === "string" && core.resolved.configDir) || resolveConfigDir();
  const filePath = inUseConfigPath(argv, configDir);
  const refusal = `edit in file: ${filePath} (hotdog rescue validates it)`;

  // 1. Path grammar + writeOnly channel. The browser spells config paths,
  //    never filesystem paths; `providers[0].url` is as addressable as
  //    webui.port. A secret-shaped path accepts ONLY a non-empty valueText:
  //    the box REPLACES sight-unseen, and nothing may echo the bytes (the
  //    outcome below carries value:null + redacted:true, never the text).
  const segs = parseKeyPath(keyPath);
  if (!segs || segs.length === 0) {
    return { ok: false, error: `"${keyPath}" is not an addressable config path -- ${refusal}` };
  }
  const scalar = input.value;
  const text = input.valueText;
  const hasScalar = typeof scalar === "string" || typeof scalar === "number" || typeof scalar === "boolean";
  const hasText = typeof text === "string";
  if (hasScalar && hasText) {
    // The channels are exclusive: a frame carrying both has no honest
    // "the client meant X" to fall back on. Refuse it at the gate.
    return { ok: false, error: `"${keyPath}" frame carries both value and valueText -- send exactly one` };
  }
  const secret = secretSegs(segs);
  if (secret && (!hasText || (text as string) === "")) {
    return { ok: false, error: `refusing to write "${keyPath}": no new value entered` };
  }

  // 1b. NOT REACHABLE FROM THE FILE (same predicate that retired the row). The
  //     panel cannot offer these keys any more, but the gate is the gate: a
  //     stale tab, a scripted client or an older bundle can still replay the
  //     keyPath, and writing dead bytes is exactly the lie the row filter
  //     exists to stop. Resolved off the RUNNING server's schema before the
  //     file is even opened (zero bytes touched, zero restart promised -- a
  //     restart would not make the entry mean anything).
  let unified = unifiedSchemaFor(core);
  const hidden = unreachableLeaf(unified, segs);
  if (hidden) return { ok: false, error: notSettableFromFileDialog(keyPath, hidden, core) };
  // Tombstone gate (shares rescue's table): a retired key gets the named
  // REMOVED verdict from diagnose and NO new bytes from the write path --
  // the same dead-bytes rule the row filter applies, refused before the
  // schema lookup and before the file is opened.
  const dead = removedKeyRefusal(keyPath, segs);
  if (dead) return { ok: false, error: dead };
  let prop = findLeafProp(unified, segs);

  // 2. Read the file (the one write target) and gate on rescue's verdict.
  const report = await diagnoseConfigFile(filePath);
  const hadFile = report.status !== "missing";
  if (hadFile && report.parsedText === null) {
    return { ok: false, error: `config file does not parse -- refusing to write; run "hotdog rescue" (${refusal})` };
  }

  // 2b. Complete the schema from the file's extensionPaths: an extension the
  //     running registry omitted (disabled, excluded, or selected after boot)
  //     still owns its real switch/settings schema for the write gate.
  unified = await unifiedSchemaForText(core, report.parsedText, unified);
  const hiddenFromFile = unreachableLeaf(unified, segs);
  if (hiddenFromFile) return { ok: false, error: notSettableFromFileDialog(keyPath, hiddenFromFile, core) };
  prop = findLeafProp(unified, segs);

  // 3. What the file holds there now (the shape/kind gate for file-only and
  //    schema-container paths; JSON.parse makes a duplicate's later value win,
  //    which editConfigText's duplicate refusal then refuses outright).
  let parsedFile: unknown;
  try {
    parsedFile = report.parsedText === null ? undefined : JSON.parse(report.parsedText);
  } catch {
    parsedFile = undefined;
  }
  const cur = parsedFile === undefined ? { found: false, value: undefined } : fileRawValue(parsedFile, segs);
  const fileShape = cur.found ? shapeClass(cur.value) : undefined;

  // 4. Kind resolution + validation -> newValueText + canonical + echo.
  const schemaKind =
    prop && (!prop.properties || Object.keys(prop.properties).length === 0)
      ? prop.type === "array"
        ? "array"
        : prop.type === "object"
          ? "object"
          : isEditScalarType(prop.type)
            ? "scalar"
            : undefined
      : undefined;

  if (schemaKind !== undefined && fileShape !== undefined) {
    const shapeOk =
      (schemaKind === "scalar" && fileShape === "scalar") ||
      ((schemaKind === "object" || schemaKind === "array") && schemaKind === fileShape);
    if (!shapeOk) {
      return {
        ok: false,
        error: `"${keyPath}" holds ${shapeWord(fileShape)} in the file but the schema declares a ${schemaKind} -- refusing to re-shape it (${refusal})`,
      };
    }
  }

  // REFUSAL A ENFORCED AT THE GATE, not merely hidden in the UI: a wholesale
  // CONTAINER write whose CURRENT value ships summarized (secret entries
  // nulled, long strings stubbed, URL userinfo scrubbed inside) would splice
  // that summary over the user's real bytes. The gate is the SAME predicate
  // that withheld the stamp (shipFaithful / wireValue hit+lossy): every row
  // the snapshot stamps accepts a write; a scripted or buggy client replaying
  // the shipped stub gets an honest refusal with zero file change. The
  // secrets themselves stay editable WHERE the doctrine put them: their own
  // per-row REPLACE boxes (children of the refused container).
  const containerTarget =
    schemaKind === "object" ||
    schemaKind === "array" ||
    (cur.found && (fileShape === "object" || fileShape === "array"));
  if (!secret && cur.found && containerTarget && !shipFaithful(cur.value)) {
    return {
      ok: false,
      error: `"${keyPath}" holds values the snapshot redacts or summarizes inside -- refusing to write a summary over the real bytes; edit its fields on their own rows (${refusal})`,
    };
  }

  // PROVIDER LIST chrome: the providers array itself and its element rows are
  // the snapshot's CARD chrome (section heading / card header) -- the panel
  // never ships a wholesale-write stamp for them, so the gate refuses them
  // too (stamp predicate = write gate). Provider lists change through the
  // field rows and the editConfigList add/remove ops, not a bulk container
  // splice.
  if (cur.found && containerTarget && providerListChromePath(segs, parsedFile)) {
    return {
      ok: false,
      error: `"${keyPath}" is provider-list chrome -- the panel edits provider FIELDS on their own rows and changes the list with Add provider / Remove (${refusal})`,
    };
  }

  // Known ProviderDef child ABSENT from an existing provider element: the
  // card row ships a create-on-write stamp (providers[i].url-style); the
  // staged transaction inserts the member into the element object. This is
  // the gate half of that stamp -- the declared kind validates the fresh
  // value, and nothing else creates array-element children (fail closed).
  const provCreate = cur.found ? undefined : providerChildCreateTarget(segs, parsedFile);

  // ARRAY LIST chrome: a primitive-valued array in the file, or an ABSENT
  // schema-declared list, renders as chrome (heading row without a stamp;
  // the elements are the rows, editConfigList appends/removes). The gate
  // matches the stamp: the bulk splice is refused and the honest text names
  // the interface. It also fires for SECRET-shaped primitive arrays -- the
  // secret short-circuit below must not smuggle a bulk array replace past
  // the chrome (per-element REPLACE rows own those).
  const listChromeTarget =
    (cur.found && fileShape === "array" && primitiveArrayItems(cur.value) !== null) ||
    (!cur.found && provCreate === undefined && schemaListChrome(prop));
  if (listChromeTarget) {
    return {
      ok: false,
      error: `"${keyPath}" is an array-list chrome row -- the panel edits the ELEMENTS on their own rows (${keyPath}[0], ...) and changes the list with append/remove (${refusal})`,
    };
  }

  let newValueText: string;
  let canonical: unknown;
  let echo: { value?: EditScalar | null; valueText?: string; redacted?: true };

  if (secret) {
    // The writeOnly REPLACE: a JSON string in whatever slot the path holds.
    // An unknown secret absent from the file on a server with no schema for
    // it has nothing to validate against -- fail closed like any unknown.
    // The one exception the snapshot may stamp: a provider element's own
    // declared apiKey child (the card's REPLACE row -- provCreate below).
    if (!prop && !cur.found && !provCreate) {
      return {
        ok: false,
        error: `no schema entry for "${keyPath}" on this server and no value in the file -- refusing to write (${refusal})`,
      };
    }
    const newSecret = text as string;
    newValueText = JSON.stringify(newSecret);
    canonical = newSecret;
    echo = { value: null, redacted: true }; // NEVER the bytes -- new or old
  } else if (schemaKind === "scalar") {
    if (!hasScalar) {
      return { ok: false, error: "value must be a string, number, or boolean" };
    }
    const invalid = validateEditValue(prop!.type as string, scalar, prop!, keyPath);
    if (invalid) return { ok: false, error: invalid };
    newValueText = JSON.stringify(scalar);
    canonical = scalar;
    echo = { value: scalar as EditScalar };
  } else if (schemaKind === "object" || schemaKind === "array") {
    if (!hasText) {
      return { ok: false, error: `"${keyPath}" is a ${schemaKind} -- send the new value as JSON text (valueText)` };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text as string);
    } catch (err) {
      return { ok: false, error: `"${keyPath}": invalid JSON -- ${errorText(err)}` };
    }
    if (shapeClass(parsedJson) !== schemaKind) {
      return {
        ok: false,
        error: `"${keyPath}" must stay ${shapeWord(schemaKind)} -- the new JSON is ${shapeWord(shapeClass(parsedJson) ?? "null")}`,
      };
    }
    newValueText = text as string; // user formatting survives inside the replaced range
    canonical = parsedJson;
    echo = { valueText: text as string };
  } else if (cur.found && (fileShape === "object" || fileShape === "array")) {
    // File-only container (unknown key, providers element, env map...): the
    // file shape is the gate -- parse + same shape class.
    if (!hasText) {
      return { ok: false, error: `"${keyPath}" is a ${fileShape} -- send the new value as JSON text (valueText)` };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text as string);
    } catch (err) {
      return { ok: false, error: `"${keyPath}": invalid JSON -- ${errorText(err)}` };
    }
    if (shapeClass(parsedJson) !== fileShape) {
      return {
        ok: false,
        error: `"${keyPath}" must stay ${shapeWord(fileShape)} -- the new JSON is ${shapeWord(shapeClass(parsedJson) ?? "null")}`,
      };
    }
    newValueText = text as string;
    canonical = parsedJson;
    echo = { valueText: text as string };
  } else if (cur.found && fileShape === "scalar") {
    // File-only scalar (unknown key, env entry): validate by the channel's
    // scalar-ness + primitive-kind agreement with what the file holds. An
    // ARRAY ELEMENT under a schema-declared list is the exception: its items
    // schema is the gate (type, bounds, enum -- the same declaration the
    // element row's stamp rode), so an off-set or out-of-bounds element value
    // refuses exactly like the leaf write would.
    if (!hasScalar) {
      return { ok: false, error: "value must be a string, number, or boolean" };
    }
    const itemProp = findItemProp(unified, segs);
    if (itemProp !== null && isEditScalarType(itemProp.type)) {
      const invalidItem = validateEditValue(itemProp.type as string, scalar, itemProp, keyPath);
      if (invalidItem) return { ok: false, error: invalidItem };
    }
    if (typeof scalar !== typeof cur.value) {
      return {
        ok: false,
        error: `"${keyPath}" holds a ${typeof cur.value} in the file -- the new value must be a ${typeof cur.value}`,
      };
    }
    newValueText = JSON.stringify(scalar);
    canonical = scalar;
    echo = { value: scalar as EditScalar };
  } else if (provCreate) {
    // CREATE-ON-WRITE for a known provider child (the card's "(unset)" row):
    // the declared kind is the gate; the insert lands the member inside the
    // existing element object (editConfigText's ancestor insertion).
    if (provCreate.type === "json") {
      if (!hasText) {
        return { ok: false, error: `"${keyPath}" is a list -- send the new value as JSON text (valueText)` };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text as string);
      } catch (err) {
        return { ok: false, error: `"${keyPath}": invalid JSON -- ${errorText(err)}` };
      }
      if (shapeClass(parsedJson) !== "array") {
        return {
          ok: false,
          error: `"${keyPath}" must be an array -- the new JSON is ${shapeWord(shapeClass(parsedJson) ?? "null")}`,
        };
      }
      newValueText = text as string;
      canonical = parsedJson;
      echo = { valueText: text as string };
    } else {
      if (!hasScalar) {
        return { ok: false, error: "value must be a string, number, or boolean" };
      }
      const want = provCreate.type;
      const kindOk =
        want === "string"
          ? typeof scalar === "string"
          : want === "boolean"
            ? typeof scalar === "boolean"
            : typeof scalar === "number" && Number.isFinite(scalar);
      if (!kindOk) {
        return { ok: false, error: `invalid value for "${keyPath}": expected a ${want}` };
      }
      newValueText = JSON.stringify(scalar);
      canonical = scalar;
      echo = { value: scalar as EditScalar };
    }
  } else {
    // Nothing to validate against: no schema leaf on this server and no
    // value in the file (or a null the editor cannot take a shape from).
    // Fail closed -- the file (hotdog rescue) stays the interface.
    return {
      ok: false,
      error:
        fileShape === "null"
          ? `"${keyPath}" holds null in the file -- the editor has no shape to hold (${refusal})`
          : `no schema entry for "${keyPath}" on this server and no value in the file -- refusing to write (${refusal})`,
    };
  }

  // 5. Locate + swap (or insert) in the ORIGINAL bytes. A replace swaps the
  //    WHOLE value range: for containers that is where the value's interior
  //    comments legitimately go with it (the value was replaced) while
  //    sibling members' and the surrounding comments survive byte-identical.
  let newText: string;
  if (!hadFile) {
    newText = `{\n  ${buildChainText(segs, newValueText, "  ", true)}\n}\n`;
  } else {
    const edit = editConfigText(report.rawText, segs, newValueText);
    if (!edit.ok) {
      if (edit.reason === "duplicate") {
        return {
          ok: false,
          error: `ambiguous target: "${edit.conflict ?? keyPath}" appears more than once -- refusing to guess which one (hotdog rescue names every duplicate; ${refusal})`,
        };
      }
      if (edit.reason === "ancestor") {
        return { ok: false, error: `"${edit.conflict ?? keyPath}" is not an object in the file -- refusing to re-shape it (${refusal})` };
      }
      if (edit.reason === "empty") {
        return { ok: false, error: `config file is empty -- refusing to guess its shape (hotdog rescue validates it)` };
      }
      return { ok: false, error: `config file does not parse -- refusing to write; run "hotdog rescue" (${refusal})` };
    }
    newText = edit.newText;
  }

  // 6/7. Atomic write + verify + rollback (the shared write tail; the list
  // ops run through the very same one). The chain itself is UNTOUCHED; on a
  // clean verify the live transaction continues below -- still inside
  // the SAME withConfigEditLock span (applyConfigKeyEdit wraps this whole
  // function), so file truth, store truth, and the reply can never
  // interleave with another writer, and the reply is composed before the
  // lock releases (the transaction completes BEFORE the reply).
  // Approvals pre-compile, BEFORE any byte is written: a userGate write that
  // would leave rules the compiler rejects is refused here, not by the boot
  // that never happens. See candidateRuleBlockRefusal.
  const gateRefusal = candidateRuleBlockRefusal(core, segs, canonical);
  if (gateRefusal) return { ok: false, error: gateRefusal };

  const fileResult = await commitVerifiedEdit({
    filePath,
    newText,
    hadFile,
    rawText: report.rawText,
    deps,
    refusal,
    logTag: "setConfigKey",
    verify: (after) => verifyEdit(after, segs, canonical),
    onOk: () => ({ ok: true, needsRestart: true }),
  });
  if (!fileResult.ok) return fileResult;

  // 8. Live transaction: reresolve -> prepare hooks ->
  //    swap -> apply hooks (awaited, per-hook timeout) -> commit -> attestation.
  const live = await runLiveConfigApply(core, keyPath, filePath, opts.actor);
  return {
    ok: true,
    ...echo,
    applied: live.applied,
    // The legacy shim DERIVED server-side, never hand-maintained:
    // true iff applied === "restart-required".
    needsRestart: live.applied === "restart-required",
    ...(live.appliedNotices.length > 0 ? { appliedNotices: live.appliedNotices } : {}),
    ...(live.applyHooks.length > 0 ? { applyHooks: live.applyHooks } : {}),
  };
}

/**
 * The static per-keyPath live-class table: the `applied` CLASS comes from a
 * table, not from a runtime "a hook ran" guess. The rows are exactly the
 * migrated hook-backed keys; every key WITHOUT a
 * migrated live path keeps replying "restart-required" exactly as before.
 * The side-effect-class rows extend it: the webui
 * rebind/auth pair, the userGate rule fields, providers (+ the stamped
 * `providers[<i>].<field>` writable spellings, index-normalized at lookup),
 * sttUrl/sttModel, and the execFence/toolExec pair -- the latter TWO land in
 * "next-session" (the class the derivation can state truthfully: entries
 * spawned after the publish honor the new posture, running entries and
 * in-flight turns keep theirs -- the "live (new pool entries
 * only)" wording rides the hook's audit notice verbatim).
 *
 * Keys are the WRITABLE file-key spellings; values name the hook keyPath
 * (the RESOLVED-bag roots, the names the consumers read) and optionally the
 * class the reply claims. They differ where the schema resolves under an
 * alias -- the `aiUrl` file member feeds resolved `baseUrl`,
 * `chatTimeoutSecs` feeds resolved `chatTimeout` etc. -- and a write only
 * moves the resolved root when the resolution chain actually honors it -- a
 * provider/cli/env layer can shadow it, and the attestation below catches
 * exactly that: the hook never runs while other canonical values moved, so
 * the reply is restart-required with a notice naming the shadow
 * (only a TRUE no-op -- empty `changed` -- keeps a live claim without a
 * hook having run). The auth pair shares ONE hook keyPath ("webui": one
 * prepare+apply pair reads the whole candidate block); each field's row
 * points at it, so the ran-check sees the auth hook run for its field.
 */
interface LiveAppliedRow {
  /** The apply-hook keyPath whose reports attest this row (ran-check). */
  hook: string;
  /** The claimed class; default "live". "rebind" (webui.port,
   *  reply-first) and "next-session" (execFence/toolExec, new pool entries
   *  only) are the honest non-live-here-now classes the table can name. */
  class?: ConfigAppliedClass;
}

const LIVE_APPLIED_KEYS: Readonly<Record<string, LiveAppliedRow>> = {
  hookTrace: { hook: "hookTrace" },
  "websocket.sessionTimeoutMin": { hook: "websocket.sessionTimeoutMin" },
  providerHealthCheckIntervalSecs: { hook: "providerHealthCheckIntervalSecs" },
  aiUrl: { hook: "baseUrl" },
  apiKey: { hook: "apiKey" },
  chatTimeoutSecs: { hook: "chatTimeout" },
  healthCheckTimeoutSecs: { hook: "healthCheckTimeout" },
  streamIdleTimeoutSecs: { hook: "streamIdleTimeout" },
  maxRetries: { hook: "maxRetries" },
  modelWireFormat: { hook: "modelWireFormat" },
  modelRoleMapping: { hook: "modelRoleMapping" },
  // ── The side-effect class rows ────────────────────────────────────────────
  "webui.port": { hook: "webui.port", class: "rebind" },
  "webui.apiKey": { hook: "webui" },
  "webui.sessionTokenTtlMin": { hook: "webui" },
  "webui.trustedProxy": { hook: "webui" },
  // The three rule LISTS are array-list chrome: the file gate refuses a
  // whole-field write to a primitive array, and append/remove are list ops that
  // run no live transaction at all. So the ARRAY spellings carry no row -- one
  // could never match a write that reaches here. What the panel actually sends
  // for a list is an ELEMENT write, and those do swap live (the gate's hook is
  // root-granular and recompiles on the swap), so the `[]`-normalized spelling
  // the lookup produces is the row that claims it.
  "userGate.allow[]": { hook: "userGate" },
  "userGate.ask[]": { hook: "userGate" },
  "userGate.deny[]": { hook: "userGate" },
  // accessRules is the rule-set selection, and it moves the compiled rules the
  // gate's root-granular hook recompiles on the swap, so a field write claiming
  // restart-required would understate what the transaction just did (the
  // panel's badge follows this class). It is the one gate field that is not a
  // list, so its row is the field spelling itself.
  "userGate.accessRules": { hook: "userGate" },
  "userGate.default": { hook: "userGate" },
  "userGate.tools": { hook: "userGate" },
  providers: { hook: "providers" },
  // The snapshot's create-on-write / card spellings stamp array indices;
  // the lookup normalizes them to these entries (see liveRowForWrite).
  "providers[].url": { hook: "providers" },
  "providers[].apiKey": { hook: "providers" },
  "providers[].models": { hook: "providers" },
  sttUrl: { hook: "sttUrl" },
  sttModel: { hook: "sttModel" },
  toolExec: { hook: "toolExec", class: "next-session" },
  execFence: { hook: "execFence", class: "next-session" },
};

/** Table lookup for a written keyPath: exact first, then INDEX-ONLY
 *  normalization (every `[<digits>]` collapses to `[]`) so the panel's
 *  stamped `providers[0].url` / `providers[12].apiKey` spellings land on
 *  the same honest row as the class the write belongs to -- the lookup
 *  never index-matches (`providers[0].models.extra` normalizes segment by
 *  segment and still finds nothing beyond the declared spellings). */
function liveRowForWrite(keyPath: string): LiveAppliedRow | undefined {
  const direct = LIVE_APPLIED_KEYS[keyPath];
  if (direct) return direct;
  return LIVE_APPLIED_KEYS[keyPath.replace(/\[\d+\]/g, "[]")];
}

/** Value at keyPath in a generation: config bag first, resolved bag as the
 *  fallback (the same two-bag namespace the changed-diff spans; live.ts's
 *  seam reads identically). Hook ARGUMENTS only -- the generic pair;
 *  hooks that need the resolution chain's authoritative value read
 *  ctx.store.current().resolved themselves (post-swap truth). */
function generationValueAt(
  bags: { config: object; resolved?: object },
  keyPath: string,
): unknown {
  const v = getNested(bags.config, keyPath);
  return v === undefined ? getNested(bags.resolved, keyPath) : v;
}

/**
 * The live transaction, run INSIDE withConfigEditLock after a verified file
 * write. Returns the attestation for the reply. Never throws: every
 * failure mode answers with a plain, honest restart-required story.
 */
async function runLiveConfigApply(
  core: CoreContext,
  keyPath: string,
  filePath: string,
  actor?: string,
): Promise<{ applied: ConfigAppliedClass; appliedNotices: string[]; applyHooks: ApplyHookRunReport[] }> {
  const notices: string[] = [];
  const reports: ApplyHookRunReport[] = [];
  const store: ConfigStore | undefined = core.configStore;
  if (!store) {
    // No store on this host (hand-built/embedded core): the pre-C7 posture,
    // verbatim -- persisted, restart-required, nothing live happened.
    return { applied: "restart-required", appliedNotices: notices, applyHooks: reports };
  }

  // reresolve (may throw -> last-good). The live argv: the parsed CLI
  // bag main() bound at boot (the cli layer cannot change at runtime but
  // MUST keep applying), with `config` pinned to
  // the exact file the write chain just verified -- the same bytes the
  // snapshot's in-use path resolved (peekConfigFlags/resolveConfigDir are
  // boot-stable; pinning keeps the re-read pointed at what was written even
  // for an explicit --config host).
  let previous: ConfigGeneration;
  let candidate;
  try {
    previous = store.current();
    const cliArgv: CliArgv = { ...(core.cliArgv ?? {}), config: filePath };
    candidate = await reresolveConfig(cliArgv, core.configRegistry, previous);
  } catch (e) {
    // LAST-GOOD: the file keeps the write (verified bytes; next boot's
    // truth; a broken-boot file is rescue's domain, not the runtime's). The
    // store keeps the PREVIOUS generation, untouched. Plain reply, formatError
    // text included -- liveApplyError ruling: the wire type
    // carries no such field, the error text rides appliedNotices verbatim.
    // No retry machinery; the next successful write re-runs the whole chain.
    notices.push(
      `persisted; the running process kept its current values because re-resolution failed: ${formatError(e)} -- fix the file (or export the referenced variable) and the next write applies live, otherwise restart.`,
    );
    return { applied: "restart-required", appliedNotices: notices, applyHooks: reports };
  }

  const changed = diffChanged(previous, candidate);
  const ctx: ConfigApplyContext = {
    store,
    // The audit floor: the shared primitive (core/config/audit.ts) -- the
    // grep-able `logger.warn("[config-live] <keyPath>: <summary>")` PLUS the
    // webui surface push when a server is serving. The hooks registered
    // before this seam keep their exact bytes: the log line the primitive
    // writes IS "[config-live] " + the hook's text, as before.
    notice: (text: string) => configAuditNotice(text),
    core,
    // WHO wrote, for the trust-class audit lines; undefined when the
    // write arrived without a session context (direct/test callers).
    actor,
  };

  // PREPARE hooks (before the swap): a throw REFUSES the swap. The value
  // stays persisted in the file, the runtime untouched, applied
  // "restart-required" + the refuse reason.
  for (const hook of hooksForPhase("prepare", changed)) {
    const report = await runConfigApplyHook(
      ctx,
      hook,
      generationValueAt(previous, hook.keyPath),
      generationValueAt(candidate, hook.keyPath),
    );
    reports.push(report);
    if (report.status !== "applied") {
      notices.push(
        `persisted; the live apply was refused before the swap at "${report.keyPath}": ${report.error ?? "prepare hook failed"}`,
      );
      return { applied: "restart-required", appliedNotices: notices, applyHooks: reports };
    }
  }

  // SWAP: reads are NEW from here on; the changed prefixes are "applying"
  // until commit (the applying window). APPLY hooks run after the swap, awaited,
  // each under its timeoutMs -- a throw/timeout is a degraded report and the
  // store NEVER re-swaps.
  const commit = store.swap(candidate);
  const degraded: Array<{ keyPath: string; why: string }> = [];
  try {
    for (const hook of hooksForPhase("apply", changed)) {
      const report = await runConfigApplyHook(
        ctx,
        hook,
        generationValueAt(previous, hook.keyPath),
        generationValueAt(candidate, hook.keyPath),
      );
      reports.push(report);
      if (report.status !== "applied") {
        degraded.push({ keyPath: report.keyPath, why: report.error ?? "apply hook failed" });
        notices.push(
          `"${report.keyPath}": the new value is live in the store but its apply hook reported ${report.status}${report.error ? `: ${report.error}` : ""}; the previous behavior stays in effect until a restart.`,
        );
      }
    }
  } finally {
    // ONE notify pass (batchId+1, applying clears, degraded attaches via
    // the commit(degraded?) channel -- clearing per the prefix rule).
    commit(degraded.length > 0 ? degraded : undefined);
  }

  // The `applied` attestation: static class, downgraded by what actually
  // happened to this key's live path. Three demotions, then the one
  // quiet pass. (1) A degraded primary effect means the new value is NOT in
  // effect (the old side effect still runs): restart-required, with the
  // degraded notice stated above. (2) The hook ran nothing and the resolved
  // root DID move: no live holder is registered on this host, say so (this
  // is what makes "a host not serving webui" answer webui.port/rebind rows
  // honestly with restart-required -- there IS no hook, and no lie). (3) The
  // hook ran nothing, other canonical values moved, but THIS key's root did
  // not -- a higher layer (provider/cli/env) decides it and the file's new
  // value reached nobody but the store: restart-required, notice names the
  // shadow. (4) Nothing at all in `changed`: a genuine no-op,
  // the running value already equals the file, so the live claim stands
  // unconfirmed and honest -- EXCEPT for "rebind", which claims an act that
  // a no-op does not perform: it is downgraded to "live" (the port is
  // already the one listening). The "rebind" claim additionally carries the
  // static notice: the reply MUST leave the socket BEFORE the rebind
  // runs, so the follow-up truth lives on the audit log (and, on failure,
  // on store.reportDegraded for the next snapshot's row) -- the reply says
  // "expect a brief drop", plainly.
  const row = liveRowForWrite(keyPath);
  // The written key's own value across this publish. Canonical comparison, so a
  // re-resolve that rebuilt the subtree with fresh identities is not a change.
  const valueAtKeyPathMoved = !canonEqual(
    generationValueAt(previous, keyPath),
    generationValueAt(candidate, keyPath),
  );
  let applied: ConfigAppliedClass = row ? row.class ?? "live" : "restart-required";
  if (row) {
    const hookKeyPath = row.hook;
    const ran = reports.filter((r) => r.phase === "apply" && r.keyPath === hookKeyPath);
    const root = hookKeyPath.split(".")[0]!;
    if (ran.some((r) => r.status !== "applied")) {
      applied = "restart-required";
    } else if (ran.length === 0 && changed.includes(root)) {
      applied = "restart-required";
      notices.push(
        `no live holder is registered for "${keyPath}" on this host: the value is live in the store but takes effect at restart.`,
      );
    } else if (ran.length === 0 && changed.length > 0 && !changed.includes(root)) {
      // The write DID move canonical values, just not this key's resolved
      // root: a higher layer (provider/cli/env) decides it, so the hook never
      // ran and nothing re-read the new value -- restart-required, named.
      applied = "restart-required";
      notices.push(
        `persisted; a higher layer decides "${keyPath}" than the config file: the file holds the new value but the running value does not -- clear the shadowing layer and the next write applies live, otherwise restart without it.`,
      );
    } else if (applied === "rebind" && !valueAtKeyPathMoved) {
      // "rebind" is the only class that claims an ACT instead of a re-read, so
      // it is the one class the table cannot grant on the hook-ran evidence
      // alone: a hook that matched this root, guarded its own keyPath, and did
      // nothing still reports "applied" (a sibling write under the same root --
      // webui.apiKey -- matches webui.port's row). The port did not move, so no
      // listener moves: the claim drops to the truth, "live".
      applied = "live";
      notices.push(`the value did not change; nothing had to be rebound and the current listener stays up.`);
    } else if (applied === "rebind") {
      // The reply is the drop notice: it leaves the socket BEFORE the move (the
      // hook defers the rebind past this turn), so the follow-up truth lives on
      // the audit log and, on a failed move, on the generation's degraded list
      // for the NEXT snapshot's row to render.
      notices.push(
        `rebinding: the reply reaches you BEFORE the listener moves, expect a brief drop; connected sockets drop and the webui reconnects. The rebind result lands on the audit log and (on failure) on the next snapshot's row.`,
      );
    }
  }
  return { applied, appliedNotices: notices, applyHooks: reports };
}

/** The ONE write tail: temp+rename in the same directory, re-read + verify,
 *  and rollback to the exact pre-write bytes (or un-create the file) on any
 *  post-write doubt, with the restore re-verified before it is claimed. The
 *  value edit and the provider list ops share it verbatim: one atomicity
 *  discipline for the config file, no second implementation to drift. */
function commitVerifiedEdit(args: {
  filePath: string;
  newText: string;
  hadFile: boolean;
  rawText: string;
  deps: ConfigEditDeps;
  refusal: string;
  logTag: string;
  verify: (after: string) => boolean;
  onOk: () => { ok: true; needsRestart: true } | { ok: false; error: string };
}): Promise<{ ok: true; needsRestart: true } | { ok: false; error: string }> {
  const { filePath, newText, hadFile, rawText, deps, refusal, logTag, verify, onOk } = args;
  return (async () => {
    // Atomic write (temp + rename in the same directory).
    const tmp = `${filePath}.${process.pid}.${++configEditSeq}.cfg-edit.tmp`;
    try {
      await deps.writeFile(tmp, newText);
      await deps.rename(tmp, filePath);
    } catch (err) {
      try {
        await deps.unlink(tmp);
      } catch {}
      return { ok: false, error: `could not write ${filePath}: ${errorText(err)}` };
    }

    // Post-write verification, then rollback-on-any-doubt.
    let verifyErr: string | null = null;
    try {
      const after = await deps.readFile(filePath);
      if (!verify(after)) verifyErr = "post-write verification failed";
    } catch (err) {
      verifyErr = `post-write read failed: ${errorText(err)}`;
    }
    if (!verifyErr) return onOk();

    const tmpBack = `${filePath}.${process.pid}.${++configEditSeq}.cfg-edit.tmp`;
    try {
      if (hadFile) {
        await deps.writeFile(tmpBack, rawText);
        await deps.rename(tmpBack, filePath);
      } else {
        await deps.unlink(filePath); // the file did not exist before; un-create it
      }
    } catch (err) {
      try {
        await deps.unlink(tmpBack);
      } catch {}
      logger.error(`[websocket] ${logTag} ${verifyErr} AND the rollback of ${filePath} failed: ${formatError(err)}`);
      return { ok: false, error: `${verifyErr}; ROLLBACK FAILED -- restore ${filePath} by hand (hotdog rescue validates it)` };
    }
    // Re-verify the restore before claiming it. The module lock serializes
    // in-process writers, but a CROSS-PROCESS one can land its bytes after our
    // rollback rename -- and then "the previous file was restored" would be a
    // lie written over someone else's ACKED value. Report what actually holds.
    let holdsOurBytes = false;
    try {
      holdsOurBytes = hadFile ? (await deps.readFile(filePath)) === rawText : false;
    } catch {
      holdsOurBytes = !hadFile; // the created file is gone again: the un-create landed
    }
    if (holdsOurBytes) return { ok: false, error: `${verifyErr}; the previous file was restored (${refusal})` };
    return {
      ok: false,
      error: `${verifyErr}; a concurrent edit won -- the file no longer holds its pre-write bytes; review ${filePath} before retrying (${refusal})`,
    };
  })();
}

/**
 * The panel-side pre-compile for the approvals gate (defense in depth): a write
 * under `userGate` compiles the CANDIDATE rule block -- the live block with this
 * write's value spliced in -- and refuses before a single byte is written.
 * Without it a malformed rule would persist in the file, the prepare hook would
 * refuse the live swap, and the operator would be left holding a file whose
 * next boot fails closed (every tool blocked) while the reply only said
 * "restart-required". The compile error rides the refusal verbatim, so the row
 * the user just edited names exactly what is wrong with it.
 *
 * Returns null when the write is fine OR when there is nothing to check: only
 * the `userGate` root is the gate's, and a host whose live bag carries no gate
 * block at all has no rules for the candidate to disagree with.
 */
function candidateRuleBlockRefusal(core: CoreContext, segs: KeySeg[], proposed: unknown): string | null {
  if (segs[0] !== "userGate") return null;
  const live = (core.config as Record<string, unknown> | undefined)?.userGate;
  if (live === undefined || live === null) return null;
  let candidate: unknown;
  try {
    candidate = spliceAtSegs(structuredClone(live), segs.slice(1), proposed);
  } catch {
    return null; // a shape this splice cannot model is the prepare hook's problem, not a reason to refuse
  }
  try {
    compileApprovalRules(candidate as ResolvedUserGateConfig);
  } catch (e: unknown) {
    return `"${spellPath(segs)}" would leave approval rules that do not compile: ${errorText(e)} -- nothing was written`;
  }
  return null;
}

/** Set `value` at `path` inside `root` (object keys and array indices), over a
 *  structure the caller already cloned. A path that walks out of a scalar or
 *  off the end of an array throws -- the caller reads that as "cannot check",
 *  never as a refusal. */
function spliceAtSegs(root: unknown, path: KeySeg[], value: unknown): unknown {
  if (path.length === 0) return value;
  const head = path[0];
  const rest = path.slice(1);
  if (head === undefined) throw new Error("empty path segment");
  if (typeof head === "number") {
    if (!Array.isArray(root)) throw new Error("path walks out of an array");
    const next = [...root];
    next[head] = spliceAtSegs(next[head], rest, value);
    return next;
  }
  if (root !== null && typeof root !== "object") throw new Error("path walks out of a scalar");
  const obj = { ...(root as Record<string, unknown>) };
  obj[head] = spliceAtSegs(obj[head], rest, value);
  return obj;
}

export async function handleConfigKeySet(ctx: RouteContext): Promise<void> {
  const { ws, msg, core } = ctx;
  const requestId = typeof msg.requestId === "number" ? msg.requestId : undefined;
  const keyPath = msg.keyPath;
  const value = msg.value;
  const valueText = msg.valueText;
  // Frame-shape gate before anything else: keyPath is a config key string and
  // the payload is ONE scalar (`value`) or ONE raw JSON/secret text
  // (`valueText`) -- never both channels' garbage, never an object. (There is
  // no path field to reject -- none exists.)
  const scalarOk = typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  const textOk = typeof valueText === "string";
  if (typeof keyPath !== "string" || keyPath === "" || (!scalarOk && !textOk)) {
    SessionRegistry.sendSafe(ws, {
      type: S2C.SET_CONFIG_KEY_RESULT,
      requestId,
      ok: false,
      error: "setConfigKey needs keyPath (string) and value (string | number | boolean) or valueText (string)",
    });
    return;
  }
  // Awaited for the settle contract: this writes (and re-reads) a file.
  // `actor` is the writing session: the trust-class audit lines name who asked
  // for the change (an attached socket's active session; a socket that never
  // attached an agent has none, and the line says nothing it cannot support).
  await applyConfigKeyEdit(core, keyPath, { value, valueText }, { actor: ws.activeSessionId })
    .then((result) => {
      SessionRegistry.sendSafe(ws, filteredConfigReply(core, { ...result, type: S2C.SET_CONFIG_KEY_RESULT, requestId }));
    })
    .catch((err: unknown) => {
      // Stacks stay server-side (formatError for the log); the wire carries
      // the wire-safe message the client renders verbatim.
      logger.warn(`[websocket] setConfigKey failed: ${formatError(err)}`);
      SessionRegistry.sendSafe(ws, { type: S2C.SET_CONFIG_KEY_RESULT, requestId, ok: false, error: errorText(err) });
    });
}

// ── LIST edit (C2S editConfigList → S2C editConfigListResult) ────────────────
// Add / remove ONE ELEMENT of any array (the providers cards and every
// primitive LIST-chrome row) through the SAME verified transaction the value
// editor uses: read the in-use file, splice surgically, atomic temp+rename,
// rescue-verify, rollback-on-doubt (commitVerifiedEdit). What is not the
// targeted element survives byte-identically -- append borrows the array's own
// formatting through insertEntryIntoNode, remove cuts exactly one element
// under the comment-preserving doctrine of providerRemoveCuts (INDEX-
// addressed, so duplicate values are removable one at a time). The whole
// chain runs under the module edit lock (withConfigEditLock) so it can never
// interleave with a setConfigKey.

export type ConfigListEditOutcome = { ok: true; needsRestart: true } | { ok: false; error: string };

/** Any provider-name reference the PARSED file holds, EXCLUDING the element at
 *  skipPath (the one being removed never "references itself" through its own
 *  name field or its own "name/..." model keys). A reference is any object key
 *  or string value equal to `name`, or starting "name/" -- the loader matches
 *  provider ids exactly (config/index.ts: providers.find(p => p.name === name))
 *  and model registry keys are "name/…" (findModelKey suffix). The FIRST
 *  referencing keyPath is returned so the refusal names it; null when clean. */
function providerRemoveReferences(name: string, parsedFile: unknown, skipPath: string): string | null {
  if (name === "") return null;
  const walk = (node: unknown, path: string): string | null => {
    if (path === skipPath) return null; // the element being removed
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const r = walk(node[i], `${path}[${i}]`);
        if (r) return r;
      }
      return null;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const child = path === "" ? k : `${path}.${k}`;
        if (k === name || k.startsWith(`${name}/`)) return child;
        if (typeof v === "string" && (v === name || v.startsWith(`${name}/`))) return child;
        const r = walk(v, child);
        if (r) return r;
      }
    }
    return null;
  };
  return walk(parsedFile, "");
}

/** Post-write read-back for a list op: the file parses (raw or JSONC) and the
 *  ARRAY at `pathSegs` equals `expected` exactly (order and members) -- append
 *  landed its one element, remove spliced exactly one out. Normalized-key
 *  walking, the loader's equivalence (same rules as verifyEdit's path walk). */
function verifyListValue(after: string, pathSegs: KeySeg[], expected: unknown[]): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(after);
  } catch {
    try {
      parsed = JSON.parse(stripJsonc(after).text);
    } catch {
      return false;
    }
  }
  const hit = fileRawValue(parsed, pathSegs);
  if (!hit.found || !Array.isArray(hit.value)) return false;
  try {
    return JSON.stringify(hit.value) === JSON.stringify(expected);
  } catch {
    return false;
  }
}


async function applyConfigListEditLocked(
  core: CoreContext,
  keyPath: string,
  op: ConfigListOp,
  input: { name?: unknown; index?: unknown; value?: unknown },
  opts: { argv?: string[]; deps?: ConfigEditDeps } = {},
): Promise<ConfigListEditOutcome> {
  const deps = opts.deps ?? realConfigEditDeps;
  const argv = opts.argv ?? process.argv;
  const configDir = (typeof core.resolved?.configDir === "string" && core.resolved.configDir) || resolveConfigDir();
  const filePath = inUseConfigPath(argv, configDir);
  const refusal = `edit in file: ${filePath} (hotdog rescue validates it)`;
  const unparseable = `config file does not parse -- refusing to write; run "hotdog rescue" (${refusal})`;

  const segs = parseKeyPath(keyPath);
  if (!segs || segs.length === 0) return { ok: false, error: `"${keyPath}" is not an addressable config path -- ${refusal}` };

  // Same predicate as the snapshot filter and the key-write gate (defense in
  // depth -- a hidden chrome row means no append/remove button exists, yet a
  // hand-built frame must not land dead bytes either). Refuses before the file
  // is opened: the array path and its element paths inherit the leaf's posture.
  let unified = unifiedSchemaFor(core);
  const hiddenList = unreachableLeaf(unified, segs);
  if (hiddenList) return { ok: false, error: notSettableFromFileDialog(keyPath, hiddenList, core) };
  // Tombstone gate, same table and same refusal as the scalar write gate:
  // list ops must not land bytes under a retired key either.
  const deadList = removedKeyRefusal(keyPath, segs);
  if (deadList) return { ok: false, error: deadList };

  // Frame shape. The providers list keeps its historic shape verbatim (the
  // client's add/remove rides `name` because its elements are OBJECTS):
  // append targets the "providers" root, remove targets providers[<index>].
  // Every other array rides the GENERIC shape: append targets the array
  // itself and carries a typed `value`, remove targets <array>[<index>] (an
  // index field, when present, must agree with the keyPath -- both shapes).
  const headIsProviders = typeof segs[0] === "string" && normalizeKey(segs[0]) === "providers";
  const isProvidersAppend = op === "append" && headIsProviders && segs.length === 1;
  const isProvidersRemove = op === "remove" && headIsProviders && segs.length === 2 && typeof segs[1] === "number";
  let removeIndex = -1;
  if (op === "append") {
    if (isProvidersAppend) {
      if (input.value !== undefined) {
        return { ok: false, error: `appending to "providers" takes a name, not a value (its elements are objects)` };
      }
    } else {
      if (input.name !== undefined) {
        return { ok: false, error: `appending to "${keyPath}" takes a value, not a name (only "providers" names its elements)` };
      }
      if (typeof segs[segs.length - 1] === "number") {
        return { ok: false, error: `append must target the array itself (got "${keyPath}")` };
      }
    }
  } else if (isProvidersRemove) {
    removeIndex = segs[1] as number;
    if (input.index !== undefined && input.index !== removeIndex) {
      return { ok: false, error: `frame index ${JSON.stringify(input.index)} disagrees with keyPath "${keyPath}"` };
    }
  } else if (typeof segs[segs.length - 1] === "number") {
    removeIndex = segs[segs.length - 1] as number;
    if (input.index !== undefined && input.index !== removeIndex) {
      return { ok: false, error: `frame index ${JSON.stringify(input.index)} disagrees with keyPath "${keyPath}"` };
    }
  } else {
    return { ok: false, error: `remove must target "<array>[<index>]" (got "${keyPath}")` };
  }

  const report = await diagnoseConfigFile(filePath);
  const hadFile = report.status !== "missing";
  if (hadFile && report.parsedText === null) return { ok: false, error: unparseable };
  let parsedFile: unknown;
  try {
    parsedFile = report.parsedText === null ? undefined : JSON.parse(report.parsedText);
  } catch {
    parsedFile = undefined;
  }
  // Complete the schema from the file's extensionPaths (see applyConfigKeyEditLocked).
  unified = await unifiedSchemaForText(core, report.parsedText, unified);
  const hiddenListFromFile = unreachableLeaf(unified, segs);
  if (hiddenListFromFile) return { ok: false, error: notSettableFromFileDialog(keyPath, hiddenListFromFile, core) };
  let newText: string;
  let expected: unknown[];
  let verifyPath: KeySeg[]; // the ARRAY the post-write read-back compares

  if (isProvidersAppend) {
    const providers = parsedProviders(parsedFile);
    const providersIsArray = Array.isArray(providers);
    const before: unknown[] = providersIsArray ? (providers as unknown[]) : [];
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name === "") return { ok: false, error: "refusing to add a provider: the name is empty" };
    for (const el of before) {
      if (el && typeof el === "object" && !Array.isArray(el) && (el as Record<string, unknown>).name === name) {
        return { ok: false, error: `a provider named "${name}" already exists -- refusing to add a duplicate` };
      }
    }
    expected = [...before, { name }];
    const entry = `{ "name": ${JSON.stringify(name)} }`;
    if (hadFile && providersIsArray) {
      const located = locateJsonStructure(report.rawText);
      if (!located) return { ok: false, error: unparseable };
      const edit = editArrayText(report.rawText, located, "append", ["providers"], { entry });
      if (!edit.ok) return { ok: false, error: unparseable };
      newText = edit.newText;
    } else if (hadFile) {
      // The value is absent OR broken -- and broken means BYTE-PRESERVING
      // refusal (owner 2026-11-11, audit finding 5): replacing a present-but-
      // unparseable value (a typo string, a dotted fallback map) would
      // silently discard what the user wrote, even if the loader cannot use
      // it. The file stays the interface until the block itself is fixed.
      if (parsedProviders(parsedFile) !== undefined) {
        return { ok: false, error: `"providers" is present but is not an array in the file -- refusing to append; fix the providers block first (${refusal})` };
      }
      // Providers key absent: create it (top-level insert, root formatting).
      const edit = editConfigText(report.rawText, ["providers"], `[ ${entry} ]`);
      if (!edit.ok) return { ok: false, error: unparseable };
      newText = edit.newText;
    } else {
      newText = `{\n  "providers": [\n    ${entry}\n  ]\n}\n`;
    }
    verifyPath = ["providers"];
  } else if (isProvidersRemove) {
    const providers = parsedProviders(parsedFile);
    if (!Array.isArray(providers)) return { ok: false, error: `"providers" is not an array in the file -- refusing to remove (${refusal})` };
    const before: unknown[] = providers;
    if (removeIndex < 0 || removeIndex >= before.length) {
      return { ok: false, error: `no provider at index ${removeIndex} -- the file holds ${before.length} (${refusal})` };
    }
    const target = before[removeIndex];
    const targetName =
      target && typeof target === "object" && !Array.isArray(target) ? (target as Record<string, unknown>).name : undefined;
    if (typeof targetName === "string") {
      const referrer = providerRemoveReferences(targetName, parsedFile, `providers[${removeIndex}]`);
      if (referrer) {
        return { ok: false, error: `"${targetName}" is still referenced by "${referrer}" -- remove that reference first (${refusal})` };
      }
    }
    expected = before.filter((_, j) => j !== removeIndex);
    const located = hadFile ? locateJsonStructure(report.rawText) : null;
    if (!located) return { ok: false, error: unparseable };
    const edit = editArrayText(report.rawText, located, "remove", ["providers"], { index: removeIndex });
    if (!edit.ok) return { ok: false, error: edit.reason === "out-of-range" ? `no provider at index ${removeIndex} (${refusal})` : unparseable };
    newText = edit.newText;
    verifyPath = ["providers"];
  } else if (op === "append") {
    // ── GENERIC append: one typed element onto a primitive array ──────────
    const value = input.value;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return { ok: false, error: `append needs a value (string, number, or boolean) for "${keyPath}"` };
    }
    const entry = JSON.stringify(value);
    const cur = parsedFile === undefined ? { found: false, value: undefined } : fileRawValue(parsedFile, segs);
    if (cur.found) {
      const items = primitiveArrayItems(cur.value);
      if (!Array.isArray(cur.value)) {
        // Present-but-not-an-array is the audit-finding-5 doctrine extended
        // to every list: those are USER BYTES; replacing them to "help" the
        // user would silently discard what they wrote.
        return { ok: false, error: `"${keyPath}" is present but is not an array in the file -- refusing to append; fix the block first (${refusal})` };
      }
      if (items === null) {
        return {
          ok: false,
          error: `"${keyPath}" holds objects or nulls -- append supports primitive lists (and "providers"); refusing to guess the element shape (${refusal})`,
        };
      }
      // Validation: the schema's items declaration when it exists (type,
      // bounds, enum -- the exact gate the element rows ride), else the
      // array's own element kind (an EMPTY array accepts any primitive:
      // the file offers no shape to disagree with).
      const itemsProp = arrayItemsProp(findLeafProp(unified, segs));
      if (itemsProp !== null) {
        const invalid = validateEditValue(itemsProp.type as string, value, itemsProp, keyPath);
        if (invalid) return { ok: false, error: invalid };
      } else if (items.length > 0 && typeof value !== typeof items[0]) {
        return {
          ok: false,
          error: `"${keyPath}" holds ${typeof items[0]} elements -- appending a ${typeof value} would mix types (${refusal})`,
        };
      }
      expected = [...items, value];
      const located = locateJsonStructure(report.rawText);
      if (!located) return { ok: false, error: unparseable };
      const edit = editArrayText(report.rawText, located, "append", segs, { entry });
      if (!edit.ok) return { ok: false, error: unparseable };
      newText = edit.newText;
    } else {
      // Absent: an array is created element by element ONLY where the schema
      // declares a list (or a known provider child whose declaration says
      // json) -- an unknown key has nothing to validate against (fail closed;
      // the file stays the interface).
      const provJson = providerChildCreateTarget(segs, parsedFile)?.type === "json";
      if (!schemaListChrome(findLeafProp(unified, segs)) && !provJson) {
        return {
          ok: false,
          error: `no schema entry declares "${keyPath}" an array on this server and no value is in the file -- refusing to invent it (${refusal})`,
        };
      }
      expected = [value];
      // Even when the array is created, the declared items schema gates the
      // value (an absent array with items {type:"string", enum:[...]} must
      // not accept an off-set first element).
      const itemsProp = arrayItemsProp(findLeafProp(unified, segs));
      if (itemsProp !== null) {
        const invalid = validateEditValue(itemsProp.type as string, value, itemsProp, keyPath);
        if (invalid) return { ok: false, error: invalid };
      }
      if (hadFile) {
        const edit = editConfigText(report.rawText, segs, `[ ${entry} ]`);
        if (!edit.ok) {
          if (edit.reason === "duplicate") {
            return {
              ok: false,
              error: `ambiguous target: "${edit.conflict ?? keyPath}" appears more than once -- refusing to guess which one (hotdog rescue names every duplicate; ${refusal})`,
            };
          }
          if (edit.reason === "ancestor") {
            return { ok: false, error: `"${edit.conflict ?? keyPath}" is not an object in the file -- refusing to re-shape it (${refusal})` };
          }
          if (edit.reason === "empty") {
            return { ok: false, error: `config file is empty -- refusing to guess its shape (hotdog rescue validates it)` };
          }
          return { ok: false, error: unparseable };
        }
        newText = edit.newText;
      } else {
        newText = `{\n  ${buildChainText(segs, `[ ${entry} ]`, "  ", true)}\n}\n`;
      }
    }
    verifyPath = segs;
  } else {
    // ── GENERIC remove: one element of ANY array, same cut doctrine ───────
    // Elements address by INDEX, so a file holding the same value twice is
    // removable one occurrence at a time: the cut splices BYTE RANGES the
    // locator assigned to that index, and which occurrence survives is
    // decided by address, never by value equality.
    const parent = segs.slice(0, -1);
    const cur = parsedFile === undefined || parent.length === 0
      ? { found: false, value: undefined }
      : fileRawValue(parsedFile, parent);
    if (!cur.found || !Array.isArray(cur.value)) {
      return { ok: false, error: `"${formatKeyPath(parent)}" is not an array in the file -- refusing to remove (${refusal})` };
    }
    const before = cur.value as unknown[];
    if (removeIndex >= before.length) {
      return {
        ok: false,
        error: `no element at index ${removeIndex} in "${formatKeyPath(parent)}" -- the array holds ${before.length} (${refusal})`,
      };
    }
    expected = before.filter((_, j) => j !== removeIndex);
    const located = hadFile ? locateJsonStructure(report.rawText) : null;
    if (!located) return { ok: false, error: unparseable };
    const edit = editArrayText(report.rawText, located, "remove", parent, { index: removeIndex });
    if (!edit.ok) {
      return {
        ok: false,
        error:
          edit.reason === "out-of-range"
            ? `no element at index ${removeIndex} in "${formatKeyPath(parent)}" (${refusal})`
            : `"${formatKeyPath(parent)}" holds a shape the surgical cut cannot make safely -- refusing to write (${refusal})`,
      };
    }
    newText = edit.newText;
    verifyPath = parent;
  }

  // The same approvals pre-compile as the value editor: an appended or removed
  // element must leave a rule block that still compiles, or the file stays as it
  // was. `expected` is the whole array this op produces, spliced at the array's
  // own path -- which is exactly what a list op edits.
  const gateRefusal = candidateRuleBlockRefusal(core, verifyPath, expected);
  if (gateRefusal) return { ok: false, error: gateRefusal };

  return commitVerifiedEdit({
    filePath,
    newText,
    hadFile,
    rawText: report.rawText,
    deps,
    refusal,
    logTag: "editConfigList",
    verify: (after) => verifyListValue(after, verifyPath, expected),
    onOk: () => ({ ok: true, needsRestart: true }),
  });
}

/** Serialized entry point for the LIST ops (see withConfigEditLock). */
export function applyConfigListEdit(
  core: CoreContext,
  keyPath: string,
  op: ConfigListOp,
  input: { name?: unknown; index?: unknown; value?: unknown },
  opts: { argv?: string[]; deps?: ConfigEditDeps } = {},
): Promise<ConfigListEditOutcome> {
  return withConfigEditLock(() => applyConfigListEditLocked(core, keyPath, op, input, opts));
}

export async function handleConfigListEdit(ctx: RouteContext): Promise<void> {
  const { ws, msg, core } = ctx;
  const requestId = typeof msg.requestId === "number" ? msg.requestId : undefined;
  const keyPath = msg.keyPath;
  const op = msg.op;
  // Frame-shape gate: keyPath is a config key string and op is exactly one of
  // the two list ops. name (append) / index (remove) are validated deeper, in
  // the handler, where the file is in hand.
  if (typeof keyPath !== "string" || keyPath === "" || (op !== "append" && op !== "remove")) {
    SessionRegistry.sendSafe(ws, {
      type: S2C.EDIT_CONFIG_LIST_RESULT,
      requestId,
      ok: false,
      error: 'editConfigList needs keyPath (string) and op ("append" | "remove")',
    });
    return;
  }
  await applyConfigListEdit(core, keyPath, op as ConfigListOp, { name: msg.name, index: msg.index, value: msg.value })
    .then((result) => {
      SessionRegistry.sendSafe(ws, filteredConfigReply(core, { ...result, type: S2C.EDIT_CONFIG_LIST_RESULT, requestId }));
    })
    .catch((err: unknown) => {
      logger.warn(`[websocket] editConfigList failed: ${formatError(err)}`);
      SessionRegistry.sendSafe(ws, { type: S2C.EDIT_CONFIG_LIST_RESULT, requestId, ok: false, error: errorText(err) });
    });
}
