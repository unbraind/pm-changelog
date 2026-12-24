/** Run CI Deep's focused lifecycle proofs with an isolated home and public tracker copy. */
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

import { isMainInvocation } from "./main-invocation.ts";

/** Synchronous command boundary used for the job commands and the archive transfer. */
type RunCommand = (binary: string, args: string[], options: ExecFileSyncOptions) => Buffer;

/** Change access recursively, refusing entries such as symlinks before following them. */
function setTrackerMode(directory: string, readOnly: boolean): void {
  chmodSync(directory, readOnly ? 0o555 : 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) setTrackerMode(path, readOnly);
    else if (entry.isFile()) chmodSync(path, readOnly ? 0o444 : 0o600);
    else throw new Error("Public tracker source must contain regular files only");
  }
}

/**
 * Run the lifecycle job from the repository root and reclaim both temporary trees.
 *
 * @param argv - The process arguments used to decide whether to run.
 * @param moduleUrl - The lifecycle script's module URL.
 * @param exec - Command runner used by the job.
 * @param scratchRoot - Parent directory for the two temporary trees.
 * @returns True when the lifecycle job ran.
 */
export function runIfMain(
  argv: readonly string[],
  moduleUrl: string,
  exec: RunCommand = execFileSync,
  scratchRoot = tmpdir(),
): boolean {
  if (!isMainInvocation(argv, moduleUrl)) return false;

  const lifecycleHome = mkdtempSync(join(scratchRoot, "pm-lifecycle-ci-"));
  const childEnv = {
    PATH: process.env.PATH,
    HOME: lifecycleHome,
    NPM_CONFIG_USERCONFIG: devNull,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: scratchRoot,
    PM_AUTHOR: "codex-agent",
    DO_NOT_TRACK: "1",
    PM_TEST_DEPTH: process.env.PM_TEST_DEPTH,
    PM_TEST_TIME_SCALE: process.env.PM_TEST_TIME_SCALE,
  };
  /** Run a foreground command with the job's isolated environment. */
  const run = (binary: string, args: string[]) => exec(binary, args, { env: childEnv, stdio: "inherit" });
  try {
    run("npm", ["ci", "--ignore-scripts"]);
    run("npm", ["run", "build"]);
    run("npm", ["run", "build:test"]);
    run("npm", ["run", "docstring"]);
    // https://github.com/unbraind/pm-cli/issues/1615
    // Remove when upstream trusts unchanged commands across refs.
    // Pinned CLI alias for testing.allow_untrusted_linked_tests; this checkout only.
    run(process.execPath, ["node_modules/@unbrained/pm-cli/dist/cli.js", "--path", ".agents/pm", "config", "set", "untrusted-linked-test-execution", "enabled"]);
    run(process.execPath, ["node_modules/@unbrained/pm-cli/dist/cli.js", "test", "pmc-release-corrections", "--run", "--only-last", "--progress", "--allow-untrusted-linked-tests", "--timeout", "1200"]);
    run(process.execPath, ["node_modules/@unbrained/pm-cli/dist/cli.js", "test", "pmc-milestone-status-roles", "--run", "--only-last", "--progress", "--allow-untrusted-linked-tests", "--timeout", "240"]);
    run(process.execPath, ["--test", "--test-concurrency=2", "test/cli-tracker-target.test.ts", "test/closure-status-roles.test.ts", "test/release-publication.test.ts", "test/release-ownership.test.ts"]);
    run(process.execPath, ["scripts/verify-release-lifecycles.ts"]);
    run(process.execPath, ["scripts/prove-agent-contract-drift-revert.ts"]);
    run(process.execPath, ["scripts/prove-itemless-pending-revert.ts"]);
    run(process.execPath, ["scripts/prove-stable-review-revert.ts"]);
    run(process.execPath, ["scripts/run-packed-acceptance.ts"]);
    run("npm", ["run", "changelog:full"]);
    run("npm", ["run", "changelog:check"]);

    const publicCopy = mkdtempSync(join(scratchRoot, "pm-public-tracker-"));
    const source = join(publicCopy, ".agents/pm");
    try {
      const archive = exec("git", ["archive", "origin/main", ".agents/pm"], { env: childEnv, maxBuffer: 64 * 1024 * 1024 });
      exec("tar", ["-xf", "-", "-C", publicCopy], { input: archive, env: childEnv });
      setTrackerMode(source, true);
      run(process.execPath, ["scripts/validate-release-corrections.ts", source]);
      run(process.execPath, ["scripts/validate-agent-contract-drift.ts", source]);
    } finally {
      try {
        if (existsSync(source)) setTrackerMode(source, false);
      } finally {
        rmSync(publicCopy, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(lifecycleHome, { recursive: true, force: true });
  }
  return true;
}

runIfMain(process.argv, import.meta.url);
