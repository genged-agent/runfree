import { describe, expect, test } from "vitest";

import { type AcceleratorDeps, chooseAccelerator, KVM_DEVICE, VM_ACCEL_ENV } from "./accel.ts";
import { assertVmHostSupported } from "./host-support.ts";

function deps(env: Record<string, string | undefined>, kvm: boolean) {
  const calls = { kvmProbes: 0 };
  const d: AcceleratorDeps = {
    env,
    canOpenKvm: () => {
      calls.kvmProbes += 1;
      return kvm;
    },
  };
  return { d, calls };
}

describe("chooseAccelerator (KVM only in the first release, D27)", () => {
  test("KVM when /dev/kvm opens", () => {
    expect(chooseAccelerator(deps({}, true).d)).toBe("kvm");
  });

  test("no KVM refuses with a clear message and never falls back to TCG or offers an opt-in", () => {
    const { d } = deps({}, false);
    expect(() => chooseAccelerator(d)).toThrow(KVM_DEVICE);
    expect(() => chooseAccelerator(d)).toThrow(/does not run VMs without KVM/);
    expect(() => chooseAccelerator(d)).not.toThrow(/=tcg/);
  });

  test.each(["tcg", "kvm", "TCG", "auto", "1"])("%j refuses before /dev/kvm is probed, with or without KVM", (value) => {
    for (const kvm of [true, false]) {
      const { d, calls } = deps({ [VM_ACCEL_ENV]: value }, kvm);
      expect(() => chooseAccelerator(d)).toThrow(new RegExp(`${VM_ACCEL_ENV} is set.*Unset ${VM_ACCEL_ENV}`));
      expect(calls.kvmProbes).toBe(0);
    }
  });

  test("reclaim: unsetting the variable (or an empty value) picks KVM again", () => {
    expect(chooseAccelerator(deps({ [VM_ACCEL_ENV]: "" }, true).d)).toBe("kvm");
    expect(chooseAccelerator(deps({ [VM_ACCEL_ENV]: undefined }, true).d)).toBe("kvm");
  });
});

describe("assertVmHostSupported", () => {
  test("Linux x86_64 passes", () => {
    expect(() => assertVmHostSupported({ platform: "linux", arch: "x64" })).not.toThrow();
  });

  test.each([
    ["linux", "arm64"],
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["win32", "x64"],
    ["freebsd", "x64"],
  ] as const)("%s %s refuses and names the Docker backend", (platform, arch) => {
    expect(() => assertVmHostSupported({ platform, arch })).toThrow(/Linux x86_64 only.*RUNFREE_BACKEND=docker/);
  });
});
