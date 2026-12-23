import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import type { ListItem, RootContent, Text } from "mdast";
import { normalizeLineEndings } from "./line-endings.ts";
import { encodeItemPathSegment } from "./item-links.ts";

type Definition = Extract<RootContent, { type: "definition" | "footnoteDefinition" }>;

/** One top-level item and the definitions its Markdown resolves against. */
export interface RelocationEntry {
  markdown: string;
  offset: number;
  definitions: string[];
  item: ListItem;
  marker?: LateReleaseMarker;
}

/** A relocation must resolve to a published destination and keep the original entry intact. */
export class PublishedSectionRelocationError extends Error {
  /** Where callers can review and correct the relocation map. */
  readonly remedy = "Review pmChangelog.publishedSectionOverrides and the first-parent release tags in the repository.";
  /** Stable diagnostic for SDK, standalone CLI and hosted callers. */
  readonly code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" | "PUBLISHED_SECTION_RELOCATION_CONFLICT";

  /** Give both refusal paths the same configuration guidance. */
  constructor(code: PublishedSectionRelocationError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Walk list entries and definitions without matching Markdown inside code or HTML. */
function* descendants(nodes: readonly RootContent[]): Generator<RootContent> {
  for (const node of nodes) {
    yield node;
    if ("children" in node) yield* descendants(node.children);
  }
}

/** Keep link/image and footnote labels in their own namespaces. */
function definitionKey(node: Definition | Extract<RootContent, { type: "linkReference" | "imageReference" | "footnoteReference" }>): string {
  return (node.type === "footnoteDefinition" || node.type === "footnoteReference" ? "^" : ":") + node.identifier;
}

/** Preserve the published slice, including indentation and hard line breaks. */
function markdownSlice(markdown: string, node: RootContent, shift: number): string {
  const { start, end } = node.position!;
  return markdown.slice(start.offset! + shift - start.column + 1, end.offset! + shift);
}

/** Follow definitions used by an entry, including links inside its footnotes. */
function entryDefinitions(entry: RootContent, definitions: ReadonlyMap<string, Definition>): Definition[] {
  const used = new Set<Definition>();
  const pending = [entry];
  for (let part = pending.pop(); part; part = pending.pop()) {
    for (const node of descendants([part])) {
      if (node.type !== "linkReference" && node.type !== "imageReference" && node.type !== "footnoteReference") continue;
      const definition = definitions.get(definitionKey(node))!;
      if (used.has(definition)) continue;
      used.add(definition);
      pending.push(definition);
    }
  }
  return [...used];
}

/** Read top-level entries and optionally record first definitions that shadow different text. */
export function readRelocationEntries(markdown: string, shadowing?: Set<string>): RelocationEntry[] {
  const shift = Number(markdown.startsWith("\uFEFF"));
  const blocks = fromMarkdown(markdown.slice(shift), { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }).children;
  const definitions = new Map<string, Definition>();
  for (const node of descendants(blocks)) {
    if (node.type !== "definition" && node.type !== "footnoteDefinition") continue;
    const key = definitionKey(node);
    const first = definitions.get(key);
    if (!first) {
      definitions.set(key, node);
    } else if (shadowing) {
      const winning = normalizeLineEndings(markdownSlice(markdown, first, shift));
      if (winning !== normalizeLineEndings(markdownSlice(markdown, node, shift))) shadowing.add(winning);
    }
  }
  return blocks.flatMap(block => block.type === "list" ? block.children.map(item => ({
    markdown: markdownSlice(markdown, item, shift),
    offset: item.position!.start.offset! + shift,
    definitions: entryDefinitions(item, definitions).map(node => markdownSlice(markdown, node, shift)),
    item,
    marker: lateReleaseMarker(markdown, item, shift),
  })) : []);
}

const LATE_RELEASE_PREFIX = " (recorded late, declared release ";
const LATE_RELEASE_SUFFIX = / \(recorded late, declared release ((?:\\[^\r\n]|[^\\()\r\n])+)\)(?=[ \t]*$)/u;
const COMMONMARK_ESCAPE = /\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/gu;

interface LateReleaseMarker {
  start: number;
  end: number;
  text: Text;
  value: string;
}

/** Escape a single-line declaration in one pass, including literal backslashes. */
export function formatLateReleaseMarker(release: string): string {
  return LATE_RELEASE_PREFIX + release.replace(/([\\`*_[\]()#|><&~:])/gu, "\\$1") + ")";
}

/** Recognize the rendered suffix only at the end of the opening line's prose.
 * The renderer never puts it inside a link or emphasis. */
export function lateReleaseMarker(markdown: string, entry: ListItem, shift = 0): LateReleaseMarker | undefined {
  const { start: opening, end: closing } = entry.position!;
  const offset = opening.offset! + shift;
  const line = markdown.slice(offset, closing.offset! + shift).split(/\r\n?|\n/u, 1)[0]!;
  if (!line.includes(LATE_RELEASE_PREFIX)) return;
  const match = LATE_RELEASE_SUFFIX.exec(line);
  if (!match) return;
  const release = match[1]!.replace(COMMONMARK_ESCAPE, "$1");
  const suffix = LATE_RELEASE_PREFIX + release + ")";
  if (match[0] !== formatLateReleaseMarker(release)) return;
  const start = offset + match.index;
  const end = start + match[0].length;
  for (const block of descendants(entry.children)) {
    if (block.type !== "paragraph" && block.type !== "heading") continue;
    for (const text of block.children) {
      if (text.type !== "text") continue;
      const position = text.position!;
      if (position.start.offset! + shift > start || position.end.offset! + shift < end) continue;
      const firstLine = position.end.line === opening.line ? text.value : text.value.split(/\r\n?|\n/u, 1)[0]!;
      // An encoded line break in a hand-edited note ends the decoded line before the marker.
      if (!firstLine.endsWith(suffix)) return;
      return { start, end, text, value: firstLine.slice(0, -suffix.length) + text.value.slice(firstLine.length) };
    }
  }
}

/** Slice an entry while omitting its recognized marker. */
export function markdownWithoutLateReleaseMarker(markdown: string, marker: LateReleaseMarker | undefined,
  start: number, end: number): string {
  return marker ? markdown.slice(start, marker.start) + markdown.slice(marker.end, end) : markdown.slice(start, end);
}

/** Omit recognized markers from a Markdown block while keeping its other bytes. */
export function withoutLateReleaseMarkers(markdown: string): string {
  if (!markdown.includes(LATE_RELEASE_PREFIX)) return markdown;
  const parts: string[] = [];
  let start = 0;
  for (const { marker } of readRelocationEntries(markdown)) {
    if (!marker) continue;
    parts.push(markdown.slice(start, marker.start));
    start = marker.end;
  }
  return parts.join("") + markdown.slice(start);
}

/** Return the line-ending-normalized entry text used to match reviewed relocations. */
export function publicationEntryText(entry: RelocationEntry): string {
  // The slice includes list indentation, whereas offset points at the list marker.
  const start = entry.offset - entry.item.position!.start.column + 1;
  const marker = entry.marker;
  const bare = marker ? entry.markdown.slice(0, marker.start - start) + entry.markdown.slice(marker.end - start) : entry.markdown;
  return normalizeLineEndings(bare);
}

/** Match a publication occurrence regardless of whether it carries the late declaration. */
export function publicationEntryFingerprint(entry: RelocationEntry): string {
  return JSON.stringify([publicationEntryText(entry), ...entry.definitions.map(normalizeLineEndings)]);
}

/** Compare entry text and effective definitions without making line endings an identity. */
export function relocationFingerprint(entry: RelocationEntry): string {
  return JSON.stringify([entry.markdown, ...entry.definitions].map(normalizeLineEndings));
}

/** Compare additive entries without treating equivalent CommonMark escapes as different bytes. */
export function additiveEntryFingerprint(entry: RelocationEntry): string {
  const markdown = publicationEntryText(entry).replace(COMMONMARK_ESCAPE, "$1");
  // An escape can also change the parse, for example inside code or before emphasis.
  const marker = entry.marker;
  const parsed = JSON.stringify(entry.item.children, (key, value: unknown) => {
    if (key === "position") return undefined;
    if (marker && Array.isArray(value) && value.includes(marker.text)) {
      return value.flatMap(node => node !== marker.text ? [node] : marker.value ? [{ ...marker.text, value: marker.value }] : []);
    }
    return typeof value === "string" ? normalizeLineEndings(value) : value;
  });
  return JSON.stringify([markdown, parsed, ...entry.definitions.map(normalizeLineEndings)]);
}

/** Recognize the tracker and GitHub destinations emitted in an item reference. */
function itemLink(label: string, url: string): { id: string; tracker: boolean } | undefined {
  const filename = url.split(/[?#]/u, 1)[0]!.split("/").at(-1);
  if (filename === label + ".toon" || filename === encodeItemPathSegment(label) + ".toon") return { id: label, tracker: true };
  const issue = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/([1-9]\d*)\/?$/iu.exec(url);
  if (issue && label === `#${issue[2]}`) return { id: `${issue[1]!.toLowerCase()}#${issue[2]}`, tracker: false };
}

/** Identify tracker-item links, falling back to linked GitHub issues or pull requests. */
export function additiveEntryItemIds(entry: RelocationEntry): ReadonlySet<string> {
  const tracker = new Set<string>();
  const github = new Set<string>();
  for (const node of descendants([entry.item])) {
    if (node.type !== "link" || node.children.length !== 1 || node.children[0]?.type !== "text") continue;
    const link = itemLink(node.children[0].value, node.url);
    if (link) (link.tracker ? tracker : github).add(link.id);
  }
  return tracker.size ? tracker : github;
}

/** One published item's wording, its reference slot, and its category. */
export interface PublishedEntry<Category> {
  title: string;
  ids: ReadonlySet<string>;
  category: Category;
}

/** Resolve same-block link definitions once and read item slots from parsed bullets. */
export function publishedBulletReader(markdown: string, blocks: readonly RootContent[], shift: number) {
  const definitions = new Map<string, string>();
  for (const node of descendants(blocks)) {
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  }

  return function publishedBullet<Category>(item: ListItem, category: Category): PublishedEntry<Category> | undefined {
    const paragraph = item.children[0];
    if (paragraph?.type !== "paragraph") return undefined;
    const start = paragraph.position!.start.offset! + shift;
    const end = lateReleaseMarker(markdown, item, shift)?.start ?? paragraph.position!.end.offset! + shift;
    const line = markdown.slice(start, end).split(/\r\n?|\n/u, 1)[0]!;
    const links = new Map<number, { width: number; id: string }>();
    // Keep source offsets while hiding inline syntax. A link can fill a slot
    // only when it occupies the entire group between the outer parentheses.
    const syntax = paragraph.children.map(node => {
      const offset = node.position!.start.offset! + shift - start;
      const raw = line.slice(offset, node.position!.end.offset! + shift - start);
      if (node.type === "text") return raw;
      if (node.type === "link" || node.type === "linkReference") {
        const label = node.children.length === 1 && node.children[0]?.type === "text" ? node.children[0].value : undefined;
        const url = node.type === "link" ? node.url : definitions.get(node.identifier);
        const link = label !== undefined && url ? itemLink(label, url) : undefined;
        if (link) links.set(offset, { width: raw.length, id: link.id });
        else if (label === "link") return "\u0002".repeat(raw.length);
      }
      const metadata = node.type === "emphasis" && /^_(?:type:|status:|P\d|release:|milestone:)/u.test(raw);
      return (metadata ? "\u0001" : "\0").repeat(raw.length);
    }).join("");

    let plain: PublishedEntry<Category> | undefined;
    let withTrailers: PublishedEntry<Category> | undefined;
    let ambiguous = false;
    for (const match of syntax.matchAll(/ \(((?:\\.|[^\\()])+?)\)/gu)) {
      const [, slot] = match;
      const link = links.get(match.index + 2);
      const id = link?.width === slot!.length ? link.id
        : /[\u0000-\u0002]/u.test(slot!) ? undefined : slot!.replace(COMMONMARK_ESCAPE, "$1");
      if (!id) continue;
      const suffix = syntax.slice(match.index + match[0].length);
      const trailers = /^(?: \u0001+)?(?: \u0002+)?/u.exec(suffix)![0];
      if (!/^(?: — |\s*$)/u.test(suffix.slice(trailers.length))) continue;
      const entry = { title: line.slice(0, match.index), ids: new Set([id]), category };
      if (trailers) {
        if (withTrailers) return undefined;
        withTrailers = entry;
      } else {
        if (plain) ambiguous = true;
        plain = entry;
      }
    }
    // A bare dash after a group can belong to the title. Multiple plausible
    // slots require an explicit metadata or link trailer to resolve them.
    return withTrailers ?? (ambiguous ? undefined : plain);
  };
}

/** Return occurrences in source order after accounting for exact matches, including duplicates. */
export function missingPublishedEntries<T extends RelocationEntry>(
  source: T[], current: T[], fingerprint: (entry: T) => string = relocationFingerprint,
): T[] {
  const retained = new Map<string, number>();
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
export function displacedEntries(previous: RelocationEntry[], restored: RelocationEntry[]): Map<string, RelocationEntry> {
  const displaced = new Map<string, RelocationEntry>();
  for (const entry of missingPublishedEntries(previous, restored, publicationEntryFingerprint)) {
    const key = publicationEntryText(entry);
    if (displaced.has(key)) {
      throw new PublishedSectionRelocationError("PUBLISHED_SECTION_RELOCATION_CONFLICT",
        `Indistinguishable published entries cannot be relocated individually: ${JSON.stringify(key)}.`);
    }
    displaced.set(key, entry);
  }
  return displaced;
}
