import type { ListItem } from "mdast";
/** One top-level item and the definitions its Markdown resolves against. */
export interface RelocationEntry {
    markdown: string;
    offset: number;
    definitions: string[];
    item: ListItem;
}
/** A relocation must resolve to a published destination and keep the original entry intact. */
export declare class PublishedSectionRelocationError extends Error {
    /** Where callers can review and correct the relocation map. */
    readonly remedy = "Review pmChangelog.publishedSectionOverrides and the first-parent release tags in the repository.";
    /** Stable diagnostic for SDK, standalone CLI and hosted callers. */
    readonly code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" | "PUBLISHED_SECTION_RELOCATION_CONFLICT";
    /** Give both refusal paths the same configuration guidance. */
    constructor(code: PublishedSectionRelocationError["code"], message: string);
}
/** Read top-level entries and optionally record first definitions that shadow different text. */
export declare function readRelocationEntries(markdown: string, shadowing?: Set<string>): RelocationEntry[];
/** Text shared by the entry renderer and matchers for the optional suffix. */
export declare const LATE_RELEASE_MARKER = " (recorded late, declared release ";
/** Disregard a generated suffix when comparing list entries while preserving their original bytes. */
export declare function withoutLateReleaseMarker(markdown: string): string;
/** Remove the same suffix from a parsed text node after CommonMark unescapes it. */
export declare function withoutLateReleaseText(text: string, markdown: string): string;
/** Match a publication occurrence regardless of whether it carries the late declaration. */
export declare function publicationEntryFingerprint(entry: RelocationEntry): string;
/** Compare entry text and effective definitions without making line endings an identity. */
export declare function relocationFingerprint(entry: RelocationEntry): string;
/** Compare additive entries without treating equivalent CommonMark escapes as different bytes. */
export declare function additiveEntryFingerprint(entry: RelocationEntry): string;
/** Identify tracker-item links, falling back to linked GitHub issues or pull requests. */
export declare function additiveEntryItemIds(entry: RelocationEntry): ReadonlySet<string>;
/** Return occurrences in source order after accounting for exact matches, including duplicates. */
export declare function missingPublishedEntries<T extends RelocationEntry>(source: T[], current: T[], fingerprint?: (entry: T) => string): T[];
/** Find entries removed by the restoration, counting repeated published bullets. */
export declare function displacedEntries(previous: RelocationEntry[], restored: RelocationEntry[]): Map<string, RelocationEntry>;
//# sourceMappingURL=published-relocations.d.ts.map