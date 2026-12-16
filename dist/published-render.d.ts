/** UTF-16 boundaries into the original Markdown document. */
export type RenderRange = {
    index: number;
    end: number;
};
/** A rendered Markdown block or an independently addressable list entry. */
export type PublishedRenderPart = RenderRange & {
    markdown: string;
    html: string;
};
/** Rendered release blocks and the contributions that can be copied between them. */
export interface PublishedRender {
    block(range: RenderRange, omitted: readonly RenderRange[]): string;
    parts(range: RenderRange, omitted: readonly RenderRange[]): PublishedRenderPart[];
    part(index: number): PublishedRenderPart;
}
/** Render a complete publication once, retaining source positions for comparisons. */
export declare function renderPublishedMarkdown(markdown: string): PublishedRender;
//# sourceMappingURL=published-render.d.ts.map