// projectd's single-instance lock and the verified-holder kill (VM runtime
// spec VM-PD-2, VM-PD-4a; plan WP2.3, D-2, review S9).
//
//   CLI ─spawn─▶ rfconfine lock vm/projectd.lock -- <runfree> runtime projectd …
//                  flock(LOCK_EX|LOCK_NB) on an O_CLOEXEC fd
//                  busy ─▶ exit 75, nothing touched
//                  held ─▶ fork a holder (keeps the fd, dies with the daemon)
//                          exec the daemon in this same pid
//
// The kernel drops the lock when the holder dies, which it does when the
// daemon dies (parent-death signal), so there is no stale-lock step. The lock
// fd is close-on-exec, so no helper the daemon spawns holds it (S9).
//
// `stop --force` against a daemon that holds the lock but never answers
// `hello` kills only a verified holder: the pid in `projectd.pid`, when that
// pid's start time still matches the record AND `/proc/locks` shows that pid
// holding a FLOCK on the lock file's inode. A pid reused by another process,
// or a process that does not hold the lock, is never signalled.
//
// `/proc/locks` lists the inode as MAJOR:MINOR:INODE of the superblock
// device; that device id differs from `stat`'s on btrfs subvolumes and some
// overlay setups, so only the inode is matched. The pid plus start time check
// keeps that safe. This module is Linux only; macOS gets its own lock helper
// (plan phase M seam: "lock.ts hides flock").

import fs from "node:fs";

import { CliError } from "../../errors.ts";
import { isNormalizedAbsolute } from "../confine.ts";
import { DEFAULT_PROC_READER, type PidRecord, type ProcReader, procStartTime, readPidFile } from "./state.ts";

/** rfconfine lock mode: the lock is held by another instance. */
export const PROJECTD_LOCK_BUSY_EXIT = 75;

/** `rfconfine lock LOCKFILE -- /ABS/CMD [ARG]...` */
export function projectdLockArgv(o: Readonly<{ rfconfine: string; lockFile: string; command: readonly string[] }>): string[] {
  for (const [label, p] of [["rfconfine", o.rfconfine], ["lock file", o.lockFile], ["daemon command", o.command[0] ?? ""]] as const) {
    if (!isNormalizedAbsolute(p)) throw new CliError(`refusing to start the project daemon: ${label} must be an absolute, normalized path: ${JSON.stringify(p)}`);
  }
  if (o.command.some((a) => a.includes("\0"))) throw new CliError("refusing to start the project daemon: NUL in an argument");
  return [o.rfconfine, "lock", o.lockFile, "--", ...o.command];
}

export type ProcLock = Readonly<{ kind: string; pid: number; inode: string }>;

/**
 * Held locks from `/proc/locks`. Waiters (`->` lines) are skipped: they hold
 * nothing. Lines it cannot read are skipped too; a lock that is not listed
 * is never treated as held.
 */
export function parseProcLocks(text: string): ProcLock[] {
  const locks: ProcLock[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === "->") continue;
    // N: KIND MODE ACCESS PID MAJ:MIN:INODE START END
    const [, kind, , , pid, id] = fields;
    const pidNumber = Number(pid);
    const inode = /^[0-9a-f]+:[0-9a-f]+:(\d+)$/.exec(id ?? "")?.[1];
    if (kind === undefined || inode === undefined || !Number.isSafeInteger(pidNumber) || pidNumber <= 0) continue;
    locks.push({ kind, pid: pidNumber, inode });
  }
  return locks;
}

export type LockDeps = ProcReader & Readonly<{ lockInode(lockFile: string): string | undefined }>;

export const DEFAULT_LOCK_DEPS: LockDeps = Object.freeze({
  ...DEFAULT_PROC_READER,
  lockInode: (lockFile: string) => {
    try {
      const stat = fs.lstatSync(lockFile, { bigint: true });
      return stat.isFile() ? String(stat.ino) : undefined;
    } catch {
      return undefined;
    }
  },
});

/** True when `/proc/locks` shows `pid` holding a FLOCK on `lockFile`'s inode. */
export function holdsProjectdLock(lockFile: string, pid: number, deps: LockDeps = DEFAULT_LOCK_DEPS): boolean {
  const inode = deps.lockInode(lockFile);
  if (inode === undefined) return false;
  let text: string;
  try {
    text = deps.readFile("/proc/locks");
  } catch {
    return false;
  }
  return parseProcLocks(text).some((l) => l.kind === "FLOCK" && l.pid === pid && l.inode === inode);
}

export type HolderCheck = Readonly<{ ok: true; record: PidRecord }> | Readonly<{ ok: false; reason: string }>;

/** The S9 check: the recorded pid, its start time, and its hold on the lock. */
export function verifyProjectdHolder(
  files: Readonly<{ pidFile: string; lock: string }>,
  deps: LockDeps & Readonly<{ readPidFile(file: string): PidRecord | undefined }> = { ...DEFAULT_LOCK_DEPS, readPidFile },
): HolderCheck {
  const record = deps.readPidFile(files.pidFile);
  if (record === undefined) return { ok: false, reason: `${files.pidFile} is missing or unreadable` };
  const start = procStartTime(record.pid, deps);
  if (start === undefined) return { ok: false, reason: `process ${record.pid} from ${files.pidFile} is not running` };
  if (start !== record.startTime) {
    return { ok: false, reason: `process ${record.pid} started at a different time than the recorded daemon, so it is another process` };
  }
  if (!holdsProjectdLock(files.lock, record.pid, deps)) {
    return { ok: false, reason: `process ${record.pid} does not hold ${files.lock}, so it is not the project daemon` };
  }
  return { ok: true, record };
}

export type ForceStopDeps = Parameters<typeof verifyProjectdHolder>[1] & Readonly<{
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
}>;

export const DEFAULT_FORCE_STOP_DEPS: ForceStopDeps = Object.freeze({
  ...DEFAULT_LOCK_DEPS,
  readPidFile,
  kill: (pid: number, signal: NodeJS.Signals) => process.kill(pid, signal),
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

export type ForceStopResult = Readonly<{ killed: true; pid: number }> | Readonly<{ killed: false; reason: string }>;

/**
 * Kills the verified lock holder with SIGKILL and waits until it is gone and
 * the lock is free. Never signals an unverified process. Its helpers and the
 * lock holder die with it (VM-PD-6).
 */
export async function forceStopProjectd(
  files: Readonly<{ pidFile: string; lock: string }>,
  deps: ForceStopDeps = DEFAULT_FORCE_STOP_DEPS,
  deadlineMs = 10_000,
): Promise<ForceStopResult> {
  const check = verifyProjectdHolder(files, deps);
  if (!check.ok) return { killed: false, reason: check.reason };
  const { pid, startTime } = check.record;
  deps.kill(pid, "SIGKILL");
  const until = Date.now() + deadlineMs;
  for (;;) {
    const gone = procStartTime(pid, deps) !== startTime;
    if (gone && !holdsProjectdLock(files.lock, pid, deps)) return { killed: true, pid };
    if (Date.now() >= until) throw new CliError(`the project daemon (pid ${pid}) was sent SIGKILL but did not exit within ${deadlineMs / 1000} s`);
    await deps.sleep(20);
  }
}
