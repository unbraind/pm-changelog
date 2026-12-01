import { type RegenerationOptions } from "./check-drift.ts";
import type { WriteChangelogOptions } from "./types.ts";
/** A one-based bullet position within a release, across all its groups. */
type RowPosition = {
    section: string;
    row: number;
};
/** A physical transition can carry both item identities from a paired bullet. */
type RowMove = {
    item: string | null;
    items?: string[];
    before: RowPosition;
    after: RowPosition;
};
/** The two identities and exact prose at an ambiguous paired trailer. */
type PairedReference = {
    ids: [string, string];
    title: string;
    singletonTitle: string;
    linked: boolean;
    upstream?: string;
};
/** A generated row needs current evidence. A committed row can use source evidence too. */
type PairEvidence = (pair: PairedReference, heading: string, committed: boolean, independentDelivery: boolean) => boolean | undefined;
/** Renderer proof of each physical bullet and the tracker identities it represents. */
type RowClaim = {
    kind: "item" | "dependency";
    ids: string[];
};
/** Slot evidence is shared by the standalone CLI and pm host. */
type RenderedEvidence = ReturnType<typeof indexClaims> & {
    hasPair: PairEvidence;
    citationIds: (issue: string, title: string, heading: string) => {
        exact?: string[];
        all: string[];
    };
    historicalDependency: (text: string) => boolean;
    hasLabels: (id: string, left: string, right: string) => boolean;
    trackerTitle: (id: string, title: string) => boolean;
    hasId: (id: string) => boolean;
    prepend: boolean;
};
/** Bind emitted renderer claims to their original bullet slots, even in a merged document. */
declare function indexClaims(markdown: string, lines: Map<number, RowClaim>): {
    claims: Map<string, RowClaim[]>;
    dependencyRows: Set<string>;
};
/** Compare rendered item sets and pair row occurrences locally before finding release moves. */
export declare function observeCheckDrift(committed: string, generated: string, recognizeDependencies?: boolean, evidence?: RenderedEvidence): {
    items_added: number;
    items_removed: number;
    sections_changed: number;
    rows_moved: number;
    rows_reassigned: number;
    membership_changed: boolean;
    membership_uncertain?: true | undefined;
    order_only: boolean;
    affected_sections: string[];
    moved_rows: RowMove[];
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
            membership_uncertain?: true | undefined;
            order_only: boolean;
            affected_sections: string[];
            moved_rows: RowMove[];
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