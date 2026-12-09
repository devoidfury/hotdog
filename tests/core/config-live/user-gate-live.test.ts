/**
 * The approvals gate against the real write transaction: what a change under
 * `userGate` does to the rules the NEXT gated call is decided by.
 *
 * The gate ships three seams and every one of them is pinned here on a host
 * whose gate is enabled at boot, through the production write chain (no mocks;
 * only the approval prompt's input seam is faked, at its natural boundary):
 *  - BOTH panel entry points pre-compile the candidate block before a byte is
 *    written (the value editor and the list ops): a rule the compiler rejects
 *    leaves the file's bytes alone, leaves the published generation alone, and
 *    leaves the running rules in charge of the next call, with the compiler's
 *    own words as the refusal.
 *  - the PREPARE hook is the transaction's copy of that check. On a gate-enabled
 *    host the panel fires first (same compiler, same candidate, earlier), so a
 *    bad rule never survives to a prepare refusal through either panel path --
 *    the refusal shape is therefore pinned at the hook itself, run through the
 *    real runner over a constructed context, with the good-candidate control
 *    beside it.
 *  - the APPLY hook swaps the rule holder the tool-call handler reads per call:
 *    a rewritten rule element flips the verdict of the very next gated call
 *    (both directions), and every rule-list element write plus the scalar rule
 *    fields and the accessRules selection claim `live` in the reply, so the
 *    row's restart badge does not understate a swap the next call already
 *    obeys. An accessRules selection re-resolves through the rule-set loader on
 *    the swap. In-memory session grants survive a swap, and a write under the
 *    same root that moves none of the fields the compile reads recompiles
 *    nothing and logs nothing.
 * The swap's audit line carries who wrote it and the shape of what changed.
 *
 * Sequential-run isolation: the enabled gate registers its rows in the
 * process-wide hook table, so the instance is drained at file end through its
 * own SHUTDOWN_CLEANUP seam -- a later file's hook-coverage walk must only ever
 * see its own rows.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOOKS, type GateAction } from "@core/hooks.ts";
import {
  registeredHooks,
  runConfigApplyHook,
  type ConfigApplyContext,
} from "@core/config/apply-hooks.ts";
import { registerConfigAuditSurface } from "@core/config/audit.ts";
import { applyConfigKeyEdit, applyConfigListEdit } from "@extensions/websocket/handlers-config.ts";
import { create as createUserGate } from "@extensions/user-gate/index.ts";
import { Workspace } from "@utils/workspace.ts";
import type { HookPayloads } from "@core/extensions/types.ts";
import { bootLive, fsDeps, seedFile, withShadowEnvCleared, type LiveEnv } from "./probes.ts";

type ToolCallPayload = HookPayloads["tool:call"];
type ToolCallHandler = (payload: ToolCallPayload) => Promise<GateAction | undefined>;

/** The boot block: an allow-listed `git`, nothing denied, ask everything else.
 *  The rows below flip both directions from here. A primitive array in the file
 *  edits ELEMENT-wise (the array itself is chrome), so the boot list has exactly
 *  one element for the element rows to rewrite. `shellTools` seeds EMPTY so the
 *  overlay row can write a path the file gate can see: this harness mirrors no
 *  userGate schema entry (only `websocket`), and a whole-object write to a key
 *  with neither a schema entry nor a value in the file is refused as
 *  unaddressable -- which is the file gate's rule, not this row's subject. */
const gateSeed = () => ({
  ...seedFile(),
  userGate: {
    enabled: true,
    default: "ask",
    allow: ["bash.cmd=git"],
    // One ask element so the ask row below can rewrite it element-wise (the
    // file gate refuses an element write into an absent/empty array); `make`
    // is a command no other row calls, so the boot posture is untouched.
    ask: ["bash.cmd=make"],
    deny: ["bash.cmd=rm"],
    shellTools: {},
    // Present and empty = no selection, so the boot posture is untouched. It is
    // here because this harness mirrors no userGate schema (see the note above),
    // and the file gate writes a key it has no schema for only when the file
    // already holds one: a real host carries the key in the schema and can
    // create it, this host has to start with it. The selection row below writes
    // over this value.
    accessRules: "",
    // Explicit and minimal: the shadow row below rewrites element 0, and a
    // replace-semantics list of one says exactly what this host shadows.
    execEnvVars: ["LD_PRELOAD"],
  },
});

let env: LiveEnv;
let gate: ToolCallHandler;
let releaseGate: (() => void) | null = null;
let notices: string[] = [];
let releaseSurface: (() => void) | null = null;

beforeAll(async () => {
  env = await bootLive(gateSeed());
  releaseSurface = registerConfigAuditSurface((text) => notices.push(text));
  const instance = createUserGate(env.core);
  gate = instance.hooks?.[HOOKS.TOOL_CALL] as unknown as ToolCallHandler;
  releaseGate = instance.hooks?.[HOOKS.SHUTDOWN_CLEANUP] as unknown as (() => void) | null;
  expect(gate, "an enabled gate ships a TOOL_CALL handler").toBeTypeOf("function");
});

afterAll(() => {
  releaseGate?.();
  releaseSurface?.();
  env?.cleanup();
});

const file = () => readFileSync(join(env.dir, "defaults.json"), "utf-8");

/** One write through the real transaction, with every audit-surface line it emitted. */
async function write(
  keyPath: string,
  input: Parameters<typeof applyConfigKeyEdit>[2],
  actor?: string,
): Promise<{ res: Awaited<ReturnType<typeof applyConfigKeyEdit>>; notices: string[] }> {
  notices = [];
  const res = await withShadowEnvCleared(() =>
    applyConfigKeyEdit(
      env.core,
      keyPath,
      input,
      actor === undefined ? { deps: fsDeps } : { deps: fsDeps, actor },
    ),
  );
  return { res, notices: [...notices] };
}

const ws = new Workspace("/ws");

/** A gated call, exactly as the executor hands it over: the workspace the
 *  extractor resolves targets against, and (for the ask rows) a fake prompt
 *  seam at its natural boundary. With no `answer` there is no UI at all, which
 *  is the fail-closed path: an ask becomes a block naming the missing UI. */
function call(
  toolName: string,
  args: Record<string, unknown>,
  over: { sessionId?: string; answer?: string; asked?: string[] } = {},
): ToolCallPayload {
  const bag: Record<string, unknown> = { workspace: ws };
  if (over.answer !== undefined) {
    bag["input"] = {
      isInteractive: () => true,
      collectAnswers: (qs: Record<string, unknown>[]) => {
        over.asked?.push(String(qs[0]?.prompt ?? ""));
        return { approve: over.answer };
      },
    };
  }
  return {
    toolCallId: `gate-${toolName}`,
    toolName,
    input: JSON.stringify(args),
    agent: { sessionId: over.sessionId ?? "gate-session" },
    toolCtx: { get: (k: string) => bag[k] },
  } as unknown as ToolCallPayload;
}

/** What the gate answered: allowed (its no-opinion form) or blocked, with text. */
async function verdict(payload: ToolCallPayload): Promise<{ blocked: boolean; text: string }> {
  const action = await gate(payload);
  return {
    blocked: action?.action === "block",
    text: String((action as { result?: unknown } | undefined)?.result ?? ""),
  };
}

const gitStatus = () => call("bash", { command: "git status" });
const userGateLines = (list: string[]) => list.filter((n) => n.startsWith("userGate:"));

describe("user-gate live: a write that would break the compile never lands", () => {
  it("the value editor refuses before a byte is written, and the old rules keep gating", async () => {
    const bytesBefore = file();
    const genBefore = env.store.current();
    expect((await verdict(gitStatus())).blocked).toBe(false); // control: the boot allow rule

    const { res } = await write("userGate.allow[0]", { value: "nope." });
    expect(res.ok).toBe(false);
    const error = res.ok ? "" : res.error;
    expect(error).toContain("would leave approval rules that do not compile");
    // The compile error rides verbatim: the row the operator just edited is
    // told what is wrong with it, in the compiler's own words.
    expect(error).toContain(`userGate rule must be 'tool' or 'tool.param=glob', got: 'nope.'`);
    expect(error).toContain("nothing was written");

    // Nothing moved: the file's bytes, the published generation, and the rules
    // the next gated call is decided by.
    expect(file()).toBe(bytesBefore);
    expect(env.store.current()).toBe(genBefore);
    expect(userGateLines(notices)).toEqual([]);
    expect((await verdict(gitStatus())).blocked).toBe(false);
  });

  it("the list ops refuse the same candidate before a byte is written", async () => {
    const bytesBefore = file();
    const genBefore = env.store.current();
    let res: Awaited<ReturnType<typeof applyConfigListEdit>> | null = null;
    try {
      res = await withShadowEnvCleared(() =>
        applyConfigListEdit(env.core, "userGate.allow", "append", { value: "oops." }, { deps: fsDeps }),
      );
    } finally {
      // A refusal must not have touched the file even if an assertion below trips.
      expect(file()).toBe(bytesBefore);
    }
    expect(res!.ok).toBe(false);
    const error = res!.ok ? "" : res!.error;
    expect(error).toContain("would leave approval rules that do not compile");
    expect(error).toContain(`userGate rule must be 'tool' or 'tool.param=glob', got: 'oops.'`);
    expect(env.store.current()).toBe(genBefore);
    expect((await verdict(gitStatus())).blocked).toBe(false);
  });

  it("the prepare hook is the transaction's copy of that check (refused, verbatim, holder untouched)", async () => {
    // WHY THIS IS PINNED AT THE HOOK: both panel entry points pre-compile the
    // candidate block before the write and run the SAME compiler over the SAME
    // candidate the prepare hook receives, so on a gate-enabled host a
    // malformed rule is refused there and the transaction never reaches its
    // prepare pass with a bad userGate value. The refusal contract still needs
    // a pin, so the hook runs here through the real runner, over the context
    // shape the transaction builds (store, notice fan-out, live core).
    const prepare = registeredHooks().find((h) => h.keyPath === "userGate" && h.phase === "prepare");
    expect(prepare, "an enabled gate registers a prepare row").toBeDefined();
    const live = (env.core.config as Record<string, unknown>).userGate as Record<string, unknown>;
    const ctx: ConfigApplyContext = { store: env.store, notice: (text) => notices.push(text), core: env.core };
    const genBefore = env.store.current();

    const refused = await runConfigApplyHook(ctx, prepare!, live, {
      ...live,
      allow: [...(live.allow as string[]), "nope."],
    });
    expect(refused.phase).toBe("prepare");
    expect(refused.status).toBe("refused");
    expect(refused.error).toContain(`userGate rule must be 'tool' or 'tool.param=glob'`);
    expect(refused.error).toContain("'nope.'");
    // The refusal is a compile attempt, not an act: no notice, no holder swap,
    // so the rules that were in charge before the attempt still are.
    expect(userGateLines(notices)).toEqual([]);
    expect((await verdict(gitStatus())).blocked).toBe(false);

    // Control: a candidate that compiles passes the guard without acting;
    // PREPARE only proves a swap would be safe to make.
    notices = [];
    const ok = await runConfigApplyHook(ctx, prepare!, live, { ...live, deny: ["bash.cmd=rm"] });
    expect(ok.status).toBe("applied");
    expect(userGateLines(notices)).toEqual([]);
    expect(env.store.current()).toBe(genBefore);
    expect((await verdict(gitStatus())).blocked).toBe(false);
  });
});

describe("user-gate live: the swap reaches the rules the next call is decided by", () => {
  it("rewriting a rule element flips the next gated call, both directions", async () => {
    expect((await verdict(gitStatus())).blocked).toBe(false); // the boot allow rule

    const swap = await write("userGate.allow[0]", { value: "bash.cmd=ls" }, "panel-gate-a");
    expect(swap.res.ok, swap.res.ok ? "" : swap.res.error).toBe(true);
    // The rule landed in the file the next boot reads.
    expect(file()).toContain("bash.cmd=ls");
    // The element spelling HAS a row now ("userGate.allow[]", which the
    // lookup's index normalization produces), and the row is honest: the
    // gate's root-granular apply hook ran on this swap, and the holder the
    // observable below moves proves it. The reply used to understate this as
    // restart-required while the very next call already obeyed the new rule.
    if (swap.res.ok) {
      expect(swap.res.applied).toBe("live");
      expect(swap.res.needsRestart).toBe(false);
    }

    // The same call, decided again with no restart in between: `git` fell out
    // of the allow list, so it falls to `default: "ask"`, and a headless call
    // with nobody to ask is a block that says why.
    const after = await verdict(gitStatus());
    expect(after.blocked).toBe(true);
    expect(after.text).toContain("Tool call blocked");
    expect(after.text).toContain("no interactive UI to approve bash");

    const audit = userGateLines(swap.notices)[0];
    expect(audit, `the swap logged an audit line: ${JSON.stringify(swap.notices)}`).toBeDefined();
    expect(audit).toContain("userGate: approval rules recompiled");
    expect(audit).toContain("written by session panel-gate-a");
    // The summary is a shape, not a dump of the operator's patterns: one element
    // rewritten keeps the counts and says exactly that.
    expect(audit).toContain("same shape, rule contents changed");
    expect(audit).toContain(
      "default=ask, 1 allow, 1 ask, 1 deny, 0 tool patterns, 0 shell patterns, 1 env shadow",
    );
    expect(audit).toContain("in-memory session grants survive the swap");
    expect(audit).not.toContain("bash.cmd=");

    // And back through the same transaction: the restored rule allows again.
    const back = await write("userGate.allow[0]", { value: "bash.cmd=git" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect((await verdict(gitStatus())).blocked).toBe(false);
    const backAudit = userGateLines(back.notices)[0];
    expect(backAudit).toContain("userGate: approval rules recompiled");
    // No session rode this write (a direct caller), and the line claims none.
    expect(backAudit).not.toContain("written by session");
  });

  it("an ask element write flips the next gated call: ask is a rule field", async () => {
    // The ask list joined ruleFieldsMoved's projection with the new list; this
    // row is its pin -- delete the field from the projection and the write
    // below recompiles nothing, so the verdict never moves and the row fails.
    expect((await verdict(gitStatus())).blocked).toBe(false); // control: the boot allow rule

    const swap = await write("userGate.ask[0]", { value: "bash.cmd=git" }, "panel-gate-ask");
    expect(swap.res.ok, swap.res.ok ? "" : swap.res.error).toBe(true);
    expect(file()).toContain("bash.cmd=git");
    // The ask list's element row claims the swap too: the third list joined the
    // table when the element spellings became the rows (the array spellings
    // never match a write -- the file gate refuses them as chrome).
    if (swap.res.ok) expect(swap.res.applied).toBe("live");

    // ask outranks allow: the call the boot allow rule let through now prompts,
    // and a headless prompt is a block that says why.
    const after = await verdict(gitStatus());
    expect(after.blocked).toBe(true);
    expect(after.text).toContain("no interactive UI to approve bash");

    // The recompile fired -- the audit line is its proof -- and the compiled
    // set carries the ask rule the write landed.
    const audit = userGateLines(swap.notices)[0];
    expect(audit, `the swap logged an audit line: ${JSON.stringify(swap.notices)}`).toBeDefined();
    expect(audit).toContain("userGate: approval rules recompiled");
    expect(audit).toContain("1 ask");

    // Back through the same transaction: `make` is ask-covered again and the
    // boot allow rule lets `git` through once more.
    const back = await write("userGate.ask[0]", { value: "bash.cmd=make" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect((await verdict(gitStatus())).blocked).toBe(false);
  });

  it("a deny element write claims the swap too: the third list's row", async () => {
    // The deny list's element row is the last of the three. The verdict
    // movement is the allow and ask rows' subject; this one is the reply, and
    // the array spelling next to it carries no row at all (a whole-field write
    // to a primitive array is refused as chrome, so such a row could never
    // match a write that reaches the table).
    const swap = await write("userGate.deny[0]", { value: "bash.cmd=mv" }, "panel-gate-deny");
    expect(swap.res.ok, swap.res.ok ? "" : swap.res.error).toBe(true);
    expect(file()).toContain("bash.cmd=mv");
    if (swap.res.ok) {
      expect(swap.res.applied).toBe("live");
      expect(swap.res.needsRestart).toBe(false);
    }
    expect(userGateLines(swap.notices)[0]).toContain("userGate: approval rules recompiled");

    const back = await write("userGate.deny[0]", { value: "bash.cmd=rm" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect(file()).toContain("bash.cmd=rm");
  });

  it("an accessRules write re-resolves the rule set: the apply hook reads the selected set", async () => {
    // accessRules joined ruleFieldsMoved's projection and the apply hook's
    // compile is now the access resolve: this row is the pin -- revert either
    // and the write below recompiles nothing, so the verdict never moves.
    // The hook runs through the real runner over the context shape the
    // transaction builds (the prepare-hook row above is the same pattern); a
    // full panel write of a brand-new scalar under userGate is the file
    // gate's addressability domain -- stage 4's panel surface.
    const apply = registeredHooks().find((h) => h.keyPath === "userGate" && h.phase === "apply");
    expect(apply, "an enabled gate registers an apply row").toBeDefined();
    // The rule-set file is not a target the transaction writes: seed the
    // selected set into the harness's temp config dir (the committed fixture).
    mkdirSync(join(env.dir, "access"), { recursive: true });
    writeFileSync(
      join(env.dir, "access", "open.json"),
      readFileSync(join(import.meta.dir, "../../fixtures/access/open.json"), "utf-8"),
    );

    const live = (env.core.config as Record<string, unknown>).userGate as Record<string, unknown>;
    const ctx: ConfigApplyContext = { store: env.store, notice: (text) => notices.push(text), core: env.core };
    // The uncovered call: no rule matches it (not the boot ask rule's `make`,
    // not safe, not dangerous), so it lives or dies by the selected set's
    // mode, and there is nobody at the keyboard.
    const uncovered = () => call("bash", { command: "uptime" });
    expect((await verdict(uncovered())).blocked).toBe(true); // control: the boot ask mode

    notices = [];
    const report = await runConfigApplyHook(ctx, apply!, live, { ...live, accessRules: "open" });
    expect(report.status).toBe("applied");

    // The set decided the next call: open = allow mode with no lists, so the
    // uncovered call runs on the mode default instead of blocking.
    expect((await verdict(uncovered())).blocked).toBe(false);
    const audit = userGateLines(notices)[0];
    expect(audit, `the swap logged an audit line: ${JSON.stringify(notices)}`).toBeDefined();
    expect(audit).toContain("via ruleset open");

    // Restored for the rows that follow: the hook runs again with the boot
    // block, and the flip is visible both ways.
    const back = await runConfigApplyHook(ctx, apply!, { ...live, accessRules: "open" }, live);
    expect(back.status).toBe("applied");
    expect((await verdict(uncovered())).blocked).toBe(true);
  });

  it("a scalar rule field is attested live and reaches the gate on the next call", async () => {
    // The uncovered call: no rule matches it, so it lives or dies by
    // `userGate.default`, and there is nobody at the keyboard.
    const uptime = () => call("bash", { command: "uptime" });
    expect((await verdict(uptime())).blocked).toBe(true);

    const { res, notices } = await write("userGate.default", { value: "allow" }, "panel-gate-b");
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (res.ok) {
      expect(res.applied).toBe("live");
      expect(res.needsRestart).toBe(false);
    }
    expect((await verdict(uptime())).blocked).toBe(false);

    const audit = userGateLines(notices)[0];
    expect(audit, `the swap logged an audit line: ${JSON.stringify(notices)}`).toBeDefined();
    expect(audit).toContain("written by session panel-gate-b");
    expect(audit).toMatch(/default=ask[^(]*-> .*default=allow/);

    // Restored for the rows that follow (and the flip is visible both ways).
    const back = await write("userGate.default", { value: "ask" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect((await verdict(uptime())).blocked).toBe(true);
  });

  it("an accessRules selection is attested live and the next call obeys the selected set", async () => {
    // The panel writes this key as ONE scalar field, so the reply's class is the
    // badge the user sees on the row: the selection re-resolves through the
    // loader on the swap, and a restart-required claim would understate what the
    // transaction just did. The set FILE is not a write target (the transaction
    // writes config keys), so it is seeded here the way the hook row above seeds
    // it -- a test never touches the user's real config dir.
    mkdirSync(join(env.dir, "access"), { recursive: true });
    writeFileSync(
      join(env.dir, "access", "open.json"),
      readFileSync(join(import.meta.dir, "../../fixtures/access/open.json"), "utf-8"),
    );
    // No rule matches it (not the boot allow rule's `git`, not the boot ask
    // element's `make`, not safe, not dangerous), so it lives or dies by the
    // selected set's mode, and there is nobody at the keyboard.
    const uncovered = () => call("bash", { command: "uptime" });
    expect((await verdict(uncovered())).blocked).toBe(true); // control: the boot ask mode

    const { res, notices: audit } = await write("userGate.accessRules", { value: "open" }, "panel-gate-set");
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (res.ok) {
      expect(res.applied).toBe("live");
      expect(res.needsRestart).toBe(false);
    }
    // The set decided the next call: open = allow mode with no lists, so the
    // uncovered call runs on the mode default instead of blocking.
    expect((await verdict(uncovered())).blocked).toBe(false);
    const line = userGateLines(audit)[0];
    expect(line, `the swap logged an audit line: ${JSON.stringify(audit)}`).toBeDefined();
    expect(line).toContain("via ruleset open");

    // Restored for the rows that follow: an empty selection selects nothing (the
    // loader's reading, which rescue mirrors), so the inline block governs again.
    const back = await write("userGate.accessRules", { value: "" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect((await verdict(uncovered())).blocked).toBe(true);
  });

  it("an in-memory session grant survives a good swap", async () => {
    // A call no rule covers: it asks, and the human grants it for the session.
    const asked: string[] = [];
    const uncovered = () =>
      call("bash", { command: "uptime" }, { answer: "allow for session", asked, sessionId: "grant-session" });
    expect((await verdict(uncovered())).blocked).toBe(false);
    expect(asked.length).toBe(1);

    // A rule write that recompiles the holder and says nothing about THIS call:
    // the grant has to outlive it, so a second identical call asks no question.
    const swap = await write("userGate.allow[0]", { value: "bash.cmd=du" });
    expect(swap.res.ok, swap.res.ok ? "" : swap.res.error).toBe(true);
    expect(userGateLines(swap.notices).length).toBe(1);
    expect((await verdict(uncovered())).blocked).toBe(false);
    expect(asked.length).toBe(1);

    // The grant is per session, not per process: another session asking the
    // same call is asked.
    const other = () =>
      call("bash", { command: "uptime" }, { answer: "allow for session", asked, sessionId: "other-session" });
    expect((await verdict(other())).blocked).toBe(false);
    expect(asked.length).toBe(2);

    const restore = await write("userGate.allow[0]", { value: "bash.cmd=git" });
    expect(restore.res.ok, restore.res.ok ? "" : restore.res.error).toBe(true);
  });

  it("a shellTools overlay write opens a new shell door that the bash-anchored rules decide", async () => {
    // A tool whose registry the operator does not own (MCP). The boot deny
    // already carries `bash.cmd=rm`, and it MISSES: nothing declares this tool
    // a shell call, so there is no command line to read -- only an unknown
    // envelope, which the posture decides.
    const runner = () => call("mcp__ps__run", { command: "rm", args: ["-rf", "/"] });
    const before = await verdict(runner());
    expect(before.text).toContain("no interactive UI to approve mcp__ps__run");

    // The overlay is the operator's answer: "this tool speaks shell, argv
    // style, program in `command`". A whole-object write under the rule root,
    // through the same transaction as every other row here.
    const overlay = await write("userGate.shellTools", {
      valueText: JSON.stringify({ "mcp__ps__*": { shape: "argv", commandParam: "command", argsParam: "args" } }),
    });
    expect(overlay.res.ok, overlay.res.ok ? "" : overlay.res.error).toBe(true);
    expect(file()).toContain("mcp__ps__*");
    // The record says a SHELL DOOR appeared, not "same shape": the count moves,
    // and with it the reach of every bash-anchored rule already in the file.
    const overlayAudit = userGateLines(overlay.notices)[0];
    expect(overlayAudit, `the swap logged an audit line: ${JSON.stringify(overlay.notices)}`).toBeDefined();
    expect(overlayAudit).not.toContain("same shape");
    expect(overlayAudit).toMatch(/0 shell patterns, \d+ env shadows -> .*1 shell patterns/);

    // And the veto that was already in the file reaches this door: one rule,
    // both doors -- the whole point of the shared shell vocabulary. The block
    // text reads the extracted cmd target, which the opaque tool never had.
    const blocked = await verdict(runner());
    expect(blocked.blocked).toBe(true);
    expect(blocked.text).toContain(`cmd 'rm' matches the deny rule 'bash.cmd=rm'`);

    // Overlay back to empty for the rows that follow: the tool is opaque
    // again, the same rule means nothing to it, and the ask returns.
    const restore = await write("userGate.shellTools", { valueText: "{}" });
    expect(restore.res.ok, restore.res.ok ? "" : restore.res.error).toBe(true);
    expect((await verdict(runner())).text).toContain("no interactive UI to approve mcp__ps__run");
  });

  it("an execEnvVars element write changes which assignment the next call reads as a shadow", async () => {
    // The boot list names ONE shadow (LD_PRELOAD) and the allow covers `git`:
    // the shadowed prefix holds the call to an ask, and a headless ask is a
    // block, while an assignment core would have shadowed (NODE_OPTIONS) is
    // ordinary data on this host -- replace semantics, live-gate level.
    const shadowed = () => call("bash", { command: "LD_PRELOAD=/tmp/e.so git status" });
    const ordinary = () => call("bash", { command: "NODE_OPTIONS=--max-old-space-size=4096 git status" });
    const pathPrefixed = () => call("bash", { command: "PATH=/tmp/bin git status" });
    expect((await verdict(shadowed())).blocked).toBe(true);
    expect((await verdict(ordinary())).blocked).toBe(false);

    // The panel's spelling for a list change is the element row: LD_PRELOAD
    // out, PATH in. One write, and the very next call reads the other way.
    const swap = await write("userGate.execEnvVars[0]", { value: "PATH" }, "panel-gate-c");
    expect(swap.res.ok, swap.res.ok ? "" : swap.res.error).toBe(true);
    expect(file()).toContain('"PATH"');
    expect((await verdict(shadowed())).blocked).toBe(false);
    expect((await verdict(ordinary())).blocked).toBe(false);
    expect((await verdict(pathPrefixed())).blocked).toBe(true);

    const audit = userGateLines(swap.notices)[0];
    expect(audit, `the swap logged an audit line: ${JSON.stringify(swap.notices)}`).toBeDefined();
    expect(audit).toContain("approval rules recompiled");
    expect(audit).toContain("1 env shadow");
    expect(audit).toContain("written by session panel-gate-c");

    const back = await write("userGate.execEnvVars[0]", { value: "LD_PRELOAD" });
    expect(back.res.ok, back.res.ok ? "" : back.res.error).toBe(true);
    expect((await verdict(shadowed())).blocked).toBe(true);
  });

  it("the boot-only sibling field moves the root and recompiles nothing", async () => {
    // `enabled` is the one field under this root that the compiled rules do not
    // read: the boot gate owns it (toggling it mid-run is a restart decision),
    // so the row fires on the root and must act on none of it -- no recompile,
    // no audit line, no changed verdict, and no live claim in the reply.
    const blockedBefore = (await verdict(gitStatus())).blocked;
    const off = await write("userGate.enabled", { value: false });
    expect(off.res.ok, off.res.ok ? "" : off.res.error).toBe(true);
    if (off.res.ok) expect(off.res.applied).toBe("restart-required");
    expect(userGateLines(off.notices)).toEqual([]);
    expect((await verdict(gitStatus())).blocked).toBe(blockedBefore);

    const on = await write("userGate.enabled", { value: true });
    expect(on.res.ok, on.res.ok ? "" : on.res.error).toBe(true);
    expect(userGateLines(on.notices)).toEqual([]);
    expect((await verdict(gitStatus())).blocked).toBe(blockedBefore);
  });
});
