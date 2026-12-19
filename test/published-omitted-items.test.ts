/** Regression coverage for GH #586: when a preserved published section does not
 * list an item the release window attributes to it, the omission must be
 * reported (receipt plus --explain hint) without changing the written Markdown,
 * the selection, or any exit code. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { PmClient, commitImportedItem, readSettings, runInit } from "@unbrained/pm-cli/sdk";
import { childEnvironment } from "./support/child-environment.ts";
import { decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import type { ChangelogSelectionReport } from "../src/types.ts";

/** Fixture commits carry an identity so CI runners without a global Git user can create them. */
function omissionFixtureEnvironment(): NodeJS.ProcessEnv {
  return { ...fixtureEnvironment(), ...fixtureGitIdentity };
}

const createdTime = "2021-11-30T10:00:00Z";
const listedClose = "2021-12-01T09:00:00Z";
const firstTagTime = "2021-12-02T10:00:00Z";
const closureMergeTime = "2021-12-02T20:00:00Z";
const secondTagTime = "2021-12-04T10:00:00Z";

const firstSection = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- Listed entry (listed-item)\n";
const secondSection = "## 2021.12.4 - 2021-12-04\n\n### Other\n\n- Pinned entry (pinned-item)\n";
const firstPublished = "# Changelog\n\n" + firstSection;
const secondPublished = "# Changelog\n\n" + secondSection + firstSection;
const regenerated = "# Changelog\n\n" + secondSection + firstSection;

/** One item the published section omits: completed inside the first window
 * while the tagged section does not list it. */
interface OmittedItem {
  readonly id: string;
  readonly title: string;
  readonly completedAt: string;
}

/** A closed item record in the caller-supplied JSON shape. */
function inputItem(id: string, title: string, completedAt: string, release?: string): Record<string, unknown> {
  return {
    id, title, status: "closed", type: "Task", priority: "2",
    created_at: createdTime, updated_at: completedAt, completed_at: completedAt,
    closed_at: completedAt, close_reason: "Implemented", ...(release && { release }),
  };
}

/** Tag two releases whose published sections list only some of the window's
 * items, so a full regeneration keeps the published bytes verbatim. */
function tagPublishedFixture(t: TestContext, cwd: string): void {
  const env = omissionFixtureEnvironment();
  const git = textGitFixture(cwd, env);
  initGitFixture(cwd, ["-b", "main"]);
  writeFileSync(join(cwd, "CHANGELOG.md"), firstPublished);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, firstTagTime, "Release 2021.12.2");
  git("tag", "v2021.12.2");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(cwd, "CHANGELOG.md"), secondPublished);
  git("add", "CHANGELOG.md");
  commitDatedFixture(cwd, env, secondTagTime, "Release 2021.12.4");
  git("tag", "v2021.12.4");
}

/**
 * Build the GH #586 state through the caller-supplied JSON surface: the time
 * window attributes each omitted item to the published release, and the
 * preserved published text does not list it.
 * @param t - The test context registering the fixture cleanup.
 */
function publishedOmissionFixture(t: TestContext, omitted: readonly OmittedItem[]) {
  const cwd = gitFixtureDirectory(t, "pm-omitted-input-");
  tagPublishedFixture(t, cwd);
  const items = [
    inputItem("listed-item", "Listed entry", listedClose),
    ...omitted.map(({ id, title, completedAt }) => inputItem(id, title, completedAt)),
    inputItem("pinned-item", "Pinned entry", "2021-12-01T19:00:00Z", "2021.12.4"),
  ];
  writeFileSync(join(cwd, "items.json"), JSON.stringify(items));
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--input=items.json", "--all-release-tags", "--mode=replace", "--respect-item-release", ...args],
  { cwd, env: childEnvironment(fixtureEnvironment()), encoding: "utf8" });
  return { cwd, output: join(cwd, "CHANGELOG.md"), cli };
}

const singleOmission = [{ id: "omitted-item", title: "Omitted entry", completedAt: "2021-12-01T18:00:00Z" }];
const omissionHint = /Hint: Published section "2021\.12\.2" omits item "omitted-item" the release window attributes to it; pin `release:` on the item to a later unpublished version or record it in a later release\./u;

test("a preserved published section reports the items it silently omits", async t => {
  const { output, cli } = publishedOmissionFixture(t, singleOmission);
  const write = cli("--json");
  assert.equal(write.status, 0, write.stderr);
  const summary = JSON.parse(write.stdout) as Record<string, unknown>;
  // Report-only: the receipt names the dropped item without altering the write.
  assert.deepEqual(summary.published_section_omitted_items, [{ version: "2021.12.2", ids: ["omitted-item"] }]);
  assert.equal("published_section_overrides" in summary, false);
  assert.match(write.stderr, /Warning: closed_item_omitted: "omitted-item" appears in no section because release "2021\.12\.2" keeps its published section/u);
  // The published sections stay verbatim and the dropped item lands nowhere.
  assert.equal(readFileSync(output, "utf8"), regenerated);
  assert.doesNotMatch(readFileSync(output, "utf8"), /Omitted entry/u);

  const explain = cli("--explain");
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stderr, omissionHint);
  assert.doesNotMatch(explain.stderr, /"listed-item"|"pinned-item"/u);

  const explained = JSON.parse(cli("--explain", "--json").stdout) as { selection_report: ChangelogSelectionReport };
  assert.ok(explained.selection_report.hints.some(hint => hint.includes('omits item "omitted-item"')
    && hint.includes("pin `release:` on the item to a later unpublished version or record it in a later release")),
  "the JSON selection report carries the same hint");

  // Report-only: the check verdict and exit code stay exactly as before.
  const check = cli("--check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /Changelog is up to date/u);
});

test("an explicit override receipt pairs the omission with its override row", async t => {
  const { cwd, output, cli } = publishedOmissionFixture(t, singleOmission);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    pmChangelog: { publishedSectionOverrides: { "2021.12.2": "v2021.12.2" } },
  }));
  const write = cli("--json");
  assert.equal(write.status, 0, write.stderr);
  const summary = JSON.parse(write.stdout) as Record<string, unknown>;
  const overrides = summary.published_section_overrides as { version: string }[];
  assert.deepEqual(overrides?.map(({ version }) => version), ["2021.12.2"]);
  assert.deepEqual(summary.published_section_omitted_items, [{ version: "2021.12.2", ids: ["omitted-item"] }]);
  assert.equal(readFileSync(output, "utf8"), regenerated);

  // A declared override makes the standalone stdout export preserve the published
  // blocks too, so its receipt reports the same omission.
  const stdoutRun = cli("--stdout", "--json");
  assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
  assert.deepEqual((JSON.parse(stdoutRun.stdout) as Record<string, unknown>).published_section_omitted_items,
    [{ version: "2021.12.2", ids: ["omitted-item"] }]);

  const documentRun = cli("--changelog-json", "--explain");
  assert.equal(documentRun.status, 0, documentRun.stderr);
  const document = JSON.parse(documentRun.stdout) as {
    published_section_omitted_items?: { version: string; ids: string[] }[];
    selection_report?: ChangelogSelectionReport;
  };
  assert.deepEqual(document.published_section_omitted_items, [{ version: "2021.12.2", ids: ["omitted-item"] }]);
  assert.ok(document.selection_report?.hints.some(hint => hint.includes('omits item "omitted-item"')),
    "the structured document pairs the receipt with the hint");
});

test("the hint bounds long id lists while the receipt keeps every id", async t => {
  const omitted = ["a", "b", "c", "d"].map((suffix, index) => ({
    id: `omitted-${suffix}`, title: `Omitted entry ${suffix}`, completedAt: `2021-12-01T1${index}:00:00Z`,
  }));
  const { output, cli } = publishedOmissionFixture(t, omitted);
  const write = cli("--json");
  assert.equal(write.status, 0, write.stderr);
  const summary = JSON.parse(write.stdout) as Record<string, unknown>;
  assert.deepEqual(summary.published_section_omitted_items,
    [{ version: "2021.12.2", ids: ["omitted-d", "omitted-c", "omitted-b", "omitted-a"] }]);
  const explain = cli("--explain");
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stderr, /Hint: Published section "2021\.12\.2" omits items "omitted-d", "omitted-c", "omitted-b", and 1 more the release window attributes to it/u);
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

/** Store a real pm import with an explicit creation time, closed on request. */
async function importItem(pmRoot: string, id: string, title: string, closed: boolean, closedAt?: string): Promise<void> {
  const settings = await readSettings(pmRoot);
  const closedFields = closed ? { closed_at: closedAt, completed_at: closedAt, close_reason: "Implemented" } : {};
  const outcome = await commitImportedItem({
    pmRoot, id, itemPath: join(pmRoot, "tasks", id + ".toon"), settings, author: "fixture",
    message: "Import fixture", conflictWarningPrefix: "fixture",
    document: {
      metadata: {
        id, title, description: "", type: "Task", status: closed ? "closed" : "open", tags: [], priority: 2,
        created_at: createdTime, updated_at: closedAt ?? createdTime, ...closedFields,
      },
      body: "",
    },
  });
  assert.equal(outcome.committed, true);
}

/**
 * Build the same shape in a real tracker: the closure is recorded inside the
 * first window but merged after its release tag, exactly like a closure PR
 * held behind the release gate. Single-version release notes then attribute
 * the item to the published release whose tagged section omits it.
 * @param t - The test context whose Date mock is enabled.
 */
async function trackerOmissionFixture(t: TestContext) {
  const cwd = gitFixtureDirectory(t, "pm-omitted-tracker-");
  const pmRoot = join(cwd, ".agents/pm");
  const env = omissionFixtureEnvironment();
  const git = textGitFixture(cwd, env);
  initGitFixture(cwd, ["-b", "main"]);
  await runInit("omitted", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  t.mock.timers.enable({ apis: ["Date"], now: new Date(createdTime) });
  await importItem(pmRoot, "listed-item", "Listed entry", true, listedClose);
  await importItem(pmRoot, "omitted-item", "Omitted entry", false);
  await importItem(pmRoot, "pinned-item", "Pinned entry", false);
  writeFileSync(join(cwd, "CHANGELOG.md"), firstPublished);
  git("add", ".agents/pm", "CHANGELOG.md");
  commitDatedFixture(cwd, env, firstTagTime, "Release 2021.12.2");
  git("tag", "v2021.12.2");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  t.mock.timers.setTime(Date.parse("2021-12-01T18:00:00Z"));
  const client = new PmClient({ pmRoot, author: "fixture", noExtensions: true });
  await client.commitItemMutations({
    transactionId: "close-omitted",
    mutations: [{ op: "finalize", id: "omitted-item",
      set: { status: "closed", closed_at: "2021-12-01T18:00:00Z", completed_at: "2021-12-01T18:00:00Z", close_reason: "Implemented" } }],
  });
  t.mock.timers.setTime(Date.parse("2021-12-01T19:00:00Z"));
  await client.commitItemMutations({
    transactionId: "close-pinned",
    mutations: [{ op: "finalize", id: "pinned-item",
      set: { status: "closed", closed_at: "2021-12-01T19:00:00Z", completed_at: "2021-12-01T19:00:00Z",
        close_reason: "Implemented", release: "2021.12.4" } }],
  });
  git("add", ".agents/pm");
  commitDatedFixture(cwd, env, closureMergeTime, "Merge the held closure PR");
  writeFileSync(join(cwd, "CHANGELOG.md"), secondPublished);
  git("add", ".agents/pm", "CHANGELOG.md");
  commitDatedFixture(cwd, env, secondTagTime, "Release 2021.12.4");
  git("tag", "v2021.12.4");
  t.mock.timers.reset();
  return { cwd, pmRoot, env };
}

test("hosted generate receipts report the omission like the CLI", async t => {
  const { cwd, pmRoot, env } = await trackerOmissionFixture(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    pmChangelog: { publishedSectionOverrides: { "2021.12.2": "v2021.12.2" } },
  }));
  installBuiltExtension(pmRoot, true);
  const host = (...args: string[]) => runNodeFixture([
    resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot, "--json",
    "changelog", "generate", "--release-version=2021.12.2", "--until-release-tag=v2021.12.2",
    "--date=2021-12-02", "--respect-item-release", ...args], cwd, env);
  const omission = [{ version: "2021.12.2", ids: ["omitted-item"] }];

  const generated = host("--explain-selection");
  assert.equal(generated.status, 0, generated.stderr);
  const receipt = decodeReport(generated.stdout, true) as Record<string, unknown>;
  assert.deepEqual(receipt.published_section_omitted_items, omission);
  const report = receipt.selection_report as ChangelogSelectionReport;
  assert.ok(report.hints.some(hint => hint.includes('omits item "omitted-item"')),
    "the hosted write receipt carries the hint");

  const previewed = host("--explain-selection", "--stdout");
  assert.equal(previewed.status, 0, previewed.stderr);
  const stdoutReceipt = decodeReport(previewed.stdout, true) as Record<string, unknown>;
  assert.deepEqual(stdoutReceipt.published_section_omitted_items, omission);
  assert.ok((stdoutReceipt.selection_report as ChangelogSelectionReport).hints.some(hint => hint.includes('omits item "omitted-item"')),
    "the hosted stdout receipt carries the hint");

  const structured = host("--explain-selection", "--changelog-json");
  assert.equal(structured.status, 0, structured.stderr);
  const document = decodeReport(structured.stdout, true) as {
    document?: { published_section_omitted_items?: { version: string; ids: string[] }[] };
    selection_report?: ChangelogSelectionReport;
  };
  assert.deepEqual(document.document?.published_section_omitted_items, omission);
  assert.ok(document.selection_report?.hints.some(hint => hint.includes('omits item "omitted-item"')),
    "the hosted structured document carries the hint");
});
