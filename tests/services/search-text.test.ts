/**
 * @fileoverview Tests for the search-text fold (#81): pasted Unicode dashes, curly
 * quotes, and space separators reach ChEMBL's substring and exact text filters as ASCII.
 * @module tests/services/search-text
 */

import { describe, expect, it } from 'vitest';
import { normalizeSearchText, optionalSearchText } from '@/services/chembl/search-text.js';

describe('normalizeSearchText (#81)', () => {
  it('trims optional text without inventing a filter for a blank (#90)', () => {
    expect(optionalSearchText(undefined)).toBeUndefined();
    expect(optionalSearchText(' \u00a0 ')).toBeUndefined();
    expect(optionalSearchText('  COX–2  ')).toBe('COX-2');
  });

  it.each([
    ['\u2010', '-'],
    ['\u2011', '-'],
    ['\u2012', '-'],
    ['\u2013', '-'],
    ['\u2014', '-'],
    ['\u2015', '-'],
    ['\u2212', '-'],
    ['\u2018', "'"],
    ['\u2019', "'"],
    ['\u201C', '"'],
    ['\u201D', '"'],
    ['\u00A0', ' '],
    ['\u2009', ' '],
    ['\u3000', ' '],
  ])('maps U+%j to its ASCII form %j', (raw, ascii) => {
    expect(normalizeSearchText(`a${raw}b`)).toBe(`a${ascii}b`);
  });

  it('maps every occurrence in a phrase and leaves ASCII text, letters, and other symbols alone', () => {
    expect(normalizeSearchText('non\u2013small\u00A0cell lung \u2212 Crohn\u2019s')).toBe(
      "non-small cell lung - Crohn's",
    );
    for (const same of ['COX-2', "Crohn's disease", 'a  b', 'caf\u00E9 \u03B1\u2192\u03B2', '']) {
      expect(normalizeSearchText(same)).toBe(same);
    }
  });
});
