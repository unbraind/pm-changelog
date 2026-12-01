import { fromMarkdown } from "mdast-util-from-markdown";
import { diagnoseCheckDrift, isEntryReorder, regenerationCommand, type RegenerationOptions } from "./check-drift.ts";
import { createChangelog, HISTORICAL_RENDERING_VERSIONS, normalizeReleaseHeadingKey, PREVIOUS_RENDERING_VERSION, RENDERING_PROFILES, RENDERING_VERSION, writeChangelog } from "./generator.ts";
import { normalizeLineEndings } from "./line-endings.ts";
import { frozenPairingSource, relatedDependencies, releaseIssueUrl, type PairingItem } from "./linked-deliveries.ts";
import { normalizeUnicodeText } from "./output-unicode.ts";
import type { PmItem, WriteChangelogOptions } from "./types.ts";

/** The structured receipt retains at most this many sections and moves each. */
const SAMPLE_LIMIT = 5;
/** Default text uses the first few entries from each receipt sample. */
const TEXT_LIMIT = 3;
/** Display labels have a UTF-8 ceiling even when headings contain wide characters. */
const LABEL_BYTES = 80;

/** A one-based bullet position within a release, across all its groups. */
type RowPosition = { section: string; row: number };
/** One visible bullet and the tracker references it represents. */
type Row = {
  key: string; ids: string[]; position: RowPosition; text: string; line: number; releaseKey: string; group: string; heading: string; breakingPresentation: boolean;
  reference?: { id: string } | { issue: string };
  citation?: { exact: boolean; ids: string[] };
  possibleDelivery?: string;
  possibleTracker?: string;
  possibleCitations?: readonly string[];
  possiblePresentation?: boolean;
  opaqueLabel?: boolean;
  dependency?: boolean;
  uncertainKind?: boolean;
};
/** A physical transition can carry both item identities from a paired bullet. */
type RowMove = { item: string | null; items?: string[]; before: RowPosition; after: RowPosition };
/** Distinct section occurrences preserve duplicate headings in existing Markdown. */
type Section = { name: string; key: string; text: string; rows: Row[]; lastGroup: string };
/** The two identities and exact prose at an ambiguous paired trailer. */
type PairedReference = { ids: [string, string]; title: string; singletonTitle: string; linked: boolean; upstream?: string };
/** A generated row needs current evidence. A committed row can use source evidence too. */
type PairEvidence = (pair: PairedReference, heading: string, committed: boolean, independentDelivery: boolean) => boolean | undefined;
/** Renderer proof of each physical bullet and the tracker identities it represents. */
type RowClaim = { kind: "item" | "dependency"; ids: string[] };
/** Slot evidence is shared by the standalone CLI and pm host. */
type RenderedEvidence = ReturnType<typeof indexClaims> & {
  hasPair: PairEvidence;
  citationIds: (issue: string, title: string, heading: string) => { exact?: string[]; all: string[] };
  historicalDependency: (text: string) => boolean;
  hasLabels: (id: string, left: string, right: string) => boolean;
  trackerTitle: (id: string, title: string) => boolean;
  hasId: (id: string) => boolean;
  prepend: boolean;
};

/** Generated identifiers can be plain labels, TOON links, or GitHub links. */
const TRACKER_ID = String.raw`[\p{L}\p{N}](?:[^\s()[\]\\]|\\[\\\x60*_[\]()#|>])*`;
const TRACKER_REF = String.raw` \((?:\[(${TRACKER_ID})\]\([^\s)]+\.toon\)|(${TRACKER_ID}))\)`;
const ISSUE_REF = String.raw` \(\[#[0-9]+\]\((https://github\.com/[^/\s]+/[^/\s]+/issues/[0-9]+)\)\)`;
// Generated metadata, links and previews have distinct prefixes and escape
// embedded references. A prefix check avoids scanning the whole trailer for every candidate.
const ROW_TRAILER = String.raw`(?=$| _| \[link\]\(| — )`;
const TERMINAL_REF = new RegExp("(?:" + TRACKER_REF + "|" + ISSUE_REF + ")" + ROW_TRAILER, "gu");
const OPAQUE_ID = String.raw`(?:[^()[\]\\\r\n]|\\[\\\x60*_[\]()#|>])+`;
const OPAQUE_TRACKER_REF = String.raw` \((?:\[(${OPAQUE_ID})\]\([^\s)]+\.toon\)|(${OPAQUE_ID}))\)`;
const OPAQUE_REF = new RegExp(OPAQUE_TRACKER_REF + ROW_TRAILER, "gu");
const PAIRED_REFS = new RegExp(OPAQUE_TRACKER_REF + OPAQUE_TRACKER_REF + "(?:" + ISSUE_REF + ")?" + ROW_TRAILER, "gu");

/** Undo Markdown escaping and use the tracker’s lowercased identifier spelling. */
function decodeTrackerRef(value: string): string {
  return value.replace(/\\([\\`*_[\]()#|>])/g, "$1").toLowerCase();
}

/** Parse two adjacent references only when they end at the actual entry trailer. */
function pairedReference(line: string, terminal: RegExpMatchArray): PairedReference | undefined {
  const pair = [...line.matchAll(PAIRED_REFS)].at(-1);
  if (!pair || pair.index + pair[0].length !== terminal.index! + terminal[0].length) return undefined;
  const [, deliveryLink, deliveryLabel, mirrorLink, mirrorLabel, upstream] = pair;
  return {
    ids: [decodeTrackerRef((deliveryLink ?? deliveryLabel)!), decodeTrackerRef((mirrorLink ?? mirrorLabel)!)],
    title: line.slice(0, pair.index),
    singletonTitle: line.slice(0, terminal.index),
    linked: Boolean(deliveryLink || (mirrorLink && upstream)),
    upstream: upstream?.toLowerCase(),
  };
}

/** Resolve a terminal reference and retain unresolved plain labels as possible legacy IDs. */
function terminalReference(line: string, evidence: RenderedEvidence | undefined) {
  const ordinary = [...line.matchAll(TERMINAL_REF)].at(-1);
  const opaque = [...line.matchAll(OPAQUE_REF)].at(-1);
  if (!opaque || (ordinary && ordinary.index! >= opaque.index!)) return { ref: ordinary };
  if (opaque[1] || evidence?.hasId(decodeTrackerRef(opaque[2]!))) return { ref: opaque };
  return { ref: ordinary, opaqueLabel: ordinary === undefined };
}

/** Normalize the presentational emoji prefix of actual group headings. */
function groupHeading(heading: string): string {
  return heading.replace(/^(?:\p{Extended_Pictographic}\uFE0F? )/u, "");
}

/** Read physical bullets and their heading context before assigning item identity. */
function readSections(markdown: string): { sections: Map<string, Section>; outsideSections: string[] } {
  const sections = new Map<string, Section>();
  const occurrences = new Map<string, number>();
  const groups = new Map<string, number>();
  const outsideSections: string[] = [];
  let active: Section | undefined;
  let start = 0;
  let group = "";
  let headingName = "";
  let breakingPresentation = false;
  for (const node of fromMarkdown(markdown).children) {
    const offset = node.position!.start.offset!;
    if (node.type === "heading" && node.depth <= 2) {
      if (active) active.text = markdown.slice(start, offset).replace(/\n\n$/, "\n");
      else outsideSections.push(markdown.slice(start, offset));
      active = undefined;
      start = offset;
      group = "";
      headingName = "";
      breakingPresentation = false;
      groups.clear();
      const heading = /^##[ \t]+(.+)$/.exec(markdown.slice(offset, node.position!.end.offset!))?.[1];
      if (node.depth === 2 && heading) {
        const label = normalizeReleaseHeadingKey(heading);
        const occurrence = (occurrences.get(label) ?? 0) + 1;
        occurrences.set(label, occurrence);
        const key = JSON.stringify([label, occurrence]);
        active = { name: heading.trim(), key, text: "", rows: [], lastGroup: "" };
        sections.set(key, active);
      }
    }
    if (active && node.type === "heading" && node.depth === 3) {
      const heading = markdown.slice(offset, node.position!.end.offset!);
      const occurrence = (groups.get(heading) ?? 0) + 1;
      groups.set(heading, occurrence);
      group = JSON.stringify([heading, occurrence]);
      headingName = groupHeading(heading.slice(4));
      breakingPresentation = active.lastGroup === "" && headingName === "Breaking Changes";
      active.lastGroup = group;
    }
    if (active && node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const position = item.position!;
        const text = markdown.slice(position.start.offset!, position.end.offset!);
        if (!text.startsWith("- ")) continue;
        active.rows.push({ text, line: position.start.line, releaseKey: active.key, group, heading: headingName, breakingPresentation, key: "", ids: [],
          position: { section: active.name, row: active.rows.length + 1 } });
      }
    }
  }
  if (active) active.text = markdown.slice(start);
  else outsideSections.push(markdown.slice(start));
  return { sections, outsideSections };
}

/** Bind emitted renderer claims to their original bullet slots, even in a merged document. */
function indexClaims(markdown: string, lines: Map<number, RowClaim>) {
  const claims = new Map<string, RowClaim[]>();
  const dependencyRows = new Set<string>();
  for (const [sectionKey, section] of readSections(markdown).sections) {
    for (const row of section.rows) {
      const claim = lines.get(row.line);
      if (!claim) continue;
      if (claim.kind === "dependency") dependencyRows.add(JSON.stringify([sectionKey, row.text]));
      const location = JSON.stringify([sectionKey, row.group]);
      const key = JSON.stringify([location, row.text]);
      const atSlot = claims.get(key) ?? [];
      atSlot.push(claim);
      claims.set(key, atSlot);
    }
  }
  return { claims, dependencyRows };
}

/** Attribute bullets using renderer row kinds and committed-side evidence independently. */
function identifyRows(
  sections: Map<string, Section>, evidence: RenderedEvidence | undefined, recognizeDependencies: boolean,
  committed: boolean, exactReorder: () => boolean, preserved?: Map<string, Section>,
) {
  const rows: { row: Row; pair: PairedReference | undefined }[] = [];
  const slots = new Map<string, number>();
  const standalone = new Set<string>();
  for (const [sectionKey, section] of sections) {
    for (const row of section.rows) {
      const location = JSON.stringify([sectionKey, row.group]);
      const key = JSON.stringify([location, row.text]);
      const index = slots.get(key) ?? 0;
      const claim = evidence?.claims.get(key)?.[index];
      slots.set(key, index + 1);
      const historicalRow = !claim && preserved?.get(sectionKey)?.rows[row.position.row - 1];
      if (historicalRow && historicalRow.dependency) {
        historicalRow.uncertainKind = false;
        continue;
      }
      const lastDependencyGroup = row.heading === "Dependencies" && row.group === section.lastGroup;
      const line = row.text.split("\n", 1)[0]!;
      const { ref, opaqueLabel } = terminalReference(line, evidence);
      if (lastDependencyGroup) {
        const dependencyClaim = evidence?.dependencyRows.has(JSON.stringify([sectionKey, row.text]));
        const earlierGroup = section.rows.some((other) => other.heading === row.heading && other.group !== row.group);
        const label = ref?.[2];
        const labelId = label && decodeTrackerRef(label);
        const tracker = ref?.[1] || ref?.[3] || (labelId && evidence?.trackerTitle(labelId, line.slice(0, ref!.index)));
        const nativeDependency = dependencyClaim || (!claim && recognizeDependencies);
        if (!committed && (dependencyClaim || (nativeDependency && !tracker))) continue;
        const historical = committed && !dependencyClaim && claim?.kind !== "item" && evidence?.historicalDependency(row.text);
        const competingClaims = (dependencyClaim || historical) && tracker;
        if (committed && claim?.kind !== "item" && (!tracker || earlierGroup || competingClaims)) {
          if (nativeDependency || historical) {
            row.dependency = true;
            if (evidence && !earlierGroup && (label || opaqueLabel) && (competingClaims || !(dependencyClaim && exactReorder()))) {
              row.uncertainKind = true;
              row.possibleTracker = labelId;
            }
            continue;
          }
        }
      }
      if (claim?.kind === "item" && !committed) row.ids = claim.ids;
      if (!ref) {
        if (claim?.kind === "item") row.ids = claim.ids;
        else if (opaqueLabel) row.opaqueLabel = true;
        continue;
      }
      const pair = pairedReference(line, ref);
      if (committed && claim?.ids.length === 2 && (!pair ||
        (exactReorder() && !evidence?.trackerTitle(pair.ids[1], pair.singletonTitle)))) row.ids = claim.ids;
      row.reference = ref[3] ? { issue: ref[3].toLowerCase() } : { id: decodeTrackerRef((ref[1] ?? ref[2])!) };
      if ("id" in row.reference) standalone.add(row.reference.id);
      else if (committed && !pair?.linked) {
        const citation = evidence?.citationIds(row.reference.issue, line.slice(0, ref.index), row.heading);
        if (citation) {
          row.citation = { exact: citation.exact !== undefined, ids: citation.exact ?? citation.all };
          if (citation.exact?.length === 1) standalone.add(citation.exact[0]!);
        }
      }
      rows.push({ row, pair });
    }
  }
  for (const { row, pair } of rows) {
    if (row.ids.length) continue;
    if (pair && !(row.citation?.exact && row.citation.ids.length === 1)) {
      const verdict = pair.linked || evidence?.hasPair(pair, row.heading, committed, standalone.has(pair.ids[0]));
      if (verdict) {
        row.ids = pair.ids;
        continue;
      }
      if (committed && evidence && verdict === undefined) row.possibleDelivery = pair.ids[0];
    }
    const reference = row.reference!;
    if ("id" in reference) row.ids = [reference.id];
    else if (pair && row.possibleDelivery) row.ids = [pair.ids[1]];
  }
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

/** Prefer a direct or uniquely corroborated identity when pairing presentation rows. */
function citationWitness(row: Row): string | undefined {
  return row.ids[0] ?? (row.citation?.exact && row.citation.ids.length === 1 ? row.citation.ids[0] : undefined);
}

/** Recognize each document's presentation groups from its own headings and repeated bullets. */
function presentationAliases(section: Section, evidence?: RenderedEvidence): Map<Row, Row> {
  const appearances = new Map<string, { rows: Row[]; citationTag: string }>();
  for (const row of section.rows) {
    if (!row.reference || !("issue" in row.reference) || row.ids.length > 1) continue;
    const citationTag = row.reference.issue.replace("https://github.com/", "gh:").replace("/issues/", "#");
    const group = appearances.get(row.text) ?? { rows: [], citationTag };
    group.rows.push(row);
    appearances.set(row.text, group);
  }
  const aliases = new Map<Row, Row>();
  /** Each extra group can claim a representative at most once per occurrence. */
  const bind = (extras: Row[], entries: Row[], labels: boolean): void => {
    for (const [extra, entry] of matchOccurrences(extras, entries, (row) => citationWitness(row) ?? "")) {
      const extraId = citationWitness(extra);
      const entryId = citationWitness(entry);
      if (extraId && entryId && extraId !== entryId) continue;
      const witnessed = extra.ids[0] && extra.ids[0] === entry.ids[0];
      const tagged = labels && evidence && extraId && extraId === entryId && evidence.hasLabels(extraId, extra.heading, entry.heading);
      if (!witnessed && !tagged) extra.possiblePresentation = true;
      if (!entryId && extraId) {
        entry.ids = extra.ids;
        entry.citation = extra.citation;
      }
      aliases.set(extra, entry);
    }
  };
  for (const { rows, citationTag } of appearances.values()) {
    const ordinary = rows.filter((row) => !row.breakingPresentation);
    const confirmed = ordinary.filter((row) => row.heading.toLowerCase() === citationTag);
    for (const entries of groupRows(ordinary, (row) => row.group).values()) {
      if (entries[0]!.heading.toLowerCase() !== citationTag) bind(entries, confirmed, true);
    }
    const duplicate = rows.filter((row) => row.breakingPresentation);
    bind(duplicate, ordinary.filter((row) => !aliases.has(row)), false);
  }
  return aliases;
}

/** A physical group in one occurrence of a release. */
function rowScope(row: Row): string {
  return JSON.stringify([row.releaseKey, row.group]);
}

/** Scope identical prose to the same group within the same release occurrence. */
function scopedRowText(row: Row): string {
  return JSON.stringify([rowScope(row), row.text]);
}

/** Reserve IDs in every physical group represented by an ordinary row. */
function rowSlots(sections: Map<string, Section>, aliases: Map<Row, Row>) {
  const scopes = new Map<Row, Set<Set<string>>>();
  const groups = new Map<string, Set<string>>();
  for (const { rows } of sections.values()) {
    for (const row of rows) {
      const scope = rowScope(row);
      const occupied = groups.get(scope) ?? new Set<string>();
      groups.set(scope, occupied);
      const owner = aliases.get(row) ?? row;
      const presentations = scopes.get(owner) ?? new Set<Set<string>>();
      presentations.add(occupied);
      scopes.set(owner, presentations);
    }
  }
  /** Test whether an independent row still has room for this identity. */
  const free = (row: Row, id: string): boolean => [...scopes.get(row)!].every((occupied) => !occupied.has(id));
  /** Keep a row's witnesses visible to subsequent claims from any citation. */
  const assign = (row: Row, ids: string[]): void => {
    row.ids = ids;
    for (const occupied of scopes.get(row)!) for (const id of ids) occupied.add(id);
  };
  for (const row of scopes.keys()) assign(row, row.ids);
  return { free, assign };
}

/** Match issue-link occurrences by exact prose before reconciling residual rows for each URL. */
function reconcileIssueRows(before: Map<string, Section>, after: Map<string, Section>, evidence?: RenderedEvidence): boolean {
  const presentations = { before: new Map<Row, Row>(), after: new Map<Row, Row>() };
  const renderedIds = new Set([...after.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
  const issues = new Map<string, { before: Row[]; after: Row[] }>();
  for (const [side, sections] of [["before", before], ["after", after]] as const) {
    for (const section of sections.values()) {
      const aliases = presentationAliases(section, evidence);
      for (const [extra, entry] of aliases) presentations[side].set(extra, entry);
      for (const row of section.rows) {
        if (aliases.has(row) || !row.reference || !("issue" in row.reference) || row.ids.length > 1) continue;
        const { issue } = row.reference;
        const group = issues.get(issue) ?? { before: [], after: [] };
        group[side].push(row);
        issues.set(issue, group);
      }
    }
  }
  if (!issues.size) return false;
  const oldSlots = rowSlots(before, presentations.before);
  const newSlots = rowSlots(after, presentations.after);
  const historical = [...issues.values()].flatMap((group) => group.before);
  for (const exact of [true, false]) {
    for (const row of historical) {
      if (row.ids.length || row.citation?.exact !== exact) continue;
      const ids = row.citation.ids.filter((id) => oldSlots.free(row, id));
      if (ids.length === 1) oldSlots.assign(row, ids);
      else if (ids.length > 1) row.possibleCitations = ids;
    }
  }
  for (const [issue, group] of issues) {
    let occurrences = 0;
    /** Give an unwitnessed row its own identity without deduplicating on the display URL. */
    const fallback = (): string[] => {
      occurrences++;
      return [occurrences === 1 ? issue : `${issue} [occurrence ${occurrences}]`];
    };
    const available = new Set(group.after);
    const unmatched = new Set(group.before);
    /** Whether a row already carries a tracker witness. */
    const known = (row: Row): boolean => row.ids.length > 0;
    /** Whether a row still needs identity evidence. */
    const unknown = (row: Row): boolean => !known(row);
    /** Match each occurrence once and carry known identity across an unchanged row. */
    const match = (key: (row: Row) => string, includeOld: (row: Row) => boolean, includeNew: (row: Row) => boolean): void => {
      const byKey = groupRows([...available].filter(includeNew), key);
      for (const row of unmatched) {
        if (!includeOld(row)) continue;
        const candidates = byKey.get(key(row)) ?? [];
        const index = candidates.findIndex((next) =>
          (known(row) || oldSlots.free(row, next.ids[0]!)) && (known(next) || newSlots.free(next, row.ids[0]!)));
        if (index < 0) continue;
        const next = candidates.splice(index, 1)[0]!;
        if (known(row)) newSlots.assign(next, row.ids);
        else oldSlots.assign(row, next.ids);
        available.delete(next);
        unmatched.delete(row);
      }
    };
    match((row) => JSON.stringify([scopedRowText(row), row.ids[0]]), known, known);
    match(scopedRowText, known, unknown);
    match((row) => row.ids[0]!, known, known);
    for (const row of available) if (unknown(row)) newSlots.assign(row, fallback());
    match(scopedRowText, unknown, known);
    match((row) => row.text, unknown, known);
    const remaining = [...available];
    for (const row of unmatched) {
      if (known(row)) continue;
      const index = remaining.findIndex((next) => oldSlots.free(row, next.ids[0]!));
      if (index >= 0) oldSlots.assign(row, remaining.splice(index, 1)[0]!.ids);
    }
    for (const rows of groupRows(group.before, rowScope).values()) {
      const residual = rows.filter(unknown);
      const possible = new Set(residual.flatMap((row) =>
        (row.possibleCitations ?? []).filter((id) => renderedIds.has(id) && oldSlots.free(row, id))));
      // One available identity can explain one ordinary occurrence in this group.
      let slots = possible.size;
      for (const row of residual) {
        if (slots && row.possibleCitations?.some((id) => possible.has(id) && oldSlots.free(row, id))) slots--;
        else oldSlots.assign(row, fallback());
      }
    }
  }
  for (const aliases of Object.values(presentations)) {
    for (const [extra, entry] of aliases) extra.ids = entry.ids;
  }
  const retained = groupRows([...presentations.after.keys()], scopedRowText);
  return [...presentations.before.keys()].some((row) => {
    const counterpart = retained.get(scopedRowText(row))?.pop();
    return !counterpart && row.possiblePresentation === true;
  });
}

/** Index physical bullets or all their item occurrences in document order. */
function rowsByKey(rows: Row[], perItem = false): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const keys = perItem && row.ids.length ? Array.from(new Set(row.ids), (id) => JSON.stringify(id)) : [row.key];
    for (const key of keys) {
      const matches = grouped.get(key) ?? [];
      matches.push(row);
      grouped.set(key, matches);
    }
  }
  return grouped;
}

/** Carry only occurrences without a counterpart in their own release to cross-release matching. */
function retainUnmatched(target: Map<string, Row[]>, rows: Map<string, Row[]>, local: Map<string, Row[]>): void {
  for (const [key, occurrences] of rows) {
    const matched = new Set(matchOccurrences(occurrences, local.get(key) ?? [], (row) => row.group).map(([row]) => row));
    const unmatched = occurrences.filter((row) => !matched.has(row));
    if (!unmatched.length) continue;
    const queued = target.get(key) ?? [];
    for (const row of unmatched) queued.push(row);
    target.set(key, queued);
  }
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

/** Compare rendered item sets and pair row occurrences locally before finding release moves. */
export function observeCheckDrift(committed: string, generated: string, recognizeDependencies = true, evidence?: RenderedEvidence) {
  const { sections: before, outsideSections: beforeOutside } = readSections(normalizeLineEndings(committed));
  const { sections: after, outsideSections: afterOutside } = readSections(normalizeLineEndings(generated));
  let reordered: boolean | undefined;
  /** Check visible equality of entries only when the receipt needs order evidence. */
  const exactReorder = (): boolean => reordered ??= JSON.stringify(beforeOutside) === JSON.stringify(afterOutside)
    && isEntryReorder(committed, generated);
  identifyRows(before, evidence, recognizeDependencies, true, exactReorder);
  const preserved = evidence?.prepend
    ? new Map([...before].filter(([key, section]) => section.text === after.get(key)?.text))
    : undefined;
  identifyRows(after, evidence, recognizeDependencies, false, exactReorder, preserved);
  const uncertainPresentation = reconcileIssueRows(before, after, evidence);
  const oldRows = [...before.values()].flatMap(({ rows }) => rows);
  const newRows = [...after.values()].flatMap(({ rows }) => rows);
  for (const row of [...oldRows, ...newRows]) row.key = JSON.stringify(row.ids[0] ?? [row.text]);
  const beforeIds = new Set(oldRows.flatMap(({ ids }) => ids));
  const afterIds = new Set(newRows.flatMap(({ ids }) => ids));
  const possibleBefore = new Set(oldRows.flatMap((row) => [
    ...(row.possibleCitations ?? []), ...(row.possibleDelivery ? [row.possibleDelivery] : []),
    ...(row.possibleTracker && afterIds.has(row.possibleTracker) ? [row.possibleTracker] : []),
  ]));
  const itemsAdded = [...afterIds].filter((id) => !beforeIds.has(id) && !possibleBefore.has(id)).length;
  const retainedText = groupRows(newRows, (row) => row.text);
  const membershipUncertain = uncertainPresentation || oldRows.some((row) => row.uncertainKind || (row.opaqueLabel && !retainedText.get(row.text)?.pop()))
    || [...possibleBefore].some((id) => !beforeIds.has(id));
  const labels = releaseLabels([...before.values(), ...after.values()]);
  /** Retrieve the sample for a specific release occurrence. */
  const displaySection = (key: string, name: string): string => labels.get(sampleLabel(name))!.get(key)!;
  const itemsRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).length;
  const affectedSections: string[] = [];
  const movedRows: RowMove[] = [];
  const unmatchedBefore = new Map<string, Row[]>();
  const unmatchedAfter = new Map<string, Row[]>();
  let rowsMoved = 0;
  let rowsReassigned = 0;

  /** Count every move and only materialize printable positions for sample rows. */
  const recordMove = (old: Row, next: Row, reassigned: boolean, ids: string[]): void => {
    if (!reassigned && old.position.row === next.position.row) return;
    rowsMoved++;
    if (reassigned) rowsReassigned++;
    /** Copy a coordinate into the bounded receipt. */
    const position = (row: Row): RowPosition => ({ ...row.position, section: displaySection(row.releaseKey, row.position.section) });
    if (movedRows.length < SAMPLE_LIMIT) {
      const items = ids.map((id) => sampleLabel(id));
      movedRows.push({ item: items[0] ?? null, ...(items.length > 1 ? { items } : {}), before: position(old), after: position(next) });
    }
  };

  /** Match visible bullets within a release and queue each unmatched item separately. */
  const compareSection = (oldSection: Row[], newSection: Row[]): void => {
    const oldRows = rowsByKey(oldSection);
    const newRows = rowsByKey(newSection);
    for (const [key, old] of oldRows) {
      const next = newRows.get(key) ?? [];
      for (const [previous, current] of matchOccurrences(old, next, (row) => row.group)) {
        recordMove(previous, current, false, previous.ids.filter((id) => current.ids.includes(id)));
      }
    }
    const oldItems = rowsByKey(oldSection, true);
    const newItems = rowsByKey(newSection, true);
    retainUnmatched(unmatchedBefore, oldItems, newItems);
    retainUnmatched(unmatchedAfter, newItems, oldItems);
  };

  // Compare common section order separately so inserting a release leaves later sections alone.
  const commonBefore = [...before.keys()].filter((key) => after.has(key));
  const commonAfter = [...after.keys()].filter((key) => before.has(key));
  const reorderedSections = new Set(commonBefore.filter((key, index) => key !== commonAfter[index]));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const next = after.get(key);
    if (old?.text !== next?.text || reorderedSections.has(key)) {
      affectedSections.push(displaySection(key, (next ?? old)!.name));
    }
    compareSection(old?.rows ?? [], next?.rows ?? []);
  }
  // Group by physical endpoints so two paired identities moving together count once.
  const transitions = new Map<Row, Map<Row, string[]>>();
  for (const [key, old] of unmatchedBefore) {
    const next = unmatchedAfter.get(key) ?? [];
    const paired = Math.min(old.length, next.length);
    for (let index = 0; index < paired; index++) {
      const previous = old[index]!;
      const current = next[index]!;
      const destinations = transitions.get(previous) ?? new Map<Row, string[]>();
      const ids = destinations.get(current) ?? [];
      const id = previous.ids.find((candidate) => JSON.stringify(candidate) === key);
      if (id !== undefined) ids.push(id);
      destinations.set(current, ids);
      transitions.set(previous, destinations);
    }
  }
  // Prioritize these moves over position shifts inside a release.
  const withinSections = movedRows.splice(0);
  for (const [old, destinations] of transitions) {
    for (const [next, ids] of destinations) recordMove(old, next, true, ids);
  }
  movedRows.push(...withinSections.slice(0, SAMPLE_LIMIT - movedRows.length));

  return {
    items_added: itemsAdded,
    items_removed: itemsRemoved,
    sections_changed: affectedSections.length,
    rows_moved: rowsMoved,
    rows_reassigned: rowsReassigned,
    membership_changed: itemsAdded > 0 || itemsRemoved > 0,
    ...(membershipUncertain ? { membership_uncertain: true as const } : {}),
    order_only: !membershipUncertain && rowsMoved > 0 && rowsReassigned === 0
      && exactReorder(),
    affected_sections: affectedSections.slice(0, SAMPLE_LIMIT),
    moved_rows: movedRows,
  };
}

/** Format exact counts before the smaller text samples. */
function formatObservation(drift: ReturnType<typeof observeCheckDrift>): string {
  const sections = drift.affected_sections.slice(0, TEXT_LIMIT).join(", ");
  const moves = drift.moved_rows.slice(0, TEXT_LIMIT).map(({ item, items, before, after }, index) =>
    `${items?.join(" + ") ?? item ?? "Row"} ${before.section} #${before.row} → ${index < drift.rows_reassigned ? after.section + " " : ""}#${after.row}`);
  return [
    `Drift: ${drift.items_added} added, ${drift.items_removed} removed, sections changed: ${drift.sections_changed}, rows moved: ${drift.rows_moved} (${drift.rows_reassigned} across releases). Membership changed: ${drift.membership_changed}.${drift.membership_uncertain ? " Some historical membership is uncertain." : ""} Order-only: ${drift.order_only}.`,
    ...(sections ? [`Sections: ${sections}${drift.sections_changed > TEXT_LIMIT ? ", …" : ""}.`] : []),
    ...(moves.length ? [`Moved: ${moves.join(" | ")}${drift.rows_moved > TEXT_LIMIT ? " | …" : ""}.`] : []),
  ].join("\n");
}

/** Retain the renderer's exact title and identifiers for its real paired claims. */
function recordPairClaim(claim: string, titles: Map<string, Set<string>>): void {
  const ref = [...claim.matchAll(TERMINAL_REF)].at(-1);
  const pair = ref && pairedReference(claim, ref);
  if (!pair) return;
  const key = JSON.stringify(pair.ids);
  const matches = titles.get(key) ?? new Set<string>();
  matches.add(pair.title);
  titles.set(key, matches);
}

/** Resolve the same evidence for both output hosts without conflating current and committed claims. */
function renderedEvidence(options: WriteChangelogOptions): RenderedEvidence {
  const current = new Map<string, Set<string>>();
  const former = new Map<string, Set<string>>();
  const source = new Map<string, PmItem[]>();
  const singletons = new Map<string, { titles: Set<string>; headings: Set<string> }>();
  const projection = {
    entryFrom: options.entryFrom, sectionBy: options.sectionBy, conventional: options.conventional,
    statusRegistry: options.statusRegistry, breakingChanges: options.breakingChanges,
  };
  const lines = new Map<number, RowClaim>();
  for (const item of options.items) {
    if (!item.id) continue;
    const id = item.id.toLowerCase();
    const records = source.get(id) ?? [];
    records.push(item);
    source.set(id, records);
  }
  const rendered = createChangelog(options, ({ kind, items, claim, line }) => {
    if (kind !== "item" && kind !== "dependency") return;
    lines.set(line, { kind, ids: items.flatMap((item) => item.id ? [item.id.toLowerCase()] : []) });
    if (kind === "item" && items.length === 2) recordPairClaim(claim, current);
  });
  const slots = indexClaims(rendered.markdown, lines);

  type CitationWitness = { all: Set<string>; groups: Map<string, Set<string>> };
  type Citation = { all: Set<string>; prose: Map<string, CitationWitness> };
  let issueIds: Map<string, Citation> | undefined;
  /** Resolve citation aliases by rendered prose and group, then by the citation itself. */
  const citationIds = (issue: string, title: string, heading: string) => {
    if (!issueIds) {
      const identities = new Map<string, Citation>();
      const items = (options.items as PairingItem[]).map((item) => ({
        ...item, status: options.sectionBy === "status" ? item.status ?? "closed" : "closed",
        dependencies: [], [frozenPairingSource]: undefined,
      }));
      createChangelog({ ...projection, items, includeStatuses: items.map(({ status }) => status), itemRefStyle: "github" },
        ({ kind, items, claim, section }) => {
          if (kind !== "item" || !items[0]?.id) return;
          const ref = [...claim.matchAll(TERMINAL_REF)].at(-1);
          if (!ref?.[3]) return;
          const key = ref[3].toLowerCase();
          const title = claim.slice(0, ref.index);
          const citation = identities.get(key) ?? { all: new Set<string>(), prose: new Map<string, CitationWitness>() };
          const witness = citation.prose.get(title) ?? { all: new Set<string>(), groups: new Map<string, Set<string>>() };
          const heading = groupHeading(section);
          const ids = witness.groups.get(heading) ?? new Set<string>();
          const id = items[0].id.toLowerCase();
          ids.add(id);
          witness.all.add(id);
          witness.groups.set(heading, ids);
          citation.all.add(id);
          citation.prose.set(title, witness);
          identities.set(key, citation);
        });
      issueIds = identities;
    }
    const citation = issueIds.get(issue);
    const witness = citation?.prose.get(title);
    const exact = witness && [...(witness.groups.get(heading) ?? witness.all)];
    return { exact, all: [...(citation?.all ?? [])] };
  };

  /** Render each candidate in isolation to recover its native standalone prose and groups. */
  const singletonFor = (id: string, sectionBy = options.sectionBy) => {
    const key = JSON.stringify([id, sectionBy]);
    const cached = singletons.get(key);
    if (cached) return cached;
    const witness = { titles: new Set<string>(), headings: new Set<string>() };
    for (const record of source.get(id) ?? []) {
      const single = { ...record, status: "closed", dependencies: [], [frozenPairingSource]: undefined };
      createChangelog({ ...projection, sectionBy, items: [single], itemRefStyle: "label" }, ({ claim, section }) => {
        const reference = [...claim.matchAll(OPAQUE_REF)].at(-1);
        if (reference) witness.titles.add(claim.slice(0, reference.index));
        witness.headings.add(groupHeading(section));
      });
    }
    singletons.set(key, witness);
    return witness;
  };

  let historicalNotes: Set<string> | undefined;
  /** Look for an exact renderer claim from reachable Git history when the current window dropped a note. */
  const historicalDependency = (text: string): boolean => {
    if (!options.gitCwd) return false;
    if (!historicalNotes) {
      historicalNotes = new Set<string>();
      createChangelog({ items: [], gitCwd: options.gitCwd, itemUrlBase: options.itemUrlBase, dependencyUpdates: true },
        ({ kind, claim }) => { if (kind === "dependency") historicalNotes!.add(claim); });
    }
    return historicalNotes.has(text);
  };

  /** Confirm historical plain pairs from evidence about the committed occurrence. */
  const hasPair: PairEvidence = (pair, heading, committed, independentDelivery) => {
    const key = JSON.stringify(pair.ids);
    const titles = current.get(key);
    if (!committed) return titles?.has(pair.title) === true;
    const [deliveryId, mirrorId] = pair.ids;
    const mirrors = (source.get(mirrorId) ?? []).filter((mirror) =>
      (mirror.author === "pm-github" || mirror.github_import === true) && releaseIssueUrl(mirror) !== undefined);
    const singleton = singletonFor(mirrorId);
    const separateGroup = heading !== "" && singleton.headings.size > 0 && !singleton.headings.has(heading);
    const knownSingleton = singleton.titles.has(pair.singletonTitle);
    if (knownSingleton && independentDelivery) return false;
    const upstream = pair.upstream !== undefined && mirrors.some((mirror) => releaseIssueUrl(mirror) === pair.upstream);
    if (upstream) return true;
    const deliveries = source.get(deliveryId) ?? [];
    if (!source.has(mirrorId) && !independentDelivery && deliveries.length) {
      const delivery = singletonFor(deliveryId);
      const linked = deliveries.some((item) => relatedDependencies(item).some(({ id }) => id.toLowerCase() === mirrorId));
      if (delivery.headings.has(heading) && delivery.titles.has(pair.title)) return linked || undefined;
      if (linked) return undefined;
    }
    if (!former.has(key)) {
      const groups = new Set<string>();
      former.set(key, groups);
      for (const delivery of deliveries) {
        for (const mirror of mirrors) {
          const items = [{ ...delivery, status: "closed" }, {
            ...mirror, status: "closed",
            dependencies: [...relatedDependencies(mirror), { id: delivery.id!, kind: "related" as const }],
          }];
          createChangelog({ ...projection, items, itemRefStyle: "label" }, ({ kind, items, section }) => {
            if (kind === "item" && items.length === 2) groups.add(groupHeading(section));
          });
        }
      }
    }
    const formerGroups = former.get(key)!;
    if (formerGroups.has(heading)) return separateGroup || undefined;
    if (singleton.headings.has(heading) && (knownSingleton || formerGroups.size)) return false;
    if (titles) return undefined;
    if (knownSingleton && !separateGroup) return false;
    if (deliveries.length || independentDelivery || !mirrors.length) return false;
    // A surviving mirror can corroborate an old delivery group. A dangling
    // relationship also preserves uncertainty if both could use the same group.
    if (separateGroup) return true;
    return mirrors.some((mirror) => relatedDependencies(mirror).some(({ id }) => id.toLowerCase() === deliveryId))
      ? undefined : false;
  };
  /** Confirm both historical label headings through the source item's label rendering. */
  const hasLabels = (id: string, left: string, right: string): boolean => {
    const labels = singletonFor(id, "label").headings;
    return labels.has(left) && labels.has(right);
  };
  return { ...slots, hasPair, citationIds, historicalDependency, hasLabels, trackerTitle: (id, title) => singletonFor(id).titles.has(title),
    hasId: (id) => source.has(id), prepend: options.mode === "prepend" };
}

/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export function describeCheckDrift(
  committed: string, generated: string, options: WriteChangelogOptions,
  parsed: RegenerationOptions, invocation: readonly string[],
) {
  // Only category layout reserves this heading. Other layouts need an exact
  // Git claim because a tracker type or label can have the same name.
  const recognizeDependencies = (options.sectionBy ?? "category") === "category";
  const drift = observeCheckDrift(committed, generated, recognizeDependencies, renderedEvidence(options));
  const { classification, changedIn, comparedVersion } = diagnoseCheckDrift(committed, generated, RENDERING_VERSION,
    HISTORICAL_RENDERING_VERSIONS.map((version) => ({
      version, changedIn: RENDERING_PROFILES[version].changedIn,
      render: () => writeChangelog({ ...options, check: true }, version).markdown,
    })));
  const upgrade = classification === "rendering_changed";
  const guidance = upgrade || drift.order_only ? regenerationCommand(parsed, invocation) : undefined;
  const cause = upgrade
    ? ` The generator's rendering changed in ${changedIn} (matches rendering profile ${comparedVersion}), so`
    : drift.order_only ? " Entry order differs without proof of a rendering-version upgrade; a completed_at edit or manual reorder can cause this." : "";
  const message = `${formatObservation(drift)}\nDrift classification: ${classification}.${cause}${upgrade ? " this is a one-time regeneration after a pm-changelog upgrade." : ""}`;
  const details = {
    drift,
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
  return { classification, message, details, guidance };
}
