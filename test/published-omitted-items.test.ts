/** Regression coverage for GH #586: when a preserved published section does not
 * list an item the release window attributes to it, the omission must be
 * reported (receipt plus --explain hint) without changing the written Markdown,
 * the selection, or any exit code. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { PmCliError, PmClient, commitImportedItem, readSettings, runInit, runUpdate } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { childEnvironment } from "./support/child-environment.ts";
import { callerItemRecord } from "./support/caller-items.ts";
import { decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { buildChangelogDocument, ChangelogOmissionError, createChangelog, createChangelogSummary, resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import { activateChangelog } from "./support/manifest-activation.ts";
import { closedItemOmissionDiagnostic, closedItemOmissionTiers } from "../src/omission-check.ts";
import type { ChangelogSelectionReport, PmItem } from "../src/types.ts";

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
const inputItem = (id: string, title: string, completedAt: string, release?: string) =>
  callerItemRecord(createdTime, id, title, completedAt, release);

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
const omissionGroups = [{ version: "2021.12.2", ids: ["omitted-item"] }];
const omissionRemedy = "pin `release:` to the version the next release will publish, which takes effect once that version is prepared (a pending window or tag matches it)";
const omissionHint = /Hint: Published section "2021\.12\.2" omits item "omitted-item" the release window attributes to it; pin `release:` to the version the next release will publish, which takes effect once that version is prepared \(a pending window or tag matches it\)\./u;

type CliResult = { status: number | null; stdout: string; stderr: string };

/** Read the JSON write receipt and require one preserved-section omission group. */
function assertPreservedOmission(cli: (...args: string[]) => CliResult, ids: readonly string[]) {
  const write = cli("--json");
  assert.equal(write.status, 0, write.stderr);
  const summary = JSON.parse(write.stdout) as Record<string, unknown>;
  assert.deepEqual(summary.published_section_omitted_items, [{ version: "2021.12.2", ids: [...ids] }]);
  return { write, summary };
}

/** Read the explained structured document from the standalone CLI. */
function explainedDocument(cli: (...args: string[]) => CliResult) {
  const run = cli("--changelog-json", "--explain");
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as {
    published_section_omitted_items?: { version: string; ids: string[] }[];
    published_section_overrides?: unknown;
    selection_report?: ChangelogSelectionReport;
  };
}

/** Commit a tagged release and point origin/main at it. */
function seedOriginRelease(
  cwd: string, git: (...args: string[]) => string, env: NodeJS.ProcessEnv, when: string, subject: string, tag: string,
): void {
  git("add", ".agents/pm", "CHANGELOG.md");
  commitDatedFixture(cwd, env, when, subject);
  git("tag", tag);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

/** Run the JSON CLI and require both preserved releases to name the same omitted id. */
function assertCliOmitsBoth(cli: (...args: string[]) => CliResult, id: string): void {
  const write = cli("--json");
  assert.equal(write.status, 0, write.stderr);
  assertOmittedFromBoth(JSON.parse(write.stdout) as { published_section_omitted_items?: { version: string; ids: string[] }[]; warnings?: string[] }, id);
}

/** Require both preserved releases to name the same omitted id, with one legacy warning. */
function assertOmittedFromBoth(
  summary: { published_section_omitted_items?: { version: string; ids: string[] }[]; warnings?: string[] }, id: string,
): void {
  const byVersion = new Map(summary.published_section_omitted_items?.map(group => [group.version, [...group.ids]]));
  assert.deepEqual(byVersion.get("2021.12.2"), [id]);
  assert.deepEqual(byVersion.get("2021.12.4"), [id]);
  assert.equal(summary.warnings?.filter(warning => warning.includes(JSON.stringify(id))).length, 1);
}

/** Install the built extension over a declared source for the first published section. */
function installFirstSectionOverride(cwd: string, pmRoot: string): void {
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    pmChangelog: { publishedSectionOverrides: { "2021.12.2": "v2021.12.2" } },
  }));
  installBuiltExtension(pmRoot, true);
}

test("a preserved published section reports the items it silently omits", async t => {
  const { output, cli } = publishedOmissionFixture(t, singleOmission);
  const { write, summary } = assertPreservedOmission(cli, ["omitted-item"]);
  // Report-only: the receipt names the dropped item without altering the write.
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
    && hint.includes(omissionRemedy)),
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
  const { summary } = assertPreservedOmission(cli, ["omitted-item"]);
  const overrides = summary.published_section_overrides as { version: string }[];
  assert.deepEqual(overrides?.map(({ version }) => version), ["2021.12.2"]);
  assert.equal(readFileSync(output, "utf8"), regenerated);

  // A declared override makes the standalone stdout export preserve the published
  // blocks too, so its receipt reports the same omission.
  const stdoutRun = cli("--stdout", "--json");
  assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
  assert.deepEqual((JSON.parse(stdoutRun.stdout) as Record<string, unknown>).published_section_omitted_items,
    [{ version: "2021.12.2", ids: ["omitted-item"] }]);

  const document = explainedDocument(cli);
  assert.deepEqual(document.published_section_omitted_items, omissionGroups);
  assert.ok(document.selection_report?.hints.some(hint => hint.includes('omits item "omitted-item"')),
    "the structured document pairs the receipt with the hint");
});

test("a corpus without duplicate ids keeps its warnings and receipt", async t => {
  const omitted = ["a", "b", "c", "d"].map((suffix, index) => ({
    id: `omitted-${suffix}`, title: `Omitted entry ${suffix}`, completedAt: `2021-12-01T1${index}:00:00Z`,
  }));
  const { cwd, output, cli } = publishedOmissionFixture(t, omitted);
  // Distinct ids have one record each, so the duplicate-record rule (GH #588)
  // must leave their warnings byte-identical; these are the exact rows the
  // last-visited-record rule already produced.
  const expectedWarnings = ["d", "c", "b", "a"].map(suffix =>
    `closed_item_omitted: "omitted-${suffix}" appears in no section because release "2021.12.2" keeps its published section. Check its release assignment.`);
  const ids = ["omitted-d", "omitted-c", "omitted-b", "omitted-a"];
  const { summary } = assertPreservedOmission(cli, ids);
  assert.deepEqual(summary.warnings, expectedWarnings);
  const explain = cli("--explain");
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stderr, /Hint: Published section "2021\.12\.2" omits items "omitted-d", "omitted-c", "omitted-b", and 1 more the release window attributes to it/u);
  const sdk = writeChangelog({ ...fixtureOptions(cwd, output), check: true });
  assert.deepEqual(sdk.warnings, expectedWarnings);
  assert.deepEqual(sdk.publishedSectionOmittedItems,
    [{ version: "2021.12.2", ids }]);
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

/** Store one tracker row, closing it only when a completion time is supplied. */
async function storeTrackerRow(pmRoot: string, id: string, title: string, completedAt?: string, tags: string[] = []): Promise<void> {
  const settings = await readSettings(pmRoot);
  const completion = completedAt ? { closed_at: completedAt, completed_at: completedAt, close_reason: "Done" } : {};
  const outcome = await commitImportedItem({
    pmRoot, id, settings, author: "fixture", message: "Store omission row", conflictWarningPrefix: "omitted-row",
    itemPath: join(pmRoot, "tasks", `${id}.toon`),
    document: { body: "", metadata: {
      id, title, description: "Omission fixture", type: "Task", priority: 2, tags,
      status: completedAt ? "closed" : "open",
      created_at: createdTime, updated_at: completedAt ?? createdTime, ...completion,
    } },
  });
  assert.equal(outcome.committed, true, id);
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
  await storeTrackerRow(pmRoot, "listed-item", "Listed entry", listedClose);
  await storeTrackerRow(pmRoot, "omitted-item", "Omitted entry");
  await storeTrackerRow(pmRoot, "pinned-item", "Pinned entry");
  writeFileSync(join(cwd, "CHANGELOG.md"), firstPublished);
  seedOriginRelease(cwd, git, env, firstTagTime, "Release 2021.12.2", "v2021.12.2");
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
  installFirstSectionOverride(cwd, pmRoot);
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
  assert.ok(document.selection_report?.hints.some(hint => hint.includes('omits item "omitted-item"') && hint.includes(omissionRemedy)),
    "the hosted structured document carries the hint");
});

/** Generation options shared by the JSON fixture's SDK projections. */
function fixtureOptions(cwd: string, output: string) {
  const items = JSON.parse(readFileSync(join(cwd, "items.json"), "utf8")) as PmItem[];
  return {
    items, gitCwd: cwd, output, respectItemRelease: true, mode: "replace" as const,
    releaseWindows: resolveReleaseTagWindows({ cwd }),
  };
}

test("changelog-json reports omissions without a published-section override", async t => {
  const { cwd, output, cli } = publishedOmissionFixture(t, singleOmission);
  const plain = cli("--changelog-json");
  assert.equal(plain.status, 0, plain.stderr);
  const plainDocument = JSON.parse(plain.stdout) as { published_section_omitted_items?: unknown; published_section_overrides?: unknown };
  assert.equal(plainDocument.published_section_overrides, undefined);
  assert.deepEqual(plainDocument.published_section_omitted_items, omissionGroups);
  const document = explainedDocument(cli);
  assert.equal(document.published_section_overrides, undefined);
  assert.deepEqual(document.published_section_omitted_items, omissionGroups);
  assert.ok(document.selection_report?.hints.some(hint => hint.includes(omissionRemedy)));
  const options = fixtureOptions(cwd, output);
  assert.deepEqual(buildChangelogDocument(options).published_section_omitted_items, omissionGroups);
  const sdk = writeChangelog({ ...options, check: true });
  assert.equal(sdk.changed, false);
  assert.equal(sdk.markdown, regenerated);
  assert.deepEqual(sdk.publishedSectionOmittedItems, omissionGroups);
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

test("fail-on-omitted receipts keep the grouped ids and the previous exit code", async t => {
  const { cwd, output, cli } = publishedOmissionFixture(t, singleOmission);
  const before = readFileSync(output, "utf8");
  const failed = cli("--check", "--fail-on-omitted", "--json", "--no-verify-remote-release-tags");
  assert.equal(failed.status, 1, failed.stderr);
  const receipt = JSON.parse(failed.stderr) as { code: string; exit_code: number; published_section_omitted_items?: unknown; warnings?: string[] };
  assert.equal(receipt.code, "closed_item_omitted");
  assert.equal(receipt.exit_code, 1);
  assert.deepEqual(receipt.published_section_omitted_items, omissionGroups);
  assert.ok(receipt.warnings?.some(warning => warning.includes("omitted-item")));
  assert.equal(readFileSync(output, "utf8"), before);
  const options = { ...fixtureOptions(cwd, output), check: true, failOnOmitted: true };
  for (const generate of [writeChangelog, createChangelog]) {
    assert.throws(() => generate(options), (error: unknown) => {
      assert.ok(error instanceof ChangelogOmissionError);
      assert.equal(error.receipt.exit_code, 1);
      assert.deepEqual(error.receipt.published_section_omitted_items, omissionGroups);
      return true;
    });
  }
  assert.equal(readFileSync(output, "utf8"), before);
});

test("one item omitted from two preserved releases stays in both receipt rows", async t => {
  const { cwd, cli } = publishedOmissionFixture(t, []);
  const items = [
    inputItem("listed-item", "Listed entry", listedClose),
    inputItem("shared-item", "First omitted occurrence", "2021-12-01T18:00:00Z", "2021.12.2"),
    inputItem("shared-item", "Duplicate spelling in the same release", "2021-12-01T18:30:00Z", "v2021.12.2"),
    inputItem("shared-item", "Second omitted occurrence", "2021-12-03T18:00:00Z", "2021.12.4"),
    inputItem("pinned-item", "Pinned entry", "2021-12-01T19:00:00Z", "2021.12.4"),
  ];
  writeFileSync(join(cwd, "items.json"), JSON.stringify(items));
  assertCliOmitsBoth(cli, "shared-item");
  assert.equal(readFileSync(join(cwd, "CHANGELOG.md"), "utf8"), regenerated);
});

test("duplicate records that disagree on the reason warn identically in both record orders", async t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  // The two records are pinned to different preserved releases, so their
  // reasons differ; the warning names every distinct reason sorted and
  // joined, in both record orders (GH #588).
  const expectedWarning = 'closed_item_omitted: "shared-item" appears in no section because release "2021.12.2" keeps its published section; release "2021.12.4" keeps its published section. Check its release assignment.';
  const expectedGroups = [{ version: "2021.12.4", ids: ["shared-item"] }, { version: "2021.12.2", ids: ["shared-item"] }];
  for (const order of [["2021.12.4", "2021.12.2"], ["2021.12.2", "2021.12.4"]] as const) {
    writeFileSync(join(cwd, "items.json"), JSON.stringify([
      inputItem("listed-item", "Listed entry", listedClose),
      ...order.map((release, index) =>
        inputItem("shared-item", `Shared fix ${index}`, `2021-12-01T1${index}:00:00Z`, release)),
      inputItem("pinned-item", "Pinned entry", "2021-12-01T19:00:00Z", "2021.12.4"),
    ]));
    const options = { ...fixtureOptions(cwd, output), check: true };
    const result = writeChangelog(options);
    assert.deepEqual(result.warnings, [expectedWarning], order.join(" then "));
    assert.deepEqual(result.publishedSectionOmittedItems, expectedGroups, order.join(" then "));
    assert.throws(() => writeChangelog({ ...options, failOnOmitted: true }), ChangelogOmissionError);
  }
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

test("selected open and closed records can list a duplicate from a preserved release", t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  const preserved = { ...inputItem("shared-item", "Shared fix", "2021-12-01T18:00:00Z"), tags: ["gh:example/project#1"] };
  const mutableDate = "2021-12-06T18:00:00Z";
  const closed = { ...inputItem("shared-item", "Shared fix", mutableDate), tags: ["gh:example/project#2"] };
  const open = { id: "shared-item", title: "Shared fix", status: "open", type: "Task",
    created_at: mutableDate, updated_at: mutableDate, tags: closed.tags };
  const preservedOpen = { ...open, id: "open-item", tags: [], release: "2021.12.2" };
  for (const [status, record] of [["closed", closed], ["open", open]] as const) {
    for (const order of [[preserved, record], [record, preserved]]) {
      writeFileSync(join(cwd, "items.json"), JSON.stringify([...order, preservedOpen]));
      const options = { ...fixtureOptions(cwd, output), includeStatuses: ["closed", "open"], itemRefStyle: "github" as const };
      const written = writeChangelog(options);
      assert.match(written.markdown, /## Unreleased[^]*https:\/\/github\.com\/example\/project\/issues\/2/u);
      assert.equal(written.warnings, undefined, status);
      assert.equal(written.publishedSectionOmittedItems, undefined, status);
      assert.equal(writeChangelog({ ...options, check: true, failOnOmitted: true }).changed, false, status);
    }
  }
});

test("overlapping published windows keep warning order for a unique linked pair", t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  writeFileSync(join(cwd, "items.json"), JSON.stringify([
    { ...inputItem("z-delivery", "Shipped change", listedClose), tags: ["gh:example/project#1"] },
    { ...inputItem("a-mirror", "Imported issue", listedClose), author: "pm-github",
      github_url: "https://github.com/example/project/issues/1", dependencies: [{ id: "z-delivery", kind: "related" }] },
  ]));
  const options = fixtureOptions(cwd, output);
  const releaseWindows = options.releaseWindows.filter(window => window.releaseTag)
    .map(window => ({ ...window, since: createdTime }));
  const result = writeChangelog({ ...options, releaseWindows, check: true });
  // The legacy visit order emits the delivery before its mirror in each window.
  assert.deepEqual(result.warnings?.map(warning => warning.split('"')[1]), ["z-delivery", "a-mirror"]);
  assert.deepEqual(result.publishedSectionOmittedItems, [
    { version: "2021.12.4", ids: ["z-delivery", "a-mirror"] },
    { version: "2021.12.2", ids: ["z-delivery", "a-mirror"] },
  ]);
});

test("a duplicate can have both a published section and no matching window", t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  const inWindow = inputItem("shared-item", "Shared fix", "2021-12-01T18:00:00Z");
  const outsideWindow = inputItem("shared-item", "Shared fix", "2021-12-06T18:00:00Z");
  const expectedWarning = 'closed_item_omitted: "shared-item" appears in no section because no release window matched; release "2021.12.2" keeps its published section. Check its release assignment.';
  for (const order of [[inWindow, outsideWindow], [outsideWindow, inWindow]]) {
    writeFileSync(join(cwd, "items.json"), JSON.stringify([
      inputItem("listed-item", "Listed entry", listedClose),
      ...order,
      inputItem("mutable-item", "Mutable entry", "2021-12-05T12:00:00Z"),
      inputItem("mutable-item", "Unassigned occurrence", "2021-12-06T12:00:00Z"),
      inputItem("pinned-item", "Pinned entry", "2021-12-01T19:00:00Z", "2021.12.4"),
    ]));
    const options = fixtureOptions(cwd, output);
    const releaseWindows = [
      { heading: "Unreleased", since: secondTagTime, until: "2021-12-05T23:59:59Z" },
      ...options.releaseWindows.filter(window => window.releaseTag),
    ];
    const result = writeChangelog({ ...options, releaseWindows, check: true });
    assert.match(result.markdown, /Mutable entry/);
    assert.deepEqual(result.warnings, [expectedWarning]);
    assert.deepEqual(result.publishedSectionOmittedItems, [{ version: "2021.12.2", ids: ["shared-item"] }]);
  }
});

/** Create real tag history with two closed records of the same item. */
async function reopenedOmissionFixture(t: TestContext, issues?: readonly [string, string]) {
  const cwd = gitFixtureDirectory(t, "pm-omitted-twice-");
  const pmRoot = join(cwd, ".agents/pm");
  const env = omissionFixtureEnvironment();
  const git = textGitFixture(cwd, env);
  const output = join(cwd, "CHANGELOG.md");
  const heading = "# Changelog\n\n";
  const firstBody = issues ? "### Other\n\n- Twice omitted ([#2](https://github.com/example/project/issues/2))" : "No changes.";
  const earlySection = `## 2021.12.2 - 2021-12-02\n\n${firstBody}\n`;
  const firstNote = heading + earlySection;
  const bothNotes = heading + "## 2021.12.4 - 2021-12-04\n\nNo changes.\n\n" + earlySection;
  initGitFixture(cwd, ["-b", "main"]);
  await runInit("omitted-twice", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  t.mock.timers.enable({ apis: ["Date"], now: new Date(createdTime) });
  await storeTrackerRow(pmRoot, "twice-item", "Twice omitted", "2021-12-01T09:00:00Z",
    issues ? [`gh:example/project${issues[0]}`] : []);
  writeFileSync(output, firstNote);
  seedOriginRelease(cwd, git, env, firstTagTime, "Release 2021.12.2", "v2021.12.2");
  t.mock.timers.setTime(Date.parse("2021-12-03T08:00:00Z"));
  await runUpdate("twice-item", { status: "open", ...(issues && { tags: `gh:example/project${issues[1]}` }) },
    { path: pmRoot, author: "fixture" });
  t.mock.timers.setTime(Date.parse("2021-12-03T09:00:00Z"));
  await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "reclose-twice",
    mutations: [{ op: "finalize", id: "twice-item",
      set: { status: "closed", closed_at: "2021-12-03T09:00:00Z", completed_at: "2021-12-03T09:00:00Z", close_reason: "Implemented" } }],
  });
  writeFileSync(output, bothNotes);
  git("add", ".agents/pm", "CHANGELOG.md");
  commitDatedFixture(cwd, env, secondTagTime, "Release 2021.12.4");
  git("tag", "v2021.12.4");
  t.mock.timers.reset();
  return { cwd, pmRoot, env, output, bothNotes };
}

test("tag history reports one reopened item omitted from both preserved releases", async t => {
  const { cwd, env, output, bothNotes } = await reopenedOmissionFixture(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--pm-root=.agents/pm", "--all-release-tags", "--mode=replace", "--respect-item-release", ...args],
  { cwd, env: childEnvironment(env), encoding: "utf8" });
  assertCliOmitsBoth(cli, "twice-item");
  assert.equal(readFileSync(output, "utf8"), bothNotes);
});

test("hosted drift omits the duplicate warning when either historical record is linked", async t => {
  const { commands } = await activateChangelog();
  for (const issues of [["#1", "#2"], ["#2", "#1"]] as const) {
    const { pmRoot, output, bothNotes } = await reopenedOmissionFixture(t, issues);
    // Keep the #2 reference identical while reversing which tagged record has it.
    writeFileSync(output, bothNotes.replace("No changes.", "No changes, edited."));
    await assert.rejects(() => runRegisteredCommandForTest(commands, {
      command: "changelog generate", pmRoot,
      options: { output, check: true, "all-release-tags": true, "respect-item-release": true,
        "no-dependency-updates": true, "no-verify-remote-release-tags": true, mode: "replace" },
    }), (failure: unknown) => {
      assert.ok(failure instanceof PmCliError);
      const details = failure.context.details;
      assert.ok(details?.drift, "the check must report release drift");
      assert.equal(details.warnings, undefined, issues.join(" then "));
      assert.equal(details.published_section_omitted_items, undefined);
      return true;
    });
  }
});

test("hosted drift and fail-on-omitted diagnostics carry the grouped ids", async t => {
  const { cwd, pmRoot, env } = await trackerOmissionFixture(t);
  installFirstSectionOverride(cwd, pmRoot);
  const host = (format: string, ...args: string[]) => runNodeFixture([
    resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot, "--output-format", format,
    "changelog", "generate", "--release-version=2021.12.2", "--until-release-tag=v2021.12.2",
    "--date=2021-12-02", "--respect-item-release", "--no-dependency-updates", "--no-verify-remote-release-tags", ...args,
  ], cwd, env);
  for (const [format, json] of [["json", true], ["toon", false]] as const) {
    const failed = host(format, "--check", "--fail-on-omitted");
    assert.equal(failed.status, 1, failed.stdout || failed.stderr);
    const receipt = decodeReport(failed.stdout, json) as { code?: string; exit_code?: number; published_section_omitted_items?: unknown };
    assert.equal(receipt.code, "closed_item_omitted");
    assert.equal(receipt.exit_code, 1);
    assert.deepEqual(receipt.published_section_omitted_items, omissionGroups);
  }
  const output = join(cwd, "CHANGELOG.md");
  const before = readFileSync(output, "utf8");
  writeFileSync(output, before.replace("Listed entry", "Listed entry edited"));
  const drifted = host("json", "--check", "--explain-selection");
  assert.equal(drifted.status, 1, drifted.stdout || drifted.stderr);
  const error = decodeReport(drifted.stdout || drifted.stderr, true) as {
    details?: { warnings?: string[]; hints?: string[]; published_section_omitted_items?: unknown };
  };
  assert.deepEqual(error.details?.published_section_omitted_items, omissionGroups);
  assert.ok(error.details?.warnings?.some(warning => warning.includes("omitted-item")));
  assert.ok(error.details?.hints?.some(hint => hint.includes(omissionRemedy)));
  // Text and TOON drift diagnostics are host-budgeted and may omit structured details.
  // The JSON encoding is the surface that keeps the warning list, so the groups travel with it.
  const textDrift = host("toon", "--check", "--explain-selection");
  assert.equal(textDrift.status, 1, textDrift.stdout || textDrift.stderr);
  // The registered handler builds the same structured drift details in process.
  const { commands } = await activateChangelog();
  await assert.rejects(() => runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot,
    options: { output, check: true, "explain-selection": true, "release-version": "2021.12.2", "until-release-tag": "v2021.12.2",
      date: "2021-12-02", "respect-item-release": true, "no-dependency-updates": true, "no-verify-remote-release-tags": true },
  }), (failure: unknown) => {
    assert.ok(failure instanceof PmCliError);
    const details = failure.context.details as { hints?: string[]; published_section_omitted_items?: unknown } | undefined;
    assert.deepEqual(details?.published_section_omitted_items, omissionGroups);
    assert.ok(details?.hints?.some(hint => hint.includes(omissionRemedy)));
    return true;
  });
  assert.equal(readFileSync(output, "utf8"), before.replace("Listed entry", "Listed entry edited"));
});

test("the omission diagnostic lists groups and hints only beside the warnings it explains", () => {
  const warnings = ['closed_item_omitted: "late" appears in no section because no release window matched. Check its release assignment.'];
  assert.deepEqual(closedItemOmissionDiagnostic(undefined, omissionGroups, "warnings", ["unused"]), {});
  assert.deepEqual(closedItemOmissionDiagnostic(warnings, undefined, "warnings"), { warnings });
  assert.deepEqual(closedItemOmissionDiagnostic(warnings, [], "warnings", ["remedy"]), { warnings, hints: ["remedy"] });
  assert.deepEqual(closedItemOmissionDiagnostic(warnings, omissionGroups, "warnings"),
    { warnings, published_section_omitted_items: omissionGroups });
  assert.deepEqual(closedItemOmissionDiagnostic(warnings, omissionGroups, "count", ["remedy"]), { closed_item_omitted_count: 1 });
});

test("a single-version export reports a pinned item its tagged section omits", async t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  writeFileSync(join(cwd, "items.json"), JSON.stringify([
    inputItem("listed-item", "Listed entry", listedClose),
    inputItem("pinned-late", "Pinned late entry", "2021-12-01T18:00:00Z", "2021.12.2"),
  ]));
  const single = { ...fixtureOptions(cwd, output), releaseWindows: undefined, version: "2021.12.2", dependencyUntilRef: "v2021.12.2" };
  assert.deepEqual(buildChangelogDocument(single).published_section_omitted_items, [{ version: "2021.12.2", ids: ["pinned-late"] }]);
  const unpinned = { ...single, dependencyUntilRef: undefined };
  assert.equal(buildChangelogDocument(unpinned).published_section_omitted_items, undefined);
});

test("the bounded diagnostic sheds the hint, then the groups, before the warnings", () => {
  const warnings = ['closed_item_omitted: "omitted-item" appears in no section because release "2021.12.2" keeps its published section. Check its release assignment.'];
  assert.deepEqual(closedItemOmissionTiers(warnings, omissionGroups, ["remedy"]), [
    { warnings, published_section_omitted_items: omissionGroups, hints: ["remedy"] },
    { warnings, published_section_omitted_items: omissionGroups },
    { warnings },
  ]);
});

test("the structured advisory never refuses output that a Markdown write would reject", async t => {
  const { cwd, output, cli } = publishedOmissionFixture(t, singleOmission);
  const title = "Changelog\n\n<!--";
  const hidden = { ...fixtureOptions(cwd, output), title };
  assert.throws(() => writeChangelog({ ...hidden, check: true }), /is not a top-level Markdown heading/u);
  assert.equal(buildChangelogDocument(hidden).published_section_omitted_items, undefined);
  assert.ok(createChangelogSummary(hidden).length > 0);
  for (const flags of [["--changelog-json"], ["--summary", "--format", "json"]]) {
    const run = cli(...flags, `--title=${title}`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal((JSON.parse(run.stdout) as Record<string, unknown>).published_section_omitted_items, undefined);
  }
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

test("interleaved duplicate records keep warning and receipt order", t => {
  const { cwd, output } = publishedOmissionFixture(t, []);
  const expectedWarnings = ["other-item", "shared-item"].map(id =>
    `closed_item_omitted: "${id}" appears in no section because release "2021.12.2" keeps its published section. Check its release assignment.`);
  const expectedGroups = [{ version: "2021.12.2", ids: ["other-item", "shared-item"] }];
  for (const order of [
    ["Shared #1", "Other #1", "Shared #2", "Other #2"],
    ["Other #2", "Shared #2", "Other #1", "Shared #1"],
  ]) {
    // Recency controls visits inside this single published release.
    const items = order.map((title, index) => inputItem(title.startsWith("Other") ? "other-item" : "shared-item",
      title, `2021-12-01T1${8 - index}:00:00Z`));
    writeFileSync(join(cwd, "items.json"), JSON.stringify([
      inputItem("listed-item", "Listed entry", listedClose),
      ...items,
      inputItem("pinned-item", "Pinned entry", "2021-12-01T19:00:00Z", "2021.12.4"),
    ]));
    const result = writeChangelog({ ...fixtureOptions(cwd, output), check: true });
    assert.deepEqual(result.warnings, expectedWarnings, order.join(" then "));
    assert.deepEqual(result.publishedSectionOmittedItems, expectedGroups);
  }
});

test("a duplicate id's omission verdict is independent of record order", async t => {
  const orders = [["#1", "#2"], ["#2", "#1"]] as const;
  /** Tag one release whose preserved bullet links the given provenance issue. */
  const linkedFixture = (issue: string | undefined) => {
    const cwd = gitFixtureDirectory(t, "pm-omitted-duplicates-");
    const env = omissionFixtureEnvironment();
    const git = textGitFixture(cwd, env);
    initGitFixture(cwd, ["-b", "main"]);
    const bullet = issue
      ? `- Shared fix ([${issue}](https://github.com/example/project/issues/${issue.slice(1)}))`
      : "- Shared fix";
    const published = `# Changelog\n\n## 2021.12.2 - 2021-12-02\n\n### Other\n\n${bullet}\n`;
    writeFileSync(join(cwd, "CHANGELOG.md"), published);
    git("add", "CHANGELOG.md");
    commitDatedFixture(cwd, env, firstTagTime, "Release 2021.12.2");
    git("tag", "v2021.12.2");
    return { cwd, output: join(cwd, "CHANGELOG.md"), published };
  };
  /** Two records of one id whose GitHub provenance references differ; the
   * completion time follows the input position, so each order flips which
   * record the generator visits last. */
  const duplicateItems = (order: readonly string[]) => JSON.stringify(order.map((issue, index) => ({
    ...inputItem("shared-item", "Shared fix", `2021-12-01T1${index}:00:00Z`), tags: [`gh:example/project${issue}`],
  })));
  for (const issue of ["#2", undefined, "#1"]) {
    const { cwd, output, published } = linkedFixture(issue);
    const omitted = issue === undefined;
    const expectedWarning = 'closed_item_omitted: "shared-item" appears in no section because release "2021.12.2" keeps its published section. Check its release assignment.';
    for (const order of orders) {
      writeFileSync(join(cwd, "items.json"), duplicateItems(order));
      const options = { ...fixtureOptions(cwd, output), check: true };
      const result = writeChangelog(options);
      // Any record's published reference lists the id, whichever order the
      // records are visited in (GH #588).
      assert.deepEqual(result.warnings, omitted ? [expectedWarning] : undefined, `${issue} ${order.join(" then ")}`);
      assert.deepEqual(result.publishedSectionOmittedItems,
        omitted ? [{ version: "2021.12.2", ids: ["shared-item"] }] : undefined, order.join(" then "));
      const strict = { ...options, failOnOmitted: true };
      if (omitted) assert.throws(() => writeChangelog(strict), ChangelogOmissionError);
      else assert.equal(writeChangelog(strict).changed, false);
      assert.equal(readFileSync(output, "utf8"), published);
    }
  }
});
