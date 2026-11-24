import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { parseVmPartsManifest } from "../packages/cli/src/vm/assets.ts";
import { PROXY_VM_PATHS } from "../packages/runtime-contracts/src/vm-control.ts";
import { builderCreateArgv, dockerBuildArgv, type Fetcher, fetchCheckedDeb, preflightVmParts, proxyBinaryBuildArgv, VM_FETCH_STAGES } from "./build-vm-parts.ts";
import {
  assertOfflineDockerfile,
  checkKernelConfig,
  checkVmPartsFolder,
  dockerfileStages,
  kernelConfigMember,
  proxyBinaryDockerfile,
  PROXY_FETCH_STAGE,
  readDebDataMember,
  VM_SHIPPED_PACKAGE_ROLES,
  parseSha256Sums,
  parseVmPartInputs,
  recordVmPartsFolder,
  renderManifestModule,
  renderSha256Sums,
  VM_DEB_ROLES,
} from "./vm-parts.ts";

const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const lockText = fs.readFileSync(path.join(repoRoot, "packages/agent-runtime/runtime-inputs.lock.json"), "utf8");
const lock = () => JSON.parse(lockText) as { vm: Record<string, any> } & Record<string, unknown>;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rf-vm-parts-"));
  dirs.push(d);
  return d;
}
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

describe("VM part inputs in runtime-inputs.lock.json", () => {
  test("the committed lock parses, with every deb from the Ubuntu archive pool", () => {
    const inputs = parseVmPartInputs(lock());
    expect(inputs.kernelRelease).toMatch(/^\d+\.\d+\.\d+-\d+-generic$/);
    expect(Object.keys(inputs.debs).sort()).toEqual([...VM_DEB_ROLES].sort());
    for (const deb of Object.values(inputs.debs)) expect(deb.url.startsWith("https://archive.ubuntu.com/ubuntu/pool/")).toBe(true);
    expect(inputs.debs.virtiofsd.version).toBe("1.10.0-1ubuntu0.1");
  });

  const refusals: Array<[string, (l: ReturnType<typeof lock>) => void, RegExp]> = [
    ["no vm section", (l) => delete (l as Record<string, unknown>).vm, /missing vm/],
    ["a rust image without a digest", (l) => (l.vm.images.rust.ref = "rust:1.100.0-alpine3.24"), /official rust/],
    ["a rust image from another registry", (l) => (l.vm.images.rust.ref = `ghcr.io/x/rust:1.100.0-alpine3.24@sha256:${"a".repeat(64)}`), /official rust/],
    ["a buildkit image without a digest", (l) => (l.vm.images.buildkit.ref = "moby/buildkit:v0.34.2"), /official moby\/buildkit/],
    ["a buildkit image from another repository", (l) => (l.vm.images.buildkit.ref = `docker.io/evil/buildkit:v0.34.2@sha256:${"a".repeat(64)}`), /official moby\/buildkit/],
    ["no buildkit image", (l) => delete l.vm.images.buildkit, /missing vm.images.buildkit/],
    ["a non-24.04 ubuntu image", (l) => (l.vm.images.ubuntu.ref = `ubuntu:26.04@sha256:${"a".repeat(64)}`), /ubuntu:24.04/],
    ["an http archive", (l) => (l.vm.ubuntuArchive.url = "http://archive.ubuntu.com/ubuntu"), /must be https:\/\/archive.ubuntu.com\/ubuntu/],
    ["a mirror archive", (l) => (l.vm.ubuntuArchive.url = "https://mirror.example/ubuntu"), /must be https:\/\/archive.ubuntu.com/],
    ["a proposed suite", (l) => l.vm.ubuntuArchive.suites.push("noble-proposed"), /suites must be noble noble-updates noble-security/],
    ["a missing role", (l) => delete l.vm.debs.zstd, /missing vm.debs.zstd/],
    ["no pinned setpriv for the proxy image", (l) => delete l.vm.debs.utilLinux, /missing vm.debs.utilLinux/],
    ["no pinned mksquashfs", (l) => delete l.vm.debs.squashfsTools, /missing vm.debs.squashfsTools/],
    ["another package as setpriv's source", (l) => (l.vm.debs.utilLinux.package = "util-linux-extra"), /must be util-linux/],
    ["a proxy Bun image without a digest", (l) => ((l as any).images.bun.ref = "oven/bun:1.4.4-slim"), /images.bun.ref must be an official oven\/bun/],
    ["a proxy Bun image from another repository", (l) => ((l as any).images.bun.ref = `evil/bun:1.4.4-slim@sha256:${"a".repeat(64)}`), /images.bun.ref must be an official oven\/bun/],
    ["an extra role", (l) => (l.vm.debs.extra = l.vm.debs.zstd), /unexpected vm.debs.extra/],
    ["an extra deb field", (l) => (l.vm.debs.zstd.url = "https://evil.example/x.deb"), /unexpected vm.debs.zstd.url/],
    ["a short sha256", (l) => (l.vm.debs.libc6.sha256 = "a".repeat(63)), /64-character/],
    ["an upper-case sha256", (l) => (l.vm.debs.libc6.sha256 = "A".repeat(64)), /64-character/],
    ["another package in a fixed role", (l) => (l.vm.debs.busybox.package = "busybox"), /must be busybox-static/],
    ["a pool file of another package", (l) => (l.vm.debs.libc6.filename = l.vm.debs.libgccS1.filename), /archive pool file of libc6/],
    ["a pool file of another version", (l) => (l.vm.debs.libc6.version = "2.39-0ubuntu8.11"), /archive pool file of libc6/],
    ["a filename escaping the pool", (l) => (l.vm.debs.libc6.filename = "../../libc6_2.39-0ubuntu8.12_amd64.deb"), /archive pool file/],
    ["an arm64 deb", (l) => (l.vm.debs.libc6.filename = l.vm.debs.libc6.filename.replace("_amd64", "_arm64")), /archive pool file/],
    ["kernel modules of another ABI", (l) => {
      l.vm.debs.kernelModules.package = "linux-modules-6.8.0-150-generic";
      l.vm.debs.kernelModules.filename = l.vm.debs.kernelModules.filename.replace("6.8.0-151-generic", "6.8.0-150-generic");
    }, /same kernel ABI/],
    ["a non-generic kernel flavour", (l) => (l.vm.debs.kernelImage.package = "linux-image-6.8.0-151-lowlatency"), /linux-image-<abi>-generic/],
    ["a virtiofsd newer than 1.10", (l) => {
      l.vm.debs.virtiofsd.version = "1.11.0-1";
      l.vm.debs.virtiofsd.filename = "pool/universe/r/rust-virtiofsd/virtiofsd_1.11.0-1_amd64.deb";
    }, /Ubuntu revision of 1.10.0/],
  ];
  test.each(refusals)("%s is refused", (_label, change, message) => {
    const l = lock();
    change(l);
    expect(() => parseVmPartInputs(l)).toThrow(message);
  });

  test("the Docker build gets every input from the lock and builds for x86_64", () => {
    const inputs = parseVmPartInputs(lock());
    const argv = dockerBuildArgv(inputs, "/ctx", "/out", true);
    const builder = `runfree-vm-parts-${lock().vm.images.buildkit.ref.split("@sha256:")[1].slice(0, 16)}`;
    expect(argv).toEqual([
      "buildx",
      "build",
      "--builder",
      builder,
      "--platform",
      "linux/amd64",
      "--no-cache",
      "--build-arg",
      `RUNFREE_VM_RUST_IMAGE=${lock().vm.images.rust.ref}`,
      "--build-arg",
      `RUNFREE_VM_UBUNTU_IMAGE=${lock().vm.images.ubuntu.ref}`,
      "--build-arg",
      `RUNFREE_VM_KERNEL_RELEASE=${inputs.kernelRelease}`,
      "--target",
      "parts",
      "--output",
      "type=local,dest=/out",
      "/ctx",
    ]);
  });

  test("the builder is the pinned official BuildKit image, one builder per digest (review F7)", () => {
    const inputs = parseVmPartInputs(lock());
    const builder = `runfree-vm-parts-${lock().vm.images.buildkit.ref.split("@sha256:")[1].slice(0, 16)}`;
    expect(builderCreateArgv(inputs)).toEqual(["buildx", "create", "--name", builder, "--driver", "docker-container", "--driver-opt", `image=${lock().vm.images.buildkit.ref}`, "--bootstrap"]);
    const other = parseVmPartInputs({ ...lock(), vm: { ...lock().vm, images: { ...lock().vm.images, buildkit: { ref: `moby/buildkit:v0.34.2@sha256:${"b".repeat(64)}` } } } });
    expect(builderCreateArgv(other)[3]).not.toBe(builder);
  });
});

describe("pinned deb download", () => {
  const deb = () => ({ ...parseVmPartInputs(lock()).debs.busybox, sha256: sha("good deb") });
  const serve = (body: string, status = 200): Fetcher & { urls: string[] } => {
    const f = Object.assign(
      async (url: string) => {
        f.urls.push(url);
        return { ok: status === 200, status, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer };
      },
      { urls: [] as string[] },
    );
    return f;
  };

  test("a download whose sha256 differs from the lock is refused before anything is written", async () => {
    const cache = path.join(tmp(), "cache");
    await expect(fetchCheckedDeb(deb(), cache, serve("evil deb"))).rejects.toThrow(/sha256 mismatch for busybox-static.*nothing was written/);
    expect(fs.existsSync(cache)).toBe(false);
  });

  test("an HTTP error is refused before anything is written", async () => {
    const cache = path.join(tmp(), "cache");
    await expect(fetchCheckedDeb(deb(), cache, serve("", 404))).rejects.toThrow(/HTTP 404/);
    expect(fs.existsSync(cache)).toBe(false);
  });

  test("a checked download is cached; a corrupted cache entry is fetched again", async () => {
    const cache = path.join(tmp(), "cache");
    const first = serve("good deb");
    const file = await fetchCheckedDeb(deb(), cache, first);
    expect(first.urls).toEqual([deb().url]);
    const again = serve("good deb");
    expect(await fetchCheckedDeb(deb(), cache, again)).toBe(file);
    expect(again.urls).toEqual([]);
    fs.writeFileSync(file, "bit rot");
    const third = serve("good deb");
    await fetchCheckedDeb(deb(), cache, third);
    expect(third.urls).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toBe("good deb");
  });

  test("a cache entry that is a link is refused", async () => {
    const cache = path.join(tmp(), "cache");
    fs.mkdirSync(cache);
    fs.symlinkSync("/etc/passwd", path.join(cache, `${deb().sha256}.deb`));
    await expect(fetchCheckedDeb(deb(), cache, serve("good deb"))).rejects.toThrow(/not a regular file/);
  });
});

describe("parts folder, SHA256SUMS and the compiled-in manifest", () => {
  const FILES: Record<string, string> = {
    rfconfine: "r",
    vmlinuz: "k",
    "agent-initrd.cpio.gz": "i",
    "converter-initrd.cpio.gz": "ci",
    "proxy.squashfs": "px",
    "virtiofsd/lib64/ld-linux-x86-64.so.2": "ld",
    "virtiofsd/lib/x86_64-linux-gnu/libc.so.6": "c",
    "virtiofsd/usr/libexec/virtiofsd": "v",
  };
  function folder(): string {
    const dir = path.join(tmp(), "parts");
    for (const [name, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    fs.writeFileSync(path.join(dir, "SHA256SUMS"), renderSha256Sums(recordVmPartsFolder(dir, "0.7.0")));
    return dir;
  }

  test("record → SHA256SUMS → check round-trips, and the module holds the same manifest", () => {
    const dir = folder();
    const manifest = checkVmPartsFolder(dir, "0.7.0");
    expect(manifest.parts.vmlinuz).toBe(sha("k"));
    expect(Object.keys(manifest.parts)).toEqual(Object.keys(FILES).sort());
    const module = renderManifestModule(manifest);
    const json = module.slice(module.indexOf("= ") + 2, module.lastIndexOf(";"));
    expect(parseVmPartsManifest(JSON.parse(json), "module")).toEqual(manifest);
    expect(renderManifestModule(null)).toContain("VM_PARTS_MANIFEST: VmPartsManifest | null = null;");
  });

  const drift: Array<[string, (dir: string) => void, RegExp]> = [
    ["a changed part", (d) => fs.writeFileSync(path.join(d, "vmlinuz"), "K"), /changed vmlinuz/],
    ["a missing part", (d) => fs.rmSync(path.join(d, "rfconfine")), /missing (required part )?rfconfine/],
    ["an unlisted file", (d) => fs.writeFileSync(path.join(d, "virtiofsd/lib/x86_64-linux-gnu/libevil.so"), "x"), /not listed virtiofsd\/lib\/x86_64-linux-gnu\/libevil.so/],
    ["a link", (d) => fs.symlinkSync("/etc/passwd", path.join(d, "passwd")), /link or special file: passwd/],
    ["a linked folder", (d) => {
      fs.renameSync(path.join(d, "virtiofsd/usr"), path.join(d, "..", "usr"));
      fs.symlinkSync(path.join(d, "..", "usr"), path.join(d, "virtiofsd/usr"));
    }, /link or special file: virtiofsd\/usr/],
    ["a duplicated listing line", (d) => fs.appendFileSync(path.join(d, "SHA256SUMS"), `${sha("k")}  vmlinuz\n`), /listed twice/],
    ["a malformed listing line", (d) => fs.appendFileSync(path.join(d, "SHA256SUMS"), "nonsense\n"), /malformed line/],
    ["a listing without its last newline", (d) => fs.writeFileSync(path.join(d, "SHA256SUMS"), fs.readFileSync(path.join(d, "SHA256SUMS"), "utf8").trimEnd()), /end with a newline/],
    ["a missing listing", (d) => fs.rmSync(path.join(d, "SHA256SUMS")), /no SHA256SUMS/],
  ];
  test.each(drift)("%s is refused (release staging refuses a drift)", (_label, change, message) => {
    const dir = folder();
    change(dir);
    expect(() => checkVmPartsFolder(dir, "0.7.0")).toThrow(message);
  });

  test("a listing that escapes the folder is refused", () => {
    expect(() => parseSha256Sums(`${sha("x")}  ../bin/runfree\n`, "0.7.0", "SHA256SUMS")).toThrow(/bad part name/);
  });
});

describe("parts Dockerfile (review S6)", () => {
  const dockerfile = fs.readFileSync(path.join(repoRoot, "packages/vm-runtime/Dockerfile"), "utf8");
  // Joins continuation lines so each instruction is one entry.
  const instructions = dockerfile
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  const stages = (() => {
    const out: Array<{ name: string; from: string; runs: string[] }> = [];
    for (const i of instructions) {
      const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(i);
      if (from) out.push({ from: from[1] as string, name: from[2] ?? "", runs: [] });
      else if (/^RUN\s/i.test(i)) out.at(-1)?.runs.push(i);
    }
    return out;
  })();

  test("only the vendor stage runs with network; every other RUN has --network=none", () => {
    expect(stages.map((s) => s.name)).toEqual(["vendor", "rust", "assemble", "parts"]);
    const vendor = stages.find((s) => s.name === "vendor");
    expect(vendor?.runs).toEqual(["RUN cargo vendor --locked --versioned-dirs /vendor > /cargo-vendor.toml"]);
    const later = stages.filter((s) => s.name !== "vendor").flatMap((s) => s.runs);
    expect(later.length).toBeGreaterThan(0);
    for (const run of later) expect(run).toMatch(/^RUN --network=none /);
  });

  test("compiles offline from the lock, from pinned images only, with no unpinned frontend", () => {
    expect(dockerfile).toMatch(/cargo build --release --locked --offline --target x86_64-unknown-linux-musl /);
    expect(dockerfile).not.toMatch(/^# syntax=/m);
    expect(dockerfile).not.toMatch(/\b(apt-get|apt|apk add|curl|wget|ADD)\b\s/);
    for (const s of stages) expect(["${RUNFREE_VM_RUST_IMAGE}", "${RUNFREE_VM_UBUNTU_IMAGE}", "scratch"]).toContain(s.from);
  });

  test("the agent initramfs starts the real bridge CLI, which finds its ports by name", () => {
    const init = fs.readFileSync(path.join(repoRoot, "packages/vm-runtime/initramfs/agent/agent-init.sh"), "utf8");
    expect(init).toMatch(/^exec \/run\/rf\/vsockbridge agent$/m);
    expect(init).not.toMatch(/vsockbridge guest/);
    const main = fs.readFileSync(path.join(repoRoot, "packages/vm-runtime/crates/vsockbridge/src/main.rs"), "utf8");
    expect(main).toMatch(/"\/sys\/class\/virtio-ports"/);
    expect(main).toMatch(/Some\(r @ \("agent" \| "converter" \| "proxy"\)\)/);
  });

  test("the initramfs cpio is sorted, mtime 0, owner 0:0, renumbered, and gzip -n", () => {
    const cpio = instructions.find((i) => i.includes("cpio -o"));
    expect(cpio).toMatch(/touch -h -d @0/);
    expect(cpio).toMatch(/LC_ALL=C sort/);
    expect(cpio).toMatch(/cpio -o -H newc --reproducible --owner=0:0/);
    expect(cpio).toMatch(/gzip -9 -n/);
  });
});

// --- WP2.8: the proxy VM image (VM-PX-1, VM-PX-11, D2, D32, review S6) -----

const vmDockerfile = fs.readFileSync(path.join(repoRoot, "packages/vm-runtime/Dockerfile"), "utf8");
const proxyDockerfile = fs.readFileSync(path.join(repoRoot, "packages/proxy/Dockerfile"), "utf8");

/** A minimal `.deb`: an ar archive whose `data.tar` holds `files` (ustar, regular files). */
function fakeDeb(files: Record<string, string>, dataName = "data.tar"): Buffer {
  const tarEntry = (name: string, body: Buffer): Buffer => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "latin1");
    h.write("0000644\0", 100, "latin1");
    h.write("0000000\0", 108, "latin1");
    h.write("0000000\0", 116, "latin1");
    h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
    h.write("00000000000\0", 136, "latin1");
    h.write("        ", 148, "latin1");
    h.write("0", 156, "latin1");
    h.write("ustar\0", 257, "latin1");
    h.write("00", 263, "latin1");
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const tar = Buffer.concat([...Object.entries(files).map(([n, b]) => tarEntry(n, Buffer.from(b))), Buffer.alloc(1024)]);
  const arMember = (name: string, body: Buffer): Buffer => {
    const h = Buffer.from(`${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(body.length).padEnd(10)}\`\n`, "latin1");
    return Buffer.concat([h, body, body.length % 2 === 1 ? Buffer.from("\n") : Buffer.alloc(0)]);
  };
  return Buffer.concat([Buffer.from("!<arch>\n"), arMember("debian-binary", Buffer.from("2.0\n")), arMember("control.tar", Buffer.alloc(1024)), arMember(dataName, tar)]);
}

describe("proxy VM image: kernel config check (D32)", () => {
  const good = "CONFIG_EXT4_FS=y\nCONFIG_SQUASHFS=y\nCONFIG_SQUASHFS_ZSTD=y\n";
  test("squashfs and its zstd decompressor built in pass", () => {
    expect(() => checkKernelConfig(good, "k")).not.toThrow();
  });
  test.each([
    ["no squashfs", "CONFIG_SQUASHFS_ZSTD=y\n", /lacks CONFIG_SQUASHFS=y/],
    ["no zstd for squashfs", "CONFIG_SQUASHFS=y\n# CONFIG_SQUASHFS_ZSTD is not set\n", /lacks CONFIG_SQUASHFS_ZSTD=y/],
    ["squashfs as a module (module loading is off before the mount)", "CONFIG_SQUASHFS=m\nCONFIG_SQUASHFS_ZSTD=y\n", /lacks CONFIG_SQUASHFS=y/],
    ["an empty config", "", /lacks CONFIG_SQUASHFS=y, CONFIG_SQUASHFS_ZSTD=y/],
  ])("%s is refused", (_label, config, message) => {
    expect(() => checkKernelConfig(config, "k")).toThrow(message);
  });

  test("the config is read from the pinned modules deb's data.tar", () => {
    const release = parseVmPartInputs(lock()).kernelRelease;
    const deb = fakeDeb({ "./boot/": "", [kernelConfigMember(release)]: good });
    expect(readDebDataMember(deb, kernelConfigMember(release), "deb")?.toString()).toBe(good);
    expect(readDebDataMember(deb, "./boot/config-other", "deb")).toBeUndefined();
    expect(() => readDebDataMember(fakeDeb({}, "data.tar.xz"), kernelConfigMember(release), "deb")).toThrow(/compressed/);
    expect(() => readDebDataMember(Buffer.from("not a deb"), kernelConfigMember(release), "deb")).toThrow(/not a deb/);
  });

  test("preflight: a pinned kernel without squashfs-zstd refuses before any build; reclaim: a kernel that has it passes", () => {
    const inputs = parseVmPartInputs(lock());
    const member = kernelConfigMember(inputs.kernelRelease);
    const files = (config: string | undefined) => ({
      vmDockerfile,
      proxyDockerfile,
      kernelModulesDeb: fakeDeb(config === undefined ? {} : { [member]: config }),
    });
    expect(() => preflightVmParts(inputs, files("CONFIG_SQUASHFS=y\n"))).toThrow(/lacks CONFIG_SQUASHFS_ZSTD=y.*Nothing was built/);
    expect(() => preflightVmParts(inputs, files(undefined))).toThrow(/has no \.\/boot\/config-.*Nothing was built/);
    expect(preflightVmParts(inputs, files(good))).toContain("AS proxy-build");
  });
});

describe("no network in a compile stage (review S6)", () => {
  test("the parts Dockerfile passes; only the crate fetch stage has network", () => {
    expect(() => assertOfflineDockerfile(vmDockerfile, "vm", VM_FETCH_STAGES)).not.toThrow();
  });

  test.each([
    ["the cargo compile", "RUN --network=none cargo build", "RUN cargo build"],
    ["the proxy image's mksquashfs step", "RUN --network=none --mount=type=bind,source=proxy", "RUN --mount=type=bind,source=proxy"],
    ["a frontend pulled by a syntax line", "ARG RUNFREE_VM_RUST_IMAGE\n", "# syntax=docker/dockerfile:1.7\nARG RUNFREE_VM_RUST_IMAGE\n"],
  ])("%s with network is refused", (_label, from, to) => {
    expect(vmDockerfile).toContain(from);
    expect(() => assertOfflineDockerfile(vmDockerfile.replace(from, to), "vm", VM_FETCH_STAGES)).toThrow(/network|syntax/);
  });

  test("the proxy binary compile with network is refused before any build", () => {
    const inputs = parseVmPartInputs(lock());
    const online = proxyDockerfile.replace("RUN --network=none set -eu", "RUN set -eu");
    expect(online).not.toBe(proxyDockerfile);
    const deb = fakeDeb({ [kernelConfigMember(inputs.kernelRelease)]: "CONFIG_SQUASHFS=y\nCONFIG_SQUASHFS_ZSTD=y\n" });
    expect(() => preflightVmParts(inputs, { vmDockerfile, proxyDockerfile: online, kernelModulesDeb: deb })).toThrow(/stage proxy-build runs with network/);
  });
});

describe("one proxy binary (D2, D25)", () => {
  const derived = proxyBinaryDockerfile(proxyDockerfile);
  const lines = (text: string) => text.replace(/\\\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));

  test("the proxy image's binary is compiled by the Docker proxy image's own build stage, every instruction in order", () => {
    const all = lines(proxyDockerfile);
    const start = all.indexOf("FROM ${RUNFREE_BUN_IMAGE} AS proxy-build");
    const end = all.findIndex((l, i) => i > start && l.startsWith("FROM "));
    const stage = all.slice(start + 1, end);
    expect(stage.some((l) => l.startsWith("RUN --network=none") && l.includes("bun build --compile"))).toBe(true);
    const got = lines(derived).filter((l) => !l.startsWith("FROM ") && !l.startsWith("ARG ") && !l.startsWith("COPY --from=proxy-build"));
    expect(got).toEqual(stage);
    expect(derived).not.toMatch(/^#\s*syntax=/m);
    expect(dockerfileStages(derived).map((s) => s.name)).toEqual([PROXY_FETCH_STAGE, "proxy-build", "proxy-binary"]);
    expect(derived).toMatch(/^FROM scratch AS proxy-binary\nCOPY --from=proxy-build \/out\/runfree-proxy \/runfree-proxy$/m);
  });

  test("the proxy binary builds with the lock's Bun image (the Docker proxy image's) on the pinned builder", () => {
    const inputs = parseVmPartInputs(lock());
    expect(inputs.bunImage).toBe((lock() as any).images.bun.ref);
    expect(proxyBinaryBuildArgv(inputs, "/ctx", "/out", false)).toEqual([
      "buildx", "build", "--builder", builderCreateArgv(inputs)[3], "--platform", "linux/amd64",
      "--build-arg", `RUNFREE_BUN_IMAGE=${inputs.bunImage}`, "--target", "proxy-binary", "--output", "type=local,dest=/out", "/ctx",
    ]);
  });

  test("a proxy Dockerfile without the build stage is refused", () => {
    expect(() => proxyBinaryDockerfile(proxyDockerfile.replace("AS proxy-build", "AS build"))).toThrow(/no `FROM \$\{RUNFREE_BUN_IMAGE\} AS proxy-build`/);
  });
});

describe("proxy VM image contents and boot path (VM-PX-1, VM-PX-3, VM-PX-11)", () => {
  const proxyRun = lines(vmDockerfile).find((i) => i.includes("/parts/proxy.squashfs")) as string;
  function lines(text: string): string[] {
    return text.replace(/\\\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  }

  test("a reproducible read-only squashfs-zstd image", () => {
    expect(proxyRun).toMatch(/^RUN --network=none /);
    expect(proxyRun).toMatch(/touch -h -d @0/);
    expect(proxyRun).toMatch(/mksquashfs "\$T" \/parts\/proxy\.squashfs -noappend -reproducible -mkfs-time 0 -all-time 0 -all-root\s+-no-xattrs -comp zstd /);
  });

  test("it holds what vm-entry runs at the paths it runs them from, and no firewall tools", () => {
    expect(proxyRun).toContain('install -m 0755 /proxy-bin/runfree-proxy "$T/app/proxy/runfree-proxy"');
    expect(proxyRun).toContain('install -m 0755 /x/utilLinux/usr/bin/setpriv "$T/usr/bin/setpriv"');
    expect(proxyRun).toContain(`install -m 0755 /rust/vsockbridge "$T${PROXY_VM_PATHS.bridge}"`);
    expect(proxyRun).toMatch(/for applet in [^;]*\bmount\b[^;]*; do ln -s busybox/);
    expect(proxyRun).not.toMatch(/\bnft\b|nftables|iproute2|ca-certificates/);
    // Every binary's libraries resolve inside the image, or the build fails.
    expect(proxyRun).toMatch(/for bin in app\/proxy\/runfree-proxy usr\/bin\/setpriv; do .*--list/);
  });

  test("D35: every shipped Ubuntu package has its copyright file in licenses/ (libgcc-s1 has none of its own)", () => {
    const loop = lines(vmDockerfile).find((i) => i.includes("licenses/${name}.copyright")) as string;
    const inputs = parseVmPartInputs(lock());
    for (const role of VM_SHIPPED_PACKAGE_ROLES) {
      if (role === "libgccS1") continue;
      const name = role === "kernelImage" ? "linux-image" : inputs.debs[role].package;
      expect(loop).toContain(`${role}:${name}`);
    }
  });

  test("the shared initramfs boots the proxy image only after the lock line, read-only, and execs vm-entry as PID 1", () => {
    const init = fs.readFileSync(path.join(repoRoot, "packages/vm-runtime/initramfs/agent/init"), "utf8");
    const locked = init.indexOf('echo "[init] LOCKED"');
    const proxy = init.indexOf("rf.role=proxy ]");
    expect(locked).toBeGreaterThan(0);
    expect(proxy).toBeGreaterThan(locked);
    const branch = init.slice(proxy, init.indexOf("\nfi\n", proxy));
    expect(branch).toMatch(/mount -t squashfs -o ro,nodev \/dev\/vda \/newroot/);
    expect(branch).toMatch(/mount -t tmpfs -o mode=0755,nosuid,nodev run \/newroot\/run/);
    expect(branch).toMatch(/exec \$B switch_root \/newroot \/app\/proxy\/runfree-proxy vm-entry$/m);
    expect(branch).not.toMatch(/ext4|rw /);
  });
});
