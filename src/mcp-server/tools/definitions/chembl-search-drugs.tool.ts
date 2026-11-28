/**
 * @fileoverview Find curated ChEMBL drug mechanisms and indications by target or disease.
 * @module mcp-server/tools/definitions/chembl-search-drugs
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  clampLimit,
  LIMIT_CEILING,
  optionalChemblIdInput,
} from '@/mcp-server/input-normalization.js';
import { mdInline } from '@/mcp-server/markdown-text.js';
import { getChemblService } from '@/services/chembl/chembl-service.js';

const formFields = {
  molecule_chembl_id: z.string().describe('Form on which ChEMBL filed this source record.'),
  pref_name: z.string().nullable().describe('Preferred name of this form, when available.'),
  molecule_max_phase: z
    .number()
    .nullable()
    .describe('Highest clinical phase recorded for this form across indications.'),
};

const Match = z
  .object({
    parent_molecule_chembl_id: z.string().describe('Family parent. Pass to chembl_get_drug_info.'),
    mechanism: z
      .object({
        ...formFields,
        mec_id: z.number().describe('ChEMBL mechanism record ID.'),
        target_chembl_id: z.string().nullable().describe('Target of the mechanism.'),
        action_type: z.string().nullable().describe('Curated action, such as INHIBITOR.'),
        mechanism_of_action: z.string().nullable().describe('Mechanism as recorded by ChEMBL.'),
        max_phase: z.number().nullable().describe('Clinical phase on this mechanism record.'),
      })
      .nullable()
      .describe('Matching mechanism record when searching by target.'),
    indication: z
      .object({
        ...formFields,
        drugind_id: z.number().describe('ChEMBL indication record ID.'),
        mesh_id: z.string().nullable().describe('MeSH descriptor ID.'),
        mesh_heading: z.string().nullable().describe('MeSH heading.'),
        efo_id: z.string().nullable().describe('Disease ontology ID recorded in the EFO field.'),
        efo_term: z.string().nullable().describe('Recorded disease ontology term.'),
        max_phase_for_ind: z
          .number()
          .nullable()
          .describe('Highest phase for this form and indication.'),
      })
      .nullable()
      .describe('Matching indication record when searching by disease.'),
  })
  .describe('One source record, or a pair of source records linked by family parent.');

export const chemblSearchDrugs = tool('chembl_search_drugs', {
  title: 'chembl-search-drugs',
  description:
    'Find drugs and clinical candidates with a curated mechanism for a target, a recorded indication for a disease, or both in the same molecule family. Supply a target from chembl_search_targets, a disease term or ontology ID, or both. Each result represents a source record or matching pair, so a family may appear several times. Use parent_molecule_chembl_id with chembl_get_drug_info for warnings, cited evidence and withdrawal status.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    target_chembl_id: optionalChemblIdInput(
      'Supply a ChEMBL target ID from chembl_search_targets.',
    ).describe('Target with a recorded drug mechanism, e.g. CHEMBL1862.'),
    indication: z
      .string()
      .optional()
      .describe(
        'Case-insensitive substring of a MeSH heading or EFO term, or an exact disease identifier such as D015464 or EFO:0000339.',
      ),
    max_phase_min: z
      .number()
      .min(-1)
      .max(4)
      .optional()
      .describe(
        'Minimum phase for each selected record. Phase 4 includes drugs withdrawn after approval.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LIMIT_CEILING)
      .optional()
      .describe('Maximum evidence rows this page, up to 100.'),
    cursor: z
      .string()
      .optional()
      .describe(
        'Continuation from nextCursor. Resend the same target, indication and phase floor.',
      ),
  }),
  output: z.object({
    matches: z
      .array(Match)
      .describe('Matching source records or pairs. An empty page with a cursor can be continued.'),
    nextCursor: z
      .string()
      .optional()
      .describe('Continuation for the next page. Absent at the end.'),
  }),
  enrichment: {
    totalCount: z
      .number()
      .nullable()
      .describe('Exact number of matching evidence rows when available. Null when unknown.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance for an empty page or a limit served at the cap.'),
  },
  errors: [
    {
      reason: 'missing_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Neither target nor indication was supplied.',
      recovery:
        'Supply target_chembl_id from chembl_search_targets or a disease term or ID in indication.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The cursor is invalid or belongs to a different query.',
      recovery:
        'Use the nextCursor from the previous page with its target, indication and phase filters.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ChEMBL rate-limits the upstream request.',
      recovery: 'Wait a few seconds and retry.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const indication = input.indication?.trim() || undefined;
    if (!input.target_chembl_id && !indication)
      throw ctx.fail('missing_filter', 'Supply a target or an indication to search drug records.');
    const { limit, notice: limitNotice } = clampLimit(
      input.limit ?? getServerConfig().defaultLimit,
      100,
    );
    const result = await getChemblService().searchDrugs(
      {
        targetChemblId: input.target_chembl_id,
        indication,
        maxPhaseMin: input.max_phase_min,
        limit,
        cursor: input.cursor?.trim() || undefined,
      },
      ctx,
    );
    ctx.enrich({ totalCount: result.totalCount });
    const notices = [];
    if (limitNotice) notices.push(limitNotice);
    if (result.items.length === 0) {
      notices.push(
        result.nextCursor
          ? 'No matches in this window. Continue with nextCursor.'
          : 'No matching records on this page. Check the target or disease identifier or broaden the filters.',
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { matches: result.items, ...(result.nextCursor && { nextCursor: result.nextCursor }) };
  },
  format(result) {
    const text = result.matches.map(({ parent_molecule_chembl_id, mechanism, indication }) => {
      const lines = [`Family: ${mdInline(parent_molecule_chembl_id)}`];
      if (mechanism) {
        lines.push(
          `Mechanism ${mechanism.mec_id}: ${mdInline(mechanism.molecule_chembl_id)} | ${mdInline(mechanism.pref_name ?? '—')} | molecule phase ${mechanism.molecule_max_phase ?? '—'} | target ${mdInline(mechanism.target_chembl_id ?? '—')} | ${mdInline(mechanism.action_type ?? '—')} | ${mdInline(mechanism.mechanism_of_action ?? '—')} | mechanism phase ${mechanism.max_phase ?? '—'}`,
        );
      }
      if (indication) {
        lines.push(
          `Indication ${indication.drugind_id}: ${mdInline(indication.molecule_chembl_id)} | ${mdInline(indication.pref_name ?? '—')} | molecule phase ${indication.molecule_max_phase ?? '—'} | MeSH ${mdInline(indication.mesh_id ?? '—')} · ${mdInline(indication.mesh_heading ?? '—')} | EFO ${mdInline(indication.efo_id ?? '—')} · ${mdInline(indication.efo_term ?? '—')} | indication phase ${indication.max_phase_for_ind ?? '—'}`,
        );
      }
      return lines.join('\n');
    });
    if (result.nextCursor) text.push(`Continue with cursor="${result.nextCursor}".`);
    return [{ type: 'text', text: text.join('\n\n') || 'No matching records on this page.' }];
  },
});
