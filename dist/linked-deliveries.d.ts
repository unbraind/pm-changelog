import { type Dependency } from "@unbrained/pm-cli/sdk";
import type { ChangelogEntryReferences, ChangelogSection, GenerateChangelogOptions, PmItem } from "./types.ts";
/** Only the release projection can attach a mirror to a delivery. Input JSON cannot supply this key. */
export declare const linkedMirror: unique symbol;
/** Replay rows point to the complete capture used for their ambiguity decision. */
export declare const frozenPairingSource: unique symbol;
/** Internal provenance for a copied milestone row. */
export interface PairingItem extends PmItem {
    [frozenPairingSource]?: {
        rows: readonly PmItem[];
        original: PmItem;
    };
}
/** Internal rendering row with the source evidence for a paired entry. */
export interface DeliveryEntry extends PairingItem, ChangelogEntryReferences {
    [linkedMirror]?: PmItem;
}
/** Read only local related dependencies. Unknown fields and malformed older input are inert. */
export declare function relatedDependencies(item: PmItem): Dependency[];
/** Keep only the canonical locator for a citation or a fully attributed importer mirror. */
export declare function releaseIssueUrl(item: PmItem): string | undefined;
/** Require importer ownership of an issue, excluding link-only rows and imported PRs. */
export declare function isImportedIssue(item: PmItem): boolean;
/** Fold unique pairs within each evidence scope. Captures own their complete graph, including unclaimed rows. */
export declare function projectLinkedDeliveries(sections: ChangelogSection[], items: readonly PairingItem[], options: GenerateChangelogOptions): ChangelogSection[];
/** Add native mirror identity and any verified upstream URL only to paired structured entries. */
export declare function linkedIssueFields(item: DeliveryEntry): {
    linked_issue: {
        mirror_id: string;
        url?: string;
    };
} | {
    linked_issue?: undefined;
};
//# sourceMappingURL=linked-deliveries.d.ts.map