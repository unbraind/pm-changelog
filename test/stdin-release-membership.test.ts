/** Regression coverage for GH #586: caller-supplied items piped through
 * `--stdin` or `--input` borrow the named tracker's tag-tree release
 * membership when `--all-release-tags` runs against an explicit `--pm-root`
 * inside a Git work tree. A closure recorded in the tracker before a release
 * tag whose closure commit reached the branch only after that tag must not be
 * attributed to the published section that never listed it. Items without a
 * current tracker document, runs without `--pm-root`, non-Git roots, and runs
 * without `--all-release-tags` keep pure timestamp placement. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { serializeItemDocument, SETTINGS_DEFAULTS } from "@unbrained/pm-cli/sdk";
import { cliTestSurface } from "../src/cli.ts";
import { writeChangelog } from "../src/index.ts";
import { readTrackerDocumentIds, resolveGitReleaseMembership } from "../src/release-membership.ts";
import { resolveReleaseTagWindows } from "../src/release-context.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { callerItemRecord } from "./support/caller-items.ts";
import { fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture } from "./git-fixture.ts";
import type { PmItem } from "../src/types.ts";

const createdTime = "2021-12-01T09:00:00Z";
const listedClose = "2021-12-01T09:30:00Z";
const doneClose = "2021-12-01T12:00:00Z";
const lateClose = "2021-12-01T18:00:00Z";
const firstTagTime = "2021-12-02T10:00:00Z";
const closureMergeTime = "2021-12-03T10:00:00Z";

const listedSection = "## 2021.12.2 - 2021-12-02\n\n### Other\n\n- Listed entry (listed-item)\n- Done at tag entry (done-item)\n";
const published = "# Changelog\n\n" + listedSection;
const regenerated = "# Changelog\n\n## Unreleased\n\n### Other\n\n- Late closure entry (late-item)\n\n" + listedSection;
const timestamped = "# Changelog\n\n" + listedSection;

/** Run Git against the isolated fixture with an explicit identity and clock. */
function fixtureGit(root: string, args: string[], date?: string): string {
  return execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: childEnvironment({ ...fixtureEnvironment(), ...fixtureGitIdentity,
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) }),
  }).trim();
}

/** Persist one real tracker document through the SDK's canonical TOON serializer. */
function writeTrackerItem(root: string, id: string, title: string, status: "open" | "closed", completedAt?: string): void {
  writeFileSync(join(root, ".agents/pm/tasks", `${id}.toon`), serializeItemDocument({
    metadata: {
      id, title, description: "Stdin membership fixture", type: "Task", status,
      priority: 2, tags: [], author: "Fixture",
      created_at: createdTime, updated_at: completedAt ?? createdTime,
      ...(completedAt ? { completed_at: completedAt, closed_at: completedAt, close_reason: "Implemented" } : {}),
    }, body: "",
  }, { format: "toon" }));
}

/** A closed item record in the caller-supplied JSON shape. */
const callerItem = (id: string, title: string, completedAt: string, release?: string) =>
  callerItemRecord(createdTime, id, title, completedAt, release);

/** The corpus a consumer pipes for the whole tracker: the late closure plus
 * the two items the published release already lists. */
const baseCorpus = (): Record<string, unknown>[] => [
  callerItem("late-item", "Late closure entry", lateClose),
  callerItem("listed-item", "Listed entry", listedClose),
  callerItem("done-item", "Done at tag entry", doneClose),
];

/**
 * Build the GH #586 shape: a real Git repository with a real tracker whose
 * late item is open at the release tag, closed in the tracker with a
 * completion time before the tag, and whose closure commit lands after it.
 * @param t - The test context registering the fixture cleanup.
 */
function createMembershipFixture(t: TestContext) {
  const root = gitFixtureDirectory(t, "pm-stdin-membership-");
  const pmRoot = join(root, ".agents/pm");
  mkdirSync(join(pmRoot, "tasks"), { recursive: true });
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify(SETTINGS_DEFAULTS));
  initGitFixture(root, ["-b", "main"]);
  writeTrackerItem(root, "listed-item", "Listed entry", "closed", listedClose);
  writeTrackerItem(root, "done-item", "Done at tag entry", "closed", doneClose);
  writeTrackerItem(root, "pinned-item", "Pinned done entry", "closed", doneClose);
  writeTrackerItem(root, "late-item", "Late closure entry", "open");
  const git = (args: string[], date?: string) => fixtureGit(root, args, date);
  git(["add", "."], createdTime);
  git(["commit", "-m", "Record the open tracker"], createdTime);
  writeFileSync(join(root, "CHANGELOG.md"), published);
  git(["add", "CHANGELOG.md"], firstTagTime);
  git(["commit", "-m", "Release 2021.12.2"], firstTagTime);
  git(["tag", "v2021.12.2"]);
  writeTrackerItem(root, "late-item", "Late closure entry", "closed", lateClose);
  git(["add", ".agents/pm"], closureMergeTime);
  git(["commit", "-m", "Merge the held closure"], closureMergeTime);
  const cli = (items: readonly unknown[], ...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--stdin", "--all-release-tags", "--mode=replace", "--respect-item-release",
    "--no-verify-remote-release-tags", ...args],
  { cwd: root, input: JSON.stringify(items), encoding: "utf8", env: childEnvironment(fixtureEnvironment()) });
  const inputCli = (itemsFile: string, ...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--input", itemsFile, "--all-release-tags", "--mode=replace", "--respect-item-release",
    "--no-verify-remote-release-tags", ...args],
  { cwd: root, encoding: "utf8", env: childEnvironment(fixtureEnvironment()) });
  return { root, pmRoot, output: join(root, "CHANGELOG.md"), git, cli, inputCli };
}

/** Require a successful run and return its written changelog. */
function written(run: { status: number | null; stdout: string; stderr: string }, output: string): string {
  assert.equal(run.status, 0, run.stderr);
  return readFileSync(output, "utf8");
}

test("piped tracker items borrow tag-tree membership and keep published bytes", async t => {
  const { root, output, cli } = createMembershipFixture(t);
  const run = cli(baseCorpus(), "--pm-root", ".agents/pm");
  const markdown = written(run, output);
  // The late closure is carried forward to Unreleased, not the published tag.
  assert.equal(markdown, regenerated);
  assert.ok(markdown.indexOf("late-item") < markdown.indexOf(listedSection), "the late closure precedes the preserved release");
  // Items already listed by the published release stay there, verbatim.
  assert.ok(markdown.includes(listedSection));
  for (const warning of run.stderr.split("\n")) {
    assert.doesNotMatch(warning, /closed_item_omitted/u, warning);
  }
  // The same corpus through the file input surface agrees byte for byte.
  const inputFile = join(root, "items.json");
  writeFileSync(inputFile, JSON.stringify(baseCorpus()));
  const fileRun = spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--input", "items.json", "--all-release-tags", "--mode=replace", "--respect-item-release",
    "--no-verify-remote-release-tags", "--pm-root", ".agents/pm"],
  { cwd: root, encoding: "utf8", env: childEnvironment(fixtureEnvironment()) });
  assert.equal(fileRun.status, 0, fileRun.stderr);
  assert.equal(readFileSync(output, "utf8"), regenerated);
});

test("a bumped pending package version receives the carried-forward closure", async t => {
  const { root, output, cli } = createMembershipFixture(t);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2021.12.4" }));
  const markdown = written(cli(baseCorpus(), "--pm-root", ".agents/pm",
    "--release-version-from-package", "--date-from-version"), output);
  const pendingSection = "## 2021.12.4 - 2021-12-04\n\n### Other\n\n- Late closure entry (late-item)\n";
  assert.equal(markdown, "# Changelog\n\n" + pendingSection + "\n" + listedSection);
  assert.ok(markdown.includes(listedSection), "the published release keeps its bytes");
});

test("an explicit release pin wins over tag-tree membership", async t => {
  const { root, output, cli } = createMembershipFixture(t);
  // Pinning the late closure back to the published release keeps it out of
  // Unreleased: the declaration routes it to the preserved section, which
  // reports the omission instead of letting membership carry it forward.
  const pinnedBack = [callerItem("late-item", "Late closure entry", lateClose, "2021.12.2"), ...baseCorpus().slice(1)];
  const back = cli(pinnedBack, "--pm-root", ".agents/pm");
  assert.equal(written(back, output), timestamped);
  assert.match(back.stderr, /closed_item_omitted: "late-item" appears in no section because release "2021\.12\.2" keeps its published section/u);
  assert.doesNotMatch(back.stderr, /no release window matched/u);

  // Pinning an item the tag shows done forward to the pending release moves
  // it there even though both its completion time and the tag tree say v1.
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2021.12.4" }));
  const pinnedForward = [callerItem("pinned-item", "Pinned done entry", doneClose, "2021.12.4")];
  const forward = cli(pinnedForward, "--pm-root", ".agents/pm",
    "--release-version-from-package", "--date-from-version");
  const markdown = written(forward, output);
  const pendingSection = "## 2021.12.4 - 2021-12-04\n\n### Other\n\n- Pinned done entry (pinned-item)\n";
  assert.equal(markdown, "# Changelog\n\n" + pendingSection + "\n" + listedSection);
  for (const warning of forward.stderr.split("\n")) {
    assert.doesNotMatch(warning, /closed_item_omitted/u, warning);
  }
});

test("a caller-supplied item without a tracker document keeps timestamp placement", async t => {
  const { output, cli } = createMembershipFixture(t);
  const corpus = [...baseCorpus(), callerItem("synthetic-item", "Synthetic entry", lateClose)];
  const run = cli(corpus, "--pm-root", ".agents/pm");
  const markdown = written(run, output);
  assert.equal(markdown, regenerated);
  // The synthetic record still lands in the window its timestamp picks, so
  // the preserved published section reports it exactly as before.
  assert.match(run.stderr, /closed_item_omitted: "synthetic-item" appears in no section because release "2021\.12\.2" keeps its published section/u);
  assert.doesNotMatch(run.stderr, /"late-item"/u);
});

test("without --pm-root, a non-Git root, and a root without settings, piped items stay on timestamps", async t => {
  const { root, pmRoot, output, cli } = createMembershipFixture(t);
  // No explicit --pm-root: no tracker is named, so nothing is verified.
  const implicit = cli(baseCorpus());
  assert.equal(written(implicit, output), timestamped);
  assert.match(implicit.stderr, /closed_item_omitted: "late-item" appears in no section because release "2021\.12\.2" keeps its published section/u);

  // A real tracker outside any Git work tree cannot provide tag evidence.
  const plain = mkdtempSync(join(tmpdir(), "pm-stdin-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  writeFileSync(join(plain, "settings.json"), JSON.stringify(SETTINGS_DEFAULTS));
  const nonGit = cli(baseCorpus(), "--pm-root", plain);
  assert.equal(written(nonGit, output), timestamped);
  assert.match(nonGit.stderr, /closed_item_omitted: "late-item" appears in no section because release "2021\.12\.2" keeps its published section/u);

  // A directory without a settings document is not a tracker at all.
  const bare = mkdtempSync(join(tmpdir(), "pm-stdin-bare-"));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  const uninitialised = cli(baseCorpus(), "--pm-root", bare);
  assert.equal(written(uninitialised, output), timestamped);

  // And --all-release-tags itself stays opt-in for piped items: a single-window
  // run keeps every supplied record on its timestamp, published sections aside.
  const single = spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--stdin", "--mode=replace", "--respect-item-release", "--pm-root", pmRoot],
  { cwd: root, input: JSON.stringify(baseCorpus()), encoding: "utf8", env: childEnvironment(fixtureEnvironment()) });
  assert.equal(single.status, 0, single.stderr);
  assert.equal(readFileSync(output, "utf8"),
    "# Changelog\n\n## Unreleased\n\n### Other\n\n- Late closure entry (late-item)\n- Done at tag entry (done-item)\n- Listed entry (listed-item)\n\n"
    + listedSection);
});

test("non-text release values in caller JSON are absent pins, never crashes", async t => {
  const { output, cli } = createMembershipFixture(t);
  // A non-string release field would crash the resolver's pin check; the
  // generator's own projection treats it as absent, so the piped corpus must
  // keep exactly that reading: no pin, membership as usual.
  const nonText = [{ ...callerItem("late-item", "Late closure entry", lateClose), release: false }, ...baseCorpus().slice(1)];
  assert.equal(written(cli(nonText, "--pm-root", ".agents/pm"), output), regenerated);
  const numericMetadata = [{ ...callerItem("late-item", "Late closure entry", lateClose), metadata: { release: 0 } }, ...baseCorpus().slice(1)];
  assert.equal(written(cli(numericMetadata, "--pm-root", ".agents/pm"), output), regenerated);
});

test("a forwarded producer path does not trigger membership without the registry", async t => {
  const { root, output, cli } = createMembershipFixture(t);
  // --pm-arg --path names a tracker for the item producer, but without --pm-root
  // the run loads no status registry, so the gate stays closed and the piped
  // corpus keeps pure timestamp placement.
  const forwarded = cli(baseCorpus(), "--pm-arg", "--path=.agents/pm");
  assert.equal(written(forwarded, output), timestamped);
  assert.match(forwarded.stderr, /closed_item_omitted: "late-item" appears in no section because release "2021\.12\.2" keeps its published section/u);
});

test("the CLI option surface applies the same gate in process", async t => {
  const { root, pmRoot, output } = createMembershipFixture(t);
  const inputFile = join(root, "items.json");
  writeFileSync(inputFile, JSON.stringify(baseCorpus()));
  const inProcess = ["--input", inputFile, "--pm-cwd", root, "--all-release-tags",
    "--mode=replace", "--respect-item-release", "--no-verify-remote-release-tags", "--output", output];
  // The named tracker lends its tag-tree membership to the piped corpus.
  await cliTestSurface.main([...inProcess, "--pm-root", ".agents/pm"]);
  assert.equal(readFileSync(output, "utf8"), regenerated);
  // Without an explicit root, a non-Git root, or a settings-free root, the
  // piped corpus keeps pure timestamp placement.
  for (const pmRootOption of [undefined, join(root, "plain"), join(root, "bare")] as const) {
    if (pmRootOption === join(root, "plain")) {
      mkdirSync(pmRootOption);
      writeFileSync(join(pmRootOption, "settings.json"), JSON.stringify(SETTINGS_DEFAULTS));
    } else if (pmRootOption === join(root, "bare")) {
      mkdirSync(pmRootOption);
    }
    writeFileSync(output, published);
    await cliTestSurface.main(pmRootOption ? [...inProcess, "--pm-root", pmRootOption] : inProcess);
    assert.equal(readFileSync(output, "utf8"), timestamped, String(pmRootOption));
  }
});

test("resolver-level membership: the candidate filter and the omission without a later window", async t => {
  const { root, pmRoot, output } = createMembershipFixture(t);
  const windows = resolveReleaseTagWindows({ cwd: root });
  const options = {
    items: baseCorpus() as unknown as PmItem[], gitCwd: root, output, mode: "replace" as const,
    respectItemRelease: true, releaseWindows: windows,
  };
  const ids = readTrackerDocumentIds(pmRoot);
  assert.deepEqual([...ids].sort(), ["done-item", "late-item", "listed-item", "pinned-item"]);
  // Tracker items are carried forward; the synthetic record is not one.
  const membership = await resolveGitReleaseMembership(options, pmRoot, ids);
  assert.deepEqual([...membership], [["late-item", "Unreleased"]]);
  const synthetic = await resolveGitReleaseMembership(
    { ...options, items: [...options.items, { id: "synthetic-item", title: "Synthetic entry", status: "closed", completed_at: lateClose } as PmItem] },
    pmRoot, ids);
  assert.deepEqual([...synthetic], [["late-item", "Unreleased"]]);
  // Without the filter every supplied id is considered, as the tracker path does.
  const withSynthetic = [...options.items, { id: "synthetic-item", title: "Synthetic entry", status: "closed", completed_at: lateClose } as PmItem];
  assert.deepEqual([...(await resolveGitReleaseMembership({ ...options, items: withSynthetic }, pmRoot)).keys()].sort(), ["late-item", "synthetic-item"]);
  // Explicit pins never consult the tag tree.
  const pinned = await resolveGitReleaseMembership({ ...options, items: [
    callerItem("late-item", "Late closure entry", lateClose, "2021.12.2"),
    callerItem("pinned-item", "Pinned done entry", doneClose, "2021.12.4"),
  ] as unknown as PmItem[] }, pmRoot, ids);
  assert.equal(pinned.size, 0);

  // With no later window the carried item appears in no section, and the
  // existing closed_item_omitted warning reports it.
  const withoutUnreleased = { ...options, releaseWindows: resolveReleaseTagWindows({ cwd: root, includeUnreleased: false }) };
  const omitted = await resolveGitReleaseMembership(withoutUnreleased, pmRoot, ids);
  assert.deepEqual([...omitted], [["late-item", null]]);
  const result = writeChangelog({ ...withoutUnreleased, releaseMembership: omitted });
  assert.doesNotMatch(result.markdown, /late-item/u);
  assert.ok(result.markdown.includes(listedSection));
  assert.match(result.warnings?.join("\n") ?? "", /closed_item_omitted: "late-item" appears in no section because no release window matched/u);
});

test("readTrackerDocumentIds lists only direct tracker documents", () => {
  const root = mkdtempSync(join(tmpdir(), "pm-stdin-docids-"));
  try {
    const pmRoot = join(root, ".agents/pm");
    mkdirSync(join(pmRoot, "tasks"), { recursive: true });
    mkdirSync(join(pmRoot, "issues"), { recursive: true });
    mkdirSync(join(pmRoot, "extensions/example/tasks"), { recursive: true });
    mkdirSync(join(pmRoot, "history"), { recursive: true });
    mkdirSync(join(pmRoot, "tasks/nested"), { recursive: true });
    for (const [path, content] of [
      [join(pmRoot, "settings.json"), "{}"],
      [join(pmRoot, "tasks/a.toon"), "x"],
      [join(pmRoot, "tasks/b.md"), "x"],
      [join(pmRoot, "issues/c.toon"), "x"],
      [join(pmRoot, "history/d.jsonl"), "x"],
      [join(pmRoot, "extensions/example/tasks/e.toon"), "x"],
      [join(pmRoot, "tasks/nested/f.toon"), "x"],
      [join(pmRoot, "notes.txt"), "x"],
    ] as const) writeFileSync(path, content);
    assert.deepEqual([...readTrackerDocumentIds(pmRoot)].sort(), ["a", "b", "c"]);
    assert.deepEqual([...readTrackerDocumentIds(join(root, "missing"))], []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
