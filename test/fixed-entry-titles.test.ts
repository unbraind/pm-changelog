import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, runFiles, schemaAddField } from "@unbrained/pm-cli/sdk";
import { buildChangelogDocument, createChangelog, createChangelogSummary, PREVIOUS_RENDERING_VERSION, writeChangelog } from "../src/generator.ts";
import { resolveReleaseTagWindows } from "../src/release-context.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { trackerFixture } from "./support/tracker-fixture.ts";

const report = "The reader does not open a saved file";
const prTitle = 'Open saved files with "quoted" paths (including spaces)';
const date = "2026-12-02T00:00:00Z";
const generatedReason = `Closed on GitHub as completed on ${date}`;
const closingReason = `${generatedReason}; closing PR https://github.com/example/project/pull/42 (${JSON.stringify(prTitle)})`;
const fleetTitle = "Use own-tag headings for published changelog sections";
const fleetReason = `Delivered by #201 "${fleetTitle}" (merged as affad7f). Checks successful at the PR head fa67d67: CodeQL, codeql, test (22), test (26).`;

/** Store the same issue locator and lifecycle fields as the GitHub importer. */
async function fixedReport(t: TestContext, closeReason: string, githubCloseReason: string, withGit = true) {
  const { cwd, root } = await trackerFixture(t, "pm-fixed-title-", "example");
  for (const field of ["github_url", "github_close_reason"]) await schemaAddField(field, { type: "string" }, { pmRoot: root });
  const id = "example-issue";
  if (withGit) {
    initGitFixture(cwd, ["-b", "main"]);
    const env = { ...fixtureEnvironment(), ...fixtureGitIdentity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const git = textGitFixture(cwd, env);
    commitDatedFixture(cwd, env, "2026-12-01T00:00:00Z", "Start project");
    git("checkout", "-b", "repair");
    commitDatedFixture(cwd, env, date, prTitle);
    git("checkout", "main");
    git("merge", "--no-ff", "-m", "Merge pull request #42 from example/repair", "-m", `${prTitle}\n\nFixes #17`, "repair");
  }
  const pm = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  execFileSync(process.execPath, [pm, "--pm-path", root, "create", "--create-mode", "progressive",
    "--id", id, "--title", report, "--type", "Issue", "--status", "closed", "--completed-at", date,
    "--close-reason", closeReason, "--github-url", "https://github.com/example/project/issues/17",
    "--github-close-reason", githubCloseReason,
  ], { env: childEnvironment({ ...fixtureEnvironment(), PM_AUTHOR: "pm-github", PM_GLOBAL_PATH: join(cwd, "global") }), stdio: "pipe" });
  await runFiles(id, { add: ["src/reader.ts"] }, { path: root, author: "fixture" });
  const { items } = await listAllComplete({}, { pmRoot: root });
  assert.equal(items[0]?.github_url, "https://github.com/example/project/issues/17", JSON.stringify(items[0]));
  assert.equal(items[0]?.github_close_reason, githubCloseReason);
  assert.equal(items[0]?.author, "pm-github");
  return { cwd, items };
}

for (const scenario of [
  { name: "recorded closing PR ahead of fleet closure evidence", closeReason: fleetReason, githubCloseReason: closingReason, title: prTitle },
  { name: "fleet closing PR from the pm-jev #199 receipt", closeReason: fleetReason, githubCloseReason: generatedReason, title: fleetTitle },
  { name: "item title when close_reason is free-form", closeReason: "Verified the repair on all supported runtimes", githubCloseReason: generatedReason, title: report },
] as const) {
  test(`Fixed entry title uses ${scenario.name}`, async t => {
    const { cwd, items } = await fixedReport(t, scenario.closeReason, scenario.githubCloseReason);
    const options = { items, gitCwd: cwd, dependencyUpdates: false };
    const expected = `# Changelog\n\n## Unreleased\n\n### Fixed\n\n- ${scenario.title} (example-issue)\n`;
    assert.equal(createChangelog(options).markdown, expected);
    assert.equal(buildChangelogDocument(options).releases[0]?.sections[0]?.items[0]?.title, scenario.title);
    assert.equal(createChangelogSummary(options)[0]?.title, scenario.title);
  });
}

test("explicit --entry-from close_reason keeps the original closure bytes", async t => {
  const reason = closingReason.replace(JSON.stringify(prTitle), '"Repair saved-file loading"');
  const { cwd, items } = await fixedReport(t, reason, reason, false);
  const input = join(cwd, "items.json");
  writeFileSync(input, JSON.stringify(items));
  const output = execFileSync(process.execPath, [resolve("dist/cli.js"), "--input", input,
    "--stdout", "--entry-from", "close_reason", "--no-dependency-updates",
  ], { cwd, env: childEnvironment(fixtureEnvironment()) });
  assert.deepEqual(output, Buffer.from(`# Changelog\n\n## Unreleased\n\n### Fixed\n\n- ${reason} (example-issue)\n`));
});

test("a plain tracker can render a closing PR title from importer evidence", async t => {
  const { cwd, items } = await fixedReport(t, closingReason, closingReason, false);
  const options = { items, gitCwd: cwd };
  assert.match(createChangelog(options).markdown, /Open saved files with "quoted" paths/);
  await t.test("explicit title selection keeps the report title", () => {
    const explicit = { ...options, entryFrom: "title" as const };
    assert.equal(createChangelogSummary(explicit)[0]?.title, report);
    assert.match(createChangelog(explicit).markdown, new RegExp(report));
  });
  await t.test("an SDK pending window can omit the cutoff and pending flag", () => {
    const pending = { heading: "2.0.0", releaseTag: "v2.0.0" };
    assert.equal(createChangelogSummary({ ...options, releaseWindows: [pending] })[0]?.title, prTitle);
  });
  assert.match(createChangelog({ ...options, version: "2.0.0", conventional: true }).markdown,
    /### Bug Fixes\n\n- Open saved files/);
  assert.match(createChangelog({ ...options, version: "1.0.0", dependencyUntilRef: "v1.0.0" }).markdown, new RegExp(report));
  assert.match(createChangelog(options, undefined, "2026.12.13-2").markdown, new RegExp(report));

  const item = items[0]!;
  for (const fields of [
    { author: "fixture" },
    { github_link_only: true },
    { github_number: 999 },
    { github_url: "https://github.com/example/project/pull/42?from=/issues/17" },
    { github_url: "https://example.org/project/issues/17" },
    { github_url: undefined },
    { type: "Task", tags: ["fix"] },
    { tags: ["security"] },
    { status: "in_progress" },
  ]) {
    const control = { ...options, items: [{ ...item, ...fields }], includeStatuses: ["closed", "in_progress"] };
    assert.equal(createChangelog(control).markdown, createChangelog(control, undefined, PREVIOUS_RENDERING_VERSION).markdown);
  }
  for (const source of [
    generatedReason + "; linked PR https://github.com/example/project/pull/42 (\"Connected work\")",
    generatedReason + "; closing PR https://github.com/example/project/pull/42",
    closingReason.replace(JSON.stringify(prTitle), '"bad \\x escape"'),
    closingReason.replace(JSON.stringify(prTitle), '"  "'),
  ]) {
    const variant = { ...item, close_reason: source, github_close_reason: source };
    assert.equal(createChangelogSummary({ ...options, items: [variant] })[0]?.title, report);
  }
  const missing = { ...item, github_close_reason: undefined, close_reason: undefined };
  assert.equal(createChangelogSummary({ ...options, items: [missing] })[0]?.title, report);
  for (const reason of [
    closingReason,
    "GitHub issue #17 closed",
    `Verified. ${fleetReason}`,
    ` ${fleetReason}`,
    fleetReason.replace('" (merged', '". Then (merged'),
    fleetReason.replace("affad7f", "affad7"),
    fleetReason.replace("affad7f", "zffad7f"),
    fleetReason.replace("affad7f", "a".repeat(41)),
    fleetReason.replace(fleetTitle, "   "),
  ]) {
    const variant = { ...missing, close_reason: reason, resolution: fleetReason };
    assert.equal(createChangelogSummary({ ...options, items: [variant] })[0]?.title, report, reason);
  }
  const nestedTitle = { ...missing, close_reason: `Delivered by #42 "${prTitle}" (merged as ${"AB".repeat(20)})` };
  assert.equal(createChangelogSummary({ ...options, items: [nestedTitle] })[0]?.title, prTitle);
});

test("prepared Fixed entries can change while the tagged release keeps its exact bytes", async t => {
  const { cwd, items } = await fixedReport(t, closingReason, closingReason);
  const output = join(cwd, "CHANGELOG.md");
  const history = "## 2026.12.1\n\n### Fixed\n\n- Signed-off published wording.\n";
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  const git = textGitFixture(cwd, env);
  writeFileSync(output, "# Changelog\n\n" + history);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, date, "Publish previous release");
  git("tag", "v2026.12.1");
  const taggedItems = [{ ...items[0]!, release: "2026.12.1" }, { ...items[0]!, id: "example-new", release: "2026.12.3" }];
  const releaseWindows = resolveReleaseTagWindows({ cwd, pendingVersion: "2026.12.3" });
  const options = { items: taggedItems, output, gitCwd: cwd, releaseWindows, dependencyUpdates: false };
  const written = writeChangelog(options);
  assert.ok(written.markdown.endsWith(history), written.markdown);
  assert.match(written.markdown, /Open saved files with "quoted" paths .*\(example-new\)/);
  assert.equal(readFileSync(output, "utf8"), written.markdown);
  assert.equal(writeChangelog({ ...options, check: true }).changed, false);

  writeFileSync(output, written.markdown.replace("(example-new)", "(example-new) (recorded late, declared release v2026.12.1)"));
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, "2026-12-03T00:00:00Z", "Publish prepared notes");
  git("tag", "v2026.12.3");
  const input = join(cwd, "items.json");
  writeFileSync(input, JSON.stringify(taggedItems));
  const binary = resolve("dist/cli.js");
  /** Replay the same published release with the standalone release-notes flags. */
  const notes = (...format: string[]) => execFileSync(process.execPath, [binary, "--input", input,
    "--version", "2026.12.3", "--respect-item-release", "--since-previous-tag", "--until-release-tag",
    "--no-dependency-updates", ...format,
  ], { cwd, env: childEnvironment(env), encoding: "utf8" });
  for (const [format, expected] of [
    ["--stdout", /Open saved files with "quoted" paths .*\(example-new\)/],
    ["--changelog-json", /Open saved files with /],
    ["--summary", /Open saved files with "quoted" paths/],
  ] as const) {
    await t.test(`tagged notes retain the prepared wording in ${format}`, () => {
      assert.match(notes(format), expected);
    });
  }
});
