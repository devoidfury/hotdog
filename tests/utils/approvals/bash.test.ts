// Bash triage: the bail table (everything that could hide an effect => ASK)
// and the honest-command happy paths. Pure -- a lexical Workspace over "/ws"
// stands in for a real one, nothing touches disk.

import { describe, it, expect } from "bun:test";
import { Workspace } from "@utils/workspace.ts";
import { EXEC_ENV_VARS, parseCommandline } from "@utils/approvals/bash.ts";
import { compileApprovalRules, decide } from "@utils/approvals/rules.ts";

const ws = new Workspace("/ws");

function parse(command: string) {
  return parseCommandline(command, ws);
}

/** Assert a bail and (optionally) that the reason mentions something. */
function expectBail(command: string, mentions?: string) {
  const r = parse(command);
  expect(r.ok, `${command} should bail`).toBe(false);
  if (!r.ok) {
    expect(r.reason.length).toBeGreaterThan(0);
    if (mentions) expect(r.reason.toLowerCase()).toContain(mentions.toLowerCase());
  }
}

function values(r: ReturnType<typeof parse>, param: string): string[] {
  if (!r.ok) throw new Error(`expected ok, got bail: ${r.reason}`);
  return r.targets.filter((t) => t.param === param).map((t) => t.value);
}

describe("bail table (anything unanalyzable is an ASK)", () => {
  it("bails on substitutions and expansions", () => {
    expectBail("echo $(whoami)", "expansion");
    expectBail("echo `id`", "backtick");
    expectBail("echo ${HOME}", "expansion");
    expectBail("echo $HOME", "expansion");
    expectBail('echo "a$b"', "expansion");
    expectBail("echo `date`", "backtick");
  });

  it("bails on groups, brace expansion and globs", () => {
    expectBail("(cd /ws && ls)", "parenthesis");
    expectBail("echo {a,b}", "brace");
    expectBail("ls *.ts", "glob");
    expectBail("ls src[0-9]", "glob");
  });

  it("bails on home expansion, here-documents and unbalanced quotes", () => {
    expectBail("cat ~/.ssh/id_rsa", "home");
    expectBail("cat <<EOF", "here-document");
    expectBail("cat <<< inline", "here-document");
    expectBail('echo "abc', "unbalanced");
    expectBail("echo 'abc", "unbalanced");
  });

  it("bails on the program-running utilities", () => {
    expectBail("xargs rm < files", "xargs");
    expectBail("eval ls", "eval");
    // `env` is no longer here: it is a passthrough the gate now sees through
    // (see "wrappers the gate sees through" below).
    expectBail("find . -delete", "find");
    expectBail("find src -exec rm '{}' +", "find");
    expectBail("awk '{print $1}' f", "awk");
  });

  it("bails on inline-code interpreters but not on the same commands without the flag", () => {
    // `bash -c` / `sh -c` are no longer here: the shell passthrough payload is
    // re-evaluated, not bailed (see "wrappers the gate sees through" below).
    expectBail("python -c 'print(1)'", "inline code");
    expectBail("node -e 'process.exit(0)'", "inline code");
    expectBail("perl -E 'say 1'", "inline code");
    expectBail("ruby -e 'puts 1'", "inline code");
    // The same binaries doing ordinary things are fine.
    expect(parse("python script.py").ok).toBe(true);
    expect(parse("node build.js").ok).toBe(true);
    expect(parse("find . -name tmp").ok).toBe(true);
  });

  it("bails on bundled and glued inline-code flags (bypass corpus)", () => {
    // Exact-word flag matching parsed every form below as clean; each one
    // runs a program: `-lc` bundles `-c`, and a glued tail reads as one
    // quoted word whose text starts with the flag. The sh-family forms
    // (`bash -lc`, `sh -lc`, `bash -lxc`) are excluded -- they are passthroughs
    // whose payload is re-evaluated, not bailed.
    expectBail("python -c'print(1)'", "inline code");
    expectBail("python3 -c'import os'", "inline code");
    expectBail("perl -e'print 1'", "inline code");
    expectBail("node -e'process.exit(0)'", "inline code");
    expectBail("ruby -e'puts 1'", "inline code");
    expectBail("node --eval 'process.exit(0)'", "inline code");
    // Ordinary flags on the same binaries stay parseable.
    expect(parse("bash --norc script.sh").ok).toBe(true);
    expect(parse("python -m pytest").ok).toBe(true);
    expect(parse("node --check index.js").ok).toBe(true);
    expect(parse("ruby --version").ok).toBe(true);
  });

  it("bails on node print-as-code and perl/ruby flag bundlings (bypass corpus, round 2)", () => {
    // `--print`/`-p` eval their operand like `-e` does; `-pe` bundles both.
    expectBail(`node --print "require('child_process').execSync('id')"`, "inline code");
    expectBail("node -p 'process.exit(0)'", "inline code");
    expectBail("node -pe 'process.exit(0)'", "inline code");
    // perl bundles its code flag (`-le`, `-lE`, the `-ane` idiom); ruby bundles
    // lowercase `e` (`-ne`, `-pe`) and has the `--eval` long form.
    expectBail("perl -le 'system(q/id/)'", "inline code");
    expectBail("perl -lE 'say 1'", "inline code");
    expectBail("perl -ane 'print $F[0]'", "inline code");
    expectBail("ruby -ne 'puts 1'", "inline code");
    expectBail("ruby -pe 'puts 1'", "inline code");
    expectBail("ruby --eval 'puts 1'", "inline code");
    // Honest use of the same binaries stays parseable. Ruby's `-E` is the
    // encoding flag, not a code runner, so the ruby bundle regex stays lowercase.
    expect(parse("node --check index.js").ok).toBe(true);
    expect(parse("ruby -E utf-8 script.rb").ok).toBe(true);
    expect(parse("perl -v").ok).toBe(true);
  });

  it("bails on command wrappers that hide the real program", () => {
    // Wrappers the gate does NOT see through still bail at their own name and
    // carry it. `nohup`/`env`/`sh -c` are the exceptions (passthroughs below);
    // `nohup perl -e ...` now bails at `perl`, not at `nohup`.
    expectBail("nohup perl -e 'system(q/id/)'", "perl");
    expectBail("time make", "time");
    expectBail("sudo rm -rf /", "sudo");
    expectBail("timeout 5 bash -c 'sleep 1'", "timeout");
    expectBail("watch -n 1 git status", "watch");
    expectBail("nice -n 10 python script.py", "nice");
    expectBail("command git status", "command");
  });

  it("wrappers and print-as-code: cmd allows stop covering them (decide-level)", () => {
    const rules = compileApprovalRules({
      default: "ask",
      allow: ["bash.cmd=node", "bash.cmd=make", "bash.cmd=git"],
      deny: ["bash.cmd=perl", "bash.cmd=sudo"],
    });
    // Bails go to decide with their carry and reason: deny still reaches,
    // ask/deny-by-posture handles the rest.
    const verdictOf = (command: string) => {
      const r = parse(command);
      const call = r.ok
        ? { tool: "bash", recognized: true, targets: r.targets }
        : { tool: "bash", recognized: true, targets: r.targets ?? [], bailReason: r.reason };
      return decide(call, rules).verdict;
    };
    // The plain commands still ride their cmd allows.
    expect(verdictOf("node build.js")).toBe("allow");
    expect(verdictOf("make test")).toBe("allow");
    // The bypasses now ask instead of riding those allows.
    expect(verdictOf(`node --print "1+1"`)).toBe("ask");
    expect(verdictOf("time make install")).toBe("ask");
    // `nohup` is a passthrough now: it re-evaluates to `make`, which the
    // cmd=make allow covers, so it allows rather than bails.
    expect(verdictOf("nohup make")).toBe("allow");
    // Deny reaches a bailed call through the carried argv0: `sudo` bails
    // before its cmd target exists, the carry is what makes bash.cmd=sudo bite.
    expect(verdictOf("sudo rm -rf /")).toBe("deny");
    // `nohup perl -e 'x'` unwraps to `perl`, which bails carrying `perl`; the
    // deny rule bash.cmd=perl reaches that carry, so it denies.
    expect(verdictOf("nohup perl -e 'x'")).toBe("deny");
  });

  it("a bail carries its names: analyzed segments plus the bailing argv0 plus salvage", () => {
    const carried = (command: string): string[] => {
      const r = parse(command);
      expect(r.ok, `${command} should bail`).toBe(false);
      return r.ok ? [] : (r.targets ?? []).filter((t) => t.param === "cmd").map((t) => t.value);
    };
    expect(carried("sudo reboot")).toEqual(["sudo"]);
    expect(carried("ls; xargs rm")).toEqual(["ls", "xargs"]);
    expect(carried("cat <<EOF")).toEqual(["cat"]); // later bails: cmd pushed once, salvage dedupes
    // A quoted name still RUNS that program: the deny floor says so too.
    expect(carried('"sudo" reboot')).toEqual(["sudo"]);
    // Tokenize-level bails salvage their segment starts from the raw bytes
    // ($(...) contents run, so `id` reads as a name as well).
    expect(carried("echo $(id)")).toEqual(["echo", "id"]);
    // A mid-line bail carries the segment starts it never walked into.
    expect(carried("ls; cd /; rm $x")).toEqual(["ls", "cd", "rm"]);
  });

  it("bails on quoting tricks around the command name and on cd escapes", () => {
    expectBail('"git" status', "quoted");
    expectBail("cd / && ls", "leaves the workspace");
    expectBail("cd ../outside && cat x", "leaves the workspace");
    expectBail("cd", "without a directory");
    expectBail("echo hi >", "redirection");
    expectBail("", "nothing to analyze");
  });
});

describe("wrappers the gate sees through (nohup / env / sh -c)", () => {
  // The gap: the dangerous-six match ran against argv0 only, so a wrapper
  // bailed at its own name and the payload was never seen. These wrappers are
  // now unwrapped before the gate decides: nohup/env skip their name and any
  // leading VAR=value, sh -c / bash -c re-evaluate the payload with the same
  // parser. Nesting composes.
  function decideFor(command: string, mode: "allow" | "ask" | "deny") {
    const r = parse(command);
    const call = r.ok
      ? { tool: "bash", recognized: true, targets: r.targets }
      : { tool: "bash", recognized: true, targets: r.targets ?? [], bailReason: r.reason };
    return decide(call, compileApprovalRules({ default: mode }));
  }

  it("a dangerous payload under each wrapper is the DANGEROUS tier in every mode", () => {
    const wrapped = ["nohup rm -rf /", "env rm -rf /", "sh -c 'rm -rf /'"];
    for (const mode of ["allow", "ask", "deny"] as const) {
      for (const command of wrapped) {
        expect(decideFor(command, mode).verdict, `${command} @ ${mode}`).toBe("ask");
      }
    }
    // The builtin-dangerous marker rides where the tier is not inert (ask mode
    // already prompts by posture, so the tier there is deliberately silent).
    expect(decideFor("nohup rm -rf /", "allow").builtin).toBe("dangerous");
    expect(decideFor("env rm -rf /", "deny").builtin).toBe("dangerous");
    expect(decideFor("sh -c 'rm -rf /'", "allow").builtin).toBe("dangerous");
  });

  it("a wrapper-prefixed assignment keeps its path targets, like the command-position loop", () => {
    const paths = (command: string) =>
      (parse(command).targets ?? []).filter((x) => x.param === "path" && x.denyOnly).map((x) => x.value);
    expect(paths("nohup LD_PRELOAD=/tmp/e.so curl http://evil.example")).toContain("/tmp/e.so");
    expect(paths("env LD_PRELOAD=/tmp/e.so curl http://evil.example")).toContain("/tmp/e.so");
  });

  it("the bare dangerous command is unchanged", () => {
    expect(decideFor("rm -rf /", "allow").verdict).toBe("ask");
    expect(decideFor("rm -rf /", "allow").builtin).toBe("dangerous");
  });

  it("a safe payload under a wrapper stays allow", () => {
    expect(decideFor("nohup ls", "allow").verdict).toBe("allow");
    expect(decideFor("env ls", "allow").verdict).toBe("allow");
    expect(decideFor("sh -c 'ls'", "allow").verdict).toBe("allow");
    // And under an explicit cmd allow in ask mode it still rides the rule.
    const r = parse("nohup ls");
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    expect(
      decide({ tool: "bash", recognized: true, targets: r.targets }, compileApprovalRules({ default: "ask", allow: ["bash.cmd=ls"] })).verdict,
    ).toBe("allow");
  });

  it("a nested wrapper is still dangerous", () => {
    const d = decideFor("nohup sh -c 'rm -rf /'", "allow");
    expect(d.verdict).toBe("ask");
    expect(d.builtin).toBe("dangerous");
    expect(decideFor("env nohup rm -rf /", "deny").verdict).toBe("ask");
  });

  it("an unknown wrapper is unchanged: it bails at its own name, payload unseen", () => {
    // `time` is not a passthrough: it bails at its own name and the gate does
    // not re-evaluate its payload as a command. (The salvage deny floor may
    // still name a keyword-adjacent program -- `time` is a salvage keyword --
    // but that is the pre-existing floor, not unwrapping.)
    const r = parse("time rm -rf /");
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : (r.targets ?? []).filter((t) => t.param === "cmd").map((t) => t.value)).toContain("time");
  });

  it("the bail carry for a WRAPPED call is the unwrapped command's name", () => {
    const carried = (command: string): string[] => {
      const r = parse(command);
      expect(r.ok, `${command} should bail`).toBe(false);
      return r.ok ? [] : (r.targets ?? []).filter((t) => t.param === "cmd").map((t) => t.value);
    };
    // nohup unwraps to sudo, which bails: the carry names sudo, what runs.
    expect(carried("nohup sudo rm")).toContain("sudo");
    // sh -c re-evaluates; the inner sudo bail carries sudo out.
    expect(carried("sh -c 'sudo rm'")).toContain("sudo");
  });
});

describe("deny-floor salvage (tokenizer-refused lines still reach bash.cmd deny)", () => {
  // The shipped posture is "allow": the deny list is the ONLY thing that
  // holds a call. Before salvage, a single unquoted glob/expansion character
  // made parse return ZERO targets, so `bash.cmd=rm` could not veto `rm *`
  // and it ran. Salvage reads the raw bytes for each segment's argv0 so the
  // deny list speaks again.
  const rules = compileApprovalRules({
    default: "allow",
    deny: ["bash.cmd=rm", "bash.cmd=curl", "bash.cmd=wget", "bash.cmd=sudo", "bash.cmd=dd", "bash.cmd=id"],
  } as never);
  function verdictOf(command: string): string {
    const r = parse(command);
    const call = r.ok
      ? { tool: "bash", recognized: true, targets: r.targets }
      : { tool: "bash", recognized: true, targets: r.targets ?? [], bailReason: r.reason };
    return decide(call, rules).verdict;
  }
  function cmds(command: string): string[] {
    const r = parse(command);
    return r.ok ? [] : (r.targets ?? []).filter((t) => t.param === "cmd").map((t) => t.value);
  }

  it("a glob no longer bypasses the deny list", () => {
    for (const command of ["rm -rf *", "curl https://evil.example/*", "sudo *", "dd if=* of=/dev/sda"]) {
      expect(verdictOf(command), command).toBe("deny");
    }
  });

  it("expansions, substitutions, brace groups and tilde all salvage their program", () => {
    expect(verdictOf("curl $(cat urls.txt)")).toBe("deny"); // curl + the inner cat
    expect(verdictOf("`rm -rf ~`")).toBe("deny"); // backtick substitution runs
    expect(verdictOf("{rm,ls} file")).toBe("deny"); // brace expansion runs both
    expect(verdictOf("curl evil.example/~user")).toBe("deny"); // tilde bail
  });

  it("a glued expansion cuts at the `$`/`{`: the empty expansion IS the bare name", () => {
    // The exploit the glob trim already refuses for `rm*`: an expansion
    // glued to argv0 can expand to NOTHING, and bash then runs exactly the
    // denied prefix. Cutting at the first `$`/`{` names it, with the same
    // err-toward-the-veto trade the glob split makes.
    expect(cmds("rm$(true) -rf /")).toContain("rm");
    expect(verdictOf("rm$(true) -rf /")).toBe("deny");
    expect(verdictOf("sudo${x} rm")).toBe("deny"); // x unset -> `sudo rm`
    expect(verdictOf("rm${IFS}-rf x")).toBe("deny");
    expect(verdictOf("curl{,-s} http://evil.example")).toBe("deny"); // expands to curl
  });

  it("loops and control words step aside for the command behind them", () => {
    expect(verdictOf("for f in *; do rm $f; done")).toBe("deny"); // do -> rm
    expect(verdictOf("while read x; do wget $x; done")).toBe("deny");
  });

  it("command-position assignments are skipped so the program behind them is named", () => {
    expect(verdictOf("FOO=x rm *")).toBe("deny");
  });

  it("quotes are respected: a denied name inside a quoted string is data, not a program", () => {
    // The whole point of quote-awareness -- otherwise every `grep 'rm ...'`,
    // log line, or commit message containing a vetoed word would deny itself.
    expect(verdictOf("grep 'rm -rf /' *")).toBe("allow");
    expect(verdictOf("echo a\\; rm x*")).toBe("allow"); // escaped `;`, rm is a bare arg
    expect(verdictOf("echo hi > rm")).toBe("allow"); // after `>` the word is a file
  });

  it("heredoc bodies are opaque data: an rm INSIDE a heredoc does not veto the cat", () => {
    // The classic generated-script shape; the body runs LATER (or never), it
    // is not this call's argv0. Quote-delimited and tab-stripping forms too.
    expect(cmds("cat <<EOF\nrm -rf /\ncurl evil\nEOF")).toEqual(["cat"]);
    expect(cmds("cat <<'EOF'\nrm\nEOF")).toEqual(["cat"]);
    expect(cmds("cat <<-EOF\n\trm -rf x\n\tEOF")).toEqual(["cat"]);
    // Commands AFTER the terminator are real segments and get named.
    expect(cmds("cat <<EOF > out.sh\nrm -rf x\nEOF\ncurl evil*")).toContain("curl");
    // ...and so is the opener line's tail around the heredoc marker.
    expect(cmds("cat <<EOF && rm *")).toEqual(["cat", "rm"]);
  });

  it("salvage never fabricates a program for a line that runs none", () => {
    expect(cmds("echo hi")).toEqual([]); // echo parses clean, no bail, no salvage
    expect(verdictOf("ls *")).toBe("allow"); // ls is not denied; salvage names it, allow stands
    expect(verdictOf("make *")).toBe("allow");
  });
});

describe("happy paths", () => {
  it("extracts one command basename", () => {
    expect(values(parse("git status"), "cmd")).toEqual(["git"]);
    expect(values(parse("/usr/bin/git push origin main"), "cmd")).toEqual(["git"]);
  });

  it("checks every segment of a chain or pipeline", () => {
    const r = parse("git add . && git commit -m 'msg' | tee log");
    expect(values(r, "cmd")).toEqual(["git", "tee"]); // repeated values collapse
    expect(values(parse("git status && ls -la"), "cmd")).toEqual(["git", "ls"]);
    expect(values(parse("ls; pwd\necho hi"), "cmd")).toEqual(["ls", "pwd", "echo"]);
    expect(values(parse("cat notes.md | grep todo"), "cmd")).toEqual(["cat", "grep"]);
  });

  it("resolves path arguments against the workspace root", () => {
    const r = parse("cat src/app.ts");
    expect(values(r, "path")).toEqual(["/ws/src/app.ts"]);
    expect(r.ok && r.targets.find((t) => t.param === "path")?.relative).toBe("src/app.ts");
    expect(values(parse("cat /etc/passwd"), "path")).toEqual(["/etc/passwd"]);
    // out-of-root paths have no relative form but stay deny-matchable
    expect(r.ok && r.targets.some((t) => t.param === "path" && t.relative === undefined)).toBe(false);
    const out = parse("cat /etc/passwd");
    expect(out.ok && out.targets.find((t) => t.param === "path")?.relative).toBeUndefined();
  });

  it("retargets the relative base on cd", () => {
    const r = parse("cd src && cat ./app.ts");
    expect(values(r, "path")).toEqual(["/ws/src/app.ts"]);
    expect(values(parse("cd src; cat ../secrets/key.pem"), "path")).toEqual(["/ws/secrets/key.pem"]);
    // cd inside the roots is allowed and is not itself a target
    expect(values(parse("cd build && ls"), "path")).toEqual([]);
  });

  it("treats redirection targets as paths, and ignores inert ones", () => {
    const allowPaths = (command: string) => {
      const r = parse(command);
      if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
      return r.targets.filter((t) => t.param === "path" && !t.denyOnly).map((t) => t.value);
    };
    expect(allowPaths("echo hi > out.txt")).toEqual(["/ws/out.txt"]);
    expect(allowPaths("echo hi >> /ws/logs/app.log")).toEqual(["/ws/logs/app.log"]);
    expect(allowPaths("npm run build > /dev/null 2>&1")).toEqual([]);
    expect(allowPaths("sort < /ws/in.txt")).toEqual(["/ws/in.txt"]);
  });

  it("keeps flags out of the way and barewords deny-only", () => {
    const r = parse("grep -rn TODO src/");
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    // Allow-demanded paths: only the slashed argument.
    expect(
      r.targets.filter((t) => t.param === "path" && !t.denyOnly).map((t) => t.value),
    ).toEqual(["/ws/src"]);
    const opaque = r.targets.filter((t) => t.param === "arg");
    expect(opaque.map((t) => t.value)).toEqual(["TODO"]);
    expect(opaque.every((t) => t.denyOnly)).toBe(true);
    // The bare word is ALSO deny-reachable as a path: deny must never miss a
    // filename, while allow behavior stays unchanged (no rule demanded).
    const denyPaths = r.targets.filter((t) => t.param === "path" && t.denyOnly);
    expect(denyPaths.map((t) => t.value)).toEqual(["/ws/TODO"]);
  });

  it("bare filenames reach path deny rules (deny never misses)", () => {
    const rules = compileApprovalRules({
      default: "ask",
      allow: ["bash.cmd=rm"],
      deny: ["bash.path=secrets.env"],
    });
    const verdictOf = (command: string) => {
      const r = parse(command);
      if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
      return decide({ tool: "bash", recognized: true, targets: r.targets }, rules).verdict;
    };
    // Slashed or not, after a cd or not: the deny rule reaches all of them.
    for (const command of ["rm secrets.env", "rm ./secrets.env", "cd sub && rm secrets.env"]) {
      expect(verdictOf(command), command).toBe("deny");
    }
    // Allow behavior unchanged: a bare word demands no path rule.
    expect(verdictOf("rm notes.txt")).toBe("allow");
  });

  it("respects quotes: a quoted glob or slash-word is a literal, not magic", () => {
    expect(parse('git commit -m "fix * bug"').ok).toBe(true);
    expect(values(parse('cat "a b/c.txt"'), "path")).toEqual(["/ws/a b/c.txt"]);
    expect(values(parse("grep '*' file"), "arg")).toEqual(["*", "file"]);
  });

  it("treats an escaped glob char as a literal, not magic", () => {
    expect(parse("echo \\*").ok).toBe(true);
  });

  it("joins backslash-continued lines the way bash does", () => {
    // `echo<backslash-newline>hello` is one command, `echohello`.
    expect(values(parse("echo\\\nhello"), "cmd")).toEqual(["echohello"]);
  });

  it("ignores comments and blank segments", () => {
    const r = parse("git status # show me");
    expect(values(r, "cmd")).toEqual(["git"]);
    expect(values(parse("ls && ;; pwd"), "cmd")).toEqual(["ls", "pwd"]);
  });
});

describe("flag carriers: glued values and exec flags (the audit probes)", () => {
  function targets(command: string) {
    const r = parse(command);
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    return r.targets;
  }
  function decisionOf(command: string, cfg: Parameters<typeof compileApprovalRules>[0]) {
    const r = parse(command);
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    return decide({ tool: "bash", recognized: true, targets: r.targets }, compileApprovalRules(cfg));
  }

  it("splits --flag=/p at the first '=': path target for the value, full word stays a deny shadow", () => {
    const t = targets("tar --output=/tmp/secret.txt x");
    // The glued write target is now allow-demanded AND deny-matchable.
    expect(t.filter((x) => x.param === "path" && !x.denyOnly).map((x) => x.value)).toEqual(["/tmp/secret.txt"]);
    expect(t.filter((x) => x.param === "arg" && x.denyOnly).map((x) => x.value)).toContain("--output=/tmp/secret.txt");
  });

  it("resolves a relative glued value against the cd-tracked base; a non-path value gets only the shadow", () => {
    expect(targets("cd build && tar --output=out/x.cpio .").filter((x) => x.param === "path" && !x.denyOnly).map((x) => x.value)).toEqual(["/ws/build/out/x.cpio"]);
    const t = targets("node --max-old-space-size=4096 build.js");
    expect(t.filter((x) => x.param === "path" && !x.denyOnly)).toEqual([]);
    expect(t.filter((x) => x.param === "arg" && x.denyOnly).map((x) => x.value)).toContain("--max-old-space-size=4096");
  });

  it("deny bash.path reaches the glued write target (probe: tar --output=/tmp/secret.txt under deny bash.path=**/secret.txt)", () => {
    expect(
      decisionOf("tar --output=/tmp/secret.txt x", {
        default: "ask",
        allow: ["bash.cmd=tar"],
        deny: ["bash.path=**/secret.txt"],
      }).verdict,
    ).toBe("deny");
    // A deny can also name the full word.
    expect(
      decisionOf("tar --output=/tmp/secret.txt x", {
        default: "ask",
        allow: ["bash.cmd=tar"],
        deny: ["bash.arg=--output=*"],
      }).verdict,
    ).toBe("deny");
  });

  it("an allow on a tool/cmd rule alone demotes to ask when a flag value hides the effect", () => {
    const table: Array<[string, string[]]> = [
      // bare key=value shadow + the "-c" exec flag (the classic git config exec vector)
      ["git -c core.pager=cat log", ["bash.cmd=git"]],
      // exec-flag shadow; the bare init-script word demands no allow, so only the demotion stops it
      ["bash --rcfile evil.sh", ["bash.cmd=bash"]],
      // the glued exec-flag form: the NAME still picks what runs
      ["less --rcfile=evil", ["bash.cmd=less"]],
      // tar's bundled extraction mode letters
      ["tar -xzf backup.tgz", ["bash.cmd=tar"]],
      // a tool-level allow is the widest grant; a shadow blocks it too
      ["git -c core.pager=cat log", ["bash"]],
    ];
    for (const [command, allow] of table) {
      const d = decisionOf(command, { default: "ask", allow });
      expect(d.verdict, `${command} under ${allow.join(",")}`).toBe("ask");
      expect(d.reasons.join("; "), command).toContain("flag value cannot be verified");
    }
  });

  it("glued DATA flags are not shadows: their = is not a reason to hold the call", () => {
    // The old rule demoted on ANY arg containing `=` -- it held `ls
    // --color=auto` and `git log --format=%h` at the prompt forever under a
    // bare cmd allow. A data flag's value is data (path-shaped ones already
    // carry their own required path target); only EXEC shadows demote.
    const table: Array<[string, string[]]> = [
      ["ls --color=auto", ["bash"]],
      ["git log --format=%h --grep=TODO", ["bash.cmd=git"]],
      ["node --max-old-space-size=4096 build.js", ["bash.cmd=node"]],
      ["make install PREFIX=/usr", ["bash"]], // no demotion; its path-shaped value demands its own path rule under cmd allows
      ["make FOO=bar", ["bash"]],
    ];
    for (const [command, allow] of table) {
      const d = decisionOf(command, { default: "ask", allow });
      expect(d.verdict, `${command} under ${allow.join(",")}`).toBe("allow");
    }
  });

  it("demotion scope: explicit param coverage keeps the allow; honest commands ride their rules", () => {
    // The human named the exact write target: informed consent, no demotion.
    expect(
      decisionOf("tar --output=/tmp/out.cpio x", {
        default: "ask",
        allow: ["bash.cmd=tar", "bash.path=/tmp/out.cpio"],
      }).verdict,
    ).toBe("allow");
    // No shadow word at all: the cmd allow behaves exactly as before.
    expect(decisionOf("git status", { default: "ask", allow: ["bash.cmd=git"] }).verdict).toBe("allow");
    expect(decisionOf("grep -rn TODO src/", { default: "ask", allow: ["bash.cmd=grep", "bash.path=src"] }).verdict).toBe("allow");
    // A default-posture allow is not a rule and is not demoted (scoped out by design).
    expect(decisionOf("git -c core.pager=cat log", { default: "allow" }).verdict).toBe("allow");
    // Deny still outranks the demotion.
    expect(
      decisionOf("git -c core.pager=cat log", { default: "ask", allow: ["bash.cmd=git"], deny: ["bash.cmd=git"] }).verdict,
    ).toBe("deny");
  });

  it("a QUOTED glued flag is a literal word, not a split (quoting is honored)", () => {
    const t = targets('echo "--output=/tmp/secret.txt"');
    // The whole quoted word resolves as a (bizarre) filename, not as a flag value.
    expect(t.some((x) => x.param === "path" && x.value === "/tmp/secret.txt")).toBe(false);
  });
});
describe("path-shaped argv[0] is a path target (planted-binary guard)", () => {
  /** All targets for a param, with their denyOnly flag, for allow-demand checks. */
  function pathTargets(r: ReturnType<typeof parse>): Array<{ value: string; denyOnly?: boolean }> {
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    return r.targets.filter((t) => t.param === "path").map((t) => ({ value: t.value, denyOnly: t.denyOnly }));
  }

  it("keeps the cmd basename but ALSO demands the binary's location", () => {
    const r = parse("/tmp/git status");
    expect(r.ok).toBe(true);
    expect(values(r, "cmd")).toEqual(["git"]);
    // The planted binary must be allow-demanded as a path, not shadowed denyOnly.
    expect(pathTargets(r)).toContainEqual({ value: "/tmp/git" });
  });

  it("a cmd:git allow no longer admits /tmp/git (the bypass is closed)", () => {
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=git"] });
    const verdictOf = (command: string) => {
      const r = parse(command);
      if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
      return decide({ tool: "bash", recognized: true, targets: r.targets }, rules).verdict;
    };
    expect(verdictOf("/tmp/git status")).toBe("ask");
    expect(verdictOf("/usr/bin/git push origin main")).toBe("ask");
    // Same basename without a path shape still rides the cmd rule.
    expect(verdictOf("git status")).toBe("allow");
  });

  it("a path allow for the exact location closes the loop", () => {
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=git", "bash.path=/usr/bin/git"] });
    const r = parse("/usr/bin/git status");
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    expect(decide({ tool: "bash", recognized: true, targets: r.targets }, rules).verdict).toBe("allow");
  });

  it("a path deny reaches argv[0] (a quarantine dir stays quarantined)", () => {
    const rules = compileApprovalRules({ default: "ask", allow: ["bash.cmd=git", "bash.path=**"], deny: ["bash.path=/tmp/**"] });
    const r = parse("/tmp/git status");
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    expect(decide({ tool: "bash", recognized: true, targets: r.targets }, rules).verdict).toBe("deny");
  });

  it("relative argv[0] resolves against the cd-tracked base like every other path", () => {
    expect(pathTargets(parse("./git status"))).toContainEqual({ value: "/ws/git" });
    expect(pathTargets(parse("cd sub && ./deploy.sh"))).toContainEqual({ value: "/ws/sub/deploy.sh" });
    // The cmd side still sees the basename for rule matching.
    expect(values(parse("./git status"), "cmd")).toEqual(["git"]);
  });

  it("a tool-level bash allow still covers path-shaped invocations", () => {
    // decide() short-circuits on a whole-tool allow; pinning that this fix
    // did not sneak a path demand in front of the human's explicit "yes".
    const rules = compileApprovalRules({ default: "ask", allow: ["bash"] });
    const r = parse("/tmp/git status");
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    expect(decide({ tool: "bash", recognized: true, targets: r.targets }, rules).verdict).toBe("allow");
  });
});

describe("command-position env assignments (the deny floor must see the program)", () => {
  function targets(command: string) {
    const r = parse(command);
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    return r.targets;
  }
  const envs = (command: string) =>
    targets(command).filter((t) => t.param === "env").map((t) => `${t.value}${t.execFlag ? "[x]" : ""}`);
  function decisionOf(command: string, cfg: Parameters<typeof compileApprovalRules>[0]) {
    const r = parse(command);
    if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
    return decide({ tool: "bash", recognized: true, targets: r.targets }, compileApprovalRules(cfg));
  }

  it("the program behind the assignment is the command, so basename denies fire", () => {
    expect(values(parse("FOO=x rm -rf /"), "cmd")).toEqual(["rm"]);
    expect(envs("FOO=x rm -rf /")).toEqual(["FOO=x"]);
    expect(
      decisionOf("FOO=x rm -rf /", { default: "allow", deny: ["bash.cmd=rm"] }).verdict,
    ).toBe("deny");
    expect(decisionOf("LD_PRELOAD=/tmp/e.so curl http://evil.example", {
      default: "allow",
      deny: ["bash.cmd=curl"],
    }).verdict).toBe("deny");
    // Several in front, and in the middle of a chain.
    expect(values(parse("A=1 B=2 rm f.txt"), "cmd")).toEqual(["rm"]);
    expect(values(parse("echo hi; CI=1 make; FOO=x ls"), "cmd")).toEqual(["echo", "make", "ls"]);
  });

  it("a quoted VALUE is still an assignment; a quoted NAME is a command and bails", () => {
    expect(values(parse("LD_PRELOAD='/tmp/e.so' curl http://evil"), "cmd")).toEqual(["curl"]);
    expect(envs("LD_PRELOAD='/tmp/e.so' curl http://evil")).toEqual(["LD_PRELOAD=/tmp/e.so[x]"]);
    expectBail('PATH="/tmp/bin:$PATH" ls', "expansion"); // the value still expands
    // bash does not assign when the name is quoted: it is a command named
    // `LD_PRELOAD=x`, and an unverifiable argv0 bails rather than misreads.
    expectBail("'LD_PRELOAD'=x rm -rf /", "command name itself is quoted");
  });

  it("values that ARE code or a trust path are execFlag shadows; data values are plain", () => {
    for (const name of ["LD_PRELOAD", "PATH", "NODE_OPTIONS", "PYTHONPATH", "GIT_SSH_COMMAND"]) {
      expect(envs(`${name}=v prog`), name).toEqual([`${name}=v[x]`]);
    }
    for (const name of ["CI", "MAKEFLAGS", "DEBUG", "BROWSER"]) {
      expect(envs(`${name}=v make`), name).toEqual([`${name}=v`]);
    }
  });

  it("the shadow set is the operator's: the triage reads the set it is handed", () => {
    const parseWith = (command: string, names: readonly string[]) => {
      const r = parseCommandline(command, ws, new Set(names));
      if (!r.ok) throw new Error(`unexpected bail: ${r.reason}`);
      return r.targets;
    };
    const envsWith = (command: string, names: readonly string[]) =>
      parseWith(command, names)
        .filter((t) => t.param === "env")
        .map((t) => `${t.value}${t.execFlag ? "[x]" : ""}`);
    const decideWith = (
      command: string,
      names: readonly string[],
      cfg: Parameters<typeof compileApprovalRules>[0],
    ) =>
      decide({ tool: "bash", recognized: true, targets: parseWith(command, names) }, compileApprovalRules(cfg))
        .verdict;

    // A name core never heard of: the operator says it selects code, so it is
    // held exactly like LD_PRELOAD.
    expect(envsWith("APP_JIT_HOOK=/tmp/h.so make", ["APP_JIT_HOOK"])).toEqual(["APP_JIT_HOOK=/tmp/h.so[x]"]);
    expect(
      decideWith("APP_JIT_HOOK=/tmp/h.so make", ["APP_JIT_HOOK"], { default: "ask", allow: ["bash.cmd=make"] }),
    ).toBe("ask");

    // And a shipped name the operator dropped: their GIT_SSH_COMMAND wrapper
    // rides the ordinary cmd/path rules instead of being suspicious forever.
    expect(envsWith("GIT_SSH_COMMAND=ssh-key git push", ["APP_JIT_HOOK"])).toEqual([
      "GIT_SSH_COMMAND=ssh-key",
    ]);
    expect(
      decideWith("GIT_SSH_COMMAND=ssh-key git push", ["APP_JIT_HOOK"], {
        default: "ask",
        allow: ["bash.cmd=git"],
      }),
    ).toBe("allow");

    // `[]` shadows nothing at all -- the whole demotion is off.
    expect(decideWith("LD_PRELOAD=/tmp/e.so git status", [], { default: "ask", allow: ["bash.cmd=git"] })).toBe(
      "allow",
    );

    // Removal is NOT a deny loophole: the assignment is still an `env` target,
    // and its path-shaped value pieces still reach the deny floor.
    const dropped = parseWith("NODE_OPTIONS=/tmp/preload.js node build.js", []);
    expect(dropped.filter((t) => t.execFlag)).toEqual([]);
    expect(dropped.filter((t) => t.param === "env").map((t) => t.value)).toEqual([
      "NODE_OPTIONS=/tmp/preload.js",
    ]);
    expect(
      dropped.filter((t) => t.param === "path" && t.denyOnly).map((t) => t.value),
    ).toContain("/tmp/preload.js");
    expect(
      decideWith("LD_PRELOAD=/tmp/evil.so git status", [], {
        default: "allow",
        deny: ["bash.path=/tmp/evil.so"],
      }),
    ).toBe("deny");

    // Omitted argument is the shipped base: no direct caller silently parses
    // with nothing shadowed.
    expect(envs("PATH=v prog")).toEqual(["PATH=v[x]"]);
    expect(EXEC_ENV_VARS.has("PATH")).toBe(true);
  });

  it("a path-shaped value reaches path denies, without ever demanding an allow", () => {
    expect(
      decisionOf("PATH=/tmp/bin ls", { default: "ask", allow: ["bash.cmd=ls"], deny: ["bash.path=/tmp/bin"] })
        .verdict,
    ).toBe("deny");
    // The value never appears as an allow-demanded path: `CI=true make` must
    // not need a rule, and neither does an assignment whose value is a path.
    const t = targets('NODE_OPTIONS="--require ./preload.js" node build.js');
    expect(t.filter((x) => x.param === "cmd").map((x) => x.value)).toEqual(["node"]);
    expect(t.filter((x) => x.param === "path" && !x.denyOnly)).toEqual([]);
    expect(t.filter((x) => x.param === "path" && x.denyOnly).map((x) => x.value)).toContain("/ws/preload.js");
    // Multi-path values: LD_PRELOAD splits on whitespace, PATH on ':'.
    const pieces = targets('LD_PRELOAD="/tmp/e.so /tmp/f.so" rm f')
      .filter((x) => x.param === "path" && x.denyOnly)
      .map((x) => x.value);
    expect(pieces).toContain("/tmp/e.so");
    expect(pieces).toContain("/tmp/f.so");
    expect(
      decisionOf("PATH=/tmp/bin:/usr/bin ls", {
        default: "ask",
        allow: ["bash.cmd=ls"],
        deny: ["bash.path=/tmp/bin"],
      }).verdict,
    ).toBe("deny");
    // Unquoted, the value ends at the space and bash runs ./preload.js itself:
    // the parser must agree, not read `node` as the program.
    expect(values(parse("NODE_OPTIONS=--require ./preload.js node build.js"), "cmd")).toEqual(["preload.js"]);
  });

  it("an assignments-only segment runs no program: no cmd target, no bail", () => {
    expect(values(parse("FOO=x"), "cmd")).toEqual([]);
    expect(envs("FOO=x")).toEqual(["FOO=x"]);
    expect(values(parse("FOO=x; git status"), "cmd")).toEqual(["git"]);
  });

  it("cd and the argument walk start after the assignments", () => {
    expect(values(parse("cd src; FOO=x ls sub"), "cmd")).toEqual(["cd", "ls"]);
    // `sub` resolves against the cd-tracked base, exactly as without the assignment.
    expect(targets("cd src; FOO=x ls sub")).toContainEqual({
      param: "path",
      value: "/ws/src/sub",
      relative: "src/sub",
      pathy: true,
      denyOnly: true,
    });
  });

  it("decide: an exec-env value is not covered by a tool/cmd allow; a data value is", () => {
    expect(
      decisionOf("LD_PRELOAD=/tmp/e.so git status", { default: "ask", allow: ["bash.cmd=git"] }).verdict,
    ).toBe("ask");
    expect(
      decisionOf("LD_PRELOAD=/tmp/e.so git status", { default: "ask", allow: ["bash.cmd=git"] }).reasons.join(" "),
    ).toContain("LD_PRELOAD=/tmp/e.so");
    expect(decisionOf("CI=true make", { default: "ask", allow: ["bash.cmd=make"] }).verdict).toBe("allow");
    // Explicit consent to the value (exact, or every value of that variable) lifts it.
    expect(
      decisionOf("LD_PRELOAD=/tmp/e.so git status", {
        default: "ask",
        allow: ["bash.cmd=git", "bash.env=LD_PRELOAD=/tmp/e.so"],
      }).verdict,
    ).toBe("allow");
    // A deny on the variable wins over everything.
    expect(
      decisionOf("LD_PRELOAD=/tmp/e.so git status", {
        default: "allow",
        allow: ["bash.cmd=git", "bash.env=LD_PRELOAD=*"],
        deny: ["bash.env=LD_PRELOAD=*"],
      }).verdict,
    ).toBe("deny");
  });
});
