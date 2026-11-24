// Refreshes the VM part inputs in runtime-inputs.lock.json (plan §6.3,
// review S13). Called by scripts/update-runtime-input-lock.ts.
//
// Ubuntu debs: reads the amd64 Packages indexes of noble, noble-updates and
// noble-security (main, universe) from the archive and takes the highest
// version of each package by Debian version order. TLS is not the trust
// anchor; the archive signature is (review F1). For each suite:
//
//   InRelease  --gpgv, pinned Ubuntu archive key (file SHA-256 + fingerprint)-->
//   SHA256 list --size + SHA-256-->  Packages.gz  --SHA256 field-->  lock entry
//
// Freshness (review R4): Ubuntu's InRelease has no Valid-Until, so a replayed
// old, validly signed InRelease would freeze the refresh on old debs. The
// signed `Date:` of noble-updates and noble-security must be at most
// RELEASE_MAX_AGE_DAYS old (both are re-signed many times a day); the
// release pocket `noble` is frozen since release, so its date is not
// checked. And no locked deb ever moves back to a lower version: a replay
// older than the lock is refused even inside the window.
//
// and the build (build-vm-parts.ts) checks each .deb against the lock entry
// before the file is written. Any mismatch refuses before the lock changes. The kernel
// follows the `linux-image-generic` meta package to one ABI, and image and
// modules move together. virtiofsd stays on upstream 1.10 (review S12: the
// exact argv uses only 1.10 flags); a newer upstream is reported, not taken.
//
// The `rust` and `ubuntu` image digests are refreshed by the caller, with
// the other images. Crate locks are checked, not changed: every registry
// crate must carry a checksum, and the release checklist runs `cargo audit`.

import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { debFileVersion, parseVmPartInputs, VIRTIOFSD_UPSTREAM, VM_UBUNTU_ARCHIVE, VM_UBUNTU_COMPONENTS, VM_UBUNTU_SUITES, type VmDebRole } from "./vm-parts.ts";

export type Fetch = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
export type IndexEntry = Readonly<{ package: string; version: string; filename: string; sha256: string; depends: string }>;

/** Debian version order (dpkg's `verrevcmp` on epoch, upstream, revision). */
export function compareDebVersions(a: string, b: string): number {
  const split = (v: string): [number, string, string] => {
    const colon = v.indexOf(":");
    const epoch = colon >= 0 ? Number(v.slice(0, colon)) : 0;
    const rest = colon >= 0 ? v.slice(colon + 1) : v;
    const dash = rest.lastIndexOf("-");
    return dash >= 0 ? [epoch, rest.slice(0, dash), rest.slice(dash + 1)] : [epoch, rest, "0"];
  };
  const order = (c: string | undefined): number => {
    if (c === undefined) return 0;
    if (c === "~") return -1;
    if (/[0-9]/.test(c)) return 0;
    if (/[A-Za-z]/.test(c)) return c.charCodeAt(0);
    return c.charCodeAt(0) + 256;
  };
  const part = (x: string, y: string): number => {
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      let first = 0;
      while ((i < x.length && !/[0-9]/.test(x[i] as string)) || (j < y.length && !/[0-9]/.test(y[j] as string))) {
        const ac = order(i < x.length && !/[0-9]/.test(x[i] as string) ? x[i] : undefined);
        const bc = order(j < y.length && !/[0-9]/.test(y[j] as string) ? y[j] : undefined);
        if (ac !== bc) return ac - bc;
        i += 1;
        j += 1;
      }
      while (x[i] === "0") i += 1;
      while (y[j] === "0") j += 1;
      while (i < x.length && /[0-9]/.test(x[i] as string) && j < y.length && /[0-9]/.test(y[j] as string)) {
        if (first === 0) first = (x.charCodeAt(i) as number) - (y.charCodeAt(j) as number);
        i += 1;
        j += 1;
      }
      if (i < x.length && /[0-9]/.test(x[i] as string)) return 1;
      if (j < y.length && /[0-9]/.test(y[j] as string)) return -1;
      if (first !== 0) return first;
    }
    return 0;
  };
  const [ea, ua, ra] = split(a);
  const [eb, ub, rb] = split(b);
  if (ea !== eb) return ea - eb;
  return part(ua, ub) || part(ra, rb);
}

export function parsePackagesIndex(text: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const stanza of text.split(/\n\n+/)) {
    const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(stanza)?.[1]?.trim() ?? "";
    const pkg = field("Package");
    if (pkg === "") continue;
    entries.push({ package: pkg, version: field("Version"), filename: field("Filename"), sha256: field("SHA256"), depends: field("Depends") });
  }
  return entries;
}

export function packagesIndexUrls(): string[] {
  return VM_UBUNTU_SUITES.flatMap((suite) => VM_UBUNTU_COMPONENTS.map((c) => `${VM_UBUNTU_ARCHIVE}/dists/${suite}/${c}/binary-amd64/Packages.gz`));
}

/**
 * The trust anchor for the Ubuntu archive: the "Ubuntu Archive Automatic
 * Signing Key (2018)", the file `/etc/apt/trusted.gpg.d/ubuntu-keyring-2018-archive.gpg`
 * exactly as the official `ubuntu-keyring` package (2023.11.28.1) ships it.
 */
export type ArchiveKey = Readonly<{ keyring: string; sha256: string; fingerprint: string }>;
export const UBUNTU_ARCHIVE_KEY: ArchiveKey = {
  keyring: path.resolve(new URL("..", import.meta.url).pathname, "packages/vm-runtime/keys/ubuntu-keyring-2018-archive.gpg"),
  sha256: "5ebbeeb474034b1fa7e50abbe6f136e177fc826219e01f314b3623f7b3097e96",
  fingerprint: "F6ECB3762474EDA9D21B7022871920D1991BC93C",
};

/** Runs `gpgv`; returns its exit status, `--status-fd 1` lines, and the signed text it wrote. */
export type Gpgv = (args: Readonly<{ keyring: string; signed: string; output: string; home: string }>) => { status: number | null; statusText: string };

export const runGpgv: Gpgv = ({ keyring, signed, output, home }) => {
  const r = childProcess.spawnSync("gpgv", ["--homedir", home, "--status-fd", "1", "--keyring", keyring, "--output", output, signed], { encoding: "utf8" });
  if (r.error) throw new Error(`gpgv is needed to check the Ubuntu archive signature (install GnuPG): ${r.error.message}`);
  return { status: r.status, statusText: r.stdout };
};

/** Checks a signed InRelease and returns only the text the signature covers. */
export type InReleaseVerifier = (inRelease: Buffer, label: string) => string;

export function gpgvInReleaseVerifier(key: ArchiveKey = UBUNTU_ARCHIVE_KEY, gpgv: Gpgv = runGpgv): InReleaseVerifier {
  return (inRelease, label) => {
    const keyBytes = fs.readFileSync(key.keyring);
    const got = createHash("sha256").update(keyBytes).digest("hex");
    if (got !== key.sha256) throw new Error(`Ubuntu archive keyring ${key.keyring} has SHA-256 ${got}, pinned ${key.sha256}; refusing`);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rf-gpgv-"));
    try {
      fs.chmodSync(home, 0o700);
      // gpgv reads the keyring copy we hashed, never the path a second time.
      const keyring = path.join(home, "archive.gpg");
      fs.writeFileSync(keyring, keyBytes, { flag: "wx", mode: 0o600 });
      const signed = path.join(home, "InRelease");
      fs.writeFileSync(signed, inRelease, { flag: "wx", mode: 0o600 });
      const output = path.join(home, "InRelease.verified");
      const r = gpgv({ keyring, signed, output, home });
      // VALIDSIG <fpr> <date> ... <primary-key-fpr>: the primary key must be the pinned one.
      const valid = r.statusText
        .split("\n")
        .filter((line) => line.startsWith("[GNUPG:] VALIDSIG "))
        .map((line) => line.trim().split(/\s+/).at(-1));
      if (r.status !== 0 || valid.length === 0 || !valid.every((fpr) => fpr === key.fingerprint)) {
        throw new Error(`${label}: signature check failed (gpgv exit ${r.status}; want a valid signature by ${key.fingerprint}); refusing`);
      }
      return fs.readFileSync(output, "utf8");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

export type ReleaseFile = Readonly<{ sha256: string; size: number }>;

/** Largest age of the signed `Date:` of an updating suite (review R4). */
export const RELEASE_MAX_AGE_DAYS = 14;
/** The release pocket: frozen since release day, so its signed date is old by design. */
const FROZEN_SUITE = VM_UBUNTU_SUITES[0];

/** The `Suite` and the `SHA256:` file list of a verified Release text. */
export function parseRelease(text: string): { suite: string; date: string; validUntil: string; files: Map<string, ReleaseFile> } {
  const files = new Map<string, ReleaseFile>();
  const lines = text.split("\n");
  const start = lines.indexOf("SHA256:");
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith(" ")) break;
      const m = /^ ([0-9a-f]{64}) +(\d+) +(\S+)$/.exec(line);
      if (m === null) throw new Error(`malformed SHA256 line in Release: ${line}`);
      files.set(m[3] as string, { sha256: m[1] as string, size: Number(m[2]) });
    }
  }
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
  return { suite: field("Suite"), date: field("Date"), validUntil: field("Valid-Until"), files };
}

export function inReleaseUrl(suite: string): string {
  return `${VM_UBUNTU_ARCHIVE}/dists/${suite}/InRelease`;
}

async function fetchBytes(fetcher: Fetch, url: string, what: string): Promise<Buffer> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Ubuntu ${what} lookup failed for ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function loadIndex(fetcher: Fetch, verify: InReleaseVerifier, now: Date): Promise<Map<string, IndexEntry[]>> {
  const byName = new Map<string, IndexEntry[]>();
  for (const suite of VM_UBUNTU_SUITES) {
    const url = inReleaseUrl(suite);
    const release = parseRelease(verify(await fetchBytes(fetcher, url, "InRelease"), url));
    // A validly signed Release of another suite (or an expired one) is a replay.
    if (release.suite !== suite) throw new Error(`${url}: signed Release is for suite "${release.suite}", not ${suite}; refusing`);
    if (release.validUntil !== "" && !(Date.parse(release.validUntil) > now.getTime())) throw new Error(`${url}: signed Release expired (Valid-Until ${release.validUntil}); refusing`);
    const signed = Date.parse(release.date);
    if (Number.isNaN(signed)) throw new Error(`${url}: signed Release has no valid Date (${JSON.stringify(release.date)}); refusing`);
    if (suite !== FROZEN_SUITE && now.getTime() - signed > RELEASE_MAX_AGE_DAYS * 86_400_000) {
      throw new Error(`${url}: signed Release is dated ${release.date}, more than ${RELEASE_MAX_AGE_DAYS} days old (a replay, or a stale mirror); refusing`);
    }
    for (const component of VM_UBUNTU_COMPONENTS) {
      const rel = `${component}/binary-amd64/Packages.gz`;
      const want = release.files.get(rel);
      if (want === undefined) throw new Error(`${url}: signed Release lists no SHA-256 for ${rel}; refusing`);
      const packagesUrl = `${VM_UBUNTU_ARCHIVE}/dists/${suite}/${rel}`;
      const bytes = await fetchBytes(fetcher, packagesUrl, "index");
      const got = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== want.size || got !== want.sha256) {
        throw new Error(`${packagesUrl}: SHA-256 ${got} (${bytes.length} bytes) does not match the signed Release (${want.sha256}, ${want.size} bytes); refusing`);
      }
      for (const entry of parsePackagesIndex(gunzipSync(bytes).toString("utf8"))) {
        byName.set(entry.package, [...(byName.get(entry.package) ?? []), entry]);
      }
    }
  }
  return byName;
}

function newest(entries: readonly IndexEntry[] | undefined, accept: (e: IndexEntry) => boolean = () => true): IndexEntry | undefined {
  return [...(entries ?? [])].filter(accept).sort((x, y) => compareDebVersions(y.version, x.version))[0];
}

type LockDeb = { package: string; version: string; filename: string; sha256: string };
type LockWithVm = { vm: { debs: Record<VmDebRole, LockDeb> } };

/**
 * Updates `lock.vm.debs` in place to the newest pinned-eligible versions and
 * returns what changed plus notes. Refuses (throws) before changing the lock
 * when a needed package is missing from the index or the result would not
 * parse.
 */
export async function refreshVmDebs(
  lock: LockWithVm,
  fetcher: Fetch,
  verify: InReleaseVerifier = gpgvInReleaseVerifier(),
  now: Date = new Date(),
): Promise<{ changed: string[]; notes: string[] }> {
  const index = await loadIndex(fetcher, verify, now);
  const notes: string[] = [];
  const meta = newest(index.get("linux-image-generic"));
  if (meta === undefined) throw new Error("Ubuntu index has no linux-image-generic");
  const abi = /linux-image-(\d+\.\d+\.\d+-\d+)-generic/.exec(meta.depends)?.[1];
  if (abi === undefined) throw new Error(`linux-image-generic ${meta.version} does not name a kernel image`);
  const pick = (role: VmDebRole, pkg: string, accept?: (e: IndexEntry) => boolean): LockDeb => {
    const entry = newest(index.get(pkg), accept);
    if (entry === undefined) throw new Error(`Ubuntu index has no ${pkg} for vm.debs.${role}`);
    if (!entry.filename.endsWith(`_${debFileVersion(entry.version)}_amd64.deb`)) throw new Error(`Ubuntu index entry ${pkg} ${entry.version} has an unexpected file ${entry.filename}`);
    return { package: pkg, version: entry.version, filename: entry.filename, sha256: entry.sha256 };
  };
  const next: Record<VmDebRole, LockDeb> = {
    kernelImage: pick("kernelImage", `linux-image-${abi}-generic`),
    kernelModules: pick("kernelModules", `linux-modules-${abi}-generic`),
    busybox: pick("busybox", "busybox-static"),
    virtiofsd: pick("virtiofsd", "virtiofsd", (e) => e.version.startsWith(`${VIRTIOFSD_UPSTREAM}-`)),
    libc6: pick("libc6", "libc6"),
    libgccS1: pick("libgccS1", "libgcc-s1"),
    libseccomp2: pick("libseccomp2", "libseccomp2"),
    libcapNg0: pick("libcapNg0", "libcap-ng0"),
    cpio: pick("cpio", "cpio"),
    zstd: pick("zstd", "zstd"),
    utilLinux: pick("utilLinux", "util-linux"),
    squashfsTools: pick("squashfsTools", "squashfs-tools"),
    liblzo2: pick("liblzo2", "liblzo2-2"),
  };
  const upstream = newest(index.get("virtiofsd"));
  if (upstream !== undefined && !upstream.version.startsWith(`${VIRTIOFSD_UPSTREAM}-`)) {
    notes.push(`virtiofsd ${upstream.version} is available but not taken: the exact argv uses only ${VIRTIOFSD_UPSTREAM} flags (review S12)`);
  }
  if (next.kernelImage.version !== next.kernelModules.version) throw new Error(`kernel image ${next.kernelImage.version} and modules ${next.kernelModules.version} differ in the index`);
  for (const role of Object.keys(next) as VmDebRole[]) {
    const was = lock.vm.debs[role];
    if (was !== undefined && compareDebVersions(next[role].version, was.version) < 0) {
      throw new Error(`vm.debs.${role} would move back from ${was.version} to ${next[role].version} (a replayed older index?); refusing`);
    }
  }
  const changed = (Object.keys(next) as VmDebRole[]).filter((role) => {
    const was = lock.vm.debs[role];
    return was === undefined || was.version !== next[role].version || was.sha256 !== next[role].sha256 || was.package !== next[role].package;
  });
  const candidate = JSON.parse(JSON.stringify(lock)) as LockWithVm;
  candidate.vm.debs = next;
  parseVmPartInputs(candidate);
  lock.vm.debs = next;
  return { changed: changed.map((role) => `vm deb ${role} ${next[role].package} ${next[role].version}`), notes };
}

/** Every crates.io package in a Cargo.lock carries a checksum (cargo then checks each download). */
export function checkCargoLock(lockPath: string): number {
  const text = fs.readFileSync(lockPath, "utf8");
  let registry = 0;
  for (const block of text.split("[[package]]").slice(1)) {
    if (!block.includes('source = "registry+https://github.com/rust-lang/crates.io-index"')) {
      if (/^source = /m.test(block)) throw new Error(`${lockPath}: a crate comes from outside crates.io: ${block.trim().split("\n")[0]}`);
      continue;
    }
    if (!/^checksum = "[0-9a-f]{64}"$/m.test(block)) throw new Error(`${lockPath}: a crates.io package has no checksum: ${block.trim().split("\n")[0]}`);
    registry += 1;
  }
  return registry;
}
