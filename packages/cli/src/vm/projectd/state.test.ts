import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { mkShortTmp } from "../../../../../tests/support/short-tmp.ts";

import {
  assertVmFolder,
  ensureDialerFolder,
  ensureVmFolder,
  parsePidRecord,
  parseProcStartTime,
  projectdPaths,
  readPidFile,
  writePidFile,
} from "./state.ts";

let root: string;
const hash = "0123456789ab";

beforeEach(() => {
  root = mkShortTmp("rf-pd-state-");
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function pathsUnder(stateHome: string) {
  return projectdPaths(hash, { XDG_STATE_HOME: stateHome });
}

describe("ensureVmFolder (VM-PD-1a, SEC-12)", () => {
  test("makes the state folder and a 0700 vm/ folder", () => {
    const paths = pathsUnder(root);
    ensureVmFolder(paths, "linux");
    expect(fs.statSync(paths.vmDir).mode & 0o7777).toBe(0o700);
    expect(paths.socket).toBe(path.join(root, "runfree/projects", hash, "vm/projectd.sock"));
  });

  test("a state root over the socket budget refuses before any folder exists; reclaim: a shorter XDG_STATE_HOME", () => {
    const deep = path.join(root, "x".repeat(60));
    const paths = pathsUnder(deep);
    expect(() => ensureVmFolder(paths, "linux")).toThrow(/XDG_STATE_HOME/);
    expect(fs.existsSync(deep)).toBe(false);
    ensureVmFolder(pathsUnder(root), "linux");
  });

  test("an existing folder with the wrong mode is refused and left unchanged; reclaim: chmod 700", () => {
    const paths = pathsUnder(root);
    fs.mkdirSync(paths.vmDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(paths.vmDir, 0o755);
    expect(() => ensureVmFolder(paths, "linux")).toThrow(/mode 0755, not 0700.*chmod 700/);
    expect(fs.statSync(paths.vmDir).mode & 0o777).toBe(0o755);
    fs.chmodSync(paths.vmDir, 0o700);
    ensureVmFolder(paths, "linux");
  });

  test("a link or a file in the folder's place is refused and not followed or removed", () => {
    const paths = pathsUnder(root);
    const target = path.join(root, "elsewhere");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.symlinkSync(target, paths.vmDir);
    expect(() => ensureVmFolder(paths, "linux")).toThrow(/not a folder/);
    expect(fs.lstatSync(paths.vmDir).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
    fs.unlinkSync(paths.vmDir);
    fs.writeFileSync(paths.vmDir, "x");
    expect(() => ensureVmFolder(paths, "linux")).toThrow(/not a folder/);
  });

  test("a folder owned by another uid is refused", () => {
    const paths = pathsUnder(root);
    ensureVmFolder(paths, "linux");
    expect(() => assertVmFolder(paths.vmDir, { uid: (process.getuid?.() ?? 0) + 1 })).toThrow(/owned by uid/);
  });

  test("a bad project hash is refused", () => {
    expect(() => projectdPaths("../../etc", {})).toThrow(/bad project hash/);
  });
});

describe("pid record and /proc start time", () => {
  test("start time is field 22, even with spaces and parentheses in the name", () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
    expect(parseProcStartTime(`42 (a) b) c) ${fields.join(" ")}`)).toBe("22");
  });

  test("an exited (zombie or dead) process has no start time", () => {
    const rest = Array.from({ length: 49 }, (_, i) => String(i + 4)).join(" ");
    expect(parseProcStartTime(`42 (node) Z ${rest}`)).toBeUndefined();
    expect(parseProcStartTime(`42 (node) X ${rest}`)).toBeUndefined();
    expect(parseProcStartTime(`42 (node) S ${rest}`)).toBe("22");
  });

  test.skipIf(process.platform !== "linux")("this process's start time reads from /proc", () => {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    expect(parseProcStartTime(stat)).toMatch(/^\d+$/);
  });

  test("records round-trip; malformed ones are rejected", () => {
    const file = path.join(root, "projectd.pid");
    writePidFile(file, { pid: 123, startTime: "456" });
    expect(readPidFile(file)).toEqual({ pid: 123, startTime: "456" });
    for (const bad of ["", "123\n", "0 1\n", "-1 2\n", "1 2", "1 2\n3 4\n", "x y\n"]) expect(parsePidRecord(bad)).toBeUndefined();
  });

  test("a link in place of the pid file is not followed", () => {
    const real = path.join(root, "real");
    writePidFile(real, { pid: 1, startTime: "2" });
    const link = path.join(root, "projectd.pid");
    fs.symlinkSync(real, link);
    expect(readPidFile(link)).toBeUndefined();
  });
});

describe("ensureDialerFolder (D28, VM-CF-2, SEC-12)", () => {
  const uid = process.getuid?.() ?? 0;

  test("makes vm/dialer/ 0700 once; the dialer socket lives inside it, outside the proxy VM folder", () => {
    const paths = pathsUnder(root);
    ensureVmFolder(paths, "linux");
    expect(ensureDialerFolder(paths, { uid })).toBe(path.join(paths.vmDir, "dialer"));
    expect(fs.statSync(paths.dialerDir).mode & 0o7777).toBe(0o700);
    expect(paths.dialerSocket).toBe(path.join(paths.vmDir, "dialer", "dialer.sock"));
    // A second call checks the folder that is there.
    expect(ensureDialerFolder(paths, { uid })).toBe(paths.dialerDir);
  });

  test("a link, a file or a folder open to others in its place is refused and kept; reclaim: remove it", () => {
    const paths = pathsUnder(root);
    ensureVmFolder(paths, "linux");
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, paths.dialerDir);
    expect(() => ensureDialerFolder(paths, { uid })).toThrow(/is not a folder \(a link/);
    expect(fs.lstatSync(paths.dialerDir).isSymbolicLink()).toBe(true);
    fs.unlinkSync(paths.dialerDir);
    fs.mkdirSync(paths.dialerDir, { mode: 0o755 });
    fs.chmodSync(paths.dialerDir, 0o755);
    expect(() => ensureDialerFolder(paths, { uid })).toThrow(/has mode 0755, not 0700/);
    expect(fs.statSync(paths.dialerDir).mode & 0o7777).toBe(0o755);
    fs.rmdirSync(paths.dialerDir);
    expect(ensureDialerFolder(paths, { uid })).toBe(paths.dialerDir);
  });

  test("an unsafe vm/ folder is refused before the dialer folder is made", () => {
    const paths = pathsUnder(root);
    ensureVmFolder(paths, "linux");
    fs.chmodSync(paths.vmDir, 0o755);
    expect(() => ensureDialerFolder(paths, { uid })).toThrow(/not 0700/);
    expect(fs.existsSync(paths.dialerDir)).toBe(false);
  });
});
