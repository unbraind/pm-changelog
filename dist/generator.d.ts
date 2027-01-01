import { normalizeReleaseKey } from "./release-context.ts";
import { type RelocationEntry } from "./published-relocations.ts";
import type { ChangelogClaimSource, ChangelogStatusContext, ChangelogDocument, ChangelogEntryFrom, ChangelogReleaseWindow, ChangelogSelectionReport, ChangelogSection, ChangelogSummaryEntry, CreateChangelogOptions, DependencyCommit, GeneratedChangelog, GenerateChangelogOptions, MergeChangelogOptions, MergeChangelogResult, PmItem, PublishedSectionOmittedItems, ReadPmItemsOptions, SemverSuggestion, WriteChangelogOptions, WriteChangelogResult } from "./types.ts";
/** Rendering contract revision. Bump on every output-affecting change and retain
 * the preceding rules in this shared pipeline for exact check diagnostics. */
export declare const RENDERING_VERSION = "2026.12.26";
/** Previous output contract listed a pull request once for each issue it closed. */
export declare const PREVIOUS_RENDERING_VERSION = "2026.12.22";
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
export declare const RENDERING_PROFILES: {
    readonly "2026.12.26": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: true;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: true;
        readonly changedIn: "2026.12.26";
    };
    readonly "2026.12.22": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: true;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.26";
    };
    readonly "2026.12.19": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: true;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.22";
    };
    readonly "2026.12.18": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.19";
    };
    readonly "2026.12.13-2": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.18";
    };
    readonly "2026.12.13-1": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "newest-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.13-2";
    };
    readonly "2026.12.12-1": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "own-tag";
        readonly inheritedReferences: true;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.13-1";
    };
    readonly "2026.12.11-1": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "own-tag";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.12-1";
    };
    readonly "2026.12.4": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.11-1";
    };
    readonly "2026.11.29-1": {
        readonly metadataFirst: true;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.12.4";
    };
    readonly "2026.11.29": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: true;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.29-1";
    };
    readonly "2026.11.12": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: false;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.29";
    };
    readonly "2026.11.11": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: false;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: true;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.12";
    };
    readonly "2026.11.10": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: false;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: true;
        readonly modernMarkdown: false;
        readonly completionOrder: true;
        readonly emptyUnreleased: false;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.11";
    };
    readonly "2026.11.7": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: false;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: false;
        readonly modernMarkdown: false;
        readonly completionOrder: true;
        readonly emptyUnreleased: true;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.10";
    };
    readonly "2026.11.6": {
        readonly metadataFirst: false;
        readonly linkedDeliveries: false;
        readonly dependencySubject: RegExp;
        readonly dependencyDedupe: false;
        readonly contractFormatting: false;
        readonly modernMarkdown: false;
        readonly completionOrder: false;
        readonly emptyUnreleased: true;
        readonly releasedSections: "inherited";
        readonly inheritedReferences: false;
        readonly closingPullRequestOnce: false;
        readonly changedIn: "2026.11.7";
    };
};
/** Supported output contracts; package dependency upgrades need not bump these. */
export type RenderingVersion = keyof typeof RENDERING_PROFILES;
/** Older profiles survive subsequent current/previous rendering-version bumps. */
export declare const HISTORICAL_RENDERING_VERSIONS: ("2026.11.10" | "2026.11.11" | "2026.11.12" | "2026.11.29" | "2026.11.29-1" | "2026.11.6" | "2026.11.7" | "2026.12.11-1" | "2026.12.12-1" | "2026.12.13-1" | "2026.12.13-2" | "2026.12.18" | "2026.12.19" | "2026.12.22" | "2026.12.26" | "2026.12.4")[];
type PmCommand = {
    bin: string;
    argsPrefix: string[];
};
/** Complete replaceable boundaries used while resolving the installed pm CLI. */
export interface InstalledPmCommandResolutionDependencies {
    resolveManifestPath: () => string;
    readManifest: (path: string) => string;
    pathExists: (path: string) => boolean;
    nodeExecutable: string;
}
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
export declare function parseDependencyCommit(subject: string): DependencyCommit | undefined;
/** Extract the `owner`/`repo` pair from a GitHub `--item-url-base` URL, or
 * return `undefined` when the URL is not a `https://github.com/<owner>/<repo>/…`
 * URL. Used to derive PR links for dependency bullets. */
export declare function resolveGithubOwnerRepo(itemUrlBase: string): {
    owner: string;
    repo: string;
} | undefined;
/** Tagged regeneration could not establish a committed changelog source. */
export declare class MissingChangelogHistoryError extends Error {
    /** Keep the existing failure status when reported by a host command. */
    readonly exitCode = 1;
    /** Stable diagnostic shared by the standalone CLI and the pm host. */
    readonly code = "MISSING_CHANGELOG_HISTORY";
    /** Tell the caller how to select a committed custom changelog. */
    readonly remedy = "Pass --history-path with the repository-relative path of the committed changelog.";
    constructor(path: string);
}
/** Resolve history independently of the destination, allowing legacy in-place custom changelogs. */
export declare function resolveChangelogHistory(options: GenerateChangelogOptions, requested: string | undefined, output: string | undefined): string;
/** Render a changelog and return only its markdown. Convenience wrapper over
 * {@link createChangelog} for callers that do not need the selected sections. */
export declare function generateChangelog(options: CreateChangelogOptions): string;
/** Render a changelog, returning the markdown alongside the sections and item
 * count it was built from so a caller can report on the selection without
 * re-parsing its own output. */
export declare function createChangelog(options: CreateChangelogOptions, onClaim?: (source: ChangelogClaimSource) => void, renderingVersion?: RenderingVersion): GeneratedChangelog;
/** A requested release must survive the same selection used by every renderer. */
export declare class MissingRequestedReleaseError extends Error {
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
    constructor(version: string, report: ChangelogSelectionReport, missingRelease: number);
}
/**
 * True only when `--no-pending-release` removed the requested version's own pending window. A requested version that
 * already has a release tag has no pending window to suppress, so its section stays required even in historical mode;
 * otherwise `--limit 1` could print an older section as the requested one.
 */
export declare function requestedReleaseSuppressed(options: GenerateChangelogOptions): boolean;
/** Validate before output or side effects, using the renderers' canonical selector. */
export declare function assertRequestedRelease(options: GenerateChangelogOptions, allowPublished?: boolean): void;
/** Export the existing Git selection as an atomic, reviewable input file. */
export declare function exportChangeReceipts(path: string, options: GenerateChangelogOptions & Pick<WriteChangelogOptions, "check" | "checkPending" | "checkPreview">): {
    changes: number;
};
/**
 * OPT-IN (`--changelog-json`): build a structured representation of the
 * changelog (releases -> sections -> items) for downstream tooling. This is
 * deliberately distinct from the `--json` CLI summary (action/bytes/changed)
 * and from the `changelog export --format json` payload (which wraps markdown).
 * It applies the same filtering, limiting and grouping as the markdown path so
 * the two stay in sync, but emits structured data instead of rendered text.
 * Source-item attribution ledgers request each eligible record to retain its individual declarations.
 */
export declare function buildChangelogDocument(options: GenerateChangelogOptions, projection?: "entries" | "source-items"): ChangelogDocument;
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
export declare function createChangelogSummary(options: GenerateChangelogOptions, publishedHeadings?: boolean): ChangelogSummaryEntry[];
/**
 * Format one summary entry as stable bracketed text for agent scanning:
 * `[version] category: title (id)`.
 */
export declare function formatSummaryLine(entry: ChangelogSummaryEntry): string;
/**
 * Splice a freshly generated release section into an existing changelog.
 *
 * A release already present is replaced in place rather than duplicated, and a
 * new one is inserted directly beneath the title so history stays newest-first.
 * The reported action distinguishes an unchanged file from a rewritten one,
 * which is what lets `--check` fail only on real drift.
 */
export declare function mergeChangelog(existingMarkdown: string | undefined, generatedMarkdown: string, options?: MergeChangelogOptions, renderingVersion?: RenderingVersion): MergeChangelogResult;
/** Build the canonical, unbounded `pm list` argv used to read a workspace.
 * `--pm-path` is unshifted ahead of the caller's global arguments because pm
 * rejects it in trailing position. The host-owned output controls follow the
 * caller arguments so a conflicting `pmArgs` value cannot silently re-bound a
 * correctness-critical whole-tracker read. `--full` is list-local: `--all`
 * controls row scope, but no longer selects full fields on pm >=2026.10.18.
 * Strict, unbounded source reads supply the proof required by SDK certification. */
export declare function buildPmListArgs(options?: ReadPmItemsOptions): string[];
/** The read of this package as a shell command, for messages about a missing or incomplete capture. */
export declare const PM_CAPTURE_COMMAND: string;
/** Resolve the installed pm CLI entry point without consulting or changing the
 * process-level command memo. Supplying the complete dependency set lets tests
 * drive manifest and filesystem failures directly; production callers use the
 * real module resolver, filesystem, and current Node executable by default. */
export declare function resolveInstalledPmCommand(dependencies?: InstalledPmCommandResolutionDependencies): PmCommand;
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
export declare function readPmItems(options?: ReadPmItemsOptions): PmItem[];
/** Use opaque release blocks except in historical renderers and mutable milestone views. */
export declare function preservesPublishedBlocks(options: GenerateChangelogOptions, renderingVersion?: RenderingVersion): boolean;
/** Run a read-only Git listing; a failed one, such as an unknown tag or no Git at all, lists nothing. */
export declare function gitLines(gitCwd: string, args: readonly string[]): string[];
/** The tags marking each commit HEAD's first parents pass through, newest first. */
export declare function firstParentTags(gitCwd: string): string[][];
/** A declared source must resolve to an eligible published copy, without fallback. */
export declare class InvalidSectionOverrideError extends Error {
    /** Keep the existing failure status when reported by a host command. */
    readonly exitCode = 1;
    /** Stable diagnostic for standalone and hosted callers. */
    readonly code = "INVALID_PUBLISHED_SECTION_OVERRIDE";
    /** Make the repository setting easy to locate in a failed check. */
    readonly remedy = "Review pmChangelog.publishedSectionOverrides in the repository root package.json and fetch release tags.";
}
/** Match an SDK window or a declared full ref to the exact Git tag name. */
export declare function shortTag(tag: string): string;
/** Surface removable overrides without changing the check verdict or Markdown.
 * The advisory omitted-items receipt names what a preserved published section
 * silently drops; the key stays absent when nothing was omitted. */
export declare function publishedSectionReceipt(selection: GeneratedChangelog["publishedSectionOverrides"], omitted?: readonly PublishedSectionOmittedItems[]): Record<string, unknown>;
/** One actionable `--explain` hint per published section that silently drops
 * items, naming a bounded sample of the ids and the remedy. */
export declare function publishedSectionOmissionHints(omitted: readonly PublishedSectionOmittedItems[] | undefined): string[];
/** Add source occurrences in subsection order while keeping every byte of the current block. */
export declare function restorePublishedEntries(version: string, current: string, source: string): {
    markdown: string;
    missing: RelocationEntry[];
};
/** Render a standalone export with the same published release bytes as a file write. */
export declare function createChangelogExport(options: GenerateChangelogOptions): GeneratedChangelog;
/** Test whether normal regeneration can produce the expected check output. */
export declare function regenerationClearsCheck(existing: string, expected: string, options: WriteChangelogOptions): boolean;
/** Update Unreleased and insert new releases while preserving published blocks.
 * File checks verify selected tagged sections against fresh renders. Prepend
 * checks also compare selected note bodies without tag evidence. */
export declare function writeChangelog(options: WriteChangelogOptions, renderingVersion?: RenderingVersion): WriteChangelogResult;
/** Parse caller-supplied pm JSON, preserving receipt-free intentional subsets.
 * Envelopes with explicit read metadata are inspected by the public SDK before
 * their items can reach generation. Defaults adapt missing legacy proof fields
 * solely for this explicit-signal inspection; they do not certify the document
 * as the whole workspace. Caller status/date selection is outside this policy.
 * Bare arrays and receipt-free `{ items }` documents remain caller-owned subsets.
 * @throws {IncompleteListAllError} when supplied receipts cannot prove intact delivery. */
export declare function parsePmItemsJson(raw: string): PmItem[];
/** Typed failure for a whole-tracker `pm list` answer whose completeness receipt
 * proves the answer is not the whole workspace. Thrown (never logged) so the
 * CLI exits non-zero instead of writing a changelog built from half the
 * history. Carries the tripped signals and the count/total split for callers
 * that render the failure themselves. */
export declare class IncompleteListAllError extends Error {
    /** Keep the existing failure status when reported by a host command. */
    readonly exitCode = 1;
    /** The receipt signals that tripped, one per checked flag. */
    readonly signals: readonly string[];
    /** The `count` field of the refused envelope, when it carried a number. */
    readonly count: number | undefined;
    /** The `total` field of the refused envelope, when it carried a number. */
    readonly total: number | undefined;
    constructor(signals: readonly string[], envelope?: Record<string, unknown>);
}
/** Parse a whole-tracker list through the SDK's complete-list contract.
 * Canonical hosts may omit read_output when nothing was compacted; adapt only
 * that absent receipt, leaving explicit receipts and workspace scope intact.
 * Caller-selected subsets belong to parsePmItemsJson instead. SDK finding
 * codes replace package-local diagnostics; certification now also refuses
 * filtered, non-strict, projected, duplicate-ID and session-shaped reads.
 * @throws {IncompleteListAllError} when the SDK cannot certify intact delivery.
 * @throws {SyntaxError} when the answer is not valid JSON. */
export declare function parseListAllItemsJson(raw: string): PmItem[];
/** Resolve declared release identities to the same windows during discovery and rendering. */
export declare function releaseWindowPins(windows: readonly ChangelogReleaseWindow[], suppressedPendingRelease?: string): ReadonlyMap<string, string>;
/** Return the explicit suppression identity, or the non-enumerable identity
 * carried by an array returned directly from `resolveReleaseTagWindows`.
 * Explicit generator input wins so copied/serialized arrays remain supported
 * through `resolveReleaseTagWindowResolution`. */
export declare function getSuppressedPendingRelease(options: GenerateChangelogOptions): string | undefined;
/** Supply uncombined source occurrences while Git verifies each record's release membership. */
export declare function sourceReleaseSections(options: GenerateChangelogOptions): ChangelogSection[];
export { normalizeReleaseKey };
type DestinationReleaseMembership = WeakMap<ReadonlyMap<string, string | null>, ReadonlyMap<PmItem, string | null>>;
/** The placement of each record that the release resolver supplied. It takes precedence over a new-entry pin. */
export declare const destinationReleaseMembership: DestinationReleaseMembership;
/** Convert epoch milliseconds to the whole-second granularity of release windows. */
export declare function toSecond(ms: number): number;
/** An inclusive tag cutoff covers the full second used by Git. */
export declare function timestampAtOrBeforeTag(value: number, tag: number): boolean;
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
export declare function compareVersionHeadings(a: string, b: string, fallback: string): number;
/** Order two version strings segment by segment, comparing numerically where
 * both segments are numbers so `1.10.0` sorts above `1.9.0`, and lexically
 * otherwise so prerelease suffixes still order deterministically. */
export declare function compareVersionStrings(a: string, b: string): number;
interface MarkdownHeadingMatch {
    index: number;
    end: number;
    heading: string;
    marker: "#" | "##";
    atx: boolean;
}
/** Read top-level ATX and setext headings with their original source bounds.
 * Historical profiles retain their original unindented ATX spelling. */
export declare function findMarkdownHeadings(markdown: string, marker: "#" | "##" | "both", renderingVersion?: RenderingVersion): MarkdownHeadingMatch[];
/** A standing note and the cut that supplied its evidence. Null means the heading has no release window.
 * `shared` marks a match by an issue link alone, where every note with that link names a record by its id. */
export type StandingCloseNote = {
    heading: string | null;
    provenance: "tag" | "committed" | "draft" | "destination";
    time: number;
    windowTime?: number;
    tag?: string;
    placement?: boolean;
    origin?: number;
    sectionKey?: string;
    shared?: boolean;
    selected?: true;
};
/** Find the latest released occurrence of each item mentioned in release
 * bullets. Tag or milestone cutoffs take precedence over a display date. */
export declare function publishedChangelogItems(options: WriteChangelogOptions, windows?: readonly ChangelogReleaseWindow[], verifyTagged?: boolean, reopenedItems?: ReadonlySet<PmItem>, { destination }?: {
    destination?: string;
}): {
    items: ReadonlyMap<PmItem, number>;
    destinationItems: ReadonlyMap<PmItem, string | null>;
    untaggedOrigins: ReadonlyMap<PmItem, number>;
    standing: ReadonlyMap<PmItem, readonly StandingCloseNote[]>;
    cutTags: ReadonlyMap<PmItem, ReadonlySet<string>>;
    newestDate: string | undefined;
};
/** Extract heading identity and reuse release placement's zero-padding normalization,
 * while keeping malformed caller input on a bounded linear path. */
export declare function normalizeReleaseHeadingKey(heading: string): string;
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
export declare function formatInferredSources(sources: Record<string, number>): string;
/** Validate the explicit entry source for standalone and extension commands. */
export declare function parseChangelogEntryFrom(value: string): ChangelogEntryFrom;
/** Render only recorded resolution prose; callers decide whether missing prose permits a fallback. */
export declare function resolveChangelogResolution(item: PmItem): string | undefined;
/** Advisory check diagnostics for visible closed Fixed items lacking resolution
 * prose. The conservative English heuristic recognizes present-tense failures
 * and broken states; it is not a grammar validator. Grouping by another field
 * has no Fixed heading and therefore emits no warning. */
export declare function lintChangelogEntries(options: GenerateChangelogOptions): string[];
/**
 * OPT-IN (`--suggest-semver`): classify the in-scope items into breaking /
 * feature / fix / other and recommend a semver bump. Emitted as JSON or a
 * footer note; never alters default markdown.
 */
export declare function suggestSemver(options: GenerateChangelogOptions): SemverSuggestion;
/**
 * The items that actually render for the given options: the union of all
 * visible release-section items after filtering, empty-section pruning and
 * `--limit`/`--since-version` narrowing. Exposed so semver suggestions and the
 * structured `--changelog-json` document classify the same set the markdown
 * emits (GH #28).
 */
export declare function visibleChangelogItems(options: GenerateChangelogOptions): PmItem[];
/**
 * OPT-IN (`--explain`): return machine-readable diagnostics showing how input
 * items moved through title/status/time/release-window filters and visibility
 * narrowing (`--limit`/`--since-version`). Designed for agent/operator UX when
 * output is unexpectedly empty or smaller than expected.
 */
export declare function explainChangelogSelection(options: GenerateChangelogOptions): ChangelogSelectionReport;
/** Classify an explicit item set into a semver bump, excluding non-change and
 * neutral closures even when the caller has not applied option-driven filtering. */
export declare function suggestSemverForItems(items: PmItem[], context?: ChangelogStatusContext): SemverSuggestion;
/** Read a field from an item, falling back to the same key under `metadata`,
 * because pm workspaces store it in either place depending on schema. */
export declare function getStringField(item: PmItem, field: "release" | "milestone"): string | undefined;
//# sourceMappingURL=generator.d.ts.map