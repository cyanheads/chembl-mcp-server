/**
 * @fileoverview Structural alert assignment completeness, exact lookups and SMARTS rendering.
 * @module tests/tools/chembl-get-structural-alerts.tool
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblGetStructuralAlerts as tool } from '@/mcp-server/tools/definitions/chembl-get-structural-alerts.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { codeSpans, parseMarkdown } from '../_commonmark.js';

beforeEach(() => initChemblService(getServerConfig()));
afterEach(() => vi.unstubAllGlobals());
const text = (r: Awaited<ReturnType<typeof runToolContract>>) =>
  r.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
// The wire accepts the singular key before parsing the canonical list input.
const wireTool: Parameters<typeof runToolContract>[0] = tool;
const molecules = (...ids: string[]) =>
  Response.json({
    molecules: ids.map((molecule_chembl_id) => ({ molecule_chembl_id })),
    page_meta: { total_count: ids.length },
  });
const assignment = (id: number) => ({
  cpd_str_alert_id: id,
  molecule_chembl_id: 'CHEMBL3353410',
  alert: {
    alert_id: id + 100,
    alert_name: 'acrylate',
    alert_set: { set_name: 'BMS', priority: 7 },
    smarts: '[CH2]=[C;!$(C-N);!$(C-O)]C(=O)',
  },
});
const alerts = (rows: unknown[], total = rows.length) =>
  Response.json({
    compound_structural_alerts: rows,
    page_meta: { total_count: total },
  });
describe('chembl_get_structural_alerts', () => {
  it('retains order, verifies exact forms, and walks all assignments under the same set filter', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    const reads: URLSearchParams[] = [];
    const ids = ['CHEMBL25', 'CHEMBL941', 'CHEMBL3353410'];
    const patterns = ['[CH2]=[C;!$(C-N);!$(C-O)]C(=O)', '[*](C)[#6]', 'C\\C=C\\C'];
    vi.stubGlobal('fetch', (input: string) => {
      const { pathname, searchParams: q } = new URL(input);
      reads.push(q);
      const offset = Number(q.get('offset'));
      if (pathname.endsWith('molecule.json'))
        return Response.json({
          molecules: [{ molecule_chembl_id: ids[offset] }],
          page_meta: { total_count: 3 },
        });
      const row = assignment(offset + 1);
      return alerts([{ ...row, alert: { ...row.alert, smarts: patterns[offset] } }], 3);
    });
    const result = await runToolContract(tool, {
      molecule_chembl_ids: [
        ' chembl3353410 ',
        'CHEMBL25',
        'chembl25',
        'CHEMBL987654321',
        'CHEMBL941',
      ],
      alert_set: ' bms ',
    });
    expect(result.structuredContent).toMatchObject({
      alert_set: 'bms',
      deferred_ids: [],
      not_found_ids: ['CHEMBL987654321'],
      notice: expect.stringContaining('not_found_ids'),
      results: [
        {
          molecule_chembl_id: 'CHEMBL3353410',
          alerts: [
            {
              alert_id: 101,
              alert_name: 'acrylate',
              set_name: 'BMS',
              priority: 7,
              smarts: patterns[0],
            },
            { alert_id: 102, smarts: patterns[1] },
            { alert_id: 103, smarts: patterns[2] },
          ],
        },
        { molecule_chembl_id: 'CHEMBL25', alerts: [] },
        { molecule_chembl_id: 'CHEMBL941', alerts: [] },
      ],
    });
    expect(reads).toHaveLength(6);
    expect(reads[0]?.get('molecule_chembl_id__in')).toBe(
      'CHEMBL3353410,CHEMBL25,CHEMBL987654321,CHEMBL941',
    );
    for (const q of reads.slice(3))
      expect(Object.fromEntries(q)).toMatchObject({
        molecule_chembl_id__in: 'CHEMBL3353410,CHEMBL25,CHEMBL941',
        alert__alert_set__set_name__iexact: 'bms',
        order_by: 'cpd_str_alert_id',
        limit: '1',
      });
    expect(codeSpans(text(result))).toEqual(patterns);
    const visible = parseMarkdown(text(result)).text;
    for (const value of [
      'CHEMBL3353410',
      'CHEMBL25',
      'CHEMBL941',
      'CHEMBL987654321',
      'No matching alerts reported',
      'BMS',
      'priority 7',
      'acrylate',
      '101',
      'bms',
    ])
      expect(visible).toContain(value);
  });
  it('repairs the singular ID and preserves absent metadata', async () => {
    const fetch = vi
      .fn()
      .mockReturnValueOnce(molecules('CHEMBL25'))
      .mockReturnValueOnce(
        alerts([{ cpd_str_alert_id: 1, molecule_chembl_id: 'CHEMBL25', alert: { alert_id: 5 } }]),
      );
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(wireTool, {
      molecule_chembl_id: ' chembl25 ',
      alert_set: ' ',
    });
    expect(result.structuredContent).toMatchObject({
      results: [
        {
          molecule_chembl_id: 'CHEMBL25',
          alerts: [{ alert_id: 5, smarts: null, set_name: null, priority: null, alert_name: null }],
        },
      ],
    });
    expect(result.structuredContent).not.toHaveProperty('alert_set');
    expect(text(result)).toContain('priority —');
    expect(
      new URL(fetch.mock.calls[1]?.[0]).searchParams.has('alert__alert_set__set_name__iexact'),
    ).toBe(false);
  });
  it('distinguishes unknown and deferred IDs, with no unscoped alert read', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `CHEMBL${index + 1}`);
    const fetch = vi.fn((_input: string) => molecules());
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool, {
      molecule_chembl_ids: ['chembl1', ...ids, 'CHEMBL101'],
    });
    expect(result.structuredContent).toMatchObject({
      results: [],
      not_found_ids: ids.slice(0, 100),
      deferred_ids: ['CHEMBL101'],
      notice: expect.stringContaining('deferred_ids'),
    });
    expect(text(result)).toContain('Deferred: CHEMBL101');
    expect(text(result)).toContain('100');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(fetch.mock.calls[0]?.[0] ?? '').searchParams.get('molecule_chembl_id__in')).toBe(
      ids.slice(0, 100).join(','),
    );
  });
  it.each([[], ['bad'], Array(1001).fill('CHEMBL25')].map((ids) => ({ ids })))(
    'rejects an invalid batch before reading',
    async ({ ids }) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const result = await runToolContract(tool, { molecule_chembl_ids: ids });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['short', () => alerts([], 2)],
    ['duplicate', () => alerts([assignment(1)], 2)],
    ['changed total', () => alerts([assignment(2)], 3)],
    ['malformed', () => alerts([{ alert: 'secret' }], 2)],
    ['foreign', () => alerts([{ ...assignment(2), molecule_chembl_id: 'CHEMBL1' }], 2)],
    ['missing route', () => new Response('secret', { status: 404 })],
  ] as const)('fails the entire batch after a %s second page', async (_label, second) => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(molecules('CHEMBL3353410'))
        .mockReturnValueOnce(alerts([assignment(1)], 2))
        .mockImplementationOnce(second),
    );
    const result = await runToolContract(tool, { molecule_chembl_ids: ['CHEMBL3353410'] });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(text(result)).not.toContain('acrylate');
  });
  it('stops the page walk on cancellation', async () => {
    initChemblService({ ...getServerConfig(), maxPageSize: 1 });
    const abort = new AbortController();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(molecules('CHEMBL3353410'))
      .mockImplementationOnce(() => {
        abort.abort(new DOMException('Lookup cancelled.', 'AbortError'));
        return alerts([assignment(1)], 2);
      });
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(
      tool,
      { molecule_chembl_ids: ['CHEMBL3353410'] },
      { context: { signal: abort.signal } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toContain('Lookup cancelled.');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('preserves rate limit recovery from the second endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(molecules('CHEMBL25'))
        .mockImplementation(
          () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
        ),
    );
    const result = await runToolContract(tool, { molecule_chembl_ids: ['CHEMBL25'] });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'rate_limited', recovery: { hint: expect.stringContaining('retry') } },
      },
    });
    expect(text(result)).toContain('retry');
  });
});
