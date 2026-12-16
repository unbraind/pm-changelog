import { fromMarkdown } from "mdast-util-from-markdown";
import { defaultHandlers, toHast } from "mdast-util-to-hast";
import { toHtml } from "hast-util-to-html";
import type { Element, ElementContent, RootContent } from "hast";
import type { Nodes } from "mdast";
import { FOOTNOTE_MARKDOWN, referenceSource } from "./check-drift.ts";

/** UTF-16 boundaries into the original Markdown document. */
export type RenderRange = { index: number; end: number };

/** A rendered Markdown block or an independently addressable list entry. */
export type PublishedRenderPart = RenderRange & { markdown: string; html: string };

/** Rendered release blocks and the contributions that can be copied between them. */
export interface PublishedRender {
  block(range: RenderRange, omitted: readonly RenderRange[]): string;
  parts(range: RenderRange, omitted: readonly RenderRange[]): PublishedRenderPart[];
  part(index: number): PublishedRenderPart;
}

/** Restore authored strings before HTML escaping while preserving the parser's lookup keys. */
function restoreRenderedText(root: Nodes, restore: (value: string) => string): void {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const [key, value] of Object.entries(node)) {
      if (key !== "identifier" && typeof value === "string") Object.assign(node, { [key]: restore(value) });
    }
    if ("children" in node) pending.push(...node.children);
  }
}

/** Render a complete publication once, retaining source positions for comparisons. */
export function renderPublishedMarkdown(markdown: string): PublishedRender {
  const shift = Number(markdown.startsWith("\uFEFF"));
  const source = markdown.slice(shift);
  const input = referenceSource(source);
  if (!input) throw new Error("Cannot verify published rendering: no unused Markdown reference marker.");
  const tree = fromMarkdown(input.source, FOOTNOTE_MARKDOWN);
  if (input.source !== source) restoreRenderedText(tree, input.restore);
  const topLists = new Set<Nodes>(tree.children.filter(node => node.type === "list"));
  const calls = new WeakMap<Element, string>();
  const definitions = new Map<string, ElementContent[]>();
  const entryBodies = new Map<number, ElementContent[]>();
  const result = toHast(tree, {
    allowDangerousHtml: true,
    handlers: {
      /** Record the body before the destination list supplies its surrounding layout. */
      listItem(state, node, parent) {
        return defaultHandlers.listItem({
          ...state,
          /** Capture the actual rendered child blocks once. */
          all(item) {
            const children = state.all(item);
            if (topLists.has(parent!)) entryBodies.set(node.position!.start.offset! + shift, children);
            return children;
          },
        }, node, parent);
      },
      /** Defer assignment of generated footnote numbers to each projected fragment. */
      footnoteReference(state, node) {
        const call: Element = { type: "element", tagName: "sup", properties: {}, children: [] };
        calls.set(call, node.identifier.toUpperCase());
        state.patch(node, call);
        return call;
      },
      /** Render each effective footnote definition in the complete source context. */
      root(state, node) {
        const root = state.wrap(state.all(node));
        for (const [label, definition] of state.footnoteById) definitions.set(label, state.wrap(state.all(definition)));
        return root;
      },
    },
  });
  const children = (result as { type: "root"; children: RootContent[] }).children;

  /** Give each fragment its own numbering while preserving complete footnote bodies. */
  const serialize = (nodes: readonly RootContent[]): string => {
    const ids = new Map<string, number>();
    const pending: string[] = [];
    /** Replace generated footnote identifiers and retain authored HTML and attributes. */
    const normalize = (node: RootContent): RootContent => {
      if (node.type !== "element") return node;
      const label = calls.get(node);
      if (label === undefined) return { ...node, children: node.children.map(normalize) as ElementContent[] };
      let number = ids.get(label);
      if (number === undefined) {
        pending.push(label);
        number = pending.length;
        ids.set(label, number);
      }
      return { ...node, children: [{
        type: "element", tagName: "a", properties: { href: `#fn-${number}`, dataFootnoteRef: true },
        children: [{ type: "text", value: String(number) }],
      }] };
    };
    /** Serialize the same rendered tree for both reference and assembled fragments. */
    const html = (elements: readonly RootContent[]): string => toHtml(elements.map(normalize), { allowDangerousHtml: true });
    const body = html(nodes);
    const notes: string[] = [];
    for (const label of pending) notes.push(html(definitions.get(label)!));
    return [body, ...notes].join("\n");
  };

  /** Recover the source range of an authored rendered node without synthetic spacing. */
  const rangeOf = (node: RootContent): RenderRange => ({
    index: node.position!.start.offset! + shift, end: node.position!.end.offset! + shift,
  });
  const authored = children.filter(node => node.position);
  /** Select the authored nodes retained by a publication projection. */
  const within = <T extends RenderRange>(items: readonly T[], range: RenderRange, omitted: readonly RenderRange[]): T[] =>
    items.filter(item => item.index >= range.index && item.index < range.end
      && !omitted.some(span => item.index >= span.index && item.index < span.end));
  const blocks = authored.map(node => ({ ...rangeOf(node), node }));
  const parts: PublishedRenderPart[] = [];
  for (const block of blocks) {
    const { node } = block;
    const items = node.type === "element" && (node.tagName === "ul" || node.tagName === "ol")
      ? node.children.filter(child => child.position) : [node];
    for (const item of items) {
      const range = rangeOf(item);
      parts.push({
        ...range,
        markdown: markdown.slice(range.index, range.end),
        html: serialize(entryBodies.get(range.index) ?? [item]),
      });
    }
  }
  const byIndex = new Map(parts.map(part => [part.index, part]));
  return {
    /** Serialize an entire release range with original list and container structure. */
    block(range, omitted) { return serialize(within(blocks, range, omitted).map(block => block.node)); },
    /** Expose independent contributions for a release with intentional insertions. */
    parts(range, omitted) { return within(parts, range, omitted); },
    /** Resolve a copied component by its position in the source publication. */
    part(index) { return byIndex.get(index)!; },
  };
}
