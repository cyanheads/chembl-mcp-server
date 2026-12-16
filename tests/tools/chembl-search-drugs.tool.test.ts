/**
 * @fileoverview Reverse drug-search request validation, evidence rendering and continuation.
 * @module tests/tools/chembl-search-drugs.tool
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblSearchDrugs } from '@/mcp-server/tools/definitions/chembl-search-drugs.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { parseMarkdown } from '../_commonmark.js';

beforeAll(() => initChemblService(getServerConfig()));
afterEach(() => vi.unstubAllGlobals());

type Row = Record<string, string | number>;
const mechanism = (mecId: number, parent: number, target = 'CHEMBL1862'): Row => ({
  mec_id: mecId,
  parent_molecule_chembl_id: `CHEMBL${parent}`,
  molecule_chembl_id: `CHEMBL${parent}`,
  target_chembl_id: target,
  max_phase: 4,
});
const indication = (drugindId: number, parent: number, efoId = 'EFO:0000270'): Row => ({
  drugind_id: drugindId,
  parent_molecule_chembl_id: `CHEMBL${parent}`,
  molecule_chembl_id: `CHEMBL${parent}`,
  efo_id: efoId,
  max_phase_for_ind: 4,
});

/**
 * ChEMBL's three list endpoints as the drug search reads them, filtering on the
 * target, window, family, and ontology-ID params it sends. Title and phase
 * filters are not modeled: fixtures that send them hold no rows they would drop.
 */
function fakeUpstream(mechanisms: Row[], indications: Row[] = []) {
  const calls: URL[] = [];
  vi.stubGlobal('fetch', (input: string | URL) => {
    const url = new URL(input);
    calls.push(url);
    const param = (key: string) => url.searchParams.get(key);
    const inList = (key: string, value: unknown) =>
      param(key) === null || param(key)?.split(',').includes(String(value));
    const page = (rows: Row[]) => {
      const offset = Number(param('offset') ?? 0);
      return rows.slice(offset, offset + Number(param('limit')));
    };
    if (url.pathname.endsWith('/molecule.json')) return Response.json({ molecules: [] });
    if (url.pathname.endsWith('/mechanism.json')) {
      const rows = mechanisms.filter(
        (row) =>
          inList('target_chembl_id', row.target_chembl_id) &&
          inList('target_chembl_id__in', row.target_chembl_id) &&
          Number(row.mec_id) > Number(param('mec_id__gt') ?? 0),
      );
      return Response.json({ mechanisms: page(rows), page_meta: { total_count: rows.length } });
    }
    const rows = indications.filter(
      (row) =>
        inList('parent_molecule_chembl_id__in', row.parent_molecule_chembl_id) &&
        inList('efo_id__iexact', row.efo_id) &&
        Number(row.drugind_id) > Number(param('drugind_id__gt') ?? 0),
    );
    return Response.json({ drug_indications: page(rows), page_meta: { total_count: rows.length } });
  });
  return calls;
}

type Result = Awaited<ReturnType<typeof runToolContract>>;
const structured = (result: Result) =>
  result.structuredContent as { nextCursor?: string; notice?: string };
const textOf = (result: Result) =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');

const BASE_NOTICE =
  'No matching records on this page. Check the target or disease identifier or broaden the filters.';
const ONTOLOGY_HINT =
  "ChEMBL's efo_id holds IDs from several ontologies (EFO, MONDO, HP, Orphanet and others), so a disease can be recorded under a different ID than the one searched: search indication by the disease name, which matches MeSH headings and recorded ontology terms.";
const COMPLETE = 'No further matches. The search is complete.';
const CONTINUE = 'No matches in this window. Continue with nextCursor.';

describe('chembl_search_drugs', () => {
  it.each([
    [{}, 'missing_filter'],
    [{ target_chembl_id: ' ', indication: '\t' }, 'missing_filter'],
    [{ target_chembl_ids: [] as string[] }, 'missing_filter'],
    [
      { target_chembl_id: '', target_chembl_ids: [] as string[], indication: ' ' },
      'missing_filter',
    ],
    [{ target_chembl_id: 'ABL1' }, 'invalid_arguments'],
    [{ target_chembl_ids: ['CHEMBL1862', 'ABL1'] as string[] }, 'invalid_arguments'],
    [{ indication: 'pain', max_phase_min: 5 }, 'invalid_arguments'],
    [{ indication: 'pain', cursor: 'garbled' }, 'invalid_cursor'],
  ] as const)('rejects %j before querying ChEMBL', async (args, reason) => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const result = await runToolContract(chemblSearchDrugs, args);
    expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.any(String) });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('returns the recorded mechanism and looked-up form separately on both surfaces', async () => {
    const seen: URL[] = [];
    vi.stubGlobal('fetch', (input: string | URL) => {
      const url = new URL(input);
      seen.push(url);
      if (url.pathname.endsWith('/mechanism.json'))
        return Response.json({
          mechanisms: [
            {
              mec_id: 300,
              parent_molecule_chembl_id: 'CHEMBL941',
              molecule_chembl_id: 'CHEMBL1642',
              target_chembl_id: 'CHEMBL1862',
              action_type: 'INHIBITOR',
              mechanism_of_action: 'ABL1 inhibition',
              max_phase: '4.0',
            },
          ],
          page_meta: { total_count: 1 },
        });
      if (url.pathname.endsWith('/molecule.json'))
        return Response.json({
          molecules: [
            { molecule_chembl_id: 'CHEMBL1642', pref_name: 'IMATINIB MESYLATE', max_phase: '4.0' },
          ],
          page_meta: { total_count: 1 },
        });
      throw Error(`Unexpected request to ${url.pathname}`);
    });
    const result = await runToolContract(chemblSearchDrugs, {
      target_chembl_id: ' chembl1862 ',
      max_phase_min: 4,
      limit: 101,
    });
    expect(result.structuredContent).toMatchObject({
      matches: [
        {
          parent_molecule_chembl_id: 'CHEMBL941',
          indication: null,
          mechanism: {
            mec_id: 300,
            molecule_chembl_id: 'CHEMBL1642',
            pref_name: 'IMATINIB MESYLATE',
            max_phase: 4,
            molecule_max_phase: 4,
            mechanism_of_action: 'ABL1 inhibition',
          },
        },
      ],
      totalCount: 1,
      notice: expect.stringContaining('100'),
    });
    expect(result.structuredContent).not.toHaveProperty('nextCursor');
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    for (const value of [
      '300',
      'CHEMBL941',
      'CHEMBL1642',
      'CHEMBL1862',
      'IMATINIB MESYLATE',
      'INHIBITOR',
      'ABL1 inhibition',
      'molecule phase 4',
      'mechanism phase 4',
      '100',
    ])
      expect(text).toContain(value);
    expect(seen[0]?.searchParams.get('target_chembl_id')).toBe('CHEMBL1862');
    expect(seen[0]?.searchParams.get('max_phase__gte')).toBe('4');
  });

  it('keeps the source indication phase distinct from a missing molecule phase', async () => {
    vi.stubGlobal('fetch', (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/molecule.json'))
        return Response.json({ molecules: [], page_meta: { total_count: 0 } });
      expect(url.searchParams.get('mesh_id__iexact')?.toUpperCase()).toBe('D015464');
      return Response.json({
        drug_indications: [
          {
            drugind_id: 223,
            parent_molecule_chembl_id: 'CHEMBL941',
            molecule_chembl_id: 'CHEMBL1642',
            mesh_id: 'D015464',
            mesh_heading: 'Leukemia',
            efo_id: 'EFO:0000339',
            efo_term: 'CML',
            max_phase_for_ind: 3,
          },
        ],
        page_meta: { total_count: 1 },
      });
    });
    const result = await runToolContract(chemblSearchDrugs, { indication: ' D015464 ' });
    expect(result.structuredContent).toMatchObject({
      matches: [
        {
          mechanism: null,
          indication: { pref_name: null, molecule_max_phase: null, max_phase_for_ind: 3 },
        },
      ],
    });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    for (const value of [
      '223',
      'CHEMBL1642',
      'CHEMBL941',
      'D015464',
      'Leukemia',
      'EFO:0000339',
      'CML',
      'indication phase 3',
      'molecule phase —',
    ])
      expect(text).toContain(value);
  });

  it('distinguishes a finished empty page and returns recovery guidance on both surfaces', async () => {
    vi.stubGlobal('fetch', () => Response.json({ mechanisms: [], page_meta: { total_count: 0 } }));
    const result = await runToolContract(chemblSearchDrugs, { target_chembl_id: 'CHEMBL999999' });
    expect(result.structuredContent).toMatchObject({
      matches: [],
      totalCount: 0,
      notice: expect.stringContaining('Check the target ID.'),
    });
    expect(result.structuredContent).not.toHaveProperty('nextCursor');
    expect(result.content).toContainEqual({
      type: 'text',
      text: expect.stringContaining('Check the target ID.'),
    });
  });

  const CONTAINING_TARGETS =
    "ChEMBL can file a drug's mechanism on a protein complex or family that contains the protein rather than its single-protein target: list those targets with chembl_search_targets by the protein's UniProt accession and pass their IDs in target_chembl_ids.";

  it.each([
    [
      { target_chembl_id: 'CHEMBL1962', max_phase_min: 4 },
      `No mechanism is recorded on CHEMBL1962 at phase 4 or higher. Check the target ID or lower max_phase_min. ${CONTAINING_TARGETS}`,
    ],
    [
      { target_chembl_ids: ['chembl1962 ', 'CHEMBL1962'] },
      `No mechanism is recorded on CHEMBL1962. Check the target ID. ${CONTAINING_TARGETS}`,
    ],
    [
      { target_chembl_id: 'CHEMBL1962', target_chembl_ids: ['CHEMBL999999'], max_phase_min: 4 },
      'No mechanism is recorded on any of the 2 targets searched at phase 4 or higher. Check the target IDs or lower max_phase_min.',
    ],
    [
      { target_chembl_ids: ['CHEMBL1962', 'CHEMBL999999'] },
      'No mechanism is recorded on any of the 2 targets searched. Check the target IDs.',
    ],
    // -1 is the schema minimum: the floor names no phase, and there is no lower one to try.
    [
      { target_chembl_id: 'CHEMBL1962', max_phase_min: -1 },
      `No mechanism is recorded on CHEMBL1962. Check the target ID. ${CONTAINING_TARGETS}`,
    ],
    [
      { target_chembl_ids: ['CHEMBL1962', 'CHEMBL999999'], max_phase_min: -1 },
      'No mechanism is recorded on any of the 2 targets searched. Check the target IDs.',
    ],
    // A floor of 0 sits above the minimum, so it keeps both clauses.
    [
      { target_chembl_id: 'CHEMBL1962', max_phase_min: 0 },
      `No mechanism is recorded on CHEMBL1962 at phase 0 or higher. Check the target ID or lower max_phase_min. ${CONTAINING_TARGETS}`,
    ],
    [
      { target_chembl_ids: ['CHEMBL1962', 'CHEMBL999999'], max_phase_min: 0 },
      'No mechanism is recorded on any of the 2 targets searched at phase 0 or higher. Check the target IDs or lower max_phase_min.',
    ],
  ])('reports an empty target-only first page for %j', async (args, notice) => {
    fakeUpstream([mechanism(1, 1, 'CHEMBL2093872')]);
    const result = await runToolContract(chemblSearchDrugs, args);
    expect(result.structuredContent).toMatchObject({ matches: [], totalCount: 0, notice });
    expect(textOf(result)).toContain(notice);
  });

  it('searches target_chembl_id and target_chembl_ids as one set, one ID as target_chembl_id', async () => {
    const union = fakeUpstream([]);
    await runToolContract(chemblSearchDrugs, {
      target_chembl_id: 'CHEMBL1962',
      target_chembl_ids: ['chembl2093872 ', 'CHEMBL2093872'],
    });
    expect(union[0]?.searchParams.get('target_chembl_id__in')).toBe('CHEMBL1962,CHEMBL2093872');
    expect(union[0]?.searchParams.has('target_chembl_id')).toBe(false);

    const requests = [];
    for (const args of [
      { target_chembl_id: 'CHEMBL1862' },
      { target_chembl_ids: ['CHEMBL1862'] },
      { target_chembl_id: 'CHEMBL1862', target_chembl_ids: [] },
    ]) {
      const calls = fakeUpstream([]);
      await runToolContract(chemblSearchDrugs, args);
      requests.push(calls.map((call) => call.search));
    }
    const lone = fakeUpstream([]);
    // @ts-expect-error Model-written wire arguments precede representation repair.
    await runToolContract(chemblSearchDrugs, { target_chembl_ids: 'CHEMBL1862' });
    requests.push(lone.map((call) => call.search));
    expect(requests).toEqual(
      Array(4).fill([
        '?target_chembl_id=CHEMBL1862&limit=25&offset=0&order_by=mec_id&only=molecule_chembl_id%2Cparent_molecule_chembl_id%2Cmec_id%2Ctarget_chembl_id%2Caction_type%2Cmechanism_of_action%2Cmax_phase',
      ]),
    );
  });

  it('searches the first 100 distinct targets and returns the rest in deferred_target_ids on both surfaces', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `CHEMBL${index + 1}`);
    const calls = fakeUpstream([]);
    const result = await runToolContract(chemblSearchDrugs, { target_chembl_ids: ids, limit: 101 });
    expect(calls[0]?.searchParams.get('target_chembl_id__in')).toBe(ids.slice(0, 100).join(','));
    expect(result.structuredContent).toMatchObject({
      matches: [],
      deferred_target_ids: ['CHEMBL101'],
      notice:
        'limit 101 is above the maximum of 100, so 100 was applied. Not searched: 1 target ID past the first 100 distinct (deferred_target_ids). Pass them as target_chembl_ids in another call. No mechanism is recorded on any of the 100 targets searched. Check the target IDs.',
    });
    expect(textOf(result)).toContain('Deferred target IDs: CHEMBL101');
    expect(textOf(result)).toContain('Not searched: 1 target ID past the first 100 distinct');

    fakeUpstream([]);
    const atCap = await runToolContract(chemblSearchDrugs, {
      target_chembl_ids: ids.slice(0, 100),
    });
    expect(atCap.structuredContent).not.toHaveProperty('deferred_target_ids');
    expect(structured(atCap).notice).toBe(
      'No mechanism is recorded on any of the 100 targets searched. Check the target IDs.',
    );
    expect(textOf(atCap)).not.toContain('Deferred');
  });

  it('returns the deferred targets beside matches on a page that has them', async () => {
    const ids = Array.from({ length: 102 }, (_, index) => `CHEMBL${index + 1}`);
    fakeUpstream([mechanism(1, 7, 'CHEMBL2')]);
    const result = await runToolContract(chemblSearchDrugs, {
      target_chembl_id: 'CHEMBL2',
      target_chembl_ids: ids,
    });
    expect(result.structuredContent).toMatchObject({
      matches: [{ mechanism: { mec_id: 1, target_chembl_id: 'CHEMBL2' } }],
      deferred_target_ids: ['CHEMBL101', 'CHEMBL102'],
      notice:
        'Not searched: 2 target IDs past the first 100 distinct (deferred_target_ids). Pass them as target_chembl_ids in another call.',
    });
    expect(textOf(result)).toContain('Deferred target IDs: CHEMBL101, CHEMBL102');
  });

  it('says a walk is complete when a cursor page ends it empty: a joined last window with no pair, and an offset past the end', async () => {
    // 26 mechanisms make two 25-mechanism windows; only the first window's family has the indication.
    fakeUpstream(
      Array.from({ length: 26 }, (_, index) => mechanism(index + 1, index + 1)),
      [indication(7, 1)],
    );
    const search = { target_chembl_id: 'CHEMBL1862', indication: 'EFO:0000270' };
    const first = await runToolContract(chemblSearchDrugs, search);
    expect(first.structuredContent).toMatchObject({
      matches: [{ parent_molecule_chembl_id: 'CHEMBL1' }],
      nextCursor: expect.any(String),
    });
    expect(first.structuredContent).not.toHaveProperty('notice');
    const last = await runToolContract(chemblSearchDrugs, {
      ...search,
      cursor: structured(first).nextCursor,
    });
    expect(last.structuredContent).toMatchObject({ matches: [], notice: COMPLETE });
    expect(last.structuredContent).not.toHaveProperty('nextCursor');
    expect(textOf(last)).toContain(COMPLETE);

    fakeUpstream([mechanism(1, 1), mechanism(2, 2)]);
    const page = await runToolContract(chemblSearchDrugs, {
      target_chembl_id: 'CHEMBL1862',
      limit: 1,
    });
    fakeUpstream([]);
    const past = await runToolContract(chemblSearchDrugs, {
      target_chembl_id: 'CHEMBL1862',
      limit: 1,
      cursor: structured(page).nextCursor,
    });
    expect(past.structuredContent).toMatchObject({ matches: [], totalCount: 0, notice: COMPLETE });
    expect(textOf(past)).toContain(COMPLETE);
  });

  it('keeps the continue notice on an empty window that a cursor continues, first page or not', async () => {
    // 51 mechanisms make three windows; only the third window's family has the indication.
    fakeUpstream(
      Array.from({ length: 51 }, (_, index) => mechanism(index + 1, index + 1)),
      [indication(7, 51)],
    );
    const search = { target_chembl_id: 'CHEMBL1862', indication: 'EFO:0000270' };
    const first = await runToolContract(chemblSearchDrugs, search);
    const second = await runToolContract(chemblSearchDrugs, {
      ...search,
      cursor: structured(first).nextCursor,
    });
    for (const page of [first, second]) {
      expect(page.structuredContent).toMatchObject({
        matches: [],
        nextCursor: expect.any(String),
        notice: CONTINUE,
      });
    }
  });

  it.each([
    ['EFO:0000270', 'EFO:0000270'],
    ['a lowercase ontology ID', 'efo:0000270'],
  ])(
    'adds the efo_id hint as it was to an empty indication-only search by %s, on both surfaces',
    async (_label, query) => {
      const calls = fakeUpstream([], []);
      const result = await runToolContract(chemblSearchDrugs, { indication: query });
      expect(calls[0]?.searchParams.get('efo_id__iexact')).toBe(query);
      const notice = `${BASE_NOTICE} ${ONTOLOGY_HINT}`;
      expect(result.structuredContent).toMatchObject({ matches: [], totalCount: 0, notice });
      expect(textOf(result).split('\n')).toContain(`> ${notice}`);
    },
  );

  /**
   * A query in the underscore form is sent as the ontology ID it rewrites to, so
   * a name that has that form (covid_19, type_2) misses as an ID; the notice says
   * what it was read as, between the base notice and the hint.
   */
  it.each([
    [' EFO_0000270 ', 'EFO_0000270', 'EFO:0000270'],
    ['covid_19', 'covid_19', 'covid:19'],
    ['type_2', 'type_2', 'type:2'],
  ])('names the ontology ID it read %j as, on both surfaces', async (query, sent, readAs) => {
    const calls = fakeUpstream([], []);
    const result = await runToolContract(chemblSearchDrugs, { indication: query });
    expect(calls[0]?.searchParams.get('efo_id__iexact')).toBe(readAs);
    const notice = `${BASE_NOTICE} "${sent}" was read as the ontology ID ${readAs}. ${ONTOLOGY_HINT}`;
    expect(result.structuredContent).toMatchObject({ matches: [], totalCount: 0, notice });
    const text = textOf(result);
    expect(text.split('\n')).toContain(`> ${notice}`);
    // The quoted text reads back as sent: no emphasis or link forms from it.
    expect(parseMarkdown(text).text).toContain(notice);
  });

  it.each([
    ['a MeSH ID', { indication: 'D999999' }],
    ['a title query', { indication: 'no such disease' }],
    ['a target with a title query', { target_chembl_id: 'CHEMBL999999', indication: 'asthma' }],
    [
      'a target with an ontology ID',
      { target_chembl_id: 'CHEMBL999999', indication: 'EFO:0000270' },
    ],
  ])(
    'keeps the base notice, without the efo_id hint, on an empty first page for %s',
    async (_label, args) => {
      fakeUpstream([], []);
      const result = await runToolContract(chemblSearchDrugs, args);
      expect(structured(result).notice).toBe(BASE_NOTICE);
      expect(textOf(result)).not.toContain('efo_id holds');
    },
  );

  it('says an ontology-ID walk is complete, without the hint, when a cursor page ends it empty', async () => {
    fakeUpstream([], [indication(1, 10), indication(2, 20)]);
    const first = await runToolContract(chemblSearchDrugs, { indication: 'EFO:0000270', limit: 1 });
    fakeUpstream([], []);
    const last = await runToolContract(chemblSearchDrugs, {
      indication: 'EFO:0000270',
      limit: 1,
      cursor: structured(first).nextCursor,
    });
    expect(structured(last).notice).toBe(COMPLETE);
  });

  it('returns rate-limit recovery on both surfaces', async () => {
    vi.stubGlobal(
      'fetch',
      () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    );
    const result = await runToolContract(chemblSearchDrugs, { indication: 'D015464' });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'rate_limited', recovery: { hint: expect.stringContaining('retry') } },
      },
    });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(text).toContain('retry');
  });
});
