import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@toon-format/toon";
import { runInit, runCreate } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { cliTestSurface } from "../src/cli.ts";
import extension from "../src/extension.ts";
import { type RenderingVersion } from "../src/generator.ts";
import { buildChangelogDocument, createChangelog, createChangelogSummary, formatSummaryLine, mergeChangelog, writeChangelog } from "../src/index.ts";
import { resolveReleaseTagWindows } from "../src/release-context.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const itemBase = "https://github.com/example/project/blob/main/.agents/pm";
const bracketForms = [["[", "]"], ["\\[", "\\]"], ["\\[", "]"], ["[", "\\]"]] as const;
const historicalMarkdownProfiles = ["2026.11.10", "2026.11.7", "2026.11.6"] as const satisfies readonly RenderingVersion[];
const modernMarkdownProfiles = ["2026.11.11", "2026.11.12"] as const satisfies readonly RenderingVersion[];

/** Two dated releases, a native tracker, and a committed changelog with no pending section. */
async function releaseFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pm-pending-check-"));
  t.after(() => removeGitFixture(dir));
  const root = join(dir, ".agents/pm");
  await runInit("pending", { path: root }, { defaults: true, agentGuidance: "skip" });
  initGitFixture(dir, ["-b", "main"]);
  const env = { PATH: process.env.PATH, HOME: dir, NODE_OPTIONS: process.env.NODE_OPTIONS, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid", DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: childEnvironment(env), encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (subject: string, day: number) => {
    const date = `2026-11-${day}T12:00:00Z`;
    execFileSync("git", ["commit", "--allow-empty", "-m", subject], { cwd: dir, env: childEnvironment({ ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }), stdio: "pipe" });
  };
  const manifest = (version: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  const output = join(dir, "CHANGELOG.md");
  const read = () => readFileSync(output, "utf8");
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"), "--pm-root", root,
    "--all-release-tags", "--dependency-updates", "--include-empty", "--release-version-from-package",
    "--respect-item-release", "--date-from-version", "--item-url-base", itemBase, ...args], { cwd: dir, env: childEnvironment(env), encoding: "utf8" });
  const deliver = (id: string, day: number) => runCreate({ id, title: id, type: "Task", status: "closed",
    closeReason: "Implemented the change", completedAt: `2026-11-${day}T09:00:00Z`, createMode: "progressive" }, { path: root });
  manifest("2026.11.10");
  git("add", ".agents/pm", "package.json");
  commit("First release", 10);
  git("tag", "v2026.11.10");
  manifest("2026.11.11");
  await deliver("pending-shipped", 11);
  git("add", ".agents/pm", "package.json");
  commit("Second release", 11);
  git("tag", "v2026.11.11");
  const written = cli();
  assert.equal(written.status, 0, written.stderr);
  const published = read();
  assert.match(published, /## 2026\.11\.11 - 2026-11-11[\s\S]*pending-shipped[\s\S]*## 2026\.11\.10/);
  assert.doesNotMatch(published, /## Unreleased/);
  git("add", "CHANGELOG.md");
  commit("Record released history", 12);
  return { root, git, commit, manifest, output, read, cli, deliver, published };
}

/** Assert both the exit contract and the machine-readable advisory. */
function acceptsPending(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Drift classification: pending_only/);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.changed, false);
  assert.equal(receipt.classification, "pending_only");
}

test("prepared release notes are advisory until a matching tag publishes the version", async (t) => {
  const f = await releaseFixture(t);
  f.manifest("2026.11.30");
  assert.equal(f.cli().status, 0);
  const prepared = f.read();
  const heading = "## 2026.11.30 - 2026-11-30";
  assert.ok(prepared.includes(heading + "\n\nNo changes."));
  f.git("add", "package.json", "CHANGELOG.md");
  f.commit("Prepare release", 29);
  f.commit("chore(deps): bump example from 1 to 2", 30);

  const check = () => f.cli("--check", "--json");
  const result = check();
  acceptsPending(result);
  assert.match(result.stderr, /pending_only.*untagged version 2026\.11\.30\./);
  assert.match(JSON.parse(result.stdout).message, /untagged version 2026\.11\.30\./);
  assert.equal(f.read(), prepared);
  assert.match(f.cli("--stdout").stdout, /## 2026\.11\.30[^\n]*\n\n### Dependencies\n\n- Bump example from 1 to 2/);

  const strict = f.cli("--check-pending", "--json");
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).classification, "tracker_changed");
  assert.deepEqual(JSON.parse(strict.stdout).drift.affected_sections, [heading.slice(3)]);
  assert.equal(f.read(), prepared);

  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  const host = await runRegisteredCommandForTest(activation.commands, { command: "changelog generate", pmRoot: f.root, options: {
    check: true, output: f.output, "all-release-tags": true, "dependency-updates": true, "include-empty": true,
    "release-version-from-package": true, "date-from-version": true, "respect-item-release": true, "item-url-base": itemBase,
  } });
  assert.equal((host.result as { message: string }).message, JSON.parse(result.stdout).message);

  writeFileSync(f.output, prepared.replace(heading, "## 2026.11.31 - 2026-11-30"));
  assert.equal(check().status, 1, "an unknown heading cannot hide drift");
  writeFileSync(f.output, prepared.replace("- pending-shipped", "- Edited tagged entry"));
  const mixed = check();
  assert.equal(mixed.status, 1, mixed.stderr);
  assert.equal(JSON.parse(mixed.stdout).classification, "tracker_changed");
  assert.deepEqual(JSON.parse(mixed.stdout).drift.affected_sections, ["2026.11.11 - 2026-11-11"]);
  const prepend = f.cli("--check", "--mode=prepend", "--json");
  assert.equal(prepend.status, 1, prepend.stderr);
  assert.deepEqual(JSON.parse(prepend.stdout).drift.affected_sections, ["2026.11.11 - 2026-11-11"]);
  writeFileSync(f.output, prepared);

  f.git("tag", "2026.11.30");
  const tagged = check();
  assert.equal(tagged.status, 0, tagged.stderr);
  assert.equal(JSON.parse(tagged.stdout).classification, undefined);
  const tampered = prepared.replace(heading + "\n\nNo changes.", heading + "\n\nEdited published notes.");
  writeFileSync(f.output, tampered);
  for (const mode of ["replace", "prepend"]) {
    const changed = f.cli("--check", `--mode=${mode}`, "--json");
    assert.equal(changed.status, 1, changed.stderr);
    assert.equal(JSON.parse(changed.stdout).classification, "tracker_changed");
    assert.deepEqual(JSON.parse(changed.stdout).drift.affected_sections, [heading.slice(3)]);
    assert.equal(f.read(), tampered);
  }
  writeFileSync(f.output, prepared);
  const filtered = f.cli("--check", "--json", "--release-tag-pattern", "v*");
  acceptsPending(filtered);
  assert.match(filtered.stderr, /untagged version 2026\.11\.30\./);
  assert.equal(f.read(), prepared);
});

test("replace writes preserve legacy history while both checks verify selected tags", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-replace-parity-"));
  t.after(() => removeGitFixture(dir));
  initGitFixture(dir, ["-b", "main"]);
  const git = (args: string[], date?: string) => execFileSync("git", args, {
    cwd: dir, stdio: "pipe", env: childEnvironment({ ...fixtureEnvironment(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
      GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid" }),
  });
  const publishedWindows = ["1.7.0", "1.8.0", "2.0.0", "1.9.1"].map((version, index) => {
    const date = `2026-11-${20 + index}`;
    git(["commit", "--allow-empty", "-m", `Release ${version}`], `${date}T12:00:00Z`);
    git(["tag", `v${version}`]);
    return { release: version, heading: `${version} - ${date}` };
  });
  const [older, old, major, backport] = publishedWindows;
  assert.ok(older && old && major && backport);
  const items = publishedWindows.map(({ release }) => ({ id: `work-${release}`, title: `Deliver ${release}`, type: "Feature", status: "closed", release }));
  const header = "# Changelog\n\n";
  const oldBlock = `## ${old.heading}\n\n- Retained notes  \n`;
  const olderBlock = `## ${older.heading}\n\n- Older notes\n\n`;
  const fencedTail = "~~~md\n## 0.1.0\n- Retain this example";
  const staleDraft = "## 3.0.0 - 2026-11-29\n\n- Stale draft notes\n\n";
  const draftFlags = ["--version=3.0.0", "--date=2026-11-30"];

  for (const fixture of [
    { name: "empty prepared release removes stale notes", before: header + staleDraft + oldBlock, flags: draftFlags,
      expected: [/^## 3\.0\.0/m, /Stale draft notes/u], headings: [backport.heading, major.heading, old.heading, older.heading] },
    { name: "includeEmpty keeps the prepared release", before: header + staleDraft + oldBlock, flags: [...draftFlags, "--include-empty"],
      expected: [/Stale draft notes/u], headings: ["3.0.0 - 2026-11-30", backport.heading, major.heading, old.heading, older.heading] },
    { name: "backport windows follow supplied order around retained published bytes", before: header + olderBlock + oldBlock, flags: [],
      expected: [], headings: [backport.heading, major.heading, older.heading, old.heading] },
    { name: "existing major release anchors a newer backport", before: header + `## ${major.heading}\n\n- Manual release note\n\n` + oldBlock, flags: [],
      expected: [], headings: [backport.heading, major.heading, old.heading, older.heading] },
    { name: "backfill after an open published fence", before: header + oldBlock + "\n" + fencedTail, flags: [],
      expected: [], headings: [backport.heading, major.heading, old.heading, "0.1.0", older.heading] },
    { name: "stale prepared date and notes with a CRLF published hard break", before: (header + staleDraft + oldBlock).replaceAll("\n", "\r\n"),
      flags: draftFlags, draftItem: true, expected: [/3\.0\.0 - 2026-11-29/u, /Stale draft notes/u],
      headings: ["3.0.0 - 2026-11-30", backport.heading, major.heading, old.heading, older.heading] },
  ]) {
    await t.test(fixture.name, () => {
      const output = join(dir, "RELEASE_NOTES.md");
      const input = JSON.stringify(fixture.draftItem
        ? [...items, { id: "draft", title: "Current draft notes", type: "Feature", status: "closed", release: "3.0.0" }]
        : items);
      const run = (...flags: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
        "--stdin", "--all-release-tags", "--no-dependency-updates", "--output=RELEASE_NOTES.md", ...fixture.flags, ...flags], { cwd: dir, input, encoding: "utf8" });
      writeFileSync(output, fixture.before);
      const preview = run("--check-preview");
      assert.equal(preview.status, 0, preview.stderr);
      assert.equal(readFileSync(output, "utf8"), fixture.before);
      const write = run();
      assert.equal(write.status, 0, write.stderr);
      const first = readFileSync(output);
      const markdown = first.toString();
      assert.deepEqual([...markdown.matchAll(/^## (.+)$/gm)].map(([, heading]) => heading), fixture.headings);
      for (const removed of fixture.expected) assert.doesNotMatch(markdown, removed);
      assert.ok(markdown.includes(fixture.before.includes("\r\n") ? oldBlock.replaceAll("\n", "\r\n") : oldBlock));
      if (fixture.before.includes(olderBlock)) assert.ok(markdown.includes(olderBlock));
      if (fixture.before.includes(fencedTail)) assert.ok(markdown.includes(fencedTail + "\n~~~\n\n"));
      for (const flag of ["--check", "--check-pending"]) {
        const check = run(flag, "--json");
        assert.equal(check.status, 1, check.stderr);
        assert.equal(JSON.parse(check.stdout).classification, "tracker_changed");
        assert.deepEqual(readFileSync(output), first);
      }
      assert.notEqual(preview.stdout, markdown);
      const repeat = run("--json");
      assert.equal(repeat.status, 0, repeat.stderr);
      assert.equal(JSON.parse(repeat.stdout).action, "unchanged");
      assert.deepEqual(readFileSync(output), first);
    });
  }

  for (const fixture of [
    { name: "single-version empty draft", items: [], includeEmpty: false, draft: "" },
    { name: "single-version non-empty draft", items: [{ id: "draft", title: "Current draft notes", type: "Feature", status: "closed" }],
      includeEmpty: false, draft: "## 2.0.0 - 2026-11-30\n\n### Added\n\n- Current draft notes (draft)\n\n" },
    { name: "single-version includeEmpty", items: [], includeEmpty: true, draft: "## 2.0.0 - 2026-11-30\n\nNo changes.\n\n" },
  ]) {
    await t.test(fixture.name, () => {
      const output = join(dir, "CHANGELOG.md");
      const before = header + staleDraft.replace("3.0.0", "2.0.0") + oldBlock;
      const expected = header + fixture.draft + oldBlock;
      const options = { output, version: "2.0.0", date: "2026-11-30", pendingRelease: true,
        dependencyUpdates: false, items: fixture.items, includeEmpty: fixture.includeEmpty };
      writeFileSync(output, before);
      const stale = writeChangelog({ ...options, checkPending: true });
      assert.equal(stale.changed, true, "check-pending must reject stale draft notes before the write");
      assert.equal(stale.markdown, expected);
      assert.equal(readFileSync(output, "utf8"), before);
      assert.equal(writeChangelog(options).markdown, expected);
      assert.equal(readFileSync(output, "utf8"), expected);
      for (const flag of ["check", "checkPending"] as const) {
        assert.equal(writeChangelog({ ...options, [flag]: true }).changed, false, flag);
        assert.equal(readFileSync(output, "utf8"), expected);
      }
      assert.equal(writeChangelog(options).changed, false);
    });
  }
});

test("replace removes a prepared block when its only item moves to Unreleased", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-empty-prepared-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const delivery = { id: "moved", title: "Move this delivery", type: "Feature", status: "closed", release: "2.0.0" };
  const options = { output, items: [delivery], dependencyUpdates: false,
    releaseWindows: [{ heading: "Unreleased" }, { heading: "2.0.0", releaseTag: "v2.0.0", pending: true as const }] };
  assert.match(writeChangelog(options).markdown, /^## 2\.0\.0$/m);
  const moved = { ...options, items: [{ ...delivery, release: undefined }], releaseMembership: new Map([["moved", "Unreleased"]]) };
  const written = writeChangelog(moved).markdown;
  assert.match(written, /^## Unreleased$/m);
  assert.doesNotMatch(written, /^## 2\.0\.0$/m);
  assert.equal(written.match(/Move this delivery/g)?.length, 1);
  assert.equal(writeChangelog({ ...moved, check: true }).changed, false);
  assert.equal(writeChangelog({ ...moved, checkPending: true }).changed, false);
  assert.equal(writeChangelog(moved).markdown, written);
});

test("replace preserves an empty prepared block outside the selected range", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-limited-prepared-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const prepared = "## 2.0.0 - 2026-11-29\n\n- Retain the out-of-range draft  \n";
  const before = "# Changelog\n\n" + prepared;
  const options = { output, dependencyUpdates: false,
    items: [{ id: "fresh", title: "Current pending notes", type: "Feature", status: "closed" }],
    releaseWindows: [{ heading: "Unreleased" }, { heading: "2.0.0 - 2026-11-30", releaseTag: "v2.0.0", pending: true as const }],
    releaseMembership: new Map([["fresh", "Unreleased"]]) };
  for (const range of [{ limit: 1 }, { sinceVersion: "3.0.0" }]) {
    const limited = { ...options, ...range };
    writeFileSync(output, before);
    const written = writeChangelog(limited).markdown;
    assert.ok(written.endsWith(prepared), JSON.stringify(range));
    assert.match(written, /Current pending notes/u);
    assert.equal(writeChangelog({ ...limited, check: true }).changed, false);
    assert.equal(writeChangelog({ ...limited, checkPending: true }).changed, false);
    assert.equal(writeChangelog(limited).markdown, written);
  }
  assert.doesNotMatch(writeChangelog(options).markdown, /out-of-range draft/u);
});

test("prepared notes preserve top-level appendices and definitions used by retained text", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-prepared-check-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const heading = "2026.11.30 - 2026-11-30";
  const options = { items: [], output, includeEmpty: true, dependencyUpdates: false,
    title: "Changelog [Site][site]",
    releaseWindows: [{ heading, releaseTag: "v2026.11.30", pending: true as const }] };
  const { markdown } = writeChangelog(options);
  const pending = markdown.replace("No changes.", "- Stale");
  writeFileSync(output, pending);
  assert.match(writeChangelog({ ...options, check: true }).message!, /untagged version 2026\.11\.30\./);
  writeFileSync(output, pending + "\n# Appendix\n\nAdditional content\n");
  assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
  writeFileSync(output, pending + "\n[site]: https://example.invalid\n");
  assert.equal(writeChangelog({ ...options, check: true }).changed, true, "the pending definition changes retained link resolution");
});

for (const operation of ["refresh", "remove"] as const) {
  test(`draft ${operation} preserves the final appendix byte for byte`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pm-draft-appendix-"));
    t.after(() => removeGitFixture(dir));
    const output = join(dir, "CHANGELOG.md");
    const heading = "2.0.0";
    const items = operation === "refresh" ? [{ id: "draft", title: "Current draft notes", type: "Feature", status: "closed" }] : [];
    const title = "Changelog\n\n# Context\n\nProject notes.";
    const options = { items, output, title, dependencyUpdates: false,
      releaseWindows: [{ heading, releaseTag: "v2.0.0", pending: true as const }] };
    const draft = "## 2.0.0\n\n### Added\n\n- Stale note\n\n### Fixed\n\n- Another stale note\n\n```md\n# Example only\n```\n\n";
    const expectedDraft = operation === "refresh" ? "## 2.0.0\n\n### Added\n\n- Current draft notes (draft)\n\n" : "";
    const header = `# ${title}\n\n`;
    for (const ending of ["\n", "\r\n"]) {
      const file = (text: string): string => text.replaceAll("\n", ending);
      const appendix = file("# Appendix\n\n| data |  \n\n### Examples\n\n- Keep this  ");
      const before = file(header + draft) + appendix;
      const expected = file(header + expectedDraft) + appendix;
      writeFileSync(output, before);
      const checked = writeChangelog({ ...options, checkPending: true });
      assert.equal(checked.changed, true);
      assert.equal(checked.markdown, expected);
      assert.equal(readFileSync(output, "utf8"), before);
      if (items.length) assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
      assert.deepEqual(Buffer.from(writeChangelog(options).markdown), Buffer.from(expected));
      assert.deepEqual(readFileSync(output), Buffer.from(expected));
      assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
    }
  });
}

test("the repair preview keeps the file check scope when the newest tag has no section", async (t) => {
  const f = await releaseFixture(t);
  f.manifest("2026.11.13");
  f.git("add", "package.json");
  f.commit("Release without notes", 13);
  f.git("tag", "v2026.11.13");
  writeFileSync(f.output, f.published.replace("- pending-shipped", "- Stale shipped entry"));
  const run = (...flags: string[]) => spawnSync(process.execPath, [resolve("src/cli.ts"),
    "--pm-root", f.root, "--all-release-tags", "--no-dependency-updates", "--release-version-from-package",
    "--respect-item-release", "--date-from-version", "--item-url-base", itemBase, "--mode=prepend", ...flags],
  { cwd: dirname(f.output), encoding: "utf8" });
  const result = run("--check", "--json");
  assert.equal(result.status, 1, result.stderr);
  assert.match(JSON.parse(result.stdout).remedy, /Manual repair required/u);
  const preview = run("--check-preview");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /- pending-shipped/u);
  assert.doesNotMatch(preview.stdout, /^## 2026\.11\.13/mu);
  writeFileSync(f.output, preview.stdout);
  const recheck = run("--check");
  assert.equal(recheck.status, 0, recheck.stderr);
});

test("the check documentation includes prepared untagged releases in the pending advisory", () => {
  const readme = readFileSync(resolve("README.md"), "utf8");
  assert.match(readme, /accepts stale notes under the prepared release heading while its\s+version is untagged/);
  const usage = readFileSync(resolve("docs/usage.md"), "utf8");
  assert.match(usage, /^\| `pending_only` \| 0 \| .*prepared untagged release heading/m);
});

test("two concurrent PRs keep their committed versioned file through merge and integration", async (t) => {
  const f = await releaseFixture(t);
  const check = () => acceptsPending(f.cli("--check", "--json"));
  f.git("checkout", "-b", "dependency");
  f.commit("chore(deps): bump example from 1 to 2", 13);
  check();
  f.git("checkout", "-b", "item", "main");
  await f.deliver("pending-delivery", 13);
  f.git("add", ".agents/pm");
  f.commit("Deliver tracker item", 13);
  check();
  f.git("checkout", "main");
  f.git("merge", "--ff-only", "dependency");
  f.git("merge", "--no-ff", "item", "-m", "Integrate second PR");
  check();
  const rendered = f.cli("--stdout");
  assert.match(rendered.stdout, /## Unreleased[\s\S]*pending-delivery/);
  assert.match(rendered.stdout, /- Bump example from 1 to 2/);
  assert.equal(f.read(), f.published);
  assert.equal(f.git("diff", "dependency", "item", "--", "CHANGELOG.md"), "");
  f.git("checkout", "item");
  f.git("merge", "--ff-only", "main");
  check();
  assert.equal(f.read(), f.published);
});

test("replace checks protect the preamble and accept pending edits beside retained releases", async (t) => {
  const f = await releaseFixture(t);
  const stale = f.published.replace("## 2026.11.11", "## Unreleased\n\n- Stale\n\n## 2026.11.11");
  writeFileSync(f.output, stale);
  acceptsPending(f.cli("--check", "--json"));
  writeFileSync(f.output, f.published + "\n## Unreleased\n\n- Stale\n");
  acceptsPending(f.cli("--check", "--json"));
  writeFileSync(f.output, f.published + "\n\n## Unreleased\n\n- Stale\n");
  acceptsPending(f.cli("--check", "--json"));
  writeFileSync(f.output, stale);
  const strict = f.cli("--check-pending", "--json");
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).classification, "tracker_changed");
  assert.match(strict.stderr, /^-- Stale$/m);
  assert.equal(f.read(), stale);
  for (const [from, to] of [["# Changelog", "# Notes"], ["2026.11.10 -", "2026.11.9 -"],
    [" - 2026-11-11", " - 2026-11-12"], ["- pending-shipped", "- edited"], [itemBase, itemBase + "/wrong"]]) {
    const changed = stale.replace(from!, to!);
    assert.notEqual(changed, stale);
    writeFileSync(f.output, changed);
    const result = f.cli("--check", "--json");
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).classification, "tracker_changed");
    assert.equal(f.read(), changed);
  }
});

for (const [before, after] of [
  ["bump example", "bump example from 1 to 2 (#63)"],
  ["bump the actions group with 2 updates", "bump the actions group with 2 updates (#64)"],
]) {
  test(`squash merge changes an unreleased dependency subject: ${after}`, async (t) => {
    const f = await releaseFixture(t);
    f.git("checkout", "-b", "dependency");
    f.commit("chore(deps): " + before, 13);
    assert.equal(f.cli().status, 0);
    const branchNotes = f.read();
    assert.ok(branchNotes.includes("- B" + before.slice(1)));
    assert.doesNotMatch(branchNotes, /\/pull\/6[34]/);
    f.git("add", "CHANGELOG.md");
    f.commit("Record branch notes", 13);
    f.git("checkout", "main");
    f.git("merge", "--squash", "dependency");
    f.commit("chore(deps): " + after, 14);
    acceptsPending(f.cli("--check", "--json"));
    assert.equal(f.read(), branchNotes);
    f.manifest("2026.11.15");
    assert.equal(f.cli("--check").status, 1, "new release section is required");
    assert.equal(f.cli().status, 0);
    const released = f.read();
    assert.match(released, /^## 2026\.11\.15 - 2026-11-15$/m);
    assert.doesNotMatch(released, /^## Unreleased/m);
    const number = after.includes("#63") ? "63" : "64";
    const entry = "- B" + after.slice(1, after.indexOf(" (#")) + ` ([#${number}](https://github.com/example/project/pull/${number}))`;
    assert.ok(released.includes(entry), released);
    assert.equal(f.cli("--check").status, 0);
    f.git("add", "package.json", "CHANGELOG.md");
    f.commit("Record finalized release", 15);
    f.git("tag", "v2026.11.15");
    assert.equal(f.cli("--check").status, 0, "the release is stable after tagging");
    writeFileSync(f.output, released.replace(entry, "- Stale release entry"));
    assert.equal(f.cli("--check").status, 1, "replace compares the finalized entry");
    assert.equal(f.cli("--check", "--mode=prepend").status, 1, "prepend compares the finalized entry");
  });
}

test("plain tracker SDK, standalone and registered host agree on a read-only pending advisory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-plain-check-"));
  t.after(() => removeGitFixture(dir));
  const root = join(dir, ".agents/pm"), output = join(dir, "CHANGELOG.md");
  await runInit("plain", { path: root }, { defaults: true, agentGuidance: "skip" });
  const committed = "# Changelog\n\n## [Unreleased]\n\n- Stale\n";
  writeFileSync(output, committed);
  const options = { items: [], output, dependencyUpdates: false };
  const sdk = writeChangelog({ ...options, check: true });
  assert.equal(sdk.changed, false);
  assert.equal(sdk.classification, "pending_only");
  assert.equal(writeChangelog({ ...options, checkPending: true }).changed, true);
  writeFileSync(output, committed + "\n## Unreleased\n\nNo changes.\n");
  assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only", "adjacent stale sections share one separator");
  writeFileSync(output, committed);
  const stdout: string[] = [], stderr: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => { stdout.push(chunk); return true; });
  t.mock.method(console, "error", (message: string) => { stderr.push(message); });
  const flags = ["--pm-root", root, "--no-dependency-updates", "--output", output, "--check"];
  await cliTestSurface.main([...flags, "--json"]);
  assert.equal(JSON.parse(stdout.join("")).classification, sdk.classification);
  assert.match(stderr.pop()!, /pending_only/);
  stdout.length = 0;
  await cliTestSurface.main(flags);
  assert.deepEqual(stdout, []);
  assert.match(stderr.pop()!, /pending_only/);
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  const optionsHost = { check: true, output, "no-dependency-updates": true };
  const host = await runRegisteredCommandForTest(activation.commands, { command: "changelog generate", pmRoot: root, options: optionsHost });
  const receipt = host.result as { changed: boolean; classification: string };
  assert.equal(receipt.changed, sdk.changed);
  assert.equal(receipt.classification, sdk.classification);
  assert.match(stderr.pop()!, /pending_only/);
  assert.equal(readFileSync(output, "utf8"), committed);
  const title = "Changelog\n\n```md\n## Unreleased\n- literal text\n```";
  writeFileSync(output, "# " + title.replace("literal text", "edited prose") + "\n");
  assert.equal(writeChangelog({ ...options, title, check: true }).changed, true, "fenced headings cannot hide preamble drift");
});

test("the project release note documents the new default and strict opt-in", () => {
  const notice = readFileSync(resolve("CHANGELOG.md"), "utf8").split("\n").find((line) => line.startsWith("> Release note (issue 384)"));
  assert.match(notice ?? "", /Unreleased.*pending_only.*--check-pending/);
});

test("replace checks and writes preserve published bytes across tracker edits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-check-projections-"));
  t.after(() => removeGitFixture(dir));
  let seed = 384;
  for (let sample = 0; sample < 32; sample++) {
    const output = join(dir, `CHANGELOG-${sample}.md`);
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const old = { id: "shipped", status: "closed", title: "Released " + seed, release: "1.0.0" };
    const pending = { id: "next", status: "closed", title: "Pending " + seed };
    const options = { groupBy: "release" as const, output, dependencyUpdates: false };
    const written = writeChangelog({ ...options, items: [old, pending] }).markdown;
    const versionChanged = (seed & 1) === 1, pendingChanged = (seed & 2) === 2;
    const items = [{ ...old, title: versionChanged ? "Edited release" : old.title },
      { ...pending, title: pendingChanged ? "Edited pending" : pending.title }];
    const current = writeChangelog({ ...options, items, check: true });
    const strict = writeChangelog({ ...options, items, checkPending: true });
    assert.equal(readFileSync(output, "utf8"), written);
    const regenerated = writeChangelog({ ...options, items }).markdown;
    assert.equal(current.markdown, regenerated);
    assert.equal(strict.markdown, regenerated);
    assert.equal(regenerated, createChangelog({ ...options, items: [old, items[1]!] }).markdown);
    assert.equal(strict.changed, pendingChanged);
    assert.equal(current.changed, false);
    assert.equal(current.classification, pendingChanged ? "pending_only" : undefined);
  }
});

test("referenced definitions inside Unreleased still protect released headings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-shared-link-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const shipped = { id: "shipped", status: "closed", title: "Released work", release: "[1.0.0]" };
  const options = { items: [shipped], groupBy: "release" as const, output, dependencyUpdates: false };
  const released = writeChangelog(options).markdown;
  assert.match(released, /^## \[1\.0\.0\]$/m);
  const pending = "## Unreleased\n\n- Pending work\n\n";
  for (const placement of ["before", "after"] as const) {
    const addPending = (body: string) => placement === "before"
      ? released.replace("\n## ", "\n" + pending + body + "\n## ")
      : released + "\n" + pending + body;
    const committed = addPending("[1.0.0]: /published\n\n[1.0.0]\n");
    writeFileSync(output, committed);
    const replaced = writeChangelog({ ...options, check: true });
    const withDefinition = released.replace("# Changelog\n\n", "# Changelog\n\n[1.0.0]: /published\n\n");
    assert.equal(replaced.markdown, placement === "before" ? withDefinition : withDefinition + "\n");
    assert.equal(replaced.changed, true, placement);
    assert.equal(replaced.classification, undefined);
    assert.equal(readFileSync(output, "utf8"), committed);

    const unreleased = { id: "pending", status: "closed", title: "New pending work" };
    const prepended = writeChangelog({ ...options, items: [shipped, unreleased], mode: "prepend", check: true });
    assert.match(prepended.markdown, /\[1\.0\.0\]: \/published/);
    assert.equal(prepended.changed, true, placement);
    assert.equal(prepended.classification, undefined);
    assert.equal(readFileSync(output, "utf8"), committed);

    const pendingOnly = addPending("[pending]: /unshipped\n\n[pending]\n");
    writeFileSync(output, pendingOnly);
    assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
    assert.equal(writeChangelog({ ...options, items: [shipped, unreleased], mode: "prepend", check: true }).classification, "pending_only");
    assert.equal(writeChangelog({ ...options, checkPending: true }).changed, true);
    assert.equal(readFileSync(output, "utf8"), pendingOnly);
  }
});

test("prepend cleanup keeps a definition-bearing section and promotion still requires a release update", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-reference-promotion-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const committed = "# Changelog\n\n## Unreleased\n\n[Guide]: /published\n\n## 1.0.0\n\n[guide]\n";
  writeFileSync(output, committed);
  assert.equal(mergeChangelog(committed, "# Changelog\n").markdown, committed);
  const options = { items: [{ id: "shipped", status: "closed", title: "New release" }], version: "2.0.0",
    mode: "prepend" as const, output, dependencyUpdates: false };
  const promoted = writeChangelog({ ...options, check: true });
  assert.match(promoted.markdown, /^## 2\.0\.0$/m);
  assert.match(promoted.markdown, /## 1\.0\.0\n\n\[guide\]/);
  assert.equal(promoted.changed, true);
  assert.equal(promoted.classification, undefined);
  assert.equal(readFileSync(output, "utf8"), committed);
});

test("retained reference links and images use CommonMark label, container and definition precedence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-reference-projection-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const base = { items: [], output, dependencyUpdates: false };
  for (const [reference, definition] of [
    ["[Handbook][GUIDE  link]", "> [guide link]:\n>   </published> 'Published guide'\n"],
    ["[Guide][]", "- [guide]: /published\n"],
    ["![Diagram][ẞ]", "[SS]: /published\n"],
    ["[constructor]", "[CONSTRUCTOR]: /published\n"],
  ]) {
    const options = { ...base, title: "Changelog\n\n" + reference };
    const released = writeChangelog(options).markdown;
    const committed = released + "\n## [Unreleased]\n\n" + definition + "\n- Pending work\n";
    writeFileSync(output, committed);
    assert.equal(writeChangelog({ ...options, check: true }).changed, true, reference);
    assert.equal(readFileSync(output, "utf8"), committed);
  }

  const reference = "[Guide][manual]";
  const options = { ...base, title: "Changelog\n\n" + reference + "\n\n[manual]: /first 'Published'\n" };
  const released = writeChangelog(options).markdown;
  for (const [definition, causesDrift] of [
    ["[manual]: /second 'Pending shadow'\n", true],
    ["[MANUAL]: </first> \"Published\"\n", false],
    ["[manual]: /first 'Changed title'\n", true],
  ] as const) {
    const pending = "## Unreleased\n\n" + definition + "\n";
    writeFileSync(output, released.replace(reference, pending + "## Published\n\n" + reference));
    // Keep the same released bytes on either side. The pending definition
    // precedes the retained definition and wins if its destination/title differs.
    const releaseOptions = { ...base, title: options.title.replace(reference, "## Published\n\n" + reference) };
    const receipt = writeChangelog({ ...releaseOptions, check: true });
    assert.equal(receipt.changed, causesDrift, definition);
    assert.equal(receipt.classification, causesDrift ? undefined : "pending_only");
  }
  writeFileSync(output, released + "\n## Unreleased\n\n[manual]: /unused-shadow\n");
  assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
});

test("pending definitions do not turn literal brackets in retained Markdown into dependencies", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-reference-literals-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  for (const [prose, pending] of [
    ["`[guide]` or \\[guide\\] or [guide](/explicit)", "[guide]: /pending\n"],
    ["[guide]", "~~~md\n[guide]: /example\n~~~\n"],
    ["[guide]", "Paragraph continues\n[guide]: /example\n"],
    ["[guide]", "    [guide]: /indented-example\n"],
  ]) {
    const options = { items: [], output, dependencyUpdates: false, title: "Changelog\n\n" + prose };
    const released = writeChangelog(options).markdown;
    const committed = released + "\n## Unreleased\n\n" + pending;
    writeFileSync(output, committed);
    const receipt = writeChangelog({ ...options, check: true });
    assert.equal(receipt.classification, "pending_only", prose + " " + pending);
    assert.equal(receipt.changed, false);
    assert.equal(readFileSync(output, "utf8"), committed);
  }
});

test("dotless i is distinct in reference labels without altering destinations or titles", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-reference-case-fold-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const base = { items: [], output, dependencyUpdates: false };
  const unmatched = { ...base, title: "Changelog\n\n[ı]" };
  const retained = writeChangelog(unmatched).markdown;
  writeFileSync(output, retained + "\n## Unreleased\n\n[i]: /draft\n");
  assert.equal(writeChangelog({ ...unmatched, check: true }).classification, "pending_only");

  const asciiDefinition = { ...base, title: "Changelog\n\n[ı]\n\n[i]: /other" };
  const released = writeChangelog(asciiDefinition).markdown;
  writeFileSync(output, released + "\n## Unreleased\n\n[ı]: /published\n");
  assert.equal(writeChangelog({ ...asciiDefinition, check: true }).changed, true);

  const sameDefinition = { ...base, title: "Changelog\n\n## Published\n\n[ı] \uE000\n\n[ı]: /dıt&#57345; 'Tıtle&#xE002;'" };
  const original = writeChangelog(sameDefinition).markdown;
  const pending = "## Unreleased\n\n[ı]: /d&#305;t\uE001 \"T&#x131;tle\uE002\"\n\n";
  writeFileSync(output, original.replace("## Published", pending + "## Published"));
  assert.equal(writeChangelog({ ...sameDefinition, check: true }).classification, "pending_only");

  const occupied = Array.from({ length: 0x1900 }, (_, index) => String.fromCharCode(0xE000 + index)).join("");
  writeFileSync(output, original + "\n## Unreleased\n\n" + occupied + "\n");
  assert.equal(writeChangelog({ ...sameDefinition, check: true }).changed, true);
});

test("selected rendering profile determines whether fenced headings delimit released sections", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-profile-headings-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  for (const fence of ["```", "~~~~"]) for (const [open, close] of bracketForms) {
    const committed = "# Changelog\n\n## " + open + "Unreleased" + close
      + "\n\n" + fence + "md\n## 1.0.0\n\n- Old release\n" + fence + "\n";
    writeFileSync(output, committed);
    for (const profile of historicalMarkdownProfiles) {
      for (const mode of ["prepend", "replace"] as const) {
        const options = mode === "prepend"
          ? { version: "1.0.0", items: [{ id: "fixed", status: "closed", title: "New release" }] }
          : { items: [] };
        const receipt = writeChangelog({ ...options, mode, output, dependencyUpdates: false, check: true }, profile);
        assert.equal(receipt.changed, true, profile + " " + mode);
        assert.equal(receipt.classification, undefined);
        assert.doesNotMatch(receipt.markdown, /Old release/);
        if (mode === "prepend") assert.match(receipt.markdown, /## 1\.0\.0\b[\s\S]*- New release/);
        else assert.equal(receipt.markdown, "# Changelog\n");
      }
    }
    for (const profile of modernMarkdownProfiles) {
      const options = { items: [], output, dependencyUpdates: false };
      const receipt = writeChangelog({ ...options, check: true }, profile);
      assert.equal(receipt.changed, false, profile);
      assert.equal(receipt.classification, "pending_only");
      assert.equal(writeChangelog({ ...options, checkPending: true }, profile).changed, true);
    }
    assert.equal(readFileSync(output, "utf8"), committed);
  }
});

test("selected rendering profile applies the prepend writer's terminal whitespace rule before checking", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-profile-whitespace-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  for (const [open, close] of bracketForms) for (const hardBreak of ["  ", "    "]) {
    const committed = "# Changelog\n\n## " + open + "Unreleased" + close
      + "\n\n- Old pending\n\n## 1.0.0\n\n- Retained release" + hardBreak + "\n";
    writeFileSync(output, committed);
    const options = { items: [{ id: "pending", status: "closed", title: "New pending" }],
      mode: "prepend" as const, output, dependencyUpdates: false };
    for (const profile of [...historicalMarkdownProfiles, ...modernMarkdownProfiles]) {
      const exact = writeChangelog({ ...options, checkPending: true }, profile);
      const receipt = writeChangelog({ ...options, check: true }, profile);
      const expectedEnding = modernMarkdownProfiles.some((modern) => modern === profile) ? hardBreak + "\n" : "\n";
      assert.equal(receipt.markdown, exact.markdown);
      assert.ok(receipt.markdown.endsWith("- Retained release" + expectedEnding), profile);
      assert.match(receipt.markdown, /New pending/);
      assert.equal(exact.changed, true);
      assert.equal(receipt.changed, false, profile);
      assert.equal(receipt.classification, "pending_only");
      assert.equal(readFileSync(output, "utf8"), committed);
    }
  }
});

test("escaped release labels share one identity across checks, cleanup, promotion and replacement", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-escaped-pending-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const options = { items: [], output, dependencyUpdates: false };
  const title = "# Changelog\n";
  const history = "## 1.0.0\n\n- Old release\n";
  const release = "## 2.0.0 - 2026-11-27\n\n- Current release\n";
  for (const [open, close] of bracketForms) {
    for (const suffix of ["", " - 2026-11-27"]) {
      const pending = "## " + open + "uNrElEaSeD" + close + suffix + "\n\n";
      const committed = title + "\n" + pending + "- Pending work\n";
      writeFileSync(output, committed);
      const check = writeChangelog({ ...options, check: true });
      assert.equal(check.changed, false, pending);
      assert.equal(check.classification, "pending_only", pending);
      assert.equal(writeChangelog({ ...options, checkPending: true }).changed, true, pending);
      assert.equal(readFileSync(output, "utf8"), committed);
      const withHistory = title + "\n" + release + "\n" + pending + "- Pending work\n";
      writeFileSync(output, withHistory);
      assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only", "the published block is retained");
      assert.equal(mergeChangelog(title + "\n" + pending + "No changes.\n\n" + history, title).markdown, title + "\n" + history);
      assert.equal(mergeChangelog(committed + "\n" + history, title + "\n" + release).markdown, title + "\n" + release + "\n" + history);
      const decoratedRelease = "## " + open + "v02.0.0" + close + suffix + "\n\n- Stale release\n";
      assert.equal(mergeChangelog(title + "\n" + decoratedRelease + "\n" + history, title + "\n" + release).markdown,
        title + "\n" + release + "\n" + history);
    }
  }
  for (const malformed of [
    "\\[Unreleased", "Unreleased\\]", "\\\\[Unreleased\\]", "\\[Unreleased\\\\]", "\\[Unreleased\\\\\\]",
    "\\[Unreleased\\](https://example.invalid)", "[Unreleased\\](https://example.invalid)",
    "\\[Unreleased](https://example.invalid)", "\\[Unreleased\\] notes", "\\[Unreleased [detail]\\]", "\\[\\]",
  ]) {
    const committed = title + "\n## " + malformed + "\n\nNo changes.\n";
    writeFileSync(output, committed);
    assert.equal(writeChangelog({ ...options, check: true }).changed, false, malformed);
    assert.equal(mergeChangelog(committed, title).markdown, committed, malformed);
  }
});

test("escaped heading identity reaches structured versions and summary labels", () => {
  for (const [open, close] of bracketForms) {
    const pending = open + "Unreleased" + close;
    const version = open + "v02.0.0" + close + " - 2026-11-27";
    const options = { groupBy: "release" as const, dependencyUpdates: false,
      items: [{ id: "next", title: "Pending", status: "closed" }, { id: "previous", title: "Released", status: "closed", release: "2.0.0" }],
      releaseWindows: [{ heading: pending }, { heading: version, releaseTag: "v2.0.0" }],
      releaseMembership: new Map([["next", pending]]) };
    const document = buildChangelogDocument(options);
    assert.deepEqual(document.releases.map(({ heading, version }) => [heading, version]), [[pending, undefined], [version, "2.0.0"]]);
    assert.deepEqual(createChangelogSummary(options).map(formatSummaryLine), ["[Unreleased] Other: Pending (next)", "[2.0.0] Other: Released (previous)"]);
  }
});

test("tagged publication requires an exact heading across Markdown, document and summary generation", (t) => {
  const version = "1.0.0";
  for (const heading of [version, ...bracketForms.map(([open, close]) => open + version + close)]) {
    const dir = mkdtempSync(join(tmpdir(), "pm-escaped-publication-"));
    t.after(() => removeGitFixture(dir));
    initGitFixture(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: fixtureEnvironment(), stdio: "pipe" });
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## " + heading + " - 2026-11-27\n\n- Published\n");
    git("add", "CHANGELOG.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-m", "chore(deps): bump example from 1 to 2 (#6)");
    git("tag", "v" + version);
    const options = { items: [], gitCwd: dir, releaseWindows: resolveReleaseTagWindows({ cwd: dir }) };
    const markdown = createChangelog(options).markdown;
    const document = buildChangelogDocument(options);
    const summary = createChangelogSummary(options);
    if (heading === version) {
      assert.match(markdown, /^## 1\.0\.0[^\n]*\n\n### Dependencies/m);
      assert.equal(document.releases[0]?.dependencies?.length, 1);
      assert.deepEqual(summary.map(({ version, category }) => [version, category]), [[version, "Dependencies"]]);
    } else {
      assert.equal(markdown, "# Changelog\n", heading);
      assert.deepEqual(document.releases, []);
      assert.deepEqual(summary, []);
    }
  }
});

test("installed pm host emits the same pending verdict in JSON and TOON", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-host-check-"));
  t.after(() => removeGitFixture(dir));
  const root = join(dir, ".agents/pm");
  await runInit("pending", { path: root }, { defaults: true, agentGuidance: "skip" });
  const installed = join(root, "extensions/pm-changelog");
  mkdirSync(installed, { recursive: true });
  for (const file of ["dist", "package.json", "manifest.json"]) cpSync(resolve(file), join(installed, file), { recursive: true });
  symlinkSync(resolve("node_modules"), join(installed, "node_modules"), "junction");
  const output = join(dir, "CHANGELOG.md");
  for (const heading of ["Unreleased", "\\[Unreleased\\]"]) for (const json of [true, false]) {
    const committed = "# Changelog\n\n## " + heading + "\n\n- Pending work\n";
    writeFileSync(output, committed);
    const result = spawnSync(process.execPath, [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
      "--path", root, ...(json ? ["--json"] : []), "changelog", "generate", "--check",
      "--output", output, "--no-dependency-updates"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const receipt = (json ? JSON.parse(result.stdout) : decode(result.stdout)) as { changed: boolean; classification?: string };
    assert.equal(receipt.changed, false);
    assert.equal(receipt.classification, "pending_only");
    assert.match(result.stderr, /Drift classification: pending_only/);
    assert.equal(readFileSync(output, "utf8"), committed);
  }
});
