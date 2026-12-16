import type { ChangelogOutputMode, ChangelogReleaseWindow } from "./types.ts";
/** Failure categories describe observable output, never a successful check. */
export type CheckDriftClassification = "reorder_only" | "rendering_changed" | "tracker_changed";
/** The original advisory for file checks with only Unreleased drift. */
export declare const PENDING_ONLY_MESSAGE = "Drift classification: pending_only. Only Unreleased differs.";
/** Ordinary checks already succeed when all drift is confined to pending notes. */
export declare const PENDING_ONLY_REMEDY = "Remedy: No change is required. The check already passes.";
/** Read the prepared heading from the tag resolver's synthetic window. */
export declare function preparedReleaseHeading(windows?: readonly ChangelogReleaseWindow[]): string | undefined;
/** Retained Markdown bytes and the link definitions that affect those bytes. */
export interface PendingDriftProjection {
    markdown: string;
    linkedDefinitions: () => string | undefined;
    preparedBodies: string[];
}
/** Compare retained bytes first, then the effective document-scoped definitions.
 * A missing file must still be created, even for an empty release history. */
export declare function comparePendingDrift(committed: string | undefined, generated: string, withoutPending: (markdown: string) => PendingDriftProjection): {
    preparedChanged: boolean;
} | undefined;
/** The CommonMark parser configuration used for published footnotes. */
export declare const FOOTNOTE_MARKDOWN: {
    extensions: import("micromark-util-types").Extension[];
    mdastExtensions: import("mdast-util-from-markdown").Extension[];
};
/** Recover the original link, image and footnote definitions from a Markdown section. */
export declare function markdownDefinitionBlocks(markdown: string): string[];
/** Protect reference labels from CommonMark's case folding of dotless i. */
export declare function referenceSource(markdown: string): {
    source: string;
    restore: (value: string) => string;
} | undefined;
/** Identify tagged sections whose effective link, image or footnote definitions lie outside the section. */
export declare function externallyDefinedReleaseBlocks(markdown: string, sections: readonly {
    index: number;
    end: number;
}[]): ReadonlySet<number>;
/** Legacy destination index used for preamble drift and released item references. */
export type ReleaseReferenceTargets = ReadonlyMap<string, {
    url: string;
    preamble: boolean;
}>;
/** Index each section's references using the full document's first definitions. */
export declare function releaseReferenceTargets(markdown: string, sections: readonly {
    index: number;
    end: number;
}[]): ReadonlyMap<number, ReleaseReferenceTargets>;
/** Only a winning preamble definition can cause preamble-induced drift. */
export declare function preambleReferenceChanged(actual?: ReleaseReferenceTargets, expected?: ReleaseReferenceTargets): boolean;
/** Find a Markdown label whose first definitions disagree across release blocks
 * when one of the blocks is an explicitly selected published section. */
export declare function conflictingRestoredReference(markdown: string, sections: readonly {
    index: number;
    end: number;
    heading: string;
    overridden: boolean;
}[]): {
    label: string;
    headings: string[];
} | undefined;
/** Compare the effective definitions independently of layout or shadowed definitions. */
export declare function retainedReferenceDefinitions(markdown: string, pending: readonly (readonly [number, number])[]): string | undefined;
/** Rendering revisions belonging to the two renderings being compared. */
export interface RenderingRevisions {
    current: string;
    previous: string;
}
/** Compare entry units without losing section boundaries or continuation prose. */
export declare function isEntryReorder(committed: string, generated: string): boolean;
/** An upgrade needs different revisions AND an exact previous-renderer match.
 * A current-version/manual/timestamp reorder supplies neither proof on its own. */
export declare function classifyCheckDrift(committed: string, generated: string, previous: () => string, revisions: RenderingRevisions): CheckDriftClassification;
/** One retained comparison profile with the upgrade that changed its output. */
export interface HistoricalRenderingComparison {
    version: string;
    changedIn: string;
    render: () => string;
}
/** Compare historical renders with the check mode's end-of-file rules.
 * Prepend ignores final blank lines and keeps hard-break spaces significant. */
export declare function diagnoseCheckDrift(committed: string, generated: string, current: string, comparisons: readonly HistoricalRenderingComparison[], mode?: ChangelogOutputMode): {
    classification: CheckDriftClassification;
    changedIn?: string;
    comparedVersion?: string;
};
/** Canonical parsed flags only; arrays retain repeated option/value pairs. */
export type RegenerationOptions = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;
/** A ready command or an explicit requirement to restore the original input. */
export interface RegenerationGuidance {
    argv: string[];
    argv_json: string;
    command?: string;
    input_required: boolean;
    omission_reason?: "credentials" | "windows_command_line_limit";
    shell: "posix" | "powershell";
    message: string;
}
/** Resolve host camel/kebab spellings through the command's actual flag registry.
 * Unknown host internals are not command flags. Canonical supplied keys win. */
export declare function canonicalRegenerationOptions(options: Readonly<Record<string, unknown>>, flags: readonly {
    long?: string;
}[]): RegenerationOptions;
/** Protect JSON strings from PM's text redactor while preserving the original argv on parse. */
declare function regenerationArgvJson(argv: readonly string[], protect: boolean, redact?: ((text: string) => string) | null | undefined): string;
/** Exposes the replay serializer for testing projections with and without a host redactor. */
export declare const checkDriftTestSurface: {
    regenerationArgvJson: typeof regenerationArgvJson;
};
/** Check options on hosted failures that do not offer a regeneration command. */
export declare function regenerationOptionsCarryCredentials(options: RegenerationOptions): boolean;
/** Build from parsed flags, never process.argv or an inferred host entrypoint.
 * Equals syntax keeps leading-dash option values intact, notably --pm-arg pairs.
 * Windows text targets PowerShell. Receipts withhold replay when any word contains credentials. */
export declare function regenerationCommand(options: RegenerationOptions, invocation: readonly string[], platform?: NodeJS.Platform): RegenerationGuidance;
export {};
//# sourceMappingURL=check-drift.d.ts.map