/**
 * @fileoverview Behavior tests for chembl_search_targets beyond the input gate:
 * the happy path through a stubbed upstream, the empty-result notice that echoes
 * the filters, truncation enrichment, input normalization (#41: uppercased codes,
 * the limit clamp), the name walk's fallback to preferred-name matches and where
 * a continuation fails instead, a 404 on the /target route as an outage rather
 * than not_found, cursor pagination, and the pure format() rendering components
 * and gene symbols (with — fallbacks) and upstream text as recorded (#44).
 * @module tests/tools/chembl-search-targets.tool
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblSearchTargets } from '@/mcp-server/tools/definitions/chembl-search-targets.tool.js';
import { CALL_DEADLINE_MS, initChemblService } from '@/services/chembl/chembl-service.js';
import { markupNodes, parseMarkdown } from '../_commonmark.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(() => {
  initChemblService(getServerConfig());
});

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ctx = () => createMockContext({ tenantId: 'default', errors: chemblSearchTargets.errors });

const egfrRaw = {
  target_chembl_id: 'CHEMBL203',
  pref_name: 'Epidermal growth factor receptor',
  target_type: 'SINGLE PROTEIN',
  organism: 'Homo sapiens',
  target_components: [
    {
      accession: 'P00533',
      target_component_synonyms: [{ component_synonym: 'EGFR', syn_type: 'GENE_SYMBOL' }],
    },
  ],
};

describe('chembl_search_targets — resolution', () => {
  it('returns a flattened target for an accession lookup', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ targets: [egfrRaw], page_meta: { total_count: 1 } }),
    );
    const c = ctx();
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ accession: 'P00533' }),
      c,
    );
    expect(result.targets[0]).toMatchObject({
      target_chembl_id: 'CHEMBL203',
      target_type: 'SINGLE PROTEIN',
    });
    expect(result.targets[0]?.components[0]?.gene_symbols).toEqual(['EGFR']);
    expect(getEnrichment(c)).toMatchObject({ totalCount: 1, truncated: false });
  });

  it('emits a notice echoing the filters when no target matched', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ targets: [], page_meta: { total_count: 0 } }));
    const c = ctx();
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ accession: 'P99999', gene_symbol: 'ZZZ9' }),
      c,
    );
    expect(result.targets).toEqual([]);
    const enrichment = getEnrichment(c) as { notice?: string };
    expect(enrichment.notice).toContain('P99999');
    expect(enrichment.notice).toContain('ZZZ9');
  });

  it('flags truncation at the limit boundary', async () => {
    const targets = Array.from({ length: 3 }, (_, i) => ({
      ...egfrRaw,
      target_chembl_id: `CHEMBL${i}`,
    }));
    fetchMock.mockImplementation((url: string | URL) =>
      Promise.resolve(
        new URL(String(url)).searchParams.has(synonymContains)
          ? jsonResponse({ targets: [], page_meta: { total_count: 0 } })
          : jsonResponse({ targets, page_meta: { total_count: 40 } }),
      ),
    );
    const c = ctx();
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', limit: 3 }),
      c,
    );
    expect(getEnrichment(c)).toMatchObject({ truncated: true, shown: 3, cap: 3 });
  });
});

describe('chembl_search_targets — input normalization (#41)', () => {
  const sentParams = () => new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;
  const stubPage = (total: number, count = total) =>
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          targets: Array.from({ length: count }, (_, i) => ({
            ...egfrRaw,
            target_chembl_id: `CHEMBL${i}`,
          })),
          page_meta: { total_count: total },
        }),
      ),
    );

  it('sends accession and target_type uppercased and trimmed, the form every ChEMBL record holds', async () => {
    stubPage(1);
    const c = ctx();
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ accession: ' p00533 ', target_type: 'single protein' }),
      c,
    );
    expect(sentParams().get('target_components__accession')).toBe('P00533');
    expect(sentParams().get('target_type')).toBe('SINGLE PROTEIN');
  });

  it('echoes the canonical accession in the zero-hit notice', async () => {
    stubPage(0);
    const c = ctx();
    await chemblSearchTargets.handler(chemblSearchTargets.input.parse({ accession: 'p99999' }), c);
    expect(getEnrichment(c)).toMatchObject({
      notice: 'No target matched accession="P99999". Verify the accession.',
    });
  });

  it('leaves gene_symbol, organism, and query as sent — those match case-insensitively upstream', async () => {
    stubPage(1);
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({
        gene_symbol: 'egfr',
        organism: 'homo sapiens',
        query: 'Kinase',
      }),
      ctx(),
    );
    expect(
      sentParams().get('target_components__target_component_synonyms__component_synonym__iexact'),
    ).toBe('egfr');
    expect(sentParams().get('organism__iexact')).toBe('homo sapiens');
    expect(sentParams().get('pref_name__icontains')).toBe('Kinase');
  });

  it('reads a blank target_type as unset', async () => {
    stubPage(1);
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ accession: 'P00533', target_type: '  ' }),
      ctx(),
    );
    expect(sentParams().has('target_type')).toBe(false);
  });

  it('clamps a limit above 100 to 100 with a notice, cap reporting the applied value', async () => {
    stubPage(250, 100);
    const c = ctx();
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', limit: 500 }),
      c,
    );
    expect(sentParams().get('limit')).toBe('100');
    expect(result.targets).toHaveLength(100);
    expect(getEnrichment(c)).toMatchObject({
      truncated: true,
      shown: 100,
      cap: 100,
      notice:
        'limit 500 is above the maximum of 100, so 100 was applied. Showing 100 of 250; pass nextCursor back as cursor for the next page.',
    });
    expect(result.nextCursor && decodeCursor(result.nextCursor, c)).toMatchObject({
      offset: 100,
      limit: 100,
    });
  });

  it('discloses the clamp beside the zero-hit notice', async () => {
    stubPage(0);
    const c = ctx();
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ accession: 'P99999', limit: 101 }),
      c,
    );
    expect(getEnrichment(c)).toMatchObject({
      truncated: false,
      cap: 100,
      notice:
        'limit 101 is above the maximum of 100, so 100 was applied. No target matched accession="P99999". Verify the accession.',
    });
  });

  it('rejects a limit above the 10000 ceiling at the schema', () => {
    expect(chemblSearchTargets.input.safeParse({ query: 'kinase', limit: 10_001 }).success).toBe(
      false,
    );
  });
});

/** A target row of the fake `/target.json` corpus. */
const target = (
  id: string,
  pref_name: string,
  target_type: string,
  organism: string,
  components: [accession: string, gene: string][],
) => ({
  target_chembl_id: id,
  pref_name,
  target_type,
  organism,
  target_components: components.map(([accession, gene]) => ({
    accession,
    target_component_synonyms: [{ component_synonym: gene, syn_type: 'GENE_SYMBOL' }],
  })),
});

const TARGETS = [
  target('CHEMBL203', 'Epidermal growth factor receptor', 'SINGLE PROTEIN', 'Homo sapiens', [
    ['P00533', 'EGFR'],
  ]),
  target(
    'CHEMBL2363049',
    'Epidermal growth factor receptor and ErbB2',
    'PROTEIN COMPLEX',
    'Homo sapiens',
    [
      ['P00533', 'EGFR'],
      ['P04626', 'ERBB2'],
    ],
  ),
  target('CHEMBL3608', 'Epidermal growth factor receptor', 'SINGLE PROTEIN', 'Mus musculus', [
    ['Q01279', 'Egfr'],
  ]),
  target('CHEMBL1862', 'Tyrosine-protein kinase ABL', 'SINGLE PROTEIN', 'Homo sapiens', [
    ['P00519', 'ABL1'],
  ]),
  target('CHEMBL230', 'Prostaglandin G/H synthase 2', 'SINGLE PROTEIN', 'Homo sapiens', [
    ['P35354', 'COX-2'],
  ]),
  target('CHEMBL4523964', 'COX-1/COX-2', 'SELECTIVITY GROUP', 'Homo sapiens', [
    ['P35354', 'COX-2'],
  ]),
  target('CHEMBL399', 'HeLa', 'CELL-LINE', 'Homo sapiens', []),
];

const synonymContains =
  'target_components__target_component_synonyms__component_synonym__icontains';

/**
 * A fake ChEMBL `/target.json` over {@link TARGETS}, applying each filter the way
 * ChEMBL does: `target_chembl_id`, `target_type`, and the accession exactly and
 * case-sensitively, `pref_name__icontains` as a case-insensitive substring, and
 * the gene symbol and organism case-insensitively exact. Every request URL lands
 * in the returned list.
 */
function stubTargetUpstream(): URL[] {
  const requests: URL[] = [];
  fetchMock.mockImplementation((input: string | URL) => {
    const url = new URL(String(input));
    requests.push(url);
    const p = url.searchParams;
    const lower = (v: string | null) => v?.toLowerCase();
    const gene = p.get('target_components__target_component_synonyms__component_synonym__iexact');
    const synonym = lower(p.get(synonymContains));
    const matches = TARGETS.filter(
      (t) =>
        (!p.has('target_chembl_id') || t.target_chembl_id === p.get('target_chembl_id')) &&
        (!p.has('pref_name__icontains') ||
          t.pref_name.toLowerCase().includes(lower(p.get('pref_name__icontains')) ?? '')) &&
        (!p.has('target_components__accession') ||
          t.target_components.some((c) => c.accession === p.get('target_components__accession'))) &&
        (gene === null ||
          t.target_components.some((c) =>
            c.target_component_synonyms.some(
              (s) => s.component_synonym.toLowerCase() === lower(gene),
            ),
          )) &&
        (synonym === undefined ||
          t.target_components.some((c) =>
            c.target_component_synonyms.some((s) =>
              s.component_synonym.toLowerCase().includes(synonym),
            ),
          )) &&
        (!p.has('organism__iexact') ||
          t.organism.toLowerCase() === lower(p.get('organism__iexact'))) &&
        (!p.has('target_type') || t.target_type === p.get('target_type')),
    );
    if (p.get('order_by') === 'target_chembl_id') {
      matches.sort((a, b) => a.target_chembl_id.localeCompare(b.target_chembl_id));
    }
    const offset = Number(p.get('offset') ?? 0);
    const limit = Number(p.get('limit') ?? 25);
    return Promise.resolve(
      jsonResponse({
        targets: matches.slice(offset, offset + limit),
        page_meta: { total_count: matches.length },
      }),
    );
  });
  return requests;
}

/**
 * A ChEMBL target ID sent as `query` reads that target through the
 * `target_chembl_id` filter on the same list route (#48), and a zero-hit or
 * past-the-end notice names every filter the call sent.
 */
describe('chembl_search_targets — a target ID as query, and the zero-hit notice (#48)', () => {
  /** Run through the full contract; hand back structuredContent and the content[] lines. */
  async function call(input: Record<string, unknown>) {
    const result = await runToolContract(chemblSearchTargets, input, {
      context: { tenantId: 'default' },
    });
    expect(result.isError).toBeFalsy();
    const lines = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n')
      .split('\n');
    return {
      structured: result.structuredContent as Record<string, unknown> & {
        targets: { target_chembl_id: string }[];
      },
      lines,
    };
  }

  it('finds the human protein by component synonym and deduplicates the selectivity group', async () => {
    stubTargetUpstream();
    const result = await call({ query: 'COX-2', organism: 'Homo sapiens' });
    expect(idsOf(result.structured.targets)).toEqual(['CHEMBL230', 'CHEMBL4523964']);
    expect(result.structured.totalCount).toBe(2);
    expect(result.lines.join('\n')).toContain('CHEMBL230');
    expect(result.lines.join('\n').match(/CHEMBL4523964/g)).toHaveLength(1);
  });

  it.each([
    ['COX\u20132', 'a Unicode en dash'],
    ['COX\u20102', 'a Unicode hyphen'],
    ['COX\u22122', 'a Unicode minus sign'],
    ['COX\u20142', 'an em dash'],
  ])('finds the COX-2 rows for %j (%s) as it does for COX-2 (#81)', async (query) => {
    const requests = stubTargetUpstream();
    const result = await call({ query, organism: 'Homo sapiens' });
    expect(idsOf(result.structured.targets)).toEqual(['CHEMBL230', 'CHEMBL4523964']);
    expect(result.structured.totalCount).toBe(2);
    const sent = requests.flatMap(({ searchParams: p }) => [
      p.get('pref_name__icontains'),
      p.get(synonymContains),
    ]);
    // Preferred-name page, synonym page, and the overlap count (both filters) all send the folded text.
    const folded = sent.filter((value) => value !== null);
    expect(folded).toHaveLength(4);
    expect(new Set(folded)).toEqual(new Set(['COX-2']));
  });

  it('sends an ASCII name query byte for byte as before and folds a non-breaking space (#81)', async () => {
    const requests = stubTargetUpstream();
    await call({ query: 'growth factor', organism: 'Homo sapiens' });
    const ascii = requests.map((url) => url.search);
    requests.length = 0;
    await call({ query: 'growth\u00A0factor', organism: 'Homo sapiens' });
    expect(requests.map((url) => url.search)).toEqual(ascii);
    expect(ascii[0]).toContain('pref_name__icontains=growth+factor');
  });

  it('matches pasted exact filters across both name branches and on exact lookups (#90)', async () => {
    const requests = stubTargetUpstream();
    const gene = await call({
      gene_symbol: 'COX–2',
      organism: 'Homo\u00a0sapiens',
      target_type: 'single\u00a0protein',
    });
    expect(idsOf(gene.structured.targets)).toEqual(['CHEMBL230']);
    expect(gene.lines.join('\n')).toContain('CHEMBL230');
    requests.length = 0;
    const cells = await call({ query: 'HeLa', target_type: 'cell–line' });
    expect(idsOf(cells.structured.targets)).toEqual(['CHEMBL399']);
    expect(requests.map(({ searchParams }) => searchParams.get('target_type'))).toEqual([
      'CELL-LINE',
      'CELL-LINE',
      'CELL-LINE',
    ]);
  });

  it('echoes the normalized query and exact filters in the zero-hit notice (#81, #90)', async () => {
    stubTargetUpstream();
    const result = await call({
      query: 'ZZ\u20139',
      gene_symbol: 'COX\u20132',
      organism: 'O’Brien',
      accession: 'p–1',
      target_type: 'cell–line',
    });
    expect(result.structured.targets).toEqual([]);
    const notice = String(result.structured.notice);
    expect(notice).toContain('query="ZZ-9"');
    for (const surface of [notice, parseMarkdown(result.lines.join('\n')).text]) {
      expect(surface).toContain('gene_symbol="COX-2"');
      expect(surface).toContain('target_type="CELL-LINE"');
      expect(surface).toContain('organism="O\'Brien"');
      expect(surface).toContain('accession="P–1"');
    }
  });

  it.each([false, true])(
    'preserves primary rows without an upstream total (fresh: %s)',
    async (fresh) => {
      fetchMock.mockImplementation((input: string | URL) => {
        const params = new URL(String(input)).searchParams;
        const body = params.has(synonymContains)
          ? { targets: [TARGETS[4]], page_meta: { total_count: 12 } }
          : { targets: [{ ...egfrRaw, target_chembl_id: 'CHEMBL100' }] };
        return Promise.resolve(jsonResponse(body));
      });
      const result = await call({
        query: 'growth',
        ...(fresh ? {} : { cursor: encodeCursor({ offset: 0, limit: 1 }) }),
        limit: 1,
      });
      expect(idsOf(result.structured.targets)).toEqual(['CHEMBL100']);
      expect(result.structured.totalCount).toBe(1);
      expect(result.structured).not.toHaveProperty('nextCursor');
      expect(result.lines.join('\n')).toContain('CHEMBL100');
      if (fresh) {
        const disclosure = 'ChEMBL did not provide a preferred-name match count';
        expect(result.structured.notice).toContain(disclosure);
        expect(result.lines.join('\n')).toContain(disclosure);
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } else {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('continues a name walk across changing limits and keeps a shared hit once', async () => {
    const requests = stubTargetUpstream();
    const first = await call({ query: 'COX-2', limit: 1 });
    expect(idsOf(first.structured.targets)).toEqual(['CHEMBL230']);
    expect(first.structured.totalCount).toBe(2);
    expect(first.lines.join('\n')).toContain(String(first.structured.nextCursor));
    const last = await call({ query: 'COX-2', limit: 2, cursor: first.structured.nextCursor });
    expect(idsOf(last.structured.targets)).toEqual(['CHEMBL4523964']);
    expect(last.structured).toMatchObject({ totalCount: 2, truncated: false });
    expect(last.structured).not.toHaveProperty('nextCursor');
    expect(requests).toHaveLength(6);
    expect(requests.map(({ searchParams: p }) => [p.get('offset'), p.get('limit')])).toEqual([
      ['0', '1'],
      ['0', '1'],
      ['0', '1'],
      ['0', '2'],
      ['1', '2'],
      ['0', '1'],
    ]);
  });

  it('fails a merged continuation when the preferred-name total is missing', async () => {
    stubTargetUpstream();
    const first = await call({ query: 'COX-2', limit: 1 });
    fetchMock.mockImplementation((input: string | URL) =>
      new URL(String(input)).searchParams.has(synonymContains)
        ? Promise.resolve(jsonResponse({ targets: [TARGETS[5]], page_meta: { total_count: 1 } }))
        : Promise.resolve(jsonResponse({ targets: [TARGETS[5]] })),
    );
    const result = await runToolContract(chemblSearchTargets, {
      query: 'COX-2',
      cursor: String(first.structured.nextCursor),
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable' },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('Retry the target search shortly'),
        }),
      ]),
    );
  });

  it('keeps componentless matches and applies narrow filters on the synonym branch', async () => {
    const requests = stubTargetUpstream();
    const cells = await call({ query: 'HeLa', target_type: 'CELL-LINE' });
    expect(idsOf(cells.structured.targets)).toEqual(['CHEMBL399']);
    requests.length = 0;
    const human = await call({
      query: 'COX-2',
      accession: 'P35354',
      target_type: 'SINGLE PROTEIN',
      organism: 'Homo sapiens',
    });
    expect(idsOf(human.structured.targets)).toEqual(['CHEMBL230']);
    expect(requests).toHaveLength(3);
    for (const { searchParams } of requests) {
      expect(searchParams.get('target_components__accession')).toBe('P35354');
      expect(searchParams.get('target_type')).toBe('SINGLE PROTEIN');
      expect(searchParams.get('organism__iexact')).toBe('Homo sapiens');
    }
  });

  it('rejects malformed branch positions before reaching ChEMBL', async () => {
    const state = {
      offset: 2,
      limit: 2,
      targetNameV1: { mode: 'merged', preferredOffset: 0, synonymOffset: 1 },
    };
    const result = await runToolContract(chemblSearchTargets, {
      query: 'COX-2',
      cursor: encodeCursor(state),
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_cursor',
          recovery: { hint: expect.stringContaining('pass the previous nextCursor') },
        },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels every branch in flight instead of falling back to a preferred-only result', async () => {
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    const started = Promise.withResolvers<void>();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      signals.push(signal);
      if (signals.length === 3) started.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const pending = runToolContract(
      chemblSearchTargets,
      { query: 'COX-2' },
      { context: { signal: abort.signal } },
    );
    await started.promise;
    abort.abort(new DOMException('Caller cancelled the target search.', 'AbortError'));
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: 'Error: Caller cancelled the target search.',
        }),
      ]),
    );
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  /**
   * A fresh walk falls back on every failure an upstream request sanitizes to —
   * upstream_unavailable (503), not_found (404), invalid_query (400, 422),
   * rate_limited (429), upstream_timeout (504) — on either secondary lookup.
   */
  it.each([
    ['synonyms', 503],
    ['overlap', 503],
    ['synonyms', 404],
    ['overlap', 404],
    ['synonyms', 400],
    ['overlap', 400],
    ['synonyms', 422],
    ['overlap', 422],
    ['synonyms', 429],
    ['overlap', 429],
    ['synonyms', 504],
    ['overlap', 504],
  ])('discloses preferred-only results if the %s request returns %s', async (failure, status) => {
    fetchMock.mockImplementation((input: string | URL) => {
      const params = new URL(String(input)).searchParams;
      const isOverlap = params.has('pref_name__icontains') && params.has(synonymContains);
      const isSynonym = !isOverlap && params.has(synonymContains);
      if (failure === 'overlap' ? isOverlap : isSynonym) {
        return Promise.resolve(jsonResponse({}, status));
      }
      return Promise.resolve(
        jsonResponse({
          targets: Number(params.get('offset')) === 0 ? [egfrRaw] : [TARGETS[1]],
          page_meta: { total_count: isOverlap ? 1 : isSynonym ? 9 : 2 },
        }),
      );
    });
    const first = await call({ query: 'growth', limit: 1 });
    expect(first.structured.totalCount).toBe(2);
    const notice = 'Results and totalCount cover preferred-name matches only';
    expect(first.structured.notice).toContain(notice);
    expect(first.lines.join('\n')).toContain(notice);
    const last = await call({ query: 'growth', limit: 2, cursor: first.structured.nextCursor });
    expect(last.structured.totalCount).toBe(2);
    expect(last.structured.notice).toContain(notice);
    expect(idsOf(last.structured.targets)).toEqual(['CHEMBL2363049']);
    expect(last.structured).not.toHaveProperty('nextCursor');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('fails a merged continuation if a secondary lookup cannot finish', async () => {
    stubTargetUpstream();
    const first = await call({ query: 'COX-2', limit: 1 });
    const cursor = first.structured.nextCursor;
    if (typeof cursor !== 'string') throw new Error('Expected a merged continuation');
    fetchMock.mockImplementation((input: string | URL) =>
      new URL(String(input)).searchParams.has(synonymContains)
        ? Promise.resolve(jsonResponse({}, 404))
        : Promise.resolve(jsonResponse({ targets: [], page_meta: { total_count: 1 } })),
    );
    const result = await runToolContract(chemblSearchTargets, {
      query: 'COX-2',
      limit: 1,
      cursor,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable' },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('retry this page'),
        }),
      ]),
    );
  });

  /**
   * A continuation never falls back: its cursor carries merged positions. A 404 or
   * a rejection on one secondary lookup is the derived lookup's, so it fails as an
   * outage to retry with the same cursor; every other failure fails the page as
   * itself once its retries are spent.
   */
  it.each([
    [
      'synonyms',
      404,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'retry this page',
    ],
    [
      'overlap',
      404,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'retry this page',
    ],
    [
      'overlap',
      400,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'retry this page',
    ],
    ['synonyms', 429, JsonRpcErrorCode.RateLimited, 'rate_limited', 'Wait a few seconds'],
    [
      'overlap',
      503,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'ChEMBL may be down',
    ],
    ['synonyms', 504, JsonRpcErrorCode.Timeout, 'upstream_timeout', 'narrow the query'],
  ] as const)(
    'fails a merged continuation without falling back if the %s request returns %s',
    async (failure, status, code, reason, hint) => {
      stubTargetUpstream();
      const first = await call({ query: 'COX-2', limit: 1 });
      const cursor = first.structured.nextCursor;
      if (typeof cursor !== 'string') throw new Error('Expected a merged continuation');
      fetchMock.mockImplementation((input: string | URL) => {
        const params = new URL(String(input)).searchParams;
        const isOverlap = params.has('pref_name__icontains') && params.has(synonymContains);
        const isSynonym = !isOverlap && params.has(synonymContains);
        return Promise.resolve(
          (failure === 'overlap' ? isOverlap : isSynonym)
            ? jsonResponse({}, status)
            : jsonResponse({ targets: [TARGETS[5]], page_meta: { total_count: 2 } }),
        );
      });
      vi.useFakeTimers();
      try {
        const pending = runToolContract(chemblSearchTargets, { query: 'COX-2', limit: 1, cursor });
        await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS);
        const result = await pending;
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ error: { code, data: { reason } } });
        expect(result.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: expect.stringContaining(hint) }),
          ]),
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('bounds stalled secondary lookups on a fresh page and returns the preferred match', async () => {
    vi.useFakeTimers();
    try {
      const secondarySignals: AbortSignal[] = [];
      fetchMock.mockImplementation((input: string | URL, init: RequestInit) => {
        if (!new URL(String(input)).searchParams.has(synonymContains)) {
          return Promise.resolve(
            jsonResponse({ targets: [egfrRaw], page_meta: { total_count: 1 } }),
          );
        }
        const signal = init.signal as AbortSignal;
        secondarySignals.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const pending = call({ query: 'growth', limit: 1 });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(secondarySignals).toHaveLength(2);
      expect(secondarySignals.every((signal) => signal.aborted)).toBe(true);
      const result = await pending;
      const notice = 'Results and totalCount cover preferred-name matches only';
      expect(idsOf(result.structured.targets)).toEqual(['CHEMBL203']);
      expect(result.structured).toMatchObject({
        totalCount: 1,
        notice: expect.stringContaining(notice),
      });
      expect(result.lines.join('\n')).toContain(notice);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['CHEMBL203', ' chembl203 '])(
    'reads the query %j as the target ID through target_chembl_id',
    async (query) => {
      const requests = stubTargetUpstream();
      const { structured, lines } = await call({ query });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.pathname).toBe('/chembl/api/data/target.json');
      expect(requests[0]?.searchParams.get('target_chembl_id')).toBe('CHEMBL203');
      expect(requests[0]?.searchParams.has('pref_name__icontains')).toBe(false);
      expect(idsOf(structured.targets)).toEqual(['CHEMBL203']);
      expect(structured).toMatchObject({ totalCount: 1 });
      expect(structured).not.toHaveProperty('notice');
      expect(lines).toContain('**CHEMBL203** — Epidermal growth factor receptor');
    },
  );

  it('ANDs a target ID with target_type upstream, naming both filters when they exclude it', async () => {
    const requests = stubTargetUpstream();
    const { structured, lines } = await call({
      query: 'CHEMBL203',
      target_type: 'PROTEIN COMPLEX',
    });
    const notice =
      'No target matched query="CHEMBL203" (a ChEMBL target ID), target_type="PROTEIN COMPLEX". Retry without target_type first: it matches one full target class exactly, e.g. "SINGLE PROTEIN". Otherwise verify the target ID.';
    expect(requests[0]?.searchParams.get('target_type')).toBe('PROTEIN COMPLEX');
    expect(structured.targets).toEqual([]);
    expect(structured).toMatchObject({ totalCount: 0, notice });
    expect(lines).toContain(`> ${notice}`);

    const kept = await call({ query: 'CHEMBL203', target_type: 'single protein' });
    expect(idsOf(kept.structured.targets)).toEqual(['CHEMBL203']);
  });

  it('answers an ID no target carries with an empty page and a notice, not an error', async () => {
    stubTargetUpstream();
    const { structured } = await call({ query: 'CHEMBL999999991' });
    expect(structured.targets).toEqual([]);
    expect(structured.notice).toBe(
      'No target matched query="CHEMBL999999991" (a ChEMBL target ID). Verify the target ID.',
    );
  });

  /**
   * The /target list route answers no match with an empty 200 page, so a 404 from
   * it is the route gone: an outage on both surfaces, never a not_found whose
   * recovery sends the caller back to this search.
   */
  it.each([
    ['a target-ID query', { query: 'CHEMBL203' }],
    ['a name query', { query: 'COX-2' }],
  ])(
    'fails %s the /target route answers with 404 as upstream_unavailable',
    async (_label, input) => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({}, 404)));
      const result = await runToolContract(chemblSearchTargets, input);
      const hint =
        'Retry shortly. If it persists, ChEMBL may be down (ChemblService.searchTargets).';
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', recovery: { hint } },
        },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('(reason upstream_unavailable');
    },
  );

  it('declares no not_found, which no input reaches', () => {
    expect(chemblSearchTargets.errors?.map((entry) => entry.reason)).not.toContain('not_found');
  });

  it.each(['kinase', 'CHEMBL', 'CHEMBL203 kinase', 'chembl-203'])(
    'keeps the query %j on the preferred-name match',
    async (query) => {
      const requests = stubTargetUpstream();
      await call({ query });
      expect(requests[0]?.searchParams.get('pref_name__icontains')).toBe(query);
      expect(requests[0]?.searchParams.has('target_chembl_id')).toBe(false);
    },
  );

  it('steers a common-name organism to the scientific name ChEMBL records', async () => {
    stubTargetUpstream();
    const { structured, lines } = await call({ gene_symbol: 'EGFR', organism: 'human' });
    const notice =
      'No target matched gene_symbol="EGFR", organism="human". Retry without organism first: it matches the scientific name ChEMBL records, e.g. "Homo sapiens", not a common name. Otherwise verify the gene symbol.';
    expect(structured).toMatchObject({ totalCount: 0, notice });
    expect(lines).toContain(`> ${notice}`);
    const fixed = await call({ gene_symbol: 'EGFR', organism: 'homo sapiens' });
    expect(idsOf(fixed.structured.targets)).toEqual(['CHEMBL203', 'CHEMBL2363049']);
  });

  it('steers a partial target_type to the full class ChEMBL records', async () => {
    stubTargetUpstream();
    const { structured } = await call({ accession: 'P00533', target_type: 'protein' });
    expect(structured.notice).toBe(
      'No target matched accession="P00533", target_type="PROTEIN". Retry without target_type first: it matches one full target class exactly, e.g. "SINGLE PROTEIN". Otherwise verify the accession.',
    );
  });

  it('names both narrowing filters when both were sent', async () => {
    stubTargetUpstream();
    const { structured } = await call({
      gene_symbol: 'EGFR',
      organism: 'human',
      target_type: 'protein',
    });
    expect(structured.notice).toBe(
      'No target matched gene_symbol="EGFR", organism="human", target_type="PROTEIN". Retry without organism and target_type first: organism matches the scientific name ChEMBL records, e.g. "Homo sapiens", not a common name, and target_type matches one full target class exactly, e.g. "SINGLE PROTEIN". Otherwise verify the gene symbol.',
    );
  });

  it('never asks a name-only search to verify an identifier it did not send', async () => {
    stubTargetUpstream();
    const { structured } = await call({ query: 'kinase', organism: 'human' });
    expect(structured.notice).toBe(
      'No target matched query="kinase", organism="human". Retry without organism first: it matches the scientific name ChEMBL records, e.g. "Homo sapiens", not a common name. Otherwise check the spelling or broaden the name query.',
    );
    expect(structured.notice).not.toMatch(/accession|gene/);
  });

  it.each([
    [
      { query: 'zzz' },
      'No target matched query="zzz". Check the spelling or broaden the name query.',
    ],
    [{ gene_symbol: 'ZZZ9' }, 'No target matched gene_symbol="ZZZ9". Verify the gene symbol.'],
    [
      { accession: 'P99999', gene_symbol: 'ZZZ9' },
      'No target matched accession="P99999", gene_symbol="ZZZ9". Verify the accession and the gene symbol.',
    ],
    [
      { accession: 'P99999', query: 'zzz' },
      'No target matched accession="P99999", query="zzz". Verify the accession, or check the spelling or broaden the name query.',
    ],
  ])('advises on exactly the identifiers sent: %j', async (input, notice) => {
    stubTargetUpstream();
    const { structured } = await call(input);
    expect(structured.notice).toBe(notice);
  });

  it('names every filter in the past-the-end notice', async () => {
    stubTargetUpstream();
    const { structured } = await call({
      gene_symbol: 'EGFR',
      organism: 'Homo sapiens',
      target_type: 'single protein',
      limit: 3,
      cursor: encodeCursor({ offset: 900, limit: 3 }),
    });
    expect(structured.targets).toEqual([]);
    expect(structured.notice).toBe(
      'That cursor starts past the end of the 1 targets matching gene_symbol="EGFR", organism="Homo sapiens", target_type="SINGLE PROTEIN" — the walk is complete.',
    );
  });

  it('leads with the clamp disclosure before the zero-hit diagnosis', async () => {
    stubTargetUpstream();
    const { structured, lines } = await call({
      gene_symbol: 'EGFR',
      organism: 'human',
      limit: 150,
    });
    const notice =
      'limit 150 is above the maximum of 100, so 100 was applied. No target matched gene_symbol="EGFR", organism="human". Retry without organism first: it matches the scientific name ChEMBL records, e.g. "Homo sapiens", not a common name. Otherwise verify the gene symbol.';
    expect(structured).toMatchObject({ cap: 100, notice });
    expect(lines).toContain(`> ${notice}`);
  });

  it('describes the target-ID query and the forms organism and target_type match', () => {
    const shape = chemblSearchTargets.input.shape;
    expect(shape.query.description).toContain('CHEMBL203');
    expect(shape.organism.description).toContain('scientific name');
    expect(shape.target_type.description).toContain('full');
    expect(chemblSearchTargets.description).toContain('ChEMBL target ID');
  });
});

/**
 * A fake ChEMBL that honors `offset`/`limit` over a synthetic corpus, so a cursor
 * walk is checked against real row identity instead of a scripted page sequence.
 * Builds a fresh Response per call — a Response body reads only once.
 */
function stubTargetCorpus(total: number): void {
  fetchMock.mockImplementation((url: string | URL) => {
    const params = new URL(String(url)).searchParams;
    const offset = Number(params.get('offset') ?? 0);
    const limit = Number(params.get('limit') ?? 25);
    const ids = params.has(synonymContains) ? [] : corpusIds(total);
    if (params.has('order_by')) ids.sort();
    const targets = ids
      .slice(offset, offset + limit)
      .map((target_chembl_id) => ({ ...egfrRaw, target_chembl_id }));
    return Promise.resolve(jsonResponse({ targets, page_meta: { total_count: ids.length } }));
  });
}

const corpusIds = (total: number) => Array.from({ length: total }, (_, i) => `CHEMBL${i}`);
const idsOf = (targets: { target_chembl_id: string }[]) => targets.map((t) => t.target_chembl_id);

describe('chembl_search_targets — cursor pagination', () => {
  it('continues an existing preferred-name cursor through exhaustion', async () => {
    stubTargetCorpus(7);
    let cursor: string | undefined = encodeCursor({ offset: 2, limit: 2 });
    const walked: string[] = [];
    for (let page = 0; cursor && page < 3; page++) {
      const result = await chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ query: 'kinase', limit: 2, cursor }),
        ctx(),
      );
      walked.push(...idsOf(result.targets));
      cursor = result.nextCursor;
    }
    expect(walked).toEqual(['CHEMBL2', 'CHEMBL3', 'CHEMBL4', 'CHEMBL5', 'CHEMBL6']);
    expect(cursor).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url] of fetchMock.mock.calls) {
      const params = new URL(String(url)).searchParams;
      expect(params.get('pref_name__icontains')).toBe('kinase');
      expect(params.has('order_by')).toBe(false);
    }
  });

  it('returns a nextCursor whenever more matches remain', async () => {
    stubTargetCorpus(873);
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', organism: 'Homo sapiens', limit: 3 }),
      ctx(),
    );
    expect(idsOf(result.targets)).toEqual(['CHEMBL0', 'CHEMBL1', 'CHEMBL10']);
    expect(decodeCursor(result.nextCursor as string, createMockContext({}))).toMatchObject({
      offset: 3,
    });
  });

  it('redeems a cursor into a disjoint, contiguous next page', async () => {
    stubTargetCorpus(873);
    const first = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', limit: 3 }),
      ctx(),
    );
    const second = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({
        query: 'kinase',
        limit: 3,
        cursor: first.nextCursor as string,
      }),
      ctx(),
    );
    const firstIds = idsOf(first.targets);
    const secondIds = idsOf(second.targets);
    expect(firstIds.filter((id) => secondIds.includes(id))).toEqual([]);
    expect([...firstIds, ...secondIds]).toEqual([
      'CHEMBL0',
      'CHEMBL1',
      'CHEMBL10',
      'CHEMBL100',
      'CHEMBL101',
      'CHEMBL102',
    ]);
    // Nested components are flattened on a paged row exactly as on the first page.
    expect(second.targets[0]?.components[0]).toMatchObject({
      accession: 'P00533',
      gene_symbols: ['EGFR'],
    });
  });

  it('walks the whole result set and omits nextCursor on the last page', async () => {
    stubTargetCorpus(7);
    const walked: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    // Bounded so a cursor that fails to advance fails the test instead of hanging.
    for (let page = 0; page < 10; page++) {
      const result = await chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ query: 'kinase', limit: 3, ...(cursor && { cursor }) }),
        ctx(),
      );
      pageSizes.push(result.targets.length);
      walked.push(...idsOf(result.targets));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(pageSizes).toEqual([3, 3, 1]);
    expect(walked).toEqual(corpusIds(7));
    expect(new Set(walked).size).toBe(7);
  });

  it('omits nextCursor when the first page already holds every match', async () => {
    stubTargetCorpus(2);
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', limit: 25 }),
      ctx(),
    );
    expect(result.targets).toHaveLength(2);
    expect(result).not.toHaveProperty('nextCursor');
  });

  it('stops flagging truncation on a full last page, matching the absent cursor', async () => {
    stubTargetCorpus(6);
    const mid = ctx();
    await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({ query: 'kinase', limit: 3 }),
      mid,
    );
    expect(getEnrichment(mid)).toMatchObject({ truncated: true, shown: 3, cap: 3 });

    // Same page size, exactly fills the last page — the cap withholds nothing now.
    const last = ctx();
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({
        query: 'kinase',
        limit: 3,
        cursor: encodeCursor({ offset: 3, limit: 3 }),
      }),
      last,
    );
    expect(result.targets).toHaveLength(3);
    expect(result).not.toHaveProperty('nextCursor');
    expect(getEnrichment(last)).toMatchObject({ truncated: false, shown: 3, cap: 3 });
  });

  it('reports an exhausted walk instead of a bad accession past the end', async () => {
    stubTargetCorpus(7);
    const c = ctx();
    const result = await chemblSearchTargets.handler(
      chemblSearchTargets.input.parse({
        query: 'kinase',
        limit: 3,
        cursor: encodeCursor({ offset: 900, limit: 3 }),
      }),
      c,
    );
    expect(result.targets).toEqual([]);
    expect(result).not.toHaveProperty('nextCursor');
    const enrichment = getEnrichment(c) as { notice?: string; totalCount?: number };
    expect(enrichment.totalCount).toBe(7);
    expect(enrichment.notice).toContain('7');
    expect(enrichment.notice).not.toContain('Verify');
  });

  it('rejects a malformed cursor with InvalidParams and framework recovery', async () => {
    // `handler` is typed to allow a sync return, so normalize before catching.
    const err: unknown = await Promise.resolve(
      chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ query: 'kinase', cursor: '!!not-a-cursor!!' }),
        ctx(),
      ),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err as McpError).data).toMatchObject({
      reason: 'invalid_cursor',
      recovery: { hint: expect.any(String) },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a tampered cursor before anything reaches ChEMBL', async () => {
    const tampered = Buffer.from(JSON.stringify({ offset: 5, limit: 0 })).toString('base64url');
    await expect(
      chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ query: 'kinase', cursor: tampered }),
        ctx(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { offset: 1.5, limit: 3 },
    { offset: 3, limit: 1.5 },
    { offset: 9_007_199_254_740_992, limit: 3 },
    { offset: 3, limit: 9_007_199_254_740_992 },
  ])('rejects a cursor with an unsafe integer field %j', async (state) => {
    const cursor = Buffer.from(JSON.stringify(state)).toString('base64url');
    stubTargetCorpus(7);
    const result = await runToolContract(chemblSearchTargets, { query: 'kinase', cursor });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_cursor',
          recovery: {
            hint: 'Omit cursor to start again, or pass the previous nextCursor unchanged.',
          },
        },
      },
    });
    expect(result.content).toContainEqual({
      type: 'text',
      text: expect.stringContaining(
        'Recovery: Omit `cursor` to start again, or pass the previous nextCursor unchanged.',
      ),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds the rejected cursor echo and describes how to recover', async () => {
    const cursor = '!'.repeat(80);
    const result = await runToolContract(chemblSearchTargets, { query: 'kinase', cursor });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_cursor',
          cursor: `${'!'.repeat(50)}...`,
          recovery: {
            hint: 'Omit cursor to start again, or pass the previous nextCursor unchanged.',
          },
        },
      },
    });
    expect(result.content).toContainEqual({
      type: 'text',
      text: expect.stringContaining(
        'Recovery: Omit `cursor` to start again, or pass the previous nextCursor unchanged.',
      ),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['', '   ', '\t\n'])(
    'reads the blank cursor %j as omitted: the first page',
    async (cursor) => {
      stubTargetCorpus(7);
      const result = await chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ query: 'kinase', limit: 3, cursor }),
        ctx(),
      );
      expect(idsOf(result.targets)).toEqual(['CHEMBL0', 'CHEMBL1', 'CHEMBL2']);
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('offset')).toBe('0');
    },
  );

  it('keeps the missing-input gate ahead of cursor decoding', async () => {
    // A cursor is a resume position, not a query — it must not satisfy the gate.
    await expect(
      chemblSearchTargets.handler(
        chemblSearchTargets.input.parse({ cursor: encodeCursor({ offset: 3, limit: 3 }) }),
        ctx(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'missing_input' } });
  });
});

/**
 * A capped page names `nextCursor` and never advises raising a cap (#79): the
 * framework default dead-ends at the maximum `limit`. Each clause that applies
 * keeps its wording, and the continuation clause comes last.
 */
describe('chembl_search_targets — the capped-page notice (#79)', () => {
  const CONTINUE = (shown: number, total: number) =>
    `Showing ${shown} of ${total}; pass nextCursor back as cursor for the next page.`;

  async function call(input: Record<string, unknown>) {
    const result = await runToolContract(chemblSearchTargets, input, {
      context: { tenantId: 'default' },
    });
    expect(result.isError).toBeFalsy();
    const lines = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n')
      .split('\n');
    return { structured: result.structuredContent as Record<string, unknown>, lines };
  }

  it('names nextCursor on an accession page capped at its limit, on both surfaces', async () => {
    stubTargetCorpus(16);
    const { structured, lines } = await call({ accession: 'P00533', limit: 5 });
    expect(structured).toMatchObject({
      totalCount: 16,
      truncated: true,
      shown: 5,
      cap: 5,
      notice: CONTINUE(5, 16),
    });
    expect(structured.nextCursor).toEqual(expect.any(String));
    expect(lines).toContain(`> ${CONTINUE(5, 16)}`);
    expect(JSON.stringify(structured)).not.toContain('Raise the cap');
  });

  it('names nextCursor on a max-limit page and on the cursor page after it', async () => {
    stubTargetCorpus(250);
    const first = await call({ accession: 'P00533', limit: 100 });
    expect(first.structured.notice).toBe(CONTINUE(100, 250));
    const second = await call({
      accession: 'P00533',
      limit: 100,
      cursor: first.structured.nextCursor,
    });
    expect(second.structured.notice).toBe(CONTINUE(100, 250));
    const last = await call({
      accession: 'P00533',
      limit: 100,
      cursor: second.structured.nextCursor,
    });
    expect(last.structured).not.toHaveProperty('nextCursor');
    expect(last.structured).not.toHaveProperty('notice');
  });

  it('keeps the clamp clause ahead of the continuation clause', async () => {
    stubTargetCorpus(250);
    const { structured } = await call({ accession: 'P00533', limit: 101 });
    expect(structured.notice).toBe(
      `limit 101 is above the maximum of 100, so 100 was applied. ${CONTINUE(100, 250)}`,
    );
  });

  it('keeps the preferred-only clause ahead of the clamp and continuation clauses', async () => {
    // Every list request fails but the preferred one, so the walk answers from preferred names alone.
    fetchMock.mockImplementation((input: string | URL) => {
      const params = new URL(String(input)).searchParams;
      if (params.has(synonymContains) || params.has('only')) {
        return Promise.resolve(jsonResponse({ error_message: 'nf' }, 404));
      }
      const offset = Number(params.get('offset') ?? 0);
      const limit = Number(params.get('limit') ?? 25);
      const targets = corpusIds(150)
        .slice(offset, offset + limit)
        .map((target_chembl_id) => ({ ...egfrRaw, target_chembl_id }));
      return Promise.resolve(jsonResponse({ targets, page_meta: { total_count: 150 } }));
    });
    const { structured } = await call({ query: 'kinase', limit: 101 });
    expect(structured.notice).toBe(
      `Component synonym search was unavailable when this walk started. Results and totalCount cover preferred-name matches only. Omit cursor to retry the full search. limit 101 is above the maximum of 100, so 100 was applied. ${CONTINUE(100, 150)}`,
    );
  });

  /**
   * A name walk merges the preferred-name and synonym lists. Characterizes that a
   * full walk over overlapping lists returns every page at the requested size but
   * the last, each non-final page carrying the continuation notice, no row twice.
   */
  describe('across a merged name walk', () => {
    const preferred = Array.from({ length: 7 }, (_, i) => `CHEMBL${100 + i}`);
    const synonym = ['CHEMBL103', 'CHEMBL104', 'CHEMBL105', 'CHEMBL200', 'CHEMBL201', 'CHEMBL202'];
    const union = [...new Set([...preferred, ...synonym])].sort();

    function stubOverlappingLists(): void {
      fetchMock.mockImplementation((input: string | URL) => {
        const params = new URL(String(input)).searchParams;
        const inSynonym = params.has(synonymContains);
        const inPreferred = params.has('pref_name__icontains');
        let ids = inSynonym && inPreferred ? preferred.filter((id) => synonym.includes(id)) : [];
        if (inSynonym && !inPreferred) ids = [...synonym];
        if (inPreferred && !inSynonym) ids = [...preferred];
        ids.sort();
        const offset = Number(params.get('offset') ?? 0);
        const limit = Number(params.get('limit') ?? 25);
        return Promise.resolve(
          jsonResponse({
            targets: ids
              .slice(offset, offset + limit)
              .map((target_chembl_id) => ({ ...egfrRaw, target_chembl_id })),
            page_meta: { total_count: ids.length },
          }),
        );
      });
    }

    it.each([2, 3, 4, 5])('fills every page but the last at limit %i', async (limit) => {
      stubOverlappingLists();
      const walked: string[] = [];
      const sizes: number[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 12; page++) {
        const { structured } = await call({ query: 'foo', limit, ...(cursor && { cursor }) });
        const targets = structured.targets as { target_chembl_id: string }[];
        sizes.push(targets.length);
        walked.push(...idsOf(targets));
        cursor = structured.nextCursor as string | undefined;
        if (cursor) {
          expect(structured.notice).toBe(CONTINUE(limit, union.length));
        } else {
          expect(structured).not.toHaveProperty('notice');
          break;
        }
      }
      expect(cursor).toBeUndefined();
      expect(walked).toEqual(union);
      for (const size of sizes.slice(0, -1)) expect(size).toBe(limit);
    });
  });
});

describe('chembl_search_targets format()', () => {
  it('renders target id, type, organism, and per-component gene symbols', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL203',
          pref_name: 'Epidermal growth factor receptor',
          target_type: 'SINGLE PROTEIN',
          organism: 'Homo sapiens',
          components: [{ accession: 'P00533', gene_symbols: ['EGFR', 'ERBB1'] }],
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**CHEMBL203**');
    expect(text).toContain('Type: SINGLE PROTEIN');
    expect(text).toContain('accession P00533');
    expect(text).toContain('genes: EGFR, ERBB1');
  });

  it('renders — for a component with no gene symbols and a null accession', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL999',
          pref_name: null,
          target_type: null,
          organism: null,
          components: [{ accession: null, gene_symbols: [] }],
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('(unnamed)');
    expect(text).toContain('accession —');
    expect(text).toContain('genes: —');
  });

  it('renders the empty marker for no targets', () => {
    const blocks = chemblSearchTargets.format!({ targets: [] });
    expect((blocks[0] as { text: string }).text).toContain('No matching targets');
  });

  it('discloses the continuation to a content-only client when a cursor is present', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL203',
          pref_name: 'Epidermal growth factor receptor',
          target_type: 'SINGLE PROTEIN',
          organism: 'Homo sapiens',
          components: [{ accession: 'P00533', gene_symbols: ['EGFR'] }],
        },
      ],
      nextCursor: 'OPAQUE-CURSOR-TOKEN',
    });
    const text = blocks.map((b) => (b as { text: string }).text).join('\n');
    expect(text).toContain('OPAQUE-CURSOR-TOKEN');
    expect(text.toLowerCase()).toContain('cursor');
  });

  it('says nothing about continuing when the page is the last one', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL203',
          pref_name: 'Epidermal growth factor receptor',
          target_type: 'SINGLE PROTEIN',
          organism: 'Homo sapiens',
          components: [{ accession: 'P00533', gene_symbols: ['EGFR'] }],
        },
      ],
    });
    const text = blocks.map((b) => (b as { text: string }).text).join('\n');
    expect(text.toLowerCase()).not.toContain('cursor');
  });

  it('renders every row line of markup-free values unescaped', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL203',
          pref_name: 'Epidermal growth factor receptor',
          target_type: 'SINGLE PROTEIN',
          organism: 'Homo sapiens',
          components: [
            { accession: 'P00533', gene_symbols: ['EGFR', 'ERBB1'] },
            { accession: null, gene_symbols: [] },
          ],
        },
      ],
    });
    expect((blocks[0] as { text: string }).text.split('\n')).toEqual([
      '**CHEMBL203** — Epidermal growth factor receptor',
      'Type: SINGLE PROTEIN | Organism: Homo sapiens',
      '  • accession P00533 | genes: EGFR, ERBB1',
      '  • accession — | genes: —',
    ]);
  });

  /** #44: every upstream string reads back as recorded, around the server's bold ID and bullets. */
  it('renders upstream names, types, organisms, accessions, and genes as the text recorded', () => {
    const blocks = chemblSearchTargets.format!({
      targets: [
        {
          target_chembl_id: 'CHEMBL_1*',
          pref_name: 'Receptor [125I](R) *mutant*',
          target_type: '_SINGLE_ PROTEIN',
          organism: 'Homo <i>sapiens</i>',
          components: [{ accession: 'P0\\*', gene_symbols: ['HLA-A*02', 'GENE\n# H'] }],
        },
      ],
    });
    const { text, nodes } = parseMarkdown((blocks[0] as { text: string }).text);
    expect(text).toBe(
      [
        'CHEMBL_1* — Receptor [125I](R) *mutant*',
        'Type: _SINGLE_ PROTEIN | Organism: Homo <i>sapiens</i>',
        '• accession P0\\* | genes: HLA-A*02, GENE\n# H',
      ].join('\n'),
    );
    expect(markupNodes(nodes)).toEqual([]);
  });
});
