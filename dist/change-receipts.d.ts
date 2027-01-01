import { PmCliError } from "@unbrained/pm-cli/sdk";
import type { GenerateChangelogOptions } from "./types.ts";
type ChangeReceiptErrorCode = "change_receipts_invalid" | "change_receipts_duplicate" | "change_receipts_conflict" | "change_receipts_window" | "change_receipts_git" | "change_receipts_write";
/** Stable refusal shared by the SDK, standalone CLI and hosted commands. */
export declare class ChangeReceiptError extends PmCliError {
    /** Matches the refusal code emitted by both command surfaces. */
    readonly code: ChangeReceiptErrorCode;
    /** Keep the SDK error type and the command's file context when supplied. */
    constructor(code: ChangeReceiptErrorCode, message: string, file?: PmCliError);
}
/** Submit an asserted dependency change under a release key; commit is informational. */
export interface ChangeReceipt {
    title: string;
    mergedAt: string;
    release: string;
    id?: string;
    prNumber?: number;
    url?: string;
    commit?: string;
    /** Assert selection by Git reachability. Omit for a timestamp-selected row. */
    selection?: "git-range";
}
/** Rows are in dependency note display order within each release. */
export interface ChangeReceiptDocument {
    schemaVersion: 1;
    changes: ChangeReceipt[];
}
/** Scope a linked PR, local PR number, or opaque ID to its normalized release. */
export declare function changeIdentity(change: Pick<ChangeReceipt, "release" | "id" | "prNumber" | "url">): string;
/** Apply the shared receipt flag rules before reading an input or writing an export. */
export declare function assertReceiptOptions(input: unknown, output: string | undefined, options: Pick<GenerateChangelogOptions, "dependencyUpdates" | "releaseWindows" | "suppressedPendingRelease"> & {
    groupBy?: string;
    check?: boolean;
    allReleaseTags?: boolean;
    limit?: unknown;
    sinceVersion?: unknown;
}): void;
/** Validate a closed schema and unique identities before any records are selected. */
export declare function validateChangeReceipts(value: unknown): ChangeReceiptDocument;
/** Read at most one byte beyond the limit; reject non-files before reading. */
export declare function readChangeReceipts(path: string): ChangeReceiptDocument;
/** Publish a complete document with a same-filesystem atomic replacement. */
export declare function writeChangeReceipts(path: string, document: ChangeReceiptDocument): void;
export {};
//# sourceMappingURL=change-receipts.d.ts.map