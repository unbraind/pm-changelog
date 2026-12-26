import { SETTINGS_DEFAULTS, type HistoryEntry } from "@unbrained/pm-cli/sdk";
import type { StandingCloseNote } from "./generator.ts";
import type { GenerateChangelogOptions, PmItem, WriteChangelogOptions } from "./types.ts";
/** Keep a committed first-close note that stands in the merge baseline. Its
 * release date can predate a subsequent committed correction. For other
 * placements a pin precedes occurrence-matched history, then ordinary Git or
 * tracker placement and a destination note for a still-unplaced late close.
 * A draft is never evidence for overriding a pin. */
export declare function selectClosePlacement(evidence: {
    pin?: string;
    completion: number;
    late: boolean;
    reopened?: boolean;
    notes: readonly (StandingCloseNote & {
        containsClose: boolean;
        taggedClose?: boolean;
    })[];
}): {
    heading?: string | null;
    published: boolean;
};
/** Read the transition that actually recorded each backdated completion. A
 * comment, repair note or later import that leaves status unchanged is not a
 * new close. This read needs a tracker, not a Git repository. */
export declare function resolveLateRecordedClosures(options: WriteChangelogOptions, pmRoot: string, destination?: string, destinationClosures?: Map<PmItem, string | null>): Promise<ReadonlyMap<PmItem, string>>;
/** A close whose arrival on the release branch is wanted, counted from a tag on that branch. */
export interface LandingSearch {
    historyPath: string;
    tag: string;
    /** Commits that follow the tag on the release line. */
    distance: number;
    event: HistoryEntry;
    reopened: boolean;
}
/** The first-parent commit that brought a close, with its commit time. */
export interface CloseLanding {
    time: number;
    commit: string;
}
/** Search the first-parent history of a single file. A lookup Git refuses leaves the close to its clocks. */
export declare function findCloseLanding(pmRoot: string, search: LandingSearch): Promise<CloseLanding | undefined>;
/** Pass the output lines of a Git command to a reader until it returns true.
 * Resolves to false when Git ended early for a reason of its own. */
export declare function readGitLines(cwd: string, args: readonly string[], read: (line: string) => boolean): Promise<boolean>;
/** Find when each close entered the release branch. The event's clock can
 * precede the tag when its branch was merged after the release. One walk over
 * the changed history lines answers every search, because a tracker can hold
 * thousands of late closes and Git would diff the same commits for each. */
export declare function findCloseLandings(pmRoot: string, searches: readonly (LandingSearch | undefined)[]): Promise<(CloseLanding | undefined)[]>;
/** List the item-document ids in the current tracker under a root: direct
 * `.toon` or `.md` children of the tracker's direct subdirectories — the same
 * document rule the tag-tree scan applies, so nested package trackers,
 * extension documents and history files never count. Caller-supplied items
 * whose ids are absent keep timestamp placement when a command borrows this
 * tracker's tag-tree membership for a piped item corpus. */
export declare function readTrackerDocumentIds(pmRoot: string): Set<string>;
/** Immutable Git blob identity and the SDK parser format selected by its path. */
export interface ReleaseItemBlob {
    hash: string;
    format: "toon" | "json_markdown";
    /** Physical type folder retained for historical item links. */
    folder?: string;
}
/**
 * Verify timestamp-derived release placement against the tracked item state
 * in each Git tag. A completion made on an unmerged branch can precede a
 * release cut without belonging to that release. Carry such items forward to
 * the first tag containing their selected status, or to the pending window.
 *
 * Explicit release declarations remain authoritative. Tags predating the
 * tracker retain timestamp placement because their absent tracker cannot
 * prove whether imported historical work shipped. Caller-supplied JSON and
 * non-Git SDK generation can omit this resolver and retain pure generation.
 * The returned map records only corrections and never mutates tracker data.
 *
 * `candidateIds` restricts membership to items whose ids are passed in it:
 * a caller-supplied corpus that describes a foreign or partial tracker keeps
 * timestamp placement for every id the tracker does not currently document.
 * Omit the filter to consider every supplied item, as the tracker path does.
 */
export declare function resolveGitReleaseMembership(options: GenerateChangelogOptions, pmRoot: string, candidateIds?: ReadonlySet<string>): Promise<ReadonlyMap<string, string | null>>;
/** Verified placement plus immutable prior completion occurrences. */
export interface GitReleaseHistory {
    items: PmItem[];
    releaseMembership: ReadonlyMap<string, string | null>;
    /** Verified close times for completed items that missed their published window. */
    lateRecordedClosures?: ReadonlyMap<PmItem, string>;
}
/** Preserve earlier shipped completions when a canonical item is reopened.
 * Historical copies carry their containing release tag, so ordinary pure
 * generation applies the same status, exclusion, grouping and visibility rules.
 * A supplied changelog path lets SDK callers use the same late-close and
 * publication evidence as the commands. */
export declare function resolveGitReleaseHistory(options: GenerateChangelogOptions, pmRoot: string, destinationClosures?: ReadonlySet<PmItem> | ReadonlyMap<PmItem, string | null>): Promise<GitReleaseHistory>;
/**
 * Decode length-prefixed Git batch blobs with the public SDK item parser.
 * Byte lengths, hashes, separators, and document identities must agree before
 * any status is trusted; a malformed response must fail changelog generation
 * rather than treating a partial read as evidence that work was unreleased.
 */
export declare function parseReleaseItemStatuses(output: Buffer, blobs: ReadonlyMap<string, ReleaseItemBlob>, schema: typeof SETTINGS_DEFAULTS.schema): Map<string, string>;
//# sourceMappingURL=release-membership.d.ts.map