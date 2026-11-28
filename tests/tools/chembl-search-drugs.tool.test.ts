/**
 * @fileoverview Reverse drug-search request validation, evidence rendering and continuation.
 * @module tests/tools/chembl-search-drugs.tool
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblSearchDrugs } from '@/mcp-server/tools/definitions/chembl-search-drugs.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';

beforeAll(() => initChemblService(getServerConfig()));
afterEach(() => vi.unstubAllGlobals());

describe('chembl_search_drugs', () => {
  it.each([
    [{}, 'missing_filter'],
    [{ target_chembl_id: ' ', indication: '\t' }, 'missing_filter'],
    [{ target_chembl_id: 'ABL1' }, 'invalid_arguments'],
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
      notice: expect.stringContaining('broaden'),
    });
    expect(result.structuredContent).not.toHaveProperty('nextCursor');
    expect(result.content).toContainEqual({
      type: 'text',
      text: expect.stringContaining('broaden'),
    });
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
