// The host's clock for a guest (VM runtime, macOS phase M): one stream on the
// mux `time` service of a VM's rf.ctl port.
//
//   host ── OPEN time ── "<Unix milliseconds>\n" ──▶ vsockbridge (root) ── clock_settime
//        ◀── "ok\n", FIN ──
//
// A Linux guest on Virtualization.framework has no clock device its kernel
// reads: it boots at 1970, so the proxy VM mints certificates no client
// accepts and refuses every upstream certificate. A guest paused while the
// Mac sleeps also falls behind. The host sends its time before anything in
// the guest needs it, and again later (the callers). On Linux the guest
// already reads QEMU's clock device; the same message keeps one path.
//
// The guest never sends a time: the service is host-opened only (muxMayOpen).

import type { Duplex } from "node:stream";

export const GUEST_TIME_REPLY = "ok\n";
export const GUEST_TIME_TIMEOUT_MS = 10_000;

/**
 * Sends `now()` to the guest and resolves once the guest answered `ok` (its
 * clock is set). Rejects on any other answer, a reset, an early end or the
 * timeout; the stream is closed either way.
 */
export function sendGuestTime(open: () => Duplex, o: Readonly<{ now?: () => number; timeoutMs?: number }> = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stream: Duplex;
    try {
      stream = open();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let got = "";
    let done = false;
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`the guest did not set its clock within ${o.timeoutMs ?? GUEST_TIME_TIMEOUT_MS} ms`)), o.timeoutMs ?? GUEST_TIME_TIMEOUT_MS);
    stream.on("data", (chunk: Buffer) => {
      got += chunk.toString("latin1");
      if (got === GUEST_TIME_REPLY) finish();
      else if (!GUEST_TIME_REPLY.startsWith(got)) finish(new Error("the guest answered the time message with something else"));
    });
    stream.once("error", (error: Error) => finish(new Error(`the guest refused the time message: ${error.message}`)));
    stream.once("end", () => finish(new Error("the guest closed the time stream before it answered")));
    stream.once("close", () => finish(new Error("the guest closed the time stream before it answered")));
    stream.write(`${Math.trunc((o.now ?? Date.now)())}\n`);
  });
}
