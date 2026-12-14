import { withTeardownSync } from "../src/teardown.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeLineEndings } from "../src/line-endings.ts";

/** Match authored LF seams while keeping the original checkout bytes for restoration. */
export function readProofSource(path: string) {
  const original = readFileSync(path);
  return { original, source: normalizeLineEndings(original.toString("utf8")) };
}

/** Restore and verify the bytes in the actual mutation workspace before cleanup. */
export function restoreProofSource(path: string, original: Buffer): string {
  writeFileSync(path, original);
  const restored = readFileSync(path);
  assert.ok(restored.equals(original), "Proof restoration changed the original file bytes");
  return createHash("sha256").update(restored).digest("hex");
}

/** Treat an absent optional Bun executable as a Node-only proof environment. */
export function proofHasBun(env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync("bun", ["--version"], { env, encoding: "utf8", timeout: 10_000 });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    assert.notEqual(env.PM_TEST_REQUIRE_BUN, "1", "This proof environment requires Bun");
    // A Bun exposed only as a .cmd shim cannot be launched without a shell, so
    // the proofs treat it as absent; say so instead of skipping silently.
    console.error("proof environment: Bun executable not found; running Node-only proofs (set PM_TEST_REQUIRE_BUN=1 to require Bun)");
    return false;
  }
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return true;
}

/** Keep OS launcher variables and isolate proof children from credentials and telemetry. */
export function proofEnvironment(home: string): NodeJS.ProcessEnv {
  // Git for Windows requires a regular file when GIT_CONFIG_GLOBAL is set.
  const gitConfig = join(home, "empty-gitconfig");
  writeFileSync(gitConfig, "");
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    PM_TEST_TIME_SCALE: process.env.PM_TEST_TIME_SCALE,
    PM_TEST_REQUIRE_BUN: process.env.PM_TEST_REQUIRE_BUN,
    npm_execpath: process.env.npm_execpath,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    NPM_CONFIG_USERCONFIG: devNull,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    DO_NOT_TRACK: "1",
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
  };
}

/** Resolve the shared installer cache root once, so every child interprets a
 * relative cache argument against the repository instead of its own cwd. */
export function resolveProofCache(value: string | undefined, fallback: string): string {
  return resolve(value ?? fallback);
}

/** Populate a disposable mutation workspace with selected source and test inputs. */
export function stageProofWorkspace(scratch: string, inputs: string[], tests: string[]): void {
  for (const input of inputs) cpSync(resolve(input), join(scratch, input), { recursive: true });
  symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
  mkdirSync(join(scratch, "test"));
  cpSync(resolve("test/support"), join(scratch, "test/support"), { recursive: true });
  for (const test of tests) cpSync(resolve("test", test), join(scratch, "test", test));
}

/** Prepare native tracker evidence for the drift proof without staging the full repository. */
export function stageDriftProofTracker(scratch: string): string {
  const root = join(scratch, ".agents/pm");
  mkdirSync(join(root, "issues"), { recursive: true });
  mkdirSync(join(root, "history"));
  cpSync(resolve(".agents/pm/settings.json"), join(root, "settings.json"));
  for (const id of ["pmc-total-item-order", "pmc-contract-changes", "pmc-stable-itemless-check", "pmc-no-empty-unreleased-337"]) {
    for (const file of [`issues/${id}.toon`, `history/${id}.jsonl`]) cpSync(resolve(".agents/pm", file), join(root, file));
  }
  return root;
}

/** Hash every regular file so a read-only proof can compare bytes and membership. */
export function proofFileManifest(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path.slice(root.length + 1)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    }).sort();
}

/** Run native control tests with the original isolated Git and telemetry settings. */
export function runEmptySectionProof(cwd: string, file: string) {
  return spawnSync(process.execPath, ["--test", "--test-concurrency=2", "--test-reporter=tap", file], {
    cwd, encoding: "utf8", timeout: 240000,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
  });
}

/** Run a synchronous proof in its own scratch directory and release it after its writers finish. */
export function withProofDirectory<T>(prefix: string, operation: (scratch: string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), prefix));
  return withTeardownSync(() => operation(scratch), () => rmSync(scratch, { recursive: true, force: true }));
}
