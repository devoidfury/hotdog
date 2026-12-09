// Built-in SAFE tier: a recursive verdict on whether a WHOLE shell command
// line is side-effect free. "Safe" is a property of the line, never of the
// command name. The rules, per the access-control design:
//
//   - output redirection is never safe, at any depth;
//   - input redirection (<, <<<, <&fd) is fine; here-documents (<<) are not:
//     an unquoted body undergoes expansion and executing, and proving a body
//     inert is not worth the machinery (over-conservative is the safe direction);
//   - pipes, subshells and command substitutions are fine iff every operation
//     inside is equally safe;
//   - unknown is unsafe: a command, expansion, glob, tilde, assignment or brace
//     group the analyzer cannot classify disqualifies the whole line. Within a
//     SAFE claim the default is denial, not permission.
//
// The design's two SAFE tiers (tiny name-matched set + analyzer-conditioned)
// COLLAPSE into the one list below. The only distinction that survived was the
// bail behavior -- a tiny set might stay allowed when the analyzer cannot parse
// the line -- and a name-match fallback on an unreadable line is exactly where
// `whoami > hello` hides. Every name the tiny set held is parseable on its own,
// so it loses nothing by the collapse.
//
// This is NOT a shell parser and NOT a security boundary (see rules.ts): it
// accepts a small construct set and denies everything else, so a CONSTRUCT
// miss costs a prompt. The real ceiling is the name set: a vouched name is
// vouched whole, so a write-capable flag the set does not know about runs with
// no prompt -- `tree -o` and `find -fprint` are the class. The set is kept to
// names whose flags were audited file-write-free (EXEC_WORDS covers find's
// family); a name with an unaudited write path stays out.

/** Every command the SAFE tier vouches for, audited per name: no file-writing
 *  flag anywhere in the set. A write needs an output redirection (disqualifying
 *  at any depth) or a flag the set does not know -- `tree` left for that
 *  reason (`-o FILE` writes the listing; a blanket `-o` disqualifier would
 *  break the live READ flag on grep, ls and find). find's executing, deleting
 *  and file-writing flags are disqualifying WORDS on top (EXEC_WORDS), and
 *  command-position assignments disqualify too: their values are opaque, and a
 *  code-bearing env name needs the execEnvVars config this name-only analyzer
 *  does not read. */
export const BUILT_IN_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  // Side-effect-free on their own (the design's tiny set, close kin included).
  "cd", "pwd", "whoami", "date", "uname", "hostname", "id",
  // Read-only inspection. A write needs an output redirection (disqualifying);
  // write-capable tools (tee, sed -i, sort -o, ...) are simply not in the set.
  "ls", "cat", "head", "tail", "grep", "rg", "find", "stat", "du", "df",
  "wc", "file", "which", "echo", "printf",
]);

/** Words that make even a safe command execute, delete, or write a file:
 *  find's family. The `-fprint*`/`-fls` flags write their target file
 *  directly, so the line is not side-effect free with no redirection in sight.
 *
 *  ONE SOURCE OF TRUTH for both doors: bash.ts's triage bails on this same
 *  set, and the argv door's SAFE claim rides that bail alone -- a word present
 *  in one copy and missing from the other turns a prompt into an auto-allow,
 *  silently. bash.ts imports this set; nothing re-declares it. */
export const EXEC_WORDS: ReadonlySet<string> = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete",
  "-fprint", "-fprint0", "-fprintf", "-fls",
]);

/** Command-position assignment shape (`NAME=value`); the head must be unquoted
 *  for bash to assign, but disqualifying either spelling is the conservative
 *  read and one regex is lazier than the quoting dance. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Recursion cap: `$($($(...` nests must not overflow the stack. A thrown
 *  RangeError would also read as "not safe", but the cap makes the verdict
 *  deterministic instead of allocator-dependent. */
const MAX_DEPTH = 32;

interface State {
  s: string;
  i: number;
  depth: number;
  /** At least one real command word was vouched for: `""`, `;` and `()` run
   *  nothing and earn no SAFE claim (unknown is unsafe includes "nothing to
   *  vouch for"). Shared by reference so backtick bodies count toward the
   *  outer line. */
  saw: { v: boolean };
}

/** Is the whole command line side-effect free? True only when every operation
 *  parses, every command is in BUILT_IN_SAFE_COMMANDS, no output redirection
 *  appears at any depth, and every substitution/subshell is equally safe. */
export function isSafeCommandLine(src: string): boolean {
  if (typeof src !== "string" || src.trim() === "") return false;
  try {
    const st: State = { s: src, i: 0, depth: 0, saw: { v: false } };
    if (!parseList(st, false)) return false;
    return st.saw.v;
  } catch {
    // A parser fault reads as "not safe": the claim is never earned by a crash.
    return false;
  }
}

/** A list of commands separated by `;`, `&&`, `||`, `|`, `&` or newlines;
 *  every command must be safe. With stopAtParen, an unbalanced `)` ends the
 *  list (the caller -- a subshell or substitution -- consumes it). */
function parseList(st: State, stopAtParen: boolean): boolean {
  if (st.depth > MAX_DEPTH) return false;
  for (;;) {
    skipBlank(st);
    if (st.i >= st.s.length) return true;
    if (stopAtParen && st.s[st.i] === ")") return true;
    if (!parseSimple(st)) return false;
    skipBlank(st);
    if (st.i >= st.s.length) return true;
    const op = st.s[st.i]!;
    if (stopAtParen && op === ")") return true;
    if (op === ";" || op === "\n") {
      st.i++; // `;;` reads as two separators; an empty command between is fine
      continue;
    }
    if (op === "|" || op === "&") {
      // `||`/`&&` consume both; a lone `|`/`&` ends the command. `&>` is NOT
      // consumed here: the `>` then fails as an output redirection.
      st.i += st.s[st.i + 1] === op ? 2 : 1;
      continue;
    }
    return false; // anything else after a command is not a separator
  }
}

/** Spaces, tabs, CR and whole-word comments. Newlines are NOT blanks: they
 *  are list separators (parseList), so this stops on them. */
function skipBlank(st: State): void {
  for (;;) {
    const ch = st.s[st.i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      st.i++;
      continue;
    }
    if (ch === "#") {
      while (st.i < st.s.length && st.s[st.i] !== "\n") st.i++;
      continue;
    }
    return;
  }
}

/** One simple command: words, redirects, and the nested constructs that may
 *  appear inside words (`$(`, backticks) or stand alone (`(`). Returns false
 *  on the first disqualifier; the verdict is boolean, so fail-fast is exact. */
function parseSimple(st: State): boolean {
  let cmdWord: string | null = null; // first word that is not a redirect target
  let word = "";
  let hasWord = false;
  let afterRedirect = false;

  /** Commit the word being built. false = disqualified. */
  const closeWord = (): boolean => {
    if (!hasWord) {
      afterRedirect = false;
      return true;
    }
    if (!afterRedirect) {
      if (cmdWord === null) {
        cmdWord = word;
        if (ASSIGNMENT.test(word)) return false;
        // A path-shaped command word disqualifies: the SAFE tier auto-allows
        // with no prompt, and a planted `/tmp/ls` must not ride a bare name
        // (the triage's own rule for cmd targets).
        if (word.includes("/")) return false;
      }
      if (EXEC_WORDS.has(word)) return false;
    }
    word = "";
    hasWord = false;
    afterRedirect = false;
    return true;
  };

  /** Every exit path (operator, end of line, end of string) goes through here,
   *  so an early return can never skip the safe-name check. */
  const finish = (): boolean => {
    if (!closeWord()) return false;
    if (cmdWord !== null) {
      st.saw.v = true;
      if (!BUILT_IN_SAFE_COMMANDS.has(cmdWord)) return false;
    }
    return true;
  };

  while (st.i < st.s.length) {
    const ch = st.s[st.i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      if (!closeWord()) return false;
      st.i++;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === ")") {
      return finish(); // the list level handles the operator
    }
    if (ch === "#" && !hasWord) {
      while (st.i < st.s.length && st.s[st.i] !== "\n") st.i++;
      continue;
    }

    // Command substitution and subshell: recurse; every op inside must be
    // equally safe (no output redirection at any depth falls out of the
    // recursion -- `>` fails in the nested parseSimple too).
    if (ch === "$" && st.s[st.i + 1] === "(") {
      if (!closeWord()) return false;
      st.i += 2;
      st.depth++;
      const ok = parseList(st, true);
      st.depth--;
      if (!ok || st.s[st.i] !== ")") return false;
      st.i++;
      continue;
    }
    if (ch === "(") {
      if (!closeWord()) return false;
      st.i++;
      st.depth++;
      const ok = parseList(st, true);
      st.depth--;
      if (!ok || st.s[st.i] !== ")") return false;
      st.i++;
      continue;
    }
    if (ch === "`") {
      if (!closeWord()) return false;
      st.i++;
      let j = st.i;
      while (j < st.s.length && st.s[j] !== "`") {
        if (st.s[j] === "\\") j++;
        j++;
      }
      if (j >= st.s.length) return false; // unterminated backtick
      const inner: State = { s: st.s.slice(st.i, j), i: 0, depth: st.depth + 1, saw: st.saw };
      st.i = j + 1;
      if (!parseList(inner, false)) return false;
      continue;
    }

    // Output redirection: never safe, at any depth. Every spelling (`>`, `>>`,
    // `<>`, `>&`, `>|`, `2>`, `&>`) starts with `>`, so one check covers all.
    if (ch === ">") return false;

    if (ch === "<") {
      if (!closeWord()) return false;
      if (st.s[st.i + 1] === "<") {
        if (st.s[st.i + 2] === "<") st.i += 3; // <<< here-string: the word is data
        else return false; // << here-doc: the body may expand and execute
      } else {
        st.i += 1; // <
      }
      if (st.s[st.i] === "&") st.i++; // <&fd: the descriptor dup is a read-side op
      afterRedirect = true;
      continue;
    }

    // Globs, tilde, brace groups: expansions the analyzer cannot classify.
    // A bare `$` ($VAR, ${...}) is an unknown expansion too; `$(` was handled
    // above as a command substitution.
    if (ch === "~" || ch === "*" || ch === "?" || ch === "[" || ch === "{" || ch === "}" || ch === "$") {
      return false;
    }

    if (ch === "\\") {
      const next = st.s[st.i + 1];
      if (next === undefined) return false;
      if (next === "\n") {
        st.i += 2; // line continuation joins the lines
        continue;
      }
      word += next;
      hasWord = true;
      st.i += 2;
      continue;
    }

    if (ch === "'") {
      // Single quotes are fully literal: `echo '$(rm -rf /)'` runs echo with
      // text, so nothing inside disqualifies.
      const end = st.s.indexOf("'", st.i + 1);
      if (end === -1) return false;
      word += st.s.slice(st.i + 1, end);
      hasWord = true;
      st.i = end + 1;
      continue;
    }

    if (ch === '"') {
      st.i++;
      let closed = false;
      while (st.i < st.s.length) {
        const c = st.s[st.i]!;
        if (c === "\\") {
          st.i += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          st.i++;
          break;
        }
        if (c === "$") {
          if (st.s[st.i + 1] === "(") {
            st.i += 2;
            st.depth++;
            const ok = parseList(st, true);
            st.depth--;
            if (!ok || st.s[st.i] !== ")") return false;
            st.i++;
            continue;
          }
          return false; // $VAR / ${...}: unknown expansion
        }
        if (c === "`") {
          st.i++;
          let j = st.i;
          while (j < st.s.length && st.s[j] !== "`") {
            if (st.s[j] === "\\") j++;
            j++;
          }
          if (j >= st.s.length) return false;
          const inner: State = { s: st.s.slice(st.i, j), i: 0, depth: st.depth + 1, saw: st.saw };
          st.i = j + 1;
          if (!parseList(inner, false)) return false;
          continue;
        }
        word += c;
        hasWord = true;
        st.i++;
      }
      if (!closed) return false; // unbalanced double quote
      continue;
    }

    word += ch;
    hasWord = true;
    st.i++;
  }

  return finish();
}