/** Canonicalize CRLF pairs for comparison while preserving lone carriage returns. */
export declare function normalizeLineEndings(text: string): string;
/** Compare checkout and generator text using the same line-ending convention. */
export declare function sameChangelogText(left: string, right: string): boolean;
/** Return whether a code unit ends a CommonMark line. */
export declare function isLineTerminator(character: string): boolean;
/** Identify the whitespace allowed on a blank CommonMark line. */
export declare function isMarkdownWhitespace(character: string): boolean;
/** Remove final blank lines and their terminators, preserving hard-break spaces. */
export declare function trimMarkdownBlankLinesAtEnd(markdown: string): string;
//# sourceMappingURL=line-endings.d.ts.map