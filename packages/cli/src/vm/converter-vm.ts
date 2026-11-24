// The image converter VM (VM runtime spec VM-IC-1, VM-IC-2, SEC-10, D6, D23;
// plan WP2.2).
//
// A throwaway VM booted from the converter initramfs through the same
// confined QEMU path as every VM (`startQemu`: parts hashed, rfconfine,
// fixed argv, no network device). It has no share and one disk: the empty
// ext4 the host made, attached read-write. The host talks to it only over
// exec on `rf.ctl` (the mux table allows nothing else for a converter,
// VM-MX-7):
//
//   host ──docker export bytes──▶ exec stdin ──▶ busybox tar -x -p -f - -C /out
//
// The host never reads the tar or the filesystem: it only moves bytes and
// reads exit statuses (VM-IC-2). Guest output is kept for error messages
// only, capped and reduced to printable ASCII.
//
//   boot ─▶ first [init] line is LOCKED ─▶ empty netns of QEMU ─▶ mux ready
//        ─▶ extract(stream) ─▶ finish (sync, umount) ─▶ stop

import fs from "node:fs";
import type { Readable } from "node:stream";

import { MUX_SERVICES } from "@runfree/runtime-contracts/vm-mux-frames";

import { CliError } from "../errors.ts";
import type { VmAccelerator } from "./accel.ts";
import { type VmParts, VM_PART_CONVERTER_INITRD, VM_PART_KERNEL, VM_PART_RFCONFINE } from "./assets.ts";
import { QEMU_BINARY, type VmFolders } from "./confine.ts";
import type { BootConsole } from "./console.ts";
import { captureExec, type CapturedExec, type ExecRequest, openExec } from "./exec-client.ts";
import { HostMux, type HostMuxDeps } from "./mux.ts";
import { proveEmptyNetns } from "./netns-proof.ts";
import { DEFAULT_QEMU_START_DEPS, muxSocketPath, type QemuChild, type QemuStartDeps, startQemu } from "./qemu.ts";

/** The converter's own busybox inside its initramfs (never a file from the image). */
export const CONVERTER_BUSYBOX = "/bin/busybox";
/** Where the guest mounts the output disk. */
export const CONVERTER_OUT = "/out";
export const CONVERTER_MEMORY_MIB = 512;
export const CONVERTER_CPUS = 1;
/** `c-<6 hex>` in the project's `vm/` folder: the converter's transport folder. */
const CONVERTER_ID = /^[0-9a-f]{6}$/;
const BOOT_DEADLINE_MS = 60_000;
const STEP_TIMEOUT_MS = 60_000;
const POLL_MS = 20;
/** Guest stderr kept for an error message. */
const GUEST_TEXT_MAX = 2048;

export function converterFolderName(id: string): string {
  if (!CONVERTER_ID.test(id)) throw new CliError(`refusing to start the image converter: bad converter id ${JSON.stringify(id)}`);
  return `c-${id}`;
}

export function isConverterFolderName(name: string): boolean {
  return /^c-[0-9a-f]{6}$/.test(name);
}

/** Root, `/`, no environment: the converter runs only its own busybox by absolute path. */
function rootRequest(argv: readonly string[]): ExecRequest {
  return { argv, uid: 0, gid: 0, cwd: "/", env: {} };
}

/** Hostile guest text for an error message: printable ASCII only, capped. */
export function guestText(bytes: Buffer | string): string {
  const text = (typeof bytes === "string" ? bytes : bytes.toString("latin1")).replace(/[^\x20-\x7e\n]/g, "?").trim();
  return text.length > GUEST_TEXT_MAX ? `${text.slice(0, GUEST_TEXT_MAX)}...` : text;
}

export type ConverterVmStart = Readonly<{
  folders: VmFolders;
  parts: VmParts;
  accel: VmAccelerator;
  /** The output disk, attached read-write; outside the `vm/` folder. */
  disk: string;
  /** Six hex digits; the transport folder is `<vmDir>/c-<id>`. */
  id: string;
  /** This boot's console file; never inside the transport folder. */
  consolePath: string;
  /** Fail-only kernel test arguments (`rftest=breaklock`). */
  kernelArgs?: readonly string[];
}>;

export type ConverterVmDeps = Readonly<{
  qemu: QemuStartDeps;
  /** Host pid of the confined QEMU (the rfconfine waiter's one child), once it exec'd QEMU. */
  helperPid(waiterPid: number): number | undefined;
  proveEmptyNetns(pid: number): void;
  mux?: HostMuxDeps;
}>;

/** The children of `pid` from `/proc` whose command is QEMU. */
function qemuHelperPid(waiterPid: number): number | undefined {
  let tasks: string[];
  try {
    tasks = fs.readdirSync(`/proc/${waiterPid}/task`);
  } catch {
    return undefined;
  }
  for (const tid of tasks) {
    let children: string[];
    try {
      children = fs.readFileSync(`/proc/${waiterPid}/task/${tid}/children`, "utf8").trim().split(/\s+/);
    } catch {
      continue;
    }
    for (const child of children) {
      if (child === "") continue;
      try {
        if (fs.readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0")[0] === QEMU_BINARY) return Number(child);
      } catch {
        // The child ended.
      }
    }
  }
  return undefined;
}

export const DEFAULT_CONVERTER_VM_DEPS: ConverterVmDeps = Object.freeze({
  qemu: DEFAULT_QEMU_START_DEPS,
  helperPid: qemuHelperPid,
  proveEmptyNetns: (pid: number) => proveEmptyNetns(pid),
});

export type ExtractResult = Readonly<{ status: number | undefined; stderr: string; reason?: string }>;

export class ConverterVm {
  readonly transportDir: string;
  readonly #child: QemuChild;
  readonly #console: BootConsole;
  readonly #consolePath: string;
  #mux: HostMux | undefined;
  #exited = false;
  #stopped: Promise<void> | undefined;
  readonly #exit: Promise<void>;

  private constructor(transportDir: string, child: QemuChild, bootConsole: BootConsole, consolePath: string) {
    this.transportDir = transportDir;
    this.#child = child;
    this.#console = bootConsole;
    this.#consolePath = consolePath;
    this.#exit = new Promise((resolve) => {
      child.once("close", () => {
        this.#exited = true;
        resolve();
      });
    });
  }

  /**
   * Boots one converter VM. The transport folder is created new (never
   * reused); on any failure the VM is stopped and the folder removed before
   * this rejects.
   */
  static async boot(o: ConverterVmStart, deps: ConverterVmDeps = DEFAULT_CONVERTER_VM_DEPS): Promise<ConverterVm> {
    const transportDir = `${o.folders.vmDir}/${converterFolderName(o.id)}`;
    fs.mkdirSync(transportDir, { mode: 0o700 });
    let vm: ConverterVm | undefined;
    try {
      const started = startQemu(
        {
          // The converter's helpers get the session-side rule: inside `vm/`
          // only their own folder (VM-CF-2); the output disk is outside `vm/`.
          side: { kind: "session", sessionDir: transportDir },
          folders: o.folders,
          assets: { parts: o.parts, kernel: VM_PART_KERNEL, initrd: VM_PART_CONVERTER_INITRD, rfconfine: VM_PART_RFCONFINE },
          consolePath: o.consolePath,
          socketDirs: [],
          accel: o.accel,
          memoryMiB: CONVERTER_MEMORY_MIB,
          cpus: CONVERTER_CPUS,
          disks: [{ id: "out", path: o.disk, mode: "rw" }],
          shares: [],
          kernelArgs: o.kernelArgs ?? [],
          transport: { dir: transportDir },
        },
        deps.qemu,
      );
      vm = new ConverterVm(transportDir, started.child, started.console, o.consolePath);
      await vm.#waitBoot(deps);
      return vm;
    } catch (error) {
      if (vm !== undefined) await vm.stop();
      else fs.rmSync(transportDir, { recursive: true, force: true });
      throw error;
    }
  }

  async #waitBoot(deps: ConverterVmDeps): Promise<void> {
    const end = Date.now() + BOOT_DEADLINE_MS;
    while (this.#console.proof === "pending") {
      if (this.#exited) break;
      if (Date.now() > end) throw new CliError(`the image converter VM did not boot within ${BOOT_DEADLINE_MS / 1000} s${this.#consoleTail()}`);
      await delay(POLL_MS);
    }
    if (this.#console.proof !== "locked") {
      throw new CliError(`the image converter VM did not lock its kernel: first [init] line ${JSON.stringify(guestText(this.#console.proofLine ?? ""))}${this.#consoleTail()}`);
    }
    // VM-CF-3: QEMU's network namespace holds nothing before any attach.
    let pid = deps.helperPid(this.#child.pid ?? -1);
    while (pid === undefined) {
      if (this.#exited || Date.now() > end) throw new CliError(`the image converter VM exited during boot${this.#consoleTail()}`);
      await delay(POLL_MS);
      pid = deps.helperPid(this.#child.pid ?? -1);
    }
    deps.proveEmptyNetns(pid);
    const mux = new HostMux({
      path: muxSocketPath(this.transportDir, "rf.ctl"),
      vm: "converter",
      port: "rf.ctl",
      // The converter table allows no guest open; HostMux refuses them first.
      onOpen: (stream) => stream.destroy(),
      // VM-MX-2: a protocol violation ends the VM.
      onViolation: () => this.#child.kill("SIGKILL"),
      ...(deps.mux === undefined ? {} : { deps: deps.mux }),
    });
    this.#mux = mux;
    mux.start();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        mux.whenReady(),
        this.#exit.then(() => {
          throw new CliError(`the image converter VM exited during boot${this.#consoleTail()}`);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CliError(`the image converter VM did not answer within ${BOOT_DEADLINE_MS / 1000} s${this.#consoleTail()}`)), Math.max(1, end - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #consoleTail(): string {
    try {
      const text = guestText(fs.readFileSync(this.#consolePath, "latin1").slice(-600));
      return text === "" ? "" : `; console: ${text}`;
    } catch {
      return "";
    }
  }

  #openExec() {
    if (this.#mux === undefined || this.#exited) throw new CliError("the image converter VM is not running");
    return this.#mux.open(MUX_SERVICES.exec);
  }

  /** One captured root command (1 MiB, time-limited). For tests and the finish step; the host never parses image content. */
  exec(argv: readonly string[], options: Readonly<{ stdin?: Buffer; timeoutMs?: number }> = {}): Promise<CapturedExec> {
    return captureExec(this.#openExec(), rootRequest(argv), {
      label: `the image converter (${argv.join(" ")})`,
      timeoutMs: options.timeoutMs ?? STEP_TIMEOUT_MS,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
  }

  /**
   * Streams `source` into the guest's `tar -x -p -f - -C /out` with
   * backpressure: the source is read only as fast as the guest takes it.
   * Resolves with tar's status (undefined when the stream was lost); never
   * throws for a guest failure. When tar ends early, the source is destroyed.
   */
  async extract(source: Readable): Promise<ExtractResult> {
    const transport = this.#openExec();
    let stderr = Buffer.alloc(0);
    const keep = {
      write(chunk: Buffer): boolean {
        if (stderr.length < GUEST_TEXT_MAX) stderr = Buffer.concat([stderr, chunk.subarray(0, GUEST_TEXT_MAX - stderr.length)]);
        return true;
      },
    };
    const channel = openExec(transport, rootRequest([CONVERTER_BUSYBOX, "tar", "-x", "-p", "-f", "-", "-C", CONVERTER_OUT]), {
      tty: false,
      stdout: keep,
      stderr: keep,
    });
    let done = false;
    void channel.exit.then(() => {
      done = true;
    });
    const drainOrExit = (): Promise<void> =>
      new Promise((resolve) => {
        const finish = (): void => {
          transport.off("drain", finish);
          transport.off("close", finish);
          resolve();
        };
        transport.once("drain", finish);
        transport.once("close", finish);
        void channel.exit.then(finish);
      });
    let sourceError: string | undefined;
    try {
      for await (const chunk of source) {
        if (done) break;
        if (!channel.writeStdin(chunk as Buffer)) await drainOrExit();
      }
    } catch (error) {
      sourceError = `the image export failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!done && sourceError === undefined) channel.endStdin();
    if (sourceError !== undefined || done) {
      source.destroy();
      if (sourceError !== undefined) channel.kill();
    }
    const outcome = await channel.exit;
    const text = guestText(stderr);
    if (sourceError !== undefined) return { status: undefined, stderr: text, reason: sourceError };
    return outcome.kind === "exited" ? { status: outcome.status, stderr: text } : { status: undefined, stderr: text, reason: outcome.reason };
  }

  /** Syncs and unmounts the output disk; throws unless both succeeded. */
  async finish(): Promise<void> {
    const r = await this.exec([CONVERTER_BUSYBOX, "sh", "-c", `${CONVERTER_BUSYBOX} sync && ${CONVERTER_BUSYBOX} umount ${CONVERTER_OUT}`]);
    if (r.status !== 0) throw new CliError(`the image converter could not sync and unmount its disk (exit ${r.status}): ${guestText(r.stderr)}`);
  }

  /** SIGKILL to QEMU (through its rfconfine waiter), wait for it, remove the transport folder. Idempotent. */
  stop(): Promise<void> {
    this.#stopped ??= (async () => {
      this.#mux?.close();
      if (!this.#exited) this.#child.kill("SIGKILL");
      await this.#exit;
      this.#console.close();
      fs.rmSync(this.transportDir, { recursive: true, force: true });
    })();
    return this.#stopped;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
