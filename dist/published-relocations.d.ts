import type { ListItem, RootContent, Text } from "mdast";
type Definition = Extract<RootContent, {
    type: "definition" | "footnoteDefinition";
}>;
/** One top-level item and the definitions its Markdown resolves against. */
export interface RelocationEntry {
    markdown: string;
    offset: number;
    definitions: string[];
    /** Definitions of the whole block, by the keys of the same parse. */
    targets: ReadonlyMap<string, Definition>;
    item: ListItem;
    marker?: LateReleaseMarker;
}
/** A relocation must resolve to a published destination and keep the original entry intact. */
export declare class PublishedSectionRelocationError extends Error {
    /** Preserve the nonzero failure status in host commands. */
    readonly exitCode = 1;
    /** Where callers can review and correct the relocation map. */
    readonly remedy = "Review pmChangelog.publishedSectionOverrides and the first-parent release tags in the repository.";
    /** Stable diagnostic for SDK, standalone CLI and hosted callers. */
    readonly code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" | "PUBLISHED_SECTION_RELOCATION_CONFLICT";
    /** Give both refusal paths the same configuration guidance. */
    constructor(code: PublishedSectionRelocationError["code"], message: string);
}
/** Read top-level entries and optionally record first definitions that shadow different text. */
export declare function readRelocationEntries(markdown: string, shadowing?: Set<string>, parsed?: readonly RootContent[]): RelocationEntry[];
interface LateReleaseMarker {
    start: number;
    end: number;
    text: Text;
    value: string;
}
/** Escape a single-line declaration in one pass, including literal backslashes. */
export declare function formatLateReleaseMarker(release: string): string;
/** Recognize the rendered suffix only at the end of the opening line's prose.
 * The renderer never puts it inside a link or emphasis. */
export declare function lateReleaseMarker(markdown: string, entry: ListItem, shift?: number): LateReleaseMarker | undefined;
/** Slice an entry while omitting its recognized marker. */
export declare function markdownWithoutLateReleaseMarker(markdown: string, marker: LateReleaseMarker | undefined, start: number, end: number): string;
/** Omit recognized markers from a Markdown block while keeping its other bytes. */
export declare function withoutLateReleaseMarkers(markdown: string): string;
/** Return the line-ending-normalized entry text used to match reviewed relocations. */
export declare function publicationEntryText(entry: RelocationEntry): string;
/** Match a publication occurrence regardless of whether it carries the late declaration. */
export declare function publicationEntryFingerprint(entry: RelocationEntry): string;
/** Compare entry text and effective definitions without making line endings an identity. */
export declare function relocationFingerprint(entry: RelocationEntry): string;
/** Compare additive entries without treating equivalent CommonMark escapes as different bytes. */
export declare function additiveEntryFingerprint(entry: RelocationEntry): string;
/** Identify tracker-item links, falling back to linked GitHub issues or pull requests. */
export declare function additiveEntryItemIds(entry: RelocationEntry): ReadonlySet<string>;
/** One bullet on one line: a plain list marker, no late release marker, and each recognized item link reduced to its ID. */
export declare function publishedBulletText(entry: RelocationEntry): string;
/** Return occurrences in source order after accounting for exact matches, including duplicates. */
export declare function missingPublishedEntries<T extends RelocationEntry>(source: T[], current: T[], fingerprint?: (entry: T) => string): T[];
/** Find entries removed by the restoration, counting repeated published bullets. */
export declare function displacedEntries(previous: RelocationEntry[], restored: RelocationEntry[]): Map<string, RelocationEntry>;
export {};
//# sourceMappingURL=published-relocations.d.ts.map