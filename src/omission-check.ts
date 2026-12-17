import { EXIT_CODE } from "@unbrained/pm-cli/sdk";
import type { ChangelogCheckOptions } from "./types.ts";

/** Failure details shared by the SDK and the command output encodings. */
interface OmissionCheckReceipt {
  code: "closed_item_omitted" | "fail_on_omitted_requires_check" | "unreleased_item_omitted";
  exit_code: number;
  message: string;
  warnings?: readonly string[];
}

/** A refused omission check or a failed check with the original planner warnings. */
export class ChangelogOmissionError extends Error {
  /** Stable discriminator for callers handling a failed or inapplicable check. */
  readonly code: OmissionCheckReceipt["code"];
  /** Machine-readable failure payload emitted by both command entry points. */
  readonly receipt: OmissionCheckReceipt;

  /** Preserve the complete diagnostic for SDK callers and command adapters. */
  constructor(receipt: OmissionCheckReceipt) {
    super(receipt.message);
    this.name = "ChangelogOmissionError";
    this.code = receipt.code;
    this.receipt = receipt;
  }
}

/** Reject an omission policy before reading or writing when no publication check can run. */
export function assertOmissionCheckApplicable(options: ChangelogCheckOptions, supported: boolean): void {
  if (options.failOnOmitted && (!supported || (!options.check && !options.checkPending))) {
    throw new ChangelogOmissionError({
      code: "fail_on_omitted_requires_check",
      exit_code: EXIT_CODE.USAGE,
      message: "--fail-on-omitted requires a publication check (--check, --check-pending, or --check-preview).",
    });
  }
}

/** Promote the final publication planner's advisory without changing its selection. */
export function assertNoChangelogOmissions(options: ChangelogCheckOptions, warnings: readonly string[] | undefined): void {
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
export function assertNoUnreleasedOmissions(items: readonly string[], heading: string): void {
  if (!items.length) return;
  throw new ChangelogOmissionError({
    code: "unreleased_item_omitted",
    exit_code: EXIT_CODE.GENERIC_FAILURE,
    message: `Unreleased entries missing from ${JSON.stringify(heading)}: ${items.map(id => JSON.stringify(id)).join(", ")}.`,
  });
}
