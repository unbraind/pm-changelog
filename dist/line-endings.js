/** Canonicalize CRLF pairs for comparison while preserving lone carriage returns. */
export function normalizeLineEndings(text) {
    return text.replaceAll("\r\n", "\n");
}
/** Compare checkout and generator text using the same line-ending convention. */
export function sameChangelogText(left, right) {
    return normalizeLineEndings(left) === normalizeLineEndings(right);
}
/** Return whether a code unit ends a CommonMark line. */
export function isLineTerminator(character) {
    return character === "\n" || character === "\r";
}
/** Identify the whitespace allowed on a blank CommonMark line. */
export function isMarkdownWhitespace(character) {
    return /[ \t\r\n]/u.test(character);
}
/** Remove final blank lines and their terminators, preserving hard-break spaces. */
export function trimMarkdownBlankLinesAtEnd(markdown) {
    let lastContent = markdown.length - 1;
    while (lastContent >= 0 && isMarkdownWhitespace(markdown[lastContent]))
        lastContent--;
    if (lastContent < 0)
        return "";
    let end = lastContent + 1;
    while (end < markdown.length && !isLineTerminator(markdown[end]))
        end++;
    return markdown.slice(0, end);
}
//# sourceMappingURL=line-endings.js.map