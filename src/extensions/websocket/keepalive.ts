// Per-socket keepalive: a ping on a fixed interval and a graceful close once
// the peer stops answering. The outbound path (ChannelHub.sendSafe) only
// checks readyState, so a client that stops reading -- suspended tab, slept
// laptop, black-holed network -- stays OPEN indefinitely and every broadcast
// frame queues in this process behind it; TCP never notices. A ping the peer
// must pong turns that silence into a close the client's own 3s reconnect (and
// its cursor re-attach) recovers from.
//
// One instance per upgraded socket, armed at upgrade and stopped at close (or
// on any path that drops the socket). The timer is injectable, the same seam
// the stream batcher uses, so the counter logic is testable with no socket and
// no real clock.

import { WS_PING_INTERVAL_MS, WS_PONG_MISSES_BEFORE_CLOSE } from "./constants.ts";
import { logger } from "@utils/logger.ts";
import type { HotdogServerSocket } from "./socket.ts";

/** Close code for a keepalive death: 4xxx is this extension's app-level
 *  range (4001 auth, 4003 session-create), and the client reconnects on any
 *  close, so the number only has to say why. */
export const WS_KEEPALIVE_CLOSE_CODE = 4008;
export const WS_KEEPALIVE_CLOSE_REASON = "Keepalive timeout";

export interface SocketKeepaliveOptions {
  ws: HotdogServerSocket<unknown>;
  /** Injectable timer for deterministic tests; returns the cancel. */
  setTimer?: (cb: () => void, ms: number) => () => void;
}

export class SocketKeepalive {
  #ws: HotdogServerSocket<unknown>;
  #setTimer: (cb: () => void, ms: number) => () => void;
  /** Consecutive intervals answered by no pong. */
  #missed = 0;
  #cancel: (() => void) | null = null;

  constructor(options: SocketKeepaliveOptions) {
    this.#ws = options.ws;
    this.#setTimer =
      options.setTimer ??
      ((cb, ms) => {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      });
  }

  /** Arm the interval (idempotent: a second start is a no-op). */
  start(): void {
    if (this.#cancel !== null) return;
    this.#cancel = this.#setTimer(() => this.#tick(), WS_PING_INTERVAL_MS);
  }

  /** A pong arrived: the peer is alive, the miss run restarts from zero. */
  onPong(): void {
    this.#missed = 0;
  }

  /** Stop the interval. Idempotent, so close paths cannot double-clear. */
  stop(): void {
    if (this.#cancel === null) return;
    this.#cancel();
    this.#cancel = null;
  }

  #tick(): void {
    this.#cancel = null;
    this.#missed += 1;
    if (this.#missed >= WS_PONG_MISSES_BEFORE_CLOSE) {
      // Graceful close, not terminate: the client sees a normal close and
      // reconnects on its own schedule.
      logger.warn(
        `[websocket] keepalive: no pong in ${this.#missed * WS_PING_INTERVAL_MS / 1000}s; closing socket (${WS_KEEPALIVE_CLOSE_CODE} ${WS_KEEPALIVE_CLOSE_REASON})`,
      );
      try {
        this.#ws.close(WS_KEEPALIVE_CLOSE_CODE, WS_KEEPALIVE_CLOSE_REASON);
      } catch {}
      return;
    }
    try {
      this.#ws.ping();
    } catch {}
    this.#cancel = this.#setTimer(() => this.#tick(), WS_PING_INTERVAL_MS);
  }
}