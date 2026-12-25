import type { ChangeFacet } from "./audience-contracts.ts";
import type { ChangeReceiptDocument } from "./change-receipts.ts";
import type { ContractChange } from "./contract-changes.ts";
import type { RuntimeStatusRegistry } from "@unbrained/pm-cli/sdk";
/** Lifecycle state of a pm item. The trailing `string` keeps custom workspace
 * statuses assignable, since pm lets a project define its own vocabulary and a
 * closed union would reject items this package must still be able to read. */
export type PmItemStatus = "open" | "in_progress" | "blocked" | "closed" | "canceled" | "draft" | string;
/** One tracker row as read from a pm workspace, the unit a changelog entry is
 * built from. Nearly every field is optional because the shape is whatever `pm
 * list --json` emitted, which varies by workspace schema and pm version; only
 * `title` is depended on unconditionally. */
export interface PmItem {
    /** Explicit contract metadata; incomplete historical values remain readable and auditable. */
    contract_change?: unknown;
    /** Audience-tagged publishing facets persisted in core item metadata. */
    change_facets?: ChangeFacet[];
    id?: string;
    title: string;
    body?: string;
    /** Resolution prose recorded by pm close or pm update --close-reason. */
    close_reason?: string;
    /** Recorded resolution and observed delivery result from the tracker SDK. */
    resolution?: string;
    actual_result?: string;
    /** SDK linked files/tests and integration delivery links; validated at runtime. */
    files?: unknown;
    tests?: unknown;
    links?: unknown;
    /** Native dependencies and importer provenance used when projecting linked deliveries. */
    dependencies?: unknown;
    github_url?: unknown;
    github_number?: unknown;
    github_import?: unknown;
    github_link_only?: unknown;
    /** Original closure receipt recorded by the GitHub importer. */
    github_close_reason?: unknown;
    /** Long-form prose. In pm workspaces the item body is stored in
     * `description`; `body` is frequently empty. The opt-in `--body-preview`
     * feature falls back to this when `body` is empty. Never affects default
     * output. */
    description?: string;
    status?: PmItemStatus;
    priority?: number;
    type?: string;
    /** Canonical tracker folder from pm schema metadata, populated by readPmItems. */
    itemFolder?: string;
    tags?: string[];
    release?: string;
    milestone?: string;
    /** Optional explicit breaking-change flag. Consulted only by the opt-in
     * `--breaking-changes` / `--suggest-semver` features; never affects default
     * output. */
    breaking?: unknown;
    metadata?: Record<string, unknown>;
    url?: string;
    /** Person an item is assigned to. Surfaced in the optional Contributors
     * section (`--contributors`); never affects default output. */
    assignee?: string;
    /** Person who authored an item. Used as a Contributors fallback when no
     * assignee is set. Never affects default output. */
    author?: string;
    created_at?: string;
    updated_at?: string;
    closed_at?: string;
    /** Actual work completion time. Preferred over tracker close time for release windows. */
    completed_at?: string;
    due_date?: string;
}
/** Optional facts attached to a projected changelog entry. */
export interface ChangelogEntryReferences {
    /** Tracker identity and an optional verified public URL for a paired delivery. */
    linked_issue?: {
        mirror_id: string;
        url?: string;
    };
    /** Earlier published release declared by a late-recorded closure in a fresh section. */
    late_declared_release?: string;
}
/** OPT-IN (`--summary`): a compact one-line-per-change entry for quick agent
 * scanning. Each entry pairs a release heading with the category/group and the
 * item title/id, so agents can ingest changes without parsing full markdown. */
export interface ChangelogSummaryEntry extends ChangelogEntryReferences {
    /** Release heading (e.g. "1.2.0 - 2026-05-17" or "Unreleased - 2026-05-17"). */
    heading: string;
    /** Normalized version key (e.g. "1.2.0"), or undefined for Unreleased. */
    version?: string;
    /** Category or field-group heading the item falls under (Added/Fixed/Feature/...). */
    category: string;
    id?: string;
    title: string;
    type?: string;
    status?: string;
}
/** Which item field separates one top-level changelog section from the next. */
export type ChangelogGroupBy = "version" | "release" | "milestone";
/** Item field preferred for entry prose, with title as the fallback. */
export type ChangelogEntryFrom = "title" | "close_reason";
/** Within-release grouping selector for the opt-in `--section-by` flag.
 * `"category"` is the default and reproduces the historical
 * keep-a-changelog grouping (Added/Changed/Fixed/...) byte-for-byte. */
export type ChangelogSectionBy = "category" | "type" | "status" | "label";
/** How pm item IDs are rendered as references in generated changelog entries,
 * controlled by the opt-in `--item-ref-style` flag.
 * - `"auto"` (default): an internal `.toon` blob link when `itemUrlBase` is set,
 *   otherwise a neutral `(id)` label. Reproduces the historical behavior exactly.
 * - `"label"`: always a neutral `(id)` label — never a link. Safe for changelogs
 *   published to a public registry, where internal `.agents/pm/...` blob URLs leak
 *   tracker structure and may 404.
 * - `"toon"`: force the internal `.toon` blob link (requires `itemUrlBase`; falls
 *   back to a label when `itemUrlBase` is unset).
 * - `"github"`: render a public GitHub issue/PR link derived from the item's
 *   `gh:owner/repo#number` provenance tag (as written by pm-github); items lacking
 *   a valid provenance tag fall back to a neutral label. */
export type ChangelogItemRefStyle = "auto" | "label" | "toon" | "github";
/** One release's heading plus the time span whose items belong under it.
 * Generating from an ordered list of these is what produces a full historical
 * changelog in a single pass instead of one invocation per tag. */
export interface ChangelogReleaseWindow {
    heading: string;
    /** Git tag name (e.g. "v1.2.0") for this window. When set, items whose
     * `release` field matches this tag are bucketed here regardless of their
     * timestamps, eliminating duplicates from `pm update --release` bumping
     * `updated_at` after the tag was created. */
    releaseTag?: string;
    /** A tracker milestone reuses the release tag field for attribution, not Git. */
    trackerMilestone?: true;
    /** This window represents a prepared release without a matching Git tag. */
    pending?: true;
    /** Git revision that holds this release when `releaseTag` has no local ref. */
    revision?: string;
    since?: string;
    sinceExclusive?: boolean;
    until?: string;
}
/** Lifecycle context shared by admission, closure evidence, classification and output counts. */
export interface ChangelogStatusContext {
    /** Configured SDK roles for live rows; omitted contexts use SDK defaults. */
    statusRegistry?: RuntimeStatusRegistry;
    /** Captured per-item done-role meaning, authoritative even with explicit filters. */
    statusSelection?: ReadonlyMap<string, boolean>;
    /** Frozen diagnostic omissions, independent of release ownership and live row selection. */
    omittedNonChangeIds?: ReadonlySet<string>;
}
/** Everything shaping a rendering. Opt-in presentation never bypasses closure evidence or non-change exclusions. */
export interface GenerateChangelogOptions extends ChangelogStatusContext {
    items: PmItem[];
    /** Lowercase owner/repo keys whose public visibility the SDK caller has verified.
     * Linked issue URLs require this scope and includeLinks, and label style omits them. */
    publicGithubRepositories?: ReadonlySet<string>;
    /** OPT-IN: prefer close_reason for entry prose; blank/absent values use title. */
    entryFrom?: ChangelogEntryFrom;
    title?: string;
    version?: string;
    date?: string;
    since?: string;
    until?: string;
    includeStatuses?: string[];
    groupBy?: ChangelogGroupBy;
    /** Ordered release windows (`--all-release-tags`), newest first. Two
     * spellings are deliberately distinct: `undefined` (or omitted) means no
     * window history was supplied, so generation falls back to the single
     * version section; a supplied-but-empty list means the caller resolved the
     * windows and none exist. An empty array is deliberate only when accompanied
     * by `suppressedPendingRelease` or when it is the identity-bearing array
     * returned directly by `resolveReleaseTagWindows`; otherwise it represents
     * absent history and preserves items under the single-section fallback. */
    releaseWindows?: ChangelogReleaseWindow[];
    /** Verified item-id to release-window heading corrections from
     * resolveGitReleaseMembership. Null means no supplied window contains the
     * item. Explicit item release declarations take precedence; absent entries
     * keep timestamp placement. Never changes the input tracker metadata. */
    releaseMembership?: ReadonlyMap<string, string | null>;
    /** Tracker history evidence for unpublished, backdated close occurrences. */
    lateRecordedClosures?: ReadonlyMap<PmItem, string>;
    /** A lower bound inferred from the previous tag may admit unpublished backlog.
     * An explicit since cutoff must still apply to the tracker-recorded timestamp. */
    admitLateBacklog?: boolean;
    /** OPT-IN: the pending release tag whose window was suppressed from
     * `releaseWindows` — what `resolveReleaseTagWindowResolution` reports for
     * `pendingRelease: false`, forwarded by the CLI and extension. An item
     * whose `release` field declares this release is routed to the
     * `Unreleased` window instead of being placed by timestamp into an
     * unrelated older release. Unmatched declarations that were NOT suppressed
     * keep their historical timestamp-based placement, so stale or misspelled
     * declarations in ordinary repositories are unaffected. Absent → no
     * declaration is treated as suppressed. */
    suppressedPendingRelease?: string;
    /** Keep empty versioned release sections; empty Unreleased sections are always omitted. */
    includeEmpty?: boolean;
    includeLinks?: boolean;
    /** Base URL used to construct clickable links for pm item IDs.
     * When set, each item ID in the changelog becomes a hyperlink:
     * `[pmc-abc]({itemUrlBase}/{registeredFolder}/pmc-abc.toon)` */
    itemUrlBase?: string;
    /** Registry type_to_folder map for caller-supplied custom items. */
    itemTypeFolders?: Readonly<Record<string, string>>;
    /** OPT-IN: how pm item IDs are rendered as references. Absent → `"auto"`, which
     * reproduces the historical behavior (blob link when `itemUrlBase` is set, else a
     * neutral label). See {@link ChangelogItemRefStyle}. */
    itemRefStyle?: ChangelogItemRefStyle;
    /** OPT-IN: within-release grouping. Absent or `"category"` reproduces the
     * historical keep-a-changelog grouping byte-for-byte. */
    sectionBy?: ChangelogSectionBy;
    /** OPT-IN: when true, map category-style headings to Conventional-Commits
     * headings (Features/Bug Fixes/Documentation/...). Only takes effect with
     * the default `sectionBy: "category"` grouping. Absent → headings unchanged. */
    conventional?: boolean;
    /** OPT-IN: append a "Contributors" list per release, derived from item
     * assignee (falling back to author), in case-insensitive lexical order.
     * Case-only aliases use a deterministic spelling. Absent → no section. */
    contributors?: boolean;
    /** OPT-IN: keep only the most recent N release sections. Applies only when
     * `releaseWindows` produced the sections. Absent/0 → all releases. */
    limit?: number;
    /** OPT-IN: keep only release sections at or newer than this version.
     * Applies only when `releaseWindows` produced the sections (the `Unreleased`
     * section is always kept). Absent → all releases. */
    sinceVersion?: string;
    /** OPT-IN: when true, emit an extra `### Breaking Changes` group per release
     * listing items detected as breaking (type/tag/title contains "breaking", or
     * a truthy `breaking` flag), in completion-first then creation/id order.
     * Absent → no Breaking Changes section. */
    breakingChanges?: boolean;
    /** OPT-IN: append the first N characters of each item's body/description to
     * its changelog entry (single-lined, escaped). Absent/0 → bodies omitted. */
    bodyPreview?: number;
    /** OPT-IN: prefix category headings with a conventional emoji
     * (Added 🎉, Fixed 🐛, ...). Absent → headings unprefixed. */
    emojiPrefix?: boolean;
    /** OPT-IN: append compact item metadata (`type`, `status`, `priority`,
     * `release`, `milestone`) to each bullet. Absent → metadata omitted. */
    includeMetadata?: boolean;
    /** OPT-IN: include a suggested semver bump in the `--changelog-json`
     * document. Never alters default markdown. Absent → no suggestion emitted. */
    suggestSemver?: boolean;
    /** OPT-IN: honor an item's `release` field (or `metadata.release`) when a
     * single version window is generated, matching what `releaseWindows`
     * (`--all-release-tags`) already does. An item that declares a release is
     * pinned to that release: it is kept when the release matches `version` (no
     * matter what its timestamps say) and dropped otherwise. Absent → the release
     * field is ignored outside `releaseWindows`, reproducing historical behavior.
     *
     * This is what lets a tracker closed long after its fix shipped stay out of
     * the current release: `pm update <id> --release <shipped-version>` records
     * where the work actually landed, and generation stops trusting `closed_at`. */
    respectItemRelease?: boolean;
    /** OPT-IN: drop items carrying any of these tags from every generation path,
     * giving repos an ignore convention (e.g. `changelog:ignore`) for pm items
     * that are legitimately tracked but are not user-facing package changes.
     * Matching is case-insensitive and trims surrounding whitespace.
     * Absent/empty → no items are excluded by tag. */
    excludeTags?: string[];
    /** True adds Dependabot-shaped git notes to every window. False disables git notes.
     * Absent adds only non-merge Dependabot subjects to itemless pending windows,
     * and tagged itemless windows whose changelog at the tag already contains the
     * version heading. Windows with items are unchanged. Requires gitCwd. */
    dependencyUpdates?: boolean;
    /** Asserted dependency changes. The existing itemless Git default still applies. */
    changeReceipts?: ChangeReceiptDocument;
    /** False when a command inferred the version rather than naming it explicitly. */
    receiptVersionExplicit?: false;
    /** An explicit lower time bound (the `--since` flag) for every receipt row, the counterpart of
     * `dependencyCutoff`. A bound derived from a release tag belongs in `since` or a release window. */
    receiptSince?: string;
    /** Allow the exact calendar-version heading generated before a release tag
     * exists, when a file check can also render the tag-based heading. */
    dateFromVersion?: boolean;
    /** Explicit all-tags pending timestamp, such as `--until`. The calendar
     * heading is eligible only when this timestamp would render the same date. */
    versionDateHeadingTimestamp?: string;
    /** Single-window context has verified that the requested release tag is pending.
     * History mode derives pending windows from a releaseTag with no until bound. */
    pendingRelease?: boolean;
    /** Working directory for git commands used by `--dependency-updates`.
     * Git resolves the repository root from any subdirectory, so the pm project
     * root or `process.cwd()` suffices. Absent → dependency commits cannot be
     * read even when `dependencyUpdates` is set. */
    gitCwd?: string;
    /** Publication source used for exact committed release blocks and dependency notes.
     * Defaults to the repository's CHANGELOG.md, independent of the output path.
     * Explicit relative SDK paths are relative to gitCwd. Absolute paths are supported. */
    changelogPath?: string;
    /** Git ref (the previous release tag) the single-window `--dependency-updates`
     * range starts after, from `--since-previous-tag`. Absent → the range falls
     * back to the `since` timestamp. */
    dependencySinceRef?: string;
    /** Git ref (the release tag) the single-window `--dependency-updates` range
     * ends at, from `--until-release-tag`. Absent, or not yet created because the
     * release is still pending → `HEAD`. */
    dependencyUntilRef?: string;
    /** An explicit upper time bound (the `--until` flag) applied to the
     * single-window `--dependency-updates` range even when tags make it exact,
     * as it cuts off items. A bound derived from the release tag is not a cutoff:
     * the tag already ends the range, and a skewed commit date inside it must
     * not drop a bump. */
    dependencyCutoff?: string;
}
/** A truthy `breaking` flag may live directly on a pm item or in its metadata.
 * Used only by the opt-in `--breaking-changes` / `--suggest-semver` features. */
export interface PmItemBreakingFlag {
    breaking?: unknown;
}
/** Size of version increment a release's items imply, `"none"` when nothing
 * user-facing changed. */
export type SemverBump = "major" | "minor" | "patch" | "none";
/** Result of the opt-in `--suggest-semver` analysis. Emitted as JSON / footer
 * note only; never alters default markdown. */
export interface SemverSuggestion {
    bump: SemverBump;
    reason: string;
    counts: {
        breaking: number;
        feature: number;
        fix: number;
        other: number;
    };
}
/** Receipt for one original entry credited to its reviewed published release. */
export type PublishedSectionRelocation = {
    markdown: string;
    targetVersion: string;
    targetTag: string;
    targetHeading: string;
    action: "relocated" | "already_present";
};
/** A reviewed source for a released section. Redundant entries can be removed. */
export type PublishedSectionOverride = {
    version: string;
    tag: string;
    redundant: boolean;
    /** Own release tag supplying the heading date, when selected independently of the body tag. */
    headingTag?: string;
    /** Number of missing bullets inserted by an additive override. */
    restoredEntryCount?: number;
    restoredHeading?: {
        previous: string;
        restored: string;
    };
    displacedEntries?: PublishedSectionRelocation[];
};
/** Item ids a preserved published section silently drops: the release window
 * attributes them to the version, but the published text does not list them.
 * Advisory only; the written Markdown and every exit code stay unchanged. */
export type PublishedSectionOmittedItems = {
    version: string;
    ids: readonly string[];
};
/** Present only when this render selected explicitly configured tag copies. */
interface PublishedSectionSelection {
    publishedSectionOverrides?: readonly PublishedSectionOverride[];
    /** Per published release, the item ids its preserved section omits. */
    publishedSectionOmittedItems?: readonly PublishedSectionOmittedItems[];
}
/** Rendered markdown plus the structure it came from, so a caller can inspect
 * what was selected without re-parsing the text it just produced. */
export interface GeneratedChangelog extends PublishedSectionSelection {
    /** Advisory diagnostics for selected closed items missing from publication output. */
    warnings?: readonly string[];
    markdown: string;
    sections: ChangelogSection[];
    itemCount: number;
    /** Closed non-change records omitted before release selection. */
    excludedNonChangeCount: number;
}
/** Whether a write rebuilds the whole file or splices one release on top of the
 * existing history. */
export type ChangelogOutputMode = "replace" | "prepend";
/** What full generation would do to the destination file. */
export type ChangelogMergeAction = "created" | "inserted" | "replaced" | "unchanged";
/** Scope and excerpt options for the public Markdown drift diagnostic. */
export interface ChangelogDriftOptions {
    /** Include Unreleased and prepared notes, like --check-pending. Defaults to false. */
    checkPending?: boolean;
    /** Also treat this release heading (without the Markdown marker) as pending. */
    pendingReleaseHeading?: string;
    /** Withhold anonymous row excerpts containing links, like --no-check-diff. */
    hideRowLinks?: boolean;
}
/** Observable kind of drift, independent of check exit status or rendering version. */
export type ChangelogDriftVerdict = "order_only" | "membership_changed" | "membership_uncertain" | "other";
/** One-based bullet position across all groups within the indicated release. */
export type ChangelogDriftPosition = {
    section: string;
    row: number;
};
/** Sampled bullet movement within or between releases. */
export type ChangelogDriftRow = {
    /** Primary explicit TOON ID, or null for a row matched by text. */
    item: string | null;
    /** Explicit IDs when multiple IDs identify the same move. */
    items?: string[];
    /** Bounded excerpt for a move without an explicit ID. */
    text?: string;
    before: ChangelogDriftPosition;
    after: ChangelogDriftPosition;
};
/** JSON-serializable observation of drift between two rendered changelogs. */
export interface ChangelogDriftResult {
    verdict: ChangelogDriftVerdict;
    /** True when at least one item addition or removal is confirmed. */
    membership_changed: boolean;
    /** Bounded sample of changed release headings. */
    changed_releases: string[];
    /** Bounded sample of moved bullets, including cross-release moves. */
    rows: ChangelogDriftRow[];
}
/** Settings for splicing a generated section into existing markdown. */
export interface MergeChangelogOptions {
    title?: string;
}
/** Merged markdown plus what the merge did, where `changed` is the signal a
 * drift check acts on. */
export interface MergeChangelogResult extends PublishedSectionSelection {
    /** Released sections whose effective link destinations differ due to preamble definitions. */
    referenceDrift?: readonly string[];
    markdown: string;
    action: ChangelogMergeAction;
    changed: boolean;
}
/** How to invoke pm when loading items: which workspace, which binary, and the
 * subprocess limits. Exists because generation shells out to the real pm CLI
 * rather than reading `.toon` files directly, so the workspace's own schema and
 * merge semantics stay authoritative. */
export interface ReadPmItemsOptions {
    pmRoot?: string;
    /** Native executable or JavaScript entry (.js, .mjs, .cjs) launched through Node. */
    pmBin?: string;
    pmArgs?: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
    /**
     * Pass `--include-body` to the canonical whole-tracker `pm list` read so each row carries its body.
     * Required for `--body-preview` to render real body content (GH #27); the
     * field is otherwise omitted from list output.
     */
    includeBody?: boolean;
}
/** Read-only publication checks shared by the CLI and the SDK. */
export interface ChangelogCheckOptions {
    check?: boolean;
    /** Strict read-only check including Unreleased and prepared release notes. */
    checkPending?: boolean;
    /** Refuse a check that reports selected closed items missing from the publication. */
    failOnOmitted?: boolean;
}
/** Generation options for a changelog projection with optional omission checking. */
export type CreateChangelogOptions = GenerateChangelogOptions & ChangelogCheckOptions;
/** Generation options plus the destination and write mode. Setting `check`
 * turns the write into a comparison that reports drift without touching disk,
 * which is how CI gates a stale committed changelog. */
export interface WriteChangelogOptions extends CreateChangelogOptions {
    output?: string;
    mode?: ChangelogOutputMode;
    /** Return the proposed Markdown even when the file is missing a recoverable pending entry. */
    checkPreview?: boolean;
    /** Validate the final Markdown before writing it or returning the plan. */
    validateMarkdown?: (markdown: string) => void;
}
/** What a write produced: the destination, the markdown, and whether anything
 * actually differed from what was already on disk. */
export interface WriteChangelogResult extends PublishedSectionSelection {
    /** Advisory diagnostics for selected closed items missing from publication output. */
    warnings?: readonly string[];
    /** Released sections whose effective link destinations differ due to preamble definitions. */
    referenceDrift?: readonly string[];
    /** Advisory when a check accepts a difference confined to pending notes. */
    classification?: "pending_only";
    /** Advisory naming the prepared version when its notes differed. */
    message?: string;
    output: string;
    markdown: string;
    action: ChangelogMergeAction;
    /** In check mode, whether drift fails the requested comparison. */
    changed: boolean;
    itemCount: number;
    /** Closed non-change records omitted before release selection. */
    excludedNonChangeCount: number;
    bytes: number;
}
/** A parsed Dependabot commit subject, used by the opt-in
 * `--dependency-updates` feature to render a `### Dependencies` section for
 * release windows that contain only dependency bumps and no closed pm items.
 * Non-Dependabot subjects are ignored during collection. */
export interface DependencyCommit {
    /** Full git commit subject (e.g.
     * `"build(deps-dev): bump jscpd from 5.2.0 to 5.3.0 (#129)"`). */
    subject: string;
    /** Human-readable description with the conventional-commit prefix stripped
     * and the first letter capitalised (e.g. `"Bump jscpd from 5.2.0 to 5.3.0"`). */
    description: string;
    /** PR number extracted from the trailing `(#NNN)`, or `undefined` when the
     * subject has no PR suffix. */
    prNumber: number | undefined;
    /** Receipt PR link, with null for an unlinked PR. */
    prUrl?: string | null;
    /** Git identity and committer time, collected only for receipt operations. */
    receiptSource?: {
        commit: string;
        mergedAt: string;
        selection?: "git-range";
    };
}
/** A heading and the items rendered beneath it, the intermediate structure
 * every grouping mode reduces to before markdown is emitted. */
export interface ChangelogSection {
    heading: string;
    items: (PmItem & ChangelogEntryReferences)[];
    /** Parsed non-merge Dependabot commits selected by the itemless default or
     * explicit dependencyUpdates, when gitCwd is provided. */
    dependencyCommits?: DependencyCommit[];
}
/** A single item as it appears in the structured `--changelog-json` document. */
export interface ChangelogDocumentItem extends ChangelogEntryReferences {
    /** Present only for declared changes, including empty strings for missing evidence. */
    contract_change?: ContractChange;
    id?: string;
    title: string;
    type?: string;
    status?: string;
    priority?: number;
    tags?: string[];
    release?: string;
    milestone?: string;
    url?: string;
}
/** A heading group (category/type/status/label) within a release. */
export interface ChangelogDocumentSection {
    heading: string;
    items: ChangelogDocumentItem[];
}
/** One release in the structured changelog document. */
export interface ChangelogDocumentRelease {
    heading: string;
    /** Normalized version key (e.g. "1.2.0"), or undefined for Unreleased. */
    version?: string;
    item_count: number;
    sections: ChangelogDocumentSection[];
    /** Case-insensitive lexical handle order; present only with `--contributors`. */
    contributors?: string[];
    /** Breaking entries in completion-first then creation/id order; opt-in only. */
    breaking_changes?: ChangelogDocumentItem[];
    /** Present when the itemless default or explicit dependencyUpdates found Dependabot commits. */
    dependencies?: ChangelogDocumentDependency[];
}
/** One dependency change as it appears in the structured `--changelog-json` document. */
export interface ChangelogDocumentDependency {
    /** The full Git subject or asserted receipt title. */
    subject: string;
    /** The subject with its conventional-commit prefix and PR suffix removed. */
    description: string;
    /** The pull request number from the subject's trailing `(#NNN)`, when present. */
    pr_number?: number;
    /** Explicit PR link supplied by a receipt. */
    pr_url?: string;
}
/** Structured changelog produced by the opt-in `--changelog-json` flag. */
export interface ChangelogDocument {
    /** Opaque published prose stays separate from the tracker's structured item records. */
    published_section_overrides?: readonly (PublishedSectionOverride & {
        markdown: string;
    })[];
    published_section_omitted_items?: readonly PublishedSectionOmittedItems[];
    title: string;
    group_by: ChangelogGroupBy;
    /** Present when an explicit entry source was requested. */
    entry_from?: ChangelogEntryFrom;
    section_by: ChangelogSectionBy;
    item_count: number;
    /** Closed non-change records omitted before release selection. */
    excluded_non_change_count: number;
    releases: ChangelogDocumentRelease[];
    /** Present only when `--suggest-semver` is set: recommended version bump. */
    suggested_semver?: SemverSuggestion;
}
/** Opt-in diagnostics describing how items flowed through changelog selection. */
export interface ChangelogSelectionReport {
    filters: {
        statuses: string[];
        /** Per-item captured eligibility overrides the fallback statuses when present. */
        status_selection?: "per-item";
        since?: string;
        until?: string;
        release_windows: boolean;
        include_empty: boolean;
        limit?: number;
        since_version?: string;
        /** Present only when `--exclude-tag` was used: the normalized tag list. */
        exclude_tags?: string[];
        /** Present only when `--respect-item-release` was used. */
        respect_item_release?: boolean;
    };
    stage_counts: {
        input: number;
        after_title: number;
        after_excluded_tags: number;
        after_status: number;
        after_time: number;
        /** Present only when release attribution ran (`--respect-item-release`
         * outside `releaseWindows`). */
        after_item_release?: number;
        after_release_windows?: number;
        candidate_sections: number;
        visible_sections: number;
        candidate_items: number;
        visible_items: number;
    };
    excluded_counts: {
        /** Present when explicit non-change closures were excluded. */
        non_change?: number;
        missing_title: number;
        excluded_tag: number;
        status: number;
        time_window: number;
        item_release: number;
        release_window: number;
        hidden_by_visibility: number;
    };
    sample_items: {
        missing_title: string[];
        excluded_tag: string[];
        status: string[];
        time_window: string[];
        item_release: string[];
        release_window: string[];
        hidden_by_visibility: string[];
    };
    /** How the visible items' release-window placement was timestamped. Lets a
     * maintainer distinguish items attributed from the authoritative
     * `completed_at` from those attributed from an inferred fallback
     * (`closed_at`/`updated_at`/`created_at`) - the latter are the candidates for
     * a shipped-but-late-closed item that landed in the wrong release. Absent
     * when no items survived to a visible section. */
    attribution_provenance?: ChangelogAttributionProvenance;
    hints: string[];
}
/** Per-release-window completion-timestamp provenance for the visible items.
 * Counts items whose placement used the authoritative `completed_at` versus an
 * inferred fallback, and names the inferred ones so a maintainer can spot a
 * tracker that was closed long after its fix shipped. Items placed by an
 * explicit `release` declaration are reported separately, because no timestamp
 * decided where they landed. */
export interface ChangelogAttributionProvenance {
    /** Items whose release placement used the authoritative `completed_at`
     * (`fallback: false`). */
    authoritative: number;
    /** Items whose release placement used an inferred fallback timestamp
     * (`closed_at`, `updated_at`, or `created_at`; `fallback: true`). */
    inferred: number;
    /** Items placed by their own declared `release` field under
     * `--respect-item-release`, where the declaration - not any timestamp - chose
     * the release. Counted apart from `authoritative`/`inferred` so a late-close
     * hunt is not seeded with items whose placement was never in question. */
    release_pinned: number;
    /** Items moved by verified release membership instead of completion time.
     * Omitted when no visible placement used a membership correction. */
    release_membership?: number;
    /** The metadata field that supplied each inferred item's timestamp, keyed by
     * field name (`closed_at` / `updated_at` / `created_at`) to its count. */
    inferred_sources: Record<string, number>;
    /** Bounded, newest-first sample ids of items attributed from an inferred
     * timestamp - the candidates for a shipped-but-late-closed item that dated
     * into the wrong release. Ordered by resolved timestamp, most recent first,
     * so the freshest late-close candidate leads. Empty when no visible item was
     * attributed from an inferred timestamp. */
    inferred_sample: string[];
}
/** One rendered release-note line with tracker evidence and the declaration it publishes. */
export interface ChangelogClaimSource {
    /** Semantic item category before conventional headings or custom grouping. */
    category?: string;
    line: number;
    release: string;
    section: string;
    claim: string;
    kind: "item" | "contributors" | "dependency" | "empty";
    items: PmItem[];
}
export {};
//# sourceMappingURL=types.d.ts.map