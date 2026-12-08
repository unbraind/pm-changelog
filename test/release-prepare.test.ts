import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCommand, scaledBudget } from "../scripts/acceptance-process.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const version = "2026.12.8-2";

/** Use the real npm hook and Git, replacing only the two child scripts with argument recorders. */
function fixture(t: TestContext, hasCommit = true) {
  const cwd = mkdtempSync(join(tmpdir(), "pm release prepare-"));
  t.after(() => removeGitFixture(cwd));
  initGitFixture(cwd);
  const scripts = join(cwd, "scripts");
  mkdirSync(scripts);
  copyFileSync("scripts/release-prepare.ts", join(scripts, "release-prepare.ts"));
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const pkg = { name: "release-prepare-fixture", type: "module", version: "1.0.0", scripts: { "release:prepare": manifest.scripts["release:prepare"] } };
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
process.exit(Number(process.env[step === "stamp" ? "STAMP_STATUS" : "ATTRIBUTE_STATUS"]));
`);
  }
  return {
    head,
    /** Invoke the same npm script name as the pinned reusable release workflow. */
    run: (stamp = 0, attribute = 0) => runCommand("npm", ["run", "release:prepare"], {
      cwd, timeoutMs: scaledBudget(30_000),
      env: { ...fixtureEnvironment(), PM_AUTHOR: "fixture", PM_TELEMETRY_SOURCE_CONTEXT: "fixture", STAMP_STATUS: String(stamp), ATTRIBUTE_STATUS: String(attribute) },
    }),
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
