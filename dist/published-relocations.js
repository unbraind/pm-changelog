import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { referenceDestination } from "./check-drift.js";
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
/** Read top-level entries and optionally record first definitions that shadow different text for legacy relocation. */
export function readRelocationEntries(markdown, shadowing) {
    const shift = Number(markdown.startsWith("\uFEFF"));
    const blocks = fromMarkdown(markdown.slice(shift), { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }).children;
    const definitions = new Map();
    for (const node of descendants(blocks)) {
        if (node.type !== "definition" && node.type !== "footnoteDefinition")
            continue;
        const key = definitionKey(node);
        const first = definitions.get(key);
        if (!first) {
            definitions.set(key, node);
        }
        else if (shadowing) {
            const winning = normalizeLineEndings(markdownSlice(markdown, first, shift));
            if (winning !== normalizeLineEndings(markdownSlice(markdown, node, shift)))
                shadowing.add(winning);
        }
    }
    return blocks.flatMap(block => block.type === "list" ? block.children.map(item => {
        const used = entryDefinitions(item, definitions);
        const references = new Map(used.filter(node => node.type === "definition")
            .map(node => [node.identifier, referenceDestination(node)]));
        return {
            markdown: markdownSlice(markdown, item, shift),
            offset: item.position.start.offset + shift,
            definitions: used.map(node => markdownSlice(markdown, node, shift)),
            references,
            footnotes: used.filter(node => node.type === "footnoteDefinition")
                .map(node => normalizeLineEndings(markdownSlice(markdown, node, shift))),
        };
    }) : []);
}
/** Compare entry text and effective definitions without making line endings an identity. */
export function relocationFingerprint(entry) {
    return JSON.stringify([entry.markdown, ...entry.definitions].map(normalizeLineEndings));
}
/** Return occurrences in source order after accounting for exact matches, including duplicates. */
export function missingPublishedEntries(source, current, fingerprint = relocationFingerprint) {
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
export function displacedEntries(previous, restored) {
    const displaced = new Map();
    for (const entry of missingPublishedEntries(previous, restored)) {
        const key = normalizeLineEndings(entry.markdown);
        if (displaced.has(key)) {
            throw new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_CONFLICT", `Indistinguishable published entries cannot be relocated individually: ${JSON.stringify(key)}.`);
        }
        displaced.set(key, entry);
    }
    return displaced;
}
//# sourceMappingURL=published-relocations.js.map