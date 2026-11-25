// The project proxy CA on the VM backend (spec D37, F13, CRED-5; plan WP6.5).
//
// Today the Docker proxy creates its own CA into the bind-mounted host folder.
// The proxy VM never creates one: the CLI creates it on the host before the
// proxy VM's first boot, with the generator mockttp uses (Node webcrypto and
// `@peculiar/x509`, RSA 2048, self-signed CA), at the paths
// proxy-authority.ts reads and pushes over the control channel:
//
//   <state>/proxy-ca/private/proxy-ca.key   0600, written first
//   <state>/proxy-ca/public/proxy-ca.crt    0644, written second
//
// The caller holds the project lifecycle lock (every daemon start does), so
// no two creations race. What is at the paths decides the step; nothing is
// followed, and a valid pair is never replaced:
//
//   both valid (owner, regular single-link, the cert a CA, the key its key) ─▶ keep
//   neither                                                               ─▶ create
//   key only (a creation cut between the two writes: the key goes first)  ─▶ create both again
//   cert only, an invalid pair                                            ─▶ refuse, naming the files to remove
//   a link, a hard link, a folder or special file, another owner          ─▶ refuse
//
// Each file is created by link(2) from a 0600/0644 temp file, so it appears
// whole or not at all, and an existing name is never overwritten (EEXIST).

import crypto, { webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import * as x509 from "@peculiar/x509";

import { CliError } from "../errors.ts";
import { ensureSafeProjectDir } from "../safe-fs.ts";
import { projectCaPaths, readProjectCa } from "./projectd/proxy-authority.ts";

export type ProjectCaPem = Readonly<{ cert: string; key: string }>;

export type ProjectCaDeps = Readonly<{
  uid: number;
  generate(): Promise<ProjectCaPem>;
}>;

const DEFAULT_DEPS: ProjectCaDeps = Object.freeze({
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  generate: generateProjectCa,
});

function pem(buffer: ArrayBuffer, label: string): string {
  const lines = Buffer.from(buffer).toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** mockttp's `generateCACertificate` shape: RSA 2048, SHA-256, CA:TRUE (critical), keyCertSign|digitalSignature|cRLSign, SKI/AKI, 10 years. */
export async function generateProjectCa(now: Date = new Date()): Promise<ProjectCaPem> {
  const subtle = webcrypto.subtle;
  const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  const keys = await subtle.generateKey(algorithm, true, ["sign", "verify"]) as { publicKey: webcrypto.CryptoKey; privateKey: webcrypto.CryptoKey };
  const name = new x509.Name([{ C: ["XX"] }, { O: ["Runfree"] }, { CN: ["Runfree project proxy CA"] }]);
  const notBefore = new Date(now);
  notBefore.setDate(notBefore.getDate() - 1);
  const notAfter = new Date(now);
  notAfter.setFullYear(notAfter.getFullYear() + 10);
  const ski = await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false);
  const cert = await x509.X509CertificateGenerator.create({
    // A positive 16-byte serial (high bit clear).
    serialNumber: `${((crypto.randomBytes(1)[0] ?? 0) & 0x7f).toString(16).padStart(2, "0")}${crypto.randomBytes(15).toString("hex")}`,
    subject: name,
    issuer: name,
    notBefore,
    notAfter,
    signingAlgorithm: algorithm,
    publicKey: keys.publicKey,
    signingKey: keys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.cRLSign, true),
      ski,
      new x509.AuthorityKeyIdentifierExtension(ski.keyId, false),
    ],
  });
  return { cert: cert.toString("pem"), key: pem(await subtle.exportKey("pkcs8", keys.privateKey), "PRIVATE KEY") };
}

type Slot = "absent" | "file";

/** What is at one CA path: nothing, or a regular single-link file of this user; anything else refuses. */
function slot(file: string, uid: number): Slot {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return "absent";
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.uid !== uid) {
    const kind = st.isSymbolicLink() ? "a link" : !st.isFile() ? "not a regular file" : st.nlink !== 1 ? `a file with ${st.nlink} hard links` : "owned by another user";
    throw new CliError(`refusing to use the project proxy CA: ${file} is ${kind}. Remove it yourself, then run \`runfree\` again (a new CA is created).`);
  }
  return "file";
}

/** Creates `file` whole, never over an existing name (link(2) of a finished temp file). */
function createWhole(file: string, contents: string, mode: number): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try {
    fs.writeFileSync(fd, contents);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const dir = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}

/**
 * Makes sure this project has a usable proxy CA on the host; returns what it
 * did. Call with the project lifecycle lock held, before the proxy VM boots.
 */
export async function ensureProjectProxyCa(stateDir: string, deps: ProjectCaDeps = DEFAULT_DEPS): Promise<"kept" | "created"> {
  const paths = projectCaPaths(stateDir);
  // The folders: real folders under the state folder, never a link (created 0700 when missing).
  ensureSafeProjectDir(stateDir, path.dirname(paths.key), 0o700);
  ensureSafeProjectDir(stateDir, path.dirname(paths.cert), 0o700);
  const key = slot(paths.key, deps.uid);
  const cert = slot(paths.cert, deps.uid);
  if (key === "file" && cert === "file") {
    try {
      readProjectCa(stateDir, deps.uid);
      return "kept";
    } catch (error) {
      throw new CliError(`refusing to use the project proxy CA: ${(error as Error).message.replace(/^refusing to start the proxy VM: /, "")}. `
        + `Remove ${paths.cert} and ${paths.key}, then run \`runfree\` again (a new CA is created; running sessions keep the old one until they end).`);
    }
  }
  if (cert === "file") {
    throw new CliError(`refusing to use the project proxy CA: ${paths.cert} exists without its key ${paths.key}. Remove ${paths.cert}, then run \`runfree\` again (a new CA is created).`);
  }
  // Neither, or the key of a creation cut before its certificate: create both.
  const pair = await deps.generate();
  if (key === "file") fs.unlinkSync(paths.key);
  createWhole(paths.key, pair.key, 0o600);
  createWhole(paths.cert, pair.cert, 0o644);
  readProjectCa(stateDir, deps.uid);
  return "created";
}
