import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { DEFAULT_OAUTH_DISK_DEPS, OAUTH_DISK_BYTES, OAuthDisk, type OAuthDiskDeps } from "./oauth-disk.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rf-oauth-"));
  dirs.push(d);
  return d;
}

/** Real files, fake mkfs (writes a marker), recorded calls. */
function deps(over: Partial<OAuthDiskDeps> = {}) {
  const calls: string[] = [];
  const d: OAuthDiskDeps = {
    ...DEFAULT_OAUTH_DISK_DEPS,
    mkfs: (file) => {
      calls.push(`mkfs ${path.basename(file)}`);
      fs.writeFileSync(file, "EXT4", { flag: "r+" });
    },
    randomHex: () => "abc",
    ...over,
  };
  return { d, calls };
}

describe("VM-PX-7: the OAuth disk", () => {
  test("absent: made 16 MiB under a temp name, then renamed; present: reused as is", () => {
    const dir = tmp();
    const { d, calls } = deps();
    const disk = new OAuthDisk(dir, d);
    expect(disk.ensure()).toBe(path.join(dir, "proxy-oauth.ext4"));
    expect(calls).toEqual(["mkfs proxy-oauth.ext4.tmp-abc"]);
    const stat = fs.statSync(disk.file);
    expect(stat.size).toBe(OAUTH_DISK_BYTES);
    expect(stat.mode & 0o777).toBe(0o600);
    disk.ensure();
    expect(calls).toHaveLength(1);
  });

  test("a failed mkfs leaves no disk and no temp file", () => {
    const dir = tmp();
    const { d } = deps({ mkfs: () => { throw new Error("no mkfs"); } });
    expect(() => new OAuthDisk(dir, d).ensure()).toThrow("no mkfs");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test.each([
    ["a link", (file: string) => fs.symlinkSync("/etc/passwd", file)],
    ["another size", (file: string) => fs.writeFileSync(file, "x")],
    ["a folder", (file: string) => fs.mkdirSync(file)],
  ])("%s in its place: refused, nothing changed", (_name, make) => {
    const dir = tmp();
    const file = path.join(dir, "proxy-oauth.ext4");
    make(file);
    const { d, calls } = deps();
    expect(() => new OAuthDisk(dir, d).ensure()).toThrow("Remove it and run `runfree` again");
    expect(calls).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(["proxy-oauth.ext4"]);
  });

  test("reclaim after a failed mount: moved aside (one kept), and the next ensure makes a fresh disk", () => {
    const dir = tmp();
    const { d, calls } = deps();
    const disk = new OAuthDisk(dir, d);
    disk.ensure();
    fs.writeFileSync(disk.file, "BROKEN", { flag: "r+" });
    disk.quarantine();
    disk.ensure();
    disk.quarantine();
    disk.ensure();
    expect(fs.readdirSync(dir).sort()).toEqual(["proxy-oauth.ext4", "proxy-oauth.ext4.broken"]);
    expect(fs.readFileSync(disk.file).subarray(0, 4).toString()).toBe("EXT4");
    expect(calls).toHaveLength(3);
  });
});
