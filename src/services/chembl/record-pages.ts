/**
 * @fileoverview Validate ordered ChEMBL list pages before treating missing records as absent.
 * @module services/chembl/record-pages
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { CHEMBL_ID } from './molecule-identifiers.js';

type Params = Record<string, string | number | readonly string[] | undefined>;
/** The service supplies a sanitized list reader sharing one deadline across all pages. */
export type ReadRecords = (resource: string, params: Params) => Promise<unknown>;

/** A missing page or row cannot establish an empty result. */
export function incompletePage() {
  return serviceUnavailable('ChEMBL returned incomplete or inconsistent records.', {
    reason: 'upstream_unavailable',
    recovery: { hint: 'Retry the request shortly.' },
  });
}

const envelope = z.looseObject({
  page_meta: z.object({
    total_count: z.int().nonnegative(),
    offset: z.int().nonnegative().optional(),
  }),
});

/** Read a full window, rejecting wrong offsets and short pages before the reported end. */
export async function recordPage<T>(
  read: ReadRecords,
  resource: string,
  schema: z.ZodType<T[]>,
  params: Params & { limit: number; offset: number },
) {
  const key = `${resource}s`;
  const body = envelope.safeParse(await read(resource, params));
  if (!body.success) throw incompletePage();
  const { total_count: total, offset } = body.data.page_meta;
  const rows = schema.safeParse(body.data[key]);
  if (
    !rows.success ||
    (offset !== undefined && offset !== params.offset) ||
    rows.data.length !== Math.min(params.limit, Math.max(0, total - params.offset))
  )
    throw incompletePage();
  return { rows: rows.data, total };
}

const molecules = z.array(z.object({ molecule_chembl_id: z.string().regex(CHEMBL_ID) }));

/** Walk every exact match or every form under a parent. Reject repeated records and shifting totals. */
export async function moleculeIds(read: ReadRecords, filter: Params, limit: number) {
  const ids = new Set<string>();
  let total: number | undefined;
  do {
    const page = await recordPage(read, 'molecule', molecules, {
      ...filter,
      only: 'molecule_chembl_id',
      order_by: 'molecule_chembl_id',
      limit,
      offset: ids.size,
    });
    if (total !== undefined && total !== page.total) throw incompletePage();
    total = page.total;
    for (const { molecule_chembl_id: id } of page.rows) {
      if (ids.has(id)) throw incompletePage();
      ids.add(id);
    }
  } while (ids.size < total);
  return ids;
}
