import { describe, expect, test } from "vitest";

import { type ForceStopDeps, forceStopProjectd, holdsProjectdLock, parseProcLocks, projectdLockArgv, projectdLockHelperPart, verifyProjectdHolder } from "./lock.ts";
import type { PidRecord } from "./state.ts";

const LOCK = "/s/vm/projectd.lock";
const PIDFILE = "/s/vm/projectd.pid";
const files = { lock: LOCK, pidFile: PIDFILE };

function stat(pid: number, start: string, state = "S"): string {
  const rest = Array.from({ length: 49 }, (_, i) => (i === 18 ? start : String(i + 4))).join(" ");
  return `${pid} (node) ${state} ${rest}`;
}

/** A fake /proc: `procs` maps pid → start time; `locks` is /proc/locks. */
function fakeProc(o: { procs: Map<number, string>; locks: string; record?: PidRecord; inode?: string }) {
  const killed: [number, string][] = [];
  const deps: ForceStopDeps = {
    readFile: (file) => {
      if (file === "/proc/locks") return o.locks;
      const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(file)?.[1]);
      const start = o.procs.get(pid);
      if (start === undefined) throw new Error("ENOENT");
      return stat(pid, start);
    },
    lockInode: (file) => (file === LOCK ? (o.inode ?? "777") : undefined),
    readPidFile: () => o.record,
    kill: (pid, signal) => {
      killed.push([pid, signal]);
      o.procs.delete(pid);
      o.locks = "";
    },
    sleep: async () => {},
  };
  return { deps, killed };
}

const HELD = "1: FLOCK  ADVISORY  WRITE 4242 fd:01:777 0 EOF\n2: POSIX  ADVISORY  WRITE 99 fd:01:888 0 EOF\n";

describe("parseProcLocks", () => {
  test("reads held locks and skips waiters and junk", () => {
    const text = `${HELD}2: -> FLOCK  ADVISORY  WRITE 5000 fd:01:777 0 EOF\ngarbage\n`;
    expect(parseProcLocks(text)).toEqual([
      { kind: "FLOCK", pid: 4242, inode: "777" },
      { kind: "POSIX", pid: 99, inode: "888" },
    ]);
  });

  test("a FLOCK by the pid on the lock's inode is held; a POSIX lock, another pid or another inode is not", () => {
    const { deps } = fakeProc({ procs: new Map(), locks: HELD });
    expect(holdsProjectdLock(LOCK, 4242, deps)).toBe(true);
    expect(holdsProjectdLock(LOCK, 99, deps)).toBe(false);
    expect(holdsProjectdLock(LOCK, 4243, deps)).toBe(false);
    expect(holdsProjectdLock("/other", 4242, deps)).toBe(false);
  });

  test("off Linux nothing is a verified holder (macOS has no /proc/locks; fail closed until phase M, M1)", () => {
    const { deps } = fakeProc({ procs: new Map(), locks: HELD });
    expect(holdsProjectdLock(LOCK, 4242, { ...deps, platform: "darwin" })).toBe(false);
    expect(holdsProjectdLock(LOCK, 4242, { ...deps, platform: "linux" })).toBe(true);
  });
});

describe("stop --force kills only the verified holder (S9)", () => {
  test("verified: recorded pid, same start time, holds the lock → SIGKILL, waits until gone", async () => {
    const { deps, killed } = fakeProc({ procs: new Map([[4242, "1000"]]), locks: HELD, record: { pid: 4242, startTime: "1000" } });
    expect(verifyProjectdHolder(files, deps)).toEqual({ ok: true, record: { pid: 4242, startTime: "1000" } });
    expect(await forceStopProjectd(files, deps)).toEqual({ killed: true, pid: 4242 });
    expect(killed).toEqual([[4242, "SIGKILL"]]);
  });

  test("a reused pid (start time differs) is never signalled", async () => {
    const { deps, killed } = fakeProc({ procs: new Map([[4242, "2000"]]), locks: HELD, record: { pid: 4242, startTime: "1000" } });
    expect(await forceStopProjectd(files, deps)).toMatchObject({ killed: false, reason: expect.stringMatching(/another process/) });
    expect(killed).toEqual([]);
  });

  test("a live pid that does not hold the lock is never signalled", async () => {
    const { deps, killed } = fakeProc({ procs: new Map([[4242, "1000"]]), locks: HELD.replace("FLOCK", "POSIX"), record: { pid: 4242, startTime: "1000" } });
    expect(await forceStopProjectd(files, deps)).toMatchObject({ killed: false, reason: expect.stringMatching(/does not hold/) });
    expect(killed).toEqual([]);
  });

  test("no pid file, or a dead pid, kills nothing", async () => {
    const none = fakeProc({ procs: new Map([[4242, "1000"]]), locks: HELD });
    expect(await forceStopProjectd(files, none.deps)).toMatchObject({ killed: false });
    const dead = fakeProc({ procs: new Map(), locks: HELD, record: { pid: 4242, startTime: "1000" } });
    expect(await forceStopProjectd(files, dead.deps)).toMatchObject({ killed: false, reason: expect.stringMatching(/not running/) });
    expect([...none.killed, ...dead.killed]).toEqual([]);
  });
});

describe("projectdLockHelperPart (plan phase M seam: lock.ts hides flock)", () => {
  test("rfconfine on Linux, the rflock part on macOS, a refusal elsewhere", () => {
    expect(projectdLockHelperPart("linux")).toBe("rfconfine");
    expect(projectdLockHelperPart("darwin")).toBe("rflock");
    expect(() => projectdLockHelperPart("win32")).toThrow(/no lock helper for win32/);
  });
});

describe("projectdLockArgv", () => {
  test("rfconfine lock LOCKFILE -- CMD", () => {
    expect(projectdLockArgv({ rfconfine: "/p/rfconfine", lockFile: LOCK, command: ["/usr/bin/node", "x", "runtime", "projectd"] })).toEqual([
      "/p/rfconfine",
      "lock",
      LOCK,
      "--",
      "/usr/bin/node",
      "x",
      "runtime",
      "projectd",
    ]);
  });

  test.each([
    [{ rfconfine: "rfconfine", lockFile: LOCK, command: ["/n"] }],
    [{ rfconfine: "/p/rf", lockFile: "/s/../projectd.lock", command: ["/n"] }],
    [{ rfconfine: "/p/rf", lockFile: LOCK, command: ["node"] }],
    [{ rfconfine: "/p/rf", lockFile: LOCK, command: [] }],
    [{ rfconfine: "/p/rf", lockFile: LOCK, command: ["/n", "a\0b"] }],
  ])("refuses %j", (o) => {
    expect(() => projectdLockArgv(o)).toThrow(/refusing to start the project daemon/);
  });
});
