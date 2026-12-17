// Keepalive tests: src/extensions/websocket/keepalive.ts (the counter logic,
// on an injected clock) plus the createWsServer wiring that arms it at upgrade,
// resets it on pong and stops it at close. Deterministic: no real timers, no
// socket, no network. Pins:
//   - a ping fires every WS_PING_INTERVAL_MS
//   - a ponging socket survives arbitrarily many intervals
//   - a silent socket is closed after exactly WS_PONG_MISSES_BEFORE_CLOSE
//     intervals, with the app-level close code/reason
//   - a pong resets the miss run
//   - close stops the timer (no leak) and cannot double-close

import { describe, it, expect } from "bun:test";
import {
  SocketKeepalive,
  WS_KEEPALIVE_CLOSE_CODE,
  WS_KEEPALIVE_CLOSE_REASON,
} from "@extensions/websocket/keepalive.ts";
import { WS_PING_INTERVAL_MS, WS_PONG_MISSES_BEFORE_CLOSE } from "@extensions/websocket/constants.ts";
import { createWsServer } from "@extensions/websocket/server.ts";
import { createWsMockCore, createWsMockWs } from "../mocks/websocket.ts";
import type { HotdogServerSocket } from "@extensions/websocket/socket.ts";

class FakeClock {
  now = 0;
  #seq = 0;
  #timers: { at: number; seq: number; cb: () => void }[] = [];

  setTimer = (cb: () => void, ms: number): (() => void) => {
    const t = { at: this.now + ms, seq: this.#seq++, cb };
    this.#timers.push(t);
    return () => {
      this.#timers = this.#timers.filter((x) => x !== t);
    };
  };

  get armed(): number {
    return this.#timers.length;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = this.#timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.now = due.at;
      this.#timers = this.#timers.filter((t) => t !== due);
      due.cb();
    }
    this.now = target;
  }
}

function makeKeepalive() {
  const clock = new FakeClock();
  const closed: [number | undefined, string | undefined][] = [];
  let pings = 0;
  const ws = {
    readyState: 1,
    send: () => {},
    ping: () => {
      pings += 1;
      return true;
    },
    close: (code?: number, reason?: string) => {
      closed.push([code, reason]);
    },
  } as unknown as HotdogServerSocket<unknown>;
  const ka = new SocketKeepalive({ ws, setTimer: clock.setTimer });
  return { clock, closed, ka, pings: () => pings };
}

describe("SocketKeepalive", () => {
  it("pings on the interval", () => {
    const { clock, ka, pings } = makeKeepalive();
    ka.start();
    expect(pings()).toBe(0);
    clock.advance(WS_PING_INTERVAL_MS);
    expect(pings()).toBe(1);
    clock.advance(WS_PING_INTERVAL_MS);
    // The threshold tick closes instead of pinging.
    expect(pings()).toBe(1);
  });

  it("stays open across many intervals while the peer pongs", () => {
    const { clock, ka, closed, pings } = makeKeepalive();
    ka.start();
    for (let i = 0; i < 20; i++) {
      clock.advance(WS_PING_INTERVAL_MS);
      ka.onPong();
    }
    expect(closed).toEqual([]);
    expect(pings()).toBe(20);
  });

  it("closes a silent socket after exactly the miss threshold", () => {
    const { clock, ka, closed } = makeKeepalive();
    ka.start();
    clock.advance(WS_PING_INTERVAL_MS * (WS_PONG_MISSES_BEFORE_CLOSE - 1));
    expect(closed).toEqual([]);
    clock.advance(WS_PING_INTERVAL_MS);
    expect(closed).toEqual([[WS_KEEPALIVE_CLOSE_CODE, WS_KEEPALIVE_CLOSE_REASON]]);
  });

  it("a pong resets the miss run", () => {
    const { clock, ka, closed } = makeKeepalive();
    ka.start();
    clock.advance(WS_PING_INTERVAL_MS); // missed = 1
    ka.onPong();
    clock.advance(WS_PING_INTERVAL_MS); // missed = 1 again
    expect(closed).toEqual([]);
    clock.advance(WS_PING_INTERVAL_MS); // missed = 2 -> close
    expect(closed.length).toBe(1);
  });

  it("stop() clears the timer and cannot double-close", () => {
    const { clock, ka, closed } = makeKeepalive();
    ka.start();
    ka.stop();
    ka.stop();
    expect(clock.armed).toBe(0);
    clock.advance(WS_PING_INTERVAL_MS * 10);
    expect(closed).toEqual([]);
  });

  it("the closing tick leaves no timer behind", () => {
    const { clock, ka } = makeKeepalive();
    ka.start();
    clock.advance(WS_PING_INTERVAL_MS * WS_PONG_MISSES_BEFORE_CLOSE);
    expect(clock.armed).toBe(0);
  });
});

describe("createWsServer keepalive wiring", () => {
  it("arms at upgrade, resets on pong, stops at close", () => {
    const clock = new FakeClock();
    const server = createWsServer(createWsMockCore(), { keepaliveTimer: clock.setTimer });
    const ws = createWsMockWs();

    server.onUpgrade({ url: "/ws" }, ws);
    expect(clock.armed).toBe(1);

    clock.advance(WS_PING_INTERVAL_MS);
    expect(ws.ping).toHaveBeenCalledTimes(1);

    server.onPong(ws);
    clock.advance(WS_PING_INTERVAL_MS * (WS_PONG_MISSES_BEFORE_CLOSE - 1));
    expect(ws.close).not.toHaveBeenCalled();

    server.onClose(ws);
    expect(clock.armed).toBe(0);
    clock.advance(WS_PING_INTERVAL_MS * 10);
    expect(ws.close).not.toHaveBeenCalled();
  });
});