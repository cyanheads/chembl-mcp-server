/**
 * @fileoverview Ordered union of ChEMBL drug and substrate metabolism records.
 * @module services/chembl/metabolism
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { invalidParams } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { CHEMBL_ID } from './molecule-identifiers.js';
import { incompletePage, moleculeIds, type ReadRecords, recordPage } from './record-pages.js';
import { normalizeSearchText } from './search-text.js';

/** Exact role filters and a continuation bound to the same search, independent of page size. */
export interface MetabolismOptions {
  cursor?: string | undefined;
  enzyme_name?: string | undefined;
  include_alternate_forms?: boolean | undefined;
  limit: number;
  metabolite_chembl_id?: string | undefined;
  molecule_chembl_id?: string | undefined;
  organism?: string | undefined;
  target_chembl_id?: string | undefined;
}

const text = z
  .string()
  .nullish()
  .transform((value) => value?.trim() || null);
const reference = z.object({ ref_type: text, ref_id: text, ref_url: text });
const records = z
  .object({
    met_id: z.int().positive(),
    drug_chembl_id: text,
    substrate_chembl_id: text,
    substrate_name: text,
    metabolite_chembl_id: text,
    metabolite_name: text,
    target_chembl_id: text,
    enzyme_name: text,
    met_conversion: text,
    met_comment: text,
    organism: text,
    pathway_id: z
      .int()
      .nullish()
      .transform((value) => value ?? null),
    pathway_key: text,
    metabolism_refs: z.array(reference).nullish(),
  })
  .transform(({ metabolism_refs, ...fields }) => ({ ...fields, refs: metabolism_refs ?? [] }))
  .array();

const anchors = z
  .object({
    molecule_chembl_id: z.string(),
    molecule_hierarchy: z
      .object({ parent_chembl_id: z.string().regex(CHEMBL_ID).nullable() })
      .nullable(),
  })
  .array();

async function family(read: ReadRecords, id: string, maxPageSize: number) {
  const page = await recordPage(read, 'molecule', anchors, {
    molecule_chembl_id: id,
    only: 'molecule_chembl_id,molecule_hierarchy',
    limit: 1,
    offset: 0,
  });
  const row = page.rows[0];
  if (!row) return { ids: id, parent: null };
  if (page.total !== 1 || row.molecule_chembl_id !== id) throw incompletePage();
  const parent = row.molecule_hierarchy?.parent_chembl_id ?? id;
  const forms = await moleculeIds(
    read,
    { molecule_hierarchy__parent_chembl_id: parent },
    maxPageSize,
  );
  forms.add(parent);
  forms.add(id);
  return { ids: [...forms].join(','), parent };
}

const index = z.int().nonnegative();
const position = z.object({
  offset: index,
  drug: index,
  substrate: index,
  last: index,
  query: z.string(),
});
function invalidCursor() {
  return invalidParams('This cursor does not belong to this metabolism search.', {
    reason: 'invalid_cursor',
    recovery: { hint: 'Use nextCursor with the same filters or omit cursor to start over.' },
  });
}

/** Advance both positions on a tie, including a tie that fills the page. */
export async function searchMetabolism(
  read: ReadRecords,
  options: MetabolismOptions,
  maxPageSize: number,
  ctx: Context,
) {
  const id = options.molecule_chembl_id;
  const filters = {
    metabolite_chembl_id: options.metabolite_chembl_id,
    target_chembl_id: options.target_chembl_id,
    enzyme_name__icontains: options.enzyme_name
      ? normalizeSearchText(options.enzyme_name)
      : undefined,
    organism__iexact: options.organism ? normalizeSearchText(options.organism) : undefined,
  };
  const query = JSON.stringify([
    'chembl_search_metabolism',
    id,
    options.include_alternate_forms ?? false,
    filters,
  ]);
  const parsed = position.safeParse(
    options.cursor
      ? decodeCursor(options.cursor, ctx)
      : { offset: 0, drug: 0, substrate: 0, last: 0, query },
  );
  if (!parsed.success || parsed.data.query !== query) throw invalidCursor();
  const { drug, substrate, offset, last } = parsed.data;
  if (Math.max(drug, substrate) > offset || drug + substrate < offset || (!id && substrate !== 0))
    throw invalidCursor();
  const scope =
    id && options.include_alternate_forms
      ? await family(read, id, maxPageSize)
      : { ids: id, parent: null };
  const limit = Math.min(options.limit, maxPageSize);
  const page = (start: number, drugIds?: string, substrateIds?: string, size = limit) =>
    recordPage(read, 'metabolism', records, {
      ...filters,
      drug_chembl_id__in: drugIds,
      substrate_chembl_id__in: substrateIds,
      order_by: 'met_id',
      limit: size,
      offset: start,
    });
  const [left, right, shared] = await Promise.all([
    page(drug, scope.ids),
    id ? page(substrate, undefined, scope.ids) : { rows: [], total: 0 },
    id ? page(0, scope.ids, scope.ids, 1) : { total: 0 },
  ]);
  if (shared.total > Math.min(left.total, right.total)) throw incompletePage();
  const totalCount = left.total + right.total - shared.total;
  const pathways: z.output<typeof records> = [];
  let i = 0;
  let j = 0;
  let previous = last;
  while (pathways.length < limit) {
    const a = left.rows[i];
    const b = right.rows[j];
    const row = a && (!b || a.met_id <= b.met_id) ? a : b;
    if (!row) break;
    if (row.met_id <= previous) throw incompletePage();
    previous = row.met_id;
    if (a?.met_id === previous) i++;
    if (b?.met_id === previous) j++;
    pathways.push(row);
  }
  const next = offset + pathways.length;
  const more = drug + i < left.total || substrate + j < right.total;
  if (
    pathways.length !== Math.min(limit, Math.max(0, totalCount - offset)) ||
    more !== next < totalCount
  )
    throw incompletePage();
  return {
    pathways,
    totalCount,
    ...(scope.parent && { parent_chembl_id: scope.parent }),
    ...(more && {
      nextCursor: encodeCursor({
        offset: next,
        drug: drug + i,
        substrate: substrate + j,
        last: previous,
        query,
        limit,
      }),
    }),
  };
}
