import { EXIT_CODE } from "@unbrained/pm-cli/sdk";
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
  published_section_omitted_items?: { version: string; ids: string[] }[];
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
export function closedItemOmissionDiagnostic(
  warnings: readonly string[] | undefined,
  omitted: readonly PublishedSectionOmittedItems[] | undefined,
  budget: "warnings" | "count",
  hints?: readonly string[],
): ClosedItemOmissionDiagnostic {
  if (!warnings?.length) return {};
  if (budget === "count") return { closed_item_omitted_count: warnings.length };
  return {
    warnings: [...warnings],
    ...(omitted?.length ? { published_section_omitted_items: omitted.map(group => ({ version: group.version, ids: [...group.ids] })) } : {}),
    ...(hints?.length ? { hints: [...hints] } : {}),
  };
}

/** The listed omission fields from richest to leanest for a bounded diagnostic.
 * The remedy hint goes first, then the grouped ids. Only after both does the
 * caller fall back to the count that replaces the warning list.
 * @param warnings - Planner warnings, including `closed_item_omitted` rows.
 * @param omitted - Grouped ids for preserved sections, absent when none were dropped.
 * @param hints - Optional remedy hints for the richest tier.
 * @returns The candidate fields in the order a caller should try them. */
export function closedItemOmissionTiers(
  warnings: readonly string[],
  omitted: readonly PublishedSectionOmittedItems[] | undefined,
  hints?: readonly string[],
): ClosedItemOmissionDiagnostic[] {
  return [
    closedItemOmissionDiagnostic(warnings, omitted, "warnings", hints),
    closedItemOmissionDiagnostic(warnings, omitted, "warnings"),
    closedItemOmissionDiagnostic(warnings, undefined, "warnings"),
  ];
}

/** A refused omission check or a failed check with the original planner warnings. */
export class ChangelogOmissionError extends Error {
  /** Stable discriminator for callers handling a failed or inapplicable check. */
  readonly code: OmissionCheckReceipt["code"];
  /** Machine-readable failure payload emitted by both command entry points. */
  readonly receipt: OmissionCheckReceipt;
  /** Match the status in the structured refusal. */
  readonly exitCode: number;

  /** Preserve the complete diagnostic for SDK callers and command adapters. */
  constructor(receipt: OmissionCheckReceipt) {
    super(receipt.message);
    this.name = "ChangelogOmissionError";
    this.code = receipt.code;
    this.receipt = receipt;
    this.exitCode = receipt.exit_code;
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

/** Promote the final publication planner's advisory without changing its selection.
 * The grouped ids travel with the warning list and never change the exit code.
 * @param options - Check flags, including the omission failure policy.
 * @param warnings - Planner warnings for selected closed items missing from the publication.
 * @param omitted - Preserved-section groups for those warnings, when any exist. */
export function assertNoChangelogOmissions(
  options: ChangelogCheckOptions,
  warnings: readonly string[] | undefined,
  omitted?: readonly PublishedSectionOmittedItems[],
): void {
  if (options.failOnOmitted && warnings?.length) {
    throw new ChangelogOmissionError({
      code: "closed_item_omitted",
      exit_code: EXIT_CODE.GENERIC_FAILURE,
      message: warnings.join("\n"),
      ...closedItemOmissionDiagnostic(warnings, omitted, "warnings"),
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

/** Refuse a prepend that would leave a selected or previously listed closed item without a note. */
export function assertNoReleasedOmissions(items: readonly string[]): void {
  if (!items.length) return;
  throw new ChangelogOmissionError({
    code: "released_item_omitted",
    exit_code: EXIT_CODE.GENERIC_FAILURE,
    message: `Prepend would leave these closed items without a release note: ${items.map(id => JSON.stringify(id)).join(", ")}.`,
    remedy: "Narrow the release range with --limit or --since-version to retain the existing section, select a published section that contains the note, or pin the item to the next prepared release.",
  });
}
