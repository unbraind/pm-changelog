import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, test } from "node:test";

import { buildChangelogDocument, createChangelog, createChangelogSummary, PREVIOUS_RENDERING_VERSION } from "../src/index.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, removeGitFixture, textGitFixture } from "./git-fixture.ts";
import { runNodeFixture } from "./support/cli-fixture.ts";

/**
 * Tests for the section-level deduplication of commit-derived pull-request
 * entries (GH #537): one squash-merged pull request whose GitHub merge leaves
 * two commits on main (the carrying change plus an extra, empty, commit with
 * the same subject) renders exactly one `### Dependencies` entry. Every test
 * uses a real temporary git repository with real commits and tags — no mocked
 * git, no stubbed child_process.
 */
const githubRepo = "https://github.com/example/project";

/** Run git in a fixture repo with the shared fixture identity. */
function gitIn(dir: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir, encoding: "utf8", env: childEnvironment(env), stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/** Create an empty repository bound to the fixture environment. */
function gitRepo(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "pm-changelog-pr-dedupe-"));
  initGitFixture(dir, ["--quiet", "--initial-branch=main"]);
  return { dir, env: { ...fixtureEnvironment(), TZ: "UTC", ...fixtureGitIdentity } };
}

/** Commit a real change under a fixed date, so the commit carries the change. */
function commitChange(dir: string, env: NodeJS.ProcessEnv, subject: string, date: string): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: `1.0.${Date.now()}` }), "utf-8");
  gitIn(dir, env, "add", "package.json");
  commitDatedFixture(dir, env, date, subject);
}

/** Commit an empty duplicate subject, like a squash merge's recorded merge commit. */
function commitEmpty(dir: string, env: NodeJS.ProcessEnv, subject: string, date: string): void {
  commitDatedFixture(dir, env, date, subject);
}

/** Render the single-section changelog with dependency updates and GitHub links. */
function renderSingle(dir: string, version = "2026.12.20"): string {
  return createChangelog({
    items: [], version, date: version.replace(/\./g, "-"), dependencyUpdates: true,
    gitCwd: dir, itemUrlBase: githubRepo,
  }).markdown;
}

/** Run a dependency-commit script in a real repository and return its rendered bullets. */
function renderBullets(script: (commit: (subject: string, date: string, empty: boolean) => void) => void): string[] {
  const { dir, env } = gitRepo();
  try {
    script((subject, date, empty) => empty ? commitEmpty(dir, env, subject, date) : commitChange(dir, env, subject, date));
    return renderSingle(dir).split("\n").filter((line) => line.startsWith("- Bump "));
  } finally {
    removeGitFixture(dir);
  }
}

/** The linked bullet a merged Dependabot pull request renders. */
function bullet(description: string, pr: number): string {
  return `- ${description} ([#${pr}](${githubRepo}/pull/${pr}))`;
}

/** Extract one `## <heading>` section's bytes, up to the next `## ` heading. */
function sectionOf(markdown: string, heading: string): string {
  const start = markdown.indexOf(`## ${heading}`);
  assert.notEqual(start, -1, `missing section ${heading}`);
  const rest = markdown.slice(start);
  const end = rest.indexOf("\n## ", 1);
  return rest.slice(0, end === -1 ? undefined : end);
}

/** Build the #444 squash-merge fixture: the carrying change, then an empty
 * duplicate commit with the same subject, plus its single-window options. */
function squashMergeFixture(): { dir: string; options: Parameters<typeof createChangelog>[0] } {
  const { dir, env } = gitRepo();
  const subject = "chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)";
  commitChange(dir, env, subject, "2026-12-16T02:46:07Z");
  commitEmpty(dir, env, subject, "2026-12-16T02:46:08Z");
  return {
    dir,
    options: {
      items: [], version: "2026.12.20", date: "2026-12-20",
      dependencyUpdates: true, gitCwd: dir, itemUrlBase: githubRepo,
    },
  };
}

describe("dependency PR dedupe", () => {
  it("renders one entry when the carrying commit precedes an empty duplicate, in markdown, summary and document", () => {
    const { dir, options } = squashMergeFixture();
    try {
      const markdown = createChangelog(options).markdown;
      const lines = markdown.split("\n").filter((line) => line.includes("Bump tsx"));
      assert.equal(lines.length, 1, markdown);
      assert.equal(lines[0], bullet("Bump tsx from 4.19.2 to 4.19.3", 444));
      const summary = createChangelogSummary(options).filter((entry) => entry.category === "Dependencies");
      assert.equal(summary.length, 1);
      assert.equal(summary[0]?.id, "#444");
      const document = buildChangelogDocument(options);
      assert.equal(document.releases[0]?.dependencies?.length, 1);
      assert.equal(document.releases[0]?.dependencies?.[0]?.pr_number, 444);
    } finally {
      removeGitFixture(dir);
    }
  });

  it("renders the identical single entry when the empty duplicate precedes the carrying commit", () => {
    const lines = renderBullets((commit) => {
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)", "2026-12-16T02:46:06Z", true);
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)", "2026-12-16T02:46:07Z", false);
    });
    assert.deepEqual(lines, [bullet("Bump tsx from 4.19.2 to 4.19.3", 444)]);
  });

  it("keeps two entries for two different pull requests with the same subject", () => {
    const lines = renderBullets((commit) => {
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)", "2026-12-16T02:46:07Z", false);
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#445)", "2026-12-17T02:46:07Z", false);
    });
    assert.deepEqual(lines, [
      bullet("Bump tsx from 4.19.2 to 4.19.3", 445),
      bullet("Bump tsx from 4.19.2 to 4.19.3", 444),
    ]);
  });

  it("keeps every entry for commits without a PR number", () => {
    const lines = renderBullets((commit) => {
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3", "2026-12-16T02:46:07Z", false);
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#446)", "2026-12-17T02:46:07Z", false);
      commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3", "2026-12-18T02:46:07Z", false);
    });
    assert.deepEqual(lines, [
      "- Bump tsx from 4.19.2 to 4.19.3",
      bullet("Bump tsx from 4.19.2 to 4.19.3", 446),
      "- Bump tsx from 4.19.2 to 4.19.3",
    ]);
  });

  it("keeps the entry of the commit that carries the change when both duplicates are non-empty", () => {
    // Oldest first on the first-parent chain: both carry a change, the oldest wins.
    const lines = renderBullets((commit) => {
      commit("chore(deps): bump left from 1.0.0 to 1.0.1 (#900)", "2026-12-16T02:46:07Z", false);
      commit("chore(deps): bump right from 1.0.0 to 1.0.1 (#900)", "2026-12-17T02:46:07Z", false);
    });
    assert.deepEqual(lines, [bullet("Bump left from 1.0.0 to 1.0.1", 900)]);
  });

  it("keeps the oldest entry when neither duplicate carries a change", () => {
    // Two empty commits for one PR: none carries the change, the oldest wins.
    const lines = renderBullets((commit) => {
      commit("chore(deps): bump emptya from 1.0.0 to 1.0.1 (#901)", "2026-12-16T02:46:07Z", true);
      commit("chore(deps): bump emptyb from 1.0.0 to 1.0.1 (#901)", "2026-12-17T02:46:07Z", true);
    });
    assert.deepEqual(lines, [bullet("Bump emptya from 1.0.0 to 1.0.1", 901)]);
  });

  it("deduplicates a root dependency commit that has no parent tree to compare", () => {
    // The repository's very first commit carries the bump, then an empty
    // duplicate references the same PR: the root has no parent tree at all.
    const lines = renderBullets((commit) => {
      commit("chore(deps): bump root from 1.0.0 to 1.0.1 (#500)", "2026-12-16T02:46:07Z", false);
      commit("chore(deps): bump root from 1.0.0 to 1.0.1 (#500)", "2026-12-16T02:46:08Z", true);
    });
    assert.deepEqual(lines, [bullet("Bump root from 1.0.0 to 1.0.1", 500)]);
  });

  it("deduplicates within each section and keeps a pull request that two sections list", () => {
    const { dir, env } = gitRepo();
    try {
      commitChange(dir, env, "chore: initial release", "2026-09-15T10:00:00Z");
      gitIn(dir, env, "tag", "v2026.09.18");
      const subject = "chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)";
      commitChange(dir, env, subject, "2026-09-19T10:00:00Z");
      commitEmpty(dir, env, subject, "2026-09-19T10:00:01Z");
      // The leading Unreleased window has no bounded start, so it reads all
      // history; the pending window reads the exact tag range: the same merged
      // PR appears in both sections, once in each, after per-section dedupe.
      const markdown = createChangelog({
        items: [],
        releaseWindows: [
          { heading: "Unreleased" },
          { heading: "2026.9.20 - 2026-09-20", since: "2026-09-18T00:00:00Z", sinceExclusive: true },
          { heading: "2026.9.18 - 2026-09-18", releaseTag: "v2026.09.18", until: "2026-09-18T00:00:00Z" },
        ],
        dependencyUpdates: true, gitCwd: dir, itemUrlBase: githubRepo,
      }).markdown;
      assert.equal(markdown.split("[#444]").length - 1, 2, markdown);
      const unreleased = sectionOf(markdown, "Unreleased");
      assert.equal(unreleased.split("[#444]").length - 1, 1, unreleased);
      const pending = sectionOf(markdown, "2026.9.20 - 2026-09-20");
      assert.equal(pending.split("[#444]").length - 1, 1, pending);
      assert.ok(!pending.includes("Bump tsx\n- Bump tsx"), "the section must not list the merged PR twice");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("still renders both duplicates under the previous rendering profile, so committed files stay classifiable", () => {
    const { dir, options } = squashMergeFixture();
    try {
      const previous = createChangelog(options, undefined, PREVIOUS_RENDERING_VERSION).markdown;
      const duplicates = [bullet("Bump tsx from 4.19.2 to 4.19.3", 444), bullet("Bump tsx from 4.19.2 to 4.19.3", 444)];
      assert.deepEqual(previous.split("\n").filter((line) => line.includes("Bump tsx")), duplicates);
      assert.equal(createChangelog(options).markdown.split("\n").filter((line) => line.includes("Bump tsx")).length, 1);
    } finally {
      removeGitFixture(dir);
    }
  });
});

test("a published section that already lists the merged pull request twice stays verbatim, and only generated sections deduplicate", (t) => {
  const dir = gitFixtureDirectory(t, "pmc-pr-dedupe-published-");
  initGitFixture(dir);
  const env: NodeJS.ProcessEnv = { ...fixtureEnvironment(), PATH: process.env.PATH, TZ: "UTC", ...fixtureGitIdentity };
  const git = textGitFixture(dir, env);
  const commit = (subject: string, date: string) => commitDatedFixture(dir, env, date, subject, ["-c", "commit.gpgsign=false"]);
  const writePackage = (version: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version }));
  const publishedBullet = bullet("Bump tsx from 4.19.2 to 4.19.3", 444);
  const publishedSection = `## 2026.11.15 - 2026-11-15\n\n### Dependencies\n\n${publishedBullet}\n${publishedBullet}\n`;
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items: [] }));

  writePackage("2026.11.10");
  git("add", "package.json");
  commit("Release fixture v2026.11.10", "2026-11-10T10:00:00Z");
  git("tag", "v2026.11.10");
  // The squash merge GitHub recorded for #444: the carrying change, then an
  // empty commit with the same subject whose parent is the carrying commit.
  writeFileSync(join(dir, "pins.json"), JSON.stringify(["4.19.2"]) + "\n");
  git("add", "pins.json");
  commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)", "2026-11-11T10:00:00Z");
  commit("chore(deps-dev): bump tsx from 4.19.2 to 4.19.3 (#444)", "2026-11-11T10:00:01Z");
  // A published section as the pre-fix generator rendered it: the duplicate.
  writePackage("2026.11.15");
  writeFileSync(join(dir, "CHANGELOG.md"), `# Changelog\n\n${publishedSection}`);
  git("add", "CHANGELOG.md", "package.json");
  commit("Release fixture v2026.11.15", "2026-11-15T18:00:00Z");
  git("tag", "v2026.11.15");
  // The same squash-merge shape after the release: the next generated section.
  writeFileSync(join(dir, "pins.json"), JSON.stringify(["4.19.3"]) + "\n");
  git("add", "pins.json");
  commit("chore(deps): bump marked from 1.0.0 to 1.0.1 (#450)", "2026-11-18T10:00:00Z");
  commit("chore(deps): bump marked from 1.0.0 to 1.0.1 (#450)", "2026-11-18T10:00:01Z");
  writePackage("2026.11.20");
  git("add", "package.json");
  commit("Set the next package version", "2026-11-18T18:00:00Z");

  const result = runNodeFixture([
    resolve("src/cli.ts"), "--input", "items.json", "--all-release-tags",
    "--release-version-from-package", "--date-from-version", "--respect-item-release",
    "--dependency-updates", "--item-url-base", `${githubRepo}/blob/main/.agents/pm`,
    "--output", "CHANGELOG.md",
  ], dir, env);
  assert.equal(result.status, 0, result.stderr);
  const written = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
  // The published section keeps its committed bytes, duplicate included.
  assert.ok(written.includes(publishedSection), `the published section must stay verbatim:\n${written}`);
  assert.equal(written.split("[#444]").length - 1, 2);
  // Only the generated pending section deduplicates its merged pull request.
  assert.equal(written.split("[#450]").length - 1, 1);
});
