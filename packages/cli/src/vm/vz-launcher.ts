// The macOS VM launcher, host side (VM runtime plan phase M, M0; spec §18,
// D21, D29, D39, D40). A stub for the spike: it maps a VM spec to the exact
// command line of the signed Swift helper `rf-vz`
// (packages/vm-runtime/macos/) and starts it; nothing calls it yet, and it
// refuses unless `assertVzSpikeHost` passes (macOS Apple Silicon, a developer
// build, RUNFREE_VZ_SPIKE=1).
//
//   projectd ─spawn─▶ rf-vz boot <exact argv>      (virtualization entitlement only, O9)
//                       ├─ Virtualization.framework VM: Linux boot loader,
//                       │  virtio console hvc0, ports rf.ctl / rf.net,
//                       │  virtio-blk, virtiofs, entropy, balloon; NO network device
//                       ├─ <vm folder>/ctl, net: 0600 unix socket servers, one
//                       │  client at a time, bridged to the two ports
//                       └─ stdout: the boot console (BootConsole reads the proof)
//
// The argv is fixed by Runfree and tested as an exact list, as QEMU's is
// (VM-CF-3): every path absolute and normalized, socket paths within the
// macOS 103-byte `sun_path` (VM-PD-1a), kernel arguments checked by the same
// rule as QEMU's (no override of a fixed key, no `rftest=` but the fail-only
// one), and no option for a network device, a vsock device, a serial port
// beyond the console, or a pre-connected socket (D30).
//
// Differences from QEMU the spec must settle in M1 (recorded, not solved
// here): the framework has no `snapshot=on` disk layer (refused below), no
// QMP and so no `VSERPORT_CHANGE` (VM-MX-10), and no chardev reconnect of its
// own (the helper's socket bridge provides one client at a time, VM-MX-11).

import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

import { CliError } from "../errors.ts";
import { type VmParts, VM_PART_VZ_LAUNCHER, verifyVmParts } from "./assets.ts";
import { isNormalizedAbsolute } from "./confine.ts";
import { BootConsole, type ConsoleFileDeps, DEFAULT_CONSOLE_FILE_DEPS } from "./console.ts";
import { assertVzSpikeHost, CURRENT_VM_HOST, type VmHost } from "./host-support.ts";
import type { LaunchedVm, VmLauncher } from "./launcher.ts";
import { assertKernelArgs, MUX_PORTS, type MuxPort, muxSocketPath } from "./qemu.ts";
import { unixSocketPathMax } from "./sockets.ts";

/**
 * Fixed kernel arguments on macOS: the linux-x64 set (qemu.ts
 * `KERNEL_BASE_ARGS`) with the console on the virtio console `hvc0` (the
 * framework has no UART) and without the x86-only `initcall_blacklist`.
 */
export const VZ_KERNEL_BASE_ARGS: readonly string[] = Object.freeze([
  "console=hvc0",
  "root=/dev/vda",
  "rw",
  "rdinit=/init",
  "panic=-1",
  "lockdown=confidentiality",
  "quiet",
]);

export type VzDisk = Readonly<{
  path: string;
  /** `snapshot` is refused: the framework has no throwaway layer (M1: a per-session copy). */
  mode: "ro" | "rw" | "snapshot";
  /** The virtio-blk serial (`blockDeviceIdentifier`); the guest finds the disk by it (VM-PX-7). */
  serial?: string;
}>;

/** One folder of a share; one tag serves many folders (D31: one tag, bind-mounted in the guest). */
export type VzShareDir = Readonly<{ name: string; path: string; readOnly: boolean }>;
export type VzShare = Readonly<{ tag: string; dirs: readonly VzShareDir[] }>;

export type VzLaunchSpec = Readonly<{
  kernel: string;
  initrd: string;
  kernelArgs: readonly string[];
  memoryMiB: number;
  cpus: number;
  disks: readonly VzDisk[];
  shares: readonly VzShare[];
  /** The VM's folder (VM-PD-1a): the helper serves `ctl` and `net` there. */
  transport: Readonly<{ dir: string }>;
}>;

const TAG = /^[a-z][a-z0-9-]{0,30}$/;
const SHARE_DIR_NAME = /^[a-z0-9-]{1,32}$/;
const DISK_SERIAL = /^[a-z][a-z0-9-]{0,19}$/;

function refuse(message: string): never {
  throw new CliError(`refusing to start the macOS VM launcher: ${message}`);
}

function plainPath(label: string, p: string): string {
  if (!isNormalizedAbsolute(p) || /[\n\r]/.test(p)) refuse(`${label} must be an absolute, normalized path: ${JSON.stringify(p)}`);
  return p;
}

/** The exact `rf-vz boot` command line. */
export function vzLauncherArgv(launcher: string, o: VzLaunchSpec): string[] {
  if (!Number.isSafeInteger(o.memoryMiB) || o.memoryMiB < 64 || o.memoryMiB > 65536) refuse(`bad memory size ${o.memoryMiB}`);
  if (!Number.isSafeInteger(o.cpus) || o.cpus < 1 || o.cpus > 64) refuse(`bad vCPU count ${o.cpus}`);
  try {
    assertKernelArgs(o.kernelArgs);
  } catch (error) {
    refuse((error as Error).message.replace(/^refusing to start QEMU: /, ""));
  }
  const dir = plainPath("VM folder", o.transport.dir);
  const max = unixSocketPathMax("darwin");
  const ports = MUX_PORTS.flatMap((port: MuxPort) => {
    const sock = muxSocketPath(dir, port);
    const bytes = Buffer.byteLength(sock);
    if (bytes > max) refuse(`transport socket path is ${bytes} bytes, over the ${max}-byte unix socket limit on macOS: ${dir}. Set XDG_STATE_HOME to a shorter folder`);
    return ["--port", port, sock];
  });
  const disks = o.disks.flatMap((d) => {
    if (d.mode === "snapshot") refuse("Virtualization.framework has no snapshot disk layer; the agent image disk needs a per-session copy first (phase M, M1)");
    if (d.mode !== "ro" && d.mode !== "rw") refuse(`bad disk mode ${String(d.mode)}`);
    if (d.serial !== undefined && !DISK_SERIAL.test(d.serial)) refuse(`bad disk serial ${JSON.stringify(d.serial)}`);
    return ["--disk", d.mode, d.serial ?? "-", plainPath("disk", d.path)];
  });
  const tags = new Set<string>();
  const shares = o.shares.flatMap((s) => {
    if (!TAG.test(s.tag) || tags.has(s.tag)) refuse(`bad or repeated share tag ${JSON.stringify(s.tag)}`);
    tags.add(s.tag);
    if (s.dirs.length === 0) refuse(`share ${s.tag} has no folder`);
    const names = new Set<string>();
    return s.dirs.flatMap((d) => {
      if (!SHARE_DIR_NAME.test(d.name) || names.has(d.name)) refuse(`bad or repeated folder name ${JSON.stringify(d.name)} in share ${s.tag}`);
      names.add(d.name);
      return ["--share", s.tag, d.name, d.readOnly ? "ro" : "rw", plainPath("shared folder", d.path)];
    });
  });
  return [
    plainPath("launcher", launcher),
    "boot",
    "--kernel",
    plainPath("kernel", o.kernel),
    "--initrd",
    plainPath("initramfs", o.initrd),
    "--cmdline",
    [...VZ_KERNEL_BASE_ARGS, ...o.kernelArgs].join(" "),
    "--cpus",
    String(o.cpus),
    "--memory-mib",
    String(o.memoryMiB),
    ...ports,
    ...disks,
    ...shares,
  ];
}

export type VzChild = Readonly<{
  readonly stdout: Readable | null;
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
  once(event: "close", listener: () => void): unknown;
}>;

export type VzLauncherDeps = Readonly<{
  host: VmHost;
  env: Readonly<Record<string, string | undefined>>;
  devSwitches?: boolean;
  spawn(argv: readonly string[]): VzChild;
  consoleFile: ConsoleFileDeps;
  /** Grace after SIGTERM (the helper stops the VM) before SIGKILL. */
  stopGraceMs: number;
}>;

export const DEFAULT_VZ_LAUNCHER_DEPS: VzLauncherDeps = Object.freeze({
  host: CURRENT_VM_HOST,
  env: process.env,
  // stdin ignored: the console gets no host input. stderr ignored as QEMU's is.
  // An empty environment, as rfconfine gives every helper: no daemon variable reaches it.
  spawn: (argv: readonly string[]) => spawn(argv[0] as string, argv.slice(1), { stdio: ["ignore", "pipe", "ignore"], env: {} }),
  consoleFile: DEFAULT_CONSOLE_FILE_DEPS,
  stopGraceMs: 5000,
});

export type VzStart = Readonly<{
  /** Located darwin-arm64 parts; the names are manifest names, hashed before this start. */
  parts: VmParts;
  kernel: string;
  initrd: string;
  /** This boot's console file; an older boot's file there is removed first. */
  consolePath: string;
}> &
  Omit<VzLaunchSpec, "kernel" | "initrd">;

export class VzLauncher implements VmLauncher<VzStart> {
  readonly kind = "vz" as const;
  readonly #deps: VzLauncherDeps;

  constructor(deps: VzLauncherDeps = DEFAULT_VZ_LAUNCHER_DEPS) {
    this.#deps = deps;
  }

  /** Host gate, part hashes and argv checks before the console file or any process exists. */
  start(o: VzStart): LaunchedVm {
    const d = this.#deps;
    assertVzSpikeHost(d.host, d.env, d.devSwitches);
    const [launcher, kernel, initrd] = verifyVmParts(o.parts, [VM_PART_VZ_LAUNCHER, o.kernel, o.initrd]);
    const argv = vzLauncherArgv(launcher, { ...o, kernel, initrd });
    let child: VzChild | undefined;
    const bootConsole = BootConsole.create(o.consolePath, () => child?.kill("SIGKILL"), d.consoleFile);
    try {
      child = d.spawn(argv);
    } catch (error) {
      bootConsole.close();
      throw error;
    }
    const started = child;
    started.stdout?.on("data", (chunk: Buffer) => bootConsole.push(chunk));
    let gone = false;
    const exited = new Promise<void>((resolve) => {
      started.once("close", () => {
        gone = true;
        bootConsole.close();
        resolve();
      });
    });
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopping ??= (async () => {
        if (gone) return;
        started.kill("SIGTERM");
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([exited, new Promise<void>((resolve) => (timer = setTimeout(resolve, d.stopGraceMs)))]);
        clearTimeout(timer);
        if (!gone) started.kill("SIGKILL");
        await exited;
      })();
      return stopping;
    };
    const dir = o.transport.dir;
    return {
      console: bootConsole,
      transportSockets: { "rf.ctl": muxSocketPath(dir, "rf.ctl"), "rf.net": muxSocketPath(dir, "rf.net") },
      stop,
      exited,
    };
  }
}
