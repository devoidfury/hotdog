/**
 * Workflow artifact module — pure: parse, validate, render. No execution, no
 * I/O, no fleet access.
 *
 * A workflow is a versioned YAML graph of worker nodes. The manager's designed
 * graphs pass through the exact same `parseWorkflow` as hand-authored files;
 * the returned errors are repair-worthy so the model can fix and resubmit.
 */

import { YAML } from "bun";
import { resolveModelGroup } from "@core/session/model-resolver.ts";

/** Resolution defaults for WorkflowLimits. hardMaxNodes and maxAttempts are
 *  absolute ceilings a workflow may not raise; they live here, not in the
 *  configSchema (extension.json owns only maxNodes / maxRuntimeMins).
 *  Consumers resolve overrides through resolveWorkflowLimits(). */
const DEFAULT_WORKFLOW_LIMITS = {
  maxNodes: 8,
  hardMaxNodes: 32,
  maxAttempts: 3,
  maxRuntimeMins: 60,
};

/**
 * Normalize override fragments into a complete WorkflowLimits (later
 * fragments win; unset fields take this module's defaults). Callers pass
 * the resolved-config fragment (workflows.maxNodes / workflows.maxRuntimeMins
 * -- the only schema-owned limit keys) and optionally narrower fragments;
 * the non-raisable ceilings (hardMaxNodes, maxAttempts) ride along from
 * DEFAULT_WORKFLOW_LIMITS, so a hand-built block never runs without them
 * (house rule: components receive resolved values, never code-side merges of
 * an imported constant).
 */
export function resolveWorkflowLimits(
  ...overrides: readonly (Partial<WorkflowLimits> | undefined)[]
): WorkflowLimits {
  const limits: WorkflowLimits = { ...DEFAULT_WORKFLOW_LIMITS };
  for (const override of overrides) {
    if (override) Object.assign(limits, override);
  }
  return limits;
}

export const WORKFLOW_SCHEMA_VERSION = 1;

export interface WorkflowLimits {
  /** Soft cap: exceeding it warns. Overridable by config and by the workflow. */
  maxNodes: number;
  /** Hard ceiling on node count; a workflow may not raise it. */
  hardMaxNodes: number;
  /** Hard ceiling on accept.maxAttempts. */
  maxAttempts: number;
  /** Default per-node runtime cap, minutes. */
  maxRuntimeMins: number;
}

export interface NodeRequirements {
  ctx?: number;
  vision?: boolean;
  toolCalls?: boolean;
  toolDifficulty?: number;
}

export interface AcceptSpec {
  /** Relative paths the node must leave in the run dir, checked fresh. */
  files: string[];
  /** Node id used as a verdict gate after this node's files pass. */
  judge?: string;
  retryOn: ("fail" | "reject")[];
  maxAttempts: number;
}

export interface WorkflowNode {
  id: string;
  description?: string;
  profile?: string;
  requires?: NodeRequirements;
  pin?: { provider?: string; model?: string };
  /** Declared model-group fanout (config modelGroups): any member with a free lane. Mutually exclusive with pin. */
  group?: string;
  dependsOn: string[];
  /** key -> "nodes.<id>[.<field>]" data reference (braces stripped). */
  inputs: Record<string, string>;
  accept: AcceptSpec;
  maxRuntimeMins?: number;
}

export interface Workflow {
  version: number;
  name: string;
  description: string;
  limits: { maxNodes: number; maxRuntimeMins?: number };
  nodes: WorkflowNode[];
}

export interface ParseResult {
  /** Non-null only when `errors` is empty. */
  workflow: Workflow | null;
  errors: string[];
  warnings: string[];
}

export const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
// Group names are config modelGroups keys: accept kebab/camel/snake spellings;
// declared-name resolution (when modelGroups is passed) is what rejects unknowns.
const GROUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// "nodes.<id>" or "nodes.<id>.<field.path>" — a pure reference, no prose.
const DATA_REF_RE = /^nodes\.([a-z0-9][a-z0-9-]*)((?:\.[A-Za-z0-9_-]+)*)$/;
// "{{params.<id>}}" — a param reference inside any string value.
export const PARAM_REF_RE = /\{\{params\.([a-z0-9][a-z0-9-]*)\}\}/g;
const RETRY_ON = new Set(["fail", "reject"]);

const TOP_KEYS = new Set(["version", "name", "description", "limits", "nodes", "params"]);
const NODE_KEYS = new Set([
  "id", "description", "profile", "requires", "pin", "group",
  "dependsOn", "inputs", "accept", "maxRuntimeMins",
]);
const REQUIRES_KEYS = new Set(["ctx", "vision", "toolCalls", "toolDifficulty"]);
const PIN_KEYS = new Set(["provider", "model"]);
const ACCEPT_KEYS = new Set(["files", "judge", "retryOn", "maxAttempts"]);
const LIMITS_KEYS = new Set(["maxNodes", "maxRuntimeMins"]);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Collect unknown keys as errors — typos in a designed graph must fail loud. */
function checkKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
  errors: string[],
): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) errors.push(`${where}: unknown key '${k}'`);
  }
}

function parseWorkflowObject(
  root: Record<string, unknown>,
  limits: WorkflowLimits,
  modelGroups?: Record<string, string[]>,
): { workflow: Workflow | null; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  checkKeys(root, TOP_KEYS, "workflow", errors);

  if (root.version !== WORKFLOW_SCHEMA_VERSION) {
    errors.push(
      `workflow: version must be ${WORKFLOW_SCHEMA_VERSION}, got ${JSON.stringify(root.version)}`,
    );
  }
  const name = root.name;
  if (typeof name !== "string" || !ID_RE.test(name)) {
    errors.push(`workflow: 'name' must match ${ID_RE}`);
  }
  const description = root.description;
  if (typeof description !== "string" || description.trim() === "") {
    errors.push("workflow: 'description' must be a non-empty string");
  }

  let softMaxNodes = limits.maxNodes;
  let maxRuntimeMins: number | undefined;
  if (root.limits !== undefined) {
    if (!isObj(root.limits)) {
      errors.push("workflow: 'limits' must be a mapping");
    } else {
      checkKeys(root.limits, LIMITS_KEYS, "workflow.limits", errors);
      const mn = root.limits.maxNodes;
      if (mn !== undefined) {
        if (typeof mn !== "number" || !Number.isInteger(mn) || mn < 1) {
          errors.push("workflow.limits: 'maxNodes' must be a positive integer");
        } else if (mn > limits.hardMaxNodes) {
          errors.push(
            `workflow.limits: 'maxNodes' ${mn} exceeds hard ceiling ${limits.hardMaxNodes}`,
          );
        } else {
          softMaxNodes = mn;
        }
      }
      const rt = root.limits.maxRuntimeMins;
      if (rt !== undefined) {
        if (typeof rt !== "number" || !Number.isInteger(rt) || rt < 1) {
          errors.push("workflow.limits: 'maxRuntimeMins' must be a positive integer");
        } else {
          maxRuntimeMins = rt;
        }
      }
    }
  }

  if (!Array.isArray(root.nodes) || root.nodes.length === 0) {
    errors.push("workflow: 'nodes' must be a non-empty array");
    return { workflow: null, errors, warnings };
  }
  if (root.nodes.length > limits.hardMaxNodes) {
    errors.push(
      `workflow: ${root.nodes.length} nodes exceeds hard ceiling ${limits.hardMaxNodes}`,
    );
  } else if (root.nodes.length > softMaxNodes) {
    warnings.push(
      `workflow: ${root.nodes.length} nodes exceeds soft cap ${softMaxNodes} (configurable via limits.maxNodes)`,
    );
  }

  const nodes: WorkflowNode[] = [];
  const seen = new Set<string>();
  root.nodes.forEach((raw, i) => {
    const where = `node[${i}]${isObj(raw) && typeof raw.id === "string" ? ` '${raw.id}'` : ""}`;
    if (!isObj(raw)) {
      errors.push(`${where}: must be a mapping`);
      return;
    }
    checkKeys(raw, NODE_KEYS, where, errors);

    const id = raw.id;
    if (typeof id !== "string" || !ID_RE.test(id)) {
      errors.push(`${where}: 'id' must match ${ID_RE}`);
      return; // unaddressable node — every later rule needs a usable id
    }
    if (seen.has(id)) {
      errors.push(`${where}: duplicate id '${id}'`);
      return;
    }
    seen.add(id);

    const node: WorkflowNode = { id, dependsOn: [], inputs: {}, accept: defaultAccept() };
    for (const key of ["description", "profile"] as const) {
      const v = raw[key];
      if (v !== undefined) {
        if (typeof v !== "string" || v.trim() === "") {
          errors.push(`${where}: '${key}' must be a non-empty string`);
        } else {
          node[key] = v;
        }
      }
    }

    if (raw.requires !== undefined) {
      if (!isObj(raw.requires)) {
        errors.push(`${where}: 'requires' must be a mapping`);
      } else {
        checkKeys(raw.requires, REQUIRES_KEYS, `${where}.requires`, errors);
        const req: NodeRequirements = {};
        const ctx = raw.requires.ctx;
        if (ctx !== undefined) {
          if (typeof ctx !== "number" || !Number.isInteger(ctx) || ctx < 1) {
            errors.push(`${where}.requires: 'ctx' must be a positive integer`);
          } else req.ctx = ctx;
        }
        for (const key of ["vision", "toolCalls"] as const) {
          const v = raw.requires[key];
          if (v !== undefined) {
            if (typeof v !== "boolean") {
              errors.push(`${where}.requires: '${key}' must be a boolean`);
            } else if (v) req[key] = true; // false == "no requirement"
          }
        }
        const td = raw.requires.toolDifficulty;
        if (td !== undefined) {
          if (typeof td !== "number" || !Number.isInteger(td) || td < 1 || td > 5) {
            errors.push(`${where}.requires: 'toolDifficulty' must be an integer 1-5`);
          } else req.toolDifficulty = td;
        }
        node.requires = req;
      }
    }

    if (raw.pin !== undefined) {
      if (!isObj(raw.pin)) {
        errors.push(`${where}: 'pin' must be a mapping`);
      } else {
        checkKeys(raw.pin, PIN_KEYS, `${where}.pin`, errors);
        const pin: { provider?: string; model?: string } = {};
        for (const key of ["provider", "model"] as const) {
          const v = raw.pin[key];
          if (v !== undefined) {
            if (typeof v !== "string" || v.trim() === "") {
              errors.push(`${where}.pin: '${key}' must be a non-empty string`);
            } else pin[key] = v;
          }
        }
        node.pin = pin;
      }
    }

    if (raw.group !== undefined) {
      const g = raw.group;
      if (typeof g !== "string" || !GROUP_NAME_RE.test(g)) {
        errors.push(`${where}: 'group' must be a model-group name`);
      } else if (raw.pin !== undefined) {
        errors.push(`${where}: 'pin' and 'group' are mutually exclusive`);
      } else if (modelGroups) {
        const resolved = resolveModelGroup(g, modelGroups);
        if (!resolved) {
          const known = Object.keys(modelGroups);
          errors.push(
            `${where}: unknown model group '${g}'${known.length ? ` (known: ${known.join(", ")})` : " (config modelGroups is empty)"}`,
          );
        } else {
          node.group = resolved;
        }
      } else {
        node.group = g;
      }
    }

    if (raw.dependsOn !== undefined) {
      if (!Array.isArray(raw.dependsOn) || raw.dependsOn.some((d) => typeof d !== "string")) {
        errors.push(`${where}: 'dependsOn' must be an array of node ids`);
      } else {
        node.dependsOn = raw.dependsOn as string[];
      }
    }

    if (raw.inputs !== undefined) {
      if (!isObj(raw.inputs)) {
        errors.push(`${where}: 'inputs' must be a mapping`);
      } else {
        for (const [key, val] of Object.entries(raw.inputs)) {
          if (!ID_RE.test(key)) {
            errors.push(`${where}.inputs: key '${key}' must match ${ID_RE}`);
            continue;
          }
          // Authors may wrap refs in {{ }}; strip before validating shape.
          const body =
            typeof val === "string"
              ? val.replace(/^\{\{|\}\}$/g, "").trim()
              : (val as unknown);
          if (typeof body !== "string" || !DATA_REF_RE.test(body)) {
            errors.push(
              `${where}.inputs: '${key}' must be a reference like {{nodes.<id>}} or {{nodes.<id>.<field>}}`,
            );
            continue;
          }
          node.inputs[key] = body;
        }
      }
    }

    if (raw.accept !== undefined) {
      if (!isObj(raw.accept)) {
        errors.push(`${where}: 'accept' must be a mapping`);
      } else {
        checkKeys(raw.accept, ACCEPT_KEYS, `${where}.accept`, errors);
        const acc: AcceptSpec = defaultAccept();
        if (raw.accept.files !== undefined) {
          const files = raw.accept.files;
          if (!Array.isArray(files) || files.some((f) => typeof f !== "string")) {
            errors.push(`${where}.accept: 'files' must be an array of paths`);
          } else {
            for (const f of files as string[]) {
              if (f.startsWith("/") || f.split("/").includes("..")) {
                errors.push(
                  `${where}.accept: file '${f}' must be a relative path inside the run dir`,
                );
              }
            }
            acc.files = files as string[];
          }
        }
        const judge = raw.accept.judge;
        if (judge !== undefined) {
          if (typeof judge !== "string" || !ID_RE.test(judge)) {
            errors.push(`${where}.accept: 'judge' must be a node id`);
          } else acc.judge = judge;
        }
        if (raw.accept.retryOn !== undefined) {
          const ro = raw.accept.retryOn;
          if (!Array.isArray(ro) || ro.some((r) => typeof r !== "string" || !RETRY_ON.has(r))) {
            errors.push(`${where}.accept: 'retryOn' must be an array of 'fail' / 'reject'`);
          } else {
            acc.retryOn = ro as AcceptSpec["retryOn"];
          }
        }
        const ma = raw.accept.maxAttempts;
        if (ma !== undefined) {
          if (typeof ma !== "number" || !Number.isInteger(ma) || ma < 1 || ma > limits.maxAttempts) {
            errors.push(`${where}.accept: 'maxAttempts' must be an integer 1-${limits.maxAttempts}`);
          } else acc.maxAttempts = ma;
        }
        node.accept = acc;
      }
    }

    const mrt = raw.maxRuntimeMins;
    if (mrt !== undefined) {
      if (typeof mrt !== "number" || !Number.isInteger(mrt) || mrt < 1) {
        errors.push(`${where}: 'maxRuntimeMins' must be a positive integer`);
      } else {
        node.maxRuntimeMins = mrt;
      }
    }

    nodes.push(node);
  });

  if (errors.length > 0) return { workflow: null, errors, warnings };

  // --- cross-node pass: references, combined-edge cycles, judge placement ---
  const ids = new Set(nodes.map((n) => n.id));

  // Combined ordering edges: dependsOn + data refs (data implies ordering).
  const upstream = new Map<string, Set<string>>(); // node -> its dependency ids
  for (const n of nodes) upstream.set(n.id, new Set(n.dependsOn));
  for (const n of nodes) {
    for (const [key, ref] of Object.entries(n.inputs)) {
      // refs are stored only after matching DATA_REF_RE, so exec always hits
      const target = DATA_REF_RE.exec(ref)?.[1] ?? "";
      if (target === n.id) {
        errors.push(`node '${n.id}': input '${key}' references itself`);
      } else if (!ids.has(target)) {
        errors.push(`node '${n.id}': input '${key}' references unknown node '${target}'`);
      } else {
        upstream.get(n.id)!.add(target);
      }
    }
  }
  for (const n of nodes) {
    for (const d of n.dependsOn) {
      if (d === n.id) errors.push(`node '${n.id}': dependsOn itself`);
      else if (!ids.has(d)) errors.push(`node '${n.id}': dependsOn unknown node '${d}'`);
    }
  }
  if (errors.length > 0) return { workflow: null, errors, warnings };

  const cycle = findCycle(nodes.map((n) => n.id), upstream);
  if (cycle) {
    errors.push(`cycle: ${cycle.join(" -> ")}`);
    return { workflow: null, errors, warnings };
  }

  for (const n of nodes) {
    const judge = n.accept.judge;
    if (!judge) continue;
    if (judge === n.id) {
      errors.push(`node '${n.id}': accept.judge cannot be itself`);
    } else if (!ids.has(judge)) {
      errors.push(`node '${n.id}': accept.judge references unknown node '${judge}'`);
    } else if (!ancestorsOf(judge, upstream).has(n.id)) {
      errors.push(
        `node '${n.id}': judge '${judge}' must depend (transitively) on the node it gates`,
      );
    }
  }

  // Engine gate semantics: the judge runs *before* the gated node settles
  // (its verdict decides acceptance). So a judge may gate exactly one node,
  // and no other upstream of the judge may itself wait on the gated node --
  // it would never finish while the gate is open (deadlock).
  const judgeOwners = new Map<string, string>(); // judge id -> gated node id
  // Multi-gate and nested judges break the one-owner wait model below; they
  // are rejected here, and the general wait-for cycle check skips them rather
  // than inventing semantics for an already-invalid graph.
  let ambiguousGates = false;
  for (const n of nodes) {
    const j = n.accept.judge;
    if (!j || !ids.has(j) || j === n.id) continue;
    const prev = judgeOwners.get(j);
    if (prev && prev !== n.id) {
      errors.push(`judge '${j}' gates multiple nodes ('${prev}' and '${n.id}'); a judge gates exactly one`);
      ambiguousGates = true;
    } else {
      judgeOwners.set(j, n.id);
    }
  }
  for (const [judge, gated] of judgeOwners) {
    for (const anc of ancestorsOf(judge, upstream)) {
      if (anc === gated) continue;
      if (ancestorsOf(anc, upstream).has(gated)) {
        errors.push(
          `node '${gated}': judge '${judge}' has upstream dependency '${anc}' that depends on the gated node; the judge gate would deadlock`,
        );
      }
    }
  }
  // A judge that is itself gated (declares its own accept.judge) is never
  // driven: a gate owner's #runJudge evaluates only the judge's own gate and
  // returns the verdict value, and a judge never runs its own #runNode (it is
  // gated off there). The inner judge would never terminate, so any node that
  // depends on it awaits forever and run() hangs. Reject at validation.
  for (const n of nodes) {
    if (!judgeOwners.has(n.id)) continue; // n is someone's judge
    if (n.accept.judge) {
      errors.push(
        `node '${n.id}': a judge may not itself be gated (accept.judge '${n.accept.judge}')`,
      );
      ambiguousGates = true;
    }
  }

  // General wait-for cycle check, mirroring the engine's real waits: every
  // node waits for its deps (dependsOn + data refs, engine #runNode), a gated
  // producer additionally waits for its judge's verdict (#runJudge is
  // inline-awaited before settling), and a judge waits for its deps minus the
  // gated owner (#runJudge's owner filter -- the owner settles only after the
  // verdict lands, so that edge never waits back). A cycle in this graph can
  // never resolve: each node holds up one of its own waits. The plain-cycle
  // check above cannot see these (a judge's owner edge drops out of the
  // wait-for graph, so cross-judge cycles leave no dependsOn cycle).
  if (!ambiguousGates) {
    const waitFor = new Map<string, Set<string>>();
    for (const n of nodes) waitFor.set(n.id, new Set(upstream.get(n.id)));
    for (const [judge, gated] of judgeOwners) {
      waitFor.get(gated)!.add(judge);
      waitFor.get(judge)!.delete(gated);
    }
    const gateCycle = findCycle(nodes.map((n) => n.id), waitFor);
    if (gateCycle) {
      // Judges are labeled so the message reads as the wait chain it is: a
      // manager sees which declared dependsOn edge closes the loop.
      const label = (id: string) => (judgeOwners.has(id) ? `judge ${id}` : id);
      errors.push(
        `deadlock cycle: ${gateCycle.map(label).join(" -> ")}; each node waits for the next ` +
          `(a gated node also waits for its judge's verdict), so the run can never make progress`,
      );
    }
  }
  if (errors.length > 0) return { workflow: null, errors, warnings };

  return {
    workflow: {
      version: WORKFLOW_SCHEMA_VERSION,
      name: name as string,
      description: description as string,
      limits: { maxNodes: softMaxNodes, ...(maxRuntimeMins !== undefined ? { maxRuntimeMins } : {}) },
      nodes,
    },
    errors,
    warnings,
  };
}

function defaultAccept(): AcceptSpec {
  return { files: [], retryOn: ["fail", "reject"], maxAttempts: 1 };
}

/** Kahn's algorithm; ties broken by declaration order for determinism.
 *  Returns null when acyclic, else one concrete cycle path (a -> b -> a). */
function findCycle(ids: string[], upstream: Map<string, Set<string>>): string[] | null {
  const remaining = new Map<string, Set<string>>();
  const downstream = new Map<string, string[]>();
  for (const id of ids) {
    remaining.set(id, new Set(upstream.get(id)!));
    downstream.set(id, []);
  }
  for (const [id, deps] of remaining) {
    for (const d of deps) downstream.get(d)!.push(id);
  }
  const queue = ids.filter((id) => remaining.get(id)!.size === 0);
  let solved = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    remaining.delete(id); // solved nodes must not pollute the cycle remainder
    solved++;
    for (const next of downstream.get(id)!) {
      const deps = remaining.get(next)!;
      deps.delete(id);
      if (deps.size === 0) {
        remaining.delete(next);
        queue.push(next);
      }
    }
  }
  if (solved === ids.length) return null;

  // Extract one concrete cycle from the tangled remainder via DFS.
  const tangle = new Set(remaining.keys());
  const stack: string[] = [];
  const onStack = new Set<string>();
  const visited = new Set<string>();
  let cycle: string[] | null = null;
  const dfs = (id: string): boolean => {
    stack.push(id);
    onStack.add(id);
    for (const d of remaining.get(id) ?? upstream.get(id) ?? []) {
      if (!tangle.has(d)) continue;
      if (onStack.has(d)) {
        cycle = [...stack.slice(stack.indexOf(d)), d];
        return true;
      }
      if (!visited.has(d) && dfs(d)) return true;
    }
    stack.pop();
    onStack.delete(id);
    visited.add(id);
    return false;
  };
  for (const id of tangle) {
    if (!visited.has(id) && dfs(id)) break;
  }
  return cycle ?? ["?"];
}

/** All strict ancestors of `start` (transitive upstream closure). */
function ancestorsOf(start: string, upstream: Map<string, Set<string>>): Set<string> {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    for (const d of upstream.get(queue.shift()!) ?? []) {
      if (!seen.has(d)) {
        seen.add(d);
        queue.push(d);
      }
    }
  }
  return seen;
}

/** Parse a declared `params:` block into id -> default (null = required, no default) */
function declaredParams(raw: unknown, errors: string[]): Map<string, string | null> {
  const declared = new Map<string, string | null>();
  if (raw === undefined) return declared;
  if (!isObj(raw)) {
    errors.push("workflow: 'params' must be a mapping");
    return declared;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!ID_RE.test(k)) {
      errors.push(`workflow.params: key '${k}' must match ${ID_RE}`);
    } else if (v === null || v === undefined) {
      declared.set(k, null);
    } else if (typeof v === "string") {
      declared.set(k, v);
    } else {
      errors.push(`workflow.params: '${k}' must be a string or null (required)`);
    }
  }
  return declared;
}

/**
 * Replace `{{params.<id>}}` refs in every string VALUE (keys are never touched), returning copies.
 * Refs to undeclared ids throws (typo catch); declared-but-valueless refs keep their literal text in
 * lenient mode and error in strict mode.
 */
function substituteParams(
  v: unknown,
  declared: Map<string, string | null>,
  values: Map<string, string>,
  strict: boolean,
  errors: string[],
): unknown {
  if (typeof v === "string") {
    return v.replace(PARAM_REF_RE, (whole: string, id: string) => {
      if (!declared.has(id)) {
        errors.push(`unknown param '${id}'`);
        return whole;
      }
      const val = values.get(id);
      if (val !== undefined) return val;
      if (strict) errors.push(`param '${id}' has no value`);
      return whole;
    });
  }
  if (Array.isArray(v)) return v.map((x) => substituteParams(x, declared, values, strict, errors));
  if (isObj(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = substituteParams(val, declared, values, strict, errors);
    return out;
  }
  return v;
}

/**
 * Parse and validate a `.workflow.yaml` document. Never throws on bad input.
 * `opts.params` (a caller-supplied id -> value map) activates STRICT param substitution:
 * every referenced param must have a value and every supplied key must be declared.
 * Without it (validate/render/listing) substitution is lenient: unresolved refs keep their literal text.
 * Substitution runs on the YAML-parsed tree; values can not inject YAML structure.
 * `opts.modelGroups` (the resolved config modelGroups) enables declared-name
 * resolution of each node's `group`: an unknown group fails here, not at spawn.
 * Without it the group field is shape-checked only (kebab/camel/snake id).
 */
export function parseWorkflow(
  text: string,
  opts: {
    limits?: Partial<WorkflowLimits>;
    params?: Record<string, string>;
    modelGroups?: Record<string, string[]>;
  } = {},
): ParseResult {
  const limits: WorkflowLimits = { ...DEFAULT_WORKFLOW_LIMITS, ...opts.limits };
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (e) {
    return { workflow: null, errors: [`yaml: ${e instanceof Error ? e.message : String(e)}`], warnings: [] };
  }
  if (!isObj(parsed)) {
    return { workflow: null, errors: ["workflow: document must be a mapping"], warnings: [] };
  }

  const strict = opts.params !== undefined;
  const paramErrors: string[] = [];
  const declared = declaredParams(parsed.params, paramErrors);
  const values = new Map<string, string>();
  for (const [k, v] of declared) if (v !== null) values.set(k, v);
  if (strict) {
    for (const [k, v] of Object.entries(opts.params!)) {
      if (!declared.has(k)) {
        paramErrors.push(`args: '${k}' is not a declared param`);
      } else {
        values.set(k, v);
      }
    }
  }
  const tree = substituteParams(parsed, declared, values, strict, paramErrors);
  const r = parseWorkflowObject(tree as Record<string, unknown>, limits, opts.modelGroups);
  if (paramErrors.length > 0) {
    return { workflow: null, errors: [...paramErrors, ...r.errors], warnings: r.warnings };
  }
  return r;
}

/** Combined ordering deps of a node: dependsOn + every data-reference upstream (declaration order). */
export function nodeDeps(n: WorkflowNode): string[] {
  const deps = new Set(n.dependsOn);
  for (const ref of Object.values(n.inputs)) {
    const t = DATA_REF_RE.exec(ref)?.[1];
    if (t) deps.add(t);
  }
  return [...deps];
}

/** Topological execution order (declaration order among ready ties).
 *  Assumes an already-validated workflow. */
export function topoOrder(wf: Workflow): string[] {
  const upstream = new Map<string, Set<string>>();
  for (const n of wf.nodes) upstream.set(n.id, new Set(nodeDeps(n)));
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (order.length < wf.nodes.length && progressed) {
    progressed = false;
    for (const n of wf.nodes) {
      if (done.has(n.id)) continue;
      if ([...upstream.get(n.id)!].every((d) => done.has(d))) {
        order.push(n.id);
        done.add(n.id);
        progressed = true;
      }
    }
  }
  return order; // length === nodes.length for validated graphs
}

/** Deterministic plain-text rendering, byte-identical for identical inputs.
 *  For humans in `hotdog workflow render` and for the manager's eyes.
 *  `showRuntimeTimeouts` (default true) drops the runtime-cap lines when the
 *  workflows.enableRuntimeTimeouts toggle is off, so nobody tunes a cap that
 *  will never fire. */
export function renderWorkflow(
  wf: Workflow,
  opts: { showRuntimeTimeouts?: boolean } = {},
): string {
  const showRuntime = opts.showRuntimeTimeouts !== false;
  const byId = new Map(wf.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];
  lines.push(`workflow ${wf.name} (v${wf.version})`);
  lines.push(`  ${wf.description}`);
  const limitsBits = [`maxNodes ${wf.limits.maxNodes}`];
  if (showRuntime) {
    limitsBits.push(
      `maxRuntime default ${wf.limits.maxRuntimeMins ?? DEFAULT_WORKFLOW_LIMITS.maxRuntimeMins}m`,
    );
  }
  lines.push(`  limits: ${limitsBits.join(", ")}`);
  lines.push("");
  lines.push("nodes (execution order):");
  topoOrder(wf).forEach((id, i) => {
    const n = byId.get(id)!;
    lines.push(`  ${i + 1}. ${id}${n.profile ? ` [profile=${n.profile}]` : ""}`);
    if (n.description) lines.push(`     ${n.description}`);
    const reqs: string[] = [];
    if (n.requires?.ctx) reqs.push(`ctx>=${n.requires.ctx}`);
    if (n.requires?.vision) reqs.push("vision");
    if (n.requires?.toolCalls) reqs.push("tool-calls");
    if (n.requires?.toolDifficulty) reqs.push(`tool-difficulty>=${n.requires.toolDifficulty}`);
    if (reqs.length) lines.push(`     requires: ${reqs.join(", ")}`);
    if (n.pin && (n.pin.provider || n.pin.model)) {
      lines.push(`     pin: ${n.pin.provider ? `${n.pin.provider}/` : ""}${n.pin.model ?? ""}`);
    }
    if (n.group) lines.push(`     group: ${n.group}`);
    if (n.dependsOn.length) lines.push(`     depends: ${n.dependsOn.join(", ")}`);
    for (const [key, ref] of Object.entries(n.inputs)) {
      lines.push(`     input ${key} <- ${ref}`);
    }
    const acc: string[] = [];
    acc.push(n.accept.files.length ? `${n.accept.files.length} file(s)` : "verdict only");
    if (n.accept.judge) acc.push(`judge=${n.accept.judge}`);
    acc.push(
      n.accept.maxAttempts > 1
        ? `attempts=${n.accept.maxAttempts} retry-on ${n.accept.retryOn.join("|")}`
        : "attempts=1",
    );
    lines.push(`     accept: ${acc.join(", ")}`);
    if (showRuntime && n.maxRuntimeMins) lines.push(`     max-runtime: ${n.maxRuntimeMins}m`);
  });
  const dataEdges: string[] = [];
  for (const n of wf.nodes) {
    for (const [key, ref] of Object.entries(n.inputs)) {
      dataEdges.push(`  ${n.id}.${key} <- ${ref}`);
    }
  }
  if (dataEdges.length) {
    lines.push("");
    lines.push("data edges:");
    lines.push(...dataEdges);
  }
  return lines.join("\n") + "\n";
}
