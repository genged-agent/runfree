// One session's agent VM, started by projectd inside `addSession` (VM runtime
// spec D29, D30, D31, VM-AG-1, VM-AG-5, VM-AG-5a, VM-AG-6, VM-AG-10,
// VM-PD-1a, VM-PD-4a, VM-PD-6, VM-CF-1, VM-CF-2; plan WP3.1, review S1, S7).
//
// The CLI sends the launch spec (agent-vm-spec.ts) and never spawns a helper
// or holds a socket: projectd is the parent of both helpers (D30) and the only
// client of the VM's chardev sockets (VM-MX-8).
//
//   checks (refusals: nothing made, nothing spawned)
//     host, parts hashed (rfconfine, virtiofsd, kernel, initramfs), KVM,
//     disk a regular file, every dir share a folder, every file share a
//     regular single-link file, state folder not reached through a link,
//     both helpers' profiles and socket paths (against a stand-in folder name)
//   ─── side effects below; a failure undoes them ───
//   volume folders <state>/vm-volumes/<name> (made once, kept like Docker volumes)
//   session folder vm/s-<slot>-<6 hex>/ (session-folder.ts, one mkdir)
//   read-only file shares copied into f/<share>/<file>, a folder holding only that file (VM-AG-5a)
//   virtiofsd under rfconfine: /share/<name> per share, ro shares bound ro (D31, VM-AG-6)
//   ─▶ its socket fs/s
//   QEMU under rfconfine: 2 GiB, 2 vCPUs, disk snapshot=on, one vhost-user-fs tag,
//     ctl, net and qmp sockets in the session folder (qemu.ts)
//   ─▶ attach (WP3.3: boot proof, netns proof of QEMU and virtiofsd, then the
//      rf.ctl and rf.net muxes and QMP; not built here, see `notBuiltAttach`)
//
//   kill (removeSession, connection closed, VM ended, daemon stop)
//     muxes closed ─▶ SIGKILL to both helpers ─▶ both gone ─▶ folder removed (inode
//     checked) ─▶ gc of dead session folders
//     (a helper that outlives SIGKILL keeps its folder live, unwalked, until it is gone)
//
// If projectd dies instead, rfconfine's parent-death signal kills both
// helpers, and the next daemon sweeps the folder at start (VM-PD-6).
//
// Single-file shares (VM-AG-5a), two forms:
//   read-only   a copy made at launch in a folder holding only it. This matches
//               Docker exactly: the host replaces those files by rename, which
//               a Docker file bind never sees either.
//   read-write  the file's own folder, shared as it is, so the guest's writes
//               persist (`.claude.json`, claude-json.ts). The folder must hold
//               only that file, checked here before any side effect: a planner
//               mistake can never share a folder with neighbours (the state
//               folder's control/, proxy-ca/private, sessions).

import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";

import { CliError } from "../errors.ts";
import { canOpenKvmDevice, chooseAccelerator, type VmAccelerator } from "./accel.ts";
import type { AgentVmShare } from "./agent-vm-spec.ts";
import { locateVmParts, type VmParts, type VmPartsManifest, verifyVmParts, VM_PART_AGENT_INITRD, VM_PART_KERNEL, VM_PART_RFCONFINE, VM_PART_VIRTIOFSD } from "./assets.ts";
import { type ConfineShare, type ConfineSide, QEMU_BINARY, qemuProfile, virtiofsdProfile } from "./confine.ts";
import { type BootProof, DEFAULT_CONSOLE_FILE_DEPS } from "./console.ts";
import { confinedHelperPid } from "./helper-pid.ts";
import { assertVmHostSupported, CURRENT_VM_HOST, type VmHost } from "./host-support.ts";
import { VM_PARTS_MANIFEST } from "./parts-manifest.generated.ts";
import { DEFAULT_QEMU_START_DEPS, startQemu, virtioSerialTransportArgs } from "./qemu.ts";
import { FILE_SHARES_FOLDER, SESSION_CONSOLE_FILE, type SessionFolder, SessionFolders } from "./session-folder.ts";
import { sessionVmFolderName, VIRTIOFSD_FOLDER, VIRTIOFSD_SOCKET } from "./sockets.ts";
import { virtiofsdArgv } from "./virtiofs.ts";
import type { ProjectdChildren } from "./projectd/children.ts";
import type { AgentVmHandle, AgentVmLaunch } from "./projectd/sessions.ts";
import { type ProjectdPaths, projectdVmFolders } from "./projectd/state.ts";

/** VM-AG-10: the hard cap (D10). */
export const AGENT_VM_MEMORY_MIB = 2048;
export const AGENT_VM_CPUS = 2;
/** The one virtiofs tag of every agent VM (D31); the guest mounts it and binds `/<name>` subfolders into place. */
export const AGENT_SHARE_TAG = "share";
/** Volume shares' host folders, in the project state folder (VM-AG-5b). */
export const VM_VOLUMES_FOLDER = "vm-volumes";
/** A single-file share is copied; anything larger is refused. */
export const FILE_SHARE_MAX_BYTES = 16 * 1024 * 1024;

export type AgentVmDeadlines = Readonly<{ socketMs: number; exitMs: number }>;
export const AGENT_VM_DEADLINES: AgentVmDeadlines = Object.freeze({
  /** virtiofsd binds `fs/s` within a few milliseconds of exec. */
  socketMs: 10_000,
  /** Both helpers gone after SIGKILL. */
  exitMs: 10_000,
});
const POLL_MS = 20;
/** How often a helper that outlived its kill is checked again. */
const STUCK_POLL_MS = 1000;

/** What the launch leaves for the attach step (WP3.3). */
export type LaunchedAgentVm = Readonly<{
  folder: SessionFolder;
  side: ConfineSide;
  /** The planned shares as virtiofsd serves them, `/share/<name>`. */
  shares: readonly (ConfineShare & Readonly<{ target: string; kind: AgentVmShare["kind"]; file?: string }>)[];
  /** This boot's console: the first `[init]` line (VM-AG-4). */
  console(): Readonly<{ proof: BootProof; proofLine: string | undefined }>;
  /** The rfconfine waiters; the helpers are their children (helper-pid.ts). */
  qemuWaiterPid: number;
  virtiofsdWaiterPid: number;
  virtiofsdArgv0: string;
  /** Settles with why the first helper ended. */
  exited: Promise<string>;
}>;

/** The VM after WP3.3's proofs: host streams on its rf.ctl, and the muxes to close on kill. */
export type AttachedAgentVm = Readonly<{ openCtl(service: number): Duplex; close(): void }>;

/**
 * WP3.3 seam: boot proof (first `[init]` line `LOCKED`), netns proof of the
 * QEMU and virtiofsd processes, then the rf.ctl and rf.net muxes (rf.net's
 * guest opens go to `launch.onNetOpen`) and QMP. A rejection kills the VM.
 */
export type AgentVmAttach = (vm: LaunchedAgentVm, launch: AgentVmLaunch) => Promise<AttachedAgentVm>;

/** Until WP3.3: no VM is attached without its proofs, so the session fails and the VM is killed. */
export const notBuiltAttach: AgentVmAttach = async () => {
  throw new CliError("the agent VM boot proof, netns proof and attach are not built yet (VM runtime plan WP3.3)");
};

export type AgentVmDeps = Readonly<{
  paths: ProjectdPaths;
  uid: number;
  host: VmHost;
  /** projectd's pid: rfconfine's parent-death target (VM-PD-6). */
  parentPid: number;
  folders: SessionFolders;
  children: ProjectdChildren;
  parts(): VmParts;
  accel(): VmAccelerator;
  helperPid(waiterPid: number, argv0: string): number | undefined;
  /** SIGKILL to one pid; a gone pid is not an error. */
  kill(pid: number): void;
  /** The pid still runs (a zombie does not: it can no longer touch a file). */
  alive(pid: number): boolean;
  isSocket(file: string): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  attach: AgentVmAttach;
  log(line: string): void;
  deadlines?: Partial<AgentVmDeadlines>;
}>;

function refuse(message: string): never {
  throw new CliError(`refusing to start the agent VM: ${message}`);
}

function lstatOrRefuse(file: string, label: string): fs.Stats {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    refuse(`${label} ${file} cannot be read: ${(error as Error).message}`);
  }
}

/** Refusals that need the host, before any side effect. */
function checkSources(disk: string, shares: readonly AgentVmShare[], uid: number): void {
  const image = lstatOrRefuse(disk, "the image disk");
  if (!image.isFile()) refuse(`the image disk ${disk} is not a regular file`);
  for (const share of shares) {
    if (share.kind === "volume") continue;
    const stat = lstatOrRefuse(share.source, "the share source");
    if (share.kind === "dir" && !stat.isDirectory()) refuse(`the share source ${share.source} is not a folder`);
    if (share.kind === "file" && (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_SHARE_MAX_BYTES)) {
      refuse(`the share source ${share.source} is not a regular, single-link file of at most ${FILE_SHARE_MAX_BYTES} bytes`);
    }
    if (share.kind === "file" && !share.readOnly) checkOwnFolder(share.source, uid);
  }
}

/**
 * VM-AG-5a: a read-write file is shared through its own folder, which must be
 * a real folder of this user holding nothing but that file. Never repaired
 * here: the CLI's launch preparation moves other names aside (claude-json.ts).
 */
function checkOwnFolder(source: string, uid: number): void {
  const dir = path.dirname(source);
  const stat = lstatOrRefuse(dir, "the folder of the read-write file share");
  if (!stat.isDirectory() || stat.uid !== uid) refuse(`${dir} is not a folder of this user`);
  const names: string[] = [];
  const listing = fs.opendirSync(dir);
  try {
    for (let e = listing.readSync(); e !== null && names.length < 2; e = listing.readSync()) names.push(e.name);
  } finally {
    listing.closeSync();
  }
  if (names.length !== 1 || names[0] !== path.basename(source)) {
    refuse(`${dir} must hold only ${path.basename(source)} to be shared read-write; run runfree again, which moves anything else aside`);
  }
}

/** Where virtiofsd finds a share on the host: the folder itself, a volume folder, a read-write file's own folder, or a read-only file's copy folder in the session folder. */
function shareHostPath(share: AgentVmShare, sessionDir: string, volumes: string): string {
  if (share.kind === "dir") return share.source;
  if (share.kind === "volume") return path.join(volumes, share.source);
  if (!share.readOnly) return path.dirname(share.source);
  return path.join(sessionDir, FILE_SHARES_FOLDER, share.name);
}

/**
 * The authority-socket rule (S1, VM-CF-2) compares paths as text, so the
 * state and VM folders must be their own real paths: reached through a link
 * (an `XDG_STATE_HOME` inside the project, say), a share could hold
 * `projectd.sock` under another name.
 */
function assertRealStateFolder(paths: ProjectdPaths): void {
  for (const dir of [paths.stateDir, paths.vmDir]) {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch (error) {
      refuse(`cannot resolve ${dir}: ${(error as Error).message}`);
    }
    if (real !== dir) refuse(`${dir} is reached through a link (its real path is ${real}); set XDG_STATE_HOME to a folder without links`);
  }
}

/** A real folder of this user, made 0700 with one mkdir when absent; never repaired. */
function ensurePrivateFolder(dir: string, uid: number): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== uid) refuse(`${dir} is not a folder of this user (a link or another file is in its place)`);
}

/** VM-AG-5a: a copy of `source` alone in `dir`, by the inode `lstat` saw; never through a link. */
function copyFileShare(source: string, dir: string, name: string): void {
  const before = fs.lstatSync(source);
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > FILE_SHARE_MAX_BYTES) {
      refuse(`the share source ${source} changed while it was copied`);
    }
    const data = fs.readFileSync(fd);
    if (data.length > FILE_SHARE_MAX_BYTES) refuse(`the share source ${source} grew while it was copied`);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), data, { flag: "wx", mode: opened.mode & 0o777 });
  } finally {
    fs.closeSync(fd);
  }
}

type Helper = { readonly child: ChildProcess; readonly argv0: string; closed: boolean; why?: string; stderr: string };

function track(child: ChildProcess, argv0: string, label: string): Helper {
  const helper: Helper = { child, argv0, closed: false, stderr: "" };
  child.stderr?.on("data", (chunk: Buffer) => {
    if (helper.stderr.length < 16 * 1024) helper.stderr += chunk.toString("utf8");
  });
  child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
    helper.closed = true;
    const detail = helper.stderr.trim();
    helper.why = `${label} exited (${signal ?? `code ${code}`})${detail ? `: ${detail.slice(0, 300)}` : ""}`;
  });
  child.once("error", (error) => {
    helper.closed = true;
    helper.why = `${label} did not start: ${error.message}`;
  });
  return helper;
}

function ended(helper: Helper): Promise<string> {
  if (helper.closed) return Promise.resolve(helper.why ?? "exited");
  return new Promise((resolve) => {
    const done = (): void => resolve(helper.why ?? "exited");
    helper.child.once("close", () => setImmediate(done));
    helper.child.once("error", () => setImmediate(done));
  });
}

export class AgentVmLauncher {
  readonly #d: AgentVmDeps;
  readonly #deadlines: AgentVmDeadlines;

  constructor(deps: AgentVmDeps) {
    this.#d = deps;
    this.#deadlines = { ...AGENT_VM_DEADLINES, ...deps.deadlines };
  }

  /** SessionHooks.launchAgentVm: resolves once the VM is attached; on any failure the VM and its folder are gone first. */
  async launch(launch: AgentVmLaunch): Promise<AgentVmHandle> {
    const d = this.#d;
    const { disk, shares } = launch.vm;
    // Refusals.
    assertVmHostSupported(d.host);
    const parts = d.parts();
    const [rfconfine, assetDir, kernel, initrd] = verifyVmParts(parts, [VM_PART_RFCONFINE, VM_PART_VIRTIOFSD, VM_PART_KERNEL, VM_PART_AGENT_INITRD]);
    const accel = d.accel();
    checkSources(disk, shares, d.uid);
    assertRealStateFolder(d.paths);
    const volumes = path.join(d.paths.stateDir, VM_VOLUMES_FOLDER);
    // Both helpers' profiles and QEMU's socket paths, checked against a stand-in
    // folder of the same name length before the real one exists.
    {
      const planned = path.join(d.paths.vmDir, sessionVmFolderName(launch.slot, "000000"));
      const plannedSide: ConfineSide = { kind: "session", sessionDir: planned };
      virtiofsdProfile({ side: plannedSide, folders: projectdVmFolders(d.paths), assetDir, socketDir: path.join(planned, VIRTIOFSD_FOLDER), shares: shares.map((sh) => ({ name: sh.name, hostPath: shareHostPath(sh, planned, volumes), readOnly: sh.readOnly })) });
      qemuProfile({ side: plannedSide, folders: projectdVmFolders(d.paths), accel, bootFiles: [kernel, initrd], roDisks: [disk], socketDirs: [], serverSocketDir: planned });
      virtioSerialTransportArgs(planned);
    }

    // Side effects.
    if (shares.some((s) => s.kind === "volume")) ensurePrivateFolder(volumes, d.uid);
    for (const s of shares) if (s.kind === "volume") ensurePrivateFolder(path.join(volumes, s.source), d.uid);
    const folder = d.folders.claim(launch.slot);
    const side: ConfineSide = { kind: "session", sessionDir: folder.path };
    const helpers: Helper[] = [];
    let attached: AttachedAgentVm | undefined;
    let killing: Promise<void> | undefined;
    const kill = (): Promise<void> => {
      killing ??= this.#kill(folder, helpers, () => attached?.close());
      return killing;
    };
    try {
      const served = shares.map((s) => {
        const hostPath = shareHostPath(s, folder.path, volumes);
        // The file's name inside the share: the copy is named like its target, the read-write file keeps its own name.
        let file: string | undefined;
        if (s.kind === "file" && s.readOnly) {
          file = path.posix.basename(s.target);
          copyFileShare(s.source, hostPath, file);
        } else if (s.kind === "file") {
          file = path.basename(s.source);
        }
        return Object.freeze({ name: s.name, hostPath, readOnly: s.readOnly, target: s.target, kind: s.kind, ...(file === undefined ? {} : { file }) });
      });
      d.folders.check(folder);

      // virtiofsd first: QEMU connects to its socket at start.
      const fsSocket = path.join(folder.path, VIRTIOFSD_SOCKET);
      const fsProfile = virtiofsdProfile({ side, folders: projectdVmFolders(d.paths), assetDir, socketDir: path.join(folder.path, VIRTIOFSD_FOLDER), shares: served.map(({ name, hostPath, readOnly }) => ({ name, hostPath, readOnly })) });
      const fsCommand = virtiofsdArgv({ assetDir, socketPath: fsSocket });
      const virtiofsd = track(d.children.spawnConfined({ rfconfine, profile: fsProfile, command: fsCommand }), fsCommand[0] as string, "virtiofsd");
      helpers.push(virtiofsd);
      await this.#until("virtiofsd's socket", () => {
        if (virtiofsd.closed) throw new Error(virtiofsd.why ?? "virtiofsd exited");
        return d.isSocket(fsSocket) || undefined;
      });

      let qemuChild: ChildProcess | undefined;
      const started = startQemu(
        {
          side,
          folders: projectdVmFolders(d.paths),
          assets: { parts, kernel: VM_PART_KERNEL, initrd: VM_PART_AGENT_INITRD, rfconfine: VM_PART_RFCONFINE },
          consolePath: path.join(folder.path, SESSION_CONSOLE_FILE),
          // virtiofsd's socket is in the session folder, QEMU's own transport folder.
          socketDirs: [],
          accel,
          memoryMiB: AGENT_VM_MEMORY_MIB,
          cpus: AGENT_VM_CPUS,
          disks: [{ id: "image", path: disk, mode: "snapshot" }],
          shares: [{ tag: AGENT_SHARE_TAG, socketPath: fsSocket }],
          kernelArgs: [],
          transport: { dir: folder.path },
        },
        {
          ...DEFAULT_QEMU_START_DEPS,
          host: d.host,
          parentPid: d.parentPid,
          consoleFile: DEFAULT_CONSOLE_FILE_DEPS,
          spawn: (argv) => {
            qemuChild = d.children.spawnArgv(argv, ["ignore", "pipe", "pipe"]);
            return qemuChild;
          },
        },
      );
      const qemu = track(qemuChild as ChildProcess, QEMU_BINARY, "QEMU");
      helpers.push(qemu);
      const exited = Promise.race([ended(qemu), ended(virtiofsd)]);
      const vm: LaunchedAgentVm = Object.freeze({
        folder,
        side,
        shares: Object.freeze(served),
        console: () => ({ proof: started.console.proof, proofLine: started.console.proofLine }),
        qemuWaiterPid: qemu.child.pid ?? -1,
        virtiofsdWaiterPid: virtiofsd.child.pid ?? -1,
        virtiofsdArgv0: virtiofsd.argv0,
        exited,
      });
      attached = await d.attach(vm, launch);
      d.log(`agent VM ${folder.name} started: ${served.length} share(s), ${AGENT_VM_MEMORY_MIB} MiB, ${AGENT_VM_CPUS} vCPUs`);
      const ready = attached;
      return Object.freeze({
        openCtl: (service: number) => ready.openCtl(service),
        kill,
        // Killed or ended by itself: the folder is gone once this settles.
        exited: exited.then(async (why) => {
          await kill();
          return why;
        }),
      });
    } catch (error) {
      await kill();
      throw error;
    }
  }

  async #kill(folder: SessionFolder, helpers: readonly Helper[], closeMuxes: () => void): Promise<void> {
    const d = this.#d;
    try {
      closeMuxes();
    } catch (error) {
      d.log(`agent VM ${folder.name}: closing its muxes failed: ${(error as Error).message}`);
    }
    const pids: number[] = [];
    for (const h of helpers) {
      if (h.closed) continue;
      // The helper is the waiter's child, with its own parent-death target (projectd): kill both.
      const pid = h.child.pid === undefined ? undefined : d.helperPid(h.child.pid, h.argv0);
      for (const p of [pid, h.child.pid]) if (p !== undefined) d.kill(p);
      // The waiter is watched by its close event; the helper, reparented once its waiter dies, by pid.
      if (pid !== undefined) pids.push(pid);
    }
    const gone = (): boolean => helpers.every((h) => h.closed) && pids.every((p) => !d.alive(p));
    const end = d.now() + this.#deadlines.exitMs;
    while (!gone() && d.now() < end) await d.sleep(POLL_MS);
    if (gone()) {
      d.folders.release(folder);
      d.folders.gc();
      return;
    }
    // A helper that outlived SIGKILL (stuck in the kernel) may still finish a
    // file operation in a share, a link swapped in included; walking the
    // folder now could follow it. The folder stays live, so no gc walks it
    // either, until every helper is gone; if that never happens, the next
    // daemon's start sweep removes it (VM-PD-6).
    d.log(`agent VM ${folder.name}: a helper outlived its kill; its folder stays until it is gone`);
    void (async () => {
      while (!gone()) await d.sleep(STUCK_POLL_MS);
      d.folders.release(folder);
      d.folders.gc();
    })();
  }

  async #until<T>(what: string, check: () => T | undefined): Promise<T> {
    const end = this.#d.now() + this.#deadlines.socketMs;
    for (;;) {
      const value = check();
      if (value !== undefined) return value;
      if (this.#d.now() >= end) throw new Error(`timed out after ${this.#deadlines.socketMs} ms waiting for ${what}`);
      await this.#d.sleep(POLL_MS);
    }
  }
}

/**
 * Production side effects: parts next to the installed runfree (hashed before
 * each launch, VM-AST-3), KVM only (D27; the daemon's env is allowlisted, so
 * `RUNFREE_VM_ACCEL` never reaches it), helpers as projectd's children under
 * `rfconfine run <projectd pid>`. The attach step is WP3.3's.
 */
export function defaultAgentVmDeps(
  o: Readonly<{ paths: ProjectdPaths; uid: number; children: ProjectdChildren; log(line: string): void; execPath?: string; manifest?: VmPartsManifest | null; attach?: AgentVmAttach }>,
): AgentVmDeps {
  const manifest = o.manifest === undefined ? VM_PARTS_MANIFEST : o.manifest;
  const execPath = o.execPath ?? process.execPath;
  return {
    paths: o.paths,
    uid: o.uid,
    host: CURRENT_VM_HOST,
    parentPid: process.pid,
    folders: new SessionFolders(o.paths.vmDir, { uid: o.uid, randomBytes: (n) => randomBytes(n), log: o.log }),
    children: o.children,
    parts: () => locateVmParts(manifest, execPath),
    accel: () => chooseAccelerator({ env: {}, canOpenKvm: () => canOpenKvmDevice() }),
    helperPid: (waiter, argv0) => confinedHelperPid(waiter, argv0),
    kill: (pid) => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    },
    alive: (pid) => {
      try {
        // `/proc/<pid>/stat`: "pid (comm) S ..."; the state follows the last ")".
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        try {
          process.kill(pid, 0);
          return true;
        } catch (e) {
          return (e as NodeJS.ErrnoException).code !== "ESRCH";
        }
      }
    },
    isSocket: (file) => {
      try {
        return fs.lstatSync(file).isSocket();
      } catch {
        return false;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    attach: o.attach ?? notBuiltAttach,
    log: o.log,
  };
}
