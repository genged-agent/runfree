// Vitest globalSetup: prebuild the subprocess entrypoints the spawn harnesses
// run, once per Vitest invocation. See `tests/support/prebuilt-entry.ts` for
// why, and for the constraints on where each bundle lives.
//
// Bun is the same bundler `pnpm build:bin` compiles the shipped binary with, so
// the bundles exercise the release compilation path more closely than tsx did.
// The Bun is the one `./bunw` provides (the version in `.bun-version`), never
// whatever Bun is on PATH. When `./bunw` cannot provide it (offline with an
// empty cache, say) this deletes any leftover bundles and returns: the
// harnesses fall back to tsx spawns, and correctness does not depend on Bun.

import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { TestProject } from "vitest/node";

import {
  CLI_BUNDLE_PATH,
  CREDENTIAL_WATCH_HARNESS_BUNDLE_PATH,
  CREDENTIAL_WATCH_HARNESS_ENTRY_SOURCE,
  PROXY_TEST_BINARY_PATH,
  PROXY_TEST_ENTRY_SOURCE,
  repoRoot,
  SESSION_ADMISSION_CRASH_BUNDLE_PATH,
  SESSION_ADMISSION_CRASH_ENTRY_SOURCE,
  SESSION_ADMISSION_MATRIX_BUNDLE_PATH,
  SESSION_ADMISSION_MATRIX_ENTRY_SOURCE,
} from "./prebuilt-entry.ts";

// The bundle entry is the real CLI module, not the `src/cli.ts` delegate,
// mirroring `scripts/build-bin.ts`.
const CLI_BUNDLE_ENTRY = path.join(repoRoot, "packages", "cli", "src", "cli.ts");

// `compile`: a standalone `bun build --compile` executable instead of a
// bundle for Node.
export type BundleSpec = Readonly<{ entry: string; outfile: string; external: readonly string[]; compile?: true }>;

// Fully bundled, mirroring the shipped binary. Workspace package exports
// point at TypeScript sources, so the CLI's dependencies cannot be
// externalized anyway.
const CLI_BUNDLE: BundleSpec = { entry: CLI_BUNDLE_ENTRY, outfile: CLI_BUNDLE_PATH, external: [] };

/** What the ordinary (non-Docker) suite spawns. */
export const UNIT_BUNDLES: readonly BundleSpec[] = [
  CLI_BUNDLE,
  // The proxy under test: the compiled Bun build (spec VM-T-7). Everything is
  // bundled, mockttp included, as in the shipped binary: the adapter binds
  // mockttp's internals through static imports, so there is one instance.
  { entry: PROXY_TEST_ENTRY_SOURCE, outfile: PROXY_TEST_BINARY_PATH, external: [], compile: true },
  // Each credential watcher cancellation case boots it twice (session parent
  // and watcher); through tsx that was most of the case's time.
  { entry: CREDENTIAL_WATCH_HARNESS_ENTRY_SOURCE, outfile: CREDENTIAL_WATCH_HARNESS_BUNDLE_PATH, external: [] },
];

/**
 * What the live runtime tranches spawn: the CLI (every `fixture.runfree` call)
 * and the two session-admission runners each tranche invokes per case. A live
 * run makes well over a hundred such spawns, so the ~1.5s tsx boot per spawn
 * was minutes of pure interpreter startup per `make test-runtime`.
 */
export const LIVE_BUNDLES: readonly BundleSpec[] = [
  CLI_BUNDLE,
  { entry: SESSION_ADMISSION_CRASH_ENTRY_SOURCE, outfile: SESSION_ADMISSION_CRASH_BUNDLE_PATH, external: [] },
  { entry: SESSION_ADMISSION_MATRIX_ENTRY_SOURCE, outfile: SESSION_ADMISSION_MATRIX_BUNDLE_PATH, external: [] },
];

const BUNW_PATH = path.join(repoRoot, "bunw");

export type BunResolution = Readonly<{ bun: string }> | Readonly<{ unavailable: string }>;

/** The declared Bun, through `bunw --print-bin-dir`; never the PATH Bun. */
export function resolveDeclaredBun(bunw: string = BUNW_PATH): BunResolution {
  const probe = childProcess.spawnSync(bunw, ["--print-bin-dir"], { encoding: "utf8" });
  const binDir = probe.stdout?.trim() ?? "";
  if (!probe.error && probe.status === 0 && binDir !== "") return { bun: path.join(binDir, "bun") };
  const firstLine = probe.stderr?.split("\n").find((line) => line.trim() !== "");
  return { unavailable: firstLine?.trim() ?? String(probe.error ?? `exit ${probe.status}`) };
}

function buildBundle(bun: string, spec: BundleSpec): void {
  const { entry, outfile, external } = spec;
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  // Build to a staging directory and rename into place: a concurrently
  // running Vitest invocation spawning the bundle must see the previous
  // complete file or the new one, never a partial write. A compiled binary
  // keeps its final basename while staged, because Bun embeds that name.
  const stagingDir = fs.mkdtempSync(`${outfile}.building-${process.pid}-`);
  const staging = path.join(stagingDir, path.basename(outfile));
  const result = childProcess.spawnSync(
    bun,
    [
      "build",
      entry,
      ...(spec.compile === true ? ["--compile"] : ["--target=node", "--packages=bundle"]),
      ...external.map((pattern) => `--external=${pattern}`),
      "--sourcemap=inline",
      `--outfile=${staging}`,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (result.error || result.status !== 0) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    // The declared Bun is present but cannot bundle the entry. Fail the run
    // instead of silently falling back: the release binary is built the same
    // way, so this is a real breakage worth surfacing here.
    throw new Error(
      `test bundle build failed for ${path.relative(repoRoot, entry)}:\n${result.stderr ?? String(result.error)}`,
    );
  }
  fs.renameSync(staging, outfile);
  fs.rmSync(stagingDir, { recursive: true, force: true });
}

export function buildAll(bundles: readonly BundleSpec[], bunw: string = BUNW_PATH): void {
  const resolution = resolveDeclaredBun(bunw);
  if ("unavailable" in resolution) {
    // Never leave a stale bundle behind for the harnesses to prefer over
    // current sources.
    for (const { outfile } of bundles) fs.rmSync(outfile, { force: true });
    process.stderr.write(
      `test bundles: ./bunw could not provide the declared Bun (${resolution.unavailable}); subprocess tests will spawn through tsx (slower)\n`,
    );
    return;
  }
  for (const spec of bundles) buildBundle(resolution.bun, spec);
}

const builtThisInvocation = new Set<string>();

/**
 * A globalSetup that builds one bundle list once per Vitest invocation.
 *
 * More than one project may declare the same setup (the bundles are built
 * once, not once per project), and the unit and live setups share the CLI
 * bundle: a second setup in the same invocation rebuilds only what its own
 * list adds.
 */
export function createBundleSetup(bundles: readonly BundleSpec[]): (project: TestProject) => void {
  return (project: TestProject): void => {
    buildOnce(bundles);
    // Watch mode: sources change between reruns, so rebuild before each one.
    project.onTestsRerun(async () => {
      for (const { outfile } of bundles) builtThisInvocation.delete(outfile);
      buildOnce(bundles);
    });
  };
}

function buildOnce(bundles: readonly BundleSpec[]): void {
  const pending = bundles.filter(({ outfile }) => !builtThisInvocation.has(outfile));
  if (pending.length === 0) return;
  buildAll(pending);
  for (const { outfile } of pending) builtThisInvocation.add(outfile);
}

export default createBundleSetup(UNIT_BUNDLES);
