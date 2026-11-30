import { type RegenerationOptions } from "./check-drift.ts";
import type { WriteChangelogOptions } from "./types.ts";
/** A one-based bullet position within a release, across all its groups. */
type RowPosition = {
    section: string;
    row: number;
};
/** Evidence that two adjacent plain identifiers belong to one rendered entry. */
type PairEvidence = (delivery: string, mirror: string, deliveryRow: string) => boolean;
/** Compare rendered item sets and pair row occurrences locally before finding release moves. */
export declare function observeCheckDrift(committed: string, generated: string, recognizeDependencies?: boolean, hasPair?: PairEvidence): {
    items_added: number;
    items_removed: number;
    sections_changed: number;
    rows_moved: number;
    rows_reassigned: number;
    membership_changed: boolean;
    order_only: boolean;
    affected_sections: string[];
    moved_rows: {
        item: string | null;
        before: RowPosition;
        after: RowPosition;
    }[];
};
/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export declare function describeCheckDrift(committed: string, generated: string, options: WriteChangelogOptions, parsed: RegenerationOptions, invocation: readonly string[]): {
    classification: import("./check-drift.ts").CheckDriftClassification;
    message: string;
    details: {
        drift: {
            items_added: number;
            items_removed: number;
            sections_changed: number;
            rows_moved: number;
            rows_reassigned: number;
            membership_changed: boolean;
            order_only: boolean;
            affected_sections: string[];
            moved_rows: {
                item: string | null;
                before: RowPosition;
                after: RowPosition;
            }[];
        };
        rendering_version: string;
        previous_rendering_version: string;
        rendering_changed_in?: string | undefined;
        compared_rendering_version?: string | undefined;
        regeneration_argv?: string[] | undefined;
        regeneration_shell?: "posix" | "powershell" | undefined;
        regeneration_input_required?: boolean | undefined;
        regeneration_command?: string | undefined;
    };
    guidance: import("./check-drift.ts").RegenerationGuidance | undefined;
};
export {};
//# sourceMappingURL=check-diagnostics.d.ts.map