import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { buildProofArchive, copyInstalledProofExtension, packedInstallArgs, pinnedProofHost, proofPackFiles } from "../scripts/packed-proof-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { scratchDirectory } from "./support/scratch.ts";

test("the coverage gate requires a classification for every script before measuring", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-script-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** Write a package fixture and create its parent directories as needed. */
  const put = (file: string, contents: string): void => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  const manualScripts: Record<string, string> = { "scripts/manual.ts": "Inspects an operator-supplied export." };
  const config = {
    sources: ["src", "scripts/nested/release.ts"],
    tests: ["test/release.test.ts"],
    thresholds: { lines: 100, branches: 100, functions: 100 },
    manualScripts,
  };
  /** Run the standalone gate with the fixture's manifest and files. */
  const run = (coverageGate: Omit<typeof config, "manualScripts"> & {
    manualScripts?: Record<string, string>;
    acceptanceScripts?: Record<string, string>;
  } = config) => {
    put("package.json", JSON.stringify({ type: "module", coverageGate }));
    const result = spawnSync(process.execPath, ["scripts/coverage-gate.ts"], {
      cwd: root, encoding: "utf8", timeout: 15_000,
      env: childEnvironment({ ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined }),
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  put("src/main.ts", "export const prefix = 'release';\n");
  put("scripts/nested/release.ts", "import { prefix } from '../../src/main.ts'; console.log(prefix);\n");
  put("scripts/manual.ts", "throw new Error('manual tool should never run');\n");
  put("test/release.test.ts", `
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
test("release output", () => {
  const result = spawnSync(process.execPath, ["scripts/nested/release.ts"], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "release");
});
`);
  copyFileSync(resolve("scripts/coverage-gate.ts"), join(root, "scripts/coverage-gate.ts"));

  const passing = run();
  assert.equal(passing.status, 0, passing.output);
  assert.match(passing.output, /2 source file\(s\) reported/);

  put("scripts/nested/new-tool.ts", "console.log('unclassified');\n");
  const unclassified = run();
  assert.equal(unclassified.status, 1, unclassified.output);
  assert.match(unclassified.output, /unclassified script: scripts\/nested\/new-tool\.ts/);
  assert.equal(existsSync(join(root, "coverage/lcov.info")), false);
  const unloaded = run({ ...config, sources: [...config.sources, "scripts/nested/new-tool.ts"] });
  assert.equal(unloaded.status, 1, unloaded.output);
  assert.match(unloaded.output, /1 source file\(s\) never loaded/);
  assert.match(unloaded.output, /scripts\/nested\/new-tool\.ts/);
  rmSync(join(root, "scripts/nested/new-tool.ts"));

  const overlap = run({
    ...config,
    manualScripts: { ...manualScripts, ["scripts/nested/release.ts"]: "Conflicting classification." },
  });
  assert.equal(overlap.status, 1, overlap.output);
  assert.match(overlap.output, /measured and manual: scripts\/nested\/release\.ts/);

  const stale = run({ ...config, manualScripts: { ...manualScripts, ["scripts/deleted.ts"]: "Former manual command." } });
  assert.equal(stale.status, 1, stale.output);
  assert.match(stale.output, /missing manual script: scripts\/deleted\.ts/);

  const emptyReason = run({ ...config, manualScripts: { "scripts/manual.ts": " " } });
  assert.equal(emptyReason.status, 1, emptyReason.output);
  assert.match(emptyReason.output, /manual script needs a reason: scripts\/manual\.ts/);

  const noManualList = run({ ...config, manualScripts: undefined });
  assert.equal(noManualList.status, 1, noManualList.output);
  assert.match(noManualList.output, /unclassified script: scripts\/manual\.ts/);

  put("scripts/acceptance.ts", "throw new Error('acceptance runs separately');\n");
  const acceptanceScripts = { "scripts/acceptance.ts": "Runs in its dedicated CI job." };
  const acceptance = run({ ...config, acceptanceScripts });
  assert.equal(acceptance.status, 0, acceptance.output);
  assert.match(acceptance.output, /2 source file\(s\) reported/);

  const duplicate = run({ ...config, acceptanceScripts: { "scripts/manual.ts": "Repeated category." } });
  assert.equal(duplicate.status, 1, duplicate.output);
  assert.match(duplicate.output, /both manual and acceptance: scripts\/manual\.ts/);
});

test("the measured quality launchers pass valid files and propagate fleet gate refusals", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-script-quality-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  const input = join(root, "fixture.ts");
  const packageJson = join(root, "package.json");
  writeFileSync(packageJson, JSON.stringify({ type: "module", duplicationGate: { threshold: 0 } }));
  writeFileSync(input, "/** A fixture value. */\nexport const identity = 1;\n");

  /** Run an actual package launcher against the disposable source tree. */
  const run = (file: string, status: number, diagnostic?: RegExp): void => {
    assert.ok(manifest.coverageGate.sources.includes(file), `coverage gate must measure ${file}`);
    const result = spawnSync(process.execPath, [resolve(file)], {
      cwd: root, encoding: "utf8", env: childEnvironment(), timeout: 15_000,
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, status, output);
    if (diagnostic) assert.match(output, diagnostic);
  };
  run("scripts/lint.ts", 0);
  run("scripts/duplication-gate.ts", 0, /0% duplicated/);
  writeFileSync(input, "export const identity: any = 1;\n");
  run("scripts/lint.ts", 1, /Use a precise type/);
  writeFileSync(packageJson, JSON.stringify({ type: "module" }));
  run("scripts/duplication-gate.ts", 1, /has no `duplicationGate` block/);
});

test("the measured packed fixture installs and copies the archive built from its source", (t) => {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/packed-proof-fixture.ts"), "coverage gate must measure the packed fixture");
  const root = scratchDirectory(t, "pm-pack-proof-");
  const source = join(root, "source");
  const consumer = join(root, "consumer");
  const tracker = join(root, ".agents", "pm");
  mkdirSync(source);
  mkdirSync(consumer);
  const pinned = pinnedProofHost(process.cwd());
  writeFileSync(join(source, "package.json"), JSON.stringify({
    name: "pm-changelog", version: "1.0.0", files: ["dist"],
    scripts: { build: "node build.mjs" }, devDependencies: { "@unbrained/pm-cli": pinned },
  }));
  writeFileSync(join(source, "build.mjs"), `
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/result.txt", "built fixture");
`);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true }));
  /** Run local npm operations with no registry or user settings. */
  const run = (binary: string, args: string[], cwd: string): string => {
    const windows = process.platform === "win32";
    return execFileSync(windows ? `${binary}.cmd` : binary, args, {
      cwd, encoding: "utf8", shell: windows, timeout: 30_000,
      env: childEnvironment({ ...process.env, NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_USERCONFIG: devNull }),
    });
  };
  assert.equal(pinnedProofHost(source), pinned);
  const archive = buildProofArchive(run, source, root);
  assert.deepEqual(packedInstallArgs("npm", archive, pinned), ["install", "--ignore-scripts", archive, `@unbrained/pm-cli@${pinned}`]);
  assert.deepEqual(packedInstallArgs("bun", archive, pinned), ["add", "--ignore-scripts", archive, `@unbrained/pm-cli@${pinned}`]);
  run("npm", ["install", "--ignore-scripts", "--no-audit", archive], consumer);
  copyInstalledProofExtension(consumer, tracker);
  assert.equal(readFileSync(join(tracker, "extensions/pm-changelog/dist/result.txt"), "utf8"), "built fixture");
  assert.throws(() => proofPackFiles("{"), SyntaxError);
  assert.throws(() => buildProofArchive(() => "[]", source, root), /0 !== 1/);
});
