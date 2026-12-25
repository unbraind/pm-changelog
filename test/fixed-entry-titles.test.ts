import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, runFiles, schemaAddField } from "@unbrained/pm-cli/sdk";
import { buildChangelogDocument, createChangelog, createChangelogExport, createChangelogSummary, PREVIOUS_RENDERING_VERSION, writeChangelog, type RenderingVersion } from "../src/generator.ts";
import type { GenerateChangelogOptions, PmItem, WriteChangelogOptions } from "../src/types.ts";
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
  await t.test("a legacy importer receipt in close_reason supplies the PR title", () => {
    // Older importer runs left their receipt in close_reason and never wrote github_close_reason.
    for (const githubCloseReason of [undefined, ""]) {
      const legacy = { ...missing, close_reason: closingReason, github_close_reason: githubCloseReason };
      assert.equal(createChangelogSummary({ ...options, items: [legacy] })[0]?.title, prTitle);
    }
    for (const reason of [
      closingReason + " (verified)",
      closingReason.replace("; closing PR ", "; related PR "),
      `Quoted receipt: ${closingReason}`,
    ]) {
      const quoted = { ...missing, close_reason: reason };
      assert.equal(createChangelogSummary({ ...options, items: [quoted] })[0]?.title, report, reason);
    }
  });
  for (const reason of [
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

/** An imported report with its closing PR receipt, in a Git fixture ready to publish releases. */
async function taggedReport(t: TestContext) {
  const { cwd, items } = await fixedReport(t, closingReason, closingReason);
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  return { cwd, items, item: items[0]!, output: join(cwd, "CHANGELOG.md"), env, git: textGitFixture(cwd, env) };
}

/** Sorted titles of every visible entry in the structured document, the text
 * summary and the JSON summary. */
function replayedTitles(options: GenerateChangelogOptions): string[][] {
  const document = buildChangelogDocument(options).releases
    .flatMap(release => release.sections.flatMap(section => section.items.map(item => `${item.id}=${item.title}`)));
  return [document, createChangelogSummary(options, false).map(entry => `${entry.id}=${entry.title}`),
    createChangelogSummary(options, true).map(entry => `${entry.id}=${entry.title}`)].map(titles => titles.sort());
}

test("Fixed replay matches the published title and item id apart from presentation flags", async t => {
  const { cwd, item, output, env, git } = await taggedReport(t);
  const receipt = (title: string) => `${generatedReason}; closing PR https://github.com/example/project/pull/42 (${JSON.stringify(title)})`;
  const restore = "Restore";
  const quoting = `${restore} (example-new) lookups`;
  const release = "2026.12.1";
  const fixtureItems = [
    { ...item, release },
    { ...item, id: "example-new", release, github_close_reason: receipt(restore) },
    { ...item, id: "example-other", release, github_close_reason: receipt(quoting) },
    { ...item, id: "example-dup", release },
    { ...item, id: "example-gh", release, tags: ["gh:example/project#17"] },
    { ...item, id: "example-plain", release },
  ];
  // The release was prepared with linked ids, metadata, links and previews.
  // The quoted ID also forms a complete known prefix for example-new.
  const history = "## 2026.12.1\n\n### Fixed\n\n"
    + `- ${prTitle} ([example-issue](https://example.org/.agents/pm/issues/examples/example-issue.toon)) _type: Issue; status: closed_`
    + " [link](https://example.org/example-issue) — A saved file does not open (example-new)\n"
    + `- ${report} (example-new)\n- ${quoting} (example-other)\n- ${report} (example-dup)\n`
    + `- ${prTitle} ([#17](https://github.com/example/project/issues/17))\n- ${prTitle} (example-plain) _type: Issue_\n`;
  writeFileSync(output, "# Changelog\n\n" + history);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, "2026-12-03T00:00:00Z", "Publish the prepared release");
  git("tag", "v2026.12.1");
  const options: WriteChangelogOptions = { items: fixtureItems, output, gitCwd: cwd,
    releaseWindows: resolveReleaseTagWindows({ cwd }), dependencyUpdates: false };
  const expected = [`example-issue=${prTitle}`, `example-gh=${prTitle}`, `example-plain=${prTitle}`,
    `example-new=${restore}`, `example-other=${quoting}`, `example-dup=${report}`];
  for (const [name, presentation] of [
    ["plain ids", {}],
    ["linked ids, metadata, links and previews", { itemUrlBase: "https://example.org/.agents/pm", includeMetadata: true,
      bodyPreview: 40, includeLinks: true }],
  ] as const) {
    await t.test(`structured output keeps the published wording with ${name}`, () => {
      for (const titles of replayedTitles({ ...options, ...presentation })) assert.deepEqual(titles, [...expected].sort());
    });
  }
  await t.test("the Markdown keeps the published section byte for byte", () => {
    assert.ok(createChangelogExport(options).markdown.endsWith(history));
    assert.equal(writeChangelog({ ...options, check: true }).changed, false);
  });
});

test("Fixed replay compares the copy of the section that the publication plan selects", async t => {
  const { cwd, item, output, env, git } = await taggedReport(t);
  const own = `## 2026.12.1\n\n### Fixed\n\n- ${report} (example-issue)\n`;
  const corrected = own.replace(report, prTitle);
  const publish = (markdown: string, date: string, tag: string) => {
    writeFileSync(output, "# Changelog\n\n" + markdown);
    git("add", "CHANGELOG.md");
    commitDatedFixture(cwd, env, date, `Publish ${tag}`);
    git("tag", tag);
  };
  publish(own, "2026-12-01T00:00:00Z", "v2026.12.1");
  const later = "## 2026.12.3\n\n### Fixed\n\n- Signed-off later release (example-later)\n\n";
  // A newer release tag corrects the older section to the closing PR's wording.
  publish(later + corrected, "2026-12-03T00:00:00Z", "v2026.12.3");
  const released: PmItem[] = [{ ...item, release: "2026.12.1" },
    { ...item, id: "example-later", title: "Signed-off later release", author: "fixture", release: "2026.12.3", github_close_reason: undefined }];
  const options: WriteChangelogOptions = { items: released, output, gitCwd: cwd,
    releaseWindows: resolveReleaseTagWindows({ cwd }), dependencyUpdates: false };
  await t.test("a corrected section keeps its new wording in Markdown, JSON and both summaries", () => {
    assert.equal(createChangelogExport(options).markdown, "# Changelog\n\n" + later + corrected);
    for (const titles of replayedTitles(options)) {
      assert.deepEqual(titles, [`example-issue=${prTitle}`, "example-later=Signed-off later release"].sort());
    }
  });
  const newest = "## 2026.12.5\n\n### Fixed\n\n- Signed-off newest release (example-newest)\n\n";
  // A later release that drops the correction becomes the published copy again.
  publish(newest + later + own, "2026-12-05T00:00:00Z", "v2026.12.5");
  released.push({ ...item, id: "example-newest", title: "Signed-off newest release", author: "fixture", release: "2026.12.5" });
  options.releaseWindows = resolveReleaseTagWindows({ cwd });
  await t.test("the newest published copy decides every format alike", () => {
    assert.equal(createChangelogExport(options).markdown, "# Changelog\n\n" + newest + later + own);
    for (const titles of replayedTitles(options)) {
      assert.deepEqual(titles, [`example-issue=${report}`, "example-newest=Signed-off newest release", "example-later=Signed-off later release"].sort());
    }
  });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: { publishedSectionOverrides: { "2026.12.1": "v2026.12.3" } } }));
  await t.test("an override that selects the corrected tag agrees with the Markdown it restores", () => {
    assert.equal(createChangelogExport(options).markdown, "# Changelog\n\n" + newest + later + corrected);
    for (const titles of replayedTitles(options)) {
      assert.deepEqual(titles, [`example-issue=${prTitle}`, "example-newest=Signed-off newest release", "example-later=Signed-off later release"].sort());
    }
    writeChangelog(options);
    assert.equal(writeChangelog({ ...options, check: true }).changed, false);
  });
  await t.test("a tagged release without a published copy keeps the report wording in every format", () => {
    // The first commit predates the changelog, so no tag records that section.
    git("tag", "v2026.12.2", git("rev-list", "--max-parents=0", "HEAD").trim());
    released.push({ ...item, id: "example-orphan", release: "2026.12.2" });
    options.releaseWindows = resolveReleaseTagWindows({ cwd });
    const fresh = `## 2026.12.2 - 2026-12-01\n\n### Fixed\n\n- ${report} (example-orphan)\n`;
    assert.ok(createChangelogExport(options).markdown.endsWith(fresh));
    for (const titles of replayedTitles(options)) assert.ok(titles.includes(`example-orphan=${report}`), titles.join("\n"));
  });
  await t.test("a text summary without a usable plan keeps the tracker path", () => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: { publishedSectionOverrides: { "2026.12.1": "no-such-tag" } } }));
    assert.deepEqual(createChangelogSummary(options, false).map(entry => entry.version), ["2026.12.5", "2026.12.3", "2026.12.1", "2026.12.2"]);
    assert.deepEqual(createChangelogSummary(options, false).map(entry => entry.heading),
      ["2026.12.5 - 2026-12-05", "2026.12.3 - 2026-12-03", "2026.12.1 - 2026-12-01", "2026.12.2 - 2026-12-01"]);
    assert.throws(() => createChangelogSummary(options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
    assert.throws(() => buildChangelogDocument(options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
  });
});

/** Closed issues of one repository, with the pull request that each receipt names. */
function closedIssues(...rows: [id: string, number: number, reason: string][]): PmItem[] {
  return rows.map(([id, number, reason]) => ({ id, title: `Report ${number}`, type: "Issue", status: "closed", completed_at: date, closed_at: date,
    close_reason: reason, github_close_reason: reason, github_url: `https://github.com/example/project/issues/${number}`, author: "pm-github", files: [{ path: "src/reader.ts", scope: "project" }] }) as PmItem);
}
/** The receipt of an issue closed by the given pull request. */
const closedBy = (number: number, title: string) => `${generatedReason}; closing PR https://github.com/example/project/pull/${number} (${JSON.stringify(title)})`;
const itemUrlBase = "https://example.test/items";

for (const style of [{ name: "labels", options: {} }, { name: "links", options: { itemUrlBase, itemRefStyle: "toon" as const } }]) {
  test(`a pull request that closed several issues is listed once with every reference (${style.name})`, () => {
    const items = closedIssues(["example-a", 1, closedBy(42, prTitle)], ["example-b", 2, closedBy(42, prTitle)],
      ["example-c", 3, closedBy(43, prTitle)], ["example-d", 4, closedBy(42, prTitle)], ["example-e", 5, "Verified by hand"]);
    const options: GenerateChangelogOptions = { items, dependencyUpdates: false, ...style.options };
    const bullets = createChangelog(options).markdown.split("\n").filter(line => line.startsWith("- "));
    const ids = bullets.map(line => [...line.matchAll(/\(\[?(example-[a-e])/gu)].map(match => match[1]));
    assert.deepEqual(ids.map(row => row.sort()).sort(), [["example-a", "example-b", "example-d"], ["example-c"], ["example-e"]]);
    assert.equal(buildChangelogDocument(options).releases[0]!.sections[0]!.items.length, 5, "structured output keeps one row per item");
    assert.equal(createChangelog({ ...options, includeLinks: true, bodyPreview: 20 }).markdown.match(/^- /gmu)?.length, 3, "the options alone separate nothing");
    const described = items.map(item => ({ ...item, description: `Details of ${item.id}`, url: `https://example.test/${item.id}` }));
    for (const separate of [{ bodyPreview: 20 }, { includeLinks: true }]) {
      assert.equal(createChangelog({ ...options, items: described, ...separate }).markdown.match(/^- /gmu)?.length, 5, "entries with text of a single issue stay separate");
    }
  });

  for (const published of ["one entry", "separate entries"] as const) {
    test(`a released section keeps ${published} for the issues of one pull request (${style.name})`, async t => {
      const { cwd } = await trackerFixture(t, "pm-closed-once-", "example");
      const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
      initGitFixture(cwd, ["-b", "main"]);
      const git = textGitFixture(cwd, env);
      const items = closedIssues(["example-a", 1, closedBy(42, prTitle)], ["example-b", 2, closedBy(42, prTitle)]);
      const fresh = createChangelog({ items, dependencyUpdates: false, version: "1.0.0", date: "2026-12-03", ...style.options }).markdown;
      const entry = fresh.split("\n").find(line => line.startsWith("- "))!;
      const references = [...entry.matchAll(/ \(\[?example-[ab](?:\]\([^)]+\))?\)/gu)].map(match => match[0]);
      assert.equal(references.length, 2, entry);
      const title = entry.slice(0, entry.indexOf(references[0]!));
      const committed = published === "one entry" ? fresh : fresh.replace(entry, references.map(reference => title + reference).join("\n"));
      const outputPath = join(cwd, "CHANGELOG.md");
      writeFileSync(outputPath, committed);
      git("add", "CHANGELOG.md");
      commitDatedFixture(cwd, env, "2026-12-03T00:00:00Z", "Release 1.0.0");
      git("tag", "v1.0.0");
      const releaseWindows = resolveReleaseTagWindows({ cwd });
      const options: WriteChangelogOptions = { items, gitCwd: cwd, dependencyUpdates: false, releaseWindows, output: outputPath, mode: "replace", ...style.options };
      assert.equal(writeChangelog(options).changed, false);
      assert.equal(readFileSync(outputPath, "utf8"), committed);
    });
  }
}

test("a published title that ends in parentheses is not read as references of another title", async t => {
  const { cwd } = await trackerFixture(t, "pm-closed-parentheses-", "example");
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  initGitFixture(cwd, ["-b", "main"]);
  const git = textGitFixture(cwd, env);
  const reason = closedBy(42, "Open files");
  const items = closedIssues(["example-a", 1, reason], ["example-b", 2, reason]);
  const committed = "# Changelog\n\n## 1.0.0 - 2026-12-03\n\n### Fixed\n\n- Open files (now) (example-a)\n- Open files\n- Open files (example-b)\n";
  writeFileSync(join(cwd, "CHANGELOG.md"), committed);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, "2026-12-03T00:00:00Z", "Release 1.0.0");
  git("tag", "v1.0.0");
  const document = buildChangelogDocument({ items, gitCwd: cwd, dependencyUpdates: false, releaseWindows: resolveReleaseTagWindows({ cwd }) });
  const titles = document.releases.flatMap(release => release.sections.flatMap(section => section.items.map(item => [item.id, item.title])));
  assert.deepEqual(titles.sort(), [["example-a", "Report 1"], ["example-b", "Open files"]]);
});

test("equal pull request numbers and titles of different merges stay separate", () => {
  const receipt = (commit: string) => `Delivered by #42 "Fix tests" (merged as ${commit})`;
  const items = closedIssues(["example-a", 1, receipt("a1b2c3d")], ["example-b", 2, receipt("d4e5f60")], ["example-c", 3, receipt("A1B2C3D")]);
  const bullets = createChangelog({ items, dependencyUpdates: false }).markdown.split("\n").filter(line => line.startsWith("- "));
  assert.deepEqual(bullets.sort(), ["- Fix tests (example-a) (example-c)", "- Fix tests (example-b)"]);
});

test("the shared entry shows no metadata that only one of its issues has", () => {
  const [first, second, third] = closedIssues(["example-a", 1, closedBy(42, prTitle)], ["example-b", 2, closedBy(42, prTitle)], ["example-c", 3, closedBy(42, prTitle)]);
  const options: GenerateChangelogOptions = { items: [{ ...first!, priority: 1 }, { ...second!, priority: 2 }, { ...third!, priority: 1 }], dependencyUpdates: false };
  const count = (extra: Partial<GenerateChangelogOptions>) => createChangelog({ ...options, ...extra }).markdown.match(/^- /gmu)?.length;
  assert.equal(count({}), 1);
  assert.equal(count({ includeMetadata: true }), 2);
});

test("labels precede links when only some issues of a pull request have a GitHub reference", async t => {
  const { cwd } = await trackerFixture(t, "pm-closed-mixed-", "example");
  const items = closedIssues(["example-a", 1, closedBy(42, prTitle)], ["example-b", 2, closedBy(42, prTitle)], ["example-c", 3, closedBy(42, prTitle)])
    .map(item => item.id === "example-b" ? { ...item, tags: ["gh:example/project#2"] } : item);
  const options: GenerateChangelogOptions = { items, dependencyUpdates: false, itemRefStyle: "github" };
  const markdown = createChangelog(options).markdown;
  assert.match(markdown, /\(example-a\) \(example-c\) \(\[#2\]\(https:\/\/github\.com\/example\/project\/issues\/2\)\)$/mu);
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  initGitFixture(cwd, ["-b", "main"]);
  const git = textGitFixture(cwd, env);
  const outputPath = join(cwd, "CHANGELOG.md");
  writeFileSync(outputPath, createChangelog({ ...options, version: "1.0.0", date: "2026-12-03" }).markdown);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, "2026-12-03T00:00:00Z", "Release 1.0.0");
  git("tag", "v1.0.0");
  const result = writeChangelog({ ...options, gitCwd: cwd, releaseWindows: resolveReleaseTagWindows({ cwd }), output: outputPath, mode: "replace" });
  assert.equal(result.changed, false);
  assert.deepEqual(result.publishedSectionOmittedItems ?? [], [], "the check finds every reference of the shared entry");
});

test("an untagged section keeps the category rules of the 2026.12.22 contract", async t => {
  const item = { id: "example-a", title: "Read docs/security.md", type: "Task", status: "closed", completed_at: date, closed_at: date } as PmItem;
  const { cwd } = await trackerFixture(t, "pm-untagged-category-", "example");
  const heading = (version?: RenderingVersion) => {
    const output = join(cwd, `${version ?? "current"}.md`);
    writeChangelog({ items: [item], dependencyUpdates: false, version: "1.0.0", date: "2026-12-03", output, mode: "replace" }, version);
    return readFileSync(output, "utf8").match(/^### .+/mu)?.[0];
  };
  assert.equal(heading("2026.12.22"), heading());
  assert.notEqual(heading("2026.12.19"), heading());
});
