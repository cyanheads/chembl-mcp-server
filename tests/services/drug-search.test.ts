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
const mechanism = (id: number, parent: number, form: number, maxPhase: number | null = 4) => ({
  mec_id: id,
  parent_molecule_chembl_id: `CHEMBL${parent}`,
  molecule_chembl_id: `CHEMBL${form}`,
  target_chembl_id: target,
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
