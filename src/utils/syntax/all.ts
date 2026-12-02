/**
 * Eager registration sibling: imports every built-in def and registers it
 * in full (scanner + metadata) at import time. This is the node side of the
 * lazy registry: node entry points that answer synchronously -- the CLI
 * code-render path, the split renderer's markdown pass -- import it so
 * getTokenizer keeps answering exactly as it always did, and the test layer
 * preloads it (bunfig [test] preload) so every suite sees a complete
 * registry. The webui bundle must NEVER reach this file: the client loads
 * scanners one chunk at a time through ensureTokenizer.
 */
import { registerSyntax, type SyntaxDef } from "./index.ts";
import { C_SYNTAX } from "./c.ts";
import { CMAKE_SYNTAX } from "./cmake.ts";
import { CPP_SYNTAX } from "./cpp.ts";
import { CRYSTAL_SYNTAX } from "./crystal.ts";
import { CS_SYNTAX } from "./cs.ts";
import { CSS_SYNTAX } from "./css.ts";
import { DART_SYNTAX } from "./dart.ts";
import { DIFF_SYNTAX } from "./diff.ts";
import { DOCKERFILE_SYNTAX } from "./dockerfile.ts";
import { ELIXIR_SYNTAX } from "./elixir.ts";
import { ENV_SYNTAX } from "./env.ts";
import { ERLANG_SYNTAX } from "./erlang.ts";
import { GITIGNORE_SYNTAX } from "./gitignore.ts";
import { GO_SYNTAX } from "./go.ts";
import { GRAPHQL_SYNTAX } from "./graphql.ts";
import { GROOVY_SYNTAX } from "./groovy.ts";
import { HCL_SYNTAX } from "./hcl.ts";
import { HTML_SYNTAX } from "./html.ts";
import { INI_SYNTAX } from "./ini.ts";
import { JAVA_SYNTAX } from "./java.ts";
import { JAVASCRIPT_SYNTAX } from "./javascript.ts";
import { JSON_SYNTAX } from "./json.ts";
import { KOTLIN_SYNTAX } from "./kotlin.ts";
import { LUA_SYNTAX } from "./lua.ts";
import { MAKE_SYNTAX } from "./make.ts";
import { NIX_SYNTAX } from "./nix.ts";
import { PHP_SYNTAX } from "./php.ts";
import { PROTOBUF_SYNTAX } from "./protobuf.ts";
import { PYTHON_SYNTAX } from "./python.ts";
import { RUBY_SYNTAX } from "./ruby.ts";
import { RUST_SYNTAX } from "./rust.ts";
import { SCSS_SYNTAX } from "./scss.ts";
import { SHELL_SYNTAX } from "./shell.ts";
import { SQL_SYNTAX } from "./sql.ts";
import { SWIFT_SYNTAX } from "./swift.ts";
import { TOML_SYNTAX } from "./toml.ts";
import { TYPESCRIPT_SYNTAX } from "./typescript.ts";
import { XML_SYNTAX } from "./xml.ts";
import { YAML_SYNTAX } from "./yaml.ts";
import { ZIG_SYNTAX } from "./zig.ts";

const ALL: readonly SyntaxDef[] = [
  SHELL_SYNTAX,
  YAML_SYNTAX,
  JSON_SYNTAX,
  CSS_SYNTAX,
  HTML_SYNTAX,
  TOML_SYNTAX,
  INI_SYNTAX,
  XML_SYNTAX,
  PYTHON_SYNTAX,
  JAVASCRIPT_SYNTAX,
  TYPESCRIPT_SYNTAX,
  C_SYNTAX,
  DOCKERFILE_SYNTAX,
  GO_SYNTAX,
  SQL_SYNTAX,
  MAKE_SYNTAX,
  ENV_SYNTAX,
  GITIGNORE_SYNTAX,
  GRAPHQL_SYNTAX,
  LUA_SYNTAX,
  RUST_SYNTAX,
  PHP_SYNTAX,
  JAVA_SYNTAX,
  CS_SYNTAX,
  RUBY_SYNTAX,
  KOTLIN_SYNTAX,
  GROOVY_SYNTAX,
  DART_SYNTAX,
  CPP_SYNTAX,
  SWIFT_SYNTAX,
  CMAKE_SYNTAX,
  ZIG_SYNTAX,
  ELIXIR_SYNTAX,
  DIFF_SYNTAX,
  CRYSTAL_SYNTAX,
  ERLANG_SYNTAX,
  HCL_SYNTAX,
  SCSS_SYNTAX,
  NIX_SYNTAX,
  PROTOBUF_SYNTAX,
];

for (const def of ALL) registerSyntax(def);
