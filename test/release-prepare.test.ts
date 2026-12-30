import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runCommand, scaledBudget } from "../scripts/acceptance-process.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const version = "2026.12.8-2";
const releasePrepare = "scripts/release-prepare.ts";

/** Use the real npm hook and Git, replacing only the two child scripts with argument recorders. */
function fixture(t: TestContext, hasCommit = true) {
  const cwd = mkdtempSync(join(tmpdir(), "pm release prepare-"));
  t.after(() => removeGitFixture(cwd));
  initGitFixture(cwd);
  const scripts = join(cwd, "scripts");
  mkdirSync(scripts);
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
    coverageGate: { sources: string[] };
  };
  assert.ok(manifest.coverageGate.sources.includes(releasePrepare), "coverage gate must measure release preparation");
  assert.equal(manifest.scripts["release:prepare"], `node ${releasePrepare}`);
  const pkg = {
    name: "release-prepare-fixture", type: "module", version: "1.0.0",
    scripts: { "release:prepare": `node "${resolve(releasePrepare)}"` },
  };
  const packagePath = join(cwd, "package.json");
  writeFileSync(packagePath, JSON.stringify(pkg));
  let head: string | undefined;
  if (hasCommit) {
    execFileSync("git", ["add", "package.json"], { cwd, env: fixtureEnvironment() });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "Release base"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
    head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: fixtureEnvironment(), encoding: "utf8" }).trim();
  }
  // The reusable workflow stamps the working package version before calling npm.
  writeFileSync(packagePath, JSON.stringify({ ...pkg, version }));
  const log = join(cwd, "steps.jsonl");
  for (const [file, step] of [["sync-version.ts", "stamp"], ["attribute-rendering-release.ts", "attribute"]]) {
    writeFileSync(join(scripts, file), `
import { appendFileSync } from "node:fs";
const step = ${JSON.stringify(step)};
appendFileSync("steps.jsonl", JSON.stringify({
  step, args: process.argv.slice(2), author: process.env.PM_AUTHOR, source: process.env.PM_TELEMETRY_SOURCE_CONTEXT
}) + "\\n");
const status = process.env[step === "stamp" ? "STAMP_STATUS" : "ATTRIBUTE_STATUS"];
if (status === "SIGTERM") process.kill(process.pid, "SIGTERM");
else process.exit(Number(status));
`);
  }
  return {
    head,
    /** Invoke the same npm script name as the pinned reusable release workflow. */
    run: (stamp: number | "SIGTERM" = 0, attribute = 0, extra: NodeJS.ProcessEnv = {}) => runCommand("npm", ["run", "release:prepare"], {
      cwd, timeoutMs: scaledBudget(30_000),
      env: { ...fixtureEnvironment(), PM_AUTHOR: "fixture", PM_TELEMETRY_SOURCE_CONTEXT: "fixture", STAMP_STATUS: String(stamp), ATTRIBUTE_STATUS: String(attribute), ...extra },
    }),
    packagePath,
    /** Set up a Node process whose child launcher is unavailable in this fixture. */
    brokenRuntime: () => {
      const preload = join(cwd, "missing-runtime.mjs");
      writeFileSync(preload, `process.execPath = ${JSON.stringify(join(cwd, "missing-node"))};\n`);
      return pathToFileURL(preload).href;
    },
    /** Read launch receipts in the exact order the children wrote them. */
    steps: (): unknown[] => readFileSync(log, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line)),
  };
}

const stamp = { step: "stamp", args: [version], author: "fixture", source: "fixture" };

test("npm release:prepare passes the stamped package version and full Git HEAD in step order", async (t) => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.head!, /^[a-f0-9]{40,64}$/);
  assert.deepEqual(f.steps(), [
    stamp,
    { step: "attribute", args: [version, f.head], author: "release-changelog", source: "automation" },
  ]);
});

test("npm release:prepare propagates step one failure without starting step two", async (t) => {
  const f = fixture(t);
  const result = await f.run(23);
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(f.steps(), [stamp]);
});

test("npm release:prepare propagates step two failure", async (t) => {
  const f = fixture(t);
  const result = await f.run(0, 29);
  assert.equal(result.status, 29, result.stderr);
  assert.deepEqual(f.steps(), [
    stamp,
    { step: "attribute", args: [version, f.head], author: "release-changelog", source: "automation" },
  ]);
});

test("npm release:prepare stops before attribution if Git cannot resolve HEAD", async (t) => {
  const f = fixture(t, false);
  const result = await f.run();
  assert.equal(result.status, 128, result.stderr);
  assert.deepEqual(f.steps(), [stamp]);
});

test("npm release:prepare refuses an invalid version and cannot proceed without its child runtime", async (t) => {
  const f = fixture(t);
  const result = await f.run(0, 0, { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${f.brokenRuntime()}`].filter(Boolean).join(" ") });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ENOENT/);
  const pkg = JSON.parse(readFileSync(f.packagePath, "utf8")) as Record<string, unknown>;
  writeFileSync(f.packagePath, JSON.stringify({ ...pkg, version: " " }));
  const invalid = await f.run();
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Release preparation requires a package version/);
});

test("npm release:prepare reports a signalled stamp as a failed release", {
  skip: process.platform === "win32" && "Windows terminates the child without a POSIX signal receipt",
}, async (t) => {
  const f = fixture(t);
  const result = await f.run("SIGTERM");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /subprocess terminated by SIGTERM/);
  assert.deepEqual(f.steps(), [stamp]);
});
