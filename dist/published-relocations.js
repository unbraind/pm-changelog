import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { normalizeLineEndings } from "./line-endings.js";
import { encodeItemPathSegment } from "./item-links.js";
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
/** Read top-level entries and optionally record first definitions that shadow different text. */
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
    return blocks.flatMap(block => block.type === "list" ? block.children.map(item => ({
        markdown: markdownSlice(markdown, item, shift),
        offset: item.position.start.offset + shift,
        definitions: entryDefinitions(item, definitions).map(node => markdownSlice(markdown, node, shift)),
        item,
    })) : []);
}
/** Text shared by the entry renderer and matchers for the optional suffix. */
export const LATE_RELEASE_MARKER = " (recorded late, declared release ";
const LATE_RELEASE_SUFFIX = / \(recorded late, declared release (?:\\[^\r\n]|[^\\()\r\n])+\)(?=[ \t]*$)/u;
const COMMONMARK_ESCAPE = /\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/gu;
/** Disregard a generated suffix when comparing list entries while preserving their original bytes. */
export function withoutLateReleaseMarker(markdown) {
    return markdown.replace(LATE_RELEASE_SUFFIX, "");
}
/** Remove the same suffix from a parsed text node after CommonMark unescapes it. */
export function withoutLateReleaseText(text, markdown) {
    const marker = LATE_RELEASE_SUFFIX.exec(markdown)?.[0]?.replace(COMMONMARK_ESCAPE, "$1");
    return marker && text.endsWith(marker) ? text.slice(0, -marker.length) : text;
}
/** Match a publication occurrence regardless of whether it carries the late declaration. */
export function publicationEntryFingerprint(entry) {
    return JSON.stringify([withoutLateReleaseMarker(entry.markdown), ...entry.definitions].map(normalizeLineEndings));
}
/** Compare entry text and effective definitions without making line endings an identity. */
export function relocationFingerprint(entry) {
    return JSON.stringify([entry.markdown, ...entry.definitions].map(normalizeLineEndings));
}
/** Compare additive entries without treating equivalent CommonMark escapes as different bytes. */
export function additiveEntryFingerprint(entry) {
    const bare = withoutLateReleaseMarker(entry.markdown);
    const markdown = normalizeLineEndings(bare).replace(COMMONMARK_ESCAPE, "$1");
    // An escape can also change the parse, for example inside code or before emphasis.
    const children = entry.item.children;
    const paragraph = children.at(-1);
    const text = paragraph?.type === "paragraph" ? paragraph.children.at(-1) : undefined;
    let content = children;
    if (bare !== entry.markdown && paragraph?.type === "paragraph" && text?.type === "text") {
        const value = withoutLateReleaseText(text.value, entry.markdown);
        const inlines = paragraph.children.slice(0, -1);
        if (value)
            inlines.push({ ...text, value });
        content = [...children.slice(0, -1), { ...paragraph, children: inlines }];
    }
    const parsed = JSON.stringify(content, (key, value) => key === "position" ? undefined : typeof value === "string" ? normalizeLineEndings(value) : value);
    return JSON.stringify([markdown, parsed, ...entry.definitions.map(normalizeLineEndings)]);
}
/** Identify tracker-item links, falling back to linked GitHub issues or pull requests. */
export function additiveEntryItemIds(entry) {
    const tracker = new Set();
    const github = new Set();
    for (const node of descendants([entry.item])) {
        if (node.type !== "link" || node.children.length !== 1 || node.children[0]?.type !== "text")
            continue;
        const label = node.children[0].value;
        const filename = node.url.split(/[?#]/u, 1)[0].split("/").at(-1);
        if (filename === label + ".toon" || filename === encodeItemPathSegment(label) + ".toon")
            tracker.add(label);
        const issue = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/([1-9]\d*)\/?$/iu.exec(node.url);
        if (issue && label === `#${issue[2]}`)
            github.add(`${issue[1].toLowerCase()}#${issue[2]}`);
    }
    return tracker.size ? tracker : github;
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
    for (const entry of missingPublishedEntries(previous, restored, publicationEntryFingerprint)) {
        const key = withoutLateReleaseMarker(normalizeLineEndings(entry.markdown));
        if (displaced.has(key)) {
            throw new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_CONFLICT", `Indistinguishable published entries cannot be relocated individually: ${JSON.stringify(key)}.`);
        }
        displaced.set(key, entry);
    }
    return displaced;
}
//# sourceMappingURL=published-relocations.js.map