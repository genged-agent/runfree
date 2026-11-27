// Boots the darwin-arm64 guest parts under qemu-system-aarch64 on a Linux
// host (plan phase M, M0; `make test-vm-arm64-guest`, opt-in, never a gate).
//
// What this proves: the arm64 guest image itself. The pinned Ubuntu arm64
// kernel boots the Runfree initramfs, the init locks the kernel (first
// `[init]` line LOCKED: module loading and kexec off, lockdown
// confidentiality; the agent initramfs also loads the shipped virtiofs
// module under lockdown), `vsockbridge` (aarch64 musl) finds its two
// virtio-serial ports by name, the host mux syncs over them, and exec runs.
//
// What this does NOT prove: anything about macOS, Virtualization.framework,
// App Sandbox, Apple Silicon or speed. QEMU runs here under TCG (software
// emulation on an x86_64 host) with devices chosen to look like what the
// framework gives a Linux guest:
//
//   framework device                          QEMU stand-in here
//   VZVirtioConsoleDeviceSerialPortConfiguration  virtio-serial-pci + virtconsole  -> /dev/hvc0
//   VZVirtioConsoleDeviceConfiguration ports      virtio-serial-pci + 2 virtserialport
//     named rf.ctl, rf.net                        named rf.ctl, rf.net -> /dev/vport1p1, p2
//   VZVirtioBlockDeviceConfiguration              virtio-blk-pci
//   VZVirtioEntropyDeviceConfiguration            virtio-rng-pci
//   VZVirtioTraditionalMemoryBalloonDevice        virtio-balloon-pci
//   no network device                             -nic none, -nodefaults
//
// The framework's own port behaviour (no host-connect event, pipe-backed
// attachments, reconnect) is a Mac spike item, not something QEMU shows.

import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MUX_SERVICES } from "@runfree/runtime-contracts/vm-mux-frames";

import { VM_PART_AGENT_INITRD, VM_PART_CONVERTER_INITRD, VM_PART_KERNEL_IMAGE } from "../packages/cli/src/vm/assets.ts";
import { BootConsole } from "../packages/cli/src/vm/console.ts";
import { captureExec } from "../packages/cli/src/vm/exec-client.ts";
import { HostMux } from "../packages/cli/src/vm/mux.ts";
import { checkVmPartsFolder } from "./vm-parts.ts";

export const QEMU_AARCH64 = "/usr/bin/qemu-system-aarch64";
/**
 * The darwin-arm64 kernel command line (the VZ launcher passes the same):
 * the console is the virtio console `hvc0`, not a UART; every other value
 * is the linux-x64 `KERNEL_BASE_ARGS` (qemu.ts) minus the x86-only
 * `initcall_blacklist`.
 */
export const ARM64_GUEST_CMDLINE = ["console=hvc0", "root=/dev/vda", "rw", "rdinit=/init", "panic=-1", "lockdown=confidentiality", "quiet"] as const;

export type Arm64GuestBoot = Readonly<{
  kernel: string;
  initrd: string;
  disk: string;
  /** The VM's 0700 folder: `ctl` and `net` are QEMU's socket servers there. */
  dir: string;
  memoryMiB?: number;
  cpus?: number;
}>;

function plainPath(label: string, p: string): string {
  if (!path.isAbsolute(p) || /[,\0\n]/.test(p)) throw new Error(`${label} must be an absolute path without commas: ${JSON.stringify(p)}`);
  return p;
}

/** The exact QEMU command line; no network device, no monitor, no vsock. */
export function arm64GuestQemuArgv(o: Arm64GuestBoot): string[] {
  const dir = plainPath("VM folder", o.dir);
  return [
    QEMU_AARCH64,
    "-M",
    "virt",
    "-accel",
    "tcg",
    "-cpu",
    "max",
    "-smp",
    String(o.cpus ?? 1),
    "-m",
    String(o.memoryMiB ?? 512),
    "-nodefaults",
    "-no-user-config",
    "-display",
    "none",
    "-no-reboot",
    "-nic",
    "none",
    "-kernel",
    plainPath("kernel", o.kernel),
    "-initrd",
    plainPath("initramfs", o.initrd),
    "-append",
    ARM64_GUEST_CMDLINE.join(" "),
    // The boot console: a one-port virtio console, as hvc0.
    "-device",
    "virtio-serial-pci,id=con,max_ports=1",
    "-chardev",
    "stdio,id=hvc,signal=off",
    "-device",
    "virtconsole,bus=con.0,chardev=hvc",
    // The two muxed ports, named as the framework names them.
    "-device",
    "virtio-serial-pci,id=ports",
    "-chardev",
    `socket,id=rfctl,path=${dir}/ctl,server=on,wait=off`,
    "-device",
    "virtserialport,bus=ports.0,chardev=rfctl,name=rf.ctl",
    "-chardev",
    `socket,id=rfnet,path=${dir}/net,server=on,wait=off`,
    "-device",
    "virtserialport,bus=ports.0,chardev=rfnet,name=rf.net",
    "-drive",
    `id=d0,file=${plainPath("disk", o.disk)},format=raw,if=none`,
    "-device",
    "virtio-blk-pci,drive=d0",
    "-device",
    "virtio-rng-pci",
    "-device",
    "virtio-balloon-pci",
  ];
}

type Check = { name: string; ok: boolean; detail: string };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** What the guest checks look for, beyond the base set. */
export type GuestKind = "converter" | "agent" | "proxy-like";
export type GuestCheckOptions = Readonly<{
  kind: GuestKind;
  /** The VM folder holding the launcher's `ctl` and `net` sockets. */
  dir: string;
  deadlineMs: number;
  onViolation(): void;
  /** Agent only: mount this virtiofs tag and check ownership and the read-only folder (Mac spike). */
  share?: Readonly<{ tag: string; rwDir: string; roDir: string }>;
  /** Close the ctl mux, connect a new one, run exec again (VM-MX-11 over the launcher's bridge). */
  reconnect?: boolean;
  /** Last: panic the guest from root (the caller checks that the VM ends). */
  panic?: boolean;
}>;

/**
 * The host-side checks once a guest printed `[init] LOCKED`: mux sync on the
 * VM's ports, exec in an aarch64 guest, port names, the lock state. Used for
 * the QEMU boot here and, with `--attach`, for a VM the Mac launcher booted.
 */
export async function guestChecks(o: GuestCheckOptions): Promise<Check[]> {
  const checks: Check[] = [];
  const kind = o.kind;
  const muxKind = kind === "agent" ? "agent" : "converter";
  const started = Date.now();
  const muxes: HostMux[] = [];
  const port = (name: "rf.ctl" | "rf.net") => {
    const m = new HostMux({ path: path.join(o.dir, name === "rf.ctl" ? "ctl" : "net"), vm: muxKind, port: name, onOpen: (st) => st.destroy(), onViolation: o.onViolation });
    muxes.push(m);
    m.start();
    return m;
  };
  try {
    let ctl = port("rf.ctl");
    if (kind === "agent") port("rf.net");
    const synced = (list: readonly HostMux[]) =>
      Promise.race([Promise.all(list.map((m) => m.whenReady())).then(() => true), delay(Math.max(1000, o.deadlineMs - (Date.now() - started))).then(() => false)]);
    const ready = await synced(muxes);
    checks.push({ name: `${kind}: host mux synced on ${muxes.map((m) => m.port).join(" and ")}`, ok: ready, detail: ready ? "sync echo seen" : "no sync before the deadline" });
    if (!ready) return checks;
    const bb = kind === "agent" ? "/run/rf/busybox" : "/bin/busybox";
    const run = async (script: string, uid = 0) => {
      const r = await captureExec(ctl.open(MUX_SERVICES.exec), { argv: [bb, "sh", "-c", script], uid, gid: uid, cwd: "/", env: {} }, { label: `${kind} exec`, timeoutMs: 120_000 });
      return { status: r.status, out: (r.stdout.toString("utf8") + r.stderr.toString("utf8")).trim() };
    };
    const one = (text: string) => text.replace(/\n/g, " ");
    const arch = await run(`${bb} uname -m`);
    checks.push({ name: `${kind}: exec over the mux runs in an aarch64 guest`, ok: arch.status === 0 && arch.out === "aarch64", detail: `uname -m: ${arch.out}` });
    const ports = await run(`for p in /sys/class/virtio-ports/*; do echo "$(${bb} basename $p)=$(${bb} cat $p/name)"; done; ${bb} ls /dev/hvc0`);
    checks.push({
      name: `${kind}: guest sees hvc0 and ports named rf.ctl, rf.net`,
      ok: ports.status === 0 && /=rf\.ctl/.test(ports.out) && /=rf\.net/.test(ports.out) && /\/dev\/hvc0/.test(ports.out),
      detail: one(ports.out),
    });
    const lock = await run(`${bb} cat /proc/sys/kernel/modules_disabled /proc/sys/kernel/kexec_load_disabled /sys/kernel/security/lockdown`);
    checks.push({ name: `${kind}: kernel stays locked after boot`, ok: lock.status === 0 && /^1\n1\n.*\[confidentiality\]/s.test(lock.out), detail: one(lock.out) });
    const net = await run(`${bb} ls /sys/class/net`);
    checks.push({ name: `${kind}: no network device (only lo)`, ok: net.status === 0 && net.out === "lo", detail: one(net.out) });
    // virtio device id 19 (0x0013) is vsock.
    const vsock = await run(`${bb} cat /sys/bus/virtio/devices/*/device | ${bb} grep -c -x 0x0013; ${bb} ls /dev | ${bb} grep -c -x vsock`);
    checks.push({ name: `${kind}: no vsock device`, ok: /^0\s+0$/.test(vsock.out), detail: `virtio vsock devices, /dev/vsock: ${one(vsock.out)}` });
    if (kind === "agent") {
      const fs9 = await run(`${bb} grep -c '^virtiofs ' /proc/modules; ${bb} grep -c virtiofs /proc/filesystems`);
      checks.push({ name: "agent: shipped virtiofs module loaded under lockdown", ok: fs9.status === 0 && fs9.out === "1\n1", detail: one(fs9.out) });
    }
    if (kind === "proxy-like") {
      // `serial` has no trailing newline: one echo per file.
      const blk = await run(`for f in /sys/block/vdb/serial /sys/block/vdb/ro /sys/block/vda/ro; do echo "$(${bb} cat $f)"; done`);
      checks.push({ name: "proxy-like: second disk found by serial rf-oauth, first disk read-write, second read-only", ok: blk.status === 0 && blk.out === "rf-oauth\n1\n0", detail: one(blk.out) });
    }
    if (o.share !== undefined && kind === "agent") {
      const m = `/mnt/${o.share.tag}`;
      const mount = await run(`${bb} mkdir -p ${m} && ${bb} mount -t virtiofs ${o.share.tag} ${m} && ${bb} ls ${m} && ${bb} stat -c '%u:%g %a %n' ${m}/${o.share.rwDir} ${m}/${o.share.rwDir}/host-file`);
      checks.push({ name: `agent: virtiofs tag ${o.share.tag} mounts with folders ${o.share.rwDir}, ${o.share.roDir} (one tag, many folders, D31)`, ok: mount.status === 0 && mount.out.includes(o.share.rwDir) && mount.out.includes(o.share.roDir), detail: one(mount.out) });
      if (mount.status === 0) {
        const asAgent = await run(`echo agent > ${m}/${o.share.rwDir}/guest-1000 && ${bb} stat -c '%u:%g' ${m}/${o.share.rwDir}/guest-1000 && ${bb} cat ${m}/${o.share.rwDir}/host-file`, 1000);
        checks.push({ name: "agent: guest uid 1000 writes the rw folder and reads a host (uid 501) file", ok: asAgent.status === 0, detail: `INFO ownership seen in the guest: ${one(asAgent.out)}` });
        const asRoot = await run(`echo root > ${m}/${o.share.rwDir}/guest-root && ${bb} stat -c '%u:%g' ${m}/${o.share.rwDir}/guest-root`);
        checks.push({ name: "agent: guest root writes the rw folder", ok: asRoot.status === 0, detail: `INFO ${one(asRoot.out)}` });
        const ro = await run(`echo x > ${m}/${o.share.roDir}/guest-write 2>&1; echo status=$?`);
        checks.push({ name: "agent: the ro folder refuses a guest write", ok: /status=[1-9]/.test(ro.out), detail: one(ro.out) });
      }
    }
    if (o.reconnect === true) {
      ctl.close();
      muxes.splice(muxes.indexOf(ctl), 1);
      ctl = port("rf.ctl");
      const again = await synced([ctl]);
      const after = again ? await run(`${bb} echo reconnected`) : { status: undefined, out: "" };
      checks.push({ name: `${kind}: a new host client re-syncs rf.ctl and exec works again (VM-MX-11)`, ok: again && after.out === "reconnected", detail: again ? after.out : "no sync after reconnect" });
    }
    if (o.panic === true) {
      // The caller checks that the launcher then exits (panic=-1 + no reboot: the VM ends, VM-MX-10).
      void captureExec(ctl.open(MUX_SERVICES.exec), { argv: [bb, "sh", "-c", "echo c > /proc/sysrq-trigger"], uid: 0, gid: 0, cwd: "/", env: {} }, { label: `${kind} panic`, timeoutMs: 5000 }).catch(() => {});
      await delay(500);
      checks.push({ name: `${kind}: guest panic sent (sysrq c); the launcher must exit next`, ok: true, detail: "see the caller's exit check" });
    }
    return checks;
  } finally {
    for (const m of muxes) m.close();
  }
}

async function bootOne(kind: "converter" | "agent", parts: string, work: string, deadlineMs: number): Promise<Check[]> {
  const checks: Check[] = [];
  const dir = fs.mkdtempSync(path.join(work, `${kind[0]}-`));
  fs.chmodSync(dir, 0o700);
  const disk = path.join(dir, "disk.ext4");
  const mkfs = childProcess.spawnSync("mkfs.ext4", ["-q", "-F", "-E", "root_owner=0:0", disk, "64M"], { encoding: "utf8" });
  if (mkfs.status !== 0) throw new Error(`mkfs.ext4: ${mkfs.stderr}`);
  const argv = arm64GuestQemuArgv({
    kernel: path.join(parts, VM_PART_KERNEL_IMAGE),
    initrd: path.join(parts, kind === "agent" ? VM_PART_AGENT_INITRD : VM_PART_CONVERTER_INITRD),
    disk,
    dir,
  });
  const consolePath = path.join(dir, "console");
  const started = Date.now();
  const child = childProcess.spawn(argv[0] as string, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
  let exited = false;
  child.once("close", () => (exited = true));
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
  const bootConsole = BootConsole.create(consolePath, () => child.kill("SIGKILL"));
  child.stdout.on("data", (c: Buffer) => bootConsole.push(c));
  try {
    while (bootConsole.proof === "pending" && !exited && Date.now() - started < deadlineMs) await delay(100);
    const bootS = ((Date.now() - started) / 1000).toFixed(1);
    checks.push({ name: `${kind}: first [init] line is LOCKED`, ok: bootConsole.proof === "locked", detail: `${bootConsole.proofLine ?? "(none)"} after ${bootS} s (TCG)` });
    if (bootConsole.proof !== "locked") return checks;
    checks.push(...(await guestChecks({ kind, dir, deadlineMs: Math.max(1000, deadlineMs - (Date.now() - started)), onViolation: () => child.kill("SIGKILL"), reconnect: kind === "converter" })));
    return checks;
  } finally {
    if (!exited) child.kill("SIGKILL");
    while (!exited) await delay(20);
    bootConsole.close();
    if (checks.some((c) => !c.ok)) {
      const tail = fs.existsSync(consolePath) ? fs.readFileSync(consolePath, "latin1").slice(-1500) : "";
      console.error(`--- ${kind} console tail ---\n${tail}\n--- qemu stderr ---\n${stderr}`);
    }
  }
}

function printChecks(checks: readonly Check[]): number {
  for (const c of checks) console.log(`  ${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed === 0 ? `all ${checks.length} checks passed` : `${failed} of ${checks.length} checks failed`);
  return failed === 0 ? 0 : 1;
}

/**
 * `--attach <vm folder> --kind <k> [--share <tag>:<rw folder>:<ro folder>] [--reconnect]`:
 * the guest checks against a VM another launcher booted (scripts/mac-spike.sh,
 * after the launcher's console log shows `[init] LOCKED`). Boots nothing.
 */
async function attach(argv: readonly string[]): Promise<number> {
  let dir: string | undefined;
  let kind: GuestKind | undefined;
  let share: { tag: string; rwDir: string; roDir: string } | undefined;
  let reconnect = false;
  let panic = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--attach" && v !== undefined) dir = path.resolve(argv[++i] as string);
    else if (a === "--kind" && (v === "converter" || v === "agent" || v === "proxy-like")) kind = argv[++i] as GuestKind;
    else if (a === "--share" && v !== undefined && /^[a-z][a-z0-9-]*:[a-z0-9-]+:[a-z0-9-]+$/.test(v)) {
      const [tag, rwDir, roDir] = (argv[++i] as string).split(":") as [string, string, string];
      share = { tag, rwDir, roDir };
    } else if (a === "--reconnect") reconnect = true;
    else if (a === "--panic") panic = true;
    else {
      console.error("usage: arm64-guest-boot.ts --attach <vm folder> --kind converter|agent|proxy-like [--share <tag>:<rw>:<ro>] [--reconnect] [--panic]");
      return 2;
    }
  }
  if (dir === undefined || kind === undefined) {
    console.error("--attach needs a VM folder and --kind");
    return 2;
  }
  const checks = await guestChecks({ kind, dir, deadlineMs: 60_000, onViolation: () => console.error("mux protocol violation: stop the VM"), reconnect, panic, ...(share === undefined ? {} : { share }) });
  return printChecks(checks);
}

async function main(argv: readonly string[]): Promise<number> {
  const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
  const version = (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
  if (argv[0] === "--attach") return attach(argv);
  let parts = path.join(repoRoot, "dist/vm-parts-darwin-arm64/libexec/runfree", version);
  let deadlineS = 600;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--parts" && argv[i + 1] !== undefined) parts = path.resolve(argv[++i] as string);
    else if (argv[i] === "--deadline-s" && argv[i + 1] !== undefined) deadlineS = Number(argv[++i]);
    else {
      console.error("usage: arm64-guest-boot.ts [--parts <darwin-arm64 parts folder>] [--deadline-s <seconds per boot>]");
      return 2;
    }
  }
  if (!fs.existsSync(QEMU_AARCH64)) {
    console.error(`${QEMU_AARCH64} not found: install the official Ubuntu package qemu-system-arm`);
    return 2;
  }
  // The folder must match its SHA256SUMS before anything boots.
  checkVmPartsFolder(parts, version, "darwin-arm64");
  // A short folder: socket paths stay far below sun_path.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "rf-a64-"));
  const checks: Check[] = [];
  try {
    for (const kind of ["converter", "agent"] as const) checks.push(...(await bootOne(kind, parts, work, deadlineS * 1000)));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log("darwin-arm64 guest parts under qemu-system-aarch64 (TCG on Linux x86_64).");
  console.log("Evidence for the guest image only: not macOS, Virtualization.framework, App Sandbox or performance evidence.");
  return printChecks(checks);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  // Exit explicitly: a closed mux may still hold a reconnect timer.
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
