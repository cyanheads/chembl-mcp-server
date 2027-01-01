/**
 * @fileoverview Fold pasted typography in ChEMBL name, synonym, organism, class and variant filters.
 * @module services/chembl/search-text
 */

/** Unicode dashes, curly quotes, and space separators that ChEMBL's text filters match exactly, never as their ASCII forms. */
const SEARCH_PUNCTUATION = /[\u2010-\u2015\u2212\u2018\u2019\u201C\u201D\p{Zs}]/gu;

/**
 * Fold pasted typography in search text to the ASCII
 * punctuation ChEMBL records: U+2010–U+2015 and U+2212 to `-`, U+2018/U+2019 to
 * `'`, U+201C/U+201D to `"`, and any space separator (`\p{Zs}`, non-breaking space
 * included) to a plain space. ASCII text comes back unchanged, so its request does too.
 */
export function normalizeSearchText(text: string): string {
  return text.replace(SEARCH_PUNCTUATION, (char) => {
    switch (char) {
      case '\u2018':
      case '\u2019':
        return "'";
      case '\u201C':
      case '\u201D':
        return '"';
      default:
        return /\p{Zs}/u.test(char) ? ' ' : '-';
    }
  });
}

/** Treat blank form fields as omitted before matching exact text. */
export function optionalSearchText(raw: string | undefined): string | undefined {
  const text = raw?.trim();
  return text ? normalizeSearchText(text) : undefined;
}
