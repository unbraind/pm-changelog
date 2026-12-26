import { PublishedSectionRelocationError } from "./published-relocations.js";
import { assertOmissionCheckApplicable, ChangelogOmissionError, closedItemOmissionDiagnostic, closedItemOmissionTiers } from "./omission-check.js";
import { encodeUnicodeOutput, stringifyUnicodeOutput } from "./output-unicode.js";
import { assertReceiptOptions, readChangeReceipts } from "./change-receipts.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as pmSdk from "@unbrained/pm-cli/sdk";
import { defineExtension, estimatePmOutputTokens, getActiveExtensionRegistrations, listAllItemMetadata, locateItem, readLocatedItem, readSettings, resolveItemTypeRegistry, resolvePmDiagnosticOutputBudget, resolveRuntimeStatusRegistry, EXIT_CODE, PmCliError, } from "@unbrained/pm-cli/sdk";
import { AGENT_CONTRACT_DRIFT_FLAGS, runAgentContractDriftCommand } from "./agent-contract-command.js";
import { AUDIENCE_CONTRACT_FLAGS, runAudienceContractsCommand } from "./audience-command.js";
import { RELEASE_CORRECTION_FLAGS, runReleaseCorrectionsCommand } from "./release-correction-command.js";
import { CONSUMER_UPGRADE_FLAGS, runConsumerUpgradesCommand } from "./consumer-upgrade-command.js";
import { DirectoryReleaseMilestoneStore, assertTrackerMilestoneOptions, createReleaseMilestone, readReleaseMilestones, readTrackerReleaseSnapshot, resolveTrackerReleaseHistory } from "./milestones.js";
import { auditChangelogClaims, assertChangelogClaims, formatClaimAudit, parseClaimTestReceipts } from "./claim-audit.js";
import { countNonChangeClosures } from "./closure-policy.js";
import { PENDING_ONLY_MESSAGE, PENDING_ONLY_REMEDY, canonicalRegenerationOptions, regenerationCommand, regenerationOptionsCarryCredentials } from "./check-drift.js";
import { describeCheckDrift } from "./check-diagnostics.js";
import { InvalidSectionOverrideError, publishedSectionReceipt, publishedSectionOmissionHints, RENDERING_VERSION, PREVIOUS_RENDERING_VERSION, assertRequestedRelease, requestedReleaseSuppressed, MissingRequestedReleaseError, MissingChangelogHistoryError, resolveChangelogHistory, buildChangelogDocument, createChangelog, createChangelogExport, createChangelogSummary, exportChangeReceipts, explainChangelogSelection, formatSummaryLine, lintChangelogEntries, parseChangelogEntryFrom, mergeChangelog, resolveInstalledPmCommand, suggestSemver, writeChangelog } from "./generator.js";
import { MissingTagHistoryError, StaleReleaseTagsError, resolveGenerationReleaseWindows, resolveReleaseContext, resolveReleaseTagWindowResolution, } from "./release-context.js";
import { resolveGitReleaseHistory, resolveLateRecordedClosures } from "./release-membership.js";
/** Flags with the same spelling and help in generate and export. */
const releaseContextFlags = [
    { long: "--history-path", value_name: "file", description: "Repository-relative committed changelog (default: CHANGELOG.md)" },
    { long: "--release-version", value_name: "version", description: "Release/version heading (default: Unreleased)" },
    { long: "--release-version-from-package", description: "Read release/version heading from nearest package.json" },
    { long: "--date", value_name: "date", description: "Unconditional release heading date override (recommended: YYYY-MM-DD)" },
    { long: "--date-fallback", value_name: "date", description: "Use this heading date only when no release tag exists" },
    { long: "--date-from-version", description: "Derive the no-tag fallback from a YYYY.M.D release version" },
    { long: "--since", value_name: "date", description: "Include items changed on or after this date" },
    { long: "--since-previous-tag", description: "Derive --since from the previous git tag" },
    { long: "--until", value_name: "date", description: "Include items changed on or before this date" },
    { long: "--until-release-tag", description: "Derive --until from the current release tag when it exists" },
    { long: "--change-receipts", value_name: "file", description: "Read asserted changes from JSON. Incompatible with --no-dependency-updates" },
    { long: "--export-change-receipts", value_name: "file", description: "Export Git dependency changes for one release or Unreleased without reading tracker items" },
];
/** Flags with the same spelling and help in generate and export. */
const itemLinkFlags = [
    { long: "--item-url-base", value_name: "url", description: "Make item IDs clickable links to .toon files under the base URL" },
    { long: "--item-ref-style", value_name: "style", description: "How item IDs render: auto (default), label (neutral/public-safe), toon (force blob link), github (public issue/PR link from gh:owner/repo#N provenance tag)" },
    { long: "--exclude-tag", value_name: "list", description: "Omit items carrying any of these comma-separated tags (ignore convention, e.g. changelog:ignore)" },
    { long: "--respect-item-release", description: "Treat an item release field as the authority for its single version window: keep it when it matches the release version regardless of timestamps, drop it otherwise (--all-release-tags always honors the field)" },
];
/** Collect publication options shared by the hosted generate and export paths. */
function releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption) {
    const receipts = stringOption(ctx.options, "change-receipts", "changeReceipts");
    return {
        itemUrlBase: stringOption(ctx.options, "item-url-base", "itemUrlBase"),
        itemRefStyle: itemRefStyleOption(ctx.options),
        respectItemRelease: booleanOption(ctx.options, "respect-item-release", "respectItemRelease"),
        excludeTags: excludeTagsOption(ctx.options),
        dependencyUpdates,
        gitCwd: ctx.pm_root,
        pendingRelease: Boolean(releaseContext.version && !releaseContext.releaseTag && (booleanOption(ctx.options, "since-previous-tag", "sincePreviousTag") || booleanOption(ctx.options, "until-release-tag", "untilReleaseTag"))),
        dependencySinceRef: releaseContext.previousTag,
        dependencyUntilRef: releaseContext.releaseTag,
        dependencyCutoff: untilOption,
        receiptSince: stringOption(ctx.options, "since", "since"),
        ...(receipts === undefined ? {} : {
            changeReceipts: readChangeReceipts(receipts),
            receiptVersionExplicit: stringOption(ctx.options, "release-version", "releaseVersion") === undefined ? false : undefined,
        }),
    };
}
/** Resolve the argv prefix that launches the installed PM JavaScript entry,
 * bypassing npm and Bun shims on Windows. */
function extensionRegenerationInvocation(pmRoot, json, platform = process.platform) {
    const args = ["--path", pmRoot, ...(json ? ["--json"] : []), "changelog", "generate"];
    if (platform !== "win32")
        return ["pm", ...args];
    const host = resolveInstalledPmCommand();
    return [host.bin, ...host.argsPrefix, ...args];
}
/** Render Windows guidance with the installed PM JavaScript entry, bypassing npm
 * and Bun shims. The structured argv describes the same launch as the copied text. */
function extensionRegenerationCommand(options, pmRoot, json, platform = process.platform) {
    return regenerationCommand(options, extensionRegenerationInvocation(pmRoot, json, platform), platform);
}
/** Keep a direct replay array when the host preserves each word in structured details. */
function hostedDriftReceiptDetails(details, guidance, redact = Reflect.get(pmSdk, "redactUrlCredentialsInText")) {
    const { regeneration_argv: _argv, ...rest } = details;
    if (!guidance)
        return rest;
    const { remedy: _remedy, ...replayDetails } = rest;
    const { argv, argv_json } = guidance;
    // Verification facts need escapes for the entire serialized vector. The host
    // also projects each structured string separately, so a word containing @
    // can be safe in details even when its spelling in the fact is escaped.
    return argv_json === JSON.stringify(argv) || argv.every((word) => redact?.(word) === word)
        ? { ...replayDetails, regeneration_argv: argv }
        : { ...replayDetails, regeneration_argv_json: argv_json };
}
/** Reserve bytes for PM's formatting, refusal metadata and compact recovery fields. */
const HOSTED_ERROR_ENVELOPE_BYTES = { text: 512, json: 1024 };
/** The PM host admits up to 4 KiB of compact JSON in its structured details slot. */
const HOSTED_ERROR_DETAILS_BYTES = 4096;
/** Check the whole replay bundle before any part enters the host's bounded diagnostic. */
function hostedDriftPayloadFits(payload, json, ceilings = resolvePmDiagnosticOutputBudget("error").default_max_estimated_tokens_by_format) {
    const format = json ? "json" : "text";
    if (json && payload.details && Buffer.byteLength(JSON.stringify(payload.details), "utf8") > HOSTED_ERROR_DETAILS_BYTES)
        return false;
    const rendered = json ? JSON.stringify(payload, null, 2)
        : [payload.title, payload.detail, payload.required, ...payload.verification_errors].join("\n");
    return estimatePmOutputTokens(Buffer.byteLength(rendered, "utf8") + HOSTED_ERROR_ENVELOPE_BYTES[format]) <= ceilings[format];
}
/** Keep the output path whenever the compact error can carry it in full. */
function compactHostedDriftDetail(title, explanation, action, json) {
    const detail = `${title}\n${explanation}`;
    return hostedDriftPayloadFits({ ...action, title, detail }, json) ? detail : `Changelog is out of date.\n${explanation}`;
}
/** Preserve the selection after dropping replay fields. Bound the full
 * structured payload and include an explicit count for any omitted rows. */
function compactPublishedSectionDetails(payload, selection) {
    const full = { ...payload.details, published_section_overrides: [...selection] };
    if (hostedDriftPayloadFits({ ...payload, details: full }, true))
        return full;
    // Give the override rows the details budget. The error message already
    // summarizes drift, so samples need not compete with the receipt.
    const { drift: _drift, ...rendering } = payload.details;
    const prefix = [];
    const partial = { ...rendering, drift_omitted: true, published_section_overrides: prefix,
        published_section_overrides_omitted_count: selection.length };
    for (const entry of selection) {
        prefix.push(entry);
        partial.published_section_overrides_omitted_count--;
        if (!hostedDriftPayloadFits({ ...payload, details: partial }, true)) {
            prefix.pop();
            partial.published_section_overrides_omitted_count++;
            break;
        }
    }
    return partial;
}
/** A bounded action for invocations that do not fit as an exact replay. */
const RERUN_ORIGINAL_REGENERATION = "Rerun the original command without --check or --check-pending using the same options.";
const BODY_ENRICHMENT_DEPENDENCIES = {
    readSettings,
    resolveItemTypeRegistry,
    locateItem,
    readLocatedItem,
};
/** Determine whether an unknown command result carries valid pre-rendered changelog output. */
function isRenderedCommandResult(value) {
    return (typeof value === "object" &&
        value !== null &&
        "pmChangelogRendered" in value &&
        value.pmChangelogRendered === true &&
        "output" in value &&
        typeof value.output === "string");
}
/** Serialize a structured changelog value into the marker consumed by scoped renderers. */
function renderedCommandResult(value) {
    // `value` is `unknown`, so `undefined`/functions/symbols are reachable inputs;
    // `JSON.stringify` returns `undefined` for those, which would print the literal
    // string "undefined" instead of JSON. Reject rather than emit invalid output.
    const serialized = stringifyUnicodeOutput(value, 2);
    if (serialized === undefined) {
        throw new TypeError("Rendered changelog value is not JSON-serializable");
    }
    const output = `${serialized}\n`;
    return { pmChangelogRendered: true, output };
}
/** Return owned pre-rendered output or defer unrelated results to the host renderer. */
function renderCommandResult(context) {
    return isRenderedCommandResult(context?.result) ? context.result.output : null;
}
/** Emit advisory diagnostics on stderr and include them in the host receipt. */
function reportOmissions(result) {
    for (const warning of result.warnings ?? [])
        console.error(`Warning: ${warning}`);
    return result.warnings ? { warnings: result.warnings } : {};
}
/** Extend an `--explain-selection` report with one hint per published section
 * that silently drops items, mirroring the CLI's `--explain` output. */
function appendPublishedSectionHints(report, omitted) {
    if (report)
        report.hints.push(...publishedSectionOmissionHints(omitted));
}
export default defineExtension({
    name: "pm-changelog",
    version: "2026.12.26",
    activate(api) {
        api.registerItemFields([{ name: "change_facets", type: "array", optional: true }, { name: "contract_change", type: "object", optional: true }]);
        api.registerCommand({
            name: "changelog drift",
            description: "Index declared agent-behavior obligation changes across releases; read-only, no git required.",
            flags: AGENT_CONTRACT_DRIFT_FLAGS,
            async run(ctx) {
                return { pmChangelogRendered: true, output: await runAgentContractDriftCommand(ctx.pm_root, ctx.options, ctx.global.json) };
            },
        });
        api.registerCommand({
            name: "changelog corrections",
            description: "Append or view linked factual corrections without rewriting published milestones; no git required.",
            arguments: [{ name: "action", required: true, description: "append or view" }],
            flags: RELEASE_CORRECTION_FLAGS,
            async run(ctx) {
                return { pmChangelogRendered: true, output: await runReleaseCorrectionsCommand(ctx.pm_root, ctx.args[0] ?? "", ctx.options, ctx.global.json, ctx.global.author) };
            },
        });
        api.registerCommand({
            name: "changelog upgrades",
            description: "Compile ordered explicit breaking-change obligations for a consumer release range; read-only, no git required.",
            flags: CONSUMER_UPGRADE_FLAGS,
            async run(ctx) {
                return { pmChangelogRendered: true, output: await runConsumerUpgradesCommand(ctx.pm_root, ctx.options, ctx.global.json) };
            },
        });
        api.registerCommand({
            name: "changelog contracts",
            description: "Publish declared audience facets with a common canonical attribution ledger; no git required.",
            flags: AUDIENCE_CONTRACT_FLAGS,
            async run(ctx) {
                return { pmChangelogRendered: true, output: await runAudienceContractsCommand(ctx.pm_root, ctx.options, ctx.global.json) };
            },
        });
        api.registerCommand({
            name: "changelog milestone create",
            description: "Freeze immutable release membership from a tracker without git.",
            arguments: [{ name: "name", required: true, description: "Immutable release name" }],
            flags: [{ long: "--items", value_name: "query", description: "* or AND terms: id:, status:, type:, tag:, release: (comma alternatives)" }],
            async run(ctx) {
                const name = ctx.args[0] ?? "";
                const milestone = await createReleaseMilestone(new DirectoryReleaseMilestoneStore(ctx.pm_root), name, await readTrackerReleaseSnapshot(ctx.pm_root), stringOption(ctx.options, "items", "items"));
                return { name: milestone.name, fingerprint: milestone.fingerprint, item_count: milestone.items.length, captured_at: milestone.capturedAt };
            },
        });
        const generateCommand = {
            name: "changelog generate",
            description: "Generate a CHANGELOG.md file from pm items.",
            intent: "generate changelog release notes from completed pm items",
            examples: [
                "pm changelog generate",
                "pm changelog generate --release-version 1.2.0",
                "pm changelog generate --release-version-from-package --since-previous-tag --until-release-tag",
                "pm changelog generate --all-release-tags --mode replace",
                "pm changelog generate --output RELEASE_NOTES.md --since 2026-05-01",
                "pm changelog generate --stdout --group-by release",
                "pm changelog generate --stdout --group-by milestone",
                "pm changelog generate --stdout --explain-selection",
                "pm changelog generate --check --mode prepend --release-version 1.2.0",
            ],
            flags: [
                { long: "--audit-evidence", description: "Audit rendered claims instead of writing notes; --check refuses gaps" },
                { long: "--audit-receipts", value_name: "file", description: "JSON test execution receipts: item, command, outcome, reference" },
                { long: "--output", value_name: "file", description: "Output file path (default: CHANGELOG.md)" },
                { long: "--stdout", description: "Return markdown instead of writing a file" },
                { long: "--title", value_name: "text", description: "Changelog title (default: Changelog)" },
                ...releaseContextFlags.map((flag) => ({ ...flag })),
                { long: "--milestones", description: "Use immutable tracker release milestones instead of git boundaries" },
                { long: "--all-release-tags", description: "Rebuild full history from git release tag windows" },
                { long: "--remote", value_name: "name", description: "Remote for release tag verification (default: origin)" },
                { long: "--no-verify-remote-release-tags", description: "Use local tags without a remote read" },
                { long: "--release-tag-pattern", value_name: "glob", description: "Git tag glob (default: v-prefixed or unprefixed versions)" },
                { long: "--status", value_name: "list", description: "Comma-separated status IDs/aliases (default: done roles)" },
                { long: "--entry-from", value_name: "field", description: "Prefer title (default) or close_reason; blank resolution falls back to title" },
                { long: "--group-by", value_name: "mode", description: "version, release, or milestone (default: version)" },
                { long: "--section-by", value_name: "mode", description: "Within-release grouping: category, type, status, or label (default: category)" },
                { long: "--conventional", description: "Use Conventional-Commits headings (Features/Bug Fixes/...) for category grouping" },
                { long: "--contributors", description: "Append a Contributors list per release from item assignee/author" },
                { long: "--limit", value_name: "n", description: "Keep only the most recent N release sections (history modes only)" },
                { long: "--since-version", value_name: "version", description: "Keep only releases at or newer than this version (history modes only)" },
                { long: "--breaking-changes", description: "Emit a Breaking Changes section listing items detected as breaking" },
                { long: "--suggest-semver", description: "Return a suggested semver bump (major/minor/patch); never writes the changelog" },
                { long: "--body-preview", value_name: "n", description: "Append the first N chars of each item body to its entry" },
                { long: "--emoji-prefix", description: "Prefix section headings with conventional emoji (Added 🎉, Fixed 🐛, ...)" },
                { long: "--include-metadata", description: "Append compact item metadata (type/status/priority/release/milestone) to each entry" },
                { long: "--changelog-json", description: "Return the full structured changelog document (releases->sections->items)" },
                { long: "--explain-selection", description: "Return item-selection diagnostics (counts, exclusions, hints)" },
                { long: "--summary", description: "Return a compact one-line-per-change summary instead of full markdown" },
                { long: "--format", value_name: "md|json", description: "Output format: md (default) or json for machine-readable output" },
                { long: "--mode", value_name: "mode", description: "replace or prepend existing changelog (default: replace)" },
                { long: "--include-empty", description: "Keep empty release sections; omit empty Unreleased" },
                { long: "--include-links", description: "Include item URLs in generated entries (default: false)" },
                ...itemLinkFlags.map((flag) => ({ ...flag })),
                { long: "--dependency-updates", description: "Add Dependabot notes to every git window; default non-merge Dependabot notes for itemless pending windows, retained after tagging only when the history changelog at that tag contains the version heading" },
                { long: "--no-dependency-updates", description: "Disable git notes including the itemless default" },
                { long: "--no-pending-release", description: "Nothing is being released right now: suppress the pending release window for an untagged package version" },
                { long: "--check-pending", description: "Strict file check including pending notes; implies --check" },
                { long: "--check-preview", description: "Return the full output expected by a file check without writing it" },
                { long: "--check", description: "Check released history; pending notes are advisory" },
                { long: "--fail-on-omitted", description: "Fail a file check or check preview when selected closed items are missing" },
            ],
            async run(ctx) {
                const explicitOutput = stringOption(ctx.options, "output", "output");
                const output = explicitOutput ?? "CHANGELOG.md";
                const checkPreview = booleanOption(ctx.options, "check-preview", "checkPreview");
                const stdout = checkPreview || Boolean(ctx.options["stdout"]);
                const checkPending = booleanOption(ctx.options, "check-pending", "checkPending");
                const check = checkPreview || checkPending || Boolean(ctx.options["check"]);
                const checkOptions = { check, checkPending, failOnOmitted: booleanOption(ctx.options, "fail-on-omitted", "failOnOmitted") };
                const groupByOption = stringOption(ctx.options, "group-by", "groupBy") ?? "version";
                const receiptOutput = stringOption(ctx.options, "export-change-receipts", "exportChangeReceipts");
                const allReleaseTags = booleanOption(ctx.options, "all-release-tags", "allReleaseTags");
                const dependencyUpdates = refuseDependencyGrouping(ctx.options, groupByOption);
                assertReceiptOptions(stringOption(ctx.options, "change-receipts", "changeReceipts"), receiptOutput, {
                    groupBy: groupByOption, check, dependencyUpdates, allReleaseTags, limit: ctx.options.limit,
                    sinceVersion: stringOption(ctx.options, "since-version", "sinceVersion"),
                });
                const modeOption = ctx.options["mode"] ?? "replace";
                // Throw (with a numeric exitCode) rather than returning { error }: the
                // runtime treats a returned object as a successful run (exit 0), so a
                // returned error silently passed validation failures. A PmCliError
                // carries its exitCode so the handler exits non-zero and runs once.
                if (groupByOption !== "version" && groupByOption !== "release" && groupByOption !== "milestone") {
                    throw new PmCliError("--group-by must be 'version', 'release', or 'milestone'", EXIT_CODE.USAGE);
                }
                if (modeOption !== "replace" && modeOption !== "prepend") {
                    throw new PmCliError("--mode must be 'replace' or 'prepend'", EXIT_CODE.USAGE);
                }
                const sectionByOption = stringOption(ctx.options, "section-by", "sectionBy") ?? "category";
                if (sectionByOption !== "category" && sectionByOption !== "type" && sectionByOption !== "status" && sectionByOption !== "label") {
                    throw new PmCliError("--section-by must be 'category', 'type', 'status', or 'label'", EXIT_CODE.USAGE);
                }
                // Validate --format up front (matching `changelog export`) instead of
                // silently treating unsupported values as the default markdown output.
                const formatOption = stringOption(ctx.options, "format", "format");
                const normalizedFormat = formatOption?.trim().toLowerCase();
                if (normalizedFormat !== undefined && normalizedFormat !== "md" && normalizedFormat !== "markdown" && normalizedFormat !== "json") {
                    throw new PmCliError("--format must be 'md' or 'json'", EXIT_CODE.USAGE);
                }
                const wantsJsonFormat = normalizedFormat === "json";
                const auditEvidence = booleanOption(ctx.options, "audit-evidence", "auditEvidence");
                const summaryOption = booleanOption(ctx.options, "summary", "summary");
                const suggestSemverOption = booleanOption(ctx.options, "suggest-semver", "suggestSemver");
                const changelogJson = booleanOption(ctx.options, "changelog-json", "changelogJson") || (wantsJsonFormat && !suggestSemverOption);
                const projectedOutput = auditEvidence || summaryOption || changelogJson || suggestSemverOption;
                assertOmissionCheckApplicable(checkOptions, !projectedOutput && (!stdout || checkPreview));
                const limitValue = parseLimitOption(ctx.options);
                const groupBy = groupByOption;
                const sectionBy = sectionByOption;
                const mode = modeOption;
                const statuses = ctx.options["status"]
                    ?.split(",")
                    .map((status) => status.trim())
                    .filter(Boolean);
                const milestones = booleanOption(ctx.options, "milestones", "milestones");
                if (milestones)
                    assertTrackerMilestoneOptions([
                        ctx.options["body-preview"], ctx.options.bodyPreview,
                        ...["all-release-tags", "since-previous-tag", "until-release-tag", "release-version-from-package", "release-version", "date", "date-fallback", "date-from-version", "since", "until", "dependency-updates", "change-receipts", "export-change-receipts", "respect-item-release"].map((key) => ctx.options[key] ?? ctx.options[key.replace(/-([a-z])/g, (_, character) => character.toUpperCase())]),
                        groupBy !== "version",
                    ]);
                const releaseVersion = stringOption(ctx.options, "release-version", "releaseVersion");
                const versionFromPackage = booleanOption(ctx.options, "release-version-from-package", "releaseVersionFromPackage");
                const titleOption = stringOption(ctx.options, "title", "title");
                const dateOption = stringOption(ctx.options, "date", "date");
                const dateFallback = stringOption(ctx.options, "date-fallback", "dateFallback");
                const dateFromVersion = booleanOption(ctx.options, "date-from-version", "dateFromVersion");
                const sinceOption = stringOption(ctx.options, "since", "since");
                const untilOption = stringOption(ctx.options, "until", "until");
                const releaseContext = milestones ? {} : withReleaseContextDiagnostics(() => resolveReleaseContext({
                    cwd: ctx.pm_root,
                    version: releaseVersion,
                    versionFromPackage,
                    dateFallback,
                    dateFromVersion,
                    since: sinceOption,
                    sincePreviousTag: booleanOption(ctx.options, "since-previous-tag", "sincePreviousTag"),
                    until: untilOption,
                    untilReleaseTag: booleanOption(ctx.options, "until-release-tag", "untilReleaseTag"),
                }));
                const releaseOptions = releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption);
                if (receiptOutput !== undefined)
                    return exportChangeReceipts(receiptOutput, { items: [], ...releaseContext, ...releaseOptions });
                // Same policy as the CLI: forward the resolved windows and the
                // suppressed pending release (so items declaring that version land
                // under `Unreleased`, not an older real release), spelling an empty
                // resolution as absent history so a pre-first-release repository keeps
                // the single-section `## Unreleased` fallback.
                const windowResolution = allReleaseTags
                    ? withTagHistoryDiagnostics(() => resolveReleaseTagWindowResolution({
                        cwd: ctx.pm_root,
                        tagPattern: stringOption(ctx.options, "release-tag-pattern", "releaseTagPattern"),
                        remoteVerification: booleanOption(ctx.options, "no-verify-remote-release-tags", "noVerifyRemoteReleaseTags")
                            ? undefined : { remote: stringOption(ctx.options, "remote", "remote"),
                            acceptHeadRelease: check && versionFromPackage && releaseVersion === undefined },
                        includeOrphaned: true,
                        pendingVersion: releaseContext.version,
                        pendingTimestamp: untilOption ?? dateOption ?? releaseContext.date,
                        pendingRelease: booleanOption(ctx.options, "no-pending-release", "noPendingRelease") ? false : undefined,
                    }))
                    : undefined;
                const { releaseWindows, suppressedPendingRelease } = windowResolution
                    ? resolveGenerationReleaseWindows(windowResolution)
                    : {};
                const items = milestones ? [...(await readTrackerReleaseSnapshot(ctx.pm_root)).items] : await listWorkspaceItemMetadata(ctx.pm_root);
                const bodyPreview = parseBodyPreviewOption(ctx.options);
                // listAllItemMetadata omits item bodies, so --body-preview would silently
                // render nothing (GH #27). Load bodies on demand only when previewing.
                if (bodyPreview !== undefined && bodyPreview > 0) {
                    await enrichItemBodies(ctx.pm_root, items);
                }
                const generationOptions = {
                    items,
                    statusRegistry: resolveRuntimeStatusRegistry((await readSettings(ctx.pm_root)).schema),
                    title: titleOption,
                    version: releaseContext.version,
                    date: dateOption ?? releaseContext.date,
                    dateFromVersion: dateFromVersion && dateOption === undefined,
                    versionDateHeadingTimestamp: allReleaseTags ? untilOption : undefined,
                    since: releaseContext.since,
                    until: releaseContext.until,
                    admitLateBacklog: sinceOption === undefined && Boolean(releaseContext.previousTag),
                    releaseWindows: releaseWindows ?? (allReleaseTags ? [] : undefined),
                    suppressedPendingRelease,
                    includeStatuses: statuses,
                    groupBy,
                    sectionBy,
                    entryFrom: entryFromOption(ctx.options),
                    conventional: booleanOption(ctx.options, "conventional", "conventional"),
                    contributors: booleanOption(ctx.options, "contributors", "contributors"),
                    limit: limitValue,
                    sinceVersion: stringOption(ctx.options, "since-version", "sinceVersion"),
                    breakingChanges: booleanOption(ctx.options, "breaking-changes", "breakingChanges"),
                    bodyPreview,
                    emojiPrefix: booleanOption(ctx.options, "emoji-prefix", "emojiPrefix"),
                    includeMetadata: booleanOption(ctx.options, "include-metadata", "includeMetadata"),
                    suggestSemver: booleanOption(ctx.options, "suggest-semver", "suggestSemver"),
                    includeEmpty: booleanOption(ctx.options, "include-empty", "includeEmpty"),
                    includeLinks: booleanOption(ctx.options, "include-links", "includeLinks"),
                    ...releaseOptions,
                };
                withChangelogHistory(generationOptions, ctx.options, explicitOutput);
                if (milestones) {
                    const history = resolveTrackerReleaseHistory(await readReleaseMilestones(new DirectoryReleaseMilestoneStore(ctx.pm_root)), items, generationOptions.statusRegistry);
                    Object.assign(generationOptions, history);
                }
                // Hosted stdout renders without reading the destination unless it previews a file write.
                const publicationDestination = !projectedOutput && (!stdout || checkPreview) ? resolve(output) : undefined;
                const destinationClosures = new Map();
                const lateRecordedClosures = await resolveLateRecordedClosures({ ...generationOptions, mode }, ctx.pm_root, publicationDestination, destinationClosures);
                Object.assign(generationOptions, { lateRecordedClosures });
                if (allReleaseTags) {
                    try {
                        Object.assign(generationOptions, await resolveGitReleaseHistory(generationOptions, ctx.pm_root, destinationClosures));
                    }
                    catch (error) {
                        throw new PmCliError(`Cannot verify release membership: ${String(error)}`, EXIT_CODE.GENERIC_FAILURE);
                    }
                }
                // Keep the full-file history exception for Markdown previews, as in the CLI.
                const fullFileHistory = allReleaseTags && (!stdout || checkPreview) && !projectedOutput
                    && limitValue === undefined && generationOptions.sinceVersion === undefined;
                if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) {
                    withRequestedReleaseDiagnostics(() => assertRequestedRelease(generationOptions, !projectedOutput && (!stdout || checkPreview)));
                }
                if (check) {
                    for (const warning of lintChangelogEntries(generationOptions))
                        console.error(`Warning: ${warning}`);
                }
                // pm-cli 2026.9.5 owns `--explain` as root-help expansion, so the
                // extension cannot declare that spelling. Selection diagnostics stay
                // available under `--explain-selection`; the standalone CLI keeps
                // `--explain` because it is not a pm subcommand.
                if (auditEvidence) {
                    const receiptFile = stringOption(ctx.options, "audit-receipts", "auditReceipts");
                    const receipts = receiptFile === undefined ? [] : parseClaimTestReceipts(readFileSync(receiptFile, "utf-8"));
                    const report = auditChangelogClaims(generationOptions, receipts);
                    const output = formatClaimAudit(report, wantsJsonFormat || ctx.global.json ? "json" : "toon");
                    if (check) {
                        if (!report.ready)
                            process.stderr.write(output);
                        assertChangelogClaims(report);
                    }
                    return { pmChangelogRendered: true, output };
                }
                const selectionReport = booleanOption(ctx.options, "explain-selection", "explainSelection")
                    ? explainChangelogSelection(generationOptions)
                    : undefined;
                // OPT-IN (`--summary`): compact one-line-per-change output for quick
                // agent scanning. Never writes a file.
                if (summaryOption) {
                    const entries = withTagHistoryDiagnostics(() => createChangelogSummary(generationOptions, wantsJsonFormat));
                    if (wantsJsonFormat) {
                        return renderedCommandResult({
                            entries,
                            format: "json",
                            item_count: entries.length,
                            excluded_non_change_count: countNonChangeClosures(generationOptions.items, generationOptions),
                            ...(selectionReport ? { selection_report: selectionReport } : {}),
                        });
                    }
                    const lines = entries.map((entry) => formatSummaryLine(entry));
                    return {
                        summary: lines.join("\n"),
                        format: "text",
                        item_count: entries.length,
                        ...(selectionReport ? { selection_report: selectionReport } : {}),
                    };
                }
                // OPT-IN (`--changelog-json` or `--format json`): structured document;
                // never writes a file. `--suggest-semver` keeps its dedicated JSON shape
                // below instead of being aliased to the full document.
                if (changelogJson) {
                    const document = withTagHistoryDiagnostics(() => buildChangelogDocument(generationOptions));
                    publishedSectionReceipt(document.published_section_overrides);
                    appendPublishedSectionHints(selectionReport, document.published_section_omitted_items);
                    const toon = ctx.global.outputFormat === "toon" && !ctx.global.json && !wantsJsonFormat;
                    const result = {
                        document,
                        format: toon ? "toon" : "json",
                        item_count: document.item_count,
                        ...(selectionReport ? { selection_report: selectionReport } : {}),
                    };
                    return toon ? { pmChangelogRendered: true, output: encodeUnicodeOutput(result) + "\n" } : renderedCommandResult(result);
                }
                // OPT-IN (`--suggest-semver`) standalone: emit only the semver analysis;
                // never writes a file and never alters default markdown.
                if (suggestSemverOption) {
                    const suggestion = suggestSemver(generationOptions);
                    return renderedCommandResult({
                        suggested_semver: suggestion,
                        excluded_non_change_count: countNonChangeClosures(generationOptions.items, generationOptions),
                        format: "json",
                        ...(selectionReport ? { selection_report: selectionReport } : {}),
                    });
                }
                if (stdout) {
                    const preview = checkPreview
                        ? withTagHistoryDiagnostics(() => writeChangelog({ ...generationOptions, output, mode, ...checkOptions, checkPreview }))
                        : undefined;
                    const generated = preview ?? withTagHistoryDiagnostics(() => createChangelog(generationOptions));
                    // A planned tag copy already includes its final line endings. A
                    // second merge into an empty document would trim them.
                    const merged = preview ?? (mode === "prepend" && !generated.publishedSectionOverrides
                        ? mergeChangelog(undefined, generated.markdown, { title: titleOption })
                        : { markdown: generated.markdown, action: mode === "prepend" ? "created" : "replaced", changed: true });
                    appendPublishedSectionHints(selectionReport, generated.publishedSectionOmittedItems);
                    return {
                        ...reportOmissions(generated),
                        ...publishedSectionReceipt(generated.publishedSectionOverrides, generated.publishedSectionOmittedItems),
                        changelog: merged.markdown,
                        action: merged.action,
                        changed: merged.changed,
                        item_count: generated.itemCount,
                        excluded_non_change_count: generated.excludedNonChangeCount,
                        ...(selectionReport ? { selection_report: selectionReport } : {}),
                    };
                }
                const result = withTagHistoryDiagnostics(() => writeChangelog({
                    ...generationOptions,
                    output,
                    mode,
                    ...checkOptions,
                }));
                if (result.changed && check) {
                    const committed = existsSync(result.output) ? readFileSync(result.output, "utf-8") : "";
                    const parsed = canonicalRegenerationOptions(ctx.options, generateCommand.flags ?? []);
                    const { classification, explanation: driftExplanation, details, guidance } = describeCheckDrift(committed, result.markdown, { ...generationOptions, output, mode, checkPending }, parsed, extensionRegenerationInvocation(ctx.pm_root, ctx.global.json), extensionRegenerationInvocation(ctx.pm_root, true), result.referenceDrift);
                    // Keep the host from echoing a second, unbounded copy of the input.
                    const privateReplay = guidance
                        ? guidance.omission_reason === "credentials"
                        : regenerationOptionsCarryCredentials(parsed);
                    const recovery = {
                        recovery_mode: "compact",
                        attempted_command: privateReplay ? "pm changelog generate [arguments withheld]" : "pm changelog generate [original arguments]",
                        normalized_args: ["changelog", "generate"],
                        suggested_retry: privateReplay ? "pm changelog generate --help" : undefined,
                    };
                    const facts = [`rendering_version=${details.rendering_version}`, `previous_rendering_version=${details.previous_rendering_version}`,
                        ...(details.rendering_changed_in ? [`rendering_changed_in=${details.rendering_changed_in}`, `compared_rendering_version=${details.compared_rendering_version}`] : [])];
                    const verificationErrors = guidance && classification !== "tracker_changed"
                        ? [...facts, `regeneration_argv=${guidance.argv_json}`, `regeneration_shell=${guidance.shell}`]
                        : facts;
                    const title = `Changelog is out of date: ${result.output}`;
                    const remedy = guidance?.command
                        ? " Use the supplied regeneration command."
                        : guidance ? ` ${guidance.message}` : `\n${details.remedy}`;
                    const detail = `${title}\n${driftExplanation}${remedy}`;
                    // The budget that fits the payload must be the one the host emits with:
                    // `--output-format json` is a JSON encoding even without `--json`.
                    const json = ctx.global.json || ctx.global.outputFormat === "json";
                    const structured = json || ctx.global.outputFormat;
                    const selection = result.publishedSectionOverrides;
                    if (!structured) {
                        publishedSectionReceipt(selection);
                        reportOmissions(result);
                    }
                    const warnings = result.warnings;
                    const omittedItems = result.publishedSectionOmittedItems;
                    const omissionCount = closedItemOmissionDiagnostic(warnings, omittedItems, "count");
                    const fullDetails = structured ? { ...hostedDriftReceiptDetails(details, guidance), ...omissionCount,
                        ...(selection && { published_section_overrides: [...selection] }) } : undefined;
                    const payload = { title, detail, required: guidance?.command, verification_errors: verificationErrors, details: fullDetails };
                    const fits = hostedDriftPayloadFits(payload, json) && (!structured || !selection || hostedDriftPayloadFits(payload, true));
                    const rerunOriginal = !fits && guidance !== undefined && !privateReplay;
                    const action = {
                        required: rerunOriginal ? RERUN_ORIGINAL_REGENERATION : guidance?.command,
                        verification_errors: rerunOriginal ? [...facts, "regeneration_replay=rerun_original"] : verificationErrors,
                    };
                    // A withheld replay stays atomic: the structured receipt drops every
                    // regeneration field with it instead of leaking the oversized argv.
                    const compactManual = !fits && guidance === undefined;
                    const compactRemedy = compactManual ? "\nRemedy: Manual repair required. Review a read-only check preview."
                        : rerunOriginal ? "" : remedy;
                    const compactTitle = "Changelog is out of date.";
                    const compactDetails = { ...omissionCount, drift: details.drift,
                        rendering_version: details.rendering_version, previous_rendering_version: details.previous_rendering_version,
                        ...(details.rendering_changed_in ? { rendering_changed_in: details.rendering_changed_in, compared_rendering_version: details.compared_rendering_version } : {}) };
                    const receiptDetails = fits ? fullDetails : structured && selection
                        ? compactPublishedSectionDetails({ ...action, title: compactTitle,
                            detail: `${compactTitle}\n${driftExplanation}${compactRemedy}`, details: compactDetails }, selection)
                        : compactDetails;
                    const message = fits ? detail : compactHostedDriftDetail(title, `${driftExplanation}${compactRemedy}`, { ...action, details: receiptDetails }, json);
                    // A structured failure must remain a single parseable host diagnostic.
                    // Shed the hint, then the groups, before the warning list itself becomes a count.
                    const tiers = structured && warnings ? closedItemOmissionTiers(warnings, omittedItems, selectionReport ? publishedSectionOmissionHints(omittedItems) : undefined) : [];
                    const finalDetails = tiers.map(listed => ({ ...receiptDetails, ...listed }))
                        .find(listed => hostedDriftPayloadFits({ ...action, title, detail: message, details: listed }, true)) ?? receiptDetails;
                    // The default text diagnostic stays compact; the structured details
                    // travel only with an encoding the host renders within its own budget.
                    throw new PmCliError(message, EXIT_CODE.GENERIC_FAILURE, {
                        code: classification, ...action, recovery,
                        ...(structured ? { details: finalDetails } : {}),
                    });
                }
                const pendingMessage = (result.message ?? PENDING_ONLY_MESSAGE) + "\n" + PENDING_ONLY_REMEDY;
                if (result.classification)
                    console.error(pendingMessage);
                appendPublishedSectionHints(selectionReport, result.publishedSectionOmittedItems);
                return {
                    ...publishedSectionReceipt(result.publishedSectionOverrides, result.publishedSectionOmittedItems),
                    ...(result.classification ? { classification: result.classification, message: pendingMessage, remedy: PENDING_ONLY_REMEDY } : {}),
                    ...reportOmissions(result),
                    file: result.output,
                    action: result.action,
                    changed: result.changed,
                    item_count: result.itemCount,
                    excluded_non_change_count: result.excludedNonChangeCount,
                    bytes: result.bytes,
                    check,
                    rendering_version: RENDERING_VERSION,
                    previous_rendering_version: PREVIOUS_RENDERING_VERSION,
                    ...(selectionReport ? { selection_report: selectionReport } : {}),
                };
            },
        };
        const generateCommandWithDiagnostics = {
            ...generateCommand,
            async run(ctx) {
                try {
                    return await generateCommand.run(ctx);
                }
                catch (error) {
                    // A native exit_code result keeps the full receipt in the host's selected encoding.
                    if (error instanceof ChangelogOmissionError)
                        return error.receipt;
                    throw error;
                }
            },
        };
        api.registerCommand(generateCommandWithDiagnostics);
        api.registerCommand({
            ...generateCommandWithDiagnostics,
            name: "changelog audit",
            intent: "audit generated release-note claims against recorded tracker evidence before publication",
            description: "Map every release-note line to recorded evidence and explicit gaps.",
            examples: ["pm changelog audit", "pm changelog audit --format json", "pm changelog audit --audit-receipts receipts.json --check"],
            async run(ctx) {
                return generateCommandWithDiagnostics.run({ ...ctx, options: { ...ctx.options, "audit-evidence": true } });
            },
        });
        // -----------------------------------------------------------------------
        // Exporter: `pm changelog export` — native export pipeline.
        // Reuses the same generation core as `changelog generate` (whose default
        // output is intentionally left byte-identical). Adds --format md|json and a
        // --release-notes concise mode. Does NOT write CHANGELOG.md unless --output
        // is given, so it is side-effect free by default.
        // -----------------------------------------------------------------------
        const changelogExportMetadata = {
            description: "Export changelog or release notes through the pm import/export pipeline.",
            intent: "export changelog release notes as markdown or json",
            examples: [
                "pm changelog export",
                "pm changelog export --format json",
                "pm changelog export --release-notes --since-previous-tag --until-release-tag",
                "pm changelog export --output RELEASE_NOTES.md --release-version-from-package",
            ],
            flags: [
                { long: "--format", value_name: "md|json", description: "Export format (default: md)" },
                { long: "--output", value_name: "file", description: "Write output to a file instead of stdout" },
                { long: "--release-notes", description: "Use a concise release-notes title and output shape" },
                { long: "--title", value_name: "text", description: "Output title (default: Changelog or Release Notes)" },
                ...releaseContextFlags.map((flag) => ({ ...flag })),
                { long: "--status", value_name: "list", description: "Comma-separated status IDs/aliases (default: done roles)" },
                { long: "--entry-from", value_name: "field", description: "Prefer title (default) or close_reason; blank resolution falls back to title" },
                { long: "--group-by", value_name: "mode", description: "version, release, or milestone (default: version)" },
                { long: "--include-empty", description: "Keep empty release sections; omit empty Unreleased" },
                { long: "--include-links", description: "Include item URLs in generated entries (default: false)" },
                { long: "--include-metadata", description: "Append compact item metadata (type/status/priority/release/milestone) to each entry" },
                ...itemLinkFlags.map((flag) => ({ ...flag })),
                { long: "--dependency-updates", description: "Add Dependabot notes to every git window; default non-merge Dependabot notes for itemless pending windows, retained after tagging only when the history changelog at that tag contains the version heading (not combinable with release or milestone grouping)" },
                { long: "--no-dependency-updates", description: "Disable git notes including the itemless default" },
            ],
        };
        api.registerExporter("changelog", async (ctx) => {
            const format = (stringOption(ctx.options, "format", "format") ?? "md").toLowerCase();
            if (format !== "md" && format !== "markdown" && format !== "json") {
                throw new PmCliError("--format must be 'md' or 'json'", EXIT_CODE.USAGE);
            }
            const groupByOption = stringOption(ctx.options, "group-by", "groupBy") ?? "version";
            if (groupByOption !== "version" && groupByOption !== "release" && groupByOption !== "milestone") {
                throw new PmCliError("--group-by must be 'version', 'release', or 'milestone'", EXIT_CODE.USAGE);
            }
            const receiptOutput = stringOption(ctx.options, "export-change-receipts", "exportChangeReceipts");
            const dependencyUpdates = refuseDependencyGrouping(ctx.options, groupByOption);
            assertReceiptOptions(stringOption(ctx.options, "change-receipts", "changeReceipts"), receiptOutput, { groupBy: groupByOption, dependencyUpdates });
            const releaseNotes = booleanOption(ctx.options, "release-notes", "releaseNotes");
            const releaseVersion = stringOption(ctx.options, "release-version", "releaseVersion");
            const sinceOption = stringOption(ctx.options, "since", "since");
            const untilOption = stringOption(ctx.options, "until", "until");
            const statuses = ctx.options["status"]
                ?.split(",").map((s) => s.trim()).filter(Boolean);
            const releaseContext = withReleaseContextDiagnostics(() => resolveReleaseContext({
                cwd: ctx.pm_root,
                version: releaseVersion,
                versionFromPackage: booleanOption(ctx.options, "release-version-from-package", "releaseVersionFromPackage"),
                dateFallback: stringOption(ctx.options, "date-fallback", "dateFallback"),
                dateFromVersion: booleanOption(ctx.options, "date-from-version", "dateFromVersion"),
                since: sinceOption,
                sincePreviousTag: booleanOption(ctx.options, "since-previous-tag", "sincePreviousTag"),
                until: untilOption,
                untilReleaseTag: booleanOption(ctx.options, "until-release-tag", "untilReleaseTag"),
            }));
            if (receiptOutput !== undefined)
                return exportChangeReceipts(receiptOutput, {
                    items: [], ...releaseContext, ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),
                });
            const items = await listWorkspaceItemMetadata(ctx.pm_root);
            const generationOptions = {
                items,
                statusRegistry: resolveRuntimeStatusRegistry((await readSettings(ctx.pm_root)).schema),
                title: stringOption(ctx.options, "title", "title") ?? (releaseNotes ? "Release Notes" : undefined),
                version: releaseContext.version,
                date: stringOption(ctx.options, "date", "date") ?? releaseContext.date,
                since: releaseContext.since,
                until: releaseContext.until,
                admitLateBacklog: sinceOption === undefined && Boolean(releaseContext.previousTag),
                includeStatuses: statuses,
                groupBy: groupByOption,
                entryFrom: entryFromOption(ctx.options),
                includeEmpty: booleanOption(ctx.options, "include-empty", "includeEmpty"),
                includeLinks: booleanOption(ctx.options, "include-links", "includeLinks"),
                includeMetadata: booleanOption(ctx.options, "include-metadata", "includeMetadata"),
                ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),
            };
            const outputPath = stringOption(ctx.options, "output", "output");
            withChangelogHistory(generationOptions, ctx.options, outputPath);
            const lateRecordedClosures = await resolveLateRecordedClosures(generationOptions, ctx.pm_root);
            Object.assign(generationOptions, { lateRecordedClosures });
            withRequestedReleaseDiagnostics(() => assertRequestedRelease(generationOptions, true), "export");
            const generated = withTagHistoryDiagnostics(() => createChangelogExport(generationOptions));
            const receipt = { ...reportOmissions(generated), ...publishedSectionReceipt(generated.publishedSectionOverrides, generated.publishedSectionOmittedItems) };
            if (format === "json") {
                const payload = {
                    ...receipt,
                    version: releaseContext.version ?? "Unreleased",
                    item_count: generated.itemCount,
                    excluded_non_change_count: generated.excludedNonChangeCount,
                    group_by: groupByOption,
                    markdown: generated.markdown,
                };
                if (outputPath) {
                    writeFileSync(resolve(outputPath), stringifyUnicodeOutput(payload, 2) + "\n", "utf-8");
                    return { ...receipt, file: outputPath, format: "json", item_count: generated.itemCount, excluded_non_change_count: generated.excludedNonChangeCount };
                }
                return renderedCommandResult(payload);
            }
            if (outputPath) {
                writeFileSync(resolve(outputPath), generated.markdown, "utf-8");
                return { ...receipt, file: outputPath, format: "markdown", item_count: generated.itemCount, excluded_non_change_count: generated.excludedNonChangeCount };
            }
            return { ...receipt, changelog: generated.markdown, format: "markdown", item_count: generated.itemCount, excluded_non_change_count: generated.excludedNonChangeCount };
        }, changelogExportMetadata);
        // Register renderer overrides so json-mode results print verbatim JSON to
        // stdout under both the default (toon) and global --json renderers. The host
        // enforces command and result ownership before invoking either callback.
        if (typeof api.registerRenderer === "function") {
            // Pass the ownership object straight to registerRenderer — no cast — so
            // TypeScript validates it against pm-cli 2026.7.24's registerRenderer
            // signature (the ownership param type is not re-exported from /sdk, but the
            // call site is still fully checked). The host enforces `commands` +
            // `resultDiscriminator` before invoking either callback.
            const rendererOwnership = {
                commands: ["changelog generate", "changelog export", "changelog audit", "changelog contracts", "changelog upgrades", "changelog corrections", "changelog drift"],
                resultDiscriminator: isRenderedCommandResult,
            };
            api.registerRenderer("toon", renderCommandResult, rendererOwnership);
            api.registerRenderer("json", renderCommandResult, rendererOwnership);
        }
    },
});
/** Read every configured item folder using the workspace's format and schema.
 * The low-level SDK store defaults to built-in folders; release generation must
 * also include configured and active extension-defined types without a package update. */
async function listWorkspaceItemMetadata(pmRoot) {
    const settings = await readSettings(pmRoot);
    const registry = resolveItemTypeRegistry(settings, getActiveExtensionRegistrations());
    const items = await listAllItemMetadata(pmRoot, settings.item_format, registry.type_to_folder, undefined, settings.schema);
    return items.map((item) => ({ ...item, itemFolder: registry.type_to_folder[item.type] }));
}
/**
 * Best-effort enrichment of item metadata with the on-disk body, used so
 * `--body-preview` renders real body content in the extension path (GH #27).
 * `listAllItemMetadata` omits bodies, so each item is re-read via the public SDK
 * locate/read helpers. Items already carrying a body are skipped, and any
 * per-item read failure is swallowed so changelog generation never breaks.
 */
async function enrichItemBodies(pmRoot, items, dependencies = BODY_ENRICHMENT_DEPENDENCIES) {
    let typeToFolder;
    let idPrefix;
    let format;
    try {
        const settings = await dependencies.readSettings(pmRoot);
        typeToFolder = dependencies.resolveItemTypeRegistry(settings, getActiveExtensionRegistrations()).type_to_folder;
        idPrefix = settings.id_prefix;
        format = settings.item_format;
    }
    catch {
        return; // cannot resolve settings/registry → leave item metadata as-is
    }
    /** Fill one item's body from its stored document, leaving an already-populated
     * or unreadable item untouched. Best-effort by design: a single unreadable
     * item must not fail an entire generation. */
    const loadBody = async (item) => {
        if (!item.id)
            return;
        if (typeof item.body === "string" && item.body.trim() !== "")
            return;
        try {
            const located = await dependencies.locateItem(pmRoot, item.id, idPrefix, format, typeToFolder);
            if (!located)
                return;
            const { document } = await dependencies.readLocatedItem(located);
            if (typeof document.body === "string" && document.body.trim() !== "") {
                // eslint-disable-next-line require-atomic-updates -- The field is assigned the loaded body, never a value derived from its earlier contents.
                item.body = document.body;
            }
        }
        catch {
            // best-effort: a single unreadable item must not fail generation
        }
    };
    // Bound concurrency so a large workspace can't exhaust file descriptors
    // (EMFILE) by issuing one locate+read per item all at once.
    const CONCURRENCY_LIMIT = 16;
    for (let i = 0; i < items.length; i += CONCURRENCY_LIMIT) {
        await Promise.all(items.slice(i, i + CONCURRENCY_LIMIT).map(loadBody));
    }
}
/** Preserve Git preflight failures as nonzero host errors before checking any
 * changelog bytes. A verified tag mismatch also carries the standalone code
 * and recovery command through the host's structured diagnostic. */
function withTagHistoryDiagnostics(resolve) {
    try {
        return resolve();
    }
    catch (error) {
        if (error instanceof StaleReleaseTagsError) {
            throw new PmCliError(`${error.message} Run ${error.remedy} and retry.`, EXIT_CODE.GENERIC_FAILURE, { code: error.code, required: error.remedy });
        }
        if (error instanceof InvalidSectionOverrideError || error instanceof PublishedSectionRelocationError || error instanceof MissingChangelogHistoryError) {
            throw new PmCliError(error.message, EXIT_CODE.GENERIC_FAILURE, { code: error.code, required: error.remedy });
        }
        if (error instanceof MissingTagHistoryError) {
            throw new PmCliError(error.message, EXIT_CODE.GENERIC_FAILURE);
        }
        throw error;
    }
}
/** Resolve the shared publication source and preserve its refusal through the host boundary. */
function withChangelogHistory(options, flags, output) {
    options.changelogPath = withTagHistoryDiagnostics(() => resolveChangelogHistory(options, stringOption(flags, "history-path", "historyPath"), output && resolve(output)));
}
/** Preserve the typed release refusal and remedy across the host CLI boundary. */
function withRequestedReleaseDiagnostics(generate, command = "generate") {
    try {
        return withTagHistoryDiagnostics(generate);
    }
    catch (error) {
        if (!(error instanceof MissingRequestedReleaseError))
            throw error;
        // The refusal is its own diagnostics path: --explain-selection is never reached once generation refuses, so the
        // error carries the selection report the standalone CLI prints (filters, stage and exclusion counts). `export`
        // declares no --no-pending-release, so its remedy drops that opt-out.
        const located = error.remedy.replace("inspect --explain filters", "inspect the filter_, stage_ and excluded_ facts in this refusal");
        const remedy = command === "generate" ? located : located.replace(", or --no-pending-release for historical-only generation", "");
        // PmCliErrorContext is a closed type (pm-cli#1631): the facts travel as key=value entries in its typed fields.
        const { filters, stage_counts: stages, excluded_counts: exclusions } = error.report;
        const facts = [
            ...Object.entries(filters).filter(([, value]) => value !== undefined).map(([name, value]) => `filter_${name}=${Array.isArray(value) ? value.join(",") : String(value)}`),
            ...Object.entries(stages).map(([stage, count]) => `stage_${stage}=${count}`),
            ...Object.entries(exclusions).map(([reason, count]) => `excluded_${reason}=${count}`),
        ];
        throw new PmCliError(`${error.message} ${remedy}`, EXIT_CODE.GENERIC_FAILURE, { code: error.code, value: error.version, required: remedy, verification_errors: facts });
    }
}
/** Refuse `--dependency-updates` with release or milestone grouping: those
 * sections come from item metadata, not git release windows, so no commit
 * range belongs to any of them. Shared by `changelog generate` and `export`. */
function refuseDependencyGrouping(options, groupBy) {
    if (booleanOption(options, "no-dependency-updates", "noDependencyUpdates"))
        return false;
    const dependencyUpdates = booleanOption(options, "dependency-updates", "dependencyUpdates");
    if (dependencyUpdates && groupBy !== "version" && stringOption(options, "change-receipts", "changeReceipts") === undefined
        && stringOption(options, "export-change-receipts", "exportChangeReceipts") === undefined) {
        throw new PmCliError("--dependency-updates reads git release windows and cannot be combined with --group-by release or milestone", EXIT_CODE.USAGE);
    }
    return dependencyUpdates || undefined;
}
/** Render release-context option failures as real CLI usage errors.
 * The SDK host converts ordinary thrown errors into warnings, which would let
 * an invalid fallback invocation appear successful to automation. */
function withReleaseContextDiagnostics(resolve) {
    try {
        return withTagHistoryDiagnostics(resolve);
    }
    catch (error) {
        if (error instanceof PmCliError)
            throw error;
        if (error instanceof Error)
            throw new PmCliError(error.message, EXIT_CODE.USAGE);
        throw error;
    }
}
function stringOption(options, kebabKey, camelKey) {
    const value = options[kebabKey] ?? options[camelKey];
    return typeof value === "string" ? value : undefined;
}
function booleanOption(options, kebabKey, camelKey) {
    return Boolean(options[kebabKey] ?? options[camelKey]);
}
/** Read and validate the optional entry source on generate and export, preserving
 * the absent option and reporting invalid values as host usage failures. */
function entryFromOption(options) {
    const value = stringOption(options, "entry-from", "entryFrom");
    if (value === undefined)
        return undefined;
    try {
        return parseChangelogEntryFrom(value);
    }
    catch (error) {
        throw new PmCliError(String(error), EXIT_CODE.USAGE);
    }
}
/** OPT-IN (`--item-ref-style`): how each entry cites its pm item. Rejects any
 * spelling outside the four supported styles rather than silently falling back,
 * so a typo surfaces as a usage error instead of a differently-rendered
 * changelog. Absent → `undefined`, leaving the generator's own default. */
function itemRefStyleOption(options) {
    const value = stringOption(options, "item-ref-style", "itemRefStyle");
    if (value === undefined)
        return undefined;
    const normalized = value.trim().toLowerCase();
    if (normalized === "auto" || normalized === "label" || normalized === "toon" || normalized === "github") {
        return normalized;
    }
    throw new PmCliError("--item-ref-style must be 'auto', 'label', 'toon', or 'github'", EXIT_CODE.USAGE);
}
/** OPT-IN (`--exclude-tag`): comma-separated tag list, or an array when the host
 * passes a repeated flag. Absent/blank → `undefined`, which leaves generation
 * unfiltered. */
function excludeTagsOption(options) {
    const raw = options["exclude-tag"] ?? options["excludeTag"] ?? options["exclude-tags"] ?? options["excludeTags"];
    if (raw === undefined || raw === null)
        return undefined;
    const values = (Array.isArray(raw) ? raw : [raw])
        .flatMap((entry) => String(entry).split(","))
        .map((tag) => tag.trim())
        .filter(Boolean);
    return values.length > 0 ? values : undefined;
}
/** OPT-IN (`--limit`): how many of the most recent release sections to keep,
 * applying only where release windows produced the sections - it is not a cap
 * on items. Accepts the host's number or its string spelling, and rejects zero,
 * negatives, and fractions as usage errors so an unusable value never silently
 * truncates a changelog. Absent/blank → `undefined`, meaning every release. */
function parseLimitOption(options) {
    return parsePositiveIntegerOption(options["limit"], "--limit");
}
/** Accept the existing integer coercion and preserve the flag-specific usage error. */
function parsePositiveIntegerOption(raw, flag) {
    if (raw === undefined || raw === null || raw === "")
        return undefined;
    const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new PmCliError(`${flag} must be a positive integer`, EXIT_CODE.USAGE);
    }
    return parsed;
}
/** OPT-IN (`--body-preview`): how many characters of an item's body to inline
 * beneath its entry. Validated exactly like `--limit`, so a malformed width is
 * a usage error rather than a truncated-to-nothing preview. Absent/blank →
 * `undefined`, which omits body previews entirely. */
function parseBodyPreviewOption(options) {
    return parsePositiveIntegerOption(options["body-preview"] ?? options["bodyPreview"], "--body-preview");
}
/** Internal behavior surface used by package-local extension coverage tests. */
export const extensionTestSurface = {
    extensionRegenerationCommand,
    hostedDriftPayloadFits,
    hostedDriftReceiptDetails,
    compactHostedDriftDetail,
    bodyEnrichmentDependencies: BODY_ENRICHMENT_DEPENDENCIES,
    booleanOption,
    enrichItemBodies,
    excludeTagsOption,
    isRenderedCommandResult,
    itemRefStyleOption,
    parseBodyPreviewOption,
    parseLimitOption,
    renderCommandResult,
    renderedCommandResult,
    stringOption,
    withReleaseContextDiagnostics,
    withTagHistoryDiagnostics,
    withRequestedReleaseDiagnostics,
};
//# sourceMappingURL=extension.js.map