import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { PmCliError } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import extension from "../src/extension.ts";
import { regenerationClearsCheck } from "../src/generator.ts";
import { resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { activateChangelogFixture, decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { initializeInstalledReportTracker } from "./support/tracker-fixture.ts";

const title = "# Changelog\n\n";
const handwritten = "## [1.0.0]\n\nAn older hand-written section.  \nSecond line.\n\n~~~md\n### Dependencies\n~~~\n";
const itemless = "## 1.0.1 - 2026-10-02\n\n- Item-less release, preserved as shipped.  \n\n"
  + "### Manual **details**\n\nA hand-written subsection.\n\n### **Appendix**\n\nMore release history.\n";
const dependabot = "## 1.0.2 - 2026-10-03\n\n### Dependencies\n\n- Hand-edited dependency note.  \n";
const full = title + dependabot + "\n" + itemless + "\n" + handwritten;
const stale = full.replace(/Hand-edited dependency note\.|Item-less release, preserved as shipped\.|An older hand-written section\./g, "Changed after tagging.");
const subject = "chore(deps): bump example from 1.0.0 to 1.0.1 (#123)";

/** Build separate tag, committed base, worktree, and staging inputs in an owned fixture. */
async function fixture(t: TestContext, source = "CHANGELOG.md") {
  const cwd = gitFixtureDirectory(t, "pm-staged-history-");
  const scratch = gitFixtureDirectory(t, "pm-staged-destination-");
  const stage = join(scratch, "candidate.md");
  const history = join(cwd, source);
  mkdirSync(dirname(history), { recursive: true });
  const pmRoot = await initializeInstalledReportTracker(cwd, "staged");
  const vars = { ...fixtureEnvironment(), ...fixtureGitIdentity, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  initGitFixture(cwd, ["-b", "main"]);
  const git = textGitFixture(cwd, vars);
  git("add", ".agents/pm/settings.json");
  commitDatedFixture(cwd, vars, "2026-09-30T12:00:00Z", "Tracker baseline");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [index, [committed, message]] of [[title + handwritten, "Hand-written release"],
    [title + itemless + "\n" + handwritten, "Item-less release"], [full, subject]].entries()) {
    writeFileSync(history, committed);
    git("add", source);
    commitDatedFixture(cwd, vars, `2026-10-0${index + 1}T12:00:00Z`, message);
    git("tag", "--no-sign", `v1.0.${index}`);
  }
  writeFileSync(history, stale);
  git("add", source);
  commitDatedFixture(cwd, vars, "2026-10-04T12:00:00Z", "Edit already published Markdown");

  /** Use the installed package bin and the real tracker CLI entry. */
  const standalone = (...args: string[]) => runNodeFixture([resolve("dist/cli.js"), "--pm-root", pmRoot,
    "--pm-bin", resolve("node_modules/.bin/pm"), "--no-verify-remote-release-tags", ...args], cwd, vars);
  /** Run through the actual pm host and the installed extension distribution. */
  const hosted = (command: string, args: string[], json = false, runFrom = cwd) =>
    runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
      "--path", pmRoot, ...(json ? ["--json"] : []), "changelog", command, ...args], runFrom, vars);
  return { cwd, pmRoot, stage, history, standalone, hosted, git, vars };
}

/** Assert that a real command completed, returning its protocol payload. */
function success(result: ReturnType<typeof runNodeFixture>): string {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const windows = ["--all-release-tags", "--mode=replace", "--no-verify-remote-release-tags"];
const single = ["--release-version=1.0.2", "--since-previous-tag", "--until-release-tag"];

for (const command of ["standalone", "hosted"] as const) {
  test(`staged history preserves the three published sections through ${command} and a real copy`, async (t) => {
    const f = await fixture(t);
    const run = (...args: string[]) => command === "standalone"
      ? f.standalone(...windows, ...args)
      : f.hosted("generate", [...windows, ...args]);

    writeFileSync(f.stage, "# Seeded staging file\n\n## 1.0.0\n\nDiscard this.\n");
    success(run("--output", f.stage));
    assert.deepEqual(readFileSync(f.stage), Buffer.from(full));
    assert.equal(readFileSync(f.history, "utf8"), stale);
    const preamble = title + "### Dependencies\n\nChangelog preamble.\n\n";
    writeFileSync(f.history, preamble + stale.slice(title.length));
    const withoutDependencies = full.replace(/### Dependencies\n\n- Hand-edited dependency note\.  \n\n/u, "");
    success(run("--output", f.stage, "--mode=prepend", "--no-dependency-updates"));
    const prepended = preamble + withoutDependencies.slice(title.length);
    assert.deepEqual(readFileSync(f.stage), Buffer.from(prepended));
    const sdk = { items: [], gitCwd: f.cwd, changelogPath: f.history, dependencyUpdates: false,
      releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }), output: f.stage };
    const sourcePreview = writeChangelog({ ...sdk, mode: "prepend", checkPending: true });
    assert.equal(sourcePreview.markdown, prepended);
    assert.equal(sourcePreview.changed, false);
    const missingDestination = join(dirname(f.stage), "preview-only.md");
    assert.equal(writeChangelog({ ...sdk, output: missingDestination, checkPending: true }).action, "created");
    assert.equal(existsSync(missingDestination), false);
    const seed = "# Unrelated staging document\n\n## [0.9.9]\n\nDiscard.\n";
    writeFileSync(f.stage, seed);
    assert.equal(writeChangelog({ ...sdk, mode: "prepend" }).action, "inserted");
    writeFileSync(f.stage, seed);
    assert.equal(writeChangelog(sdk).action, "replaced");
    assert.ok(regenerationClearsCheck(seed, withoutDependencies, sdk));
    success(run("--output", f.stage, "--no-dependency-updates"));
    assert.deepEqual(readFileSync(f.stage), Buffer.from(withoutDependencies));
    success(run("--output", f.stage, "--no-dependency-updates", "--check-pending"));
    copyFileSync(f.stage, f.history);
    success(run("--no-dependency-updates", "--check-pending"));
    assert.equal(writeChangelog({ ...sdk, output: f.history, checkPending: true }).changed, false);
    success(run("--output", f.stage));
    success(run("--output", f.stage, "--check-pending"));
    copyFileSync(f.stage, f.history);
    success(run("--check-pending"));
    assert.deepEqual(readFileSync(f.history), Buffer.from(full));
    if (command === "standalone") {
      unlinkSync(f.history);
      writeFileSync(f.stage, "# Stale seed\n\n## 0.9.9\n\nDiscard.\n");
      success(run("--output", f.stage, "--mode=prepend"));
      assert.deepEqual(readFileSync(f.stage), Buffer.from(full));
    }
  });
}

test("staged history previews and JSON or TOON receipts use the tracked source", async (t) => {
  const { cwd, pmRoot, stage, history, hosted, standalone } = await fixture(t);
  const target = ["--output", stage];
  assert.equal(success(standalone(...windows, ...target, "--stdout")), full);
  const nested = join(cwd, "notes");
  mkdirSync(nested);
  for (const json of [true, false]) {
    const preview = success(hosted("generate", [...windows, ...target, "--check-preview"], json, nested));
    assert.equal((decodeReport(preview, json) as { changelog: string }).changelog, full);
    const exported = success(hosted("export", single, json, nested));
    assert.equal((decodeReport(exported, json) as { changelog: string }).changelog, title + dependabot + "\n");
  }

  success(hosted("export", [...single, "--format=json", ...target]));
  assert.equal(JSON.parse(readFileSync(stage, "utf8")).markdown, title + dependabot + "\n");
  success(hosted("export", [...single, ...target]));
  assert.equal(readFileSync(stage, "utf8"), title + dependabot + "\n");
  assert.equal(readFileSync(history, "utf8"), stale);
  const optedOut = success(hosted("export", [...single, "--no-dependency-updates"], true));
  const optedOutMarkdown = title + "## 1.0.2 - 2026-10-03\n\n";
  assert.equal((decodeReport(optedOut, true) as { changelog: string }).changelog, optedOutMarkdown);
  const { commands } = await activateChangelogFixture(extension);
  const sourceExport = await runRegisteredCommandForTest(commands, {
    command: "changelog export", pmRoot,
    options: { "release-version": "1.0.2", "until-release-tag": true, "no-dependency-updates": true },
  });
  assert.equal((sourceExport.result as { changelog: string }).changelog, optedOutMarkdown);
  const manual = success(hosted("export", ["--release-version=1.0.1", "--until-release-tag"], true));
  assert.equal((decodeReport(manual, true) as { changelog: string }).changelog, title + itemless + "\n");
  const document = JSON.parse(success(standalone(...single, ...target, "--changelog-json"))) as
    { releases: { dependencies: { subject: string }[] }[] };
  assert.equal(document.releases[0]?.dependencies[0]?.subject, subject);
  const result = JSON.parse(success(hosted("generate", [...single, ...target, "--changelog-json"], true))) as
    { document: typeof document };
  assert.deepEqual(result.document, document);
});

test("staged history accepts a repository-relative custom source and refuses a missing or invalid source before writing", async (t) => {
  const source = "notes/RELEASES.md";
  const { cwd, pmRoot, stage, history, hosted, standalone } = await fixture(t, source);
  const { commands } = await activateChangelogFixture(extension);
  for (const invalid of [undefined, "notes/missing.md", "absent/missing.md", "notes", ".", "..", "../missing.md"]) {
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: "changelog generate", pmRoot,
      options: { "all-release-tags": true, "no-verify-remote-release-tags": true,
        "history-path": invalid, output: stage },
    }), (error: unknown) => error instanceof PmCliError && error.context?.code === "MISSING_CHANGELOG_HISTORY");
    assert.equal(existsSync(stage), false);
  }

  const target = ["--output", stage];
  const options = [...windows, ...target];
  for (const command of [
    (extra: string[]) => standalone(...options, ...extra),
    (extra: string[]) => hosted("generate", [...options, ...extra], true),
    (extra: string[]) => hosted("export", [...single, ...target, ...extra], true),
  ]) {
    for (const invalid of [[], ["--history-path", "notes/missing.md"], ["--history-path", "absent/missing.md"],
      ["--history-path", "notes"], ["--history-path", "."], ["--history-path", "../missing.md"], ["--history-path", stage]]) {
      const result = command(invalid);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /MISSING_CHANGELOG_HISTORY|Cannot read changelog history/);
      assert.match(result.stderr, /--history-path/);
      assert.equal(existsSync(stage), false);
    }
  }

  const seeded = "# Unrelated stage seed\n\n## [0.9.9]\n\nRemove this staged content.\n";
  writeFileSync(stage, seeded);
  const check = standalone(...options, "--history-path=" + source, "--check", "--json");
  assert.equal(check.status, 1, check.stderr);
  assert.ok(check.stdout, check.stderr);
  const receipt = JSON.parse(check.stdout) as { regeneration_argv?: string[] };
  assert.ok(receipt.regeneration_argv?.includes("--history-path=" + source));
  assert.equal(readFileSync(stage, "utf8"), seeded);

  for (const run of [standalone, (...args: string[]) => hosted("generate", args, true, join(cwd, "notes"))]) {
    success(run(...options, "--history-path=" + source));
    assert.deepEqual(readFileSync(stage), Buffer.from(full));
  }
  const rejected = standalone(...options, "--history-path=missing.md");
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(readFileSync(stage), Buffer.from(full));
  assert.equal(readFileSync(history, "utf8"), stale);
});


test("staged history permits an in-place bootstrap through a directory alias", async (t) => {
  const { cwd, pmRoot, stage, standalone, git, vars } = await fixture(t, "notes/RELEASES.md");
  const alias = join(dirname(stage), "checkout");
  symlinkSync(cwd, alias, "junction");

  const output = join(alias, "CHANGELOG.md");
  const { commands } = await activateChangelogFixture(extension);
  const initial = await runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot,
    options: { "all-release-tags": true, "no-verify-remote-release-tags": true, output },
  });
  assert.equal((initial.result as { file: string }).file, output);
  success(standalone(...windows, "--output", output));
  assert.ok(existsSync(join(cwd, "CHANGELOG.md")));
  const refused = standalone(...windows, "--output", stage);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /MISSING_CHANGELOG_HISTORY/);

  await assert.rejects(runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot,
    options: { "all-release-tags": true, "no-verify-remote-release-tags": true, output: stage },
  }), (error: unknown) => error instanceof PmCliError && error.context?.code === "MISSING_CHANGELOG_HISTORY");
  assert.equal(existsSync(stage), false);

  success(standalone(...windows, "--pm-cwd", alias, "--output", stage, "--history-path=notes/RELEASES.md"));
  assert.deepEqual(readFileSync(stage), Buffer.from(full));

  copyFileSync(stage, join(cwd, "CHANGELOG.md"));
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, vars, "2026-10-05T12:00:00Z", "Record the canonical changelog");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const checked = await runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot,
    options: { "all-release-tags": true, "no-verify-remote-release-tags": true, "check-pending": true, output },
  });
  assert.equal((checked.result as { changed: boolean }).changed, false);
  assert.deepEqual(readFileSync(output), Buffer.from(full));
});

test("bounded staged history keeps only the selected published releases", async (t) => {
  const { cwd, stage, history } = await fixture(t);
  const options = { items: [], gitCwd: cwd, changelogPath: history, output: stage,
    releaseWindows: resolveReleaseTagWindows({ cwd, includeUnreleased: false }) };
  for (const bound of [{ limit: 1 }, { sinceVersion: "1.0.2" }]) {
    const written = writeChangelog({ ...options, ...bound });
    assert.match(written.markdown, /Hand-edited dependency note/);
    assert.doesNotMatch(written.markdown, /^## (?:\[1\.0\.0\]|1\.0\.1)/mu);
    assert.equal(writeChangelog({ ...options, ...bound, checkPending: true }).changed, false);
  }
  assert.equal(readFileSync(history, "utf8"), stale);
});

test("dependency opt-out keeps definitions used by retained published release text", async (t) => {
  const { cwd, stage, history, git, vars } = await fixture(t);
  const heading = "## 1.0.3 - 2026-10-05\n\n### Added\n\nRead [the guide][guide] and see ![the diagram][diagram].[^note]\n\n";
  const definitions = "[guide]: /guide\n[diagram]: /diagram.png\n\n[^note]: Retain this release footnote.\n";
  writeFileSync(history, title + heading + "### Dependencies\n\n- Bump a published dependency ([upgrade][guide]).\n\n" + definitions);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, vars, "2026-10-05T12:00:00Z", "Publish a release with references after dependency notes");
  git("tag", "--no-sign", "v1.0.3");

  const options = { items: [], gitCwd: cwd, changelogPath: history, output: stage,
    version: "1.0.3", dependencyUntilRef: "v1.0.3", dependencyUpdates: false };
  const rendered = writeChangelog(options);
  assert.doesNotMatch(rendered.markdown, /### Dependencies|Bump a published dependency/u);
  for (const definition of definitions.trim().split("\n").filter(Boolean)) assert.ok(rendered.markdown.includes(definition), definition);
  assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
});
