/**
 * @fileoverview Search cited metabolism records by drug, substrate, metabolite or enzyme.
 * @module mcp-server/tools/definitions/chembl-search-metabolism
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  clampLimit,
  LIMIT_CEILING,
  optionalChemblIdInput,
} from '@/mcp-server/input-normalization.js';
import { linkDestination, mdInline, mdNotice } from '@/mcp-server/markdown-text.js';
import { getChemblService } from '@/services/chembl/chembl-service.js';

const text = z.string().nullable();
const pathway = z
  .object({
    met_id: z.number().describe('Unique metabolism record ID.'),
    drug_chembl_id: text.describe('Drug form on the source record.'),
    substrate_chembl_id: text.describe('Substrate form converted in this step.'),
    substrate_name: text.describe('Recorded substrate name.'),
    metabolite_chembl_id: text.describe(
      'Product ID. Pass to chembl_get_drug_info for pharmacology.',
    ),
    metabolite_name: text.describe('Recorded product name.'),
    target_chembl_id: text.describe('Enzyme target ID for chembl_get_bioactivities.'),
    enzyme_name: text.describe('Enzyme name on this record.'),
    met_conversion: text.describe('Reported chemical transformation.'),
    met_comment: text.describe('Additional context recorded by ChEMBL.'),
    organism: text.describe('Organism in which the conversion was reported.'),
    pathway_id: z.number().nullable().describe('Pathway number, shared by multiple records.'),
    pathway_key: text.describe('Source-specific key for the pathway.'),
    refs: z
      .array(
        z
          .object({
            ref_type: text.describe('Source type, e.g. PMID.'),
            ref_id: text.describe('Source identifier.'),
            ref_url: text.describe('Link to the cited source.'),
          })
          .describe('One source cited by ChEMBL.'),
      )
      .describe('All citations recorded for this metabolism step.'),
  })
  .describe('One conversion record with the forms and enzyme ChEMBL names.');

const moleculeId = optionalChemblIdInput(
  'Supply a ChEMBL molecule ID from chembl_search_molecules.',
);

/** Search metabolism by role with optional family expansion on the input molecule only. */
export const chemblSearchMetabolism = tool('chembl_search_metabolism', {
  title: 'chembl-search-metabolism',
  description:
    'Find cited ChEMBL metabolism records. Supply at least one filter. A molecule matches as drug or substrate. All other filters must also match. Follow metabolite_chembl_id with chembl_get_drug_info or use it as molecule_chembl_id to trace subsequent steps. Use target_chembl_id with chembl_get_bioactivities for enzyme measurements.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    molecule_chembl_id: moleculeId.describe(
      'Drug or substrate ID, e.g. CHEMBL941. Matches the exact form by default.',
    ),
    include_alternate_forms: z
      .boolean()
      .optional()
      .describe(
        'With molecule_chembl_id, also match its family parent and other forms as drug or substrate. Defaults to false.',
      ),
    metabolite_chembl_id: moleculeId.describe('Exact product ID, e.g. CHEMBL3040018.'),
    target_chembl_id: optionalChemblIdInput(
      'Supply a ChEMBL target ID from chembl_search_targets.',
    ).describe('Exact enzyme target ID, e.g. CHEMBL2231.'),
    enzyme_name: z
      .string()
      .optional()
      .describe('Case-insensitive enzyme name substring, e.g. CYP3A4.'),
    organism: z
      .string()
      .optional()
      .describe('Exact organism name, case-insensitive, e.g. Homo sapiens.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LIMIT_CEILING)
      .optional()
      .describe('Maximum records this page, normally 25. Values over 100 are served at 100.'),
    cursor: z
      .string()
      .optional()
      .describe('Continue with nextCursor and the same filters. The limit may change.'),
  }),
  output: z.object({
    pathways: z
      .array(pathway)
      .describe('One row per distinct metabolism record, ordered by met_id.'),
    parent_chembl_id: z
      .string()
      .optional()
      .describe('Family parent used to expand the drug and substrate search, when resolved.'),
    nextCursor: z
      .string()
      .optional()
      .describe('Pass as cursor to read more records. Absent at the end.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Distinct matching metabolism records across all pages.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance for empty results, a clamped limit or an unresolved family.'),
  },
  enrichmentTrailer: { notice: { render: mdNotice } },
  errors: [
    {
      reason: 'missing_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'No molecule, metabolite, enzyme target, enzyme name or organism was supplied.',
      recovery:
        'Supply molecule_chembl_id from chembl_search_molecules or another metabolism filter.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The cursor is invalid or belongs to another search.',
      recovery: 'Use nextCursor with the same filters or omit cursor to start over.',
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
    const enzyme_name = input.enzyme_name?.trim() || undefined;
    const organism = input.organism?.trim() || undefined;
    if (
      !input.molecule_chembl_id &&
      !input.metabolite_chembl_id &&
      !input.target_chembl_id &&
      !enzyme_name &&
      !organism
    )
      throw ctx.fail(
        'missing_filter',
        'Supply a molecule, metabolite, enzyme target, enzyme name or organism.',
      );
    const { limit, notice } = clampLimit(input.limit ?? getServerConfig().defaultLimit, 100);
    const { totalCount, ...result } = await getChemblService().searchMetabolism(
      { ...input, enzyme_name, organism, limit, cursor: input.cursor?.trim() || undefined },
      ctx,
    );
    ctx.enrich({ totalCount });
    const notices = [];
    if (notice) notices.push(notice);
    if (input.molecule_chembl_id && input.include_alternate_forms && !result.parent_chembl_id)
      notices.push('ChEMBL has no molecule record for this ID. Only the exact ID was searched.');
    if (result.pathways.length === 0)
      notices.push(
        'No matching metabolism records on this page. Check the identifiers or broaden the filters.',
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return result;
  },
  format(result) {
    const value = (field: string | null) => mdInline(field ?? '—');
    const blocks = [];
    if (result.parent_chembl_id) blocks.push(`Family parent: ${mdInline(result.parent_chembl_id)}`);
    for (const row of result.pathways) {
      const lines = [
        `Record ${row.met_id} | drug ${value(row.drug_chembl_id)} | pathway ${row.pathway_id ?? '—'} | key ${value(row.pathway_key)}`,
        `Substrate: ${value(row.substrate_chembl_id)} ${value(row.substrate_name)} → metabolite: ${value(row.metabolite_chembl_id)} ${value(row.metabolite_name)}`,
        `Enzyme: ${value(row.enzyme_name)} | target ${value(row.target_chembl_id)} | organism ${value(row.organism)}`,
        `Conversion: ${value(row.met_conversion)} | comment: ${value(row.met_comment)}`,
      ];
      for (const ref of row.refs) {
        const link = ref.ref_url === null ? '—' : `[source](<${linkDestination(ref.ref_url)}>)`;
        lines.push(`Reference: ${value(ref.ref_type)} ${value(ref.ref_id)} — ${link}`);
      }
      if (!row.refs.length) lines.push('No references recorded.');
      blocks.push(lines.join('\n'));
    }
    if (result.nextCursor) blocks.push(`Continue with cursor="${result.nextCursor}".`);
    return [{ type: 'text', text: blocks.join('\n\n') || 'No matching records on this page.' }];
  },
});
