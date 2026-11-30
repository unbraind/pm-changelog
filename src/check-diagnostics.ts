import { fromMarkdown } from "mdast-util-from-markdown";
import { diagnoseCheckDrift, isEntryReorder, regenerationCommand, type RegenerationOptions } from "./check-drift.ts";
import { createChangelog, HISTORICAL_RENDERING_VERSIONS, normalizeReleaseHeadingKey, PREVIOUS_RENDERING_VERSION, RENDERING_PROFILES, RENDERING_VERSION, writeChangelog } from "./generator.ts";
import { normalizeLineEndings } from "./line-endings.ts";
import { projectLinkedDeliveries, relatedDependencies } from "./linked-deliveries.ts";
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
type Row = { key: string; ids: string[]; position: RowPosition };
/** Distinct section occurrences preserve duplicate headings in existing Markdown. */
type Section = { name: string; text: string; rows: Row[] };
/** Evidence that two adjacent plain identifiers belong to one rendered entry. */
type PairEvidence = (delivery: string, mirror: string, deliveryRow: string) => boolean;

/** Generated identifiers can be plain labels, TOON links, or GitHub links. */
const TRACKER_ID = String.raw`[\p{L}\p{N}](?:[^\s()[\]\\]|\\[\\\x60*_[\]()#|>])*`;
const TRACKER_REF = String.raw` \((?:\[(${TRACKER_ID})\]\([^\s)]+\.toon\)|(${TRACKER_ID}))\)`;
const ISSUE_REF = String.raw` \(\[#[0-9]+\]\((https://github\.com/[^/\s]+/[^/\s]+/issues/[0-9]+)\)\)`;
// Generated metadata, links and previews have distinct prefixes and escape
// embedded references. A prefix check avoids scanning the whole trailer for every candidate.
const ROW_TRAILER = String.raw`(?=$| _| \[link\]\(| — )`;
const PAIRED_REFS = new RegExp("(" + TRACKER_REF + ")" + TRACKER_REF + "(?:" + ISSUE_REF + ")?" + ROW_TRAILER, "gu");
const TERMINAL_REF = new RegExp("(?:" + TRACKER_REF + "|" + ISSUE_REF + ")" + ROW_TRAILER, "gu");

/** Undo Markdown escaping and use the tracker’s lowercased identifier spelling. */
function decodeTrackerRef(value: string): string {
  return value.replace(/\\([\\`*_[\]()#|>])/g, "$1").toLowerCase();
}

/** Read generated tracker references ahead of optional metadata, link and preview. */
function rowItemIds(line: string, hasPair: PairEvidence | undefined): string[] {
  const ref = [...line.matchAll(TERMINAL_REF)].at(-1);
  if (!ref) return [];
  const pair = [...line.matchAll(PAIRED_REFS)].at(-1);
  if (pair && pair.index + pair[0].length === ref.index + ref[0].length) {
    const [, deliveryRef, deliveryLink, deliveryLabel, mirrorLink, mirrorLabel, upstream] = pair;
    const first = decodeTrackerRef((deliveryLink ?? deliveryLabel)!);
    const second = decodeTrackerRef((mirrorLink ?? mirrorLabel)!);
    // A title can end in a tracker-shaped parenthesis. Require explicit
    // generated links or the same pair reported by the renderer's claim.
    if (deliveryLink || (mirrorLink && upstream) || hasPair?.(first, second, line.slice(0, pair.index + deliveryRef!.length))) {
      return [first, second];
    }
  }
  return [ref[3]?.toLowerCase() ?? decodeTrackerRef((ref[1] ?? ref[2])!)];
}

/** Read only top-level changelog bullets, leaving fences and nested prose out of row coordinates. */
function readSections(markdown: string, recognizeDependencies: boolean, hasPair: PairEvidence | undefined): { sections: Map<string, Section>; outsideSections: string[] } {
  const sections = new Map<string, Section>();
  const occurrences = new Map<string, number>();
  const outsideSections: string[] = [];
  let active: Section | undefined;
  let start = 0;
  let dependencies = false;
  for (const node of fromMarkdown(markdown).children) {
    const offset = node.position!.start.offset!;
    if (node.type === "heading" && node.depth <= 2) {
      if (active) active.text = markdown.slice(start, offset).replace(/\n\n$/, "\n");
      else outsideSections.push(markdown.slice(start, offset));
      active = undefined;
      start = offset;
      const heading = /^##[ \t]+(.+)$/.exec(markdown.slice(offset, node.position!.end.offset!))?.[1];
      if (node.depth === 2 && heading) {
        const label = normalizeReleaseHeadingKey(heading);
        const occurrence = (occurrences.get(label) ?? 0) + 1;
        occurrences.set(label, occurrence);
        active = { name: heading.trim(), text: "", rows: [] };
        sections.set(JSON.stringify([label, occurrence]), active);
      }
    }
    if (node.type === "heading" && node.depth <= 3) {
      dependencies = recognizeDependencies && markdown.slice(offset, node.position!.end.offset!) === "### Dependencies";
    }
    if (active && node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const entry = markdown.slice(item.position!.start.offset!, item.position!.end.offset!);
        if (!entry.startsWith("- ")) continue;
        const ids = dependencies ? [] : rowItemIds(entry.split("\n", 1)[0]!, hasPair);
        // A paired mirror can be introduced or removed without changing the delivery row's identity.
        const key = JSON.stringify(ids[0] ?? [entry]);
        active.rows.push({ key, ids, position: { section: active.name, row: active.rows.length + 1 } });
      }
    }
  }
  if (active) active.text = markdown.slice(start);
  else outsideSections.push(markdown.slice(start));
  return { sections, outsideSections };
}

/** Group occurrences by row identity, keeping document order within each group. */
function rowsByKey(rows: Row[]): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const matches = grouped.get(row.key) ?? [];
    matches.push(row);
    grouped.set(row.key, matches);
  }
  return grouped;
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
export function observeCheckDrift(committed: string, generated: string, recognizeDependencies = true, hasPair?: PairEvidence) {
  const { sections: before, outsideSections: beforeOutside } = readSections(normalizeLineEndings(committed), recognizeDependencies, hasPair);
  const { sections: after, outsideSections: afterOutside } = readSections(normalizeLineEndings(generated), recognizeDependencies, hasPair);
  const beforeIds = new Set([...before.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
  const afterIds = new Set([...after.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
  const itemsAdded = [...afterIds].filter((id) => !beforeIds.has(id)).length;
  const itemsRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).length;
  const affectedSections: string[] = [];
  const movedRows: { item: string | null; before: RowPosition; after: RowPosition }[] = [];
  const unmatchedBefore: Row[] = [];
  const unmatchedAfter: Row[] = [];
  let rowsMoved = 0;
  let rowsReassigned = 0;

  /** Count every move and only materialize printable positions for sample rows. */
  const recordMove = (old: Row, next: Row, reassigned: boolean): void => {
    if (!reassigned && old.position.row === next.position.row) return;
    rowsMoved++;
    if (reassigned) rowsReassigned++;
    /** Copy a coordinate into the bounded receipt. */
    const position = (row: RowPosition): RowPosition => ({ ...row, section: sampleLabel(row.section) });
    if (movedRows.length < SAMPLE_LIMIT) {
      movedRows.push({ item: old.ids.length ? sampleLabel(old.ids[0]!) : null, before: position(old.position), after: position(next.position) });
    }
  };

  /** Consume pairs in stable order and retain unmatched occurrences for release matching. */
  const compareRows = (oldSection: Row[], newSection: Row[], reassigned: boolean): void => {
    const oldRows = rowsByKey(oldSection);
    const newRows = rowsByKey(newSection);
    for (const key of new Set([...oldRows.keys(), ...newRows.keys()])) {
      const old = oldRows.get(key) ?? [];
      const next = newRows.get(key) ?? [];
      const paired = Math.min(old.length, next.length);
      for (let index = 0; index < paired; index++) recordMove(old[index]!, next[index]!, reassigned);
      if (!reassigned) {
        unmatchedBefore.push(...old.slice(paired));
        unmatchedAfter.push(...next.slice(paired));
      }
    }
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
    compareRows(old?.rows ?? [], next?.rows ?? [], false);
  }
  // Prioritize moves across release boundaries over position shifts inside a release.
  const withinSections = movedRows.splice(0);
  compareRows(unmatchedBefore, unmatchedAfter, true);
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
  const moves = drift.moved_rows.slice(0, TEXT_LIMIT).map(({ item, before, after }) =>
    `${item ?? "Row"} ${before.section} #${before.row} → ${before.section === after.section ? "" : after.section + " "}#${after.row}`);
  return [
    `Drift: ${drift.items_added} added, ${drift.items_removed} removed, sections changed: ${drift.sections_changed}, rows moved: ${drift.rows_moved} (${drift.rows_reassigned} across releases). Membership changed: ${drift.membership_changed}. Order-only: ${drift.order_only}.`,
    ...(sections ? [`Sections: ${sections}${drift.sections_changed > TEXT_LIMIT ? ", …" : ""}.`] : []),
    ...(moves.length ? [`Moved: ${moves.join(" | ")}${drift.rows_moved > TEXT_LIMIT ? " | …" : ""}.`] : []),
  ].join("\n");
}

/** Use the writer's claimed rows and native pairing rules as evidence for ambiguous labels. */
function renderedPairEvidence(options: WriteChangelogOptions): PairEvidence {
  const pairs = new Set<string>();
  const singles = new Map<string, { item: PmItem; rows: Set<string> }>();
  createChangelog(options, ({ kind, items, claim }) => {
    if (kind !== "item") return;
    if (items.length === 2) {
      pairs.add(JSON.stringify([items[0]!.id!.toLowerCase(), items[1]!.id!.toLowerCase()]));
      return;
    }
    const item = items[0]!;
    if (!item.id) return;
    const id = item.id.toLowerCase();
    const ref = [...claim.matchAll(TERMINAL_REF)].at(-1);
    if (!ref) return;
    const entry = singles.get(id) ?? { item, rows: new Set<string>() };
    entry.rows.add(claim.slice(0, ref.index + ref[0].length));
    singles.set(id, entry);
  });

  return (delivery, mirror, deliveryRow) => {
    if (pairs.has(JSON.stringify([delivery, mirror]))) return true;
    const local = singles.get(delivery);
    const upstream = singles.get(mirror);
    if (!local?.rows.has(deliveryRow) || !upstream) return false;

    // The committed row can outlive its related edge. Restore that edge in
    // memory for this exact delivery row and validate both sides with the writer.
    const items = [local.item, {
      ...upstream.item,
      dependencies: [...relatedDependencies(upstream.item), { id: local.item.id!, kind: "related" as const }],
    }];
    return projectLinkedDeliveries([{ heading: "", items }], items, options)[0]!.items.length === 1;
  };
}

/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export function describeCheckDrift(
  committed: string, generated: string, options: WriteChangelogOptions,
  parsed: RegenerationOptions, invocation: readonly string[],
) {
  let verifyPair: PairEvidence | undefined;
  /** Collect claims only when an ambiguous trailer needs a tracker witness. */
  const hasPair: PairEvidence = (delivery, mirror, row) => {
    verifyPair ??= renderedPairEvidence(options);
    return verifyPair(delivery, mirror, row);
  };
  const drift = observeCheckDrift(committed, generated, (options.sectionBy ?? "category") === "category", hasPair);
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
