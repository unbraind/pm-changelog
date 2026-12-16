import { fromMarkdown } from "mdast-util-from-markdown";
import { FOOTNOTE_MARKDOWN, referenceSource } from "./check-drift.js";
import { normalizeLineEndings } from "./line-endings.js";
/** A relocation must resolve to a published destination and keep the original entry intact. */
export class PublishedSectionRelocationError extends Error {
    /** Where callers can review and correct the relocation map. */
    remedy = "Review pmChangelog.publishedSectionOverrides and the first-parent release tags in the repository.";
    /** Stable diagnostic for SDK, standalone CLI and hosted callers. */
    code;
    /** Give both refusal paths the same configuration guidance. */
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/** Walk list entries and definitions without matching Markdown inside code or HTML. */
function* descendants(nodes) {
    for (const node of nodes) {
        yield node;
        if ("children" in node)
            yield* descendants(node.children);
    }
}
/** Keep link/image and footnote labels in their own namespaces. */
function definitionKey(node) {
    return (node.type === "footnoteDefinition" || node.type === "footnoteReference" ? "^" : ":") + node.identifier;
}
/** Preserve the published slice, including indentation and hard line breaks. */
function markdownSlice(markdown, node, shift) {
    const { start, end } = node.position;
    return markdown.slice(start.offset + shift - start.column + 1, end.offset + shift);
}
/** Follow definitions used by an entry, including links inside its footnotes. */
function entryDefinitions(entry, definitions) {
    const used = new Set();
    const pending = [entry];
    for (let part = pending.pop(); part; part = pending.pop()) {
        for (const node of descendants([part])) {
            if (node.type !== "linkReference" && node.type !== "imageReference" && node.type !== "footnoteReference")
                continue;
            const definition = definitions.get(definitionKey(node));
            if (used.has(definition))
                continue;
            used.add(definition);
            pending.push(definition);
        }
    }
    return [...used];
}
/** Read top-level entries and retain their original definition bytes for copying. */
export function readRelocationEntries(markdown) {
    const shift = Number(markdown.startsWith("\uFEFF"));
    const input = referenceSource(markdown.slice(shift));
    if (!input)
        throw new Error("Cannot verify published rendering: no unused Markdown reference marker.");
    const blocks = fromMarkdown(input.source, FOOTNOTE_MARKDOWN).children;
    const definitions = new Map();
    for (const node of descendants(blocks)) {
        if (node.type !== "definition" && node.type !== "footnoteDefinition")
            continue;
        const key = definitionKey(node);
        if (!definitions.has(key))
            definitions.set(key, node);
    }
    return blocks.flatMap(block => block.type === "list" ? block.children.map(item => ({
        markdown: markdownSlice(markdown, item, shift),
        offset: item.position.start.offset + shift,
        definitions: entryDefinitions(item, definitions).map(node => markdownSlice(markdown, node, shift)),
    })) : []);
}
/** Return occurrences in source order after accounting for exact matches, including duplicates. */
export function missingPublishedEntries(source, current, fingerprint) {
    const retained = new Map();
    for (const entry of current) {
        const key = fingerprint(entry);
        retained.set(key, (retained.get(key) ?? 0) + 1);
    }
    return source.filter(entry => {
        const key = fingerprint(entry);
        const count = retained.get(key) ?? 0;
        if (count > 0) {
            retained.set(key, count - 1);
            return false;
        }
        return true;
    });
}
/** Find entries removed by the restoration, counting repeated published bullets. */
export function displacedEntries(previous, restored, fingerprint) {
    const displaced = new Map();
    for (const entry of missingPublishedEntries(previous, restored, fingerprint)) {
        const key = normalizeLineEndings(entry.markdown);
        if (displaced.has(key)) {
            throw new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_CONFLICT", `Indistinguishable published entries cannot be relocated individually: ${JSON.stringify(key)}.`);
        }
        displaced.set(key, entry);
    }
    return displaced;
}
//# sourceMappingURL=published-relocations.js.map