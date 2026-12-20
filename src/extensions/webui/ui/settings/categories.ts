// Categories: the client-side grouping of the snapshot rows. A PURE leaf: the
// category map (CATEGORY_TITLES), the per-row resolution (categoryOf /
// keyNamespace), the exactly-once grouping (categoryGroups), and the search
// match (rowMatchesQuery). Imports only the wire types -- no panel machinery,
// no DOM, no JSX.

import type {
  ConfigKeyEntryWire,
  ConfigSnapshotResultWire,
} from "@extensions/websocket/protocol.ts";

// The grouping is PURE DISPLAY: it never rewrites a row and never drops one.
// The key is the row's top-level keyPath namespace (first segment, array
// indices stripped); the server's own section names are used for exactly one
// thing -- routing the bare core scalars (section "core", no dot) to General.
// A file-only unknown whose namespace the map does not know falls into Other.
// The map lists the REAL namespaces of the running schema (top-level
// CONFIG_SCHEMA containers + bundled and @experimental extension configSchema
// keys + the providers passthrough).

export const GENERAL_CATEGORY = "General";
export const OTHER_CATEGORY = "Other";

export const CATEGORY_TITLES: Record<string, string> = {
  // The everyday surface first (rail order = declaration order).
  webui: "WebUI",
  websocket: "WebSocket",
  providers: "Providers",
  // Extension namespaces people tune (extension.json configSchema keys).
  coreTools: "Core Tools",
  compaction: "Compaction",
  loopDetect: "Loop Detect",
  workflows: "Workflows",
  prompts: "Prompts",
  bashTool: "Bash Tool",
  // Experimental namespaces: loaded via @experimental, but their schema keys
  // are real and their file-only rows land here, not Other ("Enabled" rows
  // need a home to be identifiable).
  codeMode: "Code Mode",
  fileWatch: "File Watch",
  showMe: "Show Me",
  agentBrowser: "Agent Browser",
  // Core containers (top-level CONFIG_SCHEMA objects).
  workspace: "Workspace",
  profiles: "Profiles",
  modelGroups: "Model Groups",
  modelPricing: "Model Pricing",
  toolExec: "Tool Exec",
  execFence: "Exec Fence",
  envScrubbing: "Env Scrubbing",
  uploadLimits: "Upload Limits",
  // The long tail.
  agentsMd: "Agents File",
  cron: "Cron",
  environment: "Environment",
  fetchTool: "Fetch Tool",
  fileAttachment: "File Attachment",
  handoffTool: "Handoff Tool",
  loop: "Loop",
  mcpClient: "MCP Client",
  mcpServers: "MCP Servers",
  modelSwitch: "Model Switch",
  profileSwitch: "Profile Switch",
  questionTool: "Question Tool",
  sessionLog: "Session Log",
  skills: "Skills",
  stringLength: "String Length",
  subagents: "Subagents",
  toolCallRepair: "Tool Call Repair",
  uiInfoCli: "UI Info CLI",
  uiInteractiveCli: "UI Interactive CLI",
  uiOneShot: "UI One-Shot",
  uiSessionReviewCli: "UI Session Review CLI",
  userGate: "User Gate",
  webSearch: "Web Search",
};

/** First keyPath segment with array indices stripped ("providers[0].url" ->
 *  "providers", "webui.port" -> "webui", "theme" -> "theme"). */
export function keyNamespace(keyPath: string): string {
  const head = keyPath.split(".")[0] ?? keyPath;
  return head.replace(/\[\d*\]/g, "");
}

/** The category ONE row belongs to. Core scalars (section "core", an undotted
 *  key) live in General; everything else follows the namespace map, and the
 *  map's absence means Other (file-only unknowns). */
export function categoryOf(sectionName: string, row: ConfigKeyEntryWire): string {
  if (sectionName === "core" && !row.key.includes(".") && !row.key.includes("[")) return GENERAL_CATEGORY;
  return CATEGORY_TITLES[keyNamespace(row.key)] ?? OTHER_CATEGORY;
}

export interface SettingsGroup {
  title: string;
  rows: ConfigKeyEntryWire[];
}

/** Group every snapshot row into exactly one category. Display order:
 *  General, then the curated map order, then Other (only present groups). */
export function categoryGroups(snapshot: ConfigSnapshotResultWire): SettingsGroup[] {
  const byCat = new Map<string, ConfigKeyEntryWire[]>();
  for (const section of snapshot.sections) {
    for (const row of section.rows) {
      const title = categoryOf(section.name, row);
      const bucket = byCat.get(title);
      if (bucket) bucket.push(row);
      else byCat.set(title, [row]);
    }
  }
  const groups: SettingsGroup[] = [];
  for (const title of [GENERAL_CATEGORY, ...Object.values(CATEGORY_TITLES), OTHER_CATEGORY]) {
    const rows = byCat.get(title);
    if (rows && rows.length > 0) groups.push({ title, rows });
  }
  return groups;
}

/** Case- and kebab-insensitive normalization ("loop-detect" ~ "loopDetect"). */
function normSearch(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A row matches the query on its keyPath OR its schema description. */
export function rowMatchesQuery(row: ConfigKeyEntryWire, query: string): boolean {
  const q = normSearch(query);
  if (q === "") return true;
  if (normSearch(row.key).includes(q)) return true;
  return row.description !== undefined && normSearch(row.description).includes(q);
}
