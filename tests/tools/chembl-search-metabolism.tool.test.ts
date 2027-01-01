/**
 * @fileoverview Contract for metabolism union paging, role filters, provenance and failure recovery.
 * @module tests/tools/chembl-search-metabolism.tool
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblSearchMetabolism as tool } from '@/mcp-server/tools/definitions/chembl-search-metabolism.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { parseMarkdown } from '../_commonmark.js';

beforeEach(() => initChemblService(getServerConfig()));
afterEach(() => vi.unstubAllGlobals());
const text = (r: Awaited<ReturnType<typeof runToolContract>>) =>
  r.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
const cursorOf = (result: unknown) => z.object({ nextCursor: z.string() }).parse(result).nextCursor;
const anchor = {
  molecule_chembl_id: 'CHEMBL1642',
  molecule_hierarchy: { parent_chembl_id: 'CHEMBL941', active_chembl_id: 'CHEMBL8' },
};
const family = { molecule_chembl_id: ' chembl1642 ', include_alternate_forms: true };
const refs = [
  { ref_type: 'PMID', ref_id: '16470567', ref_url: 'https://example.org/a?x=1&y=2' },
  { ref_type: 'ISBN', ref_id: '9780071624428', ref_url: null },
];
const record = {
  met_id: 1203,
  drug_chembl_id: 'CHEMBL1642',
  substrate_chembl_id: 'CHEMBL941',
  substrate_name: 'IMATINIB',
  metabolite_chembl_id: 'CHEMBL3040018',
  metabolite_name: 'N-DEMETHYL-IMATINIB',
  target_chembl_id: 'CHEMBL2231',
  pathway_id: 1,
  met_comment: 'a * b\n# next',
  metabolism_refs: refs,
};
const page = (met_ids: number[], total = met_ids.length) =>
  Response.json({
    metabolisms: met_ids.map((met_id) => ({ ...record, met_id })),
    page_meta: { total_count: total },
  });

describe('chembl_search_metabolism', () => {
  it.each([
    [{}, 'missing_filter'],
    [
      { enzyme_name: ' ', organism: '', target_chembl_id: ' ', include_alternate_forms: true },
      'missing_filter',
    ],
    [{ target_chembl_id: 'invalid' }, 'invalid_arguments'],
    [{ enzyme_name: 'CYP', limit: 0 }, 'invalid_arguments'],
    [{ organism: 'human', cursor: 'garbled' }, 'invalid_cursor'],
  ] as const)('rejects %j before I/O', async (args, reason) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool, args);
    expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
    expect(text(result)).toContain('Error');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('resumes unequal streams after a tie, with a changed limit and the same filters on all reads', async () => {
    const queries: URLSearchParams[] = [];
    vi.stubGlobal('fetch', (input: string) => {
      const q = new URL(input).searchParams;
      queries.push(q);
      const drug = q.has('drug_chembl_id__in');
      const substrate = q.has('substrate_chembl_id__in');
      const ids = drug && substrate ? [3, 7] : drug ? [1, 2, 3, 5, 7] : [3, 4, 6, 7];
      const start = Number(q.get('offset'));
      return page(ids.slice(start, start + Number(q.get('limit'))), ids.length);
    });
    const args = {
      molecule_chembl_id: ' chembl941 ',
      enzyme_name: ' CYP–A ',
      organism: 'Homo\u00a0sapiens',
      target_chembl_id: 'chembl2231',
      metabolite_chembl_id: 'chembl3040018',
    };
    const first = await runToolContract(tool, { ...args, limit: 3 });
    expect(first.structuredContent).toMatchObject({
      totalCount: 7,
      pathways: [{ met_id: 1 }, { met_id: 2 }, { met_id: 3 }],
    });
    const cursor = cursorOf(first.structuredContent);
    expect(text(first)).toContain(cursor);
    const mismatch = await runToolContract(tool, {
      ...args,
      include_alternate_forms: true,
      cursor,
    });
    expect(mismatch.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(mismatch)).toContain('nextCursor');
    expect(queries).toHaveLength(3);
    const second = await runToolContract(tool, { ...args, cursor, limit: 1 });
    expect(second.structuredContent).toMatchObject({ totalCount: 7, pathways: [{ met_id: 4 }] });
    const last = await runToolContract(tool, {
      ...args,
      cursor: cursorOf(second.structuredContent),
      limit: 10,
    });
    expect(last.structuredContent).toMatchObject({
      totalCount: 7,
      pathways: [{ met_id: 5 }, { met_id: 6 }, { met_id: 7 }],
    });
    expect(last.structuredContent).not.toHaveProperty('nextCursor');
    for (const q of queries) {
      expect(Object.fromEntries(q)).toMatchObject({
        order_by: 'met_id',
        enzyme_name__icontains: 'CYP-A',
        organism__iexact: 'Homo sapiens',
        target_chembl_id: 'CHEMBL2231',
        metabolite_chembl_id: 'CHEMBL3040018',
      });
      expect(q.get('drug_chembl_id__in') ?? q.get('substrate_chembl_id__in')).toBe('CHEMBL941');
    }
  });
  it('walks every family page and keeps both source forms, sparse fields and all citations', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    const reads: URLSearchParams[] = [];
    vi.stubGlobal('fetch', (input: string) => {
      const { pathname, searchParams: q } = new URL(input);
      if (pathname.endsWith('molecule.json')) {
        if (q.get('molecule_chembl_id') === 'CHEMBL1642')
          return Response.json({ molecules: [anchor], page_meta: { total_count: 1 } });
        if (q.get('molecule_hierarchy__parent_chembl_id') !== 'CHEMBL941')
          throw new Error('wrong parent');
        return Response.json({
          molecules: [
            {
              molecule_chembl_id: ['CHEMBL941', 'CHEMBL1642', 'CHEMBL2386595'][
                Number(q.get('offset'))
              ],
            },
          ],
          page_meta: { total_count: 3 },
        });
      }
      reads.push(q);
      return page([1203]);
    });
    const result = await runToolContract(tool, family);
    expect(
      reads.map((q) => q.get('drug_chembl_id__in') ?? q.get('substrate_chembl_id__in')),
    ).toEqual(Array(3).fill('CHEMBL941,CHEMBL1642,CHEMBL2386595'));
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      parent_chembl_id: 'CHEMBL941',
      pathways: [
        {
          met_id: 1203,
          drug_chembl_id: 'CHEMBL1642',
          substrate_chembl_id: 'CHEMBL941',
          target_chembl_id: 'CHEMBL2231',
          metabolite_chembl_id: 'CHEMBL3040018',
          enzyme_name: null,
          organism: null,
          refs,
        },
      ],
    });
    const md = text(result);
    const visible = parseMarkdown(md).text;
    for (const expected of [
      '1203',
      'CHEMBL1642',
      'CHEMBL941',
      'CHEMBL2231',
      'CHEMBL3040018',
      '16470567',
      '9780071624428',
      'a * b\n# next',
    ])
      expect(visible).toContain(expected);
    expect(md).toContain('[source](<https://example.org/a?x=1\\&y=2>)');
  });
  it('uses a single stream without a drug or substrate, clamps and notices an empty result', async () => {
    const fetch = vi.fn((_input: string) => page([]));
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool, { organism: 'unknown', limit: 110 });
    expect(result.structuredContent).toMatchObject({
      pathways: [],
      totalCount: 0,
      notice: expect.stringContaining('100'),
    });
    expect(text(result)).toContain('No matching metabolism records');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(fetch.mock.calls[0]?.[0] ?? '').searchParams.get('limit')).toBe('100');
  });
  it('ends a single stream past the last row after the upstream total shrinks', async () => {
    const fetch = vi
      .fn()
      .mockReturnValueOnce(page([1], 2))
      .mockReturnValueOnce(page([]));
    vi.stubGlobal('fetch', fetch);
    const first = await runToolContract(tool, { enzyme_name: 'CYP', limit: 1 });
    const result = await runToolContract(tool, {
      enzyme_name: 'CYP',
      cursor: cursorOf(first.structuredContent),
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 0, pathways: [] });
    expect(result.structuredContent).not.toHaveProperty('nextCursor');
    const cursor = encodeCursor({ offset: 1, limit: 1, query: 'chembl_search_metabolism' });
    expect(
      (await runToolContract(tool, { enzyme_name: 'CYP', cursor })).structuredContent,
    ).toMatchObject({ error: { data: { reason: 'invalid_cursor' } } });
  });
  it('fails before searching when the family page is incomplete', async () => {
    const fetch = vi
      .fn()
      .mockReturnValueOnce(Response.json({ molecules: [anchor], page_meta: { total_count: 1 } }))
      .mockReturnValueOnce(Response.json({ molecules: [], page_meta: { total_count: 2 } }));
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool, family);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('cancels all three metabolism reads', async () => {
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 3) started.resolve();
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    const pending = runToolContract(
      tool,
      { molecule_chembl_id: 'CHEMBL941' },
      { context: { signal: abort.signal } },
    );
    await started.promise;
    abort.abort(new DOMException('Search cancelled.', 'AbortError'));
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toContain('Search cancelled.');
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
  it('propagates rate limiting with recovery', async () => {
    vi.stubGlobal(
      'fetch',
      () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    );
    const result = await runToolContract(tool, { enzyme_name: 'CYP' });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'rate_limited', recovery: { hint: expect.stringContaining('retry') } },
      },
    });
    expect(text(result)).toContain('retry');
  });
});
