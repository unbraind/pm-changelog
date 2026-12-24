/** Exercise CI Deep's workflow wiring and lifecycle runner in-process. */
import assert from "node:assert/strict";
import type { ExecFileSyncOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

import { runIfMain } from "../scripts/run-ci-lifecycle.ts";
import { gitFixtureDirectory } from "./git-fixture.ts";

const script = "scripts/run-ci-lifecycle.ts";
const moduleUrl = import.meta.resolve("../" + script);
const directArgv = [process.execPath, fileURLToPath(moduleUrl)];
const pm = "node_modules/@unbrained/pm-cli/dist/cli.js";
const models = [
  "test/cli-tracker-target.test.ts", "test/closure-status-roles.test.ts",
  "test/release-publication.test.ts", "test/release-ownership.test.ts",
];
const proofs = [
  "scripts/verify-release-lifecycles.ts", "scripts/prove-agent-contract-drift-revert.ts",
  "scripts/prove-itemless-pending-revert.ts", "scripts/prove-stable-review-revert.ts", "scripts/run-packed-acceptance.ts",
];
const validators = ["scripts/validate-release-corrections.ts", "scripts/validate-agent-contract-drift.ts"];
const commands = [
  ["npm", "ci", "--ignore-scripts"],
  ["npm", "run", "build"],
  ["npm", "run", "build:test"],
  ["npm", "run", "docstring"],
  [process.execPath, pm, "--path", ".agents/pm", "config", "set", "untrusted-linked-test-execution", "enabled"],
  [process.execPath, pm, "test", "pmc-release-corrections", "--run", "--only-last", "--progress", "--allow-untrusted-linked-tests", "--timeout", "1200"],
  [process.execPath, pm, "test", "pmc-milestone-status-roles", "--run", "--only-last", "--progress", "--allow-untrusted-linked-tests", "--timeout", "240"],
  [process.execPath, "--test", "--test-concurrency=2", ...models],
  ...proofs.map(proof => [process.execPath, proof]),
  ["npm", "run", "changelog:full"],
  ["npm", "run", "changelog:check"],
  ["git", "archive", "origin/main", ".agents/pm"],
  ["tar", "-xf", "-", "-C", "<public copy>"],
  ...validators.map(validator => [process.execPath, validator, "<public tracker>"]),
];

test("CI Deep invokes the checked-in runner after checkout and toolchain setup", () => {
  const document = parseDocument(readFileSync(".github/workflows/ci-deep.yml", "utf8"), { uniqueKeys: true });
  assert.deepEqual(document.errors, []);
  const { jobs: { lifecycle: { steps } } } = document.toJS() as {
    jobs: { lifecycle: { steps: { name: string; uses?: string; run?: string; with?: Record<string, unknown> }[] } };
  };
  const index = steps.findIndex(step => step.name === "Focused model and behavioral revert proofs without inherited credentials");
  assert.equal(steps[index]?.run, `node ${script}`);
  const setup = steps.slice(0, index);
  assert.ok(setup.some(step => step.uses?.startsWith("actions/checkout@")
    && step.with?.["persist-credentials"] === false && step.with?.["fetch-depth"] === 0));
  assert.ok(setup.some(step => step.uses?.startsWith("actions/setup-node@") && step.with?.["node-version"] === 26));
  assert.ok(setup.some(step => step.uses?.startsWith("oven-sh/setup-bun@")));
  for (const path of [script, "scripts/main-invocation.ts", "package.json", "package-lock.json", ".agents/pm", ...models, ...proofs, ...validators]) {
    assert.ok(existsSync(path), `required checkout path is missing: ${path}`);
  }
  assert.ok(existsSync(pm), "npm ci must install the pinned PM CLI before the linked tests run");
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  for (const source of [script, "scripts/verify-release-changelog-date.ts"]) {
    assert.ok(manifest.coverageGate.sources.includes(source), `coverage gate must measure ${source}`);
  }
});

test("importing the lifecycle runner does not execute job commands", () => {
  assert.equal(runIfMain([process.execPath, fileURLToPath(import.meta.url)], moduleUrl,
    () => assert.fail("ran a lifecycle command during import")), false);
});

test("the lifecycle runner preserves command order, isolation, archive access and cleanup", (t) => {
  const root = gitFixtureDirectory(t, "changelog-lifecycle-cleanup-");
  const childEnvKeys = [
    "PATH", "HOME", "NPM_CONFIG_USERCONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
    "GIT_CEILING_DIRECTORIES", "PM_AUTHOR", "DO_NOT_TRACK", "PM_TEST_DEPTH", "PM_TEST_TIME_SCALE",
  ].sort();
  const archive = Buffer.from("public tracker archive fixture");
  const failure = new Error("Controlled command failure");

  /** Exercise the real filesystem lifecycle at a single simulated command boundary. */
  function run(failAt: number, invalidEntry = false): boolean {
    let calls = 0;
    let copy = "";
    let source = "";
    const exec = (command: string, args: string[], options: ExecFileSyncOptions) => {
      const expected = commands[calls++];
      if (command === "tar") copy = args[3];
      const normalized = args.map(arg => arg === copy ? "<public copy>" : arg === source ? "<public tracker>" : arg);
      assert.deepEqual([command, ...normalized], expected);
      const env = options.env;
      assert.ok(env);
      assert.ok(Object.keys(env).sort().join() === childEnvKeys.join(), "only job environment variables may reach commands");
      assert.ok(env.HOME?.startsWith(join(root, "pm-lifecycle-ci-")) && existsSync(env.HOME));
      assert.ok(env.PATH === process.env.PATH && env.PM_TEST_DEPTH === process.env.PM_TEST_DEPTH
        && env.PM_TEST_TIME_SCALE === process.env.PM_TEST_TIME_SCALE);
      assert.ok(env.NPM_CONFIG_USERCONFIG === devNull && env.GIT_CONFIG_GLOBAL === devNull
        && env.GIT_CONFIG_NOSYSTEM === "1" && env.GIT_CEILING_DIRECTORIES === root
        && env.PM_AUTHOR === "codex-agent" && env.DO_NOT_TRACK === "1");
      if (calls === failAt) throw failure;
      if (command === "git") {
        assert.equal(options.maxBuffer, 64 * 1024 * 1024);
        return archive;
      }
      if (command === "tar") {
        assert.equal(options.input, archive);
        assert.ok(copy.startsWith(join(root, "pm-public-tracker-")));
        source = join(copy, ".agents/pm");
        mkdirSync(join(source, "tasks"), { recursive: true });
        writeFileSync(join(source, "tasks/item.toon"), "");
        if (invalidEntry) symlinkSync(root, join(source, "linked"), "junction");
        return Buffer.alloc(0);
      }

      assert.equal(options.stdio, "inherit");
      if (validators.includes(args[0])) {
        assert.equal(args[1], source);
        if (process.platform !== "win32") {
          assert.equal(statSync(source).mode & 0o777, 0o555);
          assert.equal(statSync(join(source, "tasks/item.toon")).mode & 0o777, 0o444);
        }
      }
      return Buffer.alloc(0);
    };
    const ran = runIfMain(directArgv, moduleUrl, exec, root);
    assert.equal(calls, commands.length);
    return ran;
  }

  assert.equal(run(0), true);
  assert.deepEqual(readdirSync(root), []);
  for (let failAt = 1; failAt <= commands.length; failAt++) {
    assert.throws(() => run(failAt), error => error === failure);
    assert.deepEqual(readdirSync(root), [], `temporary trees left after command ${failAt}`);
  }
  assert.throws(() => run(0, true), /Public tracker source must contain regular files only/);
  assert.deepEqual(readdirSync(root), []);
});
