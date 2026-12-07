// The webui hash route: ONE parser owns the fragment, because the login
// handoff token and the session route live in the SAME string. Pins the
// grammar (session alone, session + entry, each alone, malformed, empty), the
// session-id gate every route passes before it can reach a path, and the
// collision matrix -- a hash carrying both, and each one by itself.

import { describe, it, expect } from "bun:test";
import {
  buildSessionHash,
  readWebuiHash,
  sessionHrefToRoute,
} from "@extensions/webui/ui/session-route.ts";

describe("readWebuiHash: the session route", () => {
  it("a bare session route parses (no entry anchor)", () => {
    expect(readWebuiHash("#/session/abc-1")).toEqual({ token: null, route: { sessionId: "abc-1", entryIndex: null }, routeError: null });
  });

  it("the double-# anchor: the entry index is the part after the SECOND #", () => {
    const read = readWebuiHash("#/session/abc-1#3");
    expect(read.route).toEqual({ sessionId: "abc-1", entryIndex: 3 });
    expect(read.routeError).toBeNull();
  });

  it("entry 0 is a real entry, not an absent anchor", () => {
    expect(readWebuiHash("#/session/abc-1#0").route).toEqual({ sessionId: "abc-1", entryIndex: 0 });
  });

  it("a hash with neither is empty on both halves", () => {
    for (const hash of ["", "#", "#/", "#nope", "#tok-less"]) {
      const read = readWebuiHash(hash);
      expect(read.token).toBeNull();
      expect(read.route).toBeNull();
      expect(read.routeError).toBeNull();
    }
  });

  it("#session without the leading slash is not our route at all", () => {
    // Not a near miss to nurse: an unknown fragment is not an error.
    expect(readWebuiHash("#session/abc")).toEqual({ token: null, route: null, routeError: null });
  });
});

describe("readWebuiHash: malformed routes fail honestly", () => {
  const reasons: Array<[string, RegExp]> = [
    ["#/session/", /session id/i], // empty id
    ["#/session/..", /session id/i], // traversal
    ["#/session/../etc/passwd", /session id/i],
    ["#/session/a/b", /session id/i], // a separator is not in the id alphabet
    ["#/session/a%20b", /session id/i], // never decoded, never guessed
    ["#/session/-abc", /session id/i], // the alphabet starts alphanumeric
    ["#/session/abc#", /entry index/i], // empty anchor
    ["#/session/abc#-1", /entry index/i],
    ["#/session/abc#x", /entry index/i],
    ["#/session/abc#3.5", /entry index/i],
    ["#/session/abc#3#4", /entry index/i], // only one anchor is a route
    ["#/session/abc# 3", /entry index/i],
  ];
  for (const [hash, pattern] of reasons) {
    it(`refuses ${JSON.stringify(hash)}`, () => {
      const read = readWebuiHash(hash);
      expect(read.route).toBeNull();
      expect(read.routeError).toMatch(pattern);
    });
  }

  it("the refusal text carries the offending bytes, quoted", () => {
    expect(readWebuiHash("#/session/../etc").routeError).toContain("../etc");
  });
});

describe("readWebuiHash: the login handoff token", () => {
  it("the token alone still parses exactly as it always did", () => {
    expect(readWebuiHash("#tok=SECRET")).toEqual({ token: "SECRET", route: null, routeError: null });
  });

  it("BOTH halves in one hash: the token stops at the route segment", () => {
    const read = readWebuiHash("#tok=SECRET#/session/abc-1#3");
    expect(read.token).toBe("SECRET");
    expect(read.route).toEqual({ sessionId: "abc-1", entryIndex: 3 });
    expect(read.routeError).toBeNull();
  });

  it("the route alone never invents a token", () => {
    expect(readWebuiHash("#/session/abc-1#3").token).toBeNull();
  });

  it("a route-shaped token tail is route text, not a second token", () => {
    // Order is decided: the token PRECEDES the route. A hash that puts a
    // query after the anchor is malformed route text, and the honest word
    // goes to the user instead of a silently-swallowed parameter.
    const read = readWebuiHash("#/session/abc-1#3?tok=SECRET");
    expect(read.token).toBeNull();
    expect(read.route).toBeNull();
    expect(read.routeError).toMatch(/entry index/i);
  });

  it("an empty tok= is no token (unchanged)", () => {
    expect(readWebuiHash("#tok=").token).toBeNull();
  });

  it("a malformed route does not swallow the token beside it", () => {
    const read = readWebuiHash("#tok=SECRET#/session/../etc");
    expect(read.token).toBe("SECRET");
    expect(read.routeError).toMatch(/session id/i);
  });
});

describe("buildSessionHash", () => {
  it("round-trips both shapes", () => {
    expect(buildSessionHash("abc-1", null)).toBe("#/session/abc-1");
    expect(buildSessionHash("abc-1", 3)).toBe("#/session/abc-1#3");
    expect(readWebuiHash(buildSessionHash("abc-1", 3)).route).toEqual({ sessionId: "abc-1", entryIndex: 3 });
    expect(readWebuiHash(buildSessionHash("abc-1", null)).route).toEqual({ sessionId: "abc-1", entryIndex: null });
  });
});

describe("sessionHrefToRoute", () => {
  it("takes the fragment form an in-body link carries", () => {
    expect(sessionHrefToRoute("#/session/abc-1#3")).toEqual({ ok: true, route: { sessionId: "abc-1", entryIndex: 3 } });
  });

  it("reports a malformed route as a refusal, not as 'not mine'", () => {
    const read = sessionHrefToRoute("#/session/../etc");
    expect(read).not.toBeNull();
    expect(read!.ok).toBe(false);
  });

  it("every other href is not this handler's problem", () => {
    for (const href of ["#tok=SECRET", "#foo", "https://x.dev/#/session/abc", "file:///tmp/a", "/session/abc", ""]) {
      expect(sessionHrefToRoute(href)).toBeNull();
    }
  });
});