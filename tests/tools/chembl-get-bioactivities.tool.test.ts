/**
 * @fileoverview Behavior tests for the chembl_get_bioactivities flagship beyond
 * the molecule/target input gate: the canvas-disabled path (preview capped at
 * limit, no spill, canvasDisabled output flag), the empty-result notice, the
 * two-phase honest totalCount + potency-ranked preview (#3: isnull=false on the
 * stream, not the count), the compound × target pair (#8: both ids AND upstream,
 * combined appliedFilters.scope, empty pair, both potency views), the
 * include_alternate_forms family read (#37: unchanged requests with the flag off;
 * the parent filter on the count, views, cursor pages, and spill with it on), the canvas
 * handle guidance (#15: describe-then-query named wherever a canvas_id is handed
 * back, and nowhere it is not), the DataCanvas spill path (staged set → canvas_id
 * + spilled:true + table_name "bioactivities" with the staged rows queryable),
 * canvas reuse via canvas_id, the no-spill canvas path, the mint-on-spill canvas and
 * the supplied-canvas staging swap with its per-table write turn (#28), the
 * inline-fit re-stage on a supplied canvas (#31), the offset page walk (#32: tie
 * groups across page edges staged once), the concurrent spill walk under its time
 * budget (#16) and the inline page's one budget (#33), the inline-page cursor (#17:
 * round trip, walk to exhaustion, past the end, malformed, canvas-on cursor pages
 * that never stage), the comment, variant, and source-document row fields with the
 * variant filter (#38, #39), input normalization (#41: canonical IDs, assay_type
 * names, the standard_type case-variant lookup, the limit clamp), and the pure
 * format() (spill note, "not reported" for null potency, the canvas-disabled cap
 * notice for #4, the cursor continuation line, upstream text rendered inert for #44).
 *
 * The DataCanvas is a structural fake wired via setCanvas — the handler runs its
 * real spillover()/acquire() paths against it; `fetch` is stubbed so no live
 * ChEMBL call is made.
 * @module tests/tools/chembl-get-bioactivities.tool
 */

import { setImmediate as nextMacrotask } from 'node:timers/promises';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblGetBioactivities } from '@/mcp-server/tools/definitions/chembl-get-bioactivities.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { markupNodes, parseMarkdown } from '../_commonmark.js';
import {
  type ActivityCorpusOptions,
  activityCorpus,
  type CorpusTraffic,
  corpusTraffic,
  viewRequests,
} from '../_fake-activity-upstream.js';
import { FakeDataCanvas } from '../_fake-canvas.js';
import { drugFamilyUpstream, IMATINIB } from '../_fake-drug-family-upstream.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Script the two-phase upstream (#3): the honest count call returns `honest`; the
 * view stream returns `activities` with `potent` as its page total. The two are told
 * apart by `order_by`, which only the stream carries — view-agnostic, so the same
 * helper scripts both the potency-ranked and the null-potency stream. URL-aware, so
 * call order is irrelevant. `potent` defaults to `honest` (nothing excluded).
 */
function mockUpstream(opts: {
  honest: number;
  potent?: number;
  activities: Record<string, unknown>[];
}): void {
  const potent = opts.potent ?? opts.honest;
  fetchMock.mockImplementation((url: string | URL) => {
    const isStream = String(url).includes('order_by=');
    return Promise.resolve(
      isStream
        ? jsonResponse({
            activities: opts.activities,
            page_meta: { total_count: potent, next: null },
          })
        : jsonResponse({ activities: [], page_meta: { total_count: opts.honest, next: null } }),
    );
  });
}

/**
 * Serve a multi-page view: `rows` corpus rows behind a fake `/activity` that
 * honors `offset` / `limit` as ChEMBL does, walked by the service at `pageSize`
 * rows per page (its CHEMBL_MAX_PAGE_SIZE). The honest count call (no
 * `order_by`) answers `honest`. `afterEach` restores the configured page size.
 */
function mockPagedUpstream(opts: {
  honest: number;
  rows: Record<string, unknown>[];
  pageSize: number;
}): void {
  initChemblService({ ...getServerConfig(), maxPageSize: opts.pageSize });
  fetchMock.mockImplementation(activityCorpus({ honest: opts.honest, rows: opts.rows }));
}

/** Build a raw upstream activity row sized so ~120 of them overflow the 50,000-character preview budget. */
function rawActivity(i: number): Record<string, unknown> {
  return {
    activity_id: 1000 + i,
    molecule_chembl_id: `CHEMBL${i}`,
    molecule_pref_name: `Compound number ${i} with a deliberately verbose name for byte weight`,
    target_chembl_id: 'CHEMBL203',
    target_pref_name: 'Epidermal growth factor receptor',
    target_organism: 'Homo sapiens',
    assay_chembl_id: `CHEMBL${600000 + i}`,
    assay_type: 'B',
    assay_description: `Inhibition of EGFR in a binding assay, replicate ${i}, with extra descriptive text`,
    standard_type: 'IC50',
    standard_relation: '=',
    standard_value: `${(i + 1) * 1.5}`,
    standard_units: 'nM',
    pchembl_value: `${(9 - i / 50).toFixed(2)}`,
    type: 'IC50',
    value: `${(i + 1) * 0.0015}`,
    units: 'uM',
    relation: '=',
  };
}

/**
 * A raw upstream row of the kind the null-potency view exists to reach: a real
 * measurement ChEMBL could not derive a pchembl_value for (censored relation), so
 * `pchembl_value` is absent from the payload entirely rather than sent as null.
 */
function rawNullActivity(i: number): Record<string, unknown> {
  const { pchembl_value: _omitted, ...rest } = rawActivity(i);
  return { ...rest, standard_relation: '>', relation: '>' };
}

/** A row from the Imatinib × K562 intersection — every row carries BOTH IDs. */
function rawPairActivity(i: number): Record<string, unknown> {
  return {
    ...rawActivity(i),
    molecule_chembl_id: 'CHEMBL941',
    molecule_pref_name: 'IMATINIB',
    target_chembl_id: 'CHEMBL385',
    target_pref_name: 'Chronic myelogenous leukemia K562',
  };
}

/** The pair's null-potency counterpart — same intersection, no derivable pchembl_value. */
function rawNullPairActivity(i: number): Record<string, unknown> {
  const { pchembl_value: _omitted, ...rest } = rawPairActivity(i);
  return { ...rest, standard_relation: '>', relation: '>' };
}

/**
 * Script an upstream whose total depends on WHICH filters the request carries —
 * the mocked stand-in for ChEMBL's own AND. A request naming both IDs answers
 * `both`; one naming a single ID answers that side's count. The delta is the whole
 * point: ChEMBL answers 200 for a parameter it does not recognize, so a call that
 * merely succeeds proves nothing — only a narrowed count proves the second filter
 * was forwarded rather than dropped.
 */
function mockPairUpstream(
  counts: { molecule: number; target: number; both: number },
  opts: { rows?: number; row?: (i: number) => Record<string, unknown> } = {},
): void {
  const rowCount = opts.rows ?? 1;
  const row = opts.row ?? rawPairActivity;
  fetchMock.mockImplementation((url: string | URL) => {
    const params = new URL(String(url)).searchParams;
    const hasMolecule = params.has('molecule_chembl_id');
    const hasTarget = params.has('target_chembl_id');
    const total =
      hasMolecule && hasTarget ? counts.both : hasMolecule ? counts.molecule : counts.target;
    const isStream = params.has('order_by');
    return Promise.resolve(
      jsonResponse({
        activities: isStream ? Array.from({ length: rowCount }, (_, i) => row(i)) : [],
        page_meta: { total_count: total, next: null },
      }),
    );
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
  setCanvas(undefined);
  initChemblService(getServerConfig());
});

const ctx = () => createMockContext({ tenantId: 'default', errors: chemblGetBioactivities.errors });

/** Read the enrichment fields the handler wrote for one request. */
function enrichmentOf(c: ReturnType<typeof ctx>) {
  return getEnrichment(c) as { notice?: string; appliedFilters?: { scope?: string } };
}

describe('chembl_get_bioactivities — assay and document scope (#58)', () => {
  const assay = 'CHEMBL683040';
  const document = 'CHEMBL1129035';
  const scope = { assay_chembl_id: assay, document_chembl_id: document };

  function scopedUpstream(rows: Record<string, unknown>[]): void {
    fetchMock.mockImplementation((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/molecule/CHEMBL1642.json')) {
        return Promise.resolve(
          jsonResponse({
            molecule_chembl_id: 'CHEMBL1642',
            molecule_hierarchy: { parent_chembl_id: 'CHEMBL941' },
          }),
        );
      }
      const params = url.searchParams;
      const matched = rows.filter((row) => {
        for (const key of [
          ...Object.keys(scope),
          'molecule_chembl_id',
          'parent_molecule_chembl_id',
          'target_chembl_id',
        ]) {
          if (params.has(key) && params.get(key) !== row[key]) return false;
        }
        const exact = params.get('standard_type');
        const spelling = params.get('standard_type__iexact');
        return (
          (!exact || exact === row.standard_type) &&
          (!spelling || spelling.toLowerCase() === String(row.standard_type).toLowerCase())
        );
      });
      if (params.has('standard_type__iexact')) {
        return Promise.resolve(jsonResponse({ activities: matched.slice(0, 1) }));
      }
      const potency = params.get('pchembl_value__isnull');
      const view = matched.filter((row) => (row.pchembl_value == null) === (potency === 'true'));
      return activityCorpus({ honest: matched.length, rows: view })(input, init);
    });
  }

  async function contract(args: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, args);
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    return { ...result, text };
  }

  const corpus = [
    ...[0, 1, 2].map((i) => ({ ...rawActivity(i), ...scope })),
    ...[3, 4].map((i) => ({ ...rawNullActivity(i), ...scope })),
    { ...rawActivity(5), ...scope, document_chembl_id: 'CHEMBL1' },
    { ...rawNullActivity(6), ...scope, assay_chembl_id: 'CHEMBL2' },
  ];

  it('keeps the existing compound × target count and preview on both surfaces', async () => {
    scopedUpstream(corpus);
    const result = await contract({ molecule_chembl_id: 'CHEMBL1', target_chembl_id: 'CHEMBL203' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      activities: [{ activity_id: 1001 }],
      appliedFilters: { scope: 'molecule CHEMBL1 × target CHEMBL203' },
    });
    expect(result.text).toContain('Scope: molecule CHEMBL1 × target CHEMBL203');
  });

  it.each([
    [{ assay_chembl_id: ' chembl683040 ', document_chembl_id: ' ' }, `assay ${assay}`],
    [{ document_chembl_id: ' chembl1129035 ', assay_chembl_id: '' }, `document ${document}`],
  ])('accepts and normalizes an independent scope %j', async (args, description) => {
    scopedUpstream(corpus);
    const result = await contract(args);
    expect(result.structuredContent).toMatchObject({
      totalCount: 6,
      appliedFilters: { scope: description },
    });
    expect(result.text).toContain(`Scope: ${description}`);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['potency_ranked', [1000, 1001, 1002]],
    ['null_potency', [1003, 1004]],
  ])('walks %s with the full count across both views', async (potency_view, ids) => {
    scopedUpstream(corpus);
    const args = { ...scope, potency_view, limit: 1 };
    const seen: number[] = [];
    let cursor: string | undefined;
    for (const id of ids) {
      const result = await contract({ ...args, ...(cursor && { cursor }) });
      const output = chemblGetBioactivities.output.parse(result.structuredContent);
      expect(result.structuredContent).toMatchObject({
        totalCount: 5,
        activities: [{ activity_id: id, ...scope }],
        appliedFilters: { scope: `assay ${assay} × document ${document}` },
      });
      expect(result.text).toContain(`Scope: assay ${assay} × document ${document}`);
      expect(result.text).toContain(`activity_id ${id}`);
      expect(result.text).toContain('**5** measurements total');
      seen.push(...output.activities.map((row) => row.activity_id));
      cursor = output.nextCursor;
      if (cursor) expect(result.text).toContain(`cursor="${cursor}"`);
    }
    expect(cursor).toBeUndefined();
    expect(seen).toEqual(ids);
    const past = await contract({ ...args, cursor: encodeCursor({ offset: 90, limit: 1 }) });
    expect(past.structuredContent).toMatchObject({ totalCount: 5, activities: [] });
    expect(past.text).toContain('starts past the end');
  });

  it('scopes the exact count, the empty page and the spelling lookup alike', async () => {
    scopedUpstream([
      { ...rawActivity(0), ...scope, standard_type: 'Kd' },
      { ...rawActivity(1), ...scope, standard_type: 'KD', document_chembl_id: 'CHEMBL1' },
    ]);
    const result = await contract({ ...scope, standard_type: 'kd' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      activities: [],
      notice: expect.stringContaining('Re-call with standard_type: "Kd".'),
    });
    expect(result.text).toContain('Re-call with standard_type: "Kd".');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url] of fetchMock.mock.calls) {
      const params = new URL(String(url)).searchParams;
      expect(params.get('assay_chembl_id')).toBe(assay);
      expect(params.get('document_chembl_id')).toBe(document);
    }
  });

  it('ANDs the new IDs with the molecule form or its resolved family and target', async () => {
    const parent = { parent_molecule_chembl_id: 'CHEMBL941' };
    scopedUpstream([
      { ...rawActivity(0), ...scope, ...parent, molecule_chembl_id: 'CHEMBL1642' },
      { ...rawActivity(1), ...scope, ...parent, molecule_chembl_id: 'CHEMBL941' },
      { ...rawActivity(2), ...scope, ...parent, target_chembl_id: 'CHEMBL1' },
      { ...rawActivity(3), ...scope, ...parent, assay_chembl_id: 'CHEMBL4' },
      { ...rawActivity(4), ...scope, ...parent, document_chembl_id: 'CHEMBL5' },
    ]);
    const args = { ...scope, molecule_chembl_id: 'CHEMBL1642', target_chembl_id: 'CHEMBL203' };
    const rest = `× target CHEMBL203 × assay ${assay} × document ${document}`;
    const form = await contract(args);
    expect(form.structuredContent).toMatchObject({
      totalCount: 1,
      activities: [{ activity_id: 1000 }],
      appliedFilters: { scope: `molecule CHEMBL1642 ${rest}` },
    });
    expect(form.text).toContain(`Scope: molecule CHEMBL1642 ${rest}`);
    const family = await contract({ ...args, include_alternate_forms: true });
    const familyScope = `molecule CHEMBL1642 with its alternate forms (parent CHEMBL941) ${rest}`;
    expect(family.structuredContent).toMatchObject({
      totalCount: 2,
      activities: [{ activity_id: 1000 }, { activity_id: 1001 }],
      appliedFilters: { scope: familyScope },
    });
    expect(family.text).toContain(`Scope: ${familyScope}`);
  });

  it('stages scoped rows from both views on one canvas and discloses the row cap', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const config = getServerConfig();
    const originalCap = config.maxSpillRows;
    config.maxSpillRows = 100;
    onTestFinished(() => {
      config.maxSpillRows = originalCap;
    });
    initChemblService({ ...config, maxPageSize: 25 });
    const largeCorpus = [
      { ...rawActivity(150), ...scope, assay_chembl_id: 'CHEMBL1', pchembl_value: '99' },
      { ...rawNullActivity(151), ...scope, document_chembl_id: 'CHEMBL1' },
      ...Array.from({ length: 120 }, (_, i) => ({ ...rawActivity(i), ...scope })),
      ...Array.from({ length: 120 }, (_, i) => ({ ...rawNullActivity(200 + i), ...scope })),
    ];
    scopedUpstream(largeCorpus);

    const ranked = await contract({ ...scope, limit: 2 });
    const rankedOutput = chemblGetBioactivities.output.parse(ranked.structuredContent);
    const unranked = await contract({
      ...scope,
      limit: 2,
      potency_view: 'null_potency',
      canvas_id: rankedOutput.canvas_id,
    });
    for (const [result, table, firstId] of [
      [ranked, 'bioactivities', 1000],
      [unranked, 'bioactivities_null_potency', 1200],
    ] as const) {
      expect(result.structuredContent).toMatchObject({
        totalCount: 240,
        spilled: true,
        canvas_id: rankedOutput.canvas_id,
        table_name: table,
        staged_row_count: 100,
        truncated: true,
        truncated_by: 'row_cap',
        appliedFilters: { scope: `assay ${assay} × document ${document}` },
      });
      expect(result.text).toContain('truncated_by: row_cap');
      expect(result.text).toContain('**240** measurements total');
      expect(result.text).toContain(`Scope: assay ${assay} × document ${document}`);
      expect(stagedIds(fake, rankedOutput.canvas_id, table)).toEqual(
        Array.from({ length: 100 }, (_, i) => firstId + i),
      );
      for (const row of fake.canvases.get(rankedOutput.canvas_id ?? '')?.tables.get(table)?.rows ??
        []) {
        expect(row).toMatchObject(scope);
      }
    }
  });

  it('returns the empty result for a nonmatching pair of known scope IDs', async () => {
    scopedUpstream(corpus);
    const result = await contract({ assay_chembl_id: 'CHEMBL2', document_chembl_id: 'CHEMBL1' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      activities: [],
      totalCount: 0,
      appliedFilters: { scope: 'assay CHEMBL2 × document CHEMBL1' },
    });
    expect(result.text).toContain('No measurements matched');
    expect(result.text).toContain('Scope: assay CHEMBL2 × document CHEMBL1');
  });

  it('keeps the missing_filter recovery for all blank IDs', async () => {
    const result = await contract({ assay_chembl_id: ' ', document_chembl_id: '' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'missing_filter',
          recovery: { hint: expect.stringContaining('assay_chembl_id, or document_chembl_id') },
        },
      },
    });
    expect(result.text).toContain('assay_chembl_id');
    expect(result.text).toContain('document_chembl_id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['assay_chembl_id', 'document_chembl_id'])('rejects an invalid %s', async (key) => {
    const result = await contract({ ...scope, [key]: 'missing-prefix' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(result.text).toContain(key);
    expect(result.text).toContain('Must be a ChEMBL');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('chembl_get_bioactivities — canvas disabled (preview only)', () => {
  it('caps the preview at the limit, marks spilled:false, and flags canvasDisabled', async () => {
    setCanvas(undefined);
    const activities = Array.from({ length: 60 }, (_, i) => rawActivity(i));
    mockUpstream({ honest: 26600, activities });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', limit: 10 }),
      c,
    );
    expect(result.spilled).toBe(false);
    expect(result.canvas_id).toBeNull();
    expect(result.table_name).toBeNull();
    // Preview capped at the requested limit even though 60 rows were available.
    expect(result.activities).toHaveLength(10);
    // #1: the standardized output count is totalCount (totalFound is gone).
    expect(result.totalCount).toBe(26600);
    expect('totalFound' in result).toBe(false);
    // #4: canvasDisabled is on the OUTPUT now (so format() can branch on it), not enrichment.
    expect(result.canvasDisabled).toBe(true);
    expect((getEnrichment(c) as { notice?: string }).notice).toContain('Canvas disabled');
  });

  it('emits a no-match notice for an empty result', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 0, activities: [] });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL25', standard_type: 'IC50' }),
      c,
    );
    expect(result.activities).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect((getEnrichment(c) as { notice?: string }).notice).toContain('No measurements matched');
  });

  it('sends pchembl_value__isnull=false on the stream but NOT on the honest count (#3)', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 26600, potent: 19378, activities: [rawActivity(0)] });
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        standard_type: 'IC50',
        limit: 2,
      }),
      ctx(),
    );
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    const streamUrl = urls.find((u) => u.includes('order_by=-pchembl_value'));
    const countUrl = urls.find((u) => !u.includes('order_by=-pchembl_value'));
    expect(streamUrl).toBeDefined();
    expect(streamUrl).toContain('pchembl_value__isnull=false');
    // The honest-count call must NOT carry the potency presence filter, so totalCount
    // stays the full match count (incl. measurements without a pchembl_value).
    expect(countUrl).toBeDefined();
    expect(countUrl).not.toContain('pchembl_value__isnull');
  });

  it('reports the honest total while the preview leads with potent rows + a potency notice (#3)', async () => {
    setCanvas(undefined);
    // 26600 measurements match; only 19378 carry a pchembl_value. The stream returns
    // potent rows (rawActivity has non-null pchembl_value), the count returns the full total.
    const activities = Array.from({ length: 5 }, (_, i) => rawActivity(i));
    const c = ctx();
    mockUpstream({ honest: 26600, potent: 19378, activities });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', standard_type: 'IC50' }),
      c,
    );
    // totalCount is the honest full match count, NOT the narrowed potent count.
    expect(result.totalCount).toBe(26600);
    // The surfaced preview rows are potent (non-null pchembl_value).
    expect(result.activities[0]?.pchembl_value).not.toBeNull();
    expect(typeof result.activities[0]?.pchembl_value).toBe('number');
    const notice = (getEnrichment(c) as { notice?: string }).notice ?? '';
    expect(notice).toContain('Ranked by potency');
    expect(notice).toContain('19378');
    expect(notice).toContain('26600');
  });
});

describe('chembl_get_bioactivities — molecule × target pair (#8)', () => {
  it('forwards both ids on every upstream call and names both in appliedFilters.scope', async () => {
    setCanvas(undefined);
    mockPairUpstream({ molecule: 4878, target: 76565, both: 116 });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL941',
        target_chembl_id: 'CHEMBL385',
      }),
      c,
    );

    // Both filters ride the honest-count call AND the view stream — not just one.
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url).toContain('molecule_chembl_id=CHEMBL941');
      expect(url).toContain('target_chembl_id=CHEMBL385');
    }

    expect(result.totalCount).toBe(116);
    expect(result.activities[0]?.molecule_chembl_id).toBe('CHEMBL941');
    expect(result.activities[0]?.target_chembl_id).toBe('CHEMBL385');
    // structuredContent surface: the scope must name the target, not silently drop it.
    expect(enrichmentOf(c).appliedFilters?.scope).toBe('molecule CHEMBL941 × target CHEMBL385');
  });

  it('narrows to the intersection instead of either single filter', async () => {
    setCanvas(undefined);
    mockPairUpstream({ molecule: 4878, target: 76565, both: 116 });
    const totalFor = async (input: Record<string, unknown>): Promise<number> => {
      const result = await chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse(input),
        ctx(),
      );
      return result.totalCount;
    };
    // The count delta is the proof the second filter applied. Upstream answers 200
    // for a parameter it does not recognize, so a successful call proves nothing.
    expect(await totalFor({ molecule_chembl_id: 'CHEMBL941' })).toBe(4878);
    expect(await totalFor({ target_chembl_id: 'CHEMBL385' })).toBe(76565);
    expect(await totalFor({ molecule_chembl_id: 'CHEMBL941', target_chembl_id: 'CHEMBL385' })).toBe(
      116,
    );
  });

  it('renders the pair scope on the content[] surface too', () => {
    const trailer = chemblGetBioactivities.enrichmentTrailer?.appliedFilters?.render?.({
      scope: 'molecule CHEMBL941 × target CHEMBL385',
      standard_type: 'IC50',
      pchembl_value_min: null,
      assay_type: null,
      organism: null,
      variant: null,
    });
    expect(trailer).toContain('Scope: molecule CHEMBL941 × target CHEMBL385');
  });

  it('returns the empty-result shape — not an error — for a pair with no measurements', async () => {
    setCanvas(undefined);
    // Aspirin against ABL kinase: a legitimate pair ChEMBL has never measured.
    mockPairUpstream({ molecule: 4087, target: 12000, both: 0 }, { rows: 0 });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL25',
        target_chembl_id: 'CHEMBL2111414',
      }),
      c,
    );
    expect(result.activities).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(enrichmentOf(c).notice).toContain('No measurements matched');
  });

  it('carries the pair into the null-potency view and its own staged table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockPairUpstream(
      { molecule: 4878, target: 76565, both: 120 },
      { rows: 120, row: rawNullPairActivity },
    );
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL941',
        target_chembl_id: 'CHEMBL385',
        potency_view: 'null_potency',
      }),
      ctx(),
    );

    // Both ids forward through the same filter-params path the presence filter rides.
    const streamUrl = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .find((u) => u.includes('order_by='));
    expect(streamUrl).toContain('molecule_chembl_id=CHEMBL941');
    expect(streamUrl).toContain('target_chembl_id=CHEMBL385');
    expect(streamUrl).toContain('pchembl_value__isnull=true');

    expect(result.potency_view).toBe('null_potency');
    expect(result.table_name).toBe('bioactivities_null_potency');
    expect(result.totalCount).toBe(120);
    expect(result.activities.every((a) => a.pchembl_value === null)).toBe(true);

    const instance = await fake.acquire(result.canvas_id ?? undefined, { tenantId: 'default' });
    const staged = (await instance.describe()).find((t) => t.name === 'bioactivities_null_potency');
    expect(staged?.rowCount).toBe(120);
  });

  it('leaves single-id scope and filters exactly as they were', async () => {
    setCanvas(undefined);
    mockPairUpstream({ molecule: 4878, target: 76565, both: 116 });

    const byMolecule = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL941' }),
      byMolecule,
    );
    expect(enrichmentOf(byMolecule).appliedFilters?.scope).toBe('molecule CHEMBL941');

    const byTarget = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL385' }),
      byTarget,
    );
    expect(enrichmentOf(byTarget).appliedFilters?.scope).toBe('target CHEMBL385');

    // The absent side is never invented as an upstream filter. Read as params: every
    // page's `only=` selection names both fields.
    const sent = fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams);
    expect(sent.some((p) => p.has('molecule_chembl_id') && p.has('target_chembl_id'))).toBe(false);
  });

  it('treats a blank id on one side as absent (form-client guard)', async () => {
    setCanvas(undefined);
    mockPairUpstream({ molecule: 4878, target: 76565, both: 116 });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: '   ',
        target_chembl_id: 'CHEMBL385',
      }),
      c,
    );
    expect(enrichmentOf(c).appliedFilters?.scope).toBe('target CHEMBL385');
    expect(result.totalCount).toBe(76565);
    for (const params of fetchMock.mock.calls.map(
      (call) => new URL(String(call[0])).searchParams,
    )) {
      expect(params.has('molecule_chembl_id')).toBe(false);
    }
  });
});

/**
 * Imatinib's measurements across its forms: 200 rows, the mesylate CHEMBL1642 on
 * every third (67) and the parent CHEMBL941 on the rest (133), all under parent
 * CHEMBL941. Every fifth has no pchembl_value (40 null-potency, 160 ranked; the
 * parent alone holds 107 ranked and 26 null), and every fourth is against
 * CHEMBL1862 (50 in the family, 33 on the parent alone).
 */
const FAMILY_ROWS = Array.from({ length: 200 }, (_, i) => {
  const row: Record<string, unknown> = {
    ...rawActivity(i),
    molecule_chembl_id: i % 3 === 0 ? 'CHEMBL1642' : 'CHEMBL941',
    parent_molecule_chembl_id: 'CHEMBL941',
    target_chembl_id: i % 4 === 0 ? 'CHEMBL1862' : 'CHEMBL1936',
  };
  if (i % 5 === 0) delete row.pchembl_value;
  return row;
});

/**
 * `/molecule/{id}` from the imatinib family fixture, and an `/activity` that
 * applies the molecule, parent, target, and pchembl_value presence filters as
 * ChEMBL does, then orders and windows a view request.
 */
function familyActivityUpstream(input: string | URL | Request): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.endsWith('/activity.json')) return drugFamilyUpstream(IMATINIB)(input);
  const params = url.searchParams;
  const matches = (key: string, value: unknown) => !params.has(key) || params.get(key) === value;
  const isNull = params.get('pchembl_value__isnull');
  const selected = FAMILY_ROWS.filter(
    (row) =>
      matches('molecule_chembl_id', row.molecule_chembl_id) &&
      matches('parent_molecule_chembl_id', row.parent_molecule_chembl_id) &&
      matches('target_chembl_id', row.target_chembl_id) &&
      (isNull === null || (isNull === 'true') === (row.pchembl_value === undefined)),
  ).sort(
    (a, b) =>
      Number(b.pchembl_value ?? 0) - Number(a.pchembl_value ?? 0) ||
      Number(a.activity_id) - Number(b.activity_id),
  );
  const offset = Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? 20);
  return Promise.resolve(
    jsonResponse({
      activities: params.has('order_by') ? selected.slice(offset, offset + limit) : [],
      page_meta: { total_count: selected.length, next: null },
    }),
  );
}

describe('chembl_get_bioactivities — include_alternate_forms (#37)', () => {
  const sentUrls = () => fetchMock.mock.calls.map((call) => String(call[0]));
  const activityParams = () =>
    sentUrls()
      .filter((url) => url.includes('/activity.json'))
      .map((url) => new URL(url).searchParams);

  it('sends exactly the molecule-scoped requests of before when the flag is off, the count selecting activity_id alone', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    for (const input of [
      { molecule_chembl_id: 'CHEMBL941' },
      { molecule_chembl_id: 'CHEMBL941', include_alternate_forms: false },
    ]) {
      fetchMock.mockClear();
      const result = await chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse(input),
        ctx(),
      );
      expect(result.totalCount).toBe(133);
      expect(sentUrls()).toEqual([
        'https://www.ebi.ac.uk/chembl/api/data/activity.json?molecule_chembl_id=CHEMBL941&limit=1&offset=0&only=activity_id',
        'https://www.ebi.ac.uk/chembl/api/data/activity.json?molecule_chembl_id=CHEMBL941&limit=25&offset=0&only=activity_comment%2Cactivity_id%2Cassay_chembl_id%2Cassay_description%2Cassay_type%2Cassay_variant_accession%2Cassay_variant_mutation%2Cbao_label%2Cdata_validity_comment%2Cdocument_chembl_id%2Cdocument_year%2Cmolecule_chembl_id%2Cmolecule_pref_name%2Cparent_molecule_chembl_id%2Cpchembl_value%2Cpotential_duplicate%2Crelation%2Cstandard_relation%2Cstandard_type%2Cstandard_units%2Cstandard_value%2Ctarget_chembl_id%2Ctarget_organism%2Ctarget_pref_name%2Ctype%2Cunits%2Cvalue&order_by=-pchembl_value&order_by=activity_id&pchembl_value__isnull=false',
      ]);
    }
  });

  it('reads the whole family by its parent, the two views partitioning the family count', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    const run = (potency_view: 'potency_ranked' | 'null_potency') =>
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({
          molecule_chembl_id: 'CHEMBL941',
          include_alternate_forms: true,
          potency_view,
          limit: 1000,
        }),
        ctx(),
      );
    const ranked = await run('potency_ranked');
    const nulls = await run('null_potency');

    expect(ranked.totalCount).toBe(200);
    expect(nulls.totalCount).toBe(200);
    expect(ranked.activities).toHaveLength(160);
    expect(nulls.activities).toHaveLength(40);
    // The family holds both forms; the parent alone would have held 133.
    expect(new Set(ranked.activities.map((a) => a.molecule_chembl_id))).toEqual(
      new Set(['CHEMBL941', 'CHEMBL1642']),
    );
    expect(sentUrls()[0]).toBe('https://www.ebi.ac.uk/chembl/api/data/molecule/CHEMBL941.json');
    for (const params of activityParams()) {
      expect(params.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
      expect(params.has('molecule_chembl_id')).toBe(false);
    }
  });

  it('resolves a salt to its parent family, rows keeping the form they were measured on', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    const result = await runToolContract(
      chemblGetBioactivities,
      { molecule_chembl_id: 'CHEMBL1642', include_alternate_forms: true, limit: 1000 },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const output = chemblGetBioactivities.output.parse(result.structuredContent);
    expect(output.totalCount).toBe(200);
    expect(output.activities.filter((a) => a.molecule_chembl_id === 'CHEMBL1642')).toHaveLength(53);
    for (const params of activityParams()) {
      expect(params.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
      expect(params.has('molecule_chembl_id')).toBe(false);
    }
    // The scope names the salt asked for and the parent whose family was read, on both surfaces.
    expect(result.structuredContent).toMatchObject({
      appliedFilters: { scope: 'molecule CHEMBL1642 with its alternate forms (parent CHEMBL941)' },
    });
    const lines = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
      .split('\n');
    expect(lines).toContain(
      '- Scope: molecule CHEMBL1642 with its alternate forms (parent CHEMBL941)',
    );
  });

  it('keeps the molecule × target pair narrowing over the family (#8)', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    const totalFor = async (include_alternate_forms: boolean) => {
      const c = ctx();
      const result = await chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({
          molecule_chembl_id: 'CHEMBL941',
          target_chembl_id: 'CHEMBL1862',
          include_alternate_forms,
        }),
        c,
      );
      return { total: result.totalCount, scope: enrichmentOf(c).appliedFilters?.scope };
    };
    expect(await totalFor(true)).toEqual({
      total: 50,
      scope: 'molecule CHEMBL941 with its alternate forms (parent CHEMBL941) × target CHEMBL1862',
    });
    expect(await totalFor(false)).toEqual({
      total: 33,
      scope: 'molecule CHEMBL941 × target CHEMBL1862',
    });
  });

  it('continues the family view through a cursor minted under the flag', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    const input = { molecule_chembl_id: 'CHEMBL1642', include_alternate_forms: true, limit: 100 };
    const first = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse(input),
      ctx(),
    );
    expect(first.activities).toHaveLength(100);
    expect(first.nextCursor).toBeDefined();
    const second = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ ...input, cursor: first.nextCursor }),
      ctx(),
    );
    expect(second.activities).toHaveLength(60);
    expect(second.nextCursor).toBeUndefined();
    const ids = [...first.activities, ...second.activities].map((a) => a.activity_id);
    expect(new Set(ids).size).toBe(160);
    for (const params of activityParams()) {
      expect(params.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
    }
  });

  it('stages the family rows when the flagged view spills', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    fetchMock.mockImplementation(familyActivityUpstream);
    const result = await runToolContract(
      chemblGetBioactivities,
      { molecule_chembl_id: 'CHEMBL1642', include_alternate_forms: true, limit: 5 },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      spilled: true,
      table_name: 'bioactivities',
      staged_row_count: 160,
      totalCount: 200,
      truncated: false,
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text.split('\n')).toContain(
      '- Scope: molecule CHEMBL1642 with its alternate forms (parent CHEMBL941)',
    );
    for (const params of activityParams()) {
      expect(params.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
      expect(params.has('molecule_chembl_id')).toBe(false);
    }
  });

  it('fails an unknown molecule as not_found before any activity request', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(familyActivityUpstream);
    await expect(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({
          molecule_chembl_id: 'CHEMBL000',
          include_alternate_forms: true,
        }),
        ctx(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } });
    expect(activityParams()).toEqual([]);
  });

  it('propagates any other parent-lookup failure rather than falling back to the one form', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation((input: string) =>
      input.includes('/molecule/')
        ? Promise.resolve(jsonResponse({ error_message: 'bad' }, 400))
        : familyActivityUpstream(input),
    );
    await expect(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({
          molecule_chembl_id: 'CHEMBL941',
          include_alternate_forms: true,
        }),
        ctx(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_query' } });
    expect(activityParams()).toEqual([]);
  });
});

describe('chembl_get_bioactivities — canvas handle guidance (#15)', () => {
  it('names chembl_dataframe_describe before chembl_dataframe_query in the spill notice', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const c = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', limit: 25 }),
      c,
    );
    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('chembl_dataframe_describe');
    expect(notice).toContain('chembl_dataframe_query');
    // Columns before SQL — valid SQL needs the schema first.
    expect(notice.indexOf('chembl_dataframe_describe')).toBeLessThan(
      notice.indexOf('chembl_dataframe_query'),
    );
    // Every name must be callable as written — no combined shorthand.
    expect(notice).not.toContain('chembl_dataframe_query/describe');
  });

  it('names both tools in the format() spill note', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [],
      totalCount: 26600,
      potency_view: 'potency_ranked',
      spilled: true,
      canvas_id: 'abc1234567',
      table_name: 'bioactivities',
      staged_row_count: 19378,
      truncated: false,
      truncated_by: null,
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('chembl_dataframe_describe');
    expect(text).toContain('chembl_dataframe_query');
    expect(text).not.toContain('chembl_dataframe_query/describe');
  });

  it('names both tools on canvas_id, and only the SQL tool on table_name', () => {
    const shape = chemblGetBioactivities.output.shape;
    const canvasId = shape.canvas_id.description ?? '';
    expect(canvasId).toContain('chembl_dataframe_describe');
    expect(canvasId).toContain('chembl_dataframe_query');
    expect(canvasId).not.toContain('chembl_dataframe_query/describe');
    // table_name is the SQL FROM target by design, so it names only the query tool.
    const tableName = shape.table_name.description ?? '';
    expect(tableName).toContain('chembl_dataframe_query');
    expect(tableName).not.toContain('chembl_dataframe_describe');
  });

  it('adds no dataframe guidance to the branches that hand back no canvas handle', async () => {
    // Canvas disabled: nothing is staged, so there is nothing to describe or query.
    setCanvas(undefined);
    mockUpstream({ honest: 26600, activities: [rawActivity(0)] });
    const disabled = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', limit: 1 }),
      disabled,
    );
    expect(enrichmentOf(disabled).notice).toContain('Canvas disabled');
    expect(enrichmentOf(disabled).notice).not.toContain('chembl_dataframe_');

    // No match: same reasoning, different branch.
    mockUpstream({ honest: 0, activities: [] });
    const empty = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203' }),
      empty,
    );
    expect(enrichmentOf(empty).notice).not.toContain('chembl_dataframe_');
  });

  it('adds no dataframe guidance when the whole view fit inline', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({ honest: 3, activities: Array.from({ length: 3 }, (_, i) => rawActivity(i)) });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203' }),
      c,
    );
    expect(result.spilled).toBe(false);
    expect(enrichmentOf(c).notice ?? '').not.toContain('chembl_dataframe_');
  });
});

describe('chembl_get_bioactivities — DataCanvas spill', () => {
  it('stages the full set to the bioactivities table and returns canvas_id + spilled:true', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // ~120 fat rows overflow the 50,000-character preview budget, forcing a spill.
    const activities = Array.from({ length: 120 }, (_, i) => rawActivity(i));
    mockUpstream({ honest: 26600, activities });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        standard_type: 'IC50',
        limit: 25,
      }),
      c,
    );
    expect(result.spilled).toBe(true);
    expect(result.table_name).toBe('bioactivities');
    expect(result.canvas_id).toBeTruthy();
    expect(result.canvasDisabled).toBe(false);
    // The inline preview is capped at the requested limit, not the whole set.
    expect(result.activities.length).toBeLessThanOrEqual(25);
    expect(result.totalCount).toBe(26600);

    // The full set is staged on the canvas under "bioactivities" — assert it landed.
    const instance = await fake.acquire(result.canvas_id ?? undefined, { tenantId: 'default' });
    const tables = await instance.describe();
    const bio = tables.find((t) => t.name === 'bioactivities');
    expect(bio).toBeDefined();
    expect(bio?.rowCount).toBe(120);
    // standard_value coerced to a number → DOUBLE column type inferred by the fake.
    expect(bio?.columns.find((col) => col.name === 'standard_value')?.type).toBe('DOUBLE');

    const notice = (getEnrichment(c) as { notice?: string }).notice;
    expect(notice).toContain('bioactivities');
    expect(notice).toContain('chembl_dataframe_describe');
    expect(notice).toContain('chembl_dataframe_query');
  });

  it('reuses an existing canvas when canvas_id is supplied', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // Pre-mint a canvas the handler should reuse rather than minting a fresh one.
    const existing = await fake.acquire(undefined, { tenantId: 'default' });
    const activities = Array.from({ length: 120 }, (_, i) => rawActivity(i));
    mockUpstream({ honest: 999, activities });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        canvas_id: existing.canvasId,
        limit: 25,
      }),
      ctx(),
    );
    expect(result.canvas_id).toBe(existing.canvasId);
    // No second canvas was minted.
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(1);
  });

  it('inlines without spilling when the result fits the preview budget (canvas enabled)', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const activities = Array.from({ length: 3 }, (_, i) => rawActivity(i));
    mockUpstream({ honest: 3, activities });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', limit: 25 }),
      ctx(),
    );
    expect(result.spilled).toBe(false);
    expect(result.canvas_id).toBeNull();
    expect(result.canvasDisabled).toBe(false);
    expect(result.activities).toHaveLength(3);
  });
});

/**
 * 150 ranked rows served by offset in 50-row pages. ~60 rows fill the 50,000-character
 * preview budget, so the preview drain reads the pages at offsets 0 and 50 (the
 * overflow sentinel sits in the second) and the spill reads offset 100 while the
 * table is being registered.
 */
const SPILL_ROWS = Array.from({ length: 150 }, (_, i) => rawActivity(i));

/**
 * Serve SPILL_ROWS, running `interrupt` when the view page at `offset` is
 * requested: a Response it returns replaces that page (an upstream failure), and
 * one it does not return lets the page through (an abort fired mid-request).
 */
function interruptPageAt(offset: number, interrupt: () => Response | undefined): void {
  initChemblService({ ...getServerConfig(), maxPageSize: 50 });
  const corpus = activityCorpus({ honest: 400, rows: SPILL_ROWS });
  fetchMock.mockImplementation((input: string | URL) => {
    const params = new URL(String(input)).searchParams;
    if (params.has('order_by') && Number(params.get('offset')) === offset) {
      const replaced = interrupt();
      if (replaced) return Promise.resolve(replaced);
    }
    return corpus(input);
  });
}

/**
 * A ChEMBL page that answers 400 — an upstream failure withRetry does not retry,
 * which reaches the caller unchanged as invalid_query.
 */
const upstream400 = () => jsonResponse({ error_message: 'Bad request.' }, 400);

/** The error the handler throws for {@link upstream400}. */
const REJECTED = { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_query' } };

/** A ChEMBL activity request that answers 404: the route missing, not a miss. */
const upstream404 = () => jsonResponse({ error_message: 'Not found.' }, 404);

/** Stage a table of each view on a fresh canvas — what a caller's earlier calls left there. */
async function canvasWithBothViews(fake: FakeDataCanvas) {
  const existing = await fake.acquire(undefined, { tenantId: 'default' });
  const ranked = [{ activity_id: 1, molecule_chembl_id: 'CHEMBL1' }];
  const unranked = [{ activity_id: 2, molecule_chembl_id: 'CHEMBL2' }];
  await existing.registerTable('bioactivities', ranked);
  await existing.registerTable('bioactivities_null_potency', unranked);
  return { canvasId: existing.canvasId, ranked, unranked };
}

/** The rows each table on `canvasId` holds, by table name. */
function tablesOn(fake: FakeDataCanvas, canvasId: string): Record<string, unknown[]> {
  const tables = fake.canvases.get(canvasId)?.tables ?? new Map();
  return Object.fromEntries([...tables].map(([name, table]) => [name, table.rows]));
}

/** The rows each registration still in progress on `canvasId` has appended, by table name. */
function pendingOn(fake: FakeDataCanvas, canvasId: string): Record<string, unknown[]> {
  const pending = fake.canvases.get(canvasId)?.pending ?? new Map();
  return Object.fromEntries([...pending].map(([name, table]) => [name, table.rows]));
}

describe('chembl_get_bioactivities — supplied canvas_id across failures (#28)', () => {
  it('keeps a supplied canvas and its tables when upstream fails before anything stages', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, ranked, unranked } = await canvasWithBothViews(fake);
    interruptPageAt(0, upstream400);
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          ctx(),
        ),
      ),
    ).rejects.toMatchObject(REJECTED);
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
  });

  it('keeps a supplied canvas and its tables when the call is cancelled before anything stages', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, ranked, unranked } = await canvasWithBothViews(fake);
    const controller = new AbortController();
    interruptPageAt(50, () => {
      controller.abort();
      return;
    });
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          createMockContext({
            tenantId: 'default',
            errors: chemblGetBioactivities.errors,
            signal: controller.signal,
          }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
  });

  it('keeps a supplied canvas and both its tables when the spill itself fails', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, ranked, unranked } = await canvasWithBothViews(fake);
    const drop = vi.spyOn(fake, 'drop');
    interruptPageAt(100, upstream400);
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          ctx(),
        ),
      ),
    ).rejects.toMatchObject(REJECTED);
    // The canvas a caller handed in is never released, whatever the call did.
    expect(drop).not.toHaveBeenCalled();
    expect(fake.canvases.has(canvasId)).toBe(true);
    // The spill wrote only its own staging table, dropped on failure: the view keeps its earlier rows.
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
  });

  it('keeps a supplied canvas and both its tables when the call is cancelled mid-spill', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, ranked, unranked } = await canvasWithBothViews(fake);
    const drop = vi.spyOn(fake, 'drop');
    // The page at offset 100 never answers, so the spill registers rows 0–99, then waits on it.
    initChemblService({ ...getServerConfig(), maxPageSize: 50 });
    fetchMock.mockImplementation(activityCorpus({ honest: 400, rows: SPILL_ROWS, stallAt: [100] }));
    const controller = new AbortController();
    const call = Promise.resolve(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId }),
        createMockContext({
          tenantId: 'default',
          errors: chemblGetBioactivities.errors,
          signal: controller.signal,
        }),
      ),
    ).catch((error: unknown) => error);
    // Cancel once the spill's registration has appended its partial rows.
    await vi.waitFor(() => {
      expect(Object.values(pendingOn(fake, canvasId)).some((rows) => rows.length === 100)).toBe(
        true,
      );
    });
    // Mid-registration, the view's earlier tables are all there is to read.
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
    controller.abort();

    expect(await call).toMatchObject({ name: 'AbortError' });
    expect(drop).not.toHaveBeenCalled();
    expect(fake.canvases.has(canvasId)).toBe(true);
    // The partial staging rows were never committed, and both earlier tables are intact.
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
  });

  it('keeps the earlier table when the call is cancelled after the spill, before it replaces the table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, ranked, unranked } = await canvasWithBothViews(fake);
    const controller = new AbortController();
    // Cancel the moment the spill's registration completes, before anything replaces the view's table.
    const acquire = fake.acquire.bind(fake);
    vi.spyOn(fake, 'acquire').mockImplementation(async (...args) => {
      const instance = await acquire(...args);
      const register = instance.registerTable.bind(instance);
      instance.registerTable = async (...registration) => {
        const registered = await register(...registration);
        controller.abort();
        return registered;
      };
      return instance;
    });
    interruptPageAt(-1, () => undefined);
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          createMockContext({
            tenantId: 'default',
            errors: chemblGetBioactivities.errors,
            signal: controller.signal,
          }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: ranked,
      bioactivities_null_potency: unranked,
    });
  });

  it('replaces the view table with the spilled rows only once the spill succeeds', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, unranked } = await canvasWithBothViews(fake);
    const unrankedTable = fake.canvases.get(canvasId)?.tables.get('bioactivities_null_potency');
    /**
     * Whole potencies (10–7) lead the view and fractional ones (6.90–6.41) follow,
     * so the preview the spill drains holds no fraction: a table typed from it
     * rather than from the declared schema reads pchembl_value as BIGINT.
     */
    const rows = SPILL_ROWS.map((row, i) => ({
      ...row,
      pchembl_value: i < 100 ? String(10 - Math.floor(i / 25)) : (6.9 - (i - 100) / 100).toFixed(2),
    }));
    initChemblService({ ...getServerConfig(), maxPageSize: 50 });
    fetchMock.mockImplementation(activityCorpus({ honest: 400, rows }));
    const result = await runToolContract(
      chemblGetBioactivities,
      { target_chembl_id: 'CHEMBL203', canvas_id: canvasId, limit: 5 },
      { context: { tenantId: 'default' } },
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      spilled: true,
      canvas_id: canvasId,
      table_name: 'bioactivities',
      staged_row_count: 150,
      truncated: false,
    });
    // The final table holds the new rows at the declared types; no staging table is left behind.
    const tables = fake.canvases.get(canvasId)?.tables;
    expect([...(tables?.keys() ?? [])].sort()).toEqual([
      'bioactivities',
      'bioactivities_null_potency',
    ]);
    expect(stagedIds(fake, canvasId)).toEqual(viewOrder(rows));
    expect(tables?.get('bioactivities')?.columns).toHaveLength(27);
    expect(
      tables?.get('bioactivities')?.columns.find((c) => c.name === 'pchembl_value')?.type,
    ).toBe('DOUBLE');
    // The other view's table is the same object it was: never rewritten.
    expect(tables?.get('bioactivities_null_potency')).toBe(unrankedTable);
    expect(tablesOn(fake, canvasId).bioactivities_null_potency).toEqual(unranked);

    // Both surfaces name the final table, never the staging one.
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(`table "bioactivities" on canvas ${canvasId}`);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('as table `bioactivities`');
    expect(`${notice}\n${text}`).not.toMatch(/staging/i);
  });

  it('loses only the view table, leaving no staging table, when copying the spill fails', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, unranked } = await canvasWithBothViews(fake);
    const engineFault = new McpError(JsonRpcErrorCode.DatabaseError, 'IO Error: disk full');
    fake.nextQueryError = engineFault;
    interruptPageAt(-1, () => undefined);
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          ctx(),
        ),
      ),
    ).rejects.toBe(engineFault);
    // An engine fault inside the copy comes after the old table was dropped; the staging table is cleaned up.
    expect(tablesOn(fake, canvasId)).toEqual({ bioactivities_null_potency: unranked });
    expect(fake.canvases.has(canvasId)).toBe(true);
  });

  /** Three ranked rows CHEMBL204 answers with: an inline fit, ids 1300–1302. */
  const FIT_ROWS = Array.from({ length: 3 }, (_, i) => rawActivity(300 + i));

  /**
   * Serve SPILL_ROWS for CHEMBL203 (a spill) and FIT_ROWS for CHEMBL204 (an inline
   * fit), and hold the first drop of the `bioactivities` table — which only a
   * spill's swap issues — `before` or `after` it runs, until `release()`.
   * `paused` settles once the swap is held.
   */
  function holdSwapDrop(fake: FakeDataCanvas, at: 'before' | 'after') {
    initChemblService({ ...getServerConfig(), maxPageSize: 50 });
    const spillingView = activityCorpus({ honest: 400, rows: SPILL_ROWS });
    const fittingView = activityCorpus({ honest: 3, rows: FIT_ROWS });
    fetchMock.mockImplementation((input: string | URL, init?: RequestInit) =>
      new URL(String(input)).searchParams.get('target_chembl_id') === 'CHEMBL204'
        ? fittingView(input, init)
        : spillingView(input, init),
    );
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const { promise: paused, resolve: hold } = Promise.withResolvers<void>();
    let armed = true;
    const acquire = fake.acquire.bind(fake);
    vi.spyOn(fake, 'acquire').mockImplementation(async (...args) => {
      const instance = await acquire(...args);
      const drop = instance.drop.bind(instance);
      instance.drop = async (name) => {
        if (!armed || name !== 'bioactivities') return await drop(name);
        armed = false;
        const dropped = at === 'after' ? await drop(name) : undefined;
        hold();
        await gate;
        return dropped ?? (await drop(name));
      };
      return instance;
    });
    return { paused, release: () => release() };
  }

  /**
   * Whether `call` settles within a fixed number of event-loop turns. Every request
   * here answers at once, so a write that skips the queue on the view table settles
   * inside a few turns, while a queued one stays parked until `release()`. Counted in
   * turns rather than milliseconds, so the bound holds however loaded the machine is.
   */
  async function settlesUnqueued(call: Promise<unknown>, turns = 50): Promise<boolean> {
    let settled = false;
    call.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (let turn = 0; turn < turns && !settled; turn++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return settled;
  }

  it('lands both of two same-view spills whose swaps overlap on one supplied canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, unranked } = await canvasWithBothViews(fake);
    // Whichever swap drops the view table first is held there until release().
    const { paused, release } = holdSwapDrop(fake, 'after');
    const call = () =>
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            target_chembl_id: 'CHEMBL203',
            canvas_id: canvasId,
          }),
          ctx(),
        ),
      );
    const calls = [call(), call()];
    await paused;
    // Both spills have staged in full, so the other swap is due while the first is held.
    await vi.waitFor(() => {
      const staged = Object.entries(tablesOn(fake, canvasId)).filter(
        ([name, rows]) => name.includes('_staging_') && rows.length === 150,
      );
      expect(staged).toHaveLength(2);
    });
    // Unqueued, the other swap would land on the dropped name and settle, and the
    // held swap's copy would then be refused the name (register_as_clash).
    expect(await settlesUnqueued(Promise.race(calls))).toBe(false);
    release();
    const outcomes = await Promise.allSettled(calls);

    expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(stagedIds(fake, canvasId)).toEqual(viewOrder(SPILL_ROWS));
    expect(tablesOn(fake, canvasId).bioactivities_null_potency).toEqual(unranked);
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      'bioactivities',
      'bioactivities_null_potency',
    ]);
  });

  it.each(['after', 'before'] as const)(
    'holds an inline re-stage arriving %s a swap drops the view table until the swap lands, then lands it',
    async (at) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const { canvasId, unranked } = await canvasWithBothViews(fake);
      const { paused, release } = holdSwapDrop(fake, at);
      const run = (target: string) =>
        Promise.resolve(
          chemblGetBioactivities.handler(
            chemblGetBioactivities.input.parse({ target_chembl_id: target, canvas_id: canvasId }),
            ctx(),
          ),
        );
      const spill = run('CHEMBL203');
      await paused;
      const fit = run('CHEMBL204');
      const fitSettledMidSwap = await settlesUnqueued(fit);
      release();
      const [spilled, fitted] = await Promise.allSettled([spill, fit]);

      // Unqueued, the fit's write lands inside the swap: the copy then refuses the
      // name the fit took (register_as_clash), or the swap's drop takes the fit's rows.
      expect(fitSettledMidSwap).toBe(false);
      expect(spilled).toMatchObject({
        status: 'fulfilled',
        value: { spilled: true, table_name: 'bioactivities', staged_row_count: 150 },
      });
      expect(fitted).toMatchObject({
        status: 'fulfilled',
        value: { spilled: false, table_name: 'bioactivities', staged_row_count: 3 },
      });
      // The later writer is the table, and nothing else on the canvas moved.
      expect(stagedIds(fake, canvasId)).toEqual([1300, 1301, 1302]);
      expect(tablesOn(fake, canvasId).bioactivities_null_potency).toEqual(unranked);
      expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
        'bioactivities',
        'bioactivities_null_potency',
      ]);
    },
  );

  it('leaves the table to the swap before it when a re-stage is cancelled while it waits', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    const { paused, release } = holdSwapDrop(fake, 'after');
    const controller = new AbortController();
    const spill = Promise.resolve(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId }),
        ctx(),
      ),
    );
    await paused;
    const fit = Promise.resolve(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL204', canvas_id: canvasId }),
        createMockContext({
          tenantId: 'default',
          errors: chemblGetBioactivities.errors,
          signal: controller.signal,
        }),
      ),
    ).catch((error: unknown) => error);
    // Parked behind the held swap, so the abort lands while the re-stage waits its turn.
    expect(await settlesUnqueued(fit)).toBe(false);
    controller.abort();
    release();
    const [fitted, spilled] = await Promise.allSettled([fit, spill]);

    expect(fitted).toMatchObject({ value: { name: 'AbortError' } });
    expect(spilled).toMatchObject({ value: { spilled: true, staged_row_count: 150 } });
    expect(stagedIds(fake, canvasId)).toEqual(viewOrder(SPILL_ROWS));
  });

  it('hands the turn on when the swap before a re-stage fails, so the re-stage still lands', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, unranked } = await canvasWithBothViews(fake);
    const { paused, release } = holdSwapDrop(fake, 'before');
    // The swap's copy is the next query the canvas sees; it fails after the drop.
    const engineFault = new McpError(JsonRpcErrorCode.DatabaseError, 'IO Error: disk full');
    fake.nextQueryError = engineFault;
    const run = (target: string) =>
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({ target_chembl_id: target, canvas_id: canvasId }),
          ctx(),
        ),
      );
    const spill = run('CHEMBL203').catch((error: unknown) => error);
    await paused;
    const fit = run('CHEMBL204');
    // Queued behind the held swap before it fails, so the failure is what hands the turn on.
    expect(await settlesUnqueued(fit)).toBe(false);
    release();

    // The failure is the swap's own call's to report; the re-stage after it is unaffected.
    expect(await spill).toBe(engineFault);
    expect(await fit).toMatchObject({ table_name: 'bioactivities', staged_row_count: 3 });
    expect(tablesOn(fake, canvasId)).toEqual({
      bioactivities: expect.any(Array),
      bioactivities_null_potency: unranked,
    });
    expect(stagedIds(fake, canvasId)).toEqual([1300, 1301, 1302]);
  });

  it('returns the replaced table, logging the leftover, when dropping the staging table fails', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    const acquire = fake.acquire.bind(fake);
    vi.spyOn(fake, 'acquire').mockImplementation(async (...args) => {
      const instance = await acquire(...args);
      const drop = instance.drop.bind(instance);
      instance.drop = (name) =>
        name.includes('_staging_') ? Promise.reject(new Error('drop failed')) : drop(name);
      return instance;
    });
    interruptPageAt(-1, () => undefined);
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId }),
      c,
    );
    expect(result).toMatchObject({
      spilled: true,
      table_name: 'bioactivities',
      staged_row_count: 150,
    });
    expect(stagedIds(fake, canvasId)).toEqual(viewOrder(SPILL_ROWS));
    const leftover = Object.keys(tablesOn(fake, canvasId)).filter((name) =>
      name.includes('_staging_'),
    );
    expect(leftover).toHaveLength(1);
    const logged = (
      c.log as unknown as { calls: { level: string; data?: { tableName?: string } }[] }
    ).calls;
    expect(logged).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ tableName: leftover[0] }),
      }),
    );
  });
});

describe('chembl_get_bioactivities — an unnamed first call mints only on spill (#28)', () => {
  const tenant = { tenantId: 'default' };
  const run = (input: Record<string, unknown>, c = ctx()) =>
    chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c);

  /** A spilling call that must succeed once the tenant has a free slot. */
  async function spillSucceeds(fake: FakeDataCanvas): Promise<void> {
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const spilled = await run({ target_chembl_id: 'CHEMBL203' });
    expect(spilled.spilled).toBe(true);
    expect(fake.countForTenant(tenant)).toBe(1);
    expect(tablesOn(fake, spilled.canvas_id ?? '')).toHaveProperty('bioactivities');
  }

  it('mints nothing for an inline fit, with no acquire and no extra request', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    const acquire = vi.spyOn(fake, 'acquire');
    setCanvas(fake.cast());
    mockUpstream({ honest: 3, activities: Array.from({ length: 3 }, (_, i) => rawActivity(i)) });
    const result = await run({ target_chembl_id: 'CHEMBL203' });
    expect(result.spilled).toBe(false);
    expect(result.canvas_id).toBeNull();
    expect(acquire).not.toHaveBeenCalled();
    expect(fake.countForTenant(tenant)).toBe(0);
    // The honest count plus one view page — the fit costs no request it did not before.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await spillSucceeds(fake);
  });

  it('mints nothing for a zero-match call', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    // The live pair CHEMBL4297214 × CHEMBL3137281 shape: nothing matches.
    mockPairUpstream({ molecule: 4, target: 9, both: 0 }, { rows: 0 });
    const result = await run({
      molecule_chembl_id: 'CHEMBL4297214',
      target_chembl_id: 'CHEMBL3137281',
      limit: 5,
    });
    expect(result.totalCount).toBe(0);
    expect(result.canvas_id).toBeNull();
    expect(fake.countForTenant(tenant)).toBe(0);
    await spillSucceeds(fake);
  });

  it('mints nothing when upstream fails before the view spills', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    interruptPageAt(0, upstream400);
    await expect(Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }))).rejects.toMatchObject(
      REJECTED,
    );
    expect(fake.countForTenant(tenant)).toBe(0);
    initChemblService(getServerConfig());
    await spillSucceeds(fake);
  });

  it('propagates a non-capacity mint failure without releasing a held canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const held = await fake.acquire(undefined, tenant);
    const failure = new Error('provider unavailable');
    vi.spyOn(fake, 'acquire').mockRejectedValueOnce(failure);
    const drop = vi.spyOn(fake, 'drop');
    mockUpstream({
      honest: 120,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });

    await expect(Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }))).rejects.toBe(failure);
    expect(drop).not.toHaveBeenCalled();
    expect(fake.canvases.has(held.canvasId)).toBe(true);
  });

  it('releases the canvas it minted when upstream fails mid-spill, keeping the original error', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    const drop = vi.spyOn(fake, 'drop');
    setCanvas(fake.cast());
    interruptPageAt(100, upstream400);
    await expect(Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }))).rejects.toMatchObject(
      REJECTED,
    );
    // The canvas was minted for the spill, then released once it held no table.
    expect(drop).toHaveBeenCalledTimes(1);
    expect(fake.countForTenant(tenant)).toBe(0);
    initChemblService(getServerConfig());
    await spillSucceeds(fake);
  });

  it('releases nothing and mints nothing when a call is cancelled before it spills', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    const controller = new AbortController();
    interruptPageAt(50, () => {
      controller.abort();
      return;
    });
    const cancelled = createMockContext({
      tenantId: 'default',
      errors: chemblGetBioactivities.errors,
      signal: controller.signal,
    });
    await expect(
      Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }, cancelled)),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.countForTenant(tenant)).toBe(0);
    initChemblService(getServerConfig());
    await spillSucceeds(fake);
  });

  it('releases the canvas it minted when a call is cancelled mid-spill', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    const controller = new AbortController();
    /**
     * Cancel the moment the spill has minted its canvas. The walk requests its
     * pages ahead of the spill, so an abort keyed to a page request lands before
     * the mint and never reaches the release this test is for.
     */
    const acquire = fake.acquire.bind(fake);
    const minted = vi.spyOn(fake, 'acquire').mockImplementation(async (...args) => {
      const instance = await acquire(...args);
      controller.abort();
      return instance;
    });
    const drop = vi.spyOn(fake, 'drop');
    interruptPageAt(-1, () => undefined);
    const cancelled = createMockContext({
      tenantId: 'default',
      errors: chemblGetBioactivities.errors,
      signal: controller.signal,
    });
    // The cancellation propagates; releasing the canvas never turns it into a success.
    await expect(
      Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }, cancelled)),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(minted).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledTimes(1);
    expect(fake.countForTenant(tenant)).toBe(0);
    minted.mockRestore();
    initChemblService(getServerConfig());
    await spillSucceeds(fake);
  });

  it('propagates the original failure when releasing the minted canvas fails too', async () => {
    const fake = new FakeDataCanvas();
    const drop = vi.spyOn(fake, 'drop').mockRejectedValue(new Error('release failed'));
    setCanvas(fake.cast());
    interruptPageAt(100, upstream400);
    await expect(Promise.resolve(run({ target_chembl_id: 'CHEMBL203' }))).rejects.toMatchObject(
      REJECTED,
    );
    // The release was attempted; its own failure did not replace the upstream error.
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it('answers an inline fit without canvas_id while the tenant sits at its cap', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    await fake.acquire(undefined, tenant);
    mockUpstream({ honest: 3, activities: Array.from({ length: 3 }, (_, i) => rawActivity(i)) });
    const result = await run({ target_chembl_id: 'CHEMBL203' });
    expect(result.spilled).toBe(false);
    expect(result.activities).toHaveLength(3);
    expect(fake.countForTenant(tenant)).toBe(1);
  });
});

describe('chembl_get_bioactivities — a 404 on the activity route (#64)', () => {
  /**
   * The activity route answers no match with an empty 200 page, so a 404 there is
   * the route missing: an outage to retry, on both surfaces, never a not_found
   * sending the caller back to IDs that were never wrong. Each request of the call
   * names itself in the hint.
   */
  it.each([
    [
      'the honest count',
      'countActivities',
      false,
      () => fetchMock.mockImplementation(() => Promise.resolve(upstream404())),
    ],
    ['the inline page', 'streamActivities', false, () => interruptPageAt(0, upstream404)],
    ['the first spill page', 'spillActivities', true, () => interruptPageAt(0, upstream404)],
    ['a later spill page', 'spillActivities', true, () => interruptPageAt(100, upstream404)],
  ] as const)(
    'fails a 404 on %s as upstream_unavailable',
    async (_label, method, canvasOn, stub) => {
      setCanvas(canvasOn ? new FakeDataCanvas().cast() : undefined);
      stub();
      const result = await runToolContract(
        chemblGetBioactivities,
        { target_chembl_id: 'CHEMBL203' },
        { context: { tenantId: 'default' } },
      );
      const hint = `Retry shortly. If it persists, ChEMBL may be down (ChemblService.${method}).`;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', recovery: { hint } },
        },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(hint);
      expect(text).not.toContain('Verify the ChEMBL ID');
    },
  );
});

describe('chembl_get_bioactivities — canvas_capacity_exhausted (#28)', () => {
  /** A spill against a tenant already holding its one allowed canvas. */
  async function spillAtCap() {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    await fake.acquire(undefined, { tenantId: 'default' });
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    return fake;
  }

  it('declares the reason as a retryable RateLimited failure whose recovery names no drop tool', () => {
    const entry = chemblGetBioactivities.errors?.find(
      (e) => e.reason === 'canvas_capacity_exhausted',
    );
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.RateLimited, retryable: true });
    expect(entry?.recovery).toContain('canvas_id');
    // Staging on an earlier canvas costs that canvas its table for the same view.
    expect(entry?.recovery).toContain('replacing its table for the same potency_view');
    expect(entry?.recovery).toMatch(/narrow/i);
    expect(entry?.recovery).not.toMatch(/drop/i);
  });

  it('re-raises the refusal with the framework failure on cause and cap / activeCount in data', async () => {
    const fake = await spillAtCap();
    const err: unknown = await Promise.resolve(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203' }),
        ctx(),
      ),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.RateLimited);
    expect((err as McpError).data).toMatchObject({
      reason: 'canvas_capacity_exhausted',
      retryable: true,
      cap: 1,
      activeCount: 1,
    });
    // The framework's own hint rides only on cause, never the wire.
    expect((err as McpError).data).not.toHaveProperty('recovery');
    const cause = (err as McpError).cause as McpError;
    expect(cause).toBeInstanceOf(McpError);
    expect(cause.data).toMatchObject({ reason: 'canvas_capacity_exhausted' });
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(1);
  });

  /**
   * Why the refusal is re-raised at all: the framework's hint names no drop tool
   * (mcp-ts-core #748), only reusing a held canvas_id or waiting for idle canvases
   * to expire, so it lacks the routes this tool's own hint adds.
   */
  it("re-raises for this tool's own routes, which the framework's hint lacks", async () => {
    await spillAtCap();
    const err: unknown = await Promise.resolve(
      chemblGetBioactivities.handler(
        chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203' }),
        ctx(),
      ),
    ).catch((e: unknown) => e);
    const cause = (err as McpError).cause as McpError;
    const frameworkHint = (cause.data as { recovery?: { hint?: string } }).recovery?.hint ?? '';
    expect(frameworkHint).toContain('canvas_id');
    expect(frameworkHint).not.toMatch(/drop/i);
    expect(frameworkHint).not.toMatch(/inline|narrow|potency_view/i);
    const ownHint =
      chemblGetBioactivities.errors?.find((e) => e.reason === 'canvas_capacity_exhausted')
        ?.recovery ?? '';
    expect(ownHint).toContain('narrow the filters until the view fits inline');
    expect(ownHint).toContain('replacing its table for the same potency_view');
  });

  it('carries the reason, retryable, and a drop-free recovery on both surfaces', async () => {
    await spillAtCap();
    const result = await runToolContract(
      chemblGetBioactivities,
      { target_chembl_id: 'CHEMBL203' },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({
      reason: 'canvas_capacity_exhausted',
      retryable: true,
      cap: 1,
      activeCount: 1,
    });
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toContain('canvas_id');
    expect(hint).toContain('replacing its table for the same potency_view');
    expect(hint).not.toMatch(/drop/i);

    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain('reason canvas_capacity_exhausted · retryable');
    expect(text).not.toMatch(/drop/i);
  });
});

describe('chembl_get_bioactivities — a supplied canvas_id re-stages the view (#31)', () => {
  const run = (input: Record<string, unknown>, c = ctx()) =>
    chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c);

  /** Both client surfaces, through the production contract boundary. */
  async function contract(input: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, input, {
      context: { tenantId: 'default' },
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    return { structured: result.structuredContent as Record<string, unknown>, text };
  }

  /** Step 2 of the issue: a broad query spills and hands back a canvas_id. */
  async function spillFirst(fake: FakeDataCanvas): Promise<string> {
    setCanvas(fake.cast());
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const first = await run({ target_chembl_id: 'CHEMBL203', standard_type: 'IC50' });
    expect(first.spilled).toBe(true);
    expect(tablesOn(fake, first.canvas_id ?? '').bioactivities).toHaveLength(120);
    return first.canvas_id as string;
  }

  /** Three rows, as `pchembl_value_min: 11` narrows CHEMBL203 IC50 to. */
  const NARROW = Array.from({ length: 3 }, (_, i) => rawActivity(200 + i));

  it('replaces the view table with exactly the inline-fit rows and names it', async () => {
    const fake = new FakeDataCanvas();
    const canvasId = await spillFirst(fake);
    mockUpstream({ honest: 3, activities: NARROW });
    const result = await run({
      target_chembl_id: 'CHEMBL203',
      standard_type: 'IC50',
      pchembl_value_min: 11,
      canvas_id: canvasId,
    });

    expect(result.spilled).toBe(false);
    expect(result.canvas_id).toBe(canvasId);
    expect(result.table_name).toBe('bioactivities');
    expect(result.staged_row_count).toBe(3);
    expect(result.truncated).toBe(false);
    const staged = tablesOn(fake, canvasId).bioactivities as { activity_id: number }[];
    expect(staged.map((row) => row.activity_id)).toEqual([1200, 1201, 1202]);
    expect(result).toEqual(expect.schemaMatching(chemblGetBioactivities.output));
  });

  it('says on both surfaces that the inline fit was staged, and where', async () => {
    const fake = new FakeDataCanvas();
    const canvasId = await spillFirst(fake);
    mockUpstream({ honest: 3, activities: NARROW });
    const { structured, text } = await contract({
      target_chembl_id: 'CHEMBL203',
      canvas_id: canvasId,
    });
    expect(structured).toMatchObject({
      spilled: false,
      canvas_id: canvasId,
      table_name: 'bioactivities',
      staged_row_count: 3,
      truncated: false,
    });
    const notice = (structured as { notice?: string }).notice ?? '';
    expect(notice).toContain(`"bioactivities" on canvas ${canvasId}`);
    expect(notice).toContain('fit inline');
    expect(notice).toContain('chembl_dataframe_describe');
    // content[]: the spill line must not read as "nothing staged".
    expect(text).toContain('spilled: no');
    expect(text).toContain(`\`${canvasId}\``);
    expect(text).toContain('`bioactivities`');
    expect(text).toContain('staged_row_count: 3');
    expect(text).not.toContain('nothing staged');
    expect(text).toContain('truncated: no');
  });

  it('stages the whole fit view, not just the limit-capped preview', async () => {
    const fake = new FakeDataCanvas();
    const canvasId = await spillFirst(fake);
    mockUpstream({ honest: 40, activities: Array.from({ length: 40 }, (_, i) => rawActivity(i)) });
    const c = ctx();
    const result = await run({ target_chembl_id: 'CHEMBL203', limit: 2, canvas_id: canvasId }, c);
    expect(result.activities).toHaveLength(2);
    expect(result.staged_row_count).toBe(40);
    expect(tablesOn(fake, canvasId).bioactivities).toHaveLength(40);
    // The rows past limit are on the table, so the notice says that — not "raise limit".
    expect(enrichmentOf(c).notice).toContain('Showing 2 of the 40 rows');
    expect(enrichmentOf(c).notice).not.toContain('raise limit');
  });

  it('empties the view table on a zero-match re-query, keeping the declared schema', async () => {
    const fake = new FakeDataCanvas();
    const canvasId = await spillFirst(fake);
    mockUpstream({ honest: 0, activities: [] });
    const c = ctx();
    const result = await run({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId }, c);

    expect(result.activities).toEqual([]);
    expect(result.canvas_id).toBe(canvasId);
    expect(result.table_name).toBe('bioactivities');
    expect(result.staged_row_count).toBe(0);
    const table = fake.canvases.get(canvasId)?.tables.get('bioactivities');
    expect(table?.rows).toEqual([]);
    // An empty table still carries every column at its declared type, so SQL keeps working.
    expect(table?.columns).toHaveLength(27);
    expect(table?.columns.find((col) => col.name === 'pchembl_value')?.type).toBe('DOUBLE');
    expect(table?.columns.find((col) => col.name === 'activity_id')?.type).toBe('BIGINT');
    expect(table?.columns.find((col) => col.name === 'document_year')?.type).toBe('INTEGER');
    expect(table?.columns.find((col) => col.name === 'activity_comment')?.type).toBe('VARCHAR');
    expect(table?.columns.find((col) => col.name === 'potential_duplicate')?.type).toBe('BOOLEAN');

    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('No measurements matched');
    expect(notice).toContain(`"bioactivities" on canvas ${canvasId}`);
    const text = (chemblGetBioactivities.format!(result)[0] as { text: string }).text;
    expect(text).toContain('staged_row_count: 0');
    expect(text).toContain('No rows in preview');
  });

  it('leaves the other view table untouched, so both still UNION ALL cleanly', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({
      honest: 4087,
      potent: 3929,
      activities: Array.from({ length: 120 }, (_, i) => rawNullActivity(i)),
    });
    const nullView = await run({ molecule_chembl_id: 'CHEMBL25', potency_view: 'null_potency' });
    const canvasId = nullView.canvas_id as string;
    const unranked = tablesOn(fake, canvasId).bioactivities_null_potency;

    mockUpstream({ honest: 4087, potent: 3, activities: NARROW });
    const ranked = await run({ molecule_chembl_id: 'CHEMBL25', canvas_id: canvasId });
    expect(ranked.table_name).toBe('bioactivities');

    const tables = fake.canvases.get(canvasId)?.tables;
    expect(tables?.get('bioactivities_null_potency')?.rows).toBe(unranked);
    expect(tables?.get('bioactivities')?.rows).toHaveLength(3);
    // Same columns, same order, same types: a UNION ALL over the pair lines up.
    expect(tables?.get('bioactivities')?.columns).toEqual(
      tables?.get('bioactivities_null_potency')?.columns,
    );
  });
});

describe('chembl_get_bioactivities — table_name stages a cohort under its own name (#83)', () => {
  const run = (input: Record<string, unknown>, c = ctx()) =>
    Promise.resolve(chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c));

  /** Both client surfaces, through the production contract boundary. */
  async function contract(input: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, input, {
      context: { tenantId: 'default' },
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    return {
      result,
      text,
      structured: result.structuredContent as Record<string, unknown> & { notice?: string },
    };
  }

  /** A cohort of `n` fat rows whose activity_ids start at 1000 + `from`, enough to spill. */
  const cohort = (from: number, n = 120) =>
    Array.from({ length: n }, (_, i) => rawActivity(from + i));
  const idsOf = (from: number, n = 120) => Array.from({ length: n }, (_, i) => 1000 + from + i);

  /** Serve one cohort for the next call: spills at 120 rows, fits inline at 3. */
  const serve = (from: number, n = 120) =>
    mockUpstream({ honest: n === 120 ? 26600 : n, activities: cohort(from, n) });

  it('leaves an inline fit with a blank name unstaged at capacity (#89)', async () => {
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    await fake.acquire(undefined, { tenantId: 'default' });
    serve(0, 3);
    const { structured } = await contract({
      target_chembl_id: 'CHEMBL203',
      table_name: ' ',
      limit: 1,
    });
    expect(structured).toMatchObject({ canvas_id: null, nextCursor: expect.any(String) });
    expect(structured.notice).not.toContain('table_name');
  });

  describe('named inline staging (#89)', () => {
    const named = { target_chembl_id: 'CHEMBL203', table_name: ' Small ', limit: 1 };
    const tenant = { tenantId: 'default' };

    it.each([0, 3])('stages all %i rows with schema and no replacement claim', async (count) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      serve(0, count);
      const { structured, text } = await contract(named);
      expect(structured).toMatchObject({
        canvas_id: expect.any(String),
        table_name: 'small',
        spilled: false,
        staged_row_count: count,
        truncated: false,
        truncated_by: null,
      });
      expect(structured).not.toHaveProperty('nextCursor');
      expect(structured.activities).toHaveLength(Math.min(count, 1));
      const id = String(structured.canvas_id);
      expect(stagedIds(fake, id, 'small')).toEqual(idsOf(0, count));
      expect(fake.canvases.get(id)?.tables.get('small')?.columns).toContainEqual(
        expect.objectContaining({ name: 'activity_id', type: 'BIGINT' }),
      );
      expect(text).toContain(id);
      expect(text).toContain('as table `small`');
      expect(text).toContain(`staged_row_count: ${count}`);
      expect(text).not.toMatch(/replac|re-stag/);
      expect(structured.notice).not.toMatch(/replac|re-stag/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([0, 3])('returns the capacity refusal for %i rows', async (count) => {
      const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
      setCanvas(fake.cast());
      const held = await fake.acquire(undefined, tenant);
      serve(0, count);
      const { structured, text } = await contract(named);
      expect(structured).toMatchObject({
        error: {
          code: -32003,
          data: {
            reason: 'canvas_capacity_exhausted',
            retryable: true,
            cap: 1,
            activeCount: 1,
            recovery: { hint: expect.stringContaining('omit table_name') },
          },
        },
      });
      expect(text).toContain('omit table_name');
      expect(fake.canvases.has(held.canvasId)).toBe(true);
    });

    it.each(['abort', 'failure'])('releases the new canvas on %s', async (mode) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const held = await fake.acquire(undefined, tenant);
      const controller = new AbortController();
      const acquire = fake.acquire.bind(fake);
      vi.spyOn(fake, 'acquire').mockImplementationOnce(async (...args) => {
        const fresh = await acquire(...args);
        if (mode === 'abort') controller.abort();
        else vi.spyOn(fresh, 'registerTable').mockRejectedValueOnce(new Error('write failed'));
        return fresh;
      });
      serve(0, 3);
      const c = createMockContext({
        ...tenant,
        errors: chemblGetBioactivities.errors,
        signal: controller.signal,
      });
      await expect(run(named, c)).rejects.toMatchObject(
        mode === 'abort' ? { name: 'AbortError' } : { message: 'write failed' },
      );
      expect([...fake.canvases.keys()]).toEqual([held.canvasId]);
    });

    it('never acquires a canvas when the upstream fails', async () => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const acquire = vi.spyOn(fake, 'acquire');
      interruptPageAt(0, upstream400);
      await expect(run(named)).rejects.toMatchObject(REJECTED);
      expect(acquire).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'discloses an ignored name on an empty page (cursor: %s)',
      async (cursor) => {
        setCanvas(cursor ? new FakeDataCanvas().cast() : undefined);
        mockUpstream({ honest: cursor ? 3 : 0, activities: [] });
        const { structured, text } = await contract({
          ...named,
          ...(cursor && { cursor: encodeCursor({ offset: 10, limit: 1 }) }),
        });
        expect(structured.canvas_id).toBeNull();
        for (const surface of [structured.notice, parseMarkdown(text).text]) {
          expect(surface).toContain('table_name was ignored');
          expect(surface).toContain(cursor ? 'past the end' : 'No measurements matched');
        }
      },
    );
  });

  it('stages under the default name when table_name is omitted, blank, or whitespace', async () => {
    for (const extra of [{}, { table_name: '' }, { table_name: ' \t ' }]) {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      serve(0);
      const { structured, text } = await contract({ target_chembl_id: 'CHEMBL203', ...extra });
      expect(structured).toMatchObject({ spilled: true, table_name: 'bioactivities' });
      expect(Object.keys(tablesOn(fake, structured.canvas_id as string))).toEqual([
        'bioactivities',
      ]);
      expect(structured.notice).toContain('as table "bioactivities"');
      expect(structured.notice).toContain('FROM bioactivities WHERE');
      expect(text).toContain('`bioactivities`');
    }
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({
      honest: 150,
      activities: Array.from({ length: 120 }, (_, i) => rawNullActivity(i)),
    });
    const { structured } = await contract({
      target_chembl_id: 'CHEMBL203',
      potency_view: 'null_potency',
      table_name: ' ',
    });
    expect(structured.table_name).toBe('bioactivities_null_potency');
    expect(structured.notice).toContain('FROM bioactivities_null_potency GROUP BY');
  });

  it('stages a spill on a minted canvas as the named table and names it on both surfaces', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    serve(0);
    const { structured, text } = await contract({
      target_chembl_id: 'CHEMBL2835',
      table_name: 'jak1_ic50',
    });
    expect(structured).toMatchObject({ spilled: true, table_name: 'jak1_ic50' });
    const tables = tablesOn(fake, structured.canvas_id as string);
    expect(Object.keys(tables)).toEqual(['jak1_ic50']);
    expect(stagedIds(fake, structured.canvas_id as string, 'jak1_ic50')).toEqual(idsOf(0));
    expect(structured.notice).toContain('as table "jak1_ic50"');
    expect(structured.notice).toContain('FROM jak1_ic50 WHERE');
    expect(structured.notice).not.toContain('FROM bioactivities');
    expect(text).toContain('as table `jak1_ic50`');
  });

  it('writes the null-potency SQL example against the named table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({
      honest: 150,
      activities: Array.from({ length: 120 }, (_, i) => rawNullActivity(i)),
    });
    const { structured } = await contract({
      target_chembl_id: 'CHEMBL203',
      potency_view: 'null_potency',
      table_name: 'jak1_nulls',
    });
    expect(structured.table_name).toBe('jak1_nulls');
    expect(structured.notice).toContain('FROM jak1_nulls GROUP BY');
    expect(Object.keys(tablesOn(fake, structured.canvas_id as string))).toEqual(['jak1_nulls']);
  });

  it('trims and lowercases the name, as DuckDB reads Jak1 and jak1 as one table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    serve(0);
    const result = await run({ target_chembl_id: 'CHEMBL203', table_name: '  Jak1_IC50 ' });
    expect(result.table_name).toBe('jak1_ic50');
    expect(Object.keys(tablesOn(fake, result.canvas_id ?? ''))).toEqual(['jak1_ic50']);
  });

  it('holds two named cohorts on one canvas, each with its own rows, and replaces only a reused name', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    serve(0);
    const first = await run({ target_chembl_id: 'CHEMBL2835', table_name: 'jak1_ic50' });
    const canvasId = first.canvas_id ?? '';

    serve(500);
    const { structured: second } = await contract({
      target_chembl_id: 'CHEMBL2971',
      table_name: 'jak2_ic50',
      canvas_id: canvasId,
    });
    expect(second).toMatchObject({ spilled: true, canvas_id: canvasId, table_name: 'jak2_ic50' });
    expect(second.notice).toContain('replacing any previous table of that name');
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual(['jak1_ic50', 'jak2_ic50']);
    expect(stagedIds(fake, canvasId, 'jak1_ic50')).toEqual(idsOf(0));
    expect(stagedIds(fake, canvasId, 'jak2_ic50')).toEqual(idsOf(500));

    // A default-named call beside them leaves both cohorts alone.
    serve(900);
    await run({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId });
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      'bioactivities',
      'jak1_ic50',
      'jak2_ic50',
    ]);

    // Reusing a name replaces that table alone.
    serve(300);
    await run({ target_chembl_id: 'CHEMBL2835', table_name: 'jak1_ic50', canvas_id: canvasId });
    expect(stagedIds(fake, canvasId, 'jak1_ic50')).toEqual(idsOf(300));
    expect(stagedIds(fake, canvasId, 'jak2_ic50')).toEqual(idsOf(500));
    expect(stagedIds(fake, canvasId, 'bioactivities')).toEqual(idsOf(900));
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      'bioactivities',
      'jak1_ic50',
      'jak2_ic50',
    ]);
  });

  it("lets one cohort take the other view's default name, replacing that table by the same swap", async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId, unranked } = await canvasWithBothViews(fake);
    serve(0);
    const result = await run({
      target_chembl_id: 'CHEMBL203',
      table_name: 'bioactivities_null_potency',
      canvas_id: canvasId,
    });
    expect(result.table_name).toBe('bioactivities_null_potency');
    expect(stagedIds(fake, canvasId, 'bioactivities_null_potency')).toEqual(idsOf(0));
    expect(unranked).toHaveLength(1);
    expect(tablesOn(fake, canvasId).bioactivities).toEqual([
      { activity_id: 1, molecule_chembl_id: 'CHEMBL1' },
    ]);
  });

  it('re-stages an inline fit on a supplied canvas under the name, and names it in the notice', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    serve(200, 3);
    const { structured, text } = await contract({
      target_chembl_id: 'CHEMBL203',
      table_name: 'tyk2',
      canvas_id: canvasId,
    });
    expect(structured).toMatchObject({
      spilled: false,
      table_name: 'tyk2',
      staged_row_count: 3,
    });
    expect(stagedIds(fake, canvasId, 'tyk2')).toEqual(idsOf(200, 3));
    expect(structured.notice).toContain('staged as table "tyk2" on canvas');
    expect(structured.notice).toContain('FROM tyk2 WHERE');
    expect(text).toContain('as table `tyk2`');
    // The view's own default tables are untouched.
    expect(tablesOn(fake, canvasId).bioactivities).toHaveLength(1);
  });

  it('stages an empty named table for a zero match on a supplied canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    mockUpstream({ honest: 0, activities: [] });
    const { structured } = await contract({
      target_chembl_id: 'CHEMBL203',
      table_name: 'none_yet',
      canvas_id: canvasId,
    });
    expect(structured).toMatchObject({ table_name: 'none_yet', staged_row_count: 0 });
    expect(tablesOn(fake, canvasId).none_yet).toEqual([]);
    expect(structured.notice).toContain('Table "none_yet" on canvas');
  });

  it('describes replacement conditionally on a supplied canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    serve(0);
    const first = await contract({ target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50' });
    // A minted canvas held no earlier table to replace.
    expect(first.structured.notice).not.toMatch(/replac/i);
    serve(500);
    const second = await contract({
      target_chembl_id: 'CHEMBL203',
      table_name: 'jak1_ic50',
      canvas_id: first.structured.canvas_id as string,
    });
    expect(second.structured.notice).toContain('staged as table "jak1_ic50" on canvas');
    expect(second.structured.notice).toContain('replacing any previous table of that name');
    expect(second.text).toContain('replacing any previous table of that name');
  });

  it('stages a 63-character name on a supplied canvas through a staging table of its own', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    const name = `a${'b'.repeat(62)}`;
    serve(0);
    const result = await run({
      target_chembl_id: 'CHEMBL203',
      table_name: name,
      canvas_id: canvasId,
    });
    expect(name).toHaveLength(63);
    expect(result).toMatchObject({ spilled: true, table_name: name, staged_row_count: 120 });
    expect(stagedIds(fake, canvasId, name)).toEqual(idsOf(0));
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      name,
      'bioactivities',
      'bioactivities_null_potency',
    ]);
  });

  it('stages a supplied-canvas spill under _staging_<12 hex>, whatever the table name', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    const registered: string[] = [];
    const acquire = fake.acquire.bind(fake);
    vi.spyOn(fake, 'acquire').mockImplementation(async (...args) => {
      const instance = await acquire(...args);
      const registerTable = instance.registerTable.bind(instance);
      instance.registerTable = ((name: string, ...rest: unknown[]) => {
        registered.push(name);
        return (registerTable as (...a: unknown[]) => unknown)(name, ...rest);
      }) as typeof instance.registerTable;
      return instance;
    });
    serve(0);
    await run({ target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50', canvas_id: canvasId });
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatch(/^_staging_[0-9a-f]{12}$/);
  });

  it('leaves the earlier table under the name when its spill fails, and drops the staging table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    serve(0);
    await run({ target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50', canvas_id: canvasId });
    interruptPageAt(100, upstream400);
    await expect(
      run({ target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50', canvas_id: canvasId }),
    ).rejects.toMatchObject(REJECTED);
    expect(stagedIds(fake, canvasId, 'jak1_ic50')).toEqual(idsOf(0));
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      'bioactivities',
      'bioactivities_null_potency',
      'jak1_ic50',
    ]);
  });

  it('leaves the earlier table under the name when the call is cancelled', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    serve(0);
    await run({ target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50', canvas_id: canvasId });
    // The page at offset 100 never answers, so the spill registers rows 0–99 and waits on it.
    initChemblService({ ...getServerConfig(), maxPageSize: 50 });
    fetchMock.mockImplementation(activityCorpus({ honest: 400, rows: SPILL_ROWS, stallAt: [100] }));
    const controller = new AbortController();
    const call = run(
      { target_chembl_id: 'CHEMBL203', table_name: 'jak1_ic50', canvas_id: canvasId },
      createMockContext({
        tenantId: 'default',
        errors: chemblGetBioactivities.errors,
        signal: controller.signal,
      }),
    ).catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(Object.values(pendingOn(fake, canvasId)).some((rows) => rows.length === 100)).toBe(
        true,
      );
    });
    controller.abort();
    expect(await call).toMatchObject({ name: 'AbortError' });
    expect(stagedIds(fake, canvasId, 'jak1_ic50')).toEqual(idsOf(0));
    expect(Object.keys(tablesOn(fake, canvasId)).sort()).toEqual([
      'bioactivities',
      'bioactivities_null_potency',
      'jak1_ic50',
    ]);
  });

  describe('a name the canvas would refuse', () => {
    it.each([
      ['1x', 'identifier_shape'],
      ['a-b', 'identifier_shape'],
      ['has space', 'identifier_shape'],
      ['é', 'identifier_shape'],
      [`a${'b'.repeat(63)}`, 'identifier_shape'],
      ['select', 'identifier_reserved'],
      ['SELECT', 'identifier_reserved'],
      [' From ', 'identifier_reserved'],
    ])('fails %j as %s before any upstream request', async (name, reason) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      serve(0);
      await expect(
        run({ molecule_chembl_id: 'CHEMBL941', include_alternate_forms: true, table_name: name }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    });

    it('declares both reasons, and the thrown error carries the declared recovery on both surfaces', async () => {
      for (const reason of ['identifier_shape', 'identifier_reserved']) {
        const entry = chemblGetBioactivities.errors?.find((e) => e.reason === reason);
        expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
        expect(entry?.recovery).toContain('table_name');
      }
      setCanvas(new FakeDataCanvas().cast());
      for (const [name, reason] of [
        ['a-b', 'identifier_shape'],
        ['select', 'identifier_reserved'],
      ] as const) {
        const { result, text } = await contract({
          target_chembl_id: 'CHEMBL203',
          table_name: name,
        });
        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
        ).error;
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe(reason);
        const hint = (error.data.recovery as { hint: string }).hint;
        expect(hint).toContain('table_name');
        expect(text).toContain(`Recovery: ${hint}`);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not echo an oversized name into the error message', async () => {
      setCanvas(new FakeDataCanvas().cast());
      const err: unknown = await run({
        target_chembl_id: 'CHEMBL203',
        table_name: 'x'.repeat(80_000),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).message.length).toBeLessThan(500);
      expect(JSON.stringify((err as McpError).data).length).toBeLessThan(2_000);
    });

    it('is checked with the canvas disabled too, so one input reads the same on every server', async () => {
      setCanvas(undefined);
      await expect(run({ target_chembl_id: 'CHEMBL203', table_name: '1x' })).rejects.toMatchObject({
        data: { reason: 'identifier_shape' },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('a cursor call', () => {
    it.each(['jak1_ic50', '1x', 'select', 'a-b'])(
      'ignores table_name %j: nothing is staged and a supplied canvas is untouched',
      async (name) => {
        const fake = new FakeDataCanvas();
        setCanvas(fake.cast());
        const { canvasId } = await canvasWithBothViews(fake);
        const before = tablesOn(fake, canvasId);
        mockPagedUpstream({
          honest: 150,
          rows: Array.from({ length: 150 }, (_, i) => rawActivity(i)),
          pageSize: 50,
        });
        const { structured } = await contract({
          target_chembl_id: 'CHEMBL203',
          limit: 5,
          cursor: encodeCursor({ offset: 5, limit: 5 }),
          table_name: name,
          canvas_id: canvasId,
        });
        expect(structured).toMatchObject({ spilled: false, canvas_id: null, table_name: null });
        expect(structured.notice).not.toContain(name);
        expect(tablesOn(fake, canvasId)).toEqual(before);
      },
    );
  });

  it('advertises table_name as an optional string and names it beside the staged-table guidance', () => {
    const shape = chemblGetBioactivities.input.shape;
    expect(shape.table_name.isOptional()).toBe(true);
    const described = shape.table_name.description ?? '';
    expect(described).toContain('bioactivities');
    expect(described).toContain('63');
    expect(described).toMatch(/lowercase/i);
    expect(chemblGetBioactivities.description).toContain('table_name');
    expect(chemblGetBioactivities.output.shape.table_name.description).toContain('table_name');
  });
});

describe('chembl_get_bioactivities — upstream page drain', () => {
  it('stages each tied measurement once when tie groups cross page boundaries (#32)', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // Two 20-row ties at 8.00 and 7.00, each straddling a 50-row page edge.
    const potency = (i: number): string =>
      i < 40
        ? (9.5 - i / 100).toFixed(2)
        : i < 60
          ? '8.00'
          : i < 90
            ? (7.9 - (i - 60) / 100).toFixed(2)
            : i < 110
              ? '7.00'
              : (6.9 - (i - 110) / 100).toFixed(2);
    const rows = Array.from({ length: 150 }, (_, i) => ({
      ...rawActivity(i),
      pchembl_value: potency(i),
    }));
    mockPagedUpstream({ honest: 400, rows, pageSize: 50 });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        pchembl_value_min: 6,
        limit: 25,
      }),
      ctx(),
    );

    expect(result.spilled).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.staged_row_count).toBe(150);
    const staged = fake.canvases.get(result.canvas_id ?? '')?.tables.get('bioactivities')?.rows;
    const ids = (staged ?? []).map((row) => row.activity_id);
    expect(ids).toHaveLength(150);
    expect(new Set(ids).size).toBe(150);
    // The preview still leads with the most potent measurement.
    expect(result.activities[0]?.pchembl_value).toBe(9.5);
    for (const params of viewRequests(fetchMock.mock.calls)) {
      expect(params.getAll('order_by')).toEqual(['-pchembl_value', 'activity_id']);
    }
  });

  it('sends the potency-ranked stream params and stages under "bioactivities" by default', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const activities = Array.from({ length: 120 }, (_, i) => rawActivity(i));
    mockUpstream({ honest: 26600, potent: 19378, activities });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203' }),
      ctx(),
    );
    const streamUrl = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .find((u) => u.includes('order_by='));
    expect(streamUrl).toContain('order_by=-pchembl_value');
    expect(streamUrl).toContain('pchembl_value__isnull=false');
    expect(result.table_name).toBe('bioactivities');
  });
});

/**
 * 500 ranked rows in tie groups of seven, so ties straddle every 50-row page edge
 * and only the `activity_id` tie-break fixes their order across pages.
 */
const TIED_ROWS = Array.from({ length: 500 }, (_, i) => ({
  ...rawActivity(i),
  pchembl_value: (9 - Math.floor(i / 7) / 20).toFixed(2),
}));

/** The view's total order: most potent first, ascending `activity_id` within a tie. */
function viewOrder(rows: Record<string, unknown>[]): number[] {
  return [...rows]
    .sort(
      (a, b) =>
        Number(b.pchembl_value) - Number(a.pchembl_value) ||
        Number(a.activity_id) - Number(b.activity_id),
    )
    .map((row) => Number(row.activity_id));
}

/**
 * Serve `rows` as a view of 50-row pages, walked by a service whose page limiter
 * admits `concurrency` requests (CHEMBL_MAX_CONCURRENT_PAGES). Returns the
 * corpus's traffic counters.
 */
function spillCorpus(
  opts: Omit<ActivityCorpusOptions, 'traffic'> & { concurrency?: number },
): CorpusTraffic {
  const { concurrency = 4, ...corpus } = opts;
  const traffic = corpusTraffic();
  initChemblService({ ...getServerConfig(), maxPageSize: 50, maxConcurrentPages: concurrency });
  fetchMock.mockImplementation(activityCorpus({ ...corpus, traffic }));
  return traffic;
}

/**
 * Set CHEMBL_SPILL_DEADLINE_MS for the rest of the test. The tool reads it from the
 * server config on every call; at its 45 s default it equals the per-call budget an
 * unspilled call gets, so only another value shows which budget a request drew on.
 */
function useSpillDeadline(ms: number): void {
  const config = getServerConfig();
  const original = config.spillDeadlineMs;
  config.spillDeadlineMs = ms;
  onTestFinished(() => {
    config.spillDeadlineMs = original;
  });
}

/** The offsets of every view request, in the order they were sent. */
function requestedOffsets(): number[] {
  return viewRequests(fetchMock.mock.calls).map((params) => Number(params.get('offset')));
}

/** The `activity_id`s of a canvas table, in staged order. */
function stagedIds(fake: FakeDataCanvas, canvasId: string | null, table = 'bioactivities') {
  return (fake.canvases.get(canvasId ?? '')?.tables.get(table)?.rows ?? []).map((row) =>
    Number(row.activity_id),
  );
}

/**
 * Drive fake timers until `promise` settles, returning its outcome and the
 * virtual milliseconds it took. Gives up past `limitMs` of virtual time.
 */
async function settleUnderFakeTimers<T>(
  promise: Promise<T>,
  limitMs = 300_000,
): Promise<{ value?: T; error?: unknown; elapsedMs: number }> {
  const startedAt = Date.now();
  let outcome: { value?: T; error?: unknown } | undefined;
  promise.then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      outcome = { error };
    },
  );
  while (!outcome && Date.now() - startedAt < limitMs) {
    await vi.advanceTimersByTimeAsync(250);
  }
  return { ...outcome, elapsedMs: Date.now() - startedAt };
}

describe('chembl_get_bioactivities — concurrent spill walk (#16)', () => {
  const run = (input: Record<string, unknown>, c = ctx()) =>
    Promise.resolve(chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stages a multi-page view whole, in offset order, while its pages land out of order', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // Later pages answer sooner, so the window completes out of order.
    spillCorpus({ honest: 900, rows: TIED_ROWS, latencyMs: (offset) => 40 - offset / 50 });
    const corpus = fetchMock.getMockImplementation() as ReturnType<typeof activityCorpus>;
    const landed: number[] = [];
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const response = await corpus(input, init);
      const params = new URL(String(input)).searchParams;
      if (params.has('order_by')) landed.push(Number(params.get('offset')));
      return response;
    });
    const { value: result } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203', limit: 25 }),
    );
    if (!result) throw new Error('The spill did not settle.');

    // The precondition: some page answered before a page ahead of it in the view.
    expect(landed).not.toEqual([...landed].sort((a, b) => a - b));
    const expected = viewOrder(TIED_ROWS);
    expect(result.spilled).toBe(true);
    expect(result.staged_row_count).toBe(500);
    expect(result.truncated).toBe(false);
    expect(stagedIds(fake, result.canvas_id)).toEqual(expected);
    // The preview is the head of the same order a sequential walk returns.
    expect(result.activities.map((a) => a.activity_id)).toEqual(expected.slice(0, 25));
    // Every page once, and nothing at or past the view total.
    expect(requestedOffsets().sort((a, b) => a - b)).toEqual(
      Array.from({ length: 10 }, (_, page) => page * 50),
    );
  });

  it('reports truncated_by: null when the view stages whole', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    spillCorpus({ honest: 900, rows: TIED_ROWS });
    const result = await run({ target_chembl_id: 'CHEMBL203' });
    expect(result.truncated).toBe(false);
    expect(result.truncated_by).toBeNull();
    const text = (chemblGetBioactivities.format!(result)[0] as { text: string }).text;
    expect(text).toContain('truncated: no');
  });

  it.each([1, 4])(
    'holds two simultaneous spills to %i page requests in flight between them',
    async (concurrency) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, latencyMs: 5, concurrency });
      const [first, second] = await Promise.all([
        run({ target_chembl_id: 'CHEMBL203' }),
        run({ target_chembl_id: 'CHEMBL204' }),
      ]);
      // The shared limiter binds across both calls — and is used up to its cap.
      expect(traffic.maxInFlight).toBe(concurrency);
      expect(first.staged_row_count).toBe(500);
      expect(second.staged_row_count).toBe(500);
      expect(stagedIds(fake, first.canvas_id)).toEqual(viewOrder(TIED_ROWS));
      expect(stagedIds(fake, second.canvas_id)).toEqual(viewOrder(TIED_ROWS));
    },
  );

  it('stages the pages before a stall that outlasts the deadline, even when later pages completed', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // The page at offset 150 (k = 3) never answers; the window still fetches past it.
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [150] });
    const c = ctx();
    const {
      value: result,
      error,
      elapsedMs,
    } = await settleUnderFakeTimers(run({ target_chembl_id: 'CHEMBL203', limit: 25 }, c));

    expect(error).toBeUndefined();
    // Settles at the 45 s default deadline, inside a client's 60 s request timeout.
    expect(elapsedMs).toBeGreaterThanOrEqual(45_000);
    expect(elapsedMs).toBeLessThan(60_000);
    expect(result?.spilled).toBe(true);
    expect(result?.truncated).toBe(true);
    expect(result?.truncated_by).toBe('time_budget');
    expect(result?.staged_row_count).toBe(150);
    expect(stagedIds(fake, result?.canvas_id ?? null)).toEqual(viewOrder(TIED_ROWS).slice(0, 150));
    // Pages past the stall were requested and answered, and none of them staged.
    expect(requestedOffsets()).toEqual(expect.arrayContaining([200, 250, 300]));

    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('CHEMBL_SPILL_DEADLINE_MS=45000');
    expect(notice).toContain('150 of the 500 rows');
    const text = (chemblGetBioactivities.format!(result!)[0] as { text: string }).text;
    expect(text).toContain('truncated: yes');
    expect(text).toContain('time_budget');
    expect(text).toContain('CHEMBL_SPILL_DEADLINE_MS');
  });

  it('carries the time-budget truncation through the output contract on both surfaces', async () => {
    vi.useFakeTimers();
    setCanvas(new FakeDataCanvas().cast());
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [100] });
    const { value } = await settleUnderFakeTimers(
      runToolContract(chemblGetBioactivities, { target_chembl_id: 'CHEMBL203' }),
    );
    expect(value?.isError).toBeFalsy();
    expect(value?.structuredContent).toMatchObject({
      truncated: true,
      truncated_by: 'time_budget',
      staged_row_count: 100,
    });
    const text = (value?.content ?? []).map((block) => (block.type === 'text' ? block.text : ''));
    expect(text.join('\n')).toContain('time_budget');
    expect(text.join('\n')).toContain('CHEMBL_SPILL_DEADLINE_MS=45000');
  });

  it('ends the spill once the budget would not hold another page, naming the budget on both surfaces', async () => {
    vi.useFakeTimers();
    useSpillDeadline(10_000);
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    /**
     * Every page takes 4 s, four at a time, under a 10 s budget: page 0 lands at 4 s
     * and the four after it at 8 s, when the 2 s left would not hold another page.
     */
    const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, latencyMs: 4_000 });
    const { value, elapsedMs } = await settleUnderFakeTimers(
      runToolContract(chemblGetBioactivities, { target_chembl_id: 'CHEMBL203' }),
    );

    expect(value?.isError).toBeFalsy();
    const structured = value?.structuredContent as { canvas_id?: string; notice?: string };
    expect(structured).toMatchObject({
      spilled: true,
      truncated: true,
      truncated_by: 'time_budget',
      staged_row_count: 250,
    });
    expect(stagedIds(fake, structured.canvas_id ?? null)).toEqual(
      viewOrder(TIED_ROWS).slice(0, 250),
    );
    // Five pages sent, none abandoned, and the call settles before the budget expires.
    expect(requestedOffsets()).toEqual([0, 50, 100, 150, 200]);
    expect(traffic.aborted).toBe(0);
    expect(elapsedMs).toBeLessThan(10_000);

    const ended = 'the time budget (CHEMBL_SPILL_DEADLINE_MS=10000) ended the page walk';
    expect(structured.notice).toContain(ended);
    const text = (value?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain(ended);
    expect(text).toContain(
      'truncated: yes (truncated_by: time_budget) — the time budget (CHEMBL_SPILL_DEADLINE_MS) ended the page walk',
    );
    // The walk stopped with budget to spare, so nothing may say the budget ran out.
    expect(`${structured.notice}\n${text}`).not.toContain('ran out');
  });

  it('stages the prefix as time_budget when the budget cuts the retries of a failing page short', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    /**
     * The page at offset 150 answers HTTP 500 21 s into every attempt. The second
     * attempt fails 43.1–43.9 s in, where the next backoff (2250–3750 ms) would
     * outlast the 45 s budget, so the ladder stops before the deadline expires.
     */
    spillCorpus({
      honest: 900,
      rows: TIED_ROWS,
      failAt: { offset: 150, status: 500 },
      latencyMs: (offset) => (offset === 150 ? 21_000 : 0),
    });
    const { value, elapsedMs } = await settleUnderFakeTimers(
      runToolContract(chemblGetBioactivities, { target_chembl_id: 'CHEMBL203' }),
    );

    expect(value?.isError).toBeFalsy();
    expect(value?.structuredContent).toMatchObject({
      spilled: true,
      truncated: true,
      truncated_by: 'time_budget',
      staged_row_count: 150,
    });
    const canvasId = (value?.structuredContent as { canvas_id?: string } | undefined)?.canvas_id;
    expect(stagedIds(fake, canvasId ?? null)).toEqual(viewOrder(TIED_ROWS).slice(0, 150));
    expect(elapsedMs).toBeLessThan(45_000);
    expect(requestedOffsets().filter((offset) => offset === 150)).toHaveLength(2);
    const text = (value?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('truncated: yes (truncated_by: time_budget)');
    expect(text).toContain('150 of the 500 rows');
    expect(text).toContain('CHEMBL_SPILL_DEADLINE_MS=45000');
  });

  it('fails as upstream_timeout, minting nothing, when the first page outlasts the deadline', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [0] });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(elapsedMs).toBeLessThan(60_000);
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    // Nothing past the stalled first page was requested.
    expect(new Set(requestedOffsets())).toEqual(new Set([0]));
  });

  it('holds the count to the same deadline, fetching no page beyond the first window', async () => {
    vi.useFakeTimers();
    useSpillDeadline(20_000);
    setCanvas(new FakeDataCanvas().cast());
    const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, stallCount: true });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    // The count spends the spill's CHEMBL_SPILL_DEADLINE_MS, not a 45 s budget of its own.
    expect(elapsedMs).toBeGreaterThanOrEqual(20_000);
    expect(elapsedMs).toBeLessThan(25_000);
    // Page 0 went out beside the count; the window behind it is the 4 pages the limiter admits.
    expect(requestedOffsets().sort((a, b) => a - b)).toEqual([0, 50, 100, 150, 200]);
    expect(traffic.inFlight).toBe(0);
  });

  it('fails the call on a page that fails after retries, cancelling the rest and starting none', async () => {
    vi.useFakeTimers();
    setCanvas(new FakeDataCanvas().cast());
    /**
     * 503 at offset 150 on every attempt, its retries spent ~10.5 s in (13.2 s at
     * most with jitter), while the walk still waits on the page at offset 50 (20 s)
     * and the page at 200 (40 s) is in flight behind it. The failure ends the walk
     * when it lands, not once the walk reaches offset 150.
     */
    const traffic = spillCorpus({
      honest: 900,
      rows: TIED_ROWS,
      failAt: { offset: 150, status: 503 },
      latencyMs: (offset) => (offset === 50 ? 20_000 : offset === 200 ? 40_000 : 0),
    });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable' },
    });
    expect(JSON.stringify((error as McpError).data)).not.toContain('upstream failure');
    expect(requestedOffsets().filter((offset) => offset === 150)).toHaveLength(4);
    // Both pages still in flight — the one ahead of the failure and the one behind it — were aborted.
    expect(elapsedMs).toBeLessThan(20_000);
    expect(traffic.aborted).toBe(2);
    expect(traffic.inFlight).toBe(0);
    // No request starts once the walk gave up, however long time runs on.
    const sentByFailure = requestedOffsets().length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requestedOffsets()).toHaveLength(sentByFailure);
  });

  it('aborts its pages in flight when the tenant cap refuses the spill a canvas', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas({ maxCanvasesPerTenant: 1 });
    setCanvas(fake.cast());
    await fake.acquire(undefined, { tenantId: 'default' });
    // The view overflows the preview within its first three pages; the pages behind them never answer.
    const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [150, 200, 250, 300] });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );

    expect(error).toMatchObject({ data: { reason: 'canvas_capacity_exhausted' } });
    // The refusal ends the call at once, and the walk's stalled pages are released with it.
    expect(elapsedMs).toBeLessThan(1_000);
    expect(traffic.aborted).toBeGreaterThan(0);
    expect(traffic.inFlight).toBe(0);
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(1);
  });

  it('reports a caller abort before the deadline as cancelled, never as a deadline partial', async () => {
    vi.useFakeTimers();
    setCanvas(new FakeDataCanvas().cast());
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [150] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 44_000);
    const { value, elapsedMs } = await settleUnderFakeTimers(
      runToolContract(
        chemblGetBioactivities,
        { target_chembl_id: 'CHEMBL203' },
        { context: { tenantId: 'default', signal: controller.signal } },
      ),
    );
    expect(elapsedMs).toBeLessThan(45_000);
    expect(value?.isError).toBe(true);
    expect(value?.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('surfaces the caller abort itself from the handler, mid-request or mid-backoff', async () => {
    vi.useFakeTimers();
    setCanvas(new FakeDataCanvas().cast());
    for (const [corpus, abortAtMs] of [
      [{ stallAt: [150] }, 10_000],
      [{ failAt: { offset: 150, status: 503 } }, 1_000],
    ] as const) {
      spillCorpus({ honest: 900, rows: TIED_ROWS, ...corpus });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), abortAtMs);
      const cancelled = createMockContext({
        tenantId: 'default',
        errors: chemblGetBioactivities.errors,
        signal: controller.signal,
      });
      const { error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }, cancelled),
      );
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(elapsedMs).toBeLessThan(abortAtMs + 1_000);
    }
  });

  it('drops a cancelled call from the limiter queue without sending its page', async () => {
    vi.useFakeTimers();
    setCanvas(new FakeDataCanvas().cast());
    spillCorpus({ honest: 900, rows: TIED_ROWS, latencyMs: 1_000, concurrency: 1 });
    const queued = new AbortController();
    const waiting = createMockContext({
      tenantId: 'default',
      errors: chemblGetBioactivities.errors,
      signal: queued.signal,
    });
    const first = settleUnderFakeTimers(run({ target_chembl_id: 'CHEMBL203' }));
    // The second call's first page waits behind the first call's page in the limiter.
    const second = run({ molecule_chembl_id: 'CHEMBL25' }, waiting).catch(
      (error: unknown) => error,
    );
    setTimeout(() => queued.abort(), 500);
    const { value } = await first;
    expect(await second).toMatchObject({ name: 'AbortError' });
    expect(value?.staged_row_count).toBe(500);
    // Ten pages for the first call, none for the cancelled one.
    expect(viewRequests(fetchMock.mock.calls).filter((p) => p.has('molecule_chembl_id'))).toEqual(
      [],
    );
  });

  it('notes the time budget when the deadline cuts an inline fit short', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // One 50-row page arrives, then the view stalls: the fetched rows fit inline.
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [50] });
    const c = ctx();
    const { value: result } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203', limit: 25 }, c),
    );
    expect(result?.spilled).toBe(false);
    expect(result?.canvas_id).toBeNull();
    expect(result?.truncated).toBe(false);
    expect(result?.truncated_by).toBeNull();
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('CHEMBL_SPILL_DEADLINE_MS=45000');
    expect(notice).toContain('50 of the 500 rows');
    expect(notice).not.toContain('raise limit');
    // Nothing was staged, so a cursor reaches the rows past this page (#17).
    expect(notice).toContain('pass nextCursor back as cursor');
    const nextCursor = result?.nextCursor as string;
    expect(decodeCursor(nextCursor, createMockContext({}))).toMatchObject({ offset: 25 });

    // The cursor page resumes the view where the cut-short fit's page ended.
    const { value: page } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203', limit: 25, cursor: nextCursor }),
    );
    expect(page?.activities.map((a) => a.activity_id)).toEqual(viewOrder(TIED_ROWS).slice(25, 50));
    expect(decodeCursor(page?.nextCursor as string, createMockContext({}))).toMatchObject({
      offset: 50,
    });
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
  });

  it('names the budget that ended an inline fit short on both surfaces, before it expired', async () => {
    vi.useFakeTimers();
    useSpillDeadline(10_000);
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    // Page 0 takes 6 s of a 10 s budget, and the 4 s left would not hold another page like it.
    spillCorpus({
      honest: 900,
      rows: TIED_ROWS,
      latencyMs: (offset) => (offset === 0 ? 6_000 : 0),
    });
    const { value, elapsedMs } = await settleUnderFakeTimers(
      runToolContract(chemblGetBioactivities, { target_chembl_id: 'CHEMBL203', limit: 25 }),
    );

    expect(value?.isError).toBeFalsy();
    const structured = value?.structuredContent as { notice?: string; nextCursor?: string };
    // The one fetched page fit inline with no canvas_id, so nothing was staged.
    expect(structured).toMatchObject({ spilled: false, canvas_id: null, truncated: false });
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    expect(requestedOffsets()).toEqual([0]);
    expect(elapsedMs).toBeLessThan(10_000);

    const ended =
      'The time budget (CHEMBL_SPILL_DEADLINE_MS=10000) ended the page walk after 50 of the 500 rows in this view, so nothing was staged';
    expect(structured.notice).toContain(ended);
    const text = (value?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain(ended);
    expect(`${structured.notice}\n${text}`).not.toContain('ran out');
    expect(decodeCursor(structured.nextCursor as string, createMockContext({}))).toMatchObject({
      offset: 25,
    });
  });

  it('marks a deadline-cut inline fit re-staged on a supplied canvas as truncated by the time budget', async () => {
    vi.useFakeTimers();
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const existing = await fake.acquire(undefined, { tenantId: 'default' });
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [50] });
    const { value: result } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203', canvas_id: existing.canvasId }),
    );
    expect(result?.spilled).toBe(false);
    expect(result?.staged_row_count).toBe(50);
    expect(result?.truncated).toBe(true);
    expect(result?.truncated_by).toBe('time_budget');
    expect(stagedIds(fake, existing.canvasId)).toEqual(viewOrder(TIED_ROWS).slice(0, 50));
  });
});

describe('chembl_get_bioactivities — one budget for an inline page (#33)', () => {
  const run = (input: Record<string, unknown>) =>
    Promise.resolve(
      chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), ctx()),
    );

  beforeEach(() => {
    vi.useFakeTimers();
    setCanvas(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails a stalled count inside the budget, its page already sent beside it', async () => {
    const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, stallCount: true });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(elapsedMs).toBeLessThan(60_000);
    expect(requestedOffsets()).toEqual([0]);
    expect(traffic.inFlight).toBe(0);
  });

  it('sends the page with the count, so it has the whole budget', async () => {
    // The count answers after 40 s; the page never answers.
    spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [0] });
    const corpus = fetchMock.getMockImplementation() as ReturnType<typeof activityCorpus>;
    const pageStarts: number[] = [];
    const startedAt = Date.now();
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      if (!input.includes('order_by=')) {
        return new Promise((resolve) => setTimeout(() => resolve(corpus(input, init)), 40_000));
      }
      pageStarts.push(Date.now() - startedAt);
      return corpus(input, init);
    });
    const { error, elapsedMs } = await settleUnderFakeTimers(
      run({ target_chembl_id: 'CHEMBL203' }),
    );
    expect(error).toMatchObject({ data: { reason: 'upstream_timeout' } });
    expect(elapsedMs).toBeLessThan(60_000);
    expect(Math.min(...pageStarts)).toBe(0);
    expect(Math.max(...pageStarts)).toBeLessThan(45_000);
  });
});

describe('chembl_get_bioactivities — the total count beside page 0 (#78)', () => {
  const run = (input: Record<string, unknown>, c = ctx()) =>
    Promise.resolve(chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c));

  /** Every request without a view `order_by` or a spelling lookup: the honest counts. */
  const countRequests = () =>
    fetchMock.mock.calls
      .map((call) => new URL(String(call[0])).searchParams)
      .filter((params) => !params.has('order_by') && !params.has('standard_type__iexact'));

  /** Unhandled rejections raised while the test ran. */
  function trackUnhandled(): unknown[] {
    const seen: unknown[] = [];
    const record = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', record);
    onTestFinished(() => {
      process.off('unhandledRejection', record);
    });
    return seen;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('the count request', () => {
    it('selects activity_id alone and leaves totalCount unchanged', async () => {
      setCanvas(undefined);
      spillCorpus({ honest: 900, rows: TIED_ROWS.slice(0, 40) });
      const result = await run({ target_chembl_id: 'CHEMBL203', limit: 5 });
      const [count, ...others] = countRequests();
      expect(countRequests()).toHaveLength(1);
      expect(count?.getAll('only')).toEqual(['activity_id']);
      expect(count?.get('limit')).toBe('1');
      expect(others).toEqual([]);
      expect(result.totalCount).toBe(900);
    });

    it('is still sent under potency_view null_potency, whose totalCount spans both views', async () => {
      setCanvas(undefined);
      spillCorpus({ honest: 900, rows: TIED_ROWS.slice(0, 3) });
      const result = await run({ target_chembl_id: 'CHEMBL203', potency_view: 'null_potency' });
      expect(countRequests()).toHaveLength(1);
      expect(result.totalCount).toBe(900);
      expect(result.activities).toHaveLength(3);
    });
  });

  describe('under pchembl_value_min', () => {
    /** The floor's view total, apart from the honest count a request without it would see. */
    const VIEW_TOTAL = 500;

    it.each([
      ['inline, canvas disabled', { limit: 25 }, false],
      [
        'a cursor page, canvas enabled',
        { limit: 25, cursor: encodeCursor({ offset: 25, limit: 25 }) },
        true,
      ],
      ['a spill', {}, true],
    ] as const)(
      'sends no count on %s, and totalCount is the view total',
      async (_label, extra, canvas) => {
        if (canvas) setCanvas(new FakeDataCanvas().cast());
        else setCanvas(undefined);
        spillCorpus({ honest: 900, rows: TIED_ROWS });
        const result = await run({ target_chembl_id: 'CHEMBL203', pchembl_value_min: 6, ...extra });
        expect(countRequests()).toEqual([]);
        expect(requestedOffsets().length).toBeGreaterThan(0);
        expect(result.totalCount).toBe(VIEW_TOTAL);
        const text = (chemblGetBioactivities.format!(result)[0] as { text: string }).text;
        expect(text).toContain(`**${VIEW_TOTAL}** measurements total`);
      },
    );

    it('still looks up the recorded spelling of a standard_type that matched nothing', async () => {
      setCanvas(undefined);
      fetchMock.mockImplementation((input: string | URL) => {
        const params = new URL(String(input)).searchParams;
        const variant = params.has('standard_type__iexact');
        return Promise.resolve(
          jsonResponse({
            activities: variant ? [{ ...rawActivity(0), standard_type: 'IC50' }] : [],
            page_meta: { total_count: variant ? 26600 : 0 },
          }),
        );
      });
      const c = ctx();
      const result = await run(
        { target_chembl_id: 'CHEMBL203', standard_type: 'ic50', pchembl_value_min: 6 },
        c,
      );
      expect(countRequests()).toEqual([]);
      expect(result.totalCount).toBe(0);
      expect(
        fetchMock.mock.calls.filter((call) => String(call[0]).includes('standard_type__iexact')),
      ).toHaveLength(1);
      expect(enrichmentOf(c).notice).toContain('Re-call with standard_type: "IC50".');
    });
  });

  describe('one deadline for the count and page 0', () => {
    it('completes an inline page whose count and page each take 25 s inside one 45 s deadline', async () => {
      vi.useFakeTimers();
      setCanvas(undefined);
      const traffic = spillCorpus({
        honest: 900,
        rows: TIED_ROWS,
        countLatencyMs: 25_000,
        latencyMs: 25_000,
      });
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', limit: 25 }),
      );
      expect(error).toBeUndefined();
      expect(value?.totalCount).toBe(900);
      expect(value?.activities).toHaveLength(25);
      // In flight together: one 25 s wait, not two.
      expect(elapsedMs).toBeGreaterThanOrEqual(25_000);
      expect(elapsedMs).toBeLessThan(30_000);
      expect(traffic.maxInFlight).toBe(1);
    });

    it('completes a spill whose count and first page each take 25 s inside one 45 s deadline', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      spillCorpus({
        honest: 900,
        rows: TIED_ROWS,
        countLatencyMs: 25_000,
        latencyMs: (offset) => (offset === 0 ? 25_000 : 0),
      });
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', limit: 25 }),
      );
      // Serial, the first page would start with 20 s left and time out at 45 s.
      expect(error).toBeUndefined();
      expect(value?.totalCount).toBe(900);
      expect(value?.activities).toHaveLength(25);
      expect(elapsedMs).toBeGreaterThanOrEqual(25_000);
      expect(elapsedMs).toBeLessThan(30_000);
    });

    it('stages a whole spill once the count answers, the pages it held already in hand', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      spillCorpus({ honest: 900, rows: TIED_ROWS, countLatencyMs: 25_000, latencyMs: 2_000 });
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', limit: 25 }),
      );
      expect(error).toBeUndefined();
      expect(value?.spilled).toBe(true);
      expect(value?.truncated).toBe(false);
      expect(value?.staged_row_count).toBe(500);
      expect(value?.totalCount).toBe(900);
      expect(elapsedMs).toBeGreaterThanOrEqual(25_000);
      expect(elapsedMs).toBeLessThan(30_000);
    });

    it.each([1, 3])(
      'keeps the page requests in flight to CHEMBL_MAX_CONCURRENT_PAGES (%i) while the count is out',
      async (concurrency) => {
        vi.useFakeTimers();
        setCanvas(new FakeDataCanvas().cast());
        const countTraffic = corpusTraffic();
        const traffic = spillCorpus({
          honest: 900,
          rows: TIED_ROWS,
          concurrency,
          countLatencyMs: 20_000,
          countTraffic,
          latencyMs: 2_000,
        });
        const { value, error } = await settleUnderFakeTimers(
          run({ target_chembl_id: 'CHEMBL203' }),
        );
        expect(error).toBeUndefined();
        expect(value?.staged_row_count).toBe(500);
        expect(countTraffic.maxInFlight).toBe(1);
        expect(traffic.maxInFlight).toBeGreaterThanOrEqual(1);
        expect(traffic.maxInFlight).toBeLessThanOrEqual(concurrency);
      },
    );

    it('stages nothing until the count has answered, though the pages are in hand', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, countLatencyMs: 20_000 });
      const settled = settleUnderFakeTimers(run({ target_chembl_id: 'CHEMBL203' }));
      await vi.advanceTimersByTimeAsync(19_000);
      // Page 0 landed and the window behind it is in hand, yet no canvas was minted.
      expect(traffic.answered).toContain(0);
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
      const { value } = await settled;
      expect(value?.spilled).toBe(true);
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(1);
    });
  });

  describe('a zero count', () => {
    const NOTHING = 'No measurements matched.';

    it('answers inline without waiting for page 0, cancelling it', async () => {
      vi.useFakeTimers();
      setCanvas(undefined);
      const traffic = spillCorpus({
        honest: 0,
        rows: [],
        countLatencyMs: 2_000,
        stallAt: [0],
      });
      const c = ctx();
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }, c),
      );
      expect(error).toBeUndefined();
      expect(value?.totalCount).toBe(0);
      expect(value?.activities).toEqual([]);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(traffic.aborted).toBe(1);
      expect(traffic.inFlight).toBe(0);
      expect(enrichmentOf(c).notice).toContain(NOTHING);
    });

    it('answers a spill without minting a canvas or staging, cancelling page 0', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const traffic = spillCorpus({ honest: 0, rows: [], countLatencyMs: 2_000, stallAt: [0] });
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }),
      );
      expect(error).toBeUndefined();
      expect(value).toMatchObject({
        totalCount: 0,
        spilled: false,
        canvas_id: null,
        table_name: null,
        staged_row_count: null,
      });
      expect(elapsedMs).toBeLessThan(5_000);
      expect(traffic.aborted).toBe(1);
      expect(traffic.inFlight).toBe(0);
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    });

    it('re-stages the supplied canvas_id view table empty, with the declared schema', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const existing = await fake.acquire(undefined, { tenantId: 'default' });
      await existing.registerTable('bioactivities', [{ activity_id: 1 }]);
      const traffic = spillCorpus({ honest: 0, rows: [], countLatencyMs: 2_000, stallAt: [0] });
      const c = ctx();
      const { value, error } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', canvas_id: existing.canvasId }, c),
      );
      expect(error).toBeUndefined();
      expect(value).toMatchObject({
        totalCount: 0,
        canvas_id: existing.canvasId,
        table_name: 'bioactivities',
        staged_row_count: 0,
      });
      const table = fake.canvases.get(existing.canvasId)?.tables.get('bioactivities');
      expect(table?.rows).toEqual([]);
      expect(table?.columns).toHaveLength(27);
      expect(traffic.aborted).toBe(1);
      expect(enrichmentOf(c).notice).toContain(`"bioactivities" on canvas ${existing.canvasId}`);
    });

    it('still names the recorded spelling of a standard_type that matched nothing', async () => {
      vi.useFakeTimers();
      setCanvas(undefined);
      const corpus = activityCorpus({ honest: 0, rows: [], stallAt: [0] });
      fetchMock.mockImplementation((input: string | URL, init?: RequestInit) =>
        new URL(String(input)).searchParams.has('standard_type__iexact')
          ? Promise.resolve(
              jsonResponse({
                activities: [{ ...rawActivity(0), standard_type: 'IC50' }],
                page_meta: { total_count: 26600 },
              }),
            )
          : corpus(input, init),
      );
      const c = ctx();
      const { value, error } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', standard_type: 'ic50' }, c),
      );
      expect(error).toBeUndefined();
      expect(value?.totalCount).toBe(0);
      expect(enrichmentOf(c).notice).toContain('Re-call with standard_type: "IC50".');
    });
  });

  describe('a failed count', () => {
    it('fails a spill as the count failed, cancelling page 0 and minting no canvas', async () => {
      vi.useFakeTimers();
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const unhandled = trackUnhandled();
      const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, latencyMs: 10_000 });
      const corpus = fetchMock.getMockImplementation() as ReturnType<typeof activityCorpus>;
      fetchMock.mockImplementation((input: string | URL, init?: RequestInit) =>
        new URL(String(input)).searchParams.has('order_by')
          ? corpus(input, init)
          : Promise.resolve(jsonResponse({ error_message: 'Bad request.' }, 400)),
      );
      const { error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }),
      );
      expect(error).toMatchObject(REJECTED);
      expect(elapsedMs).toBeLessThan(10_000);
      expect(traffic.aborted).toBe(1);
      expect(traffic.inFlight).toBe(0);
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    });

    it('fails a hung count at the deadline with the pages in hand, minting no canvas and leaving nothing in flight', async () => {
      vi.useFakeTimers();
      useSpillDeadline(20_000);
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const countTraffic = corpusTraffic();
      const traffic = spillCorpus({
        honest: 900,
        rows: TIED_ROWS,
        stallCount: true,
        countTraffic,
      });
      const { error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }),
      );
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout' },
      });
      expect(elapsedMs).toBeGreaterThanOrEqual(20_000);
      expect(elapsedMs).toBeLessThan(25_000);
      // Page 0 and the window behind it landed, and none of it was staged.
      expect(traffic.answered).toContain(0);
      expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
      expect(countTraffic.inFlight).toBe(0);
      expect(traffic.inFlight).toBe(0);
    });

    it('fails an inline page as the count failed, cancelling page 0', async () => {
      vi.useFakeTimers();
      setCanvas(undefined);
      const unhandled = trackUnhandled();
      const traffic = spillCorpus({ honest: 900, rows: TIED_ROWS, stallAt: [0] });
      const corpus = fetchMock.getMockImplementation() as ReturnType<typeof activityCorpus>;
      fetchMock.mockImplementation((input: string | URL, init?: RequestInit) =>
        new URL(String(input)).searchParams.has('order_by')
          ? corpus(input, init)
          : Promise.resolve(jsonResponse({ error_message: 'Bad request.' }, 400)),
      );
      const { error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }),
      );
      expect(error).toMatchObject(REJECTED);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(traffic.aborted).toBe(1);
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    });
  });

  describe('a failed page 0', () => {
    it.each([
      ['an inline page', undefined],
      ['a spill', new FakeDataCanvas()],
    ] as const)('on %s cancels the count, with no unhandled rejection', async (_label, fake) => {
      vi.useFakeTimers();
      setCanvas(fake?.cast());
      const unhandled = trackUnhandled();
      const countTraffic = corpusTraffic();
      spillCorpus({
        honest: 900,
        rows: TIED_ROWS,
        countLatencyMs: 20_000,
        countTraffic,
        failAt: { offset: 0, status: 400 },
      });
      const { error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203' }),
      );
      expect(error).toMatchObject(REJECTED);
      expect(elapsedMs).toBeLessThan(20_000);
      expect(countTraffic.aborted).toBe(1);
      expect(countTraffic.inFlight).toBe(0);
      if (fake) expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    });

    it("rethrows the caller's cancellation while both requests are out, leaving none in flight", async () => {
      vi.useFakeTimers();
      setCanvas(new FakeDataCanvas().cast());
      const countTraffic = corpusTraffic();
      const traffic = spillCorpus({
        honest: 900,
        rows: TIED_ROWS,
        stallCount: true,
        stallAt: [0],
        countTraffic,
      });
      const caller = new AbortController();
      const c = createMockContext({
        tenantId: 'default',
        errors: chemblGetBioactivities.errors,
        signal: caller.signal,
      });
      const running = run({ target_chembl_id: 'CHEMBL203' }, c);
      const outcome = running.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(traffic.inFlight).toBe(1);
      expect(countTraffic.inFlight).toBe(1);
      caller.abort(new Error('caller went away'));
      expect(String(await outcome)).toContain('caller went away');
      expect(traffic.inFlight).toBe(0);
      expect(countTraffic.inFlight).toBe(0);
    });
  });
});

describe('chembl_get_bioactivities — inline page cursor (#17)', () => {
  /** Seven ranked rows whose 8.50 tie straddles the first 3-row page edge. */
  const TIED_VIEW = (
    [
      [1000, '9.00'],
      [1005, '8.50'],
      [1002, '8.50'],
      [1006, '8.50'],
      [1001, '8.50'],
      [1003, '8.00'],
      [1004, '7.00'],
    ] as const
  ).map(([activity_id, pchembl_value], i) => ({ ...rawActivity(i), activity_id, pchembl_value }));
  /** The view's order: most potent first, the tie ascending by activity_id. */
  const TIED_ORDER = [1000, 1001, 1002, 1005, 1006, 1003, 1004];
  /** The honest count spans both potency views, so it exceeds the ranked view. */
  const HONEST = 20;

  const serveTiedView = () =>
    fetchMock.mockImplementation(activityCorpus({ honest: HONEST, rows: TIED_VIEW }));

  const run = (input: Record<string, unknown>, c = ctx()) =>
    chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c);

  const ids = (result: { activities: { activity_id: number }[] }) =>
    result.activities.map((a) => a.activity_id);

  /** Both client surfaces, through the production contract boundary. */
  async function contract(input: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, input, {
      context: { tenantId: 'default' },
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    return { structured: result.structuredContent as Record<string, unknown>, text };
  }

  it('adds a nextCursor to the canvas-off response when the view holds more rows', async () => {
    setCanvas(undefined);
    serveTiedView();
    const result = await run({ target_chembl_id: 'CHEMBL203', limit: 3 });
    expect(ids(result)).toEqual(TIED_ORDER.slice(0, 3));
    expect(result.totalCount).toBe(HONEST);
    expect(result.canvasDisabled).toBe(true);
    expect(chemblGetBioactivities.output.parse(result).nextCursor).toBe(result.nextCursor);
    expect(decodeCursor(result.nextCursor as string, createMockContext({}))).toMatchObject({
      offset: 3,
    });
  });

  it('carries the continuation on both surfaces', async () => {
    setCanvas(undefined);
    serveTiedView();
    const { structured, text } = await contract({ target_chembl_id: 'CHEMBL203', limit: 3 });
    expect(typeof structured.nextCursor).toBe('string');
    expect(text).toContain(`cursor="${structured.nextCursor}"`);
    expect(text).toContain('Showing rows 1–3 of the 7 rows in this view');
  });

  it('walks the view to exhaustion: every activity_id once, in potency order', async () => {
    setCanvas(undefined);
    serveTiedView();
    const walked: number[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    // Bounded so a cursor that fails to advance fails the test instead of hanging.
    for (let page = 0; page < 10; page++) {
      const result = await run({
        target_chembl_id: 'CHEMBL203',
        limit: 3,
        ...(cursor && { cursor }),
      });
      pageSizes.push(result.activities.length);
      walked.push(...ids(result));
      expect(result.totalCount).toBe(HONEST);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(pageSizes).toEqual([3, 3, 1]);
    expect(walked).toEqual(TIED_ORDER);
    expect(new Set(walked).size).toBe(TIED_ORDER.length);
  });

  it('omits nextCursor from both surfaces on the last page', async () => {
    setCanvas(undefined);
    serveTiedView();
    const c = ctx();
    const last = await run(
      { target_chembl_id: 'CHEMBL203', limit: 3, cursor: encodeCursor({ offset: 6, limit: 3 }) },
      c,
    );
    expect(ids(last)).toEqual([1004]);
    expect(last).not.toHaveProperty('nextCursor');
    expect(enrichmentOf(c).notice).toContain('Showing row 7 of the 7 rows in this view');
    expect(enrichmentOf(c).notice).toContain('last page');

    const { structured, text } = await contract({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      cursor: encodeCursor({ offset: 6, limit: 3 }),
    });
    expect(structured).not.toHaveProperty('nextCursor');
    expect(text).not.toContain('cursor="');
  });

  it('omits nextCursor when the first page holds the whole view', async () => {
    setCanvas(undefined);
    serveTiedView();
    const c = ctx();
    const result = await run({ target_chembl_id: 'CHEMBL203', limit: 25 }, c);
    expect(ids(result)).toEqual(TIED_ORDER);
    expect(result).not.toHaveProperty('nextCursor');
    expect(enrichmentOf(c).notice).toContain('Showing all 7 rows in this view');
  });

  it('requests one count plus min(limit, CHEMBL_MAX_PAGE_SIZE) pages from the decoded offset', async () => {
    setCanvas(undefined);
    serveTiedView();
    await run({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      cursor: encodeCursor({ offset: 3, limit: 3 }),
    });
    const counts = fetchMock.mock.calls.filter((call) => !String(call[0]).includes('order_by='));
    expect(counts).toHaveLength(1);
    expect(
      viewRequests(fetchMock.mock.calls).map((p) => [p.get('offset'), p.get('limit')]),
    ).toEqual([['3', '3']]);

    fetchMock.mockClear();
    initChemblService({ ...getServerConfig(), maxPageSize: 2 });
    const result = await run({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      cursor: encodeCursor({ offset: 3, limit: 3 }),
    });
    expect(ids(result)).toEqual(TIED_ORDER.slice(3, 6));
    expect(
      viewRequests(fetchMock.mock.calls).map((p) => [p.get('offset'), p.get('limit')]),
    ).toEqual([
      ['3', '2'],
      ['5', '2'],
    ]);
  });

  it('reports a complete walk, not a bad filter, for a cursor past the end', async () => {
    setCanvas(undefined);
    serveTiedView();
    const c = ctx();
    const result = await run(
      { target_chembl_id: 'CHEMBL203', limit: 3, cursor: encodeCursor({ offset: 900, limit: 3 }) },
      c,
    );
    expect(result.activities).toEqual([]);
    expect(result).not.toHaveProperty('nextCursor');
    expect(result.totalCount).toBe(HONEST);
    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('past the end of the 7 rows in this view');
    expect(notice).toContain('walk is complete');
    expect(notice).not.toContain('No measurements matched');
  });

  it('rejects a malformed cursor with -32602 before any upstream request', async () => {
    setCanvas(undefined);
    serveTiedView();
    const err: unknown = await Promise.resolve(
      run({ target_chembl_id: 'CHEMBL203', cursor: '!!not-a-cursor!!' }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err as McpError).data).toMatchObject({
      reason: 'invalid_cursor',
      recovery: { hint: expect.any(String) },
    });

    const tampered = Buffer.from(JSON.stringify({ offset: -5, limit: 3 })).toString('base64url');
    await expect(
      Promise.resolve(run({ target_chembl_id: 'CHEMBL203', cursor: tampered })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the input gates ahead of cursor decoding', async () => {
    setCanvas(undefined);
    // Malformed, so decoding it ahead of either gate would answer invalid_cursor instead.
    const cursor = '!!not-a-cursor!!';
    await expect(Promise.resolve(run({ cursor }))).rejects.toMatchObject({
      data: { reason: 'missing_filter' },
    });
    await expect(
      Promise.resolve(
        run({
          molecule_chembl_id: 'CHEMBL25',
          potency_view: 'null_potency',
          pchembl_value_min: 7,
          cursor,
        }),
      ),
    ).rejects.toMatchObject({ data: { reason: 'contradictory_potency_filter' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a blank cursor as omitted', async () => {
    setCanvas(undefined);
    serveTiedView();
    for (const cursor of ['', '   ']) {
      const result = await run({ target_chembl_id: 'CHEMBL203', limit: 3, cursor });
      expect(ids(result)).toEqual(TIED_ORDER.slice(0, 3));
    }
  });

  /** Every request URL the calls since the last clear sent, in order. */
  const sentUrls = () => fetchMock.mock.calls.map((call) => String(call[0]));

  it.each(['', '   ', '\t'])(
    'treats the blank canvas_id %j as omitted: the same requests and result, and no acquire (#45)',
    async (canvas_id) => {
      const fake = new FakeDataCanvas();
      const acquire = vi.spyOn(fake, 'acquire');
      setCanvas(fake.cast());
      serveTiedView();
      const omitted = await contract({ target_chembl_id: 'CHEMBL203', limit: 3 });
      const omittedUrls = sentUrls();
      fetchMock.mockClear();
      const blank = await contract({ target_chembl_id: 'CHEMBL203', limit: 3, canvas_id });
      expect(blank).toEqual(omitted);
      expect(sentUrls()).toEqual(omittedUrls);
      // The view fit inline with no canvas named, so nothing was staged or minted.
      expect(blank.structured).toMatchObject({ canvas_id: null, table_name: null });
      expect(typeof blank.structured.nextCursor).toBe('string');
      expect(acquire).not.toHaveBeenCalled();
    },
  );

  it('mints a fresh canvas for a blank canvas_id whose view spills, as for an omitted one (#45)', async () => {
    const fake = new FakeDataCanvas();
    const acquire = vi.spyOn(fake, 'acquire');
    setCanvas(fake.cast());
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const omitted = await contract({ target_chembl_id: 'CHEMBL203' });
    const omittedUrls = sentUrls();
    fetchMock.mockClear();
    const blank = await contract({ target_chembl_id: 'CHEMBL203', canvas_id: '  ' });
    expect(sentUrls()).toEqual(omittedUrls);
    // Each call asked for a new canvas; the blank never reached acquire as an id.
    expect(acquire.mock.calls.map((call) => call[0])).toEqual([undefined, undefined]);
    const omittedId = String(omitted.structured.canvas_id);
    const blankId = String(blank.structured.canvas_id);
    expect(blankId).not.toBe(omittedId);
    expect(blank.structured).toMatchObject({ spilled: true, staged_row_count: 120 });
    // Apart from the canvas each minted, both surfaces read the same. content[] is read
    // as Markdown, since the escapes around a random ID depend on its characters.
    const anonymize = ({ structured, text }: typeof blank, id: string) =>
      JSON.stringify([structured, parseMarkdown(text).text]).replaceAll(id, '<canvas>');
    expect(anonymize(blank, blankId)).toBe(anonymize(omitted, omittedId));
    expect(tablesOn(fake, blankId).bioactivities).toHaveLength(120);
  });

  it('serves a canvas-on cursor page inline, as with the canvas off, acquiring no canvas', async () => {
    const cursor = encodeCursor({ offset: 3, limit: 3 });
    setCanvas(undefined);
    serveTiedView();
    const off = await run({ target_chembl_id: 'CHEMBL203', limit: 3, cursor });

    const fake = new FakeDataCanvas();
    const acquire = vi.spyOn(fake, 'acquire');
    setCanvas(fake.cast());
    const c = ctx();
    const on = await run({ target_chembl_id: 'CHEMBL203', limit: 3, cursor }, c);

    expect(acquire).not.toHaveBeenCalled();
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
    expect(on).toEqual({ ...off, canvasDisabled: false });
    expect(on.spilled).toBe(false);
    expect(on.canvas_id).toBeNull();
    expect(on.nextCursor).toBe(off.nextCursor);
    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('not staged');
    // The next first page can explicitly request storage even for a fit.
    expect(notice).toContain(
      'Without cursor, a spill stages automatically. To stage an inline fit, pass table_name or canvas_id.',
    );
    expect(notice).not.toContain('omit cursor to stage');
  });

  it('says on both surfaces how a cursor page relates to staging, with and without canvas_id', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const existing = await fake.acquire(undefined, { tenantId: 'default' });
    serveTiedView();
    const cursor = encodeCursor({ offset: 3, limit: 3 });
    const bare = await contract({ target_chembl_id: 'CHEMBL203', limit: 3, cursor });
    const onCanvas = await contract({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      cursor,
      canvas_id: existing.canvasId,
    });
    const fitGuidance = 'To stage an inline fit, pass table_name or canvas_id';
    const restagesOnIt = `nothing was written to canvas ${existing.canvasId}; re-call without cursor to re-stage the view on it.`;
    const seen = (text: string) => parseMarkdown(text).text;
    for (const surface of [(bare.structured as { notice: string }).notice, seen(bare.text)]) {
      expect(surface).toContain(fitGuidance);
      expect(surface).not.toContain('re-stage the view on it');
    }
    for (const surface of [
      (onCanvas.structured as { notice: string }).notice,
      seen(onCanvas.text),
    ]) {
      expect(surface).toContain(restagesOnIt);
      expect(surface).not.toContain(fitGuidance);
    }
  });

  it('leaves a supplied canvas untouched on a cursor page', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const existing = await fake.acquire(undefined, { tenantId: 'default' });
    const stagedRows = [{ activity_id: 1, molecule_chembl_id: 'CHEMBL1' }];
    await existing.registerTable('bioactivities', stagedRows);
    const acquire = vi.spyOn(fake, 'acquire');
    serveTiedView();
    const c = ctx();
    const result = await run(
      {
        target_chembl_id: 'CHEMBL203',
        limit: 3,
        canvas_id: existing.canvasId,
        cursor: encodeCursor({ offset: 3, limit: 3 }),
      },
      c,
    );

    expect(ids(result)).toEqual(TIED_ORDER.slice(3, 6));
    expect(result.canvas_id).toBeNull();
    expect(acquire).not.toHaveBeenCalled();
    const tables = fake.canvases.get(existing.canvasId)?.tables;
    expect([...(tables?.keys() ?? [])]).toEqual(['bioactivities']);
    expect(tables?.get('bioactivities')?.rows).toEqual(stagedRows);
    const notice = enrichmentOf(c).notice ?? '';
    expect(notice).toContain('not staged');
    expect(notice).toContain(existing.canvasId);
    expect(notice).toContain('re-call without cursor to re-stage the view on it');
  });

  it('keeps a canvas-on first page spilling, minting no cursor', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    mockUpstream({
      honest: 26600,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const spilled = await run({ target_chembl_id: 'CHEMBL203', limit: 25 });
    expect(spilled.spilled).toBe(true);
    expect(spilled).not.toHaveProperty('nextCursor');
  });

  it('mints a nextCursor when a canvas-on view fits inline past limit with nothing staged', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    serveTiedView();
    const { structured, text } = await contract({ target_chembl_id: 'CHEMBL203', limit: 3 });

    expect(structured).toMatchObject({ spilled: false, canvas_id: null, staged_row_count: null });
    expect((structured.activities as { activity_id: number }[]).map((a) => a.activity_id)).toEqual(
      TIED_ORDER.slice(0, 3),
    );
    expect(decodeCursor(structured.nextCursor as string, createMockContext({}))).toMatchObject({
      offset: 3,
    });
    const notice = (structured as { notice?: string }).notice ?? '';
    expect(notice).toContain('Showing rows 1–3 of the 7 rows in this view');
    expect(notice).toContain('pass nextCursor back as cursor');
    expect(notice).not.toContain('raise limit');
    expect(text).toContain(`cursor="${structured.nextCursor}"`);
    expect(fake.countForTenant({ tenantId: 'default' })).toBe(0);
  });

  it('walks a canvas-on inline fit to exhaustion through the cursor pages, staging nothing', async () => {
    const fake = new FakeDataCanvas();
    const acquire = vi.spyOn(fake, 'acquire');
    setCanvas(fake.cast());
    serveTiedView();
    const walked: number[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await run({
        target_chembl_id: 'CHEMBL203',
        limit: 3,
        ...(cursor && { cursor }),
      });
      expect(result.spilled).toBe(false);
      expect(result.canvas_id).toBeNull();
      pageSizes.push(result.activities.length);
      walked.push(...ids(result));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(pageSizes).toEqual([3, 3, 1]);
    expect(walked).toEqual(TIED_ORDER);
    expect(acquire).not.toHaveBeenCalled();

    // The last page carries no continuation on either surface.
    const { structured, text } = await contract({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      cursor: encodeCursor({ offset: 6, limit: 3 }),
    });
    expect(structured).not.toHaveProperty('nextCursor');
    expect(text).not.toContain('cursor="');
  });

  it('mints no cursor for a canvas-on inline fit that returns the whole view', async () => {
    setCanvas(new FakeDataCanvas().cast());
    serveTiedView();
    const { structured, text } = await contract({ target_chembl_id: 'CHEMBL203', limit: 7 });
    expect(ids(structured as { activities: { activity_id: number }[] })).toEqual(TIED_ORDER);
    expect(structured).not.toHaveProperty('nextCursor');
    expect(text).not.toContain('cursor="');
  });

  it('mints no cursor when the inline fit is re-staged on a supplied canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const existing = await fake.acquire(undefined, { tenantId: 'default' });
    serveTiedView();
    const result = await run({
      target_chembl_id: 'CHEMBL203',
      limit: 3,
      canvas_id: existing.canvasId,
    });
    expect(result.staged_row_count).toBe(7);
    expect(result).not.toHaveProperty('nextCursor');
  });

  it('mints no cursor for a canvas-on zero match', async () => {
    setCanvas(new FakeDataCanvas().cast());
    fetchMock.mockImplementation(activityCorpus({ honest: 0, rows: [] }));
    const c = ctx();
    const result = await run({ target_chembl_id: 'CHEMBL203', limit: 3 }, c);
    expect(result.activities).toEqual([]);
    expect(result).not.toHaveProperty('nextCursor');
    expect(enrichmentOf(c).notice).toContain('No measurements matched');
  });
});

describe('chembl_get_bioactivities — null-potency view (#9)', () => {
  it('switches the stream to pchembl_value__isnull=true and stages its own table', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const activities = Array.from({ length: 120 }, (_, i) => rawNullActivity(i));
    // CHEMBL25: 4087 measurements match, 3929 of them report no pchembl_value.
    mockUpstream({ honest: 4087, potent: 3929, activities });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL25',
        potency_view: 'null_potency',
      }),
      c,
    );

    const streamUrl = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .find((u) => u.includes('order_by='));
    expect(streamUrl).toContain('pchembl_value__isnull=true');
    expect(streamUrl).not.toContain('pchembl_value__isnull=false');

    expect(result.potency_view).toBe('null_potency');
    expect(result.table_name).toBe('bioactivities_null_potency');
    expect(result.totalCount).toBe(4087);
    // The rows this view exists to reach: every one reports no derivable potency.
    expect(result.activities.every((a) => a.pchembl_value === null)).toBe(true);

    const notice = (getEnrichment(c) as { notice?: string }).notice ?? '';
    expect(notice).toContain('bioactivities_null_potency');
    expect(notice).toContain('potency_ranked');
  });

  it('points at no default view when every match lacks a pchembl_value', async () => {
    setCanvas(new FakeDataCanvas().cast());
    mockUpstream({
      honest: 5,
      potent: 5,
      activities: Array.from({ length: 5 }, (_, i) => rawNullActivity(i)),
    });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        potency_view: 'null_potency',
      }),
      c,
    );
    expect(result.activities).toHaveLength(5);
    expect((getEnrichment(c) as { notice?: string }).notice).toBeUndefined();
  });

  it('leaves the default bioactivities table intact when reusing a canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());

    mockUpstream({
      honest: 4087,
      potent: 158,
      activities: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
    });
    const first = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      ctx(),
    );
    expect(first.table_name).toBe('bioactivities');

    mockUpstream({
      honest: 4087,
      potent: 3929,
      activities: Array.from({ length: 120 }, (_, i) => rawNullActivity(i)),
    });
    const second = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL25',
        potency_view: 'null_potency',
        canvas_id: first.canvas_id ?? undefined,
      }),
      ctx(),
    );
    expect(second.canvas_id).toBe(first.canvas_id);

    // Both views coexist on the one canvas, so SQL can UNION them for the honest set.
    const instance = await fake.acquire(first.canvas_id ?? undefined, { tenantId: 'default' });
    const names = (await instance.describe()).map((t) => t.name).sort();
    expect(names).toEqual(['bioactivities', 'bioactivities_null_potency']);
  });

  it('returns an empty result — not an error — when no null-potency rows exist', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 12, potent: 0, activities: [] });
    const c = ctx();
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({
        target_chembl_id: 'CHEMBL203',
        potency_view: 'null_potency',
      }),
      c,
    );
    expect(result.activities).toEqual([]);
    expect(result.potency_view).toBe('null_potency');
    expect(result.totalCount).toBe(12);
    const notice = (getEnrichment(c) as { notice?: string }).notice ?? '';
    expect(notice).toContain('potency_ranked');
  });

  it('points at the null-potency view when every match lacks a pchembl_value', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 4087, potent: 0, activities: [] });
    const c = ctx();
    await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    const notice = (getEnrichment(c) as { notice?: string }).notice ?? '';
    expect(notice).toContain('null_potency');
  });

  it('rejects a potency floor on the null-potency view instead of returning a silent empty set', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 4087, potent: 0, activities: [] });
    await expect(
      Promise.resolve(
        chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({
            molecule_chembl_id: 'CHEMBL25',
            potency_view: 'null_potency',
            pchembl_value_min: 7,
          }),
          ctx(),
        ),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'contradictory_potency_filter' },
    });
    // The gate fires before any upstream call.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('defaults to the potency-ranked view when potency_view is omitted', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 4087, potent: 158, activities: [rawActivity(0)] });
    const result = await chemblGetBioactivities.handler(
      chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL25', limit: 2 }),
      ctx(),
    );
    expect(result.potency_view).toBe('potency_ranked');
    const streamUrl = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .find((u) => u.includes('order_by='));
    expect(streamUrl).toContain('pchembl_value__isnull=false');
  });
});

/** The #38 / #39 row fields of a measurement ChEMBL records none of. */
const UNANNOTATED = {
  activity_comment: null,
  data_validity_comment: null,
  assay_variant_mutation: null,
  assay_variant_accession: null,
  document_chembl_id: null,
  document_year: null,
} as const;

/** The #53 row fields of a measurement ChEMBL records none of. */
const UNFLAGGED = {
  parent_molecule_chembl_id: null,
  potential_duplicate: null,
  bao_label: null,
} as const;

describe('chembl_get_bioactivities — upstream curation filters (#93)', () => {
  const scoped = { target_chembl_id: 'CHEMBL2835' };
  const filters = {
    exclude_duplicates: true,
    standard_relation: '=',
    data_validity: 'without_comment',
    document_year_min: 2020,
    document_year_max: 2020,
  };
  const contract = (args: Record<string, unknown>) =>
    runToolContract(
      chemblGetBioactivities,
      { ...scoped, ...args },
      { context: { tenantId: 'default' } },
    );

  it('combines all filters with a potency floor across spill pages and both response surfaces', async () => {
    setCanvas(new FakeDataCanvas().cast());
    mockPagedUpstream({
      honest: 120,
      rows: Array.from({ length: 120 }, (_, i) => rawActivity(i)),
      pageSize: 40,
    });
    const result = await contract({
      ...filters,
      pchembl_value_min: 7,
      standard_type: 'IC50',
      variant: 'wild–type',
    });
    expect(result.structuredContent).toMatchObject({
      appliedFilters: filters,
      totalCount: 120,
      spilled: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url] of fetchMock.mock.calls) {
      const p = new URL(String(url)).searchParams;
      expect(p.has('order_by')).toBe(true);
      expect(Object.fromEntries(p)).toMatchObject({
        potential_duplicate: '0',
        standard_relation: '=',
        document_year__gte: '2020',
        document_year__lte: '2020',
        data_validity_comment__isnull: 'true',
        pchembl_value__gte: '7',
        assay_variant_mutation__isnull: 'true',
      });
    }
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    for (const [key, value] of Object.entries(filters)) expect(text).toContain(`${key}: ${value}`);
  });

  it('keeps the full count when all annotated rows fall in the other view', async () => {
    mockUpstream({ honest: 52, potent: 0, activities: [] });
    const result = await contract({ data_validity: 'with_comment' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 52,
      activities: [],
      appliedFilters: { data_validity: 'with_comment' },
      notice: expect.stringContaining('null_potency'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url] of fetchMock.mock.calls) {
      expect(new URL(String(url)).searchParams.get('data_validity_comment__isnull')).toBe('false');
    }
  });

  it.each([
    [' ≤ ', '<='],
    ['≥', '>='],
    [' ~ ', '~'],
    ['<x>', '<x>'],
  ])('preserves the exact relation %j on a cursor page', async (raw, canonical) => {
    mockUpstream({ honest: 3, activities: [] });
    const result = await contract({
      standard_relation: raw,
      potency_view: 'null_potency',
      cursor: encodeCursor({ offset: 5, limit: 1 }),
    });
    expect(result.structuredContent).toMatchObject({
      appliedFilters: { standard_relation: canonical },
      notice: expect.stringContaining('past the end'),
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(parseMarkdown(text).text).toContain(`standard_relation: ${canonical}`);
    for (const [url] of fetchMock.mock.calls) {
      expect(new URL(String(url)).searchParams.get('standard_relation')).toBe(canonical);
    }
  });

  it('names active filters on a miss and preserves them on the spelling lookup', async () => {
    mockUpstream({ honest: 0, activities: [] });
    const result = await contract({ ...filters, standard_type: 'ic50' });
    for (const key of Object.keys(filters)) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(key) });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const params = new URL(String(fetchMock.mock.calls[2]?.[0])).searchParams;
    expect(params.get('standard_type__iexact')).toBe('ic50');
    expect(params.get('document_year__gte')).toBe('2020');
  });

  it('accepts inclusive endpoint years and unambiguous form spellings', async () => {
    mockUpstream({ honest: 0, activities: [] });
    const result = await contract({
      exclude_duplicates: 'true',
      data_validity: ' WITH_COMMENT ',
      document_year_min: '1900',
      document_year_max: '2100',
    });
    expect(result.structuredContent).toMatchObject({
      appliedFilters: {
        exclude_duplicates: true,
        data_validity: 'with_comment',
        document_year_min: 1900,
        document_year_max: 2100,
      },
    });
  });

  it('keeps blank fields and false out of URLs and the applied filters', async () => {
    mockUpstream({ honest: 0, activities: [] });
    const unfiltered = await contract({});
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    for (const exclude_duplicates of [false, 'false', '', ' \t ']) {
      const blank = exclude_duplicates === ' \t ' ? exclude_duplicates : '';
      fetchMock.mockClear();
      const result = await contract({
        exclude_duplicates,
        data_validity: blank,
        standard_relation: blank,
        document_year_min: blank,
        document_year_max: blank,
      });
      expect(result.structuredContent).toEqual(unfiltered.structuredContent);
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(urls);
    }
  });

  it('rejects an inverted range before resolving a family', async () => {
    const result = await contract({
      molecule_chembl_id: 'CHEMBL941',
      include_alternate_forms: true,
      document_year_min: 2021,
      document_year_max: 2020,
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32602,
        data: {
          reason: 'invalid_year_range',
          recovery: { hint: expect.stringContaining('document_year_min') },
        },
      },
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('document_year_min') }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { document_year_min: 1899 },
    { document_year_max: 2101 },
    { document_year_min: 2000.5 },
    { data_validity: 'valid_only' },
    { exclude_duplicates: 'yes' },
  ])('rejects %j before I/O', async (input) => {
    const result = await contract(input);
    expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('chembl_get_bioactivities — comments, variant, and source document (#38, #39)', () => {
  /** Both client surfaces, through the production contract boundary. */
  async function contract(input: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, input, {
      context: { tenantId: 'default' },
    });
    expect(result.isError).toBeFalsy();
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    return {
      output: chemblGetBioactivities.output.parse(result.structuredContent),
      structured: result.structuredContent as Record<string, unknown> & {
        appliedFilters?: { variant?: string | null };
        notice?: string;
      },
      lines: text.split('\n'),
    };
  }

  /** The upstream records behind the issues' examples, plus one that carries none of the fields. */
  const ANNOTATED_ROWS = [
    {
      // EGFR NI row 676633: the comment is the only result.
      ...rawNullActivity(0),
      activity_id: 676633,
      standard_type: 'NI',
      type: 'NI',
      standard_relation: null,
      standard_value: null,
      standard_units: null,
      relation: null,
      value: null,
      units: null,
      activity_comment: 'Not Active',
      document_chembl_id: 'CHEMBL1145828',
      document_year: 2003,
    },
    {
      // EGFR IC50 row 32770: a value ChEMBL flags.
      ...rawNullActivity(1),
      activity_id: 32770,
      standard_relation: '=',
      standard_value: '500000.0',
      relation: '=',
      value: '500.0',
      units: 'uM',
      data_validity_comment: 'Outside typical range',
      document_chembl_id: 'CHEMBL1124610',
      document_year: 1989,
    },
    {
      // A T315I mutant measured on its own accession.
      ...rawNullActivity(2),
      activity_id: 900003,
      assay_variant_mutation: 'T315I',
      assay_variant_accession: 'P00519',
      document_chembl_id: 'CHEMBL1137930',
      document_year: 2004,
    },
    {
      // An unspecified mutant from a deposited dataset: no accession, no year.
      ...rawNullActivity(3),
      activity_id: 900004,
      assay_variant_mutation: 'UNDEFINED MUTATION',
      assay_variant_accession: null,
      document_chembl_id: 'CHEMBL4507235',
      document_year: null,
    },
    { ...rawNullActivity(4), activity_id: 900005 },
  ];

  it('carries both comments, the variant, and the document on both surfaces', async () => {
    setCanvas(undefined);
    mockUpstream({ honest: 5, activities: ANNOTATED_ROWS });
    const { output, lines } = await contract({
      target_chembl_id: 'CHEMBL203',
      potency_view: 'null_potency',
    });
    const pick = (a: (typeof output.activities)[number]) => ({
      activity_id: a.activity_id,
      activity_comment: a.activity_comment,
      data_validity_comment: a.data_validity_comment,
      assay_variant_mutation: a.assay_variant_mutation,
      assay_variant_accession: a.assay_variant_accession,
      document_chembl_id: a.document_chembl_id,
      document_year: a.document_year,
    });
    expect(output.activities.map(pick)).toEqual([
      {
        ...UNANNOTATED,
        activity_id: 676633,
        activity_comment: 'Not Active',
        document_chembl_id: 'CHEMBL1145828',
        document_year: 2003,
      },
      {
        ...UNANNOTATED,
        activity_id: 32770,
        data_validity_comment: 'Outside typical range',
        document_chembl_id: 'CHEMBL1124610',
        document_year: 1989,
      },
      {
        ...UNANNOTATED,
        activity_id: 900003,
        assay_variant_mutation: 'T315I',
        assay_variant_accession: 'P00519',
        document_chembl_id: 'CHEMBL1137930',
        document_year: 2004,
      },
      {
        ...UNANNOTATED,
        activity_id: 900004,
        assay_variant_mutation: 'UNDEFINED MUTATION',
        document_chembl_id: 'CHEMBL4507235',
      },
      { ...UNANNOTATED, activity_id: 900005 },
    ]);

    // content[]: the comments on the measurement line, the variant and document on the assay line.
    expect(lines).toContain(
      'NI: not reported | pChEMBL: — | raw NI: not reported | potential_duplicate: — | activity_comment: Not Active',
    );
    expect(lines).toContain(
      'assay CHEMBL600000 (B, —): Inhibition of EGFR in a binding assay, replicate 0, with extra descriptive text | activity_id 676633 | document CHEMBL1145828 (2003)',
    );
    expect(lines).toContain(
      'IC50: =500000 nM | pChEMBL: — | raw IC50: =500.0 uM | potential_duplicate: — | data_validity_comment: Outside typical range',
    );
    expect(lines).toContain(
      'assay CHEMBL600002 (B, —): Inhibition of EGFR in a binding assay, replicate 2, with extra descriptive text | activity_id 900003 | variant: T315I (P00519) | document CHEMBL1137930 (2004)',
    );
    expect(lines).toContain(
      'assay CHEMBL600003 (B, —): Inhibition of EGFR in a binding assay, replicate 3, with extra descriptive text | activity_id 900004 | variant: UNDEFINED MUTATION | document CHEMBL4507235',
    );
    // A row with none of these fields renders no segment and no placeholder for them.
    expect(lines).toContain(
      'IC50: >7.5 nM | pChEMBL: — | raw IC50: >0.0075 uM | potential_duplicate: —',
    );
    expect(lines).toContain(
      'assay CHEMBL600004 (B, —): Inhibition of EGFR in a binding assay, replicate 4, with extra descriptive text | activity_id 900005',
    );
  });

  /**
   * A variant ChEMBL records by accession alone: the mutation is null on both
   * surfaces, never invented, and the assay line marks it with — beside the accession.
   */
  it('renders a variant that has an accession but no mutation, both surfaces', async () => {
    setCanvas(undefined);
    const { pchembl_value: _omitted, ...row } = rawActivity(6);
    mockUpstream({
      honest: 1,
      activities: [
        {
          ...row,
          activity_id: 900006,
          assay_variant_accession: 'P00519',
          document_chembl_id: 'CHEMBL1137930',
          document_year: 2004,
        },
      ],
    });
    const { output, lines } = await contract({
      target_chembl_id: 'CHEMBL203',
      potency_view: 'null_potency',
    });
    expect(output.activities).toHaveLength(1);
    expect(output.activities[0]).toMatchObject({
      activity_id: 900006,
      assay_variant_mutation: null,
      assay_variant_accession: 'P00519',
    });
    expect(lines).toContain(
      'assay CHEMBL600006 (B, —): Inhibition of EGFR in a binding assay, replicate 6, with extra descriptive text | activity_id 900006 | variant: — (P00519) | document CHEMBL1137930 (2004)',
    );
  });

  /**
   * #44 end to end: structuredContent carries ChEMBL's free text as recorded, and
   * the content[] row reads back to the same text with no link, emphasis, or tag.
   */
  it('keeps upstream free text verbatim in structuredContent and inert in content[]', async () => {
    setCanvas(undefined);
    const description = 'Affinity in displacing [125I](R)-DOI from rat cortical homogenate';
    mockUpstream({
      honest: 1,
      activities: [
        {
          ...rawNullActivity(0),
          activity_id: 615616,
          assay_description: description,
          activity_comment: '*Not* Active<br>',
          data_validity_comment: '_Potential_ transcription error',
          assay_variant_mutation: 'T315I',
          assay_variant_accession: 'P00519',
          document_chembl_id: 'CHEMBL1145828',
          document_year: 2003,
        },
      ],
    });
    const { output, lines } = await contract({
      target_chembl_id: 'CHEMBL203',
      potency_view: 'null_potency',
    });
    expect(output.activities[0]).toMatchObject({
      assay_description: description,
      activity_comment: '*Not* Active<br>',
      data_validity_comment: '_Potential_ transcription error',
    });
    const rowStart = lines.findIndex((line) => line.startsWith('**CHEMBL0**'));
    const { text, nodes } = parseMarkdown(lines.slice(rowStart, rowStart + 3).join('\n'));
    expect(text.split('\n')).toEqual([
      'CHEMBL0 (Compound number 0 with a deliberately verbose name for byte weight; parent —) → CHEMBL203 (Epidermal growth factor receptor) [Homo sapiens]',
      'IC50: >1.5 nM | pChEMBL: — | raw IC50: >0.0015 uM | potential_duplicate: — | activity_comment: *Not* Active<br> | data_validity_comment: _Potential_ transcription error',
      `assay CHEMBL600000 (B, —): ${description} | activity_id 615616 | variant: T315I (P00519) | document CHEMBL1145828 (2003)`,
    ]);
    expect(markupNodes(nodes)).toEqual([]);
  });

  /**
   * Every request one call made, as query params: the honest count, the inline page,
   * every page of a spill walk, and a cursor page.
   */
  async function requestsFor(input: Record<string, unknown>) {
    fetchMock.mockClear();
    const { structured } = await contract(input);
    return {
      requests: fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams),
      variant: structured.appliedFilters?.variant,
    };
  }

  /** Twelve ranked rows walked in 4-row pages; 120 fat rows spill the canvas-on call. */
  function serveView(rows = 12) {
    initChemblService({ ...getServerConfig(), maxPageSize: 4 });
    fetchMock.mockImplementation(
      activityCorpus({
        honest: rows + 3,
        rows: Array.from({ length: rows }, (_, i) => rawActivity(i)),
      }),
    );
  }

  it.each([
    [' l858r , T790M ', 'l858r,T790M'],
    ['A–B / C', 'A-B/C'],
    ['L858R,T790M,C797S', 'L858R,T790M,C797S'],
    ['A / B', 'A/B'],
    ['  F508del\t', 'F508del'],
    [' UNDEFINED MUTATION ', 'UNDEFINED MUTATION'],
  ])('matches variant %j whole as %j on every request of every branch', async (variant, sent) => {
    const calls: Record<string, unknown>[] = [
      { target_chembl_id: 'CHEMBL203', variant, limit: 5 },
      { target_chembl_id: 'CHEMBL203', variant, limit: 5, potency_view: 'null_potency' },
      {
        target_chembl_id: 'CHEMBL203',
        variant,
        limit: 5,
        cursor: encodeCursor({ offset: 4, limit: 5 }),
      },
      { molecule_chembl_id: 'CHEMBL941', target_chembl_id: 'CHEMBL1862', variant, limit: 5 },
    ];
    for (const canvasOn of [false, true]) {
      setCanvas(canvasOn ? new FakeDataCanvas().cast() : undefined);
      for (const input of calls) {
        serveView(canvasOn ? 120 : 12);
        const { requests, variant: echoed } = await requestsFor(input);
        expect(requests.length).toBeGreaterThanOrEqual(2);
        for (const params of requests) {
          expect(params.get('assay_variant_mutation__iexact')).toBe(sent);
          expect(params.has('assay_variant_mutation__isnull')).toBe(false);
        }
        expect(echoed).toBe(sent);
      }
    }
  });

  it.each([
    ['w t', 'w t'],
    ['w-t', 'w-t'],
    [' wild ', 'wild'],
    ['wild type 2', 'wild type 2'],
    ['wildtypes', 'wildtypes'],
    ['wild,type', 'wild,type'],
    ['wtx', 'wtx'],
  ])(
    'keeps %j out of the wild-type reading, sent as the recorded string %j',
    async (variant, sent) => {
      setCanvas(undefined);
      serveView();
      const { requests, variant: echoed } = await requestsFor({
        target_chembl_id: 'CHEMBL203',
        variant,
        limit: 5,
      });
      expect(requests.length).toBeGreaterThanOrEqual(2);
      for (const params of requests) {
        expect(params.get('assay_variant_mutation__iexact')).toBe(sent);
        expect(params.has('assay_variant_mutation__isnull')).toBe(false);
      }
      expect(echoed).toBe(sent);
    },
  );

  it.each([
    'wild_type',
    'WILD_TYPE',
    ' Wild_Type ',
    'wild–type',
    'wild type',
    'Wild-Type',
    'wildtype',
    'WildType',
    'wt',
    'WT',
    ' wild  type ',
    'wild \t- _type',
  ])('reads %j as the rows that record no variant, on every request', async (variant) => {
    setCanvas(new FakeDataCanvas().cast());
    serveView(120);
    const { requests, variant: echoed } = await requestsFor({
      target_chembl_id: 'CHEMBL203',
      variant,
    });
    // The count and the 30-page spill walk.
    expect(requests).toHaveLength(31);
    for (const params of requests) {
      expect(params.get('assay_variant_mutation__isnull')).toBe('true');
      expect(params.has('assay_variant_mutation__iexact')).toBe(false);
    }
    expect(echoed).toBe('wild_type');
  });

  it('normalizes organism and variant on the count, cursor and both response surfaces (#90)', async () => {
    serveView();
    const { structured, lines } = await contract({
      target_chembl_id: 'CHEMBL203',
      organism: 'Homo\u00a0sapiens',
      variant: 'wild–type',
      cursor: encodeCursor({ offset: 4, limit: 5 }),
      limit: 5,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url] of fetchMock.mock.calls) {
      const params = new URL(String(url)).searchParams;
      expect(params.get('target_organism__iexact')).toBe('Homo sapiens');
      expect(params.get('assay_variant_mutation__isnull')).toBe('true');
    }
    expect(structured.appliedFilters).toMatchObject({
      organism: 'Homo sapiens',
      variant: 'wild_type',
    });
    expect(lines.join('\n')).toContain('organism: Homo sapiens | variant: wild_type');
  });

  it.each(['wild type', 'WT'])(
    'sends the %j wild-type reading on an inline page and a cursor page too',
    async (variant) => {
      setCanvas(undefined);
      for (const extra of [{}, { cursor: encodeCursor({ offset: 4, limit: 5 }) }]) {
        serveView();
        const { requests, variant: echoed } = await requestsFor({
          target_chembl_id: 'CHEMBL203',
          variant,
          limit: 5,
          ...extra,
        });
        expect(requests.length).toBeGreaterThanOrEqual(2);
        for (const params of requests) {
          expect(params.get('assay_variant_mutation__isnull')).toBe('true');
          expect(params.has('assay_variant_mutation__iexact')).toBe(false);
        }
        expect(echoed).toBe('wild_type');
      }
    },
  );

  it.each(['', '   ', '\t\n'])('reads the blank variant %j as omitted', async (variant) => {
    setCanvas(undefined);
    serveView();
    const omitted = await requestsFor({ target_chembl_id: 'CHEMBL203', limit: 5 });
    serveView();
    const blank = await requestsFor({ target_chembl_id: 'CHEMBL203', limit: 5, variant });
    expect(blank.requests.map(String)).toEqual(omitted.requests.map(String));
    expect(
      blank.requests.every((p) => ![...p.keys()].some((k) => k.startsWith('assay_variant'))),
    ).toBe(true);
    expect(blank.variant).toBeNull();
  });

  it('walks a variant-filtered view through nextCursor, every row once', async () => {
    setCanvas(undefined);
    serveView();
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      fetchMock.mockClear();
      const { output } = await contract({
        target_chembl_id: 'CHEMBL203',
        variant: 'T315I',
        limit: 5,
        ...(cursor && { cursor }),
      });
      for (const call of fetchMock.mock.calls) {
        expect(new URL(String(call[0])).searchParams.get('assay_variant_mutation__iexact')).toBe(
          'T315I',
        );
      }
      seen.push(...output.activities.map((a) => a.activity_id));
      cursor = output.nextCursor;
    } while (cursor);
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => 1000 + i));
  });

  it('explains a zero match under a variant, and only under a mutation value', async () => {
    setCanvas(undefined);
    const noticeFor = async (variant?: string) => {
      mockUpstream({ honest: 0, activities: [] });
      const { structured } = await contract({
        target_chembl_id: 'CHEMBL203',
        ...(variant !== undefined && { variant }),
      });
      return structured.notice;
    };
    const underVariant =
      'No measurements matched. Broaden the filters (drop variant), or check the ID.';
    expect(await noticeFor('T790M,L858R')).toBe(
      `${underVariant} variant must equal a recorded variant string whole, case-insensitively, in the order ChEMBL records it: "L858R,T790M" matches its rows, while "T790M,L858R" and a lone "L858R" do not. Re-call without variant and read assay_variant_mutation on the rows for the recorded strings. For measurements with no recorded variant, use variant: "wild_type".`,
    );
    for (const spelling of ['wild_type', 'wild type', 'WT']) {
      expect(await noticeFor(spelling)).toBe(underVariant);
    }
    expect(await noticeFor()).toBe(
      'No measurements matched. No filter narrowed the query, so check the ID.',
    );
  });

  it('renders the variant filter in the content[] trailer', () => {
    const render = chemblGetBioactivities.enrichmentTrailer?.appliedFilters?.render;
    const base = {
      scope: 'target CHEMBL203',
      standard_type: 'Ki',
      pchembl_value_min: null,
      assay_type: null,
      organism: null,
    };
    expect(render?.({ ...base, variant: 'L858R' })).toBe(
      '### Filters\n- Scope: target CHEMBL203\n- standard_type: Ki | pchembl_value_min: — | assay_type: — | organism: — | variant: L858R',
    );
    expect(render?.({ ...base, variant: null })).toBe(
      '### Filters\n- Scope: target CHEMBL203\n- standard_type: Ki | pchembl_value_min: — | assay_type: — | organism: — | variant: —',
    );
  });

  /**
   * The trailer quotes the filters as the caller sent them (#69): each value reads
   * back from `content[]` as `structuredContent.appliedFilters` carries it.
   */
  it('escapes every caller value in the content[] filters trailer', () => {
    const hostile = (tag: string) => `${tag} [x](https://x.org) *a* &amp; <br>`;
    const markdown = chemblGetBioactivities.enrichmentTrailer?.appliedFilters?.render?.({
      scope: hostile('scope'),
      standard_type: hostile('type'),
      pchembl_value_min: 7,
      assay_type: hostile('assay'),
      organism: hostile('organism'),
      variant: hostile('variant'),
    });
    const { text, nodes } = parseMarkdown(markdown ?? '');
    expect(text.split('\n')).toEqual([
      'Filters',
      `Scope: ${hostile('scope')}`,
      `standard_type: ${hostile('type')} | pchembl_value_min: 7 | assay_type: ${hostile('assay')} | organism: ${hostile('organism')} | variant: ${hostile('variant')}`,
    ]);
    expect(markupNodes(nodes)).toEqual(['heading']);
  });

  /**
   * variant parsing timing: the separator scan runs over caller-sized text, so it
   * must stay linear. Each shape doubles over a 64× span, checking the absolute CPU
   * bound at every size before the next, and the full-span ratio stays far below
   * the 4,096 a quadratic scan would show — a `\s*[,/]\s*` replace takes seconds on
   * the 80k whitespace run. Bun's regex engine changes mode past
   * ~80k characters on some shapes, so only the digit run carries 5k → 320k. Every
   * size also checks the variant the request carried, so a row whose input stopped
   * short of the parse (rejected, or cut) fails rather than timing nothing.
   */
  describe('variant parsing timing', () => {
    /** Thread CPU milliseconds for one handler call carrying `variant`, best of three. */
    async function cpuMs(variant: string): Promise<number> {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const before = process.threadCpuUsage();
        await chemblGetBioactivities.handler(
          chemblGetBioactivities.input.parse({ target_chembl_id: 'CHEMBL203', variant }),
          ctx(),
        );
        const spent = process.threadCpuUsage(before);
        best = Math.min(best, (spent.user + spent.system) / 1000);
      }
      return best;
    }

    /** Shape name, start size, the variant sent at size n, and the variant ChEMBL must receive. */
    it.each([
      ['a long digit run', 5_000, (n: number) => '1'.repeat(n), (n: number) => '1'.repeat(n)],
      [
        'one long line ending in a break',
        1_250,
        (n: number) => `${'§1 x'.repeat(n / 4)}\ny`,
        (n: number) => `${'§1 x'.repeat(n / 4)}\ny`,
      ],
      [
        'breaks throughout',
        1_250,
        (n: number) => `a${'  \r\n'.repeat(n / 4)}b`,
        (n: number) => `a${'  \r\n'.repeat(n / 4)}b`,
      ],
      [
        'a whitespace run with no separator',
        1_250,
        (n: number) => `a${' '.repeat(n)}b`,
        (n: number) => `a${' '.repeat(n)}b`,
      ],
      [
        'a wild-type opener with a separator run and no closer',
        1_250,
        (n: number) => `wild${' _-'.repeat(n / 3)}typ`,
        (n: number) => `wild${' _-'.repeat(n / 3)}typ`,
      ],
      [
        'a wild-type opener with breaks throughout',
        1_250,
        (n: number) => `wild${'  \r\n'.repeat(n / 4)}x`,
        (n: number) => `wild${'  \r\n'.repeat(n / 4)}x`,
      ],
      [
        'separators throughout',
        1_250,
        (n: number) => `a${' , /'.repeat(n / 4)}b`,
        (n: number) => `a${',/'.repeat(n / 4)}b`,
      ],
    ])('stays linear over %s', async (_shape, start, shape, sent) => {
      setCanvas(undefined);
      mockUpstream({ honest: 0, activities: [] });
      const times: number[] = [];
      for (let n = start; n <= start * 64; n *= 2) {
        fetchMock.mockClear();
        const ms = await cpuMs(shape(n));
        expect(ms).toBeLessThan(500);
        const received = fetchMock.mock.calls.map((call) =>
          new URL(String(call[0])).searchParams.get('assay_variant_mutation__iexact'),
        );
        // Three runs of the count and the inline page, each carrying the whole parsed variant.
        expect(received).toHaveLength(6);
        expect(received.every((value) => value === sent(n))).toBe(true);
        times.push(ms);
      }
      expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
    });
  });
});

describe('chembl_get_bioactivities — the zero-match notice names every filter sent', () => {
  /** The notice of a zero-match call on CHEMBL203 with `filters`, on both surfaces. */
  async function noticeFor(filters: Record<string, unknown>) {
    setCanvas(undefined);
    mockUpstream({ honest: 0, activities: [] });
    const result = await runToolContract(
      chemblGetBioactivities,
      { target_chembl_id: 'CHEMBL203', ...filters },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice;
    const lines = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
      .split('\n');
    expect(lines).toContain(`> ${notice}`);
    return notice;
  }

  /**
   * organism matches the target organism ChEMBL records, case aside: on CHEMBL203,
   * "human" matches nothing while "Homo sapiens" matches every row.
   */
  it('tells a call that sent organism to re-call without it, naming the form ChEMBL records', async () => {
    expect(await noticeFor({ organism: 'human' })).toBe(
      'No measurements matched. organism "human" must equal the target organism as ChEMBL records it, a scientific name such as "Homo sapiens" in any case: re-call without organism first, then read target_organism on the rows for the name it records. Otherwise check the ID.',
    );
  });

  it.each([
    [{ standard_type: 'IC50' }, '(drop standard_type)'],
    [{ pchembl_value_min: 7 }, '(lower pchembl_value_min)'],
    // A floor of 0 is still sent, and it drops every row with no pchembl_value.
    [{ pchembl_value_min: 0 }, '(lower pchembl_value_min)'],
    [{ assay_type: 'B' }, '(drop assay_type)'],
    [{ variant: 'wild_type' }, '(drop variant)'],
    [{ standard_type: 'IC50', assay_type: 'F' }, '(drop standard_type or drop assay_type)'],
    [
      { standard_type: 'Ki', pchembl_value_min: 7, assay_type: 'B', variant: 'wild_type' },
      '(drop standard_type, lower pchembl_value_min, drop assay_type, or drop variant)',
    ],
  ])('names exactly the filters %j sent', async (filters, loosen) => {
    expect(await noticeFor(filters)).toBe(
      `No measurements matched. Broaden the filters ${loosen}, or check the ID.`,
    );
  });

  it('leads with organism and names the other filters sent after it', async () => {
    expect(
      await noticeFor({ organism: 'Mus musculus', standard_type: 'IC50', assay_type: 'B' }),
    ).toBe(
      'No measurements matched. organism "Mus musculus" must equal the target organism as ChEMBL records it, a scientific name such as "Homo sapiens" in any case: re-call without organism first, then read target_organism on the rows for the name it records. Otherwise broaden the other filters (drop standard_type or drop assay_type), or check the ID.',
    );
  });

  it('names no filter when none was sent', async () => {
    expect(await noticeFor({})).toBe(
      'No measurements matched. No filter narrowed the query, so check the ID.',
    );
  });

  /** A salt's ID reads only that salt's own rows; the family's can sit under its parent. */
  it('steers a one-form molecule call to include_alternate_forms', async () => {
    expect(await noticeFor({ molecule_chembl_id: 'CHEMBL1200479', standard_type: 'Ki' })).toBe(
      "No measurements matched. Broaden the filters (drop standard_type), or check the ID. A drug's measurements are often filed under another form of its family (a salt, or its parent): re-call with include_alternate_forms: true to read every form.",
    );
  });

  /** A family call already read every form, so pointing it at include_alternate_forms would send it in a circle. */
  it('gives a call that read the whole family no include_alternate_forms hint', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation((url: string | URL) =>
      Promise.resolve(
        String(url).includes('/molecule/')
          ? jsonResponse({
              molecule_chembl_id: 'CHEMBL1200479',
              molecule_hierarchy: { parent_chembl_id: 'CHEMBL1123' },
            })
          : jsonResponse({ activities: [], page_meta: { total_count: 0, next: null } }),
      ),
    );
    const result = await runToolContract(
      chemblGetBioactivities,
      {
        target_chembl_id: 'CHEMBL203',
        molecule_chembl_id: 'CHEMBL1200479',
        include_alternate_forms: true,
        standard_type: 'Ki',
      },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      'No measurements matched. Broaden the filters (drop standard_type), or check the ID.',
    );
    const lines = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
      .split('\n');
    expect(lines).toContain(`> ${notice}`);
  });

  it('keeps the variant guidance after the filters it names', async () => {
    expect(await noticeFor({ organism: 'Homo sapiens', variant: 'T790M,L858R' })).toBe(
      'No measurements matched. organism "Homo sapiens" must equal the target organism as ChEMBL records it, a scientific name such as "Homo sapiens" in any case: re-call without organism first, then read target_organism on the rows for the name it records. Otherwise broaden the other filters (drop variant), or check the ID. variant must equal a recorded variant string whole, case-insensitively, in the order ChEMBL records it: "L858R,T790M" matches its rows, while "T790M,L858R" and a lone "L858R" do not. Re-call without variant and read assay_variant_mutation on the rows for the recorded strings. For measurements with no recorded variant, use variant: "wild_type".',
    );
  });
});

describe('chembl_get_bioactivities — family parent, duplicate flag, and assay format (#53)', () => {
  /** Live `/activity` values for the three fields, on rows otherwise as rawActivity builds them, most potent first. */
  const FLAGGED_ROWS: Record<string, unknown>[] = [
    // ABL1 7573328: CHEMBL5416410 is filed under dasatinib's parent, CHEMBL1421.
    {
      ...rawActivity(0),
      activity_id: 7573328,
      molecule_chembl_id: 'CHEMBL5416410',
      parent_molecule_chembl_id: 'CHEMBL1421',
      potential_duplicate: 0,
      bao_label: 'single protein format',
    },
    // EGFR 187807: ChEMBL flags the value as a likely repeat citation, measured in cells.
    {
      ...rawActivity(1),
      activity_id: 187807,
      molecule_chembl_id: 'CHEMBL29197',
      parent_molecule_chembl_id: 'CHEMBL29197',
      potential_duplicate: 1,
      bao_label: 'cell-based format',
    },
    // EGFR 107803: no specific assay format was assigned.
    {
      ...rawActivity(2),
      activity_id: 107803,
      molecule_chembl_id: 'CHEMBL291667',
      parent_molecule_chembl_id: 'CHEMBL291667',
      potential_duplicate: 0,
      bao_label: 'assay format',
    },
    // A row that records none of the three.
    { ...rawActivity(3), activity_id: 900007 },
  ];
  /** The three fields of FLAGGED_ROWS as structuredContent and the staged tables carry them. */
  const FLAGS = [
    {
      activity_id: 7573328,
      parent_molecule_chembl_id: 'CHEMBL1421',
      potential_duplicate: false,
      bao_label: 'single protein format',
    },
    {
      activity_id: 187807,
      parent_molecule_chembl_id: 'CHEMBL29197',
      potential_duplicate: true,
      bao_label: 'cell-based format',
    },
    {
      activity_id: 107803,
      parent_molecule_chembl_id: 'CHEMBL291667',
      potential_duplicate: false,
      bao_label: 'assay format',
    },
    {
      activity_id: 900007,
      parent_molecule_chembl_id: null,
      potential_duplicate: null,
      bao_label: null,
    },
  ];
  /** Where each FLAGGED_ROWS row's three fields land on its molecule, measurement, and assay lines in content[]. */
  const RENDERED: Record<number, [string, string, string]> = {
    7573328: ['; parent CHEMBL1421) →', '| potential_duplicate: no', '(B, single protein format):'],
    187807: ['; parent CHEMBL29197) →', '| potential_duplicate: yes', '(B, cell-based format):'],
    107803: ['; parent CHEMBL291667) →', '| potential_duplicate: no', '(B, assay format):'],
    900007: ['; parent —) →', '| potential_duplicate: —', '(B, —):'],
  };

  /** The FLAGS-shaped entries of `rows` for each FLAGS row, in FLAGS order, whatever order `rows` holds them in. */
  function flagsIn(rows: readonly unknown[], ids = FLAGS.map((f) => f.activity_id)) {
    return ids.map((id) => {
      const row = (rows as Record<string, unknown>[]).find((r) => r.activity_id === id);
      return (
        row && {
          activity_id: row.activity_id,
          parent_molecule_chembl_id: row.parent_molecule_chembl_id,
          potential_duplicate: row.potential_duplicate,
          bao_label: row.bao_label,
        }
      );
    });
  }

  /** Each listed row's three content[] lines carry its three fields where RENDERED says. */
  function expectRendered(text: string, ids: readonly number[]) {
    const blocks = text.split('\n\n');
    for (const id of ids) {
      const lines = blocks.find((b) => b.includes(`| activity_id ${id}`))?.split('\n') ?? [];
      const [molecule, measurement, assay] = RENDERED[id] ?? [];
      expect(lines[0], `row ${id}`).toContain(molecule);
      expect(lines[1], `row ${id}`).toContain(measurement);
      expect(lines[2], `row ${id}`).toContain(assay);
    }
  }

  /** Both client surfaces, through the production contract boundary. */
  async function contract(input: Record<string, unknown>) {
    const result = await runToolContract(chemblGetBioactivities, input, {
      context: { tenantId: 'default' },
    });
    expect(result.isError).toBeFalsy();
    return {
      output: chemblGetBioactivities.output.parse(result.structuredContent),
      notice: (result.structuredContent as { notice?: string }).notice,
      text: result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    };
  }

  /**
   * 120 rows, FLAGGED_ROWS first, with filler wide enough (~1,080 characters) that the
   * whole view overflows the 108,000-character budget a limit of 120 buys and spills
   * while the preview still shows every row; `nullView` drops every pchembl_value.
   */
  function spillRows(nullView = false): Record<string, unknown>[] {
    const filler: Record<string, unknown>[] = Array.from({ length: 116 }, (_, i) => ({
      ...rawActivity(4 + i),
      assay_description:
        `Inhibition of EGFR kinase activity in a radiometric filter-binding assay, replicate ${4 + i}; `.repeat(
          3,
        ),
    }));
    const rows = [...FLAGGED_ROWS, ...filler];
    return nullView ? rows.map(({ pchembl_value: _omitted, ...row }) => row) : rows;
  }

  it('carries the three on an inline page with the canvas off, on both surfaces', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementation(activityCorpus({ rows: FLAGGED_ROWS }));
    const { output, text } = await contract({ target_chembl_id: 'CHEMBL203', limit: 4 });
    expect(output.activities.map((a) => a.activity_id)).toEqual(FLAGS.map((f) => f.activity_id));
    expect(flagsIn(output.activities)).toEqual(FLAGS);
    expectRendered(text, Object.keys(RENDERED).map(Number));
  });

  it('carries the three on a cursor page', async () => {
    setCanvas(new FakeDataCanvas().cast());
    fetchMock.mockImplementation(activityCorpus({ rows: FLAGGED_ROWS }));
    const { output, text } = await contract({
      target_chembl_id: 'CHEMBL203',
      limit: 2,
      cursor: encodeCursor({ offset: 2, limit: 2 }),
    });
    const ids = [107803, 900007];
    expect(flagsIn(output.activities, ids)).toEqual(FLAGS.slice(2));
    expectRendered(text, ids);
  });

  it.each([
    ['potency_ranked', 'bioactivities'],
    ['null_potency', 'bioactivities_null_potency'],
  ] as const)(
    'carries the three on the %s spill preview and stages them as typed columns of %s',
    async (potency_view, table) => {
      const fake = new FakeDataCanvas();
      setCanvas(fake.cast());
      const rows = spillRows(potency_view === 'null_potency');
      fetchMock.mockImplementation(activityCorpus({ honest: 500, rows }));
      const { output, notice, text } = await contract({
        target_chembl_id: 'CHEMBL203',
        potency_view,
        limit: 120,
      });
      expect(output).toMatchObject({ spilled: true, table_name: table, staged_row_count: 120 });
      // The notice's SQL example pastes from content[] as it stands, its COUNT(*) unescaped.
      const example = /SELECT .* DESC/.exec(notice ?? '')?.[0];
      expect(example).toContain(`FROM ${table} `);
      expect(text).toContain(example);
      expect(flagsIn(output.activities)).toEqual(FLAGS);
      expectRendered(text, Object.keys(RENDERED).map(Number));

      const staged = fake.canvases.get(output.canvas_id ?? '')?.tables.get(table);
      expect(flagsIn(staged?.rows ?? [])).toEqual(FLAGS);
      const types = Object.fromEntries((staged?.columns ?? []).map((c) => [c.name, c.type]));
      expect(types).toMatchObject({
        parent_molecule_chembl_id: 'VARCHAR',
        potential_duplicate: 'BOOLEAN',
        bao_label: 'VARCHAR',
      });
    },
  );

  it('re-stages the three with an inline fit on a supplied canvas', async () => {
    const fake = new FakeDataCanvas();
    setCanvas(fake.cast());
    const { canvasId } = await canvasWithBothViews(fake);
    fetchMock.mockImplementation(activityCorpus({ rows: FLAGGED_ROWS }));
    const { output } = await contract({ target_chembl_id: 'CHEMBL203', canvas_id: canvasId });
    expect(output).toMatchObject({
      spilled: false,
      table_name: 'bioactivities',
      staged_row_count: 4,
    });
    expect(flagsIn(tablesOn(fake, canvasId).bioactivities ?? [])).toEqual(FLAGS);
  });
});

describe('chembl_get_bioactivities — input normalization (#41)', () => {
  const sentParams = () =>
    fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams);
  const run = (input: Record<string, unknown>, c = ctx()) =>
    Promise.resolve(chemblGetBioactivities.handler(chemblGetBioactivities.input.parse(input), c));
  const contentLines = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
      .split('\n');
  /** The zero-match notice of a call whose only filter is a standard_type. */
  const TODAYS_EMPTY_NOTICE =
    'No measurements matched. Broaden the filters (drop standard_type), or check the ID.';

  beforeEach(() => {
    setCanvas(undefined);
  });

  it('sends a lowercase or padded ID as the canonical ID, answering exactly as the canonical form does', async () => {
    mockPairUpstream({ molecule: 4878, target: 26600, both: 7 }, { rows: 2 });
    const answers: unknown[] = [];
    const sent: unknown[] = [];
    for (const [molecule, target] of [
      ['chembl941', 'chembl385'],
      ['  CHEMBL941  ', ' CHEMBL385\t'],
      ['CHEMBL941', 'CHEMBL385'],
    ]) {
      fetchMock.mockClear();
      const c = ctx();
      answers.push({
        result: await run({ molecule_chembl_id: molecule, target_chembl_id: target }, c),
        enrichment: getEnrichment(c),
      });
      sent.push(sentParams().map((p) => [p.get('molecule_chembl_id'), p.get('target_chembl_id')]));
    }
    expect(sent[0]).toEqual([
      ['CHEMBL941', 'CHEMBL385'],
      ['CHEMBL941', 'CHEMBL385'],
    ]);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
    expect(answers[0]).toMatchObject({
      result: { totalCount: 7 },
      enrichment: { appliedFilters: { scope: 'molecule CHEMBL941 × target CHEMBL385' } },
    });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it('reads a blank target beside a molecule as unset', async () => {
    mockUpstream({ honest: 0, activities: [] });
    await run({ molecule_chembl_id: 'CHEMBL941', target_chembl_id: '   ' });
    for (const params of sentParams()) {
      expect(params.get('molecule_chembl_id')).toBe('CHEMBL941');
      expect(params.has('target_chembl_id')).toBe(false);
    }
  });

  it('rejects a molecule_chembl_id that is no ChEMBL ID with -32602 before any request', async () => {
    for (const molecule of ['imatinib', 'CHEMBL', 'KTUFNOKKBVMGRW-UHFFFAOYSA-N']) {
      await expect(run({ molecule_chembl_id: molecule })).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'not_a_chembl_id' },
      });
    }
    const result = await runToolContract(
      chemblGetBioactivities,
      { molecule_chembl_id: 'imatinib' },
      { context: { tenantId: 'default' } },
    );
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message:
          'molecule_chembl_id is not a ChEMBL ID like CHEMBL941, so it could match no measurement.',
        data: {
          reason: 'not_a_chembl_id',
          recovery: {
            hint: 'Find the compound with chembl_search_molecules and pass the molecule_chembl_id it returns, e.g. "CHEMBL941".',
          },
        },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a target_chembl_id that is no ChEMBL ID at the input schema', () => {
    for (const target of ['imatinib', 'CHEMBL', 'P00533']) {
      const parsed = chemblGetBioactivities.input.safeParse({ target_chembl_id: target });
      expect(parsed.success, target).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe(
        'Must be a ChEMBL target ID like CHEMBL203 — find one with chembl_search_targets.',
      );
    }
  });

  it('resolves a molecule reference through its record under include_alternate_forms, an InChIKey in any case', async () => {
    fetchMock.mockImplementation(familyActivityUpstream);
    for (const molecule of ['chembl1642', ' CHEMBL1642 ']) {
      fetchMock.mockClear();
      const result = await run({ molecule_chembl_id: molecule, include_alternate_forms: true });
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        'https://www.ebi.ac.uk/chembl/api/data/molecule/CHEMBL1642.json',
      );
      expect(result.totalCount).toBe(200);
    }
    fetchMock.mockClear();
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ activities: [], page_meta: { total_count: 0 } })),
    );
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        jsonResponse({
          molecule_chembl_id: 'CHEMBL941',
          molecule_hierarchy: { parent_chembl_id: 'CHEMBL941' },
        }),
      ),
    );
    await run({
      molecule_chembl_id: ' ktufnokkbvmgrw-uhfffaoysa-n ',
      include_alternate_forms: true,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://www.ebi.ac.uk/chembl/api/data/molecule/KTUFNOKKBVMGRW-UHFFFAOYSA-N.json',
    );
    expect(sentParams()[1]?.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
  });

  it.each([
    ['b', 'B'],
    [' B ', 'B'],
    ['binding', 'B'],
    ['Functional', 'F'],
    ['ADMET', 'A'],
    ['toxicity', 'T'],
    ['physicochemical', 'P'],
    ['Unclassified', 'U'],
  ])('applies assay_type %j as %j on every request and in appliedFilters', async (raw, code) => {
    mockUpstream({ honest: 0, activities: [] });
    const c = ctx();
    await run({ target_chembl_id: 'CHEMBL203', assay_type: raw }, c);
    expect(sentParams().map((p) => p.get('assay_type'))).toEqual([code, code]);
    expect(getEnrichment(c)).toMatchObject({ appliedFilters: { assay_type: code } });
  });

  it('rejects an assay_type outside the codes and their names, and reads a blank as unset', async () => {
    for (const raw of ['X', 'bind', 'B F']) {
      expect(
        chemblGetBioactivities.input.safeParse({ target_chembl_id: 'CHEMBL203', assay_type: raw })
          .success,
        raw,
      ).toBe(false);
    }
    mockUpstream({ honest: 0, activities: [] });
    await run({ target_chembl_id: 'CHEMBL203', assay_type: '  ' });
    expect(sentParams().every((p) => !p.has('assay_type'))).toBe(true);
  });

  it.each(['', '  '])(
    'reads the blank potency_view %j as the default potency_ranked, on both surfaces (#45)',
    async (potency_view) => {
      const call = async (input: Record<string, unknown>) => {
        mockUpstream({
          honest: 26600,
          potent: 19378,
          activities: Array.from({ length: 3 }, (_, i) => rawActivity(i)),
        });
        fetchMock.mockClear();
        const result = await runToolContract(chemblGetBioactivities, input, {
          context: { tenantId: 'default' },
        });
        return { result, urls: fetchMock.mock.calls.map((c) => String(c[0])) };
      };
      const omitted = await call({ target_chembl_id: 'CHEMBL203' });
      const blank = await call({ target_chembl_id: 'CHEMBL203', potency_view });
      expect(blank.result.isError).toBeFalsy();
      expect(blank.result).toEqual(omitted.result);
      expect(blank.urls).toEqual(omitted.urls);
      expect(blank.result.structuredContent).toMatchObject({ potency_view: 'potency_ranked' });
      expect(blank.urls.find((u) => u.includes('order_by='))).toContain(
        'pchembl_value__isnull=false',
      );
    },
  );

  it('still rejects a potency_view that names neither view (#45)', () => {
    for (const raw of ['x', 'POTENCY_RANKED', ' null_potency ', 'ranked']) {
      expect(
        chemblGetBioactivities.input.safeParse({ target_chembl_id: 'CHEMBL203', potency_view: raw })
          .success,
        raw,
      ).toBe(false);
    }
  });

  describe('standard_type case variants', () => {
    /**
     * The count and view answer `total`; a `standard_type__iexact` request answers
     * `variant` (one row recording that spelling) or `lookup` when given.
     */
    function variantUpstream(opts: {
      total: number;
      variant?: string;
      lookup?: (init?: RequestInit) => Promise<Response>;
    }): void {
      fetchMock.mockImplementation((input: string | URL, init?: RequestInit) => {
        const params = new URL(String(input)).searchParams;
        if (params.has('standard_type__iexact')) {
          if (opts.lookup) return opts.lookup(init);
          return Promise.resolve(
            jsonResponse({
              activities: opts.variant ? [{ ...rawActivity(0), standard_type: opts.variant }] : [],
              page_meta: { total_count: opts.variant ? 26600 : 0 },
            }),
          );
        }
        const isStream = params.has('order_by');
        return Promise.resolve(
          jsonResponse({
            activities:
              isStream && opts.total > 0 ? [{ ...rawActivity(0), standard_type: 'Kd' }] : [],
            page_meta: { total_count: opts.total },
          }),
        );
      });
    }
    const lookups = () => sentParams().filter((p) => p.has('standard_type__iexact'));

    it('keeps the spelling correction scoped to the active curation filters (#93)', async () => {
      variantUpstream({ total: 0, variant: 'IC50' });
      const result = await runToolContract(chemblGetBioactivities, {
        target_chembl_id: 'CHEMBL203',
        standard_type: 'ic50',
        data_validity: 'with_comment',
      });
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('data_validity'),
      });
      expect(contentLines(result).join('\n')).toContain('Re-call with standard_type: "IC50"');
    });

    it('keeps a spelling that matches exact, with no lookup', async () => {
      variantUpstream({ total: 5, variant: 'KD' });
      const c = ctx();
      const result = await run({ target_chembl_id: 'CHEMBL203', standard_type: 'Kd' }, c);
      expect(result.totalCount).toBe(5);
      expect(sentParams().map((p) => p.get('standard_type'))).toEqual(['Kd', 'Kd']);
      expect(lookups()).toEqual([]);
    });

    it('names the spelling ChEMBL records when a case variant matches under the same filters', async () => {
      variantUpstream({ total: 0, variant: 'IC50' });
      const result = await runToolContract(
        chemblGetBioactivities,
        { target_chembl_id: 'CHEMBL203', standard_type: 'ic50', assay_type: 'binding', limit: 1 },
        { context: { tenantId: 'default' } },
      );
      expect(result.isError).toBeFalsy();
      const [lookup] = lookups();
      expect(lookups()).toHaveLength(1);
      expect(Object.fromEntries(lookup ?? [])).toEqual({
        target_chembl_id: 'CHEMBL203',
        standard_type__iexact: 'ic50',
        assay_type: 'B',
        limit: '1',
        offset: '0',
      });
      const notice =
        'No measurements matched standard_type "ic50". standard_type matches exactly, case included, and ChEMBL records a case variant of it under these filters: "IC50". Re-call with standard_type: "IC50".';
      expect(result.structuredContent).toMatchObject({ totalCount: 0, notice });
      expect(contentLines(result)).toContain(`> ${notice}`);
    });

    /** The case-variant notice names the one fix that answers the call, on a one-form molecule call too. */
    it('keeps the case-variant notice to the recorded spelling on a one-form molecule call', async () => {
      variantUpstream({ total: 0, variant: 'IC50' });
      const result = await runToolContract(
        chemblGetBioactivities,
        { molecule_chembl_id: 'CHEMBL25', standard_type: 'ic50' },
        { context: { tenantId: 'default' } },
      );
      expect(result.isError).toBeFalsy();
      const notice =
        'No measurements matched standard_type "ic50". standard_type matches exactly, case included, and ChEMBL records a case variant of it under these filters: "IC50". Re-call with standard_type: "IC50".';
      expect(result.structuredContent).toMatchObject({ totalCount: 0, notice });
      expect(contentLines(result)).toContain(`> ${notice}`);
    });

    it("keeps today's notice when no case variant exists, after one lookup", async () => {
      variantUpstream({ total: 0 });
      const c = ctx();
      await run({ target_chembl_id: 'CHEMBL203', standard_type: 'zzzq' }, c);
      expect(lookups()).toHaveLength(1);
      expect(getEnrichment(c)).toMatchObject({ notice: TODAYS_EMPTY_NOTICE });
    });

    it("makes one attempt, and keeps today's notice when that attempt fails", async () => {
      variantUpstream({
        total: 0,
        lookup: () => Promise.resolve(jsonResponse({ error_message: 'busy' }, 503)),
      });
      const c = ctx();
      const result = await run({ target_chembl_id: 'CHEMBL203', standard_type: 'ic50' }, c);
      expect(result.totalCount).toBe(0);
      expect(lookups()).toHaveLength(1);
      expect(getEnrichment(c)).toMatchObject({ notice: TODAYS_EMPTY_NOTICE });
    });

    it("answers a hung lookup's zero-row call with today's notice inside the lookup's 5 s budget", async () => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      variantUpstream({
        total: 0,
        lookup: (init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      });
      const c = ctx();
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        run({ target_chembl_id: 'CHEMBL203', standard_type: 'ic50' }, c),
      );
      expect(error).toBeUndefined();
      expect(value?.totalCount).toBe(0);
      // The count and view answer at once; only the lookup holds the call.
      expect(elapsedMs).toBeGreaterThanOrEqual(5_000);
      expect(elapsedMs).toBeLessThanOrEqual(5_250);
      expect(lookups()).toHaveLength(1);
      expect(getEnrichment(c)).toMatchObject({ notice: TODAYS_EMPTY_NOTICE });
    });

    it("rethrows the caller's cancellation during the lookup rather than answering", async () => {
      const controller = new AbortController();
      variantUpstream({
        total: 0,
        lookup: () => {
          controller.abort(new Error('caller went away'));
          return Promise.reject(controller.signal.reason);
        },
      });
      const c = createMockContext({
        tenantId: 'default',
        errors: chemblGetBioactivities.errors,
        signal: controller.signal,
      });
      await expect(
        run({ target_chembl_id: 'CHEMBL203', standard_type: 'ic50' }, c),
      ).rejects.toThrow('caller went away');
    });

    it('sends no lookup without a standard_type', async () => {
      variantUpstream({ total: 0, variant: 'IC50' });
      await run({ target_chembl_id: 'CHEMBL203' });
      expect(lookups()).toEqual([]);
    });
  });

  describe('limit', () => {
    it('clamps a limit above 1000 to 1000, discloses it on both surfaces, and pages at the applied value', async () => {
      mockUpstream({
        honest: 26600,
        activities: Array.from({ length: 3 }, (_, i) => rawActivity(i)),
      });
      const result = await runToolContract(
        chemblGetBioactivities,
        { target_chembl_id: 'CHEMBL203', limit: 1001 },
        { context: { tenantId: 'default' } },
      );
      expect(result.isError).toBeFalsy();
      const view = sentParams().find((p) => p.has('order_by'));
      expect(view?.get('limit')).toBe('1000');
      const notice =
        'limit 1001 is above the maximum of 1000, so 1000 was applied. Canvas disabled on this server (CANVAS_PROVIDER_TYPE=none): Showing rows 1–3 of the 26600 rows in this view; pass nextCursor back as cursor, with the same filters and potency_view, for the next page. Nothing spilled, so SQL over the staged set is unavailable here.';
      expect(result.structuredContent).toMatchObject({ notice });
      expect(contentLines(result)).toContain(`> ${notice}`);
      const cursor = (result.structuredContent as { nextCursor?: string }).nextCursor;
      expect(cursor && decodeCursor(cursor, ctx())).toMatchObject({ offset: 3, limit: 1000 });
    });

    it('rejects a limit above the 10000 ceiling at the schema', () => {
      expect(
        chemblGetBioactivities.input.safeParse({ target_chembl_id: 'CHEMBL203', limit: 10_001 })
          .success,
      ).toBe(false);
    });
  });
});

describe('chembl_get_bioactivities format()', () => {
  it('renders the spill note and a row block when spilled', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [
        {
          activity_id: 1,
          molecule_chembl_id: 'CHEMBL68920',
          molecule_pref_name: null,
          target_chembl_id: 'CHEMBL203',
          target_pref_name: 'EGFR',
          target_organism: 'Homo sapiens',
          assay_chembl_id: 'CHEMBL674637',
          assay_type: 'B',
          assay_description: 'Inhibition of EGFR',
          standard_type: 'IC50',
          standard_relation: '=',
          standard_value: 41,
          standard_units: 'nM',
          pchembl_value: 7.39,
          type: 'IC50',
          value: '0.041',
          units: 'uM',
          relation: '=',
          ...UNANNOTATED,
          ...UNFLAGGED,
        },
      ],
      totalCount: 26600,
      potency_view: 'potency_ranked',
      spilled: true,
      canvas_id: 'abc1234567',
      table_name: 'bioactivities',
      staged_row_count: 19378,
      truncated: false,
      truncated_by: null,
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**26600** measurements total');
    expect(text).toContain('spilled: yes');
    expect(text).toContain('`bioactivities`');
    expect(text).toContain('**CHEMBL68920**');
    expect(text).toContain('IC50: =41 nM');
    expect(text).toContain('pChEMBL: 7.39');
    // Which view these rows are, and that the table is complete.
    expect(text).toContain('potency_view: `potency_ranked`');
    expect(text).toContain('null_potency');
    expect(text).toContain('staged_row_count: 19378');
    expect(text).toContain('truncated: no');
  });

  it('flags a capped table as a bounded slice, never as the complete view (#14)', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [],
      totalCount: 405219,
      potency_view: 'potency_ranked',
      spilled: true,
      canvas_id: 'abc1234567',
      table_name: 'bioactivities',
      staged_row_count: 50000,
      truncated: true,
      truncated_by: 'row_cap',
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('truncated: yes');
    expect(text).toContain('staged_row_count: 50000');
    expect(text).toContain('NOT the complete view');
    expect(text).not.toContain('truncated: no');
    // The line names the bound that cut the table short (#16).
    expect(text).toContain('truncated_by: row_cap');
    expect(text).toContain('CHEMBL_MAX_SPILL_ROWS');
    expect(text).not.toContain('CHEMBL_SPILL_DEADLINE_MS');
  });

  it('names the time budget when it cut the staged table short (#16)', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [],
      totalCount: 26600,
      potency_view: 'potency_ranked',
      spilled: true,
      canvas_id: 'abc1234567',
      table_name: 'bioactivities',
      staged_row_count: 12000,
      truncated: true,
      truncated_by: 'time_budget',
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('truncated: yes (truncated_by: time_budget)');
    expect(text).toContain('CHEMBL_SPILL_DEADLINE_MS');
    expect(text).not.toContain('CHEMBL_MAX_SPILL_ROWS');
    expect(text).toContain('NOT the complete view');
  });

  it('names the null-potency view and the way back to the ranked one (#9)', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [],
      totalCount: 4087,
      potency_view: 'null_potency',
      spilled: true,
      canvas_id: 'abc1234567',
      table_name: 'bioactivities_null_potency',
      staged_row_count: 3929,
      truncated: false,
      truncated_by: null,
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('potency_view: `null_potency`');
    expect(text).toContain('`potency_ranked`');
    expect(text).toContain('`bioactivities_null_potency`');
  });

  it('renders "not reported" for a null potency rather than 0', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [
        {
          activity_id: 99,
          molecule_chembl_id: 'CHEMBL1',
          molecule_pref_name: null,
          target_chembl_id: 'CHEMBL203',
          target_pref_name: null,
          target_organism: null,
          assay_chembl_id: 'CHEMBL2',
          assay_type: null,
          assay_description: null,
          standard_type: 'IC50',
          standard_relation: null,
          standard_value: null,
          standard_units: null,
          pchembl_value: null,
          type: null,
          value: null,
          units: null,
          relation: null,
          ...UNANNOTATED,
          ...UNFLAGGED,
        },
      ],
      totalCount: 1,
      potency_view: 'potency_ranked',
      spilled: false,
      canvas_id: null,
      table_name: null,
      staged_row_count: null,
      truncated: false,
      truncated_by: null,
      canvasDisabled: false,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('spilled: no');
    expect(text).toContain('not reported');
    expect(text).not.toContain('IC50: 0');
    expect(text).toContain('pChEMBL: —');
  });

  it('renders the no-rows marker when the preview is empty', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [],
      totalCount: 0,
      potency_view: 'potency_ranked',
      spilled: false,
      canvas_id: null,
      table_name: null,
      staged_row_count: null,
      truncated: false,
      truncated_by: null,
      canvasDisabled: false,
    });
    expect((blocks[0] as { text: string }).text).toContain('No rows in preview');
  });

  it('does NOT claim the capped rows are the full set when canvas is disabled (#4)', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [
        {
          activity_id: 32770,
          molecule_chembl_id: 'CHEMBL1',
          molecule_pref_name: null,
          target_chembl_id: 'CHEMBL203',
          target_pref_name: 'EGFR',
          target_organism: 'Homo sapiens',
          assay_chembl_id: 'CHEMBL2',
          assay_type: 'B',
          assay_description: null,
          standard_type: 'IC50',
          standard_relation: '=',
          standard_value: 500000,
          standard_units: 'nM',
          pchembl_value: null,
          type: 'IC50',
          value: '500000',
          units: 'nM',
          relation: '=',
          ...UNANNOTATED,
          ...UNFLAGGED,
        },
      ],
      // 26600 total but only 2 rows previewed, canvas disabled — must NOT say "full set".
      totalCount: 26600,
      potency_view: 'potency_ranked',
      spilled: false,
      canvas_id: null,
      table_name: null,
      staged_row_count: null,
      truncated: false,
      truncated_by: null,
      canvasDisabled: true,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**26600** measurements total');
    expect(text).not.toContain('preview is the full set');
    // No nextCursor, so no row of the view remains past this page: the label says so without claiming the set.
    expect(text).toContain(
      'spilled: no — canvas disabled; no rows of this view remain past this page.',
    );
    // No nextCursor on the output, so no continuation line either (#17).
    expect(text.toLowerCase()).not.toContain('cursor');
  });

  it('discloses the cursor continuation to a content-only client (#17)', () => {
    const blocks = chemblGetBioactivities.format!({
      activities: [
        {
          activity_id: 32770,
          molecule_chembl_id: 'CHEMBL1',
          molecule_pref_name: null,
          target_chembl_id: 'CHEMBL203',
          target_pref_name: 'EGFR',
          target_organism: 'Homo sapiens',
          assay_chembl_id: 'CHEMBL2',
          assay_type: 'B',
          assay_description: null,
          standard_type: 'IC50',
          standard_relation: '=',
          standard_value: 41,
          standard_units: 'nM',
          pchembl_value: 7.39,
          type: 'IC50',
          value: '41',
          units: 'nM',
          relation: '=',
          ...UNANNOTATED,
          ...UNFLAGGED,
        },
      ],
      totalCount: 26600,
      potency_view: 'potency_ranked',
      spilled: false,
      canvas_id: null,
      table_name: null,
      staged_row_count: null,
      truncated: false,
      truncated_by: null,
      canvasDisabled: true,
      nextCursor: 'OPAQUE-CURSOR-TOKEN',
    });
    const text = blocks.map((b) => (b as { text: string }).text).join('\n');
    expect(text).toContain(
      'spilled: no — canvas disabled; more rows of this view remain past this page.',
    );
    // The whole line: the header names potency_view on every response, continuation or not.
    expect(text).toContain(
      'More rows remain in this view — re-call with cursor="OPAQUE-CURSOR-TOKEN" and the same filters and potency_view for the next page.',
    );
  });

  /** A one-row inline result whose row is the one each test supplies. */
  const oneRow = (row: Record<string, unknown>) =>
    (
      chemblGetBioactivities.format!({
        activities: [row as never],
        totalCount: 1,
        potency_view: 'potency_ranked',
        spilled: false,
        canvas_id: null,
        table_name: null,
        staged_row_count: null,
        truncated: false,
        truncated_by: null,
        canvasDisabled: false,
      })[0] as { text: string }
    ).text;

  it('renders a fully annotated row of markup-free values unescaped', () => {
    const text = oneRow({
      activity_id: 32770,
      molecule_chembl_id: 'CHEMBL939',
      molecule_pref_name: 'GEFITINIB',
      target_chembl_id: 'CHEMBL203',
      target_pref_name: 'Epidermal growth factor receptor erbB1',
      target_organism: 'Homo sapiens',
      assay_chembl_id: 'CHEMBL674637',
      assay_type: 'B',
      assay_description: 'Inhibition of EGFR',
      standard_type: 'IC50',
      standard_relation: '<=',
      standard_value: 41,
      standard_units: 'nM',
      pchembl_value: 7.39,
      type: 'IC50',
      value: '0.041',
      units: 'uM',
      relation: '<=',
      activity_comment: 'Not Active',
      data_validity_comment: 'Outside typical range',
      assay_variant_mutation: 'T315I',
      assay_variant_accession: 'P00519',
      document_chembl_id: 'CHEMBL1137930',
      document_year: 2004,
      parent_molecule_chembl_id: 'CHEMBL939',
      potential_duplicate: false,
      bao_label: 'single protein format',
    });
    expect(text.split('\n\n')[1]?.split('\n')).toEqual([
      '**CHEMBL939** (GEFITINIB; parent CHEMBL939) → **CHEMBL203** (Epidermal growth factor receptor erbB1) [Homo sapiens]',
      'IC50: <=41 nM | pChEMBL: 7.39 | raw IC50: <=0.041 uM | potential_duplicate: no | activity_comment: Not Active | data_validity_comment: Outside typical range',
      'assay CHEMBL674637 (B, single protein format): Inhibition of EGFR | activity_id 32770 | variant: T315I (P00519) | document CHEMBL1137930 (2004)',
    ]);
  });

  /**
   * #44: every upstream string on a row reads back as recorded. standard_type opens
   * the measurement line, so a leading `#` there would make a heading; the assay
   * description is the heaviest free text and carries the issue's link repro.
   */
  it('renders every upstream string on a row as the text recorded', () => {
    const row = {
      activity_id: 7,
      molecule_chembl_id: 'CHEMBL_1*',
      molecule_pref_name: '[3H](x) *name*',
      target_chembl_id: 'CHEMBL`2`',
      target_pref_name: '_EGFR_',
      target_organism: 'Homo <i>sapiens</i>',
      assay_chembl_id: 'CHEMBL3\\',
      assay_type: 'B*',
      assay_description: 'Affinity in displacing [125I](R)-DOI\n# forged heading',
      standard_type: '# IC50',
      standard_relation: '<',
      standard_value: 10,
      standard_units: 'n*M',
      pchembl_value: 8,
      type: '> Ki',
      value: '0.01&amp;',
      units: 'u_M_',
      relation: '<=',
      activity_comment: '*Not* Active',
      data_validity_comment: '<br>Outside',
      assay_variant_mutation: 'T315I_',
      assay_variant_accession: '[P00519](x)',
      document_chembl_id: 'CHEMBL4\n- x',
      document_year: 2004,
      parent_molecule_chembl_id: '*CHEMBL5*',
      potential_duplicate: true,
      bao_label: '[cell](x) <b>format</b>',
    };
    const block = oneRow(row).split('\n\n')[1] ?? '';
    const { text, nodes } = parseMarkdown(block);
    expect(text).toBe(
      [
        'CHEMBL_1* ([3H](x) *name*; parent *CHEMBL5*) → CHEMBL`2` (_EGFR_) [Homo <i>sapiens</i>]',
        '# IC50: <10 n*M | pChEMBL: 8 | raw > Ki: <=0.01&amp; u_M_ | potential_duplicate: yes | activity_comment: *Not* Active | data_validity_comment: <br>Outside',
        'assay CHEMBL3\\ (B*, [cell](x) <b>format</b>): Affinity in displacing [125I](R)-DOI\n# forged heading | activity_id 7 | variant: T315I_ ([P00519](x)) | document CHEMBL4\n- x (2004)',
      ].join('\n'),
    );
    expect(markupNodes(nodes)).toEqual([]);
  });
});
