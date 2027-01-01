/**
 * @fileoverview Report structural alerts for exact molecule forms.
 * @module mcp-server/tools/definitions/chembl-get-structural-alerts
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { count } from '@/mcp-server/count-noun.js';
import { chemblIdListInput, ID_LIST_CEILING } from '@/mcp-server/input-normalization.js';
import { mdInline, mdNotice } from '@/mcp-server/markdown-text.js';
import { getChemblService, ID_LOOKUP_CAP } from '@/services/chembl/chembl-service.js';

const alert = z
  .object({
    alert_id: z.number().describe('ChEMBL structural alert identifier.'),
    alert_name: z.string().nullable().describe('Name of the reported pattern.'),
    set_name: z.string().nullable().describe('Name of the alert set containing this pattern.'),
    smarts: z.string().nullable().describe('SMARTS pattern as recorded by ChEMBL.'),
    priority: z.number().nullable().describe('Priority ChEMBL assigns to the alert set.'),
  })
  .describe('A reported alert assignment.');

/** Read every assignment in the requested set, keeping known molecules without matches. */
export const chemblGetStructuralAlerts = tool('chembl_get_structural_alerts', {
  title: 'chembl-get-structural-alerts',
  description: `Look up ChEMBL structural alerts for exact molecule forms from chembl_get_bioactivities or chembl_search_molecules. Checks the first ${ID_LOOKUP_CAP} distinct IDs. An empty alerts list means ChEMBL reports no matching alerts under the selected filter. It establishes neither screening coverage nor safety.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    molecule_chembl_ids: chemblIdListInput(
      'Supply ChEMBL molecule IDs from chembl_search_molecules.',
    ).describe(
      `1–${ID_LIST_CEILING} molecule IDs in any case, e.g. ["CHEMBL3353410", "CHEMBL25"]. Repeats collapse to the first occurrence. Use molecule_chembl_id for one ID.`,
    ),
    alert_set: z
      .string()
      .optional()
      .describe('Exact set name, case-insensitive, e.g. BMS or Dundee. Omit for all sets.'),
  }),
  inputAliases: { molecule_chembl_id: 'molecule_chembl_ids' },
  output: z.object({
    results: z
      .array(
        z
          .object({
            molecule_chembl_id: z.string().describe('Exact molecule form checked.'),
            alerts: z
              .array(alert)
              .describe(
                'All matching assignments in ascending assignment ID order. Empty when none are reported.',
              ),
          })
          .describe('One molecule and its matching alerts.'),
      )
      .describe('Known molecules in request order.'),
    alert_set: z
      .string()
      .optional()
      .describe('Set name searched, absent when all sets were included.'),
    not_found_ids: z.array(z.string()).describe('Checked IDs with no ChEMBL molecule record.'),
    deferred_ids: z
      .array(z.string())
      .describe(
        `Distinct IDs past the first ${ID_LOOKUP_CAP}. Pass these as molecule_chembl_ids in another call.`,
      ),
  }),
  enrichment: { notice: z.string().optional().describe('Guidance on unknown or deferred IDs.') },
  enrichmentTrailer: { notice: { render: mdNotice } },
  errors: [
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ChEMBL rate-limits the upstream request.',
      recovery: 'Wait a few seconds and retry.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const result = await getChemblService().getStructuralAlerts(input, ctx);
    const notices = [];
    if (result.not_found_ids.length)
      notices.push(
        `No molecule record for ${count(result.not_found_ids.length, 'ID')}. Check not_found_ids with chembl_search_molecules.`,
      );
    if (result.deferred_ids.length)
      notices.push(
        `${count(result.deferred_ids.length, 'ID')} past the first ${ID_LOOKUP_CAP} distinct. Pass deferred_ids as molecule_chembl_ids in another call.`,
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return result;
  },
  format(result) {
    const blocks = [`Alert set: ${result.alert_set ? mdInline(result.alert_set) : 'all sets'}`];
    for (const row of result.results) {
      const lines = [mdInline(row.molecule_chembl_id)];
      for (const item of row.alerts) {
        const pattern = item.smarts === null ? '—' : markdown().inlineCode(item.smarts).build();
        lines.push(
          `Alert ${item.alert_id}: ${mdInline(item.alert_name ?? '—')} | set ${mdInline(item.set_name ?? '—')} | priority ${item.priority ?? '—'} | SMARTS ${pattern}`,
        );
      }
      if (!row.alerts.length) lines.push('No matching alerts reported.');
      blocks.push(lines.join('\n'));
    }
    blocks.push(
      `Not found: ${mdInline(result.not_found_ids.join(', ') || 'none')}\nDeferred: ${mdInline(result.deferred_ids.join(', ') || 'none')}`,
    );
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
