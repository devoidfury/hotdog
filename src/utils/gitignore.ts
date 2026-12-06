import { posix } from "node:path";

const DEFAULT_IMPLICIT_PATTERNS = [".git"];

/** Compile budget for one classifier. Posture: unmatched rules (the shape
 *  of ignore noise) cost ~0.12us each, so 128 of them over file-search's
 *  20k maxScanned cap run ~0.3s per layer. Matching rules are bounded by
 *  the per-rule cost and arity budgets below, and a nested walk charges
 *  every compiled layer against one aggregate (MAX_IGNORE_WALK_COST in
 *  file-search.ts), so the ruleset an entry pays is bounded across layers,
 *  not just inside one. Retention floor: ordinary files compile whole
 *  (hotdog's own .gitignore: 74 rules); past the cap the first N win. */
export const MAX_GITIGNORE_RULES = 128;

/** Per-rule COST budget for one classifier. The rule cap bounds rule COUNT
 *  and file-search's 256 KiB read cap bounds BYTES, but neither bounds one
 *  rule's DP cost: a body of 681 chained boundary-glob groups + `*.ts`
 *  measured >50 s (20k-entry walk) because a chained dirGlob seeds DP rows
 *  the dead-suffix bail cannot kill. Runs of dirGlob collapse first
 *  (zero-or-more dirs twice == once), then tokens are priced: lit/star/any/
 *  crossStar/dirGlob/deepInside cost 1 each, a class costs 1 + body,
 *  because the matcher re-scans the whole class body for EVERY path char
 *  (a member is one comparison, a range two). A rule of priced cost C
 *  against a path of length L pays ~C x L cells (~2 ns each, measured);
 *  pricing classes by body makes every token kind comparable -- a 60-member
 *  `[!...]` class counted as ONE token before, and a ruleset of them
 *  (63 tokens, in budget) measured 44 ms per entry, 14.9 min at the 20k
 *  cap. Over-budget rules are DROPPED whole -- never truncated: cutting a
 *  pattern's tail off can make it match strictly MORE -- and together with
 *  MAX_GITIGNORE_RULE_ARITY below, a rule still consumes its
 *  MAX_GITIGNORE_RULES slot: the first 128 rule lines in file order win;
 *  among them the over-budget ones never ignore, and an over-budget
 *  negation no longer reinstates (same posture as rules past the cap).
 *  Ceiling for ONE whole layer at the 20k maxScanned cap with every rule
 *  crafted DP-alive: 128 rules x 64 units x pathLen (~2 ns per cell, so
 *  ~3 s per 10 chars of path length per 20k entries). searchWorkspace
 *  drops any whole layer past MAX_IGNORE_WALK_COST and budgets the call's
 *  total charged work separately (MAX_IGNORE_WALK_CELLS in file-search.ts).
 *  A consumer without either (project-info's `_loadGitignoreFilter`) pays
 *  the 128-rule ceiling per enumerated path: a max-budget fully-alive
 *  crafted ruleset measured ~11 s per 10k paths at 64-char names and
 *  ~183 s per 10k (~18 ms/path) at that consumer's legal ~1,279-char paths
 *  (du depth 5 x 255-byte names) -- the ceiling is cost x pathLen; length
 *  is priced nowhere. (Its recorded 63-token `*a`-chain exposure dies at
 *  the arity cap: ~15 ms.) Ordinary files are nothing like the ceiling:
 *  unmatched rules (the bulk of ignore noise) bail in ~2 passes
 *  (~0.12 us/pair).
 *  Retention floor: realistic bodies are short -- hotdog's own .gitignore
 *  maxes at 50 cost units -- so 64 compiles ordinary files whole. */
export const MAX_GITIGNORE_RULE_TOKENS = 64;

/** Per-rule ALIVE-WILDCARD arity budget: the count of star/any/class/
 *  crossStar tokens. These four re-arm the DP row on every path, so a rule
 *  made of them pays its full cost on EVERY entry whatever the tree holds;
 *  the cost budget alone still lets 63 units of `*a`-chain through (18.7 s
 *  at the 20k cap, and 9.7 s per 10k for project-info, which has no walk
 *  aggregate; that shape now prices to ~15 ms there). The arity cap kills
 *  chain shapes at compile time instead.
 *  Boundary tokens (dirGlob, deepInside) stay cost-priced only: they
 *  demand segment structure and die off crafted paths (an alternating
 *  41-token dirGlob chain measured ~1.2 s). Realistic bodies carry a
 *  handful of wildcards (hotdog's own maxes at 4); the floor is the fuzz
 *  suite's ReDoS-regression shape `*a`x12+`b` -- 12 compiles it whole and
 *  still drops the 31-chain. An over-arity rule is dropped whole and
 *  consumes its slot, same posture as over-cost. */
export const MAX_GITIGNORE_RULE_ARITY = 12;

/**
 * Pattern tokens. Matching is done by walking tokens against the path string
 * with a failure memo, never by building a RegExp: a regex with several
 * wildcards in one segment (`*a*a*a*a*a*b`, legal gitignore syntax) blows up
 * catastrophically on non-matching inputs, and .gitignore content is
 * attacker-reachable.
 */
type Token =
  | { kind: "lit"; ch: string }
  | { kind: "star" } // `*`: any run of non-`/` chars
  | { kind: "any" } // `?`: one non-`/` char
  | { kind: "class"; negated: boolean; members: string[]; ranges: [string, string][] }
  | { kind: "crossStar" } // `**` NOT adjacent to a `/` boundary: house dialect, matches any run INCLUDING `/`
  | { kind: "dirGlob" } // boundary `**/`: zero or more whole segments
  | { kind: "deepInside" }; // trailing `/.../**`: `/` plus at least one more char ("everything inside")

interface Rule {
  tokens: Token[];
  anchored: boolean;
  negated: boolean;
  /** True for bodies that tokenize empty (e.g. the pattern `//`): match nothing. */
  neverMatch: boolean;
}

/** Parse a gitignore pattern body into tokens. Mirrors the classic scanner:
 * `[` opens a class only if a closing `]` exists (`!` and a leading `]` are
 * handled per git), `**` only gets whole-segment semantics adjacent to `/`. */
function tokenize(pattern: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const boundary =
          (i === 0 || pattern[i - 1] === "/") &&
          (i + 2 === pattern.length || pattern[i + 2] === "/");
        if (!boundary) {
          tokens.push({ kind: "crossStar" });
          i += 2;
          continue;
        }
        if (i + 2 === pattern.length) {
          // Trailing `**`. With a preceding literal `/` it becomes
          // "everything inside" (git's `a/**` does not match `a` itself).
          // Otherwise (bare `**`, or the slash was eaten by a `**/`) it is a
          // greedy wildcard matching the whole remainder.
          const prev = tokens[tokens.length - 1];
          if (prev && prev.kind === "lit" && prev.ch === "/") {
            tokens[tokens.length - 1] = { kind: "deepInside" };
          } else {
            tokens.push({ kind: "crossStar" });
          }
          i += 2;
          continue;
        }
        // `**/`: zero or more whole directories; consume the trailing
        // slash. A run of them means zero-or-more dirs twice == once (the
        // DP row transform is idempotent), so collapse to one token:
        // semantics-preserving, and it neutralizes `**/`-chain cost bombs.
        if (tokens[tokens.length - 1]?.kind !== "dirGlob") tokens.push({ kind: "dirGlob" });
        i += 3;
        continue;
      }
      tokens.push({ kind: "star" });
      i++;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "any" });
      i++;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let negated = false;
      if (j < pattern.length && pattern[j] === "!") {
        negated = true;
        j++;
      }
      if (j < pattern.length && pattern[j] === "]") j++; // leading `]` is a literal member
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j < pattern.length) {
        const cls = pattern.slice(i + 1 + (negated ? 1 : 0), j);
        const members: string[] = [];
        const ranges: [string, string][] = [];
        for (let k = 0; k < cls.length; ) {
          // `x-y` is a range only when a char follows the dash; `-` at the
          // class edges is a literal (a reversed range simply matches nothing).
          if (k + 2 < cls.length && cls[k + 1] === "-") {
            ranges.push([cls[k]!, cls[k + 2]!]);
            k += 3;
          } else {
            members.push(cls[k]!);
            k += 1;
          }
        }
        tokens.push({ kind: "class", negated, members, ranges });
        i = j + 1;
        continue;
      }
      tokens.push({ kind: "lit", ch: "[" });
      i++;
      continue;
    }
    tokens.push({ kind: "lit", ch });
    i++;
  }
  return tokens;
}

/** Priced cost of one compiled token: one DP pass over each path char. A
 * class re-scans its whole body for every char, so the body is charged in
 * (a member is one comparison, a range two). */
function tokenCost(tok: Token): number {
  return tok.kind === "class" ? 1 + tok.members.length + 2 * tok.ranges.length : 1;
}

/** True for tokens that re-arm the DP row on EVERY path (star, any, class,
 * crossStar): a rule of them stays fully alive whatever the tree holds, so
 * their COUNT is capped separately from cost (MAX_GITIGNORE_RULE_ARITY). */
function tokenArmsRow(tok: Token): boolean {
  return tok.kind === "star" || tok.kind === "any" || tok.kind === "class" || tok.kind === "crossStar";
}

// Reused DP rows: one matchTokens run is synchronous and writes every cell
// it reads before reading it, so the rows survive across calls. Keeps the
// per-rule x per-entry allocations out of the hot loop (H1 cost posture).
let rowA = new Uint8Array(0);
let rowB = new Uint8Array(0);

/**
 * Match tokens against `path` (already normalized). Anchored patterns match
 * from position 0; unanchored ones may start at any segment boundary. A
 * successful match must end at the path end or at a `/`, so an ignored
 * directory also ignores everything beneath it.
 *
 * Backwards DP over path positions (one boolean row per token, two rows
 * reused): worst case O(tokens x pathLen), so patterns like
 * `*a*a*a*a*a*b` -- catastrophic under regex backtracking -- stay linear-ish.
 */
function matchTokens(tokens: Token[], path: string, anchored: boolean): boolean {
  const n = path.length;
  // `cur[k]`: true when the already-processed token suffix matches from
  // position k such that the overall match ends at the end or at a `/`.
  if (rowA.length < n + 1) {
    rowA = new Uint8Array(n + 1);
    rowB = new Uint8Array(n + 1);
  }
  let cur = rowA;
  let next = rowB;
  cur[n] = 1;
  for (let k = 0; k < n; k++) cur[k] = path.charCodeAt(k) === 47 /* / */ ? 1 : 0;

  for (let ti = tokens.length - 1; ti >= 0; ti--) {
    const tok = tokens[ti]!;
    switch (tok.kind) {
      case "lit": {
        const cc = tok.ch.charCodeAt(0);
        for (let k = 0; k < n; k++) next[k] = path.charCodeAt(k) === cc ? (cur[k + 1] ?? 0) : 0;
        next[n] = 0;
        break;
      }
      case "any":
        for (let k = 0; k < n; k++) next[k] = path.charCodeAt(k) !== 47 ? (cur[k + 1] ?? 0) : 0;
        next[n] = 0;
        break;
      case "class": {
        // A class never matches `/` (git semantics; the old regex leaked that).
        for (let k = 0; k < n; k++) {
          const c = path[k]!;
          if (c === "/") {
            next[k] = 0;
            continue;
          }
          let hit = tok.members.includes(c);
          if (!hit) {
            for (const [lo, hi] of tok.ranges) {
              if (c >= lo && c <= hi) {
                hit = true;
                break;
              }
            }
          }
          next[k] = hit !== tok.negated ? (cur[k + 1] ?? 0) : 0;
        }
        next[n] = 0;
        break;
      }
      case "star": {
        // S[k] = cur[k] (empty run) or extend one non-`/` char and stay.
        next[n] = cur[n] ?? 0;
        for (let k = n - 1; k >= 0; k--) {
          next[k] = cur[k] || (path.charCodeAt(k) !== 47 && next[k + 1]) ? 1 : 0;
        }
        break;
      }
      case "crossStar": {
        // S[k] = any cur[j] for j >= k (any run, `/` included).
        let seen = 0;
        for (let k = n; k >= 0; k--) {
          if (cur[k]) seen = 1;
          next[k] = seen;
        }
        break;
      }
      case "dirGlob": {
        // Zero directories (cur[k]), or the end of any non-empty chunk that
        // reaches a `/` (the old `(?:.+/)?`): slash q >= k+1 with cur[q+1].
        next[n] = cur[n] ?? 0;
        let run = 0;
        for (let k = n - 1; k >= 0; k--) {
          next[k] = cur[k] || run ? 1 : 0;
          if (path.charCodeAt(k) === 47 && cur[k + 1]) run = 1;
        }
        break;
      }
      case "deepInside": {
        // `/` plus at least one more char; consumes everything (it is always
        // the final token).
        for (let k = 0; k <= n; k++) {
          next[k] = path.charCodeAt(k) === 47 && k + 2 <= n ? 1 : 0;
        }
        break;
      }
    }
    // Dead-suffix bail: an all-zero row cannot resurrect (every case derives
    // its row from cur alone, and deepInside -- the only cur-free case --
    // is always the first pass), so the rule matches nothing.
    let alive = 0;
    for (let k = 0; k <= n; k++) {
      if (next[k]) {
        alive = 1;
        break;
      }
    }
    if (!alive) return false;
    const tmp = cur;
    cur = next;
    next = tmp;
  }

  if (anchored) return cur[0] === 1;
  if (cur[0] === 1) return true;
  for (let s = 1; s < n; s++) {
    if (path.charCodeAt(s - 1) === 47 && cur[s] === 1) return true;
  }
  return false;
}

/** Parse one `.gitignore`-style pattern line body (after `!`-strip). */
function patternToRule(pattern: string, isNegated: boolean): Rule {
  // Trailing slash means "directory only". This matcher never consults the
  // fs, and every rule already matches the path AND everything beneath it, so
  // the flag changes nothing for normalized paths -- kept for documentation.
  const dirOnly = pattern.endsWith("/");
  if (dirOnly) pattern = pattern.slice(0, -1);

  // A `/` anywhere in the body anchors the pattern to the root -- including a
  // LEADING slash, which git strips from the matched text but keeps as an
  // anchor. Compute `anchored` before stripping. Only ONE leading slash is
  // stripped: git keeps `//build` matching nothing, so the extra slashes stay
  // literal.
  const anchored = pattern.includes("/");
  if (pattern.startsWith("/")) pattern = pattern.slice(1);

  if (pattern === "") {
    return { tokens: [], anchored, negated: isNegated, neverMatch: true };
  }
  return { tokens: tokenize(pattern), anchored, negated: isNegated, neverMatch: false };
}

/**
 * Compile `.gitignore` content into a verdict classifier for POSIX-style
 * relative paths: "ignore" when the last matching rule is plain, "reinclude"
 * when it is `!`-negated, and null when no rule matched the path (the caller
 * decides what no-verdict means). Rules are processed top-to-bottom; the last
 * matching rule wins.
 *
 * Note on directory-only rules (`build/`): this classifier has no filesystem
 * knowledge, so it ignores the matched path and everything below it, whether
 * or not the matched path is actually a directory (git would consult the
 * index/fs).
 *
 * The compiled rule count is capped at MAX_GITIGNORE_RULES: the first N
 * rules of the merged content (implicit patterns included) compile and
 * everything past N is dropped -- so on an oversized file the last-match-
 * wins `!` negations past the cap no longer apply, and neither do plain
 * ignores past it. Among those first N, a rule whose priced cost exceeds
 * MAX_GITIGNORE_RULE_TOKENS or whose alive-wildcard arity exceeds
 * MAX_GITIGNORE_RULE_ARITY is dropped too (it still consumes its slot):
 * an over-budget rule never ignores, and an over-budget negation no
 * longer reinstates -- the same posture as rules past the cap.
 *
 * @param options.implicitPatterns - Patterns applied first (default: [".git"]).
 *   Set to `[]` to disable. User rules can override them via negation.
 */
export function classifyGitignore(
  content: string,
  options?: { implicitPatterns?: string[] },
): (path: string) => "ignore" | "reinclude" | null {
  return compileIgnoreLayer(content, options).classify;
}

/**
 * classifyGitignore plus the priced cost of what it compiled: the sum of
 * tokenCost over the rules that survived the budgets (dropped rules cost
 * nothing). file-search's nested walk shares ONE budget across the layers
 * a single searchWorkspace compiles (MAX_IGNORE_WALK_COST there); nothing
 * else needs the number, so it rides out through this second door instead
 * of reshaping classifyGitignore's return.
 */
export function compileIgnoreLayer(
  content: string,
  options?: { implicitPatterns?: string[] },
): { classify: (path: string) => "ignore" | "reinclude" | null; cost: number } {
  const implicitPatterns = options?.implicitPatterns ?? DEFAULT_IMPLICIT_PATTERNS;

  // Prepend so user rules can override the defaults with negation.
  const fullContent =
    implicitPatterns.length > 0
      ? implicitPatterns.join("\n") + "\n" + content
      : content;

  const rules: Rule[] = [];
  let slots = 0;
  let cost = 0;

  for (const rawLine of fullContent.split("\n")) {
    if (slots >= MAX_GITIGNORE_RULES) break;
    // Trailing whitespace is stripped; leading whitespace is kept -- git
    // treats it literally.
    const line = rawLine.replace(/\s+$/, "");

    if (line === "" || line.startsWith("#")) continue;

    const negated = line.startsWith("!");
    const pattern = negated ? line.slice(1) : line;

    if (pattern === "") continue;

    const rule = patternToRule(pattern, negated);
    slots++; // an over-budget rule still consumes its slot: first N lines win
    let ruleCost = 0;
    let ruleArity = 0;
    for (const tok of rule.tokens) {
      ruleCost += tokenCost(tok);
      if (tokenArmsRow(tok)) ruleArity++;
    }
    if (ruleCost > MAX_GITIGNORE_RULE_TOKENS || ruleArity > MAX_GITIGNORE_RULE_ARITY) continue;
    rules.push(rule);
    cost += ruleCost;
  }

  const classify = (testPath: string) => {
    const normalized = posix.normalize(testPath).replace(/\/+$/, "");

    let verdict: "ignore" | "reinclude" | null = null;

    for (const rule of rules) {
      if (rule.neverMatch) continue;
      if (matchTokens(rule.tokens, normalized, rule.anchored)) {
        verdict = rule.negated ? "reinclude" : "ignore";
      }
    }

    return verdict;
  };
  return { classify, cost };
}

/**
 * Compile `.gitignore` content into an include predicate for
 * POSIX-style relative paths (true = keep, false = ignored), usable as a
 * drop-in for `paths.filter(shouldInclude)`: keep unless the final verdict
 * is ignore (null and reinclude both keep).
 */
export function compileGitignore(
  content: string,
  options?: { implicitPatterns?: string[] },
): (path: string) => boolean {
  const classify = classifyGitignore(content, options);
  return (testPath: string) => classify(testPath) !== "ignore";
}
