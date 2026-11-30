// Mac-only diagnosis for the dialer's Seatbelt profile (spec D41): node under
// `sandbox-exec -p <dialerSeatbeltProfile>` aborted inside dyld before main
// (libignition, the OS-cryptex lookup). This runs `node -e 0` under the real
// profile and under a few candidate additions, prints each exit, then prints
// the Sandbox deny lines the kernel logged for those runs.
//
// It starts no VM, opens no network connection, and writes nothing but one
// temporary socket folder under /private/tmp (removed at the end). Each run
// that aborts leaves one crash report in ~/Library/Logs/DiagnosticReports.
//
//   pnpm exec tsx scripts/seatbelt-diag.ts

import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { dialerProfile } from "../packages/cli/src/vm/confine.ts";
import { ensureDialerFolder, ensureVmFolder, projectdPathsForVmDir, projectdVmFolders } from "../packages/cli/src/vm/projectd/state.ts";
import { assertSandboxExec, dialerSeatbeltProfile, SANDBOX_EXEC } from "../packages/cli/src/vm/seatbelt.ts";

if (process.platform !== "darwin") throw new Error("seatbelt-diag is for the Mac");
assertSandboxExec();
const NODE = fs.realpathSync.native(process.execPath);
const NODE_HOME = path.dirname(path.dirname(NODE));
const root = fs.realpathSync.native(fs.mkdtempSync("/private/tmp/rfsb-"));
const startedAt = new Date();
try {
  const paths = projectdPathsForVmDir(path.join(root, "state"), path.join(root, "state", "vm"));
  ensureVmFolder(paths);
  ensureDialerFolder(paths);
  const command = [NODE, "-e", "process.stdout.write('started')"];
  const base = dialerSeatbeltProfile({
    profile: dialerProfile({ folders: projectdVmFolders(paths), socketDir: paths.dialerDir, runtimePaths: [NODE_HOME] }),
    socketPath: paths.dialerSocket,
    command,
  });
  // Chromium's inlined copy of Apple's dyld-support.sb (sandbox/policy/mac/common.sb).
  const cryptex =
    '(allow file-read* file-map-executable (subpath "/System/Cryptexes/App") (subpath "/System/Cryptexes/OS") (subpath "/System/Volumes/Preboot/Cryptexes/App/System") (subpath "/System/Volumes/Preboot/Cryptexes/OS"))';
  const metadataAll = '(allow file-read-metadata (subpath "/"))';
  const mapExec = `(allow file-map-executable (subpath "/usr/lib") (subpath ${JSON.stringify(NODE_HOME)}))`;
  const variants: [string, string][] = [
    ["V0 current profile", base],
    ["V1 + cryptex (dyld-support)", base + cryptex],
    ["V2 + metadata of every path", base + metadataAll],
    ["V3 + cryptex + metadata", base + cryptex + metadataAll],
    ["V4 + cryptex + map-executable", base + cryptex + mapExec],
    ["V5 + cryptex + metadata + map-executable", base + cryptex + metadataAll + mapExec],
  ];
  console.log(`node ${NODE} (${process.version}); macOS ${childProcess.execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()}`);
  for (const [name, sbpl] of variants) {
    const r = childProcess.spawnSync(SANDBOX_EXEC, ["-p", sbpl, ...command], { encoding: "utf8", env: {}, timeout: 30_000 });
    console.log(`${name}: status=${r.status} signal=${r.signal} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr.slice(0, 300))}`);
  }
  console.log("---- V0 profile ----");
  console.log(base);
  // The kernel logs each denial ("Sandbox: node(PID) deny(1) OPERATION PATH").
  const since = startedAt.toISOString().replace("T", " ").slice(0, 19);
  const log = childProcess.spawnSync("/usr/bin/log", ["show", "--style", "compact", "--start", since, "--predicate", 'eventMessage CONTAINS "Sandbox: " AND eventMessage CONTAINS "deny"'], {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const lines = (r: string) => [...new Set(r.split("\n").filter((l) => l.includes("deny")).map((l) => l.replace(/^\S+ \S+\s+\S+\s+/, "").replace(/\(\d+\)/, "(PID)")))];
  console.log(`---- Sandbox deny lines since ${since} (log status ${log.status}) ----`);
  for (const l of lines(log.stdout).slice(0, 200)) console.log(l);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
