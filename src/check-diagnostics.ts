import type { ListItem } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { diagnoseCheckDrift, isEntryReorder, preparedReleaseHeading, regenerationCommand, retainedReferenceDefinitions, type RegenerationOptions } from "./check-drift.ts";
import { findMarkdownHeadings, HISTORICAL_RENDERING_VERSIONS, normalizeReleaseHeadingKey, regenerationClearsCheck, PREVIOUS_RENDERING_VERSION, RENDERING_PROFILES, RENDERING_VERSION, writeChangelog } from "./generator.ts";
import { normalizeLineEndings } from "./line-endings.ts";
import { lateReleaseMarker, markdownWithoutLateReleaseMarker } from "./published-relocations.ts";
import { normalizeUnicodeText } from "./output-unicode.ts";
import type { ChangelogDriftOptions, ChangelogDriftPosition, ChangelogDriftResult, ChangelogDriftRow, WriteChangelogOptions } from "./types.ts";

/** Maximum number of sampled sections, moves and unidentified rows in the structured receipt. */
const SAMPLE_LIMIT = 5;
/** Default text uses the first few entries from each receipt sample. */
const TEXT_LIMIT = 3;
/** Display labels and sample text have a UTF-8 ceiling even with wide characters. */
const LABEL_BYTES = 80;

/** A physical bullet can carry more than one explicit TOON reference. */
type Row = { ids: string[]; position: ChangelogDriftPosition; text: string; identityText: string; releaseKey: string; group: string };
/** Index each physical movement by origin and destination, with all the IDs that took it. */
type RowTransitions = Map<Row, Map<Row, string[]>>;
/** Scope an unmatched anonymous occurrence to one document. */
type UnidentifiedRow = ChangelogDriftPosition & { side: "committed" | "generated"; text: string };
/** Distinct section occurrences preserve duplicate headings in existing Markdown. */
type Section = { name: string; key: string; text: string; rows: Row[] };

/** Treat a setext Appendix label as outside the release context. */
function diagnosticReleaseHeading(heading: ReturnType<typeof findMarkdownHeadings>[number]): string | undefined {
  if (heading.marker !== "##" || (!heading.atx && /^appendix(?:[ \t:]|$)/iu.test(heading.heading))) return undefined;
  return heading.heading;
}

/** Accept only actual TOON ID links with the displayed label and target basename in agreement. */
function explicitIds(item: ListItem, markdown: string): string[] {
  const opening = item.children[0];
  if (opening?.type !== "paragraph") return [];
  const ids = new Set<string>();
  for (const child of opening.children) {
    if (child.type !== "link" || child.children.length !== 1 || child.children[0]?.type !== "text") continue;
    const { start, end } = child.position!;
    if (markdown[start.offset! - 1] !== "(" || markdown[end.offset!] !== ")") continue;
    const target = child.url.split(/[?#]/u, 1)[0]!.split("/").at(-1)!;
    if (!target.endsWith(".toon")) continue;
    try {
      const id = normalizeUnicodeText(decodeURIComponent(target.slice(0, -5)));
      if (id && id === normalizeUnicodeText(child.children[0].value)) ids.add(id.toLowerCase());
    } catch {
      // A malformed URL does not establish an identity.
    }
  }
  return [...ids];
}

/** Parse physical bullets with their explicit references and release context. */
function readSections(markdown: string) {
  const headings = findMarkdownHeadings(markdown, "both");
  let headingIndex = 0;
  const sections = new Map<string, Section>();
  const occurrences = new Map<string, number>();
  const groups = new Map<string, number>();
  const outside: string[] = [];
  let active: Section | undefined;
  let start = 0;
  let group = "";
  for (const node of fromMarkdown(markdown).children) {
    const offset = node.position!.start.offset!;
    if (node.type === "heading" && node.depth <= 2) {
      const heading = headings[headingIndex++]!;
      const boundary = heading.index;
      if (active) active.text = markdown.slice(start, boundary).replace(/\n\n$/u, "\n");
      else outside.push(markdown.slice(start, boundary));
      active = undefined;
      group = "";
      groups.clear();
      start = boundary;
      const name = diagnosticReleaseHeading(heading);
      if (name) {
        const label = normalizeReleaseHeadingKey(name);
        const occurrence = (occurrences.get(label) ?? 0) + 1;
        occurrences.set(label, occurrence);
        const key = JSON.stringify([label, occurrence]);
        active = { name, key, text: "", rows: [] };
        sections.set(key, active);
      }
    }
    if (active && node.type === "heading" && node.depth === 3) {
      const heading = markdown.slice(offset, node.position!.end.offset!);
      const occurrence = (groups.get(heading) ?? 0) + 1;
      groups.set(heading, occurrence);
      group = JSON.stringify([heading, occurrence]);
    }
    if (!active || node.type !== "list" || node.ordered) continue;
    for (const item of node.children) {
      const { start, end } = item.position!;
      const text = markdown.slice(start.offset!, end.offset!);
      if (!text.startsWith("- ")) continue;
      const ids = explicitIds(item, markdown);
      const identityText = markdownWithoutLateReleaseMarker(markdown, lateReleaseMarker(markdown, item), start.offset!, end.offset!);
      active.rows.push({ text, identityText, ids, group, releaseKey: active.key,
        position: { section: active.name, row: active.rows.length + 1 } });
    }
  }
  if (active) active.text = markdown.slice(start);
  else outside.push(markdown.slice(start));
  return { sections, outside };
}

/** Project the check scope while retaining definitions used by released Markdown. */
function checkProjection(input: string, checkPending: boolean, preparedHeading: string | undefined) {
  // Micromark excludes the BOM from source offsets used by headings and rows.
  const markdown = normalizeLineEndings(input.replace(/^\uFEFF/u, ""));
  const boundaries = checkPending ? [] : findMarkdownHeadings(markdown, "both").map(match => ({
    offset: match.index, end: match.end, heading: diagnosticReleaseHeading(match),
  }));
  const retained: string[] = [];
  const omitted: [number, number][] = [];
  let cursor = 0;
  for (const [index, boundary] of boundaries.entries()) {
    const prepared = preparedHeading !== undefined && boundary.heading === preparedHeading;
    if (!prepared && normalizeReleaseHeadingKey(boundary.heading ?? "") !== "unreleased") continue;
    const start = prepared ? boundary.end : boundary.offset;
    retained.push(markdown.slice(cursor, start));
    if (prepared) retained.push("\n\n");
    cursor = boundaries[index + 1]?.offset ?? markdown.length;
    omitted.push([start, cursor]);
  }
  retained.push(markdown.slice(cursor));
  const retainedMarkdown = retained.join("");
  const definitions = retainedReferenceDefinitions(markdown, omitted);
  return {
    markdown: omitted.at(-1)?.[1] === markdown.length ? retainedMarkdown.replace(/\n\n$/u, "\n") : retainedMarkdown,
    definitions: definitions === undefined ? undefined
      : (JSON.parse(definitions) as unknown[][]).map((definition) => JSON.stringify(definition)).sort().join("\n"),
  };
}

/** Index physical rows by one grouping or occurrence key. */
function groupRows(rows: Row[], key: (row: Row) => string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const value = key(row);
    const entries = groups.get(value) ?? [];
    entries.push(row);
    groups.set(value, entries);
  }
  return groups;
}

/** Prefer exact keys, then match the remaining physical occurrences in document order. */
function matchOccurrences(before: Row[], after: Row[], key: (row: Row) => string): [Row, Row][] {
  const available = new Set(after);
  const preferred = groupRows([...after].reverse(), key);
  const matches: [Row, Row][] = [];
  const unmatched: Row[] = [];
  for (const row of before) {
    const next = preferred.get(key(row))?.pop();
    if (next) {
      matches.push([row, next]);
      available.delete(next);
    } else unmatched.push(row);
  }
  const remaining = [...available];
  for (let index = 0; index < Math.min(unmatched.length, remaining.length); index++) {
    matches.push([unmatched[index]!, remaining[index]!]);
  }
  return matches;
}

/** Index explicit IDs or anonymous bullet text without the late declaration. */
function rowsByKey(rows: Row[]): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const keys = row.ids.length ? row.ids.map((id) => JSON.stringify(id)) : [JSON.stringify([row.identityText])];
    for (const key of keys) {
      const matches = grouped.get(key) ?? [];
      matches.push(row);
      grouped.set(key, matches);
    }
  }
  return grouped;
}

/** Carry only occurrences without a counterpart in their own release to cross-release matching. */
function retainUnmatched(target: Map<string, Row[]>, key: string, rows: Row[], matched: Set<Row>): void {
  const unmatched = rows.filter((row) => !matched.has(row));
  if (!unmatched.length) return;
  const queued = target.get(key) ?? [];
  for (const row of unmatched) queued.push(row);
  target.set(key, queued);
}

/** Count IDs sharing the same two physical rows as one movement. */
function addTransition(transitions: RowTransitions, previous: Row, current: Row, key: string): void {
  const destinations = transitions.get(previous) ?? new Map<Row, string[]>();
  const ids = destinations.get(current) ?? [];
  const id = previous.ids.find((candidate) => JSON.stringify(candidate) === key);
  if (id !== undefined) ids.push(id);
  destinations.set(current, ids);
  transitions.set(previous, destinations);
}

/** Keep hand-edited headings and long references within the diagnostic budget. */
function sampleLabel(value: string, limit = LABEL_BYTES): string {
  const safe = normalizeUnicodeText(value).replace(/[\p{Cc}\u2028\u2029]/gu, " ");
  if (Buffer.byteLength(safe, "utf8") <= limit) return safe;
  let bytes = Buffer.byteLength("…", "utf8");
  let prefix = "";
  for (const character of safe) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > limit) break;
    prefix += character;
  }
  return prefix + "…";
}

/** Keep bounded labels distinct across release occurrences, including collisions with literal suffixes. */
function releaseLabels(sections: Section[]) {
  const labels = new Map<string, Map<string, string>>();
  for (const section of sections) {
    const sample = sampleLabel(section.name);
    const entries = labels.get(sample) ?? new Map<string, string>();
    entries.set(section.key, sample);
    labels.set(sample, entries);
  }
  const used = new Set(labels.keys());
  for (const [sample, entries] of labels) {
    if (entries.size < 2) continue;
    let index = 0;
    for (const key of entries.keys()) {
      let label: string;
      do {
        const suffix = ` [${++index}]`;
        label = sampleLabel(sample, LABEL_BYTES - Buffer.byteLength(suffix, "utf8")) + suffix;
      } while (used.has(label));
      used.add(label);
      entries.set(key, label);
    }
  }
  return labels;
}

/** Compare confirmed identities and independently report anonymous physical differences. */
export function observeCheckDrift(committed: string, generated: string, sameDefinitions = true, hideRowLinks = false,
  referenceDrift: readonly string[] = [],
) {
  const { sections: before, outside: beforeOutside } = readSections(normalizeLineEndings(committed));
  const { sections: after, outside: afterOutside } = readSections(normalizeLineEndings(generated));
  const oldRows = [...before.values()].flatMap(({ rows }) => rows);
  const newRows = [...after.values()].flatMap(({ rows }) => rows);
  const beforeIds = new Set(oldRows.flatMap(({ ids }) => ids));
  const afterIds = new Set(newRows.flatMap(({ ids }) => ids));
  const added = [...afterIds].filter((id) => !beforeIds.has(id)).length;
  const removed = [...beforeIds].filter((id) => !afterIds.has(id)).length;
  const oldAnonymous = oldRows.some(({ ids }) => ids.length === 0);
  const newAnonymous = newRows.some(({ ids }) => ids.length === 0);
  const itemsAdded = oldAnonymous ? 0 : added;
  const itemsRemoved = newAnonymous ? 0 : removed;
  const labels = releaseLabels([...before.values(), ...after.values()]);
  /** Retrieve the sample for a specific release occurrence. */
  const displaySection = (section: Section): string => labels.get(sampleLabel(section.name))!.get(section.key)!;
  /** Copy a coordinate into the bounded receipt. */
  const position = (row: Row): ChangelogDriftPosition => ({
    ...row.position, section: labels.get(sampleLabel(row.position.section))!.get(row.releaseKey)!,
  });
  /** Withhold a link-bearing excerpt before truncation can expose a partial target. */
  const sampleRow = (row: Row): string => {
    const text = row.text.slice(2);
    // Include reference links, raw HTML and bare URLs alongside inline links.
    return hideRowLinks && /(?:[[<]|(?:\b[a-z][a-z\d+.-]*:|\/\/|\bwww\.)\S)/iu.test(text)
      ? "[text withheld]" : sampleLabel(text);
  };
  const affectedSections: string[] = [];
  const movedRows: ChangelogDriftRow[] = [];
  const unidentifiedRows: UnidentifiedRow[] = [];
  const unmatchedBefore = new Map<string, Row[]>();
  const unmatchedAfter = new Map<string, Row[]>();
  const localTransitions: RowTransitions = new Map();
  let unidentifiedCount = 0;
  let rowsMoved = 0;
  let rowsReassigned = 0;

  /** Count every move and retain bounded evidence for only the first few. */
  const recordMove = (old: Row, next: Row, reassigned: boolean, ids: string[]): void => {
    rowsMoved++;
    if (reassigned) rowsReassigned++;
    if (movedRows.length < SAMPLE_LIMIT) {
      const items = ids.map((id) => sampleLabel(id));
      movedRows.push({
        item: items[0] ?? null, ...(items.length > 1 ? { items } : {}),
        ...(items.length === 0 ? { text: sampleRow(next) } : {}),
        before: position(old), after: position(next),
      });
    }
  };

  const commonBefore = [...before.keys()].filter((key) => after.has(key));
  const commonAfter = [...after.keys()].filter((key) => before.has(key));
  const reorderedSections = new Set(commonBefore.filter((key, index) => key !== commonAfter[index]));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const next = after.get(key);
    const section = (next ?? old)!;
    if (old?.text !== next?.text || reorderedSections.has(key) || referenceDrift.includes(section.name)) {
      affectedSections.push(displaySection(section));
    }
    const oldItems = rowsByKey(old?.rows ?? []);
    const newItems = rowsByKey(next?.rows ?? []);
    for (const rowKey of new Set([...oldItems.keys(), ...newItems.keys()])) {
      const beforeRows = oldItems.get(rowKey) ?? [];
      const afterRows = newItems.get(rowKey) ?? [];
      const matches = matchOccurrences(beforeRows, afterRows, (row) => row.group);
      for (const [previous, current] of matches) {
        if (previous.position.row !== current.position.row) addTransition(localTransitions, previous, current, rowKey);
      }
      retainUnmatched(unmatchedBefore, rowKey, beforeRows, new Set(matches.map(([previous]) => previous)));
      retainUnmatched(unmatchedAfter, rowKey, afterRows, new Set(matches.map(([, current]) => current)));
    }
  }

  for (const [side, unmatched] of [["committed", unmatchedBefore], ["generated", unmatchedAfter]] as const) {
    for (const rows of unmatched.values()) {
      for (const row of rows) {
        if (row.ids.length) continue;
        unidentifiedCount++;
        if (unidentifiedRows.length < SAMPLE_LIMIT) {
          unidentifiedRows.push({ side, ...position(row), text: sampleRow(row) });
        }
      }
    }
  }
  // Match explicit IDs and identical anonymous text, with one sample per physical move.
  const transitions: RowTransitions = new Map();
  for (const [key, old] of unmatchedBefore) {
    const next = unmatchedAfter.get(key) ?? [];
    for (let index = 0; index < Math.min(old.length, next.length); index++) {
      addTransition(transitions, old[index]!, next[index]!, key);
    }
  }
  for (const [old, destinations] of transitions) {
    for (const [next, ids] of destinations) recordMove(old, next, true, ids);
  }
  for (const [old, destinations] of localTransitions) {
    for (const [next, ids] of destinations) recordMove(old, next, false, ids);
  }
  const membershipUncertain = unidentifiedCount > 0 || itemsAdded !== added || itemsRemoved !== removed;

  return {
    items_added: itemsAdded,
    items_removed: itemsRemoved,
    sections_changed: affectedSections.length,
    rows_moved: rowsMoved,
    rows_reassigned: rowsReassigned,
    membership_changed: itemsAdded > 0 || itemsRemoved > 0,
    ...(membershipUncertain ? { membership_uncertain: true as const } : {}),
    order_only: sameDefinitions && rowsMoved > 0 && rowsReassigned === 0
      && JSON.stringify(beforeOutside) === JSON.stringify(afterOutside) && isEntryReorder(committed, generated),
    affected_sections: affectedSections.slice(0, SAMPLE_LIMIT),
    moved_rows: movedRows,
    ...(unidentifiedCount ? { unidentified_rows_count: unidentifiedCount, unidentified_rows: unidentifiedRows } : {}),
  };
}

/** Apply the same Markdown projection to public observations and file-check receipts. */
function observeProjectedDrift(
  committed: string, generated: string, options: ChangelogDriftOptions, referenceDrift: readonly string[] = [],
) {
  const before = checkProjection(committed, options.checkPending === true, options.pendingReleaseHeading);
  const after = checkProjection(generated, options.checkPending === true, options.pendingReleaseHeading);
  const sameDefinitions = !referenceDrift.length && before.definitions !== undefined && before.definitions === after.definitions;
  return observeCheckDrift(before.markdown, after.markdown, sameDefinitions, options.hideRowLinks === true, referenceDrift);
}

/** Describe observable drift in rendered Markdown without rerendering or reading files. */
export function describeChangelogDrift(
  committed: string, generated: string, options: ChangelogDriftOptions = {},
): ChangelogDriftResult {
  const drift = observeProjectedDrift(committed, generated, options);
  const verdict = drift.membership_changed ? "membership_changed"
    : drift.membership_uncertain ? "membership_uncertain"
      : drift.order_only ? "order_only" : "other";
  return {
    verdict,
    membership_changed: drift.membership_changed,
    changed_releases: drift.affected_sections,
    rows: drift.moved_rows,
  };
}

/** Return the built-in check's drift diagnostic block without a trailing newline. */
export function formatChangelogDrift(
  committed: string, generated: string, options: ChangelogDriftOptions = {},
): string {
  return formatObservation(observeProjectedDrift(committed, generated, options));
}

/** Format exact counts before the smaller text samples. */
function formatObservation(drift: ReturnType<typeof observeCheckDrift>): string {
  const sections = drift.affected_sections.slice(0, TEXT_LIMIT).join(", ");
  const moves = drift.moved_rows.slice(0, TEXT_LIMIT).map(({ item, items, text, before, after }, index) => {
    const subject = items?.join(" + ") ?? item ?? ("Unidentified row " + text);
    const destination = index < drift.rows_reassigned ? after.section + " " : "";
    return subject + " " + before.section + " #" + before.row + " → " + destination + "#" + after.row;
  });
  const unidentified = drift.unidentified_rows?.[0];
  return [
    "Drift: " + drift.items_added + " added, " + drift.items_removed + " removed, sections changed: "
      + drift.sections_changed + ", rows moved: " + drift.rows_moved + " (" + drift.rows_reassigned
      + " across releases). Membership changed: " + drift.membership_changed + "."
      + (drift.membership_uncertain ? " Some historical membership is uncertain." : "") + " Order-only: " + drift.order_only + ".",
    ...(sections ? ["Sections: " + sections + (drift.sections_changed > TEXT_LIMIT ? ", …" : "") + "."] : []),
    ...(moves.length ? ["Moved: " + moves.join(" | ") + (drift.rows_moved > TEXT_LIMIT ? " | …" : "") + "."] : []),
    ...(unidentified ? ["Unidentified: " + unidentified.side + " " + unidentified.section + " #" + unidentified.row + " " + unidentified.text] : []),
  ].join("\n");
}

/** Show a read-only preview when the normal writer would leave check drift. */
function manualCheckRemedy(parsed: RegenerationOptions, invocation: readonly string[], hostPreview: readonly string[] | undefined): string {
  const preview = regenerationCommand({ ...parsed, json: false, "check-preview": true }, hostPreview ?? invocation);
  const source = hostPreview ? "the preview’s JSON `changelog` field" : "the preview";
  const instructions = `Remedy: Manual repair required. Review and apply the changes from ${source}. Rerun the check.`;
  if (preview.omission_reason) return instructions
    + "\nRun the original options privately with --check-preview in place of the check flag.";
  return instructions + "\n" + (preview.command === undefined
    ? "For the preview, replay the original pipe with the same input, use --check-preview in place of the check flag and omit --json."
    : `Preview: ${preview.command}`);
}

/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export function describeCheckDrift(
  committed: string, generated: string, options: WriteChangelogOptions,
  parsed: RegenerationOptions, invocation: readonly string[], hostPreview?: readonly string[], referenceDrift: readonly string[] = [],
) {
  const drift = observeProjectedDrift(committed, generated, {
    checkPending: options.checkPending,
    pendingReleaseHeading: preparedReleaseHeading(options.releaseWindows),
    hideRowLinks: parsed["no-check-diff"] === true,
  }, referenceDrift);
  const { classification, changedIn, comparedVersion } = referenceDrift.length
    ? { classification: "tracker_changed" as const }
    : diagnoseCheckDrift(committed, generated, RENDERING_VERSION,
      HISTORICAL_RENDERING_VERSIONS.map((version) => ({
        version, changedIn: RENDERING_PROFILES[version].changedIn,
        render: () => writeChangelog({ ...options, check: true }, version).markdown,
      })), options.mode ?? "replace");
  const upgrade = classification === "rendering_changed";
  const guidance = !referenceDrift.length && regenerationClearsCheck(committed, generated, options) ? regenerationCommand(parsed, invocation) : undefined;
  const remedy = guidance ? `Remedy: ${guidance.message} Then rerun the original check.`
    : referenceDrift.length
      ? "Remedy: Manual repair required. Restore the published link destinations by correcting the effective preamble definitions, then rerun the check."
      : manualCheckRemedy(parsed, invocation, hostPreview);
  const cause = upgrade
    ? ` The generator's rendering changed in ${changedIn} (matches rendering profile ${comparedVersion})`
      + (guidance ? ", so this is a one-time regeneration after a pm-changelog upgrade." : ".")
    : drift.order_only ? " Entry order differs without proof of a rendering-version upgrade; a completed_at edit or manual reorder can cause this." : "";
  const referenceExplanation = referenceDrift.length ? "\nPreamble reference definitions change published release link destinations." : "";
  const explanation = `${formatObservation(drift)}${referenceExplanation}\nDrift classification: ${classification}.${cause}`;
  const message = `${explanation}\n${remedy}`;
  const details = {
    drift,
    remedy,
    rendering_version: RENDERING_VERSION,
    previous_rendering_version: PREVIOUS_RENDERING_VERSION,
    ...(changedIn && comparedVersion ? { rendering_changed_in: changedIn, compared_rendering_version: comparedVersion } : {}),
    ...(guidance ? {
      regeneration_argv: guidance.argv,
      regeneration_shell: guidance.shell,
      regeneration_input_required: guidance.input_required,
      ...(guidance.command ? { regeneration_command: guidance.command } : {}),
    } : {}),
  };
  return { classification, explanation, message, details, guidance };
}
