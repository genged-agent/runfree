// VM parts build inputs and outputs (VM runtime spec VM-AST-2, VM-AST-3, D22;
// plan WP1.3, review S6, S13). Build side only: the product never builds
// parts.
//
//   parseVmPartInputs      the `vm` section of runtime-inputs.lock.json
//   recordVmPartsFolder    walks a built parts folder: regular files and
//                          folders only, every file hashed
//   renderSha256Sums /     the `SHA256SUMS` listing inside the folder, which
//   parseSha256Sums        the installer and release staging check
//   checkVmPartsFolder     folder == listing, both ways, hash by hash
//   renderManifestModule   `parts-manifest.generated.ts`, compiled into runfree

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  isVmPartName,
  parseVmPartsManifest,
  VM_PARTS_SUMS,
  VM_PARTS_TARGET,
  type VmPartsManifest,
} from "../packages/cli/src/vm/assets.ts";

export const VM_DEB_ROLES = [
  "kernelImage",
  "kernelModules",
  "busybox",
  "virtiofsd",
  "libc6",
  "libgccS1",
  "libseccomp2",
  "libcapNg0",
  "cpio",
  "zstd",
  "utilLinux",
  "squashfsTools",
  "liblzo2",
] as const;
export type VmDebRole = (typeof VM_DEB_ROLES)[number];

/** Fixed package per role; the kernel roles follow the kernel ABI. */
const FIXED_PACKAGE: Partial<Record<VmDebRole, string>> = {
  busybox: "busybox-static",
  virtiofsd: "virtiofsd",
  libc6: "libc6",
  libgccS1: "libgcc-s1",
  libseccomp2: "libseccomp2",
  libcapNg0: "libcap-ng0",
  cpio: "cpio",
  zstd: "zstd",
  utilLinux: "util-linux",
  squashfsTools: "squashfs-tools",
  liblzo2: "liblzo2-2",
};

/**
 * The packages whose bytes ship in a part (D35: each needs its Ubuntu
 * source package and a NOTICE entry from the cutover release on). The
 * others (`cpio`, `zstd`, `squashfs-tools`, `liblzo2-2`, the kernel
 * modules deb) are build tools or sources of one extracted module only.
 * Each has a `licenses/<package>.copyright` in the parts folder, except
 * libgcc-s1 (see the Dockerfile header).
 */
export const VM_SHIPPED_PACKAGE_ROLES = ["kernelImage", "busybox", "virtiofsd", "libc6", "libgccS1", "libseccomp2", "libcapNg0", "utilLinux"] as const satisfies readonly VmDebRole[];
const KERNEL_IMAGE = /^linux-image-(\d+\.\d+\.\d+-\d+)-generic$/;
const KERNEL_MODULES = /^linux-modules-(\d+\.\d+\.\d+-\d+)-generic$/;

export const VM_UBUNTU_ARCHIVE = "https://archive.ubuntu.com/ubuntu";
export const VM_UBUNTU_SUITES = ["noble", "noble-updates", "noble-security"] as const;
export const VM_UBUNTU_COMPONENTS = ["main", "universe"] as const;
/** S12: only flags that exist in virtiofsd 1.10 are passed; a newer upstream needs a review. */
export const VIRTIOFSD_UPSTREAM = "1.10.0";

export type VmDeb = Readonly<{ package: string; version: string; filename: string; sha256: string; url: string }>;
export type VmPartInputs = Readonly<{
  /** The BuildKit that runs the build (review F7): the official image by digest, not the host Docker's. */
  buildkitImage: string;
  /**
   * `images.bun.ref`, the Bun image of the Docker proxy image's build stage.
   * The proxy VM image compiles the proxy with the same stage and this same
   * image, so both carry one binary (D2, D25).
   */
  bunImage: string;
  rustImage: string;
  ubuntuImage: string;
  /** `6.8.0-151-generic`: the kernel release in file names inside the kernel debs. */
  kernelRelease: string;
  debs: Readonly<Record<VmDebRole, VmDeb>>;
}>;

const SHA256 = /^[0-9a-f]{64}$/;
const DEB_VERSION = /^(?:[0-9]+:)?[0-9][0-9A-Za-z.+~-]*$/;
const RUST_IMAGE = /^rust:\d+\.\d+\.\d+-alpine\d+\.\d+@sha256:[0-9a-f]{64}$/;
const UBUNTU_IMAGE = /^ubuntu:24\.04@sha256:[0-9a-f]{64}$/;
const BUILDKIT_IMAGE = /^moby\/buildkit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/;
const BUN_IMAGE = /^oven\/bun:\d+\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/;

function fail(message: string): never {
  throw new Error(`runtime input lock vm: ${message}`);
}

function record(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`missing ${label}`);
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) if (!fields.includes(key)) fail(`unexpected ${label}.${key}`);
  for (const key of fields) if (object[key] === undefined) fail(`missing ${label}.${key}`);
  return object;
}

function exactList(value: unknown, label: string, expected: readonly string[]): void {
  if (!Array.isArray(value) || value.length !== expected.length || value.some((v, i) => v !== expected[i])) {
    fail(`${label} must be ${expected.join(" ")}`);
  }
}

function string(value: unknown, label: string, pattern: RegExp, what: string): string {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${label} must be ${what}`);
  return value;
}

/** Version without its epoch, as it appears in a pool file name. */
export function debFileVersion(version: string): string {
  return version.replace(/^[0-9]+:/, "");
}

export function debPoolFilename(pkg: string, version: string): RegExp {
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^pool/(?:main|universe)/[a-z0-9]+/[a-z0-9][a-z0-9.+-]*/${literal(pkg)}_${literal(debFileVersion(version))}_amd64\\.deb$`);
}

export function parseVmPartInputs(lock: unknown): VmPartInputs {
  if (typeof lock !== "object" || lock === null) fail("lock is not an object");
  const vm = record((lock as Record<string, unknown>).vm, "vm", ["images", "ubuntuArchive", "debs"]);
  const images = record(vm.images, "vm.images", ["buildkit", "rust", "ubuntu"]);
  const buildkitImage = string(record(images.buildkit, "vm.images.buildkit", ["ref"]).ref, "vm.images.buildkit.ref", BUILDKIT_IMAGE, "an official moby/buildkit:v<x.y.z>@sha256:<digest> ref");
  const rustImage = string(record(images.rust, "vm.images.rust", ["ref"]).ref, "vm.images.rust.ref", RUST_IMAGE, "an official rust:<x.y.z>-alpine<a.b>@sha256:<digest> ref");
  const ubuntuImage = string(record(images.ubuntu, "vm.images.ubuntu", ["ref"]).ref, "vm.images.ubuntu.ref", UBUNTU_IMAGE, "an official ubuntu:24.04@sha256:<digest> ref");
  const bun = (lock as Record<string, unknown>).images;
  const bunRef = typeof bun === "object" && bun !== null ? ((bun as Record<string, unknown>).bun as Record<string, unknown> | undefined)?.ref : undefined;
  if (typeof bunRef !== "string" || !BUN_IMAGE.test(bunRef)) throw new Error("runtime input lock: images.bun.ref must be an official oven/bun:<x.y.z>-slim@sha256:<digest> ref");
  const archive = record(vm.ubuntuArchive, "vm.ubuntuArchive", ["url", "suites", "components"]);
  if (archive.url !== VM_UBUNTU_ARCHIVE) fail(`vm.ubuntuArchive.url must be ${VM_UBUNTU_ARCHIVE}`);
  exactList(archive.suites, "vm.ubuntuArchive.suites", VM_UBUNTU_SUITES);
  exactList(archive.components, "vm.ubuntuArchive.components", VM_UBUNTU_COMPONENTS);
  const debsRaw = record(vm.debs, "vm.debs", VM_DEB_ROLES);
  const debs = {} as Record<VmDebRole, VmDeb>;
  for (const role of VM_DEB_ROLES) {
    const label = `vm.debs.${role}`;
    const d = record(debsRaw[role], label, ["package", "version", "filename", "sha256"]);
    const pkg = string(d.package, `${label}.package`, /^[a-z0-9][a-z0-9.+-]*$/, "a package name");
    const version = string(d.version, `${label}.version`, DEB_VERSION, "an exact package version");
    const fixed = FIXED_PACKAGE[role];
    if (fixed !== undefined && pkg !== fixed) fail(`${label}.package must be ${fixed}`);
    if (role === "kernelImage" && !KERNEL_IMAGE.test(pkg)) fail(`${label}.package must be linux-image-<abi>-generic`);
    if (role === "kernelModules" && !KERNEL_MODULES.test(pkg)) fail(`${label}.package must be linux-modules-<abi>-generic`);
    const filename = string(d.filename, `${label}.filename`, debPoolFilename(pkg, version), `the archive pool file of ${pkg} ${version}`);
    const sha256 = string(d.sha256, `${label}.sha256`, SHA256, "a 64-character lowercase sha256");
    debs[role] = { package: pkg, version, filename, sha256, url: `${VM_UBUNTU_ARCHIVE}/${filename}` };
  }
  const abi = KERNEL_IMAGE.exec(debs.kernelImage.package)?.[1] as string;
  if (KERNEL_MODULES.exec(debs.kernelModules.package)?.[1] !== abi) fail("vm.debs.kernelModules must be the same kernel ABI as vm.debs.kernelImage");
  if (debs.kernelModules.version !== debs.kernelImage.version) fail("vm.debs.kernelModules.version must equal vm.debs.kernelImage.version");
  if (!debs.kernelImage.version.startsWith(`${abi}.`)) fail(`vm.debs.kernelImage.version must be ${abi}.<upload>`);
  if (!debs.virtiofsd.version.startsWith(`${VIRTIOFSD_UPSTREAM}-`)) fail(`vm.debs.virtiofsd.version must be an Ubuntu revision of ${VIRTIOFSD_UPSTREAM} (review S12)`);
  return { buildkitImage, bunImage: bunRef, rustImage, ubuntuImage, kernelRelease: `${abi}-generic`, debs };
}

export function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Every file under a built parts folder, by relative name. Refuses links,
 * special files and names outside the part-name rule; `SHA256SUMS` is the
 * listing, not a part.
 */
export function recordVmPartsFolder(dir: string, version: string): VmPartsManifest {
  const parts: Record<string, string> = {};
  const visit = (rel: string): void => {
    const abs = rel === "" ? dir : path.join(dir, rel);
    const st = fs.lstatSync(abs);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`VM parts folder entry ${abs} is not a plain folder`);
    for (const name of fs.readdirSync(abs).sort()) {
      const childRel = rel === "" ? name : `${rel}/${name}`;
      if (childRel === VM_PARTS_SUMS) continue;
      const child = fs.lstatSync(path.join(dir, childRel));
      if (child.isDirectory()) visit(childRel);
      else if (child.isFile()) {
        if (!isVmPartName(childRel)) throw new Error(`VM parts folder holds a badly named file: ${childRel}`);
        parts[childRel] = sha256File(path.join(dir, childRel));
      } else throw new Error(`VM parts folder holds a link or special file: ${childRel}`);
    }
  };
  visit("");
  return parseVmPartsManifest({ version, target: VM_PARTS_TARGET, parts }, `VM parts folder ${dir}`);
}

/** `sha256sum` format, sorted by name. */
export function renderSha256Sums(manifest: VmPartsManifest): string {
  return Object.entries(manifest.parts).map(([name, sha]) => `${sha}  ${name}\n`).join("");
}

export function parseSha256Sums(text: string, version: string, label: string): VmPartsManifest {
  const parts: Record<string, string> = {};
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new Error(`${label}: must end with a newline`);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (match === null) throw new Error(`${label}: malformed line ${JSON.stringify(line)}`);
    const [, sha, name] = match as unknown as [string, string, string];
    if (parts[name] !== undefined) throw new Error(`${label}: ${name} is listed twice`);
    parts[name] = sha;
  }
  return parseVmPartsManifest({ version, target: VM_PARTS_TARGET, parts }, label);
}

/**
 * Refuses unless the folder holds exactly what its `SHA256SUMS` lists, with
 * the same hashes. Returns the manifest. Release staging and
 * `make vm-parts` call it before the manifest is compiled in.
 */
export function checkVmPartsFolder(dir: string, version: string): VmPartsManifest {
  const sumsPath = path.join(dir, VM_PARTS_SUMS);
  const sumsStat = fs.lstatSync(sumsPath, { throwIfNoEntry: false });
  if (sumsStat === undefined || !sumsStat.isFile()) throw new Error(`VM parts folder ${dir} has no ${VM_PARTS_SUMS} file`);
  const listed = parseSha256Sums(fs.readFileSync(sumsPath, "utf8"), version, sumsPath);
  const actual = recordVmPartsFolder(dir, version);
  const drift: string[] = [];
  for (const [name, sha] of Object.entries(listed.parts)) {
    if (actual.parts[name] === undefined) drift.push(`missing ${name}`);
    else if (actual.parts[name] !== sha) drift.push(`changed ${name}`);
  }
  for (const name of Object.keys(actual.parts)) if (listed.parts[name] === undefined) drift.push(`not listed ${name}`);
  if (drift.length > 0) throw new Error(`VM parts folder ${dir} does not match its ${VM_PARTS_SUMS}: ${drift.join(", ")}`);
  return listed;
}

export function renderManifestModule(manifest: VmPartsManifest | null): string {
  const value = manifest === null ? "null" : JSON.stringify(manifest, null, 2);
  return [
    "// Generated by scripts/vm-parts-manifest.ts. Do not edit.",
    "//",
    "// The VM parts manifest compiled into this build (VM runtime spec VM-AST-3,",
    "// D22). `null`: this build carries no VM parts. The release job and",
    "// `make vm-parts` regenerate this file from the parts they built; the",
    "// committed copy stays `null`.",
    "",
    'import type { VmPartsManifest } from "./assets.ts";',
    "",
    `export const VM_PARTS_MANIFEST: VmPartsManifest | null = ${value};`,
    "",
  ].join("\n");
}

export const MANIFEST_MODULE_PATH = path.resolve(new URL("..", import.meta.url).pathname, "packages/cli/src/vm/parts-manifest.generated.ts");

// ---------------------------------------------------------------------------
// Proxy VM image (spec VM-PX-1, VM-PX-11, D2, D32; plan WP2.8).

/** Kernel options the proxy VM boot needs built in (D32): the squashfs root and its zstd decompressor. */
export const PROXY_IMAGE_KERNEL_OPTIONS = ["CONFIG_SQUASHFS", "CONFIG_SQUASHFS_ZSTD"] as const;

/**
 * Refuses unless every option in `PROXY_IMAGE_KERNEL_OPTIONS` is `=y` in the
 * kernel config. A module (`=m`) is refused too: the guest disables module
 * loading before it mounts the image (VM-AG-4), so the boot would fail.
 */
export function checkKernelConfig(config: string, label: string): void {
  const set = new Set(config.split("\n").map((line) => line.trim()));
  const missing = PROXY_IMAGE_KERNEL_OPTIONS.filter((option) => !set.has(`${option}=y`));
  if (missing.length > 0) {
    throw new Error(`${label}: the pinned kernel lacks ${missing.map((o) => `${o}=y`).join(", ")}; the proxy VM image (squashfs-zstd, D32) cannot boot on it. Nothing was built; pin a kernel that has them built in`);
  }
}

/** The kernel config file inside the `linux-modules-<abi>-generic` deb. */
export function kernelConfigMember(kernelRelease: string): string {
  return `./boot/config-${kernelRelease}`;
}

/**
 * One regular file from a `.deb`'s `data.tar`, or undefined when it is not
 * there. Ubuntu 24.04 kernel debs carry an uncompressed `data.tar`; a
 * compressed one is refused rather than guessed.
 */
export function readDebDataMember(deb: Buffer, member: string, label: string): Buffer | undefined {
  if (deb.subarray(0, 8).toString("latin1") !== "!<arch>\n") throw new Error(`${label}: not a deb (no ar header)`);
  let offset = 8;
  while (offset + 60 <= deb.length) {
    const name = deb.subarray(offset, offset + 16).toString("latin1").trim().replace(/\/$/, "");
    const size = Number.parseInt(deb.subarray(offset + 48, offset + 58).toString("latin1").trim(), 10);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 60 + size > deb.length) throw new Error(`${label}: malformed ar member ${JSON.stringify(name)}`);
    const body = deb.subarray(offset + 60, offset + 60 + size);
    if (name.startsWith("data.tar")) {
      if (name !== "data.tar") throw new Error(`${label}: ${name} is compressed; only an uncompressed data.tar is read`);
      return readTarMember(body, member, label);
    }
    offset += 60 + size + (size % 2);
  }
  throw new Error(`${label}: no data.tar member`);
}

function readTarMember(tar: Buffer, member: string, label: string): Buffer | undefined {
  const want = member.replace(/^\.\//, "");
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return undefined;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString("latin1").replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`${label}: malformed tar header at ${offset}`);
    const type = field(156, 1);
    const prefix = field(345, 155);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    const name = (longName ?? (prefix === "" ? field(0, 100) : `${prefix}/${field(0, 100)}`)).replace(/^\.\//, "");
    longName = undefined;
    if (type === "L") longName = body.toString("latin1").replace(/\0.*$/s, "");
    else if (type === "x") longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
    else if (name === want) {
      if (type !== "0" && type !== "") throw new Error(`${label}: ${member} is not a regular file`);
      return Buffer.from(body);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

type DockerStage = { name: string; from: string; runs: string[] };

/** Stages of a Dockerfile with continuation lines joined; comments dropped. */
export function dockerfileStages(dockerfile: string): DockerStage[] {
  const stages: DockerStage[] = [];
  const instructions = dockerfile
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  for (const i of instructions) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(i);
    if (from) stages.push({ from: from[1] as string, name: from[2] ?? "", runs: [] });
    else if (/^RUN\s/i.test(i)) {
      const stage = stages.at(-1);
      if (stage === undefined) throw new Error("RUN before any FROM");
      stage.runs.push(i);
    }
  }
  return stages;
}

/**
 * Review S6: only the named fetch stages may reach the network; every other
 * RUN must carry `--network=none`, so no compile, link or image step can
 * fetch anything. A `# syntax=` line is refused too: it would pull an
 * unpinned Dockerfile frontend image. Throws before any build starts.
 */
export function assertOfflineDockerfile(dockerfile: string, label: string, fetchStages: readonly string[]): void {
  if (/^#\s*syntax\s*=/im.test(dockerfile)) throw new Error(`${label}: a "# syntax=" line would pull an unpinned frontend image; refusing`);
  const stages = dockerfileStages(dockerfile);
  for (const name of fetchStages) if (!stages.some((s) => s.name === name)) throw new Error(`${label}: no fetch stage ${name}`);
  for (const stage of stages) {
    if (fetchStages.includes(stage.name)) continue;
    for (const run of stage.runs) {
      if (!/^RUN --network=none\s/.test(run)) throw new Error(`${label}: stage ${stage.name || "<unnamed>"} runs with network: ${run.slice(0, 120)}; every RUN outside ${fetchStages.join(", ")} needs --network=none`);
    }
  }
}

/** The Docker proxy image's build stage (packages/proxy/Dockerfile), named there `proxy-build`. */
export const PROXY_BUILD_STAGE = "proxy-build";
/** Its only network step: `bun install` of the locked dependencies (the compile has --network=none). */
export const PROXY_FETCH_STAGE = "proxy-deps";

/**
 * The Dockerfile that builds the proxy binary for the proxy VM image, made
 * from the Docker proxy image's own Dockerfile (D2: one proxy). It takes the
 * `proxy-build` stage verbatim, instruction for instruction, and adds a
 * `scratch` stage that exports only `/out/runfree-proxy`. The `# syntax=`
 * line is dropped: the pinned BuildKit's built-in frontend runs the stage.
 * The fetch step (`bun install`) is split into its own stage so the offline
 * rule can check every later RUN.
 */
export function proxyBinaryDockerfile(proxyDockerfile: string): string {
  const lines = proxyDockerfile.split("\n");
  const start = lines.findIndex((l) => /^FROM \$\{RUNFREE_BUN_IMAGE\} AS proxy-build$/.test(l));
  if (start < 0) throw new Error("packages/proxy/Dockerfile: no `FROM ${RUNFREE_BUN_IMAGE} AS proxy-build` stage");
  const end = lines.findIndex((l, i) => i > start && /^FROM\s/.test(l));
  if (end < 0) throw new Error("packages/proxy/Dockerfile: the proxy-build stage is not followed by the runtime stage");
  const stage = lines.slice(start + 1, end);
  const install = stage.findIndex((l) => /^RUN bun install /.test(l));
  if (install < 0) throw new Error("packages/proxy/Dockerfile: the proxy-build stage has no `RUN bun install` step");
  return [
    "# Generated by scripts/build-vm-parts.ts from packages/proxy/Dockerfile's",
    "# proxy-build stage (spec D2, D25: one proxy binary). Do not edit.",
    "ARG RUNFREE_BUN_IMAGE",
    `FROM \${RUNFREE_BUN_IMAGE} AS ${PROXY_FETCH_STAGE}`,
    ...stage.slice(0, install + 1),
    `FROM ${PROXY_FETCH_STAGE} AS ${PROXY_BUILD_STAGE}`,
    ...stage.slice(install + 1),
    "FROM scratch AS proxy-binary",
    "COPY --from=proxy-build /out/runfree-proxy /runfree-proxy",
    "",
  ].join("\n");
}
