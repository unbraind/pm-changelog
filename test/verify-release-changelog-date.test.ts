/** Exercise the shared verifier through pm-changelog's launcher and release hooks. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  auditHeadings, auditInvocations, resolveGenerator, runIfMain, trackedReleaseFiles,
} from "../scripts/verify-release-changelog-date.ts";
import { fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture } from "./git-fixture.ts";

const checkout = resolve(import.meta.dirname, "..");
const launcherUrl = import.meta.resolve("../scripts/verify-release-changelog-date.ts");
const launcherPath = fileURLToPath(launcherUrl);
const today = new Date().toISOString().slice(0, 10);

test("resolves pm-changelog's own built generator", () => {
  assert.deepEqual(resolveGenerator(checkout), { bin: process.execPath, lead: [join(checkout, "dist/cli.js")] });
});

test("the shared audit accepts this checkout's tracked manifest and workflows", () => {
  const sources = trackedReleaseFiles(checkout).map(file => ({ file, text: readFileSync(join(checkout, file), "utf8") }));
  assert.ok(sources.some(source => source.file === ".github/workflows/ci-deep.yml"));
  const { failures, notes } = auditInvocations(sources);
  assert.deepEqual(failures, []);
  assert.ok(notes.some(note => note.startsWith("ok - package.json:")));
});

test("a compliant own-generator hook does not cover an opaque Node entry", () => {
  const compliant = { file: "package.json", text: JSON.stringify({
    name: "pm-changelog",
    scripts: { "release:notes": "node dist/cli.js --release-version-from-package --date-from-version" },
  }) };
  assert.deepEqual(auditInvocations([compliant]).failures, []);
  const { failures } = auditInvocations([compliant, {
    file: ".github/workflows/release.yml",
    text: 'jobs:\n  release:\n    steps:\n      - run: node "$CHANGELOG_CLI" --release-version-from-package\n',
  }]);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /release_hook_unsupported_construct: opaque entry.*generator-only option --release-version-from-package/);
});

test("changing only the control heading's version suffix does not prove a date change", () => {
  const probe = "2026.1.2-2";
  const { failures } = auditHeadings(probe, today, flagged => ({
    ok: true,
    text: flagged ? `## ${probe} - 2026-01-02` : `## ${probe}-3 - 2026-01-02`,
  }));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /recognised form.*2026\.1\.2-2-3 - 2026-01-02/);
});

test("the launcher does not verify when imported by a different entry point", () => {
  assert.equal(runIfMain(["node", fileURLToPath(import.meta.url)], launcherUrl, "missing-root", today), false);
});

test("the built generator and launcher verify both date policies on an initialized zero-item tracker", (t) => {
  const root = gitFixtureDirectory(t, "verify-empty-changelog-");
  const pmRoot = join(root, ".agents/pm");
  const env = {
    ...fixtureEnvironment(), ...fixtureGitIdentity, HOME: root, PM_GLOBAL_PATH: join(root, "global"),
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", NPM_CONFIG_USERCONFIG: devNull,
  };
  const options = { cwd: root, env, encoding: "utf8" } as const;
  initGitFixture(root, ["--quiet"]);
  mkdirSync(join(root, "scripts"));
  const verifier = join("scripts", "verify-release-changelog-date.ts");
  copyFileSync(launcherPath, join(root, verifier));
  copyFileSync(join(checkout, "scripts/main-invocation.ts"), join(root, "scripts/main-invocation.ts"));
  symlinkSync(join(checkout, "dist"), join(root, "dist"), "junction");
  symlinkSync(join(checkout, "node_modules"), join(root, "node_modules"), "junction");
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "pm-changelog", type: "module",
    scripts: { release: "node dist/cli.js --pm-root .agents/pm --release-version-from-package --date-from-version" },
  }));
  execFileSync("git", ["add", "--", "package.json"], options);
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "Release tag fixture"], options);
  execFileSync("git", ["tag", "v2026.1.2"], options);

  /** Run the pinned PM CLI against only the scratch tracker. */
  const pm = (...args: string[]) => execFileSync(process.execPath, [
    "node_modules/@unbrained/pm-cli/dist/cli.js", "--pm-path", pmRoot, ...args,
  ], options);
  pm("init", "--defaults", "--agent-guidance", "skip", "--prefix", "fixture", "--json");
  assert.deepEqual(JSON.parse(pm("list", "--all", "--json")).items, []);

  const version = "2026.1.5";
  const pin = "2026-01-06";
  const common = ["dist/cli.js", "--pm-root", pmRoot, "--stdout", "--pm-bin", "./node_modules/.bin/pm",
    "--include-empty", "--release-version", version];
  for (const [policy, day] of [[["--date-from-version"], "2026-01-05"], [["--date-fallback", pin], pin]] as const) {
    const output = execFileSync(process.execPath, [...common, ...policy], options);
    assert.ok(output.includes(`\n## ${version} - ${day}\n\nNo changes.\n`), output);
  }

  const result = spawnSync(process.execPath, [verifier], options);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^ok - probing untagged releases (2026\.1\.[3-5]) and \1-2$/m);
  assert.match(result.stdout, /^ok - with the flag the heading is version-derived: ## 2026\.1\.([3-5])-2 - 2026-01-0\1$/m);

  const previousEnv = process.env;
  const previousExit = process.exitCode;
  const written: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => { written.push(chunk); return true; });
  try {
    process.env = env;
    assert.equal(runIfMain(["node", launcherPath], launcherUrl, root, "2026-01-03"), true);
    assert.equal(process.exitCode, 0);
    assert.ok(written.includes("ok - probing untagged releases 2026.1.4 and 2026.1.4-2\n"));
  } finally {
    process.env = previousEnv;
    process.exitCode = previousExit;
  }
});
