import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { parse } from "yaml";
import { childEnvironment } from "./support/child-environment.ts";

const isolateNode = "scripts/isolate-ci-node.ts";

test("Deep isolates the shared npm toolchain and gives the serial lifecycle model its own runner", () => {
  const workflow = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8")) as {
    jobs: Record<string, { "runs-on": string; steps: Array<{ uses?: string; if?: string; run?: string }> }>;
  };
  const { deep, lifecycle } = workflow.jobs;
  assert.equal(lifecycle["runs-on"], "ubuntu-latest");
  const setup = deep.steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(setup >= 0);
  assert.equal(deep.steps[setup + 1].if, "runner.environment == 'self-hosted'");
  assert.equal(deep.steps[setup + 1].run, `node ${isolateNode}`);
});

test("self-hosted Deep steps keep nested npm working after replacement of the shared tool tree", { skip: process.platform === "win32" && "The recovery fixture runs POSIX Bash and /bin/sh" }, (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "pm-ci-node-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const shared = join(fixture, "shared");
  const bin = join(shared, "bin");
  const npmEntry = "../lib/node_modules/npm/bin/npm-cli.sh";
  const runnerTemp = join(fixture, "job");
  const githubPath = join(fixture, "path");
  const preload = join(fixture, "selected-node.mjs");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(shared, "lib", "node_modules", "npm", "bin"), { recursive: true });
  mkdirSync(runnerTemp);
  writeFileSync(join(bin, "node"), "#!/bin/sh\nprintf 'v22.23.5\\n'\n", { mode: 0o755 });
  writeFileSync(join(bin, npmEntry), "#!/bin/sh\ncase \"$1\" in --version) printf '10.9.9\\n';; run) shift; if [ \"$1\" = coverage ]; then npm run build:test; else printf 'nested build\\n'; fi;; esac\n", { mode: 0o755 });
  symlinkSync(npmEntry, join(bin, "npm"));
  writeFileSync(preload, `process.execPath = ${JSON.stringify(join(bin, "node"))};\n`);
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, RUNNER_TEMP: runnerTemp, GITHUB_PATH: githubPath };
  /** Launch the isolation script with the selected fixture toolchain. */
  const run = (extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, resolve(isolateNode)], {
      env: childEnvironment({ ...env, ...extra }), encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(result.error);
    return result;
  };
  for (const key of ["RUNNER_TEMP", "GITHUB_PATH"]) {
    const missing = run({ [key]: "" });
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, new RegExp(`${key} is required`));
  }
  const unwritable = run({ GITHUB_PATH: runnerTemp });
  assert.equal(unwritable.status, 1, unwritable.stderr);
  assert.match(unwritable.stderr, /EISDIR/);
  assert.deepEqual(readdirSync(runnerTemp), []);

  const isolated = run();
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
