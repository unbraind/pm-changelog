#!/usr/bin/env node
import { PublishedSectionRelocationError } from "./published-relocations.js";
import { assertOmissionCheckApplicable, ChangelogOmissionError } from "./omission-check.js";
import { stringifyUnicodeOutput, UnicodeOutputError } from "./output-unicode.js";
import { assertReceiptOptions, ChangeReceiptError, readChangeReceipts } from "./change-receipts.js";
import { existsSync, realpathSync } from "node:fs";
import { readChangelogFile, readCommandFile, writeCommandFile } from "./command-files.js";
import { basename, join, resolve } from "node:path";
import { stdin } from "node:process";
import { fileURLToPath } from "node:url";
import { PmCliError, resolvePmRoot, readSettings, resolveRuntimeStatusRegistry, parseBootstrapGlobalOptions } from "@unbrained/pm-cli/sdk";
import { AgentContractDriftError } from "./agent-contract-drift.js";
import { runAgentContractDriftCli } from "./agent-contract-command.js";
import { AudienceContractError } from "./audience-contracts.js";
import { runAudienceContractsCli } from "./audience-command.js";
import { ReleaseCorrectionError } from "./release-corrections.js";
import { runReleaseCorrectionsCli } from "./release-correction-command.js";
import { ConsumerUpgradeError } from "./consumer-upgrades.js";
import { runConsumerUpgradesCli } from "./consumer-upgrade-command.js";
import { ReleaseMilestoneError, DirectoryReleaseMilestoneStore, assertTrackerMilestoneOptions, readReleaseMilestones, readTrackerReleaseSnapshot, resolveTrackerReleaseHistory } from "./milestones.js";
import { auditChangelogClaims, assertChangelogClaims, formatClaimAudit, readAuditReceipts } from "./claim-audit.js";
import { countNonChangeClosures } from "./closure-policy.js";
import { checkItemLinks } from "./item-links.js";
import { createUnifiedDiff, DEFAULT_MAX_DIFF_LINES } from "./diff.js";
import { PENDING_ONLY_MESSAGE, PENDING_ONLY_REMEDY } from "./check-drift.js";
import { describeCheckDrift } from "./check-diagnostics.js";
import { RENDERING_VERSION, PREVIOUS_RENDERING_VERSION, assertRequestedRelease, requestedReleaseSuppressed, MissingRequestedReleaseError, MissingChangelogHistoryError, InvalidSectionOverrideError, publishedSectionReceipt, publishedSectionOmissionHints, resolveChangelogHistory, buildChangelogDocument, buildPmListArgs, createChangelog, createChangelogSummary, exportChangeReceipts, explainChangelogSelection, formatInferredSources, formatSummaryLine, gitLines, lintChangelogEntries, parseChangelogEntryFrom, mergeChangelog, parsePmItemsJson, readPmItems, suggestSemver, writeChangelog, } from "./generator.js";
import { resolveGenerationReleaseWindows, resolveReleaseContext, resolveReleaseTagWindowResolution, StaleReleaseTagsError, } from "./release-context.js";
import { resolveGitReleaseHistory, resolveGitReleaseMembership, resolveLateRecordedClosures, readTrackerDocumentIds } from "./release-membership.js";
// Compatibility aliases for value-taking options. Kept intentionally small and
// explicit so default behavior remains stable.
const OPTION_ALIASES = {
    "--release-version": "--version",
};
const VALUE_OPTIONS = new Set([
    "--audit-receipts",
    "-i",
    "-o",
    "--body-preview",
    "--change-receipts",
    "--date",
    "--date-fallback",
    "--exclude-tag",
    "--exclude-tags",
    "--export-change-receipts",
    "--format",
    "--group-by",
    "--history-path",
    "--input",
    "--item-ref-style",
    "--item-url-base",
    "--limit",
    "--mode",
    "--output",
    "--pm-arg",
    "--pm-bin",
    "--pm-cwd",
    "--pm-root",
    "--release-tag-pattern",
    "--release-version",
    "--remote",
    "--entry-from",
    "--section-by",
    "--since",
    "--since-version",
    "--status",
    "--statuses",
    "--title",
    "--until",
    "--version",
]);
const KNOWN_OPTIONS = [
    "--audit-evidence",
    "--audit-receipts",
    "-h",
    "-i",
    "-o",
    "--all-release-tags",
    "--body-preview",
    "--breaking-changes",
    "--changelog-json",
    "--check",
    "--check-links",
    "--check-pending",
    "--check-preview",
    "--fail-on-omitted",
    "--conventional",
    "--contributors",
    "--dependency-updates",
    "--change-receipts",
    "--export-change-receipts",
    "--no-dependency-updates",
    "--date",
    "--date-fallback",
    "--date-from-version",
    "--emoji-prefix",
    "--exclude-tag",
    "--exclude-tags",
    "--explain",
    "--format",
    "--github-output",
    "--github-step-summary",
    "--group-by",
    "--help",
    "--include-empty",
    "--include-links",
    "--include-metadata",
    "--history-path",
    "--input",
    "--item-ref-style",
    "--item-url-base",
    "--json",
    "--limit",
    "--mode",
    "--milestones",
    "--no-check-diff",
    "--no-links",
    "--no-pending-release",
    "--no-verify-remote-release-tags",
    "--output",
    "--pm-arg",
    "--pm-bin",
    "--pm-cwd",
    "--pm-root",
    "--release-tag-pattern",
    "--release-version",
    "--release-version-from-package",
    "--remote",
    "--respect-item-release",
    "--entry-from",
    "--section-by",
    "--set-output",
    "--since",
    "--since-previous-tag",
    "--since-version",
    "--status",
    "--statuses",
    "--stdin",
    "--stdout",
    "--summary",
    "--suggest-semver",
    "--title",
    "--until",
    "--until-release-tag",
    "--version",
];
/** Serialize the parsed CLI model before git/date enrichment changes derived fields. */
function cliRegenerationOptions(options) {
    const result = {};
    const fields = [
        ["milestones", "milestones"],
        ["auditEvidence", "audit-evidence"],
        ["auditReceipts", "audit-receipts"],
        ["output", "output"],
        ["historyPath", "history-path"],
        ["stdout", "stdout"],
        ["json", "json"],
        ["input", "input"],
        ["stdin", "stdin"],
        ["pmRoot", "pm-root"],
        ["pmBin", "pm-bin"],
        ["pmArgs", "pm-arg"],
        ["pmCwd", "pm-cwd"],
        ["title", "title"],
        ["version", "version"],
        ["versionFromPackage", "release-version-from-package"],
        ["date", "date"],
        ["dateFallback", "date-fallback"],
        ["dateFromVersion", "date-from-version"],
        ["since", "since"],
        ["sincePreviousTag", "since-previous-tag"],
        ["until", "until"],
        ["untilReleaseTag", "until-release-tag"],
        ["allReleaseTags", "all-release-tags"],
        ["remote", "remote"],
        ["noVerifyRemoteReleaseTags", "no-verify-remote-release-tags"],
        ["releaseTagPattern", "release-tag-pattern"],
        ["statuses", "statuses"],
        ["groupBy", "group-by"],
        ["sectionBy", "section-by"],
        ["entryFrom", "entry-from"],
        ["summary", "summary"],
        ["format", "format"],
        ["conventional", "conventional"],
        ["contributors", "contributors"],
        ["limit", "limit"],
        ["sinceVersion", "since-version"],
        ["breakingChanges", "breaking-changes"],
        ["suggestSemver", "suggest-semver"],
        ["bodyPreview", "body-preview"],
        ["emojiPrefix", "emoji-prefix"],
        ["includeMetadata", "include-metadata"],
        ["changelogJson", "changelog-json"],
        ["includeEmpty", "include-empty"],
        ["itemUrlBase", "item-url-base"],
        ["itemRefStyle", "item-ref-style"],
        ["respectItemRelease", "respect-item-release"],
        ["changeReceipts", "change-receipts"],
        ["excludeTags", "exclude-tag"],
        ["mode", "mode"],
        ["checkLinks", "check-links"],
        ["explain", "explain"],
    ];
    for (const [key, flag] of fields) {
        const value = options[key];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
            result[flag] = value;
        else if (Array.isArray(value))
            result[flag] = value.map(String);
    }
    if (options.statuses)
        result.statuses = options.statuses.length ? options.statuses.join(",") : ",";
    result[options.includeLinks ? "include-links" : "no-links"] = true;
    result["no-check-diff"] = !options.checkDiff;
    result["no-pending-release"] = !options.pendingRelease;
    if (options.dependencyUpdates !== undefined)
        result[options.dependencyUpdates ? "dependency-updates" : "no-dependency-updates"] = true;
    return result;
}
/** Whether a directory sits inside a Git work tree, without throwing: absent
 * repositories and bare checkouts report `false` instead of failing the run. */
function isGitWorkTree(directory) {
    return gitLines(directory, ["rev-parse", "--is-inside-work-tree"])[0] === "true";
}
/** Whether caller-supplied items may borrow a tracker's tag-tree release
 * membership: the caller named an explicit tracker root with `--pm-root`
 * that holds a settings document inside a Git work tree. Forwarded producer
 * arguments do not trigger this gate, so every gated run also loads the
 * named tracker's status registry, exactly as before. Absent, uninitialised
 * and non-Git roots keep pure timestamp placement, so piping items never
 * grows a Git dependency. */
function callerItemMembershipRoot(trackerRoot, explicitPmRoot) {
    return explicitPmRoot !== undefined && existsSync(join(trackerRoot, "settings.json")) && isGitWorkTree(trackerRoot);
}
/** Run one CLI invocation end to end: parse flags, resolve the release context
 * from git, load items, generate, then write or compare. */
async function main(args = process.argv.slice(2)) {
    if (args[0] === "corrections")
        return runReleaseCorrectionsCli(args.slice(1));
    if (args[0] === "drift")
        return runAgentContractDriftCli(args.slice(1));
    if (args[0] === "contracts")
        return runAudienceContractsCli(args.slice(1));
    if (args[0] === "upgrades")
        return runConsumerUpgradesCli(args.slice(1));
    const options = parseArgs(args[0] === "audit" ? ["--audit-evidence", ...args.slice(1)] : args);
    assertReceiptOptions(options.changeReceipts, options.exportChangeReceipts, options);
    const regenerationOptions = cliRegenerationOptions(options);
    const projectedOutput = options.auditEvidence || options.summary || options.changelogJson
        || options.suggestSemver || options.format === "json";
    const checkOptions = { check: options.check, checkPending: options.checkPending, failOnOmitted: options.failOnOmitted };
    assertOmissionCheckApplicable(checkOptions, !projectedOutput && (!options.stdout || options.checkPreview));
    const unboundedHistory = options.allReleaseTags && !projectedOutput
        && options.limit === undefined && options.sinceVersion === undefined;
    const filePreview = options.checkPreview
        || (unboundedHistory && options.stdout && options.explicitOutput && options.mode === "replace");
    const usesDestination = !projectedOutput && (!options.stdout || filePreview || options.mode === "prepend");
    const dateFromVersion = options.dateFromVersion && options.date === undefined;
    const receiptSince = options.since;
    const receiptVersionExplicit = options.version !== undefined;
    if (options.milestones)
        assertTrackerMilestoneOptions([
            options.allReleaseTags, options.sincePreviousTag, options.untilReleaseTag, options.versionFromPackage,
            options.version, options.date, options.dateFallback, options.dateFromVersion, options.since, options.until,
            options.dependencyUpdates, options.changeReceipts, options.exportChangeReceipts, options.respectItemRelease, options.groupBy !== "version", options.input, options.stdin, options.pmBin, options.pmArgs.length, options.bodyPreview,
        ]);
    else
        applyReleaseContext(options);
    if (options.exportChangeReceipts !== undefined) {
        const result = exportChangeReceipts(options.exportChangeReceipts, {
            ...buildGenerationOptions(options, []), receiptSince,
        });
        process.stdout.write(stringifyUnicodeOutput(result) + "\n");
        return;
    }
    // Resolve the exact argv used by the item producer through the SDK's global parser.
    // All dependent reads must follow that target, including forwarded path aliases.
    const explicitTrackerPath = parseBootstrapGlobalOptions(buildPmListArgs(options)).path;
    const trackerRoot = resolvePmRoot(options.pmCwd ? resolve(options.pmCwd) : process.cwd(), explicitTrackerPath);
    const milestoneRoot = options.milestones ? trackerRoot : undefined;
    const items = milestoneRoot ? [...(await readTrackerReleaseSnapshot(milestoneRoot)).items] : await loadItems(options);
    const outputPath = resolve(options.output);
    const generationOptions = {
        ...buildGenerationOptions(options, items),
        ...(options.changeReceipts === undefined ? {} : {
            changeReceipts: readChangeReceipts(options.changeReceipts),
            receiptVersionExplicit: receiptVersionExplicit ? undefined : false,
            receiptSince,
        }),
        dateFromVersion,
        admitLateBacklog: receiptSince === undefined && Boolean(options.dependencySinceRef),
        versionDateHeadingTimestamp: options.allReleaseTags ? options.until : undefined,
    };
    const historyDestination = options.explicitOutput && (usesDestination || projectedOutput) ? outputPath : undefined;
    generationOptions.changelogPath = resolveChangelogHistory(generationOptions, options.historyPath, historyDestination);
    generationOptions.historyPath = options.historyPath;
    if ((!options.input && !options.stdin) || options.pmRoot) {
        generationOptions.statusRegistry = resolveRuntimeStatusRegistry((await readSettings(trackerRoot)).schema);
    }
    if (milestoneRoot) {
        const history = resolveTrackerReleaseHistory(await readReleaseMilestones(new DirectoryReleaseMilestoneStore(milestoneRoot)), items, generationOptions.statusRegistry);
        Object.assign(generationOptions, history);
    }
    const destinationClosures = new Map();
    if (!options.input && !options.stdin) {
        generationOptions.lateRecordedClosures = await resolveLateRecordedClosures({ ...generationOptions, output: options.output, mode: usesDestination ? options.mode : undefined }, trackerRoot, usesDestination ? outputPath : undefined, destinationClosures);
    }
    if (options.allReleaseTags && !options.input && !options.stdin) {
        Object.assign(generationOptions, await resolveGitReleaseHistory(generationOptions, trackerRoot, destinationClosures));
    }
    else if (options.allReleaseTags && callerItemMembershipRoot(trackerRoot, options.pmRoot)) {
        // Caller-supplied items borrow the named tracker's tag-tree placement only.
        // Records the caller invented stay on their timestamps, and the resolver
        // never appends the historical reopened-item copies the tracker path keeps.
        generationOptions.releaseMembership = await resolveGitReleaseMembership(generationOptions, trackerRoot, readTrackerDocumentIds(trackerRoot));
    }
    // A full-file preview uses the same visibility contract as writing that file.
    const fullFileHistory = unboundedHistory && (!options.stdout || filePreview);
    if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions))
        assertRequestedRelease(generationOptions, !projectedOutput && (!options.stdout || filePreview));
    if (options.auditEvidence) {
        const receipts = readAuditReceipts(options.auditReceipts);
        const report = auditChangelogClaims(generationOptions, receipts);
        process.stdout.write(formatClaimAudit(report, options.json || options.format === "json" ? "json" : "toon"));
        if (options.check)
            assertChangelogClaims(report);
        return;
    }
    if (options.check) {
        for (const warning of lintChangelogEntries(generationOptions))
            console.error(`Warning: ${warning}`);
    }
    const linkBase = options.itemUrlBase;
    if (options.checkLinks && !linkBase)
        throw new Error("--check-links requires --item-url-base");
    const validateMarkdown = options.checkLinks ? (markdown) => checkItemLinks(markdown, trackerRoot, linkBase) : undefined;
    if (validateMarkdown && projectedOutput) {
        const generated = createChangelog(generationOptions);
        const existing = options.mode === "prepend" ? readChangelogFile(outputPath, options.output) : undefined;
        const markdown = existing !== undefined
            ? mergeChangelog(existing, generated.markdown, { title: options.title }).markdown
            : generated.markdown;
        validateMarkdown(markdown);
    }
    const selectionReport = options.explain ? explainChangelogSelection(generationOptions) : undefined;
    // OPT-IN (`--format json` without `--summary`): alias for the structured
    // `--changelog-json` document, giving agents a single standard `--format`
    // flag for machine-readable output. `--summary --format json` is handled
    // separately below, and `--suggest-semver` keeps its dedicated JSON shape
    // (the semver analysis) instead of being aliased to the full document.
    if (options.format === "json" && !options.summary && !options.changelogJson && !options.suggestSemver) {
        options.changelogJson = true;
    }
    // OPT-IN (`--summary`): compact one-line-per-change output for quick agent
    // scanning. Emits flat entries (release heading + category + item) instead
    // of full markdown. `--format json` switches to a JSON array; the default
    // `--format md` renders bracketed text lines (`[version] category: title (id)`).
    // Never writes a file.
    if (options.summary) {
        const entries = createChangelogSummary(generationOptions, options.format === "json");
        if (options.format === "json") {
            const payload = {
                entries,
                excluded_non_change_count: countNonChangeClosures(generationOptions.items, generationOptions),
                format: "json",
                item_count: entries.length,
                ...(selectionReport ? { selection_report: selectionReport } : {}),
            };
            process.stdout.write(stringifyUnicodeOutput(payload, 2) + "\n");
        }
        else {
            for (const entry of entries) {
                process.stdout.write(formatSummaryLine(entry) + "\n");
            }
            if (selectionReport)
                writeSelectionReport(selectionReport);
        }
        return;
    }
    // OPT-IN (`--changelog-json`): emit the full structured changelog document to
    // stdout and exit, leaving every other mode and CHANGELOG.md untouched.
    if (options.changelogJson) {
        const document = buildChangelogDocument(generationOptions);
        publishedSectionReceipt(document.published_section_overrides);
        appendPublishedSectionHints(selectionReport, document.published_section_omitted_items);
        const payload = selectionReport
            ? { ...document, selection_report: selectionReport }
            : document;
        process.stdout.write(stringifyUnicodeOutput(payload, 2) + "\n");
        return;
    }
    // OPT-IN (`--suggest-semver`) without `--changelog-json`: emit only the
    // semver analysis as JSON to stdout and exit. Never writes CHANGELOG.md and
    // never touches default markdown.
    if (options.suggestSemver) {
        const suggestion = suggestSemver(generationOptions);
        const payload = selectionReport
            ? { ...suggestion, excluded_non_change_count: countNonChangeClosures(generationOptions.items, generationOptions), selection_report: selectionReport }
            : { ...suggestion, excluded_non_change_count: countNonChangeClosures(generationOptions.items, generationOptions) };
        process.stdout.write(stringifyUnicodeOutput(payload, 2) + "\n");
        return;
    }
    if (!options.stdout) {
        const result = writeChangelog({
            ...generationOptions,
            output: options.output,
            mode: options.mode,
            ...checkOptions,
            validateMarkdown,
        });
        for (const warning of result.warnings ?? [])
            console.error(`Warning: ${warning}`);
        appendPublishedSectionHints(selectionReport, result.publishedSectionOmittedItems);
        const summary = buildSummary(options, result, outputPath, selectionReport);
        Object.assign(summary, publishedSectionReceipt(result.publishedSectionOverrides, result.publishedSectionOmittedItems));
        let driftMessage;
        if (options.check && result.changed) {
            const committed = readChangelogFile(outputPath, options.output) ?? "";
            const diagnosis = describeCheckDrift(committed, result.markdown, { ...generationOptions, output: outputPath, mode: options.mode,
                checkPending: options.checkPending }, regenerationOptions, [process.execPath, fileURLToPath(import.meta.url)], undefined, result.referenceDrift);
            Object.assign(summary, { classification: diagnosis.classification, ...diagnosis.details });
            driftMessage = diagnosis.message;
            summary.message = driftMessage;
        }
        if (result.classification) {
            summary.classification = result.classification;
            summary.remedy = PENDING_ONLY_REMEDY;
            summary.message = (result.message ?? PENDING_ONLY_MESSAGE) + "\n" + PENDING_ONLY_REMEDY;
            console.error(summary.message);
        }
        if (options.githubOutput)
            writeGitHubOutput(summary);
        if (options.githubStepSummary)
            writeGitHubStepSummary(result.markdown);
        if (options.json) {
            process.stdout.write(stringifyUnicodeOutput(summary) + "\n");
        }
        else if (options.check) {
            if (!result.classification)
                console.error(result.changed ? `Changelog is out of date: ${outputPath}` : `Changelog is up to date: ${outputPath}`);
            if (driftMessage)
                console.error(driftMessage);
        }
        else {
            console.error(`Wrote ${outputPath}`);
        }
        if (!options.json && selectionReport) {
            writeSelectionReport(selectionReport);
        }
        if (options.check && result.changed) {
            if (options.checkDiff)
                writeCheckDiff(options, outputPath, result.markdown);
            // Set the status and return rather than `process.exit(1)`: Node may still
            // have the diff queued when stderr is a pipe (exactly the CI case this
            // diff exists for), and `process.exit` abandons pending stdio writes. The
            // failure message would then be truncated precisely where it is needed.
            process.exitCode = 1;
            return;
        }
        return;
    }
    const preview = usesDestination
        ? writeChangelog({ ...generationOptions, output: options.output, mode: options.mode, ...checkOptions, check: filePreview, checkPending: filePreview && checkOptions.checkPending, checkPreview: true })
        : undefined;
    const final = preview ?? createChangelog(generationOptions);
    appendPublishedSectionHints(selectionReport, final.publishedSectionOmittedItems);
    const receipt = publishedSectionReceipt(final.publishedSectionOverrides, final.publishedSectionOmittedItems);
    const merged = preview ?? { markdown: final.markdown, action: "replaced", changed: true };
    validateMarkdown?.(merged.markdown);
    for (const warning of final.warnings ?? [])
        console.error(`Warning: ${warning}`);
    if (options.json) {
        const summary = buildSummary(options, {
            output: outputPath,
            markdown: merged.markdown,
            action: merged.action,
            changed: merged.changed,
            warnings: final.warnings,
            itemCount: final.itemCount,
            excludedNonChangeCount: final.excludedNonChangeCount,
            bytes: Buffer.byteLength(merged.markdown, "utf-8"),
        }, outputPath, selectionReport);
        Object.assign(summary, receipt);
        if (options.githubOutput)
            writeGitHubOutput(summary);
        if (options.githubStepSummary)
            writeGitHubStepSummary(merged.markdown);
        process.stdout.write(stringifyUnicodeOutput(summary) + "\n");
        return;
    }
    if (selectionReport) {
        writeSelectionReport(selectionReport);
    }
    if (options.githubStepSummary)
        writeGitHubStepSummary(merged.markdown);
    process.stdout.write(merged.markdown);
}
/** Turn argv into validated options, rejecting an unknown flag with a
 * near-miss suggestion rather than ignoring it - a silently dropped flag would
 * generate a subtly different changelog and still exit zero. */
function parseArgs(args) {
    const normalizedArgs = normalizeArgs(args);
    const options = {
        auditEvidence: false,
        output: "CHANGELOG.md",
        explicitOutput: false,
        stdout: false,
        json: false,
        stdin: false,
        pmArgs: [],
        groupBy: "version",
        sectionBy: "category",
        summary: false,
        format: "md",
        conventional: false,
        contributors: false,
        breakingChanges: false,
        suggestSemver: false,
        emojiPrefix: false,
        includeMetadata: false,
        changelogJson: false,
        includeEmpty: false,
        includeLinks: false,
        mode: "replace",
        checkLinks: false,
        check: false,
        checkPending: false,
        checkPreview: false,
        failOnOmitted: false,
        checkDiff: true,
        explain: false,
        githubOutput: false,
        githubStepSummary: false,
        versionFromPackage: false,
        dateFromVersion: false,
        sincePreviousTag: false,
        untilReleaseTag: false,
        allReleaseTags: false,
        noVerifyRemoteReleaseTags: false,
        pendingRelease: true,
        respectItemRelease: false,
        excludeTags: [],
    };
    for (let i = 0; i < normalizedArgs.length; i++) {
        const rawArg = normalizedArgs[i];
        const arg = resolveOptionAlias(rawArg);
        switch (arg) {
            case "--help":
            case "-h":
                printHelp();
                return process.exit(0);
            case "--output":
            case "-o":
                options.output = requireValue(normalizedArgs, ++i, rawArg);
                options.explicitOutput = true;
                break;
            case "--history-path":
                options.historyPath = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--audit-evidence":
                options.auditEvidence = true;
                break;
            case "--audit-receipts":
                options.auditReceipts = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--stdout":
                options.stdout = true;
                break;
            case "--json":
                options.json = true;
                break;
            case "--check-links":
                options.checkLinks = true;
                break;
            case "--check-pending":
                options.checkPending = true;
                options.check = true;
                break;
            case "--check-preview":
                options.checkPreview = true;
                options.stdout = true;
                options.check = true;
                break;
            case "--check":
                options.check = true;
                break;
            case "--fail-on-omitted":
                options.failOnOmitted = true;
                break;
            case "--no-check-diff":
                options.checkDiff = false;
                break;
            case "--explain":
                options.explain = true;
                break;
            case "--github-output":
            case "--set-output":
                options.githubOutput = true;
                break;
            case "--github-step-summary":
                options.githubStepSummary = true;
                break;
            case "--input":
            case "-i":
                options.input = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--stdin":
                options.stdin = true;
                break;
            case "--milestones":
                options.milestones = true;
                break;
            case "--pm-root":
                options.pmRoot = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--pm-bin":
                options.pmBin = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--pm-arg":
                options.pmArgs.push(requireAnyValue(normalizedArgs, ++i, rawArg));
                break;
            case "--pm-cwd":
                options.pmCwd = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--title":
                options.title = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--version":
                options.version = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--release-version-from-package":
                options.versionFromPackage = true;
                break;
            case "--date":
                options.date = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--date-fallback":
                options.dateFallback = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--date-from-version":
                options.dateFromVersion = true;
                break;
            case "--since":
                options.since = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--since-previous-tag":
                options.sincePreviousTag = true;
                break;
            case "--until":
                options.until = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--until-release-tag":
                options.untilReleaseTag = true;
                break;
            case "--all-release-tags":
                options.allReleaseTags = true;
                break;
            case "--remote":
                options.remote = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--no-verify-remote-release-tags":
                options.noVerifyRemoteReleaseTags = true;
                break;
            case "--release-tag-pattern":
                options.releaseTagPattern = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--no-pending-release":
                options.pendingRelease = false;
                break;
            case "--status":
            case "--statuses":
                options.statuses = requireValue(normalizedArgs, ++i, rawArg)
                    .split(",")
                    .map((status) => status.trim())
                    .filter(Boolean);
                break;
            case "--group-by":
                options.groupBy = parseGroupBy(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--entry-from":
                options.entryFrom = parseChangelogEntryFrom(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--section-by":
                options.sectionBy = parseSectionBy(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--summary":
                options.summary = true;
                break;
            case "--format":
                options.format = parseFormat(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--conventional":
                options.conventional = true;
                break;
            case "--contributors":
                options.contributors = true;
                break;
            case "--breaking-changes":
                options.breakingChanges = true;
                break;
            case "--suggest-semver":
                options.suggestSemver = true;
                break;
            case "--body-preview":
                options.bodyPreview = parseBodyPreview(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--emoji-prefix":
                options.emojiPrefix = true;
                break;
            case "--include-metadata":
                options.includeMetadata = true;
                break;
            case "--changelog-json":
                options.changelogJson = true;
                break;
            case "--limit":
                options.limit = parseLimit(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--since-version":
                options.sinceVersion = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--mode":
                options.mode = parseMode(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--include-empty":
                options.includeEmpty = true;
                break;
            case "--include-links":
                options.includeLinks = true;
                break;
            case "--no-links":
                options.includeLinks = false;
                break;
            case "--item-url-base":
                options.itemUrlBase = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--item-ref-style":
                options.itemRefStyle = parseItemRefStyle(requireValue(normalizedArgs, ++i, rawArg));
                break;
            case "--respect-item-release":
                options.respectItemRelease = true;
                break;
            case "--dependency-updates":
                options.dependencyUpdates = true;
                break;
            case "--change-receipts":
                options.changeReceipts = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--export-change-receipts":
                options.exportChangeReceipts = requireValue(normalizedArgs, ++i, rawArg);
                break;
            case "--no-dependency-updates":
                options.dependencyUpdates = false;
                break;
            // Repeatable and comma-separated forms both accumulate, mirroring
            // --status/--statuses, so agents can pass either shape.
            case "--exclude-tag":
            case "--exclude-tags":
                options.excludeTags.push(...requireValue(normalizedArgs, ++i, rawArg)
                    .split(",")
                    .map((tag) => tag.trim())
                    .filter(Boolean));
                break;
            default:
                throw unknownOptionError(rawArg);
        }
    }
    // Release and milestone grouping come from item metadata, not git windows,
    // so there is no range to read dependency commits from.
    if (options.dependencyUpdates && options.groupBy !== "version"
        && options.changeReceipts === undefined && options.exportChangeReceipts === undefined) {
        throw new Error("--dependency-updates reads git release windows and cannot be combined with --group-by release or milestone");
    }
    return options;
}
/** Split `--flag=value` into separate tokens so both spellings reach one
 * parsing path. */
function normalizeArgs(args) {
    const normalized = [];
    for (const arg of args) {
        const equalsIndex = arg.indexOf("=");
        if (equalsIndex <= 0) {
            normalized.push(arg);
            continue;
        }
        const flag = arg.slice(0, equalsIndex);
        if (!VALUE_OPTIONS.has(flag)) {
            normalized.push(arg);
            continue;
        }
        normalized.push(flag, arg.slice(equalsIndex + 1));
    }
    return normalized;
}
function resolveOptionAlias(arg) {
    return OPTION_ALIASES[arg] ?? arg;
}
/** Build the rejection for an unrecognized flag, with a spelling suggestion when
 * one is close enough to be worth offering. The raw `arg` is echoed rather than
 * the normalized token so the message quotes what the caller actually typed,
 * including any `=value` suffix — a user who wrote `--modes=prepend` needs to see
 * that spelling to spot the error. */
function unknownOptionError(arg) {
    const token = optionToken(arg);
    const suggestion = suggestOption(token);
    const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
    return new Error(`Unknown option: ${arg}.${hint} Run --help for usage.`);
}
function optionToken(arg) {
    if (!arg.startsWith("-"))
        return arg;
    const equalsIndex = arg.indexOf("=");
    return equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg;
}
/** Find the closest known flag to a mistyped one, or `undefined` when nothing
 * is close enough to be worth suggesting. Ties break toward the shorter name so
 * the suggestion is the more common flag. */
function suggestOption(arg, knownOptions = KNOWN_OPTIONS) {
    let best;
    for (const candidate of knownOptions) {
        const distance = editDistance(arg, candidate);
        // Keep suggestions conservative: close edits only.
        const threshold = Math.max(2, Math.floor(candidate.length * 0.34));
        if (distance > threshold)
            continue;
        if (!best || distance < best.distance) {
            best = { option: candidate, distance };
            continue;
        }
        if (distance === best.distance && candidate.length < best.option.length) {
            best = { option: candidate, distance };
        }
    }
    return best?.option;
}
/** Levenshtein distance between two strings, used only to rank flag
 * suggestions. */
function editDistance(left, right) {
    if (left === right)
        return 0;
    const rows = left.length + 1;
    const cols = right.length + 1;
    const matrix = Array.from({ length: rows }, () => new Array(cols).fill(0));
    for (let i = 0; i < rows; i++)
        matrix[i][0] = i;
    for (let j = 0; j < cols; j++)
        matrix[0][j] = j;
    for (let i = 1; i < rows; i++) {
        for (let j = 1; j < cols; j++) {
            const substitutionCost = left[i - 1] === right[j - 1] ? 0 : 1;
            matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + substitutionCost);
        }
    }
    return matrix[rows - 1][cols - 1];
}
/** Fill version, date, and time bounds from the checkout, mutating `options` in
 * place. The version may come from the nearest package.json; the dates and
 * bounds come from git tags. Explicit flags are preserved; only gaps filled. */
function applyReleaseContext(options) {
    options.dependencyCutoff = options.until;
    if (options.allReleaseTags) {
        const cwd = options.pmCwd ? resolve(options.pmCwd) : process.cwd();
        const acceptHeadRelease = options.check && options.versionFromPackage && options.version === undefined;
        const context = resolveReleaseContext({
            cwd,
            version: options.version,
            versionFromPackage: options.versionFromPackage,
            dateFallback: options.dateFallback,
            dateFromVersion: options.dateFromVersion,
        });
        options.version = context.version;
        const resolution = resolveReleaseTagWindowResolution({
            cwd,
            tagPattern: options.releaseTagPattern,
            remoteVerification: options.noVerifyRemoteReleaseTags ? undefined : { remote: options.remote, acceptHeadRelease },
            includeOrphaned: true,
            pendingVersion: options.version,
            pendingTimestamp: options.until ?? options.date ?? context.date,
            pendingRelease: options.pendingRelease,
        });
        // An empty resolution here means the repository has no tag history at
        // all (zero tags, nothing to resolve a version from), which the CLI and
        // extension spell as absent history so the generator keeps its
        // single-section `## Unreleased` fallback for pre-first-release repos;
        // deliberate emptiness (a suppressed pending release with no Unreleased
        // window) is a library-only shape this surface never requests. The
        // suppressed pending release is forwarded so items declaring that version
        // land under `Unreleased` instead of an older real release.
        const { releaseWindows, suppressedPendingRelease } = resolveGenerationReleaseWindows(resolution);
        options.releaseWindows = releaseWindows ?? [];
        options.suppressedPendingRelease = suppressedPendingRelease;
        return;
    }
    if (!options.version
        && !options.versionFromPackage
        && !options.dateFallback
        && !options.dateFromVersion
        && !options.sincePreviousTag
        && !options.untilReleaseTag)
        return;
    const context = resolveReleaseContext({
        cwd: options.pmCwd ? resolve(options.pmCwd) : process.cwd(),
        version: options.version,
        versionFromPackage: options.versionFromPackage,
        dateFallback: options.dateFallback,
        dateFromVersion: options.dateFromVersion,
        since: options.since,
        sincePreviousTag: options.sincePreviousTag,
        until: options.until,
        untilReleaseTag: options.untilReleaseTag,
    });
    options.version = context.version;
    options.date = options.date ?? context.date;
    options.since = context.since;
    options.until = context.until;
    options.dependencySinceRef = context.previousTag;
    options.dependencyUntilRef = context.releaseTag;
    options.pendingReleaseWindow = Boolean(context.version && !context.releaseTag && (options.sincePreviousTag || options.untilReleaseTag));
}
/** Load pm items from stdin, a JSON file, or the real pm CLI, in that order of
 * precedence. Bodies are requested only when a preview will render them, since
 * they make the list payload substantially larger. */
async function loadItems(options, input = stdin) {
    if (options.stdin) {
        return parsePmItemsJson(await readStdin(input));
    }
    if (options.input) {
        return readCommandFile(resolve(options.input), {
            option: "--input",
            displayPath: options.input,
            code: "invalid_input",
            remedy: "Run pm --output-budget unbounded --output-limit unbounded list --all --json and save the complete JSON to the input file.",
            invalid: error => ({ reason: error instanceof SyntaxError || !(error instanceof Error)
                    ? "Expected valid UTF-8 JSON." : error.message }),
        }, text => {
            const items = parsePmItemsJson(text);
            if (items.some(item => !item || typeof item !== "object" || Array.isArray(item))) {
                throw new Error("Every item must be an object.");
            }
            if (items.some(({ title }) => title !== undefined && title !== null && typeof title !== "string"))
                throw new Error("Every title must be text.");
            return items;
        });
    }
    return readPmItems({
        pmRoot: options.pmRoot,
        pmBin: options.pmBin,
        pmArgs: options.pmArgs,
        cwd: options.pmCwd ? resolve(options.pmCwd) : undefined,
        // Only request bodies when --body-preview needs them; otherwise keep the
        // lighter default list payload (GH #27).
        includeBody: options.bodyPreview !== undefined && options.bodyPreview > 0,
    });
}
/** Read stdin to completion as UTF-8, for `--stdin` item input. */
function readStdin(input = stdin) {
    return new Promise((resolvePromise, reject) => {
        let data = "";
        input.setEncoding("utf-8");
        input.on("data", (chunk) => {
            data += chunk;
        });
        input.on("end", () => resolvePromise(data));
        input.on("error", reject);
    });
}
function parseGroupBy(value) {
    if (value === "version" || value === "release" || value === "milestone")
        return value;
    throw new Error("--group-by must be 'version', 'release', or 'milestone'");
}
function parseSectionBy(value) {
    if (value === "category" || value === "type" || value === "status" || value === "label")
        return value;
    throw new Error("--section-by must be 'category', 'type', 'status', or 'label'");
}
/** Validate `--item-ref-style`, rejecting unknown spellings so a typo cannot
 * quietly change how every entry cites its item. */
function parseItemRefStyle(value) {
    const normalized = value.trim().toLowerCase();
    if (normalized === "auto" || normalized === "label" || normalized === "toon" || normalized === "github") {
        return normalized;
    }
    throw new Error("--item-ref-style must be 'auto', 'label', 'toon', or 'github'");
}
/** Validate `--limit` as a positive integer count of release sections. */
function parseLimit(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--limit must be a positive integer");
    }
    return parsed;
}
/** Validate `--body-preview` as a positive character width. */
function parseBodyPreview(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--body-preview must be a positive integer");
    }
    return parsed;
}
function parseMode(value) {
    if (value === "replace" || value === "prepend")
        return value;
    throw new Error("--mode must be 'replace' or 'prepend'");
}
/** Resolve the `--format` argument to the two shapes the generator emits.
 * Accepts `markdown` as an alias for `md` because the flag reads as prose and
 * the long spelling is the natural guess; case and surrounding whitespace are
 * normalized so a value copied from a shell script still matches. Anything else
 * throws rather than defaulting, so a typo cannot silently produce the wrong
 * output format in a release job. */
function parseFormat(value) {
    const normalized = value.trim().toLowerCase();
    if (normalized === "md" || normalized === "markdown")
        return "md";
    if (normalized === "json")
        return "json";
    throw new Error("--format must be 'md' or 'json'");
}
/** Project parsed CLI options plus the loaded items onto the generator's option
 * shape. An empty `--exclude-tag` list is passed as `undefined` so the filter
 * stays entirely inert rather than running against nothing. */
function buildGenerationOptions(options, items) {
    return {
        items,
        title: options.title,
        version: options.version,
        date: options.date,
        since: options.since,
        until: options.until,
        releaseWindows: options.releaseWindows,
        suppressedPendingRelease: options.suppressedPendingRelease,
        includeStatuses: options.statuses,
        groupBy: options.groupBy,
        sectionBy: options.sectionBy,
        entryFrom: options.entryFrom,
        conventional: options.conventional,
        contributors: options.contributors,
        limit: options.limit,
        sinceVersion: options.sinceVersion,
        breakingChanges: options.breakingChanges,
        bodyPreview: options.bodyPreview,
        emojiPrefix: options.emojiPrefix,
        includeMetadata: options.includeMetadata,
        suggestSemver: options.suggestSemver,
        includeEmpty: options.includeEmpty,
        includeLinks: options.includeLinks,
        itemUrlBase: options.itemUrlBase,
        itemRefStyle: options.itemRefStyle,
        respectItemRelease: options.respectItemRelease,
        excludeTags: options.excludeTags.length > 0 ? options.excludeTags : undefined,
        dependencyUpdates: options.dependencyUpdates,
        pendingRelease: options.pendingReleaseWindow,
        gitCwd: options.pmCwd ? resolve(options.pmCwd) : process.cwd(),
        dependencySinceRef: options.dependencySinceRef,
        dependencyUntilRef: options.dependencyUntilRef,
        dependencyCutoff: options.dependencyCutoff,
    };
}
/** Assemble the machine-readable run summary emitted by `--json` and written as
 * GitHub step outputs. The job-summary panel receives generated markdown
 * instead, so it is not a consumer of this. */
function buildSummary(options, result, output = result.output, selectionReport) {
    const summary = {
        output,
        mode: options.mode,
        action: result.action,
        changed: result.changed,
        itemCount: result.itemCount,
        ...(result.warnings && { warnings: result.warnings }),
        excluded_non_change_count: result.excludedNonChangeCount ?? 0,
        bytes: result.bytes,
        check: options.check,
        rendering_version: RENDERING_VERSION,
        previous_rendering_version: PREVIOUS_RENDERING_VERSION,
        ...(options.entryFrom ? { entry_from: options.entryFrom } : {}),
        markdown: options.stdout ? result.markdown : undefined,
    };
    if (selectionReport)
        summary.selection_report = selectionReport;
    return summary;
}
/**
 * OPT-OUT (`--no-check-diff` suppresses): when `--check` fails, show WHAT
 * drifted, not just THAT it drifted.
 *
 * The failure line alone forces the reader - usually a CI agent that cannot
 * rerun the generator interactively - to clone the repo and diff generator
 * output by hand; the common cause (a PR branch behind `main`, so the merge ref
 * sees a release commit the branch lacks) is obvious from the diff in seconds.
 * Check mode never writes, so the file on disk is still the committed
 * changelog. Stderr only: stdout stays byte-identical for callers that capture
 * it.
 */
function writeCheckDiff(options, outputPath, generated) {
    const committed = readChangelogFile(outputPath, options.output) ?? "";
    // Label with the output's basename (e.g. `CHANGELOG.md`) rather than the
    // resolved absolute path, so the side label stays short and recognizable
    // regardless of how the caller invoked --output.
    const oldLabel = `committed ${basename(options.output)}`;
    const diff = createUnifiedDiff(committed, generated, {
        oldLabel,
        newLabel: "generated",
    });
    process.stderr.write(diff.text);
    if (diff.truncated) {
        process.stderr.write(`... diff truncated: ${diff.omittedLines} more lines not shown (${DEFAULT_MAX_DIFF_LINES}-line cap). Use --check-preview in place of the check flag and omit --json to see the full preview.\n`);
    }
}
/** Extend an `--explain` report with one hint per published section that
 * silently drops items, so advisory omissions stay actionable on stderr and in
 * the JSON selection report without changing selection counts. */
function appendPublishedSectionHints(report, omitted) {
    if (report)
        report.hints.push(...publishedSectionOmissionHints(omitted));
}
/** Print `--explain` diagnostics to stderr: how many items each filter stage
 * dropped, and how the survivors' release placement was dated. Stderr keeps
 * stdout byte-identical for callers capturing generated markdown. */
function writeSelectionReport(report) {
    const excluded = report.excluded_counts;
    console.error("Selection report:"
        + ` input=${report.stage_counts.input}`
        + ` visible=${report.stage_counts.visible_items}`
        + ` excluded(non_change=${excluded.non_change ?? 0},title=${excluded.missing_title},tag=${excluded.excluded_tag},status=${excluded.status},time=${excluded.time_window},item_release=${excluded.item_release},release_window=${excluded.release_window},visibility=${excluded.hidden_by_visibility})`);
    const provenance = report.attribution_provenance;
    if (provenance) {
        const sources = formatInferredSources(provenance.inferred_sources);
        console.error(`Attribution provenance: authoritative=${provenance.authoritative} inferred=${provenance.inferred}`
            + ` release_pinned=${provenance.release_pinned} (inferred sources: ${sources})`
            + (provenance.release_membership ? ` release_membership=${provenance.release_membership}` : ""));
        if (provenance.inferred_sample.length > 0) {
            console.error(`Inferred-attribution sample: ${provenance.inferred_sample.join(", ")}`);
        }
    }
    for (const hint of report.hints) {
        console.error(`Hint: ${hint}`);
    }
}
/** Append the run summary as `key=value` step outputs for a workflow to branch
 * on, failing loudly when invoked outside GitHub Actions. */
function writeGitHubOutput(summary) {
    const githubOutput = process.env.GITHUB_OUTPUT;
    if (!githubOutput) {
        throw new Error("--github-output requires the GITHUB_OUTPUT environment variable");
    }
    const lines = [
        `output=${String(summary.output ?? "")}`,
        `mode=${String(summary.mode ?? "")}`,
        `action=${String(summary.action ?? "")}`,
        `changed=${String(summary.changed ?? "")}`,
        `item_count=${String(summary.itemCount ?? "")}`,
        `excluded_non_change_count=${String(summary.excluded_non_change_count ?? 0)}`,
        `bytes=${String(summary.bytes ?? "")}`,
    ];
    writeCommandFile(githubOutput, `${lines.join("\n")}\n`, "--github-output", {
        append: true, remedy: "Create the parent folder and make it and the file writable, or set GITHUB_OUTPUT to a writable path.",
    });
}
/** Append generated markdown to the workflow's job summary panel, so release
 * notes are readable in the run without downloading an artifact. */
function writeGitHubStepSummary(markdown) {
    const githubStepSummary = process.env.GITHUB_STEP_SUMMARY;
    if (!githubStepSummary) {
        throw new Error("--github-step-summary requires the GITHUB_STEP_SUMMARY environment variable");
    }
    writeCommandFile(githubStepSummary, `${markdown.trimEnd()}\n`, "--github-step-summary", {
        append: true, remedy: "Create the parent folder and make it and the file writable, or set GITHUB_STEP_SUMMARY to a writable path.",
    });
}
/** Read a flag's value, rejecting a missing one and a following `--flag`. The
 * latter catches an omitted value being silently swallowed by the next flag. */
function requireValue(args, index, flag) {
    const value = args[index];
    if (!value || value.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
    }
    return value;
}
/** Read a flag's value allowing a leading `--`, for flags whose argument may
 * legitimately look like one. */
function requireAnyValue(args, index, flag) {
    const value = args[index];
    if (!value) {
        throw new Error(`${flag} requires a value`);
    }
    return value;
}
/** Write the usage text listing every supported flag. */
function printHelp() {
    process.stdout.write(`pm-changelog

  corrections append --input file.json [--pm-root path] [--format toon|json] [--json]
  corrections view --release name --item id [--pm-root path] [--format toon|json] [--json] [-h|--help]

  drift --from version --to version [--format toon|json]
        [--pm-root path] [--json] [-h|--help]
    Index explicitly declared agent obligations across a release interval.
  contracts [--audience api-user|operator|agent-behavior] [--format toon|json]
            [--pm-root path] [--json] [--group-by version|release|milestone]
            [--section-by category|type|status|label] [--release-version version]
            [-h|--help]
    Publish explicitly declared audience facets with a shared attribution ledger.
  upgrades --audience operator --from 1.0.0 --to 4.0.0 [--format toon|json]
           [--pm-root path] [--json] [-h|--help]
    Compile consumer upgrade obligations for the selected audience and versions.
  audit [options]
    Audit generated claim evidence using the generation options below.

Generate CHANGELOG.md from pm-cli items.

Usage:
  pm-changelog [options]

Options:
  -h, --help                Show this help text
  -o, --output <file>       Write changelog to a file (default: CHANGELOG.md)
      --history-path <file> Repository-relative committed changelog (default: CHANGELOG.md)
      --stdout              Print markdown instead of writing a file
                            Full replace history with --output previews the selected file.
      --json                Print a JSON summary for CI/runners
      --format <md|json>    Output format: md (default) or json for machine-readable output
      --audit-evidence      Audit exact generated lines (also: pm-changelog audit); default TOON, --json for JSON
      --audit-receipts file  JSON array of item, command, outcome and reference test receipts
      --summary             Print a compact one-line-per-change summary (bracketed text or JSON with --format json)
      --check-links         Fail on missing item files or links outside the pm root
      --check               Compare released history; pending notes are advisory.
                            On drift, also print a unified diff
                            (--- committed vs +++ generated) to stderr
      --check-pending       Strict file check including pending notes; implies --check
      --fail-on-omitted     Fail a file check or check preview when selected closed items are missing
      --check-preview       Print the full output expected by a file check without writing it
      --no-check-diff       With --check, suppress the drift diff; exit code unchanged
      --github-output       Write summary fields to $GITHUB_OUTPUT
      --set-output          Alias for --github-output
      --github-step-summary Append generated markdown to $GITHUB_STEP_SUMMARY
  -i, --input <file>        Read pm JSON from a file instead of running pm
      --stdin               Read pm JSON from stdin
      --pm-root <dir>       pm project root for an unbounded whole-tracker list read
      --pm-bin <file>       pm executable or JavaScript entry (default: installed pm)
      --pm-arg <arg>        Extra global argument passed before the canonical list command (repeatable)
      --pm-cwd <dir>        Working directory for running pm
      --title <text>        Changelog title (default: Changelog)
      --version <version>   Require this exact release section or fail (default: Unreleased)
      --release-version <version>
                            Alias for --version (matches pm extension syntax)
      --release-version-from-package
                            Read version heading from nearest package.json
      --date <date>         Release heading date text (recommended: YYYY-MM-DD;
                            explicit override; default: tag date, then fallback, then current UTC date)
      --date-fallback <date>
                            Use this heading date only when no release tag exists
      --date-from-version   Derive the no-tag fallback from a YYYY.M.D version
      --since <date>        Include items changed on or after this date
      --since-previous-tag  Derive --since from the previous git tag
      --until <date>        Include items changed on or before this date
      --until-release-tag   Derive --until from the current release tag when it exists
      --milestones           Generate from immutable tracker release milestones (no git)
      --all-release-tags    Rebuild full history from git release tag windows
      --remote <name>       Remote for release tag verification (default: origin)
      --no-verify-remote-release-tags
                            Use local tags without a remote read
      --release-tag-pattern <glob>
                            Git tag glob (default: v-prefixed or unprefixed versions)
      --no-pending-release  Nothing is being released right now: suppress the pending
                            release window derived from an untagged --version /
                            --release-version-from-package (e.g. a package.json version
                            that has never been released or tagged) and keep the
                            leading Unreleased window instead
      --status <list>       Comma-separated status IDs/aliases (default: done roles)
      --statuses <list>     Alias for --status
      --exclude-tag <list>  Omit items carrying any of these tags (repeatable, comma-separated)
      --exclude-tags <list> Alias for --exclude-tag
      --respect-item-release
                            Treat an item's release field as the authority for which single
                            version window it belongs to: keep it when it matches --version
                            regardless of timestamps, drop it otherwise (already shipped
                            elsewhere). --all-release-tags always honors the field.
      --dependency-updates  Add Dependabot git notes to all release windows, including history.
                            Default: itemless pending windows get only non-merge Dependabot
                            subjects (<type>(deps|deps-dev): bump ...) as ### Dependencies.
                            Tagged itemless windows retain notes only if the changelog at that
                            tag contains ## <version> followed by end of line or " - ".
                            Publication history comes from --history-path.
                            Git failures mean no committed section. Windows with items stay
                            unchanged. No Dependabot commits means no default section.
                            PR links for Dependabot subjects come from --item-url-base.
                            Not combinable with --group-by release or milestone.
      --no-dependency-updates  Disable all git dependency notes, including the itemless default.
      --change-receipts <file> Read asserted changes from JSON. Incompatible with --no-dependency-updates.
      --export-change-receipts <file>
                            Export Git dependency changes for one release or Unreleased without reading tracker items.
      --group-by <mode>     version, release, or milestone (default: version)
      --entry-from <field>  Prefer title (default) or close_reason; blank resolution falls back to title
      --section-by <mode>   Within-release grouping: category, type, status, or label (default: category)
      --conventional        Use Conventional-Commits headings (Features/Bug Fixes/...) for category grouping
      --contributors        Append a Contributors list per release from item assignee/author
      --limit <n>           Keep only the most recent N release sections (history modes only)
      --since-version <v>   Keep only releases at or newer than version <v> (history modes only)
      --breaking-changes    Emit a Breaking Changes section listing items detected as breaking
      --suggest-semver      Print a suggested semver bump (major/minor/patch) as JSON; never writes the changelog
      --body-preview <n>    Append the first N chars of each item body to its entry
      --emoji-prefix        Prefix section headings with conventional emoji (Added 🎉, Fixed 🐛, ...)
      --include-metadata    Append compact item metadata to each entry
      --changelog-json      Print the full structured changelog document (releases->sections->items) to stdout
      --explain             Print item-selection diagnostics (counts, exclusions, actionable hints)
      --mode <mode>         replace or prepend existing changelog (default: replace)
      --include-empty       Keep empty release sections; omit empty Unreleased
      --include-links       Include item URLs in generated entries (default: false)
      --no-links            Disable item URLs in generated entries
      --item-url-base <url> Make item IDs clickable links: [pmc-abc]({url}/pmc-abc.toon)
      --item-ref-style <s>  How item IDs render: auto (default), label (neutral, public-safe),
                            toon (force blob link), github (public issue/PR link from the
                            gh:owner/repo#N provenance tag; falls back to a label)

Value flags accept both "--flag value" and "--flag=value" forms.
`);
}
/** Internal behavior surface used by in-process black-box coverage tests. */
export const cliTestSurface = {
    cliRegenerationOptions,
    applyReleaseContext,
    buildGenerationOptions,
    buildSummary,
    editDistance,
    errorMessage,
    loadItems,
    main,
    runWithOmissionDiagnostics,
    normalizeArgs,
    optionToken,
    parseArgs,
    parseBodyPreview,
    parseFormat,
    parseGroupBy,
    parseItemRefStyle,
    parseLimit,
    parseMode,
    parseSectionBy,
    printHelp,
    readStdin,
    requireAnyValue,
    requireValue,
    resolveOptionAlias,
    suggestOption,
    unknownOptionError,
    writeCheckDiff,
    writeGitHubOutput,
    writeGitHubStepSummary,
    writeSelectionReport,
};
/**
 * Runs the CLI only when Node invoked this module as the entry script.
 *
 * @param argv - Process arguments used to identify and invoke the script.
 * @returns Whether this module was the direct entrypoint.
 */
export async function runCliEntry(argv = process.argv) {
    if (!argv[1])
        return false;
    try {
        if (realpathSync(resolve(argv[1])) !== realpathSync(fileURLToPath(import.meta.url)))
            return false;
    }
    catch {
        return false;
    }
    try {
        await runWithOmissionDiagnostics(argv.slice(2));
    }
    catch (error) {
        console.error(errorMessage(error));
        process.exitCode = 1;
    }
    return true;
}
/** Give each standalone launcher the same named refusal and exit status. */
async function runWithOmissionDiagnostics(args) {
    try {
        await main(args);
    }
    catch (error) {
        if (!(error instanceof ChangelogOmissionError))
            throw error;
        console.error(stringifyUnicodeOutput(error.receipt));
        process.exitCode = error.receipt.exit_code;
    }
}
/** Convert an unknown CLI failure into a stable human-readable message. */
function errorMessage(error) {
    if (error instanceof PmCliError && error.context.flag && error.context.flag !== "--pm-bin" && error.context.value !== undefined)
        return stringifyUnicodeOutput({ error: {
                code: error.code, message: error.message, flag: error.context.flag, value: error.context.value, required: error.context.required,
                ...(error instanceof ReleaseCorrectionError && { remedy: error.remedy }),
            } });
    if (error instanceof ChangeReceiptError)
        return stringifyUnicodeOutput({ error: { code: error.code, message: error.message } });
    if (error instanceof MissingRequestedReleaseError)
        return stringifyUnicodeOutput({ error: {
                code: error.code, message: error.message, remedy: error.remedy, version: error.version,
                selection_report: { filters: error.report.filters, stage_counts: error.report.stage_counts, excluded_counts: error.report.excluded_counts },
            } });
    if (error instanceof InvalidSectionOverrideError || error instanceof PublishedSectionRelocationError || error instanceof MissingChangelogHistoryError || error instanceof StaleReleaseTagsError || error instanceof UnicodeOutputError || error instanceof AgentContractDriftError || error instanceof ReleaseCorrectionError || error instanceof ReleaseMilestoneError || error instanceof AudienceContractError || error instanceof ConsumerUpgradeError)
        return stringifyUnicodeOutput({ error: { code: error.code, message: error.message, remedy: error.remedy } });
    return error instanceof Error ? error.message : String(error);
}
void runCliEntry();
//# sourceMappingURL=cli.js.map