import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { commitImportedItem, getHistoryPath, readHistorySnapshot, PmClient, readSettings, runInit, runRestore, runUpdate } from "@unbrained/pm-cli/sdk";
import { createReleaseMilestone, DirectoryReleaseMilestoneStore } from "../src/index.ts";
import { createChangelog, publishedChangelogItems, writeChangelog } from "../src/generator.ts";
import { resolveLateRecordedClosures } from "../src/release-membership.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";

const oldClose = "2021-12-01T10:00:00Z";
const firstTag = "2021-12-02T10:00:00Z";
const secondTag = "2021-12-05T10:00:00Z";
const recordedAt = "2021-12-06T10:00:00Z";
const latestNote = "2021-12-07T10:00:00Z";
const releaseOne = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- First shipped entry (late-shipped)\n- Original shipped occurrence (late-reopened)\n- Restored shipped occurrence (late-restored)\n";
const releaseTwo = "## 2021.12.4 - 2021-12-04\n\n### Other\n\n- Second shipped entry (late-second)  \n\n";
const published = "# Changelog\n\n" + releaseTwo + releaseOne;

/** Commit the fixture exactly as the release workflow shipped it. */
function commitAt(cwd: string, timestamp: string): void {
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "Record fixture release"], {
    cwd, env: childEnvironment({ ...fixtureEnvironment(), GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp }), stdio: "pipe",
  });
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

test("tracker-only marks a late close by history time and preserves milestone sections", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-closure-milestone-"));
  t.after(() => removeGitFixture(cwd));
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
  const cwd = mkdtempSync(join(tmpdir(), "pm-closure-header-"));
  t.after(() => removeGitFixture(cwd));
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
  const cwd = mkdtempSync(join(tmpdir(), "pm-published-refs-"));
  t.after(() => removeGitFixture(cwd));
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, [
    "# Changelog", "", "## Unreleased", "", "- Pending (pending)", "",
    "## 2021.12.5 - 2021-12-05", "", "- Prepared (draft)", "",
    "## 2021.12.4 - 2021-12-04", "", "### Changed", "",
    "- Tracker link ([linked](https://example.invalid/pm/tasks/linked.toon))",
    "- Tracker label (labeled)",
    "- GitHub ref ([#4](https://github.com/example/project/issues/4))",
    "- > Nested example (example)", "",
    "```markdown", "- Example (example)", "```", "",
    "## 2021.12.3 - 2021-99-99", "", "- Legacy date (legacy)", "",
    "## 2021.12.2", "", "- Undated release (undated)", "",
  ].join("\n"));
  const items = [ { title: "No id" }, ...["pending", "draft", "linked", "labeled", "github", "example", "legacy", "undated"].map(id =>
    ({ id, title: id, tags: id === "github" ? ["gh:example/project#4"] : [] })) ];
  const publication = publishedChangelogItems({ items, changelogPath: output, version: "2021.12.5", pendingRelease: true },
    [{ heading: "2021.12.2", releaseTag: "2021.12.2" }]);
  assert.equal(publication.newestDate, "2021-12-04");
  assert.deepEqual([...publication.items.keys()].map(item => item.id), ["linked", "labeled", "github", "legacy", "undated"]);
  assert.deepEqual([...publication.items.values()].slice(-2), [Infinity, Infinity]);
  assert.equal(publishedChangelogItems({ items }).items.size, 0);
});

test("late attribution respects callers that omit a mutable window", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-closures-no-pending-"));
  t.after(() => removeGitFixture(cwd));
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
