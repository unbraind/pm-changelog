import { cliTestSurface } from "../src/cli.ts";

/** Project release notice retained by every full changelog regeneration. */
const PROJECT_CHANGELOG_TITLE = "Changelog\n\n> Compatibility: explicit tag options (--all-release-tags, --since-previous-tag, --until-release-tag) now require an accessible Git repository and fail with MissingTagHistoryError in source archives and container contexts without Git history. Use tracker-only generation or --milestones there.\n\n> Release note (issue 337): empty Unreleased sections are always omitted; --include-empty retains only versioned release sections. Callers' committed changelogs drop the legacy empty Unreleased / No changes. block on their next regeneration, including prepend mode. Non-empty unreleased items and dependency notes are preserved.\n\n> Release note (issue 384): file checks now accept changes confined to Unreleased and report pending_only. Versioned sections are compared after normalizing CRLF to LF. Use --check-pending for a strict check including Unreleased.\n\n> Release note (issue 449): generation and checks with `--all-release-tags` now refuse with `release_tags_stale` when a release tag advertised by the configured remote (default `origin`) is missing locally or points at a different commit. Run `git fetch --tags --force origin` (or use your selected remote), or pass `--no-verify-remote-release-tags` to intentionally use local tags only. An unavailable remote warns and does not block generation or checks.\n\n> Release note (issue 451): writing and checking full tag history now use the same released sections. A self-contained section from the release tag takes precedence over the inherited committed section. Regeneration refreshes reconstructed history after tracker corrections only when neither committed source supplies a usable section.\n\n> Release note (issue 472): a released section now comes from the newest release tag that contains its own tag and holds a self-contained copy of it, then from its own tag. Corrections that later releases published for older sections are kept. 2026.12.12 restored each section as its own tag first shipped it, which could drop entries that those corrections had listed.\n\n> Release note (issue 476): if a later release published a shortened section, set `pmChangelog.publishedSectionOverrides` in the root `package.json` to select an earlier published copy. Regenerate and check the file. Remove each override once the newest release publishes identical bytes.\n\n> Release note (issue 588): an item id counts as listed when the changelog references any of its selected tracker records. Publication checks with `--fail-on-omitted`, including SDK write checks, now pass where the last-record rule falsely reported an omission.";

/** Caller arguments; published dependency notes stay on unless the caller turns them off explicitly. */
const forwarded = process.argv.slice(2);
const dependencyNotes = forwarded.some(argument => argument === "--dependency-updates" || argument === "--no-dependency-updates") ? [] : ["--dependency-updates"];

await cliTestSurface.runWithOmissionDiagnostics([
  "--pm-root",
  ".agents/pm",
  "--mode",
  "replace",
  "--output",
  "CHANGELOG.md",
  "--all-release-tags",
  ...dependencyNotes,
  "--release-version-from-package",
  "--date-from-version",
  "--item-url-base",
  "https://github.com/unbraind/pm-changelog/blob/main/.agents/pm",
  "--respect-item-release",
  "--pm-bin",
  "./node_modules/.bin/pm",
  "--pm-arg=--output-budget",
  "--pm-arg=unbounded",
  "--pm-arg=--output-limit",
  "--pm-arg=unbounded",
  "--title", PROJECT_CHANGELOG_TITLE,
  ...forwarded,
]);
