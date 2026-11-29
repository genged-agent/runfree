// The macOS VM suite's table (coverage.ts) names every Linux VM live file,
// and only those: a Linux file added without a macOS answer fails here, in
// `pnpm test` on any host.

import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "vitest";

import { LINUX_VM_FILES_ON_MAC, MAC_AGENT_VM_FILE, MAC_CONVERT_FILE, MAC_DIALER_FILE } from "./coverage.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const VM_DIR = path.join(REPO_ROOT, "tests/runtime/vm");

describe("macOS VM suite coverage table", () => {
  test("names exactly the Linux VM live files, each with a reason", () => {
    const linux = fs
      .readdirSync(VM_DIR)
      .filter((n) => n.endsWith(".vm.test.ts"))
      .map((n) => `tests/runtime/vm/${n}`)
      .sort();
    expect(Object.keys(LINUX_VM_FILES_ON_MAC).sort()).toEqual(linux);
    for (const [file, reason] of Object.entries(LINUX_VM_FILES_ON_MAC)) expect(reason.length, file).toBeGreaterThan(20);
  });

  test("the Mac files it points to exist and are macOS suite files", () => {
    for (const file of [MAC_AGENT_VM_FILE, MAC_DIALER_FILE, MAC_CONVERT_FILE]) {
      expect(fs.existsSync(path.join(REPO_ROOT, file)), file).toBe(true);
      expect(file).toMatch(/^tests\/runtime\/vm\/mac\/.+\.vm-mac\.test\.ts$/);
    }
  });
});
