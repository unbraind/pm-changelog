import type { ChangelogCheckOptions } from "./types.ts";
/** Failure details shared by the SDK and the command output encodings. */
interface OmissionCheckReceipt {
    code: "closed_item_omitted" | "fail_on_omitted_requires_check" | "unreleased_item_omitted";
    exit_code: number;
    message: string;
    warnings?: readonly string[];
}
/** A refused omission check or a failed check with the original planner warnings. */
export declare class ChangelogOmissionError extends Error {
    /** Stable discriminator for callers handling a failed or inapplicable check. */
    readonly code: OmissionCheckReceipt["code"];
    /** Machine-readable failure payload emitted by both command entry points. */
    readonly receipt: OmissionCheckReceipt;
    /** Preserve the complete diagnostic for SDK callers and command adapters. */
    constructor(receipt: OmissionCheckReceipt);
}
/** Reject an omission policy before reading or writing when no publication check can run. */
export declare function assertOmissionCheckApplicable(options: ChangelogCheckOptions, supported: boolean): void;
/** Promote the final publication planner's advisory without changing its selection. */
export declare function assertNoChangelogOmissions(options: ChangelogCheckOptions, warnings: readonly string[] | undefined): void;
/** Refuse a release cut that would lose a tracked entry from Unreleased. */
export declare function assertNoUnreleasedOmissions(items: readonly string[], heading: string): void;
export {};
//# sourceMappingURL=omission-check.d.ts.map