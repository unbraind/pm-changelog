/** Keep a job-local copy of the Node distribution selected by setup-node. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/** Read the selected executable's version with nested commands on the same PATH. */
function version(bin: string, command: "node" | "npm"): string {
  return execFileSync(join(bin, command), ["--version"], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) },
  }).trim();
}

const { RUNNER_TEMP, GITHUB_PATH } = process.env;
assert.ok(RUNNER_TEMP, "RUNNER_TEMP is required");
assert.ok(GITHUB_PATH, "GITHUB_PATH is required");
const source = dirname(process.execPath);
const node = version(source, "node");
const npm = version(source, "npm");
const runtime = mkdtempSync(join(RUNNER_TEMP, "pm-changelog-node."));
try {
  const distribution = join(runtime, "node");
  // npm's symlink resolves relative to the copied distribution.
  cpSync(dirname(source), distribution, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  const bin = join(distribution, "bin");
  assert.equal(version(bin, "node"), node);
  assert.equal(version(bin, "npm"), npm);
  appendFileSync(GITHUB_PATH, `${bin}\n`);
} catch (error) {
  rmSync(runtime, { recursive: true, force: true });
  throw error;
}
