import fsPromises from "node:fs/promises";
import path from "node:path";
import { parseFrontMatter } from "@utils/file-utils.ts";
import { DEFAULT_PROFILES_SUBPATH } from "./defaults.ts";
import type { Dirent } from "node:fs";
import { logger } from "@utils/logger.ts";
import { normalizeConfigKeys } from "./index.ts";

/**
 * Validate a profile name before it is used to build a file path.
 *
 * Profile names come from multiple sources: the CLI flag, the config file, the LLM via the delegate_task `profile` argument;
 * sanitize the name to prevent escaping the profiles directory (e.g. `../../etc/passwd`).
 * Allowlist mirrors SESSION_ID_RE in session-id.ts: starts alphanumeric, then alphanumerics, dots, underscores, and hyphens only.
 */
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const PROFILE_NAME_MAX_LEN = 64;

export function isValidProfileName(name: string | null | undefined): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= PROFILE_NAME_MAX_LEN &&
    PROFILE_NAME_RE.test(name)
  );
}

export interface ProfileDef {
  name: string;
  description: string;
  body: string;
  model: string | null;
  /**
   * Model-group name (config modelGroups) binding task-worker placement to group fanout.
   * Mutually exclusive with `model` (group wins, with a warning at spawn).
   * Session turns ignore it -- placement is a task concept.
   */
  group?: string | null;
  /** Reasoning effort this profile pins, winning over the model entry's own. */
  reasoningEffort?: string | null;
  /** Name of the rule-set file in <configDir>/access/ that supplies this
   *  profile's approval rule set (a stem; ".json" is appended). Wins over
   *  userGate.accessRules when both are present. See
   *  src/utils/approvals/access.ts. */
  accessRules?: string | null;
  /** Approval rule lists this profile overrides on top of the selected rule
   *  set (each REPLACES the effective list -- a tweak need not fork the whole
   *  set). Same grammar as userGate.allow/ask/deny. */
  accessAllow?: string[];
  accessAsk?: string[];
  accessDeny?: string[];
  blacklistTools: string[];
  whitelistTools: string[] | null;
  /** Aspect file names this profile loads (consumed by the aspects extension). */
  aspects?: string[];
  /** Snake_case alias for blacklistTools (from JSON config). */
  blacklist_tools?: string[];
  /** Snake_case alias for whitelistTools (from JSON config). */
  whitelist_tools?: string[] | null;
  manager: boolean;
  visibleWorker: boolean;
  /** Extra keys from parsed profile files (config-style additions ride along unread). */
  [key: string]: unknown;
}

export interface SwitchProfile {
  body: string;
  model: string | null;
  /** Declared model group; task workers only (applyProfile warns and keeps the model). */
  group?: string | null;
  /** Reasoning effort the profile pins: beats the model entry, loses to a live `/reasoning`. */
  reasoningEffort?: string | null;
  whitelistTools: string[] | null;
  blacklistTools: string[];
  manager: boolean;
}

export function resolveProfilesPath(
  cliProfilesPath?: string | null,
  configDir?: string | null,
  configProfilesPath?: string | null,
): string {
  if (cliProfilesPath) {
    return path.resolve(cliProfilesPath);
  }
  if (configProfilesPath) {
    return path.resolve(configProfilesPath);
  }
  if (configDir) {
    return path.join(configDir, DEFAULT_PROFILES_SUBPATH);
  }
  return "./config/profiles";
}

export async function loadProfileFile(profilesPath: string, profileName: string): Promise<ProfileDef | null> {
  if (!isValidProfileName(profileName)) {
    // Reject before touching the filesystem: names like `../../etc/passwd` must mean "no profile", not "read that file".
    logger.warn(
      `[profiles] rejected invalid profile name: ${JSON.stringify(String(profileName).slice(0, 80))}`,
    );
    return null;
  }

  let filePath: string;
  try {
    filePath = path.join(profilesPath, `${profileName}.profile.md`);
    const content = await fsPromises.readFile(filePath, "utf-8");
    const parsed = parseFrontMatter(content);
    if (!parsed) return null;
    const normalized = normalizeConfigKeys(parsed.frontMatter) as Partial<ProfileDef>;
    // profile no longer carries a role, drop legacy `role` key so doesn't leak into prompt assembly or UI views.
    const { role: _ignoredRole, ...fm } = normalized;
    return {
      ...fm,
      name: fm.name || profileName,
      description: fm.description || "",
      body: parsed.body || "",
      model: fm.model || null,
      group: fm.group || null,
      reasoningEffort: fm.reasoningEffort || null,
      blacklistTools: fm.blacklistTools || [],
      whitelistTools: fm.whitelistTools || null,
      manager: !!fm.manager,
      visibleWorker: !!fm.visibleWorker,
    };
  } catch {
    return null;
  }
}

export async function loadProfileFiles(profilesPath: string): Promise<Record<string, ProfileDef>> {
  const result: Record<string, ProfileDef> = {};

  let entries: Dirent[];
  try {
    entries = await fsPromises.readdir(profilesPath, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".profile.md")) continue;

    const filePath = path.join(profilesPath, entry.name);
    let content: string;
    try {
      content = await fsPromises.readFile(filePath, "utf-8");
    } catch {
      continue;
    }

    const parsed = parseFrontMatter(content);
    if (!parsed) continue;

    const normalized = normalizeConfigKeys(parsed.frontMatter) as Partial<ProfileDef>;
    // drop legacy `role` keys
    const { role: _ignoredRole, ...fm } = normalized;
    const fileStem = entry.name.replace(/\.profile\.md$/, "");

    result[fileStem] = {
      ...fm,
      name: fm.name || fileStem,
      description: fm.description || "",
      body: parsed.body || "",
      blacklistTools: fm.blacklistTools || [],
      whitelistTools: fm.whitelistTools || null,
      model: fm.model || null,
      group: fm.group || null,
      reasoningEffort: fm.reasoningEffort || null,
      manager: !!fm.manager,
      visibleWorker: !!fm.visibleWorker,
    };
  }

  return result;
}

export async function getVisibleWorkerProfiles(profilesPath: string): Promise<string[]> {
  let dir: string[];
  try {
    dir = await fsPromises.readdir(profilesPath);
  } catch {
    return [];
  }

  const profiles: string[] = [];
  for (const entry of dir) {
    if (!entry.endsWith(".profile.md")) continue;
    const profileName = entry.slice(0, -".profile.md".length);
    const profile = await loadProfileFile(profilesPath, profileName);
    if (profile && profile.visibleWorker) {
      profiles.push(profileName);
    }
  }
  return profiles;
}

function resolveSwitchProfile(
  fileProfile: Partial<ProfileDef> | null,
  configProfile: Partial<ProfileDef> | null,
): SwitchProfile {
  const body = fileProfile?.body || "";
  const model = configProfile?.model || null;
  const group = fileProfile?.group || configProfile?.group || null;
  // The effort pin joins `model` on the config side: it is a model-behavior
  // knob, and the .profile.md layer keeps the hand-authored surface it already
  // owns (body, tool filters, manager). The file's pin stands when config
  // declares none -- "config wins" means the config value REPLACES the file's.
  const reasoningEffort = configProfile?.reasoningEffort ?? fileProfile?.reasoningEffort ?? null;
  const whitelistTools = fileProfile?.whitelistTools ?? configProfile?.whitelistTools ?? null;
  const blacklistTools = fileProfile?.blacklistTools || configProfile?.blacklistTools || [];
  const manager = !!(fileProfile?.manager || configProfile?.manager);
  return { body, model, group, reasoningEffort, whitelistTools, blacklistTools, manager };
}

export interface AllProfilesOptions {
  profileFiles?: Record<string, Partial<ProfileDef>> | null;
  configProfiles?: Record<string, Partial<ProfileDef>> | null;
  profilesPath?: string;
}

export function allProfilesForSwitch(options: AllProfilesOptions): Record<string, SwitchProfile> {
  const { profileFiles, configProfiles } = options;
  const result: Record<string, SwitchProfile> = {};

  const allNames = new Set([...Object.keys(configProfiles || {}), ...Object.keys(profileFiles || {})]);

  for (const name of allNames) {
    const fileProfile = profileFiles?.[name] || null;
    const configProfile = configProfiles?.[name] || null;
    const sp = resolveSwitchProfile(fileProfile, configProfile);
    result[name] = sp;
  }

  return result;
}

export class ProfileManager {
  readonly profilesPath: string;
  #fileProfiles: Record<string, ProfileDef>;
  #configProfiles: Record<string, ProfileDef>;

  constructor(profilesPath: string, configProfiles: Record<string, ProfileDef> = {}) {
    this.profilesPath = profilesPath;
    this.#fileProfiles = {};
    this.#configProfiles = configProfiles;
  }

  static async create(
    profilesPath: string,
    configProfiles: Record<string, ProfileDef> = {},
  ): Promise<ProfileManager> {
    const manager = new ProfileManager(profilesPath, configProfiles);
    await manager.load();
    return manager;
  }

  async load(): Promise<void> {
    this.#fileProfiles = await loadProfileFiles(this.profilesPath);
  }

  async reload(): Promise<void> {
    await this.load();
  }

  getProfile(name: string): ProfileDef | null {
    const fileP = this.#fileProfiles[name] ?? null;
    const configP = this.#configProfiles[name] ?? null;
    if (!fileP && !configP) return null;

    const merged: Record<string, unknown> = {
      ...configP,
      ...fileP,
      name,
      description: fileP?.description || configP?.description || "",
      body: fileP?.body || "",
      model: fileP?.model || configP?.model || null,
      group: fileP?.group || configP?.group || null,
      reasoningEffort: configP?.reasoningEffort ?? fileP?.reasoningEffort ?? null,
      blacklistTools: fileP?.blacklistTools || configP?.blacklistTools || [],
      whitelistTools: fileP?.whitelistTools ?? configP?.whitelistTools ?? null,
      manager: fileP?.manager || configP?.manager || false,
      visibleWorker: fileP?.visibleWorker || configP?.visibleWorker || false,
    };
    delete merged.role;
    return merged as ProfileDef;
  }

  getAllNames(): string[] {
    const names = new Set([...Object.keys(this.#configProfiles), ...Object.keys(this.#fileProfiles)]);
    return [...names].sort();
  }

  getAllProfiles(): Record<string, ProfileDef> {
    const result: Record<string, ProfileDef> = {};
    for (const name of this.getAllNames()) {
      const p = this.getProfile(name);
      if (p) result[name] = p;
    }
    return result;
  }

  getProfilesForSwitch(): Record<string, SwitchProfile> {
    const result: Record<string, SwitchProfile> = {};
    for (const name of this.getAllNames()) {
      const fileP = this.#fileProfiles[name] ?? null;
      const configP = this.#configProfiles[name] ?? null;
      result[name] = resolveSwitchProfile(fileP, configP);
    }
    return result;
  }

  getVisibleWorkerProfiles(): string[] {
    return Object.entries(this.#fileProfiles)
      .filter(([, p]) => p.visibleWorker)
      .map(([name]) => name)
      .sort();
  }

  getProfilesForAgent(): Record<string, SwitchProfile> {
    const workerNames = new Set(this.getVisibleWorkerProfiles());
    const result: Record<string, SwitchProfile> = {};
    for (const name of workerNames) {
      const fileP = this.#fileProfiles[name] ?? null;
      const configP = this.#configProfiles[name] ?? null;
      result[name] = resolveSwitchProfile(fileP, configP);
    }
    return result;
  }

  getProfilesForUser(): Record<string, SwitchProfile> {
    return this.getProfilesForSwitch();
  }

  /** Get the raw file-loaded profiles before config merge (before file merge) */
  getFileProfiles(): Record<string, ProfileDef> {
    return { ...this.#fileProfiles };
  }

  /** Get the raw config-defined profiles (before file merge) */
  getConfigProfiles(): Record<string, Partial<ProfileDef>> {
    return { ...this.#configProfiles };
  }
}
