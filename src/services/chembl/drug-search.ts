/**
 * @fileoverview Ordered ChEMBL mechanism and indication discovery, including the
 * union of disease-title searches and the bounded join by recorded family parent.
 * @module services/chembl/drug-search
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { invalidParams, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { CHEMBL_ID } from './molecule-identifiers.js';
import { normalizeSearchText } from './search-text.js';

/** Canonical search filters and an optional continuation from the same search. */
export interface DrugSearchOptions {
  cursor?: string | undefined;
  indication?: string | undefined;
  limit: number;
  maxPhaseMin?: number | undefined;
  targetChemblId?: string | undefined;
  /** Searched with `targetChemblId` as one set: `targetChemblId` first, then these in order, repeats dropped. */
  targetChemblIds?: readonly string[] | undefined;
}

/** Per-call bounds the caller's ChEMBL client sets. */
export interface DrugSearchLimits {
  /** The largest page ChEMBL is asked for. */
  maxPageSize: number;
  /** The most distinct targets one call searches; the rest come back deferred. */
  targetCap: number;
}

const id = z.int().nonnegative();
const chemblId = z.string().regex(CHEMBL_ID);
const text = z
  .string()
  .nullish()
  .transform((value) => value?.trim() || null);
const phase = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((value) => {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof number === 'number' && Number.isFinite(number) ? number : null;
  });

const provenance = {
  molecule_chembl_id: chemblId,
  parent_molecule_chembl_id: chemblId,
};
const mechanism = z.object({
  ...provenance,
  mec_id: z.int().positive(),
  target_chembl_id: text,
  action_type: text,
  mechanism_of_action: text,
  max_phase: phase,
});
const indication = z.object({
  ...provenance,
  drugind_id: z.int().positive(),
  mesh_id: text,
  mesh_heading: text,
  efo_id: text,
  efo_term: text,
  max_phase_for_ind: phase,
});
const pageMeta = z.object({ total_count: id });
const mechanismPage = z.object({ mechanisms: z.array(mechanism), page_meta: pageMeta });
const indicationPage = z.object({ drug_indications: z.array(indication), page_meta: pageMeta });
const molecule = z.object({ molecule_chembl_id: chemblId, pref_name: text, max_phase: phase });
const moleculePage = z.object({ molecules: z.array(molecule) });
const MECHANISM_FIELDS = mechanism.keyof().options.join(',');
const INDICATION_FIELDS = indication.keyof().options.join(',');
const MOLECULE_FIELDS = molecule.keyof().options.join(',');

type Mechanism = z.output<typeof mechanism>;
type Indication = z.output<typeof indication>;
interface MoleculeDetails {
  molecule_max_phase: number | null;
  pref_name: string | null;
}

/** The source mechanism and its own form's molecule metadata. */
export type DrugMechanismMatch = Omit<Mechanism, 'parent_molecule_chembl_id'> & MoleculeDetails;

/** The source indication and its own form's molecule metadata. */
export type DrugIndicationMatch = Omit<Indication, 'parent_molecule_chembl_id'> & MoleculeDetails;

/** One source record, or one matching mechanism–indication pair in a family. */
export interface DrugSearchRow {
  indication: DrugIndicationMatch | null;
  mechanism: DrugMechanismMatch | null;
  parent_molecule_chembl_id: string;
}

/** A page of source matches. A cursor can follow an empty page while a join is in progress. */
export interface DrugSearchResult {
  /** Distinct targets past {@link DrugSearchLimits.targetCap}, in the order given; absent when none were. */
  deferredTargetIds?: string[];
  items: DrugSearchRow[];
  nextCursor: string | null;
  totalCount: number | null;
}

type Params = Record<string, string | number | undefined>;
type Read = (resource: string, params: Params) => Promise<unknown>;
type Position = z.output<typeof positionSchema>;
const positionSchema = z.object({
  indicationAfter: id.default(0),
  pairMechanismAfter: id.default(0),
});

const MECHANISM_WINDOW = 25;
const ENRICHMENT_BATCH_SIZE = 100;
const MESH_ID = /^[CD]\d{6,}$/i;

/** An ontology ID in the `PREFIX:digits` form ChEMBL records in `efo_id`: what routes a disease query to an exact lookup. */
export const ONTOLOGY_ID = /^[A-Z][A-Z\d_-]*:\d+$/i;

/** The `PREFIX_digits` form Open Targets and OLS IRIs give an ontology ID. ChEMBL stores none in that form. */
const UNDERSCORE_ONTOLOGY_ID = /^([A-Za-z][A-Za-z\d-]*)_(\d+)$/;

/** A MeSH ID in the CURIE (`MESH:D002289`) or underscore (`MESH_D002289`) form, in any case: ChEMBL's `mesh_id` holds the bare ID. */
const MESH_CURIE = /^mesh[:_]([CD]\d{6,})$/i;

/**
 * A disease query in the form ChEMBL records it: a MeSH ID with its `MESH:` or
 * `MESH_` prefix loses the prefix, an underscore-form ontology ID (`MONDO_0004979`)
 * becomes `PREFIX:digits`, anything else is returned unchanged. No MeSH heading or
 * ontology term holds an underscore, and a prefixed value that is no MeSH ID
 * (`MESH:xyz`) is left for the title search, so no title search loses a match to the rewrite.
 */
export function canonicalDiseaseQuery(query: string): string {
  const mesh = MESH_CURIE.exec(query);
  return mesh ? (mesh[1] ?? query) : query.replace(UNDERSCORE_ONTOLOGY_ID, '$1:$2');
}

function unavailablePage() {
  return serviceUnavailable('ChEMBL returned an unusable drug search page.', {
    reason: 'upstream_unavailable',
  });
}

function readResult<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw unavailablePage();
  return parsed.data;
}

/**
 * ChEMBL combines fields with AND, so a title query uses the union of two streams.
 * An ID query routes on its {@link canonicalDiseaseQuery} form, as the tool's
 * empty-page hint reads it. A title query is folded to ASCII punctuation here, not
 * on the input, so the cursor key still carries the text as the caller sent it.
 */
function diseaseFilters(raw: string): Params[] {
  const query = canonicalDiseaseQuery(raw);
  if (MESH_ID.test(query)) return [{ mesh_id__iexact: query }];
  if (ONTOLOGY_ID.test(query)) return [{ efo_id__iexact: query }];
  const title = normalizeSearchText(query);
  return [{ mesh_heading__icontains: title }, { efo_term__icontains: title }];
}

/**
 * The mechanism filter for the searched targets: one ID as `target_chembl_id`,
 * the request a single-target search has always sent, and several as one
 * `target_chembl_id__in` list. Every mechanism names one target, so the rows,
 * and the pairs built on them, partition by target.
 */
function targetFilter(targets: readonly string[], maxPhaseMin: number | undefined): Params {
  return targets.length > 1
    ? { target_chembl_id__in: targets.join(','), max_phase__gte: maxPhaseMin }
    : { target_chembl_id: targets[0], max_phase__gte: maxPhaseMin };
}

/**
 * The target element of a cursor's query key: the lone ID, as a single-target
 * cursor has always carried it, or a SHA-256 digest of the sorted set, so a
 * reordered set continues the walk and the cursor stays one size at any count.
 */
async function targetKey(targets: readonly string[]): Promise<string | null> {
  if (targets.length < 2) return targets[0] ?? null;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(targets.toSorted().join(',')),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}

async function readIndicationPage(read: Read, filter: Params) {
  return readResult(
    indicationPage,
    await read('drug_indication', {
      ...filter,
      order_by: 'drugind_id',
      only: INDICATION_FIELDS,
    }),
  );
}

/**
 * One page per ordered stream. The smallest trailing ID of any unfinished
 * stream is the last ID we can emit safely: another stream could still contain
 * a row between that ID and a higher ID already read from its sibling page.
 */
async function indicationWindow(read: Read, filters: Params[], params: Params, position: Position) {
  const { indicationAfter, pairMechanismAfter } = position;
  const pages = await Promise.allSettled(
    filters.map((filter) =>
      readIndicationPage(read, {
        ...params,
        ...filter,
        drugind_id__gt: pairMechanismAfter === 0 ? indicationAfter : undefined,
        drugind_id__gte: pairMechanismAfter === 0 ? undefined : indicationAfter,
      }),
    ),
  );
  let through = Infinity;
  const byId = new Map<number, Indication>();
  for (const page of pages) {
    if (page.status === 'rejected') throw page.reason;
    const { drug_indications: rows, page_meta: meta } = page.value;
    if (meta.total_count > rows.length) {
      const last = rows.at(-1);
      if (!last) throw unavailablePage();
      through = Math.min(through, last.drugind_id);
    }
    for (const row of rows) byId.set(row.drugind_id, row);
  }
  return {
    rows: [...byId.values()]
      .filter((row) => row.drugind_id <= through)
      .sort((left, right) => left.drugind_id - right.drugind_id),
    moreAfter: Number.isFinite(through) ? through : null,
  };
}

interface SourceMatch {
  indication: Indication | null;
  mechanism: Mechanism | null;
  parent: string;
}

interface SearchPage {
  matches: SourceMatch[];
  next: { offset: number; position?: Position } | null;
  totalCount: number | null;
}

function nextOffset(offset: number, count: number, total: number): SearchPage['next'] {
  if (offset + count >= total) return null;
  if (count === 0) throw unavailablePage();
  return { offset: offset + count };
}

async function mechanismWindow(read: Read, params: Params) {
  return readResult(
    mechanismPage,
    await read('mechanism', {
      ...params,
      order_by: 'mec_id',
      only: MECHANISM_FIELDS,
    }),
  );
}

/**
 * Walk fixed-size, ordered mechanism windows. Within one window, walk matching
 * indication IDs and then ascending mechanism IDs for each indication. An
 * indication can match more than one mechanism, so a cursor can resume inside
 * its set of pairs. The window is reread on continuation to keep cursors small
 * and stateless. Every request is scoped to the current window's parent IDs.
 */
async function joinedPage(
  read: Read,
  target: Params,
  filters: Params[],
  indicationParams: Params,
  pageSize: number,
  maxPageSize: number,
  windowAfter: number,
  position: Position,
): Promise<SearchPage> {
  const { mechanisms, page_meta } = await mechanismWindow(read, {
    ...target,
    mec_id__gt: windowAfter,
    limit: Math.min(MECHANISM_WINDOW, maxPageSize),
  });
  const lastMechanism = mechanisms.at(-1);
  if (!lastMechanism) {
    if (page_meta.total_count > 0) throw unavailablePage();
    return { matches: [], next: null, totalCount: null };
  }

  const byParent = Map.groupBy(mechanisms, (row) => row.parent_molecule_chembl_id);
  const { rows, moreAfter } = await indicationWindow(
    read,
    filters,
    {
      ...indicationParams,
      parent_molecule_chembl_id__in: [...byParent.keys()].join(','),
      limit: pageSize,
    },
    position,
  );
  const matches: SourceMatch[] = [];
  let lastPair = position;
  for (const clinical of rows) {
    const parent = clinical.parent_molecule_chembl_id;
    for (const mech of byParent.get(parent) ?? []) {
      if (
        clinical.drugind_id === position.indicationAfter &&
        mech.mec_id <= position.pairMechanismAfter
      )
        continue;
      if (matches.length === pageSize) {
        return {
          matches,
          next: { offset: windowAfter, position: lastPair },
          totalCount: null,
        };
      }
      matches.push({ parent, mechanism: mech, indication: clinical });
      lastPair = { indicationAfter: clinical.drugind_id, pairMechanismAfter: mech.mec_id };
    }
  }
  const next =
    moreAfter !== null
      ? { offset: windowAfter, position: { indicationAfter: moreAfter, pairMechanismAfter: 0 } }
      : page_meta.total_count > mechanisms.length
        ? { offset: lastMechanism.mec_id }
        : null;
  return { matches, next, totalCount: null };
}

/** What one page searches: the filters, with the targets reduced to the searched set. */
interface Search {
  indication?: string | undefined;
  maxPhaseMin?: number | undefined;
  targets: readonly string[];
}

async function sourcePage(
  read: Read,
  search: Search,
  offset: number,
  position: Position,
  pageSize: number,
  maxPageSize: number,
): Promise<SearchPage> {
  const { targets, indication: query, maxPhaseMin } = search;
  const target = targetFilter(targets, maxPhaseMin);
  if (!query) {
    const { mechanisms, page_meta } = await mechanismWindow(read, {
      ...target,
      limit: pageSize,
      offset,
    });
    return {
      matches: mechanisms.map((row) => ({
        parent: row.parent_molecule_chembl_id,
        mechanism: row,
        indication: null,
      })),
      next: nextOffset(offset, mechanisms.length, page_meta.total_count),
      totalCount: page_meta.total_count,
    };
  }

  const filters = diseaseFilters(query);
  const indicationParams = { max_phase_for_ind__gte: maxPhaseMin, limit: pageSize };
  if (targets.length > 0) {
    return await joinedPage(
      read,
      target,
      filters,
      indicationParams,
      pageSize,
      maxPageSize,
      offset,
      position,
    );
  }
  if (filters.length === 1) {
    const { drug_indications, page_meta } = await readIndicationPage(read, {
      ...filters[0],
      ...indicationParams,
      offset,
    });
    return {
      matches: drug_indications.map((row) => ({
        parent: row.parent_molecule_chembl_id,
        mechanism: null,
        indication: row,
      })),
      next: nextOffset(offset, drug_indications.length, page_meta.total_count),
      totalCount: page_meta.total_count,
    };
  }

  const page = await indicationWindow(read, filters, indicationParams, {
    indicationAfter: offset,
    pairMechanismAfter: 0,
  });
  const rows = page.rows.slice(0, pageSize);
  const last = rows.at(-1);
  return {
    matches: rows.map((row) => ({
      parent: row.parent_molecule_chembl_id,
      mechanism: null,
      indication: row,
    })),
    next:
      last && (page.moreAfter !== null || rows.length < page.rows.length)
        ? { offset: last.drugind_id }
        : null,
    totalCount: null,
  };
}

async function enrich(
  read: Read,
  matches: SourceMatch[],
  batchSize: number,
): Promise<DrugSearchRow[]> {
  const ids = new Set<string>();
  for (const match of matches) {
    if (match.mechanism) ids.add(match.mechanism.molecule_chembl_id);
    if (match.indication) ids.add(match.indication.molecule_chembl_id);
  }
  const forms = [...ids];
  const byId = new Map<string, MoleculeDetails>();
  for (let offset = 0; offset < forms.length; offset += batchSize) {
    const batch = forms.slice(offset, offset + batchSize);
    const page = readResult(
      moleculePage,
      await read('molecule', {
        molecule_chembl_id__in: batch.join(','),
        only: MOLECULE_FIELDS,
        limit: batch.length,
      }),
    );
    for (const row of page.molecules) {
      byId.set(row.molecule_chembl_id, {
        pref_name: row.pref_name,
        molecule_max_phase: row.max_phase,
      });
    }
  }
  function withMolecule<
    Row extends { parent_molecule_chembl_id: string; molecule_chembl_id: string },
  >(row: Row | null): (Omit<Row, 'parent_molecule_chembl_id'> & MoleculeDetails) | null {
    if (!row) return null;
    const { parent_molecule_chembl_id: _parent, ...source } = row;
    return {
      ...source,
      ...(byId.get(row.molecule_chembl_id) ?? { pref_name: null, molecule_max_phase: null }),
    };
  }
  return matches.map((match) => ({
    parent_molecule_chembl_id: match.parent,
    mechanism: withMolecule(match.mechanism),
    indication: withMolecule(match.indication),
  }));
}

/**
 * Execute reverse drug discovery through the caller's deadline-bound ChEMBL reader.
 * The first `targetCap` distinct targets are searched and the rest returned as
 * `deferredTargetIds`: the evidence partitions by target, so searching those in
 * another call returns exactly the remainder.
 */
export async function searchDrugRecords(
  read: Read,
  options: DrugSearchOptions,
  { maxPageSize, targetCap }: DrugSearchLimits,
  ctx: Context,
): Promise<DrugSearchResult> {
  const distinct = [
    ...new Set(
      [options.targetChemblId, ...(options.targetChemblIds ?? [])].filter(
        (id): id is string => id !== undefined,
      ),
    ),
  ];
  const targets = distinct.slice(0, targetCap);
  if (targets.length === 0 && !options.indication) {
    throw invalidParams('Supply a target, an indication, or both.');
  }
  const query = JSON.stringify([
    'chembl_search_drugs',
    await targetKey(targets),
    options.indication ?? null,
    options.maxPhaseMin ?? null,
    // A joined cursor resumes inside a window, whose size must stay stable across its pages.
    Math.min(MECHANISM_WINDOW, maxPageSize),
  ]);
  const cursor = options.cursor ? decodeCursor(options.cursor, ctx) : null;
  const position = positionSchema.safeParse(cursor?.position ?? {});
  if (!position.success || (cursor && cursor.query !== query)) {
    throw invalidParams('This cursor does not belong to this drug search.', {
      reason: 'invalid_cursor',
      recovery: {
        hint: 'Keep the target, indication, and phase filters from the search that returned the cursor, or omit it to start a new search.',
      },
    });
  }
  const limit = Math.min(options.limit, maxPageSize, ENRICHMENT_BATCH_SIZE);
  const page = await sourcePage(
    read,
    { targets, indication: options.indication, maxPhaseMin: options.maxPhaseMin },
    cursor?.offset ?? 0,
    position.data,
    limit,
    maxPageSize,
  );
  const deferredTargetIds = distinct.slice(targetCap);
  return {
    items: await enrich(read, page.matches, Math.min(maxPageSize, ENRICHMENT_BATCH_SIZE)),
    nextCursor: page.next ? encodeCursor({ ...page.next, limit, query }) : null,
    totalCount: page.totalCount,
    ...(deferredTargetIds.length > 0 && { deferredTargetIds }),
  };
}
