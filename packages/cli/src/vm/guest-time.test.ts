import { Duplex } from "node:stream";

import { describe, expect, test } from "vitest";

import { MUX_SERVICES, muxMayOpen } from "@runfree/runtime-contracts/vm-mux-frames";

import { sendGuestTime } from "./guest-time.ts";

/** A fake time stream: records what the host wrote and answers with `reply` (or acts on `then`). */
function fakeStream(reply: string | undefined, then?: (d: Duplex) => void): { stream: Duplex; written: string[] } {
  const written: string[] = [];
  const stream: Duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _e, cb) {
      written.push(chunk.toString());
      if (reply !== undefined) setImmediate(() => stream.push(reply));
      if (then) setImmediate(() => then(stream));
      cb();
    },
  });
  return { stream, written };
}

describe("the host's time message to a guest", () => {
  test("writes one line of whole Unix milliseconds and resolves on the guest's ok; the stream is closed", async () => {
    const f = fakeStream("ok\n");
    await sendGuestTime(() => f.stream, { now: () => 1796113242743.9 });
    expect(f.written).toEqual(["1796113242743\n"]);
    expect(f.stream.destroyed).toBe(true);
  });

  test("the answer may arrive in pieces", async () => {
    const f = fakeStream(undefined, (d) => {
      d.push("o");
      setImmediate(() => d.push("k\n"));
    });
    await sendGuestTime(() => f.stream);
  });

  test("anything but ok is a failure: another answer, a reset, an early end, silence, a refused open", async () => {
    await expect(sendGuestTime(() => fakeStream("no\n").stream)).rejects.toThrow(/something else/);
    await expect(sendGuestTime(() => fakeStream("ok\nmore").stream)).rejects.toThrow(/something else/);
    await expect(sendGuestTime(() => fakeStream(undefined, (d) => d.destroy(new Error("reset"))).stream)).rejects.toThrow(/refused the time message: reset/);
    await expect(sendGuestTime(() => fakeStream(undefined, (d) => d.push(null)).stream)).rejects.toThrow(/closed the time stream/);
    const silent = fakeStream(undefined);
    await expect(sendGuestTime(() => silent.stream, { timeoutMs: 20 })).rejects.toThrow(/did not set its clock within 20 ms/);
    expect(silent.stream.destroyed).toBe(true);
    await expect(
      sendGuestTime(() => {
        throw new Error("mux closed");
      }),
    ).rejects.toThrow(/mux closed/);
  });
});

describe("who may open the time service (VM-MX-7)", () => {
  test("the host, on the agent's and the proxy's rf.ctl; never the guest, never rf.net, never the converter", () => {
    const t = MUX_SERVICES.time;
    expect(muxMayOpen("agent", "rf.ctl", "host", t, "any")).toBe(true);
    expect(muxMayOpen("proxy", "rf.ctl", "host", t, "any")).toBe(true);
    for (const vm of ["agent", "proxy", "converter"] as const) {
      for (const port of ["rf.ctl", "rf.net"] as const) {
        expect(muxMayOpen(vm, port, "guest", t, "any"), `${vm} ${port} guest`).toBe(false);
      }
      expect(muxMayOpen(vm, "rf.net", "host", t, "any"), `${vm} rf.net host`).toBe(false);
    }
    expect(muxMayOpen("converter", "rf.ctl", "host", t, "any")).toBe(false);
  });
});
