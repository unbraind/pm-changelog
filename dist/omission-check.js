import { EXIT_CODE } from "@unbrained/pm-cli/sdk";
/** A refused omission check or a failed check with the original planner warnings. */
export class ChangelogOmissionError extends Error {
    /** Stable discriminator for callers handling a failed or inapplicable check. */
    code;
    /** Machine-readable failure payload emitted by both command entry points. */
    receipt;
    /** Preserve the complete diagnostic for SDK callers and command adapters. */
    constructor(receipt) {
        super(receipt.message);
        this.name = "ChangelogOmissionError";
        this.code = receipt.code;
        this.receipt = receipt;
    }
}
/** Reject an omission policy before reading or writing when no publication check can run. */
export function assertOmissionCheckApplicable(options, supported) {
    if (options.failOnOmitted && (!supported || (!options.check && !options.checkPending))) {
        throw new ChangelogOmissionError({
            code: "fail_on_omitted_requires_check",
            exit_code: EXIT_CODE.USAGE,
            message: "--fail-on-omitted requires a publication check (--check, --check-pending, or --check-preview).",
        });
    }
}
/** Promote the final publication planner's advisory without changing its selection. */
export function assertNoChangelogOmissions(options, warnings) {
    if (options.failOnOmitted && warnings?.length) {
        throw new ChangelogOmissionError({
            code: "closed_item_omitted",
            exit_code: EXIT_CODE.GENERIC_FAILURE,
            message: warnings.join("\n"),
            warnings,
        });
    }
}
/** Refuse a release cut that would lose a tracked entry from Unreleased. */
export function assertNoUnreleasedOmissions(items, heading) {
    if (!items.length)
        return;
    throw new ChangelogOmissionError({
        code: "unreleased_item_omitted",
        exit_code: EXIT_CODE.GENERIC_FAILURE,
        message: `Unreleased entries missing from ${JSON.stringify(heading)}: ${items.map(id => JSON.stringify(id)).join(", ")}.`,
    });
}
//# sourceMappingURL=omission-check.js.map