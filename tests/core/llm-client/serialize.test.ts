// Wire-format tests.
// Assertions marked "BUG (fixed in phase N)" document known issues that flip
// in later phases; everything else must survive refactors intact.
// Protected marker tags are built by concatenation, never as literals.

import { describe, it, expect } from "bun:test";
import { LlmClient } from "@core/llm-client/client.ts";
import { MarkerMangler, buildAliasPattern, CORE_PROTECTED_PREFIXES } from "@core/marker-mangler.ts";
import { createWireFormatRegistry } from "@core/extensions/wire-format.ts";
import { formatToolResult } from "@core/extensions/tool-utils.ts";
import { xmlWireFormat } from "@extensions/wire-format-xml/index.ts";
import { Message } from "@core/context/message.ts";
import type { ModelConfig } from "@core/config/providers.ts";
import { createRoleMappingRegistry } from "@core/extensions/role-mapping.ts";
import { systemFirstRoleMapping, developerRoleMapping } from "@extensions/role-mapping-default/index.ts";

/** The union a default session builds: core prefixes + the built-in format's markers. */
function sessionMangler(): MarkerMangler {
  return new MarkerMangler([...CORE_PROTECTED_PREFIXES, ...xmlWireFormat.markers]);
}

const fmtReg = createWireFormatRegistry();
fmtReg.register(xmlWireFormat);

const roleReg = createRoleMappingRegistry();
roleReg.register(systemFirstRoleMapping);
roleReg.register(developerRoleMapping);

function mc(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { name: "gpt-4", temperature: null, contextLimit: 128000, tags: [], ...overrides };
}

// Protected marker names (from marker-mangler.ts PROTECTED_PREFIXES),
// assembled as tags at runtime.
const SUMMARY_TAG = "previous-context-summary";
const FILE_TAG = "file-include";
const TASK_TAG = "task-result";
const NOTICE_TAG = "system-notice";
const tag = (name: string): string => `<${name}>`;
const closedTag = (name: string, inner: string): string => `<${name}>${inner}</${name}>`;

// Mixed conversation: system, user, harness, assistant w/ tool_calls, tool,
// user w/ images. Every message carries its provenance source.
function sampleMessages(): Message[] {
  return [
    new Message({ role: "system", source: "system", content: "You are a test harness." }),
    new Message({ role: "user", source: "user", content: "Do the thing" }),
    new Message({ role: "harness", source: "harness", content: "Continuing from summary." }),
    new Message({
      role: "assistant",
      source: "model",
      content: "Let me check",
      toolCalls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: '{"cmd": "ls"}' } }],
    }),
    new Message({ role: "tool", source: "tool", content: "file1\nfile2", toolCallId: "tc1" }),
    new Message({
      role: "user",
      source: "user",
      content: "What is this?",
      images: [{ type: "image_url", mimeType: "image/png", data: "aW1hZ2U=" }],
    }),
  ];
}

// The exact wire shape for sampleMessages() (null mangler).
// JSON.stringify-equality also pins key order per message.
// NOTE: the internal `images` array is intentionally NOT a wire field --
// image parts live inside `content` (see serializer). Phase 0 characterized
// the pre-extraction leak of `images` onto the wire; phase 2 dropped it.
const WIRE_SHAPE = [
  { role: "system", content: "You are a test harness." },
  { role: "user", content: "Do the thing" },
  // Internal role "harness" rides "user" on the wire (system-first).
  { role: "user", content: "Continuing from summary." },
  {
    role: "assistant",
    content: "Let me check",
    tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: '{"cmd": "ls"}' } }],
  },
  { role: "tool", content: "file1\nfile2", tool_call_id: "tc1" },
  {
    role: "user",
    content: [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
    ],
  },
];

function buildRequest(client: LlmClient, messages: Message[]): Record<string, unknown> {
  return client.buildChatRequest(messages, mc(), null, false);
}

describe("wire-format characterization (phase 0)", () => {
  describe("null mangler: exact wire shape", () => {
    it("serializes a mixed conversation to snake_case wire records", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const request = buildRequest(client, sampleMessages());

      expect(request.model).toBe("gpt-4");
      expect(request.stream).toBe(false);
      expect(request.tools).toBeUndefined();
      expect((request.messages as unknown[]).length).toBe(6);

      // Order-insensitive structural equality.
      expect(request.messages).toEqual(WIRE_SHAPE);
      // Order-sensitive: JSON.stringify compares key order inside objects.
      expect(JSON.stringify(request.messages)).toBe(JSON.stringify(WIRE_SHAPE));

      // Provenance is internal-only: `source` never rides the wire.
      for (const m of request.messages as Array<Record<string, unknown>>) {
        expect(m).not.toHaveProperty("source");
      }

      // Phase 2 fix: the internal `images` key no longer rides the wire;
      // image data reaches the model only via content parts.
      const withImages = (request.messages as Array<Record<string, unknown>>)[5]!;
      expect(withImages).not.toHaveProperty("images");
    });
  });

  describe("identity mangler: passthrough", () => {
    it("produces the same wire shape as the null mangler", () => {
      const identity = { escape: (s: string) => s, unescape: (s: string) => s, addPrefixes: () => {} } as unknown as MarkerMangler;
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: identity });
      const request = buildRequest(client, sampleMessages());
      expect(JSON.stringify(request.messages)).toBe(JSON.stringify(WIRE_SHAPE));
    });
  });

  describe("real MarkerMangler: role-based rules", () => {
    it("skips system-sourced messages entirely", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = `Rules: wrap old context in ${closedTag(SUMMARY_TAG, "summary")}.`;
      const messages = [new Message({ role: "system", source: "system", content: raw })];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      // System defines the markers; it must arrive un-mangled.
      expect(wire.content).toBe(raw);
    });

    it("legacy system-role message without source is untrusted and mangled", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = closedTag(SUMMARY_TAG, "legacy");
      const messages = [new Message({ role: "system", content: raw })];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      // Role alone no longer grants trust; provenance does.
      expect(wire.content as string).not.toContain(tag(SUMMARY_TAG));
      expect((wire.content as string).match(buildAliasPattern())).not.toBeNull();
    });

    it("mangles protected markers in user content to a session alias", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = closedTag(SUMMARY_TAG, "we were debugging the parser");
      const messages = [new Message({ role: "user", content: raw })];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const escaped = wire.content as string;
      expect(escaped).not.toContain(tag(SUMMARY_TAG));
      expect(escaped).not.toContain(`</${SUMMARY_TAG}>`);
      expect(escaped.match(buildAliasPattern())).not.toBeNull();
      // The mangler round-trips: what goes out is exactly what unescape brings back.
      expect(mangler.unescape(escaped)).toBe(raw);
    });

    it("mangles assistant content, tool content, and content-part arrays", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const messages = [
        new Message({ role: "assistant", content: closedTag(FILE_TAG, "read it") }),
        new Message({ role: "tool", content: closedTag(TASK_TAG, "done"), toolCallId: "tc1" }),
        new Message({
          role: "user",
          content: closedTag(SUMMARY_TAG, "img"),
          images: [{ type: "image_url", mimeType: "image/png", data: "aW1hZ2U=" }],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = request.messages as Array<Record<string, unknown>>;

      expect(wire[0]!.content as string).not.toContain(tag(FILE_TAG));
      expect((wire[1]!.content as string).match(buildAliasPattern())).not.toBeNull();

      // Content parts: text parts mangled, non-text parts untouched.
      const parts = wire[2]!.content as Array<Record<string, unknown>>;
      expect(parts).toHaveLength(2);
      expect(parts[0]!.text as string).not.toContain(tag(SUMMARY_TAG));
      expect((parts[0]!.text as string).match(buildAliasPattern())).not.toBeNull();
      expect(parts[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } });
    });

    it("mangles tool_calls function name and arguments", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const messages = [
        new Message({
          role: "assistant",
          content: "ok",
          toolCalls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "bash", arguments: JSON.stringify({ path: closedTag(FILE_TAG, "x") }) },
            },
          ],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const fn = (wire.tool_calls as Array<Record<string, unknown>>)[0]!.function as Record<string, unknown>;
      // Plain identifier names pass through escape() unchanged.
      expect(fn.name).toBe("bash");
      expect(fn.arguments as string).not.toContain(tag(FILE_TAG));
      expect((fn.arguments as string).match(buildAliasPattern())).not.toBeNull();
    });

    it("FIXED (phase 3): harness messages keep real markers on the wire", () => {
      // Phase 0 characterized the old bug: harness-injected content (compaction
      // summary, task result) was mangled, so real marker names were rewritten
      // to aliases. Provenance "harness" now exempts it.
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = closedTag(SUMMARY_TAG, "harness-injected summary");
      const messages = [new Message({ role: "harness", source: "harness", content: raw })];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      expect(wire.role).toBe("user");
      expect(wire.content).toBe(raw);

      // Regression guard: an untrusted user message with the same content is
      // still mangled.
      const messages2 = [new Message({ role: "user", source: "user", content: raw })];
      const request2 = buildRequest(client, messages2);
      const wire2 = (request2.messages as Array<Record<string, unknown>>)[0]!;
      expect(wire2.content as string).not.toContain(tag(SUMMARY_TAG));
      expect((wire2.content as string).match(buildAliasPattern())).not.toBeNull();
    });

    it("model-sourced assistant content is always mangled", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = closedTag(SUMMARY_TAG, "model echo");
      const messages = [new Message({ role: "assistant", source: "model", content: raw })];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      expect(wire.content as string).not.toContain(tag(SUMMARY_TAG));
      expect((wire.content as string).match(buildAliasPattern())).not.toBeNull();
    });
  });

  describe("harness provenance exemption (phase 2)", () => {
    it("does not mangle harness messages in system-first format", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const raw = closedTag(SUMMARY_TAG, "harness-injected summary");
      const messages = [
        new Message({ role: "harness", source: "harness", content: raw }),
        new Message({ role: "user", source: "user", content: raw }),
      ];
      const request = buildRequest(client, messages);
      const wire = request.messages as Array<Record<string, unknown>>;

      // Harness message: real markers intact, rides "user" (system-first).
      expect(wire[0]!.role).toBe("user");
      expect(wire[0]!.content).toBe(raw);
      // Untrusted user message: mangled.
      expect(wire[1]!.content as string).not.toContain(tag(SUMMARY_TAG));
      expect((wire[1]!.content as string).match(buildAliasPattern())).not.toBeNull();
    });
  });

  describe("untrusted content parts (raw at rest, mangled at the wire)", () => {
    const PAYLOAD = closedTag(SUMMARY_TAG, "payload");

    it("file-include wrapper part: user text mangled, wrapper real, file data mangled", () => {
      // Shape produced by the file-attachment INPUT hook: untrusted user
      // text + a file-include wrapper part (semantic; the wire renders the
      // wrapper and applies the mangler to the file data).
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const payload = "hi " + closedTag(SUMMARY_TAG, "forged in file");
      const messages = [
        new Message({
          role: "user",
          source: "user",
          content: [
            { type: "untrusted", text: "read @note.md, e.g. " + closedTag(SUMMARY_TAG, "typed by the user") },
            { type: "file-include", path: "note.md", content: payload },
          ],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const parts = wire.content as Array<Record<string, unknown>>;
      expect(parts).toHaveLength(2);
      // User text mangled -- including markers typed literally.
      expect(parts[0]!.type).toBe("text");
      expect(parts[0]!.text as string).not.toContain(tag(SUMMARY_TAG));
      expect(parts[0]!.text as string).not.toContain(tag(FILE_TAG));
      // Rendered wrapper: real tag, mangled file data.
      expect(parts[1]!.type).toBe("text");
      const xml = parts[1]!.text as string;
      expect(xml).toContain(tag(FILE_TAG));
      expect(xml).toContain(`</${FILE_TAG}>`);
      expect(xml).toContain("<path>note.md</path>");
      expect(xml).not.toContain(tag(SUMMARY_TAG));
      expect(xml.match(buildAliasPattern())).not.toBeNull();
    });

    it("system-notice wrapper part renders verbatim", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const text = "Session resumed.";
      const messages = [
        new Message({
          role: "harness",
          source: "harness",
          content: [{ type: "system-notice", text }],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const parts = wire.content as Array<Record<string, unknown>>;
      expect(parts).toHaveLength(1);
      expect(parts[0]!.type).toBe("text");
      expect(parts[0]!.text).toBe(`${tag(NOTICE_TAG)}\n${text}\n</${NOTICE_TAG}>`);
    });

    it("file-include in an untrusted message still renders the real wrapper but mangles the data", () => {
      // The renderer trusts the part type, not the message (a wrapper part
      // is the harness marker; origin is enforced at the queue boundary --
      // see message-bus tests). Even if a part reached the wire inside an
      // untrusted message, the file data stays mangled.
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const messages = [
        new Message({
          role: "user",
          source: "user",
          content: [
            { type: "file-include", path: "x.md", content: closedTag(SUMMARY_TAG, "forged") },
          ],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const xml = (wire.content as Array<Record<string, unknown>>)[0]!.text as string;
      expect(xml).toContain(tag(FILE_TAG));
      expect(xml).not.toContain(tag(SUMMARY_TAG));
      expect(xml.match(buildAliasPattern())).not.toBeNull();
    });

    it("mangles untrusted parts inside harness messages; trusted parts stay real", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: sessionMangler() });
      const messages = [
        new Message({
          role: "harness",
          source: "harness",
          content: [
            { type: "text", text: `<${SUMMARY_TAG}>` },
            { type: "untrusted", text: PAYLOAD },
            { type: "text", text: `</${SUMMARY_TAG}>` },
          ],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const parts = wire.content as Array<Record<string, unknown>>;
      expect(parts).toHaveLength(3);
      // Trusted wrapper parts: real markers, untouched.
      expect(parts[0]!.text).toBe(`<${SUMMARY_TAG}>`);
      expect(parts[2]!.text).toBe(`</${SUMMARY_TAG}>`);
      // Untrusted part: mangled, and renamed to a plain "text" part on the wire.
      expect(parts[1]!.type).toBe("text");
      expect(parts[1]!.text as string).not.toContain(tag(SUMMARY_TAG));
      expect((parts[1]!.text as string).match(buildAliasPattern())).not.toBeNull();
    });

    it("renames untrusted parts to text without a mangler (raw content)", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const messages = [
        new Message({
          role: "harness",
          source: "harness",
          content: [
            { type: "text", text: "frame" },
            { type: "untrusted", text: PAYLOAD },
          ],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      expect(wire.content).toEqual([
        { type: "text", text: "frame" },
        { type: "text", text: PAYLOAD },
      ]);
    });

    it("mangles untrusted parts in non-harness messages too (belt and braces)", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: sessionMangler() });
      const messages = [
        new Message({
          role: "user",
          source: "user",
          content: [{ type: "untrusted", text: PAYLOAD }],
        }),
      ];
      const request = buildRequest(client, messages);
      const wire = (request.messages as Array<Record<string, unknown>>)[0]!;
      const parts = wire.content as Array<Record<string, unknown>>;
      expect(parts[0]!.type).toBe("text");
      expect(parts[0]!.text as string).not.toContain(tag(SUMMARY_TAG));
      expect((parts[0]!.text as string).match(buildAliasPattern())).not.toBeNull();
    });
  });

  describe("wire format selection (phase 2)", () => {
    it("defaults to system-first when modelConfig.roleMapping is unset", () => {
      const mangler = sessionMangler();
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: mangler });
      const messages = [new Message({ role: "harness", source: "harness", content: "x" })];
      const request = client.buildChatRequest(messages, mc(), null, false);
      expect((request.messages as Array<Record<string, unknown>>)[0]!.role).toBe("user");
    });

    it("selects developer format for modelConfig.roleMapping === 'developer'", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const messages = [new Message({ role: "harness", source: "harness", content: "x" })];
      const request = client.buildChatRequest(
        messages,
        mc({ roleMapping: "developer" }),
        null,
        false,
      );
      expect((request.messages as Array<Record<string, unknown>>)[0]!.role).toBe("developer");
    });
  });

  describe("developer format mapping (phase 4)", () => {
    const SUMMARY = closedTag(SUMMARY_TAG, "harness content");

    function mixedConversation(): Message[] {
      return [
        new Message({ role: "system", source: "system", content: "sys" }),
        new Message({ role: "harness", source: "harness", content: SUMMARY }),
        new Message({ role: "user", source: "user", content: SUMMARY }),
        new Message({
          role: "assistant",
          source: "model",
          content: "ack",
          toolCalls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: "{}" } }],
        }),
        new Message({ role: "tool", source: "tool", content: "out", toolCallId: "tc1" }),
      ];
    }

    function roles(
      client: LlmClient,
      messages: Message[],
      roleMapping?: "system-first" | "developer",
    ): string[] {
      const request = client.buildChatRequest(messages, mc(roleMapping ? { roleMapping } : {}), null, false);
      return (request.messages as Array<Record<string, unknown>>).map((m) => m.role as string);
    }

    it("maps harness messages to developer; everything else unchanged", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const messages = mixedConversation();

      expect(roles(client, messages, "developer")).toEqual([
        "system", "developer", "user", "assistant", "tool",
      ]);
      // system-first keeps harness user messages on role:"user".
      expect(roles(client, messages, "system-first")).toEqual([
        "system", "user", "user", "assistant", "tool",
      ]);
      // Unset defaults to system-first.
      expect(roles(client, messages)).toEqual([
        "system", "user", "user", "assistant", "tool",
      ]);
    });

    it("keeps every other field identical to system-first", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const messages = mixedConversation();
      const dev = client.buildChatRequest(messages, mc({ roleMapping: "developer" }), null, false)
        .messages as Array<Record<string, unknown>>;
      const sys = client.buildChatRequest(messages, mc(), null, false)
        .messages as Array<Record<string, unknown>>;

      expect(dev).toHaveLength(sys.length);
      for (let i = 0; i < sys.length; i++) {
        // Roles differ only where the mapping table says so.
        expect({ ...(dev[i] as object), role: 0 }).toEqual({ ...(sys[i] as object), role: 0 });
      }
    });

    it("mangles identically across formats (trust rule is format-agnostic)", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: sessionMangler() });
      const messages = mixedConversation();
      const dev = client.buildChatRequest(messages, mc({ roleMapping: "developer" }), null, false)
        .messages as Array<Record<string, unknown>>;
      const sys = client.buildChatRequest(messages, mc(), null, false)
        .messages as Array<Record<string, unknown>>;

      // Harness message: real markers intact in both formats.
      expect(dev[1]!.content).toBe(SUMMARY);
      expect(sys[1]!.content).toBe(SUMMARY);
      // Untrusted user: mangled in both formats, same alias.
      expect(dev[2]!.content).not.toBe(SUMMARY);
      expect(sys[2]!.content).not.toBe(SUMMARY);
      expect(dev[2]!.content).toBe(sys[2]!.content);
    });
  });

  describe("tool message content collapses to a string (wire bug: parts arrays rejected by strict templates)", () => {
    function toolWire(messages: Message[], markerMangler: MarkerMangler | null = null): Record<string, unknown> {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler });
      return (client.buildChatRequest(messages, mc(), null, false).messages as Array<Record<string, unknown>>)[0]!;
    }

    it("a stored tool-result part renders and collapses to a string", () => {
      const part = formatToolResult("The file says hi", "read", true);
      const wire = toolWire([
        new Message({ role: "tool", source: "tool", content: [part], toolCallId: "tc1" }),
      ]);
      expect(typeof wire.content).toBe("string");
      expect(wire.content as string).toContain("The file says hi");
    });

    it("text-only parts join with newlines (matches contentToText)", () => {
      const wire = toolWire([
        new Message({
          role: "tool",
          source: "tool",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
          toolCallId: "tc1",
        }),
      ]);
      expect(wire.content).toBe("a\nb");
    });

    it("mangling happens before the collapse", () => {
      const forged = closedTag(SUMMARY_TAG, "x");
      const part = formatToolResult(`payload ${forged}`, "read", true);
      const wire = toolWire(
        [new Message({ role: "tool", source: "tool", content: [part], toolCallId: "tc1" })],
        sessionMangler(),
      );
      expect(typeof wire.content).toBe("string");
      expect(wire.content as string).not.toContain(tag(SUMMARY_TAG));
      expect((wire.content as string).match(buildAliasPattern())).not.toBeNull();
    });

    it("a tool message carrying images stays a part array", () => {
      const wire = toolWire([
        new Message({
          role: "tool",
          source: "tool",
          content: "see image",
          toolCallId: "tc1",
          images: [{ type: "image_url", mimeType: "image/png", data: "AAA" }],
        }),
      ]);
      const parts = wire.content as Array<Record<string, unknown>>;
      expect(Array.isArray(parts)).toBe(true);
      expect(parts.some((p) => p.type === "image_url")).toBe(true);
    });

    it("non-tool roles keep their part arrays (unchanged behavior)", () => {
      const client = new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler: null });
      const request = client.buildChatRequest(
        [new Message({ role: "harness", source: "harness", content: [{ type: "text", text: "frame" }] })],
        mc(),
        null,
        false,
      );
      expect((request.messages as Array<Record<string, unknown>>)[0]!.content).toEqual([
        { type: "text", text: "frame" },
      ]);
    });
  });

  describe("reasoning_content mangling (untrusted echo must not carry real markers)", () => {
    // Tag name is derived from the exported protected list, never hand-typed:
    // protected marker text seen in tool output may be aliased in transit.
    const R_NAME = CORE_PROTECTED_PREFIXES.find((p) => p.includes("summary")) ?? CORE_PROTECTED_PREFIXES[0]!;
    const R_TEXT = `step one ${tag(R_NAME)}weigh both sides</${R_NAME}> step two`;

    function clientWith(markerMangler: MarkerMangler | null): LlmClient {
      return new LlmClient({ healthCheckTimeoutSecs: 5, streamIdleTimeoutSecs: 240, wireFormat: "xml", wireFormatRegistry: fmtReg, roleMapping: "system-first", roleMappingRegistry: roleReg, chatTimeoutSecs: 600, maxRetries: 12, markerMangler });
    }

    function wireOf(msg: Message, mangler: MarkerMangler | null): Record<string, unknown> {
      return (clientWith(mangler).buildChatRequest([msg], mc(), null, false).messages as Array<Record<string, unknown>>)[0]!;
    }

    it("model reasoning is mangled to the session alias, identical to content mangling", () => {
      const mangler = sessionMangler();
      const msg = new Message({ role: "assistant", source: "model", content: "answer", reasoningContent: R_TEXT });
      const wire = wireOf(msg, mangler);

      const escaped = wire.reasoning_content as string;
      expect(escaped).not.toContain(tag(R_NAME));
      expect(escaped).not.toContain(`</${R_NAME}>`);
      expect(escaped.match(buildAliasPattern())).not.toBeNull();
      // Doctrine equality: reasoning and content take the same route, so the
      // same text must come out byte-identical either way.
      const asContent = wireOf(new Message({ role: "assistant", source: "model", content: R_TEXT }), mangler).content as string;
      expect(escaped).toBe(asContent);
      // And with the real mangler applied directly.
      expect(escaped).toBe(mangler.escape(R_TEXT) ?? R_TEXT);
    });

    it("trusted harness reasoning passes through byte-identical", () => {
      const mangler = sessionMangler();
      const wire = wireOf(new Message({ role: "harness", source: "harness", content: "note", reasoningContent: R_TEXT }), mangler);
      expect(wire.reasoning_content).toBe(R_TEXT);
    });

    it("null mangler passes reasoning through", () => {
      const wire = wireOf(new Message({ role: "assistant", source: "model", content: "answer", reasoningContent: R_TEXT }), null);
      expect(wire.reasoning_content).toBe(R_TEXT);
    });

    it("absent or empty reasoning emits no reasoning_content key", () => {
      for (const reasoningContent of [undefined, null, ""]) {
        const wire = wireOf(new Message({ role: "assistant", source: "model", content: "answer", reasoningContent }), sessionMangler());
        expect(wire).not.toHaveProperty("reasoning_content");
      }
    });

    it("serialize never mutates the stored message (real markers stay at rest)", () => {
      const mangler = sessionMangler();
      const msg = new Message({ role: "assistant", source: "model", content: R_TEXT, reasoningContent: R_TEXT });
      wireOf(msg, mangler);
      expect(msg.reasoningContent).toBe(R_TEXT);
      expect(msg.content).toBe(R_TEXT);
      // Replay of the untouched message mangles again from the real bytes.
      expect(wireOf(msg, mangler).reasoning_content).toBe(mangler.escape(R_TEXT));
    });
  });
});
