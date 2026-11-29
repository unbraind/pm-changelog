/** Canonicalize CRLF pairs for comparison while preserving lone carriage returns. */
export function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/** Compare checkout and generator text using the same line-ending convention. */
export function sameChangelogText(left: string, right: string): boolean {
  return normalizeLineEndings(left) === normalizeLineEndings(right);
}
