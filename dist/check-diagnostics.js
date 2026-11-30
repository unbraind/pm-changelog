import { fromMarkdown } from "mdast-util-from-markdown";
import { diagnoseCheckDrift, isEntryReorder, regenerationCommand } from "./check-drift.js";
import { createChangelog, HISTORICAL_RENDERING_VERSIONS, normalizeReleaseHeadingKey, PREVIOUS_RENDERING_VERSION, RENDERING_PROFILES, RENDERING_VERSION, writeChangelog } from "./generator.js";
import { normalizeLineEndings } from "./line-endings.js";
import { relatedDependencies } from "./linked-deliveries.js";
import { normalizeUnicodeText } from "./output-unicode.js";
/** The structured receipt retains at most this many sections and moves each. */
const SAMPLE_LIMIT = 5;
/** Default text uses the first few entries from each receipt sample. */
const TEXT_LIMIT = 3;
/** Display labels have a UTF-8 ceiling even when headings contain wide characters. */
const LABEL_BYTES = 80;
/** Generated identifiers can be plain labels, TOON links, or GitHub links. */
const TRACKER_ID = String.raw `[\p{L}\p{N}](?:[^\s()[\]\\]|\\[\\\x60*_[\]()#|>])*`;
const TRACKER_REF = String.raw ` \((?:\[(${TRACKER_ID})\]\([^\s)]+\.toon\)|(${TRACKER_ID}))\)`;
const ISSUE_REF = String.raw ` \(\[#[0-9]+\]\((https://github\.com/[^/\s]+/[^/\s]+/issues/[0-9]+)\)\)`;
// Generated metadata, links and previews have distinct prefixes and escape
// embedded references. A prefix check avoids scanning the whole trailer for every candidate.
const ROW_TRAILER = String.raw `(?=$| _| \[link\]\(| — )`;
const PAIRED_REFS = new RegExp(TRACKER_REF + TRACKER_REF + "(?:" + ISSUE_REF + ")?" + ROW_TRAILER, "gu");
const TERMINAL_REF = new RegExp("(?:" + TRACKER_REF + "|" + ISSUE_REF + ")" + ROW_TRAILER, "gu");
/** Undo Markdown escaping and use the tracker’s lowercased identifier spelling. */
function decodeTrackerRef(value) {
    return value.replace(/\\([\\`*_[\]()#|>])/g, "$1").toLowerCase();
}
/** Parse two adjacent references only when they end at the actual entry trailer. */
function pairedReference(line, terminal) {
    const pair = [...line.matchAll(PAIRED_REFS)].at(-1);
    if (!pair || pair.index + pair[0].length !== terminal.index + terminal[0].length)
        return undefined;
    const [, deliveryLink, deliveryLabel, mirrorLink, mirrorLabel, upstream] = pair;
    return {
        ids: [decodeTrackerRef((deliveryLink ?? deliveryLabel)), decodeTrackerRef((mirrorLink ?? mirrorLabel))],
        title: line.slice(0, pair.index),
        linked: Boolean(deliveryLink || (mirrorLink && upstream)),
    };
}
/** Read generated tracker references ahead of optional metadata, link and preview. */
function rowItemIds(line, hasPair, committed) {
    const ref = [...line.matchAll(TERMINAL_REF)].at(-1);
    if (!ref)
        return [];
    const pair = pairedReference(line, ref);
    // A tracker-shaped parenthesis in a title needs separate pairing evidence.
    if (pair && (pair.linked || hasPair?.(pair, committed)))
        return pair.ids;
    return [ref[3]?.toLowerCase() ?? decodeTrackerRef((ref[1] ?? ref[2]))];
}
/** Read only top-level changelog bullets, leaving fences and nested prose out of row coordinates. */
function readSections(markdown, recognizeDependencies, hasPair, committed) {
    const sections = new Map();
    const occurrences = new Map();
    const outsideSections = [];
    let active;
    let start = 0;
    let dependencies = false;
    for (const node of fromMarkdown(markdown).children) {
        const offset = node.position.start.offset;
        if (node.type === "heading" && node.depth <= 2) {
            if (active)
                active.text = markdown.slice(start, offset).replace(/\n\n$/, "\n");
            else
                outsideSections.push(markdown.slice(start, offset));
            active = undefined;
            start = offset;
            const heading = /^##[ \t]+(.+)$/.exec(markdown.slice(offset, node.position.end.offset))?.[1];
            if (node.depth === 2 && heading) {
                const label = normalizeReleaseHeadingKey(heading);
                const occurrence = (occurrences.get(label) ?? 0) + 1;
                occurrences.set(label, occurrence);
                active = { name: heading.trim(), text: "", rows: [] };
                sections.set(JSON.stringify([label, occurrence]), active);
            }
        }
        if (node.type === "heading" && node.depth <= 3) {
            dependencies = recognizeDependencies && markdown.slice(offset, node.position.end.offset) === "### Dependencies";
        }
        if (active && node.type === "list" && !node.ordered) {
            for (const item of node.children) {
                const entry = markdown.slice(item.position.start.offset, item.position.end.offset);
                if (!entry.startsWith("- "))
                    continue;
                const ids = dependencies ? [] : rowItemIds(entry.split("\n", 1)[0], hasPair, committed);
                // A paired mirror can be introduced or removed without changing the delivery row's identity.
                const key = JSON.stringify(ids[0] ?? [entry]);
                active.rows.push({ key, ids, position: { section: active.name, row: active.rows.length + 1 } });
            }
        }
    }
    if (active)
        active.text = markdown.slice(start);
    else
        outsideSections.push(markdown.slice(start));
    return { sections, outsideSections };
}
/** Index physical bullets or all their item occurrences in document order. */
function rowsByKey(rows, perItem = false) {
    const grouped = new Map();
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
function retainUnmatched(target, rows, local) {
    for (const [key, occurrences] of rows) {
        const unmatched = occurrences.slice(local.get(key)?.length ?? 0);
        if (!unmatched.length)
            continue;
        const queued = target.get(key) ?? [];
        for (const row of unmatched)
            queued.push(row);
        target.set(key, queued);
    }
}
/** Keep hand-edited headings and long references within the diagnostic budget. */
function sampleLabel(value) {
    const safe = normalizeUnicodeText(value).replace(/[\p{Cc}\u2028\u2029]/gu, " ");
    if (Buffer.byteLength(safe, "utf8") <= LABEL_BYTES)
        return safe;
    let bytes = Buffer.byteLength("…", "utf8");
    let prefix = "";
    for (const character of safe) {
        bytes += Buffer.byteLength(character, "utf8");
        if (bytes > LABEL_BYTES)
            break;
        prefix += character;
    }
    return prefix + "…";
}
/** Compare rendered item sets and pair row occurrences locally before finding release moves. */
export function observeCheckDrift(committed, generated, recognizeDependencies = true, hasPair) {
    const { sections: before, outsideSections: beforeOutside } = readSections(normalizeLineEndings(committed), recognizeDependencies, hasPair, true);
    const { sections: after, outsideSections: afterOutside } = readSections(normalizeLineEndings(generated), recognizeDependencies, hasPair, false);
    const beforeIds = new Set([...before.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
    const afterIds = new Set([...after.values()].flatMap(({ rows }) => rows.flatMap(({ ids }) => ids)));
    const itemsAdded = [...afterIds].filter((id) => !beforeIds.has(id)).length;
    const itemsRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).length;
    const affectedSections = [];
    const movedRows = [];
    const unmatchedBefore = new Map();
    const unmatchedAfter = new Map();
    let rowsMoved = 0;
    let rowsReassigned = 0;
    /** Count every move and only materialize printable positions for sample rows. */
    const recordMove = (old, next, reassigned, ids) => {
        if (!reassigned && old.position.row === next.position.row)
            return;
        rowsMoved++;
        if (reassigned)
            rowsReassigned++;
        /** Copy a coordinate into the bounded receipt. */
        const position = (row) => ({ ...row, section: sampleLabel(row.section) });
        if (movedRows.length < SAMPLE_LIMIT) {
            const items = ids.map(sampleLabel);
            movedRows.push({ item: items[0] ?? null, ...(items.length > 1 ? { items } : {}), before: position(old.position), after: position(next.position) });
        }
    };
    /** Match visible bullets within a release and queue each unmatched item separately. */
    const compareSection = (oldSection, newSection) => {
        const oldRows = rowsByKey(oldSection);
        const newRows = rowsByKey(newSection);
        for (const [key, old] of oldRows) {
            const next = newRows.get(key) ?? [];
            const paired = Math.min(old.length, next.length);
            for (let index = 0; index < paired; index++) {
                const previous = old[index];
                const current = next[index];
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
            affectedSections.push(sampleLabel((next ?? old).name));
        }
        compareSection(old?.rows ?? [], next?.rows ?? []);
    }
    // Group by physical endpoints so two paired identities moving together count once.
    const transitions = new Map();
    for (const [key, old] of unmatchedBefore) {
        const next = unmatchedAfter.get(key) ?? [];
        const paired = Math.min(old.length, next.length);
        for (let index = 0; index < paired; index++) {
            const previous = old[index];
            const current = next[index];
            const destinations = transitions.get(previous) ?? new Map();
            const ids = destinations.get(current) ?? [];
            const id = previous.ids.find((candidate) => JSON.stringify(candidate) === key);
            if (id !== undefined)
                ids.push(id);
            destinations.set(current, ids);
            transitions.set(previous, destinations);
        }
    }
    // Prioritize these moves over position shifts inside a release.
    const withinSections = movedRows.splice(0);
    for (const [old, destinations] of transitions) {
        for (const [next, ids] of destinations)
            recordMove(old, next, true, ids);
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
function formatObservation(drift) {
    const sections = drift.affected_sections.slice(0, TEXT_LIMIT).join(", ");
    const moves = drift.moved_rows.slice(0, TEXT_LIMIT).map(({ item, items, before, after }) => `${items?.join(" + ") ?? item ?? "Row"} ${before.section} #${before.row} → ${before.section === after.section ? "" : after.section + " "}#${after.row}`);
    return [
        `Drift: ${drift.items_added} added, ${drift.items_removed} removed, sections changed: ${drift.sections_changed}, rows moved: ${drift.rows_moved} (${drift.rows_reassigned} across releases). Membership changed: ${drift.membership_changed}. Order-only: ${drift.order_only}.`,
        ...(sections ? [`Sections: ${sections}${drift.sections_changed > TEXT_LIMIT ? ", …" : ""}.`] : []),
        ...(moves.length ? [`Moved: ${moves.join(" | ")}${drift.rows_moved > TEXT_LIMIT ? " | …" : ""}.`] : []),
    ].join("\n");
}
/** Retain the renderer's exact title and identifiers for its real paired claims. */
function recordPairClaim(claim, titles) {
    const ref = [...claim.matchAll(TERMINAL_REF)].at(-1);
    const pair = ref && pairedReference(claim, ref);
    if (!pair)
        return;
    const key = JSON.stringify(pair.ids);
    const matches = titles.get(key) ?? new Set();
    matches.add(pair.title);
    titles.set(key, matches);
}
/** Resolve plain pairs against current claims and recover committed witnesses before selection. */
function renderedPairEvidence(options) {
    const current = new Map();
    const former = new Map();
    const source = new Map();
    for (const item of options.items) {
        if (!item.id)
            continue;
        const id = item.id.toLowerCase();
        const records = source.get(id) ?? [];
        records.push(item);
        source.set(id, records);
    }
    createChangelog(options, ({ kind, items, claim }) => {
        if (kind === "item" && items.length === 2)
            recordPairClaim(claim, current);
    });
    return (pair, committed) => {
        const key = JSON.stringify(pair.ids);
        const titles = current.get(key);
        // Verified identities survive editorial changes in the committed prose.
        if (titles && (committed || titles.has(pair.title)))
            return true;
        if (!committed)
            return false;
        if (!former.has(key)) {
            former.set(key, new Set());
            for (const delivery of source.get(pair.ids[0]) ?? []) {
                for (const mirror of source.get(pair.ids[1]) ?? []) {
                    // Test a historical closure and relation in memory. The writer still
                    // requires a valid imported mirror, matching citation and exact prose.
                    const items = [{ ...delivery, status: "closed" }, {
                            ...mirror, status: "closed",
                            dependencies: [...relatedDependencies(mirror), { id: delivery.id, kind: "related" }],
                        }];
                    createChangelog({ items, entryFrom: options.entryFrom, itemRefStyle: "label" }, ({ kind, items, claim }) => {
                        if (kind === "item" && items.length === 2)
                            recordPairClaim(claim, former);
                    });
                }
            }
        }
        return former.get(key).has(pair.title);
    };
}
/** Build the same classification, diagnostic and recovery receipt for both file-check commands. */
export function describeCheckDrift(committed, generated, options, parsed, invocation) {
    let verifyPair;
    /** Collect claims only when an ambiguous trailer needs a tracker witness. */
    const hasPair = (pair, committed) => {
        verifyPair ??= renderedPairEvidence(options);
        return verifyPair(pair, committed);
    };
    const drift = observeCheckDrift(committed, generated, (options.sectionBy ?? "category") === "category", hasPair);
    const { classification, changedIn, comparedVersion } = diagnoseCheckDrift(committed, generated, RENDERING_VERSION, HISTORICAL_RENDERING_VERSIONS.map((version) => ({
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
//# sourceMappingURL=check-diagnostics.js.map