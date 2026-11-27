import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, test } from "vitest";

import { locateVmParts, parseVmPartsManifest, VM_PART_AGENT_INITRD, VM_PART_KERNEL_IMAGE, VM_PART_VZ_LAUNCHER, vmPartsDir } from "./assets.ts";
import type { ConsoleFileDeps } from "./console.ts";
import { assertVzSpikeHost, VZ_SPIKE_ENV } from "./host-support.ts";
import { vmLauncherKind } from "./launcher.ts";
import { VZ_KERNEL_BASE_ARGS, type VzChild, VzLauncher, type VzLauncherDeps, type VzLaunchSpec, vzLauncherArgv } from "./vz-launcher.ts";

const DIR = "/Users/u/.local/state/runfree/projects/0123456789ab/vm/s-1-abcdef";
const SPEC: VzLaunchSpec = {
  kernel: "/opt/rf/libexec/runfree/0.7.0/Image",
  initrd: "/opt/rf/libexec/runfree/0.7.0/agent-initrd.cpio.gz",
  kernelArgs: ["rf.session=1"],
  memoryMiB: 2048,
  cpus: 2,
  disks: [
    { path: "/Users/u/.local/state/runfree/projects/0123456789ab/vm/s-1-abcdef/root.img", mode: "rw" },
    { path: "/Users/u/.local/state/runfree/projects/0123456789ab/oauth.img", mode: "ro", serial: "rf-oauth" },
  ],
  shares: [
    {
      tag: "rf",
      dirs: [
        { name: "work", path: "/Users/u/code/app", readOnly: false },
        { name: "policy", path: "/Users/u/code/app/.runfree", readOnly: true },
      ],
    },
  ],
  transport: { dir: DIR },
};

describe("rf-vz command line (plan phase M; VM-CF-3 rule applied to the macOS launcher)", () => {
  test("is an exact list: fixed kernel arguments on hvc0, both ports in the VM folder, disks and one share tag", () => {
    expect(vzLauncherArgv("/opt/rf/libexec/runfree/0.7.0/rf-vz", SPEC)).toEqual([
      "/opt/rf/libexec/runfree/0.7.0/rf-vz",
      "boot",
      "--kernel",
      SPEC.kernel,
      "--initrd",
      SPEC.initrd,
      "--cmdline",
      "console=hvc0 root=/dev/vda rw rdinit=/init panic=-1 lockdown=confidentiality quiet rf.session=1",
      "--cpus",
      "2",
      "--memory-mib",
      "2048",
      "--port",
      "rf.ctl",
      `${DIR}/ctl`,
      "--port",
      "rf.net",
      `${DIR}/net`,
      "--disk",
      "rw",
      "-",
      SPEC.disks[0]?.path,
      "--disk",
      "ro",
      "rf-oauth",
      SPEC.disks[1]?.path,
      "--share",
      "rf",
      "work",
      "rw",
      "/Users/u/code/app",
      "--share",
      "rf",
      "policy",
      "ro",
      "/Users/u/code/app/.runfree",
    ]);
    expect(VZ_KERNEL_BASE_ARGS[0]).toBe("console=hvc0");
  });

  test("has no option for a network, vsock or extra serial device, or a console log (stdout is the console)", () => {
    const argv = vzLauncherArgv("/l/rf-vz", SPEC).join(" ");
    expect(argv).not.toMatch(/--(net|nic|network|vsock|socket-device|serial|console-log|fd)\b/);
  });

  test.each([
    ["a snapshot disk (the framework has no throwaway layer)", { disks: [{ path: "/d/root.img", mode: "snapshot" as const }] }, /no snapshot disk layer/],
    ["a relative kernel", { kernel: "Image" }, /kernel must be an absolute, normalized path/],
    ["a dotted initramfs path", { initrd: "/opt/../x" }, /initramfs must be an absolute, normalized path/],
    ["a newline in a share path", { shares: [{ tag: "rf", dirs: [{ name: "w", path: "/a\nb", readOnly: true }] }] }, /shared folder must be/],
    ["a repeated share tag", { shares: [{ tag: "rf", dirs: [{ name: "a", path: "/a", readOnly: true }] }, { tag: "rf", dirs: [{ name: "b", path: "/b", readOnly: true }] }] }, /repeated share tag/],
    ["a repeated folder name", { shares: [{ tag: "rf", dirs: [{ name: "a", path: "/a", readOnly: true }, { name: "a", path: "/b", readOnly: true }] }] }, /repeated folder name/],
    ["a share with no folder", { shares: [{ tag: "rf", dirs: [] }] }, /has no folder/],
    ["a bad disk serial", { disks: [{ path: "/d", mode: "ro" as const, serial: "Bad Serial" }] }, /bad disk serial/],
    ["an override of a fixed kernel key", { kernelArgs: ["console=ttyS0"] }, /kernel argument console is fixed/],
    ["a test hook other than the fail-only one", { kernelArgs: ["rftest=skip-lock"] }, /fail-only/],
    ["too much memory", { memoryMiB: 1 << 20 }, /bad memory size/],
    ["no vCPU", { cpus: 0 }, /bad vCPU count/],
  ])("refuses %s", (_label, change, message) => {
    expect(() => vzLauncherArgv("/l/rf-vz", { ...SPEC, ...change } as VzLaunchSpec)).toThrow(message);
  });

  test("refuses a VM folder whose socket paths exceed the 103-byte macOS sun_path (VM-PD-1a)", () => {
    // `${dir}/ctl` and `${dir}/net` are dir + 4 bytes.
    const fits = `/${"a".repeat(98)}`;
    expect(() => vzLauncherArgv("/l/rf-vz", { ...SPEC, transport: { dir: fits } })).not.toThrow();
    expect(() => vzLauncherArgv("/l/rf-vz", { ...SPEC, transport: { dir: `${fits}b` } })).toThrow(/104 bytes, over the 103-byte unix socket limit on macOS.*XDG_STATE_HOME/);
  });
});

describe("macOS spike gate (RUNFREE_VZ_SPIKE)", () => {
  const MAC = { platform: "darwin" as NodeJS.Platform, arch: "arm64" };
  test("passes only on macOS Apple Silicon, in a developer build, with the switch set to 1", () => {
    expect(() => assertVzSpikeHost(MAC, { [VZ_SPIKE_ENV]: "1" }, true)).not.toThrow();
    expect(() => assertVzSpikeHost(MAC, {}, true)).toThrow(/set RUNFREE_VZ_SPIKE=1 in a developer build/);
    expect(() => assertVzSpikeHost(MAC, { [VZ_SPIKE_ENV]: "yes" }, true)).toThrow(/RUNFREE_VZ_SPIKE=1/);
    expect(() => assertVzSpikeHost({ platform: "darwin", arch: "x64" }, { [VZ_SPIKE_ENV]: "1" }, true)).toThrow(/macOS Apple Silicon only/);
    expect(() => assertVzSpikeHost({ platform: "linux", arch: "x64" }, { [VZ_SPIKE_ENV]: "1" }, true)).toThrow(/macOS Apple Silicon only/);
  });
  test("a release build refuses, and names the switch when it is set", () => {
    expect(() => assertVzSpikeHost(MAC, { [VZ_SPIKE_ENV]: "1" }, false)).toThrow(/not part of this release build.*Unset RUNFREE_VZ_SPIKE/);
    expect(() => assertVzSpikeHost(MAC, {}, false)).toThrow(/not part of this release build of runfree$/);
  });
  test("the launcher kind follows the host: qemu on Linux x86_64, vz on macOS Apple Silicon, none elsewhere", () => {
    expect(vmLauncherKind({ platform: "linux", arch: "x64" })).toBe("qemu");
    expect(vmLauncherKind(MAC)).toBe("vz");
    expect(() => vmLauncherKind({ platform: "linux", arch: "arm64" })).toThrow(/no VM launcher for linux arm64/);
  });
});

// ------------------------------------------------------------------ start()

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    execFileSync("chmod", ["-R", "u+w", d]);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const FILES: Record<string, string> = { [VM_PART_KERNEL_IMAGE]: "k", [VM_PART_AGENT_INITRD]: "a", "converter-initrd.cpio.gz": "c", [VM_PART_VZ_LAUNCHER]: "vz" };

function darwinParts() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rf-vz-")));
  dirs.push(base);
  const binary = path.join(base, "prefix/bin/runfree");
  fs.mkdirSync(path.dirname(binary), { recursive: true, mode: 0o755 });
  fs.writeFileSync(binary, "b", { mode: 0o755 });
  const dir = vmPartsDir(binary, "0.7.0").dir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const [n, c] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, n), c, { mode: 0o644 });
  for (let p = dir; p !== base; p = path.dirname(p)) fs.chmodSync(p, 0o755);
  const manifest = parseVmPartsManifest({ version: "0.7.0", target: "darwin-arm64", parts: Object.fromEntries(Object.entries(FILES).map(([n, c]) => [n, sha(c)])) }, "t");
  return { base, dir, parts: locateVmParts(manifest, binary) };
}

class FakeChild extends EventEmitter implements VzChild {
  readonly stdout = new PassThrough();
  readonly pid = 4321;
  readonly signals: NodeJS.Signals[] = [];
  constructor(private readonly obeys: boolean) {
    super();
  }
  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.obeys) setImmediate(() => this.emit("close"));
    return true;
  }
}

function memConsole(): ConsoleFileDeps & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    removeOld: (p) => void files.delete(p),
    createNew: (p) => {
      files.set(p, "");
      return 3;
    },
    write: () => {},
    close: () => {},
  };
}

function deps(over: Partial<VzLauncherDeps> & { child?: FakeChild } = {}) {
  const spawned: string[][] = [];
  const child = over.child ?? new FakeChild(true);
  const consoleFile = memConsole();
  const d: VzLauncherDeps = {
    host: { platform: "darwin", arch: "arm64" },
    env: { [VZ_SPIKE_ENV]: "1" },
    devSwitches: true,
    spawn: (argv) => {
      spawned.push([...argv]);
      return child;
    },
    consoleFile,
    stopGraceMs: 20,
    ...over,
  };
  return { d, spawned, child, consoleFile };
}

describe("VzLauncher.start (the seam's start → console, transportSockets, stop)", () => {
  const start = (parts: ReturnType<typeof darwinParts>["parts"], vmDir: string) => ({
    parts,
    kernel: VM_PART_KERNEL_IMAGE,
    initrd: VM_PART_AGENT_INITRD,
    consolePath: `${vmDir}/console`,
    kernelArgs: [],
    memoryMiB: 512,
    cpus: 1,
    disks: [],
    shares: [],
    transport: { dir: vmDir },
  });

  test.each([
    ["on Linux", { host: { platform: "linux" as NodeJS.Platform, arch: "x64" } }, /macOS Apple Silicon only/],
    ["without the switch", { env: {} }, /RUNFREE_VZ_SPIKE=1/],
    ["in a release build", { devSwitches: false }, /not part of this release build/],
  ])("refuses %s before any console file or process", (_label, over, message) => {
    const { parts, base } = darwinParts();
    const { d, spawned, consoleFile } = deps(over);
    expect(() => new VzLauncher(d).start(start(parts, `${base}/vm`))).toThrow(message);
    expect(spawned).toEqual([]);
    expect(consoleFile.files.size).toBe(0);
  });

  test("refuses a launcher part that does not match the manifest before any process", () => {
    const { parts, base, dir } = darwinParts();
    execFileSync("chmod", ["u+w", dir]);
    fs.chmodSync(path.join(dir, VM_PART_VZ_LAUNCHER), 0o644);
    fs.writeFileSync(path.join(dir, VM_PART_VZ_LAUNCHER), "swapped");
    const { d, spawned } = deps();
    expect(() => new VzLauncher(d).start(start(parts, `${base}/vm`))).toThrow(/rf-vz does not match this build's manifest/);
    expect(spawned).toEqual([]);
  });

  test("spawns the verified helper with the exact argv, reads the boot proof from its stdout, stops with SIGTERM", async () => {
    const { parts, base, dir } = darwinParts();
    const { d, spawned, child } = deps();
    const vm = new VzLauncher(d).start(start(parts, `${base}/vm`));
    expect(spawned).toEqual([vzLauncherArgv(path.join(dir, VM_PART_VZ_LAUNCHER), { ...start(parts, `${base}/vm`), kernel: path.join(dir, VM_PART_KERNEL_IMAGE), initrd: path.join(dir, VM_PART_AGENT_INITRD) })]);
    expect(vm.transportSockets).toEqual({ "rf.ctl": `${base}/vm/ctl`, "rf.net": `${base}/vm/net` });
    child.stdout.write("[    0.1] booting\n[init] LOCKED\n");
    await new Promise((r) => setImmediate(r));
    expect(vm.console.proof).toBe("locked");
    await vm.stop();
    await vm.stop();
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  test("SIGKILL follows when the helper ignores SIGTERM past the grace", async () => {
    const { parts, base } = darwinParts();
    const { d, child } = deps({ child: new FakeChild(false) });
    const vm = new VzLauncher(d).start(start(parts, `${base}/vm`));
    await vm.stop();
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("a guest panic line on the console kills the helper at once", async () => {
    const { parts, base } = darwinParts();
    const { d, child } = deps({ child: new FakeChild(false) });
    const vm = new VzLauncher(d).start(start(parts, `${base}/vm`));
    child.stdout.write("Kernel panic - not syncing: Attempted to kill init!\n");
    await vm.exited;
    expect(child.signals).toEqual(["SIGKILL"]);
  });
});
