// A live project daemon with real agent VMs, for the WP3.3 session-run
// tests: the real `Projectd`, `SessionTable`, `AgentVmLauncher` and attach
// (boot proof, netns proof, muxes, QMP), booting the fixture's agent image;
// the CLI side is the real `runVmSession` over `projectd.sock`.
//
// Test-only glue (each marked where it is made):
//   - the proxy VM is a recording stand-in (`SessionProxy`): session files go
//     nowhere and an egress stream is held open, never forwarded (phase 2
//     tests cover the proxy path; WP3.4 joins them);
//   - the daemon runs in the test process or in a child process
//     (`session-daemon.harness.ts`), never under `rfconfine lock`
//     (projectd.vm.test.ts covers the lock);
//   - `netnsFault` wraps the real netns proof so it reads one extra line from
//     the real `/proc/<pid>/net` files (S3 negative); `muxes` records each
//     production `HostMux` the attach makes.

import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";

import { ensureClaudeJson, claudeJsonPath } from "../../../packages/cli/src/claude-json.ts";
import { createAgentVmAttach, defaultAgentVmAttachDeps, AgentVmLauncher, defaultAgentVmDeps } from "../../../packages/cli/src/vm/agent-vm.ts";
import type { AgentVmShare } from "../../../packages/cli/src/vm/agent-vm-spec.ts";
import { HostMux } from "../../../packages/cli/src/vm/mux.ts";
import { proveEmptyNetns } from "../../../packages/cli/src/vm/netns-proof.ts";
import { ProjectdChildren } from "../../../packages/cli/src/vm/projectd/children.ts";
import { Projectd } from "../../../packages/cli/src/vm/projectd/daemon.ts";
import { mintTestProjectCa } from "../../../packages/cli/src/vm/projectd/proxy-authority.test-harness.ts";
import { projectCaPaths } from "../../../packages/cli/src/vm/projectd/proxy-authority.ts";
import { defaultSessionTableDeps, SessionTable } from "../../../packages/cli/src/vm/projectd/sessions.ts";
import { ensureVmFolder, procStartTime, type ProjectdPaths, projectdPaths } from "../../../packages/cli/src/vm/projectd/state.ts";
import { devPartsManifest, REPO_ROOT } from "./fixture.ts";

export const SESSION_BUILD = "live-session-run";
export const PROJECT_HASH = "0a1b2c3d4e5f";
export const TSX_LOADER = path.join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs");
export const PROMPT_NAME = "run-20261124T100000Z-0123abcd.prompt";
export const PROMPT_TEXT = "hello prompt\n";
const DIGEST = `sha256:${"b".repeat(64)}`;

/** Where one project's daemon, state and share sources live, under a fixture root. */
export type SessionProjectLayout = Readonly<{ root: string; xdg: string; execPath: string; image: string }>;

export function sessionProjectPaths(layout: SessionProjectLayout): ProjectdPaths {
  return projectdPaths(PROJECT_HASH, { XDG_STATE_HOME: layout.xdg });
}

/** Share sources as the planner would name them: workspace (rw), inbox (ro), gitconfig (ro file), claude.json (rw file, its own folder). */
export function prepareSessionProject(layout: SessionProjectLayout): Readonly<{ paths: ProjectdPaths; shares: AgentVmShare[]; workspace: string; claudeJson: string; caPem: string }> {
  const paths = sessionProjectPaths(layout);
  ensureVmFolder(paths);
  if (!fs.existsSync(projectCaPaths(paths.stateDir).cert)) mintTestProjectCa(paths.stateDir);
  const workspace = path.join(layout.root, "work");
  const inbox = path.join(layout.root, "inbox");
  fs.mkdirSync(workspace, { recursive: true, mode: 0o755 });
  fs.mkdirSync(inbox, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(inbox, PROMPT_NAME), PROMPT_TEXT, { mode: 0o644 });
  const gitconfig = path.join(paths.stateDir, "gitconfig");
  if (!fs.existsSync(gitconfig)) fs.writeFileSync(gitconfig, "[user]\n\tname = agent\n", { mode: 0o644 });
  ensureClaudeJson(paths.stateDir, () => undefined);
  const claudeJson = claudeJsonPath(paths.stateDir);
  const shares: AgentVmShare[] = [
    { name: "m0", kind: "dir", source: workspace, target: "/workspace", readOnly: false },
    { name: "m1", kind: "dir", source: inbox, target: "/runfree/inbox", readOnly: true },
    { name: "m2", kind: "file", source: gitconfig, target: "/home/agent/.gitconfig", readOnly: true },
    { name: "m3", kind: "file", source: claudeJson, target: "/home/agent/.claude.json", readOnly: false },
  ];
  return { paths, shares, workspace, claudeJson, caPem: fs.readFileSync(projectCaPaths(paths.stateDir).cert, "utf8") };
}

/** The addSession body the CLI sends (stand-in identity digests). */
export function sessionBody(n: number, shares: readonly AgentVmShare[], image: string, launchMode: "interactive" | "headless" = "interactive"): Record<string, unknown> & { vm: { disk: string; shares: readonly AgentVmShare[] } } {
  return {
    agent: "claude",
    projectId: PROJECT_HASH,
    sessionId: `rf-20261124-${n.toString(16).padStart(6, "0")}`,
    selectedAgentImageId: DIGEST,
    sessionAgentGenerationDigest: DIGEST,
    controlPlaneGenerationDigest: DIGEST,
    admissionContractEpoch: 1,
    launchMode,
    name: `live-${n}`,
    command: "claude",
    startedAt: "2026-11-24T10:00:00.000Z",
    vm: { disk: image, shares },
  };
}

export type SessionDaemonOptions = Readonly<{
  /** S3 negative: the netns proof reads the real files plus one extra interface line. */
  netnsFault?: boolean;
  /** Every HostMux the attach makes, in order. */
  muxes?: HostMux[];
}>;

const FAKE_INTERFACE = "  eth0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n";

/** The daemon with real agent VMs and a stand-in proxy VM (see the header). */
export async function startSessionDaemon(layout: SessionProjectLayout, o: SessionDaemonOptions = {}): Promise<Projectd> {
  const paths = sessionProjectPaths(layout);
  const uid = process.getuid?.() ?? 0;
  const manifest = devPartsManifest();
  return Projectd.start(
    { paths, build: SESSION_BUILD, idleMs: 60 * 60_000, platform: "linux" },
    {
      pid: process.pid,
      owner: { uid },
      // Test-only: not under `rfconfine lock`.
      holdsLock: () => true,
      startTime: (pid) => procStartTime(pid),
      randomHex: () => Math.floor(Math.random() * 0xffffff).toString(16),
      children: new ProjectdChildren(),
      sessions: (log, _net, _proxy, children) => {
        const attachDeps = defaultAgentVmAttachDeps(log);
        const attach = createAgentVmAttach({
          ...attachDeps,
          ...(o.netnsFault
            ? {
                // Test-only: the real proof over the real files, plus one interface line in net/dev.
                proveNetns: (pid: number) =>
                  proveEmptyNetns(pid, { readFile: (file) => fs.readFileSync(file, "utf8") + (file.endsWith("/net/dev") ? FAKE_INTERFACE : "") }),
              }
            : {}),
          ...(o.muxes === undefined
            ? {}
            : {
                mux: (options) => {
                  const mux = new HostMux(options);
                  o.muxes?.push(mux);
                  return mux;
                },
              }),
        });
        const launcher = new AgentVmLauncher(defaultAgentVmDeps({ paths, uid, children, log, execPath: layout.execPath, manifest, attach }));
        return new SessionTable(
          defaultSessionTableDeps(
            {
              // Test-only stand-in for the proxy VM: writes go nowhere; a relayed egress stream is held open.
              proxy: {
                put: async () => undefined,
                remove: async () => undefined,
                open: () => new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }),
                restart: async () => undefined,
              },
              launchAgentVm: (launch) => launcher.launch(launch),
            },
            log,
            PROJECT_HASH,
          ),
        );
      },
    },
  );
}

/** Session folders (`s-*`) and trash in the project's vm/ folder. */
export function sessionFolders(paths: ProjectdPaths): string[] {
  try {
    return fs.readdirSync(paths.vmDir).filter((n) => n.startsWith("s-") || n.startsWith(".trash-"));
  } catch {
    return [];
  }
}

export function daemonLog(paths: ProjectdPaths): string {
  try {
    return fs.readFileSync(paths.log, "utf8");
  } catch {
    return "";
  }
}
