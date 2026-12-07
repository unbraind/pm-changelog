import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const cliPath = resolve("dist/cli.js");
const pmPath = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
const githubRepo = "https://github.com/example/project";
const packageFlags = ["--release-version-from-package", "--dependency-updates",
  "--item-url-base", `${githubRepo}/blob/main/.agents/pm`];
const replaceFlags = ["--mode", "replace", "--all-release-tags", ...packageFlags];

const updates = [
  {
    name: "single update gaining its version range and link",
    branch: "daily-release.yml",
    squash: "daily-release.yml from 2026.11.18 to 2026.11.22",
    previousPins: ["2026.11.18"],
    pins: ["2026.11.22"],
    number: 63,
  },
  {
    name: "single update gaining only its link",
    branch: "cross-spawn from 7.0.5 to 7.0.6",
    squash: "cross-spawn from 7.0.5 to 7.0.6",
    previousPins: ["7.0.5"],
    pins: ["7.0.6"],
    number: 64,
  },
  {
    name: "grouped update gaining its link",
    branch: "the codeql-action group with 2 updates",
    squash: "the codeql-action group with 2 updates",
    previousPins: ["4.31.5", "4.31.5"],
    pins: ["4.31.6", "4.31.6"],
    number: 65,
  },
] as const;

/** Build a tagged consumer with a tracker and a later PR that starts before the dependency squash. */
function consumerFixture(t: TestContext, version: string, previousPins: readonly string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "pm-dependabot-squash-"));
  t.after(() => removeGitFixture(cwd));
  const env: NodeJS.ProcessEnv = {
    ...fixtureEnvironment(), HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    PM_PATH: undefined, PM_ROOT: undefined,
    GIT_AUTHOR_DATE: "2026-11-25T12:00:00Z", GIT_COMMITTER_DATE: "2026-11-25T12:00:00Z",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), encoding: "utf8", stdio: "pipe" }).trim();
  const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
  const manifest = (next: string) => write("package.json", JSON.stringify({ version: next }));
  const readChangelog = () => readFileSync(join(cwd, "CHANGELOG.md"), "utf8");
  const cli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], { cwd, env: childEnvironment(env), encoding: "utf8" });
  initGitFixture(cwd, ["-b", "main"]);
  execFileSync(process.execPath, [pmPath, "init", "dep", "--defaults", "--agent-guidance", "skip", "--no-merge-fence"],
    { cwd, env: childEnvironment(env), stdio: "pipe" });

  manifest("2026.11.25");
  write("pins.json", JSON.stringify(previousPins) + "\n");
  git("add", ".agents/pm", "package.json", "pins.json", ".gitignore");
  git("commit", "-m", "chore(deps): bump published-fixture from 1 to 2");
  git("tag", "v2026.11.25");
  const released = cli(...replaceFlags);
  assert.equal(released.status, 0, released.stderr);
  const publishedBlock = readChangelog().slice("# Changelog\n\n".length);
  assert.match(publishedBlock, /^## 2026\.11\.25 - 2026-11-25\n\n### Dependencies\n\n- Bump published-fixture from 1 to 2\n$/u);
  git("add", "CHANGELOG.md");
  git("commit", "-m", "Record the generated first release");
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = "2026-11-26T12:00:00Z";
  if (version !== "2026.11.25") {
    manifest(version);
    git("add", "package.json");
    git("commit", "-m", "Set the next package version");
  }

  git("checkout", "-b", "later-pr");
  write("README.md", "Consumer documentation\n");
  git("add", "README.md");
  git("commit", "-m", "Update consumer documentation");
  git("checkout", "-b", "dependabot", "main");
  return { git, manifest, write, readChangelog, cli, publishedBlock };
}

for (const update of updates) {
  for (const window of [
    { name: "Unreleased", version: "2026.11.25", heading: "## Unreleased" },
    { name: "prepared release", version: "2026.11.26", heading: "## 2026.11.26" },
  ]) {
    test(`${update.name} under ${window.name}`, async (t) => {
      const fixture = consumerFixture(t, window.version, update.previousPins);
      const short = `- Bump ${update.branch}`;
      const completed = `- Bump ${update.squash} ([#${update.number}](${githubRepo}/pull/${update.number}))`;
      fixture.write("pins.json", JSON.stringify(update.pins) + "\n");
      fixture.git("add", "pins.json");
      fixture.git("commit", "-m", `chore(deps): bump ${update.branch}`);
      const generated = fixture.cli(...replaceFlags);
      assert.equal(generated.status, 0, generated.stderr);
      const committed = fixture.readChangelog();
      assert.ok(committed.includes(`${window.heading}\n\n### Dependencies\n\n${short}\n`), committed);
      fixture.git("add", "CHANGELOG.md");
      fixture.git("commit", "-m", "Record the dependency in the changelog");

      /** Verify both caller modes and the read-only plan on the current fixture ref. */
      async function verifyStage(stage: string, bullet: string, pending: boolean) {
        await t.test(stage, (stageTest) => {
          for (const flags of [[], ["--respect-item-release"]]) {
            const check = fixture.cli(...replaceFlags, "--check", ...flags);
            const mode = flags[0] ?? "default";
            stageTest.diagnostic(`${stage} (${mode}): exit ${check.status}${check.stderr.includes("pending_only") ? ", pending_only" : ""}`);
            assert.equal(check.status, 0, `${mode}\n${check.stderr}\n${check.stdout}`);
            assert.equal(check.stderr.includes("pending_only"), pending, mode);
          }
          const preview = fixture.cli(...replaceFlags, "--check-preview");
          assert.equal(preview.status, 0, preview.stderr);
          assert.ok(preview.stdout.includes(`${window.heading}\n\n### Dependencies\n\n${bullet}\n`), preview.stdout);
          assert.ok(preview.stdout.endsWith(fixture.publishedBlock), preview.stdout);
          assert.equal(fixture.readChangelog(), committed);
        });
      }

      await verifyStage("Dependabot PR before squash", short, false);
      fixture.git("checkout", "main");
      fixture.git("merge", "--squash", "dependabot");
      fixture.git("commit", "-m", `chore(deps): bump ${update.squash} (#${update.number})`);
      const main = fixture.git("rev-parse", "HEAD");
      await verifyStage("main after squash", completed, true);

      fixture.git("checkout", "later-pr");
      fixture.git("merge", "--no-ff", "--no-edit", "main");
      const integrated = fixture.git("rev-parse", "HEAD");
      assert.equal(fixture.git("rev-parse", "HEAD^2"), main);
      await verifyStage("later PR with main as second parent", completed, true);

      fixture.git("checkout", "--detach", "main");
      fixture.git("merge", "--no-ff", "--no-edit", "later-pr");
      fixture.git("update-ref", "refs/pull/66/merge", "HEAD");
      fixture.git("checkout", "--detach", "refs/pull/66/merge");
      assert.equal(fixture.git("rev-parse", "HEAD^1"), main);
      assert.equal(fixture.git("rev-parse", "HEAD^2"), integrated);
      assert.equal(fixture.git("rev-parse", "HEAD^{tree}"), fixture.git("rev-parse", `${integrated}^{tree}`));
      await verifyStage("CI merge ref with main as first parent", completed, true);

      fixture.git("checkout", "main");
      fixture.manifest("2026.11.26");
      const full = fixture.cli(...replaceFlags, "--respect-item-release");
      assert.equal(full.status, 0, full.stderr);
      const regenerated = fixture.readChangelog();
      assert.ok(regenerated.includes(`${completed}\n`), regenerated);
      assert.ok(regenerated.endsWith(fixture.publishedBlock), regenerated);
      fixture.git("add", "CHANGELOG.md", "package.json");
      fixture.git("commit", "-m", "Publish the dependency updates");
      fixture.git("tag", "v2026.11.26");
      const notes = fixture.cli("--stdout", "--since-previous-tag", "--until-release-tag",
        ...packageFlags, "--respect-item-release");
      assert.equal(notes.status, 0, notes.stderr);
      assert.ok(notes.stdout.includes(`### Dependencies\n\n${completed}\n`), notes.stdout);
    });
  }
}
