// Best-effort bash command-line triage for the tool-call approvals layer.
//
// WHAT THIS IS: a convenience filter so `git status` and other commands can be allowed without prompting.
// It segments on `;` `&&` `||` `|` `&` and newlines (every segment must pass), tracks `cd` so later segments
// resolve against the right directory, and gives up (BAIL, which means ask or deny depending on config)
// the moment the command contains anything that could hide an effect: expansions, substitutions, groups, globs, heredocs,
// or the interpreters / utilities whose arguments are programs rather than data.
//
// WHAT THIS IS NOT: a security boundary. It is not a shell parser; it does not model aliases, functions,
// PATH tricks or quoting games -- when it is unsure it asks. Nothing below it enforces any boundaries. See docs/config-reference.md "userGate".

import { resolve as resolveAbs } from "node:path";
import type { Workspace } from "@utils/workspace.ts";
import type { ApprovalTarget } from "./rules.ts";
// `find` can execute, delete, and write files on its own, so both parsers bail
// on its write/exec flag words. One set, owned by safe.ts: the argv door's SAFE
// vouch rides the parse bail alone, so a second copy here could only drift into
// an auto-allow. No import cycle -- safe.ts imports nothing.
import { EXEC_WORDS } from "./safe.ts";

/**
 * A failed parse carries what it learned: the analyzed segments plus the
 * bailing argv0, so deny rules reach bailed calls (`bash.cmd=sudo` vetoes
 * `sudo ...` though analysis stopped). Lines the TOKENIZER refuses (globs,
 * expansions, unbalanced quotes) salvage their segment-start argv0 names from
 * the raw bytes (see `salvageTargets`), so `bash.cmd=rm` vetoes `rm *`.
 * Verdict shape is unchanged: a bail is still ask/deny by posture; only a
 * deny match preempts it.
 */
export type BashParse =
  | { ok: true; targets: ApprovalTarget[] }
  | { ok: false; reason: string; targets?: ApprovalTarget[] };

/**
 * Commands that run programs, or that hide the real argv[0] behind themselves: always bail.
 * The wrappers (`time`, `nohup`, `sudo`, ...) belong here because every check below inspects
 * only argv[0]'s family: `nohup perl -e '...'` must not parse as a clean `nohup` when `perl`
 * is denied, and a `node` allow for `node build.js` must not admit a wrapped payload.
 */
const ALWAYS_BAIL = new Set([
  "eval", "env", "xargs",
  "time", "nohup", "command", "exec", "sudo", "doas", "nice",
  "setsid", "timeout", "stdbuf", "watch", "parallel",
]);

/** Commands that bail when handed an inline-program flag. */
const INLINE_CODE_FLAGS: Record<string, string[]> = {
  sh: ["-c"],
  bash: ["-c"],
  zsh: ["-c"],
  dash: ["-c"],
  python: ["-c"],
  python2: ["-c"],
  python3: ["-c"],
  // `-p`/`--print` eval their argument like `-e` does; startsWith("-p") also
  // catches the bundled `node -pe '...'` form.
  node: ["-e", "--eval", "-p", "--print"],
  perl: ["-e", "-E"],
  ruby: ["-e", "--eval"],
};

/** `awk` takes its program as an argument, always. */
const ALWAYS_INLINE_INTERPRETERS = new Set(["awk", "gawk", "mawk"]);

/** Own-key read: a program named like an Object.prototype member ("constructor")
 *  must not inherit a flag list. */
function inlineCodeFlags(cmd: string): string[] | undefined {
  return Object.hasOwn(INLINE_CODE_FLAGS, cmd) ? INLINE_CODE_FLAGS[cmd] : undefined;
}

/**
 * `NAME=value` sitting in command position sets the environment of the program
 * named by the FIRST WORD AFTER IT. Without skipping these, the assignment IS
 * argv0 and every basename rule misses the program behind it: a shipped
 * `bash.cmd=rm` would watch `FOO=x rm -rf /` walk past.
 */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Assignment values that ARE code or a trusted search path: `LD_PRELOAD=... git`
 * hides a payload behind a clean argv0. Such a shadow is `execFlag`-marked, so a
 * tool/cmd-only allow steps back to ask; a nameable rule lifts it
 * (`bash.env=LD_PRELOAD=*`).
 *
 * THE SHIPPED BASE, not a hard rule: userGate.execEnvVars replaces it (its schema
 * default IS this list -- equality pinned). Removal is the point: a legitimate
 * wrapper earns one informed prompt, not permanent suspicion.
 *
 * Exported for the mirrors in tests/utils/approvals/rules.test.ts: disjoint from
 * exec's `execModelEnv.allow`, and equal to the `execEnvVars` schema default.
 */
export const EXEC_ENV_VARS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PATH",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PERL5OPT",
  "RUBYOPT",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_GLOBAL",
  "GIT_EXEC_PATH",
]);

/**
 * Flag words whose value selects a program or write target: git's `-c`,
 * `--rcfile`, find's `-exec`, tar's `--output`, tar's bundled mode letters
 * (`-xzvf`). The value cannot be verified here, so the word is shadowed into
 * the targets (`execFlag`-marked) and decide demotes a tool/cmd-only allow --
 * in the glued `--rcfile=x` form too, where the exec-shaped NAME still picks
 * what runs. A glued DATA flag (`ls --color=auto`) is not a shadow: its value
 * is data (split out as a path target when path-shaped), and a demotion that
 * fired on any `=` would hold `git log --format=%h` at the prompt forever.
 */
const EXEC_FLAG_WORDS = new Set(["-c", "--rcfile", "-exec", "-execdir", "--output"]);

function isExecFlagWord(cmd: string, text: string): boolean {
  if (EXEC_FLAG_WORDS.has(text)) return true;
  return cmd === "tar" && /^-[a-zA-Z]*x/.test(text);
}

/** sh-family accepts bundled one-letter flags: `-lc`, `-lxc` all turn on `-c`. */
const SH_FAMILY = new Set(["sh", "bash", "zsh", "dash"]);
/** Any bundled sh flag word containing `c` runs the argument as a program. */
const SH_C_BUNDLE = /^-[a-zA-Z]*c/;
/** perl bundles its code flags too: `-le`, `-lE`, `-MPOSIX -e`-style words ending in a bare `e`/`E`. */
const PERL_E_BUNDLE = /^-[a-zA-Z]*[eE]/;
/** ruby bundles `e` (`-ne`, `-pe`) but only lowercase: `-E` sets the encoding, not the program. */
const RUBY_E_BUNDLE = /^-[a-zA-Z]*e/;

/**
 * Does this argument word turn the interpreter into a code runner? Catches the
 * exact flag, bundled sh forms (`bash -lc '...'`), bundled perl/ruby forms
 * (`perl -le '...'`, `ruby -ne '...'`), and flags glued to their operand
 * (`python -c'print(1)'`, `node -e'...'` -- the tokenizer quotes the glued
 * tail, exact matching alone misses both). Unknown bundlings of these
 * commands bail too: an honest allow-rule workflow never needs them, and when
 * unsure this layer asks.
 */
function runsInlineCode(cmd: string, inlineFlags: string[], text: string): boolean {
  if (!text.startsWith("-")) return false;
  if (SH_FAMILY.has(cmd) && SH_C_BUNDLE.test(text)) return true;
  if (cmd === "perl" && PERL_E_BUNDLE.test(text)) return true;
  if (cmd === "ruby" && RUBY_E_BUNDLE.test(text)) return true;
  return inlineFlags.some((flag) => text.startsWith(flag));
}

/** Redirection targets that discard or replay output instead of data at risk. */
const INERT_TARGETS = ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd"];

interface Word {
  text: string;
  /** Some part came from a quote, so the shell sees it literally. */
  quoted: boolean;
  /** A quote contributed to the text BEFORE the first `=`. Bash assigns
   *  `NAME=value` only when the name is unquoted, which separates the
   *  assignment `LD_PRELOAD='/tmp/e.so'` from a command literally named
   *  `'LD_PRELOAD'=/tmp/e.so` -- both read as one quoted word otherwise. */
  quotedHead?: boolean;
}

type Token = { type: "word"; word: Word } | { type: "op"; op: string };

const SEPARATORS = new Set([";", "&&", "||", "|", "&"]);
const REDIRECTS = new Set([">", ">>", "<", "<<", "<<<", "<>", ">&", "<&"]);

/**
 * Shell-ish tokenizer: quotes, backslash escapes, comments, operators. The
 * bail rules are checked here, at character level, because this is the only
 * place quoting is known (a `*` inside quotes is a filename, outside it is a
 * glob).
 */
function tokenize(src: string): Token[] | { ok: false; reason: string } {
  const tokens: Token[] = [];
  let word: Word | null = null;

  const pushWord = () => {
    if (word) {
      tokens.push({ type: "word", word });
      word = null;
    }
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
      i++;
      continue;
    }
    if (ch === "\n") {
      pushWord();
      tokens.push({ type: "op", op: ";" });
      i++;
      continue;
    }
    // Comments start a comment only at a word boundary, as in bash.
    if (ch === "#" && !word) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }

    const w: Word = word ?? { text: "", quoted: false };

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) return { ok: false, reason: "trailing backslash" };
      // Line continuation joins the lines; any other escape is a literal char.
      if (next !== "\n") w.text += next;
      word = w;
      i += 2;
      continue;
    }

    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) return { ok: false, reason: "unbalanced single quote" };
      if (!w.text.includes("=")) w.quotedHead = true;
      w.text += src.slice(i + 1, end);
      w.quoted = true;
      word = w;
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      let body = "";
      let closed = false;
      while (j < src.length) {
        if (src[j] === "\\") {
          body += src[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (src[j] === '"') {
          closed = true;
          break;
        }
        // Expansions stay live inside double quotes.
        if (src[j] === "$" || src[j] === "`") {
          return { ok: false, reason: `shell expansion inside double quotes ("${src[j]}")` };
        }
        body += src[j];
        j++;
      }
      if (!closed) return { ok: false, reason: "unbalanced double quote" };
      if (!w.text.includes("=")) w.quotedHead = true;
      w.text += body;
      w.quoted = true;
      word = w;
      i = j + 1;
      continue;
    }

    if (ch === "`") return { ok: false, reason: "command substitution (backticks)" };
    if (ch === "$") return { ok: false, reason: "shell expansion ($...)" };
    if (ch === "(" || ch === ")") return { ok: false, reason: "subshell or parenthesised group" };
    if (ch === "{" || ch === "}") return { ok: false, reason: "brace group or brace expansion" };
    if (ch === "~") return { ok: false, reason: "home-directory (~) expansion" };
    if (ch === "*" || ch === "?" || ch === "[" || ch === "]") {
      return { ok: false, reason: "unquoted glob pattern" };
    }

    // Operators, longest match first (so `<<<` beats `<<` beats `<`).
    let matchedOp: string | null = null;
    for (const len of [3, 2, 1]) {
      const slice = src.slice(i, i + len);
      if (REDIRECTS.has(slice) || SEPARATORS.has(slice)) {
        matchedOp = slice;
        break;
      }
    }
    if (matchedOp) {
      pushWord();
      tokens.push({ type: "op", op: matchedOp });
      i += matchedOp.length;
      continue;
    }

    w.text += ch;
    word = w;
    i++;
  }
  pushWord();
  return tokens;
}

/** True when a word looks like a filesystem path rather than a plain word. */
function looksLikePath(text: string): boolean {
  return text.startsWith("/") || text.startsWith("./") || text.startsWith("../") || text.includes("/");
}

function basename(text: string): string {
  const parts = text.split("/");
  return parts[parts.length - 1] || text;
}

function isDigits(text: string): boolean {
  return /^\d+$/.test(text);
}

/** Shell control words that never run anything themselves: at a salvage
 *  segment start the command is the word AFTER them (`do rm $f`). */
const SALVAGE_KEYWORDS = new Set([
  "for", "while", "until", "if", "then", "elif", "else", "fi", "do", "done",
  "case", "esac", "select", "function", "time", "in",
]);

/** Plausible command-name start: junk salvage candidates (`$`, `!`, `>`, `,`)
 *  match no real rule anyway, but keeping them out of the targets keeps the
 *  deny join clean -- and a junk word leaves the boundary set, so a stray
 *  flag-shaped lead-in (`- rm *`) still names the program behind it. */
function salvageableName(word: string): boolean {
  return /^[A-Za-z0-9._/]/.test(word);
}

/**
 * Deny-floor salvage for lines the TOKENIZER refuses (globs, expansions,
 * brace groups, unbalanced quotes): collect each segment's argv0 basename
 * straight from the raw bytes so `bash.cmd=rm` still vetoes `rm *`. Quote-
 * aware (`; rm` inside quotes is text, not a segment), escaped chars are
 * literal, command-position `NAME=` prefixes and shell control words step
 * aside for the word behind them, `$(`/backtick/brace-group contents start
 * new segments (they really run), and a `<<TAG` heredoc body is skipped as
 * the data it is (an `rm` line inside a heredoc must not veto the `cat`).
 * EVERY result is denyOnly: a salvaged name can never demand an allow,
 * satisfy an allow, or lift a withhold -- it exists so the deny list speaks
 * where analysis stopped. It is a basename floor, not analysis: words behind
 * wrappers (`xargs rm`), flags, or redirections stay invisible (SECURITY.md).
 */
function salvageTargets(src: string): ApprovalTarget[] {
  const out: ApprovalTarget[] = [];
  const seen = new Set<string>();
  let boundary = true; // the next committed word starts a segment
  let braceExpansion = false; // a word was glued before `{`: commas are text
  let word = "";
  let has = false;
  // A `<<TAG` found on the current line: its body starts at the newline that
  // ENDS this line, so the rest of the opener (`&& rm *`, `> out`) still scans
  // as normal text first.
  let pendingHeredoc: { delim: string; strip: boolean } | null = null;

  const commit = () => {
    if (has && boundary) {
      if (!ENV_ASSIGNMENT.test(word) && !SALVAGE_KEYWORDS.has(word) && salvageableName(word)) {
        // Cut at the first glob char OR glued-expansion char (`$`, `{`):
        // `curl[abc]`/`rm*` run curl-/rm-family names (or the literal word
        // when nothing matches), and an expansion glued to argv0 can expand
        // to NOTHING (`rm$(true)`, `sudo${x}`, `curl{,-s}`), which bash then
        // runs as exactly the prefix name -- the floor errs toward the veto.
        // An empty remainder keeps `boundary` set: the command is still the
        // next word.
        const cmd = basename(word).split(/[*?[\]{$]/)[0]!.replace(/~+$/, "");
        if (cmd && !seen.has(cmd)) {
          seen.add(cmd);
          out.push({ param: "cmd", value: cmd, denyOnly: true });
        }
        boundary = false;
      }
      // assignments / control words / junk leave `boundary` set: the command
      // is still the NEXT word, as in bash.
    }
    word = "";
    has = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "\n") {
        i++; // line continuation: no boundary
        continue;
      }
      word += next ?? ch;
      if (next !== undefined && next !== "\n") i++;
      has = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      // Literal run; an unterminated quote consumes to the end (the parse
      // bailed on this line anyway; what was read before it still counts).
      let j = i + 1;
      while (j < src.length) {
        const c = src[j]!;
        if (ch === '"' && c === "\\") {
          word += src[j + 1] ?? "\\";
          j += 2;
          continue;
        }
        if (c === ch) break;
        word += c;
        j++;
      }
      has = true;
      i = j;
      continue;
    }

    if (ch === "#" && !has) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }

    if (ch === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
      // Heredoc: parse the delimiter now; the body is skipped at the newline
      // that ends THIS line, so the opener's tail (`&& rm *`, `> out`) stays
      // visible to the scan.
      commit();
      i += 2;
      const strip = src[i] === "-" || src[i] === "~";
      if (strip) i++;
      let delim = "";
      while (i < src.length && !/[\s|&;()<>\n]/.test(src[i]!)) {
        delim += src[i]!;
        i++;
      }
      if (!delim) continue; // malformed: fall through to the plain scan
      // A quoted delimiter is the literal word (`<<'EOF'`, <<E"O"F included).
      const q = delim[0];
      if ((q === "'" || q === '"') && delim.endsWith(q) && delim.length > 1) {
        delim = delim.slice(1, -1);
      }
      pendingHeredoc = { delim, strip };
      i--; // the outer i++ resumes ON the delimiter's stop char
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "(" || ch === ")" || ch === "`") {
      // `(` and the backtick open code that really runs: their contents start
      // new segments ($(...) bodies, backtick substitutions).
      commit();
      boundary = true;
      if (ch === "\n" && pendingHeredoc) {
        // Body walk: i stays ON the newline preceding each line inspected;
        // the body is opaque data until the terminator stands alone on a line.
        const { delim, strip } = pendingHeredoc;
        pendingHeredoc = null;
        let closed = false;
        while (i < src.length) {
          const nl = src.indexOf("\n", i + 1);
          const line = src.slice(i + 1, nl === -1 ? src.length : nl);
          const probe = strip ? line.replace(/^\t+/, "") : line;
          if (probe.trim() === delim) {
            closed = true;
            i = nl === -1 ? src.length : nl; // the outer i++ resumes past it
            break;
          }
          if (nl === -1) {
            i = src.length;
            break;
          }
          i = nl;
        }
        if (!closed) break; // unterminated heredoc swallows the rest, as in bash
        boundary = true;
      }
      continue;
    }

    if (ch === "<" || ch === ">") {
      // The word after a redirection is a file, not a program.
      commit();
      boundary = false;
      continue;
    }

    if (ch === "{") {
      if (has) {
        braceExpansion = true; // word{a,b}: expansion fragments are not commands
        word += ch;
        continue;
      }
      commit();
      boundary = true;
      continue;
    }
    if (ch === "}") {
      // Closing a group/expansion: the words that follow are arguments to
      // what the braces produced, not commands (`{rm,ls} file` runs file as
      // an argv of both; only a real operator after `}` starts a segment).
      commit();
      braceExpansion = false;
      boundary = false;
      continue;
    }
    if (ch === "," && !braceExpansion) {
      commit();
      boundary = true;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      commit();
      continue;
    }

    word += ch;
    has = true;
  }
  commit();
  return out;
}

/**
 * Extract approval targets from a bash command line, or explain why the command cannot be analyzed.
 *
 * - `cmd`: each segment's command basename -- must be allowed. A path-shaped argv[0] (`/tmp/git`, `./run.sh`)
 *          ALSO emits a `path` target for its resolved location: sharing a basename with an allowed command
 *          must not admit a planted binary.
 * - `path`: path-shaped arguments and redirection targets, resolved against the segment's directory (after `cd`) -- must be allowed.
 *           A bare filename with no `/` is NOT an allow-demanded path (it would demand a rule for every `git checkout main`); it lands in `arg`,
 *           and ALSO as a denyOnly `path` target so path deny rules still reach it.
 * - `arg`: non-path words -- opaque, deny-matchable only. Flag words are inert EXCEPT a glued
 *          `--flag=/p` (value split out and path-treated) and exec-shaped flags (`-c`, `--rcfile`,
 *          `-exec`, tar's `-x*`, glued `--rcfile=x` too), which are shadowed `execFlag` so decide
 *          demotes a tool/cmd-only allow. Glued DATA flags are NOT shadows: their `=` alone is
 *          not a reason to hold the call (see the EXEC_FLAG_WORDS note).
 * - `env`: a `NAME=value` assignment in command position (deny-matchable only, so `CI=true make`
 *          never demands a rule); a value that IS code or a trust path (`LD_PRELOAD`, `PATH`,
 *          `NODE_OPTIONS`, ...) carries `execFlag` for the same demotion. The program behind the
 *          assignment is analyzed as the segment's `cmd`, which is what the deny floor needs.
 *
 * `envShadows` = the compiled userGate.execEnvVars (default: shipped base),
 * so a direct caller never parses with nothing shadowed by accident.
 */
export function parseCommandline(
  command: string,
  workspace: Workspace,
  envShadows: ReadonlySet<string> = EXEC_ENV_VARS,
): BashParse {
  if (typeof command !== "string") return { ok: false, reason: "command is not a string" };
  const tokenized = tokenize(command);
  if (!Array.isArray(tokenized)) {
    // The tokenizer refused the line (glob, expansion, unbalanced quote...).
    // Salvage the segment-start names from the raw bytes so the deny floor
    // still speaks: `bash.cmd=rm` vetoes `rm *`.
    return { ...tokenized, targets: salvageTargets(command) };
  }

  // Split into segments on the control operators.
  const segments: Token[][] = [[]];
  for (const tok of tokenized) {
    if (tok.type === "op" && SEPARATORS.has(tok.op)) {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(tok);
  }

  const targets: ApprovalTarget[] = [];
  let base = workspace.root;
  let analyzed = 0;

  /** Every bail also carries the salvaged segment-start names (deduped): a
   *  mid-line bail leaves the LATER segments unanalyzed, and those may name
   *  exactly what a deny rule vetoes (`cd /tmp && rm $x; rm *`). denyOnly
   *  additions only -- the analyzed cmd targets keep their stronger form. */
  const withSalvage = (partial: ApprovalTarget[]): ApprovalTarget[] => {
    const have = new Set(partial.filter((t) => t.param === "cmd").map((t) => t.value));
    return [...partial, ...salvageTargets(command).filter((t) => !have.has(t.value!))];
  };

  const pushPathTarget = (text: string) => {
    const target = resolvePathTarget(workspace, base, text);
    if (target) targets.push(target);
  };

  for (const segment of segments) {
    if (segment.length === 0) continue;
    const words = segment.filter((t): t is { type: "word"; word: Word } => t.type === "word");
    if (words.length === 0) return { ok: false, reason: "dangling operator", targets: withSalvage([...targets]) };
    analyzed++;

    // Assignments in command position are the environment, not the program:
    // consume them here so everything below (the cmd deny floor, the inline-code
    // flags, the path-argv0 rule) inspects the program they prefix. Each stays
    // reachable as an `env` target, and a code-bearing value is execFlag-marked.
    let wi = 0;
    while (wi < words.length && ENV_ASSIGNMENT.test(words[wi]!.word.text) && !words[wi]!.word.quotedHead) {
      const text = words[wi]!.word.text;
      const eq = text.indexOf("=");
      const value = text.slice(eq + 1);
      targets.push({
        param: "env",
        value: text,
        denyOnly: true,
        ...(envShadows.has(text.slice(0, eq)) ? { execFlag: true } : {}),
      });
      // The value may name paths, several of them: LD_PRELOAD splits on
      // whitespace, PATH on ':'. Every path-shaped piece becomes a denyOnly
      // path target, so `bash.path=**/evil.so` reaches `LD_PRELOAD=/tmp/evil.so x.so`.
      // denyOnly keeps `CI=true make` from ever demanding a rule.
      for (const piece of value.split(/[\s:]+/)) {
        if (piece === "" || !looksLikePath(piece)) continue;
        const resolved = resolvePathTarget(workspace, base, piece);
        if (resolved) targets.push({ ...resolved, denyOnly: true });
      }
      wi++;
    }
    // Assignments only: no program runs, so this segment has no command target.
    if (wi === words.length) continue;

    let argv0 = words[wi]!.word.text;
    let cmd = basename(argv0);
    if (words[wi]!.word.quoted)
      return { ok: false, reason: "the command name itself is quoted", targets: withSalvage([...targets]) };
    // The bail carry (see BashParse): analyzed targets, the bailing argv0
    // (pushed below on success paths, so the later bails in this iteration --
    // cd, here-doc, redirection -- must not double it), plus the salvaged
    // names for everything the walk never reached.
    const bailWithCmd = (reason: string): BashParse => ({
      ok: false,
      reason,
      targets: withSalvage(
        targets.some((t) => t.param === "cmd" && t.value === cmd)
          ? [...targets]
          : [...targets, { param: "cmd", value: cmd }],
      ),
    });
    // See through the passthrough wrappers before deciding. `nohup rm -rf /`
    // and `env rm -rf /` must not parse as a clean `nohup`/`env` when `rm` is
    // one of the dangerous six: skip the wrapper name and any leading
    // VAR=value assignments, then re-evaluate the remainder. A wrapper with no
    // payload (a bare `nohup`) falls through to the bail below, carrying its
    // own name. Nesting works: the re-evaluated argv0 can be another wrapper.
    while (cmd === "nohup" || cmd === "env") {
      wi++;
      while (wi < words.length && ENV_ASSIGNMENT.test(words[wi]!.word.text) && !words[wi]!.word.quotedHead) {
        const text = words[wi]!.word.text;
        const eq = text.indexOf("=");
        targets.push({
          param: "env",
          value: text,
          denyOnly: true,
          ...(envShadows.has(text.slice(0, eq)) ? { execFlag: true } : {}),
        });
        // Same path-piece splitting as the command-position assignment loop
        // above: a wrapper-prefixed LD_PRELOAD=... must reach the deny floor
        // with its paths, not just its name.
        for (const piece of text.slice(eq + 1).split(/[\s:]+/)) {
          if (piece === "" || !looksLikePath(piece)) continue;
          const resolved = resolvePathTarget(workspace, base, piece);
          if (resolved) targets.push({ ...resolved, denyOnly: true });
        }
        wi++;
      }
      if (wi >= words.length) break;
      argv0 = words[wi]!.word.text;
      cmd = basename(argv0);
    }
    if (ALWAYS_BAIL.has(cmd)) return bailWithCmd(`'${cmd}' runs arbitrary programs`);
    if (ALWAYS_INLINE_INTERPRETERS.has(cmd)) return bailWithCmd(`'${cmd}' takes its program as an argument`);
    const inlineFlags = inlineCodeFlags(cmd);
    if (inlineFlags && words.slice(wi + 1).some((w) => runsInlineCode(cmd, inlineFlags, w.word.text))) {
      // A shell passthrough (`sh -c`, `bash -c`, ...): the payload IS a command
      // line, so re-evaluate it with the same parser instead of bailing. A bail
      // inside the payload propagates with the unwrapped command's name, so the
      // carry an ask/deny prompt shows is what will actually run.
      if (SH_FAMILY.has(cmd)) {
        const at = words.slice(wi + 1).findIndex((w) => runsInlineCode(cmd, inlineFlags, w.word.text));
        const payload = words[wi + 1 + at + 1]?.word.text;
        if (payload !== undefined) {
          const inner = parseCommandline(payload, workspace, envShadows);
          if (!inner.ok) return { ok: false, reason: inner.reason, targets: withSalvage(inner.targets ?? []) };
          targets.push(...inner.targets);
          continue;
        }
      }
      return bailWithCmd(`'${cmd}' is running inline code`);
    }
    if (cmd === "find" && words.some((w) => EXEC_WORDS.has(w.word.text))) {
      return bailWithCmd("find is executing or deleting");
    }

    targets.push({ param: "cmd", value: cmd });
    // A path-shaped argv[0] must also be allow-demanded as a path: sharing a
    // basename with an allowed command must not admit a planted `/tmp/git`.
    if (looksLikePath(argv0)) pushPathTarget(argv0);

    let cdHandled = false;
    for (const { text, quoted } of words.slice(wi + 1).map((w) => w.word)) {
      if (text === "") continue;
      if (text.startsWith("-") && !quoted) {
        // Flags are not targets, except: a glued `--flag=/p` hides an operand
        // (split at the first `=`; a path-shaped value gets path treatment,
        // deny reaches it), and an exec-shaped flag -- bare `-c` or glued
        // `--rcfile=x` -- marks an unverifiable value. Both stay deny-matchable
        // as an arg shadow; the exec-flag form also demotes a tool/cmd-only
        // allow in decide. A glued DATA flag (`--color=auto`) is inert: its
        // `=` is not a threat, and demoting one would hold every `--format=%h`
        // at the prompt.
        const eq = text.indexOf("=");
        if (eq > 0) {
          const gluedExec = isExecFlagWord(cmd, text.slice(0, eq));
          targets.push({
            param: "arg",
            value: text,
            denyOnly: true,
            ...(gluedExec ? { execFlag: true } : {}),
          });
          const value = text.slice(eq + 1);
          if (value !== "" && looksLikePath(value)) pushPathTarget(value);
        } else if (isExecFlagWord(cmd, text)) {
          targets.push({ param: "arg", value: text, denyOnly: true, execFlag: true });
        }
        continue;
      }

      if (cmd === "cd" && !cdHandled) {
        cdHandled = true;
        const next = resolveAbs(base, text);
        if (!workspace.contains(next)) {
          return bailWithCmd(`cd leaves the workspace roots (${next})`);
        }
        base = next;
        continue;
      }

      if (looksLikePath(text)) {
        pushPathTarget(text);
      } else {
        targets.push({ param: "arg", value: text, denyOnly: true });
        // `rm secrets.env` names a file just as much as `rm ./secrets.env`
        // does, and deny is the one verdict that must never miss: also emit
        // the bare word as a denyOnly path target resolved against the
        // cd-tracked base, so `bash.path=**/secrets.env`-style denies reach it.
        // denyOnly keeps allow behavior unchanged (no rule demanded for
        // `git checkout main`).
        const bareFile = resolvePathTarget(workspace, base, text);
        if (bareFile) targets.push({ ...bareFile, denyOnly: true });
      }
    }

    if (cmd === "cd" && !cdHandled) {
      return bailWithCmd("cd without a directory target (it would leave the workspace)");
    }

    // Redirections are writes (or reads) with a nameable target.
    for (let ti = 0; ti < segment.length; ti++) {
      const tok = segment[ti]!;
      if (tok.type !== "op" || !REDIRECTS.has(tok.op)) continue;
      if (tok.op === "<<" || tok.op === "<<<") return bailWithCmd("here-document / here-string");

      const next = segment.slice(ti + 1).find((t) => t.type === "word") as
        | { type: "word"; word: Word }
        | undefined;
      if (!next || next.word.text === "") {
        return bailWithCmd(`redirection '${tok.op}' without a plain file target`);
      }
      // `>&1` / `<&0` duplicate descriptors: no file involved.
      if ((tok.op === ">&" || tok.op === "<&") && isDigits(next.word.text)) continue;
      pushPathTarget(next.word.text);
    }
  }

  if (analyzed === 0) return { ok: false, reason: "nothing to analyze" };
  // One value reached twice (a bare-word argument and its own redirection) is
  // one ask -- and the STRONGER form wins: an allow-demanded target replaces
  // the denyOnly shadow the bare-word pass emitted for the same path, so
  // `echo hi > out.txt` still demands a path allow.
  const byKey = new Map<string, ApprovalTarget>();
  for (const t of targets) {
    const key = `${t.param}\u0000${t.value}`;
    const prev = byKey.get(key);
    if (!prev || (prev.denyOnly && !t.denyOnly)) byKey.set(key, t);
  }
  return { ok: true, targets: [...byKey.values()] };
}

/** Resolve a path argument to a target, or null for sinks (/dev/null & co). */
function resolvePathTarget(workspace: Workspace, base: string, text: string): ApprovalTarget | null {
  const value = resolveAbs(base, text);
  if (INERT_TARGETS.some((p) => value === p || value.startsWith(`${p}/`))) return null;
  const relative = workspace.relative(value);
  return { param: "path", value, ...(relative !== null ? { relative } : {}), pathy: true };
}

/**
 * Approval targets for an ARGV-shaped shell call (`{ command, args?, env? }`,
 * spawned directly -- the codemode `exec` door and overlay MCP runners).
 *
 * NO tokenizer, NO concatenation: argv is already separated, and rejoining to
 * re-parse is the bug factory (`echo ";"` reads as a compound). Target vocab and
 * the required/denyOnly split mirror the bash clean-parse so bash-anchored rules
 * decide both doors: `cmd` (program basename, required; path-shaped program also
 * emits its `path`), `path` (path-shaped argv + glued flag values, resolved to
 * the root; bare words shadow as denyOnly `path`), `arg` (bare/flag words,
 * denyOnly; exec-shaped ones carry `execFlag`), `env` (NAME=value deny targets;
 * a name in `envShadows` carries `execFlag` like a bash assignment).
 *
 * THE BAIL DOCTRINE RIDES element-wise (ALWAYS_BAIL, program-as-arg interpreters,
 * inline-code flags, find's executing flags): a cmd-level allow is consent to run
 * the program, never to run code the bash door refuses to read.
 *
 * Garbage (`args` not a string array, `env` not an object) bails like an
 * unparseable line, carrying the analyzed `cmd` so the deny floor still speaks.
 *
 * `envShadows` is the compiled userGate.execEnvVars (EMPTY for an `envSpawnGated`
 * door, which refuses the name at spawn); default = shipped base, same contract
 * as parseCommandline.
 */
export function parseArgvCall(
  program: string,
  rawArgs: unknown,
  rawEnv: unknown,
  workspace: Workspace,
  envShadows: ReadonlySet<string> = EXEC_ENV_VARS,
): BashParse {
  const targets: ApprovalTarget[] = [];
  const cmd = basename(program);
  targets.push({ param: "cmd", value: cmd });
  if (looksLikePath(program)) {
    const planted = resolvePathTarget(workspace, workspace.root, program);
    if (planted) targets.push(planted);
  }
  const bail = (reason: string): BashParse => ({ ok: false, reason, targets: [...targets] });

  const argv: readonly unknown[] = rawArgs === undefined ? [] : (rawArgs as unknown[]);
  if (!Array.isArray(argv) || argv.some((raw) => typeof raw !== "string")) {
    return bail("args is not an array of strings");
  }
  const words = argv as readonly string[];

  // Bail doctrine element-wise (see doc). The analyzed `cmd` rides the bail
  // targets (pushed above), so the deny floor keeps its veto.
  if (ALWAYS_BAIL.has(cmd)) return bail(`'${cmd}' runs arbitrary programs`);
  if (ALWAYS_INLINE_INTERPRETERS.has(cmd)) return bail(`'${cmd}' takes its program as an argument`);
  const inlineFlags = inlineCodeFlags(cmd);
  if (inlineFlags && words.some((text) => runsInlineCode(cmd, inlineFlags, text))) {
    return bail(`'${cmd}' is running inline code`);
  }
  if (cmd === "find" && words.some((text) => EXEC_WORDS.has(text))) {
    return bail("find is executing or deleting");
  }

  for (const text of words) {
    if (text === "") continue;
    if (text.startsWith("-")) {
      const eq = text.indexOf("=");
      if (eq > 0) {
        const gluedExec = isExecFlagWord(cmd, text.slice(0, eq));
        targets.push({
          param: "arg",
          value: text,
          denyOnly: true,
          ...(gluedExec ? { execFlag: true } : {}),
        });
        const value = text.slice(eq + 1);
        if (value !== "" && looksLikePath(value)) {
          const p = resolvePathTarget(workspace, workspace.root, value);
          if (p) targets.push(p);
        }
      } else if (isExecFlagWord(cmd, text)) {
        targets.push({ param: "arg", value: text, denyOnly: true, execFlag: true });
      }
      // Plain flags are inert, exactly as in the bash parse: the flag NAME is
      // not data at risk, and glued/exec forms were covered above.
      continue;
    }
    if (looksLikePath(text)) {
      const p = resolvePathTarget(workspace, workspace.root, text);
      if (p) targets.push(p);
    } else {
      targets.push({ param: "arg", value: text, denyOnly: true });
      const shadow = resolvePathTarget(workspace, workspace.root, text);
      if (shadow) targets.push({ ...shadow, denyOnly: true });
    }
  }

  if (rawEnv !== undefined) {
    if (typeof rawEnv !== "object" || rawEnv === null || Array.isArray(rawEnv)) {
      return bail("env is not an object");
    }
    for (const [name, value] of Object.entries(rawEnv as Record<string, unknown>)) {
      // A non-string value never spawns (own validation refuses it); the
      // string form is bash triage's vocabulary.
      if (typeof value !== "string") continue;
      targets.push({
        param: "env",
        value: `${name}=${value}`,
        denyOnly: true,
        ...(envShadows.has(name) ? { execFlag: true } : {}),
      });
    }
  }

  // Same fold as bash clean-parse: one value one target, allow-demanded form
  // wins over the denyOnly shadow.
  const byKey = new Map<string, ApprovalTarget>();
  for (const t of targets) {
    const key = `${t.param}\u0000${t.value}`;
    const prev = byKey.get(key);
    if (!prev || (prev.denyOnly && !t.denyOnly)) byKey.set(key, t);
  }
  return { ok: true, targets: [...byKey.values()] };
}
