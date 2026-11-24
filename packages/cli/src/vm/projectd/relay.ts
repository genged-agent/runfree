// Egress relay core (VM runtime spec VM-BR-3, VM-BR-4, VM-MX-9; plan WP1.7,
// extended by WP2.6 with slots and session lifecycle).
//
//   agent VM rf.net mux                      proxy VM rf.net mux
//   guest-opened egress (8080) ──relay──▶ host-opened session stream 100000+slot
//
// The relay accepts only egress streams from agent VMs and forwards only to
// the proxy VM's session stream of that agent's slot (VM-BR-4). Before any
// proxy stream is opened it checks two caps: at most 256 relayed streams in
// all (VM-BR-3), half the proxy VM's 512-stream `rf.net` mux, so sessions
// can never take the streams the proxy needs for its own dialer and
// host-service opens (review R5); and at most 64 per session, so one agent
// cannot use up the relay (VM-MX-9). A refused stream is reset; nothing is
// opened on the proxy side. Half-close passes through both ways; a reset on
// either side resets the other.

import type { Duplex } from "node:stream";

import { MUX_MAX_STREAMS, MUX_SERVICES, sessionService } from "@runfree/runtime-contracts/vm-mux-frames";

import type { MuxStream } from "../mux.ts";

/** Half the proxy VM's mux: the other half stays for its dialer and host-service opens (review R5). */
export const RELAY_MAX_STREAMS = MUX_MAX_STREAMS / 2;
export const RELAY_SESSION_MAX_STREAMS = 64;

/** The proxy VM's rf.net mux, as the relay uses it. */
export type ProxySessionOpener = Readonly<{ open(service: number): Duplex }>;

export type RelayRefusal = "not-egress" | "detached" | "relay-cap" | "session-cap" | "proxy-refused";

export type EgressRelayOptions = Readonly<{
  proxy: ProxySessionOpener;
  maxStreams?: number;
  perSessionMax?: number;
  onRefused?(slot: number, reason: RelayRefusal, detail?: string): void;
}>;

/** One agent session's attachment to the relay. */
export type RelaySession = Readonly<{
  slot: number;
  /** Pass as the agent rf.net mux's `onOpen`. */
  onGuestOpen(stream: MuxStream): void;
  /** Live relayed streams of this session. */
  readonly live: number;
  /** Cuts the session (SESS-8): every relayed stream is reset, later opens are refused. */
  detach(): void;
}>;

function cleanlyDone(stream: Duplex): boolean {
  return stream.readableEnded && stream.writableFinished;
}

/** Joins two streams with half-close; a reset or error on one resets the other. */
export function spliceStreams(a: Duplex, b: Duplex, onDone: () => void): void {
  let open = 2;
  const settle = () => {
    open -= 1;
    if (open === 0) onDone();
  };
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    from.pipe(to);
    from.on("error", () => {
      if (!to.destroyed) to.destroy();
    });
    from.once("close", () => {
      if (!cleanlyDone(from) && !to.destroyed) to.destroy();
      settle();
    });
  }
}

export class EgressRelay {
  readonly #o: EgressRelayOptions;
  readonly #maxStreams: number;
  readonly #perSessionMax: number;
  #live = 0;

  constructor(options: EgressRelayOptions) {
    this.#o = options;
    this.#maxStreams = options.maxStreams ?? RELAY_MAX_STREAMS;
    this.#perSessionMax = options.perSessionMax ?? RELAY_SESSION_MAX_STREAMS;
  }

  /** Relayed streams over all sessions. */
  get live(): number {
    return this.#live;
  }

  attach(slot: number): RelaySession {
    const service = sessionService(slot);
    const streams = new Set<Duplex>();
    let detached = false;
    const refuse = (stream: MuxStream, reason: RelayRefusal, detail?: string) => {
      stream.on("error", () => {});
      stream.destroy();
      this.#o.onRefused?.(slot, reason, detail);
    };
    return {
      slot,
      get live() {
        return streams.size;
      },
      onGuestOpen: (stream: MuxStream) => {
        // VM-BR-4: the agent mux already refuses every other open; checked again here, before any proxy open.
        if (stream.opener !== "guest" || stream.service !== MUX_SERVICES.egress) return refuse(stream, "not-egress");
        if (detached) return refuse(stream, "detached");
        if (this.#live >= this.#maxStreams) return refuse(stream, "relay-cap");
        if (streams.size >= this.#perSessionMax) return refuse(stream, "session-cap");
        let upstream: Duplex;
        try {
          upstream = this.#o.proxy.open(service);
        } catch (error) {
          return refuse(stream, "proxy-refused", error instanceof Error ? error.message : String(error));
        }
        this.#live += 1;
        streams.add(stream);
        spliceStreams(stream, upstream, () => {
          this.#live -= 1;
          streams.delete(stream);
        });
      },
      detach: () => {
        detached = true;
        for (const stream of [...streams]) stream.destroy();
      },
    };
  }
}
