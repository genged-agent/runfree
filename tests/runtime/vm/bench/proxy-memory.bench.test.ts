// Proxy process memory for large bodies (VM runtime spec VM-PX-13, O2; plan
// WP7.3), measured on the compiled proxy binary running on the host, where
// its RSS can be read directly: the same binary the proxy VM image carries
// (D25), the same method as the Bun spike (`local/spike-vm-runtime/bun-proxy`),
// so the numbers compare. The in-VM counterpart (guest RAM against the 1 GiB
// cap) is proxy-vm.bench.test.ts.
//
//   client ─CONNECT 127.0.0.1:443─▶ proxy ─TLS (project CA)─ request to a local HTTPS upstream
//     upload: POST <n> MiB, the upstream counts and answers
//     download: GET /big?mb=<n>, the upstream streams
//
// Both a trusted upstream (NODE_EXTRA_CA_CERTS) and an untrusted one are
// measured for one upload size: if the peaks match, the body is buffered
// before the upstream connection, and the in-VM measurement (whose local
// upstream the image's CA bundle does not trust) is valid for peak RSS.

import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, test } from "vitest";

import { createUpstreamCertificate, openConnectTunnel, type RunningProxy, startProxy, tlsHandshakeOverTunnel } from "../../../../packages/proxy/src/server.test-harness.ts";
import { BENCH_DEADLINE_MS, MIB, r1, record, RssSampler, rssMiB, sleep } from "./support.ts";

const BENCH = "proxy-memory";
const POLICY = { hosts: ["127.0.0.1"], tokens: {}, writeApproval: "allow" };

type Upstream = { certPath: string; port: number; received: number[]; stop(): Promise<void> };

/** Local HTTPS upstream: `/upload` counts a body; `/big?mb=N` streams N MiB. */
async function upstream(): Promise<Upstream> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rfbench-up-"));
  const { certPath, keyPath } = createUpstreamCertificate(dir);
  const chunk = Buffer.alloc(64 * 1024, 120);
  const received: number[] = [];
  const server = https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, (req, res) => {
    const u = new URL(req.url ?? "/", "https://x");
    if (u.pathname === "/big") {
      let left = Number(u.searchParams.get("mb")) * MIB;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(left) });
      const pump = (): void => {
        while (left > 0) {
          left -= chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }
    if (u.pathname === "/upload") {
      let n = 0;
      req.on("data", (d: Buffer) => (n += d.length));
      req.on("end", () => {
        received.push(n);
        res.end(JSON.stringify({ n }));
      });
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    certPath,
    port: (server.address() as { port: number }).port,
    received,
    stop: () => new Promise((r) => server.close(() => r(undefined))),
  };
}

type Transfer = { ms: number; bytes: number; status: string };

/** One request through the proxy's CONNECT + MITM path, the body streamed in 1 MiB writes. */
async function request(proxyPort: number, upPort: number, o: { path: string; method?: string; bodyBytes?: number }): Promise<Transfer> {
  const t0 = performance.now();
  const tunnel = await openConnectTunnel({ authority: "127.0.0.1:443", proxyPort });
  if (tunnel.head.statusCode !== 200) throw new Error(`CONNECT ${tunnel.head.statusCode}`);
  const s = await tlsHandshakeOverTunnel(tunnel.socket);
  const bodyBytes = o.bodyBytes ?? 0;
  s.write(
    [
      `${o.method ?? "GET"} https://127.0.0.1:${upPort}${o.path} HTTP/1.1`,
      `Host: 127.0.0.1:${upPort}`,
      ...(bodyBytes > 0 ? [`Content-Length: ${bodyBytes}`, "Content-Type: application/octet-stream"] : []),
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
  );
  if (bodyBytes > 0) {
    const chunk = Buffer.alloc(MIB, 121);
    for (let sent = 0; sent < bodyBytes; sent += MIB) {
      if (!s.write(chunk.subarray(0, Math.min(MIB, bodyBytes - sent)))) await new Promise((r) => s.once("drain", r));
    }
  }
  let bytes = 0;
  let head = "";
  await new Promise<void>((resolve, reject) => {
    s.on("data", (d: Buffer) => {
      if (head.length < 64) head += d.toString("latin1", 0, 64);
      bytes += d.length;
    });
    s.once("end", resolve);
    s.once("close", resolve);
    s.once("error", reject);
  });
  return { ms: performance.now() - t0, bytes, status: head.split("\r\n")[0] ?? "" };
}

let proxy: RunningProxy | undefined;
let up: Upstream | undefined;

afterAll(async () => {
  await proxy?.stop();
  await up?.stop();
});

async function measure(label: string, run: () => Promise<Transfer[]>): Promise<{ peakMiB: number; transfers: Transfer[] }> {
  const pid = (proxy as RunningProxy & { pid?: number }).pid ?? proxyPid();
  const sampler = new RssSampler([pid], 10);
  const transfers = await run();
  const { peakMiB } = sampler.stop();
  await sleep(2_000);
  const settledMiB = r1(rssMiB(pid));
  record({
    bench: BENCH,
    item: label,
    value: { peakRssMiB: peakMiB[0], settledRssMiB: settledMiB, transfers: transfers.map((t) => ({ s: r1(t.ms / 1000), bytes: t.bytes, status: t.status })) },
    method: "compiled proxy binary on the host; VmRSS sampled every 10 ms during the transfer; settled RSS 2 s after",
  });
  return { peakMiB: peakMiB[0] as number, transfers };
}

/** The proxy server's pid: the harness spawns the binary directly, so it is this process's child listening on the proxy port. */
function proxyPid(): number {
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (ppid === process.pid && cmd.includes("runfree-proxy-test")) return Number(entry);
    } catch {
      // Gone.
    }
  }
  throw new Error("no proxy child found");
}

/** A fresh proxy (cold heap) trusting the upstream unless `untrusted`. */
async function freshProxy(o: { untrusted?: boolean } = {}): Promise<void> {
  await proxy?.stop();
  proxy = await startProxy({ policy: POLICY, ...(o.untrusted ? {} : { extraEnv: { NODE_EXTRA_CA_CERTS: (up as Upstream).certPath } }) });
  await sleep(1_500);
}

describe("VM-PX-13 large bodies, proxy process on the host", () => {
  test(
    "idle; 128 MiB and 256 MiB uploads, two concurrent 256 MiB uploads, 256 MiB download, two concurrent 256 MiB downloads; each on a fresh proxy (cold) and in one long-lived proxy (warm); trusted vs untrusted upstream",
    async () => {
      up = await upstream();
      await freshProxy();
      record({ bench: BENCH, item: "proxy idle RSS", value: { rssMiB: r1(rssMiB(proxyPid())) }, method: "VmRSS 1.5 s after the proxy reported listening" });
      const upPort = up.port;
      const upload = (mib: number) => request((proxy as RunningProxy).port, upPort, { path: "/upload", method: "POST", bodyBytes: mib * MIB });
      const download = (mib: number) => request((proxy as RunningProxy).port, upPort, { path: `/big?mb=${mib}` });
      const completed = (ts: Transfer[], what: string): void => {
        for (const t of ts) if (!t.status.startsWith("HTTP/1.1 200")) throw new Error(`${what} did not complete: ${t.status}`);
      };
      const scenarios: [string, () => Promise<Transfer[]>][] = [
        ["upload 128 MiB", async () => [await upload(128)]],
        ["upload 256 MiB", async () => [await upload(256)]],
        ["two concurrent 256 MiB uploads", () => Promise.all([upload(256), upload(256)])],
        ["download 256 MiB", async () => [await download(256)]],
        ["two concurrent 256 MiB downloads", () => Promise.all([download(256), download(256)])],
        ["one 256 MiB upload and one 256 MiB download, concurrent", () => Promise.all([upload(256), download(256)])],
      ];
      // Cold: a fresh process per scenario, so the peak is the scenario's own,
      // not the heap another transfer left behind.
      for (const [name, run] of scenarios) {
        await freshProxy();
        const { transfers } = await measure(`${name} (cold proxy)`, run);
        completed(transfers, name);
      }
      // Warm: the same scenarios in order on one long-lived proxy, as the
      // proxy VM's server lives: the heap a transfer leaves raises the next peak.
      await freshProxy();
      for (const [name, run] of scenarios) {
        const { transfers } = await measure(`${name} (warm, sequential)`, run);
        completed(transfers, name);
      }
      if ((up.received[0] ?? 0) !== 128 * MIB) throw new Error(`the upstream did not see the 128 MiB body: ${up.received.join(",")}`);

      // Untrusted upstream: the proxy VM's image bundle does not trust the
      // in-VM bench's local upstream, so its upload ends in the proxy's
      // upstream-failure answer. This shows how much of the peak that path
      // reaches (the in-VM number is a lower bound by the difference).
      await freshProxy({ untrusted: true });
      const untrusted = await measure("upload 128 MiB (cold proxy, untrusted upstream)", async () => [await upload(128)]);
      record({
        bench: BENCH,
        item: "untrusted-upstream share of the upload peak",
        value: { untrustedStatus: (untrusted.transfers[0] as Transfer).status, untrustedPeakMiB: untrusted.peakMiB },
        method: "same 128 MiB upload against a cold proxy that does not trust the upstream; compare with the cold trusted peak above",
      });
    },
    BENCH_DEADLINE_MS,
  );
});
