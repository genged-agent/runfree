// What the macOS VM suite (`make test-runtime-vm-mac`; plan phase M, M1)
// runs in place of each Linux VM live file, and why the rest waits.
//
// On a Mac the runtime-vm project runs tests/runtime/vm/mac/*.vm-mac.test.ts
// instead of tests/runtime/vm/*.vm.test.ts (vitest.config.ts). Every Linux
// file is named here with the M1 piece it waits for, or the Mac file that
// covers its macOS half; skipped-on-mac.vm-mac.test.ts prints each one as a
// skipped test, and coverage.test.ts (in `pnpm test`) fails when a Linux file
// is added or removed without this table following.

/** The Mac file that covers the macOS half of the agent VM launch. */
export const MAC_AGENT_VM_FILE = "tests/runtime/vm/mac/agent-vm.vm-mac.test.ts";
/** The Mac file that covers the dialer under its macOS confinement (sandbox-exec, D41). */
export const MAC_DIALER_FILE = "tests/runtime/vm/mac/dialer-seatbelt.vm-mac.test.ts";
/** The Mac file that covers the image converter VM (rf-vz; the guest formats its disk). */
export const MAC_CONVERT_FILE = "tests/runtime/vm/mac/convert.vm-mac.test.ts";

const QEMU_FIXTURE =
  "boots its VMs through the Linux VmFixture (dist/vm-parts linux-x64, QEMU and virtiofsd under rfconfine, x86-64 guest test tools in the image); its port to the macOS fixture is owed (M1)";
const PROXY_VM =
  "needs the proxy VM on macOS with its dialer; both now start there (rf-vz, f669fee; the dialer under sandbox-exec, D41), but this file's port to the macOS fixture is owed (M1)";
const BACKEND_GATE = `goes through the VM backend (RUNFREE_BACKEND=vm), which a developer build with RUNFREE_VZ_SPIKE=1 now admits on macOS (assertVmBackendHost); the image converter boots through rf-vz there (${MAC_CONVERT_FILE}); it also ${PROXY_VM}`;

/** Linux VM live file → why it does not run on a Mac yet (or which Mac file covers its macOS half). */
export const LINUX_VM_FILES_ON_MAC: Readonly<Record<string, string>> = Object.freeze({
  "tests/runtime/vm/agent-egress.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/agent-vm.vm.test.ts": `its checks are QEMU's (argv, netns proof of QEMU and virtiofsd under rfconfine); the macOS launch, attach, exec and teardown run in ${MAC_AGENT_VM_FILE}`,
  "tests/runtime/vm/bridge-crash.vm.test.ts": `kills the guest bridge with the x86-64 guest_bridge_kill tool and checks the QMP port events (VM-MX-10); macOS has no QMP, and ${QEMU_FIXTURE}`,
  "tests/runtime/vm/claude-json.vm.test.ts": QEMU_FIXTURE,
  "tests/runtime/vm/cli-approvals.vm.test.ts": BACKEND_GATE,
  "tests/runtime/vm/cli-commands.vm.test.ts": BACKEND_GATE,
  "tests/runtime/vm/cli-host-service.vm.test.ts": BACKEND_GATE,
  "tests/runtime/vm/cli-upgrade.vm.test.ts": BACKEND_GATE,
  "tests/runtime/vm/confine.vm.test.ts": "Linux-only proofs: rfconfine (Landlock, seccomp, empty network namespace) around QEMU and virtiofsd; on macOS rf-vz runs unsandboxed (O9) and has no network or vsock option",
  "tests/runtime/vm/convert.vm.test.ts": `its conversions run through Docker and QEMU under rfconfine with the host's mkfs.ext4; on macOS the converter VM boots through rf-vz and formats its own disk (rf.format=1), checked in ${MAC_CONVERT_FILE}; the Docker-export half follows with the cli-* port (M1)`,
  "tests/runtime/vm/daemon.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/dialer.vm.test.ts": `its checks are rfconfine's (--net host, namespaces, Landlock); the dialer under sandbox-exec and its Seatbelt profile's refusals run in ${MAC_DIALER_FILE}`,
  "tests/runtime/vm/egress.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/exec.vm.test.ts": `${QEMU_FIXTURE}; exec over rf.ctl on macOS is checked in ${MAC_AGENT_VM_FILE}`,
  "tests/runtime/vm/host-services.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/ingress.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/initrd.vm.test.ts": `${QEMU_FIXTURE}; the lock, entropy device and no-network checks of a macOS boot are in ${MAC_AGENT_VM_FILE}`,
  "tests/runtime/vm/lifecycle.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/mux.vm.test.ts": `${QEMU_FIXTURE}; it also needs the x86-64 guest_mux_open tool`,
  "tests/runtime/vm/projectd.vm.test.ts": `starts projectd under rfconfine lock (Linux); the macOS lock holder (rf-vz lock, lsof) has unit tests and a real-rf-vz test in lock.test.ts only, and ${QEMU_FIXTURE}`,
  "tests/runtime/vm/proxy-image.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/proxy-vm.vm.test.ts": PROXY_VM,
  "tests/runtime/vm/root-disk.vm.test.ts": `checks QEMU's snapshot layer in rfconfine's --scratch; on macOS the session disk is an APFS clone, checked in ${MAC_AGENT_VM_FILE}`,
  "tests/runtime/vm/session-env.vm.test.ts": QEMU_FIXTURE,
  "tests/runtime/vm/session-run.vm.test.ts": `${QEMU_FIXTURE}; it also runs the netns proof and QMP, which macOS has not`,
  "tests/runtime/vm/sessions.vm.test.ts": QEMU_FIXTURE,
  "tests/runtime/vm/shares.vm.test.ts": QEMU_FIXTURE,
});
