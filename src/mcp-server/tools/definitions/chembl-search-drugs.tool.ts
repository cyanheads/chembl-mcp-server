/**
 * @fileoverview Find curated ChEMBL drug mechanisms and indications by target or disease.
 * @module mcp-server/tools/definitions/chembl-search-drugs
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { count } from '@/mcp-server/count-noun.js';
import {
  clampLimit,
  ID_LIST_CEILING,
  LIMIT_CEILING,
  optionalChemblIdInput,
  optionalChemblIdListInput,
} from '@/mcp-server/input-normalization.js';
import { mdInline, mdNotice } from '@/mcp-server/markdown-text.js';
import { getChemblService, ID_LOOKUP_CAP } from '@/services/chembl/chembl-service.js';
import { canonicalDiseaseQuery, ONTOLOGY_ID } from '@/services/chembl/drug-search.js';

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

const BASE_EMPTY_NOTICE =
  'No matching records on this page. Check the target or disease identifier or broaden the filters.';

/** Why an exact ontology-ID lookup can miss a disease ChEMBL does record. */
const ONTOLOGY_ID_HINT =
  "ChEMBL's efo_id holds IDs from several ontologies (EFO, MONDO, HP, Orphanet and others), so a disease can be recorded under a different ID than the one searched: search indication by the disease name, which matches MeSH headings and recorded ontology terms.";

/** The lowest max_phase_min accepted: ChEMBL's −1, clinical with the phase unknown. */
const PHASE_FLOOR = -1;

/** What a page with no matches reports, by the first condition that holds. */
function emptyPageNotice(page: {
  continued: boolean;
  /** The distinct targets searched: their count, and the lone ID when there is one. */
  searched: { count: number; lone: string | undefined };
  indication: string | undefined;
  maxPhaseMin: number | undefined;
  nextCursor: string | null;
}): string {
  if (page.nextCursor) return 'No matches in this window. Continue with nextCursor.';
  if (page.continued) return 'No further matches. The search is complete.';
  if (!page.indication) {
    // A floor at the minimum excludes no phase and leaves none lower to try.
    const floored = page.maxPhaseMin === undefined || page.maxPhaseMin <= PHASE_FLOOR;
    const phase = floored ? '' : ` at phase ${page.maxPhaseMin} or higher`;
    const lower = floored ? '' : ' or lower max_phase_min';
    return page.searched.lone
      ? `No mechanism is recorded on ${page.searched.lone}${phase}. Check the target ID${lower}. ChEMBL can file a drug's mechanism on a protein complex or family that contains the protein rather than its single-protein target: list those targets with chembl_search_targets by the protein's UniProt accession and pass their IDs in target_chembl_ids.`
      : `No mechanism is recorded on any of the ${page.searched.count} targets searched${phase}. Check the target IDs${lower}.`;
  }
  // The search routes the same canonical form to its exact efo_id lookup.
  const canonical = canonicalDiseaseQuery(page.indication);
  if (page.searched.count > 0 || !ONTOLOGY_ID.test(canonical)) return BASE_EMPTY_NOTICE;
  // A name in the underscore form (covid_19) was sent as an ID, so the notice says which.
  const readAs =
    canonical === page.indication
      ? ''
      : ` "${page.indication}" was read as the ontology ID ${canonical}.`;
  return `${BASE_EMPTY_NOTICE}${readAs} ${ONTOLOGY_ID_HINT}`;
}

export const chemblSearchDrugs = tool('chembl_search_drugs', {
  title: 'chembl-search-drugs',
  description: `Find drugs and clinical candidates with a curated mechanism for a target, a recorded indication for a disease, or both in the same molecule family. Supply a target from chembl_search_targets, a disease term or ontology ID, or both. ChEMBL can file a mechanism on a protein complex or family rather than on the single protein, so to cover a protein, pass every target chembl_search_targets returns for its UniProt accession in target_chembl_ids (the first ${ID_LOOKUP_CAP} distinct are searched). Each result represents a source record or matching pair, so a family may appear several times. Use parent_molecule_chembl_id with chembl_get_drug_info for warnings, cited evidence and withdrawal status.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    target_chembl_id: optionalChemblIdInput(
      'Supply a ChEMBL target ID from chembl_search_targets.',
    ).describe('Target with a recorded drug mechanism, e.g. CHEMBL1862.'),
    target_chembl_ids: optionalChemblIdListInput(
      'Supply ChEMBL target IDs from chembl_search_targets.',
    ).describe(
      `Targets searched as one set with target_chembl_id, e.g. ["CHEMBL1962", "CHEMBL2093872"]: a protein's single-protein target and the complexes and families that contain it, as chembl_search_targets lists them for its UniProt accession. Up to ${ID_LIST_CEILING}, any case; an empty list reads as omitted. The first ${ID_LOOKUP_CAP} distinct are searched and the rest come back in deferred_target_ids.`,
    ),
    indication: z
      .string()
      .optional()
      .describe(
        'Case-insensitive substring of a MeSH heading or EFO term, or an exact disease identifier such as D015464, MESH:D015464, or EFO:0000339. Pasted Unicode dashes, curly quotes, and non-breaking spaces match as their ASCII forms.',
      ),
    max_phase_min: z
      .number()
      .min(PHASE_FLOOR)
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
    deferred_target_ids: z
      .array(z.string())
      .optional()
      .describe(
        `Distinct target IDs past the first ${ID_LOOKUP_CAP}, not searched, in the order given. Pass them as target_chembl_ids in another call. Absent when none were deferred.`,
      ),
  }),
  enrichment: {
    totalCount: z
      .number()
      .nullable()
      .describe('Exact number of matching evidence rows when available. Null when unknown.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance for an empty page, a limit served at the cap, or target IDs deferred past the cap.',
      ),
  },
  enrichmentTrailer: { notice: { render: mdNotice } },
  errors: [
    {
      reason: 'missing_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Neither target nor indication was supplied.',
      recovery:
        'Supply target_chembl_id or target_chembl_ids from chembl_search_targets, or a disease term or ID in indication.',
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
    // The schema has trimmed and uppercased every target ID.
    const targets = new Set(input.target_chembl_ids);
    if (input.target_chembl_id) targets.add(input.target_chembl_id);
    if (targets.size === 0 && !indication)
      throw ctx.fail('missing_filter', 'Supply a target or an indication to search drug records.');
    const { limit, notice: limitNotice } = clampLimit(
      input.limit ?? getServerConfig().defaultLimit,
      100,
    );
    const cursor = input.cursor?.trim() || undefined;
    const result = await getChemblService().searchDrugs(
      {
        targetChemblId: input.target_chembl_id,
        targetChemblIds: input.target_chembl_ids,
        indication,
        maxPhaseMin: input.max_phase_min,
        limit,
        cursor,
      },
      ctx,
    );
    ctx.enrich({ totalCount: result.totalCount });
    const deferred = result.deferredTargetIds ?? [];
    const notices = [];
    if (limitNotice) notices.push(limitNotice);
    if (deferred.length > 0) {
      notices.push(
        `Not searched: ${count(deferred.length, 'target ID')} past the first ${ID_LOOKUP_CAP} distinct (deferred_target_ids). Pass them as target_chembl_ids in another call.`,
      );
    }
    if (result.items.length === 0) {
      notices.push(
        emptyPageNotice({
          continued: cursor !== undefined,
          searched: {
            count: targets.size - deferred.length,
            lone: targets.size === 1 ? [...targets][0] : undefined,
          },
          indication,
          maxPhaseMin: input.max_phase_min,
          nextCursor: result.nextCursor,
        }),
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      matches: result.items,
      ...(result.nextCursor && { nextCursor: result.nextCursor }),
      ...(deferred.length > 0 && { deferred_target_ids: deferred }),
    };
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
    if (result.deferred_target_ids) {
      text.push(`Deferred target IDs: ${mdInline(result.deferred_target_ids.join(', '))}`);
    }
    return [{ type: 'text', text: text.join('\n\n') || 'No matching records on this page.' }];
  },
});
