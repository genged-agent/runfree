// Which hosts the VM backend runs on (VM runtime spec VM-SEL-4). The Linux
// half is built for x86_64 only: the pinned guest kernel, `rfconfine` and the
// `virtiofsd` asset are x86_64 builds. macOS on Apple Silicon is phase M and
// not built yet, so it is refused here too. Every VM start calls this first,
// before any file, socket or process exists.

import { CliError } from "../errors.ts";

export type VmHost = Readonly<{ platform: NodeJS.Platform; arch: string }>;

export const CURRENT_VM_HOST: VmHost = Object.freeze({ platform: process.platform, arch: process.arch });

export function assertVmHostSupported(host: VmHost = CURRENT_VM_HOST): void {
  if (host.platform === "linux" && host.arch === "x64") return;
  throw new CliError(
    `the VM backend runs on Linux x86_64 only; this host is ${host.platform} ${host.arch}. Unset RUNFREE_BACKEND or set RUNFREE_BACKEND=docker to use the Docker backend.`,
  );
}
