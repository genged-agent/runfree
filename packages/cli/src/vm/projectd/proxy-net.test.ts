import { Duplex, PassThrough } from "node:stream";

import { describe, expect, test } from "vitest";

import { hostServiceService, MUX_SERVICES } from "@runfree/runtime-contracts/vm-mux-frames";

import { HostServices } from "./host-services.ts";
import { DIALER_RESTART_MAX_MS, DIALER_RESTART_MIN_MS, type DialerHandle, type DialerLauncher, DialerSupervisor, ProxyNet, type SupervisorClock } from "./proxy-net.ts";

type FakeDialer = DialerHandle & { calls: string[]; exit(code?: number): void; exitedFlag: boolean };

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

function harness(o: { failStarts?: number; exitDuringReplay?: number } = {}) {
  const dialers: FakeDialer[] = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const logs: string[] = [];
  let now = 1_000;
  let failures = o.failStarts ?? 0;
  let replayExits = o.exitDuringReplay ?? 0;
  const clock: SupervisorClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return { cancel: () => (t.live = false) };
    },
  };
  const launcher: DialerLauncher = {
    socketPath: "/state/vm/dialer/dialer.sock",
    start: async (events) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("rfconfine refused");
      }
      const d: FakeDialer = {
        calls: [],
        exitedFlag: false,
        get exited() {
          return d.exitedFlag;
        },
        setAllowed: async (hosts) => {
          d.calls.push(`allow ${hosts.join(",")}`);
          if (replayExits > 0) {
            replayExits -= 1;
            d.exitedFlag = true;
            events.onExit(1, null);
            throw new Error("dialer exited (1)");
          }
          return 0;
        },
        setAudit: async (ms) => {
          d.calls.push(`audit ${ms}`);
          return 0;
        },
        stop: () => d.calls.push("stop"),
        kill: () => d.calls.push("kill"),
        exit: (code = 1) => {
          d.exitedFlag = true;
          events.onExit(code, null);
        },
      };
      dialers.push(d);
      return d;
    },
  };
  const supervisor = new DialerSupervisor(launcher, (l) => logs.push(l), clock);
  const connects: string[] = [];
  const net = new ProxyNet({
    dialer: supervisor,
    log: (l) => logs.push(l),
    connectDialer: (p) => {
      connects.push(p);
      const s = new PassThrough();
      return s as unknown as Duplex;
    },
  });
  const fire = () => {
    const live = timers.filter((t) => t.live);
    for (const t of live) t.live = false;
    for (const t of live) t.fn();
    return live.map((t) => t.ms);
  };
  return { supervisor, net, dialers, timers, logs, connects, fire, advance: (ms: number) => (now += ms) };
}

function guestStream(service: number): Duplex & { service: number; opener: "guest" } {
  const s = new PassThrough() as unknown as Duplex & { service: number; opener: "guest" };
  Object.assign(s, { service, opener: "guest" });
  return s;
}

describe("dialer supervisor", () => {
  test("streams attach only once a dialer is ready; before that they are reset with no connect", async () => {
    const h = harness();
    const early = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(early);
    expect(early.destroyed).toBe(true);
    expect(h.connects).toEqual([]);
    h.net.start();
    await settle();
    expect(h.supervisor.ready).toBe(true);
    const s = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(s);
    expect(s.destroyed).toBe(false);
    expect(h.connects).toEqual(["/state/vm/dialer/dialer.sock"]);
  });

  test("refusal then reclaim: a dialer exit fails dialer streams closed; the restart replays the allowlist and audit window before it serves", async () => {
    const h = harness();
    h.net.start();
    await settle();
    await h.supervisor.setAllowed(["api.example.com"]);
    await h.supervisor.setAudit(60_000);
    expect(h.dialers[0]?.calls).toEqual(["allow api.example.com", "audit 60000"]);

    h.dialers[0]?.exit(1);
    expect(h.supervisor.ready).toBe(false);
    const refused = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(refused);
    expect(refused.destroyed).toBe(true);
    expect(h.connects).toEqual([]);
    expect(h.logs.join("\n")).toMatch(/dialer exited \(1\); dialer streams are refused until it restarts/);

    // The restart waits for its backoff, then replays what the old dialer had (audit time keeps running).
    h.advance(10_000);
    expect(h.fire()).toEqual([DIALER_RESTART_MIN_MS]);
    await settle();
    expect(h.dialers).toHaveLength(2);
    expect(h.dialers[1]?.calls).toEqual(["allow api.example.com", "audit 50000"]);
    expect(h.supervisor.ready).toBe(true);
    const s = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(s);
    expect(s.destroyed).toBe(false);
    expect(h.connects).toHaveLength(1);
  });

  test("a dialer that exits during its replay is never ready; the next one is", async () => {
    const h = harness({ exitDuringReplay: 1 });
    await h.supervisor.setAllowed(["a.example"]);
    h.supervisor.start();
    await settle();
    expect(h.supervisor.ready).toBe(false);
    const refused = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(refused);
    expect(refused.destroyed).toBe(true);
    expect(h.fire()).toEqual([DIALER_RESTART_MIN_MS]);
    await settle();
    expect(h.dialers).toHaveLength(2);
    expect(h.dialers[1]?.calls).toEqual(["allow a.example"]);
    expect(h.supervisor.ready).toBe(true);
    expect(h.connects).toEqual([]);
  });

  test("start failures back off up to the cap and recover", async () => {
    const h = harness({ failStarts: 12 });
    h.supervisor.start();
    const delays: number[] = [];
    for (let i = 0; i < 12; i++) {
      await settle();
      delays.push(...h.fire());
    }
    await settle();
    expect(delays[0]).toBe(DIALER_RESTART_MIN_MS);
    expect(Math.max(...delays)).toBe(DIALER_RESTART_MAX_MS);
    expect(h.supervisor.ready).toBe(true);
    expect(h.supervisor.starts).toBe(13);
    expect(h.logs.filter((l) => l.startsWith("dialer start failed: rfconfine refused"))).toHaveLength(12);
  });

  test("close stops the dialer and never restarts it", async () => {
    const h = harness();
    h.net.start();
    await settle();
    h.net.close();
    expect(h.dialers[0]?.calls).toEqual(["stop"]);
    h.dialers[0]?.exit(0);
    expect(h.fire()).toEqual([]);
    expect(h.dialers).toHaveLength(1);
    const s = guestStream(MUX_SERVICES.dialer);
    h.net.onGuestOpen(s);
    expect(s.destroyed).toBe(true);
  });

  test("no dialer at all: every dialer stream is refused", () => {
    const logs: string[] = [];
    const net = new ProxyNet({ log: (l) => logs.push(l) });
    const s = guestStream(MUX_SERVICES.dialer);
    net.onGuestOpen(s);
    expect(s.destroyed).toBe(true);
    expect(logs).toEqual(["dialer stream refused: no dialer is ready"]);
  });
});

describe("the proxy VM rf.net mux options", () => {
  test("approvedHostServices reads the live approved ports at each call; host-service streams go to HostServices", () => {
    const hostServices = new HostServices({ deps: { connect: () => { throw new Error("no connect in this test"); }, setTimeout: () => ({ cancel: () => {} }) } });
    const net = new ProxyNet({ hostServices, log: () => {} });
    const { approvedHostServices, onOpen } = net.muxOptions();
    expect([...(approvedHostServices?.() ?? [])]).toEqual([]);
    hostServices.setApproved([5432]);
    expect([...(approvedHostServices?.() ?? [])]).toEqual([5432]);
    // An unapproved port: refused by HostServices, no connect.
    const s = guestStream(hostServiceService(6379));
    onOpen(s as never);
    expect(s.destroyed).toBe(true);
  });
});
