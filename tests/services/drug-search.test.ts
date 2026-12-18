/**
 * @fileoverview Reverse drug discovery through the ChEMBL HTTP, pagination and join boundary.
 * @module tests/services/drug-search
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_DEADLINE_MS, ChemblService } from '@/services/chembl/chembl-service.js';
import type { DrugSearchOptions, DrugSearchResult } from '@/services/chembl/drug-search.js';

const config = {
  apiBaseUrl: 'https://www.ebi.ac.uk/chembl/api/data',
  requestTimeoutMs: 5_000,
  maxPageSize: 1000,
  defaultLimit: 25,
  maxSpillRows: 50_000,
  maxConcurrentPages: 4,
  spillDeadlineMs: 45_000,
  dataframeDropEnabled: false,
};

const ctx = createMockContext();
const target = 'CHEMBL1862';
const mechanism = (
  id: number,
  parent: number,
  form: number,
  maxPhase: number | null = 4,
  targetId = target,
) => ({
  mec_id: id,
  parent_molecule_chembl_id: `CHEMBL${parent}`,
  molecule_chembl_id: `CHEMBL${form}`,
  target_chembl_id: targetId,
  max_phase: maxPhase,
  action_type: 'INHIBITOR',
});
const indication = (
  id: number,
  parent: number,
  form: number,
  fields: { mesh_heading?: string; efo_term?: string; max_phase_for_ind?: string } = {},
) => ({
  drugind_id: id,
  parent_molecule_chembl_id: `CHEMBL${parent}`,
  molecule_chembl_id: `CHEMBL${form}`,
  mesh_id: 'D015464',
  efo_id: 'EFO:0000339',
  max_phase_for_ind: '4.0',
  ...fields,
});
type Mechanism = ReturnType<typeof mechanism>;
type Indication = ReturnType<typeof indication>;
interface Molecule {
  max_phase?: string;
  molecule_chembl_id: string;
  pref_name?: string;
}

function fakeUpstream(
  mechanisms: Mechanism[],
  indications: Indication[],
  molecules: Molecule[] = [],
) {
  const calls: URL[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push(url);
    const param = (key: string) => url.searchParams.get(key);
    const limit = Number(param('limit'));
    const offset = Number(param('offset') ?? 0);
    const phaseFloor = (key: string) => Number(param(key) ?? -Infinity);
    const includes = (key: string, value: string) =>
      !param(key) || param(key)?.split(',').includes(value);
    const equal = (key: string, value: string) =>
      !param(key) || param(key)?.toUpperCase() === value;
    const contains = (key: string, value: string | undefined) =>
      !param(key) || value?.toUpperCase().includes(param(key)?.toUpperCase() ?? '');
    if (url.pathname.endsWith('/molecule.json')) {
      return Response.json({
        molecules: molecules
          .filter((row) => includes('molecule_chembl_id__in', row.molecule_chembl_id))
          .slice(0, limit),
      });
    }
    if (url.pathname.endsWith('/mechanism.json')) {
      const rows = mechanisms
        .filter(
          (row) =>
            equal('target_chembl_id', row.target_chembl_id) &&
            includes('target_chembl_id__in', row.target_chembl_id) &&
            (row.max_phase ?? -Infinity) >= phaseFloor('max_phase__gte') &&
            row.mec_id > Number(param('mec_id__gt') ?? -1),
        )
        .toSorted((a, b) => a.mec_id - b.mec_id);
      return Response.json({
        mechanisms: rows.slice(offset, offset + limit),
        page_meta: { total_count: rows.length },
      });
    }
    const rows = indications
      .filter(
        (row) =>
          includes('parent_molecule_chembl_id__in', row.parent_molecule_chembl_id) &&
          equal('mesh_id__iexact', row.mesh_id) &&
          equal('efo_id__iexact', row.efo_id) &&
          contains('mesh_heading__icontains', row.mesh_heading) &&
          contains('efo_term__icontains', row.efo_term) &&
          Number(row.max_phase_for_ind) >= phaseFloor('max_phase_for_ind__gte') &&
          row.drugind_id > Number(param('drugind_id__gt') ?? -1) &&
          row.drugind_id >= Number(param('drugind_id__gte') ?? 0),
      )
      .toSorted((a, b) => a.drugind_id - b.drugind_id);
    return Response.json({
      drug_indications: rows.slice(offset, offset + limit),
      page_meta: { total_count: rows.length },
    });
  });
  return calls;
}

async function allPages(
  service: ChemblService,
  options: DrugSearchOptions,
): Promise<DrugSearchResult[]> {
  const pages: DrugSearchResult[] = [];
  for (let page = 0; page < 20; page++) {
    const next = await service.searchDrugs(
      { ...options, cursor: pages.at(-1)?.nextCursor ?? undefined },
      ctx,
    );
    pages.push(next);
    if (next.nextCursor === null) return pages;
  }
  throw new Error('Drug search did not terminate within the fixture.');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ChemblService.searchDrugs', () => {
  it('keeps mechanism phase separate from molecule phase, requests only needed fields and batches IDs', async () => {
    const calls = fakeUpstream(
      [mechanism(2, 10, 11), mechanism(1, 10, 12, 2), mechanism(3, 20, 21)],
      [],
      [{ molecule_chembl_id: 'CHEMBL11', pref_name: 'A salt', max_phase: '0.5' }],
    );
    const result = await new ChemblService(config).searchDrugs(
      { targetChemblId: target, maxPhaseMin: 4, limit: 10 },
      ctx,
    );
    expect(result).toEqual({
      items: [
        {
          parent_molecule_chembl_id: 'CHEMBL10',
          indication: null,
          mechanism: {
            mec_id: 2,
            molecule_chembl_id: 'CHEMBL11',
            target_chembl_id: target,
            action_type: 'INHIBITOR',
            mechanism_of_action: null,
            max_phase: 4,
            pref_name: 'A salt',
            molecule_max_phase: 0.5,
          },
        },
        {
          parent_molecule_chembl_id: 'CHEMBL20',
          indication: null,
          mechanism: {
            mec_id: 3,
            molecule_chembl_id: 'CHEMBL21',
            target_chembl_id: target,
            action_type: 'INHIBITOR',
            mechanism_of_action: null,
            max_phase: 4,
            pref_name: null,
            molecule_max_phase: null,
          },
        },
      ],
      nextCursor: null,
      totalCount: 2,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.searchParams.get('order_by')).toBe('mec_id');
    expect(calls[0]?.searchParams.get('only')?.split(',')).not.toContain('mechanism_refs');
    expect(calls[1]?.searchParams.get('molecule_chembl_id__in')).toBe('CHEMBL11,CHEMBL21');
  });

  it.each(['d015464', 'efo:0000339'])(
    'looks up exact ID %s and continues beyond the first page',
    async (query) => {
      const calls = fakeUpstream(
        [],
        [indication(5, 10, 11), indication(8, 20, 21), indication(19, 30, 31)],
      );
      const service = new ChemblService(config);
      const pages = await allPages(service, { indication: query, limit: 1 });
      expect(pages.map((p) => p.items[0]?.indication?.drugind_id)).toEqual([5, 8, 19]);
      expect(pages.map((p) => p.totalCount)).toEqual([3, 3, 3]);
      expect(
        calls[0]?.searchParams.get(query.startsWith('d') ? 'mesh_id__iexact' : 'efo_id__iexact'),
      ).toBe(query);
    },
  );

  it('merges uneven MeSH and EFO streams across pages without repeating or skipping any row', async () => {
    const calls = fakeUpstream(
      [],
      [
        indication(2, 10, 11, { mesh_heading: 'CML' }),
        indication(3, 10, 11, { efo_term: 'CML' }),
        indication(4, 10, 11, { efo_term: 'CML' }),
        indication(8, 10, 11, { mesh_heading: 'CML', efo_term: 'CML' }),
        indication(10, 10, 11, { mesh_heading: 'CML' }),
        indication(12, 10, 11, { efo_term: 'CML' }),
      ],
    );
    const pages = await allPages(new ChemblService(config), { indication: 'cml', limit: 2 });
    expect(pages.map((p) => p.items.map((row) => row.indication?.drugind_id))).toEqual([
      [2, 3],
      [4, 8],
      [10, 12],
    ]);
    expect(pages.map((p) => p.totalCount)).toEqual([null, null, null]);
    expect(calls).toHaveLength(9);
    const titleCalls = calls.filter((call) => call.pathname.endsWith('drug_indication.json'));
    expect(
      titleCalls.every(
        ({ searchParams }) =>
          searchParams.has('mesh_heading__icontains') !== searchParams.has('efo_term__icontains'),
      ),
    ).toBe(true);
  });

  it('continues past an empty mechanism window and through multiple pairs for one indication', async () => {
    const calls = fakeUpstream(
      [
        mechanism(1, 10, 11),
        mechanism(2, 20, 21),
        mechanism(3, 30, 31),
        mechanism(4, 30, 32),
        mechanism(5, 40, 41, 3),
      ],
      [
        indication(11, 10, 12, { max_phase_for_ind: '3.0' }),
        indication(12, 30, 33),
        indication(13, 30, 34),
        indication(14, 40, 42),
      ],
      [{ molecule_chembl_id: 'CHEMBL33', pref_name: 'DIFFERENT FORM', max_phase: '2.0' }],
    );
    const service = new ChemblService({ ...config, maxPageSize: 2 });
    const pages = await allPages(service, {
      targetChemblId: target,
      indication: 'D015464',
      maxPhaseMin: 4,
      limit: 1,
    });
    expect(pages[0]).toMatchObject({ items: [], nextCursor: expect.any(String), totalCount: null });
    expect(
      pages.flatMap((p) =>
        p.items.map((row) => [row.mechanism?.mec_id, row.indication?.drugind_id]),
      ),
    ).toEqual([
      [3, 12],
      [4, 12],
      [3, 13],
      [4, 13],
    ]);
    expect(pages[1]?.items[0]).toMatchObject({
      parent_molecule_chembl_id: 'CHEMBL30',
      mechanism: { molecule_chembl_id: 'CHEMBL31' },
      indication: {
        molecule_chembl_id: 'CHEMBL33',
        max_phase_for_ind: 4,
        pref_name: 'DIFFERENT FORM',
        molecule_max_phase: 2,
      },
    });
    expect(calls[1]?.searchParams.get('parent_molecule_chembl_id__in')).toBe('CHEMBL10,CHEMBL20');
    expect(calls[1]?.searchParams.get('max_phase_for_ind__gte')).toBe('4');
    expect(calls[3]?.searchParams.get('parent_molecule_chembl_id__in')).toBe('CHEMBL30');
  });

  it('sends a lone target as target_chembl_id and keys its cursor on that ID', async () => {
    const calls = fakeUpstream([mechanism(1, 10, 11), mechanism(2, 20, 21)], []);
    const page = await new ChemblService(config).searchDrugs(
      { targetChemblId: target, maxPhaseMin: 4, limit: 1 },
      ctx,
    );
    // The request and cursor a 0.7.0 call sends for these filters, byte for byte.
    expect(calls[0]?.search).toBe(
      '?target_chembl_id=CHEMBL1862&max_phase__gte=4&limit=1&offset=0&order_by=mec_id&only=molecule_chembl_id%2Cparent_molecule_chembl_id%2Cmec_id%2Ctarget_chembl_id%2Caction_type%2Cmechanism_of_action%2Cmax_phase',
    );
    expect(page.nextCursor).toBe(
      'eyJvZmZzZXQiOjEsImxpbWl0IjoxLCJxdWVyeSI6IltcImNoZW1ibF9zZWFyY2hfZHJ1Z3NcIixcIkNIRU1CTDE4NjJcIixudWxsLDQsMjVdIn0',
    );
  });

  it('ends a joined walk with an empty page and no cursor when its last window holds no pair', async () => {
    fakeUpstream(
      [mechanism(1, 10, 11), mechanism(2, 20, 21), mechanism(3, 30, 31)],
      [indication(5, 10, 12)],
    );
    const pages = await allPages(new ChemblService({ ...config, maxPageSize: 2 }), {
      targetChemblId: target,
      indication: 'D015464',
      limit: 5,
    });
    expect(pages.map((page) => page.items.map((row) => row.mechanism?.mec_id))).toEqual([[1], []]);
    expect(pages.map((page) => page.nextCursor === null)).toEqual([false, true]);
  });

  it.each([
    ['MONDO_0004979', 'MONDO:0004979'],
    ['efo_0000270', 'efo:0000270'],
    ['Orphanet_558', 'Orphanet:558'],
    ['covid_19', 'covid:19'],
  ])('routes the underscore-form ontology ID %s to the efo_id lookup as %s', async (query, id) => {
    const calls = fakeUpstream([], []);
    await new ChemblService(config).searchDrugs({ indication: query, limit: 5 }, ctx);
    expect(calls.map((call) => call.searchParams.get('efo_id__iexact'))).toEqual([id]);
  });

  it.each(['hepatitis_c_1', '_0004979', 'type 2_3', 'MONDO_0004979a'])(
    'keeps %s, which is no underscore-form ontology ID, on the title search',
    async (query) => {
      const calls = fakeUpstream([], []);
      await new ChemblService(config).searchDrugs({ indication: query, limit: 5 }, ctx);
      expect(
        calls.map(({ searchParams }) => [
          searchParams.get('mesh_heading__icontains'),
          searchParams.get('efo_term__icontains'),
        ]),
      ).toEqual([
        [query, null],
        [null, query],
      ]);
    },
  );

  it.each(['MESH:D002289', 'mesh_d002289', 'MESH_D002289', 'Mesh:d002289', 'D002289'])(
    'routes the MeSH ID %s to the mesh_id lookup as the bare ID',
    async (query) => {
      const calls = fakeUpstream([], []);
      await new ChemblService(config).searchDrugs({ indication: query, limit: 5 }, ctx);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.searchParams.get('mesh_id__iexact')).toBe(query.slice(-7));
      expect(calls[0]?.searchParams.has('efo_id__iexact')).toBe(false);
    },
  );

  it.each(['MESH:xyz', 'MESH:D12', 'MESH_', 'MESH:D002289x'])(
    'keeps %s, which holds no MeSH ID, on the title search as typed',
    async (query) => {
      const calls = fakeUpstream([], []);
      await new ChemblService(config).searchDrugs({ indication: query, limit: 5 }, ctx);
      expect(
        calls.map(({ searchParams }) => [
          searchParams.get('mesh_heading__icontains'),
          searchParams.get('efo_term__icontains'),
        ]),
      ).toEqual([
        [query, null],
        [null, query],
      ]);
    },
  );

  it.each([
    ['non\u2010small cell lung', 'non-small cell lung'],
    ['non\u2011small cell lung', 'non-small cell lung'],
    ['non\u2012small cell lung', 'non-small cell lung'],
    ['non\u2013small cell lung', 'non-small cell lung'],
    ['non\u2014small cell lung', 'non-small cell lung'],
    ['non\u2015small cell lung', 'non-small cell lung'],
    ['non\u2212small cell lung', 'non-small cell lung'],
    ['non-small\u00A0cell lung', 'non-small cell lung'],
    ['non-small\u2009cell\u3000lung', 'non-small cell lung'],
    ['Crohn\u2019s disease', "Crohn's disease"],
    ['Crohn\u2018s disease', "Crohn's disease"],
    ['\u201Cmilk\u201D allergy', '"milk" allergy'],
  ])('searches the title of %j as its ASCII form %j', async (query, ascii) => {
    const calls = fakeUpstream([], []);
    await new ChemblService(config).searchDrugs({ indication: query, limit: 5 }, ctx);
    expect(
      calls.map(({ searchParams }) => [
        searchParams.get('mesh_heading__icontains'),
        searchParams.get('efo_term__icontains'),
      ]),
    ).toEqual([
      [ascii, null],
      [null, ascii],
    ]);
  });

  it('sends an ASCII indication unchanged and finds the rows its Unicode twin finds', async () => {
    const rows = [indication(5, 10, 11, { efo_term: 'non-small cell lung carcinoma' })];
    const search = async (query: string) => {
      const calls = fakeUpstream([], rows);
      const result = await new ChemblService(config).searchDrugs(
        { indication: query, limit: 5 },
        ctx,
      );
      return {
        calls: calls.map((call) => call.search),
        ids: result.items.map((i) => i.indication?.drugind_id),
      };
    };
    const ascii = await search('non-small cell lung');
    const unicode = await search('non\u2013small\u00A0cell lung');
    expect(ascii.ids).toEqual([5]);
    expect(unicode).toEqual(ascii);
    expect(ascii.calls.join('\n')).toContain('mesh_heading__icontains=non-small+cell+lung&');
    expect(ascii.calls.join('\n')).toContain('efo_term__icontains=non-small+cell+lung&');
  });

  it('redeems a cursor minted from an unnormalized indication, keyed on the text as sent', async () => {
    const raw = 'non\u2013small cell lung';
    const rows = [
      indication(5, 10, 11, { efo_term: 'non-small cell lung carcinoma' }),
      indication(8, 20, 21, { efo_term: 'non-small cell lung cancer' }),
    ];
    fakeUpstream([], rows);
    const service = new ChemblService(config);
    const first = await service.searchDrugs({ indication: raw, limit: 1 }, ctx);
    const { query } = JSON.parse(Buffer.from(first.nextCursor ?? '', 'base64url').toString()) as {
      query: string;
    };
    expect(JSON.parse(query)[2]).toBe(raw);
    const second = await service.searchDrugs(
      { indication: raw, limit: 1, cursor: first.nextCursor ?? undefined },
      ctx,
    );
    expect(second.items.map((row) => row.indication?.drugind_id)).toEqual([8]);
  });

  it('searches target and target list as one set of distinct IDs in one __in request', async () => {
    const complex = 'CHEMBL2093872';
    const calls = fakeUpstream(
      [
        mechanism(1, 10, 11, 4, complex),
        mechanism(2, 20, 21, 4, 'CHEMBL1962'),
        mechanism(3, 30, 31),
      ],
      [],
    );
    const result = await new ChemblService(config).searchDrugs(
      { targetChemblId: 'CHEMBL1962', targetChemblIds: [complex, 'CHEMBL1962', complex], limit: 5 },
      ctx,
    );
    expect(calls[0]?.searchParams.get('target_chembl_id__in')).toBe(`CHEMBL1962,${complex}`);
    expect(calls[0]?.searchParams.has('target_chembl_id')).toBe(false);
    expect(result.items.map((row) => row.mechanism?.mec_id)).toEqual([1, 2]);
    expect(result.totalCount).toBe(2);
    expect(result).not.toHaveProperty('deferredTargetIds');
  });

  it('sends one distinct target from either input as the lone-target request and cursor', async () => {
    const service = new ChemblService(config);
    const results = [];
    const searches = [];
    for (const targets of [
      { targetChemblId: target },
      { targetChemblIds: [target] },
      { targetChemblId: target, targetChemblIds: [target, target] },
    ]) {
      const calls = fakeUpstream([mechanism(1, 10, 11), mechanism(2, 20, 21)], []);
      results.push(await service.searchDrugs({ ...targets, maxPhaseMin: 4, limit: 1 }, ctx));
      searches.push(calls[0]?.search);
    }
    expect(new Set(searches).size).toBe(1);
    expect(new Set(results.map((page) => page.nextCursor)).size).toBe(1);
    expect(searches[0]).toContain('target_chembl_id=CHEMBL1862&');
  });

  it('searches the first 100 distinct targets in the order given and defers the rest', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `CHEMBL${index + 1}`);
    const service = new ChemblService(config);
    const calls = fakeUpstream([mechanism(1, 10, 11, 4, 'CHEMBL101')], []);
    const over = await service.searchDrugs(
      { targetChemblId: 'CHEMBL101', targetChemblIds: ids, limit: 5 },
      ctx,
    );
    // CHEMBL101 leads the set, so CHEMBL100, last in the list, is the one deferred.
    expect(calls[0]?.searchParams.get('target_chembl_id__in')?.split(',')).toEqual([
      'CHEMBL101',
      ...ids.slice(0, 99),
    ]);
    expect(over.deferredTargetIds).toEqual(['CHEMBL100']);
    expect(over.items.map((row) => row.mechanism?.target_chembl_id)).toEqual(['CHEMBL101']);

    fakeUpstream([], []);
    const atCap = await service.searchDrugs({ targetChemblIds: ids.slice(0, 100), limit: 5 }, ctx);
    expect(atCap).not.toHaveProperty('deferredTargetIds');
  });

  it('binds a target-set cursor to the sorted set: a reordered set continues, another set fails, and the size holds', async () => {
    const [a, b, c] = ['CHEMBL1862', 'CHEMBL2093872', 'CHEMBL1962'];
    const service = new ChemblService(config);
    fakeUpstream(
      [mechanism(1, 10, 11, 4, a), mechanism(2, 20, 21, 4, b), mechanism(3, 30, 31, 4, c)],
      [],
    );
    const first = await service.searchDrugs({ targetChemblIds: [a, b, c], limit: 1 }, ctx);
    const cursor = first.nextCursor ?? undefined;
    const { query } = JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString()) as {
      query: string;
    };
    expect(JSON.parse(query)[1]).toMatch(/^sha256:[0-9a-f]{64}$/);

    const reordered = await service.searchDrugs(
      { targetChemblId: c, targetChemblIds: [a, b], limit: 1, cursor },
      ctx,
    );
    expect(reordered.items.map((row) => row.mechanism?.mec_id)).toEqual([2]);
    await expect(
      service.searchDrugs({ targetChemblIds: [a, b], limit: 1, cursor }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });

    const many = Array.from({ length: 100 }, (_, index) => `CHEMBL${1_000_000 + index}`);
    fakeUpstream(
      [mechanism(1, 10, 11, 4, 'CHEMBL1000000'), mechanism(2, 20, 21, 4, 'CHEMBL1000099')],
      [],
    );
    const wide = await service.searchDrugs({ targetChemblIds: many, limit: 1 }, ctx);
    expect(wide.nextCursor?.length).toBe(cursor?.length);
  });

  it('pairs each mechanism of a target set once when its targets interleave across join windows', async () => {
    const [a, b] = [target, 'CHEMBL2093872'];
    const calls = fakeUpstream(
      [
        mechanism(1, 10, 11, 4, a),
        mechanism(2, 20, 21, 4, b),
        mechanism(3, 10, 12, 4, b),
        mechanism(4, 30, 31, 4, 'CHEMBL999'),
        mechanism(5, 30, 32, 4, a),
        mechanism(6, 20, 22, 4, a),
      ],
      [indication(11, 10, 13), indication(12, 20, 23), indication(13, 30, 33)],
    );
    const pages = await allPages(new ChemblService({ ...config, maxPageSize: 2 }), {
      targetChemblIds: [a, b],
      indication: 'D015464',
      limit: 1,
    });
    const pairs = pages.flatMap((page) =>
      page.items.map((row) => [row.mechanism?.mec_id, row.indication?.drugind_id]),
    );
    expect(pairs.toSorted((x, y) => Number(x[0]) - Number(y[0]))).toEqual([
      [1, 11],
      [2, 12],
      [3, 11],
      [5, 13],
      [6, 12],
    ]);
    const windows = calls.filter((call) => call.pathname.endsWith('/mechanism.json'));
    expect(windows.map((call) => call.searchParams.get('target_chembl_id__in'))).toEqual(
      windows.map(() => `${a},${b}`),
    );
  });

  it('accepts a target list alone and rejects a search with no target and no indication', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblIds: [], limit: 1 }, ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(fetchMock).not.toHaveBeenCalled();
    fakeUpstream([mechanism(1, 10, 11)], []);
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblIds: [target], limit: 1 }, ctx),
    ).resolves.toMatchObject({ items: [{ mechanism: { mec_id: 1 } }] });
  });

  it('honors an offset past the end and rejects a cursor used with changed filters', async () => {
    const calls = fakeUpstream([mechanism(1, 10, 11), mechanism(2, 20, 21)], []);
    const service = new ChemblService(config);
    const first = await service.searchDrugs({ targetChemblId: target, limit: 1 }, ctx);
    expect(first.nextCursor).toBeTruthy();
    const cursor = first.nextCursor ?? undefined;
    await expect(
      service.searchDrugs({ targetChemblId: target, maxPhaseMin: 4, limit: 1, cursor }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    await expect(
      service.searchDrugs({ targetChemblId: target, limit: 1, cursor: 'bad-cursor' }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    expect(calls).toHaveLength(2);

    fakeUpstream([], []);
    await expect(
      service.searchDrugs({ targetChemblId: target, limit: 1, cursor }, ctx),
    ).resolves.toEqual({
      items: [],
      nextCursor: null,
      totalCount: 0,
    });
  });

  it('carries excess source rows to a subsequent page at the 100-row limit', async () => {
    const calls = fakeUpstream(
      Array.from({ length: 101 }, (_, index) => mechanism(index + 1, index + 1, index + 1)),
      [],
    );
    const pages = await allPages(new ChemblService(config), { targetChemblId: target, limit: 100 });
    expect(pages.map((page) => page.items.length)).toEqual([100, 1]);
    expect(pages[0]?.totalCount).toBe(101);
    expect(pages[1]?.items[0]?.mechanism?.mec_id).toBe(101);
    expect(calls.map((url) => url.searchParams.get('limit'))).toEqual(['100', '100', '100', '1']);
  });

  it('fails a stalled upstream page even if its metadata reports matches', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ mechanisms: [], page_meta: { total_count: 10 } }),
    );
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblId: target, limit: 10 }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable' },
    });
  });

  it('treats a rejected lookup of returned molecule IDs as an upstream failure', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      return url.pathname.endsWith('mechanism.json')
        ? Response.json({ mechanisms: [mechanism(1, 10, 11)], page_meta: { total_count: 1 } })
        : new Response(null, { status: 422 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblId: target, limit: 2 }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable' },
    });
    expect(new URL(fetchMock.mock.calls[1]![0]).pathname).toMatch(/\/molecule\.json$/);
  });

  it('fails the two-arm search when the disease lookup fails instead of declaring an empty join', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      return url.pathname.endsWith('mechanism.json')
        ? Response.json({ mechanisms: [mechanism(1, 10, 11)], page_meta: { total_count: 1 } })
        : new Response('private upstream diagnostics', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs(
        { targetChemblId: target, indication: 'D015464', limit: 1 },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not refresh the deadline between matching and enrichment', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const fetchMock = vi.fn(async () => {
      now.mockReturnValue(CALL_DEADLINE_MS + 1);
      return Response.json({ mechanisms: [mechanism(1, 10, 11)], page_meta: { total_count: 1 } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblId: target, limit: 1 }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces rate limits without waiting past the deadline or leaking the upstream body', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('private diagnostics', { status: 429, headers: { 'Retry-After': '60' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs({ targetChemblId: target, limit: 1 }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates caller cancellation without reporting an empty match', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Request cancelled', 'AbortError');
    controller.abort(reason);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      new ChemblService(config).searchDrugs(
        { targetChemblId: target, limit: 1 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
