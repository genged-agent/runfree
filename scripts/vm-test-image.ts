// The agent test image of the macOS VM suite (plan phase M, M1; `make
// test-runtime-vm-mac`). The Linux suite makes its image itself with
// `mkfs.ext4 -d` (tests/runtime/vm/fixture.ts `makeAgentImage`); macOS ships
// no mkfs.ext4, so this host (Linux) makes the same image once, without the
// x86-64 test tools (the Mac's guest is arm64), and the Mac copies it:
//
//   vm-test-image.ts <out.ext4>
//
// Test-only: never a VM part, never in a release archive.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeAgentImage } from "../tests/runtime/vm/fixture.ts";

function main(argv: readonly string[]): number {
  const [out] = argv;
  if (out === undefined || argv.length !== 1) {
    console.error("usage: vm-test-image.ts <out.ext4>");
    return 2;
  }
  if (process.platform !== "linux") {
    console.error(`vm-test-image.ts runs on Linux (it needs mkfs.ext4), not ${process.platform}`);
    return 2;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "rf-vm-test-image-"));
  try {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    makeAgentImage(path.resolve(out), work, "64M", []);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`agent test image: ${out}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
