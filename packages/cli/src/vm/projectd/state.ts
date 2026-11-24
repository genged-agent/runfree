// projectd's files in the project's `vm/` folder (VM runtime spec VM-PD-1,
// VM-PD-1a, VM-PD-2, SEC-12; plan WP2.3).
//
//   <state root>/runfree/projects/<12 hex>/       stateDir
//     vm/                  0700, owned by the user (SEC-12)
//       projectd.lock      the kernel-held single-instance lock (rfconfine lock)
//       projectd.pid       "<pid> <start time>": the daemon, for `stop --force`
//       projectd.sock      the API (VM-PD-3)
//       projectd.log(.1)   the daemon's output, capped and rotated (VM-PD-9)
//       dialer/            0700: the dialer's own folder, its dialer.sock (D28, VM-CF-2)
//       proxy/ s-<slot>-<6 hex>/   one folder per VM (later work packages)
//
// The `vm/` folder is made by the CLI before it spawns the daemon under the
// lock (the lock file lives inside it), and both sides check it: a real
// folder, not a link, owned by this user, mode exactly 0700. Anything else is
// a refusal; nothing is changed or removed (SEC-12). The socket budget check
// (VM-PD-1a) runs first, before the folder is made.

import fs from "node:fs";
import path from "node:path";

import { CliError } from "../../errors.ts";
import { runfreeStateRoot } from "../../paths.ts";
import type { VmFolders } from "../confine.ts";
import { assertVmSocketBudget, PROJECTD_SOCKET, PROXY_VM_FOLDER } from "../sockets.ts";

export const PROJECTD_LOCK = "projectd.lock";
export const PROJECTD_PID = "projectd.pid";
export const PROJECTD_LOG = "projectd.log";
export const VM_FOLDER = "vm";
/** The dialer's own folder in `vm/`, never the proxy VM's (VM-CF-2). */
export const DIALER_FOLDER = "dialer";
export const DIALER_SOCKET = "dialer.sock";

const PROJECT_HASH = /^[0-9a-f]{12}$/;

export type ProjectdPaths = Readonly<{
  stateDir: string;
  vmDir: string;
  socket: string;
  lock: string;
  pidFile: string;
  log: string;
  dialerDir: string;
  dialerSocket: string;
}>;

export function isProjectHash(value: unknown): value is string {
  return typeof value === "string" && PROJECT_HASH.test(value);
}

export function projectdPathsForVmDir(stateDir: string, vmDir: string): ProjectdPaths {
  return Object.freeze({
    stateDir,
    vmDir,
    socket: path.join(vmDir, PROJECTD_SOCKET),
    lock: path.join(vmDir, PROJECTD_LOCK),
    pidFile: path.join(vmDir, PROJECTD_PID),
    log: path.join(vmDir, PROJECTD_LOG),
    dialerDir: path.join(vmDir, DIALER_FOLDER),
    dialerSocket: path.join(vmDir, DIALER_FOLDER, DIALER_SOCKET),
  });
}

/** The folders the confinement profiles check against (confine.ts). */
export function projectdVmFolders(paths: ProjectdPaths): VmFolders {
  return Object.freeze({ stateDir: paths.stateDir, vmDir: paths.vmDir, proxyDir: path.join(paths.vmDir, PROXY_VM_FOLDER) });
}

/** The daemon's paths for a project hash (today's 12-hex `projectHash`). */
export function projectdPaths(hash: string, env: NodeJS.ProcessEnv = process.env): ProjectdPaths {
  if (!isProjectHash(hash)) throw new CliError(`refusing to use the project daemon: bad project hash ${JSON.stringify(hash)}`);
  const stateDir = path.join(runfreeStateRoot(env), "projects", hash);
  return projectdPathsForVmDir(stateDir, path.join(stateDir, VM_FOLDER));
}

export type FolderOwner = Readonly<{ uid: number }>;

function currentOwner(): FolderOwner {
  if (typeof process.getuid !== "function") throw new CliError("refusing to use the project daemon: this platform has no user id");
  return { uid: process.getuid() };
}

function describeMode(mode: number): string {
  return `0${(mode & 0o7777).toString(8)}`;
}

/**
 * SEC-12: the `vm/` folder is a real folder (not a link or anything else),
 * owned by this user, mode exactly 0700. Never changes anything.
 */
export function assertVmFolder(vmDir: string, owner: FolderOwner = currentOwner()): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(vmDir);
  } catch (error) {
    throw new CliError(`refusing to use the project daemon: cannot read its folder ${vmDir}: ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CliError(`refusing to use the project daemon: ${vmDir} is not a folder (a link or another file is in its place). Remove it and run \`runfree\` again.`);
  }
  if (stat.uid !== owner.uid) {
    throw new CliError(`refusing to use the project daemon: ${vmDir} is owned by uid ${stat.uid}, not by this user (uid ${owner.uid}). Remove it and run \`runfree\` again.`);
  }
  if ((stat.mode & 0o7777) !== 0o700) {
    throw new CliError(`refusing to use the project daemon: ${vmDir} has mode ${describeMode(stat.mode)}, not 0700. Run chmod 700 ${vmDir} and run \`runfree\` again.`);
  }
}

/**
 * The CLI side: socket budget first (pure, VM-PD-1a), then the state folder
 * and a fresh 0700 `vm/` folder (one `mkdir`, never through a link), then
 * the SEC-12 check. A folder that exists is checked, never repaired.
 */
export function ensureVmFolder(paths: ProjectdPaths, platform: NodeJS.Platform = process.platform, owner: FolderOwner = currentOwner()): void {
  assertVmSocketBudget(paths.vmDir, platform);
  if (path.dirname(paths.vmDir) !== paths.stateDir) throw new CliError(`refusing to use the project daemon: ${paths.vmDir} is not inside ${paths.stateDir}`);
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const state = fs.lstatSync(paths.stateDir);
  if (state.isSymbolicLink() || !state.isDirectory()) {
    throw new CliError(`refusing to use the project daemon: ${paths.stateDir} is not a folder (a link or another file is in its place)`);
  }
  try {
    fs.mkdirSync(paths.vmDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertVmFolder(paths.vmDir, owner);
}

/**
 * `vm/dialer/`: made with one `mkdir` (0700, never through a link) when
 * absent, then checked like `vm/` (SEC-12): a real folder of this user, mode
 * exactly 0700. A folder that exists is checked, never repaired.
 */
export function ensureDialerFolder(paths: ProjectdPaths, owner: FolderOwner = currentOwner()): string {
  assertVmFolder(paths.vmDir, owner);
  try {
    fs.mkdirSync(paths.dialerDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertVmFolder(paths.dialerDir, owner);
  return paths.dialerDir;
}

/**
 * `/proc/<pid>/stat` field 22: the start time in clock ticks since boot.
 * Undefined for a process that has exited (zombie `Z` or dead `X`): it runs
 * nothing and holds no lock.
 */
export function parseProcStartTime(stat: string): string | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  if (fields[0] === "Z" || fields[0] === "X") return undefined;
  const start = fields[19];
  return start !== undefined && /^\d+$/.test(start) ? start : undefined;
}

export type ProcReader = Readonly<{ readFile(file: string): string }>;
export const DEFAULT_PROC_READER: ProcReader = Object.freeze({ readFile: (file: string) => fs.readFileSync(file, "utf8") });

export function procStartTime(pid: number, proc: ProcReader = DEFAULT_PROC_READER): string | undefined {
  try {
    return parseProcStartTime(proc.readFile(`/proc/${pid}/stat`));
  } catch {
    return undefined;
  }
}

export type PidRecord = Readonly<{ pid: number; startTime: string }>;

export function formatPidRecord(record: PidRecord): string {
  return `${record.pid} ${record.startTime}\n`;
}

export function parsePidRecord(text: string): PidRecord | undefined {
  const match = /^([1-9]\d{0,9}) (\d{1,20})\n$/.exec(text);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) ? { pid, startTime: match[2] as string } : undefined;
}

/** Writes `projectd.pid` by a fresh temp file and a rename, so a reader never sees half a record. */
export function writePidFile(file: string, record: PidRecord): void {
  const tmp = `${file}.tmp-${record.pid}`;
  fs.rmSync(tmp, { force: true });
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, formatPidRecord(record));
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** `projectd.pid`, or undefined when it is missing, not a regular file, or malformed. */
export function readPidFile(file: string): PidRecord | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64) return undefined;
    return parsePidRecord(fs.readFileSync(fd, "utf8"));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
