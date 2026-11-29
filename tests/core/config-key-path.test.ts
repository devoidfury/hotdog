// The house key-path grammar (src/core/config/key-path.ts): rescue and the
// settings editor share one parser/formatter pair, so the wire spelling and
// the locator target can never drift.

import { describe, it, expect } from "bun:test";
import { formatKeyPath, parseKeyPath, type KeySeg } from "@core/config/key-path.ts";

describe("formatKeyPath", () => {
  it("prints the house addressing format", () => {
    expect(formatKeyPath([])).toBe("");
    expect(formatKeyPath(["webui", "port"])).toBe("webui.port");
    expect(formatKeyPath(["providers", 0, "url"])).toBe("providers[0].url");
    expect(formatKeyPath(["a", 0, 1])).toBe("a[0][1]");
  });
});

describe("parseKeyPath", () => {
  it("accepts the grammar", () => {
    expect(parseKeyPath("webui.port")).toEqual(["webui", "port"]);
    expect(parseKeyPath("providers[0].url")).toEqual(["providers", 0, "url"]);
    expect(parseKeyPath("a[0][1]")).toEqual(["a", 0, 1]);
    expect(parseKeyPath("mcpServers[12].env")).toEqual(["mcpServers", 12, "env"]);
  });
  it("refuses anything the locator could not express", () => {
    expect(parseKeyPath("")).toBeNull();
    expect(parseKeyPath("a..b")).toBeNull();
    expect(parseKeyPath("a.")).toBeNull();
    expect(parseKeyPath("[0]")).toBeNull();
    expect(parseKeyPath("a[")).toBeNull();
    expect(parseKeyPath("a[b]")).toBeNull();
    expect(parseKeyPath("a[0]b")).toBeNull();
  });
});

describe("format/parse round trip", () => {
  it("grammar-safe paths re-parse to their segments", () => {
    const cases: KeySeg[][] = [
      ["logLevel"],
      ["webui", "port"],
      ["providers", 0, "apiKey"],
      ["mcpServers", 999999, "env", "TOKEN"],
      ["compaction", "strategy"],
    ];
    for (const segs of cases) expect(parseKeyPath(formatKeyPath(segs))).toEqual(segs);
  });
  it("index bounds: digits only, 1-6 of them", () => {
    expect(parseKeyPath("a[123456]")).toEqual(["a", 123456]);
    expect(parseKeyPath("a[1234567]")).toBeNull();
    expect(parseKeyPath("a[-1]")).toBeNull();
    expect(parseKeyPath("a[01]")).toEqual(["a", 1]);
  });
});
