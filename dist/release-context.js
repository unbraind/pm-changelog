import { normalizeUnicodeText } from "./output-unicode.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { REMOTE_TAG_PROBE, REMOTE_TAG_WATCHDOG_STATUS, remoteTagProbeDiagnostic } from "./remote-tag-probe.js";
const SUPPRESSED_PENDING_RELEASE = Symbol.for("pm-changelog.suppressedPendingRelease");
/** Stable identifier for the incomplete-tag-history failure. Callers match on
 * this rather than on message text, so the wording stays free to change. */
export const MISSING_TAG_HISTORY_ERROR_CODE = "E_MISSING_TAG_HISTORY";
const TAG_HISTORY_RECOVERY_COMMANDS = ["git fetch --tags --unshallow", "git fetch --tags"];
/**
 * Structured diagnostic raised when tag-derived release windows are requested
 * from a checkout whose git tag history is incomplete. Carries a stable
 * machine-readable `code` plus the recovery commands so agents and CI logs can
 * distinguish "missing git context" from "stale generated content".
 */
export class MissingTagHistoryError extends Error {
    /** Machine-readable discriminator, always
     * {@link MISSING_TAG_HISTORY_ERROR_CODE}. */
    code = MISSING_TAG_HISTORY_ERROR_CODE;
    /**
     * Machine-readable list of recovery commands. Each entry is a single
     * independently-executable shell command; consumers run them in the listed
     * order. Entries are deliberately NOT compound `&&` expressions so callers
     * that execute each element discretely (CI bots, agents) still get a valid
     * command. The human-readable `message` may embed the inline `&&` form for
     * copy-paste convenience.
     */
    recoveryCommands;
    /** Build the diagnostic, defaulting to the generic tag-refetch recovery when
     * the caller has nothing more specific to suggest. */
    constructor(message, recoveryCommands = TAG_HISTORY_RECOVERY_COMMANDS) {
        super(message);
        this.name = "MissingTagHistoryError";
        this.recoveryCommands = recoveryCommands;
    }
}
/**
 * Fail fast when tag-derived release windows are requested from a checkout
 * with incomplete git tag history.
 *
 * Two checkout states are rejected because they provably omit tag refs the
 * window derivation depends on:
 *   - a shallow clone (even when some tags survive, the ones truncated away
 *     silently collapse the window);
 *   - a full clone configured to exclude tags (`git clone --no-tags` records
 *     `remote.<name>.tagOpt=--no-tags`), regardless of how many tags are
 *     locally present — a tag-excluding checkout that picked up SOME tags
 *     (single-tag fetch, later push) has a partial set that collapses the
 *     previous-tag window just as silently as zero tags would.
 * Continuing in either state would misreport a correct CHANGELOG.md as stale.
 * A full clone with zero tags and NO tag-excluding config is NOT rejected —
 * that is the intentional first-release state, and the existing
 * pending-version / unbounded-window fallbacks for it are preserved unchanged.
 */
export function assertReleaseTagHistory(options) {
    const cwd = resolve(options.cwd ?? process.cwd());
    const requiredBy = options.requiredBy.filter(Boolean);
    const subject = requiredBy.length > 0 ? requiredBy.join(" ") : "Tag-derived release windows";
    const verb = requiredBy.length === 1 ? "requires" : "require";
    const probe = spawnSync("git", ["rev-parse", "--git-dir"], { cwd, encoding: "utf8" });
    if (probe.status !== 0) {
        if (/dubious ownership/i.test(probe.stderr ?? "")) {
            const quoted = `'${cwd.replace(/'/g, "'\\''")}'`;
            throw new MissingTagHistoryError(`${subject} cannot inspect Git tag history because Git refused dubious ownership. ` +
                "Verify the repository ownership and trust before adding its exact directory to safe.directory, then retry.", [`git config --global --add safe.directory ${quoted}`]);
        }
        throw new MissingTagHistoryError(`${subject} needs a git repository; ${cwd} is not inside one or git is unavailable. ` +
            "Tracker-only generation and --milestones still work without git.", []);
    }
    const noTagsRemote = tagExcludingRemote(cwd);
    if (isShallowRepository(cwd)) {
        // A shallow clone that ALSO excludes tags by config needs the config
        // unset too, or the recovered checkout would trip the --no-tags
        // diagnostic below on the next run.
        const recovery = noTagsRemote
            ? `git config --unset ${noTagsRemote}.tagOpt && git fetch --tags --unshallow`
            : "git fetch --tags --unshallow";
        throw new MissingTagHistoryError(`Missing git tag history [${MISSING_TAG_HISTORY_ERROR_CODE}]: ${subject} ${verb} complete git release tag refs, ` +
            `but ${cwd} is a shallow clone (git rev-parse --is-shallow-repository = true), so the tag history needed to derive the release window is unavailable. ` +
            "Full history is also needed to tell whether a release tag was published after this checkout. " +
            `Restore it with \`${recovery}\` (or \`git fetch --tags\` when the clone is already full but lacks tag refs), then re-run the command.`, noTagsRemote
            ? [`git config --unset ${noTagsRemote}.tagOpt`, "git fetch --tags --unshallow"]
            : undefined);
    }
    if (noTagsRemote) {
        // Rejected regardless of how many tags are present locally: a checkout
        // that excludes tags by config may have picked up SOME tags (an explicit
        // single-tag fetch, a later push), and a partial tag set silently
        // collapses the previous-tag window just like zero tags would.
        throw new MissingTagHistoryError(`Missing git tag history [${MISSING_TAG_HISTORY_ERROR_CODE}]: ${subject} ${verb} complete git release tag refs, ` +
            `but ${cwd} was cloned with --no-tags (git config ${noTagsRemote}.tagOpt = --no-tags), so its tag refs are deliberately excluded and any tags present may be incomplete. ` +
            `Restore them with \`git config --unset ${noTagsRemote}.tagOpt && git fetch --tags\`, then re-run the command.`, [`git config --unset ${noTagsRemote}.tagOpt`, "git fetch --tags"]);
    }
}
/**
 * Name the remote whose config excludes tags, if any.
 *
 * `git clone --no-tags` durably records `remote.<name>.tagOpt=--no-tags`. A
 * checkout carrying that config is a tag-excluding clone whose tag set cannot
 * be trusted to be complete - not a first-release repo. Returns the remote
 * config prefix (e.g. `remote.origin`) so the diagnostic can name the exact
 * recovery command, or `undefined` when no remote excludes tags.
 */
function tagExcludingRemote(cwd) {
    const config = runGit(cwd, ["config", "--get-regexp", String.raw `^remote\..*\.tagopt$`]);
    if (!config)
        return undefined;
    for (const line of config.split("\n")) {
        const [key, value] = line.trim().split(/\s+/, 2);
        if (value === "--no-tags" && key)
            return key.replace(/\.tagopt$/i, "");
    }
    return undefined;
}
function isShallowRepository(cwd) {
    // `--is-shallow-repository` resolves through worktree `.git` files, unlike a
    // literal `.git/shallow` path probe. The public preflight has already refused
    // missing repositories or an unavailable git executable before this lookup.
    return runGit(cwd, ["rev-parse", "--is-shallow-repository"]) === "true";
}
/**
 * Discover one release's version, date, and time bounds from the checkout.
 *
 * Explicit values always win; the flags only fill gaps. The window is dated
 * from tag commit timestamps rather than from when items were closed, so a
 * regeneration long after the fact reproduces the same boundaries. Requesting
 * any tag-derived bound first asserts the checkout actually has tag history,
 * because a shallow clone would otherwise silently widen the window.
 */
export function resolveReleaseContext(options) {
    const cwd = resolve(options.cwd ?? process.cwd());
    if (options.dateFallback !== undefined && options.dateFromVersion) {
        throw new Error("--date-fallback and --date-from-version are mutually exclusive");
    }
    const tagDerivedFlags = [
        options.sincePreviousTag ? "--since-previous-tag" : undefined,
        options.untilReleaseTag ? "--until-release-tag" : undefined,
    ].filter((flag) => Boolean(flag));
    if (tagDerivedFlags.length > 0) {
        assertReleaseTagHistory({ cwd, requiredBy: tagDerivedFlags });
    }
    const version = options.version ??
        (options.versionFromPackage ? readPackageVersion(cwd, options.packageSearchBoundary) : undefined);
    const releaseTag = version ? findExistingTag(cwd, releaseTagCandidates(version)) : undefined;
    const previousTag = options.sincePreviousTag ? findPreviousTag(cwd, releaseTag) : undefined;
    const releaseTimestamp = releaseTag ? tryGitCommitTimestamp(cwd, releaseTag) : undefined;
    const fallbackDate = releaseTimestamp
        ? undefined
        : options.dateFromVersion
            ? calendarDateFromVersion(version)
            : options.dateFallback;
    return {
        version,
        date: releaseTimestamp ? formatLocalTimestampDate(releaseTimestamp) : fallbackDate,
        releaseTag,
        previousTag,
        since: options.since ?? (previousTag ? tryGitCommitTimestamp(cwd, previousTag) : undefined),
        until: options.until ?? (options.untilReleaseTag ? releaseTimestamp : undefined),
    };
}
/** Convert the fleet's calendar-version spelling into an ISO heading date.
 *
 * Accepts an optional `-N` same-day suffix, because that is what the release
 * workflow actually emits: a second release on one day is tagged
 * `v2026.8.24-2`. The suffix distinguishes releases, not days, so it is parsed
 * and discarded rather than rejected -- refusing it would make the generator
 * fail hard on exactly the day a package released twice.
 *
 * Invalid dates still fail closed: JavaScript's date constructor normalizes
 * values such as February 30, which would turn a typo into a different release
 * day. */
function calendarDateFromVersion(version) {
    const date = tryCalendarDateFromVersion(version);
    if (!date) {
        throw new Error(`--date-from-version requires a calendar version in YYYY.M.D form, optionally with a same-day -N suffix; received ${JSON.stringify(version ?? "")}`);
    }
    return date;
}
/** Resolve the same no-tag date without throwing for a non-calendar release. */
export function tryCalendarDateFromVersion(version) {
    const match = version?.trim().replace(/^v/i, "").match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d+))?$/);
    if (!match)
        return undefined;
    const [, yearText, monthText, dayText] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const candidate = new Date(Date.UTC(year, month - 1, day));
    if (candidate.getUTCFullYear() !== year
        || candidate.getUTCMonth() !== month - 1
        || candidate.getUTCDate() !== day) {
        return undefined;
    }
    return `${yearText}-${monthText.padStart(2, "0")}-${dayText.padStart(2, "0")}`;
}
/**
 * Turn a repo's release tags into contiguous, newest-first release windows.
 *
 * Each tagged window runs from the previous tag (exclusive, so a tag's own
 * commit is not claimed by both neighbours) to its own tag, and an open-ended
 * `Unreleased` window leads unless suppressed. A pending version with no tag
 * yet always leads regardless of its display timestamp, and its upper bound
 * remains open so the release being cut owns all work after the previous tag.
 * That pending window is the release-run shape; `pendingRelease: false`
 * suppresses it for callers where the untagged version is a placeholder
 * rather than a release being cut. The leading `Unreleased` window is
 * restored only when `includeUnreleased` is not `false`; with
 * `includeUnreleased: false` the result is an empty list, which
 * `createChangelog` honours as deliberate emptiness (no release sections to
 * render) rather than absent history, so the suppressed placeholder version
 * cannot reappear as a fabricated heading.
 *
 * The returned value remains an ordinary array for compatibility. When a
 * pending release was suppressed, a non-enumerable symbol carries that
 * identity on the array so direct composition with `createChangelog` cannot
 * discard the caller's intent. Callers that copy or serialize the windows
 * should use {@link resolveReleaseTagWindowResolution} and forward its explicit
 * `suppressedPendingRelease` field instead.
 */
export function resolveReleaseTagWindows(options = {}) {
    const resolution = resolveReleaseTagWindowResolution(options);
    if (resolution.suppressedPendingRelease) {
        Object.defineProperty(resolution.windows, SUPPRESSED_PENDING_RELEASE, {
            value: resolution.suppressedPendingRelease,
        });
    }
    return resolution.windows;
}
/**
 * Resolve a repository's release-tag windows together with the pending
 * release that `pendingRelease: false` suppressed from them.
 *
 * The window derivation is identical to {@link resolveReleaseTagWindows};
 * use this form when the caller also needs to know which declared releases
 * were deliberately orphaned by suppression. The CLI and extension forward
 * both fields into generation so an item declaring the suppressed version
 * lands under `Unreleased` instead of being relocated into an older real
 * release.
 */
export function resolveReleaseTagWindowResolution(options = {}) {
    const cwd = resolve(options.cwd ?? process.cwd());
    assertReleaseTagHistory({ cwd, requiredBy: ["--all-release-tags"] });
    const tags = listReleaseTags(cwd, options.tagPattern, options.includeOrphaned);
    const pending = resolvePendingReleaseTag(options, tags);
    // `pendingRelease: false` asserts no release is being cut, so an untagged
    // pendingVersion is a placeholder (a package version that has never been
    // released or tagged), not a release: its window is suppressed rather than
    // allowed to claim work or displace the `Unreleased` section. The flag stays
    // a no-op when no pending release would exist anyway (no version given, or
    // the version is already tagged), so healthy repos see no change.
    const suppressPending = options.pendingRelease === false && pending !== undefined;
    if (options.remoteVerification) {
        const current = suppressPending ? undefined : pending ?? tags[0];
        const packageRelease = options.remoteVerification.versionFromPackage && current
            && sameVersion(current.name, options.pendingVersion ?? "") && sameVersion(current.name, committedPackageVersion(cwd) ?? "")
            ? current : undefined;
        // The remote tag names HEAD, so the release ends there, as with a local tag.
        const tagAtHead = verifyRemoteReleaseTags(cwd, options.remoteVerification.remote ?? "origin", options.tagPattern, packageRelease);
        if (tagAtHead !== undefined && pending) {
            pending.name = tagAtHead;
            pending.timestamp = runGit(cwd, ["log", "-1", "--format=%cI", "HEAD"]);
            pending.tagged = true;
        }
    }
    const suppressedPendingRelease = suppressPending && pending ? pending.name : undefined;
    const orderedTags = pending && !suppressPending ? [pending, ...tags] : tags;
    if (pending?.tagged)
        orderedTags.sort(compareReleaseTags);
    if (orderedTags.length === 0) {
        if (suppressPending && options.includeUnreleased !== false) {
            // Zero tags and the pending release suppressed: nothing has ever been
            // released, so one open-ended Unreleased window owns all work rather
            // than letting the package version fabricate the very heading this
            // suppression exists to prevent.
            return { windows: [{ heading: "Unreleased" }], suppressedPendingRelease };
        }
        // Either the repository has no tag history at all (zero tags, no pending
        // release) or the caller suppressed the pending release AND asked for no
        // Unreleased window. Both use an empty list, while the suppression identity
        // distinguishes deliberate emptiness from absent history when the result
        // reaches `createChangelog`.
        return { windows: [], suppressedPendingRelease };
    }
    const windows = [];
    const leadingTag = orderedTags[0];
    if (options.includeUnreleased !== false && (!leadingTag.pending || leadingTag.tagged)) {
        windows.push({
            heading: "Unreleased",
            since: leadingTag.timestamp,
            sinceExclusive: true,
        });
    }
    for (let index = 0; index < orderedTags.length; index++) {
        const tag = orderedTags[index];
        const previous = orderedTags[index + 1];
        windows.push({
            heading: tag.timestamp
                ? `${formatTagVersion(tag.name)} - ${formatLocalTimestampDate(tag.timestamp)}`
                : formatTagVersion(tag.name),
            releaseTag: tag.name,
            ...(tag.pending ? { pending: true } : {}),
            ...(tag.tagged ? { revision: "HEAD" } : {}),
            since: previous?.timestamp,
            sinceExclusive: Boolean(previous),
            until: tag.pending && !tag.tagged ? undefined : tag.timestamp,
        });
    }
    return { windows, suppressedPendingRelease };
}
/**
 * Project a window resolution onto the generator's `releaseWindows` and
 * `suppressedPendingRelease` option fields, applying the CLI and extension
 * policy for empty resolutions.
 *
 * A non-empty window list is forwarded verbatim together with any suppressed
 * pending release. An empty list from this policy's callers means the
 * repository has no tag history at all (zero tags and no pending version to
 * suppress), which those surfaces spell as `undefined` so the generator
 * keeps its historical single-version fallback: a pre-first-release
 * repository still renders `## Unreleased` with its work rather than a
 * title-only changelog.
 *
 * An empty list is only that fallback when nothing was suppressed. A
 * resolution that is empty *because* a pending release was suppressed carries
 * `suppressedPendingRelease`, and that must be forwarded with the empty list
 * rather than collapsed to `{}`: collapsing it makes the generator read
 * deliberate suppression as absent history and restore the very placeholder
 * heading and items the caller suppressed.
 */
export function resolveGenerationReleaseWindows(resolution) {
    return resolution.windows.length > 0 || resolution.suppressedPendingRelease !== undefined
        ? {
            releaseWindows: resolution.windows,
            suppressedPendingRelease: resolution.suppressedPendingRelease,
        }
        : {};
}
/**
 * Synthesise a tag entry for a release being cut but not yet tagged.
 *
 * Returns `undefined` once any spelling of that version is already tagged, so
 * running before and after `git tag` yields the same windows rather than a
 * duplicated section.
 */
function resolvePendingReleaseTag(options, existingTags) {
    const version = options.pendingVersion?.trim();
    if (!version)
        return undefined;
    const candidates = releaseTagCandidates(version);
    const key = formatTagVersion(version).toLowerCase();
    if (existingTags.some((tag) => formatTagVersion(tag.name).toLowerCase() === key))
        return undefined;
    // Preserve the caller's version format: the first candidate is the verbatim
    // `v${version}`. Do not force calendar months/days to a zero-padded width —
    // downstream consumers (e.g. the pm-cli release pipeline) key off the
    // unpadded `YYYY.M.D` heading they passed in, so padding here would emit a
    // `2026.05.27` heading the caller never matches. A `v`-prefixed candidate is
    // guaranteed present by releaseTagCandidates.
    const canonical = candidates.find((candidate) => candidate.startsWith("v"));
    // A missing timestamp stays missing rather than consulting the wall clock.
    // Release surfaces supply an explicit date/timestamp; library callers that
    // provide only a pending version get a stable undated heading.
    const timestamp = options.pendingTimestamp ? normalizeTimestamp(options.pendingTimestamp) : "";
    return { name: canonical, timestamp, pending: true };
}
/** Read the nearest package.json's version within the optional inclusive
 * search boundary, throwing when absent or blank so a release never silently
 * generates an unversioned section. */
function readPackageVersion(cwd, stopBoundary) {
    const packageJsonPath = findPackageJson(cwd, stopBoundary);
    if (!packageJsonPath) {
        throw new Error("--release-version-from-package requires a package.json in the current directory or an ancestor");
    }
    const parsed = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    if (typeof parsed.version !== "string" || parsed.version.trim() === "") {
        throw new Error(`${packageJsonPath} does not contain a valid version field`);
    }
    return parsed.version;
}
/** Compare two version or tag spellings. */
function sameVersion(left, right) {
    return formatTagVersion(left).toLowerCase() === formatTagVersion(right).toLowerCase();
}
/** Read the package version that HEAD records, ignoring uncommitted edits. */
function committedPackageVersion(cwd) {
    const manifest = findPackageJson(cwd, undefined);
    const text = manifest && runGit(dirname(manifest), ["show", "HEAD:./package.json"]);
    return text ? JSON.parse(text).version : undefined;
}
/** Walk upward for the nearest package.json, so the command works from a
 * subdirectory of the package as well as its root. `start` is resolved
 * first, so a relative path cannot anchor the search to whatever directory
 * the process happens to run in (a relative TMPDIR is the concrete case).
 * The walk examines `stopBoundary` and every directory below it, then stops;
 * it defaults to the filesystem root of the resolved start so the historical
 * whole-tree search is unchanged for callers that pass no boundary. A
 * boundary that is not the start or one of its ancestors would never
 * terminate the walk, so it fails closed with a RangeError instead of
 * silently reading unrelated ancestor metadata. */
function findPackageJson(start, stopBoundary) {
    const resolvedStart = resolve(start);
    const stop = resolve(stopBoundary ?? parse(resolvedStart).root);
    let probe = resolvedStart;
    while (probe !== stop) {
        const parent = dirname(probe);
        if (parent === probe) {
            throw new RangeError(`--release-version-from-package search boundary ${stop} is not an ancestor of ${resolvedStart}`);
        }
        probe = parent;
    }
    let current = resolvedStart;
    while (true) {
        const candidate = join(current, "package.json");
        if (existsSync(candidate))
            return candidate;
        if (current === stop)
            return undefined;
        current = dirname(current);
    }
}
/** Resolve the first real tag spelling that can contribute to this checkout. */
function findExistingTag(cwd, candidates) {
    const later = listDescendantTagNames(cwd, candidates);
    for (const candidate of candidates) {
        if (later.has(candidate))
            continue;
        const result = runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/tags/${candidate}`]);
        if (result)
            return candidate;
    }
    return undefined;
}
/** Every tag spelling a version might legitimately have been tagged under,
 * canonical spelling first. */
function releaseTagCandidates(version) {
    // Normalize away a leading `v` so callers may pass either `2026.5.27` or
    // `v2026.5.27` without producing a malformed `vv...` candidate. The first
    // candidate is the canonical (caller-formatted) tag; padded variants are
    // appended only so we can still resolve legacy zero-padded tags.
    const trimmed = version.trim().replace(/^v/i, "");
    const candidates = [`v${trimmed}`, trimmed];
    const calendar = trimmed.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})(-.+)?$/);
    if (calendar) {
        const [, year, month, day, suffix = ""] = calendar;
        const padded = `${year}.${month.padStart(2, "0")}.${day.padStart(2, "0")}${suffix}`;
        candidates.push(`v${padded}`, padded);
    }
    // Uppercase `V` spellings resolve last, so an exact lowercase tag keeps priority
    // and single-release mode bounds `--until` the same way all-tags mode does.
    for (const candidate of [...candidates])
        if (candidate.startsWith("v"))
            candidates.push(`V${candidate.slice(1)}`);
    return Array.from(new Set(candidates));
}
function findPreviousTag(cwd, releaseTag) {
    const ref = releaseTag ? `refs/tags/${releaseTag}^` : "HEAD";
    return runGit(cwd, ["describe", "--tags", "--abbrev=0", ref]);
}
/** List tags that point strictly past HEAD using the release listing's name format. */
function listDescendantTagNames(cwd, patterns) {
    const output = runGit(cwd, ["tag", "--list", "--no-column", "--contains", "HEAD", "--no-merged", "HEAD", "--format=%(refname:lstrip=2)", "--", ...patterns]);
    return new Set(output ? output.split("\n") : []);
}
/** Read matching release tags with their commit timestamps, newest first.
 * Annotated tags are dated by the commit they point at rather than by when the
 * tag object was written, so a retagged release keeps its original date.
 * Orphan recovery adds diverged tags, then drops descendant releases so a
 * later publication cannot become this checkout's leading window. */
export function listReleaseTags(cwd, pattern, includeOrphaned = false) {
    const tagPattern = pattern ?? "*";
    // column.tag would otherwise join several tags on one line even with --format.
    const args = ["tag", "--list", "--no-column", tagPattern];
    // Default to reachable tags only. When includeOrphaned is set the `--merged
    // HEAD` filter is dropped so tags orphaned by rebases/history rewrites are
    // still discovered. Descendant tags are removed afterwards: they contain
    // HEAD, so they are later releases, not orphans.
    if (!includeOrphaned)
        args.push("--merged", "HEAD");
    args.push("--format=%(refname:lstrip=2)%09%(*committerdate:iso-strict)%09%(committerdate:iso-strict)");
    const output = runGit(cwd, args);
    if (!output)
        return [];
    const later = includeOrphaned ? listDescendantTagNames(cwd, [tagPattern]) : new Set();
    const tags = output
        .split("\n")
        .map(parseTagLine)
        .filter((tag) => Boolean(tag))
        .filter((tag) => !later.has(tag.name))
        .filter((tag) => admitsReleaseTagName(tag.name, pattern))
        .sort(compareReleaseTags);
    const seen = new Set();
    return tags.filter((tag) => {
        const key = formatTagVersion(tag.name).toLowerCase();
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
}
/** Admit the legacy release-shaped names unless Git has applied an explicit glob. */
function admitsReleaseTagName(name, pattern) {
    return pattern !== undefined || /^v/i.test(name) || /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(name);
}
/** Bound diagnostic samples independently of the size of the advertised tag set. */
function sampleReleaseTagNames(names) {
    const sample = names.slice(0, 10).join(", ");
    return names.length > 10 ? `${sample}, and ${names.length - 10} more` : sample;
}
/** Stable discriminator for a confirmed difference from the configured remote. */
export const RELEASE_TAGS_STALE = "release_tags_stale";
/** A verified mismatch blocks generation before any release window is built. */
export class StaleReleaseTagsError extends Error {
    /** Stable exit discriminator for automated consumers. */
    code = RELEASE_TAGS_STALE;
    /** Explicit refresh the caller can run without changing verification policy. */
    remedy;
    /** Format the refusal and any advisory alongside an executable refresh command. */
    constructor(remote, differences, unclassified, advisory) {
        const mismatch = `Local release tags are stale against the configured remote: ${sampleReleaseTagNames(differences)}.`;
        const race = unclassified ? " If a release was published after checkout, retry from a full checkout with the refreshed history." : "";
        super(`${mismatch}${race}${advisory ? ` ${advisory}` : ""}`);
        this.name = "StaleReleaseTagsError";
        const remoteArg = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(remote) ? remote : `-- '${remote.replaceAll("'", "'\\''")}'`;
        this.remedy = `git fetch --tags --force ${remoteArg}`;
    }
}
/** Decode Git's direct and peeled tag refs, preferring the target over the annotation. */
function tagTargets(output) {
    const prefix = "refs/tags/";
    const direct = new Map();
    const peeled = new Map();
    for (const line of output.split(/\r?\n/).filter(Boolean)) {
        // show-ref uses a space, ls-remote uses a tab. Ref names contain neither.
        const [oid, ref] = line.split(/[ \t]/, 2);
        const isPeeled = ref.endsWith("^{}");
        const name = ref.slice(prefix.length, isPeeled ? -3 : undefined);
        (isPeeled ? peeled : direct).set(name, oid);
    }
    for (const [name, oid] of direct)
        direct.set(name, peeled.get(name) ?? oid);
    return direct;
}
/** Apply the same non-interactive transport deadline to listing and object fetching. */
function runRemoteTagProbe(cwd, args, env) {
    return spawnSync(process.execPath, ["--input-type=module", "-e", REMOTE_TAG_PROBE, "--", "-c", "credential.interactive=false", ...args], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true,
        timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 + 4096,
    });
}
/** Test missing tag targets against HEAD, obtaining only unavailable objects from the remote. */
function classifyMissingTagTargets(cwd, remote, targets, env) {
    const head = runGit(cwd, ["rev-parse", "--verify", "HEAD"]) ?? "HEAD";
    // Do not initiate implicit, unbounded promisor fetches during local inspection.
    const localEnv = { ...env, GIT_NO_LAZY_FETCH: "1" };
    const missing = new Set([...targets].filter((target) => !runGit(cwd, ["cat-file", "-t", target], localEnv)));
    // A depth-one fetch would discard the parent links needed to prove descent.
    // Empty refmap and explicit options override configured tracking, prune and maintenance behavior.
    let fetched = false;
    if (missing.size > 0) {
        const fetch = runRemoteTagProbe(cwd, ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=",
            "--no-prune", "--no-prune-tags", "--no-auto-maintenance", "--no-write-commit-graph",
            "--no-recurse-submodules", "--no-update-shallow", "--", remote, ...missing], localEnv);
        fetched = fetch.status === 0;
    }
    const ancestry = new Map();
    for (const target of targets) {
        if (target === head)
            ancestry.set(target, "head");
        else if (missing.has(target) && !fetched)
            ancestry.set(target, "unknown");
        else {
            const { status } = spawnSync("git", ["merge-base", "--is-ancestor", head, target], {
                cwd, env: localEnv, stdio: "ignore", windowsHide: true,
            });
            ancestry.set(target, status === 0 ? "descendant" : status === 1 ? "other" : "unknown");
        }
    }
    return ancestry;
}
/** Compare raw ref names before reachability, alias folding or window limits hide them.
 * Returns the remote name of the package release when its tag is only missing locally. */
function verifyRemoteReleaseTags(cwd, remote, pattern, packageRelease) {
    if (!runGit(cwd, ["remote", "get-url", "--", remote])) {
        console.error("Warning: Release tag set was not verified because the selected remote is not configured.");
        return undefined;
    }
    // Ask Git to apply a user-supplied glob to the tag ref and its peeled variant.
    const patterns = pattern === undefined ? [] : [`refs/tags/${pattern}`, `refs/tags/${pattern}^{}`];
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const sshCommand = env.GIT_SSH_COMMAND ?? runGit(cwd, ["config", "--get", "core.sshCommand"]);
    // Git prefers GIT_SSH_COMMAND over GIT_SSH. When a wrapper is selected,
    // leave its SSH options to the wrapper and use the preflight timeout.
    if (sshCommand !== undefined || env.GIT_SSH === undefined) {
        env.GIT_SSH_COMMAND = `${sshCommand ?? "ssh"} -o BatchMode=yes`;
    }
    const listed = runRemoteTagProbe(cwd, ["ls-remote", "--tags", "--", remote, ...patterns], env);
    if (listed.error || listed.status !== 0) {
        // Git's stderr can contain URLs or credential-helper diagnostics. Never relay it.
        const detail = !listed.error && listed.status === REMOTE_TAG_WATCHDOG_STATUS ? remoteTagProbeDiagnostic(listed.stdout) : "";
        console.error(`Warning: Release tag set was not verified because Git could not read tags from the selected remote.${detail}`);
        return undefined;
    }
    const localRefs = spawnSync("git", ["show-ref", "--tags", "--dereference"], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    // show-ref returns 1 for an empty tag set. Other failures cannot establish
    // that a tag is missing, even if the remote listing itself succeeded.
    if (localRefs.error || (localRefs.status !== 0 && localRefs.status !== 1)) {
        console.error("Warning: Release tag set was not verified because Git could not read local tags.");
        return undefined;
    }
    const local = tagTargets(localRefs.stdout);
    const mismatches = [...tagTargets(listed.stdout)]
        .filter(([name, target]) => admitsReleaseTagName(name, pattern) && local.get(name) !== target);
    const missingTargets = new Set(mismatches.filter(([name]) => !local.has(name)).map(([, target]) => target));
    const ancestry = missingTargets.size > 0 ? classifyMissingTagTargets(cwd, remote, missingTargets, env) : new Map();
    const differences = [];
    const descendants = [];
    let unclassified = false;
    const releaseAtHead = [];
    for (const [name, target] of mismatches) {
        const label = name.length > 128 ? `${name.slice(0, 128)}…` : name;
        // The existing local target of a moved tag can still affect this checkout.
        if (local.has(name))
            differences.push(`${label} (different target)`);
        else if (ancestry.get(target) === "head" && packageRelease
            && sameVersion(name, packageRelease.name)
            && (packageRelease.pending || local.get(packageRelease.name) === target))
            releaseAtHead.push(name);
        else if (ancestry.get(target) === "descendant")
            descendants.push(label);
        else {
            const unknown = ancestry.get(target) === "unknown";
            if (unknown)
                unclassified = true;
            differences.push(`${label} (${unknown ? "missing; target ancestry could not be verified" : "missing"})`);
        }
    }
    const advisory = descendants.length > 0
        ? `Ignored remote release tags published after this checkout: ${sampleReleaseTagNames(descendants)}.`
        : "";
    if (differences.length > 0)
        throw new StaleReleaseTagsError(remote, differences, unclassified, advisory);
    if (advisory)
        console.error(`Warning: ${advisory}`);
    // Several spellings can name HEAD. Prefer the one that local tags would yield.
    return releaseAtHead.sort(compareSameInstantTagNames)[0];
}
/**
 * Total deterministic comparator for ReleaseTag pairs. Contract:
 *  1. Valid parsed timestamps sort in descending order (newest first).
 *  2. A tag with a valid (parseable) timestamp sorts before one with an invalid
 *     unparseable timestamp, regardless of name.
 *  3. Equal or invalid timestamps use the same alias-normalized name key.
 *     Calendar releases group by date, then numbered successors (descending),
 *     the base release, and other suffixes (ascending). Raw spelling only
 *     breaks ties within a normalized identity.
 *
 * This replaces bare `Date.parse(a) - Date.parse(b)` which returns `NaN` when
 * either timestamp is unparseable — and `Array.sort(NaN)` is non-deterministic
 * (the spec says the sort order is implementation-defined when the comparator
 * does not return a total order).
 */
export function compareReleaseTags(a, b) {
    const aTime = Date.parse(a.timestamp);
    const bTime = Date.parse(b.timestamp);
    const aValid = !Number.isNaN(aTime);
    const bValid = !Number.isNaN(bTime);
    if (aValid && bValid) {
        // Both parse → newest first (descending)
        const diff = bTime - aTime;
        if (diff !== 0)
            return diff;
        // Same instant: a same-day successor must precede its base release.
        return compareSameInstantTagNames(a.name, b.name);
    }
    if (aValid !== bValid) {
        // One valid, one invalid → valid before invalid
        return aValid ? -1 : 1;
    }
    // Neither parses → the same alias-invariant total order.
    return compareSameInstantTagNames(a.name, b.name);
}
/** Derive a key independently of the other tag, so every alias stays in one group. */
function tagOrderKey(tag) {
    const identity = formatTagVersion(tag).toLowerCase();
    const calendar = identity.match(/^(\d{4}\.\d{1,2}\.\d{1,2})(?:-(.+))?$/);
    if (!calendar)
        return { group: identity, phase: 0, counter: 0n, identity };
    const suffix = calendar[2];
    const numbered = suffix !== undefined && /^\d+$/.test(suffix);
    return {
        group: `v${calendar[1]}`,
        phase: numbered ? 0 : suffix === undefined ? 1 : 2,
        counter: numbered ? BigInt(suffix) : 0n,
        identity,
    };
}
/** Compare one lexicographic tuple for all pairs; spelling cannot reorder other releases. */
function compareSameInstantTagNames(a, b) {
    const left = tagOrderKey(a);
    const right = tagOrderKey(b);
    const group = compareTagNames(left.group, right.group);
    if (group !== 0)
        return group;
    if (left.phase !== right.phase)
        return left.phase - right.phase;
    if (left.counter !== right.counter)
        return left.counter > right.counter ? -1 : 1;
    const identity = compareTagNames(left.identity, right.identity);
    if (identity !== 0)
        return identity;
    // Case aliases of one release: the all-lowercase spelling wins whenever it exists, so publishing an
    // uppercase alias later (V…, -RC.1) never changes the rendered heading of an unchanged changelog.
    const lowered = Number(a !== a.toLowerCase()) - Number(b !== b.toLowerCase());
    if (lowered !== 0)
        return lowered;
    return compareTagNames(a, b);
}
function compareTagNames(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
/** Parse one `git tag --format` row, preferring the peeled (annotated) date and
 * dropping rows missing a name or any timestamp. */
export function parseTagLine(line) {
    const [name, peeledCommitterDate, directCommitterDate] = line.split("\t");
    const tagName = name?.trim();
    const rawTimestamp = (peeledCommitterDate || directCommitterDate)?.trim();
    if (!tagName || !rawTimestamp)
        return undefined;
    // Canonicalize the offset of UTC-equivalent timestamps to ISO `Z` form so the
    // exported `since`/`until` window strings are stable across git versions:
    // older git emits `...T12:00:00Z` from `%(committerdate:iso-strict)` while
    // git >= ~2.42 emits `...T12:00:00+00:00`. Only UTC-equivalent offsets (`Z`,
    // `+00:00`, `-00:00`) are rewritten -- they denote the same instant and the
    // same UTC date, so the heading date (`formatLocalTimestampDate` reads the
    // date prefix of this string) is unaffected. Non-zero offsets are preserved
    // verbatim so a tag's heading keeps reflecting its original (committer-local)
    // date instead of being shifted to UTC. Downstream `filterItemsByTime` parses
    // via `Date.parse` (offset-agnostic), so selection is unaffected either way.
    const timestamp = canonicalizeUtcOffset(rawTimestamp);
    return { name: tagName, timestamp };
}
function tryGitCommitTimestamp(cwd, ref) {
    return runGit(cwd, ["log", "-1", "--format=%cI", `refs/tags/${ref}`]);
}
/** Run a git command and return trimmed stdout, or `undefined` on any failure
 * or empty output. Failing soft is deliberate: every caller has a defined
 * behaviour for "git could not answer", including not being a repository. */
function runGit(cwd, args, env = process.env) {
    try {
        const output = execFileSync("git", args, {
            cwd, env,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return output || undefined;
    }
    catch {
        return undefined;
    }
}
/** Render a tag name as the version shown in a release heading. */
function formatTagVersion(tag) {
    // Strip the leading `v` and normalize away zero-padding on calendar
    // (`YYYY.M.D[-N]`) versions so a padded git tag like `v2026.06.13` renders
    // the same unpadded `2026.6.13` heading that a pending release emits before
    // the tag exists and that the pm-cli release pipeline keys off. Without this
    // the release heading flips from `2026.6.13` to `2026.06.13` the moment the
    // padded tag is pushed, so the committed CHANGELOG mismatches every later
    // regeneration and `changelog:check` fails fleet-wide (issue #41).
    // Non-calendar tags (semver `1.2.3`, etc.) are left untouched.
    const trimmed = tag.replace(/^v/i, "");
    const calendar = trimmed.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})(-.+)?$/);
    if (!calendar)
        return trimmed;
    const [, year, month, day, suffix = ""] = calendar;
    return `${year}.${Number(month)}.${Number(day)}${suffix}`;
}
/** Render an arbitrary timestamp as a UTC `YYYY-MM-DD` date, falling back to
 * the first ten characters when the value is not a parseable date so a heading
 * never becomes `Invalid Date`. Exported for direct testing because the
 * fallback is the one path real git-tag output never exercises.
 *
 * @param timestamp - A timestamp string, parseable or not.
 * @returns A `YYYY-MM-DD` date string.
 */
export function formatDate(timestamp) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime()))
        return Array.from(normalizeUnicodeText(timestamp)).slice(0, 10).join("");
    return date.toISOString().slice(0, 10);
}
/** Render a release-tag timestamp as the heading date, preferring the literal
 * leading `YYYY-MM-DD` so a commit's local date (not its UTC instant) heads the
 * release, and falling back to {@link formatDate} when no date prefix is present.
 * Exported for direct testing because the fallback is unreachable through git's
 * `iso-strict` output.
 *
 * @param timestamp - The timestamp string a release tag carries.
 * @returns A `YYYY-MM-DD` heading date.
 */
export function formatLocalTimestampDate(timestamp) {
    const match = timestamp.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s]|$)/);
    if (match)
        return match[1];
    return formatDate(timestamp);
}
/** Format an explicit timestamp the same way a prepared release window does. */
export function formatPendingReleaseHeadingDate(timestamp) {
    return formatLocalTimestampDate(normalizeTimestamp(timestamp));
}
function normalizeTimestamp(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime()))
        return value;
    return date.toISOString();
}
// UTC-equivalent offset suffixes emitted by git's `%(committerdate:iso-strict)`
// (and by `iso8601`/RFC-3339 in general). All denote the same instant; only the
// textual form differs across git versions, which is the root cause of audit
// finding F2 (fragile test). Used by `canonicalizeUtcOffset`.
const UTC_OFFSET_SUFFIXES = ["Z", "+00:00", "+0000", "-00:00", "-0000"];
/**
 * Rewrite a UTC-equivalent timestamp to the canonical ISO `Z` form without
 * altering its instant or its UTC date.
 *
 * Non-UTC offsets and unparseable strings are returned verbatim so callers that
 * depend on the local date prefix (such as `formatLocalTimestampDate`) are
 * unaffected. Intentionally narrower than `normalizeTimestamp`, which always
 * converts to UTC and would therefore shift a tag's heading date.
 */
export function canonicalizeUtcOffset(value) {
    const trimmed = value.trim();
    const offset = extractOffset(trimmed);
    if (offset === null)
        return value; // no offset / not ISO-strict → leave as-is
    if (!UTC_OFFSET_SUFFIXES.includes(offset))
        return value; // non-UTC → preserve local date
    const withoutOffset = trimmed.slice(0, trimmed.length - offset.length);
    const parsed = new Date(`${withoutOffset}Z`);
    if (Number.isNaN(parsed.getTime()))
        return value;
    return parsed.toISOString();
}
/**
 * Extract the trailing timezone offset of an ISO-8601 / RFC-3339 timestamp:
 * `Z`, `±HH:MM`, or `±HHMM`. Returns `null` when no offset is present (the
 * timestamp is "local" or naively formatted) so the caller can avoid guessing.
 *
 * @param value - A timestamp string that may carry a trailing offset.
 * @returns The offset text (`Z` or `±HH:MM`/`±HHMM`), or `null` when none.
 */
export function extractOffset(value) {
    if (value.endsWith("Z"))
        return "Z";
    const match = value.match(/[+-]\d{2}:?\d{2}$/);
    return match ? match[0] : null;
}
/** Normalize tag aliases and numeric padding for release identity comparisons. */
export function normalizeReleaseKey(value) {
    const base = value.trim().replace(/^v/i, "").toLowerCase();
    if (!base)
        return "";
    return base
        .split(".")
        .map((segment) => segment.replace(/^0+(\d)/, "$1"))
        .join(".");
}
//# sourceMappingURL=release-context.js.map