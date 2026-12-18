/**
 * @fileoverview chembl_search_molecules — the discovery entry point. Finds
 * compounds by name / ChEMBL ID / InChIKey (search_type=name), or runs a
 * structure search (exact | similarity | substructure) from a SMILES. Surfaces
 * max_phase on every row as the cheap druggability signal, the family
 * parent_chembl_id, and the Tanimoto similarity percent on search_type=similarity
 * results. Applies max_phase_min on every search_type and names in the notice each
 * input the chosen search_type ignores (query, structure, or a similarity_threshold
 * set off its default). Flags a total equal to ChEMBL's name or
 * substructure search ceiling — or a filtered substructure total ChEMBL took from
 * only its first 30000 hits — as totalCountCapped, and fails an unparseable
 * similarity or substructure SMILES as invalid_structure. An exact structure
 * search with no match returns an empty page whose notice says what ChEMBL holds
 * with the same connectivity, or that the lookup could not tell. A zero-hit
 * substructure search whose SMILES carries `/` or `\` bond-direction markers says
 * ChEMBL's substructure search matches none and names the marker-free SMILES; the
 * SMILES is sent unchanged. A canonical ChEMBL ID or an InChIKey query resolves to
 * its one record whether or not max_phase_min is set, the filter checked on that
 * record. molecule_chembl_ids reads a shortlist of IDs in one request (rows in the
 * order given, not_found_ids and deferred_ids beside them), exclusive with query
 * and structure.
 * @module mcp-server/tools/definitions/chembl-search-molecules
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { count } from '@/mcp-server/count-noun.js';
import {
  clampLimit,
  ID_LIST_CEILING,
  LIMIT_CEILING,
  optionalChemblIdListInput,
} from '@/mcp-server/input-normalization.js';
import { mdInline, mdNotice } from '@/mcp-server/markdown-text.js';
import {
  getChemblService,
  ID_LOOKUP_CAP,
  passesMaxPhaseMin,
  SUBSTRUCTURE_SEARCH_CEILING,
} from '@/services/chembl/chembl-service.js';
import type { ExactStructureMiss, MoleculePage, SearchType } from '@/services/chembl/types.js';

/** The most molecules one call returns; a larger `limit` is served at this cap. */
const MAX_LIMIT = 100;

/**
 * The schema fills this when similarity_threshold is omitted, so only another
 * value shows a caller set the threshold on a search_type that ignores it.
 */
const DEFAULT_SIMILARITY_THRESHOLD = 70;

/** What a zero-hit search can try next, naming only the inputs its search_type reads. */
const BROADEN_HINT: Record<SearchType, string> = {
  name: 'check the spelling or try a broader name',
  exact: 'check the SMILES, or run a similarity or substructure search',
  similarity: 'check the SMILES or lower the similarity threshold',
  substructure: 'check the SMILES or try a smaller substructure',
};

/**
 * ChEMBL's substructure search matches nothing for a SMILES that fixes a double
 * bond's E/Z geometry with `/` or `\` markers, though the same SMILES without
 * them matches both isomers; `exact` and `similarity` read the markers fine.
 */
function bondMarkerNotice(
  structure: string,
  what: string,
  maxPhaseMin: number | undefined,
): string {
  const markerFree = structure.replaceAll(/[/\\]/g, '');
  const cause = `No compound matched ${what}. ChEMBL's substructure search returns no matches for a SMILES with E/Z bond-direction markers (/ or \\), even for a compound's own canonical SMILES: search "${markerFree}", the same SMILES without them, which matches both isomers.`;
  return maxPhaseMin === undefined
    ? cause
    : `${cause} If that still finds nothing, retry without max_phase_min: it keeps only compounds whose recorded max clinical phase is at least ${maxPhaseMin}, and one with no recorded phase never passes.`;
}

/**
 * What an exact structure search tells a caller whose SMILES no compound has as its
 * canonical SMILES. Only `not_held` says ChEMBL lacks the structure, and it names
 * the ways the compound can still be there; every other state names what is still
 * open and the call that settles it.
 */
function exactMissNotice(miss: ExactStructureMiss, maxPhaseMin: number | undefined): string {
  switch (miss.kind) {
    case 'same_connectivity': {
      const { moleculeIds, total } = miss;
      const ids = moleculeIds.join(', ');
      const count =
        total === 1 ? '1 compound ChEMBL holds shares' : `${total} compounds ChEMBL holds share`;
      const matches =
        total > moleculeIds.length
          ? `${count} its connectivity, the first ${moleculeIds.length} being ${ids}.`
          : `${count} its connectivity: ${ids}.`;
      const unfiltered =
        maxPhaseMin === undefined ? '' : ' max_phase_min was not applied to these matches.';
      return `${matches} A match can be this compound in another notation, or differ from it in stereochemistry, isotopes, charge, or salt form: search an ID with search_type "name" and compare its canonical_smiles.${unfiltered}`;
    }
    case 'not_held':
      return 'No compound ChEMBL records a structure for shares its connectivity either, so it is not held in another notation of the same tautomer. ChEMBL treats keto and enol tautomers as different structures, and finds a compound with no recorded structure only by name, so search the name before taking the compound as absent; for related compounds, run search_type "similarity" or "substructure".';
    case 'multi_component':
      return 'It has more than one component, and ChEMBL matches most salts and mixtures only through their parent compound, so it may still be held. Search the main component alone, without the counterion, to find the parent; a search_type "name" search on the parent\'s name then lists its salts.';
    case 'no_inchi_key':
      return 'ChEMBL could not derive an InChIKey from it to check other notations: either ChEMBL cannot read the SMILES, or the structure has no InChIKey, as with a wildcard or R-group atom or a very large molecule. Check the SMILES for an unclosed ring or parenthesis or an atom over its valence; for a structure with an open position, run search_type "substructure" on its fixed part.';
    case 'unresolved':
      return 'ChEMBL did not complete the check for other notations, so the compound may still be held under one, or the SMILES may be unreadable. Retry, or run search_type "similarity" with similarity_threshold 100: it finds a single-component compound in any notation of the same tautomer, beside any other compound sharing its fingerprint (compare each hit\'s canonical_smiles), can miss a salt or mixture, and fails a SMILES ChEMBL cannot read as invalid_structure.';
  }
}

/**
 * The one notice for an ID-list lookup: the inputs the list mode does not read,
 * the IDs ChEMBL holds no molecule for, the rows `max_phase_min` left out, and the
 * IDs past the cap — undefined when there are none of these. `ctx.enrich.notice()`
 * keeps only its last call, so every clause goes out together.
 */
function idListNotice(args: {
  deferred: number;
  found: number;
  ignored: string[];
  maxPhaseMin: number | undefined;
  notFound: number;
  phaseDropped: number;
}): string | undefined {
  const { deferred, found, ignored, maxPhaseMin, notFound, phaseDropped } = args;
  const clauses: string[] = [];
  if (ignored.length > 0) {
    clauses.push(
      `${ignored.join(', ')} ${ignored.length === 1 ? 'was' : 'were'} ignored: molecule_chembl_ids returns one row per ID found, in the order given, with no search mode or paging.`,
    );
  }
  if (notFound > 0) {
    clauses.push(
      `No molecule record in ChEMBL for ${notFound} of ${count(found + notFound, 'ID')} looked up (not_found_ids) — molecule IDs come from the molecule_chembl_id or parent_molecule_chembl_id of chembl_search_molecules and chembl_get_bioactivities rows; a target, assay, or document ID matches none.`,
    );
  }
  if (phaseDropped > 0) {
    clauses.push(
      `max_phase_min=${maxPhaseMin} left out ${phaseDropped} of the ${count(found, 'molecule')} found, each with a lower recorded max clinical phase or none, which never passes; they are not in not_found_ids.`,
    );
  }
  if (deferred > 0) {
    clauses.push(
      `Not looked up: ${count(deferred, 'ID')} past the first ${ID_LOOKUP_CAP} distinct (deferred_ids) — call again with deferred_ids as molecule_chembl_ids.`,
    );
  }
  return clauses.join(' ') || undefined;
}

const MoleculeSchema = z
  .object({
    molecule_chembl_id: z
      .string()
      .describe(
        'ChEMBL molecule ID, e.g. "CHEMBL25". Pass to chembl_get_bioactivities or chembl_get_drug_info.',
      ),
    pref_name: z
      .string()
      .nullable()
      .describe('Preferred name, e.g. "ASPIRIN". Null for many research compounds.'),
    canonical_smiles: z
      .string()
      .nullable()
      .describe('Canonical SMILES structure. Null when no structure is recorded.'),
    standard_inchi_key: z
      .string()
      .nullable()
      .describe(
        'Standard InChIKey — chain to the pubchem server for richer chemistry. Null when absent.',
      ),
    full_molformula: z
      .string()
      .nullable()
      .describe('Molecular formula, e.g. "C9H8O4". Null when absent.'),
    mw_freebase: z
      .number()
      .nullable()
      .describe('Molecular weight of the free base in g/mol, e.g. 180.16. Null when absent.'),
    alogp: z
      .number()
      .nullable()
      .describe('Calculated AlogP lipophilicity, e.g. 1.31. Null when absent.'),
    num_ro5_violations: z
      .number()
      .nullable()
      .describe('Lipinski rule-of-five violation count (0–4). Null when not computed.'),
    qed_weighted: z
      .number()
      .nullable()
      .describe('QED weighted drug-likeness score, 0–1. Null when not computed.'),
    max_phase: z
      .number()
      .nullable()
      .describe(
        "Max clinical phase: 4 = reached approval, 3–1 = clinical trial phase, 0.5 = early phase 1, −1 = clinical with the phase unknown. Null when ChEMBL records no clinical development (a preclinical or research compound). The cheap druggability signal. A drug withdrawn from a market keeps 4, so 4 means it reached approval, not that it is on the market now: read chembl_get_drug_info's withdrawn and warnings for that.",
      ),
    molecule_type: z
      .string()
      .nullable()
      .describe('Molecule type, e.g. "Small molecule". Null when absent.'),
    parent_chembl_id: z
      .string()
      .describe(
        "The parent of the compound's family, e.g. \"CHEMBL553\" for erlotinib hydrochloride — the compound's own ID when it is the parent or ChEMBL records no hierarchy for it. A salt's measurements are a small share of its family's: pass the parent to chembl_get_drug_info, or set include_alternate_forms on chembl_get_bioactivities, to reach the whole family.",
      ),
    similarity: z
      .number()
      .nullable()
      .optional()
      .describe(
        'Tanimoto similarity percent (0–100) to the query structure. Present only on search_type=similarity results; on every other search_type the key is absent, not null.',
      ),
  })
  .describe('A compound matched by the search.');

export const chemblSearchMolecules = tool('chembl_search_molecules', {
  title: 'chembl-search-molecules',
  description: `Discovery entry point for compounds. Find by name / ChEMBL ID / InChIKey with the default search_type=name (supply query), run a structure search with search_type exact | similarity | substructure (supply structure as a SMILES), or read a shortlist of known molecule IDs in one call with molecule_chembl_ids (the first ${ID_LOOKUP_CAP} distinct are looked up, in the order given; the rest come back in deferred_ids and an ID with no molecule in not_found_ids). At least one of query, structure, or molecule_chembl_ids is required, structure is required for the three structure modes, and molecule_chembl_ids cannot be combined with query or structure. Returns ChEMBL ID, preferred name, canonical SMILES, formula, MW, AlogP, Lipinski violations, QED, max clinical phase, and the family parent_chembl_id on every row; only search_type=similarity adds a Tanimoto similarity percent. Chain molecule_chembl_id into chembl_get_bioactivities or chembl_get_drug_info. A salt often ranks ahead of its parent and carries a small share of the family's measurements, so check parent_chembl_id before chaining. A capped result carries nextCursor — pass it back as cursor with the same filters to read the next page.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Search text for search_type=name — a drug name, ChEMBL ID, or InChIKey, e.g. "imatinib" or "CHEMBL25". A canonical uppercase ChEMBL ID or an InChIKey (any case) resolves to that one record, with or without max_phase_min; a lowercase ChEMBL ID is searched as a name.',
      ),
    molecule_chembl_ids: optionalChemblIdListInput(
      'Supply ChEMBL molecule IDs like CHEMBL25 — take them from the molecule_chembl_id or parent_molecule_chembl_id of chembl_search_molecules or chembl_get_bioactivities rows.',
    ).describe(
      `ChEMBL molecule IDs to read in one call, e.g. ["CHEMBL941", "CHEMBL553", "CHEMBL3353410"]: up to ${ID_LIST_CEILING}, any case; an empty list reads as omitted. The first ${ID_LOOKUP_CAP} distinct IDs are looked up and returned in the order given; the rest come back in deferred_ids and IDs with no molecule in not_found_ids. max_phase_min applies; search_type, similarity_threshold, limit, and cursor do not, and the notice names each one set. Cannot be combined with query or structure.`,
    ),
    structure: z
      .string()
      .optional()
      .describe(
        'SMILES string for structure search, e.g. "CC(=O)Oc1ccccc1C(=O)O". Required when search_type is exact/similarity/substructure. Sent to ChEMBL unchanged; for substructure, omit the / and \\ E/Z markers (ChEMBL matches none with them).',
      ),
    search_type: z
      .enum(['name', 'exact', 'similarity', 'substructure'])
      .default('name')
      .describe(
        "name = text lookup (query); exact = matches ChEMBL's canonical SMILES, so a compound written another way misses, and the notice says what ChEMBL holds with the same connectivity; similarity = Tanimoto ≥ threshold; substructure = contains the structure, but ChEMBL's substructure search matches nothing for a SMILES with E/Z bond-direction markers (/ or \\), so write the substructure without them (the notice gives the marker-free SMILES). All structure modes need `structure`.",
      ),
    similarity_threshold: z
      .number()
      .int()
      .min(40)
      .max(100)
      .default(DEFAULT_SIMILARITY_THRESHOLD)
      .describe(
        'Minimum Tanimoto similarity percent for search_type=similarity (40–100; ChEMBL rejects below 40). Every other search_type ignores it, and the notice names a value other than the default 70 as ignored.',
      ),
    max_phase_min: z
      .number()
      .int()
      .min(0)
      .max(4)
      .optional()
      .describe(
        'Restrict to compounds at or above this max clinical phase, e.g. 4 for drugs that reached approval, withdrawn ones included. Applies to every search_type, to a query that is a ChEMBL ID or InChIKey (checked on its one record), and to molecule_chembl_ids; a compound with no recorded phase never passes, even at 0.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LIMIT_CEILING)
      .optional()
      .describe(
        'Maximum molecules to return, up to 100 — a larger value is served at 100, with a notice saying so. Defaults to the server default (25) when omitted.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque continuation token from a previous call's nextCursor — resumes where that page ended. Omit for the first page. Re-send the same query/structure/filters that minted it (only limit may change; it sets this page's size); redeeming it against different filters walks a different result set.",
      ),
  }),
  output: z.object({
    molecules: z.array(MoleculeSchema).describe('Matching compounds (up to the limit).'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Opaque token for the next page — pass it back as cursor with the same filters. Absent when this page is the last one.',
      ),
    not_found_ids: z
      .array(z.string())
      .optional()
      .describe(
        'Present only when molecule_chembl_ids was supplied: IDs looked up that ChEMBL holds no molecule for — an unknown ID, or a target, assay, or document ID — in the order given. Empty when every ID looked up was found; a molecule that max_phase_min left out is not listed here.',
      ),
    deferred_ids: z
      .array(z.string())
      .optional()
      .describe(
        `Present only when molecule_chembl_ids was supplied: distinct IDs past the first ${ID_LOOKUP_CAP}, not looked up, in the order given — pass them as molecule_chembl_ids in another call. Empty when none.`,
      ),
  }),
  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total compounds matching before the limit was applied — a lower bound when totalCountCapped is true.',
      ),
    totalCountCapped: z
      .boolean()
      .describe(
        "True when totalCount is a lower bound: ChEMBL's ceiling for the search — 10000 for a name search, 30000 for a substructure search — or, with max_phase_min on a substructure search, the qualifying compounds among the first 30000 hits of a structure that has at least that many. Matches past the ceiling cannot be reached; narrow the query to bring them under it.",
      ),
    truncated: z.boolean().describe('True when the result was capped at the limit.'),
    shown: z.number().describe('Number of molecules returned.'),
    cap: z.number().describe('The limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched — echoes the query and max_phase_min and suggests how to broaden, or, for molecule_chembl_ids, the counts of IDs with no molecule, rows max_phase_min left out, and IDs deferred past the cap, and each input that list mode ignored, or, for an exact structure search, names the compounds ChEMBL holds with the same connectivity or says why it could not tell — the disclosure that a limit above the maximum was served at the maximum, each input the chosen search_type ignored (query on a structure search, structure on a name search, a similarity_threshold other than 70 on any search but similarity), and, when totalCountCapped is true, why the total is a lower bound and how to narrow below it.',
      ),
  },
  enrichmentTrailer: { notice: { render: mdNotice } },
  errors: [
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ChEMBL rate-limits the upstream request.',
      recovery: 'Wait a few seconds and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_structure',
      code: JsonRpcErrorCode.ValidationError,
      when: 'ChEMBL could not parse the SMILES of a similarity or substructure search.',
      recovery:
        'Check the SMILES for an atom over its valence (a carbon with five bonds), an unclosed ring-closure digit or parenthesis, or an aromatic ring that cannot be kekulized, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'missing_input',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'None of query, structure, or molecule_chembl_ids was supplied, or a structure search_type was chosen without a structure.',
      recovery:
        'Supply query for name/ID/InChIKey search, structure (SMILES) with an appropriate search_type for structure search, or molecule_chembl_ids to read known molecule IDs.',
    },
    {
      reason: 'conflicting_inputs',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'molecule_chembl_ids was supplied with query or structure.',
      recovery:
        'Send molecule_chembl_ids alone to read known molecule IDs, or drop it to search by query or structure.',
    },
  ],

  async handler(input, ctx) {
    const query = input.query?.trim() || undefined;
    const structure = input.structure?.trim() || undefined;
    const searchType: SearchType = input.search_type;
    const maxPhaseMin = input.max_phase_min;

    // The schema has trimmed and uppercased every ID; an empty list reads as omitted.
    const moleculeIds = input.molecule_chembl_ids;
    if (moleculeIds && moleculeIds.length > 0) {
      const conflicting = [query && 'query', structure && 'structure'].filter(Boolean);
      if (conflicting.length > 0) {
        throw ctx.fail(
          'conflicting_inputs',
          `molecule_chembl_ids cannot be combined with ${conflicting.join(' or ')}: it reads known molecule IDs, and ${conflicting.join(' and ')} searches for compounds.`,
        );
      }
      const lookup = await getChemblService().getMolecules(moleculeIds, ctx);
      const rows = lookup.items.filter((molecule) => passesMaxPhaseMin(molecule, maxPhaseMin));
      // Each is a set input the list mode never reads; a default value reads as unset.
      const ignored = [
        input.search_type !== 'name' && 'search_type',
        input.similarity_threshold !== DEFAULT_SIMILARITY_THRESHOLD && 'similarity_threshold',
        input.limit !== undefined && 'limit',
        input.cursor?.trim() && 'cursor',
      ].filter((name): name is string => typeof name === 'string');
      ctx.enrich.total(rows.length);
      ctx.enrich({
        totalCountCapped: false,
        truncated: lookup.deferredIds.length > 0,
        shown: rows.length,
        cap: ID_LOOKUP_CAP,
      });
      const notice = idListNotice({
        deferred: lookup.deferredIds.length,
        found: lookup.items.length,
        ignored,
        maxPhaseMin,
        notFound: lookup.notFoundIds.length,
        phaseDropped: lookup.items.length - rows.length,
      });
      if (notice) ctx.enrich.notice(notice);
      return {
        molecules: rows,
        not_found_ids: lookup.notFoundIds,
        deferred_ids: lookup.deferredIds,
      };
    }

    const { limit, notice: limitNotice } = clampLimit(
      input.limit ?? getServerConfig().defaultLimit,
      MAX_LIMIT,
    );
    /**
     * Decoding here is the boundary check: ChEMBL substitutes 0 for an offset it
     * dislikes and answers 200, so a corrupted cursor forwarded unchecked would
     * return page one dressed as a later page. `decodeCursor` throws InvalidParams
     * (-32602) — the code the MCP pagination spec mandates — and that propagates
     * unwrapped. Only the offset is read back: `limit` stays this call's, so a
     * client never has to re-send the page size to keep paging. A blank cursor
     * counts as omitted.
     */
    const cursor = input.cursor?.trim() || undefined;
    const offset = cursor ? decodeCursor(cursor, ctx).offset : 0;
    const service = getChemblService();

    // Validate the input/mode pairing at the handler level, then fetch within the
    // narrowed branch so the validated value is non-undefined without an assertion.
    /**
     * Each search_type reads one of query and structure, and only similarity reads
     * similarity_threshold. An input the search does not read is named as ignored
     * rather than dropped silently; rejecting it would fail calls that answer
     * correctly today.
     */
    let ignoredInput: string | undefined;
    let page: MoleculePage;
    if (searchType === 'name') {
      if (!query) {
        throw ctx.fail('missing_input', 'search_type=name requires a query.');
      }
      if (structure) {
        ignoredInput =
          'structure was ignored: search_type=name searches by query only; set search_type to exact, similarity, or substructure to search by structure.';
      }
      page = await service.searchMolecules({ query, maxPhaseMin, limit, offset }, ctx);
    } else {
      if (!structure) {
        throw ctx.fail('missing_input', `search_type=${searchType} requires a structure (SMILES).`);
      }
      if (query) {
        ignoredInput = `query was ignored: search_type=${searchType} searches by structure only.`;
      }
      page = await service.structureSearch(
        {
          structure,
          searchType,
          similarityThreshold: input.similarity_threshold,
          maxPhaseMin,
          limit,
          offset,
        },
        ctx,
      );
    }
    const thresholdIgnored =
      searchType !== 'similarity' && input.similarity_threshold !== DEFAULT_SIMILARITY_THRESHOLD
        ? 'similarity_threshold was ignored: only search_type=similarity applies a Tanimoto threshold.'
        : undefined;
    const ignored = [ignoredInput, thresholdIgnored].filter(Boolean).join(' ') || undefined;

    const nextOffset = offset + page.items.length;
    const hasMore = page.items.length > 0 && nextOffset < page.totalCount;
    const searched =
      searchType === 'name' ? `query "${query}"` : `${searchType} structure "${structure}"`;
    const what =
      maxPhaseMin === undefined ? searched : `${searched} with max_phase_min=${maxPhaseMin}`;
    /**
     * A filtered substructure total is capped when the unfiltered search reaches
     * ChEMBL's ceiling: the filter ran over only the hits up to it, so the total
     * counts the qualifying compounds among them, not every one.
     */
    const phaseCapped =
      page.totalCountCapped && searchType === 'substructure' && maxPhaseMin !== undefined;
    /**
     * Only name and substructure searches carry a ceiling. Every page of a capped
     * search says so, since any of them can be the one a caller reads; the total
     * and the cursor stay as ChEMBL reports them.
     */
    let ceiling: string | undefined;
    if (phaseCapped) {
      ceiling = `ChEMBL applies max_phase_min to only the first ${SUBSTRUCTURE_SEARCH_CEILING} hits of a substructure search, and ${searched} reaches that ceiling, so the ${page.totalCount} matches are a lower bound: qualifying compounds past those hits are missed. Search a larger, more specific substructure to bring the matches under that ceiling.`;
    } else if (page.totalCountCapped) {
      ceiling = `At least ${page.totalCount} compounds match ${what}: ChEMBL stops counting and paging a ${searchType} search at ${page.totalCount}, so the matches past it cannot be reached. ${
        searchType === 'name'
          ? 'Use a more specific name, or set max_phase_min, to bring the matches under that ceiling.'
          : 'Search a larger, more specific substructure to bring the matches under that ceiling.'
      }`;
    }

    const markedSubstructure =
      searchType === 'substructure' &&
      offset === 0 &&
      structure !== undefined &&
      /[/\\]/.test(structure)
        ? structure
        : undefined;

    ctx.enrich.total(page.totalCount);
    ctx.enrich({ totalCountCapped: page.totalCountCapped });
    /**
     * `hasMore` keeps the cap disclosure honest across a walk: at offset 0 it
     * reduces to the pre-pagination test, and on the last page it stops claiming a
     * cap that withholds nothing — which would contradict the absent nextCursor.
     * The notice is one string (each write replaces the last): the clamp and an
     * ignored input lead, the page's own disclosure follows.
     */
    if (page.items.length >= limit && hasMore) {
      const of = ceiling && !phaseCapped ? 'of the first' : 'of';
      const showing = `Showing ${page.items.length} ${of} ${page.totalCount}; pass nextCursor back as cursor for the next page.`;
      ctx.enrich.truncated({
        shown: page.items.length,
        cap: limit,
        // The framework default ("raise the cap") never names nextCursor and dead-ends at the maximum limit.
        guidance: [limitNotice, ignored, showing, ceiling].filter(Boolean).join(' '),
      });
    } else {
      ctx.enrich({ truncated: false, shown: page.items.length, cap: limit });
      let tail = ceiling;
      if (page.items.length === 0) {
        /**
         * A paged call that runs off the end matched fine — saying otherwise would
         * send the caller chasing a spelling problem that isn't there. Off the end
         * of a capped search, the ceiling ended the walk, not the matches.
         */
        if (offset > 0 && phaseCapped) {
          tail = `That cursor starts past the last of the ${page.totalCount} compounds ChEMBL returned, so the walk ends here short of the last match. ${ceiling}`;
        } else if (offset > 0 && ceiling) {
          tail = `That cursor starts at or past ChEMBL's search ceiling, so the walk ends here short of the last match. ${ceiling}`;
        } else if (offset > 0 && page.totalCount > 0) {
          tail = `That cursor starts past the end of the ${page.totalCount} compounds matching ${what} — the walk is complete.`;
        } else if (page.exactStructureMiss) {
          // max_phase_min applies to a hit alone: advising a retry without it would send the caller after nothing.
          const unfiltered =
            maxPhaseMin === undefined
              ? ''
              : `, so max_phase_min=${maxPhaseMin} had nothing to filter`;
          tail = `No compound in ChEMBL has the canonical SMILES "${structure}"${unfiltered}. ${exactMissNotice(page.exactStructureMiss, maxPhaseMin)}`;
        } else if (markedSubstructure !== undefined) {
          const noMatch = bondMarkerNotice(markedSubstructure, what, maxPhaseMin);
          tail = ceiling ? `${noMatch} ${ceiling}` : noMatch;
        } else {
          const noMatch =
            maxPhaseMin === undefined
              ? `No compound matched ${what}: ${BROADEN_HINT[searchType]}.`
              : `No compound matched ${what}. Retry without max_phase_min first: it keeps only compounds whose recorded max clinical phase is at least ${maxPhaseMin}, and one with no recorded phase never passes. Otherwise ${BROADEN_HINT[searchType]}.`;
          tail = ceiling ? `${noMatch} ${ceiling}` : noMatch;
        }
      }
      const notice = [limitNotice, ignored, tail].filter(Boolean).join(' ');
      if (notice) ctx.enrich.notice(notice);
    }

    /**
     * Omitted — never `null` or `''` — on the last page, per the MCP pagination
     * contract. An empty page never mints one either: a cursor at the same offset
     * would not advance.
     */
    return {
      molecules: page.items,
      ...(hasMore && { nextCursor: encodeCursor({ offset: nextOffset, limit }) }),
    };
  },

  format: (result) => {
    // Both lists are present together, and only for a molecule_chembl_ids lookup.
    const idLists =
      result.not_found_ids !== undefined && result.deferred_ids !== undefined
        ? `Not found: ${mdInline(result.not_found_ids.join(', ') || 'none')}\nDeferred: ${mdInline(result.deferred_ids.join(', ') || 'none')}`
        : undefined;
    if (result.molecules.length === 0) {
      return [
        { type: 'text', text: ['No matching compounds.', idLists].filter(Boolean).join('\n\n') },
      ];
    }
    /**
     * A structure is a code span sized to the value: SMILES syntax is Markdown
     * syntax (`[C@H](N)` is a link, `\[` an escaped bracket), and a span's literal
     * reads back byte for byte.
     */
    const structure = (value: string | null) =>
      value === null ? '—' : markdown().inlineCode(value).build();
    const lines = result.molecules.map((m) => {
      const parts = [
        `**${mdInline(m.molecule_chembl_id)}** — ${mdInline(m.pref_name ?? '(unnamed)')}`,
      ];
      const phase = m.max_phase != null ? `phase ${m.max_phase}` : 'phase —';
      parts.push(
        `${phase} | MW: ${m.mw_freebase ?? '—'} | AlogP: ${m.alogp ?? '—'} | RO5 violations: ${m.num_ro5_violations ?? '—'} | QED: ${m.qed_weighted ?? '—'}`,
      );
      parts.push(
        `Formula: ${mdInline(m.full_molformula ?? '—')} | Type: ${mdInline(m.molecule_type ?? '—')} | Parent: ${mdInline(m.parent_chembl_id)}`,
      );
      parts.push(
        `SMILES: ${structure(m.canonical_smiles)} | InChIKey: ${structure(m.standard_inchi_key)}`,
      );
      if (m.similarity != null) parts.push(`Similarity: ${m.similarity}%`);
      return parts.join('\n');
    });
    /**
     * Content-only clients read this surface, not structuredContent — without the
     * line they cannot tell a capped page from the whole result set.
     */
    if (result.nextCursor) {
      lines.push(
        `More compounds remain — re-call with cursor="${result.nextCursor}" and the same filters for the next page.`,
      );
    }
    if (idLists) lines.push(idLists);
    return [{ type: 'text', text: lines.join('\n\n') }];
  },
});
