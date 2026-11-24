import { describe, expect, test } from "vitest";

import { type VmPrerequisiteDeps, vmHostPrerequisites, vmPrerequisiteLines, VM_SYSTEM_PATH } from "./host-support.ts";

const O = { qemuBinary: "/usr/bin/qemu-system-x86_64", accelEnv: "RUNFREE_VM_ACCEL", kvmDevice: "/dev/kvm" };

function deps(over: Partial<VmPrerequisiteDeps> = {}): VmPrerequisiteDeps & { looked: string[] } {
  const looked: string[] = [];
  return {
    looked,
    host: { platform: "linux", arch: "x64" },
    env: { PATH: "/home/u/bin:/usr/bin" },
    isExecutable: () => true,
    findOnPath: (name, searchPath) => {
      looked.push(`${name}@${searchPath}`);
      return `/usr/bin/${name}`;
    },
    canOpenKvm: () => true,
    locateParts: () => "/opt/runfree/libexec/runfree/0.1.0",
    ...over,
  };
}

describe("VM host prerequisites for runfree doctor (VM-AST-1)", () => {
  test("a ready host passes every check, mkfs.ext4 from the daemon's fixed PATH and docker from the user's", () => {
    const d = deps();
    const checks = vmHostPrerequisites(d, O);
    expect(checks.map((c) => [c.name, c.ok])).toEqual([["host", true], ["kvm", true], ["qemu", true], ["mkfs.ext4", true], ["docker", true], ["parts", true]]);
    expect(d.looked).toEqual([`mkfs.ext4@${VM_SYSTEM_PATH}`, "docker@/home/u/bin:/usr/bin"]);
  });

  test.each([
    ["host", { host: { platform: "darwin" as NodeJS.Platform, arch: "arm64" } }, /Linux x86_64 only/],
    ["kvm", { canOpenKvm: () => false }, /kvm group/],
    ["kvm", { env: { PATH: "/usr/bin", RUNFREE_VM_ACCEL: "tcg" } }, /unset RUNFREE_VM_ACCEL/],
    ["qemu", { isExecutable: () => false }, /qemu-system-x86 package/],
    ["mkfs.ext4", { findOnPath: (name: string) => (name === "mkfs.ext4" ? undefined : "/usr/bin/docker") }, /install e2fsprogs/],
    ["docker", { findOnPath: (name: string) => (name === "docker" ? undefined : "/usr/sbin/mkfs.ext4") }, /builds the project image only; install Docker Engine/],
    ["parts", { locateParts: () => { throw new Error("refusing to start a VM: no parts. Reinstall runfree"); } }, /Reinstall runfree/],
  ])("a missing %s fails with its hint", (name, over, hint) => {
    const check = vmHostPrerequisites(deps(over as Partial<VmPrerequisiteDeps>), O).find((c) => c.name === name && !c.ok);
    expect(check?.detail).toMatch(hint);
  });

  test("renders one line per check, failures marked", () => {
    const lines = vmPrerequisiteLines(vmHostPrerequisites(deps({ canOpenKvm: () => false }), O));
    expect(lines[0]).toBe("VM host checks (RUNFREE_BACKEND=vm):");
    expect(lines).toContain("  ok   host: Linux x86_64");
    expect(lines.find((l) => l.includes("kvm:"))).toMatch(/^ {2}FAIL kvm: /);
    expect(lines.join("\n")).not.toMatch(/\bdocker (run|exec|ps|rm|stop)\b/);
  });
});
