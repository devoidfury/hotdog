/**
 * Lightweight JSON Schema (draft 2020-12) validation.
 *
 * Standalone, reusable validator supporting: type, enum, const,
 * minLength/maxLength, minimum/maximum, exclusiveMinimum/maximum,
 * required, properties, additionalProperties, items (arrays),
 * minItems/maxItems, pattern (regex), and default (skip validation).
 *
 * Everything else is silently ignored (the lightweight posture, pinned by
 * tests/utils/json-schema-fuzz.test.ts). A caller that treats validation as a
 * hard contract -- `--json-schema` -- refuses such schemas up front through
 * findUnsupportedSchemaKeywords() instead of certifying them.
 */

import { logger } from "./logger.ts";

type TypeCheckFn = (v: unknown) => boolean;

const TYPE_CHECKS: Record<string, TypeCheckFn> = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && !Number.isNaN(v),
  integer: (v) => typeof v === "number" && Number.isInteger(v) && !Number.isNaN(v),
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
  null: (v) => v === null,
};

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Deep-ish equality via canonical JSON; used for default/const comparison. */
function matchesDefault(value: unknown, defaultValue: unknown): boolean {
  try {
    return JSON.stringify(value) === JSON.stringify(defaultValue);
  } catch {
    return false;
  }
}

/** Validate a value against a schema node; returns error strings (empty = valid). */
export function validate(value: unknown, schema: unknown, path: string = ""): string[] {
  const errors: string[] = [];

  if (!schema || typeof schema !== "object") return errors;

  const schemaObj = schema as Record<string, unknown>;

  if (schemaObj.default !== undefined && matchesDefault(value, schemaObj.default)) {
    return errors;
  }

  if (schemaObj.const !== undefined) {
    if (!matchesDefault(value, schemaObj.const)) {
      errors.push(`${path || "root"}: must be ${JSON.stringify(schemaObj.const)}`);
    }
    return errors;
  }

  if (schemaObj.enum !== undefined && Array.isArray(schemaObj.enum)) {
    const matches = schemaObj.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value));
    if (!matches) {
      errors.push(
        `${path || "root"}: value ${JSON.stringify(value)} not in enum [${schemaObj.enum.map((e: unknown) => JSON.stringify(e)).join(", ")}]`,
      );
    }
  }

  if (schemaObj.type !== undefined) {
    const typeStr = schemaObj.type as string;
    const checkFn = TYPE_CHECKS[typeStr];
    if (checkFn && !checkFn(value)) {
      errors.push(`${path || "root"}: expected ${typeStr}, got ${typeName(value)}`);
      return errors; // No point checking further constraints on wrong type
    }
  }

  if (typeof value === "string") {
    if (schemaObj.minLength !== undefined && value.length < (schemaObj.minLength as number)) {
      errors.push(
        `${path || "root"}: string length ${value.length} is less than minimum ${schemaObj.minLength}`,
      );
    }
    if (schemaObj.maxLength !== undefined && value.length > (schemaObj.maxLength as number)) {
      errors.push(`${path || "root"}: string length ${value.length} exceeds maximum ${schemaObj.maxLength}`);
    }
    if (schemaObj.pattern !== undefined) {
      let regex: RegExp | null = null;
      try {
        regex = new RegExp(schemaObj.pattern as string);
      } catch {
        // Invalid pattern source: fail closed -- a pattern that cannot be evaluated cannot certify validity.
        errors.push(`${path || "root"}: invalid pattern regex ${JSON.stringify(String(schemaObj.pattern))}`);
      }
      if (regex !== null && !regex.test(value)) {
        errors.push(`${path || "root"}: must match pattern "${schemaObj.pattern}"`);
      }
    }
  }

  if (typeof value === "number") {
    if (schemaObj.minimum !== undefined && value < (schemaObj.minimum as number)) {
      errors.push(`${path || "root"}: value ${value} is less than minimum ${schemaObj.minimum}`);
    }
    if (schemaObj.maximum !== undefined && value > (schemaObj.maximum as number)) {
      errors.push(`${path || "root"}: value ${value} exceeds maximum ${schemaObj.maximum}`);
    }
    if (schemaObj.exclusiveMinimum !== undefined && value <= (schemaObj.exclusiveMinimum as number)) {
      errors.push(`${path || "root"}: value ${value} must be greater than ${schemaObj.exclusiveMinimum}`);
    }
    if (schemaObj.exclusiveMaximum !== undefined && value >= (schemaObj.exclusiveMaximum as number)) {
      errors.push(`${path || "root"}: value ${value} must be less than ${schemaObj.exclusiveMaximum}`);
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const valueObj = value as Record<string, unknown>;

    if (schemaObj.required && Array.isArray(schemaObj.required)) {
      for (const field of schemaObj.required as string[]) {
        if (!(field in valueObj)) {
          errors.push(`${path ? `${path}.` : ""}${field}: missing required field`);
        }
      }
    }

    if (schemaObj.properties && typeof schemaObj.properties === "object") {
      for (const [key, propSchema] of Object.entries(schemaObj.properties as Record<string, unknown>)) {
        if (key in valueObj) {
          const childErrors = validate(valueObj[key], propSchema, path ? `${path}.${key}` : key);
          errors.push(...childErrors);
        }
      }
    }

    if (schemaObj.additionalProperties === false) {
      const allowedKeys = new Set([
        ...Object.keys((schemaObj.properties as Record<string, unknown>) || {}),
        ...((schemaObj.required as string[]) || []),
      ]);
      for (const key of Object.keys(valueObj)) {
        if (!allowedKeys.has(key)) {
          errors.push(`${path ? `${path}.` : ""}${key}: additional property not allowed`);
        }
      }
    }
  }

  if (Array.isArray(value)) {
    if (schemaObj.items) {
      for (let i = 0; i < value.length; i++) {
        const itemErrors = validate(value[i]!, schemaObj.items, `${path ? `${path}[` : "["}${i}]`);
        errors.push(...itemErrors);
      }
    }
    if (schemaObj.minItems !== undefined && value.length < (schemaObj.minItems as number)) {
      errors.push(
        `${path || "root"}: array length ${value.length} is less than minimum ${schemaObj.minItems}`,
      );
    }
    if (schemaObj.maxItems !== undefined && value.length > (schemaObj.maxItems as number)) {
      errors.push(`${path || "root"}: array length ${value.length} exceeds maximum ${schemaObj.maxItems}`);
    }
  }

  return errors;
}

/**
 * Assertions outside the supported subset below: the validator ignores them
 * (that silence is pinned by tests/utils/json-schema-fuzz.test.ts), so a
 * caller that treats validation as a hard contract must refuse the schema up
 * front instead of certifying a payload the schema would reject. Used by
 * `--json-schema` (src/extensions/ui-one-shot/structured-output.ts).
 */
const UNSUPPORTED_ASSERTIONS = [
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "$ref",
  "patternProperties",
  "propertyNames",
  "uniqueItems",
  "contains",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
  "multipleOf",
  "maxProperties",
  "minProperties",
  "maxContains",
  "minContains",
  "prefixItems",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "$dynamicRef",
  "$recursiveRef",
] as const;

/** Human-readable list for the refusal message (keep in step with validate()). */
export const SUPPORTED_JSON_SCHEMA_SUBSET =
  "type (single string), enum, const, default, minLength/maxLength, pattern, " +
  "minimum/maximum/exclusiveMinimum/exclusiveMaximum, required, properties, " +
  "additionalProperties (false), items (single schema), minItems/maxItems";

const PREFLIGHT_MAX_DEPTH = 128;

/**
 * Every construct this validator cannot enforce, as "keyword at path" strings
 * (empty = the schema stays inside the subset). Walks the applicator slots the
 * validator does support plus the unsupported assertions themselves; skips
 * annotation keywords and unreferenced $defs containers. A depth cap keeps a
 * hostile schema from recursing forever.
 */
export function findUnsupportedSchemaKeywords(schema: unknown, path: string = "root", depth = 0): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  if (depth > PREFLIGHT_MAX_DEPTH) return [`schema nesting deeper than ${PREFLIGHT_MAX_DEPTH} (at ${path})`];
  const node = schema as Record<string, unknown>;
  const found: string[] = [];

  for (const keyword of UNSUPPORTED_ASSERTIONS) {
    if (keyword in node) found.push(`${keyword} (at ${path})`);
  }

  if (Array.isArray(node.type)) found.push(`array-valued type (at ${path})`);
  else if (typeof node.type === "string" && !TYPE_CHECKS[node.type]) {
    found.push(`unknown type ${JSON.stringify(node.type)} (at ${path})`);
  }

  if (Array.isArray(node.items)) found.push(`tuple items (at ${path})`);
  else if (node.items && typeof node.items === "object") {
    found.push(...findUnsupportedSchemaKeywords(node.items, `${path}.items`, depth + 1));
  }

  if (node.additionalProperties && typeof node.additionalProperties === "object") {
    found.push(`additionalProperties schema (at ${path})`);
  }

  if (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)) {
    for (const [key, child] of Object.entries(node.properties as Record<string, unknown>)) {
      found.push(...findUnsupportedSchemaKeywords(child, `${path}.${key}`, depth + 1));
    }
  }

  return found;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** Validate an object against a JSON Schema. */
export function validateParams(args: unknown, schema: unknown): ValidationResult {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, errors: ["Arguments must be an object"] };
  }
  if (!schema || typeof schema !== "object") {
    return { valid: true, errors: [] };
  }

  const errors = validate(args, schema, "");
  return { valid: errors.length === 0, errors };
}

export function formatValidationErrors(errors: string[]): string {
  if (errors.length === 0) return "";
  const header = "Parameter validation failed:";
  const body = errors.map((e, i) => `  ${i + 1}. ${e}`).join("\n");
  return `${header}\n${body}`;
}

/**
 * Cast a value to type T with optional schema validation logging.
 *
 * This is the single cast point for config boundary validation.
 * Instead of scattering `as unknown as X` across the codebase, callers
 * validate at the boundary and get a typed value back.
 *
 * When validation fails, the errors are logged but the value is still
 * returned. This is a "best effort" approach — the runtime validation
 * serves as a warning, not a hard gate.
 *
 * Use `parseOrThrow` when you need a hard guarantee.
 */
export function castAs<T>(value: unknown, schema?: unknown): T {
  if (schema !== undefined) {
    const errors = validate(value, schema, "");
    if (errors.length > 0) {
      // Log validation warnings but don't block
      logger.warn(`[config] Schema validation failed: ${errors.join("; ")}`);
    }
  }
  return value as T;
}

/** Like castAs but throws instead of warning on validation failure. */
export function parseOrThrow<T>(value: unknown, schema: unknown): T {
  const errors = validate(value, schema, "");
  if (errors.length > 0) {
    throw new TypeError(`Validation failed: ${errors.join("; ")}`);
  }
  return value as T;
}
