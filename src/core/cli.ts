// Core config flags come from core.config.json via ConfigRegistry.
// Only structural/meta flags are hardcoded here (--config, --model, --help, etc.).

import { CliError } from "./error.ts";
import { parseCliFlagKey, suggestCandidates } from "@utils/strings.ts";
import type { ConfigRegistry } from "./extensions/config.ts";
import type { CliFlagDef } from "./config/schema-types.ts";

export interface FlagEntry {
  short?: string | null;
  long: string;
  type: string;
  hasValue: boolean;
  structural?: boolean;
  isSubcommand?: boolean;
  /** See CliFlagDef.trailing: consume only as a trailing `<flag> <value>` pair. */
  trailing?: boolean;
  description?: string;
  parse?: (value: string) => unknown;
}

export interface ParsedCliOptions {
  config: string | null;
  configDir: string | null;
  model: string | null;
  aiUrl: string | null;
  apiKey: string | null;
  profile: string | null;
  provider: string | null;
  systemPromptTemplate: string | null;
  loud: boolean;
  wantsJson: boolean;
  version: boolean;
  help: boolean;
  subcommand: string | null;
  args: string[];
  prompt?: string;
  [key: string]: unknown;
}

// Structural flags that are NOT config values (config file paths, model selection, etc.)
// These are parsed directly and passed to the config resolver as CLI context.
const STRUCTURAL_FLAGS: CliFlagDef[] = [
  { short: "-f", long: "--config", type: "string", description: "Config file path" },
  { short: "-d", long: "--config-dir", type: "string", description: "Config directory" },
  { short: "-m", long: "--model", type: "string", description: "Model name" },
  { short: undefined, long: "--ai-url", type: "string", description: "AI URL" },
  { short: "-k", long: "--api-key", type: "string", description: "API key" },
  { short: "-l", long: "--loud", type: "boolean", description: "Print full JSON API responses" },
  { short: undefined, long: "--json", type: "boolean", description: "Output as JSON" },
  { short: "-v", long: "--version", type: "boolean", description: "Show version" },
  { short: "-h", long: "--help", type: "boolean", description: "Show help" },
];

// Comparison key for flag suggestions: strip dashes, lowercase, drop separators.
const flagSuggestKey = (name: string): string =>
  name.replace(/^-+/, "").toLowerCase().replace(/[-_]/g, "");

/** Suggestions from registered long flags for an unknown one. */
function suggestFlags(arg: string, flagMap: Map<string, FlagEntry>): string[] {
  const names = Array.from(flagMap.keys()).filter((k) => k.startsWith("--"));
  return suggestCandidates(arg, names, { normalize: flagSuggestKey });
}

export function parseArgs(
  configRegistry: ConfigRegistry | null = null,
  knownSubcommands: string[] | null = null,
): ParsedCliOptions {
  const args = process.argv.slice(2);
  const options: ParsedCliOptions = {
    config: null,
    configDir: null,
    model: null,
    aiUrl: null,
    apiKey: null,
    profile: null,
    provider: null,
    systemPromptTemplate: null,
    loud: false,
    wantsJson: false,
    version: false,
    help: false,
    subcommand: null,
    args: [],
  };

  if (configRegistry) {
    const extDefaults = configRegistry.buildDefaults();
    for (const [key] of Object.entries(extDefaults)) {
      options[key] = null;
    }
  }

  const flagMap = new Map<string, FlagEntry>();

  // Structural flags (always available, no config needed)
  for (const flag of STRUCTURAL_FLAGS) {
    const entry: FlagEntry = {
      ...flag,
      hasValue: flag.type !== "boolean",
      structural: true,
    };
    if (flag.short) flagMap.set(flag.short, entry);
    flagMap.set(flag.long, entry);
  }

  // Registered flags (from core schema + extensions via ConfigRegistry)
  if (configRegistry) {
    const registeredFlags = configRegistry.getCliFlags();
    for (const flag of registeredFlags) {
      // Spread so fields added to CliFlagDef reach the parser; this relay was
      // written field-by-field and silently dropped "isSubcommand" once.
      const entry: FlagEntry = {
        ...flag,
        type: flag.type || "string",
        hasValue: flag.hasValue ?? flag.type !== "boolean",
        long: flag.long,
        short: flag.short || null,
      };
      if (flag.short) flagMap.set(flag.short, entry);
      if (flag.long) flagMap.set(flag.long, entry);
    }
  }

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) break;
    const flagDef = flagMap.get(arg);

    if (flagDef) {
      // Trailing-only flags (cron's --worker-profile): consumed as a flag ONLY
      // in the last `<flag> <value>` pair position; anywhere else the token is
      // positional text, so a prompt may legitimately contain it.
      if (flagDef.trailing && i < args.length - 2) {
        options.args.push(arg);
        i++;
        continue;
      }
      if (flagDef.isSubcommand) {
        // A flag declared with "isSubcommand" in extension.json also selects
        // the subcommand named after it (--prompt -> "prompt"). Resolved here,
        // from static metadata, so main() can skip loading extensions when
        // nothing will run without stranding the flag it declares.
        const key = parseCliFlagKey(flagDef.long);
        options.subcommand = key;
        if (flagDef.hasValue) {
          if (i + 1 >= args.length) {
            throw CliError.MissingValue(arg);
          }
          options[key] = args[++i];
        }
        i++;
        continue;
      }

      if (!flagDef.hasValue) {
        const key = parseCliFlagKey(flagDef.long || arg);
        // Special mapping for --json flag
        const mappedKey = key === "json" ? "wantsJson" : key;
        options[mappedKey] = true;
        i++;
        continue;
      }

      if (i + 1 >= args.length) {
        throw CliError.MissingValue(arg);
      }

      const value = args[++i]!;

      let parsedValue: unknown = value;
      if (flagDef.type === "number" || flagDef.type === "int") {
        // Number(), not parseInt: the schema's "number" cast takes the full
        // numeric grammar (1e3, 0x20); parseInt truncated those to 1 and 0.
        const trimmed = value.trim();
        const n = Number(trimmed);
        if (trimmed === "" || !isFinite(n) || (flagDef.type === "int" && !Number.isInteger(n))) {
          throw CliError.InvalidValue(arg);
        }
        parsedValue = n;
      } else if (flagDef.type === "array") {
        parsedValue = value.split(",");
      } else if (typeof flagDef.parse === "function") {
        parsedValue = flagDef.parse(value);
      }

      const key = parseCliFlagKey(flagDef.long);
      options[key] = parsedValue;
      i++;
      continue;
    }

    if (arg.startsWith("-")) {
      // Fatal, not a warning: a dropped flag means the run proceeds with
      // wrong config and the user never connects the two.
      throw CliError.UnknownFlag(arg, suggestFlags(arg, flagMap));
    }

    if (!options.subcommand) {
      // Subcommand names come from the caller's cli:subcommandsRegister
      // registry (core + extensions own them); parseArgs holds no list.
      const isKnownSubcommand = knownSubcommands?.includes(arg) ?? false;

      if (isKnownSubcommand) {
        options.subcommand = arg;
      } else {
        throw CliError.UnknownSubcommand(arg);
      }
    } else {
      options.args.push(arg);
    }
    i++;
  }

  return options;
}

const HELP_TEXT = `hotdog - AI agent harness with tool calling support

Usage: hotdog                                  Interactive CLI (needs a terminal)
       hotdog -p "One-shot prompt"             One-shot prompt, then exit
       hotdog info
       hotdog show-prompt
       hotdog sessions show [--session-id <id>] [--json] [--tool-index]
       hotdog sessions delete <id>
       hotdog sessions cleanup [--older-than <days>]
       hotdog rescue [fix]                     Diagnose (and repair) config files
       hotdog prompt "One-shot prompt"         Same as -p

A bare prompt is not a subcommand: use -p/--prompt or the "prompt" subcommand.

Subcommands:
  <subcommands>

Options:
  -f, --config <path>       Config file path
  -d, --config-dir <path>   Config directory (overrides default ./config)
  -m, --model <name>        Model name
      --ai-url <url>        AI URL
  -k, --api-key <key>       API key
  -l, --loud                Print full JSON API responses
  --json                    Output as JSON
  -v, --version             Show version
  -h, --help                Show help
  <config_flags>`;

export function generateHelpText(
  configRegistry: { getCliHelpText: () => string | null } | null | undefined,
): string {
  let help = HELP_TEXT;

  if (configRegistry) {
    const configFlagsHelp = configRegistry.getCliHelpText();
    if (configFlagsHelp) {
      // trimStart: the placeholder line is already indented (see main.ts).
      help = help.replace("<config_flags>", configFlagsHelp.trimStart());
    } else {
      help = help.replace("\n  <config_flags>", "");
    }
  }

  return help;
}
