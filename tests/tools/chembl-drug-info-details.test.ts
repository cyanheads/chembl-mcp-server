/**
 * @fileoverview Drug-info source selection and mechanism details through the MCP contract.
 * @module tests/tools/chembl-drug-info-details
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblGetDrugInfo } from '@/mcp-server/tools/definitions/chembl-get-drug-info.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { parseMarkdown } from '../_commonmark.js';
import { drugFamilyUpstream, ROFECOXIB } from '../_fake-drug-family-upstream.js';

const input = { molecule_chembl_id: 'CHEMBL122', indication_phase_min: 4 };
const ref = { ref_type: 'PubMed', ref_id: '123', ref_url: 'https://example.org/123' };
const family = {
  ...ROFECOXIB,
  mechanisms: [{ ...ROFECOXIB.mechanisms[0], mechanism_refs: [ref] }],
  indications: [{ ...ROFECOXIB.indications[0], indication_refs: [ref] }],
};
const fetchMock = vi.fn(drugFamilyUpstream(family));

beforeAll(() => {
  initChemblService(getServerConfig());
});

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function markdown(result: Awaited<ReturnType<typeof runToolContract>>) {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

it('distinguishes cited and uncited records across all three lists by default', async () => {
  const result = await runToolContract(chemblGetDrugInfo, input);
  expect(result.structuredContent).toMatchObject({
    mechanisms: [{ refs: [ref] }],
    indications: [{ refs: [ref] }],
    warnings: [
      { refs: [] },
      {
        refs: expect.arrayContaining([
          {
            ref_type: 'PubMed',
            ref_id: '21574210',
            ref_url: 'http://europepmc.org/abstract/MED/21574210',
          },
        ]),
      },
    ],
  });
  expect(markdown(result).match(/no source recorded/g)).toHaveLength(1);
  expect(markdown(result).split(ref.ref_url)).toHaveLength(3);
});

it('keeps the default answer intact on explicit opt-in, and projects citations out on opt-out', async () => {
  const original = await runToolContract(chemblGetDrugInfo, input);
  const cited = await runToolContract(chemblGetDrugInfo, { ...input, include_refs: true });
  expect(cited.structuredContent).toEqual(original.structuredContent);
  expect(cited.content).toEqual(original.content);
  expect(cited.structuredContent).not.toHaveProperty('refs_omitted');
  fetchMock.mockClear();
  const result = await runToolContract(chemblGetDrugInfo, { ...input, include_refs: false });
  expect(result.structuredContent).toMatchObject({
    refs_omitted: true,
    mechanisms: [{ refs: [], target_chembl_id: 'CHEMBL230' }],
    indications: [{ refs: [], forms: [{ molecule_chembl_id: 'CHEMBL122', max_phase_for_ind: 4 }] }],
    warnings: [{ refs: [] }, { refs: [], warning_year: 2004 }],
    withdrawn: true,
    black_box_warning: true,
    notice: expect.stringContaining('include_refs'),
  });
  const text = markdown(result);
  expect(text).toContain('refs_omitted: true');
  expect(text).toContain('include_refs');
  expect(text).not.toMatch(/no source recorded|PubMed|example\.org|21574210/);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  for (const [url] of fetchMock.mock.calls) {
    const request = new URL(String(url));
    if (request.pathname.includes('/molecule')) continue;
    expect(request.searchParams.get('only')).toBeTruthy();
    expect(request.searchParams.get('only')).not.toContain('_refs');
  }
});

it('preserves partial variants, sparse flags and literal comments without exposing the sequence', async () => {
  const note = 'EGFR [x](y)\n# *mutant* <br>';
  const row = family.mechanisms[0];
  fetchMock.mockImplementation(
    drugFamilyUpstream({
      ...family,
      mechanisms: [
        {
          ...row,
          direct_interaction: 0,
          variant_sequence: { mutation: 'T790M', sequence: 'SECRETSEQ' },
          mechanism_comment: note,
        },
        {
          ...row,
          direct_interaction: 1,
          variant_sequence: { accession: 'P00533' },
          binding_site_comment: 'domain [3]',
          selectivity_comment: 'M3 selective',
        },
        { ...row, variant_sequence: null },
      ],
    }),
  );
  const result = await runToolContract(chemblGetDrugInfo, { ...input, include_refs: false });
  expect(result.structuredContent).toMatchObject({
    mechanisms: [
      {
        direct_interaction: false,
        variant_mutation: 'T790M',
        variant_accession: null,
        mechanism_comment: note,
        selectivity_comment: null,
        binding_site_comment: null,
      },
      {
        direct_interaction: true,
        variant_mutation: null,
        variant_accession: 'P00533',
        binding_site_comment: 'domain [3]',
        selectivity_comment: 'M3 selective',
      },
      { direct_interaction: null, variant_mutation: null, variant_accession: null },
    ],
  });
  const { text, nodes } = parseMarkdown(markdown(result));
  for (const value of [
    note,
    'T790M',
    'P00533',
    'domain [3]',
    'M3 selective',
    'direct_interaction: false',
    'direct_interaction: true',
  ])
    expect(text).toContain(value);
  expect(nodes.has('link')).toBe(false);
  expect(JSON.stringify(result)).not.toContain('SECRETSEQ');
});

it('combines omitted references with failed, filtered-empty and count-only lists', async () => {
  const route = drugFamilyUpstream({ ...family, indications: [] });
  fetchMock.mockImplementation((url) =>
    String(url).includes('/mechanism.json')
      ? Promise.resolve(new Response('{}', { status: 400 }))
      : route(url),
  );
  const result = await runToolContract(chemblGetDrugInfo, {
    ...input,
    include_refs: false,
    sections: ['mechanisms', 'indications'],
  });
  expect(result.structuredContent).toMatchObject({
    mechanisms_status: 'failed',
    mechanisms_total_count: null,
    indications_status: 'complete',
    indications_total_count: 0,
    warnings_status: 'truncated',
    warnings_total_count: 2,
  });
  for (const fragment of [
    'include_refs',
    'failed for mechanisms',
    'No indications reached phase 4',
    'left out by sections',
  ]) {
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(fragment) });
    expect(markdown(result)).toContain(fragment);
  }
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toContainEqual(
    expect.stringContaining('only=warning_id&limit=1'),
  );
});

it('rejects an invalid citation selector before the first request', async () => {
  const invalid: Record<string, unknown> = { include_refs: 'sometimes' };
  const result = await runToolContract(chemblGetDrugInfo, { ...input, ...invalid });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: -32602, data: { reason: 'invalid_arguments' } },
  });
  expect(markdown(result)).toContain('include_refs');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('keeps an absent list or unusable count distinct from a confirmed empty list', async () => {
  const route = drugFamilyUpstream(family);
  fetchMock.mockImplementation((url) => {
    const path = String(url);
    if (path.includes('/mechanism.json'))
      return Promise.resolve(Response.json({ page_meta: { total_count: 0 } }));
    if (path.includes('/drug_indication.json'))
      return Promise.resolve(Response.json({ drug_indications: [] }));
    if (path.includes('/drug_warning.json'))
      return Promise.resolve(Response.json({ drug_warnings: [], page_meta: { total_count: 0 } }));
    return route(url);
  });
  const result = await runToolContract(chemblGetDrugInfo, input);
  expect(result.structuredContent).toMatchObject({
    mechanisms_status: 'failed',
    mechanisms_total_count: null,
    indications_status: 'failed',
    indications_total_count: null,
    warnings_status: 'complete',
    warnings_total_count: 0,
  });
  expect(markdown(result)).toContain('failed for mechanisms and indications');
  expect(markdown(result)).not.toContain('No indications reached');
});
