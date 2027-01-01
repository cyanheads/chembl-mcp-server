/**
 * @fileoverview Behavior tests for chembl_get_drug_info: the composed happy path,
 * the degraded path (a research compound with no mechanisms/indications → a
 * notice, not an error), 404 propagation when the molecule itself is missing, and
 * the per-list disclosure contract — a capped list reported as truncated (#6) and
 * a rejected secondary endpoint reported as failed rather than as an authoritative
 * empty list (#11), and the parent-family read (#36: a salt answers with its
 * family, mechanisms and indications naming their forms, an unknown phase
 * yielding to a known one), asserted on both structuredContent and format().
 * @module tests/tools/chembl-get-drug-info.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblGetDrugInfo } from '@/mcp-server/tools/definitions/chembl-get-drug-info.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { markupNodes, parseMarkdown } from '../_commonmark.js';
import {
  ALMITRINE,
  DICYCLOMINE,
  drugFamilyUpstream,
  GEFITINIB,
  IMATINIB,
  OSIMERTINIB,
  RAPACURONIUM,
  ROFECOXIB,
  ROSIGLITAZONE,
  TETRABENAZINE,
} from '../_fake-drug-family-upstream.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

/**
 * Route the stubbed fetch by URL rather than by call order. `mockResolvedValueOnce`
 * queues are scrambled by a retry, and a single shared `Response` has its body
 * consumed by the first read — this hands every call a fresh one. The family read
 * and the warnings list answer empty unless a route names them.
 */
function routeFetch(routes: Array<{ match: string; body: unknown; status?: number }>): void {
  const defaults: typeof routes = [
    { match: '/molecule.json', body: { molecules: [] } },
    { match: '/drug_warning.json', body: { drug_warnings: [], page_meta: { total_count: 0 } } },
  ];
  fetchMock.mockImplementation((input: unknown) => {
    const url = typeof input === 'string' ? input : String((input as Request).url);
    const route = [...routes, ...defaults].find((r) => url.includes(r.match));
    if (!route) return Promise.reject(new Error(`unrouted fetch: ${url}`));
    return Promise.resolve(jsonResponse(route.body, route.status ?? 200));
  });
}

/** N synthetic indication rows, distinct by mesh_heading. */
function indicationRows(n: number): Array<Record<string, string>> {
  return Array.from({ length: n }, (_, i) => ({
    mesh_heading: `Condition ${i}`,
    efo_term: `condition-${i}`,
    max_phase_for_ind: '4',
  }));
}

beforeAll(() => {
  initChemblService(getServerConfig());
});

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

it('omits phase narrowing and reads one unfiltered family indication page by default', async () => {
  fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
  const result = await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL1642' });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    indications_status: 'complete',
    indications_rows_fetched: 5,
    indications_total_count: 4,
  });
  const calls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
  const indicationCalls = calls.filter((url) => url.pathname.endsWith('/drug_indication.json'));
  expect(indicationCalls).toHaveLength(1);
  expect(indicationCalls[0]?.searchParams.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
  expect(indicationCalls[0]?.searchParams.has('max_phase_for_ind__gte')).toBe(false);
  expect(result.structuredContent).not.toHaveProperty('indication_phase_min');
  expect(JSON.stringify(result.content)).not.toContain('indication_phase_min');
});

it('filters indication rows before merging forms and citations and renders the sources', async () => {
  const [low, approved] = IMATINIB.indications;
  const trial = {
    ref_type: 'ClinicalTrials',
    ref_id: 'NCT00000001,NCT00000002',
    ref_url: 'https://clinicaltrials.gov/search?term=NCT00000001,NCT00000002',
  };
  const study = { ...trial, ref_url: 'https://clinicaltrials.gov/study/NCT00000001' };
  const label = {
    ref_type: 'DailyMed',
    ref_id: 'primary',
    ref_url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=primary&view=full',
  };
  fetchMock.mockImplementation(
    drugFamilyUpstream({
      ...IMATINIB,
      mechanisms: [{ ...IMATINIB.mechanisms[0], mechanism_refs: [label] }],
      indications: [
        { ...low, indication_refs: [{ ref_id: 'exclude-low' }] },
        { ...approved, indication_refs: [trial] },
        { ...approved, molecule_chembl_id: null, indication_refs: [trial, study, label] },
      ],
    }),
  );
  const result = await runToolContract(chemblGetDrugInfo, {
    molecule_chembl_id: 'CHEMBL1642',
    indication_phase_min: 4,
  });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    indication_phase_min: 4,
    mechanisms: [{ refs: [label] }],
    indications_status: 'complete',
    indications_total_count: 1,
    indications_rows_fetched: 2,
    indications: [
      {
        max_phase_for_ind: 4,
        forms: [{ molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 }],
        refs: [trial, study, label],
      },
    ],
  });
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  expect(text).toContain('indication_phase_min: 4');
  expect(text).toContain(trial.ref_id);
  expect(text).not.toContain('exclude-low');
  const destinations: string[] = [];
  const walker = new Parser().parse(text).walker();
  for (let event = walker.next(); event; event = walker.next()) {
    if (event.entering && event.node.type === 'link')
      destinations.push(event.node.destination ?? '');
  }
  expect(destinations).toEqual([label.ref_url, trial.ref_url, study.ref_url, label.ref_url]);
});

it.each([
  [-1, 3],
  [0, 2],
  [0.5, 1],
])('uses the exact threshold %s and excludes null phases', async (phase, count) => {
  fetchMock.mockImplementation(
    drugFamilyUpstream({
      ...IMATINIB,
      indications: [null, -1, 0, 0.5].map((max_phase_for_ind, index) => ({
        parent_molecule_chembl_id: 'CHEMBL941',
        mesh_id: `D${index}`,
        max_phase_for_ind,
      })),
    }),
  );
  const result = await runToolContract(chemblGetDrugInfo, {
    molecule_chembl_id: 'CHEMBL941',
    indication_phase_min: phase,
  });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    indication_phase_min: phase,
    indications_total_count: count,
    indications_rows_fetched: count,
  });
  const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
  const indication = urls.find((url) => url.pathname.endsWith('/drug_indication.json'));
  expect(indication?.searchParams.get('max_phase_for_ind__gte')).toBe(String(phase));
  expect(JSON.stringify(result.content)).toContain(`indication_phase_min: ${phase}`);
});

it('explains filtered-empty indications even when mechanisms are empty', async () => {
  fetchMock.mockImplementation(
    drugFamilyUpstream({
      ...IMATINIB,
      mechanisms: [],
      indications: IMATINIB.indications.slice(0, 1),
    }),
  );
  const result = await runToolContract(chemblGetDrugInfo, {
    molecule_chembl_id: 'CHEMBL941',
    indication_phase_min: 4,
  });
  expect(result.structuredContent).toMatchObject({
    indications: [],
    indications_status: 'complete',
    indications_total_count: 0,
    indications_rows_fetched: 0,
    notice: expect.stringContaining('No indications reached phase 4 or higher'),
  });
  const text = JSON.stringify(result.content);
  expect(text).toContain('no indications reached phase 4 or higher');
  expect(text).not.toContain('research compound');
});

it('keeps filtered counts unknown when ChEMBL fails to return indications', async () => {
  const route = drugFamilyUpstream({ ...IMATINIB, mechanisms: [] });
  fetchMock.mockImplementation((url: string) =>
    new URL(url).pathname.endsWith('/drug_indication.json')
      ? Promise.resolve(jsonResponse({}, 400))
      : route(url),
  );
  const result = await runToolContract(chemblGetDrugInfo, {
    molecule_chembl_id: 'CHEMBL941',
    indication_phase_min: 4,
  });
  expect(result.structuredContent).toMatchObject({
    indication_phase_min: 4,
    indications: [],
    indications_status: 'failed',
    indications_failure: 'upstream_error',
    indications_total_count: null,
    indications_rows_fetched: null,
  });
  expect(JSON.stringify(result.content)).toContain('indications_status: failed');
  expect(JSON.stringify(result.content)).not.toContain('no indications reached');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ctx = () => createMockContext({ tenantId: 'default', errors: chemblGetDrugInfo.errors });

describe('chembl_get_drug_info — composition', () => {
  it('joins approval + mechanisms + indications for an approved drug', async () => {
    routeFetch([
      {
        match: '/molecule/',
        body: {
          molecule_chembl_id: 'CHEMBL939',
          pref_name: 'GEFITINIB',
          max_phase: '4',
          first_approval: 2003,
          molecule_hierarchy: { parent_chembl_id: 'CHEMBL939' },
        },
      },
      {
        match: '/mechanism.json?parent_molecule_chembl_id=CHEMBL939&',
        body: {
          mechanisms: [
            {
              target_chembl_id: 'CHEMBL203',
              mechanism_of_action: 'EGFR inhibitor',
              action_type: 'INHIBITOR',
            },
          ],
        },
      },
      {
        match: '/drug_indication.json?parent_molecule_chembl_id=CHEMBL939&',
        body: {
          drug_indications: [
            {
              mesh_heading: 'Carcinoma, Non-Small-Cell Lung',
              efo_term: 'NSCLC',
              max_phase_for_ind: '4',
            },
          ],
        },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL939' }),
      c,
    );
    expect(result).toMatchObject({
      molecule_chembl_id: 'CHEMBL939',
      pref_name: 'GEFITINIB',
      max_phase: 4,
      first_approval: 2003,
    });
    expect(result.mechanisms[0]?.action_type).toBe('INHIBITOR');
    expect(result.indications[0]?.max_phase_for_ind).toBe(4);
    // No page_meta upstream — the total falls back to the rows returned, so both
    // lists are complete and nothing is disclosed.
    expect(result.mechanisms_status).toBe('complete');
    expect(result.indications_status).toBe('complete');
    expect(result.mechanisms_total_count).toBe(1);
    expect(result.indications_total_count).toBe(1);
    // No "research compound" notice when pharmacology exists.
    expect((getEnrichment(c) as { notice?: string }).notice).toBeUndefined();
  });

  it('emits a research-compound notice when no mechanisms or indications exist', async () => {
    routeFetch([
      {
        match: '/molecule/',
        body: {
          molecule_chembl_id: 'CHEMBL999999',
          pref_name: null,
          max_phase: '0',
          first_approval: null,
          molecule_hierarchy: null,
        },
      },
      {
        match: '/mechanism.json?parent_molecule_chembl_id=CHEMBL999999&',
        body: { mechanisms: [], page_meta: { total_count: 0 } },
      },
      {
        match: '/drug_indication.json?parent_molecule_chembl_id=CHEMBL999999&',
        body: { drug_indications: [], page_meta: { total_count: 0 } },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL999999' }),
      c,
    );
    expect(result.mechanisms).toEqual([]);
    expect(result.indications).toEqual([]);
    // Both lists were retrieved successfully and are genuinely empty — the only
    // state in which the research-compound reading is a claim the data supports.
    expect(result.mechanisms_status).toBe('complete');
    expect(result.indications_status).toBe('complete');
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      'No mechanisms or indications recorded for CHEMBL999999 (max_phase 0). It may be a research compound rather than an approved drug — use chembl_get_bioactivities to see what it hits.',
    );
  });

  it('propagates a 404 on the anchor molecule fetch as not_found, requesting neither list', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ error_message: 'not found' }, 404)),
    );
    await expect(
      chemblGetDrugInfo.handler(
        chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL000' }),
        ctx(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty molecule_chembl_id at the schema boundary', () => {
    expect(() => chemblGetDrugInfo.input.parse({ molecule_chembl_id: '' })).toThrow();
  });
});

/** The molecule anchor every partial-result case resolves successfully. */
const APPROVAL = {
  molecule_chembl_id: 'CHEMBL25',
  pref_name: 'ASPIRIN',
  max_phase: '4',
  first_approval: 1950,
  molecule_hierarchy: { parent_chembl_id: 'CHEMBL25' },
};

describe('chembl_get_drug_info — truncation disclosure (#6)', () => {
  it('discloses a capped indication list instead of presenting it as complete', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { mechanisms: [], page_meta: { total_count: 0 } } },
      {
        match: '/drug_indication.json',
        body: { drug_indications: indicationRows(100), page_meta: { total_count: 167 } },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result.indications).toHaveLength(100);
    expect(result.indications_total_count).toBe(167);
    expect(result.indications_status).toBe('truncated');
    // The other list is complete-and-empty, which must not read as truncated.
    expect(result.mechanisms_status).toBe('complete');
    expect(result.mechanisms_total_count).toBe(0);

    // 167 counts indication rows across the family (#36), so the shortfall is a bound.
    const notice = (getEnrichment(c) as { notice?: string }).notice;
    expect(notice).toBe(
      "Only 100 indications were returned — the single-request page cap fetched 100 of the 167 indication rows ChEMBL records for this family, so up to 67 more indications are not reachable through this tool, and each shown indication's max_phase_for_ind and forms are lower bounds: the rows not fetched can raise a phase or add a form.",
    );

    // content[] carries the same disclosure as structuredContent.
    const lines = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text.split('\n');
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 167 | indications_rows_fetched: 100 — showing 100; the page cap fetched 100 of the 167 rows, so up to 67 more were not returned, and the phases and forms shown are lower bounds',
    );
  });

  it('marks a list complete when the upstream total equals the rows returned', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      {
        match: '/mechanism.json',
        body: {
          mechanisms: [{ mechanism_of_action: 'COX inhibitor', action_type: 'INHIBITOR' }],
          page_meta: { total_count: 1 },
        },
      },
      {
        match: '/drug_indication.json',
        body: { drug_indications: indicationRows(3), page_meta: { total_count: 3 } },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result.indications_status).toBe('complete');
    expect(result.indications_total_count).toBe(3);
    expect((getEnrichment(c) as { notice?: string }).notice).toBeUndefined();
  });

  it('preserves nested row nulls inside a truncated list', async () => {
    // Sparse rows nested one level below the truncated array: absence must stay
    // null while the enclosing list still reports itself as truncated.
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { mechanisms: [], page_meta: { total_count: 0 } } },
      {
        match: '/drug_indication.json',
        body: {
          drug_indications: [{ mesh_heading: 'Pain' }, {}],
          page_meta: { total_count: 900 },
        },
      },
    ]);
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      ctx(),
    );
    expect(result.indications_status).toBe('truncated');
    expect(result.indications[0]).toEqual({
      mesh_id: null,
      mesh_heading: 'Pain',
      efo_id: null,
      efo_term: null,
      max_phase_for_ind: null,
      forms: [],
      refs: [],
    });
    expect(result.indications[1]?.mesh_heading).toBeNull();
  });
});

/**
 * A NON-retryable upstream status, so a rejected list reaches its terminal
 * `failed` state on the first attempt — these tests are about the disclosure,
 * not about retry timing. The retryable 5xx path is pinned in
 * `chembl-service-fetch`.
 */
const REJECTED_STATUS = 400;

describe('chembl_get_drug_info — partial-result disclosure (#11)', () => {
  it('discloses the failure when exactly one secondary endpoint fails', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
      {
        match: '/drug_indication.json',
        body: {
          drug_indications: [{ mesh_heading: 'Pain', efo_term: 'pain', max_phase_for_ind: '4' }],
          page_meta: { total_count: 1 },
        },
      },
      // A recorded warning, so the failed list is the only empty one.
      {
        match: '/drug_warning.json',
        body: { drug_warnings: [{ warning_type: 'Withdrawn', warning_country: 'France' }] },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result.mechanisms).toEqual([]);
    expect(result.mechanisms_status).toBe('failed');
    expect(result.mechanisms_total_count).toBeNull();
    // The list that succeeded is unaffected — a partial result, not a failed call.
    expect(result.indications).toHaveLength(1);
    expect(result.indications_status).toBe('complete');

    expect(result.mechanisms_failure).toBe('upstream_error');
    expect(result.indications_failure).toBeNull();

    const notice = (getEnrichment(c) as { notice?: string }).notice;
    expect(notice).toContain('mechanisms');
    expect(notice).not.toContain('indications');
    expect(notice).not.toContain('research compound');
    expect(notice).toBe(
      'Upstream fetch failed for mechanisms — that array is empty because ChEMBL returned an error or could not be reached, not because CHEMBL25 has none recorded. Re-call chembl_get_drug_info to retry.',
    );

    const text = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text;
    expect(text).toContain('mechanisms_status: failed');
    expect(text).toContain('not retrieved');
    expect(text).not.toContain('none recorded');
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        'mechanisms_status: failed | mechanisms_total_count: — | mechanisms_failure: upstream_error',
        '— not retrieved: ChEMBL returned an error or could not be reached, so this list is unknown, not empty. Re-call to retry.',
      ]),
    );
  });

  it('says a list that ran out of time timed out, never that ChEMBL rejected it', async () => {
    /**
     * The anchor and the mechanism list answer; the indication request never does,
     * so it runs out of the call's time budget rather than being turned away.
     */
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const family = drugFamilyUpstream(IMATINIB);
    fetchMock.mockImplementation((input: string, init?: RequestInit) =>
      input.includes('/drug_indication.json')
        ? new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          })
        : family(input),
    );
    const c = ctx();
    let settled: Awaited<ReturnType<typeof chemblGetDrugInfo.handler>> | undefined;
    const pending = Promise.resolve(
      chemblGetDrugInfo.handler(
        chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL941' }),
        c,
      ),
    );
    pending.then((value) => {
      settled = value;
    });
    for (let waited = 0; !settled && waited < 60_000; waited += 250) {
      await vi.advanceTimersByTimeAsync(250);
    }
    const result = settled;
    if (!result) throw new Error('The call did not settle inside 60 s.');

    expect(result.indications_status).toBe('failed');
    expect(result.indications_failure).toBe('timeout');
    expect(result.indications_total_count).toBeNull();
    expect(result.mechanisms_status).toBe('complete');
    expect(result.mechanisms_failure).toBeNull();

    const notice = (getEnrichment(c) as { notice?: string }).notice;
    expect(notice).toBe(
      'Upstream fetch timed out for indications — that array is empty because the request ran out of time before ChEMBL returned it, not because CHEMBL941 has none recorded. Re-call chembl_get_drug_info to retry.',
    );
    expect(notice).not.toContain('rejected');
    const lines = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text.split('\n');
    expect(lines).toEqual(
      expect.arrayContaining([
        'indications_status: failed | indications_total_count: — | indications_rows_fetched: — | indications_failure: timeout',
        '— not retrieved: the request ran out of time before ChEMBL returned the list, so this list is unknown, not empty. Re-call to retry.',
      ]),
    );
  });

  it('names both lists and never blames the molecule when both fail', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
      { match: '/drug_indication.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result.mechanisms_status).toBe('failed');
    expect(result.indications_status).toBe('failed');

    const notice = (getEnrichment(c) as { notice?: string }).notice;
    expect(notice).toContain('mechanisms and indications');
    expect(notice).toContain('CHEMBL25');
    // The pre-fix notice misattributed an upstream failure to the molecule.
    expect(notice).not.toContain('research compound');
    expect(notice).toBe(
      'Upstream fetch failed for mechanisms and indications — those arrays are empty because ChEMBL returned an error or could not be reached, not because CHEMBL25 has none recorded. Re-call chembl_get_drug_info to retry.',
    );
  });

  it('discloses a failed list and a truncated list together in one notice', async () => {
    // Both conditions at once — the single notice writer must carry both, not let
    // one clobber the other.
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
      {
        match: '/drug_indication.json',
        body: { drug_indications: indicationRows(100), page_meta: { total_count: 167 } },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result.mechanisms_status).toBe('failed');
    expect(result.indications_status).toBe('truncated');

    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      "Upstream fetch failed for mechanisms — that array is empty because ChEMBL returned an error or could not be reached, not because CHEMBL25 has none recorded. Re-call chembl_get_drug_info to retry. Only 100 indications were returned — the single-request page cap fetched 100 of the 167 indication rows ChEMBL records for this family, so up to 67 more indications are not reachable through this tool, and each shown indication's max_phase_for_ind and forms are lower bounds: the rows not fetched can raise a phase or add a form.",
    );
  });
});

describe('chembl_get_drug_info — the parent family (#36)', () => {
  const textLines = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n')
      .split('\n');

  it('answers a salt with its family pharmacology on both surfaces', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL1642' },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(structured).toMatchObject({
      molecule_chembl_id: 'CHEMBL1642',
      parent_molecule_chembl_id: 'CHEMBL941',
      mechanisms_status: 'complete',
      mechanisms_total_count: 2,
      indications_status: 'complete',
      indications_total_count: 4,
      indications_rows_fetched: 5,
      mechanisms_failure: null,
      indications_failure: null,
    });
    expect(structured.mechanisms.map((m) => m.molecule_chembl_id)).toEqual([
      'CHEMBL1642',
      'CHEMBL1642',
    ]);
    // The row carries the family's highest phase; each form keeps its own.
    expect(structured.indications[0]).toEqual({
      mesh_id: 'D015464',
      mesh_heading: 'Leukemia, Myelogenous, Chronic, BCR-ABL Positive',
      efo_id: 'EFO:0000339',
      efo_term: 'chronic myelogenous leukemia',
      max_phase_for_ind: 4,
      refs: [],
      forms: [
        { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 2 },
        { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 },
      ],
    });

    const lines = textLines(result);
    expect(lines).toContain(
      "Parent: CHEMBL941 — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short",
    );
    expect(lines).toContain(
      '- Tyrosine-protein kinase ABL inhibitor (INHIBITOR) → target CHEMBL1862 — recorded on CHEMBL1642',
    );
    expect(lines).toContain(
      '- Leukemia, Myelogenous, Chronic, BCR-ABL Positive [MeSH D015464] / EFO: chronic myelogenous leukemia [EFO:0000339] (max phase 4) — recorded on CHEMBL941 (phase 2), CHEMBL1642 (phase 4)',
    );
    expect(lines).toContain(
      '- Unmapped condition [MeSH —] / EFO: — [—] (max phase 1) — recorded on CHEMBL1642 (phase 1)',
    );
    expect(lines).toContain(
      'indications_status: complete | indications_total_count: 4 | indications_rows_fetched: 5',
    );
    expect(lines).toContain('mechanisms_status: complete | mechanisms_total_count: 2');
  });

  /**
   * ChEMBL leaves `max_phase_for_ind` null on some rows. An unknown phase yields to
   * a known one wherever the two meet, on a form and on the indication alike, and
   * stays null only where no row of it names a phase.
   */
  it('merges an unknown max_phase_for_ind under a known one, on each form and the indication, on both surfaces', async () => {
    const row = (form: string, mesh_id: string, phase: string | null) => ({
      molecule_chembl_id: form,
      parent_molecule_chembl_id: 'CHEMBL941',
      mesh_id,
      mesh_heading: `Heading ${mesh_id}`,
      efo_id: `EFO:${mesh_id}`,
      efo_term: `term ${mesh_id}`,
      max_phase_for_ind: phase,
    });
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        ...IMATINIB,
        indications: [
          // One form unknown, another known: the indication takes the known phase.
          row('CHEMBL941', 'D1', null),
          row('CHEMBL1642', 'D1', '3.0'),
          // One form listed twice, unknown then known, and known then unknown.
          row('CHEMBL941', 'D2', null),
          row('CHEMBL941', 'D2', '2.0'),
          row('CHEMBL1642', 'D2', '1.0'),
          row('CHEMBL1642', 'D2', null),
          // No row names a phase.
          row('CHEMBL941', 'D3', null),
          row('CHEMBL1642', 'D3', null),
        ],
      }),
    );
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL941' },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(
      structured.indications.map(({ mesh_id, max_phase_for_ind, forms }) => ({
        mesh_id,
        max_phase_for_ind,
        forms,
      })),
    ).toEqual([
      {
        mesh_id: 'D1',
        max_phase_for_ind: 3,
        forms: [
          { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: null },
          { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 3 },
        ],
      },
      {
        mesh_id: 'D2',
        max_phase_for_ind: 2,
        forms: [
          { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 2 },
          { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 1 },
        ],
      },
      {
        mesh_id: 'D3',
        max_phase_for_ind: null,
        forms: [
          { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: null },
          { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: null },
        ],
      },
    ]);
    expect(structured).toMatchObject({
      indications_status: 'complete',
      indications_total_count: 3,
      indications_rows_fetched: 8,
    });

    const lines = textLines(result);
    expect(lines).toContain(
      '- Heading D1 [MeSH D1] / EFO: term D1 [EFO:D1] (max phase 3) — recorded on CHEMBL941 (phase —), CHEMBL1642 (phase 3)',
    );
    expect(lines).toContain(
      '- Heading D2 [MeSH D2] / EFO: term D2 [EFO:D2] (max phase 2) — recorded on CHEMBL941 (phase 2), CHEMBL1642 (phase 1)',
    );
    expect(lines).toContain(
      '- Heading D3 [MeSH D3] / EFO: term D3 [EFO:D3] (max phase —) — recorded on CHEMBL941 (phase —), CHEMBL1642 (phase —)',
    );
  });

  it('finds the mechanism of a drug with no recorded hierarchy, with no research-compound notice', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(RAPACURONIUM));
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL1201352' }),
      c,
    );
    expect(result.parent_molecule_chembl_id).toBe('CHEMBL1201352');
    expect(result.mechanisms).toHaveLength(1);
    expect(result.mechanisms[0]?.molecule_chembl_id).toBe('CHEMBL1200549');
    expect((getEnrichment(c) as { notice?: string }).notice).toBeUndefined();
  });

  it('discloses a capped family indication list by its row total, an upper bound', async () => {
    // A three-row page over the family's five indication rows, which dedupe to two.
    initChemblService({ ...getServerConfig(), maxPageSize: 3 });
    onTestFinished(() => initChemblService(getServerConfig()));
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL941' }),
      c,
    );
    expect(result.indications).toHaveLength(2);
    expect(result.indications_status).toBe('truncated');
    expect(result.indications_total_count).toBe(5);
    expect(result.indications_rows_fetched).toBe(3);
    // Three rows fetched of five: two unfetched rows can add at most two indications.
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      "Only 2 indications were returned — the single-request page cap fetched 3 of the 5 indication rows ChEMBL records for this family, so up to 2 more indications are not reachable through this tool, and each shown indication's max_phase_for_ind and forms are lower bounds: the rows not fetched can raise a phase or add a form.",
    );
    const lines = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text.split('\n');
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 5 | indications_rows_fetched: 3 — showing 2; the page cap fetched 3 of the 5 rows, so up to 2 more were not returned, and the phases and forms shown are lower bounds',
    );
  });
});

describe('chembl_get_drug_info — input normalization (#41)', () => {
  const firstPath = () => new URL(String(fetchMock.mock.calls[0]?.[0])).pathname;
  const run = (molecule_chembl_id: string, c = ctx()) =>
    chemblGetDrugInfo.handler(chemblGetDrugInfo.input.parse({ molecule_chembl_id }), c);

  it('answers a lowercase or padded ID with the canonical record and its family pharmacology', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const canonical = await run('CHEMBL1642');
    for (const raw of ['chembl1642', '  CHEMBL1642  ']) {
      fetchMock.mockClear();
      const c = ctx();
      const result = await run(raw, c);
      expect(firstPath()).toBe('/chembl/api/data/molecule/CHEMBL1642.json');
      expect(result).toEqual(canonical);
      expect(result.molecule_chembl_id).toBe('CHEMBL1642');
      expect(result.mechanisms).toHaveLength(2);
      expect((getEnrichment(c) as { notice?: string }).notice).toBeUndefined();
    }
  });

  it('sends a standard InChIKey in uppercase, the only case the record lookup matches', async () => {
    const imatinib = IMATINIB.molecules.CHEMBL941 as Record<string, unknown>;
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        ...IMATINIB,
        molecules: { ...IMATINIB.molecules, 'KTUFNOKKBVMGRW-UHFFFAOYSA-N': imatinib },
      }),
    );
    const byId = await run('CHEMBL941');
    fetchMock.mockClear();
    const byKey = await run(' ktufnokkbvmgrw-uhfffaoysa-n ');
    expect(firstPath()).toBe('/chembl/api/data/molecule/KTUFNOKKBVMGRW-UHFFFAOYSA-N.json');
    expect(byKey).toEqual(byId);
  });

  it('passes any other reference through trimmed, its case untouched', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ error_message: 'Not found.' }, 404)),
    );
    await expect(run(' Cc1ccccc1 ')).rejects.toMatchObject({ data: { reason: 'not_found' } });
    expect(firstPath()).toBe('/chembl/api/data/molecule/Cc1ccccc1.json');
  });

  it('rejects a blank reference at the input schema', () => {
    for (const blank of ['', '   ']) {
      expect(chemblGetDrugInfo.input.safeParse({ molecule_chembl_id: blank }).success).toBe(false);
    }
  });
});

/** The regulatory fields of a drug with no flag and no warning, every list complete. */
const UNFLAGGED = {
  withdrawn: false,
  black_box_warning: false,
  warnings: [],
  warnings_total_count: 0,
  warnings_status: 'complete' as const,
  warnings_failure: null,
};

/** A withdrawal row, filed on the form `form`, with one cited source. */
const withdrawal = (form: string) => ({
  warning_type: 'Withdrawn',
  warning_class: 'hepatotoxicity',
  warning_country: 'France; Spain',
  warning_year: 1995,
  warning_description: 'Liver injury',
  efo_id: 'EFO:0004228',
  efo_term: 'drug-induced liver injury',
  molecule_chembl_id: form,
  refs: [{ ref_type: 'WHO', ref_id: 'WHO/EDM/QSM/2001.3', ref_url: 'https://www.who.int/x' }],
});

describe('chembl_get_drug_info format()', () => {
  const PAIN = {
    mesh_id: 'D010146',
    mesh_heading: 'Pain',
    efo_id: 'EFO:0003843',
    efo_term: 'pain',
    max_phase_for_ind: 4,
    forms: [{ molecule_chembl_id: 'CHEMBL25', max_phase_for_ind: 4 }],
    refs: [],
  };
  const MECHANISM = {
    direct_interaction: null,
    mechanism_comment: null,
    selectivity_comment: null,
    binding_site_comment: null,
    variant_mutation: null,
    variant_accession: null,
    target_chembl_id: 'CHEMBL221',
    mechanism_of_action: 'Cyclooxygenase inhibitor',
    action_type: 'INHIBITOR',
    molecule_chembl_id: 'CHEMBL25',
    refs: [],
  };

  it("renders each form's own phase, an unknown phase as —, and no forms as —", () => {
    const blocks = chemblGetDrugInfo.format!({
      molecule_chembl_id: 'CHEMBL1336',
      parent_molecule_chembl_id: 'CHEMBL1336',
      pref_name: 'SORAFENIB',
      max_phase: 4,
      first_approval: 2005,
      mechanisms: [],
      mechanisms_total_count: 0,
      mechanisms_status: 'complete',
      mechanisms_failure: null,
      indications: [
        {
          mesh_id: 'D006528',
          mesh_heading: 'Carcinoma, Hepatocellular',
          efo_id: 'EFO:0000182',
          efo_term: 'hepatocellular carcinoma',
          max_phase_for_ind: 4,
          refs: [],
          forms: [
            { molecule_chembl_id: 'CHEMBL1336', max_phase_for_ind: 4 },
            { molecule_chembl_id: 'CHEMBL4297490', max_phase_for_ind: 2 },
            { molecule_chembl_id: 'CHEMBL1200485', max_phase_for_ind: null },
          ],
        },
        { ...PAIN, forms: [] },
      ],
      indications_total_count: 2,
      indications_rows_fetched: 4,
      indications_status: 'complete',
      indications_failure: null,
      ...UNFLAGGED,
    });
    const lines = (blocks[0] as { text: string }).text.split('\n');
    expect(lines).toContain(
      '- Carcinoma, Hepatocellular [MeSH D006528] / EFO: hepatocellular carcinoma [EFO:0000182] (max phase 4) — recorded on CHEMBL1336 (phase 4), CHEMBL4297490 (phase 2), CHEMBL1200485 (phase —)',
    );
    expect(lines).toContain(
      '- Pain [MeSH D010146] / EFO: pain [EFO:0003843] (max phase 4) — recorded on —',
    );
  });

  it('renders "— none recorded" for empty mechanism, indication, and warning lists', () => {
    const blocks = chemblGetDrugInfo.format!({
      molecule_chembl_id: 'CHEMBL999999',
      parent_molecule_chembl_id: 'CHEMBL999999',
      pref_name: null,
      max_phase: null,
      first_approval: null,
      mechanisms: [],
      mechanisms_total_count: 0,
      mechanisms_status: 'complete',
      mechanisms_failure: null,
      indications: [],
      indications_total_count: 0,
      indications_rows_fetched: 0,
      indications_status: 'complete',
      indications_failure: null,
      ...UNFLAGGED,
      withdrawn: null,
      black_box_warning: null,
    });
    expect((blocks[0] as { text: string }).text.split('\n')).toEqual([
      '**CHEMBL999999** — (unnamed)',
      'Max phase: — | First approval: — | Withdrawn: — | Black box warning: —',
      "Parent: CHEMBL999999 — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short",
      '',
      '### Mechanisms of action',
      'mechanisms_status: complete | mechanisms_total_count: 0',
      '— none recorded',
      '',
      '### Indications',
      'indications_status: complete | indications_total_count: 0 | indications_rows_fetched: 0',
      '— none recorded',
      '',
      '### Warnings',
      'warnings_status: complete | warnings_total_count: 0',
      '— none recorded',
    ]);
  });

  it('renders a failed list as not-retrieved, never as "none recorded"', () => {
    const blocks = chemblGetDrugInfo.format!({
      molecule_chembl_id: 'CHEMBL25',
      parent_molecule_chembl_id: 'CHEMBL25',
      pref_name: 'ASPIRIN',
      max_phase: 4,
      first_approval: 1950,
      mechanisms: [],
      mechanisms_total_count: null,
      mechanisms_status: 'failed',
      mechanisms_failure: 'timeout',
      indications: [PAIN],
      indications_total_count: 1,
      indications_rows_fetched: 1,
      indications_status: 'complete',
      indications_failure: null,
      ...UNFLAGGED,
      withdrawn: true,
      warnings: [withdrawal('CHEMBL25')],
      warnings_total_count: 1,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('mechanisms_status: failed');
    expect(text).toContain('mechanisms_total_count: —');
    expect(text).toContain('not retrieved');
    // Exactly one list is empty, and it is the failed one — so no list may claim
    // "none recorded".
    expect(text).not.toContain('none recorded');
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        'mechanisms_status: failed | mechanisms_total_count: — | mechanisms_failure: timeout',
        '— not retrieved: the request ran out of time before ChEMBL returned the list, so this list is unknown, not empty. Re-call to retry.',
      ]),
    );
  });

  it('renders a truncated list with its shortfall so it cannot read as complete', () => {
    const blocks = chemblGetDrugInfo.format!({
      molecule_chembl_id: 'CHEMBL25',
      parent_molecule_chembl_id: 'CHEMBL25',
      pref_name: 'ASPIRIN',
      max_phase: 4,
      first_approval: 1950,
      mechanisms: [MECHANISM],
      mechanisms_total_count: 3,
      mechanisms_status: 'truncated',
      mechanisms_failure: null,
      indications: [PAIN],
      indications_total_count: 167,
      indications_rows_fetched: 100,
      indications_status: 'truncated',
      indications_failure: null,
      ...UNFLAGGED,
    });
    const lines = (blocks[0] as { text: string }).text.split('\n');
    // A mechanism row is one mechanism, so its shortfall is exact.
    expect(lines).toContain(
      'mechanisms_status: truncated | mechanisms_total_count: 3 — showing 1 of 3; the remaining 2 were not returned',
    );
    // Each unfetched indication row adds at most one indication, so the bound is rows unfetched.
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 167 | indications_rows_fetched: 100 — showing 1; the page cap fetched 100 of the 167 rows, so up to 67 more were not returned, and the phases and forms shown are lower bounds',
    );
  });

  /** A complete result whose upstream strings are the ones each test supplies. */
  const drugResult = (strings: {
    id: string;
    name: string;
    parent: string;
    mechanism: string;
    action: string;
    target: string;
    form: string;
    heading: string;
    meshId: string;
    term: string;
    efoId: string;
  }) => ({
    molecule_chembl_id: strings.id,
    parent_molecule_chembl_id: strings.parent,
    pref_name: strings.name,
    max_phase: 4,
    first_approval: 2003,
    mechanisms: [
      {
        ...MECHANISM,
        target_chembl_id: strings.target,
        mechanism_of_action: strings.mechanism,
        action_type: strings.action,
        molecule_chembl_id: strings.form,
        refs: [],
      },
    ],
    mechanisms_total_count: 1,
    mechanisms_status: 'complete' as const,
    mechanisms_failure: null,
    indications: [
      {
        mesh_id: strings.meshId,
        mesh_heading: strings.heading,
        efo_id: strings.efoId,
        efo_term: strings.term,
        max_phase_for_ind: 4,
        forms: [{ molecule_chembl_id: strings.form, max_phase_for_ind: 4 }],
        refs: [],
      },
    ],
    indications_total_count: 1,
    indications_rows_fetched: 1,
    indications_status: 'complete' as const,
    indications_failure: null,
    ...UNFLAGGED,
  });

  it('renders the header, every list, and their state lines, markup-free values as written', () => {
    const blocks = chemblGetDrugInfo.format!(
      drugResult({
        id: 'CHEMBL939',
        name: 'GEFITINIB',
        parent: 'CHEMBL939',
        mechanism: 'Epidermal growth factor receptor erbB1 inhibitor',
        action: 'INHIBITOR',
        target: 'CHEMBL203',
        form: 'CHEMBL939',
        heading: 'Carcinoma, Non-Small-Cell Lung',
        meshId: 'D002289',
        term: 'non-small cell lung carcinoma',
        efoId: 'EFO:0003060',
      }),
    );
    expect((blocks[0] as { text: string }).text.split('\n')).toEqual([
      '**CHEMBL939** — GEFITINIB',
      'Max phase: 4 | First approval: 2003 | Withdrawn: false | Black box warning: false',
      "Parent: CHEMBL939 — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short",
      '',
      '### Mechanisms of action',
      'mechanisms_status: complete | mechanisms_total_count: 1',
      '- Epidermal growth factor receptor erbB1 inhibitor (INHIBITOR) → target CHEMBL203 — recorded on CHEMBL939',
      '  - no source recorded',
      '',
      '### Indications',
      'indications_status: complete | indications_total_count: 1 | indications_rows_fetched: 1',
      '- Carcinoma, Non-Small-Cell Lung [MeSH D002289] / EFO: non-small cell lung carcinoma [EFO:0003060] (max phase 4) — recorded on CHEMBL939 (phase 4)',
      '  - no source recorded',
      '',
      '### Warnings',
      'warnings_status: complete | warnings_total_count: 0',
      '— none recorded',
    ]);
  });

  /**
   * #44: a mechanism or a MeSH heading opens its list item, where a leading `#`,
   * `>`, `1.`, or a reference definition would build a block inside the item; the
   * other strings sit inside a line.
   */
  it('renders upstream mechanisms, indications, names, and IDs as the text recorded', () => {
    const strings = {
      id: 'CHEMBL_939*',
      name: '*GEFITINIB* [x](y)',
      parent: 'CHEMBL939\\',
      mechanism: '# Kinase *inhibitor* <br>',
      action: '_INHIBITOR_',
      target: 'CHEMBL[203](x)',
      form: 'CHEMBL`939`',
      heading: '1. Carcinoma\n> quoted',
      meshId: 'D_1_',
      term: 'lung &amp; airway',
      efoId: 'EFO:1](y)',
    };
    const blocks = chemblGetDrugInfo.format!(drugResult(strings));
    const { text, nodes } = parseMarkdown((blocks[0] as { text: string }).text);
    expect(text).toBe(
      [
        `${strings.id} — ${strings.name}`,
        'Max phase: 4 | First approval: 2003 | Withdrawn: false | Black box warning: false',
        `Parent: ${strings.parent} — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short`,
        'Mechanisms of action',
        'mechanisms_status: complete | mechanisms_total_count: 1',
        `${strings.mechanism} (${strings.action}) → target ${strings.target} — recorded on ${strings.form}`,
        'no source recorded',
        'Indications',
        'indications_status: complete | indications_total_count: 1 | indications_rows_fetched: 1',
        `${strings.heading} [MeSH ${strings.meshId}] / EFO: ${strings.term} [${strings.efoId}] (max phase 4) — recorded on ${strings.form} (phase 4)`,
        'no source recorded',
        'Warnings',
        'warnings_status: complete | warnings_total_count: 0',
        '— none recorded',
      ].join('\n'),
    );
    // The section headings are the server's own; nothing else may build markup.
    expect(markupNodes(nodes)).toEqual(['heading']);

    const definition = chemblGetDrugInfo.format!(
      drugResult({ ...strings, mechanism: '[ref]: https://x.org kinase' }),
    );
    expect(parseMarkdown((definition[0] as { text: string }).text).text).toContain(
      '[ref]: https://x.org kinase (_INHIBITOR_)',
    );
  });
});

describe("chembl_get_drug_info — the family's withdrawal, boxed warning, and warnings (#51)", () => {
  const textLines = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n')
      .split('\n');

  it('reports a withdrawn drug at max_phase 4 with both flags and every warning, on both surfaces', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL122' },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(structured).toMatchObject({
      max_phase: 4,
      first_approval: 1999,
      withdrawn: true,
      black_box_warning: true,
      warnings_status: 'complete',
      warnings_total_count: 2,
      warnings_failure: null,
    });
    // The boxed warning records no class, year, description, EFO term, or source.
    expect(structured.warnings[0]).toEqual({
      warning_type: 'Black Box Warning',
      warning_class: null,
      warning_country: 'United States',
      warning_year: null,
      warning_description: null,
      efo_id: null,
      efo_term: null,
      molecule_chembl_id: 'CHEMBL122',
      refs: [],
    });
    expect(structured.warnings[1]?.refs.map((r) => r.ref_type)).toEqual(['USGPO', 'WHO', 'PubMed']);
    // The service's family-read state stays off the wire; nothing went wrong to disclose.
    expect(result.structuredContent).not.toHaveProperty('family_read');
    expect(result.structuredContent).not.toHaveProperty('notice');

    const lines = textLines(result);
    expect(lines).toContain(
      'Max phase: 4 | First approval: 1999 | Withdrawn: true | Black box warning: true',
    );
    const warnings = lines.slice(lines.indexOf('### Warnings'));
    expect(warnings).toEqual([
      '### Warnings',
      'warnings_status: complete | warnings_total_count: 2',
      '- Black Box Warning — class: — | country: United States | year: — | description: — | EFO: — [—] | recorded on CHEMBL122',
      '  - no source recorded',
      '- Withdrawn — class: cardiotoxicity | country: Worldwide | year: 2004 | description: Risk for heart attack and stroke | EFO: stroke [EFO:0000712] | recorded on CHEMBL122',
      '  - USGPO FR-2014-07-02/pdf/2014-15371.pdf — [source](<https://www.govinfo.gov/content/pkg/FR-2014-07-02/pdf/2014-15371.pdf>)',
      '  - WHO WHO/PSM/QSM/2005.2 — [source](<https://apps.who.int/iris/handle/10665/66869>)',
      '  - PubMed 21574210 — [source](<http://europepmc.org/abstract/MED/21574210>)',
    ]);
  });

  it("answers a salt carrying no flag with its parent's withdrawal, on both surfaces", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(DICYCLOMINE));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL1200479' },
      { context: { tenantId: 'default' } },
    );
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(structured).toMatchObject({
      parent_molecule_chembl_id: 'CHEMBL1123',
      withdrawn: true,
      black_box_warning: false,
    });
    expect(structured.warnings.map((w) => [w.warning_country, w.molecule_chembl_id])).toEqual([
      ['Norway', 'CHEMBL1123'],
    ]);
    const lines = textLines(result);
    expect(lines).toContain(
      'Max phase: 4 | First approval: 1950 | Withdrawn: true | Black box warning: false',
    );
    expect(lines).toContain(
      '- Withdrawn — class: — | country: Norway | year: — | description: Serious adverse reactions in infants under six months | EFO: adverse effect [EFO:0009658] | recorded on CHEMBL1123',
    );
  });

  it('reports both flags false and an empty, complete warnings list, saying none are recorded', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(GEFITINIB));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL939' },
      { context: { tenantId: 'default' } },
    );
    expect(chemblGetDrugInfo.output.parse(result.structuredContent)).toMatchObject({
      withdrawn: false,
      black_box_warning: false,
      warnings: [],
      warnings_status: 'complete',
      warnings_total_count: 0,
    });
    const lines = textLines(result);
    expect(lines).toContain(
      'Max phase: 4 | First approval: 2003 | Withdrawn: false | Black box warning: false',
    );
    expect(lines.slice(lines.indexOf('### Warnings'))).toEqual([
      '### Warnings',
      'warnings_status: complete | warnings_total_count: 0',
      '— none recorded',
    ]);
  });

  it("reports a salt's own phase of −1 beside its parent's withdrawal, on both surfaces", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ALMITRINE));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL3181957' },
      { context: { tenantId: 'default' } },
    );
    expect(chemblGetDrugInfo.output.parse(result.structuredContent)).toMatchObject({
      max_phase: -1,
      first_approval: null,
      withdrawn: true,
    });
    expect(textLines(result)).toContain(
      'Max phase: -1 | First approval: — | Withdrawn: true | Black box warning: false',
    );
  });

  it("reports a deuterated analog's own phase and year beside its family's boxed warning, on both surfaces", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(TETRABENAZINE));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL900020' },
      { context: { tenantId: 'default' } },
    );
    expect(chemblGetDrugInfo.output.parse(result.structuredContent)).toMatchObject({
      parent_molecule_chembl_id: 'CHEMBL117785',
      max_phase: 2,
      first_approval: null,
      withdrawn: false,
      black_box_warning: true,
    });
    const lines = textLines(result);
    expect(lines).toContain(
      'Max phase: 2 | First approval: — | Withdrawn: false | Black box warning: true',
    );
    expect(lines).toContain(
      "Parent: CHEMBL117785 — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short",
    );
    expect(lines.filter((line) => line.startsWith('- Black Box Warning'))).toEqual([
      '- Black Box Warning — class: psychiatric toxicity | country: United States | year: — | description: — | EFO: — [—] | recorded on CHEMBL3137326',
      '- Black Box Warning — class: psychiatric toxicity | country: United States | year: — | description: — | EFO: — [—] | recorded on CHEMBL117785',
    ]);
  });

  it('discloses a failed warnings list without failing the call, on both surfaces', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      {
        match: '/mechanism.json',
        body: { mechanisms: [{ mechanism_of_action: 'COX inhibitor' }] },
      },
      { match: '/drug_indication.json', body: { drug_indications: indicationRows(1) } },
      { match: '/drug_warning.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result).toMatchObject({
      warnings: [],
      warnings_status: 'failed',
      warnings_total_count: null,
      warnings_failure: 'upstream_error',
    });
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      'Upstream fetch failed for warnings — that array is empty because ChEMBL returned an error or could not be reached, not because CHEMBL25 has none recorded. Re-call chembl_get_drug_info to retry.',
    );
    const lines = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text.split('\n');
    expect(lines.slice(lines.indexOf('### Warnings'))).toEqual([
      '### Warnings',
      'warnings_status: failed | warnings_total_count: — | warnings_failure: upstream_error',
      '— not retrieved: ChEMBL returned an error or could not be reached, so this list is unknown, not empty. Re-call to retry.',
    ]);
  });

  it('names every failed list in one clause, and never blames the molecule', async () => {
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      { match: '/mechanism.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
      { match: '/drug_indication.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
      { match: '/drug_warning.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
    ]);
    const c = ctx();
    await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      'Upstream fetch failed for mechanisms, indications, and warnings — those arrays are empty because ChEMBL returned an error or could not be reached, not because CHEMBL25 has none recorded. Re-call chembl_get_drug_info to retry.',
    );
  });

  it('discloses a warnings list the page cap bounded, on both surfaces', async () => {
    const row = {
      warning_type: 'Withdrawn',
      warning_country: 'France',
      molecule_chembl_id: 'CHEMBL25',
    };
    routeFetch([
      { match: '/molecule/', body: APPROVAL },
      {
        match: '/mechanism.json',
        body: { mechanisms: [{ mechanism_of_action: 'COX inhibitor' }] },
      },
      { match: '/drug_indication.json', body: { drug_indications: indicationRows(1) } },
      {
        match: '/drug_warning.json',
        body: { drug_warnings: [row], page_meta: { total_count: 3 } },
      },
    ]);
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL25' }),
      c,
    );
    expect(result).toMatchObject({ warnings_status: 'truncated', warnings_total_count: 3 });
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      'Only 1 of 3 warnings were returned — the single-request page cap bounded the list, so the remaining 2 are not reachable through this tool.',
    );
    const lines = (chemblGetDrugInfo.format!(result)[0] as { text: string }).text.split('\n');
    expect(lines).toContain(
      'warnings_status: truncated | warnings_total_count: 3 — showing 1 of 3; the remaining 2 were not returned',
    );
  });

  it("discloses a failed family read and answers from the queried form's own record", async () => {
    routeFetch([
      {
        match: '/molecule/',
        body: { ...APPROVAL, max_phase: '2.0', withdrawn_flag: false, black_box_warning: 0 },
      },
      {
        match: '/mechanism.json',
        body: { mechanisms: [{ mechanism_of_action: 'COX inhibitor' }] },
      },
      { match: '/drug_indication.json', body: { drug_indications: indicationRows(1) } },
      { match: '/molecule.json', body: { error_message: 'boom' }, status: REJECTED_STATUS },
    ]);
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL25' },
      { context: { tenantId: 'default' } },
    );
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    // The queried record is unflagged, but the family was never read: unknown, not false.
    expect(structured).toMatchObject({
      max_phase: 2,
      first_approval: 1950,
      withdrawn: null,
      black_box_warning: null,
    });
    expect(result.structuredContent).not.toHaveProperty('family_read');
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      "The forms of CHEMBL25's family were not read (ChEMBL returned an error or could not be reached), so withdrawn and black_box_warning reflect only CHEMBL25's own record — a null flag is unknown, not false. Re-call chembl_get_drug_info to retry.",
    );
    const text = textLines(result);
    expect(text).toContain(
      'Max phase: 2 | First approval: 1950 | Withdrawn: — | Black box warning: —',
    );
    expect(text.join('\n')).toContain("The forms of CHEMBL25's family were not read");
  });

  it('says a family read that ran out of time timed out, never that ChEMBL rejected it', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const family = drugFamilyUpstream(IMATINIB);
    fetchMock.mockImplementation((input: string, init?: RequestInit) =>
      input.includes('/molecule.json')
        ? new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          })
        : family(input),
    );
    const c = ctx();
    let settled: Awaited<ReturnType<typeof chemblGetDrugInfo.handler>> | undefined;
    Promise.resolve(
      chemblGetDrugInfo.handler(
        chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL941' }),
        c,
      ),
    ).then((value) => {
      settled = value;
    });
    for (let waited = 0; !settled && waited < 60_000; waited += 250) {
      await vi.advanceTimersByTimeAsync(250);
    }
    if (!settled) throw new Error('The call did not settle inside 60 s.');
    expect(settled).toMatchObject({ withdrawn: null, black_box_warning: null, max_phase: 4 });
    expect((getEnrichment(c) as { notice?: string }).notice).toBe(
      "The forms of CHEMBL941's family were not read (the request ran out of time), so withdrawn and black_box_warning reflect only CHEMBL941's own record — a null flag is unknown, not false. Re-call chembl_get_drug_info to retry.",
    );
  });

  it('discloses a family read the page cap cut short', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    onTestFinished(() => initChemblService(getServerConfig()));
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const c = ctx();
    const result = await chemblGetDrugInfo.handler(
      chemblGetDrugInfo.input.parse({ molecule_chembl_id: 'CHEMBL941' }),
      c,
    );
    expect(result).toMatchObject({ withdrawn: null, black_box_warning: null });
    expect((getEnrichment(c) as { notice?: string }).notice).toContain(
      "The page cap read only some of the forms of CHEMBL941's family, so a null withdrawn or black_box_warning is unknown, not false.",
    );
  });

  it('renders upstream warning strings as the text recorded, each source a link to its URL', () => {
    const strings = {
      type: '# Withdrawn *x*',
      klass: '_cardio_',
      country: 'France\n> quoted',
      description: '[x](y) <b>',
      term: 'liver &amp; kidney',
      efoId: 'EFO:1](y)',
      form: 'CHEMBL`1`',
      refType: '1. DailyMed',
      refId: 'id*1*',
    };
    const plainUrl = 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=a-b_c&x=1';
    const hostileUrl = 'https://x.org/a>b)c<d\\e&amp;f g\n> h\\';
    const blocks = chemblGetDrugInfo.format!({
      molecule_chembl_id: 'CHEMBL1',
      parent_molecule_chembl_id: 'CHEMBL1',
      pref_name: 'X',
      max_phase: 4,
      first_approval: 1990,
      mechanisms: [],
      mechanisms_total_count: 0,
      mechanisms_status: 'complete',
      mechanisms_failure: null,
      indications: [],
      indications_total_count: 0,
      indications_rows_fetched: 0,
      indications_status: 'complete',
      indications_failure: null,
      withdrawn: true,
      black_box_warning: false,
      warnings: [
        {
          warning_type: strings.type,
          warning_class: strings.klass,
          warning_country: strings.country,
          warning_year: 1995,
          warning_description: strings.description,
          efo_id: strings.efoId,
          efo_term: strings.term,
          molecule_chembl_id: strings.form,
          refs: [
            { ref_type: strings.refType, ref_id: strings.refId, ref_url: plainUrl },
            { ref_type: 'FDA', ref_id: '1', ref_url: hostileUrl },
            { ref_type: null, ref_id: null, ref_url: null },
          ],
        },
      ],
      warnings_total_count: 1,
      warnings_status: 'complete',
      warnings_failure: null,
    });
    const markdown = (blocks[0] as { text: string }).text;
    const { text, nodes } = parseMarkdown(markdown);
    expect(text.slice(text.indexOf('Warnings\n'))).toBe(
      [
        'Warnings',
        'warnings_status: complete | warnings_total_count: 1',
        `${strings.type} — class: ${strings.klass} | country: ${strings.country} | year: 1995 | description: ${strings.description} | EFO: ${strings.term} [${strings.efoId}] | recorded on ${strings.form}`,
        `${strings.refType} ${strings.refId} — source`,
        'FDA 1 — source',
        // No type, no ID, no link.
        '— — — —',
      ].join('\n'),
    );
    // The server's own headings and source links are the only markup.
    expect(markupNodes(nodes)).toEqual(['heading', 'link']);
    const destinations: string[] = [];
    const walker = new Parser().parse(markdown).walker();
    for (let event = walker.next(); event; event = walker.next()) {
      if (event.entering && event.node.type === 'link')
        destinations.push(event.node.destination ?? '');
    }
    // A reader percent-encodes what a URL cannot hold, exactly as encodeURI does.
    expect(destinations).toEqual([plainUrl, encodeURI(hostileUrl)]);
  });
});

describe('chembl_get_drug_info — include_family_forms (#85)', () => {
  const FAMILY_ONLY = 'only=black_box_warning%2Cwithdrawn_flag';
  const FORMS_ONLY =
    'only=black_box_warning%2Cwithdrawn_flag%2Cfirst_approval%2Cmax_phase%2Cmolecule_chembl_id%2Cpref_name';

  const requests = () =>
    fetchMock.mock.calls.map(([url]) =>
      String(url).replace('https://www.ebi.ac.uk/chembl/api/data/', ''),
    );
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  const FORM_KEYS = [
    'family_forms',
    'family_forms_status',
    'family_forms_total_count',
    'family_forms_failure',
  ];

  it('lists the seven osimertinib forms on both surfaces, from the usual five requests', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL3353410', include_family_forms: true },
      { context: { tenantId: 'default' } },
    );
    expect(result.isError).toBeFalsy();
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(structured.family_forms?.map((f) => f.molecule_chembl_id)).toEqual([
      'CHEMBL3353410',
      'CHEMBL3545063',
      'CHEMBL4472934',
      'CHEMBL4741340',
      'CHEMBL4754013',
      'CHEMBL4784911',
      'CHEMBL6068008',
    ]);
    expect(structured.family_forms?.[1]).toEqual({
      molecule_chembl_id: 'CHEMBL3545063',
      pref_name: 'OSIMERTINIB MESYLATE',
      max_phase: 4,
      first_approval: 2015,
      withdrawn: false,
      black_box_warning: false,
    });
    expect(structured.family_forms?.[6]).toEqual({
      molecule_chembl_id: 'CHEMBL6068008',
      pref_name: 'ASANDEUTERTINIB',
      max_phase: 2,
      first_approval: null,
      withdrawn: false,
      black_box_warning: false,
    });
    expect(structured).toMatchObject({
      family_forms_status: 'complete',
      family_forms_total_count: 7,
      family_forms_failure: null,
    });
    expect(requests()).toHaveLength(5);
    expect(requests()).toContain(
      `molecule.json?molecule_hierarchy__parent_chembl_id=CHEMBL3353410&${FORMS_ONLY}&limit=1000`,
    );

    const lines = textOf(result).split('\n');
    expect(lines.slice(lines.indexOf('### Family forms'))).toEqual([
      '### Family forms',
      'family_forms_status: complete | family_forms_total_count: 7',
      '- CHEMBL3353410 — OSIMERTINIB | max phase: 4 | first approval: 2015 | withdrawn: false | black box warning: false',
      '- CHEMBL3545063 — OSIMERTINIB MESYLATE | max phase: 4 | first approval: 2015 | withdrawn: false | black box warning: false',
      '- CHEMBL4472934 — (unnamed) | max phase: — | first approval: — | withdrawn: false | black box warning: false',
      '- CHEMBL4741340 — (unnamed) | max phase: — | first approval: — | withdrawn: false | black box warning: false',
      '- CHEMBL4754013 — (unnamed) | max phase: — | first approval: — | withdrawn: false | black box warning: false',
      '- CHEMBL4784911 — (unnamed) | max phase: — | first approval: — | withdrawn: false | black box warning: false',
      '- CHEMBL6068008 — ASANDEUTERTINIB | max phase: 2 | first approval: — | withdrawn: false | black box warning: false',
    ]);
  });

  it("answers a salt's ID with the same forms", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const parent = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL3353410',
      include_family_forms: true,
    });
    const salt = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL3545063',
      include_family_forms: true,
    });
    const forms = (r: typeof parent) =>
      (r.structuredContent as { family_forms: unknown[] }).family_forms;
    expect(forms(salt)).toHaveLength(7);
    expect(forms(salt)).toEqual(forms(parent));
  });

  it.each([
    ['omitted', {}],
    ['false', { include_family_forms: false }],
  ])(
    'adds no key, line, or request change when include_family_forms is %s',
    async (_name, extra) => {
      fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
      const result = await runToolContract(chemblGetDrugInfo, {
        molecule_chembl_id: 'CHEMBL3353410',
        ...extra,
      });
      for (const key of FORM_KEYS) expect(result.structuredContent).not.toHaveProperty(key);
      expect(textOf(result)).not.toContain('Family forms');
      expect(textOf(result)).not.toContain('family_forms');
      expect(requests()).toContain(
        `molecule.json?molecule_hierarchy__parent_chembl_id=CHEMBL3353410&${FAMILY_ONLY}&limit=1000`,
      );
    },
  );

  it('lists a molecule with no hierarchy record as its own form, with no notice', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(RAPACURONIUM));
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL1201352',
      include_family_forms: true,
    });
    expect(result.structuredContent).toMatchObject({
      family_forms: [
        {
          molecule_chembl_id: 'CHEMBL1201352',
          pref_name: 'RAPACURONIUM',
          max_phase: 4,
          first_approval: 1999,
          withdrawn: null,
          black_box_warning: null,
        },
      ],
      family_forms_status: 'complete',
      family_forms_total_count: 1,
      family_forms_failure: null,
    });
    expect(textOf(result)).toContain(
      '- CHEMBL1201352 — RAPACURONIUM | max phase: 4 | first approval: 1999 | withdrawn: — | black box warning: —',
    );
  });

  it('reports a failed read as the queried form alone, with no total and the existing notice clause, on both surfaces', async () => {
    const upstream = drugFamilyUpstream(OSIMERTINIB);
    fetchMock.mockImplementation((input: string) =>
      new URL(input).pathname.endsWith('/molecule.json')
        ? Promise.resolve(jsonResponse({ error_message: 'boom' }, 400))
        : upstream(input),
    );
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL3545063', include_family_forms: true },
      { context: { tenantId: 'default' } },
    );
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    expect(structured.family_forms).toEqual([
      {
        molecule_chembl_id: 'CHEMBL3545063',
        pref_name: 'OSIMERTINIB MESYLATE',
        max_phase: 4,
        first_approval: 2015,
        withdrawn: false,
        black_box_warning: false,
      },
    ]);
    expect(structured).toMatchObject({
      family_forms_status: 'failed',
      family_forms_total_count: null,
      family_forms_failure: 'upstream_error',
    });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      "The forms of CHEMBL3545063's family were not read (ChEMBL returned an error or could not be reached), so withdrawn and black_box_warning reflect only CHEMBL3545063's own record — a null flag is unknown, not false. family_forms lists only CHEMBL3545063, not the whole family. Re-call chembl_get_drug_info to retry.",
    );
    const lines = textOf(result).split('\n');
    expect(lines).toContain(
      'family_forms_status: failed | family_forms_total_count: — | family_forms_failure: upstream_error',
    );
    expect(lines).toContain(
      '- CHEMBL3545063 — OSIMERTINIB MESYLATE | max phase: 4 | first approval: 2015 | withdrawn: false | black box warning: false',
    );
  });

  it('reports a read the page cap cut short as truncated, the upstream total and the page-cap clause, on both surfaces', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    onTestFinished(() => initChemblService(getServerConfig()));
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const result = await runToolContract(
      chemblGetDrugInfo,
      { molecule_chembl_id: 'CHEMBL6068008', include_family_forms: true },
      { context: { tenantId: 'default' } },
    );
    expect(result.structuredContent).toMatchObject({
      family_forms: [
        { molecule_chembl_id: 'CHEMBL3353410' },
        { molecule_chembl_id: 'CHEMBL6068008' },
      ],
      family_forms_status: 'truncated',
      family_forms_total_count: 7,
      family_forms_failure: null,
    });
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      "The page cap read only some of the forms of CHEMBL6068008's family, so a null withdrawn or black_box_warning is unknown, not false. family_forms lists the forms read, not the 7 ChEMBL records for the family.",
    );
    expect(textOf(result)).toContain(
      'family_forms_status: truncated | family_forms_total_count: 7 — showing 2 of 7; the remaining 5 were not returned',
    );
  });
});

describe('chembl_get_drug_info — sections (#65)', () => {
  /** Every request the call sent, relative to the API base, in sorted order. */
  const requests = () =>
    fetchMock.mock.calls
      .map(([url]) => String(url).replace('https://www.ebi.ac.uk/chembl/api/data/', ''))
      .sort();

  const MECHANISM_ONLY =
    'only=action_type%2Cbinding_site_comment%2Cdirect_interaction%2Cmechanism_comment%2Cmechanism_of_action%2Cmechanism_refs%2Cmolecule_chembl_id%2Cselectivity_comment%2Ctarget_chembl_id%2Cvariant_sequence';
  const INDICATION_ONLY =
    'only=efo_id%2Cefo_term%2Cindication_refs%2Cmax_phase_for_ind%2Cmesh_heading%2Cmesh_id%2Cmolecule_chembl_id';
  const WARNING_ONLY =
    'only=efo_id%2Cefo_term%2Cmolecule_chembl_id%2Cwarning_class%2Cwarning_country%2Cwarning_description%2Cwarning_refs%2Cwarning_type%2Cwarning_year';

  /** The five requests a call reading every list of imatinib's family sends. */
  const fullReads = (indicationFilter = '') =>
    [
      'molecule/CHEMBL941.json',
      `mechanism.json?parent_molecule_chembl_id=CHEMBL941&${MECHANISM_ONLY}&limit=1000`,
      `drug_indication.json?parent_molecule_chembl_id=CHEMBL941${indicationFilter}&${INDICATION_ONLY}&limit=1000`,
      `drug_warning.json?parent_molecule_chembl_id=CHEMBL941&${WARNING_ONLY}&limit=1000`,
      'molecule.json?molecule_hierarchy__parent_chembl_id=CHEMBL941&only=black_box_warning%2Cwithdrawn_flag&limit=1000',
    ].sort();

  it('reads every list in full from the same five requests when sections is omitted', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL941' });
    expect(requests()).toEqual(fullReads());
    fetchMock.mockClear();
    await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      indication_phase_min: 4,
    });
    expect(requests()).toEqual(fullReads('&max_phase_for_ind__gte=4'));
  });

  /** Every text block of a result — format()'s and the notice trailer — joined. */
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

  it.each([
    ['an empty list', []],
    ['all three', ['mechanisms', 'indications', 'warnings']],
    ['repeated names', ['warnings', 'mechanisms', 'indications', 'mechanisms', 'warnings']],
  ] as const)(
    'reads %s as every section, the same as omitted, on both surfaces',
    async (_label, sections) => {
      fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
      const omitted = await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL122' });
      const omittedRequests = requests();
      fetchMock.mockClear();
      const result = await runToolContract(chemblGetDrugInfo, {
        molecule_chembl_id: 'CHEMBL122',
        sections: [...sections],
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(result.content).toEqual(omitted.content);
      expect(omittedRequests).toHaveLength(5);
      expect(requests()).toEqual(omittedRequests);
    },
  );

  it('returns the mechanisms alone, counting the lists it leaves out, with the same header, on both surfaces', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
    const all = await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL122' });
    fetchMock.mockClear();
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL122',
      sections: ['mechanisms'],
    });
    expect(result.isError).toBeFalsy();
    // The mechanism list in full; one row of one field from each list left out.
    expect(requests()).toEqual(
      [
        'molecule/CHEMBL122.json',
        `mechanism.json?parent_molecule_chembl_id=CHEMBL122&${MECHANISM_ONLY}&limit=1000`,
        'drug_indication.json?parent_molecule_chembl_id=CHEMBL122&only=drugind_id&limit=1',
        'drug_warning.json?parent_molecule_chembl_id=CHEMBL122&only=warning_id&limit=1',
        'molecule.json?molecule_hierarchy__parent_chembl_id=CHEMBL122&only=black_box_warning%2Cwithdrawn_flag&limit=1000',
      ].sort(),
    );
    const structured = chemblGetDrugInfo.output.parse(result.structuredContent);
    const header = ['molecule_chembl_id', 'parent_molecule_chembl_id', 'pref_name'] as const;
    for (const field of [
      ...header,
      'max_phase',
      'first_approval',
      'withdrawn',
      'black_box_warning',
    ] as const) {
      expect(structured[field]).toEqual((all.structuredContent as typeof structured)[field]);
    }
    expect(structured).toMatchObject({
      withdrawn: true,
      black_box_warning: true,
      mechanisms_status: 'complete',
      mechanisms_total_count: 1,
      indications: [],
      indications_status: 'truncated',
      indications_total_count: 1,
      indications_rows_fetched: 0,
      indications_failure: null,
      warnings: [],
      warnings_status: 'truncated',
      warnings_total_count: 2,
      warnings_failure: null,
    });
    expect(structured.mechanisms).toEqual((all.structuredContent as typeof structured).mechanisms);
    const notice =
      "indications and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 1 indication row and 2 warning rows for this family. Add a list's name to sections to read it.";
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);

    const text = textOf(result);
    const lines = text.split('\n');
    // The notice names the lists left out, their counts, and the recipe; the list lines defer to it.
    expect(lines).toContain(`> ${notice}`);
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 1 | indications_rows_fetched: 0 — none read of the 1 row ChEMBL records; the notice says why',
    );
    expect(lines).toContain(
      'warnings_status: truncated | warnings_total_count: 2 — none read of the 2 rows ChEMBL records; the notice says why',
    );
    expect(lines).toContain(
      'Max phase: 4 | First approval: 1999 | Withdrawn: true | Black box warning: true',
    );
    // A list left out is never described by the page cap, a failure, or the molecule.
    for (const wording of ['page cap', 'Upstream fetch', 'not retrieved', 'research compound']) {
      expect(text).not.toContain(wording);
    }
  });

  it('reports a left-out list ChEMBL records nothing for as complete at 0, on both surfaces', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(GEFITINIB));
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL939',
      sections: ['mechanisms'],
    });
    expect(result.structuredContent).toMatchObject({
      mechanisms_status: 'complete',
      mechanisms_total_count: 1,
      indications: [],
      indications_status: 'complete',
      indications_total_count: 0,
      indications_rows_fetched: 0,
      warnings: [],
      warnings_status: 'complete',
      warnings_total_count: 0,
      notice:
        "indications and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 0 indication rows and 0 warning rows for this family. Add a list's name to sections to read it.",
    });
    const lines = textOf(result).split('\n');
    expect(
      lines.slice(lines.indexOf('### Indications'), lines.indexOf('### Indications') + 3),
    ).toEqual([
      '### Indications',
      'indications_status: complete | indications_total_count: 0 | indications_rows_fetched: 0',
      '— none recorded',
    ]);
  });

  /**
   * The research-compound clause keeps its status test: two lists left out and
   * counted at 0 are complete and empty, a fact about the molecule, so it fires;
   * left out with rows recorded, they are truncated and it does not.
   */
  it("reads the research-compound clause by the left-out lists' counted status", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROSIGLITAZONE));
    const empty = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL121',
      sections: ['warnings'],
    });
    expect(empty.structuredContent).toMatchObject({
      mechanisms_status: 'complete',
      indications_status: 'complete',
      warnings_status: 'complete',
      warnings_total_count: 3,
      notice:
        "mechanisms and indications were left out by sections, so those arrays are empty without being read: ChEMBL records 0 mechanism rows and 0 indication rows for this family. Add a list's name to sections to read it. No mechanisms or indications recorded for CHEMBL121 (max_phase 4). It may be a research compound rather than an approved drug — use chembl_get_bioactivities to see what it hits.",
    });

    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const recorded = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      sections: ['warnings'],
    });
    expect(recorded.structuredContent).toMatchObject({
      mechanisms_status: 'truncated',
      mechanisms_total_count: 2,
      indications_status: 'truncated',
      indications_total_count: 5,
      notice:
        "mechanisms and indications were left out by sections, so those arrays are empty without being read: ChEMBL records 2 mechanism rows and 5 indication rows for this family. Add a list's name to sections to read it.",
    });
  });

  it('applies indication_phase_min to the count of left-out indications and keeps its echo, on both surfaces', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      sections: ['mechanisms', 'warnings'],
      indication_phase_min: 4,
    });
    expect(requests()).toContain(
      'drug_indication.json?parent_molecule_chembl_id=CHEMBL941&max_phase_for_ind__gte=4&only=drugind_id&limit=1',
    );
    // Two of imatinib's five indication rows reach phase 4.
    const notice =
      'indications was left out by sections, so that array is empty without being read: ChEMBL records 2 indication rows at phase 4 or higher for this family. Add "indications" to sections to read it.';
    expect(result.structuredContent).toMatchObject({
      indication_phase_min: 4,
      indications: [],
      indications_status: 'truncated',
      indications_total_count: 2,
      indications_rows_fetched: 0,
      notice,
    });
    const lines = textOf(result).split('\n');
    expect(lines).toContain('indication_phase_min: 4');
    expect(lines).toContain(`> ${notice}`);
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 2 | indications_rows_fetched: 0 — none read of the 2 rows ChEMBL records; the notice says why',
    );

    // No row reaches the floor: the count is 0, the list complete, and the floor's own clause
    // holds. Omitting the floor alone would still only count the list, so its recipe names both steps.
    fetchMock.mockImplementation(
      drugFamilyUpstream({ ...IMATINIB, indications: IMATINIB.indications.slice(0, 1) }),
    );
    const none = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      sections: ['mechanisms'],
      indication_phase_min: 4,
    });
    const noneNotice =
      'indications and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 0 indication rows at phase 4 or higher and 0 warning rows for this family. Add a list\'s name to sections to read it. No indications reached phase 4 or higher for CHEMBL941. Omit indication_phase_min and add "indications" to sections to see all recorded indications.';
    expect(none.structuredContent).toMatchObject({
      indication_phase_min: 4,
      indications_status: 'complete',
      indications_total_count: 0,
      notice: noneNotice,
    });
    expect(textOf(none).split('\n')).toContain(`> ${noneNotice}`);
  });

  /** The floor's own clause when the indications were read: its recipe needs no sections step. */
  const READ_FLOOR_CLAUSE =
    'No indications reached phase 4 or higher for CHEMBL941. Omit indication_phase_min to see all recorded indications.';

  it.each([
    ['omitted', undefined, READ_FLOOR_CLAUSE],
    [
      'naming the indications',
      ['indications'] as const,
      `mechanisms and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 2 mechanism rows and 0 warning rows for this family. Add a list's name to sections to read it. ${READ_FLOOR_CLAUSE}`,
    ],
  ])(
    'keeps the floor clause as it was when sections is %s and the indications were read, on both surfaces',
    async (_label, sections, notice) => {
      fetchMock.mockImplementation(
        drugFamilyUpstream({ ...IMATINIB, indications: IMATINIB.indications.slice(0, 1) }),
      );
      const result = await runToolContract(chemblGetDrugInfo, {
        molecule_chembl_id: 'CHEMBL941',
        indication_phase_min: 4,
        ...(sections && { sections: [...sections] }),
      });
      expect(result.structuredContent).toMatchObject({
        indications: [],
        indications_status: 'complete',
        indications_total_count: 0,
        indications_rows_fetched: 0,
        notice,
      });
      expect(textOf(result).split('\n')).toContain(`> ${notice}`);
    },
  );

  it('reports a left-out list whose count failed as failed, its count unknown, on both surfaces', async () => {
    const family = drugFamilyUpstream(ROFECOXIB);
    fetchMock.mockImplementation((input: string) =>
      new URL(input).pathname.endsWith('/drug_warning.json')
        ? Promise.resolve(jsonResponse({ error_message: 'boom' }, REJECTED_STATUS))
        : family(input),
    );
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL122',
      sections: ['mechanisms'],
    });
    expect(result.structuredContent).toMatchObject({
      indications_status: 'truncated',
      indications_total_count: 1,
      warnings: [],
      warnings_status: 'failed',
      warnings_total_count: null,
      warnings_failure: 'upstream_error',
      // The flags never come from the warnings list.
      withdrawn: true,
      black_box_warning: true,
      notice:
        "Upstream fetch failed for warnings — that array is empty because ChEMBL returned an error or could not be reached, not because CHEMBL122 has none recorded. Re-call chembl_get_drug_info to retry. indications and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 1 indication row and an unknown number of warning rows for this family. Add a list's name to sections to read it.",
    });
    expect(textOf(result).split('\n')).toEqual(
      expect.arrayContaining([
        'warnings_status: failed | warnings_total_count: — | warnings_failure: upstream_error',
        '— not retrieved: ChEMBL returned an error or could not be reached, so this list is unknown, not empty. Re-call to retry.',
      ]),
    );
  });

  it('keeps page-cap wording to the list the page cap bounded, beside the lists left out', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 3 });
    onTestFinished(() => initChemblService(getServerConfig()));
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      sections: ['indications'],
    });
    expect(result.structuredContent).toMatchObject({
      mechanisms_status: 'truncated',
      mechanisms_total_count: 2,
      indications_status: 'truncated',
      indications_total_count: 5,
      indications_rows_fetched: 3,
      warnings_status: 'complete',
      warnings_total_count: 0,
      notice:
        "Only 2 indications were returned — the single-request page cap fetched 3 of the 5 indication rows ChEMBL records for this family, so up to 2 more indications are not reachable through this tool, and each shown indication's max_phase_for_ind and forms are lower bounds: the rows not fetched can raise a phase or add a form. mechanisms and warnings were left out by sections, so those arrays are empty without being read: ChEMBL records 2 mechanism rows and 0 warning rows for this family. Add a list's name to sections to read it.",
    });
    const lines = textOf(result).split('\n');
    expect(lines).toContain(
      'mechanisms_status: truncated | mechanisms_total_count: 2 — none read of the 2 rows ChEMBL records; the notice says why',
    );
    expect(lines).toContain(
      'indications_status: truncated | indications_total_count: 5 | indications_rows_fetched: 3 — showing 2; the page cap fetched 3 of the 5 rows, so up to 2 more were not returned, and the phases and forms shown are lower bounds',
    );
  });

  /**
   * format() cannot see sections, so a truncated list with no row read names no
   * cause: a full read whose total outran an empty page is one too, and only the
   * notice knows which. The classification on structuredContent stays as it was.
   */
  it.each([
    [5, '5 rows'],
    [1, '1 row'],
  ])(
    'renders a full read that returns no row under a total of %s without blaming sections, on both surfaces',
    async (total, rows) => {
      routeFetch([
        { match: '/molecule/', body: APPROVAL },
        { match: '/mechanism.json', body: { mechanisms: [], page_meta: { total_count: total } } },
        {
          match: '/drug_indication.json',
          body: { drug_indications: [], page_meta: { total_count: total } },
        },
      ]);
      const result = await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL25' });
      expect(requests()).toContain(
        `mechanism.json?parent_molecule_chembl_id=CHEMBL25&${MECHANISM_ONLY}&limit=1000`,
      );
      expect(result.structuredContent).toMatchObject({
        mechanisms: [],
        mechanisms_status: 'truncated',
        mechanisms_total_count: total,
        indications: [],
        indications_status: 'truncated',
        indications_total_count: total,
        indications_rows_fetched: 0,
        notice: expect.any(String),
      });
      const text = textOf(result);
      const lines = text.split('\n');
      expect(lines).toContain(`> ${(result.structuredContent as { notice: string }).notice}`);
      expect(lines).toContain(
        `mechanisms_status: truncated | mechanisms_total_count: ${total} — none read of the ${rows} ChEMBL records; the notice says why`,
      );
      expect(lines).toContain(
        `indications_status: truncated | indications_total_count: ${total} | indications_rows_fetched: 0 — none read of the ${rows} ChEMBL records; the notice says why`,
      );
      expect(text).not.toContain('sections');
    },
  );
});

describe('chembl_get_drug_info — output field descriptions', () => {
  it('describe the counts by what they report, never by the upstream paging field behind them', () => {
    const schema = JSON.stringify(z.toJSONSchema(chemblGetDrugInfo.output));
    expect(schema).not.toContain('page_meta');
    expect(schema).toContain(
      'Total mechanism rows ChEMBL holds for the molecule and its alternate forms. Exceeds the returned array length exactly when the status is \\"truncated\\".',
    );
  });

  it('say a withdrawn drug keeps phase 4 and where its withdrawal is read', () => {
    const { properties } = z.toJSONSchema(chemblGetDrugInfo.output) as {
      properties: Record<string, { description?: string }>;
    };
    for (const field of ['max_phase', 'first_approval']) {
      expect(properties[field]?.description).toContain('read withdrawn and warnings');
    }
    expect(properties.max_phase?.description).toContain('A drug withdrawn from a market keeps 4');
    expect(properties.withdrawn?.description).toContain('in at least one country');
    expect(chemblGetDrugInfo.description).toContain('Withdrawn drugs retain phase 4');
  });
});
