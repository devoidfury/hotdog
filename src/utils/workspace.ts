// Workspace boundary for file operations.
//
// All file tools should work through this class. It keeps paths inside the
// configured workspace roots and rejects escapes -- both direct (../) and via
// symlinks.

import { resolve as resolveAbs, sep, dirname, basename, join } from "node:path";
import { homedir } from "node:os";
import fs from "node:fs";
import { ToolError, ConfigError, formatError } from "@core/error.ts";
import { logger } from "./logger.ts";

export type PathEscapeKind = "invalid" | "direct" | "symlink" | "denied";

/**
 * True if `absolutePath` is at, or lexically under, `root`.
 *
 * `"/"` must not become `"//"` and a root with a trailing separator must not be doubled.
 * No absolute path starts with `"//"`, so a naive `root + sep` prefix test would
 * reject everything and read the whole workspace as an escape.
 */
function within(absolutePath: string, root: string): boolean {
  if (absolutePath === root) return true;
  return absolutePath.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Real path of an existing ancestor plus the not-yet-created suffix. */
function realpathWithMissing(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return path;
    missing.unshift(basename(current));
    current = parent;
    try {
      return join(fs.realpathSync.native(current), ...missing);
    } catch {
      // Keep walking until an existing ancestor can be resolved.
    }
  }
}

export class PathEscapeError extends ToolError {
  /** Why the path was rejected. Consumers branch on this instead of matching message prefixes. */
  readonly kind: PathEscapeKind;

  constructor(message: string, kind: PathEscapeKind = "direct") {
    super(message);
    this.name = "PathEscapeError";
    this.kind = kind;
  }

  static invalidInput(input: unknown): PathEscapeError {
    return new PathEscapeError(`Invalid path: ${input}`, "invalid");
  }

  static directEscape(path: string): PathEscapeError {
    return new PathEscapeError(`Path escape rejected: ${path}`, "direct");
  }

  static symlinkEscape(path: string): PathEscapeError {
    return new PathEscapeError(`Symlink escape rejected: ${path}`, "symlink");
  }

  static denied(path: string, rule: string): PathEscapeError {
    return new PathEscapeError(`Denylisted path rejected (${rule}): ${path}`, "denied");
  }
}

// Characters that make an entry a glob pattern rather than a literal path.
// Braces are included so patterns like ~/.config/{a,b} are detected even
// without a *.
const GLOB_MAGIC = /[*?\[{]/;

/**
 * Expand a raw config entry: leading `~` or `~/...` becomes the user's home
 * directory. `~user` and anything else is left as-is.
 */
function expandTilde(entry: string): string {
  if (entry === "~") return homedir();
  if (entry.startsWith("~/")) return homedir() + entry.slice(1);
  return entry;
}

/**
 * Expand raw `workspace.paths` entries into concrete absolute paths.
 *
 * Per entry: tilde-expand, then glob-expand (via Bun.Glob) if the entry has glob magic, else treat as a literal.
 * Glob matches resolve against CWD. A glob matching nothing but existing as a literal path (e.g. a name containing `[`) is used as-is;
 * a glob or literal that does not exist is dropped with a warning -- a missing root is a warning, not fatal, so one stale entry
 * doesn't take down the session. If every entry drops, that is fatal.
 * A pattern the glob engine refuses to compile (bun >= 1.4.4 throws on NUL bytes) is treated as matching nothing, same fallback.
 *
 * @returns Absolute lexical paths, deduplicated, order-preserving, never empty.
 * @throws ConfigError on a non-array/non-string input, or if nothing resolved.
 */
export function expandWorkspacePaths(entries: readonly string[]): string[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ConfigError("workspace.paths must be a non-empty array of paths");
  }

  const roots: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new ConfigError(`workspace.paths entries must be non-empty strings, got: ${entry}`);
    }

    const expanded = expandTilde(entry);
    const isGlob = GLOB_MAGIC.test(expanded);
    let matches: string[];
    if (isGlob) {
      try {
        // onlyFiles:false -- workspace roots are usually directories, and scanSync defaults to files only.
        matches = Array.from(new Bun.Glob(expanded).scanSync({ onlyFiles: false }));
      } catch (e) {
        // The engine rejects some patterns outright (TypeError on NUL bytes since bun 1.4.4).
        // An uncompilable pattern matches nothing; without this catch a raw TypeError escapes
        // config loading instead of the documented drop/ConfigError contract.
        logger.warn(`workspace path pattern '${entry}' rejected by the glob engine: ${formatError(e)}`);
        matches = [];
      }
    } else {
      matches = [expanded];
    }

    if (isGlob && matches.length === 0) {
      // The entry may be a literal path whose name merely contains glob
      // magic (e.g. "my[1]dir"). Fall back to it if it exists on disk.
      const literal = resolveAbs(process.cwd(), expanded);
      if (fs.existsSync(literal)) {
        roots.push(literal);
        continue;
      }
      logger.warn(`workspace path pattern '${entry}' matched nothing`);
      continue;
    }

    for (const match of matches) {
      const abs = resolveAbs(process.cwd(), match);
      if (!fs.existsSync(abs)) {
        logger.warn(`workspace path does not exist: ${abs} (from '${entry}')`);
        continue;
      }
      roots.push(abs);
    }
  }

  const unique = [...new Set(roots)];
  if (unique.length === 0) {
    throw new ConfigError(
      `no workspace paths exist (from ${entries.map((e) => `'${e}'`).join(", ")})`,
    );
  }
  return unique;
}

/**
 * Built-in denylist for sensitive paths inside any workspace root.
 *
 * Runtime fallback when a `Workspace` is built without an explicit list.
 * (the real default is the `workspace.deny` config key; a test pins the two lists in sync).
 *
 * Rules are slash-separated globs against the resolved path's components and may start at any depth:
 *   `.ssh` denies that directory and everything below it wherever it sits.
 *   `*`/`?` glob within one component, never across `/` (no `[...]` classes).
 *    A `!` prefix negates; rules evaluate in order, last match wins (gitignore-style), so `!.env.example` carves an exception out.
 *
 * Root exception: a positive rule never applies to a root sitting at or below the denied level
 * (e.g. a root of `~/.config/tool` is trusted; the rest don't fire inside it).
 */
export const DEFAULT_DENY_PATTERNS: readonly string[] = [
  ".ssh",
  ".config",
  ".git",
  ".aws",
  ".azure",
  ".docker",
  ".gnupg",
  ".kube",
  ".*profile",
  ".*rc",
  "*.local*",
  ".env*",
  "!.env.example",
];

/**
 * Compile one path component to a segment-glob regex: `*` = any run of
 * non-separator chars, `?` = one char, everything else literal.
 */
function componentToRegex(component: string): RegExp {
  let rx = "";
  for (const ch of component) {
    if (ch === "*") rx += "[^/]*";
    else if (ch === "?") rx += "[^/]";
    else rx += ch.replace(/[.*+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${rx}$`);
}

/**
 * Compiled component regexes, keyed by the RULE STRING -- never by component or
 * by path. Deny checking is the hottest path in the product (every resolveSafe
 * and every entry of a workspace walk pays one compile per rule per component
 * list), and recompiling was over half of a 20k-entry scan. Every rule the
 * product evaluates comes from config, so the key set is config-bounded; the
 * cap is for callers that pass something else, and clearing at the limit costs
 * one recompile burst and no verdict.
 */
const RULE_CACHE_LIMIT = 1024;
const ruleCache = new Map<string, RegExp[]>();

function ruleRegexes(rule: string): RegExp[] {
  const cached = ruleCache.get(rule);
  if (cached !== undefined) return cached;
  const rx = rule.split("/").filter(Boolean).map(componentToRegex);
  if (ruleCache.size >= RULE_CACHE_LIMIT) ruleCache.clear();
  ruleCache.set(rule, rx);
  return rx;
}

/**
 * True if a rule's component sequence appears at any position in the path's component list.
 * Exported so other rule surfaces share the exact deny-list semantics instead of growing a second glob dialect.
 */
export function pathMatchesRule(components: string[], rule: string): boolean {
  const rx = ruleRegexes(rule);
  if (rx.length === 0) return false;
  for (let i = 0; i + rx.length <= components.length; i++) {
    let ok = true;
    for (let j = 0; j < rx.length; j++) {
      if (!rx[j]!.test(components[i + j]!)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Multi-root workspace boundary.
 *
 * Relative paths resolve against the primary root (`roots[0]`); absolute paths are accepted if they fall inside any configured root.
 * Escapes -- directly or via symlinks -- are rejected, except symlinks whose real location is inside another configured root.
 * Denylisted paths (the `workspace.deny` config key) are rejected too (see `resolveSafe`).
 */
export class Workspace {
  readonly roots: string[];
  readonly deniedPatterns: readonly string[];

  /**
   * @param deniedPatterns - Denylist rules for `resolveSafe`; defaults to `DEFAULT_DENY_PATTERNS`.
   * An explicit empty array disables the denylist. Entries must be strings (a `ConfigError` is thrown otherwise).
   */
  constructor(roots: string | string[], deniedPatterns: readonly string[] = DEFAULT_DENY_PATTERNS) {
    const normalized = (Array.isArray(roots) ? roots : [roots]).map((r) => resolveAbs(r));
    if (normalized.length === 0) {
      throw new ConfigError("Workspace roots must not be empty");
    }
    if (deniedPatterns.some((r) => typeof r !== "string")) {
      throw new ConfigError("deniedPatterns entries must be strings");
    }
    this.roots = normalized;
    this.deniedPatterns = deniedPatterns;
  }

  get root(): string {
    return this.roots[0]!;
  }

  #ownerRoot(absolutePath: string): string | null {
    const resolved = resolveAbs(absolutePath);
    for (const r of this.roots) {
      if (within(resolved, r)) return r;
    }
    return null;
  }

  /**
   * Evaluate `this.deniedPatterns` against a resolved absolute path.
   *
   * Rules evaluate in order, last match wins (gitignore-style, so `!` negations override an earlier positive rule).
   * A positive rule is skipped when the owning root sits at/below the denied level --
   * a root configured directly inside a denylisted directory is explicitly trusted.
   *
   * @returns The matched rule (for the error message), or null if allowed.
   */
  #deniedRule(resolved: string, owner: string): string | null {
    const comps = resolved.split(sep).filter(Boolean);
    const ownerComps = owner.split(sep).filter(Boolean);
    let matched: string | null = null;
    let denied = false;
    for (const candidate of this.deniedPatterns) {
      const negated = candidate.startsWith("!");
      const rule = negated ? candidate.slice(1) : candidate;
      // Root exception: the root is explicitly at/below this level.
      if (!negated && pathMatchesRule(ownerComps, rule)) continue;
      if (pathMatchesRule(comps, rule)) {
        matched = candidate;
        denied = !negated;
      }
    }
    return denied ? matched : null;
  }

  /**
   * Resolve a workspace path, rejecting escapes.
   *
   * Relative paths resolve against the primary root; absolute paths are accepted if inside any configured root.
   * The denylist is enforced on both the lexical path and the real path, so symlinks cannot name their way around it (see below).
   *
   * @param path - Relative to the primary root, or absolute.
   * @returns The resolved absolute path.
   * @throws PathEscapeError if the path escapes the workspace or is denylisted.
   */
  resolveSafe(path: string): string {
    // NUL is a literal filename character on Linux, so path.resolve keeps it; a returned
    // path containing one crashes every downstream fs call with a raw TypeError instead of
    // a clean PathEscapeError. Reject it as invalid input.
    if (!path || typeof path !== "string" || path.includes("\u0000")) {
      throw PathEscapeError.invalidInput(path);
    }

    const resolved = resolveAbs(this.root, path);

    // Reject direct escapes: no configured root contains the result.
    const owner = this.#ownerRoot(resolved);
    if (!owner) {
      throw PathEscapeError.directEscape(path);
    }

    // Reject denylisted paths (ssh dirs, dotfiles, env files, ...).
    const denied = this.#deniedRule(resolved, owner);
    if (denied !== null) {
      throw PathEscapeError.denied(path, denied);
    }

    // Reject symlink escapes: walk existing ancestors and check their real paths against every configured root's REAL path,
    // so a symlink pointing at a different configured root still counts as inside the workspace.
    let current = resolved;
    const realRoots = this.#realRoots();
    while (current.length > owner.length) {
      if (fs.existsSync(current)) {
        const real = fs.realpathSync.native(current);
        if (!this.#insideRealRoots(real, realRoots)) {
          throw PathEscapeError.symlinkEscape(path);
        }
      }
      current = dirname(current);
    }

    // A dangling symlink as the final component evades the existsSync-based ancestor check (it follows the link to a missing target),
    // yet a write would create the file at the target -- possibly outside the root. Follow the final link chain explicitly;
    // each hop must stay inside the root. lstat doesn't follow links, so a missing final target is just a non-existent path (allowed).
    let probe = resolved;
    for (let hop = 0; hop < 40; hop++) {
      let st;
      try {
        st = fs.lstatSync(probe);
      } catch {
        break; // final component does not exist -- nothing to follow
      }
      if (!st.isSymbolicLink()) break;
      probe = resolveAbs(dirname(probe), fs.readlinkSync(probe));
      // The root itself may be a symlink; the ancestor walk accepts anything
      // under ANY root's REAL path, so the probe must too.
      const inLexicalRoot = within(probe, owner);
      // Compare in one domain: the hop target's lexical spelling differs from its
      // real path whenever an ancestor is a symlink (macOS /var, /tmp) or the target
      // is spelled through one. A hop whose REAL location is a configured root is
      // inside the workspace by definition; a dangling hop keeps the lexical check.
      let probeReal = probe;
      try {
        probeReal = fs.realpathSync.native(probe);
      } catch {
        // dangling: the lexical form is all we have (same check as before)
      }
      if (!inLexicalRoot && !this.#insideRealRoots(probeReal, realRoots)) {
        throw PathEscapeError.symlinkEscape(path);
      }
    }

    // Re-check the denylist against the REAL path: a symlink inside the root (or a symlinked ancestor)
    // may name a denied target the lexical path cannot reveal (e.g. `notes.md` -> `.ssh/id_rsa`).
    let real = probe;
    try {
      real = fs.realpathSync.native(probe);
    } catch {
      // The final component may not exist yet. Resolve the nearest existing
      // ancestor and append the missing suffix so the deny recheck sees the
      // real landing path rather than a symlink's lexical spelling.
      real = realpathWithMissing(probe);
    }
    // The root exemption applies to the REAL location of the owning root, so a symlinked root below a denied level stays trusted;
    // if the real path lands in a different configured root, that root's exemptions apply.
    let ownerReal = owner;
    try {
      ownerReal = fs.realpathSync.native(owner);
    } catch {
      // owner vanished; the lexical form is fine
    }
    const realOwner =
      realRoots.find((rr) => within(real, rr)) ?? ownerReal;
    const deniedReal = this.#deniedRule(real, realOwner);
    if (deniedReal !== null) {
      throw PathEscapeError.denied(path, deniedReal);
    }

    return resolved;
  }

  /**
   * Real (symlink-resolved) locations of all configured roots. Roots that
   * have vanished since construction contribute nothing.
   */
  #realRoots(): string[] {
    const reals: string[] = [];
    for (const r of this.roots) {
      try {
        reals.push(fs.realpathSync.native(r));
      } catch {
        // root no longer exists -- nothing to compare against
      }
    }
    return reals;
  }

  /** True if p is at, or lexically under, any of the given real root paths. */
  #insideRealRoots(p: string, realRoots: string[]): boolean {
    for (const rr of realRoots) {
      if (within(p, rr)) return true;
    }
    return false;
  }

  contains(absolutePath: string): boolean {
    return this.#ownerRoot(absolutePath) !== null;
  }

  /** Workspace-relative path against the first containing root, or null if outside. */
  relative(absolutePath: string): string | null {
    const resolved = resolveAbs(absolutePath);
    const owner = this.#ownerRoot(resolved);
    if (!owner) return null;
    return resolved.slice(owner.length).replace(/^\/+/, "");
  }
}
