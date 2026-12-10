import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  CliOutputSink,
  formatThinking,
  formatToolCall,
  formatToolResult,
  inflightCallText,
} from "@utils/cli/cli.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
// core's part builder, aliased: this file's module under test exports its own
// same-named {} layout formatter (pinned at the bottom of this file).
import { formatToolResult as buildResultPart } from "@core/extensions/tool-utils.ts";
import { INTERRUPTED_TOOL_RESULT } from "@core/context/repair.ts";
import { ColorPalette } from "@utils/cli/colors.ts";
import type { ArgDisplay, ToolDisplaySpec } from "@core/extensions/tool-registry.ts";

/**
 * Bash's metadata display hints as the registry would hand them to the
 * sink. Sinks are hint-driven now (no bash hardcoding), so tests that
 * assert shell coloring wire these explicitly.
 */
const BASH_ARG_DISPLAY: Record<string, ArgDisplay> = {
  command: { preview: "first-line", syntax: "shell" },
};
const bashHints = () => BASH_ARG_DISPLAY;

describe("CliOutputSink", () => {
  let sink: CliOutputSink;
  let stdoutWrites: string[] = [];
  let stderrWrites: string[] = [];

  beforeEach(() => {
    stdoutWrites = [];
    stderrWrites = [];
    spyOn(process.stdout, "write").mockImplementation((s: string) => {
      stdoutWrites.push(s);
      return true;
    });
    spyOn(process.stderr, "write").mockImplementation((s: string) => {
      stderrWrites.push(s);
      return true;
    });
    sink = new CliOutputSink({
      palette: new ColorPalette({ use_colors: false }),
      showTokenUse: true,
      toolCallDisplayFormat: "  → {} {}",
      toolOutputFmt: "----\n{}\n----",
    });
  });

  afterEach(() => {
    (process.stdout.write as any).mockRestore();
    (process.stderr.write as any).mockRestore();
  });

  it("emitUserMessage writes to stdout", () => {
    sink.emit({ type: OUTPUT_EVENT.USER_MESSAGE, content: "hello" });
    expect(stdoutWrites.some((w) => w.includes("hello"))).toBe(true);
  });

  it("emitUserMessage is suppressed when hideUserMessage is true", () => {
    sink.hideUserMessage = true;
    sink.emit({ type: OUTPUT_EVENT.USER_MESSAGE, content: "hello" });
    expect(stdoutWrites).toHaveLength(0);
  });

  it("emitAssistantMessage writes to stdout", () => {
    sink.emit({ type: OUTPUT_EVENT.ASSISTANT_MESSAGE, content: "answer" });
    expect(stdoutWrites.some((w) => w.includes("answer"))).toBe(true);
  });

  it("emitThinking writes to stderr", () => {
    sink.emit({ type: OUTPUT_EVENT.THINKING, content: "thinking..." });
    expect(stderrWrites.some((w) => w.includes("thinking"))).toBe(true);
  });

  it("emitThinking is suppressed when hideThinking is true", () => {
    sink.hideThinking = true;
    sink.emit({ type: OUTPUT_EVENT.THINKING, content: "thinking..." });
    expect(stderrWrites).toHaveLength(0);
  });

  it("emitToolCall writes to stdout", () => {
    sink.emit({ type: OUTPUT_EVENT.TOOL_CALL, toolName: "bash", input: '{"cmd":"ls"}', toolCallId: "1" });
    expect(stdoutWrites.some((w) => w.includes("bash"))).toBe(true);
  });

  describe("emitToolCall format precedence", () => {
    it("explicit toolCallDisplayFormat wins the layout", () => {
      sink.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: '{"command":"ls"}',
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      // The fixture's arrow template wins; the args slot carries the human
      // summary, never raw JSON.
      expect(written).toContain("→ bash");
      expect(written).toContain("bash ls");
      expect(written).not.toContain('"command"');
    });

    it("unset format renders the wrench cue with name and args", () => {
      const plain = new CliOutputSink({ palette: new ColorPalette({ use_colors: false }) });
      plain.emit({ type: OUTPUT_EVENT.TOOL_CALL, toolName: "bash", input: '{"command":"ls"}', toolCallId: "1" });
      // Byte-identical to what the historic " 🔧 {} {}" template rendered:
      // the sink's own default cue IS the wrench.
      expect(stdoutWrites.join("")).toContain(" 🔧 bash ls");
      expect(stdoutWrites.join("")).not.toContain('"command"');
    });

    it("colors the args segment terminal-default and re-opens the tool color after it", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
        argDisplay: bashHints,
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: '{"command":"ls"}',
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      // Whole line rides the tool_call yellow; args print in the terminal
      // default (the yellow re-opens after the segment so template postfixes
      // stay yellow). bash args are a shell command, so the command word
      // lights in the palette's shell_command color (cyan) inside the
      // default text.
      expect(written).toContain(
        "\x1b[33m 🔧 bash \x1b[0m\x1b[36mls\x1b[0m\x1b[33m\x1b[0m",
      );
    });

    it("shell-highlights bash args: commands cyan, operators dim, quotes untouched", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
        argDisplay: bashHints,
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: JSON.stringify({ command: 'cd /tmp && grep -rn "a|b" src | head -3' }),
        toolCallId: "1",
      });
      expect(stdoutWrites.join("")).toContain(
        "\x1b[33m 🔧 bash \x1b[0m" +
          '\x1b[36mcd\x1b[0m /tmp \x1b[90m&&\x1b[0m \x1b[36mgrep\x1b[0m -rn "a|b" src \x1b[90m|\x1b[0m \x1b[36mhead\x1b[0m -3' +
          "\x1b[33m\x1b[0m",
      );
    });

    it("multi-key bash: cyan key labels coexist with the shell-lit command value", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
        argDisplay: bashHints,
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: JSON.stringify({ command: "ls -l && echo hi", timeoutMs: 5000 }),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      // Regression (owner screenshot 2026-10-22): the shell pass used to run
      // over the assembled summary, lighting `command:` as a command
      // word and leaving the real command plain. Labels read cyan like every
      // other tool's; only the value carries shell color.
      expect(written).toContain(
        "\x1b[33m 🔧 bash \x1b[0m" +
          "\x1b[36mcommand:\x1b[0m \x1b[36mls\x1b[0m -l \x1b[90m&&\x1b[0m \x1b[36mecho\x1b[0m hi\x1b[90m · \x1b[0m\x1b[36mtimeoutMs:\x1b[0m 5000" +
          "\x1b[33m\x1b[0m",
      );
      expect(written).not.toContain("\x1b[31mcommand");
      expect(written).not.toContain("\x1b[31mtimeoutMs");
    });

    it("multi-line bash command: first line previews shell-lit, size stub plain in parens", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
        argDisplay: bashHints,
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: JSON.stringify({ command: "a\nb\nc", timeoutMs: 5000 }),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain(
        "\x1b[33m 🔧 bash \x1b[0m\x1b[36mcommand:\x1b[0m \x1b[36ma…\x1b[0m (3 lines, 5 chars)\x1b[90m · \x1b[0m\x1b[36mtimeoutMs:\x1b[0m 5000\x1b[33m\x1b[0m",
      );
      // The stub's `5` at command position would have been a lit shell word.
      expect(written).not.toContain("\x1b[36m5");
    });

    it("multi-line preview: leading blank lines skipped, first line rune-capped at 80", () => {
      const sink = new CliOutputSink({
        palette: new ColorPalette({ use_colors: false }),
        toolCallDisplayFormat: " 🔧 {} {}",
        argDisplay: bashHints,
      });
      sink.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: JSON.stringify({ command: "\n  echo " + "y".repeat(100) + "\nsecond" }),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      const expected =
        " 🔧 bash echo " + "y".repeat(75) + "\u2026 (3 lines, 115 chars)";
      expect(written).toContain(expected);
    });

    it("unparseable bash args pass through plain (raw JSON chrome is not shell)", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "bash",
        input: '{"command":"ls',
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain('\x1b[33m 🔧 bash \x1b[0m{"command":"ls\x1b[33m\x1b[0m');
      expect(written).not.toContain("\x1b[31m");
    });

    it("non-bash args light key labels cyan with dimmed separators", () => {
      const bright = new CliOutputSink({
        palette: new ColorPalette({ use_colors: true, tool_call: "yellow" }),
        toolCallDisplayFormat: " 🔧 {} {}",
      });
      bright.emit({
        type: OUTPUT_EVENT.TOOL_CALL,
        toolName: "read",
        input: '{"path":"a.ts","limit":10}',
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain(
        "\x1b[33m 🔧 read \x1b[0m\x1b[36mpath:\x1b[0m a.ts\x1b[90m · \x1b[0m\x1b[36mlimit:\x1b[0m 10\x1b[33m\x1b[0m",
      );
      // Shell highlighting stays bash-only.
      expect(written).not.toContain("\x1b[31m");
    });
  });

  it("emitToolResult writes to stdout", () => {
    sink.emit({ type: OUTPUT_EVENT.TOOL_RESULT, toolName: "bash", input: "{}", content: "output", toolCallId: "1" });
    expect(stdoutWrites.some((w) => w.includes("output"))).toBe(true);
  });

  it("emitToolResult renders a stored tool-result part for the terminal", () => {
    // The event carries the PART; the sink decides the presentation.
    sink.emit({
      type: OUTPUT_EVENT.TOOL_RESULT,
      toolName: "bash",
      input: "{}",
      content: [
        {
          type: "tool-result",
          tool: "bash",
          status: "failure",
          meta: [],
          error: "boom",
          hint: "check the path",
          output: "partial output",
        },
      ],
      toolCallId: "1",
    });
    const written = stdoutWrites.join("");
    expect(written).toContain("partial output");
    expect(written).toContain("Error: boom");
    expect(written).toContain("HINT: check the path");
    // No model-facing markup leaks into the terminal.
    expect(written).not.toContain("<");
  });

  it("emitToolResult is suppressed when hideTools is true", () => {
    sink.hideTools = true;
    sink.emit({ type: OUTPUT_EVENT.TOOL_RESULT, toolName: "bash", input: "{}", content: "output", toolCallId: "1" });
    expect(stdoutWrites).toHaveLength(0);
  });

  describe("emitToolResult file syntax (declared result-sourced file part)", () => {
    // read's shipped declaration, mirrored through the display seam.
    const READ_FILE: ToolDisplaySpec[] = [
      { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" },
    ];
    const litSink = (display?: (name: string) => ToolDisplaySpec[] | undefined) =>
      new CliOutputSink({
        palette: new ColorPalette({ use_colors: true }),
        toolOutputFmt: "{}",
        display,
      });

    // Real read results ride as attested parts; a bare string is harness
    // text, which never takes the lit posture.
    const okPart = (output: string, meta: [string, string][] = []) => [
      {
        type: "tool-result" as const,
        tool: "read",
        status: "success" as const,
        meta,
        error: null,
        hint: null,
        output,
      },
    ];

    it("a read of a scannable file gets syntax-lit lines", () => {
      litSink(() => READ_FILE).emit({
        type: OUTPUT_EVENT.TOOL_RESULT,
        toolName: "read",
        input: '{"path":"src/a.ts"}',
        content: okPart("const x = 1"),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain("\x1b[35mconst\x1b[0m");
      expect(written).toContain("\x1b[32mx\x1b[0m");
    });

    it("paints the part's bytes, never the flattened META chrome", () => {
      litSink(() => READ_FILE).emit({
        type: OUTPUT_EVENT.TOOL_RESULT,
        toolName: "read",
        input: '{"path":"src/a.ts"}',
        content: okPart("const x = 1", [["total_lines", "1"]]),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain("\x1b[35mconst\x1b[0m");
      // The chrome line rides the block's plain wash: no painter sequence
      // from its start to the block's closing reset.
      expect(written).toContain('\x1b[0m\nMETA: {"total_lines":"1"}\x1b[0m');
    });

    it("a read of a markdown file is highlighted through the markdown pass", () => {
      // The registry carries no markdown tokenizer (stateful scanner, lives
      // in markdown.ts); the file-body seam drives the doc scanner instead,
      // so a .md read is lit rather than falling back to the plain box.
      litSink(() => READ_FILE).emit({
        type: OUTPUT_EVENT.TOOL_RESULT,
        toolName: "read",
        input: '{"path":"docs/notes.md"}',
        content: okPart("# Title\n\n**bold** text\n"),
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).toContain("\x1b[38;5;208m# Title\x1b[0m"); // md_heading
      expect(written).toContain("\x1b[1;31m**bold**\x1b[0m"); // md_strong
      // Lossless: stripping the ANSI leaves the file's own bytes inside the
      // block's wash.
      expect(written.replace(/\x1b\[[0-9;]*m/g, "")).toContain("# Title\n\n**bold** text");
    });

    it("undeclared tools and unclaimed guesses keep the plain box byte-for-byte", () => {
      const readGeneric = (display: (name: string) => ToolDisplaySpec[] | undefined, input: string) => {
        stdoutWrites = [];
        litSink(display).emit({
          type: OUTPUT_EVENT.TOOL_RESULT,
          toolName: "read",
          input,
          content: okPart("const x = 1"),
          toolCallId: "1",
        });
        return stdoutWrites.join("");
      };
      const noPart = readGeneric(() => undefined, '{"path":"src/a.ts"}');
      const plainGuess = readGeneric(() => READ_FILE, '{"path":"notes.unknownext"}');
      const noPath = readGeneric(() => READ_FILE, "{}");
      // One green wrap from the mode applier, no painter sequences inside.
      expect(plainGuess).toBe(noPart);
      expect(noPath).toBe(noPart);
      expect(noPart).toContain("\x1b[32mconst x = 1\x1b[0m");
      expect(noPart).not.toContain("\x1b[35m");
    });

    it("a failed read result never paints: the generic box keeps the whole story", () => {
      litSink(() => READ_FILE).emit({
        type: OUTPUT_EVENT.TOOL_RESULT,
        toolName: "read",
        input: '{"path":"src/a.ts"}',
        content: [
          {
            type: "tool-result",
            tool: "read",
            status: "failure",
            meta: [],
            error: "boom",
            hint: "try the directory",
            output: "partial",
          },
        ],
        toolCallId: "1",
      });
      const written = stdoutWrites.join("");
      expect(written).not.toContain("\x1b[35m");
      expect(written).toContain("HINT: try the directory");
    });

    it("colors off stays on the plain byte path with a declaration wired", () => {
      const dull = new CliOutputSink({
        palette: new ColorPalette({ use_colors: false }),
        toolOutputFmt: "{}",
        display: () => READ_FILE,
      });
      dull.emit({
        type: OUTPUT_EVENT.TOOL_RESULT,
        toolName: "read",
        input: '{"path":"src/a.ts"}',
        content: okPart("const x = 1"),
        toolCallId: "1",
      });
      expect(stdoutWrites.join("")).toContain("const x = 1");
      expect(stdoutWrites.join("")).not.toContain("\x1b[");
    });
  });

  it("emitCompacting writes to stderr", () => {
    sink.emit({ type: OUTPUT_EVENT.COMPACTING, message: "Compacting messages" });
    expect(stderrWrites.some((w) => w.includes("Compacting"))).toBe(true);
  });

  it("emitCommandResult writes to stderr", () => {
    sink.emit({ type: OUTPUT_EVENT.COMMAND_RESULT, content: "command done" });
    expect(stderrWrites.some((w) => w.includes("command done"))).toBe(true);
  });

  it("emitQuestion writes questions to stdout", () => {
    sink.emit({
      type: OUTPUT_EVENT.QUESTION,
      questions: [{ prompt: "What is your name?", key: "name" }],
    });
    expect(stdoutWrites.some((w) => w.includes("What is your name?"))).toBe(true);
  });

  it("emitQuestion with options writes option list", () => {
    sink.emit({
      type: OUTPUT_EVENT.QUESTION,
      questions: [{
        prompt: "Choose",
        key: "choice",
        options: ["a", "b"],
        allowOther: true,
      }],
    });
    const allOutput = stdoutWrites.join("");
    expect(allOutput).toContain("[1] a");
    expect(allOutput).toContain("[2] b");
    expect(allOutput).toContain("[Other]");
  });

  it("emitQuestion without allowOther shows strict options", () => {
    sink.emit({
      type: OUTPUT_EVENT.QUESTION,
      questions: [{
        prompt: "Choose",
        key: "choice",
        options: ["a", "b"],
        allowOther: false,
      }],
    });
    const allOutput = stdoutWrites.join("");
    expect(allOutput).toContain("Choose a number");
  });

  it("emitQuestion with default value shows default", () => {
    sink.emit({
      type: OUTPUT_EVENT.QUESTION,
      questions: [{
        prompt: "Name?",
        key: "name",
        default: "Alice",
      }],
    });
    const allOutput = stdoutWrites.join("");
    expect(allOutput).toContain("default: Alice");
  });

  it("emitStreamingChunk writes to stdout", () => {
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "chunk" });
    expect(stdoutWrites.some((w) => w.includes("chunk"))).toBe(true);
  });

  it("emitStreamingReasoningChunk writes to stderr", () => {
    sink.emit({ type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "reasoning" });
    expect(stderrWrites.some((w) => w.includes("reasoning"))).toBe(true);
  });

  it("emitStreamingReasoningChunk suppressed when hideThinking true", () => {
    sink.hideThinking = true;
    sink.emit({ type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "reasoning" });
    expect(stderrWrites).toHaveLength(0);
  });

  it("emitStreamReset writes nothing itself", () => {
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stdoutWrites).toHaveLength(0);
    expect(stderrWrites).toHaveLength(0);
  });

  it("the text correction is ignored: no crash, nothing written (append-only ceiling)", () => {
    // The CLI's verdict on assistantTextReplaced: the terminal is a print
    // stream -- the raw markers already printed cannot be retracted (the
    // same accepted ceiling emitStreamReset documents), so the event writes
    // nothing here; the webui replaces its row on the frame instead.
    expect(() =>
      sink.emit({ type: OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED, content: "expanded text" }),
    ).not.toThrow();
    expect(stdoutWrites).toHaveLength(0);
    expect(stderrWrites).toHaveLength(0);
  });

  it("emitStreamReset drops the dead attempt's buffered separator so the retry starts clean", () => {
    // A content chunk ending in a newline buffers that newline (pending
    // separator). A mid-stream retry reset discards it: the retry's first
    // segment must NOT inherit the dead attempt's spacing.
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "dead\n" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "retry" });

    // "dead" is unretractable scrollback (accepted ceiling), but no lone
    // separator newline was flushed between it and the retry.
    expect(stdoutWrites.join("")).toContain("dead");
    expect(stdoutWrites.join("")).toContain("retry");
    expect(stdoutWrites).not.toContain("\n");
  });

  it("control: WITHOUT a reset the buffered newline separates the segments", () => {
    // Pins the opposite behavior so the reset test above proves a real drop.
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "first\n" });
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "second" });
    expect(stdoutWrites).toContain("\n");
  });

  // ── Retry visibility: notice line + dead-bytes marker (gap pick #3) ──────

  it("the retry notice prints on stderr via SYSTEM_MESSAGE, one line", () => {
    sink.emit({
      type: OUTPUT_EVENT.SYSTEM_MESSAGE,
      content: "Provider error, retrying in 3s (attempt 2/4): HTTP 503 upstream",
    });
    expect(stderrWrites.join("")).toContain(
      "Provider error, retrying in 3s (attempt 2/4): HTTP 503 upstream",
    );
    expect(stdoutWrites).toHaveLength(0); // System mode rides the alt stream
  });

  it("stream reset marker: prints once at the duplication point when the dead attempt showed bytes", () => {
    // Mid-stream sequence as the agent emits it: dead chunk, reset, notice.
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "dead prose" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    sink.emit({
      type: OUTPUT_EVENT.SYSTEM_MESSAGE,
      content: "Provider error, retrying in 3s (attempt 2/4): HTTP 503 upstream",
    });

    const err = stderrWrites.join("");
    expect(err).toContain("-- stream failed mid-response; retrying --"); // the marker
    expect(err).toContain("Provider error, retrying in 3s"); // the notice rides on
    // Marker first: it lands at the reset (duplication point), the notice follows.
    expect(err.indexOf("stream failed mid-response")).toBeLessThan(
      err.indexOf("Provider error"),
    );
    // One marker line only, and the dead bytes stay in stdout scrollback (the
    // honest ceiling: a print stream cannot retract).
    expect(stderrWrites.filter((w) => w.includes("stream failed mid-response"))).toHaveLength(1);
    expect(stdoutWrites.join("")).toContain("dead prose");

    // A second reset with nothing new shown: no second marker, no re-print.
    stderrWrites.length = 0;
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites.join("")).toBe("");
  });

  it("stream reset marker: silent when the dead attempt showed nothing (invisible newlines only)", () => {
    // Trailing newlines buffer (never written); the reset drops them. Nothing
    // reached the terminal, so there is nothing the retry could duplicate.
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "\n\n" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites).toHaveLength(0);
    expect(stdoutWrites).toHaveLength(0);
  });

  it("stream reset marker: hidden thinking shows nothing, so a reset stays silent (both toggle shapes)", () => {
    // Config/CLI shape (--hide-thinking): the reasoning emit returns before
    // touching the pipeline, so the dead-bytes flag never flips.
    sink.hideThinking = true;
    sink.emit({ type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "hidden musing" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites).toHaveLength(0);
    expect(stdoutWrites).toHaveLength(0);

    // /thinking shape: SESSION_STATE hideThinking refreshes the sink's own
    // state; from then on the marker honors the new visibility.
    const s2 = new CliOutputSink({ palette: new ColorPalette({ use_colors: false }) });
    s2.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "hideThinking", value: true });
    s2.emit({ type: OUTPUT_EVENT.STREAMING_REASONING_CHUNK, content: "musing after toggle" });
    s2.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites.join("")).not.toContain("stream failed mid-response");
    expect(stdoutWrites.join("")).not.toContain("musing");
  });

  it("stream reset marker: a settled-live boundary settles the previous bytes (no false marker)", () => {
    // Iteration 1 streams prose and COMPLETES (token usage follows: the call
    // settled as a live response). Iteration 2 fails before streaming: the
    // reset must not claim iteration 1's visible prose as dead.
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "previous live answer" });
    sink.emit({
      type: OUTPUT_EVENT.TOKEN_USAGE,
      turns: 1,
      sessionPromptTokens: 1, sessionCachedTokens: 0, sessionCompletionTokens: 1,
      sessionTotalTokens: 2, promptTokens: 1, cachedTokens: 0, completionTokens: 1,
      totalTokens: 2, contextWindow: 1000,
    });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites.join("")).not.toContain("stream failed mid-response");

    // Control: without the boundary the same reset DOES print the marker.
    stdoutWrites.length = 0;
    stderrWrites.length = 0;
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "streaming now" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites.join("")).toContain("stream failed mid-response");
  });

  it("stream reset marker: the split sink writes nothing itself (the bridge commits it)", () => {
    // logRouter installed = split mode. The bridge owns the marker there
    // (resetStream's honest dead-bytes signal); printing from both would
    // double the line.
    const routed: string[] = [];
    sink.logRouter = (m: string) => routed.push(m);
    sink.emit({ type: OUTPUT_EVENT.STREAMING_CHUNK, content: "dead prose" });
    sink.emit({ type: OUTPUT_EVENT.STREAM_RESET });
    expect(stderrWrites.join("")).not.toContain("stream failed mid-response");
    expect(routed).toHaveLength(0);
  });

  it("emitTaskProgress writes progress to stderr", () => {
    sink.emit({ type: OUTPUT_EVENT.TASK_PROGRESS, taskId: "task-1", status: "running", message: "2/5 tasks" });
    expect(stderrWrites.some((w) => w.includes("task"))).toBe(true);
  });

  it("emitTaskProgress suppressed when no active tasks", () => {
    sink.emit({ type: OUTPUT_EVENT.TASK_PROGRESS, taskId: "task-1", status: "done", message: "completed" });
    expect(stdoutWrites).toHaveLength(0);
  });

  it("emitTokenUsage writes to stderr", () => {
    sink.emit({
      type: OUTPUT_EVENT.TOKEN_USAGE,
      sessionPromptTokens: 100,
      sessionCachedTokens: 50,
      sessionCompletionTokens: 200,
      sessionTotalTokens: 350,
      turns: 1,
      promptTokens: 100,
      cachedTokens: 50,
      completionTokens: 200,
      totalTokens: 350,
      contextWindow: 128000,
    });
    expect(stderrWrites.some((w) => w.includes("Token usage"))).toBe(true);
  });

  it("emitSessionState updates hideTools", () => {
    expect(sink.hideTools).toBeUndefined();
    sink.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "hideTools", value: true });
    expect(sink.hideTools).toBe(true);
  });

  it("emitSessionState updates hideThinking", () => {
    expect(sink.hideThinking).toBeUndefined();
    sink.emit({ type: OUTPUT_EVENT.SESSION_STATE, key: "hideThinking", value: true });
    expect(sink.hideThinking).toBe(true);
  });

  it("emitUserMessage renders content but never attachment file bodies", () => {
    sink.emit({
      type: OUTPUT_EVENT.USER_MESSAGE,
      content: "look at this",
      files: [{ path: "src/a.ts", content: "SECRET-FILE-CONTENT\nline two" }],
    });
    const out = stdoutWrites.join("") + stderrWrites.join("");
    expect(out).toContain("look at this");
    expect(out).not.toContain("SECRET-FILE-CONTENT");
  });

  it("reset writes reset code to stdout", () => {
    sink.reset();
    expect(stdoutWrites.some((w) => w.includes("\x1b[0m"))).toBe(true);
  });

  it("setPalette updates the palette", () => {
    const palette = new ColorPalette({ thinking: "red", use_colors: false });
    sink.setPalette(palette);
    expect(sink.palette).toBe(palette);
  });

  it("static resolve returns palette", async () => {
    const palette = await CliOutputSink.resolve(false, null, null);
    expect(palette.use_colors).toBe(false);
  });

  it("static resolve honors NO_COLOR and TERM=dumb", async () => {
    const savedNoColor = process.env.NO_COLOR;
    const savedTerm = process.env.TERM;
    try {
      delete process.env.NO_COLOR;
      process.env.TERM = "xterm-256color";
      expect((await CliOutputSink.resolve(true, null, null)).use_colors).toBe(true);

      process.env.NO_COLOR = "1";
      expect((await CliOutputSink.resolve(true, null, null)).use_colors).toBe(false);

      delete process.env.NO_COLOR;
      process.env.TERM = "dumb";
      expect((await CliOutputSink.resolve(true, null, null)).use_colors).toBe(false);
    } finally {
      if (savedNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = savedNoColor;
      if (savedTerm === undefined) delete process.env.TERM;
      else process.env.TERM = savedTerm;
    }
  });
});

describe("CliOutputSink spoof neutralization (SPF-1)", () => {
  let sink: CliOutputSink;
  let stdoutWrites: string[];

  beforeEach(() => {
    stdoutWrites = [];
    spyOn(process.stdout, "write").mockImplementation((s: string) => {
      stdoutWrites.push(s);
      return true;
    });
    sink = new CliOutputSink({
      palette: new ColorPalette({ use_colors: false }),
      toolCallDisplayFormat: "  -> {} {}",
    });
  });

  afterEach(() => {
    (process.stdout.write as any).mockRestore();
  });

  it("emitToolCall renders bidi/zero-width/ANSI in the input as visible tokens", () => {
    sink.emit({
      type: OUTPUT_EVENT.TOOL_CALL,
      toolName: "bash",
      input: '{"command":"rm -rf /\u200b* \u202e"}',
      toolCallId: "1",
    });
    const out = stdoutWrites.join("");
    expect(out).toContain("[U+200B]");
    expect(out).toContain("[U+202E]");
    expect(out).not.toContain("\u200b");
    expect(out).not.toContain("\u202e");
  });

  it("emitQuestion neutralizes model-supplied prompt, options and default", () => {
    sink.emit({
      type: OUTPUT_EVENT.QUESTION,
      questions: [
        {
          key: "k",
          prompt: "ok\u202e?",
          options: ["a\u001b[31mb"],
          default: "c\ufeffd",
        },
      ],
    });
    const out = stdoutWrites.join("");
    expect(out).toContain("[U+202E]");
    expect(out).toContain("[U+001B]");
    expect(out).toContain("[U+FEFF]");
    expect(out).not.toContain("\u202e");
  });
});

describe("inflightCallText (in-flight frame row)", () => {
  const plain = new ColorPalette({ use_colors: false });
  const bright = new ColorPalette({ use_colors: true, tool_call: "yellow" });

  it("complete args take the committed line's summarizer shape (single key bares)", () => {
    expect(inflightCallText("read", '{"path":"a.ts"}', plain)).toBe(" 🔧 read a.ts");
  });

  it("multi-key non-bash summarizes k: v", () => {
    expect(inflightCallText("read", '{"path":"a.ts","offset":1}', plain)).toBe(
      " 🔧 read path: a.ts · offset: 1",
    );
  });

  it("multi-key bash: cyan labels plus shell-lit command (same seams as the committed line)", () => {
    expect(inflightCallText("bash", '{"command":"ls -l","timeoutMs":5000}', bright, BASH_ARG_DISPLAY)).toBe(
      "\x1b[33m 🔧 bash \x1b[0m\x1b[36mcommand:\x1b[0m \x1b[36mls\x1b[0m -l\x1b[90m · \x1b[0m\x1b[36mtimeoutMs:\x1b[0m 5000\x1b[33m\x1b[0m",
    );
  });

  it("no argDisplay = no shell pass: a tool named bash rides the plain summary path", () => {
    expect(inflightCallText("bash", '{"command":"ls -l && echo hi"}', bright)).toBe(
      "\x1b[33m 🔧 bash \x1b[0mls -l && echo hi\x1b[33m\x1b[0m",
    );
  });

  it("multi-line command previews first line + size stub with the first-line hint", () => {
    expect(inflightCallText("bash", '{"command":"git status\\n&& git diff"}', bright, BASH_ARG_DISPLAY)).toBe(
      "\x1b[33m 🔧 bash \x1b[0m\x1b[36mgit\x1b[0m status… (2 lines, 22 chars)\x1b[33m\x1b[0m",
    );
  });

  it("partial (unparseable) args fold to one line: newlines collapse to spaces", () => {
    expect(inflightCallText("write", '{"path":"src/a.ts","content":"a\nb', plain)).toBe(
      ' 🔧 write {"path":"src/a.ts","content":"a b',
    );
  });

  it("the raw preview is rune-capped with an ellipsis", () => {
    const out = inflightCallText("write", '{"a":"' + "x".repeat(200), plain);
    const preview = out.slice(" 🔧 write ".length);
    expect(preview).toHaveLength(81); // 80 runes + ellipsis
    expect(preview).toBe('{"a":"' + "x".repeat(74) + "\u2026");
  });

  it("empty args render the name alone (no trailing space)", () => {
    expect(inflightCallText("now", "", plain)).toBe(" 🔧 now");
  });

  it("spoof lands before any ANSI: ESC-laden name/args never emit raw escapes", () => {
    const out = inflightCallText("ba\x1b[31msh", 'a\x1b]0;pwn', plain);
    expect(out).not.toContain("\x1b");
    expect(out).toContain("[U+001B]");
  });

  it("colors follow the palette only: use_colors false emits zero escapes", () => {
    const out = inflightCallText("bash", '{"command":"ls && echo hi"}', plain);
    expect(out).toBe(" 🔧 bash ls && echo hi");
    expect(out).not.toContain("\x1b");
  });

  it("base sink ignores TOOL_CALL_DELTA (frame-only event, byte identity)", () => {
    const writes: string[] = [];
    const out = spyOn(process.stdout, "write").mockImplementation((s: string) => {
      writes.push(s);
      return true;
    });
    const err = spyOn(process.stderr, "write").mockImplementation((s: string) => {
      writes.push(s);
      return true;
    });
    try {
      const sink2 = new CliOutputSink({ palette: new ColorPalette({ use_colors: false }) });
      sink2.emit({ type: OUTPUT_EVENT.TOOL_CALL_DELTA, index: 0, name: "bash", args: '{"command":"ls' });
      sink2.emit({ type: OUTPUT_EVENT.TOOL_CALL_DELTA, index: 0, name: "bash", args: '{"command":"ls"}' });
      expect(writes.join("")).toBe("");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

// ── The diff posture: a result whose tool DECLARES kind "diff" ─────────────
// The declaration opts a call in (no tool names in the sink), the cap bounds
// what lands in write-once scrollback, and everything else keeps today's
// bytes: no seam, no declaration, an unknown kind, or a failed call all render
// the generic result exactly as before.

const EDIT_DISPLAY: ToolDisplaySpec[] = [
  { kind: "diff", oldArg: "oldString", newArg: "newString", pathArg: "path" },
];
const APPEND_DISPLAY: ToolDisplaySpec[] = [
  { kind: "diff", source: "args", arg: "content", pathArg: "path" },
];

describe("CliOutputSink diff posture", () => {
  let stdoutWrites: string[];

  function makeSink(
    display?: (toolName: string) => ToolDisplaySpec[] | undefined,
    useColors = false,
  ): CliOutputSink {
    const s = new CliOutputSink({
      palette: new ColorPalette({ use_colors: useColors }),
      toolOutputFmt: "----\n{}\n----",
      showTokenUse: false,
      ...(display ? { display } : {}),
    });
    return s;
  }

  beforeEach(() => {
    stdoutWrites = [];
    spyOn(process.stdout, "write").mockImplementation((s: string) => {
      stdoutWrites.push(s);
      return true;
    });
    spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    (process.stdout.write as any).mockRestore();
    (process.stderr.write as any).mockRestore();
  });

  const okPart = (output: string, meta: Array<[string, string]> = []) => ({
    type: "tool-result",
    tool: "edit",
    status: "success",
    meta,
    error: null,
    hint: null,
    output,
  });

  const editEvent = (over: Record<string, unknown> = {}) => ({
    type: OUTPUT_EVENT.TOOL_RESULT,
    toolName: "edit",
    input: JSON.stringify({ path: "src/a.ts", oldString: "a\nb\nc", newString: "a\nB\nc" }),
    content: [okPart("Replaced 1 occurrence in src/a.ts")],
    toolCallId: "1",
    ...over,
  });

  it("commits the change itself: rows, header, and the tool's one-line answer", () => {
    makeSink(() => EDIT_DISPLAY).emit(editEvent() as never);
    const written = stdoutWrites.join("");
    expect(written).toBe("----\nsrc/a.ts +1 \u22121\n    1 a\n-   2 b\n+   2 B\n    3 c\nReplaced 1 occurrence in src/a.ts\n----");
    // The old folded-args story (a "3 lines, 12 chars" stub for oldString) is
    // gone from the result row: the diff replaced it.
    expect(written).not.toContain("lines,");
  });

  it("keeps today's bytes when nothing is declared (no seam, no parts, unknown kinds)", () => {
    const plain = "Replaced 1 occurrence in src/a.ts";
    const cases: Array<(n: string) => ToolDisplaySpec[] | undefined> = [
      () => undefined, // undeclared
      () => [], // an empty declaration
      () => [{ kind: "file" }, { kind: "tomorrow" }] as ToolDisplaySpec[], // kinds the terminal cannot draw
    ];
    for (const display of cases) {
      stdoutWrites = [];
      makeSink(display).emit(editEvent() as never);
      expect(stdoutWrites.join("")).toBe(`----\n${plain}\n----`);
    }
    // And a sink built without the seam at all (every pre-existing caller).
    stdoutWrites = [];
    makeSink().emit(editEvent() as never);
    expect(stdoutWrites.join("")).toBe(`----\n${plain}\n----`);
  });

  // The gate is positive (the part must ATTEST success), because failure
  // reaches the sink in shapes an error-field test cannot see. These are the
  // shapes core emits, built with core's own builders -- a false positive here
  // prints a never-written change with the real path and gutter numbers, the
  // worst thing this surface can produce.
  const thrown = buildResultPart(
    "Error executing tool edit: text not found in file.",
    "edit",
    false,
    "Use the exact text from read's output",
  );
  const denied = buildResultPart("User denied this tool call.", "edit", false);
  const handled = buildResultPart(
    "Tool call intercepted by a TOOL_CALL handler (verdict: handled); the tool did not run.",
    "edit",
    false,
  );
  it.each([
    [
      "ToolResult.toApiContent() failure",
      [{ ...okPart(""), status: "failure", error: "oldString not found", output: "" }],
      "Error: oldString not found",
    ],
    ["formatToolResult(thrown tool error)", [thrown], "Error executing tool edit: text not found in file."],
    ["formatToolResult(gate block)", [denied], "User denied this tool call."],
    ["formatToolResult(handled verdict)", [handled], "the tool did not run."],
    ["executor throw (bare string)", "Tool execution failed: EACCES: permission denied, open 'src/a.ts'", "Tool execution failed: EACCES"],
    ["parameter validation (bare string)", "Parameter validation error:\nmissing required property 'oldString'", "Parameter validation error:"],
    ["unknown tool (bare string)", "Unknown tool: edit", "Unknown tool: edit"],
    ["per-iteration limit skip (bare string)", "Skipped due to maxToolCallsPerIteration limit (5)", "Skipped due to maxToolCallsPerIteration limit (5)"],
    ["loop-stop skip (bare string)", "[skipped: loop stop requested]", "[skipped: loop stop requested]"],
    ["interrupted-call repair (bare string)", INTERRUPTED_TOOL_RESULT, INTERRUPTED_TOOL_RESULT],
  ])("keeps the generic posture for %s", (_shape, content, expectText) => {
    makeSink(() => EDIT_DISPLAY).emit(editEvent({ content }) as never);
    const written = stdoutWrites.join("");
    expect(written).toContain(expectText);
    // Neither side of the never-written change appears...
    expect(written).not.toContain("+   2 B");
    expect(written).not.toContain("src/a.ts +1");
  });

  it("keeps the tool's HINT line under the generic posture", () => {
    expect(thrown.hint).toBe("Use the exact text from read's output");
    makeSink(() => EDIT_DISPLAY).emit(editEvent({ content: [thrown] }) as never);
    expect(stdoutWrites.join("")).toContain("HINT: Use the exact text from read's output");
  });

  it("takes the posture for both attested success shapes", () => {
    // ToolResult.ok().toApiContent() shape (the fixture's okPart) ...
    makeSink(() => EDIT_DISPLAY).emit(editEvent() as never);
    expect(stdoutWrites.join("")).toContain("+   2 B");
    // ... and formatToolResult(payload, name, true), the plain-payload shape.
    stdoutWrites = [];
    makeSink(() => EDIT_DISPLAY).emit(
      editEvent({ content: [buildResultPart("Replaced 1 occurrence in src/a.ts", "edit", true)] }) as never,
    );
    expect(stdoutWrites.join("")).toContain("+   2 B");
  });

  it("numbers the gutter with the file line from the result's start_line meta", () => {
    makeSink(() => EDIT_DISPLAY).emit(
      editEvent({ content: [okPart("Replaced 1 occurrence in src/a.ts", [["start_line", "41"]])] }) as never,
    );
    const written = stdoutWrites.join("");
    expect(written).toContain("-  42 b");
    expect(written).toContain("+  42 B");
    // The meta dump is what the gutter already says: it does not ride twice.
    expect(written).not.toContain("META:");
  });

  it("renders an args-sourced write as adds and caps what lands in scrollback", () => {
    const body = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    makeSink(() => APPEND_DISPLAY).emit({
      type: OUTPUT_EVENT.TOOL_RESULT,
      toolName: "append",
      input: JSON.stringify({ path: "notes.md", content: body }),
      content: [okPart("Appended 359 bytes to notes.md")],
      toolCallId: "1",
    } as never);
    const rows = stdoutWrites.join("").replace("----\n", "").replace("\n----", "").split("\n");
    expect(rows[0]).toBe("notes.md +20");
    expect(rows[1]).toBe("+ line 0");
    expect(rows.filter((r) => r.startsWith("+ line"))).toHaveLength(20);
    expect(rows[rows.length - 2]).toBe("  \u2026 40 more changed lines");
    expect(rows[rows.length - 1]).toBe("Appended 359 bytes to notes.md");
  });

  it("paints rows through the palette and commits zero escape bytes with colors off", () => {
    makeSink(() => EDIT_DISPLAY, true).emit(editEvent() as never);
    const painted = stdoutWrites.join("");
    expect(painted).toContain("\x1b[31m-   2 b\x1b[0m");
    expect(painted).toContain("\x1b[32m+   2 B\x1b[0m");
    stdoutWrites = [];
    makeSink(() => EDIT_DISPLAY, false).emit(editEvent() as never);
    expect(stdoutWrites.join("")).not.toContain("\x1b");
  });

  it("neutralizes spoofing code points in the diff body it commits", () => {
    makeSink(() => EDIT_DISPLAY).emit(
      editEvent({
        input: JSON.stringify({
          path: "src/a.ts",
          oldString: "rm -rf /\u200b*",
          newString: "rm -rf /\u202e",
        }),
      }) as never,
    );
    const written = stdoutWrites.join("");
    expect(written).toContain("[U+200B]");
    expect(written).toContain("[U+202E]");
    expect(written).not.toContain("\u200b");
  });

  it("commits $& $` $' $$ in diff content literally, not as replace patterns", () => {
    // The block rides toolOutputFmt ("----\n{}\n----"), and String.replace
    // treats those four sequences as tokens in the replacement: without a
    // literal substitution `$&` becomes the matched "{}" and $` / $' splice
    // the template's own chrome into the middle of a file line -- so the
    // committed transcript would not be the bytes the tool wrote, and
    // model-authored content could forge the box delimiters. The approval
    // prompt (no template on the question seam) shows the row verbatim, and
    // the two surfaces must agree.
    const raw = `sed $& and $\`` + `$' and $$ and ${"z".repeat(5)}`;
    makeSink(() => EDIT_DISPLAY).emit(
      editEvent({ input: JSON.stringify({ path: "src/a.ts", oldString: "keep", newString: raw }) }) as never,
    );
    const written = stdoutWrites.join("");
    expect(written).toContain(`+   1 ${raw}`);
    expect(written).toContain("keep");
    expect(written).toContain("----\n");
    // The row is one line: no template chrome was spliced into its middle.
    const row = written.split("\n").find((r) => r.startsWith("+   1"))!;
    expect(row).toBe(`+   1 ${raw}`);
  });

  it("is still gated by hideTools", () => {
    const sink = makeSink(() => EDIT_DISPLAY);
    sink.hideTools = true;
    sink.emit(editEvent() as never);
    expect(stdoutWrites).toHaveLength(0);
  });
});

describe("the {} templaters substitute literally", () => {
  const hostile = `a $& b $\`` + `$' c $$ d $1`;
  it("formatToolResult keeps the result bytes intact", () => {
    expect(formatToolResult(hostile, "----\n{}\n----")).toBe(`----\n${hostile}\n----`);
    expect(formatToolResult(hostile, "{}")).toBe(hostile);
  });
  it("formatToolCall keeps both slots literal and never re-scans the name", () => {
    expect(formatToolCall("bash", hostile, " \ud83d\udd27 {} {}")).toBe(` \ud83d\udd27 bash ${hostile}`);
    // A name that itself contains "{}" must not swallow the args slot.
    expect(formatToolCall("x{}y", hostile, "{} -> {}")).toBe(`x{}y -> ${hostile}`);
    // More slots than values: the extra "{}" stays literal, as before.
    expect(formatToolCall("n", "a", "{} {} {}")).toBe("n a {}");
  });
  it("formatThinking keeps the reasoning bytes literal", () => {
    expect(formatThinking(hostile)).toBe(`[Thinking: ${hostile}]`);
  });
});
