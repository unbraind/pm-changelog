import { type RegenerationOptions } from "./check-drift.ts";
import type { ChangelogDriftOptions, ChangelogDriftPosition, ChangelogDriftResult, ChangelogDriftRow, WriteChangelogOptions } from "./types.ts";
/** Scope an unmatched anonymous occurrence to one document. */
type UnidentifiedRow = ChangelogDriftPosition & {
    side: "committed" | "generated";
    text: string;
};
/** Compare confirmed identities and independently report anonymous physical differences. */
export declare function observeCheckDrift(committed: string, generated: string, sameDefinitions?: boolean, hideRowLinks?: boolean, referenceDrift?: readonly string[]): {
    items_added: number;
    items_removed: number;
    sections_changed: number;
    rows_moved: number;
    rows_reassigned: number;
    membership_changed: boolean;
    membership_uncertain?: true | undefined;
    order_only: boolean;
    affected_sections: string[];
    moved_rows: ChangelogDriftRow[];
    unidentified_rows_count?: number | undefined;
    unidentified_rows?: UnidentifiedRow[] | undefined;
};
/** Describe observable drift in rendered Markdown without rerendering or reading files. */
export declare function describeChangelogDrift(committed: string, generated: string, options?: ChangelogDriftOptions): ChangelogDriftResult;
/** Return the built-in check's drift diagnostic block without a trailing newline. */
export declare function formatChangelogDrift(committed: string, generated: string, options?: ChangelogDriftOptions): string;
/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export declare function describeCheckDrift(committed: string, generated: string, options: WriteChangelogOptions, parsed: RegenerationOptions, invocation: readonly string[], hostPreview?: readonly string[], referenceDrift?: readonly string[]): {
    classification: import("./check-drift.ts").CheckDriftClassification;
    explanation: string;
    message: string;
    details: {
        drift: {
            items_added: number;
            items_removed: number;
            sections_changed: number;
            rows_moved: number;
            rows_reassigned: number;
            membership_changed: boolean;
            membership_uncertain?: true | undefined;
            order_only: boolean;
            affected_sections: string[];
            moved_rows: ChangelogDriftRow[];
            unidentified_rows_count?: number | undefined;
            unidentified_rows?: UnidentifiedRow[] | undefined;
        };
        remedy: string;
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