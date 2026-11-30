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
  key: string; ids: string[]; position: RowPosition; text: string; line: number; group: string; dependencyHeading: boolean;
  reference?: { line: string; id: string } | { line: string; issue: string };
};
/** A physical transition can carry both item identities from a paired bullet. */
type RowMove = { item: string | null; items?: string[]; before: RowPosition; after: RowPosition };
/** Distinct section occurrences preserve duplicate headings in existing Markdown. */
type Section = { name: string; text: string; rows: Row[]; lastGroup: string };
/** The two identities and exact prose at an ambiguous paired trailer. */
type PairedReference = { ids: [string, string]; title: string; singletonTitle: string; linked: boolean };
/** A generated row needs current evidence. A committed row can use source evidence too. */
type PairEvidence = (pair: PairedReference, committed: boolean, independentDelivery: boolean) => boolean;
/** Renderer proof of each physical bullet and the tracker identities it represents. */
type RowClaim = { kind: "item" | "dependency"; ids: string[] };
/** Slot evidence is shared by the standalone CLI and pm host. */
type RenderedEvidence = ReturnType<typeof indexClaims> & {
  hasPair: PairEvidence;
  issueId: (issue: string, title: string) => string | undefined;
  hasSingleton: (id: string, title: string) => boolean;
};

/** Generated identifiers can be plain labels, TOON links, or GitHub links. */
const TRACKER_ID = String.raw`[\p{L}\p{N}](?:[^\s()[\]\\]|\\[\\\x60*_[\]()#|>])*`;
const TRACKER_REF = String.raw` \((?:\[(${TRACKER_ID})\]\([^\s)]+\.toon\)|(${TRACKER_ID}))\)`;
const ISSUE_REF = String.raw` \(\[#[0-9]+\]\((https://github\.com/[^/\s]+/[^/\s]+/issues/[0-9]+)\)\)`;
// Generated metadata, links and previews have distinct prefixes and escape
// embedded references. A prefix check avoids scanning the whole trailer for every candidate.
const ROW_TRAILER = String.raw`(?=$| _| \[link\]\(| — )`;
const PAIRED_REFS = new RegExp(TRACKER_REF + TRACKER_REF + "(?:" + ISSUE_REF + ")?" + ROW_TRAILER, "gu");
const TERMINAL_REF = new RegExp("(?:" + TRACKER_REF + "|" + ISSUE_REF + ")" + ROW_TRAILER, "gu");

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
  };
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
  let dependencyHeading = false;
  for (const node of fromMarkdown(markdown).children) {
    const offset = node.position!.start.offset!;
    if (node.type === "heading" && node.depth <= 2) {
      if (active) active.text = markdown.slice(start, offset).replace(/\n\n$/, "\n");
      else outsideSections.push(markdown.slice(start, offset));
      active = undefined;
      start = offset;
      group = "";
      dependencyHeading = false;
      groups.clear();
      const heading = /^##[ \t]+(.+)$/.exec(markdown.slice(offset, node.position!.end.offset!))?.[1];
      if (node.depth === 2 && heading) {
        const label = normalizeReleaseHeadingKey(heading);
        const occurrence = (occurrences.get(label) ?? 0) + 1;
        occurrences.set(label, occurrence);
        active = { name: heading.trim(), text: "", rows: [], lastGroup: "" };
        sections.set(JSON.stringify([label, occurrence]), active);
      }
    }
    if (active && node.type === "heading" && node.depth === 3) {
      const heading = markdown.slice(offset, node.position!.end.offset!);
      const occurrence = (groups.get(heading) ?? 0) + 1;
      groups.set(heading, occurrence);
      group = JSON.stringify([heading, occurrence]);
      active.lastGroup = group;
      dependencyHeading = heading === "### Dependencies";
    }
    if (active && node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const position = item.position!;
        const text = markdown.slice(position.start.offset!, position.end.offset!);
        if (!text.startsWith("- ")) continue;
        active.rows.push({ text, line: position.start.line, group, dependencyHeading, key: "", ids: [],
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
  const kinds = new Map<string, RowClaim["kind"]>();
  for (const [sectionKey, section] of readSections(markdown).sections) {
    for (const row of section.rows) {
      const claim = lines.get(row.line);
      if (!claim) continue;
      const location = JSON.stringify([sectionKey, row.group]);
      const key = JSON.stringify([location, row.text]);
      const atSlot = claims.get(key) ?? [];
      atSlot.push(claim);
      claims.set(key, atSlot);
      kinds.set(location, claim.kind);
    }
  }
  return { claims, kinds };
}

/** Attribute bullets using renderer row kinds and committed-side evidence independently. */
function identifyRows(sections: Map<string, Section>, evidence: RenderedEvidence | undefined, recognizeDependencies: boolean, committed: boolean) {
  const rows: Row[] = [];
  const slots = new Map<string, number>();
  const standalone = new Set<string>();
  const witnessed = new Set<string>();
  for (const [sectionKey, section] of sections) {
    for (const row of section.rows) {
      const location = JSON.stringify([sectionKey, row.group]);
      const key = JSON.stringify([location, row.text]);
      const index = slots.get(key) ?? 0;
      const claim = evidence?.claims.get(key)?.[index];
      slots.set(key, index + 1);
      const kind = claim?.kind ?? evidence?.kinds.get(location);
      if (claim?.kind === "dependency" || (!committed && kind === "dependency")) continue;
      if (claim?.kind === "item" && !committed) row.ids = claim.ids;
      const line = row.text.split("\n", 1)[0]!;
      const ref = [...line.matchAll(TERMINAL_REF)].at(-1);
      const tracker = ref?.[1] ?? ref?.[2];
      if (kind !== "item" && recognizeDependencies && row.dependencyHeading && row.group === section.lastGroup
        && !(tracker && evidence?.hasSingleton(decodeTrackerRef(tracker), line.slice(0, ref!.index)))) continue;
      if (!ref) {
        if (claim?.kind === "item") row.ids = claim.ids;
        continue;
      }
      if (committed && claim?.ids.length === 2 && !pairedReference(line, ref)) row.ids = claim.ids;
      row.reference = ref[3] ? { issue: ref[3].toLowerCase(), line } : { id: decodeTrackerRef((ref[1] ?? ref[2])!), line };
      if ("id" in row.reference) standalone.add(row.reference.id);
      else if (committed && !pairedReference(line, ref)) {
        const id = evidence?.issueId(row.reference.issue, line.slice(0, ref.index));
        if (id) {
          const slot = JSON.stringify([location, id]);
          if (!witnessed.has(slot)) row.ids = [id];
          witnessed.add(slot);
          standalone.add(id);
        }
      }
      rows.push(row);
    }
  }
  for (const row of rows) {
    if (row.ids.length) continue;
    const reference = row.reference!;
    const ref = [...reference.line.matchAll(TERMINAL_REF)].at(-1)!;
    const pair = pairedReference(reference.line, ref);
    // A verified terminal reference can identify one row without turning title prose into another item.
    if (pair && (pair.linked || evidence?.hasPair(pair, committed, standalone.has(pair.ids[0])))) row.ids = pair.ids;
    else if ("id" in reference) row.ids = [reference.id];
  }
}

/** Match issue-link occurrences by exact prose before reconciling residual rows for each URL. */
function reconcileIssueRows(before: Map<string, Section>, after: Map<string, Section>): void {
  const issues = new Map<string, { before: Row[]; after: Row[] }>();
  for (const [side, sections] of [["before", before], ["after", after]] as const) {
    for (const section of sections.values()) {
      for (const row of section.rows) {
        if (!row.reference || !("issue" in row.reference) || row.ids.length > 1) continue;
        const { issue } = row.reference;
        const group = issues.get(issue) ?? { before: [], after: [] };
        group[side].push(row);
        issues.set(issue, group);
      }
    }
  }
  for (const [issue, group] of issues) {
    let occurrences = 0;
    /** Give an unwitnessed row its own identity without deduplicating on the display URL. */
    const fallback = (): string[] => {
      occurrences++;
      return [occurrences === 1 ? issue : `${issue} [occurrence ${occurrences}]`];
    };
    for (const row of group.after) if (!row.ids.length) row.ids = fallback();
    const available = new Set(group.after);
    /** Match in document order without assigning the same generated occurrence twice. */
    const match = (key: (row: Row) => string, reserve = false): void => {
      const byKey = new Map<string, Row[]>();
      for (const row of [...available].reverse()) {
        const value = key(row);
        const stack = byKey.get(value) ?? [];
        stack.push(row);
        byKey.set(value, stack);
      }
      for (const row of group.before) {
        if (reserve !== (row.ids.length > 0)) continue;
        const next = byKey.get(key(row))?.pop();
        if (!next) continue;
        row.ids = next.ids;
        available.delete(next);
      }
    };
    match((row) => row.ids[0]!, true);
    match((row) => JSON.stringify([normalizeReleaseHeadingKey(row.position.section), row.group, row.text]));
    match((row) => row.text);
    const remaining = [...available];
    let cursor = 0;
    for (const row of group.before) {
      if (row.ids.length) continue;
      row.ids = remaining[cursor++]?.ids ?? fallback();
    }
  }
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
    const unmatched = occurrences.slice(local.get(key)?.length ?? 0);
    if (!unmatched.length) continue;
    const queued = target.get(key) ?? [];
    for (const row of unmatched) queued.push(row);
    target.set(key, queued);
  }
}

/** Keep hand-edited headings and long references within the diagnostic budget. */
function sampleLabel(value: string): string {
  const safe = normalizeUnicodeText(value).replace(/[\p{Cc}\u2028\u2029]/gu, " ");
  if (Buffer.byteLength(safe, "utf8") <= LABEL_BYTES) return safe;
  let bytes = Buffer.byteLength("…", "utf8");
  let prefix = "";
  for (const character of safe) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > LABEL_BYTES) break;
    prefix += character;
  }
  return prefix + "…";
}

/** Compare rendered item sets and pair row occurrences locally before finding release moves. */
export function observeCheckDrift(committed: string, generated: string, recognizeDependencies = true, evidence?: RenderedEvidence) {
  const { sections: before, outsideSections: beforeOutside } = readSections(normalizeLineEndings(committed));
  const { sections: after, outsideSections: afterOutside } = readSections(normalizeLineEndings(generated));
  identifyRows(before, evidence, recognizeDependencies, true);
  identifyRows(after, evidence, recognizeDependencies, false);
  reconcileIssueRows(before, after);
  for (const section of [...before.values(), ...after.values()]) {
    for (const row of section.rows) row.key = JSON.stringify(row.ids[0] ?? [row.text]);
  }
  const beforeIds = new Set([...before.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
  const afterIds = new Set([...after.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
  const itemsAdded = [...afterIds].filter((id) => !beforeIds.has(id)).length;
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
    const position = (row: RowPosition): RowPosition => ({ ...row, section: sampleLabel(row.section) });
    if (movedRows.length < SAMPLE_LIMIT) {
      const items = ids.map(sampleLabel);
      movedRows.push({ item: items[0] ?? null, ...(items.length > 1 ? { items } : {}), before: position(old.position), after: position(next.position) });
    }
  };

  /** Match visible bullets within a release and queue each unmatched item separately. */
  const compareSection = (oldSection: Row[], newSection: Row[]): void => {
    const oldRows = rowsByKey(oldSection);
    const newRows = rowsByKey(newSection);
    for (const [key, old] of oldRows) {
      const next = newRows.get(key) ?? [];
      const paired = Math.min(old.length, next.length);
      for (let index = 0; index < paired; index++) {
        const previous = old[index]!;
        const current = next[index]!;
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
      affectedSections.push(sampleLabel((next ?? old)!.name));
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
    order_only: rowsMoved > 0 && rowsReassigned === 0
      && JSON.stringify(beforeOutside) === JSON.stringify(afterOutside) && isEntryReorder(committed, generated),
    affected_sections: affectedSections.slice(0, SAMPLE_LIMIT),
    moved_rows: movedRows,
  };
}

/** Format exact counts before the smaller text samples. */
function formatObservation(drift: ReturnType<typeof observeCheckDrift>): string {
  const sections = drift.affected_sections.slice(0, TEXT_LIMIT).join(", ");
  const moves = drift.moved_rows.slice(0, TEXT_LIMIT).map(({ item, items, before, after }) =>
    `${items?.join(" + ") ?? item ?? "Row"} ${before.section} #${before.row} → ${before.section === after.section ? "" : after.section + " "}#${after.row}`);
  return [
    `Drift: ${drift.items_added} added, ${drift.items_removed} removed, sections changed: ${drift.sections_changed}, rows moved: ${drift.rows_moved} (${drift.rows_reassigned} across releases). Membership changed: ${drift.membership_changed}. Order-only: ${drift.order_only}.`,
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
  const singletonTitles = new Map<string, Set<string>>();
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

  let issueIds: Map<string, Set<string>> | undefined;
  /** A GitHub citation is an alias. Recover a tracker ID only from uniquely matching source prose. */
  const issueId = (issue: string, title: string): string | undefined => {
    if (!issueIds) {
      const identities = new Map<string, Set<string>>();
      const items = (options.items as PairingItem[]).map((item) => ({
        ...item, status: "closed", dependencies: [], [frozenPairingSource]: undefined,
      }));
      createChangelog({ items, entryFrom: options.entryFrom, itemRefStyle: "github" }, ({ kind, items, claim }) => {
        if (kind !== "item" || !items[0]?.id) return;
        const ref = [...claim.matchAll(TERMINAL_REF)].at(-1);
        if (!ref?.[3]) return;
        const key = JSON.stringify([ref[3].toLowerCase(), claim.slice(0, ref.index)]);
        const ids = identities.get(key) ?? new Set<string>();
        ids.add(items[0].id.toLowerCase());
        identities.set(key, ids);
      });
      issueIds = identities;
    }
    const ids = issueIds.get(JSON.stringify([issue, title]));
    return ids?.size === 1 ? ids.values().next().value : undefined;
  };

  /** Retain the renderer's standalone title evidence for a candidate mirror. */
  const titlesFor = (id: string, records: PmItem[]): Set<string> => {
    const cached = singletonTitles.get(id);
    if (cached) return cached;
    const titles = new Set<string>();
    for (const record of records) {
      createChangelog({ items: [{ ...record, status: "closed" }], entryFrom: options.entryFrom, itemRefStyle: "label" }, ({ claim }) => {
        const reference = [...claim.matchAll(TERMINAL_REF)].at(-1);
        if (reference) titles.add(claim.slice(0, reference.index));
      });
    }
    singletonTitles.set(id, titles);
    return titles;
  };

  /** Inspect the committed occurrence before applying any current pairing to it. */
  const hasPair: PairEvidence = (pair, committed, independentDelivery) => {
    const key = JSON.stringify(pair.ids);
    const titles = current.get(key);
    if (!committed) return titles?.has(pair.title) === true;
    const [deliveryId, mirrorId] = pair.ids;
    const mirrors = source.get(mirrorId) ?? [];
    const knownSingleton = titlesFor(mirrorId, mirrors).has(pair.singletonTitle);
    if (knownSingleton && (independentDelivery || !titles?.has(pair.title))) return false;
    // A verified surviving pair can change prose, but cannot take ownership of
    // a separately witnessed committed occurrence.
    if (titles) return true;
    const deliveries = source.get(deliveryId) ?? [];
    if (!former.has(key)) {
      former.set(key, new Set<string>());
      for (const delivery of deliveries) {
        for (const mirror of mirrors) {
          const items = [{ ...delivery, status: "closed" }, {
            ...mirror, status: "closed",
            dependencies: [...relatedDependencies(mirror), { id: delivery.id!, kind: "related" as const }],
          }];
          createChangelog({ items, entryFrom: options.entryFrom, itemRefStyle: "label" }, ({ kind, items, claim }) => {
            if (kind === "item" && items.length === 2) recordPairClaim(claim, former);
          });
        }
      }
    }
    if (former.get(key)!.has(pair.title)) return true;
    // A surviving attributed mirror can corroborate a deleted delivery label.
    // Prefer its dangling relationship. Older imports may retain only the label.
    return !deliveries.length && !independentDelivery && mirrors.some((mirror) =>
      (mirror.author === "pm-github" || mirror.github_import === true) && releaseIssueUrl(mirror) !== undefined
      && (relatedDependencies(mirror).some(({ id }) => id.toLowerCase() === deliveryId)
        || /^[\p{L}\p{N}]+-[\p{L}\p{N}_.-]+$/u.test(deliveryId)));
  };
  return { ...slots, hasPair, issueId, hasSingleton: (id, title) => titlesFor(id, source.get(id) ?? []).has(title) };
}

/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export function describeCheckDrift(
  committed: string, generated: string, options: WriteChangelogOptions,
  parsed: RegenerationOptions, invocation: readonly string[],
) {
  const recognizeDependencies = (options.sectionBy ?? "category") === "category" || options.dependencyUpdates === true;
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
