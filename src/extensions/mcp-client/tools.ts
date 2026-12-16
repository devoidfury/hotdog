import { toolDef } from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/tool-context.ts";
import { validateParams, formatValidationErrors } from "@utils/json-schema.ts";
import { McpConnectionHandle } from "./connection.ts";
import { createElicitationHandler } from "./elicitation.ts";

/**
 * Raw MCP tool definition at the McpTool boundary. `name` is required; the
 * rest may be missing or malformed (servers are unreliable), and McpTool
 * handles that defensively. McpToolDefinition (types.ts) is the normalized
 * shape after parseMcpToolDefinition() and is assignable to this.
 */
interface McpToolDefinitionInput {
  name: string;
  title?: string | null;
  description?: string | null;
  inputSchema?: Record<string, unknown>;
}

/**
 * Replace characters outside the tool-name character set ([a-zA-Z0-9_-])
 * with "_". MCP server and tool names are third-party (and thus untrusted)
 * and can contain anything; strict OpenAI-compatible APIs reject function
 * names with other characters (a raw "/" would fail the whole request).
 * See TOOL_NAME_RE in core/extensions/tool-registry.ts.
 */
function sanitizeToolNamePart(part: string): string {
  return part.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export class McpTool {
  readonly #toolName: string;
  readonly #toolDef: McpToolDefinitionInput;
  readonly #connection: McpConnectionHandle;
  readonly #registeredName: string;
  /** MCP tools default to sideEffects: true (conservative — unknown tools assumed somewhat risky). */
  // tags deliberately empty: third-party servers get no invented domains.
  // Untagged means "no domain claim about an external tool", which is honest.
  metadata: ToolMetadata = { sideEffects: true, difficulty: 3, tags: [] };

  constructor(serverName: string, toolDef: McpToolDefinitionInput, connectionHandle: McpConnectionHandle) {
    this.#toolName = toolDef.name;
    this.#toolDef = toolDef;
    this.#connection = connectionHandle;
    // "__" separator: a raw "/" is not a valid function-name character, and
    // the double underscore is a less collision-prone join than a single "_".
    this.#registeredName = `${sanitizeToolNamePart(serverName)}__${sanitizeToolNamePart(toolDef.name)}`;
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<Record<string, unknown>> {
    let args: Record<string, unknown>;
    try {
      args = typeof input === "string" ? JSON.parse(input) : (input as Record<string, unknown>);
    } catch (e: unknown) {
      return {
        success: false,
        output: ``,
        error: `Error parsing tool arguments: ${(e as Error).message}`,
      };
    }

    // Pre-flight gate: MCP servers are third-party code that aggregate
    // credentials, so out-of-contract calls are refused here instead of
    // being forwarded to the server.
    if (args !== null) {
      const { valid, errors } = validateParams(args, this.#toolDef.inputSchema);
      if (!valid) {
        return {
          success: false,
          output: ``,
          error: `MCP call rejected: ${formatValidationErrors(errors)}`,
        };
      }
    }

    try {
      // The elicitation seam rides the tool context: when the server sends
      // elicitation/create during this call, it becomes a question through
      // the same input seam as question-tool and records a durable
      // question_asked marked hold_kind "elicitation" (resume closes it with
      // an honest interrupted error result, never an injected answer),
      // attributed to this server so third-party text never masquerades as a
      // harness prompt at the human boundary.
      const elicitation = ctx
        ? createElicitationHandler(ctx, this.#connection.serverName || "mcp")
        : null;
      const result = elicitation
        ? await this.#connection.callTool(this.#toolName, args, elicitation)
        : await this.#connection.callTool(this.#toolName, args);
      return { success: true, output: result };
    } catch (e: unknown) {
      return { success: false, output: ``, error: `MCP tool call failed: ${(e as Error).message}` };
    }
  }

  toToolDef() {
    const mcpSchema = this.#toolDef.inputSchema || {};
    const properties = convertSchemaProperties(mcpSchema);
    const required = extractRequired(mcpSchema);

    return toolDef(this.#registeredName, this.#toolDef.description || "", {
      properties,
      required,
    });
  }

  get registeredName(): string {
    return this.#registeredName;
  }
}

function convertSchemaProperties(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const properties: Record<string, Record<string, unknown>> = {};

  if (!schema || typeof schema !== "object") return properties;

  const props = schema.properties as Record<string, unknown>;
  if (!props || typeof props !== "object") return properties;

  for (const [key, value] of Object.entries(props)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;

    const param: Record<string, unknown> = {
      type: record.type || "string",
      description: record.description || "",
    };

    if (Array.isArray(record.enum)) {
      param.enum = record.enum;
    }

    if (record.minimum !== undefined) param.minimum = record.minimum;
    if (record.maximum !== undefined) param.maximum = record.maximum;
    if (record.exclusiveMinimum !== undefined) param.exclusiveMinimum = record.exclusiveMinimum;
    if (record.exclusiveMaximum !== undefined) param.exclusiveMaximum = record.exclusiveMaximum;

    if (record.minLength !== undefined) param.minLength = record.minLength;
    if (record.maxLength !== undefined) param.maxLength = record.maxLength;

    if (record.pattern) param.pattern = record.pattern;

    properties[key] = param;
  }

  return properties;
}

function extractRequired(schema: Record<string, unknown>): string[] {
  if (!schema || typeof schema !== "object") return [];
  const req = schema.required as unknown[];
  if (!Array.isArray(req)) return [];
  return req.filter((v) => typeof v === "string");
}
