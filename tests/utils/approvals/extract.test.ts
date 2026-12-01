// extractTargets: what each tool contributes to an approval decision, and the
// persistence hint text. Recognition is the interesting part -- an
// unrecognized tool is an ask, so getting it wrong is either noise or a hole.

import { describe, it, expect } from "bun:test";
import { Workspace } from "@utils/workspace.ts";
import { extractTargets, suggestRuleLine } from "@utils/approvals/index.ts";
import { compileApprovalRules, decide, SHIPPED_DENY_RULES } from "@utils/approvals/rules.ts";

const ws = new Workspace("/ws");
const rules = compileApprovalRules({ default: "ask" });

function extract(tool: string, args: Record<string, unknown>, cfg = rules) {
  return extractTargets(tool, args, ws, cfg);
}

describe("recognition", () => {
  it("recognizes bash, the path-shaped params, and the value-param tools", () => {
    expect(extract("bash", { command: "ls" }).recognized).toBe(true);
    expect(extract("read", { path: "a.ts" }).recognized).toBe(true);
    expect(extract("mcp__drive__thing", { file_path: "a/b" }).recognized).toBe(true);
    expect(extract("mcp__drive__thing", { directory: "/tmp" }).recognized).toBe(true);
    expect(extract("fetch", { url: "https://x.test" }).recognized).toBe(true);
    expect(extract("web_search", { query: "hotdog" }).recognized).toBe(true);
  });

  it("does not recognize an unknown tool with unknown params", () => {
    const call = extract("mcp__slack__post", { channel: "C1", text: "hi" });
    expect(call.recognized).toBe(false);
    expect(call.targets).toEqual([]);
  });

  it("userGate.tools declares both recognition and which params are targets", () => {
    const declared = compileApprovalRules({ default: "ask", tools: { "mcp__*": ["statement"], exact_tool: ["body"] } });
    const sql = extract("mcp__db__query", { statement: "DELETE FROM t" }, declared);
    expect(sql.recognized).toBe(true);
    expect(sql.targets).toEqual([{ param: "statement", value: "DELETE FROM t" }]);
    // A tool the pattern does not name stays unrecognized.
    expect(extract("other_tool", { body: "x" }, declared).recognized).toBe(false);
    // Declared path-shaped params keep path semantics under their own name.
    const note = extract("exact_tool", { notebook_path: "nb/one.ipynb" }, compileApprovalRules({ default: "ask", tools: { exact_tool: ["notebook_path"] } }));
    expect(note.targets[0]).toMatchObject({ param: "notebook_path", value: "/ws/nb/one.ipynb", pathy: true });
  });
});

describe("targets", () => {
  it("normalises file-tool path params to `paths`, absolute and root-relative", () => {
    const call = extract("edit", { path: "src/app.ts" });
    expect(call.targets).toEqual([
      { param: "paths", value: "/ws/src/app.ts", relative: "src/app.ts", pathy: true },
    ]);
    const out = extract("overwrite", { path: "/etc/hosts" });
    expect(out.targets[0]!.value).toBe("/etc/hosts");
    expect(out.targets[0]!.relative).toBeUndefined();
  });

  it("handles a paths array and ignores non-strings", () => {
    const call = extract("some_tool", { paths: ["a.ts", 7, "", "b/c.ts"] });
    expect(call.targets.map((t) => t.value)).toEqual(["/ws/a.ts", "/ws/b/c.ts"]);
  });

  it("delegates bash to the command triage, including its bail", () => {
    const ok = extract("bash", { command: "git push" });
    expect(ok.targets.filter((t) => t.param === "cmd")).toEqual([{ param: "cmd", value: "git" }]);
    const bail = extract("bash", { command: "echo $(id)" });
    // Tokenize-refused lines salvage their segment-start names (denyOnly):
    // the deny floor reaches `$(...)` bodies too -- here both echo and id.
    expect(bail.targets).toEqual([
      { param: "cmd", value: "echo", denyOnly: true },
      { param: "cmd", value: "id", denyOnly: true },
    ]);
    expect(bail.bailReason).toContain("expansion");
    // The bail carry: argv0 of the bailing segment rides along so deny can reach.
    const sudo = extract("bash", { command: "sudo reboot" });
    expect(sudo.bailReason).toContain("arbitrary programs");
    expect(sudo.targets).toEqual([{ param: "cmd", value: "sudo" }]);
    const missing = extract("bash", {});
    expect(missing.bailReason).toContain("no command string");
  });

  it("does not treat every string argument of a known tool as a target", () => {
    // read has `path` (a target) and `offset`/`limit`; pattern/prompt etc. do not.
    const call = extract("grep", { pattern: "TODO", path: "src" });
    expect(call.targets).toEqual([
      { param: "paths", value: "/ws/src", relative: "src", pathy: true },
    ]);
  });
});

describe("suggestRuleLine", () => {
  it("suggests the exact rule for each required target", () => {
    const call = extract("bash", { command: "git push origin main" });
    expect(suggestRuleLine(call)).toBe('to persist:  "userGate": { "allow": ["bash.cmd=git"] }');
  });

  it("prefers the root-relative path so the rule survives a moved workspace", () => {
    const call = extract("write", { path: "src/a.ts" });
    expect(suggestRuleLine(call)).toContain("write.paths=src/a.ts");
    const out = extract("write", { path: "/etc/hosts" });
    expect(suggestRuleLine(out)).toContain("write.paths=/etc/hosts");
  });

  it("falls back to the bare tool name when there is nothing to match", () => {
    expect(suggestRuleLine(extract("mcp__x__y", { foo: 1 }))).toContain('"mcp__x__y"');
  });

  it("glued data flags suggest nothing beyond the required lines", () => {
    // `git log --grep=TODO` is allowed by bash.cmd=git itself: a glued data
    // flag is no shadow, so no `bash.arg=...=*` lift is printed (the old
    // suggestion existed to lift a demotion that no longer happens).
    const call = extract("bash", { command: "git log --grep=TODO" });
    const line = suggestRuleLine(call);
    expect(line).toContain("bash.cmd=git");
    expect(line).not.toContain("bash.arg=");
  });

  it("an exec-shaped glued shadow suggests no arg glob either", () => {
    // --rcfile= picks code: naming the flag without its value would consent
    // to any program, so nothing beyond the cmd line is suggested.
    const call = extract("bash", { command: "less --rcfile=evil" });
    const line = suggestRuleLine(call);
    expect(line).toContain("bash.cmd=less");
    expect(line).not.toContain("bash.arg=");
  });

  it("never suggests an arg rule for exec-shaped or env-shaped shadows", () => {
    // `-c`'s value is a separate argument (a basename glob is a skeleton key),
    // a glued --rcfile= value picks code, and FOO=bar feeds the environment.
    expect(suggestRuleLine(extract("bash", { command: "git -c alias.x=y log" }))).not.toContain(
      "bash.arg=",
    );
    expect(suggestRuleLine(extract("bash", { command: "less --rcfile=x" }))).not.toContain(
      "bash.arg=",
    );
    expect(suggestRuleLine(extract("bash", { command: "make FOO=bar" }))).not.toContain("bash.arg=");
  });

  it("an env-assignment demotion suggests its EXACT value, never a wildcard", () => {
    // `LD_PRELOAD=*` would be consent to any value the model invents; the
    // printed line has to be liftable without becoming a skeleton key.
    const line = suggestRuleLine(extract("bash", { command: "LD_PRELOAD=/tmp/e.so git status" }));
    expect(line).toContain("bash.cmd=git");
    expect(line).toContain("bash.env=LD_PRELOAD=/tmp/e.so");
    expect(line).not.toContain("LD_PRELOAD=*");
  });
});

describe("agent_browser evaluate (model-authored page JS)", () => {
  it("makes the script the target and flags the call so a tool-level allow cannot admit it", () => {
    const call = extract("agent_browser", { action: "evaluate", script: "alert(1)" });
    expect(call.recognized).toBe(true);
    expect(call.bailOnToolAllow).toBe(true);
    expect(call.targets).toEqual([{ param: "script", value: "alert(1)" }]);
    expect(call.bailReason).toBeUndefined();
  });

  it("bails when evaluate carries no script string to inspect", () => {
    const call = extract("agent_browser", { action: "evaluate" });
    expect(call.bailOnToolAllow).toBe(true);
    expect(call.targets).toEqual([]);
    expect(call.bailReason).toContain("no script string");
  });

  it("treats the url of non-evaluate actions like fetch does (no bail flag)", () => {
    const call = extract("agent_browser", { action: "open", url: "https://example.com/" });
    expect(call.recognized).toBe(true);
    expect(call.bailOnToolAllow).toBeUndefined();
    expect(call.targets).toEqual([{ param: "url", value: "https://example.com/" }]);
  });

  it("the persistence hint names the script rule that would actually admit it", () => {
    const call = extract("agent_browser", { action: "evaluate", script: "document.title" });
    expect(suggestRuleLine(call)).toContain("agent_browser.script=document.title");
  });
});

describe("codemode (whole-script gate, envelope-keyed memo)", () => {
  it("makes the script the target and flags the call so a tool-level allow cannot admit it", () => {
    const call = extract("codemode", { code: "return await tools.read({path:'a'})" });
    expect(call.recognized).toBe(true);
    expect(call.bailOnToolAllow).toBe(true);
    expect(call.targets).toEqual([{ param: "script", value: "return await tools.read({path:'a'})" }]);
    expect(call.bailReason).toBeUndefined();
  });

  it("bails when the call carries no code string to inspect", () => {
    const call = extract("codemode", { timeout_ms: 5000 });
    expect(call.bailOnToolAllow).toBe(true);
    expect(call.targets).toEqual([]);
    expect(call.bailReason).toContain("no code string");
  });

  it("the persistence hint names the script rule that would actually admit it", () => {
    const call = extract("codemode", { code: "return 1" });
    expect(suggestRuleLine(call)).toContain("codemode.script=return 1");
  });

  it("keys the memo on the WHOLE envelope: options change the key, key order does not", () => {
    const base = extract("codemode", { code: "return 1" });
    const longer = extract("codemode", { code: "return 1", timeout_ms: 60000 });
    const biggerOut = extract("codemode", { code: "return 1", max_output_chars: 100 });
    const reordered = extract("codemode", { timeout_ms: 60000, code: "return 1" });
    expect(base.envelopeKey).toBeDefined();
    expect(longer.envelopeKey).not.toBe(base.envelopeKey);
    expect(biggerOut.envelopeKey).not.toBe(base.envelopeKey);
    // Canonical: one envelope, one key, whatever spelling order it arrived in.
    expect(reordered.envelopeKey).toBe(longer.envelopeKey);
    // A near-identical script is a different key (and a different ask).
    const near = extract("codemode", { code: "return 2" });
    expect(near.envelopeKey).not.toBe(base.envelopeKey);
  });

  it("an explicit script rule admits under the allowlist default; a tool-level allow does not", () => {
    const onlyTool = compileApprovalRules({ default: "deny", allow: ["codemode"] });
    const call = extract("codemode", { code: "return 1" });
    expect(decide(call, onlyTool).verdict).toBe("deny");
    const withScript = compileApprovalRules({ default: "deny", allow: ["codemode.script=return 1"] });
    expect(decide(call, withScript).verdict).toBe("allow");
    // The "allow" posture outvotes the guard: there the deny list is the only
    // mediation, so the script runs. Under "ask" the same grant is not consent.
    expect(decide(call, compileApprovalRules({ default: "allow", allow: ["codemode"] })).verdict).toBe("allow");
    expect(decide(call, compileApprovalRules({ default: "ask", allow: ["codemode"] })).verdict).toBe("ask");
  });
});

describe("question tool under the shipped posture (no prompt-about-a-prompt)", () => {
  // Exactly what the gate boots with today: default "allow" + the shipped deny list.
  const shipped = compileApprovalRules({ default: "allow", deny: [...SHIPPED_DENY_RULES] });

  it("allows a question call with no allow rule of its own", () => {
    const q = extract("question", { questions: [{ key: "pick", prompt: "Which one?" }] }, shipped);
    expect(q.recognized).toBe(false); // recognition is untouched; decide owns the exemption
    const d = decide(q, shipped);
    expect(d.verdict).toBe("allow");
    expect(d.reasons[0]).toContain("conversational tool, no side-effect surface");
  });

  it("exempts `question` only: the work-spawners act, they do not ask", () => {
    const ask = compileApprovalRules({ default: "ask", deny: [...SHIPPED_DENY_RULES] });
    expect(decide(extract("delegate_task", { task: "do it" }, ask), ask).verdict).toBe("ask");
    expect(decide(extract("handoff", { content: "wrap up" }, ask), ask).verdict).toBe("ask");
    // Under the shipped allow posture the posture answers for them, like every
    // other unrecognized tool -- the exemption that silences `question` is
    // posture-independent, theirs is not.
    expect(decide(extract("delegate_task", { task: "do it" }, shipped), shipped).verdict).toBe("allow");
    expect(decide(extract("delegate_task", { task: "do it" }, shipped), shipped).reasons.join(" ")).toContain(
      'userGate.default is "allow"',
    );
  });
});
