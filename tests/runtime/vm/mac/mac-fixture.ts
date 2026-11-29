// Host fixture of the macOS VM suite (`make test-runtime-vm-mac`; plan
// phase M, M1). The Linux fixture (../fixture.ts) builds its parts with
// Docker, makes its image with mkfs.ext4 and boots QEMU under rfconfine;
// none of that exists on a Mac. This one takes what the Linux host made:
//
//   RUNFREE_VM_PARTS_DIR   a complete darwin-arm64 parts folder,
//                          <prefix>/libexec/runfree/<version> (`make
//                          vm-parts-darwin-arm64` on Linux, then
//                          scripts/vm-parts-darwin-host.ts add-helpers here)
//   RUNFREE_VM_TEST_IMAGE  the agent test image (`make
//                          vm-test-image-darwin-arm64` on Linux)
//   RUNFREE_VZ_SPIKE=1     the developer gate of the macOS VM launcher
//
// Everything it makes is under one short root in /private/tmp
// (`rfvm-mac-<vitest pid>-XXXXXX`; sun_path is 103 bytes on macOS): an
// install prefix holding an APFS clone (`cp -c`) of the parts folder, checked
// against its SHA256SUMS; a clone of the image; the projectd state folder.
// dispose() kills what is left and removes the root; leftoverMacFixtureState()
// is the leak check after each file (no folder, no process naming the root).

import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { VmPartsManifest } from "../../../../packages/cli/src/vm/assets.ts";
import { ensureVmFolder, projectdPathsForVmDir, type ProjectdPaths } from "../../../../packages/cli/src/vm/projectd/state.ts";
import { checkVmPartsFolder } from "../../../../scripts/vm-parts.ts";
import { shortTmpRoot } from "../../../support/short-tmp.ts";

export const MAC_FIXTURE_PREFIX = `rfvm-mac-${process.ppid}-`;

function need(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`${name} is not set: run the macOS VM suite through \`make test-runtime-vm-mac\` (see the Makefile)`);
  return v;
}

/** `/bin/cp -c -R`: an APFS clone of a file or tree (no data copied on APFS). */
function cloneTree(from: string, to: string): void {
  const r = childProcess.spawnSync("/bin/cp", ["-c", "-R", from, to], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`cp -c -R ${from} ${to} failed: ${r.stderr}`);
}

export class MacVmFixture {
  readonly root: string;
  readonly execPath: string;
  readonly manifest: VmPartsManifest;
  readonly paths: ProjectdPaths;
  readonly imagePath: string;

  private constructor(root: string) {
    this.root = root;
    if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error(`the macOS VM suite runs on Apple Silicon Macs, not ${process.platform} ${process.arch}`);
    if (process.env.RUNFREE_VZ_SPIKE !== "1") throw new Error("RUNFREE_VZ_SPIKE=1 is not set: run the macOS VM suite through `make test-runtime-vm-mac`");
    const source = path.resolve(need("RUNFREE_VM_PARTS_DIR"));
    const image = path.resolve(need("RUNFREE_VM_TEST_IMAGE"));
    const version = path.basename(source);
    // The prefix layout locateVmParts reads: <prefix>/bin/runfree, <prefix>/libexec/runfree/<version>/.
    const prefix = path.join(root, "prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true, mode: 0o755 });
    fs.mkdirSync(path.join(prefix, "libexec/runfree"), { recursive: true, mode: 0o755 });
    this.execPath = path.join(prefix, "bin/runfree");
    fs.writeFileSync(this.execPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const parts = path.join(prefix, "libexec/runfree", version);
    cloneTree(source, parts);
    childProcess.execFileSync("chmod", ["-R", "go-w", prefix]);
    // The whole folder against its SHA256SUMS, as a complete darwin-arm64 folder (rf-vz and rflock in).
    this.manifest = checkVmPartsFolder(parts, version, "darwin-arm64");
    const stateDir = path.join(root, "state");
    this.paths = projectdPathsForVmDir(stateDir, path.join(stateDir, "vm"));
    ensureVmFolder(this.paths);
    // The image beside the state folder: one APFS volume, as the session disk clone needs.
    this.imagePath = path.join(root, "image", "agent.ext4");
    fs.mkdirSync(path.dirname(this.imagePath), { mode: 0o755 });
    cloneTree(image, this.imagePath);
    fs.chmodSync(this.imagePath, 0o644);
  }

  static create(): MacVmFixture {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(shortTmpRoot(), MAC_FIXTURE_PREFIX)));
    try {
      return new MacVmFixture(root);
    } catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }

  /** Fresh share folders under the root (never inside `vm/`). */
  makeShare(name: string): string {
    const dir = path.join(this.root, "shares", name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    return dir;
  }

  /** Kills every process that still names the root, then removes it. */
  dispose(): void {
    for (const pid of processesNaming(this.root)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** Live processes whose command line names a path under `prefix` (`ps`, as macOS has no /proc). */
export function processesNaming(prefix: string): number[] {
  const r = childProcess.spawnSync("/bin/ps", ["-axww", "-o", "pid=", "-o", "args="], { encoding: "utf8", env: { LC_ALL: "C" } });
  if (r.status !== 0) throw new Error(`ps failed: ${r.stderr}`);
  const found: number[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m === null) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && (m[2] as string).includes(prefix)) found.push(pid);
  }
  return found;
}

/** The leak check: no fixture root and no process naming one is left. */
export function leftoverMacFixtureState(): string[] {
  const base = shortTmpRoot();
  const left: string[] = [];
  for (const entry of fs.readdirSync(base)) if (entry.startsWith(MAC_FIXTURE_PREFIX)) left.push(path.join(base, entry));
  for (const pid of processesNaming(path.join(base, MAC_FIXTURE_PREFIX))) left.push(`pid ${pid}`);
  return left;
}
