/**
 * @fileoverview Complete structural alert assignments for exact molecule IDs.
 * @module services/chembl/structural-alerts
 */
import { z } from '@cyanheads/mcp-ts-core';
import { incompletePage, moleculeIds, type ReadRecords, recordPage } from './record-pages.js';

/** Canonical identifiers in caller order, with an optional set name. */
export interface StructuralAlertOptions {
  alert_set?: string | undefined;
  molecule_chembl_ids: readonly string[];
}

const text = z
  .string()
  .nullish()
  .transform((value) => value ?? null);
const assignments = z
  .object({
    cpd_str_alert_id: z.int().positive(),
    molecule_chembl_id: z.string(),
    alert: z.object({
      alert_id: z.int().positive(),
      alert_name: text,
      smarts: text,
      alert_set: z.object({ set_name: text, priority: z.int().nullish() }).nullish(),
    }),
  })
  .transform(({ cpd_str_alert_id, molecule_chembl_id, alert }) => ({
    cpd_str_alert_id,
    molecule_chembl_id,
    record: {
      alert_id: alert.alert_id,
      alert_name: alert.alert_name,
      smarts: alert.smarts,
      set_name: alert.alert_set?.set_name ?? null,
      priority: alert.alert_set?.priority ?? null,
    },
  }))
  .array();

/** A missing alert assignment says nothing about molecule existence. Verify that separately. */
export async function getStructuralAlerts(
  read: ReadRecords,
  options: StructuralAlertOptions,
  maxPageSize: number,
  cap: number,
) {
  const distinct = [...new Set(options.molecule_chembl_ids)];
  const requested = distinct.slice(0, cap);
  const known = await moleculeIds(
    read,
    { molecule_chembl_id__in: requested.join(',') },
    Math.min(maxPageSize, requested.length),
  );
  const byId = new Map<string, z.output<typeof assignments>[number]['record'][]>();
  const notFound: string[] = [];
  for (const id of requested) {
    if (known.has(id)) byId.set(id, []);
    else notFound.push(id);
  }
  if (known.size !== byId.size) throw incompletePage();
  const alertSet = options.alert_set?.trim();
  if (known.size) {
    const ids = [...byId.keys()].join(',');
    let offset = 0;
    let previous = 0;
    let total: number | undefined;
    do {
      const page = await recordPage(read, 'compound_structural_alert', assignments, {
        molecule_chembl_id__in: ids,
        alert__alert_set__set_name__iexact: alertSet || undefined,
        order_by: 'cpd_str_alert_id',
        limit: maxPageSize,
        offset,
      });
      if (total !== undefined && page.total !== total) throw incompletePage();
      total = page.total;
      for (const row of page.rows) {
        const records = byId.get(row.molecule_chembl_id);
        if (!records || row.cpd_str_alert_id <= previous) throw incompletePage();
        previous = row.cpd_str_alert_id;
        records.push(row.record);
      }
      offset += page.rows.length;
    } while (offset < total);
  }
  return {
    results: Array.from(byId, ([molecule_chembl_id, alerts]) => ({ molecule_chembl_id, alerts })),
    not_found_ids: notFound,
    deferred_ids: distinct.slice(cap),
    ...(alertSet && { alert_set: alertSet }),
  };
}
