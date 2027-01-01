import { fileRefusal, readChangelogFile, readCommandFile, writeCommandFile } from "./command-files.ts";
import { fromMarkdown, type Options as MarkdownOptions } from "mdast-util-from-markdown";
import type { ListItem, RootContent } from "mdast";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { releaseIssueUrl, isImportedIssue, linkedMirror, linkedIssueFields, projectLinkedDeliveries, type DeliveryEntry } from "./linked-deliveries.ts";
import { comparePendingDrift, externallyDefinedReleaseBlocks,
  conflictingRestoredReference, preambleReferenceChanged, preparedReleaseHeading, releaseReferenceTargets,
  markdownDefinitionBlocks, retainedReferenceDefinitions, type PendingDriftProjection, type ReleaseReferenceTargets } from "./check-drift.ts";
import { isLineTerminator, isMarkdownWhitespace, normalizeLineEndings, sameChangelogText, trimMarkdownBlankLinesAtEnd } from "./line-endings.ts";
import { formatPendingReleaseHeadingDate, listReleaseTags, normalizeReleaseKey, resolveReleaseTagWindows, tryCalendarDateFromVersion } from "./release-context.ts";
import { normalizeUnicodeText } from "./output-unicode.ts";
import { additiveEntryFingerprint, additiveEntryItemIds, displacedEntries, PublishedSectionRelocationError,
  readRelocationEntries, publicationEntryFingerprint, publicationEntryText, relocationFingerprint, formatLateReleaseMarker,
  lateReleaseMarker, withoutLateReleaseMarkers,
  missingPublishedEntries, publishedBulletText, type RelocationEntry } from "./published-relocations.ts";
import { readContractChange } from "./contract-changes.ts";
import { assertReceiptOptions, ChangeReceiptError, changeIdentity, validateChangeReceipts, writeChangeReceipts, type ChangeReceipt } from "./change-receipts.ts";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { EXIT_CODE, PmCliError, inspectCompleteListResult, resolveCompletionTimestamp } from "@unbrained/pm-cli/sdk";
import { certifyCompleteListResult } from "@unbrained/pm-cli/sdk/runtime";
import type { SchemaListResult, CompletionTimestampSource } from "@unbrained/pm-cli/sdk";

import { isNonChangeClosure, needsNeutralClosure, countNonChangeClosures, isDoneStatus, normalizeChangelogStatus, defaultDoneStatuses } from "./closure-policy.ts";

import { builtinItemFolder, encodeItemPathSegment, resolveItemFolder } from "./item-links.ts";
import { assertNoChangelogOmissions, assertNoReleasedOmissions, assertNoUnreleasedOmissions, assertOmissionCheckApplicable } from "./omission-check.ts";

import type {
  ChangelogClaimSource,
  ChangelogStatusContext,
  ChangelogAttributionProvenance,
  ChangelogDocument,
  ChangelogEntryFrom,
  ChangelogEntryReferences,
  ChangelogDocumentItem,
  ChangelogDocumentRelease,
  ChangelogDocumentSection,
  ChangelogReleaseWindow,
  ChangelogSelectionReport,
  ChangelogSectionBy,
  ChangelogSection,
  ChangelogSummaryEntry,
  CreateChangelogOptions,
  DependencyCommit,
  GeneratedChangelog,
  GenerateChangelogOptions,
  MergeChangelogOptions,
  MergeChangelogResult,
  PmItem,
  PublishedSectionOmittedItems,
  PublishedSectionOverride,
  PublishedSectionRelocation,
  ReadPmItemsOptions,
  SemverBump,
  SemverSuggestion,
  WriteChangelogOptions,
  WriteChangelogResult,
} from "./types.ts";

/** Rendering contract revision. Bump on every output-affecting change and retain
 * the preceding rules in this shared pipeline for exact check diagnostics. */
export const RENDERING_VERSION = "2026.12.26";
/** Previous output contract listed a pull request once for each issue it closed. */
export const PREVIOUS_RENDERING_VERSION = "2026.12.22";
/** Dependabot's squash-merged subjects: a conventional-commit type, a `deps` or
 * `deps-dev` scope, and the `bump` verb (`build(deps-dev): bump jscpd from …`,
 * `chore(deps): bump the codeql-action group with 2 updates`). The type, scope
 * and verb are case-insensitive to follow repository commit styles. Requiring
 * the verb keeps a hand-written `fix(deps): correct loader` out of the section.
 * Linear-time: anchored start, one character-class run for the type, and a
 * fixed alternation of literals — no nested quantifiers. */
const DEPENDABOT_SUBJECT = /^[\w-]+\((?:deps|deps-dev)\): bump /i;
/** Published dependency acceptance through 2026.11.11; keep it when advancing profiles. */
const LEGACY_DEPENDABOT_SUBJECT = /^[\w-]+\((?:deps|deps-dev)\): bump /;
/** Retained output contracts in the same generator. Never remove older ordering
 * comparisons when advancing the current/previous Markdown rendering revisions.
 * `releasedSections` names where a released section's bytes come from first:
 * the inherited committed file, the section's own tag, or the newest release
 * tag. `inheritedReferences` indexes inherited link destinations.
 * `dependencyDedupe` collapses the extra commits one merged pull request can
 * leave on main into a single section entry; only 2026.12.19 and later render
 * each merged pull request once, and every retained profile still renders
 * the duplicates its published sections carry. `closingPullRequestOnce` lists the
 * issues one pull request closed as a single entry with all their references. */
export const RENDERING_PROFILES = {
  "2026.12.26": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: true, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: true, changedIn: "2026.12.26" },
  "2026.12.22": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: true, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.26" },
  "2026.12.19": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: true, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.22" },
  "2026.12.18": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.19" },
  "2026.12.13-2": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.18" },
  "2026.12.13-1": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "newest-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.13-2" },
  "2026.12.12-1": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "own-tag", inheritedReferences: true, closingPullRequestOnce: false, changedIn: "2026.12.13-1" },
  "2026.12.11-1": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "own-tag", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.12.12-1" },
  "2026.12.4": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.12.11-1" },
  "2026.11.29-1": { metadataFirst: true, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.12.4" },
  "2026.11.29": { metadataFirst: false, linkedDeliveries: true, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.29-1" },
  "2026.11.12": { metadataFirst: false, linkedDeliveries: false, dependencySubject: DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.29" },
  "2026.11.11": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: true, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.12" },
  "2026.11.10": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: true, modernMarkdown: false, completionOrder: true, emptyUnreleased: false, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.11" },
  "2026.11.7": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: false, modernMarkdown: false, completionOrder: true, emptyUnreleased: true, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.10" },
  "2026.11.6": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: false, modernMarkdown: false, completionOrder: false, emptyUnreleased: true, releasedSections: "inherited", inheritedReferences: false, closingPullRequestOnce: false, changedIn: "2026.11.7" },
} as const;
/** Supported output contracts; package dependency upgrades need not bump these. */
export type RenderingVersion = keyof typeof RENDERING_PROFILES;
/** Older profiles survive subsequent current/previous rendering-version bumps. */
export const HISTORICAL_RENDERING_VERSIONS = (Object.keys(RENDERING_PROFILES) as RenderingVersion[])
  .filter((version) => compareVersionStrings(version, RENDERING_VERSION) < 0)
  .sort((a, b) => compareVersionStrings(b, a));

const DEFAULT_TITLE = "Changelog";
/** A display-only title attached after category selection. */
const fixedEntryTitle = Symbol("imported Fixed entry title");
/** Names the pull request a Fixed entry title comes from. */
const fixedEntryPullRequest = Symbol("imported Fixed entry pull request");
const SUPPRESSED_PENDING_RELEASE = Symbol.for("pm-changelog.suppressedPendingRelease");
const DEFAULT_PM_JSON_MAX_BUFFER = 64 * 1024 * 1024;

type PmCommand = { bin: string; argsPrefix: string[] };

/** Complete replaceable boundaries used while resolving the installed pm CLI. */
export interface InstalledPmCommandResolutionDependencies {
  resolveManifestPath: () => string;
  readManifest: (path: string) => string;
  pathExists: (path: string) => boolean;
  nodeExecutable: string;
}

const DEFAULT_INSTALLED_PM_COMMAND_DEPENDENCIES: InstalledPmCommandResolutionDependencies = {
  resolveManifestPath: () => createRequire(import.meta.url).resolve("@unbrained/pm-cli/package.json"),
  readManifest: (path) => readFileSync(path, "utf-8"),
  pathExists: existsSync,
  nodeExecutable: process.execPath,
};

let resolvedPmCommand: PmCommand | undefined;

const CATEGORY_ORDER = [
  "Added",
  "Changed",
  "Changed (SDK contract)",
  "Fixed",
  "Removed",
  "Security",
  "Deprecated",
  "Other",
  "Closed",
] as const;

type Category = (typeof CATEGORY_ORDER)[number];

/** Trailing `(#NNN)` PR reference at the end of a commit subject. Linear-time:
 * a single greedy `\d+` followed by a literal `)` and end anchor. When no `)`
 * is present the quantifier backtracks one digit at a time (O(n), not
 * exponential) before the overall match fails. */
const PR_NUMBER = /\(#(\d+)\)$/;

/** Field separator of the deduplicating dependency `git log --format`, from the
 * C0 control range a real commit subject cannot carry. */
const DEPENDENCY_FIELD = "\x1f";

/** Extract `owner`/`repo` from a GitHub `--item-url-base` URL. Linear-time:
 * negated character classes `[^/]+` cannot backtrack across `/`, and the
 * prefix is a chain of literals. */
const GITHUB_URL_PREFIX = /^https:\/\/github\.com\/([^/]+)\/([^/]+)/;

/** Parse a git commit subject as a Dependabot dependency bump, or return
 * `undefined` when the subject does not match the Dependabot conventional-
 * commit pattern.
 *
 * Recognised subjects follow the form
 * `<type>(deps|deps-dev): bump … (#NNN)`. The conventional prefix is stripped,
 * the first letter of the remaining description is capitalised, and the
 * trailing `(#NNN)` PR number is extracted when present.
 *
 * @param subject - A single-line git commit subject.
 * @returns The parsed commit, or `undefined` when the subject is not
 * Dependabot-shaped. */
export function parseDependencyCommit(subject: string): DependencyCommit | undefined {
  return parseDependencyCommitForRendering(subject, RENDERING_VERSION);
}

/** Parse one subject with a declared published matcher, sharing all extraction rules. */
function parseDependencyCommitForRendering(subject: string, renderingVersion: RenderingVersion): DependencyCommit | undefined {
  if (!RENDERING_PROFILES[renderingVersion].dependencySubject.test(subject)) return undefined;
  // The matcher guarantees the "): " separator; slice the original to preserve case.
  let description = subject.slice(subject.indexOf(": ") + 2);
  let prNumber: number | undefined;
  const prMatch = PR_NUMBER.exec(description);
  if (prMatch) {
    prNumber = Number(prMatch[1]);
    description = description.slice(0, prMatch.index).trim();
  }
  description = description.charAt(0).toUpperCase() + description.slice(1);
  return { subject, description, prNumber };
}

/** Extract the `owner`/`repo` pair from a GitHub `--item-url-base` URL, or
 * return `undefined` when the URL is not a `https://github.com/<owner>/<repo>/…`
 * URL. Used to derive PR links for dependency bullets. */
export function resolveGithubOwnerRepo(
  itemUrlBase: string,
): { owner: string; repo: string } | undefined {
  const match = GITHUB_URL_PREFIX.exec(itemUrlBase);
  if (!match) return undefined;
  return { owner: match[1], repo: match[2] };
}

/** Whether a git command succeeds in `gitCwd`, with its output discarded. */
function gitSucceeds(gitCwd: string, args: readonly string[]): boolean {
  return spawnSync("git", args, { cwd: gitCwd, stdio: "ignore", maxBuffer: DEFAULT_PM_JSON_MAX_BUFFER }).status === 0;
}

/** One release window's commit range for `--dependency-updates`: the tag it
 * starts after, the ref it ends at, and the window's own time bounds. */
interface DependencyRange {
  readonly sinceRef?: string;
  readonly untilRef?: string;
  readonly sinceTimestamp?: string;
  readonly untilTimestamp?: string;
  /** An explicit upper time bound (a single release's `--until`), applied in
   * every branch: on top of an exact tag range, and in place of the window's
   * own end on the time-bounded fallback. Tags already end an exact range, so a
   * bound derived from them is never passed here. */
  readonly cutoff?: string;
}

/** Read only non-merge Dependabot-shaped commit subjects.
 *
 * The range is exact whenever the tags allow it: `sinceRef..untilRef` when the
 * older tag is an ancestor of the newer one, still bounded by an explicit
 * `--until` cutoff so later dependency commits are excluded exactly as later
 * items are. An `untilRef` that does not exist
 * yet is the pending release, whose commits end at `HEAD`. When the older tag
 * is missing or not an ancestor (a tag orphaned by a history rewrite), the
 * window's time bounds select commits within the newer ref's own history
 * instead of a range that would sweep in unrelated commits; without time
 * bounds there is then no safe window and nothing is read. A window with no
 * start at all (the oldest release, or a changelog with no since bound) reads
 * all history up to its end, as the item changelog does for items. Git
 * failures read as no commits, so generation never breaks on a missing window.
 *
 * Under a `dependencyDedupe` profile, the extra commits one squash-merged pull
 * request can leave on main (an empty merge commit alongside the commit that
 * carries the change) collapse into a single entry: the read also carries each
 * commit's tree and first-parent hashes, a commit is empty when its tree
 * matches its first parent's, and {@link dedupeDependencyRecords} keeps one
 * entry per PR number within this one section's read. The link repository is
 * fixed by `--item-url-base`, so the section-level key is the PR number.
 * Published preserved sections are never re-read this way, so their bytes stay
 * verbatim, duplicates included. */
function readDependencyCommits(gitCwd: string, range: DependencyRange, renderingVersion: RenderingVersion, receiptMode?: "required" | "optional"): DependencyCommit[] {
  const dedupe = RENDERING_PROFILES[renderingVersion].dependencyDedupe;
  const untilRef = range.untilRef !== undefined && gitSucceeds(gitCwd, ["rev-parse", "--verify", "--quiet", `${range.untilRef}^{commit}`])
    ? range.untilRef
    : "HEAD";
  const metadata = receiptMode ? `%H${DEPENDENCY_FIELD}%cI${DEPENDENCY_FIELD}` : "";
  const args = ["log", `--format=${metadata}${dedupe ? `%T${DEPENDENCY_FIELD}%P${DEPENDENCY_FIELD}%s` : "%s"}`, "--no-merges"];
  if (receiptMode) args.push("-z");
  const exactRange = range.sinceRef !== undefined && gitSucceeds(gitCwd, ["merge-base", "--is-ancestor", range.sinceRef, untilRef]);
  if (exactRange) {
    args.push(`${range.sinceRef}..${untilRef}`);
    if (range.cutoff !== undefined) args.push(`--until=${range.cutoff}`);
  } else if (range.sinceRef !== undefined && range.sinceTimestamp === undefined) {
    return [];
  } else {
    args.push(untilRef);
    if (range.sinceTimestamp !== undefined) args.push(`--since=${range.sinceTimestamp}`);
    // An explicit cutoff is the caller's bound; it wins over the window's own end.
    const upper = range.cutoff ?? range.untilTimestamp;
    if (upper !== undefined) args.push(`--until=${upper}`);
  }
  const result = spawnSync("git", args, { cwd: gitCwd, encoding: "utf-8", maxBuffer: DEFAULT_PM_JSON_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"] });
  if (result.status !== 0) {
    if (receiptMode === "required") throw new ChangeReceiptError("change_receipts_git", "Could not read dependency changes from Git.");
    return [];
  }
  const commits: DependencyCommit[] = [];
  const trees: string[] = [];
  const parents: string[] = [];
  for (const line of result.stdout.split(receiptMode ? "\0" : "\n")) {
    if (!line.trim()) continue;
    // The tree and parent fields precede the subject; joining back keeps a
    // separator inside a crafted subject from shifting any field.
    const fields = line.split(DEPENDENCY_FIELD);
    const source = receiptMode ? fields.splice(0, 2) : undefined;
    const subject = dedupe ? fields.slice(2).join(DEPENDENCY_FIELD) : fields.join(DEPENDENCY_FIELD).trim();
    const parsed = parseDependencyCommitForRendering(subject, renderingVersion);
    if (!parsed) continue;
    if (source) parsed.receiptSource = { commit: source[0]!, mergedAt: new Date(source[1]!).toISOString(), selection: exactRange ? "git-range" : undefined };
    commits.push(parsed);
    if (dedupe) {
      trees.push(fields[0]!);
      parents.push(fields[1]!);
    }
  }
  if (!dedupe) return commits;
  return dedupeDependencyRecords(commits, trees, parents, gitCwd);
}

/** Resolve one commit's tree hash. An unreadable repository resolves nothing
 * (or rev-parse echoes the unresolved spec instead of a tree hash), so the
 * caller compares against a real tree and keeps the commit as carrying the
 * change; the oldest duplicate then still wins deterministically. */
function resolveTree(gitCwd: string, revision: string): string {
  return spawnSync("git", ["rev-parse", `${revision}^{tree}`], {
    cwd: gitCwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"],
  }).stdout.trim();
}

/** Collapse dependency commits that reference the same pull request into one
 * entry, within the single generated section this read serves.
 *
 * One merged pull request renders exactly one entry, whatever extra commits
 * (empty or not) reference it. The winning entry is the unique commit that
 * carries the change; when several or none carry it, the oldest in
 * first-parent order wins — the last commit of this newest-first read. The
 * winner therefore never depends on how the history is read, and the output
 * is identical whether an empty duplicate precedes or follows the carrying
 * commit. Commits without a PR number never collapse, subjects under
 * different PR numbers never merge, and the same PR in two different sections
 * stays in both, because each section deduplicates its own read.
 *
 * @param commits - The parsed dependency commits of one section's window, newest first.
 * @param trees - Per commit: its own tree hash, as read by {@link readDependencyCommits}.
 * @param parents - Per commit: its first parent's hash (empty for a root commit).
 * @param gitCwd - Repository the commits were read from.
 * @returns The deduplicated commits, in the read's newest-first order. */
function dedupeDependencyRecords(commits: readonly DependencyCommit[], trees: readonly string[], parents: readonly string[], gitCwd: string): DependencyCommit[] {
  const groups = new Map<number, number[]>();
  for (const [index, commit] of commits.entries()) {
    const prNumber = commit.prNumber;
    if (prNumber === undefined) continue;
    const existing = groups.get(prNumber);
    if (existing) existing.push(index);
    else groups.set(prNumber, [index]);
  }
  const winners = new Set<number>();
  for (const indices of groups.values()) {
    // A pull request read once wins itself; only actual duplicates need the
    // carrying commit's emptiness, and only their own parents are resolved.
    winners.add(indices.length === 1 ? indices[0]! : dedupeWinner(gitCwd, indices, trees, parents));
  }
  return commits.flatMap((commit, index) => commit.prNumber === undefined || winners.has(index) ? [commit] : []);
}

/** Pick the one entry a duplicated pull request keeps: the unique commit that
 * carries the change (its tree differs from its first parent's), else the
 * oldest in first-parent order — the last index of this newest-first read.
 * Each duplicate's parent is resolved in its own bounded `git rev-parse` call,
 * so the lookup never reaches a command-line limit however many parents a
 * window reads; a root commit has no parent and always carries its change.
 *
 * @param gitCwd - Repository the commits were read from.
 * @param indices - Positions of the duplicates in the read, newest first.
 * @param trees - Per commit: its own tree hash.
 * @param parents - Per commit: its first parent's hash (empty for a root commit).
 * @returns The index of the one commit the merged pull request keeps. */
function dedupeWinner(gitCwd: string, indices: readonly number[], trees: readonly string[], parents: readonly string[]): number {
  const carrying = indices.filter((index) => parents[index] === "" || resolveTree(gitCwd, parents[index]!) !== trees[index]);
  return carrying.length === 1 ? carrying[0]! : indices[indices.length - 1]!;
}

/** Format dependency commits as markdown bullets for the `### Dependencies`
 * section. Descriptions are escaped like item titles, so link or emphasis
 * syntax in a commit subject renders as text. PR links are derived from
 * `itemUrlBase` only when it is a GitHub URL; otherwise the PR number is
 * printed as an unlinked `(#NNN)` suffix. */
function formatDependencyBullets(
  commits: DependencyCommit[],
  itemUrlBase?: string,
): string[] {
  const github = itemUrlBase ? resolveGithubOwnerRepo(itemUrlBase) : undefined;
  return commits.map((commit) => {
    const description = escapeItemTitleMarkdown(commit.description);
    if (commit.prNumber !== undefined) {
      const url = commit.prUrl === undefined ? githubDependencyUrl(github, commit.prNumber) : commit.prUrl;
      const reference = url ? `[#${commit.prNumber}](${commit.prUrl ? escapeLinkDestination(url) : url})` : `#${commit.prNumber}`;
      return `- ${description} (${reference})`;
    }
    return `- ${description}`;
  });
}

/** Use the same GitHub PR URL for Git bullets and exported identities. */
function githubDependencyUrl(github: ReturnType<typeof resolveGithubOwnerRepo>, prNumber: number): string | undefined {
  return github ? `https://github.com/${github.owner}/${github.repo}/pull/${prNumber}` : undefined;
}

/** Resolve an existing directory's symlinks and Windows short names. */
function physicalChangelogDirectory(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : resolve(path);
}

/** Preserve the Git filename while normalizing aliases in its parent directory. */
function physicalChangelogPath(path: string): string {
  return resolve(physicalChangelogDirectory(dirname(path)), basename(path));
}

/** Read a committed changelog, not the working-tree output under verification. */
function readCommittedChangelog(gitCwd: string, revision: string, changelogPath?: string): string | undefined {
  const directory = physicalChangelogDirectory(gitCwd);
  const path = changelogPath === undefined ? "CHANGELOG.md" : "./" + relative(
    directory, physicalChangelogPath(resolve(directory, changelogPath)),
  ).split(sep).join("/");
  const result = spawnSync("git", ["show", `${revision}:${path}`], {
    cwd: gitCwd, encoding: "utf8", maxBuffer: DEFAULT_PM_JSON_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout : undefined;
}

/** Compare a topic branch to the base it inherited, so committing a local
 * edit does not certify it. Local-only repositories can still use HEAD. */
function committedChangelogBase(gitCwd: string): string {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]) {
    const result = spawnSync("git", ["merge-base", "HEAD", ref], {
      cwd: gitCwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status === 0) return result.stdout.trim();
  }
  return "HEAD";
}

/** Tagged regeneration could not establish a committed changelog source. */
export class MissingChangelogHistoryError extends Error {
  /** Keep the existing failure status when reported by a host command. */
  readonly exitCode = 1;
  /** Stable diagnostic shared by the standalone CLI and the pm host. */
  readonly code = "MISSING_CHANGELOG_HISTORY";
  /** Tell the caller how to select a committed custom changelog. */
  readonly remedy = "Pass --history-path with the repository-relative path of the committed changelog.";

  constructor(path: string) {
    super(`Cannot read changelog history for --history-path ${JSON.stringify(path)} at the base commit or selected release tags. Pass --history-path to select the committed changelog.`);
    this.name = "MissingChangelogHistoryError";
  }
}

/** Resolve history independently of the destination, allowing legacy in-place custom changelogs. */
export function resolveChangelogHistory(options: GenerateChangelogOptions, requested: string | undefined, output: string | undefined): string {
  const cwd = options.gitCwd!;
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  const repository = root.status === 0 ? physicalChangelogDirectory(root.stdout.trimEnd()) : cwd;
  const canonical = resolve(repository, "CHANGELOG.md");
  const source = resolve(repository, requested ?? "CHANGELOG.md");
  const tags = new Set(options.releaseWindows?.filter(window => !window.pending && !window.trackerMilestone)
    .map(window => window.releaseTag));
  tags.add(options.dependencyUntilRef);
  tags.add(options.dependencySinceRef);
  tags.delete(undefined);
  if (root.status !== 0 || !tags.size) {
    if (requested !== undefined) readChangelogFile(source, requested, true, false);
    return source;
  }

  const base = committedChangelogBase(repository);
  /** A source may first appear after the inherited base, at a selected tag. */
  const isCommitted = (filename: string): boolean => {
    const path = relative(repository, physicalChangelogPath(filename));
    if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
    const gitPath = path.split(sep).join("/");
    return [base, ...tags].some(ref => {
      const result = spawnSync("git", ["cat-file", "-t", `${ref}:${gitPath}`], {
        cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      });
      return result.status === 0 && result.stdout.trim() === "blob";
    });
  };

  if (isCommitted(source)) return source;
  if (requested === undefined) {
    // Bootstrap a canonical changelog even when the repository already has tags.
    if (output === undefined || relative(canonical, physicalChangelogPath(output)) === "") return source;
    if (isCommitted(output)) return output;
  }
  throw new MissingChangelogHistoryError(requested ?? "CHANGELOG.md");
}

/** Whether the changelog in the tag already contains this version's heading. */
function hasCommittedReleaseSection(gitCwd: string, tag: string | undefined, heading: string, changelogPath: string | undefined, renderingVersion: RenderingVersion = RENDERING_VERSION): boolean {
  if (!tag) return false;
  const markdown = readCommittedChangelog(gitCwd, tag, changelogPath);
  if (markdown === undefined) return false;
  const version = heading.split(" - ", 1)[0]!.trim();
  return findMarkdownHeadings(markdown, "##", renderingVersion).some((match) => {
    if (!RENDERING_PROFILES[renderingVersion].modernMarkdown) {
      // Historical tag lookup required the exact spelling and spacing.
      const line = markdown.slice(match.index, match.end);
      const prefix = `## ${version}`;
      return line === prefix || line.startsWith(`${prefix} - `);
    }
    return match.heading === version || match.heading.startsWith(`${version} - `);
  });
}

/** Items whose recorded closure falls at or before a tagged window's tag
 * (issue #349).
 *
 * The deciding timestamp is the tracker's `closed_at` — the moment the item
 * was actually closed — falling back to the completion timestamp the generator
 * already uses for windowing when no closure was recorded. Only the window's
 * upper bound decides: an item closed after the tag but rendered in the
 * section through its `release` assignment (or verified release membership) is
 * deliberately absent, because it must add its own bullet without ever
 * dropping the published `Dependencies` list, while items closed before or
 * during the window keep today's every-item-counts behaviour. Untagged and
 * pending windows keep today's treatment entirely, and an item with no
 * timestamp of any kind cannot prove it was closed at or before the tag, so
 * it stays protected rather than silently stripping a published section. */
function itemsClosedAtOrBeforeTag(items: PmItem[], window: ChangelogReleaseWindow): PmItem[] {
  if (window.until === undefined) return items;
  const until = Date.parse(window.until);
  return items.filter((item) => {
    const closure = item.closed_at ?? itemTimestamp(item);
    return closure !== undefined && timestampAtOrBeforeTag(Date.parse(closure), until);
  });
}

/** Attach Dependabot commits on opt-in, or to pending releases and tagged
 * releases without in-window closures whose committed changelog already
 * contains their heading.
 *
 * With release windows (`--all-release-tags`, newest first, one section per
 * window), section `i` reads the commits between window `i + 1`'s tag and
 * window `i`'s tag (`HEAD` for the untagged Unreleased window, all history for
 * the oldest). Without windows, the single section reads the range between the
 * previous and current release tags, or its since/until timestamps. Release or
 * milestone grouping has no git window and is returned unchanged, as is a
 * section with no dependency commits.
 *
 * @param sections - Sections from {@link buildSections}, before filtering.
 * @param options - The generation options that shaped those sections.
 * @param gitCwd - Repository to read commits from (the caller checked it is set).
 * @returns The sections, each carrying `dependencyCommits` when it has any. */
function enrichSectionsWithDependencyCommits(
  sections: ChangelogSection[],
  options: GenerateChangelogOptions,
  gitCwd: string,
  renderingVersion: RenderingVersion = RENDERING_VERSION,
  receiptMode?: "required" | "optional",
): ChangelogSection[] {
  const windows = options.releaseWindows;
  if (windows && windows.length > 0) {
    return sections.map((section, index) => {
      const window = windows[index]!;
      // A tagged release keeps its dependency notes unless an item was closed
      // at or before its tag. A late closure placed only through its `release`
      // assignment must not retroactively strip the published `Dependencies`
      // list (issue #349); pending windows (a release being cut, no tag
      // timestamp yet) and the untagged `Unreleased` window keep today's
      // every-item-counts behaviour.
      const sectionItems = window.releaseTag ? itemsClosedAtOrBeforeTag(section.items, window) : section.items;
      const itemlessDefault = sectionItems.length === 0 && Boolean(window.releaseTag) &&
        (window.until === undefined || hasCommittedReleaseSection(gitCwd, window.releaseTag, section.heading, options.changelogPath, renderingVersion));
      if (!options.dependencyUpdates && !itemlessDefault) return section;
      const commits = readDependencyCommits(gitCwd, {
        sinceRef: windows[index + 1]?.releaseTag,
        untilRef: window.releaseTag,
        sinceTimestamp: window.since,
        untilTimestamp: window.until,
      }, renderingVersion, receiptMode);
      return commits.length > 0 ? { ...section, dependencyCommits: commits } : section;
    });
  }
  // Release or milestone grouping builds sections from item metadata, not from
  // a git window, so no range belongs to any of them (the CLI refuses the pair).
  if ((options.groupBy === "release" || options.groupBy === "milestone") && !options.version) return sections;

  const itemlessDefault = sections[0]?.items.length === 0 &&
    (options.pendingRelease || hasCommittedReleaseSection(gitCwd, options.dependencyUntilRef, sections[0].heading, options.changelogPath, renderingVersion));
  if (!options.dependencyUpdates && !itemlessDefault) return sections;

  // Single window: the previous and current release tags when the release
  // context found them, the since/until timestamps otherwise.
  const commits = readDependencyCommits(gitCwd, {
    sinceRef: options.dependencySinceRef,
    untilRef: options.dependencyUntilRef,
    sinceTimestamp: options.since,
    untilTimestamp: options.until,
    cutoff: options.dependencyCutoff,
  }, renderingVersion, receiptMode);
  return commits.length > 0 ? sections.map((section) => ({ ...section, dependencyCommits: commits })) : sections;
}

/** Render a changelog and return only its markdown. Convenience wrapper over
 * {@link createChangelog} for callers that do not need the selected sections. */
export function generateChangelog(options: CreateChangelogOptions): string {
  return createChangelog(options).markdown;
}

/** Render a changelog, returning the markdown alongside the sections and item
 * count it was built from so a caller can report on the selection without
 * re-parsing its own output. */
export function createChangelog(
  options: CreateChangelogOptions,
  onClaim?: (source: ChangelogClaimSource) => void,
  renderingVersion: RenderingVersion = RENDERING_VERSION,
): GeneratedChangelog {
  assertOmissionCheckApplicable(options, !onClaim && renderingVersion === RENDERING_VERSION);
  const selection = selectChangelogSections(options, renderingVersion);
  const copies = renderingVersion === RENDERING_VERSION ? publishedCategoryCopies(selection.sections, options) : undefined;
  const generated = renderTrackerChangelog(options, onClaim, renderingVersion, selection, copies ?? null);
  // Audited claims describe tracker lines. Opaque tag prose has no such provenance.
  if (onClaim) return generated;
  const overrides = sectionOverrides(options, renderingVersion);
  if (!options.failOnOmitted && !overrides.size) return generated;
  const published = exportPublishedSections(options, generated, overrides, options.failOnOmitted);
  assertNoChangelogOmissions(options, published.warnings, published.publishedSectionOmittedItems);
  return options.failOnOmitted || options.releaseWindows || published.publishedSectionOverrides ? published : generated;
}

/** Render fresh entries before the publication planner substitutes released blocks.
 * A caller rendering without a plan may request direct tag evidence. */
function renderTrackerChangelog(
  options: GenerateChangelogOptions, onClaim?: (source: ChangelogClaimSource) => void,
  renderingVersion: RenderingVersion = RENDERING_VERSION,
  selection = selectChangelogSections(options, renderingVersion),
  published: ReadonlyMap<string, PublishedChangelogBlock> | null = new Map(),
): GeneratedChangelog {
  const title = options.title ?? DEFAULT_TITLE;
  const { items, sections, visibleSections, sectionBy } = selection;
  const lines: string[] = [`# ${title}`, ""];
  let scannedLines = 0;
  let physicalLines = 0;
  /** Convert logical render slots to physical lines once, including multiline headings. */
  const emitClaim = (source: ChangelogClaimSource): void => {
    if (!onClaim) return;
    while (scannedLines < source.line) {
      physicalLines += lines[scannedLines++]!.split("\n").length;
    }
    const claimItems = source.items.flatMap((item: DeliveryEntry) => {
      const mirror = item[linkedMirror];
      if (!mirror) return [item];
      // The entry carries the only published declaration. The mirror still supplies ordinary evidence.
      return [item, { ...mirror, contract_change: undefined, metadata: { ...mirror.metadata, contract_change: undefined } }];
    });
    onClaim({ ...source, items: claimItems, line: physicalLines - source.claim.split("\n").length + 1 });
  };

  if (sections.length === 0) {
    if (options.includeEmpty && RENDERING_PROFILES[renderingVersion].emptyUnreleased && !isDeliberateEmptySuppression(options)) {
      const heading = buildVersionHeading(options.version, options.date);
      lines.push(`## ${heading}`, "", "No changes.", "");
      emitClaim({ line: lines.length - 1, release: heading, section: "", claim: "No changes.", kind: "empty", items: [] });
    }
    // Current profiles suppress the placeholder; historical profiles retain
    // their published empty-group fallback, including its suppression guard.
    return {
      markdown: lines.join("\n").trimEnd() + "\n",
      sections,
      itemCount: items.length,
      excludedNonChangeCount: countNonChangeClosures(options.items, options),
    };
  }

  if (visibleSections.length === 0) {
    return {
      markdown: lines.join("\n").trimEnd() + "\n",
      sections,
      itemCount: 0,
      excludedNonChangeCount: countNonChangeClosures(options.items, options),
    };
  }

  for (const section of visibleSections) {
    lines.push(`## ${section.heading}`, "");
    const hasItems = section.items.length > 0;
    const depCommits = section.dependencyCommits;
    const hasDeps = Boolean(depCommits && depCommits.length > 0);

    if (hasItems) {
      // OPT-IN (`--breaking-changes`): a dedicated heading listing breaking items
      // up front. Undeclared items also appear in their ordinary group below;
      // contract declarations retain a single migration-bearing entry.
      const presentation = sectionPresentation(section, sectionBy, options, renderingVersion, published ?? undefined);
      if (presentation.breaking?.length) {
        lines.push(`### ${maybeEmoji("Breaking Changes", options)}`, "");
        for (const item of presentation.breaking) {
          lines.push(`- ${formatItem(item, options, renderingVersion)}`);
          emitClaim({ line: lines.length, release: section.heading, section: "Breaking Changes", claim: lines[lines.length - 1]!, kind: "item", items: [item], category: onClaim ? presentation.classify(item) : undefined });
        }
        lines.push("");
      }

      for (const group of presentation.groups) {
        lines.push(`### ${maybeEmoji(group.heading, options)}`, "");
        for (const [item, ...others] of groupClosedIssues(group.items, options, renderingVersion, presentation.entries) as [PmItem, ...PmItem[]][]) {
          lines.push(`- ${formatItem(item, options, renderingVersion, others)}`);
          emitClaim({ line: lines.length, release: section.heading, section: group.heading, claim: lines[lines.length - 1]!, kind: "item", items: [item, ...others], category: onClaim ? presentation.classify(item) : undefined });
        }
        lines.push("");
      }

      if (options.contributors) {
        const names = collectContributors(section.items);
        if (names.length > 0) {
          lines.push("### Contributors", "");
          lines.push(names.map((name) => `@${name}`).join(", "));
          emitClaim({ line: lines.length, release: section.heading, section: "Contributors", claim: lines[lines.length - 1]!, kind: "contributors", items: section.items });
          lines.push("");
        }
      }
    }

    // Git-derived ### Dependencies section, rendered last
    // after every item-based section. A window with no closed items but ≥1
    // dependency commit still produces its heading and this section.
    if (hasDeps) {
      lines.push(`### ${maybeEmoji("Dependencies", options)}`, "");
      for (const bullet of formatDependencyBullets(depCommits!, options.itemUrlBase)) {
        lines.push(bullet);
        emitClaim({ line: lines.length, release: section.heading, section: "Dependencies", claim: bullet, kind: "dependency", items: [] });
      }
      lines.push("");
    }

    if (!hasItems && !hasDeps) {
      lines.push("No changes.", "");
      emitClaim({ line: lines.length - 1, release: section.heading, section: "", claim: "No changes.", kind: "empty", items: [] });
    }
  }

  return {
    markdown: lines.join("\n").trimEnd() + "\n",
    sections,
    itemCount: visibleSections.reduce((sum, section) => sum + section.items.length, 0),
    excludedNonChangeCount: countNonChangeClosures(options.items, options),
  };
}

/**
 * OPT-IN (`--limit` / `--since-version`): restrict release sections to the
 * most recent N or to those at or newer than a version. Only release-window
 * sections (the `## version - date` history rebuilt by `--all-release-tags`)
 * are eligible; the leading `Unreleased` section is always kept. When neither
 * option is set this is an identity pass, preserving default output exactly.
 */
function limitSections(
  sections: ChangelogSection[],
  options: GenerateChangelogOptions
): ChangelogSection[] {
  const limit = options.limit && options.limit > 0 ? options.limit : undefined;
  const sinceVersion = options.sinceVersion?.trim()
    ? normalizeReleaseKey(options.sinceVersion)
    : undefined;
  if (limit === undefined && sinceVersion === undefined) return sections;
  if (!options.releaseWindows || options.releaseWindows.length === 0) return sections;

  let result = sections;
  if (sinceVersion !== undefined) {
    result = result.filter((section) => {
      const key = sectionVersionKey(section.heading);
      if (key === undefined) return true; // keep Unreleased and unparsable headings
      return compareVersionStrings(key, sinceVersion) >= 0;
    });
  }
  if (limit !== undefined && result.length > limit) {
    result = result.slice(0, limit);
  }
  return result;
}

/** Return the normalized version portion of a release heading, or undefined
 * for the special `Unreleased` heading. */
function sectionVersionKey(heading: string): string | undefined {
  const version = normalizeReleaseHeadingKey(heading);
  if (!version || version.toLowerCase() === "unreleased") return undefined;
  return normalizeReleaseKey(version);
}

interface SelectedChangelogSections {
  items: PmItem[];
  sections: ChangelogSection[];
  visibleSections: ChangelogSection[];
  sectionBy: ChangelogSectionBy;
}

/** A requested release must survive the same selection used by every renderer. */
export class MissingRequestedReleaseError extends Error {
  /** Keep the existing failure status when reported by a host command. */
  readonly exitCode = 1;
  /** Stable discriminator for release automation. */
  readonly code = "MISSING_REQUESTED_RELEASE";
  /** Operator actions that preserve release attribution rather than reuse older notes. */
  readonly remedy = "Close delivered items and set their release with pm update; inspect --explain filters. Use --include-empty only for an intentionally empty release, or --no-pending-release for historical-only generation.";
  /** The requested CLI version before normalized comparison. */
  readonly version: string;
  /** Canonical selection exclusions and hints for the refused generation. */
  readonly report: ChangelogSelectionReport;

  /** Retain selection diagnostics without guessing why unassigned work was omitted. */
  constructor(version: string, report: ChangelogSelectionReport, missingRelease: number) {
    super(`No visible changelog section for requested version ${version}; ${missingRelease} status-selected items have no release field; ${report.excluded_counts.status} items excluded by status (still open or outside selected statuses). Exclusions: ${JSON.stringify(report.excluded_counts)}. ${report.hints.join(" ")}`);
    this.name = "MissingRequestedReleaseError";
    this.version = version;
    this.report = report;
  }
}

/**
 * True only when `--no-pending-release` removed the requested version's own pending window. A requested version that
 * already has a release tag has no pending window to suppress, so its section stays required even in historical mode;
 * otherwise `--limit 1` could print an older section as the requested one.
 */
export function requestedReleaseSuppressed(options: GenerateChangelogOptions): boolean {
  const suppressed = getSuppressedPendingRelease(options);
  return Boolean(options.version && suppressed && normalizeReleaseKey(suppressed) === normalizeReleaseKey(options.version));
}

/** Validate before output or side effects, using the renderers' canonical selector. */
export function assertRequestedRelease(options: GenerateChangelogOptions, allowPublished = false): void {
  if (!options.version) return;
  const version = normalizeReleaseKey(options.version);
  const { sections, visibleSections } = selectChangelogSections(options);
  if (visibleSections.some((section) => normalizeReleaseHeadingKey(section.heading) === version)) return;
  if (allowPublished && planTaggedReleases(sections, options, RENDERING_VERSION, false).published.has(version)) return;
  const report = explainChangelogSelection(options);
  const missingRelease = filterItemsByStatus(options).filter((item) => !getStringField(item, "release")).length;
  throw new MissingRequestedReleaseError(options.version, report, missingRelease);
}

interface ChangelogItemGroup {
  heading: string;
  category?: Category;
  items: PmItem[];
}

/**
 * Resolve the one canonical filtered/visible section set used by markdown,
 * structured JSON, summary output, and semver analysis. Keeping this pipeline
 * shared prevents agent-facing formats from drifting when visibility rules
 * evolve.
 */
function selectChangelogSections(options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION, projection: "entries" | "source-items" = "entries"): SelectedChangelogSections {
  const items = filterItems(options, renderingVersion);
  const sourceSections = buildEnrichedSections(items, options, renderingVersion);
  const projected = projection === "entries" && RENDERING_PROFILES[renderingVersion].linkedDeliveries ? projectLinkedDeliveries(sourceSections, options.items, options) : sourceSections;
  const sections = annotateLateReleaseDeclarations(sourceSections, projected, options, renderingVersion);
  const candidateSections = selectCandidateSections(sections, options, renderingVersion);
  return {
    items,
    sections,
    visibleSections: limitSections(candidateSections, options),
    sectionBy: options.sectionBy ?? "category",
  };
}

/** Find published release keys only when the current render has late closures to annotate. */
function lateReleaseKeys(options: GenerateChangelogOptions, renderingVersion: RenderingVersion): ReadonlySet<string> {
  if (!options.lateRecordedClosures?.size || compareVersionStrings(renderingVersion, "2026.12.22") < 0) return new Set();
  if (!isInReleaseWindowMode(options)) return new Set(options.gitCwd ? listReleaseTags(options.gitCwd).map(tag => normalizeReleaseKey(tag.name)) : []);
  return new Set(options.releaseWindows!.flatMap(({ releaseTag, pending, trackerMilestone, until }) =>
    releaseTag && !pending && !trackerMilestone && until !== undefined ? [normalizeReleaseKey(shortTag(releaseTag))] : []));
}

/** Project the declaration after placement and pairing. A native delivery keeps its own declaration. */
function annotateLateReleaseDeclarations(source: ChangelogSection[], projected: ChangelogSection[],
  options: GenerateChangelogOptions, renderingVersion: RenderingVersion): ChangelogSection[] {
  const published = lateReleaseKeys(options, renderingVersion);
  return projected.map((section, index) => {
    const annotate = published.size > 0 && publishedEntryTag(section.heading, options) === undefined;
    if (!annotate && !section.items.some(item => Object.hasOwn(item, "late_declared_release"))) return section;

    const tag = options.releaseWindows?.find(candidate => candidate.heading === section.heading)?.releaseTag;
    const ownRelease = tag ? normalizeReleaseKey(shortTag(tag)) : normalizeReleaseHeadingKey(section.heading);
    const originalSection = source[index]!;
    const originals = projected[index] === originalSection ? undefined : new Map(originalSection.items.map(item => [item.id, item]));
    return { ...section, items: section.items.map((item: DeliveryEntry & ChangelogEntryReferences) => {
      const original = originals && item[linkedMirror] ? originals.get(item.id)! : item;
      if (annotate && options.lateRecordedClosures!.has(original)) {
        const release = getStringField(original, "release");
        if (release !== undefined) {
          const key = normalizeReleaseKey(shortTag(release));
          if (published.has(key) && key !== ownRelease) return { ...item, late_declared_release: release };
        }
      }
      // A caller-supplied row may contain arbitrary fields. Only generation supplies this fact.
      if (!Object.hasOwn(item, "late_declared_release")) return item;
      const { late_declared_release: _declaration, ...trackerItem } = item;
      return trackerItem;
    }) };
  });
}

/** Expose the declaration only when a fresh changelog entry carries it. */
function lateReleaseFields(item: ChangelogEntryReferences): Pick<ChangelogEntryReferences, "late_declared_release"> {
  return item.late_declared_release === undefined ? {} : { late_declared_release: item.late_declared_release };
}

/** Build the same dependency-aware windows for rendering, item lists and diagnostics. */
function buildEnrichedSections(items: PmItem[], options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): ChangelogSection[] {
  const sections = buildSections(items, options, renderingVersion);
  assertReceiptOptions(options.changeReceipts, undefined, options);
  const changes = options.changeReceipts === undefined ? undefined : validateChangeReceipts(options.changeReceipts).changes;
  if (changes?.length) {
    const explicit = options.dependencyUpdates === true;
    const gitCwd = explicit ? requireReceiptGit(options) : options.gitCwd;
    const gitSections = gitCwd
      ? enrichSectionsWithDependencyCommits(sections, options, gitCwd, renderingVersion, explicit ? "required" : "optional")
      : sections;
    return applyChangeReceipts(gitSections, options, changes);
  }
  // The itemless default preserves sections already committed at release tags.
  if (options.dependencyUpdates !== false && options.gitCwd) {
    return enrichSectionsWithDependencyCommits(sections, options, options.gitCwd, renderingVersion);
  }
  return sections;
}

/** Refuse an explicit Git receipt operation without a repository. */
function requireReceiptGit(options: GenerateChangelogOptions): string {
  if (!options.gitCwd || !gitSucceeds(options.gitCwd, ["rev-parse", "--verify", "HEAD^{commit}"])) {
    throw new ChangeReceiptError("change_receipts_git", "A Git checkout with commits is required.");
  }
  return options.gitCwd;
}

/** Describe the canonical Git note in the receipt vocabulary. */
function gitChangeReceipt(change: DependencyCommit, release: string, github: ReturnType<typeof resolveGithubOwnerRepo>): ChangeReceipt {
  const { commit, mergedAt, selection } = change.receiptSource!;
  const prNumber = change.prNumber;
  return {
    title: change.description, release, mergedAt, commit, selection, prNumber,
    id: prNumber === undefined ? `git:${commit}` : undefined,
    url: prNumber === undefined ? undefined : githubDependencyUrl(github, prNumber),
  };
}

/** Export the existing Git selection as an atomic, reviewable input file. */
export function exportChangeReceipts(path: string, options: GenerateChangelogOptions & Pick<WriteChangelogOptions, "check" | "checkPending" | "checkPreview">): { changes: number } {
  assertReceiptOptions(options.changeReceipts, path, { ...options, check: options.check || options.checkPending || options.checkPreview });
  const candidate = { heading: options.releaseWindows?.[0]?.heading ?? buildVersionHeading(options.version, options.date), items: [] };
  const [section] = enrichSectionsWithDependencyCommits([candidate], { ...options, dependencyUpdates: true }, requireReceiptGit(options), RENDERING_VERSION, "required");
  const release = sectionVersionKey(section!.heading) ?? "Unreleased";
  const github = resolveGithubOwnerRepo(options.itemUrlBase ?? "");
  const changes = (section!.dependencyCommits ?? []).map(change => gitChangeReceipt(change, release, github))
    .filter(change => receiptFitsWindow(change, options, 0));
  writeChangeReceipts(path, { schemaVersion: 1, changes });
  return { changes: changes.length };
}

/** Join sources before rendering, keeping Git order followed by receipt-only rows. */
function applyChangeReceipts(sections: ChangelogSection[], options: GenerateChangelogOptions, changes: readonly ChangeReceipt[]): ChangelogSection[] {
  const byRelease = new Map(sections.map(({ heading }, index) => [normalizeReleaseHeadingKey(heading), index]));
  const github = resolveGithubOwnerRepo(options.itemUrlBase ?? "");
  const gitChanges = new Map<string, DependencyCommit[]>();
  for (const section of sections) {
    const release = sectionVersionKey(section.heading) ?? "Unreleased";
    for (const commit of section.dependencyCommits ?? []) {
      const identity = changeIdentity(gitChangeReceipt(commit, release, github));
      const matches = gitChanges.get(identity) ?? [];
      matches.push(commit);
      gitChanges.set(identity, matches);
    }
  }
  for (const change of changes) {
    const index = byRelease.get(normalizeReleaseKey(change.release));
    if (index === undefined || !receiptFitsWindow(change, options, index)) {
      throw new ChangeReceiptError("change_receipts_window", "A change is outside its named release window.");
    }
    const git = gitChanges.get(changeIdentity(change));
    if (git) {
      const match = git.find(commit => commit.description === change.title);
      if (!match) throw new ChangeReceiptError("change_receipts_conflict", "Git and a receipt give different titles for the same change.");
      match.prUrl = change.url;
      continue;
    }
    const window = options.releaseWindows?.[index];
    const published = window ? window.releaseTag && !window.pending : options.dependencyUntilRef;
    if (published && (options.receiptVersionExplicit === false || normalizeReleaseKey(options.version ?? "") !== normalizeReleaseKey(change.release))) continue;
    (sections[index]!.dependencyCommits ??= []).push({
      subject: change.title, description: change.title, prNumber: change.prNumber, prUrl: change.url ?? null,
    });
  }
  return sections;
}

/** Every row obeys the caller's explicit dates. A `git-range` row, which Git selected by tag, may cross
 * a window edge that a tag defines, because committer dates inside a range can be skewed. */
function receiptFitsWindow(change: ChangeReceipt, options: GenerateChangelogOptions, index: number): boolean {
  const windows = options.releaseWindows?.length ? options.releaseWindows : undefined;
  const window = windows?.[index];
  const previous = windows?.[index + 1];
  const { since, until } = window ?? options;
  const byTag = change.selection === "git-range";
  const startTag = window ? isGitTagged(previous) && Date.parse(since ?? "") === Date.parse(previous?.until ?? "") : options.dependencySinceRef;
  const endTag = window ? isGitTagged(window) : options.dependencyUntilRef;
  const time = Date.parse(change.mergedAt);
  return timestampFallsInWindow(time, { since: options.receiptSince, until: options.dependencyCutoff })
    && timestampFallsInWindow(time, { since: byTag && startTag ? undefined : since, until: byTag && endTag ? undefined : until });
}

/** Whether an existing Git tag, not a pending release or a tracker milestone, ends the window. */
function isGitTagged(window: ChangelogReleaseWindow | undefined): boolean {
  return Boolean(window?.releaseTag && !window.pending && !window.trackerMilestone);
}

/** Filter empty sections before applying the release range. A writer can
 * reserve an empty prepared heading's slot to decide whether it owns that block. */
function selectCandidateSections(
  sections: ChangelogSection[], options: GenerateChangelogOptions,
  renderingVersion: RenderingVersion = RENDERING_VERSION, keepEmptyHeading?: string,
): ChangelogSection[] {
  return sections.filter((section) => section.heading === keepEmptyHeading || section.items.length > 0
    || (section.dependencyCommits?.length ?? 0) > 0
    || (options.includeEmpty && (RENDERING_PROFILES[renderingVersion].emptyUnreleased || sectionVersionKey(section.heading) !== undefined)));
}

/** Select the classifier for a fresh section or a historical reconstruction. Since 2026.12.22 an
 * untagged section follows the rules of its own contract, also after a later contract replaced it. */
function categoryVersionForSection(heading: string, version: RenderingVersion, tag: string | undefined): RenderingVersion {
  return RENDERING_PROFILES[version].metadataFirst && sectionVersionKey(heading) !== undefined
    && (compareVersionStrings(version, "2026.12.22") < 0 || tag !== undefined) ? "2026.11.29" : version;
}

/** Profiles that render imported Fixed entries from the closing change's PR
 * title: every contract at or after 2026.12.18, the release that introduced
 * the replay. Retained older profiles keep the issue-title rendering their
 * published sections carry, so a committed changelog still matches exactly
 * the contract that wrote it. */
function usesClosingChangeEntryTitles(version: RenderingVersion): boolean {
  return compareVersionStrings(version, "2026.12.18") >= 0;
}

/** A paired breaking delivery owns its requested Breaking Changes slot. All formats
 * use this partition so the same delivery cannot also produce a regular entry.
 * Structured output passes the publication plan whose published copies the
 * Markdown renders, so replay compares the same section. */
function sectionPresentation(section: ChangelogSection, sectionBy: ChangelogSectionBy, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION,
  published?: ReadonlyMap<string, PublishedChangelogBlock>) {
  const breaking = options.breakingChanges ? collectBreakingItems(section.items, options, renderingVersion) : undefined;
  const pairedBreaking = new Set(breaking?.filter((item: DeliveryEntry) => item[linkedMirror]));
  const regular = pairedBreaking.size ? section.items.filter(item => !pairedBreaking.has(item)) : section.items;
  const tag = publishedEntryTag(section.heading, options);
  const titleReplay = usesClosingChangeEntryTitles(renderingVersion) && options.entryFrom === undefined;
  const entries = renderingVersion === RENDERING_VERSION || titleReplay
    ? publishedSectionEntries(section.heading, tag, options, published) : undefined;
  const classify = releaseClassifier(section.heading, options, renderingVersion, tag, entries);
  const groups = groupSectionItems(regular, sectionBy, options, renderingVersion, classify);
  const fixed = titleReplay && groups.find(group => group.category === "Fixed");
  if (fixed) {
    const current = fixed.items.map(item => projectFixedEntryTitle(item, options));
    fixed.items = tag === undefined && !entries ? current
      : current.map((item, index) => {
        const proof = publishedEntryForItem(fixed.items[index]!, options, renderingVersion, entries);
        return proof?.category === "Fixed" && proof.titles.includes(toSingleLine(formatItemTitle(item, options, renderingVersion)))
          ? item : fixed.items[index]!;
      });
  }
  return { breaking, pairedBreaking, groups, classify, entries };
}

/** Build the canonical ordered groups for one visible release section. */
function groupSectionItems(
  items: PmItem[],
  sectionBy: ChangelogSectionBy,
  options: GenerateChangelogOptions,
  renderingVersion: RenderingVersion,
  classify: (item: PmItem) => Category,
): ChangelogItemGroup[] {
  if (sectionBy !== "category") return groupByField(items, sectionBy, options, renderingVersion);

  const grouped = groupByCategory(items, renderingVersion, classify);
  const result: ChangelogItemGroup[] = [];
  for (const category of CATEGORY_ORDER) {
    const categoryItems = grouped.get(category);
    if (!categoryItems || categoryItems.length === 0) continue;
    result.push({
      category,
      heading: options.conventional ? CONVENTIONAL_HEADINGS[category] : category,
      items: categoryItems,
    });
  }
  return result;
}

/** Ordinary tag preservation can drop items even when no override rows are configured. */
function structuredTagPreservation(options: GenerateChangelogOptions): boolean {
  return preservesPublishedBlocks(options) && Boolean(options.gitCwd)
    && Boolean(options.releaseWindows?.some(window => window.releaseTag) || (options.dependencyUntilRef && options.version));
}

/** Plan the publication once for its override plan and its preserved-section omissions. */
function planPublication(options: GenerateChangelogOptions, overrides: ReadonlyMap<string, PublishedSectionSource>)
  : { plan: TaggedReleasePlan; omitted?: readonly PublishedSectionOmittedItems[] } {
  const generated = renderTrackerChangelog(options);
  const plan = planTaggedReleases(generated.sections, options, RENDERING_VERSION, false, overrides, generated.markdown);
  const merged = planChangelogMerge(undefined, generated, options, RENDERING_VERSION, false, overrides, plan);
  return { plan, omitted: merged.publishedSectionOmittedItems };
}

/** Resolve overrides with the same publication plan used for Markdown.
 * Without override rows, headings stay on the tracker path. Only a caller that
 * reports the omission advisory plans ordinary tag preservation, and that
 * advisory never changes the structured output's status: a merge refusal that
 * only a Markdown write would raise leaves it absent. The advisory plan still
 * names the published copies a Fixed replay compares against. */
function planStructuredPublication(options: GenerateChangelogOptions, advisory = false)
  : { plan?: TaggedReleasePlan; omitted?: readonly PublishedSectionOmittedItems[] } | undefined {
  const overrides = sectionOverrides(options, RENDERING_VERSION);
  if (overrides.size) return planPublication(options, overrides);
  if (!advisory || !structuredTagPreservation(options)) return undefined;
  try {
    const { plan, omitted } = planPublication(options, overrides);
    return { plan, ...(omitted?.length && { omitted }) };
  } catch {
    return undefined;
  }
}

/** Read the copies selected for release categories without merging a document
 * or producing omission advisories. A refused plan leaves the direct tag lookup. */
function publishedCategoryCopies(sections: ChangelogSection[], options: GenerateChangelogOptions) {
  if (!structuredTagPreservation(options)) return undefined;
  try {
    return planTaggedReleases(sections, options, RENDERING_VERSION, false).published;
  } catch {
    return undefined;
  }
}

/** Project the selected override heading while retaining the tracker heading for other releases. */
function structuredReleaseHeading(section: ChangelogSection, published: TaggedReleasePlan | undefined): string {
  const key = normalizeReleaseHeadingKey(section.heading);
  const selected = published?.overrideMarkdown.has(key) ? published.published.get(key) : undefined;
  return selected?.heading ?? section.heading;
}

/**
 * OPT-IN (`--changelog-json`): build a structured representation of the
 * changelog (releases -> sections -> items) for downstream tooling. This is
 * deliberately distinct from the `--json` CLI summary (action/bytes/changed)
 * and from the `changelog export --format json` payload (which wraps markdown).
 * It applies the same filtering, limiting and grouping as the markdown path so
 * the two stay in sync, but emits structured data instead of rendered text.
 * Source-item attribution ledgers request each eligible record to retain its individual declarations.
 */
export function buildChangelogDocument(options: GenerateChangelogOptions, projection: "entries" | "source-items" = "entries"): ChangelogDocument {
  const { visibleSections, sectionBy } = selectChangelogSections(options, RENDERING_VERSION, projection);
  const publication = planStructuredPublication(options, true);
  const published = publication?.plan;
  const releases: ChangelogDocumentRelease[] = visibleSections.map((section) => {
    const presentation = sectionPresentation(section, sectionBy, options, RENDERING_VERSION, published?.published);
    const sectionGroups: ChangelogDocumentSection[] = presentation.groups
      .map((group) => ({ heading: group.heading, items: group.items.map((item) => toDocumentItem(item, options)) }));
    return {
      heading: structuredReleaseHeading(section, published),
      version: sectionVersionKey(section.heading),
      item_count: section.items.length,
      sections: sectionGroups,
      contributors: options.contributors ? collectContributors(section.items) : undefined,
      breaking_changes: presentation.breaking?.map(item => toDocumentItem(item, options)),
      dependencies: section.dependencyCommits?.map((commit) => ({
        subject: commit.subject,
        description: commit.description,
        pr_number: commit.prNumber,
        ...(commit.prUrl && { pr_url: commit.prUrl }),
      })),
    };
  });

  return {
    title: options.title ?? DEFAULT_TITLE,
    // Only declared overrides, reported even when a range filter selects none.
    ...(published && (published.overrides.length || (options.releaseWindows && sectionOverrides(options, RENDERING_VERSION).size)) && {
      published_section_overrides: published.overrides.map(entry => ({
        ...entry, markdown: published.overrideMarkdown.get(entry.version)!,
      })),
    }),
    ...(publication?.omitted?.length && { published_section_omitted_items: publication.omitted }),
    group_by: options.groupBy ?? "version",
    ...(options.entryFrom ? { entry_from: options.entryFrom } : {}),
    section_by: sectionBy,
    item_count: visibleSections.reduce((sum, section) => sum + section.items.length, 0),
    excluded_non_change_count: countNonChangeClosures(options.items, options),
    releases,
    // Classify the same visible-section items emitted above, not the full
    // filtered set, so the bump matches the released sections (GH #28).
    suggested_semver: options.suggestSemver
      ? suggestSemverForSections(visibleSections, options, published?.published)
      : undefined,
  };
}

/**
 * OPT-IN (`--summary`): build a compact one-line-per-change list for quick
 * agent scanning. Reuses the same filtering, section building, visibility
 * narrowing and grouping as the markdown / structured-document paths so the
 * three stay in sync, but emits flat entries instead of rendered text.
 *
 * Each entry carries the release heading, the category or field-group the item
 * was bucketed under, and the item's id/title/type/status. With the default
 * `sectionBy: "category"` the `category` field is the keep-a-changelog category
 * (Added/Changed/Fixed/...); with `sectionBy: "type"` it is the title-cased item
 * type (Feature/Issue/Task/...); with `sectionBy: "label"` an item may appear
 * once per tag. With `--dependency-updates`, each Dependabot commit follows as a
 * `Dependencies` entry whose id is its `#PR` number.
 *
 * Structured callers get the release heading selected by published section
 * overrides, as in the Markdown. Pass `publishedHeadings: false` for a text
 * summary. Its lines print versions and only resolve the published copies
 * needed for categories and titles.
 * @param options - Generation options shared with the Markdown renderer.
 * @param publishedHeadings - Whether entry headings follow the selected published overrides.
 * @returns The flat summary entries in release order.
 */
export function createChangelogSummary(options: GenerateChangelogOptions, publishedHeadings = true): ChangelogSummaryEntry[] {
  const { sections, visibleSections, sectionBy } = selectChangelogSections(options);

  const published = publishedHeadings ? planStructuredPublication(options, true)?.plan : undefined;
  const copies = publishedHeadings ? published?.published
    : sectionBy === "category" ? publishedCategoryCopies(sections, options) : undefined;
  const entries: ChangelogSummaryEntry[] = [];
  for (const section of visibleSections) {
    const version = sectionVersionKey(section.heading);
    const heading = structuredReleaseHeading(section, published);
    if (section.items.length > 0) {
      const presentation = sectionPresentation(section, sectionBy, options, RENDERING_VERSION, copies);
      for (const item of presentation.pairedBreaking) entries.push(toSummaryEntry(heading, version, "Breaking Changes", item, options));
      for (const group of presentation.groups) {
        for (const item of group.items) {
          entries.push(toSummaryEntry(heading, version, group.heading, item, options));
        }
      }
    }
    // A dependency-only release is still a release: list its bumps too.
    for (const commit of section.dependencyCommits ?? []) {
      entries.push({
        heading,
        version,
        category: "Dependencies",
        id: commit.prNumber === undefined ? undefined : `#${commit.prNumber}`,
        title: toSingleLine(commit.description),
      });
    }
  }
  return entries;
}

/**
 * Format one summary entry as stable bracketed text for agent scanning:
 * `[version] category: title (id)`.
 */
export function formatSummaryLine(entry: ChangelogSummaryEntry): string {
  const versionLabel = entry.version ?? releaseHeadingLabel(entry.heading);
  const idSuffix = entry.id ? ` (${entry.id})` : "";
  const mirror = entry.linked_issue;
  const references = mirror ? ` (${mirror.mirror_id})${mirror.url ? ` ${mirror.url}` : ""}` : "";
  return `[${versionLabel}] ${entry.category}: ${entry.title}${idSuffix}${references}`;
}

/** Project an item onto one `--summary` row, keeping its title single-lined so
 * each entry stays exactly one line. Bound contract fields here, where the
 * declaration is known, without changing caller-supplied summary formatting. */
function toSummaryEntry(
  heading: string,
  version: string | undefined,
  category: string,
  item: PmItem & ChangelogEntryReferences,
  options: GenerateChangelogOptions
): ChangelogSummaryEntry {
  const entry: ChangelogSummaryEntry = {
    ...linkedIssueFields(item),
    ...lateReleaseFields(item),
    heading,
    version,
    category,
    id: item.id,
    title: resolveEntryTitle(item, options),
    type: typeof item.type === "string" ? item.type : undefined,
    status: typeof item.status === "string" ? item.status : undefined,
  };
  if (readContractChange(item) !== undefined) {
    for (const key of ["heading", "version", "category", "id", "title"] as const) {
      const value = entry[key];
      if (typeof value === "string") entry[key] = toSingleLine(value);
    }
  }
  return entry;
}

/** Project an item onto its `--changelog-json` form, narrowing the tracker row
 * to the fields the structured document publishes. */
function toDocumentItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions): ChangelogDocumentItem {
  const contract = readContractChange(item);
  return {
    ...linkedIssueFields(item),
    ...lateReleaseFields(item),
    ...(contract ? { contract_change: contract } : {}),
    id: item.id,
    title: resolveEntryTitle(item, options),
    type: item.type,
    status: item.status,
    priority: item.priority,
    tags: item.tags,
    release: item.release,
    milestone: item.milestone,
    url: item.url,
  };
}

/**
 * Splice a freshly generated release section into an existing changelog.
 *
 * A release already present is replaced in place rather than duplicated, and a
 * new one is inserted directly beneath the title so history stays newest-first.
 * The reported action distinguishes an unchanged file from a rewritten one,
 * which is what lets `--check` fail only on real drift.
 */
export function mergeChangelog(
  existingMarkdown: string | undefined,
  generatedMarkdown: string,
  options: MergeChangelogOptions = {},
  renderingVersion: RenderingVersion = RENDERING_VERSION,
): MergeChangelogResult {
  const { bom, markdown } = splitChangelogBom(existingMarkdown);
  const { readSections: _readSections, ...merged } = mergeChangelogContent(markdown, generatedMarkdown, options, renderingVersion);
  return { ...merged, markdown: bom + merged.markdown };
}

/** Splice releases using offsets within the document content. */
function mergeChangelogContent(
  existingMarkdown: string | undefined,
  generatedMarkdown: string,
  options: MergeChangelogOptions,
  renderingVersion: RenderingVersion,
): RetainedChangelogMerge {
  const existing = existingMarkdown === undefined ? undefined : trimMarkdownEnd(existingMarkdown, renderingVersion);
  const generated = trimMarkdownEnd(generatedMarkdown, renderingVersion);
  const releaseSections = extractReleaseSections(generated, renderingVersion, configuredTitleEnd(generated, options.title, renderingVersion));
  const knownKeys = new Set(releaseSections.map(section => section.key));
  const readSections = releaseBlockReader(options.title, renderingVersion, knownKeys);
  if (!existing) {
    return {
      markdown: generated + "\n",
      action: "created",
      changed: true,
      readSections,
    };
  }

  const initial = !RENDERING_PROFILES[renderingVersion].modernMarkdown ? { markdown: existing, blocks: undefined }
    : omitEmptyUnreleasedSections(existing, renderingVersion, configuredTitleEnd(existing, options.title, renderingVersion), knownKeys);
  let next = initial.markdown;
  let action: MergeChangelogResult["action"] = next === existing ? "unchanged" : "replaced";
  if (releaseSections.length === 0) {
    return {
      markdown: next + "\n",
      action,
      changed: next !== existing,
      readSections,
    };
  }

  let preamblePrefix = configuredTitleEnd(next, options.title, renderingVersion);
  if (preamblePrefix === 0) {
    next = ensureTitle(next, options.title, renderingVersion);
    preamblePrefix = configuredTitleEnd(next, options.title, renderingVersion);
  }

  // Keep a Changelog semantics (issue #47): when a release is generated — i.e.
  // the generated output carries a concrete version section and no `Unreleased`
  // section of its own — any leading `## Unreleased` section already in the
  // changelog is the pending-release section and must be PROMOTED into the
  // version it ships in, not left behind as a duplicate alongside the new
  // `## <version>` heading. Only the newest generated section may consume it,
  // and never when the generator itself emits an Unreleased section.
  const generatedHasUnreleased = releaseSections.some(
    (section) => section.key === UNRELEASED_HEADING_KEY
  );
  const canPromoteUnreleased = !generatedHasUnreleased;

  for (const [index, releaseSection] of releaseSections.entries()) {
    const replacement = trimMarkdownEnd(releaseSection.markdown, renderingVersion);
    // Resolve the boundaries once for this snapshot. Each candidate splice
    // uses the same offsets until one of them changes the document.
    const initialBlocks = index === 0 && next === initial.markdown ? initial.blocks : undefined;
    const blocks = initialBlocks ?? readSections(next);
    const replaced = replaceReleaseSection(next, releaseSection.key!, replacement, renderingVersion, blocks);

    if (replaced.replaced) {
      next = replaced.markdown;
      action = "replaced";
      continue;
    }

    // Restrict promotion to the newest generated section (index 0). Otherwise,
    // when the newest version already exists (replaced above) an older section
    // that is missing could steal the pending `## Unreleased` and overwrite it,
    // losing the pending changes (GH #48 review).
    if (canPromoteUnreleased && index === 0) {
      const promoted = replaceReleaseSection(next, UNRELEASED_HEADING_KEY, replacement, renderingVersion, blocks);
      if (promoted.replaced) {
        next = promoted.markdown;
        action = "replaced";
        continue;
      }
    }

    next = insertReleaseSection(next, releaseSection.key!, replacement, renderingVersion, preamblePrefix, blocks);
    if (action !== "replaced") action = "inserted";
  }

  next = trimMarkdownEnd(next, renderingVersion) + "\n";
  if (RENDERING_PROFILES[renderingVersion].metadataFirst) {
    verifyReleaseHeadingKeys(next, new Map(releaseSections.map(section => [section.key!, section.heading])),
      options.title, renderingVersion);
  }
  return {
    markdown: next,
    action,
    changed: !sameChangelogText(next, existing + "\n"),
    readSections,
  };
}

/** Build the canonical, unbounded `pm list` argv used to read a workspace.
 * `--pm-path` is unshifted ahead of the caller's global arguments because pm
 * rejects it in trailing position. The host-owned output controls follow the
 * caller arguments so a conflicting `pmArgs` value cannot silently re-bound a
 * correctness-critical whole-tracker read. `--full` is list-local: `--all`
 * controls row scope, but no longer selects full fields on pm >=2026.10.18.
 * Strict, unbounded source reads supply the proof required by SDK certification. */
export function buildPmListArgs(options: ReadPmItemsOptions = {}): string[] {
  const args = [
    ...(options.pmArgs ?? []),
    "--output-budget", "unbounded",
    "--output-limit", "unbounded",
    "list", "--all", "--full", "--strict-read", "--no-truncate", "--json",
  ];
  if (options.includeBody) {
    args.push("--include-body");
  }
  if (options.pmRoot) {
    args.unshift("--pm-path", options.pmRoot);
  }
  return args;
}

/** The read of this package as a shell command, for messages about a missing or incomplete capture. */
export const PM_CAPTURE_COMMAND = ["pm", ...buildPmListArgs()].join(" ");

/** Resolve the installed pm CLI entry point without consulting or changing the
 * process-level command memo. Supplying the complete dependency set lets tests
 * drive manifest and filesystem failures directly; production callers use the
 * real module resolver, filesystem, and current Node executable by default. */
export function resolveInstalledPmCommand(
  dependencies: InstalledPmCommandResolutionDependencies = DEFAULT_INSTALLED_PM_COMMAND_DEPENDENCIES
): PmCommand {
  try {
    const pmPackagePath = dependencies.resolveManifestPath();
    const pmPackage = JSON.parse(dependencies.readManifest(pmPackagePath)) as {
      bin?: string | Record<string, string>;
    };
    const pmCliPath = typeof pmPackage.bin === "string" ? pmPackage.bin : pmPackage.bin?.pm;
    if (pmCliPath === undefined) {
      throw new Error(
        `Package manifest ${pmPackagePath} does not declare the pm executable (bin=${JSON.stringify(pmPackage.bin)})`
      );
    }
    const pmCliAbsolutePath = resolve(dirname(pmPackagePath), pmCliPath);
    if (!dependencies.pathExists(pmCliAbsolutePath)) {
      throw new Error(
        `Package manifest ${pmPackagePath} declares pm bin ${pmCliPath}, but the resolved path does not exist: ${pmCliAbsolutePath}`
      );
    }
    return {
      bin: dependencies.nodeExecutable,
      argsPrefix: [pmCliAbsolutePath],
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to resolve the installed @unbrained/pm-cli executable: ${message}`, {
      cause: error,
    });
  }
}

/** Explain refusals without suggesting an implicit shell fallback for shims. */
function invalidPmBin(path: string, reason: string): Error {
  return fileRefusal(path, {
    option: "--pm-bin", code: "invalid_pm_bin",
    remedy: "Use a native executable or a .js, .mjs, or .cjs entry (for installed pm, node_modules/@unbrained/pm-cli/dist/cli.js).",
  }, `Cannot launch pm: ${reason}.`);
}

/** Keep direct executable lookup, but launch explicit JavaScript entries with Node. */
function resolveExplicitPmCommand(path: string, cwd: string | undefined): PmCommand {
  const extension = extname(path).toLowerCase();
  if (/^\.(cmd|bat)$/.test(extension)) {
    throw invalidPmBin(path, "Windows .cmd and .bat shims are not supported");
  }
  if (/^\.[cm]?js$/.test(extension)) {
    const entry = resolve(cwd ?? process.cwd(), path);
    let isFile: boolean;
    try {
      isFile = statSync(entry).isFile();
      accessSync(entry, constants.R_OK);
    } catch {
      throw invalidPmBin(path, "the JavaScript entry is missing or cannot be accessed");
    }
    if (!isFile) throw invalidPmBin(path, "the JavaScript entry is not a file");
    return { bin: process.execPath, argsPrefix: [entry] };
  }
  return { bin: path, argsPrefix: [] };
}

/**
 * Read every item from a pm workspace by invoking the real pm CLI.
 *
 * Shelling out rather than parsing `.toon` files directly keeps the workspace's
 * own schema, merge, and visibility rules authoritative, so this package never
 * has to track pm's storage format. With no explicit binary the installed
 * `@unbrained/pm-cli` is resolved through its manifest and run on the current
 * Node executable, which keeps the lookup working on Windows and inside
 * pnpm-style layouts where the `.bin` shim may not be reachable. The buffer cap
 * is explicit because Node's 1 MiB default truncates a large workspace's JSON
 * into a parse error that reads like corruption.
 */
export function readPmItems(options: ReadPmItemsOptions = {}): PmItem[] {
  const { bin, argsPrefix } = options.pmBin === undefined
    ? (resolvedPmCommand ??= resolveInstalledPmCommand())
    : resolveExplicitPmCommand(options.pmBin, options.cwd);
  const args = [...argsPrefix, ...buildPmListArgs(options)];
  const displayBin = options.pmBin ?? bin;

  const result = spawnSync(bin, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf-8",
    maxBuffer: options.maxBuffer ?? DEFAULT_PM_JSON_MAX_BUFFER,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOBUFS") {
      const message = `pm_output_too_large: The pm output exceeded the read buffer. Increase maxBuffer in readPmItems or use ${PM_CAPTURE_COMMAND} to capture complete JSON for --input.`;
      throw new PmCliError(message, EXIT_CODE.GENERIC_FAILURE, { code: "pm_output_too_large" });
    }
    throw invalidPmBin(displayBin, "the executable is missing, inaccessible, or could not start");
  }
  if (result.status !== 0) {
    throw new Error(result.stderr || `${displayBin} list --all --json failed`);
  }

  const items = parseListAllItemsJson(result.stdout);
  if (items.every((item) => item.itemFolder !== undefined || builtinItemFolder(item.type) !== undefined)) return items;

  // Ask the same host that enumerated the items: it owns project and extension
  // registrations. Reuse its wrapper, cwd and environment; schema rejects
  // the list-only universal output controls.
  const listIndex = args.lastIndexOf("list");
  const schema = spawnSync(bin, [...schemaCommandPrefix(args.slice(0, listIndex)), "schema", "list", "--json"], {
    cwd: options.cwd, env: options.env, encoding: "utf-8",
    maxBuffer: options.maxBuffer ?? DEFAULT_PM_JSON_MAX_BUFFER,
  });
  if (schema.status !== 0) throw new Error(schema.stderr || "pm schema list --json failed");
  const definitions = JSON.parse(schema.stdout) as SchemaListResult;
  const folders = Object.fromEntries([...definitions.builtin, ...definitions.custom, ...definitions.extension]
    .map((definition) => [definition.name, definition.folder]));
  return items.map((item) => ({ ...item, itemFolder: item.itemFolder ?? folders[String(item.type)] }));
}

/** Preserve host/wrapper arguments while dropping list-only output budgets rejected by schema. */
function schemaCommandPrefix(args: string[]): string[] {
  const prefix: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (["--output-budget", "--output-limit"].includes(arg.split("=")[0])) {
      if (!arg.includes("=")) index++;
    } else {
      prefix.push(arg);
    }
  }
  return prefix;
}

/** Use opaque release blocks except in historical renderers and mutable milestone views. */
export function preservesPublishedBlocks(options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): boolean {
  const mutableMilestones = options.groupBy === "milestone" && !options.version && !isInReleaseWindowMode(options);
  return RENDERING_PROFILES[renderingVersion].metadataFirst && !mutableMilestones;
}

/** Keep the initial UTF-8 BOM outside the Markdown document and its offsets. */
function splitChangelogBom(markdown: string | undefined): { bom: string; markdown: string | undefined } {
  return markdown?.startsWith("\uFEFF")
    ? { bom: "\uFEFF", markdown: markdown.slice(1) }
    : { bom: "", markdown };
}

/** Remove rendered dependency subsections without touching neighboring prose or fenced examples. */
function withoutPublishedDependencyNotes(markdown: string): string {
  if (!markdown.includes("Dependencies")) return markdown;
  const { blocks, shift } = parseMarkdownBlocks(markdown);
  const headings = blocks.filter(node => node.type === "heading").filter(heading => heading.depth <= 3);
  const parts: string[] = [];
  let cursor = 0;
  let inRelease = false;
  for (const [index, heading] of headings.entries()) {
    if (heading.depth <= 2) {
      inRelease = heading.depth === 2;
      continue;
    }
    const label = heading.children[0];
    if (!inRelease || heading.children.length !== 1 || label.type !== "text" || label.value !== "Dependencies") continue;
    const start = heading.position!.start;
    const marker = start.offset! + shift - start.column + 1;
    const retained = markdown.slice(cursor, marker);
    parts.push(retained);
    const next = headings[index + 1]?.position!.start;
    cursor = next ? next.offset! + shift - next.column + 1 : markdown.length;
    const dependencyNotes = markdown.slice(marker, cursor);
    const definitions = markdownDefinitionBlocks(dependencyNotes);
    if (definitions.length) {
      // A parsed definition follows the Dependencies heading on a separate line.
      const ending = dependencyNotes.match(/\r\n|[\r\n]/u)![0];
      parts.push(separatorBeforeRelease(retained, ending) + definitions.join(ending.repeat(2)) + ending.repeat(2));
    }
  }
  return parts.join("") + markdown.slice(cursor);
}

/** Strip dependency notes only when this write uses a published release block. */
function filterPublishedDependencyNotes(markdown: string, options: WriteChangelogOptions, plan: TaggedReleasePlan | undefined): string {
  return options.dependencyUpdates === false && plan?.published.size ? withoutPublishedDependencyNotes(markdown) : markdown;
}

/** Recover the full write options when a publication is projected to a smaller range. */
function unscopedPublicationOptions(options: WriteChangelogOptions): WriteChangelogOptions | undefined {
  if (!isInReleaseWindowMode(options)) {
    const releaseWindows = resolveReleaseTagWindows({ cwd: options.gitCwd, includeOrphaned: true });
    return { ...options, releaseWindows, limit: undefined, sinceVersion: undefined };
  }
  if (options.limit || options.sinceVersion) return { ...options, limit: undefined, sinceVersion: undefined };
  return undefined;
}

/** Plan the same merge for a file write, file check, or regeneration preview.
 * The result names the sections copied from release tags. */
function planChangelogMerge(
  existing: string | undefined, generated: GeneratedChangelog, options: WriteChangelogOptions,
  renderingVersion: RenderingVersion, checking: boolean,
  overrides = sectionOverrides(options, renderingVersion),
  releases = preservesPublishedBlocks(options, renderingVersion)
    ? planTaggedReleases(generated.sections, options, renderingVersion, checking, overrides, generated.markdown, existing) : undefined,
): RetainedChangelogMerge & { readSections: ReleaseBlockReader; warnings?: readonly string[]; published?: TaggedReleasePlan["published"] } {
  if (releases && overrides.size) {
    const unscoped = unscopedPublicationOptions(options);
    if (unscoped) {
      // Validate the full publication using its actual render and the same merge as a write.
      planChangelogMerge(existing, renderTrackerChangelog(unscoped, undefined, renderingVersion),
        unscoped, renderingVersion, checking, overrides);
    }
  }
  const mode = options.mode ?? "replace";
  let result: RetainedChangelogMerge;
  if (releases && (existing !== undefined || releases.published.size)) {
    const namedDraft = options.pendingRelease && options.version?.trim() && !isInReleaseWindowMode(options);
    const heading = namedDraft ? buildVersionHeading(options.version, options.date) : preparedReleaseHeading(options.releaseWindows);
    const prepared = generated.sections.find(section => section.heading === heading);
    const preparedBlock = prepared && {
      heading: prepared.heading,
      selectedEmpty: mode === "replace" && selectCandidateSections([prepared], options, renderingVersion).length === 0
        && limitSections(selectCandidateSections(generated.sections, options, renderingVersion, prepared.heading), options).includes(prepared),
    };
    result = updateChangelogBlocks(existing ?? "", generated.markdown, mode, options.title, renderingVersion, preparedBlock,
      mode === "replace" ? options.releaseWindows : undefined, releases, checking && mode === "prepend");
    if (existing === undefined) result = { ...result, action: "created" };
  } else {
    result = mode === "prepend"
      ? mergeChangelogContent(existing, generated.markdown, { title: options.title }, renderingVersion)
      : replaceChangelog(existing, generated.markdown);
  }
  if (releases?.additiveEntries.size) {
    verifyPublishedCorrections(result.markdown, options, renderingVersion, releases, releases.additiveEntries, false, additiveEntryFingerprint);
  }
  const markdown = filterPublishedDependencyNotes(result.markdown, options, releases);
  if (markdown !== result.markdown) {
    const changed = existing === undefined || !sameChangelogText(existing, markdown) || Boolean(result.referenceDrift);
    result = { ...result, markdown, changed, action: existing === undefined ? "created" : changed ? "replaced" : "unchanged" };
  }
  if (RENDERING_PROFILES[renderingVersion].metadataFirst) {
    verifyGeneratedReleaseHeadings(result.markdown, generated.sections, options, renderingVersion);
  }
  if (releases?.overrides.length) {
    verifyPublishedCorrections(result.markdown, options, renderingVersion, releases, releases.relocations,
      existing !== undefined && !checking, publicationEntryFingerprint);
    assertRestoredReferences(result.markdown, options, renderingVersion, releases);
    result.publishedSectionOverrides = releases.overrides;
  }
  const readSections = result.readSections ?? releaseBlockReader(options.title, renderingVersion, new Set(releases?.headings.keys()));
  if (usesPublicationOverrides(renderingVersion) && releases?.headings.size) {
    const omissions = changelogOmittedItems(result.markdown, generated.sections, options, releases, renderingVersion, readSections);
    if (omissions.published.length) result = { ...result, publishedSectionOmittedItems: omissions.published };
    if (omissions.warnings.length) return { ...result, readSections, warnings: omissions.warnings, published: releases.published };
  }
  return { ...result, readSections, published: releases?.published };
}

/** Identify override blocks that were included in this merge. */
function appliedOverrideKeys(releases: TaggedReleasePlan): ReadonlySet<string> {
  return new Set(releases.overrides.map(entry => entry.version).filter(key => releases.published.has(key)));
}

/** Refuse an assembled document when an override conflicts with another release's reference destination. */
function assertRestoredReferences(markdown: string, options: WriteChangelogOptions,
  version: RenderingVersion, releases: TaggedReleasePlan): void {
  if (!markdown.includes("]:")) return;
  const overridden = appliedOverrideKeys(releases);
  const blocks = changelogBlocks(markdown, version, configuredTitleEnd(markdown, options.title, version), new Set(releases.headings.keys()))
    .filter(block => block.key !== undefined)
    .map(block => ({ ...block, overridden: overridden.has(block.key!) }));
  const conflict = conflictingRestoredReference(markdown, blocks);
  if (conflict) {
    throw new InvalidSectionOverrideError(`Conflicting destinations for Markdown reference ${JSON.stringify(conflict.label)} in release sections ${conflict.headings.join(", ")}.`);
  }
}

/** One id's accumulated omission evidence across every selected record. */
interface OmissionCandidate {
  /** Distinct per-record reasons, sorted and joined into the warning text. */
  readonly reasons: Set<string>;
  /** Every visited record of the id; any record's reference can list it. */
  readonly items: Set<PmItem>;
}

/** Accumulate one selected record's references and its omission reason, if any.
 * A record in a mutable section can list an id without creating an omission
 * candidate of its own. */
function recordOmissionCandidate(
  candidates: Map<string, OmissionCandidate>, id: string, item: PmItem, reason: string | undefined,
): void {
  const candidate = candidates.get(id) ?? { reasons: new Set<string>(), items: new Set<PmItem>() };
  if (reason !== undefined) candidate.reasons.add(reason);
  candidate.items.add(item);
  candidates.set(id, candidate);
}

/** Report selected closed items missing from the final release bullets.
 * A reference from any selected record lists its id anywhere in the merged
 * document. An omitted id gets one warning with all distinct candidate reasons
 * sorted lexicographically and joined with "; ". When a candidate id occurs
 * more than once in the source records returned by filterItems, warning ids
 * and ids within each receipt row are sorted lexicographically. Otherwise
 * they retain their visit order. Receipt rows group exactly the warned ids
 * by preserved release. */
function changelogOmittedItems(markdown: string, sections: ChangelogSection[], options: GenerateChangelogOptions,
  releases: TaggedReleasePlan, version: RenderingVersion, readSections: ReleaseBlockReader): { warnings: string[]; published: PublishedSectionOmittedItems[] } {
  // Every record of an id contributes its references and its reason.
  const selectedRecords = new Map<string, OmissionCandidate>();
  const receiptCandidates = new Map<string, Set<string>>();
  const windowed = isInReleaseWindowMode(options);
  for (const section of limitSections(selectCandidateSections(sections, options), options)) {
    const key = normalizeReleaseHeadingKey(section.heading);
    const preserved = releases.published.has(key);
    for (const entry of section.items as DeliveryEntry[]) {
      for (const item of [entry, entry[linkedMirror]]) {
        if (!item?.id) continue;
        // A bare single-version export can read the entire tracker.
        if (preserved && !windowed && !options.since && !options.until
          && normalizeReleaseKey(getStringField(item, "release") ?? "") !== key) continue;
        const reason = preserved && isDoneStatus(item, options) ? `release ${JSON.stringify(key)} keeps its published section` : undefined;
        recordOmissionCandidate(selectedRecords, item.id, item, reason);
        if (reason !== undefined) receiptCandidates.set(key, (receiptCandidates.get(key) ?? new Set<string>()).add(item.id));
      }
    }
  }
  const sourceItems = filterItems(options);
  if (windowed && !options.limit && !options.sinceVersion) {
    // Use source occurrences because a projected delivery may be a copy.
    const assigned = new Set(buildSections(sourceItems, options).flatMap(section => section.items));
    const assignedIds = new Set([...assigned].map(item => item.id));
    for (const item of sourceItems) {
      if (!item.id || !isDoneStatus(item, options) || assigned.has(item)) continue;
      // An unassigned occurrence contributes to an existing candidate. It
      // starts a warning only when the id has no assignment in any window.
      if (selectedRecords.get(item.id)?.reasons.size || !assignedIds.has(item.id)) {
        recordOmissionCandidate(selectedRecords, item.id, item, "no release window matched");
      }
    }
  }
  const candidateIds = [...selectedRecords].filter(([, candidate]) => candidate.reasons.size).map(([id]) => id);
  if (!candidateIds.length) return { warnings: [], published: [] };
  const emitted = changelogItemReferences(markdown, options, version, readSections);
  const warnings: string[] = [];
  const warned = new Set<string>();
  const seenSourceIds = new Set<PmItem["id"]>();
  const duplicateSourceIds = new Set<PmItem["id"]>();
  for (const { id } of sourceItems) {
    if (seenSourceIds.has(id)) duplicateSourceIds.add(id);
    seenSourceIds.add(id);
  }
  const hasDuplicateRecords = candidateIds.some(id => duplicateSourceIds.has(id));
  if (hasDuplicateRecords) candidateIds.sort();
  for (const id of candidateIds) {
    const { items, reasons } = selectedRecords.get(id)!;
    // Paired delivery copies retain the same id references and can strip
    // provenance tags. Rechecking a copy cannot add a new reference match.
    if ([...items].some(item => itemIsListed(item, emitted))) continue;
    warned.add(id);
    warnings.push(`closed_item_omitted: ${JSON.stringify(id)} appears in no section because ${[...reasons].sort().join("; ")}. Check its release assignment.`);
  }
  const published: PublishedSectionOmittedItems[] = [];
  for (const [version, candidates] of receiptCandidates) {
    const ids = [...candidates].filter(id => warned.has(id));
    if (ids.length) published.push({ version, ids: hasDuplicateRecords ? ids.sort() : ids });
  }
  return { warnings, published };
}

/** The label and the tracker link name a record by its id. */
function recordReferences(id: string): string[] {
  return [`label:${id}`, `toon:${encodeItemPathSegment(id)}`];
}

/** Match label, tracker link and GitHub reference styles used by the renderer. */
function itemReferences(item: PmItem): string[] {
  const refs = recordReferences(item.id!);
  const source = parseGithubProvenance(item.tags);
  if (source) refs.push(`https://github.com/${source.owner}/${source.repo}/issues/${source.number}`);
  return refs;
}

/** A release bullet can identify a tracker item through any of its rendered references. */
function itemIsListed(item: PmItem, references: ReadonlySet<string>): boolean {
  return itemReferences(item).some(reference => references.has(reference));
}

/** Recognize decoded labels for known items and cache their rendered titles. */
function labelLookup(options: GenerateChangelogOptions, version: RenderingVersion = RENDERING_VERSION) {
  const byId = new Map(options.items.map(item => [item.id, item]));
  const maxLength = options.items.reduce((longest, item) => Math.max(longest, item.id?.length ?? 0), 0);
  const titles = new Map<string, string>();
  /** Decode the rendered title with the same paragraph boundaries as a release entry. */
  function title(id: string): string | undefined {
    if (!titles.has(id)) {
      const markdown = "- " + formatItemTitle(projectFixedEntryTitle(byId.get(id)!, options), options, version);
      // The leading list marker always produces a block. A parsed list
      // always has a first item, even if the rendered title supplies no prose.
      const block = fromMarkdown(markdown).children[0]!;
      const paragraph = block.type === "list" ? block.children[0]!.children[0] : undefined;
      if (paragraph?.type !== "paragraph") return undefined;
      titles.set(id, paragraph.children.map(part => labelPrefixPart(part, markdown, 0)).join(""));
    }
    return titles.get(id);
  }
  /** Find the longest known label at this delimiter, including parentheses inside its ID. */
  function at(text: string, start: number): { id: string; end: number } | undefined {
    if (!text.startsWith(" (", start)) return undefined;
    const first = start + 2;
    for (let end = text.lastIndexOf(")", first + maxLength); end > first; end = text.lastIndexOf(")", end - 1)) {
      const id = text.slice(first, end);
      if (byId.has(id)) return { id, end: end + 1 };
    }
  }
  return { title, at };
}

/** Decode prose and preserve the source of other inline nodes for title comparison. */
function labelPrefixPart(part: RootContent, markdown: string, shift: number): string {
  return part.type === "text" ? part.value : markdown.slice(part.position!.start.offset! + shift, part.position!.end.offset! + shift);
}

/** Read the text of a parsed note, also from code spans and link labels. */
function noteText(node: RootContent): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  return "children" in node ? node.children.map(noteText).join("") : "";
}

/** Read actual release bullets and resolve reference links in document order, per section. */
function emittedItemReferences(markdown: string, sections: readonly { index: number; end: number }[],
  labels: ReturnType<typeof labelLookup>,
  entryReferences?: Map<number, Set<string>>,
  requireCertainLabels = false,
  rendered?: (entry: ListItem, shift: number) => Set<string> | undefined,
  onEntry?: (references: ReadonlySet<string>, note: { text: string; source: string }, section: number) => void,
): ReadonlyMap<number, Set<string>> {
  const { blocks, shift } = parseMarkdownBlocks(markdown, entryReferences !== undefined);
  const references = new Map<number, Set<string>>();
  let targets: ReturnType<typeof releaseReferenceTargets> | undefined;
  let index = 0;
  for (const node of blocks) {
    if (node.type !== "list") continue;
    const offset = node.position!.start.offset! + shift;
    while (sections[index] && offset >= sections[index]!.end) index++;
    const section = sections[index];
    if (!section || offset < section.index) continue;
    const emitted = references.get(section.index) ?? new Set<string>();
    references.set(section.index, emitted);
    for (const entry of node.children) {
      const refs = rendered?.(entry, shift) ?? bulletItemReferences(entry, markdown, shift, identifier =>
        (targets ??= releaseReferenceTargets(markdown, sections)).get(section.index)?.get(identifier)?.url, labels, requireCertainLabels);
      for (const ref of refs) emitted.add(ref);
      onEntry?.(refs, { text: noteText(entry), source: markdown.slice(entry.position!.start.offset! + shift, entry.position!.end.offset! + shift) }, section.index);
      entryReferences?.set(entry.position!.start.offset! + shift, refs);
    }
  }
  return references;
}

/** Recognize labels and links in a parsed bullet. A label following the
 * rendered title establishes where the entry's references start. */
function bulletItemReferences(entry: ListItem, markdown: string, shift: number, definitionUrl: (identifier: string) => string | undefined,
  labels: ReturnType<typeof labelLookup>, requireCertainLabels: boolean,
): Set<string> {
  const refs = new Set<string>();
  const paragraph = entry.children[0];
  const marker = lateReleaseMarker(markdown, entry, shift);
  let matched = false;
  if (paragraph?.type === "paragraph") {
    let prefix = "";
    for (const part of paragraph.children) {
      const value = marker?.text === part ? marker.value : labelPrefixPart(part, markdown, shift);
      if (part.type === "text") {
        for (let start = value.indexOf(" ("); start !== -1; start = value.indexOf(" (", start + 2)) {
          const label = labels.at(value, start);
          if (!label) continue;
          if (labels.title(label.id) === prefix + value.slice(0, start)) {
            refs.clear();
            // The renderer puts a linked delivery's second label immediately
            // after the first. Prose trailers begin after that label run.
            for (let next: typeof label | undefined = label; next; next = labels.at(value, next.end)) {
              refs.add(`label:${next.id}`);
            }
            matched = true;
            continue;
          }
          if (!matched) refs.add(`label:${label.id}`);
        }
      }
      prefix += value;
    }
  }
  // An ambiguous label can protect a pending note but cannot establish
  // publication. Links still supply independent evidence.
  if (requireCertainLabels && !matched && refs.size > 1) refs.clear();
  // Links may be nested inside inline formatting or other blocks of a bullet.
  const parts: RootContent[] = [...entry.children];
  for (let part = parts.pop(); part; part = parts.pop()) {
    if ("children" in part) {
      for (const child of part.children) parts.push(child);
    }
    if (part.type !== "link" && part.type !== "linkReference") continue;
    const url = part.type === "link" ? part.url : definitionUrl(part.identifier);
    if (!url) continue;
    const id = /\/([^/]+)\.toon$/u.exec(url)?.[1];
    refs.add(id ? `toon:${id}` : url);
  }
  return refs;
}

type ChangelogBlock = ReturnType<typeof changelogBlocks>[number];

type ReleaseBlockReader = (markdown: string) => ChangelogBlock[];

/** Reuse the merge's release keys and preamble matching when reading its output. */
function releaseBlockReader(title: string | undefined, version: RenderingVersion,
  knownKeys: ReadonlySet<string | undefined>, preamble?: string): ReleaseBlockReader {
  return markdown => changelogBlocks(markdown, version, preamble !== undefined && markdown.startsWith(preamble)
    ? preamble.length : configuredTitleEnd(markdown, title, version), knownKeys);
}

type PublicationEvidence = { markdown: string; tag: string | undefined; sourceKey: string };

type PublishedChangelogBlock = ChangelogBlock & {
  fromTag: boolean;
  publicationEvidence: readonly [PublicationEvidence, ...PublicationEvidence[]];
  referenceTargets?: ReleaseReferenceTargets;
};

interface TaggedReleasePlan {
  overrides: PublishedSectionOverride[];
  overrideMarkdown: ReadonlyMap<string, string>;
  relocations: ReadonlyMap<string, readonly RelocationEntry[]>;
  additiveEntries: ReadonlyMap<string, readonly RelocationEntry[]>;
  published: ReadonlyMap<string, PublishedChangelogBlock>;
  headings: ReadonlyMap<string, string | undefined>;
  omittedKeys: ReadonlySet<string>;
}

/** Run a read-only Git listing; a failed one, such as an unknown tag or no Git at all, lists nothing. */
export function gitLines(gitCwd: string, args: readonly string[]): string[] {
  const result = spawnSync("git", args, {
    cwd: gitCwd, encoding: "utf8", maxBuffer: DEFAULT_PM_JSON_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.split(/\r?\n/u).filter(Boolean) : [];
}

/** Tag names whose commits contain a tag's commit, the tag itself included. */
function tagsContaining(gitCwd: string, tag: string): ReadonlySet<string> {
  // One name per line whatever column.tag says.
  return new Set(gitLines(gitCwd, ["tag", "--list", "--no-column", "--format=%(refname:lstrip=2)", "--contains", `refs/tags/${tag}`]));
}

/** The tags marking each commit HEAD's first parents pass through, newest first. */
export function firstParentTags(gitCwd: string): string[][] {
  const marked = new Map<string, string[]>();
  for (const line of gitLines(gitCwd, ["for-each-ref", "--format=%(objectname) %(*objectname) %(refname:lstrip=2)", "refs/tags"])) {
    const [object, peeled, name] = line.split(" ");
    const commit = peeled || object!;
    marked.set(commit, [...marked.get(commit) ?? [], name!]);
  }
  return gitLines(gitCwd, ["rev-list", "--first-parent", "HEAD"]).map(commit => marked.get(commit) ?? []);
}

/** Parse one revision's committed release blocks under the given rendering rules. */
function readCommittedBlocks(gitCwd: string, revision: string, path: string | undefined, version: RenderingVersion,
  title: string | undefined, keys: ReadonlySet<string | undefined>) {
  const markdown = readCommittedChangelog(gitCwd, revision, path);
  return markdown === undefined ? undefined
    : { markdown, blocks: changelogBlocks(markdown, version, configuredTitleEnd(markdown, title, version), keys) };
}

/** Index blocks by key, keeping the first copy as a heading lookup reads a document. */
function firstBlockByKey<T extends { key?: string }>(blocks: readonly T[]): ReadonlyMap<string | undefined, T> {
  const byKey = new Map<string | undefined, T>();
  for (const block of blocks) if (!byKey.has(block.key)) byKey.set(block.key, block);
  return byKey;
}

/** A declared source must resolve to an eligible published copy, without fallback. */
export class InvalidSectionOverrideError extends Error {
  /** Keep the existing failure status when reported by a host command. */
  readonly exitCode = 1;
  /** Stable diagnostic for standalone and hosted callers. */
  readonly code = "INVALID_PUBLISHED_SECTION_OVERRIDE";
  /** Make the repository setting easy to locate in a failed check. */
  readonly remedy = "Review pmChangelog.publishedSectionOverrides in the repository root package.json and fetch release tags.";
}

/** Match an SDK window or a declared full ref to the exact Git tag name. */
export function shortTag(tag: string): string {
  return tag.replace(/^refs\/tags\//u, "");
}

type PublishedSectionSource = { tag: string; headingTag?: string; moves?: ReadonlyMap<string, string>; additive?: true };

/** Read the explicit entry-to-tag map without using Markdown or tag names as object properties. */
function relocationMap(value: unknown): ReadonlyMap<string, string> {
  if (!isRecord(value) || Array.isArray(value)) {
    throw new InvalidSectionOverrideError("relocateDisplacedEntries must map original Markdown entries to release tags.");
  }
  const moves = new Map<string, string>();
  for (const [markdown, target] of Object.entries(value)) {
    const entry = withoutLateReleaseMarkers(normalizeLineEndings(markdown));
    if (!entry.trim() || moves.has(entry) || typeof target !== "string" || !target.trim()) {
      throw new InvalidSectionOverrideError(`Invalid or duplicate relocation for ${JSON.stringify(markdown)}.`);
    }
    moves.set(entry, shortTag(target.trim()));
  }
  return moves;
}

/** Keep publication overrides available when replaying the preceding title policy. */
function usesPublicationOverrides(version: RenderingVersion): boolean {
  return compareVersionStrings(version, "2026.12.13-2") >= 0;
}

/** Only the target repository's manifest may declare published section sources. */
function sectionOverrides(options: GenerateChangelogOptions, version: RenderingVersion): ReadonlyMap<string, PublishedSectionSource> {
  const overrides = new Map<string, PublishedSectionSource>();
  const { gitCwd, releaseWindows, dependencyUntilRef } = options;
  if (!usesPublicationOverrides(version) || !gitCwd || (!releaseWindows && !(dependencyUntilRef && options.version))
    || releaseWindows?.some(window => window.trackerMilestone)) return overrides;
  const [root] = gitLines(gitCwd, ["rev-parse", "--show-toplevel"]);
  const manifest = resolve(root ?? gitCwd, "package.json");
  const data = readCommandFile(manifest, {
    option: "package.json", code: "INVALID_PUBLISHED_SECTION_OVERRIDE", optional: true,
    remedy: "Repair the repository root package.json and review pmChangelog.publishedSectionOverrides.",
    invalid: () => ({ reason: "Expected valid UTF-8 JSON." }),
  }, text => JSON.parse(text) as unknown);
  const setting = isRecord(data) && isRecord(data.pmChangelog) ? data.pmChangelog.publishedSectionOverrides : undefined;
  if (setting === undefined) return overrides;
  if (!isRecord(setting) || Array.isArray(setting)) {
    throw new InvalidSectionOverrideError("pmChangelog.publishedSectionOverrides must map released versions to tag names.");
  }
  for (const [label, value] of Object.entries(setting)) {
    const key = normalizeReleaseKey(label);
    const objectSource = isRecord(value) && !Array.isArray(value);
    const additive = objectSource && Object.hasOwn(value, "restoreMissingEntriesFrom");
    const tag = additive ? value.restoreMissingEntriesFrom : objectSource ? value.tag : value;
    if (!key || key === UNRELEASED_HEADING_KEY || overrides.has(key) || typeof tag !== "string" || !tag.trim()) {
      throw new InvalidSectionOverrideError(`Invalid or duplicate published section override for ${JSON.stringify(label)}.`);
    }
    let headingTag: string | undefined;
    if (objectSource && Object.hasOwn(value, "headingTag")) {
      headingTag = `v${key}`;
      if (value.headingTag !== headingTag || additive) {
        throw new InvalidSectionOverrideError(`Override for ${key} requires headingTag ${headingTag} with a body tag.`);
      }
    }
    if (additive) {
      if (Object.hasOwn(value, "tag") || Object.hasOwn(value, "relocateDisplacedEntries")) {
        throw new InvalidSectionOverrideError("restoreMissingEntriesFrom cannot be combined with tag or relocateDisplacedEntries.");
      }
      overrides.set(key, { tag: shortTag(tag.trim()), additive: true });
      continue;
    }
    const moves = objectSource && (!headingTag || Object.hasOwn(value, "relocateDisplacedEntries"))
      ? relocationMap(value.relocateDisplacedEntries) : undefined;
    overrides.set(key, { tag: shortTag(tag.trim()), headingTag, moves });
  }
  if (overrides.size && !root) throw new InvalidSectionOverrideError("Published section restoration needs a git repository.");
  return overrides;
}

/** Surface removable overrides without changing the check verdict or Markdown.
 * The advisory omitted-items receipt names what a preserved published section
 * silently drops; the key stays absent when nothing was omitted. */
export function publishedSectionReceipt(selection: GeneratedChangelog["publishedSectionOverrides"],
  omitted?: readonly PublishedSectionOmittedItems[]): Record<string, unknown> {
  if (!selection) return omitted?.length ? { published_section_omitted_items: omitted } : {};
  for (const { version, tag, headingTag, redundant, restoredEntryCount } of selection) {
    if (headingTag) {
      console.error(`Published section override for ${version}: body from ${tag}, heading from ${headingTag}.${redundant ? " Remove the redundant entry from pmChangelog.publishedSectionOverrides." : ""}`);
    } else if (redundant && restoredEntryCount === 0) {
      console.error(`Redundant published section override for ${version}: the newest published copy already contains the entries from ${tag}. Remove the entry from pmChangelog.publishedSectionOverrides.`);
    } else if (redundant) console.error(`Redundant published section override for ${version}: the newest published copy equals ${tag}. Remove the entry from pmChangelog.publishedSectionOverrides.`);
  }
  return { published_section_overrides: [...selection], ...(omitted?.length && { published_section_omitted_items: omitted }) };
}

/** One actionable `--explain` hint per published section that silently drops
 * items, naming a bounded sample of the ids and the remedy. */
export function publishedSectionOmissionHints(omitted: readonly PublishedSectionOmittedItems[] | undefined): string[] {
  return (omitted ?? []).map(({ version, ids }) => {
    const sample = ids.slice(0, SELECTION_SAMPLE_LIMIT).map(id => JSON.stringify(id)).join(", ");
    const further = ids.length > SELECTION_SAMPLE_LIMIT ? `, and ${ids.length - SELECTION_SAMPLE_LIMIT} more` : "";
    return `Published section ${JSON.stringify(version)} omits ${ids.length === 1 ? "item" : "items"} ${sample}${further} the release window attributes to it; pin \`release:\` to the version the next release will publish, which takes effect once that version is prepared (a pending window or tag matches it).`;
  });
}

/** Read the only replaceable span of an ATX release heading. */
function datedHeading(block: PublishedChangelogBlock): RegExpExecArray | null {
  const line = block.markdown.slice(0, block.headingEnd - block.index);
  return /^([ \t]{0,3}##[ \t].*[ \t]-[ \t]+)(\d{4}-\d{2}-\d{2})((?:[ \t]+#+)?[ \t]*)$/u.exec(line);
}

/** Copy only the verified date, keeping the body tag's source bytes and reference targets. */
function withOwnTagHeading(key: string, body: PublishedChangelogBlock, own: PublishedChangelogBlock): PublishedChangelogBlock {
  const from = datedHeading(body);
  const to = datedHeading(own);
  if (!from || !to || from[1] !== to[1] || from[3] !== to[3]
    || !tryCalendarDateFromVersion(from[2]!.replaceAll("-", "."))
    || !tryCalendarDateFromVersion(to[2]!.replaceAll("-", "."))) {
    throw new InvalidSectionOverrideError(`Release headings for ${key} must have valid YYYY-MM-DD dates and may differ only in the date.`);
  }
  return { ...body, heading: own.heading, markdown: to[0] + body.markdown.slice(from[0].length) };
}

/** A former last section can gain a block separator without changing its published content. */
function samePublishedCopy(latest: PublishedChangelogBlock | undefined, selected: PublishedChangelogBlock): boolean {
  return latest?.markdown === selected.markdown || ["\n", "\r\n", "\r"].some(ending =>
    latest?.markdown === selected.markdown + separatorBeforeRelease(selected.markdown, ending));
}

/** Select each released section from the latest release tag that contains the
 * section's own tag and holds a usable copy, so a correction that any later
 * release published survives (#472).
 * - One line of history supplies every later copy, so copies from diverged
 *   releases are never mixed and an entry one of them moved between sections
 *   cannot vanish. The line is the releases on HEAD's first-parent chain, the
 *   line being generated, so a merged maintenance branch is never a source,
 *   even when a later release follows the merge. For a release no tag on the
 *   line contains, such as a squash-merged maintenance release, the line's
 *   releases that come before it in window order are its later releases.
 * - A correction source must publish its own release section, so a validation
 *   or build tag that matches the release pattern is no source.
 * - Within the line the choice is the first usable copy in window order that
 *   no other usable copy descends from. Ancestry, not commit time, decides, so
 *   tags that share a commit time rank correctly.
 * - The own tag's copy is the fallback, read as its release published it.
 * - An empty later copy is a correction too: a later release can empty a
 *   section whose entries moved.
 * Later copies are read through their tag refs, and each listing and file is
 * read once. */
function newestTaggedBlocks(gitCwd: string, tags: readonly ChangelogReleaseWindow[], keys: Iterable<string>,
  read: (revision: string) => ReadonlyMap<string | undefined, PublishedChangelogBlock>,
  usable: (block: PublishedChangelogBlock) => boolean, overrides: ReadonlyMap<string, PublishedSectionSource>,
  receipts: PublishedSectionOverride[], relocations: Map<string, RelocationEntry[]>,
  additiveEntries: Map<string, RelocationEntry[]>, publication: () => readonly string[],
  base: ReadonlyMap<string | undefined, PublishedChangelogBlock>, dependencyUpdates: boolean,
): Map<string, PublishedChangelogBlock> {
  const documents = new Map<string, ReturnType<typeof read>>();
  const document = (ref: string): ReturnType<typeof read> => {
    if (!documents.has(ref)) documents.set(ref, read(ref));
    return documents.get(ref)!;
  };
  const listings = new Map<string, ReadonlySet<string>>();
  const containing = (tag: string): ReadonlySet<string> => {
    if (!listings.has(tag)) listings.set(tag, tagsContaining(gitCwd, tag));
    return listings.get(tag)!;
  };
  // Tags at the same commit contain each other; neither descends from the other.
  const descends = (tag: string, from: string): boolean =>
    tag !== from && containing(from).has(tag) && !containing(tag).has(from);
  /** A spelling dropped by window deduplication has the same release identity and commit. */
  const sameReleaseTag = (candidate: string, tag: string): boolean => candidate === tag
    || (normalizeReleaseKey(candidate) === normalizeReleaseKey(tag)
      && containing(candidate).has(tag) && containing(tag).has(candidate));
  // Each release tag once, in window order, with the key of its own section.
  const ownKeys = new Map(tags.map(window => [shortTag(window.releaseTag!), normalizeReleaseHeadingKey(window.heading)]));
  const names = [...ownKeys.keys()];
  const line = new Set(firstParentTags(gitCwd).flat());
  // Orphan recovery can supply an own-tag window on a diverged branch.
  // Require exact, reachable Git tag names even for that fallback.
  const ancestors = new Set(overrides.size ? gitLines(gitCwd,
    ["tag", "--list", "--no-column", "--merged", "HEAD", "--format=%(refname:lstrip=2)"]) : []);
  const windows = new Map(tags.map(window => [normalizeReleaseHeadingKey(window.heading), window]));
  for (const key of overrides.keys()) {
    if (!windows.has(key)) throw new InvalidSectionOverrideError(`No release tag for overridden version ${key}.`);
  }
  const selected = new Map<string, PublishedChangelogBlock>();
  const active = new Map<string, { before: PublishedChangelogBlock; restored: PublishedChangelogBlock;
    moves: ReadonlyMap<string, string>; bodyRedundant: boolean; receipt: PublishedSectionOverride }>();
  const additive: AdditiveRestore[] = [];
  // An override can affect references in any release. Resolve the whole
  // publication before the caller projects the requested sections.
  for (const key of new Set(overrides.size ? windows.keys() : keys)) {
    const own = windows.get(key);
    if (own === undefined) continue;
    const ownName = shortTag(own.releaseTag!);
    const copy = (tag: string, windowTag = tag): PublishedChangelogBlock | undefined => {
      const blocks = document(`refs/tags/${tag}`);
      const block = blocks.get(key);
      return block !== undefined && usable(block) && blocks.has(ownKeys.get(windowTag)) ? block : undefined;
    };
    // A tag that no release on the line contains, such as a squash-merged
    // maintenance release, has no ancestry there: releases on the line that
    // come before it in window order are its later releases.
    const reached = line.has(ownName) || names.some(tag => line.has(tag) && containing(ownName).has(tag));
    const later = names.filter((tag, index) => tag !== ownName && line.has(tag)
      && (reached ? containing(ownName).has(tag) : index < names.indexOf(ownName)));
    const latest = later.find(tag => copy(tag) !== undefined
      && !later.some(other => descends(other, tag) && copy(other) !== undefined));
    const block = latest === undefined ? document(`refs/tags/${ownName}`).get(key) : copy(latest);
    const source = overrides.get(key);
    if (source !== undefined) {
      const { tag, headingTag, moves } = source;
      // Deduplication may have kept another spelling of the same publication.
      // Only a release identity at the same commit inherits window eligibility.
      const candidates = [ownName, ...later];
      const windowTag = ancestors.has(tag) ? candidates.find(candidate => sameReleaseTag(candidate, tag)) : undefined;
      if (windowTag === undefined || ownKeys.get(windowTag) === UNRELEASED_HEADING_KEY) {
        throw new InvalidSectionOverrideError(`Override for ${key} requires an eligible release tag at or before HEAD: ${tag}.`);
      }
      const body = copy(tag, windowTag);
      if (!body) throw new InvalidSectionOverrideError(`Tag ${tag} does not publish a usable section for ${key}.`);
      if (source.additive) {
        const receipt = { version: key, tag, redundant: true, restoredEntryCount: 0 };
        additive.push({ receipt, current: block!, source: body,
          plan: additiveRestoreEntries(block!.markdown, body.markdown) });
        receipts.push(receipt);
        selected.set(key, block!);
        continue;
      }
      let restored = body;
      if (headingTag) {
        if (!line.has(headingTag)) {
          throw new InvalidSectionOverrideError(`Heading tag ${headingTag} for ${key} must be on the first-parent history of HEAD.`);
        }
        const heading = document(`refs/tags/${headingTag}`).get(key);
        if (!heading) throw new InvalidSectionOverrideError(`Heading tag ${headingTag} must publish a usable release heading for ${key}.`);
        restored = withOwnTagHeading(key, body, heading);
      }
      const redundant = samePublishedCopy(block, restored);
      const receipt: PublishedSectionOverride = { version: key, tag, redundant, ...(headingTag && { headingTag }) };
      receipts.push(receipt);
      if (moves) {
        // The restored candidate participates in the same ranking that found
        // the latest usable copy, so there is always a baseline.
        const bodyRedundant = redundant || (headingTag !== undefined && samePublishedCopy(block, body));
        active.set(key, { before: block!, restored, moves, bodyRedundant, receipt });
      }
      selected.set(key, restored);
    } else if (block !== undefined) selected.set(key, block);
  }
  if (additive.length) {
    assertAdditiveRestoreEligible(additive, [
      ...publication(),
      ...[...selected.values()].map(block => block.markdown),
      ...[...base].filter(([key]) => key !== undefined && !selected.has(key)).map(([, block]) => block.markdown),
      // A relocation can bring a definition across from its pre-override block.
      ...[...active.values()].map(({ before }) => before.markdown),
    ]);
    for (const { receipt, current, source, plan } of additive) {
      const { version } = receipt;
      const { markdown, missing } = applyAdditiveRestore(version, current.markdown, plan);
      receipt.restoredEntryCount = missing.length;
      receipt.redundant = missing.length === 0;
      if (missing.length) {
        const inserted = missing.map(entry => publicationEntry(entry, source.publicationEvidence[0]));
        selected.set(version, withPublishedMarkdown(current, markdown, inserted));
      }
      if (plan.sourceEntries.length) additiveEntries.set(version, plan.sourceEntries);
    }
  }
  const corrected = new Map<string, { entries: RelocationEntry[]; evidence: PublicationEvidence[] }>();
  for (const [sourceKey, source] of active) {
    const ownName = shortTag(windows.get(sourceKey)!.releaseTag!);
    const restored = readRelocationEntries(source.restored.markdown);
    const displaced = displacedEntries(readRelocationEntries(source.before.markdown), restored);
    for (const entry of displaced.keys()) {
      if (!source.moves.has(entry)) throw missingRelocationTarget(sourceKey, entry);
    }
    const receipt: PublishedSectionRelocation[] = [];
    for (const [entry, targetTag] of source.moves) {
      const targetVersion = normalizeReleaseKey(targetTag);
      const target = selected.get(targetVersion)!;
      const releaseTag = windows.get(targetVersion)?.releaseTag;
      const windowTag = releaseTag && shortTag(releaseTag);
      if (!windowTag || !line.has(windowTag) || !descends(windowTag, ownName) || !sameReleaseTag(windowTag, targetTag)) {
        throw missingRelocationTarget(sourceKey, entry, targetTag);
      }
      const published = document(`refs/tags/${targetTag}`).get(targetVersion);
      if (!published || !usable(published)) {
        throw missingRelocationTarget(sourceKey, entry, targetTag);
      }
      const pending = corrected.get(targetVersion) ?? { entries: [], evidence: [] };
      const identicalText = [...readRelocationEntries(target.markdown), ...pending.entries]
        .filter(candidate => publicationEntryText(candidate) === entry);
      const original = displaced.get(entry);
      const alreadyPresent = original
        ? identicalText.find(candidate => publicationEntryFingerprint(candidate) === publicationEntryFingerprint(original))
        : source.bodyRedundant ? identicalText[0] : undefined;
      if (!original && !alreadyPresent) {
        throw relocationConflict(sourceKey, entry, "the declared entry is absent from the displaced entries");
      }
      if (!alreadyPresent) {
        if (identicalText.length) throw relocationConflict(targetVersion, entry, "the existing entry resolves to different Markdown definitions");
        pending.entries.push(original!);
        pending.evidence.push(publicationEntry(original!, source.before.publicationEvidence[0]));
        corrected.set(targetVersion, pending);
      }
      const evidence = relocations.get(targetVersion) ?? [];
      evidence.push(alreadyPresent ?? original!);
      relocations.set(targetVersion, evidence);
      receipt.push({ markdown: (original ?? alreadyPresent!).markdown, targetVersion, targetTag,
        targetHeading: target.heading, action: alreadyPresent ? "already_present" : "relocated" });
    }
    source.receipt.restoredHeading = { previous: source.before.heading, restored: source.restored.heading };
    source.receipt.displacedEntries = receipt;
  }
  for (const [key, { entries, evidence }] of corrected) {
    const block = selected.get(key)!;
    const markdown = appendPublishedCorrections(block.markdown, entries);
    selected.set(key, withPublishedMarkdown(block, markdown, evidence));
  }
  for (const { receipt: { version }, plan: { missing } } of additive) {
    if (!missing.length) continue;
    const { markdown } = selected.get(version)!;
    const visible = dependencyUpdates ? markdown : withoutPublishedDependencyNotes(markdown);
    assertNoNewAdditiveDuplicates(version, visible, missing, base.get(version)?.markdown ?? "");
  }
  return selected;
}

/** Keep an inserted bullet and its definitions with the tag that published it. */
function publicationEntry(entry: RelocationEntry, source: PublicationEvidence): PublicationEvidence {
  return { ...source, markdown: [entry.markdown, ...entry.definitions].join("\n\n") };
}

/** Reindex links after inserting published Markdown while retaining each source's publication evidence. */
function withPublishedMarkdown(block: PublishedChangelogBlock, markdown: string, inserted: readonly PublicationEvidence[]): PublishedChangelogBlock {
  return { ...block, markdown, publicationEvidence: [...block.publicationEvidence, ...inserted],
    referenceTargets: releaseReferenceTargets(markdown, [{ index: 0, end: markdown.length }]).get(0) };
}

/** Track heading boundaries and whether the subsection body consists only of lists. */
type PublishedSubsection = { path: readonly string[]; heading: string; end: number; subtreeEnd: number; listsOnly: boolean };

/** Read the sequence of top-level subsection headings, including nested heading paths. */
function publishedSubsections(markdown: string): PublishedSubsection[] {
  const { blocks, shift } = parseMarkdownBlocks(markdown);
  const groups: PublishedSubsection[] = [{ path: [], heading: "", end: markdown.length, subtreeEnd: markdown.length, listsOnly: true }];
  const parents: { depth: number; group: PublishedSubsection }[] = [];
  const occurrences = new Map<string, number>();
  for (const node of blocks) {
    if (node.type !== "heading" || node.depth < 3) {
      if (node.type !== "list" && !(node === blocks[0] && node.type === "heading" && node.depth === 2)) {
        groups.at(-1)!.listsOnly = false;
      }
      continue;
    }
    const { start, end } = node.position!;
    const index = start.offset! + shift - start.column + 1;
    const heading = markdown.slice(index, end.offset! + shift);
    while (parents.length && parents.at(-1)!.depth >= node.depth) parents.pop()!.group.subtreeEnd = index;
    const label = atxHeadingText(heading.trimStart().replace(/^#+/u, ""));
    const ancestry = parents.at(-1)?.group.path ?? [];
    const key = JSON.stringify([...ancestry, `${node.depth}:${label}`]);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const group = { path: [...ancestry, `${node.depth}:${occurrence}:${label}`], heading,
      end: markdown.length, subtreeEnd: markdown.length, listsOnly: true };
    groups.at(-1)!.end = index;
    groups.push(group);
    parents.push({ depth: node.depth, group });
  }
  return groups;
}

type SubsectionEntry = RelocationEntry & { path: readonly string[] };

/** Read top-level entries together with their occurrence-specific heading chain. */
function subsectionEntries(markdown: string, groups = publishedSubsections(markdown)): SubsectionEntry[] {
  let index = 0;
  return readRelocationEntries(markdown).map(entry => {
    while (entry.offset >= groups[index]!.end) index++;
    return { ...entry, path: groups[index]!.path };
  });
}

/** Compare both the original bullet identity and its published placement. */
function subsectionFingerprint(entry: SubsectionEntry): string {
  return JSON.stringify([entry.path, additiveEntryFingerprint(entry)]);
}

/** Require both documents' bullet counts at their original heading paths after the splice. */
function assertPublishedSubsections(version: string, actual: SubsectionEntry[],
  current: SubsectionEntry[], source: SubsectionEntry[]): void {
  for (const expected of [current, source]) {
    const [missing] = missingPublishedEntries(expected, actual, subsectionFingerprint);
    if (!missing) continue;
    const headings = missing.path.map(part => part.replace(/^\d+:\d+:/u, ""));
    throw relocationConflict(version, missing.markdown, `the additive restoration would lose a published occurrence at subsection path ${JSON.stringify(headings)}`);
  }
}

/** Find a terminal fence that would swallow a following heading and insert before it. */
function publishedInsertionEnd(markdown: string): number {
  const probe = markdown + separatorBeforeRelease(markdown, "\n") + "## 0.0.0\n";
  const { blocks, shift } = parseMarkdownBlocks(probe);
  const last = blocks.at(-1)!;
  if (last.type !== "code") return markdown.length;
  const start = last.position!.start;
  return start.offset! + shift - start.column + 1;
}

type AdditiveRestore = {
  receipt: PublishedSectionOverride & { restoredEntryCount: number };
  current: PublishedChangelogBlock;
  source: PublishedChangelogBlock;
  plan: ReturnType<typeof additiveRestoreEntries>;
};

/** Walk parsed Markdown nodes, including definitions inside list items and quotes. */
function* publishedMarkdownNodes(blocks: readonly RootContent[]): Generator<RootContent> {
  const stack = [...blocks].reverse();
  for (let node = stack.pop(); node; node = stack.pop()) {
    yield node;
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
    }
  }
}

/** Name the first parser-recognized definition in a publication input. */
function publishedDefinition(nodes: Iterable<RootContent>): string | undefined {
  for (const { type } of nodes) {
    if (type === "definition") return "a link reference definition";
    if (type === "footnoteDefinition") return "a footnote definition";
  }
  return undefined;
}

/** Refuse Markdown that can change reference resolution or block structure before inserting any entry. */
function assertAdditiveRestoreEligible(restores: readonly AdditiveRestore[], publication: readonly string[]): void {
  for (const markdown of new Set(publication)) {
    const definition = publishedDefinition(publishedMarkdownNodes(parseMarkdownBlocks(markdown, true).blocks));
    if (definition) {
      throw new InvalidSectionOverrideError(`Cannot restore missing entries for release ${restores[0]!.receipt.version}: the changelog contains ${definition}.`);
    }
  }
  for (const { receipt: { version }, current, source, plan } of restores) {
    const prefix = `Cannot restore missing entries for release ${version}:`;
    for (const node of publishedMarkdownNodes(parseMarkdownBlocks(current.markdown, true).blocks)) {
      if (node.type === "code") throw new InvalidSectionOverrideError(`${prefix} the target section contains a code block.`);
    }
    const { blocks, shift } = parseMarkdownBlocks(source.markdown, true);
    const missingOffsets = new Set(plan.missing.map(({ offset }) => offset));
    for (const block of blocks) {
      if (block.type !== "list") continue;
      for (const item of block.children) {
        if (!missingOffsets.has(item.position!.start.offset! + shift)) continue;
        for (const { type } of publishedMarkdownNodes([item])) {
          if (type === "html") throw new InvalidSectionOverrideError(`${prefix} a restored entry contains raw HTML.`);
          if (type === "code") throw new InvalidSectionOverrideError(`${prefix} a restored entry would add a code block to the target section.`);
          if (type === "linkReference" || type === "imageReference") {
            throw new InvalidSectionOverrideError(`${prefix} a restored entry contains a reference-style link or image.`);
          }
          if (type === "footnoteReference") {
            throw new InvalidSectionOverrideError(`${prefix} a restored entry contains a footnote reference.`);
          }
        }
      }
    }
    const definition = publishedDefinition(publishedMarkdownNodes(blocks));
    if (definition) throw new InvalidSectionOverrideError(`${prefix} the source section contains ${definition}.`);
  }
}

/** Identify missing occurrences by their original subsection and normalized Markdown. */
function additiveRestoreEntries(current: string, source: string) {
  const currentGroups = publishedSubsections(current);
  const sourceGroups = publishedSubsections(source);
  const currentEntries = subsectionEntries(current, currentGroups);
  const sourceEntries = subsectionEntries(source, sourceGroups);
  const missing = missingPublishedEntries(sourceEntries, currentEntries, subsectionFingerprint);
  return { currentGroups, sourceGroups, currentEntries, sourceEntries, missing };
}

/** Add source occurrences in subsection order while keeping every byte of the current block. */
export function restorePublishedEntries(version: string, current: string, source: string): { markdown: string; missing: RelocationEntry[] } {
  const plan = additiveRestoreEntries(current, source);
  const restored = applyAdditiveRestore(version, current, plan);
  if (plan.missing.length) assertNoNewAdditiveDuplicates(version, restored.markdown, plan.missing, "");
  return restored;
}

/** Refuse new linked-item duplicates while allowing exact occurrences already inherited from the base. */
function assertNoNewAdditiveDuplicates(version: string, markdown: string, missing: SubsectionEntry[],
  inherited: string): void {
  const byItem = new Map<string, SubsectionEntry[]>();
  for (const entry of subsectionEntries(markdown)) {
    for (const id of additiveEntryItemIds(entry)) {
      const entries = byItem.get(id) ?? [];
      entries.push(entry);
      byItem.set(id, entries);
    }
  }
  const candidates = new Set(missing.map(subsectionFingerprint));
  /** Verify inherited occurrences without certifying a changed spelling or placement. */
  const exact = (entry: SubsectionEntry): string => JSON.stringify([entry.path, relocationFingerprint(entry)]);
  let baseEntries: SubsectionEntry[] | undefined;
  for (const [id, entries] of byItem) {
    if (entries.length < 2 || !entries.some(entry => candidates.has(subsectionFingerprint(entry)))) continue;
    baseEntries ??= subsectionEntries(inherited);
    if (missingPublishedEntries(entries, baseEntries, exact).length) {
      throw relocationConflict(version, id, "the additive restoration would add a second entry for this item");
    }
  }
}

/** Group occurrences in document order by their subsection or exact match key. */
function additiveOccurrences(entries: SubsectionEntry[], keyOf: (entry: SubsectionEntry) => string): Map<string, SubsectionEntry[]> {
  const groups = new Map<string, SubsectionEntry[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  return groups;
}

/** Find retained occurrences that can anchor insertions without guessing between repeated bullets. */
function retainedAdditiveAnchors(source: SubsectionEntry[], current: SubsectionEntry[]): Map<SubsectionEntry, SubsectionEntry> {
  const candidates = additiveOccurrences(current, subsectionFingerprint);
  const occurrences = additiveOccurrences(source, subsectionFingerprint);
  const anchors = new Map<SubsectionEntry, SubsectionEntry>();
  for (const [key, entries] of occurrences) {
    const retained = candidates.get(key);
    if (retained?.length !== entries.length) continue;
    entries.forEach((entry, index) => anchors.set(entry, retained[index]!));
  }
  return anchors;
}

/** Locate each restored occurrence next to its nearest retained published neighbours. */
function additiveListTargets(current: SubsectionEntry[], source: SubsectionEntry[], missing: SubsectionEntry[]) {
  const anchors = retainedAdditiveAnchors(source, current);
  const following = new Map<SubsectionEntry, SubsectionEntry | undefined>();
  let next: SubsectionEntry | undefined;
  for (const entry of [...source].reverse()) {
    following.set(entry, next);
    next = anchors.get(entry) ?? next;
  }
  const additions = new Set(missing);
  let previous: SubsectionEntry | undefined;
  return source.flatMap(entry => {
    previous = anchors.get(entry) ?? previous;
    if (!additions.has(entry)) return [];
    const before = following.get(entry);
    if (before && (!previous || previous.offset < before.offset)) {
      return [{ entry, offset: before.offset, before: true }];
    }
    const after = previous && !before ? previous : current.at(-1)!;
    return [{ entry, offset: after.offset + after.markdown.length, before: false }];
  });
}

/** A replacement over original Markdown offsets, or an insertion when the offsets match. */
type AdditiveSplice = { start: number; end: number; markdown: string };

/** Record the exact ordered occurrences a tight replacement must produce in context. */
type TightAdditiveSplice = AdditiveSplice & { expected: string[] };

/** Index entries by their occurrence-specific heading path. */
function additiveSubsectionKey(entry: SubsectionEntry): string {
  return JSON.stringify(entry.path);
}

/** Compare exact item bytes together with their parsed structure and effective definitions. */
function exactAdditiveEntry(entry: SubsectionEntry): string {
  return JSON.stringify([entry.markdown, additiveEntryFingerprint(entry)]);
}

/** Apply non-overlapping edits while retaining the source bytes between them. */
function spliceAdditiveMarkdown(current: string, splices: AdditiveSplice[], start = 0, end = current.length): string {
  let markdown = "";
  let cursor = start;
  for (const splice of splices.sort((a, b) => a.start - b.start)) {
    markdown += current.slice(cursor, splice.start) + splice.markdown;
    cursor = splice.end;
  }
  return markdown + current.slice(cursor, end);
}

/** Match a flush-left unordered item that contains no descendant list. */
function plainAdditiveItem(entry: SubsectionEntry): boolean {
  return /^[-*+](?:[ \t\r\n]|$)/u.test(entry.markdown) &&
    ![...publishedMarkdownNodes(entry.item.children)].some(node => node.type === "list");
}

/** Plan a tight list only when the splice preserves every item and its expected rendering. */
function tightAdditiveSplices(current: string,
  { currentGroups, sourceGroups, currentEntries, sourceEntries, missing }: ReturnType<typeof additiveRestoreEntries>,
  ending: string): Map<string, TightAdditiveSplice> {
  const currentByPath = additiveOccurrences(currentEntries, additiveSubsectionKey);
  const sourceByPath = additiveOccurrences(sourceEntries, additiveSubsectionKey);
  /** Record subsections whose surrounding blocks cannot interact with a splice. */
  const listOnlyPaths = (groups: PublishedSubsection[]) => new Set(groups.filter(({ listsOnly }) => listsOnly)
    .map(({ path }) => JSON.stringify(path)));
  const currentLists = listOnlyPaths(currentGroups);
  const sourceLists = listOnlyPaths(sourceGroups);
  const splices = new Map<string, TightAdditiveSplice>();
  for (const [key, additions] of additiveOccurrences(missing, additiveSubsectionKey)) {
    const retained = currentByPath.get(key);
    if (!retained || !currentLists.has(key) || !sourceLists.has(key)) continue;
    const source = sourceByPath.get(key)!;
    if (!retained.every(plainAdditiveItem) || !source.every(plainAdditiveItem)) continue;
    const splice = tightAdditiveSplice(current, retained, source, additions, ending);
    if (splice) splices.set(key, splice);
  }
  return splices;
}

/** Check source order and list tightness before validating occurrences in the assembled release. */
function tightAdditiveSplice(current: string, retained: SubsectionEntry[], source: SubsectionEntry[],
  additions: SubsectionEntry[], ending: string): TightAdditiveSplice | undefined {
  const targets = additiveListTargets(retained, source, additions);
  if (targets.some(({ offset }, index) => index > 0 && offset < targets[index - 1]!.offset)) return undefined;
  const start = retained[0]!.offset;
  const last = retained.at(-1)!;
  const end = last.offset + last.markdown.length;
  const edits = targets.map(({ entry, offset, before }) => ({
    start: offset, end: offset, markdown: before ? entry.markdown + ending : ending + entry.markdown,
  }));
  const markdown = spliceAdditiveMarkdown(current, edits, start, end);
  const { blocks } = parseMarkdownBlocks(markdown);
  const [list] = blocks;
  if (blocks.length !== 1 || list?.type !== "list" || list.spread || list.children.some(item => item.spread)) return undefined;
  const expected = [...targets, ...retained.map(entry => ({ entry, offset: entry.offset }))]
    .sort((a, b) => a.offset - b.offset).map(({ entry }) => exactAdditiveEntry(entry));
  return { start, end, markdown, expected };
}

/** Apply the checked plan using original source slices. */
function applyAdditiveRestore(version: string, current: string,
  plan: ReturnType<typeof additiveRestoreEntries>,
): { markdown: string; missing: RelocationEntry[] } {
  const { currentEntries, sourceEntries, missing } = plan;
  if (!missing.length) return { markdown: current, missing };
  const ending = current.match(/\r\n|[\r\n]/u)?.[0] ?? "\n";
  const tight = tightAdditiveSplices(current, plan, ending);
  while (true) {
    const markdown = renderAdditiveRestore(current, plan, ending, tight);
    const actual = subsectionEntries(markdown);
    const byPath = additiveOccurrences(actual, additiveSubsectionKey);
    const count = tight.size;
    for (const [key, { expected }] of tight) {
      if (!isDeepStrictEqual(byPath.get(key)?.map(exactAdditiveEntry), expected)) tight.delete(key);
    }
    // Dropped splices take the original append layout on the next pass.
    if (tight.size !== count) continue;
    assertPublishedSubsections(version, actual, currentEntries, sourceEntries);
    return { markdown, missing };
  }
}

/** Render the legacy append plan with validated list replacements at their original offsets. */
function renderAdditiveRestore(current: string,
  { currentGroups, sourceGroups, currentEntries, sourceEntries, missing }: ReturnType<typeof additiveRestoreEntries>,
  ending: string, tight: ReadonlyMap<string, AdditiveSplice>,
): string {
  const existing = new Map(currentGroups.map(group => [JSON.stringify(group.path), group]));
  const sourceByPath = new Map(sourceGroups.map(group => [JSON.stringify(group.path), group.heading]));
  const created = new Map<string, string[]>();
  const terminal = publishedInsertionEnd(current);
  const insertions = new Map<number, Map<number, string[]>>();
  /** Group insertions at a boundary by the depth of their existing parent. */
  const partsAt = (offset: number, priority: number): string[] => {
    const boundary = Math.min(offset, terminal);
    const groups = insertions.get(boundary) ?? new Map<number, string[]>();
    insertions.set(boundary, groups);
    const parts = groups.get(priority) ?? [];
    groups.set(priority, parts);
    return parts;
  };
  /** Queue a missing subsection under its source parent and reuse it for later entries. */
  const newSubsection = (path: readonly string[]): string[] => {
    const key = JSON.stringify(path);
    const known = created.get(key);
    if (known) return known;
    const parent = path.slice(0, -1);
    const existingParent = existing.get(JSON.stringify(parent));
    const parts = existingParent ? partsAt(existingParent.subtreeEnd, parent.length) : newSubsection(parent);
    parts.push(sourceByPath.get(key)!);
    created.set(key, parts);
    return parts;
  };
  for (const entry of missing) {
    const key = JSON.stringify(entry.path);
    if (tight.has(key)) continue;
    const destination = existing.get(key);
    // At a shared boundary, finish the existing subsection before opening any new heading.
    const parts = destination ? partsAt(destination.end, Infinity) : newSubsection(entry.path);
    if (entry.markdown.startsWith(" ")) parts.push("<!-- -->");
    parts.push(entry.markdown);
  }
  // An occurrence moved to a different subsection can still supply its reference
  // definitions. Its old placement must also be restored.
  const movedCandidates = missingPublishedEntries(currentEntries, sourceEntries, subsectionFingerprint);
  const needsDefinitions = missingPublishedEntries(missing, movedCandidates, additiveEntryFingerprint);
  const definitions = new Set(markdownDefinitionBlocks(current).map(normalizeLineEndings));
  for (const definition of needsDefinitions.flatMap(entry => entry.definitions)) {
    const key = normalizeLineEndings(definition);
    if (definitions.has(key)) continue;
    definitions.add(key);
    partsAt(current.length, -1).push(definition);
  }
  const splices = [...tight.values()];
  let previousAppend = 0;
  for (const [offset, groups] of [...insertions].sort(([a], [b]) => a - b)) {
    const before = current.slice(previousAppend, offset);
    const parts = [...groups].sort(([a], [b]) => b - a).flatMap(([, entries]) => entries);
    const markdown = separatorBeforeRelease(before, ending) + parts.join(ending.repeat(2)) + ending.repeat(2);
    splices.push({ start: offset, end: offset, markdown });
    previousAppend = offset;
  }
  return spliceAdditiveMarkdown(current, splices);
}

/** Identify the source entry that would be lost if the selected override were written. */
function missingRelocationTarget(source: string, entry: string, target?: string): PublishedSectionRelocationError {
  const name = target ? ` ${JSON.stringify(target)}` : "";
  return new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_NO_TARGET",
    `No eligible published target${name} for entry displaced from ${source}: ${JSON.stringify(entry)}.`);
}

/** Fail before writing when the original occurrence cannot survive intact. */
function relocationConflict(version: string, entry: string, reason: string): PublishedSectionRelocationError {
  return new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_CONFLICT",
    `Cannot reconcile ${JSON.stringify(entry)} in release ${version}: ${reason}.`);
}

/** Append the original list items and their definitions to the reviewed target. */
function appendPublishedCorrections(markdown: string, entries: RelocationEntry[]): string {
  const ending = markdown.match(/\r\n|[\r\n]/u)?.[0] ?? "\n";
  const existingDefinitions = new Set(markdownDefinitionBlocks(markdown).map(normalizeLineEndings));
  const additions = [`### Published corrections`, ...entries.map(entry => entry.markdown)];
  for (const definition of entries.flatMap(entry => entry.definitions)) {
    const key = normalizeLineEndings(definition);
    if (existingDefinitions.has(key)) continue;
    additions.push(definition);
    existingDefinitions.add(key);
  }
  return markdown + separatorBeforeRelease(markdown, ending) + additions.join(ending.repeat(2)) + ending;
}

/** Verify the final document still resolves every corrected entry as published. */
function verifyPublishedCorrections(markdown: string, options: WriteChangelogOptions,
  version: RenderingVersion, releases: TaggedReleasePlan,
  entriesByVersion: ReadonlyMap<string, readonly RelocationEntry[]>, writingExisting: boolean,
  fingerprint: (entry: RelocationEntry) => string): void {
  if (!entriesByVersion.size) return;
  const destinations = new Set(releases.published.keys());
  if (writingExisting) {
    // When updating a source in place, keep its entries in their destinations
    // even if the caller excluded those sections from the file update.
    for (const { version, displacedEntries } of releases.overrides) {
      if (!releases.published.has(version)) continue;
      for (const move of displacedEntries ?? []) destinations.add(move.targetVersion);
    }
  }
  const blocks = changelogBlocks(markdown, version, configuredTitleEnd(markdown, options.title, version), new Set(releases.headings.keys()));
  const shadowing = new Set<string>();
  const entries = readRelocationEntries(markdown, shadowing);
  for (const [target, expected] of entriesByVersion) {
    if (!destinations.has(target)) continue; // The unscoped plan already verified hidden destinations.
    const section = blocks.find(block => block.key === target);
    if (!section) {
      throw relocationConflict(target, expected[0]!.markdown, "the destination section is missing from this file update");
    }
    const present = new Set(entries.filter(entry => entry.offset >= section.index && entry.offset < section.end)
      .map(fingerprint));
    for (const entry of expected) {
      if (!present.has(fingerprint(entry))) {
        throw relocationConflict(target, entry.markdown, "the corrected Markdown would hide the entry or change its links");
      }
      if (entry.definitions.some(definition => shadowing.has(normalizeLineEndings(definition)))) {
        throw relocationConflict(target, entry.markdown, "the entry's Markdown definition would shadow a different definition");
      }
    }
  }
}

/** A copy is usable before another section only if a following heading stays a
 * top-level heading: an open fence, HTML block or comment would hide it. */
function composable(block: { markdown: string }): boolean {
  const probe = block.markdown + separatorBeforeRelease(block.markdown, "\n");
  const { blocks, shift } = parseMarkdownBlocks(probe + "## 0.0.0\n");
  return blocks.some(node => node.type === "heading" && node.position!.start.offset! + shift === probe.length);
}

/** Select the same published bytes or fresh render for writing and checking. */
function planTaggedReleases(sections: ChangelogSection[], options: WriteChangelogOptions,
  renderingVersion: RenderingVersion, checking: boolean,
  overrides = sectionOverrides(options, renderingVersion), generated?: string, existing = ""): TaggedReleasePlan {
  let receipts: PublishedSectionOverride[] = [];
  const overrideMarkdown = new Map<string, string>();
  const relocations = new Map<string, RelocationEntry[]>();
  const additiveEntries = new Map<string, RelocationEntry[]>();
  const { releasedSections, inheritedReferences: trackInheritedReferences } = RENDERING_PROFILES[renderingVersion];
  const taggedFirst = releasedSections !== "inherited";
  const verifyTagged = taggedFirst || checking;
  const tagged = isInReleaseWindowMode(options)
    ? options.releaseWindows!.filter(window => window.releaseTag && !window.pending
      && (!window.trackerMilestone || options.statusSelection !== undefined))
    : options.dependencyUntilRef && options.version
      ? [{ heading: buildVersionHeading(options.version, options.date), releaseTag: options.dependencyUntilRef }] : [];
  const pendingDate = options.versionDateHeadingTimestamp === undefined
    ? undefined : formatPendingReleaseHeadingDate(options.versionDateHeadingTimestamp);
  // Classify by the same normalized key as changelogBlocks, including SDK
  // window whitespace. Compare the original heading bytes separately below.
  const headings = new Map(tagged.map(({ heading }) => {
    const version = releaseHeadingLabel(heading);
    const date = options.dateFromVersion ? tryCalendarDateFromVersion(version) : undefined;
    const matchesPendingDate = pendingDate === undefined || pendingDate === date;
    return [normalizeReleaseHeadingKey(heading), date && matchesPendingDate ? `## ${buildVersionHeading(version, date)}` : undefined] as const;
  }));
  const visible = limitSections(selectCandidateSections(sections, options, renderingVersion), options);
  let planned = limitSections(sections, options);
  if (overrides.size) {
    // Keep the windows eligible for published-only recovery. Add any explicitly
    // overridden section that survives the renderer's empty-window and range filters.
    const requested = new Set(planned);
    for (const section of visible) {
      if (overrides.has(normalizeReleaseHeadingKey(section.heading))) requested.add(section);
    }
    planned = sections.filter(section => requested.has(section));
  }
  const published = new Map<string, PublishedChangelogBlock>();
  const gitTagged = tagged.filter(window => !window.trackerMilestone);
  if (overrides.size && !gitTagged.length) {
    throw new InvalidSectionOverrideError("Published section overrides require release tags.");
  }
  if (options.gitCwd && gitTagged.length) {
    // A single-release export needs the same candidate line as a full export.
    const candidates = overrides.size && !isInReleaseWindowMode(options)
      ? resolveReleaseTagWindows({ cwd: options.gitCwd, includeUnreleased: false, includeOrphaned: true }) : gitTagged;
    const keys = new Set([...headings.keys(), ...candidates.map(({ heading }) => normalizeReleaseHeadingKey(heading))]);
    const path = options.changelogPath;
    // The oldest release's copy that ended its own file is last in the output
    // too, so an open fence there hides nothing.
    const terminal = new WeakSet<PublishedChangelogBlock>();
    const oldest = candidates.at(-1);
    const oldestKey = oldest && normalizeReleaseHeadingKey(oldest.heading);
    /** Read version blocks from a committed file without recomputing dates or prose. */
    const committed = (revision: string, fromTag = false): PublishedChangelogBlock[] => {
      const document = readCommittedBlocks(options.gitCwd!, revision, path, renderingVersion, options.title, keys);
      if (document === undefined) return [];
      const { markdown, blocks } = document;
      // Replace and standalone export rebuild the preamble. Only prepend
      // can carry forward an inherited section's outside definitions.
      const needOwnDefinitions = fromTag || (trackInheritedReferences && options.mode !== "prepend");
      const external = needOwnDefinitions ? externallyDefinedReleaseBlocks(markdown, blocks) : undefined;
      const indexReferences = fromTag || trackInheritedReferences;
      const targets = indexReferences && verifyTagged ? releaseReferenceTargets(markdown, blocks) : undefined;
      const lastIndex = blocks.at(-1)?.index;
      return blocks.filter(block => !external?.has(block.index)).map(block => {
        const published: PublishedChangelogBlock = {
          ...block, fromTag,
          publicationEvidence: [{ markdown: block.markdown, tag: fromTag ? shortTag(revision) : undefined, sourceKey: block.key! }],
          referenceTargets: indexReferences ? targets?.get(block.index) ?? new Map() : undefined,
        };
        if (block.index === lastIndex) terminal.add(published);
        return published;
      });
    };
    // A newer release tag records the latest published copy of an older
    // section, including a correction it shipped (#472). A section's own tag
    // records it as first shipped, and older tags with no notes can still
    // recover it from the inherited file.
    const base = new Map(committed(committedChangelogBase(options.gitCwd)).map(block => [block.key, block]));
    const newest = releasedSections === "newest-tag"
      ? newestTaggedBlocks(options.gitCwd, candidates, planned.map(({ heading }) => normalizeReleaseHeadingKey(heading)),
        revision => firstBlockByKey(committed(revision, true)),
        block => (block.key === oldestKey && terminal.has(block)) || composable(block), overrides, receipts, relocations, additiveEntries,
        () => [existing, generated ?? renderTrackerChangelog(options, undefined, renderingVersion).markdown], base, options.dependencyUpdates !== false)
      : undefined;
    if (overrides.size) {
      const requested = new Set(planned.map(({ heading }) => normalizeReleaseHeadingKey(heading)));
      receipts = receipts.filter(entry => requested.has(entry.version)
        || entry.displacedEntries?.some(move => requested.has(move.targetVersion)));
    }
    for (const { version, restoredEntryCount } of receipts) {
      const { markdown } = newest!.get(version)!;
      overrideMarkdown.set(version, restoredEntryCount !== undefined && options.dependencyUpdates === false
        ? withoutPublishedDependencyNotes(markdown) : markdown);
    }
    const taggedByKey = new Map(gitTagged.map(window => [normalizeReleaseHeadingKey(window.heading), window]));
    for (const { heading } of planned) {
      const key = normalizeReleaseHeadingKey(heading);
      const tag = taggedByKey.get(key);
      if (!tag) continue;
      const taggedBlock = () => committed(tag.releaseTag!, true).find(block => block.key === key);
      const block = taggedFirst
        ? (newest ? newest.get(key) : taggedBlock()) ?? base.get(key)
        : base.get(key) ?? taggedBlock();
      if (block) published.set(key, block);
    }
  }
  const omittedKeys = new Set<string>();
  if (!verifyTagged) headings.clear();
  if (headings.size) {
    const rendered = new Set(visible
      .map(section => normalizeReleaseHeadingKey(section.heading)));
    for (const { heading } of planned) {
      const key = normalizeReleaseHeadingKey(heading);
      if (headings.has(key) && !rendered.has(key) && !published.has(key)) omittedKeys.add(key);
    }
  }
  return { published, headings, omittedKeys, overrides: receipts, overrideMarkdown, relocations, additiveEntries };
}

/** Render a standalone export with the same published release bytes as a file write. */
export function createChangelogExport(options: GenerateChangelogOptions): GeneratedChangelog {
  return exportPublishedSections(options, renderTrackerChangelog(options));
}

/** Merge a fresh projection with its selected tagged sections for standalone output. */
function exportPublishedSections(options: GenerateChangelogOptions, generated: GeneratedChangelog,
  overrides?: ReadonlyMap<string, PublishedSectionSource>, checking = false): GeneratedChangelog {
  const planned = planChangelogMerge(undefined, generated, options, RENDERING_VERSION, checking, overrides);
  return { ...generated, markdown: planned.markdown,
    ...(planned.warnings && { warnings: planned.warnings }),
    ...(planned.publishedSectionOverrides && { publishedSectionOverrides: planned.publishedSectionOverrides }),
    ...(planned.publishedSectionOmittedItems && { publishedSectionOmittedItems: planned.publishedSectionOmittedItems }) };
}

/** Confirm the intended rendered releases survived the plan, including when
 * the configured title or release Markdown hid a heading in the fresh render. */
function verifyGeneratedReleaseHeadings(markdown: string, sections: ChangelogSection[],
  options: WriteChangelogOptions, version: RenderingVersion): void {
  const visible = limitSections(selectCandidateSections(sections, options, version), options);
  if (!visible.length) return;
  const planned = new Map(visible.map(section => [normalizeReleaseHeadingKey(atxHeadingText(section.heading)), section.heading]));
  verifyReleaseHeadingKeys(markdown, planned, options.title, version);
}

/** Match planned releases only against real release boundaries outside the title. */
function verifyReleaseHeadingKeys(markdown: string, planned: ReadonlyMap<string, string>,
  title: string | undefined, version: RenderingVersion): void {
  const blocks = changelogBlocks(markdown, version, configuredTitleEnd(markdown, title, version), new Set(planned.keys()));
  const emitted = new Set(blocks.map(block => block.key));
  for (const [key, heading] of planned) {
    if (!emitted.has(key)) throw hiddenReleaseHeading(heading);
  }
}

/** Refuse a plan that would hide a generated or retained release heading. */
function hiddenReleaseHeading(heading: string): Error {
  return new Error(`Cannot update changelog: planned release ${JSON.stringify(heading)} is not a top-level Markdown heading in the output.`);
}

/** Find the prepared section in full-history and single-release generation. */
function pendingChangelogHeading(options: WriteChangelogOptions): string | undefined {
  return preparedReleaseHeading(options.releaseWindows)
    ?? (options.pendingRelease && options.version ? buildVersionHeading(options.version, options.date) : undefined);
}

/** Apply the ordinary file check's pending-only allowance to a proposed merge. */
function acceptedPendingDrift(existing: string | undefined, merged: MergeChangelogResult, options: WriteChangelogOptions, renderingVersion: RenderingVersion) {
  const mode = options.mode ?? "replace";
  const heading = preparedReleaseHeading(options.releaseWindows);
  const markerOnlyHeading = isInReleaseWindowMode(options) ? undefined : pendingChangelogHeading(options);
  return comparePendingDrift(existing, merged.markdown, (markdown) =>
    withoutPendingNotes(markdown, mode, renderingVersion, heading,
      configuredTitleBounds(markdown, options.title, renderingVersion), markerOnlyHeading));
}

/** Find the file whose worktree document supplies the staged merge baseline. */
function stagedChangelogSource(options: WriteChangelogOptions, output: string): string | undefined {
  if ((options.limit ?? 0) > 0 || options.sinceVersion?.trim()) return undefined;
  const source = options.changelogPath && resolve(options.gitCwd ?? process.cwd(), options.changelogPath);
  const tagged = options.releaseWindows?.some(window => window.releaseTag && !window.pending && !window.trackerMilestone);
  return tagged && source && relative(physicalChangelogPath(source), physicalChangelogPath(output)) !== "" ? source : undefined;
}

/** Read the destination and resolve the staged or in-place baseline for a write. */
function readChangelogBaseline(options: WriteChangelogOptions, output: string) {
  const destination = readChangelogFile(output, options.output ?? output);
  const source = stagedChangelogSource(options, output);
  return { destination, source, ...splitChangelogBom(source ? readChangelogFile(source, options.historyPath, true) : destination) };
}

/** Test whether normal regeneration can produce the expected check output. */
export function regenerationClearsCheck(existing: string, expected: string, options: WriteChangelogOptions): boolean {
  const generated = renderTrackerChangelog(options);
  const source = stagedChangelogSource(options, resolve(options.output ?? "CHANGELOG.md"));
  const { bom, markdown } = splitChangelogBom(source ? readChangelogFile(source, options.historyPath, true) : existing);
  let write: MergeChangelogResult;
  try {
    write = planChangelogMerge(markdown, generated, options, RENDERING_VERSION, false);
  } catch (error) {
    if (error instanceof PublishedSectionRelocationError) return false;
    throw error;
  }
  const written = write.changed ? write.markdown : markdown!;
  if (options.mode !== "prepend") return bom + written === expected;
  const checked = planChangelogMerge(written, generated, options, RENDERING_VERSION, true);
  return !checked.changed || (!options.checkPending && acceptedPendingDrift(written, checked, options, RENDERING_VERSION) !== undefined);
}

type RenderedNotes = {
  bullets: Map<string, Set<string>>;
  /** The entries behind each bullet's reference set. */
  written: Map<ReadonlySet<string>, Set<PmItem>>;
};

/** Record the exact bullet and references emitted for each tracker entry. */
function recordRenderedNote(notes: RenderedNotes, source: ChangelogClaimSource): void {
  if (source.kind !== "item") return;
  const declaration = (source.items[0] as DeliveryEntry).late_declared_release;
  const bullet = declaration === undefined ? source.claim
    : source.claim.slice(0, -formatLateReleaseMarker(toSingleLine(declaration)).length);
  const references = notes.bullets.get(bullet) ?? new Set<string>();
  const written = notes.written.get(references) ?? new Set<PmItem>();
  for (const item of source.items) {
    if (!item.id) continue;
    for (const ref of itemReferences(item)) references.add(ref);
    written.add(item);
  }
  notes.written.set(references, written);
  notes.bullets.set(bullet, references);
  notes.bullets.set(source.claim, references);
}

/** Use render provenance at a release list entry's opening line. Historic
 * bullets without a matching render still use their own Markdown references. */
function renderedNoteReferences(markdown: string, { bullets }: RenderedNotes) {
  return (entry: ListItem, shift: number): Set<string> | undefined => {
    const start = entry.position!.start.offset! + shift;
    const line = markdown.slice(start, entry.position!.end.offset! + shift).split(/\r\n?|\n/u, 1)[0]!;
    const exact = bullets.get(line);
    if (exact) return exact;
    const marker = lateReleaseMarker(markdown, entry, shift);
    return marker && bullets.get(line.slice(0, marker.start - start));
  };
}

/** Index eligible release bullets by item identity, with the document's own reference definitions. */
function changelogItemReferences(markdown: string, options: GenerateChangelogOptions, renderingVersion: RenderingVersion,
  readSections: ReleaseBlockReader, sectionKeys?: ReadonlySet<string>, excludedKey?: string, notes?: RenderedNotes,
  onEntry?: (references: ReadonlySet<string>, note: { text: string; source: string }) => void): Set<string> {
  const blocks = readSections(markdown)
    .filter(block => block.key && block.key !== excludedKey && (!sectionKeys || sectionKeys.has(block.key)));
  const rendered = notes && renderedNoteReferences(markdown, notes);
  return new Set([...emittedItemReferences(markdown, blocks, labelLookup(options, renderingVersion), undefined, false, rendered, onEntry)
    .values()].flatMap(set => [...set]));
}

/** Keep the records that reach the highest score. */
function strongestRecords(records: PmItem[], score: (record: PmItem) => number): PmItem[] {
  const best = Math.max(...records.map(score));
  return records.filter(record => score(record) === best);
}

/** Resolve the records a note stands for. Records can share an id or an issue
 * link, so each result lists the candidates that match the note best. Records
 * that also share their titles have the same note, and the first one stands for them. */
function noteRecordLookup(items: readonly PmItem[], notes: RenderedNotes, options: GenerateChangelogOptions, version: RenderingVersion) {
  /** The titles a note can carry: the tracker title and the one its section renders. */
  const titles = (item: PmItem): string[] => [toSingleLine(item.title), resolveEntryTitle(projectFixedEntryTitle(item, options), options, version)];
  /** Everything that a reader can tell apart in the notes of two records. */
  const identity = (item: PmItem): string => JSON.stringify([itemReferences(item), titles(item)]);
  const records = new Map<string, PmItem>();
  for (const item of [...items].sort((a, b) => Number(isDoneStatus(b, options)) - Number(isDoneStatus(a, options)))) {
    const key = identity(item);
    if (!records.has(key)) records.set(key, item);
  }
  const byReference = new Map<string, PmItem[]>();
  for (const record of records.values()) {
    for (const ref of itemReferences(record)) {
      const named = byReference.get(ref);
      if (named) named.push(record);
      else byReference.set(ref, [record]);
    }
  }
  /** Resolve each reference to the records that share the most references with the note. */
  function fromReferences(references: Iterable<string>): PmItem[][] {
    const named = [...references].flatMap(ref => byReference.has(ref) ? [byReference.get(ref)!] : []);
    const matches = new Map<PmItem, number>();
    for (const record of named.flat()) matches.set(record, (matches.get(record) ?? 0) + 1);
    return named.map(group => strongestRecords(group, record => matches.get(record)!));
  }
  /** Narrow candidates to the longest title that the note starts with. Markup and extra spaces do not count, because
   * they can differ for the same title. Titles that differ in nothing else stay ambiguous. */
  function fromTitle(candidates: PmItem[], note: string): PmItem[] {
    const plain = (text: string): string => text.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/[\\`*_~#]/gu, "").replace(/\s+/gu, " ").trim();
    const text = plain(note);
    return strongestRecords(candidates, record => Math.max(...titles(record).map(plain).map(title => text.startsWith(title) ? title.length : 0)));
  }
  /** Find the record behind a rendered entry. The entry of a linked pair lacks the delivery's own links but keeps its other fields. */
  function fromEntry(entry: PmItem): PmItem[] {
    const record = records.get(identity(entry));
    return record ? [record] : strongestRecords([...records.values()].filter(({ id }) => id === entry.id),
      candidate => Object.entries(candidate).filter(([field, value]) => Reflect.get(entry, field) === value).length);
  }
  /** Prefer the entries the renderer wrote over the references in the text. */
  const fromNote = (references: ReadonlySet<string>): PmItem[][] => {
    const written = notes.written.get(references);
    return written ? [...written].map(fromEntry) : fromReferences(references);
  };
  return { fromEntry, fromNote, fromTitle };
}

/** The records that a document lists. */
interface ListedRecords {
  /** Records that references alone identify. */
  certain: Set<PmItem>;
  /** Records that a title picks among the candidates of a shared reference. */
  titled: Set<PmItem>;
  /** Records that a note can be about, after its title has narrowed the candidates. */
  possible: Set<PmItem>;
  /** The candidates of each note that references alone do not identify, by its source. Copies count once if their title names one record. */
  shared: Map<string, PmItem[][]>;
}

/** Read the records behind the notes of a document. */
function listedRecordReader(notes: RenderedNotes, options: GenerateChangelogOptions, version: RenderingVersion) {
  let lookup: ReturnType<typeof noteRecordLookup> | undefined;
  const records = () => lookup ??= noteRecordLookup(filterItemsByStatus(options, version).filter(item => item.id), notes, options, version);
  /** Collect the records of every note in the chosen sections. */
  const read = (document: string, readSections: ReleaseBlockReader, sectionKeys?: ReadonlySet<string>, excludedKey?: string): ListedRecords => {
    const listed: ListedRecords = { certain: new Set(), titled: new Set(), possible: new Set(), shared: new Map() };
    changelogItemReferences(document, options, version, readSections, sectionKeys, excludedKey, notes, (references, note) => {
      const groups = records().fromNote(references);
      for (const group of groups) if (group.length === 1) listed.certain.add(group[0]!);
      const shared = groups.filter(group => group.length > 1);
      if (!shared.length) return;
      const titled = shared.map(group => records().fromTitle(group, note.text));
      const named = titled.every(group => group.length === 1);
      listed.shared.set(note.source.trimEnd() + (named ? "" : "\n" + listed.shared.size), shared);
      for (const group of titled) {
        for (const record of group) listed.possible.add(record);
        if (group.length === 1) listed.titled.add(group[0]!);
      }
    });
    return listed;
  };
  return { read, fromEntry: (entry: PmItem) => records().fromEntry(entry) };
}

/** Find the closed records whose notes are gone from the later document. `standing` holds the notes to protect
 * and `before` every note that stood beside them. Two rules apply. A record that its references or title identify
 * must still be listed. And records that share a reference must keep as many notes as they had, because the text
 * of a note cannot always tell which of them it was about. */
function lostRecords(standing: ListedRecords, before: ListedRecords, after: ListedRecords, options: GenerateChangelogOptions): PmItem[] {
  const lost = [...standing.certain, ...standing.titled].filter(record => !after.certain.has(record) && !after.possible.has(record));
  /** Count the notes that can be about one of these records. */
  const count = (document: ListedRecords, group: ReadonlySet<PmItem>): number => [...document.certain].filter(record => group.has(record)).length
    + [...document.shared.values()].filter(note => note.some(records => records.some(record => group.has(record)))).length;
  for (const group of [...standing.shared.values()].flat()) {
    const closed = new Set(group.filter(record => isDoneStatus(record, options)));
    if (count(after, closed) >= Math.min(count(before, closed), closed.size)) continue;
    const missing = [...closed].filter(record => !after.certain.has(record) && !after.titled.has(record));
    lost.push(...missing.length ? missing : closed);
  }
  return lost.filter(record => isDoneStatus(record, options));
}

/** Whether a document lists any record at all. */
const listsRecords = ({ certain, shared }: ListedRecords): boolean => certain.size > 0 || shared.size > 0;

/** Prepend keeps the sections that already stand, so a record it does not add
 * to one of them is no loss. A note that stood before and disappears is. */
function verifyReleasedEntries(sources: readonly (string | undefined)[], { read }: ReturnType<typeof listedRecordReader>, markdown: string,
  options: WriteChangelogOptions, { readSections }: ReturnType<typeof planChangelogMerge>): void {
  const standing = [...new Set(sources)].filter(source => source !== undefined).map(source =>
    read(options.dependencyUpdates === false ? withoutPublishedDependencyNotes(source) : source, readSections, undefined, UNRELEASED_HEADING_KEY));
  if (!standing.some(listsRecords)) return;
  const after = read(markdown, readSections);
  const missing = standing.flatMap(notes => lostRecords(notes, notes, after, options)).map(record => record.id!);
  assertNoReleasedOmissions([...new Set(missing)]);
}

/** Protect eligible closed items from disappearing during a release cut.
 * A note that stood in Unreleased in any document the command treats as its
 * own state (the merge baseline, the destination, and the changelog at HEAD
 * and at the inherited branch base) must still stand in the document the
 * command leaves behind (the written output, or the checked file) under its
 * pending, prepared or tag-published section. Only the renderer's own
 * selection can lose a note; an item excluded on purpose is not one. */
function verifyUnreleasedEntries(baseline: { markdown: string | undefined; destination: string | undefined },
  sections: ChangelogSection[], merged: ReturnType<typeof planChangelogMerge>, options: WriteChangelogOptions,
  renderingVersion: RenderingVersion, checkedMarkdown: string | undefined, { read, fromEntry }: ReturnType<typeof listedRecordReader>,
): void {
  const heading = pendingChangelogHeading(options);
  if (!heading) return;
  const pendingKeys = new Set([UNRELEASED_HEADING_KEY]);
  const listed = (document: string, keys: ReadonlySet<string>) => read(document, releaseBlockReader(options.title, renderingVersion, keys), keys);
  const sources = new Set([baseline.markdown, baseline.destination].filter((source): source is string => source !== undefined));
  if (options.gitCwd && options.changelogPath) {
    for (const ref of new Set(["HEAD", committedChangelogBase(options.gitCwd)])) {
      const committed = readCommittedChangelog(options.gitCwd, ref, options.changelogPath);
      if (committed !== undefined) sources.add(committed);
    }
  }
  const pending = [...sources].map(source => listed(source, pendingKeys));
  if (!pending.some(listsRecords)) return;
  const retainedKeys = new Set([...pendingKeys, normalizeReleaseHeadingKey(heading), ...merged.published?.keys() ?? []]);
  if (merged.retainedBlocks?.size) {
    const titleEnd = configuredTitleEnd(merged.markdown, options.title, renderingVersion);
    for (const block of retainedPublicationSections(changelogBlocks(merged.markdown, renderingVersion, titleEnd), merged)) {
      if (block.key) retainedKeys.add(block.key);
    }
  }
  const before = [...sources].map(source => listed(source, retainedKeys));
  const lost = new Set([merged.markdown, checkedMarkdown].filter(document => document !== undefined).flatMap(document => {
    const after = listed(document, retainedKeys);
    return pending.flatMap((notes, index) => lostRecords(notes, before[index]!, after, options));
  }));
  if (!lost.size) return;
  const byStatus = filterItemsByStatus(options, renderingVersion);
  // A tag-derived lower bound still permits recovery of a previously pending close.
  const bounds = { since: options.admitLateBacklog ? undefined : options.since, until: options.until };
  const eligible = isInReleaseWindowMode(options) || (bounds.since === undefined && bounds.until === undefined)
    ? byStatus : filterItemsByTime(byStatus, bounds, options.lateRecordedClosures);
  const scopedOut = new Set<PmItem>();
  if (options.limit || options.sinceVersion) {
    const candidates = selectCandidateSections(sections, options, renderingVersion);
    const visible = new Set(limitSections(candidates, options));
    const excludedHeadings = new Set(candidates.filter(section => !visible.has(section)).map(section => section.heading));
    for (const section of sourceReleaseSections(options)) {
      if (excludedHeadings.has(section.heading)) for (const item of section.items) scopedOut.add(item);
    }
  }
  const missing = new Set<string>();
  for (const item of eligible) {
    if (item.id && !scopedOut.has(item) && isDoneStatus(item, options) && fromEntry(item).some(record => lost.has(record))) missing.add(item.id);
  }
  assertNoUnreleasedOmissions([...missing], heading);
}

/** Update Unreleased and insert new releases while preserving published blocks.
 * File checks verify selected tagged sections against fresh renders. Prepend
 * checks also compare selected note bodies without tag evidence. */
export function writeChangelog(options: WriteChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): WriteChangelogResult {
  assertOmissionCheckApplicable(options, renderingVersion === RENDERING_VERSION);
  const output = resolve(options.output ?? "CHANGELOG.md");
  const notes: RenderedNotes = { bullets: new Map(), written: new Map() };
  const generated = renderTrackerChangelog(options, options.mode === "prepend" ? claim => recordRenderedNote(notes, claim) : undefined, renderingVersion);
  const { destination, source, bom, markdown: existing } = readChangelogBaseline(options, output);
  const checking = Boolean(options.check || options.checkPending);
  const currentFile = RENDERING_PROFILES[renderingVersion].metadataFirst && existing !== undefined;
  const merged = planChangelogMerge(existing, generated, options, renderingVersion, checking);
  assertNoChangelogOmissions(options, merged.warnings, merged.publishedSectionOmittedItems);
  const content = currentFile && !merged.changed ? existing : merged.markdown;
  const markdown = bom + content;
  const changed = source ? destination === undefined || !sameChangelogText(destination, markdown) || Boolean(merged.referenceDrift) : merged.changed;
  const action = source
    ? destination === undefined ? "created" : changed ? (options.mode === "prepend" ? "inserted" : "replaced") : "unchanged"
    : merged.action;
  const pendingOnly = options.check && !options.checkPending && changed && !merged.referenceDrift
    && acceptedPendingDrift(splitChangelogBom(destination).markdown, merged, options, renderingVersion);
  const records = listedRecordReader(notes, options, renderingVersion);
  verifyUnreleasedEntries({ markdown: existing, destination }, generated.sections, merged, options, renderingVersion,
    pendingOnly && !options.checkPreview ? destination : undefined, records);
  if (options.mode === "prepend") {
    verifyReleasedEntries([existing, splitChangelogBom(destination).markdown], records, content, options, merged);
  }
  options.validateMarkdown?.(markdown);
  if (!checking && !options.checkPreview) {
    writeCommandFile(output, markdown, "--output", { displayPath: options.output ?? "CHANGELOG.md" });
  }

  return {
    output,
    markdown,
    action,
    changed: changed && !pendingOnly,
    ...(merged.warnings && { warnings: merged.warnings }),
    ...(merged.publishedSectionOverrides && { publishedSectionOverrides: merged.publishedSectionOverrides }),
    ...(merged.publishedSectionOmittedItems && { publishedSectionOmittedItems: merged.publishedSectionOmittedItems }),
    ...(merged.referenceDrift && { referenceDrift: merged.referenceDrift }),
    ...(merged.warnings && { warnings: merged.warnings }),
    ...(pendingOnly ? { classification: "pending_only" } as const : {}),
    ...(pendingOnly && pendingOnly.preparedChanged ? {
      message: isInReleaseWindowMode(options)
        ? `Drift classification: pending_only. Ignored pending notes for untagged version ${releaseHeadingLabel(pendingChangelogHeading(options)!)}.`
        : `Drift classification: pending_only. Ignored late release markers for untagged version ${releaseHeadingLabel(pendingChangelogHeading(options)!)}.`,
    } : {}),
    itemCount: generated.itemCount,
    excludedNonChangeCount: generated.excludedNonChangeCount,
    bytes: Buffer.byteLength(markdown, "utf-8"),
  };
}

/** Parse caller-supplied pm JSON, preserving receipt-free intentional subsets.
 * Envelopes with explicit read metadata are inspected by the public SDK before
 * their items can reach generation. Defaults adapt missing legacy proof fields
 * solely for this explicit-signal inspection; they do not certify the document
 * as the whole workspace. Caller status/date selection is outside this policy.
 * Bare arrays and receipt-free `{ items }` documents remain caller-owned subsets.
 * @throws {IncompleteListAllError} when supplied receipts cannot prove intact delivery. */
export function parsePmItemsJson(raw: string): PmItem[] {
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) return parsed as PmItem[];
  if (isRecord(parsed) && Array.isArray(parsed.items)) {
    const receiptKeys = [
      "count", "total", "has_more", "next_cursor", "truncated", "applied_limit",
      "completeness", "projection", "omission_receipt", "read_output",
      "output_budget_truncation", "output_budget_exceeded", "read_session", "complete_list",
    ];
    if (receiptKeys.some((key) => key in parsed)) {
      const callerScope = { status: "all", exclude_terminal: false, strict_read: true, no_truncate: true };
      const inspection = inspectCompleteListResult({
        count: parsed.items.length,
        total: parsed.items.length,
        has_more: false,
        next_cursor: null,
        truncated: false,
        completeness: { status: "complete", unreadable_item_count: 0, unreadable_directory_count: 0 },
        projection: { mode: "full", fields: null },
        omission_receipt: { has_omissions: false, omitted_field_group_count: 0, omitted_field_groups: [] },
        read_output: {
          contract_version: 1, command: "list", requested_dimensions: ["include", "amount", "cost"],
          within_budget: true, strings_compacted: false, rows_compacted: false, result_omitted: false,
        },
        ...parsed,
        // The SDK inspects unfiltered whole workspaces; this parser inspects
        // delivery of the caller's chosen scope, without issuing a certificate.
        filters: callerScope,
      });
      if (!inspection.ok) {
        throw new IncompleteListAllError(
          inspection.findings.map((finding) => `${finding.code}: ${finding.message}`), parsed,
        );
      }
      if ("complete_list" in parsed) {
        // The SDK re-issues certificates instead of reading a supplied one, so a
        // claimed certificate must equal the one issued for these exact rows
        // and receipts; `complete_list: false` or a contradicted claim refuses.
        let issued: unknown;
        try {
          issued = certifyCompleteListResult({ ...parsed, filters: callerScope }).complete_list;
        } catch {
          issued = undefined; // receipts that cannot be certified cannot back a claim
        }
        if (!isDeepStrictEqual(parsed.complete_list, issued)) {
          throw new IncompleteListAllError(
            ["complete_list_invalid: the supplied complete_list certificate is not the one the SDK issues for the delivered rows and receipts"], parsed,
          );
        }
      }
    }
    return parsed.items as PmItem[];
  }
  throw new Error("Expected pm JSON to be an array or an object with an items array");
}

/** Typed failure for a whole-tracker `pm list` answer whose completeness receipt
 * proves the answer is not the whole workspace. Thrown (never logged) so the
 * CLI exits non-zero instead of writing a changelog built from half the
 * history. Carries the tripped signals and the count/total split for callers
 * that render the failure themselves. */
export class IncompleteListAllError extends Error {
  /** Keep the existing failure status when reported by a host command. */
  readonly exitCode = 1;
  /** The receipt signals that tripped, one per checked flag. */
  readonly signals: readonly string[];
  /** The `count` field of the refused envelope, when it carried a number. */
  readonly count: number | undefined;
  /** The `total` field of the refused envelope, when it carried a number. */
  readonly total: number | undefined;

  constructor(signals: readonly string[], envelope?: Record<string, unknown>) {
    const count = envelope !== undefined && typeof envelope.count === "number" ? envelope.count : undefined;
    const total = envelope !== undefined && typeof envelope.total === "number" ? envelope.total : undefined;
    super(
      `pm list --all --json answer was incomplete and was refused: ${signals.join("; ")}; `
        + `count=${count ?? "unknown"} of total=${total ?? "unknown"}. `
        + "A changelog generated from a partial workspace read would silently omit entries; "
        + "make the read complete (for example raise or disable its output budget) and retry.",
    );
    this.name = "IncompleteListAllError";
    this.signals = signals;
    this.count = count;
    this.total = total;
  }
}

/** Parse a whole-tracker list through the SDK's complete-list contract.
 * Canonical hosts may omit read_output when nothing was compacted; adapt only
 * that absent receipt, leaving explicit receipts and workspace scope intact.
 * Caller-selected subsets belong to parsePmItemsJson instead. SDK finding
 * codes replace package-local diagnostics; certification now also refuses
 * filtered, non-strict, projected, duplicate-ID and session-shaped reads.
 * @throws {IncompleteListAllError} when the SDK cannot certify intact delivery.
 * @throws {SyntaxError} when the answer is not valid JSON. */
export function parseListAllItemsJson(raw: string): PmItem[] {
  const parsed = JSON.parse(raw) as unknown;
  const candidate = isRecord(parsed) ? {
    read_output: {
      contract_version: 1, command: "list", requested_dimensions: ["include", "amount", "cost"],
      within_budget: true, strings_compacted: false, rows_compacted: false, result_omitted: false,
    },
    ...parsed,
  } : parsed;
  const inspection = inspectCompleteListResult(candidate);
  if (!inspection.ok) {
    throw new IncompleteListAllError(
      inspection.findings.map((finding) => `${finding.code}: ${finding.message}`),
      isRecord(parsed) ? parsed : undefined,
    );
  }
  return certifyCompleteListResult(candidate).items;
}

/** Rebuild the whole file from generated markdown, reporting whether the result
 * differs from what was there. */
function replaceChangelog(
  existingMarkdown: string | undefined,
  generatedMarkdown: string
): MergeChangelogResult {
  const ending = existingMarkdown?.match(/\r\n|[\n\r]/u)?.[0];
  const fresh = generatedMarkdown.trimEnd() + "\n";
  const generated = ending === undefined ? fresh : fresh.replace(/\r\n|[\n\r]/gu, ending);
  const existing = existingMarkdown?.trimEnd();
  if (!existing) {
    return {
      markdown: generated,
      action: "created",
      changed: true,
    };
  }

  const changed = !sameChangelogText(generated, existing + (ending ?? "\n"));
  return {
    markdown: generated,
    action: changed ? "replaced" : "unchanged",
    changed,
  };
}

/** Resolve declared release identities to the same windows during discovery and rendering. */
export function releaseWindowPins(windows: readonly ChangelogReleaseWindow[], suppressedPendingRelease?: string): ReadonlyMap<string, string> {
  const pins = new Map<string, string>();
  for (const window of windows) {
    if (!window.releaseTag) continue;
    const key = normalizeReleaseKey(window.releaseTag);
    if (key && !pins.has(key)) pins.set(key, window.heading);
  }
  const suppressedKey = normalizeSuppressedReleaseKey(suppressedPendingRelease);
  const unreleased = windows.find(window => !window.releaseTag);
  if (suppressedKey && unreleased && !pins.has(suppressedKey)) pins.set(suppressedKey, unreleased.heading);
  return pins;
}

/** Return the explicit suppression identity, or the non-enumerable identity
 * carried by an array returned directly from `resolveReleaseTagWindows`.
 * Explicit generator input wins so copied/serialized arrays remain supported
 * through `resolveReleaseTagWindowResolution`. */
export function getSuppressedPendingRelease(options: GenerateChangelogOptions): string | undefined {
  const windows = options.releaseWindows as (ChangelogReleaseWindow[] & {
    [SUPPRESSED_PENDING_RELEASE]?: string;
  }) | undefined;
  return options.suppressedPendingRelease ?? windows?.[SUPPRESSED_PENDING_RELEASE];
}

/** True when the caller asserted the suppressing intent that produced an
 * empty `releaseWindows` list. A zero-tag repository with no pending version
 * means absent history, while suppressing a pending release with no
 * `Unreleased` window means deliberate emptiness. The latter carries either
 * the explicit `suppressedPendingRelease` field from the detailed resolution
 * or the identity on the plain resolver's returned array. Requiring that
 * signal makes deliberate emptiness reachable only on purpose: an accidental
 * empty array gets the safe single-section fallback rather than silently
 * dropping every item. */
function isDeliberateEmptySuppression(options: GenerateChangelogOptions): boolean {
  return options.releaseWindows?.length === 0
    && Boolean(getSuppressedPendingRelease(options));
}

/** True when `releaseWindows` is actively driving generation: a non-empty list
 * always does, and a deliberately empty one (see {@link isDeliberateEmptySuppression})
 * does too. An accidentally empty list — zero tags, no suppression asserted —
 * is absent history, so the single-version section fallback applies instead. */
function isInReleaseWindowMode(options: GenerateChangelogOptions): boolean {
  const windows = options.releaseWindows ?? undefined;
  return windows !== undefined
    && (windows.length > 0 || Boolean(getSuppressedPendingRelease(options)));
}

/** Select the items a single-window generation should render. Time filtering is
 * skipped entirely under `releaseWindows`, where each window does its own
 * bucketing. A deliberately empty window list (suppressed pending release
 * asserted) places nothing at all: no item can belong to a window that does
 * not exist. An accidentally empty list falls through to the single-version
 * time window, preserving the absent-history treatment exactly as the
 * pre-distinction behaviour did. */
function filterItems(options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): PmItem[] {
  if (isDeliberateEmptySuppression(options)) return [];
  const items = filterItemsByStatus(options, renderingVersion);
  if (options.releaseWindows && options.releaseWindows.length > 0) return items;

  const withinWindow = filterItemsByTime(items, {
    since: options.since,
    until: options.until,
    admitLateBacklog: options.admitLateBacklog,
  }, options.lateRecordedClosures);
  return applyItemReleaseAttribution(items, withinWindow, options);
}

/** Drop untitled, tag-excluded, and wrong-status items, then order them for
 * rendering. An empty status set means "accept every status" rather than
 * "accept none", so an explicit empty list cannot silently empty a release. */
function filterItemsByStatus(options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): PmItem[] {
  const statuses = new Set(
    (options.includeStatuses ?? defaultDoneStatuses(options)).map((status) => normalizeChangelogStatus(status, options))
  );
  const excludeTags = normalizeExcludeTags(options.excludeTags);

  return options.items
    .filter((item) => !isNonChangeClosure(item, options))
    .filter((item) => item.title)
    .filter((item) => !hasExcludedTag(item, excludeTags))
    .filter((item) => {
      return matchesStatus(item, options, statuses);
    })
    .sort((a, b) => compareItems(a, b, renderingVersion, options.lateRecordedClosures));
}

/** Keep historical eligibility frozen while explicit status filters retain precedence. */
function matchesStatus(item: PmItem, options: GenerateChangelogOptions, statuses: ReadonlySet<string>): boolean {
  if (options.includeStatuses === undefined) return isDoneStatus(item, options);
  return statuses.size === 0 || statuses.has(normalizeChangelogStatus(item.status, options));
}

/** Normalized lookup set for the opt-in `--exclude-tag` filter. Empty when the
 * option is absent, which keeps `hasExcludedTag` a no-op. */
function normalizeExcludeTags(excludeTags: string[] | undefined): Set<string> {
  const normalized = new Set<string>();
  for (const tag of excludeTags ?? []) {
    const key = tag.trim().toLowerCase();
    if (key) normalized.add(key);
  }
  return normalized;
}

/** True when an item carries any excluded tag, matched case-insensitively after
 * trimming. Returns false immediately when the option is absent. */
function hasExcludedTag(item: PmItem, excludeTags: Set<string>): boolean {
  if (excludeTags.size === 0) return false;
  // Real pm workspaces carry malformed `tags` values (a bare string instead of an
  // array), which `--section-by label` already tolerates. Treat anything that is
  // not an array as untagged rather than throwing mid-generation.
  const tags = Array.isArray(item.tags) ? item.tags : [];
  return tags.some((tag) => typeof tag === "string" && excludeTags.has(tag.trim().toLowerCase()));
}

/**
 * OPT-IN (`--respect-item-release`): apply an item's declared `release` as the
 * authority for which single version window it belongs to, mirroring what
 * `assignItemsToReleaseWindows` already does for `--all-release-tags`.
 *
 * A declared release pins the item: matching `options.version` keeps it even
 * when its timestamps fall outside the window (the tracker may have been closed
 * in a later release), and any other value drops it (the work shipped
 * elsewhere). Items without a declared release keep the plain time-window
 * result, so output is unchanged for workspaces that never set the field.
 */
function applyItemReleaseAttribution(
  statusFiltered: PmItem[],
  withinWindow: PmItem[],
  options: GenerateChangelogOptions
): PmItem[] {
  if (!options.respectItemRelease || !usesSingleVersionSection(options)) return withinWindow;

  const windowKey = options.version ? normalizeReleaseKey(options.version) : "";
  const withinWindowRefs = new Set(withinWindow);
  return statusFiltered.filter((item) => {
    if (options.lateRecordedClosures?.has(item)) return withinWindowRefs.has(item);
    const declared = getStringField(item, "release");
    if (!declared) return withinWindowRefs.has(item);
    const declaredKey = normalizeReleaseKey(declared);
    return Boolean(declaredKey) && declaredKey === windowKey;
  });
}

/** Whether `buildSections` will emit a single `## version - date` section, as
 * opposed to `releaseWindows` history or `groupBy` release/milestone grouping.
 * Release attribution only applies to that single-window shape; the grouped
 * modes key their headings off the same field and must not have items removed.
 * A non-empty window list, or a deliberately empty one (suppressed pending
 * release asserted), is window mode; an accidentally empty list is absent
 * history and falls back to the single-version section. */
function usesSingleVersionSection(options: GenerateChangelogOptions): boolean {
  if (isInReleaseWindowMode(options)) return false;
  if (options.version) return true;
  return options.groupBy !== "release" && options.groupBy !== "milestone";
}

/** Split selected items into top-level sections. Release windows win when
 * actively driving generation — a non-empty list, or a deliberately empty
 * one (suppressed pending release asserted) which yields no sections at all.
 * An accidentally empty list is absent history and falls through to the
 * single-version section, so items are preserved under `## Unreleased`. */
function buildSections(items: PmItem[], options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): ChangelogSection[] {
  if (isInReleaseWindowMode(options)) {
    return assignItemsToReleaseWindows(items, options.releaseWindows!, getSuppressedPendingRelease(options),
      options.releaseMembership, renderingVersion, options.lateRecordedClosures);
  }

  if (options.groupBy === "release" && !options.version) {
    return groupSectionsByMetadata(items, "release", "Unreleased");
  }

  if (options.groupBy === "milestone" && !options.version) {
    return groupSectionsByMetadata(items, "milestone", "Unreleased");
  }

  return [
    {
      heading: buildVersionHeading(options.version, options.date),
      items,
    },
  ];
}

/** Supply uncombined source occurrences while Git verifies each record's release membership. */
export function sourceReleaseSections(options: GenerateChangelogOptions): ChangelogSection[] {
  return buildSections(filterItems(options), options);
}

/**
 * Bucket items into release windows. Unpublished late-recorded closes go to
 * a mutable window. The remainder use declarations, then verified membership
 * corrections, then completion timestamps.
 *
 * An item naming a release that matches a window is pinned there regardless of
 * its timestamps; only the remainder is placed by time. That ordering is what
 * keeps a tracker closed long after its fix shipped in the release it actually
 * landed in, and it also stops `pm update --release` - which bumps
 * `updated_at` - from duplicating an item into a later window.
 *
 * An item declaring the release the caller SUPPRESSED
 * (`suppressedPendingRelease`, the pending version removed from the window
 * list by `pendingRelease: false`) is routed to the `Unreleased` window
 * rather than placed by time. Without this, suppressing a phantom pending
 * release could silently attribute the item to an unrelated older release
 * whose time window it happens to fall in, or drop it entirely when its
 * timestamp falls outside all windows. When no `Unreleased` window exists the
 * item falls through to time placement, preserving the caller's explicit
 * `includeUnreleased: false` opt-out.
 *
 * Every OTHER unmatched declaration — stale, misspelled, or naming a tag the
 * window list excludes — keeps its historical timestamp-based placement.
 * Routing those to `Unreleased` as well would pull real shipped work out of
 * the release its timestamps place it in, on every ordinary `--all-release-tags`
 * run, while the attribution provenance still classified the item as placed by
 * timestamp (Greptile, PR #174).
 *
 * Placement priority does not imply presentation priority: sort each completed
 * bucket so declared, verified and timestamp-placed items share one entry order.
 */
function assignItemsToReleaseWindows(
  items: PmItem[],
  windows: ChangelogReleaseWindow[],
  suppressedPendingRelease?: string,
  releaseMembership?: ReadonlyMap<string, string | null>,
  renderingVersion: RenderingVersion = RENDERING_VERSION,
  lateRecordedClosures?: ReadonlyMap<PmItem, string>,
): ChangelogSection[] {
  const buckets = new Map<string, PmItem[]>();
  for (const window of windows) buckets.set(window.heading, []);

  const releaseIndex = releaseWindowPins(windows, suppressedPendingRelease);
  const remaining: PmItem[] = [];
  for (const item of items) {
    const recorded = lateRecordedClosures?.get(item);
    if (recorded) {
      const mutable = windows.find(window => (!window.releaseTag || window.pending)
        && timestampFallsInWindow(Date.parse(recorded), { until: window.until }));
      if (mutable) buckets.get(mutable.heading)!.push(item);
      continue;
    }
    const heading = releaseIndex.get(normalizeReleaseKey(getStringField(item, "release") ?? ""));
    if (heading && recordPlacement(item, releaseMembership) === undefined) {
      buckets.get(heading)!.push(item);
      continue;
    }
    const membershipHeading = gitPlacement(item, releaseMembership);
    if (membershipHeading !== undefined) {
      if (membershipHeading !== null) {
        const bucket = buckets.get(membershipHeading);
        if (!bucket) throw new Error(`Unknown release membership window: ${membershipHeading}`);
        bucket.push(item);
      }
      continue;
    }
    remaining.push(item);
  }

  for (const window of windows) {
    const filtered = filterItemsByTime(remaining, window);
    buckets.get(window.heading)!.push(...filtered);
  }

  return windows.map((window) => ({
    heading: window.heading,
    items: buckets.get(window.heading)!.sort((a, b) => compareItems(a, b, renderingVersion, lateRecordedClosures)),
  }));
}

/** Normalized release identity of a suppressed pending release, or `""` when
 * the value is absent or blank. Shared by window placement and attribution
 * provenance so the two can never disagree about which declarations were
 * deliberately orphaned by suppression. */
function normalizeSuppressedReleaseKey(suppressed: string | undefined): string {
  return suppressed ? normalizeReleaseKey(suppressed) : "";
}

export { normalizeReleaseKey };

type DestinationReleaseMembership = WeakMap<ReadonlyMap<string, string | null>, ReadonlyMap<PmItem, string | null>>;

/** The placement of each record that the release resolver supplied. It takes precedence over a new-entry pin. */
export const destinationReleaseMembership: DestinationReleaseMembership = new WeakMap();

/** The placement that the destination or published history fixed for this record alone. */
function recordPlacement(item: PmItem, membership: GenerateChangelogOptions["releaseMembership"]): string | null | undefined {
  return membership && destinationReleaseMembership.get(membership)?.get(item);
}

/** The window that Git evidence gives a record: its own placement first, then the evidence for its id. */
function gitPlacement(item: PmItem, membership: GenerateChangelogOptions["releaseMembership"]): string | null | undefined {
  const placed = recordPlacement(item, membership);
  return placed === undefined && item.id ? membership?.get(item.id) : placed;
}

/** Convert epoch milliseconds to the whole-second granularity of release windows. */
export function toSecond(ms: number): number {
  return Math.floor(ms / 1000);
}

/** An inclusive tag cutoff covers the full second used by Git. */
export function timestampAtOrBeforeTag(value: number, tag: number): boolean {
  return toSecond(value) <= toSecond(tag);
}

/** Whether a completion timestamp falls inside a window, at the
 * whole-second granularity release-tag boundaries use. Comparing the raw
 * values pushes an item closed at 12:34:56.789 outside a window ending at
 * 12:34:56(.000), so it resurfaces under Unreleased (issue #41): an inclusive
 * `until` covers the whole boundary second, and an exclusive `since` excludes
 * the entire boundary second. */
function timestampFallsInWindow(
  value: number,
  window: { since?: string; sinceExclusive?: boolean; until?: string }
): boolean {
  const since = window.since ? Date.parse(window.since) : undefined;
  const until = window.until ? Date.parse(window.until) : NaN;
  if (since !== undefined) {
    const sinceSecond = toSecond(since);
    const valueSecond = toSecond(value);
    if (window.sinceExclusive ? valueSecond <= sinceSecond : valueSecond < sinceSecond) return false;
  }
  return Number.isNaN(until) || timestampAtOrBeforeTag(value, until);
}

/** Keep items whose completion timestamp falls inside a window. Items with no
 * usable timestamp survive only an entirely unbounded window, so an undated
 * item is never silently attributed to a release. */
function filterItemsByTime(
  items: PmItem[],
  window: { since?: string; sinceExclusive?: boolean; until?: string; admitLateBacklog?: boolean },
  lateRecordedClosures?: ReadonlyMap<PmItem, string>,
): PmItem[] {
  const entirelyUnbounded = window.since === undefined && window.until === undefined;
  // Sub-second `since` inputs (the non-exclusive `--since` flag) also admit
  // items closed earlier in that same second; release-tag boundaries are
  // always second-precision, so the millisecond tail carried no reliable
  // signal. See timestampFallsInWindow for the boundary-second contract.
  return items.filter((item) => {
    const recorded = lateRecordedClosures?.get(item);
    const timestamp = recorded ?? itemTimestamp(item);
    if (!timestamp) return entirelyUnbounded;
    const value = Date.parse(timestamp);
    if (Number.isNaN(value)) return false;
    // Unpublished backdated work can have missed an earlier release. Do not
    // lose it to the latest tag's lower bound, but honor the requested cutoff.
    return timestampFallsInWindow(value, recorded && window.admitLateBacklog ? { until: window.until } : window);
  });
}

/** Group items by their `release` or `milestone` field, collecting the unset
 * ones under a fallback heading that always sorts first. */
function groupSectionsByMetadata(
  items: PmItem[],
  field: "release" | "milestone",
  fallback: string
): ChangelogSection[] {
  const grouped = new Map<string, PmItem[]>();
  for (const item of items) {
    const key = getStringField(item, field) || fallback;
    const group = grouped.get(key) ?? [];
    group.push(item);
    grouped.set(key, group);
  }
  return Array.from(grouped.entries())
    .map(([heading, groupedItems]) => ({ heading, items: groupedItems }))
    .sort((a, b) => compareVersionHeadings(a.heading, b.heading, fallback));
}

/** Order two release headings, pinning a `fallback` heading (the unset
 * `Unreleased` bucket) ahead of every versioned release, then newest-first by
 * version. Exported for direct testing because the comparator's fallback and
 * segment-count edges are most reliably exercised up close.
 *
 * @param a - First release heading text.
 * @param b - Second release heading text.
 * @param fallback - Heading that always sorts first.
 * @returns Negative, zero, or positive per `Array.sort` convention.
 */
export function compareVersionHeadings(a: string, b: string, fallback: string): number {
  // Equality first: without it, comparing the fallback heading against itself
  // returns -1, which breaks the reflexivity `Array.sort` assumes and can
  // reorder duplicate headings unpredictably.
  if (a === b) return 0;
  if (a === fallback) return -1;
  if (b === fallback) return 1;
  return compareVersionStrings(b, a);
}

/** Order two version strings segment by segment, comparing numerically where
 * both segments are numbers so `1.10.0` sorts above `1.9.0`, and lexically
 * otherwise so prerelease suffixes still order deterministically. */
export function compareVersionStrings(a: string, b: string): number {
  const normalize = (v: string): string => v.replace(/^v/, "");
  const segmentsA = normalize(a).split(/[.-]/);
  const segmentsB = normalize(b).split(/[.-]/);
  const len = Math.max(segmentsA.length, segmentsB.length);
  for (let i = 0; i < len; i++) {
    const sa = segmentsA[i] ?? "";
    const sb = segmentsB[i] ?? "";
    const na = parseInt(sa, 10);
    const nb = parseInt(sb, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else {
      const cmp = sa.localeCompare(sb);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

/** Build the single-version section heading from explicit inputs only.
 *
 * A real release run supplies both version and date and keeps its dated
 * heading. A version without a date remains undated: consulting the wall clock
 * here would make identical inputs produce different changelogs on different
 * days and would let an untagged placeholder fabricate a dated release.
 */
function buildVersionHeading(version: string | undefined, date: string | undefined): string {
  const heading = version?.trim() || "Unreleased";
  const explicitStamp = date?.trim();
  return explicitStamp ? `${heading} - ${explicitStamp}` : heading;
}

/** True for one code unit that JavaScript's `\\s` and `String#trim` treat as
 * whitespace. Keeping this predicate outside a regular expression makes the
 * heading scanners linear even when a caller supplies a very long whitespace
 * run. */
function isWhitespaceCharacter(character: string): boolean {
  return character.trim() === "";
}

/** Return the start of the first `\\s+-\\s+` release separator, or undefined
 * when the value has no separator. The scan remembers the current whitespace
 * run rather than asking a backtracking regular expression to rediscover it at
 * every position. */
function findReleaseSeparatorStart(value: string): number | undefined {
  let whitespaceStart: number | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (isWhitespaceCharacter(character)) {
      whitespaceStart ??= index;
      continue;
    }
    if (character === "-" && whitespaceStart !== undefined && index + 1 < value.length && isWhitespaceCharacter(value[index + 1]!)) {
      return whitespaceStart;
    }
    whitespaceStart = undefined;
  }
  return undefined;
}

interface MarkdownHeadingMatch {
  index: number;
  end: number;
  heading: string;
  marker: "#" | "##";
  atx: boolean;
}

/** Bound work on a potential container opener before Micromark checks
 * each nested list marker against the remaining line for thematic breaks. */
function markdownParserOptions(source: string): MarkdownOptions {
  return {
    extensions: [{
      document: Object.fromEntries([...">*+-0123456789"].map(character => [character.charCodeAt(0), {
        /** Refuse pathological container input before testing the construct. */
        tokenize(_effects, _ok, nok) {
          const { column, offset } = this.now();
          const longLine = source.length - offset > 65_536 && !/[\r\n]/u.test(source.slice(offset, offset + 65_536));
          if (column > 256 || longLine) {
            throw new PmCliError("Cannot update changelog: Markdown container exceeds the parser work limit.", EXIT_CODE.GENERIC_FAILURE);
          }
          return nok;
        },
      }])),
    }],
  };
}

/** Blocks of one document with UTF-16 offsets into its original source. */
interface ParsedMarkdown {
  blocks: ReturnType<typeof fromMarkdown>["children"];
  shift: number;
}

/** The last document read and its blocks. The scan over the release tags asks for each large changelog twice in a row. */
let lastParsed: { markdown: string; footnotes: boolean; parsed: ParsedMarkdown } | undefined;

/** Parse CommonMark blocks, retaining UTF-16 offsets into the original source. Callers only read the blocks. */
function parseMarkdownBlocks(markdown: string, withFootnotes = false): ParsedMarkdown {
  // Text without a footnote label reads the same with and without the extension.
  const footnotes = withFootnotes && markdown.includes("[^");
  lastParsed = lastParsed?.markdown === markdown && lastParsed.footnotes === footnotes
    ? lastParsed
    : { markdown, footnotes, parsed: parseMarkdown(markdown, footnotes) };
  return lastParsed.parsed;
}

/** Parse within the work limits that keep pathological input from exhausting the process. */
function parseMarkdown(markdown: string, footnotes: boolean): ParsedMarkdown {
  // Micromark materializes events for each blank line even when no blocks
  // separate them. Bound pathological runs before allocating those events.
  for (const breaks of markdown.matchAll(/[\r\n]+/gu)) {
    if (breaks[0].length > 8192) {
      throw new PmCliError("Cannot update changelog: too many consecutive Markdown line breaks.", EXIT_CODE.GENERIC_FAILURE);
    }
  }
  // Micromark discards a leading BOM before calculating positions.
  const shift = Number(markdown.startsWith("\uFEFF"));
  const source = markdown.slice(shift);
  if (footnotes) {
    const options = markdownParserOptions(source);
    options.extensions!.push(gfmFootnote());
    options.mdastExtensions = [gfmFootnoteFromMarkdown()];
    return { blocks: fromMarkdown(source, options).children, shift };
  }
  return { blocks: fromMarkdown(source, markdownParserOptions(source)).children, shift };
}

/** Read the legacy rendering format whose boundaries were literal ATX lines,
 * even inside code. Its historical output remains reproducible for diagnostics. */
function legacyMarkdownHeadings(markdown: string, marker: "#" | "##" | "both"): MarkdownHeadingMatch[] {
  const headings: MarkdownHeadingMatch[] = [];
  for (const match of markdown.matchAll(/^(##?)([^\r\n\u2028\u2029]+)/gmu)) {
    const [line, hashes, text] = match;
    const lineMarker = hashes === "#" ? "#" : "##";
    if ((marker !== "both" && marker !== lineMarker) || text!.length < 2 || !isWhitespaceCharacter(text![0]!)) continue;
    headings.push({ index: match.index, end: match.index + line!.length,
      heading: text!.trimStart() || text!.at(-1)!, marker: lineMarker, atx: true });
  }
  return headings;
}

/** Read top-level ATX and setext headings with their original source bounds.
 * Historical profiles retain their original unindented ATX spelling. */
export function findMarkdownHeadings(markdown: string, marker: "#" | "##" | "both", renderingVersion: RenderingVersion = RENDERING_VERSION): MarkdownHeadingMatch[] {
  const { metadataFirst, modernMarkdown } = RENDERING_PROFILES[renderingVersion];
  if (!modernMarkdown) return legacyMarkdownHeadings(markdown, marker);
  const { blocks, shift } = parseMarkdownBlocks(markdown);
  const matches: MarkdownHeadingMatch[] = [];
  for (const node of blocks) {
    if (node.type !== "heading" || node.depth > 2) continue;
    const lineMarker = node.depth === 1 ? "#" : "##";
    if (marker !== "both" && marker !== lineMarker) continue;
    const { start, end } = node.position!;
    const first = node.children[0]?.position?.start;
    const last = node.children.at(-1)?.position?.end;
    const atx = start.line === end.line;
    // A setext node can start at a preceding link definition. Its first
    // phrasing node is on the heading's actual first line.
    const line = atx ? start : first!;
    const index = line.offset! + shift - line.column + 1;
    const sourceEnd = end.offset! + shift;
    let heading: string;
    if (metadataFirst) {
      heading = first && last ? markdown.slice(first.offset! + shift, last.offset! + shift).trim() : "";
    } else {
      if (!atx || start.column !== 1) continue;
      const text = markdown.slice(index + lineMarker.length, sourceEnd);
      if (text.length < 2 || !isWhitespaceCharacter(text[0]!)) continue;
      heading = text.trimStart() || text.at(-1)!;
    }
    matches.push({ index, end: sourceEnd, heading, marker: lineMarker, atx });
  }
  return matches;
}

interface ConfiguredTitleBounds {
  end: number;
  pending?: { start: number; headingEnd: number; end: number };
}

/** Exclude the caller's complete configured title from current release matching. */
function configuredTitleEnd(markdown: string, title: string | undefined, version: RenderingVersion): number {
  return configuredTitleBounds(markdown, title, version)?.end ?? 0;
}

/** Locate a configured title and any pending notes interleaved before its continuation. */
function configuredTitleBounds(markdown: string, title: string | undefined, version: RenderingVersion): ConfiguredTitleBounds | undefined {
  if (!RENDERING_PROFILES[version].metadataFirst) return undefined;
  const configured = trimMarkdownBlankLinesAtEnd(`# ${title ?? DEFAULT_TITLE}`);
  const checkout = configured.replace(/\r\n|[\n\r]/gu, markdown.match(/\r\n|[\n\r]/u)?.[0] ?? "\n");
  for (const candidate of new Set([configured, checkout])) {
    const bounds = markdown.startsWith(candidate) ? { end: candidate.length } : titleAcrossPendingNotes(markdown, candidate, version);
    if (bounds && (markdown.length === bounds.end || isLineTerminator(markdown[bounds.end]!))) return bounds;
  }
  return undefined;
}

/** Match a title split by copied definitions or by an older Unreleased block. */
function titleAcrossPendingNotes(markdown: string, title: string, version: RenderingVersion): ConfiguredTitleBounds | undefined {
  const firstLineEnd = title.search(/[\r\n]/u);
  if (firstLineEnd < 0 || !markdown.startsWith(title.slice(0, firstLineEnd))
    || !isLineTerminator(markdown.charAt(firstLineEnd))) return undefined;
  const continuation = trimMarkdownStart(title.slice(firstLineEnd), version);
  const { blocks, shift } = parseMarkdownBlocks(markdown);
  const blockEnds = new Set(blocks.map(node => node.position!.end.offset! + shift));
  const headings = findMarkdownHeadings(markdown, "both", version).filter(heading => heading.index >= firstLineEnd);
  const firstContent = blocks.slice(1).find(block => block.type !== "definition")?.position?.start.offset;
  for (const node of blocks) {
    const start = node.position!.start;
    const continuationStart = start.offset! + shift - start.column + 1;
    if (continuationStart <= firstLineEnd) continue;
    const pending = headings[0];
    const isPending = pending && pending.index < continuationStart;
    if (isPending && (pending.marker !== "##"
      || normalizeReleaseHeadingKey(pending.heading) !== UNRELEASED_HEADING_KEY
      || (headings[1] && headings[1].index < continuationStart))) continue;
    const earlier = isPending ? pending.index : continuationStart;
    if (firstContent !== undefined && firstContent + shift < earlier) continue;
    const end = continuationStart + continuation.length;
    if (!blockEnds.has(end) || !markdown.startsWith(continuation, continuationStart)) continue;
    return isPending ? { end, pending: { start: pending.index, headingEnd: pending.end, end: continuationStart } } : { end };
  }
  return undefined;
}

/** Find releases and trailing appendices. An explicit appendix heading
 * keeps its subsections after the last release is removed. Known release
 * names and version numbers identify releases after introductory headings. */
function changelogBlocks(markdown: string, version: RenderingVersion, preamblePrefix = 0, knownKeys: ReadonlySet<string | undefined> = new Set()) {
  const marker = RENDERING_PROFILES[version].metadataFirst ? "both" : "##";
  const matches = findMarkdownHeadings(markdown, marker, version)
    .filter(match => match.index >= preamblePrefix && (match.marker === "#" || match.heading !== ""));
  const firstHeading = matches.findIndex(match => match.marker === "#");
  const contentStart = preamblePrefix > 0 ? 0 : firstHeading + 1;
  const explicitAppendix = matches.findIndex((match, index) =>
    index >= contentStart && match.marker === "#" && /^appendix(?:[ \t:]|$)/iu.test(match.heading));
  const candidates = explicitAppendix < 0 ? matches : matches.slice(0, explicitAppendix);
  const firstRelease = candidates.findIndex((match, index) => {
    if (match.marker !== "##") return false;
    if (preamblePrefix === 0 || firstHeading < 0 || index < firstHeading) return true;
    const key = normalizeReleaseHeadingKey(match.heading);
    return key === UNRELEASED_HEADING_KEY || knownKeys.has(key)
      || /^\d+(?:\.\d+)*(?:[-+][\w.+-]+)?$/u.test(key);
  });
  const firstBlock = firstRelease >= 0 ? firstRelease : explicitAppendix >= 0 ? explicitAppendix : Number(preamblePrefix === 0);
  const boundaries = matches.slice(firstBlock);
  const appendix = boundaries.findIndex(match => match.marker === "#");
  const blocks = appendix < 0 ? boundaries : boundaries.slice(0, appendix + 1);
  return blocks.map((match, index) => {
    const end = blocks[index + 1]?.index ?? markdown.length;
    return {
      heading: match.heading.trim(),
      key: match.marker === "##" ? normalizeReleaseHeadingKey(match.heading) : undefined,
      index: match.index,
      headingEnd: match.end,
      end,
      markdown: markdown.slice(match.index, end),
    };
  });
}

type PublicationSection = ChangelogBlock & {
  evidence?: PublicationEvidence;
  references?: ReadonlySet<string>;
  unmatched?: Set<string>;
};

type PublicationDocument = { markdown: string; sections: PublicationSection[]; destination?: "placement" | "evidence"; committed?: boolean };

/** A standing note and the cut that supplied its evidence. Null means the heading has no release window.
 * `shared` marks a match by an issue link alone, where every note with that link names a record by its id. */
export type StandingCloseNote = { heading: string | null; provenance: "tag" | "committed" | "draft" | "destination";
  time: number; windowTime?: number; tag?: string; placement?: boolean; origin?: number; sectionKey?: string; shared?: boolean; selected?: true };

type RetainedChangelogMerge = MergeChangelogResult & { retainedBlocks?: ReadonlySet<string>; readSections?: ReleaseBlockReader };

/** Match tagged provenance only to references that survive in the writer's output. */
function writerPublicationDocuments(options: WriteChangelogOptions, destination: string | undefined,
  releaseBlocks: (markdown: string) => PublicationSection[]): PublicationDocument[] {
  const { markdown: baseline } = readChangelogBaseline(options, resolve(destination ?? options.output ?? "CHANGELOG.md"));
  const generated = renderTrackerChangelog(options);
  const merge = planChangelogMerge(baseline, generated, options, RENDERING_VERSION, Boolean(options.check || options.checkPending));
  const { markdown, published } = merge;
  const sections = releaseBlocks(markdown);
  const emitted = emittedItemReferences(markdown, sections, labelLookup(options));
  const documents: PublicationDocument[] = [];
  for (const section of sections) {
    const selected = published?.get(section.key!);
    const references = emitted.get(section.index);
    if (!selected || !references) continue;
    const unmatched = new Set(references);
    section.references = unmatched;
    for (const evidence of selected.publicationEvidence) {
      documents.push({ markdown: evidence.markdown,
        sections: [{ ...selected, evidence, index: 0, end: evidence.markdown.length, references, unmatched }] });
    }
  }
  documents.push({ markdown, sections: retainedPublicationSections(sections, merge), destination: "evidence" });
  return documents;
}

/** Separator lines added during the merge do not change a retained section. */
function retainedPublicationSections(sections: PublicationSection[], merge: RetainedChangelogMerge): PublicationSection[] {
  return sections.filter(section => merge.retainedBlocks?.has(trimMarkdownBlankLinesAtEnd(section.markdown)));
}

/** Find the latest released occurrence of each item mentioned in release
 * bullets. Tag or milestone cutoffs take precedence over a display date. */
export function publishedChangelogItems(options: WriteChangelogOptions,
  windows: readonly ChangelogReleaseWindow[] = options.releaseWindows ?? [],
  verifyTagged = false,
  reopenedItems: ReadonlySet<PmItem> = new Set(),
  { destination }: { destination?: string } = {},
): { items: ReadonlyMap<PmItem, number>; destinationItems: ReadonlyMap<PmItem, string | null>; untaggedOrigins: ReadonlyMap<PmItem, number>;
  standing: ReadonlyMap<PmItem, readonly StandingCloseNote[]>; cutTags: ReadonlyMap<PmItem, ReadonlySet<string>>; newestDate: string | undefined } {
  const items = new Map<PmItem, number>();
  const cutTags = new Map<PmItem, ReadonlySet<string>>();
  const destinationItems = new Map<PmItem, string | null>();
  const standing = new Map<PmItem, StandingCloseNote[]>();
  const untaggedOrigins = new Map<PmItem, number>();
  const path = options.changelogPath && resolve(options.gitCwd ?? process.cwd(), options.changelogPath);
  // The restoration planner can use the tag's default CHANGELOG.md even
  // when the caller supplied no local history file.
  if (!path && !verifyTagged) return { items, destinationItems, standing, untaggedOrigins, cutTags, newestDate: undefined };
  const output = path && destination && resolve(options.gitCwd ?? process.cwd(), destination);
  const existing = path && (path === output && options.historyPath === undefined
    ? readChangelogFile(path, options.output)
    : readChangelogFile(path, options.historyPath, true));
  const releases = windows.filter(window => window.releaseTag && !window.pending);
  const tagHistory = releases.some(window => !window.trackerMilestone) || options.dependencySinceRef || options.dependencyUntilRef;
  const committed = path && options.gitCwd && tagHistory ? readCommittedChangelog(options.gitCwd, "HEAD", path) : undefined;
  const sources = new Set([existing, committed].filter(markdown => markdown !== undefined));
  const pending = preparedReleaseHeading(options.releaseWindows)
    ?? (options.pendingRelease && options.version ? options.version : undefined);
  const pendingKey = pending && normalizeReleaseHeadingKey(pending);
  const cutoffs = new Map(releases.map(window => [normalizeReleaseHeadingKey(window.heading), Date.parse(window.until ?? "")]));
  const tagTimes = new Map(releases.map(window => [normalizeReleaseKey(shortTag(window.releaseTag!)), Date.parse(window.until ?? "")]));
  const keys = new Set(cutoffs.keys());
  /** Use the same released-heading policy for local history and merged output. */
  const releaseBlocks = (markdown: string): PublicationSection[] =>
    changelogBlocks(markdown, RENDERING_VERSION, configuredTitleEnd(markdown, options.title, RENDERING_VERSION), keys)
      .filter(block => block.key && block.key !== pendingKey
        && (keys.has(block.key) || /^\d+(?:\.\d+)+(?:[-+][\w.+-]+)?$/u.test(block.key)));
  const documents: PublicationDocument[] = [...sources].map(markdown => ({ markdown, sections: releaseBlocks(markdown),
    committed: markdown === committed }));
  const releaseWindowMode = isInReleaseWindowMode(options);
  const windowedPrepend = releaseWindowMode && options.mode === "prepend";
  const baseline = output && (windowedPrepend || (output !== path && (options.mode === "prepend" || preservesPublishedBlocks(options))))
    ? readChangelogBaseline(options, output) : undefined;
  const destinationMarkdown = windowedPrepend ? baseline?.markdown : baseline?.source ? undefined : baseline?.destination;
  if (destinationMarkdown !== undefined) {
    let markdown = destinationMarkdown;
    if (options.dependencyUpdates === false && destinationMarkdown.includes("Dependencies")) {
      // Which releases a windowed write selects depends on the notes this
      // evidence admits. A note the writer may strip proves nothing there.
      markdown = releaseWindowMode ? withoutPublishedDependencyNotes(destinationMarkdown)
        : filterPublishedDependencyNotes(destinationMarkdown, options, preservesPublishedBlocks(options)
          ? planTaggedReleases(buildSections([], options), options, RENDERING_VERSION, false, undefined, undefined, destinationMarkdown) : undefined);
    }
    const sections = releaseBlocks(markdown);
    if (releaseWindowMode) {
      // Attribute a proven note to its existing window before selecting releases.
      // The writer can render it there or retain the entire out-of-range block.
      documents.push({ markdown, sections: windowedPrepend ? sections : sections.filter(block => !keys.has(block.key!)),
        destination: "placement" });
    } else {
      documents.push({ markdown,
        sections: sections.filter(block => block.key !== normalizeReleaseHeadingKey(options.version ?? "")), destination: "placement" });
    }
  }
  if (verifyTagged && path) {
    // Use the writer's selection, including corrected and restored sections.
    // Preview limits do not narrow the evidence that an item already shipped.
    const history = { ...options, releaseWindows: releases, limit: undefined, sinceVersion: undefined };
    const plan = planTaggedReleases(releases.map(({ heading }) => ({ heading, items: [] })),
      history, RENDERING_VERSION, false, undefined, undefined, existing);
    for (const block of plan.published.values()) {
      for (const evidence of block.publicationEvidence) {
        const { markdown } = evidence;
        documents.push({ markdown, sections: [{ ...block, evidence, index: 0, end: markdown.length }], committed: true });
      }
    }
  } else if (verifyTagged) documents.push(...writerPublicationDocuments(options, destination, releaseBlocks));
  const dates: string[] = [];
  const references = new Map<string, number>();
  const standingReferences = new Map<string, StandingCloseNote[]>();
  const releaseHeadings = new Map(releases.map(window => [normalizeReleaseHeadingKey(window.heading), window.heading]));
  const releaseTags = new Map(releases.filter(window => !window.trackerMilestone)
    .map(window => [normalizeReleaseHeadingKey(window.heading), shortTag(window.releaseTag!)]));
  const untaggedReferences = new Map<string, number>();
  const referenceCutTags = new Map<string, Set<string>>();
  const titles = labelLookup(options);
  const undatedReferences = new Set<string>();
  /** Keep unknown publication times available for first closes only in the writer-based lookup. */
  const recordReference = (reference: string, note: StandingCloseNote): void => {
    if (!path && !Number.isFinite(note.time)) undatedReferences.add(reference);
    else references.set(reference, Math.max(references.get(reference) ?? -Infinity, note.time));
    const notes = standingReferences.get(reference) ?? [];
    notes.push(note);
    standingReferences.set(reference, notes);
  };
  // Every reference that a note can carry for the record it names by id.
  const knownRecords = new Map<string, Set<string>>();
  for (const item of options.items) {
    if (!item.id) continue;
    const own = itemReferences(item);
    for (const name of recordReferences(item.id)) knownRecords.set(name, new Set([...knownRecords.get(name) ?? [], ...own]));
  }
  const reopenedRefs = new Set([...reopenedItems].flatMap(itemReferences));
  const occurrences = reopenedRefs.size ? publishedBulletOrigins(options, path, releases, keys) : undefined;
  for (const { markdown, sections, destination: documentDestination, committed } of documents) {
    const entryRefs = new Map<number, Set<string>>();
    // An issue link stands for any record of the issue, unless its note names one of them by id.
    const openLinks = new Set<string>();
    const emitted = emittedItemReferences(markdown, sections, titles, occurrences ? entryRefs : undefined, documentDestination !== undefined,
      undefined, (refs, _note, section) => {
        for (const ref of refs) {
          if (![...refs].some(name => knownRecords.get(name)?.has(ref))) openLinks.add(`${section}\0${ref}`);
        }
      });
    for (const block of sections) {
      const sectionKey = block.key!;
      const heading = releaseHeadings.get(sectionKey) ?? null;
      const windowTime = cutoffs.get(sectionKey);
      const provenance = block.evidence?.tag ? "tag" : committed ? "committed" : documentDestination ? "destination" : "draft";
      const selected = block.evidence?.tag === undefined ? undefined : true;
      const historyTag = committed ? releaseTags.get(block.key!) : undefined;
      const placement = documentDestination === "placement";
      const findOrigin = block.evidence?.tag || !cutoffs.has(block.key!) ? occurrences : undefined;
      const date = / - (\d{4}-\d{2}-\d{2})$/u.exec(block.heading)?.[1];
      const endOfDay = Date.parse(`${date ?? ""}T23:59:59.999Z`);
      if (Number.isFinite(endOfDay)) dates.push(date!);
      const bound = block.evidence?.tag
        ? tagTimes.get(normalizeReleaseKey(block.evidence.tag))
        : windowTime;
      // Without a release clock, a date denotes a whole day. An undated
      // published entry is still evidence, but cannot prove a later occurrence.
      const committedAt = bound !== undefined && Number.isFinite(bound) ? bound
        : Number.isFinite(endOfDay) ? endOfDay : Infinity;
      const refs = [...emitted.get(block.index) ?? []].filter(ref => !block.references || block.references.has(ref));
      for (const reference of refs) {
        block.unmatched?.delete(reference);
        if (findOrigin && reopenedRefs.has(reference)) continue;
        recordReference(reference, { heading, sectionKey, provenance, time: committedAt, windowTime, tag: block.evidence?.tag ?? historyTag, placement, selected,
          shared: !knownRecords.has(reference) && !openLinks.has(`${block.index}\0${reference}`) });
      }
      if (!findOrigin || !refs.some(ref => reopenedRefs.has(ref))) continue;
      const copies = new Map<string, number>();
      for (const entry of readRelocationEntries(markdown, undefined, parseMarkdownBlocks(markdown, true).blocks)) {
        if (entry.offset < block.index || entry.offset >= block.end) continue;
        const matching = [...entryRefs.get(entry.offset) ?? []].filter(ref => reopenedRefs.has(ref) && refs.includes(ref));
        if (!matching.length) continue;
        const fingerprint = publicationEntryFingerprint(entry);
        const occurrence = (copies.get(fingerprint) ?? 0) + 1;
        copies.set(fingerprint, occurrence);
        // A tag's copy ends its own run; a local section runs up to HEAD, so
        // every tag on the line that already lists the bullet dates it.
        const origin = block.evidence?.tag
          ? findOrigin(block.evidence.sourceKey, block.evidence.tag, fingerprint, occurrence, committedAt)
          : findOrigin(block.key!, undefined, fingerprint, occurrence, Infinity);
        for (const ref of matching) {
          const cutoff = origin?.time ?? committedAt;
          const tag = origin?.tag ?? block.evidence?.tag;
          recordReference(ref, { heading, sectionKey, provenance, time: cutoff, windowTime, tag: tag ?? historyTag, placement, origin: origin?.time, selected });
          if (tag) {
            const key = `${ref}\0${cutoff}`;
            const tags = referenceCutTags.get(key) ?? new Set<string>();
            tags.add(tag);
            referenceCutTags.set(key, tags);
          }
          if (!cutoffs.has(block.key!) && origin) {
            untaggedReferences.set(ref, Math.max(untaggedReferences.get(ref) ?? -Infinity, origin.time));
          }
        }
      }
    }
  }
  for (const item of options.items) {
    if (!item.id) continue;
    const refs = itemReferences(item);
    const notes = refs.flatMap(ref => standingReferences.get(ref) ?? []);
    if (notes.length) standing.set(item, notes);
    const destinationNote = notes.find(note => note.placement);
    if (destinationNote) destinationItems.set(item, destinationNote.heading);
    const latest = !reopenedItems.has(item) && refs.some(ref => undatedReferences.has(ref))
      ? Infinity : Math.max(...refs.map(ref => references.get(ref) ?? -Infinity));
    if (latest > -Infinity) items.set(item, latest);
    const tags = refs.flatMap(ref => [...referenceCutTags.get(`${ref}\0${latest}`) ?? []]);
    if (tags.length) cutTags.set(item, new Set(tags));
    const untagged = Math.max(...refs.map(ref => untaggedReferences.get(ref) ?? -Infinity));
    if (untagged > -Infinity) untaggedOrigins.set(item, untagged);
  }
  return { items, destinationItems, standing, untaggedOrigins, cutTags, newestDate: dates.sort().at(-1) };
}

/** Find when a bullet occurrence now standing in a document was first
 * published on the release line. A tag holds the occurrence when its changelog
 * lists it in the same section; a release that publishes its own section but
 * not the occurrence ends the run, because an identical bullet printed
 * again after that removal is a new occurrence. The clock is the first tag of the
 * last run before `chainEnd` (the tag being read, or HEAD for a local file),
 * and an absent result means no tag holds the occurrence. */
function publishedBulletOrigins(options: GenerateChangelogOptions, path: string | undefined, releases: readonly ChangelogReleaseWindow[],
  keys: ReadonlySet<string>,
): (key: string, tag: string | undefined, fingerprint: string, occurrence: number, chainEnd: number) => { tag: string; time: number } | undefined {
  const cwd = options.gitCwd!;
  /** Bullet counts per section for each tag read, and whether it publishes its own section. */
  const documents = new Map<string, { fingerprints: Map<string | undefined, Map<string, number>>; own: boolean }>();
  const tagged = releases.filter(window => !window.trackerMilestone)
    .map(window => ({ tag: shortTag(window.releaseTag!), key: normalizeReleaseHeadingKey(window.heading), time: Date.parse(window.until!) }));
  const line = new Map(firstParentTags(cwd).reverse().flat().map((tag, index) => [tag, index]));
  tagged.sort((left, right) => left.time - right.time || (line.get(left.tag) ?? 0) - (line.get(right.tag) ?? 0));
  const containing = new Map<string, ReadonlySet<string>>();
  function contains(ancestor: string, descendant: string): boolean {
    if (!containing.has(ancestor)) containing.set(ancestor, tagsContaining(cwd, ancestor));
    return containing.get(ancestor)!.has(descendant);
  }

  return (key, tag, fingerprint, occurrence, chainEnd) => {
    let since: { tag: string; time: number } | undefined;
    for (const candidate of tagged) {
      if (!line.has(candidate.tag) && candidate.key !== key) continue;
      const earlier = candidate.time < chainEnd;
      if (!earlier && !(candidate.time === chainEnd && tag !== undefined
        && contains(candidate.tag, tag) && !contains(tag, candidate.tag))) continue;
      if (tag !== undefined && candidate.key !== key && !contains(candidate.tag, tag)) continue;
      if (!documents.has(candidate.tag)) {
        const document = readCommittedBlocks(cwd, `refs/tags/${candidate.tag}`, path, RENDERING_VERSION, options.title, keys);
        const fingerprints = new Map<string | undefined, Map<string, number>>();
        for (const entry of document ? readRelocationEntries(document.markdown, undefined, parseMarkdownBlocks(document.markdown, true).blocks) : []) {
          const section = document!.blocks.find(block => entry.offset >= block.index && entry.offset < block.end);
          if (!section) continue;
          const entries = fingerprints.get(section.key) ?? new Map<string, number>();
          const identity = publicationEntryFingerprint(entry);
          entries.set(identity, (entries.get(identity) ?? 0) + 1);
          fingerprints.set(section.key, entries);
        }
        const own = document?.blocks.some(block => block.key === candidate.key) ?? false;
        documents.set(candidate.tag, { fingerprints, own });
      }
      const { fingerprints, own } = documents.get(candidate.tag)!;
      if ((fingerprints.get(key)?.get(fingerprint) ?? 0) >= occurrence) since ??= candidate;
      else if (own) since = undefined;
    }
    return since;
  };
}

/** Extract generated release blocks for the legacy prepend planner. */
function extractReleaseSections(markdown: string, version: RenderingVersion, preamblePrefix: number) {
  return changelogBlocks(markdown, version, preamblePrefix).filter(section => section.key !== undefined).map(section => ({
    ...section,
    markdown: trimMarkdownEnd(section.markdown, version),
  }));
}

/** Strip closing ATX markers from an already recognized heading's contents. */
function atxHeadingText(text: string): string {
  return text.replace(/(?<=[ \t])#+[ \t]*$/u, "").trim();
}

/** Supply the missing line breaks before a new heading without editing its predecessor. */
function separatorBeforeRelease(markdown: string, ending: string): string {
  let index = markdown.length;
  let breaks = 0;
  while (index > 0 && breaks < 2) {
    const character = markdown[--index]!;
    if (!isMarkdownWhitespace(character)) break;
    if (isLineTerminator(character)) {
      breaks++;
      if (character === "\n" && markdown[index - 1] === "\r") index--;
    }
  }
  if (breaks === 2) return /[\r\n]$/u.test(markdown) ? "" : ending;
  // An LF appended to a final bare CR completes that break before adding a blank line.
  return ending.repeat(2 - breaks + Number(ending === "\n" && markdown.endsWith("\r")));
}

/** Recover the opening delimiter only when CommonMark parses the appended
 * release as part of a top-level fenced code block. */
function fenceHidingNextRelease(markdown: string, headingOffset: number): string | undefined {
  const { blocks, shift } = parseMarkdownBlocks(markdown);
  for (const block of blocks) {
    if (block.type !== "code") continue;
    const { start, end } = block.position!;
    const offset = start.offset! + shift;
    if (offset >= headingOffset || end.offset! + shift <= headingOffset) continue;
    // An indented code block cannot contain the unindented heading line.
    return /^(?:`{3,}|~{3,})/u.exec(markdown.slice(offset))![0];
  }
  return undefined;
}

/** Recognize the empty placeholder used by both prepend planners. */
function isEmptyUnreleasedBody(markdown: string): boolean {
  let start = 0;
  let end = markdown.length;
  while (start < end && isMarkdownWhitespace(markdown[start]!)) start++;
  while (end > start && isMarkdownWhitespace(markdown[end - 1]!)) end--;
  const trimmed = markdown.slice(start, end);
  return trimmed === "" || trimmed === "No changes.";
}

/** Split once at release headings and merge new headings around the published
 * blocks. Refresh prepared notes while published blocks keep their order and bytes. */
function updateChangelogBlocks(
  existing: string,
  generated: string,
  mode: NonNullable<WriteChangelogOptions["mode"]>,
  title: string | undefined,
  version: RenderingVersion,
  preparedBlock: { heading: string; selectedEmpty: boolean } | undefined,
  orderedWindows: readonly ChangelogReleaseWindow[] | undefined,
  releases: TaggedReleasePlan,
  checkUnpublishedPrepend: boolean,
): RetainedChangelogMerge {
  const { published: publishedBlocks, headings, omittedKeys } = releases;
  const overridden = appliedOverrideKeys(releases);
  const ending = existing.match(/\r\n|[\n\r]/u)?.[0] ?? "\n";
  const withFileEnding = (markdown: string): string => markdown.replace(/\r\n|[\n\r]/gu, ending);
  const incoming = changelogBlocks(generated, version, configuredTitleEnd(generated, title, version)).filter(section => section.key !== undefined);
  const generatedPreamble = generated.slice(0, incoming[0]?.index ?? generated.length);
  const preambleText = withFileEnding(trimMarkdownBlankLinesAtEnd(generatedPreamble));
  // Once the last release is removed, an unchanged multiline title can still
  // have level-one headings of its own before any surviving appendices.
  const existingTitle = configuredTitleBounds(existing, title, version);
  const titlePending = existingTitle?.pending;
  const preparedHeading = preparedBlock && atxHeadingText(preparedBlock.heading);
  const prepared = incoming.find(section => section.heading === preparedHeading);
  const draftKey = prepared?.key ?? (preparedBlock?.selectedEmpty ? normalizeReleaseHeadingKey(preparedHeading!) : undefined);
  const windowOrder = new Map(orderedWindows?.map((window, index) => [normalizeReleaseHeadingKey(atxHeadingText(window.heading)), index]));
  const knownKeys = new Set([...incoming.map(section => section.key), draftKey, ...windowOrder.keys(), ...headings.keys()]);
  const readSections = releaseBlockReader(title, version, knownKeys, preambleText);
  const previous = readSections(existing);
  if (!previous.length && !titlePending && !publishedBlocks.size) {
    if (mode === "replace") return replaceChangelog(existing, generated);
    const merged = mergeChangelogContent(existing, generated, { title }, version);
    return { ...merged, markdown: withFileEnding(merged.markdown) };
  }

  const existingKeys = new Set(previous.map(section => section.key));
  const additions = incoming.filter(section => section === prepared || section.key === UNRELEASED_HEADING_KEY || !existingKeys.has(section.key));
  for (const [key, block] of publishedBlocks) {
    if (existingKeys.has(key)) continue;
    const index = additions.findIndex(section => section.key === key);
    if (index >= 0) additions[index] = block;
    else additions.push(block);
  }
  const hasPending = incoming.some(section => section.key === UNRELEASED_HEADING_KEY);
  const promote = incoming[0] && !hasPending && !existingKeys.has(incoming[0].key);
  const replacePending = mode === "replace" || hasPending || promote;
  const omittedPending = titlePending && (replacePending
    || isEmptyUnreleasedBody(existing.slice(titlePending.headingEnd, titlePending.end))) ? titlePending : undefined;
  const verified = new Set<string>();
  const retained = previous.filter(section => {
    if (section.key !== undefined && headings.has(section.key)) {
      if (verified.has(section.key) || omittedKeys.has(section.key)) return false;
      verified.add(section.key);
    }
    // Match the prepared version even when its existing heading has a stale date.
    if (draftKey !== undefined && section.key === draftKey) return false;
    if (section.key !== UNRELEASED_HEADING_KEY) return true;
    if (replacePending) return false;
    return !isEmptyUnreleasedBody(existing.slice(section.headingEnd, section.end));
  });
  /** Use the caller's order where both releases are known, with version order for unlisted history. */
  const precedes = (left: string, right: string): boolean => {
    const leftIndex = windowOrder.get(left);
    const rightIndex = windowOrder.get(right);
    if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex < rightIndex;
    return right !== UNRELEASED_HEADING_KEY && (left === UNRELEASED_HEADING_KEY || compareVersionStrings(left, right) > 0);
  };

  if (windowOrder.size === 0 || publishedBlocks.size) {
    additions.sort((left, right) => precedes(left.key!, right.key!) ? -1 : Number(precedes(right.key!, left.key!)));
  }

  const priorPreamble = existing.slice(0, previous[0]?.index ?? existing.length);
  const retainedPreamble = omittedPending
    ? priorPreamble.slice(0, omittedPending.start) + priorPreamble.slice(omittedPending.end) : priorPreamble;
  const samePreamble = sameChangelogText(trimMarkdownBlankLinesAtEnd(retainedPreamble),
    trimMarkdownBlankLinesAtEnd(generatedPreamble));
  let preamble = retainedPreamble;
  if (!retained.length && !additions.length) {
    preamble = mode === "replace"
      ? withFileEnding(generatedPreamble) : trimMarkdownBlankLinesAtEnd(retainedPreamble) + ending;
  } else if (mode === "replace") {
    if (!samePreamble) preamble = preambleText + ending.repeat(2);
  } else if (additions.length && !findMarkdownHeadings(retainedPreamble, "#", version).length) {
    preamble = withFileEnding(`# ${title ?? DEFAULT_TITLE}\n\n`) + retainedPreamble;
  }

  const parts = [preamble];
  const retainedBlocks = new Set<string>();
  const planned = new Map<number, { heading: string; offset: number }>();
  let action: MergeChangelogResult["action"] = mode === "prepend" && !omittedPending
    && retained.length === previous.length ? "inserted" : "replaced";
  const incomingByKey = new Map(incoming.map(section => [section.key, section]));
  const actualTargets = headings.size ? releaseReferenceTargets(existing, previous) : undefined;
  const generatedTargets = actualTargets && releaseReferenceTargets(generated, incoming);
  const referenceDrift: string[] = [];
  const verifyRestoredLinks = mode === "prepend" && overridden.size > 0;
  let index = 0;
  /** Attach one new block and its separator while keeping preceding parts intact. */
  const insert = (hasNext: boolean): void => {
    const section = additions[index++]!;
    const separator = separatorBeforeRelease(parts.at(-1)!, ending);
    planned.set(parts.length, { heading: section.heading, offset: separator.length });
    if (publishedBlocks.get(section.key!) === section) {
      // A copy that ended its own file without a blank line must not run into
      // the next section. Profiles before 2026.12.13-1 wrote it unchanged.
      const closing = hasNext && RENDERING_PROFILES[version].releasedSections === "newest-tag"
        ? separatorBeforeRelease(section.markdown, ending) : "";
      parts.push(separator + section.markdown + closing);
    } else {
      parts.push(separator + withFileEnding(trimMarkdownBlankLinesAtEnd(section.markdown))
        + ending.repeat(hasNext ? 2 : 1));
    }
  };
  for (const [position, section] of retained.entries()) {
    if (section.key === undefined) {
      while (index < additions.length) insert(true);
    }
    if (section.key !== undefined) {
      while (index < additions.length && precedes(additions[index]!.key!, section.key)) insert(true);
    }
    const published = section.key === undefined ? undefined : publishedBlocks.get(section.key);
    const expected = published ?? incomingByKey.get(section.key);
    const tagged = section.key !== undefined && headings.has(section.key);
    if (!expected || !(tagged || checkUnpublishedPrepend)) {
      if (section.key !== undefined) planned.set(parts.length, { heading: section.heading, offset: 0 });
      retainedBlocks.add(trimMarkdownBlankLinesAtEnd(section.markdown));
      parts.push(section.markdown);
      continue;
    }
    const existingHeading = existing.slice(section.index, section.headingEnd);
    const headingLength = expected.headingEnd - expected.index;
    const generatedHeading = expected.markdown.slice(0, headingLength);
    const headingMatches = !tagged || sameChangelogText(existingHeading, generatedHeading)
      || (!published && existingHeading === headings.get(section.key!));
    // Compare the body without its block separator, preserving hard-break bytes.
    const body = existing.slice(section.headingEnd, section.end);
    const expectedBody = trimMarkdownBlankLinesAtEnd(expected.markdown.slice(headingLength));
    const bodyMatches = sameChangelogText(trimMarkdownBlankLinesAtEnd(body), expectedBody);
    planned.set(parts.length, { heading: headingMatches ? section.heading : expected.heading, offset: 0 });
    const hasNext = position + 1 < retained.length || index < additions.length;
    const taggedBytes = published?.fromTag
      ? expected.markdown + (hasNext ? separatorBeforeRelease(expected.markdown, ending) : "") : undefined;
    if (headingMatches && bodyMatches) {
      // Compare the effective preamble against the chosen committed document
      // or, when using tracker notes, against the fresh render.
      const expectedTargets = published ? published.referenceTargets : generatedTargets?.get(expected.index);
      if (tagged && !(verifyRestoredLinks && overridden.has(section.key!)) && (expectedTargets || !published)
        && preambleReferenceChanged(actualTargets!.get(section.index), expectedTargets)) referenceDrift.push(section.heading);
      // An explicit restoration also owns the original line endings and
      // trailing bytes, even if a normalized check would accept this edit.
      if (!overridden.has(section.key!) || section.markdown === taggedBytes) {
        retainedBlocks.add(trimMarkdownBlankLinesAtEnd(section.markdown));
        parts.push(section.markdown);
        continue;
      }
    }
    action = "replaced";
    if (taggedBytes !== undefined) {
      parts.push(taggedBytes);
    } else {
      const heading = headingMatches ? existingHeading : withFileEnding(generatedHeading);
      parts.push(heading + (bodyMatches ? body : withFileEnding(expectedBody) + ending.repeat(hasNext ? 2 : 1)));
    }
  }
  if (index < additions.length) {
    const tail = parts.join("");
    const next = withFileEnding(additions[index]!.markdown);
    const separator = separatorBeforeRelease(parts.at(-1)!, ending);
    const fence = fenceHidingNextRelease(tail + separator + next, tail.length + separator.length);
    if (fence) {
      const lineBreak = /[\r\n]$/u.test(tail) ? "" : ending;
      parts.push(lineBreak + fence + ending.repeat(2));
    }
  }
  while (index < additions.length) insert(index + 1 < additions.length);
  const markdown = parts.join("");
  const emitted = new Map(findMarkdownHeadings(markdown, "##", version).map(match => [match.index, match.heading]));
  let offset = 0;
  for (const [part, text] of parts.entries()) {
    const release = planned.get(part);
    if (release && emitted.get(offset + release.offset) !== release.heading) {
      throw hiddenReleaseHeading(release.heading);
    }
    offset += text.length;
  }
  if (verifyRestoredLinks) {
    // The preamble can shadow a newly inserted or replaced tag block. Compare
    // the assembled output so the first operation reports the effective links.
    const blocks = readSections(markdown);
    const targets = releaseReferenceTargets(markdown, blocks);
    for (const block of blocks) {
      if (block.key !== undefined && overridden.has(block.key)
        && preambleReferenceChanged(targets.get(block.index), publishedBlocks.get(block.key)!.referenceTargets)) {
        referenceDrift.push(block.heading);
      }
    }
  }
  const changed = markdown !== existing || referenceDrift.length > 0;
  return { markdown, retainedBlocks, readSections, changed, action: changed ? action : "unchanged",
    ...(referenceDrift.length && { referenceDrift }) };
}

/** Omit pending notes using the selected writer's heading boundaries.
 * Keep the prepared heading itself and the references used by retained text. */
function withoutPendingNotes(original: string, mode: NonNullable<WriteChangelogOptions["mode"]>, renderingVersion: RenderingVersion,
  preparedHeading: string | undefined, title: ConfiguredTitleBounds | undefined, markerOnlyHeading: string | undefined): PendingDriftProjection {
  const retainsBlocks = mode === "replace" && RENDERING_PROFILES[renderingVersion].metadataFirst;
  const content = retainsBlocks ? trimMarkdownBlankLinesAtEnd(original)
    : mode === "prepend" ? trimMarkdownEnd(original, renderingVersion) : original.trimEnd();
  const markdown = content + "\n";
  const blocks = changelogBlocks(markdown, renderingVersion, title?.end);
  const parts: string[] = [];
  const pending: [number, number][] = [];
  const preparedBodies: string[] = [];
  let cursor = 0;
  if (title?.pending) {
    parts.push(markdown.slice(0, title.pending.start));
    pending.push([title.pending.start, title.pending.end]);
    cursor = title.pending.end;
  }
  for (const block of blocks) {
    if (block.key === undefined) continue;
    if (block.heading === markerOnlyHeading) {
      const body = markdown.slice(block.headingEnd, block.end);
      parts.push(markdown.slice(cursor, block.headingEnd), withoutLateReleaseMarkers(body));
      preparedBodies.push(body);
      cursor = block.end;
      continue;
    }
    const prepared = block.heading === preparedHeading;
    if (!prepared && block.key !== UNRELEASED_HEADING_KEY) continue;
    const start = prepared ? block.headingEnd : block.index;
    parts.push(markdown.slice(cursor, start));
    cursor = block.end;
    pending.push([start, cursor]);
    if (prepared) {
      parts.push("\n\n");
      preparedBodies.push(markdown.slice(start, cursor));
    }
  }
  parts.push(markdown.slice(cursor));
  const retained = parts.join("");
  // Replace preserves the released separator even when the pending block
  // is removed. Compare retained content with the same terminal boundary.
  return {
    markdown: retainsBlocks ? trimMarkdownBlankLinesAtEnd(retained) + "\n"
      : cursor === markdown.length ? retained.replace(/(\r?\n)\r?\n$/, "$1") : retained,
    linkedDefinitions: () => retainedReferenceDefinitions(original, pending),
    preparedBodies,
  };
}

/** Drop empty pending placeholders and retain the parsed boundaries
 * when cleanup leaves the source intact. Keep every meaningful pending body. */
function omitEmptyUnreleasedSections(markdown: string, version: RenderingVersion, preamblePrefix: number,
  knownKeys: ReadonlySet<string | undefined>): { markdown: string; blocks: ReturnType<typeof changelogBlocks> | undefined } {
  const blocks = changelogBlocks(markdown, version, preamblePrefix, knownKeys);
  const parts: string[] = [];
  let cursor = 0;
  for (const block of blocks) {
    if (block.key !== UNRELEASED_HEADING_KEY) continue;
    if (!isEmptyUnreleasedBody(markdown.slice(block.headingEnd, block.end))) continue;
    parts.push(markdown.slice(cursor, block.index));
    cursor = block.end;
  }
  if (parts.length === 0) return { markdown, blocks };
  parts.push(markdown.slice(cursor));
  return { markdown: parts.map((part) => trimMarkdownStart(trimMarkdownEnd(part))).filter(Boolean).join("\n\n"), blocks: undefined };
}

/** Remove blank leading lines without consuming the indentation of content. */
function trimMarkdownStart(markdown: string, renderingVersion: RenderingVersion = RENDERING_VERSION): string {
  if (!RENDERING_PROFILES[renderingVersion].modernMarkdown) return markdown.trimStart();
  let start = 0;
  for (let index = 0; index < markdown.length; index++) {
    const character = markdown[index]!;
    if (!isMarkdownWhitespace(character)) return markdown.slice(start);
    if (isLineTerminator(character)) start = index + 1;
  }
  return "";
}

/** Remove trailing blank lines, preserving spaces on the last content line
 * (including Markdown hard breaks). Keep the scan linear on long whitespace. */
function trimMarkdownEnd(markdown: string, renderingVersion: RenderingVersion = RENDERING_VERSION): string {
  return RENDERING_PROFILES[renderingVersion].modernMarkdown ? trimMarkdownBlankLinesAtEnd(markdown) : markdown.trimEnd();
}

/** Swap one existing release section for a regenerated one, matching on a
 * normalized heading so a date or padding difference still finds it. Reports
 * `replaced: false` when the release is not present, leaving the input
 * untouched for the caller to insert instead. */
function replaceReleaseSection(
  markdown: string,
  key: string,
  replacement: string,
  renderingVersion: RenderingVersion,
  blocks: ReturnType<typeof changelogBlocks>,
): { markdown: string; replaced: boolean } {
  const match = blocks.find(block => block.key === key);
  if (!match) return { markdown, replaced: false };

  const start = match.index;
  const end = match.end;
  const before = trimMarkdownEnd(markdown.slice(0, start), renderingVersion);
  const after = trimMarkdownStart(markdown.slice(end), renderingVersion);
  const merged = after ? `${before}\n\n${replacement}\n\n${after}` : `${before}\n\n${replacement}`;
  return { markdown: merged, replaced: true };
}

/** Normalized heading key for the pending `Unreleased` section. */
const UNRELEASED_HEADING_KEY = "unreleased";

/** Read a complete bracketed label in linear time. Backslash escapes can
 * delimit literal brackets, while links require two unescaped brackets. */
function parseBracketedReleaseVersion(heading: string): string | undefined {
  const labelStart = heading.startsWith("\\[") ? 2 : 1;
  if (heading[labelStart - 1] !== "[") return undefined;
  const closeBracket = heading.indexOf("]", labelStart);
  if (closeBracket <= labelStart) return undefined;
  let lastLabelCharacter = closeBracket;
  while (lastLabelCharacter > labelStart && heading[lastLabelCharacter - 1] === "\\") lastLabelCharacter--;
  const escapedClose = (closeBracket - lastLabelCharacter) % 2 === 1;
  const labelEnd = escapedClose ? closeBracket - 1 : closeBracket;
  if (labelEnd === labelStart) return undefined;

  let cursor = closeBracket + 1;
  if (heading[cursor] === "(") {
    if (labelStart === 2 || escapedClose) return undefined;
    const closeUrl = heading.indexOf(")", cursor + 1);
    if (closeUrl <= cursor + 1) return undefined;
    cursor = closeUrl + 1;
  }

  if (cursor === heading.length) return heading.slice(labelStart, labelEnd);
  const separatorStart = cursor;
  while (cursor < heading.length && isWhitespaceCharacter(heading[cursor]!)) cursor++;
  if (cursor === separatorStart || heading[cursor] !== "-") return undefined;
  cursor++;
  const dateStart = cursor;
  while (cursor < heading.length && isWhitespaceCharacter(heading[cursor]!)) cursor++;
  if (cursor === dateStart || cursor === heading.length) return undefined;
  return heading.slice(labelStart, labelEnd);
}

/** Extract a release label for display and identity from the same heading grammar. */
function releaseHeadingLabel(heading: string): string {
  return parseBracketedReleaseVersion(heading.trim()) ?? heading.slice(0, findReleaseSeparatorStart(heading) ?? heading.length);
}

/** Extract heading identity and reuse release placement's zero-padding normalization,
 * while keeping malformed caller input on a bounded linear path. */
export function normalizeReleaseHeadingKey(heading: string): string {
  const fallback = releaseHeadingLabel(heading.trim());
  return normalizeReleaseKey(fallback);
}

function ensureTitle(markdown: string, title: string | undefined, renderingVersion: RenderingVersion = RENDERING_VERSION): string {
  if (findMarkdownHeadings(markdown, "#", renderingVersion).length > 0) return markdown;
  return `# ${title ?? DEFAULT_TITLE}\n\n${trimMarkdownStart(markdown, renderingVersion)}`;
}

/**
 * Insert a release section in chronological position (Unreleased first, then
 * newest-to-oldest by version) rather than always at the top. Used by the
 * prepend merge when a generated section has no existing heading to replace,
 * so a backfilled older release cannot land above newer ones or the pending
 * `## Unreleased` section (GH #48 review).
 */
function insertReleaseSection(markdown: string, newKey: string, replacement: string, renderingVersion: RenderingVersion,
  preamblePrefix: number, blocks: ReturnType<typeof changelogBlocks>): string {
  if (blocks.length === 0) return insertAfterTitle(markdown, replacement, renderingVersion, preamblePrefix);

  const insertBefore = blocks.find(({ key }) => {
    if (key === undefined) return true; // keep new releases above the appendix
    if (key === UNRELEASED_HEADING_KEY) return false; // never displace the pending section
    if (newKey === UNRELEASED_HEADING_KEY) return true; // a new Unreleased sorts ahead of any version
    return compareVersionStrings(newKey, key) > 0; // place before the first strictly-older release
  });

  if (!insertBefore) {
    const tail = trimMarkdownEnd(markdown, renderingVersion);
    const proposed = `${tail}\n\n${replacement}`;
    const fence = RENDERING_PROFILES[renderingVersion].metadataFirst
      ? fenceHidingNextRelease(proposed, tail.length + 2) : undefined;
    return fence ? `${tail}\n${fence}\n\n${replacement}` : proposed;
  }
  const start = insertBefore.index!;
  const before = trimMarkdownEnd(markdown.slice(0, start), renderingVersion);
  const after = trimMarkdownStart(markdown.slice(start), renderingVersion);
  // `before` is normally the `# Changelog` title (ensureTitle runs first), but
  // guard the empty case so we never emit leading blank lines.
  return `${before}\n\n${replacement}\n\n${after}`;
}

/** Splice a new release directly beneath the document title, keeping history
 * newest-first.
 *
 * Requires a titled document: every caller reaches this through
 * {@link mergeChangelog}, which runs {@link ensureTitle} first, so the heading
 * is guaranteed present rather than merely likely. Calling it on untitled
 * markdown is a programming error and throws instead of silently prepending. */
function insertAfterTitle(markdown: string, releaseSection: string, renderingVersion: RenderingVersion, preamblePrefix: number): string {
  const titleMatch = findMarkdownHeadings(markdown, "#", renderingVersion)[0]!;
  const titleEnd = Math.max(titleMatch.end, preamblePrefix);
  const before = trimMarkdownEnd(markdown.slice(0, titleEnd), renderingVersion);
  const after = (!RENDERING_PROFILES[renderingVersion].modernMarkdown ? markdown.slice(titleEnd).trim() : trimMarkdownStart(trimMarkdownEnd(markdown.slice(titleEnd)), renderingVersion));
  if (!after) return `${before}\n\n${releaseSection}`;
  return `${before}\n\n${releaseSection}\n\n${after}`;
}

// OPT-IN (`--conventional`): keep-a-changelog category -> Conventional-Commits
// style heading. Every key maps so the mapping is total; values mirror common
// conventional-changelog section titles.
const CONVENTIONAL_HEADINGS: Record<Category, string> = {
  Added: "Features",
  Changed: "Changes",
  "Changed (SDK contract)": "Changed (SDK contract)",
  Fixed: "Bug Fixes",
  Removed: "Reverts",
  Security: "Security",
  Deprecated: "Deprecations",
  Other: "Other",
  Closed: "Closed",
};

/**
 * OPT-IN (`--section-by type|status|label`): group a release's items by a
 * single item field instead of the keep-a-changelog category. Groups are
 * ordered by first appearance (items arrive pre-sorted by `compareItems`), so
 * output is deterministic. Items missing the field fall into an "Other" /
 * "Unlabeled" bucket. For `label`, an item may appear under several headings
 * (one per tag) — this is by design and clearly opt-in.
 */
function groupByField(
  items: PmItem[],
  sectionBy: Exclude<ChangelogSectionBy, "category">,
  context: ChangelogStatusContext,
  renderingVersion: RenderingVersion = RENDERING_VERSION,
): Array<{ heading: string; items: PmItem[] }> {
  const groups = new Map<string, PmItem[]>();
  const push = (heading: string, item: PmItem): void => {
    const bucket = groups.get(heading) ?? [];
    bucket.push(item);
    groups.set(heading, bucket);
  };

  for (const item of items) {
    if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) {
      push("Changed (SDK contract)", item);
    } else if (needsNeutralClosure(item, context)) {
      push("Closed", item);
    } else if (sectionBy === "type") {
      push(titleCase(typeof item.type === "string" && item.type.trim() ? item.type.trim() : "Other"), item);
    } else if (sectionBy === "status") {
      push(titleCase(typeof item.status === "string" && item.status.trim() ? item.status.trim() : "Unknown"), item);
    } else {
      const tags = [
        ...new Set(
          (Array.isArray(item.tags) ? item.tags : [])
            .filter((tag): tag is string => typeof tag === "string")
            .map((tag) => tag.trim())
            .filter(Boolean)
        ),
      ];
      if (tags.length === 0) {
        push("Unlabeled", item);
      } else {
        for (const tag of tags) {
          push(tag, item);
          if ((item as DeliveryEntry)[linkedMirror]) break;
        }
      }
    }
  }

  return Array.from(groups.entries()).map(([heading, groupedItems]) => ({ heading, items: groupedItems }));
}

/** Render a slug or snake/kebab identifier as a readable heading. */
function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * OPT-IN (`--contributors`): unique contributor handles in lowercase-key
 * lexical order, independent of item order. Case-only aliases retain the
 * lexically smallest original spelling. Prefers `assignee`, falls back to
 * `author`; ignores the `unknown` placeholder pm writes without an author.
 */
function collectContributors(items: PmItem[]): string[] {
  const names = new Map<string, string>();
  for (const item of items) {
    const candidate = pickContributor(item.assignee) ?? pickContributor(item.author);
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    const previous = names.get(key);
    if (previous === undefined || candidate < previous) names.set(key, candidate);
  }
  return [...names.keys()].sort().map((key) => names.get(key)!);
}

/** Select breaking entries with their own explicit completion-first,
 * creation/id order. Markdown and JSON share this projection instead of
 * relying on the caller's item encounter order. */
function collectBreakingItems(items: PmItem[], context: ChangelogStatusContext, renderingVersion: RenderingVersion = RENDERING_VERSION): PmItem[] {
  return items.filter((item) => isBreakingItem(item, context) && (!RENDERING_PROFILES[renderingVersion].contractFormatting || !readContractChange(item))).sort((a, b) => compareItems(a, b, renderingVersion));
}

/** Accept an item's author field as a creditable contributor, or reject it.
 * Rejects non-strings, blanks, and the literal `unknown` — the placeholder the
 * pm CLI records for history events written before author attribution existed, of
 * which older trackers hold thousands. Crediting it would put a contributor named
 * "unknown" in published release notes, so it is filtered here rather than at each
 * call site. Returns the trimmed name so incidental whitespace does not split one
 * contributor into two entries. */
function pickContributor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return undefined;
  return trimmed;
}

/** Bucket items under their keep-a-changelog category, preserving the order
 * they arrived in within each bucket. */
function groupByCategory(items: PmItem[], renderingVersion: RenderingVersion, classify: (item: PmItem) => Category): Map<Category, PmItem[]> {
  const grouped = new Map<Category, PmItem[]>();
  for (const item of items) {
    const category = RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item) ? "Changed (SDK contract)" : classify(item);
    const categoryItems = grouped.get(category) ?? [];
    categoryItems.push(item);
    grouped.set(category, categoryItems);
  }
  return grouped;
}

const BUG_LIKE_ITEM_TYPES: ReadonlySet<string> = new Set(["issue", "bug", "bugfix", "defect"]);
const SECURITY_NEEDLES = ["security", "cve", "vulnerability"];
const DEPRECATED_NEEDLES = ["deprecated", "deprecation"];
const FIXED_NEEDLES = ["fix", "fixed", "bug", "bugfix", "hotfix", "regression"];
const ADDED_NEEDLES = ["feature", "feat", "added", "add", "new"];
const CHANGED_NEEDLES = ["change", "changed", "refactor", "update", "updated", "improve"];
const REMOVED_NEEDLES = ["removed", "remove", "deleted", "delete"];

/**
 * Decide which keep-a-changelog category an item belongs under.
 *
 * Closed issues first require recorded repair evidence. For other items,
 * author-controlled metadata (type and tags) is trusted; the title is
 * consulted only as a fallback, because descriptive prose collides with command
 * names and would misfile a defect in `pm update` as a "Changed" entry.
 */
function classifyItem(item: PmItem, context: ChangelogStatusContext, renderingVersion: RenderingVersion = RENDERING_VERSION): Category {
  if (needsNeutralClosure(item, context)) return "Closed";
  // Strip CLI-flag-like tokens from titles before scanning. Without this, an
  // item titled "pm <cmd> --add fails..." gets classified as "Added" because
  // the word "add" matches inside "--add". The pattern:
  //   - Negative lookbehind on `[\w-]` so in-word hyphens like "non-add" or
  //     "in-test" stay intact, while flags wrapped in punctuation/quotes
  //     (`\`--add\``, `(--add)`, `[--add]`) still match.
  //   - Accepts 1 or 2 leading dashes (covers `-x` POSIX shorts too).
  //   - First char after the dashes is alnum (lets `--2fa` work).
  //   - Body is the alnum/underscore/hyphen flag name, optionally followed by
  //     `=<value>` where value runs to the next whitespace. This wholesale
  //     strips `--url=https://example.com/add` so URL/path values don't leak
  //     spurious keyword matches downstream.
  //
  // Tags and type still contribute their full token, so an explicit
  // `feature`/`added` tag still wins regardless of title content.
  const metadataFirst = RENDERING_PROFILES[renderingVersion].metadataFirst;
  // Keep the destination's whitespace boundaries so a flag value stays intact.
  // Quoted document paths also stay attached to their flag for this pass.
  const title = metadataFirst
    ? withoutQuotedDocumentPaths(maskLinkedDocumentDestinations(item.title, renderingVersion === "2026.11.29-1"))
    : item.title;
  const sanitizedTitle = title.replace(/(?<![\w-])-{1,2}[a-z0-9][\w-]*(?:=\S*)?/gi, " ");
  // Two signal tiers:
  //  - STRONG: item type + tags. These are author-controlled, deliberate
  //    classification metadata, so an explicit `refactor` tag (or a bug-like
  //    type) is trusted fully.
  //  - WEAK: the (flag-stripped) title. Descriptive prose collides with CLI
  //    command names — "pm update doesn't accept …" is a defect in the `pm
  //    update` command, not a "Changed" entry — so the title is only consulted
  //    as a fallback, after the bug-like type default.
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const strongValues = [item.type, ...tags].filter(value => typeof value === "string").join(" ").toLowerCase();
  const titleValue = sanitizedTitle.toLowerCase();
  // Older rendering profiles mixed the title into three high-priority checks.
  const priorityValues = metadataFirst ? strongValues : `${strongValues} ${titleValue}`;
  const itemType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";

  if (hasAny(priorityValues, SECURITY_NEEDLES)) return "Security";
  if (hasAny(priorityValues, DEPRECATED_NEEDLES)) return "Deprecated";
  // Treat Removed as a strong signal by default. Title-only remove/delete terms
  // are evaluated later, after Added/Changed defaults, so command/feature names
  // like "remove-type" don't eclipse explicit non-removal intent.
  if (hasAny(strongValues, REMOVED_NEEDLES)) return "Removed";
  if (hasAny(priorityValues, FIXED_NEEDLES)) return "Fixed";
  if (hasAny(strongValues, ADDED_NEEDLES)) return "Added";
  // An explicit Changed signal in the STRONG tier (type/tags) wins over the
  // bug-like-type default, mirroring how an explicit `feature` tag routes to
  // Added — so `Issue` + `tags: ["refactor"]` is still Changed.
  if (hasAny(strongValues, CHANGED_NEEDLES)) return "Changed";
  // Default by item type: Issue / Bug / Bugfix / Defect → Fixed (most items of
  // these types are bug reports). This runs BEFORE the weak title-only Changed
  // check so command-name keywords ("update"/"change") in a defect title don't
  // misroute it. Non-bug types (task / chore) fall through to the title check
  // for genuine "update dependency …" / "improve …" work.
  if (BUG_LIKE_ITEM_TYPES.has(itemType)) {
    return "Fixed";
  }
  const prose = metadataFirst ? withoutDocumentNames(titleValue) : titleValue;
  if (hasAny(prose, SECURITY_NEEDLES)) return "Security";
  if (hasAny(prose, DEPRECATED_NEEDLES)) return "Deprecated";
  if (hasAny(prose, FIXED_NEEDLES)) return "Fixed";
  if (hasAny(prose, ADDED_NEEDLES)) {
    return "Added";
  }
  if (hasAny(prose, CHANGED_NEEDLES)) {
    return "Changed";
  }
  if (hasAny(prose, REMOVED_NEEDLES)) {
    return "Removed";
  }
  return "Other";
}

const DOCUMENT_EXTENSION = "\\.(?:mdx?|rst|adoc|txt)";
// Unicode letters, marks and numbers are filename characters, so a document
// named with non-ASCII words such as docs/security-日本語.md or a decomposed
// docs/security-cafe\u0301.md is one complete path whose words never leak
// into category prose. Common filename punctuation (+, @, &, %, #, !, ~, =,
// ^, $, brackets, braces, parentheses and the apostrophe) belongs to the
// same token, so security(2).md and data[1].md are complete names. Prose
// delimiters that merely surround a filename — closing brackets,
// parentheses and braces, and an exclamation mark — never extend one, so
// the boundary sets exclude them and (docs/security.md) still filters whole.
const DOCUMENT_PUNCTUATION = "+@&%#!=~^$'()\\[\\]{}";
// Boundaries list only punctuation that extends a filename token. The
// apostrophe leads a token (teams'-handbook.md) while a possessive after a
// complete filename ("guide.md's") stays prose. An opening suffix delimiter
// after an extension (security.md[backup], security.md(2)) marks a longer
// filename whose stem merely starts with an extension, so it rejects the
// match; closing delimiters stay valid around a complete reference
// ([docs/security.md], (docs/security.md), {docs/security.md}).
const LEADING_PATH_BOUNDARY = "+@&%#~=^$'";
const TRAILING_PATH_BOUNDARY = "+@&%#~=^$([{";
const DOCUMENT_PATH_CHARS = "\\p{L}\\p{M}\\p{N}\\w./\\\\" + DOCUMENT_PUNCTUATION + "-";
// A Markdown link destination closes a document path with a fragment anchor:
// inside `](...)` the `#` and its anchor travel with the path as one reference
// (`[the guide](docs/security.md#installation)`), so the destination's words
// never reach classification prose. CommonMark destinations may angle-bracket
// the path (`](<docs/security.md#install>)`) and carry an optional trailing
// title (`](docs/security.md#install "Title")`, also `'…'` or `(…)`), so the
// destination match accepts both forms before the closing parenthesis; the
// title and surrounding space stay outside the match because title words are
// author prose, like link text. A `#` outside a link destination still
// extends a filename token, so security.md#draft and security.md[backup] stay
// rejected longer filenames.
const LINKED_DOCUMENT_TAIL = String.raw`(?=(?:[ \t]+(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|\((?:\\[^\r\n]|[^()\\\r\n])*\)))?[ \t]*\))`;
const BARE_DOCUMENT_PATH = new RegExp(
  "(?<![\\p{L}\\p{M}\\p{N}\\w./\\\\" + LEADING_PATH_BOUNDARY + "-])(?:(?<=\\]\\()(?:" +
    "<[" + DOCUMENT_PATH_CHARS + "]+" + DOCUMENT_EXTENSION + "#[^\\s>]*>" +
    "|[" + DOCUMENT_PATH_CHARS + "]+" + DOCUMENT_EXTENSION + "#[^\\s)]+" +
    ")" + LINKED_DOCUMENT_TAIL +
    "|[" + DOCUMENT_PATH_CHARS + "]+" + DOCUMENT_EXTENSION +
    "(?![\\p{L}\\p{M}\\p{N}\\w/\\\\" + TRAILING_PATH_BOUNDARY + "-]|\\.[\\p{L}\\p{M}\\p{N}\\w]))", "giu",
);
// Mask a whole Markdown link destination before the generic filename matcher
// runs, so the matcher cannot bridge a link label into the destination: for
// `Address [CVE-2026-1234](advisory.md)` the label keeps its words for
// classification while the destination reference is excluded. Every
// destination form the link branch recognizes is masked here, including an
// optional query and fragment. The optional title remains available for
// classification. A label that is a filename still reaches the generic matcher.
// CommonMark allows padding spaces or tabs after `](` and spaces inside
// angle-bracketed destinations (`](<docs/security guide.md>)`). Both forms
// can carry a query and fragment before any optional title.
const DOCUMENT_LINK_ROOT = "(?:[a-z][a-z0-9+.-]*://[^/\\s<>?#()]*/)?";
const LINKED_DOCUMENT_DESTINATION = new RegExp(
  "^(?:" +
    "<" + DOCUMENT_LINK_ROOT + "[ \\t" + DOCUMENT_PATH_CHARS + "]*" + DOCUMENT_EXTENSION + "(?:\\?[^#>\\r\\n]*)?(?:#[^>]*)?>" +
    "|" + DOCUMENT_LINK_ROOT + "[" + DOCUMENT_PATH_CHARS + "]+" + DOCUMENT_EXTENSION + "(?:\\?[^#\\s]*)?(?:#[^\\s]*)?" +
    ")$", "iu",
);
const LINKED_DOCUMENT_CLOSER = new RegExp(LINKED_DOCUMENT_TAIL, "y");

/** Record plain destination ends, including nested candidates, up to the next scan boundary. */
function scanPlainLinkDestinationEnds(title: string, start: number, ends: Map<number, number>): number {
  const nestedStarts: number[] = [];
  for (let index = start; index < title.length; index++) {
    const character = title[index]!;
    if (isWhitespaceCharacter(character)) {
      // Whitespace terminates only the innermost destination. The others
      // still have unmatched opening parentheses and have no end.
      ends.set(nestedStarts.at(-1) ?? start, index);
      return index;
    }
    if (character === "\\" && /[()\\]/u.test(title.charAt(index + 1))) index++;
    else if (character === "(") nestedStarts.push(index + 1);
    else if (character === ")") {
      const destinationStart = nestedStarts.pop() ?? start;
      ends.set(destinationStart, index);
      if (destinationStart === start) return index;
    }
  }
  return title.length;
}

/** Find the closing angle bracket in one pass, skipping CommonMark escapes.
 * An unescaped opening angle bracket ends the scan and may start another
 * candidate, so malformed nested openers cannot repeatedly scan the tail. */
function scanAngleLinkDestinationEnd(title: string, start: number): { end: number; escapedAngle: boolean } | undefined {
  const tokens = /\\[<>\\]|[<>\r\n]/gu;
  tokens.lastIndex = start + 1;
  let escapedAngle = false;
  for (let match = tokens.exec(title); match; match = tokens.exec(title)) {
    const token = match[0];
    if (token === ">") return { end: tokens.lastIndex, escapedAngle };
    if (token.length === 1) return undefined;
    if (token !== "\\\\") escapedAngle = true;
  }
  return undefined;
}

/** Mask each destination up to its own closing delimiter, leaving labels and titles visible. */
function maskLinkedDocumentDestinations(title: string, legacyAngles: boolean): string {
  const parts: string[] = [];
  const openers = /\]\([ \t]*/gu;
  const plainEnds = new Map<number, number>();
  let plainScannedTo = -1;
  let nextLegacyAngleCloser = -1;
  let copied = 0;
  for (let opener = openers.exec(title); opener; opener = openers.exec(title)) {
    const start = openers.lastIndex;
    let end: number;
    let escapedAngle = false;
    if (title[start] === "<") {
      if (legacyAngles) {
        if (nextLegacyAngleCloser <= start) {
          const closer = title.indexOf(">", start + 1);
          nextLegacyAngleCloser = closer === -1 ? title.length : closer;
        }
        if (nextLegacyAngleCloser === title.length) continue;
        end = nextLegacyAngleCloser + 1;
      } else {
        const destination = scanAngleLinkDestinationEnd(title, start);
        if (!destination) continue;
        ({ end, escapedAngle } = destination);
      }
    } else {
      // A later start inside the scan follows a nested "(" whose end was
      // recorded, or whose end is absent. Padding moves a start past the
      // whitespace that stopped the previous scan.
      if (start >= plainScannedTo) {
        plainEnds.clear();
        plainScannedTo = scanPlainLinkDestinationEnds(title, start, plainEnds);
      }
      end = plainEnds.get(start) ?? -1;
    }
    if (end <= start) continue;
    LINKED_DOCUMENT_CLOSER.lastIndex = end;
    if (!LINKED_DOCUMENT_CLOSER.test(title)) continue;
    const destination = title.slice(start, end);
    // A valid escape marks the angle-bracketed content as a literal
    // destination, including when it has no recognizable file extension.
    if (!escapedAngle && !LINKED_DOCUMENT_DESTINATION.test(destination)) continue;
    parts.push(title.slice(copied, start), destination.replace(/\S+/gu, "|"));
    copied = end;
    openers.lastIndex = end;
  }
  return parts.length === 0 ? title : parts.join("") + title.slice(copied);
}

// A distinct quote marker starts a nested reference. Apostrophes attached to
// a filename word are allowed, including Unicode possessives such as
// “security チーム’ handbook.md” and a decomposed “security-cafe\u0301’s
// guide.md”; a quote character never bridges into another quoted reference.
const QUOTED_PATH_CONTENT = "(?:[^`\"'“”‘’\\r\\n]|(?<=[\\p{L}\\p{M}\\p{N}\\w])['’](?![\"'“”‘’`\\r\\n]))+";
const PROSE_QUOTED_DOCUMENT_PATH = new RegExp(
  [["\"", "\""], ["'", "'"], ["“", "”"], ["‘", "’"]].map(([open, close]) =>
    "(?<!\\w)" + open + QUOTED_PATH_CONTENT + DOCUMENT_EXTENSION + "[ \\t]*" + close + "(?!\\w)").join("|"),
  "giu",
);
const DOCUMENT_CODE_SPAN_END = new RegExp("[^\\r\\n]" + DOCUMENT_EXTENSION + "[ \\t]*$", "iu");
// A standalone function word inside a quotation marks prose around document
// references, not a filename part. A connective counts only outside a
// filename token: words glued into hyphenated compounds such as how-to or
// security-of-the-week stay filename parts, so the lookarounds reject any
// word character or hyphen adjacent to the connective. Quoted names that
// contain a standalone connective are deliberately treated as prose: their
// words stay visible for classification.
const PROSE_CONNECTIVE = /(?<![\p{L}\p{M}\p{N}\w-])(?:and|or|in|into|of|to|for|the|a|an|with|from|by|on|at|about|see)(?![\p{L}\p{M}\p{N}\w-])/giu;
// A word beside a connective is any run of non-whitespace, so path
// punctuation (dots, slashes, hyphens, brackets) stays attached to it.
const WORD_CHAR = /[^\s]/u;

/** Report whether the word at the given offsets is filename material rather than prose. */
function isFilenameMaterial(original: string, masked: string, start: number, end: number): boolean {
  // A document token stripped for neighbour testing, or a word containing a
  // path separator (docs/feature, feature-handbook/of), belongs to a path
  // component chain, not to prose. A word walk absorbs separators, so the
  // separator test also covers words glued to one (docs/feature in
  // progress/security.md).
  if (masked[start] === " " && original[start] !== " ") return true;
  return /[/\\]/u.test(original.slice(start, end));
}

/** Report whether a quoted span is prose around document references rather than one complete quoted document filename. */
function isQuotedProse(reference: string): boolean {
  // Colons and semicolons followed by horizontal space can introduce a document
  // reference after prose. Drive-root paths keep the slash adjacent to the colon.
  if (/[:;][ \t]/u.test(reference)) return true;
  // Several document names, or a standalone function word with prose
  // neighbours, mark prose: “security guidance in setup.md” keeps its words
  // around the document token, while “security guide.md” is one complete
  // quoted filename. Masking with spaces keeps every offset stable.
  if ([...reference.matchAll(BARE_DOCUMENT_PATH)].length > 1) return true;
  const masked = reference.replace(BARE_DOCUMENT_PATH, token => " ".repeat(token.length));
  // A connective decides prose only outside every path token: a connective
  // with filename material on both sides (a stripped document token or a
  // word glued to a path separator) sits inside a path component chain, so
  // the whole quoted reference is one filename and masks completely.
  for (const connective of masked.matchAll(PROSE_CONNECTIVE)) {
    const start = connective.index!;
    const end = start + connective[0].length;
    let leftEnd = start;
    while (leftEnd > 0 && /\s/.test(reference[leftEnd - 1])) leftEnd--;
    let leftStart = leftEnd;
    while (leftStart > 0 && WORD_CHAR.test(reference[leftStart - 1])) leftStart--;
    let rightStart = end;
    while (rightStart < reference.length && /\s/.test(reference[rightStart])) rightStart++;
    let rightEnd = rightStart;
    while (rightEnd < reference.length && WORD_CHAR.test(reference[rightEnd])) rightEnd++;
    const leftMaterial = leftStart < leftEnd && isFilenameMaterial(reference, masked, leftStart, leftEnd);
    const rightMaterial = rightStart < rightEnd && isFilenameMaterial(reference, masked, rightStart, rightEnd);
    if (!leftMaterial || !rightMaterial) return true;
  }
  return false;
}

/** Mask a quoted filename while keeping prose around document references. */
function maskQuotedFilename(reference: string): string {
  return isQuotedProse(reference) ? reference : '""';
}

/** Match complete backtick runs once so mismatched delimiters never rescan the title. */
function withoutQuotedDocumentPaths(title: string): string {
  const runs = [...title.matchAll(/`+|[\r\n]/gu)];
  const nextRunByLength = new Map<number, number>();
  const closingRuns: Array<number | undefined> = [];
  for (let index = runs.length - 1; index >= 0; index--) {
    const [run] = runs[index]!;
    if (run[0] !== "`") {
      nextRunByLength.clear();
      continue;
    }
    closingRuns[index] = nextRunByLength.get(run.length);
    nextRunByLength.set(run.length, index);
  }

  const parts: string[] = [];
  let copied = 0;
  for (let index = 0; index < runs.length; index++) {
    const closing = closingRuns[index];
    if (closing === undefined) continue;
    const open = runs[index]!;
    const close = runs[closing]!;
    index = closing;
    if (!DOCUMENT_CODE_SPAN_END.test(title.slice(open.index + open[0].length, close.index))) continue;
    const end = close.index + close[0].length;
    const reference = title.slice(open.index, end);
    // Keep prose surrounding any nested quoted filenames.
    const nested = reference.replace(PROSE_QUOTED_DOCUMENT_PATH, maskQuotedFilename);
    parts.push(title.slice(copied, open.index), nested === reference ? maskQuotedFilename(reference) : nested);
    copied = end;
  }
  parts.push(title.slice(copied));
  return parts.join("").replace(PROSE_QUOTED_DOCUMENT_PATH, maskQuotedFilename);
}

/** Remove bare document paths and the confirmed filename shorthand from title prose. */
function withoutDocumentNames(title: string): string {
  const withoutPaths = title.replace(BARE_DOCUMENT_PATH, " ");
  // Issue #340 names DEVELOPMENT_DEPENDENCY_SECURITY.md by its short name.
  // Recognize that alias when followed by the document noun or a list of docs.
  return withoutPaths.replace(/(?<![\w-])dependency-security(?=(?:(?:,\s*(?:and\s+)?|\s+and\s+)[\w-]+)*\s+docs?\b)/gi, " ");
}

function hasAny(value: string, needles: string[]): boolean {
  return needles.some((needle) => new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(value));
}

const SELECTION_SAMPLE_LIMIT = 3;

/** Take a bounded, de-duplicated sample of item labels for `--explain`
 * diagnostics, so a report naming excluded items stays a fixed size. */
function sampleItems(items: PmItem[]): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const label = sampleItemLabel(item);
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
    if (labels.length >= SELECTION_SAMPLE_LIMIT) break;
  }
  return labels;
}

/**
 * Summarize how the visible items' release-window placement was timestamped:
 * authoritative (`completed_at`, `fallback: false`) versus an inferred fallback
 * (`closed_at`/`updated_at`/`created_at`, `fallback: true`). The inferred
 * sample names the items a maintainer should inspect for a shipped-but-late-
 * closed tracker that dated into the wrong release. Returns `undefined` when no
 * items survived to a visible section so the field stays absent, not empty.
 *
 * Items whose placement came from their own declared `release` are counted
 * under `release_pinned` instead of being offered as late-close candidates,
 * since no timestamp decided where they landed. See
 * {@link isPlacedByReleaseDeclaration} - both the multi-window and
 * single-version placement paths honour a declaration.
 *
 * The sample is ordered by resolved timestamp, most recent first, matching the
 * documented contract: a maintainer hunting a mis-dated tracker wants the
 * freshest candidate, not whichever section happened to be emitted first.
 */
/**
 * Render the inferred-source counts as a stable, comma-separated field list for
 * human-facing output. Sorted so the string is deterministic across runs, and
 * `"fallback"` stands in for the empty map so a caller never prints an empty
 * parenthesis. Shared by the generator's hint text and the CLI's selection
 * report so the two can never drift apart.
 */
export function formatInferredSources(sources: Record<string, number>): string {
  return Object.keys(sources).sort().join(",") || "fallback";
}

/**
 * Whether this item's release placement came from its own declared `release`
 * rather than from any timestamp.
 *
 * Both placement paths honour a declaration, so every declaration-honouring
 * placement must be recognised here or the `release_pinned` bucket leaks
 * items back into the timestamp counts:
 *
 * - Multi-window (`--all-release-tags`): {@link assignItemsToReleaseWindows}
 *   buckets an item by a declaration whose normalized key matches a release-tag
 *   window, consulting no timestamp, and routes a declaration naming the
 *   suppressed pending release (`suppressedPendingRelease`) to `Unreleased`
 *   without consulting a timestamp either — both are pins. Any OTHER
 *   declaration matching no window is not a pin - that item falls through to
 *   time filtering, so it stays a timestamp attribution.
 * - Single-version (`--respect-item-release`): {@link
 *   applyItemReleaseAttribution} keeps a declared item when it matches
 *   `options.version` and drops it otherwise, so any surviving declared item
 *   was pinned.
 *
 * Reads the declaration through `getStringField` and compares through
 * `normalizeReleaseKey` - the same primitives both placement sites use - so the
 * classification cannot drift from the placement it describes.
 */
function isPlacedByReleaseDeclaration(item: PmItem, options: GenerateChangelogOptions): boolean {
  const declaredKey = normalizeReleaseKey(getStringField(item, "release") ?? "");
  if (!declaredKey) return false;
  const windows = options.releaseWindows;
  if (windows && windows.length > 0) {
    if (windows.some(
      (window) => window.releaseTag && normalizeReleaseKey(window.releaseTag) === declaredKey
    )) {
      return true;
    }
    // A declaration naming the suppressed pending release was routed to
    // `Unreleased` by that declaration, not by any timestamp. When no
    // `Unreleased` window exists (includeUnreleased: false) the item falls
    // through to timestamp placement, so it must not be classified as
    // release-pinned.
    const suppressedKey = normalizeSuppressedReleaseKey(getSuppressedPendingRelease(options));
    return suppressedKey !== ""
      && declaredKey === suppressedKey
      && windows.some((window) => !window.releaseTag);
  }
  return Boolean(options.respectItemRelease) && usesSingleVersionSection(options);
}

/**
 * Summarise how the visible items' release placement was decided.
 *
 * Separates items pinned by an explicit `release` declaration from those dated
 * by an authoritative `completed_at` and those dated by an inferred fallback.
 * The inferred ones are the late-close candidates - work that shipped in one
 * release but was closed during another - so they are sampled newest-first for
 * a maintainer to check.
 */
function buildAttributionProvenance(
  items: PmItem[],
  options: GenerateChangelogOptions
): ChangelogAttributionProvenance | undefined {
  if (items.length === 0) return undefined;
  let authoritative = 0;
  let releasePinned = 0;
  let releaseMembership = 0;
  const inferredSources: Record<string, number> = {};
  const inferredCandidates: Array<{ label: string; timestamp: string | undefined }> = [];
  for (const item of items) {
    if (recordPlacement(item, options.releaseMembership) === undefined && isPlacedByReleaseDeclaration(item, options)) {
      releasePinned++;
      continue;
    }
    if (isInReleaseWindowMode(options) && gitPlacement(item, options.releaseMembership) !== undefined) {
      releaseMembership++;
      continue;
    }
    const resolved = resolveItemCompletion(item);
    if (!resolved.fallback) {
      authoritative++;
      continue;
    }
    inferredSources[resolved.source] = (inferredSources[resolved.source] ?? 0) + 1;
    inferredCandidates.push({ label: sampleItemLabel(item), timestamp: resolved.timestamp });
  }
  // Undated items sort last: they carry no evidence of when the work landed, so
  // they are the weakest late-close leads.
  inferredCandidates.sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? ""));
  const inferredSample: string[] = [];
  const seen = new Set<string>();
  for (const candidate of inferredCandidates) {
    if (inferredSample.length >= SELECTION_SAMPLE_LIMIT) break;
    if (seen.has(candidate.label)) continue;
    seen.add(candidate.label);
    inferredSample.push(candidate.label);
  }
  return {
    authoritative,
    inferred: inferredCandidates.length,
    release_pinned: releasePinned,
    ...(releaseMembership > 0 ? { release_membership: releaseMembership } : {}),
    inferred_sources: inferredSources,
    inferred_sample: inferredSample,
  };
}

/** Render an item as a stable `id: title` diagnostic label, substituting
 * placeholders so a row missing either field is still identifiable. */
function sampleItemLabel(item: PmItem): string {
  const id = typeof item.id === "string" && item.id.trim() !== ""
    ? item.id.trim()
    : "(no-id)";
  const title = typeof item.title === "string" && item.title.trim() !== ""
    ? toSingleLine(item.title)
    : "(untitled)";
  return `${id}: ${title}`;
}

/** Turn selection counts into plain-language guidance for `--explain`, so an
 * empty or surprising changelog explains which filter emptied it rather than
 * leaving the reader to bisect flags. */
function buildSelectionHints(input: {
  visibleItemCount: number;
  hasReleaseWindows: boolean;
  excludedCounts: {
    missing_title: number;
    excluded_tag: number;
    status: number;
    time_window: number;
    item_release: number;
    release_window: number;
    hidden_by_visibility: number;
  };
  attributionProvenance?: ChangelogAttributionProvenance;
}): string[] {
  const hints: string[] = [];
  if (input.excludedCounts.excluded_tag > 0) {
    hints.push("Some items were dropped by --exclude-tag; drop the flag or retag those items to include them.");
  }
  if (input.excludedCounts.status > 0) {
    hints.push("Some items were excluded by status; expand --status (for example: --status open,closed).");
  }
  if (input.excludedCounts.time_window > 0) {
    hints.push("Time filtering excluded items; widen --since/--until if those items should be included.");
  }
  if (input.excludedCounts.item_release > 0) {
    hints.push("Items declaring a different release were excluded by --respect-item-release; run with --all-release-tags to see them under the release they shipped in.");
  }
  if (input.hasReleaseWindows && input.excludedCounts.release_window > 0) {
    hints.push("Some items fell outside release tag windows; verify tag boundaries or item release metadata.");
  }
  if (input.excludedCounts.hidden_by_visibility > 0) {
    hints.push("Visibility narrowing hid sections; relax --limit or --since-version to include older releases.");
  }
  if (input.attributionProvenance && input.attributionProvenance.inferred > 0) {
    const sources = formatInferredSources(input.attributionProvenance.inferred_sources);
    hints.push(`${input.attributionProvenance.inferred} visible item(s) were attributed to their release window from an inferred timestamp (${sources}) rather than the authoritative completed_at; inspect them for a tracker closed long after its fix shipped.`);
  }
  if (input.visibleItemCount === 0 && hints.length === 0) {
    hints.push("No items matched the current filters.");
  }
  return hints;
}

/** Validate the explicit entry source for standalone and extension commands. */
export function parseChangelogEntryFrom(value: string): ChangelogEntryFrom {
  if (value === "title" || value === "close_reason") return value;
  throw new Error("--entry-from must be 'title' or 'close_reason'");
}

/** Return the selected publication tag, or an empty marker for frozen sections. */
function publishedEntryTag(heading: string, options: GenerateChangelogOptions): string | undefined {
  if (isInReleaseWindowMode(options)) {
    const window = options.releaseWindows!.find(candidate => candidate.heading === heading);
    if (!window || window.trackerMilestone) return "";
    return window.pending || window.until === undefined ? undefined : window.releaseTag;
  }
  if (sectionVersionKey(heading) === undefined) return undefined;
  return options.version ? options.dependencyUntilRef : "";
}

/** A published bullet and the category it appeared under. */
interface PublishedEntry { text: string; category: Category }

/** Read bullets from the selected copy. Only a caller without a plan
 * can consult its own tag directly. */
function publishedSectionEntries(heading: string, tag: string | undefined, options: GenerateChangelogOptions,
  published?: ReadonlyMap<string, PublishedChangelogBlock>): PublishedEntry[] | undefined {
  const key = normalizeReleaseHeadingKey(heading);
  const markdown = published ? published.get(key)?.markdown : tag && options.gitCwd
    ? readCommittedBlocks(options.gitCwd, `refs/tags/${shortTag(tag)}`, options.changelogPath,
      RENDERING_VERSION, options.title, new Set([key]))?.blocks.find(block => block.key === key)?.markdown : undefined;
  if (markdown === undefined) return undefined;
  const { blocks, shift } = parseMarkdownBlocks(markdown, true);
  const categories = new Map<number, Category>();
  let category: Category | undefined;
  for (const node of blocks) {
    if (node.type === "heading" && node.depth <= 3) {
      const label = node.children[0];
      const name = node.depth === 3 && node.children.length === 1 && label?.type === "text"
        ? label.value.replace(/^[^\p{L}\p{N}]+/u, "") : undefined;
      category = CATEGORY_ORDER.find(candidate => candidate === name || CONVENTIONAL_HEADINGS[candidate] === name);
    }
    if (node.type === "list" && category) {
      for (const item of node.children) categories.set(item.position!.start.offset! + shift, category);
    }
  }
  return readRelocationEntries(markdown, undefined, blocks).flatMap(entry => {
    const category = categories.get(entry.offset);
    return category ? [{ text: publishedBulletText(entry), category }] : [];
  });
}

/** An entry names its item in its last parenthesized label or its last run of links. Earlier ones belong to the title. */
function ownReferences(text: string): string {
  return [...text.matchAll(/(?: \(\0[^\0]+\0\))+| \((?:\\.|[^()\0\\])+\)/gu)].at(-1)?.[0] ?? "";
}

/** Whether a reference stands behind the title, directly or after those of other issues the same pull request closed.
 * A plain label counts as one of those only if it names an item, because a title can end in parentheses. */
function referencedBehindTitle(rest: string, references: string[], options: GenerateChangelogOptions): boolean {
  while (rest) {
    if (references.some(reference => rest.startsWith(reference))) return true;
    const other = /^ \((?:\0[^\0]+\0|(?:\\.|[^()\0\\])+)\)/u.exec(rest)?.[0];
    if (!other || !(other.includes("\0") || options.items.some(item => item.id && labelItemRef(item.id) === other))) return false;
    rest = rest.slice(other.length);
  }
  return false;
}

/** Prefer exact rendered prefixes, checking the delivery before its mirror in
 * each pass. The reference alone, after another title, certifies only the category. */
function publishedEntryForItem(item: DeliveryEntry, options: GenerateChangelogOptions, version: RenderingVersion,
  entries?: readonly PublishedEntry[]): { category?: Category; titles: string[]; text?: string } | undefined {
  if (!entries?.length) return undefined;
  const sources = [item, item[linkedMirror]].flatMap(source => {
    if (!source?.id) return [];
    const provenance = parseGithubProvenance(source.tags);
    const issue = source === item[linkedMirror] && releaseIssueUrl(source)?.match(/github\.com\/(.+)\/issues\/(\d+)$/u);
    const github = provenance ? `${provenance.owner}/${provenance.repo}#${provenance.number}`.toLowerCase()
      : issue && `${issue[1]}#${issue[2]}`;
    return [{ source, references: [...[source.id, github].flatMap(key => key ? [` (\0${key}\0)`] : []), labelItemRef(source.id)] }];
  });
  const result = (matches: PublishedEntry[], titles: string[]) => ({
    category: matches.every(entry => entry.category === matches[0]?.category) ? matches[0]?.category : undefined, titles,
    text: matches.length === 1 ? matches[0]!.text : undefined,
  });
  for (const { source, references } of sources) {
    const titles = new Set([formatItemTitle(source, { ...options, entryFrom: "title" }, version),
      formatItemTitle(source, { ...options, entryFrom: "close_reason" }, version),
      formatItemTitle(projectFixedEntryTitle(source, options), options, version)].map(toSingleLine));
    const exact = [...titles].flatMap(title => {
      const start = toSingleLine(`- ${title}`);
      return entries.filter(entry => entry.text.startsWith(start) && referencedBehindTitle(entry.text.slice(start.length), references, options))
        .map(entry => ({ ...entry, title }));
    });
    if (exact.length) return result(exact, exact.map(entry => entry.title));
  }
  for (const { references } of sources) {
    const matches = entries.filter(entry => references.some(reference => ownReferences(entry.text).includes(reference)));
    if (matches.length) return result(matches, []);
  }
}

/** Share the release's category rule across rendering, lint, semver and claims. */
function releaseClassifier(heading: string, options: GenerateChangelogOptions, version: RenderingVersion,
  tag: string | undefined, entries: readonly PublishedEntry[] | undefined) {
  const useCurrent = version === RENDERING_VERSION && entries !== undefined;
  const fallback = useCurrent ? version : categoryVersionForSection(heading, version, tag);
  return (item: PmItem, usePublished = true): Category => {
    const category = classifyItem(item, options, fallback);
    return useCurrent && usePublished && category !== "Closed"
      ? publishedEntryForItem(item, options, version, entries)?.category ?? category : category;
  };
}

/** Resolve the current release classifier for callers that render no entry titles. */
function currentReleaseClassifier(heading: string, options: GenerateChangelogOptions,
  published?: ReadonlyMap<string, PublishedChangelogBlock>) {
  const tag = publishedEntryTag(heading, options);
  return releaseClassifier(heading, options, RENDERING_VERSION, tag, publishedSectionEntries(heading, tag, options, published));
}

/** The pull request a receipt names as the closing change, and its title. */
interface ClosingPullRequest { title: string; key: string }

/** Extract only the importer’s explicit closing PR. Linked PRs and commits
 * may describe related work, so their text cannot stand in for the fix. */
function importedClosingPr(reason: unknown): ClosingPullRequest | undefined {
  if (typeof reason !== "string") return undefined;
  const match = reason.trim().match(/^Closed on GitHub as [a-z_]+ on [^;]+; closing PR https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*) \((".*")\)$/u);
  if (!match) return undefined;
  try {
    const title = toSingleLine(JSON.parse(match[3]!) as string);
    return title ? { title, key: `${match[1]!.toLowerCase()}#${match[2]}` } : undefined;
  } catch {
    return undefined;
  }
}

/** Read the PR at the start of a fleet delivery receipt. */
function fleetClosingPr(reason: unknown): ClosingPullRequest | undefined {
  if (typeof reason !== "string") return undefined;
  const match = reason.match(/^Delivered by (#[1-9]\d*) "(.+?)" \(merged as ([0-9a-fA-F]{7,40})\)/u);
  const title = match && toSingleLine(match[2]!);
  // The receipt names no repository. The merge commit tells equal numbers of two repositories apart.
  return title ? { title, key: `${match[1]!}@${match[3]!.toLowerCase()}` } : undefined;
}

/** Prefer a recorded closing PR title, from the importer field or the same receipt
 * an older importer left in `close_reason`, and fall back to the report title. */
function projectFixedEntryTitle(item: PmItem, options: GenerateChangelogOptions): PmItem {
  if (!BUG_LIKE_ITEM_TYPES.has(String(item.type).trim().toLowerCase()) || !isDoneStatus(item, options) || !isImportedIssue(item)) return item;
  const closing = importedClosingPr(item.github_close_reason) ?? importedClosingPr(item.close_reason) ?? fleetClosingPr(item.close_reason);
  const entry = { ...item, [fixedEntryTitle]: closing?.title ?? toSingleLine(item.title), [fixedEntryPullRequest]: closing?.key };
  return entry;
}

/** Group the issues one pull request closed, because its title describes them all in the same words. A published
 * section keeps separate entries unless one of its entries already names every issue of the group. An item link or
 * body preview belongs to a single issue, so an entry that shows one stays separate. */
function groupClosedIssues(items: PmItem[], options: GenerateChangelogOptions, renderingVersion: RenderingVersion,
  entries: readonly PublishedEntry[] | undefined): PmItem[][] {
  if (!RENDERING_PROFILES[renderingVersion].closingPullRequestOnce) return items.map(item => [item]);
  const groups = new Map<unknown, PmItem[]>();
  for (const item of items as (PmItem & ChangelogEntryReferences & { [fixedEntryPullRequest]?: string })[]) {
    const pullRequest = item[fixedEntryPullRequest];
    const published = entries && publishedEntryForItem(item, options, renderingVersion, entries)?.text;
    const ownText = (options.includeLinks && formatLink(item.url)) || formatBodyPreview(item, options);
    const key = pullRequest === undefined || ownText || readContractChange(item) || (entries && published === undefined) ? item
      : JSON.stringify([pullRequest, resolveEntryTitle(item, options, renderingVersion), formatItemMetadata(item, options), item.late_declared_release, published]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

/** Resolve entry prose without mutating the tracker title or its classification.
 * Empty, whitespace-only and non-string resolutions fall back to title. */
function resolveEntryTitle(item: PmItem, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): string {
  const fixedTitle = (item as PmItem & { [fixedEntryTitle]?: string })[fixedEntryTitle];
  if (fixedTitle !== undefined) return fixedTitle;
  if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) return toSingleLine(item.title);
  if (needsNeutralClosure(item, options)) return `Closed: ${toSingleLine(item.title)}`;
  if (options.entryFrom === "close_reason") {
    const resolution = resolveChangelogResolution(item);
    if (resolution !== undefined) return resolution;
  }
  return toSingleLine(item.title);
}

/** Render only recorded resolution prose; callers decide whether missing prose permits a fallback. */
export function resolveChangelogResolution(item: PmItem): string | undefined {
  return typeof item.close_reason === "string" && item.close_reason.trim() ? toSingleLine(item.close_reason) : undefined;
}

/** Advisory check diagnostics for visible closed Fixed items lacking resolution
 * prose. The conservative English heuristic recognizes present-tense failures
 * and broken states; it is not a grammar validator. Grouping by another field
 * has no Fixed heading and therefore emits no warning. */
export function lintChangelogEntries(options: GenerateChangelogOptions): string[] {
  const { sections, visibleSections, sectionBy } = selectChangelogSections(options);
  if (sectionBy !== "category") return [];
  const published = publishedCategoryCopies(sections, options);
  const warnings: string[] = [];
  const seen = new Set<PmItem>();
  for (const section of visibleSections) {
    const classify = currentReleaseClassifier(section.heading, options, published);
    for (const item of section.items) {
      if (!isDoneStatus(item, options) || classify(item) !== "Fixed") continue;
      if (typeof item.close_reason === "string" && item.close_reason.trim()) continue;
      const title = toSingleLine(item.title);
      if (/^(?:fix(?:ed)?|correct(?:ed)?|repair(?:ed)?|resolve(?:d)?|prevent(?:ed)?|make|ensure)\b/i.test(title)) continue;
      if (!/\b(?:(?:is|are) (?:root-sensitive|broken|missing|incorrect|wrong|unusable|impossible|not)\b|fails?|crashes?|cannot|can't|does not|doesn't)\b/i.test(title)) continue;
      if (seen.has(item)) continue;
      seen.add(item);
      const id = item.id || "<id>";
      warnings.push(`defect_title: ${id}: closed Fixed entry describes a defect without resolution prose. Run pm update ${id} --close-reason "Describe the fix", then use --entry-from close_reason for generation and --check.`);
    }
  }
  return warnings;
}

/** Normalize and escape one field without allowing code spans to cross field boundaries. */
function formatContractText(value: string): string {
  return escapeItemTitleMarkdown(toSingleLine(value), true);
}

/** Render an entry's wording alone, before its references and presentation trailers. */
function formatItemTitle(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): string {
  const contract = RENDERING_PROFILES[renderingVersion].contractFormatting ? readContractChange(item) : undefined;
  return contract
    ? `${formatContractText(item.title)}: ${formatContractText(contract.before || "[missing before]")} → ${formatContractText(contract.after || "[missing after]")}. Migrate: ${formatContractText(contract.migrate || "[missing migration]")}`
    : escapeItemTitleMarkdown(resolveEntryTitle(item, options, renderingVersion));
}

/** Render one item as its changelog bullet text, appending only the parts the
 * enabled options asked for. */
function formatItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION, others: PmItem[] = []): string {
  const title = formatItemTitle(item, options, renderingVersion);
  const references = [item, ...others].map(source => formatEntryReferences(source, options));
  // Checks read labels only directly behind the title, so labels precede links when a style falls back for some issues.
  const isLink = (reference: string) => reference.startsWith(" ([");
  const id = [...references.filter(reference => !isLink(reference)), ...references.filter(isLink)].join("");
  const metadata = formatItemMetadata(item, options);
  const link = options.includeLinks ? formatLink(item.url) : "";
  const preview = formatBodyPreview(item, options);
  const declaration = item.late_declared_release;
  const marker = declaration === undefined ? "" : formatLateReleaseMarker(toSingleLine(declaration));
  return `${title}${id}${metadata}${link}${preview}${marker}`;
}

/** Render the italic `type; status; P1` trailer for `--include-metadata`,
 * emitting nothing when disabled or when the item carries none of the fields. */
function formatItemMetadata(item: PmItem, options: GenerateChangelogOptions): string {
  if (!options.includeMetadata) return "";
  const parts: string[] = [];
  if (typeof item.type === "string" && item.type.trim()) parts.push(`type:${item.type.trim()}`);
  if (typeof item.status === "string" && item.status.trim()) parts.push(`status:${item.status.trim()}`);
  if (typeof item.priority === "number" && Number.isFinite(item.priority)) parts.push(`P${item.priority}`);
  const release = getStringField(item, "release");
  if (release) parts.push(`release:${release}`);
  const milestone = getStringField(item, "milestone");
  if (milestone) parts.push(`milestone:${milestone}`);
  if (parts.length === 0) return "";
  return ` _${parts.map((part) => escapeMarkdown(toSingleLine(part))).join("; ")}_`;
}

/**
 * OPT-IN (`--body-preview <n>`): append a truncated, single-lined, escaped
 * preview of the item body. Returns "" when the flag is unset/0 or the item has
 * no body, so default output is byte-identical. Truncation appends an ellipsis
 * only when the body actually exceeds N characters.
 */
function formatBodyPreview(item: PmItem, options: GenerateChangelogOptions): string {
  const limit = options.bodyPreview && options.bodyPreview > 0 ? options.bodyPreview : 0;
  if (limit === 0) return "";
  // pm workspaces store long-form prose in `description`; `body` is usually
  // empty. Prefer a non-empty `body`, then fall back to `description`, so the
  // preview actually has content against real pm items.
  const rawSource =
    typeof item.body === "string" && item.body.trim() !== ""
      ? item.body
      : typeof item.description === "string"
        ? item.description
        : "";
  const body = toSingleLine(normalizeUnicodeText(rawSource));
  if (!body) return "";
  const characters = Array.from(body);
  const truncated = characters.length > limit ? `${characters.slice(0, limit).join("")}…` : body;
  return ` — ${escapeMarkdown(truncated)}`;
}

/**
 * OPT-IN (`--emoji-prefix`): prefix a known heading with a conventional emoji.
 * Unknown headings (custom labels/types) pass through unchanged. Off by
 * default, so headings render exactly as before.
 */
function maybeEmoji(heading: string, options: GenerateChangelogOptions): string {
  if (!options.emojiPrefix) return heading;
  const emoji = HEADING_EMOJI[heading];
  return emoji ? `${emoji} ${heading}` : heading;
}

const HEADING_EMOJI: Record<string, string> = {
  // keep-a-changelog categories
  Added: "🎉",
  Changed: "♻️",
  Fixed: "🐛",
  Removed: "🗑️",
  Security: "🔒",
  Deprecated: "⚠️",
  Other: "📦",
  // conventional-commits headings (when --conventional is also set)
  Features: "🎉",
  Changes: "♻️",
  "Bug Fixes": "🐛",
  Reverts: "⏪",
  Deprecations: "⚠️",
  // breaking changes section
  "Breaking Changes": "💥",
};

/** Preserve the breaking classification of either source represented by an entry. */
function isBreakingItem(item: DeliveryEntry, context: ChangelogStatusContext): boolean {
  const mirror = item[linkedMirror];
  return hasBreakingSignal(item, context) || (mirror !== undefined && hasBreakingSignal(mirror, context));
}

/**
 * Detect whether a substantive item is a breaking change. Neutral closures
 * never signal a change. Signals (any one suffices):
 *  - a truthy `breaking` flag on the item or in its metadata, OR
 *  - an explicit breaking tag (`breaking`, `breaking-change`, `breaking_change`), OR
 *  - the word "breaking" appearing as a standalone token in the type or title.
 *
 * Negated/safe phrasings such as "non-breaking", "non breaking", "not breaking"
 * and "no breaking" are stripped before the token check, so describing a change
 * as non-breaking no longer triggers a major-bump suggestion (GH #26).
 * Used only by the opt-in `--breaking-changes` / `--suggest-semver` features.
 */
function hasBreakingSignal(item: PmItem, context: ChangelogStatusContext): boolean {
  if (needsNeutralClosure(item, context)) return false;
  if (isTruthyFlag(item.breaking)) return true;
  if (isTruthyFlag(item.metadata?.["breaking"])) return true;

  const tags = Array.isArray(item.tags)
    ? item.tags.filter((t): t is string => typeof t === "string")
    : [];
  // An explicit tag is an unambiguous, intentional breaking signal.
  if (tags.some((t) => BREAKING_TAGS.has(normalizeTag(t)))) return true;

  const haystack = [typeof item.type === "string" ? item.type : "", item.title, ...tags]
    .join(" ")
    .toLowerCase();
  // Drop negated/safe phrasings first ("non-breaking", "not breaking", …) so
  // they cannot satisfy the standalone-token check below.
  const withoutNegations = haystack.replace(NEGATED_BREAKING, " ");
  return BREAKING_TOKEN.test(withoutNegations);
}

/** Tags that explicitly mark a breaking change (compared after normalization). */
const BREAKING_TAGS = new Set(["breaking", "breakingchange", "breaking-change", "breaking_change"]);

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

/** Negated/safe "breaking" phrasings to strip before the standalone-token test. */
const NEGATED_BREAKING = /\b(?:non[-\s]?breaking|not\s+(?:a\s+)?breaking|no\s+breaking)\b/g;

/** "breaking" as a standalone word (not part of e.g. "nonbreaking"). */
const BREAKING_TOKEN = /\bbreaking\b/;

/** Interpret a pm field as a boolean, accepting the string and numeric
 * spellings a workspace may store, since item metadata is untyped JSON. */
function isTruthyFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "yes" || v === "1";
  }
  if (typeof value === "number") return value === 1;
  return false;
}

/**
 * OPT-IN (`--suggest-semver`): classify the in-scope items into breaking /
 * feature / fix / other and recommend a semver bump. Emitted as JSON or a
 * footer note; never alters default markdown.
 */
export function suggestSemver(options: GenerateChangelogOptions): SemverSuggestion {
  // Base the suggestion on the items that actually render (after section
  // building, empty-section pruning and --limit/--since-version narrowing) so a
  // bump is never reported from releases hidden by visibility flags (GH #28).
  // With no narrowing flags this is exactly filterItems(options), so the
  // default suggestion is unchanged.
  const { sections, visibleSections } = selectChangelogSections(options);
  return suggestSemverForSections(visibleSections, options, publishedCategoryCopies(sections, options));
}

/**
 * The items that actually render for the given options: the union of all
 * visible release-section items after filtering, empty-section pruning and
 * `--limit`/`--since-version` narrowing. Exposed so semver suggestions and the
 * structured `--changelog-json` document classify the same set the markdown
 * emits (GH #28).
 */
export function visibleChangelogItems(options: GenerateChangelogOptions): PmItem[] {
  return selectChangelogSections(options).visibleSections.flatMap((section) => section.items);
}

/**
 * OPT-IN (`--explain`): return machine-readable diagnostics showing how input
 * items moved through title/status/time/release-window filters and visibility
 * narrowing (`--limit`/`--since-version`). Designed for agent/operator UX when
 * output is unexpectedly empty or smaller than expected.
 */
export function explainChangelogSelection(options: GenerateChangelogOptions): ChangelogSelectionReport {
  const statuses = new Set((options.includeStatuses ?? defaultDoneStatuses(options)).map((status) => normalizeChangelogStatus(status, options)));
  // Window mode is active for a non-empty list, or a deliberately empty one
  // (suppressed pending release asserted). An accidentally empty list — zero
  // tags, no suppression asserted — is absent history, so the report mirrors
  // the single-version fallback instead of reading it as window mode.
  const hasReleaseWindows = isInReleaseWindowMode(options);

  const withTitle: PmItem[] = [];
  const missingTitle: PmItem[] = [];
  for (const item of options.items.filter((item) => !isNonChangeClosure(item, options))) {
    if (item.title) withTitle.push(item);
    else missingTitle.push(item);
  }

  const excludeTags = normalizeExcludeTags(options.excludeTags);
  const afterExcludedTags: PmItem[] = [];
  const excludedByTag: PmItem[] = [];
  for (const item of withTitle) {
    if (hasExcludedTag(item, excludeTags)) excludedByTag.push(item);
    else afterExcludedTags.push(item);
  }

  const afterStatus: PmItem[] = [];
  const excludedByStatus: PmItem[] = [];
  for (const item of afterExcludedTags) {
    if (matchesStatus(item, options, statuses)) {
      afterStatus.push(item);
    } else {
      excludedByStatus.push(item);
    }
  }

  const afterTime = hasReleaseWindows
    ? afterStatus
    : filterItemsByTime(afterStatus, {
        since: options.since,
        until: options.until,
        admitLateBacklog: options.admitLateBacklog,
      }, options.lateRecordedClosures);
  const afterTimeRefs = new Set(afterTime);
  const excludedByTime = hasReleaseWindows
    ? []
    : afterStatus.filter((item) => !afterTimeRefs.has(item));

  // OPT-IN (`--respect-item-release`): a declared release overrides the time
  // window, so report the net effect as its own stage. Items the attribution
  // pass re-admits (pinned to this version but closed outside the window) are
  // removed from the time-window exclusions to keep the counts honest.
  const attributionApplies = Boolean(options.respectItemRelease) && usesSingleVersionSection(options);
  const afterItemRelease = attributionApplies
    ? applyItemReleaseAttribution(afterStatus, afterTime, options)
    : afterTime;
  const afterItemReleaseRefs = new Set(afterItemRelease);
  const excludedByItemRelease = attributionApplies
    ? afterStatus.filter(
        (item) => !afterItemReleaseRefs.has(item) && Boolean(getStringField(item, "release"))
      )
    : [];
  const excludedByItemReleaseRefs = new Set(excludedByItemRelease);
  const excludedByTimeNet = attributionApplies
    ? excludedByTime.filter(
        (item) => !afterItemReleaseRefs.has(item) && !excludedByItemReleaseRefs.has(item)
      )
    : excludedByTime;

  const sections = buildEnrichedSections(afterItemRelease, options);
  const assignedToReleaseWindows = new Set(
    hasReleaseWindows ? sections.flatMap((section) => section.items) : []
  );
  const excludedByReleaseWindow = hasReleaseWindows
    ? afterItemRelease.filter((item) => !assignedToReleaseWindows.has(item))
    : [];

  const candidateSections = selectCandidateSections(projectLinkedDeliveries(sections, options.items, options), options);
  const visibleSections = limitSections(candidateSections, options);
  const visibleSectionRefs = new Set(visibleSections);
  const hiddenByVisibility = candidateSections
    .filter((section) => !visibleSectionRefs.has(section))
    .flatMap((section) => section.items);
  const candidateItems = candidateSections.flatMap((section) => section.items);
  const visibleItems = visibleSections.flatMap((section) => section.items);
  const attributionProvenance = buildAttributionProvenance(visibleItems, options);
  const nonChangeCount = countNonChangeClosures(options.items, options);
  const excludedCounts = {
    ...(nonChangeCount > 0 ? { non_change: nonChangeCount } : {}),
    missing_title: missingTitle.length,
    excluded_tag: excludedByTag.length,
    status: excludedByStatus.length,
    time_window: excludedByTimeNet.length,
    item_release: excludedByItemRelease.length,
    release_window: excludedByReleaseWindow.length,
    hidden_by_visibility: hiddenByVisibility.length,
  };
  const visibleItemCount = visibleItems.length;

  return {
    filters: {
      statuses: Array.from(statuses),
      ...(options.includeStatuses === undefined && options.statusSelection ? { status_selection: "per-item" as const } : {}),
      since: options.since,
      until: options.until,
      release_windows: hasReleaseWindows,
      include_empty: Boolean(options.includeEmpty),
      limit: options.limit,
      since_version: options.sinceVersion,
      exclude_tags: excludeTags.size > 0 ? Array.from(excludeTags) : undefined,
      respect_item_release: options.respectItemRelease ? true : undefined,
    },
    stage_counts: {
      input: options.items.length,
      after_title: withTitle.length,
      after_excluded_tags: afterExcludedTags.length,
      after_status: afterStatus.length,
      after_time: afterTime.length,
      after_item_release: attributionApplies ? afterItemRelease.length : undefined,
      after_release_windows: hasReleaseWindows ? afterItemRelease.length - excludedByReleaseWindow.length : undefined,
      candidate_sections: candidateSections.length,
      visible_sections: visibleSections.length,
      candidate_items: candidateItems.length,
      visible_items: visibleItemCount,
    },
    excluded_counts: excludedCounts,
    sample_items: {
      missing_title: sampleItems(missingTitle),
      excluded_tag: sampleItems(excludedByTag),
      status: sampleItems(excludedByStatus),
      time_window: sampleItems(excludedByTimeNet),
      item_release: sampleItems(excludedByItemRelease),
      release_window: sampleItems(excludedByReleaseWindow),
      hidden_by_visibility: sampleItems(hiddenByVisibility),
    },
    attribution_provenance: attributionProvenance,
    hints: buildSelectionHints({
      visibleItemCount,
      hasReleaseWindows,
      excludedCounts,
      attributionProvenance,
    }),
  };
}

/** Classify an explicit item set into a semver bump, excluding non-change and
 * neutral closures even when the caller has not applied option-driven filtering. */
export function suggestSemverForItems(items: PmItem[], context: ChangelogStatusContext = {}): SemverSuggestion {
  return suggestSemverForSections([{ heading: "Unreleased", items }], { ...context, items });
}

/** Count each visible delivery using the classifier for its release section. */
function suggestSemverForSections(sections: ChangelogSection[], options: GenerateChangelogOptions,
  published?: ReadonlyMap<string, PublishedChangelogBlock>): SemverSuggestion {
  let breaking = 0;
  let feature = 0;
  let fix = 0;
  let other = 0;
  for (const section of sections) {
    const classify = currentReleaseClassifier(section.heading, options, published);
    for (const item of section.items) {
      if (isNonChangeClosure(item, options)) continue;
      if (isBreakingItem(item, options)) {
        breaking++;
        continue;
      }
      const mirror = (item as DeliveryEntry)[linkedMirror];
      const categories = [
        needsNeutralClosure(item, options) ? undefined : classify(item),
        mirror && !needsNeutralClosure(mirror, options) ? classify(mirror, false) : undefined,
      ].filter(category => category !== undefined);
      if (categories.includes("Added")) feature++;
      else if (categories.includes("Fixed")) fix++;
      else if (categories.length) other++;
    }
  }

  let bump: SemverBump;
  let reason: string;
  if (breaking > 0) {
    bump = "major";
    reason = `${breaking} breaking change${breaking === 1 ? "" : "s"}`;
  } else if (feature > 0) {
    bump = "minor";
    reason = `${feature} feature${feature === 1 ? "" : "s"}`;
  } else if (fix > 0) {
    bump = "patch";
    reason = `${fix} fix${fix === 1 ? "" : "es"}`;
  } else if (other > 0) {
    bump = "patch";
    reason = `${other} other change${other === 1 ? "" : "s"}`;
  } else {
    bump = "none";
    reason = "no changes";
  }

  return { bump, reason, counts: { breaking, feature, fix, other } };
}

// A pm-github provenance tag: `gh:owner/repo#number` (see pm-github `provenanceTag`).
// Both owner and repo forbid whitespace, `/`, and `#`, so an extra path segment
// (`gh:owner/repo/extra#5`) never matches; number is a positive integer. Anchored
// so partial/garbled tags fall through to the label fallback.
const GITHUB_PROVENANCE_TAG = /^gh:([^/\s#]+)\/([^/\s#]+)#(\d+)$/;

/** Parse the first well-formed `gh:owner/repo#number` provenance tag on an item.
 * Returns `undefined` when no tag matches (unsynced items, or malformed tags). */
function parseGithubProvenance(
  tags: string[] | undefined,
): { owner: string; repo: string; number: number } | undefined {
  if (!Array.isArray(tags)) return undefined;
  for (const raw of tags) {
    const match = typeof raw === "string" && GITHUB_PROVENANCE_TAG.exec(raw.trim());
    if (!match) continue;
    const number = Number(match[3]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { owner: match[1], repo: match[2], number };
    }
  }
  return undefined;
}

/** Preserve both tracker IDs and the upstream issue in the requested reference style. */
function formatEntryReferences(item: DeliveryEntry, options: GenerateChangelogOptions): string {
  const mirror = item[linkedMirror];
  if (!mirror) return formatItemId(item, options);
  const tracker = options.itemRefStyle === "github" ? { ...options, itemRefStyle: "label" as const } : options;
  const { url } = item.linked_issue!;
  const upstream = url ? ` ([#${url.split("/").at(-1)}](${url}))` : "";
  return formatItemId(item, tracker) + formatItemId(mirror, tracker) + upstream;
}

/** Neutral `(id)` label — never a link. */
function labelItemRef(id: string): string {
  return ` (${escapeMarkdown(id)})`;
}

/** Internal `.toon` blob link under `itemUrlBase`. */
function toonItemRef(item: PmItem, id: string, itemUrlBase: string, options: GenerateChangelogOptions): string {
  const base = itemUrlBase.replace(/\/$/, "");
  const typeDir = resolveItemFolder(item, options.itemTypeFolders);
  const url = `${base}/${typeDir.split("/").map(encodeItemPathSegment).join("/")}/${encodeItemPathSegment(id)}.toon`;
  return ` ([${escapeMarkdown(id)}](${url}))`;
}

/** Public GitHub issue/PR link from the item's provenance tag, or `undefined`.
 * `/issues/N` resolves to the PR view too, so one form covers issues and PRs. */
function githubItemRef(item: PmItem): string | undefined {
  const provenance = parseGithubProvenance(item.tags);
  if (!provenance) return undefined;
  const { owner, repo, number } = provenance;
  return ` ([#${number}](https://github.com/${owner}/${repo}/issues/${number}))`;
}

/** Render an item's id in the requested reference style, falling back to a
 * plain label whenever the chosen style lacks what it needs - an unset URL base
 * or missing GitHub provenance - so a reference never renders as a broken
 * link. */
function formatItemId(item: PmItem, options: GenerateChangelogOptions): string {
  if (!item.id) return "";
  const id = item.id;
  const style = options.itemRefStyle ?? "auto";
  switch (style) {
    case "label":
      return labelItemRef(id);
    case "toon":
      return options.itemUrlBase ? toonItemRef(item, id, options.itemUrlBase, options) : labelItemRef(id);
    case "github":
      return githubItemRef(item) ?? labelItemRef(id);
    case "auto":
    default:
      // Historical behavior: blob link when itemUrlBase is set, else a label.
      return options.itemUrlBase ? toonItemRef(item, id, options.itemUrlBase, options) : labelItemRef(id);
  }
}

/** Render an item's URL as a markdown link, emitting nothing for anything
 * unparseable or non-http. Embedded credentials, query strings, and fragments
 * are stripped so a tracker URL carrying a token cannot be published into a
 * changelog, and a literal `)` is escaped so it cannot terminate the link. */
function formatLink(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(toSingleLine(url));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return ` [link](${escapeLinkDestination(parsed.href)})`;
  } catch {
    return "";
  }
}

/** Protect the closing delimiter of a Markdown link. */
function escapeLinkDestination(url: string): string {
  return url.replace(/\)/g, "%29");
}

/** Read a field from an item, falling back to the same key under `metadata`,
 * because pm workspaces store it in either place depending on schema. */
export function getStringField(item: PmItem, field: "release" | "milestone"): string | undefined {
  const direct = item[field];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const fromMetadata = item.metadata?.[field];
  if (typeof fromMetadata === "string" && fromMetadata.trim()) return fromMetadata.trim();
  return undefined;
}

/** Compare keys for entries without completion fields by locale-independent code units. */
function compareItemText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Order completed entries first, newest completion first, retaining their
 * title/id tie breakers. Entries without completion timestamps follow by
 * creation time (newest first), then id. Missing or invalid creation dates
 * sort last. Invalid resolved completions follow valid completions and precede
 * entries without completion fields, retaining title/id ties. Only entries
 * without completion fields use code-unit text ties; completed entries retain
 * their existing locale comparisons. Metadata writes must never affect this order;
 * release-window placement continues to use {@link itemTimestamp}. */
function compareItems(a: PmItem, b: PmItem, renderingVersion: RenderingVersion = RENDERING_VERSION,
  lateRecordedClosures?: ReadonlyMap<PmItem, string>): number {
  if (!RENDERING_PROFILES[renderingVersion].completionOrder) {
    const aTime = Date.parse(itemTimestamp(a) ?? "");
    const bTime = Date.parse(itemTimestamp(b) ?? "");
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) return bTime - aTime;
    return a.title.localeCompare(b.title) || (a.id ?? "").localeCompare(b.id ?? "");
  }
  const aCompletion = resolveCompletionTimestamp({ completed_at: a.completed_at, closed_at: a.closed_at });
  const bCompletion = resolveCompletionTimestamp({ completed_at: b.completed_at, closed_at: b.closed_at });
  if (aCompletion.resolved !== bCompletion.resolved) return aCompletion.resolved ? -1 : 1;
  const aDate = Date.parse(lateRecordedClosures?.get(a) ?? (aCompletion.resolved ? aCompletion.timestamp : a.created_at) ?? "");
  const bDate = Date.parse(lateRecordedClosures?.get(b) ?? (bCompletion.resolved ? bCompletion.timestamp : b.created_at) ?? "");
  const aTime = Number.isNaN(aDate) ? -Infinity : aDate;
  const bTime = Number.isNaN(bDate) ? -Infinity : bDate;
  if (aTime !== bTime) {
    return bTime - aTime;
  }
  if (!aCompletion.resolved) return compareItemText(a.id ?? "", b.id ?? "") || compareItemText(a.title, b.title);
  return a.title.localeCompare(b.title) || (a.id ?? "").localeCompare(b.id ?? "");
}

/** Provenance of the timestamp used to place an item in a release window.
 * Extends the SDK's {@link CompletionTimestampSource} with two local outcomes
 * the SDK chain (`completed_at -> closed_at -> updated_at`) cannot express:
 * `"created_at"`, the final fallback pm-changelog keeps so legacy records that
 * predate the lifecycle fields stay placeable; and `"none"`, for an item that
 * carries no timestamp whatsoever. `"none"` is reported rather than folded into
 * `"created_at"` so the provenance counts never credit a field that supplied no
 * value. */
type CompletionProvenanceSource = CompletionTimestampSource | "created_at" | "none";

interface ResolvedItemCompletion {
  /** ISO timestamp selected for release-window placement. `undefined` only when
   * no timestamp field is present at all (the item is then unplaceable by time). */
  timestamp: string | undefined;
  /** Metadata field that supplied the timestamp. */
  source: CompletionProvenanceSource;
  /** `true` when the timestamp is an inferred fallback (`closed_at`,
   * `updated_at`, or `created_at`); `false` only for the authoritative
   * `completed_at`. */
  fallback: boolean;
}

/**
 * Resolve the timestamp used to place an item in a release window, together
 * with its provenance.
 *
 * Delegates the `completed_at -> closed_at -> updated_at` chain to the pm-cli
 * SDK's {@link resolveCompletionTimestamp} (GH-675) so pm-changelog and the
 * tracker agree on what counts as the authoritative completion time. Since
 * pm-cli 2026.8.3 the SDK result is the discriminated union
 * `CompletionTimestampResolution`: a resolved arm carrying
 * `timestamp`/`source`/`fallback`, and an unresolved arm (`resolved: false`)
 * proving that no lifecycle field supplied a value.
 *
 * The unresolved arm must never acquire a fabricated date: the SDK chain does
 * NOT consider `created_at`, so pm-changelog's existing `created_at` final
 * fallback is applied locally for legacy records that predate the lifecycle
 * fields (reported as inferred, `fallback: true`, `source: "created_at"`), and
 * an item carrying no timestamp of any kind is reported as `source: "none"`
 * with no timestamp, leaving it unplaceable by time rather than silently
 * dating it into a release.
 */
function resolveItemCompletion(item: PmItem): ResolvedItemCompletion {
  const resolution = resolveCompletionTimestamp({
    completed_at: item.completed_at,
    closed_at: item.closed_at,
    updated_at: item.updated_at,
  });
  if (resolution.resolved) {
    return { timestamp: resolution.timestamp, source: resolution.source, fallback: resolution.fallback };
  }
  if (item.created_at !== undefined) {
    return { timestamp: item.created_at, source: "created_at", fallback: true };
  }
  // No completion signal exists at all. Reporting this as a `created_at`
  // fallback would credit a field that supplied nothing, inflating
  // `inferred_sources.created_at` with items that carry zero evidence of when
  // the work landed - precisely the accuracy the provenance report exists to
  // provide. Such items reach here only when no time window is applied, since
  // `filterItemsByTime` otherwise excludes them.
  return { timestamp: undefined, source: "none", fallback: true };
}

function itemTimestamp(item: PmItem): string | undefined {
  return resolveItemCompletion(item).timestamp;
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]()#|>])/g, "\\$1");
}

/** Escape a title's markdown while leaving its code spans verbatim, so a title
 * quoting a flag as `` `--add` `` keeps rendering as code instead of having its
 * backticks escaped into literal text. An unterminated span is escaped as
 * ordinary text rather than swallowing the rest of the title. */
function escapeItemTitleMarkdown(value: string, matchFullFences = false): string {
  let result = "";
  let index = 0;
  while (index < value.length) {
    const start = value.indexOf("`", index);
    if (start === -1) {
      result += escapeItemTitleText(value.slice(index));
      break;
    }
    result += escapeItemTitleText(value.slice(index, start));
    const fence = value.slice(start).match(/^`+/)![0];
    let end = value.indexOf(fence, start + fence.length);
    if (matchFullFences) {
      while (end !== -1 && (value[end - 1] === "`" || value[end + fence.length] === "`")) {
        end = value.indexOf(fence, end + 1);
      }
    }
    if (end === -1) {
      if (matchFullFences) {
        result += escapeItemTitleText(fence);
        index = start + fence.length;
        continue;
      }
      result += escapeItemTitleText(value.slice(start));
      break;
    }
    result += value.slice(start, end + fence.length);
    index = end + fence.length;
  }
  return result;
}

/** Escape markdown control characters in a run of plain title text. An
 * underscore between two alphanumerics is left alone so `snake_case`
 * identifiers survive unescaped, while a delimiting one is escaped to stop it
 * opening emphasis. */
function escapeItemTitleText(value: string): string {
  const escaped = value.replace(/([\\`*[\]#|>])/g, "\\$1");
  return escaped.replace(/_/g, (underscore, index) => {
    const previous = escaped[index - 1] ?? "";
    const next = escaped[index + 1] ?? "";
    return /[A-Za-z0-9]/.test(previous) && /[A-Za-z0-9]/.test(next)
      ? underscore
      : "\\_";
  });
}

function toSingleLine(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
