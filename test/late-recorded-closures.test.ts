import { commitDatedFixture, gitFixtureDirectory, fixtureEnvironment, fixtureGitIdentity, initGitFixture, removeGitFixture, textGitFixture } from "./git-fixture.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { commitImportedItem, getHistoryPath, readHistorySnapshot, PmClient, readSettings, runInit, runRestore, runUpdate } from "@unbrained/pm-cli/sdk";
import { ChangelogOmissionError, createReleaseMilestone, DirectoryReleaseMilestoneStore, readTrackerReleaseSnapshot, resolveGitReleaseHistory, resolveReleaseTagWindows } from "../src/index.ts";
import { buildChangelogDocument, createChangelog, publishedChangelogItems, sourceReleaseSections, writeChangelog } from "../src/generator.ts";
import { publicationEntryFingerprint, readRelocationEntries } from "../src/published-relocations.ts";
import { resolveLateRecordedClosures } from "../src/release-membership.ts";
import extension from "../src/extension.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { activateChangelogFixture, decodeReport, readRegisteredReport, runNodeFixture } from "./support/cli-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import { initTrackerFixture } from "./support/tracker-fixture.ts";
import type { ChangelogDocument, ChangelogReleaseWindow, PmItem, WriteChangelogOptions } from "../src/types.ts";

const oldClose = "2021-12-01T10:00:00Z";
const firstTag = "2021-12-02T10:00:00Z";
const secondTag = "2021-12-05T10:00:00Z";
const recordedAt = "2021-12-06T10:00:00Z";
const latestNote = "2021-12-07T10:00:00Z";
const releaseOne = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- First shipped entry (late-shipped)\n- Original shipped occurrence (late-reopened)\n- Restored shipped occurrence (late-restored)\n";
const releaseTwo = "## 2021.12.4 - 2021-12-04\n\n### Other\n\n- Second shipped entry (late-second)  \n\n";
const published = "# Changelog\n\n" + releaseTwo + releaseOne;

for (const source of ["reviewed override", "newest tagged copy"] as const) {
  test(`first restoration uses the ${source} to place late closures`, async t => {
    const cwd = gitFixtureDirectory(t, "pm-first-restoration-");
    const pmRoot = join(cwd, ".agents/pm");
    const output = join(cwd, "CHANGELOG.md");
    const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
    const git = textGitFixture(cwd, env);
    const prefix = "# Changelog\n\n";
    const older = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- Original entry\n";
    const restored = older + "- Published late closure (late-published)\n";
    const reviewed = source === "reviewed override";
    const later = "## 2021.12.5 - 2021-12-05\n\nNo changes.\n\n";
    const recent = reviewed ? later + releaseTwo : releaseTwo;
    const shortened = prefix + recent;
    await startLateFixture(t, cwd, pmRoot);
    writeFileSync(output, prefix + older);
    git("add", "CHANGELOG.md");
    commitDatedFixture(cwd, env, firstTag, "First release");
    git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");

    t.mock.timers.setTime(Date.parse("2021-12-03T10:00:00Z"));
    await importItem(pmRoot, "late-published", "Published late closure", true, "v2021.12.2");
    writeFileSync(output, prefix + releaseTwo + restored);
    git("add", ".agents/pm", "CHANGELOG.md");
    commitDatedFixture(cwd, env, secondTag, "Publish the older entry in a later tag");
    git("-c", "tag.gpgsign=false", "tag", "v2021.12.4");
    if (reviewed) {
      writeFileSync(output, shortened + older);
      git("add", "CHANGELOG.md");
      commitDatedFixture(cwd, env, "2021-12-05T12:00:00Z", "Publish a shortened copy of the oldest release");
      git("-c", "tag.gpgsign=false", "tag", "v2021.12.5");
    }

    t.mock.timers.setTime(Date.parse(recordedAt));
    await importItem(pmRoot, "late-unpublished", "Genuinely new late closure", true, "v2021.12.2");
    t.mock.timers.reset();
    writeFileSync(output, shortened);
    const pmChangelog = reviewed ? {
      publishedSectionOverrides: { "2021.12.2": { tag: "v2021.12.4", relocateDisplacedEntries: {} } },
    } : {};
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: reviewed ? "2021.12.5" : "2021.12.4", pmChangelog }));
    git("add", ".agents/pm", "CHANGELOG.md", "package.json");
    commitDatedFixture(cwd, env, latestNote, "Commit a shortened changelog");

    const args = [resolve("src/cli.ts"), "--pm-root=.agents/pm", "--respect-item-release", "--all-release-tags",
      "--include-empty", "--release-version-from-package", "--date-from-version", "--mode=replace", "--output=CHANGELOG.md"];
    const preview = runNodeFixture([...args, "--stdout"], cwd, env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(readFileSync(output, "utf8"), shortened);
    const written = runNodeFixture(args, cwd, env);
    assert.equal(written.status, 0, written.stderr);
    const first = readFileSync(output, "utf8");
    assert.equal(first.match(/\(late-published\)/gu)?.length, 1, first);
    assert.match(first.slice(0, first.indexOf(recent)), /## Unreleased\n[\s\S]*\(late-unpublished\)/u);
    assert.ok(first.endsWith(recent + restored), first);
    assert.equal(preview.stdout, first);
    const repeated = runNodeFixture(args, cwd, env);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(readFileSync(output, "utf8"), first);

    await t.test("the resolver and writer share the default changelog path", async () => {
      writeFileSync(output, shortened);
      const { items } = await readTrackerReleaseSnapshot(pmRoot);
      const options = { items: [...items], gitCwd: cwd, output, releaseWindows: resolveReleaseTagWindows({ cwd }), includeEmpty: true };
      const lateRecordedClosures = await resolveLateRecordedClosures(options, pmRoot);
      const written = writeChangelog({ ...options, lateRecordedClosures });
      assert.equal(written.markdown.match(/\(late-published\)/gu)?.length, 1, written.markdown);
      assert.ok(written.markdown.endsWith(recent + restored), written.markdown);
      assert.deepEqual([...lateRecordedClosures.keys()].map(item => item.id), ["late-unpublished"]);
    });
  });
}

test("no-path verification follows the writer's selection for a destination draft", async t => {
  const cwd = gitFixtureDirectory(t, "pm-restoration-draft-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "draft.md");
  const history = join(cwd, "CHANGELOG.md");
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  const git = textGitFixture(cwd, env);
  const title = "# Changelog\n\n";
  const shorter = releaseOne.slice(0, releaseOne.indexOf("- Restored shipped occurrence"));
  const inherited = "## 2021.12.5 - 2021-12-05\n\n### Other\n\n- Inherited closure (late-inherited)\n\n";
  await startLateFixture(t, cwd, pmRoot);
  for (const [tag, date, sections] of [
    ["v2021.12.2", firstTag, releaseOne],
    ["v2021.12.4", secondTag, releaseTwo + shorter],
    ["v2021.12.5", "2021-12-05T12:00:00Z", releaseTwo + shorter],
  ] as const) {
    writeFileSync(history, title + sections);
    git("add", "CHANGELOG.md");
    commitDatedFixture(cwd, env, date, "Record fixture publication");
    git("-c", "tag.gpgsign=false", "tag", tag);
  }
  t.mock.timers.setTime(Date.parse(recordedAt));
  await importItem(pmRoot, "late-draft", "Draft-only closure", true, "v2021.12.2");
  await importItem(pmRoot, "late-inherited", "Inherited closure", true, "v2021.12.5");
  t.mock.timers.reset();
  writeFileSync(history, title + inherited + releaseTwo + shorter);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: {
    publishedSectionOverrides: { "2021.12.2": { tag: "v2021.12.2", relocateDisplacedEntries: {} } },
  } }));
  git("add", "CHANGELOG.md", "package.json", ".agents/pm");
  commitDatedFixture(cwd, env, latestNote, "Commit the inherited section");
  const draft = title + inherited + releaseTwo + shorter + "- Draft-only closure (late-draft)\n";
  const { items } = await readTrackerReleaseSnapshot(pmRoot);
  const options = { items: [...items], output, gitCwd: cwd, releaseWindows: resolveReleaseTagWindows({ cwd }), includeEmpty: true };

  /** Classify and write from the same destination on each generation. */
  const generate = async (request: WriteChangelogOptions = options) => {
    const lateRecordedClosures = await resolveLateRecordedClosures(request, pmRoot, request.output);
    return writeChangelog({ ...request, lateRecordedClosures });
  };
  await t.test("a closure in a replaced draft section survives the first and second writes", async () => {
    writeFileSync(output, draft);
    const first = await generate();
    assert.equal(first.markdown.match(/\(late-draft\)/gu)?.length ?? 0, 1, first.markdown);
    assert.match(first.markdown.slice(0, first.markdown.indexOf(inherited)), /## Unreleased\n[\s\S]*\(late-draft\)/u);
    assert.ok(first.markdown.endsWith(inherited + releaseTwo + releaseOne), first.markdown);
    assert.equal(first.publishedSectionOverrides?.[0]?.redundant, false);
    assert.equal((await generate()).markdown, first.markdown);
  });
  await t.test("a retained inherited section keeps its closure out of Unreleased", async () => {
    writeFileSync(output, title + inherited + releaseTwo + shorter);
    const first = await generate({ ...options, items: options.items.filter(item => item.id === "late-inherited") });
    assert.equal(first.markdown, title + inherited + releaseTwo + releaseOne);
  });
  await t.test("a scoped write keeps the closure only in its out-of-scope release", async context => {
    const prior = readFileSync(history);
    context.after(() => writeFileSync(history, prior));
    context.mock.method(process, "cwd", () => cwd);
    writeFileSync(history, draft);
    const request = { ...options, output: undefined, sinceVersion: "2021.12.5" };
    const first = await generate(request);
    assert.equal(first.markdown, draft);
    assert.equal((await generate(request)).markdown, first.markdown);
  });
  await t.test("a retained untagged release keeps its closure out of Unreleased", async () => {
    const untagged = "## 2021.12.3 - 2021-12-03\n\n### Other\n\n- Draft-only closure (late-draft)\n\n";
    writeFileSync(output, title + inherited + releaseTwo + untagged + shorter);
    const first = await generate();
    assert.equal(first.markdown, title + inherited + releaseTwo + untagged + releaseOne);
    assert.equal((await generate()).markdown, first.markdown);
  });
  await t.test("a numbered draft cannot certify its own provisional closure", async () => {
    const heading = "2021.12.6 - 2021-12-06";
    writeFileSync(output, title + inherited + releaseTwo + shorter);
    const request = { ...options, releaseWindows: [{ heading }, ...options.releaseWindows] };
    const first = await generate(request);
    assert.equal(first.markdown.match(/\(late-draft\)/gu)?.length ?? 0, 1, first.markdown);
    assert.match(first.markdown.slice(0, first.markdown.indexOf(inherited)), /## 2021\.12\.6 - 2021-12-06\n[\s\S]*\(late-draft\)/u);
    assert.equal((await generate(request)).markdown, first.markdown);
  });
  await t.test("an undated retained release cannot suppress a reclosure", async context => {
    const id = "late-undated-reclosure";
    context.mock.timers.enable({ apis: ["Date"], now: new Date(oldClose) });
    await importItem(pmRoot, id, "Reclosed work", true, "v2021.12.2");
    context.mock.timers.setTime(Date.parse(secondTag));
    await runUpdate(id, { status: "open" }, { path: pmRoot, author: "fixture" });
    context.mock.timers.setTime(Date.parse(recordedAt));
    await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
      transactionId: "undated-reclosure",
      mutations: [{ op: "finalize", id, set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
    });
    context.mock.timers.reset();
    const undated = "## 2021.12.3\n\n### Other\n\n- Original close (late-undated-reclosure)\n- First closure (late-draft)\n\n";
    writeFileSync(output, title + inherited + releaseTwo + undated + shorter);
    const snapshot = await readTrackerReleaseSnapshot(pmRoot);
    const request = { ...options, items: [...snapshot.items] };
    const first = await generate(request);
    assert.match(first.markdown.slice(0, first.markdown.indexOf(inherited)), /## Unreleased\n[\s\S]*- Reclosed work \(late-undated-reclosure\)/u);
    assert.equal(first.markdown.match(/\(late-undated-reclosure\)/gu)?.length, 2, first.markdown);
    assert.equal(first.markdown.match(/\(late-draft\)/gu)?.length, 1, first.markdown);
    assert.ok(first.markdown.endsWith(inherited + releaseTwo + undated + releaseOne), first.markdown);
    assert.equal((await generate(request)).markdown, first.markdown);
  });
  await t.test("an explicit history path keeps its existing local evidence rules", async () => {
    writeFileSync(output, draft);
    const inPlace = await resolveLateRecordedClosures({ ...options, changelogPath: output }, pmRoot, output);
    assert.equal(inPlace.size, 0);
    const staged = await resolveLateRecordedClosures({ ...options, changelogPath: history }, pmRoot, output);
    assert.deepEqual([...staged.keys()].map(item => item.id), ["late-draft"]);
  });
  await t.test("an additive restore checks the same destination baseline during verification and write", async () => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: {
      publishedSectionOverrides: { "2021.12.2": { restoreMissingEntriesFrom: "v2021.12.2" } },
    } }));
    const withFootnote = draft.replace(title, title + "[^draft]: Draft footnote.\n\n");
    writeFileSync(output, withFootnote);
    const refusal = {
      code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
      message: /the changelog contains a footnote definition/u,
    };
    assert.throws(() => writeChangelog(options), refusal);
    await assert.rejects(resolveLateRecordedClosures(options, pmRoot, output), refusal);
    assert.equal(readFileSync(output, "utf8"), withFootnote);
  });
});

test("late attribution without release tags preserves the generated bytes", async t => {
  const cwd = gitFixtureDirectory(t, "pm-late-without-tags-");
  const pmRoot = join(cwd, ".agents/pm");
  await initTrackerFixture("late", pmRoot);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(recordedAt) });
  await importItem(pmRoot, "late-unpublished", "Genuinely new late closure", true);
  t.mock.timers.reset();
  const { items } = await readTrackerReleaseSnapshot(pmRoot);
  const options = { items: [...items], gitCwd: cwd, since: secondTag };
  const expected = "# Changelog\n\n## Unreleased\n\n### Added\n\n- Genuinely new late closure (late-unpublished)\n";

  for (const withGit of [false, true]) {
    if (withGit) initGitFixture(cwd, ["-b", "main"]);
    const lateRecordedClosures = await resolveLateRecordedClosures(options, pmRoot);
    assert.equal(createChangelog({ ...options, lateRecordedClosures }).markdown, expected);
  }
});

/** Commit the fixture exactly as the release workflow shipped it. */
function commitAt(cwd: string, timestamp: string): void {
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "Record fixture release"], {
    cwd, env: childEnvironment({ ...fixtureEnvironment(), GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp }), stdio: "pipe",
  });
}

/**
 * Starts a late-close fixture: a Git repository on main, a tracker, and the clock frozen at the old close.
 * @param t - The test context whose Date mock is enabled.
 * @param cwd - The fixture repository.
 * @param pmRoot - The tracker root inside the fixture repository.
 */
async function startLateFixture(t: TestContext, cwd: string, pmRoot: string): Promise<void> {
  initGitFixture(cwd, ["-b", "main"]);
  await initTrackerFixture("late", pmRoot);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(oldClose) });
}

/** Store a real pm import, including its creation or completed transition event. */
async function importItem(pmRoot: string, id: string, title: string, closed = false, release?: string): Promise<void> {
  const settings = await readSettings(pmRoot);
  const closedFields = closed ? { closed_at: oldClose, completed_at: oldClose, close_reason: "Implemented" } : {};
  const outcome = await commitImportedItem({
    pmRoot, id, itemPath: join(pmRoot, "tasks", id + ".toon"), settings, author: "fixture",
    message: "Import fixture", conflictWarningPrefix: "fixture",
    document: {
      metadata: {
        id, title, description: "", type: "Task", status: closed ? "closed" : "open", tags: [], release, priority: 2,
        created_at: "2021-11-30T10:00:00Z", updated_at: oldClose, ...closedFields,
      },
      body: "",
    },
  });
  assert.equal(outcome.committed, true);
}

for (const kind of ["close an existing item", "import a closed item"] as const) {
  test(`late-recorded closure: ${kind}`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pm-closures-"));
    t.after(() => removeGitFixture(cwd));
    const env = fixtureEnvironment();
    const pmRoot = join(cwd, ".agents/pm");
    const output = join(cwd, "CHANGELOG.md");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), stdio: "pipe" });
    const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
      "--pm-root=.agents/pm", "--respect-item-release", ...args], { cwd, env: childEnvironment(env), encoding: "utf8" });
    const full = (...flags: string[]) => cli("--all-release-tags", "--include-empty", "--release-version=2021.12.4", ...flags);
    await runInit("late", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
    t.mock.timers.enable({ apis: ["Date"], now: new Date(oldClose) });
    await importItem(pmRoot, "late-shipped", "First shipped entry", false, "v2021.12.2");
    await importItem(pmRoot, "late-reopened", "Reopened and closed again", true, "v2021.12.2");
    await importItem(pmRoot, "late-restored", "Restored shipped occurrence", true, "v2021.12.2");
    if (kind === "close an existing item") await importItem(pmRoot, "late-existing", "Closed after both releases");
    initGitFixture(cwd, ["-b", "main"]);
    writeFileSync(output, "# Changelog\n\n" + releaseOne);
    git("add", ".agents/pm", "CHANGELOG.md");
    commitAt(cwd, firstTag);
    git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await importItem(pmRoot, "late-second", "Second shipped entry", true, "v2021.12.4");
    if (kind === "close an existing item") {
      t.mock.timers.setTime(Date.parse("2021-12-03T10:00:00Z"));
      await importItem(pmRoot, "late-backlog", "Unpublished work recorded between releases", true, "v2021.12.2");
    }
    writeFileSync(output, published);
    git("add", ".agents/pm", "CHANGELOG.md");
    commitAt(cwd, secondTag);
    git("-c", "tag.gpgsign=false", "tag", "v2021.12.4");

    if (kind === "close an existing item") {
      t.mock.timers.setTime(Date.parse("2021-12-06T09:30:00Z"));
      await runUpdate("late-reopened", { status: "open" }, { path: pmRoot, author: "fixture" });
      await runUpdate("late-restored", { status: "open" }, { path: pmRoot, author: "fixture" });
      await runRestore("late-restored", "1", { author: "fixture" }, { path: pmRoot });
    }
    t.mock.timers.setTime(Date.parse(recordedAt));
    const id = kind === "close an existing item" ? "late-existing" : "late-imported";
    if (kind === "import a closed item") await importItem(pmRoot, id, "Imported after both releases", true, "v2021.12.2");
    else await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
      transactionId: "late-close",
      mutations: [id, "late-reopened"].map(id => ({
        op: "finalize", id, set: { status: "closed", closed_at: oldClose, completed_at: oldClose, release: "v2021.12.2" },
      })),
    });
    await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
      transactionId: "already-shipped", mutations: [{ op: "finalize", id: "late-shipped",
        set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
    });
    t.mock.timers.setTime(Date.parse(latestNote));
    await runUpdate(id, { priority: 1 }, { path: pmRoot, author: "fixture" });
    t.mock.timers.reset();

    const { entries } = await readHistorySnapshot(getHistoryPath(pmRoot, id), id);
    assert.ok(entries.some(entry => Date.parse(entry.ts) === Date.parse(recordedAt)
      && entry.patch.some(patch => patch.path === "/metadata/status" && patch.value === "closed")));
    assert.equal(Date.parse(entries.at(-1)!.ts), Date.parse(latestNote));

    const write = full();
    assert.equal(write.status, 0, write.stderr);
    const after = readFileSync(output, "utf8");
    const released = after.slice(after.indexOf(releaseTwo.split("\n", 1)[0]!));
    assert.deepEqual(Buffer.from(released), Buffer.from(releaseTwo + releaseOne));
    const pending = after.slice(0, after.length - released.length);
    assert.match(pending, /## Unreleased/u);
    assert.ok(pending.includes(`(${id})`), pending);
    assert.doesNotMatch(pending, /late-shipped|late-second|late-restored/u);

    const proposed = cli("--stdout", "--since-previous-tag", "--until=2021-12-06T10:01:00Z", "--release-version=2021.12.6");
    assert.equal(proposed.status, 0, proposed.stderr);
    assert.ok(proposed.stdout.includes(`(${id})`), proposed.stdout);
    assert.doesNotMatch(proposed.stdout, /late-shipped|late-second|late-restored/u);
    if (kind === "close an existing item") {
      assert.match(pending, /late-backlog/u);
      assert.match(proposed.stdout, /late-backlog/u);
      assert.match(pending, /Reopened and closed again \(late-reopened\)/u);
      assert.match(proposed.stdout, /Reopened and closed again \(late-reopened\)/u);
      const bounded = cli("--stdout", "--since-previous-tag", "--since=2021-12-06T09:00:00Z",
        "--until=2021-12-06T10:01:00Z", "--release-version=2021.12.6");
      assert.equal(bounded.status, 0, bounded.stderr);
      assert.match(bounded.stdout, /late-existing/u);
      assert.doesNotMatch(bounded.stdout, /late-backlog/u);
      const prepared = cli("--all-release-tags", "--stdout", "--release-version=2021.12.6");
      assert.equal(prepared.status, 0, prepared.stderr);
      const draft = prepared.stdout.split(/\n## 2021\.12\.4(?: |$)/u)[0]!;
      assert.match(draft, /## 2021\.12\.6[\s\S]*late-existing[\s\S]*late-backlog/u);
    }

    for (const flag of ["--check", "--check-pending"]) {
      const check = full(flag);
      assert.equal(check.status, 0, check.stderr);
      for (const edited of [after.replace("2021.12.4 - 2021-12-04", "2021.12.4 - 2021-12-05"),
        after.replace("Second shipped entry", "Edited released bullet"),
        after.replace(releaseOne, releaseOne + "\n" + releaseOne),
        after.replace(releaseTwo, "")]) {
        writeFileSync(output, edited);
        const refused = full(flag);
        assert.equal(refused.status, 1, refused.stderr);
        assert.equal(readFileSync(output, "utf8"), edited);
        writeFileSync(output, after);
      }
    }

    if (kind === "close an existing item") {
      rmSync(output);
      const restored = full();
      assert.equal(restored.status, 0, restored.stderr);
      assert.equal(readFileSync(output, "utf8"), after);

      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      writeFileSync(output, after.replace("Second shipped entry", "Edited released bullet"));
      git("add", "CHANGELOG.md");
      commitAt(cwd, latestNote);
      const refused = full("--check");
      assert.equal(refused.status, 1, refused.stderr);

      // Assert that even a published block with no selected render can be restored.
      writeFileSync(output, after.replace(releaseTwo, ""));
      const proposal = writeChangelog({ output, gitCwd: cwd, check: true, items: [],
        releaseWindows: [{ heading: "2021.12.4 - 2021-12-05", releaseTag: "v2021.12.4" }] });
      assert.equal(proposal.changed, true);
      assert.ok(proposal.markdown.includes(releaseTwo));
    }
  });
}

test("a closure merged after the tag follows Unreleased into the prepared release", async (t) => {
  const cwd = gitFixtureDirectory(t, "pm-closures-merge-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const publishedSection = "## 2021.12.2 - 2021-12-02\n\n### Fixed\n\n- Already shipped ([late-shipped][original])\n\n[original]: https://example.invalid/pm/tasks/late-shipped.toon\n";
  const history = "# Changelog\n\n" + publishedSection;
  const version = "2021.12.6";
  const env = fixtureEnvironment();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), stdio: "pipe" });
  const baseArgs = ["--pm-root=.agents/pm", "--respect-item-release", "--include-empty"];
  const fullArgs = ["--all-release-tags", "--no-verify-remote-release-tags", "--release-version-from-package", "--output=CHANGELOG.md"];
  const notesArgs = ["--since-previous-tag", "--until-release-tag", "--release-version-from-package", "--date-fallback=2021-12-06"];
  const cli = (...args: string[]) => runNodeFixture([resolve("src/cli.ts"), ...baseArgs, ...args], cwd, env);
  await runInit("late", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  initGitFixture(cwd, ["-b", "main"]);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(oldClose) });
  await importItem(pmRoot, "late-merge", "Merged closure");
  await importItem(pmRoot, "late-shipped", "Already shipped");
  await importItem(pmRoot, "late-tagged", "Closed in the tag", true, "v2021.12.2");
  writeFileSync(output, "# Changelog\n");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2021.12.2" }));
  git("add", ".agents/pm", "CHANGELOG.md", "package.json");
  commitAt(cwd, "2021-11-30T10:00:00Z");
  git("switch", "-c", "closure");
  await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "merge-close",
    mutations: ["late-merge", "late-shipped"].map(id => ({
      op: "finalize", id, set: { status: "closed", closed_at: oldClose, completed_at: oldClose, release: "v2021.12.2" },
    })),
  });
  t.mock.timers.reset();
  // This fixture also exercises histories written before per-record sealing.
  const legacyHistory = getHistoryPath(pmRoot, "late-merge");
  const legacyLines = readFileSync(legacyHistory, "utf8").replace(/,"record_hash_version":1,"record_hash":"[a-f0-9]+"/gu, "");
  assert.doesNotMatch(legacyLines, /record_hash/u);
  writeFileSync(legacyHistory, legacyLines);
  git("add", ".agents/pm");
  commitAt(cwd, oldClose);
  git("switch", "main");
  writeFileSync(output, history);
  git("add", "CHANGELOG.md");
  commitAt(cwd, firstTag);
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");

  const control = cli(...fullArgs);
  assert.equal(control.status, 0, control.stderr);
  assert.equal(readFileSync(output, "utf8"), history);
  // Drop the inherited copy to require publication evidence from the tag.
  writeFileSync(output, "# Changelog\n");
  git("add", "CHANGELOG.md");
  commitAt(cwd, secondTag);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-edit", "closure"], {
    cwd, env: childEnvironment({ ...env, GIT_AUTHOR_DATE: recordedAt, GIT_COMMITTER_DATE: recordedAt }), stdio: "pipe",
  });

  const preview = cli(...fullArgs, "--stdout");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /## Unreleased\n[\s\S]*Merged closure \(late-merge\)/u);
  assert.equal(preview.stdout.match(/^- Already shipped /gmu)?.length, 1, "tag-only publication must prevent a duplicate");
  assert.ok(preview.stdout.endsWith(publishedSection), "the tag supplies the original release bytes");
  const tracker = await readTrackerReleaseSnapshot(pmRoot);
  const sdkOptions = { items: [...tracker.items], gitCwd: cwd, changelogPath: output, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const gitCwd of [cwd, undefined]) {
    const changelogPath = relative(gitCwd ?? process.cwd(), output);
    const gitHistory = await resolveGitReleaseHistory({ ...sdkOptions, gitCwd, changelogPath }, pmRoot);
    assert.deepEqual([...gitHistory.lateRecordedClosures?.keys() ?? []].map(item => item.id), ["late-merge"]);
  }
  const next = preview.stdout.replace("## Unreleased", `## ${version} - 2021-12-06`);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  const prepared = cli(...fullArgs, "--date-fallback=2021-12-06");
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(readFileSync(output, "utf8"), next);
  assert.equal(next.slice(next.indexOf(publishedSection)), publishedSection);
  assert.equal(cli(...fullArgs, "--date-fallback=2021-12-06", "--check-pending").status, 0);

  const notes = cli(...notesArgs, "--stdout");
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, /## 2021\.12\.6[\s\S]*Merged closure \(late-merge\)/u);
  const earlierNotes = cli(...notesArgs, "--until=2021-12-05T12:00:00Z", "--stdout");
  assert.equal(earlierNotes.status, 0, earlierNotes.stderr);
  assert.doesNotMatch(earlierNotes.stdout, /late-merge/u);
  const projected = cli(...fullArgs, "--date-fallback=2021-12-06", "--changelog-json");
  assert.equal(projected.status, 0, projected.stderr);
  const release = (JSON.parse(projected.stdout) as ChangelogDocument).releases.find(row => row.version === version);
  assert.deepEqual(release?.sections.flatMap(section => section.items.map(item => item.id)), ["late-merge"]);

  // Check real hosted generate and export receipts in both wire formats.
  installBuiltExtension(pmRoot, true);
  for (const json of [true, false]) {
    const host = (command: string, ...args: string[]) => runNodeFixture([
      resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot, ...(json ? ["--json"] : []),
      "changelog", command, "--respect-item-release", ...args,
    ], cwd, env);
    const generated = host("generate", ...fullArgs, "--date-fallback=2021-12-06", "--check-preview");
    assert.equal(generated.status, 0, generated.stderr);
    assert.equal((decodeReport(generated.stdout, json) as { changelog: string }).changelog, next);
    const exported = host("export", ...notesArgs, ...(json ? ["--format=json"] : []));
    assert.equal(exported.status, 0, exported.stderr);
    const receipt = decodeReport(exported.stdout, json) as { markdown?: string; changelog?: string };
    assert.equal(receipt.markdown ?? receipt.changelog, notes.stdout);
  }

  assert.doesNotMatch(notes.stdout, /late-shipped/u);
});

test("preview and release cut select the same backlog across mixed completion times", () => {
  const prior = { heading: "2021.12.2", releaseTag: "v2021.12.2", until: firstTag };
  const pending = { since: firstTag, sinceExclusive: true };
  const version = "2021.12.6";
  let state = 559;
  for (let trial = 0; trial < 50; trial++) {
    const lateRecordedClosures = new Map<PmItem, string>();
    const items = Array.from({ length: 12 }, (_, index): PmItem => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const flags = state >>> 24;
      const item = { id: `selection-${index}`, status: "closed", title: `Change ${index}`,
        completed_at: flags & 1 ? oldClose : recordedAt, release: flags & 2 ? prior.releaseTag : undefined };
      if (flags & 4) lateRecordedClosures.set(item, recordedAt);
      return item;
    });
    const options = { items, lateRecordedClosures };
    const preview = sourceReleaseSections({ ...options, releaseWindows: [{ ...pending, heading: "Unreleased" }, prior] });
    const cut = sourceReleaseSections({ ...options, releaseWindows: [
      { ...pending, heading: version, releaseTag: `v${version}`, pending: true }, prior,
    ] });
    assert.deepEqual(cut[0]?.items, preview[0]?.items);
  }
});

for (const scenario of ["declared tag", "whole-second cutoff", "orphaned cutoff"] as const) {
  test(`late attribution respects the ${scenario}`, async t => {
    const cwd = gitFixtureDirectory(t, "pm-close-boundary-");
    const pmRoot = join(cwd, ".agents/pm");
    const git = textGitFixture(cwd, fixtureEnvironment());
    const first = "v2021.12.2";
    const second = "v2021.12.4";
    const declared = scenario === "declared tag";
    const orphaned = scenario === "orphaned cutoff";
    const completion = scenario === "whole-second cutoff" ? "2021-12-05T10:00:00.500Z" : oldClose;
    initGitFixture(cwd, ["-b", "main"]);
    await runInit("boundary", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2021-11-30T10:00:00Z") });
    await importItem(pmRoot, "late-boundary", "Boundary fix");
    git("add", ".agents/pm");
    commitAt(cwd, "2021-11-30T10:00:00Z");
    if (orphaned) git("switch", "-c", "orphan");
    const output = join(cwd, "CHANGELOG.md");
    writeFileSync(output, "# Changelog\n\n" + releaseOne);
    git("add", "CHANGELOG.md");
    commitAt(cwd, firstTag);
    git("-c", "tag.gpgsign=false", "tag", first);
    if (orphaned) git("switch", "main");

    const close = async (landing: string) => {
      t.mock.timers.setTime(Date.parse(completion));
      await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
        transactionId: "boundary-close",
        mutations: [{ op: "finalize", id: "late-boundary", set: {
          status: "closed", closed_at: completion, completed_at: completion, ...(declared && { release: second }),
        } }],
      });
      git("add", ".agents/pm");
      commitAt(cwd, landing);
    };
    if (declared) await close("2021-12-03T10:00:00Z");
    writeFileSync(output, "# Changelog\n\n" + releaseTwo + releaseOne);
    git("add", "CHANGELOG.md");
    commitAt(cwd, secondTag);
    git("-c", "tag.gpgsign=false", "tag", second);
    if (!declared) await close(recordedAt);
    t.mock.timers.reset();

    const { items } = await readTrackerReleaseSnapshot(pmRoot);
    const releaseWindows = resolveReleaseTagWindows({ cwd, includeOrphaned: true });
    if (orphaned) {
      releaseWindows.push({ heading: "2021.12.3 - 2021-12-03", until: "2021-12-03T10:00:00Z" });
    }
    assert.ok(releaseWindows.some(window => window.releaseTag === first));
    const options = { items: [...items], releaseWindows, gitCwd: cwd, changelogPath: output };
    const lateRecordedClosures = await resolveLateRecordedClosures(options, pmRoot);
    assert.deepEqual([...lateRecordedClosures.values()], declared ? [] : ["2021-12-06T10:00:00.000Z"]);
    const selected = sourceReleaseSections({ ...options, lateRecordedClosures });
    const section = selected.find(group => group.items.some(item => item.id === "late-boundary"));
    assert.equal(section?.heading, declared ? "2021.12.4 - 2021-12-05" : "Unreleased");
    if (scenario === "whole-second cutoff") {
      git("config", "diff.orderFile", "missing-order-file");
      const history = await resolveGitReleaseHistory(options, pmRoot);
      assert.equal(history.lateRecordedClosures, undefined, "a failed Git landing probe cannot prove a late close");
    }
  });
}

test("corrected and additive sections use the tag that published each entry", (t) => {
  const cwd = gitFixtureDirectory(t, "pm-published-cutoff-");
  const git = textGitFixture(cwd, fixtureEnvironment());
  const output = join(cwd, "CHANGELOG.md");
  const prefix = "# Changelog\n\n";
  const original = "## 2021.12.2 - 2021-12-02\n\n- Original (before)\n";
  const corrected = original.replace("(before)", "(before) (recorded late, declared release v2021.11.29)")
    + "- Later published recurrence (later)\n";
  const displaced = "- Published after the destination tag (moved)";
  initGitFixture(cwd, ["-b", "main"]);
  // Earlier tags without a usable release section and copies on diverged
  // branches cannot establish publication of a bullet.
  writeFileSync(output, prefix + "- Preamble bullet\n");
  git("add", "CHANGELOG.md");
  commitAt(cwd, "2021-11-29T10:00:00Z");
  git("-c", "tag.gpgsign=false", "tag", "v2021.11.29");
  git("switch", "-c", "orphan-copy");
  const orphanDate = "2021-11-30T10:00:00Z";
  const orphan = { id: "orphan-note", title: "Orphan publication" };
  writeFileSync(output, prefix + "## 2021.11.30 - 2021-11-30\n\n- Orphan publication (orphan-note)\n\n" + original);
  git("add", "CHANGELOG.md");
  commitAt(cwd, orphanDate);
  git("-c", "tag.gpgsign=false", "tag", "v2021.11.30");
  git("switch", "main");
  writeFileSync(output, prefix + "## 2021.11.29-1 - 2021-11-29\n\n- Orphan publication (orphan-note)\n");
  git("add", "CHANGELOG.md");
  commitAt(cwd, "2021-11-29T12:00:00Z");
  git("-c", "tag.gpgsign=false", "tag", "v2021.11.29-1");

  for (const [tag, date, content] of [
    ["v2021.12.2", firstTag, original],
    ["v2021.12.4", secondTag, releaseTwo + corrected],
    ["v2021.12.6", recordedAt, "## 2021.12.6 - 2021-12-06\n\nNo changes.\n\n" + releaseTwo + original + displaced + "\n"],
  ] as const) {
    writeFileSync(output, prefix + "- Preamble bullet\n\n" + content);
    git("add", "CHANGELOG.md");
    commitAt(cwd, date);
    git("-c", "tag.gpgsign=false", "tag", tag);
  }
  const opts = { items: [{ id: "before", title: "Original" }, { id: "later", title: "Recurrence" }],
    gitCwd: cwd, changelogPath: output, releaseWindows: resolveReleaseTagWindows({ cwd, includeOrphaned: true }) };
  for (const [override, originalDate] of [
    ["v2021.12.4", secondTag],
    [{ restoreMissingEntriesFrom: "v2021.12.4" }, recordedAt],
  ] as const) {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: {
      publishedSectionOverrides: { "2021.12.2": override },
    } }));
    const publishedItems = publishedChangelogItems(opts, opts.releaseWindows, true).items;
    assert.equal(publishedItems.get(opts.items[0]!), Date.parse(originalDate));
    assert.equal(publishedItems.get(opts.items[1]!), Date.parse(secondTag));
    const items = [...opts.items, orphan];
    const occurrences = publishedChangelogItems({ ...opts, items }, opts.releaseWindows, true, new Set(items)).items;
    assert.equal(occurrences.get(orphan), Date.parse(orphanDate));
    assert.equal(occurrences.get(opts.items[0]!), Date.parse(firstTag));
    assert.equal(occurrences.get(opts.items[1]!), Date.parse(secondTag));
  }
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: {
    publishedSectionOverrides: { "2021.12.2": { tag: "v2021.12.4", relocateDisplacedEntries: { [displaced]: "v2021.12.4" } } },
  } }));
  const moved = { id: "moved", title: "Relocated" };
  assert.equal(publishedChangelogItems({ ...opts, items: [moved] }, opts.releaseWindows, true).items.get(moved), Date.parse(recordedAt));
});

test("tracker-only marks a late close by history time and preserves milestone sections", async (t) => {
  const cwd = gitFixtureDirectory(t, "pm-closure-milestone-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"), "--pm-root=.agents/pm",
    "--milestones", "--include-empty", ...args], { cwd, env: fixtureEnvironment(), encoding: "utf8" });
  await runInit("late", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  const store = new DirectoryReleaseMilestoneStore(pmRoot);
  await createReleaseMilestone(store, "r1", { capturedAt: firstTag, items: [{ id: "late-shipped", title: "First shipped entry", status: "closed", type: "Task", closed_at: oldClose }] });
  await createReleaseMilestone(store, "r2", { capturedAt: secondTag, items: [] });
  const initial = cli();
  assert.equal(initial.status, 0, initial.stderr);
  const before = readFileSync(output, "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(recordedAt) });
  await importItem(pmRoot, "late-imported", "Zulu newest recording", true);
  t.mock.timers.setTime(Date.parse("2021-12-05T12:00:00Z"));
  await importItem(pmRoot, "late-control", "Alpha earlier recording", true);
  t.mock.timers.reset();
  const write = cli();
  assert.equal(write.status, 0, write.stderr);
  const after = readFileSync(output, "utf8");
  const index = after.indexOf("## r2");
  assert.equal(after.slice(index), before.slice(before.indexOf("## r2")));
  assert.match(after.slice(0, index), /## Unreleased[\s\S]*late-imported[\s\S]*late-control/u);
  const edited = after.replace("First shipped entry", "Changed published note");
  writeFileSync(output, edited);
  const check = cli("--check");
  assert.equal(check.status, 1, check.stderr);
  assert.equal(readFileSync(output, "utf8"), edited);
});

test("the published header date wins even when only the tag date differs", async (t) => {
  const cwd = gitFixtureDirectory(t, "pm-closure-header-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const env = fixtureEnvironment();
  const draftHeading = "## 2021.12.4 - 2021-12-04";
  const content = "# Changelog\n\n" + draftHeading + "\n\nNo changes.\n";
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"), "--pm-root=.agents/pm",
    "--all-release-tags", "--include-empty", "--release-version=2021.12.4", ...args], { cwd, env: childEnvironment(env), encoding: "utf8" });
  await runInit("late", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  writeFileSync(output, content);
  initGitFixture(cwd, ["-b", "main"]);
  execFileSync("git", ["add", "CHANGELOG.md"], { cwd, env: childEnvironment(env), stdio: "pipe" });
  commitAt(cwd, secondTag);
  execFileSync("git", ["-c", "tag.gpgsign=false", "tag", "v2021.12.4"], { cwd, env: childEnvironment(env), stdio: "pipe" });
  const result = cli("--check");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, "utf8"), content);
  const tampered = content.replace(draftHeading, "## 2021.12.4 - 2021-12-05");
  writeFileSync(output, tampered);
  const refused = cli("--check-pending");
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(readFileSync(output, "utf8"), tampered);

  // Recovery must insert the newer release first, whether the fresh render
  // includes that section or appends its snapshot after the older candidate.
  for (const includeEmpty of [false, true]) {
    writeFileSync(output, "# Changelog\n");
    const recovered = writeChangelog({
      output, gitCwd: cwd, includeEmpty,
      items: [{ id: "older", title: "Older backfill", status: "closed", release: "v2021.12.2" }],
      releaseWindows: [
        { heading: "2021.12.4 - 2021-12-05", releaseTag: "v2021.12.4" },
        { heading: "2021.12.2 - 2021-12-02", releaseTag: "v2021.12.2" },
      ],
    });
    assert.match(recovered.markdown, /## 2021\.12\.4 - 2021-12-04\n\nNo changes\.\n+## 2021\.12\.2 - 2021-12-02\n/u);
    assert.equal(readFileSync(output, "utf8"), recovered.markdown);
  }
});

test("published references come from released list entries, not drafts or code", (t) => {
  const cwd = gitFixtureDirectory(t, "pm-published-refs-");
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, [
    "# Changelog", "", "[ref-item]: https://example.invalid/pm/tasks/reference.toon", "",
    "## Unreleased", "", "- Pending (pending)", "",
    "## 2021.12.5 - 2021-12-05", "", "- Prepared (draft)", "",
    "## 2021.12.4 - 2021-12-04", "", "### Changed", "",
    "- Tracker link ([linked](https://example.invalid/pm/tasks/linked.toon))",
    "- Tracker label (labeled)",
    "- Tracker reference ([link][ref-item])",
    "- GitHub ref ([#4](https://github.com/example/project/issues/4))",
    "- > Nested example (example)", "",
    "```markdown", "- Example (example)", "```", "",
    "## 2021.12.3 - 2021-99-99", "", "- Legacy date (legacy)", "",
    "## 2021.12.2", "", "- Undated release (undated)", "",
  ].join("\n"));
  const items = [ { title: "No id" }, ...["pending", "draft", "linked", "labeled", "reference", "github", "example", "legacy", "undated"].map(id =>
    ({ id, title: id, tags: id === "github" ? ["gh:example/project#4"] : [] })) ];
  const publication = publishedChangelogItems({ items, changelogPath: output, version: "2021.12.5", pendingRelease: true },
    [{ heading: "2021.12.2", releaseTag: "2021.12.2" }]);
  assert.equal(publication.newestDate, "2021-12-04");
  assert.deepEqual([...publication.items.keys()].map(item => item.id), ["linked", "labeled", "reference", "github", "legacy", "undated"]);
  assert.deepEqual([...publication.items.values()].slice(-2), [Infinity, Infinity]);
  assert.equal(publishedChangelogItems({ items }).items.size, 0);
});

test("destination labels survive non-paragraph titles without a prepared version", t => {
  const cwd = gitFixtureDirectory(t, "pm-destination-labels-");
  const destination = join(cwd, "CHANGELOG.md");
  const items = [{ id: "rule", title: "---" }, { id: "empty", title: "" }];
  writeFileSync(destination, "# Changelog\n\n## 2021.12.2 - 2021-12-02\n\n- Old title (rule)\n- Former title (empty)\n");
  const publication = publishedChangelogItems({ items, changelogPath: join(cwd, "HISTORY.md") },
    [], false, new Set(), { destination });
  assert.deepEqual([...publication.destinationItems], items);
  assert.deepEqual([...publication.items], items.map(item => [item, Date.parse("2021-12-02T23:59:59.999Z")]));
});

test("same-second publication follows the release line across a tag without a changelog", t => {
  const cwd = gitFixtureDirectory(t, "pm-same-second-publication-");
  const git = textGitFixture(cwd, fixtureEnvironment());
  const changelogPath = join(cwd, "CHANGELOG.md");
  const item = { id: "original", title: "Original note" };
  const notes = "# Changelog\n\n## 2021.12.1 - 2021-12-01\n\n- Original note (original)\n";
  initGitFixture(cwd, ["-b", "main"]);
  const publish = (version: string) => {
    commitAt(cwd, firstTag);
    git("-c", "tag.gpgsign=false", "tag", "v" + version);
  };
  writeFileSync(changelogPath, notes);
  git("add", "CHANGELOG.md");
  publish("2021.12.2");

  git("switch", "-c", "off-release-line");
  writeFileSync(join(cwd, "side"), "Side tag\n");
  git("add", "side");
  publish("2021.12.3-1");

  git("switch", "main");
  git("rm", "CHANGELOG.md");
  publish("2021.12.3");
  writeFileSync(changelogPath, notes);
  git("add", "CHANGELOG.md");
  publish("2021.12.4");

  const windows = ["2021.12.4", "2021.12.3-1", "2021.12.3", "2021.12.2"]
    .map(heading => ({ heading, releaseTag: "v" + heading, until: firstTag }));
  const publication = publishedChangelogItems({ items: [item], changelogPath, gitCwd: cwd }, windows, false, new Set([item]));
  assert.deepEqual([...publication.cutTags], [[item, new Set(["v2021.12.2"])]]);
  assert.equal(publication.untaggedOrigins.get(item), Date.parse(firstTag));
});

test("late attribution respects callers that omit a mutable window", async (t) => {
  const cwd = gitFixtureDirectory(t, "pm-closures-no-pending-");
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("late", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  t.mock.timers.enable({ apis: ["Date"], now: new Date(recordedAt) });
  await importItem(pmRoot, "late-imported", "The imported item", true, "v2021.12.4");
  t.mock.timers.reset();

  const item = { id: "late-imported", title: "The imported item", status: "closed", closed_at: oldClose, release: "v2021.12.4" };
  const windows = [{ heading: "2021.12.4 - 2021-12-04", releaseTag: "v2021.12.4", until: secondTag }];
  const options = { items: [item], releaseWindows: windows };
  const recorded = await resolveLateRecordedClosures(options, pmRoot);
  assert.equal(recorded.get(item), new Date(recordedAt).toISOString());
  assert.equal(createChangelog({ ...options, lateRecordedClosures: recorded }).itemCount, 0);
  assert.equal((await resolveLateRecordedClosures({ items: [item], since: secondTag }, pmRoot)).size, 1);
  assert.equal((await resolveLateRecordedClosures({ items: [], gitCwd: cwd, dependencySinceRef: "v2021.12.4" }, pmRoot)).size, 0);
  const unverifiedTag = { ...windows[0]!, until: latestNote };
  assert.equal((await resolveLateRecordedClosures({ items: [item], releaseWindows: [unverifiedTag] }, pmRoot)).size, 0);


  t.mock.timers.enable({ apis: ["Date"], now: new Date(latestNote) });
  await runUpdate(item.id, { status: "open" }, { path: pmRoot, author: "fixture" });
  await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "already-published-reclose", mutations: [{ op: "finalize", id: item.id,
      set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
  });
  t.mock.timers.reset();

  const changelogPath = join(cwd, "CHANGELOG.md");
  const early = "# Changelog\n\n## 2021.12.4 - 2021-12-04\n\n- Original close (late-imported)\n";
  const evidence = { ...options, changelogPath, releaseWindows: [...windows,
    { heading: "2021.12.7 - 2021-12-07", releaseTag: "v2021.12.7", until: "2021-12-07T18:00:00Z" }] };
  writeFileSync(changelogPath, early);
  assert.equal((await resolveLateRecordedClosures(evidence, pmRoot)).size, 1);
  writeFileSync(changelogPath, early + "\n## 2021.12.7 - 2021-12-07\n\n- Reopened close (late-imported)\n");
  assert.equal((await resolveLateRecordedClosures(evidence, pmRoot)).size, 0, "the newer release already contains the second close");
});

for (const scenario of ["split completion clocks", "copied first close"] as const) {
  test(`late-recorded release cut retains the close with ${scenario}`, async t => {
    const cwd = gitFixtureDirectory(t, "pm-late-cut-");
    const pmRoot = join(cwd, ".agents/pm");
    const output = join(cwd, "CHANGELOG.md");
    const env = fixtureEnvironment();
    const git = textGitFixture(cwd, env);
    const copied = scenario === "copied first close";
    const original = copied ? releaseOne + "- Original close (late-cut)\n" : releaseOne;
    const prefix = "# Changelog\n\n";
    const id = "late-cut";
    const release = copied ? releaseTwo + original : original;
    const version = "2021.12.6";
    await startLateFixture(t, cwd, pmRoot);
    await importItem(pmRoot, id, "New close", copied, "v2021.12.2");
    writeFileSync(output, prefix + original);
    git("add", ".agents/pm", "CHANGELOG.md");
    commitAt(cwd, firstTag);
    git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");
    git("switch", "-c", "record-close");
    const closedAt = "2021-12-03T10:00:00Z";
    t.mock.timers.setTime(Date.parse(closedAt));
    if (copied) await runUpdate(id, { status: "open" }, { path: pmRoot, author: "fixture" });
    await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
      transactionId: "late-release-cut",
      mutations: [{ op: "finalize", id, set: { status: "closed", completed_at: oldClose, closed_at: copied ? oldClose : closedAt } }],
    });
    t.mock.timers.reset();
    git("add", ".agents/pm");
    commitAt(cwd, closedAt);
    git("switch", "main");
    const landedAt = "2021-12-04T10:00:00Z";
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-edit", "record-close"], {
      cwd, env: childEnvironment({ ...env, GIT_AUTHOR_DATE: landedAt, GIT_COMMITTER_DATE: landedAt }), stdio: "pipe",
    });
    if (copied) {
      writeFileSync(output, prefix + release);
      git("add", "CHANGELOG.md");
      commitAt(cwd, secondTag);
      git("-c", "tag.gpgsign=false", "tag", "v2021.12.4");
    }

    const fullArgs = ["--all-release-tags", "--include-empty", "--release-version-from-package", "--date-from-version"];
    const cli = (...args: string[]) => runNodeFixture([resolve("src/cli.ts"),
      "--pm-root=.agents/pm", "--respect-item-release", ...args], cwd, env);
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: copied ? "2021.12.4" : "2021.12.2" }));
    const preview = cli(...fullArgs);
    assert.equal(preview.status, 0, preview.stderr);
    const pending = readFileSync(output, "utf8");
    assert.equal(pending.match(/^- New close \(late-cut\) \(recorded late, declared release v2021\.12\.2\)$/gmu)?.length, 1, pending);
    assert.match(pending, /## Unreleased\n[\s\S]*New close/u);

    /** Re-read tagged attribution whenever the fixture changes its release line. */
    const recorded = async (extraWindows: ChangelogReleaseWindow[] = []) => {
      const tracker = await readTrackerReleaseSnapshot(pmRoot);
      return resolveLateRecordedClosures({
        items: [...tracker.items], releaseWindows: [...resolveReleaseTagWindows({ cwd }), ...extraWindows],
        gitCwd: cwd, changelogPath: output,
      }, pmRoot);
    };
    if (!copied) {
      const untagged = { heading: "2021.12.3 - 2021-12-03", until: "2021-12-03T09:00:00Z" };
      assert.deepEqual([...(await recorded([untagged])).values()], [new Date(landedAt).toISOString()]);
      git("add", "CHANGELOG.md");
      commitAt(cwd, "2021-12-05T10:00:00Z");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
    }

    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
    const prepared = cli(...fullArgs);
    assert.equal(prepared.status, 0, prepared.stderr);
    const next = readFileSync(output, "utf8");
    assert.equal(next, pending.replace("## Unreleased", `## ${version} - 2021-12-06`));
    assert.ok(next.endsWith(release));
    const strict = cli(...fullArgs, "--check-pending");
    assert.equal(strict.status, 0, strict.stderr);
    const notes = cli("--since-previous-tag", `--release-version=${version}`, "--stdout");
    assert.equal(notes.status, 0, notes.stderr);
    assert.equal(notes.stdout.match(/^- New close \(late-cut\) \(recorded late, declared release v2021\.12\.2\)$/gmu)?.length, 1, notes.stdout);
    const structured = cli(...fullArgs, "--changelog-json");
    assert.equal(structured.status, 0, structured.stderr);
    const document = JSON.parse(structured.stdout) as ChangelogDocument;
    assert.deepEqual(document.releases.find(row => row.version === version)
      ?.sections.flatMap(section => section.items.map(item => item.id)), [id]);

    installBuiltExtension(pmRoot, true);
    for (const json of [true, false]) {
      const host = (...flags: string[]) => runNodeFixture([
        resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot, ...(json ? ["--json"] : []),
        "changelog", "generate", "--respect-item-release", ...fullArgs, ...flags,
      ], cwd, env);
      const hosted = host("--check-preview");
      assert.equal(hosted.status, 0, hosted.stderr);
      assert.equal((decodeReport(hosted.stdout, json) as { changelog: string }).changelog, next);
      if (!copied) {
        git("config", "diff.orderFile", "missing-order-file");
        try {
          const refused = host("--check-pending");
          assert.equal(refused.status, 1, refused.stderr);
          assert.equal((decodeReport(refused.stdout, json) as { code: string }).code, "unreleased_item_omitted");
        } finally {
          git("config", "--unset", "diff.orderFile");
        }
      }
    }
    if (!copied) {
      git("config", "diff.orderFile", "missing-order-file");
      // HEAD has the pending entry, while the worktree already has a broken
      // draft. Comparing only the two prepared files would accept these bytes.
      const dropped = next.replace(/### Added\n\n- New close \(late-cut\) \(recorded late, declared release v2021\.12\.2\)\n\n/u, "No changes.\n\n");
      assert.notEqual(dropped, next);
      writeFileSync(output, dropped);
      for (const flag of [undefined, "--check-pending"] as const) {
        const refused = cli(...fullArgs, ...(flag ? [flag] : []));
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /unreleased_item_omitted.*late-cut/u);
        assert.equal(readFileSync(output, "utf8"), dropped);
      }
      git("config", "--unset", "diff.orderFile");
      git("add", "CHANGELOG.md");
      commitAt(cwd, latestNote);
      git("config", "diff.orderFile", "missing-order-file");
      const committedDraft = cli(...fullArgs, "--check-pending");
      assert.equal(committedDraft.status, 1, committedDraft.stderr);
      assert.match(committedDraft.stderr, /unreleased_item_omitted.*late-cut/u);
      assert.equal(readFileSync(output, "utf8"), dropped);
      git("config", "--unset", "diff.orderFile");
      git("-c", "tag.gpgsign=false", "tag", "v2021.12.7");
      assert.equal((await recorded()).size, 0, "a later published window already covers the closure clock");
    } else {
      // Publishing an additional bullet under the old heading records a
      // new occurrence, even if its wording matches the first close.
      writeFileSync(output, prefix + "## 2021.12.6 - 2021-12-06\n\nNo changes.\n\n" + release + "- Original close (late-cut)\n");
      git("add", "CHANGELOG.md");
      commitAt(cwd, recordedAt);
      git("-c", "tag.gpgsign=false", "tag", "v2021.12.6");
      const shipped = cli(...fullArgs, "--check-preview");
      assert.equal(shipped.status, 0, shipped.stderr);
      assert.doesNotMatch(shipped.stdout, /## Unreleased/u);
      assert.equal(shipped.stdout.match(/^- Original close \(late-cut\)$/gmu)?.length, 2);
    }
  });
}



test("release preparation preserves a reclosed entry in an untagged section after history redaction", async t => {
  const cwd = gitFixtureDirectory(t, "pm-untagged-close-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const env = fixtureEnvironment();
  const git = textGitFixture(cwd, env);
  const id = "late-untagged";
  const bullet = "- Published close (late-untagged)";
  const original = "# Changelog\n\n## 2021.12.1 - 2021-12-01\n\n" + bullet + "\n";
  const client = new PmClient({ pmRoot, author: "fixture", noExtensions: true });
  const closeAt = "2021-12-01T10:06:00Z";
  const redactedAt = "2021-12-03T10:00:00Z";
  await startLateFixture(t, cwd, pmRoot);
  await importItem(pmRoot, id, "Published close", true);
  await runUpdate(id, { status: "open", description: "synthetic history marker" }, { path: pmRoot, author: "fixture" });
  t.mock.timers.setTime(Date.parse(closeAt));
  await client.commitItemMutations({
    transactionId: "untagged-reclose",
    mutations: [{ op: "finalize", id, set: { status: "closed", closed_at: closeAt } }],
  });
  writeFileSync(output, original);
  git("add", ".agents/pm", "CHANGELOG.md");
  commitAt(cwd, "2021-12-01T12:00:00Z");

  const prefix = "# Changelog\n\n";
  const historyPath = join(cwd, "HISTORY.md");
  writeFileSync(historyPath, prefix + releaseOne);
  writeFileSync(output, prefix + releaseOne + "\n" + original.slice(prefix.length));
  git("add", "CHANGELOG.md", "HISTORY.md");
  commitAt(cwd, firstTag);
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");

  t.mock.timers.setTime(Date.parse(redactedAt));
  const result = await client.historyRedact(id, { literal: "synthetic history marker", replacement: "redacted", force: true });
  assert.equal(result.changed, true);
  t.mock.timers.reset();
  writeFileSync(output, "# Changelog\n\n" + releaseTwo + readFileSync(output, "utf8").slice("# Changelog\n\n".length));
  git("add", ".agents/pm", "CHANGELOG.md");
  commitAt(cwd, secondTag);
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.4");

  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2021.12.6" }));
  const cutArgs = ["--respect-item-release", "--mode=prepend", "--output=CHANGELOG.md", "--since-previous-tag",
    "--until-release-tag", "--release-version-from-package", "--date-from-version", "--include-empty"];
  const separateHistory = "--history-path=HISTORY.md";
  for (const history of [[], [separateHistory]]) {
    const cut = runNodeFixture([resolve("src/cli.ts"), "--pm-root=.agents/pm", ...cutArgs, ...history], cwd, env);
    assert.equal(cut.status, 0, cut.stderr);
    const prepared = readFileSync(output, "utf8");
    assert.match(prepared, /## 2021\.12\.6 - 2021-12-06\n\nNo changes\./u);
    assert.equal(prepared.split(bullet).length - 1, 1, prepared);
    assert.ok(prepared.endsWith(original.slice(prefix.length)));
  }

  const prepared = readFileSync(output, "utf8");
  writeFileSync(output, git("show", "HEAD:CHANGELOG.md") + "\n");
  installBuiltExtension(pmRoot, true);
  const hosted = runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot,
    "changelog", "generate", ...cutArgs, separateHistory], cwd, env);
  assert.equal(hosted.status, 0, hosted.stderr);
  assert.equal(readFileSync(output, "utf8"), prepared);
});

/** Record a close on one branch and land it after a tag cut on main. */
async function reviewCloseFixture(t: TestContext, reclose = false, taggedHeading = false, declaredRelease?: string, landingDate = latestNote) {
  const cwd = gitFixtureDirectory(t, "pm-review-close-");
  const pmRoot = join(cwd, ".agents/pm");
  const environment = fixtureEnvironment();
  const git = textGitFixture(cwd, environment);
  const id = "late-review";
  const oldHeading = "## 2021.12.1 - 2021-12-01";
  const tagHeading = "## 2021.12.4 - 2021-12-04";
  const known = "# Changelog\n\n" + tagHeading + "\n\n";
  const oldNote = "- Original note (late-review)\n";
  const stale = known + "No changes.\n\n" + oldHeading + "\n\n" + oldNote;
  const history = reclose ? (taggedHeading ? known + oldNote : stale) : known + "No changes.\n";
  const historyPath = join(cwd, "HISTORY.md");
  await startLateFixture(t, cwd, pmRoot);
  await importItem(pmRoot, id, "Late review close", reclose, declaredRelease);
  writeFileSync(historyPath, history);
  git("add", ".agents/pm", "HISTORY.md");
  commitAt(cwd, firstTag);
  git("switch", "-c", "record-close");
  const closedAt = reclose ? "2021-12-03T10:00:00Z" : recordedAt;
  t.mock.timers.setTime(Date.parse(closedAt));
  if (reclose) await runUpdate(id, { status: "open" }, { path: pmRoot, author: "fixture" });
  await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "review-close",
    mutations: [{ op: "finalize", id, set: { status: "closed", completed_at: oldClose, closed_at: oldClose } }],
  });
  t.mock.timers.reset();
  git("add", ".agents/pm");
  commitAt(cwd, closedAt);
  git("switch", "main");
  writeFileSync(join(cwd, "tag-marker"), "");
  git("add", "tag-marker");
  commitAt(cwd, secondTag);
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.4");
  const mergeEnv = { ...environment, GIT_COMMITTER_DATE: landingDate, GIT_AUTHOR_DATE: landingDate };
  textGitFixture(cwd, mergeEnv)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-edit", "record-close");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2021.12.8" }));
  const common = ["--history-path=HISTORY.md", "--respect-item-release", "--include-empty",
    "--release-version-from-package", "--date-from-version"];
  installBuiltExtension(pmRoot, true);
  /** Invoke either command against this fixture's tracker and release history. */
  const run = (command: "cli" | "generate" | "export", ...flags: string[]) => runNodeFixture(
    command === "cli"
      ? [resolve("src/cli.ts"), "--pm-root=.agents/pm", ...common, ...flags]
      : [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", pmRoot, "--json",
        "changelog", command, ...common, ...flags], cwd, environment,
  );
  return { cwd, git, run, stale };
}

test("review 2 projections ignore unused destinations", async t => {
  const { cwd, run, stale } = await reviewCloseFixture(t);
  mkdirSync(join(cwd, "unused"));
  writeFileSync(join(cwd, "stale.md"), stale);
  for (const command of ["cli", "generate"] as const) {
    for (const projection of ["--summary", "--changelog-json"]) {
      const flags = ["--since-previous-tag", "--mode=prepend", projection];
      const fresh = run(command, ...flags);
      assert.equal(fresh.status, 0, fresh.stderr);
      for (const output of ["unused", "stale.md"]) {
        const projected = run(command, ...flags, `--output=${output}`);
        assert.equal(projected.status, 0, projected.stderr);
        assert.equal(projected.stdout, fresh.stdout);
      }
    }
  }
});

for (const tagged of [true, false]) {
  test(`review ${tagged ? 3 : 5} preserves a reclose merged after an older note's tag`, async t => {
    const { cwd, git, run } = await reviewCloseFixture(t, true, tagged);
    /** A later tag containing the same old bullet must not move its cutoff. */
    const verifyCut = () => {
      const result = run("cli", "--since-previous-tag", "--stdout");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^- Late review close \(late-review\)$/mu);
    };
    verifyCut();
    if (!tagged) {
      writeFileSync(join(cwd, "tag-marker"), "second cut");
      git("add", "tag-marker");
      commitAt(cwd, "2021-12-07T11:00:00Z");
      git("-c", "tag.gpgsign=false", "tag", "v2021.12.7");
      verifyCut();
    }
  });
}

for (const scenario of [1, 4]) {
  test(`review ${scenario} uses only publication evidence retained by the command`, async t => {
    const { cwd, run, stale } = await reviewCloseFixture(t, false, false, scenario === 4 ? "v2021.12.4" : undefined);
    const output = join(cwd, "output.md");
    const flags = scenario === 4 ? ["--all-release-tags"] : ["--since-previous-tag"];
    if (scenario === 1) {
      const fresh = run("export", ...flags, "--output=fresh.md");
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.match(readFileSync(join(cwd, "fresh.md"), "utf8"), /Late review close/u);
    }
    for (const mode of scenario === 1 ? [[]] : [[], ["--mode=prepend"]]) {
      writeFileSync(output, stale);
      const result = run(scenario === 1 ? "export" : "cli", ...flags, ...mode, "--output=output.md");
      assert.equal(result.status, 0, result.stderr);
      const markdown = readFileSync(output, "utf8");
      assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);
      const note = "- Late review close (late-review)" + (scenario === 4 ? " (recorded late, declared release v2021.12.4)" : "");
      assert.ok(markdown.split("\n").includes(note), markdown);
    }
  });
}

test("release cut retains eligible closed tracker notes in an SDK write without Git", t => {
  const cwd = gitFixtureDirectory(t, "pm-unreleased-guard-");
  const output = join(cwd, "CHANGELOG.md");
  const notes = "# Changelog\n\n## Unreleased\n\n- Pending close (late-cut)\n- In progress (active)\n";
  const old = { heading: "2021.12.2", releaseTag: "v2021.12.2", until: firstTag };
  const pending = { heading: "2021.12.6", releaseTag: "v2021.12.6", pending: true } as const;
  const active = { id: "active", title: "In progress", status: "in_progress", release: old.releaseTag };
  const anonymous = { title: "No tracker ID", status: "closed" };
  const done = { id: "late-cut", title: "Pending close", status: "closed", release: old.releaseTag };
  writeFileSync(output, notes);
  const options = { output, includeStatuses: ["closed", "in_progress"], releaseWindows: [pending, old] };
  assert.throws(() => writeChangelog({ ...options, items: [active, anonymous, done] }), error =>
    error instanceof ChangelogOmissionError && error.code === "unreleased_item_omitted" && error.message.includes("late-cut"));
  assert.equal(readFileSync(output, "utf8"), notes);
  const written = writeChangelog({ ...options, items: [active, anonymous, { ...done, release: pending.releaseTag }] });
  assert.match(written.markdown, /## 2021\.12\.6[\s\S]*Pending close/u);

  writeFileSync(output, notes);
  const historical = writeChangelog({ ...options, items: [{ ...done, release: pending.releaseTag }] }, "2026.11.29");
  assert.match(historical.markdown, /## 2021\.12\.6[\s\S]*Pending close \(late-cut\)/u);
  assert.equal(readFileSync(output, "utf8"), historical.markdown);
});

test("late release declarations reach Markdown, the SDK and both host formats", async t => {
  const cwd = gitFixtureDirectory(t, "pm-late-declaration-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const env = fixtureEnvironment();
  const git = textGitFixture(cwd, env);
  await startLateFixture(t, cwd, pmRoot);
  writeFileSync(output, "# Changelog\n\n" + releaseOne);
  git("add", "CHANGELOG.md");
  commitAt(cwd, firstTag);
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");
  t.mock.timers.setTime(Date.parse(recordedAt));
  await importItem(pmRoot, "late-declared", "Backfilled fix", true, "v2021.12.2");
  await importItem(pmRoot, "late-none", "No declaration", true);
  await importItem(pmRoot, "late-own", "Own release", true, "v2021.12.8");
  await importItem(pmRoot, "late-unknown", "Unknown release", true, "v2021.12.99");
  t.mock.timers.reset();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2021.12.8" }));
  git("add", ".agents/pm", "package.json");
  commitAt(cwd, latestNote);

  const releaseArgs = ["--all-release-tags", "--include-empty",
    "--respect-item-release", "--release-version-from-package", "--date-from-version"];
  const args = ["--pm-arg=--pm-path", "--pm-arg=.agents/pm", ...releaseArgs];
  const cli = (...flags: string[]) => runNodeFixture([resolve("src/cli.ts"), ...args, ...flags], cwd, env);
  // Generated from this tracker with the pm-changelog 2026.12.22 npm package and the same release flags.
  const legacy = readFileSync(new URL("./fixtures/changelog-2026.12.22-late-declaration.md", import.meta.url), "utf8");
  writeFileSync(output, legacy);
  const check = cli("--check");
  assert.equal(check.status, 0, check.stderr);
  const singleArgs = args.filter(flag => flag !== "--all-release-tags");
  const single = runNodeFixture([resolve("src/cli.ts"), ...singleArgs, "--mode=prepend",
    "--since-previous-tag", "--until-release-tag", "--check"], cwd, env);
  assert.equal(single.status, 0, single.stderr);
  assert.equal(readFileSync(output, "utf8"), legacy);
  const strict = cli("--check-pending");
  assert.equal(strict.status, 1, strict.stderr);
  const preview = cli("--check-preview");
  assert.equal(preview.status, 0, preview.stderr);
  const marked = " (recorded late, declared release v2021.12.2)";
  assert.equal(preview.stdout, legacy.replace("(late-declared)", "(late-declared)" + marked));

  const { items } = await readTrackerReleaseSnapshot(pmRoot);
  const releaseWindows = resolveReleaseTagWindows({ cwd, pendingVersion: "2021.12.8", pendingTimestamp: "2021-12-08" });
  const request = { items: [...items], releaseWindows, gitCwd: cwd, changelogPath: output, includeEmpty: true };
  const lateRecordedClosures = await resolveLateRecordedClosures(request, pmRoot);
  assert.deepEqual([...lateRecordedClosures.keys()].map(item => item.id).sort(),
    ["late-declared", "late-none", "late-own", "late-unknown"]);
  const options = { ...request, lateRecordedClosures };
  const sdk = createChangelog(options);
  assert.equal(sdk.sections.flatMap(section => section.items).find(item => item.id === "late-declared")?.late_declared_release, "v2021.12.2");
  assert.doesNotMatch(createChangelog(options, undefined, "2026.12.19").markdown, /recorded late/u);
  const singleCheck = writeChangelog({ ...options, releaseWindows: undefined, output, mode: "prepend",
    version: "2021.12.8", date: "2021-12-08", pendingRelease: true, dependencySinceRef: "v2021.12.2",
    since: firstTag, respectItemRelease: true, check: true });
  assert.equal(singleCheck.classification, "pending_only");

  /** Assert the same optional field after either serialization. */
  const checkDocument = (document: ChangelogDocument) => {
    const rows = document.releases.flatMap(release => release.sections.flatMap(section => section.items));
    assert.deepEqual(rows.filter(row => Object.hasOwn(row, "late_declared_release"))
      .map(row => [row.id, row.late_declared_release]), [["late-declared", "v2021.12.2"]]);
  };
  checkDocument(buildChangelogDocument(options));
  const json = cli("--changelog-json");
  assert.equal(json.status, 0, json.stderr);
  checkDocument(JSON.parse(json.stdout) as ChangelogDocument);
  const activation = await activateChangelogFixture(extension);
  for (const [json, outputFormat, format] of [[false, "toon", "md"], [true, "toon", "md"], [false, "toon", "json"]] as const) {
    const report = await readRegisteredReport(activation.commands, {
      pmRoot, command: "changelog generate", global: { json, outputFormat },
      options: { "all-release-tags": true, "include-empty": true, "respect-item-release": true,
        "release-version-from-package": true, "date-from-version": true, "changelog-json": true, format },
    }, json || format === "json") as { document: ChangelogDocument };
    checkDocument(report.document);
  }
  installBuiltExtension(pmRoot, true);
  for (const json of [true, false]) {
    const host = runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
      "--pm-path", pmRoot, ...(json ? ["--json"] : ["--output-format", "toon"]), "changelog", "generate",
      ...releaseArgs, "--changelog-json"], cwd, env);
    assert.equal(host.status, 0, host.stderr);
    checkDocument((decodeReport(host.stdout, json) as { document: ChangelogDocument }).document);
  }

  for (const [index, published] of [legacy, preview.stdout].entries()) {
    writeFileSync(output, published);
    git("add", "CHANGELOG.md");
    commitAt(cwd, `2021-12-08T1${index}:00:00Z`);
    git("-c", "tag.gpgsign=false", "tag", "--force", "v2021.12.8");
    const repeated = cli("--check-preview", "--fail-on-omitted");
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(repeated.stdout, published, "both tagged versions retain their exact bodies and order");
  }
});

test("late release declarations escape untrusted tag text", () => {
  const release = "v2021.12.2-<img\r\n# [x](https://example.invalid) `x` &copy; ~~x~~>";
  const item: PmItem = { id: "late-hostile", title: "Backfill", status: "closed", metadata: { release } };
  const result = createChangelog({
    items: [item],
    releaseWindows: [{ heading: "Unreleased" }, { heading: "2021.12.2", releaseTag: release, until: firstTag }],
    lateRecordedClosures: new Map([[item, recordedAt]]),
  });
  assert.equal(result.markdown.split("\n").find(line => line.startsWith("- Backfill")),
    "- Backfill (late-hostile) (recorded late, declared release v2021.12.2-\\<img \\# \\[x\\]\\(https\\://example.invalid\\) \\`x\\` \\&copy; \\~\\~x\\~\\~\\>)");
  assert.equal(result.markdown.match(/^## /gmu)?.length, 1);
});

test("parentheses in a late declaration cannot supply a missing tracker reference", t => {
  const cwd = gitFixtureDirectory(t, "pm-late-unrelated-reference-");
  const path = join(cwd, "CHANGELOG.md");
  writeFileSync(path, "# Changelog\n\n## 2021.12.4\n\n"
    + String.raw`- Real entry (late-real) (recorded late, declared release v2021.12.2- \(late-missing\))` + "\n");
  const windows = [{ heading: "2021.12.4", releaseTag: "v2021.12.4", until: secondTag }];
  const real = { id: "late-real", title: "Real entry" };
  const missing = { id: "late-missing", title: "Unrelated entry" };
  const { items } = publishedChangelogItems({ items: [real, missing], changelogPath: path, releaseWindows: windows }, windows);
  assert.deepEqual([...items.keys()], [real]);
});

test("single-release checks reject a missing item in the prepared section", t => {
  const cwd = gitFixtureDirectory(t, "pm-single-pending-check-");
  const output = join(cwd, "CHANGELOG.md");
  const existing = "# Changelog\n\n## 2021.12.8\n\n### Added\n\n- Present (present)\n";
  writeFileSync(output, existing);
  const items = [{ title: "Present", id: "present", status: "closed", type: "Feature" },
    { title: "Missing", id: "missing", status: "closed", type: "Feature" }];
  const options = { items, output, version: "2021.12.8", pendingRelease: true, mode: "prepend", check: true } as const;
  const checked = writeChangelog(options);
  assert.match(checked.markdown, /- Missing \(missing\)/u);
  assert.equal(checked.changed, true);
  assert.equal(checked.classification, undefined);
  assert.equal(readFileSync(output, "utf8"), existing);
  const allTags = writeChangelog({ ...options, releaseWindows: [{ heading: "2021.12.8", pending: true }] });
  assert.equal(allTags.classification, "pending_only");
});

test("late release backslashes round-trip literally through prose and entry matching", () => {
  const release = String.raw`v2021.12.2-\\demo\<\&\~\:`;
  const item: PmItem = { id: "late-slashes", title: "Backfill", description: "Preview of the repair", status: "closed", release };
  const options = {
    items: [item],
    releaseWindows: [{ heading: "Unreleased" }, { heading: "2021.12.2", releaseTag: release, until: firstTag }],
    bodyPreview: 40,
  };
  const plain = createChangelog(options).markdown;
  const marked = createChangelog({ ...options, lateRecordedClosures: new Map([[item, recordedAt]]) }).markdown;
  const bullet = readRelocationEntries(marked)[0]!;
  const paragraph = bullet.item.children[0];
  assert.ok(paragraph?.type === "paragraph");
  assert.deepEqual(paragraph.children.map(part => part.type === "text" ? part.value : part.type),
    [`Backfill (late-slashes) — Preview of the repair (recorded late, declared release ${release})`]);
  assert.equal(publicationEntryFingerprint(bullet), publicationEntryFingerprint(readRelocationEntries(plain)[0]!));
  assert.equal(fromMarkdown(marked).children.filter(node => node.type === "heading").length, 3);
});

test("single-release checks accept marker-only drift for block-forming titles", t => {
  const output = join(gitFixtureDirectory(t, "pm-late-block-title-"), "CHANGELOG.md");
  const version = "2021.12.8";
  for (const prefix of ["1. ", "1) ", "- ", "+ ", "# ", "> ", "`retry` "]) {
    const items = [{ title: prefix + "Retry the upload", id: "retry", status: "closed" }];
    const options = { items, output, version, pendingRelease: true, mode: "prepend", check: true } as const;
    const { markdown } = createChangelog(options);
    const existing = markdown.replace(/^- .+$/mu, "$& (recorded late, declared release v2021.12.2)");
    assert.notEqual(existing, markdown);
    writeFileSync(output, existing);
    assert.equal(writeChangelog(options).classification, "pending_only", prefix);
    assert.equal(writeChangelog({ ...options, checkPending: true }).changed, true, prefix);
  }
});

test("an empty release window list shares the single-release marker allowance", t => {
  const cwd = gitFixtureDirectory(t, "pm-late-empty-window-");
  initGitFixture(cwd);
  const git = textGitFixture(cwd, { ...fixtureEnvironment(), ...fixtureGitIdentity });
  git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Published release");
  git("-c", "tag.gpgsign=false", "tag", "v2021.12.2");
  const item = { title: "Retry the upload", id: "retry", status: "closed", release: "v2021.12.2" };
  const output = join(cwd, "CHANGELOG.md");
  const options: WriteChangelogOptions = { items: [item], gitCwd: cwd, output, version: "2021.12.8", pendingRelease: true, mode: "prepend", check: true };
  writeFileSync(output, createChangelog(options).markdown);
  const marked = { ...options, lateRecordedClosures: new Map([[item, recordedAt]]) };
  const single = writeChangelog(marked);
  assert.equal(single.classification, "pending_only");
  assert.match(single.message!, /Ignored late release markers/u);
  assert.deepEqual(writeChangelog({ ...marked, releaseWindows: [] }), single);
  assert.equal(writeChangelog({ ...marked, releaseWindows: [], checkPending: true }).changed, true);
});

test("late closure rendering keeps note fields on one line", () => {
  const item: PmItem = { id: "retry-item", title: "Retry\r\nthe upload", status: "closed", type: "Feature",
    release: "v2021.12.2", milestone: "Retry\rplan", close_reason: "Retry\u2028the upload",
    body: "Preview\u2029of the repair", url: "https://example.invalid/retry\nupload" };
  const options = {
    releaseWindows: [{ heading: "Unreleased" }, { heading: "2021.12.2", releaseTag: item.release, until: firstTag }],
    includeMetadata: true, includeLinks: true, bodyPreview: 40, entryFrom: "close_reason" as const,
  };
  const contract = { ...item, contract_change: { before: "Give\nup", after: "Try\ragain", migrate: "Retry\u2028uploads" } };
  for (const [row, itemUrlBase] of [[item, undefined], [contract, "https://example.invalid/tracker"]] as const) {
    const { markdown } = createChangelog({ ...options, items: [row], itemUrlBase, lateRecordedClosures: new Map([[row, recordedAt]]) });
    const entry = readRelocationEntries(markdown)[0]!;
    assert.doesNotMatch(entry.markdown, /[\r\n\u2028\u2029]/u);
    assert.match(entry.markdown, /retry-item.*milestone:Retry plan.*\[link\].*Preview of the repair.*recorded late, declared release v2021\.12\.2\)$/u);
    if (itemUrlBase) assert.match(entry.markdown, /Give up → Try again\. Migrate: Retry uploads.*tracker.*retry-item\.toon/u);
  }
});

const attributionTitle = "# Changelog\n\n";
const attributionFirst = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- First (late-first)\n";
const attributionFull = ["--all-release-tags", "--include-empty", "--release-version-from-package", "--date-from-version"];

/** Create a real tagged tracker and an invocation bound to its scratch worktree. */
async function attributionFixture(t: TestContext, version = "2021.12.7") {
  const cwd = gitFixtureDirectory(t, "pm-release-attribution-");
  const pmRoot = join(cwd, ".agents/pm");
  const env = fixtureEnvironment();
  const git = textGitFixture(cwd, env);
  await startLateFixture(t, cwd, pmRoot);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  const cli = (...args: string[]) => runNodeFixture([resolve("src/cli.ts"),
    "--pm-root=.agents/pm", "--respect-item-release", ...args], cwd, env);
  const commit = (date: string) => {
    git("add", ".agents/pm", "package.json", "CHANGELOG.md");
    commitAt(cwd, date);
  };
  const publish = (tag: string, date: string) => {
    commit(date);
    git("-c", "tag.gpgsign=false", "tag", tag);
  };
  const close = async (id: string, recorded: string, completed = recorded) => {
    t.mock.timers.setTime(Date.parse(recorded));
    await new PmClient({ pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
      transactionId: `attribution-${id}`,
      mutations: [{ op: "finalize", id, set: { status: "closed", closed_at: recorded, completed_at: completed } }],
    });
  };
  const output = join(cwd, "CHANGELOG.md");
  return { cwd, pmRoot, output, cli, git, commit, publish, close };
}

test("#571 stale branch base cannot veto a note already in a published section", async t => {
  const f = await attributionFixture(t);
  await importItem(f.pmRoot, "late-first", "First", true, "v2021.12.2");
  await importItem(f.pmRoot, "late-a", "Already published");
  writeFileSync(f.output, attributionTitle + attributionFirst);
  f.publish("v2021.12.2", firstTag);
  const bullet = "- Already published (late-a)\n";
  writeFileSync(f.output, attributionTitle + "## Unreleased\n\n" + bullet + "\n" + attributionFirst);
  f.commit("2021-12-03T10:00:00Z");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await f.close("late-a", "2021-12-04T10:00:00Z");
  const published = "## 2021.12.4 - 2021-12-04\n\n" + bullet + "\n" + attributionFirst;
  writeFileSync(f.output, attributionTitle + published);
  f.publish("v2021.12.4", secondTag);
  t.mock.timers.reset();

  const written = f.cli(...attributionFull, "--output=CHANGELOG.md");
  assert.equal(written.status, 0, written.stderr);
  assert.ok(readFileSync(f.output, "utf8").endsWith(published));
});

const attributionPending = "\n\n### Other\n\n- Early close (late-a)\n- Late close (late-b)\n\n" + attributionFirst;

/** Publish one release, then record two notes in the next Unreleased section. */
async function attributionPendingFixture(t: TestContext) {
  const f = await attributionFixture(t);
  await importItem(f.pmRoot, "late-first", "First", true, "v2021.12.2");
  writeFileSync(f.output, attributionTitle + attributionFirst);
  f.publish("v2021.12.2", firstTag);
  await importItem(f.pmRoot, "late-a", "Early close");
  await importItem(f.pmRoot, "late-b", "Late close");
  await f.close("late-a", recordedAt);
  await f.close("late-b", "2021-12-06T11:00:00Z");
  t.mock.timers.reset();
  writeFileSync(f.output, attributionTitle + "## Unreleased" + attributionPending);
  f.commit("2021-12-06T12:00:00Z");
  return f;
}

for (const bound of ["since", "until"] as const) {
  test(`#571 an explicit --${bound} can exclude a previously pending note`, async t => {
    const f = await attributionPendingFixture(t);
    const written = f.cli("--since-previous-tag", "--release-version=2021.12.7", "--date=2021-12-07",
      `--${bound}=2021-12-06T10:30:00Z`);
    assert.equal(written.status, 0, written.stderr);
    const prepared = readFileSync(f.output, "utf8").split("## 2021.12.2", 1)[0]!;
    const [present, excluded] = bound === "since" ? ["late-b", "late-a"] : ["late-a", "late-b"];
    assert.ok(prepared.includes(`(${present})`), prepared);
    assert.ok(!prepared.includes(`(${excluded})`), prepared);
  });
}

/** Capture an old-release assignment independently of the late-close resolver. */
async function attributionOmissionFixture(t: TestContext, otherTitle?: string,
  item: { id: string; title: string; release?: string } = { id: "late-cut", title: "Pending close", release: "v2021.12.2" },
) {
  const f = await attributionFixture(t);
  await importItem(f.pmRoot, "late-first", "First", true, "v2021.12.2");
  await importItem(f.pmRoot, item.id, item.title, true, item.release);
  if (otherTitle) await importItem(f.pmRoot, "late-other", otherTitle, true, "v2021.12.7");
  writeFileSync(f.output, attributionTitle + attributionFirst);
  f.publish("v2021.12.2", firstTag);
  t.mock.timers.reset();
  const { items } = await readTrackerReleaseSnapshot(f.pmRoot);
  writeFileSync(join(f.cwd, "items.json"), JSON.stringify(items));
  const pending = attributionTitle + `## Unreleased\n\n- ${item.title} (${item.id})\n\n` + attributionFirst;
  return { ...f, pending, items };
}

test("#571 since-version can exclude an older section with a previously pending item", async t => {
  const f = await attributionOmissionFixture(t);
  writeFileSync(f.output, f.pending);

  const written = f.cli(...attributionFull, "--input=items.json", "--since-version=2021.12.7");
  assert.equal(written.status, 0, written.stderr);
  assert.doesNotMatch(readFileSync(f.output, "utf8"), /Pending close/u);
});

for (const separateHistory of [true, false]) {
  const scenario = separateHistory ? "a staged write protects notes in the destination" : "parentheses in a title cannot stand in for a missing ID";
  test(`#571 ${scenario}`, async t => {
    const f = await attributionOmissionFixture(t, separateHistory ? "Other pending note" : "Fix display (late-cut)");
    const output = separateHistory ? join(f.cwd, "draft.md") : f.output;
    writeFileSync(output, f.pending);
    const paths = separateHistory ? ["--history-path=CHANGELOG.md", "--output=draft.md"] : [];
    const written = f.cli(...attributionFull, "--input=items.json", ...paths);
    assert.equal(written.status, 1, written.stderr + readFileSync(output, "utf8"));
    assert.match(written.stderr, /unreleased_item_omitted.*late-cut/u);
    assert.equal(readFileSync(output, "utf8"), f.pending);
  });
}

test("#571 plain check rejects a dropped note already visible at HEAD", async t => {
  const f = await attributionPendingFixture(t);
  const draft = attributionTitle + "## 2021.12.7 - 2021-12-07" + attributionPending.replace("- Early close (late-a)\n", "");
  writeFileSync(f.output, draft);

  const checked = f.cli(...attributionFull, "--check");
  assert.equal(checked.status, 1, checked.stderr);
  assert.match(checked.stderr, /unreleased_item_omitted.*late-a/u);
  assert.equal(readFileSync(f.output, "utf8"), draft);
  const preview = f.cli(...attributionFull, "--check-preview");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Early close \(late-a\)/u);
});

test("#571 an identical restored bullet starts a new publication occurrence", async t => {
  const f = await attributionFixture(t, "2021.12.8");
  await importItem(f.pmRoot, "late-first", "First", true);
  writeFileSync(f.output, attributionTitle + attributionFirst);
  f.publish("v2021.12.2", firstTag);
  const next = "## 2021.12.4 - 2021-12-04\n\nNo changes.\n\n";
  writeFileSync(f.output, attributionTitle + next + attributionFirst.replace("- First (late-first)", "No changes."));
  f.publish("v2021.12.4", secondTag);
  t.mock.timers.setTime(Date.parse("2021-12-05T12:00:00Z"));
  await runUpdate("late-first", { status: "open" }, { path: f.pmRoot, author: "fixture" });
  t.mock.timers.setTime(Date.parse("2021-12-05T13:00:00Z"));
  await new PmClient({ pmRoot: f.pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "restored-reclose",
    mutations: [{ op: "finalize", id: "late-first", set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
  });
  f.commit("2021-12-05T14:00:00Z");
  t.mock.timers.reset();
  writeFileSync(f.output, attributionTitle + "## 2021.12.6 - 2021-12-06\n\nNo changes.\n\n" + next + attributionFirst);
  f.publish("v2021.12.6", recordedAt);
  const preview = f.cli(...attributionFull, "--stdout");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout.match(/\(late-first\)/gu)?.length, 1, preview.stdout);
  assert.ok(preview.stdout.endsWith(attributionFirst), preview.stdout);
});

test("#571 a second-parent maintenance tag cannot hide a first-parent close", async t => {
  const f = await attributionFixture(t, "2021.12.2");
  await importItem(f.pmRoot, "late-first", "First", true, "v2021.12.2");
  await importItem(f.pmRoot, "late-cut", "New close", false, "v2021.12.2");
  writeFileSync(f.output, attributionTitle + attributionFirst);
  f.publish("v2021.12.2", firstTag);
  const closedAt = "2021-12-03T10:00:00Z";
  await f.close("late-cut", closedAt, oldClose);
  f.commit(closedAt);
  t.mock.timers.reset();
  f.git("switch", "-c", "maintenance");
  writeFileSync(join(f.cwd, "maintenance"), "Maintenance\n");
  f.git("add", "maintenance");
  f.publish("v2021.12.3", secondTag);
  f.git("switch", "main");
  textGitFixture(f.cwd, { ...fixtureEnvironment(), GIT_AUTHOR_DATE: recordedAt, GIT_COMMITTER_DATE: recordedAt })(
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "merge", "--no-ff", "--no-edit", "maintenance",
  );

  const preview = f.cli(...attributionFull, "--stdout");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout.split(attributionFirst, 1)[0]!, /## Unreleased\n[\s\S]*New close \(late-cut\).*recorded late/u);
  assert.equal(preview.stdout.match(/\(late-cut\)/gu)?.length, 1, preview.stdout);
});

for (const preview of [true, false]) {
  test(`#571 ${preview ? "prepend preview" : "limited replace"} uses the retained destination note`, async t => {
    const { cwd, run, stale } = await reviewCloseFixture(t);
    const output = join(cwd, "output.md");
    writeFileSync(output, stale);
    const args = preview ? ["--since-previous-tag", "--stdout", "--mode=prepend"] : ["--all-release-tags", "--limit=1", "--mode=replace"];
    const generated = run("cli", ...args, "--output=output.md");
    assert.equal(generated.status, 0, generated.stderr);
    const markdown = preview ? generated.stdout : readFileSync(output, "utf8");
    assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);
    assert.ok(markdown.endsWith("## 2021.12.1 - 2021-12-01\n\n- Original note (late-review)\n"), markdown);
  });
}

test("#571 a tag can date a reclosed occurrence under an untagged heading", async t => {
  const f = await attributionFixture(t, "2021.12.8");
  const historyPath = join(f.cwd, "HISTORY.md");
  const prior = attributionTitle + "## 2021.12.4 - 2021-12-04\n\nNo changes.\n\n";
  await importItem(f.pmRoot, "late-first", "Reclosed work", true);
  writeFileSync(f.output, attributionTitle);
  writeFileSync(historyPath, prior);
  f.git("add", "HISTORY.md");
  f.commit(firstTag);
  f.git("switch", "-c", "reclose");
  t.mock.timers.setTime(Date.parse("2021-12-03T10:00:00Z"));
  await runUpdate("late-first", { status: "open" }, { path: f.pmRoot, author: "fixture" });
  await new PmClient({ pmRoot: f.pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "untagged-attribution-reclose",
    mutations: [{ op: "finalize", id: "late-first", set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
  });
  f.commit(recordedAt);
  t.mock.timers.reset();
  f.git("switch", "main");
  writeFileSync(historyPath, prior + "## 2021.12.5 - 2021-12-05\n\n- Original note (late-first)\n");
  f.git("add", "HISTORY.md");
  f.publish("v2021.12.7", latestNote);
  textGitFixture(f.cwd, { ...fixtureEnvironment(), GIT_AUTHOR_DATE: latestNote, GIT_COMMITTER_DATE: latestNote })(
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "merge", "--no-ff", "--no-edit", "reclose",
  );

  const written = f.cli("--history-path=HISTORY.md", "--since-previous-tag", "--output=draft.md",
    "--release-version-from-package", "--date-from-version", "--include-empty");
  assert.equal(written.status, 0, written.stderr);
  assert.match(readFileSync(join(f.cwd, "draft.md"), "utf8"), /## 2021\.12\.8 - 2021-12-08\n\nNo changes\./u);
});

/** Run a file write against independently supplied destination history. */
function writeReviewDestination(f: Awaited<ReturnType<typeof reviewCloseFixture>>, prior: string, ...args: string[]): string {
  const output = join(f.cwd, "output.md");
  writeFileSync(output, prior);
  const result = f.run("cli", ...args, "--output=output.md");
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(output, "utf8");
}

test("#618 retains publication in the preceding tagged destination section", async t => {
  const f = await reviewCloseFixture(t);
  const prior = f.stale.replace("No changes.\n\n## 2021.12.1 - 2021-12-01\n\n", "");
  const markdown = writeReviewDestination(f, prior, "--since-previous-tag", "--mode=prepend");
  assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);
});

test("#618 limited replace recovers a close mentioned only in another title", async t => {
  const f = await reviewCloseFixture(t);
  await importItem(join(f.cwd, ".agents/pm"), "other", "Fix display (late-review)", true, "v2021.12.4");
  const prior = f.stale.replace("- Original note (late-review)", "- Fix display (late-review) (other)");
  const markdown = writeReviewDestination(f, prior, "--all-release-tags", "--limit=1", "--mode=replace");
  assert.match(markdown, /^- Late review close \(late-review\)$/mu);
});

test("#618 changed titles require certain destination labels or a tracker link", async t => {
  const f = await reviewCloseFixture(t);
  await importItem(join(f.cwd, ".agents/pm"), "other", "New title", true, "v2021.12.4");
  const ambiguous = String.raw`- Old title (other) — Follow up \(late-review\)`;
  const prior = f.stale.replace("- Original note (late-review)", ambiguous);
  const flags = ["--all-release-tags", "--limit=1", "--mode=replace"];
  const recovered = writeReviewDestination(f, prior, ...flags);
  assert.match(recovered, /^- Late review close \(late-review\)$/mu);

  const link = "[Tracker](https://example.invalid/late-review.toon)";
  const linked = writeReviewDestination(f, prior.replace(ambiguous, `${ambiguous} ${link}`), ...flags);
  assert.ok(linked.includes(`${ambiguous} ${link}`), linked);
  assert.doesNotMatch(linked, /^- Late review close \(late-review\)$/mu);
});

for (const invalid of [false, true]) {
  const scenario = invalid ? "protects a pending note with an invalid date" : "protects a CommonMark-decoded pending label";
  test(`#618 ${scenario}`, async t => {
    const f = await attributionOmissionFixture(t, undefined, {
      id: "upload-retry", title: "Fix uploads", release: invalid ? undefined : "v2021.12.2",
    });
    if (invalid) {
      writeFileSync(join(f.cwd, "items.json"), JSON.stringify(f.items.map(item =>
        item.id === "upload-retry" ? { ...item, completed_at: "invalid" } : item)));
    }
    const pending = invalid ? f.pending : f.pending.replace("(upload-retry)", "(upload&#45;retry)");
    writeFileSync(f.output, pending);
    const written = f.cli("--until-release-tag", "--release-version=2021.12.8", "--include-empty", "--input=items.json");
    assert.equal(written.status, 1, written.stderr + readFileSync(f.output, "utf8"));
    assert.match(written.stderr, /unreleased_item_omitted.*upload-retry/u);
    assert.equal(readFileSync(f.output, "utf8"), pending);
  });
}

test("#618 retains a reclose merged in the same second as its old tag", async t => {
  const { run } = await reviewCloseFixture(t, true, true, undefined, secondTag);
  const result = run("cli", "--since-previous-tag", "--stdout");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^- Late review close \(late-review\)$/mu);
});

test("#618 tagged occurrence evidence takes precedence over the displayed day", async t => {
  const f = await reviewCloseFixture(t, true, false);
  const withoutBullet = f.stale.replace(/## 2021\.12\.1[^\n]*\n\n- Original note \(late-review\)\n/u, "");
  writeFileSync(join(f.cwd, "HISTORY.md"), withoutBullet);
  f.git("add", "HISTORY.md");
  commitAt(f.cwd, "2021-12-07T12:00:00Z");
  const prior = f.stale.replace("2021.12.1 - 2021-12-01", "2021.12.1 - 2021-12-07");
  const markdown = writeReviewDestination(f, prior, "--all-release-tags", "--limit=1", "--mode=replace");
  assert.match(markdown, /^- Late review close \(late-review\)$/mu);
});

/** Set up a late first close whose release tag does not publish its note. */
/** Capture a representative release boundary with the requested history at its tag. */
async function destinationLateCloseFixture(t: TestContext, release?: string) {
  const id = "late-review";
  const f = await attributionFixture(t, "2021.12.8");
  await importItem(f.pmRoot, id, "Late review close", false, release);
  writeFileSync(f.output, attributionTitle);
  const history = join(f.cwd, "HISTORY.md");
  writeFileSync(history, attributionTitle);
  f.git("add", "HISTORY.md");
  f.publish("v2021.12.2", firstTag);
  t.mock.timers.setTime(Date.parse(recordedAt));
  await new PmClient({ pmRoot: f.pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "round-two-first-close",
    mutations: [{ op: "finalize", id, set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
  });
  t.mock.timers.reset();
  f.commit(recordedAt);
  return f;
}

for (const mode of ["replace", "prepend"] as const) {
  const scenario = mode === "replace" ? "a provisional tagged section cannot certify a late close"
    : "scoped prepend keeps the preceding tagged note exactly once";
  test(`#618 follow-up ${scenario}`, async t => {
    const f = await destinationLateCloseFixture(t, mode === "prepend" ? "v2021.12.2" : undefined);
    const output = join(f.cwd, "output.md");
    const prior = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- Late review close (late-review)\n";
    writeFileSync(output, attributionTitle + prior);
    const result = f.cli(...attributionFull, `--mode=${mode}`, mode === "prepend" ? "--limit=1" : "--limit=2",
      "--history-path=HISTORY.md", "--output=output.md");
    assert.equal(result.status, 0, result.stderr);
    const markdown = readFileSync(output, "utf8");
    assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);
    if (mode === "prepend") assert.ok(markdown.endsWith(prior), markdown);
    else assert.match(markdown.split("## 2021.12.2", 1)[0]!, /^- Late review close \(late-review\)$/mu);
  });
}

test("#618 follow-up a body preview cannot stand in for a missing pending label", async t => {
  const f = await attributionOmissionFixture(t, "Other fix");
  const items = f.items.map(item => item.id === "late-other" ? { ...item, body: "Follow up (late-cut)" } : item);
  writeFileSync(join(f.cwd, "items.json"), JSON.stringify(items));
  writeFileSync(f.output, f.pending);
  const result = f.cli(...attributionFull, "--input=items.json", "--body-preview=60");
  assert.equal(result.status, 1, result.stderr + readFileSync(f.output, "utf8"));
  assert.match(result.stderr, /unreleased_item_omitted.*late-cut/u);
});

test("#618 follow-up stripping dependencies preserves the retained release note", async t => {
  const f = await reviewCloseFixture(t);
  const prior = f.stale + "\n### Dependencies\n\n- Older dependency\n";
  const markdown = writeReviewDestination(f, prior, "--all-release-tags", "--limit=2", "--mode=replace", "--no-dependency-updates");
  assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);
  assert.match(markdown, /^- Original note \(late-review\)$/mu);
  assert.doesNotMatch(markdown, /### Dependencies/u);
});

test("#618 follow-up a later same-second tag certifies a reclose it contains", async t => {
  const f = await attributionFixture(t, "2021.12.8");
  await importItem(f.pmRoot, "late-review", "Late review close", true);
  writeFileSync(f.output, attributionTitle + "## 2021.12.2 - 2021-12-02\n\n- Original close (late-review)\n");
  f.publish("v2021.12.2", secondTag);
  const old = readFileSync(f.output, "utf8").slice(attributionTitle.length);
  t.mock.timers.setTime(Date.parse("2021-12-03T10:00:00Z"));
  await runUpdate("late-review", { status: "open" }, { path: f.pmRoot, author: "fixture" });
  await new PmClient({ pmRoot: f.pmRoot, author: "fixture", noExtensions: true }).commitItemMutations({
    transactionId: "same-second-reclose",
    mutations: [{ op: "finalize", id: "late-review", set: { status: "closed", closed_at: oldClose, completed_at: oldClose } }],
  });
  t.mock.timers.reset();
  f.commit(secondTag);
  writeFileSync(f.output, attributionTitle + "## 2021.12.4 - 2021-12-04\n\n- Reclosed work (late-review)\n\n" + old);
  f.publish("v2021.12.4", secondTag);
  const result = f.cli("--since-previous-tag", "--release-version=2021.12.8", "--include-empty", "--stdout");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## 2021\.12\.8\n\nNo changes\./u);
});

test("#618 follow-up decoded labels can contain parentheses", async t => {
  const f = await attributionOmissionFixture(t, undefined, { id: "item(qa)", title: "Pending close", release: "v2021.12.2" });
  const pending = f.pending.replace("Pending close (item(qa))", String.raw`Renamed — pending close (item\(qa\))`);
  writeFileSync(f.output, pending);
  const result = f.cli(...attributionFull, "--input=items.json");
  assert.equal(result.status, 1, result.stderr + readFileSync(f.output, "utf8"));
  assert.match(result.stderr, /unreleased_item_omitted.*item\(qa\)/u);
});

test("#618 closeout protects a renamed pending label after a title dash", async t => {
  const f = await attributionOmissionFixture(t, "Clean up caches", { id: "actual", title: "Retry safely", release: "v2021.12.2" });
  const prior = f.pending.replace("Retry safely (actual)", String.raw`Retry \(late-other\) — preserve data (actual)`);
  writeFileSync(f.output, prior);
  const result = f.cli(...attributionFull, "--input=items.json");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /unreleased_item_omitted.*actual/u);
  assert.equal(readFileSync(f.output, "utf8"), prior);
});

test("#618 closeout recovers a note from a filtered destination dependency section", async t => {
  const f = await reviewCloseFixture(t);
  const prior = f.stale.replace("- Original note", "### Dependencies\n\n- Original note");
  const markdown = writeReviewDestination(f, prior, "--all-release-tags", "--limit=2", "--mode=replace", "--no-dependency-updates");
  assert.match(markdown, /^- Late review close \(late-review\)$/mu);
  assert.doesNotMatch(markdown, /### Dependencies|Original note/u);
});

test("#618 an override that makes the writer strip dependency notes cannot lose a close", async t => {
  const f = await reviewCloseFixture(t);
  await importItem(join(f.cwd, ".agents/pm"), "shipped", "Shipped work", true, "v2021.12.4");
  const history = join(f.cwd, "HISTORY.md");
  f.git("switch", "--detach", "v2021.12.4");
  writeFileSync(history, readFileSync(history, "utf8").replace("No changes.", "- Shipped work (shipped)"));
  f.git("add", "HISTORY.md");
  commitAt(f.cwd, secondTag);
  f.git("-c", "tag.gpgsign=false", "tag", "-f", "v2021.12.4");
  f.git("switch", "main");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "merge", "--no-edit", "v2021.12.4");
  writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ pmChangelog: {
    publishedSectionOverrides: { "2021.12.4": { tag: "v2021.12.4", relocateDisplacedEntries: {} } },
  } }));
  const output = join(f.cwd, "output.md");
  for (const mode of ["replace", "prepend"]) {
    writeFileSync(output, f.stale.replace("- Original note", "### Dependencies\n\n- Original note"));
    const result = runNodeFixture([resolve("src/cli.ts"), "--pm-root=.agents/pm", "--history-path=HISTORY.md", "--respect-item-release",
      "--all-release-tags", "--limit=1", `--mode=${mode}`, "--no-dependency-updates", "--output=output.md"], f.cwd, fixtureEnvironment());
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(output, "utf8"), /^- Late review close \(late-review\)$/mu, mode);
  }
});

test("#618 single-release prepend counts a dependency note the writer keeps", async t => {
  const f = await reviewCloseFixture(t);
  const prior = f.stale.replace("- Original note", "### Dependencies\n\n- Original note");
  const flags = ["--since-previous-tag", "--mode=prepend", "--no-dependency-updates"];
  const markdown = writeReviewDestination(f, prior, ...flags);
  assert.match(markdown, /### Dependencies\n\n- Original note \(late-review\)/u);
  assert.equal(markdown.match(/\(late-review\)/gu)?.length, 1, markdown);

  const ordinary = writeReviewDestination(f, f.stale, ...flags);
  assert.equal(ordinary.match(/\(late-review\)/gu)?.length, 1, ordinary);

  const output = join(f.cwd, "output.md");
  writeFileSync(output, prior);
  const mutable = runNodeFixture([resolve("src/cli.ts"), "--pm-root=.agents/pm", "--group-by=milestone", "--mode=prepend",
    `--since=${secondTag}`, "--history-path=HISTORY.md", "--output=output.md", "--no-dependency-updates"], f.cwd, fixtureEnvironment());
  assert.equal(mutable.status, 0, mutable.stderr);
  assert.equal(readFileSync(output, "utf8").match(/\(late-review\)/gu)?.length, 1);
});

test("#618 closeout preserves a reclose merged after the cut with a backdated clock", async t => {
  const { run } = await reviewCloseFixture(t, true, true, undefined, "2021-12-05T09:59:59Z");
  const result = run("cli", "--since-previous-tag", "--stdout");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^- Late review close \(late-review\)$/mu);
});

test("#618 closeout recovers a note when milestone replace discards the destination", async t => {
  const f = await reviewCloseFixture(t);
  const output = join(f.cwd, "output.md");
  writeFileSync(output, f.stale);
  const result = runNodeFixture([resolve("src/cli.ts"), "--pm-root=.agents/pm", "--respect-item-release",
    "--group-by=milestone", "--mode=replace", "--since=2021-12-05T10:00:00Z",
    "--history-path=HISTORY.md", "--output=output.md"], f.cwd, fixtureEnvironment());
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(output, "utf8"), /^- Late review close \(late-review\)$/mu);
});
