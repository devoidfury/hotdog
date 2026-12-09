// The codemode runner -- the CHILD side of the host<->code bridge.
// Spawned by bridge.ts (fenced or degraded) as `bun <this file>`; speaks
// NDJSON frames on stdio and nothing else: the child holds no authority,
// every capability is a frame round-trip to the host.
//
// NOT a security boundary: the fence is argv, the realm is not. The
// script runs in this realm with ambient globals reachable; containment is
// the OS jail the bridge wraps us in.
//
// The script executes as the body of an async function (AsyncFunction):
// top-level `await` and `return` work. Globals handed in as parameters:
// tools, searchTools, describeTool, text, exit, store, load, callsRemaining,
// console -- plus Bun and Worker, bound to the fence (the Bun runtime ban and
// the Worker ban: see the fence block before the fn construction below).
// `process.getBuiltinModule` is fenced on the process object itself (the
// node-builtin ban: same block, third leg).

import { formatError } from "@core/error.ts";
import { format } from "node:util";
import {
  createFrameDecoder,
  encodeLine,
  parseHostFrame,
  type CallFrame,
  type ChildFrame,
  type DoneFrame,
  type LoadFrame,
  type MetaDescribeFrame,
  type MetaFrame,
  type MetaSearchFrame,
  type OutItem,
  type ResFrame,
  type ResPayload,
  type RunFrame,
  type StoreFrame,
  RUNNER_CAP_EXIT,
} from "./protocol.ts";
import {
  BUN_GATE_ERROR,
  MAX_INNER_CALLS,
  NODE_BUILTIN_GATE_ERROR,
  OUTPUT_STREAM_CAP_BYTES,
  OUTPUT_STREAM_MAX_ITEMS,
  STORE_KEY_MAX_BYTES,
  STORE_VALUE_MAX_BYTES,
  WORKER_GATE_ERROR,
} from "../options.ts";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...init: string[]
) => (...args: unknown[]) => Promise<unknown>;

/**
 * One inert gate stand-in for a banned runtime surface: every property read,
 * call, and construction throws the phrase it was built with -- the same text
 * the bridge's pre-spawn scan answers with -- so a script that reaches the
 * surface through any path fails with something it can act on. Symbols answer
 * undefined: the runtime's own protocol probes (toPrimitive, iterator) must
 * not trip the fence into an opaque throw.
 */
function gateFence(phrase: string): unknown {
  return new Proxy(function () {}, {
    apply: () => {
      throw new Error(phrase);
    },
    construct: () => {
      throw new Error(phrase);
    },
    get: (_target, prop) => {
      if (typeof prop === "symbol") return undefined;
      throw new Error(phrase);
    },
  });
}

/** The Bun fence: bound as the script's `Bun` parameter AND swapped into the
 *  child's Bun namespace for every writable own property. */
const BUN_FENCE = gateFence(BUN_GATE_ERROR);

/** The Worker fence: the same two bindings, because the whole point is that a
 *  script-created realm cannot exist -- inside one, `Bun` is fresh and real. */
const WORKER_FENCE = gateFence(WORKER_GATE_ERROR);

/** The node-builtin fence: one property (`process.getBuiltinModule`), swapped
 *  on the realm's own `process` object -- not a scope binding, because the
 *  door is reached through the object, never a bare name. */
const NODE_BUILTIN_FENCE = gateFence(NODE_BUILTIN_GATE_ERROR);

/** Thrown by exit(); unwinds the script body without failing the run. */
const EXIT_SENTINEL = Symbol("codemode-exit");

interface Pending {
  resolve: (payload: ResPayload) => void;
  reject: (err: Error) => void;
}

/** Display form of one script value for text()/console routing. */
function display(v: unknown): string {
  return typeof v === "string" ? v : format(v);
}

async function main(): Promise<void> {
  const decoder = createFrameDecoder();
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let callsUsed = 0;
  let callsCap = MAX_INNER_CALLS;
  let outBytes = 0;
  let outItems = 0;
  let closed = false;
  let runSeen = false;

  let resolveRun: (frame: RunFrame) => void = () => {};
  const runFrame = new Promise<RunFrame>((res) => {
    resolveRun = res;
  });

  const finish = (frame: DoneFrame): void => {
    if (closed) return;
    closed = true;
    // The fence is not JSON-serializable; a script that nests it in its
    // return value must not take the frame loop down with a stringify throw.
    let line: string;
    try {
      line = encodeLine(frame);
    } catch {
      line = encodeLine({ ...frame, value: "[Bun fence value is not serializable]" });
    }
    process.stdout.write(line);
    // Natural process exit flushes stdout; stdin must not hold the loop open.
    try {
      process.stdin.destroy();
    } catch {
      // already gone
    }
  };

  /** A host frame we cannot trust: report while the pipe still works, then
   *  let the loop drain (stdin is destroyed) and die. */
  const violate = (detail: string): void => {
    finish({ t: "done", ok: false, error: `protocol violation: ${detail}` });
  };

  const writeFrame = (frame: ChildFrame): void => {
    if (closed) return;
    process.stdout.write(encodeLine(frame));
  };

  /** Streamed past the child-side caps: the child enforces -- the host keeps
   *  all output until the script ends, so a chatty script dies from inside
   *  rather than from a host that stopped reading. The exit code tells the
   *  host this was the cap, not a stray death. */
  const capKill = (): never => {
    closed = true;
    process.exit(RUNNER_CAP_EXIT);
    throw new Error("unreachable: process.exit");
  };

  const emitOut = (item: OutItem): void => {
    if (closed) return;
    const line = encodeLine({ t: "out", item });
    outBytes += Buffer.byteLength(line);
    outItems += 1;
    process.stdout.write(line);
    if (outBytes > OUTPUT_STREAM_CAP_BYTES || outItems > OUTPUT_STREAM_MAX_ITEMS) capKill();
  };

  const sendRequest = (
    frame: CallFrame | MetaFrame | StoreFrame | LoadFrame,
  ): Promise<ResPayload> => {
    return new Promise<ResPayload>((resolve, reject) => {
      pending.set(frame.id, { resolve, reject });
      writeFrame(frame);
    });
  };

  const handleRes = (res: ResFrame): void => {
    const entry = pending.get(res.id);
    if (!entry) return; // reply for an id we never had: noise
    pending.delete(res.id);
    if (res.ok) entry.resolve(res.payload);
    else entry.reject(new Error(res.error || "tool call failed"));
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (closed) return;
    let lines: string[];
    try {
      lines = decoder.push(chunk);
    } catch (e) {
      violate(`frame overflow on the host->child stream: ${formatError(e)}`);
      return;
    }
    for (const line of lines) {
      const frame = parseHostFrame(line);
      if (!frame) {
        violate(`malformed frame on the host->child stream: ${line.slice(0, 120)}`);
        return;
      }
      if (frame.t === "res") handleRes(frame);
      else if (frame.t === "run" && !runSeen) {
        runSeen = true;
        resolveRun(frame);
      } else {
        violate(`unexpected host frame: ${frame.t}`);
        return;
      }
    }
  });
  process.stdin.on("error", () => {});
  process.stdout.on("error", () => {});
  process.stdin.on("end", () => {
    // Host gone mid-protocol: leave. (--die-with-parent is the real
    // guarantee; this just avoids lingering on a dead pipe.)
    if (!closed) process.exit(1);
  });

  const run = await runFrame;
  if (run.calls > 0) callsCap = run.calls;

  // Budget observable from the script: calls left against the cap. A call
  // charges at call time (in-flight counts), meta/store/load frames never do;
  // past the cap the floor is 0, never negative.
  const callsRemaining = (): number => Math.max(0, callsCap - callsUsed);

  // One async fn per callable name; shared by the table and by the proxy's
  // answer for names OUTSIDE the table (see below).
  const callName =
    (name: string) =>
    async (args?: unknown): Promise<string> => {
      callsUsed += 1;
      if (callsUsed > callsCap) {
        // The failing attempt never dispatched; caught-and-retried attempts
        // must not fake an over-cap applied count.
        const applied = Math.min(callsUsed - 1, callsCap);
        throw new Error(
          `inner call limit reached (${applied} applied of ${callsCap} per script)`,
        );
      }
      const callFrame: CallFrame = { t: "call", id: nextId++, name, args };
      const payload = await sendRequest(callFrame);
      return payload.hint ? `${payload.output}\n${payload.hint}` : payload.output;
    };

  // The callable table: one fn per name from the run frame, enumerable
  // without a query frame. The name list is built host-side and never
  // contains `codemode` -- the ban is structural, not a runtime check. Null-
  // prototype: a tool literally named `__proto__` (the name regex permits
  // it; MCP servers pass names through) must land as an own key, not set
  // the table's prototype and vanish from enumeration.
  const table: Record<string, (args?: unknown) => Promise<string>> = Object.create(null);
  for (const name of run.names) table[name] = callName(name);

  // Teachable rejection: a name outside the table (a superseded shell door,
  // a typo) still round-trips -- the host guard answers `unknown tool` with
  // a searchTools pointer and journals the refusal, so a bash-habit script
  // gets a catchable, pointing error instead of a realm TypeError naming
  // nothing. Enumeration stays the script's truth: no ownKeys/has traps, so
  // `Object.keys(tools)` and `"x" in tools` list only what dispatch reaches.
  // `then` is the ONE miss that answers undefined, not a rejection leg:
  // Promise adoption (a script returning or awaiting `tools` itself) calls
  // `then` and DISCARDS its return value, so the round-trip rejection would
  // be unobservable and Bun kills the child on the unhandled rejection --
  // an opaque runner death instead of a teachable miss. A tool actually
  // named `then` keeps its own table entry, reachable through Reflect.
  const tools = new Proxy(table, {
    get: (target, key) =>
      typeof key === "string" && key !== "then" && !Object.hasOwn(target, key)
        ? callName(key)
        : Reflect.get(target, key),
  });

  // Discovery globals: meta frames answer with JSON -- searchTools resolves
  // to `{name, description}[]`, describeTool to a param sample or null. The
  // pointer for an unknown describeTool rides the res hint AND the
  // host-recorded digest line; the script-side value is null.
  const metaRequest = (
    base: Omit<MetaSearchFrame, "id"> | Omit<MetaDescribeFrame, "id">,
  ): Promise<ResPayload> => sendRequest({ ...base, id: nextId++ } as MetaFrame);
  const parseMetaJson = (raw: string, what: string): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${what}: unparseable host response`);
    }
  };
  const searchTools = async (query: unknown, limit?: unknown): Promise<unknown> => {
    const p = await metaRequest(
      typeof limit === "number"
        ? { t: "meta", op: "searchTools", query: String(query), limit }
        : { t: "meta", op: "searchTools", query: String(query) },
    );
    return parseMetaJson(p.output, "searchTools");
  };
  const describeTool = async (name: unknown): Promise<unknown> => {
    const p = await metaRequest({ t: "meta", op: "describeTool", name: String(name) });
    return parseMetaJson(p.output, "describeTool");
  };

  // store()/load(): host-backed frames. The child pre-screens
  // JSON-serializability and the per-value size, so a script-side error
  // beats a killed child on an oversized frame; the host re-checks every
  // quota and owns the real authority -- writes commit only on script
  // success, so nothing here is durable until the run ends ok.
  const store = async (key: unknown, value: unknown): Promise<void> => {
    const k = String(key);
    const keyBytes = Buffer.byteLength(k);
    if (keyBytes > STORE_KEY_MAX_BYTES) {
      throw new Error(
        `store: key is ${keyBytes} bytes, over the ${STORE_KEY_MAX_BYTES}-byte key cap`,
      );
    }
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch (e) {
      throw new Error(`store: value is not JSON-serializable: ${formatError(e)}`);
    }
    if (json === undefined) {
      throw new Error("store: value is required -- undefined is not a JSON value");
    }
    const valueBytes = Buffer.byteLength(json);
    const bytes = keyBytes + valueBytes;
    if (bytes > STORE_VALUE_MAX_BYTES) {
      throw new Error(
        `store: entry is ${bytes} bytes (key ${keyBytes} + value ${valueBytes}), ` +
          `over the ${STORE_VALUE_MAX_BYTES}-byte per-value cap`,
      );
    }
    const frame: StoreFrame = { t: "store", id: nextId++, key: k, value };
    await sendRequest(frame);
  };
  const load = async (key: unknown): Promise<unknown> => {
    const frame: LoadFrame = { t: "load", id: nextId++, key: String(key) };
    const payload = await sendRequest(frame);
    return payload.output ? JSON.parse(payload.output) : null;
  };

  const text = (v: unknown): void => {
    emitOut({ kind: "text", text: display(v) });
  };
  const outConsole = {
    log: (...args: unknown[]) => emitOut({ kind: "text", text: format(...args) }),
    info: (...args: unknown[]) => emitOut({ kind: "text", text: format(...args) }),
    warn: (...args: unknown[]) => emitOut({ kind: "text", text: format(...args) }),
    error: (...args: unknown[]) => emitOut({ kind: "text", text: format(...args) }),
    debug: (...args: unknown[]) => emitOut({ kind: "text", text: format(...args) }),
  };
  const exit = (): never => {
    throw EXIT_SENTINEL;
  };

  // ── RUNTIME FENCES (the guarantee behind the bridge's static scan) ──────
  // Two bindings, because the reach paths differ:
  //  1. SCOPE: `Bun` rides in as an AsyncFunction parameter bound to the
  //     fence, so every bare reference in the script body -- and every
  //     direct eval -- resolves to the fence, never the runtime.
  //  2. NAMESPACE: globalThis.Bun itself is non-writable/non-configurable
  //     in Bun (it cannot be replaced or deleted), but its writable own
  //     properties CAN be swapped for the fence -- and that is exactly what
  //     the global-scope paths reach: indirect eval, the Function
  //     constructor, computed globalThis["B"+"un"] lookups. Bun.spawn /
  //     file / write / $ / serve / connect are writable today; the fence
  //     tests pin those names, so a Bun upgrade that locks one of them
  //     fails the suite loudly instead of silently reopening the door.
  // Residual (documented in the README): non-writable properties stay real
  // -- fetch/dns (the unbanned network-adjacent globals), env (mirrors the
  // scrubbed process.env the script can read anyway), plugin/WebView
  // (exotic) -- plus the `main` accessor. The HOST's Bun use (Transpiler,
  // spawn) lives in the parent process and is untouched: this fences the
  // child's realm, which the runner itself never reads Bun from.
  //
  // The Worker fence closes the realm the Bun fence cannot: a script-spawned
  // Worker gets a fresh realm with a fresh, REAL Bun namespace (the fence does
  // not cross realms), so `Worker` goes too -- as a scope parameter (bare
  // refs, direct eval) and as the writable own property of globalThis it is
  // today (indirect eval, Function, computed lookups). Unlike Bun, ONE
  // property carries the whole door, so a runtime that makes it non-writable
  // fails the run closed here instead of shipping a real realm.
  //
  // The node-builtin fence is the third reach path: no scope binding at all,
  // because the door is a property of an object the script already has.
  // `process.getBuiltinModule("node:child_process")` needs no import syntax,
  // so the bridge's gate never sees it; the swap below is the only leg.
  try {
    const ns = Bun as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(ns)) {
      const desc = Object.getOwnPropertyDescriptor(ns, name);
      if (desc && "value" in desc && desc.writable) ns[name] = BUN_FENCE;
    }
    const worker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    if (!worker || !("value" in worker) || !worker.writable) {
      throw new Error("globalThis.Worker is not a writable own property");
    }
    (globalThis as Record<string, unknown>).Worker = WORKER_FENCE;
    // The node-builtin door, fenced on the object rather than in a scope:
    // `process.getBuiltinModule` hands a script the real loader for every
    // builtin -- worker_threads, child_process, vm -- with no import syntax
    // for the bridge's gate to see. In Bun today it is an OWN writable data
    // property (nothing on the prototype chain, no second reference on
    // `process`), so the swap is the whole fence: the member read, indirect
    // eval, the Function constructor, and a computed
    // `process["getBuiltin" + "Module"]` lookup all land on it. The same
    // fail-closed rule as Worker: if a Bun release turns it into an accessor
    // or moves it onto the prototype, this swap would no longer cover the
    // door, so the run dies instead of shipping the loader.
    const builtin = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
    if (!builtin || !("value" in builtin) || !builtin.writable) {
      throw new Error("process.getBuiltinModule is not a writable own property");
    }
    (process as unknown as Record<string, unknown>).getBuiltinModule = NODE_BUILTIN_FENCE;
  } catch (e) {
    finish({
      t: "done",
      ok: false,
      error: `codemode runner: runtime fence could not be installed: ${formatError(e)}`,
    });
    return;
  }

  let done: DoneFrame;
  try {
    const fn = new AsyncFunction(
      "tools",
      "searchTools",
      "describeTool",
      "text",
      "exit",
      "store",
      "load",
      "callsRemaining",
      "console",
      "Bun",
      "Worker",
      run.src,
    );
    const value = await fn(
      tools,
      searchTools,
      describeTool,
      text,
      exit,
      store,
      load,
      callsRemaining,
      outConsole,
      BUN_FENCE,
      WORKER_FENCE,
    );
    // The fence itself is not a return value: a script that hands it back
    // reports null -- the inert object carries nothing to record.
    done = {
      t: "done",
      ok: true,
      value:
        value === undefined || value === BUN_FENCE || value === WORKER_FENCE ? null : value,
    };
  } catch (e) {
    done =
      e === EXIT_SENTINEL
        ? { t: "done", ok: true, value: null }
        : { t: "done", ok: false, error: formatError(e) };
  }
  finish(done);
}

if (import.meta.main) {
  main().catch(() => process.exit(2));
}
