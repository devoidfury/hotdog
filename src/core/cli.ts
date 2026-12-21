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
  /** Trailing-only: consumed from the tail of argv, as a trailing boolean or
   *  a trailing `<flag> <value>` pair (see the pre-pass in parseArgs). */
  trailing?: boolean;
  /** Subcommands that declare this trailing flag; a trailing flag is consumed
   *  only for those, and is UnknownFlag for any other subcommand. */
  subcommands?: string[];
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
function suggestFlags(
  arg: string,
  flagMap: Map<string, FlagEntry>,
  subcommand: string | null = null,
): string[] {
  const names = Array.from(flagMap.keys()).filter((k) => {
    if (!k.startsWith("--")) return false;
    const def = flagMap.get(k);
    return def !== undefined && (!def.trailing || trailingOwnedBy(def, subcommand));
  });
  return suggestCandidates(arg, names, { normalize: flagSuggestKey });
}

/** A trailing flag is consumed only by the subcommands that declare it; for
 *  any other subcommand the token is not a known flag (UnknownFlag), so a
 *  neighboring subcommand never silently swallows it. Absent subcommands =
 *  global (any command may use it). */
function trailingOwnedBy(def: FlagEntry, subcommand: string | null): boolean {
  return !def.subcommands || def.subcommands.includes(subcommand ?? "");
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

  const rejectUnownedTrailingFlag = (arg: string, subcommand: string | null): void => {
    const def = flagMap.get(arg);
    if (def?.trailing && !trailingOwnedBy(def, subcommand)) {
      throw CliError.UnknownFlag(arg, suggestFlags(arg, flagMap, subcommand));
    }
  };

  // Trailing-only flags (cron's --once, --worker-profile) are consumed from
  // the END of argv, never from inside it: trailing booleans first, then one
  // trailing `<flag> <value>` pair, repeated so a boolean and a pair combine
  // in either order. Everything before the region is positional text, so a
  // prompt may legitimately contain the token anywhere but the tail.
  //
  // Recognized NON-trailing (global) flags do not end the region: the scan
  // steps over a global boolean, or over a global value flag together with
  // the one token after it, and keeps lifting. Decision, per the M1 review:
  // CONSUME wherever the tail stays pure flag syntax -- `p --once --json` is
  // one-shot + JSON, never a recurring task whose prompt ate "--once". A
  // token is only ever lifted as a flag when it names a recognized flag; the
  // first unexplained word ends the region (mid-prompt `--once` untouched),
  // and a value flag left without its value reports MissingValue instead of
  // silently swallowing the trailing flag. For a subcommand that does not
  // own the trailing flag, a lifted token is the usual UnknownFlag error --
  // error, never a silent fold.
  let tail = args.length;
  let leftmostLift = args.length;
  let sawValuePair = false;
  let danglingValueIndex = -1;
  for (;;) {
    while (tail > 0) {
      const last = args[tail - 1];
      const def = last !== undefined ? flagMap.get(last) : undefined;
      if (def?.trailing && !def.hasValue) {
        tail--;
        leftmostLift = tail;
        continue;
      }
      break;
    }
    if (tail >= 2) {
      const def = flagMap.get(args[tail - 2]!);
      if (def?.trailing && def.hasValue) {
        tail -= 2;
        leftmostLift = tail;
        sawValuePair = true;
        continue;
      }
    }
    if (tail > 0) {
      const over = flagMap.get(args[tail - 1]!);
      if (over && !over.trailing && !over.hasValue) {
        tail--;
        continue;
      }
    }
    if (tail >= 2 && !flagMap.has(args[tail - 1]!)) {
      const over = flagMap.get(args[tail - 2]!);
      if (over && !over.trailing && over.hasValue) {
        tail -= 2;
        continue;
      }
    }
    break;
  }
  // Steps over global flags alone create no region: without at least one
  // lifted trailing flag, tail stays at the end and everything before it is
  // positional exactly as before.
  tail = leftmostLift;
  // If the suffix contains only booleans, a value flag immediately before it
  // has no value and must remain in the flag region so the main loop reports
  // MissingValue. If a pair was lifted, the token before the suffix is
  // positional prompt text instead.
  if (!sawValuePair && tail > 0) {
    const index = tail - 1;
    const def = flagMap.get(args[index]!);
    if (def?.trailing && def.hasValue) {
      danglingValueIndex = index;
      tail--;
    }
  }

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) break;
    const flagDef = flagMap.get(arg);

    if (flagDef) {
      // Before a subcommand exists, a scoped trailing flag is not positional
      // text: reject it instead of appending it to options.args. Once a prompt
      // has started, keep flag-like tokens outside the trailing region intact.
      if (!options.subcommand) rejectUnownedTrailingFlag(arg, options.subcommand);
      // Trailing-only flags: consumed as a flag ONLY inside the trailing
      // region above; anywhere else the token is positional text.
      if (flagDef.trailing && i < tail) {
        options.args.push(arg);
        i++;
        continue;
      }
      // A trailing flag belongs only to the subcommands that declare it; for
      // any other subcommand it is not a known flag, so it throws UnknownFlag
      // exactly as it did before trailing flags existed (no silent loss).
      if (flagDef.trailing && !trailingOwnedBy(flagDef, options.subcommand)) {
        throw CliError.UnknownFlag(arg, suggestFlags(arg, flagMap, options.subcommand));
      }
      if (i === danglingValueIndex) {
        throw CliError.MissingValue(arg);
      }
      // A value flag must not consume a scoped trailing flag as its value
      // before the subcommand has been selected (notably --prompt --once).
      if (flagDef.hasValue && !options.subcommand && i + 1 < args.length) {
        rejectUnownedTrailingFlag(args[i + 1]!, options.subcommand);
      }
      // Do not let an earlier value flag steal a token lifted into the
      // trailing region; its own value is missing instead. The crossing test
      // is positional: a value flag the scan walked over (it sits INSIDE the
      // region, with its own value token beside it) is not a thief.
      if (flagDef.hasValue && !flagDef.trailing && i < tail && i + 1 >= tail) {
        throw CliError.MissingValue(arg);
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
      throw CliError.UnknownFlag(arg, suggestFlags(arg, flagMap, options.subcommand));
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
