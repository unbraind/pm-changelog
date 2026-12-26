import { withTeardown } from "./teardown.ts";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { getHistoryPath, parseItemDocument, readHistorySnapshot, readSettingsWithMetadata, SETTINGS_DEFAULTS, type HistoryEntry } from "@unbrained/pm-cli/sdk";

import { defaultDoneStatuses, isDoneStatus, isNonChangeClosure, normalizeChangelogStatus } from "./closure-policy.ts";
import { destinationReleaseMembership, firstParentTags, getStringField, getSuppressedPendingRelease, gitLines, normalizeReleaseKey, publishedChangelogItems, releaseWindowPins, shortTag, sourceReleaseSections, timestampAtOrBeforeTag, toSecond } from "./generator.ts";
import type { StandingCloseNote } from "./generator.ts";
import { resolveReleaseTagWindows } from "./release-context.ts";
import type { GenerateChangelogOptions, PmItem, WriteChangelogOptions } from "./types.ts";

/** A close whose clocks do not settle on their own when it reached the release branch. */
interface LateClose {
  item: PmItem;
  transition: HistoryEntry;
  reopened: boolean;
  publishedAt: number | undefined;
  hasDraftNote: boolean;
  /** Set when the tracker clock already puts the close after its cut. */
  timestamp: string | undefined;
  /** The cut Git is asked about, when its answer can still move the close. */
  cut: { tag: string; time: number } | undefined;
}

/** Map values with a bounded number of calls under way, keeping their order. */
async function mapConcurrently<Value, Result>(values: readonly Value[], map: (value: Value) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  const queue = values.entries();
  /** Take the next value until none is left. */
  const work = async (): Promise<void> => { for (const [index, value] of queue) results[index] = await map(value); };
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, work));
  return results;
}

/** A committed note must be standing in the writer's baseline under the same release.
 * A note that names another record of the same issue is no evidence for this one. */
function committedStandingClose(notes: readonly StandingCloseNote[], reopened?: boolean): StandingCloseNote | undefined {
  if (reopened) return undefined;
  const own = notes.filter(note => !note.shared);
  const baseline = new Set(own.filter(note => note.placement).map(note => note.sectionKey));
  return own.find(note => note.provenance === "committed"
    && note.sectionKey !== undefined && baseline.has(note.sectionKey));
}

/** A dated occurrence must fit both the publication cut and the release window. */
function noteCoversCompletion(note: StandingCloseNote, completion: number): boolean {
  return timestampAtOrBeforeTag(completion, Math.min(note.time, note.windowTime ?? Infinity));
}

/** Keep a committed first-close note that stands in the merge baseline. Its
 * release date can predate a subsequent committed correction. For other
 * placements a pin precedes occurrence-matched history, then ordinary Git or
 * tracker placement and a destination note for a still-unplaced late close.
 * A draft is never evidence for overriding a pin. */
export function selectClosePlacement(evidence: { pin?: string; completion: number; late: boolean; reopened?: boolean;
  notes: readonly (StandingCloseNote & { containsClose: boolean; taggedClose?: boolean })[] }): { heading?: string | null; published: boolean } {
  const eligible = evidence.notes.filter(note => note.containsClose && (note.taggedClose || noteCoversCompletion(note, evidence.completion)));
  const history = eligible.filter(note => note.provenance === "tag" || note.provenance === "committed")
    .sort((a, b) => b.time - a.time || Number(b.provenance === "tag") - Number(a.provenance === "tag"));
  const publishedSection = history.find(note => note.heading !== null);
  const retained = eligible.find(note => note.provenance === "destination" && note.placement
    && (evidence.late || note.heading === null));
  const standing = committedStandingClose(evidence.notes.filter(note => note.containsClose), evidence.reopened);
  if (standing) return { heading: (publishedSection ?? (evidence.pin === undefined ? retained : undefined) ?? standing).heading, published: true };
  return { heading: evidence.pin ?? (publishedSection ?? retained)?.heading, published: Boolean(history.length || retained) };
}

/** Require a tagged reclose to contain the landing, even when commit dates coincide. */
function containsClose(pmRoot: string, cutoff: number, landing: { time: number; commit?: string }, tags?: ReadonlySet<string>): boolean {
  return landing.commit && tags
    ? landing.time <= cutoff && [...tags].some(tag => spawnSync("git", [
      "merge-base", "--is-ancestor", landing.commit!, `refs/tags/${tag}`,
    ], { cwd: pmRoot, stdio: "ignore" }).status === 0)
    : landing.time < cutoff || (landing.commit === undefined && landing.time === cutoff);
}

/** Read the transition that actually recorded each backdated completion. A
 * comment, repair note or later import that leaves status unchanged is not a
 * new close. This read needs a tracker, not a Git repository. */
export async function resolveLateRecordedClosures(
  options: WriteChangelogOptions, pmRoot: string, destination?: string, destinationClosures?: Map<PmItem, string | null>,
): Promise<ReadonlyMap<PmItem, string>> {
  // For a single release, look only at tags up to the actual preceding tag.
  // An explicit --since filters the result; it is not a published boundary.
  const windows = options.releaseWindows ?? (options.dependencySinceRef && options.gitCwd && options.since
    ? resolveReleaseTagWindows({ cwd: options.gitCwd, includeUnreleased: false }) : []);
  const prior = options.dependencySinceRef && windows.find(window => window.releaseTag === options.dependencySinceRef);
  const priorTag = toSecond(Date.parse((prior && prior.until) || ""));
  const initialPublication = publishedChangelogItems(options, windows, false, undefined, { destination });
  const { items: published, destinationItems, newestDate } = initialPublication;
  // Keep the timestamp fallback for orphaned cuts. A reachable tag on a
  // merged side branch cannot set the cutoff or anchor a first-parent search.
  const tagged = windows.some(window => !window.pending && window.releaseTag && !window.trackerMilestone);
  const windowedPrepend = tagged && options.mode === "prepend" && Boolean(options.releaseWindows?.length);
  // The number of commits that follow each tag on the release line.
  const releaseLine = new Map(tagged ? firstParentTags(pmRoot).flatMap((tags, distance) => tags.map(tag => [tag, distance] as const)) : []);
  const mergedTags = new Set(tagged
    ? gitLines(pmRoot, ["tag", "--list", "--no-column", "--merged", "HEAD", "--format=%(refname:lstrip=2)"]) : []);
  const boundaries = windows.filter(window => !window.pending && (!window.releaseTag || window.trackerMilestone
    || releaseLine.has(shortTag(window.releaseTag)) || !mergedTags.has(shortTag(window.releaseTag))))
    .map(window => ({ time: toSecond(Date.parse(window.until ?? "")), window }))
    .filter(({ time }) => Number.isFinite(time) && (!Number.isFinite(priorTag) || time <= priorTag))
    .sort((left, right) => left.time - right.time);
  const fallback = toSecond(Date.parse(options.since ?? newestDate ?? ""));
  const declaredBoundaries = new Map(boundaries.flatMap(boundary => {
    const tag = boundary.window.releaseTag;
    return tag ? [[normalizeReleaseKey(tag), boundary] as const] : [];
  }));
  const recorded = new Map<PmItem, string>();
  const normalDrafts = new Set<PmItem>();
  const reopenLandings = new Map<PmItem, { time: number; commit?: string }>();
  const doneStatuses = new Set(defaultDoneStatuses(options));
  const closes: LateClose[] = [];
  for (const item of options.items) {
    if (!item.id || !isDoneStatus(item, options)) continue;
    const completionTime = Date.parse(String(item.completed_at ?? item.closed_at));
    const completion = toSecond(completionTime);
    const external = toSecond(Date.parse(item.closed_at ?? ""));
    const declared = declaredBoundaries.get(normalizeReleaseKey(getStringField(item, "release") ?? ""));
    const boundary = declared ?? boundaries.find(({ time }) => completion <= time);
    const clockBoundary = boundaries.find(({ time }) => external <= time);
    const hasDraftNote = destinationItems.has(item);
    const clockCutoff = clockBoundary?.time ?? (hasDraftNote ? boundary?.time : undefined)
      ?? (boundaries.length === 0 && external <= fallback ? fallback : Infinity);
    const cutoff = Math.max(clockCutoff, declared?.time ?? -Infinity);
    if (!boundary && !Number.isFinite(cutoff) && !hasDraftNote) continue;
    const membership = options.releaseMembership?.get(item.id);
    if (membership && options.releaseWindows?.some(window => window.heading === membership && window.trackerMilestone)) continue;
    const historyPath = getHistoryPath(pmRoot, item.id);
    const { entries } = await readHistorySnapshot(historyPath, item.id);
    let done = false;
    let reopened = false;
    let transition: HistoryEntry | undefined;
    for (const entry of entries) {
      for (const patch of entry.patch) {
        if (patch.path !== "/metadata/status") continue;
        const nextDone = doneStatuses.has(normalizeChangelogStatus(patch.value, options));
        // Restoring a saved closed state replays an earlier occurrence. It is
        // not a newly recorded close, even after an intervening reopen.
        if (recordsClose(entry, done, nextDone)) {
          reopened ||= transition !== undefined;
          transition = entry;
        }
        done = nextDone;
      }
    }
    if (!done || !transition) continue;
    const publishedAt = published.get(item);
    const closeTime = toSecond(Date.parse(transition.ts));
    // Keep the existing closure-clock rule for deliberately backfilled records
    // whose completed_at and closed_at fall in different release windows.
    const timestamp = closeTime > cutoff ? transition.ts : undefined;
    let cut: LateClose["cut"];
    // A cut-matched standing first close already has stronger placement than a
    // Git landing search could supply. The final resolver still ranks its notes.
    const standing = committedStandingClose(initialPublication.standing.get(item) ?? [], reopened);
    if (timestamp === undefined && !(standing && noteCoversCompletion(standing, completionTime))
      && boundary?.window.releaseTag && !boundary.window.trackerMilestone
      && (closeTime <= boundary.time || (!clockBoundary && declared === boundary
        && completion <= boundary.time && external > boundary.time))) {
      // For split clocks, verify that the event actually missed the latest
      // reachable cut. A backdated Git commit can already contain the close
      // even when the tracker clock puts it after every tag.
      const reachable = closeTime > boundary.time
        ? boundaries.filter(({ window }) => releaseLine.has(shortTag(window.releaseTag ?? ""))).at(-1)
        : releaseLine.has(shortTag(boundary.window.releaseTag)) ? boundary : boundaries.find(
          ({ window, time }) => boundary.time <= time && releaseLine.has(shortTag(window.releaseTag ?? "")),
        );
      if (reachable) cut = { tag: reachable.window.releaseTag!, time: reachable.time };
    }
    closes.push({ item, transition, reopened, publishedAt, hasDraftNote, timestamp, cut });
  }
  const landings = await findCloseLandings(pmRoot, closes.map(({ item, transition, reopened, cut }) => cut
    && { historyPath: getHistoryPath(pmRoot, item.id!), tag: cut.tag, distance: releaseLine.get(shortTag(cut.tag))!, event: transition, reopened }));
  for (const [index, { item, transition, reopened, publishedAt, hasDraftNote, cut, ...close }] of closes.entries()) {
    const landing = landings[index];
    const landedAt = landing ?? { time: Date.parse(transition.ts) };
    const timestamp = landing ? new Date(Math.max(landing.time, (cut!.time + 1) * 1000)).toISOString() : close.timestamp;
    if (timestamp === undefined) {
      if (hasDraftNote) {
        normalDrafts.add(item);
        if (reopened) reopenLandings.set(item, landedAt);
      }
      continue;
    }
    // Non-prepend callers use the historical cutoff without replanning an
    // explicit local history file whose release sections are already standing.
    if (!windowedPrepend && !hasDraftNote && publishedAt !== undefined
      && (!reopened || Date.parse(timestamp) <= publishedAt)) continue;
    recorded.set(item, timestamp);
    if (reopened) reopenLandings.set(item, landedAt);
  }
  if (!recorded.size && !normalDrafts.size) return recorded;
  const publication = options.changelogPath ? options : { ...options, lateRecordedClosures: recorded };
  const verified = options.gitCwd && tagged
    ? publishedChangelogItems(publication, windows, true, new Set(reopenLandings.keys()), { destination })
    : initialPublication;
  const pins = releaseWindowPins(windows, getSuppressedPendingRelease(options));
  for (const item of [...recorded.keys(), ...normalDrafts]) {
    const late = recorded.has(item);
    const cutoff = verified.items.get(item);
    const landing = reopenLandings.get(item);
    const inUntagged = landing !== undefined && landing.time === verified.untaggedOrigins.get(item);
    const pin = pins.get(normalizeReleaseKey(getStringField(item, "release") ?? ""));
    const notes = (verified.standing.get(item) ?? []).map(note => ({ ...note, containsClose: landing === undefined
      || (note.provenance === "destination" ? note.heading === null && note.origin === landing.time
        : containsClose(pmRoot, note.time, landing, note.tag ? new Set([note.tag]) : undefined)) }));
    const placement = selectClosePlacement({ pin, late, reopened: landing !== undefined,
      completion: Date.parse(String(item.completed_at ?? item.closed_at)), notes });
    // Single-release exports and unscoped SDK writes already verify their own merge baselines.
    const publishedByWriter = !windowedPrepend && late && cutoff !== undefined
      && (landing === undefined || containsClose(pmRoot, cutoff, landing, verified.cutTags.get(item)) || inUntagged);
    if (placement.published || publishedByWriter) {
      recorded.delete(item);
      if (placement.heading !== undefined && verified.destinationItems.has(item)) destinationClosures?.set(item, placement.heading);
    }
  }
  return recorded;
}

/** A close whose arrival on the release branch is wanted, counted from a tag on that branch. */
export interface LandingSearch {
  historyPath: string;
  tag: string;
  /** Commits that follow the tag on the release line. */
  distance: number;
  event: HistoryEntry;
  reopened: boolean;
}

/** The first-parent commit that brought a close, with its commit time. */
export interface CloseLanding {
  time: number;
  commit: string;
}

/** The mark that a close leaves on its history line, in a syntax Git and
 * JavaScript share. A first close has its event's hash. A reclose has the
 * status event at its timestamp, so redaction of earlier history cannot redate it. */
function closeMark({ event, reopened }: Pick<LandingSearch, "event" | "reopened">): string {
  if (reopened) return `"ts"[ \t]*:[ \t]*${JSON.stringify(event.ts).replace(/[.+]/gu, "[$&]")}[^\n]*"/metadata/status"`;
  return event.record_hash !== undefined
    ? `"record_hash"[ \t]*:[ \t]*"${event.record_hash}"`
    : `"after_hash"[ \t]*:[ \t]*"${event.after_hash}"`;
}

/** Search the first-parent history of a single file. A lookup Git refuses leaves the close to its clocks. */
export async function findCloseLanding(pmRoot: string, search: LandingSearch): Promise<CloseLanding | undefined> {
  const pickaxe = search.reopened ? ["--pickaxe-regex", `-S${closeMark(search)}`] : [`-G${closeMark(search)}`];
  const landed = await new Promise<string>((done) => {
    execFile("git", ["log", "--first-parent", "--ancestry-path", "--reverse", "--format=%H %ct",
      "--no-ext-diff", "--no-textconv", ...pickaxe, `${search.tag}..HEAD`, "--", relative(pmRoot, search.historyPath)], {
      cwd: pmRoot, encoding: "utf8",
    }, (error, stdout) => done(error ? "" : stdout));
  });
  const [firstCommit] = landed.trim().split("\n", 1);
  if (!firstCommit) return undefined;
  const [commit, timestamp] = firstCommit.split(" ");
  return { time: Number(timestamp) * 1000, commit: commit! };
}

/** Pass the output lines of a Git command to a reader until it returns true.
 * Resolves to false when Git ended early for a reason of its own. */
export async function readGitLines(cwd: string, args: readonly string[], read: (line: string) => boolean): Promise<boolean> {
  const git = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
  const closed = new Promise<boolean>((done) => {
    git.on("error", () => done(false));
    git.on("close", code => done(code === 0));
  });
  // A history line can span many chunks, so its parts are joined only once.
  let parts: string[] = [];
  let answered = false;
  for await (const chunk of git.stdout.setEncoding("utf8") as AsyncIterable<string>) {
    const [head, ...rest] = chunk.split("\n");
    parts.push(head!);
    for (const next of rest) {
      answered = read(parts.join(""));
      if (answered) break;
      parts = [next];
    }
    // Leaving the loop discards the unread output. Git's end is reported only after that.
    if (answered) break;
  }
  if (!answered) return closed;
  git.kill();
  await closed;
  return true;
}

/** Above this number of files, reading the whole history folder is cheaper than matching every path. */
const PATHS_IN_WALK = 32;

/** Find when each close entered the release branch. The event's clock can
 * precede the tag when its branch was merged after the release. One walk over
 * the changed history lines answers every search, because a tracker can hold
 * thousands of late closes and Git would diff the same commits for each. */
export async function findCloseLandings(pmRoot: string, searches: readonly (LandingSearch | undefined)[]): Promise<(CloseLanding | undefined)[]> {
  const found: (CloseLanding | undefined)[] = searches.map(() => undefined);
  const open = new Map<string, { index: number; search: LandingSearch; mark: RegExp; tally: number; seen: boolean }[]>();
  for (const [index, search] of searches.entries()) {
    if (!search) continue;
    const path = relative(pmRoot, search.historyPath).split(sep).join("/");
    open.set(path, [...open.get(path) ?? [], { index, search, mark: new RegExp(closeMark(search), "u"), tally: 0, seen: false }]);
  }
  if (!open.size) return found;
  const wanted = searches.filter(search => search !== undefined);
  const { tag } = wanted.reduce((oldest, search) => search.distance > oldest.distance ? search : oldest);
  const distances = new Map(gitLines(pmRoot, ["rev-list", "--first-parent", "HEAD"]).map((commit, distance) => [commit, distance]));
  // Git searches the text of files that it shows as binary for a reclose only, and shows no lines of them.
  const hidden = new Set<string>();
  let commit = "";
  let time = 0;
  let path = "";
  let inHunk = false;
  /** Settle the searches whose mark the finished file change added or removed. */
  const settle = (): void => {
    const waiting = open.get(path);
    if (!inHunk || !waiting) return;
    const left = waiting.filter((entry) => {
      const landed = entry.seen && (!entry.search.reopened || entry.tally !== 0) && distances.get(commit)! < entry.search.distance;
      if (landed) found[entry.index] = { time, commit };
      entry.tally = 0;
      entry.seen = false;
      return !landed;
    });
    if (left.length) open.set(path, left);
    else open.delete(path);
  };
  const complete = await readGitLines(pmRoot, ["-c", "core.quotePath=false", "log", "--first-parent", "--ancestry-path", "--reverse",
    "--format=%x00%H %ct", "--patch", "--unified=0", "--inter-hunk-context=0", "--relative", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--diff-algorithm=myers", "--src-prefix=a/", "--dst-prefix=b/", `${tag}..HEAD`, "--",
    ...open.size > PATHS_IN_WALK ? [dirname(relative(pmRoot, wanted[0]!.historyPath))] : open.keys()], (line) => {
    if (line.startsWith("\0") || line.startsWith("diff --git ")) {
      settle();
      inHunk = false;
      if (line.startsWith("\0")) {
        const [hash, seconds] = line.slice(1).split(" ");
        commit = hash!;
        time = Number(seconds) * 1000;
      } else {
        // Without renames both names are the same: "a/PATH b/PATH".
        const names = line.slice("diff --git a/".length);
        path = names.slice(0, (names.length - " b/".length) / 2);
      }
      return !open.size;
    }
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) {
      if (line.startsWith("Binary files ")) hidden.add(path);
    } else if (/^[+-]/u.test(line)) for (const entry of open.get(path) ?? []) {
      if (!entry.mark.test(line)) continue;
      entry.seen = true;
      entry.tally += line.startsWith("+") ? 1 : -1;
    }
    return false;
  });
  settle();
  // A walk that Git could not finish proves nothing, not even for a mark that it showed: the search of that file can
  // fail later. The histories of other files may still be whole, so each is searched on its own.
  if (!complete) return mapConcurrently(searches, async search => search && findCloseLanding(pmRoot, search));
  const unread = [...open].flatMap(([file, entries]) => hidden.has(file) ? entries.filter(({ search }) => search.reopened) : []);
  await mapConcurrently(unread, async ({ index, search }) => { found[index] = await findCloseLanding(pmRoot, search); });
  return found;
}

/** List the item-document ids in the current tracker under a root: direct
 * `.toon` or `.md` children of the tracker's direct subdirectories — the same
 * document rule the tag-tree scan applies, so nested package trackers,
 * extension documents and history files never count. Caller-supplied items
 * whose ids are absent keep timestamp placement when a command borrows this
 * tracker's tag-tree membership for a piped item corpus. */
export function readTrackerDocumentIds(pmRoot: string): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(pmRoot)) return ids;
  for (const folder of readdirSync(pmRoot, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    for (const document of readdirSync(join(pmRoot, folder.name), { withFileTypes: true })) {
      if (!document.isFile()) continue;
      const extension = extname(document.name);
      if (extension !== ".toon" && extension !== ".md") continue;
      ids.add(basename(document.name, extension));
    }
  }
  return ids;
}

/** Immutable Git blob identity and the SDK parser format selected by its path. */
export interface ReleaseItemBlob {
  hash: string;
  format: "toon" | "json_markdown";
  /** Physical type folder retained for historical item links. */
  folder?: string;
}

/**
 * Verify timestamp-derived release placement against the tracked item state
 * in each Git tag. A completion made on an unmerged branch can precede a
 * release cut without belonging to that release. Carry such items forward to
 * the first tag containing their selected status, or to the pending window.
 *
 * Explicit release declarations remain authoritative. Tags predating the
 * tracker retain timestamp placement because their absent tracker cannot
 * prove whether imported historical work shipped. Caller-supplied JSON and
 * non-Git SDK generation can omit this resolver and retain pure generation.
 * The returned map records only corrections and never mutates tracker data.
 *
 * `candidateIds` restricts membership to items whose ids are passed in it:
 * a caller-supplied corpus that describes a foreign or partial tracker keeps
 * timestamp placement for every id the tracker does not currently document.
 * Omit the filter to consider every supplied item, as the tracker path does.
 */
export async function resolveGitReleaseMembership(
  options: GenerateChangelogOptions,
  pmRoot: string,
  candidateIds?: ReadonlySet<string>,
): Promise<ReadonlyMap<string, string | null>> {
  return (await resolveGitReleaseEvidence(options, pmRoot, false, candidateIds)).releaseMembership;
}

/** Verified placement plus immutable prior completion occurrences. */
export interface GitReleaseHistory {
  items: PmItem[];
  releaseMembership: ReadonlyMap<string, string | null>;
  /** Verified close times for completed items that missed their published window. */
  lateRecordedClosures?: ReadonlyMap<PmItem, string>;
}

/** Preserve earlier shipped completions when a canonical item is reopened.
 * Historical copies carry their containing release tag, so ordinary pure
 * generation applies the same status, exclusion, grouping and visibility rules.
 * A supplied changelog path lets SDK callers use the same late-close and
 * publication evidence as the commands. */
export async function resolveGitReleaseHistory(
  options: GenerateChangelogOptions,
  pmRoot: string,
  destinationClosures?: ReadonlySet<PmItem> | ReadonlyMap<PmItem, string | null>,
): Promise<GitReleaseHistory> {
  const lateRecordedClosures = options.lateRecordedClosures ?? (options.changelogPath
    ? await resolveLateRecordedClosures({
      ...options,
      changelogPath: resolve(options.gitCwd ?? process.cwd(), options.changelogPath),
      gitCwd: options.gitCwd ?? pmRoot,
    }, pmRoot)
    : undefined);
  const evidence = await resolveGitReleaseEvidence({ ...options, lateRecordedClosures }, pmRoot, true, undefined, destinationClosures);
  return lateRecordedClosures?.size ? { ...evidence, lateRecordedClosures } : evidence;
}

/** Read when an item was completed, or NaN when it records no time. */
function completionTime(item: PmItem): number {
  return Date.parse(item.completed_at ?? item.closed_at ?? "");
}

/** A restore replays an occurrence. It cannot record a new close. */
function recordsClose(entry: HistoryEntry, wasDone: boolean, done: boolean): boolean {
  return done && !wasDone && entry.op !== "restore";
}

/** Recover older timestamps of the current close. Only a status transition
 * into a new close resets its identity. An import can replace both clocks and
 * the close reason while leaving that transition untouched. */
async function correctedCompletionTimes(pmRoot: string, item: PmItem,
  options: GenerateChangelogOptions): Promise<Set<number>> {
  const { entries } = await readHistorySnapshot(getHistoryPath(pmRoot, item.id!), item.id!);
  const statuses = new Set(defaultDoneStatuses(options));
  const previous = new Set<number>();
  const clocks = new Map<string, string>();
  const clock = () => Date.parse(clocks.get("/metadata/completed_at") ?? clocks.get("/metadata/closed_at") ?? "");
  let done = false;
  let closed = false;
  for (const entry of entries) {
    const before = clock();
    const wasDone = done;
    for (const patch of entry.patch) {
      if (patch.path === "/metadata/status") done = statuses.has(normalizeChangelogStatus(patch.value, options));
      if (patch.path !== "/metadata/completed_at" && patch.path !== "/metadata/closed_at") continue;
      if (typeof patch.value === "string") clocks.set(patch.path, patch.value);
      else clocks.delete(patch.path);
    }
    const after = clock();
    if (recordsClose(entry, wasDone, done)) {
      previous.clear();
      closed = true;
    } else if (done && wasDone && closed && !Object.is(before, after)) previous.add(before);
  }
  return done && Object.is(clock(), completionTime(item)) ? previous : new Set();
}

/** Read tag evidence once for placement and optional prior occurrences. */
async function resolveGitReleaseEvidence(
  options: GenerateChangelogOptions,
  pmRoot: string,
  preserveHistory: boolean,
  candidateIds?: ReadonlySet<string>,
  destinationClosures?: ReadonlySet<PmItem> | ReadonlyMap<PmItem, string | null>,
): Promise<GitReleaseHistory> {
  // Keep the destination placement fixed while resolving the remaining tag history.
  // A null placement means the existing note stands outside the release windows.
  // A set only names such notes, so a release pin still precedes it.
  const placements = new Map(destinationClosures && "get" in destinationClosures ? destinationClosures : []);
  const fixed = [...destinationClosures?.keys() ?? []];
  const fixedIds = new Set(fixed.map(item => item.id!));
  // Another record can share the id of a fixed one. It keeps its own tag evidence.
  const others = new Set(options.items.filter(item => fixedIds.has(item.id!) && !destinationClosures!.has(item)));
  const sharedIds = new Set([...others].map(item => item.id));
  const assignments = new Map<string, string | null>(fixed.filter(item => !sharedIds.has(item.id))
    .map(item => [item.id!, placements.get(item) ?? null]));
  destinationReleaseMembership.set(assignments, placements);
  const historical: PmItem[] = [];
  const seen = new Set(options.items.map((item) => `${item.id}\0${completionTime(item)}`));
  const parsedBySchema = new Map<string, Map<string, PmItem>>();
  const schemaBlobs = new Map<string, Buffer>();
  const currentItems = new Map(options.items.filter((item) => item.id
    && getStringField(item, "release") === undefined).map((item) => [item.id!, item]));
  const result: GitReleaseHistory = { items: [...options.items], releaseMembership: assignments };
  const windows = options.releaseWindows;
  if (!windows?.length || !existsSync(resolve(pmRoot, "settings.json"))) return result;
  let cwd: string;
  try {
    cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: pmRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`Cannot locate the Git work tree for ${pmRoot}: ${String(error)}`, { cause: error });
  }
  const trackerPath = relative(cwd, realpathSync(pmRoot)).split(sep).join("/");
  const trackerPrefix = trackerPath ? `${trackerPath}/` : "";
  const sections = sourceReleaseSections({ ...options, releaseMembership: assignments });
  const correctedCloses = new Map<PmItem, Set<number>>();
  const standingCorrections = new Map<PmItem, Set<number>>();
  let publication: ReturnType<typeof publishedChangelogItems> | undefined;
  let pending: PmItem[] = [];
  for (const window of [...windows].reverse()) {
    const original = sections.find((section) => section.heading === window.heading)!.items;
    // A candidate filter keeps caller-supplied records that the tracker does
    // not document on their timestamp placement: only ids with a current
    // tracker document can borrow the tag tree's placement evidence.
    // Release pins read through the generator's own projection so a non-text
    // value in caller JSON is simply absent, never a crash or a phantom pin.
    const candidates = [...pending, ...original.filter((item) =>
      item.id && (!fixedIds.has(item.id) || others.has(item)) && (!candidateIds || candidateIds.has(item.id))
      && getStringField(item, "release") === undefined)];
    if (candidates.length === 0 && (!preserveHistory || currentItems.size === 0)) continue;
    if (!window.releaseTag || !window.until) {
      for (const item of pending) assignments.set(item.id!, window.heading);
      pending = [];
      continue;
    }
    const ids = new Set(preserveHistory ? currentItems.keys() : candidates.map((item) => item.id!));
    const tree = execFileSync("git", ["ls-tree", "-r", "-z", window.releaseTag, "--", "."], {
      cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    const blobs = new Map<string, ReleaseItemBlob>();
    const treeObjects = new Map<string, string>();
    let hasTrackerItems = false;
    for (const entry of tree.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      const [, kind, hash] = entry.slice(0, tab).split(" ");
      treeObjects.set(path, hash!);
      // Item documents are direct children of type folders. Extension docs,
      // evidence directories, and nested package trackers are not this tracker.
      if (!path.startsWith(trackerPrefix) || path.slice(trackerPrefix.length).split("/").length !== 2) continue;
      const extension = extname(path);
      if (extension !== ".toon" && extension !== ".md") continue;
      hasTrackerItems = true;
      const id = basename(path, extension);
      if (!ids.has(id)) continue;
      if (kind !== "blob") throw new Error(`Release item ${id} in ${window.releaseTag} is not a Git blob`);
      if (blobs.has(id)) throw new Error(`Release tag ${window.releaseTag} contains duplicate item ${id}`);
      blobs.set(id, { hash: hash!, format: extension === ".toon" ? "toon" : "json_markdown", folder: dirname(path.slice(trackerPrefix.length)) });
    }
    // Before a tracker existed, absence is not evidence against a historical
    // completion. Keep those original placements while retaining pending work
    // already proven absent from a newer tracker-bearing release.
    if (!hasTrackerItems) continue;
    const taggedItems = new Map<string, PmItem>();
    if (blobs.size > 0) {
      const schema = await readTaggedSchema(cwd, trackerPath, treeObjects, schemaBlobs);
      const schemaKey = JSON.stringify(schema);
      let cache = parsedBySchema.get(schemaKey);
      if (!cache) { cache = new Map(); parsedBySchema.set(schemaKey, cache); }
      /** Immutable blob identity scoped by the tagged schema and document id. */
      const cacheKey = (id: string, blob: ReleaseItemBlob): string => `${id}:${blob.format}:${blob.hash}`;
      const missing = new Map([...blobs].filter(([id, blob]) => !cache.has(cacheKey(id, blob))));
      if (missing.size > 0) {
        const output = execFileSync("git", ["cat-file", "--batch"], {
          cwd,
          input: [...missing.values()].map((blob) => blob.hash).join("\n") + "\n",
          maxBuffer: 64 * 1024 * 1024,
          stdio: ["pipe", "pipe", "pipe"],
        });
        for (const [id, item] of parseReleaseItems(output, missing, schema)) cache.set(cacheKey(id, missing.get(id)!), item);
      }
      for (const [id, blob] of blobs) taggedItems.set(id, { ...cache.get(cacheKey(id, blob))!, itemFolder: blob.folder });
    }
    if (preserveHistory) {
      for (const [id, tagged] of taggedItems) {
        const current = currentItems.get(id)!;
        const completion = tagged.completed_at ?? tagged.closed_at;
        const currentCompletion = current.completed_at ?? current.closed_at;
        const time = completionTime(tagged);
        if (isDoneStatus(current, options) && !isNonChangeClosure(current, options) && tagged.status === current.status?.toLowerCase()
          && !Object.is(time, completionTime(current))) {
          let corrected = correctedCloses.get(current);
          if (!corrected) {
            corrected = await correctedCompletionTimes(pmRoot, current, options);
            correctedCloses.set(current, corrected);
          }
          if (corrected.has(time)) {
            publication ??= publishedChangelogItems({ ...options, gitCwd: options.gitCwd ?? cwd }, windows, true);
            const notes = (publication.standing.get(current) ?? [])
              .filter(note => note.selected && note.heading === window.heading)
              .map(note => ({ ...note, containsClose: true, taggedClose: true }));
            const placement = selectClosePlacement({ completion: time, late: false, notes });
            if (placement.published && placement.heading === window.heading) {
              if (!destinationClosures?.has(current)) placements.set(current, placement.heading);
              standingCorrections.set(current, corrected);
              continue;
            }
          }
        }
        // Updated-at alone does not establish a separate completion occurrence.
        if (!completion || (tagged.status === current.status?.toLowerCase()
          && (!currentCompletion || Date.parse(currentCompletion) <= Date.parse(completion)))) continue;
        const key = `${id}\0${Date.parse(completion)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        historical.push({ ...tagged, release: window.releaseTag });
      }
    }
    const originalIds = new Set(original.filter(item => !fixedIds.has(item.id!) || others.has(item)).map((item) => item.id));
    pending = candidates.filter((item) => {
      if (standingCorrections.has(item)) return false;
      const tagged = taggedItems.get(item.id!);
      if (!tagged || tagged.status !== item.status?.toLowerCase()) return true;
      const completion = item.completed_at ?? item.closed_at;
      const taggedCompletion = tagged.completed_at ?? tagged.closed_at;
      if (preserveHistory && completion && (!taggedCompletion || Date.parse(completion) !== Date.parse(taggedCompletion))) return true;
      if (!originalIds.has(item.id)) assignments.set(item.id!, window.heading);
      return false;
    });
  }
  // An explicit includeUnreleased:false window list must not re-date work into
  // an older release when no containing tag exists.
  for (const item of pending) assignments.set(item.id!, null);
  result.items.push(...historical.filter(item => {
    const current = currentItems.get(item.id!)!;
    return !standingCorrections.get(current)?.has(completionTime(item));
  }));
  return result;
}

/**
 * Reconstruct only the tagged settings and their four schema documents in an
 * isolated directory, then let the public SDK validate and load that snapshot.
 * Current checkout rules must never reject valid historical item metadata.
 * Relative schema files may live elsewhere in the repository; paths escaping
 * it cannot provide versioned evidence and are refused before filesystem access.
 * Neighboring tags mostly share these documents, so their content is kept.
 */
async function readTaggedSchema(
  cwd: string,
  trackerPath: string,
  treeObjects: ReadonlyMap<string, string>,
  blobs: Map<string, Buffer>,
): Promise<typeof SETTINGS_DEFAULTS.schema> {
  /** Read a blob once, however many tags hold it: its hash names its content. */
  const readBlob = (hash: string): Buffer => {
    let content = blobs.get(hash);
    if (!content) { content = execFileSync("git", ["cat-file", "blob", hash], { cwd }); blobs.set(hash, content); }
    return content;
  };
  const settingsHash = treeObjects.get(trackerPath ? `${trackerPath}/settings.json` : "settings.json");
  if (!settingsHash) return SETTINGS_DEFAULTS.schema;
  const content = readBlob(settingsHash).toString("utf8");
  const raw: unknown = JSON.parse(content);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid tagged settings document");
  const schema = (raw as Record<string, unknown>).schema;
  const files = typeof schema === "object" && schema !== null && !Array.isArray(schema)
    ? (schema as Record<string, unknown>).files : undefined;
  const configuredFiles = typeof files === "object" && files !== null && !Array.isArray(files)
    ? files as Record<string, unknown> : {};
  const scratch = mkdtempSync(join(tmpdir(), "pm-changelog-tag-schema-"));
  return withTeardown(async () => {
    const root = resolve(scratch, trackerPath);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "settings.json"), content);
    for (const section of ["types", "statuses", "fields", "workflows"] as const) {
      const configured = configuredFiles[section];
      const path = configured === undefined ? SETTINGS_DEFAULTS.schema.files[section]! : configured;
      if (typeof path !== "string" || !path.trim()) throw new Error(`Invalid tagged schema path: ${section}`);
      const target = resolve(root, path);
      const withinRepository = relative(scratch, target);
      if (isAbsolute(path) || withinRepository === ".." || withinRepository.startsWith(`..${sep}`)) {
        throw new Error(`Tagged schema path is outside the repository: ${section}`);
      }
      const hash = treeObjects.get(withinRepository.split(sep).join("/"));
      if (!hash) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readBlob(hash));
    }
    const loaded = await readSettingsWithMetadata(root);
    const failures = loaded.warnings.filter((warning) => !warning.startsWith("runtime_schema_bootstrap_created:")
      && warning !== "settings_item_format_legacy_json_markdown_coerced_to_toon");
    if (failures.length) throw new Error(`Invalid tagged schema evidence: ${failures.join(", ")}`);
    return loaded.settings.schema;
  }, () => rmSync(scratch, { recursive: true, force: true }));
}

/**
 * Decode length-prefixed Git batch blobs with the public SDK item parser.
 * Byte lengths, hashes, separators, and document identities must agree before
 * any status is trusted; a malformed response must fail changelog generation
 * rather than treating a partial read as evidence that work was unreleased.
 */
export function parseReleaseItemStatuses(
  output: Buffer,
  blobs: ReadonlyMap<string, ReleaseItemBlob>,
  schema: typeof SETTINGS_DEFAULTS.schema,
): Map<string, string> {
  return new Map([...parseReleaseItems(output, blobs, schema)].map(([id, item]) => [id, item.status!]));
}

/** Decode complete historical item metadata with the same strict blob checks. */
function parseReleaseItems(
  output: Buffer,
  blobs: ReadonlyMap<string, ReleaseItemBlob>,
  schema: typeof SETTINGS_DEFAULTS.schema,
): Map<string, PmItem> {
  const items = new Map<string, PmItem>();
  let offset = 0;
  for (const [id, blob] of blobs) {
    const end = output.indexOf(10, offset);
    const header = output.subarray(offset, end).toString("utf8");
    const [hash, kind, sizeText] = header.split(" ");
    const size = Number(sizeText);
    if (end < 0 || hash !== blob.hash || kind !== "blob" || !Number.isSafeInteger(size) || size < 0
      || end + size + 1 >= output.length || output[end + size + 1] !== 10) {
      throw new Error(`Incomplete Git blob response for release item ${id}`);
    }
    const content = output.subarray(end + 1, end + 1 + size).toString("utf8");
    const document = parseItemDocument(content, { format: blob.format, schema });
    if (document.metadata.id !== id) throw new Error(`Release item filename and document identity disagree: ${id}`);
    items.set(id, { ...document.metadata, status: document.metadata.status.toLowerCase(),
      body: document.body, itemFolder: blob.folder });
    offset = end + size + 2;
  }
  if (offset !== output.length) throw new Error("Unexpected trailing Git blob data in release membership response");
  return items;
}
