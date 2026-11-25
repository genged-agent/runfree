// The project proxy CA on the VM backend (spec D37; plan WP6.5). Every
// refusal comes before any write: the generator fake counts its calls.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { ensureProjectProxyCa, generateProjectCa, type ProjectCaPem } from "./project-ca.ts";
import { projectCaPaths, readProjectCa } from "./projectd/proxy-authority.ts";

const uid = process.getuid?.() ?? 0;
let stateDir: string;
let real: ProjectCaPem;
let generated = 0;
const deps = () => ({ uid, generate: async () => {
  generated += 1;
  return real;
} });

beforeEach(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "runfree-ca-"));
  real ??= await generateProjectCa();
  generated = 0;
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

describe("generateProjectCa (mockttp's shape)", () => {
  test("an RSA 2048 self-signed CA with keyCertSign; the key is its key", () => {
    const x = new crypto.X509Certificate(real.cert);
    expect(x.ca).toBe(true);
    expect(x.checkIssued(x)).toBe(true);
    expect(x.checkPrivateKey(crypto.createPrivateKey(real.key))).toBe(true);
    expect(x.publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
    expect(real.key).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
  });
});

describe("ensureProjectProxyCa", () => {
  test("creates the pair (key 0600, cert 0644), then keeps it: a valid pair is never replaced", async () => {
    expect(await ensureProjectProxyCa(stateDir, deps())).toBe("created");
    const p = projectCaPaths(stateDir);
    expect(fs.statSync(p.key).mode & 0o777).toBe(0o600);
    expect(fs.statSync(p.cert).mode & 0o777).toBe(0o644);
    const before = fs.readFileSync(p.cert, "utf8");
    expect(await ensureProjectProxyCa(stateDir, deps())).toBe("kept");
    expect(fs.readFileSync(p.cert, "utf8")).toBe(before);
    expect(generated).toBe(1);
    expect(() => readProjectCa(stateDir, uid)).not.toThrow();
  });

  test("a key without its cert (a creation cut between the writes) is recovered: both are created again", async () => {
    const p = projectCaPaths(stateDir);
    fs.mkdirSync(path.dirname(p.key), { recursive: true });
    fs.writeFileSync(p.key, "half", { mode: 0o600 });
    expect(await ensureProjectProxyCa(stateDir, deps())).toBe("created");
    expect(fs.readFileSync(p.key, "utf8")).toBe(real.key);
  });

  test("a cert without its key refuses before any write, naming the reclaim; reclaim: remove it", async () => {
    const p = projectCaPaths(stateDir);
    fs.mkdirSync(path.dirname(p.cert), { recursive: true });
    fs.writeFileSync(p.cert, real.cert, { mode: 0o644 });
    await expect(ensureProjectProxyCa(stateDir, deps())).rejects.toThrow(/exists without its key .* Remove .*proxy-ca\.crt, then run `runfree` again/);
    expect(generated).toBe(0);
    fs.rmSync(p.cert);
    expect(await ensureProjectProxyCa(stateDir, deps())).toBe("created");
  });

  test("an invalid pair is refused, never replaced", async () => {
    const other = await generateProjectCa();
    const p = projectCaPaths(stateDir);
    fs.mkdirSync(path.dirname(p.key), { recursive: true });
    fs.mkdirSync(path.dirname(p.cert), { recursive: true });
    fs.writeFileSync(p.key, other.key, { mode: 0o600 });
    fs.writeFileSync(p.cert, real.cert, { mode: 0o644 });
    await expect(ensureProjectProxyCa(stateDir, deps())).rejects.toThrow(/is not the key of .* Remove .* and .*, then run `runfree` again/);
    expect(fs.readFileSync(p.key, "utf8")).toBe(other.key);
    expect(generated).toBe(0);
  });

  test.each(["key", "cert"] as const)("a symlink, hard link or folder at the %s path refuses before any write", async (which) => {
    const p = projectCaPaths(stateDir);
    const target = p[which];
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const outside = path.join(stateDir, "outside");
    fs.writeFileSync(outside, "x");
    for (const plant of [
      () => fs.symlinkSync(outside, target),
      () => fs.linkSync(outside, target),
      () => fs.mkdirSync(target),
    ]) {
      plant();
      await expect(ensureProjectProxyCa(stateDir, deps())).rejects.toThrow(/refusing to use the project proxy CA: .*(a link|hard links|not a regular file)/);
      expect(generated).toBe(0);
      expect(fs.readFileSync(outside, "utf8")).toBe("x");
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  test("a linked CA folder refuses before any write", async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "runfree-ca-elsewhere-"));
    try {
      fs.mkdirSync(path.join(stateDir, "proxy-ca"));
      fs.symlinkSync(elsewhere, path.join(stateDir, "proxy-ca", "private"));
      await expect(ensureProjectProxyCa(stateDir, deps())).rejects.toThrow();
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(generated).toBe(0);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
