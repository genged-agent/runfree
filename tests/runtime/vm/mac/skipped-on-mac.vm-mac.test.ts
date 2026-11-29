// Each Linux VM live file that does not run on a Mac yet, as one skipped
// test naming the M1 piece it waits for (coverage.ts), so a macOS run shows
// what it did not cover instead of reporting only what passed.

import { describe, test } from "vitest";

import { LINUX_VM_FILES_ON_MAC } from "./coverage.ts";

describe("Linux VM live files not run on macOS (plan phase M, M1)", () => {
  for (const [file, reason] of Object.entries(LINUX_VM_FILES_ON_MAC)) test.skip(`${file}: ${reason}`, () => {});
});
