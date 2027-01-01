import type { ChangelogReleaseWindow } from "./types.ts";
/** Inputs for deriving a single release's version, date, and time window.
 * Each `*FromPackage` / `*Tag` flag asks for a value to be discovered from the
 * checkout instead of supplied, which is what lets a release job pass no
 * literal version or dates at all. */
export interface ReleaseContextOptions {
    cwd?: string;
    version?: string;
    versionFromPackage?: boolean;
    /** Stable heading date used only when the requested release has no tag. */
    dateFallback?: string;
    /** Derive the no-tag fallback from a calendar version (`YYYY.M.D`). */
    dateFromVersion?: boolean;
    since?: string;
    sincePreviousTag?: boolean;
    until?: string;
    untilReleaseTag?: boolean;
    /**
     * Inclusive upper bound for the upward `package.json` search behind
     * `versionFromPackage`. The search starts at `cwd`, ascends parent by
     * parent, and stops after examining this directory; metadata above the
     * boundary is never consulted, so a caller can scope the search to a
     * checkout or fixture root instead of depending on filesystem-root
     * metadata it does not control. The boundary must be `cwd` itself or one of
     * its ancestors; anything else fails closed with a RangeError rather than
     * silently widening the search back to the filesystem root. Defaults to the
     * filesystem root of the resolved `cwd`, preserving the historical
     * whole-tree search.
     */
    packageSearchBoundary?: string;
}
/** Inputs for deriving the full set of release windows from a repo's git tags,
 * used to rebuild an entire changelog history in one pass. `pending*` describes
 * a release being cut right now, whose tag does not exist yet. */
export interface ReleaseTagHistoryOptions {
    cwd?: string;
    /** Optional Git glob; the default accepts version tags with or without v. */
    tagPattern?: string;
    /** Enable the command surfaces' remote preflight. Omit for local-only SDK use. */
    remoteVerification?: {
        remote?: string;
        /** The tag of the version being checked may be missing locally while it names HEAD. A release can publish it
         * after the check started, and the check then ends as it would have before. */
        acceptHeadRelease?: boolean;
    };
    /**
     * Include release tags that a rebase or history rewrite orphaned. Those tags
     * are reachable from neither direction; excluding them collapses their items
     * into the oldest reachable window and drops legacy sections. A tag that
     * contains HEAD but is not merged into HEAD is a later publication, not an
     * orphan, and is never included: it must not retitle this checkout. The pm
     * changelog CLI/extension set this to `true` so orphaned history is preserved.
     * Defaults to `false`, which keeps reachable-only `git tag --merged HEAD`.
     */
    includeOrphaned?: boolean;
    includeUnreleased?: boolean;
    pendingVersion?: string;
    pendingTimestamp?: string;
    /**
     * Whether an untagged `pendingVersion` is treated as the release being cut.
     * Defaults to `true`, which is what a release job needs: the tag genuinely
     * does not exist yet at generation time. Set to `false` to assert that
     * nothing is being released right now — a `package.json` version that has
     * never been released or tagged is a placeholder, not a release — so no
     * pending window is fabricated for it. The leading `Unreleased` window is
     * restored only when `includeUnreleased` is not `false`; when it is
     * `false`, the window list is empty, and a caller that passes that empty
     * list on to `createChangelog` gets no release heading at all — the
     * suppression holds instead of being undone by a fabricated placeholder
     * section.
     */
    pendingRelease?: boolean;
}
/** A release tag and the timestamp used to order and date its window. */
export interface ReleaseTag {
    name: string;
    timestamp: string;
    /** Whether this entry represents the release being cut before its tag exists. */
    pending?: boolean;
}
/** Stable identifier for the incomplete-tag-history failure. Callers match on
 * this rather than on message text, so the wording stays free to change. */
export declare const MISSING_TAG_HISTORY_ERROR_CODE = "E_MISSING_TAG_HISTORY";
/**
 * Structured diagnostic raised when tag-derived release windows are requested
 * from a checkout whose git tag history is incomplete. Carries a stable
 * machine-readable `code` plus the recovery commands so agents and CI logs can
 * distinguish "missing git context" from "stale generated content".
 */
export declare class MissingTagHistoryError extends Error {
    /** Keep the existing failure status when reported by a host command. */
    readonly exitCode = 1;
    /** Machine-readable discriminator, always
     * {@link MISSING_TAG_HISTORY_ERROR_CODE}. */
    readonly code = "E_MISSING_TAG_HISTORY";
    /**
     * Machine-readable list of recovery commands. Each entry is a single
     * independently-executable shell command; consumers run them in the listed
     * order. Entries are deliberately NOT compound `&&` expressions so callers
     * that execute each element discretely (CI bots, agents) still get a valid
     * command. The human-readable `message` may embed the inline `&&` form for
     * copy-paste convenience.
     */
    readonly recoveryCommands: readonly string[];
    /** Build the diagnostic, defaulting to the generic tag-refetch recovery when
     * the caller has nothing more specific to suggest. */
    constructor(message: string, recoveryCommands?: readonly string[]);
}
/** Inputs for the pre-flight check that a checkout can answer tag questions. */
export interface AssertReleaseTagHistoryOptions {
    cwd?: string;
    /**
     * Names of the tag-derived flags/features the caller requested (e.g.
     * `--since-previous-tag`); used only to make the diagnostic name the exact
     * options that cannot be honored.
     */
    requiredBy: string[];
}
/**
 * Fail fast when tag-derived release windows are requested from a checkout
 * with incomplete git tag history.
 *
 * Two checkout states are rejected because they provably omit tag refs the
 * window derivation depends on:
 *   - a shallow clone (even when some tags survive, the ones truncated away
 *     silently collapse the window);
 *   - a full clone configured to exclude tags (`git clone --no-tags` records
 *     `remote.<name>.tagOpt=--no-tags`), regardless of how many tags are
 *     locally present — a tag-excluding checkout that picked up SOME tags
 *     (single-tag fetch, later push) has a partial set that collapses the
 *     previous-tag window just as silently as zero tags would.
 * Continuing in either state would misreport a correct CHANGELOG.md as stale.
 * A full clone with zero tags and NO tag-excluding config is NOT rejected —
 * that is the intentional first-release state, and the existing
 * pending-version / unbounded-window fallbacks for it are preserved unchanged.
 */
export declare function assertReleaseTagHistory(options: AssertReleaseTagHistoryOptions): void;
/** What a checkout could tell us about the release being generated. Every field
 * is optional because each is independently discoverable or absent: an untagged
 * first release resolves a version but no tag, dates, or bounds. */
export interface ReleaseContext {
    version?: string;
    date?: string;
    since?: string;
    until?: string;
    releaseTag?: string;
    previousTag?: string;
}
/**
 * Discover one release's version, date, and time bounds from the checkout.
 *
 * Explicit values always win; the flags only fill gaps. The window is dated
 * from tag commit timestamps rather than from when items were closed, so a
 * regeneration long after the fact reproduces the same boundaries. Requesting
 * any tag-derived bound first asserts the checkout actually has tag history,
 * because a shallow clone would otherwise silently widen the window.
 */
export declare function resolveReleaseContext(options: ReleaseContextOptions): ReleaseContext;
/** Resolve the same no-tag date without throwing for a non-calendar release. */
export declare function tryCalendarDateFromVersion(version: string | undefined): string | undefined;
/**
 * Turn a repo's release tags into contiguous, newest-first release windows.
 *
 * Each tagged window runs from the previous tag (exclusive, so a tag's own
 * commit is not claimed by both neighbours) to its own tag, and an open-ended
 * `Unreleased` window leads unless suppressed. A pending version with no tag
 * yet always leads regardless of its display timestamp, and its upper bound
 * remains open so the release being cut owns all work after the previous tag.
 * That pending window is the release-run shape; `pendingRelease: false`
 * suppresses it for callers where the untagged version is a placeholder
 * rather than a release being cut. The leading `Unreleased` window is
 * restored only when `includeUnreleased` is not `false`; with
 * `includeUnreleased: false` the result is an empty list, which
 * `createChangelog` honours as deliberate emptiness (no release sections to
 * render) rather than absent history, so the suppressed placeholder version
 * cannot reappear as a fabricated heading.
 *
 * The returned value remains an ordinary array for compatibility. When a
 * pending release was suppressed, a non-enumerable symbol carries that
 * identity on the array so direct composition with `createChangelog` cannot
 * discard the caller's intent. Callers that copy or serialize the windows
 * should use {@link resolveReleaseTagWindowResolution} and forward its explicit
 * `suppressedPendingRelease` field instead.
 */
export declare function resolveReleaseTagWindows(options?: ReleaseTagHistoryOptions): ChangelogReleaseWindow[];
/** A repository's resolved release-tag windows plus the pending release that
 * was deliberately suppressed from them. Callers that forward both fields
 * into changelog generation keep suppression intact end to end: `windows`
 * says what to render, and `suppressedPendingRelease` says which declared
 * releases belong under `Unreleased` rather than under an older window their
 * timestamps happen to fall in. */
export interface ReleaseTagWindowResolution {
    /** Ordered release windows, newest first — exactly what
     * {@link resolveReleaseTagWindows} returns for the same options. */
    windows: ChangelogReleaseWindow[];
    /** Tag name (e.g. `v2026.9.1`) of the pending release suppressed by
     * `pendingRelease: false`, present only when a pending window actually was
     * suppressed. Absent when the flag is unset, when no pending version was
     * given, or when the version is already tagged. */
    suppressedPendingRelease?: string;
}
/**
 * Resolve a repository's release-tag windows together with the pending
 * release that `pendingRelease: false` suppressed from them.
 *
 * The window derivation is identical to {@link resolveReleaseTagWindows};
 * use this form when the caller also needs to know which declared releases
 * were deliberately orphaned by suppression. The CLI and extension forward
 * both fields into generation so an item declaring the suppressed version
 * lands under `Unreleased` instead of being relocated into an older real
 * release.
 */
export declare function resolveReleaseTagWindowResolution(options?: ReleaseTagHistoryOptions): ReleaseTagWindowResolution;
/**
 * Project a window resolution onto the generator's `releaseWindows` and
 * `suppressedPendingRelease` option fields, applying the CLI and extension
 * policy for empty resolutions.
 *
 * A non-empty window list is forwarded verbatim together with any suppressed
 * pending release. An empty list from this policy's callers means the
 * repository has no tag history at all (zero tags and no pending version to
 * suppress), which those surfaces spell as `undefined` so the generator
 * keeps its historical single-version fallback: a pre-first-release
 * repository still renders `## Unreleased` with its work rather than a
 * title-only changelog.
 *
 * An empty list is only that fallback when nothing was suppressed. A
 * resolution that is empty *because* a pending release was suppressed carries
 * `suppressedPendingRelease`, and that must be forwarded with the empty list
 * rather than collapsed to `{}`: collapsing it makes the generator read
 * deliberate suppression as absent history and restore the very placeholder
 * heading and items the caller suppressed.
 */
export declare function resolveGenerationReleaseWindows(resolution: ReleaseTagWindowResolution): {
    releaseWindows?: ChangelogReleaseWindow[];
    suppressedPendingRelease?: string;
};
/** Read matching release tags with their commit timestamps, newest first.
 * Annotated tags are dated by the commit they point at rather than by when the
 * tag object was written, so a retagged release keeps its original date.
 * Orphan recovery adds diverged tags, then drops descendant releases so a
 * later publication cannot become this checkout's leading window. */
export declare function listReleaseTags(cwd: string, pattern?: string, includeOrphaned?: boolean): ReleaseTag[];
/** Stable discriminator for a confirmed difference from the configured remote. */
export declare const RELEASE_TAGS_STALE = "release_tags_stale";
/** A verified mismatch blocks generation before any release window is built. */
export declare class StaleReleaseTagsError extends Error {
    /** Keep the existing failure status when reported by a host command. */
    readonly exitCode = 1;
    /** Stable exit discriminator for automated consumers. */
    readonly code = "release_tags_stale";
    /** Explicit refresh the caller can run without changing verification policy. */
    readonly remedy: string;
    /** Format the refusal and any advisory alongside an executable refresh command. */
    constructor(remote: string, differences: readonly string[], unclassified?: boolean, advisory?: string);
}
/**
 * Total deterministic comparator for ReleaseTag pairs. Contract:
 *  1. Valid parsed timestamps sort in descending order (newest first).
 *  2. A tag with a valid (parseable) timestamp sorts before one with an invalid
 *     unparseable timestamp, regardless of name.
 *  3. Equal or invalid timestamps use the same alias-normalized name key.
 *     Calendar releases group by date, then numbered successors (descending),
 *     the base release, and other suffixes (ascending). Raw spelling only
 *     breaks ties within a normalized identity.
 *
 * This replaces bare `Date.parse(a) - Date.parse(b)` which returns `NaN` when
 * either timestamp is unparseable — and `Array.sort(NaN)` is non-deterministic
 * (the spec says the sort order is implementation-defined when the comparator
 * does not return a total order).
 */
export declare function compareReleaseTags(a: ReleaseTag, b: ReleaseTag): number;
/** Parse one `git tag --format` row, preferring the peeled (annotated) date and
 * dropping rows missing a name or any timestamp. */
export declare function parseTagLine(line: string): ReleaseTag | undefined;
/** Render an arbitrary timestamp as a UTC `YYYY-MM-DD` date, falling back to
 * the first ten characters when the value is not a parseable date so a heading
 * never becomes `Invalid Date`. Exported for direct testing because the
 * fallback is the one path real git-tag output never exercises.
 *
 * @param timestamp - A timestamp string, parseable or not.
 * @returns A `YYYY-MM-DD` date string.
 */
export declare function formatDate(timestamp: string): string;
/** Render a release-tag timestamp as the heading date, preferring the literal
 * leading `YYYY-MM-DD` so a commit's local date (not its UTC instant) heads the
 * release, and falling back to {@link formatDate} when no date prefix is present.
 * Exported for direct testing because the fallback is unreachable through git's
 * `iso-strict` output.
 *
 * @param timestamp - The timestamp string a release tag carries.
 * @returns A `YYYY-MM-DD` heading date.
 */
export declare function formatLocalTimestampDate(timestamp: string): string;
/** Format an explicit timestamp the same way a prepared release window does. */
export declare function formatPendingReleaseHeadingDate(timestamp: string): string;
/**
 * Rewrite a UTC-equivalent timestamp to the canonical ISO `Z` form without
 * altering its instant or its UTC date.
 *
 * Non-UTC offsets and unparseable strings are returned verbatim so callers that
 * depend on the local date prefix (such as `formatLocalTimestampDate`) are
 * unaffected. Intentionally narrower than `normalizeTimestamp`, which always
 * converts to UTC and would therefore shift a tag's heading date.
 */
export declare function canonicalizeUtcOffset(value: string): string;
/**
 * Extract the trailing timezone offset of an ISO-8601 / RFC-3339 timestamp:
 * `Z`, `±HH:MM`, or `±HHMM`. Returns `null` when no offset is present (the
 * timestamp is "local" or naively formatted) so the caller can avoid guessing.
 *
 * @param value - A timestamp string that may carry a trailing offset.
 * @returns The offset text (`Z` or `±HH:MM`/`±HHMM`), or `null` when none.
 */
export declare function extractOffset(value: string): string | null;
/** Normalize tag aliases and numeric padding for release identity comparisons. */
export declare function normalizeReleaseKey(value: string): string;
//# sourceMappingURL=release-context.d.ts.map