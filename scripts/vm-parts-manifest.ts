// Writes the VM parts manifest compiled into runfree (VM-AST-3, D22; plan
// WP1.3). Called by release packaging and `make vm-parts`, never by runfree.
//
//   check <parts-folder> <version> [<target>]    folder == its SHA256SUMS, both ways
//   module <parts-folder> <version> [<target>]   check, then write parts-manifest.generated.ts
//   module-empty                                 write the `null` manifest (a build without parts)
//
// <target> is the release target of the parts (default linux-x64): the
// module belongs to the binary of that target only (plan phase M seam).

import fs from "node:fs";

import { isVmPartsTarget, VM_PARTS_TARGET, VM_PARTS_TARGETS } from "../packages/cli/src/vm/assets.ts";
import { checkVmPartsFolder, MANIFEST_MODULE_PATH, renderManifestModule } from "./vm-parts.ts";

function main(argv: readonly string[]): number {
  const [command, folder, version, target = VM_PARTS_TARGET] = argv;
  if (command === "module-empty" && argv.length === 1) {
    fs.writeFileSync(MANIFEST_MODULE_PATH, renderManifestModule(null));
    return 0;
  }
  if ((command === "check" || command === "module") && (argv.length === 3 || argv.length === 4) && folder !== undefined && version !== undefined && isVmPartsTarget(target)) {
    const manifest = checkVmPartsFolder(folder, version, target);
    if (command === "module") fs.writeFileSync(MANIFEST_MODULE_PATH, renderManifestModule(manifest));
    console.log(`VM parts ${command === "module" ? "manifest written" : "checked"}: ${Object.keys(manifest.parts).length} files for ${version}`);
    return 0;
  }
  console.error(`usage: vm-parts-manifest.ts <check|module> <parts-folder> <version> [${VM_PARTS_TARGETS.join("|")}] | module-empty`);
  return 2;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
