/** Canonicalize CRLF pairs for comparison while preserving lone carriage returns. */
export function normalizeLineEndings(text) {
    return text.replaceAll("\r\n", "\n");
}
/** Compare checkout and generator text using the same line-ending convention. */
export function sameChangelogText(left, right) {
    return normalizeLineEndings(left) === normalizeLineEndings(right);
}
//# sourceMappingURL=line-endings.js.map