import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { childEnvironment } from "./support/child-environment.ts";

test("Deep isolates the shared npm toolchain and gives the serial lifecycle model its own runner", () => {
  const workflow = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8")) as {
    jobs: Record<string, { "runs-on": string; steps: Array<{ uses?: string; if?: string; run?: string }> }>;
  };
  const { deep, lifecycle } = workflow.jobs;
  assert.equal(lifecycle["runs-on"], "ubuntu-latest");
  assert.ok(lifecycle.steps.some(step => step.run?.includes('"--timeout", "1200"')));
  const setup = deep.steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(setup >= 0);
  assert.equal(deep.steps[setup + 1].if, "runner.environment == 'self-hosted'");
  assert.equal(deep.steps[setup + 1].run, "bash scripts/isolate-ci-node.sh");
});

test("self-hosted Deep steps keep nested npm working after replacement of the shared tool tree", { skip: process.platform === "win32" && "The recovery fixture runs POSIX Bash and /bin/sh" }, (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "pm-ci-node-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const shared = join(fixture, "shared");
  const bin = join(shared, "bin");
  const npmEntry = "../lib/node_modules/npm/bin/npm-cli.sh";
  const runnerTemp = join(fixture, "job");
  const githubPath = join(fixture, "path");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(shared, "lib", "node_modules", "npm", "bin"), { recursive: true });
  mkdirSync(runnerTemp);
  writeFileSync(join(bin, "node"), "#!/bin/sh\nprintf 'v22.23.5\\n'\n", { mode: 0o755 });
  writeFileSync(join(bin, npmEntry), "#!/bin/sh\ncase \"$1\" in --version) printf '10.9.9\\n';; run) shift; if [ \"$1\" = coverage ]; then npm run build:test; else printf 'nested build\\n'; fi;; esac\n", { mode: 0o755 });
  symlinkSync(npmEntry, join(bin, "npm"));
  const isolated = spawnSync("bash", [resolve("scripts/isolate-ci-node.sh")], {
    env: childEnvironment({ PATH: bin + delimiter + process.env.PATH, RUNNER_TEMP: runnerTemp, GITHUB_PATH: githubPath }), encoding: "utf8",
  });
  assert.equal(isolated.status, 0, isolated.stderr);
  const isolatedBin = readFileSync(githubPath, "utf8").trim();
  assert.equal(readlinkSync(join(isolatedBin, "npm")), npmEntry);
  rmSync(shared, { recursive: true });
  const sharedOnly = spawnSync("/bin/sh", ["-c", "npm run coverage"], { env: childEnvironment({ PATH: bin }), encoding: "utf8" });
  assert.equal(sharedOnly.status, 127);
  assert.match(sharedOnly.stderr, /npm: not found/);
  const nested = spawnSync("/bin/sh", ["-c", "npm run coverage"], { env: childEnvironment({ PATH: isolatedBin }), encoding: "utf8" });
  assert.equal(nested.status, 0, nested.stderr);
  assert.equal(nested.stdout.trim(), "nested build");
});
