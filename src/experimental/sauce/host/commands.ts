// sauce P2: the command table -- the interpreter's side-effect channel wired
// to the broker (DESIGN 4.1, 4.2). The evaluator's only host reach is this
// table; every name resolves to a mediated operation (the broker's seam) or
// a pure stream builtin (head/tail/slice -- no host effect, 2.4's line-ops
// group). A mediated command returns a future (2.3): the evaluator
// auto-awaits it, and a failed operation throws the sauce error its kind
// names (denied / op_error / op_limit), so a program can catch a refusal and
// a budget exhaustion aborts the run.
//
// Output charging (5.3): every command charges its output through the
// builtin context, so the streamed-output caps mean what they say.

import { SauceError, sauceError } from "../errors.ts";
import type { BuiltinContext, BuiltinDef, MaybeValue } from "../evaluator.ts";
import { pureCommands } from "../stdlib.ts";
import type { SauceValue } from "../value.ts";
import { isList, isRecord } from "../value.ts";
import type { SauceBroker } from "./broker.ts";

/** The find surplus refusal's extra line (test-flight-3 defect 3): the model
 *  reaching for GNU find flags inside sauce's mediated find. sauce's find is
 *  the core FindTool (pattern, path, depth:) -- a glob-pattern matcher --
 *  not GNU find; the GNU flags belong to exec(["find", ...]), as data. */
const FIND_SURPLUS_HINT =
  "sauce's find takes pattern, path, depth:; for GNU find flags use exec([\"find\", ...])";

/** The command table the P3 prototype runs: the mediated operations (the
 *  broker's seam -- grep/glob search, read/read_lines, write, list_dir,
 *  exec argv, cd) plus the frozen pure stdlib (2.4's pure vocabulary: the
 *  line ops, the data ops, sleep). The evaluator sees one table; the seam
 *  does not change (P2's contract). */
export function brokerCommands(broker: SauceBroker): Record<string, BuiltinDef> {
  return {
    ...pureCommands(),
    grep: {
      call: (args, kwargs, ctx) =>
        mediated(broker, "grep", envelopeWithKwargs(args, ["pattern", "path"], "grep", kwargs), ctx),
    },
    // glob's kwargs cross to the broker's validate (the envelope doctrine:
    // tighten, never loosen) -- they used to be dropped here in silence, so
    // `glob("*.ts", "src", depth: 2)` walked the whole tree as if depth were
    // not written (test-flight-3 defect 2).
    glob: {
      call: (args, kwargs, ctx) =>
        mediated(broker, "glob", envelopeWithKwargs(args, ["pattern", "path", "max_results"], "glob", kwargs), ctx),
    },
    // sauce's find is the mediated find -- the core FindTool over pattern,
    // path and depth: -- not GNU find (test-flight-3 defect 3). GNU find
    // flags reach a program through exec(["find", ...]), as data.
    find: {
      call: (args, kwargs, ctx) =>
        mediated(broker, "find", envelopeWithKwargs(args, ["pattern", "path"], "find", kwargs, FIND_SURPLUS_HINT), ctx),
    },
    read: {
      call: (args, kwargs, ctx) =>
        mediated(broker, "read", envelopeWithKwargs(args, ["path"], "read", kwargs), ctx),
    },
    read_lines: {
      call: (args, kwargs, ctx) =>
        mediated(broker, "read_lines", envelopeWithKwargs(args, ["path"], "read_lines", kwargs), ctx),
    },
    write: {
      call: (args, _kw, ctx) => mediated(broker, "write", objectFromArgs(args, ["path", "content"], "write"), ctx),
    },
    list_dir: {
      call: (args, _kw, ctx) => mediated(broker, "list_dir", objectFromArgs(args, ["path"], "list_dir"), ctx),
    },
    cd: {
      call: (args, _kw, ctx) => mediated(broker, "cd", objectFromArgs(args, ["path"], "cd"), ctx),
    },
    exec: {
      call: (args, kwargs, ctx) => mediated(broker, "exec", execEnvelope(args, kwargs), ctx),
    },
    // Pure line ops (2.4): they consume the pipeline's lines and produce
    // lines. No host effect, so no mediation -- but they still charge the
    // output caps (5.3) like any command.
    head: {
      input: "lines",
      callParams: 1,
      call: (args, _kw, ctx) => {
        const n = intArg(args[0], "head");
        const lines = ctx.stream as string[];
        const out = lines.slice(0, Math.max(0, n));
        chargeLines(ctx, out);
        return out;
      },
    },
    tail: {
      input: "lines",
      callParams: 1,
      call: (args, _kw, ctx) => {
        const n = intArg(args[0], "tail");
        const lines = ctx.stream as string[];
        const out = n <= 0 ? [] : lines.slice(Math.max(0, lines.length - n));
        chargeLines(ctx, out);
        return out;
      },
    },
    slice: {
      input: "lines",
      // One param ("a..b") or two (the ints); the call form accepts either.
      callParams: [1, 2],
      call: (args, _kw, ctx) => {
        const lines = ctx.stream as string[];
        const [a, b] = sliceBounds(args, "slice");
        // 1-based inclusive: the design maps `sed -n 'A,Bp' FILE` to
        // `slice A..B` (6.3 row 2, 2.7), and sed's line numbers are 1-based.
        if (a < 1) {
          throw sauceError(
            "index_error",
            `slice is 1-based (sed's line numbers): the first line is 1, got ${a}`,
            "write slice A..B with A, B the 1-based line numbers (sed -n 'A,Bp'); the first line is 1",
          );
        }
        const lo = Math.min(a - 1, lines.length);
        const hi = Math.min(Math.max(b, a - 1), lines.length);
        const out = lines.slice(lo, hi);
        chargeLines(ctx, out);
        return out;
      },
    },
  };
}

/** The external-program door (2.6.6, the builtins-vs-external resolution):
 *  a sugar word that is not a builtin resolves to the broker's exec op --
 *  argv[0] the program (PATH-resolved), the remaining words each exactly one
 *  argv element. The result is the { exit_code, stdout, stderr } record
 *  (2.6.7); in a pipeline the carried stream is its stdout (the evaluator's
 *  seam rule). The exec op carries the argv shellCall descriptor, so
 *  bash-anchored rules decide sugar runs exactly like explicit exec.
 *
 *  `redirects` are the command's recognized redirect tokens (the lexer's
 *  allowlist): `2>&1` maps to the exec envelope's merge: true -- the broker
 *  folds stderr into stdout, so the record keeps its shape with stdout
 *  carrying both and the stderr field empty. `2>/dev/null` discards stderr:
 *  the command's VALUE is its stdout string. `>/dev/null` / `1>/dev/null`
 *  discard stdout: the value is the stderr string -- the symmetric reading,
 *  an assumption rather than a stated rule. The lexer guarantees these
 *  tokens never reach argv. */
export function externalExecCommand(
  broker: SauceBroker,
): (argv: readonly string[], ctx: BuiltinContext, redirects: readonly string[]) => MaybeValue {
  return (argv, ctx, redirects) => {
    const env: Record<string, unknown> = { command: argv[0] ?? "", args: argv.slice(1) };
    if (redirects.includes("2>&1")) env.merge = true;
    const op = mediated(broker, "exec", env, ctx);
    const discardStderr = redirects.includes("2>/dev/null");
    const discardStdout = redirects.includes(">/dev/null") || redirects.includes("1>/dev/null");
    if (!discardStderr && !discardStdout) return op;
    // The /dev/null redirects post-process the record: the value is the
    // surviving stream's text, not the record.
    return op.then((v) => {
      if (!isRecord(v)) return v;
      if (discardStdout) return v.get("stderr") ?? "";
      return v.get("stdout") ?? "";
    });
  };
}

/** Run one mediated operation and fold the result: a failure throws the
 *  sauce error its kind names; a success charges the output caps (5.3) and
 *  returns the value. */
async function mediated(broker: SauceBroker, op: string, args: unknown, ctx: BuiltinContext): Promise<SauceValue> {
  const result = await broker.handle(op, args);
  if (!result.ok) {
    // The SauceError constructor takes an optional hint: a host-side failure
    // may legitimately carry none (the sauceError minter requires one for
    // interpreter-minted errors; this is not one).
    throw new SauceError(
      result.kind ?? "op_error",
      result.error ?? "operation failed",
      result.hint ?? undefined,
    );
  }
  ctx.chargeOutput(Buffer.byteLength(result.output, "utf-8"), 1);
  return result.value;
}

/** Positional args -> the op's envelope object (only present params).
 *  M1: an op whose positional count EXCEEDS its envelope's arity refuses,
 *  naming the keys and the extra words. Silently dropping them turned
 *  `grep "PAT" "a" "b"` into a one-path search that looked complete.
 *  `extraHint` appends an op-specific recovery line to the refusal's hint
 *  (test-flight-3 defect 3: find's surplus names the mediated signature and
 *  the exec door for GNU find flags). */
function objectFromArgs(
  args: readonly SauceValue[],
  keys: readonly string[],
  name: string,
  extraHint?: string,
): Record<string, unknown> {
  if (args.length > keys.length) {
    // A flag-shaped word is the real misdiagnosis: `grep -n PAT FILE` used
    // to name the PATH as the extra ("your path is wrong") when the model
    // was reaching for a flag. Name the flag-shaped word and say there are
    // no flags; a pure surplus (several paths) still names the extra words.
    const flag = args.find((v) => typeof v === "string" && v.startsWith("-"));
    if (flag !== undefined) {
      throw sauceError(
        "type_error",
        `${name} takes ${keys.length} argument(s) (${keys.map((k) => `\`${k}\``).join(", ")}), got ${args.length} -- extra: ${JSON.stringify(flag)} -- builtins take positional arguments only; there are no flags`,
        `drop the flag-shaped word: builtins take positional arguments only (one argument per envelope field, in order: ${keys.join(", ")})${extraHint ? ` -- ${extraHint}` : ""}`,
      );
    }
    const extra = args.slice(keys.length).map((v) => JSON.stringify(v) ?? String(v));
    throw sauceError(
      "type_error",
      `${name} takes ${keys.length} argument(s) (${keys.map((k) => `\`${k}\``).join(", ")}), got ${args.length} -- extra: ${extra.join(", ")}`,
      `one positional argument per envelope field, in order (${keys.join(", ")}); pass several paths as a LIST, or run the op once per path${extraHint ? ` -- ${extraHint}` : ""}`,
    );
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length && i < args.length; i++) {
    const v = args[i];
    if (v !== undefined && v !== null) out[keys[i]!] = v;
  }
  return out;
}

/** The op envelope with keyword arguments (the exec op's `merge: true`
 *  idiom): positional args mapped onto the envelope's keys, plus EVERY
 *  kwarg crossed over. An unknown name must reach the broker's validate
 *  (which refuses it), never be dropped here -- the envelope doctrine:
 *  tighten, never loosen. */
function envelopeWithKwargs(
  args: readonly SauceValue[],
  keys: readonly string[],
  name: string,
  kwargs: Map<string, SauceValue>,
  extraHint?: string,
): Record<string, unknown> {
  const env = objectFromArgs(args, keys, name, extraHint);
  for (const [k, v] of kwargs) env[k] = v;
  return env;
}

/**
 * The exec envelope (DESIGN 3.2, 2.6.7). Two spellings reach the broker:
 * the list form `exec(["git", "status"])` and the sugar form
 * `exec "git" "status" "--short"` (each lexeme one argv element). Keyword
 * arguments carry the envelope's optional fields: `merge: true`,
 * `timeout_ms: N`, `env: {...}`, `cwd: "..."`.
 */
function execEnvelope(args: readonly SauceValue[], kwargs: Map<string, SauceValue>): Record<string, unknown> {
  let command: SauceValue;
  let rest: SauceValue[];
  if (args.length === 1 && isList(args[0]!)) {
    const list = args[0] as SauceValue[];
    command = list[0] ?? null;
    rest = list.slice(1);
  } else {
    command = args[0] ?? null;
    rest = args.slice(1);
  }
  const env: Record<string, unknown> = { command, args: rest };
  const merge = kwargs.get("merge");
  if (merge !== undefined) env.merge = merge;
  const timeout = kwargs.get("timeout_ms");
  if (timeout !== undefined) env.timeout_ms = timeout;
  const cwd = kwargs.get("cwd");
  if (cwd !== undefined) env.cwd = cwd;
  const opEnv = kwargs.get("env");
  if (opEnv !== undefined) env.env = envRecord(opEnv);
  return env;
}

/** The env kwarg crosses the language->host boundary: a sauce record (the
 *  json builtin's output, or any record value) becomes a plain object so
 *  the broker's envelope validation sees every entry -- a non-allowlisted
 *  name is then a hard spawn refusal, never a silent drop (3.2). A Map left
 *  unconverted would read as an empty object (Object.entries skips Map
 *  internals), so the conversion is load-bearing, not cosmetic. */
function envRecord(v: SauceValue): unknown {
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of v) out[k] = val;
    return out;
  }
  return v;
}

function chargeLines(ctx: BuiltinContext, lines: readonly string[]): void {
  let bytes = 0;
  for (const l of lines) bytes += l.length + 1;
  ctx.chargeOutput(bytes, lines.length);
}

/** An integer argument: a number literal (call form) or an integer string
 *  (sugar form -- cmdcall argv elements are plain strings, 2.6 rule 2). */
function intArg(v: SauceValue | undefined, name: string): number {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  throw sauceError(
    "type_error",
    `${name} takes an integer argument`,
    `write ${name} N with N a whole number (sugar words are strings; the parser does not coerce)`,
  );
}

/** slice bounds: two integers (`slice 1 120`) or one "a..b" string (the
 *  sugar form the design's examples write, `slice 1..120`). */
function sliceBounds(args: readonly SauceValue[], name: string): [number, number] {
  if (args.length === 1 && typeof args[0] === "string") {
    const m = /^(-?\d+)\.\.(-?\d+)$/.exec(args[0]);
    if (m !== null) return [Number(m[1]), Number(m[2])];
  }
  return [intArg(args[0], name), intArg(args[1], name)];
}