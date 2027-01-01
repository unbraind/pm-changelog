import type { ChangelogCheckOptions, PublishedSectionOmittedItems } from "./types.ts";
/** Failure details shared by the SDK and the command output encodings. */
interface OmissionCheckReceipt {
    code: "closed_item_omitted" | "fail_on_omitted_requires_check" | "released_item_omitted" | "unreleased_item_omitted";
    exit_code: number;
    message: string;
    remedy?: string;
    warnings?: readonly string[];
    published_section_omitted_items?: readonly PublishedSectionOmittedItems[];
}
/** Machine-readable omission fields. A count replaces the warning list and its groups. */
export interface ClosedItemOmissionDiagnostic {
    warnings?: string[];
    published_section_omitted_items?: {
        version: string;
        ids: string[];
    }[];
    closed_item_omitted_count?: number;
    hints?: string[];
}
/** Pair preserved-section omission groups with the warnings that name them.
 * The hosted diagnostic budget uses the same switch as the warning strings:
 * a compacted count drops the grouped list and any hint that traveled with it.
 * @param warnings - Planner warnings, including `closed_item_omitted` rows.
 * @param omitted - Grouped ids for preserved sections, absent when none were dropped.
 * @param budget - `warnings` keeps the list; `count` replaces it.
 * @param hints - Optional remedy hints included only while the warning list is kept.
 * @returns The fields a receipt or drift diagnostic should spread. */
export declare function closedItemOmissionDiagnostic(warnings: readonly string[] | undefined, omitted: readonly PublishedSectionOmittedItems[] | undefined, budget: "warnings" | "count", hints?: readonly string[]): ClosedItemOmissionDiagnostic;
/** The listed omission fields from richest to leanest for a bounded diagnostic.
 * The remedy hint goes first, then the grouped ids. Only after both does the
 * caller fall back to the count that replaces the warning list.
 * @param warnings - Planner warnings, including `closed_item_omitted` rows.
 * @param omitted - Grouped ids for preserved sections, absent when none were dropped.
 * @param hints - Optional remedy hints for the richest tier.
 * @returns The candidate fields in the order a caller should try them. */
export declare function closedItemOmissionTiers(warnings: readonly string[], omitted: readonly PublishedSectionOmittedItems[] | undefined, hints?: readonly string[]): ClosedItemOmissionDiagnostic[];
/** A refused omission check or a failed check with the original planner warnings. */
export declare class ChangelogOmissionError extends Error {
    /** Stable discriminator for callers handling a failed or inapplicable check. */
    readonly code: OmissionCheckReceipt["code"];
    /** Machine-readable failure payload emitted by both command entry points. */
    readonly receipt: OmissionCheckReceipt;
    /** Match the status in the structured refusal. */
    readonly exitCode: number;
    /** Preserve the complete diagnostic for SDK callers and command adapters. */
    constructor(receipt: OmissionCheckReceipt);
}
/** Reject an omission policy before reading or writing when no publication check can run. */
export declare function assertOmissionCheckApplicable(options: ChangelogCheckOptions, supported: boolean): void;
/** Promote the final publication planner's advisory without changing its selection.
 * The grouped ids travel with the warning list and never change the exit code.
 * @param options - Check flags, including the omission failure policy.
 * @param warnings - Planner warnings for selected closed items missing from the publication.
 * @param omitted - Preserved-section groups for those warnings, when any exist. */
export declare function assertNoChangelogOmissions(options: ChangelogCheckOptions, warnings: readonly string[] | undefined, omitted?: readonly PublishedSectionOmittedItems[]): void;
/** Refuse a release cut that would lose a tracked entry from Unreleased. */
export declare function assertNoUnreleasedOmissions(items: readonly string[], heading: string): void;
/** Refuse a prepend that would leave a selected or previously listed closed item without a note. */
export declare function assertNoReleasedOmissions(items: readonly string[]): void;
export {};
//# sourceMappingURL=omission-check.d.ts.map