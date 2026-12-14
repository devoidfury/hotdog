/**
 * Shared syntax tokenizer registry: pure text -> typed token runs, with no
 * palette and no ANSI. Sinks own the coloring (terminal palettes, webui CSS
 * classes); the tokenizers only classify.
 *
 * The registry is split into a static MANIFEST and a lazy scanner set:
 *
 *  - The manifest (below) is the single source of truth for NAME metadata:
 *    lang, aliases, extensions/basenames. It is assembled at import time from
 *    literals, so guessLangForBase, listRenderableLangs and every metadata
 *    answer stays a synchronous Map read with nothing loaded. Each entry
 *    names a slug (= the def's file name) and carries a module thunk.
 *  - The scanner arrives only when someone asks: ensureTokenizer(lang)
 *    resolves the thunk once (in-flight dedupe, honest failure caching -- a
 *    failed load stays failed, never a retry storm), registers through the
 *    replace-per-field registerSyntax, and resolves. getTokenizer stays
 *    sync-or-undefined: it answers only what is loaded.
 *
 * Which side loads what: the CLIENT (webui bundle) ships zero tokenizer
 * bodies -- the thunk's specifier is COMPUTED (defModuleUrl), so the bundler
 * leaves it native and the browser fetches GET /syntax/<slug>.js from the
 * webui listener (src/extensions/webui/syntax-route.ts; the slug set is the
 * fixed manifest allowlist, no request path touches the filesystem). NODE
 * wants synchronous answers (terminal ANSI, markdown's mid-doc getTokenizer
 * calls), so node entry points import ./all.ts, the eager sibling that
 * imports and registers every def up front; the test layer preloads the same
 * file (bunfig [test] preload). The manifest's module thunk resolves to the
 * def's own file on the file: side, so node lazy loads work too; a test
 * pins that every thunk resolves to a def whose lang matches the entry.
 *
 * A def with no module in the manifest is a lang driven outside this
 * registry (markdown: its scanner is stateful and lives in markdown.ts) --
 * guessLangForBase answers the name, getTokenizer answers undefined, and a
 * sink reading only the registry renders plain text. The file-body seam
 * (./file-runs.ts) is what closes that gap for the sinks that highlight a
 * file: it knows markdown's scanner and dispatches to it.
 *
 * Registration is replace-per-field: re-registering a lang keeps the
 * fields the new def omits, so registerTokenizer(lang, fn) retargets a
 * scanner without wiping its aliases. Canonical names resolve exactly as
 * registered; alias and extension keys index case-insensitively, and a
 * later registration wins a collision. Every lookup is a Map read: a lang
 * name shadowing Object.prototype misses, never resolves.
 *
 * Styling is NOT the registry's job: sinks own their palettes and unknown
 * token classes render unstyled by design -- a custom extension lang
 * renders with structure only until the house knows its classes.
 */

/** One token run: a contiguous slice of the input sharing a token class. */
export interface SyntaxRun {
  /** Tokenizer-defined class, e.g. "command"/"operator"/"default" for
   * shell. Renderers style the classes they know and pass the rest through
   * unstyled. */
  type: string;
  text: string;
}

/** Splits text into ordered token runs. Contract: concatenating every
 * run's text reproduces the input exactly (lossless, no reordering). */
export type SyntaxTokenizer = (text: string) => SyntaxRun[];

/** A language as the registry knows it: the scanner plus the name metadata
 * the sinks consult. Metadata is data, never callbacks -- guessing stays a
 * table lookup any sink can run blind. */
export interface SyntaxDef {
  /** Canonical lang name (getTokenizer's key; fences resolve to it). */
  lang: string;
  /** The scanner; absent means guess-but-plain (see the header). */
  tokenize?: SyntaxTokenizer;
  /** Fence-info aliases that resolve to this lang (`py` -> python). Aliases
   * never become file extensions: a source file's extension is the def's
   * own choice, not a spelling accident. */
  aliases?: readonly string[];
  /** Dotless file extensions that guess this lang (`c`, `hpp`). */
  extensions?: readonly string[];
  /** Basenames matching exactly or as a `<name>.` prefix, case-insensitive
   * -- the Dockerfile shape: no extension to guess from, and the variant
   * spelling (`Dockerfile.dev`) must not fall through to a `.dev` guess.
   * Basenames outrank extensions. */
  basenames?: readonly string[];
}

/** One lazy built-in: the def's metadata (mirrored into this manifest at
 * import time, and pinned against the def by a test), the chunk slug, and
 * the module thunk that delivers the scanner. */
export interface SyntaxManifestEntry {
  /** Canonical lang name -- getTokenizer's key, the same name the def
   * carries on its lang field (the drift pin). */
  lang: string;
  /** The def's file stem (cs.ts -> "cs" for lang "csharp"). The webui chunk
   * route's allowlist key: GET /syntax/<slug>.js serves exactly these. */
  slug: string;
  aliases?: readonly string[];
  extensions?: readonly string[];
  basenames?: readonly string[];
  /** Resolves to the def module. The specifier is COMPUTED at call time
   * (a function returning a URL string), so the serve-mode bundler never
   * sees a static path, keeps the import() native, and the bytes arrive on
   * demand instead of in the initial bundle. Do not "simplify" this to
   * inline URL literals. */
  module: () => Promise<Record<string, unknown>>;
}

/** The module URL for one slug. The branch must stay a RUNTIME question:
 * the serve-mode bundler replaces import.meta.url with the source file's
 * literal URL, so it can never be the discriminator. globalThis.process is:
 * the browser bundle has no process at all (this app ships zero shims),
 * bun/node -- and the test layer, happy-dom included -- always do.
 *  - node/bun/tests: the .ts sibling, imported natively (file:).
 *  - the served webui bundle: root-relative "/syntax/<slug>.js" -- the
 *    native import() (behind the bundler's hmr.dynamicImport, which misses
 *    its module registry and falls back to a real fetch) resolves it against
 *    the page origin, straight onto the webui chunk route. */
function defModuleUrl(slug: string): string {
  const g = globalThis as { process?: { versions?: { bun?: string } } };
  return g.process?.versions?.bun !== undefined
    ? new URL(`./${slug}.ts`, import.meta.url).href
    : `/syntax/${slug}.js`;
}

/** Chunks that are not languages: the scan cores a def imports. Fixed and
 * static like the manifest; they never resolve a lang. */
const SHARED_MODULES: ReadonlySet<string> = new Set(["clike"]);

/** Source file for a manifest slug or shared module; undefined otherwise. */
export function syntaxDefSourceUrl(slug: string): URL | undefined {
  return SYNTAX_BY_SLUG.has(slug) || SHARED_MODULES.has(slug)
    ? new URL(`./${slug}.ts`, import.meta.url)
    : undefined;
}

// One entry per scanner family, in registration order. jsx/tsx are ALIASES
// of their scanner's def, not second names: one def, one place to know the
// family exists. Metadata mirrors each def verbatim; the manifest-drift test
// imports every thunk and pins lang/aliases/extensions/basenames equality,
// which is the only thing standing between this table and the defs.
const MANIFEST: readonly SyntaxManifestEntry[] = [
  { lang: "shell", slug: "shell", aliases: ["sh", "bash", "zsh"], extensions: ["sh", "bash", "zsh"], basenames: [".bashrc", ".bash_profile", ".zshrc", ".zshenv", ".profile"], module: () => import(defModuleUrl("shell")) },
  { lang: "yaml", slug: "yaml", aliases: ["yml"], extensions: ["yaml", "yml"], module: () => import(defModuleUrl("yaml")) },
  { lang: "json", slug: "json", aliases: ["jsonc", "jsonl"], extensions: ["json", "jsonc", "jsonl", "geojson", "avsc"], module: () => import(defModuleUrl("json")) },
  { lang: "css", slug: "css", extensions: ["css"], module: () => import(defModuleUrl("css")) },
  { lang: "html", slug: "html", aliases: ["htm"], extensions: ["html", "htm", "xhtml"], module: () => import(defModuleUrl("html")) },
  { lang: "toml", slug: "toml", extensions: ["toml"], module: () => import(defModuleUrl("toml")) },
  { lang: "ini", slug: "ini", extensions: ["ini", "service", "socket", "timer"], basenames: [".editorconfig", ".gitconfig"], module: () => import(defModuleUrl("ini")) },
  { lang: "xml", slug: "xml", extensions: ["xml", "svg", "xsd"], module: () => import(defModuleUrl("xml")) },
  { lang: "python", slug: "python", aliases: ["py"], extensions: ["py", "pyi"], module: () => import(defModuleUrl("python")) },
  { lang: "javascript", slug: "javascript", aliases: ["js", "node", "jsx"], extensions: ["js", "jsx", "mjs", "cjs"], module: () => import(defModuleUrl("javascript")) },
  { lang: "typescript", slug: "typescript", aliases: ["ts", "tsx"], extensions: ["ts", "tsx", "mts", "cts"], module: () => import(defModuleUrl("typescript")) },
  { lang: "c", slug: "c", extensions: ["c", "h", "cu", "cuh", "glsl", "hlsl"], module: () => import(defModuleUrl("c")) },
  { lang: "dockerfile", slug: "dockerfile", aliases: ["docker"], basenames: ["Dockerfile", "Containerfile"], module: () => import(defModuleUrl("dockerfile")) },
  { lang: "go", slug: "go", extensions: ["go"], module: () => import(defModuleUrl("go")) },
  { lang: "sql", slug: "sql", extensions: ["sql"], module: () => import(defModuleUrl("sql")) },
  { lang: "make", slug: "make", aliases: ["makefile"], extensions: ["mk", "mak"], basenames: ["Makefile", "GNUmakefile"], module: () => import(defModuleUrl("make")) },
  { lang: "env", slug: "env", aliases: ["dotenv", "envfile"], extensions: ["env"], basenames: [".env"], module: () => import(defModuleUrl("env")) },
  { lang: "gitignore", slug: "gitignore", aliases: ["gitignore"], basenames: [".gitignore", ".gitignore_global"], module: () => import(defModuleUrl("gitignore")) },
  { lang: "graphql", slug: "graphql", aliases: ["gql", "graphqls"], extensions: ["graphql", "gql", "graphqls"], module: () => import(defModuleUrl("graphql")) },
  { lang: "lua", slug: "lua", aliases: ["lua"], extensions: ["lua"], module: () => import(defModuleUrl("lua")) },
  { lang: "rust", slug: "rust", extensions: ["rs"], module: () => import(defModuleUrl("rust")) },
  { lang: "php", slug: "php", extensions: ["php"], module: () => import(defModuleUrl("php")) },
  { lang: "java", slug: "java", extensions: ["java"], module: () => import(defModuleUrl("java")) },
  { lang: "csharp", slug: "cs", extensions: ["cs"], module: () => import(defModuleUrl("cs")) },
  { lang: "ruby", slug: "ruby", extensions: ["rb", "gemspec"], module: () => import(defModuleUrl("ruby")) },
  { lang: "kotlin", slug: "kotlin", extensions: ["kt", "kts"], module: () => import(defModuleUrl("kotlin")) },
  { lang: "groovy", slug: "groovy", extensions: ["groovy", "gradle"], basenames: ["Jenkinsfile"], module: () => import(defModuleUrl("groovy")) },
  { lang: "dart", slug: "dart", extensions: ["dart"], module: () => import(defModuleUrl("dart")) },
  { lang: "cpp", slug: "cpp", extensions: ["cpp", "cc", "cxx", "hpp", "hh", "hxx", "ipp"], module: () => import(defModuleUrl("cpp")) },
  { lang: "swift", slug: "swift", extensions: ["swift"], module: () => import(defModuleUrl("swift")) },
  { lang: "cmake", slug: "cmake", extensions: ["cmake"], basenames: ["CMakeLists.txt"], module: () => import(defModuleUrl("cmake")) },
  { lang: "zig", slug: "zig", extensions: ["zig"], module: () => import(defModuleUrl("zig")) },
  { lang: "elixir", slug: "elixir", extensions: ["ex", "exs"], module: () => import(defModuleUrl("elixir")) },
  { lang: "diff", slug: "diff", extensions: ["diff", "patch"], module: () => import(defModuleUrl("diff")) },
  { lang: "crystal", slug: "crystal", extensions: ["cr"], module: () => import(defModuleUrl("crystal")) },
  { lang: "erlang", slug: "erlang", extensions: ["erl", "hrl"], module: () => import(defModuleUrl("erlang")) },
  { lang: "hcl", slug: "hcl", extensions: ["tf", "tfvars", "hcl"], module: () => import(defModuleUrl("hcl")) },
  { lang: "scss", slug: "scss", extensions: ["scss"], module: () => import(defModuleUrl("scss")) },
  { lang: "nix", slug: "nix", extensions: ["nix"], module: () => import(defModuleUrl("nix")) },
  { lang: "protobuf", slug: "protobuf", aliases: ["proto"], extensions: ["proto"], module: () => import(defModuleUrl("protobuf")) },
];

const SYNTAXES = new Map<string, SyntaxDef>();
const ALIASES = new Map<string, string>(); // lowercase alias -> canonical lang
const EXTENSIONS = new Map<string, string>(); // lowercase extension -> canonical lang
const BASENAMES: { name: string; lang: string }[] = []; // lowercase, in registration order
const MANIFEST_BY_LANG = new Map<string, SyntaxManifestEntry>();
const SYNTAX_BY_SLUG = new Map<string, SyntaxManifestEntry>();

/** The lazy built-ins, in registration order: metadata is live at import
 * time, scanners arrive via ensureTokenizer. The webui chunk route reads
 * this set for its fixed slug allowlist. */
export const SYNTAX_MANIFEST: readonly SyntaxManifestEntry[] = MANIFEST;

/** Register (or replace fields of) a language. Provide only what changes:
 * fields the def omits keep their previous values, so a plain
 * re-registration never strips metadata. Aliases/extensions/basenames are
 * REPLACED as a whole, never appended to. */
export function registerSyntax(def: SyntaxDef): void {
  const prev = SYNTAXES.get(def.lang);
  SYNTAXES.set(def.lang, {
    lang: def.lang,
    tokenize: def.tokenize ?? prev?.tokenize,
    aliases: def.aliases ?? prev?.aliases,
    extensions: def.extensions ?? prev?.extensions,
    basenames: def.basenames ?? prev?.basenames,
  });
  reindex();
}

/** Register (or replace) the tokenizer for a lang name; metadata the lang
 * already carries survives. */
export function registerTokenizer(lang: string, tokenizer: SyntaxTokenizer): void {
  registerSyntax({ lang, tokenize: tokenizer });
}

/** Look up a tokenizer by lang name; undefined means the scanner is NOT
 * LOADED YET or the lang has none at all -- the caller renders plain text
 * (and, on the client, calls ensureTokenizer to make the next paint
 * colored). Unknown lang or a guess-only def is exactly the same answer. */
export function getTokenizer(lang: string): SyntaxTokenizer | undefined {
  return SYNTAXES.get(lang)?.tokenize;
}

/** The lang names a renderer can COLOR: every manifest lang (the chunk is
 * always fetchable, so the name is honest even before it lands -- sinks
 * render plain in between) plus any custom def that carries a scanner,
 * sorted for display. Guess-but-plain non-manifest defs are absent
 * (offering a name that renders plain would lie); sinks with stateful
 * scanners -- markdown -- add themselves at the call site. */
export function listRenderableLangs(): string[] {
  const langs = new Set<string>(MANIFEST_BY_LANG.keys());
  for (const def of SYNTAXES.values()) if (def.tokenize !== undefined) langs.add(def.lang);
  return [...langs].sort();
}

/** A lang this registry can eventually color: a manifest entry (chunk
 * fetchable) or a registered def that already carries a scanner. */
function isRenderable(lang: string): boolean {
  return MANIFEST_BY_LANG.has(lang) || SYNTAXES.get(lang)?.tokenize !== undefined;
}

/** Resolve a fence-info word to a canonical lang that CAN be colored
 * (the word itself, or a registered alias; the caller owns any
 * lowercasing). Undefined means the fence renders as plain code. Note the
 * lazy posture: a manifest lang resolves BEFORE its chunk lands -- the
 * sink renders plain now and re-renders when ensureTokenizer delivers. */
export function resolveSyntaxLang(word: string): string | undefined {
  if (isRenderable(word)) return word;
  const canon = ALIASES.get(word.toLowerCase());
  return canon !== undefined && isRenderable(canon) ? canon : undefined;
}

/** Guess the lang for one file BASENAME (no path): registered basenames
 * first (exact or `<name>.` prefix, case-insensitive -- `Dockerfile.dev`
 * outranks any lang that might ever claim `.dev`), then the extension
 * after the last dot. A dotless or dot-first name with no basename match
 * misses; an extension no def claims misses. Answers from the manifest,
 * so it never waits on a load. */
export function guessLangForBase(base: string): string | undefined {
  const lower = base.toLowerCase();
  for (const b of BASENAMES) {
    if (lower === b.name || lower.startsWith(b.name + ".")) return b.lang;
  }
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return EXTENSIONS.get(lower.slice(dot + 1));
}

/** In-flight (or settled) loads by canonical lang: one entry per lang, ever.
 * A settled failure keeps its resolved-undefined promise, so a dead chunk
 * costs zero retries -- the sink just keeps rendering plain. */
const PENDING = new Map<string, Promise<SyntaxTokenizer | undefined>>();

/** Load and register the scanner for a lang (idempotent). Resolves to the
 * tokenizer, or undefined meaning "plain, honestly": no manifest entry, or
 * the load/registration failed. Concurrent callers share one promise, and
 * a settled failure is cached forever (no retry storm; a later
 * registerTokenizer still fixes the answer for future calls).
 * `load` replaces the manifest thunk for THIS call only -- a test seam for
 * the failure and drift branches, which the real file:/chunk URLs cannot
 * fail on demand. */
export function ensureTokenizer(
  lang: string,
  load?: () => Promise<Record<string, unknown>>,
): Promise<SyntaxTokenizer | undefined> {
  const loaded = getTokenizer(lang);
  if (loaded !== undefined) return Promise.resolve(loaded);
  const inflight = PENDING.get(lang);
  if (inflight !== undefined) return inflight;
  const entry = MANIFEST_BY_LANG.get(lang);
  if (entry === undefined) return Promise.resolve(undefined);
  const loading = (load ?? entry.module)()
    .then((mod) => {
      const def = pickSyntaxDef(mod, lang);
      if (def === undefined) return undefined;
      registerSyntax(def);
      return def.tokenize;
    })
    .catch(() => undefined);
  PENDING.set(lang, loading);
  return loading;
}

/** The def for `lang` inside a loaded module: the export whose lang field
 * matches (a module exports its SyntaxDef plus tokenizer functions; a
 * mismatched lang is a manifest/def drift and loads as a failure). */
function pickSyntaxDef(mod: Record<string, unknown>, lang: string): SyntaxDef | undefined {
  for (const value of Object.values(mod)) {
    if (
      value !== null
      && typeof value === "object"
      && (value as SyntaxDef).lang === lang
      && typeof (value as SyntaxDef).tokenize === "function"
    ) {
      return value as SyntaxDef;
    }
  }
  return undefined;
}

/** Rebuild the alias/extension/basename indexes from the defs. Registration
 * is rare (boot, or an extension author once); guessing is a Map read. */
function reindex(): void {
  ALIASES.clear();
  EXTENSIONS.clear();
  BASENAMES.length = 0;
  for (const def of SYNTAXES.values()) {
    for (const alias of def.aliases ?? []) ALIASES.set(alias.toLowerCase(), def.lang);
    for (const ext of def.extensions ?? []) EXTENSIONS.set(ext.toLowerCase(), def.lang);
    for (const name of def.basenames ?? []) BASENAMES.push({ name: name.toLowerCase(), lang: def.lang });
  }
}

// Manifest metadata registers at import time (no scanners; replace-per-field
// keeps any earlier registration's fields -- a def arriving later through
// all.ts or ensureTokenizer adds the tokenize and nothing else changes).
for (const entry of MANIFEST) {
  MANIFEST_BY_LANG.set(entry.lang, entry);
  SYNTAX_BY_SLUG.set(entry.slug, entry);
  registerSyntax({
    lang: entry.lang,
    aliases: entry.aliases,
    extensions: entry.extensions,
    basenames: entry.basenames,
  });
}

// Metadata-only registrations: names the file view guesses honestly
// while getTokenizer stays undefined (the registry contract). markdown
// is deliberately stateless-registry-less -- the sink drives its
// stateful scanner (markdown.ts).
registerSyntax({ lang: "markdown", extensions: ["md", "markdown"] });
